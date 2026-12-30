// Real storefront, two Worker databases and the desktop books. No processor credentials.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { budgetShop } = require("./testlib/budget-shop");
const { createD1 } = require("./testlib/d1-shim");
const { seedSession } = require("./testlib/platform-db");
const { countD1, startWorker } = require("./testlib/query-count");

(async () => {
  const shop = await budgetShop({products:4});
  const {env,d1} = shop;
  const key = env.STRIPE_SECRET_KEY, webhook = env.STRIPE_WEBHOOK_SECRET;
  delete env.STRIPE_SECRET_KEY;
  delete env.STRIPE_WEBHOOK_SECRET;
  d1._raw.exec("DELETE FROM ready_to_ship");
  d1._raw.exec(`INSERT OR REPLACE INTO global_settings(key,value) VALUES('business','{"venmo":"Demo","zelle":"pay@example.com","mailingAddress":"Demo Street"}')`);
  const DB = await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  DB._raw.exec("UPDATE accounts SET active=0 WHERE type='stripe'");
  const worker = await startWorker(), token = "sess_" + "a".repeat(48);
  await seedSession(DB,token,new Date(Date.now()+3600000).toISOString());
  const desktop = {DB:countD1(DB), ROOT_DOMAIN:"example.com", EDITION:"desktop", PROXY_ADMIN_PASSPHRASE:"local-test-only"};
  const send = body => worker.send(desktop,"http://localhost/api/orders",{body,headers:{Cookie:"__Host-odd_admin="+token}});
  const ok = async response => {
    const r = await response;
    assert.equal(r.status,200,JSON.stringify(r.body).slice(0,300));
    return r.body;
  };
  const web = (op,data={}) => ok(shop.admin({action:"hybridExchange",op,...data}));
  const local = (op,data={}) => ok(send({action:"hybridExchange",op,...data}));
  const pair = await local("pair",{confirm:true});
  const online = await web("pair",{confirm:true,request:pair.request,code:pair.code});
  const methods = async () => (await ok(shop.shop(undefined,{path:"/api/catalog",method:"GET"}))).catalog.enabledPayments;
  assert.deepEqual(await methods(),["Venmo","Zelle","Check","Pay later"]);
  const make = paymentMethod => shop.order(1,{paymentMethod,items:[shop.line(0)]});
  for (const method of ["Card","Cash","unknown"]) assert.equal((await shop.shop(make(method))).status,403);
  const ids = {};
  for (const method of ["Venmo","Zelle","Check","Pay later"]) {
    const order = {...make(method),paid:true,paidForWork:true,paidAt:"today",net30:true,payOnDelivery:true};
    ids[method] = order.orderId;
    const result = await ok(shop.shop(order));
    assert.ok(!result.checkoutToken);
    assert.ok(!(await ok(shop.shop(order))).checkoutToken);
  }
  const orderId = ids.Venmo;
  assert.equal(d1.q("SELECT COUNT(*) n FROM orders WHERE paid=0")[0].n,4);
  assert.equal(d1.q("SELECT * FROM order_payments").length,0);
  assert.equal((await shop.admin({action:"addPayment",orderId,amount:1,method:"venmo"})).status,403);
  env.STRIPE_SECRET_KEY=key;
  assert.ok(!(await methods()).includes("Card"));
  assert.equal((await shop.shop(make("Card"))).status,403);
  env.STRIPE_WEBHOOK_SECRET=webhook;
  assert.ok((await methods()).includes("Card"));
  const {signOrderToken}=await import("./functions/_lib/http.js");
  assert.equal((await shop.shop({orderId,orgId:"club",checkoutToken:await signOrderToken(env,orderId)},{path:"/api/checkout"})).status,403);
  const card=make("Card");
  await ok(shop.shop(card));
  const transfer = async after => {
    const pkg = await web("export",{after});
    assert.equal(pkg.file.envelope[0],5,"A legacy desktop must reject collection packages");
    const data = {file:pkg.file,code:online.code,confirm:pkg.summary.packageId};
    await local("preview",data);
    const r = await local("import",data);
    assert.equal((await local("import",data)).duplicate,true);
    return r.cursor;
  };
  // A web status alone is not a receipt, even on first import.
  d1._raw.run("UPDATE orders SET paid=1,paidAt='2026-01-01',paidForWork=1 WHERE orderId=?",[orderId]);
  const cursor=await transfer(0);
  const get = id => DB.q("SELECT * FROM orders WHERE orderId=?",id)[0];
  assert.equal(get(orderId).paid,0);
  assert.ok(!get(orderId).paidAt && !get(orderId).paidForWork);
  d1._raw.run("UPDATE orders SET paid=0,paidAt=NULL,paidForWork=0 WHERE orderId=?",[orderId]);
  assert.equal(get(orderId).paymentMethod,"Venmo");
  assert.equal(DB.q("SELECT * FROM order_payments").length,0);
  assert.throws(()=>DB._raw.run("UPDATE orders SET paid=1 WHERE orderId=?",[card.orderId]),/online shop/);
  assert.throws(()=>DB._raw.run("UPDATE orders SET totalCents=1 WHERE orderId=?",[orderId]),/online shop/);
  const pay = {action:"addPayment",orderId,method:"venmo",amount:1,accountId:1,reference:"example",requestId:"hybrid-payment-1"};
  assert.equal((await send({...pay,discountRemainder:true})).status,403);
  await ok(send(pay));
  assert.equal((await ok(send(pay))).duplicate,true);
  assert.equal(get(orderId).paid,0);
  await ok(send({...pay,requestId:"hybrid-payment-2",amount:get(orderId).totalCents/100-1}));
  assert.equal(get(orderId).paid,1);
  for(const [choice,method] of [["Zelle","zelle"],["Check","check"],["Pay later","cash"]]) {
    const id=ids[choice];
    await ok(send({...pay,orderId:id,method,amount:get(id).totalCents/100,requestId:"hybrid-receipt-"+method}));
    assert.equal(get(id).paid,1);
  }
  const payment=DB.q("SELECT * FROM order_payments WHERE method='zelle'")[0];
  DB._raw.run("INSERT INTO statement_lines(accountId,lineDate,description,amountCents,fingerprint,importBatch,importedAt) VALUES(1,?,'Zelle',?,'match','b','t')",[payment.receivedAt.slice(0,10),payment.amountCents]);
  await ok(send({action:"matchStatementLine",lineId:DB.q("SELECT id FROM statement_lines")[0].id,keys:["payment:"+payment.id]}));
  assert.equal(DB.q("SELECT * FROM statement_matches").length,1);
  d1._raw.exec("UPDATE orders SET paid=0 WHERE paymentMethod='Venmo'");
  await transfer(cursor);
  assert.equal(get(orderId).paid,1);
  assert.equal(DB.q("SELECT * FROM order_payments").length,5);
  const receipt = await local("return",{after:0});
  await web("accept",{file:receipt.file});
  assert.equal(d1.q("SELECT paid FROM orders WHERE orderId=?",orderId)[0].paid,1);
  assert.equal(d1.q("SELECT * FROM order_payments").length,0);
  // Reversing a mistaken receipt during a connected session sends the correction
  // even if there is no new web activity. A replay cannot reapply the old status.
  const checkId=DB.q("SELECT id FROM order_payments WHERE method='check'")[0].id;
  await ok(send({action:"voidPayment",paymentId:checkId,reason:"Not received"}));
  assert.equal(get(ids.Check).paid,0);
  await local("connect",{url:"https://admin.example.com",minutes:15});
  const savedFetch=global.fetch;
  try {
    global.fetch=async (_,opts)=>Response.json(await web("pull",{file:JSON.parse(opts.body).file}));
    await local("sync");
    await local("sync");
  } finally { global.fetch=savedFetch; }
  await web("accept",{file:receipt.file});
  assert.equal(d1.q("SELECT paid FROM orders WHERE orderId=?",ids.Check)[0].paid,0);
  assert.equal(d1.q("SELECT paid FROM orders WHERE orderId=?",card.orderId)[0].paid,0);
  // Simulate the missing ownership link left by a pre-collection desktop.
  const split=make("Pay later");
  split.items.push(shop.line(3));
  await ok(shop.shop(split));
  const next=await transfer((await local("status")).cursor);
  const id=split.orderId;
  DB._raw.run("DELETE FROM exchange_links WHERE kind='collection' AND local=?",[id]);
  d1._raw.run("UPDATE orders SET paid=0 WHERE orderId=?",[id]);
  const repaired=await transfer(next);
  assert.equal(DB.q("SELECT local FROM exchange_links WHERE kind='collection' AND local=?",id).length,1);
  const [keep,cancel]=d1.q("SELECT id,lineTotalCents,taxCents FROM order_items WHERE orderId=? ORDER BY id",id);
  const partial={...pay,method:"cash",orderId:id,amount:(keep.lineTotalCents+keep.taxCents)/100,requestId:"split-partial-payment"};
  await ok(send(partial));
  assert.equal(get(id).paid,0);
  const firstReceipt=DB.q("SELECT receivedAt FROM order_payments WHERE orderId=?",id)[0];
  await ok(shop.admin({action:"cancelLineItem",org:"club",sheetRow:cancel.id,reason:"Customer request"}));
  // A conflicting ledger must never be silently adopted.
  DB._raw.run("DELETE FROM exchange_links WHERE kind='collection' AND local=?",[id]);
  const changed=await web("export",{after:repaired});
  const conflict=await send({action:"hybridExchange",op:"preview",file:changed.file});
  assert.match(conflict.body.message,/ownership conflict/);
  assert.equal((await local("status")).cursor,repaired);
  DB._raw.run("INSERT INTO exchange_links(kind,remote,local,revision) VALUES('collection',?,?,?)",[id,id,repaired]);
  const beforeCancel=(await local("return",{after:0})).through;
  // The import, cursor advance, paid refresh and status feed must commit together.
  DB._raw.exec(`CREATE TRIGGER fail_refresh BEFORE UPDATE OF paid ON orders
    WHEN NEW.paid=1 BEGIN SELECT RAISE(ABORT,'Simulated payment refresh failure'); END;`);
  const failed=await send({action:"hybridExchange",op:"import",file:changed.file,confirm:changed.summary.packageId});
  assert.notEqual(failed.status,200);
  assert.match(failed.body.message,/Desktop import failed.*latest receipt/);
  assert.doesNotMatch(failed.body.message,/Simulated payment refresh failure/);
  assert.equal((await local("status")).cursor,repaired);
  assert.equal(get(id).paid,0);
  assert.ok(get(id).totalCents>Math.round(partial.amount*100));
  assert.equal((await local("return",{after:beforeCancel})).count,0);
  DB._raw.exec("DROP TRIGGER fail_refresh");
  await transfer(repaired);
  assert.equal(get(id).totalCents,Math.round(partial.amount*100));
  assert.equal(get(id).paid,1);
  assert.equal(get(id).paidForWork,1);
  assert.equal(get(id).paidAt,firstReceipt.receivedAt);
  assert.equal(DB.q("SELECT * FROM order_payments WHERE orderId=?",id).length,1);
  const update=await local("return",{after:beforeCancel});
  assert.equal(update.count,1);
  // Apply the complete stream from the web's actual position.
  await web("accept",{file:(await local("return",{after:(await web("status")).cursor})).file});
  assert.equal(d1.q("SELECT paid FROM orders WHERE orderId=?",id)[0].paid,1);
  assert.equal(d1.q("SELECT * FROM order_payments").length,0);
  d1._raw.exec('DELETE FROM rate_limits');
  // Desktop approval, rejection and payment while held are separate decisions.
  const catalog = async () => (await ok(shop.shop(undefined,{path:"/api/catalog",method:"GET"}))).catalog;
  assert.equal((await catalog()).net30Offered,true);
  assert.equal((await catalog()).hybridWeb,true);
  const held=[];
  const onlineOrder = id => d1.q("SELECT * FROM orders WHERE orderId=?",id)[0];
  for (const poNumber of ["PO-12","PO-13",""]) {
    const body={...make("Net 30"),poNumber,paid:true,paidForWork:true,net30:true,poAcceptedAt:"today",payOnDelivery:true};
    held.push(body.orderId);
    for(let n=0;n<2;n++){
      const saved=await ok(shop.shop(body));
      assert.equal(saved.net30Held,true);
      assert.ok(!saved.checkoutToken);
    }
    const row=onlineOrder(body.orderId);
    assert.ok(row.net30HeldAt && !row.net30ConfirmHash);
    assert.ok(!row.paid && !row.paidForWork && !row.net30 && !row.poAcceptedAt && !row.payOnDelivery);
  }
  const [approved,refused,early]=held;
  for(const action of ["confirmNet30Hold","refuseNet30Hold","confirmNet30Order"])
    assert.equal((await shop.admin({action,orderId:approved})).status,403);
  const syncTerms=async()=>{
    const pkg=await web("export",{after:(await local("status")).cursor});
    await local("import",{file:pkg.file,confirm:pkg.summary.packageId});
  };
  await syncTerms();
  for (const id of held) assert.ok(get(id).net30HeldAt && !get(id).paid && !get(id).net30);
  assert.equal(get(approved).poNumber,"PO-12");
  await shop.db.setGlobalSettings(DB,{enabledPayments:{net30:true}});
  await ok(send({action:"confirmNet30Hold",orderId:approved}));
  await ok(send({action:"acceptOrderPo",orderId:approved,seenPo:"PO-12"}));
  assert.ok(get(approved).net30 && get(approved).poAcceptedAt && !get(approved).paid);
  await ok(send({action:"refuseNet30Hold",orderId:refused}));
  assert.ok(!get(refused).net30HeldAt && !get(refused).paid && !get(refused).poNumber);
  const decisions=await local("return",{after:(await web("status")).cursor});
  await web("accept",{file:decisions.file});
  assert.ok(onlineOrder(approved).net30 && onlineOrder(approved).poAcceptedAt && !onlineOrder(approved).net30HeldAt);
  assert.ok(!onlineOrder(refused).net30 && !onlineOrder(refused).net30HeldAt && !onlineOrder(refused).poNumber);
  assert.ok(onlineOrder(early).net30HeldAt);
  for (const id of held) assert.equal(onlineOrder(id).paid,0);
  for(const id of [early,approved]){
    await ok(send({...pay,orderId:id,method:"check",amount:get(id).totalCents/100,requestId:"terms-"+id}));
    assert.ok(get(id).paid && !get(id).net30HeldAt);
    assert.equal(onlineOrder(id).paid,0);
  }
  await web("accept",{file:(await local("return",{after:(await web("status")).cursor})).file});
  await web("accept",{file:decisions.file});
  for(const id of [early,approved]) assert.equal(onlineOrder(id).paid,1);
  assert.equal(onlineOrder(refused).paid,0);
  assert.equal(d1.q("SELECT * FROM order_payments").length,0);
  d1._raw.exec("UPDATE orders SET customerName=customerName WHERE paymentMethod='Net 30'");
  await syncTerms();
  assert.ok(get(approved).paid && get(approved).poAcceptedAt && !get(refused).net30HeldAt);
  d1._raw.exec(`UPDATE orgs SET enabledPayments='{"venmo":false,"card":false,"net30":false}' WHERE orgId='club'`);
  await shop.db.publishShop(d1,"club","test");
  assert.equal((await catalog()).net30Offered,false);
  assert.equal((await shop.shop(make("Net 30"))).status,403);
  await shop.db.setGlobalSettings(d1,{enabledPayments:{zelle:false}});
  assert.deepEqual(await methods(),["Check","Pay later"]);
  for (const method of ["Venmo","Zelle","Card"]) assert.equal((await shop.shop(make(method))).status,403);
  console.log("Hybrid manual checkout, desktop settlement, reconciliation and return: true");
})().catch(e=>{console.error(e);process.exitCode=1});
