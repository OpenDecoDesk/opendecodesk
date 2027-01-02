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
  const refill = async () => {
    await db.receiveBlanks(d1, { blankId: cap, lines: [{ color: "Navy", size: "M", qty: 60, unitCost: 4 }] });
    await db.receiveTransferSheet(d1, { rows: [{ transferId: crest, count: 60, pctOfSheet: 100 }], totalCents: 6000, receivedAt: "2026-11-03" });
    await db.receiveSupply(d1, { supplyId: film, qty: 10, totalCostCents: 1000 });
  };
  await refill();

  console.log("=== The API: what can come between ===");
  // (the Worker reads one row with all() too)
  const realDb = S.env.DB, likeDb = (more) => Object.assign(Object.create(realDb), more);
  const asEnv = async (DB, f) => { const was = S.env.DB; S.env.DB = DB; try { return await f(); } finally { S.env.DB = was; } };
  const tables = { "a supply's Receive": "supply_movements", "a supply's Adjust": "supply_movements", "Make for stock": "finished_goods_movements", "Write off (blanks)": "inventory_movements", "Write off (transfers)": "transfer_movements" };
  for (const [name, [body, now, sign, entry]] of Object.entries(kinds)) {
    // The server stops right after the change is saved: nothing it does after that happens.
    {
      const at = now(), log = audits(entry), req = { ...body(2), requestId: "window-key-stop-" + ++id };
      let stopped = false;
      const gone = async () => { throw new Error("The server stopped"); };
      const dead = (st) => ({ ...st, bind: (...b) => dead(st.bind(...b)), run: gone, first: gone, all: gone });
      const DB = likeDb({ prepare: (sql) => stopped ? dead(d1.prepare(sql)) : d1.prepare(sql), batch: async (list) => { if (stopped) return gone(); const r = await d1.batch(list); stopped = now() !== at; return r; } });
      let r = null; try { r = await asEnv(DB, () => act(req)); } catch (e) { /* no answer at all */ }
      ok(`${name}: the server stops as soon as it is saved`, stopped && now() === at + sign * 2 && !(r && r.status === 200 && r.body.already));
      const again = await act(req);
      ok("…sent again: once in stock, and the audit log has it once", !!again.body.already && now() === at + sign * 2 && audits(entry) === log + 1);
    }
    // The first request, on its way all the time, gets there in the middle of the second, and takes all there is.
    {
      const all = sign < 0 ? now() : name === "Make for stock" ? stock.blanks() : 5, req = { ...body(all), requestId: "window-key-late-" + ++id }, at = now(), log = audits(entry);
      let landed = false;
      const after = (st) => ({ ...st, bind: (...b) => after(st.bind(...b)), all: async () => { const r = await st.all(); if (!landed) { landed = true; await asEnv(realDb, () => act(req)); } return r; } });
      const r = await asEnv(likeDb({ prepare: (sql) => new RegExp(`FROM ${tables[name]} WHERE requestKey`).test(sql) ? after(d1.prepare(sql)) : d1.prepare(sql) }), () => act(req));
      ok(`${name}: the first one lands in the middle of the second and takes all there is: already recorded, not "none on hand"`, landed && r.status === 200 && !!r.body.already && now() === at + sign * all && audits(entry) === log + 1);
      await refill();
    }
  }
  {
    // A month closed between the two presses.
    const day = "2026-10-20T15:00:00.000Z", dated = { "Make for stock": day, "Write off (blanks)": "2026-10-20", "Write off (transfers)": day }, reqs = {};
    for (const [name, occurredAt] of Object.entries(dated)) { reqs[name] = { ...kinds[name][0](2), occurredAt, requestId: "window-key-month" }; await act(reqs[name]); }
    const closed = await act({ action: "closePeriod", month: "2026-10" });
    for (const [name, req] of Object.entries(reqs)) {
      const at = kinds[name][1](), again = await act(req), other = await act({ ...req, qty: 3 });
      ok(`${name}: its month closed in between: already recorded, while another one is refused`, closed.status === 200 && again.status === 200 && !!again.body.already && other.status === 409 && kinds[name][1]() === at);
    }
    await act({ action: "reopenPeriod", month: "2026-10" });
  }
  {
    // What is on file, and what was entered this time.
    const said = async (first, second) => { const requestId = "window-key-file-" + ++id; await act({ ...first, requestId }); return (await act({ ...first, ...second, requestId })).body.already; };
    const receive = { action: "receiveSupply", supplyId: film, qty: 2, totalCostCents: 500, note: "Roll 4", at: "2026-11-05T10:00:00.000Z" };
    const off = { action: "writeOffBlanks", blankId: cap, color: "Navy", size: "M", qty: 1, note: "Lost", reason: "lost" };
    const same = await said(receive, {}), cost = await said(receive, { totalCostCents: 700 }), both = await said(receive, { totalCostCents: 700, note: "Roll 5" }), hidden = await said(receive, { totalCostCents: null });
    ok("sent again unchanged: nothing differs, and its time on file is given", same.differs.length === 0 && same.at === receive.at);
    ok("another cost or note is named", cost.differs.join() === "cost" && both.differs.sort().join() === "cost,note");
    ok("…and a role that isn't shown costs is told nothing about one", hidden.differs.length === 0);
    ok("another reason for a write-off is named", (await said(off, { reason: "damaged" })).differs.join() === "reason");
    {
      const requestId = "window-key-file-" + ++id; await act({ ...receive, requestId });
      const i = one("SELECT max(id) i FROM supply_movements").i; await act({ action: "voidSupplyMovement", id: i, movementId: i });
      const was = (await act({ ...receive, requestId })).body.already;
      ok("voided since (which adds to its note): nothing is said to differ", was.voided === true && was.differs.length === 0);
    }
    const sizes = await Promise.all([["A", "B:C"], ["A:B", "C"]].map(async ([color, size]) => { d1._raw.run("INSERT INTO blank_sizes (blankId, color, size, quantity, purchasePriceCents) VALUES (?, ?, ?, 5, 400)", [cap, color, size]); return { ...off, color, size, requestId: "window-key-colon" }; }));
    const one1 = await act(sizes[0]), one2 = await act(sizes[1]);
    ok("a color and size with a colon in them aren't taken for another pair", one1.status === 200 && one2.status === 200 && !one2.body.already);
    d1._raw.exec("DELETE FROM inventory_movements WHERE size IN ('B:C', 'C'); DELETE FROM blank_sizes WHERE size IN ('B:C', 'C')");
  }
  ok("what is on hand is what the history adds up to", (await wrong()).length === 0);

  const { w, d, wait, settled, sent, answer } = await require("./testlib/stock-page")(S);
  const $ = (x) => d.getElementById(x), rest = () => settled();
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const put = (el, v) => { el.value = String(v); fire(el, "input"); };
  const toasts = () => [...d.querySelectorAll("#toastRegion .toast")].map(t => t.textContent).join(" | ");
  const clear = () => d.querySelectorAll("#toastRegion .toast").forEach(t => t.remove());
  answer(() => true);
  // The next request for `action`: "lost" (recorded, then no answer), "cut" (recorded, and the answer breaks off halfway), "down" (never gets there), "late" (no answer, and it
  // gets there only when land() is called).
  const real = w.fetch;
  let land = null;
  const offline = () => { throw new TypeError("Failed to fetch"); };
  const next = (action, how) => { w.fetch = async (url, init) => {
    if (!init || JSON.parse(init.body).action !== action) return real(url, init);
    w.fetch = real;
    if (how === "lost") await real(url, init);
    if (how === "cut") { await real(url, init); return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } }; }
    if (how === "late") land = () => real(url, init);
    return offline();
  }; };
  const keys = (action) => sent.filter(x => x.action === action).map(x => x.requestId);
  const MAYBE = /The answer didn't come back \(Failed to fetch\), so this may be recorded already\. To make sure, choose .+ again with the same number, without reloading the page: it won't be recorded twice/;
  const ALREADY = /already recorded the first time, so it wasn't recorded again/;

  // One window's story, the same for all five. go(n): press it with that number; said(): what the page says about it.
  const story = async (name, action, now, sign, go, said) => {
    console.log(`=== The page: ${name} ===`);
    let at = now();
    next(action, "lost"); await go(5);
    ok("recorded, and the answer lost: it says it may be recorded, and that the same number again is safe", now() === at + sign * 5 && MAYBE.test(said()));
    clear(); await go(5);
    ok("…pressed again: recorded once, and it says so", now() === at + sign * 5 && ALREADY.test(toasts() + said()) && /It's on file for \d/.test(toasts() + said()) && !/entered this time/.test(toasts() + said()));
    clear(); await go(5);
    ok("…and five more after that are five more", now() === at + sign * 10 && !ALREADY.test(toasts() + said()));
    at = now(); clear();
    next(action, "lost"); await go(5); clear(); await go(6);
    ok("another number after a lost answer is another one", now() === at + sign * 11 && !ALREADY.test(toasts() + said()));
    clear(); await go(5);
    ok("…and the first one, pressed again after that, still isn't recorded twice", now() === at + sign * 11 && ALREADY.test(toasts() + said()));
    at = now(); clear();
    next(action, "cut"); await go(2);
    ok("recorded, and the answer breaks off halfway: as good as lost", now() === at + sign * 2 && /so this may be recorded already/.test(said()));
    clear(); await go(2);
    ok("…pressed again: recorded once", now() === at + sign * 2 && ALREADY.test(toasts() + said()));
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
    ok("the window closed and opened again, with a cost this time: still recorded once, and it says the cost wasn't saved", stock.film() === at + 7 && ALREADY.test(toasts()) && /The cost entered this time wasn't saved: to change it, the entry has to be voided in History and entered again/.test(toasts()));
    clear();
  }

  {
    // The cost is changed after a lost answer and then put back, or the first try never arrived: nothing to warn about.
    clear(); d.querySelector('[data-sup="receive"]').click(); await wait(() => $("supMQty"));
    put($("supMCost"), "9.00"); next("receiveSupply", "down"); await supply("receive", 1)(6);
    put($("supMCost"), "12.00"); next("receiveSupply", "lost"); await supply("receive", 1)(6); clear();
    await supply("receive", 1)(6);
    ok("only the second of three tries was recorded, and the third says the same: no warning", ALREADY.test(toasts()) && !/entered this time/.test(toasts()));
    clear();
  }

  w.showStockModal("club", "p3", "Mug", "", null);
  await wait(() => d.querySelector("#fsBody .fsMake"));
  // The time asked for moves on between the presses: that alone doesn't make it another one.
  let minute = 0; w.askWhen_ = async () => `2026-12-01T10:${String(minute++).padStart(2, "0")}:00.000Z`;
  const reads = () => sent.filter(x => x.action === "getFinishedGoodsMovements").length;
  const make = async (v) => { const n = reads(); put(d.querySelector("#fsBody .fsMakeQty"), v); d.querySelector("#fsBody .fsMake").click(); await wait(() => reads() > n); await rest(); };
  const blanksAt = stock.blanks();
  await story("Make for stock", "makeForStock", stock.made, 1, make, () => $("fsErr").textContent);
  ok("the blanks left stock once for each as well", stock.blanks() === blanksAt - 30);
  ok("its box is empty once it is known to be recorded", d.querySelector("#fsBody .fsMakeQty").value === "");
  $("fsClose").click(); await wait(() => !d.querySelector(".admin-modal"));

  // A product with choices: the combination being added.
  {
    const mark = one("SELECT id FROM graphics WHERE name = 'Back mark 1'").id, n1 = () => (one("SELECT SUM(quantity) q FROM ready_to_ship WHERE productId = 'p1'") || {}).q || 0;
    d1._raw.run("INSERT INTO product_blank_links (orgId, productId, productSize, productColor, blankId, blankColor, blankSize) VALUES ('club', 'p1', '', 'Navy', ?, 'Navy', 'M')", [cap]);
    w.showStockModal("club", "p1", "Cap", "", null);
    await wait(() => $("fsNewMake"));
    const add = async (v) => { const n = reads(); $("fsNewColor").value = "Navy"; fire($("fsNewColor"), "change"); d.querySelector('.fsNewLoc[data-loc="back"]').value = String(mark); $("fsNewQty").value = String(v); $("fsNewMake").click(); await wait(() => reads() > n); await rest(); };
    next("makeForStock", "lost"); await add(2);
    ok("a new combination made, and the answer lost", n1() === 2 && MAYBE.test($("fsErr").textContent));
    clear(); await add(2);
    ok("…pressed again: made once", n1() === 2 && ALREADY.test(toasts()));
    clear();
    const row = () => d.querySelector('#fsBody tr[data-variant*="Navy"]');
    const makeRow = async (v) => { const n = reads(); put(row().querySelector(".fsMakeQty"), v); row().querySelector(".fsMake").click(); await wait(() => reads() > n); await rest(); };
    next("makeForStock", "lost"); await add(3);
    ok("the answer lost again: its own row shows them by then", n1() === 5 && !!row() && Number(row().dataset.onhand) === 5);
    clear(); await makeRow(3);
    ok("…and made from that row, they are the same pieces: made once", n1() === 5 && ALREADY.test(toasts()));
    clear(); next("makeForStock", "lost"); await makeRow(4); clear(); await add(4);
    ok("…the other way round too", n1() === 9 && ALREADY.test(toasts()));
    clear(); await add(4);
    ok("…and once that is known, four more are four more", n1() === 13 && !ALREADY.test(toasts()));
    const pick = { location: "front", graphicId: one("SELECT id FROM graphics WHERE name = 'Mark 1'").id, ink: "White" }, back = { location: "back", graphicId: mark, ink: "" };
    ok("the page and the database name a combination the same, in whatever order its graphics are picked", w.eval("stockComboKey_")({ color: "Navy", picks: [pick, back] }) === db.stockVariantKey("Navy", [back, pick]) &&
      w.eval("stockComboKey_")({ variant: db.stockVariantKey("Navy", [back]) }) === db.stockVariantKey("Navy", [back]) && w.eval("stockComboKey_")({}) === "");
    const requestId = "window-key-combo", a = await act({ action: "makeForStock", productId: "p1", size: "", qty: 2, color: "Navy", picks: [back], requestId });
    const b = await act({ action: "makeForStock", productId: "p1", size: "", qty: 2, variant: db.stockVariantKey("Navy", [back]), requestId });
    ok("the API as well: by color and graphics, then by the row's key", a.status === 200 && !a.body.already && !!b.body.already && n1() === 15);
    // The graphic gets ink colors, or loses them, between the two presses.
    for (const [how, from, to] of [["gets ink colors", "[]", '["Gold","White"]'], ["loses its ink colors", '["Gold","White"]', "[]"]]) {
      const ink = (v) => d1._raw.run("UPDATE graphics SET inkColorsJson = ? WHERE id = ?", [v, mark]);
      clear(); $("fsClose").click(); await wait(() => !d.querySelector(".admin-modal")); ink(from);
      w.showStockModal("club", "p1", "Cap", "", null); await wait(() => $("fsNewMake")); await rest();
      const at = n1(), press = async () => { const n = reads(); $("fsNewMake").click(); await wait(() => reads() > n); await rest(); };
      $("fsNewColor").value = "Navy"; fire($("fsNewColor"), "change");
      const sel = d.querySelector('.fsNewLoc[data-loc="back"]'); sel.value = String(mark); fire(sel, "change"); put($("fsNewQty"), 4);
      next("makeForStock", "lost"); await press(); ink(to); clear(); await press();
      ok(`its graphic ${how} between the presses: still made once`, n1() === at + 4 && ALREADY.test(toasts() + $("fsErr").textContent));
    }
    // The form was drawn before its graphic had ink colors: what it makes is in the first of them, on a row of its own.
    const inks = (v) => d1._raw.run("UPDATE graphics SET inkColorsJson = ? WHERE id = ?", [v, mark]), key = (ink) => JSON.stringify(["Navy", [["back", mark, ink]]]);
    const made = (ink) => (one("SELECT SUM(quantity) q FROM ready_to_ship WHERE productId = 'p1' AND variant = ?", key(ink)) || {}).q || 0;
    const rowMake = async (ink, v) => { const tr = [...d.querySelectorAll("#fsBody tr[data-variant]")].find(t => t.dataset.variant === key(ink)), n = reads(); put(tr.querySelector(".fsMakeQty"), v); tr.querySelector(".fsMake").click(); await wait(() => reads() > n); await rest(); };
    // Both inks have a row already, so that the row can be used whatever became of the form's press.
    inks('["Gold","White"]');
    for (const ink of ["Gold", "White"]) await act({ action: "makeForStock", productId: "p1", size: "", qty: 1, color: "Navy", picks: [{ location: "back", graphicId: mark, ink }] });
    const logs = () => audits("inventory.made_for_stock");
    const form = async (v, how) => {
      clear(); if ($("fsClose")) { $("fsClose").click(); await wait(() => !d.querySelector(".admin-modal")); }
      inks("[]"); w.showStockModal("club", "p1", "Cap", "", null); await wait(() => $("fsNewMake")); await rest();
      $("fsNewColor").value = "Navy"; fire($("fsNewColor"), "change");
      const sel = d.querySelector('.fsNewLoc[data-loc="back"]'); sel.value = String(mark); fire(sel, "change"); put($("fsNewQty"), v); inks('["Gold","White"]');
      const n = reads(); next("makeForStock", how); $("fsNewMake").click(); await wait(() => reads() > n); await rest(); clear();
    };
    await refill(); await refill();
    let g = made("Gold"), wh = made("White"), n0 = logs();
    await form(6, "lost");
    ok("made from a form drawn before its graphic had ink colors, the answer lost: it is in the first color", made("Gold") === g + 6);
    await rowMake("White", 6);
    ok("…the same number in the other color is another change", made("White") === wh + 6 && made("Gold") === g + 6 && !ALREADY.test(toasts()));
    clear(); await rowMake("Gold", 6);
    ok("…from the row of what was made: made once, and it says so", made("Gold") === g + 6 && /already recorded.*enter it once more/.test(toasts()) && logs() === n0 + 2);
    clear(); await rowMake("Gold", 6);
    ok("…and once more, as it says, is six more", made("Gold") === g + 12 && !ALREADY.test(toasts()));
    g = made("Gold"); await form(7, "down"); await rowMake("Gold", 7);
    ok("the form's press never got there: made from the row, it is recorded", made("Gold") === g + 7 && !ALREADY.test(toasts()));
    g = made("Gold"); await form(8, "late"); await rowMake("Gold", 8); await land();
    ok("…or gets there after the row's: once all the same", made("Gold") === g + 8);
    g = made("Gold"); clear(); next("makeForStock", "lost"); await rowMake("Gold", 9); await form(9, "none");
    ok("the row's answer lost, then made from such a form: once", made("Gold") === g + 9);
    // A form that can't be drawn again, so it still names no ink, while presses of the rows are in doubt.
    const old = JSON.stringify(["Navy", [["back", mark, ""]]]), ask = (combo, v, how) => { if (how) next("makeForStock", how);
      const [color, list] = JSON.parse(combo);
      return w.eval("recordOnce_")("Make for stock", ["makeForStock", "club", "p1", "", v, combo], { action: "makeForStock", org: "club", productId: "p1", size: "", qty: v, color, picks: list.map(([location, graphicId, ink]) => ({ location, graphicId, ink })) }).then(r => r.already ? "already" : "made", () => "lost"); };
    await refill(); await refill();
    for (const how of ["lost", "down"]) {
      g = made("Gold"); wh = made("White"); const v = how === "lost" ? 3 : 5, sent1 = how === "lost" ? v : 0;
      await ask(key("White"), v, how);
      ok(`White in doubt (${how}): the form's are Gold, and each time another one`, await ask(old, v) === "made" && await ask(old, v) === "made" && made("Gold") === g + 2 * v);
      ok("…while White, pressed again, is still made once", await ask(key("White"), v) === (sent1 ? "already" : "made") && made("White") === wh + v);
    }
    g = made("Gold"); wh = made("White");
    await ask(key("White"), 2, "lost"); await ask(key("Gold"), 2, "lost");
    ok("White and Gold both in doubt: the form's Gold is found under Gold's key", await ask(old, 2) === "already" && made("Gold") === g + 2);
    ok("…the next is another one, and White is still known", await ask(old, 2) === "made" && made("Gold") === g + 4 && await ask(key("White"), 2) === "already" && made("White") === wh + 2);
    g = made("Gold"); await ask(old, 1, "lost");
    ok("the form's in doubt, found from Gold's row: once more from the form is another one at once", await ask(key("Gold"), 1) === "already" && await ask(old, 1) === "made" && made("Gold") === g + 2);
    g = made("Gold"); await ask(old, 4, "down"); await ask(key("Gold"), 4);
    ok("the form's never got there and the row's was made: the row's next is another one at once", await ask(key("Gold"), 4) === "made" && made("Gold") === g + 8);
    // At the API, all there are taken by the first, landing in the middle of the second.
    {
      const all = stock.blanks(), req = { action: "makeForStock", productId: "p1", size: "", qty: all, requestId: "window-key-inks" }, at = made("Gold");
      let landed = false;
      const after = (st) => ({ ...st, bind: (...b) => after(st.bind(...b)), all: async () => { const r = await st.all(); if (!landed) { landed = true; await asEnv(realDb, () => act({ ...req, color: "Navy", picks: [{ location: "back", graphicId: mark, ink: "" }] })); } return r; } });
      const r = await asEnv(likeDb({ prepare: (sql) => /requestKey >= /.test(sql) ? after(d1.prepare(sql)) : d1.prepare(sql) }), () => act({ ...req, variant: key("Gold") }));
      ok("the first lands in the middle of the second and takes all the blanks: already recorded", landed && r.status === 200 && !!r.body.already && made("Gold") === at + all && stock.blanks() === 0);
      await refill();
    }
    d1._raw.run("UPDATE graphics SET inkColorsJson = '[]' WHERE id = ?", [mark]);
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

  {
    // Its day is the business's, however far ahead of UTC that is.
    await db.setLocaleSettings(d1, { timeZone: "Pacific/Auckland" }); w.eval('adminTimeZone = "Pacific/Auckland"');
    const off = async () => { if (!$("woQty")) { w.showWriteOffModal_(await theBlank(), () => {}); await wait(() => $("woQty")); } $("woDate").value = "2026-10-15"; await writeOff(2); };
    clear(); next("writeOffBlanks", "lost"); await off(); clear(); await off();
    ok("the same day pressed again in a shop 13 hours ahead: that day, and nothing was entered differently", /It's on file for 10\/15\/2026\./.test(toasts()) && !/entered this time/.test(toasts()));
    clear(); next("writeOffBlanks", "lost"); await off(); clear();
    w.showWriteOffModal_(await theBlank(), () => {}); await wait(() => $("woQty")); $("woDate").value = "2026-10-16"; await writeOff(2);
    const other = toasts();
    clear(); next("writeOffBlanks", "lost"); w.showWriteOffModal_(await theBlank(), () => {}); await wait(() => $("woQty")); $("woDate").value = ""; await writeOff(1);
    clear(); $("woDate").value = w.eval("localToday_()"); await writeOff(1);
    ok("no date the first time and today's the second: the same day", ALREADY.test(toasts()) && !/entered this time/.test(toasts()));
    ok("…and another day is named as not saved", /It's on file for 10\/15\/2026\. The date entered this time wasn't saved/.test(other));
    await db.setLocaleSettings(d1, { timeZone: "UTC" }); w.eval('adminTimeZone = "UTC"');
  }

  await w.renderTransfers($("app"));
  await wait(() => typeof w.transferWriteOff_ === "function");
  const writeOffT = async (v) => { w.transferWriteOff_(crest); await wait(() => $("twQty")); put($("twQty"), v); $("twOk").click(); await wait(() => !$("twQty")); await rest(); };
  await story("Write off (a transfer)", "writeOffTransfers", stock.transfers, -1, writeOffT, toasts);

  console.log("=== Two presses on their way at once ===");
  {
    // The window closes at once, so it can be pressed again while the first is on its way. hold(): the next write-off waits
    // for its answer until letGo("ok" or "lost"), though it reaches the server at once.
    const hold = () => { let letGo; const how = new Promise(r => { letGo = r; }); w.fetch = async (url, init) => {
      if (!init || JSON.parse(init.body).action !== "writeOffTransfers") return real(url, init);
      w.fetch = real;
      const answer = await real(url, init), h = await how;
      return h === "ok" ? answer : offline();
    }; return letGo; };
    const press = async (held = 0) => { w.transferWriteOff_(crest); await wait(() => $("twQty")); put($("twQty"), 3); $("twOk").click(); await wait(() => !$("twQty")); await settled(held); };
    const now = stock.transfers, log = () => audits("transfer.writeoff"), PROMISE = /it won't be recorded twice/;
    let at = now(), n = log(), letGo = hold();
    clear(); await press(1); await press(1);
    ok("the second is answered first: already recorded", now() === at - 3 && ALREADY.test(toasts()));
    clear(); letGo("lost"); await settled();
    ok("…then the first's answer is lost: it is known to be recorded, so nothing is promised", ALREADY.test(toasts()) && !PROMISE.test(toasts()) && now() === at - 3 && log() === n + 1);
    clear(); await press();
    ok("…and three more, as it says, are three more", now() === at - 6 && !ALREADY.test(toasts()));

    at = now(); n = log(); letGo = hold();
    clear(); await press(1); next("writeOffTransfers", "lost"); await press(1);
    ok("the second's answer is lost while the first is on its way: pressing again is promised to be safe", PROMISE.test(toasts()) && now() === at - 3);
    clear(); letGo("ok"); await settled(); await press();
    ok("…the first is answered, and the promise holds", now() === at - 3 && ALREADY.test(toasts()) && log() === n + 1);

    at = now(); n = log(); letGo = hold();
    clear(); await press(1);
    { const first = letGo; letGo = hold(); await press(2); first("lost"); await settled(1); }
    clear(); letGo("ok"); await settled();
    ok("the first's answer is lost, then the second is answered: it says the next one may be taken for the same again", ALREADY.test(toasts()) && /You may see this message once more/.test(toasts()) && now() === at - 3);
    clear(); await press();
    ok("…as it then is, and that answer's promise holds as well", now() === at - 3 && /enter it once more/.test(toasts()));
    clear(); await press();
    ok("…the one after that is another one", now() === at - 6 && !ALREADY.test(toasts()) && log() === n + 2);

    at = now(); n = log(); letGo = hold();
    clear(); await press(1);
    w.fetch = async (url, init) => { if (!init || JSON.parse(init.body).action !== "writeOffTransfers") return real(url, init); w.fetch = real; return { ok: false, status: 409, json: async () => ({ status: "error", message: "Not now" }) }; };
    await press(1); letGo("lost"); await settled();
    clear(); await press();
    ok("the second refused while the first is on its way, and the first's answer lost: the next is still the same one", now() === at - 3 && ALREADY.test(toasts()) && log() === n + 1);
    clear();
  }

  console.log("=== Count stock: its own Write off… ===");
  for (const [kind, action, now, key] of [["blanks", "writeOffBlanks", stock.blanks, `${cap}|Navy|M`], ["transfers", "writeOffTransfers", stock.transfers, String(crest)]]) {
    clear();
    const at = now(), lists = () => sent.filter(x => /^getBlanks$|^listTransfers$|^get(Blank|Transfer)StockCount$/.test(x.action)).length;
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
