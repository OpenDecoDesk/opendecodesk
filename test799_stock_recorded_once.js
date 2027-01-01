// What adds to stock or takes from it is recorded once, however often its button is pressed after an answer was lost: a
// supply's Receive and Adjust, Make for stock, and write-offs of blanks and transfers (migrations/0158). First the API and
// database on their own, then the real page (testlib/stock-page.js) with a save that is recorded but never answered, never
// gets there, or gets there late. Every name is invented.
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
  const one = (sql, ...b) => d1.q(sql, ...b)[0];
  const blank = async (name) => {
    const id = (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", colors: [{ color: "Navy", images: [], sizes: [{ size: "M", purchasePrice: 0, quantity: 0 }] }] })).id;
    await db.receiveBlanks(d1, { blankId: id, lines: [{ color: "Navy", size: "M", qty: 60, unitCost: 4 }], receivedAt: "2026-11-02T12:00:00.000Z" });
    return id;
  };
  const cap = await blank("Alpha cap");
  const crest = await db.createTransfer(d1, { name: "Crest" });
  await db.receiveTransferSheet(d1, { rows: [{ transferId: crest, count: 60, pctOfSheet: 100 }], totalCents: 6000, receivedAt: "2026-11-02" });
  const film = (await db.saveSupply(d1, { name: "Film", kind: "other", unit: "sheet" })).supply.id;
  await db.receiveSupply(d1, { supplyId: film, qty: 10, totalCostCents: 1000 });
  d1._raw.run("INSERT INTO product_blank_links (orgId, productId, productSize, blankId, blankColor, blankSize) VALUES ('club', 'p3', '', ?, 'Navy', 'M')", [cap]);
  const stock = {
    blanks: () => one("SELECT quantity q FROM blank_sizes WHERE blankId = ?", cap).q, transfers: () => one("SELECT quantity q FROM transfers WHERE id = ?", crest).q,
    film: () => one("SELECT quantity q FROM supplies WHERE id = ?", film).q, made: () => (one("SELECT quantity q FROM ready_to_ship WHERE productId = 'p3'") || { q: 0 }).q };
  const audits = (a) => one("SELECT COUNT(*) n FROM audit_log WHERE action = ?", a).n;
  const { wrong } = require("./testlib/stock-books")(S);

  // Each action: what it does to the stock, as [body, stock it moves, by how much, its audit entry].
  const kinds = {
    "a supply's Receive": [(n) => ({ action: "receiveSupply", supplyId: film, qty: n, totalCostCents: n * 100 }), stock.film, 1, "supply.received"],
    "a supply's Adjust": [(n) => ({ action: "adjustSupply", supplyId: film, qty: -n, note: "Torn" }), stock.film, -1, "supply.adjusted"],
    "Make for stock": [(n) => ({ action: "makeForStock", productId: "p3", size: "", qty: n }), stock.made, 1, "inventory.made_for_stock"],
    "Write off (blanks)": [(n) => ({ action: "writeOffBlanks", blankId: cap, color: "Navy", size: "M", qty: n, note: "Lost", reason: "lost" }), stock.blanks, -1, "inventory.written_off"],
    "Write off (transfers)": [(n) => ({ action: "writeOffTransfers", transferId: crest, qty: n, note: "Lost" }), stock.transfers, -1, "transfer.writeoff"],
  };

  console.log("=== The API: the same request again ===");
  let id = 0;
  for (const [name, [body, now, sign, entry]] of Object.entries(kinds)) {
    const requestId = "window-key-" + ++id, at = now(), log = audits(entry);
    const first = await act({ ...body(2), requestId }), again = await act({ ...body(2), requestId });
    ok(`${name}: sent twice with one key, it is recorded once`, first.status === 200 && !first.body.already && again.status === 200 && now() === at + sign * 2);
    ok("…the second answer says so, and the audit log has it once", !!again.body.already && again.body.already.voided === false && audits(entry) === log + 1);
    const other = await act({ ...body(3), requestId });
    ok("…another number is another one", other.status === 200 && !other.body.already && now() === at + sign * 5);
    await act(body(1)); await act(body(1));
    ok("…and without a key (an older page) each is recorded, as before", now() === at + sign * 7);
    const both = await Promise.all([1, 2, 3].map(() => act({ ...body(2), requestId: requestId + "-b" })));
    ok("…three at the same moment: one is recorded", both.every(r => r.status === 200) && both.filter(r => r.body.already).length === 2 && now() === at + sign * 9);
  }
  ok("the blanks a make used left stock once as well", stock.blanks() === 60 - 9 - 9);
  {
    const left = stock.blanks(), body = { action: "writeOffBlanks", blankId: cap, color: "Navy", size: "M", qty: left, note: "Lost", reason: "lost", requestId: "window-key-all" };
    await act(body);
    const again = await act(body);
    ok("all there was written off, then sent again: already recorded, not \"none on hand\"", again.status === 200 && !!again.body.already && stock.blanks() === 0);
    const tl = stock.transfers(), tb = { action: "writeOffTransfers", transferId: crest, qty: tl, note: "Lost", requestId: "window-key-all" };
    await act(tb);
    ok("…the same for transfers", !!(await act(tb)).body.already && stock.transfers() === 0);
    await act({ action: "receiveSupply", supplyId: film, qty: 20, totalCostCents: 2000 });
    const fl = stock.film(), fb = { action: "adjustSupply", supplyId: film, qty: -fl, note: "Lost", requestId: "window-key-all" };
    await act(fb);
    ok("…and a supply", !!(await act(fb)).body.already && stock.film() === 0);
    const more = await act({ ...fb, requestId: "window-key-more" });
    ok("…while taking off what isn't there is still refused", more.status !== 200 && stock.film() === 0);
  }
  {
    const body = { action: "receiveSupply", supplyId: film, qty: 4, totalCostCents: 400, requestId: "window-key-void" };
    await act(body);
    await act({ action: "voidSupplyMovement", id: one("SELECT max(id) i FROM supply_movements").i, movementId: one("SELECT max(id) i FROM supply_movements").i });
    const again = await act(body);
    ok("recorded, voided, then sent again: it isn't put back, and the answer says it was voided", stock.film() === 0 && !!again.body.already && again.body.already.voided === true);
  }
  await db.receiveBlanks(d1, { blankId: cap, lines: [{ color: "Navy", size: "M", qty: 60, unitCost: 4 }] });
  await db.receiveTransferSheet(d1, { rows: [{ transferId: crest, count: 60, pctOfSheet: 100 }], totalCents: 6000, receivedAt: "2026-11-03" });
  await db.receiveSupply(d1, { supplyId: film, qty: 10, totalCostCents: 1000 });
  ok("what is on hand is what the history adds up to", (await wrong()).length === 0);

  const { w, d, wait, sent, answer } = await require("./testlib/stock-page")(S);
  const $ = (x) => d.getElementById(x), rest = (ms = 60) => new Promise(r => setTimeout(r, ms));
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const put = (el, v) => { el.value = String(v); fire(el, "input"); };
  const toasts = () => [...d.querySelectorAll("#toastRegion .toast")].map(t => t.textContent).join(" | ");
  const clear = () => d.querySelectorAll("#toastRegion .toast").forEach(t => t.remove());
  answer(() => true);
  // The next request for `action`: "lost" (recorded, then no answer), "down" (never gets there), "late" (no answer, and it
  // gets there only when land() is called).
  const real = w.fetch;
  let land = null;
  const offline = () => { throw new TypeError("Failed to fetch"); };
  const next = (action, how) => { w.fetch = async (url, init) => {
    if (!init || JSON.parse(init.body).action !== action) return real(url, init);
    w.fetch = real;
    if (how === "lost") await real(url, init);
    if (how === "late") land = () => real(url, init);
    return offline();
  }; };
  const keys = (action) => sent.filter(x => x.action === action).map(x => x.requestId);
  const MAYBE = /The answer didn't come back \(Failed to fetch\), so this may be recorded already\. To make sure, choose .+ again with the same number: it won't be recorded twice/;
  const ALREADY = /already recorded the first time, so it wasn't recorded again/;

  // One window's story, the same for all five. go(n): press it with that number; said(): what the page says about it.
  const story = async (name, action, now, sign, go, said) => {
    console.log(`=== The page: ${name} ===`);
    let at = now();
    next(action, "lost"); await go(5);
    ok("recorded, and the answer lost: it says it may be recorded, and that the same number again is safe", now() === at + sign * 5 && MAYBE.test(said()));
    clear(); await go(5);
    ok("…pressed again: recorded once, and it says so", now() === at + sign * 5 && ALREADY.test(toasts() + said()) && !/If you changed its date/.test(toasts() + said()));
    clear(); await go(5);
    ok("…and five more after that are five more", now() === at + sign * 10 && !ALREADY.test(toasts() + said()));
    at = now(); clear();
    next(action, "lost"); await go(5); clear(); await go(6);
    ok("another number after a lost answer is another one", now() === at + sign * 11 && !ALREADY.test(toasts() + said()));
    clear(); await go(5);
    ok("…and the first one, pressed again after that, still isn't recorded twice", now() === at + sign * 11 && ALREADY.test(toasts() + said()));
    at = now(); clear();
    next(action, "down"); await go(4); clear(); await go(4);
    ok("never got there: pressed again, it is recorded", now() === at + sign * 4 && !ALREADY.test(toasts() + said()));
    at = now(); clear();
    next(action, "late"); await go(3); clear(); await go(3); await land();
    ok("the first one gets there after the second: once all the same", now() === at + sign * 3);
    clear();
  };

  w.eval(require("fs").readFileSync(require("path").join(__dirname, "public/admin-supplies.js"), "utf8"));
  const supply = (what, n) => async (v) => {
    if (!$("supMQty")) { await wait(() => d.querySelector(`[data-sup="${what}"]`)); d.querySelector(`[data-sup="${what}"]`).click(); await wait(() => $("supMQty")); }
    put($("supMQty"), n * v); if (what === "adjust") put($("supMNote"), "Torn");
    $("supMSave").click(); await rest();
  };
  const supplySays = () => $("supMErr") ? $("supMErr").textContent : "";
  await w.renderSupplies($("app"));
  await story("a supply's Receive", "receiveSupply", stock.film, 1, supply("receive", 1), supplySays);
  if ($("supMCancel")) { $("supMCancel").click(); await wait(() => !$("supMQty")); }
  await story("a supply's Adjust", "adjustSupply", stock.film, -1, supply("adjust", -1), supplySays);
  if ($("supMCancel")) { $("supMCancel").click(); await wait(() => !$("supMQty")); }
  {
    const at = stock.film();
    next("receiveSupply", "lost"); await supply("receive", 1)(7);
    const list = () => d.querySelector("#app").textContent.replace(/\s+/g, " ");
    ok("after a lost answer the list behind shows what is really there", await wait(() => new RegExp(`\\b${at + 7}\\b`).test(list())));
    $("supMCancel").click(); await wait(() => !$("supMQty")); clear();
    d.querySelector('[data-sup="receive"]').click(); await wait(() => $("supMQty")); put($("supMCost"), "12.34");
    await supply("receive", 1)(7);
    ok("the window closed and opened again, with a cost this time: still recorded once, and it says the cost wasn't saved", stock.film() === at + 7 && ALREADY.test(toasts()) && /If you changed its date, cost or note after that, the change wasn't saved/.test(toasts()));
    clear();
  }

  w.showStockModal("club", "p3", "Mug", "", null);
  await wait(() => d.querySelector("#fsBody .fsMake"));
  // The time asked for moves on between the presses: that alone doesn't make it another one.
  let minute = 0; w.askWhen_ = async () => `2026-12-01T10:${String(minute++).padStart(2, "0")}:00.000Z`;
  const reads = () => sent.filter(x => x.action === "getFinishedGoodsMovements").length;
  const make = async (v) => { const n = reads(); put(d.querySelector("#fsBody .fsMakeQty"), v); d.querySelector("#fsBody .fsMake").click(); await wait(() => reads() > n); await rest(40); };
  const blanksAt = stock.blanks();
  await story("Make for stock", "makeForStock", stock.made, 1, make, () => $("fsErr").textContent);
  ok("the blanks left stock once for each as well", stock.blanks() === blanksAt - 28);
  ok("its box is empty once it is known to be recorded", d.querySelector("#fsBody .fsMakeQty").value === "");
  $("fsClose").click(); await wait(() => !d.querySelector(".admin-modal"));

  // A product with choices: the combination being added.
  {
    const mark = one("SELECT id FROM graphics WHERE name = 'Back mark 1'").id, n1 = () => (one("SELECT SUM(quantity) q FROM ready_to_ship WHERE productId = 'p1'") || {}).q || 0;
    d1._raw.run("INSERT INTO product_blank_links (orgId, productId, productSize, productColor, blankId, blankColor, blankSize) VALUES ('club', 'p1', '', 'Navy', ?, 'Navy', 'M')", [cap]);
    w.showStockModal("club", "p1", "Cap", "", null);
    await wait(() => $("fsNewMake"));
    const add = async (v) => { const n = reads(); $("fsNewColor").value = "Navy"; fire($("fsNewColor"), "change"); d.querySelector('.fsNewLoc[data-loc="back"]').value = String(mark); $("fsNewQty").value = String(v); $("fsNewMake").click(); await wait(() => reads() > n); await rest(40); };
    next("makeForStock", "lost"); await add(2);
    ok("a new combination made, and the answer lost", n1() === 2 && MAYBE.test($("fsErr").textContent));
    clear(); await add(2);
    ok("…pressed again: made once", n1() === 2 && ALREADY.test(toasts()));
    clear(); $("fsClose").click(); await wait(() => !d.querySelector(".admin-modal"));
  }

  const theBlank = async () => (await act({ action: "getBlanks" })).body.blanks.find(b => b.id === cap);
  const writeOff = async (v) => {
    if (!$("woQty")) { w.showWriteOffModal_(await theBlank(), () => {}); await wait(() => $("woQty")); }
    put($("woQty"), v); $("woSave").click(); await rest();
  };
  await db.receiveBlanks(d1, { blankId: cap, lines: [{ color: "Navy", size: "M", qty: 60, unitCost: 4 }] });
  await story("Write off stock (a blank)", "writeOffBlanks", stock.blanks, -1, writeOff, () => $("woError") ? $("woError").textContent : "");
  if ($("woCancel")) { $("woCancel").click(); await wait(() => !$("woQty")); }

  await w.renderTransfers($("app"));
  await wait(() => typeof w.transferWriteOff_ === "function");
  const writeOffT = async (v) => { w.transferWriteOff_(crest); await wait(() => $("twQty")); put($("twQty"), v); $("twOk").click(); await wait(() => !$("twQty")); await rest(); };
  await story("Write off (a transfer)", "writeOffTransfers", stock.transfers, -1, writeOffT, toasts);

  console.log("=== Count stock: its own Write off… ===");
  for (const [kind, action, now, key] of [["blanks", "writeOffBlanks", stock.blanks, `${cap}|Navy|M`], ["transfers", "writeOffTransfers", stock.transfers, String(crest)]]) {
    clear();
    const at = now(), lists = () => sent.filter(x => x.action === "getBlanks" || x.action === "listTransfers").length;
    w.showStockCount_(kind, () => {}); await wait(() => d.querySelector("#scTable tr[data-sc]"));
    const row = () => [...d.querySelectorAll("#scTable tr[data-sc]")].find(t => t.dataset.sc === key);
    const off = async (fresh = true) => { const n = lists(); row().querySelector('[data-sc-act="writeoff"]').click(); await wait(() => $("scwOk")); $("scwOk").click(); await wait(() => fresh ? lists() > n : /Failed to fetch/.test($("scErr").textContent)); await rest(); };
    put(row().querySelector(".sc-count"), at - 2);
    // The answer is lost, and then the list can't be read either: the row still shows the old number.
    w.fetch = async (url, init) => { if (init && JSON.parse(init.body).action === action) { await real(url, init); w.fetch = async () => offline(); } else if (init) return real(url, init); return offline(); };
    await off(false);
    w.fetch = real;
    ok(`${kind}: written off, and neither the answer nor the list comes back`, now() === at - 2 && row().children[1].textContent === String(at));
    await off();
    ok("…pressed again from the old number: written off once, the row is settled and it says so", now() === at - 2 && row().querySelector(".sc-diff").textContent === "0" && ALREADY.test($("scErr").textContent));
    $("scClose").click(); await wait(() => !d.querySelector(".admin-modal"));
  }

  ok("what is on hand is what the history adds up to", (await wrong()).length === 0);
  ok("every one of these requests carried a key", Object.values(kinds).every(([b]) => { const k = keys(b(1).action); return k.length > 0 && k.every(x => /^[a-z0-9-]{16,64}$/i.test(x)); }));
  ended = true;
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("test799 crashed", false); process.exit(1); });
