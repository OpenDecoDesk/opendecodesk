process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const V = require("./testlib/varied-orders");

// Reports over a range of dates read only that range (EXPLAIN QUERY PLAN), on both sale-date settings (when an order
// ships, or when it's placed), and their answers are the same as when they read every order. Real SQL (sql.js) and the
// real db.js; invented data. The queries as they were: without the plus signs that keep SQLite off the wrong index.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const before = (src) => src.replace(/\+o\.(isTest|voidedAt)\b/g, "o.$1").replace(/GROUP BY \+o\.orderId/g, "GROUP BY o.orderId")
  .replace('${sale === o + ".placedAt" ? "" : "+"}', "").replace("FROM orders o CROSS JOIN ${table} m", "FROM orders o JOIN ${table} m");
const NAMES = ["getRevenueData", "getFundraisingReport", "getSalesReport", "getProfitReport", "getQuickBooksData", "getOrderCostsNotYetSoldAt",
  "getSalesTaxReport", "getSalesTaxReturn", "getTaxPacketExtras", "getSalesTaxRefunds", "getCogsReport", "getTransferCogs", "getCashReport", "getAccountantExport"];

(async () => {
  const L = V.loadDb(NAMES), old = V.loadDb(NAMES, before);
  const d1 = await V.migrated();
  await V.seedVaried(d1, { orders: 320 });
  const put = (sql) => d1._raw.exec(sql);
  for (const o of d1.q("SELECT orderId, shippedAt FROM orders WHERE shippedAt IS NOT NULL ORDER BY orderId LIMIT 80"))
    put(`INSERT INTO shipping_labels (orderId, shippoTransactionId, amountCents, purchasedAt, carrier, service, trackingNumber) VALUES ('${o.orderId}', 'tx-${o.orderId}', 700, '${o.shippedAt}', 'UPS', 'Ground', 'T-${o.orderId}')`);

  put("INSERT INTO transfers (id, name, createdAt, updatedAt) VALUES (1, 'Example print', 't', 't')");
  put(`INSERT INTO transfer_movements (transferId, transferName, qtyDelta, unitCostCents, kind, orderId, itemId, occurredAt, createdAt)
    SELECT 1, 'Example print', qtyDelta, 90, 'consume', orderId, itemId, occurredAt, createdAt FROM inventory_movements WHERE kind = 'consume' AND id % 3 = 0`);

  const FROM = "2026-08-01", TO = "2026-10-31", iso = [FROM + "T00:00:00.000Z", TO + "T23:59:59.999Z"], days = { dateFrom: FROM, dateTo: TO };
  const CASES = {
    "Revenue": ["getRevenueData", ...iso], "Fundraising": ["getFundraisingReport", days], "Fundraising, one shop": ["getFundraisingReport", { ...days, orgId: "north" }],
    "Sales": ["getSalesReport", days], "Sales by product, one shop": ["getSalesReport", { ...days, by: "product", orgId: "harbor" }],
    "Profit": ["getProfitReport", days], "Profit, one shop": ["getProfitReport", { ...days, orgId: "summit" }], "QuickBooks export": ["getQuickBooksData", days],
    "Costs not yet sold": ["getOrderCostsNotYetSoldAt", iso], "Sales tax": ["getSalesTaxReport", ...iso], "Sales tax return": ["getSalesTaxReturn", FROM, TO],
    "Sales tax refunds": ["getSalesTaxRefunds", ...iso], "Tax packet": ["getTaxPacketExtras", ...iso], "Cost of goods": ["getCogsReport", ...iso],
    "Transfer costs": ["getTransferCogs", ...iso], "Money received": ["getCashReport", ...iso], "Accountant export": ["getAccountantExport", ...iso],
  };
  // Reads that aren't a range: asked for whole on purpose.
  const ALL_TIME = /AS c\s+FROM orders o JOIN order_items oi|MIN\(placedAt\)|LIMIT 0/;   // the fundraiser owed to date, the first order, a column check
  // Every order an index holds: found by nothing but isTest / voidedAt / the shop, or walked end to end.
  const WHOLE = /^SCAN (o|orders)\b|^SEARCH (o|orders) USING (COVERING )?INDEX (idx_orders_reportable \(isTest=\? AND voidedAt=\?\)|idx_orders_org \(orgId=\?\))$|^SCAN (m|p|l|t|f|order_payments|shipping_labels)\b/;

  for (const basis of ["shipped", "placed"]) {
    console.log(`=== Sale date: ${basis} ===`);
    put(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('accounting', '{"saleDate":"${basis}"}')`);
    for (const [label, [name, ...args]] of Object.entries(CASES)) {
      const w = V.watch(d1), now = await L[name](w, ...args), then = await old[name](d1, ...args);
      const clean = (x) => JSON.stringify(x).replace(/"generatedAt":"[^"]*"/g, "");
      ok(`${label}: something to report, and the same as before`, clean(now).length > 60 && clean(now) === clean(then));
      const bad = [...new Map(w.log.filter(l => /\borders\b/.test(l.sql) && !ALL_TIME.test(l.sql)).map(l => [l.sql, l])).values()]
        .filter(l => V.planOf(d1, l.sql, l.params).some(p => WHOLE.test(p)));
      for (const l of bad) console.log("  reads every order: " + l.sql.replace(/\s+/g, " ").slice(0, 160) + " | " + V.planOf(d1, l.sql, l.params).join(" / "));
      ok(`${label}: reads the range, not every order`, bad.length === 0);
    }
  }
  console.log("=== The sale-date index ===");
  put(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('accounting', '{"saleDate":"shipped"}')`);
  for (const label of ["Revenue", "Fundraising", "Fundraising, one shop", "Sales", "Sales by product, one shop", "Profit", "QuickBooks export", "Costs not yet sold", "Cost of goods"]) {
    const [name, ...args] = CASES[label], w = V.watch(d1);
    await L[name](w, ...args);
    ok(`${label} finds its orders by the date they sold`, w.log.some(l => V.planOf(d1, l.sql, l.params).some(p => /^SEARCH o USING INDEX idx_orders_sale_date \(<expr>>\?/.test(p))));
  }
  const w = V.watch(d1);
  await old.getRevenueData(w, ...iso);
  ok("(the query as it was did not)", !w.log.some(l => V.planOf(d1, l.sql, l.params).some(p => /idx_orders_sale_date/.test(p))));
})().catch((e) => { console.error(e); process.exit(1); });
