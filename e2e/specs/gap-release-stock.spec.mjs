// Letting go of stock on the Orders page: "Release set-aside stock…" on an unpaid order, and a refund of everything
// paid (💰 Payments → Record refund), which frees what the order held; a partial refund doesn't.
// The shop, blank and order are this file's own.
import { test, expect, openAdmin, toast, uniq, ADMIN, orderAction, openOrderMenu, closeOrderMenu, confirmDialog } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";

test("set-aside stock is released from the order's menu, and by a full refund", async ({ page, api }) => {
  const name = "Sample Tee", blank = uniq("Release blank");
  const shop = await makeShop(api, { prefix: "rel", products: [{ name, price: 20 }] });
  const blankId = (await api("createBlank", { name: blank, productType: "shirt", vendor: "", brand: "Test Blank Co", sku: "", notes: "", color: "Navy",
    colors: [{ color: "Navy", images: [], sizes: [{ size: "OSFA", quantity: 5, vendorPrice: 4 }] }] })).id;
  await api("setBlankLink", { org: shop.orgId, productId: shop.products[0].productId, productColor: "", productSize: "OSFA", blankId, blankColor: "Navy", blankSize: "OSFA" });
  const { orderId } = await placeOrder(page, shop, { items: [{ name, qty: 2 }] });
  const held = async () => (await api("getBlanks")).reserved[`${blankId}|Navy|OSFA`] || 0;
  await openAdmin(page, "orders/" + shop.orgId);
  expect(page.url()).toContain(ADMIN);
  const cell = page.locator(`tr[data-order="${orderId}"]`).first().locator("td[data-action-td]");
  const offered = async (label, yes) => {
    const m = await openOrderMenu(page, cell);
    await expect(m.getByRole("menuitem", { name: label, exact: true })).toHaveCount(yes ? 1 : 0);
    await closeOrderMenu(page);
  };

  await offered("Release set-aside stock…", false);
  await orderAction(page, cell, "Set aside stock…");
  await confirmDialog(page);
  await expect(toast(page)).toContainText("Set aside: 2 × " + blank);
  expect(await held()).toBe(2);
  await offered("Set aside stock…", false);
  await orderAction(page, cell, "Release set-aside stock…");
  await confirmDialog(page, "Release stock");
  await expect(toast(page)).toContainText("Released: 2 × " + name);
  expect(await held()).toBe(0);
  await offered("Set aside stock…", true);

  // Paid, its blanks taken from stock, then refunded: first $5, then the rest.
  await api("markPaidManual", { org: shop.orgId, orderId, paymentMethod: "check" });
  await api("useBlanksFromStock", { org: shop.orgId, orderId });
  await page.reload();
  const refund = async (amount) => {
    await orderAction(page, cell, "Refund…", "💰 Payments");
    await page.locator("#pmRefundAmount").fill(String(amount));
    await page.locator("#pmRefundMethod").selectOption("cash");
    await page.locator("#pmSaveRefund").click();
    await confirmDialog(page);
    await expect(page.locator("#pmContent")).toContainText(`−$${amount.toFixed(2)}`);
    await page.locator("#pmCloseBottom").click();
  };
  await refund(5);
  expect(await held()).toBe(2);
  await refund(35);
  await expect(toast(page)).toContainText("it no longer holds stock");
  expect(await held()).toBe(0);
  await page.reload();
  await offered("Release set-aside stock…", false);
});
