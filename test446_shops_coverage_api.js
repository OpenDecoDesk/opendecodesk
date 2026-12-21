process.env.TZ = "America/Chicago";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { shopOrigin, ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 10's server code where the other tests never go: the fallbacks and failures. The real db.js, email.js,
// orders.js, catalog.js and shipping.js on sql.js with every migration applied; a database wrapper makes chosen
// statements fail (or do nothing) to reach each path. Invented data only.
//   1. The Shop rate's view of a result from before phase 10 (no equipment list, people, home or total pay), the other
//      states' view of a setting without states, and the People table's "Linked user" list (no name, no rows, a failure).
//   2. The Ready for pickup email when the invoice link or the shop can't be read, when recording the send fails
//      (after the answer), and "Send the pickup email again" when the send time isn't recorded.
//   3. A shop's access code: the locked page's message cleared with null; a code saved without its set-at time still
//      unlocks the shop; the catalog's fallback to the cached shop when the fresh read fails (no message, no accent).
//   4. The catalog from a cached entry with no business, no sales tax setting, or odd other states.
//   5. Shipping rates for an invoice whose token can't be read: locked (fails closed).
//   6. A database failure saving the per-email switches or the sales tax isn't passed off as a refusal: it is thrown.
// The clock is fixed (Nov 20, 2026, noon in Chicago) and the business time zone is America/Chicago.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

const RealDate = Date;
let NOW = RealDate.parse("2026-11-20T18:00:00.000Z");
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};

const fetched = [];
global.fetch = async (url) => {
  fetched.push(String(url));
  if (String(url).includes("api.goshippo.com")) return { ok: true, status: 200, json: async () => ({ rates: [{ amount: "9.00", provider: "USPS", servicelevel: { name: "Ground" } }] }) };
  throw new Error("unexpected fetch " + url);
};
// The Cache API: nothing stored, except a "meta" entry the test chooses to serve (an entry built by an older release).
let cachedMeta = null, cachedBand = null;
global.caches = { default: { async match(key) {
  const k = String(key && key.url || key), data = k.endsWith("/meta") ? cachedMeta : k.endsWith("/shop/band") ? cachedBand : null;
  if (data) return { json: async () => JSON.parse(JSON.stringify(data)), headers: { get: () => null } };
  return undefined;
}, async put() {} } };
const logged = [];
const realError = console.error;
console.error = (...a) => logged.push(a.map(x => String(x && x.message || x)).join(" "));

const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const vendorCredentialsReady = () => false;\n" +
  "const smtpSend = async () => ({ ok: false, message: 'no smtp here' }); const decryptVendorCredentials = async () => null;\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitReserve = async () => ({ blocked: false }), rateLimitRelease = async () => {};\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[globalThis.__role446] || null, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do that here.' }, 403);\n" +
  "const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role446" }) + "\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersMod = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn { onRequestPost, convertEstimateToOrder_, shopRateView_, salesTaxStatesView_, shopRateUsers_ }; })();\n" +
  "const convertEstimateToOrder_ = (...a) => ordersMod.convertEstimateToOrder_(...a);\n" +
  "const catalogGet = (function(){\n" + strip(read("functions/api/catalog.js")) + "\nreturn onRequestGet; })();\n" +
  "const shippingPost = (function(){\n" + strip(read("functions/api/shipping.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi: ordersMod.onRequestPost, shopRateView_: ordersMod.shopRateView_, salesTaxStatesView_: ordersMod.salesTaxStatesView_, shopRateUsers_: ordersMod.shopRateUsers_,\n" +
  "  catalogGet, shippingPost, createProduct, publishShop, _resetCatalogCacheState, getPublicCatalogMeta, getPublicCatalogShop, computeShopRate, insertOrder, getOrderById,\n" +
  "  setBusinessProfile, setLocaleSettings, getEmailSettings, getSalesTaxSettings, setShipFromAddress, getOrgById };")();

process.on("unhandledRejection", (e) => { process.stdout.write("an unexpected failure " + String(e && e.stack) + "\n"); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { process.stdout.write("the test ran to its end: false\n"); process.exitCode = 1; } });

// A database whose chosen statements fail (`err`) or answer as the rule says (`first` / `all` / `run`).
const faulty = (d1, rules) => {
  const wrap = (s, rule) => ({ _sql: s._sql, _params: s._params,
    bind: (...p) => wrap((s.bind ? s.bind(...p) : s), rule),
    first: (c) => rule.first ? rule.first(s, c) : rule.err ? Promise.reject(new Error(rule.err)) : s.first(c),
    all: () => rule.all ? rule.all(s) : rule.err ? Promise.reject(new Error(rule.err)) : s.all(),
    run: () => rule.run ? rule.run(s) : rule.err ? Promise.reject(new Error(rule.err)) : s.run() });
  const db = Object.create(d1);
  db.prepare = (sql) => { const s = d1.prepare(sql); const rule = rules.find(r => r.re.test(sql)); return rule ? wrap(s, rule) : s; };
  return db;
};

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const mail = [];
  const SECRET = "test-signing-secret-for-446";
  const env = { DB: d1, SIGNING_SECRET: SECRET, TIMEZONE: "America/Chicago", SHIPPO_API_KEY: "shippo_test_x", EMAIL: { async send(m) { mail.push(m); } } };
  const withDb = (rules) => Object.assign({}, env, { DB: faulty(d1, rules) });
  const T = "2026-11-02T15:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, eyebrow, "desc", accent, createdAt, updatedAt, ready) VALUES
      ('club','club','Example Club','Spring gear','Gear.','#123456','${T}','${T}',1),
      ('band','band','Example Band','','Band gear.','','${T}','${T}',1);`);
  await L.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
  await L.setBusinessProfile(d1, { name: "Example Stitch Co", mailingAddress: "1 Example Way\nSpringfield, IL 62701", supportEmail: "help@example.com" });
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true, weightOz: 6 });
  await L.createProduct(d1, "band", { productId: "cap", type: "cap", name: "Band Cap", pricingMode: "flat", flatPrice: 15, visible: true, noDesignNeeded: true, noBlankNeeded: true, weightOz: 4 });
  await L.publishShop(d1, "club"); await L.publishShop(d1, "band");

  const reqOf = (url, body, { cookie = "", method = "POST" } = {}) => ({ url, method, json: async () => body, body: null, clone() { return this; },
    headers: { get: (n) => /^cookie$/i.test(n) ? cookie : /^cf-connecting-ip$/i.test(n) ? "203.0.113.7" : null } });
  const run = async (handler, url, body, opts = {}) => {
    const waits = [];
    const res = await handler({ env: opts.env || env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})), request: reqOf(url, body, opts) });
    await Promise.all(waits);
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch (e) { json = null; }
    return { status: res.status, body: json, text, cookie: res.headers.get("Set-Cookie"), cache: res.headers.get("Cache-Control") };
  };
  const admin = (body, opts = {}) => { globalThis.__role446 = opts.role || "admin"; return run(L.ordersApi, ADMIN_ORIGIN + "/api/orders", Object.assign({ key: "x" }, body), opts); };
  const shop = (sub, body, opts) => run(L.ordersApi, shopOrigin(sub) + "/api/orders", body, opts);
  const catalog = (sub, opts = {}) => { L._resetCatalogCacheState(); return run(L.catalogGet, shopOrigin(sub) + "/api/catalog", null, { ...opts, method: "GET" }); };
  const catalogWarm = (sub, opts = {}) => run(L.catalogGet, shopOrigin(sub) + "/api/catalog", null, { ...opts, method: "GET" });
  const sql = (q) => d1._raw.exec(q);
  const one = (q) => d1.q(q)[0];

  console.log("=== 1. The Shop rate and the other states, as the admin reads them ===");
  {
    const V = L.salesTaxStatesView_;
    ok("a sales tax setting with no other states (or none at all) shows an empty list", JSON.stringify(V(null)) === "[]" && JSON.stringify(V({})) === "[]" && JSON.stringify(V({ states: null })) === "[]");
    ok("…a listed state shows its rate in basis points and in percent", JSON.stringify(V({ states: [{ state: "OH", rateBps: 575 }] })) === JSON.stringify([{ state: "OH", rateBps: 575, ratePercent: 5.75 }]));

    const now = await L.computeShopRate(d1, { period: "year", ownerPayCents: 4000000, hoursPerWeek: 40, weeksPerYear: 50 }, { today: new Date("2026-11-20T12:00:00Z") });
    const full = L.shopRateView_(now);
    ok("(a result worked out today has the phase 10 parts: lists, a home office breakdown)", Array.isArray(full.equipmentItems) && Array.isArray(full.people) && full.home !== null && typeof full.home === "object");
    const older = { ...now, ownerPayCents: 5000000 };
    for (const k of ["equipmentItems", "people", "home", "homeOfficeCents", "totalPayCents"]) delete older[k];
    const v = L.shopRateView_(older);
    ok("a result from before phase 10 shows no equipment items and no people, not an error", JSON.stringify(v.equipmentItems) === "[]" && JSON.stringify(v.people) === "[]");
    ok("…no home office breakdown (null) and a home office of $0", v.home === null && v.homeOffice === 0);
    ok("…and its total pay is the owner's pay ($50,000)", v.totalPay === 50000 && v.ownerPay === 50000);
    ok("a result whose total pay is set shows that total, not the owner's pay", L.shopRateView_({ ...older, totalPayCents: 6000000 }).totalPay === 60000);

    const U = L.shopRateUsers_;
    sql(`INSERT INTO users (email, name, role, status, createdAt, updatedAt) VALUES
      ('pat@example.com','Pat Example','admin','active','${T}','${T}'),
      ('sam@example.com','   ','staff','active','${T}','${T}'),
      ('','','staff','active','${T}','${T}'),
      ('gone@example.com','Gone','staff','disabled','${T}','${T}');`);
    const users = await U(d1);
    ok("the Linked user list: active users only, by name; a user with no name shows the email, one with neither shows blank",
      users.length === 3 && users.some(u => u.name === "Pat Example") && users.some(u => u.name === "sam@example.com") && users.some(u => u.name === "")
      && !users.some(u => u.name === "Gone") && users.every(u => typeof u.id === "number"));
    ok("…a database that answers with no rows gives an empty list", JSON.stringify(await U({ prepare: () => ({ all: async () => ({}) }) })) === "[]");
    ok("…and one that fails gives an empty list, not an error", JSON.stringify(await U({ prepare: () => ({ all: async () => { throw new Error("D1 is busy"); } }) })) === "[]");
    const r = await admin({ action: "getShopRate" }, { env: withDb([{ re: /FROM users WHERE status = 'active'/, err: "D1 is busy" }]) });
    ok("the Shop rate still opens when the users can't be read, with no one to link", r.status === 200 && r.body.status === "ok" && JSON.stringify(r.body.shopRate.users) === "[]" && r.body.shopRate.rate !== undefined);
  }

  console.log("\n=== 2. The Ready for pickup email when something can't be read or written ===");
  {
    const PACKED = "2026-11-11T05:30:00.000Z";
    const place = async (orderId) => {
      await L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: T },
        [{ productId: "tee", name: "Club Tee", type: "shirt", size: "M", qty: 2, unitPrice: 20 }]);
      sql(`UPDATE orders SET manufacturedAt='2026-11-10T15:00:00.000Z', qaPackedAt='${PACKED}' WHERE orderId='${orderId}'`);
      sql(`INSERT INTO order_invoices (token, orderId, orgId, sentTo, sentAt) VALUES ('tok446${orderId.replace(/-/g, "").toLowerCase()}aaaaaaaa','${orderId}','club','pat@example.com','2026-11-03T00:00:00Z')`);
    };
    const sentTo = (orderId) => mail.filter(m => String(m.subject).includes(orderId));
    const stage = (orderId, e) => admin({ action: "setFulfillmentStage", org: "club", orderId, stage: "readyForPickup" }, { env: e });
    const resend = (orderId, e) => admin({ action: "resendEmail", org: "club", orderId, which: "readyForPickup" }, { env: e });

    await place("PU-1");
    let r = await stage("PU-1");
    ok("(with its invoice page readable, the pickup email links to it to pay online)", r.status === 200 && sentTo("PU-1").length === 1
      && sentTo("PU-1")[0].text.includes("Pay online: https://club." + ROOT + "/?invoice=tok446pu1aaaaaaaa"));

    await place("PU-2");
    r = await stage("PU-2", withDb([{ re: /SELECT token FROM order_invoices/, err: "D1 is busy" }]));
    let m = sentTo("PU-2")[0];
    ok("the invoice link can't be read: the email still goes out, asking for the amount with no pay-online link",
      r.status === 200 && !!m && m.text.includes("Please bring $40.00 when you pick it up.") && !/Pay online/.test(m.text + m.html));
    ok("…and its send is recorded", !!(await L.getOrderById(d1, "PU-2")).readyEmailAt);

    r = await resend("PU-2", withDb([{ re: /^SELECT \* FROM orgs WHERE orgId ?= ?\?$/, err: "D1 is busy" }]));
    m = sentTo("PU-2")[1];
    ok("the shop can't be read when sending again: the pay-online link uses the address the request came to",
      r.status === 200 && r.body.resent === "readyForPickup" && !!m && m.text.includes("Pay online: " + ADMIN_ORIGIN + "/?invoice=tok446pu2aaaaaaaa"));

    await place("PU-3");
    logged.length = 0;
    r = await stage("PU-3", withDb([{ re: /UPDATE orders SET readyEmailAt=/, err: "D1 is busy" }]));
    const o3 = await L.getOrderById(d1, "PU-3");
    ok("recording the send fails after the answer: the order is still marked ready, and the email went out",
      r.status === 200 && !!o3.readyForPickupAt && sentTo("PU-3").length === 1);
    ok("…no send time is kept, and the failure is logged for the order", o3.readyEmailAt === "" && logged.some(l => l.includes("Ready for pickup email failed for PU-3") && l.includes("D1 is busy")));

    r = await resend("PU-3", withDb([{ re: /UPDATE orders SET readyEmailAt=/, run: async () => ({ success: true, meta: { changes: 0 } }) }]));
    ok("sending again when the send time isn't recorded: sent, and the answer's send time is blank (not missing)",
      r.status === 200 && r.body.status === "ok" && r.body.readyEmailAt === "" && sentTo("PU-3").length === 2);
    r = await resend("PU-3");
    ok("…sending again normally records and answers the time", r.status === 200 && r.body.readyEmailAt === new Date(NOW).toISOString()
      && (await L.getOrderById(d1, "PU-3")).readyEmailAt === r.body.readyEmailAt);
  }

  console.log("\n=== 3. A shop's access code: the message, a code without its set-at time, the catalog's fallback ===");
  {
    const orgForm = (o) => Object.assign({ action: "updateOrg", orgId: "band", subdomain: "band", name: "Example Band", eyebrow: "", accent: "", desc: "Band gear.", ready: true }, o);
    let r = await admin(orgForm({ accessCode: "Go Band 2026", accessMessage: "Ask the director." }));
    ok("(the band's shop gets a code and a message)", r.status === 200 && one("SELECT accessMessage FROM orgs WHERE orgId='band'").accessMessage === "Ask the director.");
    r = await admin(orgForm({ accessMessage: null }));
    ok("the locked page's message sent as null clears it", r.status === 200 && !one("SELECT accessMessage FROM orgs WHERE orgId='band'").accessMessage
      && !!one("SELECT accessCodeHash FROM orgs WHERE orgId='band'").accessCodeHash);

    // A code saved with no set-at time (a row written by hand, or a half-finished write).
    sql("UPDATE orgs SET accessCodeSetAt = NULL, accent = '' WHERE orgId = 'band'");
    await L.publishShop(d1, "band");
    r = await catalog("band");
    ok("(the band's shop is locked)", r.body.status === "locked");
    r = await shop("band", { action: "unlockShop", orgId: "band", code: "go band 2026" });
    const jar = r.cookie ? r.cookie.split(";")[0] : "";
    ok("a code with no set-at time still unlocks with the right code, setting the cookie", r.status === 200 && r.body.ok === true && /^odd_shop_band=/.test(jar));
    r = await catalog("band", { cookie: jar });
    ok("…and that cookie opens the shop", r.body.status === "ok" && /Band Cap/.test(r.text));
    r = await shop("band", { action: "unlockShop", orgId: "band", code: "go band 2025" });
    ok("…a wrong code still doesn't", r.status === 200 && r.body.ok === false && !r.cookie);

    // The fresh read of the code fails: the cached shop's copy of the setting decides.
    r = await catalog("band");
    ok("(the shop and the settings are now cached)", r.body.status === "locked");
    logged.length = 0;
    const busy = withDb([{ re: /CASE WHEN accessCodeHash IS NOT NULL/, err: "D1 is busy" }]);
    r = await catalogWarm("band", { env: busy });
    ok("the fresh read of the code fails: the cached shop says it has a code, so it stays locked (and the failure is logged)",
      r.body.status === "locked" && r.cache === "private, no-store" && !/Band Cap/.test(r.text) && logged.some(l => /shop access read failed/.test(l)));
    ok("…the locked page has the shop's name, a blank message and eyebrow (none set) and the default accent",
      r.body.org.name === "Example Band" && r.body.org.accessMessage === "" && r.body.org.eyebrow === "" && r.body.org.accent === "#2563eb");
    r = await catalogWarm("band", { env: busy, cookie: jar });
    ok("…and the visitor's cookie (signed for no set-at time) still opens it", r.body.status === "ok" && /Band Cap/.test(r.text));
  }

  console.log("\n=== 4. The catalog from a cached entry built by an older release ===");
  {
    const meta = await L.getPublicCatalogMeta(d1);
    ok("(the real settings entry has a business and a sales tax setting)", !!meta.business && !!(meta.globalSettings && meta.globalSettings.salesTax));
    cachedMeta = JSON.parse(JSON.stringify(meta));
    delete cachedMeta.business;
    delete cachedMeta.globalSettings.salesTax;
    let r = await catalog("club");
    ok("no sales tax setting in it: the shop opens with no tax and no other states", r.body.status === "ok" && r.body.catalog.salesTaxRate === 0 && JSON.stringify(r.body.catalog.salesTaxStates) === "{}");
    ok("…and no business: an empty one, not an error", JSON.stringify(r.body.business) === "{}");
    r = await catalog("band");
    ok("a coded shop's locked page from it has an empty business too", r.body.status === "locked" && JSON.stringify(r.body.business) === "{}" && r.body.org.name === "Example Band");
    cachedMeta = JSON.parse(JSON.stringify(meta));
    delete cachedMeta.globalSettings;
    r = await catalog("club");
    ok("no settings at all in it: no tax and no other states", r.body.status === "ok" && r.body.catalog.salesTaxRate === 0 && JSON.stringify(r.body.catalog.salesTaxStates) === "{}");
    cachedMeta = JSON.parse(JSON.stringify(meta));
    cachedMeta.globalSettings.salesTax = { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive",
      states: [{ state: "", rateBps: 500 }, null, { state: "oh", rateBps: 575 }, { state: "OH" }, { state: "WI", rateBps: "lots" }, { state: "IN", rateBps: 700 }] };
    r = await catalog("club");
    ok("odd other states in it: only two-letter codes are kept, and a rate that isn't a number is 0%",
      r.body.status === "ok" && JSON.stringify(r.body.catalog.salesTaxStates) === JSON.stringify({ OH: 0, WI: 0, IN: 7 }) && r.body.catalog.salesTaxRate === 6.25);
    cachedMeta = null;
    // A shop entry built before the access code: the shop's own copy says coded, with no accent, eyebrow, message or set-at time.
    cachedBand = JSON.parse(JSON.stringify(await L.getPublicCatalogShop(d1, "band")));
    for (const k of ["accent", "eyebrow", "accessMessage", "accessCodeSetAt"]) delete cachedBand[k];
    cachedBand.accessCodeSet = true;
    L._resetCatalogCacheState();
    r = await catalogWarm("band", { env: withDb([{ re: /CASE WHEN accessCodeHash IS NOT NULL/, err: "D1 is busy" }]) });
    ok("a cached shop with no accent, eyebrow or message whose fresh code read fails: locked, with each of them blank",
      r.body.status === "locked" && r.body.org.name === "Example Band" && r.body.org.accent === "" && r.body.org.eyebrow === "" && r.body.org.accessMessage === "");
    cachedBand = null;
    r = await catalog("club");
    ok("(back on the real entry the shop has its business again)", r.body.status === "ok" && r.body.business && r.body.business.name === "Example Stitch Co");
  }

  console.log("\n=== 5. Shipping rates for an invoice whose token can't be read ===");
  {
    await L.setShipFromAddress(d1, { name: "Example Shop", street1: "1 Main St", city: "Chicago", state: "IL", zip: "60601", phone: "3125550100" }, "US");
    await L.insertOrder(d1, { orderId: "BAND-1", orgId: "band", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: T },
      [{ productId: "cap", name: "Band Cap", type: "cap", size: "", qty: 1, unitPrice: 15 }]);
    const token = "b1a2n3d4c5a6p7b8a9n0d1c2a3p4b5a6";
    sql(`INSERT INTO order_invoices (token, orderId, orgId, sentTo, message, allowDelivery, sentAt) VALUES ('${token}','BAND-1','band','pat@example.com','',1,'${new Date(NOW).toISOString()}')`);
    const quote = (e) => run(L.shippingPost, shopOrigin("band") + "/api/shipping", { zip: "60601", items: [{ productId: "cap", qty: 1 }], invoiceToken: token }, { env: e });
    fetched.length = 0;
    let r = await quote();
    ok("(the band's own invoice token opens its rates without the cookie)", r.status === 200 && Array.isArray(r.body.rates) && r.body.rates.length > 0);
    fetched.length = 0;
    r = await quote(withDb([{ re: /SELECT \* FROM order_invoices WHERE token=\?/, err: "D1 is busy" }]));
    ok("the invoice can't be read: the shop stays locked (403) and the carrier is never asked",
      r.status === 403 && r.body.status === "locked" && !fetched.some(u => u.includes("goshippo")));
  }

  console.log("\n=== 6. A database failure saving settings is thrown, not answered as a refusal ===");
  {
    const before = JSON.stringify(await L.getEmailSettings(d1));
    let threw = null;
    try { await admin({ action: "updateEmailSettings", emailSettings: { readyForPickup: false } }, { env: withDb([{ re: /VALUES \('emailSettings'/, err: "disk I/O error" }]) }); }
    catch (e) { threw = e; }
    ok("saving the per-email switches when the write fails: the error is thrown (a 500), not a 400 with its text", !!threw && threw.message === "disk I/O error");
    ok("…and nothing changed", JSON.stringify(await L.getEmailSettings(d1)) === before);
    let r = await admin({ action: "updateEmailSettings", emailSettings: { readyForPickup: "sometimes" } });
    ok("(a switch that isn't on or off is still a 400 refusal)", r.status === 400 && r.body.status === "error");

    const taxBefore = JSON.stringify(await L.getSalesTaxSettings(d1));
    threw = null;
    try { await admin({ action: "updateSalesTaxSettings", ratePercent: 6, jurisdiction: "IL", taxMode: "exclusive" }, { env: withDb([{ re: /VALUES \('salesTax'/, err: "disk I/O error" }]) }); }
    catch (e) { threw = e; }
    ok("saving the sales tax when the write fails: the error is thrown (a 500), not a 400", !!threw && threw.message === "disk I/O error");
    ok("…and the sales tax setting is unchanged", JSON.stringify(await L.getSalesTaxSettings(d1)) === taxBefore);
    r = await admin({ action: "updateSalesTaxSettings", ratePercent: 6, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IL", ratePercent: 5 }] });
    ok("(the home state listed as another state is still a 400 refusal, naming it)", r.status === 400 && /home state/.test(r.body.message));
  }

  finished = true;
  console.error = realError;
})().catch((e) => { process.stdout.write("an unexpected failure " + String(e && e.stack) + "\n"); process.exitCode = 1; });
