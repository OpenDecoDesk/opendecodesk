const { ok } = require("./testlib/check");
const { makeAuth, prelude, strip, read, request, answer } = require("./testlib/auth-harness");

// Behind the real sign-in, by role:
//   1. a quote's link token: only to a role that can edit quotes. The customer's other links (invoice, download, Net 30,
//      gift card number) are in no order, quote, gift card or download read.
//   2. Edit items answers with the order's new amounts only with Payments Read, and an edit whose prices can't be read is
//      refused with nothing changed, whatever price the request carries
//   3. Communications has no order amounts without Payments Read
// Invented people and shops only.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

(async () => {
  const A = await makeAuth();
  const d1 = A.d1, src = (...files) => files.map(f => strip(read(f))).join("\n") + "\n";
  const post = new Function("__hits", prelude(false, false) + src("functions/_lib/board.js", "functions/_lib/boardViews.js", "functions/_lib/catalogValidation.js", "functions/_lib/quoteToken.js") +
    "const invalidateCatalogVersionCache = () => {}; const selectBox = () => null;\n" +
    src("functions/_lib/setupStatus.js", "functions/_lib/vendorCredentials.js", "functions/_lib/smtp.js", "functions/_lib/pdf.js", "functions/_lib/email.js", "functions/_lib/deliveryCheck.js", "functions/api/orders.js") + "return onRequestPost;")(A.hits);
  const call = async (body, cookie, env = A.env) => {
    const waits = [];
    const res = await post({ request: request("/api/orders", body, { cookie }), env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})) });
    await Promise.all(waits);
    return answer(res);
  };
  const quotePage = new Function("__hits", prelude(false, false) + src("functions/_lib/catalogValidation.js", "functions/_lib/pdf.js", "functions/_lib/email.js") +
    "const convertEstimateToOrder_ = async () => ({ error: 'not in this test' });\n" + src("functions/api/estimate.js") + "return { onRequestGet, onRequestPost };")([]);
  const lib = new Function(src("functions/_lib/db.js") + "return { insertOrder, createProduct, getOrderById, createEstimate, saveEstimateItems, markEstimateSent, sendOrderInvoice, orderDownloadSalt, newNet30ConfirmToken, issueGiftCard, addOwnerNotice, recordSystemIssue };")();

  const admin = await A.firstAdmin("Olive Owner", "olive@example.com");
  const role = async (name, fns) => (await A.users({ action: "saveRole", name, rank: 20, permissions: { fns } }, admin)).body.role.key;
  const who = {
    admin,
    manager: await A.addUser(admin, "manager", "Mo Manager", "mo@example.com"),
    staff: await A.addUser(admin, "staff", "Sam Staff", "sam@example.com"),
    production: await A.addUser(admin, "production", "Pat Production", "pp@example.com"),
    // Made-up roles: looks at everything here but payments; edits quotes and orders without payments; the same with them.
    looker: await A.addUser(admin, await role("Looker", { "orders.details": "read", "quotes.estimates": "read", "customers.records": "read", "settings.comms": "read", "giftcards.cards": "read", "orders.downloads": "read", "orders.invoices": "read" }), "Lou Looker", "lou@example.com"),
    seller: await A.addUser(admin, await role("Seller", { "orders.details": "edit", "quotes.estimates": "edit", "customers.records": "read", "settings.comms": "read" }), "Sal Seller", "sal@example.com"),
    clerk: await A.addUser(admin, await role("Clerk", { "orders.details": "edit", "quotes.estimates": "read", "customers.records": "read", "orders.payments": "read", "settings.comms": "read" }), "Cleo Clerk", "cleo@example.com"),
  };

  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t');`);
  const product = (productId, more) => lib.createProduct(d1, "club", { productId, type: "cap", name: productId === "cap" ? "Cap" : "Visor", pricingMode: "flat", flatPrice: 20, visible: true, ...more });
  await product("cap"); await product("visor");
  const add = (id) => lib.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: new Date().toISOString() },
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }, { productId: "visor", name: "Visor", type: "cap", size: "OSFA", qty: 1, unitPrice: 17 }]);
  await add("ORD-1"); await add("ORD-2");
  const pat = d1.q("SELECT customerId c FROM orders WHERE orderId = 'ORD-1'")[0].c;

  console.log("=== 1. A quote's link ===");
  const q = await lib.createEstimate(d1, { orgId: "club", customerId: pat, title: "Caps" });
  const qid = q.id || (q.estimate && q.estimate.id) || d1.q("SELECT id FROM estimates")[0].id;
  await lib.saveEstimateItems(d1, qid, [{ kind: "custom", name: "Caps", qty: 2, unitPrice: 20, taxable: true }]);
  await lib.markEstimateSent(d1, qid, { sentTo: "pat@example.com", taxMode: "inclusive", taxRateBps: 0 });
  const token = d1.q("SELECT token t FROM estimates")[0].t;
  for (const [k, gets] of [["admin", true], ["manager", true], ["staff", true], ["seller", true], ["looker", false], ["clerk", false]]) {
    const r = await call({ action: "getEstimate", id: qid }, who[k]);
    ok(`${k}: the quote, its line and total, ${gets ? "with" : "without"} its link's token`, r.status === 200 && r.body.estimate.status === "sent" && r.body.items.length === 1 && r.body.totals.total === 40 &&
      r.body.customer.name === "Pat Example" && (gets ? r.body.estimate.token === token : !JSON.stringify(r.body).includes(token) && !("token" in r.body.estimate)));
    const l = await call({ action: "listEstimates" }, who[k]);
    ok(`${k}: the list has the quote and no token`, l.status === 200 && l.body.estimates.length === 1 && !JSON.stringify(l.body).includes(token));
  }
  ok("Production can't open a quote", (await call({ action: "getEstimate", id: qid }, who.production)).status === 403);
  {
    const page = (body) => ({ url: "https://club.example.com/api/estimate" + (body ? "" : "?token=" + token), json: async () => body, headers: { get: () => null } });
    const g = await quotePage.onRequestGet({ env: A.env, request: page(), waitUntil: () => {} });
    ok("the customer's link still opens the quote", g.status === 200 && (await g.json()).estimate.canAccept === true);
    const p = await quotePage.onRequestPost({ env: A.env, request: page({ token, action: "changes", note: "Blue, please" }), waitUntil: () => {} });
    ok("…and answers it with nothing else asked", p.status === 200 && d1.q("SELECT status s FROM estimates")[0].s === "changes");
  }
  {
    // The other links and numbers a customer is sent, and every read that is about their order.
    const inv = await lib.sendOrderInvoice(d1, { orderId: "ORD-1", orgId: "club", sentTo: "pat@example.com", message: "", allowDelivery: true });
    const salt = await lib.orderDownloadSalt(d1, "ORD-1");
    d1._raw.run("UPDATE orders SET net30HeldAt = '2026-03-10T15:00:00Z' WHERE orderId = 'ORD-1'");
    const n30 = await lib.newNet30ConfirmToken(d1, "ORD-1"), hash = d1.q("SELECT net30ConfirmHash h FROM orders WHERE orderId = 'ORD-1'")[0].h;
    const card = await lib.issueGiftCard(d1, { amountCents: 5000, recipientName: "Pat", by: "test" });
    const secrets = { invoice: inv.token, download: salt, net30: n30.split(".")[1], net30hash: hash, gift: card.code, giftPlain: String(card.code).replace(/-/g, "") };
    ok("(each of them exists)", Object.values(secrets).every(s => typeof s === "string" && s.length >= 12));
    const reads = [["getOrders", { org: "club" }], ["getOrdersAllShops", {}], ["getOrdersByIds", { org: "club", orderIds: ["ORD-1"] }], ["getOpenOrders", {}], ["getJobTicket", { orderId: "ORD-1" }], ["findOrder", { orderId: "ORD-1" }],
      ["getCustomer", { id: pat }], ["getEstimate", { id: qid }], ["listGiftCards", {}], ["getGiftCard", { id: card.id }], ["getOrderDownloads", { org: "club", orderId: "ORD-1" }], ["getPendingCommunications", {}]];
    for (const k of ["admin", "looker"]) {
      const bad = [];
      for (const [action, b] of reads) {
        const r = await call({ action, ...b }, who[k]), t = JSON.stringify(r.body);
        if (r.status !== 200) bad.push(action + " " + r.status);
        for (const [name, s] of Object.entries(secrets)) if (t.includes(s)) bad.push(action + " " + name);
      }
      ok(`${k}: no invoice, download or Net 30 link and no gift card number in any read (${bad.join(", ") || "all clear"})`, bad.length === 0);
    }
    ok("a gift card's full number needs Edit on gift cards", (await call({ action: "revealGiftCardCode", id: card.id }, who.looker)).status === 403);
  }

  console.log("\n=== 2. Edit items ===");
  const o1 = async () => (await lib.getOrderById(d1, "ORD-1"));
  const line = async (name) => (await o1()).items.find(i => i.name === name);
  const upd = async (qty, more) => ({ itemId: (await line("Cap")).sheetRow, productId: "cap", size: "OSFA", qty, personalized: false, ...more });
  for (const [k, qty, pays] of [["seller", 3, false], ["clerk", 4, true], ["staff", 5, true], ["manager", 6, true], ["admin", 7, true]]) {
    const r = await call({ action: "editOrder", orderId: "ORD-1", updates: [await upd(qty)] }, who[k]), after = await o1();
    ok(`${k}: the line is changed and priced by the shop`, r.status === 200 && (await line("Cap")).qty === qty && after.total === qty * 20 + 17);
    ok(`${k}: the answer has ${pays ? "the new total and what it changed by" : "no amounts"}`, pays ? r.body.total === after.total && r.body.subtotal != null && r.body.priceDiff === 20 : !["subtotal", "total", "priceDiff"].some(f => f in r.body) && r.body.orderId === "ORD-1");
  }
  {
    const real = A.env.DB, before = JSON.stringify((await o1()).items), logs = d1.q("SELECT count(*) n FROM audit_log WHERE action = 'order.edited'")[0].n;
    const broken = new Proxy(real, { get: (t, k) => k === "prepare" ? (sql) => { if (/^SELECT \* FROM products WHERE orgId=\? AND productId=\?/.test(sql)) throw new Error("D1_ERROR: network"); return t.prepare(sql); } : typeof t[k] === "function" ? t[k].bind(t) : t[k] });
    const log = console.error; console.error = () => {};
    const u = await call({ action: "editOrder", orderId: "ORD-1", updates: [await upd(9, { unitPrice: 1, personalizationFee: 0 })] }, who.admin, { ...A.env, DB: broken });
    const a = await call({ action: "editOrder", orderId: "ORD-1", additions: [{ productId: "cap", size: "OSFA", qty: 1, unitPrice: 1 }] }, who.admin, { ...A.env, DB: broken });
    console.error = log;
    const said = (r) => r.status === 503 && r.body.message === "The items couldn't be priced right now, so nothing was changed. Try again in a minute.";
    ok("the catalog can't be read: a changed line is refused, not taken at the request's price", said(u));
    ok("…and an added one, not added at $0", said(a));
    ok("…nothing on the order changed and nothing was logged as edited", JSON.stringify((await o1()).items) === before && d1.q("SELECT count(*) n FROM audit_log WHERE action = 'order.edited'")[0].n === logs);
  }
  {
    d1._raw.run("UPDATE products SET visible = 0 WHERE productId = 'visor'");
    const v = await line("Visor");
    let r = await call({ action: "editOrder", orderId: "ORD-1", updates: [{ itemId: v.sheetRow, productId: "visor", size: "OSFA", qty: 2, unitPrice: 1 }] }, who.admin);
    ok("a line whose product is no longer sold: refused with the reason", r.status === 400 && /isn't available/.test(r.body.message) && (await line("Visor")).qty === 1);
    r = await call({ action: "editOrder", orderId: "ORD-1", updates: [await upd(1)] }, who.admin);
    ok("…and it keeps its own price while another line is edited", r.status === 200 && (await line("Visor")).unitPrice === 17 && (await o1()).total === 37);
  }

  console.log("\n=== 3. Communications ===");
  d1._raw.run("UPDATE orders SET rushRequested = 1, rushFeeCents = 1250 WHERE orderId = 'ORD-2'");
  const note = (kind, summary, detail) => lib.addOwnerNotice(d1, { kind, orderId: "ORD-1", orgId: "club", summary, detail: detail || "" });
  await note("payment", "Stripe payment $1,020.50"); await note("payment", "Card payment needs a look — $46.00", "The balance due was only $20.00. It is recorded under Payments.");
  await note("refund", "Stripe refund $10.00"); await note("dispute", "DISPUTE FILED — $46.00", "Reason: fraudulent."); await note("gift_card", "Gift card $50.00 for Pat — order ORD-1");
  await note("design", "Design revision requested by Pat Example", "Like the $5 one");
  await lib.recordSystemIssue(d1, "payment_needs_review", "order ORD-1: $46.00 — it was paid twice");
  for (const [k, pays] of [["admin", true], ["manager", true], ["staff", true], ["clerk", true], ["seller", false], ["looker", false]]) {
    const r = await call({ action: "getPendingCommunications" }, who[k]), o = (r.body.orders || []).find(x => x.orderId === "ORD-2") || {}, news = (r.body.notices || []).filter(x => x.kind !== "quote"), said = news.map(x => x.summary);
    ok(`${k}: the order, its lines, whether it's paid and that it's a rush`, r.status === 200 && r.body.orders.length === 2 && o.customerName === "Pat Example" && o.items.length === 2 && o.paid === false && o.rushRequested === true);
    if (pays) ok(`${k}: …with its total and rush fee, and the amounts in the notices`, o.total === 57 && o.rushFee === 12.5 && said[0] === "Stripe payment $1,020.50" && /\$46\.00/.test(r.body.issues[0].samples[0]));
    else {
      ok(`${k}: …no total and no rush fee`, !("total" in o) && !("rushFee" in o));
      ok(`${k}: …the notices and problems read on without their amounts`, same(said, ["Stripe payment", "Card payment needs a look", "Stripe refund", "DISPUTE FILED", "Gift card for Pat — order ORD-1", "Design revision requested by Pat Example"]) &&
        news[1].detail === "The balance due was less. It is recorded under Payments." && same(r.body.issues[0].samples, ["order ORD-1 — it was paid twice"]));
      ok(`${k}: …and what a customer wrote is left as it is`, news[5].detail === "Like the $5 one");
    }
  }

  // What the shop spends (recurring expenses recorded, blank prices to check) only with Expenses Read.
  who.books = await A.addUser(admin, await role("Books", { "settings.comms": "read", "finance.expenses": "read" }), "Bo Books", "bo@example.com");
  // (An amount no time of day can look like: the answer searched for it holds time stamps.)
  const dayAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
  d1._raw.exec(`INSERT INTO recurring_expenses (id, description, categoryId, amountCents, frequency, startDate, createdAt, updatedAt) VALUES (1, 'Example software', 1, 9321, 'monthly', '2026-01-01', 't', 't');
    INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (1, 'Plain cap', 'Sample Supply', 't', 't');`);
  for (const n of [1, 2]) d1._raw.exec(`INSERT INTO expenses (expenseDate, description, categoryId, amountCents, recurringId, createdAt, updatedAt) VALUES ('${dayAgo(n).slice(0, 10)}', 'Example software', 1, 9321, 1, '${dayAgo(n)}', '${dayAgo(n)}')`);
  for (const [k, sees] of [["admin", true], ["books", true], ["seller", false], ["looker", false], ["clerk", false]]) {
    const r = await call({ action: "getPendingCommunications" }, who[k]);
    ok(`${k}: recurring expenses and the blank price reminder ${sees ? "are there" : "aren't"}`, r.status === 200 && (sees
      ? r.body.recurringRecorded.length > 0 && r.body.recurringRecorded[0].amount === 93.21 && !!r.body.priceReminder
      : same(r.body.recurringRecorded, []) && r.body.priceReminder === null && !/Example software|93\.21/.test(JSON.stringify(r.body))));
  }
})();
