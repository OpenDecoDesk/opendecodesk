// What a refund starts at, in Edit items (a line taken off) and in a cancelled line's Record refund: the money the order
// holds beyond what it costs without the line, up to what the line cost. Nothing paid: nothing to give back.
//
// Every test makes its own shop and orders and only looks at those: other specs run beside this one.
import { test, expect, openAdmin, toast, uniq, orderAction } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";

const setUp = async (api, as, items) => {
  const shop = await makeShop(api, { prefix: "rst", products: [{ name: "Sample Tee", price: 20 }, { name: "Sample Cap", price: 15, type: "cap", idPrefix: "cap" }] });
  const order = await placeOrder(await as(null), shop, { customer: uniq("Rae Refund"), items: items || [{ name: "Sample Tee", qty: 1 }, { name: "Sample Cap", qty: 1 }] });
  return { shop, id: order.orderId };
};
const cell = (page, id) => page.locator(`tr[data-order="${id}"]`).first().locator("td[data-action-td]");
const getOrder = async (api, shop, id) => (await api("getOrders", { org: shop.orgId })).orders.find(o => o.orderId === id);
const refundsOf = (o) => (o.payments || []).filter(p => p.kind === "refund" && !p.voidedAt).map(p => Number(p.amount));
const pay = (api, shop, id, amount, method = "check") => api("addPayment", { org: shop.orgId, orderId: id, amount, method });
const editItems = async (page, shop, id) => {
  await openAdmin(page, "orders/" + shop.orgId);
  await orderAction(page, cell(page, id), "Edit items");
  await expect(page.locator("#editOrderSave")).toBeVisible();
  return page.locator("#editOrderRows tr");
};
const amount = (row) => row.locator("[data-field=_refundAmount]");
const takeOff = (row) => row.getByRole("button", { name: "Remove" }).click();

test("Nothing paid: a line comes off with no refund, and the order saves as it stands", async ({ page, api, as }) => {
  const { shop, id } = await setUp(api, as);
  const rows = await editItems(page, shop, id);
  await takeOff(rows.nth(1));
  await expect(amount(rows.nth(1))).toHaveValue("0.00");
  await page.locator("#editOrderSave").click();
  await expect(toast(page)).toContainText("Order updated. Total decreased by $15.00.");
  const o = await getOrder(api, shop, id), cap = o.items.find(i => i.name === "Sample Cap");
  expect([!!cap.cancelDate, !!cap.refundDate, refundsOf(o), Number(o.balanceDue)]).toEqual([true, false, [], 20]);
});

test("Paid in part: the refund is what was paid too much, and follows the rest of the edit until it is typed", async ({ page, api, as }) => {
  const { shop, id } = await setUp(api, as);
  await pay(api, shop, id, 25);
  const rows = await editItems(page, shop, id);
  await takeOff(rows.nth(1));
  await expect(amount(rows.nth(1))).toHaveValue("5.00");
  await expect(page.locator("#editOrderDiff")).toHaveText("$15.00 less: $5.00 credit due");
  // Two Tees instead: the order costs more than was paid, so nothing is due back.
  const qty = rows.nth(0).locator("[data-field=qty]");
  await qty.fill("2"); await qty.dispatchEvent("change");
  await expect(amount(rows.nth(1))).toHaveValue("0.00");
  await qty.fill("1"); await qty.dispatchEvent("change");
  await expect(amount(rows.nth(1))).toHaveValue("5.00");
  // Both lines off: the $25 is shared, never more than a line cost; a typed amount stays and counts first.
  await takeOff(rows.nth(0));
  await expect(amount(rows.nth(0))).toHaveValue("20.00"); await expect(amount(rows.nth(1))).toHaveValue("5.00");
  await amount(rows.nth(1)).fill("12"); await amount(rows.nth(1)).dispatchEvent("change");
  await expect(amount(rows.nth(0))).toHaveValue("13.00");
  await rows.nth(0).getByRole("button", { name: "Undo" }).click();
  await expect(amount(rows.nth(1))).toHaveValue("12");
  await amount(rows.nth(1)).fill("5"); await amount(rows.nth(1)).dispatchEvent("change");
  await page.locator("#editOrderSave").click();
  await expect(toast(page)).toContainText("Order updated.");
  const o = await getOrder(api, shop, id);
  expect([refundsOf(o), o.netReceived, Number(o.balanceDue), o.paid]).toEqual([[-5], 20, 0, true]);
});

test("A cancelled line's Record refund starts at what the order holds too much, and by card at what Stripe gave back", async ({ page, api, as }) => {
  const { shop, id } = await setUp(api, as);
  await pay(api, shop, id, 28);
  let cap = (await getOrder(api, shop, id)).items.find(i => i.name === "Sample Cap");
  await api("cancelLineItem", { org: shop.orgId, sheetRow: cap.sheetRow, reason: "" });
  await openAdmin(page, "orders/" + shop.orgId);
  const open = async () => { await orderAction(page, cell(page, id), "Record refund: Sample Cap", "Record a refund"); return page.locator(".admin-modal", { has: page.locator("#lrMethod") }); };
  let dlg = await open();
  await expect(dlg.locator("#lrAmount")).toHaveValue("8.00");
  await dlg.locator("#lrCancel").click();
  // The $8 went back and is in Payments already (as a card refund made in Stripe is): nothing more to give, but by card it
  // is still to be noted on its line.
  await api("recordRefund", { org: shop.orgId, orderId: id, amount: 8, method: "other" });
  await openAdmin(page, "home"); await openAdmin(page, "orders/" + shop.orgId);
  dlg = await open();
  await expect(dlg.locator("#lrAmount")).toHaveValue("0.00");
  await dlg.locator("#lrMethod").selectOption("card");
  await expect(dlg.locator("#lrAmount")).toHaveValue("8.00");
  await dlg.locator("#lrAmount").fill("7"); await dlg.locator("#lrMethod").selectOption("cash");
  await expect(dlg.locator("#lrAmount")).toHaveValue("7");   // typed: kept
});

test("Discounts, shipping, sales tax on top and gifts of money back are all counted", async ({ page }) => {
  await openAdmin(page, "home");
  const starts = (o, off = [0]) => page.evaluate(({ o, off }) => {
    const items = o.lines.map(([lineTotal, tax = 0, more = {}], i) => ({ sheetRow: i + 1, name: "Line " + i, productId: "p" + i, size: "L", qty: 1, unitPrice: lineTotal, personalizationFee: 0, lineTotal, tax, ...more }));
    showEditOrderModal({ orderId: "T-1", customerName: "Pat Example", paymentMethod: "cash", shippingCost: 0, taxMode: "inclusive", payments: [], refundedAmount: 0, ...o, items }, [], {});
    const w = document.querySelector("#editOrderRows").closest(".admin-pass-overlay");
    for (const i of off) w.querySelectorAll("#editOrderRows tr")[i].querySelector('[data-edit-action="remove"]').click();
    const out = off.map(i => w.querySelector(`[data-field="_refundAmount"][data-rowidx="${i}"]`).value);
    w.remove(); return out;
  }, { o, off });
  // $43 less a $5 code, $38 paid: never more than was kept (it was refused).
  expect(await starts({ lines: [[43]], total: 43, effectiveTotal: 38, netReceived: 38 })).toEqual(["38.00"]);
  // Paid in full, with $10 shipping: the line's price; the shipping stays with the order.
  expect(await starts({ lines: [[43], [20]], total: 73, shippingCost: 10, effectiveTotal: 73, netReceived: 73 })).toEqual(["43.00"]);
  expect(await starts({ lines: [[43]], total: 53, shippingCost: 10, effectiveTotal: 53, netReceived: 20 })).toEqual(["20.00"]);
  // Tax on top: the line's own tax goes back with it.
  expect(await starts({ lines: [[40, 2.4], [10, 0]], total: 52.4, taxMode: "exclusive", effectiveTotal: 52.4, netReceived: 52.4 })).toEqual(["42.40"]);
  // $10 was given back as a favor: what is left over, not the whole price.
  const favor = [{ kind: "refund", amount: -10, method: "cash", id: 1 }];
  expect(await starts({ lines: [[43], [43]], total: 86, effectiveTotal: 86, netReceived: 76, refundedAmount: 10, payments: favor })).toEqual(["33.00"]);
  // A refund by card noted on another line that Stripe hasn't sent yet is spoken for.
  const noted = [43, 0, { cancelDate: "2026-01-01", refundDate: "2026-01-01", refundAmount: 43 }];
  expect(await starts({ lines: [[43], [43], noted], total: 86, effectiveTotal: 86, netReceived: 86, paymentMethod: "card" })).toEqual(["0.00"]);
  expect(await starts({ lines: [[43], [43], noted], total: 86, effectiveTotal: 86, netReceived: 129, paymentMethod: "card" })).toEqual(["43.00"]);
});
