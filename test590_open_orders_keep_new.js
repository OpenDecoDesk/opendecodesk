process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");

// More open orders than Home's list and the Orders board hold: what is left out is the oldest unpaid ones, never an
// order cleared for work, nor one just placed (db.js keepOpenOrdersSql_, orders.js getOpenOrders). Invented data.
const DAY = 864e5, ago = (days) => new Date(Date.now() - days * DAY).toISOString();
(async () => {
  const S = await budgetShop({ products: 2 }), { d1, db } = S;
  const place = (orderId, days) => db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: ago(days) },
    [{ productId: "p1", name: "Example shirt", type: "shirt", size: "OSFA", qty: 1, unitPrice: 24 }]);
  // 1,600 unpaid orders a year old, a minute apart: more than either cap by themselves.
  await place("OLD-0", 400);
  const cols = (t, skip) => d1.q(`PRAGMA table_info(${t})`).map(c => c.name).filter(c => c !== skip);
  const oc = cols("orders"), ic = cols("order_items", "id");
  d1._raw.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1599)
    INSERT INTO orders (${oc.join(",")}) SELECT ${oc.map(c => c === "orderId" ? "'OLD-' || n.i" : c === "placedAt" ? `strftime('%Y-%m-%dT%H:%M:%fZ', '${ago(400)}', '+' || n.i || ' minutes')` : c === "orderNo" ? "NULL" : "o." + c).join(",")} FROM orders o, n WHERE o.orderId = 'OLD-0';
    INSERT INTO order_items (${ic.join(",")}) SELECT ${ic.map(c => c === "orderId" ? "o.orderId" : "i." + c).join(",")} FROM order_items i, orders o WHERE i.orderId = 'OLD-0' AND o.orderId LIKE 'OLD-%' AND o.orderId <> 'OLD-0';`);
  await place("WORK-OLD", 500); await place("WORK-NEW", 2); await place("NEW-1", 1); await place("NEW-2", 0.5);
  d1._raw.exec("UPDATE orders SET paid = 1, paidForWork = 1 WHERE orderId LIKE 'WORK-%'");
  const inOrder = (list) => list.every((o, i) => !i || list[i - 1].placedAt <= o.placedAt);
  const has = (list, ...ids) => ids.every(id => list.some(o => o.orderId === id));

  let r = await S.admin({ action: "getOpenOrders" });
  let list = r.body.orders;
  ok("Home's list of every open order: 1,000 of them, with the ones cleared for work and the ones just placed", r.status === 200 && list.length === 1000 && r.body.more === true && has(list, "WORK-OLD", "WORK-NEW", "NEW-1", "NEW-2"));
  ok("…the oldest unpaid ones are what's left out, and the list still reads oldest first", !has(list, "OLD-0") && has(list, "OLD-1599") && inOrder(list));
  r = await S.admin({ action: "getOpenOrders", stage: "new" });
  list = r.body.orders;
  ok("the orders waiting for payment: the newest 1,000 of 1,602", list.length === 1000 && r.body.count === 1602 && has(list, "NEW-1", "NEW-2", "OLD-1599") && !has(list, "OLD-0") && inOrder(list) && r.trips <= BUDGET);
  r = await S.admin({ action: "getBoardOrders" });
  list = r.body.orders;
  ok("the Orders board, at its 1,500: the same", r.status === 200 && list.length === 1500 && r.body.more === true && has(list, "WORK-OLD", "WORK-NEW", "NEW-1", "NEW-2") && !has(list, "OLD-0") && inOrder(list));
  r = await S.admin({ action: "getStaleUnpaidOrders" });
  ok("the old unpaid ones are still all counted, and listed from the oldest", r.body.count === 1600 && r.body.more === true && r.body.orders.length === 1000 && r.body.orders[0].orderId === "OLD-0" && r.trips <= BUDGET);
})().catch(e => { console.error(e); ok("test590 ran to the end", false); });
