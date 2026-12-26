const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");
const { adminWindow } = require("./testlib/supplier-shop.js");

// The same invoice, or the same supplier order, received a second time used to double the stock and its cost without a word.
// Now it is refused, naming the first one, until the person says it is another delivery; two clicks, a retry or two people at
// the same moment never make two; a voided receipt doesn't count; and a receive is saved whole or not at all.
(async () => {
  const S = await budgetShop(), { d1, db } = S, now = new Date().toISOString(), day = now.slice(0, 10);
  const one = (sql, ...v) => d1.q(sql, ...v)[0], same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  d1._raw.exec(`INSERT INTO blanks (id, name, sku, createdAt, updatedAt) VALUES (901, 'Example tee', 'EX1', 't', 't'), (902, 'Example cap', 'EX2', 't', 't');
    INSERT INTO blank_sizes (blankId, color, size, quantity) VALUES (901, 'Navy', 'M', 0), (901, 'Navy', 'L', 0), (902, 'Navy', 'OS', 0);
    INSERT OR IGNORE INTO expense_categories (id, name, deductionType, createdAt, updatedAt) VALUES (991, 'Example testing', 'deductible', 't', 't');
    INSERT INTO accounts (id, name, type, active, openingBalanceCents, openingDate, createdAt, updatedAt) VALUES (981, 'Example checking', 'checking', 1, 0, '2026-01-01', 't', 't');`);
  for (const v of ["Sample Supply", "Other Supply"]) await db.ensureVendor(d1, v);
  const transfer = await db.createTransfer(d1, { name: "Example transfer" });
  const qty = () => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId IN (901, 902) ORDER BY id").map(r => r.q).join();
  const cost = () => Number(one("SELECT COALESCE(SUM(qtyDelta * unitCostCents), 0) c FROM inventory_movements WHERE kind='purchase' AND voidedAt IS NULL AND blankId IN (901, 902)").c);
  const reset = () => d1._raw.exec("DELETE FROM statement_matches; DELETE FROM inventory_movements WHERE blankId IN (901, 902); DELETE FROM transfer_movements; DELETE FROM expenses; DELETE FROM owner_transactions; UPDATE blank_sizes SET quantity = 0, purchasePriceCents = 0 WHERE blankId IN (901, 902); UPDATE transfers SET quantity = 0");
  let n = 0;
  const order = (extra = {}) => ({ action: "receiveBlankOrder", requestId: "receive-twice-" + ++n, receivedAt: day, accountId: 981, vendor: "Sample Supply", vendorRef: "INV-100",
    groups: [{ blankId: 901, lines: [{ color: "Navy", size: "M", qty: 6, total: 24 }, { color: "Navy", size: "L", qty: 4, total: 20 }] }, { blankId: 902, lines: [{ color: "Navy", size: "OS", qty: 2, total: 10 }] }], ...extra });
  const send = (b) => S.admin(b), twice = (r) => r.status === 409 && r.body.code === "alreadyReceived";

  console.log("=== The same invoice again ===");
  const first = order();
  let r = await send(first);
  ok("the first one is received", r.status === 200 && qty() === "6,4,2" && cost() === 5400);
  r = await send(order());
  ok("a second receive of it is refused, naming the first", twice(r) && /Invoice #INV-100 from Sample Supply was already received on \w{3} \d+, \d{4} \(12 pieces\)/.test(r.body.message));
  ok("…and nothing of it is recorded", qty() === "6,4,2" && cost() === 5400);
  for (const [what, x] of [["lower case, spaces and a #", { vendorRef: " #inv- 100 " }], ["no vendor chosen", { vendor: "" }], ["another day", { receivedAt: "2026-02-03" }], ["other blanks", { groups: [{ blankId: 902, lines: [{ color: "Navy", size: "OS", qty: 1, total: 5 }] }] }]]) {
    ok(`…also with ${what}`, twice(await send(order(x))) && qty() === "6,4,2");
  }
  r = await send(first);
  ok("the first request sent again (a retry) is answered as before and adds nothing", r.status === 200 && r.body.total === 54 && qty() === "6,4,2");
  r = await send(order({ vendor: "Other Supply" }));
  ok("the same number from another vendor is another invoice", r.status === 200 && qty() === "12,8,4");
  await send(order({ vendorRef: "" })); r = await send(order({ vendorRef: " # " }));
  ok("no invoice number: nothing to go by, so it isn't asked", r.status === 200 && qty() === "24,16,8");

  console.log("\n=== Another delivery on the same invoice ===");
  reset();
  const pickup = order({ pickupFeeCents: 999, extraCost: 9.99 });
  ok("pickup on first delivery and retry", (await send(pickup)).status === 200 && (await send(pickup)).status === 200 && cost() === 6399);
  for (const receiveAgain of [false, true]) {
    r = await send(order({ pickupFeeCents: 999, extraCost: 9.99, receiveAgain }));
    ok("cannot repeat pickup even with confirmation " + receiveAgain, r.status === 409 && !twice(r) && /Later delivery/.test(r.body.message) && cost() === 6399);
  }
  ok("later delivery adds goods only", (await send(order({ receiveAgain: true }))).status === 200 && cost() === 11799);
  reset();
  const earlier = order(); await send(earlier);
  const second = order({ receiveAgain: true });
  r = await send(second);
  ok("confirmed, it is received", r.status === 200 && qty() === "12,8,4");
  r = await send(second);
  ok("…and the confirmed request twice makes one", r.status === 200 && qty() === "12,8,4");
  ok("the first one's retry still answers ok", (await send(earlier)).status === 200 && qty() === "12,8,4");
  ok("the audit log says it was received again", d1.q("SELECT detail FROM audit_log WHERE action = 'inventory.received'").some(a => /"receivedAgain":true/.test(a.detail)));

  console.log("\n=== At the same moment ===");
  reset();
  const click = order({ vendorRef: "INV-200" });
  let rs = await Promise.all([send(click), send(click)]);
  ok("one Save clicked twice: both ok, one receipt", rs.every(x => x.status === 200) && qty() === "6,4,2");
  rs = await Promise.all([send(order({ vendorRef: "INV-201" })), send(order({ vendorRef: "INV-201" }))]);
  ok("two people receiving one invoice: one is refused", rs.filter(x => x.status === 200).length === 1 && rs.filter(twice).length === 1 && qty() === "12,8,4");
  rs = await Promise.all([1, 2].map(() => send({ ...order({ vendorRef: "INV-202" }), requestId: undefined })));
  ok("an older page that sends no key: the same", rs.filter(twice).length === 1 && qty() === "18,12,6");

  console.log("\n=== Voided, and the void undone ===");
  reset(); await send(order());
  const ids = d1.q("SELECT id FROM inventory_movements WHERE vendorRef = 'INV-100' ORDER BY id").map(x => x.id);
  for (const id of ids) await send({ action: "voidInventoryMovement", movementId: id, reason: "Wrong counts" });
  r = await send(order());
  ok("a voided receipt doesn't count: it can be received again", qty() === "6,4,2" && r.status === 200);
  r = await send({ action: "restoreInventoryMovement", movementId: ids[0] });
  ok("undoing the void would now count it twice: refused, and said", twice(r) && /Undoing this void would count it twice/.test(r.body.message) && qty() === "6,4,2");
  r = await send({ action: "restoreInventoryMovement", movementId: ids[0], receiveAgain: true });
  ok("…unless it's confirmed; its other lines then go without asking", r.status === 200 && (await send({ action: "restoreInventoryMovement", movementId: ids[1] })).status === 200 && qty() === "12,8,2");
  reset(); await send(order());
  const id = one("SELECT MIN(id) id FROM inventory_movements WHERE vendorRef = 'INV-100'").id;
  await send({ action: "voidInventoryMovement", movementId: id, reason: "Oops" });
  ok("one line voided by mistake and brought back: no question", (await send({ action: "restoreInventoryMovement", movementId: id })).status === 200 && qty() === "6,4,2");

  console.log("\n=== A supplier order ===");
  reset();
  d1._raw.exec(`INSERT INTO supplier_orders (id, connectionId, vendor, poNumber, status, createdAt) VALUES (71, 1, 'Sample Supply', 'PO-20261201-1', 'placed', '${now}'), (72, 1, 'Sample Supply', 'PO-20261201-2', 'placed', '${now}')`);
  r = await send(order({ supplierOrderId: 71, vendorRef: "88123" }));
  ok("received under the invoice's own number", r.status === 200 && qty() === "6,4,2");
  r = await send(order({ supplierOrderId: 71, vendorRef: "88999" }));
  ok("the same supplier order under another number is refused, naming it", twice(r) && /Supplier order PO-20261201-1 was already received on .* \(12 pieces, invoice #88123\)/.test(r.body.message));
  ok("…also with no number, or typed by hand as the number", twice(await send(order({ supplierOrderId: 71, vendorRef: "" }))) && twice(await send(order({ vendorRef: "po-20261201-1" }))));
  ok("another supplier order isn't", (await send(order({ supplierOrderId: 72, vendorRef: "PO-20261201-2" }))).status === 200 && twice(await send(order({ supplierOrderId: 72, vendorRef: "4" }))) && qty() === "12,8,4");
  ok("one that isn't there is said", (await send(order({ supplierOrderId: 7999 }))).status === 404);

  console.log("\n=== The other ways in ===");
  reset();
  const blanks = (extra) => ({ action: "receiveBlanks", blankId: 901, vendor: "Sample Supply", vendorRef: "INV-300", receivedAt: day, lines: [{ color: "Navy", size: "M", qty: 5, unitCost: 3 }], ...extra });
  ok("Receive one blank", (await send(blanks())).status === 200 && twice(await send(blanks())) && twice(await send(order({ vendorRef: "INV-300" }))) && (await send(blanks({ receiveAgain: true }))).status === 200 && qty() === "10,0,0");
  const sheet = (extra) => ({ action: "receiveTransferSheet", requestId: "sheet-twice-" + ++n, receivedAt: day, accountId: 981, vendor: "Other Supply", vendorRef: "SH-1", total: 50, rows: [{ transferId: transfer, count: 10, pctOfSheet: 80 }],
    writeoff: { pct: 10, description: "Misprints", categoryId: 991 }, personal: { pct: 10, description: "A gift" }, ...extra });
  const onHand = () => one("SELECT quantity q FROM transfers WHERE id = ?", transfer).q;
  const s1 = sheet(); r = await send(s1);
  ok("a transfer sheet is received, with its expense and draw", r.status === 200 && onHand() === 10 && r.body.writeoff.expenseId > 0 && r.body.personal.ownerEntryId > 0);
  const again = await send(sheet());
  ok("…its second receive is refused; its retry isn't", twice(again) && /Invoice #SH-1 from Other Supply/.test(again.body.message) && same((await send(s1)).body.writeoff, r.body.writeoff) && onHand() === 10 && one("SELECT count(*) n FROM expenses").n === 1);
  const mv = one("SELECT id FROM transfer_movements LIMIT 1").id;
  await send({ action: "voidTransferMovement", movementId: mv, reason: "Wrong" }); d1._raw.exec("DELETE FROM expenses; DELETE FROM owner_transactions");
  ok("…voided: it can be; undoing that void then asks", (await send(sheet())).status === 200 && twice(await send({ action: "restoreTransferMovement", movementId: mv })) && (await send({ action: "restoreTransferMovement", movementId: mv, receiveAgain: true })).status === 200 && onHand() === 20);
  reset();
  const rd = (extra) => order({ groups: [], rdAmount: 12, rdCategoryId: 991, personalAmount: 8, ...extra });
  ok("an order that is only an R&D part and a personal part", (await send(rd())).status === 200 && twice(await send(rd())) && one("SELECT count(*) n FROM expenses").n === 1 && one("SELECT count(*) n FROM owner_transactions").n === 1);

  reset();
  r = await send(order({ groups: [{ blankId: 901, lines: [{ color: "Navy", size: "M", qty: 5, total: null }] }] }));
  const one2 = await send(blanks({ lines: [{ color: "Navy", size: "M", qty: 5, unitCost: "" }] }));
  ok("a cost that wasn't given is asked for, not taken as free", r.status === 400 && /Enter what Navy M cost\. Type 0 if it was free/.test(r.body.message) && one2.status === 400 && /Type 0/.test(one2.body.message) && qty() === "0,0,0");
  r = await send(order({ groups: [{ blankId: 901, lines: [{ color: "Navy", size: "M", qty: 5, total: 0 }] }] }));
  ok("…a 0 is: free goods", r.status === 200 && qty() === "5,0,0" && cost() === 0);

  console.log("\n=== From a statement line ===");
  reset();
  d1._raw.exec(`INSERT INTO statement_lines (id, accountId, lineDate, description, amountCents, fingerprint, importedAt) VALUES (61, 981, '${day}', 'SAMPLE SUPPLY', -5400, 'a', 't'), (62, 981, '${day}', 'SAMPLE SUPPLY', -5400, 'b', 't')`);
  const line = (lineId, extra) => ({ ...order(extra), action: "createFromStatementLine", kind: "blanks", lineId, requestId: undefined, accountId: undefined });
  rs = await Promise.all([send(line(61)), send(line(61, { vendorRef: "INV-101" }))]);
  ok("a line made into an order twice at once: one order, matched to it", rs.filter(x => x.status === 200).length === 1 && qty() === "6,4,2" && one("SELECT count(*) n FROM statement_matches WHERE lineId = 61").n === 3);
  reset(); await send(order());
  r = await send(line(62));
  ok("an invoice received by hand before: refused, and the line stays open", twice(r) && qty() === "6,4,2" && one("SELECT count(*) n FROM statement_matches").n === 0);
  ok("…confirmed, it is recorded and matched", (await send(line(62, { receiveAgain: true }))).status === 200 && qty() === "12,8,4" && one("SELECT count(*) n FROM statement_matches WHERE lineId = 62").n === 3);

  console.log("\n=== The pages ask ===");
  let answers = [];
  const { w, d, sent } = await adminWindow(async (b) => answers.length && /receive|restore/.test(b.action) ? answers.shift() : { status: 200, body: { status: "ok" } });
  const refuse = { status: 409, body: { status: "error", code: "alreadyReceived", message: "Invoice #1 was already received." } }, fine = { status: 200, body: { status: "ok", total: 1 } };
  const press = async (text) => { for (let i = 0; i < 300; i++) { const b = [...d.querySelectorAll("button")].find(x => x.textContent.trim() === text); if (b) { b.click(); return true; } await new Promise(res => setTimeout(res, 10)); } return false; };
  answers = [refuse, fine];
  let p = w.receiveOnce_({ action: "receiveBlankOrder", requestId: "abcdefgh" });
  const asked = await press("It's another delivery"); await p;
  const both = sent.filter(b => b.action === "receiveBlankOrder");
  ok("Already received: the question, then the same request with the confirmation", asked && both.length === 2 && !both[0].receiveAgain && both[1].receiveAgain === true && both[1].requestId === "abcdefgh");
  answers = [refuse];
  p = w.receiveOnce_({ action: "receiveTransferSheet" }).then(() => "", e => e.message);
  await press("Don't record it");
  ok("…turned down: nothing more is sent and the form says why", /^Nothing was recorded\. Invoice #1/.test(await p) && sent.filter(b => b.action === "receiveTransferSheet").length === 1);
  const src = require("fs").readFileSync(__dirname + "/public/admin.js", "utf8");
  ok("every form that receives goes through it", (src.match(/receiveOnce_\(/g) || []).length === 6 && !/(mnApi_|hoopApi_|adminApi_)\(\{ action: "(receiveBlank|receiveTransfer|restoreInventory|restoreTransfer)/.test(src));
  ok("Receive… on a supplier order says which one", w.supplierOrderReceivePrefill_({ id: 71, poNumber: "PO-1", vendor: "V", lines: [] }).supplierOrderId === 71);
  const pre = w.supplierOrderReceivePrefill_({ id: 71, poNumber: "PO-1", vendor: "V", lines: [{ blankId: 901, color: "Navy", size: "M", qty: 5 }, { blankId: 901, color: "Navy", size: "L", qty: 2, unitCents: 400 }] });
  const box = d.createElement("div"); d.body.appendChild(box);
  let can = null;
  const form = w.blankOrderForm_(box, { blanks: [{ id: 901, name: "Example tee", sizes: [{ color: "Navy", size: "M" }, { color: "Navy", size: "L", vendorPrice: 4 }] }], cats: [], prefill: pre, target: () => null, onChange: (x) => { can = x; } });
  form.total();
  const costs = [...box.querySelectorAll(".rcc-cost")], type = (el, v) => { el.value = v; el.dispatchEvent(new w.Event("input")); };
  ok("Receive… for a line with no price on file leaves its cost empty and asks for it", costs[0].value === "" && costs[1].value === "8.00" && can === false && /Enter what Navy M cost/.test(box.querySelector(".rcc-unpriced").textContent) && form.collect().groups[0].lines[0].total === null);
  type(costs[0], "0");
  ok("…a typed 0 will do", can === true && !box.querySelector(".rcc-unpriced") && form.collect().groups[0].lines[0].total === 0);
  delete costs[0].dataset.touched; type(costs[0], ""); delete costs[0].dataset.touched; type(box.querySelector(".rcc-qty"), "3");
  ok("…nor does typing the quantity fill in a 0", costs[0].value === "" && can === false);
  w.close();

  console.log("\n=== A box for two orders ===");
  d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, paidForWork) VALUES ('BOX-1', 'club', 'Alex Sample', 'a@example.com', 't', 1, 1), ('BOX-2', 'club', 'Sam Sample', 's@example.com', 't', 1, 1);
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, unitPriceCents, blankOrderedAt, blankShippedAt) VALUES (9101, 'BOX-1', 'club', 'p', 'Tee', 'shirt', 'M', 1, 1000, '${now}', '2026-12-10'), (9102, 'BOX-2', 'club', 'p', 'Tee', 'shirt', 'M', 1, 1000, '${now}', NULL);
    INSERT INTO supplier_orders (id, connectionId, vendor, poNumber, status, itemIdsJson, boxesJson, createdAt) VALUES (79, 1, 'Sample Supply', 'PO-BOX', 'placed', '[9101,9102]', '{"boxes":[{"tn":"1ZBOX","day":"2026-12-10","items":[{"p":"SUB-9","l":0,"n":2}],"staff":{"BOX-1":{"yes":[9101],"no":{}}},"on":["BOX-2"],"named":["SUB-9 \u00d72"]}],"ours":[9101]}', '${now}');
    INSERT INTO blank_shipments (id, carrier, trackingNumber, vendor, shippedAt, createdAt, updatedAt, supplierPoNumber) VALUES (791, 'UPS', '1ZBOX', 'Sample Supply', '2026-12-10', 't', 't', 'PO-BOX'); INSERT INTO blank_shipment_items (shipmentId, itemId) VALUES (791, 9101);`);
  const linked = () => d1.q("SELECT itemId i FROM blank_shipment_items ORDER BY itemId").map(x => x.i).join(), ship = (b) => send({ id: 791, ...b });
  r = await ship({ action: "deleteBlankShipment", orderId: "BOX-1" });
  ok("a page that doesn't say which order can't remove it from both", r.status === 409 && /BOX-1, BOX-2/.test(r.body.message) && linked() === "9101");
  r = await ship({ action: "updateBlankShipment", orderId: "BOX-2", orderIds: ["BOX-2"], itemIds: [9102], wholeItemIds: [9102, 5], carrier: "UPS", trackingNumber: "1ZBOX", shippedAt: "2026-12-10" });
  ok("saved from one order: the other's line stays, and the log says what was marked", r.status === 200 && linked() === "9101,9102" && d1.q("SELECT detail FROM audit_log WHERE action = 'blank.shipment_updated'").some(x => /"allOnTheirWay":\[9102\]/.test(x.detail)));
  r = await ship({ action: "deleteBlankShipment", orderId: "BOX-1", orderIds: ["BOX-1"] });
  ok("removed from one: the answer says where it still is", r.status === 200 && same(r.body.stillOn, ["BOX-2"]) && linked() === "9102" && one("SELECT blankShippedAt b FROM order_items WHERE id = 9101").b === null);
  const { w: w2, d: d2, sent: sent2 } = await adminWindow(async (b) => ({ status: 200, body: { status: "ok", stillOn: ["BOX-1"], orders: [] } }));
  w2.showBlankShippedModal = async () => ({ add: [], remove: [791], update: [{ id: 792, items: [{ orderId: "BOX-2", itemId: 9102 }], itemIds: [9102], wholeItemIds: [9102], carrier: "UPS", trackingNumber: "1Z" }] });
  await w2.blankShippedFlow_("club", [{ orderId: "BOX-2", items: [] }]);
  ok("the window names its orders and says where a removed box still is", same(sent2.filter(b => /BlankShipment$/.test(b.action)).map(b => [b.action, b.orderIds]), [["deleteBlankShipment", ["BOX-2"]], ["updateBlankShipment", ["BOX-2"]]]) && /still on BOX-1/.test(d2.body.textContent));
  w2.close();
})().catch(e => { console.error(e); process.exit(1); });
