// Phase 10 in a real browser: the Ready for pickup step and its email, a product's minimum order quantity, sales tax in
// a second state at its own typed rate, and taking a code back off on the customer's invoice page.
//
// - Ready for pickup (db.js isPickupOrder_ / stagePrereqError, orders.js setFulfillmentStage, admin.js stage menu): a
//   pickup order, once QA'd and packed, offers "Ready for pickup" (and not "shipped"); marking it asks first, says so,
//   shows its Ready for pickup date in the row's Key dates and sends the customer's email; "Send the pickup email again" asks
//   and sends it again; "Picked up" completes it. An order the shop delivers has no such step and the server refuses it;
//   the bulk bar's "→ Ready for pickup" skips it. Read only is refused; Production may mark it but not resend.
//   This install has no email provider: every email the app sends is logged by the server as "No email provider is set
//   up — not sent: <subject>" (email.js send_), in the local server's log (e2e/lib/install.mjs LOG_FILE) — that log is
//   the email capture checked here. With Communications → Emails to customers → "Send the “Ready for pickup” email" off,
//   marking an order ready sends none, and the resend still sends one.
// - Minimum order (products.minQty): the product form's box (its refusal, the note for a quantity break below it, the
//   note for one that can't be reached online), the server's refusals, the shop's card note, the cart holding Place order
//   at 8 pieces across two sizes and the server refusing an order of 8 sent anyway, then 12 across sizes placed; Local
//   sale only warns.
// - Sales tax in several states (salesTax.states): Global settings → Sales tax → "Other states you collect in" through
//   the page (each refusal, Remove, saved and shown again); the cart's tax for a ZIP in that state (its rate), in a state
//   not collected in (none) and for pickup (the home rate); the orders as the server taxed them; Reports → Sales tax with
//   both states' returns and the detail rows.
// - The invoice page's Remove by a code (invoice.js removeCode): "Free shipping (code …)", Remove, "Code removed.", the
//   balance back up, and the server's refusals (a code not on the order; a paid order).
//
// The business time zone is fixed to America/Chicago and every report date is fixed (orders are moved to February
// 2025, at noon in Chicago). The sales tax (rate, mode, home state, other states), the email switches and the time zone
// are install-wide, so this spec is in ALONE (playwright.config.mjs) and puts each back in afterAll. Rates and states
// only this file uses: home IN at 6.75%, OH at 5.25%, MI not collected.
import fs from "node:fs";
import crypto from "node:crypto";
import { test, expect, openAdmin, toast, uniq, shopUrl, waitIdle, apiContext, callApi, orderAction, openOrderMenu, orderMenu, orderMenuItem, keyDate, bulkAction } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";
import { LOG_FILE, DEV_VARS } from "../lib/install.mjs";
import { signQuote, canonicalItems } from "../../functions/_lib/quoteToken.js";

test.describe.configure({ mode: "serial" });

const ZONE = "America/Chicago";
const TAG = crypto.randomBytes(3).toString("hex").toUpperCase();
const HOME = "IN", HOME_RATE = 6.75, OTHER = "OH", OTHER_RATE = 5.25, NOT_COLLECTED = "MI";
const OH_ZIP = "43215", MI_ZIP = "48201";
const D = {};          // what the tests share
const saved = {};      // install-wide settings, put back in afterAll

// ---- helpers -----------------------------------------------------------------------------------------------------
const actionOf = (req) => { try { return JSON.parse(req.postData() || "{}").action; } catch (e) { return ""; } };
const answerOf = (page, action) => page.waitForResponse(r => r.url().endsWith("/api/orders") && actionOf(r.request()) === action);
async function withOwner(fn) {
  const ctx = await apiContext("owner");
  try { return await fn((action, body, opts) => callApi(ctx, action, body, opts)); } finally { await ctx.dispose(); }
}
async function asApi(role, fn) {
  const ctx = await apiContext(role);
  try { return await fn((action, body = {}) => callApi(ctx, action, body, { allowError: true, withStatus: true })); }
  finally { await ctx.dispose(); }
}
const orderOf = async (api, orgId, orderId) => (await api("getOrders", { org: orgId })).orders.find(o => o.orderId === orderId);

// The email capture: how many times the server logged an email with this subject as not sent (no provider here).
const PICKUP_SUBJECT = (orderId) => "Your order is ready for pickup — " + orderId;
const emailsLogged = (subject) => {
  let text = "";
  try { text = fs.readFileSync(LOG_FILE, "utf8"); } catch (e) { return 0; }
  return text.split("\n").filter(l => l.includes("No email provider is set up — not sent:") && l.includes(subject)).length;
};

// The Orders page (a fresh load) and an order's row, its stage list and cells.
const ordersPage = async (page, orgId) => {
  await openAdmin(page, "orders/" + orgId);
  await expect(page.getByRole("combobox", { name: "Shop" })).toHaveValue(orgId);
};
const orderRow = (page, orderId) => page.locator(`tr[data-order="${orderId}"]`).first();
const actionCell = (page, orderId) => orderRow(page, orderId).locator("td[data-action-td]");
// The order's action `name` is on offer: an item of its ⋯ menu (which also holds the primary button's action).
const expectAction = async (page, scope, name) => {
  const m = await openOrderMenu(page, scope);
  await expect(m.getByRole("menuitem", { name, exact: typeof name === "string" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(orderMenu(page)).toHaveCount(0);
};
// …and not on offer: not the primary button, and no such item on the ⋯ menu.
const expectNoAction = async (page, scope, name) => {
  await expect(scope.locator(".oa-primary", { hasText: name })).toHaveCount(0);
  const m = await openOrderMenu(page, scope);
  await expect(m.getByRole("menuitem", { name, exact: typeof name === "string" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(orderMenu(page)).toHaveCount(0);
};
// The fulfillment steps, as items of the order's ⋯ menu ("Mark ready for pickup", "Mark picked up", "Mark shipped", …).
const STEP = /^(Mark (blank|digitizing|design|manufactured|QA|ready|shipped|delivered|picked)|Use blanks|Pulled from stock)/;
// The steps the order's ⋯ menu offers, in order (opened, read and closed again).
const stageOptions = async (page, orderId) => {
  const m = await openOrderMenu(page, actionCell(page, orderId));
  const names = (await m.getByRole("menuitem", { name: STEP }).allTextContents()).map(s => s.trim());
  await page.keyboard.press("Escape");
  await expect(orderMenu(page)).toHaveCount(0);
  return names;
};
const stageCell = (page, orderId, field) => orderRow(page, orderId).locator(`[data-stage-td="${field}"]`);
const confirmOk = async (page) => {
  const ok = page.locator(".confirm-modal #cmOk");
  await expect(ok).toBeVisible();
  await ok.click();
  await expect(page.locator(".confirm-modal")).toHaveCount(0);
};

// A paid order made, then QA'd and packed (the steps are orders.spec's subject), as the Orders page's stage list sends them.
const packed = async (api, orgId, orderId) => {
  await api("markPaidManual", { org: orgId, orderId, requestId: "e2e" + crypto.randomBytes(8).toString("hex") });
  await api("setFulfillmentStage", { org: orgId, orderId, stage: "digitizingComplete" });
  await api("setFulfillmentStage", { org: orgId, orderId, stage: "designApproved" }, { allowError: true });
  for (const stage of ["manufactured", "qaPacked"]) await api("setFulfillmentStage", { org: orgId, orderId, stage });
};

// Global settings: open, and Save (the answer).
async function openSettings(page) {
  await openAdmin(page, "settings");
  await expect(page.locator("#gTaxRate")).toBeVisible();
}
async function saveGlobal(page) {
  const ans = answerOf(page, "saveGlobalSettingsAll");
  await page.getByRole("button", { name: "Save global settings" }).click();
  const r = await ans;
  await waitIdle(page);
  return r;
}

// Communications → Emails to customers: open, and Save (the customer ticks' answer).
async function openComms(page) {
  await openAdmin(page, "comms");
  await expect(page.locator("#commsPdf")).toBeVisible();
}
async function saveComms(page) {
  const ans = answerOf(page, "updateEmailSettings");
  await page.locator("#commsSaveBtn").click();
  const r = await ans;
  await waitIdle(page);
  return r;
}

// ---- settings: put back at the end ---------------------------------------------------------------------------------
test.afterAll(async () => {
  await withOwner(async (api) => {
    const soft = (action, body) => api(action, body, { allowError: true });
    // This file's taxed orders out of February 2025 again, so a later run's report there has only its own.
    for (const id of [D.taxPickup, D.taxOh, D.taxMi].filter(Boolean)) await soft("setOrderDates", { orderId: id, dates: { placedAt: new Date().toISOString() } });
    if (saved.tax) await soft("updateSalesTaxSettings", { ratePercent: saved.tax.ratePercent, jurisdiction: saved.tax.jurisdiction || "",
      taxMode: saved.tax.taxMode, states: (saved.tax.states || []).map(s => ({ state: s.state, ratePercent: s.ratePercent })) });
    if (saved.email) await soft("updateEmailSettings", { emailSettings: { attachPdf: saved.email.attachPdf, readyForPickup: saved.email.readyForPickup, shipped: saved.email.shipped } });
    if (saved.locale) await soft("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } });
  });
});

test("The settings: Chicago business time, the email switches on, no sales tax yet", async ({ api }) => {
  saved.locale = (await api("getLocaleSettings")).locale;
  saved.tax = (await api("getSalesTaxSettings")).salesTax;
  saved.email = (await api("getEmailSettings")).emailSettings;
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: "US" } });
  // Both new switches exist and start on.
  expect(saved.email).toMatchObject({ readyForPickup: true, shipped: true });
  expect(Array.isArray(saved.tax.states)).toBe(true);
  // A clean start for this file's rates: no home state, no other states.
  await api("updateSalesTaxSettings", { ratePercent: 0, jurisdiction: "", taxMode: "inclusive", states: [] });
});

// ==== Ready for pickup ===============================================================================================
test("Ready for pickup: a packed pickup order is marked ready, the email goes out (and again), and Picked up completes it", async ({ page, api, as }) => {
  test.setTimeout(150_000);
  D.pick = await makeShop(api, { prefix: "pick", name: "Example Club " + TAG, products: [
    { name: "Club Tee " + TAG, price: 20, extra: { noBlankNeeded: true, noDesignNeeded: true } }] });
  const customer = await as(null);
  const p = await placeOrder(customer, D.pick, { delivery: "Local pickup", customer: "Pat Example", email: "pat@example.com" });
  const d = await placeOrder(customer, D.pick, { delivery: "Local delivery", customer: "Sam Example", email: "sam@example.com" });
  await packed(api, D.pick.orgId, p.orderId);
  await packed(api, D.pick.orgId, d.orderId);
  D.pickOrder = p.orderId;

  // The server: the pickup order is one, the delivered one isn't — and its Ready for pickup is refused.
  expect(await orderOf(api, D.pick.orgId, p.orderId)).toMatchObject({ pickup: true, readyForPickupAt: "" });
  expect((await orderOf(api, D.pick.orgId, d.orderId)).pickup).toBe(false);
  const refused = await api("setFulfillmentStage", { org: D.pick.orgId, orderId: d.orderId, stage: "readyForPickup" }, { allowError: true, withStatus: true });
  expect(refused).toEqual({ status: 409, data: { status: "error",
    message: "Can't mark readyForPickup: it isn't a pickup order — it ships or goes out by the shop's own delivery." } });
  // …and Ready for pickup isn't a date the Dates window may set the first time.
  const dates = await api("setOrderDates", { orderId: p.orderId, dates: { readyForPickupAt: new Date().toISOString() } }, { allowError: true, withStatus: true });
  expect(dates.status).toBe(400);
  expect(dates.data.message).toBe("Ready for pickup is set by marking the order ready (stage menu), not here.");
  // Read only can't mark it.
  await asApi("viewer", async (v) => {
    const r = await v("setFulfillmentStage", { org: D.pick.orgId, orderId: p.orderId, stage: "readyForPickup" });
    expect(r.status).toBe(403);
  });

  await ordersPage(page, D.pick.orgId);
  // The pickup order's steps: Ready for pickup and Picked up, never shipped. The delivered order's: shipped and delivered.
  expect(await stageOptions(page, p.orderId)).toEqual(["Mark ready for pickup", "Mark picked up"]);
  expect(await stageOptions(page, d.orderId)).toEqual(["Mark shipped", "Mark delivered"]);
  await expectNoAction(page, actionCell(page, p.orderId), "Send the pickup email again");

  // Mark it ready: the question says the customer gets the email.
  const before = emailsLogged(PICKUP_SUBJECT(p.orderId));
  expect(before).toBe(0);
  await orderAction(page, actionCell(page, p.orderId), "Mark ready for pickup");
  await expect(page.locator(".confirm-modal")).toHaveAttribute("data-message", `Mark order ${p.orderId} as ready for pickup? The customer gets the “ready for pickup” email (unless it's switched off on Communications).`);
  const sent = answerOf(page, "setFulfillmentStage");
  await confirmOk(page);
  const req = (await sent).request();
  expect(JSON.parse(req.postData())).toMatchObject({ action: "setFulfillmentStage", org: D.pick.orgId, orderId: p.orderId, stage: "readyForPickup" });
  await expect(toast(page)).toContainText("Marked ready for pickup.");
  await expect(keyDate(orderRow(page, p.orderId), "Ready for pickup")).toContainText(/\d{1,2}\/\d{1,2}\/\d{4}/);   // its Key dates: Ready for pickup, not picked up yet
  await expect(stageCell(page, p.orderId, "deliveredAt")).toHaveCount(0);
  // The email went out once (logged as not sent: this install has no provider), to the customer.
  await expect.poll(() => emailsLogged(PICKUP_SUBJECT(p.orderId)), { timeout: 15_000 }).toBe(1);
  // The steps now: Picked up only; and the resend on the ⋯ menu.
  expect(await stageOptions(page, p.orderId)).toEqual(["Mark picked up"]);
  const resend = await orderMenuItem(page, actionCell(page, p.orderId), "Send the pickup email again");
  await expect(resend).toBeVisible();
  await expect(resend).toHaveAttribute("title", "Not sent yet");   // no provider: readyEmailAt is never stamped
  await page.keyboard.press("Escape");
  const o = await orderOf(api, D.pick.orgId, p.orderId);
  expect(o.readyForPickupAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(o.readyEmailAt || null).toBeNull();
  // Marking it again is refused as already done (409, the Orders board's rule) and sends nothing more.
  const twice = await api("setFulfillmentStage", { org: D.pick.orgId, orderId: p.orderId, stage: "readyForPickup" }, { allowError: true, withStatus: true });
  expect(twice.status).toBe(409);
  expect(twice.data.code).toBe("already_done");
  await page.waitForTimeout(2000);
  expect(emailsLogged(PICKUP_SUBJECT(p.orderId))).toBe(1);

  // Send the pickup email again: it asks, the server tries (and says it couldn't, with no provider), and logs it.
  await orderAction(page, actionCell(page, p.orderId), "Send the pickup email again");
  await expect(page.locator(".confirm-modal")).toHaveAttribute("data-message", `Send the “ready for pickup” email for ${p.orderId} to the customer again?`);
  const again = answerOf(page, "resendEmail");
  await confirmOk(page);
  const ar = await again;
  expect(JSON.parse(ar.request().postData())).toMatchObject({ action: "resendEmail", which: "readyForPickup", org: D.pick.orgId, orderId: p.orderId });
  expect(ar.status()).toBe(502);
  await expect(toast(page)).toContainText("Couldn't send the pickup email: Email isn't set up, so nothing was sent.");
  expect(emailsLogged(PICKUP_SUBJECT(p.orderId))).toBe(2);
  // The resend is refused for an order not marked ready, and for Production (no invoices right).
  const notReady = await api("resendEmail", { which: "readyForPickup", org: D.pick.orgId, orderId: d.orderId }, { allowError: true, withStatus: true });
  expect(notReady).toEqual({ status: 409, data: { status: "error", message: "Mark the order Ready for pickup first." } });
  await asApi("production", async (pr) => {
    expect((await pr("resendEmail", { which: "readyForPickup", org: D.pick.orgId, orderId: p.orderId })).status).toBe(403);
  });

  // Picked up: asked as such; then the page offers to complete it (paid in full).
  await orderAction(page, actionCell(page, p.orderId), "Mark picked up");
  await expect(page.locator(".confirm-modal")).toHaveAttribute("data-message", `Mark order ${p.orderId} as picked up?`);
  await confirmOk(page);
  await expect(page.locator(".confirm-modal")).toContainText("as completed?");
  await confirmOk(page);
  await expect(orderRow(page, p.orderId)).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Include completed" }).check();
  await expect(keyDate(orderRow(page, p.orderId), "Completed")).toContainText(/✓ \d/);
  await expect(stageCell(page, p.orderId, "deliveredAt")).toContainText(/\d/);
  await expect(keyDate(orderRow(page, p.orderId), "Picked up")).toContainText(/\d/);   // a pickup order's delivered step reads Picked up
  await expectNoAction(page, actionCell(page, p.orderId), "Send the pickup email again");
  const done = await orderOf(api, D.pick.orgId, p.orderId);
  expect(done.deliveredAt).toBeTruthy();
  expect(done.completedAt).toBeTruthy();
  // The audit log: the steps, and no "sent again" (a resend that couldn't send isn't recorded as one).
  const actions = (await api("getAuditLog", { orderId: p.orderId })).entries.map(e => e.action);
  expect(actions.filter(a => a === "order.fulfillment_stage").length).toBeGreaterThanOrEqual(6);
  expect(actions).not.toContain("order.pickup_email_resent");
});

test("Ready for pickup in bulk: only the pickup orders are marked (and emailed); Production may mark one", async ({ page, api, as }) => {
  const customer = await as(null);
  const p = await placeOrder(customer, D.pick, { delivery: "Local pickup", customer: "Pat Example", email: "pat@example.com" });
  const d = await placeOrder(customer, D.pick, { delivery: "Local delivery", customer: "Sam Example", email: "sam@example.com" });
  const q = await placeOrder(customer, D.pick, { delivery: "Local pickup", customer: "Lee Example", email: "lee@example.com" });
  for (const o of [p, d, q]) await packed(api, D.pick.orgId, o.orderId);

  await ordersPage(page, D.pick.orgId);
  for (const id of [p.orderId, d.orderId]) await page.getByRole("checkbox", { name: "Select order " + id }).check();
  await expect(page.locator("#bulkBarCount")).toHaveText("2 orders selected");
  const bar = page.locator("#bulkBar");
  await bulkAction(page, "Move to step", "Ready for pickup");
  await expect(page.locator(".confirm-modal")).toContainText("Mark 2 orders as");
  const ans = answerOf(page, "bulkSetFulfillmentStage");
  await confirmOk(page);
  const body = await (await ans).json();
  expect(body).toMatchObject({ status: "ok", updated: 1, skipped: 1 });
  expect(body.errors).toEqual([`${d.orderId}: can't mark readyForPickup — it isn't a pickup order — it ships or goes out by the shop's own delivery`]);
  await expect.poll(() => emailsLogged(PICKUP_SUBJECT(p.orderId)), { timeout: 15_000 }).toBe(1);
  expect(emailsLogged(PICKUP_SUBJECT(d.orderId))).toBe(0);
  expect((await orderOf(api, D.pick.orgId, p.orderId)).readyForPickupAt).toBeTruthy();
  expect((await orderOf(api, D.pick.orgId, d.orderId)).readyForPickupAt || null).toBeNull();

  // Production (orders.stepsLate) may mark one ready, from its own page.
  const prod = await as("production");
  await ordersPage(prod, D.pick.orgId);
  await orderAction(prod, actionCell(prod, q.orderId), "Mark ready for pickup");
  await confirmOk(prod);
  await expect(keyDate(orderRow(prod, q.orderId), "Ready for pickup")).toContainText(/\d{1,2}\/\d{1,2}\/\d{4}/);   // its Key dates: Ready for pickup, not picked up yet
  await expect(stageCell(prod, q.orderId, "deliveredAt")).toHaveCount(0);
  await expectNoAction(prod, actionCell(prod, q.orderId), "Send the pickup email again");
  await expect.poll(() => emailsLogged(PICKUP_SUBJECT(q.orderId)), { timeout: 15_000 }).toBe(1);
});

test("The “Ready for pickup” email switched off on Communications: marking ready sends none; the resend still does", async ({ page, api, as }) => {
  const customer = await as(null);
  const p = await placeOrder(customer, D.pick, { delivery: "Local pickup", customer: "Pat Example", email: "pat@example.com" });
  await packed(api, D.pick.orgId, p.orderId);

  await openComms(page);
  const box = page.getByRole("checkbox", { name: "Send the “Ready for pickup” email" });
  await expect(box).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Send the “Your order has shipped” email" })).toBeChecked();
  await box.uncheck();
  const r = await saveComms(page);
  expect(r.status()).toBe(200);
  expect(JSON.parse(r.request().postData()).emailSettings).toMatchObject({ readyForPickup: false, shipped: true });
  expect((await api("getEmailSettings")).emailSettings).toMatchObject({ readyForPickup: false, shipped: true });
  await openComms(page);
  await expect(page.getByRole("checkbox", { name: "Send the “Ready for pickup” email" })).not.toBeChecked();
  // The server refuses a switch that isn't true or false.
  const bad = await api("updateEmailSettings", { emailSettings: { attachPdf: true, readyForPickup: "no" } }, { allowError: true, withStatus: true });
  expect(bad).toEqual({ status: 400, data: { status: "error", message: "The ready for pickup email switch must be on or off." } });
  const bad2 = await api("updateEmailSettings", { emailSettings: { attachPdf: true, shipped: 1 } }, { allowError: true, withStatus: true });
  expect(bad2.data.message).toBe("The shipped email switch must be on or off.");
  // A save that leaves a switch out keeps it.
  await api("updateEmailSettings", { emailSettings: { attachPdf: saved.email.attachPdf } });
  expect((await api("getEmailSettings")).emailSettings).toMatchObject({ readyForPickup: false, shipped: true });
  // Back office can't change them.
  await asApi("staff", async (s) => { expect((await s("updateEmailSettings", { emailSettings: { readyForPickup: true } })).status).toBe(403); });

  await ordersPage(page, D.pick.orgId);
  await orderAction(page, actionCell(page, p.orderId), "Mark ready for pickup");
  await confirmOk(page);
  await expect(keyDate(orderRow(page, p.orderId), "Ready for pickup")).toContainText(/\d{1,2}\/\d{1,2}\/\d{4}/);   // its Key dates: Ready for pickup, not picked up yet
  await expect(stageCell(page, p.orderId, "deliveredAt")).toHaveCount(0);
  // Give the server's after-the-answer work time to run: nothing is logged for it.
  await page.waitForTimeout(3000);
  expect(emailsLogged(PICKUP_SUBJECT(p.orderId))).toBe(0);
  // The resend sends even with the switch off.
  await orderAction(page, actionCell(page, p.orderId), "Send the pickup email again");
  await confirmOk(page);
  await expect(toast(page)).toContainText("Couldn't send the pickup email");
  expect(emailsLogged(PICKUP_SUBJECT(p.orderId))).toBe(1);

  // On again, through the page.
  await openComms(page);
  await page.getByRole("checkbox", { name: "Send the “Ready for pickup” email" }).check();
  expect((await saveComms(page)).status()).toBe(200);
  expect((await api("getEmailSettings")).emailSettings).toMatchObject({ readyForPickup: true, shipped: true });
});

// ==== Minimum order quantity ==========================================================================================
test("Minimum order: the product form's box, its notes and refusals, and the server's", async ({ page, api }) => {
  D.tee = "Club Tee Min " + TAG;
  D.minShop = await makeShop(api, { prefix: "minq", name: "Example School District " + TAG, products: [
    { name: D.tee, price: 0, idPrefix: "tee", extra: { pricingMode: "sized", sizePricing: { S: 20, M: 20, L: 22 }, qtyBreaks: [{ minQty: 6, off: 1 }] } },
    { name: "Club Cap " + TAG, price: 15, idPrefix: "cap", type: "cap" }] });
  const [tee, cap] = D.minShop.products;
  D.teeId = tee.productId;
  expect((await api("listProducts", { org: D.minShop.orgId })).products.find(x => x.productId === tee.productId).minQty).toBeNull();

  await openAdmin(page, "catalog/orgs/" + D.minShop.orgId + "/products/" + tee.productId + "/edit");
  const box = page.getByLabel("Minimum order (pieces)");
  await expect(box).toHaveValue("");
  const note = page.locator("#prodFormMinQtyNote");
  await expect(note).toBeHidden();
  // Not a whole number from 2: refused before anything is sent.
  let saves = 0;
  page.on("request", r => { if (r.url().endsWith("/api/orders") && actionOf(r) === "updateProduct") saves++; });
  await box.fill("1");
  await page.getByRole("button", { name: "Save changes" }).first().click();
  await expect(page.locator("#prodFormError")).toHaveText("The minimum order is a whole number of pieces from 2 to 1,000 — leave it empty for none.");
  await expect(box).toBeFocused();
  expect(saves).toBe(0);
  // 12, above the break at 6: the note says the break only matters for staff orders.
  await box.fill("12");
  await expect(note).toHaveText("The quantity break from 6 pieces is below the minimum of 12. That's allowed, but online orders always start at 12, so it only matters for staff orders.");
  // Above 50 × 3 sizes: can't be reached online.
  await box.fill("151");
  await expect(note).toContainText("Customers can order at most 50 of each size and color online — 3 choices, 150 pieces at most — so this minimum can't be reached.");
  await box.fill("12");
  const saved1 = answerOf(page, "updateProduct");
  await page.getByRole("button", { name: "Save changes" }).first().click();
  const sr = await saved1;
  expect(sr.status()).toBe(200);
  expect(JSON.parse(sr.request().postData()).minQty).toBe(12);
  expect((await api("listProducts", { org: D.minShop.orgId })).products.find(x => x.productId === tee.productId).minQty).toBe(12);
  // Shown again.
  await openAdmin(page, "catalog/orgs/" + D.minShop.orgId + "/products/" + tee.productId + "/edit");
  await expect(page.getByLabel("Minimum order (pieces)")).toHaveValue("12");

  // The one-size cap: 60 can't be reached with one size.
  await openAdmin(page, "catalog/orgs/" + D.minShop.orgId + "/products/" + cap.productId + "/edit");
  await page.getByLabel("Minimum order (pieces)").fill("60");
  await expect(page.locator("#prodFormMinQtyNote")).toHaveText("Customers can order at most 50 of one size online, so this minimum can't be reached with one size.");

  // The server's own refusals, and who may set it.
  const capNow = (await api("listProducts", { org: D.minShop.orgId })).products.find(x => x.productId === cap.productId);
  const upd = (call, minQty) => call("updateProduct", { ...capNow, org: D.minShop.orgId, productId: cap.productId, minQty }, { allowError: true, withStatus: true });
  const tooMany = await upd(api, 1001);
  expect(tooMany.status).toBe(400);
  expect(tooMany.data.message).toBe("The minimum order is a whole number of pieces from 2 to 1,000 — leave it empty for none.");
  const half = await upd(api, 2.5);
  expect(half.status).toBe(400);
  expect(half.data.message).toBe(tooMany.data.message);
  await asApi("production", async (pr) => { expect((await upd(pr, 5)).status).toBe(403); });
  expect((await api("listProducts", { org: D.minShop.orgId })).products.find(x => x.productId === cap.productId).minQty).toBeNull();
  await api("publish", { org: D.minShop.orgId });
});

test("Minimum order: the cart holds 8 pieces across sizes (and the server refuses them), and 12 across sizes is placed", async ({ page, api, as }) => {
  test.setTimeout(120_000);
  const shopper = await as(null);
  await shopper.goto(shopUrl(D.minShop.subdomain) + "/");
  const card = (name) => shopper.locator("main").getByRole("heading", { level: 3, name, exact: true }).locator("xpath=ancestor::*[.//button[contains(@class,'add-btn')]][1]");
  await expect(card(D.tee).locator(".min-qty-note")).toHaveText("Minimum order: 12 pieces (any sizes)");
  await expect(card("Club Cap " + TAG).locator(".min-qty-note")).toHaveCount(0);
  const add = async (size, qty) => {
    await shopper.getByLabel("Size for " + D.tee).selectOption(size);
    await card(D.tee).getByRole("spinbutton", { name: "Quantity for " + D.tee }).fill(String(qty));
    await card(D.tee).getByRole("button", { name: "Add to cart" }).click();
  };
  const line = (size) => shopper.locator(".cart-line").filter({ hasText: D.tee + " · size " + size });
  const hold = shopper.locator("#minQtyHold"), place = shopper.getByRole("button", { name: "Place order" });

  await add("S", 5);
  await expect(line("S").locator(".min-qty-short")).toHaveText("Add 7 more to reach the minimum of 12");
  await add("M", 3);
  // Eight across two sizes: the hint on the last line only, and Place order held.
  await expect(shopper.locator(".min-qty-short")).toHaveCount(1);
  await expect(line("M").locator(".min-qty-short")).toHaveText("Add 4 more to reach the minimum of 12");
  await expect(hold).toHaveText(`${D.tee} has a minimum of 12 pieces — add 4 more to place your order.`);
  await expect(place).toBeDisabled();
  await expect(place).toHaveAttribute("aria-describedby", "minQtyHold");
  await shopper.getByLabel("Your name").fill("Pat Example");
  await shopper.getByLabel("Email address").fill("pat@example.com");
  await shopper.getByLabel("Payment method").selectOption({ label: "Check" });

  // Four more M (the + button): twelve, across two sizes — the hold goes.
  for (let i = 0; i < 4; i++) await line("M").getByRole("button", { name: "One more " + D.tee }).click();
  await expect(line("M").locator("[aria-label='Quantity']")).toHaveText("7");
  await expect(shopper.locator(".min-qty-short")).toHaveCount(0);
  await expect(hold).toHaveCount(0);
  await expect(place).toBeEnabled();

  // The server refuses eight anyway: the same order, sent with the M line at 3.
  let rewrote = false;
  await shopper.route("**/api/orders", async (route) => {
    const b = JSON.parse(route.request().postData() || "{}");
    if (!rewrote && Array.isArray(b.items) && b.items.some(i => i.size === "M" && i.qty === 7)) {
      rewrote = true;
      b.items = b.items.map(i => i.size === "M" ? { ...i, qty: 3 } : i);
      return route.continue({ postData: JSON.stringify(b) });
    }
    return route.continue();
  });
  const refusedAns = shopper.waitForResponse(r => r.url().endsWith("/api/orders") && r.request().method() === "POST" && /"qty":3/.test(r.request().postData() || ""));
  await place.click();
  const refused = await refusedAns;
  expect(refused.status()).toBe(400);
  expect(await refused.json()).toEqual({ status: "error", code: "belowMinQty", message: `${D.tee} has a minimum of 12 pieces; this order has 8.` });
  await expect(shopper.locator("#checkoutMsg")).toContainText(`${D.tee} has a minimum of 12 pieces; this order has 8.`);
  await shopper.unroute("**/api/orders");

  // Twelve: placed.
  await place.click();
  await expect(shopper.getByRole("heading", { level: 2, name: /^Order received/ })).toBeVisible();
  const m = /^\s*(\S+)\s*·\s*\$([\d,.]+)/.exec(await shopper.locator(".confirmation .order-number").textContent());
  const o = await orderOf(api, D.minShop.orgId, m[1]);
  expect(o.items.map(i => [i.size, i.qty]).sort()).toEqual([["M", 7], ["S", 5]]);
});

test("Minimum order: Local sale only warns below it", async ({ page, api }) => {
  await ordersPage(page, D.minShop.orgId);
  await page.getByRole("button", { name: "+ Local sale" }).click();
  const form = page.locator("#localSaleForm");
  await expect(form).toBeVisible();
  await form.locator("#lsProduct").selectOption(D.teeId);
  await form.locator("#lsSize").selectOption("S");
  const warn = form.locator("#lsMinNote");
  await form.locator("#lsQty").fill("8");
  await expect(warn).toHaveText(`Below the shop's minimum of 12: ${D.tee} has 8 pieces. Online orders are held to it; this one isn't.`);
  await form.locator("#lsQty").fill("12");
  await expect(warn).toBeHidden();
  await form.locator("#lsQty").fill("1");
  await expect(warn).toHaveText(`Below the shop's minimum of 12: ${D.tee} has 1 piece. Online orders are held to it; this one isn't.`);
  await form.locator("#lsPayment").selectOption("Cash");
  const sent = answerOf(page, "createLocalSale");
  await form.getByRole("button", { name: "Record sale" }).click();
  expect((await sent).status()).toBe(200);
  await expect(toast(page)).toContainText("Local sale recorded — ");
});

// ==== Sales tax in several states ====================================================================================
test("Global settings → Sales tax: another state at its own rate — each refusal, Remove, saved and shown again", async ({ page, api }) => {
  await openSettings(page);
  await page.locator("#gTaxMode").selectOption("exclusive");
  await page.locator("#gTaxRate").fill(String(HOME_RATE));
  await page.locator("#gTaxJurisdiction").fill(HOME);
  const boxSec = page.locator("#gTaxStatesBox");
  await expect(boxSec).toContainText("Other states you collect in");
  await expect(page.locator(".gTaxStateRow")).toHaveCount(0);
  const err = page.locator("#globalSettingsError");
  const addRow = async (state, rate) => {
    await page.locator("#gTaxStateAdd").click();
    const row = page.locator(".gTaxStateRow").last();
    await expect(row.locator(".gTaxStateCode")).toBeFocused();
    if (state) await row.locator(".gTaxStateCode").selectOption(state);
    if (rate !== undefined) await row.locator(".gTaxStateRate").fill(String(rate));
    return row;
  };
  const taxNow = async () => (await api("getSalesTaxSettings")).salesTax;

  // The home state again: refused by the server, nothing saved.
  const row = await addRow(HOME, 5);
  let r = await saveGlobal(page);
  expect(r.status()).toBe(400);
  await expect(err).toContainText(`${HOME} is the home state; its rate is the main rate, not another state's.`);
  expect(await taxNow()).toMatchObject({ rateBps: 0, jurisdiction: "", states: [] });
  // A rate over 15%.
  await row.locator(".gTaxStateCode").selectOption(OTHER);
  await row.locator(".gTaxStateRate").fill("16");
  r = await saveGlobal(page);
  expect(r.status()).toBe(400);
  await expect(err).toContainText(`${OTHER}'s tax rate must be between 0% and 15%`);
  // No rate typed.
  await row.locator(".gTaxStateRate").fill("");
  r = await saveGlobal(page);
  expect(r.status()).toBe(400);
  await expect(err).toContainText(`${OTHER}'s tax rate must be between 0% and 15%`);
  // A state twice.
  await row.locator(".gTaxStateRate").fill(String(OTHER_RATE));
  const twice = await addRow(OTHER, 4);
  r = await saveGlobal(page);
  expect(r.status()).toBe(400);
  await expect(err).toContainText(`${OTHER} is listed twice.`);
  // Remove takes the row away; a row left blank is skipped.
  await twice.getByRole("button", { name: "Remove" }).click();
  await expect(page.locator(".gTaxStateRow")).toHaveCount(1);
  await addRow("", undefined);
  r = await saveGlobal(page);
  expect(r.status()).toBe(200);
  expect(JSON.parse(r.request().postData()).settings.salesTax).toEqual({ ratePercent: HOME_RATE, jurisdiction: HOME, taxMode: "exclusive",
    states: [{ state: OTHER, ratePercent: OTHER_RATE }] });
  expect(await taxNow()).toMatchObject({ rateBps: 675, jurisdiction: HOME, taxMode: "exclusive", states: [{ state: OTHER, rateBps: 525 }] });
  expect((await api("getSalesTaxSettings")).salesTax.states).toEqual([{ state: OTHER, rateBps: 525, ratePercent: OTHER_RATE }]);

  // Shown again.
  await openSettings(page);
  await expect(page.locator(".gTaxStateRow")).toHaveCount(1);
  await expect(page.locator(".gTaxStateRow .gTaxStateCode")).toHaveValue(OTHER);
  await expect(page.getByRole("spinbutton", { name: `${OTHER} tax rate (%)` })).toHaveValue(String(OTHER_RATE));

  // The server, by itself: a state that isn't one, and no home state; Back office may not change it.
  const notState = await api("updateSalesTaxSettings", { ratePercent: HOME_RATE, jurisdiction: HOME, taxMode: "exclusive", states: [{ state: "ZZ", ratePercent: 1 }] }, { allowError: true, withStatus: true });
  expect(notState.status).toBe(400);
  expect(notState.data.message).toBe(`"ZZ" isn't a US state. Use its 2-letter code (OH).`);
  const noHome = await api("updateSalesTaxSettings", { ratePercent: HOME_RATE, jurisdiction: "", taxMode: "exclusive", states: [{ state: OTHER, ratePercent: 1 }] }, { allowError: true, withStatus: true });
  expect(noHome.status).toBe(400);
  expect(noHome.data.message).toBe("Set the home state before adding other states.");
  await asApi("staff", async (s) => {
    expect((await s("updateSalesTaxSettings", { ratePercent: 1, jurisdiction: HOME, states: [] })).status).toBe(403);
  });
  // Left out of a save, the list is kept.
  await api("updateSalesTaxSettings", { ratePercent: HOME_RATE, jurisdiction: HOME, taxMode: "exclusive" });
  expect((await taxNow()).states).toEqual([{ state: OTHER, rateBps: 525, ratePercent: OTHER_RATE }]);
});

test("The cart: a ZIP in the other state shows its rate, a state not collected in none, and pickup the home rate; the orders are taxed so", async ({ api, as }) => {
  test.setTimeout(150_000);
  const banner = "Club Banner " + TAG;
  D.taxShop = await makeShop(api, { prefix: "taxs", name: "Example Club Tax " + TAG, taxExempt: false,
    deliveryOptions: [{ type: "pickup" }, { type: "shipping" }],
    products: [{ name: banner, price: 20, type: "other", idPrefix: "ban", extra: { noBlankNeeded: true, noDesignNeeded: true } }] });
  const catalog = await (await (await as(null)).request.get(shopUrl(D.taxShop.subdomain) + "/api/catalog")).json();
  expect(catalog.catalog.salesTaxStates).toEqual({ [OTHER]: OTHER_RATE });
  expect(catalog.catalog.salesTaxRate).toBe(HOME_RATE);

  // This install has no carrier account, so its shop pages don't offer Shipping and its server gives no rates. The page
  // here is one of an install that has: Shipping on the shop's list, and a rate signed with this install's own secret,
  // which the server honours when the order is placed.
  expect(catalog.catalog.deliveryOptions.map(o => o.type)).toEqual(["pickup"]);
  const secret = /^SIGNING_SECRET="(.+)"$/m.exec(fs.readFileSync(DEV_VARS, "utf8"))[1];
  const shopPage = async () => {
    const p = await as(null);
    await p.route("**/api/catalog*", async (route) => {
      const res = await route.fetch(), json = await res.json();
      if (json.catalog) Object.assign(json.catalog, { shippingEnabled: true, deliveryOptions: [...json.catalog.deliveryOptions, { id: "shipping", type: "shipping", label: "Shipping" }] });
      await route.fulfill({ response: res, json });
    });
    await p.route("**/api/shipping", async (route) => {
      const { zip, items } = JSON.parse(route.request().postData());
      const quoteToken = await signQuote({ SIGNING_SECRET: secret }, { orgId: D.taxShop.orgId, zip, items: canonicalItems(items), amountCents: 840, method: "USPS Ground" });
      await route.fulfill({ json: { status: "ok", rates: [{ provider: "USPS", service: "Ground", amount: 8.4, quoteToken }] } });
    });
    await p.goto(shopUrl(D.taxShop.subdomain) + "/");
    await expect(p.getByRole("heading", { level: 1, name: D.taxShop.name })).toBeVisible();
    const card = p.locator("main").getByRole("heading", { level: 3, name: banner, exact: true }).locator("xpath=ancestor::*[.//button[normalize-space()='Add to cart']][1]");
    await card.getByRole("button", { name: "Add to cart" }).click();
    return p;
  };
  const note = (p) => p.locator(".ticket-tax-note");
  const taxLine = (p) => p.locator(".ticket-tax-line");
  const zip = async (p, z) => {
    const ans = p.waitForResponse(r => r.url().endsWith("/api/shipping"));
    await p.locator("#shippingZipInput").fill(z);
    await ans;
    await p.getByRole("radio", { name: /^USPS Ground/ }).check();
  };
  const placeIt = async (p, who, addr) => {
    await p.getByLabel("Your name").fill(who);
    await p.getByLabel("Email address").fill("pat@example.com");
    await p.getByLabel("Payment method").selectOption({ label: "Check" });
    await p.getByRole("button", { name: "Place order" }).click();
    if (addr) {
      const dlg = p.getByRole("dialog", { name: "Shipping address" });
      await expect(dlg).toBeVisible();
      await dlg.getByLabel("Address line 1").fill(addr.line1);
      await dlg.getByLabel("City").fill(addr.city);
      await dlg.getByLabel("State (2 letters)").fill(addr.state);
      await expect(dlg.getByLabel("ZIP code")).toHaveValue(addr.zip);
      await dlg.getByRole("button", { name: "Confirm address" }).click();
    }
    await expect(p.getByRole("heading", { level: 2, name: /^Order received/ })).toBeVisible();
    return /^\s*(\S+)\s*·/.exec(await p.locator(".confirmation .order-number").textContent())[1];
  };

  // Pickup: the home rate, added to the price.
  const pick = await shopPage();
  await expect(note(pick)).toHaveText(`${HOME_RATE}% ${HOME} sales tax is added to the listed prices; shipping is not taxed.`);
  await expect(taxLine(pick)).toHaveText(`Sales tax (${HOME_RATE}%)$1.35`);
  // A ZIP in OH: OH's rate.
  await zip(pick, OH_ZIP);
  await expect(note(pick)).toHaveText(`${OTHER_RATE}% ${OTHER} sales tax is added to the listed prices; shipping is not taxed.`);
  await expect(taxLine(pick)).toHaveText(`Sales tax (${OTHER_RATE}%)$1.05`);
  // A ZIP in MI (not collected): none.
  await zip(pick, MI_ZIP);
  await expect(note(pick)).toHaveText(`No ${HOME} sales tax on orders shipped to another state.`);
  await expect(taxLine(pick)).toHaveCount(0);
  // Back to pickup: the home rate again; placed.
  await pick.getByRole("radio", { name: /^Local pickup/ }).check();
  await expect(taxLine(pick)).toHaveText(`Sales tax (${HOME_RATE}%)$1.35`);
  D.taxPickup = await placeIt(pick, "Pat Example");

  const oh = await shopPage();
  await zip(oh, OH_ZIP);
  await expect(taxLine(oh)).toHaveText(`Sales tax (${OTHER_RATE}%)$1.05`);
  D.taxOh = await placeIt(oh, "Sam Example", { line1: "1 Example St", city: "Columbus", state: OTHER, zip: OH_ZIP });

  const mi = await shopPage();
  await zip(mi, MI_ZIP);
  await expect(taxLine(mi)).toHaveCount(0);
  D.taxMi = await placeIt(mi, "Lee Example", { line1: "2 Example Ave", city: "Detroit", state: NOT_COLLECTED, zip: MI_ZIP });

  // The server taxed them the same way.
  const got = async (id) => orderOf(api, D.taxShop.orgId, id);
  expect(await got(D.taxPickup)).toMatchObject({ taxRate: HOME_RATE, salesTax: 1.35 });
  expect(await got(D.taxOh)).toMatchObject({ taxRate: OTHER_RATE, salesTax: 1.05 });
  expect(await got(D.taxMi)).toMatchObject({ salesTax: 0 });
});

test("Reports → Sales tax: both states' returns, and the detail rows with each state's rate", async ({ page, api }) => {
  // The three orders moved to February 2025, at noon in Chicago (18:00 UTC), so the report's month is fixed.
  for (const [id, at] of [[D.taxPickup, "2025-02-03T18:00:00.000Z"], [D.taxOh, "2025-02-14T18:00:00.000Z"], [D.taxMi, "2025-02-27T18:00:00.000Z"]]) {
    await api("setOrderDates", { orderId: id, dates: { placedAt: at } });
  }
  await openAdmin(page, "salestax");
  await page.locator("#taxFrom").fill("2025-02-01");
  await page.locator("#taxTo").fill("2025-02-28");
  const ans = answerOf(page, "getSalesTaxReport");
  await page.getByRole("button", { name: "Generate" }).click();
  const d = await (await ans).json();
  expect(d.taxReturn.returns.map(r => [r.state, r.home, r.ratePct])).toEqual([[HOME, true, HOME_RATE], [OTHER, false, OTHER_RATE]]);
  const ohRet = d.taxReturn.returns[1];
  expect(ohRet.total).toMatchObject({ taxableSales: 20, taxCollected: 1.05, totalDue: 1.05 });
  expect(ohRet.months.map(m => m.month)).toEqual(["2025-02"]);

  const returns = page.locator("table.taxStateReturns");
  await expect(returns.locator(`tr[data-state="${HOME}"] td`).first()).toHaveText(`${HOME} (home)`);
  await expect(returns.locator(`tr[data-state="${HOME}"] td`).nth(1)).toHaveText(`${HOME_RATE}%`);
  await expect(returns.locator(`tr[data-state="${OTHER}"] td`).first()).toHaveText(OTHER);
  await expect(returns.locator(`tr[data-state="${OTHER}"] td`).nth(1)).toHaveText(`${OTHER_RATE}%`);
  await expect(returns.locator(`tr[data-state="${OTHER}"] td`).nth(3)).toHaveText("$1.05");
  await expect(page.getByRole("heading", { name: `${OTHER} sales tax return (${OTHER_RATE}%)` })).toBeVisible();
  const ohTable = page.locator(`table.taxStateReturn[data-state="${OTHER}"]`);
  await expect(ohTable.locator("tbody tr")).toHaveCount(1);
  await expect(ohTable.locator("tbody tr td").first()).toHaveText(/Feb 2025/);
  await expect(ohTable.locator("tfoot td").nth(5)).toHaveText("$1.05");
  // Detail rows: OH at its rate, MI not collected.
  const detail = page.locator("#taxResults h3", { hasText: "Detail by ship-to state" }).locator("xpath=following-sibling::div[1]//table");
  await expect(detail).toContainText(`${OTHER} · ${OTHER_RATE}%`);
  await expect(detail).toContainText(`${NOT_COLLECTED} · not collected`);
  await expect(detail).toContainText("— (local / pickup)");
  // Each state's return as a CSV.
  const dl = page.waitForEvent("download");
  await returns.locator(`tr[data-state="${OTHER}"]`).getByRole("button", { name: "Download" }).click();
  const file = await dl;
  expect(file.suggestedFilename()).toBe(`sales-tax-return-${OTHER}-2025-02-01-to-2025-02-28.csv`);
});

// ==== The invoice page: Remove a code ================================================================================
test("The invoice page: the free-shipping code named, Remove takes it off, and the server's refusals", async ({ api, as }) => {
  const shop = await makeShop(api, { prefix: "invrm", name: "Example Club Codes " + TAG, products: [{ name: "Club Tee " + TAG, price: 20 }] });
  const code = ("SHIPFREE" + TAG).slice(0, 32);
  await api("saveDiscountCode", { code: { code, kind: "shipping", freeShipping: true, maxUses: 50, orgId: shop.orgId } });
  const customer = await as(null);
  const placed = await placeOrder(customer, shop, { delivery: "Local delivery", customer: "Pat Example", email: "pat@example.com" });
  const orderId = placed.orderId;
  expect(placed.total).toBe("25.00");
  const token = new URL((await api("sendInvoice", { orderId, org: shop.orgId, allowDelivery: false })).url).searchParams.get("invoice");

  await customer.goto(shopUrl(shop.subdomain) + "/?invoice=" + token);
  const inv = customer.locator(".inv");
  await expect(inv).toContainText("Invoice for order " + orderId);
  await expect(inv.locator(".inv-codes")).toHaveCount(0);
  const post = () => customer.waitForResponse(r => r.url().endsWith("/api/invoice") && r.request().method() === "POST");
  await inv.locator("#invCode").fill(code);
  let ans = post();
  await inv.locator("#invCodeBtn").click();
  const applied = await (await ans).json();
  expect(applied.invoice).toMatchObject({ discountCodes: [code], discountCodeDetails: [{ code, freeShipping: true }], canRemoveCodes: true, shippingDiscount: 5, balanceDue: 20 });
  await expect(inv.locator(".inv-totals")).toContainText(`Free shipping (code ${code})−$5.00`);
  await expect(inv.locator("tr.inv-due")).toHaveText("Balance due$20.00");
  const chips = inv.getByRole("group", { name: "Discount codes on this order" });
  await expect(chips).toContainText("Code on this order:");
  await expect(chips.locator(".inv-code-chip")).toHaveCount(1);

  // A code that isn't on the order: refused.
  const call = (b) => customer.evaluate(async (body) => { const r = await fetch("/api/invoice", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; }, b);
  expect(await call({ token, action: "removeCode", code: "NOTON" + TAG })).toEqual({ status: 400, data: { status: "error", message: "That code isn't on this order." } });
  expect(await call({ token, action: "removeCode", code: "" })).toEqual({ status: 400, data: { status: "error", message: "That code isn't on this order." } });

  // Remove (lower case is the same code server-side; the page sends it as shown).
  ans = post();
  await chips.getByRole("button", { name: "Remove code " + code }).click();
  const res = await ans;
  expect(JSON.parse(res.request().postData())).toEqual({ token, action: "removeCode", code });
  const after = await res.json();
  expect(after.invoice).toMatchObject({ discountCodes: [], canRemoveCodes: false, shippingDiscount: 0, balanceDue: 25 });
  await expect(customer.locator("#srStatus, [role=status]").filter({ hasText: "Code removed." })).toHaveCount(1);
  await expect(inv.locator(".inv-codes")).toHaveCount(0);
  await expect(inv.locator(".inv-totals")).not.toContainText("Free shipping");
  await expect(inv.locator("tr.inv-due")).toHaveText("Balance due$25.00");
  await expect(inv.locator("#invCode")).toBeFocused();
  expect(await orderOf(api, shop.orgId, orderId)).toMatchObject({ discountCodes: [], balanceDue: 25 });

  // Once paid, nothing to remove: no chips, and the server refuses.
  await inv.locator("#invCode").fill(code);
  ans = post();
  await inv.locator("#invCodeBtn").click();
  expect((await (await ans).json()).invoice.canRemoveCodes).toBe(true);
  await api("markPaidManual", { org: shop.orgId, orderId, requestId: "e2e" + crypto.randomBytes(8).toString("hex") });
  await customer.reload();
  await expect(inv).toContainText("Invoice for order " + orderId);
  await expect(inv.locator(".inv-codes")).toHaveCount(0);
  expect(await call({ token, action: "removeCode", code })).toEqual({ status: 409, data: { status: "error", message: "A code can't be taken off this order now." } });
});
