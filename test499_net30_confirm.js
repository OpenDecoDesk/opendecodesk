// Net 30 at the storefront is held until it is confirmed (migrations/0128). Typing an approved customer's email used to be
// enough to put an order on Net 30 — goods made and shipped on that customer's account with nobody checking the buyer
// controls the address — and checkNet30 told anyone which emails were approved. Now:
//   1. checkNet30 answers the same for every email (only whether the shop takes Net 30).
//   2. A storefront order on Net 30 is saved HELD: not on Net 30 (net30 0), not cleared for work, not on the Unpaid POs
//      report, no Accept PO — whatever email was typed, and the answer is the same for an approved email and any other.
//   3. An approved customer's email: a one-time confirm link goes to the address on their record (Cloudflare Email
//      Service here). The link confirms only from the Confirm button's POST (confirmNet30Order), once; a wrong secret, a
//      used link, another shop's address, an expired link (7 days), a voided order or a customer no longer allowed are
//      refused, and the order stays held. Without email set up, no link (staff confirm).
//   4. Staff confirm or refuse it (confirmNet30Hold / refuseNet30Hold, orders.terms like Accept PO), audited; Net 30… on a
//      held order confirms it too. Refused, it is an ordinary unpaid order.
//   5. The order-received email for a held order asks for no payment and says it waits for confirmation; the confirm
//      email escapes what it shows.
// Real SQL (sql.js) under the real db.js, email.js and orders.js. Invented shops, people and PO numbers only.
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const roles = require("./testlib/roles");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");
const { ADMIN_ORIGIN, shopOrigin } = require("./testlib/hosts.js");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

globalThis.__rl499 = [];
const libs = strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/quoteToken.js")) + "\n" + strip(read("functions/_lib/boxSize.js")) + "\n";
const rlStub = "const rateLimited = async (env, bucket, req, limit) => { globalThis.__rl499.push(bucket + '/' + limit); return { blocked: false, retryAfter: 30 }; };\n" +
  "const rateLimitResponse = (s) => jsonResponse({ status: 'error', message: 'Too many tries.' }, 429);\n";
const A = new Function(libs +
  "const requireAdmin = async () => null; const adminActor = () => 'pat.staff@example.com';\n" + roles.adminAs() + "\n" + rlStub +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {};\n" +
  "const getCatalogData = async () => ({ subdomainMap: { acme: 'acme', beta: 'beta' }, orgs: {}, features: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/digital.js")) + "\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, getOrderById, setTerms, net30Cleared, workCleared, publishShop, getUnpaidPoReport, buildOrderReceivedEmail, buildNet30ConfirmEmail };")();

const mail = [];
global.fetch = async (url, init) => {
  if (captureMail(url, init, mail)) return MAIL_OK;
  throw new Error("unexpected fetch " + url);
};
const BASE_ENV = { SIGNING_SECRET: "s".repeat(40), STRIPE_SECRET_KEY: "sk_test_example", DESIGNS: {} };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready, shippingEnabled) VALUES
    ('acme','acme','Example Club','t','t',1,1), ('beta','beta','Sample League','t','t',1,1);`);
  const q = (sql, ...p) => d1.q(sql, ...p);
  const q1 = (sql, ...p) => d1.q(sql, ...p)[0] || null;
  let env = { DB: d1, ...BASE_ENV, ...MAIL_ENV };
  const call = async (url, body) => {
    const waits = [];
    const ctx = { env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url, json: async () => body, headers: { get: (h) => (h === "CF-Connecting-IP" ? "203.0.113.9" : null) } } };
    const res = await A.ordersApi(ctx);
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const admin = (body) => call(ADMIN_ORIGIN + "/api/orders", { key: "x", org: "acme", ...body });
  const post = (body, origin = shopOrigin("acme")) => call(origin + "/api/orders", body);
  let n = 0;
  const shop = async (contact, paymentMethod = "Net 30", extra = {}) => {
    const orderId = "N30-" + (++n);
    return { orderId, ...(await post({ orderId, orgId: "acme", customerName: "Pat <b>Example</b>", contact, paymentMethod, items: [{ productId: "mug", qty: 2 }], ...extra })) };
  };
  const confirmLink = (body, origin) => post({ action: "confirmNet30Order", ...body }, origin);
  const row = (id) => q1("SELECT net30, paid, net30HeldAt, net30ConfirmHash, net30ConfirmSentAt, termsDays, poNumber, poTypedAt, poAcceptedAt, paymentMethod FROM orders WHERE orderId = ?", id);
  const linkIn = (m) => { const x = /net30confirm=([^\s"<&]+)/.exec(m ? m.body : ""); return x ? decodeURIComponent(x[1]) : null; };
  const mailsTo = (to, since) => mail.slice(since).filter(m => String(m.to) === to);

  await A.setTerms(d1, { defaultDays: 30, startsAt: "invoice" });
  q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('business', ?)", JSON.stringify({ name: "Example Embroidery" }));
  q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", JSON.stringify({ card: true, check: true, net30: true }));
  let r = await admin({ action: "createProduct", productId: "mug", type: "other", name: "Club Mug", pricingMode: "flat", flatPrice: 10, visible: true, weightOz: 10, noDesignNeeded: true });
  if (r.status !== 200) throw new Error("createProduct " + JSON.stringify(r));
  await A.publishShop(d1, "acme");
  await A.publishShop(d1, "beta");
  q("INSERT INTO customers (name, company, email, createdAt, updatedAt, allowNet30, termsDays) VALUES ('Pat Example', 'Example School District', 'buyer@school.example', 't', 't', 1, 45)");
  q("INSERT INTO customers (name, email, createdAt, updatedAt, allowNet30) VALUES ('Lee Example', 'lee@example.com', 't', 't', 0)");

  // =================================================================================================================
  console.log("=== checkNet30 says nothing about the email ===");
  // =================================================================================================================
  const ask = (email) => post({ action: "checkNet30", orgId: "acme", email });
  const answers = await Promise.all(["buyer@school.example", "nobody@example.com", "lee@example.com", "not an email", ""].map(ask));
  ok("an approved customer's email, an unknown one, one not allowed, a bad one and none: the very same 200 { status ok, ok true }",
    answers.every(x => x.status === 200 && same(x.body, { status: "ok", ok: true })));

  // =================================================================================================================
  console.log("\n=== A forged Net 30 order: an approved customer's email typed by someone else ===");
  // =================================================================================================================
  let since = mail.length;
  const F = await shop("buyer@school.example", "Net 30", { poNumber: "PO-1234" });
  ok("the order is taken (200): net30 and net30Held in the answer, no days", F.status === 200 && F.body.net30 === true && F.body.net30Held === true && !("termsDays" in F.body));
  let o = row(F.orderId);
  ok("…saved HELD and NOT on Net 30: net30 0, net30HeldAt set, unpaid, no days", o.net30 === 0 && !!o.net30HeldAt && o.paid === 0 && o.termsDays === null);
  let full = await A.getOrderById(d1, F.orderId);
  ok("…not cleared for work (net30Cleared and workCleared false), so no step goes ahead", A.net30Cleared(full) === false && A.workCleared(full) === false);
  const report = await A.getUnpaidPoReport(d1, { asOf: "2099-01-01" });
  ok("…not on the Unpaid POs report (it isn't an order on terms)", !report.rows.some(x => x.orderId === F.orderId));
  r = await admin({ action: "acceptOrderPo", orderId: F.orderId });
  ok("…its PO can't be accepted while held: 409 \"This order isn't on Net 30.\"", r.status === 409 && r.body.message === "This order isn't on Net 30." && row(F.orderId).poAcceptedAt === null);
  const received = mailsTo("buyer@school.example", since).find(m => /^Order received/.test(m.subject));
  ok("the order-received email asks for no payment: no \"how to pay\", and says Net 30 waits for confirmation",
    !!received && /confirm them before we start/.test(received.body) && !/Pay with|Make a check/.test(received.body) && !/Net 30, nothing to pay now/.test(received.subject));
  const confirmMail = mailsTo("buyer@school.example", since).find(m => /^Please confirm your Net 30 order/.test(m.subject));
  ok("a confirm email goes to the address on the customer's record: \"Please confirm your Net 30 order — N30-1\"", !!confirmMail && confirmMail.subject === "Please confirm your Net 30 order — " + F.orderId);
  const token = linkIn(confirmMail);
  ok("…with a link on the shop's own address: /?net30confirm=<orderId>.<64 hex>", !!token && new RegExp("^" + F.orderId + "\\.[a-f0-9]{64}$").test(token) &&
    confirmMail.body.includes(shopOrigin("acme") + "/?net30confirm="));
  ok("…the name typed at checkout is escaped in the HTML", confirmMail.htmlBody.includes("Pat &lt;b&gt;Example&lt;/b&gt;") && !confirmMail.htmlBody.includes("<b>Example</b>"));
  o = row(F.orderId);
  ok("…only the secret's SHA-256 is stored (not the secret), and when it was sent", /^[a-f0-9]{64}$/.test(o.net30ConfirmHash) && !o.net30ConfirmHash.includes(token.split(".")[1]) && !!o.net30ConfirmSentAt);

  // An unapproved email: the same answer, held the same way, and no link sent anywhere.
  since = mail.length;
  const U = await shop("nobody@example.com");
  ok("an email that isn't an approved customer's: 200 with exactly the same answer as the approved one",
    U.status === 200 && same(Object.keys(U.body).sort(), Object.keys(F.body).sort()) && U.body.net30Held === true && U.body.net30 === true);
  ok("…held the same way, with no confirm link", row(U.orderId).net30 === 0 && !!row(U.orderId).net30HeldAt && row(U.orderId).net30ConfirmHash === "" && row(U.orderId).net30ConfirmSentAt === null);
  ok("…and no confirm email to anyone", !mail.slice(since).some(m => /confirm your Net 30/.test(m.subject)));
  const L = await shop("lee@example.com");
  ok("a customer whose record doesn't allow Net 30: held, no link", L.status === 200 && row(L.orderId).net30 === 0 && row(L.orderId).net30ConfirmSentAt === null);

  // =================================================================================================================
  console.log("\n=== The confirm link ===");
  // =================================================================================================================
  const [oid, secret] = token.split(".");
  const wrong = secret.slice(0, -1) + (secret.slice(-1) === "0" ? "1" : "0");
  r = await confirmLink({ token: oid + "." + wrong });
  ok("a wrong secret: 404 \"This confirmation link isn't valid…\", still held", r.status === 404 && /isn't valid/.test(r.body.message) && row(F.orderId).net30 === 0);
  r = await confirmLink({ token: U.orderId + "." + secret });
  ok("the right secret on another order: 404, that order still held", r.status === 404 && row(U.orderId).net30 === 0);
  for (const bad of ["", "nonsense", oid, oid + ".", 12345, null, "x".repeat(300)]) {
    const x = await confirmLink({ token: bad });
    if (x.status !== 404) { ok("an odd token (" + String(bad).slice(0, 20) + "): 404", false); break; }
  }
  ok("odd tokens (empty, no secret, a number, null, too long): 404", true);
  r = await confirmLink({ token }, shopOrigin("beta"));
  ok("the real link opened on another shop's address: 404, still held", r.status === 404 && row(F.orderId).net30 === 0);
  globalThis.__rl499 = [];
  r = await confirmLink({ token });
  o = row(F.orderId);
  ok("the real link, on its shop: 200 { status ok, orderId, confirmed true }", r.status === 200 && same(r.body, { status: "ok", orderId: F.orderId, confirmed: true }));
  ok("…rate-limited in its own bucket (net30_confirm, 10 a minute)", globalThis.__rl499.join(" ") === "net30_confirm/10");
  full = await A.getOrderById(d1, F.orderId);
  ok("…now on Net 30 with the customer's 45 days, no longer held, the link spent, the PO still waiting for Accept PO",
    o.net30 === 1 && o.termsDays === 45 && o.net30HeldAt === null && o.net30ConfirmHash === "" && o.poNumber === "PO-1234" && o.poAcceptedAt === null && full.poStatus === "PO to check");
  ok("…audited as order.net30_confirmed by the customer's link", q("SELECT detail FROM audit_log WHERE orderId = ? AND action = 'order.net30_confirmed'", F.orderId).some(x => JSON.parse(x.detail).by === "customer link"));
  r = await confirmLink({ token });
  ok("the same link again: 404 (it works once)", r.status === 404 && /isn't valid/.test(r.body.message));
  r = await admin({ action: "acceptOrderPo", orderId: F.orderId });
  ok("(now the PO can be accepted as usual)", r.status === 200 && A.net30Cleared(await A.getOrderById(d1, F.orderId)) === true);

  // Expired, voided, no longer allowed.
  since = mail.length;
  const E1 = await shop("buyer@school.example");
  const t1 = linkIn(mailsTo("buyer@school.example", since).find(m => /confirm your Net 30/.test(m.subject)));
  q("UPDATE orders SET net30ConfirmSentAt = ? WHERE orderId = ?", new Date(Date.now() - 8 * 864e5).toISOString(), E1.orderId);
  r = await confirmLink({ token: t1 });
  ok("a link sent 8 days ago: 410 \"This confirmation link has expired…\", still held", r.status === 410 && /expired/.test(r.body.message) && row(E1.orderId).net30 === 0 && !!row(E1.orderId).net30HeldAt);
  q("UPDATE orders SET net30ConfirmSentAt = ? WHERE orderId = ?", new Date(Date.now() - 6 * 864e5).toISOString(), E1.orderId);
  q("UPDATE customers SET allowNet30 = 0 WHERE email = 'buyer@school.example'");
  r = await confirmLink({ token: t1 });
  ok("6 days old, but the customer is no longer allowed Net 30: 409, still held", r.status === 409 && row(E1.orderId).net30 === 0);
  q("UPDATE customers SET allowNet30 = 1 WHERE email = 'buyer@school.example'");
  q("UPDATE orders SET voidedAt = 't' WHERE orderId = ?", E1.orderId);
  r = await confirmLink({ token: t1 });
  ok("a voided order: 410, nothing changed", r.status === 410 && row(E1.orderId).net30 === 0);
  q("UPDATE orders SET voidedAt = NULL WHERE orderId = ?", E1.orderId);
  r = await confirmLink({ token: t1 });
  ok("…back to normal within 7 days: confirmed", r.status === 200 && row(E1.orderId).net30 === 1);

  // No email set up: no link; staff confirm.
  env = { DB: d1, ...BASE_ENV };
  since = mail.length;
  const N1 = await shop("buyer@school.example");
  env = { DB: d1, ...BASE_ENV, ...MAIL_ENV };
  ok("email not set up: the order is held the same way, no link is made or sent", N1.status === 200 && row(N1.orderId).net30 === 0 && row(N1.orderId).net30ConfirmSentAt === null &&
    row(N1.orderId).net30ConfirmHash === "" && mail.length === since);

  // =================================================================================================================
  console.log("\n=== Staff confirm or refuse ===");
  // =================================================================================================================
  ok("confirmNet30Hold and refuseNet30Hold need the permission Accept PO and Net 30… need (orders.terms, edit)",
    same(roles.ACTION_PERM.confirmNet30Hold, roles.ACTION_PERM.acceptOrderPo) && same(roles.ACTION_PERM.refuseNet30Hold, roles.ACTION_PERM.setOrderTerms) &&
    same(roles.ACTION_PERM.confirmNet30Hold, [["orders.terms", "edit"]]));
  ok("…Production can't; Back office, Manager and Admin can (as Accept PO)", !roles.may("production", "confirmNet30Hold") && roles.may("staff", "confirmNet30Hold") && roles.may("manager", "refuseNet30Hold"));
  r = await admin({ action: "confirmNet30Hold", orderId: N1.orderId });
  o = row(N1.orderId);
  ok("staff confirm the held order: 200, on Net 30 with the customer's 45 days, not held", r.status === 200 && r.body.net30 === true && o.net30 === 1 && o.termsDays === 45 && o.net30HeldAt === null);
  ok("…audited as order.net30_confirmed by staff", q("SELECT actor, detail FROM audit_log WHERE orderId = ? AND action = 'order.net30_confirmed'", N1.orderId).some(x => JSON.parse(x.detail).by === "staff"));
  r = await admin({ action: "confirmNet30Hold", orderId: N1.orderId });
  ok("…again: 409 \"This order isn't waiting for its Net 30 to be confirmed.\"", r.status === 409 && r.body.message === "This order isn't waiting for its Net 30 to be confirmed.");
  r = await admin({ action: "confirmNet30Hold", orderId: "C1" });
  ok("an order that was never held: 404 / 409, nothing changed", r.status === 404 || r.status === 409);
  r = await admin({ action: "refuseNet30Hold", orderId: U.orderId });
  o = row(U.orderId);
  ok("staff refuse the unknown email's order: 200, an ordinary unpaid order — not Net 30, not held, no PO, payment method cleared",
    r.status === 200 && o.net30 === 0 && o.net30HeldAt === null && o.poNumber === "" && o.paymentMethod === "" && o.paid === 0);
  ok("…not cleared for work", A.workCleared(await A.getOrderById(d1, U.orderId)) === false);
  ok("…audited as order.net30_refused", q("SELECT count(*) AS n FROM audit_log WHERE orderId = ? AND action = 'order.net30_refused'", U.orderId)[0].n === 1);
  q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", JSON.stringify({ card: true, check: true, net30: false }));
  r = await admin({ action: "confirmNet30Hold", orderId: L.orderId });
  ok("Net 30 switched off since: staff can't confirm (409), still held", r.status === 409 && row(L.orderId).net30 === 0 && !!row(L.orderId).net30HeldAt);
  q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", JSON.stringify({ card: true, check: true, net30: true }));
  since = mail.length;
  const H2 = await shop("buyer@school.example");
  r = await admin({ action: "setOrderTerms", orderId: H2.orderId, net30: true });
  o = row(H2.orderId);
  ok("Net 30… ticked on a held order confirms it: on Net 30, no longer held, its emailed link spent", r.status === 200 && o.net30 === 1 && o.net30HeldAt === null && o.net30ConfirmHash === "");
  const t2 = linkIn(mailsTo("buyer@school.example", since).find(m => /confirm your Net 30/.test(m.subject)));
  r = await confirmLink({ token: t2 });
  ok("…so that link no longer works (404)", r.status === 404);

  // =================================================================================================================
  console.log("\n=== The emails ===");
  // =================================================================================================================
  const built = await A.buildNet30ConfirmEmail({ DB: d1 }, { to: "a@example.com", customerName: "<script>x</script>", orderId: "N30-X", orgName: "A & B", confirmUrl: "https://acme.example.com/?net30confirm=N30-X.abc\"><x", days: 7, total: 20 });
  ok("the confirm email escapes the name, the shop and the link in its HTML", !built.html.includes("<script>") && built.html.includes("&lt;script&gt;") && built.html.includes("A &amp; B") && !built.html.includes("\"><x"));
  ok("…and says the link works once, for 7 days, and what to do if it wasn't you", /works once and stops working after 7 days/.test(built.text) && /didn't place this order/.test(built.text));

  console.log("\nthe test ran to the end:", true);
})().catch((e) => { console.error(e); ok("the test ran to the end", false); process.exitCode = 1; });
