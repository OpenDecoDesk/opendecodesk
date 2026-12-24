const { ok } = require("./testlib/check");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");

// Buying and receiving blanks, thread charts and a supplier's files on Cloudflare's Free plan: a request makes at most
// BUDGET database queries however much is in it, does all of it, and one that is cut off leaves nothing half done.
const X = (body) => `<?xml version="1.0"?><S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>${body}</S:Body></S:Envelope>`;
const calls = [];
const supplier = async (url, init = {}) => {
  const body = String(init.body || ""), pick = (n) => (body.match(new RegExp(`:${n}>([^<]*)<`)) || [])[1] || "";
  const name = (body.match(/<ns:(\w+Request)>/) || [])[1] || "";
  calls.push({ name, url: String(url), po: pick("referenceNumber") || pick("orderNumber"), style: pick("productId") });
  const answer = (s) => new Response(X(s), { status: 200 });
  if (name === "GetProductRequest") return answer(`<R><Product><productId>${pick("productId")}</productId><productName>Style ${pick("productId")}</productName><productBrand>Sample Brand</productBrand><ProductPartArray>
    ${["S", "M"].map(z => `<ProductPart><partId>${pick("productId")}-${z}</partId><ColorArray><Color><colorName>Navy</colorName></Color></ColorArray><ApparelSize><labelSize>${z}</labelSize></ApparelSize></ProductPart>`).join("")}</ProductPartArray></Product></R>`);
  if (name === "GetInventoryLevelsRequest") return answer(`<R>${["S", "M"].map(z => `<PartInventory><partId>${pick("productId")}-${z}</partId><quantityAvailable><Quantity><value>9000</value></Quantity></quantityAvailable></PartInventory>`).join("")}</R>`);
  if (name === "GetFobPointsRequest") return answer("<R><fobId>1</fobId></R>");
  if (name === "GetConfigurationAndPricingRequest") return answer(`<R>${["S", "M"].map(z => `<Part><partId>${pick("productId")}-${z}</partId><PartPriceArray><PartPrice><minQuantity>1</minQuantity><price>4.50</price><priceUom>EA</priceUom></PartPrice></PartPriceArray></Part>`).join("")}</R>`);
  if (name === "SendPORequest") return answer("<R><transactionId>TX-1</transactionId></R>");
  throw new Error("unexpected call " + name + " " + url);
};

(async () => {
  const S = await budgetShop(), { d1 } = S, now = new Date().toISOString();
  const mailFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => /supplier\.example/.test(String(url && url.url || url)) ? supplier(url, init) : mailFetch(url, init);
  S.env.VENDOR_CREDENTIALS_KEY = "a-long-random-master-key-for-tests-0123456789";
  const { encryptVendorCredentials } = await import("./functions/_lib/vendorCredentials.js");
  const one = (sql, ...v) => d1.q(sql, ...v)[0], count = (sql, ...v) => Number(one("SELECT count(*) n FROM " + sql, ...v).n);
  const act = async (what, body, most = BUDGET) => {
    d1._raw.exec("DELETE FROM rate_limits");
    const r = await S.admin({ org: "club", ...body });
    ok(`${what}: ${r.trips} queries (at most ${most})`, r.status === 200 && r.body.status !== "error" && r.trips <= most);
    if (r.status !== 200 || r.trips > most) console.log("  " + r.status + " " + JSON.stringify(r.body).slice(0, 300));
    return r;
  };
  const login = await encryptVendorCredentials(S.env, { id: "shop", password: "secret" });
  const connection = (id, name, services) => d1.q("INSERT INTO vendor_connections (id, companyCode, name, endpointsJson, overridesJson, credentialsEnc, createdAt, updatedAt) VALUES (?, ?, ?, ?, '{}', ?, ?, ?)",
    id, "C" + id, name, JSON.stringify(Object.fromEntries(services.map(k => [k, "https://supplier.example/" + id + "/" + k]))), login, now, now);
  connection(1, "Sample Supply", ["product", "ppc", "inv", "po", "osn"]);
  d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('shipFrom', '{"name":"Example Shop","street1":"1 Main St","city":"Springfield","state":"OH","zip":"45503"}')`);
  const N = 100;
  for (let i = 0; i < N; i++) {
    d1._raw.exec(`INSERT INTO blanks (id, name, sku, vendor, brand, vendorConnectionId, createdAt, updatedAt) VALUES (${2000 + i}, 'Style blank ${i}', 'ST${i}', 'Sample Supply', 'Sample Brand', 1, '${now}', '${now}');
      INSERT INTO blank_colors (blankId, color, imagesJson, sortOrder, createdAt, updatedAt) VALUES (${2000 + i}, 'Navy', '[]', 0, 't', 't');`);
    for (const z of ["S", "M"]) d1._raw.exec(`INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (${2000 + i}, 'Navy', '${z}', 0, 400)`);
  }
  const day = now.slice(0, 10), navy = (z) => (r) => r.color === "Navy" && r.size === z, stock = () => Number(one("SELECT SUM(quantity) q FROM blank_sizes WHERE blankId >= 2000").q);
  // The database refuses the rows `when` describes: a request cut off part-way.
  const cutOff = async (on, when, body) => {
    d1._raw.exec(`CREATE TRIGGER test_cut BEFORE ${on} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'connection lost'); END`);
    d1._raw.exec("DELETE FROM rate_limits");
    try { return (await S.admin({ org: "club", ...body })).status; } catch (e) { return 500; } finally { d1._raw.exec("DROP TRIGGER test_cut"); }
  };

  console.log("=== Receiving an order ===");
  const receive = (n) => ({ action: "receiveBlankOrder", requestId: "receive-" + n + "-aaaa", receivedAt: day, paidPersonally: true, vendor: "Sample Supply", vendorRef: "INV-" + n, extraCost: 5,
    groups: Array.from({ length: n }, (_, i) => ({ blankId: 2000 + i, lines: [{ color: "Navy", size: "S", qty: 3, total: 10 }, { color: "Navy", size: "M", qty: 2, total: 8 }] })) });
  await act("one style", receive(1));
  await act("80 styles", receive(80));
  ok("…all 80 are in stock, not the first 20", stock() === 5 + 400);

  console.log("\n=== Ordering from a supplier ===");
  const lines = (n) => Array.from({ length: n }, (_, i) => ({ blankId: 2000 + i % 20, color: "Navy", size: i < 20 ? "S" : "M", qty: 5 }));
  // 60 orders waiting on the 20 styles, which all need the supplier's logo approval at this quantity.
  d1._raw.exec("UPDATE blank_sizes SET quantity = 0 WHERE blankId >= 2000");
  await S.db.setBrandRules(d1, { largeQty: 5, brands: [{ brand: "Sample Brand" }] });
  const itemIds = [];
  for (let i = 0; i < 40; i++) {
    const style = 2000 + i % 20, size = i < 20 ? "S" : "M";
    d1._raw.exec(`INSERT OR IGNORE INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES ('club', 'wait${i % 20}', '', '${size}', ${style}, 'Navy', '${size}');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, paidForWork) VALUES ('WAIT-${i}', 'club', 'Alex Sample', 'alex@example.com', '${now}', 1, 1);`);
    itemIds.push(Number(one(`INSERT INTO order_items (orderId, orgId, productId, name, type, size, qty, unitPriceCents) VALUES ('WAIT-${i}', 'club', 'wait${i % 20}', 'Tee', 'shirt', '${size}', 5, 1000) RETURNING id`).id));
  }
  const log = () => count("vendor_api_log");
  calls.length = 0;
  let before = log();
  const preview = await act("20 styles looked up", { action: "previewSupplierOrder", connectionId: 1, lines: lines(40), itemIds });
  ok("…every line has the supplier's part and stock", preview.body.lines.length === 40 && preview.body.lines.every(l => l.partId && l.available === 9000 && !l.problem) && preview.body.brandCheck.needsApproval.length === 20);
  ok(`…and each of the ${calls.length} calls is in the supplier's log, with its answer`, calls.length === 40 && log() - before === 40 && count("vendor_api_log WHERE ok = 1 AND payload LIKE '%Envelope%'") >= 40);
  const place = (extra) => ({ action: "placeSupplierOrder", connectionId: 1, lines: lines(40), itemIds, overrideApproval: { reason: "approved by phone" }, ...extra });
  const marked = () => count("order_items WHERE orderId LIKE 'WAIT-%' AND blankOrderedAt IS NOT NULL");
  before = log(); calls.length = 0;
  ok("cut off while the lines are being marked: the order isn't on file as placed with its blanks still on the list", await cutOff("UPDATE ON order_items", "OLD.orderId = 'WAIT-39'", place()) >= 500
    && marked() === 0 && one("SELECT status s FROM supplier_orders ORDER BY id DESC LIMIT 1").s === "sending" && calls.filter(c => c.name === "SendPORequest").length === 1);
  d1._raw.exec("DELETE FROM supplier_orders");
  const placed = await act("20 styles ordered for 40 waiting orders", place());
  ok("…all 40 lines are marked ordered, on every order", placed.body.marked === 40 && marked() === 40 && count("orders WHERE orderId LIKE 'WAIT-%' AND blankOrderedAt IS NOT NULL") === 40 && placed.body.order.status === "placed" && placed.body.order.transactionId === "TX-1");
  const cancelled = await act("…and cancelled", { action: "cancelSupplierOrder", id: placed.body.order.id });
  ok("…all 40 are back on the list", cancelled.body.unmarked === 40 && marked() === 0);
  await act("6 styles fetched from the supplier", { action: "fetchVendorProducts", connectionId: 1, styles: Array.from({ length: 6 }, (_, i) => ({ style: "ST" + i })) });

  console.log("\n=== A thread chart ===");
  const chart = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ brand: "Sample Thread", type: "Poly", weight: "40", code: "T" + i, name: "Color " + i, colorHex: "AABBCC", ...extra }));
  ok("cut off part-way: none of it is kept", await cutOff("INSERT ON threads", "NEW.code = 'T300'", { action: "importThreadChart", rows: chart(600) }) >= 500 && count("threads WHERE brand = 'Sample Thread'") === 0);
  let r = await act("600 threads", { action: "importThreadChart", rows: chart(600) });
  ok("…all of them are in", r.body.created === 600 && r.body.updated === 0 && count("threads WHERE brand = 'Sample Thread'") === 600);
  d1._raw.exec("UPDATE threads SET notes = 'keep me', sourceFlag = 'est' WHERE code = 'T5'");
  r = await act("the chart again, with 10 more, no names and one thread twice", { action: "importThreadChart", rows: [...chart(610, { name: "", colorHex: "112233" }), chart(1)[0]] });
  const t5 = one("SELECT * FROM threads WHERE code = 'T5'");
  ok("…10 new, the rest refreshed; the name, the flag and the notes the chart doesn't have are kept", r.body.created === 10 && r.body.updated === 601 && t5.name === "Color 5" && t5.colorHex === "112233" && t5.notes === "keep me" && t5.sourceFlag === "est" && count("threads WHERE brand = 'Sample Thread'") === 610);

  console.log("\n=== A supplier's file ===");
  const products = (n, from = 0, price = 5) => Array.from({ length: n }, (_, i) => ({ vendor: "Sample Supply", style: "ST" + (from + i), name: "New style " + (from + i), brand: "Sample Brand", description: "About it", features: ["Soft"], connectionId: 1,
    colors: [{ color: "Navy", hex: "", images: [] }, { color: "Red", hex: "", images: [] }], sizes: ["S", "M"], prices: { Navy: { S: price, M: price + 1, L: price + 2 }, Red: { S: price } }, maps: { Navy: { S: 9 } }, weights: { Navy: { S: 5.5 } } }));
  const file = (list, sel) => ({ action: "applyVendorBlanks", products: list, selections: list.map(p => ({ key: `Sample Supply|${p.style}|Sample Brand`, images: [], ...sel(p) })) });
  r = await act("50 styles reviewed", { action: "previewVendorBlanks", products: products(50) });
  ok("…each with what changes", r.body.plans.length === 50 && r.body.plans.every(p => p.action === "update" && p.priceChanges === 2 && p.newColors === 1 && p.newSizes === 1));
  const refresh = file(products(50), () => ({ prices: true, newSizes: true, colors: ["Red"], images: [{ color: "Navy", url: "/api/img/blanks/" + "a".repeat(32) + ".jpg", fileName: "navy.jpg" }] }));
  const history = () => count("blank_vendor_prices WHERE blankId >= 2000");
  ok("cut off part-way: no style is changed", await cutOff("UPDATE ON blank_sizes", "OLD.blankId = 2040", refresh) >= 500 && history() === 0 && count("blank_sizes WHERE blankId >= 2000 AND color = 'Red'") === 0);
  r = await act("50 styles refreshed", refresh);
  const s49 = d1.q("SELECT color, size, vendorPriceCents c, mapPriceCents m, weightOz w FROM blank_sizes WHERE blankId = 2049 ORDER BY color, size");
  ok("…every one of them: prices, MAP, weight, the new size and the new color, with the price history", r.body.results.length === 50 && r.body.results.every(x => x.pricesChanged === 4 && x.sizesAdded === 2 && x.colorsAdded === 1 && x.mapsChanged === 1 && x.weightsFilled === 1 && x.imagesAdded === 1)
    && s49.length === 4 && s49.find(navy("S")).c === 500 && s49.find(navy("S")).m === 900 && s49.find(navy("S")).w === 5.5 && s49.find(navy("L")).c === 700 && history() === 200
    && count("blank_colors WHERE blankId >= 2000 AND color = 'Navy' AND imagesJson LIKE '%aaaa%'") === 50 && count("blanks WHERE id BETWEEN 2000 AND 2049 AND pricesCheckedAt IS NOT NULL") === 50 && count("audit_log WHERE action = 'inventory.blank_updated_from_vendor'") === 50);
  r = await act("…the same again", refresh);
  ok("…changes nothing", r.body.results.every(x => x.pricesChanged === 0 && x.sizesAdded === 0 && x.imagesAdded === 0) && history() === 200);
  const create = file(products(50, 500), () => ({ colors: ["Navy", "Red"], create: {} }));
  ok("cut off while creating: no blank is left without its sizes", await cutOff("INSERT ON blank_sizes", "NEW.vendorPriceCents = 700", create) >= 500 && count("blanks WHERE sku LIKE 'ST5__'") === 0);
  r = await act("50 new styles", create);
  const last = one("SELECT * FROM blanks WHERE sku = 'ST549'") || {};
  ok("…each a blank with its own colors and sizes", r.body.results.every(x => x.created && x.blankId > 0) && new Set(r.body.results.map(x => x.blankId)).size === 50 && r.body.results[49].blankId === Number(last.id)
    && last.name === "New style 549" && last.vendor === "Sample Supply" && Number(last.vendorConnectionId) === 1 && last.pricesCheckedAt && d1.q("SELECT * FROM blank_sizes WHERE blankId = ?", last.id).length === 4
    && Number(one("SELECT count(*) n FROM blank_sizes z JOIN blanks b ON b.id = z.blankId WHERE b.sku LIKE 'ST5__'").n) === 200);
  r = await act("…the same request again (its answer was lost)", create);
  ok("…makes no second set", count("blanks WHERE sku LIKE 'ST5__'") === 50);
  // Two of the file's styles are one blank here (it has no brand): the second goes on from the first.
  d1._raw.exec("UPDATE blanks SET brand = '' WHERE id = 2060");
  const two = ["Sample Brand", "Other Brand"].map((brand, i) => ({ vendor: "Sample Supply", style: "ST60", brand, colors: [{ color: "Navy" }], prices: { Navy: { S: 6 + i } } }));
  r = await act("two of the file's styles that are one blank", { action: "applyVendorBlanks", products: two, selections: two.map((p, i) => ({ key: `Sample Supply|ST60|${p.brand}`, prices: true, images: [{ color: "Navy", url: "/api/img/blanks/" + String(i).repeat(32) + ".jpg", fileName: i + ".jpg" }] })) });
  ok("…both photos are kept, and the history runs on", (JSON.parse(one("SELECT imagesJson j FROM blank_colors WHERE blankId = 2060 AND color = 'Navy'").j)).length === 2 && d1.q("SELECT previousCents p, priceCents c FROM blank_vendor_prices WHERE blankId = 2060 ORDER BY id").map(x => x.p + ">" + x.c).join() === "400>600,600>700");

  console.log("\n=== The blanks and products CSV ===");
  const rows = (cost) => Array.from({ length: 40 }, (_, i) => ({ style: "CSV" + i, name: "Row " + i, supplier: "Sample Supply", needle: "Needle " + i % 3, colors: "Navy|Red", cost_S: cost, cost_M: cost }));
  const sendAll = async (what, list, extra = {}) => {
    let at = 0, created = 0, updated = 0, requests = 0;
    while (at < list.length && requests++ < 40) { const part = list.slice(at, at + 20), x = await S.admin({ org: "club", action: "importBlanks", rows: part, rowOffset: at, ...extra }); if (x.status !== 200 || x.trips > BUDGET) { ok(`${what}: ${x.trips} queries`, false); return {}; } at += part.length - (x.body.left || 0); created += x.body.created; updated += x.body.updated; }
    return { created, updated };
  };
  let c = await sendAll("40 rows checked", rows("4"), { dryRun: true });
  ok("40 rows checked, each request within the limit", c.created === 40 && count("blanks WHERE sku LIKE 'CSV%'") === 0);
  c = await sendAll("40 new rows", rows("4"));
  ok("40 new rows, all imported", c.created === 40 && count("blanks WHERE sku LIKE 'CSV%'") === 40 && Number(one("SELECT count(*) n FROM blank_sizes z JOIN blanks b ON b.id = z.blankId WHERE b.sku LIKE 'CSV%'").n) === 160);
  c = await sendAll("the 40 again", rows("5"));
  ok("…and refreshed", c.updated === 40 && Number(one("SELECT count(*) n FROM blank_sizes z JOIN blanks b ON b.id = z.blankId WHERE b.sku LIKE 'CSV%' AND z.vendorPriceCents = 500").n) === 160);
  const goods = (price) => Array.from({ length: 20 }, (_, i) => ({ sku: "imp" + i, name: "Tee " + i, price, category: "Shirts", sizes: "S|M", colors: "Navy|Extra " + i, blank_style: "CSV" + i, graphics_locations: `Spot ${i}|Side ${i}` }));
  c = await sendAll("20 products", goods("20"), { action: "importProducts" });
  ok("20 products with new places to decorate, all imported and linked to their blanks", c.created === 20 && count("products WHERE productId LIKE 'imp%'") === 20 && count("product_blank_links WHERE productId LIKE 'imp%'") === 80 && count("locations WHERE name LIKE 'Spot %'") === 20);
  c = await sendAll("the 20 again", goods("25"), { action: "importProducts" });
  ok("…and refreshed", c.updated === 20 && count("products WHERE productId LIKE 'imp%' AND sizePricingCents LIKE '%2500%'") === 20 && count("locations WHERE name LIKE 'Spot %'") === 20);
})().catch(e => { console.error(e); process.exit(1); });
