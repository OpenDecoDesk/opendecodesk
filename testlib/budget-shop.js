// A shop with everything switched on, for the tests that count D1 queries (testlib/query-count.js): 24 products of
// every kind (each with its own graphics, printed transfers, blanks and finished stock), sales tax added on top, a
// shipping surcharge, rush, scheduling, codes, gift cards, Net 30, email and Stripe. Every shop, person and key is invented.
//
//   const S = await budgetShop();
//   S.env, S.d1 (uncounted), S.db (functions/_lib/db.js), S.worker
//   await S.shop({ …order })            one request from the shop's page, as a new isolate serves it
//   await S.admin({ action: … })        one from a signed-in Admin
//   S.cart(n)                           a cart of n lines, each another product
//   await S.placed(n, lines)            n orders, already placed
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createD1 } = require("./d1-shim.js");
const { countD1, startWorker } = require("./query-count.js");
const { seedSession } = require("./platform-db.js");
const { shopOrigin, ADMIN_ORIGIN } = require("./hosts.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./mail-mock");

const BUDGET = 45;     // the most queries a request may make: Cloudflare stops one at 50 on the Free plan
const MAX_CART = 20;   // orders.js: an online order has at most 20 lines
const PRODUCTS = 24;
const SIZES = ["S", "M", "L", "XL"];

// The outside world: email, Stripe and the carrier's rates.
const mail = [], stripe = [];
function fakeInternet() {
  const answer = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o), headers: { get: () => null } });
  globalThis.fetch = async (url, init) => {
    const u = String(url && url.url ? url.url : url);
    if (captureMail(u, init, mail)) return MAIL_OK;
    if (u.startsWith("https://api.stripe.com/")) {
      stripe.push({ url: u, body: Object.fromEntries(new URLSearchParams(String((init && init.body) || ""))) });
      if (/payment_intents|charges|balance_transactions/.test(u)) return answer({ id: "pi_example", latest_charge: { id: "ch_example", balance_transaction: { id: "txn_example", fee: 90 } }, balance_transaction: { fee: 90 }, fee: 90 });
      return answer({ id: "cs_example_" + stripe.length, url: "https://checkout.stripe.test/" + stripe.length, status: "open" });
    }
    if (u.startsWith("https://api.goshippo.com/")) return answer({ rates: [{ amount: "8.40", provider: "USPS", servicelevel: { name: "Ground" }, currency: "USD", estimated_days: 3 }] });
    throw new Error("unexpected fetch " + u);
  };
}

async function budgetShop({ products = PRODUCTS } = {}) {
  fakeInternet();
  const d1 = await createD1();
  d1._raw.exec(fs.readFileSync(path.join(__dirname, "../schema.sql"), "utf8"));
  const db = await import("../functions/_lib/db.js");
  const now = new Date().toISOString();
  const env = { SIGNING_SECRET: "a-signing-secret-for-tests-only", PROXY_ADMIN_PASSPHRASE: "a-passphrase-for-tests-only", ROOT_DOMAIN: "example.com", STRIPE_SECRET_KEY: "sk_test_example", STRIPE_WEBHOOK_SECRET: "whsec_example",
    SHIPPO_API_KEY: "shippo_test_example", SHIP_FROM_ZIP: "80202", OWNER_EMAIL: "owner@example.com", ...MAIL_ENV };

  await db.createOrg(d1, { orgId: "club", subdomain: "club", name: "Example Club", ready: true, shippingEnabled: true, showShipEstimate: true });
  await db.setOrgDeliveryOptions(d1, "club", [{ type: "pickup", label: "Local pickup" }, { type: "shipping", label: "Shipping" }]);
  await db.setLocaleSettings(d1, { timeZone: "America/Denver" });
  await db.setBusinessProfile(d1, { name: "Example Embroidery", email: "shop@example.com" }).catch(() => {});
  await db.setSalesTaxSettings(d1, { rateBps: 800, jurisdiction: "CO", taxMode: "exclusive" });
  await db.setPricingSettings(d1, { cardPctBps: 290, cardFixedCents: 30, suppliesCents: 0, targetHourlyCents: null, targetIncomeCents: null, shipSurchargeCents: 100, largeOrderDiscount: true });
  await db.setRushSettings(d1, { rule: { mode: "fixed", amount: 15 }, taxable: true });
  await db.setDiscountRules(d1, { multiple: true });
  await db.setGlobalSettings(d1, { enabledPayments: { card: true, venmo: true, zelle: true, check: true, giftCard: true, net30: true } });

  d1._raw.exec(`INSERT INTO capacity_resources (kind, name, weekJson, createdAt) VALUES ('person', 'Pat', '{"mon":480,"tue":480,"wed":480,"thu":480,"fri":480}', '${now}');`);
  const vendor = (id, name) => d1._raw.exec(`INSERT INTO vendors (id, name, forBlanks, createdAt, updatedAt, freeShipOverCents) VALUES (${id}, '${name}', 1, '${now}', '${now}', 100)`);
  vendor(901, "Example Blanks Co"); vendor(902, "Sample Supply");

  for (let i = 0; i < products; i++) {
    const id = "p" + i, blankId = 500 + i;
    d1._raw.exec(`INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (${blankId}, 'Example blank ${i}', '${i % 2 ? "Example Blanks Co" : "Sample Supply"}', '${now}', '${now}')`);
    const transferId = await db.createTransfer(d1, { name: "Sheet " + i });
    const graphic = await db.createGraphic(d1, "club", { name: "Mark " + i, kind: "transfer", transferId, tier: "medium", inkColors: ["White"] });
    const second = await db.createGraphic(d1, "club", { name: "Back mark " + i, kind: "transfer", transferId, tier: null });
    const base = { productId: id, name: "Example product " + i, type: i % 2 ? "shirt" : "cap", visible: true, noDesignNeeded: true, weightOz: 6, reorderQr: String(transferId) };
    const kind = i % 4;
    if (kind === 0) await db.createProduct(d1, "club", { ...base, pricingMode: "sized", sizePricing: Object.fromEntries(SIZES.map(z => [z, 20])), qtyBreaks: [{ minQty: 12, off: 2 }], fixedTransfers: [{ locationId: 1, graphicId: second, ink: "" }] });
    else if (kind === 1) await db.createProduct(d1, "club", { ...base, pricingMode: "flat", flatPrice: 24, configurable: true, garmentColors: ["Navy", "Red"],
      locations: [{ key: "front", label: "Front", graphicIds: [graphic, second] }, { key: "back", label: "Back", graphicIds: [second] }] });
    else if (kind === 2) await db.createProduct(d1, "club", { ...base, pricingMode: "flat", flatPrice: 18, customDesign: "transfer", customDesignPrice: 5 });
    else await db.createProduct(d1, "club", { ...base, pricingMode: "flat", flatPrice: 15, personalizationPrice: 4 });
    for (const color of kind === 1 ? ["Navy", "Red"] : [""]) for (const size of kind === 0 ? SIZES : ["OSFA"]) {
      d1._raw.exec(`INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (${blankId}, '${color}', '${size}', 0, 500);
        INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club', '${id}', '${color}', '${size}', ${blankId}, '${color}', '${size}');`);
    }
    // Finished stock on the shelf for some.
    if (kind === 0 || kind === 3) d1._raw.exec(`INSERT INTO ready_to_ship (orgId, productId, size, quantity, updatedAt) VALUES ('club', '${id}', '${kind === 0 ? "M" : ""}', 3, '${now}')`);
    if (kind === 2) d1._raw.exec(`INSERT INTO customer_design_uploads (id, orgId, productId, fileKey, fileName, fileExt, contentType, bytes, width, height, createdAt)
      VALUES ('${uploadId(i)}', 'club', '${id}', 'customer/${i}.png', 'art${i}.png', 'png', 'image/png', 100, 1000, 1000, '${now}')`);
  }
  await db.publishShop(d1, "club", "test");

  // Someone signed in as an Admin.
  const token = "sess_" + crypto.randomBytes(24).toString("hex");
  await seedSession(d1, token, new Date(Date.now() + 3600e3).toISOString());

  env.DB = countD1(d1);
  const S = { env, d1, db, mail, stripe, graphics: null, worker: await startWorker() };
  const graphicOf = (i, name) => d1.q("SELECT id FROM graphics WHERE name = ?", name + " " + i)[0].id;
  // One line for product p<i>: what a shopper would send for its kind.
  S.line = (i, qty = 2) => {
    const kind = i % 4, productId = "p" + i;
    if (kind === 0) return { productId, size: "M", qty };
    if (kind === 1) return { productId, size: "OSFA", qty, config: { garmentColor: "Navy", locations: [{ location: "front", graphicId: graphicOf(i, "Mark"), ink: "White" }, { location: "back", graphicId: graphicOf(i, "Back mark") }] } };
    if (kind === 2) return { productId, size: "OSFA", qty, customUploadId: uploadId(i) };
    return { productId, size: "OSFA", qty, personalized: true, persName: "Sam" };
  };
  S.cart = (n, qty) => Array.from({ length: n }, (_, i) => S.line(i % products, qty));
  // Each request below starts a new isolate unless `warm`.
  const run = async (url, opts, warm) => { if (!warm) { S.worker = await startWorker(); env.DB = countD1(d1); } return S.worker.send(env, url, opts); };
  S.shopUrl = shopOrigin("club");
  S.shop = (body, { warm, path: p = "/api/orders", method, headers } = {}) => run(S.shopUrl + p, { body, method, headers }, warm);
  S.admin = (body, { warm, path: p = "/api/orders" } = {}) => run(ADMIN_ORIGIN + p, { body, headers: { Cookie: "__Host-odd_admin=" + token } }, warm);
  // The proof of a password typed again, for voiding or deleting an order ("void:<orderId>").
  S.confirm = async (purpose) => (await import("../functions/_lib/adminAuth.js")).signActionConfirm(env, d1.q("SELECT userId FROM admin_sessions")[0].userId, token, purpose);
  // A Stripe webhook, signed.
  S.stripeEvent = (type, object) => {
    const body = JSON.stringify({ id: "evt_" + crypto.randomBytes(6).toString("hex"), type, created: Math.floor(Date.now() / 1000), data: { object } }), t = Math.floor(Date.now() / 1000);
    const v1 = crypto.createHmac("sha256", env.STRIPE_WEBHOOK_SECRET).update(t + "." + body).digest("hex");
    return S.shop(body, { path: "/api/stripe-webhook", method: "POST", headers: { "Stripe-Signature": `t=${t},v1=${v1}` } });
  };
  S.lines = (...orderIds) => d1.q("SELECT * FROM order_items WHERE cancelDate IS NULL AND orderId IN (SELECT value FROM json_each(?)) ORDER BY id", JSON.stringify(orderIds));
  // n orders placed one after another, without the shop's limit on orders an hour.
  S.placed = async (n, lines, extra) => {
    const ids = [];
    for (let i = 0; i < n; i++) {
      d1._raw.exec("DELETE FROM rate_limits");
      const o = S.order(lines, extra), r = await S.shop(o, { warm: true });
      if (r.status !== 200) throw new Error("order not placed: " + JSON.stringify(r.body));
      ids.push(o.orderId);
    }
    d1._raw.exec("DELETE FROM rate_limits");
    return ids;
  };
  let seq = 0;
  S.order = (n, extra = {}, qty) => ({ orderId: "B-" + (++seq) + "-" + n, orgId: "club", customerName: "Alex Sample", contact: "alex@example.com", paymentMethod: "Venmo",
    deliveryOptionId: "pickup", items: S.cart(n, qty), ...extra });
  return S;
}
const uploadId = (i) => crypto.createHash("md5").update("upload" + i).digest("hex");

module.exports = { budgetShop, MAX_CART, BUDGET };
