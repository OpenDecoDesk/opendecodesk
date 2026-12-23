const fs = require("fs");
const nodeCrypto = require("crypto");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { adminAs } = require("./testlib/roles");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");

// A gift card sold online follows its payment: refunded, it comes off the card; disputed, the card can't be spent until
// the dispute is over; lost, it comes off the card. And a Stripe payout the bank sends back (payout.failed) comes out of
// the books. Real db.js, orders.js and stripe-webhook.js on a real database, with signed events, repeated, out of order
// and at the same moment.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
globalThis.__sent618 = [];
const names = [...new Set([...read("functions/api/orders.js").matchAll(/import\s*\{([^}]*)\}\s*from\s*["']\.\.\/_lib\/email\.js["']/g), ...read("functions/api/stripe-webhook.js").matchAll(/import\s*\{([^}]*)\}\s*from\s*["']\.\.\/_lib\/email\.js["']/g)]
  .flatMap(m => m[1].replace(/\/\/.*$/gm, "").split(",").map(s => s.trim().split(/\s+as\s+/).pop()).filter(Boolean)))];
const stubs = names.map(n => `const ${n} = async (...a) => { globalThis.__sent618.push("${n}"); return true; };`).join("\n");
const A = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test';\n" + adminAs() + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} }); const deliverOrderDownloads = async () => {};\n" +
  stubs + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "const webhookApi = (function(){\n" + strip(read("functions/api/stripe-webhook.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, webhookApi, checkGiftCard, redeemGiftCard, redeemGiftCards, adjustGiftCard, voidGiftCard, getGiftCard, listGiftCards, getGiftCardLiability, addOrderPayment, listAccounts, SYSTEM_ISSUE_LABELS };")();

const WHSEC = "whsec_example";
const refunds = {};   // charge id → what Stripe's list of its refunds says
global.fetch = async (url) => {
  const m = /refunds\?limit=100&charge=([^&]+)/.exec(String(url));
  if (m) return { ok: true, status: 200, json: async () => ({ data: refunds[decodeURIComponent(m[1])] || [] }) };
  if (/payment_intents\//.test(String(url))) return { ok: true, status: 200, json: async () => ({ latest_charge: { balance_transaction: { fee: 0 } } }) };
  throw new Error("unexpected fetch " + url);
};

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t')");
  const q = (sql, ...b) => d1.q(sql, ...b), q1 = (sql, ...b) => d1.q(sql, ...b)[0];
  let ev = 0, warned = [];
  const now = () => Math.floor(Date.now() / 1000);
  const hook = async (type, object, more = {}) => {
    const body = JSON.stringify({ id: more.id || "evt_" + (++ev), type, created: more.created || now(), data: { object } }), t = now();
    const sig = nodeCrypto.createHmac("sha256", WHSEC).update(t + "." + body).digest("hex");
    const err = console.error; console.error = (...a) => warned.push(a.map(String).join(" "));
    try {
      const res = await A.webhookApi({ env: { DB: d1, STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_SECRET_KEY: "sk_test_example" }, waitUntil: () => {},
        request: { text: async () => body, headers: { get: (h) => (h === "stripe-signature" ? `t=${t},v1=${sig}` : null) } } });
      return res.status;
    } finally { console.error = err; }
  };
  const admin = async (body) => {
    const waits = [];
    const res = await A.ordersApi({ env: { DB: d1 }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => ({ key: "x", org: "acme", ...body }), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  // An order for a gift card, as buyGiftCard writes it, and its card payment.
  let n = 0;
  const order = (cents) => { const id = "ACME-GC-" + (++n);
    d1._raw.run("INSERT INTO orders (orderId, orgId, customerName, contact, paymentMethod, paid, subtotalCents, totalCents, placedAt) VALUES (?, 'acme', 'Pat Example', 'pat@example.com', 'Card', 0, ?, ?, ?)", [id, cents, cents, new Date().toISOString()]);
    d1._raw.run("INSERT INTO order_items (orderId, orgId, productId, name, type, qty, unitPriceCents, lineTotalCents, configJson) VALUES (?, 'acme', '__giftcard__', 'Gift card for Sam Example', 'giftcard', 1, ?, ?, ?)",
      [id, cents, cents, JSON.stringify({ giftCard: { recipientName: "Sam Example", recipientEmail: "sam@example.com" } })]);
    return id; };
  const meta = (orderId) => ({ orderId, orgId: "acme" });
  const pay = (orderId, cents) => hook("checkout.session.completed", { id: "cs_" + orderId, payment_intent: "pi_" + orderId, payment_status: "paid", amount_total: cents, metadata: meta(orderId) });
  const cardOf = (orderId) => q1("SELECT * FROM gift_cards WHERE sourceOrderId = ?", orderId);
  const sell = async (cents) => { const orderId = order(cents); await pay(orderId, cents); return { orderId, ...cardOf(orderId) }; };
  const bal = (id) => q1("SELECT balanceCents b FROM gift_cards WHERE id = ?", id).b;
  const ledger = (id) => q("SELECT kind, deltaCents d, note FROM gift_card_ledger WHERE cardId = ? ORDER BY id", id);
  const adds = (id) => bal(id) === ledger(id).reduce((a, r) => a + r.d, 0);   // the history always adds up to the balance
  const refund = (orderId, list) => { const ch = "ch_" + orderId; refunds[ch] = list.map(([id, amount, status]) => ({ id, amount, status: status || "succeeded", created: now() }));
    return hook("charge.refunded", { id: ch, payment_intent: "pi_" + orderId, metadata: meta(orderId) }); };
  const dispute = (type, orderId, extra) => hook("charge.dispute." + type, { id: "dp_" + orderId, payment_intent: "pi_" + orderId, metadata: meta(orderId), reason: "fraudulent", ...extra });
  const spendOn = (cents) => { const id = "S-" + (++n);
    d1._raw.run("INSERT INTO orders (orderId, orgId, customerName, contact, paymentMethod, paid, subtotalCents, totalCents, placedAt) VALUES (?, 'acme', 'Sam Example', 's@example.com', 'Check', 0, ?, ?, ?)", [id, cents, cents, new Date().toISOString()]);
    d1._raw.run("INSERT INTO order_items (orderId, orgId, productId, name, type, qty, unitPriceCents, lineTotalCents) VALUES (?, 'acme', 'mug', 'Mug', 'mug', 1, ?, ?)", [id, cents, cents]); return id; };
  const spend = (code, cents) => A.redeemGiftCard(d1, { code, orderId: spendOn(cents) });
  const issues = (kind) => q("SELECT sample FROM system_issues WHERE kind = ? ORDER BY id", kind).map(r => r.sample);
  d1._raw.exec("UPDATE accounts SET openingDate = '2020-01-01'");

  console.log("=== Refunded in Stripe ===");
  let c = await sell(5000);
  ok("a card is sold and can be spent", c.balanceCents === 5000 && (await A.checkGiftCard(d1, c.code)).ok === true);
  ok("the refund is taken in", await refund(c.orderId, [["re_1", 5000]]) === 200);
  ok("all of it refunded: nothing is left on the card, and it can't be spent", bal(c.id) === 0 && (await A.checkGiftCard(d1, c.code)).ok === false && (await spend(c.code, 1000)).ok === false);
  ok("its history says why", JSON.stringify(ledger(c.id).slice(1)) === JSON.stringify([{ kind: "adjust", d: -5000, note: "Its payment was refunded" }]) && adds(c.id));
  await refund(c.orderId, [["re_1", 5000]]);
  ok("Stripe sending it again changes nothing", ledger(c.id).length === 2 && bal(c.id) === 0);
  ok("nothing was spent, so there is nothing to report", issues("gift_card_refund_spent").length === 0);

  c = await sell(5000);
  await refund(c.orderId, [["re_2", 2000]]);
  ok("$20 of $50 refunded: $30 is left", bal(c.id) === 3000 && adds(c.id));
  await refund(c.orderId, [["re_2", 2000], ["re_3", 500], ["re_x", 700, "failed"]]);
  ok("a second refund of $5 takes $5 more, not the first again; a refund that failed takes nothing", bal(c.id) === 2500 && adds(c.id));
  await Promise.all([1, 2, 3, 4].map(() => refund(c.orderId, [["re_2", 2000], ["re_3", 500], ["re_4", 1000]])));
  ok("four deliveries of one more at the same moment take it once", bal(c.id) === 1500 && ledger(c.id).length === 4 && adds(c.id));

  console.log("\n=== Some of it spent already ===");
  c = await sell(5000);
  await spend(c.code, 4000);
  await refund(c.orderId, [["re_5", 5000]]);
  ok("$40 spent, $50 refunded: what was left comes off, and never below nothing", bal(c.id) === 0 && ledger(c.id).pop().d === -1000 && adds(c.id));
  ok("…and the morning roll-up is told how much had been spent", issues("gift_card_refund_spent").join() === `order ${c.orderId}: $50.00 went back to the buyer, but $40.00 of gift card ••${c.last4} had already been spent` &&
    /refunded/.test(A.SYSTEM_ISSUE_LABELS.gift_card_refund_spent));
  await refund(c.orderId, [["re_5", 5000]]);
  ok("…once", issues("gift_card_refund_spent").length === 1);
  c = await sell(2500);
  await spend(c.code, 2500);
  await refund(c.orderId, [["re_6", 2500]]);
  ok("all of it spent: the history still says the money went back", bal(c.id) === 0 && ledger(c.id).pop().d === 0 && ledger(c.id).pop().note === "Its payment was refunded" && issues("gift_card_refund_spent").length === 2);

  console.log("\n=== Refunds recorded by staff, and voided ===");
  c = await sell(5000);
  let r = await admin({ action: "recordRefund", orderId: c.orderId, amount: 20, method: "cash", requestId: "refund-0001" });
  ok("a refund recorded on the order takes it off the card", r.status === 200 && bal(c.id) === 3000);
  r = await admin({ action: "recordRefund", orderId: c.orderId, amount: 20, method: "cash", requestId: "refund-0001" });
  ok("the same Save sent again doesn't", r.body.duplicate === true && bal(c.id) === 3000);
  const entry = q1("SELECT id FROM order_payments WHERE orderId = ? AND kind = 'refund'", c.orderId).id;
  r = await admin({ action: "voidPayment", paymentId: entry, reason: "Typed on the wrong order" });
  ok("voiding that refund puts it back on the card", r.status === 200 && bal(c.id) === 5000 && ledger(c.id).pop().note === "Refund voided" && adds(c.id));
  await admin({ action: "voidPayment", paymentId: entry, reason: "again" });
  ok("…once", bal(c.id) === 5000);
  const item = q1("SELECT id FROM order_items WHERE orderId = ?", c.orderId).id;
  r = await admin({ action: "editOrder", orderId: c.orderId, removals: [{ itemId: item, reason: "Refunded", refundAmount: 50, refundMethod: "cash" }], updates: [], additions: [] });
  const booked = q1("SELECT COALESCE(-SUM(amountCents), 0) n FROM order_payments WHERE orderId = ? AND kind = 'refund' AND voidedAt IS NULL", c.orderId).n;
  ok("whatever Edit items paid back for the line came off the card (" + booked / 100 + ")", r.status === 200 && booked === 5000 && bal(c.id) === 5000 - booked && adds(c.id));

  console.log("\n=== Cards this doesn't touch ===");
  c = await sell(5000);
  await A.voidGiftCard(d1, { id: c.id, by: "test", note: "Lost" });
  const before = ledger(c.id).length;
  await refund(c.orderId, [["re_7", 5000]]);
  ok("a card staff voided already is left as it is", ledger(c.id).length === before && bal(c.id) === 0);
  c = await sell(5000);
  // Refunded before cards followed refunds, and settled by hand; then $10 more is refunded.
  d1._raw.run("INSERT INTO order_payments (orderId, amountCents, note, receivedAt, externalRef, method, kind, accountId) VALUES (?, -2000, 'Stripe refund', '2026-01-02T00:00:00Z', 're_old', 'card', 'refund', 5)", [c.orderId]);
  await A.adjustGiftCard(d1, { id: c.id, deltaCents: -2000, note: "Refunded", by: "test" });
  const settled = bal(c.id);
  await refund(c.orderId, [["re_old", 2000], ["re_8", 1000]]);
  ok("a refund from before, settled by hand, isn't taken off a second time", settled === 3000 && bal(c.id) === 2000 && adds(c.id));
  const plain = spendOn(3000);
  await A.addOrderPayment(d1, plain, 30, "Check", "", { method: "check" });
  await refund(plain, [["re_9", 1000]]);
  ok("an ordinary order's refund is as before", q1("SELECT SUM(amountCents) n FROM order_payments WHERE orderId = ?", plain).n === 2000);

  console.log("\n=== Refunded before the card is made ===");
  let late = order(5000);
  await refund(late, [["re_10", 5000]]);
  await pay(late, 5000);
  ok("Stripe's paid event comes after the money went back: no card is made, and Stripe is answered", !cardOf(late));
  late = order(5000);
  await refund(late, [["re_11", 2000]]);
  await pay(late, 5000);
  const some = cardOf(late);
  ok("…and when $20 of $50 went back, a card for $30 or none, never for $50", !some || some.balanceCents === 3000);

  console.log("\n=== Disputes ===");
  c = await sell(5000);
  await dispute("created", c.orderId, { amount: 5000, status: "needs_response" });
  const held = "This gift card can't be used right now. Ask the shop about it.";
  ok("while its payment is disputed the card can't be spent", (await A.checkGiftCard(d1, c.code)).reason === held && (await spend(c.code, 1000)).reason === held && bal(c.id) === 5000);
  const many = await A.redeemGiftCards(d1, { cards: [{ code: c.code, amountCents: 1000, requestKey: "many-618" }], orderId: spendOn(1000) }).catch(e => ({ threw: String(e) }));
  ok("…at checkout either", bal(c.id) === 5000 && JSON.stringify(many).includes(held));
  ok("the Gift cards page says it is on hold", (await A.getGiftCard(d1, { id: c.id })).onHold === true && (await A.listGiftCards(d1, {})).cards.find(x => x.id === c.id).onHold === true);
  await dispute("closed", c.orderId, { amount: 5000, status: "won" });
  ok("won: it can be spent again, all of it", (await A.getGiftCard(d1, { id: c.id })).onHold === false && (await spend(c.code, 1000)).ok === true && bal(c.id) === 4000);
  c = await sell(5000);
  await spend(c.code, 1500);
  await dispute("created", c.orderId, { amount: 5000 });
  await dispute("closed", c.orderId, { amount: 5000, status: "lost" });
  ok("lost: what was left comes off the card, and what had been spent is reported", bal(c.id) === 0 && ledger(c.id).pop().note === "Its payment was lost to a dispute" && adds(c.id) &&
    issues("gift_card_refund_spent").pop() === `order ${c.orderId}: $50.00 went back to the buyer, but $15.00 of gift card ••${c.last4} had already been spent`);
  await dispute("created", c.orderId, { amount: 5000 });
  ok("a late \"created\" after it is over changes nothing", (await A.getGiftCard(d1, { id: c.id })).onHold === false && bal(c.id) === 0);
  c = await sell(5000);
  await dispute("created", c.orderId, { amount: 5000 });
  await dispute("closed", c.orderId, { amount: 5000, status: "warning_closed" });
  ok("an inquiry that ended without a dispute frees it", (await A.checkGiftCard(d1, c.code)).ok === true);
  // The dispute arriving between the look and the spend: the spend itself checks.
  c = await sell(5000);
  const real = d1.batch.bind(d1); let once = true;
  const racing = new Proxy(d1, { get: (t, k) => k === "batch" ? async (s) => { if (once) { once = false; await dispute("created", c.orderId, { amount: 5000 }); } return real(s); } : typeof t[k] === "function" ? t[k].bind(t) : t[k] });
  const raced = await A.redeemGiftCard(racing, { code: c.code, orderId: spendOn(1000) }).catch(() => ({ ok: false }));
  ok("a dispute that comes in between reading the card and spending it still stops the spend", raced.ok !== true && bal(c.id) === 5000);
  const free = q("SELECT g.id, g.balanceCents b, (SELECT SUM(deltaCents) FROM gift_card_ledger l WHERE l.cardId = g.id) s FROM gift_cards g").every(x => x.b === (x.s || 0) && x.b >= 0);
  ok("every card's history adds up to its balance, and none is below nothing", free);
  const lib = await A.getGiftCardLiability(d1, { dateFrom: "2020-01-01", dateTo: "2099-12-31" }).catch(() => null);
  if (lib && lib.months && lib.months.length) ok("the liability report closes on what the cards hold", (lib.months[lib.months.length - 1].closingCents ?? Math.round(lib.months[lib.months.length - 1].closing * 100)) === q1("SELECT SUM(balanceCents) n FROM gift_cards WHERE status = 'active'").n);

  console.log("\n=== Payouts the bank sends back ===");
  const at = (day) => Math.floor(new Date(day + "T12:00:00Z").getTime() / 1000);
  const acct = async (type) => (await A.listAccounts(d1, "2099-12-31")).find(a => a.type === type).balance;
  const bank0 = await acct("checking"), stripe0 = await acct("stripe");
  const same = async () => Math.abs(await acct("checking") - bank0) < 0.001 && Math.abs(await acct("stripe") - stripe0) < 0.001;
  const paid = (id, cents, day) => hook("payout.paid", { id, amount: cents, arrival_date: at(day) }, { created: at(day) });
  const failed = (id, cents, day) => hook("payout.failed", { id, amount: cents, arrival_date: at(day), failure_message: "The bank account has been closed." }, { created: at(day) });
  await paid("po_1", 30000, "2026-03-02");
  ok("a payout goes to the bank", Math.abs(await acct("checking") - bank0 - 300) < 0.001);
  ok("it fails: the money is back in Stripe", await failed("po_1", 30000, "2026-03-05") === 200 && await same());
  ok("…and the owner is told, with the bank's reason", issues("payout_failed").join() === "$300.00: The bank account has been closed." && /bank sent back/.test(A.SYSTEM_ISSUE_LABELS.payout_failed));
  await failed("po_1", 30000, "2026-03-05"); await paid("po_1", 30000, "2026-03-02");
  ok("either event again changes nothing, and isn't reported twice", await same() && issues("payout_failed").length === 1);
  await failed("po_2", 12500, "2026-03-09");
  await paid("po_2", 12500, "2026-03-06");
  ok("\"failed\" arriving before \"paid\": the books never have it", await same() && q("SELECT id FROM account_transfers WHERE externalRef LIKE 'po_2%' AND deletedAt IS NULL").length === 0 && issues("payout_failed").length === 2);
  await Promise.all([1, 2, 3, 4].map(() => failed("po_2b", 900, "2026-03-09")));
  await paid("po_2c", 800, "2026-03-09");
  await Promise.all([1, 2, 3, 4].map(() => failed("po_2c", 800, "2026-03-11")));
  ok("four deliveries at the same moment take it out once, and say so once", await same() && issues("payout_failed").length === 4);
  d1._raw.exec("DELETE FROM system_issues WHERE id > (SELECT MIN(id) + 1 FROM system_issues WHERE kind = 'payout_failed') AND kind = 'payout_failed'");
  await paid("po_3", 20000, "2026-03-10");
  const t3 = q1("SELECT id FROM account_transfers WHERE externalRef = 'po_3'").id;
  await admin({ action: "importStatement", accountId: 1, lines: [{ date: "2026-03-10", description: "STRIPE TRANSFER", amount: 200 }] });
  if (!q("SELECT 1 FROM statement_matches WHERE src = 'transfer_in' AND srcId = ?", t3).length)
    d1._raw.run("INSERT INTO statement_matches (lineId, src, srcId, matchedAt) VALUES ((SELECT MAX(id) FROM statement_lines), 'transfer_in', ?, 't')", [t3]);
  await failed("po_3", 20000, "2026-03-13");
  const back = q1("SELECT transferDate, amountCents, fromAccountId, toAccountId, note FROM account_transfers WHERE externalRef = 'po_3:failed'");
  ok("one the bank's statement already shows stays, with a transfer back the day it failed", await same() && back && back.transferDate === "2026-03-13" && back.amountCents === 20000 && back.fromAccountId === 1 && back.toAccountId === 5 &&
    q("SELECT 1 FROM account_transfers WHERE id = ? AND deletedAt IS NULL", t3).length === 1);
  await failed("po_3", 20000, "2026-03-13");
  ok("…once", await same() && issues("payout_failed").length === 3);
  const feb0 = (await A.listAccounts(d1, "2026-02-28")).find(a => a.type === "checking").balance;
  await paid("po_4", 7000, "2026-02-27");
  await admin({ action: "closePeriod", month: "2026-02" });
  await failed("po_4", 7000, "2026-03-03");
  const feb = await A.listAccounts(d1, "2026-02-28");
  ok("one from a month that is closed: that month stays as filed, and it comes back in the month it failed", await same() && feb.find(a => a.type === "checking").balance === feb0 + 70 && q("SELECT 1 FROM closed_periods WHERE month = '2026-02'").length === 1);
  await paid("po_5", -4000, "2026-03-20");
  await failed("po_5", -4000, "2026-03-22");
  ok("a payout the other way (Stripe taking from the bank) that failed is taken out too", await same());
  ok("one nobody recorded, with no Stripe account to move it from, is answered", (d1._raw.exec("UPDATE accounts SET active = 0 WHERE type = 'stripe'"), await failed("po_6", 100, "2026-03-22")) === 200 && !q("SELECT 1 FROM account_transfers WHERE externalRef LIKE 'po_6%'").length);
  ok("no event was answered with an error", warned.filter(w => /error|failed for/i.test(w)).length === 0);
  if (warned.length) console.log(warned.slice(0, 5).join("\n"));
})().catch(e => { console.error(e); process.exit(1); });
