const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// db.js runDatabase: a short run's view of the database. It counts the queries (Cloudflare's Free plan allows one run
// 50; a batch is one), reads the saved settings once, and sends reads asked for together as one batch.
(async () => {
  const { runDatabase, workersQueryLimit } = await import("./functions/_lib/db.js");
  const d1 = await createD1();
  d1._raw.exec("CREATE TABLE global_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); INSERT INTO t (a) VALUES ('x'), ('y');");
  d1._raw.run("INSERT INTO global_settings VALUES ('one', '1'), ('two', '2'), ('long', ?)", ["z".repeat(20001)]);
  const get = (db, key) => db.prepare("SELECT value FROM global_settings WHERE key = ?").bind(key).first();

  console.log("=== Settings ===");
  const db = runDatabase(d1, { max: 50 });
  ok("two settings and one that isn't there: one query", (await get(db, "one")).value === "1" && (await db.prepare("SELECT value FROM global_settings WHERE key='two'").first()).value === "2" && await get(db, "none") === null && db.queriesUsed() === 1);
  ok("a very long one is read on its own", (await get(db, "long")).value.length === 20001 && db.queriesUsed() === 2);
  await db.prepare("INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, ?)").bind("one", "11").run();
  await db.prepare("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('two', ?)").bind("22").run();
  ok("one the run saves is right afterwards, without asking again", (await get(db, "one")).value === "11" && (await get(db, "two")).value === "22" && db.queriesUsed() === 4);
  await db.prepare("DELETE FROM global_settings WHERE key = ?").bind("one").run();
  ok("after any other change they're read again", await get(db, "one") === null && db.queriesUsed() === 6);
  await db.batch([db.prepare("INSERT INTO global_settings VALUES ('three', '3')")]);
  ok("…a batch's too", (await get(db, "three")).value === "3");
  const none = runDatabase(await createD1());
  let threw = ""; try { await get(none, "one"); } catch (e) { threw = e.message; }
  ok("no settings table: the same error as without it", /no such table: global_settings/.test(threw));

  console.log("=== Reads asked for together ===");
  const b = runDatabase(d1, { max: 5 });
  const [all, first, col, info] = await Promise.all([b.prepare("SELECT a FROM t ORDER BY id").all(), b.prepare("SELECT a FROM t WHERE id = ?").bind(2).first(), b.prepare("SELECT a FROM t WHERE id = 1").first("a"), b.prepare("PRAGMA table_info(t)").all()]);
  ok("four reads, one query, each with its own answer", all.results.length === 2 && first.a === "y" && col === "x" && info.results.length === 2 && b.queriesUsed() === 1 && b.queriesLeft() === 4);
  const [good, bad] = await Promise.all([b.prepare("SELECT a FROM t WHERE id = 1").first(), b.prepare("SELECT nope FROM t").all().catch(e => e.message)]);
  ok("one that fails doesn't take the others with it", good.a === "x" && /no such column/.test(bad));
  ok("a row that isn't there is null", await b.prepare("SELECT a FROM t WHERE id = 99").first() === null);
  const r = await b.prepare("INSERT INTO t (a) VALUES (?) RETURNING id").bind("z").all();
  ok("a change goes at once and gives back its rows", r.results[0].id === 3 && d1.q("SELECT count(*) AS n FROM t")[0].n === 3);

  console.log("=== Which plan ===");
  ok("50 a run unless WORKERS_PLAN says paid; no limit in the desktop program", workersQueryLimit({}) === 50 && workersQueryLimit({ WORKERS_PLAN: "free" }) === 50 && workersQueryLimit({ WORKERS_PLAN: " Paid " }) === 1000 && workersQueryLimit({ EDITION: "desktop" }) === Infinity);
  ok("wrapping twice counts once; no database stays none", runDatabase(b) === b && runDatabase(null) === null);
})().catch((e) => { console.log(e); process.exitCode = 1; });
