// A count typed again while the one before it is still being saved: the last number typed is the one that stays, and it is
// never shown as saved until it is. Count stock (blanks, transfers), Finished stock and a supply's Count, on the real page,
// API and database (testlib/stock-page.js) with a save that answers late, arrives late, fails, or is recorded but never
// answered. Every name is invented.
process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship; DELETE FROM product_blank_links; DELETE FROM blanks");
  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });
  const blank = async (name, sizes, each = 10) => {
    const id = (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", colors: [{ color: "Navy", images: [], sizes: sizes.map(size => ({ size, purchasePrice: 0, quantity: 0 })) }] })).id;
    await db.receiveBlanks(d1, { blankId: id, lines: sizes.map(size => ({ color: "Navy", size, qty: each, unitCost: 4 })), receivedAt: "2026-11-02T12:00:00.000Z" });
    return id;
  };
  const cap = await blank("Alpha cap", ["S", "M", "L"]);
  const qty = (size, id = cap) => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ? AND size = ?", id, size)[0].q;
  const moves = (size, id = cap) => d1.q("SELECT qtyDelta q FROM inventory_movements WHERE blankId = ? AND size = ? AND kind <> 'purchase' ORDER BY id", id, size).map(r => r.q).join();

  const { w, d, wait, settled, sent, answer } = await require("./testlib/stock-page")(S);
  const { wrong } = require("./testlib/stock-books")(S);
  const $ = (id) => d.getElementById(id);
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  let asked = ""; answer((t) => { asked = t; return true; });

  // The next request for `action` is held. how: "late" (recorded at once, the answer held), "slow" (the request itself held),
  // "lost" (recorded, then no answer), "lost-late" (the request itself held, then no answer), "cut" (recorded, and the answer
  // breaks off halfway), "down" (never gets there). go() lets it finish.
  const real = w.fetch;
  const offline = () => { throw new TypeError("Failed to fetch"); };
  const hold = (action, how) => {
    const h = { there: false };
    const gate = new Promise(r => h.go = r);
    w.fetch = async (url, init) => {
      if (!init || JSON.parse(init.body).action !== action) return real(url, init);
      w.fetch = real;
      const early = how === "late" || how === "lost" || how === "cut" ? await real(url, init) : null;
      h.there = true;
      await gate;
      if (how === "cut") return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } };
      if (how === "lost-late") await real(url, init);
      return how !== "late" && how !== "slow" ? offline() : early || real(url, init);
    };
    return h;
  };
  const lists = () => sent.filter(x => /^get(Blank|Transfer)StockCount$/.test(x.action)).length;
  const row = (k) => [...d.querySelectorAll("#scTable tr[data-sc]")].find(t => t.dataset.sc === (/^\d+$/.test(k) ? String(k) : `${cap}|Navy|${k}`));
  const box = (k) => row(k).querySelector(".sc-count"), text = (k) => row(k).textContent.replace(/\s+/g, " ");
  const diff = (k) => row(k).querySelector(".sc-diff").textContent;
  const type = (k, v) => { box(k).value = String(v); fire(box(k), "input"); };
  const press = (k, what = "correct") => row(k).querySelector(`[data-sc-act="${what}"]`).click();
  const open = async (kind = "blanks") => { w.showStockCount_(kind, () => {}); await wait(() => d.querySelector("#scTable tr[data-sc]")); await settled(); };
  const idle = async (n) => { await wait(() => lists() > n); await settled(); };
  // Correct count on one row, `during` while it is being saved, then the rest of the save.
  const save = async (k, how, during, action = "countBlankStock") => {
    const h = hold(action, how), n = lists();
    press(k); await wait(() => h.there);
    await during();
    h.go(); await idle(n);
  };
  const correct = async (k) => { const n = lists(); press(k); await idle(n); };
  const shut = async () => { $("scClose").click(); await wait(() => !d.querySelector(".admin-modal")); };

  console.log("=== Count stock: a number typed again while the first is saved ===");
  await open();
  for (const [size, how, name] of [["S", "late", "recorded, the answer slow"], ["M", "slow", "the request slow"]]) {
    type(size, 4);
    await save(size, how, async () => {
      type(size, 9);
      ok(`${name}: while it is saved, the row says 9 isn't`, /Saving 4/.test(text(size)) && /9 .*isn't saved yet/.test(text(size)));
    });
    ok(`${name}: 4 is on record, and the 9 typed after it is still in its box as a difference of +5`, qty(size) === 4 && box(size).value === "9" && /\+5/.test(diff(size)) && row(size).children[1].textContent === "4");
    ok("…the row says 4 was saved and 9 isn't, and offers Correct count", /4 was saved\. The 9 typed after that isn't saved yet/.test(text(size)) && !!row(size).querySelector('[data-sc-act="correct"]'));
    await correct(size);
    ok("…which records 9: both corrections are in the history, neither twice", /from 4 to 9/.test(asked) && qty(size) === 9 && moves(size) === "-6,5" && !/isn't saved/.test(text(size)) && diff(size) === "0");
  }
  type("L", 4);
  await save("L", "late", async () => { type("L", 10); });
  ok("typed back to the number there was before: that is a difference now, not \"nothing to do\"", qty("L") === 4 && box("L").value === "10" && /\+6/.test(diff("L")));
  await save("L", "late", async () => { type("L", 7); type("L", 10); });
  ok("changed and changed back to the number being saved: it is done with", qty("L") === 10 && diff("L") === "0" && !/isn't saved/.test(text("L")) && moves("L") === "-6,6");

  console.log("=== The save fails, or its answer never comes ===");
  type("S", 3);
  await save("S", "down", async () => { type("S", 8); });
  ok("never got there: nothing is recorded, 8 is still in its box against 9, and it says why", qty("S") === 9 && box("S").value === "8" && /−1/.test(diff("S")) && /Failed to fetch/.test($("scErr").textContent));
  await correct("S");
  ok("…and can be saved", qty("S") === 8);
  type("S", 3);
  await save("S", "lost", async () => { type("S", 6); });
  ok("recorded but never answered: the page finds the 3, and the 6 typed since has to be typed again, because nobody knows whether the 3 is that count", qty("S") === 3 && /You typed 6 when there were 8 in the system\. It's 3 now: count this one again/.test(text("S")) &&
    !/was saved/.test(text("S")) && !row("S").querySelector('[data-sc-act="correct"]') && /the system now has the number you counted/.test($("scErr").textContent));
  type("S", 6);
  ok("…typed again, it is a difference of +3", /\+3/.test(diff("S")));
  await correct("S");
  ok("…saved once, not twice", qty("S") === 6 && moves("S") === "-6,5,-1,-5,3");
  type("S", 2);
  await save("S", "lost", async () => {});
  ok("the same with nothing typed since: it isn't asked for again", qty("S") === 2 && diff("S") === "0" && !/count this one again/.test(text("S")) && /the system now has the number you counted/.test($("scErr").textContent));
  type("S", 1);
  await save("S", "cut", async () => { type("S", 2); });
  ok("an answer cut off halfway is a lost one too", qty("S") === 1 && /You typed 2 when there were 2 in the system\. It's 1 now: count this one again/.test(text("S")) && /the system now has the number you counted/.test($("scErr").textContent));
  type("S", 2); await correct("S");
  // It never got there, and somebody else's change made it the very same number.
  type("S", 4);
  await save("S", "down", async () => { type("S", 1); await act({ action: "receiveBlanks", blankId: cap, lines: [{ color: "Navy", size: "S", qty: 2, unitCost: 4 }] }); });
  ok("a count that never arrived, and the same number there for another reason: the one typed since isn't offered against it", qty("S") === 4 && /You typed 1 when there were 2 in the system\. It's 4 now: count this one again/.test(text("S")) && !/was saved/.test(text("S")) && !row("S").querySelector('[data-sc-act="correct"]'));
  type("S", 2); await correct("S");
  // Offline: the list can't be read again either.
  type("S", 5);
  const h1 = hold("countBlankStock", "down"); press("S"); await wait(() => h1.there);
  type("S", 7); w.fetch = async () => offline(); h1.go();
  await wait(() => /Failed to fetch/.test($("scErr").textContent));
  ok("offline: the list and the 7 stay on the screen", !!row("S") && box("S").value === "7" && /\+5/.test(diff("S")) && qty("S") === 2);
  w.fetch = real;
  await correct("S");
  ok("…back online, it is saved", qty("S") === 7);

  console.log("=== Stock that changes between the two ===");
  await act({ action: "countBlankStock", rows: [{ blankId: cap, color: "Navy", size: "M", counted: 9, onHand: 9 }] });
  type("M", 4);
  await save("M", "late", async () => { type("M", 6); await act({ action: "receiveBlanks", blankId: cap, lines: [{ color: "Navy", size: "M", qty: 20, unitCost: 4 }] }); });
  ok("20 came in after the first was recorded: the second isn't applied to them, and its number is said", qty("M") === 24 && /You typed 6 when there were 4 in the system\. It's 24 now: count this one again/.test(text("M")));
  type("M", 23);
  await save("M", "slow", async () => { type("M", 22); await act({ action: "writeOffBlanks", blankId: cap, color: "Navy", size: "M", qty: 4, note: "Lost", reason: "lost" }); });
  ok("4 were lost before the first arrived: it is refused, and the second asks to be counted again", qty("M") === 20 && /You typed 22 when there were 24 in the system\. It's 20 now/.test(text("M")));
  type("M", 20);

  console.log("=== Typing through the redraw, and the other ways to leave a row ===");
  type("L", 8);
  await save("L", "late", async () => { box("L").focus(); type("L", ""); });
  ok("the box is empty to type again when the list comes back: it stays empty, and keeps the keyboard", qty("L") === 8 && box("L").value === "" && d.activeElement === box("L"));
  const mine = box("L");
  type("L", 1);
  await act({ action: "countBlankStock", rows: [{ blankId: cap, color: "Navy", size: "S", counted: 7, onHand: 7 }] });
  const n0 = lists(); w.showBlankHistoryModal({ id: cap, name: "Alpha cap" }, () => {}); await wait(() => d.querySelectorAll(".admin-modal").length > 1);
  mine.focus();
  [...d.querySelectorAll(".admin-modal")].pop().querySelector("[data-modal-close]").click();
  mine.focus();
  await idle(n0);
  ok("half a number typed: the very box stays on the page, so the next key lands after it", box("L") === mine && mine.value === "1" && d.activeElement === mine);
  type("L", 12);
  await save("L", "late", async () => { box("L").focus(); type("L", 15); box("S").focus(); box("L").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  ok("left with Tab, a click elsewhere or Enter: still typed, still not saved", qty("L") === 12 && box("L").value === "15" && /\+3/.test(diff("L")));
  await save("L", "late", async () => {
    type("L", 0);
    for (const on of [true, false, true]) { $("scInStock").checked = on; fire($("scInStock"), "change"); }
    $("scDiffOnly").checked = true; fire($("scDiffOnly"), "change");
    $("scSearch").value = "zzz"; fire($("scSearch"), "input"); $("scSearch").value = ""; fire($("scSearch"), "input");
    ok("In stock only, Only rows with a difference and a search while it is saved: 0 is still in its box", box("L").value === "0" && /0 .*isn't saved yet/.test(text("L")));
  });
  ok("…and after it", qty("L") === 15 && box("L").value === "0" && /−15/.test(diff("L")));
  $("scInStock").checked = $("scDiffOnly").checked = false; fire($("scInStock"), "change");
  await save("L", "late", async () => { type("L", "2.5"); });
  ok("a slip typed during the save isn't taken for a refusal: 0 is recorded, the 2.5 and its message stay", qty("L") === 0 && box("L").value === "2.5" && /whole number/.test(text("L")));
  type("L", 3);

  console.log("=== One save at a time ===");
  type("S", 1);
  let before = 0;
  await save("L", "late", async () => {
    before = sent.length;
    asked = "";
    press("S"); $("scAll").click(); press("S", "writeoff");
    await settled(1);
    ok("another correction isn't started while one is saved, and it says so", asked === "" && sent.length === before && /Still saving/.test($("scErr").textContent) && d.querySelectorAll(".admin-modal").length === 1);
    for (const shutIt of [() => $("scClose").click(), () => d.querySelector(".admin-modal [data-modal-close]").click(), () => d.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }))]) {
      if ($("scTable")) shutIt();
      await settled(1);
    }
    ok("the window doesn't close on it, and says why", !!$("scTable") && asked === "" && /Still saving/.test($("scErr").textContent));
  });
  ok("…then both are as they were typed", qty("L") === 3 && qty("S") === 7 && box("S").value === "1" && /−6/.test(diff("S")) && $("scErr").textContent === "");
  answer((t) => { asked = t; return false; });
  $("scClose").click();
  await wait(() => /Discard changes/.test(asked));
  ok("closing afterwards asks about the number not saved yet", /Discard changes/.test(asked) && !!$("scTable"));
  answer((t) => { asked = t; return true; });
  const w1 = hold("writeOffBlanks", "late");
  press("S", "writeoff"); await wait(() => $("scwOk")); $("scwOk").click(); await wait(() => w1.there);
  type("S", 5);
  let nw = lists(); w1.go(); await idle(nw);
  ok("typed again during a write-off: 6 are written off, and 5 is a difference of +4", qty("S") === 1 && box("S").value === "5" && /\+4/.test(diff("S")) && /6 were written off\. The 5 typed after that isn't saved yet/.test(text("S")));
  type("S", 0);
  const w2 = hold("writeOffBlanks", "lost");
  press("S", "writeoff"); await wait(() => $("scwOk")); $("scwOk").click(); await wait(() => w2.there);
  nw = lists(); w2.go(); await idle(nw);
  ok("a write-off recorded but never answered: the page finds it, so it can't be written off twice", qty("S") === 0 && diff("S") === "0" && !row("S").querySelector('[data-sc-act="writeoff"]'));
  // It never got there, and somebody else took as many.
  type("M", 24); await correct("M"); type("M", 20);
  const w4 = hold("writeOffBlanks", "down");
  press("M", "writeoff"); await wait(() => $("scwOk")); $("scwOk").click(); await wait(() => w4.there);
  type("M", 22);
  await act({ action: "writeOffBlanks", blankId: cap, color: "Navy", size: "M", qty: 4, note: "Lost", reason: "lost" });
  nw = lists(); w4.go(); await idle(nw);
  ok("a write-off that never arrived, and as many gone for another reason: the count typed since isn't offered against what is left", qty("M") === 20 && /You typed 22 when there were 24 in the system\. It's 20 now: count this one again/.test(text("M")) && !/were written off\./.test(text("M")) && !row("M").querySelector('[data-sc-act="correct"]'));
  // A write-off goes through whatever the stock was: one that somebody else changed just before isn't settled by it.
  type("M", 24); await correct("M"); type("M", 20);
  const w0 = hold("writeOffBlanks", "slow");
  press("M", "writeoff"); await wait(() => $("scwOk")); $("scwOk").click(); await wait(() => w0.there);
  await act({ action: "receiveBlanks", blankId: cap, lines: [{ color: "Navy", size: "M", qty: 2, unitCost: 4 }] });
  nw = lists(); w0.go(); await idle(nw);
  ok("2 came in just before a write-off of 4: the count of 20 isn't taken as settled", qty("M") === 22 && /You typed 20 when there were 20 in the system\. It's 22 now: count this one again/.test(text("M")));
  // Refused, not unanswered: nothing is guessed from a stock number that happens to match.
  type("M", 12); await correct("M"); type("M", 8);
  const w3 = hold("writeOffBlanks", "slow");
  press("M", "writeoff"); await wait(() => $("scwOk")); $("scwOk").click(); await wait(() => w3.there);
  await act({ action: "writeOffBlanks", blankId: cap, color: "Navy", size: "M", qty: 9, note: "Lost", reason: "lost" });
  nw = lists(); w3.go(); await idle(nw);
  ok("a write-off refused because others took the stock: it says it was refused, not that it was written off", qty("M") === 3 && /on hand/.test($("scErr").textContent) && !/didn't come back|written off/.test($("scErr").textContent) && /count this one again/.test(text("M")));
  type("M", 5);
  const closed = { status: 400, ok: false, json: async () => ({ status: "error", message: "That month is closed." }) };
  await save("M", "late", async () => {}); await act({ action: "countBlankStock", rows: [{ blankId: cap, color: "Navy", size: "M", counted: 7, onHand: 5 }] });
  type("M", 4);
  w.fetch = async (url, init) => { if (init && /countBlankStock/.test(init.body)) { w.fetch = real; await act({ action: "writeOffBlanks", blankId: cap, color: "Navy", size: "M", qty: 3, note: "Lost", reason: "lost" }); return closed; } return real(url, init); };
  await correct("M");
  ok("a correction refused for a closed month, while the stock came to the same number: said as it is", $("scErr").textContent === "That month is closed." );
  type("L", 6);
  await save("L", "late", async () => { type("L", 9); });
  type("L", 6);
  ok("typed back to the number that was saved: settled, and it no longer says anything isn't saved", diff("L") === "0" && !/isn't saved/.test(text("L")));
  // The save is done and the list never comes back: the window can still be closed.
  type("L", 8);
  const hung = hold("getBlankStockCount", "slow");
  press("L"); await wait(() => hung.there);
  ok("recorded, and the list doesn't answer", qty("L") === 8 && !!$("scTable"));
  await shut();
  ok("…the window closes all the same", !$("scTable"));
  hung.go();
  await settled();
  // A size deleted while its count is saved.
  const extra = await blank("Gamma cap", ["S", "M"]);
  await open();
  const gk = (size) => [...d.querySelectorAll("#scTable tr[data-sc]")].find(t => t.dataset.sc === `${extra}|Navy|${size}`);
  const gt = (v) => { const b = gk("S").querySelector(".sc-count"); b.value = v; fire(b, "input"); };
  gt("4"); const hg = hold("countBlankStock", "late"), ngg = lists();
  gk("S").querySelector('[data-sc-act="correct"]').click(); await wait(() => hg.there);
  gt("9"); d1._raw.exec(`DELETE FROM blank_sizes WHERE blankId = ${extra} AND size = 'S'`);
  await act({ action: "countBlankStock", rows: [{ blankId: extra, color: "Navy", size: "M", counted: 9, onHand: 10 }] });
  hg.go(); await idle(ngg);
  ok("a size deleted meanwhile: what was typed for it is said", !gk("S") && /The 9 typed for Gamma cap · Navy · S isn't saved: it isn't on file any more/.test($("scErr").textContent));
  d1._raw.exec(`DELETE FROM inventory_movements WHERE blankId = ${extra} AND size = 'S'`);
  await shut();
  ok("what is on hand is what the history adds up to", (await wrong()).length === 0);

  console.log("=== A count of more than 100 rows ===");
  const big = await blank("Beta cap", Array.from({ length: 130 }, (_, i) => "Z" + String(i).padStart(3, "0")));
  await act({ action: "countBlankStock", rows: [{ blankId: big, color: "Navy", size: "Z000", counted: 10, onHand: 10 }] });
  const zq = (i) => qty("Z" + String(i).padStart(3, "0"), big), zk = (i) => [...d.querySelectorAll("#scTable tr[data-sc]")].find(t => t.dataset.sc === `${big}|Navy|Z${String(i).padStart(3, "0")}`);
  const zt = (i, v) => { const b = zk(i).querySelector(".sc-count"); b.value = String(v); fire(b, "input"); };
  await open();
  const rowsAgree = () => [...d.querySelectorAll("#scTable tr[data-sc]")].every(tr => { const b = tr.querySelector(".sc-count").value, df = tr.querySelector(".sc-diff").textContent.replace("−", "-"); return b === "" || Number(b) - parseInt(tr.children[1].textContent, 10) === Number(df); });
  for (let i = 0; i < 130; i++) zt(i, 9);
  const g = hold("countBlankStock", "late"), ng = lists();
  $("scAll").click(); await wait(() => g.there);
  zt(5, 6); zt(120, 7); zt(121, "");
  const g2 = hold("countBlankStock", "late"); g.go(); await wait(() => g2.there);
  ok("the first 100 recorded, the rest on the way: each row shows its new number, box and difference together", zk(0).children[1].textContent === "9" && zk(0).querySelector(".sc-diff").textContent === "0" && /−3/.test(zk(5).querySelector(".sc-diff").textContent) && rowsAgree());
  zt(6, 2);
  ok("…and a number typed in one of them now is against the one it shows", /−7/.test(zk(6).querySelector(".sc-diff").textContent) && rowsAgree());
  zt(6, 9);
  g2.go(); await idle(ng);
  ok("…what is shown, the box and the stock it is checked against agree in every row", rowsAgree());
  ok("a row in the group being saved: the number that was confirmed is recorded, and the new one is kept", zq(5) === 9 && zk(5).querySelector(".sc-count").value === "6");
  ok("rows changed before their group is sent are left out: nothing is recorded that wasn't confirmed", zq(120) === 10 && zq(121) === 10 && zk(120).querySelector(".sc-count").value === "7" && zq(119) === 9 && zq(129) === 9);
  ok("…and it says how many", /2 rows were changed before they were sent/.test($("scErr").textContent));
  const ng2 = lists(); $("scAll").click(); await idle(ng2);
  ok("…Correct all again settles them", zq(5) === 6 && zq(120) === 7 && zq(121) === 10);
  // The first 100 are recorded and the answer is lost, and more of one of them comes in before the list is read.
  for (let i = 0; i < 130; i++) zt(i, 8);
  const gl = hold("countBlankStock", "lost"), nl = lists();
  $("scAll").click(); await wait(() => gl.there);
  await act({ action: "receiveBlanks", blankId: big, lines: [{ color: "Navy", size: "Z003", qty: 5, unitCost: 4 }] });
  gl.go(); await idle(nl);
  ok("a group whose answer is lost: a row with another number by now isn't said to be corrected, nor not to be", zq(3) === 13 && zq(4) === 8 && zq(110) === 9 &&
    /stopped after 99 of 130 rows/.test($("scErr").textContent) && /1 row may have been corrected or not: the answer didn't come back\. The other 30 were not\./.test($("scErr").textContent) && /count this one again/.test(zk(3).textContent));
  const nl2 = lists(); $("scAll").click(); await idle(nl2);
  ok("…Correct all again does the rest, and leaves that one to be counted", zq(3) === 13 && zq(110) === 8 && zq(129) === 8 && /count this one again/.test(zk(3).textContent));
  await shut();

  console.log("=== Count stock: an entry voided in History ===");
  const hat = await blank("Delta cap", ["S"], 10), hk = `${hat}|Navy|S`;
  const hr = () => [...d.querySelectorAll("#scTable tr[data-sc]")].find(t => t.dataset.sc === hk), hb = () => hr().querySelector(".sc-count"), ht = (v) => { hb().value = String(v); fire(hb(), "input"); };
  const hsee = () => [hr().querySelector(".sc-sys") ? hr().querySelector(".sc-sys").textContent : hr().children[1].textContent, hr().querySelector(".sc-diff").textContent].join();
  const top = () => [...d.querySelectorAll(".admin-modal")].pop();
  const plus2 = async () => { await act({ action: "countBlankStock", rows: [{ blankId: hat, color: "Navy", size: "S", counted: qty("S", hat) + 2, onHand: qty("S", hat) }] }); return d1.q("SELECT id FROM inventory_movements WHERE blankId = ? AND kind = 'adjust' ORDER BY id DESC", hat)[0].id; };
  const history = async (id) => { hr().querySelector('[data-sc-act="history"]').click(); await wait(() => d.querySelector(`[data-mid="${id}"]`)); await settled(); };
  const away = async () => { top().querySelector("[data-modal-close]").click(); await settled(); };
  let e1 = await plus2();
  await open(); ht(7); await history(e1);
  w.fetch = async (url, init) => init && /"getBlankStockCount"/.test(init.body) ? offline() : real(url, init);
  d.querySelector(`[data-mid="${e1}"]`).click(); await settled(); await away();
  ok("voided in History, and the list can't be read again: the row shows the 10 there are, and the 7 is a difference of −3 from it", qty("S", hat) === 10 && hsee() === "10,−3" && hb().value === "7" && !/count this one again/.test(hr().textContent));
  w.fetch = real;
  await shut(); e1 = await plus2();
  await open(); await history(e1);
  const late = hold("voidInventoryMovement", "late");
  d.querySelector(`[data-mid="${e1}"]`).click(); await wait(() => late.there); await settled(1);
  top().querySelector("[data-modal-close]").click(); await settled(1);
  ht(7);
  ok("the void recorded, its answer on the way, and the list read with it: 7 is typed against the 10", hsee() === "10,−3");
  late.go(); await settled();
  ok("…the answer comes, and the 7 still stands against the 10", hsee() === "10,−3" && hb().value === "7" && !/count this one again/.test(hr().textContent));
  await act({ action: "writeOffBlanks", blankId: hat, color: "Navy", size: "S", qty: 2, note: "Lost", reason: "lost" });
  await history(e1); await away(); while (d.querySelectorAll(".admin-modal").length > 1) await away();
  ok("…somebody takes 2: the 7 has to be typed again, and there is no button for it", qty("S", hat) === 8 && /You typed 7 when there were 10 in the system\. It's 8 now: count this one again/.test(hr().textContent) && !hr().querySelector('[data-sc-act="correct"]'));
  await act({ action: "receiveBlanks", blankId: hat, lines: [{ color: "Navy", size: "S", qty: 2, unitCost: 4 }] });
  await history(e1); await away(); while (d.querySelectorAll(".admin-modal").length > 1) await away();
  ok("…also when it is 10 again", /The stock changed after you typed 7\. It's 10 now: count this one again/.test(hr().textContent) && !hr().querySelector('[data-sc-act="correct"]'));
  await shut();

  console.log("=== Count stock: transfers ===");
  const crest = String(await db.createTransfer(d1, { name: "Crest" }));
  await db.receiveTransferSheet(d1, { rows: [{ transferId: Number(crest), count: 10, pctOfSheet: 100 }], totalCents: 1000, receivedAt: "2026-11-02" });
  const tq = () => d1.q("SELECT quantity q FROM transfers WHERE id = ?", Number(crest))[0].q;
  await open("transfers");
  type(crest, 4);
  await save(crest, "late", async () => { type(crest, 9); }, "countTransferStock");
  ok("the same for a transfer: 4 on record, 9 kept as a difference", tq() === 4 && box(crest).value === "9" && /\+5/.test(diff(crest)));
  await save(crest, "lost", async () => { type(crest, 8); }, "countTransferStock");
  ok("…and when the answer is lost: to be typed again", tq() === 9 && /You typed 8 when there were 4 in the system\. It's 9 now: count this one again/.test(text(crest)));
  type(crest, 8);
  await correct(crest);
  ok("…saved once each", tq() === 8 && d1.q("SELECT qtyDelta q FROM transfer_movements WHERE kind = 'adjust' AND transferId = ? ORDER BY id", Number(crest)).map(r => r.q).join() === "-6,5,-1");
  await shut();
  // The number shown, a box nobody typed in and the stock there is, whatever comes in first: the void's answer or a list.
  const voided = async (how, meanwhile) => {
    const id = await plus2(), was = qty("S", hat) - 2;
    await open(); await history(id);
    const h = hold("voidInventoryMovement", how);
    d.querySelector(`[data-mid="${id}"]`).click(); await wait(() => h.there); await settled(1);
    await meanwhile(h); await settled();
    while (d.querySelectorAll(".admin-modal").length > 1) await away();
    const right = qty("S", hat) === was && hr().children[1].textContent === String(was) && hb().value === String(was) && hr().querySelector(".sc-diff").textContent === "0";
    await shut();
    return right;
  };
  const shutHistory = async () => { top().querySelector("[data-modal-close]").click(); await settled(1); };
  let seen = "";
  ok("a void moves the box nobody typed in with its row, before the list is read again", await voided("late", async (h) => {
    const list = hold("getBlankStockCount", "slow"); h.go(); await wait(() => list.there); await settled(1);
    seen = [hr().children[1].textContent, hb().value].join();
    list.go();
  }) && seen === `${qty("S", hat)},${qty("S", hat)}`);
  ok("History closed before the void is even recorded: its answer makes the window read the list again", await voided("slow", async (h) => { await shutHistory(); h.go(); }));
  ok("…also when the answer is lost", await voided("lost-late", async (h) => { await shutHistory(); h.go(); }));
  // The void is recorded while the list after another row's save is on its way, read from before it.
  ok("a void answered while another row is saved: the list is read again once that is done", await voided("slow", async (h) => {
    await shutHistory();
    type("S", qty("S") + 1);
    const before = await (await real("/api/orders", { method: "POST", body: JSON.stringify({ action: "getBlankStockCount", key: "x" }) })).json();
    let there = false, go2; const gate = new Promise(r => go2 = r);
    w.fetch = async (url, init) => { if (!init || JSON.parse(init.body).action !== "getBlankStockCount") return real(url, init); w.fetch = real; there = true; await gate; return { ok: true, status: 200, json: async () => before }; };
    press("S"); await wait(() => there); h.go(); await settled(1); go2();
  }));
  // Every change the window leads to, from its own button: the count typed before it stands, against the new number.
  const own = async (name, kind, get, now, run) => {
    const before = now();
    await open(kind);
    get().querySelector(".sc-count").value = "5"; fire(get().querySelector(".sc-count"), "input");
    await run(); await settled();
    while (d.querySelectorAll(".admin-modal").length > 1) await away();
    const sys = now();
    ok(`${name}: the 5 typed before it stands`, sys !== before && sys > 5 && get().children[1].textContent === String(sys) && get().querySelector(".sc-diff").textContent === `−${sys - 5}` && !/count this one again/.test(get().textContent));
    await shut();
  };
  const go1 = async (row, act1, sel) => { row().querySelector(`[data-sc-act="${act1}"]`).click(); await wait(() => d.querySelector(sel)); await settled(); d.querySelector(sel).click(); };
  const undo = `[data-admin-action="restoreBlankMovement_"][data-mid="${e1}"]`;
  await own("a void undone", "blanks", hr, () => qty("S", hat), () => go1(hr, "history", undo));
  // Past orders, with made-up lines: the answers are this test's, the stock they take is real.
  const answers = (to) => { w.fetch = async (url, init) => { const q = init && JSON.parse(init.body), f = q && to[q.action]; return f ? { ok: true, status: 200, json: async () => f(q) } : real(url, init); }; };
  const lineOf = { itemId: 901, orgId: "club", orgName: "Club", orderId: "S-9", customerName: "Sam Sample", name: "Cap", size: "", qty: 2, useDate: "2026-11-03", source: "order" };
  answers({ previewBlankCatchUp: async () => ({ status: "ok", shortLines: 0, lines: [{ ...lineOf, blankId: hat, blankColor: "Navy", blankSize: "S", blankName: "Delta cap", unitCost: 4, cost: 8 }] }),
    applyBlankCatchUp: async () => { await db.writeOffBlanks(d1, { blankId: hat, color: "Navy", size: "S", qty: 2, note: "x", reason: "lost" }); return { status: "ok", applied: 1, totalUnits: 2, total: 8 }; } });
  await own("blanks used for past orders", "blanks", hr, () => qty("S", hat), () => go1(hr, "past", "#cuApply"));
  answers({ previewTransferCatchUp: async () => ({ status: "ok", lines: [{ ...lineOf, uses: [{ transferId: Number(crest), name: "Crest", qty: 2, unitCost: 1 }] }] }),
    applyTransferCatchUp: async () => { await db.writeOffTransfers(d1, { transferId: Number(crest), qty: 2, note: "x" }); return { status: "ok", applied: 1, totalUnits: 2, total: 2, unitsBy: { [crest]: 2 } }; } });
  await own("transfers used for past orders", "transfers", () => row(crest), tq, () => go1(() => row(crest), "past", "#tcuApply"));
  w.fetch = real;
  const page = d.createElement("div"); d.body.appendChild(page); await w.renderTransfers(page); await settled();
  await db.receiveTransferSheet(d1, { rows: [{ transferId: Number(crest), count: 4, pctOfSheet: 100 }], totalCents: 400, receivedAt: "2026-11-02" });
  const sheet = d1.q("SELECT id FROM transfer_movements WHERE kind = 'writeoff' AND transferId = ? ORDER BY id DESC", Number(crest))[0].id;
  answer((t) => { asked = t; return /Void this/.test(t) ? "Entered twice" : true; });
  await own("a transfer's entry voided", "transfers", () => row(crest), tq, () => go1(() => row(crest), "history", `[data-admin-action="transferVoid_"][data-mid="${sheet}"]`));
  await own("…and the void undone", "transfers", () => row(crest), tq, () => go1(() => row(crest), "history", `[data-admin-action="transferRestore_"][data-mid="${sheet}"]`));
  answer((t) => { asked = t; return true; });
  page.remove();

  console.log("=== Finished stock ===");
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 10 });
  const shelf = () => d1.q("SELECT quantity q FROM ready_to_ship WHERE productId = 'p3'")[0].q;
  w.showStockModal("club", "p3", "Mug", "", null);
  await wait(() => d.querySelector("#fsBody .fsCorrect"));
  const fs1 = () => d.querySelector("#fsBody .fsCount"), fsRow = () => d.querySelector("#fsBody tbody tr").textContent;
  const fsReads = () => sent.filter(x => x.action === "getReadyToShip").length;
  const fsType = (sel, v) => { const b = d.querySelector("#fsBody " + sel); b.value = String(v); fire(b, "input"); };
  const fsSave = async (how, during) => { const h = hold("setReadyToShipQty", how), n = fsReads(); d.querySelector("#fsBody .fsCorrect").click(); await wait(() => h.there); await during(); h.go(); await wait(() => fsReads() > n); await settled(); };
  fsType(".fsCount", 4);
  await fsSave("late", async () => {
    fsType(".fsCount", 9);
    $("fsClose").click();
    await settled(1);
    ok("finished stock: the window doesn't close on a save", !!$("fsBody") && /Still saving/.test($("fsErr").textContent));
  });
  ok("finished stock: 4 on record, and the 9 typed during the save is kept and said not to be saved", shelf() === 4 && fs1().value === "9" && /isn't saved yet/.test(fsRow()));
  await fsSave("late", async () => {});
  ok("…then saved", shelf() === 9 && fs1().value === "9" && !/isn't saved yet/.test(fsRow()));
  fsType(".fsCount", 5); fsType(".fsMakeQty", 3);
  await fsSave("lost", async () => { fsType(".fsCount", 6); });
  ok("…an answer that never comes: nothing typed is lost, the one to make neither", shelf() === 5 && d.querySelector("#fsBody .fsMakeQty").value === "3" && /You typed 6 when there were 9\. It's 5 now: count this one again/.test(fsRow()) && /didn't come back \(Failed to fetch\), but the system now has/.test($("fsErr").textContent));
  fsType(".fsCount", 6);
  ok("…typed again, it is against what is on record now", fs1().value === "6" && /The 6 typed here isn't saved yet/.test(fsRow()));
  await fsSave("late", async () => { fsType(".fsCount", 5); });
  ok("…typed back to the number shown before the save: kept, and said", shelf() === 6 && fs1().value === "5" && /The 5 typed here isn't saved yet/.test(fsRow()));
  asked = ""; answer((t) => { asked = t; return false; });
  $("fsClose").click(); await wait(() => asked);
  ok("…and closing asks about it", /Discard changes/.test(asked) && !!$("fsBody"));
  answer((t) => { asked = t; return true; });
  $("fsClose").click(); await wait(() => !d.querySelector(".admin-modal"));

  // The number shown, a box nobody typed in and the stock a count is checked against are one number, also when the list can't
  // be read after a save. And a count typed when there was another number isn't taken from the button alone.
  const corrections = () => sent.filter(x => x.action === "setReadyToShipQty").map(x => `${x.onHand}>${x.quantity}`);
  const fsOpen = async (n) => { await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: n }); w.showStockModal("club", "p3", "Mug", "", null); await wait(() => d.querySelector("#fsBody .fsCorrect")); await settled(); };
  const fsShut = async () => { $("fsClose").click(); await wait(() => !d.querySelector(".admin-modal")); };
  const fsPress = async (sel = ".fsCorrect") => { asked = ""; const n = corrections().length; d.querySelector("#fsBody " + sel).click(); await settled(); return corrections().slice(n).join(); };
  const shown = () => { const tr = d.querySelector("#fsBody tr[data-size]"); return [tr.children[1], tr.children[3]].map(x => x.textContent.trim()).join() + "|" + tr.dataset.onhand + "|" + fs1().value; };
  const mugs = await blank("Mug blank", ["M"], 50);
  d1._raw.run("INSERT INTO product_blank_links (orgId, productId, productSize, blankId, blankColor, blankSize) VALUES ('club', 'p3', '', ?, 'Navy', 'M')", [mugs]);
  const noList = (action) => { w.fetch = async (url, init) => { const a = init && JSON.parse(init.body).action; if (a === "getReadyToShip") return offline(); return real(url, init); }; };
  await fsOpen(10);
  noList(); fsType(".fsMakeQty", 3); d.querySelector("#fsBody .fsMake").click(); await wait(() => /couldn't be read again/.test($("fsErr").textContent)); await settled();
  ok("3 made and the list can't be read again: the number on hand, the untouched box and the stock it is checked against all say 13", shelf() === 13 && shown() === "13,13|13|13");
  ok("…Correct count asks nothing and corrects nothing while the list still can't be read", (await fsPress()) === "" && asked === "" && shelf() === 13 && /couldn't be read again/.test($("fsErr").textContent)); await settled();
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 15 });
  w.fetch = real;
  ok("…back online, it reads the list first and asks to check the number", (await fsPress()) === "" && asked === "" && shelf() === 15 && shown() === "15,15|15|15" && /read again.*choose Correct count/.test($("fsErr").textContent));
  ok("…then it corrects what is on the screen, and nothing that was made is lost", (await fsPress()) === "15>15" && shelf() === 15);
  noList(); fsType(".fsCount", 12); d.querySelector("#fsBody .fsCorrect").click(); await wait(() => /couldn't be read again/.test($("fsErr").textContent)); await settled();
  ok("the same after a correction", shelf() === 12 && shown() === "12,12|12|12");
  w.fetch = real;
  await fsShut();
  // Somebody else's stock comes in between the two counts, with the box in use.
  await fsOpen(10);
  fsType(".fsCount", 4); fs1().focus();
  await fsSave("late", async () => { fs1().focus(); fsType(".fsCount", 9); await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 24 }); });
  ok("4 saved, 9 typed, and it is 24 by the time the list is read: the row asks to count again", fs1().value === "9" && /You typed 9 when there were 4\. It's 24 now: count this one again/.test(fsRow()));
  ok("…Correct count alone doesn't take the 9", (await fsPress()) === "" && asked === "" && shelf() === 24 && /count this one again/i.test($("fsErr").textContent) && /You typed 9 when there were 4/.test(fsRow()));
  ok("…nor the second time it is pressed", (await fsPress()) === "" && shelf() === 24);
  fsType(".fsCount", 9);
  ok("…the same number typed again is a fresh count", /The 9 typed here isn't saved yet/.test(fsRow()) && (await fsPress()) === "24>9" && shelf() === 9);
  // The same with the box not in use: it shows the 24, which nobody counted.
  fsType(".fsCount", 5); fsType(".fsMakeQty", 1); d.querySelector("#fsBody .fsMakeQty").focus();
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 20 });
  d.querySelector("#fsBody .fsMake").click(); await wait(() => shelf() === 21); await settled();
  ok("a count typed before pieces were made, and stock that changed: asks to count again, and the button alone does nothing", /You typed 5 when there were 9\. It's 21 now/.test(fsRow()) && (await fsPress()) === "" && shelf() === 21);
  fsType(".fsCount", 21); await fsPress();
  fsType(".fsCount", 18); noList(); fsType(".fsMakeQty", 2); d.querySelector("#fsBody .fsMake").click(); await wait(() => /couldn't be read again/.test($("fsErr").textContent)); await settled();
  ok("a count typed before pieces were made isn't carried over to the new number: nobody knows if it had them", shelf() === 23 && /You typed 18 when there were 21\. It's 23 now/.test(fsRow()));
  w.fetch = real; await fsPress();
  ok("…nor once the list is read again", (await fsPress()) === "" && shelf() === 23 && /You typed 18 when there were 21/.test(fsRow()));
  // Typed against another number, and the box shows the stock by now: it goes on showing it.
  d.querySelector("#fsBody .fsMakeQty").focus(); fsType(".fsMakeQty", 1); d.querySelector("#fsBody .fsMake").click(); await wait(() => shelf() === 24); await settled();
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 30 });
  noList(); fsType(".fsMakeQty", 1); d.querySelector("#fsBody .fsMake").click(); await wait(() => shelf() === 31); await settled();
  ok("a row to be counted again, and the list can't be read after a save: its box shows the new number too", shown() === "25,25|25|25" && /You typed 18 when there were 21\. It's 25 now/.test(fsRow()));
  w.fetch = real; await fsPress();
  ok("a row to be counted again never shows a number that was neither typed nor in stock", fs1().value === "31" && /You typed 18 when there were 21\. It's 31 now/.test(fsRow()));
  fsType(".fsCount", ""); await fsShut();
  // Typed, other stock takes some, and pieces made bring the old number back.
  await fsOpen(13);
  fsType(".fsCount", 9); await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 10 });
  ok("the stock changed under a count: refused, and to be typed again", (await fsPress()) === "13>9" && shelf() === 10 && /You typed 9 when there were 13\. It's 10 now/.test(fsRow()));
  noList(); fsType(".fsMakeQty", 3); d.querySelector("#fsBody .fsMake").click(); await wait(() => shelf() === 13); await settled();
  ok("…also when pieces made bring it back to the number it was typed against", /The stock changed after you typed 9\. It's 13 now: count this one again/.test(fsRow()) && shown().startsWith("13,13|13|"));
  w.fetch = real; await fsPress();
  ok("…and the button alone goes on refusing it", (await fsPress()) === "" && shelf() === 13);
  fsType(".fsCount", ""); await fsShut();
  // The button pressed on the number shown, and the save refused: nobody typed it, so it follows the stock.
  await fsOpen(5);
  await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 8 });
  ok("Correct count on a box nobody typed in, while the stock changed: refused, and the row doesn't say it was typed", (await fsPress()) === "5>5" && shelf() === 8 && shown() === "8,8|8|8" && !/You typed/.test(fsRow()) && /changed while you were counting/.test($("fsErr").textContent));
  ok("…and the button isn't blocked afterwards", (await fsPress()) === "8>8");
  // It never got there, and somebody else's change made it the very same number.
  fsType(".fsCount", 12);
  await fsSave("down", async () => { fsType(".fsCount", 9); await db.setFinishedCount(d1, { orgId: "club", productId: "p3", size: "", quantity: 12 }); });
  ok("a count that never arrived, and the same number there for another reason: the one typed since has to be typed again", /You typed 9 when there were 8\. It's 12 now/.test(fsRow()) && (await fsPress()) === "" && shelf() === 12);
  fsType(".fsCount", ""); await fsShut();

  // A product with choices: a row for each combination in stock, and a form to add another.
  const mark = d1.q("SELECT id FROM graphics WHERE name = 'Back mark 1'")[0].id;
  for (const color of ["Navy", "Red"]) await db.setFinishedCount(d1, { orgId: "club", productId: "p1", size: "", quantity: 10, color, picks: [{ location: "back", graphicId: mark, ink: "" }] });
  const reds = () => d1.q("SELECT variantLabel v, quantity q FROM ready_to_ship WHERE productId = 'p1' ORDER BY variantLabel").map(r => `${/Red/.test(r.v) ? "Red" : "Navy"} ${r.q}`).join();
  w.showStockModal("club", "p1", "Cap", "", null);
  await wait(() => d.querySelectorAll("#fsBody .fsCorrect").length === 2);
  const fr = (n) => d.querySelectorAll("#fsBody tr[data-size]")[n], other = /Red/.test(fr(0).textContent) ? 1 : 0;
  const ft = (n, sel, v) => { const b = fr(n).querySelector(sel); b.value = String(v); fire(b, "input"); };
  ft(1, ".fsCount", 7); ft(0, ".fsCount", 4);
  $("fsNewColor").value = "Red"; fire($("fsNewColor"), "change"); d.querySelector('.fsNewLoc[data-loc="back"]').value = String(mark); $("fsNewQty").value = "12";
  await fsSave("late", async () => {});
  ok("one combination saved: the count typed in the other row is still there and said not to be saved, and so is the one being added", fr(0).querySelector(".fsCount").value === "4" && !/isn't saved/.test(fr(0).textContent) &&
    fr(1).querySelector(".fsCount").value === "7" && /The 7 typed here isn't saved yet/.test(fr(1).textContent) && $("fsNewColor").value === "Red" && d.querySelector('.fsNewLoc[data-loc="back"]').value === String(mark) && $("fsNewQty").value === "12" && reds() === (other ? "Navy 10,Red 4" : "Navy 4,Red 10"));
  await fsSave("late", async () => { fr(1).querySelector(".fsCount").focus(); ft(1, ".fsCount", ""); });
  ok("a box emptied to type again stays empty, with the keyboard in it", fr(1).querySelector(".fsCount").value === "" && d.activeElement === fr(1).querySelector(".fsCount"));
  ft(1, ".fsCount", 7); ft(0, ".fsCount", 3);
  fr(0).querySelector(".fsCount").focus();
  await fsSave("slow", async () => { await db.setFinishedCount(d1, { orgId: "club", productId: "p1", size: "", quantity: 15, variant: fr(1).dataset.variant }); });
  ok("a count whose stock changed meanwhile isn't offered against the new number: it says what was typed, and to count again", fr(1).querySelector(".fsCount").value === "15" && /You typed 7 when there were 10\. It's 15 now: count this one again/.test(fr(1).textContent));
  ft(0, ".fsCount", 2);
  await fsSave("late", async () => {});
  ok("…and goes on saying it after the next save, until it is counted", /You typed 7 when there were 10\. It's 15 now/.test(fr(1).textContent));
  ft(1, ".fsCount", 14); ft(0, ".fsCount", 1);
  await fsSave("late", async () => {
    asked = ""; fr(1).querySelector(".fsCorrect").click(); await settled(1);
    ok("another row's Correct count doesn't start, nor ask, during a save", asked === "" && /Still saving/.test($("fsErr").textContent));
    fr(1).querySelector(".fsCount").focus(); ft(1, ".fsCount", 1);
  });
  const same = fr(1).querySelector(".fsCount"); ft(0, ".fsCount", 3);
  same.focus();
  await fsSave("late", async () => { same.focus(); });
  ok("the box in use stays the very same one when the list is drawn again", fr(1).querySelector(".fsCount") === same && same.value === "1" && d.activeElement === same && reds().includes("15"));
  // The combination being added: another one typed with the same number while the first is entered.
  const stocked = () => d1.q("SELECT COUNT(*) n FROM ready_to_ship WHERE productId = 'p1'")[0].n;
  $("fsNewQty").value = ""; $("fsNewColor").value = "Red"; fire($("fsNewColor"), "change");
  d.querySelector('.fsNewLoc[data-loc="back"]').value = ""; d.querySelector('.fsNewLoc[data-loc="front"]').value = String(mark); $("fsNewCount").value = "12";
  const hc = hold("setReadyToShipQty", "late"), nc = fsReads();
  $("fsNewCorrect").click(); await wait(() => hc.there);
  $("fsNewColor").value = "Navy"; fire($("fsNewColor"), "change");
  hc.go(); await wait(() => fsReads() > nc); await settled();
  ok("a combination entered while the next one is typed with the same count: the next one stays", stocked() === 3 && $("fsNewColor").value === "Navy" && $("fsNewCount").value === "12" && d.querySelector('.fsNewLoc[data-loc="front"]').value === String(mark));
  // The form reads a list that is out of date first too.
  noList(); ft(0, ".fsCount", 2); fr(0).querySelector(".fsCorrect").click(); await settled();
  const entered = () => corrections().filter(x => x === "0>12").length, was = entered();
  ok("the list can't be read: Enter count doesn't send anything either", /couldn't be read again/.test($("fsErr").textContent) && ($("fsNewCorrect").click(), await settled(), entered() === was) && /Nothing was corrected/.test($("fsErr").textContent));
  w.fetch = real; $("fsNewCorrect").click(); await settled();
  ok("…back online, it reads the list, keeps the form and asks to press again", entered() === was && $("fsNewCount").value === "12" && $("fsNewColor").value === "Navy" && /read again.*choose Enter count/.test($("fsErr").textContent));
  $("fsNewCorrect").click(); await settled();
  ok("…then it is entered", entered() === was + 1 && stocked() === 4 && $("fsNewCount").value === "");
  $("fsClose").click(); await wait(() => !d.querySelector(".admin-modal"));

  console.log("=== A supply's Count ===");
  w.eval(require("fs").readFileSync(require("path").join(__dirname, "public/admin-supplies.js"), "utf8"));
  const film = (await db.saveSupply(d1, { name: "Film", kind: "other", unit: "sheet" })).supply;
  await db.receiveSupply(d1, { supplyId: film.id, qty: 10, totalCostCents: 1000 });
  const films = () => d1.q("SELECT quantity q FROM supplies WHERE id = ?", film.id)[0].q;
  await w.renderSupplies($("app"));
  const supply = async (what) => { await wait(() => d.querySelector(`[data-sup="${what}"]`)); d.querySelector(`[data-sup="${what}"]`).click(); await wait(() => $("supMQty")); };
  const sType = (v) => { $("supMQty").value = String(v); fire($("supMQty"), "input"); };
  const sSave = async (action, how, during) => { const h = hold(action, how); $("supMSave").click(); await wait(() => h.there); await during(); h.go(); await settled(); };
  await supply("count");
  sType(4);
  await sSave("countSupply", "late", async () => {
    sType(9);
    $("supMCancel").click(); d.querySelector(".admin-modal [data-modal-close]").click();
    await settled(1);
    ok("a supply: its window doesn't close on a save", !!$("supMQty") && /Still saving/.test($("supMErr").textContent));
  });
  ok("…4 is on record, and the window stays with the 9 and says it isn't saved", films() === 4 && !!$("supMQty") && $("supMQty").value === "9" && $("supMNow").textContent === "4" && /4 was saved\. The 9 typed after that isn't saved yet/.test($("supMErr").textContent));
  await sSave("countSupply", "late", async () => {});
  ok("…saved next, and then it closes", films() === 9 && !$("supMQty") && d1.q("SELECT qty q FROM supply_movements WHERE supplyId = ? AND kind = 'count' ORDER BY id", film.id).map(r => r.q).join() === "-6,5");
  // Somebody else's stock comes in with the first one's answer: what was typed since was counted before it.
  await supply("count");
  sType(4);
  w.fetch = async (url, init) => { const r = await real(url, init); if (!init || JSON.parse(init.body).action !== "countSupply") return r; w.fetch = real; sType(9); await db.receiveSupply(d1, { supplyId: film.id, qty: 20, totalCostCents: 2000 }); const x = await r.json(); x.supply.quantity = 24; return { ok: true, status: 200, json: async () => x }; };
  $("supMSave").click(); await settled();
  const counted = () => sent.filter(x => x.action === "countSupply").map(x => `${x.onHand}>${x.counted}`);
  let cn = counted().length;
  ok("a supply counted, and stock that came in since: it shows the 24 and asks to count again", films() === 24 && $("supMNow").textContent === "24" && /4 was saved\. The stock changed again since: there are 24 now\. Count again: the 9 typed before that can't be saved/.test($("supMErr").textContent));
  $("supMSave").click(); await settled();
  ok("…Save count alone doesn't take the 9", films() === 24 && counted().length === cn && !!$("supMQty") && /count again/i.test($("supMErr").textContent));
  sType(9); $("supMSave").click(); await settled();
  ok("…typed again, it is a fresh count", films() === 9 && counted().slice(cn).join() === "24>9" && !$("supMQty"));
  await supply("receive");
  sType(5);
  await sSave("receiveSupply", "late", async () => { ok("receiving adds to the stock, so its number can't be changed while it is saved", $("supMQty").readOnly); });
  ok("…and it is added once", films() === 14 && !$("supMQty"));

  ended = true;
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("test798 crashed", false); process.exit(1); });
