process.env.TZ = "America/Chicago";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { shopOrigin, ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 10, a shop with an access code (migrations/0123). The real db.js, orders.js, catalog.js, shipping.js,
// customer-design.js, invoice.js, estimate.js and rateLimit.js on sql.js, with every migration applied. Invented data.
//   1. The code's hash: HMAC under the signing secret, never the code; any case, runs of spaces collapsed; 6–64 characters.
//   2. Setting, replacing and removing it through createOrg / updateOrg: who may, every refusal, the audit rows (never
//      the code), the admin's answers and the published snapshot never carrying the hash.
//   3. unlockShop: wrong / right, the cookie and its signed token, host rules, the rate limit (failures only).
//   4. The token: expiry, forgery, another shop's, an old code's, removing and setting the same code again.
//   5. The catalog's locked answer: no products or prices, private no-store, no visitor's unlocked answer for another.
//   6. Every gated public action refused while locked, allowed with the cookie; token pages and the admin not gated.
//   7. A database that can't be read, and one from before migrations/0123.
// The clock (Date.now) is fixed by the test; nothing depends on this machine's date or zone.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

const realNow = Date.now;
let NOW = Date.parse("2026-11-20T18:00:00Z");   // the start of a 15-minute window
Date.now = () => NOW;

const fetched = [];
global.fetch = async (url, init) => {
  fetched.push(String(url));
  if (String(url).includes("api.goshippo.com")) return { ok: true, status: 200, json: async () => ({ rates: [{ amount: "9.00", provider: "USPS", servicelevel: { name: "Ground" } }] }) };
  throw new Error("unexpected fetch " + url);
};
global.caches = { default: { async match() { return undefined; }, async put() {} } };
const logged = [];
console.error = (...a) => logged.push(a.map(String).join(" "));

const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { return true; }\n";
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const { rateLimited, rateLimitCheck, rateLimitHit, rateLimitReserve, rateLimitRelease, rateLimitResponse } = (function(){\n" + strip(read("functions/_lib/rateLimit.js")) +
  "\nreturn { rateLimited, rateLimitCheck, rateLimitHit, rateLimitReserve, rateLimitRelease, rateLimitResponse }; })();\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[globalThis.__role437] || null, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do that here.' }, 403);\n" +
  "const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role437" }) + "\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersMod = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn { onRequestPost, convertEstimateToOrder_ }; })();\n" +
  "const convertEstimateToOrder_ = (...a) => ordersMod.convertEstimateToOrder_(...a);\n" +
  "const catalogGet = (function(){\n" + strip(read("functions/api/catalog.js")) + "\nreturn onRequestGet; })();\n" +
  "const shippingPost = (function(){\n" + strip(read("functions/api/shipping.js")) + "\nreturn onRequestPost; })();\n" +
  "const designPost = (function(){\n" + strip(read("functions/_lib/fileUpload.js")) + "\n" + strip(read("functions/_lib/imageInfo.js")) + "\n" +
  strip(read("functions/api/customer-design.js")) + "\nreturn onRequestPost; })();\n" +
  "const invoiceGet = (function(){\n" + strip(read("functions/api/invoice.js")) + "\nreturn onRequestGet; })();\n" +
  "const estimateGet = (function(){\n" + strip(read("functions/api/estimate.js")) + "\nreturn onRequestGet; })();\n" +
  "return { ordersApi: ordersMod.onRequestPost, catalogGet, shippingPost, designPost, invoiceGet, estimateGet, createProduct, publishShop, _resetCatalogCacheState,\n" +
  "  setOrgAccess, shopAccessCodeHash, checkShopAccessCode, normalizeShopAccessCode, shopAccessCookieName, signShopAccessToken, verifyShopAccessToken,\n" +
  "  shopAccessCookieHeader, readShopAccess, shopUnlocked_, shopAccessDenied, shopAccessLimits, shopAccessSameHex_, SHOP_LOCKED_MESSAGE, signPreviewToken,\n" +
  "  getOrgById, setShipFromAddress, setGlobalSettings, createEstimate };")();

process.on("unhandledRejection", (e) => { process.stdout.write("an unexpected failure " + String(e && e.stack) + "\n"); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { process.stdout.write("the test ran to its end: false\n"); process.exitCode = 1; } });

const freshDb = async (upTo) => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006" && (!upTo || f < upTo)).sort()) d1.execFile(read("migrations/" + f));
  return d1;
};
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const DAY = 24 * 3600 * 1000;
const T = "2026-11-02T15:00:00.000Z";

(async () => {
  const d1 = await freshDb();
  const SECRET = "test-signing-secret-for-437";
  const env = { DB: d1, SIGNING_SECRET: SECRET, TIME_ZONE: "America/Chicago", SHIPPO_API_KEY: "shippo_test_x" };
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, eyebrow, "desc", accent, createdAt, updatedAt, ready) VALUES
      ('club','club','Example Club','Spring gear','Gear.','#123456','${T}','${T}',1),
      ('band','band','Example Band','','Band gear.','#654321','${T}','${T}',1);`);
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Club Tee Secret", pricingMode: "flat", flatPrice: 23.45, visible: true, noDesignNeeded: true, noBlankNeeded: true, weightOz: 6 });
  await L.createProduct(d1, "club", { productId: "own", type: "shirt", name: "Own Design Tee", pricingMode: "flat", flatPrice: 30, visible: true, noDesignNeeded: true, noBlankNeeded: true, customDesign: true });
  await L.createProduct(d1, "band", { productId: "cap", type: "cap", name: "Band Cap", pricingMode: "flat", flatPrice: 15, visible: true, noDesignNeeded: true, noBlankNeeded: true });
  await L.publishShop(d1, "club"); await L.publishShop(d1, "band");

  // ---- the callers ----
  const collect = () => { const waits = []; return { waits, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})) }; };
  const reqOf = (url, body, { cookie = "", ip = "203.0.113.7", method = "POST" } = {}) => ({ url, method, json: async () => body, body: null,
    headers: { get: (n) => /^cookie$/i.test(n) ? cookie : /^cf-connecting-ip$/i.test(n) ? ip : null } });
  const run = async (handler, url, body, opts = {}) => {
    const c = collect();
    const res = await handler({ env: opts.env || env, waitUntil: c.waitUntil, request: reqOf(url, body, opts) });
    await Promise.all(c.waits);
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch (e) { json = null; }
    return { status: res.status, body: json, text, cookie: res.headers.get("Set-Cookie"), cache: res.headers.get("Cache-Control") };
  };
  globalThis.__role437 = "admin";
  const admin = (body, role = "admin") => { globalThis.__role437 = role; return run(L.ordersApi, ADMIN_ORIGIN + "/api/orders", Object.assign({ key: "x" }, body)); };
  const shop = (sub, body, opts) => run(L.ordersApi, shopOrigin(sub) + "/api/orders", body, opts);
  const catalog = (sub, opts = {}) => { L._resetCatalogCacheState(); return run(L.catalogGet, shopOrigin(sub) + "/api/catalog" + (opts.query || ""), null, { ...opts, method: "GET" }); };
  const catalogWarm = (sub, opts = {}) => run(L.catalogGet, shopOrigin(sub) + "/api/catalog", null, { ...opts, method: "GET" });
  const unlock = (sub, code, opts) => shop(sub, { action: "unlockShop", orgId: sub, code }, opts);
  const jarOf = (r) => r.cookie ? r.cookie.split(";")[0] : "";
  const hashOf = (id) => d1.q("SELECT accessCodeHash FROM orgs WHERE orgId = ?", id)[0].accessCodeHash;
  const setAtOf = (id) => d1.q("SELECT accessCodeSetAt FROM orgs WHERE orgId = ?", id)[0].accessCodeSetAt;
  const auditRows = (action) => d1.q("SELECT action, detail FROM audit_log WHERE action LIKE ? ORDER BY id", action);
  const orgForm = (o) => Object.assign({ action: "updateOrg", orgId: "club", subdomain: "club", name: "Example Club", eyebrow: "Spring gear", accent: "#123456", desc: "Gear.", ready: true }, o);

  console.log("=== 1. The code's hash ===");
  {
    const h = await L.shopAccessCodeHash(env, "club", "Lions 2026");
    ok("a code is kept as a 64-character hex HMAC, never as the code", /^[0-9a-f]{64}$/.test(h) && !h.includes("lions"));
    ok("the same code in any case and with extra spaces gives the same hash", h === await L.shopAccessCodeHash(env, "club", "  LIONS    2026 ") && h === await L.shopAccessCodeHash(env, "club", "lions\t2026"));
    ok("a different code gives a different hash", h !== await L.shopAccessCodeHash(env, "club", "Lions 2027"));
    ok("the same code for another shop gives a different hash", h !== await L.shopAccessCodeHash(env, "band", "Lions 2026"));
    ok("another signing secret gives a different hash", h !== await L.shopAccessCodeHash({ SIGNING_SECRET: "another-secret" }, "club", "Lions 2026"));
    ok("the older QUOTE_SIGNING_SECRET is used when SIGNING_SECRET isn't set", h === await L.shopAccessCodeHash({ QUOTE_SIGNING_SECRET: SECRET }, "club", "Lions 2026"));
    ok("with no signing secret, no shop or no code there is no hash", await L.shopAccessCodeHash({}, "club", "Lions 2026") === "" &&
      await L.shopAccessCodeHash(env, "", "Lions 2026") === "" && await L.shopAccessCodeHash(env, "club", "   ") === "");
    ok("tidying a code: trimmed, runs of spaces made one, lower case", L.normalizeShopAccessCode("  Go   Team\n2026 ") === "go team 2026" && L.normalizeShopAccessCode(null) === "");
    ok("the limits: 6 to 64 characters, a message up to 300", JSON.stringify(L.shopAccessLimits()) === JSON.stringify({ codeMin: 6, codeMax: 64, messageMax: 300 }));
    ok("checking a code: the right one in any case passes", await L.checkShopAccessCode(env, "club", "lions 2026", h) && await L.checkShopAccessCode(env, "club", "LIONS 2026", h));
    ok("…a wrong one, another shop's, or a stored value that isn't a hash fails", !(await L.checkShopAccessCode(env, "club", "lions 2025", h)) &&
      !(await L.checkShopAccessCode(env, "band", "lions 2026", h)) && !(await L.checkShopAccessCode(env, "club", "lions 2026", "lions 2026")) &&
      !(await L.checkShopAccessCode(env, "club", "lions 2026", null)) && !(await L.checkShopAccessCode(env, "club", "lions 2026", h.toUpperCase())));
    const same = L.shopAccessSameHex_;
    ok("the compare looks at every character (constant time): equal strings only, never empty or of different lengths",
      same("ab12", "ab12") && !same("ab12", "ab13") && !same("ab12", "ab123") && !same("", "") && !same(null, null) && !same("ab12", undefined));
    const src = read("functions/_lib/db.js");
    const checkFn = src.slice(src.indexOf("export async function checkShopAccessCode"), src.indexOf("export function shopAccessCookieName"));
    const verifyFn = src.slice(src.indexOf("export async function verifyShopAccessToken"), src.indexOf("export function shopAccessCookieHeader"));
    ok("the code and the token are both compared with that constant-time compare, not ===", /shopAccessSameHex_\(/.test(checkFn) && /shopAccessSameHex_\(/.test(verifyFn) && !/===\s*hash/.test(checkFn));
  }

  console.log("\n=== 2. Setting, replacing and removing the code ===");
  {
    ok("(a new shop has no code)", hashOf("club") === null && (await L.getOrgById(d1, "club")).accessCodeSet === false);
    let r = await admin(orgForm({ accessCode: "abc" }));
    ok("a code of 3 characters is refused (400), saying 6 to 64", r.status === 400 && r.body.message === "The access code needs 6 to 64 characters." && hashOf("club") === null);
    r = await admin(orgForm({ accessCode: "x".repeat(65) }));
    ok("a code of 65 characters is refused the same way", r.status === 400 && /6 to 64/.test(r.body.message) && hashOf("club") === null);
    r = await admin(orgForm({ accessCode: "  a    b  " }));
    ok("spaces don't count toward the length once tidied (\"a b\" is 3): refused", r.status === 400 && hashOf("club") === null);
    r = await admin(orgForm({ accessCode: 12345 }));
    ok("a code that isn't text is refused: The access code isn't valid.", r.status === 400 && r.body.message === "The access code isn't valid.");
    r = await admin(orgForm({ accessMessage: "x".repeat(301) }));
    ok("a locked-page message over 300 characters is refused", r.status === 400 && r.body.message === "The locked page's message can be up to 300 characters.");
    r = await admin(orgForm({ accessMessage: { text: "hi" } }));
    ok("a message that isn't text is refused", r.status === 400 && r.body.message === "The locked page's message isn't valid.");
    r = await admin(orgForm({ name: "Renamed Club", accessCode: "no" }));
    ok("a refused code leaves the whole form unsaved (the name too)", r.status === 400 && (await L.getOrgById(d1, "club")).name === "Example Club");
    r = await run(L.ordersApi, ADMIN_ORIGIN + "/api/orders", orgForm({ key: "x", accessCode: "Lions 2026" }), { env: { DB: d1 } });
    ok("without a signing secret a code can't be set: 400, naming SIGNING_SECRET", r.status === 400 && /SIGNING_SECRET/.test(r.body.message) && hashOf("club") === null);

    for (const role of ["staff", "production"]) {
      r = await admin(orgForm({ accessCode: "Lions 2026" }), role);
      ok(`${role === "staff" ? "Back office" : "Production"} can't set a code (403), and nothing is stored`, r.status === 403 && hashOf("club") === null);
    }
    ok("(the role tables agree: Manager is the lowest role that may change a shop)", roles.lowest("updateOrg") === "manager" && roles.lowest("createOrg") === "manager");

    const before = auditRows("shop.access_code%").length;
    r = await admin(orgForm({ accessCode: "  Lions   2026 ", accessMessage: "  Ask   your coach\nfor the code. " }), "manager");
    ok("a Manager sets a code: saved as its hash, never as typed", r.status === 200 && hashOf("club") === await L.shopAccessCodeHash(env, "club", "lions 2026"));
    ok("…the moment it was set is stamped", /^\d{4}-\d{2}-\d{2}T/.test(setAtOf("club") || ""));
    ok("…the message is kept with its spaces tidied", d1.q("SELECT accessMessage FROM orgs WHERE orgId='club'")[0].accessMessage === "Ask your coach for the code.");
    const setRows = auditRows("shop.access_code%").slice(before);
    ok("…the audit log says a code was set, with nothing about the code", setRows.length === 1 && setRows[0].action === "shop.access_code_set" && setRows[0].detail === "{}");
    const allAudit = JSON.stringify(d1.q("SELECT * FROM audit_log"));
    ok("…no audit row holds the code or its hash", !/lions/i.test(allAudit) && !allAudit.includes(hashOf("club")));
    const msgRow = d1.q("SELECT detail FROM audit_log WHERE action='org.updated' ORDER BY id DESC LIMIT 1")[0];
    ok("…the message change is in the shop's usual change row", !!msgRow && /accessMessage/.test(msgRow.detail));

    const org = await L.getOrgById(d1, "club");
    ok("the shop as the admin reads it: a code is set, when, and the message — never the hash", org.accessCodeSet === true && org.accessCodeSetAt === setAtOf("club") &&
      org.accessMessage === "Ask your coach for the code." && !("accessCodeHash" in org));
    const list = await admin({ action: "listOrgsAdmin" });
    const listed = (list.body.orgs || []).find(o => o.orgId === "club");
    ok("the shop list the form uses says the same, and nowhere in it is the hash", list.status === 200 && listed && listed.accessCodeSet === true && !list.text.includes(hashOf("club")) && !/accessCodeHash/.test(list.text));

    const setAt1 = setAtOf("club"), hash1 = hashOf("club");
    r = await admin(orgForm({ eyebrow: "Spring gear" }));
    ok("saving the form without the code field keeps the code and its time", r.status === 200 && hashOf("club") === hash1 && setAtOf("club") === setAt1);
    r = await admin(orgForm({ accessMessage: undefined }));
    ok("…and without the message keeps the message", d1.q("SELECT accessMessage FROM orgs WHERE orgId='club'")[0].accessMessage === "Ask your coach for the code.");

    await L.publishShop(d1, "club");
    const snap = d1.q("SELECT json FROM catalog_snapshots WHERE orgId='club'")[0].json;
    ok("Publish never copies the hash into the shop's snapshot", !snap.includes(hash1) && /"accessCodeHash":null/.test(snap));

    // Remove, then remove again (nothing to remove), then set on a new shop.
    const n = auditRows("shop.access_code%").length;
    r = await admin(orgForm({ accessCode: "" }));
    ok("an empty code removes it: no hash, no time", r.status === 200 && hashOf("club") === null && setAtOf("club") === null && (await L.getOrgById(d1, "club")).accessCodeSet === false);
    ok("…audited as removed, with nothing else", JSON.stringify(auditRows("shop.access_code%").slice(n).map(x => [x.action, x.detail])) === JSON.stringify([["shop.access_code_removed", "{}"]]));
    r = await admin(orgForm({ accessCode: null }));
    ok("removing it again (null) is fine, and isn't audited a second time", r.status === 200 && auditRows("shop.access_code%").length === n + 1);

    r = await admin({ action: "createOrg", orgId: "school", subdomain: "school", name: "Example School District", accent: "#224466", accessCode: "Go Owls", accessMessage: "Ask the office." });
    ok("a new shop can be made with a code (createOrg)", r.status === 200 && hashOf("school") === await L.shopAccessCodeHash(env, "school", "go owls") &&
      d1.q("SELECT accessMessage FROM orgs WHERE orgId='school'")[0].accessMessage === "Ask the office.");
    ok("…audited as set", auditRows("shop.access_code_set").length === 2);
    r = await admin({ action: "createOrg", orgId: "plain", subdomain: "plain", name: "Example Plain Shop", accessCode: "" });
    ok("a new shop sent an empty code has none, and nothing is audited for it", r.status === 200 && hashOf("plain") === null && auditRows("shop.access_code_removed").length === 1);
    r = await admin({ action: "createOrg", orgId: "short", subdomain: "short", name: "Example Short", accessCode: "abc" });
    ok("createOrg refuses a short code before making the shop", r.status === 400 && d1.q("SELECT COUNT(*) AS n FROM orgs WHERE orgId='short'")[0].n === 0);
    r = await admin({ action: "createOrg", orgId: "noperm", subdomain: "noperm", name: "Example No", accessCode: "Go Owls" }, "staff");
    ok("Back office can't make a shop with a code", r.status === 403 && d1.q("SELECT COUNT(*) AS n FROM orgs WHERE orgId='noperm'")[0].n === 0);
    globalThis.__role437 = "admin";

    r = await admin(orgForm({ accessCode: "Lions 2026" }));
    ok("(the club's code is set again by an Admin)", r.status === 200 && !!hashOf("club"));
  }

  console.log("\n=== 3. unlockShop ===");
  let jar = "";
  {
    let r = await unlock("club", "Lions 2025");
    ok("a wrong code: 200, ok false, one sentence, no cookie", r.status === 200 && r.body.ok === false && r.body.message === "That code isn't right." && !r.cookie);
    r = await unlock("club", "");
    ok("no code at all is just wrong", r.status === 200 && r.body.ok === false && !r.cookie);
    r = await unlock("club", { code: "Lions 2026" });
    ok("a code that isn't text is wrong", r.status === 200 && r.body.ok === false && !r.cookie);
    r = await unlock("club", "x".repeat(201));
    ok("a code over 200 characters is wrong without being hashed", r.status === 200 && r.body.ok === false);
    r = await unlock("club", "  LIONS   2026 ");
    ok("the right code, in any case and spacing: ok true", r.status === 200 && r.body.ok === true && r.body.status === "ok");
    ok("…and the answer is never stored (no-store)", r.cache === "no-store");
    const parts = (r.cookie || "").split(";").map(s => s.trim());
    ok("the cookie is odd_shop_club", /^odd_shop_club=/.test(parts[0] || ""));
    ok("…Path=/, HttpOnly, Secure, SameSite=Lax, for 30 days", parts.includes("Path=/") && parts.includes("HttpOnly") && parts.includes("Secure") && parts.includes("SameSite=Lax") && parts.includes("Max-Age=2592000"));
    const token = (parts[0] || "").split("=")[1] || "";
    const m = /^(\d+)\.([0-9a-f]{64})$/.exec(token);
    ok("its value is an expiry 30 days from now and a signature", !!m && Number(m[1]) === Math.floor(NOW / 1000) + 30 * 24 * 3600);
    ok("…signed over the shop, the code's set time and the expiry", !!m && await L.verifyShopAccessToken(env, "club", setAtOf("club"), token) && !(await L.verifyShopAccessToken(env, "club", "2020-01-01T00:00:00.000Z", token)));
    ok("…holding neither the code nor its hash", !/lions/i.test(r.cookie) && !r.cookie.includes(hashOf("club")) && !r.text.includes(hashOf("club")));
    jar = parts[0];

    r = await unlock("band", "anything");
    ok("a shop without a code answers ok true, with no cookie (nothing to open)", r.status === 200 && r.body.ok === true && !r.cookie);
    r = await run(L.ordersApi, "https://" + ROOT + "/api/orders", { action: "unlockShop", orgId: "club", code: "Lions 2026" });
    ok("from the bare domain: refused (403), no cookie", r.status === 403 && r.body.message === "Orders are placed from a shop's own page." && !r.cookie);
    r = await admin({ action: "unlockShop", orgId: "club", code: "Lions 2026" });
    ok("from the admin address: refused (403)", r.status === 403 && !r.cookie);
    r = await run(L.ordersApi, "http://localhost:8788/api/orders", { action: "unlockShop", orgId: "club", code: "Lions 2026" });
    ok("on this computer (localhost) the shop is named in the request; the cookie keeps Secure", r.status === 200 && r.body.ok === true && /; Secure;/.test(r.cookie || ""));
    r = await run(L.ordersApi, "http://localhost:8788/api/orders", { action: "unlockShop", code: "Lions 2026" });
    ok("…with no shop named: 400 Unknown org", r.status === 400 && r.body.message === "That shop wasn't found.");
    r = await run(L.ordersApi, "http://localhost:8788/api/orders", { action: "unlockShop", orgId: "nowhere", code: "Lions 2026" });
    ok("…with a shop that doesn't exist: 404 Unknown org", r.status === 404 && r.body.message === "That shop wasn't found.");
    r = await run(L.ordersApi, "http://localhost:8788/api/orders", { action: "unlockShop", orgId: "x".repeat(101), code: "Lions 2026" });
    ok("…with a shop id over 100 characters: 400", r.status === 400);

    const plain = L.shopAccessCookieHeader("club", "1.ab", { url: "http://192.168.1.20:8788/" });
    ok("a plain-http address on the shop's own network gets the cookie without Secure (else it would never come back)", !/Secure/.test(plain) && /HttpOnly/.test(plain) && /SameSite=Lax/.test(plain));
    ok("https, localhost on http, or no address at all: Secure", /Secure/.test(L.shopAccessCookieHeader("club", "1.ab", { url: "https://club.example.com/" })) &&
      /Secure/.test(L.shopAccessCookieHeader("club", "1.ab", { url: "http://127.0.0.1:8788/" })) && /Secure/.test(L.shopAccessCookieHeader("club", "1.ab", {})));
    ok("a shop id with odd characters makes a safe cookie name", L.shopAccessCookieName("a.b c") === "odd_shop_a_b_c" && L.shopAccessCookieName(null) === "odd_shop_");
  }

  console.log("\n=== 3b. Wrong codes are rate limited; right ones aren't counted ===");
  {
    NOW = Date.parse("2026-11-20T19:00:00Z");
    const ip = "198.51.100.9";
    const count = () => (d1.q("SELECT SUM(count) AS n FROM rate_limits WHERE key LIKE 'rl:shop_unlock_club:198.51.100.9:%'")[0].n) || 0;
    for (let i = 0; i < 9; i++) await unlock("club", "wrong " + i, { ip });
    let r;
    for (let i = 0; i < 4; i++) r = await unlock("club", "Lions 2026", { ip });
    ok("nine wrong codes and four right ones count nine (the right ones don't count)", count() === 9 && r.body.ok === true);
    r = await unlock("club", "wrong 10", { ip });
    ok("the tenth wrong code is still answered", r.status === 200 && r.body.ok === false && count() === 10);
    r = await unlock("club", "Lions 2026", { ip });
    ok("then even the right code is refused: 429, no cookie", r.status === 429 && !r.cookie);
    r = await unlock("club", "Lions 2026", { ip: "198.51.100.10" });
    ok("…for that address only: another address still opens the shop", r.status === 200 && r.body.ok === true);
    r = await unlock("school", "Go Owls", { ip });
    ok("…and for that shop only: the same address opens another coded shop", r.status === 200 && r.body.ok === true);
    NOW += 14 * 60 * 1000;
    r = await unlock("club", "Lions 2026", { ip });
    ok("14 minutes later it is still refused", r.status === 429);
    NOW += 60 * 1000;
    r = await unlock("club", "Lions 2026", { ip });
    ok("after the 15-minute window the right code works again", r.status === 200 && r.body.ok === true && !!r.cookie);
    NOW = Date.parse("2026-11-20T18:00:00Z");
  }

  console.log("\n=== 4. The unlock token ===");
  {
    const setAt = setAtOf("club");
    const token = jar.split("=")[1];
    ok("a good token for the code as it is now opens the shop", await L.shopUnlocked_(reqOf("x", null, { cookie: jar }), env, await L.readShopAccess(env, "club")));
    ok("…found among other cookies", await L.shopUnlocked_(reqOf("x", null, { cookie: "theme=dark; " + jar + "; other=1" }), env, await L.readShopAccess(env, "club")));
    ok("no cookie, or a cookie for another name, doesn't", !(await L.shopUnlocked_(reqOf("x", null), env, await L.readShopAccess(env, "club"))) &&
      !(await L.shopUnlocked_(reqOf("x", null, { cookie: "xodd_shop_club=" + token }), env, await L.readShopAccess(env, "club"))));
    ok("a shop with no code is open to anyone", await L.shopUnlocked_(reqOf("x", null), env, await L.readShopAccess(env, "band")) && await L.shopUnlocked_(reqOf("x", null), env, null));
    const flip = (s) => s.slice(0, -1) + (s.slice(-1) === "0" ? "1" : "0");
    ok("a token with its signature changed is refused", !(await L.verifyShopAccessToken(env, "club", setAt, flip(token))));
    const [exp, mac] = token.split(".");
    ok("a token with a later expiry under the old signature is refused", !(await L.verifyShopAccessToken(env, "club", setAt, (Number(exp) + 999) + "." + mac)));
    ok("a token in the wrong shape is refused", !(await L.verifyShopAccessToken(env, "club", setAt, "")) && !(await L.verifyShopAccessToken(env, "club", setAt, mac)) &&
      !(await L.verifyShopAccessToken(env, "club", setAt, exp + "." + mac.toUpperCase())) && !(await L.verifyShopAccessToken(env, "club", setAt, null)));
    ok("a token made under another signing secret is refused", !(await L.verifyShopAccessToken(env, "club", setAt, await L.signShopAccessToken({ SIGNING_SECRET: "another-secret" }, "club", setAt))));
    ok("with no signing secret nothing is signed or accepted", await L.signShopAccessToken({}, "club", setAt) === null && !(await L.verifyShopAccessToken({}, "club", setAt, token)));
    ok("another shop's token, even under this shop's cookie name, is refused", !(await L.verifyShopAccessToken(env, "club", setAt, await L.signShopAccessToken(env, "school", setAt))));
    const schoolJar = jarOf(await unlock("school", "Go Owls"));
    ok("a cookie for the school shop doesn't open the club", !!schoolJar && (await shop("club", { action: "checkDiscountCode", orgId: "club", code: "NONE" }, { cookie: schoolJar })).status === 403);
    NOW += 29 * DAY;
    ok("29 days on, the cookie still opens the shop", await L.verifyShopAccessToken(env, "club", setAt, token) && (await catalog("club", { cookie: jar })).body.status === "ok");
    NOW += 2 * DAY;
    ok("31 days on it has run out: the shop is locked again", !(await L.verifyShopAccessToken(env, "club", setAt, token)) && (await catalog("club", { cookie: jar })).body.status === "locked");
    NOW = Date.parse("2026-11-20T18:00:00Z");

    // Changing the code locks everyone out; removing it opens the shop; setting the same code again needs a new unlock.
    await pause(5);
    let r = await admin(orgForm({ accessCode: "Tigers 2027" }));
    ok("the owner changes the code: the old cookie no longer opens the shop", r.status === 200 && setAtOf("club") !== setAt && (await catalog("club", { cookie: jar })).body.status === "locked");
    ok("…and the old code is wrong now", (await unlock("club", "Lions 2026")).body.ok === false);
    const jar2 = jarOf(await unlock("club", "tigers 2027"));
    ok("the new code opens it", !!jar2 && (await catalog("club", { cookie: jar2 })).body.status === "ok");
    await pause(5);
    r = await admin(orgForm({ accessCode: "" }));
    ok("the code removed: the shop is open to everyone, cookie or not", r.status === 200 && (await catalog("club")).body.status === "ok");
    await pause(5);
    r = await admin(orgForm({ accessCode: "Tigers 2027" }));
    ok("the same code set again: the earlier unlock still doesn't count (a new set time)", r.status === 200 && (await catalog("club", { cookie: jar2 })).body.status === "locked");
    jar = jarOf(await unlock("club", "Tigers 2027"));
    ok("(unlocked again with it)", !!jar && (await catalog("club", { cookie: jar })).body.status === "ok");
  }

  console.log("\n=== 5. The catalog of a coded shop ===");
  {
    let r = await catalog("club");
    ok("without the cookie: 200, status locked", r.status === 200 && r.body.status === "locked" && r.body.orgId === "club");
    ok("…the shop's name, eyebrow, colour and message only", JSON.stringify(r.body.org) === JSON.stringify({ orgId: "club", name: "Example Club", eyebrow: "Spring gear", accent: "#123456", accessMessage: "Ask your coach for the code." }));
    ok("…no products and no prices anywhere in the answer", !("catalog" in r.body) && !/Club Tee Secret|Own Design Tee|23\.45|"products"/.test(r.text));
    ok("…never the hash or the set time", !r.text.includes(hashOf("club")) && !r.text.includes(setAtOf("club")));
    ok("…with what the page needs around it (business, country, features)", "business" in r.body && "country" in r.body && "features" in r.body);
    ok("…and Cache-Control: private, no-store", r.cache === "private, no-store");
    r = await catalogWarm("club", { cookie: jar });
    ok("with the cookie: the whole shop, its products and prices", r.body.status === "ok" && /Club Tee Secret/.test(r.text) && /23\.45/.test(r.text));
    ok("…and that answer is private, no-store too", r.cache === "private, no-store");
    r = await catalogWarm("club");
    ok("a visitor without the cookie right after (the shop's cache warm) still gets the locked answer", r.body.status === "locked" && !/Club Tee Secret/.test(r.text));
    r = await catalogWarm("club", { cookie: "odd_shop_club=garbage" });
    ok("…as does one with a made-up cookie", r.body.status === "locked");
    r = await catalog("band");
    ok("a shop without a code is cached as before (not private, no-store)", r.body.status === "ok" && r.cache !== "private, no-store");
    d1._raw.exec("UPDATE orgs SET accessMessage = '" + "m".repeat(320) + "' WHERE orgId = 'club'");
    r = await catalog("club");
    ok("a longer stored message is cut to 300 characters", r.body.org.accessMessage.length === 300);
    d1._raw.exec("UPDATE orgs SET accessMessage = 'Ask your coach for the code.' WHERE orgId = 'club'");
    const preview = await L.signPreviewToken(env, "club");
    r = await catalog("club", { query: "?preview=" + preview });
    ok("the admin's draft preview isn't asked for the code", r.body.status === "ok" && r.body.preview === true && /Club Tee Secret/.test(r.text));
    r = await catalog("club", { query: "?preview=123456789." + "0".repeat(64) });
    ok("…a made-up preview token is: locked", r.body.status === "locked");
    r = await run(L.catalogGet, "https://" + ROOT + "/api/catalog?org=club", null, { method: "GET" });
    ok("the bare domain lists no shops and names no coded shop", r.body.status === "error" && !/Example Club/.test(r.text));
  }

  console.log("\n=== 6. Every public action for the shop, locked and unlocked ===");
  {
    const LOCKED = { status: "locked", message: "This shop needs its access code." };
    const isLocked = (r) => r.status === 403 && JSON.stringify(r.body) === JSON.stringify(LOCKED) && r.cache === "private, no-store";
    ok("the locked message", L.SHOP_LOCKED_MESSAGE === "This shop needs its access code.");
    const order = (orderId) => ({ orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", items: [{ productId: "tee", size: "", qty: 2 }] });
    // [what, request, the usual answer once the shop is open]
    const actions = [
      ["placing an order", order("ACC-1"), (r) => r.status === 200 && r.body.status === "ok" && !!r.body.checkoutToken],
      ["checking a discount code", { action: "checkDiscountCode", orgId: "club", code: "SHIPFREE", contact: "pat@example.com" }, (r) => r.status === 400 && r.body.message === "Add something to your cart first."],
      ["checking a gift card", { action: "checkGiftCard", orgId: "club", code: "GC-0000-0000" }, (r) => r.status === 200 && r.body.ok === false && r.body.message === "That gift card number isn't right."],
      ["checking Net 30", { action: "checkNet30", orgId: "club", contact: "pat@example.com" }, (r) => r.status === 200 && r.body.status === "ok" && r.body.ok === false],
      ["the ship-date estimate", { action: "estimateShipDate", orgId: "club", items: [{ productId: "tee", qty: 1 }] }, (r) => r.status === 200 && r.body.status === "ok" && r.body.ok === false],
      ["buying a gift card", { action: "buyGiftCard", orgId: "club", amount: 25, buyerName: "Pat Example", buyerEmail: "pat@example.com" }, (r) => r.status === 400 && r.body.message === "Gift cards aren't sold online right now."],
    ];
    for (const [what, body, usual] of actions) {
      const before = d1.q("SELECT COUNT(*) AS n FROM orders")[0].n;
      const r = await shop("club", body);
      ok(`${what}, without the cookie: 403 locked, private no-store`, isLocked(r) && d1.q("SELECT COUNT(*) AS n FROM orders")[0].n === before);
      const r2 = await shop("club", body, { cookie: "odd_shop_club=" + "9".repeat(10) + "." + "a".repeat(64) });
      ok(`${what}, with a forged cookie: locked too`, isLocked(r2));
      const r3 = await shop("club", body.orderId ? { ...body, orderId: body.orderId + "-OK" } : body, { cookie: jar });
      ok(`${what}, with the cookie: answered as usual (${r3.status}), not locked`, !!r3.body && usual(r3));
    }
    ok("with the cookie the order is really placed", d1.q("SELECT COUNT(*) AS n FROM orders WHERE orderId='ACC-1-OK' AND orgId='club'")[0].n === 1);
    const band = await shop("band", { ...order("ACC-2"), orgId: "band", items: [{ productId: "cap", size: "", qty: 1 }] });
    ok("a shop without a code takes orders without any cookie", band.status === 200 && band.body.status === "ok" && d1.q("SELECT COUNT(*) AS n FROM orders WHERE orderId='ACC-2'")[0].n === 1);

    let r = await admin({ action: "checkGiftCard", code: "GC-0000-0000" });
    ok("the admin's own gift card check isn't gated", r.body && r.body.status !== "locked");

    // /api/shipping
    await L.setShipFromAddress(d1, { name: "Example Shop", street1: "1 Main St", city: "Chicago", state: "IL", zip: "60601", phone: "3125550100" }, "US");
    const quote = (opts, extra) => run(L.shippingPost, shopOrigin("club") + "/api/shipping", Object.assign({ zip: "60601", items: [{ productId: "tee", qty: 1 }] }, extra), opts);
    fetched.length = 0;
    r = await quote({});
    ok("shipping rates without the cookie: 403 locked, and the carrier is never asked", isLocked(r) && !fetched.some(u => u.includes("goshippo")));
    r = await quote({ cookie: jar });
    ok("shipping rates with the cookie: the carrier is asked and rates come back", r.status === 200 && fetched.some(u => u.includes("goshippo")) && Array.isArray(r.body.rates) && r.body.rates.length > 0);
    const token = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
    d1._raw.exec(`INSERT INTO order_invoices (token, orderId, orgId, sentTo, message, allowDelivery, sentAt) VALUES ('${token}','ACC-1-OK','club','pat@example.com','',1,'${new Date(realNow()).toISOString()}');`);
    r = await quote({}, { invoiceToken: token });
    ok("shipping rates for the shop's own invoice (its token, no cookie): not locked, rates come back", r.status === 200 && Array.isArray(r.body.rates) && r.body.rates.length > 0);
    const other = "f1e2d3c4b5a6f7e8d9c0b1a2f3e4d5c6";
    d1._raw.exec(`INSERT INTO order_invoices (token, orderId, orgId, sentTo, message, allowDelivery, sentAt) VALUES ('${other}','ACC-2','band','pat@example.com','',1,'${new Date(realNow()).toISOString()}');`);
    r = await quote({}, { invoiceToken: other });
    ok("…another shop's invoice token doesn't open this shop's rates", isLocked(r));
    r = await quote({}, { invoiceToken: "0".repeat(32) });
    ok("…nor does a made-up one", isLocked(r));

    // /api/customer-design
    const upload = (opts, product = "own") => run(L.designPost, shopOrigin("club") + "/api/customer-design?product=" + product, null, opts);
    r = await upload({});
    ok("a design upload without the cookie: 403 locked", isLocked(r));
    r = await upload({ cookie: jar }, "NOPE!");
    ok("with the cookie it gets past the lock to the upload's own checks", r.status === 404 && r.body.message === "That product isn't available.");

    // Token pages aren't gated.
    r = await run(L.invoiceGet, shopOrigin("club") + "/api/invoice?token=" + token, null, { method: "GET" });
    ok("the invoice link works without the code", r.status === 200 && r.body.status === "ok" && !!r.body.invoice);
    d1._raw.exec(`INSERT OR IGNORE INTO customers (name, email, createdAt, updatedAt) VALUES ('Pat Example','pat@example.com','${T}','${T}');`);
    const cust = d1.q("SELECT id FROM customers WHERE email='pat@example.com'")[0].id;
    const est = await L.createEstimate(d1, { orgId: "club", customerId: cust, title: "Team order" });
    const qtok = "b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6";
    d1._raw.exec(`UPDATE estimates SET status='sent', token='${qtok}', sentAt='${T}' WHERE id=${est.id};`);
    r = await run(L.estimateGet, shopOrigin("club") + "/api/estimate?token=" + qtok, null, { method: "GET" });
    ok("the quote link works without the code", r.status === 200 && r.body.status === "ok" && !!r.body.estimate);
  }

  console.log("\n=== 7. A database that can't be read, and one from before migrations/0123 ===");
  {
    const failing = (re) => ({ prepare: (sql) => re.test(sql) ? { bind: () => ({ first: async () => { throw new Error("D1_ERROR: network lost"); } }) } : d1.prepare(sql),
      batch: (s) => d1.batch(s) });
    const envBad = { ...env, DB: failing(/accessCodeHash IS NOT NULL|SELECT accessCodeHash, accessCodeSetAt/) };
    let r = await shop("club", { action: "checkDiscountCode", orgId: "club", code: "SHIPFREE" }, { env: envBad, cookie: jar });
    ok("the access setting can't be read: a gated action is refused (503), never let through", r.status === 503 && /couldn't open this shop/.test(r.body.message));
    r = await shop("club", { action: "unlockShop", orgId: "club", code: "Tigers 2027" }, { env: envBad });
    ok("…unlockShop says it couldn't check the code (503)", r.status === 503 && /couldn't check the code/.test(r.body.message) && !r.cookie);
    await catalogWarm("club", { cookie: jar });
    r = await catalogWarm("club", { env: envBad });
    ok("…the catalog falls back on the shop's cached setting: still locked", r.body.status === "locked" && !/Club Tee Secret/.test(r.text) && r.cache === "private, no-store");
    r = await catalogWarm("club", { env: envBad, cookie: jar });
    ok("…and a good cookie still opens it", r.body.status === "ok");
    ok("no database binding (a bare harness): nothing to check", await L.shopAccessDenied(reqOf("x", null), {}, "club") === null && await L.shopAccessDenied(reqOf("x", null), env, "") === null);
    ok("a shop that doesn't exist isn't refused here (its own action answers)", await L.shopAccessDenied(reqOf("x", null), env, "nowhere") === null && await L.readShopAccess(env, "nowhere") === null);

    const old = await freshDb("0123");
    old._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','${T}','${T}',1);`);
    const envOld = { ...env, DB: old };
    ok("before 0123 a shop has no code", JSON.stringify(await L.readShopAccess(envOld, "club")) === JSON.stringify({ orgId: "club", coded: false, setAt: "", message: "" }));
    ok("…its actions aren't gated", await L.shopAccessDenied(reqOf("x", null), envOld, "club") === null);
    r = await shop("club", { action: "unlockShop", orgId: "club", code: "anything" }, { env: envOld });
    ok("…and unlockShop answers ok (nothing to open)", r.status === 200 && r.body.ok === true && !r.cookie);
  }
  console.log("\n(logged along the way: " + logged.length + " lines)");
  finished = true;
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
