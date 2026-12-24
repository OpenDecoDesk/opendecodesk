process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// Get started (phase 11), the parts the other phase 11 tests never ran:
//   saveSetupWizard on an applied state that has no answers or preset recorded (null still matches, anything else
//     is refused); setupWizardInUse_ without a day (the business's day from the saved Region zone), and with a
//     database that answers nothing (no row, no results, a count that isn't a number);
//   Setup status's Database row when the database has a migration record with updates missing, and the payment
//     details row when the payment methods setting holds nothing;
//   saveServiceKey / removeServiceKey in orders.js: no service named, nobody signed in (or no sign-in check at all),
//     a session without a user id or the installer's, a user that can't be read or is gone, Remove with and
//     without a domain, and a failed save audited as refused (a plain refusal) or unexpected.
// The real db.js, setupStatus.js, migrationCheck.js and orders.js on sql.js (testlib/d1-shim.js), as test450 glues
// them; the service-key steps (serviceKeys.js), the password check and who is signed in are stand-ins here, so no
// outside service is ever called (fetch throws). Invented data only. The clock and the zone are fixed: 11:30 pm in
// Chicago on Nov 28, 2026, already Nov 29 in UTC.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

const RealDate = Date;
const NOW = RealDate.parse("2026-11-29T05:30:00.000Z");
class FixedDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(NOW); else super(...a); }
  static now() { return NOW; }
}
globalThis.Date = FixedDate;

global.fetch = async (url) => { throw new Error("unexpected outside call " + url); };
global.caches = { default: { async match() { return undefined; }, async put() {} } };
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { return true; }\n";

// The stand-ins the handler reaches through: who is signed in, the password check and the service-key steps.
// `let`, so a check can swap one (an install glued without a sign-in check has no adminUser function at all).
const T = globalThis.__t458 = {
  me: null, saveCalls: [], removeCalls: [], saveThrows: null, removeThrows: null,
};
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/migrationList.js")) + "\n" + strip(read("functions/_lib/migrationCheck.js")) + "\n" + strip(read("functions/_lib/setupStatus.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'olive@example.com';\n" +
  "let adminUser = (request) => globalThis.__t458.me; const adminLevel = () => 'full'; const adminCan = () => true;\n" +
  "const checkCurrentPassword = async (env, request, user, pw) => pw === 'correct horse battery' ? null : jsonResponse({ status: 'error', code: 'wrong_password', message: 'That password is not right.' }, 401);\n" +
  "const SERVICE_KEY_SERVICES = ['stripe', 'shippo', 'resend', 'turnstile', 'r2', 'mailboxKey', 'cloudflare'];\n" +
  "const serviceKeysStatus = () => ({ services: {}, tokenLink: '' });\n" +
  "const saveServiceKeyValue = async (env, req) => { globalThis.__t458.saveCalls.push(req); if (globalThis.__t458.saveThrows) throw globalThis.__t458.saveThrows; return { names: ['SHIPPO_API_KEY'], mode: 'test', last4: 'b_01' }; };\n" +
  "const removeServiceKeyValue = async (env, req) => { globalThis.__t458.removeCalls.push(req); if (globalThis.__t458.removeThrows) throw globalThis.__t458.removeThrows; return { names: ['SHIPPO_API_KEY'], notes: [] }; };\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, saveSetupWizard, getSetupWizard, setupWizardInUse_, setAdminUser: (f) => { adminUser = f; } };")();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
async function freshDb() {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) d1.execFile(read("migrations/" + f));
  return d1;
}
const ADMIN = "https://admin.example.com";
const callOn = (env) => async (body) => {
  const pending = [];
  const res = await L.ordersApi({ env, waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})),
    request: { url: ADMIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
  await Promise.all(pending);
  return { status: res.status, body: JSON.parse(await res.text()) };
};
const audits = (d1, action) => d1.q("SELECT detail FROM audit_log WHERE action = ? ORDER BY id", action).map(r => JSON.parse(r.detail || "null"));
const setRaw = (d1, key, value) => d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('${key}', '${value.replace(/'/g, "''")}')`);

(async () => {
  console.log("=== Applied with no answers or preset recorded (saveSetupWizard) ===");
  {
    const d1 = await freshDb();
    setRaw(d1, "setupWizard", JSON.stringify({ v: 1, startedAt: "2026-11-01T12:00:00.000Z", appliedAt: "2026-11-02T12:00:00.000Z", appliedBy: "olive@example.com" }));
    let s = null, e0 = null;
    try { s = await L.saveSetupWizard(d1, { answers: null, preset: null, step: "done" }, { by: "olive@example.com" }); } catch (x) { e0 = x; }
    ok("answers and preset sent as nothing still match an applied state that recorded none: the step is saved", !e0 && !!s && s.step === "done" && s.appliedAt === "2026-11-02T12:00:00.000Z");
    let e = null;
    try { await L.saveSetupWizard(d1, { preset: "club" }, { by: "olive@example.com" }); } catch (x) { e = x; }
    ok("a preset sent there is a change: refused, start the questions again", !!e && /already applied\. Start the questions again/.test(e.message));
    e = null;
    try { await L.saveSetupWizard(d1, { answers: { types: ["embroidery"] } }, { by: "olive@example.com" }); } catch (x) { e = x; }
    ok("…and so are answers", !!e && /already applied/.test(e.message));
    ok("…the stored state keeps no preset or answers", (() => { const v = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'setupWizard'")[0].value); return v.preset === null && v.answers === null && v.step === "done"; })());
  }

  console.log("\n=== In-use counts (setupWizardInUse_) ===");
  {
    const d1 = await freshDb();
    setRaw(d1, "locale", JSON.stringify({ timeZone: "America/Chicago" }));
    d1._raw.exec("INSERT INTO discount_codes (code, kind, percentBps, maxUses, active, expiresOn, createdAt) VALUES ('SAVE10', 'percent', 1000, 5, 1, '2026-11-28', '2026-11-01')");
    const u = await L.setupWizardInUse_(d1);
    ok("no day given: the business's own day (Nov 28 in Chicago, Nov 29 in UTC) counts a code whose last day is Nov 28", u.discountCodes === 1);
    const u2 = await L.setupWizardInUse_(d1, { today: "not a day" });
    ok("…a day that isn't one is worked out the same way", u2.discountCodes === 1);
    const u3 = await L.setupWizardInUse_(d1, { today: "2026-11-29" });
    ok("…and a day given is used as it is (Nov 29: that code has ended)", u3.discountCodes === 0);

    const stmt = (first, all) => ({ bind() { return this; }, first: async () => first, all: async () => all });
    const silent = { prepare: () => stmt(null, {}) };
    const s = await L.setupWizardInUse_(silent, { today: "2026-11-28" });
    ok("a database that answers no row: every count 0, gift cards none with no balance, no products by type",
      s.quotes === 0 && s.discountCodes === 0 && s.campaigns === 0 && s.net30Unpaid === 0 && s.digitalProducts === 0 && s.ownGarmentOrders === 0 &&
      s.openTimeEntries === 0 && s.giftCards.count === 0 && s.giftCards.balanceCents === 0 && JSON.stringify(s.productsByType) === "{}");
    const odd = { prepare: (sql) => stmt({ n: "lots", c: null }, { results: [{ t: "embroidery", n: 3 }, { t: "dtf", n: "several" }] }) };
    const o = await L.setupWizardInUse_(odd, { today: "2026-11-28" });
    ok("a count that isn't a number reads 0, per type too", o.quotes === 0 && o.giftCards.balanceCents === 0 && o.productsByType.embroidery === 3 && o.productsByType.dtf === 0);
  }

  console.log("\n=== Setup status: the database's updates and the payment methods ===");
  {
    const d1 = await freshDb();
    d1._raw.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, applied_at TEXT)");
    d1._raw.exec("INSERT INTO d1_migrations (name) VALUES ('0001_add_parcel_dimensions.sql')");
    const call = callOn({ DB: d1, ROOT_DOMAIN: "example.com" });
    let r = await call({ action: "getSetupStatus" });
    const db = r.body.items.find(i => i.key === "database");
    ok("a database whose record misses updates: the Database row isn't ready and names how many and which", r.status === 200 && db.ready === false &&
      /database updates haven't been applied \(0002_audit_log\.sql/.test(db.note) && /npm run db:migrate/.test(db.note));
    d1._raw.exec("DELETE FROM d1_migrations");
    const all = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_.*\.sql$/.test(f));
    for (const f of all) d1._raw.exec(`INSERT INTO d1_migrations (name) VALUES ('${f}')`);
    r = await call({ action: "getSetupStatus" });
    const db2 = r.body.items.find(i => i.key === "database");
    ok("…with every update recorded it is ready, with no note", db2.ready === true && db2.note === "");

    setRaw(d1, "enabledPayments", JSON.stringify({ card: true, venmo: false, zelle: false, check: false }));
    r = await call({ action: "getSetupStatus" });
    const pd = r.body.items.find(i => i.key === "paymentDetails");
    ok("payment methods turned off: their details aren't asked for", !/Venmo/.test(pd.note) && !/Zelle/.test(pd.note) && /contact email or phone/.test(pd.note));
    setRaw(d1, "enabledPayments", "null");
    r = await call({ action: "getSetupStatus" });
    const pd2 = r.body.items.find(i => i.key === "paymentDetails");
    ok("a payment methods setting that holds nothing counts every method on: Venmo, Zelle and the check address asked for",
      /Venmo username/.test(pd2.note) && /Zelle email or phone/.test(pd2.note) && /Business postal address/.test(pd2.note));
  }

  console.log("\n=== Saving and removing a service key: who, and what goes wrong ===");
  {
    const d1 = await freshDb();
    d1._raw.exec("INSERT INTO users (id, email, name, role, status, createdAt, updatedAt) VALUES (1, 'olive@example.com', 'Olive Owner', 'admin', 'active', '2026-11-01', '2026-11-01')");
    let usersFail = false;
    const db = Object.create(d1);
    db.prepare = (sql) => { if (usersFail && /FROM users/.test(sql)) throw new Error("users table is busy"); return d1.prepare(sql); };
    const env = { DB: db, ROOT_DOMAIN: "example.com" };
    const call = callOn(env);
    const PW = "correct horse battery";
    const olive = { id: 1, email: "olive@example.com", role: "admin", bootstrap: false };
    const nothingCalled = () => T.saveCalls.length === 0 && T.removeCalls.length === 0;

    T.me = olive;
    let r = await call({ action: "saveServiceKey", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    ok("no service named: 400 unknown service, nothing called", r.status === 400 && /That service isn't recognized/.test(r.body.message) && nothingCalled());

    T.me = null;
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    ok("nobody signed in: 403 own_account, nothing called", r.status === 403 && r.body.code === "own_account" && /your own account/.test(r.body.message) && nothingCalled());
    T.me = { email: "olive@example.com", role: "admin", bootstrap: false };
    r = await call({ action: "removeServiceKey", service: "shippo", password: PW });
    ok("a session with no user id: 403 own_account", r.status === 403 && r.body.code === "own_account" && nothingCalled());
    T.me = { id: 1, email: "", role: "admin", bootstrap: true };
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    ok("the installer's passphrase session: 403 own_account", r.status === 403 && r.body.code === "own_account" && nothingCalled());
    L.setAdminUser(undefined);
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    ok("no sign-in check to ask at all: 403 own_account (fails closed)", r.status === 403 && r.body.code === "own_account" && nothingCalled());
    L.setAdminUser(() => T.me);

    T.me = { id: 42, email: "pat@example.com", role: "admin", bootstrap: false };
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    ok("a signed-in user no longer in the database: 401, sign in again, nothing called", r.status === 401 && /Sign in again/.test(r.body.message) && nothingCalled());

    T.me = olive; usersFail = true;
    const errLog = console.error; const logged = []; console.error = (...a) => logged.push(a.join(" "));
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    console.error = errLog; usersFail = false;
    ok("the user can't be read: 401, sign in again, nothing called", r.status === 401 && /Sign in again/.test(r.body.message) && nothingCalled());
    ok("…and the server log says why, without the key", logged.length === 1 && /could not read the user: users table is busy/.test(logged[0]) && !logged[0].includes("shippo_test_key"));

    r = await call({ action: "removeServiceKey", service: "shippo", password: PW });
    const rm = T.removeCalls.pop();
    ok("Remove on the site's domain: removed, told the admin address on it", r.status === 200 && /Removed\./.test(r.body.message) &&
      rm.service === "shippo" && rm.hostname === "admin.example.com" && rm.adminHost === "admin.example.com");
    ok("…audited as removed with the service only", JSON.stringify(audits(d1, "settings.service_key_removed").pop()) === '{"service":"shippo"}');
    delete env.ROOT_DOMAIN;
    r = await call({ action: "removeServiceKey", service: "shippo", password: PW });
    const rm2 = T.removeCalls.pop();
    ok("Remove without a domain: no admin address to give", r.status === 200 && rm2.adminHost === "");
    T.removeThrows = Object.assign(new Error("Nothing to remove: SHIPPO_API_KEY isn't set on the Worker."), { userFacing: true });
    r = await call({ action: "removeServiceKey", service: "shippo", password: PW });
    ok("a plain refusal while removing: 400 with its message and no code", r.status === 400 && r.body.code === null && /Nothing to remove/.test(r.body.message));
    T.removeThrows = null;
    env.ROOT_DOMAIN = "example.com";

    T.saveThrows = Object.assign(new Error("Shippo didn't accept that key."), { userFacing: true });
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    ok("a refusal with no code while saving: 400 with its message", r.status === 400 && r.body.code === null && /didn't accept that key/.test(r.body.message));
    ok("…audited as failed with code refused", JSON.stringify(audits(d1, "settings.service_key_failed").pop()) === '{"service":"shippo","code":"refused"}');
    T.saveThrows = Object.assign(new Error("slow"), { userFacing: true, code: "timeout" });
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    ok("a timeout keeps its own code: 504, audited as timeout", r.status === 504 && r.body.code === "timeout" && audits(d1, "settings.service_key_failed").pop().code === "timeout");
    T.saveThrows = new TypeError("fetch failed");
    console.error = () => {};
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    console.error = errLog;
    ok("an unexpected error: 502, a plain message, audited as unexpected", r.status === 502 && /The service couldn't be reached/.test(r.body.message) &&
      audits(d1, "settings.service_key_failed").pop().code === "unexpected");
    T.saveThrows = null;
    const before = T.saveCalls.length;
    r = await call({ action: "saveServiceKey", service: "shippo", serviceKey: "shippo_test_key_for_stub_01", password: PW });
    const sv = T.saveCalls[before];
    ok("a save on the site's domain: saved, given the domain and the admin address", r.status === 200 && sv.rootDomain === "example.com" && sv.adminHost === "admin.example.com" &&
      JSON.stringify(audits(d1, "settings.service_key_saved").pop()) === '{"service":"shippo","mode":"test","last4":"b_01"}');
  }

  finished = true;
  process.exit();
})();
