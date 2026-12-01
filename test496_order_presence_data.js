// Who has an order open (phase 13, migrations/0126) on the server: the real orders.js / db.js / board.js on sql.js
// through the D1 shim. Invented shops, orders and people only. The clock is fixed (Date is replaced) and moved on by the test.
//   1. The migration: order_presence, the same in schema.sql, one row per order and person, mode viewing or editing.
//   2. touchOrderPresence: any role that reads orders may send it; who it is comes from the session, never the body;
//      'none' takes the row away; what it refuses; an order that isn't there gets no row; it is cheap (one statement,
//      and no write when the same thing was said within 20 seconds).
//   3. getBoardOrders: openBy on each card — the others seen within 2 minutes, the ones editing first, never the caller
//      — for the whole board and for cards read by id; nothing extra when db.js isn't asked for it.
//   4. A database without the table: the action answers ok and the board shows no one.
//   5. The hourly scheduled job deletes rows a day old.
process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

const RealDate = Date;
let NOW = RealDate.parse("2026-12-01T15:00:00.000Z");
class FixedDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(NOW); else super(...a); }
  static now() { return NOW; }
}
globalThis.Date = FixedDate;
const iso = (ms) => new RealDate(ms).toISOString();
const SEC = 1000, MIN = 60000, DAY = 864e5;
const later = (ms) => { NOW += ms; };

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { process.stdout.write(String(e && e.stack) + "\n"); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const quiet = [];
console.error = (...a) => quiet.push(a.join(" "));

// Who is signed in: globalThis.__user = { id, name, email, role } (a built-in role), or null. The role decides what the
// session may do, as adminAuth.js does after requireAdmin.
const ROLES = {}, LEVELS = {};
for (const k of Object.keys(roles.DEFAULT_ROLES)) { ROLES[k] = roles.DEFAULT_ROLES[k]; LEVELS[k] = roles.effectivePermissions(roles.DEFAULT_ROLES[k]); }
const who = `const { adminUser, adminLevel, adminCan } = (() => {
  const ROLES = ${JSON.stringify(ROLES)}, LEVELS = ${JSON.stringify(LEVELS)};
  const rank = (l) => l === "full" ? 3 : l === "edit" ? 2 : l === "read" ? 1 : 0;
  const adminUser = () => { const u = globalThis.__user; return u && ROLES[u.role] ? Object.assign({ roleInfo: ROLES[u.role], pending: null, bootstrap: false }, u) : null; };
  const adminLevel = (request, fn) => { const u = adminUser(); if (!u) return "none"; return u.roleInfo.locked && u.roleInfo.key === "admin" ? "full" : (LEVELS[u.role][fn] || "none"); };
  const adminCan = (request, fn, level) => rank(adminLevel(request, fn)) >= rank(level || "read");
  return { adminUser, adminLevel, adminCan };
})();`;
const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const S = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => (globalThis.__user && globalThis.__user.email) || 'unknown';\n" + who + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(read("functions/api/orders.js")) +
  "\nreturn { onRequestPost, getBoardOrders, insertOrder, createProduct, touchOrderPresence, cleanUpOrderPresence, ACTION_PERM };")();

const newDb = async ({ upTo } = {}) => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006" && (!upTo || f < upTo)).sort()) d1.execFile(read("migrations/" + f));
  return d1;
};
// A D1 that counts its statements.
const counting = (db) => { const c = { n: 0 }; return { c, db: { prepare(sql) { c.n++; return db.prepare(sql); }, batch: (s) => db.batch(s), _raw: db._raw } }; };

const SAM = { id: 2, name: "Sam", email: "sam@example.com", role: "manager" };
const LEE = { id: 3, name: "Lee", email: "lee@example.com", role: "production" };
const KIM = { id: 4, name: "Kim", email: "kim@example.com", role: "staff" };
const ME = { id: 5, name: "Pat", email: "pat@example.com", role: "admin" };
const NONAME = { id: 6, name: "", email: "robin@example.com", role: "staff" };

(async () => {
  const d1 = await newDb();
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES ('club','club','Example Club','t','t','{"card":true}');`);
  await S.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const add = (id) => S.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Customer " + id, contact: "pat@example.com", placedAt: iso(NOW - 3 * DAY),
    shippingAddress: { name: "Pat", line1: "1 Main St", city: "Town", state: "OH", zip: "44000" } }, [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }]);
  for (const id of ["ORD-1", "ORD-2", "ORD-3", "ORD-4"]) await add(id);
  const env = { DB: d1 };
  const call = async (user, body, e = env) => {
    globalThis.__user = user;
    const x = await S.onRequestPost({ env: e, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: x.status, body: JSON.parse(await x.text()) };
  };
  const rows = (db = d1) => db._raw.exec("SELECT orderId, userId, userName, mode, at FROM order_presence ORDER BY orderId, userId")[0];
  const all = (db = d1) => { const r = rows(db); return r ? r.values.map(v => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))) : []; };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  console.log("=== 1. The migration ===");
  const mig = read("migrations/0126_order_presence.sql"), schema = read("schema.sql");
  const tableOf = (src) => (src.match(/CREATE TABLE IF NOT EXISTS order_presence \([\s\S]*?\n\);/) || [""])[0];
  ok("migrations/0126 makes order_presence, and schema.sql has the very same table", tableOf(mig) && tableOf(mig) === tableOf(schema));
  ok("…and the same index on when it was last sent", /CREATE INDEX IF NOT EXISTS idx_order_presence_at ON order_presence\(at\);/.test(mig) && /CREATE INDEX IF NOT EXISTS idx_order_presence_at ON order_presence\(at\);/.test(schema));
  ok("the migration list ships it", /"0126_order_presence\.sql"/.test(read("functions/_lib/migrationList.js")));
  const sd = await createD1(); sd._raw.exec(tableOf(schema));
  const info = (db) => db._raw.exec("PRAGMA table_info(order_presence)")[0].values.map(v => [v[1], v[2], v[3], v[5]]);
  ok("its columns: orderId, userId, userName, mode, at, all required, keyed by order and person", same(info(d1), [["orderId", "TEXT", 1, 1], ["userId", "INTEGER", 1, 2], ["userName", "TEXT", 1, 0], ["mode", "TEXT", 1, 0], ["at", "TEXT", 1, 0]]) && same(info(sd), info(d1)));
  let threw = false; try { d1._raw.run("INSERT INTO order_presence (orderId, userId, userName, mode, at) VALUES ('ORD-1', 9, 'X', 'typing', 't')"); } catch (e) { threw = true; }
  ok("a mode other than viewing or editing can't be stored", threw);
  threw = false; try { d1._raw.run("INSERT INTO order_presence (orderId, userId, userName, mode, at) VALUES ('ORD-1', 9, 'X', 'viewing', 't'), ('ORD-1', 9, 'X', 'editing', 't')"); } catch (e) { threw = true; }
  ok("one row per order and person", threw && all().length === 0);

  console.log("\n=== 2. touchOrderPresence ===");
  ok("it is an orders read, as the board's cards are (orders.details Read)", same(S.ACTION_PERM.touchOrderPresence, S.ACTION_PERM.getBoardOrders) && same(S.ACTION_PERM.touchOrderPresence, [["orders.details", "read"]]));
  ok("every built-in role that reads orders may send it (Production, Back office, Manager, Admin)", ["production", "staff", "manager", "admin"].every(r => roles.may(r, "touchOrderPresence")));
  let r = await call(SAM, { action: "touchOrderPresence", orderId: "ORD-1", mode: "editing", userId: 99, userName: "Someone Else" });
  ok("Edit items open: ok, and the row is the signed-in person's (the body's id and name are ignored)", r.status === 200 && r.body.status === "ok" && r.body.ok === true &&
    same(all(), [{ orderId: "ORD-1", userId: 2, userName: "Sam", mode: "editing", at: iso(NOW) }]));
  r = await call(LEE, { action: "touchOrderPresence", orderId: "ORD-1", mode: "viewing" });
  ok("Production may send it too: a second person on the same order is a second row", r.status === 200 && all().length === 2 && all()[1].userName === "Lee" && all()[1].mode === "viewing");
  r = await call(null, { action: "touchOrderPresence", orderId: "ORD-2", mode: "viewing" });
  ok("signed out: refused, nothing stored", r.status === 403 && !all().some(x => x.orderId === "ORD-2"));
  for (const [body, msg] of [[{ orderId: "ORD-1", mode: "typing" }, "Mode must be"], [{ orderId: "ORD-1" }, "Mode must be"], [{ orderId: "../x", mode: "viewing" }, "Invalid order ID"],
    [{ orderId: 7, mode: "viewing" }, "Invalid order ID"], [{ mode: "viewing" }, "Invalid order ID"]]) {
    r = await call(KIM, Object.assign({ action: "touchOrderPresence" }, body));
    ok(`refused (400 "${msg}…"): ${JSON.stringify(body)}`, r.status === 400 && String(r.body.message).startsWith(msg));
  }
  ok("…and none of those stored anything", all().length === 2);
  r = await call(KIM, { action: "touchOrderPresence", orderId: "NOPE-1", mode: "viewing" });
  ok("an order that isn't there: ok, and no row", r.status === 200 && r.body.ok === true && !all().some(x => x.orderId === "NOPE-1"));
  r = await call(NONAME, { action: "touchOrderPresence", orderId: "ORD-3", mode: "viewing" });
  ok("a person with no name set is shown by the first part of their email", all().find(x => x.orderId === "ORD-3").userName === "robin");
  await call(NONAME, { action: "touchOrderPresence", orderId: "ORD-3", mode: "none" });
  ok("'none' (the window closed): the row goes", !all().some(x => x.orderId === "ORD-3"));
  r = await call(NONAME, { action: "touchOrderPresence", orderId: "ORD-3", mode: "none" });
  ok("…and 'none' again is still ok", r.status === 200 && r.body.ok === true);

  // Cheap: one statement, and the same thing said again within 20 seconds writes nothing.
  const t0 = all().find(x => x.userId === 2).at;
  later(15 * SEC);
  const cnt = counting(d1);
  r = await call(SAM, { action: "touchOrderPresence", orderId: "ORD-1", mode: "editing" }, { DB: cnt.db });
  ok("the action is one database statement", r.status === 200 && cnt.c.n === 1);
  ok("15 seconds on, the same again: the row isn't written again", all().find(x => x.userId === 2).at === t0);
  await call(SAM, { action: "touchOrderPresence", orderId: "ORD-1", mode: "viewing" });
  ok("…but a different mode is written at once", all().find(x => x.userId === 2).mode === "viewing" && all().find(x => x.userId === 2).at === iso(NOW));
  later(60 * SEC);
  await call(SAM, { action: "touchOrderPresence", orderId: "ORD-1", mode: "viewing" });
  ok("a minute on (the window's repeat): its time moves on", all().find(x => x.userId === 2).at === iso(NOW));
  await call(SAM, { action: "touchOrderPresence", orderId: "ORD-1", mode: "editing" });

  console.log("\n=== 3. getBoardOrders: who else has it open ===");
  d1._raw.exec("DELETE FROM order_presence");
  const put = (orderId, u, mode, ago) => d1._raw.run("INSERT INTO order_presence (orderId, userId, userName, mode, at) VALUES (?, ?, ?, ?, ?)", [orderId, u.id, u.name, mode, iso(NOW - ago)]);
  put("ORD-1", LEE, "viewing", 10 * SEC);
  put("ORD-1", SAM, "editing", 90 * SEC);
  put("ORD-1", KIM, "viewing", 5 * SEC);
  put("ORD-1", ME, "editing", 1 * SEC);
  put("ORD-2", LEE, "viewing", 2 * MIN + SEC);
  put("ORD-3", ME, "viewing", SEC);
  put("ORD-4", KIM, "editing", 119 * SEC);
  r = await call(ME, { action: "getBoardOrders" });
  const by = Object.fromEntries(r.body.orders.map(o => [o.orderId, o]));
  ok("each card has openBy", r.status === 200 && r.body.orders.length === 4 && r.body.orders.every(o => Array.isArray(o.openBy)));
  ok("the others with the order open: the ones editing first, then the latest; never the caller", same(by["ORD-1"].openBy, [{ name: "Sam", mode: "editing" }, { name: "Kim", mode: "viewing" }, { name: "Lee", mode: "viewing" }]));
  ok("only names and modes go out (no ids, emails or times)", by["ORD-1"].openBy.every(p => same(Object.keys(p), ["name", "mode"])));
  ok("seen more than 2 minutes ago: not shown", same(by["ORD-2"].openBy, []));
  ok("just inside 2 minutes: shown", same(by["ORD-4"].openBy, [{ name: "Kim", mode: "editing" }]));
  ok("the caller's own window: not shown on their board", same(by["ORD-3"].openBy, []));
  r = await call(SAM, { action: "getBoardOrders", ids: ["ORD-1", "ORD-3"] });
  ok("read by id (before a move): the same, from the other person's side", same(r.body.orders.find(o => o.orderId === "ORD-1").openBy, [{ name: "Pat", mode: "editing" }, { name: "Kim", mode: "viewing" }, { name: "Lee", mode: "viewing" }])
    && same(r.body.orders.find(o => o.orderId === "ORD-3").openBy, [{ name: "Pat", mode: "viewing" }]));
  r = await call(LEE, { action: "getBoardOrders" });
  ok("Production's board shows it too", same(r.body.orders.find(o => o.orderId === "ORD-1").openBy.map(p => p.name), ["Pat", "Sam", "Kim"]));
  const plain = await S.getBoardOrders(d1, {});
  ok("db.js not asked for it: no openBy on the cards (and no extra query)", plain.orders.every(o => !("openBy" in o)));
  const c1 = counting(d1), c2 = counting(d1);
  await S.getBoardOrders(c1.db, {}); await S.getBoardOrders(c2.db, { presence: { userId: 5 } });
  ok("asked for it: one query more, however many orders", c2.c.n === c1.c.n + 1);
  later(2 * MIN);
  r = await call(ME, { action: "getBoardOrders" });
  ok("two minutes later with no repeat: no one shows", r.body.orders.every(o => o.openBy.length === 0));

  console.log("\n=== 4. A database without the table ===");
  const old = await newDb({ upTo: "0126" });
  old._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES ('club','club','Example Club','t','t','{"card":true}');`);
  await S.createProduct(old, "club", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  await S.insertOrder(old, { orderId: "OLD-1", orgId: "club", customerName: "Customer", contact: "pat@example.com", placedAt: iso(NOW - DAY) }, [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 1, unitPrice: 20 }]);
  r = await call(SAM, { action: "touchOrderPresence", orderId: "OLD-1", mode: "editing" }, { DB: old });
  ok("touchOrderPresence answers ok and stores nothing", r.status === 200 && r.body.ok === true);
  r = await call(ME, { action: "getBoardOrders" }, { DB: old });
  ok("the board still loads, with no one on the cards", r.status === 200 && r.body.orders.length === 1 && same(r.body.orders[0].openBy, []));
  ok("the clean-up deletes nothing there", (await S.cleanUpOrderPresence(old)).deleted === 0);

  console.log("\n=== 5. Rows a day old go with the hourly scheduled job ===");
  d1._raw.exec("DELETE FROM order_presence");
  put("ORD-1", SAM, "editing", DAY + MIN);
  put("ORD-2", LEE, "viewing", DAY - MIN);
  put("ORD-3", KIM, "viewing", MIN);
  let got = await S.cleanUpOrderPresence(d1);
  ok("cleanUpOrderPresence: only the row older than a day goes", got.deleted === 1 && same(all().map(x => x.orderId), ["ORD-2", "ORD-3"]));
  // The real Worker's scheduled entry, on a tick that is no job's hour: the clean-up still runs.
  const w = await import("./src/worker.js");
  later(2 * MIN);
  const before = all().length;
  const res = await w.handleScheduled({ scheduledTime: NOW }, { DB: d1 });
  ok("the Worker's hourly tick runs it, every tick (here one that is no other job's hour)", res && res.ran === false && before === 2 && same(all().map(x => x.orderId), ["ORD-3"]));
  ok("the Worker's code calls it on each tick", /if \(env\.DB\) try \{ await cleanUpOrderPresence\(env\.DB\); \}/.test(read("src/worker.js")));

  finished = true;
})().catch((e) => { console.log("test496 crashed:", false); process.stdout.write(String(e && e.stack) + "\n"); process.exit(1); });
