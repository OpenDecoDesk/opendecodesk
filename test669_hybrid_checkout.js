// Published storefront, signed processor events and a separate production workspace.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {budgetShop}=require("./testlib/budget-shop");
const {createD1}=require("./testlib/d1-shim");
(async()=>{
  const shop=await budgetShop({products:4});
  const {exchange}=await import("./functions/_lib/exchange.js");
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  const local=(op,data={})=>exchange({DB,EDITION:"desktop"},{op,...data},"Owner");
  const desktop=await local("pair",{confirm:true});
  const web=(op,data={})=>shop.admin({action:"hybridExchange",op,...data});
  const pair=()=>web("pair",{confirm:true,code:desktop.code,request:desktop.request});
  const stockOnly=await pair();
  assert.match(stockOnly.body.message,/Ready-to-ship stock remains for club .*made-to-order/);
  assert.doesNotMatch(stockOnly.body.message,/Net 30|Gift card|payment history|delivery history/);
  shop.d1._raw.exec(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,net30,payOnDelivery)
      VALUES('TERMS','club','Private name','','t',1,0),('DELIVERY','club','Private name','','t',0,1);
    INSERT INTO order_payments(orderId,amountCents,method,receivedAt,voidedAt,reference,giftCardId)
      VALUES('DELIVERY',500,'zelle','t','t','private reference',1);
    INSERT INTO gift_cards(code,last4,initialCents,balanceCents,status,createdAt)
      VALUES('private-code','1234',500,0,'void','t')`);
  const denied=await pair();
  assert.equal(denied.status,400);
  for (const part of ["Ready-to-ship", "Net 30 history includes order TERMS", "delivery history includes order DELIVERY",
    "Gift card payment history includes order DELIVERY", "Gift card history", "No changes were made"]) assert.ok(denied.body.message.includes(part),denied.body.message);
  assert.doesNotMatch(denied.body.message,/private|1234/i);
  assert.equal(shop.d1.q("SELECT * FROM exchange_pair").length,0);
  shop.d1._raw.exec("DELETE FROM gift_cards; UPDATE orders SET isTest=1 WHERE orderId IN ('TERMS','DELIVERY')");
  assert.doesNotMatch((await pair()).body.message,/Net 30|payment history|delivery history/);
  shop.d1._raw.exec("DELETE FROM order_payments; DELETE FROM orders WHERE isTest=1");
  shop.d1._raw.exec("DELETE FROM ready_to_ship");
  const online=await pair();
  assert.equal(online.status,200,online.body.message);
  const card=shop.order(1,{paymentMethod:"Card",paid:true,paidAt:"today",items:[shop.line(0)]});
  const order=await shop.shop(card);
  assert.equal(order.status,200,order.body.message);
  const {orderId}=card;
  const page=await shop.shop({orderId,orgId:"club",checkoutToken:order.body.checkoutToken},{path:"/api/checkout"});
  assert.equal(page.status,200,page.body.message);
  const charge="line_items[0][price_data][unit_amount]";
  const amount=Number(shop.stripe.filter(x=>x.body[charge]).pop().body[charge]);
  async function transfer(after) {
    const r=await web("export",{after});
    assert.equal(r.status,200,r.body.message);
    const data={file:r.body.file,code:online.body.code};
    const preview=await local("preview",data);
    assert.equal(preview.summary.totals.sales,amount);
    return local("import",{...data,confirm:preview.summary.packageId});
  }
  const pending=await shop.stripeEvent("checkout.session.completed",{id:"cs_"+orderId,payment_status:"unpaid",
    amount_total:amount,payment_intent:"pi_"+orderId,metadata:{orderId,orgId:"club"}});
  assert.equal(pending.status,200);
  assert.equal(shop.d1.q("SELECT paid FROM orders WHERE orderId=?",orderId)[0].paid,0);
  assert.equal(shop.d1.q("SELECT * FROM order_payments WHERE orderId=?",orderId).length,0);
  // A stale paid flag without a processor receipt must never settle the desktop order.
  shop.d1._raw.run("UPDATE orders SET paid=1,paidForWork=1 WHERE orderId=?",[orderId]);
  const first=await transfer(0);
  assert.equal(DB.q("SELECT paidForWork FROM orders")[0].paidForWork,0);
  shop.d1._raw.run("UPDATE orders SET paid=0,paidForWork=0 WHERE orderId=?",[orderId]);
  assert.equal(DB.q("SELECT paid FROM orders")[0].paid,0);
  const paid=await shop.stripeEvent("checkout.session.completed",{id:"cs_"+orderId,payment_status:"paid",
    amount_total:amount,payment_intent:"pi_"+orderId,metadata:{orderId,orgId:"club"}});
  assert.equal(paid.status,200);
  const second=await transfer(first.cursor);
  assert.equal(second.summary.newOrders,0);
  assert.equal(second.summary.newPayments,1);
  assert.equal(DB.q("SELECT paid FROM orders")[0].paid,1);
  assert.equal(DB.q("SELECT amountCents FROM order_payments")[0].amountCents,amount);
  console.log("Online card checkout, later Stripe payment and desktop import: true");
})().catch(e=>{console.error(e);process.exitCode=1});
