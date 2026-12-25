// The edit windows when a save meets trouble: its answer is lost, the server refuses it, the payment request fails, several
// orders changed at once, or the window is opened again before the last save is through. Nothing typed is lost, nothing is
// saved twice, and what the page says is what happened. The real admin page against the real server.
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { ok } = require("./testlib/check");
const { storefrontPage } = require("./testlib/storefront-page");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");
const { seedSession } = require("./testlib/platform-db.js");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const DANA = "sess_" + "d".repeat(48);

(async () => {
  const S = await budgetShop({ products: 8 });
  // A new isolate for a second try, for saves that race and wherever queries are counted; the rest share one that is
  // running, since each start keeps another copy of the server in memory for as long as the test runs.
  const cold = S.admin, me = (body, o) => S.admin(body, { warm: true, ...o });
  S.d1._raw.exec("INSERT INTO locations (id, name, createdAt, updatedAt) VALUES (1, 'Left chest', 't', 't')");
  S.env.DESIGNS = { get: async () => null, head: async () => null, put: async () => ({}) };
  await seedSession(S.d1, DANA, new Date(Date.now() + 3600e3).toISOString(), { email: "dana@example.com", name: "Dana Sample", role: "admin" });
  const dana = (body) => S.worker.send(S.env, ADMIN_ORIGIN + "/api/orders", { body, headers: { Cookie: "__Host-odd_admin=" + DANA } });
  const load = async (id) => JSON.parse(JSON.stringify((await me({ action: "getOrdersByIds", org: "club", orderIds: [id] }, { warm: true })).body.orders[0]));
  const wait = (ms = 30) => new Promise(r => setTimeout(r, ms));
  const entries = (id, action) => S.d1.q("SELECT detail FROM audit_log WHERE orderId = ? AND action = ? ORDER BY id", id, action).map(x => JSON.parse(x.detail));
  const refused = (r) => r.status === 409 && r.body.code === "changed_since";
  const ship = (orderId, x) => ({ action: "setShippingInfo", org: "club", orderId, shippingAddress: { name: "Alex Sample", line1: "12 Sample Rd", line2: "", city: "Springfield", state: "OH", zip: "45501" }, totalWeightOz: 20, shippingCost: 8, shippingMethod: "USPS", parcelLength: 10, parcelWidth: 8, parcelHeight: 4, ...x });

  // ---- The same save sent twice: the first answer never arrived.
  const [id] = await S.placed(1, 4);
  let o = await load(id), first = o.items[0], cfg = o.items.find(i => i.productId === "p1");
  const line = (i, x) => ({ itemId: i.sheetRow, productId: i.productId, size: i.size, qty: i.qty, personalized: i.personalized, persName: i.persName, ...(i.config && !i.config.plain ? { config: i.config } : {}), ...x });
  const saves = [
    ["Shipping information", ship(id), "order.shipping_set"],
    ["the discount", { action: "setDiscount", orderId: id, amount: 3, note: " Mine " }, "order.discount_set"],
    ["the rush fee", { action: "setRushFee", org: "club", orderId: id, requested: true, pending: false, amount: 11, dueDate: "2031-05-06" }, "order.rush_fee_set"],
    ["Net 30", { action: "setOrderTerms", org: "club", orderId: id, net30: true, termsDays: 30, poNumber: "PO-1" }, "order.terms_set"],
    ["the due date", { action: "setOrderDates", org: "club", orderId: id, dates: {}, dueDate: "2031-05-05" }, "order.dates_changed"],
    ["a customer's name", { action: "updateCustomerInfo", org: "club", orderIds: [id], customerName: "My Name", phone: "555-0100" }, "order.customer_updated"],
    ["Edit items", { action: "editOrder", org: "club", orderId: id, removals: [{ itemId: o.items[3].sheetRow }], updates: [line(first, { qty: 7 }), line(cfg, { qty: 9 })], additions: [{ productId: "p7", size: "OSFA", qty: 2, personalized: true, persName: "Kim" }] }, "order.edited"],
  ];
  const newId = () => crypto.randomUUID(), other = { "order.shipping_set": { shippingCost: 9 }, "order.discount_set": { amount: 4 }, "order.rush_fee_set": { amount: 13 }, "order.terms_set": { poNumber: "PO-9" }, "order.dates_changed": { dueDate: "2031-05-09" }, "order.customer_updated": { customerName: "My Other Name" } };
  other["order.edited"] = { additions: [{ productId: "p7", size: "OSFA", qty: 3, personalized: true, persName: "Kim" }] };
  for (const [what, body, action] of saves) {
    o = await load(id);
    const seen = body.orderIds ? { [id]: o } : o, before = entries(id, action).length, saveId = newId();
    const a = await me({ ...body, seen, saveId });
    const after = await load(id), b = await cold({ ...body, seen, saveId }); await wait();
    ok(`${what}, sent again by the same window: saved once, answered as saved, one audit entry`, a.status === 200 && b.status === 200 && entries(id, action).length === before + 1 && JSON.stringify(await load(id)) === JSON.stringify(after) && b.trips <= BUDGET);
    if (b.status !== 200) console.log("   " + JSON.stringify(b.body));
    ok("…that entry says it went through", entries(id, action).pop().save?.id === saveId && !!entries(id, action).pop().save?.done);
    // Something else typed before the second try.
    const c = await cold({ ...body, ...other[action], seen, saveId }), items = action === "order.edited";
    ok("…with something else in it: refused, saying the first one went through", refused(c) && c.body.earlier === true && c.body.by === "You" && /did go through/.test(c.body.message) && JSON.stringify(await load(id)) === JSON.stringify(after) && c.trips <= BUDGET);
    const past = items ? c.body.past : body.orderIds ? c.body.orders?.[0].past : c.body.past;
    ok(items ? "…with no way to save it anyway, which would add the line again" : "…and saved over it when told to", items ? c.body.mine === false && !past && !/save yours anyway/i.test(c.body.message)
      : (await me({ ...body, ...other[action], seen: body.orderIds ? { [id]: { ...o, past } } : { ...o, past }, saveId })).status === 200 && JSON.stringify(await load(id)) !== JSON.stringify(after));
    // Someone else (or this person's other window) sending just the same is no second try.
    if (items) { const x = await me({ ...body, seen, saveId: newId() }), y = await me({ ...body, seen }); ok("…and another window's, however alike, is asked about", refused(x) && refused(y) && !x.body.earlier && !y.body.earlier); }
  }
  ok("the Audit log screen isn't sent any of this", (await me({ action: "getAuditLog", orderId: id, limit: 50 })).body.entries.every(e => !e.detail || !("save" in e.detail)));

  // ---- Two people add the same item: both lines are wanted, or one of them says no.
  const extra = { productId: "p3", size: "OSFA", qty: 1 }, adding = (orderId, x) => ({ action: "editOrder", org: "club", orderId, removals: [], updates: [], additions: [extra], ...x });
  const count = async (orderId) => (await load(orderId)).items.filter(i => !i.cancelDate && i.productId === "p3").length;
  const [a1, a2, a3] = await S.placed(3, 1), p3s = await count(a1);
  o = await load(a1);
  await dana(adding(a1, { seen: o, saveId: newId() }));
  let second = await me(adding(a1, { seen: o, saveId: newId() }));
  ok("two people add the same item: the second is asked, never answered as saved without it", refused(second) && second.body.by === "Dana Sample" && await count(a1) === p3s + 1);
  second = await me(adding(a1, { seen: { ...o, past: second.body.past }, saveId: newId() }));
  ok("…and theirs is added too when they say so", second.status === 200 && second.body.addedIds?.length === 1 && await count(a1) === p3s + 2);
  // The same save twice at the same moment.
  o = await load(a2);
  const twin = adding(a2, { seen: o, saveId: newId() }), both = await Promise.all([cold(twin), dana(twin)]);
  ok("the same save arriving twice at once: one line", both.every(x => x.status === 200) && await count(a2) === p3s + 1 && entries(a2, "order.edited").length === 1);
  const a2now = await load(a2);
  ok("…and both answers have its new total", both.filter(x => x.body.savedBefore).length === 1 && both.every(x => x.body.total === a2now.total && x.body.priceDiff === both[0].body.priceDiff && x.body.priceDiff > 0));
  const [a4] = await S.placed(1, 3); o = await load(a4);
  await me({ action: "addPayment", orderId: a4, amount: 40, method: "cash", requestId: "pay-a4" });
  const offTwin = { action: "editOrder", org: "club", orderId: a4, removals: [{ itemId: o.items[0].sheetRow, refundAmount: 4, refundMethod: "cash" }], updates: [], additions: [], seen: o, saveId: newId() };
  const offBoth = await Promise.all([cold(offTwin), dana(offTwin)]), offAgain = await cold(offTwin);
  ok("…a line taken off with its refund the same: once", offBoth.every(x => x.status === 200) && offAgain.status === 200 && entries(a4, "order.edited").length === 1 && S.d1.q("SELECT COUNT(*) n FROM order_payments WHERE orderId = ? AND kind = 'refund'", a4)[0].n === 1);

  // ---- A save that failed halfway is not taken for one that went through, whatever the audit log holds.
  const broken = async (on, run) => { S.d1._raw.exec(`CREATE TRIGGER broken BEFORE ${on} BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`); const x = await run().catch(() => ({ status: 500 })); S.d1._raw.exec("DROP TRIGGER broken"); return x; };
  o = await load(a3);
  let body = { action: "setDiscount", orderId: a3, amount: 2, note: "Kept", seen: o, saveId: newId() };
  let failed = await broken("UPDATE OF discountCents ON orders", () => me(body));
  ok("a discount whose save failed after its audit entry was written: the entry doesn't count", failed.status >= 500 && entries(a3, "order.discount_set").length === 1 && !entries(a3, "order.discount_set")[0].save?.done);
  ok("…so the second try saves it", (await me(body)).status === 200 && (await load(a3)).discountAmount === 2 && !!entries(a3, "order.discount_set").pop().save?.done && !entries(a3, "order.discount_set")[0].save?.done);
  o = await load(a3); body = adding(a3, { seen: o, saveId: newId() });
  failed = await broken("INSERT ON order_items", () => me(body));
  ok("an item whose save failed: no line, and no entry saying so", failed.status >= 500 && await count(a3) === p3s && entries(a3, "order.edited").length === 0);
  ok("…so the second try adds it, once", (await me(body)).body.addedIds?.length === 1 && (await me(body)).status === 200 && await count(a3) === p3s + 1);
  o = await load(a3); body = { ...adding(a3, { seen: o, saveId: newId() }), additions: [{ ...extra, qty: 5 }] };
  failed = await broken("UPDATE OF subtotalCents ON orders", () => me(body));
  const again = await cold(body);
  ok("items saved but cut off before the totals: the second try adds nothing and works them out", failed.status >= 500 && again.status === 200 && await count(a3) === p3s + 2 && Math.abs((await load(a3)).itemsSubtotal - (await load(a3)).items.filter(i => !i.cancelDate).reduce((t, i) => t + Number(i.lineTotal), 0)) < 0.005 && again.body.total > o.total);

  // ---- What the second try says about the payment request.
  // ---- Edit items asks for its own save before it writes, and writes nothing ahead of what can refuse it.
  const money = async (orderId) => { const x = await load(orderId); return JSON.stringify([x.items.map(i => [i.qty, i.unitPrice, !!i.cancelDate, i.refundAmount]), x.total, x.netReceived]); };
  const paidOrder = async () => { const [x] = await S.placed(1, 2); await me({ action: "addPayment", orderId: x, amount: (await load(x)).total, method: "cash", requestId: "paid-" + x }); return x; };
  const edit = (orderId, seen, saveId, x) => ({ action: "editOrder", org: "club", orderId, removals: [], updates: [], additions: [], seen, saveId, ...x });
  const b1 = await paidOrder(); o = await load(b1);
  const more = edit(b1, o, newId(), { updates: [line(o.items[0], { qty: o.items[0].qty + 2 })] }), refund20 = [{ itemId: o.items[1].sheetRow, refundAmount: 20, refundMethod: "cash" }];
  await me(more); await dana(edit(b1, await load(b1), newId(), { updates: [line(o.items[0])] })); await wait();
  let was1 = await money(b1);
  let late = await cold({ ...more, updates: [line(o.items[0], { qty: o.items[0].qty + 4 })], removals: refund20 });
  ok("someone put the quantity back, then the same window sends more with a line refunded: refused, and nothing of it written", refused(late) && late.body.earlier === true && late.body.mine === false && await money(b1) === was1 && late.trips <= BUDGET);
  late = await cold(more);
  ok("…the first one again is answered as saved before, and stays as it was put back", late.status === 200 && late.body.savedBefore === true && await money(b1) === was1);
  late = await cold({ ...more, seen: undefined, removals: refund20 });
  ok("…also from a page that says nothing of what it saw", refused(late) && await money(b1) === was1);
  // Two saves of one window under way at once, with different things in them: one is written, whole, and only that one says so.
  for (const [what, x, y] of [["a removal and a quantity", { removals: refund20, updates: [1] }, { updates: [2] }], ["two different removals", { removals: refund20, updates: [1] }, { removals: [0], additions: [extra] }]]) {
    const t = await paidOrder(), t0 = await load(t), saveId = newId();
    const make = (e) => edit(t, t0, saveId, { removals: (e.removals || []).map(r => r ? { ...r, itemId: t0.items[1].sheetRow } : { itemId: t0.items[0].sheetRow, refundAmount: 7, refundMethod: "cash" }), updates: (e.updates || []).map(n => line(t0.items[0], { qty: t0.items[0].qty + n })), additions: e.additions || [] });
    const [a, b] = await Promise.all([cold(make(x)), dana(make(y))]), t1 = await load(t), saved = [a, b].filter(r => r.status === 200), e = a.status === 200 ? x : y;
    const gone = t1.items.filter(i => i.cancelDate).length, back = t1.items.reduce((n, i) => n + (Number(i.refundAmount) || 0), 0);
    ok(`at the same moment, ${what}: one of them is saved, the other says it wasn't and wrote nothing`, saved.length === 1 && !saved[0].body.savedBefore && [a, b].some(r => r.status === 409) && gone === (e.removals || []).length
      && back === (!gone ? 0 : e.removals[0] ? 20 : 7) && t1.items.filter(i => !i.cancelDate).length === 2 - gone + (e.additions || []).length && saved[0].body.total === t1.total && entries(t, "order.edited").length === 1);
  }
  // The entry can't be written: nothing is, whatever the edit has in it, and Save again saves it.
  for (const [what, x] of [["a line taken off", { off: true }], ["a line taken off and one added", { off: true, additions: [extra] }], ["a quantity", { qty: 5 }]]) {
    const t = await paidOrder(), t0 = await load(t), had = await money(t);
    const sent = edit(t, t0, newId(), { removals: x.off ? [{ itemId: t0.items[1].sheetRow, refundAmount: 5, refundMethod: "cash" }] : [], updates: x.qty ? [line(t0.items[0], { qty: x.qty })] : [], additions: x.additions || [] });
    const down = await broken("INSERT ON audit_log WHEN NEW.action = 'order.edited'", () => me(sent)), same = await money(t) === had, again = await cold(sent);
    ok(`${what}, while the audit log can't be written: nothing is saved, and Save again saves it`, down.status >= 500 && same && again.status === 200 && !again.body.savedBefore && (await load(t)).total === again.body.total && entries(t, "order.edited").length === 1);
  }
  // Stopped between the lines taken off and the ones added: it says so, isn't taken for saved, and can be saved again.
  const b2 = await paidOrder(); o = await load(b2);
  const cutOff = edit(b2, o, newId(), { removals: [{ itemId: o.items[1].sheetRow, refundAmount: 5, refundMethod: "cash" }], additions: [extra] });
  failed = await broken("INSERT ON order_items", () => me(cutOff));
  ok("stopped halfway: one entry, marked incomplete, and the total fits the lines", failed.status >= 500 && entries(b2, "order.edited").length === 1 && entries(b2, "order.edited")[0].incomplete === true && !entries(b2, "order.edited")[0].save?.done && (await load(b2)).total < o.total);
  late = await cold(cutOff);
  ok("…the same again asks first, and then saves the rest without a second refund", refused(late) && !late.body.earlier && (await me({ ...cutOff, seen: { ...o, past: late.body.past } })).status === 200 && await count(b2) === 1 + o.items.filter(i => i.productId === "p3").length && (await load(b2)).netReceived === o.netReceived - 5);
  // The database took the first part and its answer was lost: not said to be saved, nor that nothing was.
  const b4 = await paidOrder(); o = await load(b4);
  const batch = S.d1.batch; let dropped = false;
  S.d1.batch = async function (...a) { const x = await batch.apply(this, a); if (!dropped && entries(b4, "order.edited").length) { dropped = true; throw new Error("Network connection lost."); } return x; };
  const half4 = edit(b4, o, newId(), { removals: [{ itemId: o.items[1].sheetRow, refundAmount: 5, refundMethod: "cash" }], additions: [extra] });
  failed = await me(half4); S.d1.batch = batch;
  ok("the first part went in but the database's answer was lost: an error, marked incomplete, with a total that fits", dropped && failed.status >= 500 && entries(b4, "order.edited").length === 1 && entries(b4, "order.edited")[0].incomplete === true && (await load(b4)).total < o.total);
  late = await cold(half4);
  ok("…and saved from there with one refund", refused(late) && (await me({ ...half4, seen: { ...o, past: late.body.past } })).status === 200 && (await load(b4)).netReceived === o.netReceived - 5);
  // Its Worker was stopped there: another try is told to wait, and after a minute is taken as new.
  const b3 = await paidOrder(); o = await load(b3);
  const hung = edit(b3, o, newId(), { updates: [line(o.items[0], { qty: 9 })] });
  S.d1._raw.exec(`INSERT INTO audit_log (createdAt, orgId, orderId, action, detail) VALUES ('${new Date().toISOString()}', 'club', '${b3}', 'order.edited', '{"save":{"id":"${hung.saveId}","open":true}}')`);
  was1 = await money(b3); late = await cold(hung);
  ok("while the last save is still being written: told so, and nothing is saved", late.status === 409 && /still being worked on/.test(late.body.message) && !late.body.code && await money(b3) === was1);
  failed = await broken("UPDATE ON order_items", () => me(hung));
  ok("…one that fails meanwhile leaves the other's entry as it is", failed.status >= 500 && entries(b3, "order.edited").length === 1 && entries(b3, "order.edited")[0].save.open === true && !entries(b3, "order.edited")[0].incomplete);
  S.d1._raw.exec(`UPDATE audit_log SET createdAt = '${new Date(Date.now() - 61000).toISOString()}' WHERE orderId = '${b3}' AND action = 'order.edited'`);
  ok("…a minute later it is", (await me(hung)).status === 200 && (await load(b3)).items[0].qty === 9);

  // In any order: saves whose answer is lost, tries again with the same or something else in them, a colleague's changes, two at
  // once, an audit log that is down. The lines, refunds, total and money kept always are what the answers said.
  let seed = 7; const my = (b) => me(b, { warm: true }); const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % 65536 % n;
  const wrong = [], tally = { ok: 0, before: 0, no: 0 };
  for (let game = 0; game < 24; game++) {
    const t = await paidOrder(), start = await load(t), book = { lines: new Map(start.items.map(i => [i.sheetRow, i.qty])), back: 0, edits: 0 }, log = [];
    let seen = start, saveId = newId(), last = null; const applied = new Map();
    const some = (view) => {
      const live = view.items.filter(i => !i.cancelDate), e = { removals: [], updates: [], additions: [] };
      if (live.length > 1 && rnd(3) === 0) e.removals.push({ itemId: live[live.length - 1].sheetRow, refundAmount: 1 + rnd(5), refundMethod: "cash" });
      if (rnd(3) || !e.removals.length) e.updates.push(line(live[0], { qty: 1 + rnd(9) }));
      if (rnd(4) === 0) e.additions.push({ ...extra, qty: 1 + rnd(3) });
      return e;
    };
    const note = (e, r, id) => {   // what an answer says, in the book
      const key = JSON.stringify([e.removals, e.updates, e.additions]);
      if (r.status !== 200) { tally.no++; return; }
      if (r.body.savedBefore) { tally.before++; if (applied.get(id) !== key) wrong.push(`${game}: said saved before, but it wasn't: ${key}`); return; }
      tally.ok++; book.edits++; if (id) applied.set(id, key);
      for (const x of e.removals) { if (book.lines.delete(x.itemId)) book.back += x.refundAmount; }
      for (const u of e.updates) book.lines.set(u.itemId, u.qty);
      e.additions.forEach((a, i) => book.lines.set(r.body.addedIds[i], a.qty));
    };
    for (let step = 0; step < 9; step++) {
      const kind = rnd(9);
      if (kind < 3 || kind === 8) {   // this window: first try, the same again, or something else
        const e = last && rnd(2) ? last : some(seen); last = e; const a = await my(edit(t, seen, saveId, e)); note(e, a, saveId); log.push("mine");
        if (rnd(2)) { seen = await load(t); saveId = newId(); last = null; log.push("opened"); }   // the answer came: that window is done with
      } else if (kind === 3) { seen = await load(t); saveId = newId(); last = null; log.push("opened"); }
      else if (kind < 6) {   // a colleague puts the first quantity back, or changes something
        const now = await load(t), first = now.items.find(i => !i.cancelDate), then = seen.items.find(i => i.sheetRow === first.sheetRow), e = kind === 4 && then ? { removals: [], updates: [line(first, { qty: then.qty })], additions: [] } : some(now);
        note(e, await dana(edit(t, now, newId(), e))); log.push(kind === 4 ? "put back" : "colleague");
      } else if (kind === 6) {   // the same window twice at once
        const e = last || some(seen), f = rnd(2) ? e : some(seen); last = e;
        const [a, b] = await Promise.all([my(edit(t, seen, saveId, e)), dana(edit(t, seen, saveId, f))]);
        for (const [x, r] of [[e, a], [f, b]].sort((p) => p[1].body.savedBefore ? 1 : -1)) note(x, r, saveId); log.push("two at once");
      } else { const e = some(seen); note(e, await broken("INSERT ON audit_log WHEN NEW.action = 'order.edited'", () => my(edit(t, seen, saveId, e))), saveId); log.push("log down"); }
      const x = await load(t), live = x.items.filter(i => !i.cancelDate), sum = live.reduce((n, i) => n + i.qty * (i.unitPrice + (Number(i.personalizationFee) || 0)), 0);
      const is = JSON.stringify([live.map(i => [i.sheetRow, i.qty]).sort((a, b) => a[0] - b[0]), start.netReceived - book.back, true]);
      const said = JSON.stringify([[...book.lines].sort((a, b) => a[0] - b[0]), Math.round(x.netReceived * 100) / 100, Math.abs(x.total - sum * start.total / start.subtotal) < 0.02 && entries(t, "order.edited").length === book.edits]);
      if (is !== said) { wrong.push(`${game}.${step} ${log.join(", ")}: is ${is}, said ${said}, total ${x.total}`); break; }
    }
  }
  if (wrong.length) console.log("   " + wrong.join("\n   "));
  ok(`tries, colleagues and trouble in any order: the order is always what the answers said (${tally.ok} saved, ${tally.before} saved before, ${tally.no} not)`, !wrong.length && tally.ok > 30 && tally.before > 3 && tally.no > 10);

  const askPay = async (x) => { const [p] = await S.placed(1, 1); const b = adding(p, { seen: await load(p), saveId: newId(), requestPayment: true, ...x }); return [p, b, await me(b)]; };
  let [pay, payBody, r0] = await askPay(), mails = S.stripe.length;
  let r2 = await cold(payBody);
  ok("the payment link was emailed: the second try says so, and none is made again", r0.body.emailSent === true && r2.status === 200 && r2.body.emailSent === true && !r2.body.paymentProblem && r2.body.priceDiff === r0.body.priceDiff && S.stripe.length === mails);
  r2 = await cold({ ...payBody, additions: [{ ...extra, qty: 2 }] });
  ok("…also when it refuses something else", refused(r2) && /was emailed the payment link/.test(r2.body.message));
  const fetch_ = globalThis.fetch;
  globalThis.fetch = async (u, i) => { if (String(u).startsWith("https://api.stripe.com/")) throw new Error("socket hang up"); return fetch_(u, i); };
  [pay, payBody, r0] = await askPay(); globalThis.fetch = fetch_;
  r2 = await cold(payBody);
  ok("it couldn't be made: the second try gives the same reason", !!r0.body.paymentProblem && r2.body.paymentProblem === r0.body.paymentProblem && r2.body.emailSent === false);
  [pay, payBody, r0] = await askPay({ requestPayment: false }); r2 = await cold({ ...payBody, requestPayment: true });
  ok("it wasn't asked for the first time: said", /without a payment request/.test(r2.body.paymentProblem || "") && await count(pay) === p3s + 1);
  [pay, payBody, r0] = await askPay();
  S.d1._raw.exec(`UPDATE audit_log SET detail = json_remove(detail, '$.payment', '$.priceDiff') WHERE orderId = '${pay}' AND action = 'order.edited'`);
  r2 = await cold(payBody);
  ok("cut off while asking: not known, and said so rather than made up", r2.status === 200 && r2.body.paymentUnknown === true && !r2.body.paymentProblem && r2.trips <= BUDGET);
  // Cut off once the lines are in: nothing is called saved before the tax, the large order discount and the total are worked out.
  const four = async () => { const [x] = await S.placed(1, 4); await me({ action: "addPayment", orderId: x, amount: (await load(x)).total, method: "cash", requestId: "four-" + x }); return x; };
  const big = async (x, more) => { const seen = await load(x), at = (p) => seen.items.find(i => i.productId === p); return edit(x, seen, newId(), { removals: [{ itemId: at("p3").sheetRow, refundAmount: 10, refundMethod: "cash" }], updates: [line(at("p1"), { qty: 12 })], additions: [{ productId: "p0", size: "M", qty: 1 }], requestPayment: true, ...more }); };
  const noTax = (run) => broken("UPDATE OF taxCents ON order_items", run), clean = await four(), cleanSaid = await me(await big(clean)), want = (await load(clean)).total, discount = (await load(clean)).largeOrderDiscount;
  const c1 = await four(), had1 = await load(c1), cut1 = await big(c1);
  failed = await noTax(() => me(cut1)); r2 = await noTax(() => cold(cut1));
  ok("cut off before the tax: an error, and another try that can't work it out either doesn't say saved", had1.largeOrderDiscount > 0 && failed.status >= 500 && r2.status === 503 && !r2.body.savedBefore && /Save again/.test(r2.body.message));
  r2 = await cold(cut1); let c1now = await load(c1);
  ok("…the next one finishes it first: the same total, discount and price difference as an edit nothing stopped", r2.status === 200 && r2.body.savedBefore === true && r2.body.total === want && c1now.total === want && c1now.largeOrderDiscount === discount
    && r2.body.priceDiff === cleanSaid.body.priceDiff && r2.body.paymentUnknown === true && r2.trips <= BUDGET && c1now.items.length === had1.items.length + 1);
  const c2 = await four(), cut2 = await big(c2);
  await noTax(() => me(cut2)); r2 = await cold({ ...cut2, additions: [] });
  ok("…also when something else is sent, which is refused", refused(r2) && r2.body.earlier === true && (await load(c2)).total === want);
  const c3 = await four(), seen3 = await load(c3), cut3 = await big(c3, { updates: [], additions: [] });
  await broken("UPDATE OF subtotalCents ON orders", () => me(cut3)); r2 = await cold(cut3);
  ok("only a line taken off, so nothing was owed: nothing is said about a payment", r2.status === 200 && r2.body.savedBefore === true && r2.body.priceDiff < 0 && !r2.body.paymentUnknown && !r2.body.paymentProblem && (await load(c3)).total < seen3.total);
  // Most of the money went back with the line, then the rest failed: "Save mine anyway" doesn't ask for that refund again.
  const c4 = await four(), seen4 = await load(c4), nearly = Math.floor(seen4.total * 0.75), cut4 = await big(c4);
  cut4.removals[0].refundAmount = nearly;
  await broken("INSERT ON order_items", () => me(cut4)); r2 = await cold(cut4);
  const c4said = await cold({ ...cut4, seen: { ...cut4.seen, past: r2.body.past } });
  ok("a big refund that went through before the rest failed isn't asked for twice", refused(r2) && c4said.status === 200 && !c4said.body.savedBefore && (await load(c4)).total === want && Math.abs((await load(c4)).netReceived - (seen4.netReceived - nearly)) < 0.005 && c4said.trips <= BUDGET);
  // Someone typed a discount before the edit was finished: theirs stays, and the total follows from it.
  const c5 = await four(), cut5 = await big(c5);
  await broken("UPDATE OF largeOrderCents ON orders", () => me(cut5)); await me({ action: "setDiscount", orderId: c5, amount: 25, note: "Agreed" });
  r2 = await cold(cut5); const c5now = await load(c5);
  const fresh = await four(); await me(await big(fresh)); await me({ action: "setDiscount", orderId: fresh, amount: 25, note: "Agreed" });
  ok("a discount typed by someone else before the edit is saved again stays, and the total is right", r2.status === 200 && r2.body.savedBefore === true && c5now.discountAmount === 25 && c5now.total === (await load(fresh)).total && r2.body.total === c5now.total);
  // Voided since: left as it is.
  const c6 = await four(), cut6 = await big(c6);
  await noTax(() => me(cut6)); S.d1._raw.exec(`UPDATE orders SET voidedAt = '2026-12-10' WHERE orderId = '${c6}'`);
  const voided = JSON.stringify(S.d1.q("SELECT totalCents, discountCents FROM orders WHERE orderId = ?", c6)); await me(cut6);
  ok("an order voided since isn't worked out again", JSON.stringify(S.d1.q("SELECT totalCents, discountCents FROM orders WHERE orderId = ?", c6)) === voided);
  // The same save twice at once, with a payment asked for: the link's outcome stays in the entry.
  const c7 = await four(), twice = await big(c7), pair = await Promise.all([cold(twice), cold(twice)]);
  ok("the same save twice at once: what became of the payment request is kept", pair.every(x => x.status === 200 && x.body.total === want) && entries(c7, "order.edited").length === 1 && entries(c7, "order.edited")[0].payment?.sent === true && !entries(c7, "order.edited")[0].paymentUnknown);
  o = await load(id);
  await me({ action: "setShippingPaidAmount", org: "club", orderId: id, amount: 5.005 });
  const half = ship(id, { shippingCost: 8.005 }); await me(half);
  ok("half a cent typed is filed as a cent: one's own figure is no one else's change", (await me({ ...half, shippingMethod: "UPS", seen: { ...await load(id), shippingPaidAmount: 5.005, shippingCost: 8.005 } })).status === 200);
  // Something else changed as well, or a refund still to record: not "done already".
  const [r1] = await S.placed(1, 4);
  o = await load(r1);
  await me({ action: "addPayment", orderId: r1, amount: 50, method: "cash", requestId: "pay-1" });
  const off = (x) => ({ action: "editOrder", org: "club", orderId: r1, removals: [{ itemId: o.items[1].sheetRow, ...x }], updates: [], additions: [], seen: o });
  await dana({ ...off(), seen: undefined }); await wait();
  ok("a line taken off by someone else, my refund for it isn't on file: asked about, not lost", refused(await me(off({ refundAmount: 5, refundMethod: "cash" }))) && refused(await me(off())));

  // ---- "Save mine anyway" goes past the change it was shown, and only that.
  o = await load(id);
  const rush = (amount) => ({ action: "setRushFee", org: "club", orderId: id, requested: true, pending: false, amount });
  await dana(rush(21)); await wait();
  let r = await cold({ ...rush(12), seen: o });
  await dana(rush(22)); await wait();
  const past = r.body.past; second = await me({ ...rush(12), seen: { ...o, past } });
  ok("someone changes it again while the question is up: asked again", refused(r) && !!past && refused(second) && (await load(id)).rushFee === 22);
  ok("…and that one, once shown, is replaced", (await me({ ...rush(12), seen: { ...o, past: second.body.past } })).status === 200 && (await load(id)).rushFee === 12);

  // ---- Several orders' customer info: each one that changed is named.
  const many = await S.placed(3, 1), was = Object.fromEntries(await Promise.all(many.map(async i => [i, await load(i)])));
  const bulk = (orderIds, seen, contact = "bulk@example.com") => ({ action: "updateCustomerInfo", org: "club", orderIds, contact, seen });
  for (const [i, n] of [[0, "one"], [2, "three"]]) await dana({ action: "updateCustomerInfo", org: "club", orderIds: [many[i]], contact: n + "@example.com" });
  await wait();
  r = await cold(bulk(many.slice(0, 2), was));
  ok("both changed orders are named, one of them in a later group, and nothing is saved", refused(r) && (r.body.orders || []).map(x => x.orderId).join() === [many[0], many[2]].join() && (r.body.orders || []).every(x => x.by === "Dana Sample" && x.at) && r.body.message.includes(many[2]) && (await load(many[1])).contact !== "bulk@example.com");
  const shown = Object.fromEntries(many.map(i => [i, { ...was[i], past: ((r.body.orders || []).find(x => x.orderId === i) || {}).past }]));
  await dana({ action: "updateCustomerInfo", org: "club", orderIds: [many[1]], contact: "two@example.com" }); await wait();
  r = await cold(bulk(many, shown));
  ok("…saving anyway still asks about one changed since", refused(r) && (r.body.orders || []).map(x => x.orderId).join() === many[1]);
  shown[many[1]].past = ((r.body.orders || [])[0] || {}).past;
  r = await cold(bulk(many, shown));
  ok("…then saves them all", r.status === 200 && (await load(many[0])).contact === "bulk@example.com" && (await load(many[1])).contact === "bulk@example.com");
  // Its groups are sent one after the other with one id: the answer of one lost, all are sent again.
  for (const i of many) was[i] = await load(i);
  const group = (orderIds, contact, x) => ({ ...bulk(orderIds, was, contact), saveId: bulkId, ...x }), bulkId = newId(), logged = () => S.d1.q("SELECT COUNT(*) n FROM audit_log WHERE action = 'order.customer_updated'")[0].n;
  await me(group(many.slice(0, 2), "akron@example.com")); const n0 = logged();
  r = [await me(group(many.slice(0, 2), "akron@example.com")), logged() - n0, await me(group(many.slice(2), "akron@example.com")), logged() - n0];
  ok("a group whose answer was lost isn't written again, and the next one is", r[0].status === 200 && r[1] === 0 && r[2].status === 200 && r[3] === 1 && (await load(many[2])).contact === "akron@example.com");
  r = await cold(group(many.slice(0, 2), "toledo@example.com"));
  ok("…another address in it: told that they went through, each with what saves over it", refused(r) && r.body.earlier === true && r.body.orders?.length === 3 && r.body.orders.every(x => x.past) && /3 orders did go through/.test(r.body.message));
  r = await cold({ ...group(many.slice(0, 2), "toledo@example.com"), seen: Object.fromEntries(many.map(i => [i, { ...was[i], past: r.body.orders?.find(x => x.orderId === i).past }])) });
  ok("…and done when told to", r.status === 200 && (await load(many[1])).contact === "toledo@example.com");
  const lots = Array.from({ length: 150 }, (_, i) => "LOT-" + i);
  S.d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt) VALUES ${lots.map(i => `('${i}', 'club', 'Theirs', 'x@example.com', '2026-01-01T00:00:00Z')`).join()}`);
  r = await cold({ action: "updateCustomerInfo", org: "club", orderIds: lots.slice(0, 100), customerName: "Mine", seen: Object.fromEntries(lots.map(i => [i, { customerName: "Before" }])) });
  ok("150 changed at once: all listed, within the limit on queries", refused(r) && (r.body.orders || []).length === 150 && /and 140 more/.test(r.body.message) && r.trips <= BUDGET);

  // ---- A save changes only what its window shows.
  const [p1] = await S.placed(1, 1), addressOf = () => JSON.parse(S.d1.q("SELECT shippingAddress a FROM orders WHERE orderId = ?", p1)[0].a);
  await me(ship(p1)); await me({ action: "updateCustomerInfo", org: "club", orderIds: [p1], phone: "555-0100" }); await me(ship(p1, { shippingCost: 9 }));
  ok("Shipping information keeps the phone number saved with the customer's info", addressOf().phone === "555-0100" && addressOf().country === "US");
  o = await load(p1); await dana({ action: "updateCustomerInfo", org: "club", orderIds: [p1], phone: "555-0199" });
  ok("…and a new phone number meanwhile neither stops it nor is lost", (await me(ship(p1, { shippingCost: 10, seen: o }))).status === 200 && addressOf().phone === "555-0199");
  await S.db.setLocaleSettings(S.d1, { country: "OTHER", timeZone: "Europe/Paris" });
  const abroad = { name: "Alex", line1: "1 Example Rue", line2: "", city: "Paris", state: "", zip: "75001", country: "US" };
  S.d1._raw.exec(`UPDATE orders SET shippingAddress = '${JSON.stringify({ ...abroad, country: "FR", phone: "555-0111" })}' WHERE orderId = '${p1}'`);
  await me(ship(p1, { shippingAddress: { ...abroad, city: "Lyon" } }));
  ok("outside the US: the country on file stays", addressOf().country === "FR" && addressOf().city === "Lyon" && addressOf().phone === "555-0111");
  S.d1._raw.exec(`UPDATE orders SET shippingAddress = NULL WHERE orderId = '${p1}'`); await me(ship(p1, { shippingAddress: abroad }));
  ok("…and none is made up, whatever an older page sends", !addressOf().country);
  await S.db.setLocaleSettings(S.d1, { country: "US", timeZone: "America/Denver" });

  // ---- Blank links.
  const link = (blankId, seenId, more) => ({ action: "saveBlankLinks", org: "club", productId: "p0", set: [{ productColor: "", productSize: "M", blankId, blankColor: "", blankSize: "M" }], remove: [], ...(seenId === undefined ? {} : { seen: [{ productColor: "", productSize: "M", blankId: seenId, blankColor: "", blankSize: "M" }] }), ...more });
  const linked = () => S.d1.q("SELECT blankId b FROM product_blank_links WHERE productId = 'p0' AND productSize = 'M'")[0].b;
  await dana(link(504, 500)); await wait();
  r = await cold(link(506, 500));
  ok("two people linking the same size to different blanks: the second is asked, told who", refused(r) && r.body.by === "Dana Sample" && r.body.changed.join() === "the blank for M" && linked() === 504);
  ok("…another size isn't stopped, nor the same link again, nor a page that sends nothing", (await me({ ...link(506, 500), set: [{ productColor: "", productSize: "L", blankId: 506, blankColor: "", blankSize: "L" }] })).status === 200 && (await me(link(504, 500))).status === 200 && (await me(link(504))).status === 200);
  ok("…and goes through once told to", (await me(link(506, 500, { past: r.body.past }))).status === 200 && linked() === 506);
  await me(link(500));
  const linkId = newId(), linkOnce = (blankId, x) => me(link(blankId, 500, { saveId: linkId, ...x }));
  const got = [await linkOnce(504), await linkOnce(504), await linkOnce(506)];
  ok("a link sent again by the same window is saved once; another blank in it is refused until told to", got[0].status === 200 && got[1].status === 200 && refused(got[2]) && got[2].body.earlier === true && linked() === 504 && (await linkOnce(506, { past: got[2].body.past })).status === 200 && linked() === 506
    && S.d1.q("SELECT COUNT(*) n FROM audit_log WHERE action = 'product.blank_links_set' AND json_extract(detail, '$.save.id') = ?", linkId)[0].n === 2);
  await me(link(500));
  const prod = async () => JSON.parse(JSON.stringify((await me({ action: "listProducts", org: "club" })).body.products.find(x => x.productId === "p2")));
  const p2 = await prod(), prodId = newId(), saveP2 = (x) => me({ ...p2, action: "updateProduct", org: "club", seen: p2, saveId: prodId, ...x });
  const did = [await saveP2({ name: "Sent once" }), await saveP2({ name: "Sent once" }), await saveP2({ name: "Sent twice" })];
  ok("…a product the same", did[0].status === 200 && did[1].status === 200 && did[1].body.product?.name === "Sent once" && refused(did[2]) && did[2].body.earlier === true && (await prod()).name === "Sent once" && (await saveP2({ name: "Sent twice", seen: { ...p2, past: did[2].body.past } })).status === 200 && (await prod()).name === "Sent twice");

  // ---- The page itself.
  // How long a window waits for a save that isn't answered (6 seconds) is only tried where that is what is looked at: a slow
  // machine can take as long over a save that is.
  const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8"), WAIT = "const ORDER_SAVE_WAIT_MS_ = 6000;";
  ok("a window waits 6 seconds for a save that isn't answered", src.split(WAIT).length === 2);
  const adminJs = Buffer.from(src.replace(WAIT, "var ORDER_SAVE_WAIT_MS_ = 6e5;"));
  class L extends ResourceLoader { fetch(url) { return Promise.resolve(url.includes("/admin.js") ? adminJs : Buffer.from("")); } }
  const net = { lose: "", fail: "", refuse: "", slow: {} }, sent = [];
  const w = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true, beforeParse(win) {
    win.CSS = win.CSS || { escape: (v) => String(v).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c) };
    win.Element.prototype.scrollIntoView = () => {};
    win.fetch = async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : {}, reply = (status, b) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => b, text: async () => JSON.stringify(b) });
      if (!body.action) return reply(200, { status: "admin", business: {}, country: "US" });
      sent.push(body);
      if (net.fail === body.action) { net.fail = ""; throw new TypeError("Failed to fetch"); }
      if (net.refuse === body.action) { net.refuse = ""; return reply(503, { status: "error", message: "Try again in a minute." }); }
      const got = await me(body, { warm: true });
      const slow = net.slow[body.action]; if (slow) await (typeof slow === "number" ? wait(slow) : slow);
      if (net.lose === body.action) { net.lose = ""; throw new TypeError("Failed to fetch"); }
      return reply(got.status, got.body);
    };
  } }).window, d = w.document;
  // What is expected is waited for, however slow the machine; a fixed wait is only for what must not happen.
  const until = async (f, ms = 60000) => { for (const t0 = Date.now(); Date.now() - t0 < ms && !f();) await wait(10); return f(); };
  // An action's answer held back until let go: net.slow[action] = held(), then release().
  let release = () => {}; const held = () => new Promise(go => { release = () => go("now"); });
  await wait(150); await w.loadAdminScript();
  if (await until(() => d.getElementById("adminPassInput"), 5000)) d.querySelector(".admin-pass-overlay .admin-pass-cancel").click();
  await wait(60);
  w.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }];');
  const toasts = []; w.showToast = (m) => toasts.push(String(m));
  // The Orders list on screen, reduced to what the windows need: the loaded orders, read again when a save asks for it.
  const [pid] = await S.placed(1, 4), cache = () => w._ordersCache.club.find(x => x.orderId === pid);
  w._ordersCache = { club: [await load(pid)] };
  w.eval(`refreshOrderRows_ = async (org, ids) => { const d = await adminApi_({ action: "getOrdersByIds", org, orderIds: ids }); window._ordersCache = { ...window._ordersCache, [org]: window._ordersCache[org].map(o => d.orders.find(x => x.orderId === o.orderId) || o) }; };`);
  const box = (css) => until(() => d.querySelector(css)), gone = (css) => until(() => !d.querySelector(css));
  const type = async (css, v) => { const el = await box(css); el.value = v; for (const t of ["input", "change"]) el.dispatchEvent(new w.Event(t, { bubbles: true })); };
  const press = async (css) => { const el = await box(css); el.tagName === "FORM" ? el.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })) : el.click(); };
  // Saves with `button`, the answer to `action` held back (or `ms` late): on when the save is on its way.
  const pressHeld = async (button, action, ms) => { const n = sent.length; net.slow = { [action]: ms || held() }; await press(button); await until(() => sent.slice(n).some(b => b.action === action)); await wait(30); };
  const asked = () => d.querySelector("[data-changed]"), clear = () => d.querySelectorAll(".admin-modal, .admin-pass-overlay").forEach(x => x.remove());
  const QTY = '[data-field="qty"]';
  const wins = [
    ["Edit items", "editOrder", () => w.editOrder("club", pid), QTY, "#editOrderSave", (x) => String(x.items[0].qty), ["3", "4", "5", "6"]],
    ["Shipping information", "setShippingInfo", () => w.setShippingInfo("club", pid), "#shipLine2", "#shipSave", (x) => (x.shippingAddress || {}).line2, ["Unit 1", "Unit 2", "Unit 3", "Unit 4"]],
    ["Edit customer info", "updateCustomerInfo", () => w.bulkEditCustomerInfo("club", [pid]), "#ecName", "#editCustForm", (x) => x.customerName, ["Name One", "Name Two", "Name Three", "Name Four"]],
  ];
  await me(ship(pid)); w._ordersCache.club = [await load(pid)];
  for (const [what, action, open, field, button, read, v] of wins) {
    const filed = async () => read(await load(pid));
    // Opened again at once, before the first answer or the list are through.
    net.slow = { [action]: 120, getOrdersByIds: 120 };
    open(); await type(field, v[0]); await press(button); await gone(field);
    open(); await type(field, v[1]); await press(button); await gone(field); await until(() => asked() || read(cache()) === v[1]); await wait(100);
    ok(`${what}: opened again before the last save is through, it starts from what was saved and never asks`, !asked() && await filed() === v[1] && read(cache()) === v[1]);
    clear(); net.slow = {}; toasts.length = 0;
    // Refused, then unreachable: the window comes back with what was typed.
    for (const how of ["refuse", "fail"]) {
      open(); await type(field, v[2]); net[how] = action; await press(button); await until(() => toasts.length); await box(field); await wait(30);
      ok(`…${how === "refuse" ? "refused by the server" : "the server out of reach"}: said, and the window is back as typed`, toasts.length === 1 && !!d.querySelector(field) && d.querySelector(field).value === v[2] && await filed() === v[1]);
      clear(); toasts.length = 0;
    }
    // Saved, but the answer is lost: pressing Save again is enough.
    open(); await type(field, v[3]); net.lose = action; await press(button); await until(() => toasts.length); await box(field); await wait(30);
    const n = S.d1.q("SELECT COUNT(*) n FROM audit_log")[0].n;
    if (d.querySelector(field)) await press(button);
    await gone(field); await until(() => asked() || toasts.length > 1); await wait(80);
    ok("…the answer lost: Save again, and it's done, with nothing recorded twice", !asked() && !d.querySelector(field) && await filed() === v[3] && S.d1.q("SELECT COUNT(*) n FROM audit_log")[0].n === n && toasts.length === 2);
    clear(); w._ordersCache.club = [await load(pid)];
  }
  ok("the page sends no country and no phone with Shipping information", sent.filter(b => b.action === "setShippingInfo").every(b => !("country" in b.shippingAddress) && !("phone" in b.shippingAddress)));

  // The answer lost, then something else typed before Save is pressed again.
  w._ordersCache.club = [await load(pid)]; toasts.length = 0; clear();
  const lines0 = (await load(pid)).items.filter(i => !i.cancelDate).length;
  w.editOrder("club", pid); await box(QTY);
  if (d.querySelector("#editOrderAddItem")) d.querySelector("#editOrderAddItem").click();
  await type(QTY, "8"); net.lose = "editOrder"; await press("#editOrderSave"); await until(() => toasts.length); await box(QTY); await wait(30);
  await type(QTY, "9"); await press("#editOrderSave"); await until(asked);
  const told = asked() ? asked().closest(".admin-modal").textContent : "";
  ok("Edit items saved with its answer lost, then changed: told that it went through, with no Save mine anyway", /earlier save did go through/.test(told) && !d.querySelector('[data-changed="mine"]') && (await load(pid)).items[0].qty === 8);
  if (asked()) d.querySelector('[data-changed="theirs"]').click(); await until(() => d.querySelector(QTY) && !asked()); await wait(60);
  ok("…Show it as it is now has the first save in it", (d.querySelector(QTY) || {}).value === "8" && (await load(pid)).items.filter(i => !i.cancelDate).length >= lines0);
  clear(); w._ordersCache.club = [await load(pid)]; toasts.length = 0;

  // Clicks while a save is on its way: one window, and it doesn't wait for ever.
  const windows = (css) => d.querySelectorAll(css).length, ship2 = () => w.setShippingInfo("club", pid);
  ship2(); await type("#shipLine2", "Slow one"); await pressHeld("#shipSave", "setShippingInfo");
  ship2(); ship2(); w.editOrder("club", pid); ship2();
  await wait(100); const early = windows("#shipSave") + windows("#editOrderSave"); release();
  await until(() => windows("#shipSave")); await wait(150);
  ok("four clicks during a save: one window, once it is saved, and the page said it was waiting", early === 0 && windows("#shipSave") === 1 && windows("#editOrderSave") === 0 && d.querySelector("#shipLine2").value === "Slow one" && toasts.some(t => /Waiting for the last save/.test(t)) && !d.querySelector("[data-late-save]"));
  clear(); w.editOrder("club", pid); w.editOrder("club", pid); await box(QTY); await wait(100);
  ok("…and two clicks on Edit items with nothing on its way open one", windows("#editOrderSave") === 1);
  clear(); ship2(); await type("#shipLine2", "Never"); await pressHeld("#shipSave", "setShippingInfo", 1e8); w.ORDER_SAVE_WAIT_MS_ = 6000;
  const t0 = Date.now(); ship2(); await until(() => windows("#shipSave"));
  const took = Date.now() - t0, note = (d.querySelector("[data-late-save]") || {}).textContent || "";
  ok("a save that is never answered: the next window opens after some seconds, with a note", windows("#shipSave") === 1 && took < 60000 && /hasn't been answered/.test(note));
  clear(); toasts.length = 0; w.editOrder("club", pid); await box(QTY);
  ok("…and the ones after it at once", !toasts.some(t => /Waiting for the last save/.test(t)) && !!d.querySelector("[data-late-save]"));
  w.ORDER_SAVE_WAIT_MS_ = 6e5; clear(); net.slow = {}; w.eval("_orderSaves_.clear()"); w._ordersCache.club = [await load(pid)]; toasts.length = 0;

  // One waiting its turn is dropped by Escape, by leaving the page, and by another window opened meanwhile.
  const slowShip = async (line2) => { clear(); w._ordersCache.club = [await load(pid)]; toasts.length = 0; ship2(); await type("#shipLine2", line2); await pressHeld("#shipSave", "setShippingInfo"); };
  for (const [what, drop] of [
    ["Escape", () => d.body.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }))],
    ["another page", () => { w.location.hash = "#home"; }],
    ["another window", () => w.showOrderDates_("club", pid)],
  ]) {
    await slowShip("Wait " + what); ship2(); await wait(60); const none = !windows("#shipSave") && /Waiting for the last save/.test(toasts.join()); drop(); await wait(30); release(); await wait(600);
    ok(`a window waiting for the last save, then ${what}: it doesn't open afterwards`, none && !windows("#shipSave") && windows('[role="dialog"]') === (what === "another window" ? 1 : 0));
  }
  clear(); w.editOrder("club", pid); d.body.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await wait(200);
  ok("…nor Edit items after Escape while it is getting its products", !windows("#editOrderSave"));
  // A save that fails late, with another window open by then: that one is left alone, and this one comes back after it.
  for (const [what, action, open, field, button] of wins) {
    clear(); net.slow = {}; w._ordersCache.club = [await load(pid)]; toasts.length = 0;
    const theirs = what === "Edit customer info" ? ["#shipLine1", ship2] : ["#ecName", () => w.bulkEditCustomerInfo("club", [pid])], v = what === "Edit items" ? "13" : "Typed first";
    open(); await type(field, v); net.lose = action; await pressHeld(button, action);
    w.eval("_orderSaves_.clear()"); theirs[1](); await type(theirs[0], "Typed second"); release(); await until(() => /What you typed is kept/.test(toasts.join())); await wait(150);
    const alone = windows('[role="dialog"]') === 1 && d.querySelector(theirs[0]).value === "Typed second" && !d.querySelector(field) && /What you typed is kept/.test(toasts.join());
    d.querySelector(".admin-modal, .admin-pass-overlay").remove(); await box(field);
    ok(`${what} failing late: the window open by then stays alone, and it comes back as typed when that one is closed`, alone && windows('[role="dialog"]') === 1 && (d.querySelector(field) || {}).value === v);
  }
  // The same for the question about someone else's change.
  clear(); net.slow = {}; w._ordersCache.club = [await load(pid)]; toasts.length = 0;
  ship2(); await type("#shipLine2", "Mine, late"); await dana(ship(pid, { shippingAddress: { ...ship(pid).shippingAddress, line2: "Theirs" } })); await pressHeld("#shipSave", "setShippingInfo");
  w.eval("_orderSaves_.clear()"); w.bulkEditCustomerInfo("club", [pid]); await type("#ecName", "Typed second"); release(); await wait(600);
  const quiet = !asked() && windows('[role="dialog"]') === 1; d.querySelector(".admin-modal, .admin-pass-overlay").remove(); await until(asked);
  if (asked()) d.querySelector('[data-changed="back"]').click(); await box("#shipLine2");
  ok("…a question about it waits too, and nothing typed is lost", quiet && windows('[role="dialog"]') === 1 && (d.querySelector("#shipLine2") || {}).value === "Mine, late");
  clear(); net.slow = {}; w.eval("_orderSaves_.clear()"); w._ordersCache.club = [await load(pid)]; toasts.length = 0;

  // Edit items → save and ask to pay, when the asking fails.
  const real = globalThis.fetch, key = S.env.STRIPE_SECRET_KEY;
  const stripeDown = async (u, i) => String(u).startsWith("https://api.stripe.com/") ? { ok: false, status: 500, json: async () => ({ error: { message: "Stripe is down" } }), text: async () => "down", headers: { get: () => null } } : real(u, i);
  let q = 20;
  for (const [what, before, after, why] of [
    ["Stripe down", () => { globalThis.fetch = stripeDown; }, () => { globalThis.fetch = real; }, /payment link couldn't be made/],
    ["Stripe throwing", () => { globalThis.fetch = async (u, i) => { if (String(u).startsWith("https://api.stripe.com/")) throw new Error("socket hang up"); return real(u, i); }; }, () => { globalThis.fetch = real; }, /payment link couldn't be made/],
    ["Stripe not set up", () => { delete S.env.STRIPE_SECRET_KEY; }, () => { S.env.STRIPE_SECRET_KEY = key; }, /Stripe isn't set up/],
    ["no email on the order", () => me({ action: "updateCustomerInfo", org: "club", orderIds: [pid], contact: "by phone" }), () => me({ action: "updateCustomerInfo", org: "club", orderIds: [pid], contact: "alex@example.com" }), /no valid email/],
  ]) {
    await before(); w._ordersCache.club = [await load(pid)]; toasts.length = 0;
    const n = entries(pid, "order.edited").length;
    w.editOrder("club", pid); await type(QTY, String(++q)); await press("#editOrderPay"); await until(() => toasts.length && cache().items[0].qty === q); await wait(120);
    await after();
    ok(`${what}: the edit is saved, on record, and the page says the customer wasn't asked and why`, (await load(pid)).items[0].qty === q && entries(pid, "order.edited").length === n + 1 && entries(pid, "order.payment_request_failed").length > 0 && toasts.length === 1 && /changes are saved, but the customer wasn't asked to pay/.test(toasts[0]) && why.test(toasts[0]));
    ok("…the page has the new numbers, and the next save goes through", !d.querySelector(QTY) && cache().items[0].qty === q && await (async () => { w.editOrder("club", pid); await type(QTY, String(++q)); await press("#editOrderSave"); await gone(QTY); await until(() => asked() || cache().items[0].qty === q); await wait(50); return !asked() && (await load(pid)).items[0].qty === q; })());
    clear();
  }
  w._ordersCache.club = [await load(pid)]; toasts.length = 0;
  w.editOrder("club", pid); await type(QTY, String(++q)); await press("#editOrderPay"); await until(() => toasts.length); await wait(60);
  ok("with Stripe back, the link goes out as before", /Payment link emailed to customer/.test(toasts[0]) && entries(pid, "order.edited").pop().paymentRequested === true);

  // A line someone took off while it was being changed.
  await wait(100); w._ordersCache.club = [await load(pid)]; toasts.length = 0;
  const target = cache().items.find(i => !i.cancelDate);
  w.editOrder("club", pid); await type(QTY, "33");
  await dana({ action: "editOrder", org: "club", orderId: pid, removals: [{ itemId: target.sheetRow }], updates: [], additions: [] });
  await press("#editOrderSave"); await until(asked); if (asked()) d.querySelector('[data-changed="mine"]').click(); await until(() => toasts.length); await box(QTY); await wait(50);
  ok("Save mine anyway on a line that's gone: said, and the window is still there as typed", /already taken off this order/.test(toasts[0]) && !!d.querySelector(QTY) && d.querySelector(QTY).value === "33");
  clear();

  // Several orders in the page's own question.
  w._ordersCache.club = await Promise.all(many.map(load));
  w.bulkEditCustomerInfo("club", many); await box("#ecName");
  for (const i of [0, 1]) await dana({ action: "updateCustomerInfo", org: "club", orderIds: [many[i]], customerName: "Theirs " + i });
  await wait(); await type("#ecName", "Mine"); await press("#editCustForm"); await until(asked);
  const words = (asked() || d.body).closest(".admin-modal, body").textContent;
  ok("the question lists every changed order, with who", /2 orders were changed/.test(words) && words.includes(many[0]) && words.includes(many[1]) && !words.includes(many[2]) && (words.match(/Dana Sample/g) || []).length === 2);
  await dana({ action: "updateCustomerInfo", org: "club", orderIds: [many[2]], customerName: "Theirs 2" }); await wait();
  if (asked()) d.querySelector('[data-changed="mine"]').click(); await gone("[data-changed]"); await until(asked);
  ok("…one changed while it was up is asked about next", asked() && asked().closest(".admin-modal").textContent.includes(many[2]) && (await load(many[0])).customerName === "Theirs 0");
  if (asked()) d.querySelector('[data-changed="mine"]').click(); await gone("[data-changed]"); for (let i = 0; i < 300 && !asked() && (await load(many[2])).customerName !== "Mine"; i++) await wait(20);
  ok("…and then all are saved", !asked() && (await Promise.all(many.map(load))).every(x => x.customerName === "Mine"));
  clear();

  // The product form's blank links.
  // Opened by its address only, as the page does it: called for as well, two loads overlap and the later one replaces the form.
  const FORM = "#catalog/orgs/club/products/p0/edit", blankM = () => d.querySelector('.bl-blank[data-ps="M"]');
  const form = async () => { const old = blankM(); w._adminProductRegistry = {}; w.location.hash = FORM; await until(() => blankM() && blankM() !== old && w.location.hash === FORM); await wait(30); };
  const pick = async (id) => { const s = d.querySelector('.bl-blank[data-ps="M"]'); s.value = String(id); s.dispatchEvent(new w.Event("change", { bubbles: true })); await wait(20); };
  await form(); await dana(link(504)); await wait(); await pick(506);
  w.submitProductForm("club", true); await until(asked);
  ok("the product form: someone else's blank link is told, and that the rest is saved", !!asked() && /the blank for M/.test(asked().closest(".admin-modal").textContent) && /rest of the product is saved/.test(asked().closest(".admin-modal").textContent) && linked() === 504);
  if (asked()) d.querySelector('[data-changed="back"]').click(); await until(() => /not saved/.test((d.getElementById("prodFormError") || {}).textContent)); await wait(30);
  ok("…Back keeps the form and says so", /Blank links: not saved/.test(d.getElementById("prodFormError").textContent) && d.querySelector('.bl-blank[data-ps="M"]').value === "506");
  ok("…and it counts as unsaved, so leaving asks", w._prodFormDirty === true);
  w.submitProductForm("club", true); await until(asked); if (asked()) d.querySelector('[data-changed="theirs"]').click(); await wait(300); await until(() => (d.querySelector('.bl-blank[data-ps="M"]') || {}).value === "504");
  ok("…Load theirs shows theirs", (d.querySelector('.bl-blank[data-ps="M"]') || {}).value === "504");
  await pick(506); await w.submitProductForm("club", true); await until(() => asked() || linked() === 506); await wait(100);
  ok("…and from there it saves", !asked() && linked() === 506);
  await form(); await type("#prodFormName", "Renamed once"); await type("#prodFormFeatures", "Soft\nWarm"); net.lose = "updateProduct"; await w.submitProductForm("club", true);
  const said = d.getElementById("prodFormError").textContent, edits = () => S.d1.q("SELECT COUNT(*) n FROM audit_log WHERE action = 'product.updated'")[0].n, had = edits();
  await w.submitProductForm("club", true); await wait(80);
  ok("the form's own save with its answer lost: Save again, and it's done", /Couldn't reach/.test(said) && !asked() && edits() === had && S.d1.q("SELECT name FROM products WHERE productId = 'p0'")[0].name === "Renamed once");

  // The product list answering after another page took its place: that page is left alone, whatever the answer is.
  for (const [what, how] of [["an error", "refuse"], ["no answer", "lose"], ["the list", ""]]) {
    clear(); net.slow = { listProducts: 200 }; if (how) net[how] = "listProducts";
    const app = d.getElementById("app");
    const late = w.renderProductList(app, "club").then(() => "done", e => String(e));
    await wait(50); app.innerHTML = '<p id="elsewhere">Another page</p>';
    ok(`a product list that answers late (${what}) leaves the next page alone`, await late === "done" && app.innerHTML === '<p id="elsewhere">Another page</p>');
  }
  net.slow = { listProducts: 250 }; w.location.hash = "#home"; await wait(50); await form();
  ok("a form whose product list is slow opens once, and stays", !!blankM() && (await wait(400), !!blankM() && !!d.getElementById("prodFormName")));
  net.slow = {};
  w.close();
  process.exit();
})().catch(e => { console.error(e); process.exit(1); });
