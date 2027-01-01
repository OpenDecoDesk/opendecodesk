process.env.TZ = "UTC";
// Phase 9's server answers on the paths the other phase 9 tests leave alone (a V8 block-coverage pass found them):
//   * every phase 9 action when db.js answers in another shape — an id as a bare number, nothing at all, a list as the
//     list itself or as nothing — and when db.js throws: a database without migrations/0122 (503), "… not found" (404),
//     an error with no message (thrown on, never answered as a 400);
//   * the job ticket when its reads come back empty or fail (the shop, the product's designs, a line's own designs, the
//     graphics, designs and thread lists), with blank names, a design no longer on file and thread lists that aren't lists;
//   * the time clock with no user behind the sign-in; Scheduling's plan from a day before today; the settings saved when
//     the "before" read fails; a receipt with no cost when the average cost can't be read; usage rules answered by the
//     list read again; findOrder on an order with no placed date;
//   * listOrgsAdmin's globalNet30 and getDecorationSettings' transferStockLeft when their reads fail;
//   * the cart's estimateShipDate with a line's options, empty reads and a failing one;
//   * /api/catalog's shipEstimate (the shop's tick AND Scheduling on);
//   * admin-users.js: a person's hourly rate (who may set it, their own, the range, a blank one, a write that finds nobody).
// Real db.js, capacity.js, permissions.js, orders.js, catalog.js and admin-users.js on sql.js; db.js answers are replaced
// only for the one request that needs it. The clock is fixed and the business zone is America/Chicago. Invented data only.
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ADMIN_ORIGIN, shopOrigin } = require("./testlib/hosts.js");
const { makeAuth } = require("./testlib/auth-harness");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- The clock ----
const RealDate = Date;
globalThis.__now432 = Date.parse("2026-12-01T05:30:00.000Z");   // Monday 30 November, 23:30 in Chicago
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(globalThis.__now432); }
  static now() { return globalThis.__now432; }
}
globalThis.__FixedDate432 = FixedDate;
const later = (ms) => { globalThis.__now432 += ms; };

// ---- Who is signed in: a built-in role, "ghost" (let in, but no user behind it), or null ----
const LEVELS = {};
for (const k of Object.keys(roles.DEFAULT_ROLES)) LEVELS[k] = roles.effectivePermissions(roles.DEFAULT_ROLES[k]);
const USER_ID = { admin: 1, manager: 2, staff: 3, production: 4 };
const authSrc = `
const __LV432 = ${JSON.stringify(LEVELS)}, __ID432 = ${JSON.stringify(USER_ID)};
const __rank432 = (l) => l === "full" ? 3 : l === "edit" ? 2 : l === "read" ? 1 : 0;
const __user432 = () => { const k = globalThis.__who432;
  return k && __LV432[k] ? { id: __ID432[k], email: k + "@example.test", name: k, role: k, roleInfo: { key: k, locked: k === "admin" }, pending: null, bootstrap: false } : null; };
const __realAdminUser432 = () => __user432();
let adminUser = __realAdminUser432;
globalThis.__setAdminUser432 = (present) => { adminUser = present ? __realAdminUser432 : undefined; };
const adminLevel = (request, fn) => { if (globalThis.__who432 === "ghost") return "full"; const u = __user432(); if (!u) return "none"; if (u.role === "admin") return "full"; return __LV432[u.role][fn] || "none"; };
const adminCan = (request, fn, level) => __rank432(adminLevel(request, fn)) >= __rank432(level || "read");
const requireAdmin = async (env, host, key, request, msg, need) => {
  if (globalThis.__who432 === "ghost") return null;
  const u = __user432();
  if (!u) return jsonResponse({ status: "error", message: "Unauthorized" }, 401);
  const okay = u.role === "admin" || need === "*" || (Array.isArray(need) && need.some(([fn, l]) => adminCan(request, fn, l)));
  return okay ? null : jsonResponse({ status: "error", code: "forbidden", message: "Your role can't do this. Ask an admin." }, 403);
};
const adminActor = () => (globalThis.__who432 || "nobody") + "@example.test";
`;
// db.js functions a check may answer for, one request at a time: globalThis.__ov432[name] = (real, ...args) => answer.
const OVERRIDABLE = ["getOrgById", "getOrderById", "listProductDesigns", "listOrderItemDesigns", "getGlobalSettings", "listCapacityResources", "getCapacityJobs",
  "listCapacityExceptions", "getCapacitySettings", "setCapacitySettings", "saveCapacityResource", "listSupplies", "saveSupply", "receiveSupply", "voidSupplyMovement",
  "saveSupplyUsage", "listSupplyUsage", "listSupplyMovements", "myTimeStatus", "listTimeEntries", "saveTimeEntry", "getShipEstimateInputs"];
const ovSrc = OVERRIDABLE.map(n => `{ const real = ${n}; ${n} = async function (...a) { const o = (globalThis.__ov432 || {})[${JSON.stringify(n)}]; return o ? o(real, ...a) : real(...a); }; }`).join("\n");
globalThis.__ov432 = {};
globalThis.__f432 = { timeClock: true };
const S = new Function("const Date = globalThis.__FixedDate432;\n" +
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  authSrc + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/capacity.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false, retryAfter: 0 }); const rateLimitResponse = (r) => jsonResponse({ status: 'error', retryAfter: r }, 429);\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {};\n" +
  "const getCatalogData = async () => ({ subdomainMap: { club: 'club', school: 'school' }, orgs: {}, features: globalThis.__f432 });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({ configured: false }), getOrgDomainStatus = async () => ({ configured: false });\n" +
  strip(read("functions/_lib/db.js")) + "\n" + ovSrc + "\n" + strip(read("functions/_lib/quickbooks.js")) + "\n" + strip(read("functions/api/orders.js")) +
  "\nreturn { post: onRequestPost, getPublicCatalogData };")();

const logged = [];
const realError = console.error;
console.error = (...a) => { logged.push(a.map(x => x && x.message ? x.message : String(x)).join(" ")); };
process.on("unhandledRejection", (e) => { realError(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

// A database whose matching statements answer or fail as a check needs: hook(sql, params) → { first?, all?, run? } or null.
function hooked(d1, hook) {
  return {
    _raw: d1._raw, q: d1.q, batch: (s) => d1.batch(s),
    prepare(sql) {
      const wrap = (b, params) => { const h = hook(sql, params); if (!h) return { ...b };
        return { ...b, first: h.first ? (...a) => h.first(b, ...a) : b.first, all: h.all ? (...a) => h.all(b, ...a) : b.all, run: h.run ? (...a) => h.run(b, ...a) : b.run }; };
      const base = d1.prepare(sql);
      return Object.assign(wrap(base, []), { bind: (...p) => wrap(base.bind(...p), p) });
    },
  };
}
const boom = (msg) => async () => { throw new Error(msg); };

const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const T0 = "2026-11-02T15:00:00.000Z";
async function freshDb() {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1), ('school','school','Example School District','t','t',1);
    INSERT INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"America/Chicago","country":"US"}');`);
  for (const [role, id] of Object.entries(USER_ID)) d1._raw.exec(`INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (${id}, '${role}@example.com', 'Example ${role}', '${role}', '${T0}', '${T0}', 2000)`);
  return d1;
}

(async () => {
  const d1 = await freshDb();
  const q = (sql, ...p) => d1.q(sql, ...p);
  const call = async (db, body, url = ADMIN_ORIGIN + "/api/orders") => {
    const waits = [];
    const res = await S.post({ env: { DB: db }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url, json: async () => body, headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const as = async (who, body, db = d1) => { const was = globalThis.__who432; globalThis.__who432 = who; try { return await call(db, { key: "x", ...body }); } finally { globalThis.__who432 = was; } };
  const admin = (body, db) => as("admin", body, db);
  // One request with db.js answering for some functions; the overrides end with it.
  const withOv = async (ov, run) => { globalThis.__ov432 = ov; try { return await run(); } finally { globalThis.__ov432 = {}; } };
  const audits = (action) => q("SELECT * FROM audit_log WHERE action = ? ORDER BY id", action).map(a => ({ ...a, d: JSON.parse(a.detail || "{}") }));
  const lastAudit = (action) => audits(action).slice(-1)[0] || null;
  const err = (r, status, message) => r.status === status && r.body.status === "error" && (message === undefined || r.body.message === message);
  const NOT_READY = "The database needs an update first (migrations/0122_shop_floor.sql). Run the migrations, then try again.";
  const noTable = (name) => async () => { throw new Error("D1_ERROR: no such table: " + name + ": SQLITE_ERROR"); };

  // =====================================================================================================================
  console.log("=== db.js answering in another shape ===");
  {
    let r = await withOv({ saveCapacityResource: async () => ({}) }, () => admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Pat Example" } }));
    ok("a person saved with no id in the answer: the answer's id is null, and so is the audit's", r.status === 200 && r.body.id === null && lastAudit("capacity.resource_saved").d.id === null &&
      lastAudit("capacity.resource_saved").d.name === "Pat Example");
    r = await withOv({ saveCapacityResource: async () => ({}) }, () => admin({ action: "saveCapacityResource", resource: { id: 7, kind: "machine" } }));
    ok("…a change to person 7 answered with nothing: the id sent is the id, the name blank", r.status === 200 && r.body.id === 7 && same(lastAudit("capacity.resource_saved").d, { id: 7, kind: "machine", name: "" }));
    r = await withOv({ saveCapacityResource: async () => 12 }, () => admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Sam Example" } }));
    ok("an id answered as a bare number is the id", r.status === 200 && r.body.id === 12 && lastAudit("capacity.resource_saved").d.id === 12);
    r = await withOv({ saveCapacityResource: async () => ({ resource: { id: 13 } }) }, () => admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Lee Example" } }));
    ok("…and one inside { resource } is too", r.body.id === 13);
    r = await withOv({ saveCapacityResource: async () => ({ id: -4 }) }, () => admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Ali Example" } }));
    ok("an id that isn't a whole number above zero is no id", r.status === 200 && r.body.id === null);

    r = await withOv({ saveSupply: async () => 9 }, () => admin({ action: "saveSupply", supply: { note: "x" } }));
    ok("a supply saved, answered as a bare id: that id, no supply, and the audit names nothing blank as undefined", r.status === 200 && r.body.id === 9 && r.body.supply === null &&
      same(lastAudit("supply.saved").d, { id: 9, name: "", kind: "", unit: "", reorderLevel: null, active: null }));
    r = await withOv({ saveSupply: async () => ({}) }, () => admin({ action: "saveSupply", supply: { id: 21, name: "Tearaway backing" } }));
    ok("…answered with {}: the id sent", r.status === 200 && r.body.id === 21 && r.body.supply === null && lastAudit("supply.saved").d.id === 21);
    r = await withOv({ saveSupply: async () => undefined }, () => admin({ action: "saveSupply", supply: { name: "Bobbins" } }));
    ok("…answered with nothing and no id sent: null", r.status === 200 && r.body.id === null && r.body.supply === null);

    r = await withOv({ listSupplies: async () => [{ id: 1, name: "Cutaway backing", avgCostCents: 120 }] }, () => admin({ action: "listSupplies" }));
    ok("a supplies list answered as the list itself is the list", r.status === 200 && same(r.body.supplies, [{ id: 1, name: "Cutaway backing", avgCostCents: 120 }]));
    r = await withOv({ listSupplies: async () => [{ id: 1, name: "Cutaway backing", avgCostCents: 120 }] }, () => as("production", { action: "listSupplies" }));
    ok("…still without what it costs for a role that isn't shown costs", r.status === 200 && same(r.body.supplies, [{ id: 1, name: "Cutaway backing" }]));
    r = await withOv({ listSupplies: async () => null }, () => admin({ action: "listSupplies" }));
    ok("…and answered with nothing, an empty list", r.status === 200 && same(r.body.supplies, []));

    let given = null;   // the audit entry goes to db.js, which saves it in the same batch as the receipt (test799)
    r = await withOv({ receiveSupply: async (real, db, x) => { given = x.audit; return {}; } }, () => admin({ action: "receiveSupply", supplyId: 5, qty: 2, totalCostCents: 100 }));
    ok("a receipt answered without the supply: supply null, the audit as sent", r.status === 200 && r.body.supply === null && given.action === "supply.received" && same(given.detail, { supplyId: 5, qty: 2, totalCostCents: 100, note: "" }));
    r = await withOv({ voidSupplyMovement: async () => ({ ok: true }) }, () => admin({ action: "voidSupplyMovement", id: 3 }));
    ok("a void answered without the supply: supply null", r.status === 200 && r.body.supply === null && lastAudit("supply.movement_voided").d.id === 3);

    r = await withOv({ saveTimeEntry: async () => ({}) }, () => admin({ action: "saveTimeEntry", entry: { id: 44 } }));
    ok("a time entry fixed, answered with {}: the id sent, no entry, blanks audited as null", r.status === 200 && r.body.id === 44 && r.body.entry === null &&
      same(lastAudit("time.entry_saved").d, { id: 44, startedAt: null, endedAt: null, note: "" }));
    r = await withOv({ saveTimeEntry: async () => ({}) }, () => admin({ action: "saveTimeEntry", entry: { startedAt: "2026-11-30T14:00:00.000Z", endedAt: "2026-11-30T15:00:00.000Z" } }));
    ok("…a new one with no id anywhere: null, its times audited", r.body.id === null && lastAudit("time.entry_saved").d.id === null && lastAudit("time.entry_saved").d.endedAt === "2026-11-30T15:00:00.000Z");
    r = await withOv({ saveTimeEntry: async () => ({ entry: { id: 45, rateCents: 2000 } }) }, () => admin({ action: "saveTimeEntry", entry: { startedAt: "2026-11-30T14:00:00.000Z" } }));
    ok("…one inside { entry }: its id and the entry", r.status === 200 && r.body.id === 45 && same(r.body.entry, { id: 45, rateCents: 2000 }));

    // The usage rules: saved, then read again when the save answers neither a list nor { usage }.
    const sid = (await admin({ action: "saveSupply", supply: { name: "Cutaway backing", kind: "backing", unit: "sheet" } })).body.id;
    let saw = null;
    r = await withOv({ saveSupplyUsage: async (real, db, rows) => { saw = await real(db, rows); return { ok: true }; } },
      () => admin({ action: "saveSupplyUsage", rows: [{ supplyId: sid, decorationType: "embroidery", perPiece: 1 }] }));
    ok("usage rules saved with an answer that isn't the list: the list is read again and answered", r.status === 200 && r.body.usage.length === 1 && r.body.usage[0].supplyId === sid &&
      r.body.usage[0].perPiece === 1 && !!saw && saw.usage.length === 1);
    ok("…and audited with how many rules there are", same(lastAudit("supply.usage_set").d, { rules: 1 }));
    r = await withOv({ saveSupplyUsage: async () => [{ id: 1, supplyId: sid, perPiece: 2 }] }, () => admin({ action: "saveSupplyUsage", rows: [] }));
    ok("…a save answered as the list itself: that list", r.status === 200 && same(r.body.usage, [{ id: 1, supplyId: sid, perPiece: 2 }]) && lastAudit("supply.usage_set").d.rules === 1);
  }

  // =====================================================================================================================
  console.log("\n=== db.js throwing ===");
  {
    const cases = [
      ["listCapacityResources", { action: "listCapacityResources" }, "the people and machines list"],
      ["getCapacitySettings", { action: "getCapacitySettings" }, "the Scheduling settings"],
      ["listSupplyMovements", { action: "listSupplyMovements" }, "a supply's history"],
      ["listSupplyUsage", { action: "listSupplyUsage" }, "the usage rules"],
      ["myTimeStatus", { action: "myTimeStatus" }, "one's own time status"],
      ["listTimeEntries", { action: "listTimeEntries", from: "2026-11-01", to: "2026-11-30" }, "the time entries"],
    ];
    for (const [fn, body, what] of cases) {
      const r = await withOv({ [fn]: noTable("x") }, () => admin(body));
      ok(`${what} on a database without the update: 503 saying so`, err(r, 503, NOT_READY));
    }
    let r = await withOv({ listSupplies: async () => { throw new Error("That supply was not found"); } }, () => admin({ action: "listSupplies" }));
    ok("an error in words that says not found: 404 with those words", err(r, 404, "That supply was not found"));
    r = await withOv({ listSupplies: async () => { const e = new Error("Pick a supply"); e.userFacing = true; return Promise.reject(e); } }, () => admin({ action: "listSupplies" }));
    ok("…one marked for the user: 400 with its words", err(r, 400, "Pick a supply"));
    let threw = null;
    try { await withOv({ listSupplies: async () => { throw new Error(); } }, () => admin({ action: "listSupplies" })); } catch (e) { threw = e; }
    ok("an error with no message is not answered as the user's mistake: it is thrown on", !!threw && threw.message === "");
    threw = null;
    try { await withOv({ listSupplies: async () => { throw null; } }, () => admin({ action: "listSupplies" })); } catch (e) { threw = e === null ? "null" : e; }
    ok("…and so is a throw of nothing at all", threw === "null");
    threw = null;
    try { await withOv({ listSupplies: async () => { throw new Error("D1_ERROR: database is locked"); } }, () => admin({ action: "listSupplies" })); } catch (e) { threw = e; }
    ok("…and a database error that isn't a missing table", !!threw && /database is locked/.test(threw.message));
  }

  // =====================================================================================================================
  console.log("\n=== The time clock with no user behind the sign-in ===");
  {
    let r = await as("ghost", { action: "clockIn" });
    ok("let in with no user: clocking in asks to sign in as oneself", err(r, 400, "Sign in as yourself to use the time clock.") && q("SELECT count(*) n FROM time_entries")[0].n === 0);
    globalThis.__setAdminUser432(false);
    r = await as("ghost", { action: "myTimeStatus" });
    globalThis.__setAdminUser432(true);
    ok("…and where there is no way to ask who it is, the same", err(r, 400, "Sign in as yourself to use the time clock."));
    r = await as("production", { action: "clockIn" });
    ok("a real person clocks in as before", r.status === 200 && r.body.time.clockedIn === true);
    r = await withOv({ myTimeStatus: noTable("time_entries") }, () => as("production", { action: "clockOut" }));
    ok("clocked out, then the status read fails on an old database: 503, the clock-out kept", err(r, 503, NOT_READY) && lastAudit("time.clocked_out").d.userId === 4);
    r = await admin({ action: "listTimeEntries", to: "2026-11-30" });
    ok("time entries with no first day: refused", err(r, 400, "Pick the dates as YYYY-MM-DD, the first on or before the last."));
    r = await admin({ action: "getTimesheet", from: "2026-11-01" });
    ok("…and a timesheet with no last day", err(r, 400, "Pick the dates as YYYY-MM-DD, the first on or before the last."));
  }

  // =====================================================================================================================
  console.log("\n=== The capacity plan and the Scheduling settings ===");
  {
    let r = await admin({ action: "getCapacityPlan", startDay: "2026-11-23" });
    ok("the plan from a Monday before today shows that week (today is the 30th in Chicago)", r.status === 200 && r.body.today === "2026-11-30" && r.body.startDay === "2026-11-23" && r.body.weeks === 1);
    r = await withOv({ getCapacityJobs: async () => null, listCapacityResources: async () => null, listCapacityExceptions: async () => null }, () => admin({ action: "getCapacityPlan" }));
    ok("reads answered with nothing: an empty plan, no people, no days off — not an error", r.status === 200 && same(r.body.resourceList, []) && same(r.body.exceptions, []) && Array.isArray(r.body.jobs) && r.body.jobs.length === 0);

    const before = (await admin({ action: "getCapacitySettings" })).body.capacity;
    let reads = 0;
    r = await withOv({ getCapacitySettings: async (real, db) => { if (++reads === 1) throw new Error("disk I/O error"); return real(db); } },
      () => admin({ action: "updateCapacitySettings", capacity: { ...before, chunkMinutes: 20 } }));
    ok("Scheduling saved when the settings before can't be read: saved, audited from nothing", r.status === 200 && r.body.capacity.chunkMinutes === 20 &&
      lastAudit("settings.capacity_set").d.from === null && lastAudit("settings.capacity_set").d.to.chunkMinutes === 20);
    r = await withOv({ setCapacitySettings: async () => ({ value: { chunkMinutes: 10, planWeeks: 4 } }) }, () => admin({ action: "updateCapacitySettings", capacity: { chunkMinutes: 10 } }));
    ok("…a save answering { value }: that value", r.status === 200 && same(r.body.capacity, { chunkMinutes: 10, planWeeks: 4 }) && same(lastAudit("settings.capacity_set").d.to, { chunkMinutes: 10, planWeeks: 4 }));
    r = await withOv({ setCapacitySettings: async () => null }, () => admin({ action: "updateCapacitySettings", capacity: { chunkMinutes: 10 } }));
    ok("…a save answering nothing: the settings are read again (still 20-minute chunks)", r.status === 200 && r.body.capacity.chunkMinutes === 20 && lastAudit("settings.capacity_set").d.to.chunkMinutes === 20);
  }

  // =====================================================================================================================
  console.log("\n=== Supplies: a receipt with no cost ===");
  {
    const sid = (await admin({ action: "saveSupply", supply: { name: "Needles 75/11", kind: "needle", unit: "each", avgCostCents: 40 } })).body.id;
    const sick = hooked(d1, (sql) => /SELECT avgCostCents FROM supplies WHERE id = \?/.test(sql) ? { first: boom("disk I/O error") } : null);
    let r = await admin({ action: "receiveSupply", supplyId: sid, qty: 10 }, sick);
    ok("no cost sent and the average cost can't be read: it comes in at $0, not an error", r.status === 200 && lastAudit("supply.received").d.totalCostCents === 0 &&
      q("SELECT quantity FROM supplies WHERE id = ?", sid)[0].quantity === 10);
    const free = (await admin({ action: "saveSupply", supply: { name: "Free sample thread", kind: "thread", unit: "cone" } })).body.id;
    r = await admin({ action: "receiveSupply", supplyId: free, qty: 3 });
    ok("…and a supply with no average cost yet comes in at $0 too", r.status === 200 && lastAudit("supply.received").d.totalCostCents === 0);
  }

  // =====================================================================================================================
  console.log("\n=== Scanning and the job ticket ===");
  {
    d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('CLUB-0','club','Example Club','pat@example.com','',1);`);
    let r = await admin({ action: "findOrder", orderId: "club-0/7" });
    ok("findOrder on an order with no placed date: found, placedAt blank", r.status === 200 && r.body.orderId === "CLUB-0" && r.body.placedAt === "");

    const bare = { orderId: "CLUB-T", orgId: "club" };
    r = await withOv({ getOrderById: async (real, db, id) => id === "CLUB-T" ? bare : real(db, id), getOrgById: boom("disk I/O error") }, () => admin({ action: "getJobTicket", orderId: "CLUB-T" }));
    ok("a ticket for an order with no lines, whose shop can't be read: the shop's id stands in, blanks are blank", r.status === 200 &&
      same(r.body.ticket, { orderId: "CLUB-T", orgId: "club", shopName: "club", barcode: "CLUB-T", customerName: "", placedAt: "", dueDate: "", rush: false, shippingMethod: "", isTest: false, voided: false, pieces: 0, lines: [] }));

    const order = { orderId: "CLUB-T", orgId: "club", customerName: "Example Club", placedAt: T0, items: [
      { id: 501, productId: "", name: "", type: "", size: "", qty: "lots", config: { locations: [{ location: "Front", graphicId: 61 }, { location: "Back", graphicId: 62 }] } },
      { id: 502, productId: "cap", name: "Club cap", type: "cap", size: "OS", qty: 2, config: {} },
      { id: 503, productId: "bag", name: "Club bag", type: "bag", size: "OS", qty: 1 },
    ] };
    // The graphics, designs and threads the ticket reads, answered here: blank names, a design with no version, thread lists
    // that aren't lists or aren't JSON, and three thread lookups — one with blank names, one answering no rows object, one failing.
    const GRAPHICS = [{ id: 61, name: "", kind: "embroidery", designId: 71, inkColorsJson: "not json" }, { id: 62, name: "Crest", kind: "screenprint", designId: null, inkColorsJson: null }];
    const DESIGNS = [{ id: 71, name: "", stabilizer: null, stitchCount: null, threadColorsJson: '{"needle":1}' }, { id: 72, name: "Cap logo", stabilizer: "cutaway", stitchCount: 5000, threadColorsJson: '[{"needle":1,"threadId":5}]' },
      { id: 73, name: "Cap star", stabilizer: "", stitchCount: 900, threadColorsJson: '[{"needle":1,"threadId":6}]' }];
    const tdb = hooked(d1, (sql, p) => {
      if (/FROM graphics WHERE id IN/.test(sql)) return { all: async () => ({ results: GRAPHICS.filter(g => p.includes(g.id)) }) };
      if (/FROM designs d/.test(sql)) return { all: async () => ({ results: DESIGNS.filter(d => p.includes(d.id)) }) };
      if (/FROM threads WHERE id IN/.test(sql)) {
        if (p.includes(5)) return { all: async () => ({ results: [{ id: 5, brand: "", code: "", name: "" }] }) };
        if (p.includes(6)) return { all: async () => ({}) };
        return { all: boom("disk I/O error") };
      }
      return null;
    });
    const ov = {
      getOrderById: async (real, db, id) => id === "CLUB-T" ? order : real(db, id),
      listProductDesigns: async (real, db, orgId, pid) => pid === "cap" ? [{ designId: 72, placement: "" }, { designId: 73, placement: "Side" }, { designId: 999, placement: "Gone" }] : [],
      listOrderItemDesigns: async (real, db, itemId) => itemId === 503 ? [
        { location: "", machineFileName: "", designFileName: "bag.dst", stitchCount: 1200, threadColors: "red", notes: "" },
        { location: "Front", machineFileName: "", designFileName: "", stitchCount: 300, threadColors: [{ needle: 1, threadId: 7 }], notes: "Centre it" }] : [],
    };
    r = await withOv(ov, () => admin({ action: "getJobTicket", orderId: "CLUB-T" }, tdb));
    const t = r.body.ticket || { lines: [] }, [a, b, c] = t.lines;
    ok("the ticket answers, with the shop's name read", r.status === 200 && t.shopName === "Example Club" && t.lines.length === 3 && t.pieces === 3);
    ok("a line with blank product details and a quantity that isn't a number: blanks and 0, no colour", !!a && a.productId === "" && a.name === "" && a.type === "" && a.size === "" && a.qty === 0 && a.color === "" && a.barcode === "CLUB-T/501");
    ok("a graphic with no name: blank; ink colours that aren't JSON: none", !!a && a.decorations[0].graphic === "" && same(a.decorations[0].inkColors, []));
    ok("…its design with no name, no version and a thread list that isn't a list: blank, no stitch count, no threads", !!a &&
      same(a.decorations[0].design, { name: "", stitchCount: null, threadColors: [], stabilizer: "" }));
    ok("a graphic with no ink colours and no design: none", !!a && a.decorations[1].graphic === "Crest" && same(a.decorations[1].inkColors, []) && a.decorations[1].design === null);
    ok("a product's designs: a blank placement is blank, a design no longer on file is left out", !!b && same(b.productDesigns.map(d => [d.name, d.placement]), [["Cap logo", ""], ["Cap star", "Side"]]));
    ok("…a thread found with blank brand, code and name: blanks", !!b && same(b.productDesigns[0].threadColors, [{ needle: 1, threadId: 5, brand: "", code: "", name: "" }]));
    ok("…a thread lookup answering no rows: the needle as it was", !!b && same(b.productDesigns[1].threadColors, [{ needle: 1, threadId: 6 }]));
    ok("a line's own designs: the design file's name when no machine file, blank when neither, no location blank", !!c && same(c.lineDesigns.map(d => [d.location, d.fileName, d.notes]), [["", "bag.dst", ""], ["Front", "", "Centre it"]]));
    ok("…threads that aren't a list: none; a thread lookup that fails: the needle as it was", !!c && same(c.lineDesigns[0].threadColors, []) && same(c.lineDesigns[1].threadColors, [{ needle: 1, threadId: 7 }]));

    const empty = hooked(d1, (sql) => /FROM graphics WHERE id IN|FROM designs d/.test(sql) ? { all: async () => ({}) } : null);
    r = await withOv(ov, () => admin({ action: "getJobTicket", orderId: "CLUB-T" }, empty));
    ok("graphics and designs reads answering no rows object: the ticket still prints, without them", r.status === 200 && r.body.ticket.lines[0].decorations[0].graphic === "" &&
      r.body.ticket.lines[0].decorations[0].design === null && same(r.body.ticket.lines[1].productDesigns, []));
    r = await withOv({ ...ov, listProductDesigns: boom("disk I/O error"), listOrderItemDesigns: boom("disk I/O error") }, () => admin({ action: "getJobTicket", orderId: "CLUB-T" }, tdb));
    ok("a product's designs or a line's own designs that can't be read: none, the ticket still prints", r.status === 200 && same(r.body.ticket.lines[1].productDesigns, []) &&
      same(r.body.ticket.lines[2].lineDesigns, []) && r.body.ticket.lines.length === 3);
  }

  // =====================================================================================================================
  console.log("\n=== Global settings reads that fail ===");
  {
    let r = await withOv({ getGlobalSettings: async () => ({ enabledPayments: { net30: true } }) }, () => admin({ action: "listOrgsAdmin" }));
    ok("listOrgsAdmin: Net 30 on in Global settings → globalNet30", r.status === 200 && r.body.globalNet30 === true);
    r = await withOv({ getGlobalSettings: async () => null }, () => admin({ action: "listOrgsAdmin" }));
    ok("…Global settings answering nothing: off", r.status === 200 && r.body.globalNet30 === false && Array.isArray(r.body.orgs));
    r = await withOv({ getGlobalSettings: boom("disk I/O error") }, () => admin({ action: "listOrgsAdmin" }));
    ok("…Global settings that can't be read: off, the shops still listed", r.status === 200 && r.body.globalNet30 === false && r.body.orgs.length === 2);

    d1._raw.exec(`INSERT INTO transfers (orgIdsJson, name, quantity, createdAt, updatedAt) VALUES ('["club"]', 'Club crest transfer', 5, '${T0}', '${T0}')`);
    r = await admin({ action: "getDecorationSettings" });
    ok("getDecorationSettings: a transfer in stock → transferStockLeft", r.status === 200 && r.body.transferStockLeft === true);
    const sick = hooked(d1, (sql) => /FROM transfers WHERE quantity > 0/.test(sql) ? { first: boom("no such table: transfers") } : null);
    r = await admin({ action: "getDecorationSettings" }, sick);
    ok("…the transfers can't be read: none left, the settings still answer", r.status === 200 && r.body.transferStockLeft === false && Array.isArray(r.body.types));
  }

  // =====================================================================================================================
  console.log("\n=== The cart's ship date ===");
  {
    d1._raw.exec(`UPDATE orgs SET showShipEstimate = 1 WHERE orgId = 'club';
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes, decorationType, noBlankNeeded, visible) VALUES
        ('tee','club','shirt','Club tee','flat',2000,'t','t',3,'screenprint',1,1);`);
    await admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Pat Example", weekJson: { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 } } });
    await admin({ action: "saveCapacityResource", resource: { kind: "machine", name: "Press 1", decorationTypes: ["screenprint"], weekJson: { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 } } });
    const shop = (body, db = d1) => call(db, { action: "estimateShipDate", ...body }, shopOrigin("club") + "/api/orders");
    let items = null;
    later(120000);
    let r = await withOv({ getShipEstimateInputs: async (real, db, orgId, its) => { items = its; return real(db, orgId, its); } },
      () => shop({ items: [{ productId: "tee", qty: 10, config: { garmentColor: "Red" } }, { productId: "tee", qty: 2, config: ["not", "options"] }] }));
    ok("a line's options go with it to be planned; options that aren't an object are left out", r.status === 200 && r.body.ok === true && /^\d{4}-\d{2}-\d{2}$/.test(r.body.shipDay) &&
      same(items, [{ productId: "tee", qty: 10, config: { garmentColor: "Red" } }, { productId: "tee", qty: 2 }]));
    r = await withOv({ getShipEstimateInputs: async () => null }, () => shop({ items: [{ productId: "tee", qty: 1 }] }));
    ok("nothing to plan read for the cart: { ok: false }", same(r.body, { status: "ok", ok: false }));
    const before = logged.length;
    r = await withOv({ getShipEstimateInputs: boom("disk I/O error") }, () => shop({ items: [{ productId: "tee", qty: 1 }] }));
    ok("the cart's read failing: { ok: false }, logged — never an error to the customer", r.status === 200 && same(r.body, { status: "ok", ok: false }) &&
      logged.slice(before).some(l => /Ship-date estimate failed/.test(l) && /disk I\/O error/.test(l)));
    later(120000);
    r = await withOv({ getCapacityJobs: async () => null, listCapacityResources: async () => null }, () => shop({ items: [{ productId: "tee", qty: 1 }] }));
    ok("no work and no people read: nobody to make it, { ok: false }", r.status === 200 && same(r.body, { status: "ok", ok: false }));
    later(120000);
    r = await withOv({ getCapacityJobs: async () => null }, () => shop({ items: [{ productId: "tee", qty: 1 }] }));
    ok("no work read but people there: a date", r.status === 200 && r.body.ok === true);
  }

  // =====================================================================================================================
  console.log("\n=== /api/catalog: the cart's ship-date line ===");
  {
    const hostSrc = strip(read("functions/_lib/hostConfig.js")), httpSrc = strip(read("functions/_lib/http.js"));
    const catalog = new Function(hostSrc + "\n" + httpSrc + "\nconst getReadyToShipByOrg = async () => []; const getBlankReadyByOrg = async () => ({});\nlet getCatalogData;\n" +
      "const getCatalogShop = async (env, orgId) => (((await getCatalogData(env)) || {}).orgs || {})[orgId] || null;\n" + strip(read("functions/api/catalog.js")) +
      "\nreturn { get: onRequestGet, set: (f) => { getCatalogData = f; } };")();
    let features = {};
    catalog.set(async () => { const d = await S.getPublicCatalogData(d1); d.features = features; return d; });
    const cat = async (sub) => JSON.parse(await (await catalog.get({ request: { url: shopOrigin(sub) + "/api/catalog" }, env: { DB: d1 } })).text());
    let c = await cat("club");
    ok("a shop with the tick and Scheduling on: shipEstimate", c.catalog.shipEstimate === true);
    features = { scheduling: false };
    c = await cat("club");
    ok("…Scheduling off: no line", c.catalog.shipEstimate === false);
    features = {};
    ok("a shop without the tick: no line", (await cat("school")).catalog.shipEstimate === false);
  }

  // =====================================================================================================================
  console.log("\n=== Users: a person's hourly rate ===");
  {
    const raw = await createD1(); raw._raw.exec(read("schema.sql"));
    let missing = false;
    const ud1 = { _raw: raw._raw, q: raw.q, batch: (s) => raw.batch(s), execFile: raw.execFile,
      prepare: (sql) => (missing && /^UPDATE users SET hourlyRateCents/.test(sql)) ? Object.assign(raw.prepare("UPDATE users SET updatedAt = updatedAt WHERE 0"), { bind: () => raw.prepare("UPDATE users SET updatedAt = updatedAt WHERE 0") }) : raw.prepare(sql) };
    const A = await makeAuth({ d1: ud1 });
    const owner = await A.firstAdmin("Olive Example", "olive@example.com");
    const saveRole = async (name, rank, permissions) => (await A.users({ action: "saveRole", name, rank, permissions }, owner)).body;
    await saveRole("Office lead", 60, { fns: { "settings.users": "edit" } });
    await saveRole("Payroll lead", 70, { fns: { "settings.users": "edit", "costs.view": "read" } });
    await saveRole("Helper", 10, { fns: {} });
    const keyOf = async (name) => ((await A.users({ action: "listRoles" }, owner)).body.roles.find(r => r.name === name) || {}).key;
    const officeKey = await keyOf("Office lead"), payrollKey = await keyOf("Payroll lead");
    const office = await A.addUser(owner, officeKey, "Lee Example", "lee@example.com");
    const payroll = await A.addUser(owner, payrollKey, "Ali Example", "ali@example.com");
    await A.addUser(owner, await keyOf("Helper"), "Sam Example", "sam@example.com");
    const sam = A.user("sam@example.com"), ali = A.user("ali@example.com");
    const upd = (cookie, u, extra) => A.users({ action: "update", id: u.id, name: u.name, email: u.email, ...extra }, cookie);
    let r = await upd(owner, sam, { hourlyRateCents: 1800 });
    ok("an admin sets Sam's rate: saved", r.status === 200 && r.body.status === "ok" && A.user("sam@example.com").hourlyRateCents === 1800);
    ok("…and the answer carries the rate just set", !!r.body.user && r.body.user.hourlyRateCents === 1800);
    const au = A.audit("security.user_updated").slice(-1)[0];
    ok("…the audit has the rate", !!au && JSON.parse(au.detail).after.hourlyRateCents === 1800);
    r = await A.users({ action: "list" }, payroll);
    ok("a role that sees costs sees the rate in the list", r.status === 200 && r.body.users.find(u => u.email === "sam@example.com").hourlyRateCents === 1800);
    r = await A.users({ action: "list" }, office);
    ok("a role that doesn't, doesn't", r.status === 200 && !("hourlyRateCents" in r.body.users.find(u => u.email === "sam@example.com")));
    r = await upd(office, sam, { hourlyRateCents: 2500 });
    ok("…and can't set one (403), nothing changed", r.status === 403 && r.body.message === "Only a role that sees costs can set an hourly rate." && A.user("sam@example.com").hourlyRateCents === 1800);
    r = await upd(office, sam, { name: "Sam Example Jr" });
    ok("…but changes the name without one, the rate left alone", r.status === 200 && A.user("sam@example.com").name === "Sam Example Jr" && A.user("sam@example.com").hourlyRateCents === 1800);
    r = await upd(payroll, ali, { hourlyRateCents: 9000 });
    ok("one's own rate is set by someone else (403)", r.status === 403 && r.body.message === "Your own hourly rate is set by someone else." && A.user("ali@example.com").hourlyRateCents == null);
    const s2 = A.user("sam@example.com");
    for (const bad of [100001, -1, 12.5, "lots"]) {
      r = await upd(payroll, s2, { hourlyRateCents: bad });
      ok(`a rate of ${JSON.stringify(bad)} is refused, nothing changed`, r.status === 400 && r.body.message === "The hourly rate is an amount from $0 to $1,000." && A.user("sam@example.com").hourlyRateCents === 1800);
    }
    r = await upd(payroll, s2, { hourlyRateCents: 100000 });
    ok("$1,000 an hour is the most", r.status === 200 && A.user("sam@example.com").hourlyRateCents === 100000);
    r = await upd(payroll, s2, { hourlyRateCents: "" });
    ok("a blank rate clears it", r.status === 200 && A.user("sam@example.com").hourlyRateCents === null &&
      JSON.parse(A.audit("security.user_updated").slice(-1)[0].detail).after.hourlyRateCents === null);
    r = await upd(owner, ali, { hourlyRateCents: 0 });
    ok("an admin sets $0 for Ali, and the list shows $0 (a rate, not none)", r.status === 200 && A.user("ali@example.com").hourlyRateCents === 0 &&
      (await A.users({ action: "list" }, owner)).body.users.find(u => u.email === "ali@example.com").hourlyRateCents === 0);
    missing = true;
    r = await upd(owner, ali, { hourlyRateCents: 2200 });
    missing = false;
    ok("a rate write that finds nobody: refused in words", r.status === 400 && r.body.message === "That person isn't on file any more." && A.user("ali@example.com").hourlyRateCents === 0);
  }

  finished = true;
})().catch((e) => { realError(e); ok("the test ran without throwing", false); finished = true; });
