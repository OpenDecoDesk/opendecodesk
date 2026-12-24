// A blank or a transfer that has stock isn't deleted: its stock history stays in the books, so its value would stay in
// inventory for good with nothing left to take it out of. Refused while it has stock, is on order or is set aside, saying
// what to do. Real API and database; every name is invented.
process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 2 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship");   // stock with no history, from the shared set-up
  const { wrong, worth } = require("./testlib/stock-books")(S);
  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });
  const blank = async (name, qty = 0) => {
    const id = (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", colors: [{ color: "Navy", images: [], sizes: [{ size: "OSFA", purchasePrice: 0, quantity: 0 }] }] })).id;
    if (qty) await db.receiveBlanks(d1, { blankId: id, lines: [{ color: "Navy", size: "OSFA", qty, unitCost: 4 }], receivedAt: "2026-11-02T12:00:00.000Z" });
    return id;
  };
  const there = (t, id) => d1.q(`SELECT COUNT(*) n FROM ${t} WHERE id = ?`, id)[0].n === 1;
  const refused = (r, re) => r.status === 409 && re.test(r.body.message);
  const audits = (a) => d1.q("SELECT COUNT(*) n FROM audit_log WHERE action = ?", a)[0].n;

  console.log("=== Blanks: stock ===");
  const cap = await blank("Plain cap", 7);
  let r = await act({ action: "deleteBlank", id: cap });
  ok("a blank with 7 in stock isn't deleted, and the answer says how many, to write them off, or to archive it", refused(r, /still has stock \(7 × Navy OSFA\).*Write it off.*archive/) && there("blanks", cap));
  ok("…its $28 is still in the books, on a blank that is still there", (await worth()).blanks === 28 && !(await wrong()).length && audits("inventory.blank_deleted") === 0);
  await act({ action: "writeOffBlanks", blankId: cap, color: "Navy", size: "OSFA", qty: 7, note: "Lost", reason: "lost" });
  r = await act({ action: "deleteBlank", id: cap });
  ok("written off, it is deleted and nothing of it is left in the books", r.status === 200 && !there("blanks", cap) && (await worth()).blanks === 0 && !(await wrong()).length && audits("inventory.blank_deleted") === 1);
  ok("a second click is answered the same and records nothing more", (await act({ action: "deleteBlank", id: cap })).status === 200 && audits("inventory.blank_deleted") === 1);
  const bare = await blank("Never bought");
  ok("a blank that never had stock is deleted", (await act({ action: "deleteBlank", id: bare })).status === 200 && !there("blanks", bare));
  const below = await blank("Below zero cap", 1);
  d1._raw.exec(`INSERT INTO inventory_movements (blankId, blankName, color, size, qtyDelta, unitCostCents, kind, occurredAt, createdAt) VALUES (${below}, 'Below zero cap', 'Navy', 'OSFA', -3, 400, 'consume', '2026-11-03', '2026-11-03'); UPDATE blank_sizes SET quantity = -2 WHERE blankId = ${below}`);
  ok("one below zero is refused too: Count stock sets it right", refused(await act({ action: "deleteBlank", id: below }), /below zero \(-2 × Navy OSFA\).*Count stock/) && there("blanks", below));
  const drift = await blank("Drifted cap", 5);
  d1._raw.exec(`UPDATE blank_sizes SET quantity = 0 WHERE blankId = ${drift}`);
  ok("one whose count says 0 but whose history still has 5 is refused, to be archived instead", refused(await act({ action: "deleteBlank", id: drift }), /history still has pieces in it \(5 × Navy OSFA\).*Archive/) && there("blanks", drift));
  d1._raw.exec(`UPDATE blank_sizes SET quantity = 5 WHERE blankId = ${drift}`);

  console.log("=== Blanks: on order, set aside ===");
  const onWay = await blank("On its way cap");
  d1._raw.exec(`INSERT INTO blank_restock_orders (vendor, linesJson, createdAt) VALUES ('Sample Supply', '[{"blankId":${onWay},"color":"Navy","size":"OSFA","qty":12}]', '${new Date().toISOString()}')`);
  ok("a blank with a restock on its way is refused", refused(await act({ action: "deleteBlank", id: onWay }), /on order \(12 × Navy OSFA\)/) && there("blanks", onWay));
  const other = await blank("Kept cap");
  await act({ action: "mergeBlanks", targetId: other, sourceIds: [onWay] });
  ok("merged into another blank, the pieces on their way follow it", JSON.parse(d1.q("SELECT linesJson l FROM blank_restock_orders")[0].l)[0].blankId === other && refused(await act({ action: "deleteBlank", id: other }), /on order \(12/));
  d1._raw.exec("UPDATE blank_restock_orders SET voidedAt = '2026-11-20'");
  ok("with that order cancelled it goes", (await act({ action: "deleteBlank", id: other })).status === 200 && !there("blanks", other));
  const asked = await blank("Asked for cap");
  d1._raw.exec(`INSERT INTO supplier_orders (connectionId, vendor, poNumber, status, linesJson, createdAt) VALUES (1, 'Sample Supply', 'PO-1', 'unknown', '[{"blankId":${asked},"color":"Navy","size":"OSFA","qty":2}]', '${new Date().toISOString()}')`);
  ok("so is one on a supplier order nobody knows the answer to", refused(await act({ action: "deleteBlank", id: asked }), /on order \(on PO-1\)/));
  d1._raw.exec("UPDATE supplier_orders SET status = 'failed'");
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", asked, "Navy", "OSFA");
  await db.insertOrder(d1, { orderId: "D-1", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" }, [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 10 }]);
  d1._raw.exec("UPDATE order_items SET blankOrderedAt = '2026-11-05' WHERE orderId = 'D-1'");
  ok("one ordered for an order is refused, naming the order", refused(await act({ action: "deleteBlank", id: asked }), /on order \(for D-1\)/));
  d1._raw.exec("UPDATE order_items SET blankReceivedAt = '2026-11-06' WHERE orderId = 'D-1'");
  ok("so is one set aside for it, even with none on the shelf", refused(await act({ action: "deleteBlank", id: asked }), /set aside for orders \(D-1\)/) && there("blanks", asked));
  await db.voidOrder(d1, "D-1", "x");
  ok("once that order is voided it goes", (await act({ action: "deleteBlank", id: asked })).status === 200);

  console.log("=== A receipt at the same moment ===");
  const race = await blank("Raced cap"), inner = d1.batch.bind(d1);
  let once = true;
  d1.batch = async (l) => { if (once) { once = false; await db.receiveBlanks(d1, { blankId: race, lines: [{ color: "Navy", size: "OSFA", qty: 3, unitCost: 4 }] }); } return inner(l); };
  let said = null;
  try { await db.deleteBlank(d1, race); } catch (e) { said = e; }
  d1.batch = inner;
  ok("3 received while it was being deleted: it stays, with them, its colors and its links", !!said && said.userFacing && there("blanks", race) && d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ?", race)[0].q === 3 && d1.q("SELECT COUNT(*) n FROM blank_colors WHERE blankId = ?", race)[0].n === 1);

  const click = () => act({ action: "writeOffBlanks", blankId: race, color: "Navy", size: "OSFA", qty: 2, note: "Lost", reason: "lost" });
  const twice = await Promise.all([click(), click()]);
  ok("2 of 3 written off twice at the same moment: once", twice.filter(x => x.status === 200).length === 1 && d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ?", race)[0].q === 1 && !(await wrong()).length);
  await click(); d1._raw.exec(`UPDATE blank_sizes SET quantity = -1 WHERE blankId = ${race}`);
  ok("below zero, it says there are none, not “only -1”", /There are none on hand/.test((await click()).body.message));
  d1._raw.exec(`UPDATE blank_sizes SET quantity = 1 WHERE blankId = ${race}`);

  console.log("=== Transfers ===");
  const sheet = async (name, count) => {
    const id = await db.createTransfer(d1, { name });
    if (count) await db.receiveTransferSheet(d1, { rows: [{ transferId: id, count, pctOfSheet: 100 }], totalCents: count * 150, receivedAt: "2026-11-02" });
    return id;
  };
  const before = (await worth()).transfers, logo = await sheet("Front logo", 10);
  r = await act({ action: "deleteTransfer", id: logo });
  ok("a transfer with 10 in stock isn't deleted, saying to write it off or hide it", r.status === 400 && /still has stock \(10 on hand\).*Write it off.*untick Visible/.test(r.body.message) && there("transfers", logo) && !(await wrong()).length);
  r = await act({ action: "writeOffTransfers", transferId: logo, qty: 11 });
  ok("more than there are can't be written off (it would leave less than none)", r.status === 409 && /only 10 on hand/.test(r.body.message) && d1.q("SELECT quantity q FROM transfers WHERE id = ?", logo)[0].q === 10);
  await act({ action: "writeOffTransfers", transferId: logo, qty: 10 });
  ok("written off, it is deleted with nothing left in the books", (await act({ action: "deleteTransfer", id: logo })).status === 200 && !there("transfers", logo) && (await worth()).transfers === before);
  const needed = await sheet("Back logo", 0);
  await db.insertOrder(d1, { orderId: "D-2", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" }, [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 10,
    config: { garmentColor: "", locations: [{ location: "back", label: "Back", kind: "transfer", graphicName: "Back logo", transferId: needed }] } }]);
  r = await act({ action: "deleteTransfer", id: needed });
  ok("one an order still to make needs is refused, naming the order", r.status === 400 && /needed for orders still to make \(D-2\)/.test(r.body.message) && there("transfers", needed));
  await db.voidOrder(d1, "D-2", "x");
  ok("once that order is voided it goes; a second click is fine", (await act({ action: "deleteTransfer", id: needed })).status === 200 && (await act({ action: "deleteTransfer", id: needed })).status === 200);

  console.log("=== What was made from a deleted blank or transfer ===");
  const used = await blank("Used up cap", 4);
  await db.setBlankLink(d1, "club", "p1", "Navy", "OSFA", used, "Navy", "OSFA");
  d1._raw.exec("UPDATE products SET configurable = 0, garmentColorsJson = '[]', locationsJson = '[]', reorderQr = '' WHERE productId = 'p1'");
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", used, "Navy", "OSFA");
  const made = await db.makeForStock(d1, { orgId: "club", productId: "p1", size: "", qty: 4 });
  const consumed = d1.q("SELECT id FROM finished_goods_movements WHERE kind = 'make' ORDER BY id DESC")[0].id;
  ok("4 made for stock use the blank up, and it can be deleted", made.claimed !== false && (await act({ action: "deleteBlank", id: used })).status === 200 && !(await wrong()).length);
  r = await act({ action: "voidFinishedGoodsMovement", movementId: consumed, reason: "Mistake" });
  ok("voiding that entry is refused: its blanks have nowhere to go back to", r.status === 409 && /has been deleted/.test(r.body.message) && !d1.q("SELECT voidedAt v FROM finished_goods_movements WHERE id = ?", consumed)[0].v && !(await wrong()).length);
  const bought = d1.q("SELECT id FROM inventory_movements WHERE blankId = ? AND kind = 'writeoff'", cap)[0].id;
  r = await act({ action: "voidInventoryMovement", movementId: bought, reason: "Mistake" });
  ok("nor can a deleted blank's write-off be voided", r.status === 409 && /has been deleted/.test(r.body.message) && !(await wrong()).length);
  const sheetOff = d1.q("SELECT id FROM transfer_movements WHERE transferId = ? AND kind = 'writeoff'", logo)[0].id;
  r = await act({ action: "voidTransferMovement", movementId: sheetOff, reason: "Mistake" });
  ok("…or a deleted transfer's", r.status === 409 && /has been deleted/.test(r.body.message) && !(await wrong()).length);
  ended = true; process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
