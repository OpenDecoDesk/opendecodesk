process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const V = require("./testlib/varied-orders");
const { shopOrigin } = require("./testlib/hosts.js");

// The cart's soonest ship date (orders.js estimateShipDate) plans after the work already cleared to start. It now asks
// the database for that work alone, instead of reading every unpaid order's lines and leaving them out. Same answers.
// Real SQL (sql.js), db.js, capacity.js and orders.js; invented data.
const { read, strip } = V;
const ordersSrc = strip(read("functions/api/orders.js"));
const load = (orders) => new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test'; const adminUser = () => null;\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { north: 'north' }, orgs: {} });\n" +
  "const post = (function(){\n" + strip(read("functions/_lib/capacity.js")) + "\n" + orders + "\nreturn onRequestPost; })();\n" +
  "return { post, getCapacityJobs };")();
const oldSrc = ordersSrc.replace("getCapacityJobs(env.DB, { includeUnpaid: false, lookups,", "getCapacityJobs(env.DB, { lookups,")
  .replace("planCapacity({ jobs: jobs || [], resources: active", "planCapacity({ jobs: (jobs || []).filter(j => j.cleared !== false), resources: active");

(async () => {
  const now = load(ordersSrc), old = load(oldSrc);
  const d1 = await V.migrated();
  await V.seedVaried(d1, { orders: 260 });
  d1._raw.exec(`UPDATE orgs SET showShipEstimate = 1; UPDATE products SET visible = 1, pricingMode = 'flat', decorationType = 'embroidery';
    INSERT INTO global_settings (key, value) VALUES ('features', '{"scheduling":true}');
    INSERT INTO capacity_resources (kind, name, weekJson, createdAt) VALUES ('person', 'Pat', '{"mon":480,"tue":480,"wed":480,"thu":480,"fri":480}', 't');
    INSERT INTO capacity_resources (kind, name, weekJson, decorationTypes, createdAt) VALUES ('machine', 'Machine 1', '{"mon":480,"tue":480,"wed":480,"thu":480,"fri":480}', '["embroidery","dtf"]', 't');`);

  console.log("=== The work it plans after ===");
  const all = await now.getCapacityJobs(d1, {}), paid = await now.getCapacityJobs(d1, { includeUnpaid: false });
  ok("the queue has both cleared and unpaid work", paid.length > 5 && all.length > paid.length + 5);
  ok("asking for the cleared work gives exactly what was kept of all of it, in the same order", JSON.stringify(paid) === JSON.stringify(all.filter(j => j.cleared !== false)));

  console.log("=== The date shown ===");
  const ask = async (L, items) => {
    // A new env.DB each time: the plan is kept for a minute per database.
    const w = V.watch(d1);
    const res = await L.post({ env: { DB: w, SIGNING_SECRET: "s", TIMEZONE: "America/New_York" }, waitUntil: () => {},
      request: { url: shopOrigin("north") + "/api/orders", json: async () => ({ action: "estimateShipDate", items }), headers: { get: () => null } } });
    return { body: JSON.parse(await res.text()), log: w.log };
  };
  const days = new Set();
  let same = true, some = true;
  for (const items of [[{ productId: "p0", qty: 1, size: "M" }], [{ productId: "p1", qty: 400, size: "L" }], [{ productId: "p6", qty: 30, size: "S" }, { productId: "p10", qty: 12 }]]) {
    const a = await ask(now, items), b = await ask(old, items);
    if (JSON.stringify(a.body) !== JSON.stringify(b.body)) same = false;
    if (!a.body.ok || !a.body.shipDay) { some = false; console.log("  " + JSON.stringify(a.body)); }
    days.add(a.body.shipDay);
  }
  ok("each cart gets a ship day, not all the same", some && days.size > 1);
  ok("…the same day as when unpaid orders were read too", same);
  const lines = (x) => x.log.filter(l => /AS itemId, i\.orderId/.test(l.sql)).map(l => l.rows);
  ok("the next request wrapper reuses the existing plan", lines(await ask(now, [{ productId: "p0", qty: 1, size: "M" }])).length===0);
  const a = lines(await ask(load(ordersSrc), [{ productId: "p0", qty: 1, size: "M" }])), b = lines(await ask(load(oldSrc), [{ productId: "p0", qty: 1, size: "M" }]));
  ok("unpaid orders' lines are no longer read", a.length === 1 && b.length === 1 && a[0] < b[0]);
})().catch((e) => { console.error(e); process.exit(1); });
