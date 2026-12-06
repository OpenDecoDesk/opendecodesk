// One person's discount code at the storefront (orders.js): typing the address isn't enough where email is set up — a
// 6-digit number sent to it is typed back first, and the order carries the proof. Without email the code works as before
// and the order says the address wasn't confirmed. Also: a code for one person reads like an unknown code until its
// address is typed, and once-per-email counts name+tag@ as name@.
// Real SQL (sql.js) under the real db.js, orders.js and rate limiter; mail is recorded, never sent. Invented data only.
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { adminAs } = require("./testlib/roles");
const { ADMIN_ORIGIN, ROOT, shopOrigin } = require("./testlib/hosts.js");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
// Four of db.js's functions get a wrapper the test can steer (a pause, a failure); each calls the real one.
const dbSrc = strip(read("functions/_lib/db.js")
  .replace("export async function insertOrder(", "async function insertOrder_real333_(")
  .replace("export async function checkDiscountCode(", "async function checkDiscountCode_real333_(")
  .replace("export async function releaseDiscountCodeUse(", "async function releaseDiscountCodeUse_real333_(")
  .replace("export async function priceItem(", "async function priceItem_real333_(")) + `
async function insertOrder(db, order, ...rest) { const h = (globalThis.__ins333 || []).shift(); if (h) await h(order); return insertOrder_real333_(db, order, ...rest); }
async function checkDiscountCode(db, args) { const r = await checkDiscountCode_real333_(db, args); if (globalThis.__afterCheck333) await globalThis.__afterCheck333(r); return r; }
async function releaseDiscountCodeUse(db, ...a) { globalThis.__released333 = (globalThis.__released333 || 0) + 1; if (globalThis.__releaseFail333) throw new Error("release failed (test)"); return releaseDiscountCodeUse_real333_(db, ...a); }
async function priceItem(...a) { if (globalThis.__priceFail333) throw new Error("pricing broke (test)"); return priceItem_real333_(...a); }
`;
const hostSrc = strip(read("functions/_lib/hostConfig.js")), httpSrc = strip(read("functions/_lib/http.js"));
// Mail is never sent from here: the one function that would is swapped for one that says it did.
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { if (globalThis.__mailFail505) return false; globalThis.__mail505.push(m); return true; }\n";
const { selectBox } = new Function(strip(read("functions/_lib/boxSize.js")) + "\nreturn { selectBox };")();
globalThis.__f333 = {};
globalThis.__mail505 = [];
const catalogStub = "const getCatalogData = async () => ({ subdomainMap: { acme: 'acme', beta: 'beta' }, orgs: {}, features: globalThis.__f333 });\n";
const rlStub = strip(read("functions/_lib/rateLimit.js")) + "\n";
const S = new Function("selectBox", hostSrc + "\n" + httpSrc + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test';\n" + adminAs() + "\n" + rlStub +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {};\n" + catalogStub +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + emailSrc + "\n" + strip(read("functions/_lib/digital.js")) + "\n" + strip(read("functions/api/orders.js")) +
  `\nreturn { post: onRequestPost, getOrderById, saveDiscountCode, setDiscountCodeActive, setSalesTaxSettings, localToday, voidOrder };`)(selectBox);
const CO = new Function(hostSrc + "\n" + httpSrc + "\n" + rlStub + catalogStub + dbSrc + "\n" + strip(read("functions/_lib/digital.js")) + "\n" +
  strip(read("functions/api/checkout.js")) + "\nreturn onRequestPost;")();

const ENV = { SIGNING_SECRET: "s".repeat(40), STRIPE_SECRET_KEY: "sk_test_example", DESIGNS: {} };
const stripeCalls = [];
global.fetch = async (url, init) => {
  if (/api\.stripe\.com/.test(String(url))) {
    stripeCalls.push(Object.fromEntries(new URLSearchParams(String(init && init.body || ""))));
    return { ok: true, status: 200, json: async () => ({ url: "https://checkout.stripe.test/s/" + stripeCalls.length, id: "cs_" + stripeCalls.length }) };
  }
  return { ok: true, status: 200, json: async () => ({}) };
};
const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const newDb = async (before) => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) if (!before || f < before) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready, shippingEnabled) VALUES
    ('acme','acme','Example Club','t','t',1,1), ('beta','beta','Sample League','t','t',1,1);`);
  return d1;
};
const harness = (d1) => {
  const call = async (url, body) => {
    const waits = [];
    const res = await S.post({ env: { DB: d1, ...ENV }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url, json: async () => body, headers: { get: (h) => (h === "CF-Connecting-IP" ? globalThis.__ip505 || null : null) } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const admin = (body) => call(ADMIN_ORIGIN + "/api/orders", { key: "x", org: "acme", ...body });
  const check = (body, origin = shopOrigin("acme")) => call(origin + "/api/orders", { action: "checkDiscountCode", ...body });
  let n = 0;
  const shop = async (items, extra = {}, origin = shopOrigin("acme")) => { const orderId = extra.orderId || "WEB-" + (++n);
    return { orderId, ...(await call(origin + "/api/orders",
      { orderId, orgId: "acme", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", items, ...extra })) }; };
  const pay = async (orderId, checkoutToken) => {
    const res = await CO({ env: { DB: d1, ...ENV }, waitUntil: () => {},
      request: { url: shopOrigin("acme") + "/api/checkout", json: async () => ({ orderId, orgId: "acme", checkoutToken }), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  return { call, admin, check, shop, pay };
};
const INVALID_EMAIL = "This code isn't valid. If it was sent to you, check the email address is the one it was sent to.";
(async () => {
  // Limits are counted in 15-minute windows by the clock, and numbers in 10-minute steps: don't start at an edge.
  const left = 300 - (Math.floor(Date.now() / 1000) % 300);
  if (left < 20) await new Promise(r => setTimeout(r, (left + 1) * 1000));
  const d1 = await newDb();
  const { admin, check, shop } = harness(d1);
  const q1 = (sql, ...p) => d1.q(sql, ...p)[0] || null;
  await admin({ action: "createProduct", productId: "mug", type: "other", name: "Club Mug", pricingMode: "flat", flatPrice: 10, visible: true, weightOz: 10, noDesignNeeded: true });
  const make = async (input) => { const r = await S.saveDiscountCode(d1, input, { actor: "test" }); if (!r.code) throw new Error(JSON.stringify(r)); return r.code; };
  await make({ code: "PATONLY", kind: "amount", amount: 5, email: "pat@example.com" });
  await make({ code: "SAVE10", kind: "percent", percent: 10, maxUses: 100 });
  await make({ code: "ONCE", kind: "percent", percent: 10, maxUses: 100, oncePerEmail: true });
  const mugs = [{ productId: "mug", qty: 2 }];
  const mail = () => globalThis.__mail505;
  const numberIn = (m) => (String(m.text).match(/\n(\d{6})\n/) || [])[1];
  const clearLimits = () => d1._raw.run("DELETE FROM rate_limits");
  let r;
  const pat = (extra) => check(Object.assign({ code: "PATONLY", email: "pat@example.com", items: mugs }, extra));

  console.log("=== Without email set up ===");
  r = await pat();
  ok("one person's code works on the typed address, as before", r.status === 200 && r.body.status === "ok" && r.body.discount === 5 && !r.body.emailProof && mail().length === 0);

  console.log("\n=== With email: a number first ===");
  ENV.RESEND_API_KEY = "re_example";
  ok("a code for one person reads like an unknown one until the address is typed", (await check({ code: "PATONLY", items: mugs })).body.message === INVALID_EMAIL &&
    (await check({ code: "NOSUCH", items: mugs })).body.message === INVALID_EMAIL);
  ok("…and with someone else's address, with nothing emailed", (await pat({ email: "sam@example.com" })).body.message === INVALID_EMAIL && mail().length === 0);
  r = await pat({ email: " PAT@Example.com " });
  ok("the right address gets no discount yet: a number is emailed to it", r.status === 200 && r.body.status === "verify" && r.body.discount === undefined && !r.body.emailProof &&
    mail().length === 1 && mail()[0].to === "pat@example.com" && /^\d{6}$/.test(numberIn(mail()[0])));
  const number = numberIn(mail()[0]);
  ok("the number isn't in the answer", !JSON.stringify(r.body).includes(number));
  let o = await shop(mugs, { discountCode: "PATONLY", contact: "pat@example.com" });
  ok("an order with the code and no proof is refused, naming the code, and nothing is recorded", o.status === 400 && o.body.code === "discount_email_code" && o.body.discountCode === "PATONLY" &&
    q1("SELECT count(*) n FROM orders").n === 0 && q1("SELECT count(*) n FROM discount_code_uses").n === 0);
  const wrong = String((Number(number) + 1) % 1000000).padStart(6, "0");
  r = await pat({ emailCode: wrong });
  ok("a wrong number asks again", r.body.status === "verify" && /isn't right/.test(r.body.message));
  r = await pat({ emailCode: number });
  ok("the right number applies the discount and gives a proof", r.status === 200 && r.body.status === "ok" && r.body.discount === 5 && typeof r.body.emailProof === "string");
  const proof = r.body.emailProof;
  r = await pat({ discountProofs: [proof] });
  ok("with the proof, the next check (a changed cart) asks for nothing and emails nothing", r.body.status === "ok" && mail().length === 1);
  ok("a proof made up, or for another address, is no proof", (await pat({ discountProofs: ["9999999999." + "0".repeat(64)] })).body.status === "verify");
  o = await shop(mugs, { discountCode: "PATONLY", contact: "pat@example.com", discountProofs: [proof] });
  ok("the order with the proof is placed with the discount, and says nothing about an unconfirmed address", o.status === 200 && o.body.discount === 5 &&
    q1("SELECT discountNote n FROM orders WHERE orderId = ?", o.orderId).n === "Code PATONLY");
  o = await shop(mugs, { discountCode: "SAVE10" });
  ok("a code for anyone needs no number", o.status === 200 && o.body.discount === 2);

  console.log("\n=== Limits and failures ===");
  await make({ code: "SAMONLY", kind: "amount", amount: 5, email: "sam@example.com" });
  const sam = (extra) => check(Object.assign({ code: "SAMONLY", email: "sam@example.com", items: mugs }, extra));
  clearLimits(); globalThis.__mail505 = [];
  for (let i = 0; i < 5; i++) r = await sam();
  ok("at most three numbers are emailed for a code in 15 minutes; after that the page says to use the newest", mail().length === 3 && r.body.status === "verify" && /already emailed/.test(r.body.message));
  const good = numberIn(mail()[2]);
  const bad = String((Number(good) + 7) % 1000000).padStart(6, "0");
  for (let i = 0; i < 5; i++) await sam({ emailCode: bad });
  r = await sam({ emailCode: good });
  ok("after five wrong numbers even the right one waits", r.status === 429 && /Too many wrong numbers/.test(r.body.message));
  // Wrong numbers are counted per visitor as well as per code (review, 2026-12-06): one count per code let anyone who
  // knew the code and its owner's address lock the owner out for 15 minutes with five wrong numbers.
  globalThis.__ip505 = "198.51.100.9";
  r = await sam({ emailCode: good });
  ok("…but only for that visitor: the owner, from their own address, still applies the code with the right number", r.status === 200 && r.body.status === "ok" && r.body.discount === 5);
  clearLimits();
  for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3", "198.51.100.4"]) { globalThis.__ip505 = ip; for (let i = 0; i < 5; i++) await sam({ emailCode: bad }); }
  globalThis.__ip505 = "198.51.100.5";
  r = await sam({ emailCode: good });
  ok("twenty wrong numbers from everyone together stop the code for 15 minutes (guessing stays limited across visitors)", r.status === 429 && /Too many wrong numbers/.test(r.body.message));
  globalThis.__ip505 = null;
  clearLimits(); globalThis.__mailFail505 = true;
  r = await sam();
  ok("an email that can't be sent says so, and no discount is given", r.status === 502 && /couldn't email/.test(r.body.message));
  globalThis.__mailFail505 = false;

  console.log("\n=== Without email, the order says the address wasn't confirmed ===");
  delete ENV.RESEND_API_KEY; clearLimits();
  o = await shop(mugs, { discountCode: "SAMONLY", contact: "sam@example.com" });
  ok("placed with the discount and the note", o.status === 200 && o.body.discount === 5 &&
    q1("SELECT discountNote n FROM orders WHERE orderId = ?", o.orderId).n === "Code SAMONLY (email not confirmed: email isn't set up)");

  console.log("\n=== Once per email counts the person ===");
  ok("name@ uses the code", (await shop(mugs, { discountCode: "ONCE", contact: "lee@example.com" })).status === 200);
  r = await check({ code: "ONCE", email: "lee+again@example.com", items: mugs });
  ok("name+tag@ has used it already", r.status === 400 && r.body.message === "You've already used this code.");
  o = await shop(mugs, { discountCode: "ONCE", contact: "lee+x@example.com" });
  ok("…and so can't order with it", o.status === 400);
  ok("a use stored with a tag counts for the plain address too", (await shop(mugs, { discountCode: "ONCE", contact: "kim+first@example.com" })).status === 200 &&
    (await check({ code: "ONCE", email: "kim@example.com", items: mugs })).status === 400);
  ok("another person at the same domain still can", (await check({ code: "ONCE", email: "robin@example.com", items: mugs })).status === 200);
})().catch(e => { console.error(e); console.log("test505 ran to the end without crashing: false"); process.exitCode = 1; });
