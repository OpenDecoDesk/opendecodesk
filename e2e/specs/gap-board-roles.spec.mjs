// The Orders board by role (phase 12, migrations/0124; public/admin-board.js, admin-board-moves.js):
//   - Production signs in and lands on the board, on its own "Production" view (Ready to run, In production, Made,
//     QA'd and packed, in due-date lanes on the business's day in Chicago); no money anywhere — not on the board, not on
//     the Orders list, not in the server's answers. Another role, and Production from a deep link, keep their page.
//   - Production moves an order to Made: the confirmation says it can't be taken back (Cancel leaves it), and no Undo is
//     offered. Made can't be taken back: not by the menu, not by a drag, not by the server.
//   - Production's own QA'd and packed comes back with the toast's Undo, or the menu's "Undo: …" after the toast is
//     closed; after 15 minutes (the browser's clock moved on) only Dates… is left. Someone else's step is never Undo.
//   - Back office has its own view (payments columns, totals in the column heads and on the cards) and the Payments to
//     chase view, remembered on its account; Manager has All steps (Completed folded, a Pickup chip, ⚙ Views).
// In ALONE: it sets the business's time zone (America/Chicago), puts the built-in views and their roles as they ship
// (and back as they were), and clears the shared Back office and Manager users' last-used view (and back). The browser
// clock is pinned to 05:30 UTC on 2026-11-28 — still the 27th in Chicago — and every order's dates are fixed.
import crypto from "node:crypto";
import { request as playwrightRequest } from "@playwright/test";
import { test, expect, ADMIN, openAdmin, signInThroughPage, callApi, apiContext, freshIp, slug, uniq, toast, confirmDialog, waitIdle } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";
import { BOARD_DEFAULT_VIEWS } from "../../functions/_lib/boardViews.js";

test.describe.configure({ mode: "serial" });

const ZONE = "America/Chicago";
const NOW = new Date("2026-11-28T05:30:00.000Z");   // 11:30 pm on Nov 27 in Chicago: "today" there is the 27th
const AT = { placed: "2026-11-20T15:00:00.000Z", paid: "2026-11-21T15:00:00.000Z", ordered: "2026-11-22T15:00:00.000Z",
  received: "2026-11-23T15:00:00.000Z", late: "2026-11-27T12:00:00.000Z" };
const USERS = { path: "/api/admin-users" };
const D = {};          // this spec's shop, orders and tag
const saved = {};      // what it changed, to put back

// ---- helpers ------------------------------------------------------------------------------------------------------
const strongPassword = () => "Desk-" + crypto.randomBytes(15).toString("base64url");
const client = (workerIndex) => playwrightRequest.newContext({ baseURL: ADMIN, extraHTTPHeaders: { Origin: ADMIN, "CF-Connecting-IP": freshIp(workerIndex) } });
const tryApi = (ctx, action, body, path) => callApi(ctx, action, body, { allowError: true, withStatus: true, ...(path ? { path } : {}) });
async function withOwner(fn) { const ctx = await apiContext("owner"); try { return await fn((a, b, o) => callApi(ctx, a, b, o)); } finally { await ctx.dispose(); } }

// A user of a built-in role who has replaced the temporary password → { email, password, ctx, user }.
const madeUsers = [];
async function makeUser(api, label, role, workerIndex) {
  const tag = slug("bdr");
  const email = tag + "@example.test";
  const u = await api("create", { name: label + " " + tag.slice(-4), email, role }, USERS);
  const c = await client(workerIndex);
  madeUsers.push({ user: u.user, ctx: c });
  let r = await c.post("/api/admin-session", { data: { email, key: u.temporaryPassword } });
  expect((await r.json()).pending).toBe("password");
  const password = strongPassword();
  r = await c.post("/api/admin-password", { data: { action: "change", current: u.temporaryPassword, next: password } });
  expect((await r.json()).status).toBe("ok");
  r = await c.post("/api/admin-session", { data: { email, key: password } });
  expect(r.status()).toBe(200);
  return { email, password, ctx: c, user: u.user };
}

// The board's parts.
const card = (page, orderId) => page.locator(`[data-board-card][data-order="${orderId}"]`);
const colOf = (page, orderId) => card(page, orderId).evaluate(el => el.closest("[data-board-col]").getAttribute("data-board-col"));
const laneOf = (page, orderId) => card(page, orderId).evaluate(el => el.closest("[data-lane-key]").getAttribute("data-lane-key"));
const head = (page, key) => page.locator(`[data-board-col-head="${key}"]`);
const headLabels = (page) => page.locator("[data-board-col-head] .bd-col-label").allTextContents();
const menu = (page) => page.locator(".bd-menu").last();
const viewOptions = (page) => page.locator("#bdView option").allTextContents();
const undoToast = (page) => page.locator(".bd-undo");
async function expectIn(page, orderId, colKey) {
  await expect(card(page, orderId)).toBeVisible();
  await expect.poll(() => colOf(page, orderId)).toBe(colKey);
  await expect(card(page, orderId)).not.toHaveAttribute("aria-busy", "true");
}
// Opens the board (a fresh load) and narrows it to this spec's orders with the Search box.
async function openBoard(page, hash = "orders/board", seen = D.A) {
  await openAdmin(page, hash);
  await expect(page.locator("#boardPage")).toBeVisible();
  await expect(page.locator("#bdUpdated")).toHaveText(/^Updated /);
  await search(page, seen);
}
async function search(page, seen = D.A) {
  await page.getByLabel("Search").fill(D.tag);
  await expect(card(page, seen)).toBeVisible();
}
// ⋯ on a card → its menu; "Move to" → the columns. Returns the submenu.
async function moveToMenu(page, orderId) {
  await card(page, orderId).locator("[data-board-more]").click();
  await expect(menu(page).getByRole("menuitem", { name: "Move to" })).toBeVisible();
  await menu(page).getByRole("menuitem", { name: "Move to" }).click();
  const sub = page.locator(".bd-menu[data-parent-index]");
  await expect(sub).toBeVisible();
  return sub;
}
async function closeMenus(page) {
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator(".bd-menu")).toHaveCount(0);
}
// Picks the card up with the keyboard and drops it on the next column it can go to to the right.
async function keyboardMoveRight(page, orderId) {
  await card(page, orderId).focus();
  await page.keyboard.press("Space");
  await expect(page.locator("#bdLive")).toContainText("It can go to:");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
}
// The owner's view of one order (its shop's list).
const ownerOrder = (api, orderId) => api("getOrders", { org: D.shop.orgId }).then(r => r.orders.find(o => o.orderId === orderId));

// ---- settings and data: put back at the end ------------------------------------------------------------------------
test.afterAll(async () => {
  await withOwner(async (api) => {
    const soft = (action, body, opts) => api(action, body, { allowError: true, ...(opts || {}) });
    // The views as they were: each built-in's name and columns, and every view's roles.
    for (const v of saved.views || []) {
      const now = (await soft("listBoardViews", {})).views?.find(x => x.id === v.id);
      if (!now) continue;
      if (v.builtIn && JSON.stringify([now.name, now.definition]) !== JSON.stringify([v.name, v.definition])) await soft("saveBoardView", { viewId: v.id, name: v.name, definition: v.definition });
      const roles = (r) => JSON.stringify((r || []).map(x => [x.roleKey, !!x.isDefault]).sort());
      if (roles(now.roles) !== roles(v.roles)) await soft("setBoardViewRoles", { viewId: v.id, roles: (v.roles || []).map(x => ({ roleKey: x.roleKey, isDefault: !!x.isDefault })) });
    }
    // The defaults again where a view's roles were put back after a default moved off it.
    for (const v of saved.views || []) {
      if (!(v.roles || []).some(r => r.isDefault)) continue;
      const now = (await soft("listBoardViews", {})).views?.find(x => x.id === v.id);
      if (now && JSON.stringify((now.roles || []).filter(r => r.isDefault).map(r => r.roleKey).sort()) !== JSON.stringify(v.roles.filter(r => r.isDefault).map(r => r.roleKey).sort()))
        await soft("setBoardViewRoles", { viewId: v.id, roles: v.roles.map(x => ({ roleKey: x.roleKey, isDefault: !!x.isDefault })) });
    }
    if (saved.locale) await soft("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } });
    // This spec's users: moved to Production and switched off.
    for (const { user, ctx } of madeUsers) {
      await ctx.dispose().catch(() => {});
      await soft("setRole", { id: user.id, role: "production" }, USERS);
      await soft("setStatus", { id: user.id, status: "disabled" }, USERS);
    }
    // This spec's orders closed, so they sit on no later board.
    for (const orderId of D.all || []) await soft("setOrderDates", { org: D.shop.orgId, orderId, dates: { deliveredAt: AT.late, completedAt: AT.late } });
  });
  // The shared Back office and Manager users' last-used view, as it was.
  for (const role of ["staff", "manager"]) {
    if (!saved.prefs || !(role in saved.prefs)) continue;
    const ctx = await apiContext(role);
    await callApi(ctx, "savePrefs", { prefs: { board: { viewId: saved.prefs[role] } } }, { ...USERS, allowError: true });
    await ctx.dispose();
  }
});

// ---- The data ------------------------------------------------------------------------------------------------------
test("The data: Chicago business time, the built-in views as they ship, and a shop's five orders at fixed dates", async ({ api, as }, testInfo) => {
  saved.locale = (await api("getLocaleSettings")).locale;
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: saved.locale.country } });

  // The built-in views as they ship, with their roles (and a note of how everything was, for afterAll).
  const listed = await api("listBoardViews", {});
  expect(listed.ready).toBe(true);
  saved.views = listed.views.map(v => ({ id: v.id, key: v.key, builtIn: v.builtIn, name: v.name, definition: v.definition, roles: v.roles }));
  for (const def of BOARD_DEFAULT_VIEWS) {
    const v = listed.views.find(x => x.key === def.key);
    expect(v, "built-in " + def.key).toBeTruthy();
    if (JSON.stringify([v.name, v.definition]) !== JSON.stringify([def.name, def.definition])) await api("resetBoardView", { viewId: v.id });
    await api("setBoardViewRoles", { viewId: v.id, roles: def.roles });
  }
  const again = await api("listBoardViews", {});
  for (const def of BOARD_DEFAULT_VIEWS) {
    const v = again.views.find(x => x.key === def.key);
    expect(v.definition).toEqual(def.definition);
    expect(v.roles.map(r => [r.roleKey, !!r.isDefault]).sort()).toEqual(def.roles.map(r => [r.roleKey, r.isDefault]).sort());
  }
  D.viewId = Object.fromEntries(again.views.map(v => [v.key, v.id]));

  // The shared Back office and Manager users: no last-used view, so each opens on its role's default.
  saved.prefs = {};
  for (const role of ["staff", "manager"]) {
    const ctx = await apiContext(role, testInfo.workerIndex);
    const me = await callApi(ctx, "me", {}, USERS);
    saved.prefs[role] = (me.prefs && me.prefs.board && me.prefs.board.viewId) ?? null;
    await callApi(ctx, "savePrefs", { prefs: { board: { viewId: null } } }, USERS);
    await ctx.dispose();
  }

  // A shop and five pickup orders, each placed by a customer on its page: A, B, E ready to run (due the 27th, the 26th,
  // Dec 20); C made and packed by the owner (due Dec 2); D not paid (no due date).
  D.tag = slug("bdr");
  D.shop = await makeShop(api, { prefix: "bdr", name: uniq("Example Club"), products: [{ name: "Sample Tee", price: 20 }] });
  const customer = await as(null);
  const place = async (letter) => (await placeOrder(customer, D.shop, { customer: "Pat " + letter + " " + D.tag, email: "pat@example.com", delivery: "Local pickup" })).orderId;
  for (const k of ["A", "B", "C", "D", "E"]) D[k] = await place(k);
  D.all = [D.A, D.B, D.C, D.D, D.E];
  const org = D.shop.orgId;
  for (const id of D.all) await api("setOrderDates", { org, orderId: id, dates: { placedAt: AT.placed } });
  const ready = async (id, receivedAt) => {
    await api("markPaidManual", { org, orderId: id, requestId: slug("pay"), at: AT.paid });
    await api("setFulfillmentStage", { org, orderId: id, stage: "digitizingComplete", at: AT.ordered }, { allowError: true });
    await api("setFulfillmentStage", { org, orderId: id, stage: "designApproved", at: AT.ordered }, { allowError: true });
    await api("setFulfillmentStage", { org, orderId: id, stage: "blankOrdered", at: AT.ordered });
    await api("setFulfillmentStage", { org, orderId: id, stage: "blankReceived", at: receivedAt });
  };
  await ready(D.A, AT.received);
  await ready(D.B, AT.late);
  await ready(D.C, AT.received);
  await ready(D.E, AT.received);
  await api("setFulfillmentStage", { org, orderId: D.C, stage: "manufactured", at: AT.received });
  await api("setFulfillmentStage", { org, orderId: D.C, stage: "qaPacked", at: AT.received });
  const due = { [D.A]: "2026-11-27", [D.B]: "2026-11-26", [D.C]: "2026-12-02", [D.E]: "2026-12-20" };
  for (const [orderId, dueDate] of Object.entries(due)) await api("setOrderDueDate", { orderId, dueDate });

  const rows = (await api("getBoardOrders", { ids: D.all })).orders;
  const step = (id) => rows.find(r => r.orderId === id).step;
  expect([D.A, D.B, D.C, D.D, D.E].map(step)).toEqual(["readyToRun", "readyToRun", "packedForPickup", "unpaid", "readyToRun"]);
  expect(rows.find(r => r.orderId === D.A).stepAt).toBe(AT.received);
});

// ---- Production ----------------------------------------------------------------------------------------------------
test("Production signs in and lands on its board: four columns, due lanes on Chicago's day, aging, no money and no ⚙ Views", async ({ api, as }, testInfo) => {
  const u = await makeUser(api, "Pat Production", "production", testInfo.workerIndex);
  D.prod = u;
  const page = await as(null);
  await page.clock.install({ time: NOW });
  await page.goto(ADMIN + "/");
  await signInThroughPage(page, u);
  await expect(page).toHaveURL(/#orders\/board$/);
  await expect(page.locator("#boardPage")).toBeVisible();
  await expect(page).toHaveTitle(/Orders board/);
  await expect(page.locator("#bdView")).toHaveValue("production");
  await expect.poll(() => viewOptions(page)).toEqual(["Production", "Coming up", "Ship & pick up"]);
  await expect(page.locator("#bdViews")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Show orders as" }).getByRole("link", { name: "Board" })).toHaveAttribute("aria-current", "page");
  await expect.poll(() => headLabels(page)).toEqual(["Ready to run", "In production", "Made", "QA'd and packed"]);
  await expect(page.locator("#bdUpdated")).toHaveText(/^Updated /);
  await search(page);

  // Columns and counts (the search leaves this spec's cards only); D, not paid, is on no column of this view.
  for (const id of [D.A, D.B, D.E]) await expectIn(page, id, "ready");
  await expectIn(page, D.C, "packed");
  await expect(card(page, D.D)).toHaveCount(0);
  await expect(head(page, "ready").locator(".bd-count")).toHaveText("3 / 15");
  await expect(head(page, "in-production").locator(".bd-count")).toHaveText("0 / 10");
  await expect(head(page, "made").locator(".bd-count")).toHaveText("0");
  await expect(head(page, "packed").locator(".bd-count")).toHaveText("1");
  await expect(page.locator("#bdFoot")).toHaveText("1 open order isn't on this view");
  await page.locator("#bdOffView").click();
  const off = page.getByRole("dialog").last();
  await expect(off).toContainText("1 open order not on this view");
  await expect(off.locator("tbody tr")).toHaveCount(1);
  await expect(off.locator("tbody tr")).toContainText(D.D);
  await expect(off.locator("tbody tr")).toContainText("Unpaid");
  await expect(off).not.toContainText("⚙ Views");
  await page.keyboard.press("Escape");
  await expect(off).toBeHidden();

  // Lanes by due date on the business's day: 11:30 pm on the 27th in Chicago (the 28th in UTC).
  expect(await page.locator("[data-bd-lane]").allTextContents()).toEqual(["▾ Overdue 1", "▾ Today 1", "▾ This week 1", "▾ Later 1", "▾ No due date 0"]);
  expect(await laneOf(page, D.A)).toBe("today");
  expect(await laneOf(page, D.B)).toBe("overdue");
  expect(await laneOf(page, D.C)).toBe("week");
  expect(await laneOf(page, D.E)).toBe("later");
  // Days in the step from the step's own date (blanks received on the 23rd: amber from 3 days; the 27th: today).
  await expect(card(page, D.A).locator(".bd-aging")).toHaveText("4d in this step");
  await expect(card(page, D.A)).toHaveClass(/bd-age-amber/);
  await expect(card(page, D.B).locator(".bd-aging")).toHaveText("Today in this step");
  await expect(card(page, D.B)).not.toHaveClass(/bd-age-/);

  // No money anywhere: no column totals, no card totals, no payment label, no dollar sign.
  await expect(page.locator("#boardPage .bd-money, #boardPage .bd-total, #boardPage .bd-pay")).toHaveCount(0);
  await expect(page.locator("#boardPage")).not.toContainText("$");

  // The server's answers: no amounts (only whether something is owed), only the role's own views.
  const ans = await callApi(u.ctx, "getBoardOrders", { ids: D.all });
  expect(ans.money).toBe(false);
  for (const r of ans.orders) for (const k of ["total", "balanceDue", "rushFee", "totalCents"]) expect(r, r.orderId + " " + k).not.toHaveProperty(k);
  expect(ans.orders.find(r => r.orderId === D.D).facts.balanceDue).toBe(true);
  expect(ans.orders.find(r => r.orderId === D.A).facts.balanceDue).toBe(false);
  const owner = await api("getBoardOrders", { ids: [D.D] });
  expect(owner.money).toBe(true);
  expect(owner.orders[0]).toMatchObject({ total: 20, balanceDue: 20 });
  const views = await callApi(u.ctx, "listBoardViews", {});
  expect(views.views.map(v => v.key)).toEqual(["production", "coming-up", "ship-pickup"]);
  expect(views.defaultViewId).toBe(D.viewId.production);
  expect(views).not.toHaveProperty("roles");
  for (const v of views.views) expect(v).not.toHaveProperty("roles");
  const notMine = await tryApi(u.ctx, "getBoardOrders", { viewId: D.viewId["back-office"] });
  expect(notMine.status).toBe(404);
  expect(notMine.data.message).toBe("That board view isn't one your role has.");
  const save = await tryApi(u.ctx, "saveBoardView", { name: "Mine", definition: BOARD_DEFAULT_VIEWS[3].definition });
  expect(save.status).toBe(403);

  // The Orders list (List): no order total, line price or balance due either — in the page and in the answer.
  await page.getByRole("group", { name: "Show orders as" }).getByRole("link", { name: "List" }).click();
  await expect(page).toHaveURL(/#orders\//);
  await openAdmin(page, "orders/" + D.shop.orgId);
  const row = page.locator(`tr[data-order="${D.D}"]`).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText("Sample Tee");
  await expect(row).not.toContainText("$");
  await expect(page.locator("#ordSummaryBar")).not.toContainText("$");
  await expect(page.locator("#ordSummaryBar")).not.toContainText("balance due");
  const list = (await callApi(u.ctx, "getOrders", { org: D.shop.orgId })).orders.find(o => o.orderId === D.D);
  for (const k of ["total", "balanceDue", "amountReceived", "payments", "subtotal"]) expect(list, k).not.toHaveProperty(k);
  expect(list.owes).toBe(true);
  expect(list.items[0]).not.toHaveProperty("lineTotal");
  expect(list.items[0]).not.toHaveProperty("unitPrice");
  // …while the owner's list shows the money.
  const ownerPage = await as("owner");
  await ownerPage.clock.install({ time: NOW });   // the list opens on the last 30 days, and these orders are dated
  await openAdmin(ownerPage, "orders/" + D.shop.orgId);
  await expect(ownerPage.locator(`tr[data-order="${D.D}"]`).first()).toContainText("$20.00");
});

test("Signing in: Production from a link keeps that page; Manager keeps Home", async ({ api, as }, testInfo) => {
  const page = await as(null);
  await page.goto(ADMIN + "/#runorder");
  await signInThroughPage(page, D.prod);
  await expect(page.getByRole("navigation", { name: "Admin" })).toBeVisible();
  await waitIdle(page);
  await expect(page).toHaveURL(/#runorder$/);
  await expect(page.locator("#boardPage")).toHaveCount(0);

  const m = await makeUser(api, "Pat Manager", "manager", testInfo.workerIndex);
  const mp = await as(null);
  await mp.goto(ADMIN + "/");
  await signInThroughPage(mp, m);
  await expect(mp.getByRole("navigation", { name: "Admin" })).toBeVisible();
  await waitIdle(mp);
  await expect(mp).not.toHaveURL(/orders\/board/);
  await expect(mp.locator("#boardPage")).toHaveCount(0);
});

// ---- Back office and Manager (before Production moves anything) ----------------------------------------------------
test("Back office: its own view with the payments columns and money in the heads and on the cards; Payments to chase is remembered", async ({ as }, testInfo) => {
  const page = await as("staff");
  await page.clock.install({ time: NOW });
  await openBoard(page);
  await expect(page).toHaveURL(/#orders\/board$/);
  await expect(page.locator("#bdView")).toHaveValue("back-office");
  expect(await viewOptions(page)).toEqual(["Payments to chase", "Back office"]);
  await expect(page.locator("#bdViews")).toHaveCount(0);
  const labels = await headLabels(page);
  for (const l of ["Unpaid", "Paid · order blanks", "Blanks ordered", "In the shop", "Ready to ship", "Ready for pickup", "Shipped · to close", "Completed (7 days)"]) expect(labels).toContain(l);
  expect(labels).not.toContain("Ready to run");
  await expect(page.locator('[data-bd-collapse="completed"]')).toHaveAttribute("aria-expanded", "false");

  await expectIn(page, D.D, "not-paid");
  for (const id of [D.A, D.B, D.E]) await expectIn(page, id, "in-the-shop");
  await expectIn(page, D.C, "pickup");
  await expect(card(page, D.D).locator(".bd-total")).toHaveText("$20.00");
  await expect(card(page, D.A).locator(".bd-total")).toHaveText("$20.00");
  await expect(card(page, D.D).locator(".bd-pay")).toHaveClass(/bd-pay-unpaid/);
  await expect(card(page, D.A).locator(".bd-pay")).toHaveClass(/bd-pay-paid/);
  await expect(head(page, "not-paid").locator(".bd-money")).toHaveText("$20.00");
  await expect(head(page, "in-the-shop").locator(".bd-money")).toHaveText("$60.00");
  await expect(head(page, "pickup").locator(".bd-money")).toHaveText("$20.00");
  await expect(head(page, "in-the-shop").locator(".bd-count")).toHaveText("3");
  // The step inside a column of several: "In the shop" says Ready to run.
  await expect(card(page, D.A).locator(".bd-step")).toHaveText("Ready to run");

  const ctx = await apiContext("staff", testInfo.workerIndex);
  const ans = await callApi(ctx, "getBoardOrders", { ids: [D.D, D.A] });
  expect(ans.money).toBe(true);
  expect(ans.orders.find(r => r.orderId === D.D)).toMatchObject({ total: 20, balanceDue: 20 });
  const views = await callApi(ctx, "listBoardViews", {});
  expect(views.defaultViewId).toBe(D.viewId["back-office"]);
  expect(views).not.toHaveProperty("roles");
  const assign = await tryApi(ctx, "setBoardViewRoles", { viewId: D.viewId["back-office"], roles: [{ roleKey: "staff", isDefault: true }] });
  expect(assign.status).toBe(403);
  await ctx.dispose();

  // Payments to chase: the money columns; chosen once, it opens again next time (kept on the account).
  await page.locator("#bdView").selectOption("payments");
  await expect(page).toHaveURL(/#orders\/board\/payments$/);
  await expect.poll(() => headLabels(page)).toEqual(expect.arrayContaining(["Unpaid, no work", "Working, pay on delivery", "Delivered, balance due"]));
  await search(page, D.D);
  await expectIn(page, D.D, "not-paid");
  await expect(card(page, D.A)).toHaveCount(0);
  await expect(card(page, D.D).locator(".bd-total")).toHaveText("$20.00");
  await expect(card(page, D.D).locator(".bd-aging")).toHaveText("7d in this step");
  await expect.poll(async () => { const c = await apiContext("staff"); const me = await callApi(c, "me", {}, USERS); await c.dispose(); return me.prefs?.board?.viewId; }).toBe("payments");
  await openBoard(page, "orders/board", D.D);
  await expect(page.locator("#bdView")).toHaveValue("payments");
  await expect(card(page, D.D)).toBeVisible();
});

test("Manager: All steps — every step's column, Completed folded, the Pickup chip, money, and ⚙ Views", async ({ as }, testInfo) => {
  const page = await as("manager");
  await page.clock.install({ time: NOW });
  await openBoard(page);
  await expect(page.locator("#bdView")).toHaveValue("all-steps");
  expect(await viewOptions(page)).toEqual(expect.arrayContaining(["All steps", "Payments to chase", "Back office", "Production", "Coming up", "Ship & pick up"]));
  await expect(page.locator("#bdViews")).toBeVisible();
  const labels = await headLabels(page);
  for (const l of ["Unpaid", "Blanks to order", "Blanks ordered", "Ready to run", "In production", "Made · to QA", "Packed", "Shipped", "Delivered · to close", "Completed (14 days)"]) expect(labels).toContain(l);
  await expect(page.locator('[data-bd-collapse="completed"]')).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator('[data-bd-collapse="completed"]')).toHaveAttribute("aria-label", "Show Completed (14 days)");
  await expect(page.locator('[data-bd-collapse="ready"]')).toHaveAttribute("aria-label", "Fold Ready to run");

  await expectIn(page, D.D, "not-paid");
  for (const id of [D.A, D.B, D.E]) await expectIn(page, id, "ready");
  await expectIn(page, D.C, "packed");
  await expect(card(page, D.C).locator(".bd-chip")).toHaveText("Pickup");
  await expect(card(page, D.A).locator(".bd-chip")).toHaveCount(0);
  await expect(head(page, "ready").locator(".bd-count")).toHaveText("3 / 15");
  await expect(head(page, "ready").locator(".bd-money")).toHaveText("$60.00");
  await expect(head(page, "not-paid").locator(".bd-money")).toHaveText("$20.00");
  // All steps has no total field on its cards: the money is in the heads.
  await expect(card(page, D.A).locator(".bd-total")).toHaveCount(0);
  await expect(page.locator("#bdFoot")).toHaveText("");

  const ctx = await apiContext("manager", testInfo.workerIndex);
  const views = await callApi(ctx, "listBoardViews", {});
  expect(views.defaultViewId).toBe(D.viewId["all-steps"]);
  expect(views.views.find(v => v.key === "production").roles).toEqual([{ roleKey: "production", isDefault: true }]);
  expect(views.roles.map(r => r.key)).toEqual(expect.arrayContaining(["admin", "manager", "staff", "production"]));
  await ctx.dispose();
});

// ---- Production moves ------------------------------------------------------------------------------------------------
test("Production moves: to Made with its confirmation (no Undo, never back); its own QA'd and packed undone within 15 minutes", async ({ api, as }) => {
  const page = await as(null);
  await test.step("To Made: the confirmation says it can't be taken back, Cancel leaves it, no Undo after", async () => {
    await page.clock.install({ time: NOW });
    await page.goto(ADMIN + "/");
    await signInThroughPage(page, D.prod);
    await expect(page).toHaveURL(/#orders\/board$/);
    await expect(page.locator("#bdUpdated")).toHaveText(/^Updated /);
    await search(page);

    // The menu: Move to ▸ Made (and QA'd and packed, two steps); not In production (the Run order starts it).
    const sub = await moveToMenu(page, D.A);
    await expect(sub.getByRole("menuitem", { name: "Made", exact: true })).not.toHaveAttribute("aria-disabled", "true");
    const inProd = sub.getByRole("menuitem", { name: /^In production/ });
    await expect(inProd).toHaveAttribute("aria-disabled", "true");
    await expect(inProd).toContainText("Start it on the Run order");
    await sub.getByRole("menuitem", { name: "Made", exact: true }).click();
    let dlg = page.getByRole("dialog").last();
    await expect(dlg).toContainText(`Move order ${D.A} to Made?`);
    await expect(dlg).toContainText("Mark made.");
    await expect(dlg).toContainText("Marking it made uses up the blanks and transfers. It can't be taken back.");
    await dlg.getByRole("button", { name: "Cancel" }).click();
    await expect(dlg).toBeHidden();
    await expectIn(page, D.A, "ready");
    expect((await ownerOrder(api, D.A)).manufacturedAt || null).toBe(null);

    // With the keyboard: Space, Right (Made: In production is skipped), Enter → the confirmation → Move → when → made.
    await keyboardMoveRight(page, D.A);
    dlg = page.getByRole("dialog").last();
    await expect(dlg).toContainText(`Move order ${D.A} to Made?`);
    await dlg.getByRole("button", { name: "Move" }).click();
    dlg = page.getByRole("dialog").last();
    await expect(dlg).toContainText(`Mark order ${D.A} as manufactured?`);
    await confirmDialog(page);
    await expectIn(page, D.A, "made");
    await expect(head(page, "made").locator(".bd-count")).toHaveText("1");
    await expect(head(page, "ready").locator(".bd-count")).toHaveText("2 / 15");
    expect((await ownerOrder(api, D.A)).manufacturedAt).toBeTruthy();
    // Made has no Undo: no toast, and no "Undo" on the card's menu.
    await expect(page.locator("#bdLive")).toContainText(`Moved order ${D.A} to Made.`);
    await expect(undoToast(page)).toHaveCount(0);
    await card(page, D.A).locator("[data-board-more]").click();
    await expect(menu(page).getByRole("menuitem", { name: "Move to" })).toBeVisible();
    await expect(menu(page).getByRole("menuitem", { name: /^Undo/ })).toHaveCount(0);
    await closeMenus(page);
  });

  await test.step("Made can't be taken back: the menu says why, a drag back is refused, and so is the server — even for the owner", async () => {
    const sub = await moveToMenu(page, D.A);
    const back = sub.getByRole("menuitem", { name: /^Ready to run/ });
    await expect(back).toHaveAttribute("aria-disabled", "true");
    await expect(back).toContainText("Manufactured can't be taken back — the blanks were used.");
    await closeMenus(page);

    // A drag from Made onto Ready to run: refused, said in a toast; the card stays in Made.
    const to = await page.locator('[data-board-col="ready"][data-lane-key], [data-board-col="ready"]').first().boundingBox();
    // A press on a card still being read after the menu's last ask is ignored (slow machines, CI): press again until
    // the drag starts.
    await expect(async () => {
      const from = await card(page, D.A).boundingBox();
      await page.mouse.move(from.x + 20, from.y + 10);
      await page.mouse.down();
      await page.mouse.move(from.x + 40, from.y + 20, { steps: 4 });
      if (!(await page.locator(".bd-ghost").isVisible())) { await page.mouse.up(); throw new Error("no drag yet"); }
    }).toPass({ timeout: 15_000, intervals: [250, 500, 1000] });
    await expect(page.locator('[data-board-col-head="ready"]')).toHaveClass(/bd-drop-no/);
    await page.mouse.move(to.x + 20, to.y + 10, { steps: 8 });
    await page.mouse.up();
    await expect(toast(page)).toContainText("Manufactured can't be taken back — the blanks were used.");
    await expectIn(page, D.A, "made");

    const r = await tryApi(D.prod.ctx, "undoFulfillmentStage", { org: D.shop.orgId, orderId: D.A, stage: "manufactured" });
    expect(r.status).toBe(409);
    expect(r.data.message).toBe("Manufactured can't be taken back — the blanks and transfers were used.");
    const o = await api("undoFulfillmentStage", { org: D.shop.orgId, orderId: D.A, stage: "manufactured" }, { allowError: true });
    expect(o.message).toBe("Manufactured can't be taken back — the blanks and transfers were used.");
    expect((await ownerOrder(api, D.A)).manufacturedAt).toBeTruthy();
    // Production can't clear it with Dates… either.
    const dates = await tryApi(D.prod.ctx, "setOrderDates", { org: D.shop.orgId, orderId: D.A, dates: { manufacturedAt: null } });
    expect(dates.status).toBe(403);
  });

  await test.step("Production's own QA'd and packed comes back with the toast's Undo, or the menu's after the toast is closed", async () => {
    await keyboardMoveRight(page, D.A);
    await expect(page.getByRole("dialog").last()).toContainText(`Mark order ${D.A} as QA and packed?`);
    await confirmDialog(page);
    await expectIn(page, D.A, "packed");
    await expect(undoToast(page)).toContainText(`Order ${D.A}: QA'd and packed.`);
    await expect(page.locator("#bdLive")).toContainText("Undo is on the order's menu for 15 minutes.");
    expect((await ownerOrder(api, D.A)).qaPackedAt).toBeTruthy();

    await undoToast(page).getByRole("button", { name: "Undo" }).click();
    await expect(undoToast(page)).toHaveCount(0);
    await expect(toast(page)).toContainText(`Took back QA'd and packed on order ${D.A}.`);
    await expectIn(page, D.A, "made");
    expect((await ownerOrder(api, D.A)).qaPackedAt || null).toBe(null);
    const audit = await api("getAuditLog", { orderId: D.A, filter: "order.fulfillment_stage_undone" });
    expect(audit.entries.length).toBe(1);
    expect(audit.entries[0].detail).toMatchObject({ stage: "qaPacked" });

    // Again, the toast closed with ✕: the card's menu has "Undo: QA'd and packed".
    await keyboardMoveRight(page, D.A);
    await confirmDialog(page);
    await expectIn(page, D.A, "packed");
    await undoToast(page).getByRole("button", { name: "Close" }).click();
    await expect(undoToast(page)).toHaveCount(0);
    await card(page, D.A).locator("[data-board-more]").click();
    const undo = menu(page).getByRole("menuitem", { name: "Undo: QA'd and packed" });
    await expect(undo).toBeVisible();
    const sub = await (async () => { await menu(page).getByRole("menuitem", { name: "Move to" }).click(); return page.locator(".bd-menu[data-parent-index]"); })();
    await expect(sub.getByRole("menuitem", { name: "Made", exact: true })).not.toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    await expect(sub).toHaveCount(0);
    await undo.click();
    await expect(toast(page)).toContainText(`Took back QA'd and packed on order ${D.A}.`);
    await expectIn(page, D.A, "made");
    expect((await ownerOrder(api, D.A)).qaPackedAt || null).toBe(null);
  });

  await test.step("After 15 minutes the Undo is gone (Dates… is a manager's), and someone else's step is never Production's to undo", async () => {
    await keyboardMoveRight(page, D.A);
    await confirmDialog(page);
    await expectIn(page, D.A, "packed");
    await expect(undoToast(page)).toBeVisible();
    // The toast goes by itself; 16 minutes on, the menu offers no Undo and says why Made is out of reach.
    await page.clock.fastForward("16:00");
    await expect(undoToast(page)).toHaveCount(0);
    await card(page, D.A).locator("[data-board-more]").click();
    await expect(menu(page).getByRole("menuitem", { name: "Move to" })).toBeVisible();
    await expect(menu(page).getByRole("menuitem", { name: /^Undo/ })).toHaveCount(0);
    await menu(page).getByRole("menuitem", { name: "Move to" }).click();
    const made = page.locator(".bd-menu[data-parent-index]").getByRole("menuitem", { name: /^Made/ });
    await expect(made).toHaveAttribute("aria-disabled", "true");
    await expect(made).toContainText("Only your own step can be taken back, within 15 minutes. Ask a manager to change it with Dates….");
    await closeMenus(page);

    // C was packed by the owner: no Undo on its menu, Made out of reach, and the server refuses Production.
    await card(page, D.C).locator("[data-board-more]").click();
    await expect(menu(page).getByRole("menuitem", { name: "Move to" })).toBeVisible();
    await expect(menu(page).getByRole("menuitem", { name: /^Undo/ })).toHaveCount(0);
    await menu(page).getByRole("menuitem", { name: "Move to" }).click();
    const madeC = page.locator(".bd-menu[data-parent-index]").getByRole("menuitem", { name: /^Made/ });
    await expect(madeC).toHaveAttribute("aria-disabled", "true");
    await expect(madeC).toContainText("Only your own step can be taken back");
    await closeMenus(page);
    const r = await tryApi(D.prod.ctx, "undoFulfillmentStage", { org: D.shop.orgId, orderId: D.C, stage: "qaPacked" });
    expect(r.status).toBe(409);
    expect(r.data.message).toBe("Only your own step can be taken back, within 15 minutes. Ask a manager to change it with Dates….");
    expect((await ownerOrder(api, D.C)).qaPackedAt).toBeTruthy();
    // A step that isn't Production's half (blanks) is refused before anything is read.
    const early = await tryApi(D.prod.ctx, "undoFulfillmentStage", { org: D.shop.orgId, orderId: D.B, stage: "blankReceived" });
    expect(early.status).toBe(403);
    expect((await ownerOrder(api, D.B)).blankReceivedAt).toBeTruthy();
    // The server still has its own 15 minutes (its clock didn't move): Production's own step comes back through it.
    const mine = await tryApi(D.prod.ctx, "undoFulfillmentStage", { org: D.shop.orgId, orderId: D.A, stage: "qaPacked" });
    expect(mine.status).toBe(200);
    expect(mine.data.order).not.toHaveProperty("total");
    expect(mine.data.order.qaPackedAt || null).toBe(null);
  });
});
