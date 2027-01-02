// Vendor integrations → Log: a supplier's answers hold its prices. A role that isn't sent costs (no costs.view, and no
// Edit on Supplier orders or Blanks) gets the list of calls, never what was sent and answered; Test connection leaves its
// prices out for such a role too. Real requests through the Worker, as people with roles of their own. Invented data.
process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM } = require("jsdom");
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");
const { seedSession } = require("./testlib/platform-db.js");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");

const env = (b) => `<?xml version="1.0" encoding="UTF-8"?><S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>${b}</S:Body></S:Envelope>`;
const PRODUCT = env(`<GetProductResponse><Product><productId>AB100</productId><productName>Sample Tee</productName><ProductPartArray><ProductPart><partId>1</partId><ColorArray><Color><colorName>Navy</colorName></Color></ColorArray><ApparelSize><labelSize>M</labelSize></ApparelSize></ProductPart></ProductPartArray></Product></GetProductResponse>`);
const FOB = env(`<GetFobPointsResponse><FobPointArray><FobPoint><fobId>1</fobId></FobPoint></FobPointArray></GetFobPointsResponse>`);
// Prices that no time of day can look like (seconds stop at 59): the answers searched for them hold time stamps.
const PRICES = env(`<GetConfigurationAndPricingResponse><Configuration><PartArray><Part><partId>1</partId><PartPriceArray><PartPrice><minQuantity>1</minQuantity><price>84.25</price></PartPrice></PartPriceArray></Part></PartArray></Configuration></GetConfigurationAndPricingResponse>`);
const FAULT = "Line 1: unit price 84.25 does not match $1,234.50 on PO 1002 (service 2.0.0)";

(async () => {
  const S = await budgetShop({ products: 1 }), { d1 } = S;
  S.env.VENDOR_CREDENTIALS_KEY = "a-long-random-master-key-for-tests-0123456789";
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url && url.url ? url.url : url), b = String((init && init.body) || "");
    if (!u.startsWith("https://ws.vendor.example/")) return inner(url, init);
    return new Response(/GetProductRequest/.test(b) ? PRODUCT : /GetFobPointsRequest/.test(b) ? FOB : PRICES, { status: 200 });
  };
  const people = {};
  const person = async (name, fns) => {
    let r = await S.admin({ action: "saveRole", name, rank: 10, permissions: { menus: {}, items: {}, fns, costsApart: true } }, { warm: true, path: "/api/admin-users" });
    const key = (r.body.role && r.body.role.key) || (d1.q("SELECT key FROM roles WHERE name = ?", name)[0] || {}).key;
    if (!key) throw new Error("no role: " + JSON.stringify(r.body));
    const token = "sess_" + require("crypto").randomBytes(24).toString("hex");
    await seedSession(d1, token, new Date(Date.now() + 3600e3).toISOString(), { email: name + "@example.com", name, role: key });
    people[name] = async (body) => S.worker.send(S.env, ADMIN_ORIGIN + "/api/orders", { body, headers: { Cookie: "__Host-odd_admin=" + token } });
  };
  let r = await S.admin({ action: "saveVendorConnection", companyCode: "VEN", name: "Vendor", endpoints: { product: "https://ws.vendor.example/ProductData", ppc: "https://ws.vendor.example/Pricing" }, credentials: { id: "shop_user", password: "s3cret" } });
  const id = r.body.id; if (!id) console.log(JSON.stringify(r.body));
  await person("looks", { "inventory.supplierOrders": "read", "settings.vendors": "read" });
  await person("tester", { "inventory.blanks": "read", "inventory.supplierOrders": "read", "settings.vendors": "edit" });
  await person("costs", { "inventory.blanks": "read", "inventory.supplierOrders": "read", "settings.vendors": "edit", "costs.view": "read" });
  await person("orders", { "inventory.supplierOrders": "edit" });
  await person("receives", { "inventory.supplierOrders": "read", "inventory.blanks": "edit" });
  await person("none", { "orders.details": "read" });

  console.log("=== Test connection ===");
  r = await people.costs({ action: "testVendorConnection", id, style: "AB100" });
  if (r.status !== 200) console.log("   " + r.status + " " + JSON.stringify(r.body));
  ok("with costs: what it found, with the prices", r.status === 200 && r.body.product.prices.Navy.M === 84.25);
  r = await people.tester({ action: "testVendorConnection", id, style: "AB100" });
  ok("without costs: what it found, no prices", r.status === 200 && r.body.product.name === "Sample Tee" && r.body.product.sizes.join() === "M" && !/84\.25/.test(JSON.stringify(r.body)) && !("prices" in r.body.product));

  console.log("\n=== The log ===");
  d1._raw.run("INSERT INTO vendor_api_log (connectionId, at, context, action, url, subject, httpStatus, ok, error, durationMs, requestBytes, responseBytes, payloadKey, payload, actor) VALUES (?, ?, 'placeSupplierOrder', 'sendPO', 'https://ws.vendor.example/PO', 'PO 1002', 500, 0, ?, 5, 10, 20, '', ?, 'x')",
    [id, new Date(Date.now() + 1000).toISOString(), FAULT, JSON.stringify({ request: "<unitPrice>84.25</unitPrice>", response: "<faultstring>" + FAULT + "</faultstring>" })]);
  const rows = d1.q("SELECT id, action FROM vendor_api_log WHERE connectionId = ? ORDER BY id", id);
  ok("the calls are logged", rows.length === 7);
  const price = rows.find(x => x.action === "getConfigurationAndPricing").id, po = rows.find(x => x.action === "sendPO").id;
  for (const who of ["costs", "orders", "receives"]) {
    const one = (await people[who]({ action: "getVendorApiLogEntry", id: price })).body.entry, list = (await people[who]({ action: "listVendorApiLog", connectionId: id })).body;
    ok(`${who}: the whole request and answer, prices and all`, /GetConfigurationAndPricingRequest/.test(one.request) && one.response === PRICES && !one.costsHidden);
    ok(`…and the list's errors as the supplier wrote them`, list.entries.length === 7 && list.entries[0].error === FAULT);
  }
  for (const who of ["looks", "tester"]) {
    const list = (await people[who]({ action: "listVendorApiLog", connectionId: id })).body, text = JSON.stringify(list);
    ok(`${who}: the list of calls, with when, what and how it went`, list.entries.length === 7 && list.entries.some(e => e.action === "getProduct" && e.ok && e.subject === "product AB100"));
    ok(`…an error without its amounts, the rest of it kept (${list.entries[0].error})`, !/84\.25|1,234/.test(text) && /^Line 1: unit price • does not match • on PO 1002 \(service 2\.0\.0\)$/.test(list.entries[0].error));
    for (const x of rows) {
      const { entry } = (await people[who]({ action: "getVendorApiLogEntry", id: x.id })).body;
      ok(`…${x.action}: how it went, not what was sent or answered`, entry.action === x.action && entry.costsHidden === true && entry.request === "" && entry.response === "" && !/84\.25|1,234/.test(JSON.stringify(entry)));
    }
  }
  ok("someone with neither can't open the log at all", (await people.none({ action: "getVendorApiLogEntry", id: price })).status === 403 && (await people.none({ action: "listVendorApiLog", connectionId: id })).status === 403);

  console.log("\n=== A supplier's words anywhere else ===");
  const fault = env(`<Fault><faultcode>Server</faultcode><faultstring>${FAULT}</faultstring></Fault>`), answered = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).startsWith("https://ws.vendor.example/") ? new Response(fault, { status: 500 }) : answered(url, init);
  d1._raw.run(`INSERT INTO supplier_orders (connectionId, vendor, environment, poNumber, status, error, shipToJson, totalCents, linesJson, itemIdsJson, createdAt, createdBy) VALUES (?, 'Vendor', 'production', 'PO-1002', 'failed', ?, '{}', 5100, '[]', '[]', ?, 'x')`, [id, FAULT, new Date().toISOString()]);
  const asked = { "Test connection's error": { action: "testVendorConnection", id, style: "AB100" }, "a style that couldn't be fetched": { action: "fetchVendorProducts", id, styles: [{ style: "AB100" }] },
    "a connection's last error": { action: "listVendorConnections" }, "an order's error": { action: "listSupplierOrders" } };
  for (const [what, body] of Object.entries(asked)) {
    const less = JSON.stringify((await people.tester(body)).body), all = JSON.stringify((await people.costs(body)).body);
    if (process.env.SHOW) console.log("   " + less.slice(0, 400) + "\n   " + all.slice(0, 400));
    ok(`${what}: whole with costs, without its amounts otherwise`, all.includes(FAULT) && /unit price • does not match • on PO 1002/.test(less) && !/84\.25|1,234/.test(less));
  }
  globalThis.fetch = answered;
  // The amounts themselves, as suppliers write them.
  const src0 = fs.readFileSync(__dirname + "/functions/api/orders.js", "utf8"), from = src0.indexOf("const SUPPLIER_NUMBER_RE_"), hide = new Function(src0.slice(from, src0.indexOf("// …in every error of an answer", from)) + "return withoutAmounts_;")();
  const amounts = ["4.2", ".95", "$5", "USD 5", "USD5", "5 USD", "5 dollars", "US$4", "€3", "CHF 5", "5 kr", "₹500", "4,25 EUR", "1234,50", "1.234,50", "1.234.567", "1 234,50", "$1 234", "1,234", "12.50000", "$1,234.50", "4.25.", "4.25 USD 5", "4.25/ea", "x4.25",
    "priced at 5", "unit price 5", "UnitPrice: 5", "unitPrice 5", "price_per_unit=5", "price-5", "balance 500", "credit limit 5000", "prices: 4, 5, 6", "order total 900", "price is 7, not 8", "between 4-5"];
  const shown = amounts.filter(a => /\d/.test(hide("It was " + a + " there")));
  ok(`an amount is hidden however it is written (${shown.join(" | ") || "all"})`, !shown.length);
  const kept = ["Authentication failed (code 401)", "HTTP 500", "PO 1002 line 3, qty 12", "PO-20261110-2 was refused", "Total of the order: 24 pieces", "version 2.0.0", "SOAP 1.1 fault", "at 12:30:05.123", "2026-12-24T10:20:30.123Z", "by 12/24/2026", "Style AB100 not found", "Invalid price for part 8000123", "Style K500, size 2XL"];
  const lost = kept.filter(t => hide(t) !== t);
  ok(`a PO, a part, a quantity, a date, a time, a version and a code stay (${lost.map(hide).join(" | ") || "all"})`, !lost.length);
  const from1 = Date.now(); for (const t of ["1", "1,", "1:", ",", "price ", "A-", "2026-12-24T"]) hide(t.repeat(200000 / t.length)); ok("…and a very long answer takes no time", Date.now() - from1 < 2000);

  console.log("\n=== The window ===");
  const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8"), cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error("not found: " + a); return src.slice(i, j); };
  const dom = new JSDOM("<body></body>", { runScripts: "dangerously", url: "https://admin.example.com/" }), w = dom.window, d = w.document;
  w.hoopApi_ = async (b) => { const x = await people[w.who](b); if (x.status >= 400) throw new Error(x.body.message); return x.body; };
  w.eval(`const escapeHtml = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"), adminDateTime_ = (x) => x, adminMoney_ = (n) => "$" + Number(n).toFixed(2), showToast = () => {}, vendorFileName_ = (n) => n;
    const everyBlank_ = async () => []; const inventoryModal_ = (t, html) => { const ov = document.createElement("div"); ov.innerHTML = html; document.body.replaceChildren(ov); return { ov, close: () => ov.remove() }; };
    ${cut("const vendorXmlPretty_", "async function renderVendorIntegrations(")} window.log = showVendorLog_;
    ${cut("function oneAtATime_(", "// What opened a window may be gone")}
    ${cut("async function showVendorTest_(", "// Which of your blanks this vendor supplies")} window.test = showVendorTest_;`);
  const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise(res => setTimeout(res, 5)); return fn(); };
  for (const [who, sees] of [["looks", false], ["costs", true]]) {
    w.who = who; await w.log({ id, name: "Vendor" });
    d.querySelector(`.vl-row[data-id="${price}"]`).click(); await until(() => d.querySelector("#vlDetail pre, #vlDetail .vl-hidden"));
    const t = d.querySelector("#vlDetail").textContent;
    ok(sees ? "with costs: a call opens to its request and answer" : "without costs: a call opens to a line that says why the rest isn't shown, not to an empty answer",
      sees ? /84\.25/.test(t) && d.querySelectorAll("#vlDetail pre").length === 2 : /costs/i.test(t) && !d.querySelector("#vlDetail pre") && !/empty/.test(t));
  }
  w._blanksAll = [];
  for (const [who, sees] of [["tester", false], ["costs", true]]) {
    w.who = who; await w.test({ id, name: "Vendor" });
    d.querySelector("#vtStyle").value = "AB100"; d.querySelector("#vtGo").click(); await until(() => /answered|Navy|Cannot/.test(d.body.textContent));
    ok(sees ? "Test connection's window shows a price to who sees costs" : "…and works, without one, for who doesn't", /answered/.test(d.body.textContent) && /\$84\.25/.test(d.body.textContent) === sees && (sees || !/no prices/.test(d.body.textContent)));
  }
  process.exit();
})().catch(e => { console.error(e); process.exit(1); });
