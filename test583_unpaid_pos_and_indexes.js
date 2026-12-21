process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const V = require("./testlib/varied-orders");

// The Unpaid POs report reads only Net 30 orders not paid in full (db.js getUnpaidPoReport), and nobody owing money
// drops off it: through every kind of payment, refund, void, cancelled line and price change its rows are the same as
// when every Net 30 order was read. And migrations/0136's indexes: a quote by its order, the audit log by shop and
// date. Real SQL (sql.js) and the real db.js; invented data.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NAMES = ["getUnpaidPoReport", "addOrderPayment", "voidPayment", "deleteOrderPayment", "settleOrderBalance", "setOrderDiscount", "cancelLineItemWithReason",
  "uncancelLineItem", "setLineItemRefund", "updateOrderItem", "addOrderItem", "recalcOrderTotals", "updateOrderShipping", "setOrderRushFee", "voidOrder", "insertOrder", "getAuditLog", "getOrderById"];
const before = (src) => src.replace('"o.net30 = 1", "o.paid = 0",', '"o.net30 = 1",');

(async () => {
  const names = NAMES.filter(n => new RegExp("function " + n + "\\(").test(V.read("functions/_lib/db.js")));
  const L = V.loadDb(names), old = V.loadDb(names, before);
  const d1 = await V.migrated();
  await V.seedVaried(d1, { orders: 300 });
  const asOf = "2026-12-15";

  console.log("=== The same report ===");
  const a = await L.getUnpaidPoReport(d1, { asOf }), b = await old.getUnpaidPoReport(d1, { asOf });
  ok("the data has orders in most groups, some partly paid", b.rows.length > 15 && b.groups.filter(g => g.count).length >= 4 && b.rows.some(r => r.receivedCents > 0));
  ok("the same rows, groups, customers and totals as reading every Net 30 order", same(a, b));
  ok("…for one shop, one customer and an earlier day", same(await L.getUnpaidPoReport(d1, { asOf, orgId: "north" }), await old.getUnpaidPoReport(d1, { asOf, orgId: "north" }))
    && same(await L.getUnpaidPoReport(d1, { asOf, customerId: 3 }), await old.getUnpaidPoReport(d1, { asOf, customerId: 3 }))
    && same(await L.getUnpaidPoReport(d1, { asOf: "2026-06-30" }), await old.getUnpaidPoReport(d1, { asOf: "2026-06-30" })));

  console.log("=== As an order's money changes ===");
  const made = async (id) => { await L.insertOrder(d1, { orderId: id, orgId: "north", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-12-01T12:00:00.000Z", net30: true, poNumber: "PO-1" },
    [{ productId: "p1", name: "Item 1", type: "cap", qty: 2, unitPrice: 50 }, { productId: "p2", name: "Item 2", type: "shirt", qty: 1, unitPrice: 40 }]); return id; };
  const owes = async (id) => { const now = await L.getUnpaidPoReport(d1, { asOf }), was = await old.getUnpaidPoReport(d1, { asOf });
    if (!same(now, was)) return "differs"; const r = now.rows.find(x => x.orderId === id); return r ? r.owedCents : 0; };
  const item = (id, n) => d1.q("SELECT id FROM order_items WHERE orderId = ? ORDER BY id", id)[n].id;
  const pay = (id, n, opts = {}) => L.addOrderPayment(d1, id, n, "", "", { method: "check", ...opts });
  let id = await made("PO-A");
  ok("a new order owes all of it", await owes(id) === 14000);
  await pay(id, 100);
  ok("partly paid: still there, for the rest", await owes(id) === 4000);
  const last = await pay(id, 40);
  ok("paid in full: gone", await owes(id) === 0);
  await L.voidPayment(d1, last, "bounced");
  ok("a payment voided: back, owing it", await owes(id) === 4000);
  const again = await pay(id, 40);
  await L.deleteOrderPayment(d1, again);
  ok("a payment deleted: back", await owes(id) === 4000);
  await L.settleOrderBalance(d1, id, "Marked paid");
  ok("marked paid: gone", await owes(id) === 0);
  await L.updateOrderShipping(d1, id, { shippingAddress: null, shippingCost: 12 });
  ok("shipping added to a paid order: back, owing the shipping", await owes(id) === 1200);
  await L.setOrderDiscount(d1, id, 12, "sorry");
  ok("a discount that covers it: gone", await owes(id) === 0);
  await L.setOrderDiscount(d1, id, 0, "");
  ok("the discount taken off: back", await owes(id) === 1200);
  await pay(id, 12);
  await L.updateOrderItem(d1, item(id, 0), { productId: "p1", name: "Item 1", type: "cap", qty: 3, unitPrice: 50 });
  await L.recalcOrderTotals(d1, id);
  ok("a line made bigger on a paid order: back, owing the difference", await owes(id) === 5000);
  await pay(id, 50);
  await L.setOrderRushFee(d1, id, { requested: true, cents: 2500, pending: false });
  ok("a rush fee on a paid order: back", await owes(id) === 2500);

  id = await made("PO-B");
  await pay(id, 140);
  await pay(id, -30, { kind: "refund" });
  ok("a refund on a paid order (nothing cancelled) isn't money owed, as before", await owes(id) === 0);
  await L.cancelLineItemWithReason(d1, item(id, 1), "out of stock");
  await L.setLineItemRefund(d1, item(id, 1), 40);
  await pay(id, -10, { kind: "refund" });
  ok("a cancelled line refunded: nothing owed", await owes(id) === 0);
  await L.addOrderItem(d1, id, "north", { productId: "p2", name: "Item 2", type: "shirt", qty: 1, unitPrice: 40 });
  await L.recalcOrderTotals(d1, id);
  ok("another line added in its place: back, owing it", await owes(id) === 4000);
  await L.voidOrder(d1, id, "duplicate");
  ok("the order voided: gone", await owes(id) === 0);

  console.log("=== What is read ===");
  const w = V.watch(d1);
  await L.getUnpaidPoReport(w, { asOf });
  const q = w.log.find(l => /balance|poAcceptedBy/.test(l.sql));
  const plan = V.planOf(d1, q.sql, q.params);
  ok("the report starts from the unpaid Net 30 orders", plan.some(p => /^SEARCH o USING INDEX idx_orders_net30_paid \(net30=\? AND paid=\?\)/.test(p)));

  console.log("=== The indexes (migrations/0136) ===");
  // The three places that look a quote up by its order, as db.js writes them.
  const src = V.read("functions/_lib/db.js"), quotes = [...src.matchAll(/"(SELECT [^"]* FROM estimates WHERE orderId ?= ?\?[^"]*)"/g)].map(m => m[1]);
  ok("a quote is found by its order through the index", quotes.length === 2 && quotes.every(s => V.planOf(d1, s, ["ORD-00001"]).some(p => /^SEARCH estimates USING (COVERING )?INDEX idx_estimates_order \(orderId=\?\)/.test(p))));
  const list = "SELECT id, number, orderId FROM estimates WHERE orderId IN (";
  ok("…and a page of orders' quotes too", src.includes(list + "${sub})") && V.planOf(d1, list + "SELECT value FROM json_each(?))", ['["ORD-00001"]']).some(p => /^SEARCH estimates USING INDEX idx_estimates_order \(orderId=\?\)/.test(p)));
  const auditPlan = async (f) => { const x = V.watch(d1), entries = await L.getAuditLog(x, f), l = x.log.find(y => /ORDER BY createdAt DESC/.test(y.sql)); return { entries, plan: V.planOf(d1, l.sql, l.params) }; };
  const byShop = await auditPlan({ orgId: "north", dateFrom: "2026-01-01", dateTo: "2026-11-30", limit: 50 });
  ok("the audit log for a shop and dates reads those entries in order, with nothing to sort", byShop.entries.length === 50
    && same(byShop.plan, ["SEARCH audit_log USING INDEX idx_audit_log_org_created (orgId=? AND createdAt>? AND createdAt<?)"]));
  const shopOnly = await auditPlan({ orgId: "north", limit: 50 });
  ok("…and for a shop alone", same(shopOnly.plan, ["SEARCH audit_log USING INDEX idx_audit_log_org_created (orgId=?)"]));
  const bare = await V.migrated("0136");
  await V.seedVaried(bare, { orders: 300 });
  ok("the same entries as before the index", same(byShop.entries, await L.getAuditLog(bare, { orgId: "north", dateFrom: "2026-01-01", dateTo: "2026-11-30", limit: 50 })));
  const auditIndexes = (d) => d.q("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_log'")[0].n;
  ok("an audit entry writes no more indexes than before", auditIndexes(d1) === auditIndexes(bare));
  ok("a database without the new indexes gives the same report", (await L.getUnpaidPoReport(bare, { asOf })).rows.length === b.rows.length && same(await L.getUnpaidPoReport(bare, { asOf }), b));
})().catch((e) => { console.error(e); process.exit(1); });
