process.env.TZ = "America/Chicago";   // nothing here may read the machine's zone; pinned to a business zone anyway
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// The shop floor's data (phase 9, migrations/0122, functions/_lib/db.js), on real SQL (sql.js), invented data only:
//   - migrations/0122 against schema.sql: every new column and table (type, NOT NULL, default), every CHECK, the
//     UNIQUE day per resource, the indexes (the one-open-shift unique index too), defaults on existing rows, the list
//   - the three new switches: Scheduling and Supplies start on, the Time clock starts off
//   - the Scheduling setting: getCapacitySettings (defaults, unreadable saved values), buildCapacitySettings (every
//     refusal, nothing written on a refusal), setCapacitySettings
//   - capacity resources (people and machines, their week, types, linked user or machine) and their exceptions
//   - getCapacityJobs: which orders and lines count, what is left to make, types, stitches, measured averages,
//     cleared or unpaid, digital and customer-owned lines, the embroidery machine's speed and heads
//   - machines' stitches per minute and heads, a shop's showShipEstimate
//   - getShipEstimateInputs: the cart as planner jobs from the published shop, and whether blanks must be bought
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const NAMES = `{ FEATURES, normalizeFeatures, getFeatures, featureOnSql_, CAPACITY_SETTINGS_DEFAULTS, CAPACITY_CHUNKS, CAPACITY_WEEKDAYS,
  getCapacitySettings, buildCapacitySettings, setCapacitySettings, listCapacityResources, saveCapacityResource, deleteCapacityResource,
  listCapacityExceptions, setCapacityException, getCapacityJobs, getShipEstimateInputs, saveMachine, getMachine, listMachines,
  createOrg, updateOrg, getOrgById, publishShop, DECORATION_KEYS, slowestBlankLead, saveVendor, listVendors }`;
const lib = new Function(strip(read("functions/_lib/db.js")) + "\nreturn " + NAMES + ";")();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const migrationFiles = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const T = "2026-11-02T15:00:00.000Z";
async function migratedDb(upTo = "9999") {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrationFiles) if (f < upTo) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','${T}','${T}');`);
  return d1;
}
async function schemaDb() {
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','${T}','${T}');`);
  return d1;
}
const rows = (d1, sql) => { const r = d1._raw.exec(sql)[0]; return r ? r.values.map(v => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))) : []; };
const one = (d1, sql) => rows(d1, sql)[0];
const col = (d1, table, name) => rows(d1, `PRAGMA table_info(${table})`).find(c => c.name === name) || null;
const refused = (d1, sql) => { try { d1._raw.run(sql); return false; } catch (e) { return /CHECK constraint failed|NOT NULL constraint failed/i.test(e.message); } };
const dup = (d1, sql) => { try { d1._raw.run(sql); return false; } catch (e) { return /UNIQUE constraint failed/i.test(e.message); } };
const allowed = (d1, sql) => { try { d1._raw.run(sql); return true; } catch (e) { return false; } };
const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
// A database that fails the statements matching `re` with `message`, and answers the rest as usual.
function failing(db, re, message) {
  const boom = () => { const s = { bind: () => s, run: async () => { throw new Error(message); }, all: async () => { throw new Error(message); }, first: async () => { throw new Error(message); } }; return s; };
  return new Proxy(db, { get(t, k) { if (k === "prepare") return (sql) => (re.test(sql) ? boom() : t.prepare(sql)); const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
}
const NEW_TABLES = ["capacity_resources", "capacity_exceptions", "supplies", "supply_usage", "supply_movements", "time_entries"];
const NEW_INDEXES = ["idx_supply_movements_supply", "idx_supply_movements_order", "idx_time_entries_user", "idx_time_entries_order", "idx_time_entries_open_shift"];
const WEEK = { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 };
const ZERO_WEEK = { sun: 0, mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0 };

(async () => {
  console.log("=== migrations/0122: what an existing database gets ===");
  {
    const old = await migratedDb("0122");
    old._raw.exec(`INSERT INTO machines (name, createdAt, updatedAt) VALUES ('Machine A','${T}','${T}');
      INSERT INTO users (email, name, role, createdAt, updatedAt) VALUES ('pat@example.com','Pat Example','production','${T}','${T}');`);
    ok("before it, there is no capacity calendar table", !one(old, "SELECT name FROM sqlite_master WHERE name = 'capacity_resources'"));
    old.execFile(read("migrations/0122_shop_floor.sql"));
    ok("an existing machine gets no speed of its own (the Scheduling default) and one head",
      same(one(old, "SELECT stitchesPerMinute, heads FROM machines"), { stitchesPerMinute: null, heads: 1 }));
    ok("an existing shop does not show a ship date in its cart", one(old, "SELECT showShipEstimate FROM orgs").showShipEstimate === 0);
    ok("an existing user has no hourly rate", one(old, "SELECT hourlyRateCents FROM users").hourlyRateCents === null);
    ok("all six new tables are there, empty", NEW_TABLES.every(t => one(old, `SELECT count(*) AS n FROM ${t}`).n === 0));
    const sql = read("migrations/0122_shop_floor.sql");
    ok("the migration only adds: it drops, renames, rebuilds and updates nothing", !/\b(DROP|RENAME|UPDATE|DELETE)\b/i.test(sql.replace(/^--.*$/gm, "")));
    ok("the migration list ships it, right before 0123 (phase 10), 0124 (phase 12) and 0125", (() => { const m = read("functions/_lib/migrationList.js").match(/"\d{4}_[^"]+\.sql"/g), i = m.indexOf('"0122_shop_floor.sql"'); return i >= 0 && m[i + 1] === '"0123_shops_tax_home.sql"' && m[i + 2] === '"0124_board_views.sql"' && m[i + 3] === '"0125_board_unpaid_label.sql"'; })());
    ok("the file it names is in the migrations folder", migrationFiles.includes("0122_shop_floor.sql"));
    ok("it is the only migration numbered 0122", migrationFiles.filter(f => f.startsWith("0122_")).length === 1);
  }

  console.log("\n=== migrations/0122 and schema.sql make the same tables ===");
  const COLS = {
    machines: { stitchesPerMinute: ["INTEGER", 0, null], heads: ["INTEGER", 1, "1"] },
    orgs: { showShipEstimate: ["INTEGER", 1, "0"] },
    users: { hourlyRateCents: ["INTEGER", 0, null] },
    capacity_resources: { id: ["INTEGER", 0, null], kind: ["TEXT", 1, null], name: ["TEXT", 1, null], userId: ["INTEGER", 0, null], machineId: ["INTEGER", 0, null],
      decorationTypes: ["TEXT", 1, "'[]'"], weekJson: ["TEXT", 1, "'{}'"], active: ["INTEGER", 1, "1"], sortOrder: ["INTEGER", 1, "0"], createdAt: ["TEXT", 1, null] },
    capacity_exceptions: { id: ["INTEGER", 0, null], resourceId: ["INTEGER", 1, null], day: ["TEXT", 1, null], minutes: ["INTEGER", 1, null], note: ["TEXT", 1, "''"] },
    supplies: { id: ["INTEGER", 0, null], name: ["TEXT", 1, null], kind: ["TEXT", 1, "'other'"], unit: ["TEXT", 1, "'each'"], quantity: ["REAL", 1, "0"],
      reorderLevel: ["REAL", 0, null], avgCostCents: ["INTEGER", 1, "0"], active: ["INTEGER", 1, "1"], note: ["TEXT", 1, "''"], createdAt: ["TEXT", 1, null] },
    supply_usage: { id: ["INTEGER", 0, null], supplyId: ["INTEGER", 1, null], decorationType: ["TEXT", 1, "''"], productId: ["TEXT", 1, "''"],
      perPiece: ["REAL", 1, "0"], per1000Stitches: ["REAL", 1, "0"] },
    supply_movements: { id: ["INTEGER", 0, null], supplyId: ["INTEGER", 1, null], kind: ["TEXT", 1, null], qty: ["REAL", 1, null], unitCostCents: ["INTEGER", 1, "0"],
      orderId: ["TEXT", 0, null], itemId: ["INTEGER", 0, null], note: ["TEXT", 1, "''"], at: ["TEXT", 1, null], by: ["TEXT", 1, "''"], voidedAt: ["TEXT", 0, null],
      finishedMovementId: ["INTEGER", 0, null], requestKey: ["TEXT", 0, null] },   // migrations/0125 (phase 13)
    time_entries: { id: ["INTEGER", 0, null], userId: ["INTEGER", 1, null], kind: ["TEXT", 1, null], startedAt: ["TEXT", 1, null], endedAt: ["TEXT", 0, null],
      orderId: ["TEXT", 0, null], itemId: ["INTEGER", 0, null], runId: ["INTEGER", 0, null], rateCents: ["INTEGER", 0, null], note: ["TEXT", 1, "''"],
      editedBy: ["TEXT", 1, "''"], voidedAt: ["TEXT", 0, null] },
  };
  const built = { migrations: await migratedDb(), "schema.sql": await schemaDb() };
  for (const [label, d1] of Object.entries(built)) {
    for (const [table, cols] of Object.entries(COLS)) {
      const okCols = Object.entries(cols).every(([name, [type, notnull, dflt]]) => { const c = col(d1, table, name); return c && c.type === type && c.notnull === notnull && c.dflt_value === dflt; });
      ok(`${label}: ${table} has ${Object.keys(cols).join(", ")} with their types, NOT NULLs and defaults`, okCols);
    }
    ok(`${label}: each new table has exactly those columns`, NEW_TABLES.every(t => same(rows(d1, `PRAGMA table_info(${t})`).map(c => c.name), Object.keys(COLS[t]))));
    ok(`${label}: each new table's id is the row id that counts up`, NEW_TABLES.every(t => col(d1, t, "id").pk === 1 &&
      /\bid\s+INTEGER PRIMARY KEY AUTOINCREMENT/.test(one(d1, `SELECT sql FROM sqlite_master WHERE name = '${t}'`).sql)));
    const idx = (n) => (one(d1, `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = '${n}'`) || {}).sql || "";
    ok(`${label}: idx_supply_movements_supply indexes a supply's movements`, same(rows(d1, "PRAGMA index_info(idx_supply_movements_supply)").map(r => r.name), ["supplyId"]) && !/WHERE/.test(idx("idx_supply_movements_supply")));
    ok(`${label}: idx_supply_movements_order indexes only movements with an order`, same(rows(d1, "PRAGMA index_info(idx_supply_movements_order)").map(r => r.name), ["orderId"]) && /WHERE orderId IS NOT NULL\s*$/.test(idx("idx_supply_movements_order")));
    ok(`${label}: idx_time_entries_user indexes a person's entries by start`, same(rows(d1, "PRAGMA index_info(idx_time_entries_user)").map(r => r.name), ["userId", "startedAt"]));
    ok(`${label}: idx_time_entries_order indexes only entries with an order`, same(rows(d1, "PRAGMA index_info(idx_time_entries_order)").map(r => r.name), ["orderId"]) && /WHERE orderId IS NOT NULL\s*$/.test(idx("idx_time_entries_order")));
    ok(`${label}: idx_time_entries_open_shift is UNIQUE per person over open, live shifts only`,
      /^CREATE UNIQUE INDEX/.test(idx("idx_time_entries_open_shift")) && same(rows(d1, "PRAGMA index_info(idx_time_entries_open_shift)").map(r => r.name), ["userId"]) &&
      /WHERE kind = 'shift' AND endedAt IS NULL AND voidedAt IS NULL\s*$/.test(idx("idx_time_entries_open_shift")));

    d1._raw.exec(`INSERT INTO machines (name, createdAt, updatedAt) VALUES ('Machine A','${T}','${T}');
      INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (7,'pat@example.com','Pat Example','production','${T}','${T}');
      INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (8,'sam@example.com','Sam Example','production','${T}','${T}');`);
    ok(`${label}: a machine's speed is 50 to 3,000 stitches a minute, or NULL for the default`, refused(d1, "UPDATE machines SET stitchesPerMinute = 49") && refused(d1, "UPDATE machines SET stitchesPerMinute = 3001") &&
      allowed(d1, "UPDATE machines SET stitchesPerMinute = 50") && allowed(d1, "UPDATE machines SET stitchesPerMinute = 3000") && allowed(d1, "UPDATE machines SET stitchesPerMinute = NULL"));
    ok(`${label}: a machine has 1 to 50 heads, never none`, refused(d1, "UPDATE machines SET heads = 0") && refused(d1, "UPDATE machines SET heads = 51") && refused(d1, "UPDATE machines SET heads = NULL") &&
      allowed(d1, "UPDATE machines SET heads = 1") && allowed(d1, "UPDATE machines SET heads = 50"));
    ok(`${label}: a shop's showShipEstimate is 0 or 1 only`, refused(d1, "UPDATE orgs SET showShipEstimate = 2") && refused(d1, "UPDATE orgs SET showShipEstimate = NULL") && allowed(d1, "UPDATE orgs SET showShipEstimate = 1"));
    ok(`${label}: an hourly rate is $0 to $1,000.00, or NULL for none`, refused(d1, "UPDATE users SET hourlyRateCents = -1") && refused(d1, "UPDATE users SET hourlyRateCents = 100001") &&
      allowed(d1, "UPDATE users SET hourlyRateCents = 0") && allowed(d1, "UPDATE users SET hourlyRateCents = 100000") && allowed(d1, "UPDATE users SET hourlyRateCents = NULL"));

    d1._raw.run(`INSERT INTO capacity_resources (kind, name, createdAt) VALUES ('person', 'Pat', '${T}')`);
    ok(`${label}: a new resource starts with no types, an empty week, active, first in order`,
      same(one(d1, "SELECT decorationTypes, weekJson, active, sortOrder, userId, machineId FROM capacity_resources"), { decorationTypes: "[]", weekJson: "{}", active: 1, sortOrder: 0, userId: null, machineId: null }));
    ok(`${label}: a resource is a person or a machine`, refused(d1, `INSERT INTO capacity_resources (kind, name, createdAt) VALUES ('robot', 'R', '${T}')`) &&
      allowed(d1, `INSERT INTO capacity_resources (kind, name, createdAt) VALUES ('machine', 'Machine A', '${T}')`));
    ok(`${label}: a resource needs a name and a time`, refused(d1, `INSERT INTO capacity_resources (kind, createdAt) VALUES ('person', '${T}')`) &&
      refused(d1, "INSERT INTO capacity_resources (kind, name) VALUES ('person', 'Pat')") && refused(d1, `INSERT INTO capacity_resources (name, createdAt) VALUES ('Pat', '${T}')`));
    ok(`${label}: a resource's active is 0 or 1 only`, refused(d1, "UPDATE capacity_resources SET active = 2") && allowed(d1, "UPDATE capacity_resources SET active = 0"));
    d1._raw.run("INSERT INTO capacity_exceptions (resourceId, day, minutes) VALUES (1, '2026-12-24', 0)");
    ok(`${label}: an exception starts with no note`, one(d1, "SELECT note FROM capacity_exceptions").note === "");
    ok(`${label}: an exception is 0 to 1,440 minutes (a whole day)`, refused(d1, "UPDATE capacity_exceptions SET minutes = -1") && refused(d1, "UPDATE capacity_exceptions SET minutes = 1441") &&
      allowed(d1, "UPDATE capacity_exceptions SET minutes = 1440") && refused(d1, "INSERT INTO capacity_exceptions (resourceId, day) VALUES (1, '2026-12-26')"));
    ok(`${label}: one exception per resource per day`, dup(d1, "INSERT INTO capacity_exceptions (resourceId, day, minutes) VALUES (1, '2026-12-24', 60)") &&
      allowed(d1, "INSERT INTO capacity_exceptions (resourceId, day, minutes) VALUES (2, '2026-12-24', 60)") && allowed(d1, "INSERT INTO capacity_exceptions (resourceId, day, minutes) VALUES (1, '2026-12-25', 60)"));

    d1._raw.run(`INSERT INTO supplies (name, createdAt) VALUES ('Cutaway backing', '${T}')`);
    ok(`${label}: a new supply is 'other', counted each, none on hand, no reorder level, no cost, active, no note`,
      same(one(d1, "SELECT kind, unit, quantity, reorderLevel, avgCostCents, active, note FROM supplies"), { kind: "other", unit: "each", quantity: 0, reorderLevel: null, avgCostCents: 0, active: 1, note: "" }));
    ok(`${label}: a supply's kind is backing, bobbin, needle, thread, ink, film, powder or other`, refused(d1, "UPDATE supplies SET kind = 'glue'") &&
      ["backing", "bobbin", "needle", "thread", "ink", "film", "powder", "other"].every(k => allowed(d1, `UPDATE supplies SET kind = '${k}'`)));
    ok(`${label}: a supply's active is 0 or 1 only, and it needs a name and a time`, refused(d1, "UPDATE supplies SET active = 2") &&
      refused(d1, `INSERT INTO supplies (createdAt) VALUES ('${T}')`) && refused(d1, "INSERT INTO supplies (name) VALUES ('Bobbins')"));
    ok(`${label}: a supply's quantity may go below 0 (pieces made before a count)`, allowed(d1, "UPDATE supplies SET quantity = -2.5"));
    d1._raw.run("INSERT INTO supply_usage (supplyId) VALUES (1)");
    ok(`${label}: a usage rule starts for any type and product, using nothing`,
      same(one(d1, "SELECT decorationType, productId, perPiece, per1000Stitches FROM supply_usage"), { decorationType: "", productId: "", perPiece: 0, per1000Stitches: 0 }));
    ok(`${label}: a usage rule never uses less than nothing`, refused(d1, "UPDATE supply_usage SET perPiece = -0.1") && refused(d1, "UPDATE supply_usage SET per1000Stitches = -1") &&
      allowed(d1, "UPDATE supply_usage SET perPiece = 0.25, per1000Stitches = 0.5") && refused(d1, "INSERT INTO supply_usage (perPiece) VALUES (1)"));
    d1._raw.run(`INSERT INTO supply_movements (supplyId, kind, qty, at) VALUES (1, 'purchase', 10, '${T}')`);
    ok(`${label}: a movement starts at no cost, with no order, note, person or void`,
      same(one(d1, "SELECT unitCostCents, orderId, itemId, note, by, voidedAt FROM supply_movements"), { unitCostCents: 0, orderId: null, itemId: null, note: "", by: "", voidedAt: null }));
    ok(`${label}: a movement is a purchase, consume, adjust or count`, refused(d1, "UPDATE supply_movements SET kind = 'gift'") &&
      ["purchase", "consume", "adjust", "count"].every(k => allowed(d1, `UPDATE supply_movements SET kind = '${k}'`)));
    ok(`${label}: a movement needs its supply, quantity and time`, refused(d1, `INSERT INTO supply_movements (kind, qty, at) VALUES ('adjust', 1, '${T}')`) &&
      refused(d1, `INSERT INTO supply_movements (supplyId, kind, at) VALUES (1, 'adjust', '${T}')`) && refused(d1, "INSERT INTO supply_movements (supplyId, kind, qty) VALUES (1, 'adjust', 1)"));

    d1._raw.run(`INSERT INTO time_entries (userId, kind, startedAt) VALUES (7, 'shift', '${T}')`);
    ok(`${label}: a time entry starts open, with no order, run, rate, note, editor or void`,
      same(one(d1, "SELECT endedAt, orderId, itemId, runId, rateCents, note, editedBy, voidedAt FROM time_entries"), { endedAt: null, orderId: null, itemId: null, runId: null, rateCents: null, note: "", editedBy: "", voidedAt: null }));
    ok(`${label}: a time entry is a shift or a job, with a person and a start`, refused(d1, `INSERT INTO time_entries (userId, kind, startedAt) VALUES (7, 'break', '${T}')`) &&
      refused(d1, `INSERT INTO time_entries (kind, startedAt) VALUES ('job', '${T}')`) && refused(d1, "INSERT INTO time_entries (userId, kind) VALUES (7, 'job')"));
    ok(`${label}: a person can't have two open shifts`, dup(d1, `INSERT INTO time_entries (userId, kind, startedAt) VALUES (7, 'shift', '${T}')`));
    ok(`${label}: another person can be clocked in at the same time`, allowed(d1, `INSERT INTO time_entries (userId, kind, startedAt) VALUES (8, 'shift', '${T}')`));
    ok(`${label}: open jobs are not limited (one person, several jobs)`, allowed(d1, `INSERT INTO time_entries (userId, kind, startedAt) VALUES (7, 'job', '${T}')`) &&
      allowed(d1, `INSERT INTO time_entries (userId, kind, startedAt) VALUES (7, 'job', '${T}')`));
    d1._raw.run("UPDATE time_entries SET endedAt = '2026-11-02T23:00:00.000Z' WHERE userId = 7 AND kind = 'shift'");
    ok(`${label}: once the shift is closed the person can clock in again`, allowed(d1, `INSERT INTO time_entries (userId, kind, startedAt) VALUES (7, 'shift', '2026-11-03T15:00:00.000Z')`));
    d1._raw.run("UPDATE time_entries SET voidedAt = 'x' WHERE userId = 8 AND kind = 'shift'");
    ok(`${label}: a voided open shift doesn't count as open`, allowed(d1, `INSERT INTO time_entries (userId, kind, startedAt) VALUES (8, 'shift', '${T}')`));
  }
  {
    const m = built.migrations, s = built["schema.sql"];
    // A column added later (ALTER TABLE … ADD COLUMN, as migrations/0125 does) is written ", col TYPE)" on the table's last line.
    const tableSql = (d1, t) => squash(one(d1, `SELECT sql FROM sqlite_master WHERE name = '${t}'`).sql).replace(/\s*([,()])\s*/g, "$1");
    ok("the six new tables are written the same in both", NEW_TABLES.every(t => tableSql(m, t) === tableSql(s, t)));
    ok("the five new indexes are written the same in both", NEW_INDEXES.every(n => tableSql(m, n) === tableSql(s, n)));
    const colSql = (d1, t, c) => (squash(one(d1, `SELECT sql FROM sqlite_master WHERE name = '${t}'`).sql).match(new RegExp(c + " INTEGER[^,)]*(?:\\([^)]*\\))?[^,]*")) || [""])[0].replace(/\s*--.*$/, "").replace(/\)$/, "");
    ok("schema.sql's machines, orgs and users columns carry the migration's CHECKs",
      /stitchesPerMinute INTEGER CHECK \(stitchesPerMinute IS NULL OR stitchesPerMinute BETWEEN 50 AND 3000\)/.test(squash(one(s, "SELECT sql FROM sqlite_master WHERE name = 'machines'").sql)) &&
      /heads INTEGER NOT NULL DEFAULT 1 CHECK \(heads BETWEEN 1 AND 50\)/.test(squash(one(s, "SELECT sql FROM sqlite_master WHERE name = 'machines'").sql)) &&
      /showShipEstimate INTEGER NOT NULL DEFAULT 0 CHECK \(showShipEstimate IN \(0, 1\)\)/.test(squash(one(s, "SELECT sql FROM sqlite_master WHERE name = 'orgs'").sql)) &&
      /hourlyRateCents INTEGER CHECK \(hourlyRateCents IS NULL OR hourlyRateCents BETWEEN 0 AND 100000\)/.test(squash(one(s, "SELECT sql FROM sqlite_master WHERE name = 'users'").sql)) &&
      colSql(m, "machines", "heads") !== "");
  }

  console.log("\n=== The three new switches ===");
  {
    const f = (k) => lib.FEATURES.find(x => x.key === k);
    ok("Scheduling and capacity is a switch, after Customer-supplied garments", !!f("scheduling") && f("scheduling").label === "Scheduling and capacity" &&
      lib.FEATURES.findIndex(x => x.key === "scheduling") === lib.FEATURES.findIndex(x => x.key === "ownGarments") + 1);
    ok("Supplies stock is a switch", !!f("supplies") && f("supplies").label === "Supplies stock");
    ok("Time clock is a switch, the last one", !!f("timeClock") && f("timeClock").label === "Time clock" && lib.FEATURES[lib.FEATURES.length - 1].key === "timeClock");
    ok("each says what it does and what Off means", ["scheduling", "supplies", "timeClock"].every(k => /Off: /.test(f(k).description)) &&
      /10, 15 or 20-minute chunks/.test(f("scheduling").description) && /hourly rate/.test(f("timeClock").description));
    const n = lib.normalizeFeatures(null);
    ok("nothing saved: Scheduling on, Supplies on, Time clock off", n.scheduling === true && n.supplies === true && n.timeClock === false);
    ok("saved from before phase 9: the same", (() => { const x = lib.normalizeFeatures({ production: true }); return x.scheduling && x.supplies && x.timeClock === false; })());
    ok("only a real false turns Scheduling or Supplies off", lib.normalizeFeatures({ scheduling: false, supplies: false }).scheduling === false &&
      [0, "false", null].every(v => lib.normalizeFeatures({ scheduling: v, supplies: v }).supplies === true));
    ok("only a real true turns the Time clock on", lib.normalizeFeatures({ timeClock: true }).timeClock === true &&
      [1, "true", "yes", {}].every(v => lib.normalizeFeatures({ timeClock: v }).timeClock === false));
    const d1 = await migratedDb();
    const sqlOn = (key) => one(d1, `SELECT ${lib.featureOnSql_(key)} AS v`).v;
    ok("SQL, nothing saved: Time clock off, Scheduling and Supplies on", sqlOn("timeClock") === 0 && sqlOn("scheduling") === 1 && sqlOn("supplies") === 1);
    d1._raw.run(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('features', '{"timeClock":true,"scheduling":false}')`);
    ok("SQL, saved: Time clock on, Scheduling off", sqlOn("timeClock") === 1 && sqlOn("scheduling") === 0);
    ok("getFeatures agrees", (await lib.getFeatures(d1)).timeClock === true && (await lib.getFeatures(d1)).scheduling === false);
  }

  console.log("\n=== The Scheduling setting: defaults and what was saved ===");
  const DEF = { chunkMinutes: 15, typeMinutes: { embroidery: { setup: 10, perPiece: 0 }, dtf: { setup: 5, perPiece: 0.5 }, screenprint: { setup: 30, perPiece: 0.5 },
    vinyl: { setup: 5, perPiece: 2 }, dtg: { setup: 5, perPiece: 2 }, sublimation: { setup: 5, perPiece: 1.5 } },
    defaultPeopleMinutes: 2, defaultStitchesPerMinute: 700, blankLeadDays: 5, shipDays: ["mon", "tue", "wed", "thu", "fri"], planWeeks: 6 };
  {
    ok("the defaults are the contract's: 15-minute chunks, each type's minutes, 2 handling minutes, 700 stitches a minute, 5 days for blanks, Mon–Fri, 6 weeks",
      same(lib.CAPACITY_SETTINGS_DEFAULTS, DEF));
    ok("chunks are 10, 15 or 20 minutes; the week runs Sunday to Saturday", same(lib.CAPACITY_CHUNKS, [10, 15, 20]) && same(lib.CAPACITY_WEEKDAYS, ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]));
    ok("every decoration type has default minutes", same(Object.keys(DEF.typeMinutes), lib.DECORATION_KEYS));
    ok("no database: the defaults", same(await lib.getCapacitySettings(null), DEF));
    ok("a database with no settings table yet: the defaults", same(await lib.getCapacitySettings(await createD1()), DEF));
    const d1 = await migratedDb();
    ok("nothing saved: the defaults", same(await lib.getCapacitySettings(d1), DEF));
    const put = (v) => d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('capacity', ?)", [typeof v === "string" ? v : JSON.stringify(v)]);
    put("not json");
    ok("an unreadable saved value: the defaults", same(await lib.getCapacitySettings(d1), DEF));
    put([1, 2]);
    ok("a saved list: the defaults", same(await lib.getCapacitySettings(d1), DEF));
    put({ chunkMinutes: 20, planWeeks: 3 });
    const part = await lib.getCapacitySettings(d1);
    ok("saved in part: what was saved, the rest from the defaults", part.chunkMinutes === 20 && part.planWeeks === 3 && same(part.typeMinutes, DEF.typeMinutes) && part.blankLeadDays === 5);
    put({ chunkMinutes: 30, typeMinutes: { embroidery: { setup: -4, perPiece: "x" }, dtf: "fast", mystery: { setup: 1, perPiece: 1 } }, defaultPeopleMinutes: -1,
      defaultStitchesPerMinute: 0, blankLeadDays: 2.7, shipDays: ["fri", "mon", "someday"], planWeeks: 40 });
    const odd = await lib.getCapacitySettings(d1);
    ok("an unknown chunk: 15 minutes", odd.chunkMinutes === 15);
    ok("a saved setup below 0 reads as 0; a minutes value that isn't a number reads as the default", odd.typeMinutes.embroidery.setup === 0 && odd.typeMinutes.embroidery.perPiece === 0 &&
      same(odd.typeMinutes.dtf, DEF.typeMinutes.dtf));
    ok("a type that isn't a decoration type is dropped", !("mystery" in odd.typeMinutes) && same(Object.keys(odd.typeMinutes), lib.DECORATION_KEYS));
    ok("handling minutes are never below 0, and the speed never below 1", odd.defaultPeopleMinutes === 0 && odd.defaultStitchesPerMinute === 1);
    ok("days for blanks are whole days", odd.blankLeadDays === 2);
    ok("ship days keep the known ones, in week order", same(odd.shipDays, ["mon", "fri"]));
    ok("weeks to plan are 12 at most", odd.planWeeks === 12);
    put({ shipDays: ["someday"], planWeeks: 0.5, blankLeadDays: -3, typeMinutes: [] });
    const odd2 = await lib.getCapacitySettings(d1);
    ok("no known ship day: Mon–Fri; weeks at least 1; days for blanks at least 0; a list of type minutes: the defaults",
      same(odd2.shipDays, DEF.shipDays) && odd2.planWeeks === 1 && odd2.blankLeadDays === 0 && same(odd2.typeMinutes, DEF.typeMinutes));
    put({ shipDays: "mon", chunkMinutes: "10" });
    const odd3 = await lib.getCapacitySettings(d1);
    ok("ship days that aren't a list: Mon–Fri; a chunk saved as text: 15", same(odd3.shipDays, DEF.shipDays) && odd3.chunkMinutes === 15);
  }

  console.log("\n=== The Scheduling setting: saving it, and every refusal ===");
  {
    const d1 = await migratedDb();
    const saved = () => { const r = one(d1, "SELECT value FROM global_settings WHERE key = 'capacity'"); return r ? JSON.parse(r.value) : null; };
    const refusal = async (v) => { const e = await rejects(lib.buildCapacitySettings(d1, v)); return e ? (e.userFacing ? e.message : "not user-facing: " + e.message) : "accepted"; };
    for (const v of [null, undefined, "chunk", 5, [1]]) ok(`a setting of ${JSON.stringify(v) || "nothing"} is refused: "The scheduling settings aren't readable."`, (await refusal(v)) === "The scheduling settings aren't readable.");
    for (const c of [5, 30, "abc", null]) ok(`a ${JSON.stringify(c)}-minute chunk is refused`, (await refusal({ chunkMinutes: c })) === "A chunk must be 10, 15 or 20 minutes.");
    for (const t of [null, "fast", [1]]) ok(`type minutes of ${JSON.stringify(t)} are refused`, (await refusal({ typeMinutes: t })) === "The minutes per decoration type aren't readable.");
    ok("a type that isn't a decoration type is refused, named (cut to 40 characters)", (await refusal({ typeMinutes: { ["x".repeat(60)]: { setup: 1 } } })) === "That isn't a decoration type: " + "x".repeat(40));
    ok("a type's minutes that aren't an object are refused, by the type's label", (await refusal({ typeMinutes: { screenprint: 5 } })) === "Screen print: the minutes aren't readable." &&
      (await refusal({ typeMinutes: { vinyl: [5] } })) === "Vinyl / heat transfer: the minutes aren't readable." && (await refusal({ typeMinutes: { dtg: null } })) === "DTG: the minutes aren't readable.");
    for (const s of [-1, 601, "ten", NaN, Infinity, null, ""]) ok(`a setup of ${JSON.stringify(s)} is refused: 0 to 600`, (await refusal({ typeMinutes: { embroidery: { setup: s } } })) === "Embroidery: setup must be 0 to 600 minutes");
    for (const p of [-0.5, 121, "x"]) ok(`minutes per piece of ${JSON.stringify(p)} are refused: 0 to 120`, (await refusal({ typeMinutes: { dtf: { perPiece: p } } })) === "DTF transfer: minutes per piece must be 0 to 120");
    for (const p of [-1, 601, "many"]) ok(`handling minutes of ${JSON.stringify(p)} are refused`, (await refusal({ defaultPeopleMinutes: p })) === "Handling minutes per piece must be 0 to 600");
    for (const p of [49, 3001, 700.5, "fast"]) ok(`a speed of ${JSON.stringify(p)} is refused: whole, 50 to 3,000`, (await refusal({ defaultStitchesPerMinute: p })) === "Stitches per minute must be a whole number from 50 to 3,000");
    for (const p of [-1, 61, 2.5]) ok(`${JSON.stringify(p)} days for blanks are refused: whole, 0 to 60`, (await refusal({ blankLeadDays: p })) === "Days to get blanks must be a whole number from 0 to 60");
    for (const p of [[], "mon", ["mon", "funday"], null]) ok(`ship days of ${JSON.stringify(p)} are refused`, (await refusal({ shipDays: p })) === "Tick at least one day you ship on.");
    for (const p of [0, 13, 1.5]) ok(`${JSON.stringify(p)} weeks to plan are refused: whole, 1 to 12`, (await refusal({ planWeeks: p })) === "Weeks to plan ahead must be a whole number from 1 to 12");
    ok("nothing was written by any refusal", saved() === null);
    const e = await rejects(lib.setCapacitySettings(d1, { chunkMinutes: 10, planWeeks: 99 }));
    ok("a refusal after a good field writes nothing either", !!e && e.userFacing && saved() === null);

    const b = await lib.buildCapacitySettings(d1, { chunkMinutes: "20", typeMinutes: { embroidery: { setup: "12.345" }, sublimation: { perPiece: 0 } },
      defaultPeopleMinutes: 3.456, defaultStitchesPerMinute: "800", blankLeadDays: 0, shipDays: ["sat", "tue"], planWeeks: 12 });
    ok("the build step answers the new value and writes nothing yet", b.value.chunkMinutes === 20 && saved() === null && b.stmts.length === 1);
    ok("numbers typed as text are taken; minutes keep two decimals", b.value.typeMinutes.embroidery.setup === 12.35 && b.value.defaultPeopleMinutes === 3.46 && b.value.defaultStitchesPerMinute === 800);
    ok("a type's field left out keeps its value; other types are untouched", b.value.typeMinutes.embroidery.perPiece === 0 && b.value.typeMinutes.sublimation.setup === 5 &&
      b.value.typeMinutes.sublimation.perPiece === 0 && same(b.value.typeMinutes.screenprint, DEF.typeMinutes.screenprint));
    ok("ship days are kept in week order; 0 days for blanks and 12 weeks are allowed", same(b.value.shipDays, ["tue", "sat"]) && b.value.blankLeadDays === 0 && b.value.planWeeks === 12);
    const v = await lib.setCapacitySettings(d1, { chunkMinutes: 10, typeMinutes: { screenprint: { setup: 600, perPiece: 120 } } });
    ok("setCapacitySettings saves and answers the whole setting", v.chunkMinutes === 10 && same(saved(), v) && v.typeMinutes.screenprint.setup === 600 && v.typeMinutes.screenprint.perPiece === 120);
    const v2 = await lib.setCapacitySettings(d1, { planWeeks: 2 });
    ok("a later save keeps every field it leaves out", v2.planWeeks === 2 && v2.chunkMinutes === 10 && v2.typeMinutes.screenprint.setup === 600 && same(await lib.getCapacitySettings(d1), v2));
    const v3 = await lib.setCapacitySettings(d1, {});
    ok("an empty save changes nothing", same(v3, v2));
    ok("the edges are allowed: 50 and 3,000 stitches, 60 days, setup and handling 0", (await refusal({ defaultStitchesPerMinute: 50 })) === "accepted" &&
      (await refusal({ defaultStitchesPerMinute: 3000 })) === "accepted" && (await refusal({ blankLeadDays: 60 })) === "accepted" &&
      (await refusal({ typeMinutes: { dtf: { setup: 0, perPiece: 0 } }, defaultPeopleMinutes: 0 })) === "accepted");
  }

  console.log("\n=== Capacity resources: people and machines ===");
  {
    const d1 = await migratedDb();
    d1._raw.exec(`INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (7,'pat@example.com','Pat Example','production','${T}','${T}');
      INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (8,'sam@example.com','','production','${T}','${T}');`);
    const mA = await lib.saveMachine(d1, { name: "Machine A", stitchesPerMinute: 900, heads: 4 });
    const mB = await lib.saveMachine(d1, { name: "Press 1" });
    const refusal = async (v) => { const e = await rejects(lib.saveCapacityResource(d1, v)); return e ? (e.userFacing ? e.message : "not user-facing: " + e.message) : "accepted"; };
    ok("nothing set up yet: an empty list", same(await lib.listCapacityResources(d1), []));
    ok("a resource that isn't readable is refused", (await refusal(null)) === "The resource isn't readable." && (await refusal("Pat")) === "The resource isn't readable.");
    ok("a change to one that isn't there is refused", (await refusal({ id: 999, kind: "person", name: "Pat" })) === "That person or machine isn't there any more.");
    for (const k of [undefined, "robot", ""]) ok(`a kind of ${JSON.stringify(k) || "nothing"} is refused: "Choose a person or a machine."`, (await refusal({ kind: k, name: "Pat" })) === "Choose a person or a machine.");
    for (const n of [undefined, "", "   ", "x".repeat(81)]) ok(`a name of ${n === undefined ? "nothing" : n.length + " characters"} is refused`, (await refusal({ kind: "person", name: n })) === "Enter a name (up to 80 characters).");
    for (const w of [[480], "not json", 480, "[1]"]) ok(`a week of ${JSON.stringify(w)} is refused`, (await refusal({ kind: "person", name: "Pat", weekJson: w })) === "The hours per weekday aren't readable.");
    ok("a day over 24 hours is refused, named", (await refusal({ kind: "person", name: "Pat", weekJson: { mon: 1441 } })) === "Monday: the time must be 0 to 24 hours.");
    ok("a day below 0 is refused, named", (await refusal({ kind: "person", name: "Pat", week: { sat: -1 } })) === "Saturday: the time must be 0 to 24 hours.");
    ok("a day that isn't a number is refused, named", (await refusal({ kind: "person", name: "Pat", weekJson: { sun: "lots" } })) === "Sunday: the time must be 0 to 24 hours.");
    ok("a machine's types that aren't a list are refused", (await refusal({ kind: "machine", name: "Machine A", decorationTypes: "embroidery" })) === "The decoration types aren't readable.");
    ok("a machine's type that isn't a decoration type is refused, named", (await refusal({ kind: "machine", name: "Machine A", decorationTypes: ["embroidery", "laser"] })) === "That isn't a decoration type: laser");
    for (const u of [999, 0, -7, 7.5, "seven"]) ok(`a person linked to user ${JSON.stringify(u)} is refused`, (await refusal({ kind: "person", name: "Pat", userId: u })) === "That user isn't there any more");
    for (const m of [999, 0, "abc"]) ok(`a machine linked to machine ${JSON.stringify(m)} is refused`, (await refusal({ kind: "machine", name: "Machine A", machineId: m })) === "That machine isn't there any more");
    ok("nothing was written by any refusal", one(d1, "SELECT count(*) AS n FROM capacity_resources").n === 0);

    const pat = await lib.saveCapacityResource(d1, { kind: "person", name: "  Pat  ", userId: 7, weekJson: { mon: 480, tue: "450.4", wed: "", thu: null, fri: 0 }, decorationTypes: ["embroidery"], machineId: mA });
    ok("a person is saved, its name trimmed, linked to its user", pat.kind === "person" && pat.name === "Pat" && pat.userId === 7 && pat.userName === "Pat Example");
    ok("its week: minutes rounded, blank days 0, every weekday there", same(pat.weekJson, { ...ZERO_WEEK, mon: 480, tue: 450 }) && pat.minutesPerWeek === 930);
    ok("a person has no decoration types and no machine, whatever was sent", same(pat.decorationTypes, []) && pat.machineId === null && pat.machineName === "");
    ok("it is active, first in order, with the time it was added", pat.active === true && pat.sortOrder === 0 && !Number.isNaN(Date.parse(pat.createdAt)));
    const sam = await lib.saveCapacityResource(d1, { kind: "person", name: "Sam", userId: "8", week: JSON.stringify({ sat: 1440 }), sortOrder: "-2" });
    ok("a week sent as text (as `week`) is read; a whole day is allowed", same(sam.weekJson, { ...ZERO_WEEK, sat: 1440 }));
    ok("a user with no name shows by email; a user id sent as text is taken; the order is a whole number", sam.userName === "sam@example.com" && sam.userId === 8 && sam.sortOrder === -2);
    const nobody = await lib.saveCapacityResource(d1, { kind: "person", name: "Temp help", userId: "" });
    ok("a person with no user and no week: no link, no hours", nobody.userId === null && nobody.userName === "" && nobody.minutesPerWeek === 0 && same(nobody.weekJson, ZERO_WEEK));
    const mac = await lib.saveCapacityResource(d1, { kind: "machine", name: "Machine A", machineId: mA, userId: 7, decorationTypes: ["dtf", "embroidery", "dtf"], weekJson: WEEK, sortOrder: 2 });
    ok("a machine is saved with its types in the registry's order, once each", mac.kind === "machine" && same(mac.decorationTypes, ["embroidery", "dtf"]));
    ok("a machine has no user, whatever was sent", mac.userId === null);
    ok("it shows its machine's name, speed and heads", mac.machineId === mA && mac.machineName === "Machine A" && mac.stitchesPerMinute === 900 && mac.heads === 4);
    const press = await lib.saveCapacityResource(d1, { kind: "machine", name: "Press 1", machineId: String(mB), weekJson: WEEK, sortOrder: 1 });
    ok("a machine with no speed of its own reads null (the default) and one head; no types sent: none", press.stitchesPerMinute === null && press.heads === 1 && same(press.decorationTypes, []));
    const loose = await lib.saveCapacityResource(d1, { kind: "machine", name: "Spare press" });
    ok("a machine not linked to one: no machine, no speed, one head", loose.machineId === null && loose.machineName === "" && loose.stitchesPerMinute === null && loose.heads === 1);
    const list = await lib.listCapacityResources(d1);
    ok("the list: people first, then machines, each by their order then when added", same(list.map(r => r.name), ["Sam", "Pat", "Temp help", "Spare press", "Press 1", "Machine A"]));

    const ch = await lib.saveCapacityResource(d1, { id: pat.id, name: "Pat E." });
    ok("a change keeps what it leaves out: kind, user, week, order", ch.id === pat.id && ch.name === "Pat E." && ch.kind === "person" && ch.userId === 7 && same(ch.weekJson, pat.weekJson) && ch.sortOrder === 0);
    const ch2 = await lib.saveCapacityResource(d1, { id: String(mac.id), weekJson: { mon: 600 } });
    ok("a machine's change keeps its types and machine; a new week replaces the old one whole", same(ch2.decorationTypes, ["embroidery", "dtf"]) && ch2.machineId === mA && same(ch2.weekJson, { ...ZERO_WEEK, mon: 600 }));
    const ch3 = await lib.saveCapacityResource(d1, { id: pat.id, userId: null });
    ok("a person's user can be unlinked", ch3.userId === null);
    const ch4 = await lib.saveCapacityResource(d1, { id: mac.id, decorationTypes: [] });
    ok("a machine's types can be cleared", same(ch4.decorationTypes, []));
    const turned = await lib.saveCapacityResource(d1, { id: mac.id, kind: "person" });
    ok("turning a machine into a person drops its machine and types", turned.kind === "person" && turned.machineId === null && same(turned.decorationTypes, []) &&
      one(d1, `SELECT decorationTypes FROM capacity_resources WHERE id = ${mac.id}`).decorationTypes === "[]");
    ok("a change that would empty the name is refused", (await refusal({ id: pat.id, name: "" })) === "Enter a name (up to 80 characters).");
    ok("exactly 80 characters is allowed", (await refusal({ id: pat.id, name: "y".repeat(80) })) === "accepted");

    const del = await lib.deleteCapacityResource(d1, sam.id);
    ok("deleting answers ok and leaves the row, switched off", same(del, { ok: true }) && one(d1, `SELECT active FROM capacity_resources WHERE id = ${sam.id}`).active === 0);
    ok("the list leaves it out; includeInactive shows it, not active", !(await lib.listCapacityResources(d1)).some(r => r.id === sam.id) &&
      (await lib.listCapacityResources(d1, { includeInactive: true })).find(r => r.id === sam.id).active === false);
    const back = await lib.saveCapacityResource(d1, { id: sam.id });
    ok("saving it again brings it back", back.active === true && (await lib.listCapacityResources(d1)).some(r => r.id === sam.id));
    const gone = await rejects(lib.deleteCapacityResource(d1, 999));
    ok("deleting one that isn't there is refused", !!gone && gone.userFacing && gone.message === "That person or machine isn't there any more.");

    d1._raw.run(`INSERT INTO capacity_resources (kind, name, decorationTypes, weekJson, createdAt) VALUES ('machine', 'Odd', 'not json', '{"mon":5000,"tue":-5,"wed":"x","thu":90.6}', '${T}')`);
    d1._raw.run(`INSERT INTO capacity_resources (kind, name, decorationTypes, weekJson, createdAt) VALUES ('person', 'Odd person', '["embroidery"]', 'not json', '${T}')`);
    const all = await lib.listCapacityResources(d1);
    const odd = all.find(r => r.name === "Odd"), oddP = all.find(r => r.name === "Odd person");
    ok("a stored week is read safely: over a day is a day, below 0 or not a number is 0, rounded", same(odd.weekJson, { ...ZERO_WEEK, mon: 1440, thu: 91 }) && odd.minutesPerWeek === 1531);
    ok("unreadable stored types read as none; a person's stored types are ignored; an unreadable week is all zero", same(odd.decorationTypes, []) && same(oddP.decorationTypes, []) && same(oddP.weekJson, ZERO_WEEK));

    console.log("\n=== Capacity exceptions: one day that differs ===");
    const xr = async (v) => { const e = await rejects(lib.setCapacityException(d1, v)); return e ? (e.userFacing ? e.message : "not user-facing: " + e.message) : "accepted"; };
    ok("nothing set: an empty list", same(await lib.listCapacityExceptions(d1), []));
    for (const r of [999, "abc", undefined]) ok(`a day off for resource ${JSON.stringify(r) || "nothing"} is refused`, (await xr({ resourceId: r, day: "2026-12-24", minutes: 0 })) === "That person or machine isn't there any more.");
    ok("no arguments at all is refused the same way", (await rejects(lib.setCapacityException(d1))).message === "That person or machine isn't there any more.");
    for (const d of ["", "2026-12-32", "2026-02-30", "12/24/2026", "2026-1-5"]) ok(`a day of ${JSON.stringify(d)} is refused: "Pick a day."`, (await xr({ resourceId: pat.id, day: d, minutes: 0 })) === "Pick a day.");
    for (const m of [-1, 1441, "lots"]) ok(`${JSON.stringify(m)} minutes are refused`, (await xr({ resourceId: pat.id, day: "2026-12-24", minutes: m })) === "The time must be 0 to 24 hours.");
    ok("nothing was written by a refusal", one(d1, "SELECT count(*) AS n FROM capacity_exceptions").n === 0);
    const x1 = await lib.setCapacityException(d1, { resourceId: String(pat.id), day: "2026-12-24", minutes: 0, note: "  Holiday  " });
    ok("a day off is saved and answered, its note trimmed", same(x1, { resourceId: pat.id, day: "2026-12-24", minutes: 0, note: "Holiday" }));
    const x2 = await lib.setCapacityException(d1, { resourceId: pat.id, day: "2026-12-24", minutes: "240.6", note: "n".repeat(250) });
    ok("saving the same day again replaces it: minutes rounded, note cut to 200", x2.minutes === 241 && x2.note.length === 200 &&
      one(d1, "SELECT count(*) AS n FROM capacity_exceptions").n === 1);
    await lib.setCapacityException(d1, { resourceId: press.id, day: "2026-12-23", minutes: 1440 });
    await lib.setCapacityException(d1, { resourceId: pat.id, day: "2026-12-31", minutes: 120 });
    await lib.setCapacityException(d1, { resourceId: sam.id, day: "2026-12-24", minutes: 60 });
    await lib.deleteCapacityResource(d1, sam.id);
    ok("a deleted resource keeps its exceptions", one(d1, `SELECT count(*) AS n FROM capacity_exceptions WHERE resourceId = ${sam.id}`).n === 1);
    ok("a deleted (switched off) resource can still be given one", (await xr({ resourceId: sam.id, day: "2026-12-26", minutes: 0 })) === "accepted");
    const ex = await lib.listCapacityExceptions(d1);
    ok("the list: by day, then resource, with every field", same(ex.map(e => [e.day, e.resourceId]), [["2026-12-23", press.id], ["2026-12-24", pat.id], ["2026-12-24", sam.id], ["2026-12-26", sam.id], ["2026-12-31", pat.id]]) &&
      ex.every(e => typeof e.id === "number" && typeof e.minutes === "number" && typeof e.note === "string"));
    ok("from and to are both included", same((await lib.listCapacityExceptions(d1, { from: "2026-12-24", to: "2026-12-26" })).map(e => e.day), ["2026-12-24", "2026-12-24", "2026-12-26"]));
    ok("an unreadable from or to is left out", (await lib.listCapacityExceptions(d1, { from: "soon", to: "2026-13-01" })).length === 5 &&
      (await lib.listCapacityExceptions(d1, { to: "2026-12-23" })).length === 1);
    for (const m of [null, "", undefined]) {
      await lib.setCapacityException(d1, { resourceId: pat.id, day: "2026-12-31", minutes: 30 });
      const r = await lib.setCapacityException(d1, { resourceId: pat.id, day: "2026-12-31", minutes: m });
      ok(`minutes ${JSON.stringify(m) || "left out"}: back to the usual week (the exception is deleted, answered null)`, r === null && !(await lib.listCapacityExceptions(d1, { from: "2026-12-31" })).length);
    }
    ok("clearing a day that had none is fine", (await lib.setCapacityException(d1, { resourceId: pat.id, day: "2027-01-04", minutes: null })) === null);

    console.log("\n=== Before migrations/0122, and errors that aren't about it ===");
    const pre = await migratedDb("0122");
    ok("before 0122 the resource list is empty, not an error", same(await lib.listCapacityResources(pre), []));
    ok("before 0122 the exception list is empty, not an error", same(await lib.listCapacityExceptions(pre), []));
    ok("before 0122 there is no open work to plan (no error)", same(await lib.getCapacityJobs(failing(pre, /FROM order_items i\s+JOIN orders o/, "D1_ERROR: no such column: i.decMadeAt")), []));
    const e1 = await rejects(lib.listCapacityResources(failing(d1, /FROM capacity_resources r LEFT JOIN/, "D1_ERROR: database is locked")));
    ok("any other error reading resources is passed on", !!e1 && /database is locked/.test(e1.message));
    const e2 = await rejects(lib.listCapacityExceptions(failing(d1, /FROM capacity_exceptions/, "D1_ERROR: database is locked")));
    ok("any other error reading exceptions is passed on", !!e2 && /database is locked/.test(e2.message));
  }

  console.log("\n=== Machines: stitches per minute and heads ===");
  {
    const d1 = await migratedDb();
    const refusal = async (v) => { const e = await rejects(lib.saveMachine(d1, v)); return e ? (e.userFacing ? e.message : "not user-facing: " + e.message) : "accepted"; };
    const id = await lib.saveMachine(d1, { name: "Machine A" });
    const m0 = await lib.getMachine(d1, id);
    ok("a machine saved without them has no speed of its own and one head", m0.stitchesPerMinute === null && m0.heads === 1);
    const SPM = "Stitches per minute must be a whole number from 50 to 3,000, or blank.", HEADS = "The heads must be a whole number from 1 to 50.";
    for (const s of [49, 3001, 700.5, "fast"]) ok(`a speed of ${JSON.stringify(s)} is refused`, (await refusal({ id, name: "Machine A", stitchesPerMinute: s })) === SPM);
    for (const h of [0, 51, 1.5, "two"]) ok(`${JSON.stringify(h)} heads are refused`, (await refusal({ id, name: "Machine A", heads: h })) === HEADS);
    ok("a refused new machine is not added", (await refusal({ name: "Machine B", heads: 0 })) === HEADS && one(d1, "SELECT count(*) AS n FROM machines").n === 1);
    await lib.saveMachine(d1, { id, name: "Machine A", stitchesPerMinute: "850", heads: "6" });
    const m1 = await lib.getMachine(d1, id);
    ok("speed and heads are saved (typed as text too)", m1.stitchesPerMinute === 850 && m1.heads === 6);
    await lib.saveMachine(d1, { id, name: "Machine A", needleCount: 15 });
    const m2 = await lib.getMachine(d1, id);
    ok("a save that doesn't send them keeps them", m2.stitchesPerMinute === 850 && m2.heads === 6 && m2.needleCount === 15);
    await lib.saveMachine(d1, { id, name: "Machine A", stitchesPerMinute: "", heads: "" });
    const m3 = await lib.getMachine(d1, id);
    ok("blank speed: back to the default; blank heads: one", m3.stitchesPerMinute === null && m3.heads === 1);
    await lib.saveMachine(d1, { id, name: "Machine A", stitchesPerMinute: 3000, heads: 50 });
    await lib.saveMachine(d1, { id, name: "Machine A", stitchesPerMinute: null, heads: null });
    ok("null speed and heads: the default and one", (await lib.getMachine(d1, id)).stitchesPerMinute === null && (await lib.getMachine(d1, id)).heads === 1);
    const nid = await lib.saveMachine(d1, { name: "Machine B", stitchesPerMinute: 50, heads: 50 });
    ok("a new machine gets them at once; the list shows them", (await lib.listMachines(d1)).find(m => m.id === nid).stitchesPerMinute === 50 && (await lib.listMachines(d1)).find(m => m.id === nid).heads === 50);
  }

  console.log("\n=== A shop's ship date in the cart (showShipEstimate) ===");
  {
    const d1 = await migratedDb();
    await lib.createOrg(d1, { orgId: "school", subdomain: "school", name: "Example School District" });
    await lib.createOrg(d1, { orgId: "club2", subdomain: "club2", name: "Example Club 2", showShipEstimate: true });
    ok("a new shop doesn't show it unless ticked", (await lib.getOrgById(d1, "school")).showShipEstimate === false);
    ok("a new shop created with it ticked shows it", (await lib.getOrgById(d1, "club2")).showShipEstimate === true &&
      one(d1, "SELECT showShipEstimate FROM orgs WHERE orgId = 'club2'").showShipEstimate === 1);
    const base = { subdomain: "club2", name: "Example Club 2" };
    await lib.updateOrg(d1, "club2", base);
    ok("a save that doesn't send it keeps it", (await lib.getOrgById(d1, "club2")).showShipEstimate === true);
    await lib.updateOrg(d1, "club2", { ...base, showShipEstimate: false });
    ok("a save with it unticked turns it off", (await lib.getOrgById(d1, "club2")).showShipEstimate === false);
    await lib.updateOrg(d1, "club2", { ...base, showShipEstimate: 1 });
    ok("a save with it ticked turns it on", (await lib.getOrgById(d1, "club2")).showShipEstimate === true);
    await lib.updateOrg(d1, "club2", { ...base, showShipEstimate: null });
    ok("null counts as unticked (sent, so saved)", (await lib.getOrgById(d1, "club2")).showShipEstimate === false);
  }

  console.log("\n=== getCapacityJobs: the open work as planner jobs ===");
  const EMB = '{"locations":[{"location":"Left chest","kind":"embroidery"}]}';
  const SP = '{"locations":[{"location":"Front","kind":"transfer","decoration":"screenprint"}]}';
  {
    const d1 = await migratedDb();
    d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('school','school','Example School District','${T}','${T}');
      INSERT OR REPLACE INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"America/Chicago"}');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes) VALUES ('polo','club','Polo','Club polo','flat',3000,'${T}','${T}',NULL);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes) VALUES ('cap','club','Cap','Club cap','flat',2000,'${T}','${T}',4.5);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes, decorationType) VALUES ('tee','club','Tee','Club tee','flat',1500,'${T}','${T}',1,'screenprint');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, noDesignNeeded) VALUES ('bag','club','Bag','Club bag','flat',1500,'${T}','${T}',1);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, digital, noDesignNeeded) VALUES ('file','club','File','Club logo file','flat',500,'${T}','${T}',1,1);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes) VALUES ('hat','school','Hat','School hat','flat',2000,'${T}','${T}',2);
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (1,'club','Club crest','${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (2,'club','Club name','${T}','${T}');
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1,'2026-01-01T00:00:00Z','${T}',9999);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1,'2026-06-01T00:00:00Z','${T}',4000);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (2,'2026-06-01T00:00:00Z','${T}',6000);
      INSERT INTO product_designs (orgId, productId, designId, isMain, sortOrder, createdAt) VALUES ('club','cap',1,1,0,'${T}');
      INSERT INTO product_designs (orgId, productId, designId, isMain, sortOrder, createdAt) VALUES ('club','cap',2,0,1,'${T}');
      -- History for the measured average: an old, finished order of polos, 3 timed pieces (4, 6, 8 minutes) and one untimed.
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, completedAt) VALUES ('CLUB-OLD','club','Example Club','pat@example.com','2025-03-01T15:00:00Z',1,'2025-03-10T15:00:00Z');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, manufacturedQty) VALUES (50,'CLUB-OLD','club','polo','Club polo','Polo','M',4,4);
      INSERT INTO production_runs (orgId, orderId, itemId, startedAt, finishedAt, status, createdAt, pieceNo, stepNo, timed) VALUES
        ('club','CLUB-OLD',50,'2025-03-05T15:00:00Z','2025-03-05T15:04:00Z','done','${T}',1,1,1),
        ('club','CLUB-OLD',50,'2025-03-05T16:00:00Z','2025-03-05T16:06:00Z','done','${T}',2,1,1),
        ('club','CLUB-OLD',50,'2025-03-05T17:00:00Z','2025-03-05T17:08:00Z','done','${T}',3,1,1),
        ('club','CLUB-OLD',50,'2025-03-05T18:00:00Z','2025-03-05T18:01:00Z','done','${T}',4,1,0);
      -- Open orders: due dates at the day edges in the business zone, placed at the day edges too.
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate, rushRequested) VALUES ('CLUB-1','club','Example Club','pat@example.com','2026-11-02T05:59:00Z',1,'2026-12-04',1);
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('CLUB-2','club','Example Club','pat@example.com','2026-11-01T06:00:00Z',0,'2026-12-04');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('CLUB-3','club','Example Club','pat@example.com','2026-10-30T12:00:00Z',0);
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paidForWork, dueDate) VALUES ('CLUB-4','club','Example Club','pat@example.com','2026-11-03T12:00:00Z',1,'2026-12-01');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, payOnDelivery, dueDate) VALUES ('CLUB-5','club','Example Club','pat@example.com','2026-11-03T12:00:00Z',1,'2026-12-02');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, net30, poNumber, poAcceptedAt, dueDate) VALUES ('CLUB-6','club','Example Club','pat@example.com','2026-11-03T12:00:00Z',1,'PO-1','${T}','2026-12-03');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, net30, poNumber, dueDate) VALUES ('CLUB-7','club','Example Club','pat@example.com','2026-11-03T12:00:00Z',1,'PO-2','2026-12-03');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('SCH-1','school','Example School District','lee@example.com','2026-11-03T12:00:00Z',1,'2026-12-10');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, manufacturedQty, configJson) VALUES (1,'CLUB-1','club','cap','Club cap','Cap','OS',10,3,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (2,'CLUB-1','club','tee','Club tee','Tee','M',5,'${SP}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson, decMadeAt) VALUES (3,'CLUB-1','club','polo','Club polo','Polo','L',2,
        '{"locations":[{"location":"Left chest","kind":"embroidery"},{"location":"Back","kind":"transfer","decoration":"screenprint"},{"location":"Sleeve","kind":"transfer"}]}','${T}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson, transfersAppliedAt) VALUES (4,'CLUB-1','club','polo','Club polo','Polo','XL',2,
        '{"locations":[{"location":"Left chest","kind":"embroidery"},{"location":"Back","kind":"transfer"}]}','${T}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (5,'CLUB-2','club','polo','Club polo','Polo','M',6,'${EMB}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson, customerOwned) VALUES (6,'CLUB-3','club','bag','Club bag','Bag','OS',3,'',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (7,'CLUB-4','club','tee','Club tee','Tee','S',1,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (8,'CLUB-5','club','tee','Club tee','Tee','S',1,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (9,'CLUB-6','club','tee','Club tee','Tee','S',1,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (10,'CLUB-7','club','tee','Club tee','Tee','S',1,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (11,'SCH-1','school','hat','School hat','Hat','OS',12,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (12,'CLUB-1','club','gone','Old product','Mug','OS',2,'');
      -- Lines that are not work to plan.
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, manufacturedQty, configJson) VALUES (20,'CLUB-1','club','cap','Club cap','Cap','OS',4,4,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, manufacturedQty, configJson) VALUES (21,'CLUB-1','club','cap','Club cap','Cap','OS',2,0,'');
      UPDATE order_items SET cancelDate = '${T}' WHERE id = 21;
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson, fromStock) VALUES (22,'CLUB-1','club','cap','Club cap','Cap','OS',2,'',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (23,'CLUB-1','club','file','Club logo file','File','',1,'');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (24,'CLUB-1','club','__giftcard__','Gift card','Gift card','',1,'');`);
    const skip = (id, set) => d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('${id}','club','Example Club','pat@example.com','2026-11-03T12:00:00Z',1);
      UPDATE orders SET ${set} WHERE orderId = '${id}';
      INSERT INTO order_items (orderId, orgId, productId, name, type, size, qty, configJson) VALUES ('${id}','club','cap','Club cap','Cap','OS',5,'');`);
    skip("CLUB-VOID", `voidedAt = '${T}'`); skip("CLUB-TEST", "isTest = 1"); skip("CLUB-MADE", `manufacturedAt = '${T}'`); skip("CLUB-DONE", `completedAt = '${T}'`);
    skip("CLUB-SHIP", `shippedAt = '${T}'`); skip("CLUB-PICK", `deliveredAt = '${T}'`);

    const jobs = await lib.getCapacityJobs(d1);
    const ids = jobs.map(j => j.id);
    const J = (id) => jobs.find(j => j.id === id);
    ok("void, test, made, completed, shipped and picked-up orders are left out", !jobs.some(j => /^CLUB-(VOID|TEST|MADE|DONE|SHIP|PICK)$/.test(j.orderId)));
    ok("cancelled lines, lines from stock, digital and gift card lines, and lines already made are left out", ![20, 21, 22, 23, 24].some(i => jobs.some(j => j.itemId === i)));
    ok("every other open line is a job, unpaid ones included by default, in every shop", same([...new Set(jobs.map(j => j.itemId))].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
    ok("by due date (none last), then order date, then line", same(ids, ["CLUB-4#7", "CLUB-5#8", "CLUB-6#9", "CLUB-7#10", "CLUB-2#5", "CLUB-1#1", "CLUB-1#2", "CLUB-1#3:embroidery", "CLUB-1#3:dtf", "CLUB-1#4:embroidery", "CLUB-1#12", "SCH-1#11", "CLUB-3#6"]));
    const cap = J("CLUB-1#1");
    ok("a line's job counts what is left to make (10 ordered, 3 made: 7)", cap.qty === 7);
    ok("an embroidered line's stitches: the latest version of each of its designs, added up (4,000 + 6,000)", cap.stitchCount === 10000);
    ok("its product's minutes per piece and its fields", cap.type === "embroidery" && cap.runMinutes === 4.5 && cap.orderId === "CLUB-1" && cap.orgId === "club" && cap.itemId === 1 &&
      cap.dueDate === "2026-12-04" && cap.placedAt === "2026-11-02T05:59:00Z" && cap.rush === true && cap.customerName === "Example Club" && cap.productName === "Club cap" &&
      cap.customerOwned === false && cap.cleared === true && !("skipHandling" in cap));
    ok("no measured history for it: no average", cap.avgRunMinutes === null);
    const polo = J("CLUB-2#5");
    ok("a product with no minutes of its own: null, with its measured average (6 minutes: untimed pieces left out)", polo.runMinutes === null && polo.avgRunMinutes === 6);
    ok("an unpaid order is not cleared", polo.dueDate === "2026-12-04" && polo.cleared === false && polo.rush === false);
    ok("an embroidered line with no stitch counts known: 0 stitches", polo.stitchCount === 0);
    const tee = J("CLUB-1#2");
    ok("a printed line's job has its type, no stitches, no machine speed and one head", tee.type === "screenprint" && tee.stitchCount === 0 && tee.machineSpm === null && tee.heads === 1);
    ok("a line with several types is one job per type still to do, the second carrying skipHandling",
      J("CLUB-1#3:embroidery") && J("CLUB-1#3:dtf") && !J("CLUB-1#3:screenprint") && J("CLUB-1#3:dtf").skipHandling === true && !("skipHandling" in J("CLUB-1#3:embroidery")));
    ok("an embroidered line's screen print marked made is done; its DTF still to do", J("CLUB-1#3:dtf").qty === 2);
    ok("an embroidered line's transfers applied: its DTF is done, the embroidery remains (one job, still named by type)", J("CLUB-1#4:embroidery") && !J("CLUB-1#4:dtf") &&
      jobs.filter(j => j.itemId === 4).length === 1);
    ok("a customer's own garment is planned like any other line, marked", J("CLUB-3#6").customerOwned === true && J("CLUB-3#6").type === "dtf" && J("CLUB-3#6").dueDate === "");
    ok("a line whose product is gone is still planned, under the line's name, as embroidery", J("CLUB-1#12").productName === "Old product" && J("CLUB-1#12").type === "embroidery" && J("CLUB-1#12").runMinutes === null);
    ok("paid for the work, pay on delivery and Net 30 with an accepted PO are cleared; a PO not accepted is not",
      J("CLUB-4#7").cleared && J("CLUB-5#8").cleared && J("CLUB-6#9").cleared && J("CLUB-7#10").cleared === false);
    ok("with no embroidery machine in the calendar: the default speed (null) and one head", cap.machineSpm === null && cap.heads === 1);

    const onlyCleared = await lib.getCapacityJobs(d1, { includeUnpaid: false });
    ok("includeUnpaid false: only cleared orders' lines", onlyCleared.length > 0 && onlyCleared.every(j => j.cleared) && !onlyCleared.some(j => ["CLUB-2", "CLUB-3", "CLUB-7"].includes(j.orderId)));
    const school = await lib.getCapacityJobs(d1, { orgId: "school" });
    ok("one shop's work only", same(school.map(j => j.id), ["SCH-1#11"]) && school[0].runMinutes === 2 && school[0].qty === 12);
    ok("a shop with no open work: no jobs", same(await lib.getCapacityJobs(d1, { orgId: "nobody" }), []));

    const mA = await lib.saveMachine(d1, { name: "Machine A", stitchesPerMinute: 900, heads: 4 });
    const mB = await lib.saveMachine(d1, { name: "Machine B", heads: 2 });
    const mC = await lib.saveMachine(d1, { name: "Press 1", stitchesPerMinute: 1200, heads: 8 });
    const rC = await lib.saveCapacityResource(d1, { kind: "machine", name: "Press 1", machineId: mC, decorationTypes: ["dtf"], sortOrder: 0 });
    const rB = await lib.saveCapacityResource(d1, { kind: "machine", name: "Machine B", machineId: mB, decorationTypes: ["embroidery"], sortOrder: 1 });
    const rA = await lib.saveCapacityResource(d1, { kind: "machine", name: "Machine A", machineId: mA, decorationTypes: ["embroidery", "dtf"], sortOrder: 2 });
    await lib.saveCapacityResource(d1, { kind: "machine", name: "Loose", decorationTypes: ["embroidery"], sortOrder: -5 });
    let j2 = (await lib.getCapacityJobs(d1)).find(j => j.id === "CLUB-1#1");
    ok("the first embroidery machine in the calendar linked to a machine sets speed and heads (Machine B: default speed, 2 heads)", j2.machineSpm === null && j2.heads === 2);
    ok("a machine that doesn't do embroidery, or isn't linked to one, is passed over", rC.sortOrder === 0 && j2.heads !== 8);
    await lib.deleteCapacityResource(d1, rB.id);
    const after = await lib.getCapacityJobs(d1);
    j2 = after.find(j => j.id === "CLUB-1#1");
    ok("a deleted one is passed over too: Machine A's 900 stitches a minute and 4 heads", j2.machineSpm === 900 && j2.heads === 4 && rA.id > 0);
    ok("printed jobs still carry no speed and one head", after.find(j => j.id === "CLUB-1#2").machineSpm === null && after.find(j => j.id === "CLUB-1#3:dtf").heads === 1);
    d1._raw.run(`UPDATE capacity_resources SET decorationTypes = 'not json' WHERE id = ${rA.id}`);
    ok("a resource whose stored types are unreadable is passed over (no error)", (await lib.getCapacityJobs(d1)).find(j => j.id === "CLUB-1#1").heads === 1);
    ok("an error looking up the machine: the default speed and one head", (await lib.getCapacityJobs(failing(d1, /JOIN machines m ON m.id = r.machineId/, "D1_ERROR: boom"))).find(j => j.id === "CLUB-1#1").heads === 1);

    // A customer's own design, digitized for the line (its order design's stitches).
    d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('CLUB-8','club','Example Club','pat@example.com','2026-11-04T12:00:00Z',1);
      UPDATE orders SET dueDate = '2027-01-15T23:30:00' WHERE orderId = 'CLUB-8';
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (30,'CLUB-8','club','polo','Club polo','Polo','M',2,'{"plain":true,"locations":[{"location":"Front","kind":"embroidery","custom":true}]}');
      INSERT INTO order_item_designs (itemId, uploadedAt, createdAt, location, stitchCount) VALUES (30,'2026-11-05T00:00:00Z','${T}','Front',5500);`);
    const own = (await lib.getCapacityJobs(d1)).find(j => j.id === "CLUB-8#30");
    ok("a customer's own design counts its order design's stitches", own.stitchCount === 5500);
    ok("a due date stored with a time is read as its day", own.dueDate === "2027-01-15");
    ok("before stitch counts were kept (0071): 0 stitches, no error", (await lib.getCapacityJobs(failing(d1, /SELECT id, stitchCount FROM/, "D1_ERROR: no such column: stitchCount"))).find(j => j.id === "CLUB-1#1").stitchCount === 0);
    ok("before the hooping tables: 0 stitches, no error", (await lib.getCapacityJobs(failing(d1, /FROM product_designs pd WHERE EXISTS/, "D1_ERROR: no such table: product_designs"))).find(j => j.id === "CLUB-1#1").stitchCount === 0);
    const e3 = await rejects(lib.getCapacityJobs(failing(d1, /FROM product_designs pd WHERE EXISTS/, "D1_ERROR: database is locked")));
    ok("any other error working out stitches is passed on", !!e3 && /locked/.test(e3.message));
    const e4 = await rejects(lib.getCapacityJobs(failing(d1, /FROM order_items i\s+JOIN orders o/, "D1_ERROR: database is locked")));
    ok("any other error reading the work is passed on", !!e4 && /locked/.test(e4.message));
  }

  console.log("\n=== getShipEstimateInputs: the cart as planner jobs ===");
  {
    const d1 = await migratedDb();
    d1._raw.exec(`INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes) VALUES ('cap','club','Cap','Club cap','flat',2000,'${T}','${T}',4.5);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, runMinutes, decorationType) VALUES ('tee','club','Tee','Club tee','flat',1500,'${T}','${T}',1,'screenprint');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, configurable) VALUES ('hood','club','Hoodie','Club hoodie','flat',4000,'${T}','${T}',1);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, noDesignNeeded, noBlankNeeded) VALUES ('patch','club','Patch','Club patch','flat',500,'${T}','${T}',1,1);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, digital, noDesignNeeded) VALUES ('file','club','File','Club logo file','flat',500,'${T}','${T}',1,1);
      INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('school','school','Example School District','${T}','${T}');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('other','school','Cap','School cap','flat',2000,'${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (1,'club','Club crest','${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (2,'club','Club name','${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (3,'club','Polo crest','${T}','${T}');
      INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (4,'club','Mascot','${T}','${T}');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt, designId) VALUES ('polo','club','Polo','Club polo','flat',3000,'${T}','${T}',3);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1,'2026-01-01T00:00:00Z','${T}',9999);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (1,'2026-06-01T00:00:00Z','${T}',4000);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (2,'2026-06-01T00:00:00Z','${T}',6000);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (3,'2026-06-01T00:00:00Z','${T}',3000);
      INSERT INTO design_versions (designId, uploadedAt, createdAt, stitchCount) VALUES (4,'2026-06-01T00:00:00Z','${T}',2500);
      INSERT INTO product_designs (orgId, productId, designId, isMain, sortOrder, createdAt) VALUES ('club','cap',1,1,0,'${T}');
      INSERT INTO product_designs (orgId, productId, designId, isMain, sortOrder, createdAt) VALUES ('club','cap',2,0,1,'${T}');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, completedAt) VALUES ('CLUB-OLD','club','Example Club','pat@example.com','2025-03-01T15:00:00Z',1,'2025-03-10T15:00:00Z');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, manufacturedQty) VALUES (50,'CLUB-OLD','club','tee','Club tee','Tee','M',2,2);
      INSERT INTO production_runs (orgId, orderId, itemId, startedAt, finishedAt, status, createdAt, pieceNo, stepNo, timed) VALUES
        ('club','CLUB-OLD',50,'2025-03-05T15:00:00Z','2025-03-05T15:03:00Z','done','${T}',1,1,1),
        ('club','CLUB-OLD',50,'2025-03-05T16:00:00Z','2025-03-05T16:05:00Z','done','${T}',2,1,1);`);
    const est = (items) => lib.getShipEstimateInputs(d1, "club", items);
    ok("no items, or items that aren't a list: no jobs, no blanks to buy", same(await est([]), { cartJobs: [], needsBlanks: false, blankLeads: [], buys: [], known: 0 }) && same(await est(null), { cartJobs: [], needsBlanks: false, blankLeads: [], buys: [], known: 0 }) &&
      same(await est("cap"), { cartJobs: [], needsBlanks: false, blankLeads: [], buys: [], known: 0 }));
    const left = await est([{ productId: "nothing", qty: 1, size: "M" }, { productId: "file", qty: 1 }, { productId: "__giftcard__", qty: 1 }, { productId: "other", qty: 1, size: "M" },
      { productId: "cap", qty: 0 }, { productId: "cap", qty: 10001 }, { productId: "cap", qty: 2.5 }, { productId: 5, qty: 1 }, { qty: 1 }, null, { productId: "cap", qty: "many" }]);
    ok("unknown, digital, gift card and other shops' products, and quantities outside 1–10,000 or not whole, are left out", same(left, { cartJobs: [], needsBlanks: false, blankLeads: [], buys: [], known: 0 }));
    const r = await est([{ productId: "cap", qty: 10000, size: "OS" }, { productId: "tee", qty: "3", config: { size: "M" } }]);
    const [c, t] = r.cartJobs;
    ok("a cap: one embroidery job of the cart, numbered, at the quantity (10,000 is allowed)", c.id === "cart#1" && c.orderId === "cart" && c.itemId === 1 && c.qty === 10000 && c.type === "embroidery");
    ok("its stitches: the latest version of each of its designs, added up", c.stitchCount === 10000);
    ok("its minutes per piece, no measured average, no due or order date", c.runMinutes === 4.5 && c.avgRunMinutes === null && c.dueDate === "" && c.placedAt === "");
    ok("no embroidery machine in the calendar: the default speed and one head", c.machineSpm === null && c.heads === 1);
    ok("a quantity typed as text is taken; a printed product: its type, measured average (4 minutes), no stitches or speed",
      t.id === "cart#2" && t.qty === 3 && t.type === "screenprint" && t.avgRunMinutes === 4 && t.runMinutes === 1 && t.stitchCount === 0 && t.machineSpm === null && t.heads === 1);
    ok("nothing linked to a blank: blanks are assumed to be bought", r.needsBlanks === true);
    const pol = await est([{ productId: "polo", qty: 2, size: "M" }]);
    ok("a product with only its main design (no design list): that design's latest stitches", pol.cartJobs[0].stitchCount === 3000 && pol.cartJobs[0].type === "embroidery");
    const hood = await est([{ productId: "hood", qty: 2, config: { size: "L", locations: [{ location: "Front", kind: "embroidery", designId: 4 }, { location: "Back", kind: "transfer", decoration: "dtg" },
      { location: "Sleeve", kind: "embroidery", designId: "x" }] } }]);
    ok("a configured line: one job per type, the second carrying skipHandling", same(hood.cartJobs.map(j => j.id), ["cart#1:embroidery", "cart#1:dtg"]) && hood.cartJobs[1].skipHandling === true &&
      !("skipHandling" in hood.cartJobs[0]));
    ok("the customer's embroidery picks add their designs' stitches (a pick with no design adds none)", hood.cartJobs[0].stitchCount === 2500 && hood.cartJobs[1].stitchCount === 0);
    const two = await est([{ productId: "hood", qty: 1, config: { locations: [{ location: "Front", kind: "embroidery", designId: 4 }, { location: "Back", kind: "transfer" }] } }, { productId: "tee", qty: 1 }]);
    ok("the next line after a line of two types is numbered after its jobs", same(two.cartJobs.map(j => j.id), ["cart#1:embroidery", "cart#1:dtf", "cart#3"]));
    const many = await est(Array.from({ length: 120 }, () => ({ productId: "tee", qty: 1 })));
    ok("at most 100 items are looked at", many.cartJobs.length === 100);

    const mA = await lib.saveMachine(d1, { name: "Machine A", stitchesPerMinute: 900, heads: 4 });
    await lib.saveCapacityResource(d1, { kind: "machine", name: "Machine A", machineId: mA, decorationTypes: ["embroidery"] });
    const withM = await est([{ productId: "cap", qty: 1, size: "OS" }, { productId: "tee", qty: 1 }]);
    ok("with an embroidery machine in the calendar: its speed and heads for embroidery only", withM.cartJobs[0].machineSpm === 900 && withM.cartJobs[0].heads === 4 &&
      withM.cartJobs[1].machineSpm === null && withM.cartJobs[1].heads === 1);
    ok("an older database with no design counts: no stitches, no error", (await lib.getShipEstimateInputs(failing(d1, /FROM product_designs pd WHERE pd.orgId/, "D1_ERROR: no such table"), "club", [{ productId: "cap", qty: 1 }])).cartJobs[0].stitchCount === 0);

    console.log("\n=== getShipEstimateInputs: must blanks be bought? ===");
    d1._raw.exec(`INSERT INTO blanks (id, name, createdAt, updatedAt) VALUES (1,'Example cap blank','${T}','${T}');
      INSERT INTO blank_sizes (blankId, color, size, quantity) VALUES (1,'','OS',20);
      INSERT INTO blank_sizes (blankId, color, size, quantity) VALUES (1,'Navy','L',5);
      INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club','cap','','OS',1,'','OS');
      INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club','hood','Navy','L',1,'Navy','L');`);
    ok("a product that needs no blank never asks for one", (await est([{ productId: "patch", qty: 500 }])).needsBlanks === false);
    ok("a line with no size: unsure, so blanks are bought", (await est([{ productId: "cap", qty: 1 }])).needsBlanks === true);
    ok("stock covers it (20 on hand, 20 wanted): no blanks to buy", (await est([{ productId: "cap", qty: 20, size: "OS" }])).needsBlanks === false);
    ok("one more than stock: blanks are bought", (await est([{ productId: "cap", qty: 21, size: "OS" }])).needsBlanks === true);
    ok("two cart lines on the same blank are added up", (await est([{ productId: "cap", qty: 12, size: "OS" }, { productId: "cap", qty: 9, config: { size: "OS" } }])).needsBlanks === true);
    ok("the garment color picks the link (Navy L: 5 on hand)", (await est([{ productId: "hood", qty: 5, config: { size: "L", garmentColor: "Navy" } }])).needsBlanks === false &&
      (await est([{ productId: "hood", qty: 6, config: { size: "L", garmentColor: "Navy" } }])).needsBlanks === true &&
      (await est([{ productId: "hood", qty: 1, config: { size: "L", garmentColor: "Red" } }])).needsBlanks === true);
    d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('CLUB-1','club','Example Club','pat@example.com','2026-11-02T12:00:00Z',0);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, manufacturedQty, configJson) VALUES (1,'CLUB-1','club','cap','Club cap','Cap','OS',8,3,'');`);
    ok("an unpaid order takes nothing out of the free stock", (await est([{ productId: "cap", qty: 20, size: "OS" }])).needsBlanks === false);
    d1._raw.run("UPDATE orders SET paid = 1 WHERE orderId = 'CLUB-1'");
    ok("paid orders take their unmade pieces out of the free stock (20 − 5 = 15)", (await est([{ productId: "cap", qty: 15, size: "OS" }])).needsBlanks === false &&
      (await est([{ productId: "cap", qty: 16, size: "OS" }])).needsBlanks === true);
    d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, blankOrderedAt) VALUES ('CLUB-2','club','Example Club','pat@example.com','2026-11-02T12:00:00Z',1,'${T}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (2,'CLUB-2','club','cap','Club cap','Cap','OS',10,'');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, voidedAt) VALUES ('CLUB-3','club','Example Club','pat@example.com','2026-11-02T12:00:00Z',1,'${T}');
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (3,'CLUB-3','club','cap','Club cap','Cap','OS',10,'');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, isTest) VALUES ('CLUB-4','club','Example Club','pat@example.com','2026-11-02T12:00:00Z',1,1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson) VALUES (4,'CLUB-4','club','cap','Club cap','Cap','OS',10,'');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('CLUB-5','club','Example Club','pat@example.com','2026-11-02T12:00:00Z',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson, fromStock) VALUES (5,'CLUB-5','club','cap','Club cap','Cap','OS',10,'',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson, customerOwned) VALUES (6,'CLUB-5','club','cap','Club cap','Cap','OS',10,'',1);
      INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, configJson, cancelDate) VALUES (7,'CLUB-5','club','cap','Club cap','Cap','OS',10,'','${T}');`);
    ok("orders whose blanks are on order, void or test orders, and lines from stock, customer-owned or cancelled take none", (await est([{ productId: "cap", qty: 15, size: "OS" }])).needsBlanks === false);
    d1._raw.run(`UPDATE orders SET blankReceivedAt = '${T}' WHERE orderId = 'CLUB-2'`);
    ok("once those blanks are received, the order takes them from stock", (await est([{ productId: "cap", qty: 6, size: "OS" }])).needsBlanks === true &&
      (await est([{ productId: "cap", qty: 5, size: "OS" }])).needsBlanks === false);
    ok("a linked size with no stock row: blanks are bought", (d1._raw.run("DELETE FROM blank_sizes WHERE color = 'Navy'"), (await est([{ productId: "hood", qty: 1, config: { size: "L", garmentColor: "Navy" } }])).needsBlanks === true));
    ok("an error reading the links: unsure, so blanks are bought", (await lib.getShipEstimateInputs(failing(d1, /FROM product_blank_links l LEFT JOIN blanks/, "D1_ERROR: boom"), "club", [{ productId: "cap", qty: 1, size: "OS" }])).needsBlanks === true);
    ok("nothing about other orders is answered", same(Object.keys(await est([{ productId: "cap", qty: 1, size: "OS" }])), ["cartJobs", "needsBlanks", "blankLeads", "buys", "known"]));

    console.log("\n=== getShipEstimateInputs: each vendor's own shipping time (migrations/0131) ===");
    d1._raw.exec(`INSERT INTO vendors (id, name, forBlanks, createdAt, updatedAt, leadDays) VALUES (1,'Example Blanks Co',1,'${T}','${T}',7);
      INSERT INTO vendors (id, name, forBlanks, createdAt, updatedAt) VALUES (2,'Example Hats Co',1,'${T}','${T}');
      INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (2,'Example tee blank','Example Blanks Co','${T}','${T}');
      INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (3,'Example hat blank','Example Hats Co','${T}','${T}');
      INSERT INTO blank_sizes (blankId, color, size, quantity) VALUES (2,'','M',0);
      INSERT INTO blank_sizes (blankId, color, size, quantity) VALUES (3,'','OS',0);
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('tee2','club','Tee','Club tee two','flat',1500,'${T}','${T}');
      INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('hat2','club','Cap','Club hat two','flat',1500,'${T}','${T}');
      INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club','tee2','','M',2,'','M');
      INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club','hat2','','OS',3,'','OS');`);
    ok("blanks from a vendor with its own time: that time", same((await est([{ productId: "tee2", qty: 1, size: "M" }])).blankLeads, [7]));
    ok("a vendor with no time of its own: null (the default)", same((await est([{ productId: "hat2", qty: 1, size: "OS" }])).blankLeads, [null]));
    const both = await est([{ productId: "tee2", qty: 1, size: "M" }, { productId: "hat2", qty: 1, size: "OS" }, { productId: "cap", qty: 1 }]);
    ok("every blank to buy is listed, a line with no size as the default too", both.needsBlanks === true && both.blankLeads.length === 3 && both.blankLeads.includes(7) &&
      both.blankLeads.filter(x => x === null).length === 2);
    ok("blanks in stock list no vendor", same((await est([{ productId: "cap", qty: 1, size: "OS" }])).blankLeads, []));
    ok("the slowest vendor sets the wait; a vendor without a time counts as the default", lib.slowestBlankLead([7, null], 5) === 7 && lib.slowestBlankLead([3, null], 5) === 5 &&
      lib.slowestBlankLead([], 5) === null && lib.slowestBlankLead(null, 5) === null);
    ok("an older database without vendor times: the default, no error", same((await lib.getShipEstimateInputs(failing(d1, /FROM vendors/, "D1_ERROR: no such column: leadDays"), "club", [{ productId: "tee2", qty: 1, size: "M" }])).blankLeads, [null]));
    d1._raw.exec("DELETE FROM product_blank_links WHERE productId IN ('tee2','hat2'); DELETE FROM products WHERE productId IN ('tee2','hat2');");

    console.log("\n=== getShipEstimateInputs reads the published shop ===");
    await lib.publishShop(d1, "club", "pat@example.com");
    d1._raw.run("UPDATE products SET digital = 1, runMinutes = 99 WHERE orgId = 'club' AND productId = 'tee'");
    d1._raw.run(`INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('draft','club','Cap','Draft cap','flat',2000,'${T}','${T}')`);
    const pub = await est([{ productId: "tee", qty: 1 }, { productId: "draft", qty: 1, size: "OS" }]);
    ok("a published product is planned as published, not as edited since", pub.cartJobs.length === 1 && pub.cartJobs[0].type === "screenprint" && pub.cartJobs[0].runMinutes === 1);
    ok("a product added since publishing isn't in the shop yet", !pub.cartJobs.some(j => j.itemId === 2));
  }

  console.log("\n=== migrations/0131: vendor shipping times and a shop's set delivery dates ===");
  {
    for (const [label, d1] of [["migrated", await migratedDb()], ["schema.sql", await schemaDb()]]) {
      ok(`${label}: vendors.leadDays is a nullable whole number`, !!col(d1, "vendors", "leadDays") && col(d1, "vendors", "leadDays").type === "INTEGER" && !col(d1, "vendors", "leadDays").notnull);
      ok(`${label}: orgs.deliveryJson, orders.deliveryDate and deliveryLabel default to ''`, ["orgs.deliveryJson", "orders.deliveryDate", "orders.deliveryLabel"].every(k => {
        const [t, c] = k.split("."), x = col(d1, t, c); return x && x.type === "TEXT" && x.notnull === 1 && x.dflt_value === "''"; }));
      d1._raw.run(`INSERT INTO vendors (id, name, createdAt, updatedAt) VALUES (9,'Example Vendor','${T}','${T}')`);
      ok(`${label}: a vendor's shipping time is 0 to 60 business days, or none`, refused(d1, "UPDATE vendors SET leadDays = 61") && refused(d1, "UPDATE vendors SET leadDays = -1") &&
        allowed(d1, "UPDATE vendors SET leadDays = 60") && allowed(d1, "UPDATE vendors SET leadDays = NULL"));
    }
    const d1 = await migratedDb();
    const v = (await lib.saveVendor(d1, { name: "Example Vendor", forBlanks: true, leadDays: "7" })).vendor;
    ok("a new vendor keeps its shipping time", v.leadDays === 7 && (await lib.listVendors(d1))[0].leadDays === 7);
    const kept = (await lib.saveVendor(d1, { id: v.id, name: "Example Vendor", forBlanks: true })).vendor;
    ok("a save that doesn't send it keeps the time", kept.leadDays === 7);
    ok("an empty time means the default (none of its own)", (await lib.saveVendor(d1, { id: v.id, name: "Example Vendor", leadDays: "" })).vendor.leadDays === null);
    const tooLong = await rejects(lib.saveVendor(d1, { id: v.id, name: "Example Vendor", leadDays: 61 }));
    ok("more than 60 business days is refused in plain words", tooLong && tooLong.userFacing && /Shipping time/.test(tooLong.message));
    const half = await rejects(lib.saveVendor(d1, { id: v.id, name: "Example Vendor", leadDays: 2.5 }));
    ok("a part day is refused", half && /whole number/.test(half.message));
    const old = await migratedDb("0131");
    const oldV = await lib.saveVendor(old, { name: "Example Vendor", leadDays: 4 });
    ok("before migrations/0131 a vendor still saves, with no time of its own", oldV.vendor.name === "Example Vendor" && oldV.vendor.leadDays === null);

    const json = JSON.stringify({ mode: "dates", rules: [{ kind: "monthly", nth: 1, weekday: "mon" }], label: "meeting" });
    const base = { subdomain: "club", name: "Example Club", ready: false, shippingEnabled: false };
    await lib.updateOrg(d1, "club", { ...base, deliveryJson: json });
    ok("a shop's set delivery dates are saved and read back", same((await lib.getOrgById(d1, "club")).deliveryDates, JSON.parse(json)));
    await lib.updateOrg(d1, "club", { ...base });
    ok("a save that doesn't send them keeps them", (await lib.getOrgById(d1, "club")).deliveryDates.label === "meeting");
    await lib.updateOrg(d1, "club", { ...base, deliveryJson: "" });
    ok("'' goes back to shipping", (await lib.getOrgById(d1, "club")).deliveryDates === null);
    await lib.createOrg(d1, { orgId: "group", subdomain: "group", name: "Example Group", deliveryJson: json });
    ok("a new shop can start with set delivery dates", (await lib.getOrgById(d1, "group")).deliveryDates.mode === "dates");
    await lib.updateOrg(old, "club", { ...base, deliveryJson: json });
    ok("before migrations/0131 a shop still saves (and ships as before)", (await lib.getOrgById(old, "club")).deliveryDates === null);
  }

  finished = true;
})();
