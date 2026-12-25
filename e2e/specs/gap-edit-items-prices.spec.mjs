// Edit items shows what its changed and new lines will cost before it is saved: the server's own prices (priceOrderEdit,
// which writes nothing), so what a line taken off gives back is right. Each case saves, and compares with what was shown.
//
// Every test makes its own shop and orders and only looks at those: other specs run beside this one.
import { test, expect, openAdmin, toast, uniq, orderAction } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";

const TEE = { name: "Sample Tee", price: 20 }, CAP = { name: "Sample Cap", price: 40, type: "cap", idPrefix: "cap" };
const cell = (page, id) => page.locator(`tr[data-order="${id}"]`).first().locator("td[data-action-td]");
const getOrder = async (api, shop, id) => (await api("getOrders", { org: shop.orgId })).orders.find(o => o.orderId === id);
const change = async (api, shop, more, publish = true) => {
  const p = (await api("listProducts", { org: shop.orgId })).products.find(x => x.productId === shop.products[0].productId);
  await api("updateProduct", { ...p, org: shop.orgId, ...more });
  if (publish) await api("publish", { org: shop.orgId });
};
// A shop with a Tee (and what it has) and a $40 Cap; an order of a Cap and `line` (Tees), paid in full in cash.
const paidOrder = async (api, as, extra, line) => {
  const shop = await makeShop(api, { prefix: "eip", products: [{ ...TEE, extra }, CAP] });
  const { orderId: id } = await placeOrder(await as(null), shop, { customer: uniq("Rae Prices"), items: [{ name: "Sample Cap", qty: 1 }] });
  await api("editOrder", { org: shop.orgId, orderId: id, removals: [], updates: [], additions: [{ productId: shop.products[0].productId, size: "OSFA", qty: 2, personalized: false, persName: "", ...line }] });
  await api("addPayment", { org: shop.orgId, orderId: id, amount: Number((await getOrder(api, shop, id)).effectiveTotal), method: "cash" });
  return { shop, id };
};
const open = async (page, shop, id) => {
  await openAdmin(page, "orders/" + shop.orgId);
  await orderAction(page, cell(page, id), "Edit items");
  await expect(page.locator("#editOrderSave")).toBeVisible();
  return page.locator("#editOrderRows tr");
};
const setQty = async (row, v) => { const q = row.locator("[data-field=qty]"); await q.fill(v); await q.dispatchEvent("change"); };
// The Cap comes off after the Tees changed: the window's price and refund, then saved: the same price, and nothing owed.
const savesAsShown = async (page, api, shop, id, price, refund) => {
  const rows = page.locator("#editOrderRows tr");
  await rows.nth(0).getByRole("button", { name: "Remove" }).click();
  await expect(rows.nth(1).locator(".eo-price")).toHaveText("$" + price + ".00");
  await expect(rows.nth(0).locator("[data-field=_refundAmount]")).toHaveValue(refund + ".00");
  await page.locator("#editOrderSave").click();
  await expect(toast(page)).toContainText("Order updated.");
  const o = await getOrder(api, shop, id);
  expect({ cost: Number(o.effectiveTotal), kept: Number(o.netReceived), due: Number(o.balanceDue), paid: o.paid }).toEqual({ cost: price, kept: Math.max(price, 0), due: 0, paid: true });
};

test("A price that isn't published yet isn't used", async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, {});
  await change(api, shop, { flatPrice: 10 }, false);
  await setQty((await open(page, shop, id)).nth(1), "3");
  await savesAsShown(page, api, shop, id, 60, 20);
});

test("Only the name changed: the line is priced again, and the window says so", async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, { personalizationPrice: 5 }, { personalized: true, persName: "Al" });   // 2 × $25
  await change(api, shop, { flatPrice: 30 });
  const name = (await open(page, shop, id)).nth(1).locator("[data-field=persName]");
  await name.fill("Alex"); await name.press("Tab");
  await savesAsShown(page, api, shop, id, 70, 20);
});

test("A product with choices: the name's price counts", async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, { configurable: true, garmentColors: ["Navy", "Red"], reorderQr: "none", noDesignNeeded: true, personalizationPrice: 5 },
    { personalized: true, persName: "Al", config: { garmentColor: "Navy", locations: [] } });
  await setQty((await open(page, shop, id)).nth(1), "3");
  await savesAsShown(page, api, shop, id, 75, 15);
});

test("The customer's own design: its add-on as it is now", async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, { customDesign: "transfer", customDesignPrice: 5 }, { customDesign: true });   // 2 × $25
  await change(api, shop, { customDesignPrice: 9 });
  await setQty((await open(page, shop, id)).nth(1), "3");
  await savesAsShown(page, api, shop, id, 87, 3);
});

test("Saving before the price is in: it is waited for, and a refund that moved is shown first", async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, {});
  await change(api, shop, { flatPrice: 10 }, false);
  const rows = await open(page, shop, id);
  await rows.nth(0).getByRole("button", { name: "Remove" }).click();
  let asked = 0, go; const held = new Promise(r => { go = r; });
  await page.route("**/api/orders", async (r) => { if (/"priceOrderEdit"/.test(r.request().postData() || "")) { asked++; await held; } await r.continue(); });
  await setQty(rows.nth(1), "3");
  await page.locator("#editOrderSave").click();
  await expect(page.locator("#editOrderSave")).toBeDisabled();
  go();
  await expect(page.locator("#editOrderErr")).toHaveText("The prices were just worked out, and what you see changed. Check it, then press the button again.");
  await expect(rows.nth(0).locator("[data-field=_refundAmount]")).toHaveValue("20.00");
  expect(asked).toBe(1);
  expect((await getOrder(api, shop, id)).items.filter(i => i.cancelDate)).toEqual([]);   // nothing saved yet
  await page.locator("#editOrderSave").click();
  await expect(toast(page)).toContainText("Order updated.");
  expect(Number((await getOrder(api, shop, id)).balanceDue)).toBe(0);
});

test("The price can't be asked for: the window's own figures stay, and the edit saves", async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, {});
  await page.route("**/api/orders", (r) => /"priceOrderEdit"/.test(r.request().postData() || "") ? r.abort() : r.continue());
  const rows = await open(page, shop, id);
  await setQty(rows.nth(1), "3");
  await rows.nth(0).getByRole("button", { name: "Remove" }).click();
  await page.locator("#editOrderSave").click();
  await expect(page.locator("#editOrderErr")).toContainText("couldn't be checked");
  expect((await getOrder(api, shop, id)).items.filter(i => i.cancelDate)).toEqual([]);
  await page.locator("#editOrderSave").click();   // said once: the same amounts go ahead
  await expect(toast(page)).toContainText("Order updated.");
  expect(Number((await getOrder(api, shop, id)).balanceDue)).toBe(0);
});

for (const how of ["Escape", "✕"]) test(`Save waits for a price and ${how} is pressed: nothing is saved`, async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, {});
  const rows = await open(page, shop, id);
  let go; const held = new Promise(r => { go = r; });
  await page.route("**/api/orders", async (r) => { if (/"priceOrderEdit"/.test(r.request().postData() || "")) await held; await r.continue(); });
  await setQty(rows.nth(1), "3");
  await page.locator("#editOrderSave").click();
  await expect(page.locator("#editOrderSave")).toBeDisabled();
  if (how === "Escape") await page.keyboard.press("Escape");
  else await page.locator(".admin-pass-overlay", { has: page.locator("#editOrderRows") }).getByRole("button", { name: "Close" }).click();
  const answered = page.waitForResponse(r => /"priceOrderEdit"/.test(r.request().postData() || "")); go(); await answered;
  await expect(page.locator("#editOrderSave")).toBeEnabled();
  await page.waitForTimeout(500);
  expect((await getOrder(api, shop, id)).items.find(i => i.name === "Sample Tee").qty).toBe(2);
  await page.getByRole("button", { name: /^Discard/ }).click();
  await expect(page.locator("#editOrderRows")).toHaveCount(0);
  expect((await getOrder(api, shop, id)).items.find(i => i.name === "Sample Tee").qty).toBe(2);
});

test("A line changed while Save waits: that save is dropped, and the window says so", async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, {});
  const rows = await open(page, shop, id);
  let go; const held = new Promise(r => { go = r; });
  await page.route("**/api/orders", async (r) => { if (/"priceOrderEdit"/.test(r.request().postData() || "")) await held; await r.continue(); });
  await setQty(rows.nth(1), "3");
  await page.locator("#editOrderSave").click();
  await expect(page.locator("#editOrderSave")).toBeDisabled();
  await setQty(rows.nth(1), "4"); go();
  await expect(page.locator("#editOrderErr")).toHaveText("Nothing was saved yet. Press the button again when you're ready.");
  await expect(rows.nth(1).locator(".eo-price")).toHaveText("$80.00");
  await page.locator("#editOrderSave").click();
  await expect(toast(page)).toContainText("Order updated.");
  expect((await getOrder(api, shop, id)).items.find(i => i.name === "Sample Tee").qty).toBe(4);
});

test("A refund being typed isn't replaced when the price arrives", async ({ page, api, as }) => {
  const { shop, id } = await paidOrder(api, as, {});
  const rows = await open(page, shop, id);
  await rows.nth(0).getByRole("button", { name: "Remove" }).click();
  let go; const held = new Promise(r => { go = r; });
  await page.route("**/api/orders", async (r) => { if (/"priceOrderEdit"/.test(r.request().postData() || "")) await held; await r.continue(); });
  await setQty(rows.nth(1), "3");
  const box = rows.nth(0).locator("[data-field=_refundAmount]");
  await box.click(); await box.press("ControlOrMeta+a"); await box.pressSequentially("12");
  const answered = page.waitForResponse(r => /"priceOrderEdit"/.test(r.request().postData() || "")); go(); await answered;
  await page.waitForTimeout(300);
  await expect(box).toHaveValue("12");
  await page.locator("#editOrderSave").click();
  await expect(toast(page)).toContainText("Order updated.");
  expect((await getOrder(api, shop, id)).payments.filter(p => p.kind === "refund").map(p => Number(p.amount))).toEqual([-12]);
});

test("A rush fee is no change, and ticking the customer's own garments keeps the focus", async ({ page }) => {
  await openAdmin(page, "home");
  expect(await page.evaluate(() => {
    const was = window.ownGarmentsOn_; window.ownGarmentsOn_ = () => true;
    showEditOrderModal({ orderId: "T-1", orgId: "none", customerName: "Pat Example", paymentMethod: "cash", shippingCost: 0, rushFee: 20, taxMode: "inclusive", payments: [], refundedAmount: 0, total: 60, effectiveTotal: 60, netReceived: 60,
      items: [{ sheetRow: 1, name: "A", productId: "p1", size: "L", qty: 1, unitPrice: 40, personalizationFee: 0, lineTotal: 40, tax: 0 }] }, [{ productId: "p1", name: "A", visible: true, pricingMode: "flat", flatPrice: 15 }], {});
    const w = document.querySelector("#editOrderRows").closest(".admin-pass-overlay"), said = () => w.querySelector("#editOrderDiff").textContent, out = [said(), w.querySelector("#editOrderNewTotal").textContent];
    w.querySelector("#editOrderAddRow").click(); out.push(said());
    const b = w.querySelector("[data-field=customerOwned]"); b.focus(); b.click(); out.push(document.activeElement.dataset.field);
    w.remove(); window.ownGarmentsOn_ = was; return out;
  })).toEqual(["No price change", "$60.00", "+$15.00 additional charge", "customerOwned"]);
});
