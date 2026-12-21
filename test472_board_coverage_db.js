process.env.TZ = "America/Chicago";
const fs = require("fs");
const path = require("path");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const { ordersSource } = require("./testlib/orders-source");

// The Orders board's server parts the other board tests leave out (phase 12): the fall backs and refusals of db.js's
// board code (a card read with values missing, a line read that fails, a board_views read with odd rows, a database
// before 0124, writes that fail part way, saved board prefs merged over odd stored ones), board.js's view checks with
// names and steps missing, and orders.js's board actions when the shop rules, the shops or the roles can't be read,
// when nobody is signed in by role (the owner's key), and Undo past an audit row with no detail.
// The real orders.js, db.js, board.js and boardViews.js on sql.js. Invented shops, orders and people only.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { process.stdout.write(String(e && e.stack) + "\n"); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
// The product's own log lines are kept out of the specification.
const quiet = [];
console.error = (...a) => quiet.push(a.join(" "));
const log0 = console.log;
console.log = (...a) => { if (/^No email provider/.test(String(a[0]))) quiet.push(a.join(" ")); else log0(...a); };

// A fixed clock: noon on November 28, 2026 in Chicago.
const RealDate = Date;
const NOW = RealDate.parse("2026-11-28T18:00:00.000Z");
global.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } };
const ago = (ms) => new RealDate(NOW - ms).toISOString();
const MIN = 60000, DAY = 864e5;
const TODAY = "2026-11-28";

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const rest = strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" + strip(ordersSource());
const head = strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const adminActor = () => globalThis.__actor || 'pat@example.com';\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n";
// Who is signed in (globalThis.__who): a built-in role's key; "nokey" (globalThis.__noKeyRole, a role whose key is
// empty); "noinfo" (a user without a role); "nouser" (the owner's key: nobody by role, every level Full).
const who = "const keyLogin_ = () => globalThis.__who === 'nouser' || globalThis.__who === 'noinfo';\n" +
  "const adminUser = () => { const w = globalThis.__who; if (w === 'nouser') return null; if (w === 'noinfo') return { id: 1, email: 'pat@example.com', name: 'Pat' };\n" +
  "  const r = w === 'nokey' ? globalThis.__noKeyRole : DEFAULT_ROLES[w]; return r ? { id: 1, email: 'pat@example.com', name: r.name, role: r.key, roleInfo: r } : null; };\n" +
  "const adminLevel = (req, fn) => { if (keyLogin_()) return 'full'; const u = adminUser(); return u ? effectiveLevel(u.roleInfo, fn) : 'none'; };\n" +
  "const adminCan = (req, fn, level) => { const r = (l) => l === 'full' ? 3 : l === 'edit' ? 2 : l === 'read' ? 1 : 0; return r(adminLevel(req, fn)) >= r(level || 'read'); };\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { if (keyLogin_()) return null; const u = adminUser(); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n";
const S = new Function(head + who + boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + rest +
  "\nreturn { onRequestPost, getBoardOrders, listBoardViews, getBoardView, saveBoardView, deleteBoardView, setBoardViewRoles, resetBoardView, getRecentStageChanges," +
  " saveUserPrefs, boardFingerprint_, boardStepAt_, cleanBoardView, boardClosedWindow, BOARD_CLOSED_DAYS, BOARD_DEFAULT_VIEWS, DEFAULT_ROLES, insertOrder, createProduct, resolveTimeZone };")();
// The same files with no adminUser at all (a build whose sign-in has no user function): every check is the key's.
const S2 = new Function(head + "const requireAdmin = async () => null; const adminLevel = () => 'full'; const adminCan = () => true;\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + rest + "\nreturn { onRequestPost };")();

// A D1 that answers (`answer(sql)`: a result) or fails (`fail(sql)`: an error message) the statements a check picks; the
// rest go to the real database. A batch with a failing statement fails whole, before anything is written.
function rig(db, { answer = () => undefined, fail = () => null } = {}) {
  const fake = (sql) => {
    const msg = fail(sql), res = msg ? undefined : answer(sql);
    if (!msg && res === undefined) return null;
    const go = async () => { if (msg) throw new Error(msg); return res; };
    const s = { _sql: sql, _params: [], _rigged: true, bind: () => s, all: go, first: go, run: go };
    return s;
  };
  return {
    _raw: db._raw,
    prepare(sql) { return fake(sql) || db.prepare(sql); },
    async batch(stmts) { for (const s of stmts) if (s._rigged) await s.run(); return db.batch(stmts); },
  };
}
const rows = (d1, sql, p = []) => { const s = d1._raw.prepare(sql); s.bind(p); const out = []; while (s.step()) out.push(s.getAsObject()); s.free(); return out; };
const one = (d1, sql, p) => rows(d1, sql, p)[0];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re.test(String(e && e.message)); } };
const NOT_READY = /Board views can't be saved yet: the database needs its latest update \(migrations\/0124\)/;

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('locale', ?)", [JSON.stringify({ timeZone: "America/Chicago", country: "US" })]);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", [JSON.stringify({ card: true, onDelivery: true, net30: true })]);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('terms', ?)", [JSON.stringify({ defaultDays: 45 })]);
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES
    ('club','club','Example Club','t','t','{"card":true}'), ('school','school','Example School District','t','t','{"card":true}');`);
  d1._raw.run("INSERT INTO roles (key, name, rank, builtIn, locked, permissions, createdAt, updatedAt) VALUES ('viewer', 'Example Viewer', 20, 0, 0, ?, 't', 't')",
    [JSON.stringify({ menus: {}, items: {}, fns: { "orders.details": "read" }, costsApart: true })]);
  for (const org of ["club", "school"]) await S.createProduct(d1, org, { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const addr = { name: "Pat", line1: "1 Main St", city: "Town", state: "OH", zip: "44000" };
  const cap = (extra = {}) => Object.assign({ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }, extra);
  const add = (id, org, items) => S.insertOrder(d1, { orderId: id, orgId: org, customerName: "Example Club", contact: "pat@example.com", placedAt: ago(5 * DAY), shippingAddress: addr }, items || [cap()]);
  await add("CLUB1", "club");
  await add("SCH1", "school");
  await add("PACK1", "club");
  d1._raw.run("UPDATE orders SET paid = 1, paidAt = ?1, digitizingCompleteAt = ?1, designApprovedAt = ?1, blankOrderedAt = ?1, blankReceivedAt = ?1, manufacturedAt = ?1, qaPackedAt = ?2 WHERE orderId = 'PACK1'", [ago(3 * DAY), ago(2 * MIN)]);
  d1._raw.run("UPDATE order_items SET blankOrderedAt = ?1, blankReceivedAt = ?1 WHERE orderId = 'PACK1'", [ago(3 * DAY)]);
  await add("BLK1", "club");
  d1._raw.run("UPDATE orders SET blankOrderedAt = ? WHERE orderId = 'BLK1'", [ago(2 * MIN)]);
  d1._raw.run("UPDATE order_items SET blankOrderedAt = ?1, blankReceivedAt = ?1 WHERE orderId = 'BLK1'", [ago(MIN)]);
  await add("BLK2", "club", [cap(), cap({ size: "XL" })]);
  d1._raw.run("UPDATE orders SET blankOrderedAt = ? WHERE orderId = 'BLK2'", [ago(2 * MIN)]);
  const blk2Lines = rows(d1, "SELECT id FROM order_items WHERE orderId = 'BLK2' ORDER BY id").map(r => r.id);
  d1._raw.run("UPDATE order_items SET cancelDate = ?1, blankReceivedAt = ?1 WHERE id = ?2", [ago(MIN), blk2Lines[0]]);
  const auditRow = (orderId, at, actor, detail) => d1._raw.run("INSERT INTO audit_log (createdAt, orgId, orderId, action, detail, actor) VALUES (?, 'club', ?, 'order.fulfillment_stage', ?, ?)",
    [at, orderId, detail == null ? null : JSON.stringify(detail), actor]);
  auditRow("PACK1", ago(2 * MIN), "pat@example.com", { stage: "qaPacked" });
  auditRow("PACK1", ago(MIN), null, null);   // a step change written with no detail and nobody named
  auditRow("BLK2", ago(2 * MIN), "pat@example.com", { stage: "blankOrdered" });
  await S.resolveTimeZone({ DB: d1 });

  const waits = [];
  const callOn = (api, db) => async (body) => {
    const x = await api.onRequestPost({ env: { DB: db }, waitUntil: (p) => { waits.push(p); return p; },
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits.splice(0));
    return { status: x.status, body: JSON.parse(await x.text()) };
  };
  const call = callOn(S, d1);
  const as = (w) => { globalThis.__who = w; };

  console.log("=== board.js: a view's name and a column's name missing, facts given one part at a time, closed windows of odd views ===");
  const col = (extra) => Object.assign({ key: "sew", label: "To sew", steps: ["readyToRun"] }, extra);
  ok("a view with no name at all (null or left out) is refused: Give the view a name", S.cleanBoardView(null, { columns: [col()] }).error === "Give the view a name." &&
    S.cleanBoardView(undefined, { columns: [col()] }).error === "Give the view a name.");
  ok("a column with no name at all is refused by its number", S.cleanBoardView("Example", { columns: [col({ label: null })] }).error === "Column 1 needs a name." &&
    S.cleanBoardView("Example", { columns: [col(), col({ key: "two", label: undefined })] }).error === "Column 2 needs a name.");
  const onlyAll = S.cleanBoardView("Example", { columns: [col({ where: { all: ["rush"] } })] });
  const onlyNone = S.cleanBoardView("Example", { columns: [col({ where: { none: ["late"] } })] });
  ok("facts given only as 'all' keep an empty 'none', and only as 'none' an empty 'all'", !onlyAll.error && same(onlyAll.definition.columns[0].where, { all: ["rush"], none: [] }) &&
    !onlyNone.error && same(onlyNone.definition.columns[0].where, { all: [], none: ["late"] }));
  ok("a view with no definition, or columns that aren't a list, loads no closed orders", same(S.boardClosedWindow(null), { completed: 0, cancelled: 0 }) &&
    same(S.boardClosedWindow({ columns: "completed" }), { completed: 0, cancelled: 0 }) && same(S.boardClosedWindow(undefined, { showCancelled: true }), { completed: 0, cancelled: S.BOARD_CLOSED_DAYS }));
  ok("a column without steps names no closed step; one with Completed for 30 days loads 30 days of them", same(S.boardClosedWindow({ columns: [{ key: "a" }] }), { completed: 0, cancelled: 0 }) &&
    same(S.boardClosedWindow({ columns: [{ key: "a" }, { key: "b", steps: ["completed"], closedDays: 30 }] }, { showCancelled: true }), { completed: 30, cancelled: 30 }) &&
    same(S.boardClosedWindow({ columns: [{ key: "c", steps: ["voided"] }] }, { showCancelled: true }), { completed: 0, cancelled: S.BOARD_CLOSED_DAYS }));

  console.log("\n=== db.js: a card's fingerprint and its days-in-step date with values missing ===");
  const base = { step: "readyToRun", blankOrderedAt: "2026-11-20T10:00:00.000Z", paid: true, activeLines: 1, blankWaiting: 0 };
  const fp = S.boardFingerprint_;
  ok("a card read without its own-garments count fingerprints like one with none waiting, and differently from one with two waiting",
    fp(base) === fp(Object.assign({}, base, { ownGarments: { lines: 1, waiting: 0 } })) && fp(base) !== fp(Object.assign({}, base, { ownGarments: { lines: 1, waiting: 2 } })));
  ok("a date that is missing (null) fingerprints like an empty one, and differently from one that is set", fp(Object.assign({}, base, { shippedAt: null })) === fp(Object.assign({}, base, { shippedAt: "" })) &&
    fp(Object.assign({}, base, { shippedAt: null })) !== fp(Object.assign({}, base, { shippedAt: "2026-11-27T10:00:00.000Z" })));
  ok("an order with no dates at all has no days-in-step date", S.boardStepAt_({}) === "" && S.boardStepAt_({ step: "proofOut", proofSentAt: "" }) === "");
  ok("the days-in-step date is the latest step date, wherever it is listed", S.boardStepAt_({ placedAt: "2026-11-20T10:00:00.000Z", paidAt: "2026-11-19T10:00:00.000Z" }) === "2026-11-20T10:00:00.000Z" &&
    S.boardStepAt_({ placedAt: "2026-11-20T10:00:00.000Z", paidAt: "2026-11-21T10:00:00.000Z", blankOrderedAt: "2026-11-18T10:00:00.000Z" }) === "2026-11-21T10:00:00.000Z");

  console.log("\n=== db.js getBoardOrders: reads that come back empty, a line read that fails, a card with values missing ===");
  const ORDERS_READ = /FROM orders o WHERE/, LINES_READ = /FROM order_items i LEFT JOIN products p/;
  let got = await S.getBoardOrders(d1, { ids: ["CLUB1"], today: TODAY });
  ok("CLUB1 reads as one card of 3 caps (the real database)", got.orders.length === 1 && got.orders[0].pieces === 3);
  got = await S.getBoardOrders(rig(d1, { answer: (sql) => ORDERS_READ.test(sql) ? {} : undefined }), { ids: ["CLUB1"], today: TODAY });
  ok("an orders read that comes back with no result list is no cards (not an error)", !got.error && same(got.orders, []) && got.more === false);
  got = await S.getBoardOrders(rig(d1, { fail: (sql) => LINES_READ.test(sql) ? "D1_ERROR: no such column: digital" : null }), { ids: ["CLUB1"], today: TODAY });
  ok("a lines read on a database without a line column still gives the card, with no pieces and no decorations", got.orders.length === 1 && got.orders[0].orderId === "CLUB1" &&
    got.orders[0].pieces === 0 && same(got.orders[0].decorations, []));
  ok("any other failure of the lines read is not hidden", await rejects(S.getBoardOrders(rig(d1, { fail: (sql) => LINES_READ.test(sql) ? "D1_ERROR: database is locked" : null }),
    { ids: ["CLUB1"], today: TODAY }), /database is locked/));
  got = await S.getBoardOrders(rig(d1, { answer: (sql) => LINES_READ.test(sql) ? {} : undefined }), { ids: ["CLUB1"], today: TODAY });
  ok("a lines read with no result list is no pieces", got.orders.length === 1 && got.orders[0].pieces === 0);
  got = await S.getBoardOrders(rig(d1, { answer: (sql) => LINES_READ.test(sql) ? { results: [{ orderId: "CLUB1", qty: null, configJson: null, digital: 0 }, { orderId: "CLUB1", qty: "4", configJson: null, digital: 0 }] } : undefined }),
    { ids: ["CLUB1"], today: TODAY });
  ok("a line with no quantity counts as no pieces beside one of 4", got.orders.length === 1 && got.orders[0].pieces === 4);
  got = await S.getBoardOrders(rig(d1, { answer: (sql) => ORDERS_READ.test(sql) ? { results: [{ orderId: "GHOST1", orgId: "club", customerName: null, placedAt: null, dueDate: null }] } : undefined }),
    { ids: ["GHOST1"], today: TODAY });
  const ghost = got.orders[0] || {};
  ok("a card whose customer, order date and due date are missing reads them as empty, with no days-in-step date", got.orders.length === 1 && ghost.customerName === "" &&
    ghost.placedAt === "" && ghost.dueDate === "" && ghost.stepAt === "" && ghost.facts && ghost.facts.noDueDate === true);

  console.log("\n=== db.js board views: odd rows, a database before 0124, writes that fail part way ===");
  const VIEWS_READ = /FROM board_views ORDER BY/, LINKS_READ = /FROM board_view_roles ORDER BY/;
  let lv = await S.listBoardViews(rig(d1, { answer: (sql) => VIEWS_READ.test(sql) || LINKS_READ.test(sql) ? {} : undefined }), { defaults: S.BOARD_DEFAULT_VIEWS, role: "production" });
  ok("board_views reads that come back with no result lists are no views, the tables there (ready)", lv.ready === true && same(lv.views, []) && lv.defaultViewId === null);
  lv = await S.listBoardViews(rig(d1, { answer: (sql) => LINKS_READ.test(sql) ? {} : undefined }), { defaults: S.BOARD_DEFAULT_VIEWS, role: "production", all: true });
  ok("a role read with no result list leaves every view with no roles (so not even Production's own: it opens on the first), the views themselves still read", lv.ready === true && lv.views.length === 6 && lv.views.every(v => same(v.roles, []) && v.isDefault === false) &&
    lv.defaultViewId === one(d1, "SELECT id FROM board_views WHERE key = 'all-steps'").id);
  lv = await S.listBoardViews(rig(d1, { answer: (sql) => VIEWS_READ.test(sql) ? { results: [{ id: 7, key: null, name: "Example", definition: "null", builtIn: 0, sortOrder: null, updatedAt: null, updatedBy: null }] }
    : LINKS_READ.test(sql) ? { results: [{ viewId: 7, role: "viewer", isDefault: 1 }] } : undefined }), { defaults: S.BOARD_DEFAULT_VIEWS, role: "viewer" });
  const odd = lv.views[0] || {};
  ok("a view row with a null definition, sort, update time and author reads as {}, 0, empty and empty", lv.views.length === 1 && same(odd.definition, {}) && odd.sortOrder === 0 &&
    odd.updatedAt === "" && odd.updatedBy === "" && odd.key === null && odd.isDefault === true && lv.defaultViewId === 7);

  const pre = await createD1();
  pre._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006" && f < "0124").sort()) pre.execFile(read("migrations/" + f));
  lv = await S.listBoardViews(pre, { defaults: null, role: "production" });
  ok("before 0124 with no built-ins passed: not ready, no views, no default", lv.ready === false && same(lv.views, []) && lv.defaultViewId === null);
  lv = await S.listBoardViews(pre, { defaults: [{ key: "odd-one", name: "Example odd" }], role: "production", all: true });
  const bare = lv.views[0] || {};
  ok("before 0124 a built-in given with no sort, definition or roles reads as sort 0, {} and no roles, opened by its key", lv.ready === false && lv.views.length === 1 &&
    bare.id === null && bare.key === "odd-one" && bare.builtIn === true && bare.sortOrder === 0 && same(bare.definition, {}) && same(bare.roles, []) && bare.isDefault === false && lv.defaultViewId === "odd-one");
  const def1 = { columns: [{ key: "a", label: "A", steps: ["readyToRun"] }] };
  let r = await S.saveBoardView(pre, { name: "Example", definition: def1 });
  ok("before 0124 a new view isn't saved: the database needs its update (409)", r.status === 409 && NOT_READY.test(r.error) && !r.view);
  ok("a failure of the new view's write that isn't a missing table is not hidden", await rejects(S.saveBoardView(rig(d1, { fail: (sql) => /^INSERT INTO board_views/.test(sql) ? "D1_ERROR: disk I/O error" : null }),
    { name: "Example", definition: def1 }), /disk I\/O error/));
  const saved = await S.saveBoardView(rig(d1, { answer: (sql) => /SELECT count\(\*\) AS n, COALESCE/.test(sql) ? null : undefined }), { name: "Example first", definition: def1 });
  ok("a new view whose count read finds nothing goes first in the list (sort 10), with nobody named as its author", saved.view && saved.view.sortOrder === 10 && saved.view.updatedBy === "" && saved.before === null);
  const mine = saved.view.id;

  const prodId = one(d1, "SELECT id FROM board_views WHERE key = 'production'").id;
  const TABLE_GONE = "D1_ERROR: no such table: board_view_roles";
  const failRoles = (msg) => rig(d1, { fail: (sql) => /^(DELETE FROM|INSERT INTO|UPDATE) board_view/.test(sql) ? msg : null });
  r = await S.deleteBoardView(failRoles(TABLE_GONE), mine);
  ok("deleting a view while board_view_roles is missing says the database needs its update (409), and the view stays", r.status === 409 && NOT_READY.test(r.error) &&
    one(d1, "SELECT count(*) AS n FROM board_views WHERE id = ?", [mine]).n === 1);
  ok("any other failure deleting it is not hidden", await rejects(S.deleteBoardView(failRoles("D1_ERROR: disk I/O error"), mine), /disk I\/O error/));
  r = await S.setBoardViewRoles(failRoles(TABLE_GONE), mine, [{ roleKey: "viewer", isDefault: false }]);
  ok("giving a view to roles while board_view_roles is missing: 409, needs the update, nothing written", r.status === 409 && NOT_READY.test(r.error) &&
    one(d1, "SELECT count(*) AS n FROM board_view_roles WHERE viewId = ?", [mine]).n === 0);
  ok("any other failure giving it to roles is not hidden", await rejects(S.setBoardViewRoles(failRoles("D1_ERROR: disk I/O error"), mine, []), /disk I\/O error/));
  r = await S.resetBoardView(failRoles("D1_ERROR: no such table: board_views"), prodId, { defaults: S.BOARD_DEFAULT_VIEWS });
  ok("putting a built-in back while its table is missing: 409, needs the update", r.status === 409 && NOT_READY.test(r.error));
  ok("any other failure putting it back is not hidden", await rejects(S.resetBoardView(failRoles("D1_ERROR: disk I/O error"), prodId, { defaults: S.BOARD_DEFAULT_VIEWS }), /disk I\/O error/));
  r = await S.resetBoardView(d1, mine, { defaults: S.BOARD_DEFAULT_VIEWS });
  ok("a view someone made can't be put back as it shipped (409)", r.status === 409 && r.error === "Only a built-in view can be reset.");
  r = await S.resetBoardView(d1, prodId, { defaults: null });
  ok("with no built-ins to put back from, a built-in can't be reset either", r.status === 409 && r.error === "Only a built-in view can be reset.");
  d1._raw.run("UPDATE board_views SET name = 'Our floor', updatedBy = 'pat@example.com' WHERE id = ?", [prodId]);
  r = await S.resetBoardView(d1, prodId, { defaults: S.BOARD_DEFAULT_VIEWS });
  ok("a reset with nobody named puts the name back and leaves no author", r.ok === true && r.view.name === "Production" && r.view.updatedBy === "" && r.before.name === "Our floor");

  console.log("\n=== db.js getRecentStageChanges: nothing asked, empty reads, rows with nobody named ===");
  ok("with no order and no time it finds nothing", same(await S.getRecentStageChanges(d1), []));
  ok("a read with no result list is no changes", same(await S.getRecentStageChanges(rig(d1, { answer: (sql) => /FROM audit_log WHERE orderId/.test(sql) ? {} : undefined }), "PACK1", ago(15 * MIN)), []));
  const recent = await S.getRecentStageChanges(d1, "PACK1", ago(15 * MIN));
  ok("PACK1's two recent step changes, newest first: the one with nobody named reads actor empty and no detail", recent.length === 2 && recent[0].actor === "" && recent[0].detail === null &&
    recent[1].actor === "pat@example.com" && same(recent[1].detail, { stage: "qaPacked" }));

  console.log("\n=== db.js saveUserPrefs: the board part merged over odd stored prefs ===");
  d1._raw.run("INSERT INTO users (id, email, name, role, createdAt, updatedAt, prefs) VALUES (40, 'pat@example.com', 'Pat', 'production', 't', 't', ?)", [JSON.stringify({ board: [1, 2] })]);
  const prefs = () => JSON.parse(one(d1, "SELECT prefs FROM users WHERE id = 40").prefs);
  let sp = await S.saveUserPrefs(d1, 40, { board: { viewId: "production", collapsed: { production: ["ready"] } } });
  ok("stored board prefs that are a list are replaced by the new ones", same(sp.prefs.board, { viewId: "production", collapsed: { production: ["ready"] } }) && same(prefs().board, sp.prefs.board));
  d1._raw.run("UPDATE users SET prefs = ? WHERE id = 40", [JSON.stringify({ board: { mode: "list", viewId: 5, collapsed: "ready", lanesCollapsed: { production: ["s:club"] } } })]);
  sp = await S.saveUserPrefs(d1, 40, { board: { collapsed: { production: ["ready", "__other"] } } });
  ok("folded columns stored in an odd form are replaced; the mode, the view and the folded lanes stay", same(sp.prefs.board, { mode: "list", viewId: 5, collapsed: { production: ["ready", "__other"] }, lanesCollapsed: { production: ["s:club"] } }));
  sp = await S.saveUserPrefs(d1, 40, { board: { viewId: null, collapsed: { production: [] }, lanesCollapsed: { "coming-up": ["c:Example Club"] } } });
  ok("a view's empty list drops it, a cleared view is left out, and another view's lanes join the stored ones", same(sp.prefs.board, { mode: "list", collapsed: {}, lanesCollapsed: { production: ["s:club"], "coming-up": ["c:Example Club"] } }) &&
    !("viewId" in prefs().board));
  const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => ["v" + (i + 1), ["a"]]));
  d1._raw.run("UPDATE users SET prefs = ? WHERE id = 40", [JSON.stringify({ board: { collapsed: twenty } })]);
  sp = await S.saveUserPrefs(d1, 40, { board: { collapsed: { v1: ["b"], v21: ["c"] } } });
  const keys = Object.keys(sp.prefs.board.collapsed);
  ok("at most 20 views are kept: the ones just saved go last and the oldest goes", keys.length === 20 && keys[0] === "v3" && keys[18] === "v1" && keys[19] === "v21" && same(sp.prefs.board.collapsed.v1, ["b"]));

  console.log("\n=== orders.js getOrdersByIds: the shop rules can't be read ===");
  as("admin");
  let x = await call({ action: "getOrdersByIds", org: "club", orderIds: ["CLUB1"] });
  ok("CLUB1's shop allows pay on delivery and Net 30 with 45-day terms (the real database)", x.status === 200 && x.body.payOnDelivery.allowed === true && same(x.body.net30, { allowed: true, defaultDays: 45 }));
  x = await callOn(S, rig(d1, { fail: (sql) => /^SELECT \* FROM orgs WHERE orgId ?= ?\?/.test(sql) ? "D1_ERROR: database is locked" : null }))({ action: "getOrdersByIds", org: "club", orderIds: ["CLUB1"] });
  ok("when the shop can't be read the orders still come, with pay on delivery and Net 30 not offered (30 days as the fall back)", x.status === 200 && x.body.orders.length === 1 &&
    same(x.body.payOnDelivery, { allowed: false, localSaleOnly: false }) && same(x.body.net30, { allowed: false, defaultDays: 30 }));

  console.log("\n=== orders.js getBoardOrders: shops without a name or not read, payments setting empty ===");
  const clubRow = Object.assign(one(d1, "SELECT * FROM orgs WHERE orgId = 'club'"), { name: "" });
  x = await callOn(S, rig(d1, { answer: (sql) => sql === "SELECT * FROM orgs ORDER BY orgId" ? { results: [clubRow] } : undefined }))({ action: "getBoardOrders", ids: ["CLUB1", "SCH1"] });
  const byId = Object.fromEntries((x.body.orders || []).map(o => [o.orderId, o]));
  ok("a shop with no name shows its id on its cards, and so does a card whose shop isn't in the list", x.status === 200 && byId.CLUB1 && byId.CLUB1.orgName === "club" && byId.SCH1 && byId.SCH1.orgName === "school");
  ok("the rules come only for the shops read", x.body.rules && x.body.rules.club && !x.body.rules.school && x.body.rules.club.net30.defaultDays === 45);
  d1._raw.run("UPDATE global_settings SET value = 'null' WHERE key = 'enabledPayments'");
  x = await call({ action: "getBoardOrders", ids: ["CLUB1"] });
  ok("a payments setting saved as null offers neither pay on delivery nor Net 30, and the board still loads", x.status === 200 && x.body.orders.length === 1 &&
    x.body.rules.club.payOnDelivery.allowed === false && same(x.body.rules.club.net30, { allowed: false, defaultDays: 45 }));
  d1._raw.run("UPDATE global_settings SET value = ? WHERE key = 'enabledPayments'", [JSON.stringify({ card: true, onDelivery: true, net30: true })]);

  console.log("\n=== orders.js board views: the owner's key, a user without a role, a role with no key, roles that can't be read ===");
  const ROLES_READ = /FROM roles r ORDER BY/;
  const rolesGone = rig(d1, { fail: (sql) => ROLES_READ.test(sql) ? "D1_ERROR: database is locked" : null });
  const builtInKeys = Object.values(S.DEFAULT_ROLES).sort((a, b) => b.rank - a.rank).map(r => r.key);
  as("nouser");
  x = await call({ action: "listBoardViews" });
  const allIds = rows(d1, "SELECT id FROM board_views ORDER BY sortOrder, name COLLATE NOCASE, id").map(v => v.id);
  ok("the owner's key sees every view with its roles, opens on the first, and can give them to every role (the owner's own too)", x.status === 200 && same(x.body.views.map(v => v.id), allIds) &&
    x.body.views.every(v => Array.isArray(v.roles) && v.isDefault === false) && x.body.defaultViewId === allIds[0] && x.body.roles.some(r => r.key === "viewer") && x.body.roles[0].key === "admin");
  x = await callOn(S, rolesGone)({ action: "listBoardViews" });
  ok("when the roles can't be read the built-in roles are still offered, highest first", x.status === 200 && same(x.body.roles.map(r => r.key), builtInKeys) && x.body.views.length === allIds.length);
  as("noinfo");
  x = await call({ action: "listBoardViews" });
  ok("a user without a role (signed in by key) is treated like the key: every view and every role", x.status === 200 && x.body.views.length === allIds.length && Array.isArray(x.body.roles));
  x = await callOn(S2, d1)({ action: "listBoardViews" });
  ok("with no sign-in user function at all, the key's view: every view and every role", x.status === 200 && x.body.views.length === allIds.length && x.body.defaultViewId === allIds[0] && Array.isArray(x.body.roles));
  globalThis.__noKeyRole = { key: "", name: "Example Helper", rank: 5, builtIn: false, locked: false, permissions: { menus: {}, items: {}, fns: { "orders.details": "read", "orders.boardViews": "edit" }, costsApart: true } };
  as("nokey");
  x = await call({ action: "listBoardViews" });
  const allSteps = one(d1, "SELECT id FROM board_views WHERE key = 'all-steps'").id;
  ok("a role with an empty key gets All steps only, without the roles", x.status === 200 && same(x.body.views.map(v => v.key), ["all-steps"]) && x.body.defaultViewId === allSteps && !("roles" in x.body) && !("roles" in x.body.views[0]));
  x = await call({ action: "saveBoardView", name: "Example helper view", definition: def1 });
  ok("a new view made by a role with an empty key is saved and given to no role", x.status === 200 && x.body.view.name === "Example helper view" && same(x.body.view.roles, []) &&
    one(d1, "SELECT count(*) AS n FROM board_view_roles WHERE viewId = ?", [x.body.viewId]).n === 0);
  x = await call({ action: "getBoardOrders", viewId: "production" });
  ok("a role with an empty key can't open a view it doesn't have (404)", x.status === 404 && x.body.message === "That board view isn't one your role has.");
  as("admin");
  x = await call({ action: "setBoardViewRoles", viewId: mine, roles: [{ roleKey: "viewer", isDefault: false }] });
  ok("the owner's own role can be given a view", x.status === 200 && same(x.body.view.roles, [{ roleKey: "viewer", isDefault: false }]));
  x = await callOn(S, rolesGone)({ action: "setBoardViewRoles", viewId: mine, roles: [{ roleKey: "viewer", isDefault: false }] });
  ok("when the roles can't be read, the owner's own role isn't known (400)", x.status === 400 && x.body.message === "One of those roles doesn't exist.");
  x = await callOn(S, rolesGone)({ action: "setBoardViewRoles", viewId: mine, roles: [{ roleKey: "production", isDefault: false }] });
  ok("…while a built-in role still is", x.status === 200 && same(x.body.view.roles, [{ roleKey: "production", isDefault: false }]));

  console.log("\n=== orders.js board views: the database refusing part way ===");
  x = await callOn(S, failRoles(TABLE_GONE))({ action: "deleteBoardView", viewId: mine });
  ok("Delete while board_view_roles is missing answers 409 with the database's words", x.status === 409 && NOT_READY.test(x.body.message) && one(d1, "SELECT count(*) AS n FROM board_views WHERE id = ?", [mine]).n === 1);
  x = await callOn(S, failRoles(TABLE_GONE))({ action: "setBoardViewRoles", viewId: mine, roles: [] });
  ok("giving it to roles then answers 409 too", x.status === 409 && NOT_READY.test(x.body.message));
  x = await callOn(S, failRoles("D1_ERROR: no such table: board_views"))({ action: "resetBoardView", viewId: prodId });
  ok("Reset to default then answers 409 too", x.status === 409 && NOT_READY.test(x.body.message));
  const have = one(d1, "SELECT count(*) AS n FROM board_views").n;
  for (let i = have; i < 50; i++) d1._raw.run("INSERT INTO board_views (name, definition, builtIn, sortOrder, createdAt, updatedAt) VALUES (?, '{}', 0, 500, 't', 't')", ["Example " + i]);
  x = await call({ action: "saveBoardView", name: "One too many", definition: def1 });
  ok("a 51st view is refused (409) with the limit named", x.status === 409 && x.body.message === "There are already 50 views. Delete one first.");
  d1._raw.run("DELETE FROM board_views WHERE sortOrder = 500");

  console.log("\n=== orders.js undoFulfillmentStage: nothing named, blanks received, a step change with no detail ===");
  x = await call({ action: "undoFulfillmentStage" });
  ok("Undo with no order and no step is refused: Invalid order ID (400)", x.status === 400 && x.body.message === "That isn't an order number.");
  x = await call({ action: "undoFulfillmentStage", orderId: "BLK1", stage: "blankOrdered" });
  ok("blanks ordered can't be taken back once a live line's blanks are received", x.status === 409 && x.body.message === "Some of its blanks are received: take that back first (Dates…)." &&
    one(d1, "SELECT blankOrderedAt FROM orders WHERE orderId = 'BLK1'").blankOrderedAt);
  x = await call({ action: "undoFulfillmentStage", orderId: "BLK2", stage: "blankOrdered" });
  ok("…but a cancelled line's received blanks don't stop it", x.status === 200 && one(d1, "SELECT blankOrderedAt FROM orders WHERE orderId = 'BLK2'").blankOrderedAt === null);
  x = await call({ action: "undoFulfillmentStage", orderId: "PACK1", stage: "qaPacked" });
  ok("a newer step change with no detail is passed over: your own QA'd and packed is taken back", x.status === 200 && one(d1, "SELECT qaPackedAt FROM orders WHERE orderId = 'PACK1'").qaPackedAt === null &&
    one(d1, "SELECT count(*) AS n FROM audit_log WHERE orderId = 'PACK1' AND action = 'order.fulfillment_stage_undone'").n === 1);

  finished = true;
})();
