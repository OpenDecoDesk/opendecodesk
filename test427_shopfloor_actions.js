process.env.TZ = "UTC";
// The shop floor's actions (phase 9, migrations/0122) through the real orders.js handler, as each built-in role and
// signed out:
//   * the capacity calendar: getCapacityPlan (today in the business zone, the window, unpaid work, chunks rounded up,
//     late flags, exceptions), people and machines (add, change, switch off), a day's exception, the Scheduling
//     settings by their own action and in Global settings → Save (saveGlobalSettingsAll);
//   * supplies: list, add, receive at average cost (and at the current average when no cost is sent), count, adjust
//     with a note, history pages, void, usage rules; what they cost only to costs.view (the audit entry too);
//   * the time clock: clock in / out and "am I in" for oneself; timesheets and entries for a manager; rates and labor
//     only to costs.view; the run actions (startRun, completeRun, abortRun, setDecorationStarted and its undo,
//     makeDecoratedLine) opening and closing job time while the Time clock is on, and never failing because of it;
//   * findOrder across the shops, getJobTicket with no money;
//   * the public estimateShipDate (host lock, rate limit, every { ok: false }, an answer that says nothing else, the
//     Scheduling switch, the shop's tick, the 60-second base plan);
//   * the shop form: showShipEstimate, and enabledPayments merged (net30 from the form, giftCard kept); listOrgsAdmin's
//     globalNet30; getDecorationSettings' transferStockLeft;
//   * the three feature switches off, a database from before migrations/0122, permissions.js's items and defaults,
//     and the action lists (FEATURE_ACTIONS, test106's always-on list, NO_MONTH_ACTIONS).
// Real db.js, capacity.js, permissions.js and orders.js on sql.js; the sign-in is stood in for with the real role
// tables. The clock is fixed ("now" set by the test) and the business zone is America/Chicago, with "now" at a day's
// edge (Monday 23:30 in Chicago is Tuesday in UTC). Invented shops and people only.
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ADMIN_ORIGIN, ROOT, shopOrigin } = require("./testlib/hosts.js");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- The clock: "now" is whatever the test says --------------------------------------------------------------------
const RealDate = Date;
globalThis.__now427 = Date.parse("2026-12-01T05:30:00.000Z");   // Monday 30 November, 23:30 in Chicago
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(globalThis.__now427); }
  static now() { return globalThis.__now427; }
}
globalThis.__FixedDate427 = FixedDate;
const NOW0 = globalThis.__now427;
const setNow = (iso) => { globalThis.__now427 = Date.parse(iso); };

// ---- Who is signed in: globalThis.__who427 — a built-in role, a custom role, "noid" (an admin without a user id), or
// null (nobody). Each built-in role is its own person (users 1–4), so each has its own time clock.
const LEVELS = {};
for (const k of Object.keys(roles.DEFAULT_ROLES)) LEVELS[k] = roles.effectivePermissions(roles.DEFAULT_ROLES[k]);
// A custom role a shop might make: Timesheets and the audit log, without Money, costs and margins.
LEVELS.timekeeper = { "time.manage": "full", "time.clock": "edit", "reports.audit": "read", "orders.details": "read" };
const USER_ID = { admin: 1, manager: 2, staff: 3, production: 4, timekeeper: 5 };
const authSrc = `
const __LV427 = ${JSON.stringify(LEVELS)}, __ID427 = ${JSON.stringify(USER_ID)};
const __rank427 = (l) => l === "full" ? 3 : l === "edit" ? 2 : l === "read" ? 1 : 0;
const adminUser = () => { const k = globalThis.__who427;
  if (k === "noid") return { id: null, email: "owner@example.test", name: "Owner", role: "admin", roleInfo: { key: "admin", locked: true }, pending: null, bootstrap: true };
  return k && __LV427[k] ? { id: __ID427[k], email: k + "@example.test", name: k, role: k, roleInfo: { key: k, locked: k === "admin" }, pending: null, bootstrap: false } : null; };
const adminLevel = (request, fn) => { const u = adminUser(); if (!u) return "none"; if (u.role === "admin") return "full"; return __LV427[u.role][fn] || "none"; };
const adminCan = (request, fn, level) => __rank427(adminLevel(request, fn)) >= __rank427(level || "read");
const requireAdmin = async (env, host, key, request, msg, need) => {
  const u = adminUser();
  if (!u) return jsonResponse({ status: "error", message: "Unauthorized" }, 401);
  const okay = u.role === "admin" || need === "*" || (Array.isArray(need) && need.some(([fn, l]) => adminCan(request, fn, l)));
  return okay ? null : jsonResponse({ status: "error", code: "forbidden", message: "Your role can't do this. Ask an admin." }, 403);
};
const adminActor = () => (globalThis.__who427 || "nobody") + "@example.test";
`;
globalThis.__f427 = { timeClock: true };
globalThis.__rl427 = { calls: [], blocked: false };
const S = new Function("const Date = globalThis.__FixedDate427;\n" +
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  authSrc + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/capacity.js")) + "\n" +
  "const rateLimited = async (env, bucket, request, perMinute) => { globalThis.__rl427.calls.push({ bucket, perMinute }); return { blocked: globalThis.__rl427.blocked, retryAfter: 42 }; };\n" +
  "const rateLimitResponse = (retryAfter) => jsonResponse({ status: 'error', message: 'Too many requests', retryAfter }, 429);\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {};\n" +
  "const getCatalogData = async () => ({ subdomainMap: { club: 'club', school: 'school', closed: 'closed' }, orgs: {}, features: globalThis.__f427 });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({ configured: false }), getOrgDomainStatus = async () => ({ configured: false });\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/quickbooks.js")) + "\n" + strip(read("functions/api/orders.js")) +
  "\nreturn { post: onRequestPost, createProduct, createBlank, setBlankLink, createHoop, saveDesign, addDesignVersion, setProductDesign, saveMachine, insertOrder, createTransfer };")();

const logged = [];
const realError = console.error;
console.error = (...a) => { logged.push(a.map(x => x && x.message ? x.message : String(x)).join(" ")); };
process.on("unhandledRejection", (e) => { realError(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const T0 = "2026-11-02T15:00:00.000Z";
async function freshDb(before) {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) if (!before || f < before) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1), ('school','school','Example School District','t','t',1), ('closed','closed','Example Closed Shop','t','t',0);
    INSERT INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"America/Chicago","country":"US"}');`);
  for (const [role, id] of Object.entries(USER_ID)) {
    const rate = { admin: 3000, manager: 2400, staff: 1800, production: 1500, timekeeper: 1200 }[role];
    d1._raw.exec(`INSERT INTO users (id, email, name, role, createdAt, updatedAt${before ? "" : ", hourlyRateCents"}) VALUES (${id}, '${role}@example.com', '${role[0].toUpperCase() + role.slice(1)} Example', '${role === "timekeeper" ? "staff" : role}', '${T0}', '${T0}'${before ? "" : ", " + rate})`);
  }
  return d1;
}

(async () => {
  const d1 = await freshDb();
  const q = (sql, ...p) => d1.q(sql, ...p);
  const q1 = (sql, ...p) => q(sql, ...p)[0] || null;
  const call = async (db, body, url = ADMIN_ORIGIN + "/api/orders") => {
    const waits = [];
    const res = await S.post({ env: { DB: db }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url, json: async () => body, headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const as = async (who, body, db = d1) => { const was = globalThis.__who427; globalThis.__who427 = who; try { return await call(db, { key: "x", ...body }); } finally { globalThis.__who427 = was; } };
  const admin = (body, db) => as("admin", body, db);
  const audits = (action) => q("SELECT * FROM audit_log WHERE action = ? ORDER BY id", action).map(a => ({ ...a, d: JSON.parse(a.detail || "{}") }));
  const lastAudit = (action) => audits(action).slice(-1)[0] || null;
  const err = (r, status, message) => r.status === status && r.body.status === "error" && (message === undefined || r.body.message === message);
  const hasKey = (v, re) => v && typeof v === "object" ? Object.entries(v).some(([k, x]) => re.test(k) || hasKey(x, re)) : false;
  const ROLES4 = ["admin", "manager", "staff", "production"];
  // Which of the built-in roles (and signed out) an action lets through: the status each gets.
  const statuses = async (body, db) => { const out = {}; for (const w of [...ROLES4, null]) out[w || "signedOut"] = (await as(w, body, db)).status; return out; };

  // ---- The shop's data ----
  d1._raw.exec(`INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes, decorationType, noBlankNeeded, visible) VALUES
      ('tee','club','shirt','Club tee','flat',2000,'t','t',3,'screenprint',1,1),
      ('hood','club','shirt','Club hoodie','flat',4000,'t','t',3,'screenprint',0,1),
      ('ebook','club','digital','Club pattern','flat',500,'t','t',NULL,'',1,1);
    UPDATE products SET digital = 1 WHERE productId = 'ebook';
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('CLUB-1','club','Example Club','pat@example.com','${T0}',1,'2026-12-20');
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (11,'CLUB-1','club','tee','Club tee','shirt','M',40,80000,'{"locations":[{"location":"Front","kind":"screenprint","decoration":"screenprint"}]}');
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('CLUB-2','club','Example Booster Club','sam@example.com','${T0}',1,'2026-11-29');
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (21,'CLUB-2','club','tee','Club tee','shirt','L',41,82000,'{"locations":[{"location":"Front","kind":"screenprint","decoration":"screenprint"}]}');
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('CLUB-3','club','Example Unpaid Buyer','lee@example.com','${T0}',0);
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (31,'CLUB-3','club','tee','Club tee','shirt','S',10,20000,'{"locations":[{"location":"Front","kind":"screenprint","decoration":"screenprint"}]}');
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('SCH-7','school','Example School District','office@example.com','${T0}',1);
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents) VALUES (71,'SCH-7','school','tee','School tee','shirt','M',5,10000);
    UPDATE orders SET completedAt = '${T0}' WHERE orderId = 'SCH-7';
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('Ab-1','club','Example Mixed Case','mixed@example.com','${T0}',1), ('AB-1','school','Example Upper Case','upper@example.com','${T0}',1);`);

  // =====================================================================================================================
  console.log("=== permissions.js: the new items and who gets them ===");
  {
    const areas = roles.PERMISSION_AREAS;
    const item = (hash) => areas.flatMap(a => a.items.map(i => ({ ...i, area: a.key }))).find(i => i.hash === hash);
    ok("Production has 'Capacity calendar' (#capacity) on scheduling.plan", (item("capacity") || {}).area === "production" && item("capacity").label === "Capacity calendar" && same(item("capacity").fns.map(f => f[0]), ["scheduling.plan"]));
    ok("Inventory has 'Supplies' (#supplies) on supplies.stock", (item("supplies") || {}).area === "inventory" && item("supplies").label === "Supplies" && same(item("supplies").fns.map(f => f[0]), ["supplies.stock"]));
    const time = areas.find(a => a.key === "time");
    ok("a 'Staff time' menu has 'Time clock' (time.clock) and 'Timesheets' (time.manage), as two items", !!time && time.label === "Staff time" &&
      same(time.items.map(i => [i.hash, i.label, i.fns.map(f => f[0])]), [["timeclock", "Time clock", ["time.clock"]], ["timesheets", "Timesheets", ["time.manage"]]]));
    const leads = areas.find(a => a.key === "discounts");
    ok("the discounts area is labelled 'Leads', one item for Discount codes and Email campaigns", leads.label === "Leads" && leads.items.length === 1 &&
      leads.items[0].label === "Discount codes and email campaigns" && same(leads.items[0].fns.map(f => f[0]), ["discounts.codes", "discounts.campaigns"]));
    const lv = (role, fn) => LEVELS[role][fn] || "none";
    const table = (fn) => ROLES4.map(r => lv(r, fn)).join(" ");
    ok("Capacity calendar: Admin full, Manager full, Back office read, Production read", table("scheduling.plan") === "full full read read");
    ok("Supplies: Admin full, Manager full, Back office edit, Production edit", table("supplies.stock") === "full full edit edit");
    ok("Time clock: Admin full, Manager edit, Back office edit, Production edit", table("time.clock") === "full edit edit edit");
    ok("Timesheets: Admin full, Manager full, nobody else", table("time.manage") === "full full none none");
    const P = roles.ACTION_PERM, need = (a) => JSON.stringify(P[a]);
    ok("the plan, the list and the settings are scheduling.plan Read (the settings also Global settings Read)",
      need("getCapacityPlan") === '[["scheduling.plan","read"]]' && need("listCapacityResources") === '[["scheduling.plan","read"]]' &&
      need("getCapacitySettings") === '[["scheduling.plan","read"],["settings.global","read"]]');
    ok("adding, removing and a day's hours are scheduling.plan Edit", ["saveCapacityResource", "deleteCapacityResource", "setCapacityException"].every(a => need(a) === '[["scheduling.plan","edit"]]'));
    ok("the Scheduling settings are saved with Global settings Edit", need("updateCapacitySettings") === '[["settings.global","edit"]]');
    ok("supplies' lists are Read and every change Edit", ["listSupplies", "listSupplyMovements", "listSupplyUsage"].every(a => need(a) === '[["supplies.stock","read"]]') &&
      ["saveSupply", "receiveSupply", "countSupply", "adjustSupply", "voidSupplyMovement", "saveSupplyUsage"].every(a => need(a) === '[["supplies.stock","edit"]]'));
    ok("one's own clock: myTimeStatus Read, clockIn / clockOut Edit", need("myTimeStatus") === '[["time.clock","read"]]' && need("clockIn") === '[["time.clock","edit"]]' && need("clockOut") === '[["time.clock","edit"]]');
    ok("timesheets: the lists Read, fixing and voiding Edit", need("listTimeEntries") === '[["time.manage","read"]]' && need("getTimesheet") === '[["time.manage","read"]]' &&
      need("saveTimeEntry") === '[["time.manage","edit"]]' && need("voidTimeEntry") === '[["time.manage","edit"]]');
    ok("findOrder and getJobTicket are orders.details Read", need("findOrder") === '[["orders.details","read"]]' && need("getJobTicket") === '[["orders.details","read"]]');
  }

  console.log("\n=== The action lists agree: the feature switches, test106's always-on list, closed months ===");
  {
    const ordersJs = read("functions/api/orders.js");
    const listOf = (re) => [...(ordersJs.match(re) || ["", ""])[1].matchAll(/"(\w+)"/g)].map(m => m[1]);
    const fa = ordersJs.slice(ordersJs.indexOf("const FEATURE_ACTIONS = {"), ordersJs.indexOf("const ACTION_FEATURE = {}"));
    const feat = (k) => [...(fa.match(new RegExp("\\n  " + k + ": \\[([\\s\\S]*?)\\]"))[1]).matchAll(/"(\w+)"/g)].map(m => m[1]);
    const SCHED = ["getCapacityPlan", "listCapacityResources", "saveCapacityResource", "deleteCapacityResource", "setCapacityException"];
    const SUP = ["listSupplies", "saveSupply", "receiveSupply", "countSupply", "adjustSupply", "listSupplyMovements", "voidSupplyMovement", "listSupplyUsage", "saveSupplyUsage"];
    const TIME = ["clockIn", "clockOut", "myTimeStatus", "listTimeEntries", "getTimesheet", "saveTimeEntry", "voidTimeEntry"];
    const ALWAYS = ["getCapacitySettings", "updateCapacitySettings", "findOrder", "getJobTicket"];
    ok("the scheduling switch covers the plan and the people and machines", same(feat("scheduling"), SCHED));
    ok("the supplies switch covers every supplies action", same(feat("supplies"), SUP));
    ok("the timeClock switch covers every time action", same(feat("timeClock"), TIME));
    const all = [...SCHED, ...SUP, ...TIME, ...ALWAYS];
    const adminActs = listOf(/const CATALOG_ADMIN_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
    ok("every new action is a back-office action with its permission in ACTION_PERM", all.every(a => adminActs.includes(a) && Array.isArray(roles.ACTION_PERM[a])));
    const t106 = read("test106_features.js");
    const always106 = [...t106.match(/const ALWAYS_ON = \[([\s\S]*?)\];/)[1].matchAll(/"(\w+)"/g)].map(m => m[1]);
    ok("test106's always-on list names the four actions no switch covers, and none that one does", ALWAYS.every(a => always106.includes(a)) &&
      [...SCHED, ...SUP, ...TIME].every(a => !always106.includes(a)));
    const noMonth = listOf(/const NO_MONTH_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
    const writes = all.filter(a => roles.ACTION_PERM[a].some(([, l]) => l === "edit" || l === "full"));
    ok("every new action that changes something touches no month's numbers (NO_MONTH_ACTIONS)", writes.length === 14 && writes.every(a => noMonth.includes(a)));
    ok("…and no read is listed there", all.filter(a => !writes.includes(a)).every(a => !noMonth.includes(a)));
    ok("Global settings has a 'Scheduling' section saved by updateCapacitySettings", /capacity: \{ action: "updateCapacitySettings", label: "Scheduling" \}/.test(ordersJs));
    ok("a receipt of supplies is a money entry in the audit log (its detail only to costs.view)", /supply\\\\\.received\$/.test(ordersJs));
  }

  // =====================================================================================================================
  console.log("\n=== Capacity: people and machines ===");
  let pat, press, sam;
  {
    let r = await admin({ action: "saveCapacityResource", resource: { kind: "person", name: "  Pat Example ", userId: 4, weekJson: { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 } } });
    pat = r.body.id;
    ok("Admin adds a person: the answer has its id and the list with it", r.status === 200 && Number.isInteger(pat) && r.body.resources.some(x => x.id === pat && x.name === "Pat Example" && x.kind === "person" && x.userId === 4 && x.minutesPerWeek === 2400));
    ok("…and it is audited with its id, kind and name", same(lastAudit("capacity.resource_saved").d, { id: pat, kind: "person", name: "  Pat Example " }) && lastAudit("capacity.resource_saved").actor === "admin@example.test");
    r = await as("manager", { action: "saveCapacityResource", kind: "machine", name: "Press 1", decorationTypes: ["screenprint"], weekJson: { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 } });
    press = r.body.id;
    ok("Manager adds a machine sent as the form's own fields (no resource object)", r.status === 200 && r.body.resources.some(x => x.id === press && x.kind === "machine" && same(x.decorationTypes, ["screenprint"])));
    r = await admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Sam Example", weekJson: { mon: 60 } } });
    sam = r.body.id;
    r = await admin({ action: "saveCapacityResource", resource: { id: sam, name: "Sam Example (part time)" } });
    ok("changing one keeps what isn't sent and answers the same id", r.status === 200 && r.body.id === sam && r.body.resources.find(x => x.id === sam).name === "Sam Example (part time)" && r.body.resources.find(x => x.id === sam).weekJson.mon === 60);
    ok("no kind: refused", err(await admin({ action: "saveCapacityResource", resource: { name: "Nobody" } }), 400, "Choose a person or a machine."));
    ok("no name: refused", err(await admin({ action: "saveCapacityResource", resource: { kind: "person", name: " " } }), 400, "Enter a name (up to 80 characters)."));
    ok("an unknown decoration type: refused, naming it", err(await admin({ action: "saveCapacityResource", resource: { kind: "machine", name: "Machine A", decorationTypes: ["knitting"] } }), 400, "That isn't a decoration type: knitting"));
    ok("a weekday over 24 hours: refused, naming the day", err(await admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Lee Example", weekJson: { tue: 1441 } } }), 400, "Tuesday: the time must be 0 to 24 hours."));
    ok("one that isn't there: refused", err(await admin({ action: "saveCapacityResource", resource: { id: 999, kind: "person", name: "Ghost" } }), 400, "That person or machine isn't there any more."));
    ok("a user that isn't there: refused", err(await admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Ghost", userId: 99 } }), 400, "That user isn't there any more"));
    ok("nothing was added by the refusals", q1("SELECT count(*) AS n FROM capacity_resources").n === 3);
    r = await admin({ action: "listCapacityResources" });
    ok("listCapacityResources answers people first, then machines", r.status === 200 && same(r.body.resources.map(x => x.id), [pat, sam, press]));
    ok("removing one needs its id", err(await admin({ action: "deleteCapacityResource", id: "x" }), 400, "Pick a person or machine.") && err(await admin({ action: "deleteCapacityResource" }), 400, "Pick a person or machine."));
    ok("removing one that isn't there: refused", err(await admin({ action: "deleteCapacityResource", id: 999 }), 400, "That person or machine isn't there any more."));
    r = await admin({ action: "deleteCapacityResource", id: sam });
    ok("removing one switches it off: gone from the list, still in the table, audited", r.status === 200 && !r.body.resources.some(x => x.id === sam) &&
      q1("SELECT active FROM capacity_resources WHERE id = ?", sam).active === 0 && same(lastAudit("capacity.resource_removed").d, { id: sam }));
  }

  console.log("\n=== Capacity: a day's exception ===");
  {
    ok("needs the person or machine", err(await admin({ action: "setCapacityException", day: "2026-12-01", minutes: 60 }), 400, "Pick a person or machine."));
    ok("needs a real day", err(await admin({ action: "setCapacityException", resourceId: pat, day: "2026-02-30", minutes: 60 }), 400, "Pick the day as YYYY-MM-DD.") &&
      err(await admin({ action: "setCapacityException", resourceId: pat, day: "2026-13-01", minutes: 60 }), 400, "Pick the day as YYYY-MM-DD."));
    ok("0 to 1,440 whole minutes", err(await admin({ action: "setCapacityException", resourceId: pat, day: "2026-12-01", minutes: 1441 }), 400, "A day's time is 0 to 1,440 minutes.") &&
      err(await admin({ action: "setCapacityException", resourceId: pat, day: "2026-12-01", minutes: 30.5 }), 400, "A day's time is 0 to 1,440 minutes.") &&
      err(await admin({ action: "setCapacityException", resourceId: pat, day: "2026-12-01", minutes: -1 }), 400, "A day's time is 0 to 1,440 minutes."));
    ok("one that isn't there: refused", err(await admin({ action: "setCapacityException", resourceId: 999, day: "2026-12-01", minutes: 60 }), 400, "That person or machine isn't there any more."));
    const long = "x".repeat(250);
    let r = await as("manager", { action: "setCapacityException", resourceId: pat, day: "2026-12-01", minutes: 120, note: "  Dentist " + long });
    ok("Manager sets Pat's Tuesday to 2 hours; the answer repeats it with the note trimmed to 200", r.status === 200 && r.body.resourceId === pat && r.body.day === "2026-12-01" && r.body.minutes === 120 && r.body.note.length === 200 && r.body.note.startsWith("Dentist"));
    ok("…saved, and audited as set", q1("SELECT minutes FROM capacity_exceptions WHERE resourceId = ? AND day = '2026-12-01'", pat).minutes === 120 && lastAudit("capacity.exception_set").d.minutes === 120);
    await admin({ action: "setCapacityException", resourceId: pat, day: "2026-12-02", minutes: 0, note: "Day off" });
    r = await admin({ action: "setCapacityException", resourceId: pat, day: "2026-12-02", minutes: "" });
    ok("blank minutes put the day back to the usual, audited as cleared", r.status === 200 && r.body.minutes === null && !q1("SELECT 1 AS x FROM capacity_exceptions WHERE day = '2026-12-02'") &&
      lastAudit("capacity.exception_cleared").d.day === "2026-12-02");
  }

  console.log("\n=== Capacity: the plan ===");
  {
    let r = await as("production", { action: "getCapacityPlan" });
    ok("today is the business day in Chicago (Monday 30 November), not the UTC date", r.status === 200 && r.body.today === "2026-11-30" && r.body.startDay === "2026-11-30");
    ok("the window defaults to one week, unpaid work left out", r.body.weeks === 1 && r.body.days.length === 7 && r.body.days[0] === "2026-11-30" && r.body.includeUnpaid === false);
    ok("the answer carries the settings, the people and machines in use, and the window's exceptions", r.body.settings.chunkMinutes === 15 &&
      same(r.body.resourceList.map(x => x.id), [pat, press]) && r.body.exceptions.length === 1 && r.body.exceptions[0].day === "2026-12-01");
    const job = (id) => r.body.jobs.find(j => j.id === id);
    const j1 = job("CLUB-1#11"), j2 = job("CLUB-2#21");
    ok("40 tees at 3 minutes plus 30 setup = 150 minutes = 10 chunks of 15; 20 press minutes = 2 chunks", !!j1 && j1.peopleMinutes === 150 && j1.peopleChunks === 10 && j1.machineMinutes === 20 && j1.machineChunks === 2);
    ok("41 tees: 153 minutes round UP to 11 chunks and 20.5 press minutes to 2", !!j2 && j2.peopleChunks === 11 && j2.machineChunks === 2);
    ok("a job due before it can finish is flagged late; one due later is not", j2.dueDate === "2026-11-29" && j2.late === true && j1.late === false && j1.finishDay === "2026-11-30");
    ok("the unpaid order isn't planned", !r.body.jobs.some(j => j.orderId === "CLUB-3"));
    const patRow = r.body.resources.find(x => x.id === pat);
    ok("Pat's Tuesday has the exception's 8 chunks; Monday the usual 32, with the two jobs booked", patRow.byDay["2026-12-01"].availableChunks === 8 && patRow.byDay["2026-11-30"].availableChunks === 32 &&
      patRow.byDay["2026-11-30"].bookedChunks === 21);
    r = await admin({ action: "getCapacityPlan", includeUnpaid: true, startDay: "2026-12-07", weeks: 2 });
    ok("with includeUnpaid the unpaid order is planned too; a later window of 2 weeks", r.status === 200 && r.body.includeUnpaid === true && r.body.jobs.some(j => j.orderId === "CLUB-3") &&
      r.body.days.length === 14 && r.body.days[0] === "2026-12-07" && r.body.today === "2026-11-30");
    ok("…and the exceptions outside that window aren't sent", r.body.exceptions.length === 0);
    ok("only an explicit true includes unpaid work", !(await admin({ action: "getCapacityPlan", includeUnpaid: "yes" })).body.jobs.some(j => j.orderId === "CLUB-3"));
    ok("a first day that isn't a date (a 13th month, a 30th of February): refused, never a crash", err(await admin({ action: "getCapacityPlan", startDay: "2026-13-01" }), 400, "Pick the first day as YYYY-MM-DD.") &&
      err(await admin({ action: "getCapacityPlan", startDay: "2026-02-30" }), 400, "Pick the first day as YYYY-MM-DD.") && err(await admin({ action: "getCapacityPlan", startDay: "30/11/2026" }), 400, "Pick the first day as YYYY-MM-DD."));
    ok("0, 13 or a fraction of weeks: refused", err(await admin({ action: "getCapacityPlan", weeks: 0 }), 400, "Show 1 to 12 weeks.") &&
      err(await admin({ action: "getCapacityPlan", weeks: 13 }), 400, "Show 1 to 12 weeks.") && err(await admin({ action: "getCapacityPlan", weeks: 1.5 }), 400, "Show 1 to 12 weeks."));
    ok("12 weeks is allowed", (await admin({ action: "getCapacityPlan", weeks: 12 })).body.days.length === 84);
    await admin({ action: "saveCapacityResource", resource: { id: press, decorationTypes: ["embroidery"] } });
    r = await admin({ action: "getCapacityPlan" });
    ok("a type with no machine for it is named by its label in the warning", r.body.warnings.includes("No machine set up for Screen print"));
    await admin({ action: "saveCapacityResource", resource: { id: press, decorationTypes: ["screenprint"] } });
  }

  console.log("\n=== Capacity: the Scheduling settings ===");
  {
    let r = await as("production", { action: "getCapacitySettings" });
    ok("anyone with the Capacity calendar reads the settings (the defaults at first)", r.status === 200 && r.body.capacity.chunkMinutes === 15 && r.body.capacity.planWeeks === 6 && same(r.body.capacity.shipDays, ["mon", "tue", "wed", "thu", "fri"]));
    r = await admin({ action: "updateCapacitySettings", capacity: { chunkMinutes: 10, blankLeadDays: 3 } });
    ok("Admin saves a 10-minute chunk and 3 days for blanks", r.status === 200 && r.body.capacity.chunkMinutes === 10 && r.body.capacity.blankLeadDays === 3 &&
      JSON.parse(q1("SELECT value FROM global_settings WHERE key = 'capacity'").value).chunkMinutes === 10);
    const a = lastAudit("settings.capacity_set");
    ok("…audited from the old to the new", a.d.from.chunkMinutes === 15 && a.d.to.chunkMinutes === 10);
    r = await admin({ action: "updateCapacitySettings", chunkMinutes: 20 });
    ok("the settings may come as the form's own fields", r.status === 200 && r.body.capacity.chunkMinutes === 20 && r.body.capacity.blankLeadDays === 3);
    ok("a chunk of 12 minutes: refused, nothing saved", err(await admin({ action: "updateCapacitySettings", capacity: { chunkMinutes: 12 } }), 400, "A chunk must be 10, 15 or 20 minutes.") &&
      JSON.parse(q1("SELECT value FROM global_settings WHERE key = 'capacity'").value).chunkMinutes === 20);
    ok("no ship day ticked: refused", err(await admin({ action: "updateCapacitySettings", capacity: { shipDays: [] } }), 400, "Tick at least one day you ship on."));
    r = await admin({ action: "getCapacityPlan" });
    ok("the plan counts in the saved chunk (150 minutes = 8 chunks of 20)", r.body.chunkMinutes === 20 && r.body.jobs.find(j => j.id === "CLUB-1#11").peopleChunks === 8);
    ok("Manager (Global settings Read) can't change them", err(await as("manager", { action: "updateCapacitySettings", capacity: { chunkMinutes: 15 } }), 403));

    console.log("    Global settings → Save, the Scheduling section");
    r = await admin({ action: "saveGlobalSettingsAll", settings: { capacity: { chunkMinutes: 15, planWeeks: 4 } } });
    ok("Admin saves the Scheduling section with the rest of Global settings", r.status === 200 && (await admin({ action: "getCapacitySettings" })).body.capacity.planWeeks === 4);
    ok("…audited as the section's own action is", lastAudit("settings.capacity_set").d.from.planWeeks === 6 && lastAudit("settings.capacity_set").d.to.planWeeks === 4 && lastAudit("settings.capacity_set").d.to.chunkMinutes === 15);
    r = await admin({ action: "saveGlobalSettingsAll", settings: { locale: { timeZone: "America/New_York", country: "US" }, capacity: { chunkMinutes: 25 } } });
    ok("a bad Scheduling section refuses the whole save, naming 'Scheduling'", err(r, 400, "A chunk must be 10, 15 or 20 minutes.") && r.body.section === "Scheduling");
    ok("…and nothing else in it was saved", (await admin({ action: "getCapacitySettings" })).body.capacity.chunkMinutes === 15 && JSON.parse(q1("SELECT value FROM global_settings WHERE key = 'locale'").value).timeZone === "America/Chicago");
    ok("Manager can't save Global settings", (await as("manager", { action: "saveGlobalSettingsAll", settings: { capacity: { chunkMinutes: 10 } } })).status === 403);
    await admin({ action: "updateCapacitySettings", capacity: { chunkMinutes: 15, planWeeks: 6, blankLeadDays: 5 } });
  }

  console.log("\n=== Capacity: who may ===");
  {
    ok("the plan: every role reads it; signed out is refused", same(await statuses({ action: "getCapacityPlan" }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
    ok("the list: the same", same(await statuses({ action: "listCapacityResources" }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
    ok("adding a person: Admin and Manager only", same(await statuses({ action: "saveCapacityResource", resource: { id: pat } }), { admin: 200, manager: 200, staff: 403, production: 403, signedOut: 401 }));
    ok("a day's hours: Admin and Manager only", same(await statuses({ action: "setCapacityException", resourceId: pat, day: "2026-12-09", minutes: null }), { admin: 200, manager: 200, staff: 403, production: 403, signedOut: 401 }));
    ok("removing: Back office and Production are refused before anything happens", (await as("staff", { action: "deleteCapacityResource", id: press })).status === 403 &&
      (await as("production", { action: "deleteCapacityResource", id: press })).status === 403 && q1("SELECT active FROM capacity_resources WHERE id = ?", press).active === 1);
    ok("the settings: every role reads them", same(await statuses({ action: "getCapacitySettings" }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
    ok("saving the settings: Admin only", same(await statuses({ action: "updateCapacitySettings", capacity: { chunkMinutes: 15 } }), { admin: 200, manager: 403, staff: 403, production: 403, signedOut: 401 }));
  }

  // =====================================================================================================================
  console.log("\n=== Supplies ===");
  let backing, thread;
  {
    let r = await admin({ action: "saveSupply", supply: { name: "Cutaway backing", kind: "backing", unit: "yard", reorderLevel: 30 } });
    backing = r.body.id;
    ok("Admin adds a supply: its id, the supply and the list", r.status === 200 && Number.isInteger(backing) && r.body.supply.name === "Cutaway backing" && r.body.supplies.some(s => s.id === backing));
    ok("…audited with what was set", lastAudit("supply.saved").d.name === "Cutaway backing" && lastAudit("supply.saved").d.kind === "backing" && lastAudit("supply.saved").d.reorderLevel === 30);
    r = await as("production", { action: "saveSupply", name: "Bobbin thread", kind: "bobbin", unit: "cone" });
    thread = r.body.id;
    ok("Production adds one sent as the form's own fields", r.status === 200 && r.body.supply.unit === "cone");
    ok("no name: refused", err(await admin({ action: "saveSupply", supply: { kind: "ink" } }), 400, "Give the supply a name."));
    ok("an unknown kind: refused", err(await admin({ action: "saveSupply", supply: { name: "Glitter", kind: "sparkle" } }), 400, "Choose what kind of supply it is."));
    ok("changing one that isn't there: refused", err(await admin({ action: "saveSupply", supply: { id: 999, name: "Ghost" } }), 400, "That supply isn't on file any more."));

    console.log("    receive, count, adjust");
    ok("receiving needs the supply", err(await admin({ action: "receiveSupply", qty: 5 }), 400, "Pick a supply."));
    ok("receiving needs more than 0", err(await admin({ action: "receiveSupply", supplyId: backing, qty: 0 }), 400, "Enter how many came in (more than 0).") &&
      err(await admin({ action: "receiveSupply", supplyId: backing, qty: "" }), 400, "Enter how many came in (more than 0)."));
    ok("a total cost below $0 or not in whole cents: refused", err(await admin({ action: "receiveSupply", supplyId: backing, qty: 5, totalCostCents: -1 }), 400, "The total cost must be $0 or more, in cents.") &&
      err(await admin({ action: "receiveSupply", supplyId: backing, qty: 5, totalCostCents: 10.5 }), 400, "The total cost must be $0 or more, in cents."));
    ok("a time in the future or unreadable: refused", err(await admin({ action: "receiveSupply", supplyId: backing, qty: 5, at: "2026-12-02T00:00:00Z" }), 400, "That's in the future — pick when it happened.") &&
      err(await admin({ action: "receiveSupply", supplyId: backing, qty: 5, at: "someday" }), 400, "That date and time isn't valid."));
    ok("a supply that isn't there: refused", err(await admin({ action: "receiveSupply", supplyId: 999, qty: 5, totalCostCents: 100 }), 400, "That supply isn't on file any more."));
    ok("no movement came of the refusals", q1("SELECT count(*) AS n FROM supply_movements").n === 0);
    r = await admin({ action: "receiveSupply", supplyId: backing, qty: 20, totalCostCents: 4000, note: "Example Supply Co.", at: "2026-11-20" });
    ok("20 yards for $40.00: on hand 20 at $2.00 average", r.status === 200 && r.body.supply.quantity === 20 && r.body.supply.avgCostCents === 200 && r.body.supplies.some(s => s.id === backing && s.quantity === 20));
    ok("…the movement is dated as sent (a day alone = noon UTC) and by who received it", same(q1("SELECT kind, qty, unitCostCents, at, by FROM supply_movements ORDER BY id DESC LIMIT 1"),
      { kind: "purchase", qty: 20, unitCostCents: 200, at: "2026-11-20T12:00:00.000Z", by: "admin@example.test" }));
    ok("…audited as a receipt with its cost", same(lastAudit("supply.received").d, { supplyId: backing, qty: 20, totalCostCents: 4000, note: "Example Supply Co." }));
    r = await admin({ action: "receiveSupply", supplyId: backing, qty: 10, totalCostCents: 3100 });
    ok("10 more for $31.00 moves the average to $2.37", r.body.supply.quantity === 30 && r.body.supply.avgCostCents === 237);
    r = await as("staff", { action: "receiveSupply", supplyId: backing, qty: 10 });
    ok("received with no cost (Back office has no cost box): it came in at the current average, which doesn't move", r.status === 200 && r.body.supply.quantity === 40 &&
      q1("SELECT avgCostCents FROM supplies WHERE id = ?", backing).avgCostCents === 237 && q1("SELECT unitCostCents FROM supply_movements ORDER BY id DESC LIMIT 1").unitCostCents === 237 &&
      lastAudit("supply.received").d.totalCostCents === 2370);
    ok("…and Back office's answer carries no cost", !hasKey(r.body, /cost|Cost/));
    ok("a count needs 0 or more", err(await admin({ action: "countSupply", supplyId: backing, counted: -1 }), 400, "Enter the count (0 or more).") &&
      err(await admin({ action: "countSupply", supplyId: backing }), 400, "Enter the count (0 or more)."));
    r = await as("production", { action: "countSupply", supplyId: backing, counted: 37, note: "Shelf count" });
    ok("Production counts 37: the supply has 37, the movement is the difference (−3), audited", r.status === 200 && r.body.supply.quantity === 37 &&
      q1("SELECT kind, qty FROM supply_movements ORDER BY id DESC LIMIT 1").qty === -3 && same(lastAudit("supply.counted").d, { supplyId: backing, counted: 37, note: "Shelf count" }));
    ok("an adjustment needs an amount other than 0", err(await admin({ action: "adjustSupply", supplyId: backing, qty: 0, note: "x" }), 400, "Enter how much to add (+) or take off (−).") &&
      err(await admin({ action: "adjustSupply", supplyId: backing, note: "x" }), 400, "Enter how much to add (+) or take off (−)."));
    ok("…and a note saying why", err(await admin({ action: "adjustSupply", supplyId: backing, qty: -2, note: "  " }), 400, "Say why in the note."));
    r = await admin({ action: "adjustSupply", supplyId: backing, qty: -2, note: "Water damage" });
    ok("taking off 2 with a note leaves 35, audited", r.status === 200 && r.body.supply.quantity === 35 && same(lastAudit("supply.adjusted").d, { supplyId: backing, qty: -2, note: "Water damage" }));
    const adjustId = q1("SELECT id FROM supply_movements ORDER BY id DESC LIMIT 1").id;

    console.log("    history and void");
    ok("a supplyId or orderId that isn't one: refused", err(await admin({ action: "listSupplyMovements", supplyId: "x" }), 400, "Pick a supply from the list.") &&
      err(await admin({ action: "listSupplyMovements", orderId: "no such id!" }), 400, "That isn't an order number."));
    r = await admin({ action: "listSupplyMovements", supplyId: backing, limit: 2 });
    ok("a page of 2, newest first, and where the next page starts", r.status === 200 && r.body.movements.length === 2 && r.body.movements[0].id === adjustId && r.body.next === r.body.movements[1].id);
    const r2 = await admin({ action: "listSupplyMovements", supplyId: backing, before: r.body.next });
    ok("the next page has the rest and no further page", r2.body.movements.length === 3 && r2.body.next === null && r2.body.movements.every(m => m.id < r.body.next));
    ok("an order's movements (none yet) by orderId", same((await admin({ action: "listSupplyMovements", orderId: "CLUB-1" })).body.movements, []));
    ok("the limit is kept to 1–200", (await admin({ action: "listSupplyMovements", limit: 0 })).body.movements.length === 5 && (await admin({ action: "listSupplyMovements", limit: 1 })).body.movements.length === 1);
    ok("voiding needs an id", err(await admin({ action: "voidSupplyMovement", id: 0 }), 400, "Pick a stock entry."));
    ok("voiding one that isn't there: refused", err(await admin({ action: "voidSupplyMovement", id: 999 }), 400, "That movement isn't on file."));
    r = await as("staff", { action: "voidSupplyMovement", id: adjustId });
    ok("Back office voids the adjustment: the 2 come back, audited", r.status === 200 && r.body.supply.quantity === 37 && same(lastAudit("supply.movement_voided").d, { id: adjustId }) &&
      /voided by staff@example\.test/.test(q1("SELECT note FROM supply_movements WHERE id = ?", adjustId).note));
    ok("a second void is refused and changes nothing", err(await admin({ action: "voidSupplyMovement", id: adjustId }), 400, "That movement is already voided.") && q1("SELECT quantity FROM supplies WHERE id = ?", backing).quantity === 37);

    console.log("    how supplies are used");
    ok("the rules must be a list", err(await admin({ action: "saveSupplyUsage", rows: { supplyId: backing } }), 400, "The rows must be a list.") && err(await admin({ action: "saveSupplyUsage" }), 400, "The rows must be a list."));
    ok("a rule naming no supply: refused, by its number", err(await admin({ action: "saveSupplyUsage", rows: [{ supplyId: 999, perPiece: 1 }] }), 400, "Rule 1: choose a supply."));
    r = await as("production", { action: "saveSupplyUsage", rows: [{ supplyId: backing, decorationType: "embroidery", perPiece: 0.25, per1000Stitches: 0.1 }, { supplyId: thread, productId: "tee", perPiece: 0 }] });
    ok("Production saves the rules; one using nothing is dropped", r.status === 200 && r.body.usage.length === 1 && r.body.usage[0].supplyName === "Cutaway backing" && r.body.usage[0].perPiece === 0.25);
    ok("…audited with how many rules there are", same(lastAudit("supply.usage_set").d, { rules: 1 }));
    ok("listSupplyUsage answers them", same((await as("staff", { action: "listSupplyUsage" })).body.usage.map(u => u.supplyId), [backing]));
    r = await admin({ action: "listSupplies" });
    ok("the list: low at or under the reorder level", r.body.supplies.find(s => s.id === backing).low === false && r.body.supplies.find(s => s.id === backing).reorderLevel === 30);
    await admin({ action: "saveSupply", supply: { id: thread, name: "Bobbin thread", kind: "bobbin", unit: "cone", active: false } });
    ok("a switched-off supply is listed only with includeInactive", !(await admin({ action: "listSupplies" })).body.supplies.some(s => s.id === thread) &&
      (await admin({ action: "listSupplies", includeInactive: true })).body.supplies.some(s => s.id === thread && s.active === false));

    console.log("    what they cost: only to costs.view");
    const costsIn = async (who, body) => hasKey((await as(who, body)).body, /^(avgCost|unitCost|totalCost)Cents$/);
    ok("Admin and Manager see the average cost in the list", await costsIn("admin", { action: "listSupplies" }) && await costsIn("manager", { action: "listSupplies" }));
    ok("Back office and Production don't", !(await costsIn("staff", { action: "listSupplies" })) && !(await costsIn("production", { action: "listSupplies" })));
    ok("nor a movement's unit cost in the history", await costsIn("manager", { action: "listSupplyMovements" }) && !(await costsIn("production", { action: "listSupplyMovements" })));
    ok("nor in what a change answers (the supply and the list)", !(await costsIn("production", { action: "countSupply", supplyId: backing, counted: 37 })) &&
      !(await costsIn("production", { action: "saveSupply", supply: { id: backing, name: "Cutaway backing", kind: "backing", unit: "yard", reorderLevel: 30 } })));
    r = await as("timekeeper", { action: "getAuditLog", filter: "supply.received", limit: 5 });
    const rAdmin = await admin({ action: "getAuditLog", filter: "supply.received", limit: 5 });
    ok("a receipt's audit entry keeps its row but not its cost for a role without costs.view", r.status === 200 && r.body.entries.length === 3 && r.body.entries.every(e => e.detail === null) &&
      rAdmin.body.entries.every(e => e.detail && e.detail.totalCostCents > 0));

    console.log("    who may");
    ok("the list: every role; signed out refused", same(await statuses({ action: "listSupplies" }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
    ok("a count: every role", same(await statuses({ action: "countSupply", supplyId: backing, counted: 37 }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
    ok("the usage rules: every role reads them", same(await statuses({ action: "listSupplyUsage" }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
    ok("a role without supplies (Timesheets only) is refused", (await as("timekeeper", { action: "listSupplies" })).status === 403 && (await as("timekeeper", { action: "receiveSupply", supplyId: backing, qty: 1 })).status === 403);
  }

  // =====================================================================================================================
  console.log("\n=== The time clock: one's own ===");
  {
    setNow("2026-11-30T14:00:00.000Z");
    let r = await as("production", { action: "clockIn", note: "  Morning " });
    ok("Production clocks in now (the server's time), as themself", r.status === 200 && r.body.time.clockedIn === true && r.body.time.shift.startedAt === "2026-11-30T14:00:00.000Z" &&
      r.body.time.shift.userId === 4 && r.body.time.shift.note === "Morning");
    ok("…audited with their user id", same(lastAudit("time.clocked_in").d, { userId: 4 }) && lastAudit("time.clocked_in").actor === "production@example.test");
    ok("clocking in again: refused", err(await as("production", { action: "clockIn" }), 400, "You're already clocked in."));
    r = await as("staff", { action: "myTimeStatus" });
    ok("someone else's status is their own (Back office isn't in)", r.status === 200 && r.body.time.clockedIn === false && r.body.time.shift === null && same(r.body.time.openJobs, []));
    ok("a time sent by the caller is ignored: the clock is always now", (await as("staff", { action: "clockIn", at: "2026-11-01T09:00:00Z" })).body.time.shift.startedAt === "2026-11-30T14:00:00.000Z");
    setNow("2026-11-30T16:30:00.000Z");
    r = await as("production", { action: "clockOut" });
    ok("Production clocks out: not in, the shift closed at now, audited", r.status === 200 && r.body.time.clockedIn === false &&
      q1("SELECT endedAt FROM time_entries WHERE userId = 4 AND kind = 'shift'").endedAt === "2026-11-30T16:30:00.000Z" && same(lastAudit("time.clocked_out").d, { userId: 4 }));
    ok("clocking out again: refused", err(await as("production", { action: "clockOut" }), 400, "You're not clocked in."));
    ok("an admin signed in without a user of their own can't use the clock", err(await as("noid", { action: "clockIn" }), 400, "Sign in as yourself to use the time clock.") &&
      err(await as("noid", { action: "myTimeStatus" }), 400, "Sign in as yourself to use the time clock."));
    ok("every role has its own clock; signed out is refused", same(await statuses({ action: "myTimeStatus" }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
    await as("staff", { action: "clockOut" });
  }

  console.log("\n=== Timesheets: everyone's time, for a manager ===");
  {
    ok("Admin and Manager read them; Back office and Production don't", same(await statuses({ action: "getTimesheet", from: "2026-11-30", to: "2026-11-30" }), { admin: 200, manager: 200, staff: 403, production: 403, signedOut: 401 }) &&
      same(await statuses({ action: "listTimeEntries", from: "2026-11-30", to: "2026-11-30" }), { admin: 200, manager: 200, staff: 403, production: 403, signedOut: 401 }));
    const range = (extra) => as("manager", { action: "listTimeEntries", ...extra });
    const RANGE_MSG = "Pick the dates as YYYY-MM-DD, the first on or before the last.";
    ok("dates that aren't dates, or the last before the first: refused", err(await range({ from: "2026-11-31", to: "2026-12-01" }), 400, RANGE_MSG) &&
      err(await range({ from: "2026-12-01" }), 400, RANGE_MSG) && err(await range({ from: "2026-11-01", to: "2026-13-01" }), 400, RANGE_MSG) && err(await range({ from: "2026-12-02", to: "2026-12-01" }), 400, RANGE_MSG));
    ok("more than a year: refused; a year exactly is fine", err(await range({ from: "2025-01-01", to: "2026-01-03" }), 400, "Up to a year at a time.") && (await range({ from: "2025-01-01", to: "2026-01-02" })).status === 200);
    ok("a person that isn't a number: refused", err(await range({ from: "2026-11-30", to: "2026-11-30", userId: "pat" }), 400, "Pick a user from the list."));
    let r = await as("manager", { action: "getTimesheet", from: "2026-11-30", to: "2026-11-30", userId: 4 });
    ok("Production's 2½ hours on Monday, as one person's timesheet", r.status === 200 && r.body.timesheet.people.length === 1 && r.body.timesheet.people[0].shiftMinutes === 150 && r.body.timesheet.totals.shiftMinutes === 150);
    r = await as("manager", { action: "saveTimeEntry", entry: { userId: 4, kind: "job", orderId: "CLUB-1", itemId: 11, startedAt: "2026-11-30T14:30:00Z", endedAt: "2026-11-30T15:30:00Z", rateCents: 99999, note: "Missed scan" } });
    ok("Manager adds a missed hour on CLUB-1; the rate is the person's ($15.00), never what was typed", r.status === 200 && Number.isInteger(r.body.id) && r.body.entry.rateCents === 1500 && r.body.entry.laborCents === 1500);
    const jobId = r.body.id;
    ok("…audited with the times and the note", lastAudit("time.entry_saved").d.id === jobId && lastAudit("time.entry_saved").d.note === "Missed scan" && lastAudit("time.entry_saved").d.endedAt === "2026-11-30T15:30:00Z");
    ok("an end before the start: refused", err(await as("manager", { action: "saveTimeEntry", entry: { id: jobId, startedAt: "2026-11-30T15:30:00Z", endedAt: "2026-11-30T14:30:00Z" } }), 400, "The end is before the start."));
    r = await as("manager", { action: "saveTimeEntry", id: jobId, startedAt: "2026-11-30T14:30:00Z", endedAt: "2026-11-30T16:00:00Z", note: "Fixed" });
    ok("a fix sent as the form's own fields changes the entry and answers its id", r.status === 200 && r.body.id === jobId && r.body.entry.minutes === 90);
    ok("Back office and Production can't fix entries", (await as("staff", { action: "saveTimeEntry", entry: { id: jobId, startedAt: "2026-11-30T14:30:00Z" } })).status === 403 &&
      (await as("production", { action: "voidTimeEntry", id: jobId })).status === 403);

    console.log("    rates and labor: only to costs.view");
    const costsIn = async (who, body) => hasKey((await as(who, body)).body, /^(rate|labor)Cents$/);
    ok("Admin and Manager see the rate and the labor in the entries and the timesheet", await costsIn("admin", { action: "listTimeEntries", from: "2026-11-30", to: "2026-11-30" }) &&
      await costsIn("manager", { action: "getTimesheet", from: "2026-11-30", to: "2026-11-30" }));
    r = await as("timekeeper", { action: "getTimesheet", from: "2026-11-30", to: "2026-11-30" });
    ok("a role with Timesheets but without costs.view sees the minutes and not the money", r.status === 200 && r.body.timesheet.totals.jobMinutes === 90 && !hasKey(r.body, /^(rate|labor)Cents$/));
    ok("…nor in the entries, nor in a fix's answer", !(await costsIn("timekeeper", { action: "listTimeEntries", from: "2026-11-30", to: "2026-11-30" })) &&
      !(await costsIn("timekeeper", { action: "saveTimeEntry", entry: { id: jobId, startedAt: "2026-11-30T14:30:00Z", endedAt: "2026-11-30T16:00:00Z" } })));
    ok("voiding needs an id", err(await as("manager", { action: "voidTimeEntry", id: "x" }), 400, "Pick a time entry."));
    r = await as("manager", { action: "voidTimeEntry", id: jobId });
    ok("Manager voids the entry, audited; a second void is refused", r.status === 200 && same(lastAudit("time.entry_voided").d, { id: jobId }) &&
      err(await as("manager", { action: "voidTimeEntry", id: jobId }), 400, "That entry isn't on file, or is already voided."));
    ok("a fix to a voided entry is refused", err(await as("manager", { action: "saveTimeEntry", entry: { id: jobId, startedAt: "2026-11-30T14:30:00Z" } }), 400, "That entry is voided."));
  }

  console.log("\n=== The run actions keep job time while the Time clock is on ===");
  {
    setNow("2026-11-30T17:00:00.000Z");
    // An embroidered cap ready to run (paid, blanks in, design approved) on Machine A.
    await S.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Club cap", pricingMode: "flat", flatPrice: 20, visible: true });
    const blankId = (await S.createBlank(d1, { name: "Example Cap Blank", brand: "Sample", color: "Navy", productType: "cap" })).id;
    await S.setBlankLink(d1, "club", "cap", "OSFA", blankId, "OSFA");
    const hoop = await S.createHoop(d1, { name: "Cap Frame", isCapFrame: true });
    const designId = await S.saveDesign(d1, "club", { name: "Club Crest", stabilizer: "medium", hoopId: hoop });
    await S.addDesignVersion(d1, designId, { designFileKey: "d/a.emb", designFileName: "a.emb", designFileExt: "emb", machineFileKey: "d/a.dst", machineFileName: "a.dst", machineFileExt: "dst", threadColors: [] });
    await S.setProductDesign(d1, "club", "cap", designId);
    const machineA = await S.saveMachine(d1, { name: "Machine A", needleCount: 12, hoopIds: [hoop] });
    const machineB = await S.saveMachine(d1, { name: "Machine B", needleCount: 12, hoopIds: [hoop] });
    await S.insertOrder(d1, { orderId: "CAPS-1", orgId: "club", customerName: "Example Club", contact: "pat@example.com", placedAt: T0 }, [{ productId: "cap", name: "Club cap", type: "cap", size: "OSFA", qty: 4, unitPrice: 20 }]);
    d1._raw.run("UPDATE orders SET paid=1, blankReceivedAt=?, designApprovedAt=? WHERE orderId='CAPS-1'", [T0, T0]);
    const capItem = q1("SELECT id FROM order_items WHERE orderId = 'CAPS-1'").id;
    const jobs = () => q("SELECT * FROM time_entries WHERE kind = 'job' ORDER BY id");

    let r = await as("production", { action: "startRun", org: "club", orderId: "CAPS-1", itemId: capItem, machineId: machineA });
    const run1 = r.body.runId;
    let e = jobs().slice(-1)[0];
    ok("Start on the Run order opens a job entry for whoever pressed it, on that run", r.status === 200 && !!e && e.userId === 4 && e.runId === run1 && e.orderId === "CAPS-1" && e.itemId === capItem && e.endedAt === null && e.startedAt === "2026-11-30T17:00:00.000Z");
    r = await as("production", { action: "myTimeStatus" });
    ok("…it shows as an open job in their status, without its rate or labor (no costs.view)", r.body.time.openJobs.length === 1 && r.body.time.openJobs[0].runId === run1 && !hasKey(r.body, /^(rate|labor)Cents$/));
    await as("admin", { action: "setDecorationStarted", org: "club", orderId: "CLUB-3", itemId: 31 });
    r = await as("admin", { action: "myTimeStatus" });
    ok("…an admin's own open job keeps them", r.body.time.openJobs.length === 1 && hasKey(r.body, /^rateCents$/) && hasKey(r.body, /^laborCents$/));
    await as("admin", { action: "setDecorationStarted", org: "club", orderId: "CLUB-3", itemId: 31, on: false });
    setNow("2026-11-30T17:20:00.000Z");
    r = await as("manager", { action: "completeRun", runId: run1, org: "club", orderId: "CAPS-1" });
    e = q1("SELECT * FROM time_entries WHERE runId = ?", run1);
    ok("Finish closes the run's job time — whoever opened it — at its person's rate", r.status === 200 && e.endedAt === "2026-11-30T17:20:00.000Z" && e.rateCents === 1500);
    r = await as("production", { action: "startRun", org: "club", orderId: "CAPS-1", itemId: capItem, machineId: machineB });
    const run2 = r.body.runId;
    setNow("2026-11-30T17:25:00.000Z");
    r = await as("production", { action: "abortRun", runId: run2, org: "club", orderId: "CAPS-1", abortNote: "Needle broke" });
    e = q1("SELECT * FROM time_entries WHERE runId = ?", run2);
    ok("Abort closes it too: the time spent counts", r.status === 200 && e.endedAt === "2026-11-30T17:25:00.000Z" && e.voidedAt === null);

    // A screen-printed line: Start, its undo, Start, Mark made.
    r = await as("staff", { action: "setDecorationStarted", org: "club", orderId: "CLUB-2", itemId: 21 });
    e = jobs().slice(-1)[0];
    ok("Start on a printed line opens a job entry on the line (no run)", r.status === 200 && r.body.started === true && e.userId === 3 && e.orderId === "CLUB-2" && e.itemId === 21 && e.runId === null && e.endedAt === null);
    const firstStart = e.id;
    r = await as("staff", { action: "setDecorationStarted", org: "club", orderId: "CLUB-2", itemId: 21, on: false });
    ok("its undo voids the entry: the work didn't start after all", r.status === 200 && r.body.started === false && q1("SELECT voidedAt FROM time_entries WHERE id = ?", firstStart).voidedAt === "2026-11-30T17:25:00.000Z");
    await as("staff", { action: "setDecorationStarted", org: "club", orderId: "CLUB-2", itemId: 21 });
    setNow("2026-11-30T18:25:00.000Z");
    r = await as("staff", { action: "makeDecoratedLine", org: "club", orderId: "CLUB-2", itemId: 21 });
    e = jobs().slice(-1)[0];
    ok("Mark made closes it: an hour at Back office's $18.00", r.status === 200 && e.id !== firstStart && e.endedAt === "2026-11-30T18:25:00.000Z" && e.rateCents === 1800);
    r = await admin({ action: "getOrderProfit", orderId: "CLUB-2" });
    const laborOff = r.body.profit.costs.laborCents;
    d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('features', '{"timeClock":true}')`);
    r = await admin({ action: "getOrderProfit", orderId: "CLUB-2" });
    ok("…and that hour is the order's labor in its profit once the Time clock is saved on (none while it isn't)", laborOff === 0 && r.status === 200 && r.body.profit.costs.laborCents === 1800);

    console.log("    never failing the run action");
    const before = jobs().length;
    r = await as("noid", { action: "setDecorationStarted", org: "club", orderId: "CLUB-1", itemId: 11 });
    ok("an admin without a user of their own starts a line: it works, and no time is kept", r.status === 200 && jobs().length === before);
    globalThis.__f427 = {};
    r = await as("production", { action: "setDecorationStarted", org: "club", orderId: "CLUB-1", itemId: 11 });
    ok("with the Time clock off (never switched on) the run actions keep no time", r.status === 200 && jobs().length === before);
    globalThis.__f427 = { timeClock: true };
    d1._raw.exec("ALTER TABLE time_entries RENAME TO time_entries_away");
    logged.length = 0;
    r = await as("production", { action: "startRun", org: "club", orderId: "CAPS-1", itemId: capItem, machineId: machineB });
    ok("when keeping time fails, Start still starts the run", r.status === 200 && Number.isInteger(r.body.runId) && q1("SELECT status FROM production_runs WHERE id = ?", r.body.runId).status === "running");
    ok("…and the problem is logged", logged.some(l => /^Time tracking \(start\) failed; the run action went on/.test(l)));
    logged.length = 0;
    const r3 = await as("production", { action: "completeRun", runId: r.body.runId, org: "club", orderId: "CAPS-1" });
    ok("…Finish still finishes it, logging the stop", r3.status === 200 && logged.some(l => /^Time tracking \(stop\) failed/.test(l)));
    d1._raw.exec("ALTER TABLE time_entries_away RENAME TO time_entries");
  }

  console.log("\n=== The Time clock switch ===");
  {
    globalThis.__f427 = {};
    const OFF = "Time clock is turned off. Turn it on under Settings → Global settings → Features.";
    let r = await as("production", { action: "clockIn" });
    ok("never switched on, it is off: clocking in is refused, naming the switch", err(r, 403, OFF) && r.body.feature === "timeClock");
    ok("…and so is every time action", (await as("manager", { action: "getTimesheet", from: "2026-11-30", to: "2026-11-30" })).status === 403 &&
      (await as("manager", { action: "voidTimeEntry", id: 1 })).status === 403 && (await as("staff", { action: "myTimeStatus" })).status === 403);
    globalThis.__f427 = { timeClock: "yes" };
    ok("only an explicit true turns it on", err(await as("production", { action: "clockOut" }), 403, OFF));
    globalThis.__f427 = { timeClock: false };
    ok("switched off: refused at the gate", err(await as("manager", { action: "listTimeEntries", from: "2026-11-30", to: "2026-11-30" }), 403, OFF));
    ok("signed out learns nothing about the switch", (await as(null, { action: "clockIn" })).status === 401);
    globalThis.__f427 = { timeClock: true };
  }

  // =====================================================================================================================
  console.log("\n=== The Scheduling and Supplies switches ===");
  {
    globalThis.__f427 = { timeClock: true, scheduling: false, supplies: false };
    let r = await as("manager", { action: "getCapacityPlan" });
    ok("Scheduling off: the plan is refused, naming the switch", err(r, 403, "Scheduling and capacity is turned off. Turn it on under Settings → Global settings → Features.") && r.body.feature === "scheduling");
    ok("…and the people, machines and exceptions", (await admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Off" } })).status === 403 && (await admin({ action: "setCapacityException", resourceId: pat, day: "2026-12-09", minutes: 0 })).status === 403 &&
      (await admin({ action: "listCapacityResources" })).status === 403 && (await admin({ action: "deleteCapacityResource", id: press })).status === 403);
    ok("…but the Scheduling settings still read and save, as other Global settings do", (await admin({ action: "getCapacitySettings" })).status === 200 &&
      (await admin({ action: "updateCapacitySettings", capacity: { chunkMinutes: 15 } })).status === 200 &&
      (await admin({ action: "saveGlobalSettingsAll", settings: { capacity: { chunkMinutes: 15 } } })).status === 200);
    r = await as("production", { action: "listSupplies" });
    ok("Supplies off: refused, naming the switch", err(r, 403, "Supplies stock is turned off. Turn it on under Settings → Global settings → Features.") && r.body.feature === "supplies");
    const onHand = q1("SELECT quantity FROM supplies WHERE id = ?", backing).quantity;
    ok("…every supplies action", (await admin({ action: "receiveSupply", supplyId: backing, qty: 1, totalCostCents: 1 })).status === 403 &&
      (await admin({ action: "saveSupplyUsage", rows: [] })).status === 403 && q1("SELECT quantity FROM supplies WHERE id = ?", backing).quantity === onHand);
    ok("findOrder and the job ticket are always there", (await admin({ action: "findOrder", orderId: "CLUB-1" })).status === 200 && (await admin({ action: "getJobTicket", orderId: "CLUB-1" })).status === 200);
    ok("signed out is refused before the switch is told", (await as(null, { action: "getCapacityPlan" })).status === 401 && (await as(null, { action: "listSupplies" })).status === 401);
    globalThis.__f427 = { timeClock: true };
  }

  // =====================================================================================================================
  console.log("\n=== findOrder: a scanned order number, across the shops ===");
  {
    let r = await as("production", { action: "findOrder", orderId: "SCH-7" });
    ok("an order in another shop: where it is (its shop and when it was placed)", r.status === 200 && same(r.body, { status: "ok", orderId: "SCH-7", orgId: "school", placedAt: T0 }));
    ok("a line's barcode (<order>/<line>) finds its order", (await admin({ action: "findOrder", orderId: " SCH-7/71 " })).body.orderId === "SCH-7");
    ok("a scanner that shifted the letters still finds it", (await admin({ action: "findOrder", orderId: "sch-7" })).body.orderId === "SCH-7");
    ok("the exact case wins when two differ only by case", (await admin({ action: "findOrder", orderId: "Ab-1" })).body.orgId === "club" && (await admin({ action: "findOrder", orderId: "AB-1" })).body.orgId === "school");
    ok("not an order number: refused", err(await admin({ action: "findOrder", orderId: "DROP TABLE;" }), 400, "That isn't an order number.") && err(await admin({ action: "findOrder" }), 400, "That isn't an order number."));
    ok("one that isn't there: 404 'No order X.'", err(await admin({ action: "findOrder", orderId: "NOPE-9" }), 404, "No order NOPE-9."));
    ok("every role may scan; signed out is refused", same(await statuses({ action: "findOrder", orderId: "CLUB-1" }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
  }

  console.log("\n=== getJobTicket: everything a work order shows, and no money ===");
  {
    const t = "2026-11-03T10:00:00.000Z";
    d1._raw.exec(`INSERT INTO designs (id, orgId, name, stabilizer, createdAt, updatedAt) VALUES (501,'club','Example Mascot','tearaway','${t}','${t}');
      INSERT INTO design_versions (designId, machineFileName, threadColorsJson, uploadedAt, createdAt, stitchCount) VALUES (501,'old.dst','["Red"]','2026-10-01T00:00:00Z','${t}',1000),
        (501,'mascot.dst','["Navy","Gold"]','2026-11-01T00:00:00Z','${t}',5400);
      INSERT INTO graphics (id, orgId, name, kind, designId, inkColorsJson, createdAt, updatedAt) VALUES (601,'club','Mascot (embroidered)','embroidery',501,'[]','${t}','${t}'),
        (602,'club','Wordmark print','transfer',NULL,'["White","Black"]','${t}','${t}');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate, rushRequested, shippingMethod, totalCents, subtotalCents) VALUES
        ('TIX-1','club','Example Club','pat@example.com','${t}',1,'2026-12-10',1,'Local pickup',123400,120000);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, unitPriceCents, configJson, customerOwned, personalized, persName) VALUES
        (901,'TIX-1','club','tee','Club tee','shirt','L',6,12000,2000,'{"garmentColor":"Navy","locations":[{"location":"Left chest","kind":"embroidery","graphicId":601},{"location":"Back","kind":"transfer","decoration":"screenprint","graphicId":602,"ink":"White"},{"location":"Sleeve","kind":"transfer","custom":true}]}',1,1,'PAT'),
        (902,'TIX-1','club','cap','Club cap','cap','OSFA',2,4000,2000,'{}',0,0,''),
        (903,'TIX-1','club','tee','Club tee','shirt','S',3,6000,2000,'{}',0,0,'');
      UPDATE order_items SET cancelDate = '${t}' WHERE id = 903;
      INSERT INTO order_item_designs (itemId, machineFileName, threadColorsJson, notes, uploadedAt, createdAt, location, stitchCount) VALUES (901,'pat-name.dst','["White"]','Name on sleeve','${t}','${t}','Sleeve',800);`);
    let r = await as("production", { action: "getJobTicket", orderId: "TIX-1", org: "club" });
    const k = r.body.ticket;
    ok("Production reads the ticket of an order", r.status === 200 && !!k);
    ok("the order: shop, barcode (the order number), customer, dates, rush and how it goes out (no notes: orders keep none)", k.orderId === "TIX-1" && k.orgId === "club" && k.shopName === "Example Club" && k.barcode === "TIX-1" &&
      k.customerName === "Example Club" && k.placedAt === t && k.dueDate === "2026-12-10" && k.rush === true && k.shippingMethod === "Local pickup" && !("notes" in k) && k.isTest === false && k.voided === false);
    ok("the live lines only (the cancelled one is left out); pieces is their total", same(k.lines.map(l => l.itemId), [901, 902]) && k.pieces === 8);
    const l1 = k.lines[0];
    ok("a line: its barcode <order>/<line>, product, colour, size and quantity, customer-owned and personalization", l1.barcode === "TIX-1/901" && l1.productId === "tee" && l1.name === "Club tee" &&
      l1.color === "Navy" && l1.size === "L" && l1.qty === 6 && l1.customerOwned === true && l1.personalized === true && l1.persName === "PAT");
    ok("its decorations by location, with the type each is done in", same(l1.decorations.map(d => [d.location, d.type]), [["Left chest", "embroidery"], ["Back", "screenprint"], ["Sleeve", "dtf"]]));
    ok("an embroidered graphic: its design's latest version (name, stitches, thread colours, backing)", l1.decorations[0].graphic === "Mascot (embroidered)" &&
      same(l1.decorations[0].design, { name: "Example Mascot", stitchCount: 5400, threadColors: ["Navy", "Gold"], stabilizer: "tearaway" }));
    ok("a printed graphic: its ink colours and the ink asked for, no design", same(l1.decorations[1].inkColors, ["White", "Black"]) && l1.decorations[1].ink === "White" && l1.decorations[1].design === null);
    ok("a customer's own artwork is marked custom, with no graphic", l1.decorations[2].custom === true && l1.decorations[2].graphic === "");
    ok("the line's own uploaded design (personalization) is listed", same(l1.lineDesigns, [{ location: "Sleeve", fileName: "pat-name.dst", stitchCount: 800, threadColors: ["White"], notes: "Name on sleeve" }]));
    const l2 = k.lines[1];
    ok("a classic product's line lists the product's own designs, with their placement", l2.decorations.length === 0 && l2.productDesigns.length === 1 && l2.productDesigns[0].name === "Club Crest");
    ok("no price, cost, total or payment anywhere in the ticket", !hasKey(r.body, /cents|price|cost|total|paid|payment/i) && !/1234|120000|12000/.test(JSON.stringify(r.body)));
    ok("a ticket for the order in the wrong shop: not found", err(await admin({ action: "getJobTicket", orderId: "TIX-1", org: "school" }), 404, "That order wasn't found."));
    ok("one that isn't there: not found", err(await admin({ action: "getJobTicket", orderId: "TIX-404" }), 404, "That order wasn't found."));
    ok("an id that isn't one: refused", err(await admin({ action: "getJobTicket", orderId: "a b" }), 400, "That isn't an order number.") && err(await admin({ action: "getJobTicket" }), 400, "That isn't an order number."));
    ok("without the shop named it still finds the order", (await admin({ action: "getJobTicket", orderId: "TIX-1" })).body.ticket.orderId === "TIX-1");
    ok("every role reads tickets; signed out is refused", same(await statuses({ action: "getJobTicket", orderId: "TIX-1", org: "club" }), { admin: 200, manager: 200, staff: 200, production: 200, signedOut: 401 }));
  }

  // =====================================================================================================================
  console.log("\n=== The shop form: the ship-date tick and the payment methods ===");
  {
    let r = await admin({ action: "createOrg", orgId: "band", subdomain: "band", name: "Example Band Boosters", enabledPayments: { card: false, net30: false, giftCard: "no", "bad key!": true }, showShipEstimate: true });
    let o = q1("SELECT enabledPayments, showShipEstimate FROM orgs WHERE orgId = 'band'");
    ok("a new shop: the boxes sent are laid over the usual ones, true / false only, and the tick is saved", r.status === 200 &&
      same(JSON.parse(o.enabledPayments), { card: false, venmo: true, zelle: true, check: true, net30: false }) && o.showShipEstimate === 1);
    await admin({ action: "createOrg", orgId: "choir", subdomain: "choir", name: "Example Choir", showShipEstimate: "yes" });
    o = q1("SELECT enabledPayments, showShipEstimate FROM orgs WHERE orgId = 'choir'");
    ok("no boxes sent: the usual four; a tick that isn't true is off", same(JSON.parse(o.enabledPayments), { card: true, venmo: true, zelle: true, check: true }) && o.showShipEstimate === 0);
    d1._raw.exec(`UPDATE orgs SET enabledPayments = '{"card":true,"check":true,"giftCard":false}' WHERE orgId = 'band'`);
    r = await admin({ action: "updateOrg", orgId: "band", name: "Example Band Boosters", enabledPayments: { card: true, check: false, net30: true } });
    o = q1("SELECT enabledPayments, showShipEstimate FROM orgs WHERE orgId = 'band'");
    ok("saving the form merges the boxes: the gift card's (not on the form) is kept, Net 30 is taken", r.status === 200 && same(JSON.parse(o.enabledPayments), { card: true, check: false, giftCard: false, net30: true }));
    ok("…and a form that doesn't send the ship-date tick keeps it", o.showShipEstimate === 1);
    r = await admin({ action: "updateOrg", orgId: "band", name: "Example Band Boosters", showShipEstimate: false });
    o = q1("SELECT enabledPayments, showShipEstimate FROM orgs WHERE orgId = 'band'");
    ok("a form that sends no boxes keeps them; unticking turns the ship date off", same(JSON.parse(o.enabledPayments), { card: true, check: false, giftCard: false, net30: true }) && o.showShipEstimate === 0);
    const upd = audits("org.updated").filter(a => a.orgId === "band").slice(-1)[0];
    ok("…the change is audited", !!upd && same(upd.d.changes.showShipEstimate, { from: true, to: false }));
    r = await admin({ action: "listOrgsAdmin" });
    ok("listOrgsAdmin says Net 30 is off in Global settings (no per-shop tick to show)", r.status === 200 && r.body.globalNet30 === false && Array.isArray(r.body.orgs));
    d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', '{"card":true,"net30":true}')`);
    ok("…and on once Global settings has Net 30 on", (await admin({ action: "listOrgsAdmin" })).body.globalNet30 === true);
    ok("getDecorationSettings: no transfers in stock", (await admin({ action: "getDecorationSettings" })).body.transferStockLeft === false);
    d1._raw.exec(`INSERT INTO transfers (name, quantity, createdAt, updatedAt) VALUES ('Example Crest DTF', 0, 't', 't')`);
    ok("…a transfer with none left is still none", (await admin({ action: "getDecorationSettings" })).body.transferStockLeft === false);
    d1._raw.exec(`UPDATE transfers SET quantity = 12`);
    ok("…and with some left, the menu keeps Transfers", (await admin({ action: "getDecorationSettings" })).body.transferStockLeft === true);
  }

  // =====================================================================================================================
  console.log("\n=== estimateShipDate: the cart's soonest ship date ===");
  {
    setNow("2026-12-01T05:30:00.000Z");   // Monday 23:30 in Chicago
    // Its own shop floor: Pat (8 hours Monday–Friday) and Press 1; 40 tees paid for, due later; 500 tees not paid for.
    const d3 = await freshDb();
    d3._raw.exec(`UPDATE orgs SET showShipEstimate = 1 WHERE orgId = 'club';
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes, decorationType, noBlankNeeded, visible) VALUES
        ('tee','club','shirt','Club tee','flat',2000,'t','t',3,'screenprint',1,1), ('hood','club','shirt','Club hoodie','flat',4000,'t','t',3,'screenprint',0,1),
        ('ebook','club','digital','Club pattern','flat',500,'t','t',NULL,'',1,1);
      UPDATE products SET digital = 1 WHERE productId = 'ebook';
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('CLUB-1','club','Example Club','pat@example.com','${T0}',1,'2026-12-20'),
        ('CLUB-9','club','Example Unpaid Buyer','lee@example.com','${T0}',0,NULL);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES
        (11,'CLUB-1','club','tee','Club tee','shirt','M',40,80000,'{}'), (91,'CLUB-9','club','tee','Club tee','shirt','M',500,1000000,'{}');`);
    const week = { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 };
    const pat3 = (await admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Pat Example", weekJson: week } }, d3)).body.id;
    await admin({ action: "saveCapacityResource", resource: { kind: "machine", name: "Press 1", decorationTypes: ["screenprint"], weekJson: week } }, d3);
    const shop = (body, sub = "club") => call(d3, { action: "estimateShipDate", ...body }, shopOrigin(sub) + "/api/orders");
    const tees = (qty = 10, extra = {}) => ({ items: [{ productId: "tee", qty, ...extra }] });
    globalThis.__rl427.calls.length = 0;
    let r = await shop(tees());
    ok("10 tees on the club's own page: they fit Monday after the paid work, so the soonest ship day is Tuesday, with the note", r.status === 200 && r.body.ok === true && r.body.shipDay === "2026-12-01" &&
      r.body.note === "This is an estimate — you'll get a firmer date once we accept your order.");
    ok("…the unpaid 500 tees hold none of the shop's time", r.body.shipDay === "2026-12-01");
    ok("…and the answer is that alone: no other orders, no plan, no people", same(Object.keys(r.body).sort(), ["note", "ok", "shipDay", "status"]) && !/CLUB|Example|Pat|Press/.test(JSON.stringify(r.body)));
    ok("it is rate-limited per address, 20 a minute", same(globalThis.__rl427.calls, [{ bucket: "ship_estimate", perMinute: 20 }]));
    globalThis.__rl427.blocked = true;
    r = await shop(tees());
    ok("over the limit: 429", r.status === 429 && r.body.retryAfter === 42);
    globalThis.__rl427.blocked = false;
    ok("the shop is the page's, whatever orgId is sent", (await shop({ orgId: "school", ...tees() })).body.ok === true);
    r = await call(d3, { action: "estimateShipDate", orgId: "club", ...tees() }, "https://" + ROOT + "/api/orders");
    ok("from the site's main address: refused", err(r, 403, "Orders are placed from a shop's own page."));
    ok("from the admin's address: refused", err(await call(d3, { action: "estimateShipDate", orgId: "club", ...tees() }), 403, "Not available here."));
    r = await call(d3, { action: "estimateShipDate", orgId: "club", ...tees() }, "http://localhost:8788/api/orders");
    ok("on a developer's own machine the orgId sent names the shop", r.status === 200 && r.body.ok === true && r.body.shipDay === "2026-12-01");
    const none = async (body, sub) => { const x = await shop(body, sub); return x.status === 200 && same(x.body, { status: "ok", ok: false }); };
    ok("a shop without the tick: { ok: false } and nothing more", await none(tees(), "school"));
    ok("a shop that isn't open: { ok: false }", await none(tees(), "closed"));
    ok("no items, or more than 50 lines: { ok: false }", await none({ items: [] }) && await none({}) && await none({ items: Array.from({ length: 51 }, () => ({ productId: "tee", qty: 1 })) }));
    ok("50 lines is fine", (await shop({ items: Array.from({ length: 50 }, () => ({ productId: "tee", qty: 1 })) })).body.ok === true);
    ok("a quantity of 0, over 10,000 or a fraction: { ok: false }", await none(tees(0)) && await none(tees(10001)) && await none(tees(1.5)));
    ok("a line that isn't a product: { ok: false }", await none({ items: [null] }) && await none({ items: [{ productId: 7, qty: 1 }] }) && await none({ items: [{ productId: "", qty: 1 }] }) &&
      await none({ items: [{ productId: "x".repeat(101), qty: 1 }] }));
    ok("a product the shop doesn't have, a digital one or a gift card: nothing to plan, { ok: false }", await none({ items: [{ productId: "nope", qty: 1 }] }) &&
      await none({ items: [{ productId: "ebook", qty: 1 }] }) && await none({ items: [{ productId: "__giftcard__", qty: 1 }] }));
    const loc = (n) => call(d3, { action: "estimateShipDate", orgId: n, ...tees() }, "http://127.0.0.1:8788/api/orders");
    ok("on a developer's machine, no shop or a name over 100 characters: { ok: false }", same((await loc(undefined)).body, { status: "ok", ok: false }) && same((await loc("x".repeat(101))).body, { status: "ok", ok: false }));
    ok("a line's options too long to read are left out, not refused", (await shop(tees(10, { config: { note: "x".repeat(20001) } }))).body.ok === true);
    r = await shop({ items: [{ productId: "hood", qty: 10 }] });
    ok("a cart needing blanks the shop doesn't have starts after the 5 business days to get them", r.body.ok === true && r.body.shipDay === "2026-12-08");
    r = await shop(tees(10000));
    ok("more work than the plan's 6 weeks hold: { ok: false }", same(r.body, { status: "ok", ok: false }));

    console.log("    each vendor's own shipping time and a shop's set delivery dates (migrations/0131)");
    d3._raw.exec(`INSERT INTO vendors (id, name, forBlanks, createdAt, updatedAt, leadDays) VALUES (1,'Example Blanks Co',1,'t','t',7);
      INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (1,'Example hoodie blank','Example Blanks Co','t','t');
      INSERT INTO blank_sizes (blankId, color, size, quantity) VALUES (1,'','M',0);
      INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club','hood','','M',1,'','M');`);
    r = await shop({ items: [{ productId: "hood", qty: 10, config: { size: "M" } }] });
    ok("blanks from a vendor that takes 7 business days: the work starts Wednesday 9 December, shipping Thursday", r.body.ok === true && r.body.shipDay === "2026-12-10");
    d3._raw.run("UPDATE vendors SET leadDays = NULL");
    ok("the same vendor with no time of its own: the default 5 business days", (await shop({ items: [{ productId: "hood", qty: 10, config: { size: "M" } }] })).body.shipDay === "2026-12-08");
    d3._raw.run("UPDATE vendors SET leadDays = 7");
    // The line's own size, as the cart sends it (top-level `size`, as checkout reads it).
    r = await shop({ items: [{ productId: "hood", qty: 10, size: "M" }] });
    ok("the size the cart sends is read: none in stock, so the vendor's 7 days", r.body.ok === true && r.body.shipDay === "2026-12-10");
    d3._raw.run("UPDATE blank_sizes SET quantity = 10 WHERE blankId = 1");
    r = await shop({ items: [{ productId: "hood", qty: 10, size: "M" }] });
    ok("…with 10 in stock nothing has to be bought, so it ships sooner", r.body.ok === true && r.body.shipDay < "2026-12-08");
    ok("…but 11 needs one more, so the vendor's time again", (await shop({ items: [{ productId: "hood", qty: 11, size: "M" }] })).body.shipDay === "2026-12-10");
    d3._raw.run("UPDATE blank_sizes SET quantity = 0 WHERE blankId = 1");
    const meeting = { mode: "dates", rules: [{ kind: "monthly", nth: 1, weekday: "mon" }], label: "meeting", minLead: { n: 14, unit: "days" }, handoff: { kind: "bring", readyDaysBefore: 1 } };
    d3._raw.run("UPDATE orgs SET deliveryJson = ? WHERE orgId = 'club'", [JSON.stringify(meeting)]);
    r = await shop({ items: [{ productId: "hood", qty: 10, config: { size: "M" } }] });
    ok("a shop meeting the first Monday, order 14 days before: December 7 is too soon, so January 4, order by December 21",
      r.body.ok === true && same(r.body.delivery, { day: "2027-01-04", orderBy: "2026-12-21", nextDay: "2027-02-01", label: "meeting", movedForCapacity: false }));
    ok("…with the note and no ship date (customers can't choose shipping)", r.body.note === "This is an estimate — you'll get a firmer date once we accept your order." && !("shipDay" in r.body) &&
      same(Object.keys(r.body).sort(), ["delivery", "note", "ok", "status"]));
    d3._raw.run("UPDATE orgs SET deliveryJson = ? WHERE orgId = 'club'", [JSON.stringify({ ...meeting, minLead: null, allowShipping: true })]);
    r = await shop({ items: [{ productId: "hood", qty: 10, config: { size: "M" } }] });
    ok("no minimum: December 7 would be open, but the blanks arrive too late for it, so it moves to January 4 and says why",
      r.body.delivery.day === "2027-01-04" && r.body.delivery.movedForCapacity === true && r.body.delivery.orderBy === "");
    ok("…customers who may choose shipping get the ship date too", r.body.shipDay === "2026-12-10");
    r = await shop(tees());
    ok("tees from stock, no minimum: ready in time for December 7", r.body.delivery.day === "2026-12-07" && r.body.delivery.movedForCapacity === false);
    d3._raw.run("UPDATE orgs SET deliveryJson = '' WHERE orgId = 'club'");
    ok("back to shipping: the ship date alone", same(Object.keys((await shop(tees())).body).sort(), ["note", "ok", "shipDay", "status"]));

    console.log("    the switches");
    globalThis.__f427 = { timeClock: true, scheduling: false };
    ok("Scheduling off: { ok: false }", await none(tees()));
    globalThis.__f427 = { timeClock: true, storefront: false };
    ok("the storefront off: { ok: false }", await none(tees()));
    globalThis.__f427 = { timeClock: true };

    console.log("    the work already in, kept for a minute");
    await admin({ action: "setCapacityException", resourceId: pat3, day: "2026-11-30", minutes: 0, note: "Off sick" }, d3);
    ok("within the minute the base plan kept is used (the same day)", (await shop(tees())).body.shipDay === "2026-12-01");
    setNow("2026-12-01T05:31:05.000Z");
    r = await shop(tees());
    ok("after 60 seconds it is worked out again: Pat is off Monday, so it ships a day later", r.body.ok === true && r.body.shipDay === "2026-12-02");

    console.log("    nothing set up");
    const d2 = await freshDb();
    d2._raw.exec(`UPDATE orgs SET showShipEstimate = 1 WHERE orgId = 'club';
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes, decorationType, noBlankNeeded, visible) VALUES ('tee','club','shirt','Club tee','flat',2000,'t','t',3,'screenprint',1,1);`);
    r = await call(d2, { action: "estimateShipDate", ...tees() }, shopOrigin("club") + "/api/orders");
    ok("no people or machines set up: { ok: false }", same(r.body, { status: "ok", ok: false }));
  }

  // =====================================================================================================================
  console.log("\n=== A database from before migrations/0122 ===");
  {
    const old = await freshDb("0122");
    old._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('OLD-1','club','Example Club','pat@example.com','${T0}',1);`);
    const NOT_READY = "The database needs an update first (migrations/0122_shop_floor.sql). Run the migrations, then try again.";
    ok("the supplies list says the database needs the update (503)", err(await admin({ action: "listSupplies" }, old), 503, NOT_READY));
    ok("so does clocking in", err(await as("production", { action: "clockIn" }, old), 503, NOT_READY));
    ok("…and adding a person to the calendar", err(await admin({ action: "saveCapacityResource", resource: { kind: "person", name: "Pat Example" } }, old), 503, NOT_READY));
    let r = await admin({ action: "getCapacityPlan" }, old);
    ok("the plan still opens, with no one set up", r.status === 200 && same(r.body.resourceList, []) && Array.isArray(r.body.jobs));
    ok("the people list is empty, not an error", same((await admin({ action: "listCapacityResources" }, old)).body.resources, []));
    ok("one's own status says not clocked in", (await as("staff", { action: "myTimeStatus" }, old)).body.time.clockedIn === false);
    ok("the Scheduling settings read their defaults", (await admin({ action: "getCapacitySettings" }, old)).body.capacity.chunkMinutes === 15);
    ok("findOrder and the job ticket work as before", (await admin({ action: "findOrder", orderId: "old-1" }, old)).body.orderId === "OLD-1" && (await admin({ action: "getJobTicket", orderId: "OLD-1" }, old)).status === 200);
    r = await call(old, { action: "estimateShipDate", items: [{ productId: "tee", qty: 1 }] }, shopOrigin("club") + "/api/orders");
    ok("the cart's ship date is simply not shown", same(r.body, { status: "ok", ok: false }));
  }

  finished = true;
})().catch((e) => { realError(e); ok("the test ran without throwing", false); finished = true; });
