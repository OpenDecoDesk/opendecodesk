// Published web checkout, authenticated migration routes and a separate desktop.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {budgetShop}=require("./testlib/budget-shop");
const {exchange}=require("./functions/_lib/exchange.js");
(async()=>{
  const shop=await budgetShop({products:4}), DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  await shop.db.setLocaleSettings(DB,{timeZone:"America/Denver"});
  const desktop=(op,args={})=>exchange({DB,EDITION:"desktop"},{op,...args},"Owner");
  const web=async(op,args={})=>{
    const r=await shop.admin({action:"hybridExchange",op,...args});
    assert.equal(r.status,200,JSON.stringify(r.body).slice(0,260));
    return r.body;
  };
  const code="ABCDEFGHJKLMNPQR";
  shop.d1._raw.run("INSERT INTO gift_cards(code,last4,initialCents,balanceCents,createdAt) VALUES(?,'NPQR',10000,10000,'2026-03-04')",[code]);
  const pair=await desktop("pair",{confirm:true});
  const args={request:pair.request,code:pair.code,confirm:true,followUp:true,stock:true,gifts:true};
  const source=await web("stage",args);
  const order=shop.order(1,{items:[shop.line(0)],paymentMethod:"Pay later",hybridGiftCode:code});
  assert.equal((await shop.shop(order)).status,503);
  let after=0;
  for(let i=0;i<20;i++) {
    const b=await web("export",{after});
    const r=await desktop("import",{file:b.file,confirm:b.summary.packageId,code:source.code});
    after=r.cursor;
    if(!r.summary.more) break;
  }
  await web("accept",{file:(await desktop("return",{after:0})).file});
  const catalog=(await shop.shop(undefined,{path:"/api/catalog",method:"GET"})).body.catalog;
  assert.equal(catalog.giftRequest,true);
  assert.equal(catalog.desktopStock,true);
  assert.equal(catalog.products.find(p=>p.id==="p0").stock.M,3);
  assert.equal((await shop.shop({...order,paymentMethod:"Card"})).status,403);
  assert.equal((await shop.shop({...order,hybridGiftCode:"bad"})).status,403);
  const saved=await shop.shop(order);
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  assert.ok(!JSON.stringify(saved.body).includes(code));
  assert.equal(shop.d1.q("SELECT COUNT(*) n FROM order_payments")[0].n,0);
  const b=await web("export",{after});
  const first=await desktop("import",{file:b.file,confirm:b.summary.packageId});
  assert.equal((await desktop("status")).requests.length,1);
  const gift=await desktop("applyGift",{id:"gift/"+order.orderId,confirm:true});
  assert.ok(gift.takenCents>0);
  await web("accept",{file:(await desktop("return",{after:0})).file});
  assert.equal(shop.d1.q("SELECT paid FROM orders")[0].paid,1);
  assert.equal(shop.d1.q("SELECT COUNT(*) n FROM order_payments")[0].n,0);
  const terms=shop.order(1,{paymentMethod:"Net 30",poNumber:"TEST-PO",items:[shop.line(1)]});
  assert.equal((await shop.shop(terms)).body.net30Held,true);
  const next=await web("export",{after:first.cursor});
  await desktop("import",{file:next.file,confirm:next.summary.packageId});
  const held=DB.q("SELECT * FROM orders WHERE orderId=?",terms.orderId)[0];
  assert.ok(held.net30HeldAt && !held.net30 && !held.paid && held.poNumber==="TEST-PO");
  console.log("Migrated shop stock and desktop-confirmed online gift request: true");
})().catch(e=>{console.error(e);process.exitCode=1});
