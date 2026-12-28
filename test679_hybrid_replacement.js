// Verify the original daily and offline exchange credentials are retired together.
const assert=require("node:assert/strict"), fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {seedSession}=require("./testlib/platform-db");
const {requireAdmin,setUserPassword}=require("./functions/_lib/adminAuth.js");
const {exchange,transport,sealGiftRequest}=require("./functions/_lib/exchange.js");
const {insertOrder}=require("./functions/_lib/db.js");
const {webApproval,desktopApproval,approvalTransport}=require("./functions/_lib/hybridApproval.js");
const origin="https://admin.example.com", password="test replacement administrator";
const cookie="sess_"+"e".repeat(48);
async function site(EDITION) {
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return {DB,EDITION,PROXY_ADMIN_PASSPHRASE:password,SIGNING_SECRET:password};
}
const saved=global.fetch;
async function run(){
  const w=await site("web"),d=await site("desktop");
  const user=await seedSession(w.DB,cookie,new Date(Date.now()+3600000).toISOString());
  await setUserPassword(w,user,password);
  const req=new Request(origin+"/api/orders",{method:"POST",headers:{Origin:origin,Cookie:"__Host-odd_admin="+cookie,"CF-Connecting-IP":"203.0.113.9"}});
  assert.equal(await requireAdmin(w,{kind:"admin"},"",req,"denied","admin"),null);
  let oldPull,lose=false;
  global.fetch=async(url,opt)=>{
    const m=JSON.parse(opt.body);
    if(m.op==="pull") {
      oldPull=m.file;
      return Response.json(await transport(w,m.file));
    }
    const result=await approvalTransport(w,m,origin);
    if(lose && result.receipt){ lose=false; throw Error("lost"); }
    return Response.json({status:"ok",...result});
  };
  const desktop=(op,fields={})=>desktopApproval(d,{op,...fields});
  const web=(op,args)=>webApproval(w,{op,...args},req);
  const call=(s,op,data={})=>exchange(s,{op,...data},"Owner");
  const pair=s=>s.DB.q("SELECT * FROM exchange_pair")[0];
  const start=()=>desktop("approvalReplaceStart",{url:origin,device:"Replacement counter",confirm:true});
  w.DB._raw.exec("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Shop','t','t')");
  const request=await call(d,"pair",{confirm:true});
  const accepted=await call(w,"pair",{...request,confirm:true});
  const page=await call(w,"export",{after:0});
  await call(d,"import",{file:page.file,code:accepted.code,confirm:page.summary.packageId});
  await call(d,"connect",{url:origin,minutes:5});
  await call(d,"sync");
  const oldReturn=await call(d,"return",{after:0});
  const oldDesktop=pair(d),oldWeb=pair(w);
  await assert.rejects(start(),/Restore/);
  d.DB._raw.exec("INSERT INTO exchange_links VALUES('hybridHealth','restore','now',0)");
  d.DB._raw.exec("INSERT INTO exchange_requests VALUES('gift/a','a','Review','t',NULL)");
  await assert.rejects(start(),/gift card/);
  d.DB._raw.exec("DELETE FROM exchange_requests");
  const pending=await start();
  assert.equal((await desktop("approvalReplaceStatus")).url,pending.url);
  const token=new URL(pending.url).searchParams.get("oddReplace");
  const info=()=>web("approvalReplaceInfo",{token});
  w.DB._raw.exec("SAVEPOINT mismatch; UPDATE exchange_pair SET acknowledged=0");
  await assert.rejects(info(),/does not match/);
  w.DB._raw.exec("ROLLBACK TO mismatch; RELEASE mismatch");
  w.DB._raw.exec("INSERT INTO exchange_links VALUES('giftRequest','new','sealed',0)");
  await assert.rejects(info(),/gift card/);
  w.DB._raw.exec("DELETE FROM exchange_links WHERE kind='giftRequest'");
  const {proposal}=await info();
  assert.equal(pending.code,proposal.code);
  assert.equal((await desktop("approvalReplacePoll")).pending,true);
  const grant={token,confirm:true,password,scope:proposal.scope,code:pending.code};
  await assert.rejects(web("approvalReplaceGrant",{...grant,password:"wrong"}),/password/);
  await assert.rejects(web("approvalReplaceGrant",{...grant,code:"wrong"}),/request no longer/);
  // Checkout starts under the old pairing but does not try to commit until after rotation.
  w.DB._raw.exec("INSERT INTO exchange_links VALUES('migration','web','{\"gifts\":true}',0)");
  const oldGift=await sealGiftRequest(w.DB,"NEW","ABCDEFGHJKLMNPQR");
  assert.ok(oldGift);
  assert.equal((await web("approvalReplaceGrant",grant)).replaced,true);
  await assert.rejects(web("approvalReplaceGrant",grant),/no longer/);
  await assert.rejects(transport(w,oldPull));
  await assert.rejects(call(w,"accept",{file:oldReturn.file}));
  const order={orderId:"NEW",orgId:"shop",customerName:"Customer",contact:"",paymentMethod:"Pay later",
    placedAt:"2026-04-01T12:00:00Z",subtotal:5,total:5,shippingCost:0};
  const items=[{productId:"tee",type:"shirt",name:"Tee",unitPrice:5,qty:1,lineTotal:5,size:""}];
  await assert.rejects(insertOrder(w.DB,order,items,{exchangeGift:oldGift}),/NOT NULL/);
  assert.equal(w.DB.q("SELECT 1 FROM orders WHERE orderId='NEW'").length,0);
  w.DB._raw.exec("DELETE FROM exchange_links WHERE kind='migration' AND remote='web'");
  lose=true;
  await assert.rejects(desktop("approvalReplacePoll"),/HTTPS/);
  assert.equal((await desktop("approvalReplacePoll")).replaced,true);
  assert.equal(pair(w).workspace,oldWeb.workspace);
  assert.equal(pair(d).workspace,oldDesktop.workspace);
  assert.equal(pair(d).peer,pair(w).publicMaterial);
  assert.equal(pair(w).peer,pair(d).publicMaterial);
  assert.equal(pair(w).channel,pair(d).channel);
  assert.notEqual(pair(d).channel,oldDesktop.channel);
  assert.notEqual(pair(d).publicMaterial,oldDesktop.publicMaterial);
  assert.notEqual(pair(w).publicMaterial,oldWeb.publicMaterial);
  assert.equal(d.DB.q("SELECT 1 FROM exchange_links WHERE kind='hybridHealth' AND remote='restore'").length,0);
  await assert.rejects(call(d,"import",{file:page.file,code:accepted.code,confirm:page.summary.packageId}));
  await call(d,"sync");
  console.log("Verified restore replacement, gift checkout rollback, fresh daily keys and old file retirement passed.");
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{global.fetch=saved;});
