// Background sync, contact warnings and migration reminders. Only local SQLite and mock mail.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock.js");
const { automaticSync, hybridHealth, contactWarning, migrationAlert } = require("./functions/_lib/hybridHealth.js");
const { exchange, transport } = require("./functions/_lib/exchange.js");
const { runDailyDigest } = require("./functions/api/daily-digest.js");
const { createHybridTimer } = require("./desktop/hybrid-timer.js");

async function site(EDITION) {
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return { DB, EDITION };
}
const sql=(env,s,...args)=>env.DB.q(s,...args);
const call=(env,op,props={})=>exchange(env,{op,...props},"Owner");
const wait=()=>new Promise(done=>setImmediate(done));

async function lifecycle(){
  const ticks=new Map(), runs=[];
  let busy=false,finish;
  const timer=createHybridTimer(()=>busy ? null : {runHybrid(force){runs.push(force);return new Promise(done=>{finish=done;});}},console.error,
    {setTimeout(f,delay){ticks.set(f,delay);return f;},clearTimeout(f){ticks.delete(f);}});
  async function tick(delay){
    assert.equal(ticks.size,1);
    const [[f,d]]=ticks;
    assert.equal(d,delay);
    ticks.delete(f);f();await wait();
  }
  timer.start();
  await tick(1000);
  timer.request(true);timer.request(true);
  assert.deepEqual(runs,[true]);
  finish(300000);await wait();
  await tick(1000);
  assert.deepEqual(runs,[true,true]);
  finish(3000);await wait();
  busy=true;await tick(3000);
  busy=false;await tick(2000);
  assert.deepEqual(runs,[true,true,false]);
  let stopped=false;
  const pending=timer.stop().then(()=>{stopped=true;});
  await wait();assert(!stopped);
  finish(1000);await pending;timer.request(true);
  assert.equal(ticks.size,0);
}

(async()=>{
  await lifecycle();
  const desktop=await site("desktop"), web=await site("web");
  const {mod:worker}=await require("./testlib/query-count.js").startWorker();
  const isolated={...await site("desktop"),HYBRID_WORKSPACE:'{"active":true}',PROXY_ADMIN_PASSPHRASE:"disposable local store",SIGNING_SECRET:"s".repeat(40)};
  for (const endpoint of ["upload","admin-users","agent","daily-digest","shippo-label","orders"]) {
    const res=await worker.handleRequest(new Request("http://localhost/api/"+endpoint,{method:"POST",headers:{"content-type":"application/json",origin:"http://localhost"},body:JSON.stringify({action:"createOrg"})}),isolated,{waitUntil:()=>{}});
    assert.equal(res.status,409,endpoint+" "+await res.text());
  }
  for (const cron of ["campaigns","desktop","hybrid","hybrid-wake"]) {
    assert.equal((await worker.handleScheduled({cron},isolated)).ran,false);
  }
  const ask=await call(desktop,"pair",{confirm:true});
  sql(web,"INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('club','club','Store','t','t')");
  const accepted=await call(web,"pair",{...ask,confirm:true});
  const first=await call(web,"export",{after:0});
  await call(desktop,"import",{file:first.file,code:accepted.code,confirm:first.summary.packageId});
  const url="https://admin.example.org";
  await call(desktop,"connect",{url,minutes:5});
  const mail=[],oldFetch=global.fetch;
  let attempts=0;
  global.fetch=async (to,opts)=>{
    if(captureMail(to,opts,mail)) return MAIL_OK;
    assert.equal(to,url+"/api/orders");
    attempts++;
    return Response.json(await transport(web,JSON.parse(opts.body).file));
  };
  try {
    sql(web,"INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('A','club','Alex','','2026-04-01')");
    sql(web,"INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('A','club','Tee','shirt',1,500,500)");
    await automaticSync(desktop,exchange,true);
    assert.equal(attempts,1);
    const status=await call(desktop,"status");
    assert.equal(status.receipts[0].actor,"Automatic sync",status.health.warning);
    assert(status.lastSync && status.health.nextCheck);
    const last=(await call(web,"status")).health.lastContact;
    assert(last);
    await automaticSync(desktop,exchange);
    await automaticSync({...desktop,HYBRID_WORKSPACE:"{}"},exchange,true);
    await automaticSync(web,exchange,true);
    assert.equal(attempts,1);
    await automaticSync(desktop,exchange,true);
    assert.equal(attempts,2);
    assert.equal((await call(web,"status")).health.lastContact,last);
    await call(desktop,"connect",{minutes:0});
    assert.equal((await call(desktop,"status")).remoteUrl,url);
    await automaticSync(desktop,exchange,true);
    assert.equal(attempts,2);
    await call(desktop,"connect",{url,minutes:5});
    sql(desktop,"INSERT INTO exchange_links VALUES('hybridHealth','restore','review',0)");
    await automaticSync(desktop,exchange,true);
    assert.equal(attempts,2);
    assert.equal((await call(desktop,"status")).health.restoredAt,"review");
    await assert.rejects(call(desktop,"resumeAfterRestore",{confirm:true,restoredAt:"old"}),/changed/);
    sql(desktop,"INSERT INTO exchange_links VALUES('replacement','pending',?,?)",JSON.stringify({restoredAt:"review"}),Date.now()+600000);
    await assert.rejects(call(desktop,"resumeAfterRestore",{confirm:true,restoredAt:"review"}),/replacement is pending/);
    sql(desktop,"DELETE FROM exchange_links WHERE kind='replacement'");
    await call(desktop,"resumeAfterRestore",{confirm:true,restoredAt:"review"});
    let now=Date.now()+1000;
    let failures=0;
    const interrupted=async()=>{ failures++;throw Object.assign(Error("Desktop could not reach the web shop."),{exchange:true}); };
    for(const seconds of [30,60,120,240,480,900,900]) {
      await automaticSync(desktop,interrupted,failures===0,()=>now);
      const state=(await call(desktop,"status")).health;
      assert.equal(Date.parse(state.nextCheck),now+seconds*1000);
      assert.equal(state.retrying,failures<4);
      assert.equal(!!state.warning,failures>=4);
      const prior=failures;
      await automaticSync(desktop,interrupted,false,()=>now+1000);
      assert.equal(failures,prior);
      now+=seconds*1000;
    }
    await automaticSync(desktop,async()=>({more:false}),true);
    assert.equal((await call(desktop,"status")).health.warning,"");
    const before=(await call(desktop,"status")).lastSync;
    await automaticSync(desktop,async()=>{throw new Error("internal detail");},true);
    const failed=await call(desktop,"status");
    assert.equal(failed.lastSync,before);
    assert.match(failed.health.warning,/Automatic sync failed/);
    sql(desktop,"INSERT INTO exchange_links VALUES('syncWarning','history','Stop',0)");
    await automaticSync(desktop,exchange,true);
    assert.equal(attempts,2);
    assert.equal(await contactWarning(web.DB,Date.parse(last)+86399999),"");
    assert.match(await contactWarning(web.DB,Date.parse(last)+86400000),/24 hours/);
    sql(web,"UPDATE exchange_pair SET lastSync='2001-01-01T00:00:00Z'");
    await runDailyDigest({...web,...MAIL_ENV,OWNER_EMAIL:"owner@shop.example",EMAIL_FROM:"shop@shop.example",ROOT_DOMAIN:"shop.example"},"scheduled");
    assert.match(mail[0]?.body,/24 hours/);
    assert.match(mail[0]?.htmlBody,/24 hours/);
    sql(web,"UPDATE exchange_pair SET revoked=1");
    assert.equal(await contactWarning(web.DB),"");
  } finally {global.fetch=oldFetch;}
  const stage=await site("web"),now=Date.now(),s={guided:true,staged:true,side:"web",lastProgress:new Date(now).toISOString()};
  const { runDatabase, resolveTimeZone }=require("./functions/_lib/db.js");
  sql(stage,"INSERT OR REPLACE INTO global_settings(key,value) VALUES('locale','{}')");
  async function checkStage(expected){
    const DB=runDatabase(stage.DB,{scheduled:true});
    await resolveTimeZone({...stage,DB});
    assert.equal(DB.scheduledMigration(),expected);
    assert.equal(DB.queriesUsed(),1);
  }
  await checkStage(0);
  sql(stage,"INSERT INTO exchange_stage(id,material,startedAt) VALUES(1,?,?)",JSON.stringify(s),s.lastProgress);
  await checkStage(1);
  let sent=0;
  const send=async (env,body)=>{assert.match(body.hybridWarning,/no progress/);sent++;return true;};
  await migrationAlert(stage,now+1799999,send);
  assert.equal(sent,0);
  assert.match((await hybridHealth(stage.DB,s,now+1800000)).warning,/no progress/);
  await migrationAlert(stage,now+1800000,async()=>false);
  await migrationAlert(stage,now+1800001,send);
  await migrationAlert(stage,now+3600000,send);
  assert.equal(sent,1);
  await migrationAlert(stage,now+86400000+1800001,send);
  assert.equal(sent,2);
  console.log("Automatic sync, review gates, contact and migration alerts passed.");
})().catch(e=>{ console.error(e);process.exitCode=1; });
