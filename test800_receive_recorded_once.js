// A received blank order or transfer sheet is recorded once however often its button is pressed after an answer was lost, and
// never as a mix of two: with a count changed from 10 to 12 after a lost answer, the sheet's second row of 2 used to be added
// to the 10 already on file, a blank order said 12 was recorded when it was 10, and a sheet without an invoice number was
// received twice from a window opened anew. First the API (the key: migrations/0107), then the real page
// (testlib/stock-page.js). Every name is invented.
process.env.TZ = process.env.TZ || "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

let ended = false;   // a page that waits for an answer nobody gives would end the test early, looking as if it passed
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S, T = "2026-11-02", LINE = { color: "Navy", size: "M" };
  d1._raw.exec(`DELETE FROM ready_to_ship; DELETE FROM product_blank_links; DELETE FROM blanks;
    INSERT OR IGNORE INTO expense_categories (id, name, deductionType, createdAt, updatedAt) VALUES (991, 'Example testing', 'deductible', 't', 't'), (992, 'Example scrap', 'deductible', 't', 't');
    INSERT INTO accounts (id, name, type, active, openingBalanceCents, openingDate, createdAt, updatedAt) VALUES (981, 'Example checking', 'checking', 1, 0, '2026-01-01', 't', 't'), (982, 'Example card', 'credit_card', 1, 0, '2026-01-01', 't', 't');`);
  for (const v of ["Sample Supply", "Other Supply"]) await db.ensureVendor(d1, v, { forBlanks: true });
  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true }), one = (sql, ...b) => d1.q(sql, ...b)[0];
  const blank = async (name) => (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", colors: [{ color: "Navy", images: [], sizes: [{ size: "M", purchasePrice: 0, quantity: 0 }, { size: "L", purchasePrice: 0, quantity: 0 }] }] })).id;
  const cap = await blank("Alpha cap"), tee = await blank("Beta tee"), crest = await db.createTransfer(d1, { name: "Crest" }), sleeve = await db.createTransfer(d1, { name: "Sleeve" });
  const { wrong } = require("./testlib/stock-books")(S), n = (t, w = "1=1") => one(`SELECT COUNT(*) n FROM ${t} WHERE ${w}`).n;
  const blanks = () => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId IN (?, ?) ORDER BY blankId, size", cap, tee).map(r => r.q).join(), sheets = () => d1.q("SELECT quantity q FROM transfers WHERE id IN (?, ?) ORDER BY id", crest, sleeve).map(r => r.q).join();
  // Everything a receive writes: any of it changing is seen.
  const books = () => JSON.stringify([blanks(), sheets(), ...["inventory_movements", "transfer_movements"].map(t => d1.q(`SELECT id, qtyDelta, unitCostCents, voidedAt FROM ${t}`)), ...["expenses", "owner_transactions"].map(t => d1.q(`SELECT id, amountCents, deletedAt FROM ${t}`)),
    n("audit_log", "action IN ('inventory.received', 'inventory.order_received', 'transfer.received')")]);
  const order = (x = {}) => ({ action: "receiveBlankOrder", receivedAt: T, accountId: 981, vendor: "Sample Supply", vendorRef: "", groups: [{ blankId: cap, lines: [{ ...LINE, qty: 10, total: 41 }, { ...LINE, size: "L", qty: 4, total: 20 }] }, { blankId: tee, lines: [{ ...LINE, qty: 3, total: 9 }] }],
    extraCost: 7, rdAmount: 20, rdCategoryId: 991, personalAmount: 15, vendorChargedTax: false, ...x });
  const sheet = (x = {}) => ({ action: "receiveTransferSheet", receivedAt: T, accountId: 981, vendor: "Sample Supply", vendorRef: "", total: 100.01, rows: [{ transferId: crest, count: 10, pctOfSheet: 50 }, { transferId: sleeve, count: 7, pctOfSheet: 30 }],
    writeoff: { pct: 12, description: "Misprints", categoryId: 991 }, personal: { pct: 8, description: "A gift" }, ...x });
  const single = (x = {}) => ({ action: "receiveBlanks", receivedAt: T, accountId: 981, vendor: "Sample Supply", vendorRef: "", blankId: cap, lines: [{ ...LINE, qty: 6, unitCost: 4 }, { ...LINE, size: "L", qty: 2, unitCost: 5 }], ...x });
  const lines = (...q) => q.map((qty, i) => ({ ...LINE, size: i ? "L" : "M", qty, unitCost: 4 + i })), rows = (...c) => c.map(([transferId, count, pctOfSheet]) => ({ transferId, count, pctOfSheet }));
  const groups = (q, cost = 41) => [{ blankId: cap, lines: [{ ...LINE, qty: q, total: cost }, { ...LINE, size: "L", qty: 4, total: 20 }] }, { blankId: tee, lines: [{ ...LINE, qty: 3, total: 9 }] }];
  // Each kind: a receive, and what may be changed in it, by the word the answer names it with.
  const kinds = {
    "A blank order": [order, { pieces: [{ groups: groups(12) }, { groups: groups(8) }, { groups: groups(10).slice(0, 1) }, { groups: [...groups(10), { blankId: tee, lines: [{ ...LINE, size: "L", qty: 1, total: 3 }] }] }, { groups: [] }], cost: [{ groups: groups(10, 45) }, { extraCost: 9 }],
      date: [{ receivedAt: "2026-11-03" }], vendor: [{ vendor: "Other Supply" }], "invoice number": [{ vendorRef: "A-1" }], "paid from": [{ accountId: 982 }], "sales tax": [{ vendorChargedTax: true }], "R&D / testing part": [{ rdCategoryId: 992 }], "personal part": [{ personalAmount: 0, extraCost: 5.62 }] }],
    "A transfer sheet": [sheet, { pieces: [{ rows: rows([crest, 12, 50], [sleeve, 7, 30]) }, { rows: rows([crest, 10, 80]) }, { rows: rows([crest, 10, 50], [sleeve, 7, 20], [sleeve, 2, 10]) }], cost: [{ total: 120 }, { rows: rows([crest, 10, 40], [sleeve, 7, 40]) }],
      date: [{ receivedAt: "2026-11-03" }], vendor: [{ vendor: "Other Supply" }], "invoice number": [{ vendorRef: "A-1" }], "paid from": [{ accountId: 982 }, { accountId: null, paidPersonally: true }], "written-off part": [{ writeoff: { pct: 12, description: "Scrap", categoryId: 991 } }, { writeoff: { pct: 12, description: "Misprints", categoryId: 992 } }],
      "personal part": [{ personal: { pct: 8, description: "Another gift" } }] }],
    "One blank": [single, { pieces: [{ lines: lines(8, 2) }, { lines: lines(6) }], cost: [{ extraCost: 8 }], date: [{ receivedAt: "2026-11-03" }], vendor: [{ vendor: "Other Supply" }] }],
  };

  // Requests at the very same moment: each has looked and found nothing on file before any of them writes.
  const together = async (bodies) => {
    const own = Object.getOwnPropertyDescriptor(d1, "batch"), batch = d1.batch; let seen = 0, go; const all = new Promise(r => { go = r; });
    d1.batch = async (stmts) => {
      const r = await batch.call(d1, stmts);
      if (seen < bodies.length && stmts.length === 3 && r.every(x => !(x.results || []).length && !(x.meta && x.meta.changes))) { if (++seen === bodies.length) go(); await all; }
      return r;
    };
    const late = setTimeout(() => go(), 20000);
    try { const out = await Promise.all(bodies.map(act)); if (seen !== bodies.length) ok("the requests met", false); return out; } finally { clearTimeout(late); if (own) Object.defineProperty(d1, "batch", own); else delete d1.batch; }
  };

  console.log("=== The API: one receive per key ===");
  let id = 0;
  for (const [name, [body, changes]] of Object.entries(kinds)) {
    const requestId = "receive-key-" + ++id, at = books();
    const first = await act({ ...body(), requestId }), once = books(), again = await act({ ...body(), requestId });
    ok(`${name}: sent twice with one key, it is recorded once, and the second answer says so`, first.status === 200 && !first.body.already && at !== once && again.status === 200 && !!again.body.already && again.body.already.voided === false && books() === once);
    ok("…also with the receipt uploaded again, when it had one", await (async () => {
      const k = requestId + "-r", r = (c) => ({ receiptKey: `receipts/2026/${c.repeat(32)}.pdf`, receiptName: "invoice.pdf" }), a = await act({ ...body(r("a")), requestId: k }), b4 = books(), b = await act({ ...body(r("b")), requestId: k });
      return a.status === 200 && b.status === 200 && (!!b.body.already || name === "One blank") && books() === b4; })());
    const now = books();
    for (const [word, list] of Object.entries(changes)) for (const x of list) {
      const r = await act({ ...body(x), requestId });
      ok(`…another ${word} (${JSON.stringify(x).slice(0, 60)}): refused, naming it, and nothing is written`, r.status === 409 && r.body.code === "earlierReceive" && r.body.voided === false && new RegExp(`isn't the same as what is on file \\(([^)]*, )?${word.replace(/[/&]/g, "\\$&")}[,)]`).test(r.body.message) && books() === now);
      if (r.status !== 409) console.error(r.status, JSON.stringify(r.body).slice(0, 300));
    }
    ok("…the refusal says what is on file", /An earlier press was recorded: \d+ pieces, dated Nov 2, 2026\./.test((await act({ ...body(Object.values(changes)[0][0]), requestId })).body.message));
    const same = await together([1, 2, 3].map(() => ({ ...body(), requestId: requestId + "-c" })));
    ok("…three at the same moment: one is recorded", same.every(r => r.status === 200) && same.filter(r => r.body.already).length === 2);
    const b4 = name === "A transfer sheet" ? sheets() : blanks(), mixed = await together([0, 1].map(i => ({ ...body(i ? Object.values(changes)[0][0] : {}), requestId: requestId + "-d" })));
    ok("…two with other numbers at the same moment: one of them is recorded, whole", mixed.filter(r => r.status === 200).length === 1 && mixed.filter(r => r.status === 409 && r.body.code === "earlierReceive").length === 1);
    const after = name === "A transfer sheet" ? sheets() : blanks(), pair = await act({ ...body(mixed[0].status === 200 ? {} : Object.values(changes)[0][0]), requestId: requestId + "-e" });
    const diff = (a, b) => a.split(",").map((v, i) => b.split(",")[i] - v).join();
    ok("…as that one on its own", pair.status === 200 && diff(b4, after) === diff(after, name === "A transfer sheet" ? sheets() : blanks()));
  }
  ok("another key of the page in doubt: the same content is found under it, and something else is refused, naming it", await (async () => {
    const was = "receive-key-doubt-1", a = await act({ ...sheet(), requestId: was }), b = books(), x = { requestId: "receive-key-doubt-2", otherRequestIds: ["receive-key-doubt-0", was, "bad", 7] }, c = await act({ ...sheet(), ...x }), f = await act({ ...sheet({ total: 120 }), ...x });
    return a.status === 200 && c.status === 200 && c.body.already.id === was && f.status === 409 && f.body.code === "earlierReceive" && f.body.earlierId === was && books() === b; })());
  ok("rows in another order are the same receive", await (async () => {
    const k = "receive-key-order", a = await act({ ...sheet({ total: 100, writeoff: undefined, personal: undefined, rows: rows([crest, 10, 50], [sleeve, 10, 50]) }), requestId: k }), b = await act({ ...sheet({ total: 100, writeoff: undefined, personal: undefined, rows: rows([sleeve, 10, 50], [crest, 10, 50]) }), requestId: k });
    return a.status === 200 && b.status === 200 && !!b.body.already; })());
  ok("an order that is all R&D: recorded once, and another amount is refused", await (async () => {
    const k = "receive-key-rd", b = (x) => ({ ...order({ groups: [], extraCost: 0, personalAmount: 0, rdAmount: x }), requestId: k }), e = n("expenses"), a = await act(b(20)), c = await act(b(20)), f = await act(b(30)), g = await act({ ...order(), requestId: k });
    return a.status === 200 && !!c.body.already && f.status === 409 && /R&D/.test(f.body.message) && g.status === 409 && n("expenses") === e + 1; })());
  ok("…and with the receipt added, which an order with no blanks keeps on the expense", await (async () => {
    const r = await act({ ...order({ groups: [], extraCost: 0, personalAmount: 0, rdAmount: 20, receiptKey: `receipts/2026/${"c".repeat(32)}.pdf`, receiptName: "invoice.pdf" }), requestId: "receive-key-rd" }); return r.status === 409 && /\(receipt\)/.test(r.body.message) && /its expense \(Expenses\) has to be deleted and the order received again/.test(r.body.message); })());
  ok("without a key (a script) each is recorded, as before", await (async () => { const q = sheets(); await act(sheet()); await act(sheet()); return sheets() === q.split(",").map((v, i) => Number(v) + [20, 14][i]).join(); })());

  console.log("\n=== Voided, edited, or its month closed in between ===");
  {
    const voidAll = async (table, action, key) => { for (const r of d1.q(`SELECT id FROM ${table} WHERE requestKey LIKE ? AND voidedAt IS NULL`, `%${key}%`)) { const v = await act({ action, movementId: r.id, reason: "Entered by mistake" }); if (v.status !== 200) console.error(v.status, v.body.message); } };
    const plain = (x = {}) => sheet({ writeoff: undefined, personal: undefined, rows: rows([crest, 10, 50], [sleeve, 7, 50]), ...x });
    await act({ ...plain(), requestId: "receive-key-void" }); await voidAll("transfer_movements", "voidTransferMovement", "receive-key-void");
    const b = books(), same = await act({ ...plain(), requestId: "receive-key-void" }), other = await act({ ...plain({ total: 50 }), requestId: "receive-key-void" });
    ok("a sheet voided since: pressing again says so, and brings nothing back", same.status === 200 && same.body.already.voided === true && books() === b);
    ok("…and another one is refused as voided, so the page may record it with a new key", other.status === 409 && other.body.code === "earlierReceive" && other.body.voided === true && books() === b);
    const e = await act({ ...plain(), requestId: "receive-key-edit" }), ed = await act({ ...plain({ rows: rows([crest, 12, 50], [sleeve, 7, 50]) }), action: "editTransferSheet", movementId: e.body.ids[0] }), b2 = books(), re = await act({ ...plain(), requestId: "receive-key-edit" });
    ok("a sheet edited since: pressing again leaves the edit as it is, and says so", ed.status === 200 && re.status === 200 && re.body.already.edited === true && re.body.already.voided === false && books() === b2);
    const as = await act({ ...plain({ rows: rows([crest, 12, 50], [sleeve, 7, 50]) }), requestId: "receive-key-edit" }), third = await act({ ...plain({ rows: rows([crest, 13, 50], [sleeve, 7, 50]) }), requestId: "receive-key-edit" });
    ok("…what it was edited to is the same sheet as well, and a third number isn't", as.status === 200 && as.body.already.edited === true && third.status === 409 && /19 pieces/.test(third.body.message) && books() === b2);
    const g = await act({ ...sheet(), requestId: "receive-key-less" }), ge = await act({ ...sheet({ writeoff: undefined, personal: undefined, rows: rows([crest, 10, 60], [sleeve, 7, 40]) }), action: "editTransferSheet", movementId: g.body.ids[0] }), gs = await act({ ...sheet(), requestId: "receive-key-less" });
    ok("…an edit that takes its parts away is an edit, not a void", ge.status === 200 && gs.status === 200 && gs.body.already.edited === true && gs.body.already.voided === false);
    // Voiding the blanks in History leaves the order's expense and draw.
    await act({ ...order(), requestId: "receive-key-left" }); const said = (await act({ ...order({ groups: groups(12) }), requestId: "receive-key-left" })).body.message;
    await voidAll("inventory_movements", "voidInventoryMovement", "receive-key-left");
    const left = await act({ ...order({ groups: groups(12) }), requestId: "receive-key-left" }), grp = one("SELECT receiptGroup g FROM inventory_movements WHERE requestKey LIKE '%receive-key-left%' LIMIT 1").g;
    ok("an order's expense and draw: the refusal says to delete them too", /it has to be voided in History, its expense \(Expenses\) and owner draw \(Accounts & money\) deleted, and received again/.test(said));
    ok("…and once the blanks are voided, that they are still on file and would count twice", left.status === 409 && left.body.voided === false && /Its stock has been voided since, but its expense \(Expenses\) and owner draw \(Accounts & money\) are still on file/.test(left.body.message) && /they count twice/.test(left.body.message));
    const leftToo = await act({ ...order(), requestId: "receive-key-left" });
    ok("…also when the same order is pressed again", leftToo.status === 200 && /^Its stock has been voided since, but its expense \(Expenses\) and owner draw/.test(leftToo.body.already.left));
    { const k = "receive-key-nostock", b = (x) => ({ ...order({ groups: [], extraCost: 0, rdAmount: x }), requestId: k }); await act(b(20));
      await act({ action: "deleteExpense", expenseId: one("SELECT MAX(id) id FROM expenses").id }); const r = await act(b(30));
      ok("an order without stock: nothing is said of stock", r.status === 409 && /Part of it has been deleted since/.test(r.body.message) && /its owner draw \(Accounts & money\) has to be deleted/.test(r.body.message) && !/stock|voided/i.test(r.body.message)); }
    await act({ action: "deleteExpense", expenseId: one("SELECT id FROM expenses WHERE receiptGroup = ?", grp).id }); await act({ action: "deleteMoneyEntry", kind: "owner", id: one("SELECT id FROM owner_transactions WHERE receiptGroup = ?", grp).id });
    ok("…with those deleted it is voided, and can be received anew", (await act({ ...order({ groups: groups(12) }), requestId: "receive-key-left" })).body.voided === true);
    const p = await act({ ...sheet(), requestId: "receive-key-parts" }), pe = await act({ ...sheet({ personal: { pct: 8, description: "Two gifts" } }), action: "editTransferSheet", movementId: p.body.ids[0] }), b4 = books(), pr = await act({ ...sheet(), requestId: "receive-key-parts" });
    ok("…also when a part of it that isn't stock was edited", pe.status === 200 && pr.status === 200 && pr.body.already.edited === true && books() === b4);
    for (const [name, [body, changes]] of Object.entries(kinds)) await act({ ...body({ receivedAt: "2026-10-05" }), requestId: "receive-key-shut-" + name.length });
    const shut = await act({ action: "closePeriod", month: "2026-10" }), b3 = books();
    for (const [name, [body, changes]] of Object.entries(kinds)) {
      const requestId = "receive-key-shut-" + name.length, x = { receivedAt: "2026-10-05" }, a = await act({ ...body(x), requestId }), c = await act({ ...body({ ...Object.values(changes)[0][0], ...x }), requestId }), f = await act({ ...body(x), requestId: requestId + "-new" }), g = await act(body(x));
      ok(`${name}, its month closed in between: already recorded, and anything else is refused`, shut.status === 200 && a.status === 200 && !!a.body.already && c.status === 409 && f.status === 409 && /is closed/.test(f.body.message) && g.status === 409 && /is closed/.test(g.body.message) && books() === b3);
    }
    await act({ action: "reopenPeriod", month: "2026-10" });
  }
  { const w = await wrong({ averages: false }); ok("the books agree with the stock throughout", !w.length); if (w.length) console.error(w); }

  console.log("\n=== The page ===");
  const { w, d, wait, settled, answer } = await require("./testlib/stock-page")(S);
  const $ = (id) => d.getElementById(id), put = (el, v) => { el.value = v; el.dispatchEvent(new w.Event("input", { bubbles: true })); el.dispatchEvent(new w.Event("change", { bubbles: true })); };
  const toasts = () => [...d.querySelectorAll(".toast, [class*=toast], #toast")].map(t => t.textContent).join(" | ");
  const told = []; w.eval("window.__toast = showToast; showToast = (m, e) => { window.__told(m); return window.__toast(m, e); };"); w.__told = (m) => told.push(String(m));
  const asked = []; let yes = false; answer((t) => { asked.push(t); return yes; });
  const MAYBE = /The answer didn't come back.*choose (Receive|Record order) again with the same numbers, without reloading the page: it won't be recorded twice/, ALREADY = /already recorded the first time, so it wasn't recorded again/;
  // plan: [action, how, how many of its requests to let through first]. how: "lost" (recorded, no answer), "cut" (recorded, its answer breaks off), "down" (never gets there), "held" (recorded, no answer, and that known only when held() is called), "late" (no answer, and it gets there when go() is called).
  const real = w.fetch; let plan = null, late = null, held = null;
  w.fetch = async (url, init) => {
    const b = JSON.parse(init.body); if (!plan || b.action !== plan[0] || plan[2]-- > 0) return real(url, init);
    const how = plan[1]; plan = null;
    if (how === "held") { await (await real(url, init)).json(); await new Promise(r => { held = r; }); throw new TypeError("Failed to fetch"); }
    if (how === "late") { late = () => real(url, init); throw new TypeError("Failed to fetch"); }
    if (how !== "down") { const r = await real(url, init); if (how === "cut") return { ok: true, status: 200, json: async () => { throw new SyntaxError("cut off"); } }; await r.json(); }
    throw new TypeError("Failed to fetch");
  };
  const anew = () => w.eval("_receiveKeys.length = 0");   // as a page just loaded: what one story left in doubt isn't part of the next
  const shutAll = async () => { d.querySelectorAll(".admin-modal").forEach(x => x.remove()); await settled(); };
  const list = [{ id: crest, name: "Crest" }, { id: sleeve, name: "Sleeve" }];
  const ui = {
    "The transfer sheet": { action: "receiveTransferSheet", stock: () => Number(sheets().split(",")[0]), err: () => $("trErr").textContent, save: () => $("trSave").click(),
      open: async (waiting = 0) => { w.showTransferSheetModal_(list, () => {}); await settled(waiting); const r = d.querySelector(".trRow"); put(r.querySelector(".trItem"), String(crest)); put(r.querySelector(".trPct"), "100"); put($("trTotal"), "100.01"); put($("trDate"), T); if (![...$("trPaid").options].some(o => o.value === "981")) console.error("no account to pay from"); put($("trPaid"), "981"); },
      count: (q) => put(d.querySelector(".trCount"), String(q)), ref: (v) => put($("trRef"), v) },
    "The blank order": { action: "receiveBlankOrder", stock: () => Number(one("SELECT quantity q FROM blank_sizes WHERE blankId = ? AND size = 'M'", cap).q), err: () => $("roError").textContent, save: () => $("roSave").click(),
      open: async (waiting = 0) => { w.showReceiveOrderModal(() => {}); await settled(waiting); put(d.querySelector(".rcc-blank"), String(cap)); await settled(waiting); put($("roDate"), T); put($("roPaidFrom"), "981"); },
      count: (q) => { const i = [...d.querySelectorAll(".rcc-qty")].find(x => x.dataset.size === "M"); put(i, String(q)); put(d.querySelector(`.rcc-cost[data-i="${i.dataset.i}"]`), "41"); }, ref: (v) => put($("rccRef"), v) },
  };
  for (const [name, u] of Object.entries(ui)) {
    const press = async (q, how, after = 0) => { if (q != null) u.count(q); if (how) plan = [u.action, how, after]; told.length = asked.length = 0; u.save(); await settled(); };
    const shut = () => !d.querySelector("#trSave, #roSave");
    await u.open(); let at = u.stock();
    await press(10, "lost");
    ok(`${name}, received and the answer lost: it says it may be recorded, and to press again`, u.stock() === at + 10 && !shut() && MAYBE.test(u.err()));
    if (!MAYBE.test(u.err())) console.error(u.err());
    await press(10, "down"); ok("…the next answer lost as well: the same", u.stock() === at + 10 && MAYBE.test(u.err()));
    await press(10); ok("…pressed again: recorded once, and it says so", u.stock() === at + 10 && shut() && told.some(t => ALREADY.test(t)) && !asked.length);
    await shutAll(); await u.open(); await press(10);
    ok("…the same once more is another delivery", u.stock() === at + 20 && shut() && !told.some(t => ALREADY.test(t)) && !asked.length);

    anew(); at = u.stock(); await shutAll(); await u.open(); await press(10, "lost"); yes = false; await press(12);
    ok("10 changed to 12 after a lost answer: it asks, and No records nothing", u.stock() === at + 10 && asked.length === 1 && /An earlier press was recorded: 10 pieces/.test(asked[0]) && /isn't the same as what is on file \(pieces/.test(u.err()) && !shut());
    await press(12); ok("…asked again the next time", u.stock() === at + 10 && asked.length === 1);
    yes = true; await press(12); ok("…and another delivery is recorded when they say it is one, whole", u.stock() === at + 22 && shut() && asked.length === 1);
    await shutAll(); await u.open(); await press(12); ok("…after which the next one is nothing special", u.stock() === at + 34 && !asked.length && shut());

    anew(); at = u.stock(); await shutAll(); await u.open(); await press(10, "lost"); await shutAll(); await u.open(); await press(10);
    ok("no invoice number, the window closed and opened again after a lost answer: still once", u.stock() === at + 10 && shut() && told.some(t => ALREADY.test(t)));
    anew(); at = u.stock(); await shutAll(); await u.open(); await press(10, "lost"); await shutAll(); await u.open(); yes = true; await press(5, "lost", 1);
    ok("another delivery in the new window, its answer lost too", u.stock() === at + 15 && asked.length === 1 && MAYBE.test(u.err()));
    await press(5); ok("…pressed again: once", u.stock() === at + 15 && shut() && told.some(t => ALREADY.test(t)) && !asked.length);

    anew(); at = u.stock(); await shutAll(); await u.open(); await press(10, "down"); await press(12);
    ok("the first press never got there: the changed number is simply recorded", u.stock() === at + 12 && shut() && !asked.length && !told.some(t => ALREADY.test(t)));
    anew(); at = u.stock(); await shutAll(); await u.open(); await press(10, "late"); await press(12); await (await late()).json(); await settled();
    ok("the first press gets there after the second: only the second is recorded", u.stock() === at + 12);
    anew(); at = u.stock(); await shutAll(); await u.open(); u.count(10); plan = [u.action, "held", 0]; u.save(); await settled(1);
    d.querySelectorAll(".admin-modal").forEach(x => x.remove()); await u.open(1); u.count(10); told.length = 0; u.save(); await settled(1);
    ok("two windows, the first still waiting: the second finds it recorded", u.stock() === at + 10 && shut() && told.some(t => ALREADY.test(t)));
    told.length = 0; held(); await settled(); ok("…and the first, its answer lost, is told the same", told.some(t => ALREADY.test(t)) && !told.some(t => MAYBE.test(t)));
    await u.open(); await press(10); ok("…and the next is another delivery", u.stock() === at + 20 && !told.some(t => ALREADY.test(t)));
    anew(); at = u.stock(); await shutAll(); await u.open(); await press(10, "cut"); await press(10);
    ok("an answer that breaks off is as good as lost", u.stock() === at + 10 && shut() && told.some(t => ALREADY.test(t)));

    anew(); at = u.stock(); await shutAll(); await u.open(); u.ref("INV-" + name.length); await press(10, "lost"); await press(10);
    ok("with an invoice number: no question about it, just already recorded", u.stock() === at + 10 && shut() && !asked.length);
    await shutAll(); await u.open(); u.ref("INV-" + name.length); yes = false; await press(10);
    ok("…and the same invoice another time is still asked about", u.stock() === at + 10 && asked.length === 1 && /was already received/.test(asked[0]) && !shut());
    yes = true; await press(10, "lost", 1); ok("…and another delivery of it is recorded, its answer lost", asked.length === 1 && u.stock() === at + 20 && MAYBE.test(u.err()));
    await press(10); ok("…pressed again: once", u.stock() === at + 20 && shut() && !asked.length);
    await u.open(); u.count(10); await press(3, "lost"); await press(4, "lost"); ok("the refusal's answer lost: still only the first is on file", u.stock() === at + 23 && MAYBE.test(u.err())); yes = false; await press(4); ok("…and it asks", asked.length === 1 && u.stock() === at + 23); yes = true; await press(3); ok("…and the first number again is the first receive", !asked.length && u.stock() === at + 23 && told.some(t => ALREADY.test(t)));
    await shutAll();

    // What was entered when its answer was lost is the same receive, whatever was received in between.
    await u.open(); at = u.stock(); yes = true; await press(10, "lost"); await shutAll(); await u.open(); await press(5); await shutAll(); await u.open(); await press(10);
    ok("10 lost, 5 received as another delivery, and 10 again to make sure: 15", u.stock() === at + 15 && !asked.length && told.some(t => ALREADY.test(t)));
    // …also when something beside the pieces is left out this time: the order total (only a check), or the cost is another one.
    anew(); await shutAll(); await u.open(); at = u.stock(); if ($("roTotal")) put($("roTotal"), "41"); await press(10, "lost"); await shutAll(); await u.open(); if ($("roTotal")) put($("roTotal"), ""); await press(5); await shutAll(); await u.open(); await press(10);
    ok("…the order total left out the second time: still the same", u.stock() === at + 15 && !asked.length && told.some(t => ALREADY.test(t)));
    anew(); await shutAll(); await u.open(); at = u.stock(); await press(10, "lost"); await shutAll(); await u.open(); await press(5); await shutAll(); await u.open(); u.ref("X-" + name.length); yes = false; await press(10);
    const first = asked.slice(); await press(10); const second = asked.slice(); yes = true; await shutAll(); await u.open(); await press(10);
    ok("…an invoice number given the second time: asked, as often as it is pressed, and without it it is the same", u.stock() === at + 15 && first.length === 1 && second.length === 1 && !asked.length && told.some(t => ALREADY.test(t)));
    anew(); await shutAll(); await u.open(); at = u.stock(); await press(10, "lost"); await shutAll(); await u.open(); u.ref("Y1-" + name.length); await press(10); const once = asked.length; await shutAll(); await u.open(); u.ref("Y2-" + name.length); await press(10);
    ok("…another delivery of the same pieces is asked about once, not each time after", once === 1 && !asked.length && u.stock() === at + 30 && shut());
    await shutAll(); anew(); await u.open(); await press(10, "lost"); await shutAll(); await u.open(); at = u.stock() - 10; await press(7, "lost", 1); await shutAll(); await u.open(); await press(10);
    ok("…two in doubt: the first again is the first", u.stock() === at + 17 && told.some(t => ALREADY.test(t)));
    await shutAll(); await u.open(); await press(7); ok("…and the second the second", u.stock() === at + 17 && told.some(t => ALREADY.test(t)) && !asked.length);
    await shutAll(); await u.open(); await press(7); ok("…after which each is another delivery", u.stock() === at + 24 && !asked.length && shut());
    await shutAll();

    anew(); at = u.stock(); yes = true; await u.open(); await press(10, "lost"); await press(12, "lost"); await press(12); await shutAll(); await u.open(); await press(12);
    ok("the refusal's answer lost, then recorded as another delivery: the next one is asked about nothing", u.stock() === at + 34 && shut() && !asked.length && !told.some(t => ALREADY.test(t)));
    await shutAll();

    // Two in doubt and a changed number: it is asked about both, not only the newer one.
    anew(); at = u.stock(); await u.open(); await press(10, "lost"); await shutAll(); await u.open(); u.count(5); plan = [u.action, "held", 1]; u.save(); await settled(1);
    d.querySelectorAll(".admin-modal").forEach(x => x.remove()); await u.open(1); u.count(10); plan = [u.action, "lost", 0]; u.save(); await settled(1);
    asked.length = 0; u.count(12); yes = true; answer((t) => { asked.push(t); return /: 5 pieces/.test(t); }); u.save(); await settled(1);
    ok("two in doubt, and the first changed: asked about each, and nothing more is recorded on No", asked.length === 2 && /: 5 pieces/.test(asked[0]) && /: 10 pieces/.test(asked[1]) && u.stock() === at + 15 && !shut());
    held(); await settled(); answer((t) => { asked.push(t); return yes; }); await shutAll(); anew();
    // …also when the newer one never got there: there is nothing on file under its key, and the older one is asked about all the same.
    at = u.stock(); await u.open(); await press(10, "lost"); await shutAll(); await u.open(); await press(5, "down", 1); await shutAll(); await u.open(); await press(10, "lost"); yes = false; await press(12);
    ok("…and about the older one when the newer never got there", asked.length === 1 && /: 10 pieces/.test(asked[0]) && u.stock() === at + 10 && !shut());
    await shutAll(); await u.open(); yes = true; await press(5); ok("…the newer one is then recorded, once", u.stock() === at + 15 && asked.length === 1 && shut());
    await shutAll(); anew();

    // Voided in History between the two presses: there is nothing left to ask about.
    await u.open(); at = u.stock(); await press(10, "lost");
    const [t, a] = u.action === "receiveTransferSheet" ? ["transfer_movements", "voidTransferMovement"] : ["inventory_movements", "voidInventoryMovement"], top = one(`SELECT receiptGroup g FROM ${t} ORDER BY id DESC LIMIT 1`).g;
    for (const r of d1.q(`SELECT id FROM ${t} WHERE receiptGroup = ? AND voidedAt IS NULL`, top)) await act({ action: a, movementId: r.id, reason: "Wrong count" });
    ok("the first one is voided", u.stock() === at);
    await press(12); ok("…then the changed number is recorded without a question", u.stock() === at + 12 && shut() && !asked.length);
    await shutAll();
  }
  { // Found under another key than the one sent: that one is settled, and the one sent stays in doubt.
    anew(); const b = sheet({ total: 77 }); await act({ ...b, requestId: "receive-key-page-1" }); w.__b = JSON.stringify(b);
    w.eval('for (const [id, lost] of [["receive-key-page-1", []], ["receive-key-page-2", ["something else"]]]) _receiveKeys.push({ kind: "receiveTransferSheet", id, known: false, filed: "", lost: new Map(lost.map(x => [x, x])) });');
    const q = sheets(), r = await w.eval('receiveKeyed_("Receive", JSON.parse(window.__b))'), left = w.eval('JSON.stringify(_receiveKeys.map(k => [k.id, k.known, [...k.lost.keys()]]))');
    ok("found under another key in doubt: that key is done with, the other stays", !!r.already && sheets() === q && left === '[["receive-key-page-2",false,["something else"]]]');
    anew();
  }
  { const x = await wrong({ averages: false }); ok("the books agree with the stock at the end", !x.length); if (x.length) console.error(x); }
  ended = true;
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
