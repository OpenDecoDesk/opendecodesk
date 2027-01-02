// Count stock: a typed count belongs to the stock number it was typed against. When stock has changed since, that row isn't
// corrected; it shows the new number and asks to be counted again, on the page and on the server. And stock taken below what
// is set aside for orders is said at once, and listed on Blanks to order with the orders that hold it. Real page, API and
// database; every name is invented.
process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship; DELETE FROM product_blank_links");
  const { wrong } = require("./testlib/stock-books")(S);
  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });
  const EVIL = "Cap <img src=x onerror=alert(1)>";
  const blank = async (name, qty) => {
    const id = (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", colors: [{ color: "Navy", images: [], sizes: [{ size: "OSFA", purchasePrice: 0, quantity: 0 }] }] })).id;
    if (qty) await db.receiveBlanks(d1, { blankId: id, lines: [{ color: "Navy", size: "OSFA", qty, unitCost: 4 }], receivedAt: "2026-11-02T12:00:00.000Z" });
    return id;
  };
  const size = (id) => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ?", id)[0].q;
  const adjusts = (id) => d1.q("SELECT qtyDelta q FROM inventory_movements WHERE blankId = ? AND kind = 'adjust'", id).map(r => r.q).join();
  const setAside = async (orderId, id, qty) => {   // an order whose blanks came in
    await db.setBlankLink(d1, "club", "p1", "", "OSFA", id, "Navy", "OSFA");
    await db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat <b>Example</b>", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" }, [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty, unitPrice: 10 }]);
    d1._raw.exec(`UPDATE order_items SET blankOrderedAt = '2026-11-03', blankReceivedAt = '2026-11-04' WHERE orderId = '${orderId}'`);
  };

  console.log("=== The server ===");
  const a = await blank("Alpha cap", 10), b = await blank("Beta cap", 10);
  let r = await act({ action: "countBlankStock", rows: [{ blankId: a, color: "Navy", size: "OSFA", counted: 8, onHand: 9 }, { blankId: b, color: "Navy", size: "OSFA", counted: 9, onHand: 10 }] });
  ok("a count typed against another number is refused with the number now; the row beside it is corrected", r.body.failed.length === 1 && /it's 10 now/.test(r.body.failed[0].error) && size(a) === 10 && size(b) === 9);
  r = await act({ action: "countBlankStock", rows: [{ blankId: a, color: "Navy", size: "OSFA", counted: 8 }] });
  ok("one that doesn't say what it was typed against is refused, not taken as typed against 0", (r.status !== 200 || r.body.failed.length === 1) && size(a) === 10);
  d1._raw.exec(`UPDATE blank_sizes SET quantity = 0 WHERE blankId = ${b}`);
  r = await act({ action: "countBlankStock", rows: [{ blankId: b, color: "Navy", size: "OSFA", counted: 5 }] });
  ok("…also when there are 0", (r.status !== 200 || r.body.failed.length === 1) && size(b) === 0);
  d1._raw.exec(`UPDATE blank_sizes SET quantity = 9 WHERE blankId = ${b}`);
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 6 });
  const shelf = () => d1.q("SELECT quantity q FROM ready_to_ship WHERE productId = 'p3'")[0].q;
  r = await act({ action: "setReadyToShipQty", productId: "p3", size: "", quantity: 4, onHand: 5 });
  ok("a finished-stock count typed against another number is refused with the number now", r.status !== 200 && /it's 6 now/.test(r.body.message) && shelf() === 6);
  r = await act({ action: "setReadyToShipQty", productId: "p3", size: "", quantity: 4, onHand: 6 });
  ok("…typed against the right one, it is recorded", r.status === 200 && shelf() === 4);
  const film = (await db.saveSupply(d1, { name: "Film", kind: "other", unit: "sheet" })).supply;
  await db.receiveSupply(d1, { supplyId: film.id, qty: 10, totalCostCents: 1000 });
  const films = () => d1.q("SELECT quantity q FROM supplies WHERE id = ?", film.id)[0].q;
  r = await act({ action: "countSupply", supplyId: film.id, counted: 3, onHand: 12 });
  ok("a supply's count typed against another number is refused with the number now", r.status !== 200 && /it's 10/.test(r.body.message) && films() === 10);
  ok("…typed against the right one, it is recorded", (await act({ action: "countSupply", supplyId: film.id, counted: 3, onHand: 10 })).status === 200 && films() === 3);

  // A page still open from before the number was asked for: it sends the count alone.
  const logo = await db.createTransfer(d1, { name: "Old page logo" });
  await db.receiveTransferSheet(d1, { rows: [{ transferId: logo, count: 6, pctOfSheet: 100 }], totalCents: 600, receivedAt: "2026-11-02" });
  r = await act({ action: "countTransferStock", rows: [{ transferId: logo, counted: 2 }] });
  ok("an older page's count of a transfer is refused like a blank's, and says to reload", (r.status !== 200 || /Reload/.test(r.body.failed[0].error)) && d1.q("SELECT quantity q FROM transfers WHERE id = ?", logo)[0].q === 6);
  ok("…its counts of finished stock and supplies, which never came with the number, are taken as typed", (await act({ action: "setReadyToShipQty", productId: "p3", size: "", quantity: 5 })).status === 200 && shelf() === 5
    && (await act({ action: "countSupply", supplyId: film.id, counted: 7 })).status === 200 && films() === 7);
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 4 });

  console.log("=== The Count stock window ===");
  const { w, d, wait, settled, sent } = await require("./testlib/stock-page")(S);
  const row = (id) => [...d.querySelectorAll("#scTable tr[data-sc]")].find(t => t.dataset.sc.split("|")[0] === String(id));
  const type = (id, v) => { const i = row(id).querySelector(".sc-count"); i.value = String(v); i.dispatchEvent(new w.Event("input", { bubbles: true })); };
  const reload = async (f) => { const n = sent.filter(x => /^getBlanks$|^listTransfers$|^get(Blank|Transfer)StockCount$/.test(x.action)).length; await f(); await wait(() => sent.filter(x => /^getBlanks$|^listTransfers$|^get(Blank|Transfer)StockCount$/.test(x.action)).length > n); await settled(); };
  w.showStockCount_("blanks", () => {});
  await wait(() => row(a) && row(b));
  type(a, 7); type(b, 8);
  ok("two counts typed: both differ", /2 differ/.test(d.getElementById("scSum").textContent));
  await act({ action: "receiveBlanks", blankId: a, lines: [{ color: "Navy", size: "OSFA", qty: 5, unitCost: 4 }] });   // someone else, meanwhile
  await reload(async () => row(b).querySelector('[data-sc-act="correct"]').click());
  ok("5 came in for the first while the second was corrected: the first asks to be counted again, with the new number, its box empty",
    /You typed 7 when there were 10 in the system\. It's 15 now: count this one again\./.test(row(a).textContent) && row(a).querySelector(".sc-count").value === "" && /Count again/.test(row(a).querySelector(".sc-diff").textContent) && size(b) === 8);
  ok("…it offers nothing to settle, and Correct all has nothing left to do", !row(a).querySelector('[data-sc-act="correct"]') && !row(a).querySelector('[data-sc-act="writeoff"]') && d.getElementById("scAll").style.visibility === "hidden" && /1 to count again/.test(d.getElementById("scSum").textContent));
  type(b, 6);
  await reload(async () => d.getElementById("scAll").click());
  ok("Correct all does the other row and leaves this one's stock alone", size(b) === 6 && size(a) === 15 && adjusts(a) === "");
  type(a, 12);
  ok("counted again, it differs by −3 from the number now", /−3/.test(row(a).querySelector(".sc-diff").textContent) && !/count this one again/.test(row(a).textContent));
  await reload(async () => d.getElementById("scAll").click());
  ok("…and is corrected", size(a) === 12 && adjusts(a) === "-3");
  // Stock changed after the window last read it: the server refuses, and the row then asks as well.
  type(a, 11);
  await act({ action: "writeOffBlanks", blankId: a, color: "Navy", size: "OSFA", qty: 2, note: "Lost", reason: "lost" });
  await reload(async () => d.getElementById("scAll").click());
  ok("changed since the window read it: refused by the server, and the row asks to be counted again", size(a) === 10 && /It's 10 now: count this one again/.test(row(a).textContent));
  // A settled row doesn't bring its old count back.
  type(a, 9);
  await reload(async () => d.getElementById("scAll").click());
  await act({ action: "receiveBlanks", blankId: a, lines: [{ color: "Navy", size: "OSFA", qty: 4, unitCost: 4 }] });
  type(b, 5);
  await reload(async () => d.getElementById("scAll").click());
  ok("a count already recorded is done with: stock received after it stays", size(a) === 13 && !/count this one again/.test(row(a).textContent) && row(a).querySelector(".sc-count").value === "13");
  // The window's own changes move the count along.
  type(a, 12);
  w.stockCountMoved_("blanks", a + "|Navy|OSFA", 3, w.eval("stockCountSteps_"));
  await act({ action: "receiveBlanks", blankId: a, lines: [{ color: "Navy", size: "OSFA", qty: 3, unitCost: 4 }] });
  type(b, 4);
  await reload(async () => row(b).querySelector('[data-sc-act="correct"]').click());
  ok("a change made from the window itself keeps the count that was typed", row(a).querySelector(".sc-count").value === "12" && /−4/.test(row(a).querySelector(".sc-diff").textContent));

  // Written off from the window: the count stands, and what it leaves short is said there.
  await setAside("S-0", b, 3);
  type(b, 2);
  row(b).querySelector('[data-sc-act="writeoff"]').click();
  await wait(() => d.getElementById("scwOk"));
  await reload(async () => d.getElementById("scwOk").click());
  await wait(() => size(b) === 2 && row(b).querySelector(".sc-count").value === "2" && /set aside for S-0/.test(d.getElementById("scErr").textContent));
  ok("written off from the window: settled, and it says the order that is now short", size(b) === 2 && !/count this one again/.test(row(b).textContent) && row(b).querySelector(".sc-count").value === "2" && /2 on hand, 3 set aside for S-0/.test(d.getElementById("scErr").textContent));
  await db.voidOrder(d1, "S-0", "x");
  d.getElementById("scClose").click();

  console.log("=== Finished stock, from the page ===");
  w.showStockModal("club", "p3", "Mug", "", null);
  await wait(() => d.querySelector("#fsBody .fsCorrect"));
  const typeFs = (v) => { const b = d.querySelector("#fsBody .fsCount"); b.value = v; b.dispatchEvent(new w.Event("input", { bubbles: true })); };
  typeFs("3");
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 9 });
  d.querySelector("#fsBody .fsCorrect").click();
  await wait(() => /changed while you were counting/.test(d.getElementById("fsErr").textContent));
  ok("a finished count typed before 5 more came in isn't recorded: it says so, and shows the 9 there are now", shelf() === 9 && d.querySelector("#fsBody .fsCount").value === "9");
  typeFs("8");
  d.querySelector("#fsBody .fsCorrect").click();
  await wait(() => shelf() === 8);
  ok("…counted again, it is", shelf() === 8);

  console.log("=== Below what is set aside ===");
  const evil = await blank(EVIL, 10);
  await setAside("S-1", evil, 4); await setAside("S-2", evil, 3);
  r = await act({ action: "writeOffBlanks", blankId: evil, color: "Navy", size: "OSFA", qty: 3, note: "Damaged", reason: "damaged" });
  ok("written down to just what is set aside: nothing to say", r.status === 200 && !r.body.short && !r.body.shortMessage);
  r = await act({ action: "writeOffBlanks", blankId: evil, color: "Navy", size: "OSFA", qty: 2, note: "Damaged", reason: "damaged" });
  ok("two more: the answer says 5 on hand, 7 set aside, and for which orders", r.status === 200 && /5 on hand, 7 set aside for S-1, S-2/.test(r.body.shortMessage) && r.body.short[0].short === 2 && !JSON.stringify(r.body.short).includes("Pat"));
  r = await act({ action: "countBlankStock", rows: [{ blankId: evil, color: "Navy", size: "OSFA", counted: 4, onHand: 5 }] });
  ok("a count below it says so too", /4 on hand, 7 set aside/.test(r.body.shortMessage));
  ok("…a count of another blank doesn't bring it up", !(await act({ action: "countBlankStock", rows: [{ blankId: b, color: "Navy", size: "OSFA", counted: 1, onHand: 2 }] })).body.shortMessage);
  ok("the orders keep what they had set aside: nothing is moved by itself", d1.q("SELECT COUNT(*) n FROM order_items WHERE orderId IN ('S-1', 'S-2') AND blankReceivedAt IS NOT NULL")[0].n === 2 && size(evil) === 4);
  r = (await act({ action: "getBlanksToOrder" })).body;
  const mine = (r.report || r).shortfalls;
  ok("Blanks to order lists the short blank, its numbers and the orders that hold it", mine.length === 1 && mine[0].onHand === 4 && mine[0].setAside === 7 && mine[0].short === 3 && mine[0].orders.map(o => o.orderId + ":" + o.qty).sort().join() === "S-1:4,S-2:3");
  const box = d.createElement("div"); box.innerHTML = w.blankShortfallsHtml_(mine);
  ok("the page shows them, names as text", /S-1/.test(box.textContent) && /S-2/.test(box.textContent) && box.textContent.includes(EVIL) && box.textContent.includes("Pat <b>Example</b>") && !box.querySelector("img, b b"));
  ok("…and shows nothing when none are short", w.blankShortfallsHtml_([]) === "" && w.blankShortfallsHtml_(undefined) === "");
  // The blank's own form: only when that save took stock.
  const form = (quantity, extra = {}) => act({ action: "updateBlank", id: evil, name: EVIL, productType: "cap", vendor: "Sample Supply", colors: [{ color: "Navy", images: [], sizes: quantity === null ? [] : [{ size: "OSFA", quantity, baseQuantity: 4, ...extra }] }], sizes: [] });
  r = await form(3);
  ok("stock lowered on the blank's form says so too", r.status === 200 && /3 on hand, 7 set aside/.test(r.body.shortMessage) && size(evil) === 3);
  r = await form(4);
  ok("…a save that doesn't touch stock doesn't bring it up", r.status === 200 && !r.body.shortMessage && size(evil) === 3);
  await act({ action: "receiveBlanks", blankId: evil, lines: [{ color: "Navy", size: "OSFA", qty: 1, unitCost: 4 }] });
  r = await form(null);
  ok("…and the size taken off the form with its stock: 0 on hand", r.status === 200 && /0 on hand, 7 set aside/.test(r.body.shortMessage));
  await act({ action: "receiveBlanks", blankId: evil, lines: [{ color: "Navy", size: "OSFA", qty: 4, unitCost: 4 }] });
  d1._raw.exec(`UPDATE blank_sizes SET quantity = 5 WHERE blankId = ${evil}`); d1._raw.exec(`UPDATE inventory_movements SET qtyDelta = qtyDelta + 1 WHERE id = (SELECT MAX(id) FROM inventory_movements WHERE blankId = ${evil})`);
  const toOrder = d.createElement("div"); d.body.appendChild(toOrder);
  await w.renderBlanksToOrder(toOrder); await wait(() => /still missing|Nothing/.test(toOrder.textContent));
  ok("Blanks to order with nothing on the list but pieces missing says so in the same words, not that stock covers every order", /5 on hand, 7 set aside|S-1/.test(toOrder.textContent) && /Nothing else to order\. What is still missing is in the box at the top\./.test(toOrder.textContent) && !/covers every open order|no open order is waiting/.test(toOrder.textContent));
  await db.voidOrder(d1, "S-2", "x");
  await w.renderBlanksToOrder(toOrder); await wait(() => /Nothing to order/.test(toOrder.textContent));
  ok("…and with none missing it says what it always did", /Nothing to order —/.test(toOrder.textContent) && !/still missing/.test(toOrder.textContent));
  r = (await act({ action: "getBlanksToOrder" })).body;
  ok("with one of the orders voided there is enough, and the list is empty", (r.report || r).shortfalls.length === 0 && !(await wrong()).length);

  console.log("=== The blank's form, with a size below zero ===");
  const low = await blank("Low cap", 2);
  await setAside("S-3", low, 5);
  await db.setFulfillmentStage(d1, "S-3", "manufactured");
  const open = async () => (await act({ action: "getBlanks" })).body.blanks.find(x => x.id === low).colors;
  const save = async (change = (x) => x, name = "Low cap") => {   // as the form sends it: what each box showed, and what is in it now
    const colors = (await open()).map(c => ({ color: c.color, images: [], sizes: c.sizes.map(z => change({ size: z.size, purchasePrice: z.purchasePrice, basePurchasePrice: z.purchasePrice, quantity: z.quantity, baseQuantity: z.quantity })) }));
    return act({ action: "updateBlank", id: low, name, productType: "cap", vendor: "Sample Supply", colors, sizes: [] });
  };
  ok("5 made from 2: −3", size(low) === -3);
  r = await save(undefined, "Low cap, renamed");
  ok("renamed and saved, its stock stays at −3", r.status === 200 && size(low) === -3 && adjusts(low) === "" && d1.q("SELECT name FROM blanks WHERE id = ?", low)[0].name === "Low cap, renamed");
  r = await save(({ quantity, baseQuantity, ...z }) => z);
  ok("…also when the form sends no quantity at all", r.status === 200 && size(low) === -3);
  await db.receiveBlanks(d1, { blankId: low, lines: [{ color: "Navy", size: "OSFA", qty: 10, unitCost: 4 }] });
  ok("the 10 that come in leave 7", size(low) === 7);
  r = await save((z) => ({ ...z, quantity: 9, baseQuantity: -3 }), "Half saved");
  ok("a number typed when the form showed −3 is refused, with the 7 there are now, and nothing else on the form is saved", r.status !== 200 && /it's 7 now/.test(r.body.message) && size(low) === 7 && d1.q("SELECT name FROM blanks WHERE id = ?", low)[0].name === "Low cap");
  r = await save((z) => ({ ...z, quantity: 9 }));
  ok("typed against the 7, it's a count of 9, on the books as a correction", r.status === 200 && size(low) === 9 && adjusts(low) === "2" && !(await wrong()).length);
  ended = true; process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
