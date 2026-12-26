// The Orders board's data on the server (phase 12): the real orders.js / db.js / board.js on sql.js through the D1 shim.
// Invented shops, orders and people only. The clock is fixed (Date is replaced) and the business is in America/Chicago,
// with "now" at 11:30 PM on March 1 there — already March 2 in UTC — so a day worked out in the wrong zone shows.
//   1. getBoardOrders: which orders (open ones, not tests; completed for the closed window; cancelled and voided only
//      when asked), each card's fields and facts, money only with orders.payments Read, the ids and shops modes, the
//      cap and `more`, the same number of queries however many orders, and a database without the board's columns.
//   2. The orders.js action: who may read it, what it refuses, the closed window (14 days by default), "Show cancelled",
//      views, counts, and each shop's pay on delivery and Net 30 rules.
//   3. setFulfillmentStage answers 409 already_done for a step whose date a second mark would move; the blank steps
//      and Shipped keep their first date and still answer ok.
//   4. undoFulfillmentStage: only your own step, within 15 minutes, never Manufactured, each refusal, the closed month,
//      the audit row, and the step's date cleared.
//   5. cleanUserPrefs: the board part (view, mode, folded columns and lanes) and what makes it unusable.
process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// ---- A fixed clock: every "now" in the product code reads this ----
const RealDate = Date;
let NOW = RealDate.parse("2026-03-02T05:30:00.000Z");   // 11:30 PM, March 1, in Chicago
class FixedDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(NOW); else super(...a); }
  static now() { return NOW; }
}
globalThis.Date = FixedDate;
const iso = (ms) => new RealDate(ms).toISOString();
const MIN = 60000, DAY = 864e5;
const ago = (ms) => iso(NOW - ms);

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { process.stdout.write(String(e && e.stack) + "\n"); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
// The product's own log lines (an email with no provider, a refused audit write) are kept out of the specification.
const quiet = [];
console.error = (...a) => quiet.push(a.join(" "));
const log0 = console.log;
console.log = (...a) => { if (/^No email provider/.test(String(a[0]))) quiet.push(a.join(" ")); else log0(...a); };
const pause = (ms) => new Promise(r => setTimeout(r, ms));

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const S = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => globalThis.__actor === undefined ? 'someone@example.com' : globalThis.__actor;\n" + roles.adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(ordersSource()) +
  "\nreturn { onRequestPost, getBoardOrders, cleanUserPrefs, stageAlreadyDone_, getRecentStageChanges, resolveTimeZone, insertOrder, createProduct, BOARD_ORDERS_MAX, BOARD_UNDO_MINUTES };")();

// A D1 that counts its statements, and can fail the ones a test picks (a database from before a migration).
const wrap = (db, { fail = () => false, count = { n: 0 } } = {}) => ({
  prepare(sql) {
    count.n++;
    if (fail(sql)) {
      const err = () => { throw new Error("D1_ERROR: no such column: " + (fail(sql) === true ? "x" : fail(sql))); };
      const st = { bind: () => st, first: async () => err(), all: async () => err(), run: async () => err() };
      return st;
    }
    return db.prepare(sql);
  },
  batch: (s) => db.batch(s), _raw: db._raw, count,
});
const newDb = async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('locale', ?)", [JSON.stringify({ timeZone: "America/Chicago", country: "US" })]);
  return d1;
};

(async () => {
  const d1 = await newDb();
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES
    ('acme','acme','Example Club','t','t','{"card":true}'), ('dist','dist','Example School District','t','t','{"card":true,"onDelivery":false,"net30":false}'),
    ('idle','idle','Example Idle Shop','t','t','{"card":true}');`);
  // Pay on delivery and Net 30 allowed for every shop (the school district turns both off for itself); 45-day terms.
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", [JSON.stringify({ card: true, onDelivery: true, net30: true })]);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('terms', ?)", [JSON.stringify({ defaultDays: 45 })]);
  for (const org of ["acme", "dist"]) await S.createProduct(d1, org, { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  await S.createProduct(d1, "acme", { productId: "file", type: "cap", name: "Design file", pricingMode: "flat", flatPrice: 5, visible: true, digital: true });
  const addr = { name: "Pat", line1: "1 Main St", city: "Town", state: "OH", zip: "44000" };
  const add = (id, org, placedAgoDays, extra = {}, items) => S.insertOrder(d1, Object.assign({ orderId: id, orgId: org, customerName: "Customer " + id,
    contact: "pat@example.com", placedAt: ago(placedAgoDays * DAY), shippingAddress: addr }, extra),
    items || [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }]);
  const upd = (id, sets, binds = []) => d1._raw.run(`UPDATE orders SET ${sets} WHERE orderId = ?`, [...binds, id]);
  const READY = "paid = 1, paidAt = ?1, digitizingCompleteAt = ?1, blankOrderedAt = ?1, blankReceivedAt = ?1";
  const ready = (id, extra = "") => { upd(id, READY + (extra ? ", " + extra : ""), [ago(3 * DAY)]); d1._raw.run("UPDATE order_items SET blankOrderedAt = ?1, blankReceivedAt = ?1 WHERE orderId = ?2", [ago(3 * DAY), id]); };

  await S.resolveTimeZone({ DB: d1 });   // the business's zone for the times in refusals (orders.js does this per request)

  // ---- The orders, oldest placed first ----
  await add("LATE1", "acme", 60, { dueDate: "2026-02-28" });                     // due yesterday in Chicago: late
  await add("EDGE1", "acme", 59, { dueDate: "2026-03-01" });                     // due today in Chicago (yesterday in UTC): due soon, not late
  await add("SOON1", "acme", 58, { dueDate: "2026-03-03" });                     // two days on: due soon
  await add("FAR1", "acme", 57, { dueDate: "2026-03-04" });                      // three days on (two in UTC): not due soon
  await add("RUSH1", "acme", 56); upd("RUSH1", "rushRequested = 1, rushPayBy = '2026-02-28', rushFeeCents = 1500, rushFeePending = 1");
  d1._raw.run("INSERT INTO order_payments (orderId, amountCents, method, kind, receivedAt, note) VALUES ('RUSH1', 1000, 'cash', 'payment', ?, 'Deposit')", [ago(2 * DAY)]);
  await add("RUSH2", "acme", 55); upd("RUSH2", "rushRequested = 1, rushPayBy = '2026-03-01'");   // pay-by today in Chicago: not passed
  await add("POD1", "acme", 54); upd("POD1", "payOnDelivery = 1");
  await add("N30A", "acme", 53); upd("N30A", "net30 = 1, poNumber = ''");
  await add("N30B", "acme", 52); upd("N30B", "net30 = 1, poNumber = 'PO-77', poTypedAt = ?", [ago(DAY)]);
  await add("PAID1", "acme", 51); upd("PAID1", "paid = 1, paidAt = ?", [ago(DAY)]);
  d1._raw.run("INSERT INTO order_payments (orderId, amountCents, method, kind, receivedAt, note) VALUES ('PAID1', 6000, 'cash', 'payment', ?, '')", [ago(DAY)]);
  await add("OVER1", "acme", 50); upd("OVER1", "paid = 1, paidAt = ?", [ago(DAY)]);
  d1._raw.run("INSERT INTO order_payments (orderId, amountCents, method, kind, receivedAt, note) VALUES ('OVER1', 9000, 'cash', 'payment', ?, '')", [ago(DAY)]);
  await add("RUN1", "acme", 49); ready("RUN1");
  await add("STARTED1", "acme", 48); ready("STARTED1"); d1._raw.run("UPDATE order_items SET decStartedAt = ? WHERE orderId = 'STARTED1'", [ago(MIN * 30)]);
  await add("MADE1", "acme", 47); ready("MADE1", "manufacturedAt = ?1");
  await add("SHIP1", "acme", 46); ready("SHIP1", "manufacturedAt = ?1, qaPackedAt = ?1");
  d1._raw.run("INSERT INTO shipping_labels (orderId, shippoTransactionId, amountCents, purchasedAt) VALUES ('SHIP1', 'tx-1', 899, ?)", [ago(DAY)]);
  await add("SHIP2", "acme", 45); ready("SHIP2", "manufacturedAt = ?1, qaPackedAt = ?1");
  d1._raw.run("INSERT INTO shipping_labels (orderId, shippoTransactionId, amountCents, purchasedAt, voidedAt) VALUES ('SHIP2', 'tx-2', 899, ?1, ?1)", [ago(DAY)]);
  await add("PICK1", "acme", 44, { shippingAddress: null }); ready("PICK1", "manufacturedAt = ?1, qaPackedAt = ?1");
  await add("DIG1", "acme", 43, {}, [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }, { productId: "file", name: "Design file", type: "cap", qty: 2, unitPrice: 5 }]);
  await add("OWN1", "acme", 42); d1._raw.run("UPDATE order_items SET customerOwned = 1 WHERE orderId = 'OWN1'");
  await add("MISS1", "acme", 41); d1._raw.run("UPDATE order_items SET personalized = 1, persName = 'Pat' WHERE orderId = 'MISS1'");
  await add("IMP1", "acme", 40); upd("IMP1", "source = 'import'");
  await add("QUOTE1", "acme", 39);
  const cust = d1.q("SELECT id FROM customers LIMIT 1")[0].id;
  d1._raw.run("INSERT INTO estimates (number, orgId, customerId, orderId, createdAt, updatedAt) VALUES ('Q-00001', 'acme', ?, 'QUOTE1', 't', 't')", [cust]);
  await add("PROOF1", "acme", 38); upd("PROOF1", "paid = 1");
  d1._raw.run("INSERT INTO design_verifications (token, orgId, orderId, customerEmail, status, sentAt) VALUES ('tok-a', 'acme', 'PROOF1', 'pat@example.com', 'revision', ?)", [ago(5 * DAY)]);
  d1._raw.run("INSERT INTO design_verifications (token, orgId, orderId, customerEmail, status, sentAt) VALUES ('tok-b', 'acme', 'PROOF1', 'pat@example.com', 'pending', ?)", [ago(2 * DAY)]);
  await add("DIST1", "dist", 37);
  await add("TEST1", "acme", 36); upd("TEST1", "isTest = 1");
  // Closed ones: completed just inside and just outside 14 days (and far back), cancelled and voided lately or long ago.
  await add("DONEIN", "acme", 35); ready("DONEIN", "manufacturedAt = ?1, qaPackedAt = ?1, shippedAt = ?1, deliveredAt = ?1"); upd("DONEIN", "completedAt = ?", [ago(14 * DAY - 60 * MIN)]);
  await add("DONEOUT", "acme", 34); ready("DONEOUT", "manufacturedAt = ?1, qaPackedAt = ?1"); upd("DONEOUT", "completedAt = ?", [ago(14 * DAY + 60 * MIN)]);
  await add("DONE80", "acme", 33); upd("DONE80", "paid = 1, completedAt = ?", [ago(80 * DAY)]);
  await add("DONE100", "acme", 32); upd("DONE100", "paid = 1, completedAt = ?", [ago(100 * DAY)]);
  await add("DONE5", "acme", 31); upd("DONE5", "paid = 1, completedAt = ?", [ago(5 * DAY)]);
  await add("DONE10", "acme", 30); upd("DONE10", "paid = 1, completedAt = ?", [ago(10 * DAY)]);
  await add("CANIN", "acme", 29); d1._raw.run("UPDATE order_items SET cancelDate = ? WHERE orderId = 'CANIN'", [ago(2 * DAY)]);
  await add("CANOUT", "acme", 28); d1._raw.run("UPDATE order_items SET cancelDate = ? WHERE orderId = 'CANOUT'", [ago(20 * DAY)]);
  await add("VOIDIN", "acme", 27); upd("VOIDIN", "voidedAt = ?", [ago(DAY)]);
  await add("VOIDOUT", "acme", 26); upd("VOIDOUT", "voidedAt = ?", [ago(20 * DAY)]);
  await add("VOIDDONE", "acme", 25); upd("VOIDDONE", "voidedAt = ?1, completedAt = ?1", [ago(DAY)]);

  const OPEN = ["LATE1", "EDGE1", "SOON1", "FAR1", "RUSH1", "RUSH2", "POD1", "N30A", "N30B", "PAID1", "OVER1", "RUN1", "STARTED1", "MADE1", "SHIP1", "SHIP2",
    "PICK1", "DIG1", "OWN1", "MISS1", "IMP1", "QUOTE1", "PROOF1", "DIST1"];
  const ids = (r) => r.orders.map(o => o.orderId);
  const has = (r, id) => ids(r).includes(id);
  const byId = (r) => Object.fromEntries(r.orders.map(o => [o.orderId, o]));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  console.log("=== 1. getBoardOrders: which orders ===");
  let r = await S.getBoardOrders(d1, {});
  ok("every open order is on the board, oldest placed first", same(ids(r), OPEN));
  ok("a test order is never on it", !has(r, "TEST1"));
  ok("without a closed window: no completed, cancelled or voided order", !["DONEIN", "DONE5", "CANIN", "VOIDIN", "VOIDDONE"].some(id => has(r, id)));
  ok("more is no when every open order fits, and asOf says when it was read", r.more === false && r.asOf === iso(NOW));
  r = await S.getBoardOrders(d1, { completedDays: 14 });
  ok("completed in the last 14 days: on, after the open ones", has(r, "DONEIN") && has(r, "DONE5") && has(r, "DONE10") && ids(r).indexOf("DONEIN") > ids(r).indexOf("DIST1"));
  ok("completed an hour more than 14 days ago: off", !has(r, "DONEOUT") && !has(r, "DONE80"));
  ok("a voided order that was completed is not a completed one", !has(r, "VOIDDONE"));
  ok("cancelled and voided stay off without their own window", !has(r, "CANIN") && !has(r, "VOIDIN"));
  ok("the completed card's step is completed", byId(r).DONEIN.step === "completed");
  r = await S.getBoardOrders(d1, { completedDays: 7 });
  ok("a 7-day window: the 5-day-old completed order but not the 10-day-old one", has(r, "DONE5") && !has(r, "DONE10"));
  r = await S.getBoardOrders(d1, { completedDays: 200 });
  ok("a window over 90 days counts as 90: 80 days back yes, 100 days back no", has(r, "DONE80") && !has(r, "DONE100"));
  for (const bad of [0, -3, 1.5, "14", null]) {
    r = await S.getBoardOrders(d1, { completedDays: bad, cancelledDays: bad });
    ok(`a window of ${JSON.stringify(bad)} days means none`, !has(r, "DONEIN") && !has(r, "CANIN") && !has(r, "VOIDIN") && ids(r).length === OPEN.length);
  }
  r = await S.getBoardOrders(d1, { cancelledDays: 14 });
  ok("cancelled in the window (every line cancelled 2 days ago): on, as cancelled", has(r, "CANIN") && byId(r).CANIN.step === "cancelled");
  ok("voided in the window: on, as voided, once", has(r, "VOIDIN") && byId(r).VOIDIN.step === "voided" && ids(r).filter(x => x === "VOIDDONE").length === 1);
  ok("cancelled or voided 20 days ago: off", !has(r, "CANOUT") && !has(r, "VOIDOUT"));
  ok("the cancelled window brings no completed orders", !has(r, "DONEIN"));
  ok("a cancelled card's step date is when its last line was cancelled", byId(r).CANIN.stepAt === ago(2 * DAY));

  console.log("\n=== 1. getBoardOrders: just some orders, just some shops ===");
  r = await S.getBoardOrders(d1, { ids: ["DONEOUT", "VOIDOUT", "CANOUT", "TEST1", "RUN1", "RUN1", "NOPE"] });
  ok("ids: just those, open or closed however long ago", same(ids(r).sort(), ["CANOUT", "DONEOUT", "RUN1", "VOIDOUT"]));
  ok("ids: a test order still never, an unknown one is just left out, a repeated one comes once", !has(r, "TEST1") && ids(r).filter(x => x === "RUN1").length === 1);
  const counted = wrap(d1);
  r = await S.getBoardOrders(counted, { ids: [] });
  ok("ids: an empty list answers nothing without asking the database", r.orders.length === 0 && r.more === false && counted.count.n === 0);
  r = await S.getBoardOrders(d1, { orgIds: ["dist"] });
  ok("orgIds: only that shop's orders", same(ids(r), ["DIST1"]));
  r = await S.getBoardOrders(d1, { orgIds: ["dist"], ids: ["RUN1", "DIST1"] });
  ok("orgIds with ids: both hold", same(ids(r), ["DIST1"]));
  r = await S.getBoardOrders(d1, { orgIds: [] });
  ok("an empty shop list means every shop", ids(r).length === OPEN.length);
  r = await S.getBoardOrders(d1, { orgIds: ["idle"] });
  ok("a shop with no orders: none, and more is no", r.orders.length === 0 && r.more === false);

  console.log("\n=== 1. getBoardOrders: the limit ===");
  r = await S.getBoardOrders(d1, { limit: 3 });
  ok("a limit of 3: the 3 oldest open orders cleared for work, and more says some were left out", same(ids(r), ["POD1", "PAID1", "OVER1"]) && r.more === true);
  r = await S.getBoardOrders(d1, { limit: OPEN.length });
  ok("a limit exactly the open count: all of them, more is no", ids(r).length === OPEN.length && r.more === false);
  r = await S.getBoardOrders(d1, { limit: 3, completedDays: 14 });
  ok("the limit is for open orders: the completed ones still come", ids(r).length === 6 && has(r, "DONEIN") && r.more === true);
  for (const bad of [0, -1, 2.5, "3"]) {
    r = await S.getBoardOrders(d1, { limit: bad });
    ok(`a limit of ${JSON.stringify(bad)} is no limit of its own`, ids(r).length === OPEN.length && r.more === false);
  }

  console.log("\n=== 1. getBoardOrders: each card ===");
  const CARD_KEYS = ["orderId", "orgId", "customerName", "placedAt", "dueDate", "step", "stepAt", "fingerprint", "facts", "pieces", "decorations", "paid",
    "payOnDelivery", "net30", "poStatus", "poNumber", "rushRequested", "rushFeePending", "rushPayBy", "blankEstDelivery", "ownLines", "ownWaiting",
    "designsMissing", "verification", "verificationSentAt", "pickup", "source"];
  const FACTS = ["rush", "rushPayByPassed", "late", "dueSoon", "noDueDate", "balanceDue", "payOnDelivery", "net30", "labelCreated", "ownGarments",
    "designsMissing", "hasDigital", "imported", "fromQuote"];
  r = await S.getBoardOrders(d1, {});
  let c = byId(r);
  ok("a card has exactly the board's fields, no money and no costs", r.orders.every(o => same(Object.keys(o), CARD_KEYS)));
  ok("its facts are exactly board.js BOARD_FACTS, each a yes or no", r.orders.every(o => same(Object.keys(o.facts), FACTS) && Object.values(o.facts).every(v => typeof v === "boolean")));
  ok("the card reads its order: shop, customer, placed", c.LATE1.orgId === "acme" && c.LATE1.customerName === "Customer LATE1" && c.LATE1.placedAt === ago(60 * DAY) && c.LATE1.dueDate === "2026-02-28");
  ok("late: due before today in Chicago, not shipped", c.LATE1.facts.late === true && c.LATE1.facts.dueSoon === false);
  ok("due today in Chicago (yesterday in UTC): due soon, not late", c.EDGE1.facts.late === false && c.EDGE1.facts.dueSoon === true);
  ok("due in two days: due soon", c.SOON1.facts.dueSoon === true && c.SOON1.facts.late === false);
  ok("due in three days in Chicago: not due soon yet", c.FAR1.facts.dueSoon === false && c.FAR1.facts.late === false && c.FAR1.facts.noDueDate === false);
  ok("no due date: noDueDate, never late", c.RUN1.facts.noDueDate === true && c.RUN1.facts.late === false && c.RUN1.dueDate === "");
  ok("a rush whose pay-by day has passed (unpaid): rush and rushPayByPassed", c.RUSH1.facts.rush === true && c.RUSH1.facts.rushPayByPassed === true &&
    c.RUSH1.rushRequested === true && c.RUSH1.rushFeePending === true && c.RUSH1.rushPayBy === "2026-02-28");
  ok("a rush to be paid by today in Chicago: not passed yet", c.RUSH2.facts.rush === true && c.RUSH2.facts.rushPayByPassed === false);
  ok("a paid order: balanceDue no; an unpaid one: yes", c.PAID1.facts.balanceDue === false && c.PAID1.paid === true && c.LATE1.facts.balanceDue === true && c.LATE1.paid === false);
  ok("pay on delivery: the fact and the field, and the work goes ahead", c.POD1.facts.payOnDelivery === true && c.POD1.payOnDelivery === true && !["unpaid", "poNeeded", "poToCheck"].includes(c.POD1.step));
  ok("Net 30 with no PO: PO needed", c.N30A.facts.net30 === true && c.N30A.net30 === true && c.N30A.step === "poNeeded" && c.N30A.poStatus === "PO needed");
  ok("Net 30 with a PO typed in: PO to check, with its number", c.N30B.step === "poToCheck" && c.N30B.poStatus === "PO to check" && c.N30B.poNumber === "PO-77");
  ok("ready to run, and in production once a piece is started", c.RUN1.step === "readyToRun" && c.STARTED1.step === "inProduction");
  ok("made: to QA", c.MADE1.step === "made");
  ok("packed with a live label: label created; a voided label is no label", c.SHIP1.step === "packedToShip" && c.SHIP1.facts.labelCreated === true && c.SHIP2.facts.labelCreated === false);
  ok("no address and no method: a pickup order, packed for pickup", c.PICK1.pickup === true && c.PICK1.step === "packedForPickup" && c.SHIP1.pickup === false);
  ok("a download line: hasDigital, and its pieces aren't counted", c.DIG1.facts.hasDigital === true && c.DIG1.pieces === 3 && c.RUN1.facts.hasDigital === false);
  ok("pieces and decorations from the live lines", c.RUN1.pieces === 3 && same(c.RUN1.decorations, ["embroidery"]));
  ok("the customer's own garments: the fact, its lines and how many wait", c.OWN1.facts.ownGarments === true && c.OWN1.ownLines === 1 && c.OWN1.ownWaiting === 1 && c.RUN1.ownLines === 0);
  ok("a typed-in name with no design uploaded: designsMissing", c.MISS1.facts.designsMissing === true && c.MISS1.designsMissing === 1 && c.RUN1.designsMissing === 0);
  ok("an imported order: imported, with its source", c.IMP1.facts.imported === true && c.IMP1.source === "import" && c.RUN1.facts.imported === false);
  ok("an order made from a quote: fromQuote", c.QUOTE1.facts.fromQuote === true && c.RUN1.facts.fromQuote === false);
  ok("the latest proof decides: pending, sent 2 days ago (not the older revision)", c.PROOF1.verification === "pending" && c.PROOF1.verificationSentAt === ago(2 * DAY));
  ok("no proof sent: no verification", c.RUN1.verification === "" && c.RUN1.verificationSentAt === "");
  ok("a step's date: the latest date it has (ready to run: when the blanks came in)", c.RUN1.stepAt === ago(3 * DAY) && c.LATE1.stepAt === ago(60 * DAY));
  ok("a fingerprint per card, different for a different place", typeof c.RUN1.fingerprint === "string" && c.RUN1.fingerprint.length > 0 && c.RUN1.fingerprint !== c.MADE1.fingerprint);
  const fp = c.RUN1.fingerprint;
  upd("RUN1", "customerName = 'Example Club Coach'");
  let c2 = byId(await S.getBoardOrders(d1, { ids: ["RUN1"] }));
  ok("the fingerprint stays when something that doesn't move the card changes", c2.RUN1.fingerprint === fp && c2.RUN1.customerName === "Example Club Coach");
  upd("RUN1", "manufacturedAt = ?", [ago(MIN)]);
  c2 = byId(await S.getBoardOrders(d1, { ids: ["RUN1"] }));
  ok("…and changes when the order moves on", c2.RUN1.fingerprint !== fp && c2.RUN1.step === "made" && c2.RUN1.stepAt === ago(MIN));
  upd("RUN1", "manufacturedAt = NULL");

  console.log("\n=== 1. getBoardOrders: the business's day ===");
  r = await S.getBoardOrders(d1, { today: "2026-03-02" });
  ok("a given day is used as today: due on March 1 is then late", byId(r).EDGE1.facts.late === true && byId(r).RUSH2.facts.rushPayByPassed === true);
  r = await S.getBoardOrders(d1, { today: "03/02/2026" });
  ok("a day not written YYYY-MM-DD is ignored: Chicago's today again", byId(r).EDGE1.facts.late === false);

  console.log("\n=== 1. getBoardOrders: money only when asked for ===");
  r = await S.getBoardOrders(d1, { money: true });
  c = byId(r);
  ok("with money: total, balance due and rush fee on every card, and nothing else added", r.orders.every(o => same(Object.keys(o), CARD_KEYS.concat(["total", "balanceDue", "rushFee"]))));
  ok("the amounts are in dollars: the unpaid order owes it all", c.LATE1.total === 60 && c.LATE1.balanceDue === 60 && c.LATE1.rushFee === 0);
  ok("the rush order: its fee in the total, the deposit off the balance", c.RUSH1.rushFee === 15 && c.RUSH1.total === 75 && c.RUSH1.balanceDue === 65);
  ok("paid in full: no balance", c.PAID1.total === 60 && c.PAID1.balanceDue === 0);
  ok("paid more than the total: the balance is 0, never below", c.OVER1.balanceDue === 0);
  for (const m of [undefined, false, "true", 1]) {
    r = await S.getBoardOrders(d1, { money: m });
    ok(`money ${JSON.stringify(m) || "left out"}: no amount on any card`, r.orders.every(o => !("total" in o) && !("balanceDue" in o) && !("rushFee" in o)));
  }

  console.log("\n=== 1. getBoardOrders: the same number of queries however many orders ===");
  const small = await newDb();
  small._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t');");
  await S.createProduct(small, "acme", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  for (let i = 1; i <= 3; i++) await S.insertOrder(small, { orderId: "S" + i, orgId: "acme", customerName: "Customer", contact: "pat@example.com", placedAt: ago(i * DAY), shippingAddress: addr },
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }]);
  // The big one: the same orders copied up to 1,500 open ones and one more, plus completed ones.
  const big = await newDb();
  big._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t');");
  await S.createProduct(big, "acme", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  await S.insertOrder(big, { orderId: "B0", orgId: "acme", customerName: "Customer", contact: "pat@example.com", placedAt: ago(DAY), shippingAddress: addr },
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }]);
  const colsOf = (t) => big.q(`PRAGMA table_info(${t})`).map(x => x.name);
  const oc = colsOf("orders"), ic = colsOf("order_items").filter(n => n !== "id");
  const TOTAL = S.BOARD_ORDERS_MAX + 4;   // 1,501 open once three are completed
  big._raw.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${TOTAL - 1})
    INSERT INTO orders (${oc.join(",")}) SELECT ${oc.map(k => k === "orderId" ? "'B' || n.i" : k === "placedAt" ? `strftime('%Y-%m-%dT%H:%M:%fZ', '${ago(DAY)}', '-' || n.i || ' minutes')` : k === "orderNumber" ? "NULL" : k).join(",")}
    FROM orders, n WHERE orders.orderId = 'B0';`);
  big._raw.exec(`INSERT INTO order_items (${ic.join(",")}) SELECT ${ic.map(k => k === "orderId" ? "o.orderId" : "i." + k).join(",")}
    FROM order_items i, orders o WHERE i.orderId = 'B0' AND o.orderId <> 'B0';`);
  big._raw.run("UPDATE orders SET completedAt = ? WHERE orderId IN ('B1', 'B2', 'B3')", [ago(DAY)]);
  big._raw.run("UPDATE orders SET placedAt = ? WHERE orderId = 'B0'", [ago(10 * DAY)]);
  const nOpen = big.q("SELECT count(*) AS n FROM orders WHERE completedAt IS NULL")[0].n;
  const cs = wrap(small), cb = wrap(big);
  await S.getBoardOrders(cs, { money: true, completedDays: 14 }); await S.getBoardOrders(cb, { money: true, completedDays: 14 });   // each database's column checks, once
  cs.count.n = 0; cb.count.n = 0;
  const rs = await S.getBoardOrders(cs, { money: true, completedDays: 14 });
  const t0 = process.hrtime.bigint();
  const rb = await S.getBoardOrders(cb, { money: true, completedDays: 14 });
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  ok(`${rs.orders.length} orders and ${rb.orders.length} orders take the same number of queries (${cs.count.n} and ${cb.count.n})`, rs.orders.length === 3 && cs.count.n === cb.count.n && cs.count.n > 0);
  ok("with more open orders than the cap: 1,500, the oldest unpaid one left out, and more says so", nOpen === S.BOARD_ORDERS_MAX + 1 && rb.more === true &&
    rb.orders.filter(o => o.step !== "completed").length === 1500 && !rb.orders.some(o => o.orderId === "B0"));
  ok("the completed ones still come past the cap", ["B1", "B2", "B3"].every(id => rb.orders.some(o => o.orderId === id && o.step === "completed")));
  ok("every card of the big read is whole (pieces and money from the shared reads)", rb.orders.every(o => o.pieces === 2 && o.total === 40));
  ok("a limit above the cap is the cap", (await S.getBoardOrders(big, { limit: 5000 })).orders.length === 1500);
  big._raw.exec("UPDATE orders SET paid=1; INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES ('solo','solo','Solo','t','t');");
  big._raw.run("UPDATE orders SET orgId='solo', placedAt=?, dueDate=? WHERE orderId='B0'", [iso(NOW), iso(NOW).slice(0,10)]);
  const firstPaid = await S.getBoardOrders(big, { poll: true });
  ok("1,501 paid orders put the newest due order past page one", firstPaid.more && !ids(firstPaid).includes("B0"));
  for (const scope of [{ openOffset: 1500 }, { dueThrough: iso(NOW).slice(0,10) }, { orgIds: ["solo"] }]) {
    const next = await S.getBoardOrders(big, { ...scope, poll: true, known: firstPaid.snapshot });
    ok("scope recovers the paid order and invalidates the previous snapshot " + JSON.stringify(scope), !next.unchanged && !next.more && same(ids(next), ["B0"]));
  }
  ok("the big read is quick enough for a page (under 20 seconds here)", secs < 20);

  console.log("\n=== 1. getBoardOrders: a database from before the board ===");
  r = await S.getBoardOrders(wrap(d1, { fail: (sql) => /FROM orders o WHERE/.test(sql) && /readyForPickupAt/.test(sql) ? "o.readyForPickupAt" : false }), {});
  ok("without the step columns: the board isn't ready, with what to do", r.notReady === true && r.error === "The Orders board needs the database's latest updates (npm run db:migrate)." && !r.orders);
  r = await S.getBoardOrders(wrap(d1, { fail: (sql) => /LEFT JOIN products p ON p\.orgId = i\.orgId/.test(sql) }), {});
  ok("without the lines' newer columns: the cards still come, with no pieces or decorations", ids(r).length === OPEN.length && r.orders.every(o => o.pieces === 0 && o.decorations.length === 0));
  r = await S.getBoardOrders(wrap(d1, { fail: (sql) => /^SELECT payOnDelivery FROM orders LIMIT 0|^SELECT net30, poNumber, poAcceptedAt FROM orders LIMIT 0|^SELECT p\.noBlankNeeded, p\.digital,/.test(sql) }), {});
  c = byId(r);
  ok("before pay on delivery and Net 30: those orders read as plain unpaid ones", c.POD1.payOnDelivery === false && c.POD1.step === "unpaid" && c.N30A.net30 === false &&
    c.N30A.step === "unpaid" && c.N30B.poNumber === "" && c.N30B.poStatus === "");
  let threw = "";
  const oddDb = { ...wrap(d1), prepare: (sql) => /FROM orders o WHERE/.test(sql) ? { bind: () => ({ all: async () => { throw new Error("D1_ERROR: disk I/O error"); } }) } : d1.prepare(sql) };
  try { await S.getBoardOrders(oddDb, {}); } catch (e) { threw = e.message; }
  ok("any other database error isn't hidden as not ready", threw === "D1_ERROR: disk I/O error");

  // ---- The orders.js actions --------------------------------------------------------------------------------------
  const call = async (body, db = d1) => {
    const x = await S.onRequestPost({ env: { DB: db }, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    await pause(2);
    return { status: x.status, body: JSON.parse(text) };
  };

  console.log("\n=== 2. The getBoardOrders action: who, and what it refuses ===");
  for (const role of ["admin", "manager", "staff", "production"]) {
    globalThis.__role = role;
    r = await call({ action: "getBoardOrders" });
    const money = role !== "production";
    ok(`${role}: reads the board; order money ${money ? "with" : "without"} orders.payments Read`, r.status === 200 && r.body.money === money && r.body.orders.length === OPEN.length + 3 &&
      r.body.orders.every(o => ("total" in o) === money && ("balanceDue" in o) === money && ("rushFee" in o) === money));
  }
  globalThis.__role = null;
  r = await call({ action: "getBoardOrders" });
  ok("nobody signed in: refused, no orders", r.status === 403 && !r.body.orders);
  globalThis.__role = "admin";
  const poll = { action: "getBoardOrders", poll: true };
  const firstBoard = (await call(poll)).body;
  const conditional = { ...poll, known: firstBoard.snapshot };
  const idle = await call(conditional);
  ok("an idle board gets only a freshness acknowledgement", idle.body.unchanged && !idle.body.orders && !idle.body.rules);
  globalThis.__role = null;
  ok("poll still requires sign-in", (await call(conditional)).status === 403);
  globalThis.__role = "production";
  const reduced = (await call(conditional)).body;
  ok("money permission changed: replace cards, without amounts", reduced.money === false && reduced.orders.every(o => !("total" in o)));
  globalThis.__role = "admin";
  ok("a different shop or closed window always reloads", (await call({ ...conditional, orgIds: ["dist"] })).body.orders.length === 1 &&
    (await call({ ...conditional, closedDays: 0 })).body.orders.length === OPEN.length);
  const dueScope = { ...conditional, closedDays: 0, dueThrough: "2026-03-01" };
  const duePage = (await call(dueScope)).body;
  ok("due through the business day is inclusive and excludes undated orders", same(ids(duePage).sort(), ["EDGE1", "LATE1"]));
  ok("refresh reuses the scoped board only for the same day", (await call({ ...dueScope, known: duePage.snapshot })).body.unchanged &&
    (await call({ ...dueScope, known: duePage.snapshot, dueThrough: "2026-03-03" })).body.orders.some(o => o.orderId === "SOON1"));
  ok("reads before a move ignore a poll token", (await call({ ...conditional, ids: ["RUN1"] })).body.orders.length === 1);
  NOW += 61 * MIN;
  {
    // The changes alone, as the board asks for them (migrations/0141): the row is the one a full read gives.
    const one = "RUN1", before = d1.q(`SELECT blankOrderedAt, blankReceivedAt, customerName FROM orders WHERE orderId='${one}'`)[0];
    const lines = d1.q(`SELECT id, blankOrderedAt, blankReceivedAt FROM order_items WHERE orderId='${one}'`);
    const from = (await call(poll)).body;
    d1._raw.exec(`UPDATE orders SET customerName='Changed', blankOrderedAt=NULL, blankReceivedAt=NULL WHERE orderId='${one}'; UPDATE order_items SET blankOrderedAt=NULL, blankReceivedAt=NULL WHERE orderId='${one}'`);
    const part = (await call({ ...poll, known: from.snapshot, delta: true })).body, whole = (await call(poll)).body;
    const wholeOne = whole.orders.find(o => o.orderId === one);
    ok("only the changed order's card, as a full read has it, its shop's name and rules too", part.delta === true && ids(part).join() === one && !part.gone.length &&
      same({ ...part.orders[0] }, wholeOne) && !!part.orders[0].orgName && same(part.rules[wholeOne.orgId], whole.rules[wholeOne.orgId]));
    ok("…with every order whose blanks are in stock, as its card now waits for blanks", wholeOne.step === "blanksToOrder" && Array.isArray(part.inStock) &&
      part.inStock.includes(one) === !!wholeOne.blanksInStock);
    const offline = { ...d1, prepare(sql) {
      if (sql.includes("SELECT o.orderId FROM orders o WHERE") && sql.includes("o.blankOrderedAt IS NULL"))
        throw new Error("simulated stock outage");
      return d1.prepare(sql);
    } };
    const failed = (await call({ ...poll, known: from.snapshot, delta: true }, offline)).body;
    ok("a failed delta stock lookup clears old hints and drops its snapshot",
      failed.delta && same(failed.inStock, []) && !failed.snapshot);
    const retry = (await call({ ...poll, known: failed.snapshot }, offline)).body;
    ok("a failed full stock lookup also asks for a retry", retry.orders?.length && !retry.snapshot);
    const recovered = (await call({ ...poll, known: retry.snapshot })).body;
    ok("stock recovery restores the snapshot and idle polling", recovered.snapshot &&
      (await call({ ...poll, known: recovered.snapshot })).body.unchanged);
    const put = (t, w, r) => d1._raw.run(`UPDATE ${t} SET blankOrderedAt=?, blankReceivedAt=? WHERE ${w}`, [r.blankOrderedAt, r.blankReceivedAt]);
    put("orders", `orderId='${one}'`, before); for (const l of lines) put("order_items", "id=" + l.id, l);
    d1._raw.run(`UPDATE orders SET customerName=? WHERE orderId='${one}'`, [before.customerName]);
  }
  ok("a completed card ages out without a database write", !(await call(conditional)).body.orders.some(o => o.orderId === "DONEIN"));
  NOW -= 61 * MIN;
  const refuse = async (body, status, message) => { const x = await call(Object.assign({ action: "getBoardOrders" }, body)); return x.status === status && x.body.message === message && !x.body.orders; };
  ok("ids: an empty list is refused", await refuse({ ids: [] }, 400, "Pick at least one order."));
  ok("ids: not a list is refused", await refuse({ ids: "RUN1" }, 400, "Pick at least one order."));
  ok("ids: more than 100 at once is refused", await refuse({ ids: Array.from({ length: 101 }, (_, i) => "X" + i) }, 400, "That's too many orders at once. Pick up to 100."));
  ok("ids: a malformed id is refused", await refuse({ ids: ["RUN1", "bad id"] }, 400, "One of those isn't an order number."));
  ok("ids: a number is not an id", await refuse({ ids: [12] }, 400, "One of those isn't an order number."));
  r = await call({ action: "getBoardOrders", ids: Array.from({ length: 100 }, (_, i) => i ? "X" + i : "DONEOUT") });
  ok("ids: 100 is fine, and a closed one comes", r.status === 200 && same(r.body.orders.map(o => o.orderId), ["DONEOUT"]));
  ok("reject impossible due date", await refuse({ dueThrough: "2026-02-29" }, 400, "Choose a valid due date."));
  for (const openOffset of [-1, 1.5, "1", 1e20]) ok("reject invalid offset " + openOffset, await refuse({ openOffset }, 400, "Choose a valid board page."));
  ok("orgIds: not a list is refused", await refuse({ orgIds: "acme" }, 400, "One of those shops isn't valid."));
  ok("orgIds: more than 200 is refused", await refuse({ orgIds: Array.from({ length: 201 }, (_, i) => "s" + i) }, 400, "One of those shops isn't valid."));
  ok("orgIds: a malformed shop is refused", await refuse({ orgIds: ["acme", "a shop"] }, 400, "One of those shops isn't valid."));
  r = await call({ action: "getBoardOrders", orgIds: ["dist"] });
  ok("orgIds: one shop's cards, named", r.status === 200 && same(r.body.orders.map(o => o.orderId), ["DIST1"]) && r.body.orders[0].orgName === "Example School District");
  ok("a view the role doesn't have is refused", await refuse({ viewId: "no-such-view" }, 404, "That board view isn't one your role has."));
  globalThis.__role = "production";
  ok("Production can't read the Back office view", await refuse({ viewId: "back-office" }, 404, "That board view isn't one your role has."));
  globalThis.__role = "admin";

  console.log("\n=== 2. The getBoardOrders action: the closed window and Show cancelled ===");
  r = await call({ action: "getBoardOrders" });
  ok("by default: completed orders of the last 14 days, no cancelled", same(r.body.closed, { completed: 14, cancelled: 0 }) && r.body.orders.some(o => o.orderId === "DONEIN") &&
    !r.body.orders.some(o => ["DONEOUT", "CANIN", "VOIDIN"].includes(o.orderId)));
  ok("the answer: counts by step, the cap, when, and each shop's name", r.body.max === 1500 && r.body.more === false && r.body.asOf === iso(NOW) && r.body.counts.completed === 3 &&
    r.body.counts.readyToRun === 1 && Object.values(r.body.counts).reduce((a, b) => a + b, 0) === r.body.orders.length && r.body.orders.every(o => o.orgName === (o.orgId === "dist" ? "Example School District" : "Example Club")));
  ok("no view asked for: no view, no columns", !("view" in r.body) && !("notOnView" in r.body) && r.body.orders.every(o => !("column" in o)));
  r = await call({ action: "getBoardOrders", includeCancelled: true });
  ok("Show cancelled: cancelled and voided of the same 14 days", same(r.body.closed, { completed: 14, cancelled: 14 }) && ["CANIN", "VOIDIN"].every(id => r.body.orders.some(o => o.orderId === id)) &&
    !r.body.orders.some(o => ["CANOUT", "VOIDOUT"].includes(o.orderId)));
  r = await call({ action: "getBoardOrders", includeCancelled: "yes" });
  ok("only a real yes shows cancelled", r.body.closed.cancelled === 0 && !r.body.orders.some(o => o.orderId === "CANIN"));
  r = await call({ action: "getBoardOrders", closedDays: 0, includeCancelled: true });
  ok("closedDays 0: no completed, and Show cancelled still has its 14 days", same(r.body.closed, { completed: 0, cancelled: 14 }) && !r.body.orders.some(o => o.step === "completed") &&
    r.body.orders.some(o => o.orderId === "CANIN"));
  r = await call({ action: "getBoardOrders", closedDays: 7 });
  ok("closedDays 7: a week of completed orders", same(r.body.closed, { completed: 7, cancelled: 0 }) && r.body.orders.some(o => o.orderId === "DONE5") && !r.body.orders.some(o => o.orderId === "DONE10"));
  for (const [given, want] of [[500, 90], [-5, 0], [3.5, 14], ["7", 14]]) {
    r = await call({ action: "getBoardOrders", closedDays: given });
    ok(`closedDays ${JSON.stringify(given)} is taken as ${want}`, r.body.closed.completed === want);
  }
  r = await call({ action: "getBoardOrders", viewId: "all-steps" });
  ok("with a view: its closed window (All steps: completed 14 days), each card's column, the view named", same(r.body.closed, { completed: 14, cancelled: 0 }) &&
    r.body.view && r.body.view.key === "all-steps" && r.body.view.name === "All steps" && r.body.orders.every(o => typeof o.column === "string") &&
    r.body.orders.find(o => o.orderId === "DONEIN").column === "completed" && r.body.orders.find(o => o.orderId === "RUN1").column === "ready" && r.body.notOnView === 0);
  globalThis.__role = "staff";
  r = await call({ action: "getBoardOrders", viewId: "back-office" });
  ok("Back office's view keeps completed orders 7 days", same(r.body.closed, { completed: 7, cancelled: 0 }) && r.body.orders.some(o => o.orderId === "DONE5") && !r.body.orders.some(o => o.orderId === "DONE10"));
  globalThis.__role = "production";
  r = await call({ action: "getBoardOrders", viewId: "production", includeCancelled: true });
  ok("Production's view has no closed column: no completed; Show cancelled still gets 14 days", same(r.body.closed, { completed: 0, cancelled: 14 }) && !r.body.orders.some(o => o.step === "completed"));
  ok("…and the orders no column takes are counted, open ones only", r.body.notOnView === r.body.notOnViewIds.length && r.body.notOnViewIds.includes("LATE1") &&
    !r.body.notOnViewIds.includes("CANIN") && !r.body.notOnViewIds.includes("RUN1") && r.body.orders.find(o => o.orderId === "LATE1").column === "");
  globalThis.__role = "admin";

  console.log("\n=== 2. The getBoardOrders action: each shop's pay on delivery and Net 30 rules ===");
  r = await call({ action: "getBoardOrders" });
  ok("a shop that allows both: allowed, with the terms' days", same(r.body.rules.acme, { payOnDelivery: { allowed: true, localSaleOnly: false }, net30: { allowed: true, defaultDays: 45 } }));
  ok("a shop that turned both off: not allowed", r.body.rules.dist.payOnDelivery.allowed === false && r.body.rules.dist.net30.allowed === false);
  ok("only the shops on the cards", !("idle" in r.body.rules) && same(Object.keys(r.body.rules).sort(), ["acme", "dist"]));
  globalThis.__role = "production";
  r = await call({ action: "getBoardOrders" });
  ok("Production gets the rules too (its menu decides by role)", r.body.rules.acme && r.body.rules.acme.net30.allowed === true);
  globalThis.__role = "admin";
  r = await call({ action: "getBoardOrders", orgIds: ["dist"] });
  ok("one shop's cards: that shop's rules alone", same(Object.keys(r.body.rules), ["dist"]));
  d1._raw.run("DELETE FROM global_settings WHERE key = 'terms'");
  r = await call({ action: "getBoardOrders", orgIds: ["acme"] });
  ok("no terms saved: Net 30's days are 30", r.body.rules.acme.net30.defaultDays === 30);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('terms', ?)", [JSON.stringify({ defaultDays: 45 })]);
  r = await call({ action: "getBoardOrders" }, wrap(d1, { fail: (sql) => /key='enabledPayments'/.test(sql) }));
  ok("rules that can't be read: none, and the cards still come", r.status === 200 && same(r.body.rules, {}) && r.body.orders.length === OPEN.length + 3);
  r = await call({ action: "getBoardOrders" }, wrap(d1, { fail: (sql) => /FROM orders o WHERE/.test(sql) && /readyForPickupAt/.test(sql) ? "o.readyForPickupAt" : false }));
  ok("a database without the board's columns: 409, not ready, what to do", r.status === 409 && r.body.notReady === true && /npm run db:migrate/.test(r.body.message) && !r.body.orders);

  console.log("\n=== 3. setFulfillmentStage: a step already done answers 409 ===");
  const auditCount = (id, action = "order.fulfillment_stage") => d1.q("SELECT count(*) AS n FROM audit_log WHERE orderId = ? AND action = ?", id, action)[0].n;
  const col = (id, c) => d1.q(`SELECT ${c} AS v FROM orders WHERE orderId = ?`, id)[0].v;
  const T3 = ago(3 * DAY);   // Feb 27, 5:30 AM UTC = Feb 26, 11:30 PM in Chicago
  await add("AD1", "acme", 20); ready("AD1", "designApprovedAt = ?1, manufacturedAt = ?1, qaPackedAt = ?1, shippedAt = ?1, deliveredAt = ?1");
  await add("AD2", "acme", 20, { shippingAddress: null }); ready("AD2", "manufacturedAt = ?1, qaPackedAt = ?1, readyForPickupAt = ?1");
  const nb = (s) => String(s || "").replace(/ /g, " ");
  for (const [stage, id, words] of [["digitizingComplete", "AD1", "digitized"], ["designApproved", "AD1", "approved"], ["manufactured", "AD1", "made"],
    ["qaPacked", "AD1", "QA'd and packed"], ["readyForPickup", "AD2", "ready for pickup"], ["delivered", "AD1", "delivered"]]) {
    const before = auditCount(id);
    r = await call({ action: "setFulfillmentStage", org: "acme", orderId: id, stage });
    const c0 = { digitizingComplete: "digitizingCompleteAt", designApproved: "designApprovedAt", manufactured: "manufacturedAt", qaPacked: "qaPackedAt",
      readyForPickup: "readyForPickupAt", delivered: "deliveredAt" }[stage];
    ok(`${stage} again: 409 already_done, "Already ${words}" at its time in Chicago, the date kept, nothing audited`, r.status === 409 && r.body.code === "already_done" &&
      nb(r.body.message) === `Already ${words} (Feb 26, 2026, 11:30 PM).` && col(id, c0) === T3 && auditCount(id) === before);
  }
  for (const stage of ["blankOrdered", "blankReceived", "shipped"]) {
    const c0 = { blankOrdered: "blankOrderedAt", blankReceived: "blankReceivedAt", shipped: "shippedAt" }[stage];
    r = await call({ action: "setFulfillmentStage", org: "acme", orderId: "AD1", stage });
    ok(`${stage} again: still ok, and it keeps its first date`, r.status === 200 && r.body.status === "ok" && col("AD1", c0) === T3);
  }
  ok("stageAlreadyDone_: a step not done yet, an unknown step, no order — all \"\"", S.stageAlreadyDone_({ qaPackedAt: "" }, "qaPacked") === "" &&
    S.stageAlreadyDone_({ shippedAt: T3 }, "shipped") === "" && S.stageAlreadyDone_({ qaPackedAt: T3 }, "bogus") === "" && S.stageAlreadyDone_(null, "qaPacked") === "");
  ok("stageAlreadyDone_: a date-only stamp reads as its own day", S.stageAlreadyDone_({ deliveredAt: "2026-02-20T12:00:00.000Z" }, "delivered") === "Already delivered (Feb 20, 2026).");
  await add("AD3", "acme", 20); ready("AD3", "manufacturedAt = ?1");
  r = await call({ action: "setFulfillmentStage", org: "acme", orderId: "AD3", stage: "qaPacked" });
  ok("a step not done yet still goes through", r.status === 200 && col("AD3", "qaPackedAt") === iso(NOW));
  r = await call({ action: "setFulfillmentStage", org: "acme", orderId: "AD3", stage: "qaPacked" });
  ok("…and the same mark a second time (a second tab) is the 409", r.status === 409 && r.body.code === "already_done" && col("AD3", "qaPackedAt") === iso(NOW));

  console.log("\n=== 4. undoFulfillmentStage: your own step, within 15 minutes ===");
  const undo = (orderId, stage, extra = {}) => call(Object.assign({ action: "undoFulfillmentStage", org: "acme", orderId, stage }, extra));
  const mark = (orderId, stage, extra = {}) => call(Object.assign({ action: "setFulfillmentStage", org: "acme", orderId, stage }, extra));
  const at = (ms) => { NOW = ms; };
  const T0 = NOW;
  globalThis.__role = "production"; globalThis.__actor = "pat@example.com";
  await add("U1", "acme", 20); ready("U1", "manufacturedAt = ?1");
  r = await mark("U1", "qaPacked");
  const markRow = d1.q("SELECT id, actor FROM audit_log WHERE orderId = 'U1' AND action = 'order.fulfillment_stage' ORDER BY id DESC LIMIT 1")[0];
  ok("Production marks an order QA'd and packed (audited as theirs)", r.status === 200 && col("U1", "qaPackedAt") === iso(T0) && markRow.actor === "pat@example.com");
  at(T0 + 14 * MIN + 59000);
  r = await undo("U1", "qaPacked");
  const undoRow = d1.q("SELECT createdAt, actor, detail FROM audit_log WHERE orderId = 'U1' AND action = 'order.fulfillment_stage_undone'")[0];
  ok("14 minutes 59 seconds later the same person takes it back: the date is cleared", r.status === 200 && r.body.status === "ok" && col("U1", "qaPackedAt") === null);
  ok("the answer is the order as it is now, with no money for Production", r.body.order && r.body.order.orderId === "U1" && !r.body.order.qaPackedAt && !("total" in r.body.order) && !("balanceDue" in r.body.order));
  ok("the undo is audited: who, the step, the date it had, and which mark it undoes", undoRow && undoRow.actor === "pat@example.com" && undoRow.createdAt === iso(NOW) &&
    same(JSON.parse(undoRow.detail), { stage: "qaPacked", from: iso(T0), undoes: markRow.id }));
  r = await undo("U1", "qaPacked");
  ok("taking it back twice: that step isn't done", r.status === 409 && r.body.message === "That step isn't done.");
  const T1 = NOW;
  r = await mark("U1", "qaPacked");
  at(T1 + 15 * MIN);
  r = await undo("U1", "qaPacked");
  ok("exactly 15 minutes later: still in time", r.status === 200 && col("U1", "qaPackedAt") === null);
  const T2 = NOW;
  await mark("U1", "qaPacked");
  at(T2 + 15 * MIN + 1000);
  r = await undo("U1", "qaPacked");
  ok("15 minutes and a second later: refused, ask a manager", r.status === 409 && r.body.message === "Only your own step can be taken back, within 15 minutes. Ask a manager to change it with Dates…." &&
    col("U1", "qaPackedAt") === iso(T2));
  ok("a refused undo writes no audit row", auditCount("U1", "order.fulfillment_stage_undone") === 2);
  ok("the minutes are board.js BOARD_UNDO_MINUTES", S.BOARD_UNDO_MINUTES === 15);

  await add("U2", "acme", 20); ready("U2", "manufacturedAt = ?1");
  let T = NOW;
  await mark("U2", "qaPacked");
  globalThis.__actor = "sam@example.com";
  r = await undo("U2", "qaPacked");
  ok("someone else's step: refused, even within the minutes", r.status === 409 && /^Only your own step/.test(r.body.message) && col("U2", "qaPackedAt") === iso(T));
  globalThis.__role = "manager";
  r = await undo("U2", "qaPacked");
  ok("a Manager can't take back Pat's step here either (Dates… is theirs)", r.status === 409 && /^Only your own step/.test(r.body.message));
  globalThis.__role = "production"; globalThis.__actor = "pat@example.com";
  r = await undo("U2", "qaPacked", { org: undefined });
  ok("no shop given: the order is found by its id, and it's undone", r.status === 200 && col("U2", "qaPackedAt") === null);
  // The latest change to that step must be the mark: a newer Dates… change of it, or a newer mark by someone else, wins.
  T = NOW; await mark("U2", "qaPacked");
  d1._raw.run("INSERT INTO audit_log (createdAt, orgId, orderId, action, detail, actor) VALUES (?, 'acme', 'U2', 'order.dates_changed', ?, 'lee@example.com')",
    [iso(NOW + 1000), JSON.stringify({ from: {}, to: { qaPackedAt: iso(T) } })]);
  at(NOW + 2000);
  r = await undo("U2", "qaPacked");
  ok("changed with Dates… since the mark: refused", r.status === 409 && /^Only your own step/.test(r.body.message));
  await add("U3", "acme", 20); ready("U3", "manufacturedAt = ?1");
  await mark("U3", "qaPacked");
  d1._raw.run("INSERT INTO audit_log (createdAt, orgId, orderId, action, detail, actor) VALUES (?, 'acme', 'U3', 'order.dates_changed', ?, 'lee@example.com')",
    [iso(NOW + 1000), JSON.stringify({ from: {}, to: { dueDate: "2026-03-09" } })]);
  d1._raw.run("INSERT INTO audit_log (createdAt, orgId, orderId, action, detail, actor) VALUES (?, 'acme', 'U3', 'order.blanks_from_stock', '{}', 'lee@example.com')", [iso(NOW + 1000)]);
  d1._raw.run("INSERT INTO audit_log (createdAt, orgId, orderId, action, detail, actor) VALUES (?, 'acme', 'U3', 'order.fulfillment_stage', ?, 'lee@example.com')",
    [iso(NOW + 1000), JSON.stringify({ stage: "blankReceived" })]);
  at(NOW + 2000);
  r = await undo("U3", "qaPacked");
  ok("newer changes to other things (a due date, blanks, another step) don't stop it", r.status === 200 && col("U3", "qaPackedAt") === null);
  for (const who of ["unknown", ""]) {
    await add("UA" + (who || "x"), "acme", 20); ready("UA" + (who || "x"), "manufacturedAt = ?1");
    globalThis.__actor = who;
    await mark("UA" + (who || "x"), "qaPacked");
    r = await undo("UA" + (who || "x"), "qaPacked");
    ok(`a mark by ${JSON.stringify(who)} (nobody known) can't be taken back as "your own"`, r.status === 409 && /^Only your own step/.test(r.body.message));
  }
  globalThis.__actor = "pat@example.com";

  // Back office (both halves of the steps) for the early ones; Production only the late ones.
  globalThis.__role = "staff"; globalThis.__actor = "lee@example.com";
  await add("UB", "acme", 20); upd("UB", "paid = 1, paidAt = ?", [ago(DAY)]);
  r = await mark("UB", "blankOrdered");
  ok("Back office orders the blanks", r.status === 200 && !!col("UB", "blankOrderedAt"));
  globalThis.__role = "production"; globalThis.__actor = "lee@example.com";
  r = await undo("UB", "blankOrdered");
  ok("Production can't take back a blank step (its role can't set it)", r.status === 403 && r.body.code === "forbidden" && !!col("UB", "blankOrderedAt"));
  globalThis.__role = "staff";
  d1._raw.run("INSERT INTO audit_log (createdAt, orgId, orderId, action, detail, actor) VALUES (?, 'acme', 'UB', 'order.blanks_from_stock', '{}', 'lee@example.com')", [iso(NOW + 1000)]);
  at(NOW + 2000);
  r = await undo("UB", "blankOrdered");
  ok("blanks taken from stock since the mark: refused", r.status === 409 && /^Only your own step/.test(r.body.message));
  await add("UC", "acme", 20); upd("UC", "paid = 1, paidAt = ?", [ago(DAY)]);
  await mark("UC", "blankOrdered");
  r = await undo("UC", "blankOrdered");
  ok("Back office takes back its own blank order", r.status === 200 && col("UC", "blankOrderedAt") === null && d1.q("SELECT count(*) AS n FROM order_items WHERE orderId = 'UC' AND blankOrderedAt IS NOT NULL")[0].n === 0);

  console.log("\n=== 4. undoFulfillmentStage: what it refuses ===");
  globalThis.__role = "admin"; globalThis.__actor = "pat@example.com";
  r = await undo("U1", "manufactured");
  ok("Manufactured: never (its blanks and transfers were used)", r.status === 409 && r.body.message === "Manufactured can't be taken back — the blanks and transfers were used.");
  r = await undo("U1", "completed");
  ok("Completed: reopen the order instead", r.status === 409 && r.body.message === "Reopen the order instead.");
  for (const s of ["blankShipped", "placed", "", "toString"]) {
    r = await undo("U1", s);
    ok(`${JSON.stringify(s)}: not a step that can be taken back here`, r.status === 400 && r.body.message === "That step can't be taken back here.");
  }
  r = await undo("bad id!", "qaPacked");
  ok("a malformed order id is refused first", r.status === 400 && r.body.message === "That isn't an order number.");
  r = await undo("NOPE1", "qaPacked");
  ok("an order that isn't there: not found", r.status === 404 && r.body.message === "That order wasn't found.");
  r = await undo("U1", "qaPacked", { org: "dist" });
  ok("another shop's order: not found", r.status === 404 && r.body.message === "That order wasn't found.");
  r = await undo("VOIDIN", "qaPacked");
  ok("a voided order: refused", r.status === 409 && r.body.message === "This order is voided.");
  r = await undo("DONEIN", "delivered");
  ok("a completed order: reopen it first", r.status === 409 && r.body.message === "This order is completed. Reopen it first.");
  r = await undo("RUN1", "qaPacked");
  ok("a step that isn't done: refused", r.status === 409 && r.body.message === "That step isn't done.");
  for (const [stage, id, sets, name] of [["qaPacked", "L1", "manufacturedAt = ?1, qaPackedAt = ?1, shippedAt = ?1", "Shipped"],
    ["qaPacked", "L2", "manufacturedAt = ?1, qaPackedAt = ?1, deliveredAt = ?1", "Delivered"],
    ["shipped", "L3", "manufacturedAt = ?1, qaPackedAt = ?1, shippedAt = ?1, deliveredAt = ?1", "Delivered"],
    ["readyForPickup", "L4", "manufacturedAt = ?1, qaPackedAt = ?1, readyForPickupAt = ?1, deliveredAt = ?1", "Delivered"],
    ["qaPacked", "L5", "manufacturedAt = ?1, qaPackedAt = ?1, readyForPickupAt = ?1", "Ready for pickup"],
    ["blankOrdered", "L6", "", "Blank received"], ["blankReceived", "L7", "manufacturedAt = ?1", "Manufactured"],
    ["digitizingComplete", "L8", "designApprovedAt = ?1", "Design approved"], ["designApproved", "L9", "designApprovedAt = ?1, manufacturedAt = ?1", "Manufactured"]]) {
    await add(id, "acme", 20); ready(id, sets);
    r = await undo(id, stage);
    ok(`${stage} with ${name} done too: take that back first`, r.status === 409 && r.body.message === `${name} is done too: take that back first.`);
  }
  await add("PART1", "acme", 20, {}, [{ productId: "cap", name: "Cap", type: "cap", size: "S", qty: 1, unitPrice: 20 }, { productId: "cap", name: "Cap", type: "cap", size: "L", qty: 1, unitPrice: 20 }]);
  upd("PART1", "paid = 1, blankOrderedAt = ?", [ago(DAY)]);
  d1._raw.run("UPDATE order_items SET blankOrderedAt = ? WHERE orderId = 'PART1'", [ago(DAY)]);
  d1._raw.run("UPDATE order_items SET blankReceivedAt = ? WHERE id = (SELECT MIN(id) FROM order_items WHERE orderId = 'PART1')", [ago(DAY)]);
  r = await undo("PART1", "blankOrdered");
  ok("blanks ordered with some lines' blanks received: take that back first", r.status === 409 && r.body.message === "Some of its blanks are received: take that back first (Dates…).");
  d1._raw.run("UPDATE order_items SET cancelDate = ? WHERE orderId = 'PART1' AND blankReceivedAt IS NOT NULL", [ago(DAY)]);
  r = await undo("PART1", "blankOrdered");
  ok("…a cancelled line's blanks don't count (then only the own-step rule is left)", r.status === 409 && /^Only your own step/.test(r.body.message));
  globalThis.__role = null;
  r = await undo("U1", "qaPacked");
  ok("nobody signed in: refused", r.status === 403);

  console.log("\n=== 4. undoFulfillmentStage: Shipped and Delivered in a closed month ===");
  globalThis.__role = "production"; globalThis.__actor = "pat@example.com";
  at(RealDate.parse("2026-03-10T15:00:00.000Z"));
  await add("SH1", "acme", 20); ready("SH1", "manufacturedAt = ?1, qaPackedAt = ?1");
  r = await mark("SH1", "shipped");
  ok("Production ships an order", r.status === 200 && col("SH1", "shippedAt") === iso(NOW));
  d1._raw.run("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-03', ?, 'lee@example.com')", [iso(NOW)]);
  r = await undo("SH1", "shipped");
  ok("sales dated by shipping and its month closed: refused, reopen it first", r.status === 409 && r.body.message === "That month is closed (already filed). Reopen it under Periods & Export first." && !!col("SH1", "shippedAt"));
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('accounting', ?)", [JSON.stringify({ saleDate: "placed" })]);
  r = await undo("SH1", "shipped");
  ok("sales dated by when placed: the shipping date isn't filed, so it's taken back", r.status === 200 && col("SH1", "shippedAt") === null);
  d1._raw.run("DELETE FROM global_settings WHERE key = 'accounting'");
  r = await mark("SH1", "shipped");
  ok("…and can't be marked again into the closed month", r.status === 409 && /is closed \(already filed\)/.test(r.body.message) && col("SH1", "shippedAt") === null);
  d1._raw.run("DELETE FROM closed_periods WHERE month = '2026-03'");
  await mark("SH1", "shipped");
  await mark("SH1", "delivered");
  d1._raw.run("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-03', ?, 'lee@example.com')", [iso(NOW)]);
  r = await undo("SH1", "delivered");
  ok("Delivered in the closed month: refused too", r.status === 409 && /^That month is closed/.test(r.body.message) && !!col("SH1", "deliveredAt"));
  d1._raw.run("DELETE FROM closed_periods WHERE month = '2026-03'");
  r = await undo("SH1", "delivered");
  ok("…and taken back once the month is open again", r.status === 200 && col("SH1", "deliveredAt") === null && !!col("SH1", "shippedAt"));

  console.log("\n=== 4. undoFulfillmentStage: the audit row comes first ===");
  await add("AU1", "acme", 20); ready("AU1", "manufacturedAt = ?1");
  await mark("AU1", "qaPacked");
  r = await call({ action: "undoFulfillmentStage", org: "acme", orderId: "AU1", stage: "qaPacked" }, wrap(d1, { fail: (sql) => /^INSERT INTO audit_log/.test(sql.trim()) }));
  ok("the audit log can't be written: nothing is changed, try again", r.status === 503 && r.body.message === "The audit log couldn't be written, so nothing was changed. Try again." && !!col("AU1", "qaPackedAt"));
  const recent = await S.getRecentStageChanges(d1, "AU1", iso(NOW - 15 * MIN));
  ok("getRecentStageChanges: the order's step changes since then, newest first, with detail", recent.length === 1 && recent[0].action === "order.fulfillment_stage" &&
    recent[0].actor === "pat@example.com" && recent[0].detail.stage === "qaPacked" && typeof recent[0].id === "number");
  ok("getRecentStageChanges: nothing before the time asked", (await S.getRecentStageChanges(d1, "AU1", iso(NOW + 1000))).length === 0);
  globalThis.__actor = undefined;

  console.log("\n=== 5. cleanUserPrefs: the board part ===");
  const cl = (board) => S.cleanUserPrefs({ board });
  ok("an empty board part is kept as empty", same(cl({}), { board: {} }));
  ok("the view: an id, a built-in's key, or none", same(cl({ viewId: 7 }), { board: { viewId: 7 } }) && same(cl({ viewId: "all-steps" }), { board: { viewId: "all-steps" } }) &&
    same(cl({ viewId: null }), { board: { viewId: null } }) && same(cl({ viewId: "" }), { board: { viewId: null } }));
  for (const bad of [0, -2, 1.5, "All Steps", "x".repeat(31), {}, true])
    ok(`a view of ${JSON.stringify(bad)}: the whole save is refused`, cl({ viewId: bad }) === null);
  ok("the mode: list or board", same(cl({ mode: "list" }), { board: { mode: "list" } }) && same(cl({ mode: "board" }), { board: { mode: "board" } }));
  ok("any other mode is refused", cl({ mode: "grid" }) === null && cl({ mode: "" }) === null);
  for (const bad of [null, "x", ["a"], 3]) ok(`a board part of ${JSON.stringify(bad)} is refused`, cl(bad) === null);
  for (const part of ["collapsed", "lanesCollapsed"]) {
    for (const bad of [null, "ready", ["ready"]]) ok(`${part} of ${JSON.stringify(bad)} is refused`, cl({ [part]: bad }) === null);
    ok(`${part}: a view's list that isn't a list is refused`, cl({ [part]: { "all-steps": "ready" } }) === null);
    ok(`${part}: a view named oddly is dropped, the rest kept`, same(cl({ [part]: { "Bad View": ["x"], "all-steps": [] } }), { board: { [part]: { "all-steps": [] } } }));
  }
  ok("folded columns: a view's keys and the board's own __other and __cancelled, each once", same(cl({ collapsed: { "all-steps": ["ready", "__other", "__cancelled", "_x", "ready"] } }),
    { board: { collapsed: { "all-steps": ["ready", "__other", "__cancelled", "_x"] } } }));
  ok("folded columns: three underscores, capitals, spaces, too long, not text — left out", same(cl({ collapsed: { 7: ["___x", "Ready", "a b", "x".repeat(31), 5, null, "made"] } }),
    { board: { collapsed: { 7: ["made"] } } }));
  ok("folded columns: at most 12 a view", cl({ collapsed: { v: Array.from({ length: 20 }, (_, i) => "c" + i) } }).board.collapsed.v.length === 12);
  ok("folded lanes: the board's keys, a shop, a customer's name with spaces and capitals", same(cl({ lanesCollapsed: { production: ["overdue", "s:acme", "c:Example Club", "d:embroidery"] } }),
    { board: { lanesCollapsed: { production: ["overdue", "s:acme", "c:Example Club", "d:embroidery"] } } }));
  ok("folded lanes: up to 80 characters; longer, empty or with control characters left out", same(cl({ lanesCollapsed: { v: ["c:" + "x".repeat(78), "c:" + "x".repeat(79), "", "c:Pat\nSmith", "c:A\u007fB"] } }),
    { board: { lanesCollapsed: { v: ["c:" + "x".repeat(78)] } } }));
  ok("folded lanes: at most 40 a view", cl({ lanesCollapsed: { v: Array.from({ length: 50 }, (_, i) => "c:" + i) } }).board.lanesCollapsed.v.length === 40);
  ok("the other parts stay as they were cleaned", same(S.cleanUserPrefs({ home: { hidden: [] }, runorder: { sort: "due" }, board: { mode: "board" }, extra: 1 }),
    { home: { hidden: [] }, runorder: { sort: "due" }, board: { mode: "board" } }));
  ok("a bad board part refuses the whole save, however good the rest", S.cleanUserPrefs({ home: { hidden: [] }, board: { mode: "grid" } }) === null);
  ok("unknown keys inside the board part are dropped", same(cl({ mode: "list", colour: "red" }), { board: { mode: "list" } }));

  finished = true;
})();
