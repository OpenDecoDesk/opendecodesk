// Run against the local D1 engine. Measure each operation without fixture setup.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Miniflare } = require("miniflare");
const { splitSql } = require("./desktop/migrate");
const lib = require(process.cwd() + "/functions/_lib/db.js");
(async () => {
  const { metered } = await import("./perf/lib/hybrid-pilot.mjs");
  const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response()}}", d1Databases: ["DB"] });
  try {
    const db = await mf.getD1Database("DB");
    await db.batch(splitSql(fs.readFileSync("schema.sql", "utf8")).map(sql => db.prepare(sql)));
    const measure = async (label, fn) => {
      const stats = {read:0, written:0, statements:0};
      const result = await fn(metered(db, stats));
      assert.ok(!stats.incomplete);
      console.log(label, JSON.stringify(stats));
      return result;
    };
    await db.prepare("INSERT INTO orgs(orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t')").run();
    await db.prepare("INSERT INTO products(productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('tee','club','shirt','Club Tee','flat',2000,'t','t')").run();
    const price = d => lib.priceItem(d,"club","tee","OSFA",1,true,null,{cart:[{productId:"tee"}]});
    const refused = await measure("Unavailable personalization", d => price(d).then(()=>false, e=>/Personalization isn.t available/.test(e.message)));
    await db.prepare("UPDATE products SET personalizationPriceCents=0 WHERE productId='tee'").run();
    const free = await measure("Free personalization", price);
    assert.equal(free.personalizationFee,0);
    const old = "2021-01-01T00:00:00.000Z";
    const code = (await lib.saveDiscountCode(db, {code:"SAVE10", kind:"percent", percent:10, maxUses:10})).code;
    const tee = {productId:"tee",name:"Tee",type:"shirt",size:"OSFA",qty:1,unitPrice:20};
    const card = {...tee, productId:"__giftcard__", name:"Gift card", unitPrice:50};
    const make = async (orderId, items) => {
      await lib.insertOrder(db,{orderId,orgId:"club",customerName:"Example",contact:"demo@example.com",paymentMethod:"Check",placedAt:old},items,{});
      return measure(orderId,d=>lib.applyOrderDiscountCode(d,{orderId,code:"SAVE10",now:old}));
    };
    const mixed = await make("Mixed",[tee,card]);
    const plain = await make("Goods",[tee]);
    assert.ok(plain.ok && mixed.ok);
    await db.prepare("UPDATE orders SET net30=1 WHERE orderId='Mixed'").run();
    const history = await measure("Code history",d=>lib.getDiscountCode(d,code.id));
    const gift = await make("Gift",[card]);
    assert.ok(refused);
    assert.equal(gift.ok,false);
    assert.equal((await db.prepare("SELECT discountCents FROM orders WHERE orderId='Mixed'").first()).discountCents,200);
    assert.deepEqual(history.uses.filter(u=>u.staleHold).map(u=>u.orderId),["Goods"]);
    await db.prepare("INSERT INTO checkout_sessions VALUES('Goods','test',1800,?,'2099-01-01')").bind(old).run();
    assert.ok(!(await lib.getDiscountCode(db,code.id)).uses.some(u=>u.staleHold));
  } finally { await mf.dispose(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
