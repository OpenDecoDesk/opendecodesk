// The Orders board (phase 12) as the owner (Admin), end to end in a real browser:
//   - Sales → Orders, then the List | Board toggle: #orders/board in its "All steps" view (Admin's default), the columns
//     in board order, the Shop filter, each order in the column of its one step worked out on the server — design
//     (digitizing) BEFORE blanks, even for an order whose blanks are already ordered —, the step notes, the Pickup chip
//     in Packed, LATE on an order past its due date, money in the column heads for a role with Payments, the folded
//     "Completed (14 days)" column; the server's own getBoardOrders agrees.
//   - Dragging a card: over a column it can't go to, the column is dimmed and says why (In production: "Start it on
//     the Run order"; back to Unpaid: "Void the payment in 💰 Payments"), and a drop there sends nothing; to the next
//     column it can go to, the same setFulfillmentStage the Orders list sends (its "Mark … as digitizing complete?"
//     window), the card in its new column, an Undo toast, the step set on the server. A card changed by someone else
//     since it was drawn isn't moved ("Changed by someone else — it's now in …").
//   - The right-click menu (and the ⋯ button) built from orderActionList_: Mark as paid (its window; the card moves
//     on), Move to ▸ with the columns it can and can't go to, and Print job ticket (getJobTicket, its own print frame).
//   - Keyboard move mode: Space picks a card up and says where it can go, Escape puts it down, Right chooses the next
//     column it can go to, Enter drops it (the blank order window, then Blanks ordered); arrows move between cards.
//   - Refresh reads the orders again (a change made elsewhere shows).
//
// The business time zone is set to America/Chicago and the browser's clock is fixed; due dates are fixed days far from
// today (one long past, one far ahead), so nothing depends on this computer's date or zone. This spec changes the time
// zone and the Production switch (install-wide), so it is in ALONE in playwright.config.mjs, and puts both back. It
// changes no board view. Every test uses this spec's own shop and orders, and the board is narrowed to that shop.
import { test, expect, ADMIN, openAdmin, navTo, toast, uniq, waitIdle, apiContext, callApi, workingShop, shopPicker } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";
import { stubFramePrint, printFrame, framePrints, frameAfterprint } from "../lib/print-frame.mjs";
import crypto from "node:crypto";

const ZONE = "America/Chicago";
const NOW = new Date("2026-11-18T17:30:00.000Z");      // the browser's clock: a fixed Wednesday, 11:30 in Chicago
const LATE_DUE = "2026-01-15", LATER_DUE = "2027-06-30";
// Orders are placed, paid and stepped on these days (all before NOW); one is placed in January, before its late due date.
const PLACED = "2026-11-02T15:00:00.000Z", PAID_AT = "2026-11-03T15:00:00.000Z", STEP_AT = "2026-11-04T15:00:00.000Z";
const requestId = () => "e2e" + crypto.randomBytes(8).toString("hex");
const saved = {};
// The tests build on each other (each order moves on): one that fails skips the rest.
test.describe.configure({ mode: "serial" });
const S = {};   // the shop, the vendor and the orders made below

// ---- helpers ---------------------------------------------------------------------------------------------
const actionOf = (req) => { try { return JSON.parse(req.postData() || "{}").action; } catch (e) { return ""; } };
const sentOf = (req) => { try { return JSON.parse(req.postData() || "{}"); } catch (e) { return {}; } };
// Every /api/orders request the page sends from now on.
function recordActions(page) {
  const sent = [];
  page.on("request", (r) => { if (r.url().endsWith("/api/orders") && r.method() === "POST") sent.push(sentOf(r)); });
  return sent;
}
const card = (page, orderId) => page.locator(`#bdBoard [data-board-card][data-order="${orderId}"]`);
const cell = (page, colKey) => page.locator(`#bdBoard [data-board-col="${colKey}"]`);
const head = (page, colKey) => page.locator(`#bdBoard [data-board-col-head="${colKey}"]`);
const live = (page) => page.locator("#bdLive");
const confirmOk = async (page, text) => {
  const dlg = page.locator(".confirm-modal");
  await expect(dlg).toBeVisible();
  if (text) await expect(dlg).toContainText(text);
  await dlg.locator("#cmOk").click();
  await expect(page.locator(".confirm-modal")).toHaveCount(0);
};
// The server's board row for one order (its step, paid, dates as the board reads them).
const rowOf = async (api, orderId) => {
  const d = await api("getBoardOrders", { ids: [orderId] });
  return (d.orders || []).find(o => o.orderId === orderId);
};
const fullOf = async (api, orderId) => {
  const d = await api("getOrdersByIds", { org: S.shop.orgId, orderIds: [orderId] });
  return (d.orders || []).find(o => o.orderId === orderId);
};

// Opens the board (a fresh page load) and narrows it to this spec's shop.
async function openBoard(page) {
  await workingShop(page, S.shop.orgId);   // the menu bar's Shop picker narrows the board to this spec's shop
  await openAdmin(page, "orders/board");
  await expect(page.locator("#boardPage")).toBeVisible();
  await expect(card(page, S.unpaid)).toBeVisible();
}
// Drags a card with the mouse to the middle of a column's cell; `during` runs while it is held over it.
async function dragTo(page, orderId, colKey, during) {
  // The board ignores a press on a card still being read after the last move (slow machines, CI): press again until
  // the drag starts.
  await expect(async () => {
    const from = await card(page, orderId).boundingBox();
    const x0 = from.x + 30, y0 = from.y + from.height / 2;
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move(x0 + 12, y0 + 4, { steps: 3 });
    if (!(await page.locator(".bd-ghost").isVisible())) { await page.mouse.up(); throw new Error("no drag yet"); }
  }).toPass({ timeout: 15_000, intervals: [250, 500, 1000] });
  const to = await cell(page, colKey).boundingBox();
  await page.mouse.move(to.x + to.width / 2, to.y + Math.min(to.height / 2, 40), { steps: 8 });
  if (during) await during();
  await page.mouse.up();
  await expect(page.locator(".bd-ghost")).toHaveCount(0);
}

// ---- settings and data ------------------------------------------------------------------------------------
test.beforeAll(async ({ api }) => {
  saved.locale = (await api("getLocaleSettings")).locale;
  saved.features = (await api("getFeatures")).features;
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: saved.locale.country } });
  // Digitizing is a step only with the Production switch on (the Design column).
  if (saved.features.production === false) await api("updateFeatures", { features: { production: true } });

  S.vendor = uniq("Example Blank Co");
  await api("saveVendor", { vendor: { name: S.vendor, forBlanks: true } });
  S.shop = await makeShop(api, { prefix: "brd", name: uniq("Example Club"), products: [{ name: "Example Club Tee", price: 20 }] });
  // A second shop, so the board has its Shop filter even on a fresh install (it shows only with two shops or more).
  await makeShop(api, { prefix: "brdb", name: uniq("Example School District"), products: [{ name: "Example District Cap", price: 15 }] });
  const sale = async (customer, placedAt) => (await api("createLocalSale", { org: S.shop.orgId, requestId: requestId(),
    items: [{ productId: S.shop.products[0].productId, size: "", qty: 2 }], paymentMethod: "Check", customerName: customer,
    placedAt: placedAt || PLACED })).orderId;
  // Paid and stepped on fixed days before the browser's fixed clock, so a step the page sets "now" (NOW) comes after them.
  const pay = (orderId) => api("markPaidManual", { org: S.shop.orgId, orderId, requestId: requestId(), at: PAID_AT });
  const step = (orderId, stage, extra = {}) => api("setFulfillmentStage", { org: S.shop.orgId, orderId, stage, at: STEP_AT, ...extra });
  S.names = { unpaid: uniq("Pat Example"), design: uniq("Sam Example"), designBlanks: uniq("Alex Example"), toOrder: uniq("Jo Example"),
    packed: uniq("Lee Example"), other: uniq("Kim Example") };
  // Unpaid.
  S.unpaid = await sale(S.names.unpaid);
  // Paid, nothing done: its product has no design, so it waits on digitizing (Design). Placed early, due long ago: LATE.
  S.design = await sale(S.names.design, "2026-01-05T16:00:00.000Z");
  await pay(S.design);
  // Paid, blanks already ordered, digitizing not done: still Design — design comes before blanks.
  S.designBlanks = await sale(S.names.designBlanks);
  await pay(S.designBlanks);
  await step(S.designBlanks, "blankOrdered", { vendor: S.vendor, vendorName: S.vendor });
  // Paid and digitized: Blanks to order.
  S.toOrder = await sale(S.names.toOrder);
  await pay(S.toOrder);
  await step(S.toOrder, "digitizingComplete");
  // Every step to QA'd and packed, a pickup order (a Local sale with no address): Packed, with a Pickup chip.
  S.packed = await sale(S.names.packed);
  await pay(S.packed);
  for (const st of ["digitizingComplete", "blankOrdered", "blankReceived", "manufactured", "qaPacked"]) await step(S.packed, st, { vendor: S.vendor, vendorName: S.vendor });
  // Another unpaid order, paid behind the board's back in the Refresh test.
  S.other = await sale(S.names.other);
  // Due dates: one long past (LATE), the others far ahead.
  await api("setOrderDates", { org: S.shop.orgId, orderId: S.design, dates: {}, dueDate: LATE_DUE });
  for (const id of [S.unpaid, S.designBlanks, S.toOrder, S.packed, S.other]) await api("setOrderDates", { org: S.shop.orgId, orderId: id, dates: {}, dueDate: LATER_DUE });
});

// Whatever the tests did, the install goes back to what it was.
test.afterAll(async () => {
  const ctx = await apiContext("owner");
  const api = (a, b) => callApi(ctx, a, b);
  try {
    if (saved.locale) await api("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } }).catch(() => {});
    if (saved.features && saved.features.production === false) await api("updateFeatures", { features: { production: false } }).catch(() => {});
  } finally { await ctx.dispose(); }
});

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  // Wide enough for every column of "All steps" side by side (each 272 px), so a drag reaches any of them.
  await page.setViewportSize({ width: 3200, height: 1000 });
});

test("the data: the server puts each order at its one step — design before blanks", async ({ api }) => {
  const steps = {};
  for (const k of ["unpaid", "design", "designBlanks", "toOrder", "packed", "other"]) steps[k] = (await rowOf(api, S[k])).step;
  expect(steps).toEqual({ unpaid: "unpaid", design: "digitizing", designBlanks: "digitizing", toOrder: "blanksToOrder", packed: "packedForPickup", other: "unpaid" });
  const db = await rowOf(api, S.designBlanks);
  expect(db.facts.balanceDue).toBe(false);
  expect((await rowOf(api, S.design)).facts.late).toBe(true);
  expect((await rowOf(api, S.toOrder)).facts.late).toBe(false);
  // Money with each card for the owner (orders.payments).
  expect((await rowOf(api, S.unpaid)).total).toBe(40);
});

test("Sales → Orders → Board: All steps, the columns in board order, each order in its column (design before blanks)", async ({ page, pageErrors }) => {
  await workingShop(page, S.shop.orgId);   // Orders, then the board, follow the menu bar's Shop picker
  await openAdmin(page, "home");
  await navTo(page, "Sales", "Orders");
  const toggle = page.getByRole("group", { name: "Show orders as" });
  await expect(toggle.getByRole("link", { name: "List" })).toHaveAttribute("aria-current", "page");
  const asked = page.waitForRequest(r => r.url().endsWith("/api/orders") && actionOf(r) === "getBoardOrders");
  await toggle.getByRole("link", { name: "Board" }).click();
  await asked;
  await expect(page).toHaveURL(ADMIN + "/#orders/board");
  await expect(page).toHaveTitle(/Orders board/);
  await expect(page.getByRole("group", { name: "Show orders as" }).getByRole("link", { name: "Board" })).toHaveAttribute("aria-current", "page");
  // Admin's default view, and the columns of "All steps" in board order (design before blanks; Completed folded).
  await expect(page.getByLabel("View")).toHaveValue("all-steps");
  await expect(page.getByLabel("View").locator("option:checked")).toHaveText("All steps");
  await expect(page.locator("#bdBoard .bd-col-label")).toHaveText(["Unpaid", "Design", "Blanks to order", "Blanks ordered", "Ready to run",
    "In production", "Made · to QA", "Packed", "Shipped", "Delivered · to close", "Completed (14 days)"]);
  await expect(head(page, "completed")).toHaveClass(/\bbd-shut\b/);
  await expect(head(page, "completed").getByRole("button", { name: "Show Completed (14 days)" })).toHaveAttribute("aria-expanded", "false");
  await expect(head(page, "design").getByRole("button", { name: "Fold Design" })).toHaveAttribute("aria-expanded", "true");

  // Only this shop's orders.
  await expect(shopPicker(page)).toHaveValue(S.shop.orgId);
  const inCol = { "not-paid": [S.unpaid, S.other], design: [S.design, S.designBlanks], "blanks-to-order": [S.toOrder], "blanks-ordered": [],
    ready: [], "in-production": [], made: [], packed: [S.packed], shipped: [], delivered: [] };
  for (const [col, ids] of Object.entries(inCol)) {
    await expect(cell(page, col).locator("[data-board-card]"), col).toHaveCount(ids.length);
    for (const id of ids) await expect(cell(page, col).locator(`[data-board-card][data-order="${id}"]`), col + " holds " + id).toHaveCount(1);
  }
  // The heads: counts (a limit as "n / limit"), and the money in each column for a role that sees payments.
  await expect(head(page, "not-paid").locator(".bd-count")).toHaveText("2");
  await expect(head(page, "not-paid").locator(".bd-money")).toHaveText("$80.00");
  await expect(head(page, "design").locator(".bd-money")).toHaveText("$80.00");
  await expect(head(page, "packed").locator(".bd-money")).toHaveText("$40.00");
  await expect(head(page, "ready").locator(".bd-count")).toHaveText("0 / 15");
  await expect(head(page, "in-production").locator(".bd-count")).toHaveText("0 / 10");
  await expect(head(page, "ready").locator(".bd-money")).toHaveCount(0);

  // The cards: number, customer, due date (LATE when past it), the step within a several-step column, pieces, paid.
  const late = card(page, S.design);
  await expect(late).toHaveAttribute("data-step", "digitizing");
  await expect(late).toHaveAttribute("aria-label", `Order ${S.design}, ${S.names.design}, due Jan 15`);
  await expect(late.locator(".bd-card-id strong")).toHaveText(S.design);
  await expect(late.locator(".bd-card-name")).toHaveText(S.names.design);
  await expect(late.locator(".bd-due")).toHaveText("LATE · Jan 15");
  await expect(late.locator(".bd-due")).toHaveClass(/\bbd-due-late\b/);
  await expect(late.locator(".bd-step")).toHaveText("Digitizing");
  await expect(late.locator(".bd-qty")).toHaveText("2 pieces");
  await expect(late.locator(".bd-pay")).toHaveText("Paid");
  await expect(late.locator(".bd-shop")).toHaveCount(0);          // one shop shown: no shop line
  await expect(late.locator(".bd-total")).toHaveCount(0);         // "All steps" cards carry no total
  // Blanks ordered, not digitized: still in Design, at Digitizing.
  await expect(card(page, S.designBlanks).locator(".bd-step")).toHaveText("Digitizing");
  await expect(card(page, S.designBlanks).locator(".bd-due")).toHaveText("Due Jun 30");
  await expect(card(page, S.designBlanks).locator(".bd-due")).not.toHaveClass(/\bbd-due-late\b/);
  await expect(card(page, S.unpaid).locator(".bd-pay")).toHaveText("Unpaid");
  await expect(card(page, S.unpaid).locator(".bd-step")).toHaveText("Unpaid");
  // One step in its column: no step note. Packed: the Pickup chip instead.
  await expect(card(page, S.toOrder).locator(".bd-step")).toHaveCount(0);
  await expect(card(page, S.packed).locator(".bd-chip-pickup")).toHaveText("Pickup");
  await expect(card(page, S.packed).locator(".bd-step")).toHaveCount(0);
  // In a column, the due date sorts: the late one first.
  expect(await cell(page, "design").locator("[data-board-card]").evaluateAll(els => els.map(e => e.dataset.order))).toEqual([S.design, S.designBlanks]);
  await expect(page.locator("#bdUpdated")).toHaveText(/^Updated \d/);
  await expect(page.locator("#bdFoot")).toHaveText("");
  expect(pageErrors).toEqual([]);
});

test("dragging a card where it can't go: the column is dimmed and says why, the drop explains it and sends nothing", async ({ page, api }) => {
  await openBoard(page);
  const sent = recordActions(page);
  // Over In production: the Run order starts work, not the board.
  await dragTo(page, S.design, "in-production", async () => {
    await expect(cell(page, "blanks-to-order")).toHaveClass(/\bbd-drop-ok\b/);   // the columns light up once the order is read
    await expect(cell(page, "in-production")).toHaveClass(/\bbd-drop-no\b/);
    await expect(cell(page, "in-production")).toHaveClass(/\bbd-drop-over\b/);
    await expect(cell(page, "in-production")).toHaveAttribute("title", "Start it on the Run order");
    await expect(cell(page, "design")).toHaveClass(/\bbd-drop-from\b/);
    await expect(card(page, S.design)).toHaveAttribute("aria-grabbed", "true");
    await expect(page.locator(".bd-ghost .bd-ghost-why")).toHaveText("Start it on the Run order");
    await expect(page.locator(".bd-ghost .bd-ghost-why")).toHaveClass(/\bbd-why-no\b/);
  });
  await expect(toast(page)).toContainText("Start it on the Run order");
  await expect(live(page)).toHaveText("Start it on the Run order");
  // Put down: nothing lit, the card where it was.
  await expect(page.locator(".bd-drop-ok, .bd-drop-no, .bd-drop-from")).toHaveCount(0);
  await expect(cell(page, "in-production")).not.toHaveAttribute("title", /.+/);
  await expect(card(page, S.design)).not.toHaveAttribute("aria-grabbed", "true");
  await expect(cell(page, "design").locator(`[data-order="${S.design}"]`)).toHaveCount(1);

  // Back to Unpaid: a payment isn't taken back by a drag.
  await dragTo(page, S.design, "not-paid", async () => {
    await expect(cell(page, "not-paid")).toHaveClass(/\bbd-drop-no\b/);
    await expect(page.locator(".bd-ghost .bd-ghost-why")).toHaveText("Void the payment in 💰 Payments");
  });
  await expect(toast(page)).toContainText("Void the payment in 💰 Payments");
  // Far ahead: more than three steps away.
  await dragTo(page, S.design, "delivered", async () => {
    await expect(page.locator(".bd-ghost .bd-ghost-why")).toHaveText("That's more than 3 steps away: move it a column or two at a time");
  });
  await expect(toast(page)).toContainText("That's more than 3 steps away");
  // Dropped back on its own column: nothing said, nothing done.
  await dragTo(page, S.design, "design", async () => {
    await expect(page.locator(".bd-ghost .bd-ghost-why")).toHaveText("");
  });
  await waitIdle(page);
  expect(sent.map(b => b.action).filter(a => !["getBoardOrders", "getOrdersByIds"].includes(a))).toEqual([]);
  expect((await rowOf(api, S.design)).step).toBe("digitizing");
  await expect(cell(page, "design").locator(`[data-order="${S.design}"]`)).toHaveCount(1);
});

test("dragging a card to the next column runs the Orders list's step: its window, the card moved, Undo offered, the step set", async ({ page, api }) => {
  await openBoard(page);
  const sent = recordActions(page);
  await dragTo(page, S.design, "blanks-to-order", async () => {
    await expect(cell(page, "blanks-to-order")).toHaveClass(/\bbd-drop-ok\b/);
    await expect(cell(page, "blanks-to-order")).toHaveClass(/\bbd-drop-over\b/);
    await expect(cell(page, "blanks-to-order")).toHaveAttribute("title", "Drop here: Mark digitizing complete");
    await expect(page.locator(".bd-ghost .bd-ghost-why")).toHaveText("→ Blanks to order");
  });
  // The card waits, marked, while the step's own window asks when (as on the Orders list).
  await expect(card(page, S.design)).toHaveClass(/\bbd-pending\b/);
  await expect(card(page, S.design).locator(".bd-pending-note")).toHaveText("Mark digitizing complete…");
  await confirmOk(page, `Mark order ${S.design} as digitizing complete?`);
  await expect(cell(page, "blanks-to-order").locator(`[data-board-card][data-order="${S.design}"]`)).toHaveCount(1);
  await expect(cell(page, "design").locator(`[data-board-card][data-order="${S.design}"]`)).toHaveCount(0);
  await expect(card(page, S.design)).not.toHaveClass(/\bbd-pending\b/);
  await expect(card(page, S.design)).toHaveAttribute("data-step", "blanksToOrder");
  const undo = page.locator(".bd-undo");
  await expect(undo).toContainText(`Order ${S.design}: digitizing complete.`);
  await expect(undo.getByRole("button", { name: "Undo" })).toBeVisible();
  await expect(live(page)).toHaveText(`Order ${S.design}: digitizing complete. Undo is on the order's menu for 15 minutes.`);
  await undo.getByRole("button", { name: "Close" }).click();
  await expect(undo).toHaveCount(0);
  await expect(head(page, "design").locator(".bd-count")).toHaveText("1");
  await expect(head(page, "blanks-to-order").locator(".bd-count")).toHaveText("2");
  // What was sent: the same setFulfillmentStage the Orders list sends, once.
  const steps = sent.filter(b => b.action === "setFulfillmentStage");
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ org: S.shop.orgId, orderId: S.design, stage: "digitizingComplete" });
  // The server agrees.
  const row = await rowOf(api, S.design);
  expect(row.step).toBe("blanksToOrder");
  expect((await fullOf(api, S.design)).digitizingCompleteAt).toBeTruthy();
  // A second identical step is refused as already done (the board read before acting; a second tab wouldn't).
  const again = await api("setFulfillmentStage", { org: S.shop.orgId, orderId: S.design, stage: "digitizingComplete" }, { allowError: true, withStatus: true });
  expect(again.status).toBe(409);
  expect(again.data.code).toBe("already_done");
});

test("a card changed by someone else since it was drawn isn't moved: it says where it is now and redraws there", async ({ page, api }) => {
  await openBoard(page);
  await expect(cell(page, "design").locator(`[data-order="${S.designBlanks}"]`)).toHaveCount(1);
  // Someone else marks its digitizing complete: its blanks were ordered already, so it's at Blanks ordered now.
  await api("setFulfillmentStage", { org: S.shop.orgId, orderId: S.designBlanks, stage: "digitizingComplete" });
  const sent = recordActions(page);
  await dragTo(page, S.designBlanks, "ready", async () => {
    await expect(cell(page, "ready")).toHaveClass(/\bbd-drop-ok\b/);
  });
  await expect(toast(page)).toContainText("Changed by someone else — it's now in Blanks ordered.");
  await expect(cell(page, "blanks-ordered").locator(`[data-board-card][data-order="${S.designBlanks}"]`)).toHaveCount(1);
  await expect(page.locator(".confirm-modal, .admin-modal")).toHaveCount(0);
  expect(sent.filter(b => b.action === "setFulfillmentStage")).toEqual([]);
  expect((await rowOf(api, S.designBlanks)).step).toBe("blanksOrdered");
});

test("the right-click menu: the order's actions from the Orders list, Move to ▸ with why not, and Mark as paid moves the card on", async ({ page, api }) => {
  await openBoard(page);
  const c = card(page, S.unpaid);
  await c.locator(".bd-qty").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Order " + S.unpaid });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Loading…" })).toHaveCount(0);
  // The same actions as the order's row on the Orders list (orderActionList_), grouped, plus the board's own.
  for (const name of ["Move to", "Mark as paid", "Print job ticket", "Edit items", "Dates…", "Open in Orders list", "Copy order #", "Void…"]) {
    await expect(menu.getByRole("menuitem", { name, exact: true }), name).toHaveCount(1);
  }
  await expect(menu.getByRole("menuitem", { name: "Mark as paid", exact: true })).toHaveAttribute("data-admin-action", "markOrderPaid");
  await expect(menu.getByRole("menuitem", { name: "Print job ticket", exact: true })).toHaveAttribute("data-admin-action", "printJobTicket_");
  // The first item has the keyboard.
  await expect(menu.getByRole("menuitem", { name: "Move to" })).toBeFocused();
  // Move to ▸: where it can go (by paying it first), and where it can't, each saying why.
  await menu.getByRole("menuitem", { name: "Move to" }).click();
  const sub = page.getByRole("menu", { name: "Move to" });
  await expect(sub).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Move to" })).toHaveAttribute("aria-expanded", "true");
  await expect(sub.getByRole("menuitem", { name: "Design", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await expect(sub.getByRole("menuitem", { name: "Blanks to order", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  const far = sub.getByRole("menuitem", { name: /^Shipped/ });
  await expect(far).toHaveAttribute("aria-disabled", "true");
  await expect(far.locator(".bd-menu-why")).toHaveText("A pickup order isn't shipped: use Ready for pickup");
  const prod = sub.getByRole("menuitem", { name: /^In production/ });
  await expect(prod.locator(".bd-menu-why")).toHaveText("Start it on the Run order");
  await expect(sub.getByRole("menuitem", { name: /^Unpaid/ })).toHaveCount(0);   // where it is
  // Escape closes the submenu only; then the menu.
  await page.keyboard.press("Escape");
  await expect(sub).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "Move to" })).toBeFocused();
  await expect(menu.getByRole("menuitem", { name: "Move to" })).toHaveAttribute("aria-expanded", "false");

  // Mark as paid: the Orders list's own window, then the card moves on to Design.
  const sent = recordActions(page);
  await menu.getByRole("menuitem", { name: "Mark as paid", exact: true }).click();
  await expect(page.locator(".bd-menu")).toHaveCount(0);
  await confirmOk(page, `Mark order ${S.unpaid} as paid?`);
  await expect(cell(page, "design").locator(`[data-board-card][data-order="${S.unpaid}"]`)).toHaveCount(1);
  await expect(cell(page, "not-paid").locator(`[data-board-card][data-order="${S.unpaid}"]`)).toHaveCount(0);
  await expect(card(page, S.unpaid).locator(".bd-pay")).toHaveText("Paid");
  await expect(card(page, S.unpaid).locator(".bd-step")).toHaveText("Digitizing");
  expect(sent.filter(b => b.action === "markPaidManual").map(b => ({ org: b.org, orderId: b.orderId }))).toEqual([{ org: S.shop.orgId, orderId: S.unpaid }]);
  const row = await rowOf(api, S.unpaid);
  expect(row.paid).toBe(true);
  expect(row.step).toBe("digitizing");
});

test("the ⋯ button and Shift+F10 open the same menu; Print job ticket prints the order's ticket", async ({ page }) => {
  await stubFramePrint(page);
  await openBoard(page);
  // From the keyboard: Shift+F10 on the card, arrows within, Escape back to the card.
  const c = card(page, S.toOrder);
  await c.focus();
  await page.keyboard.press("Shift+F10");
  const menu = page.getByRole("menu", { name: "Order " + S.toOrder });
  await expect(menu.getByRole("menuitem", { name: "Move to" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitem").last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(c).toBeFocused();

  // The ⋯ button, then Print job ticket.
  await c.getByRole("button", { name: "Actions for order " + S.toOrder }).click();
  await expect(menu).toBeVisible();
  // A paid order: its step items run as moves.
  await expect(menu.getByRole("menuitem", { name: "Mark blank ordered", exact: true })).toHaveCount(1);
  await expect(menu.getByRole("menuitem", { name: "Use blanks from stock", exact: true })).toHaveCount(1);
  await expect(menu.getByRole("menuitem", { name: "Mark as paid", exact: true })).toHaveCount(0);
  const asked = page.waitForRequest(r => r.url().endsWith("/api/orders") && actionOf(r) === "getJobTicket");
  await menu.getByRole("menuitem", { name: "Print job ticket", exact: true }).click();
  expect(sentOf(await asked)).toMatchObject({ action: "getJobTicket", orderId: S.toOrder, org: S.shop.orgId });
  await expect(page.locator(".bd-menu")).toHaveCount(0);
  const ticket = page.frameLocator("iframe.print-frame").locator("body.print-doc > article.jt-ticket");
  await expect(ticket.locator(".jt-title")).toHaveText("Job ticket — order " + S.toOrder);
  await expect.poll(async () => (await framePrints(page)).length).toBe(1);
  await expect(ticket.locator(".jt-shop")).toHaveText(S.shop.name);
  // Only the ticket went to the printer: the board was never printed nor changed.
  const [p0] = await framePrints(page);
  expect(p0.children).toEqual(["article.jt-ticket"]);
  expect(p0.pageHasPrintout).toBe(false);
  expect(p0.pageClass).not.toMatch(/print/);
  expect(await page.evaluate(() => window.__pagePrinted)).toBe(0);
  await frameAfterprint(page);
  await expect(printFrame(page)).toHaveCount(0);
});

test("the keyboard: arrows move between cards; Space picks one up and says where it can go, Escape puts it down, Right and Enter move it", async ({ page, api }) => {
  await openBoard(page);
  // Blanks to order holds the late order first, then this one; Design holds the order paid from the menu.
  expect(await cell(page, "blanks-to-order").locator("[data-board-card]").evaluateAll(els => els.map(e => e.dataset.order))).toEqual([S.design, S.toOrder]);
  const c = card(page, S.toOrder);
  await c.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(card(page, S.unpaid)).toBeFocused();
  await expect(card(page, S.unpaid)).toHaveAttribute("tabindex", "0");
  await expect(c).toHaveAttribute("tabindex", "-1");
  await page.keyboard.press("ArrowRight");
  await expect(card(page, S.design)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(c).toBeFocused();

  // Space: picked up; once the order is read, where it can go (back to Design too: the owner may clear a date with Dates…;
  // Made and Packed by blanks from stock, then on).
  await page.keyboard.press("Space");
  await expect(live(page)).toHaveText(`Picked up order ${S.toOrder}. It can go to: Design, Blanks ordered, Ready to run, Made · to QA, Packed. Use Left and Right to choose, Enter to drop, Escape to cancel.`);
  await expect(c).toHaveAttribute("aria-grabbed", "true");
  await expect(cell(page, "blanks-ordered")).toHaveClass(/\bbd-drop-ok\b/);
  await expect(cell(page, "not-paid")).toHaveClass(/\bbd-drop-no\b/);
  await page.keyboard.press("Escape");
  await expect(live(page)).toHaveText("Move cancelled.");
  await expect(page.locator(".bd-drop-ok, .bd-drop-no, .bd-drop-from")).toHaveCount(0);
  await expect(c).toBeFocused();
  // Enter with no column chosen drops it where it was.
  await page.keyboard.press("Space");
  await expect(live(page)).toContainText("It can go to:");
  await page.keyboard.press("Enter");
  await expect(live(page)).toHaveText("No column chosen. Dropped where it was.");

  // Space, Right (the next column it can go to), Enter: the blank order window, then Blanks ordered.
  const sent = recordActions(page);
  await page.keyboard.press("Space");
  await expect(live(page)).toContainText("It can go to:");
  await page.keyboard.press("ArrowRight");
  await expect(live(page)).toHaveText("Blanks ordered: Mark blank ordered.");
  await expect(cell(page, "blanks-ordered")).toHaveClass(/\bbd-drop-over\b/);
  await page.keyboard.press("Enter");
  const form = page.locator("#blankOrderForm");
  await expect(form).toBeVisible();
  await expect(card(page, S.toOrder).locator(".bd-pending-note")).toHaveText("Mark blank ordered…");
  await form.locator("#blankVendorSelect").selectOption({ label: S.vendor });
  await form.locator("#blankVendorOrderId").fill("PO-BOARD-1");
  await form.getByRole("button", { name: "Mark blank ordered" }).click();
  await expect(form).toHaveCount(0);
  await expect(cell(page, "blanks-ordered").locator(`[data-board-card][data-order="${S.toOrder}"]`)).toHaveCount(1);
  await expect(card(page, S.toOrder).locator(".bd-step")).toHaveText("Blanks ordered");
  await expect(page.locator(".bd-undo")).toContainText(`Order ${S.toOrder}: blank ordered.`);
  const steps = sent.filter(b => b.action === "setFulfillmentStage");
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ orderId: S.toOrder, stage: "blankOrdered", vendorOrderId: "PO-BOARD-1" });
  expect((await rowOf(api, S.toOrder)).step).toBe("blanksOrdered");
});

test("Refresh reads the orders again: a change made elsewhere shows", async ({ page, api }) => {
  await openBoard(page);
  await expect(cell(page, "not-paid").locator(`[data-board-card][data-order="${S.other}"]`)).toHaveCount(1);
  // Paid elsewhere (another person, another tab): the board drawn before doesn't know yet.
  await api("markPaidManual", { org: S.shop.orgId, orderId: S.other, requestId: requestId() });
  await page.waitForTimeout(500);
  await expect(cell(page, "not-paid").locator(`[data-board-card][data-order="${S.other}"]`)).toHaveCount(1);
  const asked = page.waitForRequest(r => r.url().endsWith("/api/orders") && actionOf(r) === "getBoardOrders");
  await page.getByRole("button", { name: "Refresh" }).click();
  const body = sentOf(await asked);
  expect(body.ids).toBeUndefined();                       // every order of the view, afresh
  expect(body.known).toBeUndefined();
  expect(body.viewId).toBeTruthy();
  await expect(cell(page, "design").locator(`[data-board-card][data-order="${S.other}"]`)).toHaveCount(1);
  await expect(cell(page, "not-paid").locator("[data-board-card]")).toHaveCount(0);
  await expect(head(page, "not-paid").locator(".bd-count")).toHaveText("0");
  await expect(page.locator("#bdUpdated")).toHaveText(/^Updated \d/);
  // The shop stays the working shop for this visit.
  await expect(shopPicker(page)).toHaveValue(S.shop.orgId);
});

test("returning to the board reuses unchanged cards and picks up another session's sale", async ({ page, api }) => {
  await openBoard(page);
  const resume = async seconds => {
    await page.clock.setFixedTime(new Date(NOW.getTime() + seconds * 1000));
    const reply = page.waitForResponse(r => r.url().endsWith("/api/orders") && actionOf(r.request()) === "getBoardOrders");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const r = await reply;
    expect(sentOf(r.request()).known.key).toBeTruthy();
    const body = await r.json();
    await expect(page.locator("#bdUpdated")).toHaveText(/^Updated /);
    return body;
  };
  const idle = await resume(91);
  expect(idle.unchanged).toBe(true);
  expect(idle.orders).toBeUndefined();
  await expect(card(page, S.unpaid)).toBeVisible();
  const sale = await api("createLocalSale", { org: S.shop.orgId, requestId: requestId(), paymentMethod: "Check",
    customerName: "Another session", items: [{ productId: S.shop.products[0].productId, size: "", qty: 1 }] });
  const changed = await resume(182);
  expect(changed.orders.some(o => o.orderId === sale.orderId)).toBe(true);
  await expect(card(page, sale.orderId)).toBeVisible();
});
