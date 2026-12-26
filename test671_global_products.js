const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createD1 } = require("./testlib/d1-shim");
const { budgetShop } = require("./testlib/budget-shop");

// A web update can serve requests before its database migrations finish.
async function checkShopUpgrade(db) {
  const d1 = await createD1();
  d1.execFile(fs.readFileSync("testlib/schema-pre-0006.sql","utf8"));
  const add = orgId => db.createOrg(d1, {orgId, subdomain:orgId, name:orgId, showShipEstimate:true});
  for (const file of fs.readdirSync("migrations").filter(f => /^\d{4}_.*\.sql$/.test(f) && f >= "0006").sort()) {
    d1.execFile(fs.readFileSync("migrations/" + file,"utf8"));
    if (!/^014[1-4]_/.test(file)) continue;
    const id = "shop" + file.slice(0,4);
    await add(id);
    assert.equal(d1.q("SELECT showShipEstimate FROM orgs WHERE orgId=?",id)[0].showShipEstimate,1);
    await assert.rejects(add(id),/UNIQUE/);
  }
  assert.equal(d1.q("SELECT count(*) n FROM orgs WHERE orgId LIKE 'shop014%'")[0].n,4);
  // Unrelated failures must still roll back shop creation.
  d1._raw.exec("DROP TABLE product_files");
  await assert.rejects(add("broken"),/no such table: (?:main\.)?product_files/);
  assert.equal(d1.q("SELECT 1 FROM orgs WHERE orgId='broken'").length,0);
}

(async () => {
  const shop = await budgetShop({ products: 4 });
  const { db, d1, admin } = shop;
  await checkShopUpgrade(db);
  const add = orgId => db.createOrg(d1, { orgId, subdomain: orgId, name: orgId, ready: true });
  const get = async org => (await db.getProductsByIds(d1, org, ["p3"]))[0];
  const preview = async (org, globalProduct, visible = true) =>
    (await admin({ action: "listProducts", org, globalPreview: "p3", globalProduct, visible })).body.impact;
  const save = async (org, name, mode, confirmation, visible = true) => {
    const globalProduct = mode === "share";
    return admin({ action: "updateProduct", org, productId: "p3", type: "shirt", name, visible,
      pricingMode: "flat", flatPrice: 15, globalProduct, globalMode: mode,
      globalConfirmation: confirmation ?? (await preview(org, globalProduct, visible)).confirmation });
  };
  const ok = async (...args) => {
    const r = await save(...args);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  await add("second");
  await db.publishShop(d1, "second");
  const initial = await preview("club", true);
  assert.deepEqual(initial.live, ["Example Club (club)"]);
  assert.deepEqual(initial.draft, ["Example Club (club)", "second (second)"]);
  assert.equal((await save("club", "Unconfirmed", "share", "")).status, 409);
  await add("third");
  assert.equal((await save("club", "Stale", "share", initial.confirmation)).status, 409);
  assert.equal(await get("second"), undefined);
  // A failed fan-out rolls back the edit, new rows and any link inserts together.
  d1._raw.exec("CREATE TRIGGER reject_copy BEFORE INSERT ON products WHEN NEW.orgId='third' BEGIN SELECT RAISE(ABORT,'copy failed'); END");
  const original = await get("club");
  await assert.rejects(db.updateProduct(d1,"club",{ ...original, name:"Rollback" },"share"),/copy failed/);
  assert.equal((await get("club")).name, original.name);
  assert.equal(await get("second"), undefined);
  assert.equal((await d1.prepare("SELECT count(*) n FROM product_blank_links WHERE productId='p3'").first()).n, 1);
  d1._raw.exec("DROP TRIGGER reject_copy");
  await ok("club", "Global", "share");
  const overwrite = await admin({action:"createProduct",org:"second",productId:"p3",type:"shirt",name:"Replacement",pricingMode:"flat",flatPrice:10});
  assert.equal(overwrite.status,409);
  assert.match((await db.applyProductPrices(d1,"second","p3",[{price:10}])).problems[0],/global product/);
  assert.equal((await get("second")).globalProduct, true);
  assert.equal((await get("third")).name, "Global");
  assert.equal((await preview("club", true)).live.length, 2);
  await db.publishShop(d1, "second");
  assert.equal((await preview("club", true)).live.length, 3);
  await add("future");
  assert.equal((await get("future")).name, "Global");
  assert.equal((await d1.prepare("SELECT count(*) n FROM product_blank_links WHERE productId='p3'").first()).n, 4);
  await db.setProductVisible(d1, "third", "p3", false);
  const old = await preview("second", true);
  await db.setProductVisible(d1, "future", "p3", false);
  assert.equal((await save("second", "Late", "share", old.confirmation)).status, 409);
  await ok("second", "Edited", "share");
  await db.setProductGraphicColorBlocked(d1, "second", "p3", 1, "Black", true);
  const plan = await db.planDiscardShopChanges(d1, "second");
  assert.deepEqual(plan.restore[0].fields, ["blockedGraphicColorsJson"]);
  assert.deepEqual(plan.publishOnly, ["Edited"]);
  await db.discardShopChanges(d1, "second");
  assert.deepEqual((await get("second")).blockedGraphicColors, []);
  assert.equal((await db.planDiscardShopChanges(d1, "second")).anything, false);
  await db.publishShop(d1, "second");
  await db.setProductGraphicColorBlocked(d1, "second", "p3", 1, "Black", true);
  await db.discardShopChanges(d1, "second");
  assert.equal((await db.getPublishState(d1, ["second"])).second.state, "current");
  const digital = await admin({action:"updateProduct",org:"second",productId:"p3",name:"Download",type:"shirt",
    digital:true,globalProduct:true,pricingMode:"flat",flatPrice:15,visible:true,
    globalConfirmation:(await preview("second",true)).confirmation});
  assert.equal(digital.status,409);
  assert.match(digital.body.message,/stop sharing/i);
  assert.equal((await get("club")).digital,false);
  assert.equal((await get("second")).name, "Edited");
  assert.equal((await get("second")).globalProduct, true);
  assert.equal((await get("club")).name, "Edited");
  assert.equal((await get("third")).visible, false);
  assert.equal((await save("second", "No choice", "unknown")).status, 409);
  await ok("second", "Local", "keep");
  assert.equal((await get("club")).name, "Edited");
  assert.equal((await get("second")).name, "Local");
  assert.equal((await get("club")).visible, true);
  assert.equal((await get("third")).visible, false);
  assert.equal(!!(await get("club")).globalProduct, false);
  await add("later");
  assert.equal(await get("later"), undefined);
  assert.equal((await preview("second", true)).relink, true);
  await ok("second", "Again", "share");
  await ok("second", "Mine", "hide");
  assert.equal((await get("club")).visible, false);
  assert.equal((await get("second")).visible, true);
  await ok("club", "Third time", "share");
  // Even without history or stock, an older client cannot remove copies.
  assert.equal((await save("club", "Blocked", "remove")).status, 409);
  assert.equal((await get("club")).name, "Third time");
  assert.equal((await get("second")).globalProduct, true);
  d1._raw.exec(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents)
    VALUES('OLD','second','Sample','','2026-01-01',1500,1500);
    INSERT INTO order_items(orderId,orgId,productId,name,type,lineTotalCents,unitPriceCents)
    VALUES('OLD','second','p3','Example','shirt',1500,1500);`);
  await ok("club", "Final", "hide");
  assert.equal((await get("second")).visible, false);
  assert.equal((await d1.prepare("SELECT productId FROM order_items WHERE orderId='OLD'").first()).productId, "p3");
  assert.equal((await d1.prepare("SELECT count(*) n FROM product_blank_links WHERE productId='p3'").first()).n, 5);
  await add("independent");
  await db.createProduct(d1, "independent", { productId: "p3", type: "shirt", name: "Unrelated", pricingMode: "flat", flatPrice: 5 });
  assert.match((await preview("club", true)).error, /different product/);
  assert.equal((await save("club", "Conflict", "share", "fake")).status, 409);
  assert.equal((await get("independent")).name, "Unrelated");
  // One configurable item and one fixed transfer. Neither is safe to sell
  // without setting up artwork in a shop that has never published a snapshot.
  await db.setOrgDeliveryOptions(d1,"third",[{type:"pickup",label:"Pickup"}]);
  shop.shopUrl = shop.shopUrl.replace("club.", "third.");
  for (const id of ["p0","p1"]) {
    const [product] = await db.getProductsByIds(d1,"club",[id]);
    const impact = await db.globalProductPreview(d1,"club",id,true,true);
    assert.equal(impact.needsArt,true);
    assert.deepEqual(impact.draft,["Example Club (club)"]);
    await db.updateProduct(d1,"club",product,"share");
    assert.equal((await db.getProductsByIds(d1,"third",[id]))[0].visible,false);
    const order = shop.order(1,{orgId:"third",items:[{productId:id,size:id==="p0"?"M":"OSFA",qty:1}]});
    const rejected = await shop.shop(order);
    assert.equal(rejected.status,400,JSON.stringify(rejected.body));
    assert.match(rejected.body.message,/available|hidden/i);
    assert.equal(shop.lines(order.orderId).length,0);
  }
  await add("newshop");
  assert.deepEqual((await db.getProductsByOrg(d1,"newshop",true)).map(p=>p.productId),[]);
  console.log("Global products – all checks passed");
})().catch(e => { console.error(e); process.exitCode = 1; });
