// Edit items on an order whose blanks are ordered or in (review 2026-12-22): an added line, a higher quantity or another
// garment used to count as having its blanks already, so nothing told anyone to buy them. Now such a line keeps its
// dates only while the stock on hand covers it; otherwise it is back on Blanks to order. Real SQL, real API.
process.env.TZ = "UTC";
const { budgetShop } = require("./testlib/budget-shop.js");
let failed = 0, finished = false;
const ok = (label, cond, got) => { if (!cond) failed++; console.log(label + ": " + !!cond); if (!cond && got !== undefined) console.log("   got " + JSON.stringify(got)); };
(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  d1._raw.exec(`INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (1, 'Plain cap', 'Sample Supply', 't', 't'), (2, 'Plain tote', 'Sample Supply', 't', 't');
    INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (1, 'Navy', 'OSFA', 0, 400), (2, 'Natural', 'OSFA', 0, 300);`);
  for (const [id, blank, color] of [["cap", 1, "Navy"], ["hat", 1, "Navy"], ["tote", 2, "Natural"]]) {
    await db.createProduct(d1, "club", { productId: id, type: "cap", name: "Example " + id, pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true });
    await db.setBlankLink(d1, "club", id, "", "OSFA", blank, color, "OSFA");
  }
  await db.publishShop(d1, "club", "test");
  const act = (b) => S.admin({ org: "club", ...b });
  const place = async (id, items) => {
    await db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" },
      items.map(([p, q]) => ({ productId: p, name: "Example " + p, type: "cap", size: "OSFA", qty: q, unitPrice: 10 })), { fillFromStock: true });
    await db.settleOrderBalance(d1, id, "paid");
    return d1.q("SELECT id FROM order_items WHERE orderId = ? ORDER BY id", id).map(r => r.id);
  };
  const receive = (blankId, color, qty) => act({ action: "receiveBlanks", blankId, lines: [{ color, size: "OSFA", qty, unitCost: 4 }], requestKey: "k" + Math.random() });
  // Raising the total leaves a balance due, and unpaid orders are listed only when asked for.
  const row = async (blankId = 1, includeUnpaid = true) => (await db.getBlanksToOrder(d1, { includeUnpaid })).suppliers.flatMap(s => s.rows).find(r => r.blankId === blankId) || { needed: 0, restockOnOrder: 0 };
  const line = (id) => d1.q("SELECT qty, blankOrderedAt o, blankReceivedAt r, blankVendor v FROM order_items WHERE id = ?", id)[0];
  const orderIn = (id) => !!d1.q("SELECT blankReceivedAt r FROM orders WHERE orderId = ?", id)[0].r;
  const edit = (orderId, updates, additions) => act({ action: "editOrder", orderId, updates: (updates || []).map(([itemId, productId, qty]) => ({ itemId, productId, size: "OSFA", qty, name: "x" })),
    additions: (additions || []).map(([productId, qty]) => ({ productId, size: "OSFA", qty })) });

  console.log("=== Blanks in, from stock ===");
  await receive(1, "Navy", 6);
  const [a] = await place("A-1", [["cap", 4]]);
  let r = await act({ action: "useBlanksFromStock", orderId: "A-1" });
  ok("4 caps set aside of 6 on the shelf", r.status === 200 && !!line(a).r && (await row()).needed === 0);
  r = await edit("A-1", [[a, "cap", 6]]);
  ok("raised to 6: the shelf covers it, so its blanks are still in", r.status === 200 && !!line(a).r && orderIn("A-1") && r.body.blanksAgain.length === 0 && (await row()).needed === 0, r.body);
  r = await edit("A-1", [[a, "cap", 10]]);
  let w = await row();
  ok("raised to 10: it needs blanks again, 10 with the 6 on the shelf free for it", !line(a).r && !orderIn("A-1") && w.needed === 10 && w.onHand - w.reserved === 6, w);
  ok("…left out while its new balance is due, unless unpaid orders are asked for", (await row(1, false)).needed === 0);
  await db.settleOrderBalance(d1, "A-1", "paid");
  ok("…and listed without asking once that is paid", (await row(1, false)).needed === 10);
  ok("…and the answer says so, for the person editing", r.body.blanksAgain.length === 1 && r.body.blanksAgain[0].qty === 10 && r.body.blanksAgain[0].inStock === 6, r.body.blanksAgain);
  r = await edit("A-1", [[a, "cap", 4]]);
  r = await act({ action: "useBlanksFromStock", orderId: "A-1" });
  r = await edit("A-1", [[a, "cap", 3]]);
  ok("a lower quantity changes nothing", !!line(a).r && orderIn("A-1") && r.body.blanksAgain.length === 0);

  console.log("\n=== A line added ===");
  r = await edit("A-1", [], [["tote", 5]]);
  ok("5 totes added: they are on Blanks to order, the caps keep theirs", (await row(2)).needed === 5 && !!line(a).r && !orderIn("A-1"), await row(2));
  ok("…and only the caps' blanks are set aside", (await db.getBlankReservations(d1))["1|Navy|OSFA"] === 3);

  console.log("\n=== Blanks on order ===");
  const [b] = await place("B-1", [["tote", 3]]);
  await db.markItemsBlankOrdered(d1, [b], { vendor: "Sample Supply", vendorOrderId: "PO-1" });
  const before = (await row(2)).needed;
  r = await edit("B-1", [[b, "tote", 5]]);
  w = await row(2);
  ok("raised from 3 to 5 while 3 are on order: all 5 are listed, with 3 already on order", !line(b).o && w.needed === before + 5 && w.restockOnOrder === 3, w);
  ok("…the answer says 3 of them are on order", r.body.blanksAgain[0].qty === 5 && r.body.blanksAgain[0].onOrder === 3, r.body.blanksAgain);
  ok("…and they are recorded under the supplier's order number", d1.q("SELECT reference FROM blank_restock_orders").some(x => x.reference === "PO-1, was for B-1"));

  console.log("\n=== Another garment ===");
  const [c] = await place("C-1", [["tote", 2]]);
  await db.markItemsBlankOrdered(d1, [c], { vendor: "Sample Supply", vendorOrderId: "PO-2" });
  d1._raw.exec(`UPDATE order_items SET blankReceivedAt = '2026-11-05T12:00:00Z' WHERE id = ${c}`);
  r = await edit("C-1", [[c, "cap", 2]]);
  ok("totes changed to caps, 3 caps free on the shelf: kept, now from stock", !!line(c).r && line(c).v === "In stock" && r.body.blanksAgain.length === 0, line(c));
  const [e] = await place("D-1", [["tote", 2]]);
  await db.markItemsBlankOrdered(d1, [e], { vendor: "Sample Supply", vendorOrderId: "PO-3" });
  d1._raw.exec(`UPDATE order_items SET blankReceivedAt = '2026-11-05T12:00:00Z' WHERE id = ${e}`);
  r = await edit("D-1", [[e, "cap", 2]]);
  ok("…with 1 free it isn't: caps are to buy", !line(e).r && r.body.blanksAgain.length === 1 && (await row(1)).needed === 2, await row(1));

  console.log("\n=== Orders from before each line kept its own dates ===");
  const [f] = await place("E-1", [["tote", 1]]);
  d1._raw.exec(`UPDATE order_items SET blankOrderedAt = NULL, blankReceivedAt = NULL WHERE orderId = 'E-1'; UPDATE orders SET blankOrderedAt = '2026-11-03T12:00:00Z', blankReceivedAt = '2026-11-04T12:00:00Z', blankVendor = 'Sample Supply' WHERE orderId = 'E-1'`);
  const totes = (await row(2)).needed;
  r = await edit("E-1", [], [["tote", 2]]);
  ok("only the order had the dates: its own line takes them, the added one needs blanks", line(f).r === "2026-11-04T12:00:00Z" && !orderIn("E-1") && (await row(2)).needed === totes + 2, await row(2));
  d1._raw.exec("UPDATE orders SET shippedAt = '2026-11-09T12:00:00Z' WHERE orderId = 'C-1'");
  r = await edit("C-1", [[c, "cap", 50]]);
  ok("a shipped order's lines are left as they were", !!line(c).r && r.body.blanksAgain.length === 0);
  finished = true;
})().catch((e) => { failed++; console.error(e); }).finally(() => { if (!finished) failed++; console.log(failed ? "\nFAILED " + failed : "\nall passed"); process.exit(failed ? 1 : 0); });
