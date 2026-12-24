process.env.TZ = "UTC";
const fs = require("fs"), path = require("path");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { realModules } = require("./testlib/real-modules.js");
const roles = require("./testlib/roles.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");

// The "Payment received" email (functions/_lib/email.js buildPaymentReceivedEmail): it says which payment came in, how it
// was paid, and what is still owed, after split payments, deposits, gift cards and refunds. And it goes out for a payment
// recorded in the Payments window when "Email the customer a receipt" is ticked (functions/api/orders.js emailReceipt_).
// The real orders.js, db.js and email.js on sql.js, then the real admin page on top. Invented people only.
const read = (f) => fs.readFileSync(path.join(__dirname, f), "utf8");
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 500) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };

(async () => {
  let role = "admin", mailDown = false;
  const M = await realModules({ replace: { "functions/_lib/adminAuth.js": roles.signedInAs(() => role) } });
  const O = await M.load("functions/api/orders.js"), L = await M.load("functions/_lib/db.js"), E = await M.load("functions/_lib/email.js");
  const d1 = await createD1(); d1._raw.exec(read("schema.sql"));
  d1.q("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t')");
  const env = { DB: d1, ...MAIL_ENV, EMAIL_FROM: "shop@shop.example", ROOT_DOMAIN: "shop.example" };
  const mail = [], realError = console.error;
  globalThis.fetch = async (url, init) => { if (mailDown) throw new Error("the email service is down"); if (captureMail(url, init, mail)) return MAIL_OK; throw new Error("unexpected call to " + url); };
  const call = async (body) => {
    const waits = [], res = await O.onRequestPost({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})), request: new Request("https://admin.shop.example/api/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org: "club", ...body }) }) });
    await Promise.all(waits);
    return { status: res.status, body: await res.json() };
  };
  let n = 0;
  const place = async (price, o = {}) => {
    const orderId = "CLUB-RC" + (++n);
    await L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Lee", contact: "pat@example.com", paymentMethod: "Check", subtotal: price, shippingCost: 0, total: price, shippingMethod: "Pickup", placedAt: "2026-11-01T12:00:00Z", ...o.order },
      (o.lines || [price]).map(p => ({ productId: "tee", name: "Tee", type: "standard", size: "M", qty: 1, unitPrice: p, personalized: false, persName: "", personalizationFee: 0, lineTotal: p, taxable: false })), {});
    if (o.test) d1.q("UPDATE orders SET isTest = 1 WHERE orderId = ?", orderId);
    mail.length = 0;
    return orderId;
  };
  let k = 0; const key = () => "rcpt-key-" + String(++k).padStart(6, "0");
  const pay = (orderId, amount, o = {}) => call({ action: "addPayment", orderId, amount, method: "cash", requestId: key(), emailReceipt: true, ...o });
  const last = () => mail[mail.length - 1] || { subject: "", body: "", htmlBody: "" };
  const stamp = (id) => d1.q("SELECT confirmedEmailAt AS x FROM orders WHERE orderId = ?", id)[0].x;

  console.log("=== What the email says ===");
  let id = await place(50), r = await pay(id, 20, { method: "venmo" });
  ok("a deposit: that amount, how it was paid (not the way picked at checkout), and what's still owed", mail.length === 1 && last().subject === `Payment received — ${id} · $30.00 still due` && /We received your payment of \$20\.00 by Venmo on [A-Z][a-z]+ \d+, \d{4}\. \$30\.00 is still due\./.test(last().body) && !/check on/i.test(last().body.split("\n")[3]));
  ok("…it goes to the customer, the answer says so, and the order keeps when", last().to === "pat@example.com" || [].concat(last().to)[0] === "pat@example.com" ? r.body.receipt.sent === true && r.body.receipt.to === "pat@example.com" && !!stamp(id) : false);
  await call({ action: "markPaidManual", orderId: id, requestId: key() });
  ok("Mark as paid for the rest: $30.00, not the $50.00 paid in all, which it says as well", mail.length === 2 && /payment of \$30\.00 by check on .*\. You have paid \$50\.00 in all\. Your order is paid in full\./.test(last().body) && /· paid in full$/.test(last().subject) && /\$30\.00 by check/.test(last().htmlBody));
  await call({ action: "recordRefund", orderId: id, amount: 10, method: "cash", requestId: key() });
  ok("a refund emails no receipt", mail.length === 2);
  await call({ action: "resendEmail", orderId: id });
  ok("Resend after a refund: the latest payment, and what was returned", mail.length === 3 && /payment of \$30\.00 by check/.test(last().body) && /\$10\.00 has been returned to you\./.test(last().body) && /Returned to you: \$10\.00/.test(last().body));
  const o1 = await L.getOrderById(d1, id), latest = o1.payments.filter(p => p.kind === "payment").pop();
  await call({ action: "voidPayment", paymentId: latest.id, orderId: id, reason: "Entered by mistake" });
  const o2 = await L.getOrderById(d1, id), m2 = await E.buildPaymentReceivedEmail(env, o2, null, { pdf: false, payment: latest.id });
  ok("a voided payment is never the one it's about, or counted", /payment of \$20\.00 by Venmo/.test(m2.text) && !/in all/.test(m2.text) && /still due$/.test(m2.subject));

  id = await place(40); await pay(id, 40, { emailReceipt: undefined });
  await call({ action: "recordRefund", orderId: id, amount: 40, method: "cash", requestId: key() }); await call({ action: "resendEmail", orderId: id });
  ok("all of it returned: it doesn't say “paid in full. Thank you!”", mail.length === 1 && /payment of \$40\.00 by cash.*\$40\.00 has been returned to you\. Nothing is due\./.test(last().body) && !/paid in full/.test(last().subject + last().body));
  const doc = await E.orderPdfFile(env, await L.getOrderById(d1, id), { kind: "receipt" });
  ok("…and nor does the PDF", !Buffer.from(doc.base64 || doc.content || doc.bytes || "", doc.base64 || doc.content ? "base64" : undefined).toString("latin1").includes("Paid in full"));
  id = await place(30, { order: { paymentMethod: "Net 30" } }); await pay(id, 45, { method: "other" });
  ok("paid more than was owed, by “other”: the amount, no made-up method", /payment of \$45\.00 on /.test(last().body) && /paid in full/.test(last().body));
  id = await place(25); await call({ action: "setDiscount", orderId: id, amount: 25, note: "Gift" }); mail.length = 0;
  d1.q("UPDATE orders SET paid = 0, paidAt = '' WHERE orderId = ?", id); await call({ action: "markPaidManual", orderId: id, requestId: key() });
  ok("an order that costs nothing, marked paid: no payment is claimed", mail.length === 1 && !/We received your payment/.test(last().body) && /There is nothing to pay/.test(last().body) && last().subject === `Nothing to pay — ${id}`);
  id = await place(35); d1.q("UPDATE orders SET paid = 1, paidAt = '2026-11-02T12:00:00Z' WHERE orderId = ?", id);
  const o3 = await L.getOrderById(d1, id), m3 = await E.buildPaymentReceivedEmail(env, { ...o3, balanceDue: 0 }, o3.paidAt, { pdf: false });
  ok("marked paid long ago with no payment on record: no amount is made up, and it isn't called free", /We received your payment on November 2, 2026\. Your order is paid in full/.test(m3.text) && /^Payment received/.test(m3.subject) && await E.sendPaymentConfirmedEmail(env, o3, null, { payment: 999 }) === false);
  id = await place(20); await pay(id, 5, { discountRemainder: true, discountNote: "Waived" });
  ok("the rest waived as a discount: the $5.00 paid, and nothing owed", /payment of \$5\.00 by cash/.test(last().body) && /paid in full/.test(last().subject));

  console.log("=== By gift card, and in parts at once ===");
  const card = await L.issueGiftCard(d1, { amountCents: 1500, by: "test" }), code = card.code || (card.card && card.card.code);
  id = await place(40); r = await call({ action: "redeemGiftCard", orderId: id, code, requestId: "gc-key-000001", emailReceipt: true });
  ok("a gift card in the Payments window: its receipt names the card", r.status === 200 && r.body.receipt.sent && /payment of \$15\.00 by gift card ••\w{4} on/.test(last().body) && /\$25\.00 is still due/.test(last().body));
  r = await call({ action: "redeemGiftCard", orderId: id, code, requestId: "gc-key-000001", emailReceipt: true });
  ok("…sent again (a retry): nothing more is taken or emailed", r.body.duplicate === true && mail.length === 1 && !r.body.receipt);
  id = await place(60); await Promise.all([pay(id, 10), pay(id, 25, { method: "check" })]);
  ok("two people record a payment at the same moment: an email each, each about its own", mail.length === 2 && mail.some(m => /of \$10\.00 by cash/.test(m.body)) && mail.some(m => /of \$25\.00 by check/.test(m.body)));

  console.log("=== When none goes ===");
  id = await place(50); const same = key();
  await Promise.all([1, 2, 3].map(() => pay(id, 10, { requestId: same }))); await pay(id, 10, { requestId: same });
  ok("a double click and a retry: one payment, one email", mail.length === 1 && (await L.getOrderById(d1, id)).amountReceived === 10);
  r = await pay(id, 5, { emailReceipt: undefined }); await pay(id, 5, { emailReceipt: "yes" }); await pay(id, 5, { emailReceipt: false });
  ok("not ticked, or a page from before the box: recorded, nothing sent", r.status === 200 && !r.body.receipt && mail.length === 1);
  const no = async (what, orderId, o, why) => { mail.length = 0; const was = (await L.getOrderById(d1, orderId)).amountReceived; const x = await pay(orderId, 5, o); ok(`${what}: recorded, no email, and it says why`, x.status === 200 && x.body.receipt.sent === false && why.test(x.body.receipt.why) && mail.length === 0 && (await L.getOrderById(d1, orderId)).amountReceived === was + 5 && !JSON.stringify(x.body).includes("undefined")); };
  const y = new Date(Date.now() - 86400000);
  await no("dated yesterday", id, { at: y.toISOString() }, /dated before today/);
  await no("…the date alone", id, { date: y.toISOString().slice(0, 10) }, /dated before today/);
  await no("a test order", await place(50, { test: true }), {}, /test order/);
  await no("no email address", await place(50, { order: { contact: "555-0100" } }), {}, /no email address/);
  await no("a contact with an @ that isn't an address", await place(50, { order: { contact: "@patlee" } }), {}, /no email address/);
  await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, paymentReceived: false } });
  await no("the email switched off", id, {}, /switched off/);
  ok("the box's state says so", (r = await call({ action: "getReceiptEmailState" })).body.on === false && r.body.emailReady === true);
  id = await place(50); await call({ action: "markPaidManual", orderId: id, requestId: key() });
  ok("switched off, Mark as paid is quiet too…", mail.length === 0 && (await L.getOrderById(d1, id)).paid);
  await call({ action: "resendEmail", orderId: id });
  ok("…and Resend still sends it", mail.length === 1 && /payment of \$50\.00 by check/.test(last().body));
  ok("the switch must be on or off", (await call({ action: "updateEmailSettings", emailSettings: { paymentReceived: "no" } })).body.message === "The payment received email switch must be on or off.");
  await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, paymentReceived: true } });
  id = await place(50, { test: true }); await call({ action: "markPaidManual", orderId: id, requestId: key() });
  r = await call({ action: "resendEmail", orderId: id });
  ok("a test order marked paid emails nobody, and Resend refuses it", mail.length === 0 && r.status === 409);
  // Mark as paid: the same rules as the Payments window.
  const mark = async (orderId, o = {}) => { mail.length = 0; return call({ action: "markPaidManual", orderId, requestId: key(), ...o }); };
  id = await place(50); r = await mark(id, { at: y.toISOString() });
  ok("Mark as paid dated yesterday: paid, no email, and it says why", r.status === 200 && (await L.getOrderById(d1, id)).paid && mail.length === 0 && /dated before today/.test((r.body.receipt || {}).why) && !stamp(id));
  id = await place(50); r = await mark(id, { emailReceipt: false });
  ok("…with the box unticked: no email", (await L.getOrderById(d1, id)).paid && mail.length === 0 && !r.body.receipt);
  id = await place(50); r = await mark(id, { at: new Date(Date.now() - 60000).toISOString(), emailReceipt: true });
  ok("…today: emailed, and it says to whom", mail.length === 1 && !!r.body.receipt && r.body.receipt.sent && r.body.receipt.to === "pat@example.com" && !!stamp(id));

  console.log("=== Sending again says what happened ===");
  console.error = () => {};
  const paidId = id, openId = await place(50), was = stamp(paidId); mailDown = true;
  for (const [what, orderId] of [["a paid order", paidId], ["an unpaid one", openId]]) { r = await call({ action: "resendEmail", orderId }); ok(`${what}, the email service down: not “sent”`, r.status === 502 && /couldn't be sent/.test(r.body.message) && !r.body.resent); }
  ok("…and no time of sending is noted", stamp(paidId) === was && !d1.q("SELECT receivedEmailAt AS x FROM orders WHERE orderId = ?", openId)[0].x);
  const two = await place(50, { lines: [25, 25] }), lines = (await L.getOrderById(d1, two)).items.map(i => i.sheetRow);
  r = await call({ action: "bulkCancelLineItems", sheetRows: lines, reason: "x" });
  ok("items cancelled together: the orders whose customer got no email are named", r.status === 200 && r.body.results.length === 2 && JSON.stringify(r.body.notEmailed) === JSON.stringify([two]));
  mailDown = false;
  const token = env.CF_EMAIL_API_TOKEN; delete env.CF_EMAIL_API_TOKEN; r = await call({ action: "resendEmail", orderId: paidId }); env.CF_EMAIL_API_TOKEN = token;
  ok("no email set up: it says that", r.status === 502 && /isn't set up/.test(r.body.message));
  for (const contact of ["", "555-0100", "@patlee", "pat@"]) { r = await call({ action: "resendEmail", orderId: await place(50, { order: { contact } }) }); ok(`an order with ${contact || "no address"}: refused, saying so`, r.status === 400 && /no valid email address/.test(r.body.message)); }
  mail.length = 0; r = await call({ action: "resendEmail", orderId: openId }); ok("one that goes says so", r.status === 200 && r.body.resent === "received" && mail.length === 1);
  mailDown = true;
  await no("the email service is down", await place(50), {}, /couldn't be sent/);
  mailDown = false; console.error = realError;
  const noMail = { ...env }; delete noMail.CF_EMAIL_API_TOKEN; const keep = { ...env }; delete env.CF_EMAIL_API_TOKEN;
  await no("email not set up", await place(50), {}, /isn't set up/); Object.assign(env, keep);
  id = await place(50); await call({ action: "voidOrder", orderId: id, reason: "x" }); r = await pay(id, 5);
  ok("a voided order: no email", mail.length === 0 && !(r.body.receipt && r.body.receipt.sent));
  role = "production"; r = await pay(id, 5); const s = await call({ action: "getReceiptEmailState" }); role = "admin";
  ok("a role that can't record payments can't send one, or ask", r.status === 403 && s.status === 403 && mail.length === 0);
  // The day is the shop's own: late evening there is already tomorrow in UTC.
  const zone = ["Pacific/Honolulu", "Asia/Tokyo"].find(z => new Date().toLocaleDateString("en-CA", { timeZone: z }) !== new Date().toISOString().slice(0, 10)) || "Asia/Tokyo";
  await L.setLocaleSettings(d1, { timeZone: zone, country: "US" }).catch(() => d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('locale', ?)", JSON.stringify({ timeZone: zone, country: "US" })));
  id = await place(50); r = await pay(id, 5, { at: new Date(Date.now() - 60000).toISOString() });
  ok(`a minute ago is today in the shop's zone (${zone})`, r.body.receipt.sent === true);
  d1.q("DELETE FROM global_settings WHERE key = 'locale'");

  console.log("=== The Payments window ===");
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load/.test(e.message)) console.error(e); });
  class Loader extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(/\/admin\.js(\?|$)/.test(url) ? read("public/admin.js") : "")); } }
  const sent = [], toasts = []; let state = null;
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.shop.example/", pretendToBeVisual: true, beforeParse(win) {
    win.CSS = win.CSS || { escape: (x) => String(x) }; win.scrollTo = () => {};
    win.fetch = async (url, init) => {
      const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {}; sent.push(b);
      const x = !String(url).includes("/api/orders") ? { status: 404, body: { status: "error" } } : b.action === "getReceiptEmailState" && state ? state : await call(b);
      return { ok: x.status < 400, status: x.status, json: async () => x.body, text: async () => JSON.stringify(x.body), headers: { get: () => null } };
    };
  } });
  const w = dom.window, d = w.document, q = (x) => d.querySelector(x);
  await pause(150); await w.loadAdminScript();
  w.showToast = (m, bad) => toasts.push({ m: String(m), bad: !!bad });
  w.eval('adminKey = "cookie"; setAdminTimeZone_("UTC"); adminOrgs = [{ orgId: "club", name: "Example Club" }];' + roles.asRole("admin"));
  const open = async (orderId) => {
    d.querySelectorAll(".admin-modal").forEach(m => m.remove()); sent.length = 0; toasts.length = 0; mail.length = 0;
    w._ordersCache = { club: [JSON.parse(JSON.stringify(await L.getOrderById(d1, orderId)))] };
    w.showPaymentsModal("club", orderId); await wait(() => !!q("#pmReceipt")); await pause(60);
  };
  const save = async () => { q("#pmSavePayment").click(); await wait(() => toasts.length > 0); };
  const set = (sel, v) => { const e = q(sel); e.value = v; e.dispatchEvent(new w.Event("input", { bubbles: true })); e.dispatchEvent(new w.Event("change", { bubbles: true })); };
  id = await place(50); await open(id);
  ok("the box is there, ticked, with the address it goes to", q("#pmReceipt").checked && !q("#pmReceipt").disabled && /to pat@example\.com/.test(q("#pmReceiptWhy").textContent));
  q("#pmAmount").value = "50"; await save();
  ok("Save sends it, and says so", mail.length === 1 && /of \$50\.00/.test(last().body) && /Payment recorded\. The receipt went to pat@example\.com\./.test(toasts[0].m) && !!w._ordersCache.club[0].confirmedEmailAt);
  id = await place(50); await open(id); q("#pmReceipt").click(); q("#pmAmount").value = "50"; set("#pmMethod", "zelle"); await save();
  ok("unticked (and still so after changing how it was paid): recorded, no email asked for", mail.length === 0 && !("emailReceipt" in sent.find(b => b.action === "addPayment")) && toasts[0].m === "Payment recorded.");
  id = await place(50); await open(id); set("#pmDate", new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 16));
  ok("a date before today: greyed out, saying why", q("#pmReceipt").disabled && !q("#pmReceipt").checked && /dated before today/.test(q("#pmReceiptWhy").textContent));
  set("#pmDate", q("#pmDate").dataset.shown); ok("…and back again with today's", q("#pmReceipt").checked);
  for (const [what, st, why] of [["switched off", { status: 200, body: { status: "ok", emailReady: true, on: false } }, /switched off on Communications/], ["not set up", { status: 200, body: { status: "ok", emailReady: false, on: true } }, /isn't set up/], ["unknown", { status: 500, body: { status: "error", message: "x" } }, /Couldn't check/]]) {
    state = st; await open(id); ok(`email ${what}: not ticked, saying why`, q("#pmReceipt").disabled && !q("#pmReceipt").checked && why.test(q("#pmReceiptWhy").textContent));
  }
  state = null;
  await open(await place(50, { test: true })); ok("a test order: not offered", q("#pmReceipt").disabled && /test order/.test(q("#pmReceiptWhy").textContent));
  await open(await place(50, { order: { contact: "" } })); ok("no address: not offered", q("#pmReceipt").disabled && /no email address/.test(q("#pmReceiptWhy").textContent));
  id = await place(50); await open(id); mailDown = true; console.error = () => {}; q("#pmAmount").value = "50"; await save(); mailDown = false; console.error = realError;
  ok("the email fails: the payment is recorded, and staff are told", /Payment recorded\. No receipt was emailed: it couldn't be sent/.test(toasts[0].m) && toasts[0].bad && (await L.getOrderById(d1, id)).paid);
  const g2 = await L.issueGiftCard(d1, { amountCents: 1000, by: "test" });
  id = await place(50); await open(id); set("#pmMethod", "__giftcard__"); q("#pmGiftCode").value = g2.code || g2.card.code; await save();
  ok("a gift card taken there is receipted too", mail.length === 1 && /by gift card/.test(last().body) && /The receipt went to/.test(toasts[0].m));
  ok("Communications has the switch, Get started and the preset list too", /commsPaid/.test(w.commsSettingsHtml_({ rollUp: true, live: {}, inRollUp: {} }, { attachPdf: true, paymentReceived: false })) && /"paymentReceived"/.test(read("public/admin-getstarted.js")));

  console.log("=== The Mark as paid window ===");
  const openMark = async (orderId) => {
    d.querySelectorAll(".admin-modal").forEach(m => m.remove()); sent.length = 0; toasts.length = 0; mail.length = 0;
    w._ordersCache = { club: [JSON.parse(JSON.stringify(await L.getOrderById(d1, orderId)))] };
    const done = w.markOrderPaid("club", orderId); await wait(() => !!q("#cmOk")); await pause(60); return done;
  };
  const press = async () => { q("#cmOk").click(); await wait(() => !q("#cmOk")); await pause(60); };
  const asked = () => sent.find(b => b.action === "markPaidManual");
  id = await place(50); openMark(id); await wait(() => sent.some(b => b.action === "getReceiptEmailState")); await pause(60);
  ok("the box is ticked, with the address", !!q("#mpReceipt") && q("#mpReceipt").checked && /to pat@example\.com/.test(q("#mpReceiptWhy").textContent));
  if (q("#mpReceipt")) set("#cmWhen", new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 16));
  ok("a date before today: greyed out, saying why", !!q("#mpReceipt") && q("#mpReceipt").disabled && !q("#mpReceipt").checked && /dated before today/.test(q("#mpReceiptWhy").textContent));
  await press(); ok("…paid, and nothing emailed", mail.length === 0 && asked().emailReceipt === false && (await L.getOrderById(d1, id)).paid);
  id = await place(50); openMark(id); await wait(() => !!q("#cmOk")); await pause(80); await press();
  ok("today: the receipt goes, and the page says so", mail.length === 1 && toasts.some(t => /Marked as paid\. The receipt went to pat@example\.com/.test(t.m)));
  id = await place(50); openMark(id); await wait(() => !!q("#cmOk")); await pause(80); if (q("#mpReceipt")) q("#mpReceipt").click(); await press();
  ok("unticked: none goes", mail.length === 0 && (await L.getOrderById(d1, id)).paid);
  id = await place(50); openMark(id); await wait(() => !!q("#cmOk")); await pause(80); mailDown = true; console.error = () => {}; await press(); mailDown = false; console.error = realError;
  ok("the email fails: paid, and staff are told", toasts.some(t => t.bad && /No receipt was emailed: it couldn't be sent/.test(t.m)) && (await L.getOrderById(d1, id)).paid);
  w.eval("window.__noEmail = adminDesktopNoEmail_; adminDesktopNoEmail_ = () => true");
  id = await place(50); openMark(id); await wait(() => !!q("#cmOk")); await pause(80); const boxShown = !!q("#mpReceipt"); await press(); w.eval("adminDesktopNoEmail_ = window.__noEmail");
  ok("the desktop with no email set up has no box: paid, nothing emailed and no warning about it", !boxShown && asked().emailReceipt === false && mail.length === 0 && !toasts.some(t => /No receipt/.test(t.m)) && (await L.getOrderById(d1, id)).paid);
  w.askConfirm_ = async () => true; toasts.length = 0; mailDown = true; console.error = () => {}; w.eval('window.__again = resendEmail("club", ' + JSON.stringify(id) + ")"); await w.__again; mailDown = false; console.error = realError;
  ok("Resend, when it fails: the page says it couldn't", toasts.length === 1 && toasts[0].bad && /Couldn't resend email: .*couldn't be sent/.test(toasts[0].m));
  dom.window.close();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.log(e); process.exit(1); });
