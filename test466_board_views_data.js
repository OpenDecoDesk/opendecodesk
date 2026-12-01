process.env.TZ = "America/Chicago";
const fs = require("fs");
const path = require("path");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The Orders board's views as data (phase 12, migrations/0124): the tables and their seed (migration and schema.sql
// alike, both equal to boardViews.js boardViewsSeedSql), which views each role has and opens on (and the fall backs: a
// deleted default, a role with no view, a database before 0124), what a view may hold (board.js cleanBoardView through
// saveBoardView), deleting, giving views to roles (one default per role), putting a built-in back, who may do each
// (orders.boardViews per role), the audit entries, and the action lists (test106's always-on, the no-month list).
// The real orders.js, db.js, board.js and boardViews.js on sql.js. Invented roles and people only.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

// A fixed clock: every saved view's updatedAt comes from it, never from the machine's date.
const NOW = Date.parse("2026-11-28T05:59:30.000Z");   // 11:59:30 PM in Chicago, the day's last minute
const RealDate = Date;
global.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } };

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(boardSrc + "\n" + viewsSrc + "\n" + dbSrc +
  "\nreturn { listBoardViews, getBoardView, saveBoardView, deleteBoardView, setBoardViewRoles, resetBoardView, deleteRole, cleanBoardView, BOARD_DEFAULT_VIEWS, boardDefaultView, boardViewsSeedSql, ORDER_STEPS, BOARD_FACTS, BOARD_CARD_FIELDS, BOARD_LIMITS };")();
// Who is signed in: globalThis.__roleInfo (a built-in role from permissions.js, or one of the owner's own), its levels
// worked out as adminAuth.js does (permissions.js effectiveLevel).
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const adminUser = () => { const r = globalThis.__roleInfo; return r ? { id: 1, email: 'pat@example.com', name: r.name, role: r.key, roleInfo: r, pending: null, bootstrap: false } : null; };\n" +
  "const adminLevel = (req, fn) => { const u = adminUser(); return u ? effectiveLevel(u.roleInfo, fn) : 'none'; };\n" +
  "const adminCan = (req, fn, level) => { const r = (l) => l === 'full' ? 3 : l === 'edit' ? 2 : l === 'read' ? 1 : 0; return r(adminLevel(req, fn)) >= r(level || 'read'); };\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => globalThis.__actor || 'pat@example.com';\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost, NO_MONTH_ACTIONS, ACTION_PERM, DEFAULT_ROLES };")();

const T = "2026-11-27T12:00:00.000Z";
const rows = (d1, sql, p = []) => { const s = d1._raw.prepare(sql); s.bind(p); const out = []; while (s.step()) out.push(s.getAsObject()); s.free(); return out; };
const one = (d1, sql, p) => rows(d1, sql, p)[0];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const refused = (d1, sql) => { try { d1._raw.run(sql); return false; } catch (e) { return /CHECK constraint failed|NOT NULL constraint failed|UNIQUE constraint failed|FOREIGN KEY/i.test(e.message); } };
const allowed = (d1, sql) => { try { d1._raw.run(sql); return true; } catch (e) { return false; } };
const throwsWith = async (p, re) => { try { await p; return false; } catch (e) { return re.test(String(e && e.message)); } };
// A database that fails the statements matching `re` with `message`, and answers the rest as usual.
function failing(db, re, message) {
  const boom = () => { const s = { bind: () => s, run: async () => { throw new Error(message); }, all: async () => { throw new Error(message); }, first: async () => { throw new Error(message); } }; return s; };
  return new Proxy(db, { get(t, k) { if (k === "prepare") return (sql) => (re.test(sql) ? boom() : t.prepare(sql)); const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
}
async function migratedDb(upTo = "9999") {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006" && f < upTo).sort()) d1.execFile(read("migrations/" + f));
  return d1;
}
async function schemaDb() { const d1 = await createD1(); d1._raw.exec(read("schema.sql")); return d1; }

// The owner's own roles (Users → Roles and permissions).
const custom = (key, name, rank, fns) => ({ key, name, rank, builtIn: false, locked: false, permissions: { menus: {}, items: {}, fns, costsApart: true } });
const CUSTOM = {
  viewer: custom("viewer", "Example Viewer", 20, { "orders.details": "read" }),
  planner: custom("planner", "Example Planner", 30, { "orders.details": "read", "orders.boardViews": "edit" }),
  nobody: custom("nobody", "Example Greeter", 10, { "customers.records": "read" }),
  embroiderer: custom("embroiderer", "Example Embroiderer", 15, { "orders.details": "read", "orders.boardViews": "read" }),
};
const as = (key) => { globalThis.__roleInfo = api.DEFAULT_ROLES[key] || CUSTOM[key] || null; };

const VIEW_KEYS = ["all-steps", "payments", "back-office", "production", "coming-up", "ship-pickup"];
const goodDef = () => ({ description: "Example orders to sew", lanes: "rush", sortInColumn: "aging", cardFields: ["qty", "id", "aging"],
  filters: { orgIds: ["club"], decorations: ["embroidery"], rushOnly: true, dueWithinDays: 7, payment: ["unpaid", "paid"] },
  columns: [{ key: "sew", label: "To sew", steps: ["inProduction", "readyToRun", "readyToRun"], where: { all: ["rush"], none: ["late"] }, wip: "5", agingDays: 4, collapsed: true },
    { key: "done", label: "Done", steps: ["completed"], closedDays: 21 }] });

(async () => {
  const waits = [];
  const callOn = (d1) => async (body) => {
    const x = await api.post({ env: { DB: d1 }, waitUntil: (p) => { waits.push(p); return p; },
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits.splice(0));
    const text = await x.text();
    return { status: x.status, body: JSON.parse(text) };
  };

  console.log("=== migrations/0124 and schema.sql make the same two tables, and seed the same built-ins ===");
  const seed = lib.boardViewsSeedSql();
  const seedLines = (sql) => { const s = sql.indexOf("INSERT OR IGNORE INTO board_views"); const e = sql.lastIndexOf("INSERT OR IGNORE INTO board_view_roles"); return s < 0 || e < 0 ? "" : sql.slice(s, sql.indexOf("\n", e) + 1); };
  const mig = read("migrations/0124_board_views.sql"), schema = read("schema.sql");
  // 0124 seeded the payment column as "Not paid" ("Not paid, no work" on Payments to chase); 0125 renames a column that still
  // carries that default to "Unpaid", so 0124's seed with 0125's renames is what boardViewsSeedSql writes now.
  const mig125 = read("migrations/0125_board_unpaid_label.sql");
  const renamed = seedLines(mig).split('"key":"not-paid","label":"Not paid, no work"').join('"key":"not-paid","label":"Unpaid, no work"')
    .split('"key":"not-paid","label":"Not paid"').join('"key":"not-paid","label":"Unpaid"');
  ok("the migration's seed, with 0125's renames, is exactly what boardViewsSeedSql writes (6 views, 9 role rows)", renamed === seed && (seed.match(/INSERT OR IGNORE INTO board_views /g) || []).length === 6 &&
    (seed.match(/INSERT OR IGNORE INTO board_view_roles /g) || []).length === 9);
  ok("…and 0125 renames exactly those two defaults, nothing else", (mig125.match(/^UPDATE board_views /gm) || []).length === 2 &&
    mig125.includes(`'"key":"not-paid","label":"Not paid"', '"key":"not-paid","label":"Unpaid"'`) &&
    mig125.includes(`'"key":"not-paid","label":"Not paid, no work"', '"key":"not-paid","label":"Unpaid, no work"'`) && !/Not paid/.test(seed));
  ok("schema.sql's seed is exactly the same", seedLines(schema) === seed);
  {
    // 0125 on a database built up to 0124: the defaults become "Unpaid"; a column an owner renamed keeps its name.
    const d1 = await migratedDb("0125");
    d1._raw.exec(`UPDATE board_views SET definition = replace(definition, '"key":"not-paid","label":"Not paid"', '"key":"not-paid","label":"Money owed"') WHERE key = 'back-office'`);
    d1.execFile(mig125);
    const label = (key) => (JSON.parse(rows(d1, `SELECT definition FROM board_views WHERE key = '${key}'`)[0].definition).columns.find(c => c.key === "not-paid") || {}).label;
    ok("0125 on a database at 0124: All steps says Unpaid, Payments to chase Unpaid, no work; Back office's column renamed Money owed stays Money owed",
      label("all-steps") === "Unpaid" && label("payments") === "Unpaid, no work" && label("back-office") === "Money owed");
  }
  ok("the migration list has 0125_board_unpaid_label.sql right after 0124, with only later phases' after it", /"0124_board_views\.sql",\s*"0125_board_unpaid_label\.sql",\s*("01(2[6-9]|[3-9]\d)_[a-z0-9_]+\.sql",\s*)*\]/.test(read("functions/_lib/migrationList.js")));
  const built = { migrations: await migratedDb(), "schema.sql": await schemaDb() };
  const shape = (d1, t) => rows(d1, `PRAGMA table_info(${t})`).map(c => [c.name, c.type, c.notnull, c.dflt_value, c.pk]);
  ok("board_views has the same columns, types, NOT NULLs and defaults both ways", same(shape(built.migrations, "board_views"), shape(built["schema.sql"], "board_views")) &&
    same(shape(built.migrations, "board_views").map(c => c[0]), ["id", "key", "name", "definition", "builtIn", "sortOrder", "createdAt", "updatedAt", "updatedBy"]));
  ok("board_view_roles too: viewId, role and isDefault, keyed by view and role", same(shape(built.migrations, "board_view_roles"), shape(built["schema.sql"], "board_view_roles")) &&
    same(shape(built.migrations, "board_view_roles"), [["viewId", "INTEGER", 1, null, 1], ["role", "TEXT", 1, null, 2], ["isDefault", "INTEGER", 1, "0", 0]]));
  const sqlOf = (d1, name) => ((one(d1, "SELECT sql FROM sqlite_master WHERE name = ?", [name]) || {}).sql || "").replace(/\s+/g, " ");
  ok("both have the one-default-per-role index and the role index, written the same", ["idx_board_view_role_default", "idx_board_view_roles_role"].every(n => sqlOf(built.migrations, n) && sqlOf(built.migrations, n) === sqlOf(built["schema.sql"], n)) &&
    /^CREATE UNIQUE INDEX .*\(role\) WHERE isDefault = 1$/.test(sqlOf(built.migrations, "idx_board_view_role_default")));
  const seeded = (d1) => ({ views: rows(d1, "SELECT id, key, name, definition, builtIn, sortOrder, updatedBy FROM board_views ORDER BY id"), roles: rows(d1, "SELECT viewId, role, isDefault FROM board_view_roles ORDER BY viewId, role") });
  ok("both seed the same rows: six built-ins in order, nobody named as having saved them", same(seeded(built.migrations), seeded(built["schema.sql"])) &&
    same(seeded(built.migrations).views.map(v => [v.key, v.builtIn, v.sortOrder, v.updatedBy]), VIEW_KEYS.map((k, i) => [k, 1, (i + 1) * 10, ""])));
  ok("each seeded definition is BOARD_DEFAULT_VIEWS' own, word for word", seeded(built.migrations).views.every(v => {
    const d = lib.BOARD_DEFAULT_VIEWS.find(x => x.key === v.key); return d && d.name === v.name && v.definition === JSON.stringify(d.definition); }));
  const roleRows = seeded(built.migrations).roles.map(r => [seeded(built.migrations).views.find(v => v.id === r.viewId).key, r.role, r.isDefault]).sort((a, b) => (a[1] + a[0]).localeCompare(b[1] + b[0]));
  ok("the seeded roles: Admin and Manager open on All steps and have Payments to chase; Back office opens on Back office and has Payments; Production opens on Production and has Coming up and Ship & pick up",
    same(roleRows, [["all-steps", "admin", 1], ["payments", "admin", 0], ["all-steps", "manager", 1], ["payments", "manager", 0],
      ["coming-up", "production", 0], ["production", "production", 1], ["ship-pickup", "production", 0], ["back-office", "staff", 1], ["payments", "staff", 0]]));
  // The same view, whatever order its keys (a column's steps and facts, the card's fields) are written in.
  const canon = (v, k) => Array.isArray(v) ? (["steps", "cardFields", "all", "none"].includes(k) ? v.slice().sort() : v.map(x => canon(x))) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(n => [n, canon(v[n], n)])) : v;
  ok("every built-in passes the same checks a saved view does, and comes out the same", lib.BOARD_DEFAULT_VIEWS.every(v => { const c = lib.cleanBoardView(v.name, v.definition); return !c.error && same(canon(c.definition), canon(v.definition)); }));
  ok("boardDefaultView gives a copy that can be changed safely, and nothing for an unknown key", (() => { const a = lib.boardDefaultView("production"); a.name = "X"; a.definition.columns.length = 0;
    return lib.boardDefaultView("production").name === "Production" && lib.boardDefaultView("production").definition.columns.length === 4 && lib.boardDefaultView("example") === null; })());
  for (const [label, d1] of Object.entries(built)) {
    const N = "INSERT INTO board_views (key, name, definition, builtIn, createdAt, updatedAt) VALUES ";
    ok(`${label}: a view needs a name of 1 to 40 characters`, refused(d1, `${N}(NULL, '  ', '{}', 0, 't', 't')`) && refused(d1, `${N}(NULL, '${"n".repeat(41)}', '{}', 0, 't', 't')`) && allowed(d1, `${N}(NULL, '${"n".repeat(40)}', '{}', 0, 't', 't')`));
    ok(`${label}: its definition must be JSON of at most 16,384 characters`, refused(d1, `${N}(NULL, 'A', 'not json', 0, 't', 't')`) &&
      refused(d1, `${N}(NULL, 'B', '{"a":"${"x".repeat(16400)}"}', 0, 't', 't')`) && allowed(d1, `${N}(NULL, 'C', '{"a":"${"x".repeat(16370)}"}', 0, 't', 't')`));
    ok(`${label}: builtIn is 0 or 1, a key is 1 to 30 characters and unique`, refused(d1, `${N}(NULL, 'D', '{}', 2, 't', 't')`) && refused(d1, `${N}('', 'E', '{}', 0, 't', 't')`) &&
      refused(d1, `${N}('${"k".repeat(31)}', 'F', '{}', 0, 't', 't')`) && refused(d1, `${N}('production', 'G', '{}', 0, 't', 't')`) && allowed(d1, `${N}(NULL, 'H', '{}', 0, 't', 't')`));
    const prod = one(d1, "SELECT id FROM board_views WHERE key = 'production'").id, cu = one(d1, "SELECT id FROM board_views WHERE key = 'coming-up'").id;
    ok(`${label}: a role is 1 to 40 characters, isDefault 0 or 1, and the view must exist`, refused(d1, `INSERT INTO board_view_roles (viewId, role) VALUES (${prod}, '')`) &&
      refused(d1, `INSERT INTO board_view_roles (viewId, role) VALUES (${prod}, '${"r".repeat(41)}')`) && refused(d1, `INSERT INTO board_view_roles (viewId, role, isDefault) VALUES (${prod}, 'viewer', 2)`) &&
      refused(d1, "INSERT INTO board_view_roles (viewId, role) VALUES (99999, 'viewer')") && allowed(d1, `INSERT INTO board_view_roles (viewId, role) VALUES (${prod}, 'viewer')`));
    ok(`${label}: a role has at most one default view (a second is refused)`, refused(d1, `UPDATE board_view_roles SET isDefault = 1 WHERE viewId = ${cu} AND role = 'production'`) &&
      allowed(d1, `UPDATE board_view_roles SET isDefault = 1 WHERE viewId = ${prod} AND role = 'viewer'`));
    d1._raw.run(`INSERT INTO board_views (name, definition, createdAt, updatedAt) VALUES ('Gone', '{}', 't', 't')`);
    const gone = one(d1, "SELECT max(id) AS id FROM board_views").id;
    d1._raw.run(`INSERT INTO board_view_roles (viewId, role) VALUES (${gone}, 'viewer')`);
    d1._raw.run(`DELETE FROM board_views WHERE id = ${gone}`);
    ok(`${label}: deleting a view takes its role rows with it`, one(d1, `SELECT count(*) AS n FROM board_view_roles WHERE viewId = ${gone}`).n === 0);
    d1._raw.run("UPDATE board_views SET name = 'Our floor' WHERE key = 'production'");
    d1._raw.exec(seed);
    ok(`${label}: running the seed again changes nothing — an edited built-in keeps its edits`, one(d1, "SELECT name FROM board_views WHERE key = 'production'").name === "Our floor" &&
      one(d1, "SELECT count(*) AS n FROM board_views WHERE builtIn = 1").n === 6 && one(d1, "SELECT count(*) AS n FROM board_view_roles WHERE role IN ('admin','manager','staff','production')").n === 9);
  }

  // ---- A fresh database for the actions -------------------------------------------------------------------------
  const d1 = await migratedDb();
  for (const r of Object.values(CUSTOM))
    d1._raw.run("INSERT INTO roles (key, name, rank, builtIn, locked, permissions, createdAt, updatedAt) VALUES (?, ?, ?, 0, 0, ?, ?, ?)", [r.key, r.name, r.rank, JSON.stringify(r.permissions), T, T]);
  const call = callOn(d1);
  const idOf = (key) => one(d1, "SELECT id FROM board_views WHERE key = ?", [key]).id;
  const ID = Object.fromEntries(VIEW_KEYS.map(k => [k, idOf(k)]));
  const audits = (action) => rows(d1, "SELECT action, actor, detail FROM audit_log WHERE action = ? ORDER BY id", [action]).map(r => ({ ...r, detail: JSON.parse(r.detail || "{}") }));

  console.log("\n=== Which views each role has, and which it opens on ===");
  const list = async (role) => { as(role); return (await call({ action: "listBoardViews" })).body; };
  let L = await list("admin");
  ok("Admin: every view, in their order, each with its roles; opens on All steps", L.status === "ok" && L.ready === true && same(L.views.map(v => v.key), VIEW_KEYS) &&
    L.views.every(v => Array.isArray(v.roles)) && L.defaultViewId === ID["all-steps"] && L.views.filter(v => v.isDefault).map(v => v.key).join() === "all-steps");
  ok("Admin: each view comes with its name, definition, built-in mark and who saved it", L.views.every(v => v.id > 0 && v.name && v.builtIn === true && Array.isArray(v.definition.columns) &&
    typeof v.updatedAt === "string" && v.updatedBy === "" && v.sortOrder > 0));
  ok("Admin: the roles to give views to, highest first, the owner's own ones too", same(L.roles, [{ key: "admin", name: "Admin" }, { key: "manager", name: "Manager" }, { key: "staff", name: "Back office" },
    { key: "planner", name: "Example Planner" }, { key: "production", name: "Production" }, { key: "viewer", name: "Example Viewer" }, { key: "embroiderer", name: "Example Embroiderer" }, { key: "nobody", name: "Example Greeter" }]));
  L = await list("manager");
  ok("Manager (Board views Full): every view with its roles too, opens on All steps", same(L.views.map(v => v.key), VIEW_KEYS) && L.defaultViewId === ID["all-steps"] && Array.isArray(L.roles) && L.views.every(v => Array.isArray(v.roles)));
  L = await list("staff");
  ok("Back office: only Payments to chase and Back office, opens on Back office", same(L.views.map(v => v.key), ["payments", "back-office"]) && L.defaultViewId === ID["back-office"] &&
    L.views.find(v => v.key === "back-office").isDefault === true && L.views.find(v => v.key === "payments").isDefault === false);
  ok("Back office: no roles on the views and no list of roles (it can't give views out)", !("roles" in L) && L.views.every(v => !("roles" in v)));
  L = await list("production");
  ok("Production: Production, Coming up and Ship & pick up, opens on Production", same(L.views.map(v => v.key), ["production", "coming-up", "ship-pickup"]) && L.defaultViewId === ID.production && !("roles" in L));
  L = await list("viewer");
  ok("a role of the owner's given no view: just All steps (anyone who reads orders may use the board), not its default", same(L.views.map(v => v.key), ["all-steps"]) &&
    L.defaultViewId === ID["all-steps"] && L.views[0].isDefault === false && !("roles" in L));

  console.log("\n=== Who may list, save, delete, give out and reset views (orders.boardViews) ===");
  const lvl = (role) => roles.effectivePermissions(roles.DEFAULT_ROLES[role])["orders.boardViews"];
  ok("orders.boardViews is on the Orders item, named for people", roles.PERMISSION_AREAS.find(m => m.key === "orders").items[0].fns.some(([fn, label]) => fn === "orders.boardViews" && label === "Board views: create, edit and assign"));
  ok("Admin and Manager have it Full, Back office and Production Read", lvl("admin") === "full" && lvl("manager") === "full" && lvl("staff") === "read" && lvl("production") === "read");
  ok("listBoardViews needs Board views Read or Order details Read", same(roles.ACTION_PERM.listBoardViews, [["orders.boardViews", "read"], ["orders.details", "read"]]));
  ok("saveBoardView needs Edit; deleteBoardView, setBoardViewRoles and resetBoardView need Full", same(roles.ACTION_PERM.saveBoardView, [["orders.boardViews", "edit"]]) &&
    ["deleteBoardView", "setBoardViewRoles", "resetBoardView"].every(a => same(roles.ACTION_PERM[a], [["orders.boardViews", "full"]])));
  ok("so only Manager and Admin may change views among the built-in roles", ["saveBoardView", "deleteBoardView", "setBoardViewRoles", "resetBoardView"].every(a => roles.lowest(a) === "manager") &&
    ["admin", "manager", "staff", "production"].every(r => roles.may(r, "listBoardViews")));
  const before = one(d1, "SELECT count(*) AS n, group_concat(name) AS names FROM board_views");
  for (const role of ["staff", "production", "viewer", "embroiderer"]) {
    as(role);
    const answers = [await call({ action: "saveBoardView", name: "Example view", definition: goodDef() }), await call({ action: "saveBoardView", viewId: ID.production, name: "Ours", definition: goodDef() }),
      await call({ action: "deleteBoardView", viewId: ID.payments }), await call({ action: "setBoardViewRoles", viewId: ID.production, roles: [] }), await call({ action: "resetBoardView", viewId: ID.production })];
    ok(`${role}: saving, deleting, giving out and resetting views are all refused`, answers.every(a => a.status === 403));
  }
  as("nobody");
  ok("a role that can't read orders can't even list the views", (await call({ action: "listBoardViews" })).status === 403);
  ok("…and nothing was changed by any refused try", same(one(d1, "SELECT count(*) AS n, group_concat(name) AS names FROM board_views"), before) &&
    one(d1, "SELECT count(*) AS n FROM board_view_roles").n === 9 && audits("board.view_saved").length === 0);

  console.log("\n=== What a saved view may hold (saveBoardView checks it all) ===");
  as("manager");
  const tryDef = async (patch, name = "Example view") => { const d = goodDef(); patch(d); return call({ action: "saveBoardView", name, definition: d }); };
  const col = (i, p) => (d) => Object.assign(d.columns[i], p);
  const CASES = [
    ["a name", () => {}, "Give the view a name.", "   "],
    ["a name of at most 40 characters", () => {}, "The view's name can be at most 40 characters.", "n".repeat(41)],
    ["columns at all", (d) => { delete d.columns; }, "A view needs at least one column."],
    ["at least one column", (d) => { d.columns = []; }, "A view needs at least one column."],
    ["at most 12 columns", (d) => { d.columns = Array.from({ length: 13 }, (_, i) => ({ key: "c" + i, label: "C" + i, steps: ["made"] })); }, "A view can have at most 12 columns."],
    ["each column an object", (d) => { d.columns[1] = "done"; }, "Column 2 isn't in a form that can be saved."],
    ["a column key of lower-case letters, digits or dashes", col(0, { key: "To Sew" }), "Column 1's key must be 1 to 30 lower-case letters, digits or dashes."],
    ["a column key of at most 30 characters", col(1, { key: "k".repeat(31) }), "Column 2's key must be 1 to 30 lower-case letters, digits or dashes."],
    ["a column key at all", col(0, { key: undefined }), "Column 1's key must be 1 to 30 lower-case letters, digits or dashes."],
    ["column keys unique", col(1, { key: "sew" }), "Two columns have the key \"sew\"."],
    ["a column name", col(0, { label: "  " }), "Column 1 needs a name."],
    ["a column name of at most 40 characters", col(0, { label: "L".repeat(41) }), "Column \"LLLLLLLLLLLLLLLLLLLL…\" can have a name of at most 40 characters."],
    ["a step in every column", col(0, { steps: [] }), "Column \"To sew\" needs at least one step."],
    ["steps as a list", col(0, { steps: "made" }), "Column \"To sew\" needs at least one step."],
    ["only steps that exist", col(0, { steps: ["made", "sewing"] }), "Column \"To sew\" names a step that doesn't exist (sewing)."],
    ["facts as an object", col(0, { where: ["rush"] }), "Column \"To sew\"'s facts aren't in a form that can be saved."],
    ["each side of the facts a list", col(0, { where: { all: "rush" } }), "Column \"To sew\"'s facts aren't in a form that can be saved."],
    ["only facts that exist", col(0, { where: { all: ["rush"], none: ["sunny"] } }), "Column \"To sew\" names a fact that doesn't exist (sunny)."],
    ["no fact both there and not there", col(0, { where: { all: ["rush", "late"], none: ["late"] } }), "Column \"To sew\" asks for a fact to be both there and not there."],
    ["a limit of at least 1", col(0, { wip: 0 }), "Column \"To sew\"'s limit must be a whole number from 1 to 999."],
    ["a limit of at most 999", col(0, { wip: 1000 }), "Column \"To sew\"'s limit must be a whole number from 1 to 999."],
    ["a whole-number limit", col(0, { wip: 2.5 }), "Column \"To sew\"'s limit must be a whole number from 1 to 999."],
    ["a number for the limit", col(0, { wip: "lots" }), "Column \"To sew\"'s limit must be a whole number from 1 to 999."],
    ["aging days of at least 1", col(0, { agingDays: 0 }), "Column \"To sew\"'s days before a card turns amber must be from 1 to 60."],
    ["aging days of at most 60", col(0, { agingDays: 61 }), "Column \"To sew\"'s days before a card turns amber must be from 1 to 60."],
    ["closed days of at least 1", col(1, { closedDays: 0 }), "Column \"Done\" can show closed orders for 1 to 90 days."],
    ["closed days of at most 90", col(1, { closedDays: 91 }), "Column \"Done\" can show closed orders for 1 to 90 days."],
    ["a description of at most 200 characters", (d) => { d.description = "d".repeat(201); }, "The view's description can be at most 200 characters."],
    ["lanes from the list", (d) => { d.lanes = "colour"; }, "Pick rows (lanes) from the list."],
    ["a sort from the list", (d) => { d.sortInColumn = "price"; }, "Pick how cards are sorted from the list."],
    ["card fields as a list", (d) => { d.cardFields = "id"; }, "The card's fields aren't in a form that can be saved."],
    ["only card fields that exist", (d) => { d.cardFields = ["id", "margin"]; }, "The card names a field that doesn't exist (margin)."],
    ["filters as an object", (d) => { d.filters = ["club"]; }, "The view's filters aren't in a form that can be saved."],
    ["shop ids that are ids", (d) => { d.filters.orgIds = ["club one"]; }, "The view's shops filter isn't in a form that can be saved."],
    ["at most 200 shops", (d) => { d.filters.orgIds = Array.from({ length: 201 }, (_, i) => "s" + i); }, "The view's shops filter isn't in a form that can be saved."],
    ["decoration keys that are keys", (d) => { d.filters.decorations = ["Screen Print"]; }, "The view's decoration filter isn't in a form that can be saved."],
    ["at most 20 decorations", (d) => { d.filters.decorations = Array.from({ length: 21 }, (_, i) => "d" + i); }, "The view's decoration filter isn't in a form that can be saved."],
    ["payment states from the list", (d) => { d.filters.payment = ["refunded"]; }, "The view's payment filter isn't in a form that can be saved."],
    ["payment states as words", (d) => { d.filters.payment = [3]; }, "The view's payment filter isn't in a form that can be saved."],
    ["\"due within\" of at least 0 days", (d) => { d.filters.dueWithinDays = -1; }, "\"Due within\" must be from 0 to 365 days."],
    ["\"due within\" of at most 365 days", (d) => { d.filters.dueWithinDays = 366; }, "\"Due within\" must be from 0 to 365 days."],
    ["a name for the other-orders column", (d) => { d.catchAll = { label: "  " }; }, "The \"other orders\" column needs a name of 1 to 40 characters."],
    ["an other-orders name of at most 40 characters", (d) => { d.catchAll = { label: "o".repeat(41) }; }, "The \"other orders\" column needs a name of 1 to 40 characters."],
    ["a size that fits (16 KB)", (d) => { d.filters.orgIds = Array.from({ length: 200 }, (_, i) => String(i).padStart(64, "s"));
      d.columns = Array.from({ length: 12 }, (_, i) => ({ key: "c" + i, label: "Column " + i, steps: lib.ORDER_STEPS.slice() })); }, "That view is too big to save."],
  ];
  for (const [what, patch, message, name] of CASES) {
    const r = await tryDef(patch, name);
    ok(`a view needs ${what}: "${message}"`, r.status === 400 && r.body.message === message);
  }
  ok("…and none of those was saved", one(d1, "SELECT count(*) AS n FROM board_views").n === 6 && audits("board.view_saved").length === 0);
  as("admin");
  ok("a view that's not an object at all: its columns are missing", (await call({ action: "saveBoardView", name: "Example", definition: "columns" })).body.message === "The view's columns are missing." &&
    (await call({ action: "saveBoardView", name: "Example", definition: [] })).body.message === "The view's columns are missing.");
  ok("the limits are the plan's: 12 columns, names 40, WIP 999, aging 60, closed days 1 to 90, 16 KB", same(lib.BOARD_LIMITS, { columns: 12, label: 40, name: 40, description: 200, wip: 999, agingDays: 60,
    closedDaysMin: 1, closedDaysMax: 90, json: 16384, orgIds: 200, decorations: 20, dueWithinDays: 365 }));

  globalThis.__actor = "pat@example.com";
  let r = await call({ action: "saveBoardView", name: "  Example sewing  ", definition: Object.assign(goodDef(), { stray: 1, catchAll: true }) });
  const saved = r.body.view;
  ok("a good view is saved as a new view (not built in, no key), its name trimmed", r.status === 200 && r.body.viewId === saved.id && saved.id > ID["ship-pickup"] && saved.key === null &&
    saved.builtIn === false && saved.name === "Example sewing");
  ok("it goes last in the list (ten after the last)", saved.sortOrder === 70 && saved.updatedBy === "pat@example.com" && saved.updatedAt === "2026-11-28T05:59:30.000Z");
  const c0 = saved.definition.columns[0], c1 = saved.definition.columns[1];
  ok("a column's steps are kept once each, in board order", same(c0.steps, ["readyToRun", "inProduction"]));
  ok("its facts, limit (a number), aging days and collapsed mark are kept", same(c0.where, { all: ["rush"], none: ["late"] }) && c0.wip === 5 && c0.agingDays === 4 && c0.collapsed === true);
  ok("closed days are kept on a column of closed orders", c1.closedDays === 21 && same(c1.steps, ["completed"]) && !("wip" in c1) && !("where" in c1) && !("collapsed" in c1));
  ok("the card fields are kept in the card's own order", same(saved.definition.cardFields, ["id", "qty", "aging"]));
  ok("lanes, sort, description and filters are kept; anything unknown is dropped", saved.definition.lanes === "rush" && saved.definition.sortInColumn === "aging" &&
    saved.definition.description === "Example orders to sew" && same(saved.definition.filters, { orgIds: ["club"], decorations: ["embroidery"], rushOnly: true, dueWithinDays: 7, payment: ["paid", "unpaid"] }) && !("stray" in saved.definition));
  ok("an other-orders column asked for with just yes is called Other", same(saved.definition.catchAll, { label: "Other" }));
  ok("Admin can give views out, so a new view of its own goes to no role yet", same(rows(d1, "SELECT role FROM board_view_roles WHERE viewId = ?", [saved.id]), []));
  let A = audits("board.view_saved");
  ok("saving is audited: who, which view, made new, and what it holds", A.length === 1 && A[0].actor === "pat@example.com" && A[0].detail.viewId === saved.id && A[0].detail.created === true &&
    A[0].detail.name === "Example sewing" && same(A[0].detail.definition, saved.definition) && !("before" in A[0].detail));

  r = await call({ action: "saveBoardView", name: "Plain", definition: { columns: [{ key: "a", label: "A", steps: ["made"], where: { all: [], none: [] }, wip: "", agingDays: "", collapsed: "yes", closedDays: 5 }], catchAll: false, filters: null, cardFields: null, description: "  " } });
  const plain = r.body.view.definition;
  ok("left out, a view sorts by due, has no lanes, the usual card fields and no filters", r.status === 200 && plain.lanes === "none" && plain.sortInColumn === "due" &&
    same(plain.cardFields, ["id", "customer", "shop", "due", "rush", "qty", "decorations", "payment", "blockers"]) && same(plain.filters, { orgIds: [], decorations: [], rushOnly: false, dueWithinDays: null, payment: [] }));
  ok("empty facts, blank limit and aging, a collapsed mark that isn't yes, closed days on open steps and a blank description are all left out",
    same(plain.columns[0], { key: "a", label: "A", steps: ["made"] }) && !("description" in plain) && !("catchAll" in plain));
  const plainId = r.body.viewId;
  ok("the next new view goes ten further on", r.body.view.sortOrder === 80);

  r = await call({ action: "saveBoardView", viewId: saved.id, name: "Example sewing room", definition: goodDef() });
  A = audits("board.view_saved");
  ok("saving an existing view changes it in place", r.status === 200 && r.body.viewId === saved.id && r.body.view.name === "Example sewing room" && !r.body.view.definition.catchAll &&
    one(d1, "SELECT count(*) AS n FROM board_views").n === 8);
  ok("…audited as a change, with what it was before", A.length === 3 && A[2].detail.created === false && A[2].detail.before.name === "Example sewing" && same(A[2].detail.before.definition, saved.definition));
  r = await call({ action: "saveBoardView", viewId: String(ID.production), name: "Our floor", definition: Object.assign(lib.boardDefaultView("production").definition, { lanes: "rush" }) });
  ok("a built-in's name and columns can be changed; it stays built in, with its key and roles", r.status === 200 && r.body.view.key === "production" && r.body.view.builtIn === true &&
    r.body.view.name === "Our floor" && r.body.view.definition.lanes === "rush" && same(r.body.view.roles, [{ roleKey: "production", isDefault: true }]));
  ok("a view that isn't there can't be saved over", (await call({ action: "saveBoardView", viewId: 9999, name: "X", definition: goodDef() })).status === 404 &&
    (await call({ action: "saveBoardView", viewId: 9999, name: "X", definition: goodDef() })).body.message === "That view isn't there any more.");
  ok("a built-in can be named by its key too", (await call({ action: "saveBoardView", viewId: "coming-up", name: "Coming up next", definition: lib.boardDefaultView("coming-up").definition })).body.view.id === ID["coming-up"]);

  console.log("\n=== Someone who may edit views but not give them out ===");
  as("planner");
  globalThis.__actor = "sam@example.com";
  r = await call({ action: "saveBoardView", name: "Example planning", definition: goodDef() });
  ok("a new view made with Edit only goes to their own role (not as its default), so they can use it", r.status === 200 && same(r.body.view.roles, [{ roleKey: "planner", isDefault: false }]));
  const planId = r.body.viewId;
  L = (await call({ action: "listBoardViews" })).body;
  ok("…and their list is that view, which they open on (their role's first)", same(L.views.map(v => v.id), [planId]) && L.defaultViewId === planId && L.views[0].isDefault === false && !("roles" in L));
  r = await call({ action: "saveBoardView", viewId: ID["all-steps"], name: "All steps", definition: lib.boardDefaultView("all-steps").definition });
  ok("they may change a view their role wasn't given (Edit is any view), and it isn't handed to them", r.status === 200 && same(r.body.view.roles.map(x => x.roleKey), ["admin", "manager"]));
  ok("but they can't delete, give out or reset", (await call({ action: "deleteBoardView", viewId: planId })).status === 403 &&
    (await call({ action: "setBoardViewRoles", viewId: planId, roles: [] })).status === 403 && (await call({ action: "resetBoardView", viewId: ID["all-steps"] })).status === 403);

  console.log("\n=== Giving views to roles: one default per role ===");
  as("manager");
  globalThis.__actor = "lee@example.com";
  const setRoles = (viewId, list) => call({ action: "setBoardViewRoles", viewId, roles: list });
  ok("the roles must be a list", (await setRoles(saved.id, "production")).body.message === "Send the list of roles." && (await setRoles(saved.id, null)).status === 400);
  ok("of at most 100", (await setRoles(saved.id, Array.from({ length: 101 }, () => ({ roleKey: "staff" })))).body.message === "Send the list of roles.");
  ok("only roles that exist", (await setRoles(saved.id, [{ roleKey: "ghost" }])).body.message === "One of those roles doesn't exist." &&
    (await setRoles(saved.id, [{ roleKey: 7 }])).status === 400 && (await setRoles(saved.id, [null])).status === 400);
  ok("each role once", (await setRoles(saved.id, [{ roleKey: "staff" }, { roleKey: "staff", isDefault: true }])).body.message === "A role is listed twice.");
  ok("a view that isn't there", (await setRoles(9999, [{ roleKey: "staff" }])).status === 404 && (await setRoles(9999, [])).body.message === "That view isn't there any more.");
  ok("…none of those changed anyone's views", same(rows(d1, "SELECT role FROM board_view_roles WHERE viewId = ?", [saved.id]), []) && audits("board.view_roles_set").length === 0);
  r = await setRoles(saved.id, [{ roleKey: "production", isDefault: true }, { roleKey: "embroiderer", isDefault: "yes" }]);
  ok("making a view Production's default takes it from Production's old default", r.status === 200 && same(r.body.view.roles, [{ roleKey: "embroiderer", isDefault: false }, { roleKey: "production", isDefault: true }]) &&
    one(d1, "SELECT isDefault FROM board_view_roles WHERE viewId = ? AND role = 'production'", [ID.production]).isDefault === 0);
  ok("Production still has its old default, just not as the one it opens on", rows(d1, "SELECT viewId FROM board_view_roles WHERE role = 'production' ORDER BY viewId").length === 4 &&
    one(d1, "SELECT count(*) AS n FROM board_view_roles WHERE role = 'production' AND isDefault = 1").n === 1);
  ok("a default asked for with anything but true is not a default", one(d1, "SELECT isDefault FROM board_view_roles WHERE viewId = ? AND role = 'embroiderer'", [saved.id]).isDefault === 0);
  A = audits("board.view_roles_set");
  ok("giving out a view is audited, with its roles before and after", A.length === 1 && A[0].actor === "lee@example.com" && A[0].detail.viewId === saved.id && A[0].detail.name === "Example sewing room" &&
    same(A[0].detail.before, []) && same(A[0].detail.after, [{ roleKey: "production", isDefault: true }, { roleKey: "embroiderer", isDefault: false }]));
  L = await list("production");
  ok("Production now opens on the new view and still has its built-ins", L.defaultViewId === saved.id && same(L.views.map(v => v.key), ["production", "coming-up", "ship-pickup", null]));
  L = await list("embroiderer");
  ok("a role given one view (not as default) opens on it", same(L.views.map(v => v.id), [saved.id]) && L.defaultViewId === saved.id);
  as("manager");
  r = await setRoles(ID.payments, [{ roleKey: "admin" }, { roleKey: "manager" }]);
  ok("taking a role off a view: Back office no longer has Payments to chase", r.status === 200 && same((await list("staff")).views.map(v => v.key), ["back-office"]));
  as("manager");
  r = await setRoles(ID["all-steps"], [{ roleKey: "manager", isDefault: true }]);
  as("admin");
  L = (await call({ action: "listBoardViews" })).body;
  ok("Admin with no default still sees every view, and opens on the first view given to it (Payments to chase), not the first in the list", L.views.length === 9 &&
    L.views.every(v => !v.isDefault) && L.views[0].key === "all-steps" && L.defaultViewId === ID.payments);
  const allNone = await lib.listBoardViews(d1, { defaults: lib.BOARD_DEFAULT_VIEWS, role: "nobody", all: true });
  ok("every view for a role given none of them: it opens on the first in the list", allNone.views.length === 9 && allNone.defaultViewId === ID["all-steps"]);
  as("manager");
  r = await setRoles(ID["all-steps"], [{ roleKey: "admin", isDefault: true }, { roleKey: "manager", isDefault: true }]);
  ok("several roles can share one default view", r.status === 200 && r.body.view.roles.every(x => x.isDefault) && r.body.view.roles.length === 2);

  console.log("\n=== A role's default view is deleted: it falls back to the one it shipped with ===");
  r = await setRoles(ID.payments, [{ roleKey: "admin" }, { roleKey: "manager" }, { roleKey: "staff" }]);
  r = await setRoles(plainId, [{ roleKey: "staff", isDefault: true }]);
  L = await list("staff");
  ok("Back office opens on a view made for it", L.defaultViewId === plainId && same(L.views.map(v => v.key), ["payments", "back-office", null]));
  as("manager");
  r = await call({ action: "deleteBoardView", viewId: plainId });
  ok("that view is deleted, its role rows with it", r.status === 200 && !one(d1, "SELECT id FROM board_views WHERE id = ?", [plainId]) && !one(d1, "SELECT 1 AS x FROM board_view_roles WHERE viewId = ?", [plainId]));
  L = await list("staff");
  ok("Back office opens on Back office again — the view it shipped with — not on Payments to chase, which comes first", L.defaultViewId === ID["back-office"] && L.views[0].key === "payments" && L.views.every(v => !v.isDefault));
  as("manager");
  await setRoles(ID["back-office"], [{ roleKey: "manager" }]);
  L = await list("staff");
  ok("without its shipped view, it opens on the first view it still has", same(L.views.map(v => v.key), ["payments"]) && L.defaultViewId === ID.payments);
  as("manager");
  await setRoles(ID["back-office"], [{ roleKey: "staff", isDefault: true }]);
  const D = audits("board.view_deleted");
  ok("deleting is audited first, with everything needed to make it again", D.length === 1 && D[0].detail.viewId === plainId && D[0].detail.name === "Plain" &&
    same(D[0].detail.definition.columns, [{ key: "a", label: "A", steps: ["made"] }]) && same(D[0].detail.roles, [{ roleKey: "staff", isDefault: true }]));
  ok("a built-in can't be deleted", (r = await call({ action: "deleteBoardView", viewId: ID.production })).status === 409 &&
    r.body.message === "A built-in view can't be deleted. Reset it to put it back as it shipped." && !!one(d1, "SELECT 1 AS x FROM board_views WHERE id = ?", [ID.production]));
  ok("…nor one that isn't there", (r = await call({ action: "deleteBoardView", viewId: 9999 })).status === 404 && r.body.message === "That view isn't there any more." &&
    (await call({ action: "deleteBoardView" })).status === 404 && audits("board.view_deleted").length === 1);
  const fail503 = callOn(failing(d1, /INSERT INTO audit_log/, "disk full"));
  const errs = console.error; console.error = () => {};
  r = await fail503({ action: "deleteBoardView", viewId: planId });
  ok("if the audit log can't be written, nothing is deleted", r.status === 503 && r.body.message === "The audit log couldn't be written, so nothing was changed. Try again." &&
    !!one(d1, "SELECT 1 AS x FROM board_views WHERE id = ?", [planId]) && !!one(d1, "SELECT 1 AS x FROM board_view_roles WHERE viewId = ?", [planId]));
  r = await fail503({ action: "resetBoardView", viewId: ID.production });
  ok("…and nothing is reset", r.status === 503 && one(d1, "SELECT name FROM board_views WHERE id = ?", [ID.production]).name === "Our floor");
  console.error = errs;

  console.log("\n=== Putting a built-in back as it shipped ===");
  as("manager");
  globalThis.__actor = "lee@example.com";
  r = await call({ action: "resetBoardView", viewId: "production" });
  ok("Production is back to its shipped name and columns", r.status === 200 && r.body.view.name === "Production" && same(r.body.view.definition, lib.boardDefaultView("production").definition) &&
    r.body.view.updatedBy === "lee@example.com");
  ok("…its roles stay as they were set (Production's default is still the new view)", same(r.body.view.roles, [{ roleKey: "production", isDefault: false }]));
  const R = audits("board.view_reset");
  ok("resetting is audited, with what it was before", R.length === 1 && R[0].detail.viewId === ID.production && R[0].detail.key === "production" && R[0].detail.before.name === "Our floor" && R[0].detail.before.definition.lanes === "rush");
  ok("a view someone made can't be reset", (r = await call({ action: "resetBoardView", viewId: saved.id })).status === 409 && r.body.message === "Only a built-in view can be reset.");
  ok("…nor one that isn't there", (r = await call({ action: "resetBoardView", viewId: 9999 })).status === 404 && r.body.message === "That view isn't there any more." && audits("board.view_reset").length === 1);

  console.log("\n=== The data layer on its own ===");
  ok("listBoardViews with no role and no views given: All steps", await (async () => { const g = await lib.listBoardViews(d1, { defaults: lib.BOARD_DEFAULT_VIEWS });
    return g.ready === true && g.views.length === 1 && g.views[0].key === "all-steps" && g.defaultViewId === ID["all-steps"]; })());
  ok("getBoardView by id, by a number as words, by key; nothing for unknown, zero or a key that is a number", (await lib.getBoardView(d1, ID.payments)).key === "payments" &&
    (await lib.getBoardView(d1, String(ID.payments))).key === "payments" && (await lib.getBoardView(d1, "payments")).id === ID.payments &&
    (await lib.getBoardView(d1, "nothing")) === null && (await lib.getBoardView(d1, 0)) === null && (await lib.getBoardView(d1, null)) === null);
  ok("saveBoardView over a view that isn't there: 404", same(await lib.saveBoardView(d1, { id: 9999, name: "X", definition: {} }), { error: "That view isn't there any more.", status: 404 }));
  ok("deleteBoardView, setBoardViewRoles and resetBoardView of a view that isn't there: 404", (await lib.deleteBoardView(d1, 9999)).status === 404 &&
    (await lib.setBoardViewRoles(d1, 9999, [])).status === 404 && (await lib.resetBoardView(d1, 9999, { defaults: lib.BOARD_DEFAULT_VIEWS })).status === 404);
  ok("deleteBoardView of a built-in: refused, kept", (await lib.deleteBoardView(d1, ID.payments)).status === 409 && !!one(d1, "SELECT 1 AS x FROM board_views WHERE id = ?", [ID.payments]));
  ok("resetBoardView of a built-in with no shipped definition: refused", (await lib.resetBoardView(d1, ID.payments, { defaults: [] })).error === "Only a built-in view can be reset.");
  const longBy = await lib.saveBoardView(d1, { id: saved.id, name: "Example sewing room", definition: saved.definition, by: "x".repeat(250) });
  ok("who saved it is kept to 200 characters", longBy.view.updatedBy.length === 200);
  const roleOnly = await lib.setBoardViewRoles(d1, saved.id, []);
  ok("setBoardViewRoles with no roles takes the view from everyone", roleOnly.ok === true && same(roleOnly.view.roles, []) && same(roleOnly.before.roles.map(x => x.roleKey), ["embroiderer", "production"]));
  L = await lib.listBoardViews(d1, { defaults: lib.BOARD_DEFAULT_VIEWS, role: "production" });
  ok("Production, its made-for-it default gone, opens on Production again (the view it shipped with)", L.defaultViewId === ID.production && L.views.every(v => !v.isDefault));
  for (let i = one(d1, "SELECT count(*) AS n FROM board_views").n; i < 50; i++) d1._raw.run("INSERT INTO board_views (name, definition, createdAt, updatedAt) VALUES (?, '{}', 't', 't')", ["Example " + i]);
  as("manager");
  r = await call({ action: "saveBoardView", name: "One too many", definition: goodDef() });
  ok("at most 50 views: the 51st is refused, in words", r.status === 409 && r.body.message === "There are already 50 views. Delete one first." && one(d1, "SELECT count(*) AS n FROM board_views").n === 50);
  ok("…an existing one can still be saved", (await call({ action: "saveBoardView", viewId: saved.id, name: "Still fine", definition: goodDef() })).status === 200);
  ok("a database error that isn't the missing table is not hidden", await throwsWith(lib.listBoardViews(failing(d1, /FROM board_views/, "database is locked"), { role: "staff" }), /locked/) &&
    await throwsWith(lib.saveBoardView(failing(d1, /board_views/, "database is locked"), { name: "X", definition: {} }), /locked/) &&
    await throwsWith(lib.deleteBoardView(failing(d1, /board_view/, "database is locked"), saved.id), /locked/) &&
    await throwsWith(lib.setBoardViewRoles(failing(d1, /board_view/, "database is locked"), saved.id, []), /locked/) &&
    await throwsWith(lib.resetBoardView(failing(d1, /board_view/, "database is locked"), ID.production, { defaults: lib.BOARD_DEFAULT_VIEWS }), /locked/));

  console.log("\n=== Deleting a role takes its board views with it ===");
  await lib.setBoardViewRoles(d1, saved.id, [{ roleKey: "embroiderer", isDefault: true }]);
  ok("a role nobody holds is deleted, its view rows gone, the views kept", (await lib.deleteRole(d1, "embroiderer")) === true &&
    !one(d1, "SELECT 1 AS x FROM board_view_roles WHERE role = 'embroiderer'") && !!one(d1, "SELECT 1 AS x FROM board_views WHERE id = ?", [saved.id]));
  d1._raw.run("INSERT INTO users (email, name, role, status, createdAt, updatedAt) VALUES ('pat@example.com', 'Pat Example', 'planner', 'active', ?, ?)", [T, T]);
  ok("a role someone holds isn't deleted, and keeps its views", (await lib.deleteRole(d1, "planner")) === false && !!one(d1, "SELECT 1 AS x FROM board_view_roles WHERE role = 'planner'"));
  ok("a built-in role is never deleted, and keeps its views", (await lib.deleteRole(d1, "production")) === false && !!one(d1, "SELECT 1 AS x FROM board_view_roles WHERE role = 'production'"));
  ok("a database error clearing the rows is not hidden", await throwsWith(lib.deleteRole(failing(d1, /DELETE FROM board_view_roles/, "database is locked"), "viewer"), /locked/));

  console.log("\n=== A database before migrations/0124: the built-ins as they ship, nothing can change ===");
  const old = await migratedDb("0124");
  old._raw.run("INSERT INTO roles (key, name, rank, builtIn, locked, permissions, createdAt, updatedAt) VALUES ('viewer', 'Example Viewer', 20, 0, 0, ?, ?, ?)", [JSON.stringify(CUSTOM.viewer.permissions), T, T]);
  const callOld = callOn(old);
  ok("the database has no board tables", !one(old, "SELECT name FROM sqlite_master WHERE name = 'board_views'"));
  as("admin");
  L = (await callOld({ action: "listBoardViews" })).body;
  ok("Admin: the six built-ins, not ready, with no ids, opening on All steps by its key", L.status === "ok" && L.ready === false && same(L.views.map(v => v.key), VIEW_KEYS) &&
    L.views.every(v => v.id === null && v.builtIn === true && v.updatedBy === "") && L.defaultViewId === "all-steps");
  ok("…their definitions and roles are the shipped ones", same(L.views.map(v => v.definition), lib.BOARD_DEFAULT_VIEWS.map(v => v.definition)) &&
    same(L.views.find(v => v.key === "payments").roles.map(x => x.roleKey), ["admin", "manager", "staff"]));
  as("production");
  L = (await callOld({ action: "listBoardViews" })).body;
  ok("Production: its three, opening on Production", same(L.views.map(v => v.key), ["production", "coming-up", "ship-pickup"]) && L.defaultViewId === "production");
  as("staff");
  ok("Back office: opening on Back office", (await callOld({ action: "listBoardViews" })).body.defaultViewId === "back-office");
  as("viewer");
  ok("a role of the owner's: All steps", (await callOld({ action: "listBoardViews" })).body.defaultViewId === "all-steps");
  ok("with no shipped views at all there is nothing to open", same(await lib.listBoardViews(old, { defaults: [], role: "staff" }), { ready: false, views: [], defaultViewId: null }));
  as("production");
  r = await callOld({ action: "getBoardOrders", viewId: "production" });
  ok("the board still opens a built-in by its key", r.status === 200 && r.body.view && r.body.view.key === "production" && r.body.view.id === null);
  as("admin");
  const NOT_READY = "Board views can't be saved yet: the database needs its latest update (migrations/0124).";
  ok("a new view can't be saved yet, in words", (r = await callOld({ action: "saveBoardView", name: "Example", definition: goodDef() })).status === 409 && r.body.message === NOT_READY);
  ok("nor a change to a built-in", (r = await callOld({ action: "saveBoardView", viewId: "production", name: "Ours", definition: goodDef() })).status === 409 && r.body.message === NOT_READY);
  const CHANGE_NOT_READY = "Board views can't be changed yet: the database needs its latest update (migrations/0124).";
  ok("roles can't be given out yet", (r = await callOld({ action: "setBoardViewRoles", viewId: "production", roles: [{ roleKey: "staff" }] })).status === 409 && r.body.message === CHANGE_NOT_READY);
  ok("a built-in can't be reset yet", (r = await callOld({ action: "resetBoardView", viewId: "production" })).status === 409 && r.body.message === CHANGE_NOT_READY);
  ok("a built-in can't be deleted yet either, in the same words (not \"isn't there\")", (r = await callOld({ action: "deleteBoardView", viewId: "production" })).status === 409 && r.body.message === CHANGE_NOT_READY);
  ok("…while a view that isn't there at all is still 404", (r = await callOld({ action: "deleteBoardView", viewId: "nope" })).status === 404 && r.body.message === "That view isn't there any more.");
  ok("the data layer says the same: saving is not ready (409)", same(await lib.saveBoardView(old, { name: "X", definition: {} }), { error: NOT_READY, status: 409 }) &&
    (await lib.saveBoardView(old, { id: 3, name: "X", definition: {} })).status === 404);
  ok("…and the other changes find no stored view to change", (await lib.deleteBoardView(old, "production")).status === 404 && (await lib.setBoardViewRoles(old, "production", [])).status === 404 &&
    (await lib.resetBoardView(old, "production", { defaults: lib.BOARD_DEFAULT_VIEWS })).status === 404);
  ok("a role can still be deleted (no board rows to clear)", (await lib.deleteRole(old, "viewer")) === true);
  ok("nothing was audited", one(old, "SELECT count(*) AS n FROM audit_log WHERE action LIKE 'board.%'").n === 0);

  console.log("\n=== The action lists ===");
  const ACTIONS = ["listBoardViews", "saveBoardView", "deleteBoardView", "setBoardViewRoles", "resetBoardView"];
  const ordersSrc = read("functions/api/orders.js");
  ok("each view action is answered by orders.js", ACTIONS.every(a => ordersSrc.includes(`body.action === "${a}"`)));
  ok("the four that change views touch no month's numbers (the no-month list)", ["saveBoardView", "deleteBoardView", "setBoardViewRoles", "resetBoardView"].every(a => api.NO_MONTH_ACTIONS.has(a)));
  ok("listing views changes nothing, so it isn't on that list", !api.NO_MONTH_ACTIONS.has("listBoardViews") && !api.NO_MONTH_ACTIONS.has("getBoardOrders"));
  const t106 = read("test106_features.js"), always = (t106.match(/const ALWAYS_ON = \[([\s\S]*?)\];/) || [])[1] || "";
  ok("test106 lists every view action as always on (no feature switch hides them)", ACTIONS.concat(["getBoardOrders"]).every(a => always.includes(`"${a}"`)));
  ok("every view action has a permission in ACTION_PERM", ACTIONS.every(a => Array.isArray(api.ACTION_PERM[a]) && api.ACTION_PERM[a].length > 0));

  finished = true;
})();
