// Signed-in UI and real Worker requests against two installations.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim");
const { countD1,startWorker } = require("./testlib/query-count");
const { seedSession } = require("./testlib/platform-db");

async function install(desktop) {
  const db = await createD1();
  db.execFile(fs.readFileSync("schema.sql","utf8"));
  const worker = await startWorker();
  const token = "sess_"+"a".repeat(48), staff="sess_"+"b".repeat(48);
  const until = new Date(Date.now()+3600000).toISOString();
  await seedSession(db,token,until);
  await seedSession(db,staff,until,{role:"manager",email:"manager@example.com"});
  const env = {STRIPE_SECRET_KEY:"sk_test_example",STRIPE_WEBHOOK_SECRET:"whsec_example",DB:countD1(db),ROOT_DOMAIN:"example.com",EDITION:desktop?"desktop":"web",PROXY_ADMIN_PASSPHRASE:"local-test-only"};
  const send=(body,cookie=token)=>worker.send(env,(desktop?"http://localhost":"https://admin.example.com")+"/api/orders",
    {body,headers:{Cookie:"__Host-odd_admin="+cookie}});
  const status = {action:"hybridExchange",op:"status"};
  assert.equal((await send(status,staff)).status,403);
  const api=async body=>{
    const r=await send(body);
    assert.equal(r.status,200,JSON.stringify(r.body).slice(0,160));
    return r.body;
  };
  const dom=new JSDOM("<main></main>"), doc=dom.window.document, saved=[];
  const url={createObjectURL(blob){saved.push(blob);return "blob:test";},revokeObjectURL(){}};
  dom.window.HTMLAnchorElement.prototype.click=()=>{};
  const uiApi=async body=>{
    const r=await send(body);
    if(r.status!==200) throw Object.assign(new Error(r.body.message),{code:r.body.code});
    return r.body;
  };
  const render=new Function("document","adminApi_","URL","location","showToast","setTimeout",
    fs.readFileSync("public/admin-exchange.js","utf8")+"\nreturn renderExchange_;")(doc,uiApi,url,{reload(){}},()=>{},f=>f());
  const app=doc.querySelector("main");
  await render(app);
  const input=type=>app.querySelector("input[type="+type+"]");
  async function click(name) {
    const button=[...app.querySelectorAll("button")].find(b=>b.textContent===name);
    assert.ok(button,app.textContent.slice(-300));
    await button.onclick();
  }
  await click("Manual file exchange");
  function select(data) {
    Object.defineProperty(input("file"),"files",{configurable:true,value:[{size:120,text:async()=>JSON.stringify(data)}]});
  }
  return {app,db,send,api,env,input,click,select,refresh:()=>render(app),code:()=>app.querySelector("code")?.textContent,
    file:async()=>JSON.parse(await saved.pop().text()),close:()=>dom.window.close()};
}
(async()=>{
  const local=await install(true), online=await install(false);
  online.db._raw.exec(`
    INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('club','club','Club','t','t');
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents) VALUES('WEB1','club','Pat','','2026-03-18',500,500);
    INSERT INTO order_items(orderId,orgId,name,type,lineTotalCents,unitPriceCents) VALUES('WEB1','club','Scarf','shirt',500,500);
    INSERT INTO order_payments(orderId,amountCents,method,receivedAt,accountId) VALUES('WEB1',100,'cash','2026-03-18',4);
    INSERT INTO checkout_sessions VALUES('WEB1','cs_web',400,'t','t');`);
  await local.click("Prepare pairing file");
  assert.match(local.app.textContent,/Confirm the ownership/);
  local.input("checkbox").checked=true;
  await local.click("Prepare pairing file");
  await local.click("Save desktop pairing file");
  online.select(await local.file());
  online.input("text").value=local.code();
  online.input("checkbox").checked=true;
  const code=local.code();
  online.input("text").value="bad code";
  online.env.STRIPE_WEBHOOK_SECRET=online.env.STRIPE_SECRET_KEY="";
  await online.click("Enable hybrid exchange");
  const alert=online.app.querySelector('[role="alert"]');
  assert.equal(alert.hidden,false);
  assert.equal(alert.previousElementSibling.textContent,"Enable hybrid exchange");
  assert.equal(alert.previousElementSibling.disabled,false);
  assert.equal(alert.ownerDocument.activeElement,alert);
  assert.match(alert.textContent,/compare its code/);
  assert.doesNotMatch(alert.textContent,/STRIPE_SECRET_KEY|sk_test_example|whsec_example/);
  assert.equal(online.input("text").value,"bad code");
  assert.equal(online.db.q("SELECT * FROM exchange_pair").length,0);
  online.input("text").value=code;
  await online.click("Enable hybrid exchange");
  assert.equal(alert.isConnected,false);
  assert.equal((await online.api({action:"listOrgs"})).splitSide,"web");
  for(const action of ["getAccountantExport","recordRefund","createLocalSale","bulkSetFulfillmentStage","buyGiftCard"]) {
    const r=await online.send({action});
    assert.equal(r.status,403,action);
    assert.match(r.body.message,/paired desktop/);
  }
  assert.equal((await online.send({paymentMethod:"Cash"})).status,403);
  await online.click("Prepare export");
  await online.click("Download encrypted file");
  const pkg=await online.file();
  local.select(pkg);
  local.input("text").value=online.code();
  await local.click("Preview import");
  assert.match(local.app.textContent,/1 new orders/);
  assert.match(local.app.textContent,/1 historical non-card/);
  assert.match(local.app.textContent,/cash → Cash on hand/);
  await local.click("Import and record receipt");
  assert.match(local.app.textContent,/position 2/);
  local.select(pkg);
  await local.click("Preview import");
  assert.match(local.app.textContent,/Already imported/);
  const board=await local.api({action:"getBoardOrders"});
  assert.equal(board.orders[0].orderId,"WEB1");
  assert.equal((await online.send({action:"hybridExchange",op:"import",file:pkg})).status,400);
  assert.equal((await online.send({action:"hybridExchange",op:"pull",file:{}})).status,403);
  local.db._raw.exec("UPDATE orders SET shippedAt='2026-03-16',trackingNumber='TRK' WHERE orderId='WEB1'");
  await local.click("Save return file");
  online.select(await local.file());
  await online.click("Apply receipt and status");
  assert.match(online.app.textContent,/Desktop confirmed through 2/);
  assert.equal(online.db.q("SELECT trackingNumber FROM orders")[0].trackingNumber,"TRK");
  // Drive both HTTP handlers, with no admin session on the web leg.
  const originalFetch=global.fetch;
  global.fetch=async(url,options)=>{
    const r=await online.send(JSON.parse(options.body),"");
    return Response.json(r.body,{status:r.status});
  };
  try {
    await local.api({action:"hybridExchange",op:"connect",url:"https://admin.example.com",minutes:15});
    online.db._raw.exec("UPDATE orders SET paid=1 WHERE orderId='WEB1'");
    const synced=await local.api({action:"hybridExchange",op:"sync"});
    assert.equal(synced.summary.newOrders,0);
    assert.equal(local.db.q("SELECT paid FROM orders")[0].paid,1);
    online.db._raw.exec("SAVEPOINT matching; UPDATE exchange_links SET local='different-'||local WHERE kind='sentCheckpoint'");
    const stopped=await local.send({action:"hybridExchange",op:"sync"});
    assert.equal(stopped.status,400);
    assert.equal(stopped.body.code,"exchange_history");
    await local.refresh();
    assert.match(local.app.textContent,/Automatic retries are paused/);
    assert.match(local.app.textContent,/web history.*restore/);
    online.db._raw.exec("ROLLBACK TO matching; RELEASE matching");
    await local.click("Sync now");
    assert.doesNotMatch(local.app.textContent,/Automatic retries are paused/);
    // Enable the same shared-stock markers as a completed staged migration.
    local.db._raw.exec(`SAVEPOINT shared;
      INSERT INTO exchange_links VALUES('migration','verified','verified',1);
      INSERT INTO exchange_links VALUES('migration','options','{"stock":1}',1)`);
    online.db._raw.exec("SAVEPOINT shared; INSERT INTO exchange_links VALUES('publication','stock','old',7)");
    await local.click("Sync now");
    assert.match(local.app.textContent,/Republish verified stock/);
    await local.click("Republish verified stock");
    assert.match(local.app.textContent,/Confirm the inventory check first/);
    local.input("checkbox").checked=true;
    await local.click("Republish verified stock");
    assert.equal(online.db.q("SELECT revision FROM exchange_links WHERE kind='publication'")[0].revision,8);
    assert.doesNotMatch(local.app.textContent,/Republish verified stock|Automatic retries are paused/);
    for(const site of [online,local]) site.db._raw.exec("ROLLBACK TO shared; RELEASE shared");
  } finally { global.fetch=originalFetch; }
  // A stale desktop form cannot make an imported product global.
  online.db._raw.exec("INSERT INTO products(orgId,productId,type,name,pricingMode,flatPriceCents,createdAt,updatedAt) VALUES('club','tee','shirt','Online tee','flat',1500,'t','t')");
  const batch=await online.api({action:"hybridExchange",op:"export",after:local.db.q("SELECT cursor FROM exchange_pair")[0].cursor});
  await local.api({action:"hybridExchange",op:"import",file:batch.file,confirm:batch.summary.packageId});
  const org=local.db.q("SELECT local FROM exchange_links WHERE kind='shop' AND remote='club'")[0].local;
  const listed=await local.api({action:"listProducts",org});
  assert.equal(listed.products[0].sharingManagedOnline,true);
  const preview=await local.api({action:"listProducts",org,globalPreview:"tee",globalProduct:true,visible:true});
  assert.match(preview.impact.error,/online shop/);
  const blocked=await local.send({action:"updateProduct",org,productId:"tee",name:"Online tee",type:"shirt",
    pricingMode:"flat",flatPrice:15,visible:true,globalProduct:true,globalConfirmation:"stale"});
  assert.equal(blocked.status,409,JSON.stringify(blocked.body));
  assert.match(blocked.body.message,/online shop/);
  local.close(); online.close();
  const staged=await install(false),desk=await install(true);
  await staged.click("Analyze this installation");
  assert.match(staged.app.textContent,/Outstanding cards/);
  await staged.click("Check order attachments");
  assert.match(staged.app.textContent,/attachments checked/);
  desk.input("checkbox").checked=true;
  await desk.click("Prepare pairing file");
  await desk.click("Save desktop pairing file");
  staged.select(await desk.file());
  staged.input("text").value=desk.code();
  for(const input of staged.app.querySelectorAll("input[type=checkbox]")) input.checked=true;
  await staged.click("Prepare readiness report for desktop");
  desk.select(await staged.file());
  desk.input("text").value=staged.app.textContent.match(/with code (.*?)\. No sales/)[1];
  await desk.click("Preview import");
  assert.match(desk.app.textContent,/No conflicts detected/);
  await staged.click("Pause web sales and start migration");
  assert.match(staged.app.textContent,/Migration paused/);
  await staged.click("Cancel before export");
  assert.match(staged.app.textContent,/Standalone installation/);
  staged.close();desk.close();
  console.log("Admin-only web to desktop exchange, receipt, replay and board: true");
})().catch(e=>{console.error(e);process.exitCode=1});
