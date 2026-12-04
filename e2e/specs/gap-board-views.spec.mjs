// Orders → Board → ⚙ Views (phase 12, migrations/0124; public/admin-board-views.js, functions/api/orders.js
// listBoardViews / saveBoardView / setBoardViewRoles / resetBoardView / deleteBoardView), in a real browser:
//   - the owner makes a view through the window: + New, the checks that stop a Save (no name, a column with no step, a
//     limit out of range) and the warnings that don't (steps on no column, a step an earlier column takes), two
//     columns (+ Add column, ▼ / ▲ to reorder), Rows by Shop, the Shops it starts filtered to, the counts of the
//     loaded orders per column, "Add view"; the server keeps what was sent.
//   - Roles: Back office is given the view as its default ("now: Back office" before), Save roles; the server moves
//     Back office's default off its built-in view. Users → Roles → Back office → "Board views…" opens on that view's
//     Roles part with Back office marked.
//   - Back office signs in and the board opens on the view: its two columns, a lane per shop with its own cards, and
//     no ⚙ Views (Read only on orders.boardViews); the server refuses Back office every change.
//   - WIP limits: a limit under the column's count turns its head amber ("2 / 1", "over the limit of 1 — a warning
//     only"), for the owner and for Back office; Undo changes and Discard changes? leave the view as saved.
//   - Back office's built-in view is changed (name and a limit) and then Reset to default: back as it ships, its roles
//     as they were; a made view has no Reset and a built-in no Delete (and the server refuses both).
//   - The made view is deleted: gone on the server, and Back office falls back to its built-in "Back office" view.
//   - Production and Back office have no ⚙ Views; a Manager (Full) has it, with the Roles part.
//
// The business time zone is America/Chicago and every browser's clock is fixed (nothing here depends on the date).
// It changes board views and which role opens on which (install-wide), so it is in ALONE in playwright.config.mjs; at
// the end every view, role assignment, the time zone and the board choice of the owner and Back office are put back.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { test, expect, ADMIN, openAdmin, toast, uniq, apiContext, callApi } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

const ZONE = "America/Chicago";
const NOW = new Date("2026-11-18T17:30:00.000Z");    // a fixed Wednesday, 11:30 in Chicago
const NO_ROLE = "Your role can't do this. Ask an admin.";
const USERS = { path: "/api/admin-users" };
const requestId = () => "e2e" + crypto.randomBytes(8).toString("hex");
const here = path.dirname(fileURLToPath(import.meta.url));

// The built-in views as they ship (functions/_lib/boardViews.js: no imports, only `export const`/`export function`, so
// it is read as plain source the way the unit tests read it).
const SHIPPED = (() => {
  const src = fs.readFileSync(path.join(here, "..", "..", "functions", "_lib", "boardViews.js"), "utf8").replace(/^export /gm, "");
  return new Function(src + "\nreturn BOARD_DEFAULT_VIEWS;")();
})();
const shipped = (key) => SHIPPED.find(v => v.key === key);

// One after another in one worker: each test builds on the one before (the view, its roles), and a failure must not
// start the file again in a new worker, whose beforeAll would take the half-changed views as the ones to put back.
test.describe.configure({ mode: "serial" });

const S = {};          // the shops, the orders, the made view
const saved = {};      // what is put back at the end

// ---- helpers ---------------------------------------------------------------------------------------------
const sentOf = (req) => { try { return JSON.parse(req.postData() || "{}"); } catch (e) { return {}; } };
function recordActions(page) {
  const sent = [];
  page.on("request", (r) => { if (r.url().endsWith("/api/orders") && r.method() === "POST") sent.push(sentOf(r).action); });
  return sent;
}
const tryApi = (ctx, action, body) => callApi(ctx, action, body, { allowError: true, withStatus: true });
const refused = (r, what, message = NO_ROLE, status = 403) => {
  expect(r.status, what + " is refused: " + JSON.stringify(r.data)).toBe(status);
  expect(r.data.status, what).toBe("error");
  expect(r.data.message, what).toBe(message);
};
const viewsOf = async (api) => (await api("listBoardViews")).views;
const viewByName = async (api, name) => (await viewsOf(api)).find(v => v.name === name) || null;
const viewByKey = async (api, key) => (await viewsOf(api)).find(v => v.key === key) || null;

// The views window and its parts.
const win = (page) => page.locator(".admin-modal", { has: page.locator("[data-bv-root]") });
const item = (page, name) => win(page).locator('[data-bv="pick"]', { has: page.locator(".bv-item-name", { hasText: new RegExp("^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$") }) });
const label = (page, i) => win(page).locator(`input[data-bv="label"][data-col="${i}"]`);
const step = (page, i, k) => win(page).locator(`input[data-bv="step"][data-col="${i}"][value="${k}"]`);
const limit = (page, i) => win(page).locator(`input[data-bv="num"][data-prop="wip"][data-col="${i}"]`);
const preview = (page) => win(page).locator("[data-bv-preview]");
const btn = (page, a) => win(page).locator(`[data-bv="${a}"]`);
const head = (page, key) => page.locator(`#bdBoard [data-board-col-head="${key}"]`);
const confirmIn = async (page, text, button) => {
  const dlg = page.locator(".confirm-modal");
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText(text);
  await dlg.getByRole("button", { name: button, exact: true }).click();
  await expect(page.locator(".confirm-modal")).toHaveCount(0);
};

// The board (a fresh load), then the window from its ⚙ Views.
async function openBoard(page) {
  await openAdmin(page, "orders/board");
  await expect(page.locator("#boardPage")).toBeVisible();
  await expect(page.locator("#bdUpdated")).toContainText("Updated");
}
async function openViews(page) {
  await page.locator("#bdViews").click();
  await expect(win(page)).toBeVisible();
  await expect(win(page).locator(".bv-list")).toBeVisible();
}
// ✕ does nothing while the window is still reloading after a save ("View saved." shows before that reload is done),
// so it is pressed again until the window is gone.
async function closeViews(page) {
  await expect(async () => {
    if (await win(page).count()) await win(page).locator("[data-modal-close]").click({ timeout: 1000 });
    await expect(win(page)).toHaveCount(0, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
}

// ---- settings and data ------------------------------------------------------------------------------------
test.beforeAll(async ({ api }) => {
  saved.locale = (await api("getLocaleSettings")).locale;
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: saved.locale.country } });
  // Every view as it is now (the owner sees them all, with their roles), to put back at the end.
  saved.views = (await viewsOf(api)).map(v => ({ id: v.id, key: v.key, name: v.name, builtIn: v.builtIn, definition: v.definition, roles: v.roles }));
  // The view the owner and Back office last chose on the board is theirs; this spec clears Back office's (so it opens
  // on its role's default) and puts both back at the end.
  saved.ownerBoard = ((await api("me", {}, USERS)).prefs || {}).board || null;
  const staff = await apiContext("staff");
  try {
    saved.staffBoard = ((await callApi(staff, "me", {}, USERS)).prefs || {}).board || null;
    await callApi(staff, "savePrefs", { prefs: { board: { viewId: null } } }, USERS);
  } finally { await staff.dispose(); }

  S.shopA = await makeShop(api, { prefix: "bva", name: uniq("Example Club"), products: [{ name: "Example Club Tee", price: 20 }] });
  S.shopB = await makeShop(api, { prefix: "bvb", name: uniq("Example School District"), products: [{ name: "Example District Tee", price: 18 }] });
  const sale = async (shop, customer) => (await api("createLocalSale", { org: shop.orgId, requestId: requestId(),
    items: [{ productId: shop.products[0].productId, size: "", qty: 1 }], paymentMethod: "Check", customerName: customer })).orderId;
  // Shop A: two not paid and one paid (its next step is design or blanks); shop B: one not paid.
  S.a1 = await sale(S.shopA, uniq("Pat Example"));
  S.a2 = await sale(S.shopA, uniq("Sam Example"));
  S.a3 = await sale(S.shopA, uniq("Alex Example"));
  await api("markPaidManual", { org: S.shopA.orgId, orderId: S.a3, requestId: requestId() });
  S.b1 = await sale(S.shopB, uniq("Jo Example"));
  // A third shop the view leaves out, with an open order: never counted as "not on this view".
  S.shopC = await makeShop(api, { prefix: "bvc", name: uniq("Example Club"), products: [{ name: "Example Other Tee", price: 15 }] });
  S.c1 = await sale(S.shopC, uniq("Lee Example"));
  const rows = (await api("getBoardOrders", { ids: [S.a1, S.a2, S.a3, S.b1] })).orders;
  S.paidStep = rows.find(o => o.orderId === S.a3).step;
  expect(rows.map(o => o.step).sort()).toEqual([S.paidStep, "unpaid", "unpaid", "unpaid"].sort());
  expect(["digitizing", "blanksToOrder"]).toContain(S.paidStep);
  S.name = uniq("Example desk view");
});

// Whatever the tests did, the install goes back to what it was.
test.afterAll(async () => {
  const ctx = await apiContext("owner");
  const api = (a, b) => callApi(ctx, a, b);
  try {
    const now = await viewsOf(api);
    // Views this spec made (any left by a failure).
    for (const v of now) if (!saved.views.some(s => s.id === v.id) && /^Example desk view /.test(v.name)) await api("deleteBoardView", { viewId: v.id }).catch(() => {});
    for (const s of saved.views || []) {
      const v = now.find(x => x.id === s.id);
      if (!v) continue;
      if (v.name !== s.name || JSON.stringify(v.definition) !== JSON.stringify(s.definition)) {
        const ship = s.builtIn && shipped(s.key);
        if (ship && ship.name === s.name && JSON.stringify(ship.definition) === JSON.stringify(s.definition)) await api("resetBoardView", { viewId: s.id }).catch(() => {});
        else await api("saveBoardView", { viewId: s.id, name: s.name, definition: s.definition }).catch(() => {});
      }
    }
    // Roles last (a default given back to a built-in takes it off any other view again).
    for (const s of saved.views || []) {
      const v = (await viewsOf(api)).find(x => x.id === s.id);
      if (v && JSON.stringify(v.roles) !== JSON.stringify(s.roles)) await api("setBoardViewRoles", { viewId: s.id, roles: s.roles }).catch(() => {});
    }
    if (saved.locale) await api("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } }).catch(() => {});
    const board = (b) => ({ viewId: b && b.viewId != null ? b.viewId : null });
    await callApi(ctx, "savePrefs", { prefs: { board: board(saved.ownerBoard) } }, USERS).catch(() => {});
    const staff = await apiContext("staff");
    await callApi(staff, "savePrefs", { prefs: { board: board(saved.staffBoard) } }, USERS).catch(() => {});
    await staff.dispose();
    // Everything is as it was.
    const after = (await viewsOf(api)).map(v => ({ id: v.id, key: v.key, name: v.name, builtIn: v.builtIn, definition: v.definition, roles: v.roles }));
    expect(after, "every board view and its roles are back as they were").toEqual(saved.views);
  } finally { await ctx.dispose(); }
});

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await page.setViewportSize({ width: 1800, height: 1100 });
});
async function asRole(as, role) {
  const p = await as(role);
  await p.clock.setFixedTime(NOW);
  await p.setViewportSize({ width: 1800, height: 1100 });
  return p;
}

test("a new view through ⚙ Views: the checks, the warnings, two columns, Rows by Shop, the shops, the counts, Add view", async ({ page, api }) => {
  await openBoard(page);
  const sent = recordActions(page);
  await openViews(page);
  // The list: the built-ins, tagged, and whose default each is.
  await expect(item(page, "All steps")).toContainText("built-in");
  await expect(item(page, "Back office")).toContainText("Opens first for Back office");
  await expect(item(page, "Production")).toContainText("Opens first for Production");

  // + New: a draft named "New view" (selected, to type over) with one column and no step.
  await btn(page, "new").click();
  const name = win(page).locator('input[data-bv="name"]');
  await expect(name).toHaveValue("New view");
  await expect(name).toBeFocused();
  await expect(win(page).locator(".bv-list .bv-item.on")).toHaveText("New view");
  await expect(btn(page, "save")).toHaveText("Add view");
  await expect(btn(page, "undo")).toBeHidden();
  await expect(btn(page, "delete")).toHaveCount(0);
  await expect(btn(page, "reset")).toHaveCount(0);
  await expect(preview(page).locator(".bv-err")).toHaveText("“Column” has no steps ticked.");
  // Roles before the new view is saved says to save it first, without asking or losing the draft.
  await win(page).getByRole("tab", { name: "Roles" }).click();
  await expect(page.locator(".confirm-modal")).toHaveCount(0);
  await expect(win(page)).toContainText("Save the view first, then choose which roles have it.");
  await win(page).getByRole("tab", { name: "View" }).click();
  await expect(win(page).getByRole("tab", { name: "View" })).toHaveAttribute("aria-selected", "true");
  await expect(name).toHaveValue("New view");

  // A Save the window's own checks stop: a toast, and nothing sent.
  const before = sent.length;
  await btn(page, "save").click();
  await expect(toast(page)).toContainText("“Column” has no steps ticked.");
  await name.fill("");
  await expect(preview(page).locator(".bv-err")).toHaveText("Give the view a name.");
  await btn(page, "save").click();
  await expect(toast(page)).toContainText("Give the view a name.");
  expect(sent.slice(before).filter(a => a === "saveBoardView")).toEqual([]);

  await name.fill(S.name);
  await win(page).locator('input[data-bv="description"]').fill("Desk work by shop");
  await label(page, 0).fill("To be paid");
  await step(page, 0, "unpaid").check();
  await expect(preview(page).locator(".bv-err")).toHaveCount(0);
  // Steps on no column: a warning only.
  await expect(preview(page)).toContainText("aren't on any column");
  await expect(preview(page)).toContainText("those orders won't show on this view.");
  // A limit out of range stops a Save; cleared, it doesn't.
  await limit(page, 0).fill("0");
  await expect(preview(page).locator(".bv-err")).toHaveText("“To be paid”: the limit is a whole number from 1 to 999.");
  await limit(page, 0).fill("");
  await expect(preview(page).locator(".bv-err")).toHaveCount(0);

  // Rows by shop, and the view starts on this spec's two shops: the counts are of those shops' loaded orders.
  await win(page).locator('select[data-bv="lanes"]').selectOption("shop");
  await win(page).locator(`input[data-bv="filter"][data-list="orgIds"][value="${S.shopA.orgId}"]`).check();
  await win(page).locator(`input[data-bv="filter"][data-list="orgIds"][value="${S.shopB.orgId}"]`).check();
  await expect(win(page).locator('[data-bv-count="column"]')).toHaveText("3 orders now");
  // Only shop A's paid order: the other shops' open orders (shop C's, every other spec's) are left out by the view's
  // shops, not missing from its columns (they were counted as missing before the fix).
  await expect(preview(page).locator(".bv-warn", { hasText: "on this view right now" })).toHaveText("1 open order isn't on this view right now.");

  // A second column: + Add column puts the cursor on its name.
  await btn(page, "add").click();
  await expect(label(page, 1)).toHaveValue("New column");
  await expect(label(page, 1)).toBeFocused();
  await label(page, 1).fill("Paid, to make");
  await step(page, 1, "digitizing").check();
  await step(page, 1, "blanksToOrder").check();
  await expect(win(page).locator('[data-bv-count="column-2"]')).toHaveText("1 order now");
  await expect(preview(page).locator(".bv-ok")).toHaveText("Every open order is on this view.");
  // A step an earlier column already takes never reaches a later one: a warning, gone once unticked.
  await step(page, 1, "unpaid").check();
  await expect(preview(page)).toContainText("“Paid, to make” gets no Unpaid orders: “To be paid” comes first.");
  await step(page, 1, "unpaid").uncheck();
  await expect(preview(page)).not.toContainText("gets no Unpaid orders");

  // ▼ and ▲ swap the columns (the first has no ▲, the last no ▼).
  await expect(btn(page, "up").first()).toBeDisabled();
  await btn(page, "down").first().click();
  await expect(label(page, 0)).toHaveValue("Paid, to make");
  await expect(label(page, 1)).toHaveValue("To be paid");
  await expect(btn(page, "down").last()).toBeDisabled();
  await btn(page, "up").last().click();
  await expect(label(page, 0)).toHaveValue("To be paid");
  await expect(label(page, 1)).toHaveValue("Paid, to make");

  await btn(page, "save").click();
  await expect(toast(page)).toContainText("View added.");
  // Saved: the window is on it, with Save view, Undo changes and Delete (Full), no Reset (not a built-in).
  await expect(item(page, S.name)).toHaveAttribute("aria-selected", "true");
  await expect(btn(page, "save")).toHaveText("Save view");
  await expect(btn(page, "undo")).toBeVisible();
  await expect(btn(page, "delete")).toBeVisible();
  await expect(btn(page, "reset")).toHaveCount(0);
  // The board's View list has it too.
  await expect(page.locator("#bdView option", { hasText: S.name })).toHaveCount(1);
  await closeViews(page);

  // The server keeps what was sent; the owner (Admin) can give it out, so it isn't given to the owner's role.
  const v = await viewByName(api, S.name);
  expect(v).toBeTruthy();
  expect(v.builtIn).toBe(false);
  expect(v.roles).toEqual([]);
  expect(v.definition.description).toBe("Desk work by shop");
  expect(v.definition.lanes).toBe("shop");
  expect(v.definition.filters.orgIds.slice().sort()).toEqual([S.shopA.orgId, S.shopB.orgId].sort());
  expect(v.definition.columns.map(c => [c.key, c.label, c.steps])).toEqual([["to-be-paid", "To be paid", ["unpaid"]], ["paid-to-make", "Paid, to make", ["digitizing", "blanksToOrder"]]]);
  expect(v.definition.columns.every(c => c.wip == null)).toBe(true);
  S.viewId = v.id;
});

test("Roles: the view becomes Back office's default; Users → Roles → Board views… opens on it", async ({ page, api }) => {
  expect(S.viewId, "the view was made").toBeTruthy();
  await openBoard(page);
  await openViews(page);
  await item(page, S.name).click();
  await win(page).getByRole("tab", { name: "Roles" }).click();
  await expect(win(page).getByRole("tab", { name: "Roles" })).toHaveAttribute("aria-selected", "true");
  const row = win(page).locator("table.bv-roles tbody tr", { has: page.locator("th", { hasText: /^Back office$/ }) });
  await expect(row).toContainText("now: Back office");
  await expect(win(page).getByLabel("Back office has this view")).not.toBeChecked();
  // Ticking "Opens first" gives the role the view too.
  await win(page).getByLabel("Back office opens on this view").check();
  await expect(win(page).getByLabel("Back office has this view")).toBeChecked();
  await expect(row).not.toContainText("now:");
  await btn(page, "saveRoles").click();
  await expect(toast(page)).toContainText("Roles saved.");
  await expect(item(page, S.name)).toContainText("Opens first for Back office");
  await expect(item(page, "Back office")).not.toContainText("Opens first");
  await closeViews(page);

  // The server: Back office has the view as its default, and its built-in view is no longer its default.
  expect((await viewByName(api, S.name)).roles).toEqual([{ roleKey: "staff", isDefault: true }]);
  expect((await viewByKey(api, "back-office")).roles).toEqual([{ roleKey: "staff", isDefault: false }]);
  const staff = await apiContext("staff");
  try {
    const d = await callApi(staff, "listBoardViews");
    expect(d.defaultViewId).toBe(S.viewId);
    const mine = d.views.find(v => v.id === S.viewId);
    expect(mine.isDefault).toBe(true);
    // Back office reads the views it has, without who else has them, and no list of roles to give them to.
    expect("roles" in mine).toBe(false);
    expect("roles" in d).toBe(false);
  } finally { await staff.dispose(); }

  // Users → Roles and permissions → Back office → Board views…: the window on Back office's default, at Roles.
  await page.goto(ADMIN + "/#users");
  await expect(page.locator("#usersTable")).toBeVisible();
  await page.getByRole("tab", { name: "Roles and permissions" }).click();
  await page.locator(".role-chip", { hasText: /^Back office/ }).click();
  await page.getByRole("button", { name: "Board views…" }).click();
  await expect(win(page)).toBeVisible();
  await expect(win(page).getByRole("tab", { name: "Roles" })).toHaveAttribute("aria-selected", "true");
  await expect(item(page, S.name)).toHaveAttribute("aria-selected", "true");
  await expect(win(page).locator("tr.bv-hl th")).toHaveText("Back office");
  await expect(win(page).getByLabel("Back office opens on this view")).toBeChecked();
  await closeViews(page);
});

test("Back office opens the board on its new default: two columns, a lane per shop, no ⚙ Views; the server refuses its changes", async ({ as }) => {
  expect(S.viewId, "the view was made").toBeTruthy();
  const page = await asRole(as, "staff");
  await openBoard(page);
  await expect(page.locator("#bdView option:checked")).toHaveText(S.name);
  // Its own default: the plain address, no view in it.
  expect(new URL(page.url()).hash).toBe("#orders/board");
  await expect(page.locator("#bdBoard .bd-heads [data-board-col-head]")).toHaveCount(2);
  await expect(head(page, "to-be-paid").locator(".bd-col-label")).toHaveText("To be paid");
  await expect(head(page, "paid-to-make").locator(".bd-col-label")).toHaveText("Paid, to make");
  // A lane per shop, each with its own cards only.
  const laneA = page.locator(`#bdBoard section.bd-lane[data-lane-key="s:${S.shopA.orgId}"]`);
  const laneB = page.locator(`#bdBoard section.bd-lane[data-lane-key="s:${S.shopB.orgId}"]`);
  await expect(laneA.locator(".bd-lane-head")).toContainText(S.shopA.name);
  await expect(laneA.locator(".bd-lane-head .bd-count")).toHaveText("3");
  await expect(laneB.locator(".bd-lane-head")).toContainText(S.shopB.name);
  await expect(laneB.locator(".bd-lane-head .bd-count")).toHaveText("1");
  const cardsIn = (lane, col) => lane.locator(`[data-board-col="${col}"] [data-board-card]`);
  await expect(cardsIn(laneA, "to-be-paid")).toHaveCount(2);
  await expect(cardsIn(laneA, "to-be-paid").locator(`xpath=self::*[@data-order="${S.a1}" or @data-order="${S.a2}"]`)).toHaveCount(2);
  await expect(cardsIn(laneA, "paid-to-make")).toHaveCount(1);
  await expect(cardsIn(laneA, "paid-to-make").first()).toHaveAttribute("data-order", S.a3);
  await expect(cardsIn(laneB, "to-be-paid")).toHaveCount(1);
  await expect(cardsIn(laneB, "to-be-paid").first()).toHaveAttribute("data-order", S.b1);
  await expect(cardsIn(laneB, "paid-to-make")).toHaveCount(0);
  // Read only on board views: no ⚙ Views.
  await expect(page.locator("#bdRefresh")).toBeVisible();
  await expect(page.locator("#bdViews")).toHaveCount(0);

  // The server refuses each change to Back office, and nothing changes.
  const staff = await apiContext("staff");
  try {
    const v = await viewByName((a, b) => callApi(staff, a, b), S.name);
    refused(await tryApi(staff, "saveBoardView", { viewId: S.viewId, name: "Taken over", definition: v.definition }), "saveBoardView");
    refused(await tryApi(staff, "saveBoardView", { name: "A new one", definition: v.definition }), "saveBoardView (new)");
    refused(await tryApi(staff, "setBoardViewRoles", { viewId: S.viewId, roles: [] }), "setBoardViewRoles");
    refused(await tryApi(staff, "deleteBoardView", { viewId: S.viewId }), "deleteBoardView");
    refused(await tryApi(staff, "resetBoardView", { viewId: "back-office" }), "resetBoardView");
  } finally { await staff.dispose(); }
});

test("WIP limits: over the limit the column's head turns amber, for the owner and Back office; Undo changes and Discard changes? keep the saved view", async ({ page, api, as }) => {
  expect(S.viewId, "the view was made").toBeTruthy();
  await openAdmin(page, "orders/board/" + S.viewId);
  await expect(page.locator("#bdView option:checked")).toHaveText(S.name);
  await page.locator('#bdFilters select[data-bd-filter="orgId"]').selectOption(S.shopA.orgId);
  await expect(head(page, "to-be-paid").locator(".bd-count")).toHaveText("2");
  await expect(head(page, "to-be-paid")).not.toHaveClass(/bd-over/);

  await openViews(page);
  // The window opens on the board's view.
  await expect(item(page, S.name)).toHaveAttribute("aria-selected", "true");
  await limit(page, 0).fill("1");
  await limit(page, 1).fill("5");
  await btn(page, "save").click();
  await expect(toast(page)).toContainText("View saved.");
  await closeViews(page);
  // Shop A has 2 not paid: over the limit of 1 (amber, a warning only); 1 of 5 is fine.
  const over = head(page, "to-be-paid");
  await expect(over.locator(".bd-count")).toHaveText("2 / 1");
  await expect(over).toHaveClass(/bd-over/);
  await expect(over).toHaveCSS("background-color", "rgb(254, 243, 199)");
  await expect(over).toHaveAttribute("title", "To be paid, 2 orders, over the limit of 1 — a warning only");
  await expect(page.locator(`#bdBoard [data-board-col="to-be-paid"][data-lane="s:${S.shopA.orgId}"]`)).toHaveAttribute("aria-label", /over the limit of 1$/);
  const fine = head(page, "paid-to-make");
  await expect(fine.locator(".bd-count")).toHaveText("1 / 5");
  await expect(fine).not.toHaveClass(/bd-over/);
  await expect(fine).toHaveAttribute("title", "Paid, to make, 1 order, limit 5");
  const v = await viewByName(api, S.name);
  expect(v.definition.columns.map(c => c.wip)).toEqual([1, 5]);

  // Undo changes: the view as saved, nothing sent.
  const sent = recordActions(page);
  await openViews(page);
  const name = win(page).locator('input[data-bv="name"]');
  await name.fill("Not kept");
  await limit(page, 0).fill("9");
  await btn(page, "undo").click();
  await expect(name).toHaveValue(S.name);
  await expect(limit(page, 0)).toHaveValue("1");
  // Discard changes?: picking another view while changed asks first; Keep editing stays, Discard moves on.
  await name.fill("Not kept either");
  await item(page, "All steps").click();
  await confirmIn(page, "This view's changes haven't been saved.", "Keep editing");
  await expect(name).toHaveValue("Not kept either");
  await item(page, "All steps").click();
  await confirmIn(page, "Discard changes?", "Discard");
  await expect(item(page, "All steps")).toHaveAttribute("aria-selected", "true");
  await expect(name).toHaveValue("All steps");
  await closeViews(page);
  expect(sent.filter(a => a === "saveBoardView")).toEqual([]);
  expect((await viewByName(api, S.name)).definition.columns.map(c => c.wip)).toEqual([1, 5]);

  // Back office sees the same amber head on its default view.
  const staff = await asRole(as, "staff");
  await openBoard(staff);
  await expect(staff.locator("#bdView option:checked")).toHaveText(S.name);
  await staff.locator('#bdFilters select[data-bd-filter="orgId"]').selectOption(S.shopA.orgId);
  await expect(head(staff, "to-be-paid").locator(".bd-count")).toHaveText("2 / 1");
  await expect(head(staff, "to-be-paid")).toHaveClass(/bd-over/);
  await expect(head(staff, "paid-to-make")).not.toHaveClass(/bd-over/);
});

test("Back office's built-in view changed, then Reset to default: back as it ships, its roles kept", async ({ page, api }) => {
  const ship = shipped("back-office");
  await openBoard(page);
  await openViews(page);
  await item(page, "Back office").click();
  // A built-in: Reset to default, no Delete.
  await expect(btn(page, "reset")).toBeVisible();
  await expect(btn(page, "delete")).toHaveCount(0);
  const renamed = "Back office desk";
  await win(page).locator('input[data-bv="name"]').fill(renamed);
  await expect(label(page, 0)).toHaveValue("Unpaid");
  await limit(page, 0).fill("1");
  await btn(page, "save").click();
  await expect(toast(page)).toContainText("View saved.");
  await expect(item(page, renamed)).toBeVisible();
  let v = await viewByKey(api, "back-office");
  expect(v.name).toBe(renamed);
  expect(v.definition.columns[0].wip).toBe(1);
  const rolesBefore = v.roles;

  // Reset asks first; Cancel keeps it changed.
  await item(page, renamed).click();
  await btn(page, "reset").click();
  await confirmIn(page, "Put “" + renamed + "” back as it shipped?", "Cancel");
  expect((await viewByKey(api, "back-office")).name).toBe(renamed);
  await btn(page, "reset").click();
  await confirmIn(page, "Which roles have it stays the same.", "Reset");
  await expect(toast(page)).toContainText("Put back as it shipped.");
  await expect(item(page, "Back office")).toHaveAttribute("aria-selected", "true");
  await expect(limit(page, 0)).toHaveValue("");
  await closeViews(page);
  v = await viewByKey(api, "back-office");
  expect(v.name).toBe(ship.name);
  expect(v.definition).toEqual(ship.definition);
  expect(v.roles).toEqual(rolesBefore);

  // The server: a made view can't be reset, a built-in can't be deleted.
  refused(await api("resetBoardView", { viewId: S.viewId }, { allowError: true, withStatus: true }), "resetBoardView of a made view", "Only a built-in view can be reset.", 409);
  refused(await api("deleteBoardView", { viewId: v.id }, { allowError: true, withStatus: true }), "deleteBoardView of a built-in", "A built-in view can't be deleted. Reset it to put it back as it shipped.", 409);
});

test("the made view deleted: gone, and Back office opens on its built-in view again", async ({ page, api, as }) => {
  expect(S.viewId, "the view was made").toBeTruthy();
  await openBoard(page);
  await openViews(page);
  await item(page, S.name).click();
  // Delete asks first; Cancel keeps it.
  await btn(page, "delete").click();
  await confirmIn(page, "Delete the view “" + S.name + "”?", "Cancel");
  await expect(item(page, S.name)).toBeVisible();
  await btn(page, "delete").click();
  await confirmIn(page, "This can't be undone.", "Delete");
  await expect(toast(page)).toContainText("View deleted.");
  await expect(item(page, S.name)).toHaveCount(0);
  await closeViews(page);
  await expect(page.locator("#bdView option", { hasText: S.name })).toHaveCount(0);
  expect(await viewByName(api, S.name)).toBeNull();
  refused(await api("deleteBoardView", { viewId: S.viewId }, { allowError: true, withStatus: true }), "deleting it again", "That view isn't there any more.", 404);

  // Back office: back on the built-in it ships with (still not marked default; put back at the end).
  const staffApi = await apiContext("staff");
  try {
    const d = await callApi(staffApi, "listBoardViews");
    expect(d.defaultViewId).toBe((await viewByKey(api, "back-office")).id);
  } finally { await staffApi.dispose(); }
  const staff = await asRole(as, "staff");
  await openBoard(staff);
  await expect(staff.locator("#bdView option:checked")).toHaveText("Back office");
  await expect(head(staff, "not-paid").locator(".bd-col-label")).toHaveText("Unpaid");
});

test("who has ⚙ Views: not Production or Back office (Read); a Manager (Full) has it with Roles", async ({ as }) => {
  const prod = await asRole(as, "production");
  await openBoard(prod);
  await expect(prod.locator("#bdRefresh")).toBeVisible();
  await expect(prod.locator("#bdViews")).toHaveCount(0);
  const prodApi = await apiContext("production");
  try {
    const v = (await callApi(prodApi, "listBoardViews")).views.find(x => x.key === "production");
    refused(await tryApi(prodApi, "saveBoardView", { viewId: v.id, name: "Production", definition: v.definition }), "Production's saveBoardView");
  } finally { await prodApi.dispose(); }

  const staff = await asRole(as, "staff");
  await openBoard(staff);
  await expect(staff.locator("#bdViews")).toHaveCount(0);

  const mgr = await asRole(as, "manager");
  await openBoard(mgr);
  await expect(mgr.locator("#bdViews")).toBeVisible();
  await openViews(mgr);
  await expect(win(mgr).getByRole("tab", { name: "Roles" })).toBeVisible();
  await closeViews(mgr);
});
