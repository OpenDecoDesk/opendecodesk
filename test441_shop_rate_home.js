process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 10, the Shop rate's data: computeShopRate and the saved shopRate setting.
//   Equipment typed on the page: straight line (cost ÷ years) while in service in the period; one already in the
//     expenses is listed but not added; the limits it is held to.
//   People and pay: annual pay per person, hourly from that person's hours (the shop's when not set); an older
//     ownerPayCents reads as one person "You"; the total pay goes into the rate.
//   The home office: the business share from square footage, the actual and the simplified ($5 a sq ft, up to 300)
//     methods, costs per month or year made yearly, shared-home expense categories left out of the running costs and
//     counted once at the business share, totals per year and month, and the running-cost line.
//   saveShopRate's refusals (400, saying what's wrong) and what a save keeps when a part is left out.
//   saveExpenseCategory's sharedHome, the migration's seed category, getTaxPacketExtras' homeOffice (only when ticked,
//   Schedule C line 30), a database from before migration 0123, and who may do what.
// The real db.js, email.js and orders.js on sql.js. Invented data only. The clock and the business time zone
// (America/Chicago) are fixed; "today" sits at a day edge (11:30 pm in Chicago on the last day of 2025).
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

// A fixed clock: every `new Date()` and Date.now() in the product code is this moment.
const RealDate = Date;
const NOW = RealDate.parse("2026-01-01T05:30:00.000Z");   // 2025-12-31 11:30 pm in Chicago, already 2026 in UTC
class FixedDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(NOW); else super(...a); }
  static now() { return NOW; }
}
globalThis.Date = FixedDate;

global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { return true; }\n";
globalThis.__role441 = "admin";
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[globalThis.__role441] || null, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do that here.' }, 403);\n" +
  "const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role441" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, computeShopRate, setShopRate, getShopRate, getTaxPacketExtras, saveExpenseCategory, listExpenseCategories, SCHEDULE_C_LINES,\n" +
  "  SHOP_RATE_HOME_KINDS, SHOP_RATE_SIMPLIFIED_ };")();

global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
async function freshDb(upTo = "9999") {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) if (f < upTo) d1.execFile(read("migrations/" + f));
  return d1;
}
const ADMIN = "https://admin.example.com";
const callOn = (env) => async (body) => {
  const res = await L.ordersApi({ env, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
    request: { url: ADMIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
  return { status: res.status, body: JSON.parse(await res.text()) };
};
const Y2025 = new RealDate("2025-12-31T12:00:00Z");

(async () => {
  const d1 = await freshDb();
  const env = { DB: d1, TIMEZONE: "America/Chicago", SIGNING_SECRET: "test-signing-secret-441" };
  const call = callOn(env);
  const catId = (name) => d1.q("SELECT id FROM expense_categories WHERE name = ?", name)[0].id;
  const addExpense = (date, desc, catName, cents, { pct = 100, deleted = false } = {}) => d1._raw.run(
    "INSERT INTO expenses (expenseDate, description, categoryId, amountCents, businessUsePct, createdAt, updatedAt, deletedAt) VALUES (?,?,?,?,?,?,?,?)",
    [date, desc, catId(catName), cents, pct, "2025-01-01T12:00:00Z", "2025-01-01T12:00:00Z", deleted ? "2025-08-01T12:00:00Z" : null]);

  console.log("=== The migration's built-in category ===");
  {
    const seed = d1.q("SELECT name, deductionType, scheduleCLine, deductiblePct, sharedHome, capital FROM expense_categories WHERE sharedHome = 1");
    ok("migration 0123 adds one category marked as a shared home cost, Shared home costs",
      seed.length === 1 && seed[0].name === "Shared home costs");
    ok("…with the None deduction type, no Schedule C line and 100%, so the tax math is unchanged",
      seed[0].deductionType === "none" && seed[0].scheduleCLine === "" && seed[0].deductiblePct === 100 && seed[0].capital === 0);
    const insert = read("migrations/0123_shops_tax_home.sql").match(/INSERT INTO expense_categories[\s\S]*?;/)[0];
    d1._raw.exec(insert);
    ok("run again, the seed adds nothing once a shared home category exists", d1.q("SELECT count(*) AS n FROM expense_categories WHERE sharedHome = 1")[0].n === 1);
    const old = await freshDb("0123");
    old._raw.exec("INSERT INTO expense_categories (name, deductionType, scheduleCLine, deductiblePct, createdAt, updatedAt) VALUES ('shared HOME costs','deductible','25',100,'t','t')");
    old.execFile(read("migrations/0123_shops_tax_home.sql"));
    const rows = old.q("SELECT name, sharedHome FROM expense_categories WHERE name LIKE 'shared home costs%' ORDER BY name");
    ok("when a category of that name is already there, the seed is named Shared home costs (built in) and the owner's is left as it was",
      same(rows, [{ name: "shared HOME costs", sharedHome: 0 }, { name: "Shared home costs (built in)", sharedHome: 1 }]));
    const fresh = await createD1();
    fresh._raw.exec(read("schema.sql"));
    const s = fresh.q("SELECT name, deductionType, sharedHome FROM expense_categories WHERE sharedHome = 1");
    ok("a new install from schema.sql has the same built-in category", same(s, [{ name: "Shared home costs", deductionType: "none", sharedHome: 1 }]));
    ok("Schedule C line 30 is Business use of home", L.SCHEDULE_C_LINES["30"] === "Business use of home");
  }

  console.log("\n=== saveExpenseCategory: a shared home cost ===");
  let waterId, gardenId, capSharedId;
  {
    let a = await call({ action: "saveExpenseCategory", category: { name: "Example water", deductionType: "none", sharedHome: true } });
    waterId = a.body.id;
    ok("a new category can be marked as a shared home cost", a.status === 200 && a.body.categories.find(c => c.id === waterId).sharedHome === true);
    a = await call({ action: "saveExpenseCategory", category: { name: "Example garden", deductionType: "deductible", scheduleCLine: "21" } });
    gardenId = a.body.id;
    ok("a new category without the tick is not one", a.body.categories.find(c => c.id === gardenId).sharedHome === false);
    a = await call({ action: "saveExpenseCategory", category: { id: gardenId, name: "Example garden", deductionType: "deductible", scheduleCLine: "21", sharedHome: "1" } });
    ok("the tick can be turned on later (a form's \"1\" counts as on)", (await L.listExpenseCategories(d1)).find(c => c.id === gardenId).sharedHome === true);
    a = await call({ action: "saveExpenseCategory", category: { id: gardenId, name: "Example garden and yard", deductionType: "deductible", scheduleCLine: "21" } });
    ok("a save that doesn't send the tick leaves it as it was", (await L.listExpenseCategories(d1)).find(c => c.id === gardenId).sharedHome === true);
    a = await call({ action: "saveExpenseCategory", category: { id: gardenId, name: "Example garden and yard", deductionType: "deductible", scheduleCLine: "21", sharedHome: false } });
    ok("…and unticking it turns it off", a.status === 200 && (await L.listExpenseCategories(d1)).find(c => c.id === gardenId).sharedHome === false);
    a = await call({ action: "saveExpenseCategory", category: { name: "Example home office", deductionType: "deductible", scheduleCLine: "30" } });
    ok("Schedule C line 30 can be chosen for a category", a.status === 200 && a.body.categories.find(c => c.id === a.body.id).scheduleCLine === "30");
    a = await call({ action: "listExpenseCategories" });
    ok("the category list carries sharedHome and offers line 30", a.body.categories.every(c => typeof c.sharedHome === "boolean") && a.body.scheduleCLines["30"] === "Business use of home");
    a = await call({ action: "saveExpenseCategory", category: { name: "Example shed", deductionType: "deductible", capital: true, sharedHome: true } });
    capSharedId = a.body.id;
    ok("a capital category can carry the tick too", a.body.categories.find(c => c.id === capSharedId).sharedHome === true && a.body.categories.find(c => c.id === capSharedId).capital === true);
    const id = await L.saveExpenseCategory(d1, 0, { name: "Example plain", deductionType: "none", scheduleCLine: "", deductiblePct: 0, useTaxable: false, capital: false, sharedHome: false });
    ok("saveExpenseCategory with the tick off writes no shared home flag", d1.q("SELECT sharedHome FROM expense_categories WHERE id = ?", id)[0].sharedHome === 0);
  }

  // The year's expenses.
  addExpense("2025-04-01", "Example liability insurance", "Insurance", 84000);
  addExpense("2025-03-01", "Example electric bill", "Shared home costs", 20000, { pct: 50 });   // a shared expense's whole amount is a home cost
  addExpense("2025-01-01", "Example January bill", "Shared home costs", 4000);                  // the first day of the period
  addExpense("2024-12-31", "Example old bill", "Shared home costs", 7000);                      // the day before
  addExpense("2026-01-01", "Example new year bill", "Shared home costs", 12000);                // the day after
  addExpense("2025-07-01", "Example deleted bill", "Shared home costs", 99999, { deleted: true });
  addExpense("2025-05-05", "Example water bill", "Example water", 8000);
  addExpense("2025-06-01", "Example shed", "Example shed", 300000);                             // capital: equipment, never shared

  console.log("\n=== Equipment typed on the page ===");
  {
    const base = { period: "2025", hoursPerWeek: 40, weeksPerYear: 50 };
    const items = [
      { id: "a", name: "Example press", costCents: 1200000, inServiceDate: "2023-06-01", years: 5 },
      { id: "b", name: "Example cutter", costCents: 300000, inServiceDate: "2025-12-31", years: 3 },
      { id: "c", name: "Example dryer", costCents: 400000, inServiceDate: "2026-01-01", years: 4 },
      { id: "d", name: "Example old heat press", costCents: 500000, inServiceDate: "2020-01-01", years: 5 },
      { id: "e", name: "Example 2020 press", costCents: 500000, inServiceDate: "2020-01-02", years: 5 },
      { id: "f", name: "Example bought press", costCents: 600000, inServiceDate: "2025-02-01", years: 3, alsoInExpenses: true },
      { id: "g", name: "Example odd", costCents: 100000, inServiceDate: "2025-06-01", years: 3 },
    ];
    const r = await L.computeShopRate(d1, { ...base, equipment: items }, { today: Y2025 });
    const it = (id) => r.equipmentItems.find(x => x.id === id);
    ok("each piece is spread straight line: cost ÷ years a year", it("a").perYearCents === 240000 && it("a").countedCents === 240000 && it("a").inService === true);
    ok("in service on the period's last day counts a full year", it("b").inService && it("b").countedCents === 100000);
    ok("put in service after the period: listed, nothing counted", it("c").inService === false && it("c").perYearCents === 100000 && it("c").countedCents === 0);
    ok("its years ended on the period's first day: not in service, nothing counted", it("d").inService === false && it("d").countedCents === 0);
    ok("its years end a day into the period: still counted", it("e").inService === true && it("e").countedCents === 100000);
    ok("one already in the expenses is listed with its yearly share but not added", it("f").alsoInExpenses && it("f").inService && it("f").perYearCents === 200000 && it("f").countedCents === 0);
    ok("a share that doesn't divide evenly is rounded to the cent", it("g").perYearCents === 33333);
    ok("the equipment total is the capital expenses plus the counted pieces", r.equipment.length === 1 && r.equipment[0].description === "Example shed" && r.equipment[0].perYearCents === 60000 &&
      r.equipmentCents === 60000 + 240000 + 100000 + 100000 + 33333);
    ok("the equipment goes into the overhead", r.overheadCents === r.runningCents + r.equipmentCents);
    ok("every row comes back in the order typed, with its name and dates", same(r.equipmentItems.map(x => x.id), ["a", "b", "c", "d", "e", "f", "g"]) && it("a").name === "Example press" && it("a").inServiceDate === "2023-06-01" && it("a").years === 5);
    const loose = await L.computeShopRate(d1, { ...base, equipment: [{ name: "Example loose", costCents: -5, years: 0 }, { name: "Example long", costCents: 4000000, years: 100, inServiceDate: "2025-01-01" }, null, "x"] }, { today: Y2025 });
    ok("given unchecked figures, a negative cost is $0, the years at least 1 and at most 40, and anything not a row is skipped",
      loose.equipmentItems.length === 2 && loose.equipmentItems[0].costCents === 0 && loose.equipmentItems[0].years === 1 && loose.equipmentItems[1].years === 40 && loose.equipmentItems[1].perYearCents === 100000);
    ok("a piece with no in-service date starts at the period's start", loose.equipmentItems[0].inServiceDate === "2025-01-01" && loose.equipmentItems[0].inService === true);
    const none = await L.computeShopRate(d1, base, { today: Y2025 });
    ok("with no pieces typed: an empty list and only the capital expenses", same(none.equipmentItems, []) && none.equipmentCents === 60000);
  }

  console.log("\n=== People and pay ===");
  {
    const base = { period: "2025", hoursPerWeek: 40, weeksPerYear: 50, profitPct: 10 };
    const r = await L.computeShopRate(d1, { ...base, people: [
      { id: "p1", name: "Pat Example", userId: "", annualPayCents: 5000000 },
      { id: "p2", name: "Sam Example", userId: "7", annualPayCents: 1000000, hoursPerWeek: 20, weeksPerYear: 25 },
      null, "x",
    ] }, { today: Y2025 });
    const p = (id) => r.people.find(x => x.id === id);
    ok("a person with no hours of their own works the shop's: 40 × 50 = 2000 hours, $50,000 a year = $25.00 an hour",
      p("p1").hours === 2000 && p("p1").hourlyCents === 2500 && p("p1").hoursPerWeek === null && p("p1").weeksPerYear === null);
    ok("a person with their own hours: 20 × 25 = 500 hours, $10,000 a year = $20.00 an hour", p("p2").hours === 500 && p("p2").hourlyCents === 2000);
    ok("a linked user is kept as a number; none is null", p("p2").userId === 7 && p("p1").userId === null);
    ok("anything that isn't a person is skipped", r.people.length === 2);
    ok("everyone's pay is the pay in the rate", r.totalPayCents === 6000000 && r.ownerPayCents === 6000000);
    ok("pay per hour is the total ÷ the shop's hours, and the rate adds it", r.payPerHourCents === 3000 &&
      r.ratePerHourCents === r.overheadPerHourCents + 3000 + Math.round((r.overheadPerHourCents + 3000) * 0.1));
    const old = await L.computeShopRate(d1, { ...base, ownerPayCents: 3000000 }, { today: Y2025 });
    ok("an older setting with only ownerPayCents reads as one person, You, at the shop's hours",
      same(old.people.map(x => [x.id, x.name, x.annualPayCents, x.hours, x.hourlyCents]), [["you", "You", 3000000, 2000, 1500]]) && old.totalPayCents === 3000000);
    const nobody = await L.computeShopRate(d1, { ...base, ownerPayCents: 0 }, { today: Y2025 });
    ok("no people and no pay: no one, and no pay in the rate", same(nobody.people, []) && nobody.totalPayCents === 0 && nobody.payPerHourCents === 0);
    const typedOver = await L.computeShopRate(d1, { ...base, ownerPayCents: 9900000, people: [{ id: "p1", name: "Pat Example", annualPayCents: 5000000 }] }, { today: Y2025 });
    ok("when there are people, their pay replaces ownerPayCents", typedOver.totalPayCents === 5000000);
    const noHours = await L.computeShopRate(d1, { period: "2025", people: [{ id: "p1", name: "Pat Example", annualPayCents: 5000000 }, { id: "p2", name: "Sam Example", annualPayCents: 100000, hoursPerWeek: 10, weeksPerYear: 10 }] }, { today: Y2025 });
    ok("with no shop hours, a person without hours has no hourly; one with hours still does", noHours.people[0].hourlyCents === null && noHours.people[1].hourlyCents === 1000 && noHours.ratePerHourCents === null);
    const wild = await L.computeShopRate(d1, { ...base, people: [{ id: "p1", name: "Pat Example", annualPayCents: -100, hoursPerWeek: 500, weeksPerYear: 0.5 }] }, { today: Y2025 });
    ok("given unchecked figures, pay is at least $0 and a person's hours are held to 1–100 a week and 1–52 weeks",
      wild.people[0].annualPayCents === 0 && wild.people[0].hoursPerWeek === 100 && wild.people[0].weeksPerYear === 1 && wild.people[0].hours === 100);
  }

  console.log("\n=== The home office ===");
  const HOME = { totalSqFt: 2000, businessSqFt: 500, method: "actual", includeInTaxPacket: false, costs: [
    { id: "m", label: "Example mortgage", kind: "mortgage", amountCents: 150000, per: "month" },
    { id: "i", label: "Example insurance", kind: "insurance", amountCents: 120000, per: "year" },
    { id: "t", label: "", kind: "propertyTax", amountCents: 240000, per: "year" },
    { id: "o", amountCents: 12000 },
  ] };
  {
    const base = { period: "2025", hoursPerWeek: 40, weeksPerYear: 50, categories: { [catId("Shared home costs")]: { cents: 99900 } } };
    const r = await L.computeShopRate(d1, { ...base, home: HOME }, { today: Y2025 });
    const h = r.home;
    ok("the business share is the business area ÷ the whole home: 500 of 2000 square feet is 25%", h.share === 0.25 && h.sharePct === 25);
    const c = (id) => h.costs.find(x => x.id === id);
    ok("a cost per month is made yearly (× 12), a cost per year stays as it is", c("m").yearlyCents === 1800000 && c("i").yearlyCents === 120000);
    ok("each cost has its business share", c("m").businessCents === 450000 && c("i").businessCents === 30000 && c("t").businessCents === 60000);
    ok("a cost with no label goes by its kind's name", c("t").label === "Property tax");
    ok("a cost with no kind is Other, and with no per is per year", c("o").kind === "other" && c("o").label === "Other" && c("o").per === "year" && c("o").yearlyCents === 12000);
    const bogus = await L.computeShopRate(d1, { ...base, home: { ...HOME, costs: [{ id: "z", kind: "bogus", label: "Example shed rent", amountCents: 1200, per: "month" }, null] } }, { today: Y2025 });
    ok("given an unknown kind, it is Other and keeps its label; anything not a cost is skipped", same(bogus.home.costs.map(x => [x.kind, x.label, x.yearlyCents]), [["other", "Example shed rent", 14400]]));
    ok("the period's shared home expenses are listed, each at its whole amount and its business share",
      same(h.shared.map(x => [x.description, x.amountCents, x.businessCents]), [["Example January bill", 4000, 1000], ["Example electric bill", 20000, 5000], ["Example water bill", 8000, 2000]]));
    ok("…not one from before or after the period, not a deleted one, and never a capital category's",
      !h.shared.some(x => /old|new year|deleted|shed/.test(x.description)));
    ok("…and by category, by name", same(h.sharedByCategory.map(x => [x.name, x.count, x.cents, x.businessCents]), [["Example water", 1, 8000, 2000], ["Shared home costs", 2, 24000, 6000]]));
    ok("the totals per year and per month", h.costsYearlyCents === 2172000 && h.sharedCents === 32000 && h.totalYearlyCents === 2204000 && h.totalMonthlyCents === 183667);
    ok("actual method: (yearly costs + the shared expenses) × the share = $5,510.00 a year, $459.17 a month", h.method === "actual" && h.actualCents === 551000 && h.yearlyCents === 551000 && h.monthlyCents === 45917);
    ok("the simplified figure is worked out alongside: $5 × 300 square feet at most = $1,500.00", h.simplifiedSqFt === 300 && h.simplifiedCents === 150000);
    ok("the home office is a running cost, Home office (business share)", r.homeOfficeCents === 551000 && r.runningCents === 84000 + 551000);
    ok("shared home categories are not running costs, even with an amount typed over one, so nothing counts twice",
      !r.running.some(x => x.name === "Shared home costs" || x.name === "Example water") && r.running.some(x => x.name === "Insurance" && x.cents === 84000));
    ok("the tick is off unless it is exactly on", h.includeInTaxPacket === false);
    const simple = await L.computeShopRate(d1, { ...base, home: { ...HOME, method: "simplified" } }, { today: Y2025 });
    ok("simplified method: $5 a square foot up to 300, whatever the costs: $1,500.00 a year, $125.00 a month",
      simple.home.method === "simplified" && simple.home.yearlyCents === 150000 && simple.home.monthlyCents === 12500 && simple.homeOfficeCents === 150000 && simple.home.actualCents === 551000);
    const small = await L.computeShopRate(d1, { ...base, home: { ...HOME, businessSqFt: 200, method: "simplified" } }, { today: Y2025 });
    ok("under 300 square feet, the simplified method uses the business area: 200 × $5 = $1,000.00", small.home.simplifiedSqFt === 200 && small.homeOfficeCents === 100000);
    const nohome = await L.computeShopRate(d1, base, { today: Y2025 });
    ok("with no home set: no share, no home office line, and the shared expenses still left out of the running costs",
      nohome.home.share === 0 && nohome.homeOfficeCents === 0 && nohome.home.shared.length === 3 && nohome.home.shared.every(x => x.businessCents === 0) && nohome.runningCents === 84000);
    const odd = await L.computeShopRate(d1, { ...base, home: { totalSqFt: 1000, businessSqFt: 5000, method: "nonsense", costs: "x" } }, { today: Y2025 });
    ok("given unchecked figures, the business area is no more than the whole home, the method is actual and bad costs are none",
      odd.home.businessSqFt === 1000 && odd.home.share === 1 && odd.home.method === "actual" && same(odd.home.costs, []) && odd.homeOfficeCents === 32000);
    const older = await L.computeShopRate(d1, { ...base, period: "2024", home: HOME }, { today: Y2025 });
    ok("another period takes that period's shared expenses", same(older.home.shared.map(x => x.description), ["Example old bill"]) && older.home.sharedCents === 7000);
  }

  console.log("\n=== Saved through orders.js, in the business time zone ===");
  {
    let a = await call({ action: "saveShopRate", shopRate: { period: "last12", hoursPerWeek: 40, weeksPerYear: 50, home: HOME,
      equipment: [{ id: "a", name: "  Example press  ", costCents: 1200000, inServiceDate: "2023-06-01", years: 5 }],
      people: [{ id: "p1", name: "Pat Example", annualPayCents: 5000000 }, { id: "bad id!", name: "Sam Example", userId: "7", annualPayCents: 1000000, hoursPerWeek: "20", weeksPerYear: 25 }] } });
    ok("saved", a.status === 200 && a.body.status === "ok");
    ok("the last 12 months end on today in Chicago (Dec 31, 2025), not on the UTC date", a.body.shopRate.period.from === "2025-01-01" && a.body.shopRate.period.to === "2025-12-31");
    ok("…so the bill from Jan 1, 2025 is in and the one from Jan 1, 2026 is not", same(a.body.shopRate.home.shared.map(x => x.description), ["Example January bill", "Example electric bill", "Example water bill"]));
    const v = a.body.shopRate;
    ok("the page gets dollars: the equipment piece, $2,400.00 a year", same(v.equipmentItems, [{ id: "a", name: "Example press", cost: 12000, inServiceDate: "2023-06-01", years: 5, alsoInExpenses: false, inService: true, perYear: 2400, counted: 2400 }]));
    ok("…each person's annual pay and hourly, and the total pay", same(v.people.map(x => [x.name, x.annualPay, x.hourly, x.hours]), [["Pat Example", 50000, 25, 2000], ["Sam Example", 10000, 20, 500]]) && v.totalPay === 60000 && v.ownerPay === 60000);
    ok("…the home office, per year and per month, and its line", v.home.yearly === 5510 && v.home.monthly === 459.17 && v.homeOffice === 5510 && v.home.totalYearly === 22040 && v.home.totalMonthly === 1836.67 &&
      v.home.sharePct === 25 && v.home.simplified === 1500 && v.home.costs[0].yearly === 18000 && v.home.costs[0].business === 4500 && v.home.sharedByCategory[1].business === 60);
    const saved = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value);
    ok("names are saved trimmed; an id that isn't plain letters and numbers is replaced", saved.equipment[0].name === "Example press" && saved.people[0].id === "p1" && /^p[A-Za-z0-9_-]+$/.test(saved.people[1].id) && saved.people[1].id !== "bad id!");
    ok("a person's hours typed as text are saved as a number, the linked user as a number", saved.people[1].hoursPerWeek === 20 && saved.people[1].userId === 7 && saved.people[0].userId === null && saved.people[0].hoursPerWeek === null);
    ok("ownerPayCents follows the people's total, for older readers", saved.ownerPayCents === 6000000);
    ok("the home costs are saved cleaned: a label kept as typed, an unknown per left as per year", saved.home.costs[3].kind === "other" && saved.home.costs[3].per === "year" && saved.home.costs[2].label === "" && saved.home.includeInTaxPacket === false);
    ok("the saved result includes the home office and the pay", saved.result.ratePerHourCents === a.body.shopRate.rate * 100 && saved.result.savedAt === "2026-01-01T05:30:00.000Z");

    const utc = await callOn({ ...env, TIMEZONE: "UTC" })({ action: "getShopRate" });
    ok("in UTC the same moment is already 2026, so the last 12 months move a day (the zone decides)", utc.body.shopRate.period.to === "2026-01-01" &&
      utc.body.shopRate.home.shared.some(x => x.description === "Example new year bill") && !utc.body.shopRate.home.shared.some(x => x.description === "Example January bill"));

    a = await call({ action: "saveShopRate", shopRate: { period: "2025", hoursPerWeek: 40, weeksPerYear: 50, profitPct: 5 } });
    const kept = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value);
    ok("a save that leaves out the equipment, people and home (an older page) keeps what was saved",
      a.status === 200 && kept.equipment.length === 1 && kept.people.length === 2 && kept.home.totalSqFt === 2000 && kept.profitPct === 5 && kept.ownerPayCents === 6000000);
    a = await call({ action: "getShopRate" });
    ok("getShopRate gives the saved choices back as input, in cents", a.body.input.people[0].annualPayCents === 5000000 && a.body.input.home.costs[0].amountCents === 150000);
    a = await call({ action: "getShopRate", shopRate: { period: "2025", hoursPerWeek: 40, weeksPerYear: 50, home: { ...HOME, method: "simplified" } } });
    ok("getShopRate with the page's unsaved choices works them out without saving", a.body.shopRate.homeOffice === 1500 &&
      JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value).home.method === "actual");
    a = await call({ action: "saveShopRate", shopRate: { period: "2025", hoursPerWeek: 40, weeksPerYear: 50, people: [], ownerPayCents: 4000000 } });
    const cleared = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value);
    ok("saving an empty people list clears the pay (no one left), ownerPayCents too", same(cleared.people, []) && cleared.ownerPayCents === 0 && a.body.shopRate.totalPay === 0);
    ok("…while the equipment and home are still kept", cleared.equipment.length === 1 && cleared.home.totalSqFt === 2000);

    d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('shopRate', ?)", [JSON.stringify({ period: "2025", hoursPerWeek: 30, weeksPerYear: 48, ownerPayCents: 2880000 })]);
    a = await call({ action: "getShopRate" });
    ok("a setting saved before phase 10 reads as one person, You, with the old pay", same(a.body.input.people, [{ id: "you", name: "You", userId: null, annualPayCents: 2880000, hoursPerWeek: null, weeksPerYear: null }]) &&
      a.body.shopRate.people[0].hourly === 20 && a.body.shopRate.totalPay === 28800);
    ok("…with no equipment or home office", same(a.body.shopRate.equipmentItems, []) && a.body.shopRate.homeOffice === 0);
    a = await call({ action: "saveShopRate", shopRate: { period: "2025", hoursPerWeek: 30, weeksPerYear: 48, ownerPayCents: 3600000 } });
    const migrated = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value);
    ok("saved again from an older page, the pay typed there becomes the person You", same(migrated.people.map(p => [p.id, p.name, p.annualPayCents]), [["you", "You", 3600000]]) && migrated.ownerPayCents === 3600000 && same(migrated.equipment, []) && migrated.home.totalSqFt === 0);
    d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('shopRate', ?)", ["not json"]);
    a = await call({ action: "getShopRate" });
    ok("an unreadable setting reads as nothing saved", a.status === 200 && same(a.body.input.people, []) && a.body.shopRate.totalPay === 0);
  }

  console.log("\n=== What saveShopRate refuses ===");
  {
    const good = { period: "2025", hoursPerWeek: 40, weeksPerYear: 50, home: HOME, equipment: [{ id: "a", name: "Example press", costCents: 1200000, inServiceDate: "2023-06-01", years: 5 }],
      people: [{ id: "p1", name: "Pat Example", annualPayCents: 5000000 }] };
    await call({ action: "saveShopRate", shopRate: good });
    const before = d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value;
    const eq = (x) => ({ ...good, equipment: [{ ...good.equipment[0], ...x }] });
    const pp = (x) => ({ ...good, people: [{ ...good.people[0], ...x }] });
    const hm = (x) => ({ ...good, home: { ...HOME, ...x } });
    const hc = (x) => hm({ costs: [{ id: "m", kind: "mortgage", amountCents: 1000, per: "month", ...x }] });
    const row = (n, f) => Array.from({ length: n }, (_, i) => f(i));
    const cases = [
      ["no production hours", { ...good, hoursPerWeek: 0 }, "Enter the production hours a week and the weeks a year."],
      ["an equipment list that isn't a list", { ...good, equipment: "Example press" }, "The equipment list isn't valid."],
      ["51 pieces of equipment", { ...good, equipment: row(51, i => ({ ...good.equipment[0], id: "e" + i })) }, "Up to 50 equipment rows."],
      ["0 years", eq({ years: 0 }), "Spread each piece of equipment over 1 to 40 years."],
      ["41 years", eq({ years: 41 }), "Spread each piece of equipment over 1 to 40 years."],
      ["2.5 years", eq({ years: 2.5 }), "Spread each piece of equipment over 1 to 40 years."],
      ["no in-service date", eq({ inServiceDate: "" }), "Give each piece of equipment the date it went into service."],
      ["a date that isn't YYYY-MM-DD", eq({ inServiceDate: "2025-1-01" }), "Give each piece of equipment the date it went into service."],
      ["month 13", eq({ inServiceDate: "2025-13-01" }), "Give each piece of equipment the date it went into service."],
      ["February 30 (no such day)", eq({ inServiceDate: "2025-02-30" }), "Give each piece of equipment the date it went into service."],
      ["equipment with no name", eq({ name: "   " }), "Give each piece of equipment a name (up to 80 characters)."],
      ["equipment named with 81 characters", eq({ name: "x".repeat(81) }), "Give each piece of equipment a name (up to 80 characters)."],
      ["a negative equipment cost", eq({ costCents: -1 }), "An equipment cost must be $0 or more."],
      ["a blank equipment cost", eq({ costCents: "" }), "An equipment cost must be $0 or more."],
      ["no equipment cost", eq({ costCents: null }), "An equipment cost must be $0 or more."],
      ["an equipment cost that isn't a number", eq({ costCents: "lots" }), "An equipment cost must be $0 or more."],
      ["an equipment cost over a billion dollars", eq({ costCents: 1e11 + 1 }), "An equipment cost must be $0 or more."],
      ["a people list that isn't a list", { ...good, people: { name: "Pat" } }, "The people list isn't valid."],
      ["51 people", { ...good, people: row(51, i => ({ ...good.people[0], id: "p" + i })) }, "Up to 50 people rows."],
      ["a person with no name", pp({ name: "" }), "Give each person a name (up to 80 characters)."],
      ["a linked user 0", pp({ userId: 0 }), "A person's linked user isn't valid."],
      ["a linked user 2.5", pp({ userId: 2.5 }), "A person's linked user isn't valid."],
      ["a linked user that isn't a number", pp({ userId: "pat" }), "A person's linked user isn't valid."],
      ["negative annual pay", pp({ annualPayCents: -100 }), "Annual pay must be $0 or more."],
      ["0 hours a week", pp({ hoursPerWeek: 0 }), "A person's hours a week must be 1 to 100."],
      ["101 hours a week", pp({ hoursPerWeek: 101 }), "A person's hours a week must be 1 to 100."],
      ["hours a week that aren't a number", pp({ hoursPerWeek: "many" }), "A person's hours a week must be 1 to 100."],
      ["0 weeks a year", pp({ weeksPerYear: 0 }), "A person's weeks a year must be 1 to 52."],
      ["53 weeks a year", pp({ weeksPerYear: 53 }), "A person's weeks a year must be 1 to 52."],
      ["a negative home area", hm({ totalSqFt: -1 }), "The home's total area must be 0 to 100,000 square feet."],
      ["a home over 100,000 square feet", hm({ totalSqFt: 100001 }), "The home's total area must be 0 to 100,000 square feet."],
      ["a business area that isn't a number", hm({ businessSqFt: "half" }), "The business area must be 0 to 100,000 square feet."],
      ["a business area bigger than the home", hm({ businessSqFt: 2001 }), "The business area can't be more than the home's total area."],
      ["home costs that aren't a list", hm({ costs: "rent" }), "The home cost list isn't valid."],
      ["51 home costs", hm({ costs: row(51, i => ({ id: "h" + i, kind: "rent", amountCents: 100, per: "month" })) }), "Up to 50 home cost rows."],
      ["a home cost label of 81 characters", hc({ label: "y".repeat(81) }), "A home cost's label can be up to 80 characters."],
      ["a home cost of an unknown kind", hc({ kind: "garage" }), "A home cost's kind isn't one of the choices."],
      ["a home cost per week", hc({ per: "week" }), "A home cost is per month or per year."],
      ["a negative home cost", hc({ amountCents: -5 }), "A home cost must be $0 or more."],
      ["a home cost with no amount", hc({ amountCents: undefined }), "A home cost must be $0 or more."],
    ];
    for (const [what, shopRate, message] of cases) {
      const a = await call({ action: "saveShopRate", shopRate });
      ok(`refused, ${what}: ${message}`, a.status === 400 && a.body.status === "error" && a.body.message === message);
    }
    ok("nothing refused was saved", d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value === before);
    const edges = [
      ["a piece over 1 year and one over 40, a year typed as text", { ...good, equipment: [{ ...good.equipment[0], years: 1 }, { ...good.equipment[0], id: "b", years: 40 }, { ...good.equipment[0], id: "c", years: "5" }] }],
      ["a cost of exactly $0 and one of a billion dollars", { ...good, equipment: [{ ...good.equipment[0], costCents: 0 }, { ...good.equipment[0], id: "b", costCents: 1e11 }] }],
      ["50 rows of each", { ...good, equipment: row(50, i => ({ ...good.equipment[0], id: "e" + i })), people: row(50, i => ({ ...good.people[0], id: "p" + i })),
        home: { ...HOME, costs: row(50, i => ({ id: "h" + i, kind: "rent", amountCents: 100, per: "month" })) } }],
      ["hours of 1 and 100 a week, weeks of 1 and 52, blank hours", { ...good, people: [{ ...good.people[0], hoursPerWeek: 1, weeksPerYear: 52 }, { ...good.people[0], id: "p2", hoursPerWeek: 100, weeksPerYear: 1 }, { ...good.people[0], id: "p3", hoursPerWeek: "", weeksPerYear: "" }] }],
      ["a home of 100,000 square feet, all of it the business", hm({ totalSqFt: 100000, businessSqFt: 100000 })],
      ["blank square feet (none)", hm({ totalSqFt: "", businessSqFt: "" })],
      ["a label of 80 characters", hc({ label: "y".repeat(80) })],
      ["a home cost with no kind or per", hc({ kind: "", per: "" })],
    ];
    for (const [what, shopRate] of edges) {
      const a = await call({ action: "saveShopRate", shopRate });
      ok(`accepted, ${what}`, a.status === 200 && a.body.status === "ok");
    }
    const last = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value);
    ok("a blank kind is saved as Other, a blank per as per year", last.home.costs[0].kind === "other" && last.home.costs[0].per === "year");
    let a = await call({ action: "saveShopRate", shopRate: hm({ includeInTaxPacket: "true" }) });
    ok("the tax packet tick is on only when it is exactly true", a.status === 200 && JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'shopRate'")[0].value).home.includeInTaxPacket === false);
  }

  console.log("\n=== The tax packet's home office ===");
  {
    const save = (home) => call({ action: "saveShopRate", shopRate: { period: "2025", hoursPerWeek: 40, weeksPerYear: 50, home } });
    const packet = (from = "2025-01-01", to = "2025-12-31") => call({ action: "getTaxPacketExtras", dateFrom: from, dateTo: to });
    await save(HOME);
    let a = await packet();
    ok("while the tick is off, the tax packet has no home office", a.status === 200 && !("homeOffice" in a.body));
    await save({ ...HOME, includeInTaxPacket: true });
    a = await packet();
    const h = a.body.homeOffice;
    ok("ticked, it has the method, the share and the square footage", h && h.method === "actual" && h.share === 0.25 && h.sharePct === 25 && same(h.sqFt, { total: 2000, business: 500, simplified: 300 }));
    ok("…a year's figure by each method, in cents", h.yearlyCents === 551000 && h.actualCents === 551000 && h.simplifiedCents === 150000 && h.totalYearlyCents === 2204000);
    ok("…a line for each typed cost, then the shared expenses by category", same(h.lines, [
      { label: "Example mortgage", kind: "mortgage", yearlyCents: 1800000, businessCents: 450000 },
      { label: "Example insurance", kind: "insurance", yearlyCents: 120000, businessCents: 30000 },
      { label: "Property tax", kind: "propertyTax", yearlyCents: 240000, businessCents: 60000 },
      { label: "Other", kind: "other", yearlyCents: 12000, businessCents: 3000 },
      { label: "Example water", kind: "sharedExpenses", count: 1, yearlyCents: 8000, businessCents: 2000 },
      { label: "Shared home costs", kind: "sharedExpenses", count: 2, yearlyCents: 24000, businessCents: 6000 }]));
    ok("…and Schedule C line 30, Business use of home", h.scheduleCLine === "30" && h.scheduleCLabel === "Business use of home");
    a = await packet("2025-03-01", "2025-03-31");
    ok("the shared expenses come from the packet's dates; the typed costs stay a year's", same(a.body.homeOffice.lines.filter(l => l.kind === "sharedExpenses").map(l => [l.label, l.yearlyCents]), [["Shared home costs", 20000]]) &&
      a.body.homeOffice.lines[0].yearlyCents === 1800000 && a.body.homeOffice.yearlyCents === Math.round((2172000 + 20000) * 0.25));
    await save({ ...HOME, method: "simplified", includeInTaxPacket: true });
    a = await packet();
    ok("by the simplified method, the year's figure is $5 × 300 square feet", a.body.homeOffice.method === "simplified" && a.body.homeOffice.yearlyCents === 150000);
    await save({ ...HOME, totalSqFt: 0, businessSqFt: 0, includeInTaxPacket: true });
    a = await packet();
    ok("ticked but with no square footage, it has no home office", a.status === 200 && !("homeOffice" in a.body));
    d1._raw.run("DELETE FROM global_settings WHERE key = 'shopRate'");
    a = await packet();
    ok("with no Shop rate saved, it has no home office", a.status === 200 && !("homeOffice" in a.body));
    await save({ ...HOME, includeInTaxPacket: true });
  }

  console.log("\n=== A database from before migration 0123 ===");
  {
    const old = await freshDb("0123");
    const oldCall = callOn({ DB: old, TIMEZONE: "America/Chicago" });
    const oc = (name) => old.q("SELECT id FROM expense_categories WHERE name = ?", name)[0].id;
    old._raw.run("INSERT INTO expenses (expenseDate, description, categoryId, amountCents, businessUsePct, createdAt, updatedAt) VALUES ('2025-04-01','Example insurance',?,84000,100,'t','t')", [oc("Insurance")]);
    const cats = await L.listExpenseCategories(old);
    ok("its categories read as not shared", cats.length > 0 && cats.every(c => c.sharedHome === false));
    const r = await L.computeShopRate(old, { period: "2025", hoursPerWeek: 40, weeksPerYear: 50, home: HOME }, { today: Y2025 });
    ok("the Shop rate still works, with the typed home costs only", same(r.home.shared, []) && r.home.yearlyCents === Math.round(2172000 * 0.25) && r.runningCents === 84000 + 543000);
    old._raw.run("INSERT INTO global_settings (key, value) VALUES ('shopRate', ?)", [JSON.stringify({ period: "2025", hoursPerWeek: 40, weeksPerYear: 50, home: { ...HOME, includeInTaxPacket: true } })]);
    const a = await oldCall({ action: "getTaxPacketExtras", dateFrom: "2025-01-01", dateTo: "2025-12-31" });
    ok("the tax packet's home office works too", a.status === 200 && a.body.homeOffice.lines.length === 4 && a.body.homeOffice.yearlyCents === 543000);
    const s = await oldCall({ action: "saveExpenseCategory", category: { name: "Example old", deductionType: "none" } });
    ok("a category can still be saved without the tick", s.status === 200);
  }

  console.log("\n=== Who may ===");
  {
    const tries = [
      ["getShopRate", { action: "getShopRate" }, ["admin"]],
      ["saveShopRate", { action: "saveShopRate", shopRate: { period: "2025", hoursPerWeek: 40, weeksPerYear: 50 } }, ["admin"]],
      ["getTaxPacketExtras", { action: "getTaxPacketExtras", dateFrom: "2025-01-01", dateTo: "2025-12-31" }, ["admin", "manager"]],
      ["saveExpenseCategory", { action: "saveExpenseCategory", category: { id: waterId, name: "Example water", deductionType: "none", sharedHome: true } }, ["admin", "manager"]],
    ];
    const names = { admin: "Admin", manager: "Manager", staff: "Back office", production: "Production" };
    for (const [action, body, allowed] of tries) {
      for (const role of ["admin", "manager", "staff", "production"]) {
        globalThis.__role441 = role;
        const a = await call(body);
        const may = allowed.includes(role);
        ok(`${action}, ${names[role]} ${may ? "may" : "may not"}`, may ? a.status === 200 : a.status === 403);
      }
    }
    globalThis.__role441 = "admin";
    ok("the built-in roles say the same: the Shop rate is the Admin's alone", roles.lowest("getShopRate") === "admin" && roles.lowest("saveShopRate") === "admin");
    ok("…the tax packet and the expense categories start at Manager", roles.lowest("getTaxPacketExtras") === "manager" && roles.lowest("saveExpenseCategory") === "manager");
    globalThis.__role441 = "manager";
    const m = await call({ action: "getTaxPacketExtras", dateFrom: "2025-01-01", dateTo: "2025-12-31" });
    ok("a Manager's tax packet shows the home office once ticked (as built)", m.status === 200 && m.body.homeOffice && m.body.homeOffice.yearlyCents === 551000);
    globalThis.__role441 = "admin";
  }

  finished = true;
  const { counts } = require("./testlib/check");
  console.log(`\n${counts().passed} passed, ${counts().failed} failed`);
})().catch(e => { console.error(e); process.exit(1); });
