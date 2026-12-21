process.env.TZ = "UTC";
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// An unpaid order holds no finished stock. It takes its pieces at the moment it is cleared to start, by every way an
// order can be (db.js stockOnClearing_), once, and only while they are free; and gives back what nobody has begun if it
// goes back to unpaid. Real SQL on schema.sql; every shop, person and product is invented.
const T = "2026-11-02T12:00:00.000Z";
(async () => {
  const db = await import("./functions/_lib/db.js");
  const fresh = async (onHand = 5) => {
    const d1 = await createD1();
    d1._raw.exec(fs.readFileSync(__dirname + "/schema.sql", "utf8"));
    await db.createOrg(d1, { orgId: "club", subdomain: "club", name: "Example Club", ready: true });
    for (const [productId, more] of [["mug", {}], ["cap", {}], ["bag", {}]]) await db.createProduct(d1, "club", { productId, type: "cap", name: "Example " + productId, pricingMode: "flat", flatPrice: 10, visible: true, ...more });
    d1._raw.exec(`INSERT INTO ready_to_ship (orgId, productId, size, quantity, updatedAt) VALUES ('club','mug','',${onHand},'t'), ('club','cap','',${onHand},'t')`);
    return d1;
  };
  const item = (productId, qty, more = {}) => ({ productId, name: "Example " + productId, type: "cap", size: "OSFA", qty, unitPrice: 10, ...more });
  const place = (d1, orderId, items, more = {}, opts = {}) => db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: T, ...more }, items, { fillFromStock: true, ...opts });
  const lines = (d1, id) => d1.q("SELECT fromStock FROM order_items WHERE orderId = ? ORDER BY id", id).map(r => r.fromStock).join("");
  const free = async (d1, productId = "mug") => (await db.getReadyToShipByOrg(d1, "club")).find(r => r.productId === productId).quantity;
  const cleared = async (d1, id) => db.workCleared(await db.getOrderById(d1, id));

  console.log("=== Placed and unpaid ===");
  let d1 = await fresh();
  await place(d1, "A", [item("mug", 2), item("bag", 1), item("mug", 1, { personalized: true, persName: "Sam" })]);
  ok("an unpaid order takes nothing: all 5 are still for sale", lines(d1, "A") === "000" && (await free(d1)) === 5);

  console.log("\n=== Every way an order is cleared to start ===");
  const ways = {
    "a payment recorded in full": (x) => db.addOrderPayment(x, "A", 40, "Check", "", { method: "check" }),
    "a card payment (Stripe's reference on it)": (x) => db.addOrderPayment(x, "A", 40, "Stripe", "pi_example_1", { method: "card" }),
    "marked as paid": (x) => db.settleOrderBalance(x, "A", "paid"),
    "a gift card": async (x) => { const c = await db.issueGiftCard(x, { amountCents: 9000, kind: "promo", reason: "test" }); if (c.error) throw new Error(c.error);
      const r = await db.redeemGiftCard(x, { cardId: c.id, orderId: "A", requestKey: "gift-key-1" }); if (r.error) throw new Error(r.error); },
    "pay on delivery": (x) => db.setOrderPayOnDelivery(x, "A", true),
    "Net 30 with its PO accepted": (x) => db.setOrderTerms(x, "A", { net30: true, poNumber: "PO-1", accept: true, by: "Pat" }),
    "Net 30, the PO accepted later": async (x) => { await db.setOrderTerms(x, "A", { net30: true, poNumber: "PO-1", typedByCustomer: true });
      if (await cleared(x, "A") || lines(x, "A") !== "000") throw new Error("taken before the PO was accepted"); await db.acceptOrderPo(x, "A", "Pat"); },
    "the last unpaid thing refunded away: the unpaid line cancelled": async (x) => { await db.addOrderPayment(x, "A", 30, "Check", "", { method: "check" });
      if (lines(x, "A") !== "000") throw new Error("taken on a part payment"); await db.cancelLineItem(x, x.q("SELECT id FROM order_items WHERE productId = 'bag'")[0].id); },
  };
  for (const [name, pay] of Object.entries(ways)) {
    const x = await fresh();
    await place(x, "A", [item("mug", 2), item("bag", 1), item("mug", 1, { personalized: true, persName: "Sam" })]);
    let err = ""; try { await pay(x); } catch (e) { err = e.message; }
    ok(`${name}: the 2 plain mugs come from stock, the rest is made${err ? " — " + err : ""}`, !err && lines(x, "A") === "100" && (await free(x)) === 3);
  }
  {
    const x = await fresh();
    await place(x, "A", [item("mug", 2)]);
    x._raw.exec("UPDATE orders SET net30HeldAt = '" + T + "', poNumber = 'PO-9', poAcceptedAt = '" + T + "' WHERE orderId = 'A'");
    await db.confirmNet30Hold(x, "A");
    ok("Net 30 asked for at checkout, once it's confirmed", (await cleared(x, "A")) && lines(x, "A") === "1");
  }
  {
    const x = await fresh();
    await place(x, "F", [item("mug", 2, { unitPrice: 0 })]);
    await db.settleOrderBalance(x, "F", "Nothing to pay");
    ok("an order with nothing to pay, once it's settled", (await cleared(x, "F")) && lines(x, "F") === "1");
  }
  {
    const x = await fresh();
    await place(x, "H", [item("mug", 2)], {}, { handedOver: true });
    ok("a sale already handed over takes its pieces as it's written, before its payment is", lines(x, "H") === "1");
  }

  console.log("\n=== Once, and only while they're free ===");
  await db.addOrderPayment(d1, "A", 40, "Stripe", "pi_same", { method: "card" });
  await db.addOrderPayment(d1, "A", 40, "Stripe", "pi_same", { method: "card" });
  ok("the same card payment told twice takes the 2 once", lines(d1, "A") === "100" && (await free(d1)) === 3);
  await place(d1, "B", [item("mug", 3)]); await place(d1, "C", [item("mug", 3)]);
  await Promise.all(["B", "C"].map(id => db.settleOrderBalance(d1, id, "paid")));
  ok("two orders paid at once for the last 3: one gets them, the other is made as usual", [lines(d1, "B"), lines(d1, "C")].sort().join() === "0,1" && (await free(d1)) === 0 &&
    (await cleared(d1, "B")) && (await cleared(d1, "C")));
  await place(d1, "D", [item("cap", 3), item("cap", 3), item("cap", 2)]);
  await db.settleOrderBalance(d1, "D", "paid");
  ok("an order's own lines share what's on hand: of 3, 3 and 2 with 5 there, the first and last fit", lines(d1, "D") === "101" && (await free(d1, "cap")) === 0);

  console.log("\n=== A line already begun, bought for, cancelled or changed isn't taken off its way ===");
  const begun = { "its blanks are ordered": "UPDATE order_items SET blankOrderedAt = 't'", "a piece is made": "UPDATE order_items SET manufacturedQty = 1", "it's on a machine": "UPDATE order_items SET decStartedAt = 't'",
    "it's cancelled": "UPDATE order_items SET cancelDate = 't' WHERE productId = 'mug'", "it's the customer's own garment": "UPDATE order_items SET customerOwned = 1",
    "the whole order's blanks were marked ordered": "UPDATE orders SET blankOrderedAt = 't'", "a run has started on it": "INSERT INTO production_runs (itemId, orderId, orgId, status, startedAt, createdAt) SELECT id, orderId, orgId, 'running', 't', 't' FROM order_items" };
  for (const [name, sql] of Object.entries(begun)) {
    const x = await fresh(); await place(x, "A", [item("mug", 2), item("bag", 1)]);
    let err = ""; try { x._raw.exec(sql); await db.settleOrderBalance(x, "A", "paid"); } catch (e) { err = e.message; }
    ok(`${name}: it takes no stock${err ? " — " + err : ""}`, !err && lines(x, "A") === "00" && (await free(x)) === 5 && (await cleared(x, "A")));
  }

  console.log("\n=== Back to unpaid ===");
  d1 = await fresh();
  await place(d1, "A", [item("mug", 2)]);
  const pay = async (id, n) => { await db.addOrderPayment(d1, id, n, "Check", "", { method: "check" }); return d1.q("SELECT max(id) id FROM order_payments")[0].id; };
  let p = await pay("A", 20);
  await db.voidPayment(d1, p, "Entered by mistake");
  ok("its payment voided: the pieces are for sale again", lines(d1, "A") === "0" && (await free(d1)) === 5);
  await pay("A", 20);
  ok("…paid again: it takes them again", lines(d1, "A") === "1" && (await free(d1)) === 3);
  await place(d1, "P", [item("mug", 1)]);
  await db.setOrderPayOnDelivery(d1, "P", true);
  const during = lines(d1, "P");
  await db.setOrderPayOnDelivery(d1, "P", false);
  ok("pay on delivery taken off: given back", during === "1" && lines(d1, "P") === "0" && (await free(d1)) === 3);
  await place(d1, "M", [item("mug", 1)]);
  p = await pay("M", 10);
  await db.setFulfillmentStage(d1, "M", "manufactured");
  await db.voidPayment(d1, p, "Entered by mistake");
  ok("pieces already pulled for it stay pulled", lines(d1, "M") === "1" && d1.q("SELECT quantity FROM ready_to_ship WHERE productId = 'mug'")[0].quantity === 4 && (await free(d1)) === 2);

  console.log("\n=== Orders from before this rule ===");
  d1 = await fresh();
  await place(d1, "OLD", [item("mug", 4)]);
  d1._raw.exec("UPDATE order_items SET fromStock = 1 WHERE orderId = 'OLD'");
  ok("an unpaid order that was marked as filled from stock holds none of it", (await free(d1)) === 5);
  ok("…and doesn't say it does", (await db.getOrderById(d1, "OLD")).items[0].fromStock === false);
  await place(d1, "NEW", [item("mug", 3)]);
  await db.settleOrderBalance(d1, "NEW", "paid");
  ok("a paid order can have the pieces", lines(d1, "NEW") === "1" && (await free(d1)) === 2);
  await db.settleOrderBalance(d1, "OLD", "paid");
  ok("the old one paid later, with 2 left of the 4 it wants: it's made as usual", lines(d1, "OLD") === "0" && (await free(d1)) === 2);

  console.log("\n=== The lines of an order changed ===");
  await place(d1, "E", [item("mug", 1)]);
  const eid = d1.q("SELECT id FROM order_items WHERE orderId = 'E'")[0].id;
  await db.updateOrderItem(d1, eid, item("mug", 2));
  ok("an unpaid order's line changed takes nothing", lines(d1, "E") === "0" && (await free(d1)) === 2);
  await db.settleOrderBalance(d1, "E", "paid");
  await db.updateOrderItem(d1, eid, item("mug", 1));
  ok("a paid one's keeps its place in stock", lines(d1, "E") === "1" && (await free(d1)) === 1);
  await db.cancelLineItem(d1, eid);
  ok("…and cancelled, it's free again", (await free(d1)) === 2);
})().catch(e => { console.error(e); ok("test587 ran to the end", false); });
