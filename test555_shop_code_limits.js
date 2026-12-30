const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ADMIN_ORIGIN, shopOrigin } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");

// A shop's access code: how many tries it takes, the shortest new code, and what stays shut until it is typed. The real
// orders.js, db.js and rateLimit.js on sql.js, with every migration applied. Invented data.
//   1. Tries sent at the same moment are all counted: one address gets ten in 15 minutes, no matter how they arrive.
//   2. A right code gives its try back; the limit resets when its window ends.
//   3. Everyone together gets 100 wrong tries in 5 minutes, of which one address can use only ten.
//   4. A new code needs 6 characters; one of 4 set earlier still opens its shop.
//   5. The large order discount is refused until the shop is opened, and every public action is either behind the code
//      or listed here as one that isn't.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };

const realNow = Date.now;
let NOW = Date.parse("2026-11-20T18:00:00Z");   // the start of a 15-minute window
Date.now = () => NOW;

const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/rateLimit.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test'; const adminUser = () => null; const adminCan = () => true;\n" +
  "const verifyTurnstile = async (env, token) => ({ ok: token === 'verified' }); const invalidateCatalogVersionCache = () => {};\n" +
  "const getCatalogData = async () => ({ subdomainMap: { club: 'club', band: 'band' }, orgs: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({});\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/_lib/capacity.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, createProduct, publishShop, setOrgAccess, shopAccessCodeHash, shopAccessLimits, setPricingSettings, setOrgDeliveryOptions, cleanDeliveryOptions };")();

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, accent, createdAt, updatedAt, ready) VALUES
    ('club','club','Example Club','#123456','t','t',1), ('band','band','Example Band','#654321','t','t',1);`);
  // Every query the code makes, to see what a try costs.
  let queries = 0;
  const DB = Object.assign({}, d1, { prepare: (sql) => { queries++; return d1.prepare(sql); } });
  const env = { DB, SIGNING_SECRET: "test-signing-secret-for-555", TIME_ZONE: "America/Chicago" };
  const post = async (url, body, { ip = "203.0.113.7", cookie = "" } = {}) => {
    const waits = [];
    const res = await L.ordersApi({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})), request: { url, method: "POST", json: async () => body,
      headers: { get: (n) => /^cookie$/i.test(n) ? cookie : /^cf-connecting-ip$/i.test(n) ? ip : null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()), cookie: (res.headers.get("Set-Cookie") || "").split(";")[0], retryAfter: Number(res.headers.get("Retry-After")) };
  };
  const unlock = (code, ip, shop = "club") => post(shopOrigin(shop) + "/api/orders", { action: "unlockShop", orgId: shop, code }, { ip });
  const admin = (body) => post(ADMIN_ORIGIN + "/api/orders", Object.assign({ key: "x" }, body));
  const setCode = async (shop, code) => L.setOrgAccess(d1, shop, { hash: await L.shopAccessCodeHash(env, shop, code) });
  const counted = (like) => Number(d1.q("SELECT COALESCE(SUM(count), 0) AS n FROM rate_limits WHERE key LIKE ?", like)[0].n);
  const wrongAnswers = (rs) => rs.filter(r => r.status === 200 && r.body.ok === false).length;
  const refused = (rs) => rs.filter(r => r.status === 429 && !r.cookie).length;
  await setCode("club", "Lions 2026"); await setCode("band", "Go Band 2026");

  console.log("=== 1. Tries sent at the same moment ===");
  const A = "198.51.100.9";
  let rs = await Promise.all(Array.from({ length: 40 }, (_, i) => unlock("wrong " + i, A)));
  ok("40 wrong codes at once from one address: ten are checked, 30 are refused (429)", wrongAnswers(rs) === 10 && refused(rs) === 30);
  ok("…each refusal says when to try again, within the 15 minutes", rs.filter(r => r.status === 429).every(r => r.retryAfter > 0 && r.retryAfter <= 900));
  ok("…the address has used its ten, and the shop's count has the same ten", counted("rl:shop_unlock_club:" + A + ":%") === 10 && counted("rl:shop_unlock_all:shop:club:%") === 10);
  let r = await unlock("Lions 2026", A);
  ok("then the right code from that address is refused too, with no cookie", r.status === 429 && !r.cookie);
  r = await unlock("Lions 2026", "198.51.100.10");
  ok("another address opens the shop meanwhile", r.status === 200 && r.body.ok === true && /^odd_shop_club=/.test(r.cookie));
  ok("the same address isn't held up at another shop", (await unlock("Go Band 2026", A, "band")).body.ok === true);

  const B = "198.51.100.20";
  rs = await Promise.all([...Array.from({ length: 30 }, (_, i) => unlock("wrong " + i, B)), unlock("Lions 2026", B)]);
  ok("the right code sent last among 30 wrong ones isn't checked", wrongAnswers(rs) === 10 && rs[30].status === 429 && !rs[30].cookie);

  console.log("\n=== 2. A right code isn't counted, and the limit resets ===");
  NOW += 14 * 60 * 1000;
  ok("14 minutes on, the first address still has to wait", (await unlock("Lions 2026", A)).status === 429);
  NOW += 60 * 1000;
  r = await unlock("Lions 2026", A);
  ok("after 15 minutes its right code opens the shop", r.status === 200 && r.body.ok === true && !!r.cookie);
  ok("…and gives its try back, to both counts", counted("rl:shop_unlock_club:" + A + ":" + Math.floor(NOW / 900000)) === 0 && counted("rl:shop_unlock_all:shop:club:" + Math.floor(NOW / 300000)) === 0);
  for (let i = 0; i < 9; i++) await unlock("wrong " + i, A);
  for (let i = 0; i < 5; i++) r = await unlock("lions 2026", A);
  ok("nine wrong and five right codes: still let in", r.body.ok === true);
  rs = await Promise.all(Array.from({ length: 10 }, () => unlock("Lions 2026", "198.51.100.30")));
  ok("ten people behind one address typing the right code at once all get in", rs.every(x => x.status === 200 && x.body.ok === true && x.cookie));
  queries = 0; await unlock("Lions 2026", "198.51.100.31");
  ok("a right code takes only a few queries (under 10)", queries > 0 && queries < 10);

  console.log("\n=== 3. The shop's own limit ===");
  NOW += 15 * 60 * 1000;
  const C = "198.51.100.40";
  for (let n = 0; n < 5; n++) await Promise.all(Array.from({ length: 50 }, (_, i) => unlock("wrong " + i, C)));
  ok("250 wrong codes from one address use only ten of the shop's 100", counted("rl:shop_unlock_all:shop:club:" + Math.floor(NOW / 300000)) === 10);
  ok("…so everyone else still gets in", (await unlock("Lions 2026", "198.51.100.41")).body.ok === true);
  rs = await Promise.all(Array.from({ length: 150 }, (_, i) => unlock("wrong", "192.0.2." + i)));
  ok("150 more at once, each from its own address: 90 are checked, the rest refused", wrongAnswers(rs) === 90 && refused(rs) === 60);
  r = await unlock("Lions 2026", "198.51.100.42");
  ok("the shop's 100 are used: a new visitor waits, 5 minutes at most", r.status === 429 && !r.cookie && r.retryAfter > 0 && r.retryAfter <= 300);
  ok("…which isn't counted against that visitor", counted("rl:shop_unlock_club:198.51.100.42:%") === 0);
  env.TURNSTILE_SITE_KEY = "site";
  env.TURNSTILE_SECRET_KEY = "secret";
  const challenged = (code, turnstileToken, ip = "198.51.100.42") =>
    post(shopOrigin("club") + "/api/orders", {action:"unlockShop", orgId:"club", code, turnstileToken}, {ip});
  r = await challenged("Lions 2026");
  ok("busy shop asks for a challenge without setting a cookie", r.status === 429 && r.body.status === "challenge" && r.body.turnstileSiteKey === "site" && !r.cookie);
  ok("failed challenge does not admit visitors", (await challenged("Lions 2026", "invalid")).status === 403);
  ok("verified visitors still need the access code", !(await challenged("wrong", "verified")).body.ok);
  ok("verified visitor with the right code gets the shop cookie", !!(await challenged("Lions 2026", "verified")).cookie);
  ok("the visitor's own cap still holds", (await challenged("Lions 2026", "verified", C)).status === 429);
  delete env.TURNSTILE_SITE_KEY;
  delete env.TURNSTILE_SECRET_KEY;
  ok("another shop isn't held up", (await unlock("Go Band 2026", "198.51.100.42", "band")).body.ok === true);
  NOW += 5 * 60 * 1000;
  ok("5 minutes on the visitor gets in", (await unlock("Lions 2026", "198.51.100.42")).body.ok === true);

  console.log("\n=== 4. The shortest new code ===");
  const form = (accessCode) => ({ action: "updateOrg", orgId: "band", subdomain: "band", name: "Example Band", eyebrow: "", accent: "#654321", desc: "", ready: true, accessCode });
  ok("a new code needs 6 to 64 characters", L.shopAccessLimits().codeMin === 6 && L.shopAccessLimits().codeMax === 64);
  r = await admin(form("owls5"));
  ok("5 characters: refused, saying so", r.status === 400 && r.body.message === "The access code needs 6 to 64 characters.");
  ok("…and the shop keeps the code it had", (await unlock("Go Band 2026", "198.51.100.50", "band")).body.ok === true);
  r = await admin(form("owls26"));
  ok("6 characters: saved, and it opens the shop", r.status === 200 && (await unlock("OWLS26", "198.51.100.50", "band")).body.ok === true);
  await setCode("band", "owls");
  ok("a 4-character code set before still opens its shop", (await unlock("Owls", "198.51.100.50", "band")).body.ok === true);
  r = await admin(form(undefined));
  ok("…and saving the shop's form without a new code keeps it", r.status === 200 && (await unlock("owls", "198.51.100.50", "band")).body.ok === true);

  console.log("\n=== 5. The large order discount, and every other public action ===");
  await L.setOrgDeliveryOptions(d1, "club", L.cleanDeliveryOptions([{ type: "pickup" }]).options);
  await L.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Example Cap", pricingMode: "flat", flatPrice: 22, visible: true, noDesignNeeded: true });
  await L.setPricingSettings(d1, { cardPctBps: 290, cardFixedCents: 30, suppliesCents: 0, targetHourlyCents: null, targetIncomeCents: null, shipSurchargeCents: 300, largeOrderDiscount: true });
  await L.publishShop(d1, "club");
  const ask = (cookie) => post(shopOrigin("club") + "/api/orders", { action: "largeOrderDiscount", orgId: "club", items: [{ productId: "cap", size: "OSFA", qty: 25 }] }, { cookie, ip: "198.51.100.60" });
  r = await ask("");
  ok("the large order discount without the code: 403 locked, nothing about the cart", r.status === 403 && JSON.stringify(r.body) === JSON.stringify({ status: "locked", message: "This shop needs its access code." }));
  ok("…with a made-up cookie too", (await ask("odd_shop_club=9999999999." + "a".repeat(64))).status === 403);
  r = await ask((await unlock("Lions 2026", "198.51.100.60")).cookie);
  ok("…once the shop is opened it answers", r.status === 200 && r.body.ok === true && Number.isInteger(r.body.cents));
  // The public actions are named by STOREFRONT_ constants. Two aren't behind the code: typing the code itself, and the
  // link emailed to a customer to confirm their own order (the link is the key, as for an invoice).
  const src = read("functions/api/orders.js");
  const named = [...src.matchAll(/const STOREFRONT_[A-Z0-9_]+ = "([A-Za-z0-9]+)"/g)].map(m => m[1]);
  const gated = JSON.parse("[" + /SHOP_GATED_ACTIONS_ = new Set\(\[([^\]]*)\]\)/.exec(src)[1] + "]");
  ok("every public action is behind the code except unlockShop and confirmNet30Order", named.length >= 8 &&
    named.filter(a => !gated.includes(a)).sort().join() === "confirmNet30Order,unlockShop");

  Date.now = realNow;
})().catch(e => { console.log(e && e.stack); ok("test555 ran to its end", false); });
