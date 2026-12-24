const { ok } = require("./testlib/check");
const { makeAuth, prelude, strip, read, request, answer } = require("./testlib/auth-harness");

// What a role without "Payments, discounts and refunds" (orders.payments) is sent and refused, by the real orders.js
// behind the real sign-in (adminAuth.js), for every built-in role and three made-up ones:
//   1. a customer's orders (getCustomer) and a reorder's old prices: no amounts without Payments Read
//   2. a design approval's token: only to a role that can edit orders; the customer's own link keeps working
//   3. a local sale's price over the catalog's: Payments Edit, as on a quote; the usual price is never refused
//   4. an order's invoice and receipt (PDF, desktop page, Send invoice, Resend email, a quote's invoice): Payments Read
// Invented people and shops only.

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const refused = (r, message) => r.status === 403 && r.body.code === "forbidden" && r.body.message === message;
const NO_PRICE = "Your role can't set a custom price. Ask an admin.";
const NO_INVOICE = "Your role can't see order payments, so it can't open or send invoices and receipts. Ask an admin.";
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

(async () => {
  const A = await makeAuth();
  const d1 = A.d1, src = (...files) => files.map(f => strip(read(f))).join("\n") + "\n";
  // The orders endpoint with the PDF writer and the board, which the sign-in harness leaves out.
  const post = new Function("__hits", prelude(false, false) + src("functions/_lib/board.js", "functions/_lib/boardViews.js", "functions/_lib/catalogValidation.js", "functions/_lib/quoteToken.js") +
    "const invalidateCatalogVersionCache = () => {}; const selectBox = () => null;\n" +
    src("functions/_lib/setupStatus.js", "functions/_lib/vendorCredentials.js", "functions/_lib/smtp.js", "functions/_lib/pdf.js", "functions/_lib/email.js", "functions/api/orders.js") + "return onRequestPost;")(A.hits);
  const call = async (body, cookie, env = A.env) => {
    const waits = [], origin = env.EDITION ? "http://localhost" : undefined;   // the desktop program's window
    const req = request("/api/orders", body, { cookie, origin });
    const res = await post({ request: origin ? { ...req, url: origin + "/api/orders" } : req, env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})) });
    await Promise.all(waits);
    return answer(res);
  };
  const admin = await A.firstAdmin("Olive Owner", "olive@example.com");
  const role = async (name, fns) => (await A.users({ action: "saveRole", name, rank: 20, permissions: { fns } }, admin)).body.role.key;
  const floor = { "orders.details": "edit", "customers.records": "read", "orders.invoices": "edit", "quotes.estimates": "edit" };
  const who = {
    admin,
    manager: await A.addUser(admin, "manager", "Mo Manager", "mo@example.com"),
    staff: await A.addUser(admin, "staff", "Sam Staff", "sam@example.com"),
    production: await A.addUser(admin, "production", "Pat Production", "pp@example.com"),
    // Made-up roles: sells and invoices but isn't shown payments; the same with Payments Read; one that only looks.
    seller: await A.addUser(admin, await role("Seller", floor), "Sal Seller", "sal@example.com"),
    clerk: await A.addUser(admin, await role("Clerk", { ...floor, "orders.payments": "read" }), "Cleo Clerk", "cleo@example.com"),
    reader: await A.addUser(admin, await role("Reader", { "orders.details": "read", "customers.records": "read", "orders.invoices": "read", "orders.payments": "read" }), "Rey Reader", "rey@example.com"),
  };
  const PAYS = ["admin", "manager", "staff", "clerk", "reader"], NOT = ["production", "seller"];

  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t');`);
  const lib = new Function(strip(read("functions/_lib/db.js")) + "\nreturn { insertOrder, createProduct, getOrderById };")();
  await lib.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true, personalizationPrice: 5, qtyBreaks: [{ minQty: 10, off: 2 }] });
  const add = (id, contact = "pat@example.com") => lib.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact, placedAt: "2026-03-10T15:00:00.000Z" },
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }, { productId: "__custom__", name: "Banner", type: "custom", size: "OSFA", qty: 1, unitPrice: 30 }]);
  await add("ORD-1"); await add("ORD-2");
  d1._raw.run("INSERT INTO order_payments (orderId, amountCents, method, kind, receivedAt, note) VALUES ('ORD-1', 1000, 'cash', 'payment', '2026-03-11T15:00:00Z', '')");
  const pat = d1.q("SELECT customerId c FROM orders WHERE orderId = 'ORD-1'")[0].c;

  console.log("=== 1. A customer's orders ===");
  const MONEY = ["total", "paidAmount", "balanceDue"];
  for (const k of PAYS) {
    const r = await call({ action: "getCustomer", id: pat }, who[k]);
    const o = r.status === 200 && r.body.orders.find(x => x.orderId === "ORD-1");
    ok(`${k}: each order's total, paid and balance, and the customer's totals`, !!o && o.total === 70 && o.paidAmount === 10 && o.balanceDue === 60 && same(r.body.totals, { orderCount: 2, totalSpent: 140, balanceDue: 130 }));
  }
  for (const k of NOT) {
    const r = await call({ action: "getCustomer", id: pat }, who[k]);
    ok(`${k}: the customer, both orders and how many there are`, r.status === 200 && r.body.customer.name === "Pat Example" && same(r.body.totals, { orderCount: 2 }) &&
      same(r.body.orders.map(o => o.orderId).sort(), ["ORD-1", "ORD-2"]) && r.body.orders.every(o => o.orgId === "club" && !!o.placedAt && o.voided === false));
    ok(`${k}: …and no amount on any of them`, r.body.orders.every(o => MONEY.every(m => !(m in o))));
    const l = await call({ action: "listCustomers" }, who[k]);
    ok(`${k}: the list has order counts and no amounts`, l.status === 200 && l.body.customers.length === 1 && l.body.customers[0].orderCount === 2 &&
      !Object.keys(l.body.customers[0]).some(f => /total|spent|balance|paid/i.test(f)));
  }
  {
    let r = await call({ action: "getOrderForReorder", orderId: "ORD-1" }, who.seller);
    const all = r.body.lines.concat(r.body.reorder.lines);
    ok("a reorder for the seller: both lines, with what they are and none of the old prices", r.status === 200 && same(r.body.lines.map(l => [l.name, l.qty]), [["Cap", 2], ["Banner", 1]]) && all.every(l => !("priceThen" in l) && !("customUnitPrice" in l)));
    r = await call({ action: "getOrderForReorder", orderId: "ORD-1" }, who.clerk);
    ok("…for the clerk (Payments Read): the old prices too", same(r.body.lines.map(l => l.priceThen), [20, 30]) && r.body.lines[1].customUnitPrice === 30);
  }

  console.log("\n=== 2. The design approval's token ===");
  const TOKEN = "f".repeat(32);
  d1._raw.run("INSERT INTO design_verifications (token, orgId, orderId, customerEmail, customerName, message, imagesJson, status, customerNote, sentAt, respondedAt) VALUES (?, 'club', 'ORD-1', 'pat@example.com', 'Pat Example', 'Please check', '[]', 'revision', 'Make it blue', '2026-03-12T15:00:00Z', '2026-03-13T15:00:00Z')", [TOKEN]);
  const reads = { listDesignVerifications: { org: "club" }, getOrdersAllShops: {}, getOrders: { org: "club" }, getOrdersByIds: { org: "club", orderIds: ["ORD-1"] }, getOpenOrders: {}, getBoardOrders: {}, getJobTicket: { orderId: "ORD-1" },
    findOrder: { orderId: "ORD-1" }, getCustomer: { id: pat } };
  const proofIn = (a, b) => a === "listDesignVerifications" ? b.verifications[0] : b.shops[0].verifications[0];
  for (const k of Object.keys(who)) {
    const edits = !["production", "reader"].includes(k);
    for (const a of ["listDesignVerifications", "getOrdersAllShops"]) {
      const r = await call({ action: a, ...reads[a] }, who[k]), v = r.status === 200 ? proofIn(a, r.body) : {};
      ok(`${k}: ${a} has the proof's status, dates and the customer's note, ${edits ? "with" : "without"} its token`, v.orderId === "ORD-1" && v.status === "revision" && v.customerNote === "Make it blue" && !!v.sentAt && !!v.respondedAt &&
        (edits ? v.token === TOKEN : !("token" in v)));
    }
  }
  for (const k of ["production", "reader"]) {
    const leaks = [];
    for (const [a, b] of Object.entries(reads)) { const r = await call({ action: a, ...b }, who[k]); if (r.status !== 200) leaks.push(a + " " + r.status); else if (JSON.stringify(r.body).includes(TOKEN)) leaks.push(a); }
    ok(`${k}: every order read answers, and the token is in none of them (${leaks.join(", ") || "all clear"})`, leaks.length === 0);
  }
  const page = (file) => new Function("__hits", prelude(false, false) + src("functions/_lib/verifyLinks.js", "functions/_lib/pdf.js", "functions/_lib/email.js", file) + "return onRequestGet;")([]);
  {
    const res = await page("functions/api/verify.js")({ env: A.env, request: { url: "https://club.example.com/api/verify?token=" + TOKEN, headers: { get: () => null } } });
    ok("the customer's own link still opens the proof, signed in to nothing", res.status === 200 && (await res.json()).orderId === "ORD-1");
  }

  console.log("\n=== 3. A price typed on a local sale ===");
  const sale = (k, item, extra) => call({ action: "createLocalSale", org: "club", customerName: "Walk In", contact: "555-0100", paymentMethod: "Cash", items: [{ productId: "cap", size: "OSFA", qty: 1, ...item }], ...extra }, who[k]);
  const count = () => d1.q("SELECT count(*) n FROM orders")[0].n;
  const lineOf = async (r) => (await lib.getOrderById(d1, r.body.orderId)).items[0];
  for (const k of ["admin", "manager", "staff"]) {
    const r = await sale(k, { customUnitPrice: 12 });
    ok(`${k} (Payments Edit) sells it at the price typed`, r.status === 200 && (await lineOf(r)).unitPrice === 12);
  }
  for (const k of ["seller", "clerk"]) {
    const before = count(), out = [];
    for (const p of [0, 12, 19.99, 20.01, "0"]) out.push(await sale(k, { customUnitPrice: p }));
    out.push(await sale(k, { customUnitPrice: 20, qty: 10 }));   // ten or more are $18 each
    ok(`${k} (no Payments Edit): $0, less, more and the price before a quantity break are refused, in a quote's words, and nothing is recorded`, out.every(r => refused(r, NO_PRICE)) && count() === before);
    let r = await sale(k, {});
    ok(`${k}: with no price typed the sale is recorded at the shop's price`, r.status === 200 && (await lineOf(r)).unitPrice === 20);
    r = await sale(k, { customUnitPrice: 20 });
    ok(`${k}: …and so it is with that same price typed`, r.status === 200 && (await lineOf(r)).unitPrice === 20);
    r = await sale(k, { customUnitPrice: "18.00", qty: 10 });
    ok(`${k}: …or the quantity break's`, r.status === 200 && (await lineOf(r)).unitPrice === 18);
    r = await sale(k, { customUnitPrice: 20, personalized: true, persName: "Pat" });
    const l = r.status === 200 ? await lineOf(r) : {};
    ok(`${k}: …a personalized line keeps its personalization and its charge`, l.unitPrice === 20 && l.personalizationFee === 5 && l.persName === "Pat");
    r = await sale(k, { productId: "__custom__", name: "Banner", customUnitPrice: 40 });
    ok(`${k}: a custom item, which has no price of its own, takes the price typed (as on a quote)`, r.status === 200 && (await lineOf(r)).unitPrice === 40);
  }
  ok("Production can't record a sale at all", (await sale("production", {})).status === 403);

  console.log("\n=== 4. Invoices and receipts ===");
  const docs = { getOrderPdf: {}, sendInvoice: {}, resendEmail: {} };
  for (const k of Object.keys(who)) for (const a of Object.keys(docs)) {
    const r = await call({ action: a, org: "club", orderId: "ORD-2" }, who[k]);
    const readOnly = ["production", "reader"].includes(k) && a !== "getOrderPdf";   // Edit on invoices, which they never had
    if (readOnly) ok(`${k}: ${a} is refused (Read on invoices)`, r.status === 403);
    else if (NOT.includes(k)) ok(`${k}: ${a} is refused, saying why`, refused(r, NO_INVOICE) && !r.body.file && !r.body.url);
    else if (a === "resendEmail") ok(`${k}: ${a} gets past the permission (no email is set up here, which it says)`, r.status === 502 && /Email isn't set up/.test(r.body.message));
    else ok(`${k}: ${a} answers`, r.status === 200 && (a !== "getOrderPdf" || (/^Invoice ORD-2\.pdf$/.test(r.body.file.filename) && r.body.file.contentBase64.length > 500)));
  }
  {
    const desk = (k) => call({ action: "getInvoiceDocument", org: "club", orderId: "ORD-2" }, who[k], { ...A.env, EDITION: "desktop" });
    const a = await desk("seller"), p = await desk("production"), b = await desk("reader");
    ok("the desktop program's Save invoice PDF: refused to the seller and Production, answered to the reader", refused(a, NO_INVOICE) && refused(p, NO_INVOICE) && b.status === 200 && /ORD-2/.test(b.body.document.html));
  }
  {
    const r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "ORD-2" }, who.seller);
    ok("the pickup email isn't an invoice: the seller gets past the permission (the order just isn't ready yet)", r.status === 409 && /Ready for pickup first/.test(r.body.message));
    const est = await call({ action: "convertEstimate", id: 1, sendInvoice: true }, who.seller), plain = await call({ action: "convertEstimate", id: 1 }, who.seller);
    ok("converting a quote and emailing its invoice is refused to the seller; converting alone is not", refused(est, NO_INVOICE) && plain.status === 404);
    ok("…and the clerk may ask for both", (await call({ action: "convertEstimate", id: 1, sendInvoice: true }, who.clerk)).status === 404);
  }
  {
    const sent = d1.q("SELECT token FROM order_invoices WHERE orderId = 'ORD-2'")[0];
    const res = await page("functions/api/invoice.js")({ env: A.env, waitUntil: () => {}, request: { url: "https://club.example.com/api/invoice?token=" + sent.token, headers: { get: () => null } } });
    const b = await res.json();
    ok("the customer's invoice link still opens their invoice, signed in to nothing", res.status === 200 && b.invoice && b.invoice.orderId === "ORD-2");
  }
  const stored = (await A.users({ action: "listRoles" }, admin)).body.roles.find(r => r.key === "production").permissions.fns;
  ok("Production's stored permissions are as they were: invoices Read, payments none", stored["orders.invoices"] === "read" && stored["orders.payments"] === "none");
})();
