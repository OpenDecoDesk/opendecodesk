process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// Letting go of stock: "Release set-aside stock…" on an unpaid order, and a refund of everything paid before the order is
// made. A partial refund, or one on an order already made, changes nothing. The real Worker and SQL; invented shop and people.
(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  const T = "2026-11-02T12:00:00.000Z";
  d1._raw.exec(`INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (1, 'Plain cap', 'Sample Supply', 't', 't');
    INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (1, 'Navy', 'OSFA', 10, 400);`);
  for (const id of ["cap", "hat"]) {
    await db.createProduct(d1, "club", { productId: id, type: "cap", name: "Example " + id, pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true });
    await db.setBlankLink(d1, "club", id, "", "OSFA", 1, "Navy", "OSFA");
  }
  d1._raw.exec("INSERT INTO ready_to_ship (orgId, productId, size, quantity, updatedAt) VALUES ('club', 'cap', '', 4, 't')");
  await db.publishShop(d1, "club", "test");
  const place = (orderId, ...items) => db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: T },
    items.map(([productId, qty]) => ({ productId, name: "Example " + productId, type: "cap", size: "OSFA", qty, unitPrice: 10 })), { fillFromStock: true });
  const act = (body) => S.admin({ org: "club", ...body });
  const order = (id) => db.getOrderById(d1, id);
  const capsHeld = async () => (await db.getFinishedStock(d1, "club", "cap")).sizes.reduce((n, r) => n + r.setAside, 0);
  const blanksHeld = async () => (await db.getBlankReservations(d1))["1|Navy|OSFA"] || 0;
  const toOrder = async () => (await db.getBlanksToOrder(d1)).suppliers.flatMap(s => s.rows).filter(r => r.blankId === 1).reduce((n, r) => ({ needed: n.needed + r.needed, reserved: n.reserved + r.reserved }), { needed: 0, reserved: 0 });
  const needsBlanks = async (qty) => (await db.getShipEstimateInputs(d1, "club", [{ productId: "hat", size: "OSFA", qty }])).needsBlanks;
  const pay = async (id) => { await db.settleOrderBalance(d1, id, "paid"); };
  const refund = async (id, amount) => act({ action: "recordRefund", orderId: id, amount, method: "check" });
  const clear = (id) => db.voidOrder(d1, id, "done with");

  console.log("=== Release set-aside stock ===");
  await place("A-1", ["cap", 3], ["hat", 6]);
  let r = await act({ action: "releaseSetAsideStock", orderId: "A-1" });
  ok("nothing set aside: refused, saying so", r.status === 409 && /No stock is set aside/.test(r.body.message));
  await act({ action: "useBlanksFromStock", orderId: "A-1" });
  ok("set aside: 3 caps and 6 blanks held", (await capsHeld()) === 3 && (await blanksHeld()) === 6);
  r = await act({ action: "releaseSetAsideStock", orderId: "A-1" });
  let o = await order("A-1");
  ok("released: both free again", r.status === 200 && r.body.lines.length === 2 && (await capsHeld()) === 0 && (await blanksHeld()) === 0);
  ok("…the order is open, unpaid and waiting for its blanks", !o.voidedAt && !o.paid && !o.blankOrderedAt && !o.blankReceivedAt && !o.blankVendor && !o.items.some(i => i.fromStock || i.blankReceivedAt));
  ok("…and it's in the audit log", d1.q("SELECT 1 FROM audit_log WHERE action = 'order.stock_released' AND orderId = 'A-1'").length === 1);
  r = await act({ action: "useBlanksFromStock", orderId: "A-1" });
  ok("it can be set aside again", r.status === 200 && (await capsHeld()) === 3 && (await blanksHeld()) === 6);
  await pay("A-1");
  r = await act({ action: "releaseSetAsideStock", orderId: "A-1" });
  ok("a paid order holds its stock: not released", r.status === 409 && (await capsHeld()) === 3 && (await blanksHeld()) === 6);
  r = await act({ action: "releaseSetAsideStock", orderId: "A-1", org: "other" });
  ok("another shop's order isn't found", r.status === 404);

  console.log("\n=== A refund ===");
  const total = (await order("A-1")).amountReceived;
  r = await refund("A-1", 5);
  ok("a partial refund keeps the stock held", r.status === 200 && r.body.refundedInFull === false && (await capsHeld()) === 3 && (await blanksHeld()) === 6);
  r = await refund("A-1", total - 5);
  o = await order("A-1");
  ok("the rest refunded: everything is let go", r.status === 200 && r.body.refundedInFull === true && (await capsHeld()) === 0 && (await blanksHeld()) === 0);
  ok("…the order says so, and its blank dates went with it", o.refundedInFull === true && !o.blankReceivedAt && !o.items.some(i => i.fromStock || i.blankReceivedAt));
  ok("…and it isn't on Blanks to order, nor counted by the cart", (await toOrder()).needed === 0 && !(await needsBlanks(10)));
  r = await act({ action: "useBlanksFromStock", orderId: "A-1" });
  ok("staff can still set stock aside for it", r.status === 200 && (await capsHeld()) === 3 && (await blanksHeld()) === 6);
  await db.addOrderPayment(d1, "A-1", -1, "Stripe refund", "", { method: "check", kind: "refund", withinKept: true });
  ok("a refund that is refused (nothing is kept) doesn't let that go", (await capsHeld()) === 3 && (await blanksHeld()) === 6);
  r = await act({ action: "releaseSetAsideStock", orderId: "A-1" });
  ok("…and Release does", r.status === 200 && (await capsHeld()) === 0 && (await blanksHeld()) === 0);
  await db.addOrderPayment(d1, "A-1", total, "Paid again", "", { method: "check" });
  o = await order("A-1");
  ok("paid again: it takes its finished caps again and needs its 6 blanks", !o.refundedInFull && (await capsHeld()) === 3 && (await toOrder()).needed === 6);
  await clear("A-1");

  console.log("\n=== Card refund, with its shipping part ===");
  await place("C-1", ["hat", 4]); await pay("C-1");
  await act({ action: "useBlanksFromStock", orderId: "C-1" });
  const c = (await order("C-1")).amountReceived, card = () => db.addOrderPayment(d1, "C-1", -c, "Stripe refund", "re_example", { method: "card", kind: "refund", shippingCents: 100, reduceShippingPaid: true });
  ok("paid, its 4 blanks taken from stock", (await blanksHeld()) === 4);
  await card();
  ok("refunded in full: they're free", (await blanksHeld()) === 0);
  await act({ action: "useBlanksFromStock", orderId: "C-1" }); await card();
  ok("the webhook sent again doesn't undo what staff set aside since", (await blanksHeld()) === 4);
  await clear("C-1");

  console.log("\n=== Blanks from a supplier, and orders past being made ===");
  await place("W-1", ["hat", 1]); await pay("W-1");   // another order that needs one
  await place("V-1", ["hat", 2]); await pay("V-1");
  d1._raw.exec(`UPDATE order_items SET blankOrderedAt = '${T}', blankReceivedAt = '${T}', blankVendor = 'Sample Supply' WHERE orderId = 'V-1'; UPDATE orders SET blankOrderedAt = '${T}', blankReceivedAt = '${T}', blankVendor = 'Sample Supply' WHERE orderId = 'V-1'`);
  ok("blanks received for it are held", (await blanksHeld()) === 2 && (await toOrder()).reserved === 2);
  await refund("V-1", (await order("V-1")).amountReceived);
  ok("refunded: free for others, and when they came is kept", (await blanksHeld()) === 0 && (await toOrder()).reserved === 0 && (await toOrder()).needed === 1 && !!(await order("V-1")).blankReceivedAt);
  await clear("W-1");
  await place("M-1", ["cap", 1]); await pay("M-1");
  await act({ action: "setFulfillmentStage", orderId: "M-1", stage: "manufactured" });
  const left = d1.q("SELECT quantity FROM ready_to_ship WHERE productId = 'cap'")[0].quantity;
  await refund("M-1", (await order("M-1")).amountReceived);
  o = await order("M-1");
  ok("an order already made keeps what it was made from", o.items[0].fromStock === true && !!o.manufacturedAt && !o.refundedInFull && d1.q("SELECT quantity FROM ready_to_ship WHERE productId = 'cap'")[0].quantity === left);
  await place("B-1", ["hat", 1]); await pay("B-1");
  await act({ action: "useBlanksFromStock", orderId: "B-1" });
  d1._raw.exec(`UPDATE order_items SET decStartedAt = '${T}' WHERE orderId = 'B-1'`);
  await refund("B-1", (await order("B-1")).amountReceived);
  ok("a blank already being worked on isn't given to another order", (await blanksHeld()) === 1);

  console.log("\n=== Paid by gift card ===");
  await clear("B-1");
  await place("G-1", ["hat", 3]);
  const made = await db.issueGiftCard(d1, { amountCents: 50000, orgId: "club" });
  const spent = await db.redeemGiftCard(d1, { cardId: made.id || (made.card && made.card.id), orderId: "G-1" });
  await act({ action: "useBlanksFromStock", orderId: "G-1" });
  const heldThen = await blanksHeld();
  const back = await db.refundToGiftCard(d1, { paymentId: spent.paymentId });
  ok("put back on the gift card: its blanks are free", spent.ok && back.ok && heldThen === 3 && (await blanksHeld()) === 0);
})().catch(e => { console.error(e); ok("test603 ran to the end", false); });
