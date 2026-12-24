// Pieces with no cost are pieces all the same: finished stock entered with a count and no cost goes back on the shelf when
// the order it was pulled for is voided or its line cancelled, as stock with a cost always did. And a made line whose only
// cost is its transfers' still has its blanks to take out ("Use blanks for past orders"). Real API and database; invented.
process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship; UPDATE products SET reorderQr = ''");
  const { wrong, worth } = require("./testlib/stock-books")(S);
  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });
  let no = 0;
  const order = async (qty, { made = qty, items } = {}) => {
    const orderId = "F-" + (++no);
    await db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" }, items || [{ productId: "p3", name: "Mug", type: "cap", size: "OSFA", qty, unitPrice: 15 }]);
    d1._raw.exec(`UPDATE order_items SET fromStock = 1 WHERE orderId = '${orderId}'`);
    const line = d1.q("SELECT id FROM order_items WHERE orderId = ? ORDER BY id", orderId)[0].id;
    for (let i = 0; i < made; i++) await db.markItemPieceManufactured(d1, orderId, line, "2026-11-03T12:00:00.000Z");
    return { orderId, line };
  };
  const shelf = () => (d1.q("SELECT quantity q, avgCostCents c FROM ready_to_ship WHERE orgId = 'club' AND productId = 'p3'")[0] || { q: 0, c: 0 });
  const returns = (id) => d1.q("SELECT qtyDelta q, unitCostCents c FROM finished_goods_movements WHERE orderId = ? AND kind = 'return'", id);

  console.log("=== Finished pieces with no cost ===");
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 10 });
  ok("10 counted onto the shelf with no cost", shelf().q === 10 && shelf().c === 0);
  const a = await order(4);
  ok("an order pulls 4", shelf().q === 6);
  await db.voidOrder(d1, a.orderId, "Changed their mind");
  ok("voided before it shipped, its 4 are back on the shelf", shelf().q === 10 && returns(a.orderId).length === 1 && returns(a.orderId)[0].q === 4 && returns(a.orderId)[0].c === 0 && !(await wrong()).length);
  await db.voidOrder(d1, a.orderId, "again");
  ok("voiding it again puts nothing back a second time", shelf().q === 10 && returns(a.orderId).length === 1);
  const b = await order(3);
  await act({ action: "cancelLineItem", orderId: b.orderId, sheetRow: b.line, reason: "x" });
  ok("a line cancelled puts its 3 back", shelf().q === 10 && returns(b.orderId).length === 1);
  await db.voidOrder(d1, b.orderId, "x");
  ok("…and voiding the rest of that order after it doesn't put them back twice", shelf().q === 10 && returns(b.orderId).length === 1);
  // A line counted as made without every piece having been pulled (raised after it was made): what was pulled goes back.
  const c = await order(2);
  d1._raw.exec(`UPDATE order_items SET qty = 5, manufacturedQty = 5 WHERE id = ${c.line}`);
  await db.voidOrder(d1, c.orderId, "x");
  ok("an order that pulled 2 of its 5 puts 2 back, not 5", shelf().q === 10 && returns(c.orderId)[0].q === 2 && !(await wrong()).length);
  const d = await order(4);
  await Promise.all([db.voidOrder(d1, d.orderId, "x"), db.voidOrder(d1, d.orderId, "x"), db.cancelLineItemWithReason(d1, d.line, "x")]);
  ok("voided twice and cancelled at the same moment: once", shelf().q === 10 && returns(d.orderId).length === 1);
  const e = await order(4);
  d1._raw.exec(`UPDATE orders SET shippedAt = '2026-11-04' WHERE orderId = '${e.orderId}'`);
  await db.voidOrder(d1, e.orderId, "x");
  ok("one that shipped stays gone", shelf().q === 6 && !returns(e.orderId).length && !(await wrong()).length);

  console.log("=== With a cost, as before ===");
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 0 });
  d1._raw.exec("UPDATE ready_to_ship SET avgCostCents = 333");
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 10 });
  const value = (await worth()).finished, f = await order(3);
  ok("3 pulled at $3.33 cost the line $9.99", d1.q("SELECT cogsCents c FROM order_items WHERE id = ?", f.line)[0].c === 999 && shelf().q === 7);
  await db.voidOrder(d1, f.orderId, "x");
  ok("voided: back at $3.33, the line's cost cleared, the value as it was", shelf().q === 10 && shelf().c === 333 && returns(f.orderId)[0].c === 333 && d1.q("SELECT cogsCents c FROM order_items WHERE id = ?", f.line)[0].c === 0 && (await worth()).finished === value && !(await wrong()).length);
  await db.voidOrder(d1, f.orderId, "x");
  ok("…once", shelf().q === 10 && returns(f.orderId).length === 1);

  console.log("=== A made line whose only cost is its transfers' ===");
  // p2: made while its size was linked to no blank, so only its transfer was used; linked since.
  const free = await db.createTransfer(d1, { name: "Free sheet" }), paid = await db.createTransfer(d1, { name: "Paid sheet" });
  await db.receiveTransferSheet(d1, { rows: [{ transferId: free, count: 20, pctOfSheet: 100 }], totalCents: 0, receivedAt: "2026-11-01" });
  await db.receiveTransferSheet(d1, { rows: [{ transferId: paid, count: 20, pctOfSheet: 100 }], totalCents: 3000, receivedAt: "2026-11-01" });
  d1._raw.exec("DELETE FROM product_blank_links WHERE productId = 'p2'");
  const withSheet = async (tid) => {
    const { orderId, line } = await order(2, { made: 0, items: [{ productId: "p2", name: "Tote", type: "cap", size: "OSFA", qty: 2, unitPrice: 18, config: { garmentColor: "", locations: [{ location: "front", label: "Front", kind: "transfer", graphicName: "x", transferId: tid }] } }] });
    d1._raw.exec(`UPDATE order_items SET fromStock = 0 WHERE orderId = '${orderId}'`);
    await db.setFulfillmentStage(d1, orderId, "manufactured", { at: "2026-11-05T12:00:00.000Z" });
    return line;
  };
  const l0 = await withSheet(free), l1 = await withSheet(paid);
  const cost = (id) => d1.q("SELECT cogsCents c FROM order_items WHERE id = ?", id)[0].c;
  ok("made: one used 2 free transfers, one 2 at $1.50; neither used a blank", cost(l1) === 300 && !cost(l0) && d1.q("SELECT COUNT(*) n FROM inventory_movements WHERE kind = 'consume' AND itemId IN (?, ?)", l0, l1)[0].n === 0);
  await db.receiveBlanks(d1, { blankId: 502, lines: [{ color: "", size: "OSFA", qty: 10, unitCost: 4 }], receivedAt: "2026-11-01T12:00:00.000Z" });
  await db.setBlankLink(d1, "club", "p2", "", "OSFA", 502, "", "OSFA");
  let p = await act({ action: "previewBlankCatchUp" });
  const got = (id) => p.body.lines.find(l => l.itemId === id);
  ok("linked now, both are offered under Use blanks for past orders", !!got(l0) && !!got(l1) && got(l1).unitCost === 4 && got(l1).oldCost === null);
  await act({ action: "applyBlankCatchUp", itemIds: [l0, l1] });
  const left = d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = 502 AND color = '' AND size = 'OSFA'")[0].q;
  ok("applied: 4 blanks out, and each line costs its blanks and its transfers ($8 and $11)", left === 6 && cost(l0) === 800 && cost(l1) === 1100 && !(await wrong()).length);
  await act({ action: "applyBlankCatchUp", itemIds: [l0, l1] });
  p = await act({ action: "previewBlankCatchUp" });
  ok("applied again, nothing more is taken and nothing is left to offer", d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = 502 AND color = '' AND size = 'OSFA'")[0].q === 6 && !got(l0) && !got(l1));
  // An old estimate that its transfers were added to: the estimate stood for the blanks, and is replaced, not added to.
  const l2 = await withSheet(paid);
  d1._raw.exec(`DELETE FROM inventory_movements WHERE itemId = ${l2}; UPDATE order_items SET cogsCents = 550 + 300, cogsSource = 'consumed' WHERE id = ${l2}`);
  d1._raw.exec("UPDATE blank_sizes SET quantity = (SELECT SUM(qtyDelta) FROM inventory_movements m WHERE m.blankId = 502 AND m.color = '' AND m.size = 'OSFA' AND m.voidedAt IS NULL) WHERE blankId = 502 AND color = '' AND size = 'OSFA'");
  p = await act({ action: "previewBlankCatchUp" });
  ok("a line with a $5.50 estimate and $3 of transfers shows the estimate it replaces", got(l2) && got(l2).oldCost === 5.5);
  await act({ action: "applyBlankCatchUp", itemIds: [l2] });
  ok("…and ends at its blanks and transfers, $11", cost(l2) === 1100 && !(await wrong()).length);

  console.log("=== Shipped without being marked made ===");
  const stock = () => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = 502 AND color = '' AND size = 'OSFA'")[0].q, sheets = () => d1.q("SELECT quantity q FROM transfers WHERE id = ?", paid)[0].q;
  await db.receiveBlanks(d1, { blankId: 502, lines: [{ color: "", size: "OSFA", qty: 20, unitCost: 4 }], receivedAt: "2026-11-01T12:00:00.000Z" });
  const shipped = async (made = 0) => {
    const { orderId, line } = await order(3, { made: 0, items: [{ productId: "p2", name: "Tote", type: "cap", size: "OSFA", qty: 3, unitPrice: 18, config: { garmentColor: "", locations: [{ location: "front", label: "Front", kind: "transfer", graphicName: "x", transferId: paid }] } }] });
    d1._raw.exec(`UPDATE order_items SET fromStock = 0 WHERE orderId = '${orderId}'`);
    for (let i = 0; i < made; i++) await db.markItemPieceManufactured(d1, orderId, line);
    await db.setFulfillmentStage(d1, orderId, "shipped");
    return { orderId, line };
  };
  const catchUp = async (line) => { await act({ action: "applyBlankCatchUp", itemIds: [line] }); const t = await db.planTransferCatchUp(d1); if (t.lines.length) await db.applyTransferCatchUp(d1, t); };
  let b0 = stock(), t0 = sheets(), s = await shipped();
  ok("shipped, not marked made: nothing has come out", stock() === b0 && sheets() === t0);
  await catchUp(s.line);
  ok("Use blanks for past orders takes its 3 blanks", stock() === b0 - 3);
  await db.setFulfillmentStage(d1, s.orderId, "manufactured");
  ok("marked made afterwards, it takes its transfers and no more blanks", stock() === b0 - 3 && sheets() === t0 - 3 && !(await wrong()).length);
  ok("…and costs 3 blanks and 3 transfers", cost(s.line) === d1.q("SELECT -SUM(qtyDelta * unitCostCents) n FROM (SELECT qtyDelta, unitCostCents FROM inventory_movements WHERE itemId = ?1 AND voidedAt IS NULL UNION ALL SELECT qtyDelta, unitCostCents FROM transfer_movements WHERE itemId = ?1 AND voidedAt IS NULL)", s.line)[0].n);
  b0 = stock(); t0 = sheets(); s = await shipped();
  await catchUp(s.line);
  for (let i = 0; i < 3; i++) await db.markItemPieceManufactured(d1, s.orderId, s.line);
  ok("the same a piece at a time on Run order", stock() === b0 - 3 && sheets() === t0 - 3 && !(await wrong()).length);
  b0 = stock(); t0 = sheets(); s = await shipped();
  await Promise.all([catchUp(s.line), db.setFulfillmentStage(d1, s.orderId, "manufactured")]);
  ok("both at the same moment: once", stock() === b0 - 3 && sheets() === t0 - 3 && !(await wrong()).length);
  b0 = stock(); t0 = sheets(); s = await shipped(1);
  await catchUp(s.line); await db.setFulfillmentStage(d1, s.orderId, "manufactured"); await catchUp(s.line);
  ok("one piece made before it shipped: 3 in all", stock() === b0 - 3 && sheets() === t0 - 3 && !(await wrong()).length);
  b0 = stock(); t0 = sheets(); s = await shipped();
  await db.setFulfillmentStage(d1, s.orderId, "manufactured"); await catchUp(s.line);
  ok("made first, there is nothing for Use blanks for past orders to take", stock() === b0 - 3 && sheets() === t0 - 3 && !(await wrong()).length);
  ended = true; process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
