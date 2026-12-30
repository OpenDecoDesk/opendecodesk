const assert=require("node:assert/strict");
const fs=require("node:fs");
const {Miniflare}=require("miniflare");
const {splitSql}=require("./desktop/migrate");
const {exchange}=require("./functions/_lib/exchange.js");
const {sendOrderInvoice}=require("./functions/_lib/db.js");
const {onRequestGet,onRequestPost}=require("./functions/api/invoice.js");
(async()=>{
  const {metered}=await import("./perf/lib/hybrid-pilot.mjs");
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["WEB","DESK"]});
  try {
    const site=async(name,EDITION)=>{
      const DB=await mf.getD1Database(name);
      await DB.batch(splitSql(fs.readFileSync("schema.sql","utf8")).map(s=>DB.prepare(s)));
      return {DB,EDITION,STRIPE_SECRET_KEY:"example"};
    };
    const web=await site("WEB","web"), desk=await site("DESK","desktop");
    const call=(env,op,data={})=>exchange(env,{op,...data},"Owner");
    const make=id=>web.DB.batch([
      web.DB.prepare("INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod) VALUES(?,'shop','Buyer','','2026-01-01',1000,1000,'Card')").bind(id),
      web.DB.prepare("INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES(?,'shop','Tee','shirt',1,1000,1000)").bind(id)
    ]);
    await web.DB.prepare("INSERT INTO orgs(orgId,name,subdomain,createdAt,updatedAt) VALUES('shop','Shop','shop','t','t')").run();
    await make("A");
    const {token}=await sendOrderInvoice(web.DB,{orderId:"A",orgId:"shop",sentTo:"buyer@example.com"});
    const invoice=async(action)=>{
      const stats={read:0,written:0,statements:0};
      const request=new Request("https://shop.example.com/api/invoice?token="+token,action?{method:"POST",body:JSON.stringify({token,action})}:{});
      const response=await (action?onRequestPost:onRequestGet)({request,env:{...web,DB:metered(web.DB,stats)}});
      if(!action) console.log("invoice",stats);
      return {status:response.status,...await response.json().then(({invoice})=>({invoice}))};
    };
    assert.equal((await invoice()).invoice.balanceDue,10);
    const {request,code}=await call(desk,"pair",{confirm:true});
    const paired=await call(web,"pair",{confirm:true,request,code});
    const batch=async after=>{
      const stats={read:0,written:0,statements:0};
      const {file,summary}=await call({...web,DB:metered(web.DB,stats)},"export",{after});
      console.log("export",stats);
      return {file,confirm:summary.packageId,code:paired.code};
    };
    const {cursor}=await call(desk,"import",await batch(0));
    const view=(await invoice()).invoice;
    assert.ok(view.payments.includes("Card"));
    assert.equal(view.delivery.locked,"shop");
    assert.deepEqual(view.addOns,{});
    for(const action of ["applyCode","removeCode","setDelivery","applyGiftCard","setInvoicePo"])
      assert.equal((await invoice(action)).status,409);
    // Signed web history from an earlier release. A second sale and a card
    // receipt are waiting behind this invoice. A review cannot skip either.
    await web.DB.prepare("UPDATE orders SET shippingMethod='Courier',shippingCostCents=400,discountCents=100,totalCents=1300 WHERE orderId='A'").run();
    await make("B");
    await web.DB.prepare("INSERT INTO order_payments(orderId,amountCents,method,receivedAt,externalRef) VALUES('B',1000,'card','2026-01-01','pi_test')").run();
    const page=await batch(cursor);
    await assert.rejects(call(desk,"import",page),/Invoice changed/);
    assert.equal((await call(desk,"status")).cursor,cursor);
    const preview=await call(desk,"preview",page);
    assert.deepEqual(preview.summary.invoiceCorrections,["A"]);
    const reviewed={...page,reviewInvoice:page.confirm};
    await desk.DB.prepare("INSERT INTO closed_periods(month,closedAt) VALUES('2026-01','t')").run();
    await assert.rejects(call(desk,"import",reviewed),/period/);
    await desk.DB.prepare("DELETE FROM closed_periods").run();
    // With the separate period-review feature, reopening alone cannot release a hold.
    const hold=(await call(desk,"status")).health?.hold;
    if(hold){
      assert.equal(hold.month,"2026-01");
      await assert.rejects(call(desk,"import",reviewed),/Website connection/);
      await call(desk,"reviewPeriod",{id:hold.id,owner:"Bookkeeper",confirm:true});
    }
    const accepted=await call(desk,"import",reviewed);
    assert.ok((await call(desk,"import",reviewed)).duplicate);
    assert.equal((await desk.DB.prepare("SELECT totalCents FROM orders WHERE orderId='A'").first()).totalCents,1300);
    assert.equal((await desk.DB.prepare("SELECT COUNT(*) n FROM order_payments WHERE orderId='B'").first()).n,1);
    await web.DB.prepare("UPDATE orders SET customerName='Changed' WHERE orderId='A'").run();
    const invalid=await batch(accepted.cursor);
    await assert.rejects(call(desk,"import",{...invalid,reviewInvoice:invalid.confirm}),/Order conflict/);
  } finally {await mf.dispose()}
})().catch(e=>{console.error(e);process.exitCode=1});
