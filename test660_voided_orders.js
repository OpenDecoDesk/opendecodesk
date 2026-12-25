// A voided order is closed: no payment, discount, step, date, line or shipping can be put on it (orders.js voidedNo_), while
// what sets its money right still works. Through the real handlers on real SQL:
//   * every closed action is refused with 409 "This order is voided…" and writes nothing, on an unpaid and on a paid order;
//   * several orders at once: the voided ones are left out, the others go ahead;
//   * a refund, voiding an entry and an entry's date still work; a payment whose answer was lost before the void still
//     answers as recorded; money from Stripe still goes in; a payment that meets the void half way isn't recorded;
//   * every action of the order's permissions is on one of the lists below, so a new one has to choose.
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { adminAs } = require("./testlib/roles");
const { ADMIN_ORIGIN, shopOrigin } = require("./testlib/hosts.js");
const auth = require("./testlib/auth-harness");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js")), hostSrc = strip(read("functions/_lib/hostConfig.js")), httpSrc = strip(read("functions/_lib/http.js"));
// Mail is never sent from here: the one function that would is swapped for one that says it did.
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { return true; }\n";
const { selectBox } = new Function(strip(read("functions/_lib/boxSize.js")) + "\nreturn { selectBox };")();
globalThis.__role660 = "admin";
const S = new Function("selectBox", hostSrc + "\n" + httpSrc + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test'; const stageFn = (s) => 'orders.' + s;\n" + adminAs({ roleFrom: "globalThis.__role660" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { acme: 'acme' }, orgs: {}, features: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  strip(read("functions/_lib/board.js")) + "\n" + dbSrc + "\n" + emailSrc + "\n" + strip(read("functions/_lib/digital.js")) + "\n" + strip(read("functions/api/orders.js")) +
  `\nreturn { post: onRequestPost, getOrderById, addOrderPayment, settleOrderBalanceOnce };`)(selectBox);

const ENV = { SIGNING_SECRET: "s".repeat(40) };
const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const newDb = async (before) => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) if (!before || f < before) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready, shippingEnabled) VALUES ('acme','acme','Example Club','t','t',1,1);`);
  return d1;
};
const harness = (d1) => {
  const call = async (url, body) => {
    const waits = [];
    const res = await S.post({ env: { DB: d1, ...ENV }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url, json: async () => body, headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const admin = (body) => call(ADMIN_ORIGIN + "/api/orders", { key: "x", org: "acme", ...body });
  let n = 0;
  const shop = async (items, extra = {}) => { const orderId = "WEB-" + (++n);
    return { orderId, ...(await call(shopOrigin("acme") + "/api/orders",
      { orderId, orgId: "acme", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", items, ...extra })) }; };
  return { call, admin, shop };
};


const CLOSED = {   // refused on a voided order: what each is sent
  markPaidManual: {}, addPayment: { amount: 5, method: "cash" }, setDiscount: { amount: 2 }, setShippingPaidAmount: { amount: 3 },
  applyOrderDiscountCode: { code: "SAVE" }, removeOrderDiscountCode: { code: "SAVE" }, redeemGiftCard: { code: "AAAA-BBBB-CCCC-DDDD" }, setRushFee: { rush: true, fee: 5 },
  editOrder: (o) => ({ removals: [{ itemId: o.items[0].sheetRow, reason: "x" }] }), priceOrderEdit: (o) => ({ updates: [{ itemId: o.items[0].sheetRow, productId: "tee", size: "S", qty: 3 }] }),
  updateOrderDate: { date: "2026-01-05" }, setOrderDates: { dates: { placedAt: "2026-01-05T12:00:00Z" } }, setOrderDueDate: { dueDate: "2027-01-05" },
  refreshOrderFromCatalog: {}, saveOrderItemFile: (o) => ({ itemId: o.items[0].sheetRow, fileKey: "order-files/1/a.png" }),
  saveOrderItemDesign: (o) => ({ itemId: o.items[0].sheetRow, machineFileKey: "order-files/1/a.dst" }), cancelLineItem: (o) => ({ sheetRow: o.items[0].sheetRow }),
  useBlanksFromStock: {}, releaseSetAsideStock: {}, addBlankShipment: (o) => ({ itemIds: [o.items[0].sheetRow], trackingNumber: "1Z" }),
  checkInGarments: (o) => ({ itemId: o.items[0].sheetRow, counts: [{ size: "S", qty: 1 }] }), undoGarmentCheckin: (o) => ({ itemId: o.items[0].sheetRow }),
  setLineBlank: (o) => ({ itemId: o.items[0].sheetRow, blankId: 1 }), recordTracking: { trackingNumber: "1Z999" },
  setShippingInfo: { shippingAddress: { name: "Pat Example", line1: "1 Example St", city: "Anytown", state: "OH", zip: "43000" }, shippingCost: 4 },
  setPayOnDelivery: { on: true }, setOrderTerms: { net30: true, poNumber: "PO-1" }, setOrderCustomer: { customerId: null }, resendEmail: {}, sendInvoice: {},
  setFulfillmentStage: { stage: "designApproved" }, undoFulfillmentStage: { stage: "designApproved" },
  startRun: (o) => ({ itemId: o.items[0].sheetRow }), markManufacturedOnMachine: (o) => ({ itemId: o.items[0].sheetRow }), markHoopingDone: (o) => ({ itemId: o.items[0].sheetRow }),
  makeTransferLine: (o) => ({ itemId: o.items[0].sheetRow }), makeDecoratedLine: (o) => ({ itemId: o.items[0].sheetRow }), setTransfersApplied: (o) => ({ itemId: o.items[0].sheetRow }),
  setDecorationStarted: (o) => ({ itemId: o.items[0].sheetRow }), setTransferReceived: (o) => ({ itemId: o.items[0].sheetRow }),
};
// Refuse it with a check of their own that comes first here (a feature, a code or a card that isn't there): any refusal will do.
const OWN_WORDS = ["applyOrderDiscountCode", "removeOrderDiscountCode", "redeemGiftCard", "checkInGarments", "undoGarmentCheckin", "setLineBlank", "setPayOnDelivery", "setOrderTerms", "setRushFee",
  "resendEmail", "sendInvoice", "undoFulfillmentStage", "refreshOrderFromCatalog", "addBlankShipment", "setFulfillmentStage"];
const BULK = ["bulkSetDueDate", "bulkCancelLineItems", "bulkRecordTracking", "setOrderCompleted", "sendDesignVerification", "bulkVoidOrders"];   // leave the voided ones out
const STAYS = {   // still possible, and why
  money: ["recordRefund", "setLineItemRefund", "refundToGiftCard", "voidPayment", "deletePayment", "setPaymentDate", "setPaymentAccount", "setRefundShipping", "setLabelRefunded"],
  shipments: ["updateBlankShipment", "deleteBlankShipment", "checkBlankShipments", "checkDeliveries"],   // the pieces keep coming, whoever they were for
  cleanUp: ["updateCustomerInfo", "deleteOrderItemFile", "revokeDownloads", "resetDownloads"],
  ownCheck: ["createShippingPaymentLink", "acceptOrderPo", "confirmNet30Hold", "refuseNet30Hold", "resendDownloads", "deleteOrder", "voidOrder"],   // they refuse it themselves
  notOneOrder: ["createLocalSale", "checkLocalSaleCode", "getReceiptEmailState", "touchOrderPresence", "listExpenseCategories", "priceDecoration"],
};
// Work on the shop floor that isn't about one order's going on: the lists, and what ends or takes back a run or a mark.
const FLOOR = ["completeRun", "abortRun", "listAbortReasons"];
const FNS = ["run.runs", "run.markMade", "transfer.mark", "orders.details", "orders.stepsEarly", "orders.stepsLate", "orders.shipping", "orders.payments", "orders.payOnDelivery", "orders.terms", "orders.invoices", "orders.downloads"];
const TABLES = ["orders", "order_items", "order_payments", "order_item_files", "blank_shipments", "design_verifications", "production_runs", "audit_log"];

(async () => {
  const d1 = await newDb();
  const { admin, shop } = harness(d1);
  await admin({ action: "createProduct", productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "sized", sizePricing: { S: 20, M: 20 }, visible: true, weightOz: 6, noDesignNeeded: true });
  const order = async () => { const r = await shop([{ productId: "tee", size: "S", qty: 2 }]); if (r.status !== 200) throw new Error(JSON.stringify(r.body)); return S.getOrderById(d1, r.orderId); };
  const voided = (id) => d1._raw.exec(`UPDATE orders SET voidedAt = '2026-12-01T00:00:00.000Z', voidReason = 'test' WHERE orderId = '${id}'`);
  const dump = () => JSON.stringify(TABLES.map(t => d1.q("SELECT * FROM " + t)));
  const orderOf = (id) => S.getOrderById(d1, id);

  let r1;
  console.log("\n=== Every closed action ===");
  for (const paid of [false, true]) {
    const o = await order();
    if (paid) await admin({ action: "addPayment", orderId: o.orderId, amount: 40, method: "cash" });
    voided(o.orderId);
    const wrong = [], wrote = [];
    for (const [action, more] of Object.entries(CLOSED)) {
      const was = dump();
      const r = await admin({ action, orderId: o.orderId, ...(typeof more === "function" ? more(o) : more) });
      const said = String(r.body.message || "");
      if (OWN_WORDS.includes(action) ? r.status < 400 : !(r.status === 409 && /^This order is voided/.test(said))) wrong.push(action + " " + r.status + " " + said);
      if (dump() !== was) wrote.push(action);
    }
    ok(`${paid ? "paid" : "unpaid"}: ${Object.keys(CLOSED).length} actions are refused on a voided order (${wrong.join("; ") || "all"})`, wrong.length === 0);
    ok(`${paid ? "paid" : "unpaid"}: …and none of them wrote anything (${wrote.join(", ") || "none"})`, wrote.length === 0);
  }
  {
    const o = await order(); await admin({ action: "markPaidManual", orderId: o.orderId, emailReceipt: false }); voided(o.orderId);
    const got = [], was = dump();   // a flag another action uses to take its mark back opens nothing here
    for (const a of ["startRun", "markHoopingDone", "markManufacturedOnMachine", "makeTransferLine", "makeDecoratedLine", "saveOrderItemDesign", "saveOrderItemFile"])
      for (const flag of ["on", "applied", "received", "undefined"]) got.push((await admin({ action: a, orderId: o.orderId, itemId: o.items[0].sheetRow, fileKey: "order-files/1/a.png", machineFileKey: "order-files/1/a.dst", [flag]: false })).status);
    ok("…whatever flags come with it, and nothing is written", got.every(x => x === 409) && dump() === was);
    r1 = await admin({ action: "setDecorationStarted", orderId: o.orderId, itemId: o.items[0].sheetRow, on: false });
    ok("a mark can be taken back on a voided order", r1.status !== 409);
  }
  { const o = await order(); await admin({ action: "markPaidManual", orderId: o.orderId, emailReceipt: false }); voided(o.orderId);
    const r = await admin({ action: "setFulfillmentStage", orderId: o.orderId, stage: "designApproved" });
    ok("a step on a voided, paid order says the order is voided", r.status === 409 && /the order is voided/.test(r.body.message)); }

  console.log("\n=== Several orders at once ===");
  const a = await order(), v = await order(); voided(v.orderId);
  const q1 = (sql, ...p) => d1.q(sql, ...p)[0] || null;
  const both = [a.orderId, v.orderId];
  let r = await admin({ action: "bulkSetDueDate", orderIds: both, dueDate: "2027-02-01" });
  ok("due dates: only the live order gets one", r.body.updated === 1 && (await orderOf(a.orderId)).dueDate === "2027-02-01" && !(await orderOf(v.orderId)).dueDate);
  r = await admin({ action: "bulkRecordTracking", orderIds: both, trackingNumber: "1Z1" });
  ok("tracking: only the live order gets it, and the other is counted as left out", r.body.updated === 1 && r.body.skipped === 1 && !(await orderOf(v.orderId)).trackingNumber);
  r = await admin({ action: "bulkSetFulfillmentStage", orderIds: both, stage: "digitizingComplete" });
  ok("steps: the voided order is skipped, saying why", (r.body.errors || []).some(e => e.startsWith(v.orderId) && /voided/.test(e)));
  r = await admin({ action: "bulkCancelLineItems", sheetRows: [a.items[0].sheetRow, v.items[0].sheetRow] });
  ok("cancelling lines: only the live order's is cancelled", r.status === 200 && !!(await orderOf(a.orderId)).items[0].cancelDate && !(await orderOf(v.orderId)).items[0].cancelDate);
  d1._raw.exec(`UPDATE orders SET completedAt = '2026-12-01T00:00:00.000Z' WHERE orderId = '${v.orderId}'`);
  r = await admin({ action: "setOrderCompleted", orderIds: [v.orderId], completed: false });
  ok("a voided order isn't reopened", r.body.updated === 0 && !!(await orderOf(v.orderId)).completedAt);

  console.log("\n=== What sets its money right ===");
  const m = await order(), key = "k".repeat(32);
  await admin({ action: "addPayment", orderId: m.orderId, amount: 40, method: "cash", requestId: key });
  voided(m.orderId);
  r = await admin({ action: "addPayment", orderId: m.orderId, amount: 40, method: "cash", requestId: key });
  ok("a payment recorded before the void, its answer lost: sent again, it answers as recorded, once", r.status === 200 && r.body.duplicate === true && (await orderOf(m.orderId)).payments.length === 1);
  r = await admin({ action: "recordRefund", orderId: m.orderId, amount: 15, method: "cash" });
  ok("a refund is recorded on a voided order", r.status === 200 && (await orderOf(m.orderId)).netReceived === 25);
  const pay = (await orderOf(m.orderId)).payments.find(p => p.amount > 0);
  r = await admin({ action: "setPaymentDate", orderId: m.orderId, paymentId: pay.id, at: new Date(Date.parse(m.placedAt) + 1000).toISOString() });
  ok("…an entry's date can be put right", r.status === 200);
  const back = (await orderOf(m.orderId)).payments.find(p => p.amount < 0);
  r = await admin({ action: "voidPayment", orderId: m.orderId, paymentId: back.id, reason: "mistake" });
  ok("…and an entry voided", r.status === 200 && (await orderOf(m.orderId)).netReceived === 40);

  console.log("\n=== The void lands while a payment is saved ===");
  const q = await order(); voided(q.orderId);
  ok("a payment typed in isn't written", await S.addOrderPayment(d1, q.orderId, 5, "", "", { method: "cash", notVoided: true }) === 0 && (await orderOf(q.orderId)).payments.length === 0);
  ok("…nor the balance by Mark as paid", (await S.settleOrderBalanceOnce(d1, q.orderId, "x")).tookRow === false && (await orderOf(q.orderId)).payments.length === 0);
  ok("money that arrived from Stripe still is", await S.addOrderPayment(d1, q.orderId, 5, "Card", "pi_test_660", { method: "card" }) > 0 && (await orderOf(q.orderId)).netReceived === 5);

  // The void lands between an action's own check and its write: the statement `when` first matches runs after it.
  const meanwhile = async (when, act, go) => {
    const real = d1.prepare; let done = false;
    d1.prepare = function (sql) { if (!done && when.test(sql)) { done = true; act(); } return real.call(d1, sql); };
    try { const x = await go(); return { ...x, done }; } finally { d1.prepare = real; }
  };
  const e1 = await order(); await admin({ action: "addPayment", orderId: e1.orderId, amount: 40, method: "card" });
  r = await meanwhile(/SELECT i\.id, i\.orderId, o\.blankOrderedAt/, () => voided(e1.orderId), () => admin({ action: "editOrder", orderId: e1.orderId, removals: [{ itemId: e1.items[0].sheetRow, reason: "x", refundAmount: 5, refundMethod: "card" }] }));
  { const line = (await orderOf(e1.orderId)).items[0];
    ok("Edit items: an order voided while it is saved is refused, and its line is neither cancelled nor refunded", r.done && r.status === 409 && /This order is voided/.test(r.body.message) && !line.cancelDate && !line.refundDate
      && !q1("SELECT 1 AS x FROM audit_log WHERE orderId = ? AND action = 'order.edited'", e1.orderId)); }
  const e2 = await order();
  r = await meanwhile(/INSERT INTO audit_log[\s\S]*FROM orders WHERE/, () => d1._raw.exec(`INSERT INTO order_payments (orderId, amountCents, note, receivedAt, externalRef, method, kind) VALUES ('${e2.orderId}', 2000, '', '2026-12-01T00:00:00Z', '', 'cash', 'payment')`),
    () => admin({ action: "voidOrder", orderId: e2.orderId, reason: "x" }));
  ok("voiding: a payment recorded meanwhile stops it, and nothing says it was voided", r.done && r.status === 409 && !(await orderOf(e2.orderId)).voidedAt && !q1("SELECT 1 AS x FROM audit_log WHERE orderId = ? AND action = 'order.voided'", e2.orderId));
  const e3 = await order();
  r = await admin({ action: "voidOrder", orderId: e3.orderId, reason: "Twice" });
  ok("…an order with no money is voided, with its entry", r.status === 200 && !!(await orderOf(e3.orderId)).voidedAt && !!q1("SELECT 1 AS x FROM audit_log WHERE orderId = ? AND action = 'order.voided'", e3.orderId));

  const e4 = await order(); let fails = 0;   // what follows the void: one hiccup is tried again, a lasting one is said
  const stuck = async (times, id) => { const real = d1.prepare; fails = 0;
    d1.prepare = function (sql) { if (/SELECT u\.id, c\.code FROM discount_code_uses/.test(sql) && fails < times) { fails++; throw new Error("D1 down"); } return real.call(d1, sql); };
    try { return await admin({ action: "voidOrder", orderId: id, reason: "x" }); } finally { d1.prepare = real; } };
  r = await stuck(1, e4.orderId);
  ok("…a step after the void that fails once is tried again", fails === 1 && r.status === 200 && r.body.voided === true && !r.body.warning && !!(await orderOf(e4.orderId)).voidedAt);
  const e5 = await order(); r = await stuck(9, e5.orderId);
  ok("…one that keeps failing: the order is voided, and the answer says what to check", r.status === 200 && r.body.voided === true && /discount code/.test(r.body.warning || "") && !!(await orderOf(e5.orderId)).voidedAt);
  const adminJs = read("public/admin.js"), at = adminJs.indexOf("function runsOffListHtml_("), offList = new Function("escapeHtml", adminJs.slice(at, adminJs.indexOf("\n}\n", at) + 3) + "return runsOffListHtml_;")((x) => String(x));
  const run = (itemId, more = {}) => ({ runId: itemId, itemId, orgId: "acme", orderId: "O-" + itemId, machineName: "M" + itemId, stepNo: 1, stepCount: 1, ...more });
  const box = offList([run(1), run(2), run(3, { lineCancelled: true })], [{ itemId: "1" }]);
  ok("Run order: a run whose line has a card isn't listed twice; one without can be finished or aborted, a cancelled line's only aborted",
    !box.includes("O-1") && box.includes("O-2") && (box.match(/run-complete-btn/g) || []).length === 1 && (box.match(/run-abort-btn/g) || []).length === 2 && offList([run(1)], [{ itemId: 1 }]) === "");

  console.log("\n=== The customer's proof link and a shipping label ===");
  const proof = await order(), open = await order();
  for (const [o, token] of [[proof, "tok-void"], [open, "tok-live"]]) d1._raw.exec(`INSERT INTO design_verifications (token, orderId, orgId, customerName, customerEmail, message, imagesJson, status, sentAt)
    VALUES ('${token}', '${o.orderId}', 'acme', 'Pat Example', 'pat@example.com', 'Look', '[]', 'pending', '${new Date().toISOString()}')`);
  voided(proof.orderId);
  const V = new Function(hostSrc + "\n" + httpSrc + "\n" + dbSrc + "\nconst sendDesignVerificationResponseNotification = async () => {};\n" + strip(read("functions/_lib/verifyLinks.js")) + "\n" + strip(read("functions/api/verify.js")) + "\nreturn { onRequestGet, onRequestPost };")();
  const answer = async (token) => { const res = await V.onRequestPost({ env: { DB: d1, ...ENV }, request: { url: "https://x.example/api/verify", json: async () => ({ token, action: "approved" }) } }); return { status: res.status, body: JSON.parse(await res.text()) }; };
  const look = await V.onRequestGet({ env: { DB: d1, ...ENV }, request: { url: "https://x.example/api/verify?token=tok-void" } });
  ok("the proof link of a voided order says the order was cancelled", look.status === 410 && /order was cancelled/.test(await look.text()));
  r = await answer("tok-void");
  ok("…and can't approve it: no step is set and the proof stays unanswered", r.status === 410 && !(await orderOf(proof.orderId)).designApprovedAt && q1("SELECT status FROM design_verifications WHERE token='tok-void'").status === "pending");
  r = await answer("tok-live");
  ok("a live order's proof is approved as before", r.status === 200 && !!(await orderOf(open.orderId)).designApprovedAt);
  { const U = read("functions/api/upload-verify.js"); ok("…nor can pictures be sent through it", U.indexOf("row.orderVoidedAt") > 0 && U.indexOf("row.orderVoidedAt") < U.indexOf("IMAGES.put")); }
  const label = read("functions/api/shippo-label.js");
  ok("buying a label: the void is checked before anything is claimed or paid, and after a reprint has been answered",
    label.indexOf("orderData.voidedAt") > label.indexOf('"reprint"') && label.indexOf("orderData.voidedAt") < label.indexOf("await claimLabelPurchase("));

  console.log("\n=== Every order action has its place ===");
  const P = await import("data:text/javascript;base64," + Buffer.from(read("functions/_lib/permissions.js")).toString("base64"));
  const placed = new Set([...Object.keys(CLOSED), ...BULK, ...FLOOR, ...Object.values(STAYS).flat()]);
  const needs = (a) => JSON.stringify(P.ACTION_PERM[a] || "");
  const reads = (a) => FNS.some(f => needs(a).includes(`"${f}","read"`));
  const lost = Object.keys(P.ACTION_PERM).filter(a => FNS.some(f => needs(a).includes(`"${f}"`)) && !reads(a) && !placed.has(a) && !/^get/.test(a) && a !== "bulkSetFulfillmentStage");
  ok(`each action that changes an order is on a list above: closed, left out in bulk, or still possible (${lost.join(", ") || "all"})`, lost.length === 0 && Object.keys(P.ACTION_PERM).length > 200);
})().catch(e => { ok("the test ran to its end: " + (e && e.stack), false); });
