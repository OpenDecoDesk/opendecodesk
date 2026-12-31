process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { shopOrigin, ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Minimum order quantity per product (phase 10, migrations/0123): the real db.js, catalog.js and orders.js on sql.js,
// the real storefront.js, admin.js and admin-quotes.js in jsdom. Invented data only (Example Club, pat@example.com).
//   1. db.js: normalizeMinQty_ (2–1,000, empty / null / 0 = none, the refusal in words), productMinQty_,
//      minQtyShortfalls_ (pieces across sizes and lines, cancelled / custom lines left out), minQtyRefusal_,
//      minQtyWarning_, cartMinQtyProblem_ (the PUBLISHED row; a row that can't be read lets the order through).
//   2. Saving: createProduct / updateProduct (set, cleared, kept when not sent, refused), the createProduct and
//      updateProduct actions (400 in words, "12" saved as 12, the audit), Copy from another shop carries it, Publish
//      carries it, a database before 0123 (saved as nothing, read as null, orders go through).
//   3. The catalog: minQty only when the product has one.
//   4. The storefront order: refused 400 {code: "belowMinQty"} with "{Product} has a minimum of 12 pieces; this order
//      has 8." — pieces across sizes and lines; several products with minimums (the first named); met exactly; a
//      minimum over 50 reached across sizes while one line stays capped at 50; the published minimum counts.
//   5. Staff paths (Local sale, Edit items, quotes) aren't refused; quantity breaks below the minimum are allowed.
//   6. The pages: the product card's note, the cart's line and the held Place order; the product form's box, its
//      checks and its notes; the warnings in Local sale, Edit items and a quote.
// No dates matter here; the business time zone is fixed (America/Chicago) all the same.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { return true; }\n";
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "const catalogApi = (function(){\n" + strip(read("functions/api/catalog.js")) + "\nreturn { onRequestGet, toClientProduct }; })();\n" +
  "return { ordersApi, catalogGet: catalogApi.onRequestGet, toClientProduct: catalogApi.toClientProduct, createProduct, updateProduct, publishShop, _resetCatalogCacheState,\n" +
  "  getOrderById, getProductsByOrg, copyProductsFromOrg, MIN_QTY_LOW, MIN_QTY_HIGH, normalizeMinQty_, productMinQty_, minQtyShortfalls_, minQtyRefusal_, minQtyWarning_,\n" +
  "  cartMinQtyProblem_, orderBreakQty_ };")();

global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const reply = (status, text) => ({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text, headers: { get: () => null } });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const QTY_MESSAGE = "Each item's quantity must be a whole number from 1 to 50.";
const RANGE_MSG = "The minimum order is a whole number of pieces from 2 to 1,000 — leave it empty for none.";
const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const T = "2026-11-02T15:00:00.000Z";

const newDb = async (before) => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) if (!before || f < before) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${T}','${T}',1);
    INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('school','school','Example School District','Gear.','#654321','${T}','${T}',1);`);
  return d1;
};
const harness = (d1) => {
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-438", TIME_ZONE: "America/Chicago" };
  const call = async (url, body) => {
    const waits = [];
    L._resetCatalogCacheState();
    const res = await L.ordersApi({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url, method: "POST", json: async () => body, headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const admin = (body) => call(ADMIN_ORIGIN + "/api/orders", Object.assign({ key: "x" }, body));
  let n = 0;
  const shop = async (items, extra = {}) => { const orderId = "WEB-" + (++n);
    return { orderId, ...(await call(shopOrigin("club") + "/api/orders",
      { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", items, ...extra })) }; };
  const catalog = async () => {
    L._resetCatalogCacheState();
    const res = await L.catalogGet({ env, waitUntil: () => {}, request: { url: shopOrigin("club") + "/api/catalog", method: "GET", headers: { get: () => null } } });
    return JSON.parse(await res.text());
  };
  return { env, call, admin, shop, catalog };
};

(async () => {
  console.log("=== 1. The helpers in db.js ===");
  {
    const N = L.normalizeMinQty_;
    ok("the range is 2 to 1,000 pieces", L.MIN_QTY_LOW === 2 && L.MIN_QTY_HIGH === 1000);
    ok("empty, null, left out, 0, \"0\" and false all mean no minimum", [undefined, null, "", 0, "0", false].every(v => same(N(v), { minQty: null })));
    ok("2 and 1,000 are taken as they are", same(N(2), { minQty: 2 }) && same(N(1000), { minQty: 1000 }));
    ok("a typed \" 12 \" is 12", same(N(" 12 "), { minQty: 12 }));
    for (const [what, v] of [["1", 1], ["1,001", 1001], ["2.5", 2.5], ["a word", "twelve"], ["-3", -3], ["true", true], ["\"1001\"", "1001"]]) {
      ok(`${what} is refused, in words: "${RANGE_MSG}"`, same(N(v), { error: RANGE_MSG }));
    }
    const P = L.productMinQty_;
    ok("a product's minimum: a whole number from 2 (a stored \"12\" too)", P({ minQty: 12 }) === 12 && P({ minQty: "12" }) === 12 && P({ minQty: 1000 }) === 1000);
    ok("…and none for null, a missing field, 1, 0, 2.5 or no product at all", [{ minQty: null }, {}, { minQty: 1 }, { minQty: 0 }, { minQty: 2.5 }, null, undefined].every(p => P(p) === null));

    const S = L.minQtyShortfalls_;
    const tee = { productId: "tee", name: "Club Tee", minQty: 12 }, cap = { productId: "cap", name: "Club Cap", minQty: 6 }, mug = { productId: "mug", name: "Club Mug", minQty: null };
    const items = [{ productId: "tee", size: "S", qty: 5 }, { productId: "cap", qty: 2 }, { productId: "tee", size: "M", qty: 3 }, { productId: "mug", qty: 1 }];
    ok("pieces are counted across a product's sizes and lines: 5 S + 3 M tees are 8 of 12, short 4; 2 caps of 6, short 4; the mug has none",
      same(S(items, [tee, cap, mug]), [{ productId: "tee", name: "Club Tee", minQty: 12, pieces: 8, short: 4 }, { productId: "cap", name: "Club Cap", minQty: 6, pieces: 2, short: 4 }]));
    ok("…in the order the products first appear in the items", same(S([{ productId: "cap", qty: 1 }, { productId: "tee", qty: 1 }], [tee, cap]).map(s => s.productId), ["cap", "tee"]));
    ok("the products can be a Map, or rows keyed by id instead of productId", same(S(items, new Map([["tee", tee]])).map(s => s.pieces), [8]) &&
      same(S(items, [{ id: "tee", name: "Club Tee", minQty: 12 }]).map(s => s.productId), ["tee"]));
    ok("met exactly is no shortfall (12 of 12), nor over it", same(S([{ productId: "tee", qty: 7 }, { productId: "tee", qty: 5 }], [tee]), []) && same(S([{ productId: "tee", qty: 13 }], [tee]), []));
    ok("cancelled lines, custom lines and lines without a product don't count",
      same(S([{ productId: "tee", qty: 10 }, { productId: "tee", qty: 5, cancelled: true }, { productId: "tee", qty: 5, cancelDate: "2026-11-02" }, { productId: "tee", qty: 5, kind: "custom" }, { productId: "", qty: 5 }], [tee]).map(s => s.pieces), [10]));
    ok("a quantity typed as text counts as its whole number (\"6.9\" is 6)", same(S([{ productId: "tee", qty: "6.9" }], [tee]).map(s => s.pieces), [6]));
    ok("a product it can't find, or with no products given, is never short", same(S(items, []), []) && same(S(items, null), []));
    ok("a product with no name goes by its id", same(S([{ productId: "tee", qty: 1 }], [{ productId: "tee", minQty: 12 }]).map(s => s.name), ["tee"]));
    ok("the storefront's refusal: \"Club Tee has a minimum of 12 pieces; this order has 8.\"", L.minQtyRefusal_({ name: "Club Tee", minQty: 12, pieces: 8 }) === "Club Tee has a minimum of 12 pieces; this order has 8.");
    ok("the staff warning: \"Below the shop's minimum of 12: Club Tee has 8 pieces.\"", L.minQtyWarning_({ name: "Club Tee", minQty: 12, pieces: 8 }) === "Below the shop's minimum of 12: Club Tee has 8 pieces.");
    ok("…one piece is \"1 piece\"", L.minQtyWarning_({ name: "Club Cap", minQty: 6, pieces: 1 }) === "Below the shop's minimum of 6: Club Cap has 1 piece.");
    const broken = { prepare() { throw new Error("database unavailable"); } };
    ok("cartMinQtyProblem_: a product row that can't be read lets the cart through (\"\")", (await L.cartMinQtyProblem_(broken, "club", [{ productId: "tee", qty: 1 }], null)) === "");
  }

  const d1 = await newDb();
  const { env, admin, shop, catalog } = harness(d1);
  const row = (pid, org = "club") => d1.q("SELECT minQty FROM products WHERE orgId = ? AND productId = ?", org, pid)[0];
  const productOf = async (pid, org = "club") => (await admin({ action: "listProducts", org })).body.products.find(p => p.productId === pid);
  const audits = (pid) => d1.q("SELECT detail FROM audit_log WHERE action = 'product.updated' ORDER BY id").map(r => JSON.parse(r.detail)).filter(x => x.productId === pid);
  const created = (pid) => d1.q("SELECT detail FROM audit_log WHERE action = 'product.created' ORDER BY id").map(r => JSON.parse(r.detail)).filter(x => x.productId === pid);
  const base = { org: "club", visible: true, noDesignNeeded: true, noBlankNeeded: true };
  const TEE = { ...base, personalizationPrice: 0, productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "sized", sizePricing: { S: 20, M: 20, L: 22 } };
  const CAP = { ...base, productId: "cap", type: "cap", name: "Club Cap", pricingMode: "flat", flatPrice: 15 };
  const MUG = { ...base, productId: "mug", type: "other", name: "Club Mug", pricingMode: "flat", flatPrice: 10 };
  const POLO = { ...base, productId: "polo", type: "shirt", name: "Club Polo", pricingMode: "sized", sizePricing: { S: 30, M: 30 } };

  console.log("\n=== 2. Saving a product's minimum ===");
  {
    let r = await admin({ action: "createProduct", ...TEE, minQty: 12 });
    ok("the createProduct action saves a minimum of 12", r.status === 200 && row("tee").minQty === 12);
    ok("…and its audit names the minimum", (created("tee")[0] || {}).changes && same(created("tee")[0].changes.minQty, { from: null, to: 12 }));
    r = await admin({ action: "createProduct", ...CAP, minQty: "6" });
    ok("a minimum sent as text (\"6\") is saved as the number 6", r.status === 200 && row("cap").minQty === 6);
    r = await admin({ action: "createProduct", ...MUG });
    ok("a product made without one has none (NULL)", r.status === 200 && row("mug").minQty === null);
    for (const [what, v] of [["1", 1], ["1,001", 1001], ["2.5", 2.5], ["a word", "lots"]]) {
      r = await admin({ action: "createProduct", ...POLO, productId: "bad-" + String(v).replace(/\W/g, ""), minQty: v });
      ok(`createProduct with a minimum of ${what}: refused 400, in words, and nothing made`, r.status === 400 && r.body.message === RANGE_MSG &&
        d1.q("SELECT count(*) AS n FROM products WHERE productId LIKE 'bad-%'")[0].n === 0);
    }
    r = await admin({ action: "createProduct", ...POLO, minQty: 60, qtyBreaks: [{ minQty: 12, off: 2 }, { minQty: 100, off: 4 }] });
    ok("a quantity break below the minimum (12 under 60) is allowed: the product is saved with both", r.status === 200 && row("polo").minQty === 60 &&
      same((await productOf("polo")).qtyBreaks.map(b => b.minQty), [12, 100]));

    const before = audits("tee").length;
    r = await admin({ action: "updateProduct", ...TEE, minQty: 24 });
    ok("updateProduct changes it (12 → 24)", r.status === 200 && row("tee").minQty === 24);
    ok("…and the audit says so, from → to", same((audits("tee")[before] || { changes: {} }).changes.minQty, { from: 12, to: 24 }));
    r = await admin({ action: "updateProduct", ...TEE, name: "Club Tee" });
    ok("a save that doesn't send it keeps the product's own (24)", r.status === 200 && row("tee").minQty === 24);
    r = await admin({ action: "updateProduct", ...TEE, minQty: 0 });
    ok("a save with 0 clears it (none)", r.status === 200 && row("tee").minQty === null);
    r = await admin({ action: "updateProduct", ...TEE, minQty: 12 });
    r = await admin({ action: "updateProduct", ...TEE, minQty: "" });
    ok("…and so does an empty box (\"\")", r.status === 200 && row("tee").minQty === null);
    r = await admin({ action: "updateProduct", ...TEE, minQty: 12 });
    r = await admin({ action: "updateProduct", ...TEE, minQty: null });
    ok("…and null", r.status === 200 && row("tee").minQty === null);
    r = await admin({ action: "updateProduct", ...TEE, minQty: 12 });
    const kept = row("tee").minQty;
    r = await admin({ action: "updateProduct", ...TEE, minQty: 1001 });
    ok("updateProduct with 1,001: refused 400 in words, the saved 12 kept", r.status === 400 && r.body.message === RANGE_MSG && kept === 12 && row("tee").minQty === 12);
    r = await admin({ action: "updateProduct", ...TEE, minQty: 1000 });
    ok("1,000 is the most it takes", r.status === 200 && row("tee").minQty === 1000);
    await admin({ action: "updateProduct", ...TEE, minQty: 12 });
    ok("listProducts gives it as minQty, a number (12), and null for none", (await productOf("tee")).minQty === 12 && (await productOf("mug")).minQty === null &&
      Object.prototype.hasOwnProperty.call(await productOf("mug"), "minQty"));

    // db.js directly: what the actions call.
    let threw = null;
    try { await L.updateProduct(d1, "club", { ...(await productOf("cap")), minQty: 1 }); } catch (e) { threw = e; }
    ok("db.js updateProduct with a minimum it refuses throws a userFacing error in words", !!threw && threw.userFacing === true && threw.message === RANGE_MSG && row("cap").minQty === 6);
    threw = null;
    try { await L.createProduct(d1, "club", { ...MUG, productId: "mug2", minQty: "x" }); } catch (e) { threw = e; }
    ok("…and so does createProduct", !!threw && threw.userFacing === true && threw.message === RANGE_MSG);

    // Copy from another shop: the minimum comes along.
    r = await admin({ action: "copyProductsFromOrg", org: "school", fromOrg: "club", products: [{ fromProductId: "tee", productId: "tee", name: "School Tee", sub: "", type: "shirt", visible: true },
      { fromProductId: "mug", productId: "mug", name: "School Mug", sub: "", type: "other", visible: true }] });
    ok("Copy from another shop carries the minimum (12) and its absence (none)", r.status === 200 && row("tee", "school").minQty === 12 && row("mug", "school").minQty === null);

    // Making a second version: the minimum comes along, as the price does.
    r = await admin({ action: "createProductVersion", org: "club", productId: "tee", newProductId: "tee-long" });
    ok("a new version of a product carries its minimum (12)", r.status === 200 && row("tee-long").minQty === 12);

  }

  console.log("\n=== 3. The catalog the shop page reads ===");
  let cat = await catalog();
  {
    const cp = (id) => cat.catalog.products.find(p => p.id === id) || {};
    ok("a product with a minimum sends minQty (Club Tee: 12, Club Cap: 6)", cp("tee").minQty === 12 && cp("cap").minQty === 6);
    ok("…a product without one sends no minQty at all", cp("mug").name === "Club Mug" && !Object.prototype.hasOwnProperty.call(cp("mug"), "minQty"));
    const C = (p) => L.toClientProduct(Object.assign({ productId: "x", name: "X", pricingMode: "flat", flatPrice: 1, sizePricing: {}, features: [], images: [], qtyBreaks: [] }, p)).minQty;
    ok("toClientProduct sends only a whole number from 2 to 1,000", C({ minQty: 2 }) === 2 && C({ minQty: 1000 }) === 1000 &&
      [C({ minQty: 1 }), C({ minQty: 1001 }), C({ minQty: 2.5 }), C({ minQty: null }), C({})].every(v => v === undefined));
  }

  console.log("\n=== 4. The storefront order ===");
  {
    const orders = () => d1.q("SELECT count(*) AS n FROM orders")[0].n;
    let before = orders();
    let o = await shop([{ productId: "tee", size: "S", qty: 5 }, { productId: "tee", size: "M", qty: 3 }]);
    ok("5 S + 3 M Club Tees (8 of 12): refused 400, code belowMinQty", o.status === 400 && o.body.code === "belowMinQty" && o.body.status === "error");
    ok("…\"Club Tee has a minimum of 12 pieces; this order has 8.\", and no order is made", o.body.message === "Club Tee has a minimum of 12 pieces; this order has 8." && orders() === before);
    o = await shop([{ productId: "tee", size: "S", qty: 5 }, { productId: "mug", qty: 1 }, { productId: "tee", size: "S", qty: 2, personalized: true, persName: "Pat" }, { productId: "tee", size: "L", qty: 4 }]);
    ok("the pieces count every line of the product, any size, personalized or not (5 + 2 + 4 = 11): refused, naming 11",
      o.status === 400 && o.body.message === "Club Tee has a minimum of 12 pieces; this order has 11.");
    o = await shop([{ productId: "tee", size: "S", qty: 5 }, { productId: "tee", size: "M", qty: 4 }, { productId: "tee", size: "L", qty: 3 }]);
    ok("met exactly (5 + 4 + 3 = 12): the order is made", o.status === 200 && orders() === before + 1 && (await L.getOrderById(d1, o.orderId)).items.length === 3);
    before = orders();
    o = await shop([{ productId: "cap", qty: 2 }, { productId: "tee", size: "S", qty: 1 }]);
    ok("two products under their minimums: the first in the order is named (Club Cap, 2 of 6)", o.status === 400 && o.body.message === "Club Cap has a minimum of 6 pieces; this order has 2.");
    o = await shop([{ productId: "tee", size: "M", qty: 12 }, { productId: "cap", qty: 5 }]);
    ok("one met and one not: refused for the one that isn't (Club Cap, 5 of 6)", o.status === 400 && o.body.message === "Club Cap has a minimum of 6 pieces; this order has 5." && orders() === before);
    o = await shop([{ productId: "tee", size: "M", qty: 12 }, { productId: "cap", qty: 6 }, { productId: "mug", qty: 1 }]);
    ok("both met, and a product without a minimum at 1: made", o.status === 200 && orders() === before + 1);
    o = await shop([{ productId: "mug", qty: 1 }]);
    ok("a product without a minimum orders from 1", o.status === 200);

    // Over 50: the per-line cap stays; the minimum is reached across sizes.
    before = orders();
    o = await shop([{ productId: "polo", size: "S", qty: 60 }]);
    ok("a line of 60 is still refused by the 50-a-line limit, in its own words (not the minimum's)", o.status === 400 && o.body.message === QTY_MESSAGE && orders() === before);
    o = await shop([{ productId: "polo", size: "S", qty: 50 }, { productId: "polo", size: "M", qty: 9 }]);
    ok("50 S + 9 M Club Polos (59 of 60): refused, naming 59", o.status === 400 && o.body.message === "Club Polo has a minimum of 60 pieces; this order has 59.");
    o = await shop([{ productId: "polo", size: "S", qty: 50 }, { productId: "polo", size: "M", qty: 10 }]);
    ok("50 S + 10 M (60): made — a minimum over 50 is reached across sizes", o.status === 200 && orders() === before + 1);
    const polo = await L.getOrderById(d1, o.orderId);
    ok("…and the 12+ quantity break (under the minimum) applies to it: $30.00 → $28.00", polo.items.every(i => i.unitPrice === 28));

    // The PUBLISHED minimum is the one that counts.
    await L.publishShop(d1, "club");
    await admin({ action: "updateProduct", ...TEE, minQty: 20 });
    o = await shop([{ productId: "tee", size: "S", qty: 12 }]);
    ok("after Publish, raising the minimum to 20 without publishing again: 12 tees still go through (the shop shows 12)", o.status === 200);
    cat = await catalog();
    ok("…the catalog still sends 12", cat.catalog.products.find(p => p.id === "tee").minQty === 12);
    await L.publishShop(d1, "club");
    o = await shop([{ productId: "tee", size: "S", qty: 12 }]);
    ok("published: 12 is refused against the 20 (Publish carries minQty)", o.status === 400 && o.body.message === "Club Tee has a minimum of 20 pieces; this order has 12.");
    ok("…and the catalog sends 20", (await catalog()).catalog.products.find(p => p.id === "tee").minQty === 20);
    await admin({ action: "updateProduct", ...TEE, minQty: 12 });
    await L.publishShop(d1, "club");
  }

  console.log("\n=== 5. Staff orders aren't held to it ===");
  let saleId = "";
  {
    let r = await admin({ action: "createLocalSale", org: "club", items: [{ productId: "tee", size: "S", qty: 3 }, { productId: "cap", qty: 1 }], paymentMethod: "Cash", customerName: "Pat Example" });
    saleId = r.body.orderId;
    ok("a Local sale of 3 tees and 1 cap (under 12 and 6) is recorded", r.status === 200 && !!saleId && (await L.getOrderById(d1, saleId)).items.length === 2);
    const line = (await L.getOrderById(d1, saleId)).items.find(i => i.productId === "tee");
    r = await admin({ action: "editOrder", orderId: saleId, updates: [{ itemId: line.sheetRow, productId: "tee", size: "S", qty: 2 }], additions: [{ productId: "cap", qty: 1 }] });
    ok("Edit items taking it further under (2 tees, 2 caps) is saved", r.status === 200 && (await L.getOrderById(d1, saleId)).items.filter(i => !i.cancelDate).map(i => i.qty).join() === "2,1,1");
    d1._raw.exec(`INSERT OR IGNORE INTO customers (name, email, createdAt, updatedAt) VALUES ('Pat Example','pat@example.com','${T}','${T}');`);
    const cust = d1.q("SELECT id FROM customers WHERE email = 'pat@example.com'")[0].id;
    r = await admin({ action: "createEstimate", org: "club", customerId: cust });
    const qid = r.body.id;
    r = await admin({ action: "saveEstimate", id: qid, items: [{ kind: "product", productId: "tee", size: "M", qty: 4 }] });
    ok("a quote with 4 tees (under 12) is saved", r.status === 200 && d1.q("SELECT qty FROM estimate_items WHERE estimateId = ?", qid).map(x => x.qty).join() === "4");
  }

  console.log("\n=== 6. A database before migrations/0123 ===");
  {
    const old = await newDb("0123");
    const h = harness(old);
    const cols = old.q("PRAGMA table_info(products)").map(c => c.name);
    ok("(no minQty column)", !cols.includes("minQty"));
    let r = await h.admin({ action: "createProduct", ...TEE, minQty: 12 });
    ok("createProduct with a minimum still saves the product (the minimum is let go)", r.status === 200 && old.q("SELECT count(*) AS n FROM products WHERE productId = 'tee'")[0].n === 1);
    r = await h.admin({ action: "updateProduct", ...TEE, minQty: 24 });
    ok("…and so does updateProduct", r.status === 200);
    const p = (await h.admin({ action: "listProducts", org: "club" })).body.products.find(x => x.productId === "tee");
    ok("the product reads back with minQty null", p && p.minQty === null);
    r = await h.admin({ action: "updateProduct", ...TEE, minQty: 1 });
    ok("a bad value is still refused there, in words", r.status === 400 && r.body.message === RANGE_MSG);
    const o = await h.shop([{ productId: "tee", size: "S", qty: 1 }]);
    ok("a storefront order of one goes through", o.status === 200);
    const c = await h.catalog();
    ok("the catalog sends no minQty", !Object.prototype.hasOwnProperty.call(c.catalog.products.find(x => x.id === "tee") || { minQty: 1 }, "minQty"));
  }

  console.log("\n=== 7. The shop page: the card's note, the cart's line, Place order held ===");
  {
    const calls = [];
    const vc = new VirtualConsole(); vc.on("jsdomError", () => {});
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("club") + "/", pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.scrollTo = () => {}; win.alert = () => {};
        win.fetch = async (u, opts) => {
          const url = shopOrigin("club") + String(u), body = opts && opts.body ? JSON.parse(opts.body) : null;
          calls.push({ url: String(u), body });
          const waits = [];
          const ctx = { env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
            request: { url, method: opts && opts.method || "GET", json: async () => body, headers: { get: () => null } } };
          L._resetCatalogCacheState();
          const res = String(u).startsWith("/api/catalog") ? await L.catalogGet(ctx) : await L.ordersApi(ctx);
          await Promise.all(waits);
          return reply(res.status, await res.text());
        };
      } });
    const w = dom.window, d = w.document, $ = (id) => d.getElementById(id);
    await wait(() => !!$("price-tee") && !!$("ticketPanel"));
    const card = (pid) => $("price-" + pid).closest(".product");
    const ev = (el, t) => el.dispatchEvent(new w.Event(t, { bubbles: true }));
    ok("Club Tee's card says \"Minimum order: 12 pieces (any sizes)\"", (card("tee").querySelector(".min-qty-note") || {}).textContent === "Minimum order: 12 pieces (any sizes)");
    ok("…Club Polo's says 60, over the 50 a line", (card("polo").querySelector(".min-qty-note") || {}).textContent === "Minimum order: 60 pieces (any sizes)");
    ok("Club Mug, with no minimum, has no note", !!card("mug") && !card("mug").querySelector(".min-qty-note"));
    ok("the note's helper draws nothing for 1, 2.5, null or no product", ["minQtyHtml_({ minQty: 1 })", "minQtyHtml_({ minQty: 2.5 })", "minQtyHtml_({ minQty: null })", "minQtyHtml_(null)"].every(x => w.eval(x) === ""));
    const addSized = (pid, size, qty) => { $("size-" + pid).value = size; ev($("size-" + pid), "change"); $("qty-" + pid).value = String(qty); d.querySelector(`[data-action="add"][data-pid="${pid}"]`).click(); };
    const addFlat = (pid, qty) => { $("qty-" + pid).value = String(qty); d.querySelector(`[data-action="add"][data-pid="${pid}"]`).click(); };
    const lines = () => [...d.querySelectorAll("#ticketPanel .cart-line")];
    const short = (i) => { const s = lines()[i] && lines()[i].querySelector(".min-qty-short"); return s ? s.textContent : ""; };
    const btn = () => $("placeOrderBtn"), hold = () => $("minQtyHold");
    ok("(an empty cart: Place order is off for that, with no minimum's reason)", btn().disabled && !hold());

    addSized("tee", "S", 5);
    ok("5 S tees: under the line, \"Add 7 more to reach the minimum of 12\"", short(0) === "Add 7 more to reach the minimum of 12");
    ok("…Place order is held, saying why: \"Club Tee has a minimum of 12 pieces — add 7 more to place your order.\"", btn().disabled && !!hold() &&
      hold().textContent === "Club Tee has a minimum of 12 pieces — add 7 more to place your order." && btn().getAttribute("aria-describedby") === "minQtyHold");
    addSized("tee", "M", 3);
    ok("3 M tees added: the pieces count both sizes; the line shows on the tee's LAST line only (\"Add 4 more…\")", short(0) === "" && short(1) === "Add 4 more to reach the minimum of 12");
    addFlat("cap", 1);
    ok("a cap (1 of 6): its own line says \"Add 5 more to reach the minimum of 6\"", short(2) === "Add 5 more to reach the minimum of 6");
    ok("…and the reason names the first product in the cart under its minimum (the tee)", /^Club Tee has a minimum of 12 pieces — add 4 more/.test(hold().textContent));
    addFlat("mug", 1);
    ok("a mug (no minimum) has no such line", short(3) === "");
    d.querySelector('.cart-line [data-action="qty"][data-idx="1"][data-d="1"]').click();
    d.querySelector('.cart-line [data-action="qty"][data-idx="1"][data-d="1"]').click();
    d.querySelector('.cart-line [data-action="qty"][data-idx="1"][data-d="1"]').click();
    ok("+ three times on the M line: 11 of 12, \"Add 1 more…\"", short(1) === "Add 1 more to reach the minimum of 12");
    // Pressing Place order with a minimum unmet (the button is held; the click handler says it again, and sends nothing).
    $("custName").value = "Pat Example"; $("custContact").value = "pat@example.com";
    if ($("custPaymentMethod")) { $("custPaymentMethod").value = "Check"; ev($("custPaymentMethod"), "change"); }
    let before = calls.length;
    await w.placeOrder("club"); await pause(30);
    ok("Place order called anyway: the checkout says the reason, and nothing is sent", ($("checkoutMsg") || {}).textContent === "Club Tee has a minimum of 12 pieces — add 1 more to place your order." &&
      !calls.slice(before).some(c => c.url.startsWith("/api/orders") && c.body && !c.body.action));
    d.querySelector('.cart-line [data-action="qty"][data-idx="1"][data-d="1"]').click();
    ok("12 tees: the tee's line goes; the reason now names the cap", short(1) === "" && hold().textContent === "Club Cap has a minimum of 6 pieces — add 5 more to place your order.");
    for (let i = 0; i < 5; i++) d.querySelector('.cart-line [data-action="qty"][data-idx="2"][data-d="1"]').click();
    ok("6 caps: every minimum met — no lines, no reason, Place order on", short(2) === "" && !hold() && !btn().disabled && !btn().hasAttribute("aria-describedby"));

    // The minimum raised and published while the page was open: the server refuses, and its sentence is shown.
    await admin({ action: "updateProduct", ...TEE, minQty: 20 });
    await L.publishShop(d1, "club");
    $("custName").value = "Pat Example"; $("custContact").value = "pat@example.com";
    if ($("custPaymentMethod")) { $("custPaymentMethod").value = "Check"; ev($("custPaymentMethod"), "change"); }
    before = calls.length;
    btn().click();
    await wait(() => calls.slice(before).some(c => c.url.startsWith("/api/orders") && c.body && !c.body.action) && /minimum of 20/.test(d.body.textContent));
    ok("a minimum raised since the page loaded: Place order goes to the server, which refuses it with its own sentence",
      d.body.textContent.includes("Club Tee has a minimum of 20 pieces; this order has 12.") && !d.querySelector(".confirmation"));
    await admin({ action: "updateProduct", ...TEE, minQty: 12 });
    await L.publishShop(d1, "club");

    // A minimum over 50: one line stops at 50, the sizes reach it.
    w.eval("cart.length = 0; cartReprice_(); renderTicket(currentOrg, currentOrgId);");
    addSized("polo", "S", 50);
    ok("50 S polos: the line's + is off at 50, and \"Add 10 more to reach the minimum of 60\"", lines()[0].querySelector('[data-d="1"]').disabled && short(0) === "Add 10 more to reach the minimum of 60");
    w.eval("changeCartQty_(0, 1)");
    ok("…one more on that line is refused with the 50-an-item message, the minimum line still there",
      w.eval("cart[0].qty") === 50 && /You can order up to 50 of an item at a time/.test($("ticketPanel").textContent) && short(0) === "Add 10 more to reach the minimum of 60");
    addSized("polo", "M", 10);
    ok("10 M polos added: 60 across two sizes, Place order on", short(0) === "" && short(1) === "" && !hold() && !btn().disabled);
    $("custName").value = "Pat Example"; $("custContact").value = "pat@example.com";
    if ($("custPaymentMethod")) { $("custPaymentMethod").value = "Check"; ev($("custPaymentMethod"), "change"); }
    before = calls.length;
    btn().click();
    await wait(() => !!d.querySelector(".confirmation"), 300);
    const sentOrder = calls.slice(before).find(c => c.url.startsWith("/api/orders") && c.body && Array.isArray(c.body.items));
    ok("…and the order of 50 + 10 is placed", !!sentOrder && same(sentOrder.body.items.map(i => i.qty), [50, 10]) && !!d.querySelector(".confirmation"));
    w.close();
  }

  console.log("\n=== 8. The admin: the product form ===");
  const sent = [];
  let inflight = 0, scripted = [];
  class Loader extends ResourceLoader { fetch(url) { const m = String(url).match(/\/(admin(?:-[a-z]+)?\.js)(\?|$)/); return Promise.resolve(Buffer.from(m ? read("public/" + m[1]) : "")); } }
  const avc = new VirtualConsole(); avc.sendTo(console, { omitJSDOMErrors: true });
  const adom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: avc, url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true,
    beforeParse(win) {
      win.confirm = () => true; win.scrollTo = () => {};
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (!u.includes("/api/orders")) return reply(404, JSON.stringify({ status: "error", message: "not here" }));
        sent.push(b); inflight++;
        try {
          if (scripted.length && scripted[0].action === b.action) { const s = scripted.shift(); return reply(200, JSON.stringify(s.body)); }
          const r = await admin(b); return reply(r.status, JSON.stringify(r.body));
        } finally { inflight--; }
      };
    } });
  const aw = adom.window, ad = aw.document, id = (x) => ad.getElementById(x);
  await pause(150);
  await aw.loadAdminScript();
  const toasts = [];
  aw.showToast = (m, isErr) => toasts.push({ m: String(m), err: !!isErr });
  aw.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }]; window._adminOrgRegistry = [{ orgId: "club", name: "Example Club" }]; setAdminTimeZone_("America/Chicago");');
  aw.eval(roles.asRole("admin"));
  const idle = async () => { for (let calm = 0, i = 0; calm < 3 && i < 500; i++) { await pause(10); calm = inflight === 0 ? calm + 1 : 0; } };
  const aev = (el, t) => el.dispatchEvent(new aw.Event(t, { bubbles: true }));
  const appEl = () => id("app");
  const note = () => id("prodFormMinQtyNote");
  const typeMin = (v) => { const b = id("prodFormMinQty"); b.value = String(v); aev(b, "input"); };
  const saveForm = async () => { sent.length = 0; ad.querySelector('[data-admin-action="submitProductForm"]').click(); await pause(30); await idle(); };
  const saved = () => sent.filter(b => b.action === "updateProduct" || b.action === "createProduct").pop();
  {
    aw.renderProductForm(appEl(), "club", await productOf("tee")); await pause(80);
    ok("the product form has a \"Minimum order (pieces)\" box, filled with the saved 12", !!id("prodFormMinQty") && id("prodFormMinQty").value === "12" &&
      ad.querySelector('label[for="prodFormMinQty"]').textContent === "Minimum order (pieces)");
    ok("…2 to 1,000 whole pieces, \"None\" when empty, described by its help text", id("prodFormMinQty").min === "2" && id("prodFormMinQty").max === "1000" && id("prodFormMinQty").step === "1" &&
      id("prodFormMinQty").placeholder === "None" && id("prodFormMinQty").getAttribute("aria-describedby") === "prodFormMinQtyHelp");
    ok("…the help says what it does and that staff orders are only warned", /all sizes and colors together \(2 to 1,000; leave empty for none\)/.test(id("prodFormMinQtyHelp").textContent) &&
      /Local sales, Edit items and quotes aren't held to it — they show a warning\./.test(id("prodFormMinQtyHelp").textContent));
    ok("…next to the quantity breaks", !!id("qtyBreaksSection") && !!id("minQtySection"));
    ok("no quantity break below it, and reachable (3 sizes): no note", note().style.display === "none" && note().textContent === "");
    typeMin(1);
    await saveForm();
    ok("Save with 1: the form says \"" + RANGE_MSG + "\", focus on the box, nothing sent",
      id("prodFormError").textContent === RANGE_MSG && ad.activeElement === id("prodFormMinQty") && !saved());
    typeMin("12.5");
    await saveForm();
    ok("…and with 12.5", id("prodFormError").textContent === RANGE_MSG && !saved());
    typeMin("1001");
    await saveForm();
    ok("…and with 1,001", id("prodFormError").textContent === RANGE_MSG && !saved());
    typeMin("");
    await saveForm();
    ok("Save with the box empty sends minQty null, and the minimum is gone", !!saved() && saved().minQty === null && row("tee").minQty === null);
    aw.renderProductForm(appEl(), "club", await productOf("tee")); await pause(80);
    ok("…drawn again, the box is empty", id("prodFormMinQty").value === "");
    typeMin("12");
    await saveForm();
    ok("Save with 12 sends 12, saved", !!saved() && saved().minQty === 12 && row("tee").minQty === 12);
  }
  {
    aw.renderProductForm(appEl(), "club", await productOf("polo")); await pause(80);
    ok("Club Polo (minimum 60, a break at 12): \"The quantity break from 12 pieces is below the minimum of 60. That's allowed, but online orders always start at 60, so it only matters for staff orders.\"",
      note().textContent === "The quantity break from 12 pieces is below the minimum of 60. That's allowed, but online orders always start at 60, so it only matters for staff orders." && note().style.display === "");
    typeMin(12);
    ok("a minimum of 12 (the break at 12 isn't below it): no note", note().style.display === "none");
    typeMin(150);
    ok("150: both breaks are below (plural), and 150 can't be reached with two sizes — both notes, one after the other",
      note().textContent === "Quantity breaks from 12, 100 pieces are below the minimum of 150. That's allowed, but online orders always start at 150, so they only matter for staff orders. " +
        "Customers can order at most 50 of each size and color online — 2 choices, 100 pieces at most — so this minimum can't be reached.");
    const rowMin = ad.querySelectorAll("#qtyBreakRows .qtyBreakMin")[1];
    rowMin.value = "200"; aev(rowMin, "input");
    ok("a break moved above it (200) leaves only the one below", /^The quantity break from 12 pieces is below the minimum of 150\./.test(note().textContent));
    typeMin("");
    ok("the box emptied: no note", note().style.display === "none" && note().textContent === "");
    typeMin(60); rowMin.value = "100"; aev(rowMin, "input");
    await saveForm();
    ok("a break below the minimum doesn't stop Save: the minimum of 60 is sent and saved", !!saved() && saved().minQty === 60 && row("polo").minQty === 60 &&
      same(saved().qtyBreaks.map(b => b.minQty), [12, 100]) && !(id("prodFormError") && id("prodFormError").textContent));
  }
  {
    const old = await productOf("mug"); delete old.minQty;
    aw.renderProductForm(appEl(), "club", old); await pause(80);
    ok("a product from a server before 0123 (no minQty field): no box", !id("minQtySection") && !id("prodFormMinQty"));
    await saveForm();
    ok("…and Save sends no minQty at all", !!saved() && !Object.prototype.hasOwnProperty.call(saved(), "minQty"));
    aw.renderProductForm(appEl(), "club", null); await pause(80);
    ok("a new product's form has the box, empty", !!id("prodFormMinQty") && id("prodFormMinQty").value === "");
    ok("the staff warnings' helper: nothing for a product without a minimum, one at 0 pieces, or one it can't find",
      aw.eval(`minQtyWarnings_(new Map([["mug", 1], ["tee", 0], ["gone", 1]]), [{ productId: "mug", name: "Club Mug", minQty: null }, { productId: "tee", name: "Club Tee", minQty: 12 }]).length`) === 0);
    ok("…takes the products by id, as a list or an object, and says \"1 piece\" for one", aw.eval(`JSON.stringify(minQtyWarnings_(new Map([["cap", 1]]), { cap: { id: "cap", name: "Club Cap", minQty: 6 } }))`) ===
      JSON.stringify(["Below the shop's minimum of 6: Club Cap has 1 piece."]));
  }

  console.log("\n=== 9. The admin: warnings on Local sale, Edit items and a quote ===");
  {
    const form = () => id("localSaleForm");
    const lsLines = () => [...ad.querySelectorAll("#lsLines .ls-line")];
    const fld = (line, name) => line.querySelector(`[data-f="${name}"]`);
    const pick = (line, pid) => { fld(line, "product").value = pid; aev(fld(line, "product"), "change"); };
    const qty = (line, n) => { fld(line, "qty").value = String(n); aev(fld(line, "qty"), "input"); };
    const sizeOf = (line, z) => { fld(line, "size").value = z; aev(fld(line, "size"), "change"); };
    const ls = () => id("lsMinNote");
    const closed = aw.createLocalSale("club");
    await wait(() => !!form());
    ok("(the Local sale form opens; no warning yet)", !!ls() && ls().style.display === "none" && ls().getAttribute("role") === "status");
    pick(lsLines()[0], "tee"); sizeOf(lsLines()[0], "S"); qty(lsLines()[0], 3);
    ok("3 tees: \"Below the shop's minimum of 12: Club Tee has 3 pieces. Online orders are held to it; this one isn't.\"",
      ls().style.display === "" && ls().textContent === "Below the shop's minimum of 12: Club Tee has 3 pieces. Online orders are held to it; this one isn't.");
    id("lsAddLine").click();
    pick(lsLines()[1], "cap"); qty(lsLines()[1], 1);
    ok("a cap added (1 of 6): both, one after the other", ls().textContent === "Below the shop's minimum of 12: Club Tee has 3 pieces. Below the shop's minimum of 6: Club Cap has 1 piece. Online orders are held to it; this one isn't.");
    id("lsAddLine").click();
    pick(lsLines()[2], "tee"); sizeOf(lsLines()[2], "M"); qty(lsLines()[2], 9);
    ok("9 M tees on another item: 12 tees across the two, so only the cap is left", ls().textContent === "Below the shop's minimum of 6: Club Cap has 1 piece. Online orders are held to it; this one isn't.");
    id("lsPayment").value = "Cash"; id("lsName").value = "Pat Example";
    sent.length = 0;
    form().querySelector(".admin-pass-submit").click();
    await wait(() => !form()); await closed; await idle();
    const rec = sent.find(b => b.action === "createLocalSale");
    ok("Record sale isn't stopped by it: the sale with 1 cap is recorded", !!rec && toasts.some(t => /^Local sale recorded — /.test(t.m) && !t.err));
  }
  {
    const order = await L.getOrderById(d1, saleId);
    const products = (await admin({ action: "listProducts", org: "club" })).body.products;
    const pending = aw.showEditOrderModal(order, products);
    await pause(40);
    const en = () => id("editOrderMinNote");
    ok("Edit items on the sale (2 tees, 2 caps) warns about both", !!en() && en().style.display === "" && en().getAttribute("role") === "status" &&
      en().textContent === "Below the shop's minimum of 12: Club Tee has 2 pieces. Below the shop's minimum of 6: Club Cap has 2 pieces. Online orders are held to it; this one isn't.");
    const ov = en().closest(".admin-pass-overlay");
    const teeQty = ov.querySelector('input[data-field="qty"][data-rowidx="0"]');
    teeQty.value = "60"; aev(teeQty, "change");
    ok("the tee's line raised: Edit items holds a line at 50 (its own limit), 50 is over 12, so only the cap is left",
      ov.querySelector('input[data-field="qty"][data-rowidx="0"]').value === "50" && en().textContent === "Below the shop's minimum of 6: Club Cap has 2 pieces. Online orders are held to it; this one isn't.");
    ov.querySelector('[data-edit-action="remove"][data-rowidx="1"]').click(); await pause(10);
    ok("a cap line taken off: its pieces stop counting (1 cap left)", en().textContent === "Below the shop's minimum of 6: Club Cap has 1 piece. Online orders are held to it; this one isn't.");
    id("editOrderSave").click();
    const result = await pending;
    ok("…and Save isn't stopped by it", !!result && result.updates.length >= 1);
  }
  {
    const qid = d1.q("SELECT id FROM estimates ORDER BY id DESC LIMIT 1")[0].id;
    aw.location.hash = "#quotes/" + qid;
    await wait(() => !!id("qtForm"), 600);
    const qn = () => id("qtMinNote");
    ok("a quote with 4 tees, opened: no warning until the shop's products are loaded in this visit", !!id("qtForm") && (!qn() || qn().style.display === "none"));
    const nModals = ad.querySelectorAll(".admin-modal").length;
    id("qtAddProduct").click();
    await wait(() => ad.querySelectorAll(".admin-modal").length === nModals + 1 && !!ad.querySelector(".admin-modal #qtProdForm"));
    const pm = [...ad.querySelectorAll(".admin-modal")].pop();
    const choose = (sel, v) => { const el = pm.querySelector(sel); el.value = v; aev(el, "change"); };
    choose("#qtProd", "tee"); choose("#qtProdSize", "S");
    pm.querySelector("#qtProdQty").value = "3";
    sent.length = 0;
    pm.querySelector("#qtProdForm").dispatchEvent(new aw.Event("submit", { cancelable: true }));
    await wait(() => !pm.isConnected && sent.some(b => b.action === "saveEstimate")); await idle(); await pause(50);
    ok("a line of 3 S tees added (7 across the quote's lines): \"Below the shop's minimum of 12: Club Tee has 7 pieces. Online orders are held to it; this one isn't.\"",
      !!qn() && qn().style.display === "" && qn().getAttribute("role") === "status" && qn().textContent === "Below the shop's minimum of 12: Club Tee has 7 pieces. Online orders are held to it; this one isn't.");
    ok("…and the quote is saved with both lines all the same", d1.q("SELECT qty FROM estimate_items WHERE estimateId = ? ORDER BY position", qid).map(x => x.qty).join() === "4,3");
  }
  finished = true;
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
