const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");

// Sending an invoice or a quote again keeps its emailed link, unless staff tick "Make a new link": then a new one is
// made and emailed, and the link sent before stops opening. Real SQL (sql.js) under the real db.js, orders.js,
// estimate.js and email.js. Invented data only.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src
  .replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "")
  .replace(/export (async function|function|const)/g, "$1");

const mail = [];
global.fetch = async (url, init) => {
  if (captureMail(url, init, mail)) return MAIL_OK;
  throw new Error("unexpected fetch " + url);
};

// One scope with the shared libraries; orders.js and estimate.js each in their own inner scope (both declare
// onRequestPost). estimate.js gets the REAL rate limiter; orders.js the usual stub.
const M = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'olive@example.test';\n" + require("./testlib/roles").adminAs() + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { club: 'club' }, orgs: {}, features: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({});\n" +
  "const ordersMod = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn { onRequestPost, convertEstimateToOrder_ }; })();\n" +
  "const convertEstimateToOrder_ = (...a) => globalThis.__convertSpy ? globalThis.__convertSpy(ordersMod.convertEstimateToOrder_, a) : ordersMod.convertEstimateToOrder_(...a);\n" +
  "const estimateApi = (function(){\n" + strip(read("functions/_lib/rateLimit.js")) + "\n" + strip(read("functions/api/estimate.js")) + "\nreturn { onRequestGet, onRequestPost }; })();\n" +
  "return { ordersApi: ordersMod.onRequestPost, estimateApi, createProduct, setSalesTaxSettings, setLocaleSettings, setFeatures, localToday, getEstimate, getOrderById, " +
  "getOrderInvoice, estimateLinesView, buildEstimateEmail, sendEstimateEmail, sendEstimateResponseNotification };")();

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const plain = (html) => String(html || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&rarr;/g, "→").replace(/\s+/g, " ");
const dayAfter = (day, n) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Errors the product logs on purpose are kept, not printed (a printed stack could look like a failed check).
const logged = [];
const realError = console.error;
const quietly = async (fn) => { console.error = (...a) => logged.push(a.map(String).join(" ")); try { return await fn(); } finally { console.error = realError; } };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret", ...MAIL_ENV };
  await M.setLocaleSettings(d1, { timeZone: "America/Chicago" });
  await M.setSalesTaxSettings(d1, { rateBps: 600, jurisdiction: "Example County", taxMode: "exclusive" });
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','#1E7A4C','t','t',1);`);
  await M.createProduct(d1, "club", { productId: "polo", type: "shirt", name: "Club polo", pricingMode: "sized", sizePricing: { M: 25, L: 27 }, visible: true, noDesignNeeded: true,
    qtyBreaks: [{ minQty: 12, off: 3 }] });
  await M.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Club cap", pricingMode: "flat", flatPrice: 18, visible: true, noDesignNeeded: true });

  // ---- helpers -------------------------------------------------------------------------------------------------
  const admin = async (body) => {
    const waits = [];
    const res = await M.ordersApi({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  let ipN = 0;
  const freshIp = () => "198.51.100." + (++ipN);
  // One request to the public endpoint. waitUntil's work is finished before this returns, unless noWait.
  const ctxFor = (request, e, opts = {}) => {
    const waits = [];
    const c = { env: e || env, request };
    if (!opts.noWait) c.waitUntil = (p) => waits.push(Promise.resolve(p));
    return { c, waits };
  };
  const reqHeaders = (ip) => ({ get: (k) => (/cf-connecting-ip/i.test(k) ? ip : null) });
  const get = async (token, opts = {}) => {
    const url = "https://club.example.com/api/estimate" + (token === undefined ? "" : "?token=" + encodeURIComponent(token));
    const { c, waits } = ctxFor({ url, headers: reqHeaders(opts.ip || freshIp()) }, opts.env, opts);
    const res = await M.estimateApi.onRequestGet(c);
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()), headers: res.headers };
  };
  const post = async (body, opts = {}) => {
    const { c, waits } = ctxFor({ url: "https://club.example.com/api/estimate", headers: reqHeaders(opts.ip || freshIp()),
      json: async () => { if (body === "not json") throw new SyntaxError("Unexpected token"); return body; } }, opts.env, opts);
    const res = await M.estimateApi.onRequestPost(c);
    const out = { status: res.status, body: JSON.parse(await res.text()), headers: res.headers };
    if (!opts.noWait) await Promise.all(waits);
    return out;
  };
  const estRow = (id) => d1.q("SELECT * FROM estimates WHERE id = ?", id)[0];
  const audits = (action) => d1.q("SELECT * FROM audit_log WHERE action = ? ORDER BY id", action);
  const lastAudit = (action) => { const a = audits(action); return a[a.length - 1] || null; };
  const notices = () => d1.q("SELECT * FROM owner_notices ORDER BY id");
  const lastNotice = () => { const n = notices(); return n[n.length - 1] || null; };
  const issues = () => d1.q("SELECT * FROM system_issues ORDER BY id");
  const tokenOf = (link) => (/[?&]estimate=([a-z0-9]+)$/.exec(String(link || "")) || [])[1] || "";

  const custId = (await admin({ action: "saveCustomer", name: "Pat Example", company: "", email: "pat@example.com", phone: "555-0101" })).body.id;
  const noMailCust = (await admin({ action: "saveCustomer", name: "", company: "Example Boosters", email: "", phone: "555-0102" })).body.id;
  // A quote made, filled and sent by staff the way the Quotes page does it. Answers { id, number, token, link, send }.
  const quote = async ({ customerId = custId, title = "Spring polos", message = "", internalNote = "", expiresOn = "2099-12-31", items, email } = {}) => {
    const c = await admin({ action: "createEstimate", org: "club", customerId, title, message, internalNote, expiresOn });
    const s = await admin({ action: "saveEstimate", id: c.body.id, items: items || [{ kind: "custom", name: "Club banner", qty: 1, unitPrice: 40, taxable: true }] });
    const send = await admin({ action: "sendEstimate", id: c.body.id, ...(email ? { email } : {}) });
    return { id: c.body.id, number: c.body.number, token: tokenOf(send.body.link), link: send.body.link, send, saved: s };
  };
  const ok200 = (r) => r.status === 200 && r.body.status === "ok";

  ok("the test's own data: two customers, a shop with a 6% tax added on top, a polo with a 12-piece break and a cap",
    Number.isInteger(custId) && Number.isInteger(noMailCust) && d1.q("SELECT count(*) n FROM products")[0].n === 2);

  const linkIn = (m) => JSON.stringify(m || {});
  const invToken = (url) => (/[?&]invoice=([a-z0-9]+)$/.exec(String(url || "")) || [])[1] || "";

  console.log("=== A quote ===");
  const q = await quote();
  let r = await admin({ action: "sendEstimate", id: q.id });
  ok("sent again: the same link", r.body.status === "ok" && tokenOf(r.body.link) === q.token);
  r = await admin({ action: "sendEstimate", id: q.id, newLink: "yes" });
  ok("only a true newLink makes a new one", tokenOf(r.body.link) === q.token);
  mail.length = 0;
  r = await admin({ action: "sendEstimate", id: q.id, newLink: true });
  const fresh = tokenOf(r.body.link);
  ok("with newLink: a new 32-character link", r.body.status === "ok" && /^[0-9a-f]{32}$/.test(fresh) && fresh !== q.token && estRow(q.id).token === fresh);
  ok("…and that is the link emailed", linkIn(mail[mail.length - 1]).includes(fresh) && !linkIn(mail[mail.length - 1]).includes(q.token));
  ok("the old link no longer opens the quote", (await get(q.token)).status === 404);
  ok("…nor answers it", (await post({ token: q.token, action: "accept" })).status === 404 && estRow(q.id).status === "sent");
  ok("the new link opens it", ok200(await get(fresh)));
  ok("the history says a new link was made", JSON.parse(lastAudit("estimate.sent").detail).newLink === true);
  r = await admin({ action: "sendEstimate", id: q.id });
  ok("sending again after that keeps the new link", tokenOf(r.body.link) === fresh && JSON.parse(lastAudit("estimate.sent").detail).newLink === undefined);

  const first = await quote({ title: "First send" });
  const never = await admin({ action: "createEstimate", org: "club", customerId: custId, title: "Never sent" });
  await admin({ action: "saveEstimate", id: never.body.id, items: [{ kind: "custom", name: "Banner", qty: 1, unitPrice: 40 }] });
  r = await admin({ action: "sendEstimate", id: never.body.id, newLink: true });
  ok("on a first send newLink just makes the link", /^[0-9a-f]{32}$/.test(tokenOf(r.body.link)) && tokenOf(r.body.link) !== first.token);

  console.log("\n=== An invoice ===");
  const conv = await admin({ action: "convertEstimate", id: first.id });
  const orderId = conv.body.orderId;
  const send = (extra) => admin(Object.assign({ action: "sendInvoice", org: "club", orderId, email: "pat@example.com" }, extra || {}));
  const a = await send();
  const t1 = invToken(a.body.url);
  ok("an invoice is sent with a link", a.body.status === "ok" && /^[0-9a-f]{32}$/.test(t1));
  ok("sent again: the same link", invToken((await send()).body.url) === t1);
  mail.length = 0;
  const b = await send({ newLink: true });
  const t2 = invToken(b.body.url);
  ok("with newLink: a new link, and that is the one emailed", /^[0-9a-f]{32}$/.test(t2) && t2 !== t1 && linkIn(mail[mail.length - 1]).includes(t2) && !linkIn(mail[mail.length - 1]).includes(t1));
  ok("the old link finds no invoice; the new one finds this order's", !(await M.getOrderInvoice(d1, t1)) && (await M.getOrderInvoice(d1, t2)).orderId === orderId);
  ok("still one invoice for the order, counted as sent three times", d1.q("SELECT count(*) n FROM order_invoices")[0].n === 1 && d1.q("SELECT sendCount FROM order_invoices")[0].sendCount === 3);
  ok("the history says a new link was made", JSON.parse(lastAudit("order.invoice_sent").detail).newLink === true);

  console.log("\n=== The windows ===");
  const adminJs = read("public/admin.js"), quotesJs = read("public/admin-quotes.js");
  ok("Resend invoice offers a new link, only when an invoice was sent before and not on the desktop",
    /\$\{o\.invoice && !adminDesktop_\(\) \? `<label[^`]*id="siNewLink"/.test(adminJs));
  ok("…and sends newLink only when it is ticked", adminJs.includes("newLink: !!(fresh && fresh.checked)") && adminJs.includes("...(newLink ? { newLink: true } : {})"));
  ok("sending a quote again offers it too", /\$\{again \? `<label[^`]*id="qtSendNewLink"/.test(quotesJs) && quotesJs.includes("...(fresh && fresh.checked ? { newLink: true } : {})"));
})().catch((e) => { console.log("FAILED: " + (e && e.stack || e) + " false"); process.exit(1); });
