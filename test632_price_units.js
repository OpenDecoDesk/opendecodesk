const fs = require("fs");
const { ok } = require("./testlib/check");
const { supplierShop, adminWindow } = require("./testlib/supplier-shop.js");

// A supplier's price is for one piece only when its unit says so: a dozen is divided, a case or a box of nobody knows how
// many is no price at all, and a price that isn't there is never $0. From a connected supplier, a product file and a CSV.
(async () => {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const S = await supplierShop(), { d1, db } = S;
  const ps = await S.M.load("functions/_lib/promostandards.js");
  const X = (b) => `<?xml version="1.0"?><S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>${b}</S:Body></S:Envelope>`;
  // tiers: [[minimum, price, unit]] of one part.
  const priceOf = async (tiers) => {
    const conn = { name: "Sample Supply", endpoints: { product: "https://s.example/p", ppc: "https://s.example/c" }, overrides: { fobId: "1" }, credentials: { id: "a", password: "b" } };
    const p = await ps.fetchVendorProduct(conn, "EX1", { media: false }, async (url) => new Response(X(/\/p$/.test(url)
      ? `<R><Product><productId>EX1</productId><productName>Example tee</productName><ProductPartArray><ProductPart><partId>1</partId><ColorArray><Color><colorName>Navy</colorName></Color></ColorArray><ApparelSize><labelSize>M</labelSize></ApparelSize></ProductPart></ProductPartArray></Product></R>`
      : `<R><Part><partId>1</partId><PartPriceArray>${tiers.map(([min, price, uom]) => `<PartPrice><minQuantity>${min}</minQuantity>${price == null ? "" : `<price>${price}</price>`}${uom == null ? "" : `<priceUom>${uom}</priceUom>`}</PartPrice>`).join("")}</PartPriceArray></Part></R>`), { status: 200 }));
    return { product: p, price: ((p.prices || {}).Navy || {}).M, why: ((p.noPrice || {}).Navy || {}).M || "" };
  };

  console.log("=== A connected supplier ===");
  ok("a piece is a piece, said or not", (await priceOf([[1, "4.50", "EA"]])).price === 4.5 && (await priceOf([[1, "4.50"]])).price === 4.5);
  ok("a dozen is divided", (await priceOf([[1, "54.00", "DZ"]])).price === 4.5);
  for (const u of ["CA", "BX", "PK", "ST", "XX"]) { const r = await priceOf([[1, "100", u]]); ok(`a price per ${u}: none, and it says why`, r.price === undefined && /how many pieces that is isn't given/.test(r.why)); }
  ok("no price, a 0 or an empty one: none, never $0", (await Promise.all([[[1, null, "EA"]], [[1, "0", "EA"]], [[1, "", "EA"]], [[1, "call", "EA"]], []].map(priceOf))).every(r => r.price === undefined && r.why));
  ok("priced by the dozen and by the piece: the smallest quantity in pieces", (await priceOf([[1, "42.00", "DZ"], [1, "4.50", "EA"]])).price === 4.5);
  ok("the case price first, a piece price after: the piece price", (await priceOf([[1, "100", "CA"], [2, "4.50", "EA"]])).price === 4.5);
  ok("the single piece has no price but a larger quantity does: none", (await priceOf([[1, "0", "EA"], [72, "4.00", "EA"]])).price === undefined);

  console.log("\n=== What reaches the blank ===");
  d1._raw.exec(`INSERT INTO blanks (id, name, sku, vendor, pricesCheckedAt, createdAt, updatedAt) VALUES (1, 'Example tee', 'EX1', 'Sample Supply', '2026-01-01T00:00:00.000Z', 't', 't');
    INSERT INTO blank_colors (blankId, color, imagesJson, sortOrder, createdAt, updatedAt) VALUES (1, 'Navy', '[]', 0, 't', 't');
    INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (1, 'Navy', 'S', 0, 400), (1, 'Navy', 'M', 0, 400), (1, 'Navy', 'L', 0, 0), (1, 'Navy', 'XL', 0, 400);`);
  const at = (size) => S.one("SELECT vendorPriceCents c FROM blank_sizes WHERE blankId=1 AND color='Navy' AND size=?", size), key = "Sample Supply|EX1";
  const vp = (o) => ({ vendor: "Sample Supply", style: "EX1", name: "Example tee", colors: [{ color: "Navy" }], ...o });
  const product = vp({ prices: { Navy: { S: 5, M: 0, "2XL": "" } }, noPrice: { Navy: { L: "priced per case", XL: "priced per case" } } });
  const plan = (await db.planVendorBlanks(d1, [product]))[0], row = (z) => plan.colors[0].prices.find(r => r.size === z);
  ok("the review shows a missing price as none, with the reason", row("M").price === null && /no price/.test(row("M").noPrice) && row("XL").noPrice === "priced per case" && row("S").price === 5);
  ok("…it is no change to a price on file, but a $0 from an earlier import goes", !row("M").change && !row("XL").change && row("L").change && plan.priceChanges === 2);
  let r = (await db.applyVendorBlanks(d1, [product], [{ key, prices: true, newSizes: true }]))[0];
  ok("applied: the price that came is set, the others stay, the $0 is emptied, a new size has none", at("S").c === 500 && at("M").c === 400 && at("XL").c === 400 && at("L").c === null && at("2XL") && at("2XL").c === null);
  ok("…it says how many had none, and the blank isn't called checked", r.noPrice === 4 && r.pricesChanged === 2 && S.one("SELECT pricesCheckedAt c FROM blanks WHERE id=1").c.startsWith("2026-01-01"));
  await db.applyVendorBlanks(d1, [vp({ prices: { Navy: { S: 5, M: 5, L: 5, XL: 5, "2XL": 6 } } })], [{ key, prices: true }]);
  ok("…once every size has one, it is", at("L").c === 500 && !S.one("SELECT pricesCheckedAt c FROM blanks WHERE id=1").c.startsWith("2026-01-01"));
  await db.applyVendorBlanks(d1, [vp({ style: "EX2", prices: { Navy: { S: 5, M: 0 } } })], [{ key: "Sample Supply|EX2", colors: ["Navy"], create: {} }]);
  ok("a new blank: a size with no price has none, not $0", same(d1.q("SELECT z.size, z.vendorPriceCents c FROM blank_sizes z JOIN blanks b ON b.id = z.blankId WHERE b.sku='EX2' ORDER BY z.size"), [{ size: "M", c: null }, { size: "S", c: 500 }]));
  const long = (await db.planVendorBlanks(d1, [vp({ colors: [], prices: { "*": { S: 7 } }, noPrice: { "*": { M: "priced per case" } } })]))[0];
  ok("a file with no colors: the same for every color", long.colors[0].prices.find(z => z.size === "S").price === 7 && long.colors[0].prices.find(z => z.size === "M").noPrice === "priced per case");

  console.log("\n=== A vendor's product file ===");
  const { w, d } = await adminWindow(async (b) => b.action === "previewVendorBlanks" ? { status: 200, body: { status: "ok", plans: await db.planVendorBlanks(d1, b.products) } } : { status: 200, body: { status: "ok", locations: [], needleTypes: [], categories: [] } });
  const parse = (csv) => JSON.parse(JSON.stringify(w.parseVendorProductFile_(csv, "Sample Supply").products[0]));
  let p = parse("Style,Color,Size,Price,UOM,Case Qty\nEX1,Navy,S,54,DZ,72\nEX1,Navy,M,4.5,EA,72\nEX1,Navy,L,324,CS,72\nEX1,Navy,XL,100,BX,\nEX1,Navy,2XL,,EA,72\nEX1,Navy,3XL,0,EA,72");
  ok("a unit column that may say how the item is sold: a dozen is divided, a case or a box leaves the price as written", same(p.prices, { Navy: { S: 4.5, M: 4.5, L: 324, XL: 100 } }));
  ok("…and the unit goes with the price; a piece's has none", same(Object.keys(p.priceUnits.Navy), ["S", "L", "XL"]) && /\$54\.00 per DZ in the file, divided by 12/.test(p.priceUnits.Navy.S) && /unit is CS/.test(p.priceUnits.Navy.L));
  const shown = (await db.planVendorBlanks(d1, [p]))[0].colors[0].prices;
  ok("…to the review", /unit is CS/.test(shown.find(z => z.size === "L").unit) && !shown.find(z => z.size === "M").unit);
  const sure = parse("Style,Color,Size,Price,Price UOM,Case Qty\nEX1,Navy,L,324,CS,72\nEX1,Navy,XL,100,BX,");
  ok("a column that says it is the price's unit: a case is divided by the pieces the file gives, a box is no price", same(sure.prices, { Navy: { L: 4.5 } }) && /priced per BX/.test(sure.noPrice.Navy.XL));
  ok("…an empty price and a 0 are no price", same(Object.keys(p.noPrice.Navy), ["2XL", "3XL"]) && same(p.sizes, ["S", "M", "L", "XL", "2XL", "3XL"]));
  p = parse("Style,Color,Size,Price\nEX1,Navy,S,35.40/dz\nEX1,Navy,M,$4.50 ea\nEX1,Navy,L,100 / case\nEX1,Navy,XL,\"$1,234.50\"\nEX1,Navy,2XL,\"4,50\"\nEX1,Navy,3XL,ask us\nEX1,Navy,4XL,USD 6");
  ok("a unit written with the price", p.prices.Navy.S === 2.95 && p.prices.Navy.M === 4.5 && /per case/.test(p.noPrice.Navy.L));
  ok("…a price that can't be read is none", p.prices.Navy.XL === 1234.5 && /can't be read/.test(p.noPrice.Navy["2XL"]) && /can't be read/.test(p.noPrice.Navy["3XL"]) && p.prices.Navy["4XL"] === 6);
  p = parse("Style,Color,Cost_S,Cost_M,Cost_L,UOM\nEX1,Navy,54,,0,dozen");
  ok("one column per size: divided too; empty is a size it doesn't come in", same(p.prices, { Navy: { S: 4.5 } }) && same(Object.keys(p.noPrice.Navy), ["L"]));
  ok("a column called unit about something else changes nothing", parse("Style,Color,Size,Price,Unit\nEX1,Navy,S,4.5,pounds").prices.Navy.S === 4.5 && parse("Style,Color,Size,Price,Unit\nEX1,Navy,S,54,dozen").prices.Navy.S === 4.5);
  ok("a MAP on a row priced by the dozen isn't taken for a piece's", !parse("Style,Color,Size,Price,UOM,MAP\nEX1,Navy,S,54,DZ,96").maps && parse("Style,Color,Size,Price,UOM,MAP\nEX1,Navy,S,5,EA,8").maps.Navy.S === 8);
  w.showVendorBlankReview_([vp({ prices: { Navy: { S: 5 } }, noPrice: { Navy: { M: "priced per case" } }, priceUnits: { Navy: { S: "the file's unit is CS" } } })], {});
  for (let i = 0; i < 300 && !d.querySelector(".vb-noprice"); i++) await new Promise(res => setTimeout(res, 10));
  ok("the review window says which size has no price, why, and what it stays at", /M no price \(priced per case; stays at \$5\.00\)/.test((d.querySelector(".vb-noprice") || {}).textContent));
  ok("…and the file's unit beside a price it may matter for", /\$5\.00.*the file's unit is CS/.test((d.querySelector(".vb-unit") || { parentElement: {} }).parentElement.textContent));
  ok("an invoice PDF that counts by the dozen gets a warning", /says "DZ"/.test(w.pdfUnitWarning_([{ str: "2" }, { str: "DZ" }, { str: "35.00" }])) && !w.pdfUnitWarning_([{ str: "24" }, { str: "Navy" }, { str: "Case discount" }]));
  w.close();

  console.log("\n=== The blanks CSV ===");
  const csv = (rows, dryRun) => db.importBlanksCsv(d1, rows, { dryRun });
  let c = await csv([{ style: "EX5", name: "CSV tee", cost_S: "54", cost_M: "0", uom: "dozen", colors: "Navy" }, { style: "EX6", name: "Case tee", cost_S: "100", unit: "case" }, { style: "EX7", name: "Plain tee", cost_S: "4.50", unit: "apparel" }]);
  const sizes = (sku) => d1.q("SELECT z.size, z.vendorPriceCents v, z.purchasePriceCents c FROM blank_sizes z JOIN blanks b ON b.id = z.blankId WHERE b.sku=? ORDER BY z.size", sku);
  ok("a dozen is divided, and a cost of 0 is no price", same(sizes("EX5"), [{ size: "M", v: null, c: 0 }, { size: "S", v: 450, c: 450 }]) && c.results[0].notes.some(n => /divided by 12/.test(n)) && c.results[0].notes.some(n => /M: the cost is 0/.test(n)));
  ok("per case with no count: the row isn't imported, and says so", !sizes("EX6").length && c.results[1].problems.some(x => /per "case"/.test(x)));
  ok("a unit column about something else is left out of it", sizes("EX7")[0].v === 450);
  c = await csv([{ style: "EX5", name: "CSV tee", cost_S: "0", cost_L: "0" }]);
  ok("imported again with 0: the price on file stays, a new size has none", same(sizes("EX5"), [{ size: "L", v: null, c: 0 }, { size: "M", v: null, c: 0 }, { size: "S", v: 450, c: 450 }]));

  console.log("\n=== One rule ===");
  const body = (file, name) => { const s = fs.readFileSync(__dirname + "/" + file, "utf8"), i = s.indexOf(`function ${name}(unit)`); return s.slice(s.indexOf("{", i), s.indexOf("\n}\n", i)); };
  ok("the unit rule is the same text on the page, in the import and for a connected supplier", body("public/admin.js", "vendorUnitPieces_").length > 200 && new Set([body("public/admin.js", "vendorUnitPieces_"), body("functions/_lib/db.js", "importUnitPieces_"), body("functions/_lib/promostandards.js", "psUnitPieces_")]).size === 1);
  ok("…and knows a count written with the unit", ps.psUnitPieces_ && same(["", "Each", "DOZ.", "case of 72", "CS/72", "3-pack", "12 per box", "case", "pair", "dozen case"].map(ps.psUnitPieces_), [1, 1, 12, 72, 72, 3, 12, 0, 0, 0]));
  const { invoiceFromModel } = await S.M.load("functions/_lib/invoiceAi.js");
  ok("an invoice read with no price says to type it", invoiceFromModel({ lines: [{ description: "Tee", color: "Navy", size: "M", qty: 3, unitCost: 0, lineTotal: 0 }] }, "Tee Navy M 3 0").warnings.some(x => /no price or total was read/.test(x)));
})().catch(e => { console.error(e); process.exit(1); });
