// Carrier shipping needs a working Shippo key: without one customers aren't offered it (never "check the ZIP"), and staff
// are told why, plainly where it was a shop's only way to get an order. Real requests through the Worker.
process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM } = require("jsdom");
const { ok } = require("./testlib/check");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");
const ADDR = { name: "Pat Example", line1: "1 Main St", city: "Denver", state: "CO", zip: "80202" };

(async () => {
  const S = await budgetShop({ products: 2 }), { d1, db, env } = S, KEY = env.SHIPPO_API_KEY;
  let shippo = 200, asked = 0, page = "";   // page: what Shippo answers instead of its usual body
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url.url || url);
    if (!u.startsWith("https://api.goshippo.com/shipments")) return inner(url, init);
    asked++;
    return shippo === 200 ? Response.json({ rates: [{ amount: "8.40", provider: "USPS", servicelevel: { name: "Ground", token: "g" }, carrier_account: "a", currency: "USD" }] }) : new Response(page ? page : shippo === 401 ? "Unauthorized" : '{"detail":"down"}', { status: shippo });
  };
  await db.createOrg(d1, { orgId: "posted", subdomain: "posted", name: "Example Posted", ready: true, shippingEnabled: true });
  await db.setOrgDeliveryOptions(d1, "posted", [{ id: "shipping", type: "shipping", label: "Shipping" }]);
  await db.createProduct(d1, "posted", { productId: "p1", type: "cap", name: "Example cap", pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true, weightOz: 4 });
  await db.publishShop(d1, "posted", "test");
  const { shopOrigin } = require("./testlib/hosts.js");
  // As new isolates serve them: nothing remembered from the request before.
  const { startWorker, countD1 } = require("./testlib/query-count.js");
  const at = async (shop, path, body) => { d1._raw.exec("DELETE FROM rate_limits"); env.DB = countD1(d1); return (await startWorker()).send(env, shopOrigin(shop) + path, body ? { body } : {}); };
  const offered = async (shop) => (await at(shop, "/api/catalog")).body.catalog;
  const types = async (shop) => (await offered(shop)).deliveryOptions.map(o => o.type).join();
  const quote = (shop = "club") => at(shop, "/api/shipping", { zip: "80202", items: [{ productId: "p1", qty: 1 }] });
  const staff = async (action, more) => (await S.admin({ action, ...more })).body;
  const status = async () => (await staff("getSetupStatus")).items.find(i => i.key === "shippo");

  console.log("=== With a key ===");
  ok("both shops offer Shipping", await types("club") === "pickup,shipping" && await types("posted") === "shipping");
  ok("staff are told nothing is wrong", (await staff("getFeatures")).carrierProblem === "" && (await staff("listOrgsAdmin")).carrierProblem === "" && (await status()).note === "");
  let q = await quote(), token = q.body.rates[0].quoteToken;
  ok("a customer gets a rate", q.status === 200 && !!token);

  for (const [what, key] of [["No key", undefined], ["A blank key", "  "]]) {
    console.log("\n=== " + what + " ===");
    if (key === undefined) delete env.SHIPPO_API_KEY; else env.SHIPPO_API_KEY = key;
    const c = await offered("club");
    ok("customers aren't offered Shipping, and pickup is still there", c.deliveryOptions.map(o => o.type).join() === "pickup" && c.shippingEnabled === false);
    ok("the shop that only ships offers nothing (never a pickup it doesn't do)", JSON.stringify((await offered("posted")).deliveryOptions) === "[]");
    asked = 0; q = await quote();
    ok("a page opened before asks for rates: not told to check the ZIP", q.status === 503 && q.body.code === "no_carrier" && !/ZIP|key|config/i.test(q.body.message) && asked === 0);
    const f = await staff("getFeatures");
    ok("Global settings hears why, and which shop nobody can order from", f.carrierProblem === "key" && f.shippingOnlyShops.join() === "Example Posted");
    ok("so does the shop form", (await staff("listOrgsAdmin")).carrierProblem === "key");
    ok("Setup status names the shop too", /Shipping is the only delivery option of Example Posted/.test((await status()).note));
    ok("staff's own rates say it's the key", /no Shippo key/.test((await S.admin({ zip: "80202", items: [{ weightOz: 8, qty: 1 }], parcel: { length: 9, width: 9, height: 2 } }, { path: "/api/shipping" })).body.message));
  }

  console.log("\n=== Placing an order with no key ===");
  const order = (more, extra) => ({ orderId: "K-" + Math.random().toString(36).slice(2, 8), customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Venmo", items: [{ productId: "p1", size: "OSFA", qty: 1 }], ...more });
  let r = await at("posted", "/api/orders", order({ orgId: "posted" }));
  ok("a shop with nothing left to offer says to contact it, not to type a ZIP", r.status === 400 && /no delivery option available right now/.test(r.body.message));
  r = await at("posted", "/api/orders", order({ orgId: "posted", manualShipping: true, shippingAddress: ADDR }));
  ok("shipping with the price to follow isn't taken either", r.status === 400 && /doesn't offer shipping/.test(r.body.message));
  const signed = await at("club", "/api/orders", { ...order({ orgId: "club", shippingAddress: ADDR, shippingQuoteToken: token }), items: [{ productId: "p1", size: "OSFA", qty: 1, config: S.line(1, 1).config }] });
  ok("a rate a customer was already given is still honoured", signed.status === 200);
  if (signed.status !== 200) console.log("   " + JSON.stringify(signed.body));

  console.log("\n=== The invoice page ===");
  await db.insertOrder(d1, { orderId: "INV-1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: new Date().toISOString() }, [{ productId: "p1", name: "Example cap", type: "cap", size: "OSFA", qty: 1, unitPrice: 10 }]);
  const made = await staff("sendInvoice", { org: "club", orderId: "INV-1", allowDelivery: true, email: "pat@example.com" });
  const tok = (d1.q("SELECT token FROM order_invoices WHERE orderId = 'INV-1'")[0] || {}).token;
  const inv = () => at("club", "/api/invoice?token=" + tok);
  ok("only pickup is left, so there is nothing to choose", !!tok && !(await inv()).body.invoice.delivery.options.some(o => o.type === "shipping"));
  if (!tok) console.log("   " + JSON.stringify(made));
  r = await at("club", "/api/invoice", { token: tok, action: "setDelivery", manualShipping: true, shippingAddress: ADDR });
  ok("…and shipping can't be saved from an open page", r.status === 400 && /doesn't offer shipping/.test(r.body.message));
  env.SHIPPO_API_KEY = KEY;
  ok("with the key back, Shipping is offered again", (await inv()).body.invoice.delivery.options.some(o => o.type === "shipping") && await types("club") === "pickup,shipping");

  console.log("\n=== A key Shippo refuses ===");
  await db.insertOrder(d1, { orderId: "INV-2", orgId: "club", customerName: "Pat Example", contact: "p@example.com", paymentMethod: "Check", placedAt: new Date().toISOString(), shippingAddress: ADDR }, [{ productId: "p1", name: "x", type: "cap", size: "OSFA", qty: 1, unitPrice: 10 }]);
  shippo = 500; q = await quote();
  ok("Shippo being down isn't a refused key: Shipping stays", q.status === 502 && await types("club") === "pickup,shipping");
  for (const [what, status, answer] of [["a block page", 403, "<html>Access denied</html>"], ["its own 403 about something else", 403, '{"detail":"Your plan does not include this carrier."}'], ["too many requests", 429, '{"detail":"Request was throttled."}'], ["a carrier account's own sign-in", 400, '{"message":"Carrier account credentials are invalid."}'], ["an expired rate", 400, '{"detail":"Rates token for this shipment has expired."}'], ["a customs field", 422, '{"detail":"Customs: api key field not provided"}'], ["a bad address", 400, '{"address_to":["ZIP is invalid"]}']]) {
    shippo = status; page = answer; q = await quote();
    const l = await S.admin({ action: "rates", org: "club", orderId: "INV-2" }, { path: "/api/shippo-label" });
    ok(`${what} isn't one either, for a customer or on a label`, q.status === 502 && !q.body.code && !/refused/.test(l.body.message) && await types("club") === "pickup,shipping" && (await staff("getFeatures")).carrierProblem === "");
  }
  page = "";
  shippo = 401; q = await quote();
  ok("refused: the customer is told prices aren't available, not to check the ZIP", q.body.code === "no_carrier" && !/ZIP|key/i.test(q.body.message));
  ok("…and Shipping comes off the shop pages", await types("club") === "pickup" && await types("posted") === "");
  asked = 0; await quote(); ok("…an open page's next try doesn't go to Shippo", asked === 0);
  const version = () => d1.q("SELECT value FROM global_settings WHERE key IN ('catalogVersion', 'shippoRefused') ORDER BY key").map(x => x.value).join(), was = version();
  await S.admin({ action: "rates", org: "club", orderId: "INV-2" }, { path: "/api/shippo-label" });
  ok("…and hearing it again changes nothing", version() === was);
  ok("staff are told the key was refused", (await staff("getFeatures")).carrierProblem === "refused" && /refused the saved key/.test((await status()).note));
  const kept = d1.q("SELECT value FROM global_settings WHERE key = 'shippoRefused'")[0].value;
  ok("only the key's last 4 are kept", !kept.includes(KEY) && JSON.parse(kept).tail === KEY.slice(-4));
  d1._raw.exec(`UPDATE global_settings SET value = '${JSON.stringify({ tail: KEY.slice(-4), at: Date.now() - 301e3 })}' WHERE key = 'shippoRefused'`);
  d1._raw.exec("UPDATE global_settings SET value = value + 1 WHERE key = 'catalogVersion'");
  ok("five minutes later it is tried again, while staff still see it", await types("club") === "pickup,shipping" && (await staff("getFeatures")).carrierProblem === "refused");
  shippo = 200; await quote();
  ok("it works: nothing is said any more", (await staff("getFeatures")).carrierProblem === "" && await types("posted") === "shipping");
  shippo = 401; await quote(); env.SHIPPO_API_KEY = "shippo_test_another9";
  ok("a new key isn't held to the old one's refusal", await types("club") === "pickup,shipping" && (await staff("listOrgsAdmin")).carrierProblem === "");
  env.SHIPPO_API_KEY = KEY; shippo = 200;
  await db.insertOrder(d1, { orderId: "L-1", orgId: "club", customerName: "Pat Example", contact: "p@example.com", paymentMethod: "Check", placedAt: new Date().toISOString(), shippingAddress: ADDR }, [{ productId: "p1", name: "x", type: "cap", size: "OSFA", qty: 1, unitPrice: 10 }]);
  r = await S.admin({ action: "rates", org: "club", orderId: "L-1" }, { path: "/api/shippo-label" });
  ok("a label's rates that work clear it too", r.status === 200 && await types("club") === "pickup,shipping" && (await staff("getFeatures")).carrierProblem === "" && r.trips <= BUDGET);
  shippo = 401; r = await S.admin({ action: "rates", org: "club", orderId: "L-1" }, { path: "/api/shippo-label" });
  ok("…and a refusal there is said as one", /refused the saved key/.test(r.body.message) && await types("club") === "pickup");
  d1._raw.exec("DELETE FROM global_settings WHERE key = 'shippoRefused'"); shippo = 200;

  console.log("\n=== No ship-from ZIP ===");
  const zip = env.SHIP_FROM_ZIP; delete env.SHIP_FROM_ZIP; d1._raw.exec("UPDATE global_settings SET value = value + 1 WHERE key = 'catalogVersion'");
  ok("nothing to price from: not offered, and staff are told it's the address", await types("club") === "pickup" && (await staff("getFeatures")).carrierProblem === "zip" && /ship-from address has no ZIP/.test((await status()).note));
  await staff("updateShipFromAddress", { shipFrom: { name: "Example", street1: "1 Main St", city: "Denver", state: "CO", zip: "80202", phone: "3035550100", email: "shop@example.com" } });
  ok("the address filled in: offered at once", await types("club") === "pickup,shipping");
  env.SHIP_FROM_ZIP = zip;

  console.log("\n=== The pages ===");
  const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8"), store = fs.readFileSync(__dirname + "/public/storefront.js", "utf8");
  const cut = (text, a, b) => text.slice(text.indexOf(a), text.indexOf(b, text.indexOf(a)));
  const w = new JSDOM(`<body><div id="orgFormDelivery"></div></body>`, { runScripts: "dangerously", url: "https://admin.example.com/" }).window;
  w.eval(`const escapeHtml = (s) => String(s == null ? "" : s), adminFeatureOn_ = () => true, adminDesktop_ = () => false, adminIsUS_ = () => true, G_REQ_ = "", gRequiredNote_ = () => "";
    ${cut(src, "function carrierProblemText_(", "\n// Email: the mailbox.")} ${cut(src, "function setOrgDeliveryList_(", "\n// When an order deadline ends")}`);
  const form = (why, list) => { w._adminCarrierProblem = why; w.setOrgDeliveryList_(list); return w.document.getElementById("orgFormDelivery").textContent; };
  ok("the shop form: why Shipping isn't offered", /isn't offered Shipping|aren't offered Shipping: there is no Shippo key/.test(form("key", [{ type: "pickup" }, { type: "shipping" }])) && !/nobody can order/.test(form("key", [{ type: "pickup" }, { type: "shipping" }])));
  ok("…and that nobody can order when it's the only one", /nobody can order from this shop/.test(form("refused", [{ type: "shipping" }])));
  ok("…and nothing with a working key, or without Shipping", !/aren't offered/.test(form("", [{ type: "shipping" }])) && !/aren't offered/.test(form("key", [{ type: "pickup" }])));
  const panel = (more) => w.eval(`gShippingPanelHtml_(${JSON.stringify({ shipFrom: {}, us: true, desktop: false, cloudKey: false, ...more })})`);
  ok("Global settings: why, and the shops", /no Shippo key/.test(panel({ carrierProblem: "key", shippingOnlyShops: ["Example Posted"] })) && /Nobody can order at Example Posted/.test(panel({ carrierProblem: "key", shippingOnlyShops: ["Example Posted"] })) && !/aren't offered/.test(panel({ carrierProblem: "", shippingOnlyShops: [] })));

  const s = new JSDOM("<body></body>", { runScripts: "dangerously", url: "https://club.example.com/" }).window, toasts = [];
  s.answer = { status: "error", code: "no_carrier", message: "Shipping prices aren't available right now." };
  s.fetch = async () => ({ status: 503, json: async () => s.answer });
  s.toast = (m) => toasts.push(m);
  s.eval(`let shippingZip = "80202", shippingRates = [], shippingQuote = null, shippingManual = false, shippingLoading = false, shippingQuotedZip = "", deliveryOptId = null, shippingDebounce = null; let currentOrgId = "club", cart = [{ productId: "p1", qty: 1 }];
    ${cut(store, "let shippingLost = null;", "// Rush (migrations/0082)")} let shippingManualPicked = false;
    ${cut(store, "function deliveryOptions_(org){", "let shippingLoading")} ${cut(store, "function renderShippingSection(", "// Debounces shipping")} ${cut(store, "async function fetchShippingQuote(", "// Collects a full shipping address")}
    const escapeHtml = (x) => String(x), isUS_ = () => true, meetingDelivery_ = () => null, renderTicket = () => {}, shopRelockIf_ = () => {}, announceStatus = () => {}, showToast = (m) => toast(m);
    var currentOrg = { products: [], shippingEnabled: true, deliveryOptions: [{ id: "pickup", type: "pickup", label: "Local pickup", fee: 0 }, { id: "shipping", type: "shipping", label: "Shipping" }] };
    window.go = fetchShippingQuote; window.now = () => currentDelivery_(currentOrg).kind; window.section = () => renderShippingSection(currentOrg); window.chose = () => { shippingQuote = { provider: "USPS", service: "Ground", amount: 8.4 }; }; window.org = currentOrg;`);
  s.chose(); await s.go();
  ok("an open shop page: Shipping goes, the message isn't about the ZIP", toasts.length === 1 && !/ZIP/.test(toasts[0]) && !/shippingZipInput/.test(s.section()));
  ok("…a customer who had chosen it has to choose again: never quietly pickup", s.now() === "none" && /Local pickup/.test(s.section()) && !/checked/.test(s.section()));
  s.org.deliveryOptions = [];
  ok("a shop with nothing left says so, and offers no pickup it doesn't do", /no way to get orders to you right now/.test(s.section()) && s.now() === "none");
  process.exit();
})().catch(e => { console.error(e); process.exit(1); });
