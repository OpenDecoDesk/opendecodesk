// Exercise the browser grant and desktop requests against separate SQLite installations.
const assert=require("node:assert/strict"), fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {seedSession}=require("./testlib/platform-db");
const {requireAdmin,setUserPassword}=require("./functions/_lib/adminAuth.js");
const {exchange}=require("./functions/_lib/exchange.js");
const {webApproval,desktopApproval,guidedCall,approvalTransport,retireForRollback}=require("./functions/_lib/hybridApproval.js");
const origin="https://admin.example.com", password="local test for approval";
const cookie="sess_"+"a".repeat(48), setup="local approval test setup";
async function site(EDITION){
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return {DB,EDITION,PROXY_ADMIN_PASSPHRASE:setup,SIGNING_SECRET:setup};
}
async function admin(w) {
  const user=await seedSession(w.DB,cookie,new Date(Date.now()+3600000).toISOString());
  await setUserPassword(w,user,password);
  const req=new Request(origin+"/api/orders",{method:"POST",headers:{Origin:origin,Cookie:"__Host-odd_admin="+cookie,"CF-Connecting-IP":"203.0.113.9"}});
  const denied=await requireAdmin(w,{kind:"admin"},"",req,"denied","admin");
  assert.ok(!denied,denied && await denied.text());
  return req;
}
async function run(){
  const w=await site("web"), d=await site("desktop"), req=await admin(w);
  w.DB._raw.exec("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('first','first','Sample shop','t','t')");
  let calls=0,lost=false,last,redeem;
  const serve=m=>approvalTransport(w,m,origin,async(op,fields,identity)=>{
    assert.equal(identity.workspace,pair.request.workspace);
    assert.equal(identity.publicKey,pair.request.publicKey);
    assert.equal(identity.code,pair.code);
    calls++;
    return {op,fields};
  });
  global.fetch=async(url,opts)=>{
    assert.equal(url,origin+"/api/orders");
    assert.equal(opts.redirect,"manual");
    assert.equal(opts.credentials,"omit");
    assert.ok(!opts.body.includes(password));
    last=JSON.parse(opts.body);
    const res=await serve(last);
    if(last.verb==="redeem"){
      redeem=last;
      if(lost) { lost=false; throw Error("lost answer"); }
    }
    return Response.json({status:"ok",...res});
  };
  let recovery;
  const web=(op,fields={})=>webApproval(w,{op,...fields},req,async id=>{recovery=id;return {cancelled:true};});
  const desktop=(op,fields={})=>desktopApproval(d,{op,...fields});
  const start=()=>desktop("approvalStart",{url:origin,device:"Shop computer"});
  await assert.rejects(start(),/pairing/);
  const pair=await exchange(d,{op:"pair",confirm:true},"Owner");
  for(const url of ["http://admin.example.com","https://localhost","https://127.0.0.1","https://name@admin.example.com","https://admin.example.com/foo"])
    await assert.rejects(desktop("approvalStart",{url}),/HTTPS/);
  const begin=async()=>{
    const p=await start(),token=new URL(p.url).searchParams.get("oddApproval");
    const {proposal}=await web("approvalInfo",{token});
    assert.equal(proposal.code,p.code);
    assert.equal(proposal.shops[0].name,"Sample shop");
    assert.equal(proposal.device,"Shop computer");
    return {token,code:p.code,scope:proposal.scope,confirm:true,password,
      backup:{at:new Date(Date.now()-1000).toISOString(),bytes:9000,coverage:"database+files",verified:true}};
  };
  const args=await begin();
  assert.equal((await desktop("approvalPoll")).approved,false);
  await assert.rejects(webApproval(w,{op:"approvalGrant",...args},new Request(origin)),/administrator account/);
  await assert.rejects(web("approvalGrant",{...args,password:"incorrect"}),/password/);
  await assert.rejects(web("approvalGrant",{...args,code:"0000"}),/code/);
  await assert.rejects(web("approvalGrant",{...args,scope:"changed"}),/shops changed/);
  await assert.rejects(web("approvalGrant",{...args,backup:null}),/backup/);
  await assert.rejects(guidedCall(d,"read"),/expired/);
  // Two confirmations of the same request carry different backup evidence.
  // Only the one that actually won the grant may make its evidence visible.
  const rivals=[args,{...args,backup:{...args.backup,bytes:1234,coverage:"database"}}];
  const race=await Promise.allSettled(rivals.map(a=>web("approvalGrant",a)));
  assert.equal(race.filter(r=>r.status==="fulfilled").length,1);
  const winner=rivals[race.findIndex(r=>r.status==="fulfilled")];
  assert.deepEqual(JSON.parse(w.DB.q("SELECT value FROM global_settings WHERE key='hybridWebBackup'")[0].value),winner.backup);
  await assert.rejects(web("approvalGrant",args),/existing approval/);
  lost=true;
  await assert.rejects(desktop("approvalPoll"),/HTTPS/);
  const active=await desktop("approvalPoll");
  assert.equal(active.approved,true);
  assert.ok(active.expires>Date.now()+47*3600000);
  assert.ok(!active.token && !active.wrapped && !active.secret);
  await assert.rejects(serve(redeem),/expired/);
  const snapshot=d.DB.q("SELECT local FROM exchange_links WHERE kind='guidedApproval'")[0].local;
  assert.ok(!JSON.parse(snapshot).secret);
  assert.equal((await guidedCall(d,"read",{position:2})).fields.position,2);
  assert.equal(calls,1);
  await assert.rejects(serve(last),/already used/);
  await assert.rejects(serve({...last,verb:"stage"}),/approved desktop/);
  await assert.rejects(serve({...last,fields:{position:3}}),/approved desktop/);
  await assert.rejects(serve({...last,time:Date.now()+300000}),/clock/);
  await assert.rejects(approvalTransport(w,last,"https://wrong.example.com"),/expired/);
  await assert.rejects(guidedCall(d,"pair"),/Unknown/);
  w.DB._raw.exec("UPDATE orgs SET name='Revised name'");
  await assert.rejects(guidedCall(d,"stage"),/shops changed/);
  w.DB._raw.exec("UPDATE orgs SET name='Sample shop'");
  assert.equal(calls,1);
  d.DB._raw.exec("SAVEPOINT verified");
  d.DB._raw.exec("UPDATE exchange_pair SET privateMaterial='new-device'");
  await assert.rejects(guidedCall(d,"page"),/original approved/);
  d.DB._raw.exec("ROLLBACK TO verified; RELEASE verified");
  assert.equal((await guidedCall(d,"cancel",{rollback:pair.request.workspace})).op,"cancel");
  const revoke={confirm:true,id:active.id,password};
  await web("approvalRevoke",revoke);
  await assert.rejects(guidedCall(d,"page"),/expired/);
  await assert.rejects(web("approvalGrant",args),/expired/);
  const again=await begin();
  const clock=Date.now;
  try {
    Date.now=()=>clock()+11*60000;
    await assert.rejects(web("approvalInfo",{token:again.token}),/expired/);
  } finally { Date.now=clock; }
  await web("approvalGrant",again);
  const next=await desktop("approvalPoll");
  try {
    Date.now=()=>clock()+49*3600000;
    await assert.rejects(guidedCall(d,"read"),/expired/);
    await assert.rejects(serve({verb:"poll",id:next.id}),/expired/);
  } finally { Date.now=clock; }
  w.DB._raw.exec("SAVEPOINT activation");
  await exchange(w,{op:"pair",confirm:true,request:pair.request,code:pair.code},"Owner");
  await assert.rejects(guidedCall(d,"read"),/expired/);
  w.DB._raw.exec("ROLLBACK TO activation; RELEASE activation");
  await w.DB.prepare("INSERT INTO exchange_stage(id,material,startedAt) VALUES(1,?,'now')").bind(JSON.stringify({
    guided:next.id,workspace:pair.request.workspace,peer:pair.request.publicKey})).run();
  const emergency={...revoke,id:next.id};
  const resume={...emergency,reviewed:true};
  await assert.rejects(web("approvalResume",resume),/expired approval/);
  for(const env of [w,d]) await env.DB.prepare(`UPDATE exchange_links SET revision=?,local=json_set(local,'$.expires',CAST(? AS INTEGER))
    WHERE kind='guidedApproval'`).bind(Date.now()-1,Date.now()-1).run();
  assert.equal((await web("approvalInfo")).resumable,true);
  assert.equal((await desktop("approvalStatus")).expired,true);
  await assert.rejects(guidedCall(d,"page"),/expired/);
  await assert.rejects(web("approvalResume",emergency),/Review/);
  await assert.rejects(web("approvalResume",{...resume,password:"wrong"}),/password/);
  const renewed=await web("approvalResume",resume);
  assert.ok(renewed.expires>Date.now()+47*3600000);
  assert.equal((await guidedCall(d,"page")).op,"page");
  assert.equal((await desktop("approvalStatus")).expires,renewed.expires);
  assert.equal((await web("approvalInfo")).resumable,false);
  await web("approvalRevoke",emergency);
  assert.equal((await guidedCall(d,"cancelStatus")).cancelled,false);
  await assert.rejects(web("approvalResume",resume),/expired approval/);
  await assert.rejects(web("approvalEmergency",emergency),/duplicate/);
  await web("approvalEmergency",{...emergency,reviewed:true});
  assert.equal(recovery.id,next.id);
  // A confirmation remains unavailable if stage cleanup did not commit.
  assert.equal((await guidedCall(d,"cancelStatus")).cancelled,false);
  w.DB._raw.exec("DELETE FROM exchange_stage");
  assert.equal((await guidedCall(d,"cancelStatus")).cancelled,true);
  w.DB._raw.exec("UPDATE exchange_links SET local='changed' WHERE kind='guidedEmergency'");
  assert.equal((await guidedCall(d,"cancelStatus")).cancelled,false);
  await assert.rejects(guidedCall(d,"read"),/expired/);
  await web("approvalGrant",await begin());
  const original=await desktop("approvalPoll");
  await retireForRollback(w,original.id);
  await assert.rejects(guidedCall(d,"read"),/expired/);
  await assert.rejects(guidedCall(d,"cancel",{rollback:"wrong"}),/original desktop/);
  // A lost reply is acknowledged even after a different approval has taken
  // the current slot. The old device can no longer start or alter a migration.
  const rollback={rollback:pair.request.workspace};
  assert.equal((await guidedCall(d,"cancel",rollback)).cancelled,true);
  d.DB._raw.exec("SAVEPOINT original");
  await web("approvalGrant",await begin());
  const other=await desktop("approvalPoll");
  d.DB._raw.exec("ROLLBACK TO original; RELEASE original");
  assert.equal((await guidedCall(d,"cancel",rollback)).cancelled,true);
  assert.equal((await web("approvalInfo")).id,other.id);
  await assert.rejects(guidedCall(d,"stage"),/expired/);
  console.log("Guided approval, lost response, expiry, replay, revocation, activation and emergency recovery passed.");
}
const savedFetch=global.fetch;
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{global.fetch=savedFetch;});
