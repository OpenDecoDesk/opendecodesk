// Phase 10: the Shop rate's equipment, people and pay, and home office end to end (public/admin.js renderShopRate,
// shopRateChoices_, shopRateOwnEquipSync_, shopRatePersonSync_, shopRateHomeUpdate_, shopRateWire_, the expense
// categories window's Shared home tick, the Expenses list's Shared home tag and the tax packet's Home office section;
// functions/api/orders.js getShopRate, saveShopRate, saveExpenseCategory, getTaxPacketExtras; functions/_lib/db.js
// getShopRate, homeOfficeBreakdown_, computeShopRate, shopRateExtrasClean_, setShopRate, taxPacketHomeOffice_). What's checked:
//
// - An older saved setting with only "your pay" (ownerPayCents) reads as one person, You, with the hourly worked out.
// - The period select offers the business's years (America/Chicago at 23:30 on New Year's Eve: still the old year).
// - People and pay: typing the yearly pay fills the hourly, typing the hourly fills the yearly, from that person's own
//   hours or the shop's (shown as placeholders); changing the shop's hours moves only the people without their own; a
//   row removed (focus back on Add); a person with no name refused by the server; the result's "+ everyone's pay".
// - Equipment added on the page: a year each while in service, "in expenses" (ticked, not counted), "not in this period"
//   (its years used up the day the period starts; or in service the day after it ends); the server's equipment total;
//   41 years refused.
// - Home office: the business share and its two messages, both methods with their figures and notes, the home's cost
//   rows (a month and a year), a cost row removed, business space over the whole home refused, and the "for the shop rate
//   only" note while unticked. Saved and read back.
// - Shared home expenses: an expense added on the Expenses page in an ordinary category counts in the running costs;
//   the category ticked Shared home in ⚙ categories (the select, the list's tag and note) is then left out of the
//   running costs and counted only through the home office's business share — the period's edges (Dec 31 in, Jan 1 and
//   the Dec 31 before out).
// - Include in the tax packet: the packet's Home office section (lines, totals, Schedule C line 30, the cover's line and
//   contents) for actual costs and the simplified method; unticked, gone (and no homeOffice from the server).
// - Roles: Manager is refused getShopRate and saveShopRate; Back office is refused saveExpenseCategory.
//
// Dates are fixed: the expenses are in 2023 and the browser's clock is 2026-01-01 05:30 UTC (Dec 31, 2025 at 23:30 in
// Chicago, the business's zone here). The spec changes install-wide settings (the shop rate, the time zone), so it is in
// ALONE (playwright.config.mjs) and puts each back in afterAll: the shop rate's stored row exactly as it was.
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { test, expect, openAdmin, navTo, toast, waitIdle, apiContext, callApi } from "../fixtures.mjs";
import { CONFIG, STATE_DIR, REPO } from "../lib/install.mjs";

test.describe.configure({ mode: "serial" });

const ZONE = "America/Chicago";
const NOW = new Date("2026-01-01T05:30:00Z");    // Dec 31, 2025, 23:30 in Chicago
const TAG = crypto.randomBytes(3).toString("hex");
const D = { expenses: [], cats: [] };
const saved = {};

// ---- helpers -----------------------------------------------------------------------------------------------------
const sql = (command) => {
  const r = spawnSync(path.join(REPO, "node_modules", ".bin", "wrangler"), ["d1", "execute", "DB", "--local", "--config", CONFIG, "--persist-to", STATE_DIR, "--command", command, "--json"],
    { cwd: REPO, encoding: "utf8", env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
  if (r.status !== 0) throw new Error("wrangler d1 execute failed: " + (r.stdout || "") + (r.stderr || ""));
  return JSON.parse(r.stdout)[0].results;
};
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const actionOf = (req) => { try { return JSON.parse(req.postData() || "{}").action; } catch (e) { return ""; } };
const bodyOf = (req) => { try { return JSON.parse(req.postData() || "{}"); } catch (e) { return {}; } };
const answerOf = (page, action, pred = () => true) => page.waitForResponse(r => r.url().endsWith("/api/orders") && actionOf(r.request()) === action && pred(bodyOf(r.request())));
const $ = (v) => (v < 0 ? "−$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
async function withOwner(fn) {
  const ctx = await apiContext("owner");
  try { return await fn((action, body, opts) => callApi(ctx, action, body, opts)); } finally { await ctx.dispose(); }
}
async function asApi(role, fn) {
  const ctx = await apiContext(role);
  try { return await fn((action, body = {}) => callApi(ctx, action, body, { allowError: true, withStatus: true })); }
  finally { await ctx.dispose(); }
}

const panel = (page) => page.locator("#srPanel");
const people = (page) => page.locator("#srPeople tr.sr-person");
const equip = (page) => page.locator("#srOwnEquip tr.sr-own");
const homeCosts = (page) => page.locator("#srHomeCosts tr.sr-hcost");
const fixedLines = async (loc) => (await loc.locator(".sr-fixed-line").allInnerTexts()).map(t => t.replace(/\s+/g, " ").trim());
// Opens Finance → Shop rate from the menu (with the browser's clock fixed) and waits for its figures.
async function openShopRate(page) {
  await openAdmin(page, "home");
  const first = answerOf(page, "getShopRate");
  await navTo(page, "Finance", "Shop rate");
  const r = await (await first).json();
  await expect(page).toHaveTitle(/Shop rate/);
  await expect(page.locator("#srPeriod")).toBeVisible();
  return r;
}
// Picks a period: the page works the figures out again and draws itself anew.
async function pickPeriod(page, key) {
  if ((await page.locator("#srPeriod").inputValue()) === key) return;
  const ans = answerOf(page, "getShopRate", b => b.shopRate && b.shopRate.period === key);
  await page.locator("#srPeriod").selectOption(key);
  await ans;
  await waitIdle(page, 100);
}
// Waits for the page's own refresh (getShopRate with the fields as they are) after `act`, matching `pred`.
async function refreshed(page, pred, act) {
  const ans = answerOf(page, "getShopRate", b => !!b.shopRate && pred(b.shopRate));
  await act();
  const r = await ans;
  const d = await r.json();
  await waitIdle(page, 50);
  return d.shopRate;
}
async function saveRate(page) {
  const ans = answerOf(page, "saveShopRate");
  await page.locator("#srSave").click();
  const r = await ans;
  return { status: r.status(), data: await r.json() };
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

// ---- settings and data: put back at the end ------------------------------------------------------------------------
test.afterAll(async () => {
  await withOwner(async (api) => {
    const soft = (action, body) => api(action, body, { allowError: true });
    for (const id of D.expenses) await soft("deleteExpense", { expenseId: id });
    for (const c of D.cats) {
      await soft("saveExpenseCategory", { category: { id: c.id, name: c.name, deductionType: c.deductionType, scheduleCLine: c.scheduleCLine || "", sharedHome: false } });
      await soft("deleteExpenseCategory", { categoryId: c.id });
    }
    if (saved.locale) await soft("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } });
  });
  if (saved.shopRateRow !== undefined) {
    if (saved.shopRateRow === null) sql("DELETE FROM global_settings WHERE key = 'shopRate'");
    else sql("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('shopRate', " + q(saved.shopRateRow) + ")");
  }
});

// ---- The data ------------------------------------------------------------------------------------------------------
test("The data: Chicago business time, an older saved shop rate with only your pay, two categories and expenses at the 2023 edges", async ({ api }) => {
  saved.locale = (await api("getLocaleSettings")).locale;
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: saved.locale.country } });
  const row = sql("SELECT value FROM global_settings WHERE key = 'shopRate'");
  saved.shopRateRow = row.length ? row[0].value : null;
  // A setting saved before phase 10: no people, equipment or home — only the owner's pay ($48,000).
  sql("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('shopRate', " + q(JSON.stringify({ period: "last12", ownerPayCents: 4800000, hoursPerWeek: 40, weeksPerYear: 50, profitPct: 0 })) + ")");
  const old = await api("getShopRate", {});
  expect(old.input.people).toEqual([{ id: "you", name: "You", userId: null, annualPayCents: 4800000, hoursPerWeek: null, weeksPerYear: null }]);

  D.office = { name: "Example Office " + TAG, deductionType: "deductible", scheduleCLine: "18" };
  D.office.id = (await api("saveExpenseCategory", { category: D.office })).id;
  D.home = { name: "Example Home Utilities " + TAG, deductionType: "none", scheduleCLine: "" };
  D.home.id = (await api("saveExpenseCategory", { category: D.home })).id;
  D.cats.push(D.office, D.home);
  const cats = (await api("listExpenseCategories", {})).categories;
  expect(cats.find(c => c.id === D.home.id).sharedHome).toBe(false);

  const add = async (date, description, categoryId, amount) => {
    const { expense } = await api("saveExpense", { expense: { date, description, categoryId, amount, paidPersonally: true } });
    D.expenses.push(expense.id);
    return expense.id;
  };
  D.officeDesc = "Example printer paper " + TAG;
  await add("2023-06-15", D.officeDesc, D.office.id, 600);
  // The home category's expenses just outside 2023: the day after it ends and the day before it starts.
  D.afterDesc = "Example electric Jan 2024 " + TAG;
  D.beforeDesc = "Example electric Dec 2022 " + TAG;
  await add("2024-01-01", D.afterDesc, D.home.id, 999);
  await add("2022-12-31", D.beforeDesc, D.home.id, 777);
});

// ---- The older setting and the period ------------------------------------------------------------------------------
test("An older saved pay reads as one person, You; the period offers the business's years", async ({ page }) => {
  await openShopRate(page);
  // Dec 31, 2025 in Chicago (Jan 1, 2026 in UTC): this year is 2025.
  await expect(page.locator("#srPeriod option")).toHaveText(["Last 12 months", "2025", "2024", "2023"]);
  await pickPeriod(page, "2023");
  await expect(panel(page)).toContainText("2023-01-01 – 2023-12-31");
  await expect(page.locator("#srHours")).toHaveValue("40");
  await expect(page.locator("#srWeeks")).toHaveValue("50");
  await expect(people(page)).toHaveCount(1);
  const you = people(page).first();
  await expect(you.getByLabel("Name")).toHaveValue("You");
  await expect(you.getByLabel("Pay a year in dollars")).toHaveValue("48000");
  await expect(you.getByLabel("Pay an hour in dollars")).toHaveValue("24.00");        // 48,000 ÷ (40 × 50)
  await expect(you.getByLabel("Production hours a week")).toHaveAttribute("placeholder", "40");
  await expect(you.getByLabel("Weeks a year")).toHaveAttribute("placeholder", "50");
  await expect(page.locator("#srResult")).toContainText("+ pay");
  await expect(page.locator("#srResult")).not.toContainText("everyone's pay");
  // Nothing typed for the new parts yet.
  await expect(equip(page)).toHaveCount(0);
  await expect(homeCosts(page)).toHaveCount(0);
  await expect(page.locator("#srHomeShare")).toHaveText("Enter both to see the business share.");
  await expect(page.locator("#srHomeTaxNote")).toBeVisible();
  await expect(page.locator("#srHomeTaxNote")).toHaveText("This is for working out your shop rate only. It isn't added to your tax packet.");
  await expect(page.locator("#srHomeTax")).not.toBeChecked();
  await expect(page.locator("#srHomeSimpleNote")).toBeHidden();
});

// ---- People and pay ------------------------------------------------------------------------------------------------
test("People and pay: yearly fills hourly and hourly fills yearly, from each person's hours; the shop's hours move the others", async ({ page }) => {
  await openShopRate(page);
  await pickPeriod(page, "2023");
  const pat = people(page).first();
  await pat.getByLabel("Name").fill("Pat Example");
  await pat.getByLabel("Pay a year in dollars").fill("50000");
  await expect(pat.getByLabel("Pay an hour in dollars")).toHaveValue("25.00");          // 50,000 ÷ 2,000 h
  // Linked to a user (optional): the choices are the active users, none picked yet.
  const link = pat.getByLabel("Linked user (optional)");
  await expect(link).toHaveValue("");
  await expect(page.locator("#srPanel thead th", { hasText: /^User$/ })).toHaveCount(1);
  D.linkedUser = await link.locator("option").nth(1).getAttribute("value");
  expect(D.linkedUser).toMatch(/^\d+$/);
  await link.selectOption(D.linkedUser);

  // A second person with their own 20 hours a week (weeks left to the shop's 50): typing the hourly fills the yearly.
  await page.locator("#srAddPerson").click();
  await expect(people(page)).toHaveCount(2);
  const sam = people(page).nth(1);
  await expect(sam.getByLabel("Name")).toBeFocused();
  await expect(sam.getByLabel("Pay an hour in dollars")).toHaveAttribute("placeholder", "");
  await sam.getByLabel("Name").fill("Sam Example");
  await sam.getByLabel("Production hours a week").fill("20");
  await expect(sam.getByLabel("Weeks a year")).toHaveAttribute("placeholder", "50");
  await sam.getByLabel("Pay an hour in dollars").fill("30");
  await expect(sam.getByLabel("Pay a year in dollars")).toHaveValue("30000");           // 30 × 20 × 50
  await expect(sam.getByLabel("Pay an hour in dollars")).toHaveValue("30");

  // The shop's hours change: Pat (no hours of their own) gets a new hourly; Sam keeps theirs.
  await page.locator("#srHours").fill("25");
  await expect(pat.getByLabel("Pay an hour in dollars")).toHaveValue("40.00");          // 50,000 ÷ (25 × 50)
  await expect(pat.getByLabel("Production hours a week")).toHaveAttribute("placeholder", "25");
  await expect(sam.getByLabel("Pay an hour in dollars")).toHaveValue("30.00");
  await expect(sam.getByLabel("Pay a year in dollars")).toHaveValue("30000");
  const v = await refreshed(page, s => s.hoursPerWeek === 40, () => page.locator("#srHours").fill("40"));
  await expect(pat.getByLabel("Pay an hour in dollars")).toHaveValue("25.00");
  // The server's figures for the same people.
  expect(v.people.map(p => [p.name, p.annualPay, p.hoursPerWeek, p.weeksPerYear, p.hours, p.hourly])).toEqual([
    ["Pat Example", 50000, null, null, 2000, 25], ["Sam Example", 30000, 20, null, 1000, 30]]);
  expect(v.totalPay).toBe(80000);
  expect(v.ownerPay).toBe(80000);
  expect(v.payPerHour).toBe(40);
  const result = page.locator("#srResult");
  await expect(result).toContainText("+ everyone's pay");
  await expect(result).toContainText("$80,000.00 ÷ 2000 h");
  await expect(result).toContainText("$40.00/hour");

  // A third row added and removed: gone, focus back on + Add a person.
  await page.locator("#srAddPerson").click();
  await expect(people(page)).toHaveCount(3);
  await people(page).nth(2).getByLabel("Name").fill("Example Temp");
  await people(page).nth(2).getByRole("button", { name: "Remove this person" }).click();
  await expect(people(page)).toHaveCount(2);
  await expect(page.locator("#srAddPerson")).toBeFocused();

  // A person with pay and no name: the server refuses the save and says why; nothing is saved.
  await page.locator("#srAddPerson").click();
  await people(page).nth(2).getByLabel("Pay a year in dollars").fill("1000");
  const bad = await saveRate(page);
  expect(bad.status).toBe(400);
  await expect(page.locator("#srError")).toHaveText("Give each person a name (up to 80 characters).");
  await people(page).nth(2).getByRole("button", { name: "Remove this person" }).click();

  const ok = await saveRate(page);
  expect(ok.status).toBe(200);
  await expect(page.locator("#srError")).toHaveText("");
  await expect(toast(page)).toContainText("Shop rate saved: " + $(ok.data.shopRate.rate) + "/hour.");
  expect(ok.data.input.people.map(p => [p.name, p.userId, p.annualPayCents, p.hoursPerWeek, p.weeksPerYear])).toEqual([
    ["Pat Example", Number(D.linkedUser), 5000000, null, null], ["Sam Example", null, 3000000, 20, null]]);
  expect(ok.data.input.ownerPayCents).toBe(8000000);
  expect(ok.data.input.period).toBe("2023");

  // Read back: the page opens on the saved people.
  await openShopRate(page);
  await expect(people(page)).toHaveCount(2);
  await expect(people(page).nth(0).getByLabel("Name")).toHaveValue("Pat Example");
  await expect(people(page).nth(0).getByLabel("Pay an hour in dollars")).toHaveValue("25.00");
  await expect(people(page).nth(0).getByLabel("Linked user (optional)")).toHaveValue(D.linkedUser);
  await expect(people(page).nth(1).getByLabel("Linked user (optional)")).toHaveValue("");
  await expect(people(page).nth(1).getByLabel("Production hours a week")).toHaveValue("20");
  await expect(people(page).nth(1).getByLabel("Weeks a year")).toHaveValue("");
  await expect(people(page).nth(1).getByLabel("Pay an hour in dollars")).toHaveValue("30.00");
});

// ---- Equipment -----------------------------------------------------------------------------------------------------
test("Equipment added here: a year each while in service, in expenses, not in this period; 41 years refused", async ({ page }) => {
  await openShopRate(page);
  await expect(page.locator("#srPeriod")).toHaveValue("2023");
  const rows = [
    // name, cost, in service, years, already in expenses
    ["Example heat press " + TAG, "6000", "2021-07-01", "5", false],    // 2021-07-01 + 5 years: all of 2023 → $1,200 a year
    ["Example cap frame " + TAG, "500", "2022-03-01", "2", true],       // counted from the expenses: listed, not added
    ["Example old press " + TAG, "1000", "2018-01-01", "5", false],     // used up on 2023-01-01, the day the period starts
    ["Example new press " + TAG, "2000", "2024-01-01", "4", false],     // in service the day after the period ends
  ];
  for (const [name, cost, date, years, also] of rows) {
    await page.locator("#srAddEquip").click();
    const tr = equip(page).last();
    await expect(tr.getByLabel("Equipment name")).toBeFocused();
    await expect(tr.getByLabel("Years to spread it over")).toHaveValue("5");
    await expect(tr.getByLabel("In service since")).toHaveValue("2025-12-31");   // today on the business's calendar
    await tr.getByLabel("Equipment name").fill(name);
    await tr.getByLabel("Cost in dollars").fill(cost);
    await tr.getByLabel("In service since").fill(date);
    await tr.getByLabel("Years to spread it over").fill(years);
    if (also) await tr.getByLabel("Already in expenses").check();
  }
  const last = equip(page).nth(3);
  const v = await refreshed(page, s => (s.equipment || []).length === 4 && s.equipment[3].years === 3, () => last.getByLabel("Years to spread it over").fill("3"));
  const perYear = (i) => equip(page).nth(i).locator(".sr-eperyear");
  await expect(perYear(0)).toHaveText("$1,200.00");
  await expect(perYear(1)).toHaveText("in expenses");
  await expect(perYear(2)).toHaveText("not in this period");
  await expect(perYear(3)).toHaveText("not in this period");
  expect(v.equipmentItems.map(e => [e.inService, e.alsoInExpenses, e.perYear, e.counted])).toEqual([
    [true, false, 1200, 1200], [true, true, 250, 0], [false, false, 200, 0], [false, false, 666.67, 0]]);
  // The equipment total: the capital expenses' years (other specs' too) plus only the heat press.
  const fromExpenses = v.equipment.reduce((n, e) => n + Math.round(e.perYear * 100), 0);
  expect(Math.round(v.equipment_total * 100)).toBe(fromExpenses + 120000);
  await expect(page.locator("#srEquipmentTotal")).toHaveText($(v.equipment_total));

  // 41 years: the server refuses; 4 is saved.
  const bad = await refreshed(page, s => s.equipment[3].years === 41, () => last.getByLabel("Years to spread it over").fill("41"));
  expect(bad.equipmentItems[3].years).toBe(40);     // worked out at most 40, but not saved:
  const refused = await saveRate(page);
  expect(refused.status).toBe(400);
  await expect(page.locator("#srError")).toHaveText("Spread each piece of equipment over 1 to 40 years.");
  await last.getByLabel("Years to spread it over").fill("4");
  const ok = await saveRate(page);
  expect(ok.status).toBe(200);
  expect(ok.data.input.equipment.map(e => [e.name, e.costCents, e.inServiceDate, e.years, e.alsoInExpenses])).toEqual(
    rows.map(([name, cost, date, years, also], i) => [name, Number(cost) * 100, date, i === 3 ? 4 : Number(years), also]));

  // Removing a row: gone, focus on + Add equipment.
  await openShopRate(page);
  await expect(equip(page)).toHaveCount(4);
  await expect(equip(page).nth(0).locator(".sr-eperyear")).toHaveText("$1,200.00");
  await expect(equip(page).nth(3).locator(".sr-eperyear")).toHaveText("not in this period");
  await equip(page).nth(3).getByRole("button", { name: "Remove Example new press " + TAG }).click();
  await expect(equip(page)).toHaveCount(3);
  await expect(page.locator("#srAddEquip")).toBeFocused();
  expect((await saveRate(page)).data.input.equipment).toHaveLength(3);
});

// ---- Home office ---------------------------------------------------------------------------------------------------
test("Home office: the business share, the home's costs, actual costs × share and the simplified method", async ({ page }) => {
  await openShopRate(page);
  const share = page.locator("#srHomeShare"), result = page.locator("#srHomeResult");
  await page.locator("#srHomeTotal").fill("2000");
  await expect(share).toHaveText("Business share: 0%");
  await page.locator("#srHomeBiz").fill("2500");
  await expect(share).toHaveText("The business space can't be more than the whole home.");
  await expect(share.locator(".sr-warn")).toBeVisible();
  const over = await saveRate(page);
  expect(over.status).toBe(400);
  await expect(page.locator("#srError")).toHaveText("The business area can't be more than the home's total area.");
  await page.locator("#srHomeBiz").fill("500");
  await expect(share).toHaveText("Business share: 25%");

  // The home's costs: a mortgage a month, insurance a year; a third row added and removed.
  const addCost = async (kind, label, amount, per) => {
    await page.locator("#srAddHomeCost").click();
    const tr = homeCosts(page).last();
    await expect(tr.getByLabel("Kind of cost")).toBeFocused();
    await expect(tr.getByLabel("Per")).toHaveValue("month");
    await tr.getByLabel("Kind of cost").selectOption({ label: kind });
    await tr.getByLabel("What it is").fill(label);
    await tr.getByLabel("Amount in dollars").fill(amount);
    await tr.getByLabel("Per").selectOption({ label: per });
  };
  await addCost("Mortgage (the whole payment)", "Example mortgage", "1500", "a month");
  await addCost("Home insurance", "Example home insurance", "1200", "a year");
  await addCost("HOA fees", "Example dues", "50", "a month");
  await expect(fixedLines(result)).resolves.toEqual(["The home's costs $19,800.00 a year", "Shared home expenses $0.00", "Together $19,800.00",
    "Home office (business share, 25%) $4,950.00 a year · $412.50 a month"]);
  await homeCosts(page).nth(2).getByRole("button", { name: "Remove this cost" }).click();
  await expect(homeCosts(page)).toHaveCount(2);
  await expect(page.locator("#srAddHomeCost")).toBeFocused();
  // Actual costs: (18,000 + 1,200) × 25%.
  const v = await refreshed(page, s => s.home.costs.length === 2 && s.home.businessSqFt === 500, () => homeCosts(page).nth(1).getByLabel("Amount in dollars").fill("1200.00"));
  await expect(fixedLines(result)).resolves.toEqual(["The home's costs $19,200.00 a year", "Shared home expenses $0.00", "Together $19,200.00",
    "Home office (business share, 25%) $4,800.00 a year · $400.00 a month"]);
  await expect(page.locator("#srHomeShared")).toHaveText("None in this period.");
  expect(v.home.costs.map(c => [c.label, c.kind, c.amount, c.per, c.yearly, c.business])).toEqual([
    ["Example mortgage", "mortgage", 1500, "month", 18000, 4500], ["Example home insurance", "insurance", 1200, "year", 1200, 300]]);
  expect([v.home.share, v.home.sharePct, v.home.method, v.home.actual, v.home.simplified, v.home.yearly, v.home.monthly, v.homeOffice]).toEqual([0.25, 25, "actual", 4800, 1500, 4800, 400, 4800]);
  // The running costs carry the home office as a line of its own.
  await expect(fixedLines(page.locator("#srRunningFixed"))).resolves.toEqual(["Home office (business share) — from the Home office section below $4,800.00"]);

  // The IRS simplified method: $5 × 500 sq ft, capped at 300 → $1,500; the note shows and the costs are dimmed.
  const s = await refreshed(page, x => x.home.method === "simplified", () => page.getByRole("radio", { name: "IRS simplified method ($5 per sq ft, up to 300 sq ft)" }).check());
  await expect(page.locator("#srHomeSimpleNote")).toBeVisible();
  await expect(page.locator("#srHomeSimpleNote")).toContainText("it counts $5 for each square foot used for the business, up to 300 sq ft ($1,500 a year).");
  await expect(page.locator("#srHomeActual")).toHaveClass(/sr-dim/);
  await expect(fixedLines(result)).resolves.toEqual(["300 sq ft × $5 (simplified method) $1,500.00 a year", "Home office (business share) $1,500.00 a year · $125.00 a month"]);
  expect([s.home.simplifiedSqFt, s.home.simplified, s.home.yearly, s.homeOffice]).toEqual([300, 1500, 1500, 1500]);
  await expect(fixedLines(page.locator("#srRunningFixed"))).resolves.toEqual(["Home office (business share) — from the Home office section below $1,500.00"]);
  // Under 300 sq ft the simplified method counts every one: 200 × $5.
  await page.locator("#srHomeBiz").fill("200");
  await expect(share).toHaveText("Business share: 10%");
  await expect(fixedLines(result)).resolves.toEqual(["200 sq ft × $5 (simplified method) $1,000.00 a year", "Home office (business share) $1,000.00 a year · $83.33 a month"]);
  await page.locator("#srHomeBiz").fill("500");

  // Back to actual costs; the tax tick hides the note and unticking brings it back. Saved unticked.
  await page.getByRole("radio", { name: "Actual costs × share" }).check();
  await expect(page.locator("#srHomeSimpleNote")).toBeHidden();
  await expect(page.locator("#srHomeActual")).not.toHaveClass(/sr-dim/);
  await page.locator("#srHomeTax").check();
  await expect(page.locator("#srHomeTaxNote")).toBeHidden();
  await page.locator("#srHomeTax").uncheck();
  await expect(page.locator("#srHomeTaxNote")).toBeVisible();
  const ok = await saveRate(page);
  expect(ok.status).toBe(200);
  expect(ok.data.input.home).toEqual({ totalSqFt: 2000, businessSqFt: 500, method: "actual", includeInTaxPacket: false,
    costs: [{ id: expect.any(String), label: "Example mortgage", kind: "mortgage", amountCents: 150000, per: "month" },
      { id: expect.any(String), label: "Example home insurance", kind: "insurance", amountCents: 120000, per: "year" }] });

  // Read back.
  await openShopRate(page);
  await expect(page.locator("#srHomeTotal")).toHaveValue("2000");
  await expect(page.locator("#srHomeBiz")).toHaveValue("500");
  await expect(page.getByRole("radio", { name: "Actual costs × share" })).toBeChecked();
  await expect(homeCosts(page)).toHaveCount(2);
  await expect(homeCosts(page).nth(0).getByLabel("Kind of cost")).toHaveValue("mortgage");
  await expect(homeCosts(page).nth(0).getByLabel("Per")).toHaveValue("month");
  await expect(homeCosts(page).nth(1).getByLabel("Per")).toHaveValue("year");
  await expect(share).toHaveText("Business share: 25%");
  await expect(page.locator("#srHomeTaxNote")).toBeVisible();
});

// ---- Shared home expenses ------------------------------------------------------------------------------------------
test("A shared home category: left out of the running costs and counted only through the home office share", async ({ page }) => {
  // An expense added on the Expenses page, on the last day of 2023, in the home category (not yet shared).
  await openAdmin(page, "home");
  await navTo(page, "Finance", "Expenses");
  await expect(page.locator("#expYear option")).toHaveText(Array.from({ length: 10 }, (_, n) => String(2025 - n)));
  D.inDesc = "Example electric Dec 2023 " + TAG;
  await page.locator("#expDate").fill("2023-12-31");
  await page.locator("#expDesc").fill(D.inDesc);
  await page.locator("#expCat").selectOption({ label: D.home.name + " (not deductible)" });
  await page.locator("#expAmount").fill("400");
  await page.locator("#expPaidFrom").selectOption("personal");
  const saving = answerOf(page, "saveExpense");
  await page.locator("#expSave").click();
  const res = await (await saving).json();
  D.inId = res.expense.id;
  D.expenses.push(D.inId);
  await expect(toast(page)).toContainText("Expense saved.");

  // Not shared yet: an ordinary running cost.
  await openShopRate(page);
  const homeRow = page.locator(`#srRunning tr[data-cat="${D.home.id}"]`);
  await expect(homeRow).toHaveCount(1);
  await expect(homeRow.locator(".sr-counted")).toHaveText("$400.00");
  await expect(page.locator(`#srRunning tr[data-cat="${D.office.id}"] .sr-counted`)).toHaveText("$600.00");
  await expect(page.locator("#srHomeShared")).toHaveText("None in this period.");

  // ⚙ categories: tick Shared home on the home category.
  await openAdmin(page, "expenses");
  await page.locator("#expCatManage").click();
  const win = page.locator(".admin-modal").last();
  await expect(win.getByRole("heading", { name: "Expense categories" })).toBeVisible();
  await expect(win).toContainText("Shared home: a shared home cost (less than 100% business use)");
  const catRow = win.locator(`tr[data-cat-row="${D.home.id}"]`);
  const tick = catRow.getByLabel("Shared home cost (less than 100% business use)");
  await expect(tick).not.toBeChecked();
  await tick.check();
  const saveCat = answerOf(page, "saveExpenseCategory", b => b.category && b.category.id === D.home.id);
  await catRow.locator(`[data-save="${D.home.id}"]`).click();
  const sc = await saveCat;
  expect(bodyOf(sc.request()).category.sharedHome).toBe(true);
  expect((await sc.json()).categories.find(c => c.id === D.home.id).sharedHome).toBe(true);
  await expect(toast(page)).toContainText("Category saved.");
  await expect(win.locator(`tr[data-cat-row="${D.home.id}"]`).getByLabel("Shared home cost (less than 100% business use)")).toBeChecked();
  await expect(win.locator(`tr[data-cat-row="${D.office.id}"]`).getByLabel("Shared home cost (less than 100% business use)")).not.toBeChecked();
  await win.getByRole("button", { name: "Close" }).click();
  await expect(page.locator("#expCat option", { hasText: D.home.name })).toHaveText(D.home.name + " (shared home)");

  // The list for December 2023: the row is tagged, the note explains; the office expense (June) isn't listed.
  await page.locator("#expYear").selectOption("2023");
  await page.locator("#expMonth").selectOption("12");
  const expRow = page.locator(`#expList tr[data-expense-row="${D.inId}"]`);
  await expect(expRow).toBeVisible();
  await expect(expRow.locator(".exp-tag-shared")).toHaveText("Shared home");
  await expect(page.locator("#expList")).toContainText("expenses are shared home costs (less than 100% business use). The Shop rate leaves them out of its running costs and counts only the business share, in its home office section.");
  // June: the office expense, no tag and no note.
  await page.locator("#expMonth").selectOption("06");
  await expect(page.locator("#expList")).toContainText(D.officeDesc);
  await expect(page.locator("#expList .exp-tag-shared")).toHaveCount(0);

  // The Shop rate: the category is gone from the running costs, its 2023 expense listed in the home office only.
  const first = await openShopRate(page);
  await expect(homeRow).toHaveCount(0);
  await expect(page.locator(`#srRunning tr[data-cat="${D.office.id}"] .sr-counted`)).toHaveText("$600.00");
  const v = first.shopRate;
  expect(v.running.some(c => c.categoryId === D.home.id)).toBe(false);
  expect(v.home.shared.map(x => [x.date, x.description, x.category, x.amount, x.business])).toEqual([["2023-12-31", D.inDesc, D.home.name, 400, 100]]);
  const shared = page.locator("#srHomeShared tr");
  await expect(shared).toHaveCount(1);
  await expect(shared.locator("td")).toHaveText(["12/31/2023", D.inDesc + D.home.name, "$400.00", "$100.00"]);
  await expect(page.locator("#srHomeShared")).not.toContainText(D.afterDesc);
  await expect(page.locator("#srHomeShared")).not.toContainText(D.beforeDesc);
  await expect(fixedLines(page.locator("#srHomeResult"))).resolves.toEqual(["The home's costs $19,200.00 a year", "Shared home expenses $400.00", "Together $19,600.00",
    "Home office (business share, 25%) $4,900.00 a year · $408.33 a month"]);
  // Counted once: the running costs are the categories (without the home one) plus the home office's $4,900.
  expect(v.homeOffice).toBe(4900);
  const cats = v.running.filter(c => !c.excluded).reduce((n, c) => n + Math.round(c.amount * 100), 0);
  const extras = v.extras.reduce((n, x) => n + Math.round(x.amount * 100), 0);
  expect(Math.round(v.running_total * 100)).toBe(cats + extras + 490000);
  await expect(page.locator("#srRunningTotal")).toHaveText($(v.running_total));
  await expect(fixedLines(page.locator("#srRunningFixed"))).resolves.toEqual(["Home office (business share) — from the Home office section below $4,900.00"]);

  // Another period (2024): the Jan 1, 2024 expense is that year's, the Dec 31, 2023 one isn't.
  const y24 = await refreshed(page, s => s.period === "2024", () => page.locator("#srPeriod").selectOption("2024"));
  expect(y24.home.shared.map(x => x.description)).toEqual([D.afterDesc]);
  await expect(page.locator("#srHomeShared")).toContainText(D.afterDesc);
  await pickPeriod(page, "2023");
  await expect(page.locator("#srHomeShared")).toContainText(D.inDesc);
});

// ---- The tax packet ------------------------------------------------------------------------------------------------
async function openPacket(page) {
  await openAdmin(page, "home");
  const first = answerOf(page, "getTaxPacketExtras");
  await navTo(page, "Reports", "Tax packet");
  await first;
  const extras = answerOf(page, "getTaxPacketExtras", b => b.dateFrom === "2023-01-01" && b.dateTo === "2023-12-31");
  await page.locator("#tpFrom").fill("2023-01-01");
  await page.locator("#tpTo").fill("2023-12-31");
  const d = await (await extras).json();
  await expect(page.locator("#tpStatus")).not.toHaveText("Loading…");
  await page.locator(".tpSec[value='expenses']").check();
  await page.locator(".tpSec[value='cover']").check();
  const doc = page.frameLocator("#tpPreview");
  await expect(doc.locator("h1").first()).toBeVisible();
  await expect(doc.locator("body")).toContainText("Jan 1, 2023 – Dec 31, 2023");
  return { d, doc };
}
const homeSection = (doc) => doc.locator("section").filter({ has: doc.locator("h1", { hasText: "Home office (business use of home)" }) });
// innerText: the cells apart (the "proposed" mark is written in capitals by the packet's style).
const rowsOf = async (table) => (await table.locator("tr").allInnerTexts()).map(t => t.replace(/\s+/g, " ").trim());

test("Include in the tax packet: the Home office section for both methods; unticked, it's gone", async ({ page }) => {
  // Ticked and saved on the Shop rate.
  await openShopRate(page);
  await page.locator("#srHomeTax").check();
  await expect(page.locator("#srHomeTaxNote")).toBeHidden();
  const saved1 = await saveRate(page);
  expect(saved1.data.input.home.includeInTaxPacket).toBe(true);

  let { d, doc } = await openPacket(page);
  expect(d.homeOffice).toMatchObject({ method: "actual", share: 0.25, sharePct: 25, sqFt: { total: 2000, business: 500, simplified: 300 },
    yearlyCents: 490000, actualCents: 490000, simplifiedCents: 150000, totalYearlyCents: 1960000, scheduleCLine: "30", scheduleCLabel: "Business use of home" });
  expect(d.homeOffice.lines).toEqual([
    { label: "Example mortgage", kind: "mortgage", yearlyCents: 1800000, businessCents: 450000 },
    { label: "Example home insurance", kind: "insurance", yearlyCents: 120000, businessCents: 30000 },
    { label: D.home.name, kind: "sharedExpenses", count: 1, yearlyCents: 40000, businessCents: 10000 }]);
  const sec = homeSection(doc);
  await expect(sec).toHaveCount(1);
  const tables = sec.locator("table");
  await expect(tables).toHaveCount(3);
  expect(await rowsOf(tables.nth(0))).toEqual(["", "Method Actual costs × the business share", "Whole home 2,000 sq ft", "Used only for the business 500 sq ft", "Business share 25%"]);
  await expect(sec.locator("h3")).toHaveText("The home's costs for the year");
  expect(await rowsOf(tables.nth(1))).toEqual(["What A year Business share", "Example mortgage $18,000.00 $4,500.00", "Example home insurance $1,200.00 $300.00",
    D.home.name + " $400.00 $100.00", "Total $19,600.00 $4,900.00"]);
  expect(await rowsOf(tables.nth(2))).toEqual(["Line Amount", "30 Expenses for business use of the home PROPOSED $4,900.00"]);
  // The cover: the line in the totals at a glance, and "home office" in the contents.
  await expect(doc.locator("body")).toContainText("Business use of home (Schedule C line 30) proposed");
  await expect(doc.locator("ol li", { hasText: "Expenses by Schedule C line" })).toHaveText("Expenses by Schedule C line; home office");
  // Without the Expenses section ticked, no Home office either.
  await page.locator(".tpSec[value='expenses']").uncheck();
  await expect(homeSection(doc)).toHaveCount(0);
  await page.locator(".tpSec[value='expenses']").check();
  await expect(homeSection(doc)).toHaveCount(1);

  // The simplified method: no costs table, line 30 is $1,500.
  await openShopRate(page);
  await page.getByRole("radio", { name: "IRS simplified method ($5 per sq ft, up to 300 sq ft)" }).check();
  expect((await saveRate(page)).data.input.home.method).toBe("simplified");
  ({ d, doc } = await openPacket(page));
  expect([d.homeOffice.method, d.homeOffice.yearlyCents]).toEqual(["simplified", 150000]);
  const sec2 = homeSection(doc);
  await expect(sec2.locator("table")).toHaveCount(2);
  await expect(sec2.locator("h3")).toHaveCount(0);
  expect(await rowsOf(sec2.locator("table").nth(0))).toContain("Method Simplified method ($5 per sq ft, up to 300 sq ft)");
  expect(await rowsOf(sec2.locator("table").nth(1))).toEqual(["Line Amount", "30 Expenses for business use of the home PROPOSED $1,500.00"]);

  // Unticked (back to actual costs): the packet has no Home office, and the server sends none.
  await openShopRate(page);
  await page.getByRole("radio", { name: "Actual costs × share" }).check();
  await page.locator("#srHomeTax").uncheck();
  await expect(page.locator("#srHomeTaxNote")).toBeVisible();
  const saved2 = await saveRate(page);
  expect([saved2.data.input.home.includeInTaxPacket, saved2.data.input.home.method]).toEqual([false, "actual"]);
  ({ d, doc } = await openPacket(page));
  expect("homeOffice" in d).toBe(false);
  await expect(homeSection(doc)).toHaveCount(0);
  await expect(doc.locator("body")).not.toContainText("Business use of home (Schedule C line 30)");
  await expect(doc.locator("ol li", { hasText: "Expenses by Schedule C line" })).toHaveText("Expenses by Schedule C line");
});

// ---- Roles ---------------------------------------------------------------------------------------------------------
test("Roles: Manager can't read or save the Shop rate; Back office can't mark a category shared home", async () => {
  await asApi("manager", async (call) => {
    const get = await call("getShopRate", {});
    expect(get.status).toBe(403);
    expect(get.data.status).toBe("error");
    const put = await call("saveShopRate", { shopRate: { hoursPerWeek: 40, weeksPerYear: 50, home: { totalSqFt: 100, businessSqFt: 50, includeInTaxPacket: true } } });
    expect(put.status).toBe(403);
  });
  await asApi("staff", async (call) => {
    const r = await call("saveExpenseCategory", { category: { id: D.office.id, name: D.office.name, deductionType: "deductible", scheduleCLine: "18", sharedHome: true } });
    expect(r.status).toBe(403);
  });
  // Nothing changed: the home is as the owner saved it, the office category still not shared.
  await withOwner(async (api) => {
    const s = await api("getShopRate", {});
    expect([s.input.home.totalSqFt, s.input.home.businessSqFt, s.input.home.includeInTaxPacket]).toEqual([2000, 500, false]);
    expect((await api("listExpenseCategories", {})).categories.find(c => c.id === D.office.id).sharedHome).toBe(false);
  });
});
