// Two people editing the same order or product, on the real Orders list and product form: someone else's save is not
// overwritten without asking (functions/_lib/db.js orderChangedSince), what was typed stays, and one's own saves one
// after another never ask. The rules window by window are in test644_changed_by_someone_else.js.
import { test, expect, openAdmin } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";

const address = { name: "Casey Customer", line1: "12 Sample Rd", line2: "", city: "Springfield", state: "OH", zip: "45501" };
const clash = (page) => page.getByRole("dialog", { name: /was changed while you had it open/ });
// Another user's page, which sends a save of its own.
async function colleague(as) {
  const other = await as("manager");
  await openAdmin(other, "home");
  return (body) => other.evaluate((b) => hoopApi_(b), body);
}

test("Order windows: one's own saves in a row never ask, someone else's change does", async ({ page, api, as }) => {
  const shop = await makeShop(api, { prefix: "pair" }), customer = await as(null);
  const { orderId } = await placeOrder(customer, shop);
  const org = shop.orgId, theirs = await colleague(as);
  const orderNow = async () => (await api("getOrdersByIds", { org, orderIds: [orderId] })).orders[0];
  await theirs({ action: "setShippingInfo", org, orderId, shippingAddress: address, totalWeightOz: 12, shippingCost: 5, shippingMethod: "USPS", parcelLength: 8, parcelWidth: 6, parcelHeight: 3 });
  await openAdmin(page, "orders/" + org);
  const run = (name, ...args) => page.evaluate(([n, a]) => { window[n](...a); }, [name, args]);
  const windows = [
    { open: () => run("editOrder", org, orderId), field: '[data-field="qty"]', save: "#editOrderSave", values: ["2", "3", "4"], read: (o) => String(o.items[0].qty),
      theirs: (o) => ({ action: "editOrder", org, orderId, removals: [], additions: [], updates: [{ itemId: o.items[0].sheetRow, productId: o.items[0].productId, size: o.items[0].size, qty: 9 }] }) },
    { open: () => run("setShippingInfo", org, orderId), field: "#shipCity", save: "#shipSave", values: [" Dayton ", "Toledo", "Akron"], read: (o) => o.shippingAddress.city,
      theirs: () => ({ action: "setShippingInfo", org, orderId, shippingAddress: { ...address, line1: "9 Other St" }, totalWeightOz: 12, shippingCost: 5, shippingMethod: "USPS", parcelLength: 8, parcelWidth: 6, parcelHeight: 3 }) },
    { open: () => run("bulkEditCustomerInfo", org, [orderId]), field: "#ecName", save: "#editCustForm button[type=submit]", values: [" Casey One ", "Casey Two", "Casey Three"], read: (o) => o.customerName,
      theirs: () => ({ action: "updateCustomerInfo", org, orderIds: [orderId], customerName: "Their Casey" }) },
    { open: () => run("showRushFeeModal_", org, orderId), before: () => page.locator("#rfOn").check(), field: "#rfAmount", save: "#rfSave", values: ["11", "12", "13"], read: (o) => String(o.rushFee),
      theirs: () => ({ action: "setRushFee", org, orderId, requested: true, pending: false, amount: 44 }) },
    { open: () => run("showOrderDates_", org, orderId), field: ".od-due", save: "#odSave", values: ["2032-01-01", "2032-01-02", "2032-01-03"], read: (o) => o.dueDate,
      theirs: () => ({ action: "setOrderDates", org, orderId, dates: {}, dueDate: "2032-04-04" }) },
  ];
  for (const w of windows) {
    const type = async (v) => { if (w.before) await w.before(); const f = page.locator(w.field).first(); await expect(f).toBeVisible(); await f.fill(v); };
    for (const v of w.values.slice(0, 2)) {
      await w.open(); await type(v); await page.locator(w.save).click();
      await expect(page.locator(w.field)).toHaveCount(0);
      await expect(clash(page)).toHaveCount(0);
      await expect.poll(async () => w.read(await orderNow())).toBe(v.trim());
    }
    await w.open(); await type(w.values[2]);
    await theirs(w.theirs(await orderNow()));
    await page.locator(w.save).click();
    await expect(clash(page)).toContainText("Your changes aren't saved yet");
    await clash(page).getByRole("button", { name: "Back to my changes" }).click();
    await expect(page.locator(w.field).first()).toHaveValue(w.values[2]);
    expect(w.read(await orderNow())).not.toBe(w.values[2]);
    await page.locator(w.save).click();
    await clash(page).getByRole("button", { name: "Save mine anyway" }).click();
    await expect(page.locator(w.field)).toHaveCount(0);
    await expect.poll(async () => w.read(await orderNow())).toBe(w.values[2]);
  }
});

test("Edit items at a phone's width: the question fits, and Load theirs opens the order as it is now", async ({ page, api, as }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  const shop = await makeShop(api, { prefix: "pairp" }), customer = await as(null);
  const { orderId } = await placeOrder(customer, shop);
  const org = shop.orgId, theirs = await colleague(as);
  await openAdmin(page, "orders/" + org);
  await page.evaluate(([o, id]) => { editOrder(o, id); }, [org, orderId]);
  await page.locator('[data-field="qty"]').fill("2");
  const it = (await api("getOrdersByIds", { org, orderIds: [orderId] })).orders[0].items[0];
  await theirs({ action: "editOrder", org, orderId, removals: [], additions: [], updates: [{ itemId: it.sheetRow, productId: it.productId, size: it.size, qty: 7 }] });
  await page.locator("#editOrderSave").click();
  await expect(clash(page)).toBeVisible();
  for (const b of await clash(page).getByRole("button").all()) { const r = await b.boundingBox(); expect(r.x).toBeGreaterThanOrEqual(0); expect(r.x + r.width).toBeLessThanOrEqual(375); }
  await clash(page).getByRole("button", { name: "Load theirs" }).click();
  await expect(page.locator('[data-field="qty"]')).toHaveValue("7");
});

test("The product form: saved twice in a row, then a colleague's price is not put back", async ({ page, api, as }) => {
  const shop = await makeShop(api, { prefix: "pairprod" }), org = shop.orgId, theirs = await colleague(as);
  const products = async () => (await api("listProducts", { org })).products;
  const p = (await products())[0], name = () => page.locator("#prodFormName");
  const open = async () => { await openAdmin(page, `catalog/orgs/${org}/products/${p.productId}/edit`); await expect(name()).toBeVisible(); await expect(page.locator("#productDesignSection")).not.toBeEmpty(); };
  const save = () => page.locator("#prodFormSave, button", { hasText: /^Save changes$/ }).first().click();
  for (const n of ["First name", "Second name"]) {
    await open(); await name().fill(n); await save();
    await expect(name()).toHaveCount(0);
    expect((await products())[0].name).toBe(n);
  }
  await open(); await name().fill("Mine");
  const now = (await products())[0];
  await theirs({ ...now, action: "updateProduct", org, pricingMode: "flat", flatPrice: 77 });
  await save();
  await expect(clash(page)).toContainText("prices");
  await clash(page).getByRole("button", { name: "Back to my changes" }).click();
  await expect(name()).toHaveValue("Mine");
  await save(); await clash(page).getByRole("button", { name: "Load theirs" }).click();
  await expect(page.locator("#prodFormFlatPrice")).toHaveValue(/^77/);
  await name().fill("Mine again"); await save();
  await expect(name()).toHaveCount(0);
  const after = (await products())[0];
  expect([after.name, after.flatPrice]).toEqual(["Mine again", 77]);
});
