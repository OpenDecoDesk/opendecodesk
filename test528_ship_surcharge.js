const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");
const { ADMIN_ORIGIN, shopOrigin } = require("./testlib/hosts.js");

// The shipping surcharge and the large order discount (migrations/0132), through the real db.js, capacity.js and
// orders.js on sql.js, and catalog.js's toClientProduct:
//   * the setting (Global settings → Pricing: shipSurchargeCents, largeOrderDiscount), kept when a call doesn't send it;
//   * priceItem adds it per piece to the base, before a quantity break, never to a download or a piece priced at nothing,
//     and the shop page's prices (toClientProduct) carry the same amount;
//   * the blanks an order must buy, by vendor (getShipEstimateInputs' buys), and largeOrderQualifies: every vendor at its
//     own free shipping, or no discount;
//   * the storefront's public largeOrderDiscount action, and a placed order: the surcharge on each line, the discount
//     booked with the order's discount (after a code, never more than the goods), its note and the email;
//   * the order's profit counts the surcharge as shipping.
// Invented shop, vendors and people only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const mail = [];
global.fetch = async (url, init) => { if (captureMail(url, init, mail)) return MAIL_OK; throw new Error("unexpected fetch " + url); };
const M = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test'; const adminUser = () => null;\n" +
  "const rateLimited = async (env, bucket) => { (globalThis.__rl528 = globalThis.__rl528 || []).push(bucket); return { blocked: false }; }; const rateLimitResponse = () => null; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { acme: 'acme' }, orgs: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({});\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/_lib/capacity.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, createProduct, getOrderById, priceItem, priceLookups, setPricingSettings, getPricingSettings, getPricingSettingsView, listVendors, largeOrderQualifies, " +
  "getShipEstimateInputs, setOrgDeliveryOptions, cleanDeliveryOptions, getProductsByOrg, saveDiscountCode, getOrderProfit, shipSurchargeOn_, getPublicCatalogMeta };")();
const toClientProduct = new Function(strip(read("functions/api/catalog.js")) + "\nreturn toClientProduct;")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const FEES = { cardPctBps: 290, cardFixedCents: 30, suppliesCents: 0, targetHourlyCents: null, targetIncomeCents: null };

(async () => {
  const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, accent, createdAt, updatedAt, ready) VALUES ('acme','acme','Example Club','#1E7A4C','t','t',1);`);
  await M.setOrgDeliveryOptions(d1, "acme", M.cleanDeliveryOptions([{ type: "pickup" }]).options);
  const mk = (p) => M.createProduct(d1, "acme", Object.assign({ visible: true, noDesignNeeded: true }, p));
  await mk({ productId: "cap", type: "cap", name: "Example Cap", pricingMode: "flat", flatPrice: 22 });
  await mk({ productId: "tee", type: "shirt", name: "Example Tee", pricingMode: "sized", sizePricing: { S: 20, M: 20 }, qtyBreaks: [{ minQty: 12, off: 2 }] });
  await mk({ productId: "free", type: "other", name: "Example Sticker", pricingMode: "flat", flatPrice: 0 });
  const env = { DB: d1, SIGNING_SECRET: "s", TIMEZONE: "America/New_York", ...MAIL_ENV };
  const ctx = (request) => ({ env, request, waitUntil: (p) => Promise.resolve(p).catch(() => {}) });
  const post = async (url, body) => { const res = await M.ordersApi(ctx({ url, json: async () => body, headers: { get: () => null } })); return { status: res.status, body: JSON.parse(await res.text()) }; };
  const shop = (body) => post(shopOrigin("acme") + "/api/orders", body);
  const price = (productId, size, qty, opts = {}) => M.priceItem(d1, "acme", productId, size, qty, false, null, { lookups: M.priceLookups(), ...opts });

  console.log("=== The setting ===");
  ok("off to start: no surcharge, the discount ticked", (await M.getPricingSettings(d1)).shipSurchargeCents === 0 && (await M.getPricingSettings(d1)).largeOrderDiscount === true);
  ok("nothing added while it's off", (await price("cap", "OSFA", 1)).unitPrice === 22 && (await price("cap", "OSFA", 1)).surchargeCents === 0);
  await M.setPricingSettings(d1, { ...FEES, shipSurchargeCents: 300, largeOrderDiscount: true });
  ok("$3.00 saved, and shown in dollars", (await M.getPricingSettingsView(d1)).shipSurcharge === 3);
  await M.setPricingSettings(d1, { ...FEES, cardPctBps: 300 });
  ok("a call that only changes the fees keeps the surcharge and the tick", (await M.getPricingSettings(d1)).shipSurchargeCents === 300 && (await M.getPricingSettings(d1)).largeOrderDiscount === true);
  let threw = null;
  try { await M.setPricingSettings(d1, { ...FEES, shipSurchargeCents: 5001 }); } catch (e) { threw = e; }
  ok("over $50.00 is refused", threw && /out of range/.test(threw.message) && (await M.getPricingSettings(d1)).shipSurchargeCents === 300);
  ok("the catalog carries it for catalog.js (and the tick)", (await M.getPublicCatalogMeta(d1)).shipSurchargeCents === 300 && (await M.getPublicCatalogMeta(d1)).largeOrderDiscount === true);

  console.log("\n=== Prices ===");
  let p = await price("cap", "OSFA", 1);
  ok("a $22.00 cap is priced $25.00, $3.00 of it the surcharge", p.unitPrice === 25 && p.listUnitPrice === 25 && p.surchargeCents === 300);
  p = await price("tee", "M", 1);
  ok("a sized tee: $23.00", p.unitPrice === 23 && p.surchargeCents === 300);
  p = await price("tee", "M", 12);
  ok("12 tees: the $2.00 break comes off the surcharged base ($21.00)", p.unitPrice === 21 && p.listUnitPrice === 23 && p.breakOff === 2);
  p = await price("free", "OSFA", 1);
  ok("a piece priced at nothing stays free", p.unitPrice === 0 && p.surchargeCents === 0);
  ok("a download never gets it", M.shipSurchargeOn_({ digital: 1 }, 1000, 300) === 0 && M.shipSurchargeOn_({ digital: true }, 1000, 300) === 0 && M.shipSurchargeOn_({ digital: 0 }, 1000, 300) === 300);
  const prods = await M.getProductsByOrg(d1, "acme"), by = (id) => prods.find(x => x.productId === id);
  const capP = by("cap"), teeP = by("tee"), freeP = by("free");
  ok("the shop page's prices carry the same $3.00", toClientProduct(capP, 300).flatPrice === 25 && same(toClientProduct(teeP, 300).sizePricing, { S: 23, M: 23 }) && toClientProduct(freeP, 300).flatPrice === 0);
  ok("…and without the setting they're the products' own", toClientProduct(capP).flatPrice === 22 && toClientProduct(capP, 0).flatPrice === 22);
  ok("…never naming the surcharge", !/surcharge/i.test(JSON.stringify(toClientProduct(capP, 300))));
  ok("…a download's price is its own", toClientProduct({ ...capP, digital: true }, 300).flatPrice === 22);
  ok("…and color price groups too", same(toClientProduct({ ...capP, configurable: true, colorGroups: [{ label: "Neon", colors: ["Lime"], flatPrice: 24 }] }, 300).colorGroups[0].flatPrice, 27));

  console.log("\n=== The blanks an order must buy ===");
  d1._raw.exec(`INSERT INTO vendors (id, name, forBlanks, createdAt, updatedAt, freeShipOverCents) VALUES (1,'Example Blanks Co',1,'t','t',10000);
    INSERT INTO vendors (id, name, forBlanks, createdAt, updatedAt, freeShipOverCents) VALUES (2,'Sample Supply',1,'t','t',50000);
    INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (1,'Example cap blank','Example Blanks Co','t','t');
    INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (2,'Example tee blank','Sample Supply','t','t');
    INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (1,'','OSFA',5,500);
    INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (2,'','M',0,400);
    INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('acme','cap','','OSFA',1,'','OSFA');
    INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('acme','tee','','M',2,'','M');`);
  let inp = await M.getShipEstimateInputs(d1, "acme", [{ productId: "cap", size: "OSFA", qty: 5 }]);
  ok("5 caps with 5 in stock: nothing to buy", same(inp.buys, []) && inp.needsBlanks === false);
  inp = await M.getShipEstimateInputs(d1, "acme", [{ productId: "cap", size: "OSFA", qty: 25 }]);
  ok("25 caps: 20 to buy from its vendor at $5.00 — $100.00", same(inp.buys, [{ vendor: "Example Blanks Co", known: true, qty: 20, cents: 10000 }]));
  const vendors = await M.listVendors(d1);
  ok("$100.00 reaches that vendor's free shipping over $100.00", M.largeOrderQualifies(inp.buys, vendors) === true);
  ok("$99.99 doesn't", M.largeOrderQualifies([{ vendor: "Example Blanks Co", known: true, qty: 20, cents: 9999 }], vendors) === false);
  inp = await M.getShipEstimateInputs(d1, "acme", [{ productId: "cap", size: "OSFA", qty: 25 }, { productId: "tee", size: "M", qty: 10 }]);
  ok("two vendors: each listed", inp.buys.length === 2 && inp.buys[1].vendor === "Sample Supply" && inp.buys[1].cents === 4000);
  ok("…one short of its free shipping: no discount", M.largeOrderQualifies(inp.buys, vendors) === false);
  ok("…both over theirs: the discount", M.largeOrderQualifies([...inp.buys.slice(0, 1), { vendor: "Sample Supply", known: true, qty: 200, cents: 80000 }], vendors) === true);
  ok("nothing to buy: no discount", M.largeOrderQualifies([], vendors) === false);
  ok("a blank with no vendor, or a line with no blank: no discount", M.largeOrderQualifies([...inp.buys.slice(0, 1), { vendor: "", known: false, qty: 5, cents: 0 }], vendors) === false);
  inp = await M.getShipEstimateInputs(d1, "acme", [{ productId: "free", size: "OSFA", qty: 3 }]);
  ok("…a product with no linked blank counts as one", same(inp.buys, [{ vendor: "", known: false, qty: 3, cents: 0 }]));
  d1._raw.exec("UPDATE vendors SET freeShipOverCents = NULL, freeShipMinQty = 20 WHERE id = 1");
  ok("free shipping by pieces: 20 pieces reach it", M.largeOrderQualifies([{ vendor: "Example Blanks Co", known: true, qty: 20, cents: 1 }], await M.listVendors(d1)) === true);
  d1._raw.exec("UPDATE vendors SET noFreeShipping = 1 WHERE id = 1");
  ok("a vendor with no free shipping never qualifies", M.largeOrderQualifies([{ vendor: "Example Blanks Co", known: true, qty: 2000, cents: 10000000 }], await M.listVendors(d1)) === false);
  d1._raw.exec("UPDATE vendors SET noFreeShipping = 0, freeShipOverCents = 10000, freeShipMinQty = NULL WHERE id = 1");

  console.log("\n=== The cart's large order discount ===");
  globalThis.__rl528 = [];
  let r = await shop({ action: "largeOrderDiscount", orgId: "acme", items: [{ productId: "cap", size: "OSFA", qty: 25 }] });
  ok("25 caps: $75.00 off (25 × $3.00), the answer that alone", r.status === 200 && same(r.body, { status: "ok", ok: true, cents: 7500 }));
  ok("…rate-limited in its own bucket", same(globalThis.__rl528, ["large_order"]));
  r = await shop({ action: "largeOrderDiscount", orgId: "acme", items: [{ productId: "cap", size: "OSFA", qty: 10 }] });
  ok("10 caps (5 to buy, $25.00): nothing off", same(r.body, { status: "ok", ok: true, cents: 0 }));
  r = await shop({ action: "largeOrderDiscount", orgId: "acme", items: [{ productId: "cap", size: "OSFA", qty: 25 }, { productId: "tee", size: "M", qty: 10 }] });
  ok("caps and tees, the tees' vendor short of its free shipping: nothing off", r.body.cents === 0);
  ok("a cart that isn't one: nothing off", (await shop({ action: "largeOrderDiscount", orgId: "acme", items: [] })).body.cents === 0 &&
    (await shop({ action: "largeOrderDiscount", orgId: "acme", items: [{ productId: "nope", qty: 1 }] })).body.cents === 0);
  ok("from the admin's address: refused", (await post(ADMIN_ORIGIN + "/api/orders", { action: "largeOrderDiscount", orgId: "acme", items: [{ productId: "cap", size: "OSFA", qty: 25 }] })).status === 403);

  console.log("\n=== Placing an order ===");
  let seq = 0;
  const order = async (items, extra = {}) => { const orderId = "L-" + (++seq);
    const res = await shop(Object.assign({ orderId, orgId: "acme", customerName: "Alex Sample", contact: "alex@example.com", paymentMethod: "Venmo", deliveryOptionId: "pickup", items }, extra));
    return { r: res, orderId, o: res.status === 200 ? await M.getOrderById(d1, orderId) : null }; };
  let o = await order([{ productId: "cap", size: "OSFA", qty: 10 }]);
  ok("10 caps: $250.00 and no discount", o.r.status === 200 && o.o.subtotal === 250 && !(o.o.discountAmount > 0) && o.o.largeOrderDiscount === 0);
  ok("…each line keeps its surcharge ($30.00)", o.o.items[0].surchargeCents === 3000);
  mail.length = 0;
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }]);
  ok("25 caps: $625.00 less the $75.00 large order discount", o.r.status === 200 && o.o.subtotal === 625 && o.o.discountAmount === 75 && o.o.largeOrderDiscount === 75);
  ok("…its note says so", /Large order discount/.test(o.o.discountNote));
  await new Promise(res => setTimeout(res, 100));
  ok("…and the order email shows it", mail.some(m => /Large order discount/.test(JSON.stringify(m))));
  const profit = await M.getOrderProfit(d1, o.orderId);
  ok("its profit counts no surcharge as shipping: the discount gave it all back", profit && profit.revenue.shippingCents === 0);
  const plain = await M.getOrderProfit(d1, "L-1");
  ok("the 10-cap order's $30.00 surcharge is counted as shipping, the revenue unchanged", plain.revenue.shippingCents === 3000 && plain.revenueCents === plain.revenue.goodsCents + 3000 + plain.revenue.rushCents);
  const five = await M.saveDiscountCode(d1, { code: "FIVE", kind: "amount", amount: 5, maxUses: 100 }, { actor: "test" });
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }], { discountCode: "FIVE" });
  ok("with a $5.00 code too: $80.00 off, the code first", o.r.status === 200 && o.o.discountAmount === 80 && o.o.largeOrderDiscount === 75 && /FIVE/.test(o.o.discountNote) && /Large order discount/.test(o.o.discountNote) && !!five.code);
  await M.setPricingSettings(d1, { ...FEES, shipSurchargeCents: 300, largeOrderDiscount: false });
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }]);
  ok("the discount unticked: the surcharge stays", o.r.status === 200 && !(o.o.discountAmount > 0) && o.o.items[0].surchargeCents === 7500);
  ok("…and the cart is told nothing comes off", (await shop({ action: "largeOrderDiscount", orgId: "acme", items: [{ productId: "cap", size: "OSFA", qty: 25 }] })).body.cents === 0);
  await M.setPricingSettings(d1, { ...FEES, shipSurchargeCents: 0, largeOrderDiscount: true });
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }]);
  ok("the surcharge off: $22.00 caps, nothing on the line and nothing off", o.r.status === 200 && o.o.subtotal === 550 && o.o.items[0].surchargeCents === 0 && !(o.o.discountAmount > 0));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
