const { ok } = require("./testlib/check");
const { supplierShop, notice } = require("./testlib/supplier-shop.js");

// The boxes of supplier orders through random runs of everything that can happen to them, after each step held against a second,
// plain reading of the rules (expected() below shares nothing with functions/_lib/db.js settleBoxes_).
// node test635_supplier_boxes_any_order.js 1000 for more runs; a second number starts at that one.
const rng = (seed) => (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return Math.floor(seed / 65536) % n; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const PARTS = ["Navy", "Red", "Gold"], SUPPLIER = ["report", "correct", "lessSaid", "allShipped"];

// What the shop should see. w: { L: [order lines, oldest first], boxes: [in the order first reported], bought, restock, allShipped }.
//   line: { id, order, part, want: pieces, lost, ordered, cancelled, voided, received, typed, byHand }
//   box:  { tn, told: null (it named nothing) or { part: pieces or null, "SUB-…": pieces }, gone, said: { order: { gone, yes, no } } }
// Read piece by piece: the first piece reported of a part is for the first piece the oldest line waits for, and so on.
function expected(w) {
  const live = w.L.filter(l => !l.cancelled && !l.voided), there = w.boxes.filter(b => !b.gone);
  const no = (b, l) => { const s = b.said[l.order]; return !s ? 0 : s.gone || s.no[l.id] || 0; }, answered = (b, l) => !!b.said[l.order];
  const settled = (l) => l.received || l.typed || l.byHand;
  const onBox = new Map(there.map(b => [b.tn, new Set()])), shipped = new Set(), mayBeFor = new Map(there.map(b => [b.tn, new Set()])), odd = new Set(), idle = new Set(there.map(b => b.tn));
  const places = [];   // one for each piece an order line waits for: { l, box }
  const loose = [];    // pieces reported that no line waits for: { part, box }
  const shortByTheSupplier = new Set();
  for (const p of PARTS) {
    const wanted = live.filter(l => l.part === p && !l.lost).flatMap(l => Array.from({ length: l.want }, () => ({ l, box: null, p })));
    let next = 0, came = 0, enough = false;
    for (const b of w.boxes) {
      const n = b.told && b.told[p];
      if (n == null) continue;
      for (let k = 0; k < n; k++) if (next < wanted.length) { wanted[next++].box = b; idle.delete(b.tn); } else loose.push({ part: p, box: b });
      came += n;
      // All that was bought has shipped: what the lines need beyond that is on the shelf.
      if (!enough && came >= w.bought[p] && w.bought[p]) { enough = true; for (let k = 0; k < Math.max(0, -w.restock[p]) && next < wanted.length; k++) { wanted[next].shelf = true; wanted[next++].box = b; idle.delete(b.tn); } }
    }
    for (const x of wanted) if (!x.box) shortByTheSupplier.add(x.l);
    places.push(...wanted);
  }
  // Staff's word, and boxes that are gone, empty their places; when a line was first left short decides who is next for spare pieces.
  const since = new Map(live.map(l => [l, Math.max(0, ...w.boxes.map(b => no(b, l)), ...places.filter(x => x.l === l && x.box && x.box.gone).map(x => x.box.gone))]));
  const emptied = [];
  for (const x of places) if (x.box && (x.box.gone || no(x.box, x.l))) { emptied.push({ ...x }); x.box = null; }
  const ticked = new Set(live.filter(l => there.some(b => b.said[l.order] && !b.said[l.order].gone && b.said[l.order].yes.includes(l.id))));
  const empty = (p) => places.filter(x => x.p === p && !x.box && !settled(x.l) && !ticked.has(x.l)).sort((a, b) => since.get(a.l) - since.get(b.l));
  for (const x of loose) if (!x.box.gone) { const to = empty(x.part).find(y => !no(x.box, y.l)); if (to) { to.box = x.box; x.used = true; } }
  for (const p of PARTS) {
    const naming = there.filter(b => b.told && p in b.told);
    if (!naming.length || naming.reduce((n, b) => n + (b.told[p] || 0), 0) < w.bought[p]) continue;
    let left = Math.max(0, -w.restock[p]) - places.filter(x => x.p === p && x.shelf && x.box).length;
    for (const b of naming.slice().reverse()) for (const x of empty(p)) if (left > 0 && !no(b, x.l)) { x.box = b; left--; }
  }
  for (const x of places) if (x.box) onBox.get(x.box.tn).add(x.l.id);
  for (const l of live) { const mine = places.filter(x => x.l === l); if (l.ordered && mine.length && mine.every(x => x.box)) shipped.add(l); }
  for (const b of there) for (const l of ticked) if (b.said[l.order] && !b.said[l.order].gone && b.said[l.order].yes.includes(l.id)) { onBox.get(b.tn).add(l.id); shipped.add(l); }
  const stillShort = (l) => places.some(x => x.l === l && !x.box) && !settled(l) && !ticked.has(l);
  // Boxes that aren't settled: nothing named, something that isn't ours, or pieces that may be a lost line's.
  const lostOnes = live.some(l => l.lost && !settled(l) && l.ordered);
  for (const b of there) {
    const names = Object.keys(b.told || {}), ours = names.filter(p => PARTS.includes(p) && w.bought[p]);
    const perhapsLost = lostOnes && ours.some(p => w.bought[p] - Math.max(0, w.restock[p]) - live.filter(l => l.part === p && !l.lost).reduce((n, l) => n + l.want, 0) > 0 && (b.told[p] == null || loose.some(x => x.box === b && x.part === p)));
    if (!ours.length || ours.length < names.length || perhapsLost) odd.add(b.tn);
    // A part with no number, or pieces nobody needs: on the lines that may have it.
    for (const p of ours) {
      const its = live.filter(l => l.part === p && !l.lost), waiting = its.filter(l => shortByTheSupplier.has(l)), spareLabel = idle.has(b.tn) && !odd.has(b.tn);
      if (b.told[p] != null && !spareLabel) continue;
      for (const l of its) if (!no(b, l) && ((spareLabel && !waiting.length) || (!settled(l) && (waiting.includes(l) || stillShort(l))))) onBox.get(b.tn).add(l.id);
    }
  }
  if (w.allShipped) for (const l of live) if (!settled(l) && l.ordered && !shipped.has(l)) {
    const can = there.filter(b => !no(b, l)), best = [can.filter(b => odd.has(b.tn)), can.filter(b => !l.lost && b.told && l.part in b.told), can].find(x => x.length);
    for (const b of best || []) { onBox.get(b.tn).add(l.id); shipped.add(l); }
  }
  for (const b of there) if (odd.has(b.tn)) {
    const open = live.filter(l => !settled(l) && !shipped.has(l) && !answered(b, l));
    for (const l of open) mayBeFor.get(b.tn).add(l.order);
    if (!open.length && !onBox.get(b.tn).size) for (const l of live) if (!l.received && !answered(b, l)) if (w.allShipped) onBox.get(b.tn).add(l.id); else mayBeFor.get(b.tn).add(l.order);
  }
  return { onBox, shipped, mayBeFor };
}

(async () => {
  console.log("=== One at a time ===");
  {
    // Two orders, a line each; two boxes that name nothing.
    const start = async () => {
      const S = await supplierShop(); S.connection(1, "Sample Supply", ["osn"]);
      const a = S.line("O-1", "Navy", "L", 4, { ordered: "PO-1" }), b = S.line("O-2", "Navy", "L", 6, { ordered: "PO-1" }), id = S.po("PO-1", [["Navy", "L", 10]], [a, b]);
      const check = async (boxes, all) => { S.answers["PO-1"] = notice(boxes, all); await S.so.checkSupplierShipments(S.env, { order: await S.db.getSupplierOrder(S.d1, id) }); };
      const sid = (tn) => S.one("SELECT id FROM blank_shipments WHERE trackingNumber=?", tn).id;
      const marked = () => [a, b].map(i => !!S.one("SELECT blankShippedAt x FROM order_items WHERE id=?", i).x), on = async (o) => (await S.db.getBlankShipmentsForOrder(S.d1, o)).map(s => s.trackingNumber);
      return { S, a, b, check, sid, marked, on };
    };
    {
      const { S, check, sid, marked, on } = await start(), two = [{ tn: "1ZK" }, { tn: "1ZL" }];
      await check(two, true);
      await S.db.deleteBlankShipment(S.d1, sid("1ZL"), ["O-1", "O-2"]);
      const at = marked(); await check(two, true);
      ok("the whole order shipped in two boxes, one removed: its lines stay shipped by the other", same(at, [true, true]) && same(marked(), [true, true]) && same(await on("O-1"), ["1ZK"]) && same(await on("O-2"), ["1ZK"]));
      await S.db.deleteBlankShipment(S.d1, sid("1ZK"), ["O-1", "O-2"]);
      const none = marked(); await check(two, true);
      ok("…and with the last box gone they aren't, and it stays gone", same(none, [false, false]) && same(marked(), [false, false]) && !(await on("O-1")).length);
    }
    {
      const { check, marked, on } = await start(), box = [{ tn: "1ZN", items: [["Navy-L", null]] }];
      await check(box);
      ok("a part named without a number is on both orders it may be for, and marks neither", same(await on("O-1"), ["1ZN"]) && same(await on("O-2"), ["1ZN"]) && same(marked(), [false, false]));
      await check(box, true);
      ok("…until the whole order has shipped: then both are", same(marked(), [true, true]));
    }
    {
      const { S, check, sid, on, marked } = await start(), two = [{ tn: "1ZI" }, { tn: "1ZJ" }];
      await check(two);
      await S.db.deleteBlankShipment(S.d1, sid("1ZI"), ["O-1"]);
      await check(two, true);
      ok("a box taken off one order stays off it when the whole order has shipped", same(await on("O-1"), ["1ZJ"]) && same((await on("O-2")).sort(), ["1ZI", "1ZJ"]) && same(marked(), [true, true]));
    }
    {
      const { S, a, check, marked, on } = await start();
      const s = S.one("INSERT INTO blank_shipments (carrier, trackingNumber, vendor, shippedAt, createdAt, updatedAt, supplierPoNumber) VALUES ('UPS', '1ZO', 'Sample Supply', '2026-12-05', 't', 't', 'PO-1') RETURNING id").id;
      S.d1.q("INSERT INTO blank_shipment_items (shipmentId, itemId) VALUES (?, ?)", s, a); S.d1.q("UPDATE order_items SET blankShippedAt='2026-12-05' WHERE id=?", a);
      await check([{ tn: "1ZO", items: [["Navy-L", 10]] }]);
      ok("a shipment from before the update, a line unticked on it: the supplier naming what is in it doesn't tick it again", same(marked(), [true, false]) && same(await on("O-2"), []));
      await check([{ tn: "1ZO", items: [["Navy-L", 9]] }]);
      const fewer = await on("O-2");
      await check([{ tn: "1ZO", items: [["Navy-L", 10]] }]);
      ok("…nor does it saying fewer, and then as many as before", same(fewer, []) && same(await on("O-2"), []));
      await check([{ tn: "1ZO", items: [["Navy-L", 11]] }]);
      ok("…until it says more is in it", same(await on("O-2"), ["1ZO"]));
    }
  }

  console.log("\n=== Two at once ===");
  {
    const start = async () => {
      const S = await supplierShop(); S.connection(1, "Sample Supply", ["osn"]);
      const a = S.line("O-1", "Navy", "L", 4, { ordered: "PO-1" }), b = S.line("O-2", "Navy", "L", 6, { ordered: "PO-1" }), id = S.po("PO-1", [["Navy", "L", 10]], [a, b]);
      const check = async (boxes, DB = S.d1) => { S.answers["PO-1"] = notice(boxes); await S.so.checkSupplierShipments({ ...S.env, DB }, { order: await S.db.getSupplierOrder(S.d1, id) }); };
      await check([{ tn: "1Z", items: [["Navy-L", 10]] }]);
      // The database, with something else done just before each of the first `times` writes that would settle the order.
      const during = (f, times = 1) => ({ prepare: (x) => S.d1.prepare(x), batch: async (l) => { if (times > 0 && l.some(x => /^UPDATE supplier_orders/.test(x._sql))) { times--; await f(); } return S.d1.batch(l); } });
      const all = () => JSON.stringify(["blank_shipments", "blank_shipment_items", "blank_tracking_events", "order_items"].map(t => S.d1.q(`SELECT * FROM ${t} ORDER BY id`)));
      return { S, a, b, id, check, during, all, sid: S.one("SELECT id FROM blank_shipments").id };
    };
    {
      const { S, a, check, during, sid } = await start(), box = { tn: "1Z", items: [["Navy-L", 10]] };
      await S.db.updateBlankShipment(during(() => check([box, { tn: "1Z2" }])), sid, { carrier: "UPS", trackingNumber: "NEW", itemIds: [a], orderIds: ["O-1", "O-2"] });
      const marked = () => S.d1.q("SELECT blankShippedAt x FROM order_items ORDER BY id").map(x => !!x.x), way = () => S.d1.q("SELECT linesJson j FROM supplier_orders").map(x => JSON.parse(x.j)[0].shipped)[0], tns = () => S.d1.q("SELECT trackingNumber t FROM blank_shipments ORDER BY id").map(x => x.t);
      const at = [marked(), way(), tns()]; await check([box, { tn: "1Z2" }]);
      ok("a number corrected while the supplier is being asked: still one box, what was unticked isn't shipped, and no pieces are counted twice", same(at, [[true, false], { "1Z": 4 }, ["NEW", "1Z2"]]) && same([marked(), way(), tns()], at));
    }
    for (const [what, f] of [["removing it", (S, D, sid) => S.db.deleteBlankShipment(D, sid, ["O-1", "O-2"])], ["taking it off one order", (S, D, sid) => S.db.deleteBlankShipment(D, sid, ["O-1"])],
      ["saving it", (S, D, sid, a) => S.db.updateBlankShipment(D, sid, { carrier: "FedEx", trackingNumber: "NEW", itemIds: [a], orderIds: ["O-1", "O-2"] })]]) {
      const { S, a, during, all, sid } = await start(), was = all(); let n = 0, said = "";
      try { await f(S, during(() => S.d1.q("UPDATE supplier_orders SET boxesJson = json_set(boxesJson, '$.x', ?)", ++n), 9), sid, a); } catch (e) { said = e.message; }
      ok(`${what} while the order keeps changing: "Try again", and nothing of it was done`, /Try again/.test(said) && all() === was);
    }
    {
      const { S, a, b, during, sid } = await start();
      await S.db.updateBlankShipment(during(() => S.db.cancelLineItemWithReason(S.d1, b, "changed")), sid, { carrier: "UPS", trackingNumber: "1Z", itemIds: [a], orderIds: ["O-1", "O-2"] });
      ok("a line canceled while its shipment is being saved keeps what it had", !!S.one("SELECT blankShippedAt x FROM order_items WHERE id=?", b).x);
    }
  }

  console.log("\n=== The supplier says less than before ===");
  for (const [what, first, then, back] of [["fewer pieces", [["Navy-L", 10], ["Red-L", 5]], [["Navy-L", 9], ["Red-L", 5]], false], ["one part less", [["Navy-L", 10], ["Red-L", 5]], [["Navy-L", 10]], false],
    ["fewer of one part and more of another", [["Navy-L", 10], ["Red-L", 4]], [["Navy-L", 9], ["Red-L", 5]], true], ["another part instead", [["Navy-L", 10]], [["Red-L", 5]], true]]) {
    const S = await supplierShop(); S.connection(1, "Sample Supply", ["osn"]);
    const a = S.line("O-1", "Navy", "L", 10, { ordered: "PO-1" }), b = S.line("O-2", "Red", "L", 5, { ordered: "PO-1" }), id = S.po("PO-1", [["Navy", "L", 10], ["Red", "L", 5]], [a, b]);
    const check = async (items) => { S.answers["PO-1"] = notice([{ tn: "1Z", items }]); await S.so.checkSupplierShipments(S.env, { order: await S.db.getSupplierOrder(S.d1, id) }); };
    await check(first);
    await S.db.deleteBlankShipment(S.d1, S.one("SELECT id FROM blank_shipments").id, ["O-1", "O-2"]);
    await check(then);
    const now = !!S.one("SELECT id FROM blank_shipments"); await check(first);
    ok(`${what}: a box staff removed ${back ? "is back, as something new is in it" : "stays away, also when it says as before again"}`, now === back && !!S.one("SELECT id FROM blank_shipments") === back);
  }

  console.log("\n=== Lines of another supplier order ===");
  {
    const S = await supplierShop(); S.connection(1, "Sample Supply", ["osn"]);
    const a = S.line("O-1", "Navy", "L", 4, { ordered: "PO-1" }), b = S.line("O-1", "Red", "L", 4, { ordered: "PO-2" }), c = S.line("O-2", "Red", "L", 6, { ordered: "PO-2" });
    const one = S.po("PO-1", [["Navy", "L", 4]], [a]), two = S.po("PO-2", [["Red", "L", 10]], [b, c]);
    S.answers["PO-1"] = notice([{ tn: "1ZA" }]); S.answers["PO-2"] = notice([{ tn: "1ZB" }]);
    for (const id of [one, two]) await S.so.checkSupplierShipments(S.env, { order: await S.db.getSupplierOrder(S.d1, id) });
    const on = async (o) => (await S.db.getBlankShipmentsForOrder(S.d1, o)).map(s => s.trackingNumber).sort(), sid = (tn) => S.one("SELECT id FROM blank_shipments WHERE trackingNumber=?", tn).id;
    const save = (tn, itemIds) => S.db.updateBlankShipment(S.d1, sid(tn), { carrier: "UPS", trackingNumber: tn, itemIds, orderIds: ["O-1"] });
    const before = await on("O-1");
    await save("1ZA", [a, b]);
    ok("a line ticked on another supplier order's box: its own order's box isn't for it any more, at once", same(before, ["1ZA", "1ZB"]) && same(await on("O-1"), ["1ZA"]) && same(await on("O-2"), ["1ZB"]));
    await save("1ZA", [a]);
    ok("…unticked, it may be again", same(await on("O-1"), ["1ZA", "1ZB"]) && !S.one("SELECT blankShippedAt x FROM order_items WHERE id=?", b).x);
    await S.db.addBlankShipment(S.d1, { carrier: "UPS", trackingNumber: "HAND", itemIds: [a] });
    await save("HAND", [a, b]);
    ok("…and the same with a shipment typed in by hand", same(await on("O-1"), ["1ZA", "HAND"]));
    await save("1ZA", [a, b]);
    await S.db.deleteBlankShipment(S.d1, sid("HAND"), ["O-1"]); await S.db.deleteBlankShipment(S.d1, sid("1ZA"), ["O-1"]);
    ok("…and once both are removed it may be in that box again", same(await on("O-1"), ["1ZB"]));
  }

  console.log("\n=== A morning's look-ups: the roll-up at 6, then the hours that carry on ===");
  for (const [name, labels, shipped, blanks, orders, scanned] of [["quiet", 2, 4, 2, 2, 1], ["normal", 6, 18, 6, 8, 2], ["very busy", 20, 60, 25, 30, 6], ["only packages", 0, 150, 0, 0, 0]]) {
    const S = await supplierShop(), q = S.d1.q, ago = (h) => new Date(Date.now() - h * 3600000).toISOString(), day = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
    S.connection(1, "Sample Supply", ["osn"]);
    for (let i = 0; i < orders; i++) { S.po("PO-" + i, [["Navy", "L", 4]], [S.line("O-" + i, "Navy", "L", 4, { ordered: "PO-" + i })]); S.answers["PO-" + i] = notice(i % 2 ? [{ tn: "1ZN" + i, items: [["Navy-L", 4]] }] : []); }
    const l = S.line("O-X", "Navy", "L", 4, { ordered: "X" });
    for (let i = 0; i < labels + shipped; i++) q("INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, shippedAt, trackingNumber) VALUES (?, 'club', 'Alex Sample', 'alex@example.com', ?, 1, ?, ?)", "S-" + i, ago(300), i < labels ? null : ago(100), (i < scanned ? "94P" : i < labels ? "94L" : "94T") + i);
    for (let i = 0; i < blanks; i++) await S.db.addBlankShipment(S.d1, { carrier: "UPS", trackingNumber: "1ZB" + i, itemIds: [l] });
    const supplier = globalThis.fetch, all = { deliveries: new Set(), blanks: new Set(), suppliers: new Set() }, hours = [];
    let now, queries, requests;
    globalThis.fetch = async (u, init) => {
      u = String(u); requests++;
      if (/goshippo/.test(u)) { const kind = /1Z/.test(u) ? "blanks" : "deliveries", pre = /94L/.test(u); now[kind]++; all[kind].add(u); return new Response(JSON.stringify({ tracking_status: { status: pre ? "PRE_TRANSIT" : "TRANSIT", status_date: ago(1) }, tracking_history: pre ? [] : [{ status: "TRANSIT", status_date: ago(2) }] })); }
      if (/supplier\d/.test(u)) { now.suppliers++; const r = await supplier(u, init); all.suppliers.add(S.asked[S.asked.length - 1].po); return r; }
      return new Response(/resend/.test(u) ? '{"id":"x"}' : "[]");
    };
    const wrap = (s) => ({ _sql: s._sql, _params: s._params, bind: (...x) => wrap(s.bind(...x)), first: (c) => { queries++; return s.first(c); }, all: () => { queries++; return s.all(); }, run: () => { queries++; return s.run(); } });
    const DB = { prepare: (x) => wrap(S.d1.prepare(x)), batch: (x) => { queries++; return S.d1.batch(x); } }, W = await S.M.load("src/worker.js");
    const env = { ...S.env, DB, SHIPPO_API_KEY: "x", OWNER_EMAIL: "owner@example.com", EMAIL_FROM: "shop@example.com", RESEND_API_KEY: "re", ROOT_DOMAIN: "shop.example", SIGNING_SECRET: "test-secret-0123456789" };
    for (let h = 6; h < 12; h++) {
      now = { deliveries: 0, blanks: 0, suppliers: 0 }; queries = requests = 0;
      const said = [console.log, console.error, console.warn]; console.log = console.error = console.warn = () => {};
      let r; try { r = await W.handleScheduled({ cron: "0 * * * *", scheduledTime: day + h * 3600000 }, env); } finally { [console.log, console.error, console.warn] = said; }
      if (h > 6 && !r.checks) break;
      hours.push({ ...now, queries, requests });
      console.log(`  ${name} ${h}:00  ${now.deliveries} deliveries, ${now.blanks} blanks, ${now.suppliers} supplier orders (${queries} queries, ${requests} requests)`);
    }
    globalThis.fetch = supplier;
    const had = (kind, share, n, i) => hours[i][kind] >= Math.min(share, n - hours.slice(0, i).reduce((t, h) => t + h[kind], 0));
    ok(`${name}: every delivery, shipment of blanks and supplier order was looked at that morning, each supplier order once`, all.deliveries.size === labels + shipped && all.blanks.size === blanks + Math.floor(orders / 2) && all.suppliers.size === orders && hours.reduce((n, h) => n + h.suppliers, 0) === orders);
    ok("…deliveries and blanks had their share of each run while any waited, inside 50 queries and 50 requests", hours.every((h, i) => had("deliveries", 15, labels + shipped, i) && had("blanks", 8, blanks, i) && h.queries <= 50 && h.requests <= 50));
    if (!blanks && !orders) ok("…with nothing else to look up, the packages have all of the later hours", hours.slice(1, -1).every(h => h.deliveries >= 30));
    ok("…and what was looked at isn't asked about again in the next hour", (await (async () => { now = { deliveries: 0, blanks: 0, suppliers: 0 }; const r = await S.so.checkSupplierShipments(S.env, { dueOnly: true }); return r.checked === 0 && !r.more; })()));
  }

  console.log("\n=== Everything, in any order ===");
  const realTimeout = globalThis.setTimeout;   // the supplier log waits a moment to write several calls at once: not in these
  globalThis.setTimeout = (f, ms, ...a) => realTimeout(f, ms < 1000 ? 0 : ms, ...a);
  const S = await supplierShop(), q = (sql, ...v) => S.d1.q(sql, ...v);
  S.connection(1, "Sample Supply", ["osn"]);
  const TABLES = ["blank_tracking_events", "blank_shipment_items", "blank_shipments", "blank_restock_orders", "supplier_orders", "order_items", "orders", "product_blank_links", "blank_sizes", "blank_colors", "blanks"];
  const clear = () => TABLES.forEach(t => q(`DELETE FROM ${t}`));
  const dump = () => JSON.stringify([q("SELECT id, blankShippedAt FROM order_items ORDER BY id"), q("SELECT shipmentId, itemId FROM blank_shipment_items ORDER BY 1, 2"), q("SELECT * FROM blank_shipments ORDER BY id"), q("SELECT linesJson, boxesJson FROM supplier_orders ORDER BY id")]);
  const runs = Number(process.argv[2]) || 60, from = Number(process.argv[3]) || 1, bad = [], did = {};
  let steps = 0, hit = 0;
  for (let seed = from; seed < from + runs; seed++) {
    clear();
    const r = rng(seed * 7919), L = [], w = { L, boxes: [], bought: {}, restock: {}, allShipped: false }, log = [];
    for (let o = 1; o <= 2 + r(3); o++) for (const p of PARTS) if (r(3)) { const want = 1 + r(6); L.push({ id: S.line("O-" + o, p, "L", want, { ordered: "PO-1" }), order: "O-" + o, part: p, want, ordered: true }); }
    if (!L.length) continue;
    for (const p of PARTS) { const n = L.filter(l => l.part === p).reduce((t, l) => t + l.want, 0), extra = r(4) ? 0 : r(6) - Math.min(2, n - 1); w.bought[p] = n && Math.max(1, n + extra); w.restock[p] = w.bought[p] - n; }
    const id = S.po("PO-1", PARTS.filter(p => w.bought[p]).map(p => [p, "L", w.bought[p]]), L.map(l => l.id));
    const saved = () => JSON.parse(S.one("SELECT linesJson j FROM supplier_orders").j);
    const setLines = saved().map(l => ({ ...l, restockQty: w.restock[l.color] })); q("UPDATE supplier_orders SET linesJson=?", JSON.stringify(setLines));
    const left = { ...w.bought };
    let blank = 1, when = 0, started = false, off = false;
    const row = (b) => S.one("SELECT id FROM blank_shipments WHERE supplierPoNumber='PO-1' AND trackingNumber=?", b.now || b.tn), here = () => w.boxes.filter(b => !b.gone && row(b));
    const pick = (list) => list[r(list.length)], orderIds = [...new Set(L.map(l => l.order))], alive = (l) => !l.cancelled && !l.voided;
    const linked = (b) => new Set(q("SELECT itemId i FROM blank_shipment_items WHERE shipmentId=?", row(b).id).map(x => Number(x.i)));
    const orderSees = async (o) => S.db.getBlankShipmentsForOrder(S.d1, o);
    const asRules = () => {
      for (const l of saved()) w.restock[l.color] = Number(l.restockQty) || 0;
      return expected({ ...w, boxes: w.boxes.map(b => b.typedBy ? { ...b, said: { ...b.said, ...Object.fromEntries([...b.typedBy].map(o => [o, { gone: 1 }])) } } : b) });
    };
    const news = (b) => { b.said = {}; if (b.gone) { b.gone = 0; delete b.now; } };
    const answer = () => notice(w.boxes.filter(b => b.reported).map(b => ({ tn: b.tn, items: b.say && Object.entries(b.say).map(([p, n]) => [PARTS.includes(p) ? p + "-L" : p, n]) })), w.sayAll);
    const check = async (DB = S.d1) => { S.answers["PO-1"] = answer(); await S.so.checkSupplierShipments({ ...S.env, DB }, { order: await S.db.getSupplierOrder(DB, id) }); };
    // Staff's release of a line: a mark they gave it by hand goes with it.
    const release = (b, ids) => { const on = linked(b); for (const l of L) if (ids.includes(l.id) && on.has(l.id) && alive(l)) l.byHand = false; };
    // The window of box b for the orders `os`, saved with these lines ticked and this number.
    const save = (b, os, ticked, number, whole = []) => { const sid = row(b).id; return {
      model() {
        if (b.gone || !row(b)) return;   // removed meanwhile: refused
        const its = L.filter(l => alive(l) && os.includes(l.order) && (l.ordered || off)), on = linked(b), now = new Set(ticked);
        release(b, its.filter(l => !now.has(l.id)).map(l => l.id));
        for (const o of os) {
          const of = its.filter(l => l.order === o), had = b.said[o] || { yes: [], no: {} };
          if (!of.some(l => now.has(l.id) !== on.has(l.id) || whole.includes(l.id))) continue;
          b.said[o] = { yes: of.filter(l => now.has(l.id) && (!on.has(l.id) || whole.includes(l.id) || (had.yes || []).includes(l.id))).map(l => l.id), no: {} };
          for (const l of of) if (!now.has(l.id)) b.said[o].no[l.id] = (had.no || {})[l.id] || ++when;
        }
        b.next = number;
      },
      real: async (D) => { await S.db.updateBlankShipment(D, sid, { carrier: "UPS", trackingNumber: number, shippedAt: "2026-12-10", itemIds: ticked, orderIds: os, wholeItemIds: whole }); if (b.next) { b.now = b.next; delete b.next; } },
    }; };
    // Each: false (nothing to do), or { model: what it means for the shop, real: the same with the code under test }. What is on the
    // page is read first; model() is called when the code is about to write, so it goes by what is there then.
    const acts = {
      report() {   // a box: it names parts with numbers, one without, one that isn't ours, or nothing
        if (off) return false;
        const b = { tn: "1Z" + w.boxes.length, said: {}, reported: true, told: null }, kind = r(6), told = {};
        for (const p of PARTS) if (w.bought[p] && r(2)) { const over = !r(6), n = 1 + r(Math.max(1, over ? w.bought[p] : left[p])); if (!over && !left[p]) continue; left[p] = Math.max(0, left[p] - n); told[p] = n; }
        if (kind === 1 && Object.keys(told).length) told[Object.keys(told)[0]] = null;
        if (kind === 2 || (kind && !Object.keys(told).length)) told["SUB-9"] = 2;
        b.say = kind === 0 ? null : told; w.boxes.push(b);
        return { model() { b.told = b.most = b.say; }, real: check };
      },
      correct() {   // the supplier says something else about a box: news only if it is more than it ever said
        const b = w.boxes.length && pick(w.boxes); if (!b || off) return false;
        const p = pick(PARTS.filter(x => w.bought[x])), told = r(3) && b.told ? { ...b.told, [p]: 1 + r(w.bought[p]) } : { [p]: 1 + r(w.bought[p]) }, most = b.most || {};
        const more = Object.entries(told).some(([x, n]) => !(x in most) || (n != null && (most[x] == null || n > most[x])));
        b.say = told;
        return { model() { if (more) { news(b); b.most = told; } b.told = told; }, real: check };
      },
      lessSaid() { const b = w.boxes.length && pick(w.boxes); if (!b || off) return false; b.say = r(2) || !b.told ? null : Object.fromEntries(Object.entries(b.told).map(([p]) => [p, null])); b.back = true; return { model() {}, real: check }; },
      allShipped() { if (off || !w.boxes.length || r(3)) return false; w.sayAll = true; return { model() { w.allShipped = true; }, real: check }; },
      tick() {   // the window of one or two orders, some ticks changed
        const b = pick(here()), os = [...new Set([pick(orderIds), r(3) ? "" : pick(orderIds)].filter(Boolean))]; if (!b) return false;
        const its = L.filter(l => alive(l) && os.includes(l.order) && (l.ordered || off)), on = linked(b), now = its.filter(l => on.has(l.id) ? r(4) : !r(3)).map(l => l.id);
        return now.length ? save(b, os, now, b.now || b.tn, r(2) ? now.filter(i => on.has(i) && !r(2)) : []) : false;
      },
      carrier() {
        const b = pick(here().filter(x => L.some(l => alive(l) && linked(x).has(l.id)))); if (!b) return false;
        const on = linked(b), l = L.find(x => alive(x) && on.has(x.id));
        return save(b, [l.order], L.filter(x => alive(x) && x.order === l.order && on.has(x.id)).map(x => x.id), r(2) ? b.now || b.tn : b.tn + "-X" + (++when));
      },
      remove() {
        const b = pick(here()), os = r(4) ? [pick(orderIds)] : orderIds; if (!b) return false;
        const sid = row(b).id, on = () => { const e = asRules(); return orderIds.filter(o => e.mayBeFor.get(b.tn).has(o) || L.some(l => l.order === o && alive(l) && (e.onBox.get(b.tn).has(l.id) || linked(b).has(l.id)))); };
        let rest = [];
        return { model() {
          if (b.gone || !row(b)) return;
          rest = on().filter(o => !os.includes(o));
          release(b, L.filter(l => os.includes(l.order)).map(l => l.id));
          if (rest.length) for (const o of os) b.said[o] = { gone: ++when }; else { b.gone = ++when; b.said = {}; }
        }, async real(D) {
          const got = await S.db.deleteBlankShipment(D, sid, os);
          if (!same(got.stillOn.sort(), rest.sort())) bad.push([seed, "stillOn", got.stillOn, rest, log.join(" ")]);
          if (b.gone) delete b.now;
        } };
      },
      typed() { const l = pick(L.filter(x => alive(x) && x.ordered)); if (!l || r(3)) return false; const b = r(2) && w.boxes.length ? pick(w.boxes) : null;
        return { model() { l.typed = true; if (b) (b.typedBy = b.typedBy || new Set()).add(l.order); }, real: (D) => S.db.addBlankShipment(D, { carrier: "UPS", trackingNumber: b ? b.tn : "9Z" + (++when), itemIds: [l.id] }) }; },
      byHand() { const l = pick(L.filter(x => alive(x) && x.ordered)); if (!l || off || r(3)) return false;
        return { model() { if (!S.one("SELECT blankShippedAt b FROM order_items WHERE id=?", l.id).b) l.byHand = true; }, real: (D) => S.db.setFulfillmentStage(D, l.order, "blankShipped", { itemIds: [l.id] }) }; },
      received() { const l = pick(L.filter(x => alive(x) && x.ordered)); if (!l || off || r(2)) return false; return { model() { l.received = true; }, real: (D) => S.db.setFulfillmentStage(D, l.order, "blankReceived", { itemIds: [l.id] }) }; },
      undate() { const o = pick(orderIds); if (r(2) || off) return false; return { model() { L.filter(l => l.order === o && alive(l)).forEach(l => { l.received = false; }); }, real: (D) => S.db.setOrderDates(D, o, { blankOrderedAt: null }) }; },
      cancel() { const l = pick(L); return { model() { l.cancelled = true; }, real: (D) => S.db.cancelLineItemWithReason(D, l.id, "changed") }; },
      void() { if (r(3)) return false; const o = pick(orderIds); return { model() { L.filter(l => l.order === o).forEach(l => { l.voided = true; }); }, real: (D) => S.db.voidOrder(D, o, "test") }; },
      merge() { const from = blank, to = ++blank; q(`INSERT INTO blanks (id, name, sku, vendor, createdAt, updatedAt) VALUES (${to}, 'Tee ${to}', 'EX${to}', 'Sample Supply', 't', 't')`); return { model() {}, real: (D) => S.db.mergeBlanks(D, { targetId: to, sourceIds: [from] }) }; },
      relink() { const p = pick(PARTS); return { model() { if (!started) L.filter(l => l.part === p).forEach(l => { l.lost = true; }); }, async real() { q("UPDATE product_blank_links SET blankColor='Shade' WHERE blankColor=?", p); } }; },
      cancelOrder() { if (off || r(5) || !started) return false; return { model() { off = true; }, async real(D) { await S.db.cancelSupplierOrder(D, id, {}); L.forEach(l => { const x = S.one("SELECT blankOrderedAt a, blankVendorOrderId v FROM order_items WHERE id=?", l.id); l.ordered = !!x.a || x.v === "PO-1"; }); } }; },
    };
    // One of these, with another (`between`) done by someone else just before its nth question to the database.
    const act = async (it, between = null, nth = 0) => {
      let ops = 0, told = false;
      const model = async () => { if (!told) { told = true; await it.model(); } };
      const step = async (sqls) => {
        if (++ops === nth && between) { const other = between(); if (other) { hit++; await act(other); } }
        if (sqls.some(x => /^\s*(UPDATE|INSERT|DELETE)/i.test(x) && !/SET lastShipmentCheckAt|vendor_api_log/.test(x))) await model();
      };
      const wrap = (st) => ({ _sql: st._sql, _params: st._params, bind: (...v) => wrap(st.bind(...v)), first: async (c) => { await step([st._sql]); return st.first(c); }, all: async () => { await step([st._sql]); return st.all(); }, run: async () => { await step([st._sql]); return st.run(); } });
      const refused = await it.real({ prepare: (x) => wrap(S.d1.prepare(x)), batch: async (l) => { await step(l.map(x => x._sql)); return S.d1.batch(l); } })
        .then(() => false, (e) => { if (!told && /no longer exists|None of the selected items/.test(e.message)) return true; throw e; });   // it was removed, or its lines canceled, meanwhile
      if (!refused) await model();
    };
    // (Before the first report a relinked line can't be matched; one that was matched stays with what it was bought for.)
    const look = async (step, what) => {
      const e = asRules();
      const say = (...x) => bad.push([seed, step, what, ...x, log.join(" ")]);
      for (const l of L) if (alive(l) && !l.received) { const is = !!S.one("SELECT blankShippedAt b FROM order_items WHERE id=?", l.id).b, should = e.shipped.has(l) || !!l.typed || !!l.byHand; if (is !== should) say(`${l.order} ${l.part} ${is ? "is" : "isn't"} marked`); }
      const sees = {}; for (const o of orderIds) sees[o] = await orderSees(o);
      for (const b of w.boxes) {
        const at = row(b); if (b.gone) { if (at) say(b.tn + " came back"); continue; }
        if (!at) { if (!L.filter(alive).every(l => (b.typedBy || new Set()).has(l.order))) say(b.tn + " is nowhere"); continue; }
        for (const o of orderIds) {
          const its = L.filter(l => l.order === o && alive(l) && (l.ordered || off)); if (!its.length) continue;
          const s = sees[o].find(x => x.id === at.id), on = its.filter(l => e.onBox.get(b.tn).has(l.id)).map(l => l.id);
          if (!same((s ? s.itemIds : []).filter(i => its.some(l => l.id === i)).sort(), on.sort())) say(`${b.tn} has ${s ? s.itemIds : "none"} of ${o}, not ${on}`);
          if (!on.length && !!s !== e.mayBeFor.get(b.tn).has(o) && !(s && s.itemIds.length) && its.some(l => !l.received)) say(`${b.tn} is${s ? "" : "n't"} shown on ${o}`);
        }
      }
      for (const l of saved()) if (Object.values(l.shipped || {}).reduce((n, x) => n + x, 0) > l.qty) say(`more ${l.color} on its way than ordered`);
    };
    for (let step = 0; step < 18; step++) {
      const what = step < 2 || !r(4) ? "report" : r(2) ? pick(["tick", "tick", "remove", "carrier", "correct", "allShipped"]) : pick(Object.keys(acts)), before = L.filter(l => !alive(l)).map(l => [l.id, S.one("SELECT blankShippedAt b FROM order_items WHERE id=?", l.id).b]);
      const it = acts[what](); if (!it) continue;
      // Half of them with someone else's change in the middle: anything but the supplier's report while that is being read, and the other way round.
      const supplier = SUPPLIER.includes(what), others = Object.keys(acts).filter(x => x !== "merge" && x !== "relink" && x !== "cancelOrder" && (supplier || what === "cancelOrder" ? !SUPPLIER.includes(x) : r(3) ? SUPPLIER.includes(x) : !SUPPLIER.includes(x)));
      let other = "";
      log.push(what);
      await act(it, r(2) && started ? () => { other = pick(others); const x = acts[other](); if (x) { log.push(`(${other})`); did[other] = (did[other] || 0) + 1; } return x; } : null, 1 + r(12));
      steps++; did[what] = (did[what] || 0) + 1;
      started = started || w.boxes.length > 0;
      if (started && what !== "relink") await look(step, log[log.length - 1]);   // at once, not with the next check
      for (const b of w.boxes) if (b.back) { b.back = false; b.say = b.told; }
      if (!off) await check();
      if (started) await look(step, what + ", then a check");
      if (!off) { const was = dump(); await check(); if (dump() !== was) bad.push([seed, step, what, "the same report changed something", log.join(" ")]); }
      if (before.some(([i, m]) => S.one("SELECT blankShippedAt b FROM order_items WHERE id=?", i).b !== m)) bad.push([seed, step, what, "a line that is off changed", log.join(" ")]);
    }
  }
  ok(`${runs} supplier orders, ${steps} steps, ${hit} with another change in the middle: marks, boxes and orders are what the rules say, at once and after the next check; the same report changes nothing`, !bad.length);
  if (bad.length) { console.log(bad.length, "in", new Set(bad.map(x => x[0])).size, "runs"); bad.slice(0, 8).forEach(x => console.log(JSON.stringify(x))); }
  ok("every kind of step was tried", Object.keys(did).length === 16 || runs < 40);
  if (process.argv[2]) console.log(JSON.stringify(did));
})().catch(e => { console.error(e); process.exit(1); });
