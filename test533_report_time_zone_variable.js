process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { shopOrigin } = require("./testlib/hosts.js");

// The phase 8 reports cut their days on the business's clock even when a request is the first this worker serves: with no
// Region zone saved and only the TIMEZONE variable set, Gift card liability must put a ledger row on the variable's
// calendar, not UTC's (the admin's own dates already follow the variable). Own file: the zone is module state in db.js.
// Invented shop and card only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const NOW = Date.parse("2026-06-10T15:00:00.000Z");
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
}
globalThis.__FixedDate533 = FixedDate;
globalThis.__f533 = {};
const libs = strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/quoteToken.js")) + "\n" + strip(read("functions/_lib/boxSize.js")) + "\n";
const L = new Function("const Date = globalThis.__FixedDate533;\n" + libs +
  read("functions/_lib/permissions.js").replace(/export (async function|function|const)/g, "$1") + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const r = request.headers.get('x-role') || 'admin'; return roleAllows(DEFAULT_ROLES[r] || null, need === 'staff' ? '*' : need) ? null : new Response(JSON.stringify({ status: 'error', code: 'forbidden' }), { status: 403 }); };\n" +
  "const adminActor = () => 'owner@example.test'; " + roles.adminAs({ roleFrom: "request.headers.get('x-role') || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { club: 'club' }, orgs: {}, features: globalThis.__f533 });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/digital.js")) + "\n" +
  strip(read("functions/api/orders.js")) +
  "\nreturn { post: onRequestPost, getGiftCardLiability, issueGiftCard, redeemGiftCard, refundToGiftCard, adjustGiftCard, voidGiftCard, businessRange_, businessMonth_ };")();
// The shop's catalog: the real catalogCache.js and catalog.js (the Cache API is a Map, emptied before each read).
const C = new Function(libs + strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" +
  "const catalogApi = (function(){\n" + strip(read("functions/api/catalog.js")) + "\nreturn { onRequestGet }; })();\n" +
  "return { catalogGet: catalogApi.onRequestGet, publishShop, setFeatures, setGiftCardSettings, _resetCatalogCacheState };")();
function freshCacheApi() {
  const store = new Map();
  global.caches = { default: {
    async match(key) { const hit = store.get(typeof key === "string" ? key : key.url); return hit ? hit.clone() : undefined; },
    async put(key, response) { store.set(typeof key === "string" ? key : key.url, response); },
  } };
  C._resetCatalogCacheState();
}
global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };


const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1);`);
  // 31 Dec 23:30 in Chicago is already 1 Jan in UTC.
  const card = await L.issueGiftCard(d1, { amountCents: 1000, note: "Raffle prize", now: "2026-01-01T05:30:00.000Z" });
  const res = await L.post({ env: { DB: d1, SIGNING_SECRET: "s".repeat(40), TIMEZONE: "America/Chicago" }, waitUntil: () => {},
    request: { url: "https://admin.example.com/api/orders", clone() { return this; }, json: async () => ({ key: "x", action: "getGiftCardLiability", dateFrom: "2025-12-01", dateTo: "2026-01-31" }),
      headers: { get: (h) => h.toLowerCase() === "x-role" ? "admin" : null } } });
  const b = JSON.parse(await res.text());
  const m = Object.fromEntries((b.months || []).map(x => [x.month, x]));
  ok("first request, zone only in the TIMEZONE variable: the card is given in December (Chicago), not January (UTC)",
    res.status === 200 && card.id && m["2025-12"] && m["2025-12"].issuedCents === 1000 && m["2026-01"].issuedCents === 0);
})().catch((e) => { console.error(e); process.exitCode = 1; });
