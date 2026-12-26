// An open board gets only the cards of orders that changed (migrations/0141). Random changes to everything a card is
// made of: after each, the cards kept up from the changes must be exactly those of a full read.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createD1 } = require("./testlib/d1-shim");
const { countD1 } = require("./testlib/query-count");
const { ok } = require("./testlib/check");
const { getBoardOrders, blanksInStockIds } = require("./functions/_lib/db.js");

const DAY = 864e5, ago = (days) => new Date(Date.now() - days * DAY).toISOString();
let seed = 20261226;
const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
const pick = (list) => list[rnd(list.length)];
const q = (v) => v == null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`;

async function fresh() {
  const db = countD1(await createD1());
  db.execFile(fs.readFileSync("schema.sql", "utf8"));
  const sql = (s) => db._raw.exec(s);
  sql(`INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('s','s','Shop','t','t'),('z','z','Other','t','t');
    INSERT INTO products(orgId,productId,type,name,createdAt,updatedAt) VALUES('s','tee','shirt','Tee','t','t'),('z','tee','shirt','Tee','t','t');
    INSERT INTO blanks(id,name,createdAt,updatedAt) VALUES(1,'Blank','t','t');
    INSERT INTO blank_sizes(blankId,color,size,quantity) VALUES(1,'','M',6);
    INSERT INTO product_blank_links(orgId,productId,productColor,productSize,blankId,blankColor,blankSize) VALUES('s','tee','','M',1,'','M'),('z','tee','','M',1,'','M');`);
  return { db, sql };
}
// What the page does with an answer (public/admin-board.js applyChanges), on a Map.
function board(db, opts) {
  const S = { cards: new Map(), known: null, kinds: { full: 0, delta: 0, unchanged: 0 } };
  S.poll = async () => {
    const a = await getBoardOrders(db, { poll: true, delta: true, money: true, known: S.known, ...opts });
    S.kinds[a.unchanged ? "unchanged" : a.delta ? "delta" : "full"]++;
    if (a.unchanged) return a;
    if (!a.delta) S.cards.clear();
    for (const id of a.gone || []) S.cards.delete(id);
    for (const o of a.orders) S.cards.set(o.orderId, o);
    if (!a.delta || a.stock) S.inStock = await blanksInStockIds(db);
    S.known = a.snapshot;
    return a;
  };
  S.check = async (why) => {
    const full = await getBoardOrders(db, { money: true, ...opts });
    const by = (list) => Object.fromEntries([...list].map(o => [o.orderId, o]).sort((a, b) => a[0] < b[0] ? -1 : 1));
    assert.deepEqual(by(S.cards.values()), by(full.orders), why);
    if (full.orders.some(o => o.step === "blanksToOrder")) {
      const waiting = (ids) => ids.filter(id => (S.cards.get(id) || {}).step === "blanksToOrder").sort();
      assert.deepEqual(waiting(S.inStock), waiting(await blanksInStockIds(db)), why + " (in stock)");
    }
  };
  return S;
}

(async () => {
  const { db, sql } = await fresh();
  let n = 0, proof = 0;
  const ids = () => db.q("SELECT orderId FROM orders ORDER BY orderId").map(r => r.orderId);
  const items = () => db.q("SELECT id FROM order_items ORDER BY id").map(r => r.id);
  const newOrder = () => {
    const id = "O" + (++n), org = pick(["s", "s", "z"]);
    sql(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,paid,isTest,dueDate) VALUES('${id}','${org}','Pat','','${ago(rnd(40))}',${rnd(2)},${rnd(8) ? 0 : 1},${q(pick([null, "2026-01-05", "2030-01-05"]))})`);
    for (let i = 0; i <= rnd(3); i++) sql(`INSERT INTO order_items(orderId,orgId,productId,name,type,size,qty) VALUES('${id}','${org}','tee','Tee','shirt','M',${1 + rnd(3)})`);
  };
  for (let i = 0; i < 25; i++) newOrder();
  const DATES = ["blankOrderedAt", "blankReceivedAt", "digitizingCompleteAt", "designApprovedAt", "manufacturedAt", "qaPackedAt", "readyForPickupAt", "shippedAt",
    "deliveredAt", "completedAt", "completedAt", "voidedAt"];
  const when = () => pick([null, ago(0.01), ago(5), ago(13), ago(20)]);
  const CHANGES = {
    "a new order": newOrder,
    "a date on an order": () => sql(`UPDATE orders SET ${pick(DATES)} = ${q(when())} WHERE orderId = ${q(pick(ids()))}`),
    "a field on an order": () => sql(`UPDATE orders SET ${pick(["customerName = 'N" + rnd(99) + "'", "paid = 1 - paid", "payOnDelivery = 1 - payOnDelivery", "isTest = 1 - isTest",
      "dueDate = '2026-01-0" + (1 + rnd(8)) + "'", "dueDate = NULL", "rushRequested = 1", "net30 = 1", "poNumber = 'P1'", "shippingCostCents = " + rnd(900)])} WHERE orderId = ${q(pick(ids()))}`),
    "many orders at once": () => sql(`UPDATE orders SET trackingNumber = 'T${rnd(9)}' WHERE orderId IN (${ids().filter(() => rnd(3) === 0).map(q).join(",") || "''"})`),
    "an order deleted": () => sql(`PRAGMA foreign_keys = ON; DELETE FROM orders WHERE orderId = ${q(pick(ids()))}`),
    "an order's number changed": () => { const id = pick(ids()); if (!db.q(`SELECT 1 FROM order_items WHERE orderId = ${q(id)}`).length) sql(`UPDATE orders SET orderId = 'R${++n}' WHERE orderId = ${q(id)}`); },
    "a line": () => sql(`UPDATE order_items SET ${pick(["qty = " + (1 + rnd(5)), "cancelDate = " + q(when()), "cancelDate = NULL", "manufacturedQty = 1", "customerOwned = 1", "blankReceivedAt = " + q(when()),
      "personalized = 1 - personalized", "productId = ''"])} WHERE id = ${pick(items())}`),
    "a line added": () => { const o = pick(db.q("SELECT orderId, orgId FROM orders ORDER BY orderId")); sql(`INSERT INTO order_items(orderId,orgId,productId,name,type,size,qty) VALUES('${o.orderId}','${o.orgId}','tee','Tee','shirt','M',1)`); },
    "a line moved to another order": () => sql(`UPDATE order_items SET orderId = ${q(pick(ids()))} WHERE id = ${pick(items())}`),
    "a line deleted": () => sql(`DELETE FROM order_items WHERE id = ${pick(items())}`),
    "a payment": () => sql(`INSERT INTO order_payments(orderId,amountCents,method,kind,receivedAt) VALUES(${q(pick(ids()))},${100 + rnd(900)},'cash','${pick(["payment", "payment", "refund"])}','t')`),
    "a payment voided": () => sql(`UPDATE order_payments SET voidedAt = 't' WHERE id = (SELECT MAX(id) FROM order_payments)`),
    "a payment moved": () => sql(`UPDATE order_payments SET orderId = ${q(pick(ids()))} WHERE id = (SELECT MIN(id) FROM order_payments)`),
    "a proof": () => sql(`INSERT INTO design_verifications(token,orgId,orderId,customerEmail,status,sentAt) VALUES('t${++proof}','s',${q(pick(ids()))},'p@example.com','${pick(["pending", "revision", "approved"])}','${ago(rnd(9))}')`),
    "a proof answered": () => sql("UPDATE design_verifications SET status = 'approved' WHERE rowid = (SELECT MAX(rowid) FROM design_verifications)"),
    "an order's own design": () => sql(`INSERT INTO order_item_designs(itemId,uploadedAt,createdAt) VALUES(${pick(items())},'t','t')`),
    "an order's own design deleted": () => sql("DELETE FROM order_item_designs WHERE id = (SELECT MIN(id) FROM order_item_designs)"),
    "blanks counted": () => sql(`UPDATE blank_sizes SET quantity = ${rnd(12)}`),
    "a product": () => sql(`UPDATE products SET digital = 1 - digital WHERE orgId = 'z'`),
    "a product's design": () => sql(rnd(2) ? "DELETE FROM product_designs" : "INSERT OR IGNORE INTO designs(id,name,createdAt,updatedAt) VALUES(1,'D','t','t'); INSERT INTO product_designs(orgId,productId,designId,createdAt) VALUES('s','tee',1,'t')"),
    "a setting": () => sql(`INSERT OR REPLACE INTO global_settings(key,value) VALUES('features','${pick(["{}", '{"production":false}'])}')`),
    "an hour gone by": () => { sql("UPDATE board_state SET markAt = markAt - 3600000"); for (const [, b] of boards) if (b.known) b.known = { ...b.known, until: b.known.until - 3600000 }; },
  };
  // Boards of different kinds, checking at different times: a slow one must not miss what a quick one was told.
  const boards = [
    [1, board(db, { completedDays: 14, cancelledDays: 14 })],
    [2, board(db, { completedDays: 7 })],
    [3, board(db, { completedDays: 14, cancelledDays: 30, orgIds: ["s"], dueThrough: "2026-12-31", presence: { userId: 1 } })],
    [7, board(db, {})],
  ];
  const seen = {};
  const names = Object.keys(CHANGES).filter(k => !["a product", "a product's design", "a setting", "an hour gone by"].includes(k));
  for (let step = 1; step <= 450; step++) {
    const why = step % 45 === 0 ? pick(["a product", "a product's design", "a setting"]) : step % 31 === 0 ? "an hour gone by" : pick(names);
    seen[why] = (seen[why] || 0) + 1;
    try { await CHANGES[why](); } catch (e) { if (!/constraint/i.test(String(e && e.message))) throw e; }
    for (const [every, b] of boards) if (step % every === 0) { await b.poll(); await b.check(`step ${step}: ${why}`); }
  }
  ok("450 random changes: four boards kept up from the changes always match a full read", true);
  ok("every kind of change came up", Object.keys(CHANGES).every(k => seen[k]));
  const k = boards[0][1].kinds;
  ok(`most checks read only the changes (${JSON.stringify(k)})`, k.delta > 300 && k.full < 60);

  // One order changed among many: a few statements, and only its card.
  const { db: d2, sql: s2 } = await fresh();
  s2(`WITH RECURSIVE s(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM s WHERE n<300)
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,paid) SELECT 'M'||n,'s','Pat','','2026-01-01',1 FROM s;
    INSERT INTO order_items(orderId,orgId,productId,name,type,qty) SELECT orderId,'s','','Tee','shirt',1 FROM orders;`);
  const b = board(d2, { completedDays: 14 });
  await b.poll();
  s2("UPDATE orders SET customerName='New' WHERE orderId='M7'");
  let a = await b.poll();
  ok("one order changed: only its card comes", a.delta === true && a.orders.map(o => o.orderId).join() === "M7" && a.orders[0].customerName === "New" && !a.gone.length);
  ok("then nothing until the next change", (await b.poll()).unchanged === true);
  s2("UPDATE orders SET customerName='x'; UPDATE orders SET customerName='y'; UPDATE order_items SET qty=2");
  ok("an order written many times between two reads is noted once", d2.q("SELECT count(*) AS n FROM board_changes WHERE gen = (SELECT gen FROM board_state)")[0].n === 300);
  a = await b.poll();
  ok("more than 100 changed: every card is read", !a.delta && a.orders.length === 300);
  s2("UPDATE orders SET customerName='z' WHERE orderId='M8'");
  a = await getBoardOrders(d2, { poll: true, money: true, completedDays: 14, known: b.known });
  ok("a page from before this change (no `delta`) gets every card, never a part it would take for the whole", !a.delta && a.orders.length === 300);
  const paged = { poll: true, delta: true, money: true, limit: 50 };
  a = await getBoardOrders(d2, paged);
  s2("UPDATE orders SET customerName='q' WHERE orderId='M9'");
  a = await getBoardOrders(d2, { ...paged, known: a.snapshot });
  ok("a board cut into pages is read whole", a.more === true && !a.delta && a.orders.length === 50);
  await b.poll();
  for (const known of [{ ...b.known, gen: 0 }, { ...b.known, gen: 1e9 }, { ...b.known, gen: "1" }, { ...b.known, key: "x" }, { key: b.known.key, until: b.known.until }, "x", 7, []])
    assert.equal((await getBoardOrders(d2, { poll: true, delta: true, money: true, completedDays: 14, known })).orders.length, 300, JSON.stringify(known));
  ok("a made-up or out-of-date `known` gets every card", true);

  // A change made while the cards are being read is found by the next check.
  await b.poll();
  s2("UPDATE orders SET customerName='first' WHERE orderId='M1'");
  const prepare = d2.prepare; let raced = false;
  d2.prepare = (text) => {
    if (!raced && text.includes("AS activeLines")) {
      const st = prepare(text), bind = st.bind;
      st.bind = (...args) => { const bound = bind(...args), all = bound.all; bound.all = async () => { const res = await all(); if (!raced) { raced = true; s2("UPDATE orders SET customerName='second' WHERE orderId='M1'"); } return res; }; return bound; };
      return st;
    }
    return prepare(text);
  };
  await b.poll(); d2.prepare = prepare;
  ok("the read under way has the first change", raced && b.cards.get("M1").customerName === "first");
  await b.poll();
  ok("the next check has the one made meanwhile", b.cards.get("M1").customerName === "second");

  // Completed orders whose days on the board run out leave it, with nothing written and nothing else read.
  const Clock = Date, closing = board(d2, { completedDays: 3, today: "2026-12-01" });
  const at = (ms) => new Clock(ms).toISOString(), T = Clock.now();
  s2(`UPDATE orders SET completedAt='${at(T - 3 * DAY + 60000)}' WHERE orderId IN ('M20','M21'); UPDATE orders SET completedAt='${at(T - 3 * DAY + 900000)}' WHERE orderId='M22'`);
  await closing.poll();
  const later = async (ms) => {
    globalThis.Date = class extends Clock { constructor(...x) { super(...(x.length ? x : [T + ms])); } static now() { return T + ms; } };
    try { const got = await closing.poll(); await closing.check("closed cards ageing, " + ms); return got; } finally { globalThis.Date = Clock; }
  };
  ok("before then the board stands", (await later(30000)).unchanged === true && closing.cards.has("M20"));
  a = await later(61000);
  ok("two completed orders' days run out: just those leave", a.delta === true && a.gone.sort().join() === "M20,M21" && !a.orders.length && closing.cards.has("M22"));
  ok("…then nothing until the next one's do", (await later(120000)).unchanged === true && (await later(901000)).gone.join() === "M22" && (await later(950000)).unchanged === true);
  s2("UPDATE orders SET completedAt=NULL");
  await b.poll();

  // Clean-up: with a full read, once an hour. A board whose cards are under an hour old still finds what it needs.
  const notes = () => d2.q("SELECT count(*) AS n FROM board_changes")[0].n, hour = () => s2("UPDATE board_state SET markAt = markAt - 3600000");
  const other_ = board(d2, { completedDays: 7 });
  await other_.poll();
  s2("UPDATE orders SET customerName='kept' WHERE orderId='M2'");
  hour(); await getBoardOrders(d2, { poll: true });
  const fulls = other_.kinds.full;
  await other_.poll();
  ok("a change noted since a board last asked outlives a clean-up", other_.kinds.full === fulls && other_.cards.get("M2").customerName === "kept" && notes() > 0);
  const stale = { ...other_.known };
  for (let i = 0; i < 2; i++) { s2(`UPDATE orders SET customerName='c${i}' WHERE orderId='M3'`); hour(); await getBoardOrders(d2, { poll: true }); }
  ok("two hours on, old notes are gone", notes() <= 1);
  ok("…and cards from before then are read again in full", (await getBoardOrders(d2, { poll: true, delta: true, money: true, completedDays: 7, known: stale })).orders.length === 300);
  d2.resetCounts(); await getBoardOrders(d2, { poll: true });
  ok("a full read within the hour cleans nothing", !d2.counts.log.some(s => /DELETE FROM board_changes/.test(s)));
  s2("UPDATE products SET name='Tee 2'; UPDATE orders SET customerName='quiet'");
  ok("after a change to a product nothing is noted until a board asks", !d2.q("SELECT 1 FROM board_state").length && !d2.q("SELECT 1 FROM board_changes WHERE orderId='M250' AND gen > " + stale.gen + " + 5").length);
  const before = other_.kinds.full;
  await other_.poll(); await other_.check("after a product changed");
  ok("…and the board that asks gets every card", other_.kinds.full === before + 1);

  // Every table a card is read from has something that tells the boards.
  d2.resetCounts();
  await getBoardOrders(d2, { poll: true, money: true, completedDays: 14, cancelledDays: 14, presence: { userId: 1 } });
  const tables = new Set(d2.counts.log.flatMap(s => [...String(s).matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)\b/gi)].map(m => m[1])).filter(t => d2.q(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=${q(t)}`).length));
  const told = new Set(d2.q("SELECT DISTINCT tbl_name AS t FROM sqlite_master WHERE type='trigger' AND name LIKE 'board_%'").map(r => r.t));
  const other = ["board_state", "board_changes", "order_presence", "list_cache_versions"];
  const untold = [...tables].filter(t => !told.has(t) && !other.includes(t));
  ok("every table a card is read from tells the boards of its changes" + (untold.length ? ": not " + untold.join(", ") : ""), tables.has("orders") && tables.has("estimates") && !untold.length);
})().catch(e => { console.error(e); process.exit(1); });
