const assert = require("node:assert/strict");
const { budgetShop } = require("./testlib/budget-shop");

(async () => {
  const { db, d1, admin } = await budgetShop({ products: 4 });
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
  await db.discardShopChanges(d1, "second");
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
  console.log("Global products – all checks passed");
})().catch(e => { console.error(e); process.exitCode = 1; });
