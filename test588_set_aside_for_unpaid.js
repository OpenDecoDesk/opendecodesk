process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// "Set aside stock…" on an unpaid order: staff can have it hold finished pieces, and blanks for the rest, before it's
// paid (db.js useBlanksFromStock). Nothing else an unpaid order does holds any: the stock screens, Blanks to order and
// the cart's ship date all say so. The real Worker and SQL; invented shop and people.
(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  const T = "2026-11-02T12:00:00.000Z";
  d1._raw.exec(`INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (1, 'Plain cap', 'Sample Supply', 't', 't');
    INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (1, 'Navy', 'OSFA', 10, 400);`);
  for (const id of ["cap", "hat", "odd"]) {
    await db.createProduct(d1, "club", { productId: id, type: "cap", name: "Example " + id, pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true });
    if (id !== "odd") await db.setBlankLink(d1, "club", id, "", "OSFA", 1, "Navy", "OSFA");
  }
  d1._raw.exec("INSERT INTO ready_to_ship (orgId, productId, size, quantity, updatedAt) VALUES ('club', 'cap', '', 4, 't')");
  await db.publishShop(d1, "club", "test");
  const place = (orderId, ...items) => db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: T },
    items.map(([productId, qty]) => ({ productId, name: "Example " + productId, type: "cap", size: "OSFA", qty, unitPrice: 10 })), { fillFromStock: true });
  const act = async (body) => S.admin({ org: "club", ...body });
  const setAside = (orderId) => act({ action: "useBlanksFromStock", orderId });
  const capsFree = async () => (await db.getReadyToShipByOrg(d1, "club")).find(r => r.productId === "cap").quantity;
  const capsHeld = async () => (await db.getFinishedStock(d1, "club", "cap")).sizes.reduce((n, r) => n + r.setAside, 0);
  const blanksHeld = async () => (await db.getBlankReservations(d1))["1|Navy|OSFA"] || 0;
  const order = (id) => db.getOrderById(d1, id);
  const est = async (productId, qty) => (await db.getShipEstimateInputs(d1, "club", [{ productId, size: "OSFA", qty }]));

  console.log("=== Unpaid: nothing held ===");
  await place("U-1", ["cap", 3], ["hat", 6]);
  ok("no finished pieces and no blanks are held for it", (await capsFree()) === 4 && (await blanksHeld()) === 0);
  ok("a cart's ship date counts all 4 finished caps and all 10 blanks as free", (await est("cap", 4)).cartJobs.length === 0 && !(await est("hat", 10)).needsBlanks && (await est("hat", 11)).needsBlanks);
  d1._raw.exec("UPDATE orders SET paid = 1, paidForWork = 1 WHERE orderId = 'U-1'");
  ok("…and once an order like it is paid, its 6 blanks and 3 more are spoken for", !(await est("hat", 1)).needsBlanks && (await est("hat", 2)).needsBlanks);
  d1._raw.exec("UPDATE orders SET paid = 0, paidForWork = 0 WHERE orderId = 'U-1'");

  console.log("\n=== Set aside ===");
  let r = await setAside("U-1");
  ok("staff set stock aside for it: 3 finished caps, and blanks for the 6 hats", r.status === 200 && r.body.lines.map(l => l.qty + (l.finished ? " finished" : " blanks")).sort().join() === "3 finished,6 blanks");
  ok("both are held now", (await capsFree()) === 1 && (await capsHeld()) === 3 && (await blanksHeld()) === 6);
  let o = await order("U-1");
  ok("the order says so, and is still unpaid", o.items[0].fromStock === true && !!o.blankReceivedAt && !o.paid && !db.workCleared(o));
  ok("the cart's ship date leaves those alone", (await est("cap", 1)).cartJobs.length === 0 && (await est("cap", 2)).cartJobs.length > 0 && !(await est("hat", 4)).needsBlanks && (await est("hat", 5)).needsBlanks);
  const log = d1.q("SELECT detail FROM audit_log WHERE action = 'order.blanks_from_stock' AND orderId = 'U-1'");
  ok("…it's in the audit log, as done while unpaid", log.length === 1 && JSON.parse(log[0].detail).unpaid === true);
  r = await act({ action: "setFulfillmentStage", orderId: "U-1", stage: "manufactured" });
  ok("it still can't be marked made before it's paid", r.status === 409 && /isn't paid/.test(r.body.message) && !(await order("U-1")).manufacturedAt);
  r = await setAside("U-1");
  ok("asked again: nothing more to set aside, and nothing is held twice", r.status === 409 && (await capsHeld()) === 3 && (await blanksHeld()) === 6);

  console.log("\n=== All of it or none ===");
  await place("U-2", ["cap", 1], ["hat", 5]);
  r = await setAside("U-2");
  ok("5 blanks wanted and 4 free: refused, saying so", r.status === 409 && /need 5, 4 free/.test(r.body.message));
  ok("…and the finished cap it could have had isn't kept either", (await capsFree()) === 1 && !(await order("U-2")).items.some(i => i.fromStock || i.blankReceivedAt));
  await place("U-3", ["odd", 1]);
  r = await setAside("U-3");
  ok("an item with no blank linked is refused, saying so", r.status === 409 && /isn't linked to a blank/.test(r.body.message));
  await place("U-4", ["cap", 1]);
  r = await setAside("U-4");
  o = await order("U-4");
  ok("an order the shelf covers whole: just the finished piece", r.status === 200 && r.body.lines.length === 1 && r.body.lines[0].finished && o.allFromStock === true && (await capsFree()) === 0 && (await blanksHeld()) === 6);

  console.log("\n=== Paid later, and let go ===");
  await db.settleOrderBalance(d1, "U-1", "paid");
  ok("paid: it keeps what was set aside, no more", (await capsHeld()) === 4 && (await blanksHeld()) === 6);
  r = await act({ action: "setFulfillmentStage", orderId: "U-1", stage: "manufactured" });
  ok("…and is made from it: 1 finished cap and 4 blanks are left", r.status === 200 && d1.q("SELECT quantity FROM ready_to_ship WHERE productId = 'cap'")[0].quantity === 1 && d1.q("SELECT quantity FROM blank_sizes WHERE blankId = 1")[0].quantity === 4);
  await db.addOrderPayment(d1, "U-4", 5, "Check", "", { method: "check" });
  ok("a part payment on the other doesn't let go of what staff set aside", (await capsHeld()) === 1);
  await db.setOrderDates(d1, "U-4", { blankOrderedAt: null, blankReceivedAt: null });
  ok("Dates… with the blank dates cleared lets go of it", (await capsHeld()) === 0 && (await capsFree()) === 1 && !(await order("U-4")).items[0].fromStock);
  await setAside("U-4");
  const held = await capsHeld();
  await db.voidOrder(d1, "U-4", "Never paid");
  ok("…and so does voiding the order", held === 1 && (await capsHeld()) === 0 && (await capsFree()) === 1);

  console.log("\n=== Two orders after the same piece ===");
  await place("R-1", ["cap", 1]); await place("R-2", ["cap", 1]);
  const both = await Promise.allSettled(["R-1", "R-2"].map(id => db.useBlanksFromStock(d1, id)));
  ok("set aside at once for the last one: one order has it; the other gets a blank to make it", (await capsHeld()) === 1 && both.every(x => x.status === "fulfilled") &&
    both.filter(x => x.value.lines[0].finished).length === 1 && (await blanksHeld()) === 1);
})().catch(e => { console.error(e); ok("test588 ran to the end", false); });
