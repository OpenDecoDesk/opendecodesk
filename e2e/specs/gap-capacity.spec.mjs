// Phase 9: the capacity calendar end to end (public/admin-capacity.js, admin.js's Global settings → Scheduling and the
// shop form's ship-date tick, storefront.js's "Soonest ship date" line; functions/api/orders.js getCapacityPlan,
// saveCapacityResource, deleteCapacityResource, setCapacityException, updateCapacitySettings, estimateShipDate;
// functions/_lib/capacity.js planCapacity / estimateShipDate; db.js getCapacityJobs). What's checked:
//
// - Global settings → Scheduling through the page: the page's own refusal (no ship day ticked: nothing saved), then the
//   chunk at 20 and back at 15, handling, DTF setup and machine minutes, plan weeks — saved on the server, and the
//   calendar's chunk note and a job's people and machine time rounded UP to whole chunks at each size.
// - The calendar with nothing set up (the empty note and the "No people set up" warning), then two people and a machine
//   added through Availability with their weekday hours (the window's own refusals first: no name, hours over 24, a
//   machine with no type), the Availability table, Edit, and the grid: people then machines, booked / available chunks
//   per day, "off" on a day without hours.
// - A one-day exception by clicking a cell in next week (a bad entry refused, the hours and note shown in the cell and
//   kept on the server, the window showing the change, then Back to usual hours).
// - Paid orders with due dates as jobs in due-date order (then the order date: two orders due the same day placed
//   either side of the business's midnight in Chicago), a LATE flag on a job whose day's hours are too short, an unpaid
//   order only with Include unpaid orders (tagged Unpaid).
// - A shop's "Show the soonest ship date in the cart" ticked through the shop form and published: the cart's
//   "Working out a ship date…", then "Soonest ship date: <day>" with the note — the day the planner gives for the cart on
//   what the plan leaves free; none before the tick.
// - Production opens the calendar read-only (no Add, Edit, Remove or day clicks) and the server refuses its changes;
//   reading the plan is allowed.
// - Removing the people and machine through the page.
//
// Every date is worked out from the server's own business day (getCapacityPlan's `today`) with the business on
// America/Chicago, never from this computer's date or zone. Other specs' open orders are jobs in the same plan, so every
// check is on this spec's own jobs and resources; the other specs' people and machines (if any) are switched off while
// it runs and back on after. Install-wide settings (Scheduling, the time zone, the decoration types) change here, so the
// spec is in ALONE (playwright.config.mjs) and puts each back in afterAll.
import crypto from "node:crypto";
import { test, expect, openAdmin, navTo, toast, confirmDialog, waitIdle, shopUrl, apiContext, callApi } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";
import { addDays, weekdayOf, estimateShipDate } from "../../functions/_lib/capacity.js";

test.describe.configure({ mode: "serial" });

const ZONE = "America/Chicago";
const TAG = crypto.randomBytes(3).toString("hex");
const D = {};          // the data the tests share: made in the first test
const saved = {};      // install-wide settings, put back in afterAll

// ---- helpers -----------------------------------------------------------------------------------------------------
const requestId = () => "e2e" + crypto.randomBytes(8).toString("hex");
const actionOf = (req) => { try { return JSON.parse(req.postData() || "{}").action; } catch (e) { return ""; } };
const bodyOf = (req) => { try { return JSON.parse(req.postData() || "{}"); } catch (e) { return {}; } };
const answerOf = (page, action, pred = () => true) => page.waitForResponse(r => r.url().endsWith("/api/orders") && actionOf(r.request()) === action && pred(bodyOf(r.request())));
const mondayOf = (day) => { const i = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].indexOf(weekdayOf(day)); return addDays(day, -i); };
async function withOwner(fn) {
  const ctx = await apiContext("owner");
  try { return await fn((action, body, opts) => callApi(ctx, action, body, opts)); } finally { await ctx.dispose(); }
}
async function asApi(role, fn) {
  const ctx = await apiContext(role);
  try { return await fn((action, body = {}) => callApi(ctx, action, body, { allowError: true, withStatus: true })); }
  finally { await ctx.dispose(); }
}

const capRoot = (page) => page.locator("#capPage");
const modal = (page) => page.locator(".admin-modal").last();
const gridRow = (page, name) => page.locator("#capGrid tbody tr").filter({ has: page.locator("td.cap-rname strong", { hasText: name }) });
// The grid's cell for a weekday (0 = Monday … 6 = Sunday); the first cell of a row is the name.
const gridCell = (page, name, col) => gridRow(page, name).locator("td").nth(col + 1);
const resRow = (page, name) => page.locator("#capResources tbody tr").filter({ has: page.locator("strong", { hasText: name }) });
const jobRows = (page) => page.locator("#capJobs tbody tr");
const jobRow = (page, orderId) => jobRows(page).filter({ has: page.locator("td.stack-title", { hasText: new RegExp("^\\s*" + orderId + "\\s*$") }) });
const cellsOf = async (row) => (await row.locator(":scope > td").allInnerTexts()).map(t => t.replace(/\s+/g, " ").trim());
// The order ids of this spec's jobs, in the order the jobs table lists them.
async function myJobOrder(page) {
  const ids = await jobRows(page).locator("td.stack-title").allInnerTexts();
  const mine = new Set(Object.values(D.o));
  return ids.map(s => s.trim()).filter(id => mine.has(id));
}
// Opens the calendar from the menu and waits for its first plan.
async function openCalendar(page) {
  await openAdmin(page, "home");
  const plan = answerOf(page, "getCapacityPlan");
  await navTo(page, "Production", "Capacity calendar");
  await plan;
  await expect(page.locator("#capGrid")).not.toContainText("Loading…");
  await expect(page).toHaveTitle(/Capacity calendar/);
}
async function showEveryJob(page) {
  const btn = page.locator("#capShowAll");
  if ((await btn.textContent()).trim() === "Show every job") await btn.click();
  await expect(btn).toHaveText("Only this week");
}
// Global settings → Scheduling: the page's controls.
async function openScheduling(page) {
  await openAdmin(page, "settings");
  await expect(page.locator("#gCapSection")).toHaveText("Scheduling");
}
async function saveGlobal(page) {
  const ans = answerOf(page, "saveGlobalSettingsAll");
  await page.getByRole("button", { name: "Save global settings" }).click();
  const r = await ans;
  expect(r.status()).toBe(200);
  await waitIdle(page);
}

// ---- settings and data: put back at the end ------------------------------------------------------------------------
test.afterAll(async () => {
  await withOwner(async (api) => {
    const soft = (action, body) => api(action, body, { allowError: true });
    // This spec's people and machine off; the other specs' back on as they were.
    for (const id of D.mine || []) await soft("deleteCapacityResource", { id });
    for (const id of saved.foreign || []) await soft("saveCapacityResource", { resource: { id } });
    // This spec's orders shipped, so their 1,000 pieces don't sit in any later plan.
    for (const orderId of Object.values(D.o || {})) await soft("setOrderDates", { orderId, dates: { shippedAt: new Date().toISOString() } });
    if (saved.capacity) await soft("updateCapacitySettings", { capacity: saved.capacity });
    if (saved.deco) await soft("updateDecorationSettings", { types: saved.deco.types, pricing: saved.deco.pricing });
    if (saved.locale) await soft("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } });
  });
});

// ---- The data ------------------------------------------------------------------------------------------------------
test("The data: Chicago business time, DTF on, a shop with a DTF cap, paid orders with due dates and an unpaid one", async ({ api }) => {
  saved.locale = (await api("getLocaleSettings")).locale;
  saved.capacity = (await api("getCapacitySettings")).capacity;
  saved.deco = await api("getDecorationSettings", {});
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: saved.locale.country } });
  await api("updateDecorationSettings", { types: [...new Set([...(saved.deco.types || []), "embroidery", "dtf"])], pricing: saved.deco.pricing });
  // Any people and machines another spec left on are switched off while this runs (and back on in afterAll).
  saved.foreign = (await api("listCapacityResources")).resources.filter(r => r.active).map(r => r.id);
  for (const id of saved.foreign) await api("deleteCapacityResource", { id });
  D.mine = [];

  // The server's business day (Chicago) — every date below is worked out from it.
  const first = await api("getCapacityPlan", {});
  expect(first.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(first.startDay).toBe(first.today);
  D.today = first.today;
  D.yesterday = addDays(D.today, -1);
  D.monday = mondayOf(D.today);
  D.nextMonday = addDays(D.monday, 7);

  // Example Club: a DTF cap with no blank and no run time of its own (handling comes from the Scheduling setting).
  D.shop = await makeShop(api, { prefix: "capc", name: "Example Club " + TAG, products: [
    { name: "Club Cap " + TAG, price: 15, idPrefix: "cap", type: "cap", extra: { decorationType: "dtf", noDesignNeeded: true, noBlankNeeded: true } }] });
  const cap = D.shop.products[0];
  const sale = async (customerName, qty, extra = {}) => (await api("createLocalSale", { org: D.shop.orgId, requestId: requestId(), paymentMethod: "Cash",
    items: [{ productId: cap.productId, size: "", qty }], customerName, ...extra })).orderId;
  const due = (orderId, dueDate) => api("setOrderDueDate", { orderId, dueDate });
  D.o = {};
  D.due = { late: D.today, unpaid: addDays(D.today, 14), c: addDays(D.today, 21), ab: addDays(D.today, 28) };
  // B and A are due the same day; B is made first but was placed later: 00:30 yesterday in Chicago, A at 23:30 the day
  // before (05:30 / 06:30 UTC in winter; both well past in summer time too) — A comes first.
  D.o.b = await sale("Example School District " + TAG, 10, { paid: true, placedAt: D.yesterday + "T06:30:00Z" });
  D.o.a = await sale("Pat Example " + TAG, 10, { paid: true, placedAt: D.yesterday + "T05:30:00Z" });
  D.o.c = await sale("Sam Example " + TAG, 10, { paid: true });
  // A job too big for the hours of the day it's due: 1,000 caps due today.
  D.o.late = await sale("Late Example " + TAG, 1000, { paid: true });
  // Not paid: not cleared for work.
  D.o.unpaid = await sale("Unpaid Example " + TAG, 10, { paymentMethod: "" });
  for (const [k, d] of [["b", D.due.ab], ["a", D.due.ab], ["c", D.due.c], ["late", D.due.late], ["unpaid", D.due.unpaid]]) await due(D.o[k], d);

  // The server's plan has them: the paid ones cleared, the unpaid one only when asked for.
  const plan = await api("getCapacityPlan", {});
  const ids = plan.jobs.map(j => j.orderId);
  for (const k of ["a", "b", "c", "late"]) expect(ids).toContain(D.o[k]);
  expect(ids).not.toContain(D.o.unpaid);
  const withUnpaid = await api("getCapacityPlan", { includeUnpaid: true });
  expect(withUnpaid.includeUnpaid).toBe(true);
  expect(withUnpaid.jobs.find(j => j.orderId === D.o.unpaid)).toMatchObject({ cleared: false, type: "dtf", qty: 10, dueDate: D.due.unpaid });
  // Each job carries its line's size and garment color (phase 13): a cap sold with no size and no options has neither.
  expect(plan.jobs.find(j => j.orderId === D.o.c)).toMatchObject({ productName: "Club Cap " + TAG, size: "", garmentColor: "" });
});

// ---- Global settings → Scheduling ----------------------------------------------------------------------------------
test("Global settings → Scheduling: no ship day is refused; the chunk at 20 then 15, DTF minutes and handling are saved", async ({ page, api }) => {
  await openScheduling(page);
  const sec = page.locator("#gCapSection");
  await expect(sec).toBeVisible();
  // The DTF row of the per-type table, and the other boxes.
  const setup = page.locator('.gCapSetup[data-type="dtf"]'), per = page.locator('.gCapPer[data-type="dtf"]');
  await expect(setup).toBeVisible();
  await page.locator("#gCapChunk").selectOption("20");
  await page.locator("#gCapPeople").fill("2");
  await setup.fill("5");
  await per.fill("0.5");
  await page.locator("#gCapWeeks").fill("6");
  await page.locator("#gCapLead").fill("5");
  // No day to ship on: the page refuses before anything is sent.
  const ship = page.locator(".gCapShip");
  const ticked = await ship.evaluateAll(bs => bs.filter(b => b.checked).map(b => b.value));
  for (const v of ticked) await page.locator(`.gCapShip[value="${v}"]`).uncheck();
  let sent = 0;
  const count = (req) => { if (req.url().endsWith("/api/orders") && actionOf(req) === "saveGlobalSettingsAll") sent++; };
  page.on("request", count);
  await page.getByRole("button", { name: "Save global settings" }).click();
  await expect(page.locator("#globalSettingsError")).toContainText("Scheduling: tick at least one day you ship.");
  await waitIdle(page);
  page.off("request", count);
  expect(sent).toBe(0);
  expect((await api("getCapacitySettings")).capacity.chunkMinutes).toBe(saved.capacity.chunkMinutes);
  // Monday to Friday, and Save: everything is on the server.
  for (const v of ["mon", "tue", "wed", "thu", "fri"]) await page.locator(`.gCapShip[value="${v}"]`).check();
  await saveGlobal(page);
  const got = (await api("getCapacitySettings")).capacity;
  expect(got).toMatchObject({ chunkMinutes: 20, defaultPeopleMinutes: 2, blankLeadDays: 5, planWeeks: 6, shipDays: ["mon", "tue", "wed", "thu", "fri"] });
  expect(got.typeMinutes.dtf).toEqual({ setup: 5, perPiece: 0.5 });

  // The calendar at 20-minute chunks: C (10 caps) is 2 × 10 + 5 = 25 people minutes → 2 chunks (40 min), and
  // 10 × 0.5 = 5 machine minutes → 1 chunk (20 min).
  await openCalendar(page);
  await expect(page.locator("#capChunk")).toContainText("1 chunk = 20 min.");
  await showEveryJob(page);
  let row = cellsOf(jobRow(page, D.o.c));
  expect((await row).slice(4, 7)).toEqual(["10", "2 chunks 40 min", "1 chunk 20 min"]);
  // The Product cell is "Name · Size · Color" with the empty parts left out: this cap has neither, so just its name.
  expect((await row)[2]).toBe("Club Cap " + TAG);

  // Back to 15 through the page: the boxes show what was saved.
  await openScheduling(page);
  await expect(page.locator("#gCapChunk")).toHaveValue("20");
  await expect(page.locator('.gCapSetup[data-type="dtf"]')).toHaveValue("5");
  await expect(page.locator('.gCapPer[data-type="dtf"]')).toHaveValue("0.5");
  await page.locator("#gCapChunk").selectOption("15");
  await saveGlobal(page);
  expect((await api("getCapacitySettings")).capacity.chunkMinutes).toBe(15);
  await openCalendar(page);
  await expect(page.locator("#capChunk")).toContainText("1 chunk = 15 min.");
  await showEveryJob(page);
  row = cellsOf(jobRow(page, D.o.c));
  expect((await row).slice(4, 7)).toEqual(["10", "2 chunks 30 min", "1 chunk 15 min"]);
});

// ---- Availability: two people and a machine ------------------------------------------------------------------------
test("Availability: nothing set up, then two people and a machine with weekday hours; the grid shows booked / available", async ({ page, api }) => {
  await openCalendar(page);
  await expect(page.locator("#capGrid")).toContainText("No people or machines are set up yet, so nothing can be planned. Add them under Availability below, with their usual hours.");
  await expect(page.locator("#capWarnings")).toContainText("No people set up");
  await expect(page.locator("#capResources")).toHaveText("No people or machines yet.");

  const pat = "Example Pat " + TAG, sam = "Example Sam " + TAG, mach = "Machine A " + TAG;
  // A person: the window's own refusals first.
  await capRoot(page).getByRole("button", { name: "+ Add a person" }).click();
  let m = modal(page);
  await expect(m.locator("[data-dialog-title]")).toHaveText("Add a person");
  // A new one starts at 8 hours Monday to Friday.
  await expect(m.locator('.capRHours[data-day="mon"]')).toHaveValue("8");
  await expect(m.locator('.capRHours[data-day="sat"]')).toHaveValue("");
  await m.getByRole("button", { name: "Add" }).click();
  await expect(m.locator("#capRErr")).toHaveText("Give it a name.");
  await m.locator("#capRName").fill(pat);
  await m.locator('.capRHours[data-day="mon"]').fill("25");
  await m.getByRole("button", { name: "Add" }).click();
  await expect(m.locator("#capRErr")).toHaveText("Mon: type hours like 8, 7.5 or 7:30 (at most 24).");
  for (const d of ["mon", "tue", "wed", "thu", "fri"]) await m.locator(`.capRHours[data-day="${d}"]`).fill("10");
  let saving = answerOf(page, "saveCapacityResource");
  await m.getByRole("button", { name: "Add" }).click();
  D.mine.push((await (await saving).json()).id);
  await expect(toast(page)).toContainText(pat + " added.");
  await expect(resRow(page, pat)).toBeVisible();

  // The second person: 10:30 on weekdays, 4 hours on Saturday.
  await capRoot(page).getByRole("button", { name: "+ Add a person" }).click();
  m = modal(page);
  await m.locator("#capRName").fill(sam);
  for (const d of ["mon", "tue", "wed", "thu", "fri"]) await m.locator(`.capRHours[data-day="${d}"]`).fill("10:30");
  await m.locator('.capRHours[data-day="sat"]').fill("4");
  saving = answerOf(page, "saveCapacityResource");
  await m.getByRole("button", { name: "Add" }).click();
  D.mine.push((await (await saving).json()).id);
  await expect(toast(page)).toContainText(sam + " added.");

  // A machine: it must do at least one decoration type.
  await capRoot(page).getByRole("button", { name: "+ Add a machine" }).click();
  m = modal(page);
  await expect(m.locator("[data-dialog-title]")).toHaveText("Add a machine");
  await m.locator("#capRName").fill(mach);
  await m.getByRole("button", { name: "Add" }).click();
  await expect(m.locator("#capRErr")).toHaveText("Tick the decoration types this machine does.");
  await m.getByLabel("DTF transfer").check();
  saving = answerOf(page, "saveCapacityResource");
  await m.getByRole("button", { name: "Add" }).click();
  D.mine.push((await (await saving).json()).id);
  await expect(toast(page)).toContainText(mach + " added.");
  await expect(modal(page)).toHaveCount(0);

  // Edit: Sam's Saturday changes to 4:15.
  await resRow(page, sam).getByRole("button", { name: "Edit" }).click();
  m = modal(page);
  await expect(m.locator("[data-dialog-title]")).toHaveText("Edit " + sam);
  await expect(m.locator("#capRName")).toHaveValue(sam);
  await expect(m.locator('.capRHours[data-day="tue"]')).toHaveValue("10:30");
  await expect(m.locator('.capRHours[data-day="sat"]')).toHaveValue("4");
  await m.locator('.capRHours[data-day="sat"]').fill("4:15");
  await m.getByRole("button", { name: "Save" }).click();
  await expect(toast(page)).toContainText(sam + " saved.");

  // On the server: people first, then the machine, with their minutes per weekday.
  const res = (await api("listCapacityResources")).resources.filter(r => D.mine.includes(r.id));
  expect(res.map(r => [r.kind, r.name])).toEqual([["person", pat], ["person", sam], ["machine", mach]]);
  expect(res[0].weekJson).toEqual({ sun: 0, mon: 600, tue: 600, wed: 600, thu: 600, fri: 600, sat: 0 });
  expect(res[1].weekJson).toEqual({ sun: 0, mon: 630, tue: 630, wed: 630, thu: 630, fri: 630, sat: 255 });
  expect(res[2]).toMatchObject({ decorationTypes: ["dtf"], weekJson: { sun: 0, mon: 480, tue: 480, wed: 480, thu: 480, fri: 480, sat: 0 } });

  // The Availability table.
  const first11 = async (name) => (await cellsOf(resRow(page, name))).slice(0, 11);
  await expect.poll(() => first11(pat)).toEqual([pat, "Person", "—", "Every job", "10 h", "10 h", "10 h", "10 h", "10 h", "—", "—"]);
  await expect.poll(() => first11(sam)).toEqual([sam, "Person", "—", "Every job", "10:30 h", "10:30 h", "10:30 h", "10:30 h", "10:30 h", "4:15 h", "—"]);
  await expect.poll(() => first11(mach)).toEqual([mach, "Machine", "—", "DTF transfer", "8 h", "8 h", "8 h", "8 h", "8 h", "—", "—"]);
  for (const name of [pat, sam, mach]) await expect(resRow(page, name).getByRole("button")).toHaveText(["Edit", "Remove"]);

  // The grid this week: the people above the machine; a weekday is booked / available (10 h = 40 chunks of 15 min,
  // 10:30 = 42, Saturday's 4:15 = 17, the machine's 8 h = 32); a day without hours is "off".
  await openCalendar(page);
  const names = (await page.locator("#capGrid tbody td.cap-rname strong").allInnerTexts()).filter(n => n.endsWith(TAG));
  expect(names).toEqual([pat, sam, mach]);
  await expect(page.locator("#capGrid thead th")).toHaveText(["Person / machine", /^Mon/, /^Tue/, /^Wed/, /^Thu/, /^Fri/, /^Sat/, /^Sun/]);
  for (let col = 0; col < 5; col++) {
    await expect(gridCell(page, pat, col).locator(".cap-n")).toHaveText(/^\d+ \/ 40$/);
    await expect(gridCell(page, sam, col).locator(".cap-n")).toHaveText(/^\d+ \/ 42$/);
    await expect(gridCell(page, mach, col).locator(".cap-n")).toHaveText(/^\d+ \/ 32$/);
  }
  await expect(gridCell(page, pat, 5).locator(".cap-n")).toHaveText("off");
  await expect(gridCell(page, sam, 5).locator(".cap-n")).toHaveText(/^\d+ \/ 17$/);
  await expect(gridCell(page, mach, 6).locator(".cap-n")).toHaveText("off");
  await expect(page.locator("#capWarnings")).not.toContainText("No people set up");
  // What the grid shows is the server's plan for these days.
  const plan = await api("getCapacityPlan", { startDay: D.monday });
  const patPlan = plan.resources.find(r => r.id === D.mine[0]);
  for (let col = 0; col < 7; col++) {
    const c = patPlan.byDay[addDays(D.monday, col)];
    await expect(gridCell(page, pat, col).locator(".cap-n")).toHaveText(c.availableChunks || c.bookedChunks ? `${c.bookedChunks} / ${c.availableChunks}` : "off");
  }
});

// ---- A day exception ---------------------------------------------------------------------------------------------
test("A day exception: next Wednesday is 2 hours for Pat with a note, then back to the usual hours", async ({ page, api }) => {
  const pat = "Example Pat " + TAG;
  const wed = addDays(D.nextMonday, 2);
  await openCalendar(page);
  const next = answerOf(page, "getCapacityPlan", b => b.startDay === D.nextMonday);
  await capRoot(page).getByRole("button", { name: "Next week" }).click();
  await next;
  await expect(gridCell(page, pat, 2).locator(".cap-n")).toHaveText(/^\d+ \/ 40$/);
  await gridCell(page, pat, 2).click();
  let m = modal(page);
  await expect(m.locator("[data-dialog-title]")).toContainText(pat + " — Wednesday");
  await expect(m).toContainText("Usual hours that weekday: 10 h.");
  await expect(m.locator("#capDHours")).toHaveValue("10");
  await m.locator("#capDHours").fill("two");
  await m.getByRole("button", { name: "Save this day" }).click();
  await expect(m.locator("#capDErr")).toHaveText("Type hours like 8, 7.5 or 7:30 (at most 24).");
  await m.locator("#capDHours").fill("2");
  await m.locator("#capDNote").fill("Training " + TAG);
  const set = answerOf(page, "setCapacityException");
  const again = answerOf(page, "getCapacityPlan", b => b.startDay === D.nextMonday);
  await m.getByRole("button", { name: "Save this day" }).click();
  expect(bodyOf((await set).request())).toMatchObject({ resourceId: D.mine[0], day: wed, minutes: 120, note: "Training " + TAG });
  await expect(toast(page)).toContainText("Day saved.");
  await again;
  // 2 hours = 8 chunks; the note in the cell; the server keeps it and plans on it.
  const cell = gridCell(page, pat, 2);
  await expect(cell.locator(".cap-n")).toHaveText(/^\d+ \/ 8$/);
  await expect(cell.locator(".cap-ex-note")).toHaveText("Training " + TAG);
  await expect(cell).toHaveClass(/cap-ex/);
  const plan = await api("getCapacityPlan", { startDay: D.nextMonday });
  expect(plan.exceptions.filter(x => x.resourceId === D.mine[0])).toEqual([expect.objectContaining({ day: wed, minutes: 120, note: "Training " + TAG })]);
  expect(plan.resources.find(r => r.id === D.mine[0]).byDay[wed].availableChunks).toBe(8);
  // Thursday is unchanged.
  await expect(gridCell(page, pat, 3).locator(".cap-n")).toHaveText(/^\d+ \/ 40$/);

  // The window shows the change; Back to usual hours clears it.
  await cell.click();
  m = modal(page);
  await expect(m).toContainText("This day is changed to 2 h.");
  await expect(m.locator("#capDHours")).toHaveValue("2");
  await expect(m.locator("#capDNote")).toHaveValue("Training " + TAG);
  const cleared = answerOf(page, "setCapacityException");
  await m.getByRole("button", { name: "Back to usual hours" }).click();
  expect(bodyOf((await cleared).request())).toMatchObject({ resourceId: D.mine[0], day: wed, minutes: null });
  await expect(toast(page)).toContainText("Back to the usual hours.");
  await expect(gridCell(page, pat, 2).locator(".cap-n")).toHaveText(/^\d+ \/ 40$/);
  await expect(gridCell(page, pat, 2).locator(".cap-ex-note")).toHaveCount(0);
  expect((await api("getCapacityPlan", { startDay: D.nextMonday })).exceptions.filter(x => x.resourceId === D.mine[0])).toEqual([]);
});

// ---- Jobs: due-date order, late, unpaid ----------------------------------------------------------------------------
test("Jobs in due-date order (then order date), LATE when the day's hours are too short, unpaid only when ticked", async ({ page, api }) => {
  await openCalendar(page);
  await showEveryJob(page);
  // Due today, then in 21 days, then two due in 28 days: A placed before B.
  expect(await myJobOrder(page)).toEqual([D.o.late, D.o.c, D.o.a, D.o.b]);
  // 1,000 caps: 2,005 people minutes → 134 chunks (33 h 30 min), 500 machine minutes → 34 chunks (8 h 30 min) — more
  // than the 82 people chunks (40 + 42) any day has, so it can't be done the day it's due: LATE.
  const late = jobRow(page, D.o.late);
  const cells = await cellsOf(late);
  expect(cells.slice(1, 7)).toEqual(["Late Example " + TAG, "Club Cap " + TAG, "DTF transfer", "1000", "134 chunks 33 h 30 min", "34 chunks 8 h 30 min"]);
  const dueText = (d) => page.evaluate((x) => adminDate_(x), d);
  expect(cells[8]).toBe(await dueText(D.due.late));
  await expect(late.locator(".cust-tag", { hasText: "LATE" })).toBeVisible();
  await expect(late).toHaveClass(/cap-late/);
  // The others fit before they're due.
  for (const k of ["c", "a", "b"]) {
    await expect(jobRow(page, D.o[k]).locator(".cust-tag", { hasText: "LATE" })).toHaveCount(0);
    await expect(jobRow(page, D.o[k])).not.toHaveClass(/cap-late/);
  }
  expect((await cellsOf(jobRow(page, D.o.c)))[8]).toBe(await dueText(D.due.c));
  // The server says the same.
  const plan = await api("getCapacityPlan", {});
  const job = (id) => plan.jobs.find(j => j.orderId === id);
  expect(job(D.o.late)).toMatchObject({ late: true, peopleChunks: 134, machineChunks: 34, dueDate: D.due.late });
  expect(job(D.o.late).finishDay > D.due.late).toBe(true);
  for (const k of ["c", "a", "b"]) expect(job(D.o[k]).late).toBe(false);
  // Not paid: not in the plan until Include unpaid orders is ticked; then between the late job and C, tagged Unpaid.
  await expect(jobRow(page, D.o.unpaid)).toHaveCount(0);
  const withUnpaid = answerOf(page, "getCapacityPlan", b => b.includeUnpaid === true);
  await page.getByLabel("Include unpaid orders").check();
  await withUnpaid;
  await expect(jobRow(page, D.o.unpaid)).toHaveCount(1);
  expect(await myJobOrder(page)).toEqual([D.o.late, D.o.unpaid, D.o.c, D.o.a, D.o.b]);
  await expect(jobRow(page, D.o.unpaid).locator(".cust-tag", { hasText: "Unpaid" })).toBeVisible();
  const without = answerOf(page, "getCapacityPlan", b => b.includeUnpaid === false);
  await page.getByLabel("Include unpaid orders").uncheck();
  await without;
  await expect(jobRow(page, D.o.unpaid)).toHaveCount(0);
});

// ---- The shop's soonest ship date ------------------------------------------------------------------------------------
test("A shop's Show the soonest ship date: none before the tick; then the cart's line, the planner's day and the note", async ({ page, api, as }) => {
  const cap = D.shop.products[0];
  const shopper = await as(null);
  const addCaps = async (qty) => {
    await shopper.goto(shopUrl(D.shop.subdomain) + "/");
    await expect(shopper.getByRole("heading", { level: 1, name: D.shop.name })).toBeVisible();
    const card = shopper.locator("main").getByRole("heading", { level: 3, name: cap.name, exact: true }).locator("xpath=ancestor::*[.//button[normalize-space()='Add to cart']][1]");
    await card.getByRole("spinbutton").fill(String(qty));
    await card.getByRole("button", { name: "Add to cart" }).click();
  };
  // Off: no line, and no question to the server.
  let asked = 0;
  shopper.on("request", (r) => { if (r.url().endsWith("/api/orders") && actionOf(r) === "estimateShipDate") asked++; });
  await addCaps(5);
  await expect(shopper.locator(".cart-empty")).toHaveCount(0);
  await shopper.waitForTimeout(1200);
  await expect(shopper.locator("#shipEstimate")).toHaveCount(0);
  expect(asked).toBe(0);
  // The server answers nothing for a shop without the tick.
  const off = await shopper.request.post(shopUrl(D.shop.subdomain) + "/api/orders", { data: { action: "estimateShipDate", orgId: D.shop.orgId, items: [{ productId: cap.productId, qty: 5 }] } });
  expect(await off.json()).toEqual({ status: "ok", ok: false });

  // The shop form: tick, Save (a draft), Publish.
  await openAdmin(page, "catalog/orgs/" + D.shop.orgId + "/edit");
  const tick = page.getByLabel("Show the soonest ship date in the cart");
  await expect(tick).not.toBeChecked();
  await tick.check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(/#catalog$/);
  expect((await api("listOrgsAdmin")).orgs.find(o => o.orgId === D.shop.orgId).showShipEstimate).toBe(true);
  const row = page.locator("tr", { hasText: D.shop.orgId });
  // The server's state first: Manage catalog draws the row from the page's old "✓ Published" until it has asked, so
  // "✓ Published" after the click could otherwise be seen before the publish has happened.
  await expect(row).toContainText("Unpublished changes");
  await row.getByRole("button", { name: "Publish" }).click();
  await expect(page.locator("tr", { hasText: D.shop.orgId })).toContainText("✓ Published");

  // What the planner gives for 5 caps on what today's plan leaves free (cleared work only, from today: no blanks
  // needed). 5 caps = 15 people minutes (1 chunk) and 2.5 machine minutes (1 chunk).
  const plan = await api("getCapacityPlan", { startDay: D.today, weeks: 6 });
  const want = estimateShipDate({ plan, resources: plan.resourceList, exceptions: plan.exceptions, settings: plan.settings, today: plan.today, needsBlanks: false,
    cartJobs: [{ id: "cart#1", orderId: "cart", itemId: 1, qty: 5, type: "dtf", runMinutes: null, avgRunMinutes: null, stitchCount: 0, machineSpm: null, heads: 1, dueDate: "", placedAt: "" }] });
  expect(want.shipDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(want.shipDay > D.today).toBe(true);
  expect(["mon", "tue", "wed", "thu", "fri"]).toContain(weekdayOf(want.shipDay));
  const nice = new Date(want.shipDay + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

  // The cart: "Working out a ship date…", then the day and the note.
  const answer = shopper.waitForResponse(r => r.url().endsWith("/api/orders") && actionOf(r.request()) === "estimateShipDate");
  await addCaps(5);
  const est = shopper.locator("#shipEstimate");
  await expect(est).toBeVisible();
  const got = await (await answer).json();
  expect(got).toEqual({ status: "ok", ok: true, shipDay: want.shipDay, note: expect.any(String) });
  await expect(est).toContainText("Soonest ship date: " + nice);
  await expect(est.locator("b")).toHaveText(nice);
  await expect(est.locator(".ship-estimate-note")).toHaveText("This is an estimate — you'll get a firmer date once we accept your order.");
  await expect(est.locator(".ship-estimate-wait")).toHaveCount(0);
});

// ---- Production: reads, can't change -------------------------------------------------------------------------------
test("Production reads the calendar but can't change it; the server refuses its changes", async ({ as }) => {
  const pat = "Example Pat " + TAG, mach = "Machine A " + TAG;
  const p = await as("production");
  await openCalendar(p);
  await expect(gridRow(p, pat)).toBeVisible();
  await expect(gridRow(p, mach)).toBeVisible();
  await expect(capRoot(p).getByRole("button", { name: "+ Add a person" })).toHaveCount(0);
  await expect(capRoot(p).getByRole("button", { name: "+ Add a machine" })).toHaveCount(0);
  await expect(p.locator("#capPage [data-cap-cell]")).toHaveCount(0);
  await expect(capRoot(p)).not.toContainText("Click a day in the calendar above");
  await expect(resRow(p, pat)).toBeVisible();
  await expect(resRow(p, pat).getByRole("button")).toHaveCount(0);
  expect(await cellsOf(resRow(p, pat))).toEqual([pat, "Person", "—", "Every job", "10 h", "10 h", "10 h", "10 h", "10 h", "—", "—"]);
  // A click on a day opens nothing.
  await gridCell(p, pat, 2).click();
  await expect(p.locator(".admin-modal")).toHaveCount(0);
  // Jobs are listed.
  await showEveryJob(p);
  await expect(jobRow(p, D.o.late).locator(".cust-tag", { hasText: "LATE" })).toBeVisible();

  await asApi("production", async (api) => {
    const read = await api("getCapacityPlan", {});
    expect(read.status).toBe(200);
    expect(read.data.jobs.some(j => j.orderId === D.o.late)).toBe(true);
    for (const [action, body] of [
      ["saveCapacityResource", { resource: { kind: "person", name: "Not allowed " + TAG, weekJson: { mon: 60 } } }],
      ["saveCapacityResource", { resource: { id: D.mine[0], name: "Renamed " + TAG } }],
      ["deleteCapacityResource", { id: D.mine[0] }],
      ["setCapacityException", { resourceId: D.mine[0], day: addDays(D.nextMonday, 2), minutes: 0, note: "No" }],
      ["updateCapacitySettings", { capacity: { chunkMinutes: 10 } }],
    ]) {
      const r = await api(action, body);
      expect(r.status, action).toBe(403);
      expect(r.data.status).toBe("error");
    }
  });
  // Nothing changed.
  await withOwner(async (api) => {
    const res = (await api("listCapacityResources")).resources;
    expect(res.find(r => r.id === D.mine[0])).toMatchObject({ name: pat, active: true });
    expect(res.some(r => r.name === "Not allowed " + TAG)).toBe(false);
    expect((await api("getCapacityPlan", { startDay: D.nextMonday })).exceptions.filter(x => x.resourceId === D.mine[0])).toEqual([]);
    expect((await api("getCapacitySettings")).capacity.chunkMinutes).toBe(15);
  });
});

// ---- Removing them -------------------------------------------------------------------------------------------------
test("Remove takes the people and the machine out of the plan", async ({ page, api }) => {
  await openCalendar(page);
  for (const name of ["Example Pat " + TAG, "Example Sam " + TAG, "Machine A " + TAG]) {
    await resRow(page, name).getByRole("button", { name: "Remove" }).click();
    await confirmDialog(page, "Remove");
    await expect(toast(page)).toContainText(name + " removed.");
    await expect(resRow(page, name)).toHaveCount(0);
    await expect(gridRow(page, name)).toHaveCount(0);
  }
  const res = (await api("listCapacityResources")).resources;
  for (const id of D.mine) expect(res.some(r => r.id === id)).toBe(false);
  D.mine = [];
});
