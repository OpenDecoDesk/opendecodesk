process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Money reports on the business's own days (phase 13, track B). Real db.js / orders.js / permissions.js on sql.js.
// The business is in America/Los_Angeles. An order placed, shipped and paid at 11:30 PM on March 31 there is already
// 06:30 on April 1 in UTC; it belongs to March everywhere:
//   - the Revenue report (accrual and cash) for March, and not April; its range runs from the first moment of the
//     first day to the last moment of the last day there (Mar 1 starts 08:00 UTC in winter time, Mar 31 ends 06:59:59.999
//     UTC on Apr 1 in summer time);
//   - Home's money (getDashboardMoney) and Money in and out (getMoneyInOutByMonth);
//   - the Sales tax report (its rows, its refunds and the return) and the accountant export's months;
//   - cost of goods by month (getCogsReport).
// With no time zone set, everything is UTC as before: the same order is April's.
// Invented shops, people and products only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  read("functions/_lib/permissions.js").replace(/export (async function|function|const)/g, "$1") + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const r = request.headers.get('x-role') || 'admin'; return roleAllows(DEFAULT_ROLES[r] || null, need === 'staff' ? '*' : need) ? null : new Response(JSON.stringify({ status: 'error', code: 'forbidden' }), { status: 403 }); };\n" +
  "const adminActor = () => 'owner@example.test'; " + roles.adminAs({ roleFrom: "request.headers.get('x-role') || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {}, features: {} });\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/api/orders.js")) +
  "\nreturn { post: onRequestPost, businessRange_, getDashboardMoney, getMoneyInOutByMonth, getCogsReport, getSalesTaxReport, getSalesTaxReturn };")();
const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const q = (s) => s == null ? "NULL" : "'" + String(s).replace(/'/g, "''") + "'";
const LATE = "2026-04-01T06:30:00.000Z";   // 11:30 PM on March 31 in Los Angeles
const fresh = async (zone) => {
  const d = await createD1();
  d._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) d.execFile(read("migrations/" + f));
  d._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1);`);
  if (zone) d._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"${zone}","country":"US"}')`);
  return d;
};
// One paid order: one $100.00 line with $8.00 tax added on top, placed, shipped and paid at `at`.
const order = (d1, id, at, { pay = true, blankCost = 0 } = {}) => {
  d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, shippedAt, isTest, shippingCostCents, discountCents, taxMode)
    VALUES (${q(id)}, 'club', 'Pat Example', 'pat@example.com', ${q(at)}, ${q(at)}, 0, 0, 0, 'exclusive')`);
  d1._raw.exec(`INSERT INTO order_items (orderId, orgId, productId, name, type, qty, lineTotalCents, taxCents, taxable, taxRateBps, configJson)
    VALUES (${q(id)}, 'club', 'tee', 'Example tee', 'shirt', 1, 10000, 800, 1, 800, '{}')`);
  if (pay) d1._raw.exec(`INSERT INTO order_payments (orderId, amountCents, receivedAt, method, kind, feeCents) VALUES (${q(id)}, 10800, ${q(at)}, 'card', 'payment', 300)`);
  if (blankCost) d1._raw.exec(`INSERT INTO inventory_movements (blankId, blankName, size, qtyDelta, unitCostCents, kind, orderId, occurredAt, createdAt)
    VALUES (1, 'Example blank', 'M', -1, ${blankCost}, 'consume', ${q(id)}, ${q(at)}, 't')`);
};
const callOn = (d1) => async (body, role = "admin") => {
  const res = await L.post({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
    request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: (h) => h.toLowerCase() === "x-role" ? role : null } } });
  return { status: res.status, body: JSON.parse(await res.text()) };
};
const MARCH = { dateFrom: "2026-03-01", dateTo: "2026-03-31" }, APRIL = { dateFrom: "2026-04-01", dateTo: "2026-04-30" };

(async () => {
  console.log("=== The Revenue report's range is the business's days ===");
  {
    const d1 = await fresh("America/Los_Angeles"), call = callOn(d1);
    const r = await L.businessRange_(d1, "2026-03-01", "2026-03-31");
    ok("March runs from midnight Mar 1 (winter time) to the last moment of Mar 31 (summer time) in Los Angeles",
      r.fromIso === "2026-03-01T08:00:00.000Z" && r.toIso === "2026-04-01T06:59:59.999Z");
    order(d1, "EDGE-A", "2026-03-01T07:59:59.000Z");   // 11:59:59 PM on Feb 28 there
    order(d1, "EDGE-B", "2026-03-01T08:00:00.000Z");   // midnight starting Mar 1
    order(d1, "EDGE-C", "2026-04-01T06:59:59.000Z");   // 11:59:59 PM on Mar 31
    order(d1, "EDGE-D", "2026-04-01T07:00:00.000Z");   // midnight starting Apr 1
    const acc = await call({ action: "getRevenueReport", ...MARCH });
    ok("accrual: the orders on Mar 1 and Mar 31 there are March's, the ones either side are not",
      acc.status === 200 && acc.body.total.orderCount === 2 && acc.body.total.subtotal === 200);
    const feb = await call({ action: "getRevenueReport", dateFrom: "2026-02-01", dateTo: "2026-02-28" });
    const apr = await call({ action: "getRevenueReport", ...APRIL });
    ok("…the one before is February's, the one after April's", feb.body.total.orderCount === 1 && apr.body.total.orderCount === 1);
    const cash = await call({ action: "getRevenueReport", basis: "cash", ...MARCH });
    ok("cash basis: the money received on those two days, by the same edges", cash.status === 200 && cash.body.total.received === 216);
    const one = await call({ action: "getRevenueReport", dateFrom: "2026-03-31", dateTo: "2026-03-31" });
    ok("a single day is the whole of that day there", one.body.total.orderCount === 1);
  }

  console.log("\n=== 11:30 PM on March 31 in Los Angeles is March ===");
  const d1 = await fresh("America/Los_Angeles"), call = callOn(d1);
  order(d1, "LATE-1", LATE, { blankCost: 500 });
  const rev = await call({ action: "getRevenueReport", ...MARCH });
  ok("Revenue report: in March", rev.status === 200 && rev.body.total.orderCount === 1 && rev.body.total.subtotal === 100);
  ok("…and not in April", (await call({ action: "getRevenueReport", ...APRIL })).body.total.orderCount === 0);
  ok("…cash basis too", (await call({ action: "getRevenueReport", basis: "cash", ...MARCH })).body.total.received === 108 &&
    (await call({ action: "getRevenueReport", basis: "cash", ...APRIL })).body.total.received === 0);

  const home = await L.getDashboardMoney(d1, { yearFrom: "2026-01-01", monthFrom: "2026-03-01", to: "2026-03-31" });
  ok("Home's money for March counts it (sales and cost of goods)", home.month.productRevenue === 100 && home.month.orders === 1 && home.month.cogs === 5);
  const homeApr = await L.getDashboardMoney(d1, { yearFrom: "2026-01-01", monthFrom: "2026-04-01", to: "2026-04-30" });
  ok("…and Home's April doesn't", homeApr.month.productRevenue === 0 && homeApr.month.orders === 0);

  const io = await L.getMoneyInOutByMonth(d1, { yearFrom: "2026-01-01", to: "2026-04-30" });
  const mar = io.months.find(m => m.month === "2026-03"), apr = io.months.find(m => m.month === "2026-04");
  ok("Money in and out: the payment is March's money in (less its tax), with its card fee", mar.in.payments === 100 && mar.in.taxCollected === 8 && mar.out.cardFees === 3);
  ok("…and April has none of it", apr.totalIn === 0 && apr.out.cardFees === 0);

  const tax = await call({ action: "getSalesTaxReport", ...MARCH });
  ok("Sales tax: one row, March's, with the order and its tax", tax.status === 200 && tax.body.rows.length === 1 && tax.body.rows[0].month === "2026-03" &&
    tax.body.rows[0].orders === 1 && tax.body.totals.taxCollected === 8);
  ok("…the return files it in March", tax.body.taxReturn && JSON.stringify(tax.body.taxReturn).includes('"month":"2026-03"') && !JSON.stringify(tax.body.taxReturn).includes('"month":"2026-04"'));
  ok("…and April's report has nothing", (await call({ action: "getSalesTaxReport", ...APRIL })).body.totals.orders === 0);

  const { fromIso, toIso } = await L.businessRange_(d1, "2026-03-01", "2026-03-31");
  const cogs = await L.getCogsReport(d1, fromIso, toIso);
  ok("Cost of goods: the blank used on it is March's", cogs.rows.length === 1 && cogs.rows[0].month === "2026-03" && cogs.rows[0].cogs === 5);

  const exp = await call({ action: "getAccountantExport", ...MARCH });
  const sm = (exp.body.summary || []);
  ok("Accountant export: its month is March (sales, tax and the card receipt)", exp.status === 200 && sm.length === 1 && sm[0].month === "2026-03" &&
    sm[0].netSales === 100 && sm[0].taxCollected === 8 && sm[0].cardReceipts === 108);

  // A refund at 11:00 PM on March 31 there (06:00 UTC Apr 1) is March's too.
  d1._raw.exec(`INSERT INTO order_payments (orderId, amountCents, receivedAt, method, kind, feeCents) VALUES ('LATE-1', -1080, '2026-04-01T06:00:00.000Z', 'card', 'refund', 0)`);
  const tax2 = await call({ action: "getSalesTaxReport", ...MARCH });
  ok("Sales tax refunds: a refund at 11 PM on Mar 31 there is March's", tax2.body.refunds.length === 1 && tax2.body.refunds[0].month === "2026-03" && tax2.body.totals.refunded === 10.8);

  console.log("\n=== With no time zone set, nothing changes: UTC days ===");
  {
    const u = await fresh(null), callU = callOn(u);
    order(u, "LATE-U", LATE, { blankCost: 500 });
    ok("Revenue report: the order is April's", (await callU({ action: "getRevenueReport", ...MARCH })).body.total.orderCount === 0 &&
      (await callU({ action: "getRevenueReport", ...APRIL })).body.total.orderCount === 1);
    const r = await L.businessRange_(u, "2026-03-01", "2026-03-31");
    ok("…its range is midnight to midnight UTC", r.fromIso === "2026-03-01T00:00:00.000Z" && r.toIso === "2026-03-31T23:59:59.999Z");
    const ioU = await L.getMoneyInOutByMonth(u, { yearFrom: "2026-01-01", to: "2026-04-30" });
    ok("Money in and out: April's", ioU.months.find(m => m.month === "2026-04").in.payments === 100 && ioU.months.find(m => m.month === "2026-03").in.payments === 0);
    const homeU = await L.getDashboardMoney(u, { yearFrom: "2026-01-01", monthFrom: "2026-04-01", to: "2026-04-30" });
    ok("Home's money: April's", homeU.month.productRevenue === 100);
    const taxU = await callU({ action: "getSalesTaxReport", ...APRIL });
    ok("Sales tax: April's", taxU.body.rows.length === 1 && taxU.body.rows[0].month === "2026-04");
  }
})().catch(e => { console.error(e); process.exit(1); });
