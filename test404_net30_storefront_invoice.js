// Net 30 with a PO on the customer's side (phase 7, migrations/0121; held until confirmed, migrations/0128):
//   1. functions/api/orders.js "checkNet30": { ok: true } at a shop that takes Net 30 (Global settings and the shop's own
//      Payment methods, the Storefront on, published), { ok: false } otherwise — and never anything about the email: an
//      approved customer's, an unknown one and odd input all get the same answer, and the customer records aren't read.
//      Its rate-limit bucket (net30_check, 10 a minute); the hosts it answers on.
//   2. The storefront order with paymentMethod "Net 30": refused only when the shop doesn't take it (or the database is
//      before 0128); otherwise saved HELD (net30HeldAt), not on Net 30, with the PO as typed — the same answer for every
//      email — and on Net 30 with the customer's days once staff confirm it (test499 covers the hold and the link).
//   3. functions/api/invoice.js: the terms on the invoice (the PO, the due date worked out when read in the business's
//      time zone, or what the days count from), the PO box only for a Net 30 order with no PO, and "setInvoicePo": its
//      rate limit (invoice_po, 10), only that invoice's order, refused once a PO is accepted or the order is paid,
//      typed and never accepted, audited.
//   4. public/storefront.js in jsdom: Net 30 offered wherever the shop takes it ("Net 30 (approved accounts — we'll
//      confirm by email)"), nothing asked per email; its PO box and hint; the order sent; the thank-you text; and the
//      invoice page's Terms block, PO box and its thanks, against the real invoice.js.
// Real SQL (sql.js) under the real db.js, email.js, orders.js and invoice.js. "Today" never matters: every date the
// checks read is set on the order, and the business time zone is America/Denver (so a UTC day would show wrong).
// Invented shops, people and PO numbers only.
const fs = require("fs");
const { JSDOM, VirtualConsole } = require("jsdom");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const roles = require("./testlib/roles");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");
const { ADMIN_ORIGIN, ROOT, shopOrigin } = require("./testlib/hosts.js");
const { storefrontPage } = require("./testlib/storefront-page");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Wrapped db.js functions: globalThis.__o404[name] = (real, ...args) => … stands in for one while it is set.
const wrap = (src, names) => {
  let out = src;
  for (const n of names) {
    const from = "export async function " + n + "(";
    if (!out.includes(from)) throw new Error("no " + n);
    out = out.replace(from, "async function " + n + "_real404_(");
  }
  return strip(out) + "\n" + names.map(n => `async function ${n}(...a) { const o = globalThis.__o404[${JSON.stringify(n)}]; return o ? o(${n}_real404_, ...a) : ${n}_real404_(...a); }`).join("\n") + "\n";
};
globalThis.__o404 = {};
globalThis.__f404 = {};
globalThis.__rl404 = [];
globalThis.__rlBlock404 = "";
const dbSrc = wrap(read("functions/_lib/db.js"), ["getTerms", "getPublishedOrg", "getOrderById", "setOrderTerms", "insertAuditLog"]);
const libs = strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/quoteToken.js")) + "\n" + strip(read("functions/_lib/boxSize.js")) + "\n";
const rlStub = "const rateLimited = async (env, bucket, req, limit) => { globalThis.__rl404.push(bucket + '/' + limit); return { blocked: globalThis.__rlBlock404 === bucket, retryAfter: 30 }; };\n" +
  "const rateLimitResponse = (s) => jsonResponse({ status: 'error', message: 'Too many tries — wait ' + s + ' seconds.' }, 429);\n";
const A = new Function(libs +
  "const requireAdmin = async () => null; const adminActor = () => 'pat.staff@example.com';\n" + roles.adminAs() + "\n" + rlStub +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {};\n" +
  "const getCatalogData = async () => ({ subdomainMap: { acme: 'acme', beta: 'beta', draft: 'draft' }, orgs: {}, features: globalThis.__f404 });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/digital.js")) + "\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "const invoiceApi = (function(){\n" + strip(read("functions/api/invoice.js")) + "\nreturn { onRequestGet, onRequestPost }; })();\n" +
  "return { ordersApi, invoiceApi, getOrderById, getOrderInvoiceByOrder, setLocaleSettings, resolveTimeZone, setTerms, net30Cleared, workCleared, publishShop };")();

const mail = [];
global.fetch = async (url, init) => {
  if (captureMail(url, init, mail)) return MAIL_OK;
  throw new Error("unexpected fetch " + url);
};
const ENV = { SIGNING_SECRET: "s".repeat(40), STRIPE_SECRET_KEY: "sk_test_example", DESIGNS: {}, ...MAIL_ENV };
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const quietly = async (fn) => { const err = console.error, logged = []; console.error = (...a) => logged.push(a.map(String).join(" ")); try { return { v: await fn(), logged }; } finally { console.error = err; } };
const using = async (over, fn) => { Object.assign(globalThis.__o404, over); try { return await fn(); } finally { for (const k of Object.keys(over)) delete globalThis.__o404[k]; } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const newDb = async (before) => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) if (!before || f < before) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready, shippingEnabled) VALUES
    ('acme','acme','Example Club','t','t',1,1), ('beta','beta','Sample League','t','t',1,1), ('draft','draft','Example Boosters','t','t',0,1);`);
  return d1;
};

const harness = (d1) => {
  const E = { DB: d1, ...ENV };
  const call = async (fn, url, body, { waitUntil = true } = {}) => {
    const waits = [];
    const ctx = { env: E, request: { url, json: async () => body, headers: { get: (h) => (h === "CF-Connecting-IP" ? "203.0.113.7" : null) } } };
    if (waitUntil) ctx.waitUntil = (p) => waits.push(Promise.resolve(p).catch(() => {}));
    const res = await fn(ctx);
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const admin = (body) => call(A.ordersApi, ADMIN_ORIGIN + "/api/orders", { key: "x", org: "acme", ...body });
  const post = (body, origin = shopOrigin("acme")) => call(A.ordersApi, origin + "/api/orders", body);
  const net30 = (email, extra = {}, origin) => post({ action: "checkNet30", orgId: "acme", email, ...extra }, origin);
  let n = 0;
  const shop = async (contact, paymentMethod, extra = {}, origin) => {
    const orderId = extra.orderId || "WEB-" + (++n);
    return { orderId, ...(await post({ orderId, orgId: "acme", customerName: "Pat Example", contact, paymentMethod, items: [{ productId: "mug", qty: 2 }], ...extra }, origin)) };
  };
  const inv = (body, opts) => call(A.invoiceApi.onRequestPost, shopOrigin("acme") + "/api/invoice", body, opts);
  const invGet = async (token) => { const res = await A.invoiceApi.onRequestGet({ env: E, request: { url: shopOrigin("acme") + "/api/invoice?token=" + token, headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  return { E, admin, post, net30, shop, inv, invGet };
};

(async () => {
  const d1 = await newDb();
  const H = harness(d1);
  const { admin, net30, shop, inv, invGet } = H;
  const q = (sql, ...p) => d1.q(sql, ...p);
  const q1 = (sql, ...p) => d1.q(sql, ...p)[0] || null;
  let r;

  await A.setLocaleSettings(d1, { timeZone: "America/Denver" });
  await A.resolveTimeZone({ DB: d1 });
  await A.setTerms(d1, { defaultDays: 30, startsAt: "invoice" });
  q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('business', ?)", JSON.stringify({ name: "Example Embroidery" }));
  const setGlobalPayments = (v) => q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", JSON.stringify(v));
  // A shop's own Payment methods count once published (the checkout reads the published shop).
  const setShopPayments = async (orgId, v) => { q("UPDATE orgs SET enabledPayments = ? WHERE orgId = ?", JSON.stringify(v || { card: true, venmo: true, zelle: true, check: true }), orgId); await A.publishShop(d1, orgId); };
  const ALL_ON = { card: true, venmo: true, zelle: true, check: true, net30: true };
  setGlobalPayments(ALL_ON);
  r = await admin({ action: "createProduct", productId: "mug", type: "other", name: "Club Mug", pricingMode: "flat", flatPrice: 10, visible: true, weightOz: 10, noDesignNeeded: true });
  if (r.status !== 200) throw new Error("createProduct " + JSON.stringify(r));
  await A.publishShop(d1, "acme");
  await A.publishShop(d1, "beta");
  const addCustomer = (email, allow, days, extra = "") => {
    q(`INSERT INTO customers (name, company, email, createdAt, updatedAt, allowNet30, termsDays${extra ? ", " + extra.split("=")[0] : ""}) VALUES (?, 'Example School District', ?, 't', 't', ?, ?${extra ? ", " + extra.split("=")[1] : ""})`,
      "Pat Example", email, allow, days);
    return q1("SELECT id FROM customers WHERE email = ? ORDER BY id DESC", email).id;
  };
  const PAT = addCustomer("pat@example.com", 1, 45);
  const SAM = addCustomer("sam@example.com", 1, null);
  addCustomer("lee@example.com", 0, 60);
  addCustomer("old@example.com", 1, 45, "archivedAt='2026-01-01T00:00:00Z'");
  addCustomer("gone@example.com", 1, 45, "mergedIntoId=" + PAT);
  const NO = { status: "ok", ok: false };

  // =================================================================================================================
  console.log("=== checkNet30: what the checkout is told — about the shop, never about an email (migrations/0128) ===");
  // =================================================================================================================
  const YES = { status: "ok", ok: true };
  globalThis.__rl404 = [];
  r = await net30("pat@example.com");
  ok("a shop that takes Net 30: 200 exactly { status ok, ok true } — no days, nothing about the customer", r.status === 200 && same(r.body, YES));
  ok("the check is counted in its own rate-limit bucket, net30_check, at 10 a minute", globalThis.__rl404.join(" ") === "net30_check/10");
  const answers = {};
  for (const e of ["pat@example.com", "  PAT@Example.COM ", "sam@example.com", "nobody@example.com", "lee@example.com", "old@example.com", "gone@example.com",
    "pat at example.com", "p".repeat(250) + "@example.com", 12345, undefined]) answers[String(e)] = await net30(e);
  ok("an approved customer, an unknown email, one not allowed, archived, merged, not an email, too long, a number or none: the very same answer",
    Object.values(answers).every(x => x.status === 200 && same(x.body, YES)));
  {
    // The customer table is never read: a lookup that would fail changes nothing.
    const saved = H.E.DB;
    let looked = 0;
    H.E.DB = new Proxy(d1, { get(t, k) {
      if (k === "prepare") return (sql) => { if (/FROM customers/.test(sql)) { looked++; return { bind: () => ({ first: async () => { throw new Error("D1_ERROR: disk I/O (test)"); } }) }; } return t.prepare(sql); };
      const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
    const x = await quietly(async () => { try { return await net30("pat@example.com"); } finally { H.E.DB = saved; } });
    ok("…the customer records are never looked at (a failing lookup isn't even reached)", same(x.v.body, YES) && looked === 0);
  }
  r = await net30("pat@example.com", { orgId: "beta" });
  ok("on a shop's own address the shop is the address's: an orgId for another shop in the request changes nothing", same(r.body, YES));
  await setShopPayments("beta", { card: true, net30: false });
  const offPat = await net30("pat@example.com", {}, shopOrigin("beta")), offNobody = await net30("nobody@example.com", {}, shopOrigin("beta"));
  const rAcme = await net30("pat@example.com");
  ok("a shop that switched Net 30 off for itself: { ok false } there for everyone, while the other shop still says yes",
    same(offPat.body, NO) && same(offNobody.body, NO) && same(rAcme.body, YES));
  await setShopPayments("beta", { card: true });
  r = await net30("pat@example.com", {}, shopOrigin("beta"));
  ok("…a shop's payment list that doesn't mention Net 30 leaves it on", same(r.body, YES));
  setGlobalPayments({ ...ALL_ON, net30: false });
  r = await net30("pat@example.com");
  ok("Net 30 unticked in Global settings: { ok false }", same(r.body, NO));
  setGlobalPayments({ card: true, check: true });
  r = await net30("pat@example.com");
  ok("…Global settings that don't mention Net 30: off (it starts off, like pay on delivery)", same(r.body, NO));
  q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', 'not json')");
  r = await net30("pat@example.com");
  ok("…payment settings that can't be read: off", same(r.body, NO));
  setGlobalPayments(ALL_ON);
  globalThis.__f404 = { storefront: false };
  r = await net30("pat@example.com");
  globalThis.__f404 = {};
  ok("the Storefront switched off: { ok false }", same(r.body, NO));
  r = await net30("pat@example.com", {}, shopOrigin("draft"));
  ok("a shop that isn't published: { ok false }", same(r.body, NO));
  r = await using({ getPublishedOrg: () => { throw new Error("shop unreadable (test)"); } }, () => net30("pat@example.com"));
  ok("the shop can't be read: { ok false }, no error page", r.status === 200 && same(r.body, NO));
  const rOrg1 = await net30("pat@example.com", { orgId: 42 }, "http://localhost:8788");
  const rOrg2 = await net30("pat@example.com", { orgId: "" }, "http://localhost:8788");
  const rOrg3 = await net30("pat@example.com", { orgId: "a".repeat(101) }, "http://localhost:8788");
  const rOrg4 = await net30("pat@example.com", { orgId: "nosuchshop" }, "http://localhost:8788");
  const rLocal = await net30("nobody@example.com", { orgId: "acme" }, "http://localhost:8788");
  ok("on localhost (a developer's machine) the shop comes from the request: acme says yes", same(rLocal.body, YES));
  ok("…an orgId that is a number, empty, over 100 characters or no shop at all: { ok false }", [rOrg1, rOrg2, rOrg3, rOrg4].every(x => x.status === 200 && same(x.body, NO)));
  r = await net30("pat@example.com", {}, "https://" + ROOT);
  ok("the bare domain: 403 \"Orders are placed from a shop's own page.\"", r.status === 403 && r.body.message === "Orders are placed from a shop's own page.");
  r = await net30("pat@example.com", {}, ADMIN_ORIGIN);
  ok("the admin's address: 403 \"Not available here.\"", r.status === 403 && r.body.message === "Not available here.");
  globalThis.__rl404 = [];
  r = await net30("pat@example.com", {}, "https://" + ROOT);
  ok("…the bare domain is turned away before it counts against the rate limit", globalThis.__rl404.length === 0);
  globalThis.__rlBlock404 = "net30_check";
  r = await net30("pat@example.com");
  globalThis.__rlBlock404 = "";
  ok("too many checks from one address: the rate limiter's 429", r.status === 429 && r.body.status === "error" && !("ok" in r.body));
  {
    const old = await newDb("0128");
    old.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", JSON.stringify(ALL_ON));
    old.q("INSERT INTO customers (name, email, createdAt, updatedAt, allowNet30) VALUES ('Pat Example', 'pat@example.com', 't', 't', 1)");
    const Hold = harness(old);
    await Hold.admin({ action: "createProduct", productId: "mug", type: "other", name: "Club Mug", pricingMode: "flat", flatPrice: 10, visible: true, weightOz: 10, noDesignNeeded: true });
    await A.publishShop(old, "acme");
    const y = await quietly(() => Hold.shop("pat@example.com", "Net 30", { orderId: "OLD-1" }));
    ok("a database before migrations/0128 (no hold columns): an order on Net 30 is refused, 400 \"Net 30 isn't available for this order.\", nothing saved",
      y.v.status === 400 && y.v.body.message === "Net 30 isn't available for this order." && old.q("SELECT count(*) AS n FROM orders")[0].n === 0);
  }

  // =================================================================================================================
  console.log("\n=== The storefront order on Net 30: held until it is confirmed ===");
  // =================================================================================================================
  const orderCount = () => q1("SELECT count(*) AS n FROM orders").n;
  const row = (id) => q1("SELECT paymentMethod, paid, net30, termsDays, poNumber, poTypedAt, poAcceptedAt, poAcceptedBy, placedAt, customerId, net30HeldAt FROM orders WHERE orderId = ?", id);
  const confirm = async (x) => { const c = await admin({ action: "confirmNet30Hold", orderId: x.orderId }); if (c.status !== 200) throw new Error("confirm " + JSON.stringify(c)); return x; };
  const HELD = (b) => b && b.status === "ok" && b.net30 === true && b.net30Held === true && !("termsDays" in b);
  const P1 = await shop("pat@example.com", "Net 30", { poNumber: "PO-1001" });
  ok("pat (allowed, 45 days) orders on Net 30 with PO-1001: 200 ok, net30 and net30Held true, and no days in the answer", P1.status === 200 && HELD(P1.body));
  let o = row(P1.orderId);
  ok("…saved as paymentMethod \"Net 30\" but NOT on Net 30 (net30 0), held since it was placed, linked to that customer",
    o.paymentMethod === "Net 30" && o.net30 === 0 && o.net30HeldAt === o.placedAt && o.customerId === PAT && o.termsDays === null);
  ok("…the PO as typed, noted as the customer's, not accepted", o.poNumber === "PO-1001" && o.poTypedAt === o.placedAt && o.poAcceptedAt === null);
  let full = await A.getOrderById(d1, P1.orderId);
  ok("…read back: held (net30HeldAt), not cleared for work, not paid", !!full.net30HeldAt && A.net30Cleared(full) === false && A.workCleared(full) === false && o.paid === 0);
  await confirm(P1);
  o = row(P1.orderId);
  full = await A.getOrderById(d1, P1.orderId);
  ok("staff confirm it: on Net 30 with the customer's 45 days, no longer held, the PO still waiting (\"PO to check\")",
    o.net30 === 1 && o.termsDays === 45 && o.net30HeldAt === null && o.poNumber === "PO-1001" && o.poAcceptedAt === null && full.poStatus === "PO to check" && A.net30Cleared(full) === false);
  const S1 = await confirm(await shop("sam@example.com", "Net 30"));
  o = row(S1.orderId);
  ok("sam (allowed, the usual days) with no PO, confirmed: on Net 30 with no days of its own and no PO", S1.status === 200 && HELD(S1.body) && o.net30 === 1 && o.termsDays === null && o.poNumber === "" && o.poTypedAt === null);
  ok("…read back: \"PO needed\"", (await A.getOrderById(d1, S1.orderId)).poStatus === "PO needed");
  const S2 = await shop(" SAM@EXAMPLE.COM ", " Net 30 ", { poNumber: "  PO\u0007-55\n " });
  o = row(S2.orderId);
  ok("\" Net 30 \" with spaces, the email in capitals: still held for Net 30, saved as \"Net 30\"", S2.status === 200 && o.paymentMethod === "Net 30" && !!o.net30HeldAt);
  ok("…control characters in the PO become a space and it is trimmed: \"PO -55\"", o.poNumber === "PO -55");
  const S3 = await shop("sam@example.com", "Net 30", { poNumber: null });
  ok("a PO of null: no PO", S3.status === 200 && row(S3.orderId).poNumber === "");
  const S4 = await shop("sam@example.com", "Net 30", { poNumber: "P".repeat(60) });
  ok("a PO of exactly 60 characters is kept", S4.status === 200 && row(S4.orderId).poNumber === "P".repeat(60));

  let before = orderCount();
  const refusals = {
    long: await shop("pat@example.com", "Net 30", { poNumber: "P".repeat(61) }),
    number: await shop("pat@example.com", "Net 30", { poNumber: 1001 }),
  };
  ok("a PO over 60 characters: 400 \"A PO number is at most 60 characters.\"", refusals.long.status === 400 && refusals.long.body.message === "A PO number is at most 60 characters.");
  ok("a PO that isn't text: 400 \"That PO number isn't valid.\"", refusals.number.status === 400 && refusals.number.body.message === "That PO number isn't valid.");
  const NA = "Net 30 isn't available for this order.";
  const naFor = async (contact, extra) => { const x = await shop(contact, "Net 30", extra); return x.status === 400 && x.body.status === "error" && x.body.message === NA; };
  await setShopPayments("acme", { card: true, check: true, net30: false });
  const shopOff = await naFor("pat@example.com");
  await setShopPayments("acme", null);
  setGlobalPayments({ ...ALL_ON, net30: false });
  const globalOff = await naFor("pat@example.com", { poNumber: "PO-1" });
  setGlobalPayments(ALL_ON);
  ok("Net 30 off for this shop, or for every shop: 400 \"Net 30 isn't available for this order.\"", shopOff && globalOff);
  ok("…and none of these refusals saved an order", orderCount() === before);
  // Unknown, not-allowed, archived and merged emails: the very same answer as an approved customer's — and held.
  const others = {};
  for (const e of ["nobody@example.com", "lee@example.com", "old@example.com", "gone@example.com"]) others[e] = await shop(e, "Net 30");
  ok("an unknown email, a customer not allowed Net 30, an archived one and a merged one: 200 with exactly the same answer fields as pat's",
    Object.values(others).every(x => x.status === 200 && HELD(x.body) && same(Object.keys(x.body).sort(), Object.keys(P1.body).sort())));
  ok("…each saved held, not on Net 30", Object.values(others).every(x => { const r0 = row(x.orderId); return r0.net30 === 0 && !!r0.net30HeldAt; }));
  const C1 = await shop("pat@example.com", "Check", { poNumber: "PO-9" });
  o = row(C1.orderId);
  ok("pat paying by Check with a PO in the request: an ordinary order (not Net 30, not held, no PO), no net30 in the answer",
    C1.status === 200 && o.net30 === 0 && o.net30HeldAt === null && o.poNumber === "" && o.termsDays === null && !("net30" in C1.body) && !("termsDays" in C1.body));
  // Later sections want orders on Net 30: placed and confirmed by staff.
  const shopOn = async (...a) => { const x = await shop(...a); if (x.status === 200 && x.body && x.body.net30Held) await confirm(x); return x; };

  // =================================================================================================================
  console.log("\n=== The invoice: the terms it shows ===");
  // =================================================================================================================
  const invoiceOf = async (orderId) => {
    const s = await admin({ action: "sendInvoice", orderId });
    if (s.status !== 200) throw new Error("sendInvoice " + JSON.stringify(s));
    return (await A.getOrderInvoiceByOrder(d1, orderId)).token;
  };
  // Dates on the order, so "today" never matters: placed 03:00 UTC on Nov 2 is Nov 1 in Denver; invoiced 05:00 UTC
  // on Nov 10 is Nov 9 there.
  const dated = (id, placedAt, invoicedAt) => q("UPDATE orders SET placedAt = ?, invoicedAt = ? WHERE orderId = ?", placedAt, invoicedAt, id);
  const TP = await invoiceOf(P1.orderId);
  dated(P1.orderId, "2026-11-02T03:00:00.000Z", "2026-11-10T05:00:00.000Z");
  r = await invGet(TP);
  ok("pat's invoice: terms { net30, 45 days, PO-1001, due 2026-12-24 (Nov 9 in Denver + 45), no dueText, \"PO to check\", no PO box }",
    r.status === 200 && same(r.body.invoice.terms, { net30: true, termsDays: 45, poNumber: "PO-1001", dueDate: "2026-12-24", dueText: "", poStatus: "PO to check", canSetPo: false }));
  dated(P1.orderId, "2026-11-02T03:00:00.000Z", null);
  r = await invGet(TP);
  ok("…never invoiced (invoicedAt empty): the days count from the order date, Nov 1 in Denver → 2026-12-16", r.body.invoice.terms.dueDate === "2026-12-16");
  await A.setTerms(d1, { startsAt: "order" });
  dated(P1.orderId, "2026-11-02T03:00:00.000Z", "2026-11-10T05:00:00.000Z");
  r = await invGet(TP);
  ok("…terms that start on the order date: 2026-12-16 although it was invoiced later", r.body.invoice.terms.dueDate === "2026-12-16");
  await A.setTerms(d1, { startsAt: "completed" });
  r = await invGet(TP);
  ok("…terms that start once the order is completed, not completed yet: no due date, \"due 45 days after your order ships or is picked up\"",
    r.body.invoice.terms.dueDate === "" && r.body.invoice.terms.dueText === "due 45 days after your order ships or is picked up");
  await A.setTerms(d1, { startsAt: "invoice" });
  r = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, termsDueDate: "" }; } }, () => invGet(TP));
  ok("…a due date not known while the days start at the invoice: \"due within 45 days of the invoice\"", r.body.invoice.terms.dueDate === "" && r.body.invoice.terms.dueText === "due within 45 days of the invoice");
  r = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, termsDueDate: "Dec 24" }; } }, () => invGet(TP));
  ok("…a due date that isn't YYYY-MM-DD is not shown as one", r.body.invoice.terms.dueDate === "" && r.body.invoice.terms.dueText === "due within 45 days of the invoice");
  const TS = await invoiceOf(S1.orderId);
  dated(S1.orderId, "2026-11-02T03:00:00.000Z", "2026-11-10T05:00:00.000Z");
  r = await invGet(TS);
  ok("sam's invoice (the usual 30 days, no PO): due 2026-12-09, \"PO needed\", and the PO box (canSetPo)",
    same(r.body.invoice.terms, { net30: true, termsDays: 30, poNumber: "", dueDate: "2026-12-09", dueText: "", poStatus: "PO needed", canSetPo: true }));
  await A.setTerms(d1, { defaultDays: 20 });
  r = await invGet(TS);
  ok("…the usual days changed to 20: 20 days, due 2026-11-29, worked out when read", r.body.invoice.terms.termsDays === 20 && r.body.invoice.terms.dueDate === "2026-11-29");
  await A.setTerms(d1, { defaultDays: 30 });
  // The terms made to fail (or give no days) only where the invoice page reads them, not inside the order reader.
  let inReader = 0;
  const reader = (change = (x) => x) => async (real, ...a) => { inReader++; try { const x = await real(...a); return x && change(x); } finally { inReader--; } };
  const termsAtPage = (fake) => async (real, ...a) => (inReader ? real(...a) : fake());
  r = await using({ getOrderById: reader(), getTerms: termsAtPage(() => { throw new Error("terms unreadable (test)"); }) }, () => invGet(TS));
  ok("…the terms unreadable: the invoice still opens, 30 days", r.status === 200 && r.body.invoice.terms.termsDays === 30 && r.body.invoice.terms.canSetPo === true);
  r = await using({ getOrderById: reader((x) => ({ ...x, termsDueDate: "" })), getTerms: termsAtPage(async () => ({ defaultDays: 0, startsAt: "completed" })) }, () => invGet(TS));
  ok("…terms that give no days: 30, and what the days count from as the terms say", r.body.invoice.terms.termsDays === 30 && r.body.invoice.terms.dueText === "due 30 days after your order ships or is picked up");
  r = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, poStatus: "" }; } }, () => invGet(TS));
  const rTP = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, poStatus: "" }; } }, () => invGet(TP));
  ok("an order read without a poStatus: worked out on the page's side (\"PO needed\" with none, \"PO to check\" typed, not accepted)",
    r.body.invoice.terms.poStatus === "PO needed" && rTP.body.invoice.terms.poStatus === "PO to check");
  const TC = await invoiceOf(C1.orderId);
  r = await invGet(TC);
  ok("an invoice for an order not on Net 30: terms null", r.status === 200 && r.body.invoice.terms === null);

  // =================================================================================================================
  console.log("\n=== The invoice: setInvoicePo ===");
  // =================================================================================================================
  globalThis.__rl404 = [];
  r = await inv({ token: TS, action: "setInvoicePo", poNumber: "  PO-2002 ", orderId: P1.orderId });
  ok("sam types PO-2002 on the invoice: 200, the fresh invoice with \"PO-2002\", \"PO to check\", no PO box",
    r.status === 200 && r.body.status === "ok" && r.body.invoice.orderId === S1.orderId && r.body.invoice.terms.poNumber === "PO-2002" &&
    r.body.invoice.terms.poStatus === "PO to check" && r.body.invoice.terms.canSetPo === false);
  ok("…counted in its own bucket, invoice_po at 10, after the page's own", globalThis.__rl404.join(" ") === "invoice/30 invoice_po/10");
  o = row(S1.orderId);
  ok("…saved as the customer's (poTypedAt) and not accepted, the usual days kept (none of its own)", o.poNumber === "PO-2002" && !!o.poTypedAt && o.poAcceptedAt === null && o.termsDays === null && o.net30 === 1);
  ok("…only on that invoice's order: an orderId in the request is ignored (pat's PO is still PO-1001)", row(P1.orderId).poNumber === "PO-1001");
  ok("…not cleared for work", A.net30Cleared(await A.getOrderById(d1, S1.orderId)) === false);
  ok("…audited as order.invoice_po_typed (from \"\" to PO-2002) by customer-invoice with the address",
    same(q("SELECT detail, actor, ip FROM audit_log WHERE orderId = ? AND action = 'order.invoice_po_typed'", S1.orderId),
      [{ detail: JSON.stringify({ poNumber: { from: "", to: "PO-2002" } }), actor: "customer-invoice", ip: "203.0.113.7" }]));
  r = await inv({ token: TS, action: "setInvoicePo", poNumber: "PO-2003" });
  ok("the customer can replace their own PO while it isn't accepted: PO-2003, audited from PO-2002",
    r.status === 200 && row(S1.orderId).poNumber === "PO-2003" &&
    q("SELECT detail FROM audit_log WHERE orderId = ? AND action = 'order.invoice_po_typed' ORDER BY id DESC", S1.orderId)[0].detail === JSON.stringify({ poNumber: { from: "PO-2002", to: "PO-2003" } }));
  const emptyish = await Promise.all(["", "   ", 2002, null].map(p => inv({ token: TS, action: "setInvoicePo", poNumber: p })));
  const noField = await inv({ token: TS, action: "setInvoicePo" });
  ok("no PO, a blank one, a number or null: 400 \"Enter your PO number.\"", [...emptyish, noField].every(x => x.status === 400 && x.body.message === "Enter your PO number."));
  r = await inv({ token: TS, action: "setInvoicePo", poNumber: "P".repeat(61) });
  ok("61 characters: 400 \"A PO number can be up to 60 characters.\" and the PO unchanged", r.status === 400 && r.body.message === "A PO number can be up to 60 characters." && row(S1.orderId).poNumber === "PO-2003");
  r = await inv({ token: TS, action: "setInvoicePo", poNumber: " " + "Q".repeat(60) + " " });
  ok("…60 characters after trimming: saved", r.status === 200 && row(S1.orderId).poNumber === "Q".repeat(60));
  globalThis.__rlBlock404 = "invoice_po";
  r = await inv({ token: TS, action: "setInvoicePo", poNumber: "PO-RL" });
  globalThis.__rlBlock404 = "";
  ok("too many tries: 429, nothing saved", r.status === 429 && row(S1.orderId).poNumber === "Q".repeat(60));
  r = await inv({ token: TC, action: "setInvoicePo", poNumber: "PO-3003" });
  ok("an order not on Net 30: 409 \"This order doesn't take a PO number — contact us if you need one on it.\"",
    r.status === 409 && r.body.message === "This order doesn't take a PO number — contact us if you need one on it." && row(C1.orderId).poNumber === "");
  r = await admin({ action: "acceptOrderPo", orderId: S1.orderId });
  ok("(staff accept sam's PO)", r.status === 200 && !!row(S1.orderId).poAcceptedAt);
  r = await inv({ token: TS, action: "setInvoicePo", poNumber: "PO-4004" });
  ok("once a PO is accepted: 409 \"Your PO is already on this order — contact us to change it.\", the PO unchanged",
    r.status === 409 && r.body.message === "Your PO is already on this order — contact us to change it." && row(S1.orderId).poNumber === "Q".repeat(60));
  r = await invGet(TS);
  ok("…the invoice shows it accepted, with no PO box", r.body.invoice.terms.poStatus === "accepted" && r.body.invoice.terms.canSetPo === false);
  r = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, poAcceptedAt: "" }; } },
    () => inv({ token: TS, action: "setInvoicePo", poNumber: "PO-4004" }));
  ok("accepted between reading the order and saving: the database refuses, 409 \"Your PO number has already been accepted.\"",
    r.status === 409 && r.body.message === "Your PO number has already been accepted." && row(S1.orderId).poNumber === "Q".repeat(60));

  // Pat's second order (45 days, no PO), for the remaining refusals.
  const P2 = await shopOn("pat@example.com", "Net 30");
  const TP2 = await invoiceOf(P2.orderId);
  r = await inv({ token: TP2, action: "setInvoicePo", poNumber: "PO-5005" }, { waitUntil: false });
  ok("a customer with their own 45 days types a PO: the 45 days stay on the order", r.status === 200 && row(P2.orderId).termsDays === 45 && row(P2.orderId).poNumber === "PO-5005");
  ok("…with no waitUntil the audit row is written before the answer", q("SELECT count(*) AS n FROM audit_log WHERE orderId = ? AND action = 'order.invoice_po_typed'", P2.orderId)[0].n === 1);
  let x = await quietly(() => using({ insertAuditLog: async (real, db, rec) => { if (rec.action === "order.invoice_po_typed") throw new Error("audit down (test)"); return real(db, rec); } },
    () => inv({ token: TP2, action: "setInvoicePo", poNumber: "PO-5006" })));
  ok("the audit write failing: the PO is still saved (200), and the failure logged", x.v.status === 200 && row(P2.orderId).poNumber === "PO-5006" &&
    x.logged.some(l => /Invoice PO number saved, but recording it failed/.test(l)));
  x = await quietly(() => using({ setOrderTerms: () => { throw new Error("D1_ERROR: busy (test)"); } }, () => inv({ token: TP2, action: "setInvoicePo", poNumber: "PO-5007" })));
  ok("the save throwing: 500 \"We couldn't save your PO number just now. Please try again.\", logged, nothing changed",
    x.v.status === 500 && x.v.body.message === "We couldn't save your PO number just now. Please try again." && x.logged.some(l => /A PO number on an invoice failed/.test(l)) && row(P2.orderId).poNumber === "PO-5006");
  const say = async (answer) => (await using({ setOrderTerms: async () => answer }, () => inv({ token: TP2, action: "setInvoicePo", poNumber: "PO-5008" })));
  const rErr = await say({ error: "This order is voided." }), rReason = await say({ ok: false, reason: "Not now." }), rMsg = await say({ ok: false, message: "Later." }), rBare = await say({ ok: false });
  ok("a refusal from the database is passed on as its own sentence (409): its error, reason or message",
    rErr.status === 409 && rErr.body.message === "This order is voided." && rReason.body.message === "Not now." && rMsg.body.message === "Later.");
  ok("…a refusal without words: \"We couldn't save your PO number.\"", rBare.status === 409 && rBare.body.message === "We couldn't save your PO number.");
  ok("…and no audit row for any refusal (only PO-5005's: PO-5006's write failed)", same(q("SELECT detail FROM audit_log WHERE orderId = ? AND action = 'order.invoice_po_typed'", P2.orderId).map(x => JSON.parse(x.detail).poNumber.to), ["PO-5005"]));
  const P3 = await shopOn("pat@example.com", "Net 30");
  const TP3 = await invoiceOf(P3.orderId);
  r = await admin({ action: "addPayment", orderId: P3.orderId, amount: 20, method: "check" });
  ok("(pat's third order paid in full by check)", r.status === 200 && q1("SELECT paid FROM orders WHERE orderId = ?", P3.orderId).paid === 1);
  r = await inv({ token: TP3, action: "setInvoicePo", poNumber: "PO-6006" });
  ok("a paid order: 409 \"This order is already paid — contact us if you need your PO number on it.\"",
    r.status === 409 && r.body.message === "This order is already paid — contact us if you need your PO number on it." && row(P3.orderId).poNumber === "");
  r = await invGet(TP3);
  ok("…its invoice has no PO box (canSetPo false), still \"PO needed\"", r.body.invoice.terms.canSetPo === false && r.body.invoice.terms.poStatus === "PO needed");
  r = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, balanceDue: 5 }; } }, () => invGet(TP3));
  ok("…paid but with money still owed (a later charge): the box is back", r.body.invoice.terms.canSetPo === true);
  r = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, poNumber: "" }; } }, () => invGet(TS));
  const rNone = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, poNumber: "", poAcceptedAt: "" }; } }, () => invGet(TS));
  ok("an order with no PO number but an acceptance still on it: no box; with neither: the box", r.body.invoice.terms.canSetPo === false && rNone.body.invoice.terms.canSetPo === true);


  // =================================================================================================================
  console.log("\n=== The checkout page: Net 30 offered by the shop, never per email (public/storefront.js, with a stand-in server) ===");
  // =================================================================================================================
  const baseCatalog = { name: "Example Club", eyebrow: "", accent: "#123456", ready: true, desc: "", designImages: { shirt: "", cap: "", detail: "" },
    enabledPayments: ["Card", "Check"], salesTaxRate: 0, discountCodes: false, graphics: [], net30Offered: true,
    products: [{ id: "tee", type: "shirt", name: "Club Tee", sub: "", images: [], features: [], flatPrice: 20, personalizationPrice: null }] };
  const LABEL = "Net 30 (approved accounts — we'll confirm by email)";
  const THANKS = "Your order is in — there's nothing to pay now. Net 30 is for approved accounts, so we confirm it first: if this email is on an approved account, we'll email you a link to confirm the order, and we'll start once it's confirmed. Otherwise we'll be in touch about payment.";
  // server.order(body) → { status, body }.
  const page = async ({ catalog = {}, preview = false, server = {} } = {}) => {
    const calls = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (!/Not implemented: navigation/.test(String(e && e.message))) console.error(e); });
    const answer = { status: "ok", orgId: "club", features: {}, ...(preview ? { preview: true } : {}), catalog: { ...baseCatalog, ...catalog } };
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("club") + "/", pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.scrollTo = () => {}; win.alert = () => {};
        win.fetch = async (u, opts) => {
          const url = String(u), body = opts && opts.body ? JSON.parse(opts.body) : null;
          calls.push({ url, body });
          let r = { status: 200, body: {} };
          if (url.startsWith("/api/catalog")) r = { status: 200, body: answer };
          else if (url.startsWith("/api/orders") && body && body.action) r = { status: 200, body: { status: "ok", ok: true, termsDays: 45 } };
          else if (url.startsWith("/api/orders")) r = await (server.order ? server.order(body) : { status: 200, body: { status: "ok", checkoutToken: "tok-1", emailOn: true, net30: true, net30Held: true } });
          const text = JSON.stringify(r.body);
          return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(text), text: async () => text, headers: { get: () => null } };
        };
      } });
    const w = dom.window, d = w.document;
    await wait(() => !!d.getElementById("ticketPanel"));
    const ev = (el, t) => el.dispatchEvent(new w.Event(t, { bubbles: true }));
    const $ = (id) => d.getElementById(id);
    d.querySelector('[data-action="add"][data-pid="tee"]').click();
    const type = (text) => { const i = $("custContact"); i.value = text; ev(i, "input"); };
    const leave = () => ev($("custContact"), "change");
    const asked = () => calls.filter(x => x.body && x.body.action === "checkNet30");
    const orders = () => calls.filter(x => x.url.startsWith("/api/orders") && x.body && !x.body.action);
    const options = () => $("custPaymentMethod") ? [...$("custPaymentMethod").options].map(o => o.value + "=" + o.textContent) : null;
    const offered = () => !!d.querySelector('#custPaymentMethod option[value="Net 30"]');
    const choose = (m) => { $("custPaymentMethod").value = m; ev($("custPaymentMethod"), "change"); };
    const poType = (text) => { const i = $("custPoNumber"); i.value = text; ev(i, "input"); };
    const place = async () => { $("custName").value = "Pat Example"; $("placeOrderBtn").click(); await pause(80); };
    return { w, d, calls, ev, $, type, leave, asked, orders, options, offered, choose, poType, place };
  };

  {
    let p = await page({ catalog: { net30Offered: false, enabledPayments: ["Card", "Check", "Net 30"] } });
    p.type("pat@example.com"); await pause(800); p.leave(); await pause(30);
    ok("a shop where Net 30 can't be offered (net30Offered false): \"Net 30\" is never an option, even sent in the shop's payment list", same(p.options(), ["=How will you pay?", "Card=Credit / Debit Card", "Check=Check"]));
    p = await page({ catalog: { net30Offered: "true" } });
    ok("…net30Offered anything but true itself (\"true\"): not offered", !p.offered());
    p = await page({ preview: true });
    ok("a draft preview: not offered", !p.offered());
  }
  {
    const p = await page();
    ok("at a shop that takes Net 30 it is offered before any email is typed: \"" + LABEL + "\"",
      same(p.options(), ["=How will you pay?", "Card=Credit / Debit Card", "Check=Check", "Net 30=" + LABEL]));
    p.type("pat@example.com"); await pause(800); p.leave(); await pause(30);
    p.type("nobody@example.com"); await pause(800); p.leave(); await pause(30);
    ok("…typing and leaving any email asks the server nothing (no checkNet30), and the option stays", p.asked().length === 0 && p.offered());
    const po = p.$("custPoNumber");
    ok("…a PO number box under it, hidden until Net 30 is chosen", !!po && p.$("net30PoWrap").hidden === true);
    ok("…it takes up to 60 characters, no autocomplete, \"PO number (optional)\", described by its hint",
      po.maxLength === 60 && po.getAttribute("autocomplete") === "off" && po.placeholder === "PO number (optional)" && po.getAttribute("aria-describedby") === "custPoHint" &&
      p.$("custPoHint").textContent === "Your PO number, if you have it — you can add it later from your invoice.");
    p.type("pat@example.com");
    p.choose("Net 30");
    ok("choosing Net 30: the PO box shows", p.$("net30PoWrap").hidden === false);
    ok("…the hint says it's confirmed by email first, with no days", p.$("paymentHint").textContent === "No payment now. Net 30 is for approved accounts: we'll email the address on your account to confirm the order before we start, then send an invoice.");
    p.poType("  PO-1001 ");
    p.choose("Check");
    ok("switching to Check hides the PO box", p.$("net30PoWrap").hidden === true);
    p.choose("Net 30");
    ok("…and back: shown again with what was typed", p.$("net30PoWrap").hidden === false && p.$("custPoNumber").value === "  PO-1001 ");
    p.d.querySelector('.cart-line [data-action="qty"][data-d="1"]').click();
    ok("a redraw of the checkout (the cart changed) keeps Net 30 chosen and the PO typed", p.$("custPaymentMethod").value === "Net 30" && p.$("custPoNumber").value === "  PO-1001 " && p.$("net30PoWrap").hidden === false);
    await p.place();
    const sent = p.orders()[0];
    ok("Place order sends paymentMethod \"Net 30\" and the PO trimmed (poNumber \"PO-1001\")", p.orders().length === 1 && sent.body.paymentMethod === "Net 30" && sent.body.poNumber === "PO-1001");
    ok("…with nothing asked first, and no card step", p.asked().length === 0 && !p.calls.some(x => x.url.startsWith("/api/checkout")));
    ok("…the thank-you page says it is confirmed first, the same words for every address, and names the PO",
      p.d.body.textContent.includes(THANKS + " Your PO number PO-1001 is on the order."));
  }
  {
    const p = await page({ server: { order: () => ({ status: 200, body: { status: "ok", checkoutToken: "tok-2", net30: true, net30Held: true } }) } });
    p.type("sam@example.com"); p.choose("Net 30");
    p.poType("P".repeat(70));
    await p.place();
    ok("a blank-free PO longer than the box allows is cut to 60 characters", p.orders()[0].body.poNumber === "P".repeat(60));
  }
  {
    const p = await page({ server: { order: () => ({ status: 200, body: { status: "ok", checkoutToken: "tok-3" } }) } });
    p.type("sam@example.com"); p.choose("Net 30");
    p.poType("   ");
    await p.place();
    ok("Net 30 with no PO typed (only spaces): no poNumber in the order sent", p.orders().length === 1 && !("poNumber" in p.orders()[0].body) && p.orders()[0].body.paymentMethod === "Net 30");
    ok("…the thank-you page: the confirm-first words, no PO sentence", p.d.body.textContent.includes(THANKS) && !/Your PO number \S+ is on the order/.test(p.d.body.textContent));
  }
  {
    const p = await page();
    p.type("pat@example.com");
    p.choose("Net 30"); p.poType("PO-9"); p.choose("Check");
    await p.place();
    ok("Net 30 chosen, a PO typed, then Check chosen: the order is a Check order with no poNumber", p.orders()[0].body.paymentMethod === "Check" && !("poNumber" in p.orders()[0].body));
  }

  // =================================================================================================================
  console.log("\n=== The invoice page: the Terms block and the PO box (public/storefront.js against the real invoice.js) ===");
  // =================================================================================================================
  let gate = null, failPost = false;
  const invPage = async (token) => {
    const calls = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (!/Not implemented: navigation/.test(String(e && e.message))) console.error(e); });
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("acme") + "/?invoice=" + token, pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.scrollTo = () => {};
        win.fetch = async (u, opts) => {
          const url = String(u), body = opts && opts.body ? JSON.parse(opts.body) : null;
          calls.push({ url, body });
          const wrapRes = async (res) => { const text = await res.text(); return { ok: res.status < 400, status: res.status, json: async () => JSON.parse(text) }; };
          if (url.startsWith("/api/invoice?")) return wrapRes(await A.invoiceApi.onRequestGet({ env: H.E, request: { url: shopOrigin("acme") + url, headers: { get: () => null } } }));
          if (url === "/api/invoice") {
            if (gate) await gate;
            if (failPost) throw new TypeError("Failed to fetch");
            return wrapRes(await A.invoiceApi.onRequestPost({ env: H.E, waitUntil: () => {}, request: { url: shopOrigin("acme") + url, json: async () => body, headers: { get: () => null } } }));
          }
          return { ok: true, status: 200, json: async () => ({ status: "error", message: "n/a", country: "US", business: { name: "Example Embroidery" } }) };
        };
      } });
    const w = dom.window, d = w.document;
    await wait(() => !!d.querySelector(".inv h1, .inv h2, .inv-err"));
    const $ = (id) => d.getElementById(id);
    const terms = () => { const t = d.querySelector(".inv-terms"); return t ? t.textContent.replace(/\s+/g, " ").trim() : null; };
    const heading = () => [...d.querySelectorAll(".inv h2")].map(h => h.textContent);
    const posts = () => calls.filter(x => x.url === "/api/invoice");
    const typePo = (text) => { const i = $("invPo"); i.value = text; i.dispatchEvent(new w.Event("input", { bubbles: true })); };
    const status = () => { const s = $("statusRegion"); return s ? s.textContent : ""; };
    return { w, d, $, terms, heading, posts, typePo, status };
  };
  const S5 = await shopOn("sam@example.com", "Net 30");
  const TS5 = await invoiceOf(S5.orderId);
  dated(S5.orderId, "2026-11-02T03:00:00.000Z", "2026-11-10T05:00:00.000Z");
  {
    const p = await invPage(TS5);
    ok("a Net 30 invoice with no PO: a \"Terms\" heading before \"Pay\"", p.heading().join("|").includes("Terms|Pay"));
    ok("…\"Net 30 — due Dec 9, 2026\" and \"PO needed: add your PO number below.\"", p.terms() === "Net 30 — due Dec 9, 2026PO needed: add your PO number below.");
    const box = p.$("invPo"), btn = p.$("invPoBtn");
    ok("…the box: labelled \"Your PO number\", up to 60 characters, no autocomplete, described by its message, with \"Add PO number\"",
      !!box && p.d.querySelector('label[for="invPo"]').textContent === "Your PO number" && box.maxLength === 60 && box.getAttribute("autocomplete") === "off" &&
      box.getAttribute("aria-describedby") === "invPoMsg" && btn.textContent === "Add PO number" && !btn.disabled);
    btn.click(); await pause(20);
    ok("Add with an empty box: \"Enter your PO number.\" (an alert), nothing sent", p.$("invPoMsg").textContent === "Enter your PO number." && p.$("invPoMsg").getAttribute("role") === "alert" && p.posts().length === 0);
    p.typePo("x");
    ok("…typing clears the message", p.$("invPoMsg").textContent === "");
    p.typePo("P".repeat(61)); p.$("invPoBtn").click(); await pause(20);
    ok("61 characters (pasted past the box's limit): \"A PO number can be up to 60 characters.\", nothing sent", p.$("invPoMsg").textContent === "A PO number can be up to 60 characters." && p.posts().length === 0);
    let release; gate = new Promise(r => { release = r; });
    p.typePo("  PO-7007 ");
    p.$("invPo").dispatchEvent(new p.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await pause(20);
    ok("Enter in the box sends it: \"Saving…\", the button disabled, the text kept", p.$("invPoBtn").textContent === "Saving…" && p.$("invPoBtn").disabled && p.$("invPo").value === "  PO-7007 ");
    release(); gate = null; await wait(() => !p.$("invPo"));
    ok("…POST /api/invoice { token, action setInvoicePo, poNumber \"PO-7007\" } (trimmed)", p.posts().length === 1 && same(p.posts()[0].body, { token: TS5, action: "setInvoicePo", poNumber: "PO-7007" }));
    ok("…the box is gone; the terms read \"Net 30 — PO-7007 — due Dec 9, 2026\" (no \"PO PO-\")", !p.$("invPo") && p.terms() === "Net 30 — PO-7007 — due Dec 9, 2026");
    const thanks = p.d.querySelector('.inv-detail[role="status"]');
    ok("…\"Thanks — we'll confirm your PO.\" under it, and announced", !!thanks && thanks.textContent === "Thanks — we'll confirm your PO." && p.status() === "Thanks — we'll confirm your PO.");
    ok("…saved on the order as the customer's, not accepted", row(S5.orderId).poNumber === "PO-7007" && row(S5.orderId).poAcceptedAt === null);
    const again = await invPage(TS5);
    ok("opened again: \"Net 30 — PO-7007 — due Dec 9, 2026\" and \"We'll confirm your PO number.\"", again.terms() === "Net 30 — PO-7007 — due Dec 9, 2026We'll confirm your PO number." && !again.$("invPo"));
    await admin({ action: "acceptOrderPo", orderId: S5.orderId });
    const acc = await invPage(TS5);
    ok("accepted by the shop: just \"Net 30 — PO-7007 — due Dec 9, 2026\"", acc.terms() === "Net 30 — PO-7007 — due Dec 9, 2026");
  }
  {
    const P6 = await shopOn("pat@example.com", "Net 30", { poNumber: "1001" });
    const T6 = await invoiceOf(P6.orderId);
    dated(P6.orderId, "2026-11-02T03:00:00.000Z", "2026-11-10T05:00:00.000Z");
    let p = await invPage(T6);
    ok("pat's 45 days and a PO that is just a number: \"Net 45 — PO 1001 — due Dec 24, 2026\"", p.terms() === "Net 45 — PO 1001 — due Dec 24, 2026We'll confirm your PO number.");
    await A.setTerms(d1, { startsAt: "completed" });
    p = await invPage(T6);
    await A.setTerms(d1, { startsAt: "invoice" });
    ok("terms that start on completion: \"Net 45 — PO 1001 — due 45 days after your order ships or is picked up\"",
      p.terms() === "Net 45 — PO 1001 — due 45 days after your order ships or is picked up We'll confirm your PO number.".replace(" We'll", "We'll"));
    await admin({ action: "addPayment", orderId: P6.orderId, amount: 20, method: "check" });
    p = await invPage(T6);
    ok("paid in full: no Terms heading, the line \"Net 45 — PO 1001\" only", !p.heading().includes("Terms") && p.terms() === "Net 45 — PO 1001");
  }
  {
    const P7 = await shopOn("pat@example.com", "Net 30");
    const T7 = await invoiceOf(P7.orderId);
    await admin({ action: "addPayment", orderId: P7.orderId, amount: 20, method: "check" });
    let p = await invPage(T7);
    ok("paid in full with no PO: no terms line at all", p.terms() === null && !p.heading().includes("Terms"));
    const C7 = await shopOn("pat@example.com", "Check");
    p = await invPage(await invoiceOf(C7.orderId));
    ok("an invoice not on Net 30: no Terms", p.terms() === null && !p.heading().includes("Terms"));
  }
  {
    const S8 = await shopOn("sam@example.com", "Net 30");
    const T8 = await invoiceOf(S8.orderId);
    dated(S8.orderId, "2026-11-02T03:00:00.000Z", "2026-11-10T05:00:00.000Z");
    let p = await using({ getOrderById: async (real, ...a) => { const x = await real(...a); return x && { ...x, poAcceptedAt: "2026-11-03T00:00:00Z" }; } }, () => invPage(T8));
    ok("no PO but the box not offered (canSetPo false): \"PO needed: please send us your PO number.\" and no box", /PO needed: please send us your PO number\.$/.test(p.terms()) && !p.$("invPo"));
    p = await invPage(T8);
    // The shop puts a PO on it meanwhile (staff: accepted at once); the page still shows the box.
    await admin({ action: "setOrderTerms", orderId: S8.orderId, poNumber: "PO-8008" });
    p.typePo("PO-8009"); p.$("invPoBtn").click(); await wait(() => !!p.$("invPoMsg") && !!p.$("invPoMsg").textContent);
    ok("a refusal (409): the server's sentence under the box, the text kept", p.$("invPoMsg").textContent === "Your PO is already on this order — contact us to change it." && p.$("invPo").value === "PO-8009" && !p.$("invPoBtn").disabled);
    const S9 = await shopOn("sam@example.com", "Net 30");
    const T9 = await invoiceOf(S9.orderId);
    p = await invPage(T9);
    globalThis.__rlBlock404 = "invoice_po";
    p.typePo("PO-9009"); p.$("invPoBtn").click(); await wait(() => !!p.$("invPoMsg").textContent);
    globalThis.__rlBlock404 = "";
    ok("too many tries (429): \"Too many tries — please wait a minute and try again.\"", p.$("invPoMsg").textContent === "Too many tries — please wait a minute and try again.");
    await quietly(async () => { await using({ setOrderTerms: () => { throw new Error("D1_ERROR: internals (test)"); } }, async () => { p.$("invPoBtn").click(); await wait(() => /couldn't save that/.test(p.$("invPoMsg").textContent)); }); });
    ok("a server failure (500): \"We couldn't save that just now. Please try again.\", never its internals", p.$("invPoMsg").textContent === "We couldn't save that just now. Please try again." && !/D1_ERROR/.test(p.d.body.textContent));
    failPost = true;
    p.$("invPoBtn").click(); await wait(() => /reach the server/.test(p.$("invPoMsg").textContent));
    failPost = false;
    ok("no answer at all: \"We couldn't reach the server — try again.\", the button usable again", p.$("invPoMsg").textContent === "We couldn't reach the server — try again." && !p.$("invPoBtn").disabled);
    p.$("invPo").dispatchEvent(new p.w.KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await pause(20);
    ok("another key in the box sends nothing", p.posts().length === 3);
    p.$("invPoBtn").click(); await wait(() => !p.$("invPo"));
    ok("…and the next try goes through", row(S9.orderId).poNumber === "PO-9009");
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
