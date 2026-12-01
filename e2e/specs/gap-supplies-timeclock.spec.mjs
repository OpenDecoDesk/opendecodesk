// Supplies stock and the Time clock (phase 9, migrations/0122), end to end through the pages:
//   - Inventory → Supplies as the owner: a new supply (its checks), Receive at a cost (the average cost follows), Count,
//     Adjust (a reason is needed), the history and Void; "How supplies are used" (the rules, their checks, a product's own
//     rule beating the type's).
//   - Global settings → Features: the Time clock switched on; Users: Production's hourly rate.
//   - Production clocks in from the menu bar, starts and finishes embroidery pieces on the Run order (job time opens and
//     closes with them, the backing goes down by the rules), and clocks out with a job still running (it is stopped too).
//   - Production and Back office on Supplies: no costs, Receive at the average cost, Count; no Timesheets; the server's
//     refusals. Back office clocks in and out.
//   - Settings → Timesheets: the entries fixed to a Chicago evening (the business's clock, one business day across the
//     UTC date line), the sheet per person and day, labor at the rate, the checks, Void, CSV.
//   - The order window's Profit box: Labor and Supplies; with the Time clock off, labor isn't counted.
//   - Both switched off: no clock, no pages, refused actions; a piece made then uses no supplies and records no time.
// It changes install-wide settings (the features, the time zone, the usage rules, a user's rate), so it is in ALONE
// (e2e/playwright.config.mjs) and puts every one back in afterAll, voiding the time it recorded.
import { test, expect, openAdmin, navTo, toast, confirmDialog, callApi, apiContext, uniq, waitIdle, readCredentials, orderAction } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";
import fs from "node:fs";

test.describe.configure({ mode: "serial" });

const ZONE = "America/Chicago";
const DAY = "2026-03-10";                     // a fixed Tuesday (Chicago is on daylight time: UTC−5)
const NO_ROLE = "Your role can't do this. Ask an admin.";
const OFF = (label) => `${label} is turned off. Turn it on under Settings → Global settings → Features.`;

const saved = {};                              // the install as found
const S = { supplyIds: [], timeIds: new Set() };   // what the tests share

const tryApi = (ctx, action, body) => callApi(ctx, action, body, { allowError: true, withStatus: true });
const usersApi = (ctx, action, body) => callApi(ctx, action, body, { path: "/api/admin-users" });
const clockBtn = (page) => page.locator("#adminNav .admin-nav-row .admin-nav-clock-btn");
const supRow = (page, name) => page.locator("#supBody tbody tr", { hasText: name });
const dialog = (page, name) => page.getByRole("dialog", { name });
const saveGlobal = async (page) => {
  await page.getByRole("button", { name: "Save global settings" }).click();
  await expect(toast(page)).toContainText("Global settings saved.");
};
const featureBox = (page, key) => page.locator(`#gFeatRow-${key} .gFeature`);
// An order's 💰 Payments window from its shop's Orders page.
async function paymentsOf(page, orgId, orderId, placedAt) {
  await openAdmin(page, "orders/" + orgId);
  await page.evaluate(([o, i, d]) => openOrderFromDashboard_(o, i, d), [orgId, orderId, placedAt]);
  const row = page.locator(`tr[data-order="${orderId}"]`).first();
  await expect(row).toBeVisible();
  await orderAction(page, row.locator("td[data-action-td]"), "💰 Payments…", "💰 Payments");
  await expect(page.locator("#pmContent")).toContainText("Amount due");
  return page.locator("#pmContent #pmProfit");
}
// One embroidery piece on the Run order: pick the machine, Start job, Mark piece done, Done.
const runCard = (page, orderId, product) => page.locator(`.run-job-card[data-ro-order="${orderId}"]`, { hasText: product });
async function startPiece(page, orderId, product) {
  // The Run order's type filter is saved on the account (it follows the person): another spec may have left this
  // shared Production account on one type, so show every type first.
  const all = page.locator(".ro-filter", { hasText: "All" }).first();
  if (await all.count() && (await all.getAttribute("aria-pressed")) !== "true") await all.click();
  const card = runCard(page, orderId, product);
  await expect(card).toHaveCount(1);
  const machineBox = card.getByRole("combobox", { name: "Machine" });
  await machineBox.selectOption(await machineBox.locator("option", { hasText: S.machine }).getAttribute("value"));
  await card.getByRole("button", { name: "Start job" }).click();
  await expect(toast(page)).toContainText("Started on " + S.machine + ".");
  await expect(runCard(page, orderId, product)).toContainText("Running on " + S.machine);
}
async function finishPiece(page, orderId, product) {
  await runCard(page, orderId, product).getByRole("button", { name: "Mark piece done" }).click();
  const finish = dialog(page, "Finish job");
  await expect(finish).toContainText("Run time:");
  await finish.locator("#rfDone").click();
  await expect(finish).toHaveCount(0);
  await expect(runCard(page, orderId, product)).toHaveCount(0);
}
const supplyNow = async (api) => (await api("listSupplies", { includeInactive: true })).supplies.find(s => s.id === S.supplyId);

test.beforeAll(async ({ api }) => {
  const f = (await api("getFeatures")).features;
  saved.features = { timeClock: f.timeClock === true, supplies: f.supplies !== false };
  saved.locale = (await api("getLocaleSettings")).locale;
  saved.usage = (await api("listSupplyUsage")).usage;
  const ctx = await apiContext("owner");
  const users = (await usersApi(ctx, "list")).users;
  await ctx.dispose();
  const creds = readCredentials().users;
  S.prod = users.find(u => u.email === creds.production.email);
  S.staff = users.find(u => u.email === creds.staff.email);
  saved.prodRate = S.prod.hourlyRateCents ?? null;
  // The business's clock for the whole spec: Chicago.
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: saved.locale.country } });
  // A shop with two embroidered caps (no blank, no design: embroidery by default), a machine to run them on.
  S.shop = await makeShop(api, { prefix: "sup", products: [
    { name: uniq("Backing Cap"), price: 18, type: "cap", idPrefix: "capa", extra: { noBlankNeeded: true } },
    { name: uniq("Heavy Cap"), price: 22, type: "cap", idPrefix: "capb", extra: { noBlankNeeded: true } }] });
  [S.capA, S.capB] = S.shop.products;
  S.machine = uniq("Machine A");
  await api("saveMachine", { machine: { name: S.machine, needleCount: 2 } });
});

test.afterAll(async () => {
  const api = await apiContext("owner");
  const call = (a, b) => callApi(api, a, b, { allowError: true });
  try {
    // Whoever this spec clocked in is clocked out (the Time clock must be on for that), and its time is voided.
    await call("updateFeatures", { features: { timeClock: true } });
    for (const role of ["production", "staff"]) {
      const c = await apiContext(role);
      await callApi(c, "clockOut", {}, { allowError: true });
      await c.dispose();
    }
    const entries = ((await call("listTimeEntries", { from: "2026-01-01", to: "2026-12-31" })) || {}).entries || [];
    for (const e of entries) if (!e.voidedAt && (S.timeIds.has(e.id) || [S.prod && S.prod.id, S.staff && S.staff.id].includes(e.userId))) await call("voidTimeEntry", { id: e.id });
    if (saved.usage) await call("saveSupplyUsage", { rows: saved.usage.map(u => ({ supplyId: u.supplyId, decorationType: u.decorationType, productId: u.productId, perPiece: u.perPiece, per1000Stitches: u.per1000Stitches })) });
    await call("updateFeatures", { features: { supplies: true } });
    const sup = ((await call("listSupplies", { includeInactive: true })) || {}).supplies || [];
    for (const s of sup) if (S.supplyIds.includes(s.id)) await call("saveSupply", { supply: { id: s.id, name: s.name, kind: s.kind, unit: s.unit, reorderLevel: s.reorderLevel, note: s.note, active: 0 } });
    if (saved.features) await call("updateFeatures", { features: saved.features });
    if (S.prod) await callApi(api, "update", { id: S.prod.id, name: S.prod.name, email: S.prod.email, hourlyRateCents: saved.prodRate }, { path: "/api/admin-users", allowError: true });
    if (saved.locale) await call("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } });
  } finally { await api.dispose(); }
});

// ---- Supplies ---------------------------------------------------------------------------------------------------
test("Inventory → Supplies: a new supply, Receive at a cost (the average follows), Count, Adjust with a reason, the history and Void", async ({ page, api }) => {
  test.setTimeout(120_000);
  S.supply = uniq("Cut-away backing");
  await openAdmin(page, "home");
  await navTo(page, "Inventory", "Supplies");
  await expect(page).toHaveTitle(/Supplies/);
  await expect(page.locator("#supUsage")).not.toContainText("Loading…");

  // New supply: a name is needed; then it starts at zero, at or under its reorder level (Low).
  await page.getByRole("button", { name: "+ New supply" }).click();
  let dlg = dialog(page, "New supply");
  await expect(dlg).toContainText("Start it at zero");
  await dlg.getByRole("button", { name: "Add supply" }).click();
  await expect(dlg.locator("#supFErr")).toHaveText("Give the supply a name.");
  await dlg.getByLabel("Name").fill(S.supply);
  await dlg.getByLabel("Kind").selectOption({ label: "Backing" });
  await dlg.getByLabel("Unit").fill("yard");
  await dlg.getByLabel("Reorder at (optional)").fill("-1");
  await dlg.getByRole("button", { name: "Add supply" }).click();
  await expect(dlg.locator("#supFErr")).toHaveText("Reorder at is a number of 0 or more, or blank.");
  await dlg.getByLabel("Reorder at (optional)").fill("5");
  await dlg.getByRole("button", { name: "Add supply" }).click();
  await expect(toast(page)).toContainText(S.supply + " added.");
  await expect(dlg).toHaveCount(0);
  const s0 = (await api("listSupplies")).supplies.find(s => s.name === S.supply);
  expect(s0).toMatchObject({ kind: "backing", unit: "yard", quantity: 0, reorderLevel: 5, avgCostCents: 0, active: true, low: true });
  S.supplyId = s0.id; S.supplyIds.push(s0.id);
  let row = supRow(page, S.supply);
  await expect(row.locator("td")).toHaveText([new RegExp("^" + S.supply + " Low$"), "Backing", "0 yard", "5", /^\$0\.00\s*per yard$/, /Receive/]);
  await expect(page.locator("#supTotals")).toContainText(S.supply);   // Running low names it

  // Blanks to order lists it under "Supplies running low": 0 yard on hand, reorder at 5 yard, buy 5 yard; a link to Supplies.
  await openAdmin(page, "blankorder");
  const low = page.locator("#btoSuppliesLow");
  await expect(low.getByRole("heading", { name: "Supplies running low" })).toBeVisible();
  await expect(low.locator("tr.bto-supply", { hasText: S.supply }).locator("td")).toHaveText([S.supply, "Backing", "0 yard", "5 yard", "5 yard"]);
  await expect(low.locator('a[href="#supplies"]')).toBeVisible();
  await low.locator('a[href="#supplies"]').click();
  await expect(page).toHaveTitle(/Supplies/);
  await expect(page.locator("#supUsage")).not.toContainText("Loading…");
  await waitIdle(page);

  // Receive: more than 0, and a cost in dollars and cents.
  const receive = async (n, cost) => {
    await supRow(page, S.supply).getByRole("button", { name: "Receive" }).click();
    const d = dialog(page, "Receive — " + S.supply);
    await expect(d).toContainText("The average cost per yard becomes");
    await d.getByLabel("Quantity received (yard)").fill(String(n));
    await d.getByLabel("Total cost ($)").fill(cost);
    await d.getByRole("button", { name: "Receive" }).click();
    return d;
  };
  dlg = await receive(0, "25");
  await expect(dlg.locator("#supMErr")).toHaveText("The quantity received is more than 0.");
  await dlg.getByLabel("Quantity received (yard)").fill("10");
  await dlg.getByLabel("Total cost ($)").fill("25.999");
  await dlg.getByRole("button", { name: "Receive" }).click();
  await expect(dlg.locator("#supMErr")).toHaveText("The total cost is dollars and cents, like 42.50.");
  await dlg.getByLabel("Total cost ($)").fill("25.00");
  await dlg.getByRole("button", { name: "Receive" }).click();
  await expect(toast(page)).toContainText("Received.");
  await expect(dlg).toHaveCount(0);
  row = supRow(page, S.supply);
  await expect(row.locator("td").nth(0)).toHaveText(S.supply);         // no longer Low
  await expect(row.locator("td").nth(2)).toHaveText("10 yard");
  await expect(row.locator("td").nth(4)).toHaveText(/^\$2\.50/);
  // A second receipt: (10 × $2.50 + $35.00) ÷ 20 = $3.00 a yard.
  await receive(10, "35");
  await expect(toast(page)).toContainText("Received.");
  await expect(supRow(page, S.supply).locator("td").nth(2)).toHaveText("20 yard");
  await expect(supRow(page, S.supply).locator("td").nth(4)).toHaveText(/^\$3\.00/);
  expect(await supplyNow(api)).toMatchObject({ quantity: 20, avgCostCents: 300 });

  // Count: 0 or more; the difference is recorded.
  await supRow(page, S.supply).getByRole("button", { name: "Count" }).click();
  dlg = dialog(page, "Count — " + S.supply);
  await expect(dlg).toContainText("In stock now: 20 yard.");
  await dlg.getByLabel("Counted (yard)").fill("-1");
  await dlg.getByRole("button", { name: "Save count" }).click();
  await expect(dlg.locator("#supMErr")).toHaveText("What you counted is 0 or more.");
  await dlg.getByLabel("Counted (yard)").fill("18");
  await dlg.getByLabel("Note (optional)").fill("Shelf count");
  await dlg.getByRole("button", { name: "Save count" }).click();
  await expect(toast(page)).toContainText("Count saved.");
  await expect(supRow(page, S.supply).locator("td").nth(2)).toHaveText("18 yard");

  // Adjust: a change that isn't 0, and a reason.
  await supRow(page, S.supply).getByRole("button", { name: "Adjust" }).click();
  dlg = dialog(page, "Adjust — " + S.supply);
  await dlg.getByLabel("Change (yard)").fill("0");
  await dlg.getByRole("button", { name: "Adjust" }).click();
  await expect(dlg.locator("#supMErr")).toHaveText("Type the change, like 5 or -3.");
  await dlg.getByLabel("Change (yard)").fill("-2");
  await dlg.getByRole("button", { name: "Adjust" }).click();
  await expect(dlg.locator("#supMErr")).toHaveText("Say why in the note.");
  await dlg.getByLabel("Note (why)").fill("Damaged roll");
  await dlg.getByRole("button", { name: "Adjust" }).click();
  await expect(toast(page)).toContainText("Adjusted.");
  await expect(supRow(page, S.supply).locator("td").nth(2)).toHaveText("16 yard");

  // The history, newest first, with each unit cost; voiding the adjustment puts the 2 yards back.
  await supRow(page, S.supply).getByRole("button", { name: "History" }).click();
  dlg = dialog(page, "History — " + S.supply);
  const hist = dlg.locator("tbody tr");
  await expect(hist).toHaveCount(4);
  await expect(dlg.locator("thead th")).toHaveText(["When", "What", "Qty", "Unit cost", "Order", "Note", "By", ""]);
  await expect(hist.nth(0).locator("td").nth(1)).toHaveText("Adjusted");
  await expect(hist.nth(0).locator("td").nth(2)).toHaveText("−2");
  await expect(hist.nth(0).locator("td").nth(5)).toHaveText("Damaged roll");
  await expect(hist.nth(1).locator("td").nth(1)).toHaveText("Counted");
  await expect(hist.nth(1).locator("td").nth(2)).toHaveText("−2");
  await expect(hist.nth(2).locator("td").nth(1)).toHaveText("Received");
  await expect(hist.nth(2).locator("td").nth(2)).toHaveText("+10");
  await expect(hist.nth(2).locator("td").nth(3)).toHaveText("$3.50");
  await expect(hist.nth(3).locator("td").nth(3)).toHaveText("$2.50");
  await hist.nth(0).getByRole("button", { name: "Void" }).click();
  await confirmDialog(page, "Void");
  await expect(toast(page)).toContainText("Voided.");
  await expect(hist.nth(0).locator("td").nth(1)).toHaveText("Adjusted Void");
  await expect(hist.nth(0).getByRole("button", { name: "Void" })).toHaveCount(0);
  await dlg.getByRole("button", { name: "Close" }).click();
  await expect(supRow(page, S.supply).locator("td").nth(2)).toHaveText("18 yard");

  // The server's own checks (the page checks first).
  const ctx = await apiContext("owner");
  try {
    const mv = (await api("listSupplyMovements", { supplyId: S.supplyId })).movements;
    expect(mv.map(m => [m.kind, m.qty, m.unitCostCents, !!m.voidedAt])).toEqual([["adjust", -2, 300, true], ["count", -2, 300, false], ["purchase", 10, 350, false], ["purchase", 10, 250, false]]);
    expect(mv[0].note).toMatch(/^Damaged roll \(voided by .+\)$/);
    expect(await tryApi(ctx, "voidSupplyMovement", { id: mv[0].id })).toMatchObject({ status: 400, data: { message: "That movement is already voided." } });
    expect(await tryApi(ctx, "adjustSupply", { supplyId: S.supplyId, qty: 1 })).toMatchObject({ status: 400, data: { message: "Say why in the note." } });
    expect(await tryApi(ctx, "receiveSupply", { supplyId: S.supplyId, qty: 0 })).toMatchObject({ status: 400, data: { message: "Enter how many came in (more than 0)." } });
    expect(await tryApi(ctx, "receiveSupply", { supplyId: S.supplyId, qty: 1, totalCostCents: 1.5 })).toMatchObject({ status: 400, data: { message: "The total cost must be $0 or more, in cents." } });
    expect(await tryApi(ctx, "countSupply", { supplyId: S.supplyId, counted: "" })).toMatchObject({ status: 400, data: { message: "Enter the count (0 or more)." } });
    expect(await tryApi(ctx, "saveSupply", { supply: { name: "x".repeat(81) } })).toMatchObject({ status: 400, data: { message: "A supply's name is 80 characters at most." } });
    expect(await tryApi(ctx, "saveSupply", { supply: { name: "Example ink", kind: "glitter" } })).toMatchObject({ status: 400, data: { message: "Choose what kind of supply it is." } });
    expect((await api("listSupplies")).supplies.find(s => s.name === "Example ink")).toBeUndefined();
  } finally { await ctx.dispose(); }
  expect(await supplyNow(api)).toMatchObject({ quantity: 18, avgCostCents: 300 });

  // A second supply, renamed and then no longer used: hidden unless asked for, kept with its (empty) history.
  const other = uniq("Example bobbins"), renamed = other.replace("Example", "Prewound");
  await page.getByRole("button", { name: "+ New supply" }).click();
  dlg = dialog(page, "New supply");
  await dlg.getByLabel("Name").fill(other);
  await dlg.getByLabel("Kind").selectOption({ label: "Bobbins" });
  await dlg.getByRole("button", { name: "Add supply" }).click();
  await expect(toast(page)).toContainText(other + " added.");
  await expect(supRow(page, other).locator("td").nth(1)).toHaveText("Bobbins");
  await expect(supRow(page, other).locator("td").nth(2)).toHaveText("0 each");
  await expect(supRow(page, other).locator("td").nth(3)).toHaveText("—");
  S.supplyIds.push((await api("listSupplies")).supplies.find(s => s.name === other).id);
  await supRow(page, other).getByRole("button", { name: "History" }).click();
  await expect(dialog(page, "History — " + other)).toContainText("Nothing has moved yet.");
  await dialog(page, "History — " + other).getByRole("button", { name: "Close" }).click();
  await supRow(page, other).getByRole("button", { name: "Edit" }).click();
  dlg = dialog(page, "Edit " + other);
  await expect(dlg.getByLabel("Name")).toHaveValue(other);
  await dlg.getByLabel("Name").fill(renamed);
  await expect(dlg.locator("#supFActive")).toBeChecked();
  await dlg.locator("#supFActive").uncheck();
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(toast(page)).toContainText(renamed + " saved.");
  await expect(supRow(page, renamed)).toHaveCount(0);
  await page.getByLabel("Show ones no longer used").check();
  await expect(supRow(page, renamed).locator("td").nth(0)).toHaveText(renamed + " Not used");
  await expect(supRow(page, renamed).getByRole("button")).toHaveText(["History", "Edit"]);
  expect((await api("listSupplies")).supplies.some(s => s.name === renamed)).toBe(false);
  expect((await api("listSupplies", { includeInactive: true })).supplies.find(s => s.name === renamed)).toMatchObject({ kind: "bobbin", active: false });
  await page.getByLabel("Show ones no longer used").uncheck();
});

test("How supplies are used: the rules are checked, saved and listed; a product's own rule is kept beside the type's", async ({ page, api }) => {
  await openAdmin(page, "supplies");
  const box = page.locator("#supUsage");
  await expect(box).not.toContainText("Loading…");
  const before = await box.locator("tbody tr").count();
  const save = box.getByRole("button", { name: "Save rules" });
  await expect(save).toBeDisabled();

  // Rule 1: the backing, embroidery, any product, half a yard a piece.
  await box.getByRole("button", { name: "+ Add a rule" }).click();
  let r = box.locator("tbody tr").nth(before);
  await r.locator('select[data-f="supplyId"]').selectOption({ label: S.supply + " (yard)" });
  await r.locator('select[data-f="decorationType"]').selectOption({ label: "Embroidery" });
  await expect(r.locator('input[data-f="per1000Stitches"]')).toBeEnabled();
  await r.locator('input[data-f="perPiece"]').fill("0.5");
  await expect(save).toBeEnabled();
  // Rule 2: the same backing, any type, only the heavy cap — 1.25 a piece.
  await box.getByRole("button", { name: "+ Add a rule" }).click();
  r = box.locator("tbody tr").nth(before + 1);
  await r.locator('select[data-f="supplyId"]').selectOption({ label: S.supply + " (yard)" });
  await r.locator('input[data-f="productId"]').fill(S.capB.productId);
  await r.locator('input[data-f="perPiece"]').fill("");
  await save.click();
  await expect(box.locator("#supUErr")).toHaveText(`Rule ${before + 2}: give an amount per piece or per 1,000 stitches (or remove the rule).`);
  await r.locator('input[data-f="perPiece"]').fill("1.2345");
  await save.click();
  await expect(box.locator("#supUErr")).toHaveText(`Rule ${before + 2}: amounts are numbers of 0 or more (up to 3 decimals).`);
  // A third rule the same as the first: the server refuses it, nothing is saved.
  await r.locator('input[data-f="perPiece"]').fill("1.25");
  await box.getByRole("button", { name: "+ Add a rule" }).click();
  r = box.locator("tbody tr").nth(before + 2);
  await r.locator('select[data-f="supplyId"]').selectOption({ label: S.supply + " (yard)" });
  await r.locator('select[data-f="decorationType"]').selectOption({ label: "Embroidery" });
  await r.locator('input[data-f="perPiece"]').fill("2");
  await save.click();
  await expect(box.locator("#supUErr")).toHaveText(`Rule ${before + 3}: that supply already has a rule for this type and product.`);
  expect((await api("listSupplyUsage")).usage).toHaveLength(before);
  // A type that isn't embroidery has no stitches: its per-1,000 box is shut. Then the third rule is removed.
  await r.locator('select[data-f="decorationType"]').selectOption({ label: "DTF transfer" });
  await expect(box.locator("tbody tr").nth(before + 2).locator('input[data-f="per1000Stitches"]')).toBeDisabled();
  await box.locator("tbody tr").nth(before + 2).getByRole("button", { name: "Remove" }).click();
  await expect(box.locator("tbody tr")).toHaveCount(before + 2);
  await save.click();
  await expect(toast(page)).toContainText("Rules saved. Pieces made from now on use them.");
  await expect(save).toBeDisabled();

  const mine = (await api("listSupplyUsage")).usage.filter(u => u.supplyId === S.supplyId);
  expect(mine.map(u => [u.decorationType, u.productId, u.perPiece, u.per1000Stitches]).sort()).toEqual([["", S.capB.productId, 1.25, 0], ["embroidery", "", 0.5, 0]]);
  // Opened again, the page lists them as saved.
  await openAdmin(page, "supplies");
  const rows = page.locator("#supUsage tbody tr").filter({ has: page.locator('select[data-f="supplyId"] option:checked', { hasText: S.supply }) });
  await expect(rows).toHaveCount(2);
  // The server's check of a stitch rule on a type without stitches.
  const ctx = await apiContext("owner");
  try {
    const all = (await api("listSupplyUsage")).usage.map(u => ({ supplyId: u.supplyId, decorationType: u.decorationType, productId: u.productId, perPiece: u.perPiece, per1000Stitches: u.per1000Stitches }));
    expect(await tryApi(ctx, "saveSupplyUsage", { rows: all.concat([{ supplyId: S.supplyId, decorationType: "dtf", perPiece: 0, per1000Stitches: 1 }]) }))
      .toMatchObject({ status: 400, data: { message: `Rule ${all.length + 1}: only embroidery has stitches — use per piece.` } });
    expect(await tryApi(ctx, "saveSupplyUsage", { rows: "all" })).toMatchObject({ status: 400, data: { message: "The rows must be a list." } });
  } finally { await ctx.dispose(); }
});

// ---- The Time clock ---------------------------------------------------------------------------------------------
test("the Time clock starts off: no clock in the menu, Timesheets off, the server refuses; switched on in Global settings, the Clock in button appears", async ({ page, api }) => {
  expect(saved.features.timeClock).toBe(false);
  const ctx = await apiContext("production");
  try {
    expect(await tryApi(ctx, "clockIn", {})).toMatchObject({ status: 403, data: { feature: "timeClock", message: OFF("Time clock") } });
  } finally { await ctx.dispose(); }
  await openAdmin(page, "timesheets");
  await expect(page.locator("#featureOffPanel")).toHaveAttribute("data-feature", "timeClock");
  await expect(page.locator("#featureOffPanel")).toContainText("Time clock is turned off.");
  await expect(clockBtn(page)).toHaveCount(0);

  await openAdmin(page, "settings");
  await expect(page.locator("#gFeatRow-timeClock")).toContainText("Time clock");
  await expect(featureBox(page, "timeClock")).not.toBeChecked();
  await featureBox(page, "timeClock").check();
  await saveGlobal(page);
  expect((await api("getFeatures")).features.timeClock).toBe(true);
  await openAdmin(page, "home");
  await expect(clockBtn(page)).toHaveText("Clock in");
  // Timesheets is in Settings now, and opens on this week.
  await navTo(page, "Settings", "Timesheets");
  await expect(page).toHaveTitle(/Timesheets/);
  await expect(page.locator(".ts-off")).toHaveCount(0);
});

test("Users: Production's hourly rate is set on their row (the page checks it; the server keeps it)", async ({ page }) => {
  await openAdmin(page, "users");
  const row = page.locator("#usersTable tr", { hasText: S.prod.email });
  await row.getByRole("button", { name: "Edit" }).click();
  await expect(page.locator("#userRateWrap")).toBeVisible();
  await page.getByLabel("Hourly rate ($)").fill("24.5.0");
  await page.locator("#userSubmit").click();
  await expect(toast(page)).toContainText("The hourly rate is an amount from $0 to $1,000, like 18.50.");
  await page.getByLabel("Hourly rate ($)").fill("24");
  await page.locator("#userSubmit").click();
  await expect(toast(page)).toContainText("Saved.");
  const ctx = await apiContext("owner");
  try {
    expect((await usersApi(ctx, "list")).users.find(u => u.id === S.prod.id).hourlyRateCents).toBe(2400);
    // Shown again with two decimals.
    await page.locator("#usersTable tr", { hasText: S.prod.email }).getByRole("button", { name: "Edit" }).click();
    await expect(page.getByLabel("Hourly rate ($)")).toHaveValue("24.00");
  } finally { await ctx.dispose(); }
});

test("Production clocks in from the menu bar, runs two caps on the Run order, clocks out with a job running; the backing goes down by the rules", async ({ api, as }) => {
  test.setTimeout(150_000);
  // The order: one of each cap, paid and approved — ready to run.
  const cust = await as(null);
  const { orderId } = await placeOrder(cust, S.shop, { items: [{ name: S.capA.name, qty: 1 }, { name: S.capB.name, qty: 1 }], customer: "Pat Example", email: "pat@example.com" });
  S.order1 = orderId;
  await api("markPaidManual", { org: S.shop.orgId, orderId });
  await api("setFulfillmentStage", { org: S.shop.orgId, orderId, stage: "digitizingComplete" });
  await api("setFulfillmentStage", { org: S.shop.orgId, orderId, stage: "designApproved" });
  const lines = (await api("getOrders", { org: S.shop.orgId })).orders.find(o => o.orderId === orderId).items;
  S.itemA = lines.find(l => l.productId === S.capA.productId).id;
  S.itemB = lines.find(l => l.productId === S.capB.productId).id;
  S.placedAt = (await api("getOrders", { org: S.shop.orgId })).orders.find(o => o.orderId === orderId).placedAt;

  const prod = await as("production");
  const ctx = await apiContext("production");
  try {
    await openAdmin(prod, "runorder");
    await expect(clockBtn(prod)).toHaveText("Clock in");
    await clockBtn(prod).click();
    await expect(toast(prod)).toContainText("Clocked in at ");
    await expect(clockBtn(prod)).toHaveText(/^Clocked in 0:0\d · Clock out$/);
    let st = (await callApi(ctx, "myTimeStatus")).time;
    expect(st).toMatchObject({ clockedIn: true, openJobs: [] });
    expect(st.shift).not.toHaveProperty("rateCents");          // no costs for Production
    S.timeIds.add(st.shift.id);
    expect(await tryApi(ctx, "clockIn", {})).toMatchObject({ status: 400, data: { message: "You're already clocked in." } });

    // Cap A: Start opens job time on the run; Done closes it and makes the piece (half a yard of backing).
    await openAdmin(prod, "runorder");
    await startPiece(prod, orderId, S.capA.name);
    st = (await callApi(ctx, "myTimeStatus")).time;
    expect(st.openJobs).toHaveLength(1);
    expect(st.openJobs[0]).toMatchObject({ kind: "job", orderId, itemId: S.itemA });
    expect(st.openJobs[0].runId).toBeGreaterThan(0);
    S.jobA = st.openJobs[0].id; S.timeIds.add(S.jobA);
    await finishPiece(prod, orderId, S.capA.name);
    expect((await callApi(ctx, "myTimeStatus")).time.openJobs).toEqual([]);
    expect((await supplyNow(api)).quantity).toBe(17.5);

    // Cap B: its own rule (1.25) is used, not the embroidery one beside it. Clocking out while it runs stops its time.
    await startPiece(prod, orderId, S.capB.name);
    st = (await callApi(ctx, "myTimeStatus")).time;
    expect(st.openJobs.map(j => j.itemId)).toEqual([S.itemB]);
    S.jobB = st.openJobs[0].id; S.timeIds.add(S.jobB);
    await clockBtn(prod).click();
    const ask = prod.getByRole("dialog").last();
    await expect(ask).toContainText("Clock out?");
    await expect(ask).toContainText("The job you started is stopped too.");
    await confirmDialog(prod, "Clock out");
    await expect(toast(prod)).toContainText("Clocked out at ");
    await expect(clockBtn(prod)).toHaveText("Clock in");
    expect((await callApi(ctx, "myTimeStatus")).time).toMatchObject({ clockedIn: false, shift: null, openJobs: [] });
    expect(await tryApi(ctx, "clockOut", {})).toMatchObject({ status: 400, data: { message: "You're not clocked in." } });
    await finishPiece(prod, orderId, S.capB.name);
  } finally { await ctx.dispose(); }

  expect((await supplyNow(api)).quantity).toBe(16.25);
  const used = (await api("listSupplyMovements", { orderId })).movements;
  expect(used.map(m => [m.supplyId, m.kind, m.qty, m.unitCostCents, m.itemId, m.note]).sort((a, b) => a[4] - b[4]))
    .toEqual([[S.supplyId, "consume", -0.5, 300, S.itemA, "Used for order " + orderId + " (1 piece)"], [S.supplyId, "consume", -1.25, 300, S.itemB, "Used for order " + orderId + " (1 piece)"]].sort((a, b) => a[4] - b[4]));
  // The time: one shift and two jobs, all closed at Production's rate then.
  const mineNow = (await api("listTimeEntries", { from: addDay(-1), to: addDay(1), userId: S.prod.id })).entries.filter(e => S.timeIds.has(e.id));
  expect(mineNow.map(e => [e.kind, e.orderId, e.itemId, e.rateCents, !!e.endedAt]).sort()).toEqual([
    ["job", orderId, S.itemA, 2400, true], ["job", orderId, S.itemB, 2400, true], ["shift", null, null, 2400, true]].sort());
});

// Today ± n days as YYYY-MM-DD in the business zone (for the server's date range around "now").
function addDay(n) {
  const d = new Date(Date.now() + n * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

test("Production and Back office on Supplies: no costs, Receive at the average cost, Count; no Timesheets; the server refuses them", async ({ api, as }) => {
  test.setTimeout(120_000);
  // Production receives two yards: no cost box, so they come in at the average ($3.00) and the average stays.
  const prod = await as("production");
  await openAdmin(prod, "home");
  await navTo(prod, "Inventory", "Supplies");
  await expect(prod.locator("#supBody thead th")).toHaveText(["Supply", "Kind", "In stock", "Reorder at", ""]);
  await expect(prod.locator("#supTotals")).not.toContainText("Stock value");
  await supRow(prod, S.supply).getByRole("button", { name: "Receive" }).click();
  const d = dialog(prod, "Receive — " + S.supply);
  await expect(d).toContainText("Its cost is added by someone who sees costs.");
  await expect(d.getByLabel("Total cost ($)")).toHaveCount(0);
  await d.getByLabel("Quantity received (yard)").fill("2");
  await d.getByRole("button", { name: "Receive" }).click();
  await expect(toast(prod)).toContainText("Received.");
  await expect(supRow(prod, S.supply).locator("td").nth(2)).toHaveText("18.25 yard");
  expect(await supplyNow(api)).toMatchObject({ quantity: 18.25, avgCostCents: 300 });
  // The history has no Unit cost column for them.
  await supRow(prod, S.supply).getByRole("button", { name: "History" }).click();
  const h = dialog(prod, "History — " + S.supply);
  await expect(h.locator("thead th")).toHaveText(["When", "What", "Qty", "Order", "Note", "By", ""]);
  await expect(h.locator("tbody tr").filter({ hasText: S.order1 })).toHaveCount(2);
  await h.getByRole("button", { name: "Close" }).click();
  // No Timesheets in their menu, and the page isn't theirs.
  await openAdmin(prod, "timesheets");
  await expect(prod.locator("#roleOffPanel")).toContainText("Not available to you.");

  const pc = await apiContext("production"), sc = await apiContext("staff"), mc = await apiContext("manager");
  try {
    const list = (await callApi(pc, "listSupplies")).supplies.find(s => s.id === S.supplyId);
    expect(list).toMatchObject({ name: S.supply, quantity: 18.25 });
    expect(list).not.toHaveProperty("avgCostCents");
    for (const m of (await callApi(pc, "listSupplyMovements", { supplyId: S.supplyId })).movements) expect(m).not.toHaveProperty("unitCostCents");
    for (const c of [pc, sc]) {
      for (const a of ["getTimesheet", "listTimeEntries"]) expect(await tryApi(c, a, { from: DAY, to: DAY })).toMatchObject({ status: 403, data: { message: NO_ROLE } });
      expect(await tryApi(c, "saveTimeEntry", { entry: { id: S.jobA, startedAt: "2026-03-10T14:00:00Z" } })).toMatchObject({ status: 403, data: { message: NO_ROLE } });
      expect(await tryApi(c, "voidTimeEntry", { id: S.jobA })).toMatchObject({ status: 403, data: { message: NO_ROLE } });
    }
    // Users (and so anyone's hourly rate) isn't Production's.
    expect((await callApi(pc, "update", { id: S.prod.id, name: S.prod.name, email: S.prod.email, hourlyRateCents: 99999 }, { path: "/api/admin-users", allowError: true, withStatus: true })).status).toBe(403);
    // A Manager has Timesheets, with labor.
    const ts = (await callApi(mc, "getTimesheet", { from: addDay(-1), to: addDay(1), userId: S.prod.id })).timesheet;
    expect(ts.people[0]).toMatchObject({ userId: S.prod.id, open: 0 });
    expect(ts.people[0]).toHaveProperty("laborCents");
  } finally { await pc.dispose(); await sc.dispose(); await mc.dispose(); }

  // Back office counts it on the page (no cost shown) and clocks in and out (nothing running: no question).
  const staff = await as("staff");
  await openAdmin(staff, "supplies");
  await expect(staff.locator("#supBody thead th")).toHaveText(["Supply", "Kind", "In stock", "Reorder at", ""]);
  await supRow(staff, S.supply).getByRole("button", { name: "Count" }).click();
  const c = dialog(staff, "Count — " + S.supply);
  await c.getByLabel("Counted (yard)").fill("18");
  await c.getByRole("button", { name: "Save count" }).click();
  await expect(toast(staff)).toContainText("Count saved.");
  expect(await supplyNow(api)).toMatchObject({ quantity: 18, avgCostCents: 300 });
  await expect(clockBtn(staff)).toHaveText("Clock in");
  await clockBtn(staff).click();
  await expect(clockBtn(staff)).toHaveText(/^Clocked in 0:0\d · Clock out$/);
  await clockBtn(staff).click();
  await expect(toast(staff)).toContainText("Clocked out at ");
  await expect(clockBtn(staff)).toHaveText("Clock in");
  // No Timesheets for Back office either.
  await openAdmin(staff, "home");
  const nav = staff.getByRole("navigation", { name: "Admin" });
  await expect(nav.locator('button[data-h="timesheets"]')).toHaveCount(0);
});

test("Settings → Timesheets: the entries fixed to a Chicago evening, the day's sheet with labor at the rate, the checks, Void and CSV", async ({ page, api }) => {
  test.setTimeout(150_000);
  await openAdmin(page, "timesheets");
  const tsPage = page.locator("#tsPage");
  await expect(tsPage.locator("#tsEntries")).not.toContainText("Loading…");
  await tsPage.locator("#tsUser").selectOption({ label: S.prod.name });
  await waitIdle(page);
  const entryRow = (needle) => tsPage.locator("#tsEntries tbody tr", { hasText: needle });
  const jobRow = (item) => entryRow(`${S.order1} / ${item}`);
  await expect(jobRow(S.itemA)).toHaveCount(1);
  await expect(jobRow(S.itemA).locator("td").nth(6)).toHaveText("$24.00/h");

  // Edit: the page's own checks, then the times on the business's clock.
  const edit = async (row, start, end) => {
    await row.getByRole("button", { name: "Edit" }).click();
    const d = page.getByRole("dialog").last();
    await d.getByLabel("Started").fill(start);
    await d.getByLabel(/^Ended/).fill(end);
    return d;
  };
  let d = await edit(jobRow(S.itemA), "2026-03-10T21:00", "2026-03-10T20:00");
  await d.getByRole("button", { name: "Save" }).click();
  await expect(d.locator("#tsEErr")).toHaveText("The end can't be before the start.");
  await d.getByLabel(/^Ended/).fill("2026-03-11T21:01");
  await d.getByRole("button", { name: "Save" }).click();
  await expect(d.locator("#tsEErr")).toHaveText("A job entry is at most 24 hours.");
  await d.getByLabel(/^Ended/).fill("2026-03-10T22:30");
  await d.getByLabel("Note").fill("Fixed by hand");
  await d.getByRole("button", { name: "Save" }).click();
  await expect(toast(page)).toContainText("Entry saved.");
  // 21:00 in Chicago on 10 March is 02:00 UTC on the 11th.
  const got = async (id) => (await api("listTimeEntries", { from: "2026-03-09", to: "2026-03-12" })).entries.find(e => e.id === id);
  expect(await got(S.jobA)).toMatchObject({ startedAt: "2026-03-11T02:00:00.000Z", endedAt: "2026-03-11T03:30:00.000Z", minutes: 90, rateCents: 2400, laborCents: 3600, note: "Fixed by hand" });
  expect((await got(S.jobA)).editedBy).not.toBe("");

  d = await edit(jobRow(S.itemB), "2026-03-10T22:30", "2026-03-10T23:15");
  await d.getByRole("button", { name: "Save" }).click();
  await expect(toast(page)).toContainText("Entry saved.");
  const shiftRow = entryRow("Shift").filter({ hasText: S.prod.name }).filter({ hasNot: page.locator(".cust-tag", { hasText: "Void" }) });
  await expect(shiftRow).toHaveCount(1);
  d = await edit(shiftRow, "2026-03-10T15:00", "2026-03-11T08:00");
  await d.getByRole("button", { name: "Save" }).click();
  await expect(d.locator("#tsEErr")).toHaveText("A shift is at most 16 hours.");
  await d.getByLabel(/^Ended/).fill("2026-03-10T23:55");
  await d.getByRole("button", { name: "Save" }).click();
  await expect(toast(page)).toContainText("Entry saved.");
  const shiftId = (await api("listTimeEntries", { from: "2026-03-10", to: "2026-03-10", userId: S.prod.id })).entries.find(e => e.kind === "shift" && S.timeIds.has(e.id)).id;
  // The server keeps the same limits.
  const ctx = await apiContext("owner");
  try {
    expect(await tryApi(ctx, "saveTimeEntry", { entry: { id: shiftId, startedAt: "2026-03-10T20:00:00Z", endedAt: "2026-03-11T12:01:00Z" } })).toMatchObject({ status: 400, data: { message: "A shift is 16 hours at most." } });
    expect(await tryApi(ctx, "saveTimeEntry", { entry: { id: shiftId, startedAt: "2026-03-10T20:00:00Z", endedAt: "2026-03-10T19:00:00Z" } })).toMatchObject({ status: 400, data: { message: "The end is before the start." } });
    expect(await tryApi(ctx, "getTimesheet", { from: DAY, to: "2026-03-09" })).toMatchObject({ status: 400, data: { message: "Pick the dates as YYYY-MM-DD, the first on or before the last." } });
  } finally { await ctx.dispose(); }

  // Gone from this week; on 10 March. The 11th (UTC) is still the 10th in Chicago: one day, nothing on the 11th.
  await expect(jobRow(S.itemA)).toHaveCount(0);
  await tsPage.locator("#tsFrom").fill(DAY);
  await tsPage.locator("#tsTo").fill(DAY);
  await waitIdle(page);
  await expect(jobRow(S.itemA)).toHaveCount(1);
  await expect(jobRow(S.itemA).locator("td")).toHaveText([S.prod.name, "Job", "Mar 10 9:00 PM", "Mar 10 10:30 PM", "1:30", `${S.order1} / ${S.itemA}`, "$24.00/h", /^Fixed by handChanged by /, "Edit Void"]);
  const sheet = tsPage.locator("#tsSheet tbody tr");
  await expect(sheet.nth(0).locator("td")).toHaveText([S.prod.name, "Tue, Mar 10", "8:55", "2:15", "$54.00"]);
  await expect(sheet.nth(1).locator("td")).toHaveText(["", "Total", "8:55", "2:15", "$54.00"]);
  await expect(tsPage.locator("#tsTotals .gc-total-n")).toHaveText(["8:55", "2:15", "$54.00", "0"]);
  const sheetApi = (await api("getTimesheet", { from: DAY, to: DAY, userId: S.prod.id })).timesheet;
  expect(sheetApi.days).toEqual([{ userId: S.prod.id, name: S.prod.name, day: DAY, shiftMinutes: 535, jobMinutes: 135, laborCents: 5400 }]);
  expect((await api("getTimesheet", { from: "2026-03-11", to: "2026-03-11", userId: S.prod.id })).timesheet.days).toEqual([]);

  // CSV: the sheet and the entries.
  const files = [];
  page.on("download", (dl) => files.push(dl));
  await tsPage.getByRole("button", { name: "Download CSV" }).click();
  await expect.poll(() => files.length).toBe(2);
  const byName = Object.fromEntries(await Promise.all(files.map(async f => [f.suggestedFilename(), fs.readFileSync(await f.path(), "utf8")])));
  expect(Object.keys(byName).sort()).toEqual([`timesheet-${DAY}-to-${DAY}-entries.csv`, `timesheet-${DAY}-to-${DAY}.csv`]);
  expect(byName[`timesheet-${DAY}-to-${DAY}.csv`].replace(/^﻿/, "").split("\r\n").slice(0, 2)).toEqual(["Person,Day,Shift hours,Job hours,Labor", `${S.prod.name},${DAY},8.92,2.25,54`]);
  expect(byName[`timesheet-${DAY}-to-${DAY}-entries.csv`]).toContain(`${S.prod.name},Job,2026-03-10 21:00,2026-03-10 22:30,90,${S.order1},${S.itemA},Fixed by hand,,24`);

  // Void cap B's time: its 45 minutes no longer count.
  await jobRow(S.itemB).getByRole("button", { name: "Void" }).click();
  await expect(page.getByRole("dialog").last()).toContainText("Its time no longer counts toward the job's labor.");
  await confirmDialog(page, "Void");
  await expect(toast(page)).toContainText("Voided.");
  await expect(jobRow(S.itemB).locator("td").nth(1)).toHaveText("Job Void");
  await expect(jobRow(S.itemB).getByRole("button")).toHaveCount(0);
  await expect(sheet.nth(0).locator("td")).toHaveText([S.prod.name, "Tue, Mar 10", "8:55", "1:30", "$36.00"]);
  const ctx2 = await apiContext("owner");
  try { expect(await tryApi(ctx2, "voidTimeEntry", { id: S.jobB })).toMatchObject({ status: 400, data: { message: "That entry isn't on file, or is already voided." } }); }
  finally { await ctx2.dispose(); }

  // This week and Last week: Monday to Sunday on the business's calendar.
  const shift = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
  const today = addDay(0), monday = shift(today, -((new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7));
  await tsPage.getByRole("button", { name: "This week" }).click();
  await expect(tsPage.locator("#tsFrom")).toHaveValue(monday);
  await expect(tsPage.locator("#tsTo")).toHaveValue(shift(monday, 6));
  await tsPage.getByRole("button", { name: "Last week" }).click();
  await expect(tsPage.locator("#tsFrom")).toHaveValue(shift(monday, -7));
  await expect(tsPage.locator("#tsTo")).toHaveValue(shift(monday, -1));
});

test("the order window's Profit box counts the job's labor and the backing its pieces used", async ({ page, api }) => {
  const box = await paymentsOf(page, S.shop.orgId, S.order1, S.placedAt);
  await expect(box.locator(".pm-profit-h")).toHaveText("Profit");
  await expect(box.locator("tr", { hasText: "Labor" })).toHaveText("Labor−$36.00");
  await expect(box.locator("tr", { hasText: "Supplies" })).toHaveText("Supplies−$5.25");
  await expect(box.locator(".pm-profit-note")).not.toContainText("Labor is counted when the Time clock is on.");
  const p = (await api("getOrderProfit", { orderId: S.order1 })).profit;
  expect(p.costs).toMatchObject({ laborCents: 3600, suppliesCents: 525 });
});

// ---- Switched off -----------------------------------------------------------------------------------------------
test("both switched off: no clock, no pages, the server refuses; a piece made then uses no backing and records no time; Profit leaves labor out", async ({ page, api, as }) => {
  test.setTimeout(150_000);
  const cust = await as(null);
  const { orderId } = await placeOrder(cust, S.shop, { items: [{ name: S.capA.name, qty: 1 }], customer: "Pat Example", email: "pat@example.com" });
  S.order2 = orderId;
  await api("markPaidManual", { org: S.shop.orgId, orderId });
  await api("setFulfillmentStage", { org: S.shop.orgId, orderId, stage: "digitizingComplete" });
  await api("setFulfillmentStage", { org: S.shop.orgId, orderId, stage: "designApproved" });

  await openAdmin(page, "settings");
  await expect(featureBox(page, "supplies")).toBeChecked();
  await featureBox(page, "supplies").uncheck();
  await featureBox(page, "timeClock").uncheck();
  await saveGlobal(page);
  expect((await api("getFeatures")).features).toMatchObject({ supplies: false, timeClock: false });
  try {
    await openAdmin(page, "home");
    await expect(clockBtn(page)).toHaveCount(0);
    const nav = page.getByRole("navigation", { name: "Admin" });
    await expect(nav.locator('button[data-h="supplies"]')).toHaveCount(0);
    await expect(nav.locator('button[data-h="timesheets"]')).toHaveCount(0);
    await openAdmin(page, "supplies");
    await expect(page.locator("#featureOffPanel")).toContainText("Supplies stock is turned off.");
    await openAdmin(page, "timesheets");
    await expect(page.locator("#featureOffPanel")).toContainText("Time clock is turned off.");
    // Blanks to order leaves "Supplies running low" out while Supplies stock is off.
    await openAdmin(page, "blankorder");
    await expect(page.locator("#btoBody")).not.toContainText("Loading");
    await expect(page.locator("#btoSuppliesLow")).toHaveCount(0);
    const ctx = await apiContext("owner");
    try {
      for (const a of ["listSupplies", "listSupplyUsage", "receiveSupply"]) expect(await tryApi(ctx, a, { supplyId: S.supplyId, qty: 1 })).toMatchObject({ status: 403, data: { feature: "supplies", message: OFF("Supplies stock") } });
      for (const a of ["clockIn", "myTimeStatus", "getTimesheet"]) expect(await tryApi(ctx, a, { from: DAY, to: DAY })).toMatchObject({ status: 403, data: { feature: "timeClock", message: OFF("Time clock") } });
    } finally { await ctx.dispose(); }

    // Production makes the piece: no clock in the bar, and the run goes on as always.
    const prod = await as("production");
    await openAdmin(prod, "runorder");
    await expect(clockBtn(prod)).toHaveCount(0);
    await startPiece(prod, orderId, S.capA.name);
    await finishPiece(prod, orderId, S.capA.name);

    // The order window: labor isn't counted while the Time clock is off; the backing already used still is.
    const box = await paymentsOf(page, S.shop.orgId, S.order1, S.placedAt);
    await expect(box.locator(".pm-profit-note")).toContainText("Labor is counted when the Time clock is on.");
    await expect(box.locator("tr", { hasText: "Labor" })).toHaveCount(0);
    await expect(box.locator("tr", { hasText: "Supplies" })).toHaveText("Supplies−$5.25");
    expect((await api("getOrderProfit", { orderId: S.order1 })).profit.costs.laborCents).toBe(0);
  } finally {
    await api("updateFeatures", { features: { supplies: true, timeClock: true } });
  }
  // On again: the piece made while off used nothing and timed nothing.
  expect((await supplyNow(api)).quantity).toBe(18);
  expect((await api("listSupplyMovements", { orderId })).movements).toEqual([]);
  const entries = (await api("listTimeEntries", { from: addDay(-1), to: addDay(1) })).entries;
  expect(entries.filter(e => e.orderId === orderId)).toEqual([]);
  expect((await api("getOrderProfit", { orderId: S.order1 })).profit.costs.laborCents).toBe(3600);
});
