// A voided order is closed: its row, its phone card, its ⋯ menu, its card's menu and its Payments window offer nothing that
// goes on with it, and a page opened before the void is told so by the server. The server's side: test660.
//
// Every test makes its own shop and orders and only looks at those: other specs run beside this one.
import { test, expect, openAdmin, toast, uniq, voidOrderApi, openOrderMenu, closeOrderMenu, orderAction, balanceLine } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";

const setUp = async (api, as) => {
  const shop = await makeShop(api, { prefix: "vcl", products: [{ name: "Sample Tee", price: 20 }] });
  const order = await placeOrder(await as(null), shop, { customer: uniq("Vera Void"), items: [{ name: "Sample Tee", qty: 1 }] });
  return { shop, id: order.orderId };
};
const row = (page, id) => page.locator(`tr[data-order="${id}"]`).first();
const cell = (page, id) => row(page, id).locator("td[data-action-td]");
const getOrder = async (api, shop, id) => (await api("getOrders", { org: shop.orgId })).orders.find(o => o.orderId === id);
const showVoided = (page) => page.getByRole("checkbox", { name: "Include cancelled" }).check();

test("A voided order's row offers its Payments and Reorder, and nothing that goes on with it", async ({ page, api, as }) => {
  const { shop, id } = await setUp(api, as);
  await voidOrderApi(api, id, "Duplicate");
  await openAdmin(page, "orders/" + shop.orgId);
  await showVoided(page);
  await expect(row(page, id)).toBeVisible();
  await expect(cell(page, id)).toContainText("Voided");
  await expect(cell(page, id).locator(".oa-primary")).toHaveCount(0);
  await expect(row(page, id).getByRole("button", { name: /Edit order date|Set due date/ })).toHaveCount(0);
  await expect(balanceLine(row(page, id))).toHaveCount(0);
  const m = await openOrderMenu(page, cell(page, id));
  const names = (await m.getByRole("menuitem").allTextContents()).map(s => s.trim());
  expect(names.some(n => /Payments/.test(n))).toBe(true);
  expect(names.some(n => /Reorder/.test(n))).toBe(true);
  expect(names.filter(n => /Mark as paid|Edit items|Dates|Shipping|Rush|delivery|Move to|Void|Cancel|ticket|Net 30|In stock|set-aside/i.test(n))).toEqual([]);
  const pay = m.getByRole("menuitem", { name: /Payments/ }).first();
  await pay.click();
  const last = page.locator(".bd-menu").last();
  if (await last.isVisible().catch(() => false)) {
    await expect(last.getByRole("menuitem", { name: /Record a payment|Discount|Gift card/ })).toHaveCount(0);
    const open = last.getByRole("menuitem", { name: /^💰 Payments…/ });
    if (await open.count()) await open.click();
  }
  await expect(page.locator("#pmContent .pm-voided")).toHaveText("This order is voided, so no payment or discount can be put on it.");
  for (const s of ["#pmSavePayment", "#pmSaveDiscount"]) await expect(page.locator(s)).toBeHidden();
  await page.locator("#pmCloseBottom").click();
});

test("A Payments window opened before the void: the payment is refused, saying why, and nothing is recorded", async ({ page, api, as }) => {
  const { shop, id } = await setUp(api, as);
  await openAdmin(page, "orders/" + shop.orgId);
  await orderAction(page, cell(page, id), "💰 Payments…", "💰 Payments");
  await expect(page.locator("#pmAmount")).toBeVisible();
  await voidOrderApi(api, id, "Duplicate");
  await page.locator("#pmAmount").fill("20"); await page.locator("#pmMethod").selectOption("check"); await page.locator("#pmSavePayment").click();
  await expect(page.locator("#pmError")).toContainText("This order is voided, so no payment can be recorded on it.");
  await expect(page.locator("#pmAmount")).toHaveValue("20");
  const o = await getOrder(api, shop, id);
  expect([o.paid, (o.payments || []).length, !!o.voidedAt]).toEqual([false, 0, true]);
});

test("On a phone, a voided order's card has no pencils, no balance due and no step", async ({ page, api, as }) => {
  const { shop, id } = await setUp(api, as);
  await voidOrderApi(api, id, "Duplicate");
  await page.setViewportSize({ width: 375, height: 800 });
  await openAdmin(page, "orders/" + shop.orgId);
  const box = page.getByRole("checkbox", { name: "Include cancelled" });
  if (!await box.isVisible()) await page.getByRole("button", { name: /Filter/ }).first().click();
  await box.check();
  const card = page.locator(`.order-card[data-order-card="${id}"]`);
  await expect(card).toBeVisible();
  await expect(card.locator(".oc-icon-btn")).toHaveCount(0);
  await expect(card).not.toContainText("Balance due");
  await expect(card.locator(".oa-primary")).toHaveCount(0);
  await openOrderMenu(page, card);
  await closeOrderMenu(page);
});
