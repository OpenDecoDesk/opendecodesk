// Who has an order open (phase 13, migrations/0127; public/admin.js orderPresence_, public/admin-board.js,
// admin-board-moves.js, orders.js touchOrderPresence):
//   - The owner opens an order's Edit items from the board's card menu. The Manager's board, loaded after that, shows
//     "<owner> is editing" on that card — and nothing on the other one. The owner's own board never shows the owner.
//   - The Manager's board move on that card (Move to ▸ its first open column) asks first ("… is editing this order.
//     Move it anyway?"); Cancel leaves the order unpaid. The menu's "Mark as paid" asks the same before its payment
//     window; Cancel there too leaves it unpaid.
//   - The owner closes Edit items: the Manager's next refresh shows no one.
// In ALONE: two people on one order's card at once, and the Manager's board read while the owner's window is open.
import { test, expect, openAdmin, slug, uniq, waitIdle, workingShop } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

test.describe.configure({ mode: "serial" });

const S = {};
const card = (page, orderId) => page.locator(`[data-board-card][data-order="${orderId}"]`);
const badge = (page, orderId) => card(page, orderId).locator(".bd-presence");
async function openBoard(page) {
  await workingShop(page, "all");   // the menu bar's Shop picker starts on the first shop
  await openAdmin(page, "orders/board");
  await expect(page.locator("#boardPage")).toBeVisible();
  await expect(page.locator("#bdUpdated")).toHaveText(/^Updated /);
  await page.getByLabel("Search").fill(S.tag);
  await expect(card(page, S.open)).toBeVisible();
  await expect(card(page, S.other)).toBeVisible();
}
async function cardMenu(page, orderId) {
  await card(page, orderId).locator("[data-board-more]").click();
  const menu = page.getByRole("menu", { name: "Order " + orderId });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Loading…" })).toHaveCount(0);
  return menu;
}

test.beforeAll(async ({ api }) => {
  S.tag = slug("bpr");
  S.shop = await makeShop(api, { prefix: "bpr", name: uniq("Example Club"), products: [{ name: "Example Club Tee", price: 20 }] });
  const sale = async (who) => (await api("createLocalSale", { org: S.shop.orgId, requestId: slug("req"),
    items: [{ productId: S.shop.products[0].productId, size: "", qty: 2 }], paymentMethod: "Check", customerName: who + " " + S.tag })).orderId;
  S.open = await sale("Pat Example");    // not paid: the owner opens its Edit items
  S.other = await sale("Kim Example");   // not paid: nobody opens it
});

test("the owner's Edit items shows on the Manager's board, and a move there asks first", async ({ page, as, api }) => {
  // The owner opens Edit items from the card's menu.
  await openBoard(page);
  await (await cardMenu(page, S.open)).getByRole("menuitem", { name: "Edit items", exact: true }).click();
  await expect(page.locator("#editOrderCancel")).toBeVisible();
  await waitIdle(page);

  // The Manager's board, loaded now: the owner is editing that order; the other card has no one.
  const mp = await as("manager");
  await openBoard(mp);
  await expect(badge(mp, S.open)).toHaveText(/^.+ is editing$/);
  await expect(badge(mp, S.open)).toHaveClass(/bd-presence-editing/);
  await expect(badge(mp, S.other)).toHaveCount(0);
  const name = (await badge(mp, S.open).textContent()).replace(/ is editing$/, "");

  // The owner's own board (a second tab) never shows the owner's own window.
  const own = await page.context().newPage();
  await openBoard(own);
  await expect(badge(own, S.open)).toHaveCount(0);
  await own.close();

  // A board move on that card (Move to ▸ the first column it can go to) asks first; Cancel leaves it unpaid.
  const menu = await cardMenu(mp, S.open);
  await menu.getByRole("menuitem", { name: "Move to" }).click();
  const sub = mp.getByRole("menu", { name: "Move to" });
  await expect(sub).toBeVisible();
  await sub.locator('[role="menuitem"]:not([aria-disabled="true"])').first().click();
  const dlg = mp.getByRole("dialog").last();
  await expect(dlg).toContainText(name + " is editing this order. Move it anyway?");
  await dlg.locator("#cmCancel").click();
  await expect(card(mp, S.open)).not.toHaveAttribute("aria-busy", "true");
  let row = (await api("getBoardOrders", { ids: [S.open] })).orders[0];
  expect(row.step).toBe("unpaid");

  // The menu's "Mark as paid" asks the same first; Cancel leaves it unpaid and no payment window opens.
  await (await cardMenu(mp, S.open)).getByRole("menuitem", { name: "Mark as paid", exact: true }).click();
  const ask = mp.getByRole("dialog").last();
  await expect(ask).toContainText(name + " is editing this order. Move it anyway?");
  await ask.locator("#cmCancel").click();
  await expect(mp.getByRole("dialog")).toHaveCount(0);
  row = (await api("getBoardOrders", { ids: [S.open] })).orders[0];
  expect(row.step).toBe("unpaid");

  // The owner closes Edit items: on the Manager's next refresh no one is on the card.
  await page.locator("#editOrderCancel").click();
  await expect(page.locator("#editOrderCancel")).toHaveCount(0);
  await waitIdle(page);
  await openBoard(mp);
  await expect(badge(mp, S.open)).toHaveCount(0);
});
