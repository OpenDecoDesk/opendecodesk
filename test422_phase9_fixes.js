process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// Phase 9 fixes: real db.js, capacity.js and orders.js glued in one scope on sql.js, invented data.
//   1. A job entry closed automatically (Done on the Run order, Clock out) more than 12 hours after it started is closed
//      at the end of the person's shift if that closed earlier, else 12 hours after the start, and is noted "Closed
//      automatically — check the time" (Timesheets marks it Check). A shorter one closes when it was stopped.
//   2. Clock out always works: a shift over 16 hours is closed and flagged "Over 16 hours — check the time", never left
//      stuck. A manager's edit still keeps a shift to 16 hours and a job to 24.
//   5. The capacity planner's warning names the decoration type by its label ("Screen print"), not its key.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/capacity.js")) + "\n" +
  "const requireAdmin = async () => null;\n" +
  "const adminActor = () => 'owner@example.test';\n" +
  "const adminUser = () => ({ id: 7, role: 'admin', roleInfo: { key: 'admin', locked: true } });\n" +
  "const adminCan = () => true;\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {}, features: {} });\n" +
  "const sendShippingPaymentEmail = async () => true; const sendCancellationEmail = async () => true;\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/quickbooks.js")) + "\n" + strip(read("functions/api/orders.js")) +
  "\nreturn { post: onRequestPost, clockIn, clockOut, myTimeStatus, startJobTime_, stopJobTime_, listTimeEntries, saveTimeEntry, getTimesheet, planCapacity };")();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const H = 3600000;
const at = (base, hours) => new Date(Date.parse(base) + hours * H).toISOString();
const NOTE = "Closed automatically — check the time";
const OVER = "Over 16 hours — check the time";

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const t = "2026-11-02T15:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Example Club','${t}','${t}',1);
    INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes, decorationType) VALUES ('tee','acme','Tee','Club tee','flat',2000,'${t}','${t}',3,'screenprint');
    INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (7,'pat@example.com','Pat Example','production','${t}','${t}',1800);
    INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (8,'sam@example.com','Sam Example','production','${t}','${t}',1200);
    INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (9,'lee@example.com','Lee Example','production','${t}','${t}',1500);
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('ACME-1','acme','Example Club','buyer@example.com','${t}',1,'2026-12-20');
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (1,'ACME-1','acme','tee','Club tee','Tee','M',40,80000,'{"locations":[{"location":"Front","kind":"screenprint","decoration":"screenprint"}]}');
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (2,'ACME-1','acme','tee','Club tee','Tee','L',10,20000,'{"locations":[{"location":"Front","kind":"screenprint","decoration":"screenprint"}]}');
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (3,'ACME-1','acme','tee','Club tee','Tee','S',5,10000,'{"locations":[{"location":"Front","kind":"screenprint","decoration":"screenprint"}]}');
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (4,'ACME-1','acme','tee','Club tee','Tee','XL',5,10000,'{"locations":[{"location":"Front","kind":"screenprint","decoration":"screenprint"}]}');`);
  const entry = async (id) => (await L.listTimeEntries(d1, { from: "2026-10-01", to: "2026-12-31" })).entries.find(e => e.id === id);

  console.log("=== 1. A job left running is capped when it is closed automatically ===");
  {
    const s = await L.startJobTime_(d1, { userId: 7, orderId: "ACME-1", itemId: 1, at: t });
    const r = await L.stopJobTime_(d1, { userId: 7, orderId: "ACME-1", itemId: 1, at: at(t, 26 * 24) });
    const e = await entry(s.entry.id);
    ok("a job started and marked Done 26 days later still closes (the run action is never refused)", r.closed === 1 && !!e.endedAt);
    ok("with no shift to go on, it closes 12 hours after its start", e.endedAt === at(t, 12) && e.minutes === 720);
    ok("it is noted 'Closed automatically — check the time' and flagged for Timesheets", e.note === NOTE && e.check === NOTE);
    ok("its labor is 12 hours at $18.00, not 26 days", e.laborCents === 21600);
    const sheet = await L.getTimesheet(d1, { from: "2026-11-01", to: "2026-11-30", userId: 7 });
    ok("the timesheet counts the capped 12 hours", sheet.totals.jobMinutes === 720 && sheet.totals.laborCents === 21600);
  }
  {
    // A missed shift a manager added, closed 8 hours after the job started; the job is marked Done 3 days later.
    const base = "2026-11-05T13:00:00.000Z";
    await L.saveTimeEntry(d1, { userId: 8, kind: "shift", startedAt: at(base, -1), endedAt: at(base, 8) }, "owner@example.test");
    const s = await L.startJobTime_(d1, { userId: 8, orderId: "ACME-1", itemId: 2, at: base });
    await L.stopJobTime_(d1, { userId: 8, orderId: "ACME-1", itemId: 2, at: at(base, 72) });
    const e = await entry(s.entry.id);
    ok("a job left running past the person's shift closes when that shift ended", e.endedAt === at(base, 8) && e.minutes === 480);
    ok("and is noted and flagged too", e.note === NOTE && e.check === NOTE);
  }
  {
    const base = "2026-11-06T14:00:00.000Z";
    const s = await L.startJobTime_(d1, { userId: 8, orderId: "ACME-1", itemId: 3, at: base });
    await L.stopJobTime_(d1, { userId: 8, orderId: "ACME-1", itemId: 3, at: at(base, 2) });
    const e = await entry(s.entry.id);
    ok("a 2-hour job closes when it was stopped, with no note and no flag", e.endedAt === at(base, 2) && e.note === "" && e.check === "");
    const v = await L.startJobTime_(d1, { userId: 8, orderId: "ACME-1", itemId: 4, at: base });
    const r = await L.stopJobTime_(d1, { userId: 8, orderId: "ACME-1", itemId: 4, at: at(base, 30), voidIt: true });
    const ve = await entry(v.entry.id);
    ok("an undone Start still voids the entry, capped or not", r.closed === 1 && !!ve.voidedAt && !ve.endedAt && ve.check === "");
  }

  console.log("=== 2. Clock out always works; a long shift is flagged ===");
  {
    const base = "2026-11-10T13:00:00.000Z";
    await L.clockIn(d1, { userId: 9, at: base });
    const job = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-1", itemId: 1, at: at(base, 1) });
    const out = await L.clockOut(d1, { userId: 9, at: at(base, 20) });
    ok("clocking out 20 hours after clocking in is not refused", !out.error && !!out.shift && out.shift.endedAt === at(base, 20));
    ok("the shift is saved and flagged 'Over 16 hours — check the time'", out.shift.check === OVER && out.shift.minutes === 1200);
    ok("the person is no longer clocked in", (await L.myTimeStatus(d1, 9)).clockedIn === false);
    const je = await entry(job.entry.id);
    ok("the job they left running closes 12 hours after it started, noted and flagged", out.closedJobs === 1 && je.endedAt === at(base, 13) && je.check === NOTE);
    const again = await L.clockIn(d1, { userId: 9, at: at(base, 24) });
    ok("they can clock in again", !again.error && !!again.entry);
    const ok8 = await L.clockOut(d1, { userId: 9, at: at(base, 32) });
    ok("an 8-hour shift has no flag", !ok8.error && ok8.shift.check === "" && ok8.closedJobs === 0);
    const fix = await L.saveTimeEntry(d1, { id: out.shift.id, startedAt: base, endedAt: at(base, 9) }, "owner@example.test");
    ok("a manager who corrects the shift clears the flag", !fix.error && fix.entry.check === "");
    const long = await L.saveTimeEntry(d1, { id: out.shift.id, startedAt: base, endedAt: at(base, 17) }, "owner@example.test");
    ok("a manager's edit still keeps a shift to 16 hours", long.error === "A shift is 16 hours at most.");
    const longJob = await L.saveTimeEntry(d1, { id: job.entry.id, startedAt: at(base, 1), endedAt: at(base, 26) }, "owner@example.test");
    ok("and a job to 24 hours", longJob.error === "A job entry is 24 hours at most.");
  }

  console.log("=== 5. The planner's warning names the type by its label ===");
  {
    const job = { id: "J1", orderId: "X-1", itemId: 1, qty: 20, type: "screenprint", runMinutes: 1 };
    const res = [{ id: 1, kind: "person", name: "Pat", weekJson: { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 } }];
    const p = L.planCapacity({ jobs: [job], resources: res, startDay: "2026-11-30", days: 7, today: "2026-11-30", typeLabels: { screenprint: "Screen print" } });
    ok("planCapacity with labels: 'No machine set up for Screen print'", p.warnings.includes("No machine set up for Screen print"));
    const k = L.planCapacity({ jobs: [job], resources: res, startDay: "2026-11-30", days: 7, today: "2026-11-30" });
    ok("without labels it still names the key", k.warnings.includes("No machine set up for screenprint"));
    await L.post({ env: { DB: d1 }, waitUntil: () => {}, request: { url: "https://admin.example.com/api/orders", json: async () => ({ key: "x", action: "saveCapacityResource", resource: { kind: "person", name: "Pat", userId: 7, weekJson: { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 } } }), headers: { get: () => null } } });
    const r = await L.post({ env: { DB: d1 }, waitUntil: () => {}, request: { url: "https://admin.example.com/api/orders", json: async () => ({ key: "x", action: "getCapacityPlan", includeUnpaid: true }), headers: { get: () => null } } });
    const b = JSON.parse(await r.text());
    ok("getCapacityPlan answers", r.status === 200 && Array.isArray(b.warnings));
    ok("its warning says 'No machine set up for Screen print', not the key", b.warnings.includes("No machine set up for Screen print") && !b.warnings.some(w => /screenprint/.test(w)));
  }
  finished = true;
})();
