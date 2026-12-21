const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { countD1, startWorker } = require("./testlib/query-count.js");
const { budgetShop } = require("./testlib/budget-shop.js");
const fs = require("fs");

// The query counter the budget tests use, and the view of the database each request gets (db.js runDatabase): settings
// read once a request, always as last saved; nothing kept for the next request except which columns the database has.
(async () => {
  const d1 = await createD1();
  d1._raw.exec(fs.readFileSync(__dirname + "/schema.sql", "utf8"));
  const db = await import("./functions/_lib/db.js");

  console.log("=== The counter ===");
  const c = countD1(d1);
  await c.prepare("SELECT 1 AS x").first();
  await c.prepare("SELECT ? AS x").bind(2).all();
  await c.batch([c.prepare("SELECT 1"), c.prepare("SELECT 2"), c.prepare("SELECT 3")]);
  ok("a batch is one query, its statements are counted too", c.counts.trips === 3 && c.counts.statements === 5);
  ok("the log says which query each statement was in", c.counts.log.join(" / ") === "1: SELECT 1 AS x / 2: SELECT ? AS x / 3: SELECT 1 / 3: SELECT 2 / 3: SELECT 3");
  c.resetCounts();
  ok("it starts again from nothing", c.counts.trips === 0 && c.counts.log.length === 0);

  console.log("\n=== One request's view ===");
  const value = (v) => v.prepare("SELECT value FROM global_settings WHERE key = ?").bind("aThing").first();
  await db.setSettingRaw(d1, "aThing", "one");
  c.resetCounts();
  let view = db.runDatabase(c);
  ok("read twice, asked once", (await value(view)).value === "one" && (await value(view)).value === "one" && c.counts.trips === 1);
  const writes = {
    "INSERT OR REPLACE": () => view.prepare("INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, ?)").bind("aThing", "v1").run(),
    "an upsert": () => view.prepare("INSERT INTO global_settings (key, value) VALUES ('aThing', 'v2') ON CONFLICT(key) DO UPDATE SET value = 'v2'").run(),
    "an UPDATE that adds to it": () => view.prepare("UPDATE global_settings SET value = value || '3' WHERE key = 'aThing'").run(),
    "a statement in a batch": () => view.batch([view.prepare("UPDATE global_settings SET value = ? WHERE key = 'aThing'").bind("v4")]),
    "an UPDATE … RETURNING read as a row": () => view.prepare("UPDATE global_settings SET value = 'v5' WHERE key = 'aThing' RETURNING value").first(),
  };
  for (const [how, write] of Object.entries(writes)) {
    await value(view); await write();
    ok(`saved by ${how}, the same request reads the new value`, (await value(view)).value === d1.q("SELECT value FROM global_settings WHERE key = 'aThing'")[0].value);
  }
  await view.prepare("DELETE FROM global_settings WHERE key = 'aThing'").run();
  ok("deleted, it reads as not saved", (await value(view)) === null);
  await db.setSettingRaw(d1, "aThing", "mine");
  view = db.runDatabase(c); await value(view);
  await db.setSettingRaw(d1, "aThing", "someone else's");
  ok("a save starts by letting go of what was read", (await value(view)).value === "mine" && (view.forgetSettings(), (await value(view)).value === "someone else's"));
  ok("another request reads it for itself", (await value(db.runDatabase(c))).value === "someone else's");

  console.log("\n=== Through the Worker ===");
  const S = await budgetShop();
  await S.admin({ action: "getOrders", org: "club" });
  // Between this request finding the settings and saving some, another person saves theirs.
  const seen = { ...S.env.DB };
  let other = false;
  S.env.DB = { ...seen, prepare: (sql) => {
    if (!other && /FROM admin_sessions/.test(sql)) { other = true; S.d1.q("UPDATE global_settings SET value = json_set(value, '$.shipSurchargeCents', 175) WHERE key = 'pricing'"); }
    return seen.prepare(sql);
  } };
  const r = await S.admin({ action: "updatePricingSettings", pricing: { cardPct: 2.9, cardFixed: 0.3, supplies: 0, targetHourly: 40 } }, { warm: true });
  const pricing = await S.db.getPricingSettings(S.d1);
  ok("two people saving Pricing at once: the other's change is kept", other && r.status === 200 && pricing.shipSurchargeCents === 175 && pricing.targetHourlyCents === 4000);

  const src = fs.readFileSync(__dirname + "/src/worker.js", "utf8");
  ok("the desktop version's database is left as it is", /if \(env && env\.DB && !isDesktopEdition\(env\)\) env = \{ \.\.\.env, DB: runDatabase\(env\.DB, \{ max: workersQueryLimit\(env\) - 5 \}\) \}/.test(src));

  const w = await startWorker();
  S.env.DB = countD1(S.d1);
  const get = () => w.send(S.env, S.shopUrl + "/api/orders", { body: { action: "largeOrderDiscount", orgId: "club", items: S.cart(20) } });
  const first = await get(), second = await get();
  ok(`what the first request learned about the database's columns is kept for the next (${first.trips}, then ${second.trips})`,
    first.log.some(l => /LIMIT 0/.test(l)) && !second.log.some(l => /LIMIT 0/.test(l)) && second.trips < first.trips);
  ok("…its settings are not", second.log.some(l => /FROM global_settings$/.test(l)));
})().catch((e) => { console.error(e); process.exit(1); });
