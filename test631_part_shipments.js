const { ok } = require("./testlib/check");
const { supplierShop, notice, adminWindow } = require("./testlib/supplier-shop.js");

// A supplier ships an order in parts. Only the lines and pieces it says are in a box count as shipped; a box that names
// nothing is "part shipped, supplier didn't say which", never all shipped. And every supplier's orders get their turn.
(async () => {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const shippedOf = (S, ids) => ids.map(id => !!S.one("SELECT blankShippedAt FROM order_items WHERE id=?", id).blankShippedAt);
  const linksOf = (S, tn) => S.d1.q("SELECT si.itemId FROM blank_shipment_items si JOIN blank_shipments s ON s.id = si.shipmentId WHERE s.trackingNumber=? ORDER BY si.itemId", tn).map(r => Number(r.itemId));
  const setUp = async () => {
    const S = await supplierShop();
    S.connection(1, "Sample Supply", ["osn"]);
    const a = S.line("O-1", "Navy", "L", 4, { ordered: "PO-1" }), b = S.line("O-2", "Navy", "L", 6, { ordered: "PO-1" }), c = S.line("O-2", "Red", "M", 5, { ordered: "PO-1" });
    const id = S.po("PO-1", [["Navy", "L", 10], ["Red", "M", 5]], [a, b, c]);
    const check = async (boxes, complete) => { S.answers["PO-1"] = notice(boxes, complete); return S.so.checkSupplierShipments(S.env, { order: await S.db.getSupplierOrder(S.d1, id) }); };
    const lines = async () => (await S.db.listSupplierOrders(S.d1)).find(o => o.poNumber === "PO-1");
    const order = async (o) => S.db.getOrderById(S.d1, o);
    return { S, a, b, c, id, check, lines, order };
  };

  console.log("=== The supplier names what is in the box ===");
  {
    const { S, a, b, c, check, lines, order } = await setUp();
    let r = await check([{ tn: "1ZA", items: [["Red-M", 5]] }]);
    ok("only the line in the box is marked shipped", r.added === 1 && same(shippedOf(S, [a, b, c]), [false, false, true]) && same(linksOf(S, "1ZA"), [c]));
    ok("…and the order says 1 of its 2 lines", (await order("O-2")).blankCounts.shipped === 1 && !(await order("O-2")).blankShippedAt);
    r = await check([{ tn: "1ZA", items: [["Red-M", 5]] }, { tn: "1ZB", date: "2026-12-12", items: [["Navy-L", 7]] }]);
    ok("7 of 10 pieces: the longest-waiting line (4) is shipped, the next (6) isn't", r.added === 1 && same(shippedOf(S, [a, b, c]), [true, false, true]));
    ok("…though it is on the shipment, as part of it", same(linksOf(S, "1ZB"), [a, b]) && same((await order("O-2")).blankShipments.find(s => s.trackingNumber === "1ZB").partItemIds, [b]));
    ok("the supplier order keeps how many of each are on their way", same((await lines()).lines.map(l => l.shipped), [{ "1ZB": 7 }, { "1ZA": 5 }]) && !(await lines()).shipments.some(s => s.linesUnknown));
    r = await check([{ tn: "1ZA", items: [["Red-M", 5]] }, { tn: "1ZB", items: [["Navy-L", 7]] }]);
    ok("the same answer again changes nothing", r.added === 0 && same(shippedOf(S, [a, b, c]), [true, false, true]) && S.d1.q("SELECT id FROM blank_shipments").length === 2);
    await check([{ tn: "1ZA", items: [["Red-M", 5]] }, { tn: "1ZB", items: [["Navy-L", 7]] }, { tn: "1ZC", date: "2026-12-14", items: [["Navy-L", 3]] }]);
    ok("the rest: now that line is shipped too, on the day of the last box", same(shippedOf(S, [a, b, c]), [true, true, true]) && S.one("SELECT blankShippedAt x FROM order_items WHERE id=?", b).x === "2026-12-14" && same(linksOf(S, "1ZC"), [b]));
    ok("…and no line reads as part shipped any more", (await order("O-2")).blankShipments.every(s => s.partItemIds && !s.partItemIds.length));
  }
  {
    const { S, a, b, c, check } = await setUp();
    await check([{ tn: "1ZA", items: [["", 5, 2]] }]);
    ok("named by our line number instead of the part", same(shippedOf(S, [a, b, c]), [false, false, true]));
    await check([{ tn: "1ZM", id: "1", items: [["Navy-L", 5]] }, { tn: "1ZM", id: "2", items: [["Navy-L", 5]] }]);
    ok("two cartons under one number add up", same(shippedOf(S, [a, b]), [true, true]));
  }
  {
    const { S, a, b, c, check } = await setUp();
    await check([{ tn: "1ZM", id: "1", items: [["Navy-L", 5]] }, { tn: "1ZM", id: "1", items: [["Navy-L", 5]] }]);
    ok("one carton told twice counts once", same(shippedOf(S, [a, b, c]), [true, false, false]));
    await check([{ tn: "1ZQ", items: [["Red-M", null]] }]);
    ok("a line named with no quantity is on the shipment, not marked shipped", same(shippedOf(S, [a, b, c]), [true, false, false]) && same(linksOf(S, "1ZQ"), [c]));
    await check([{ tn: "1ZX", items: [["Other-part", 5]] }]);
    ok("a part that isn't on the order marks nothing", same(shippedOf(S, [a, b, c]), [true, false, false]) && !linksOf(S, "1ZX").length);
  }

  console.log("\n=== It doesn't say ===");
  {
    const { S, a, b, c, check, lines, order } = await setUp();
    let r = await check([{ tn: "1ZU" }]);
    ok("a number with no lines marks nothing shipped", r.added === 1 && same(shippedOf(S, [a, b, c]), [false, false, false]) && !linksOf(S, "1ZU").length);
    ok("…and shows on each order as part shipped, lines unknown", (await Promise.all(["O-1", "O-2"].map(order))).every(o => o.blankShipments.length === 1 && o.blankShipments[0].linesUnknown && !o.blankShipments[0].itemIds.length));
    ok("…in the list of orders too", (await S.db.getOrdersByIds(S.d1, ["O-1"]))[0].blankShipments[0].linesUnknown === true);
    ok("…and on the supplier order", (await lines()).shipments[0].linesUnknown === true);
    ok("the carrier is still asked about it", (await S.db.listActiveBlankShipments(S.d1)).some(s => s.trackingNumber === "1ZU" && s.poNumber === "PO-1"));
    ok("asked again: one shipment, still unknown", (await check([{ tn: "1ZU" }])).added === 0 && S.d1.q("SELECT id FROM blank_shipments").length === 1);
    await check([{ tn: "1ZU", items: [["Navy-L", 4]] }]);
    ok("a later answer that names the lines is taken", same(shippedOf(S, [a, b, c]), [true, false, false]) && same(linksOf(S, "1ZU"), [a]) && !(await lines()).shipments[0].linesUnknown && !(await order("O-2")).blankShipments.length);
  }
  {
    const { S, a, b, c, check, lines } = await setUp();
    await check([{ tn: "1ZU" }]);
    await check([{ tn: "1ZU" }, { tn: "1ZV" }], true);
    ok("\"the whole order has shipped\": every line is", same(shippedOf(S, [a, b, c]), [true, true, true]) && !(await lines()).shipments.some(s => s.linesUnknown));
  }
  {
    const { S, a, b, c, check, order } = await setUp();
    await check([{ tn: "1ZU" }]);
    const sid = S.one("SELECT id FROM blank_shipments").id;
    await S.db.updateBlankShipment(S.d1, sid, { carrier: "UPS", trackingNumber: "1ZU", shippedAt: "2026-12-10", itemIds: [c] });
    ok("staff tick the line themselves: it is shipped, and nothing is unknown", same(shippedOf(S, [a, b, c]), [false, false, true]) && !(await order("O-2")).blankShipments[0].linesUnknown);
    await check([{ tn: "1ZU" }]);
    ok("…and the next check leaves that alone", same(shippedOf(S, [a, b, c]), [false, false, true]));
    await S.db.deleteBlankShipment(S.d1, sid);
    ok("deleted: the line isn't shipped", same(shippedOf(S, [a, b, c]), [false, false, false]));
  }

  console.log("\n=== Around it ===");
  {
    const { S, a, b, c, id, check } = await setUp();
    await check([{ tn: "1ZB", items: [["Navy-L", 7]] }]);
    const sid = S.one("SELECT id FROM blank_shipments").id;
    await S.db.updateBlankShipment(S.d1, sid, { carrier: "UPS", trackingNumber: "1ZB", shippedAt: "2026-12-09", itemIds: [a, b] });
    ok("saving the shipment window with a part-shipped line ticked doesn't mark it shipped", same(shippedOf(S, [a, b]), [true, false]));
    const r = await S.db.cancelSupplierOrder(S.d1, id, {});
    ok("the order cancelled: the lines not all shipped go back, the shipped one stays", same(r.unmarked.sort(), [b, c].sort()));
  }
  {
    const { S, a, b, c, check } = await setUp();
    S.d1.q("UPDATE order_items SET cancelDate='2026-12-05' WHERE id=?", a);
    S.d1.q("UPDATE order_items SET blankOrderedAt=NULL, blankVendorOrderId='' WHERE id=?", c);
    await check([{ tn: "1ZA", items: [["Navy-L", 6], ["Red-M", 5]] }]);
    ok("a cancelled line, and one taken off the order since, aren't marked", same(shippedOf(S, [a, b, c]), [false, true, false]));
  }
  {
    const { S, a, b, c, check } = await setUp();
    const x = S.line("O-9", "Navy", "L", 1);
    await S.db.addBlankShipment(S.d1, { carrier: "UPS", trackingNumber: "1ZH", itemIds: [c] });
    await S.db.addBlankShipment(S.d1, { carrier: "UPS", trackingNumber: "1ZO", itemIds: [x] });
    const r = await check([{ tn: "1ZH", items: [["Navy-L", 5]] }, { tn: "1ZO", items: [["Navy-L", 4]] }]);
    ok("a number staff typed in for an order is left as they ticked it there; the same box can hold another order", r.added === 2 && same(shippedOf(S, [a, b, c, x]), [true, false, true, true]) && !linksOf(S, "1ZH").includes(b));
    const S2 = await setUp();
    await S2.S.db.addBlankShipment(S2.S.d1, { carrier: "UPS", trackingNumber: "1ZH", itemIds: [S2.a] });
    await S2.check([{ tn: "1ZH" }]);
    ok("…and the other order on it still sees that a box came", (await S2.order("O-2")).blankShipments.length === 1 && (await S2.order("O-1")).blankShipments.length === 1);
  }
  {
    const S = await supplierShop();
    S.connection(1, "Sample Supply", ["osn"]);
    const id = S.po("PO-R", [["Navy", "L", 10]], []);
    S.answers["PO-R"] = notice([{ tn: "1ZR", items: [["Navy-L", 4]] }]);
    await S.so.checkSupplierShipments(S.env, { order: await S.db.getSupplierOrder(S.d1, id) });
    const o = (await S.db.listSupplierOrders(S.d1))[0];
    ok("an order that is all restock shows its shipment as well", o.shipments.length === 1 && !o.shipments[0].linesUnknown && same(o.lines[0].shipped, { "1ZR": 4 }));
  }

  console.log("\n=== One box, several orders ===");
  const on = async (S, o) => (await S.db.getBlankShipmentsForOrder(S.d1, o)).map(s => s.trackingNumber + (s.linesUnknown ? "?" : ""));
  const sidOf = (S, tn) => S.one("SELECT id FROM blank_shipments WHERE trackingNumber=?", tn).id;
  const save = (S, tn, orderIds, itemIds, more) => S.db.updateBlankShipment(S.d1, sidOf(S, tn), { carrier: "UPS", trackingNumber: tn, shippedAt: "2026-12-10", itemIds, orderIds, ...more });
  {
    const { S, a, b, c, id, check } = await setUp();
    await check([{ tn: "1ZU" }]);
    await save(S, "1ZU", ["O-1"], [a]);
    ok("one order's line ticked on a box that named nothing: the other order still sees it", same(await on(S, "O-1"), ["1ZU"]) && same(await on(S, "O-2"), ["1ZU?"]));
    ok("…on the list of orders waiting for blanks too", (await S.db.getOrdersAwaitingBlanks(S.d1)).find(o => o.orderId === "O-2").shipments.some(s => s.trackingNumber === "1ZU" && s.linesUnknown));
    await S.db.deleteBlankShipment(S.d1, sidOf(S, "1ZU"), ["O-2"]);
    await check([{ tn: "1ZU" }]);
    ok("the other order says it isn't for them: it is off that order, and stays off", same(await on(S, "O-2"), []) && same(await on(S, "O-1"), ["1ZU"]) && same(shippedOf(S, [a, b, c]), [true, false, false]));
    await check([{ tn: "1ZU", items: [["Red-M", 5]] }]);
    ok("…until the supplier says what is in it: that goes before what was ticked on it", same(await on(S, "O-2"), ["1ZU"]) && same(await on(S, "O-1"), []) && same(shippedOf(S, [a, b, c]), [false, false, true]));
    await S.db.cancelSupplierOrder(S.d1, id, {});
  }
  {
    const { S, a, b, c, check } = await setUp();
    await check([{ tn: "1ZF", items: [["Navy-L", 10], ["Red-M", 5]] }]);
    await save(S, "1ZF", ["O-1"], [a], { carrier: "FedEx" });
    ok("the carrier changed from one order's window: the other's lines stay on it, shipped", same(linksOf(S, "1ZF"), [a, b, c]) && same(shippedOf(S, [a, b, c]), [true, true, true]));
    await save(S, "1ZF", ["O-2"], [b]);
    ok("…a line unticked in its own order's window comes off, and only that one", same(linksOf(S, "1ZF"), [a, b]) && same(shippedOf(S, [a, b, c]), [true, true, false]));
    await save(S, "1ZF", null, [a]);
    ok("…a page from before orders were sent changes only the ticked lines' order", same(linksOf(S, "1ZF"), [a, b]));
    let refused = ""; try { await S.db.deleteBlankShipment(S.d1, sidOf(S, "1ZF"), null); } catch (e) { refused = e.message; }
    ok("…and can't remove it from both without saying", /more than one order \(O-1, O-2\)/.test(refused) && same(shippedOf(S, [a, b]), [true, true]));
    const r = await S.db.deleteBlankShipment(S.d1, sidOf(S, "1ZF"), ["O-1"]);
    ok("removed from one order: the other keeps it", same(r.stillOn, ["O-2"]) && same(linksOf(S, "1ZF"), [b]) && same(shippedOf(S, [a, b]), [false, true]));
    await S.db.updateBlankShipment(S.d1, sidOf(S, "1ZF"), { carrier: "UPS", trackingNumber: "1ZG", itemIds: [b], orderIds: ["O-2"] });
    ok("the number corrected by staff: the next check doesn't make another of it", (await check([{ tn: "1ZF", items: [["Navy-L", 10], ["Red-M", 5]] }])).added === 0 && S.d1.q("SELECT id FROM blank_shipments").length === 1 && same(await on(S, "O-1"), []));
  }

  console.log("\n=== What it names is none of our lines ===");
  {
    const { S, a, b, c, check, lines, order } = await setUp();
    await check([{ tn: "1ZS", items: [["SUB-99", 2], ["Red-M", 5]] }]);
    const seen = async (o) => (await order(o)).blankShipments[0] || {};
    ok("a part that isn't on the order: every order still waiting sees the box and what was named", same((await seen("O-1")).supplierNamed, ["SUB-99 \u00d72"]) && (await seen("O-1")).linesUnknown && same((await seen("O-2")).supplierNamed, ["SUB-99 \u00d72"]) && same((await seen("O-2")).itemIds, [c]));
    const mails = [], old = globalThis.fetch, mm = require("./testlib/mail-mock"), E = await S.M.load("functions/_lib/email.js");
    globalThis.fetch = async (u, init) => (mm.captureMail(String(u), init, mails), mm.MAIL_OK);
    await E.sendDailyDigestEmail({ ...mm.MAIL_ENV, OWNER_EMAIL: "owner@example.com" }, { awaitingBlanks: (await S.db.getOrdersAwaitingBlanks(S.d1)).map(x => ({ ...x, overdue: true })), orgNames: { club: "Example Club" } });
    globalThis.fetch = old;
    ok("…and the roll-up email names it", mails.length === 1 && /supplier didn't say which \(it named SUB-99 \u00d72, which no line here matches\)/.test(JSON.stringify(mails[0]).replace(/&#39;/g, "'")));
    ok("…so does the supplier order, and only what matched is shipped", same((await lines()).shipments[0].supplierNamed, ["SUB-99 \u00d72"]) && same(shippedOf(S, [a, b, c]), [false, false, true]));
    ok("the part number in capitals is the same part", (await check([{ tn: "1ZT", items: [["NAVY-L ", 4]] }])).added === 1 && same(shippedOf(S, [a]), [true]));
  }
  {
    const { S, a, b, c, check } = await setUp();
    S.d1.q("UPDATE product_blank_links SET blankColor='Midnight' WHERE blankColor='Navy'");
    await check([{ tn: "1ZB", items: [["Navy-L", 10]] }]);
    ok("the color changed on the product's link since: the box is on both orders, nothing is marked", same(await on(S, "O-1"), ["1ZB?"]) && same(await on(S, "O-2"), ["1ZB?"]) && same(shippedOf(S, [a, b, c]), [false, false, false]));
    await check([{ tn: "1ZB", items: [["Navy-L", 10]] }, { tn: "1ZC", items: [["Red-M", 5]] }], true);
    ok("…the whole order has shipped: so have those lines", same(shippedOf(S, [a, b, c]), [true, true, true]) && same(linksOf(S, "1ZC"), [c]) && same(linksOf(S, "1ZB"), [a, b]));
  }
  {
    const { S, a, b, c, check } = await setUp();
    S.d1.q("INSERT INTO blanks (id, name, sku, vendor, createdAt, updatedAt) VALUES (2, 'Example tee, other list', 'EX1', 'Sample Supply', 't', 't')");
    S.d1.q("INSERT INTO blank_restock_orders (vendor, reference, linesJson, createdAt) VALUES ('Sample Supply', 'R', '[{\"blankId\":1,\"color\":\"Navy\",\"size\":\"L\",\"qty\":3},{\"blankId\":9,\"qty\":1}]', '2026-12-01')");
    await S.db.mergeBlanks(S.d1, { targetId: 2, sourceIds: [1] });
    await check([{ tn: "1ZM", items: [["Navy-L", 10], ["Red-M", 5]] }]);
    const kept = JSON.parse(S.one("SELECT linesJson j FROM supplier_orders").j);
    ok("the blank merged into another since: its lines are followed", same(shippedOf(S, [a, b, c]), [true, true, true]) && same(kept.map(l => [l.blankId, l.color]), [[2, "Navy"], [2, "Red"]]) && same(JSON.parse(S.one("SELECT linesJson j FROM blank_restock_orders").j).map(l => l.blankId), [2, 9]));
  }
  {
    const { S, a, b, c, check } = await setUp();
    let why = ""; try { await S.db.deleteBlank(S.d1, 1); } catch (e) { why = e.message; }
    ok("a blank on its way isn't deleted", /is on order \(for O-1, O-2\)/.test(why) && !!S.one("SELECT id FROM blanks WHERE id = 1"));
    for (const t of ["product_blank_links", "blank_sizes", "blank_colors"]) S.d1.q(`DELETE FROM ${t} WHERE blankId = 1`);   // as one deleted before that was checked
    S.d1.q("DELETE FROM blanks WHERE id = 1");
    await check([{ tn: "1ZN", items: [["Navy-L", 10]] }]);
    ok("the blank deleted since: both orders see the box", same(await on(S, "O-1"), ["1ZN?"]) && same(await on(S, "O-2"), ["1ZN?"]));
  }
  {
    const { S, a, b, c, check } = await setUp();
    S.d1.q("UPDATE orders SET voidedAt='2026-12-05' WHERE orderId='O-1'");
    await check([{ tn: "1ZV", items: [["Navy-L", 6]] }, { tn: "1ZW" }]);
    ok("a voided order takes no pieces from the one that waits, and sees no box", same(shippedOf(S, [a, b]), [false, true]) && same(await on(S, "O-1"), []) && (await on(S, "O-2")).includes("1ZW?"));
  }

  console.log("\n=== Removed, and part of a line ===");
  {
    const { S, a, b, c, check, lines } = await setUp();
    const box = [{ tn: "1ZD", items: [["Navy-L", 4]] }], gone = () => !S.d1.q("SELECT id FROM blank_shipments").length;
    await check(box);
    await S.db.deleteBlankShipment(S.d1, sidOf(S, "1ZD"), ["O-1", "O-2"]);
    ok("removed: its pieces aren't on their way any more", same(shippedOf(S, [a]), [false]) && same((await lines()).lines[0].shipped, {}));
    await check(box); await check([{ tn: "1ZD" }]);
    ok("the same told again, or less: it stays away", gone());
    await check([{ tn: "1ZD", items: [["Navy-L", 7]] }]);
    ok("more in it than before: it is back, with all of it", same(shippedOf(S, [a, b]), [true, false]) && same((await lines()).lines[0].shipped, { "1ZD": 7 }) && same(linksOf(S, "1ZD"), [a, b]));
  }
  {
    const { S, a, b, check } = await setUp();
    await check([{ tn: "1ZP", items: [["Navy-L", 7]] }, { tn: "1ZQ", items: [["Navy-L", 3]] }]);
    const both = same(shippedOf(S, [a, b]), [true, true]);
    await S.db.deleteBlankShipment(S.d1, sidOf(S, "1ZQ"), ["O-2"]);
    ok("a line spread over two boxes, one of them removed: only part of it is on its way", both && same(shippedOf(S, [a, b]), [true, false]) && same(linksOf(S, "1ZP"), [a, b]));
  }
  {
    const { S, a, b, c, id, check } = await setUp();
    await check([{ tn: "1ZB", items: [["Navy-L", 7]] }]);
    await save(S, "1ZB", ["O-2"], [b], { wholeItemIds: [b] });
    ok("staff say all of a part-shipped line is on its way: it is marked", same(shippedOf(S, [a, b, c]), [true, true, false]) && !(await S.db.getBlankShipmentsForOrder(S.d1, "O-2"))[0].partItemIds.length);
    await check([{ tn: "1ZB", items: [["Navy-L", 7]] }]);
    ok("…and the next check leaves it", same(shippedOf(S, [b]), [true]));
  }
  {
    const S = await supplierShop();
    S.connection(1, "Sample Supply", ["osn"]);
    const a = S.line("O-1", "Navy", "L", 10, { ordered: "PO-1" }), id = S.po("PO-1", [["Navy", "L", 10]], [a]);
    S.answers["PO-1"] = notice([{ tn: "1ZB", items: [["Navy-L", 7]] }]);
    await S.so.checkSupplierShipments(S.env, { order: await S.db.getSupplierOrder(S.d1, id) });
    await S.db.cancelSupplierOrder(S.d1, id, {});
    const order = await S.db.getOrderById(S.d1, "O-1"), { w, d } = await adminWindow();
    let done = w.showBlankShippedModal("Blank shipped", [order]);
    d.querySelector(".bsItem").click(); d.querySelector("#bsSave").click();
    ok("the rest cancelled, its only line unticked: the window says to press Remove", /press Remove to take it off this order/.test(d.querySelector("#bsErr").textContent));
    d.querySelector(".bsRm").click(); d.querySelector("#bsSave").click();
    ok("…which takes it off", same(JSON.parse(JSON.stringify((await done).remove)), [order.blankShipments[0].id]) && same(await S.db.deleteBlankShipment(S.d1, order.blankShipments[0].id, ["O-1"]), { stillOn: [] }) && !S.d1.q("SELECT id FROM blank_shipments").length);
    done = w.showBlankShippedModal("Blank shipped", [order]);
    ok("a part-shipped line can be marked shipped in the window", /All pieces of O-1 .* are on their way/.test(d.querySelector(".bsWhole").parentElement.textContent));
    d.querySelector(".bsWhole").click(); d.querySelector("#bsSave").click();
    ok("…by its own tick", same(JSON.parse(JSON.stringify((await done).update.map(u => [u.itemIds, u.wholeItemIds]))), [[[a], [a]]]));
    // A box on two orders of the window: both orders' ticks are there.
    done = w.showBlankShippedModal("Blank shipped", [{ ...order, blankShipments: [{ ...order.blankShipments[0], itemIds: [1], partItemIds: [] }], items: [{ ...order.items[0], sheetRow: 1 }] }, { ...order, orderId: "O-9", blankShipments: [{ ...order.blankShipments[0], itemIds: [2], partItemIds: [], supplierNamed: ["SUB-99"] }], items: [{ ...order.items[0], sheetRow: 2 }] }]);
    ok("a box on two orders in the window has both orders' lines ticked", d.querySelectorAll(".bsItem:checked").length === 2 && /named SUB-99/.test(d.querySelector(".bsPart").textContent));
    d.querySelector(".admin-pass-cancel").click(); w.close();
  }
  {
    // A database that hasn't had the newest update yet.
    const { S, a, b, c, check } = await setUp();
    S.d1._raw.exec("ALTER TABLE supplier_orders DROP COLUMN boxesJson");
    await check([{ tn: "1ZA", items: [["Red-M", 5]] }, { tn: "1ZU" }]);
    await S.db.deleteBlankShipment(S.d1, sidOf(S, "1ZA"), ["O-2"]);
    ok("before the database has had its update, checks and changes still work", same(await on(S, "O-2"), []) && S.d1.q("SELECT id FROM blank_shipments").length === 1 && same(shippedOf(S, [c]), [false]));
  }

  console.log("\n=== The screens and the roll-up ===");
  {
    const { S, a, b, c, check, order, lines } = await setUp();
    await check([{ tn: "1ZU" }]);
    const { w, d } = await adminWindow(), tick = () => new Promise(r => setTimeout(r, 20));
    const unknown = await order("O-2"), text = (h) => { const x = d.createElement("div"); x.innerHTML = h; return x.textContent; };
    ok("the order's tracking line says the supplier didn't say which", /1ZU.*part shipped, supplier didn't say which/.test(text(w.blankShipmentLine_(unknown.blankShipments[0]))));
    ok("…so does the supplier order's row", /part shipped, supplier didn't say which/.test(text(w.supplierOrdersHtml_([await lines()]))));
    let done = w.showBlankShippedModal("Blank shipped", [unknown]);
    ok("the shipment window says so too, with nothing ticked", /didn't say which lines/.test(d.querySelector(".bsPart").textContent) && !d.querySelector(".bsItem:checked"));
    d.querySelector("#bsSave").click();
    ok("…and saving it as it is sends nothing", (await done) === null);
    done = w.showBlankShippedModal("Blank shipped", [unknown]);
    d.querySelector(".bsItem").click(); d.querySelector("#bsSave").click();
    ok("…ticking one does", (await done).update.length === 1);
    await check([{ tn: "1ZU", items: [["Navy-L", 7]] }]);
    const part = await order("O-2");
    ok("a part-shipped line: the rest to come", /part shipped, the rest to come/.test(text(w.blankShipmentLine_(part.blankShipments[0]))) && !part.blankShippedAt);
    ok("…and the supplier order counts the pieces", /7 of 15 pieces shipped\. Still to come: EX1 Navy L: 7 of 10; EX1 Red M: 0 of 5/.test(text(w.supplierOrdersHtml_([await lines()]))));
    const waiting = (await S.db.getOrdersAwaitingBlanks(S.d1)).find(o => o.orderId === "O-2");
    ok("the roll-up's list of blanks not yet in has it", waiting.shipments.some(s => s.partItemIds.length === 1) && !waiting.items.some(i => i.shipped));
    d.defaultView.close(); await tick();
  }

  console.log("\n=== Every supplier gets its turn ===");
  {
    const S = await supplierShop();
    S.connection(1, "No Shipments Co", ["po"]); S.connection(2, "Sample Supply", ["po", "osn"]); S.connection(3, "Broken Supply", ["osn"]); S.connection(4, "No Login Co", ["osn"], { noLogin: true });
    for (let i = 0; i < 12; i++) S.po("NONE-" + i, [["Navy", "L", 1]], [], { connection: 1, daysAgo: 20 });
    const id = S.po("GOOD-1", [["Navy", "L", 1]], [], { connection: 2 });
    await S.so.checkSupplierShipments(S.env, { limit: 5 });
    ok("ten and more orders with a supplier that has no shipment service don't keep another's from being looked at", S.asked.some(c => c.po === "GOOD-1") && !S.asked.some(c => /^NONE/.test(c.po)));
    for (let i = 0; i < 12; i++) { S.po("BAD-" + i, [["Navy", "L", 1]], [], { connection: 3, daysAgo: 20 }); S.answers["BAD-" + i] = () => { throw new Error("fetch failed"); }; S.po("LOG-" + i, [["Navy", "L", 1]], [], { connection: 4, daysAgo: 20 }); }
    S.d1.q("UPDATE supplier_orders SET lastShipmentCheckAt=? WHERE id=?", new Date(Date.now() - 1000).toISOString(), id);
    S.asked.length = 0;
    await S.so.checkSupplierShipments(S.env, { limit: 5 });
    ok("nor do one that never answers or one with no login", S.asked.some(c => c.po === "GOOD-1"));
    for (let i = 0; i < 12; i++) await S.so.checkSupplierShipments(S.env, { limit: 5 });
    ok("each of the failing supplier's orders is tried in turn", new Set(S.asked.filter(c => /^BAD/.test(c.po)).map(c => c.po)).size === 12);
    const r = await S.so.checkSupplierShipments(S.env, { order: await S.db.getSupplierOrder(S.d1, S.one("SELECT id FROM supplier_orders WHERE poNumber='NONE-1'").id) });
    ok("Check shipments on an order whose supplier has no such service says so", r.errors.length === 1 && /has no shipment service/.test(r.errors[0].message));
  }
  {
    // 300 open orders with three suppliers, one of them down: how the morning's runs get round them.
    const S = await supplierShop();
    for (const c of [1, 2, 3]) S.connection(c, "Supplier " + c, ["osn"]);
    for (let i = 0; i < 300; i++) { S.po("P" + i, [["Navy", "L", 1]], [S.line("O-" + i, "Navy", "L", 1, { ordered: "P" + i })], { connection: 1 + i % 3 }); S.answers["P" + i] = i % 3 === 2 ? () => { throw new Error("fetch failed"); } : notice([{ tn: "T" + i, items: [["Navy-L", 1]] }]); }
    let most = 0, r;
    const run = async (o) => { const DB = S.db.runDatabase(S.d1, { max: 47 }); r = await S.so.checkSupplierShipments({ ...S.env, DB }, o); most = Math.max(most, DB.queriesUsed()); };
    await run({ limit: 10, keep: 34 });
    ok("the roll-up's own run leaves the rest for later, and says so", r.checked >= 1 && r.more === true);
    const first = S.one("SELECT count(*) n FROM supplier_orders WHERE lastShipmentCheckAt IS NOT NULL").n;
    ok("…an order it didn't get to keeps its place", Number(first) === S.asked.length);
    let runs = 1;
    for (; runs < 30 && Number(S.one("SELECT count(*) n FROM blank_shipments").n) < 200; runs++) await run({ limit: 15, keep: 4 });
    ok(`all 200 with the suppliers that answer are looked at in ${runs} runs (5 a day), ${most} queries at most`, runs <= 30 && Number(S.one("SELECT count(*) n FROM blank_shipments").n) === 200 && most <= 45);
    ok("…and the one that is down was tried at most twice a run", S.asked.filter(c => Number(c.po.slice(1)) % 3 === 2).length <= 2 * runs);
  }
  {
    const S = await supplierShop();
    S.connection(1, "Sample Supply", ["osn"]);
    const ids = [], lines = [];
    for (let i = 0; i < 100; i++) { ids.push(S.line("O-" + i % 40, "C" + i, "L", 2, { ordered: "PO-B" })); lines.push(["C" + i, "L", 2]); }
    const id = S.po("PO-B", lines, ids);
    S.answers["PO-B"] = notice(Array.from({ length: 50 }, (_, i) => ({ tn: "1Z" + i, items: [[`C${i}-L`, 2], [`C${i + 50}-L`, 1]] })));
    const { countD1 } = require("./testlib/query-count.js"), counted = countD1(S.d1), from = counted.counts.trips;
    await S.so.checkSupplierShipments({ ...S.env, DB: counted }, { order: await S.db.getSupplierOrder(S.d1, id) });
    ok(`an order of 100 lines in 50 boxes: ${counted.counts.trips - from} queries`, counted.counts.trips - from <= 16 && shippedOf(S, ids).filter(Boolean).length === 50);
  }
})().catch(e => { console.error(e); process.exit(1); });
