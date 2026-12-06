// Phase 10, the invoice and receipt leftovers:
//   1. functions/_lib/db.js order readers (getOrderById and the list loaders): discountCodeDetails [{ code, freeShipping }]
//      beside the plain discountCodes list, a released code left out, and the fallbacks (a database without the
//      freeShipping column reads every code as false; one without the codes' tables reads none; any other error stands).
//   2. functions/api/invoice.js "removeCode" {token, code}: its rate limit (invoice_code, 10, shared with applyCode), the
//      code typed in any case, refused when it is empty, too long or not on this invoice's order (another order's code
//      through this order's token included), when the month is closed, and when the order can't change now (paid,
//      Discount codes off); a removal the database refuses or that fails; the refreshed invoice it answers; the audit
//      row (order.invoice_code_removed). The view's discountCodeDetails and canRemoveCodes (every condition, and a
//      setting that can't be read).
//   3. Receipts naming the free-shipping code: functions/_lib/email.js receipt lines (one code, several, a code that
//      isn't free shipping, none, details only, older lists), an email and the PDF; functions/api/orders.js's code
//      answers carrying the details; public/admin.js's Payments window ("Free shipping (code SHIPFREE)"), and its
//      orderWithAnswer_ dropping details that no longer match; public/storefront.js's invoice page (the row, the codes
//      with Remove, removing one, every refusal said) and quote page rows; functions/api/estimate.js shippingOffCodes and
//      the quote email (estimateShipCodes).
// Real SQL (sql.js) under the real db.js, email.js, orders.js, invoice.js and estimate.js; the storefront and admin pages
// in jsdom with the real handlers behind fetch. A few db.js functions get a wrapper the test can swap for one call.
// Every order is dated 2026-03-15 and the business's time zone is America/Chicago; nothing reads this machine's date or
// zone. Invented shops, people and codes only.
process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const roles = require("./testlib/roles");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");
const { ADMIN_ORIGIN, shopOrigin } = require("./testlib/hosts.js");
const { storefrontPage } = require("./testlib/storefront-page");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Wrapped db.js functions: globalThis.__o440[name] = (real, ...args) => … stands in for one while it is set.
const wrap = (src, names) => {
  let out = src;
  for (const n of names) {
    const from = "export async function " + n + "(";
    if (!out.includes(from)) throw new Error("no " + n);
    out = out.replace(from, "async function " + n + "_real440_(");
  }
  return strip(out) + "\n" + names.map(n => `async function ${n}(...a) { const o = globalThis.__o440[${JSON.stringify(n)}]; return o ? o(${n}_real440_, ...a) : ${n}_real440_(...a); }`).join("\n") + "\n";
};
globalThis.__o440 = {};
globalThis.__rl440 = [];
globalThis.__rlBlock440 = "";
const dbSrc = wrap(read("functions/_lib/db.js"), ["getFeatures", "isMonthClosed", "getOrderById", "removeOrderDiscountCode", "insertAuditLog"]);
const libs = strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/quoteToken.js")) + "\n" + strip(read("functions/_lib/boxSize.js")) + "\n";
const rlStub = "const rateLimited = async (env, bucket, req, limit) => { globalThis.__rl440.push(bucket + '/' + limit); return { blocked: globalThis.__rlBlock440 === bucket, retryAfter: 30 }; };\n" +
  "const rateLimitResponse = (s) => jsonResponse({ status: 'error', message: 'Too many tries — wait ' + s + ' seconds.' }, 429);\n";
const A = new Function(libs +
  "const requireAdmin = async () => null; const adminActor = () => 'pat.staff@example.com';\n" + roles.adminAs() + "\n" + rlStub +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {};\n" +
  "const getCatalogData = async () => ({ subdomainMap: { club: 'club' }, orgs: {}, features: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const setMarketingChoice = async () => ({});\n" +
  dbSrc + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/digital.js")) + "\n" +
  "const ordersMod = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn { onRequestPost, convertEstimateToOrder_ }; })();\n" +
  "const convertEstimateToOrder_ = (...a) => ordersMod.convertEstimateToOrder_(...a);\n" +
  "const invoiceApi = (function(){\n" + strip(read("functions/api/invoice.js")) + "\nreturn { onRequestGet, onRequestPost }; })();\n" +
  "const estimateApi = (function(){\n" + strip(read("functions/api/estimate.js")) + "\nreturn { onRequestGet }; })();\n" +
  "return { ordersApi: ordersMod.onRequestPost, invoiceApi, estimateApi, getOrderById, getOrdersByOrg, getOrderInvoiceByOrder, setLocaleSettings, saveDiscountCode, setDiscountRules,\n" +
  "  setEstimateDiscountCodes, receiptLines_, freeShipCodeNote_, codeNames_, buildPaymentReceivedEmail, orderPdf, estimateShipCodes, buildEstimateEmail };")();

const mail = [];
global.fetch = async (url, init) => {
  if (captureMail(url, init, mail)) return MAIL_OK;
  throw new Error("unexpected fetch " + url);
};
const ENV = { SIGNING_SECRET: "s".repeat(40), STRIPE_SECRET_KEY: "sk_test_example", DESIGNS: {}, ...MAIL_ENV };
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const logged = [];
const quietly = async (fn) => { const err = console.error; console.error = (...a) => logged.push(a.map(String).join(" ")); try { return await fn(); } finally { console.error = err; } };
const using = async (over, fn) => { Object.assign(globalThis.__o440, over); try { return await fn(); } finally { for (const k of Object.keys(over)) delete globalThis.__o440[k]; } };
let pdfjs = null;
const pdfText = async (bytes) => {
  if (!pdfjs) pdfjs = await import("./node_modules/pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) out.push((await (await doc.getPage(n)).getTextContent()).items.map(i => i.str).join(" "));
  return out.join("\n").replace(/\s+/g, " ");
};
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end", false); process.exitCode = 1; } });

const PLACED = "2026-03-15T17:00:00.000Z";

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready, shippingEnabled) VALUES ('club','club','Example Club','t','t',1,1);
    INSERT INTO customers (id, name, email, phone, createdAt, updatedAt) VALUES (1, 'Pat Example', 'pat@example.com', '555-0101', 't', 't');`);
  d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('business', ?)", JSON.stringify({ name: "Example Embroidery" }));
  await A.setLocaleSettings(d1, { timeZone: "America/Chicago" });
  await A.setDiscountRules(d1, { multiple: true });
  const q = (sql, ...p) => d1.q(sql, ...p);
  const q1 = (sql, ...p) => d1.q(sql, ...p)[0] || null;
  // The database the handlers see: SQL matching a hook throws the hook's error.
  let sqlHook = null;
  const DB = new Proxy(d1, { get(t, k) {
    if (k === "prepare") return (sql) => {
      if (sqlHook && sqlHook.match.test(sql)) { const h = sqlHook; const st = { bind: () => st, first: async () => { throw new Error(h.error); }, all: async () => { throw new Error(h.error); }, run: async () => { throw new Error(h.error); } }; return st; }
      return t.prepare(sql);
    };
    const v = t[k]; return typeof v === "function" ? v.bind(t) : v;
  } });
  const E = { DB, ...ENV };
  const call = async (fn, url, body, { ip = "203.0.113.7", waitUntil = true } = {}) => {
    const waits = [];
    const ctx = { env: E, request: { url, json: async () => body, headers: { get: (h) => (h === "CF-Connecting-IP" ? ip : null) } } };
    if (waitUntil) ctx.waitUntil = (p) => waits.push(Promise.resolve(p).catch(() => {}));
    const res = await fn(ctx);
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const admin = (body) => call(A.ordersApi, ADMIN_ORIGIN + "/api/orders", { key: "x", org: "club", ...body });
  const must = async (body) => { const r = await admin(body); if (r.status !== 200) throw new Error("seed " + body.action + ": " + JSON.stringify(r.body)); return r.body; };
  const inv = (body, opts) => call(A.invoiceApi.onRequestPost, shopOrigin("club") + "/api/invoice", body, opts);
  const invGet = async (token) => { const res = await A.invoiceApi.onRequestGet({ env: E, request: { url: shopOrigin("club") + "/api/invoice?token=" + token, headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  const boom = () => { throw new Error("unreadable (test)"); };

  await must({ action: "createProduct", productId: "mug", type: "other", name: "Club Mug", pricingMode: "flat", flatPrice: 10, visible: true, weightOz: 10, noDesignNeeded: true });
  const code = async (input) => { const r = await A.saveDiscountCode(d1, { maxUses: 1000, ...input }, { actor: "t" }); if (!r || !r.code) throw new Error("code " + JSON.stringify(r)); return r.code; };
  await code({ code: "SAVE10", kind: "percent", percent: 10 });
  await code({ code: "TEAM5", kind: "amount", amount: 5 });
  await code({ code: "SHIPFREE", kind: "shipping" });
  await code({ code: "SHIPCLUB", kind: "shipping" });
  const ADDR = { name: "Pat Example", line1: "1 Example St", city: "Springfield", state: "IL", zip: "62701" };
  let seq = 0;
  // A $20.00 local sale (two mugs) shipped for $8.00, nothing paid, dated mid-March 2026, with the codes given.
  const sale = async (codes = [], extra = {}) => {
    const orderId = (await must({ action: "createLocalSale", requestId: "seed440-" + (++seq) + "-abcdef", customerId: 1, customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check",
      items: [{ productId: "mug", size: "", qty: 2 }], shippingAddress: ADDR, shippingCost: 8, ...extra })).orderId;
    d1.q("UPDATE orders SET placedAt = ? WHERE orderId = ?", PLACED, orderId);
    for (const c of codes) await must({ action: "applyOrderDiscountCode", orderId, code: c });
    return orderId;
  };
  const invoiceFor = async (codes) => {
    const orderId = await sale(codes);
    await must({ action: "sendInvoice", orderId });
    return { orderId, token: (await A.getOrderInvoiceByOrder(d1, orderId)).token };
  };
  const live = (id) => q("SELECT c.code FROM discount_code_uses u JOIN discount_codes c ON c.id = u.codeId WHERE u.orderId = ? AND u.releasedAt IS NULL ORDER BY u.id", id).map(r => r.code);
  const audits = (orderId) => q("SELECT detail, actor, ip FROM audit_log WHERE orderId = ? AND action = 'order.invoice_code_removed' ORDER BY id", orderId);

  // =================================================================================================================
  console.log("=== The order readers: each code with whether it makes shipping free ===");
  // =================================================================================================================
  const o1 = await sale(["SAVE10", "SHIPFREE"]);
  let o = await A.getOrderById(d1, o1);
  ok("an order with SAVE10 then SHIPFREE: discountCodeDetails lists both, in the order taken, SHIPFREE making shipping free",
    same(o.discountCodeDetails, [{ code: "SAVE10", freeShipping: false }, { code: "SHIPFREE", freeShipping: true }]));
  ok("…discountCodes stays the plain list [SAVE10, SHIPFREE] and discountCode the joined text", same(o.discountCodes, ["SAVE10", "SHIPFREE"]) && o.discountCode === "SAVE10, SHIPFREE");
  ok("…the shipping taken off is the whole $8.00", Number(o.shippingDiscount) === 8);
  const listed = (await A.getOrdersByOrg(d1, "club")).find(x => x.orderId === o1);
  ok("the shop's order list carries the same details and the same plain list", !!listed && same(listed.discountCodeDetails, o.discountCodeDetails) && same(listed.discountCodes, ["SAVE10", "SHIPFREE"]));
  const oNone = await sale([]);
  o = await A.getOrderById(d1, oNone);
  ok("an order without codes: discountCodeDetails [], discountCodes [], discountCode \"\"", same(o.discountCodeDetails, []) && same(o.discountCodes, []) && o.discountCode === "");
  await must({ action: "removeOrderDiscountCode", orderId: o1, code: "SAVE10" });
  o = await A.getOrderById(d1, o1);
  ok("a code taken off (its use released) is left out of the details", same(o.discountCodeDetails, [{ code: "SHIPFREE", freeShipping: true }]));
  sqlHook = { match: /c\.freeShipping FROM discount_code_uses/, error: "D1_ERROR: no such column: c.freeShipping" };
  o = await A.getOrderById(DB, o1);
  const oList = (await A.getOrdersByOrg(DB, "club")).find(x => x.orderId === o1);
  sqlHook = null;
  ok("a database without the freeShipping column (before 0120): the codes are still read, each as not free shipping",
    same(o.discountCodeDetails, [{ code: "SHIPFREE", freeShipping: false }]) && same(o.discountCodes, ["SHIPFREE"]) && same(oList.discountCodeDetails, [{ code: "SHIPFREE", freeShipping: false }]));
  sqlHook = { match: /FROM discount_code_uses u JOIN discount_codes c ON c\.id = u\.codeId\s+WHERE u\.orderId IN/, error: "D1_ERROR: no such table: discount_code_uses" };
  o = await A.getOrderById(DB, o1);
  sqlHook = null;
  ok("a database without the codes' tables (before 0115): no codes at all, and the order still opens", !!o && same(o.discountCodeDetails, []) && same(o.discountCodes, []));
  let n0 = 0;
  sqlHook = { match: /c\.freeShipping FROM discount_code_uses/, error: "D1_ERROR: no such column: c.freeShipping" };
  const second = new Proxy(d1, { get(t, k) {
    if (k === "prepare") return (sql) => (/^SELECT u\.orderId, c\.code FROM discount_code_uses/.test(sql.trim()) ? (n0++, { bind: () => ({ all: async () => { throw new Error("D1_ERROR: no such table: discount_codes"); } }) }) : DB.prepare(sql));
    const v = t[k]; return typeof v === "function" ? v.bind(t) : v;
  } });
  o = await A.getOrderById(second, o1);
  sqlHook = null;
  ok("…and with neither the column nor (on the second try) the table: no codes, after trying once without the column", n0 === 1 && same(o.discountCodeDetails, []));
  sqlHook = { match: /c\.freeShipping FROM discount_code_uses/, error: "D1_ERROR: disk I/O error" };
  let err = null;
  try { await A.getOrderById(DB, o1); } catch (e) { err = e; }
  sqlHook = null;
  ok("any other database error is not hidden: reading the order fails with it", !!err && /disk I\/O error/.test(err.message));

  // =================================================================================================================
  console.log("\n=== The admin's code answers carry the details ===");
  // =================================================================================================================
  const o2 = await sale([]);
  let r = await admin({ action: "applyOrderDiscountCode", orderId: o2, code: "SHIPCLUB" });
  ok("applyOrderDiscountCode answers discountCodeDetails [SHIPCLUB, free shipping] with the codes", r.status === 200 && same(r.body.discountCodeDetails, [{ code: "SHIPCLUB", freeShipping: true }]) && same(r.body.discountCodes, ["SHIPCLUB"]));
  r = await admin({ action: "removeOrderDiscountCode", orderId: o2, code: "SHIPCLUB" });
  ok("removeOrderDiscountCode answers the details as they are now: []", r.status === 200 && same(r.body.discountCodeDetails, []) && same(r.body.discountCodes, []));

  // =================================================================================================================
  console.log("\n=== The invoice's view: the codes' details and whether a Remove shows ===");
  // =================================================================================================================
  let I = await invoiceFor(["SAVE10", "SHIPFREE"]);
  r = await invGet(I.token);
  let v = r.body.invoice;
  ok("an invoice owing money with two codes: discountCodeDetails [SAVE10 no, SHIPFREE yes] and canRemoveCodes true",
    r.status === 200 && same(v.discountCodeDetails, [{ code: "SAVE10", freeShipping: false }, { code: "SHIPFREE", freeShipping: true }]) && v.canRemoveCodes === true);
  ok("…the plain codes, the $2.00 off and the $8.00 free shipping are still there", same(v.discountCodes, ["SAVE10", "SHIPFREE"]) && v.discount === 2 && v.shippingDiscount === 8);
  const odd = (real, ...a) => real(...a).then(x => { if (x) x.discountCodeDetails = [{ code: "SHIPFREE", freeShipping: 1 }, { code: "" }, null, { freeShipping: true }, { code: 7 }]; return x; });
  r = await using({ getOrderById: odd }, () => invGet(I.token));
  ok("details in other shapes: those without a code are dropped, the rest made text and true/false", same(r.body.invoice.discountCodeDetails, [{ code: "SHIPFREE", freeShipping: true }, { code: "7", freeShipping: false }]));
  r = await using({ getOrderById: (real, ...a) => real(...a).then(x => { if (x) delete x.discountCodeDetails; return x; }) }, () => invGet(I.token));
  ok("an order read without details: discountCodeDetails [] (the Remove still offered from the plain codes)", same(r.body.invoice.discountCodeDetails, []) && r.body.invoice.canRemoveCodes === true);
  r = await using({ getOrderById: (real, ...a) => real(...a).then(x => { if (x) { x.discountCodes = "SAVE10"; } return x; }) }, () => invGet(I.token));
  ok("codes that aren't a list: no Remove", r.body.invoice.canRemoveCodes === false);
  r = await using({ getOrderById: (real, ...a) => real(...a).then(x => { if (x) { x.discountCodes = ["", null]; } return x; }) }, () => invGet(I.token));
  ok("a list of blank codes: no Remove", r.body.invoice.canRemoveCodes === false);
  const noCodeInv = await invoiceFor([]);
  r = await invGet(noCodeInv.token);
  ok("an invoice without codes: no details and no Remove", same(r.body.invoice.discountCodeDetails, []) && r.body.invoice.canRemoveCodes === false);
  const tweak = (fields) => (real, ...a) => real(...a).then(x => (x ? Object.assign(x, fields) : x));
  for (const [what, fields] of [["completed", { completedAt: "2026-03-20T15:00:00.000Z" }], ["refunded", { refundedAt: "2026-03-20T15:00:00.000Z" }],
    ["paid (nothing owed)", { paid: true, balanceDue: 0 }], ["owing nothing though not marked paid", { balanceDue: 0 }], ["owing less than nothing", { balanceDue: -1 }]]) {
    r = await using({ getOrderById: tweak(fields) }, () => invGet(I.token));
    ok("an order " + what + ": no Remove", r.status === 200 && r.body.invoice.canRemoveCodes === false);
  }
  r = await using({ getOrderById: tweak({ paid: true, balanceDue: 3 }) }, () => invGet(I.token));
  ok("marked paid but still owing $3.00 (shipping added later): the Remove still shows", r.body.invoice.canRemoveCodes === true);
  let reads = 0;
  r = await using({ getOrderById: (real, ...a) => real(...a).then(x => { if (x && ++reads === 2) x.voidedAt = "2026-03-20T15:00:00.000Z"; return x; }) }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }));
  ok("an order voided as the code came off (the fresh read): the answer offers no Remove", r.status === 200 && r.body.invoice.canRemoveCodes === false && reads === 2);
  await must({ action: "applyOrderDiscountCode", orderId: I.orderId, code: "SAVE10" });
  r = await using({ getFeatures: async (real, ...a) => ({ ...(await real(...a)), discounts: false }) }, () => invGet(I.token));
  ok("the Discount codes feature off: no Remove", r.body.invoice.canRemoveCodes === false);
  r = await using({ getFeatures: boom }, () => invGet(I.token));
  ok("the Features unreadable: no Remove (any failure to find out is no)", r.status === 200 && r.body.invoice.canRemoveCodes === false);
  d1.q("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-03', '2026-04-02T15:00:00.000Z', 't')");
  r = await invGet(I.token);
  ok("the order's month (2026-03) closed: no Remove", r.body.invoice.canRemoveCodes === false);
  d1.q("DELETE FROM closed_periods WHERE month = '2026-03'");
  // (Only the Remove's own question fails here: the stack names codesRemovable_.)
  r = await using({ isMonthClosed: (real, ...a) => { if (/codesRemovable_/.test(new Error().stack)) boom(); return real(...a); } }, () => invGet(I.token));
  ok("the closed months unreadable: no Remove", r.status === 200 && r.body.invoice.canRemoveCodes === false);
  const monthsAsked = [];
  r = await using({ isMonthClosed: (real, db, m) => { monthsAsked.push(m); return real(db, m); }, getOrderById: tweak({ placedAt: "" }) }, () => invGet(I.token));
  ok("an order with no placed date: the month isn't asked and the Remove shows", r.body.invoice.canRemoveCodes === true && monthsAsked.length === 0);
  // The month is the business's (America/Chicago here), as the reports count it, not UTC's (review, 2026-12-06).
  d1.q("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-03', '2026-04-02T15:00:00.000Z', 't')");
  r = await using({ getOrderById: tweak({ placedAt: "2026-04-01T03:00:00.000Z" }) }, () => invGet(I.token));
  const lateMarch = r.body.invoice.canRemoveCodes;
  r = await using({ getOrderById: tweak({ placedAt: "2026-04-01T03:00:00.000Z" }) }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }));
  d1.q("DELETE FROM closed_periods WHERE month = '2026-03'");
  ok("an order placed the evening of 31 March in Chicago (already 1 April in UTC) with March closed: no Remove, and a removal is refused",
    lateMarch === false && r.status === 409 && live(I.orderId).length === 2);
  r = await invGet(I.token);
  ok("(back to normal: the Remove shows)", r.body.invoice.canRemoveCodes === true);

  // =================================================================================================================
  console.log("\n=== removeCode: refusals ===");
  // =================================================================================================================
  globalThis.__rl440.length = 0;
  r = await inv({ token: I.token, action: "removeCode", code: "SAVE10" }, {});
  ok("a removal is rate limited in the invoice_code bucket at 10 a minute (after the page's own invoice/30)", same(globalThis.__rl440, ["invoice/30", "invoice_code/10"]));
  globalThis.__rl440.length = 0;
  await inv({ token: I.token, action: "applyCode", code: "SAVE10" });
  ok("…the same bucket applyCode uses", globalThis.__rl440.includes("invoice_code/10"));
  globalThis.__rlBlock440 = "invoice_code";
  r = await inv({ token: I.token, action: "removeCode", code: "SHIPFREE" });
  globalThis.__rlBlock440 = "";
  ok("too many tries: 429 with the wait, and the code stays", r.status === 429 && /wait 30 seconds/.test(r.body.message) && live(I.orderId).includes("SHIPFREE"));
  const auditsBefore = audits(I.orderId).length;
  const NOT_ON = "That code isn't on this order.";
  for (const [what, c] of [["no code", undefined], ["a blank code", "   "], ["a code that isn't text", 12345], ["a code over 64 characters", "S".repeat(65)], ["a code not on the order", "TEAM5"]]) {
    r = await inv({ token: I.token, action: "removeCode", ...(c === undefined ? {} : { code: c }) });
    ok(what + ": 400 \"" + NOT_ON + "\"", r.status === 400 && r.body.status === "error" && r.body.message === NOT_ON);
  }
  const other = await invoiceFor(["TEAM5"]);
  r = await inv({ token: I.token, action: "removeCode", code: "TEAM5" });
  ok("another order's code through this invoice's token: 400, and that order keeps its code", r.status === 400 && r.body.message === NOT_ON && same(live(other.orderId), ["TEAM5"]));
  r = await inv({ token: "not-a-token", action: "removeCode", code: "SAVE10" });
  ok("a link that isn't one: 404 \"This invoice link isn't valid.\", nothing removed", r.status === 404 && r.body.message === "This invoice link isn't valid." && live(I.orderId).length === 2);
  d1.q("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-03', '2026-04-02T15:00:00.000Z', 't')");
  r = await inv({ token: I.token, action: "removeCode", code: "SAVE10" });
  d1.q("DELETE FROM closed_periods WHERE month = '2026-03'");
  ok("the order's month closed: 409 \"This order can no longer be changed online — contact us.\"", r.status === 409 && r.body.message === "This order can no longer be changed online — contact us." && live(I.orderId).length === 2);
  const CANT = "A code can't be taken off this order now.";
  r = await using({ getFeatures: async (real, ...a) => ({ ...(await real(...a)), discounts: false }) }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }));
  ok("Discount codes off: 409 \"" + CANT + "\", the code stays", r.status === 409 && r.body.message === CANT && live(I.orderId).length === 2);
  r = await using({ getOrderById: tweak({ paid: true, balanceDue: 0 }) }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }));
  ok("an order paid in full: 409 \"" + CANT + "\"", r.status === 409 && r.body.message === CANT && live(I.orderId).length === 2);
  r = await using({ getOrderById: tweak({ completedAt: "2026-03-20T15:00:00.000Z" }) }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }));
  ok("a completed order: 409 \"" + CANT + "\"", r.status === 409 && r.body.message === CANT && live(I.orderId).length === 2);
  r = await quietly(() => using({ removeOrderDiscountCode: async () => { throw new Error("db down (test)"); } }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" })));
  ok("the removal failing: 500 \"We couldn't take that code off just now. Please try again.\" and it is logged",
    r.status === 500 && r.body.message === "We couldn't take that code off just now. Please try again." && logged.some(l => /Taking a code off an invoice failed/.test(l)));
  r = await using({ removeOrderDiscountCode: async () => ({ ok: false, reason: "This order can't take a code now." }) }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }));
  ok("the database refusing with a reason: 400 with that reason", r.status === 400 && r.body.message === "This order can't take a code now.");
  r = await using({ removeOrderDiscountCode: async () => ({ ok: false, message: "Example message." }) }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }));
  ok("…with only a message: 400 with it", r.status === 400 && r.body.message === "Example message.");
  r = await using({ removeOrderDiscountCode: async () => null }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }));
  ok("…with no answer: 400 \"" + NOT_ON + "\"", r.status === 400 && r.body.message === NOT_ON);
  ok("after every refusal both codes are still on the order, and no removal recorded", same(live(I.orderId).sort(), ["SAVE10", "SHIPFREE"]) && audits(I.orderId).length === auditsBefore);

  // =================================================================================================================
  console.log("\n=== removeCode: taking codes off ===");
  // =================================================================================================================
  r = await inv({ token: I.token, action: "removeCode", code: "  shipfree " });
  v = r.body.invoice;
  ok("SHIPFREE typed in lower case with spaces: 200 and the refreshed invoice — only SAVE10 left, shipping no longer free",
    r.status === 200 && r.body.status === "ok" && same(v.discountCodes, ["SAVE10"]) && same(v.discountCodeDetails, [{ code: "SAVE10", freeShipping: false }]) && v.shippingDiscount === 0);
  ok("…the total goes back up by the $8.00 shipping ($26.00), and a Remove still shows for SAVE10", v.total === 26 && v.balanceDue === 26 && v.canRemoveCodes === true);
  ok("…its use released in the database", same(live(I.orderId), ["SAVE10"]));
  let a = audits(I.orderId).slice(auditsBefore);
  ok("…audited as order.invoice_code_removed by customer-invoice from the caller's address, with the code and the discount before and after",
    a.length === 1 && a[0].actor === "customer-invoice" && a[0].ip === "203.0.113.7" && same(JSON.parse(a[0].detail), { code: "SHIPFREE", discount: { from: 2, to: 2 } }));
  const ips = [];
  r = await using({ insertAuditLog: (real, db, e) => { ips.push(e && e.ip); return real(db, e); } }, () => inv({ token: I.token, action: "removeCode", code: "SAVE10" }, { ip: null, waitUntil: false }));
  v = r.body.invoice;
  ok("the last code (SAVE10), from a request with no address and no waitUntil: 200, no codes, no discount, no Remove",
    r.status === 200 && same(v.discountCodes, []) && same(v.discountCodeDetails, []) && v.discount === 0 && v.canRemoveCodes === false && v.total === 28);
  a = audits(I.orderId).slice(auditsBefore);
  ok("…its audit row written before the answer, with no ip (null), the discount going from $2.00 to $0", ips.length === 1 && ips[0] === null && a.length === 2 && a[1].ip === null &&
    same(JSON.parse(a[1].detail), { code: "SAVE10", discount: { from: 2, to: 0 } }));
  r = await inv({ token: I.token, action: "removeCode", code: "SAVE10" });
  ok("removing it again: 400 \"" + NOT_ON + "\"", r.status === 400 && r.body.message === NOT_ON);
  await must({ action: "applyOrderDiscountCode", orderId: I.orderId, code: "TEAM5" });
  r = await quietly(() => using({ insertAuditLog: async () => { throw new Error("audit down (test)"); }, removeOrderDiscountCode: async (real, db, p) => ({ ...(await real(db, p)), removed: undefined, discountCents: undefined }) },
    () => inv({ token: I.token, action: "removeCode", code: "team5" })));
  ok("an audit write that fails doesn't undo the removal (200, logged), and a db answer without its fields still answers", r.status === 200 && same(r.body.invoice.discountCodes, []) &&
    logged.some(l => /Invoice code removed, but recording it failed/.test(l)));
  r = await inv({ token: I.token, action: "removeCodes", code: "TEAM5" });
  ok("an action by another name: 400 \"Unknown action\"", r.status === 400 && r.body.message === "That action isn't recognized.");

  // =================================================================================================================
  console.log("\n=== Receipts: email lines, an email and the PDF ===");
  // =================================================================================================================
  const shipRow = (ord) => (A.receiptLines_(ord).rows.find(x => /^Free shipping/.test(x.label)) || {}).label || null;
  const two = await sale(["SHIPFREE", "SHIPCLUB", "SAVE10"]);
  const oOne = await A.getOrderById(d1, await sale(["SAVE10", "SHIPFREE"]));
  const oTwo = await A.getOrderById(d1, two);
  ok("an order read with SAVE10 and SHIPFREE: the receipt's row reads \"Free shipping (code SHIPFREE)\" for −$8.00",
    shipRow(oOne) === "Free shipping (code SHIPFREE)" && A.receiptLines_(oOne).rows.find(x => x.label === "Free shipping (code SHIPFREE)").value === "−$8.00");
  ok("…and the discount line still names SAVE10 and SHIPFREE as before", A.receiptLines_(oOne).rows.some(x => /^Discount \(.*SAVE10/.test(x.label)));
  ok("two free-shipping codes: \"Free shipping (codes SHIPFREE, SHIPCLUB)\" (SAVE10 left out)", shipRow(oTwo) === "Free shipping (codes SHIPFREE, SHIPCLUB)");
  const base = { orderId: "CLUB-9001", customerName: "Pat Example", contact: "pat@example.com", items: [{ name: "Club Mug", qty: 2, unitPrice: 10, lineTotal: 20 }],
    shippingCost: 8, shippingMethod: "USPS Ground Advantage", shippingDiscount: 8, effectiveTotal: 20, balanceDue: 20, amountReceived: 0 };
  ok("free shipping whose codes say none of them made it free (a code taken off since): plain \"Free shipping\"",
    shipRow({ ...base, discountCodes: ["SAVE10"], discountCodeDetails: [{ code: "SAVE10", freeShipping: false }] }) === "Free shipping");
  ok("free shipping with no codes at all: plain \"Free shipping\"", shipRow({ ...base, discountCodes: [], discountCodeDetails: [] }) === "Free shipping");
  ok("no shipping taken off: no Free shipping row", shipRow({ ...base, shippingDiscount: 0, discountCodes: ["SHIPFREE"], discountCodeDetails: [{ code: "SHIPFREE", freeShipping: true }] }) === null);
  ok("details only (no plain list, no joined text): the code is named from them", shipRow({ ...base, discountCodeDetails: [{ code: "SHIPFREE", freeShipping: true }] }) === "Free shipping (code SHIPFREE)");
  ok("details only, with a blank or broken entry beside it: the code is still named", shipRow({ ...base, discountCodeDetails: [null, { code: " " }, "SHIPFREE", { code: "SHIPFREE", freeShipping: true }] }) === "Free shipping (code SHIPFREE)");
  ok("plain names matched to details in any case: \"shipfree\" in the list, SHIPFREE in the details, the list's spelling used",
    shipRow({ ...base, discountCodes: ["shipfree"], discountCodeDetails: [{ code: "SHIPFREE", freeShipping: true }] }) === "Free shipping (code shipfree)");
  ok("an older list of { code, freeShipping } with no details: named as before", shipRow({ ...base, discountCodes: [{ code: "SHIPFREE", freeShipping: true }] }) === "Free shipping (code SHIPFREE)");
  ok("…an object code saying no, but the details saying yes: named", shipRow({ ...base, discountCodes: [{ code: "SHIPFREE", amount: 0, freeShipping: false }], discountCodeDetails: [{ code: "SHIPFREE", freeShipping: true }] }) === "Free shipping (code SHIPFREE)");
  ok("…a code the details don't mention keeps its own answer", shipRow({ ...base, discountCodes: [{ code: "SHIPCLUB", freeShipping: true }, "SAVE10"], discountCodeDetails: [{ code: "SAVE10", freeShipping: false }] }) === "Free shipping (code SHIPCLUB)");
  ok("plain names with no details (an order not read by db.js): just \"Free shipping\", since it can't tell which", shipRow({ ...base, discountCodes: ["SAVE10", "SHIPFREE"] }) === "Free shipping");
  ok("only the joined text: just \"Free shipping\"", shipRow({ ...base, discountCode: "SAVE10, SHIPFREE" }) === "Free shipping");
  const m = await A.buildPaymentReceivedEmail({ DB: d1, ...ENV }, oTwo, "2026-03-15T18:00:00.000Z", { pdf: false });
  ok("the payment email's text and HTML say \"Free shipping (codes SHIPFREE, SHIPCLUB)\"", /Free shipping \(codes SHIPFREE, SHIPCLUB\)/.test(m.text) && /Free shipping \(codes SHIPFREE, SHIPCLUB\)/.test(m.html));
  let t = await pdfText((await A.orderPdf({ DB: d1, ...ENV }, oOne, { kind: "invoice", orgName: "Example Club" })).bytes);
  ok("the invoice PDF's totals say \"Free shipping (code SHIPFREE)\"", /Free shipping \(code SHIPFREE\) -\$8\.00/.test(t));
  t = await pdfText((await A.orderPdf({ DB: d1, ...ENV }, { ...base, discountCodes: [], discountCodeDetails: [] }, { kind: "receipt" })).bytes);
  ok("…and a receipt PDF with no code named: \"Free shipping −$8.00\" with nothing after it", /Free shipping -\$8\.00/.test(t) && !/Free shipping \(/.test(t));

  // =================================================================================================================
  console.log("\n=== Quotes: the free-shipping code named ===");
  // =================================================================================================================
  ok("estimateShipCodes: the free-shipping codes of the quote's codes and its totals, each once, in order",
    same(A.estimateShipCodes({ discountCodes: [{ code: "SHIPCLUB", freeShipping: true }, { code: "SHIPFREE", freeShipping: true }, { code: "SAVE10", freeShipping: false }] }, [{ code: "SHIPFREE", freeShipping: true }, "SAVE10"]), ["SHIPFREE", "SHIPCLUB"]));
  ok("…plain names, blank codes and nothing at all give []", same(A.estimateShipCodes({ discountCodes: ["SHIPFREE", { code: " ", freeShipping: true }, null] }, ["SHIPFREE"]), []) &&
    same(A.estimateShipCodes(null, null), []) && same(A.estimateShipCodes({ discountCodes: "SHIPFREE" }, "x"), []));
  const est = { number: "Q-00440", sentTo: "pat@example.com", discountCodes: [] };
  const items = [{ kind: "custom", name: "Club banner", qty: 1, unitPrice: 40, lineTotal: 40, taxable: true }];
  const emailRows = (totals) => A.buildEstimateEmail({ estimate: est, items, totals: { subtotal: 40, tax: 0, total: 34, taxMode: "inclusive", shippingOff: 6, ...totals }, orgName: "Example Club" });
  let em = emailRows({ discountCodes: [{ code: "SHIPFREE", discount: 0, freeShipping: true }] });
  ok("the quote email with one free-shipping code: \"Free shipping (code SHIPFREE): −$6.00\" in the text and the HTML", em.text.split("\n").includes("Free shipping (code SHIPFREE): −$6.00") && /Free shipping \(code SHIPFREE\)/.test(em.html));
  em = emailRows({ discountCodes: [{ code: "SHIPFREE", freeShipping: true }, { code: "SHIPCLUB", freeShipping: true }] });
  ok("…two: \"Free shipping (codes SHIPFREE, SHIPCLUB): −$6.00\"", em.text.split("\n").includes("Free shipping (codes SHIPFREE, SHIPCLUB): −$6.00"));
  em = emailRows({ discountCodes: [{ code: "SAVE10", discount: 0, freeShipping: false }] });
  ok("…a code that isn't free shipping: plain \"Free shipping: −$6.00\"", em.text.split("\n").includes("Free shipping: −$6.00"));
  em = emailRows({});
  ok("…no codes: plain \"Free shipping: −$6.00\"", em.text.split("\n").includes("Free shipping: −$6.00"));
  // The customer's quote page answer (estimate.js).
  const newQuote = async (codes) => {
    const id = (await must({ action: "createEstimate", customerId: 1, title: "Example quote", expiresOn: "2099-12-31" })).id;
    await must({ action: "saveEstimate", id, items: [{ kind: "custom", name: "Club banner", qty: 1, unitPrice: 40, taxable: true }] });
    if (codes) { const s = await A.setEstimateDiscountCodes(d1, id, codes); if (!s.ok) throw new Error("codes " + JSON.stringify(s)); }
    const sent = await must({ action: "sendEstimate", id });
    return /estimate=([a-z0-9]+)$/.exec(sent.link)[1];
  };
  const estGet = async (token) => { const res = await A.estimateApi.onRequestGet({ env: E, request: { url: shopOrigin("club") + "/api/estimate?token=" + token, headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  r = await estGet(await newQuote(["SAVE10", "SHIPFREE"]));
  ok("a quote with SAVE10 and SHIPFREE: the customer's view has shippingOffCodes [SHIPFREE]", r.status === 200 && same(r.body.estimate.shippingOffCodes, ["SHIPFREE"]));
  r = await estGet(await newQuote(["SHIPFREE", "SHIPCLUB"]));
  ok("…with two free-shipping codes: [SHIPFREE, SHIPCLUB]", same(r.body.estimate.shippingOffCodes, ["SHIPFREE", "SHIPCLUB"]));
  r = await estGet(await newQuote(["TEAM5"]));
  ok("…with a code that isn't free shipping: []", same(r.body.estimate.shippingOffCodes, []));
  r = await estGet(await newQuote(null));
  ok("…with none: []", same(r.body.estimate.shippingOffCodes, []));

  // =================================================================================================================
  console.log("\n=== The invoice page: the free-shipping row and the codes with Remove (public/storefront.js against the real invoice.js) ===");
  // =================================================================================================================
  let gate = null, failPost = false, scriptedPost = null;
  const invPage = async (token, { getOverride = null } = {}) => {
    const calls = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (!/Not implemented: navigation/.test(String(e && e.message))) console.error(e); });
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("club") + "/?invoice=" + token, pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.scrollTo = () => {};
        win.fetch = async (u, opts) => {
          const url = String(u), body = opts && opts.body ? JSON.parse(opts.body) : null;
          calls.push({ url, body });
          const wrapRes = async (res) => { const text = await res.text(); return { ok: res.status < 400, status: res.status, json: async () => JSON.parse(text) }; };
          if (url.startsWith("/api/invoice?")) {
            const res = await wrapRes(await A.invoiceApi.onRequestGet({ env: E, request: { url: shopOrigin("club") + url, headers: { get: () => null } } }));
            if (!getOverride) return res;
            const data = getOverride(await res.json());
            return { ok: true, status: 200, json: async () => data };
          }
          if (url === "/api/invoice") {
            if (gate) await gate;
            if (failPost) throw new TypeError("Failed to fetch");
            if (scriptedPost) { const s = scriptedPost; scriptedPost = null; return { ok: s.status < 400, status: s.status, json: async () => { if (s.body === undefined) throw new Error("not JSON"); return s.body; } }; }
            return wrapRes(await A.invoiceApi.onRequestPost({ env: E, waitUntil: () => {}, request: { url: shopOrigin("club") + url, json: async () => body, headers: { get: () => null } } }));
          }
          return { ok: true, status: 200, json: async () => ({ status: "error", message: "n/a", country: "US", business: { name: "Example Embroidery" } }) };
        };
      } });
    const w = dom.window, d = w.document;
    await wait(() => !!d.querySelector(".inv h1, .inv h2, .inv-err"));
    const $ = (id) => d.getElementById(id);
    const txt = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : null;
    const rows = () => [...d.querySelectorAll(".inv tr")].map(tr => [...tr.children].map(txt).join(" "));
    const chips = () => [...d.querySelectorAll(".inv-code-chip")].map(c => txt(c.querySelector("span")));
    const removeBtn = (c) => d.querySelector(`[data-inv-code-remove="${c}"]`);
    const posts = () => calls.filter(x => x.url === "/api/invoice");
    const status = () => { const s = $("statusRegion"); return s ? s.textContent : ""; };
    return { w, d, $, txt, rows, chips, removeBtn, posts, status };
  };
  const P = await invoiceFor(["SAVE10", "SHIPFREE"]);
  d1.q("UPDATE order_invoices SET deliveryChosenAt = '2026-03-15T18:00:00.000Z', deliveryChoice = 'ship' WHERE token = ?", P.token);   // the delivery is chosen, so the code box shows
  {
    const p = await invPage(P.token);
    ok("an invoice with SAVE10 and SHIPFREE: the totals read \"Free shipping (code SHIPFREE)\" −$8.00", p.rows().includes("Free shipping (code SHIPFREE) −$8.00"));
    const group = p.d.querySelector(".inv-codes");
    ok("…a group labelled \"Discount codes on this order\" saying \"Codes on this order:\"", !!group && group.getAttribute("role") === "group" && group.getAttribute("aria-label") === "Discount codes on this order" &&
      p.txt(group.querySelector(":scope > span")) === "Codes on this order:");
    ok("…each code with a Remove labelled \"Remove code SAVE10\" / \"Remove code SHIPFREE\"", same(p.chips(), ["SAVE10", "SHIPFREE"]) &&
      p.removeBtn("SAVE10").getAttribute("aria-label") === "Remove code SAVE10" && p.txt(p.removeBtn("SAVE10")) === "Remove" && p.removeBtn("SHIPFREE").getAttribute("aria-label") === "Remove code SHIPFREE" && !p.removeBtn("SAVE10").disabled);
    ok("…an empty alert line under them (#invCodeRemoveMsg)", p.$("invCodeRemoveMsg").getAttribute("role") === "alert" && p.$("invCodeRemoveMsg").textContent === "");
    let release; gate = new Promise(res => { release = res; });
    p.removeBtn("SHIPFREE").click(); await pause(20);
    ok("Remove: while it is sent every Remove reads \"Removing…\" and is disabled", ["SAVE10", "SHIPFREE"].every(c => p.removeBtn(c).disabled && p.txt(p.removeBtn(c)) === "Removing…"));
    p.removeBtn("SAVE10").click(); await pause(10);
    ok("…a second click meanwhile sends nothing more", p.posts().length === 1);
    release(); gate = null;
    await wait(() => p.chips().length === 1);
    ok("…POST /api/invoice { token, action removeCode, code SHIPFREE }, once", p.posts().length === 1 && same(p.posts()[0].body, { token: P.token, action: "removeCode", code: "SHIPFREE" }));
    ok("…the page redraws from the answer: only SAVE10 left, \"Code on this order:\", no Free shipping row", same(p.chips(), ["SAVE10"]) && p.txt(p.d.querySelector(".inv-codes > span")) === "Code on this order:" &&
      !p.rows().some(x => /^Free shipping/.test(x)));
    ok("…\"Code removed.\" is announced and focus moves to the next Remove", p.status() === "Code removed." && p.d.activeElement === p.removeBtn("SAVE10"));
    scriptedPost = { status: 400, body: { status: "error", message: "That code isn't on this order." } };
    p.removeBtn("SAVE10").click(); await wait(() => p.$("invCodeRemoveMsg").textContent !== "");
    ok("a refusal: its words in the alert line, the code still listed, the button usable again", p.$("invCodeRemoveMsg").textContent === "That code isn't on this order." && same(p.chips(), ["SAVE10"]) && !p.removeBtn("SAVE10").disabled);
    scriptedPost = { status: 429, body: { status: "error", message: "Too many tries — wait 30 seconds." } };
    p.removeBtn("SAVE10").click(); await wait(() => /Too many tries — please/.test(p.$("invCodeRemoveMsg").textContent));
    ok("…too many tries (429): \"Too many tries — please wait a minute and try again.\"", p.$("invCodeRemoveMsg").textContent === "Too many tries — please wait a minute and try again.");
    scriptedPost = { status: 500, body: { status: "error", message: "Internal detail" } };
    p.removeBtn("SAVE10").click(); await wait(() => /couldn't take/.test(p.$("invCodeRemoveMsg").textContent));
    ok("…a server failure (500) never shows its own words: \"We couldn't take that code off just now. Please try again.\"", p.$("invCodeRemoveMsg").textContent === "We couldn't take that code off just now. Please try again.");
    scriptedPost = { status: 400, body: undefined };
    p.$("invCodeRemoveMsg").textContent = "";
    p.removeBtn("SAVE10").click(); await wait(() => /couldn't take/.test(p.$("invCodeRemoveMsg").textContent));
    ok("…an answer that isn't JSON: the same sentence", p.$("invCodeRemoveMsg").textContent === "We couldn't take that code off just now. Please try again.");
    scriptedPost = { status: 400, body: { status: "error" } };
    p.$("invCodeRemoveMsg").textContent = "";
    p.removeBtn("SAVE10").click(); await wait(() => /couldn't take/.test(p.$("invCodeRemoveMsg").textContent));
    ok("…a refusal without words: the same sentence", p.$("invCodeRemoveMsg").textContent === "We couldn't take that code off just now. Please try again.");
    failPost = true;
    p.removeBtn("SAVE10").click(); await wait(() => /reach the server/.test(p.$("invCodeRemoveMsg").textContent));
    failPost = false;
    ok("…no connection: \"We couldn't reach the server — try again.\", the code kept", p.$("invCodeRemoveMsg").textContent === "We couldn't reach the server — try again." && same(p.chips(), ["SAVE10"]) && same(live(P.orderId), ["SAVE10"]));
    p.removeBtn("SAVE10").click();
    await wait(() => p.chips().length === 0);
    ok("the last code removed: no codes group; focus goes to the code box, the message line gone with it", !p.d.querySelector(".inv-codes") && !p.$("invCodeRemoveMsg") && p.d.activeElement === p.$("invCode") && same(live(P.orderId), []));
    const sentSoFar = p.posts().length;
    p.w.invRemoveCode_("");
    await pause(10);
    ok("a Remove with no code sends nothing", p.posts().length === sentSoFar);
  }
  {
    // Focus after the last Remove when there is no code box: the card button.
    const p = await invPage(P.token, { getOverride: (data) => { data.invoice.discountCodes = ["SAVE10"]; data.invoice.canRemoveCodes = true; data.invoice.addOns = { code: false, giftCard: false }; data.invoice.payments = ["Card", "Check"]; return data; } });
    await must({ action: "applyOrderDiscountCode", orderId: P.orderId, code: "SAVE10" });
    scriptedPost = { status: 200, body: { status: "ok", invoice: { ...p.w.eval("_inv.data"), discountCodes: [], canRemoveCodes: false } } };
    p.removeBtn("SAVE10").click();
    await wait(() => p.chips().length === 0);
    ok("with no code box after it: focus goes to the card button", p.d.activeElement === p.$("invPayCard"));
  }
  {
    const p = await invPage(P.token, { getOverride: (data) => { data.invoice.canRemoveCodes = false; return data; } });
    ok("canRemoveCodes false: the codes have no Remove", !p.d.querySelector(".inv-codes") && !p.d.querySelector("[data-inv-code-remove]"));
    const pPaid = await invPage(P.token, { getOverride: (data) => { data.invoice.canRemoveCodes = true; data.invoice.paid = true; return data; } });
    ok("a paid invoice: no Remove even if the answer said yes", !pPaid.d.querySelector(".inv-codes"));
    const pOne = await invPage(P.token, { getOverride: (data) => { Object.assign(data.invoice, { shippingDiscount: 8, discountCodes: ["SAVE10", "SHIPFREE"], discountCodeDetails: [] }); return data; } });
    ok("an older answer without details: the row names all the codes \"Free shipping (SAVE10, SHIPFREE)\"", pOne.rows().includes("Free shipping (SAVE10, SHIPFREE) −$8.00"));
    const pTwo = await invPage(P.token, { getOverride: (data) => { Object.assign(data.invoice, { shippingDiscount: 8, discountCodes: ["SHIPFREE", "SHIPCLUB", "SAVE10"],
      discountCodeDetails: [{ code: "SHIPFREE", freeShipping: true }, { code: "SHIPCLUB", freeShipping: true }, { code: "SAVE10", freeShipping: false }] }); return data; } });
    ok("two free-shipping codes: \"Free shipping (codes SHIPFREE, SHIPCLUB)\"", pTwo.rows().includes("Free shipping (codes SHIPFREE, SHIPCLUB) −$8.00"));
    const pNo = await invPage(P.token, { getOverride: (data) => { Object.assign(data.invoice, { shippingDiscount: 8, discountCodes: ["SAVE10"], discountCodeDetails: [{ code: "SAVE10", freeShipping: false }] }); return data; } });
    ok("details where no code is free shipping: plain \"Free shipping\"", pNo.rows().includes("Free shipping −$8.00"));
    const pNone = await invPage(P.token, { getOverride: (data) => { Object.assign(data.invoice, { shippingDiscount: 8, discountCodes: [], discountCodeDetails: [] }); delete data.invoice.discountCodes; return data; } });
    ok("no codes at all: plain \"Free shipping\"", pNone.rows().includes("Free shipping −$8.00"));
    const pEsc = await invPage(P.token, { getOverride: (data) => { Object.assign(data.invoice, { shippingDiscount: 8, discountCodes: ["<b>X</b>"], canRemoveCodes: true, discountCodeDetails: [{ code: "<b>X</b>", freeShipping: true }] }); return data; } });
    ok("a code's text is shown as text, never as markup", pEsc.rows().includes("Free shipping (code <b>X</b>) −$8.00") && ![...pEsc.d.querySelectorAll(".inv b")].some(b => b.textContent === "X") && same(pEsc.chips(), ["<b>X</b>"]));
    // The quote page's rows (estDiscountRows_).
    const er = (vv) => { const t = pEsc.d.createElement("table"); t.innerHTML = pEsc.w.estDiscountRows_(vv); return [...t.querySelectorAll("tr")].map(tr => [...tr.children].map(pEsc.txt).join(" ")); };
    ok("the quote page: one free-shipping code reads \"Free shipping (code SHIPFREE)\"", same(er({ shippingOff: 6, shippingOffCodes: ["SHIPFREE"] }), ["Free shipping (code SHIPFREE) −$6.00"]));
    ok("…two: \"Free shipping (codes SHIPFREE, SHIPCLUB)\"", same(er({ shippingOff: 6, shippingOffCodes: ["SHIPFREE", "SHIPCLUB"] }), ["Free shipping (codes SHIPFREE, SHIPCLUB) −$6.00"]));
    ok("…none, a blank one, or an older answer without the list: plain \"Free shipping\"", same(er({ shippingOff: 6, shippingOffCodes: [] }), ["Free shipping −$6.00"]) &&
      same(er({ shippingOff: 6, shippingOffCodes: [""] }), ["Free shipping −$6.00"]) && same(er({ shippingOff: 6 }), ["Free shipping −$6.00"]));
    ok("…nothing taken off shipping: no row, whatever the codes", same(er({ shippingOff: 0, shippingOffCodes: ["SHIPFREE"] }), []));
    ok("…a code's text escaped there too", same(er({ shippingOff: 6, shippingOffCodes: ["<i>Y</i>"] }), ["Free shipping (code <i>Y</i>) −$6.00"]));
  }

  // =================================================================================================================
  console.log("\n=== The admin's Payments window: Free shipping names the code (public/admin.js) ===");
  // =================================================================================================================
  {
    const adminJs = read("public/admin.js");
    const sent = [];
    const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
    class Loader extends ResourceLoader {
      fetch(url) { return Promise.resolve(Buffer.from(/\/admin\.js(\?|$)/.test(url) ? adminJs : "")); }
    }
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
    let inflight = 0;
    const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
      beforeParse(win) {
        win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
        win.scrollTo = () => {};
        win.fetch = async (url, init) => {
          const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
          if (!u.includes("/api/orders")) return reply(404, { status: "error", message: "not here" });
          // The Orders page's date window follows today; the orders here are dated March 2026, so it is left off.
          if (b.action === "getOrders") { delete b.dateFrom; delete b.dateTo; }
          sent.push(b); inflight++;
          try { const x = await admin(b); return reply(x.status, x.body); } finally { inflight--; }
        };
      } });
    const w = dom.window, d = w.document;
    await pause(150);
    await w.loadAdminScript();
    w.showToast = () => {};
    w.eval('adminKey = "cookie"; setAdminTimeZone_("America/Chicago");');
    w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }]) + ";");
    w.eval(roles.asRole("admin", { name: "Tester", email: "tester@example.test" }));
    w.applyFeatures_({});
    w.renderAdminNav();
    const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
    const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
    const idle = async () => { for (let calm = 0, i = 0; calm < 3 && i < 500; i++) { await pause(10); calm = inflight === 0 ? calm + 1 : 0; } };
    const oA = await sale(["SAVE10", "SHIPFREE"]);
    const oB = await sale(["SHIPFREE", "SHIPCLUB"]);
    const oC = await sale([]);
    w.location.hash = "#orders/club";
    await wait(() => !!q(`#app tr[data-order="${oC}"]`), 1500); await idle();
    const openPay = async (oid) => { const p = w.showPaymentsModal("club", oid); await wait(() => !!q("#pmContent")); await idle(); return { p }; };
    const closePay = async (box) => { const b = q("#pmCloseBottom"); if (b) b.click(); await box.p; await idle(); };
    const shipTr = () => qa("#pmContent tr").map(text).filter(x => /^Free shipping/.test(x));
    let pm = await openPay(oA);
    ok("an order with SAVE10 and SHIPFREE: \"Free shipping (code SHIPFREE)−$8.00\" (SAVE10 not named there)", same(shipTr(), ["Free shipping (code SHIPFREE)−$8.00"]));
    await closePay(pm);
    pm = await openPay(oB);
    ok("two free-shipping codes: \"Free shipping (codes SHIPFREE, SHIPCLUB)−$8.00\"", same(shipTr(), ["Free shipping (codes SHIPFREE, SHIPCLUB)−$8.00"]));
    await closePay(pm);
    pm = await openPay(oC);
    ok("an order without codes: no Free shipping row", same(shipTr(), []));
    const input = q("#pmCodeInput");
    input.value = "SHIPFREE"; input.dispatchEvent(new w.Event("input", { bubbles: true }));
    q("#pmCodeApply").click(); await idle();
    ok("SHIPFREE added in the window: drawn again from the answer's details as \"Free shipping (code SHIPFREE)\"", same(shipTr(), ["Free shipping (code SHIPFREE)−$8.00"]));
    input.value = "SAVE10";
    q("#pmContent #pmCodeInput").value = "SAVE10"; q("#pmContent #pmCodeInput").dispatchEvent(new w.Event("input", { bubbles: true }));
    q("#pmContent #pmCodeApply").click(); await idle();
    ok("…SAVE10 added too: still only SHIPFREE named", same(shipTr(), ["Free shipping (code SHIPFREE)−$8.00"]));
    await closePay(pm);
    // orderWithAnswer_ and freeShipCodeNote_ on answers in other shapes.
    const note = (o, codes) => w.freeShipCodeNote_(o, codes);
    ok("details about other codes than the order's (an older answer): all the order's codes named, as before",
      note({ discountCodeDetails: [{ code: "TEAM5", freeShipping: true }] }, ["SAVE10", "SHIPFREE"]) === " (SAVE10, SHIPFREE)");
    ok("…no details: all codes named; no codes and no details: nothing", note({}, ["SAVE10", "SHIPFREE"]) === " (SAVE10, SHIPFREE)" && note({}, []) === "" && note(null, null) === "");
    ok("…the same codes in another order and case: only the free-shipping one named", note({ discountCodeDetails: [{ code: "shipfree", freeShipping: true }, { code: "SAVE10", freeShipping: false }] }, ["SAVE10", "SHIPFREE"]) === " (code shipfree)");
    ok("…matching details where none is free shipping: nothing after \"Free shipping\"", note({ discountCodeDetails: [{ code: "SAVE10", freeShipping: false }] }, ["SAVE10"]) === "");
    const before = { orderId: "X", discountCodes: ["SAVE10"], discountCodeDetails: [{ code: "SAVE10", freeShipping: false }] };
    let out = w.orderWithAnswer_(before, { status: "ok", discountCodes: ["SAVE10", "SHIPFREE"], discountCodeDetails: [{ code: "SAVE10", freeShipping: false }, { code: "SHIPFREE", freeShipping: true }] });
    ok("orderWithAnswer_: an answer with details takes them", same(out.discountCodeDetails, [{ code: "SAVE10", freeShipping: false }, { code: "SHIPFREE", freeShipping: true }]));
    out = w.orderWithAnswer_(before, { status: "ok", discountCodes: ["SAVE10", "SHIPFREE"] });
    ok("…new codes without details: the old details are dropped (so the receipt names all codes)", out.discountCodeDetails === undefined && same(out.discountCodes, ["SAVE10", "SHIPFREE"]));
    out = w.orderWithAnswer_(before, { status: "ok", amountReceived: 5 });
    ok("…an answer about something else keeps the details", same(out.discountCodeDetails, before.discountCodeDetails) && out.amountReceived === 5);
    w.close();
  }
  finished = true;
})().catch((e) => { console.error(e); ok("the test ran without an unexpected error", false); finished = true; });
