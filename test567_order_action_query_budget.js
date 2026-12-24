const crypto = require("crypto");
const { ok } = require("./testlib/check");
const { budgetShop, MAX_CART, BUDGET } = require("./testlib/budget-shop.js");

// What staff do with orders, on Cloudflare's Free plan: each request stays inside the budget (testlib/query-count.js)
// with the most orders and lines the page sends in one, and does its work for every one of them.
(async () => {
  const S = await budgetShop(), { d1 } = S;
  d1._raw.exec("UPDATE blank_sizes SET quantity = 1000; UPDATE ready_to_ship SET quantity = quantity + 40");
  const act = async (what, body, most = BUDGET) => {
    const r = await S.admin({ org: "club", ...body });
    ok(`${what}: ${r.trips} queries (at most ${most})`, r.status === 200 && r.body.status !== "error" && r.trips <= most);
    if (r.status !== 200 || r.trips > most) console.log("  " + r.status + " " + JSON.stringify(r.body).slice(0, 300));
    return r;
  };
  const count = (sql, ...v) => d1.q("SELECT count(*) n FROM " + sql, ...v)[0].n;
  const inList = (ids) => "orderId IN (SELECT value FROM json_each('" + JSON.stringify(ids) + "'))";

  console.log("=== Many orders at once ===");
  const ids = await S.placed(20, 3);
  await act("a due date for 20 orders", { action: "bulkSetDueDate", orderIds: ids, dueDate: "2030-01-15" });
  await act("their tracking number", { action: "bulkRecordTracking", orderIds: ids, trackingNumber: "1Z" });
  await act("the customer's details on all of them", { action: "updateCustomerInfo", orderIds: ids, customerName: "Al Sample", phone: "555-0100", addressLine: "1 Main" });
  ok("…on every order", count("orders WHERE dueDate = '2030-01-15' AND customerName = 'Al Sample' AND " + inList(ids)) === 20);
  await act("a payment", { action: "addPayment", orderId: ids[0], amount: 5, method: "cash", requestId: "abcdefgh1" });
  await act("marked as paid", { action: "markPaidManual", orderId: ids[0], method: "cash" });
  ok("…is paid", count("orders WHERE paid = 1 AND orderId = ?", ids[0]) === 1);
  d1._raw.exec("UPDATE orders SET paid = 1, paidForWork = 1, paidAt = placedAt");
  for (const [stage, column] of [["blankOrdered", "blankOrderedAt"], ["blankShipped", ""], ["blankReceived", "blankReceivedAt"], ["digitizingComplete", "digitizingCompleteAt"], ["designApproved", "designApprovedAt"],
    ["manufactured", "manufacturedAt"], ["qaPacked", "qaPackedAt"], ["shipped", "shippedAt"], ["delivered", "deliveredAt"]]) {
    const r = await act(`20 orders marked ${stage}`, { action: "bulkSetFulfillmentStage", stage, orderIds: ids, vendor: "Sample Supply", trackingNumber: "1Z9" });
    ok("…every one is", r.body.updated === 20 && (!column || count(`orders WHERE ${column} IS NOT NULL AND ` + inList(ids)) === 20));
  }
  ok("each line's pieces were made once, and the blanks used", d1.q("SELECT sum(qty - manufacturedQty) n FROM order_items WHERE " + inList(ids))[0].n === 0 && count("inventory_movements WHERE kind = 'consume'") > 0);
  await act("20 orders completed", { action: "setOrderCompleted", orderIds: ids });
  ok("…every one is", count("orders WHERE completedAt IS NOT NULL AND " + inList(ids)) === 20);

  console.log("\n=== One order at a time: void, invoice, design approval ===");
  const [voided, sent, edited, imported] = await S.placed(4, MAX_CART);
  await act("an order of 20 lines voided", { action: "voidOrder", orderId: voided, reason: "Never paid", confirm: await S.confirm("void:" + voided) });
  ok("…is void", count("orders WHERE voidedAt IS NOT NULL AND orderId = ?", voided) === 1);
  const old = await S.placed(20, 3);
  d1._raw.exec("UPDATE orders SET placedAt = '2026-01-15T12:00:00.000Z' WHERE " + inList(old));
  const page = d1.prepare("INSERT INTO checkout_sessions (orderId, sessionId, createdAt, expiresAt) VALUES (?, ?, 't', '2999-01-01T00:00:00.000Z')");
  for (const id of old) await page.bind(id, "cs_" + id).run();
  let more = old, turns = 0;
  while (more.length && turns++ < 9) {
    const from = S.stripe.length, v = await act(`${more.length} old unpaid orders voided together, each with a card page open`, { action: "bulkVoidOrders", orderIds: more, reason: "Never paid", confirm: await S.confirm("void-unpaid") });
    ok(`…with its ${S.stripe.length - from} calls to Stripe, under the 50 a request may make`, v.trips + S.stripe.length - from < 50);
    more = v.body.left || [];
  }
  ok("…as many as fit, the rest named and sent again until all are void", turns > 1 && count("orders WHERE voidedAt IS NOT NULL AND " + inList(old)) === 20);
  await act("the list of them", { action: "getStaleUnpaidOrders" });
  const [aside] = await S.placed(1, MAX_CART);
  await act("stock set aside for an unpaid order of 20 lines", { action: "useBlanksFromStock", orderId: aside });
  ok("…finished pieces for some, blanks for the rest", count("order_items WHERE blankReceivedAt IS NOT NULL AND orderId = ?", aside) === MAX_CART && count("order_items WHERE fromStock = 1 AND orderId = ?", aside) > 0);
  await act("its invoice emailed", { action: "sendInvoice", orderId: sent });
  await act("20 design approvals emailed", { action: "sendDesignVerification", orderIds: (await S.placed(18, 1)).concat(sent, edited), message: "Please check" });
  await act("an order brought up to date with the catalog", { action: "refreshOrderFromCatalog", orderId: sent });

  console.log("\n=== Cancelling lines ===");
  const byOrder = await S.placed(20, 1);
  let r = await act("20 lines on 20 orders", { action: "bulkCancelLineItems", sheetRows: S.lines(...byOrder).map(l => l.id), reason: "Changed mind" });
  ok("…every one is", r.body.results.length === 20 && S.lines(...byOrder).length === 0);
  const large = await S.placed(3, 2);
  d1._raw.exec("UPDATE orders SET largeOrderCents = 100, discountCents = 100, discountNote = 'Large order discount' WHERE " + inList(large));
  let rows = S.lines(...large).filter((l, i) => i % 2).map(l => l.id), asked = 0;
  while (rows.length && asked++ < 9) {
    r = await act(`${rows.length} orders with a large order discount to work out again`, { action: "bulkCancelLineItems", sheetRows: rows, reason: "Changed mind", at: new Date().toISOString() });
    rows = r.body.left || [];
  }
  ok("…one of those a request; the lines left are named and sent again until none are", asked === 3 && S.lines(...large).length === 3);
  await act("one line", { action: "cancelLineItem", sheetRow: S.lines(edited)[0].id, reason: "Changed mind" });

  console.log("\n=== Edit items, Local sale, Import orders ===");
  await S.admin({ org: "club", action: "markPaidManual", orderId: edited, method: "venmo" });
  const now = S.lines(edited), cart = S.cart(MAX_CART, 5);
  r = await act("6 lines taken off and paid back, 13 changed, 20 added, the rest asked for by card", { action: "editOrder", orderId: edited, requestPayment: true,
    removals: now.slice(0, 6).map((l, i) => ({ itemId: l.id, reason: "why " + i, refundAmount: 1 + i, refundMethod: i % 2 ? "cash" : "venmo" })),
    updates: now.slice(6).map((l, i) => ({ itemId: l.id, ...cart[Number(l.productId.slice(1))] })), additions: S.cart(MAX_CART, 1) }, BUDGET - 1);
  ok("…all of it is done", r.body.addedIds.length === 20 && S.lines(edited).length === 33 && count("order_payments WHERE kind = 'refund' AND orderId = ?", edited) === 6 &&
    d1.q("SELECT cancelReason FROM order_items WHERE id = ?", now[3].id)[0].cancelReason === "why 3" && !!r.body.paymentUrl);
  // The most one edit can set off: the large order discount (four small lines: their blanks reach free shipping) with a code
  // on top, and blanks on their way from a supplier for a line taken off and one that now needs more.
  const heavy = async () => {
    d1._raw.exec("UPDATE blank_sizes SET quantity = 0");   // everything has to be bought
    const [id] = await S.placed(1, 4); await S.admin({ org: "club", action: "markPaidManual", orderId: id, method: "cash" });
    d1.q("INSERT OR IGNORE INTO discount_codes (code, kind, percentBps, maxUses, createdAt) VALUES ('TENOFF', 'percent', 1000, 99, '2026-12-01')");
    d1.q("INSERT INTO discount_code_uses (codeId, orderId, email, amountCents, usedAt) SELECT id, ?, 'alex@example.com', 100, '2026-12-01' FROM discount_codes WHERE code = 'TENOFF'", id);
    d1.q("UPDATE order_items SET blankOrderedAt = '2026-12-02T00:00:00Z', blankVendor = 'Example Blanks', blankVendorOrderId = ? WHERE orderId = ?", "PO-" + id, id);
    d1.q("UPDATE orders SET blankOrderedAt = '2026-12-02T00:00:00Z', blankVendor = 'Example Blanks' WHERE orderId = ?", id);
    d1.q("INSERT INTO supplier_orders (connectionId, poNumber, vendor, status, itemIdsJson, boxesJson, createdAt) VALUES (1, ?, 'Example Blanks', 'placed', ?, '{\"reported\":[]}', ?)", "PO-" + id, JSON.stringify(S.lines(id).map(l => l.id)), new Date().toISOString());
    const seen = (await S.admin({ org: "club", action: "getOrdersByIds", orderIds: [id] })).body.orders[0], at = (p) => seen.items.find(i => i.productId === p), saveId = crypto.randomUUID();
    return { action: "editOrder", org: "club", orderId: id, requestPayment: true, seen, saveId, removals: [{ itemId: at("p3").sheetRow, reason: "x", refundAmount: 10, refundMethod: "cash" }],
      updates: [{ itemId: at("p1").sheetRow, productId: "p1", size: at("p1").size, qty: 12, config: at("p1").config }], additions: [{ productId: "p0", size: "M", qty: 1 }] };
  };
  let edit = await heavy();
  ok("(that order has the large order discount)", edit.seen.largeOrderDiscount > 0);
  r = await act("an edit with the large order discount, a code, a refund, blanks on their way and a payment link", edit);
  ok("…done, with the link", !!r.body.paymentUrl && r.body.addedIds.length === 1);
  await act("…sent again", edit);
  // Stopped between the lines taken off and the rest, then saved anyway.
  edit = await heavy();
  d1._raw.exec("CREATE TRIGGER stop BEFORE INSERT ON order_items BEGIN SELECT RAISE(ABORT, 'stopped'); END");
  const stopped = await S.admin(edit); d1._raw.exec("DROP TRIGGER stop");
  const asked2 = await S.admin(edit);
  ok("…stopped halfway: asked about", stopped.status === 500 && asked2.body.code === "changed_since" && !!asked2.body.past);
  await act("…and saved anyway", { ...edit, seen: { ...edit.seen, past: asked2.body.past } });
  await act("a sale of 100 lines", { action: "createLocalSale", orderId: "LS-100", customerName: "Al Sample", contact: "al@example.com", paymentMethod: "cash", paid: true, items: Array.from({ length: 100 }, (_, i) => S.line(i % 24, 1)) });
  const orders = (n, lines) => Array.from({ length: n }, (_, i) => ({ order: `X${i}-${lines}`, row: i + 2, lines: Array.from({ length: lines }, (_, k) => ({ order: `X${i}-${lines}`, date: "2026-12-01", customer: "Al Sample", email: "al@example.com",
    sku: "p" + (k % 6 * 4 + 3), item: "Thing", size: "OSFA", qty: "1", price: "12.00", shipping: "5", discount: "3", paid: "yes", shipped: "2026-12-03" })) }));
  let todo = orders(3, 20), times = 0, made = 0;
  while (todo.length && times++ < 9) {
    r = await act(`${todo.length} orders to import, each of 20 lines, paid and shipped`, { action: "importOrders", rows: todo });
    made += r.body.created; todo = r.body.left ? todo.slice(-r.body.left) : [];
  }
  ok("…as many as fit, the rest sent again: each is made once", made === 3 && times > 1 && count("orders WHERE source = 'csv' AND shippedAt IS NOT NULL AND paid = 1") === 3);
  d1._raw.exec("UPDATE ready_to_ship SET quantity = quantity + 40");
  todo = orders(3, 20).map(o => ({ ...o, order: "N" + o.order, lines: o.lines.map(l => ({ ...l, order: "N" + l.order, sku: "p0", size: "M", shipped: "" })) })); times = 0;
  while (todo.length && times++ < 9) {
    r = await act(`${todo.length} orders to import, paid and not shipped yet`, { action: "importOrders", rows: todo });
    todo = r.body.left ? todo.slice(-r.body.left) : [];
  }
  ok("…paid as they come in, so their lines are taken from stock", count("order_items i JOIN orders o ON o.orderId = i.orderId WHERE o.source = 'csv' AND o.shippedAt IS NULL AND i.fromStock = 1") > 0);
  S.env.WORKERS_PLAN = "paid";
  r = await S.admin({ org: "club", action: "importOrders", rows: orders(10, 2) });
  ok("on the paid plan ten go in one request", r.body.created === 10 && !r.body.left);
  delete S.env.WORKERS_PLAN;

  console.log("\n=== The pages ===");
  const today = new Date().toISOString().slice(0, 10);
  for (const [what, body] of Object.entries({ "Open orders": { action: "getOpenOrders" }, "Orders": { action: "getOrders" }, "Orders, all shops": { action: "getOrdersAllShops" }, "the Orders board": { action: "getBoardOrders" },
    "Home": { action: "getDashboard", today }, "20 orders again": { action: "getOrdersByIds", orderIds: ids }, "Blanks to order": { action: "getBlanksToOrder" }, "the transfer queue": { action: "getTransferQueue" },
    "the run queue": { action: "getRunQueue" }, "an order's profit": { action: "getOrderProfit", orderId: sent }, "Communications": { action: "getPendingCommunications" } })) await act(what, body);
})().catch((e) => { console.error(e); process.exit(1); });
