// Voiding a receipt whose pieces have been used is refused, naming the pieces and the orders and saying what to do in order:
// enter the right receipt, count stock, then void. Each way a receipt gets entered wrong is followed to its end here, for
// blanks and for transfer sheets: the right stock, orders that keep the cost they were made with, and what that leaves in the
// books said on the inventory report and the tax packet's Part III. The same for a corrected sheet and for supplies. Real API,
// database and page; every name is invented.
process.env.TZ = "UTC";
require("./testlib/steady-clock.js").startAt("2026-12-15T15:00:01Z");   // what is recorded "now" belongs to the 2026 this test looks at
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 2 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship; UPDATE products SET reorderQr = ''");
  const { wrong, hidden } = require("./testlib/stock-books")(S);
  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });
  const at = (day) => `2026-11-${day}T12:00:00.000Z`, last = (t) => d1.q(`SELECT MAX(id) i FROM ${t}`)[0].i;
  const { w, d, wait, sent, answer } = await require("./testlib/stock-page")(S);
  let no = 0;
  const order = async (config, qty, day) => {
    const orderId = "V-" + (++no);
    await db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: at("01") }, [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty, unitPrice: 10, config }]);
    await db.setFulfillmentStage(d1, orderId, "manufactured", { at: at(day) }); await db.setFulfillmentStage(d1, orderId, "shipped", { at: at(day) });
    return orderId;
  };
  const lineCost = (o) => d1.q("SELECT cogsCents c FROM order_items WHERE orderId = ?", o)[0].c / 100;
  const blanks = {
    word: "blank", action: "Inventory", table: "inventory_movements",
    make: async (name) => (await db.createBlank(d1, { name, productType: "cap", colors: [{ color: "Navy", images: [], sizes: [{ size: "OSFA", purchasePrice: 0, quantity: 0 }] }] })).id,
    receive: async (id, qty, unitCost, day = "02") => { const r = await act({ action: "receiveBlanks", blankId: id, lines: [{ color: "Navy", size: "OSFA", qty, unitCost }], receivedAt: `2026-11-${day}`, paidPersonally: true }); if (r.status !== 200) throw new Error(r.body.message); return last("inventory_movements"); },
    use: async (id, qty, day = "03") => { await db.setBlankLink(d1, "club", "p1", "", "OSFA", id, "Navy", "OSFA"); return order(undefined, qty, day); },
    have: (id) => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ?", id)[0].q,
    count: (id, counted, onHand) => act({ action: "countBlankStock", rows: [{ blankId: id, color: "Navy", size: "OSFA", counted, onHand }] }),
  };
  const sheets = {
    word: "transfer", action: "Transfer", table: "transfer_movements",
    make: (name) => db.createTransfer(d1, { name }),
    receive: async (id, count, each, day = "02") => { const r = await act({ action: "receiveTransferSheet", rows: [{ transferId: id, count, pctOfSheet: 100 }], total: count * each, receivedAt: `2026-11-${day}`, paidPersonally: true }); if (r.status !== 200) throw new Error(r.body.message); return last("transfer_movements"); },
    use: async (id, qty, day = "03") => { d1._raw.exec("DELETE FROM product_blank_links WHERE productId = 'p1'"); return order({ garmentColor: "", locations: [{ location: "front", label: "Front", kind: "transfer", graphicName: "x", transferId: id }] }, qty, day); },
    have: (id) => d1.q("SELECT quantity q FROM transfers WHERE id = ?", id)[0].q,
    count: (id, counted, onHand) => act({ action: "countTransferStock", rows: [{ transferId: id, counted, onHand }] }),
  };
  // The tax packet's Part III as the page prints it, and what the app's own figures say was used.
  const part3 = async () => {
    const inventory = (await act({ action: "getInventoryReport", dateFrom: "2026-01-01", dateTo: "2026-12-31" })).body;
    const box = d.createElement("div"); box.innerHTML = w.taxPacketHtml_({ dateFrom: "2026-01-01", dateTo: "2026-12-31", errors: {}, inventory }, ["cogs"], { business: "Test Shop" });
    const line = {}; box.querySelectorAll("table")[0].querySelectorAll("tbody tr").forEach(tr => { const c = [...tr.children].map(x => x.textContent); line[c[0]] = Number(c[2].replace(/[$,]/g, "").replace("−", "-")); });
    const note = box.querySelector(".books-off");
    return { line, used: Math.round((inventory.totals.cogs + inventory.transfers.totals.cogs + inventory.totals.writeoffs + inventory.transfers.totals.writeoffs) * 100) / 100, note: note ? note.textContent : "", strong: !!note && note.classList.contains("warn"), blanks: inventory.rollForward.check, transfers: inventory.transfers.check };
  };
  // Stock is what its history says; line 42 is what was used plus what doesn't add up; and the packet says both parts of that.
  const said = async () => {
    const bad = [...await wrong(), ...await hidden()], p = await part3(), $ = (n) => (n < 0 ? "−" : "") + "$" + Math.abs(n).toFixed(2);
    if (Math.abs(p.line[42] - p.used - p.blanks - p.transfers) > 0.011) bad.push(`line 42 is ${p.line[42]}, used ${p.used}, off by ${p.blanks} and ${p.transfers}`);
    const off = Math.max(Math.abs(p.blanks), Math.abs(p.transfers));
    if (off >= 0.05 ? !(p.note.includes(p.blanks ? $(p.blanks) + " for blanks" : "") && p.note.includes(p.transfers ? $(p.transfers) + " for transfer" : "")) || p.strong !== off > 1 : p.note) bad.push(`off by ${p.blanks} and ${p.transfers}, and the packet says "${p.note}"`);
    if (bad.length) console.log("   " + bad.join("\n   "));
    return !bad.length;
  };
  const off = async (k) => (await part3())[k === blanks ? "blanks" : "transfers"];

  for (const k of [blanks, sheets]) {
    console.log(`=== A ${k.word}'s receipt, entered wrong ===`);
    const voided = (id) => !!d1.q(`SELECT voidedAt v FROM ${k.table} WHERE id = ?`, id)[0].v, audits = () => d1.q("SELECT COUNT(*) n FROM audit_log WHERE action LIKE '%.movement_voided'")[0].n;
    const undo = (id, more) => act({ action: `void${k.action}Movement`, movementId: id, reason: "Entered wrong", ...more }), back = (id) => act({ action: `restore${k.action}Movement`, movementId: id });
    // Step 2 as the message says it: what's on the shelf, plus the number it names.
    const countUp = (id, shelf, r) => k.count(id, shelf + Number(/add the (\d+) from this entry/.exec(r.body.message)[1]), k.have(id));

    // The same delivery entered twice.
    const dup = await k.make("Twice " + k.word); await k.receive(dup, 10, 4); const copy = await k.receive(dup, 10, 4); await k.use(dup, 7);
    let r = await undo(copy);
    ok("entered twice, 7 of 10 used: the copy voids at once, 3 left", r.status === 200 && k.have(dup) === 3 && r.body.stockDelta === -10 && await said());
    // ...and more used than one delivery had: pieces nobody entered.
    const over = await k.make("Overused " + k.word); await k.receive(over, 10, 4); const copy2 = await k.receive(over, 10, 4), who = await k.use(over, 12), n = audits();
    r = await undo(copy2);
    ok("12 used of one delivery of 10 entered twice: refused, naming how many, the order and what it would leave", r.status === 409 && r.body.code === "alreadyUsed" && new RegExp(`2 of the 10 Overused ${k.word}`).test(r.body.message) && r.body.message.includes(who) && /leave -2 in stock/.test(r.body.message) && r.body.used.qty === 2);
    ok("…with what to do in order: the right receipt, Count stock, then void", /1\. If the right receipt isn't entered yet, enter it.*2\. If that isn't enough, count.*add the 10 from this entry.*Count stock\. 3\. Void this entry\./.test(r.body.message));
    ok("…and nothing was changed or recorded; a page still open from before can't confirm it either", (await undo(copy2, { confirmUsed: true })).status === 409 && !voided(copy2) && k.have(over) === 8 && audits() === n);
    ok("counted as 1 on the shelf, which leaves the 10 of the copy out, it would still be refused", (await k.count(over, 1, 8)).status === 200 && (await undo(copy2)).status === 409);
    await countUp(over, 1, r); r = await undo(copy2);
    ok("counted as 1 on the shelf plus those 10, it voids: 1 left, one delivery bought", r.status === 200 && k.have(over) === 1 && await said());

    // 100 typed for 10.
    const many = await k.make("Miscounted " + k.word), hundred = await k.receive(many, 100, 4); const m1 = await k.use(many, 7);
    r = await undo(hundred);
    ok("100 typed for 10: refused while it's the only receipt", r.status === 409 && k.have(many) === 93);
    await k.receive(many, 10, 4); r = await undo(hundred);
    ok("the right 10 entered first, it voids: 3 left", r.status === 200 && k.have(many) === 3 && lineCost(m1) === 28 && await said());

    ok("…and with nothing costed wrong so far, the books add up to the few cents of rounding", Math.abs(await off(k)) < 0.05);

    // $40 typed for $4.
    const dear = await k.make("Mispriced " + k.word), forty = await k.receive(dear, 10, 40), d1_ = await k.use(dear, 7), d2_ = await k.use(dear, 1, "05");
    ok("$40 typed for $4: the orders cost $280 and $40", lineCost(d1_) === 280 && lineCost(d2_) === 40 && (await undo(forty)).status === 409);
    await k.receive(dear, 10, 4); r = await undo(forty);
    ok("the right one entered and that one voided: 2 left, and the orders keep the $280 and $40 they were made with", r.status === 200 && k.have(dear) === 2 && lineCost(d1_) === 280 && lineCost(d2_) === 40 && !r.body.recosted && await said());
    ok("…which is $288 more than was paid, and the report says so", Math.abs(await off(k) + 288) < 0.05);
    if (k === blanks) { r = await act({ action: "recomputeBlankAverageCosts", id: dear }); if (r.status !== 200) throw new Error(r.body.message); }
    ok("…Re-work average cost doesn't change that; the next order costs $4 a piece", Math.abs(await off(k) + 288) < 0.05 && lineCost(await k.use(dear, 1, "06")) === 4 && lineCost(d1_) === 280);
    r = await back(forty);
    ok("undoing that void leaves the orders alone too", r.status === 200 && k.have(dear) === 11 && lineCost(d1_) === 280 && await said());
    if (k === sheets) {
      await undo(forty);
      const wrongSheet = await k.make("Resheeted transfer"), typed = await k.receive(wrongSheet, 10, 40), o = await k.use(wrongSheet, 7), was = await off(k);
      r = await act({ action: "editTransferSheet", movementId: typed, rows: [{ transferId: wrongSheet, count: 10, pctOfSheet: 100 }], total: 40, receivedAt: "2026-11-02", paidPersonally: true });
      ok("a sheet's own cost corrected with Open sheet does re-cost its order, and leaves nothing over", r.status === 200 && lineCost(o) === 28 && await off(k) === was && await said());
    } else await undo(forty);

    // The right receipt is smaller than what was used.
    const few = await k.make("Fewer " + k.word), ten = await k.receive(few, 10, 4), f1 = await k.use(few, 7);
    await k.receive(few, 5, 6); r = await undo(ten);
    ok("10 typed for 5, 7 used: still refused with the right 5 in", r.status === 409 && /leave -2/.test(r.body.message));
    await countUp(few, 0, r); r = await undo(ten);
    ok("counted (none on the shelf, plus those 10), it voids: none left, and the 2 nobody received are a correction", r.status === 200 && k.have(few) === 0 && d1.q(`SELECT SUM(qtyDelta) n FROM ${k.table} WHERE kind = 'adjust' AND voidedAt IS NULL AND ${k.word}Id = ?`, few)[0].n === 2 && lineCost(f1) > 0 && await said());

    // Stock already below zero.
    const low = await k.make("Short " + k.word), twice = await k.receive(low, 10, 4); await k.use(low, 13);
    r = await undo(twice);
    ok("13 made from 10: stock is below zero already, and voiding the receipt is refused", k.have(low) === -3 && r.status === 409 && /10 of the 10/.test(r.body.message) && /leave -13/.test(r.body.message) && await wrong().then(x => !x.length));
    await countUp(low, 4, r); r = await undo(twice);
    ok("counted (4 on the shelf, plus those 10), it voids: 4 left", r.status === 200 && k.have(low) === 4 && await said());
    const late = await k.make("Late " + k.word); await k.receive(late, 2, 4); const l1 = await k.use(late, 5, "03");
    ok("5 made from 2, the rest at the same price until a receipt says otherwise", k.have(late) === -3 && lineCost(l1) === 20);
    await k.receive(late, 10, 9, "06");
    ok("the late receipt at $9: 7 left, the order keeps its $20, and the report says what that leaves", k.have(late) === 7 && lineCost(l1) === 20 && await hidden().then(x => !x.length));

    // Closed months: nothing in them changes, and nothing is voided or put back in them.
    const shut = await k.make("Closed " + k.word), wrongCost = await k.receive(shut, 10, 8, "02"), c1 = await k.use(shut, 2, "04");
    d1._raw.exec(`UPDATE ${k.table} SET occurredAt = '2026-12-04T12:00:00.000Z' WHERE orderId = '${c1}'; INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-12', 't', 'test')`);
    await k.receive(shut, 10, 4, "02"); r = await undo(wrongCost);
    ok("a use in a closed month keeps its cost", r.status === 200 && lineCost(c1) === 16 && k.have(shut) === 8);
    d1._raw.exec("DELETE FROM closed_periods; INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-11', 't', 'test')");
    ok("an entry dated in a closed month isn't voided", (await undo(copy, {})).status >= 400 && (await undo(ten)).status >= 400 && (await back(wrongCost)).status === 409);
    d1._raw.exec("DELETE FROM closed_periods");

    // A blank or transfer deleted since: no other receipt can be entered for it, so the steps would be no help.
    const gone = await k.make("Gone " + k.word), g1 = await k.receive(gone, 4, 8); await k.use(gone, 4);
    r = await act(k === blanks ? { action: "deleteBlank", id: gone } : { action: "deleteTransfer", id: gone, transferId: gone });
    ok(`a ${k.word} with none left can be deleted`, r.status === 200 && !d1.q(`SELECT 1 FROM ${k === blanks ? "blanks" : "transfers"} WHERE id = ?`, gone).length);
    r = await undo(g1);
    ok("…its used receipt isn't voided, and the message says what can be done instead of steps that can't", r.status === 409 && /has been deleted since/.test(r.body.message) && /tell your accountant/.test(r.body.message) && !/Count stock|1\. If/.test(r.body.message) && !voided(g1));

    // A count's own entry, and two at once.
    const cnt = await k.make("Counted " + k.word); await k.receive(cnt, 2, 5); await k.count(cnt, 9, 2); const adj = last(k.table); await k.use(cnt, 8, "25");
    r = await undo(adj);
    ok("a count that added pieces since used is refused the same way", r.status === 409 && /6 of the 7/.test(r.body.message) && k.have(cnt) === 1);
    const race = await k.make("Raced " + k.word), got = await k.receive(race, 10, 4), inner = d1.batch.bind(d1); let once = true;
    d1.batch = async (l) => { if (once) { once = false; await k.use(race, 3); } return inner(l); };
    let e = null; try { await db[`void${k.action}Movement`](d1, got, "x"); } catch (x) { e = x; }
    d1.batch = inner;
    ok("3 used while it was being voided: nothing is voided over them", !!e && e.userFacing && k.have(race) === 7 && !voided(got) && await said());
    const free = await k.make("Free " + k.word), f = await k.receive(free, 5, 4), both = await Promise.all([undo(f), undo(f)]);
    ok("two people voiding one at once: it is voided once", both.filter(x => x.status === 200).length === 1 && k.have(free) === 0 && await said());
  }

  console.log("=== A receipt that leaves an order short ===");
  const held = await blanks.make("Promised cap"), five = await blanks.receive(held, 5, 4);
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", held, "Navy", "OSFA");
  await db.insertOrder(d1, { orderId: "V-H", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: at("01") }, [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 10 }]);
  d1._raw.exec("UPDATE order_items SET blankOrderedAt = '2026-11-03', blankReceivedAt = '2026-11-04' WHERE orderId = 'V-H'");
  let r = await act({ action: "voidInventoryMovement", movementId: five, reason: "x" });
  ok("none of it used, it voids and says which order it leaves short", r.status === 200 && blanks.have(held) === 0 && /0 on hand, 3 set aside for V-H/.test(r.body.shortMessage));
  r = await act({ action: "restoreInventoryMovement", movementId: five });
  ok("…nothing to say once it's back", r.status === 200 && blanks.have(held) === 5 && !r.body.shortMessage);

  console.log("=== A sheet corrected to fewer than were used ===");
  const logo = await sheets.make("Front logo"), side = await sheets.make("Side logo"), mv = await sheets.receive(logo, 10, 2); await sheets.use(logo, 7);
  const edit = (count, more) => act({ action: "editTransferSheet", movementId: last("transfer_movements WHERE kind = 'purchase' AND voidedAt IS NULL AND transferId = " + logo), rows: [{ transferId: logo, count, pctOfSheet: 100 }], total: 20, receivedAt: "2026-11-02", paidPersonally: true, ...more });
  const changes = () => d1.q("SELECT COUNT(*) n FROM audit_log WHERE action = 'transfer.sheet_edited'")[0].n, before = changes();
  for (const preview of [true, false]) {
    r = await edit(1, { preview });
    ok(`${preview ? "previewing" : "saving"} 10 as 1 with 7 used is refused, saying what to do`, r.status === 400 && /leave -6 of Front logo/.test(r.body.message) && /add the 9 this change takes off/.test(r.body.message) && sheets.have(logo) === 3 && changes() === before);
  }
  r = await edit(1, { rows: [{ transferId: side, count: 10, pctOfSheet: 100 }] });
  ok("…and so is naming another transfer on that row", r.status === 400 && /leave -7 of Front logo/.test(r.body.message) && sheets.have(side) === 0);
  await sheets.count(logo, 0 + 9, 3); r = await edit(1);
  ok("counted (none on the shelf, plus those 9), it saves: none left", r.status === 200 && sheets.have(logo) === 0 && !!d1.q("SELECT voidedAt v FROM transfer_movements WHERE id = ?", mv)[0].v && await said());
  const neg = await sheets.make("Short logo"), nm = await sheets.receive(neg, 4, 2); await sheets.use(neg, 9);
  r = await act({ action: "editTransferSheet", movementId: nm, rows: [{ transferId: neg, count: 6, pctOfSheet: 100 }], total: 12, receivedAt: "2026-11-02", paidPersonally: true });
  ok("a sheet of stock below zero can be corrected upwards, even while it stays below", r.status === 200 && sheets.have(neg) === -3 && !(await wrong()).length);
  await sheets.count(neg, 0, -3);
  ok("…and a count sets it right", sheets.have(neg) === 0 && await said());

  console.log("=== From the page ===");
  const tote = await blanks.make("Plain tote"), in5 = await blanks.receive(tote, 5, 4), toteOrder = await blanks.use(tote, 5, "05"), asked = [];
  await w.showBlankHistoryModal({ id: tote, name: "Plain tote" }, () => {});
  answer((q) => { asked.push(q); return "Entered twice"; });
  const posts = () => sent.filter(x => x.action === "voidInventoryMovement").length;
  await w.voidBlankMovement_(String(in5));
  const box = () => d.querySelector(".void-refused");
  ok("Void on a used receipt says it isn't voided, why, and the three steps a line each, and asks nothing", asked.length === 1 && !!box() && box().textContent.includes(toteOrder) && box().textContent.split("\n").length === 4 && /^3\. Void this entry\./.test(box().textContent.split("\n")[3]) && posts() === 1 && blanks.have(tote) === 0);
  d.getElementById("voidRefusedOk").click();
  ok("OK closes it", !box());
  await blanks.receive(tote, 5, 7);
  await w.voidBlankMovement_(String(in5));
  ok("with the right one in, Void works, and says nothing about costs: the order keeps its $20", !box() && !!d1.q("SELECT voidedAt v FROM inventory_movements WHERE id = ?", in5)[0].v && lineCost(toteOrder) === 20 && /Entry voided/.test(d.body.textContent) && !/re-costed/.test(d.body.textContent));
  answer(() => true);
  const badge = await sheets.make("Badge"), bm = await sheets.receive(badge, 3, 2); await sheets.use(badge, 3, "05");
  const app = d.createElement("div"); d.body.appendChild(app);
  await w.renderTransfers(app); await w.transferHistory_(badge);
  answer(() => "Wrong sheet");
  await w.transferVoid_(String(bm));
  ok("the same for a transfer's entry", !!box() && /3 of the 3 Badge/.test(box().textContent) && !d1.q("SELECT voidedAt v FROM transfer_movements WHERE id = ?", bm)[0].v);
  d.getElementById("voidRefusedOk").click();
  // The report's transfer cards and the packet: a transfer count is a correction in both.
  const inv = d.createElement("div"); d.body.appendChild(inv);
  await w.renderInventoryReport(inv);
  d.getElementById("cogsFrom").value = "2026-01-01"; d.getElementById("cogsTo").value = "2026-12-31"; d.getElementById("cogsFilters").dispatchEvent(new w.Event("submit", { cancelable: true, bubbles: true }));
  const rep = (await act({ action: "getInventoryReport", dateFrom: "2026-01-01", dateTo: "2026-12-31" })).body, t = rep.transfers.totals;
  await wait(() => /Transfer sheets/.test(inv.textContent) && /Count corrections/.test(inv.textContent));
  ok("Inventory & COGS shows the transfers' count corrections beside their purchases", t.corrections > 0 && inv.textContent.includes("± Count corrections"));
  const words = (sel) => (inv.querySelector(sel) || { textContent: "" }).textContent;
  ok("…and under each roll-forward by how much it doesn't add up, why, and what to do", Math.abs(rep.rollForward.check) > 1 && Math.abs(rep.transfers.check) > 1
    && [".cogs-check", ".cogs-transfer-check"].every(x => /Doesn't add up by/.test(words(x)) && /keeps the cost it was made with/.test(words(x)) && /What to do:/.test(words(x)) && /line 42/.test(words(x)))
    && words(".cogs-check").includes(Math.abs(rep.rollForward.check).toFixed(2)) && words(".cogs-transfer-check").includes(Math.abs(rep.transfers.check).toFixed(2)) && /Re-work average cost sets what the next orders cost; it doesn't change this/.test(words(".cogs-check")) && /Open sheet/.test(words(".cogs-transfer-check")));
  const p = await part3();
  ok("the tax packet's line 39 has the corrections of blanks and transfers, and line 42 is what was used plus what doesn't add up", p.line[39] === Math.round((rep.totals.corrections + t.corrections) * 100) / 100 && Math.abs(p.line[42] - p.used - p.blanks - p.transfers) < 0.011 && p.strong);

  console.log("=== Supplies ===");
  const film = (await db.saveSupply(d1, { name: "Film", kind: "other", unit: "sheet" })).supply, films = () => d1.q("SELECT quantity q FROM supplies WHERE id = ?", film.id)[0].q;
  await db.receiveSupply(d1, { supplyId: film.id, qty: 10, totalCostCents: 1000 });
  await db.adjustSupply(d1, { supplyId: film.id, qty: -8, note: "Used" });
  const fm = d1.q("SELECT id FROM supply_movements WHERE supplyId = ? AND kind = 'purchase'", film.id)[0].id;
  r = await act({ action: "voidSupplyMovement", id: fm, confirmUsed: true });
  ok("a supply's receipt that has been used is refused the same way", r.status === 400 && r.body.code === "alreadyUsed" && /leave -8/.test(r.body.message) && /add the 10 from this entry/.test(r.body.message) && films() === 2 && !d1.q("SELECT voidedAt v FROM supply_movements WHERE id = ?", fm)[0].v);
  await act({ action: "countSupply", supplyId: film.id, counted: 3 + 10, onHand: 2 });
  r = await act({ action: "voidSupplyMovement", id: fm });
  ok("counted (3 on the shelf, plus those 10), it voids: 3 left", r.status === 200 && films() === 3);
  r = await act({ action: "adjustSupply", supplyId: film.id, qty: -4, note: "Damaged" });
  ok("taking 4 off when there are 3 is refused, pointing to Count", r.status === 400 && /only 3 in stock/.test(r.body.message) && /Use Count/.test(r.body.message) && films() === 3);
  r = await act({ action: "adjustSupply", supplyId: film.id, qty: -3, note: "Damaged" });
  ok("…3 is not", r.status === 200 && films() === 0);
  ended = true; process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
