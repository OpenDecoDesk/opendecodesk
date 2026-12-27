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
  for (const method of ["Card","Net 30","Cash","unknown"]) assert.equal((await shop.shop(make(method))).status,403);
  const ids = {};
  for (const method of ["Venmo","Zelle","Check","Pay later"]) {
    const order = make(method);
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
    const data = {file:pkg.file,code:online.code,confirm:pkg.summary.packageId};
    await local("preview",data);
    const r = await local("import",data);
    assert.equal((await local("import",data)).duplicate,true);
    return r.cursor;
  };
  const cursor=await transfer(0);
  const get = id => DB.q("SELECT * FROM orders WHERE orderId=?",id)[0];
  assert.equal(get(orderId).paid,0);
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
  d1._raw.exec(`UPDATE orgs SET enabledPayments='{"venmo":false,"card":false}' WHERE orgId='club'`);
  await shop.db.publishShop(d1,"club","test");
  await shop.db.setGlobalSettings(d1,{enabledPayments:{zelle:false}});
  assert.deepEqual(await methods(),["Check","Pay later"]);
  for (const method of ["Venmo","Zelle","Card"]) assert.equal((await shop.shop(make(method))).status,403);
  console.log("Hybrid manual checkout, desktop settlement, reconciliation and return: true");
})().catch(e=>{console.error(e);process.exitCode=1});
