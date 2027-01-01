// Two independent ledgers. Exercise manual cutover, retries and processor ownership.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const {createD1} = require("./testlib/d1-shim");
const {exchange,transport} = require("./functions/_lib/exchange.js");
const {addOrderPayment,voidPayment,sendOrderInvoice} = require("./functions/_lib/db.js");
const call = (env,op,body={})=>exchange(env,{op,...body},"Admin");
const run = (env,q)=>env.DB._raw.exec(q);
const one = (env,q)=>env.DB.q(q)[0];
async function site(EDITION) {
  const DB = await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return {DB,EDITION};
}
async function setup(mixed=false) {
  const web=await site("web"), local=await site("desktop");
  run(web,`INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('store','store','Store','t','t');
    UPDATE accounts SET name='Shop Venmo' WHERE id=3;`);
  for(const method of ["venmo","cash","zelle","check","other","test"]) {
    run(web,`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod)
      VALUES('${method}','store','Sample','','2026-01-01T12:00:00Z',1000,1000,'${method}');
      INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
      VALUES('${method}','store','Tee','shirt',1,1000,1000);`);
  }
  run(web,`UPDATE orders SET isTest=1 WHERE orderId='test';
    INSERT INTO order_payments(orderId,amountCents,method,receivedAt,accountId,reference,feeCents,kind,voidedAt,voidReason)
    VALUES('venmo',600,'venmo','2026-02-10T12:00:00Z',3,'private receipt',17,'payment',NULL,''),
      ('cash',1000,'cash','2026-02-11',4,'',0,'payment',NULL,''),
      ('cash',-200,'cash','2026-02-12',4,'',0,'refund',NULL,''),
      ('zelle',1000,'zelle','2026-02-12',1,'',0,'payment',NULL,''),
      ('check',1000,'check','2026-02-12',1,'',0,'payment','2026-02-13','returned'),
      ('other',100,'other','2026-02-12',NULL,'',0,'payment',NULL,''),
      ('test',999,'other','2026-02-12',NULL,'',0,'payment',NULL,'');`);
  if(mixed) run(web,`INSERT INTO order_payments(orderId,amountCents,method,receivedAt,accountId,externalRef)
    VALUES('venmo',400,'card','2026-02-10',5,'pi_mixed');
    INSERT INTO checkout_sessions VALUES('other','cs_pending',900,'t','t');`);
  const check=fs.readFileSync("docs/hybrid-pairing-check.sql","utf8");
  run(web,`INSERT INTO design_verifications(token,orderId,orgId,customerEmail,sentAt,status) VALUES
    ('sample','test','store','test@example.org','2026-01-01','pending'),
    ('first','cash','store','buyer@example.org','2026-01-02','pending'),
    ('current','cash','store','buyer@example.org','2026-01-02','pending'),
    ('earlier','cash','store','buyer@example.org','2026-01-01','approved')`);
  assert.deepEqual(web.DB.q(check),[{blocker:"Pending design approval",records:1,example:null}]);
  run(web,"UPDATE design_verifications SET status='approved' WHERE token='current'");
  assert.deepEqual(web.DB.q(check),[]);
  const {token}=await sendOrderInvoice(web.DB,{orderId:"venmo",orgId:"store",sentTo:"customer@example.com"});
  const invoice=async()=>{
    const {onRequestGet}=require("./functions/api/invoice.js");
    const request=new Request("https://store.example.com/api/invoice?token="+token);
    const response=await onRequestGet({request,env:{...web,STRIPE_SECRET_KEY:"sk_test_dummy"}});
    assert.equal(response.status,200);
    return (await response.json()).invoice;
  };
  assert.equal((await invoice()).balanceDue,mixed ? 0 : 4);
  const desktop=await call(local,"pair",{confirm:true});
  const online=await call(web,"pair",{confirm:true,request:desktop.request,code:desktop.code});
  const batch=await call(web,"export",{after:0});
  assert.equal(batch.file.envelope[0],5);
  assert.ok(!JSON.stringify(batch.file).includes("private receipt"));
  assert.equal(batch.summary.historicalPayments,6);
  return {web,local,invoice,ask:{file:batch.file,code:online.code,confirm:batch.summary.packageId}};
}
(async()=>{
  // An existing terminal receipt is a real ledger entry even without a Stripe ID.
  const source=await site("web"), target=await site("desktop");
  run(source,`INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('store','store','Store','t','t');
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod)
      VALUES('terminal','store','Sample','','2026-01-01',1000,1000,'Card');
    INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
      VALUES('terminal','store','Tee','shirt',1,1000,1000);`);
  await addOrderPayment(source.DB,"terminal",10,"Terminal","",{method:"card",accountId:5,receivedAt:"2026-01-02"});
  const flags="SELECT paid,paidAt,paidForWork FROM orders WHERE orderId='terminal'";
  assert.deepEqual(one(source,flags),{paid:1,paidAt:"2026-01-02",paidForWork:1});
  const pairing=await call(target,"pair",{confirm:true});
  const paired=await call(source,"pair",{confirm:true,request:pairing.request,code:pairing.code});
  const page=await call(source,"export",{after:0});
  await call(target,"import",{file:page.file,code:paired.code,confirm:page.summary.packageId});
  assert.deepEqual(one(target,flags),one(source,flags));
  assert.equal(one(target,"SELECT SUM(amountCents) n FROM order_payments WHERE orderId='terminal'").n,1000);

  const {web,local,ask,invoice}=await setup();
  assert.deepEqual((await invoice()).payments,[]);
  run(local,`UPDATE accounts SET active=0 WHERE type IN ('stripe','cash');
    INSERT INTO accounts(name,type,createdAt,updatedAt) VALUES('Second','venmo','t','t');`);
  await assert.rejects(call(local,"preview",ask),/Shop Venmo/);
  run(local,"UPDATE accounts SET name='Shop Venmo' WHERE name='Second'");
  await assert.rejects(call(local,"import",ask),/active desktop account.*cash/i);
  assert.equal(one(local,"SELECT cursor FROM exchange_pair").cursor,0);
  assert.equal(one(local,"SELECT COUNT(*) n FROM orders").n,0);
  run(local,"UPDATE accounts SET active=1 WHERE type='cash'; INSERT INTO closed_periods(month,closedAt) VALUES('2026-02','t')");
  await assert.rejects(call(local,"import",ask),/closed/);
  run(local,"DELETE FROM closed_periods");
  const {summary}=await call(local,"preview",ask);
  assert.equal(summary.newPayments,6);
  assert.equal(summary.newOrders,5);
  assert.equal(summary.totals.payments,2700);
  assert.equal(summary.totals.refunds,-200);
  assert.equal(summary.totals.fees,17);
  assert.ok(summary.accountMappings.includes("venmo → Shop Venmo"));
  assert.equal(one(local,"SELECT COUNT(*) n FROM order_payments").n,0);
  const first=await call(local,"import",ask);
  assert.ok((await call(local,"import",ask)).duplicate);
  const payment=m=>one(local,"SELECT * FROM order_payments WHERE method='"+m+"'");
  assert.equal(payment("venmo").accountId,6);
  assert.equal(payment("venmo").feeCents,17);
  assert.equal(payment("venmo").reference,"private receipt");
  assert.equal(payment("venmo").receivedAt,"2026-02-10T12:00:00Z");
  assert.equal(payment("cash").accountId,4);
  assert.equal(payment("other").accountId,1);
  assert.equal(payment("check").voidReason,"returned");
  assert.equal(one(local,"SELECT SUM(amountCents) n FROM order_payments WHERE voidedAt IS NULL").n,2500);
  const paid=(env,id)=>one(env,"SELECT paid FROM orders WHERE orderId='"+id+"'").paid;
  assert.equal(paid(local,"zelle"),1);
  assert.equal(paid(local,"check"),0);
  assert.equal(paid(local,"venmo"),0);
  await addOrderPayment(local.DB,"venmo",4,"remaining","",{method:"cash"});
  assert.equal(paid(local,"venmo"),1);
  await voidPayment(local.DB,payment("zelle").id,"mistake");
  run(web,"UPDATE orders SET paid=1 WHERE orderId='zelle'; UPDATE orders SET paid=0 WHERE orderId='venmo'");
  const next=await call(web,"export",{after:first.cursor});
  const result=await call(local,"import",{file:next.file,confirm:next.summary.packageId});
  assert.equal(result.summary.newPayments,0);
  assert.equal(payment("zelle").voidReason,"mistake");
  assert.equal(paid(local,"zelle"),0);
  assert.equal(paid(local,"venmo"),1);
  assert.equal((await invoice()).balanceDue,null);
  await call(web,"accept",{file:(await call(local,"return",{after:0})).file});
  assert.equal(paid(web,"venmo"),1);
  assert.equal((await invoice()).paid,true);
  assert.equal((await invoice()).balanceDue,0);
  assert.deepEqual((await invoice()).payments,[]);
  assert.equal(paid(web,"zelle"),0);
  assert.equal(one(web,"SELECT COUNT(*) n FROM order_payments WHERE orderId='venmo'").n,1);

  const mixed=await setup(true);
  assert.equal((await mixed.invoice()).desktopCollection,false);
  const applied=await call(mixed.local,"import",mixed.ask);
  assert.ok(applied.summary.warnings.some(w=>w.includes("Shop Venmo")));
  for(const id of ["venmo","other"]) {
    assert.throws(()=>run(mixed.local,"UPDATE orders SET paid=1 WHERE orderId='"+id+"'"),/online shop/);
  }
  assert.equal(one(mixed.local,"SELECT accountId FROM order_payments WHERE method='card'").accountId,5);
  run(mixed.web,"UPDATE order_payments SET feeCents=32 WHERE method='card'");
  const original=global.fetch;
  try {
    global.fetch=async(_,opts)=>Response.json({status:"ok",...await transport(mixed.web,JSON.parse(opts.body).file)});
    await call(mixed.local,"connect",{url:"https://admin.example.com",minutes:15});
    await call(mixed.local,"sync");
  } finally { global.fetch=original; }
  assert.equal(one(mixed.local,"SELECT feeCents FROM order_payments WHERE method='card'").feeCents,32);
  assert.equal(one(mixed.local,"SELECT COUNT(*) n FROM order_payments").n,7);
  console.log("Historical payments, retry safety, desktop corrections and mixed collections: true");
})().catch(e=>{console.error(e);process.exitCode=1});
