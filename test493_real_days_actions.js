// Real calendar days only (phase 13), through the actions: a day that doesn't exist (Feb 30, Apr 31) is refused with
// the same answer a badly formed one gets, and nothing is written. Before, Date.parse rolled it into the next month, so
// "2026-02-30" was saved as March 2. A sample of the actions: a payment's date, a step's date (a bare day), an order's
// due date (one and many), the Revenue report's range, an expense, blanks received, and the checkout's "needed by".
// Real migrations, db.js and orders.js on sql.js; invented shops, people and orders.
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ADMIN_ORIGIN, shopOrigin } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + "\nreturn { insertOrder, createProduct, createBlank, getOrderById };")();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'owner@example.com'; " + require("./testlib/roles").adminAs() + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { acme: 'acme' }, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const quiet = [];
console.error = (...a) => quiet.push(a.join(" "));

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Acme Club','t','t',1);`);
  const post = async (url, body) => { const res = await api({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
    request: { url, json: async () => body, headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  const admin = (body) => post(ADMIN_ORIGIN + "/api/orders", Object.assign({ key: "x", org: "acme" }, body));
  const shop = (body) => post(shopOrigin("acme") + "/api/orders", Object.assign({ orgId: "acme", customerName: "Alex Sample", contact: "alex@example.com",
    paymentMethod: "Venmo", deliveryOptionId: "pickup" }, body));
  const count = (sql, ...args) => Number(d1.q(sql, ...args)[0].n);
  await admin({ action: "updateOrg", orgId: "acme", subdomain: "acme", name: "Acme Club", ready: true, deliveryOptions: [{ type: "pickup" }] });
  await lib.createProduct(d1, "acme", { productId: "cap", type: "cap", name: "Club Cap", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true });
  let n = 0;
  const order = async () => {
    const orderId = "RD-" + (++n);
    await lib.insertOrder(d1, { orderId, orgId: "acme", customerName: "Sam Example", contact: "sam@example.com", paymentMethod: "Venmo", placedAt: "2026-01-15T12:00:00.000Z" },
      [{ productId: "cap", name: "Club Cap", type: "cap", size: "OSFA", qty: 1, unitPrice: 20 }]);
    return orderId;
  };

  console.log("=== A payment's date ===");
  const p1 = await order();
  let r = await admin({ action: "addPayment", orderId: p1, amount: 5, method: "cash", date: "2026-02-30" });
  ok("a payment dated Feb 30 is refused like a badly formed date, and nothing is recorded", r.status === 400 && r.body.message === "Date must be YYYY-MM-DD" &&
    count("SELECT count(*) n FROM order_payments WHERE orderId=?", p1) === 0);
  r = await admin({ action: "addPayment", orderId: p1, amount: 5, method: "cash", date: "2026-02-28" });
  ok("…Feb 28 is taken, at noon that day", r.status === 200 && d1.q("SELECT receivedAt FROM order_payments WHERE orderId=?", p1)[0].receivedAt === "2026-02-28T12:00:00.000Z");

  console.log("\n=== A step's date, given as a bare day ===");
  const s1 = await order();
  d1._raw.run("UPDATE orders SET paid=1, paidForWork=1 WHERE orderId=?", [s1]);   // a step needs the order paid
  r = await admin({ action: "setFulfillmentStage", orderId: s1, stage: "blankOrdered", at: "2026-04-31" });
  ok("Apr 31 is refused (not rolled to May 1), and the step isn't recorded", r.status === 400 && r.body.message === "That date and time isn't valid." &&
    d1.q("SELECT blankOrderedAt FROM orders WHERE orderId=?", s1)[0].blankOrderedAt === null);
  r = await admin({ action: "setFulfillmentStage", orderId: s1, stage: "blankOrdered", at: "2026-04-31T09:00" });
  ok("…so is Apr 31 with a time", r.status === 400 && r.body.message === "That date and time isn't valid.");
  r = await admin({ action: "setFulfillmentStage", orderId: s1, stage: "blankOrdered", at: "2026-04-30" });
  ok("…Apr 30 is taken", r.status === 200 && String(d1.q("SELECT blankOrderedAt FROM orders WHERE orderId=?", s1)[0].blankOrderedAt).startsWith("2026-04-30"));

  console.log("\n=== Due dates ===");
  const d1o = await order(), d2o = await order();
  r = await admin({ action: "setOrderDueDate", orderId: d1o, dueDate: "2027-02-30" });
  ok("an order's due date of Feb 30 is refused, and the order keeps none", r.status === 400 && r.body.message === "Invalid date — expected YYYY-MM-DD" &&
    !(await lib.getOrderById(d1, d1o)).dueDate);
  r = await admin({ action: "bulkSetDueDate", orderIds: [d1o, d2o], dueDate: "2027-02-30" });
  ok("…and on several orders at once", r.status === 400 && r.body.message === "Invalid date — expected YYYY-MM-DD" &&
    count("SELECT count(*) n FROM orders WHERE orderId IN (?,?) AND dueDate IS NOT NULL", d1o, d2o) === 0);
  r = await admin({ action: "setOrderDueDate", orderId: d1o, dueDate: "2027-02-28" });
  ok("…Feb 28 is saved", r.status === 200 && (await lib.getOrderById(d1, d1o)).dueDate === "2027-02-28");

  console.log("\n=== The Revenue report's range ===");
  r = await admin({ action: "getRevenueReport", dateFrom: "2026-02-30", dateTo: "2026-03-31" });
  ok("a range from Feb 30 is refused like a badly formed one", r.status === 400 && r.body.message === "Invalid date range — expected YYYY-MM-DD");
  r = await admin({ action: "getRevenueReport", dateFrom: "2026-02-01", dateTo: "2026-02-31" });
  ok("…so is one to Feb 31", r.status === 400 && r.body.message === "Invalid date range — expected YYYY-MM-DD");
  r = await admin({ action: "getRevenueReport", dateFrom: "2026-02-01", dateTo: "2026-02-28" });
  ok("…Feb 1 to Feb 28 runs", r.status === 200);

  console.log("\n=== An expense ===");
  const catId = (await admin({ action: "listExpenseCategories" })).body.categories[0].id;
  const acctId = (await admin({ action: "listAccounts" })).body.accounts[0].id;
  const expenses = () => count("SELECT count(*) n FROM expenses");
  const e0 = expenses();
  r = await admin({ action: "saveExpense", expense: { date: "2026-02-30", description: "Thread", categoryId: catId, amount: 12.5, accountId: acctId } });
  ok("an expense dated Feb 30 is refused like a badly formed date, and nothing is saved", r.status === 400 && r.body.message === "Date must be YYYY-MM-DD" && expenses() === e0);
  r = await admin({ action: "saveExpense", expense: { date: "2026-02-27", description: "Thread", categoryId: catId, amount: 12.5, accountId: acctId } });
  ok("…Feb 27 is saved", r.status === 200 && expenses() === e0 + 1);

  console.log("\n=== Blanks received ===");
  const blankId = (await lib.createBlank(d1, { name: "Blank cap", productType: "cap" }, [{ size: "OSFA", purchasePrice: 3, quantity: 10 }])).id;
  const stock = () => Number(d1.q("SELECT quantity FROM blank_sizes WHERE blankId=? AND size='OSFA'", blankId)[0].quantity);
  const s0 = stock();
  r = await admin({ action: "receiveBlankOrder", receivedAt: "2026-02-30", accountId: acctId, groups: [{ blankId, lines: [{ size: "OSFA", qty: 5, total: 15 }] }] });
  ok("a blank order received on Feb 30 is refused like a badly formed date, and the stock doesn't change", r.status === 400 && r.body.message === "Date must be YYYY-MM-DD" && stock() === s0);
  r = await admin({ action: "receiveBlankOrder", receivedAt: "2026-02-27", accountId: acctId, groups: [{ blankId, lines: [{ size: "OSFA", qty: 5, total: 15 }] }] });
  ok("…received on Feb 27, it goes into stock", r.status === 200 && stock() === s0 + 5);

  console.log("\n=== The checkout's 'needed by' ===");
  // The next Feb 30 still to come (a Feb that hasn't passed yet), so it is within the year the box allows once rolled.
  const today = new Date().toISOString().slice(0, 10);
  let y = Number(today.slice(0, 4)); if (today >= y + "-02-27") y++;
  r = await shop({ orderId: "NB-1", items: [{ productId: "cap", size: "OSFA", qty: 1 }], neededBy: y + "-02-30" });
  ok("an order needed by Feb 30 is refused with the box's own message, and nothing is saved",
    r.status === 400 && r.body.message === "Please pick a 'needed by' date between today and a year from now." && !(await lib.getOrderById(d1, "NB-1")));
  r = await shop({ orderId: "NB-2", items: [{ productId: "cap", size: "OSFA", qty: 1 }], neededBy: y + "-02-28" });
  ok("…needed by Feb 28, it is placed with that due date", r.status === 200 && (await lib.getOrderById(d1, "NB-2")).dueDate === y + "-02-28");

  finished = true;
})().catch((e) => { console.log(String(e && e.stack)); ok("the test ran without an error", false); });
