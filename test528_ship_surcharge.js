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
//   * the order's profit counts the surcharge as shipping;
//   * codes come off after the large order discount (the owner's ruling, 2026-12-08: a percent code takes no share of the
//     surcharge the discount gives back), at checkout, on the cart's Apply, and added to or taken off a placed order;
//   * an edit works the surcharge and the discount out again; a quote records the surcharge and its order keeps it;
//   * finished stock on the shelf needs no blanks; a percent fundraiser gets no share of the surcharge.
// Invented shop, vendors and people only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const mail = [];
global.fetch = async (url, init) => { if (captureMail(url, init, mail)) return MAIL_OK; throw new Error("unexpected fetch " + url); };
const M = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test'; const adminUser = () => null; const adminCan = () => true;\n" +
  "const rateLimited = async (env, bucket) => { (globalThis.__rl528 = globalThis.__rl528 || []).push(bucket); return { blocked: false }; }; const rateLimitResponse = () => null; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { acme: 'acme' }, orgs: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({});\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/_lib/capacity.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, createProduct, getOrderById, priceItem, priceLookups, setPricingSettings, getPricingSettings, getPricingSettingsView, listVendors, largeOrderQualifies, " +
  "getShipEstimateInputs, setOrgDeliveryOptions, cleanDeliveryOptions, getProductsByOrg, saveDiscountCode, getOrderProfit, shipSurchargeOn_, getPublicCatalogMeta, " +
  "applyOrderDiscountCode, removeOrderDiscountCode, setOrderDiscount, orderLargeOrderCentsNow, fundraiserLineCents_, getEstimate };")();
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
  ok("with a $5.00 code too: $80.00 off, the large order discount first", o.r.status === 200 && o.o.discountAmount === 80 && o.o.largeOrderDiscount === 75 &&
    o.o.discountNote === "Large order discount; Code FIVE" && !!five.code);

  console.log("\n=== Codes come off after the large order discount ===");
  await M.saveDiscountCode(d1, { code: "TENPCT", kind: "percent", percent: 10, maxUses: 100 }, { actor: "test" });
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }], { discountCode: "TENPCT" });
  ok("25 caps with 10% off: $75.00, then 10% of the $550.00 left ($55.00) — $130.00 in all", o.r.status === 200 && o.o.discountAmount === 130 && o.o.largeOrderDiscount === 75);
  r = await shop({ action: "checkDiscountCode", orgId: "acme", code: "TENPCT", items: [{ productId: "cap", size: "OSFA", qty: 25 }] });
  ok("the cart's Apply says the same $55.00", r.status === 200 && r.body.discount === 55);
  r = await shop({ action: "checkDiscountCode", orgId: "acme", code: "TENPCT", items: [{ productId: "cap", size: "OSFA", qty: 10 }] });
  ok("…and 10% of the whole $250.00 when there's no large order discount", r.status === 200 && r.body.discount === 25);
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }]);
  const bigId = o.orderId;
  let g = await M.applyOrderDiscountCode(d1, { orderId: bigId, code: "TENPCT" });
  ok("a code added to an order with only the large order discount: taken, $75.00 + $55.00", g.ok === true && g.discountCents === 13000 &&
    g.discountNote === "Large order discount; Code TENPCT" && (await M.getOrderById(d1, bigId)).discountAmount === 130);
  g = await M.removeOrderDiscountCode(d1, { orderId: bigId, code: "TENPCT" });
  let big = await M.getOrderById(d1, bigId);
  ok("taking it off again keeps the large order discount", g.ok === true && big.discountAmount === 75 && big.largeOrderDiscount === 75 && big.discountNote === "Large order discount");
  const typed = await order([{ productId: "cap", size: "OSFA", qty: 25 }]);
  await M.setOrderDiscount(d1, typed.orderId, 80, "Large order discount; Loyal customer");
  g = await M.applyOrderDiscountCode(d1, { orderId: typed.orderId, code: "TENPCT" });
  ok("an order with a typed discount on top still refuses a code", g.ok === false && /take it off first/.test(g.reason));
  await M.setOrderDiscount(d1, typed.orderId, 50, "Smaller");
  ok("a typed discount smaller than the large one: the large part is no more than it", (await M.getOrderById(d1, typed.orderId)).largeOrderDiscount === 50);

  console.log("\n=== Editing an order ===");
  const admin = (body) => post(ADMIN_ORIGIN + "/api/orders", body);
  big = await M.getOrderById(d1, bigId);
  r = await admin({ action: "editOrder", orderId: bigId, updates: [{ itemId: big.items[0].sheetRow, productId: "cap", size: "OSFA", qty: 1 }] });
  big = await M.getOrderById(d1, bigId);
  ok("cut to one cap: its surcharge is $3.00 and the large order discount goes", r.status === 200 && big.items[0].surchargeCents === 300 &&
    big.largeOrderDiscount === 0 && !(big.discountAmount > 0) && big.discountNote === "");
  r = await admin({ action: "editOrder", orderId: bigId, additions: [{ productId: "cap", size: "OSFA", qty: 29 }] });
  big = await M.getOrderById(d1, bigId);
  ok("…a line added records its surcharge ($87.00), but an order without the discount doesn't get one from an edit", r.status === 200 &&
    big.items.find(i => i.qty === 29).surchargeCents === 8700 && big.largeOrderDiscount === 0);
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }], { discountCode: "TENPCT" });
  r = await admin({ action: "editOrder", orderId: o.orderId, additions: [{ productId: "cap", size: "OSFA", qty: 5 }] });
  let ed = await M.getOrderById(d1, o.orderId);
  ok("an order with the discount and a code, 5 caps added: $90.00 off, then 10% of the $660.00 left — $156.00", r.status === 200 &&
    ed.largeOrderDiscount === 90 && ed.discountAmount === 156 && ed.discountNote === "Large order discount; Code TENPCT");
  r = await admin({ action: "editOrder", orderId: o.orderId, removals: [{ itemId: ed.items.find(i => i.qty === 25).sheetRow, reason: "test" }] });
  ed = await M.getOrderById(d1, o.orderId);
  ok("…the 25 caps taken off: 5 caps left don't reach free shipping — only the code's $12.50", r.status === 200 && ed.largeOrderDiscount === 0 &&
    ed.discountAmount === 12.5 && ed.discountNote === "Code TENPCT");
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }, { productId: "cap", size: "OSFA", qty: 1, config: null, personalized: false, persName: "x" }]);
  let can = await M.getOrderById(d1, o.orderId);
  r = await admin({ action: "cancelLineItem", org: "acme", sheetRow: can.items.find(i => i.qty === 25).sheetRow, reason: "test" });
  can = await M.getOrderById(d1, o.orderId);
  ok("a large order's 25 caps cancelled: the discount goes with them", r.status === 200 && o.o.largeOrderDiscount === 78 && can.largeOrderDiscount === 0 && !(can.discountAmount > 0));
  o = await order([{ productId: "cap", size: "OSFA", qty: 25 }, { productId: "cap", size: "OSFA", qty: 2, persName: "y" }]);
  can = await M.getOrderById(d1, o.orderId);
  r = await admin({ action: "bulkCancelLineItems", sheetRows: [can.items.find(i => i.qty === 2).sheetRow], reason: "test" });
  can = await M.getOrderById(d1, o.orderId);
  ok("…cancelling a small line by the batch: still large, the discount now $75.00", r.status === 200 && o.o.largeOrderDiscount === 81 && can.largeOrderDiscount === 75 && can.discountAmount === 75);
  ok("an order's discount worked out on its own lines, its own needs counted as free", await M.orderLargeOrderCentsNow(d1, typed.orderId) === 7500);

  console.log("\n=== Quotes ===");
  const cust = (await admin({ action: "saveCustomer", name: "Pat Example", email: "pat@example.com", phone: "555-0101" })).body.id;
  const q = await admin({ action: "createEstimate", org: "acme", customerId: cust, title: "Team caps", expiresOn: "2099-12-31" });
  r = await admin({ action: "saveEstimate", id: q.body.id, items: [{ kind: "product", productId: "cap", size: "OSFA", qty: 4 }, { kind: "product", productId: "tee", size: "M", qty: 2, customUnitPrice: 15 }] });
  const est = await M.getEstimate(d1, q.body.id);
  ok("a quote's catalog-priced line records its $12.00 surcharge; a typed price none", r.status === 200 && est.items[0].unitPrice === 25 && est.items[0].surchargeCents === 1200 &&
    est.items[1].surchargeCents === 0);
  r = await admin({ action: "convertEstimate", id: q.body.id });
  const fromQ = r.status === 200 ? await M.getOrderById(d1, r.body.orderId) : null;
  ok("…and the order it becomes keeps it, so reports count it as shipping", !!fromQ && fromQ.items.find(i => i.productId === "cap").surchargeCents === 1200 &&
    (await M.getOrderProfit(d1, r.body.orderId)).revenue.shippingCents === 1200);

  console.log("\n=== Finished stock and fundraisers ===");
  d1._raw.exec("INSERT INTO ready_to_ship (orgId, productId, size, quantity, updatedAt, variant) VALUES ('acme','cap','',500,'t','')");
  inp = await M.getShipEstimateInputs(d1, "acme", [{ productId: "cap", size: "OSFA", qty: 25 }]);
  ok("25 caps the shelf covers: nothing to buy, nothing to make", same(inp.buys, []) && inp.needsBlanks === false && inp.cartJobs.length === 0);
  ok("…so no large order discount", (await shop({ action: "largeOrderDiscount", orgId: "acme", items: [{ productId: "cap", size: "OSFA", qty: 25 }] })).body.cents === 0);
  inp = await M.getShipEstimateInputs(d1, "acme", [{ productId: "cap", size: "OSFA", qty: 300 }, { productId: "cap", size: "OSFA", qty: 300 }]);
  ok("two lines the shelf can't both fill: the second still buys blanks (all but the 5 on the shelf, which no unpaid order holds)", inp.buys.length === 1 && inp.buys[0].qty === 295);
  d1._raw.exec("DELETE FROM ready_to_ship");
  ok("a 10% fundraiser on 10 caps at $25.00 gets $22.00 — none of the $30.00 surcharge",
    M.fundraiserLineCents_({ mode: "percent", percentBps: 1000 }, { qty: 10, unitCents: 2500, personalizationFeeCents: 0, taxMode: "exclusive", surchargeCents: 3000 }) === 2200);
  ok("…the same with tax in the prices (on the pre-tax rest)",
    M.fundraiserLineCents_({ mode: "percent", percentBps: 1000 }, { qty: 10, unitCents: 2500, personalizationFeeCents: 0, taxMode: "inclusive", taxRateBps: 1000, surchargeCents: 3000 }) === 2000);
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
