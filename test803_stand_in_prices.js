// A general blank priced from its stand-ins, and the pairs set from either side (migrations/0160).
//   * with the box ticked, no color + size of a general blank is priced below a garment in use that stands in for it,
//     whether one stand-in has that size or all do; prices only go up, and MAP goes with them;
//   * every way a price, a size, a color or a pair can change does it: the form, a vendor's file, both CSV imports, a receipt,
//     a void and its undoing, costs worked out again, a merge, an unarchive, a voided finished piece;
//   * orders, quotes and products keep the prices they have; a blank without the box is never touched;
//   * the pairs are one list, whichever blank they are set on; a window left open doesn't undo the other side's change;
//   * few rows are read, however big the catalog.
// Real db.js + orders.js on sql.js with every migration; the admin page in jsdom. Invented shops, garments, vendors.
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { JSDOM, ResourceLoader } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { countD1 } = require("./testlib/query-count");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + `\nreturn { createBlank, updateBlank, deleteBlank, mergeBlanks, addBlankSizes, setBlankArchived, getAllBlanks, receiveBlanks, voidInventoryMovement, restoreInventoryMovement,
  recomputeBlankAverageCosts, importBlanksCsv, importProductsCsv, applyVendorBlanks, createProduct, setBlankLink, insertOrder, getOrderById, getBlankVendorPriceHistory, raiseGeneralPrices_, standInSizes_, colorPairs_, sizesByBlank_ };`)();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/promostandards.js")) + "\n" + strip(read("functions/_lib/vendorCredentials.js")) + "\n" + strip(read("functions/_lib/vendorLog.js")) + "\n" + strip(read("functions/_lib/supplierOrders.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[request.headers.get('x-role') || 'admin'] || null, need === 'staff' ? '*' : need) ? null : new Response(JSON.stringify({ status: 'error' }), { status: 403 });\n" +
  "const adminActor = () => 'owner@test'; " + roles.adminAs({ roleFrom: "request.headers.get('x-role') || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null; const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
const files = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
async function fresh(before) {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of files) if (!before || f < before) d1.execFile(read("migrations/" + f));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1);");
  return d1;
}
const refused = async (fn) => { try { await fn(); return ""; } catch (e) { return e.userFacing ? e.message : "crashed: " + e.message; } };

(async () => {
  const d1 = await fresh();
  const waiting = [];
  const call = async (body, role = "admin", db = d1) => {
    const res = await api({ env: { DB: db }, waitUntil: (p) => waiting.push(Promise.resolve(p).catch(() => {})),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => ({ key: "x", ...body }), headers: { get: (h) => h.toLowerCase() === "x-role" ? role : null } } });
    const out = { status: res.status, body: JSON.parse(await res.text()) };
    await Promise.all(waiting.splice(0));
    return out;
  };
  const row = (id, size, color = "Black", db = d1) => db.q(`SELECT vendorPriceCents AS v, purchasePriceCents AS avg, mapPriceCents AS map, weightOz AS oz, quantity AS q FROM blank_sizes WHERE blankId = ${id} AND color = '${color}' AND size = '${size}'`)[0];
  const price = (id, size, color) => { const r = row(id, size, color); return r && (r.v != null ? r.v : r.avg); };
  const blank = async (name, colors, more = {}, db = d1) => (await lib.createBlank(db, { name, productType: "shirt", ...more, colors: Object.entries(colors).map(([color, sizes]) => ({ color, sizes: Object.entries(sizes).map(([size, p]) =>
    ({ size, quantity: 0, ...(p && typeof p === "object" ? p : p == null ? {} : { vendorPrice: p }) })) })) })).id;
  // A save of the form: what is on file, with these changed.
  const save = async (id, change = {}, sizes = {}, db = d1) => {
    const b = (await lib.getAllBlanks(db, { includeArchived: true })).find(x => x.id === id);
    return lib.updateBlank(db, id, { name: b.name, productType: b.productType, vendor: b.vendor, brand: b.brand, sku: b.sku, ...change,
      colors: change.colors || b.colors.map(c => ({ color: c.color, sizes: c.sizes.map(z => ({ size: z.size, quantity: z.quantity, baseQuantity: z.quantity, ...(sizes[c.color + " " + z.size] || {}) })) })) }, null, { actor: "owner@test" });
  };
  // Every size of every general blank with the box that is below a stand-in, worked out here on its own.
  const norm = (v) => String(v).toLowerCase().replace(/\s/g, "");
  const below = (db = d1) => {
    const all = db.q("SELECT * FROM blank_sizes"), eff = (z) => z.vendorPriceCents ?? z.purchasePriceCents, out = [];
    for (const g of db.q("SELECT id FROM blanks WHERE pricesFromStandIns = 1")) for (const p of db.q(`SELECT s.blankId FROM blank_stand_ins s JOIN blanks b ON b.id = s.blankId WHERE s.generalBlankId = ${g.id} AND b.archivedAt IS NULL`))
      for (const z of all.filter(z => z.blankId === g.id)) {
        const same = all.filter(x => x.blankId === p.blankId && norm(x.size) === norm(z.size));
        for (const x of same.length === 1 ? same : same.filter(x => norm(x.color) === norm(z.color))) if (eff(z) < eff(x) || (z.mapPriceCents || 0) < (x.mapPriceCents || 0) || (z.weightOz || 0) < (x.weightOz || 0)) out.push([g.id, z.color, z.size, eff(z), eff(x)]);
      }
    return out;
  };

  console.log("=== The price ===");
  const general = await blank("Black dress shirt", { Black: { S: 5, M: 10, L: 10, XL: null } });
  const one = await blank("Maker one", { black: { M: { vendorPrice: 12, mapPrice: 30 }, l: 9, XL: 14 } }, { standsInForIds: [general] });
  const two = await blank("Maker two", { Jet: { M: 11, XL: 15 } }, { standsInForIds: [general] });
  ok("without the box nothing changes", price(general, "M") === 1000 && row(general, "XL").v === null);
  await save(general, { pricesFromStandIns: true });
  ok("ticked: a size both have takes the dearest", price(general, "M") === 1200 && price(general, "XL") === 1500);
  ok("…a size only one has counts too, and a dearer price already there stays", price(general, "L") === 1000);
  ok("…a size no stand-in has is left alone", price(general, "S") === 500);
  ok("…MAP goes with it", row(general, "M").map === 3000 && row(general, "L").map === null);
  ok("…the average cost isn't touched, and the blank says the box is ticked", row(general, "M").avg === 1000 && (await lib.getAllBlanks(d1)).find(b => b.id === general).pricesFromStandIns === true);
  const hist = (await lib.getBlankVendorPriceHistory(d1, general)).find(h => h.size === "M");
  ok("the price history says what it was, who saved and why", hist.previous === 10 && hist.price === 12 && hist.actor === "owner@test" && /stand-ins/.test(hist.note));

  console.log("\n=== A stand-in's price changes ===");
  await save(two, {}, { "Jet M": { vendorPrice: 13 } });
  ok("dearer: the general blank follows", price(general, "M") === 1300);
  await save(two, {}, { "Jet M": { vendorPrice: 7 } });
  ok("cheaper: it stays", price(general, "M") === 1300);
  await save(general, {}, { "Black M": { vendorPrice: 12.5 } });
  ok("lowering it by hand works down to the stand-ins", price(general, "M") === 1250);
  await save(general, {}, { "Black M": { vendorPrice: 1 } });
  ok("…and not below them", price(general, "M") === 1200);
  await save(general, {}, { "Black M": { vendorPrice: "" } });
  ok("…nor by emptying it, when that leaves less", price(general, "M") === 1200);
  await save(one, {}, { "black M": { mapPrice: 35 } });
  ok("a MAP alone", row(general, "M").map === 3500 && price(general, "M") === 1200);
  await save(two, { colors: [{ color: "Jet", sizes: [{ size: "M", quantity: 0 }, { size: "XL", quantity: 0 }, { size: "S", quantity: 0, vendorPrice: 8 }] }] });
  ok("a size added to a stand-in", price(general, "S") === 800);
  await lib.addBlankSizes(d1, general, [{ color: "Navy", size: "M" }]);
  ok("a color added to the general blank: a stand-in with one color of the size fills it", price(general, "M", "Navy") === 1200);
  const multi = await blank("Two colors", { Black: { M: 2 }, Navy: { M: 20 } }, { standsInForIds: [general] });
  ok("a new stand-in with a price counts at once, color by color", price(general, "M", "Navy") === 2000 && price(general, "M") === 1200);
  await save(multi, { colors: [{ color: "Navy", sizes: [{ size: "M", quantity: 0 }] }] });
  ok("a color taken off a stand-in: the one left fills every color", price(general, "M") === 2000);
  ok("nothing is below", below().length === 0);

  await save(one, {}, { "black M": { weightOz: 6.5 }, "black XL": { weightOz: 9 } });
  await save(two, {}, { "Jet M": { weightOz: 7.25 } });
  ok("weights, for shipping: the heaviest stand-in's, per size", row(general, "M").oz === 7.25 && row(general, "XL").oz === 9 && row(general, "L").oz === null);
  await save(two, {}, { "Jet M": { weightOz: 3 } });
  ok("…a lighter one later lowers nothing", row(general, "M").oz === 7.25);
  await save(general, {}, { "Black M": { weightOz: 1 }, "Black XL": { weightOz: 12 } });
  ok("…and one typed on the general blank stays if it is heavier, not if it is lighter", row(general, "M").oz === 6.5 && row(general, "XL").oz === 12);

  console.log("\n=== Several general blanks, and one without the box ===");
  const g2 = await blank("Work shirt", { Black: { M: 1 } }, { pricesFromStandIns: true }), g3 = await blank("No box", { Black: { M: 1 } });
  const shared = await blank("Fills three", { Black: { M: 21 } }, { standsInForIds: [general, g2, g3] });
  ok("each one with the box follows, the other doesn't", price(general, "M") === 2100 && price(g2, "M") === 2100 && price(g3, "M") === 100);
  await save(shared, { standsInForIds: [g2] }, { "Black M": { vendorPrice: 22 } });
  ok("once it isn't a stand-in any more it doesn't count, and nothing comes down", price(general, "M") === 2100 && price(g2, "M") === 2200);
  await save(g3, { pricesFromStandIns: true });
  ok("the box with no stand-ins does nothing", price(g3, "M") === 100);
  await save(shared, { standsInForIds: [g2, g3] });
  ok("…until there is one", price(g3, "M") === 2200);

  console.log("\n=== The other ways a price changes ===");
  const noPrice = await blank("No vendor price", { Black: { M: null } }, { standsInForIds: [g2] });
  await lib.receiveBlanks(d1, { blankId: noPrice, lines: [{ color: "Black", size: "M", qty: 2, unitCost: 25 }] });
  ok("a receipt: a size with no vendor price is worth its average cost", price(g2, "M") === 2500);
  const mv = (await lib.receiveBlanks(d1, { blankId: noPrice, lines: [{ color: "Black", size: "M", qty: 2, unitCost: 35 }] }))[0];
  ok("…and the next one", price(g2, "M") === 3000);
  await lib.voidInventoryMovement(d1, mv, "typo");
  await save(g2, {}, { "Black M": { vendorPrice: 25 } });
  await lib.restoreInventoryMovement(d1, mv);
  ok("an entry voided, then restored", price(g2, "M") === 3000);
  const cheap = (await lib.receiveBlanks(d1, { blankId: noPrice, lines: [{ color: "Black", size: "M", qty: 4, unitCost: 10 }] }))[0];
  await save(g2, {}, { "Black M": { vendorPrice: 20 } });
  ok("(the average came down to $20; another stand-in is $22)", price(g2, "M") === 2200);
  await lib.voidInventoryMovement(d1, cheap, "typo");
  ok("voiding a cheap receipt takes the average up, and it follows", price(g2, "M") === 3000);
  d1._raw.exec(`UPDATE blank_sizes SET purchasePriceCents = 100 WHERE blankId = ${noPrice}; UPDATE blank_sizes SET vendorPriceCents = 2200 WHERE blankId = ${g2}`);
  await lib.recomputeBlankAverageCosts(d1, noPrice);
  ok("average costs worked out again", price(g2, "M") === 3000);

  const fileOne = await blank("File blank", { Black: { M: 3 } }, { sku: "F-1", vendor: "Alpha Supply", standsInForIds: [g3] });
  d1._raw.exec("INSERT OR IGNORE INTO vendors (name, forBlanks, createdAt, updatedAt) VALUES ('Alpha Supply', 1, 't', 't')");
  let r = await call({ action: "importBlanks", rows: [{ style: "F-1", name: "File blank", supplier: "Alpha Supply", category: "shirt", cost_M: "40.00" }] });
  ok("Import blanks", r.status === 200 && price(g3, "M") === 4000 && r.body.raised.length === 1 && r.body.raised[0].name === "No box" && r.body.raised[0].sizes === 1);
  r = await call({ action: "importBlanks", dryRun: true, rows: [{ style: "F-1", name: "File blank", supplier: "Alpha Supply", category: "shirt", cost_M: "90.00" }] });
  ok("…its preview changes nothing", price(g3, "M") === 4000 && r.body.raised.length === 0);
  const product = { vendor: "Alpha Supply", style: "F-1", name: "File blank", colors: [{ color: "Black" }], sizes: ["M"], prices: { Black: { M: 45 } }, weights: { Black: { M: 11 } } };
  const key = (await call({ action: "previewVendorBlanks", products: [product] })).body.plans[0];
  r = await call({ action: "applyVendorBlanks", products: [product], selections: [{ key: key.key, blankId: fileOne, colors: [], prices: true }] });
  ok("a vendor's file or connection", key.blankId === fileOne && price(fileOne, "M") === 4500 && price(g3, "M") === 4500 && row(g3, "M").oz === 11 && r.body.raised[0].blankId === g3);
  ok("…each is in the audit log, as raised by stand-ins", d1.q("SELECT detail FROM audit_log WHERE action = 'inventory.vendor_prices_changed'").some(a => { const x = JSON.parse(a.detail); return x.blankId === g3 && x.fromStandIns === true && x.changes[0].to === 45; }));
  const gp = await blank("Product's blank", { Red: { M: 1 } }, { sku: "GP-1", pricesFromStandIns: true });
  await blank("Fills it", { Any: { M: 6 } }, { standsInForIds: [gp] });
  await lib.importProductsCsv(d1, "club", [{ sku: "p1", name: "Shirt", category: "shirt", price: "20", sizes: "M", default_colors: "Red|Blue", all_colors: "Red|Blue", blank_style: "GP-1" }]);
  ok("Import products, which can give a blank new colors", price(gp, "M", "Blue") === 600);

  const resting = await blank("Resting", { Black: { M: 60 } });
  await lib.setBlankArchived(d1, resting, true);
  await save(resting, { standsInForIds: [g3] });
  ok("an archived stand-in can't be picked, so it doesn't count", price(g3, "M") === 4500);
  await lib.setBlankArchived(d1, resting, false);
  ok("…until it is back in use", price(g3, "M") === 6000);

  const into = await blank("Merged into", { Black: { M: 2 } }), from = await blank("Merged away", { Black: { M: 2 } }, { pricesFromStandIns: true });
  await blank("Fills the merged one", { Black: { M: 7 } }, { standsInForIds: [from] });
  await lib.mergeBlanks(d1, { targetId: into, sourceIds: [from] });
  ok("a merge: the stand-ins and the box go along", price(into, "M") === 700 && d1.q(`SELECT pricesFromStandIns AS p FROM blanks WHERE id = ${into}`)[0].p === 1);
  ok("nothing is below", below().length === 0);

  console.log("\n=== Chains and loops, should a database hold them ===");
  const [a, b, c] = [await blank("A", { Black: { M: 1 } }, { pricesFromStandIns: true }), await blank("B", { Black: { M: 2 } }, { pricesFromStandIns: true }), await blank("C", { Black: { M: 3 } }, { pricesFromStandIns: true })];
  d1._raw.exec(`INSERT INTO blank_stand_ins (blankId, generalBlankId) VALUES (${c}, ${b}), (${b}, ${a}), (${a}, ${c})`);
  await save(c, {}, { "Black M": { vendorPrice: 9 } });
  ok("a loop ends, with every one at the dearest", [a, b, c].every(x => price(x, "M") === 900));

  console.log("\n=== What is sold keeps its price ===");
  await lib.createProduct(d1, "club", { productId: "dress", type: "shirt", name: "Dress Shirt", pricingMode: "sized", sizePricing: { M: 30 }, visible: true, noDesignNeeded: true });
  await lib.setBlankLink(d1, "club", "dress", "", "M", general, "Black", "M");
  await lib.insertOrder(d1, { orderId: "ODD-803", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-05-01T12:00:00.000Z" }, [{ productId: "dress", name: "Dress Shirt", type: "shirt", size: "M", qty: 2, unitPrice: 30, lineTotal: 60 }]);
  d1._raw.exec(`INSERT INTO customers (id, name, email, createdAt, updatedAt) SELECT 803, 'Sam Example', 'sam803@example.com', 't', 't' WHERE NOT EXISTS (SELECT 1 FROM customers WHERE id = 803);
    INSERT INTO estimates (id, number, orgId, customerId, createdAt, updatedAt) VALUES (803, 'Q-803', 'club', 803, 't', 't')`);
  const books = () => JSON.stringify(["orders", "order_items", "products", "estimates", "estimate_items"].map(t => d1.q(`SELECT * FROM ${t} ORDER BY rowid`)));
  const before = books();
  r = await call({ action: "updateBlank", id: one, name: "Maker one", productType: "shirt", colors: [{ color: "black", sizes: [{ size: "M", quantity: 0, vendorPrice: 55 }, { size: "l", quantity: 0 }, { size: "XL", quantity: 0 }] }] });
  ok("orders, quotes and products are as they were", r.status === 200 && price(general, "M") === 5500 && books() === before);
  ok("the answer names the blank raised, and the product to price again", r.body.raised.length === 1 && r.body.raised[0].blankId === general && r.body.repricing.some(p => p.productId === "dress"));
  ok("…with no amounts in what it says was raised", Object.keys(r.body.raised[0]).sort().join() === "blankId,maps,name,sizes,weights");

  console.log("\n=== The pairs, from either side ===");
  const ins = (id) => d1.q(`SELECT blankId FROM blank_stand_ins WHERE generalBlankId = ${id} ORDER BY blankId`).map(x => x.blankId).join(), fills = (id) => d1.q(`SELECT generalBlankId AS g FROM blank_stand_ins WHERE blankId = ${id} ORDER BY g`).map(x => x.g).join();
  const G = await blank("General", { Black: { M: 1 } }), G9 = await blank("Other general", { Black: { M: 1 } }), x = await blank("X", { Black: { M: 5 } }), y = await blank("Y", { Black: { M: 6 } }), z = await blank("Z", { Black: { M: 7 } });
  const form = (id, more) => call({ action: "updateBlank", id, name: "Same", ...more });
  r = await form(G, { standInIds: [x, y], shownStandInIds: [], pricesFromStandIns: true });
  ok("set on the general blank: each garment says so, and prices follow", r.status === 200 && ins(G) === [x, y].join() && (await lib.getAllBlanks(d1)).find(q => q.id === x).standsInForIds.join() === String(G) && price(G, "M") === 600);
  await form(x, { standsInForIds: [], shownStandsInForIds: [G] });
  ok("taken off on the garment: gone on the general blank", ins(G) === String(y));
  await form(z, { standsInForIds: [G, G9], shownStandsInForIds: [] });
  ok("added on the garment", ins(G) === [y, z].join() && ins(G9) === String(z) && price(G, "M") === 700);
  await form(G, { standInIds: [x, y], shownStandInIds: [y] });
  ok("a window opened before that: its own change is made, the other side's stays", ins(G) === [x, y, z].join());
  await form(G, { standInIds: [x], shownStandInIds: [x, y] });
  ok("…unticking takes off only that one", ins(G) === [x, z].join() && fills(z) === [G, G9].sort((p, q) => p - q).join());
  await form(G, { standInIds: [x, y] });
  ok("without what was shown, the list sent is the whole list", ins(G) === [x, y].join());
  r = await form(G, { name: "General" });
  ok("a save that says nothing of pairs leaves them", r.status === 200 && ins(G) === [x, y].join() && d1.q(`SELECT pricesFromStandIns AS p FROM blanks WHERE id = ${G}`)[0].p === 1);
  const no = async (id, more, re) => { const was = JSON.stringify(d1.q("SELECT * FROM blank_stand_ins")); const q = await form(id, more); return q.status === 400 && re.test(q.body.message) && JSON.stringify(d1.q("SELECT * FROM blank_stand_ins")) === was; };
  ok("one level only: a general blank can't be picked as a stand-in", await no(G9, { standInIds: [G] }, /Other blanks stand in for (General|Same)/));
  ok("…nor can a stand-in be given stand-ins", await no(x, { standInIds: [G9] }, /stands in for another/));
  ok("…nor a general blank stand in for another", await no(G, { standsInForIds: [G9] }, /can't stand in for another/));
  ok("…nor for itself, from either side", await no(G9, { standInIds: [G9] }, /itself/) && await no(G9, { standsInForIds: [G9] }, /itself/));
  ok("…nor one that isn't on file", await no(G9, { standInIds: [99999] }, /wasn't found/));
  ok("…nor both at once on a new blank", (await call({ action: "createBlank", name: "Both", standInIds: [x], standsInForIds: [G9] })).status === 400);
  r = await form(G, { standInIds: [], standsInForIds: [G9], shownStandInIds: [x, y], shownStandsInForIds: [] });
  ok("its stand-ins taken off and made one itself, in one save", r.status === 200 && ins(G) === "" && fills(G) === String(G9));
  r = await form(G, { standInIds: [x], standsInForIds: [], shownStandInIds: [], shownStandsInForIds: [G9] });
  ok("…and back", r.status === 200 && ins(G) === String(x) && fills(G) === "");
  r = await call({ action: "createBlank", name: "New general", productType: "shirt", colors: [{ color: "Black", sizes: [{ size: "M", quantity: 0 }] }], standInIds: [x, y], pricesFromStandIns: true });
  ok("on a new blank too", r.status === 200 && ins(r.body.id) === [x, y].join() && price(r.body.id, "M") === 600);
  ok("a role that can't change blanks can't", (await call({ action: "updateBlank", id: G, standInIds: [] }, "viewer")).status === 403);

  console.log("\n=== Any order of changes ===");
  const rnd = (() => { let s = 803; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >>> 12) % n; }; })();   // (the low bits only alternate)
  const f1 = await fresh(), pool = [], SIZES = ["S", "M", "L"], COLORS = ["Black", "Navy"];
  for (let i = 0; i < 8; i++) pool.push(await blank("F" + i, Object.fromEntries(COLORS.slice(0, 1 + i % 2).map(q => [q, { S: 1 + rnd(20), M: i % 3 ? 1 + rnd(20) : null, L: 1 + rnd(20) }])), { pricesFromStandIns: i < 3 }, f1));
  let bad = 0, fell = 0, did = 0, paired = 0, crashed = "";
  for (let i = 0; i < 250; i++) {
    const id = pool[rnd(pool.length)], isGeneral = pool.indexOf(id) < 3, was = new Map(f1.q("SELECT blankId, color, size, vendorPriceCents AS v FROM blank_sizes").map(q => [[q.blankId, q.color, q.size].join("|"), q.v]));
    const what = rnd(6);
    let typed = new Set();
    try {
      if (what === 0) { const q = f1.q(`SELECT color, size FROM blank_sizes WHERE blankId = ${id}`); const t = q[rnd(q.length)]; typed.add([id, t.color, t.size].join("|")); await save(id, {}, { [t.color + " " + t.size]: { vendorPrice: rnd(5) ? 1 + rnd(40) : "", ...(rnd(3) ? {} : { mapPrice: rnd(60) }), ...(rnd(3) ? {} : { weightOz: 1 + rnd(20) / 2 }) } }, f1); }
      else if (what === 1) await save(id, isGeneral ? { standInIds: pool.slice(3).filter(() => rnd(2)) } : { standsInForIds: pool.slice(0, 3).filter(() => rnd(2)) }, {}, f1);
      else if (what === 2) await lib.receiveBlanks(f1, { blankId: id, lines: [{ color: "Black", size: SIZES[rnd(3)], qty: 1 + rnd(4), unitCost: 1 + rnd(50) }] });
      else if (what === 3) await lib.addBlankSizes(f1, id, [{ color: COLORS[rnd(2)], size: ["XL", "M"][rnd(2)] }]);
      else if (what === 4) await lib.setBlankArchived(f1, id, !!rnd(2));
      else { const m = f1.q("SELECT id, voidedAt FROM inventory_movements WHERE kind = 'purchase'"); if (m.length) { const t = m[rnd(m.length)]; await (t.voidedAt ? lib.restoreInventoryMovement : lib.voidInventoryMovement)(f1, t.id, "test"); } }
      did++;
    } catch (e) { if (!e.userFacing) crashed = crashed || e.message; }
    bad += below(f1).length; paired += f1.q("SELECT COUNT(*) AS n FROM blank_stand_ins")[0].n > 0;
    for (const q of f1.q("SELECT blankId, color, size, vendorPriceCents AS v FROM blank_sizes")) { const k = [q.blankId, q.color, q.size].join("|"); if (was.get(k) != null && !typed.has(k) && (q.v == null || q.v < was.get(k))) fell++; }
  }
  const rose = f1.q("SELECT COUNT(*) AS n FROM blank_vendor_prices WHERE note LIKE 'Raised%'")[0].n;
  ok(`${did} changes in a random order: never below a stand-in, and no price nobody typed ever went down (${rose} raised)${crashed ? " — " + crashed : ""}`, did > 150 && bad === 0 && fell === 0 && !crashed && paired > 100 && rose > 20);

  console.log("\n=== A save that stops partway, and two at once ===");
  const f2 = await fresh(), raw = (sql) => f2.q(sql);
  const gOne = await blank("General one", { Black: { M: 10 }, Navy: { M: 10 } }, {}, f2), sOne = await blank("Dear one", { Black: { M: 20 } }, {}, f2), gThree = await blank("General three", { Black: { M: 1 } }, {}, f2);
  const pairs2 = () => raw("SELECT blankId || '>' || generalBlankId AS p FROM blank_stand_ins ORDER BY 1").map(q => q.p).join();
  const two2 = [{ color: "Black", sizes: [{ size: "M", quantity: 0 }] }, { color: "Black", sizes: [{ size: "M", quantity: 0 }] }];
  r = await call({ action: "updateBlank", id: gOne, name: "Renamed", productType: "shirt", colors: two2, standInIds: [sOne], pricesFromStandIns: true }, "admin", f2);
  ok("two colors with one name are refused in words, and nothing is saved", r.status === 409 && /both called “Black”/.test(r.body.message) && pairs2() === "" && raw(`SELECT name, pricesFromStandIns AS p FROM blanks WHERE id = ${gOne}`).every(q => q.name === "General one" && q.p === 0));
  ok("…on a new blank too", /both called “Black”/.test(await refused(() => lib.createBlank(f2, { name: "Twice", productType: "shirt", colors: two2 }))) && raw("SELECT COUNT(*) AS n FROM blanks WHERE name = 'Twice'")[0].n === 0);
  // Something else happening at the moment the colors are written.
  const during = (then) => { let done = false; return new Proxy(f2, { get: (o, k) => k !== "prepare" ? (typeof o[k] === "function" ? o[k].bind(o) : o[k]) : (sql) => { if (!done && /^UPDATE blanks SET name=/.test(sql)) { done = true; then(); } return o.prepare(sql); } }); };
  const sizes2 = [{ color: "Black", sizes: [{ size: "M", quantity: 0, baseQuantity: 0 }] }, { color: "Navy", sizes: [{ size: "M", quantity: 0, baseQuantity: 0 }] }];
  const why = await refused(() => lib.updateBlank(during(() => raw(`UPDATE blank_sizes SET quantity = 4 WHERE blankId = ${gOne} AND color = 'Navy'`)), gOne, { name: "General one", productType: "shirt", colors: sizes2.map(c => ({ ...c, sizes: c.sizes.map(z => ({ ...z, quantity: 1 })) })), standInIds: [sOne], pricesFromStandIns: true }, null, {}));
  ok("stock that changed at that moment: refused, with no pair and no box left behind", /changed while this window was open/.test(why) && pairs2() === "" && raw(`SELECT pricesFromStandIns AS p FROM blanks WHERE id = ${gOne}`)[0].p === 0);
  raw(`UPDATE blank_sizes SET quantity = 0 WHERE blankId = ${gOne}`);
  const how2 = {};
  await lib.updateBlank(during(() => raw(`INSERT INTO blank_stand_ins (blankId, generalBlankId) VALUES (${gOne}, ${gThree})`)), gOne, { name: "General one", productType: "shirt", colors: sizes2, standInIds: [sOne], pricesFromStandIns: true }, null, how2);
  ok("a blank paired the other way at that moment: still one level, and the answer says so", pairs2() === `${gOne}>${gThree}` && /not every stand-in was/.test(how2.notPaired));
  raw("DELETE FROM blank_stand_ins");
  await lib.updateBlank(during(() => raw(`INSERT INTO blank_stand_ins (blankId, generalBlankId) VALUES (${sOne}, ${gOne})`)), gOne, { name: "General one", productType: "shirt", colors: sizes2, standInIds: [sOne], pricesFromStandIns: true }, null, how2);
  ok("…and the same pair made from the other side is no matter", pairs2() === `${sOne}>${gOne}` && how2.notPaired === "" && raw(`SELECT vendorPriceCents AS v FROM blank_sizes WHERE blankId = ${gOne} AND color = 'Black'`)[0].v === 2000);

  console.log("\n=== Said and logged, in few queries ===");
  const log = (id) => raw("SELECT detail AS d FROM audit_log WHERE action = 'inventory.vendor_prices_changed'").filter(q => JSON.parse(q.d).fromStandIns && JSON.parse(q.d).blankId === id);
  await call({ action: "setBlankArchived", id: sOne, archived: true }, "admin", f2);
  raw(`UPDATE blank_sizes SET vendorPriceCents = 100 WHERE blankId = ${gOne}`);
  r = await call({ action: "setBlankArchived", id: sOne, archived: false }, "admin", f2);
  ok("a stand-in back in use: the answer, the audit log and the price history name it", r.body.raised.length === 1 && r.body.raised[0].blankId === gOne && !/2000|"20/.test(JSON.stringify(r.body.raised)) && log(gOne).length === 1
    && (await lib.getBlankVendorPriceHistory(f2, gOne)).some(h => /^Raised/.test(h.note) && h.price === 20 && h.actor === "owner@test"));
  const many = [];
  for (let i = 0; i < 30; i++) many.push(await blank("Many " + i, { Black: { M: 1 } }, { pricesFromStandIns: true }, f2));
  const counted = countD1(f2), rise = async (to) => { counted.resetCounts(); const a = await call({ action: "updateBlank", id: sOne, name: "Dear one", productType: "shirt", colors: [{ color: "Black", sizes: [{ size: "M", quantity: 0, vendorPrice: to }] }] }, "admin", counted); return [a.body.raised.length, counted.counts.trips]; };
  const [n1, t1] = await rise(30);
  await lib.updateBlank(f2, sOne, { name: "Dear one", productType: "shirt", standsInForIds: [gOne, ...many] }, null, {});
  const [n31, t31] = await rise(40);
  ok(`a stand-in of 31 general blanks takes as many queries as of one (${t1}, ${t31})`, n1 === 1 && n31 === 31 && t31 === t1 && log(many[29]).length === 1);

  // A general blank with no vendor price is priced at its average cost; products set on that are flagged as on any other.
  const ga = await blank("Priced at cost", { Black: { M: null } }, { pricesFromStandIns: true }, f2);
  await lib.receiveBlanks(f2, { blankId: ga, lines: [{ color: "Black", size: "M", qty: 5, unitCost: 10 }] });
  await lib.createProduct(f2, "club", { productId: "p-cost", type: "shirt", name: "Cost shirt", pricingMode: "sized", sizePricing: { M: 30 }, visible: true, noDesignNeeded: true });
  await lib.setBlankLink(f2, "club", "p-cost", "", "M", ga, "Black", "M");
  r = await call({ action: "updateBlank", id: ga, name: "Priced at cost", productType: "shirt", standInIds: [await blank("Dearer", { Black: { M: 25 } }, {}, f2)] }, "admin", f2);
  ok("raised from its average cost: its product is flagged to price again, and its average cost stays", r.body.repricing.map(q => q.productId).join() === "p-cost" && raw(`SELECT vendorPriceCents AS v, purchasePriceCents AS c FROM blank_sizes WHERE blankId = ${ga}`).every(q => q.v === 2500 && q.c === 1000));
  // …and one with no cost at all: 0 is what its products were priced on.
  const gz = await blank("No cost yet", { Black: { M: null } }, { pricesFromStandIns: true }, f2);
  await lib.createProduct(f2, "club", { productId: "p-zero", type: "shirt", name: "Zero shirt", pricingMode: "sized", sizePricing: { M: 30 }, visible: true, noDesignNeeded: true });
  await lib.setBlankLink(f2, "club", "p-zero", "", "M", gz, "Black", "M");
  r = await call({ action: "updateBlank", id: gz, name: "No cost yet", productType: "shirt", standInIds: [await blank("Dearer too", { Black: { M: 25 } }, {}, f2)] }, "admin", f2);
  ok("raised from no price at all: flagged too", r.body.repricing.map(q => q.productId).join() === "p-zero" && (await lib.getBlankVendorPriceHistory(f2, gz)).map(h => h.price + " " + h.note).join("; ") === "25 Raised to its stand-ins' price; 0 No price until then");

  console.log("\n=== What it reads ===");
  // Matching looks at each stand-in's sizes once, not once for every size of the general blank.
  let looks = 0;
  const wide = (id) => Array.from({ length: 600 }, (_, i) => ({ blankId: id, color: "C" + (i % 60), get size() { looks++; return "Z" + Math.floor(i / 60); } }));
  const wideOf = lib.sizesByBlank_([...wide(1), ...wide(2)]);
  let hits = 0;
  for (let i = 0; i < 600; i++) for (const id of [1, 2]) hits += lib.standInSizes_(wideOf, 1, { id }, "c " + (i % 60), "z" + Math.floor(i / 60)).length;
  ok("a large blank's sizes are gone through once", hits === 1200 && looks === 1200);
  const big = await fresh();
  const bg = await blank("Big general", { Black: { M: 1 } }, { pricesFromStandIns: true }, big), bs = await blank("Its stand-in", { Black: { M: 2 } }, { standsInForIds: [bg] }, big), plain = await blank("Plain", { Black: { M: 2 } }, {}, big);
  const q = countD1(big), cost = async (id) => { q.resetCounts(); await lib.raiseGeneralPrices_(q, [id]); return q.counts.trips; };
  ok("one query for a blank in no pair, two for a pair that needs nothing", await cost(plain) === 1 && await cost(bs) === 2);
  const plans = q.counts.log.map(l => l.replace(/^\d+: /, "")).map(sql => big.q("EXPLAIN QUERY PLAN " + sql.replace(/\?1|\?/g, `'[${bs}]'`)).map(p => p.detail).join("\n")).join("\n");
  ok("…none of them goes through every blank, size or pair", plans.length > 0 && !/SCAN (b|s|z|blanks|blank_sizes|blank_stand_ins)\b/.test(plans));
  const src = read("functions/_lib/db.js").split(/\n(?=(?:export )?(?:async )?function )/);
  const writes = src.filter(fn => /(INTO|UPDATE) blank_sizes\b[^`"]*(vendorPriceCents|purchasePriceCents|mapPriceCents)|(INTO|FROM) blank_stand_ins \(/.test(fn) && !/raise(GeneralPrices|AfterStock)_\(/.test(fn)).map(fn => fn.match(/function (\w+)/)[1]).sort();
  // Each of these is part of one that does it, or sets a first cost equal to the vendor price (a stock count).
  ok("every function that writes a blank's price raises the general ones after: " + writes.join(", "), writes.join() === ["blankSizeFollows_", "ensureBlankColorSizes_", "newBlankStmts_", "recomputeBlankSizeFromHistory_", "setBlankCounts", "setBlankStandIns_", "writeBlankColors_"].join());

  console.log("\n=== Before the migration ===");
  const old = await fresh("0160");
  const og = await blank("Old general", { Black: { M: 1 } }, {}, old), os = await blank("Old stand-in", { Black: { M: 2 } }, { standsInForIds: [og] }, old);
  ok("blanks and pairs save as before", await refused(() => lib.updateBlank(old, os, { name: "Old stand-in", pricesFromStandIns: true, standsInForIds: [og] }, [{ size: "M", vendorPrice: 3, quantity: 0 }])) === "" && old.q("SELECT COUNT(*) AS n FROM blank_stand_ins")[0].n === 1);

  console.log("\n=== The window ===");
  const sent = [];
  class L extends ResourceLoader { fetch(url, o) { if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(read("public/admin.js"))); return super.fetch(url, o); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/#inventory", pretendToBeVisual: true,
    beforeParse(win) { win.fetch = async (url, init) => {
      if (String(url).includes("/api/orders")) { const m = JSON.parse(init.body); sent.push(m); const a2 = await call(m); return { ok: a2.status < 400, status: a2.status, json: async () => a2.body }; }
      return { ok: true, status: 200, json: async () => ({ status: "admin" }) }; }; } });
  const w = dom.window, d = w.document;
  await new Promise(res => setTimeout(res, 150));
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";');
  const until = async (fn) => { for (let i = 0; i < 300 && !fn(); i++) await new Promise(res => setTimeout(res, 10)); return fn(); };
  const open = async (id) => { d.querySelectorAll(".admin-modal").forEach(m => m.remove()); w._blanksCache = await lib.getAllBlanks(d1); w.showBlankModal(id ? w._blanksCache.find(v => v.id === id) : null, () => {}); await until(() => d.getElementById("blkSaveBtn")); };
  const tick = (list, id, on) => { const box = d.querySelector(`#${list} input[value="${id}"]`); box.checked = on; box.dispatchEvent(new w.Event("change", { bubbles: true })); };
  const seen = (id) => { const el = d.getElementById(id); return !!el && el.style.display !== "none"; };
  // One level only: the list that can't be used stays where it is, switched off, so the one being ticked doesn't move.
  const usable = (id) => seen(id + "Box") && [...d.querySelectorAll(`#${id} input`)].every(i => !i.disabled), off = (id) => seen(id + "Box") && [...d.querySelectorAll(`#${id} input`)].every(i => i.disabled);
  const press = async () => { sent.length = 0; d.getElementById("blkSaveBtn").click(); await until(() => !d.getElementById("blkSaveBtn") || d.getElementById("blkErr").textContent); return sent.find(m => /Blank$/.test(m.action)); };
  await open(general);
  ok("a general blank lists its stand-ins, ticked first, and its box", usable("blkStandIns") && off("blkStandsIn") && seen("blkPricesUpBox") && d.getElementById("blkPricesUp").checked && /Maker one, Maker two/.test(d.getElementById("blkStandInsNow").textContent) && d.querySelector("#blkStandIns input[type=checkbox]").checked);
  ok("…and doesn't offer itself or another general blank", !d.querySelector(`#blkStandIns input[value="${general}"], #blkStandIns input[value="${g2}"]`));
  const find = d.querySelector("#blkStandIns [data-pair-find]");
  find.value = "maker t"; find.dispatchEvent(new w.Event("input", { bubbles: true }));
  ok("a long list can be searched, and what is ticked stays ticked", [...d.querySelectorAll("#blkStandIns [data-pair]")].filter(l => l.style.display !== "none").map(l => l.dataset.pair).join() === "Maker two" && d.querySelector(`#blkStandIns input[value="${one}"]`).checked);
  tick("blkStandIns", two, false); tick("blkStandIns", y, true);
  let m = await press();
  ok("saved with what it showed", m.standInIds.includes(y) && !m.standInIds.includes(two) && m.shownStandInIds.includes(two) && !("pricesFromStandIns" in m) && ins(general).split(",").includes(String(y)) && !ins(general).split(",").includes(String(two)));
  await open(general);
  d1.q(`UPDATE blanks SET pricesFromStandIns = 0 WHERE id = ${general}`);   // (unticked in another window, and here left as it was)
  m = await press();
  ok("the box is sent only when it was changed here", !("pricesFromStandIns" in m) && d1.q(`SELECT pricesFromStandIns AS p FROM blanks WHERE id = ${general}`)[0].p === 0);
  await open(general);
  d.getElementById("blkPricesUp").checked = true;
  m = await press();
  ok("…and then it is", m.pricesFromStandIns === true && d1.q(`SELECT pricesFromStandIns AS p FROM blanks WHERE id = ${general}`)[0].p === 1);
  // Unticked and its last stand-in taken off in one save: a dearer one added later from its own window raises nothing.
  const solo = await blank("Solo general", { Black: { M: 10 } }), soloLow = await blank("Solo cheap", { Black: { M: 5 } }), soloHigh = await blank("Solo dear", { Black: { M: 90 } });
  await save(solo, { standInIds: [soloLow], pricesFromStandIns: true });
  await open(solo);
  d.getElementById("blkPricesUp").checked = false; tick("blkStandIns", soloLow, false);
  m = await press();
  ok("the box unticked along with the last stand-in is saved as unticked", m.pricesFromStandIns === false && m.standInIds.length === 0 && d1.q(`SELECT pricesFromStandIns AS p FROM blanks WHERE id = ${solo}`)[0].p === 0);
  await open(soloHigh); tick("blkStandsIn", solo, true); await press();
  ok("…so one added later from its own window leaves the price", ins(solo) === String(soloHigh) && price(solo, "M") === 1000);
  await open(solo); tick("blkStandIns", soloHigh, false); m = await press();
  ok("…and a box not touched is still not sent", !("pricesFromStandIns" in m));
  await open(y);
  ok("the garment's own window shows the same pair, and no stand-ins of its own", usable("blkStandsIn") && off("blkStandIns") && !seen("blkPricesUpBox") && d.querySelector(`#blkStandsIn input[value="${general}"]`).checked);
  const input = [...d.querySelectorAll('[data-sf="vendorPrice"]')][0]; input.value = "77";
  m = await press();
  ok("a price raised there is said", await until(() => /Raised to match stand-ins: .*Black dress shirt \(2 prices\)/.test(d.body.textContent)) && price(general, "M") === 7700);
  await open(plain2_());
  function plain2_() { return two; }
  ok("a blank in no pair offers both, and no box", usable("blkStandsIn") && usable("blkStandIns") && !seen("blkPricesUpBox"));
  tick("blkStandIns", multi === two ? one : resting, true);
  ok("…one ticked: the box appears, the other list is switched off", off("blkStandsIn") && seen("blkPricesUpBox") && !d.getElementById("blkPricesUp").checked);
  tick("blkStandIns", resting, false);
  ok("…and on again when it isn't", usable("blkStandsIn") && !seen("blkPricesUpBox"));
  m = await press();
  ok("…nothing about the box is sent then", !("pricesFromStandIns" in m) && m.standInIds.length === 0);

  console.log("\n=== The colors and sizes its stand-ins share ===");
  // Two polos from two makers, and a general one with nothing on it yet.
  const polo = (v, oz, map) => ({ vendorPrice: v, weightOz: oz, ...(map ? { mapPrice: map } : {}) });
  const p1 = await blank("Polo one", { Black: { XL: polo(8, 6), S: polo(8, 7), "2XL": polo(9, 8) }, "True Navy": { S: polo(8, 7) }, White: { S: polo(8, 7), XL: polo(8, 6.5) } });
  const p2 = await blank("Polo two", { white: { xl: polo(7, 7, 20), S: polo(7.5, 6) }, BLACK: { S: polo(8.5, 6), XL: polo(7, 7), "6XL": polo(13, 11) }, "Light Blue": { S: polo(7, 6) } });
  const p3 = await blank("One color polo", { Any: { S: polo(50, 50) } }), asked = async (ids, role) => (await call({ action: "getCommonStandInSizes", standInIds: ids }, role));
  const sums = (b) => b.sizes.map(q => [q.color, q.size, q.vendorPrice, q.mapPrice, q.weightOz].join(" ")).join("; ");
  r = await asked([p1, p2]);
  ok("those in both, by name, at the highest price and MAP and the heaviest weight: " + sums(r.body), sums(r.body) === "Black XL 8  7; Black S 8.5  7; White S 8  7; White XL 8 20 7" && r.body.others.join() === "True Navy,Light Blue");
  ok("one in a single color isn't every color here", (await asked([p1, p2, p3])).body.sizes.length === 0);
  ok("of one stand-in, all it has; of none, nothing", (await asked([p1])).body.sizes.length === 6 && (await asked([])).body.sizes.length === 0);
  await lib.setBlankArchived(d1, p3, true);
  ok("an archived one doesn't count", (await asked([p1, p2, p3])).body.sizes.length === 4);
  ok("not for a role that can only look at blanks", (await asked([p1, p2], "viewer")).status === 403);
  // Similar names (two makers' names for a color).
  const pairs = (ours, theirs) => [...lib.colorPairs_(ours, theirs)].map(([a, l]) => a + "=" + l.join("+")).join(" ");
  for (const [ours, theirs, want] of [
    [["Navy"], ["True Navy"], "navy=truenavy"], [["Jet Black"], ["Black"], "jetblack=black"], [["True Red"], ["Sport Red"], "truered=sportred"], [["Navy"], ["Sport Dark Navy"], "navy=sportdarknavy"],
    [["Forest Green"], ["Sport Forest"], "forestgreen=sportforest"], [["Navy Blue"], ["navy"], "navyblue=navy"], [["Navy Blue"], ["Team Dark Navy"], "navyblue=teamdarknavy"], [["Dark Gray"], ["Dark-Grey"], "darkgray=dark-grey"], [["True"], ["Sport"], ""],
    [["Dark Navy"], ["Navy Blue"], "darknavy=navyblue"], [["Navy-Blue", "Heather-Grey"], ["Navy", "Heather Grey"], "navy-blue=navy heather-grey=heathergrey"], [["White/Navy"], ["White/Navy Blue"], "white/navy=white/navyblue"], [["Kelly"], ["Kelly Green"], "kelly=kellygreen"], [["Heather Navy"], ["Navy Heather"], "heathernavy=navyheather"], [["Lt Blue"], ["Light Blue"], "ltblue=lightblue"],
    [["True Navy/White"], ["Navy/White"], "truenavy/white=navy/white"], [["Dark Heather"], ["Dark Heather Gray"], "darkheather=darkheathergray"],
    // The other side has the plain name: that one, and the longer name stays its own color.
    [["Navy"], ["True Navy", "Navy"], "navy=navy"], [["Navy", "True Navy"], ["Navy"], "navy=navy"], [["Navy"], ["Dark Navy", "True Navy"], "navy=darknavy+truenavy"],
    // Another color: a shade, a pattern or finish, two tones, a number, a word not known.
    [["Blue"], ["Light Blue", "Navy Blue", "Royal Blue", "Powder Blue", "Steel Blue"], ""], [["Green"], ["Forest Green", "Kelly Green"], ""], [["Grey"], ["Steel Grey", "Sport Grey", "Dark Grey", "Grey Concrete"], ""],
    [["Black"], ["Black/White", "Black White", "Black Camo", "Vintage Black", "Black Marble", "Black Heather"], ""], [["Navy"], ["Navy Heather", "Navy/Blue", "Navy-Gold", "Navy, Gold", "Navy Gold", "Navy w/ Gold", "Navy Plaid"], ""],
    [["Black/White"], ["White/Black"], ""], [["Heather"], ["Heather Red", "Heather Blue"], ""], [["Royal"], ["Royal Purple", "Royal/Blue"], ""], [["Pink"], ["Hot Pink"], ""], [["White"], ["Off White"], ""], [["Gold"], ["Old Gold"], ""], [["Navy-Heather Gray"], ["Navy Heather", "Navy/Heather Grey"], "navy-heathergray=navy/heathergrey"], [["Black-Gray"], ["Black/Grey"], "black-gray=black/grey"], [["Grey"], ["Jet Grey"], ""],
    [["Color"], ["Color 1"], ""], [["Color 1"], ["Color 2"], ""], [["Azul"], ["Azul Marino"], ""], [["Red"], ["Orange Red"], ""], [["Dark Green"], ["Forest Green"], ""], [["Kelly Green"], ["Forest Green"], ""],
    [["/"], ["-"], ""], [[""], ["Black"], ""], [[""], [""], "="],
  ]) ok(`${ours.join(", ") || "(no name)"} beside ${theirs.join(", ") || "(no name)"}: ${pairs(ours, theirs) || "none"}`, pairs(ours, theirs) === want);
  const twoSizes = (v, oz) => ({ S: polo(v, oz), M: polo(v, oz) });
  const m1 = await blank("Maker one polo", { Black: twoSizes(8, 5), Cardinal: twoSizes(8, 5), "Forest Green": twoSizes(8, 5), "Kelly Green": twoSizes(8, 5), "True Navy": twoSizes(8.5, 5), "True Red": twoSizes(8, 5), White: twoSizes(8, 5) });
  const m2 = await blank("Maker two polo", { Black: twoSizes(7, 6), "Team Dark Navy": twoSizes(7, 6), "Team Forest": twoSizes(7, 6), "Team Light Blue": twoSizes(7, 6), "Team Red": twoSizes(9, 6), White: twoSizes(7, 6) });
  r = await asked([m1, m2]);
  ok("two makers' polos: " + r.body.colors.map(c => `${c.color} (${c.from.join(", ")})`).join("; "), r.body.colors.map(c => c.color).join() === "Black,Forest,Navy,Red,White" && r.body.sizes.length === 10 && r.body.others.join() === "Cardinal,Kelly Green,Team Light Blue"
    && r.body.sizes.filter(q => q.size === "S").map(q => q.vendorPrice + "/" + q.weightOz).join() === "8/6,8/6,8.5/6,9/6,8/6" && r.body.colors[2].from.join() === "True Navy,Team Dark Navy");
  ok("the same, whichever is ticked first", (await asked([m2, m1])).body.colors.map(c => c.color).sort().join() === "Black,Forest,Navy,Red,White");
  r = (await call({ action: "getCommonStandInSizes", standInIds: [m1, m2], colors: ["navy blue", "Gold"] })).body;
  ok("one the form has already keeps its name there", r.colors.map(c => c.color).join() === "Black,Forest,navy blue,Red,White");
  // Kept up under those names, and offered on the order pages.
  const gm = await blank("Maker general", { Navy: { S: 1 }, Red: { S: 1 }, Blue: { S: 1 } }, { standInIds: [m1, m2], pricesFromStandIns: true });
  const at = (c) => d1.q(`SELECT vendorPriceCents AS p FROM blank_sizes WHERE blankId = ${gm} AND color = '${c}'`)[0].p;
  ok("a general Navy is kept at True Navy's price, Red at Team Red's, and Blue isn't Light Blue", at("Navy") === 850 && at("Red") === 900 && at("Blue") === 100);
  await save(m2, { colors: [{ color: "Team Dark Navy", sizes: [{ size: "S", quantity: 0, baseQuantity: 0, vendorPrice: 11 }] }] });
  ok("…and goes up with Team Dark Navy", at("Navy") === 1100);
  // On the order pages: the line's color under the maker's name, and one color where two would do.
  const navyGen = await blank("Order general", { Navy: { S: 5, M: 5 } });
  await blank("Order maker", { Black: { M: 5 }, "Dark Navy": { S: 5, L: 5, XL: 5 }, "True Navy": { S: 5, M: 5 } }, { standsInForIds: [navyGen] });
  await lib.createProduct(d1, "club", { productId: "p-navy", type: "shirt", name: "Navy polo", pricingMode: "sized", sizePricing: { S: 30, M: 30 }, visible: true, noDesignNeeded: true });
  for (const z of ["S", "M"]) await lib.setBlankLink(d1, "club", "p-navy", "", z, navyGen, "Navy", z);
  await lib.insertOrder(d1, { orderId: "N-1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-12-01T12:00:00.000Z", paid: true }, ["S", "M"].map(size => ({ productId: "p-navy", name: "Navy polo", type: "shirt", size, qty: 1, unitPrice: 30, lineTotal: 30 })));
  d1._raw.exec("UPDATE orders SET paid = 1 WHERE orderId = 'N-1'");
  const lineM = (await lib.getOrderById(d1, "N-1")).items.find(i => i.size === "M");
  const choice = (await call({ action: "getLineBlankChoices", org: "club", orderId: "N-1", itemId: lineM.id })).body.choices.find(c => c.name === "Order maker");
  ok("Choose garment: Navy M is its True Navy M, not the first M", choice.standIn && [choice.sizes[choice.match].color, choice.sizes[choice.match].size].join() === "True Navy,M");
  const offered = (await call({ action: "getBlanksToOrder", includeUnpaid: true })).body.standInChoices.lines.filter(l => l.general.startsWith(navyGen + "\u0001")).map(l => l.fills[1].key.split("\u0001").slice(1).join(" ")).sort().join(", ");
  ok("the order optimizer takes one of its two navies for all sizes: " + offered, offered === "True Navy M, True Navy S");
  // Two orders whose sizes overlap: each keeps to one navy, whatever the other waits for.
  const overGen = await blank("Overlap general", { Navy: { S: 5, M: 5, L: 5 } }), overMaker = (await lib.createBlank(d1, { name: "Overlap maker", vendor: "Example Supply", productType: "shirt", standsInForIds: [overGen], colors: [
    { color: "True Navy", sizes: [["S", 1], ["M", 1]].map(([size, quantity]) => ({ size, quantity, vendorPrice: 5 })) }, { color: "Dark Navy", sizes: [["M", 50], ["L", 50]].map(([size, quantity]) => ({ size, quantity, vendorPrice: 5 })) }] })).id;
  await lib.createProduct(d1, "club", { productId: "p-over", type: "shirt", name: "Overlap polo", pricingMode: "sized", sizePricing: { S: 30, M: 30, L: 30 }, visible: true, noDesignNeeded: true });
  for (const z of ["S", "M", "L"]) await lib.setBlankLink(d1, "club", "p-over", "", z, overGen, "Navy", z);
  const placed = async (orderId, sizes, qty = 1) => { await lib.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-12-02T12:00:00.000Z", paid: true }, sizes.map(size => ({ productId: "p-over", name: "Overlap polo", type: "shirt", size, qty, unitPrice: 30, lineTotal: 30 * qty }))); d1._raw.exec(`UPDATE orders SET paid = 1 WHERE orderId = '${orderId}'`); };
  const navies = async () => (await call({ action: "getBlanksToOrder", includeUnpaid: true })).body.standInChoices.lines.filter(l => l.general.startsWith(overGen + "\u0001")).flatMap(l => l.orders.map(o => o + " " + l.fills.find(x => x.blankId === overMaker).key.split("\u0001").slice(1).reverse().join(" ") + (l.orders.length > 1 ? " x" + l.qty : ""))).sort().join("; ");
  await placed("V-A", ["S", "M"]);
  ok("one order for S and M: True Navy for both", await navies() === "V-A M True Navy; V-A S True Navy");
  await placed("V-B", ["L"], 5);
  ok("…still, with another order for L waiting", await navies() === "V-A M True Navy; V-A S True Navy; V-B L Dark Navy");
  await placed("V-C", ["M", "L"]);
  ok("one that overlaps gets its own navy, for both its sizes", await navies() === "V-A M True Navy; V-A S True Navy; V-B L Dark Navy x6; V-C L Dark Navy x6; V-C M Dark Navy");
  // Choose garment goes by the same rule as the optimizer: V-A's M is True Navy though far more Dark Navy is free, V-C's is Dark Navy.
  const matchOf = async (orderId, size) => { const item = (await lib.getOrderById(d1, orderId)).items.find(i => i.size === size), c = (await call({ action: "getLineBlankChoices", org: "club", orderId, itemId: item.id })).body.choices.find(x => x.blankId === overMaker); return c.sizes[c.match].color; };
  ok("Choose garment picks as the optimizer does", await matchOf("V-A", "M") === "True Navy" && await matchOf("V-A", "S") === "True Navy" && await matchOf("V-C", "M") === "Dark Navy" && await matchOf("V-B", "L") === "Dark Navy");
  // Colors that score the same: one of them, whatever order the rows are in. The optimizer and Choose garment read them in different orders.
  let tieN = 0;
  const tied = async (label, colors, lines = [{ size: "M" }]) => {
    const n = ++tieN, gen = await blank("Tie general " + n, { Navy: { S: 5, M: 5 } }), by = (await lib.createBlank(d1, { name: "Tie maker " + n, productType: "shirt", standsInForIds: [gen], colors: colors.map(([color, sizes]) => ({ color, sizes: Object.entries(sizes).map(([size, quantity]) => ({ size, quantity, vendorPrice: 5 })) })) })).id, id = "p-tie" + n, orderId = "T-" + n;
    await lib.createProduct(d1, "club", { productId: id, type: "shirt", name: "Tie polo", pricingMode: "sized", sizePricing: { S: 30, M: 30 }, visible: true, noDesignNeeded: true });
    for (const z of ["S", "M"]) await lib.setBlankLink(d1, "club", id, "", z, gen, "Navy", z);
    await lib.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-12-03T12:00:00.000Z", paid: true }, lines.map(l => ({ productId: id, name: "Tie polo", type: "shirt", size: l.size, qty: 1, unitPrice: 30, lineTotal: 30 })));
    const items = (await lib.getOrderById(d1, orderId)).items;
    for (const [i, l] of lines.entries()) if (l.sql) d1._raw.exec(`UPDATE order_items SET ${l.sql} WHERE id = ${items[i].id}`);
    const m = items.find(i => i.size === "M"), c = (await call({ action: "getLineBlankChoices", org: "club", orderId, itemId: m.id })).body.choices.find(x => x.blankId === by);
    const line = (await call({ action: "getBlanksToOrder", includeUnpaid: true })).body.standInChoices.lines.find(l => l.general === [gen, "Navy", "M"].join("\u0001"));
    return c.sizes[c.match].color + " / " + line.fills.find(f => f.blankId === by).key.split("\u0001")[1];
  };
  for (const [label, qty] of [["four of each", 4], ["none of either", 0]]) {
    const one = await tied("", [["True Navy", { M: qty }], ["Dark Navy", { M: qty }]]), two = await tied("", [["Dark Navy", { M: qty }], ["True Navy", { M: qty }]]);
    ok(`${label}: both screens take the same navy, whichever was entered first: ${one}; ${two}`, one === "Dark Navy / Dark Navy" && two === one);
  }
  for (const col of ["fromStock", "customerOwned"]) {
    const got = await tied("", [["True Navy", { M: 9 }], ["Dark Navy", { S: 0, M: 0 }]], [{ size: "M" }, { size: "S", sql: col + " = 1" }]);
    ok(`a line that takes no blank (${col}) counts on neither screen: ${got}`, got === "True Navy / True Navy");
  }
  // More than 200 stand-ins: every one counts, as in the save.
  const lots = Array.from({ length: 201 }, (_, i) => i + 100001);
  d1._raw.exec(`INSERT INTO blanks (id, name, createdAt, updatedAt) VALUES ${lots.map(n => `(${n}, 'Many ${n}', 't', 't')`).join(",")}`);
  d1._raw.exec(`INSERT INTO blank_sizes (blankId, color, size, quantity, purchasePriceCents) VALUES ${lots.map(n => `(${n}, '${n === lots[200] ? "White" : "Black"}', 'M', 0, 500)`).join(",")}`);
  ok("the 201st stand-in counts too: a color it lacks isn't shared", (await asked(lots.slice(0, 200))).body.sizes.length === 1 && (await asked(lots)).body.sizes.length === 0);
  d1._raw.exec(`DELETE FROM blank_sizes WHERE blankId > 100000`); d1._raw.exec(`DELETE FROM blanks WHERE id > 100000`);
  // The form.
  const shown = () => [...d.querySelectorAll("[data-color-card]")].map(c => c.querySelector('[data-cfield="color"]').value + ": " + [...c.querySelectorAll('[data-sf="size"]')].map(i => i.value).join(" ")).join("; ");
  const says = () => d.getElementById("blkCommonSays").textContent, settled = async (re) => until(() => re.test(says())), box = (on) => { const b = d.getElementById("blkPricesUp"); b.checked = on; b.dispatchEvent(new w.Event("change", { bubbles: true })); };
  await open(null);
  d.getElementById("blkName").value = "General polo";
  tick("blkStandIns", p1, true);
  ok("nothing is put in before the box is ticked", shown() === ": ");
  box(true); await settled(/Put in below: 6 sizes in 3 colors/);
  ok("a new blank, one stand-in and the box ticked: all it comes in", shown() === "Black: S XL 2XL; True Navy: S; White: S XL");
  tick("blkStandIns", p2, true); await settled(/4 sizes in 2 colors.*Not in all of them: True Navy, Light Blue\.$/);
  ok("a second one ticked: what both come in, in size order", shown() === "Black: S XL; White: S XL");
  d.querySelector('[data-color-rm="1"]').click();
  ok("one taken out", shown() === "Black: S XL");
  tick("blkStandIns", p2, false); await settled(/2XL|4 sizes in 2 colors/); tick("blkStandIns", p2, true); await settled(/2 sizes in 1 color/);
  ok("…stays out when the stand-ins change", shown() === "Black: S XL");
  d.getElementById("blkCommonAgain").click(); await settled(/Put in below: 4 sizes/);
  ok("…until asked for again", shown() === "Black: S XL; White: S XL");
  d.querySelector('[data-sf="vendorPrice"]').value = "9.25";
  box(false); await until(() => shown() === "Black: S");
  ok("the box unticked: they go, but for the one changed by hand", shown() === "Black: S" && !seen("blkCommon"));
  box(true); await settled(/3 sizes in 2 colors/);
  m = await press();
  const made = d1.q("SELECT id FROM blanks WHERE name = 'General polo'")[0].id, on = (id) => d1.q(`SELECT color || ' ' || size || ' ' || vendorPriceCents || ' ' || COALESCE(mapPriceCents, '-') || ' ' || CAST(weightOz AS INTEGER) || ' ' || quantity AS q FROM blank_sizes WHERE blankId = ${id} ORDER BY id`).map(q => q.q).join("; ");
  ok("saved as shown: " + on(made), on(made) === "Black S 925 - 7 0; Black XL 800 - 7 0; White S 800 - 7 0; White XL 800 2000 7 0" && below().length === 0);
  const m3 = await blank("Maker two, all colors", { Black: twoSizes(7, 6), "Team Dark Navy": twoSizes(7, 6), "Team Forest": twoSizes(7, 6), "Team Light Blue": twoSizes(7, 6), "Team Red": twoSizes(9, 6), White: twoSizes(7, 6) });
  await open(null);
  tick("blkStandIns", m1, true); box(true); await settled(/Put in below: 14 sizes/);
  [...d.querySelectorAll("[data-color-card]")].find(c => c.querySelector('[data-cfield="color"]').value === "True Navy").querySelector("[data-color-rm]").click();
  tick("blkStandIns", m3, true); await settled(/8 sizes in 4 colors.*Taken as one color: Forest \(Forest Green, Team Forest\); Red \(True Red, Team Red\)\.$/);
  ok("similar colors come in under one name, said which, and one taken out under its other name stays out: " + shown(), shown() === "Black: S M; Forest: S M; Red: S M; White: S M");
  // Ticked after it was taken out: the same color under a maker's name stays out too.
  await open(null); d.getElementById("blkAddColor").click(); d.querySelector('[data-cfield="color"]').value = "Navy"; d.querySelector("[data-size-std]").click(); d.querySelector("[data-color-rm]").click();
  tick("blkStandIns", m1, true); box(true); await settled(/12 sizes in 6 colors/);
  ok("one taken out before the box was ticked stays out, under a maker's name too", !/Navy/.test(shown()));
  // What is typed stays, and so does the place.
  const field = () => [...d.querySelectorAll('[data-sf="vendorPrice"]')][1];
  field().focus(); field().value = "12.5"; tick("blkStandIns", m3, true); await settled(/8 sizes|7 sizes/);
  ok("typing goes on where it was", d.activeElement === field() && field().value === "12.5");
  // A photo on its way keeps to its color, whatever its card's place.
  const upload = w.uploadImage; let arrived; w.uploadImage = () => new Promise(res => { arrived = res; });
  const red = [...d.querySelectorAll("[data-color-card]")].findIndex(c => c.querySelector('[data-cfield="color"]').value === "Red"), pick = d.querySelector(`[data-img-add="${red}"]`);
  Object.defineProperty(pick, "files", { value: [{}] }); pick.dispatchEvent(new w.Event("change", { bubbles: true })); await until(() => arrived);
  box(false); await until(() => !/White/.test(shown())); arrived("/img/red.png"); await until(() => d.querySelector("[data-img-rm]")); w.uploadImage = upload;
  ok("a photo being uploaded stays with its color", d.querySelector("[data-img-rm]").closest("[data-color-card]").querySelector('[data-cfield="color"]').value === "Red");
  // One that fails, for a color that went meanwhile: its empty card goes too.
  await open(null); tick("blkStandIns", m1, true); box(true); await settled(/14 sizes/);
  let failed; w.uploadImage = () => new Promise((_, rej) => { failed = rej; });
  const pick2 = d.querySelector('[data-img-add="1"]'); Object.defineProperty(pick2, "files", { value: [{}] }); pick2.dispatchEvent(new w.Event("change", { bubbles: true })); await until(() => failed);
  tick("blkStandIns", m3, true); await settled(/10 sizes in 5 colors/); const kept = /Cardinal: (;|$)/.test(shown()); failed(new Error("no connection")); await until(() => !/Cardinal/.test(shown())); w.uploadImage = upload;
  ok("a photo that fails, for a color that went meanwhile: no empty color is left", kept && !/Cardinal/.test(shown()));
  // A color taken out in one size stays out in all.
  await open(null); d.getElementById("blkAddColor").click(); d.querySelector('[data-cfield="color"]').value = "Navy"; d.querySelector("[data-size-add]").click(); d.querySelector('[data-sf="size"]').value = "S"; d.querySelector("[data-color-rm]").click();
  tick("blkStandIns", m1, true); box(true); await settled(/12 sizes in 6 colors/);
  ok("a color taken out in one size stays out in all", !/Navy/.test(shown()));
  // The optimizer's own sums with a size in two lines (an order in each navy): every piece is counted once.
  const over = (await call({ action: "getBlanksToOrder", includeUnpaid: true })).body; over.standInChoices.lines = over.standInChoices.lines.filter(l => l.general.startsWith(overGen + "\u0001"));
  over.suppliers = []; const sum = w.optimizeStandIns_(over, { useStock: false, includeRestock: false, edits: {}, bySize: false, repick: false, shipping: {} }), unit = sum.units[0];
  ok("the optimizer counts each waiting piece once", over.standInChoices.lines.length === 4 && sum.units.length === 1 && unit.qty === 9 && unit.orders.sort().join() === "V-A,V-B,V-C" && unit.options.some(x => x.blankId === overMaker && x.keys.length === 4) && Object.values(Object.fromEntries(sum.buyOf(sum.combos[0]))).flat().filter(l => l.blank === "Overlap maker").map(l => `${l.qty} ${l.color} ${l.size}`).sort().join() === "1 Dark Navy M,1 True Navy M,1 True Navy S,6 Dark Navy L");
  // Typing goes on in its own row, also beside one with the same name so far, and an answer's new price isn't typed over.
  await open(null); d.getElementById("blkAddColor").click();
  for (const i of [0, 1]) { d.querySelectorAll('[data-cfield="color"]')[0].value = "Mine"; d.querySelector("[data-size-add]").click(); }
  const prices = () => [...d.querySelector("[data-color-card]").querySelectorAll('[data-sf="vendorPrice"]')];
  prices()[0].value = "3"; prices()[1].focus(); prices()[1].value = "5"; tick("blkStandIns", m1, true); box(true); await settled(/14 sizes/);
  ok("two rows with no size yet: each keeps its own price", d.activeElement === prices()[1] && prices().map(x => Number(x.value)).join() === "3,5");
  const redPrice = () => [...d.querySelectorAll("[data-color-card]")].find(c => /Red$/.test(c.querySelector('[data-cfield="color"]').value)).querySelector('[data-sf="vendorPrice"]');
  redPrice().focus(); const wasRed = Number(redPrice().value); tick("blkStandIns", m3, true); await settled(/8 sizes|10 sizes/);
  ok("a price only looked at takes the answer's: " + wasRed + " to " + redPrice().value, wasRed === 8 && Number(redPrice().value) === 9);
  // Two navies of which one is taken out: the other stays when only that one is shared.
  const navyPair = { Navy: { S: 5 }, "True Navy": { S: 5 } }, navyOne = await blank("Two navies one", navyPair), navyTwo = await blank("Two navies two", navyPair), navyOnly = await blank("Plain navy only", { Navy: { S: 6 }, Gold: { S: 6 } });
  await open(null); tick("blkStandIns", navyOne, true); tick("blkStandIns", navyTwo, true); box(true); await settled(/2 sizes in 2 colors/);
  [...d.querySelectorAll("[data-color-card]")].find(c => c.querySelector('[data-cfield="color"]').value === "True Navy").querySelector("[data-color-rm]").click();
  tick("blkStandIns", navyOnly, true); await settled(/1 size in 1 color/);
  ok("True Navy taken out doesn't take Navy with it", shown() === "Navy: S");
  // The empty card a new blank starts with, taken out: garments with no color name still come in.
  const plainCap = await blank("No color name", { "": { S: 4 } });
  await open(null); d.querySelector("[data-size-std]").click(); d.querySelector("[data-color-rm]").click(); tick("blkStandIns", plainCap, true); box(true); await settled(/1 size in 1 color/);
  ok("the starter card taken out blocks nothing", shown() === ": S");
  // The optimizer's window says which color on which order.
  over.standInChoices.shipping = {}; w.showOrderOptimizer_(over, { useStock: false, includeRestock: false, edits: {}, restockEdits: {}, includeUnpaid: true }); await until(() => d.querySelector("#ooBody details"));
  const toPick = d.getElementById("ooBody").textContent.replace(/\s+/g, " ");
  ok("Garments to pick names the color for each order", /Overlap maker for Overlap general · Navy: True Navy S, M on V-A; Dark Navy [LM, ]+ on V-[BC], V-[BC]/.test(toPick));
  // A lookup that fails after one that worked, for other stand-ins: what came from the earlier ones goes, what was typed stays.
  const named_ = (n) => d1.q(`SELECT COUNT(*) AS n FROM blanks WHERE name = '${n}'`)[0].n, real = w.hoopApi_, failing = (b) => b.action === "getCommonStandInSizes" ? Promise.reject(new Error("no connection")) : real(b);
  await open(null); d.getElementById("blkName").value = "Stale one"; tick("blkStandIns", m1, true); box(true); await settled(/14 sizes/);
  const typed = [...d.querySelectorAll("[data-color-card]")].find(c => c.querySelector('[data-cfield="color"]').value === "White").querySelector('[data-sf="vendorPrice"]'); typed.value = "21";
  [...d.querySelectorAll("[data-color-card]")].find(c => c.querySelector('[data-cfield="color"]').value === "Cardinal").querySelector('[data-cfield="color"]').focus();
  w.hoopApi_ = failing; d.getElementById("blkCommonAgain").click(); await settled(/Couldn't read/);
  ok("…and says it is from before", /from before/.test(says()));
  ok("asked again for the same stand-ins and it fails: what is there stays", /Black: S M; Cardinal: S M/.test(shown()));
  tick("blkStandIns", m3, true); await until(() => !/Black/.test(shown()));
  ok("…for other ones: only what was typed stays, and no empty color: " + shown(), shown() === "White: S" && /Couldn't read/.test(says()));
  d.getElementById("blkSaveBtn").click(); await until(() => d.getElementById("blkErr").textContent);
  ok("…the first Save says so", named_("Stale one") === 0);
  d.getElementById("blkSaveBtn").click(); await until(() => !d.getElementById("blkSaveBtn")); w.hoopApi_ = real;
  ok("…and the second saves that, nothing from before", on(d1.q("SELECT id FROM blanks WHERE name = 'Stale one'")[0].id).split("; ").length === 1);
  // Save and the answer still on its way.
  const ask = w.hoopApi_; let answer, asks = 0; const held = (b) => b.action !== "getCommonStandInSizes" ? ask(b) : new Promise((res, rej) => { asks++; answer = (fail) => fail ? rej(new Error("no connection")) : ask(b).then(res, rej); });
  const named = (n) => d1.q(`SELECT COUNT(*) AS n FROM blanks WHERE name = '${n}'`)[0].n, slow = async (n) => { await open(null); d.getElementById("blkName").value = n; w.hoopApi_ = held; asks = 0; tick("blkStandIns", m1, true); box(true); await until(() => asks === 1); sent.length = 0; d.getElementById("blkSaveBtn").click(); };
  await slow("Closed meanwhile"); d.getElementById("blkCancel").click(); answer(); await new Promise(res => setTimeout(res, 80));
  ok("Save, then Cancel while it waits: nothing is saved", named("Closed meanwhile") === 0);
  await slow("Another ticked"); d.getElementById("blkSaveBtn").onclick(); const firstAnswer = answer; tick("blkStandIns", m3, true); await until(() => asks === 2); firstAnswer(); answer(); await until(() => !d.getElementById("blkSaveBtn"));
  ok("another ticked after Save: that one's are waited for, and it is saved once", sent.filter(m => m.action === "createBlank").length === 1 && d1.q("SELECT COUNT(DISTINCT color) AS n FROM blank_sizes WHERE blankId = (SELECT id FROM blanks WHERE name = 'Another ticked')")[0].n === 5);
  await slow("Couldn't read".replace("'", "")); answer(true); await until(() => d.getElementById("blkErr").textContent);
  ok("they can't be read: Save says so and saves nothing", /couldn't be read/.test(d.getElementById("blkErr").textContent) && named("Couldnt read") === 0 && !d.getElementById("blkSaveBtn").disabled);
  d.getElementById("blkSaveBtn").click(); await until(() => !d.getElementById("blkSaveBtn"));
  ok("…and a second Save goes on without them", named("Couldnt read") === 1); w.hoopApi_ = ask;
  // Saved with the box and no sizes (as it could be before): they are there when it is opened.
  const empty = await blank("Empty general", {}, { standInIds: [p1, p2], pricesFromStandIns: true });
  await open(empty); await settled(/Put in below: 4 sizes/);
  d.getElementById("blkSaveBtn").click(); await until(() => !d.getElementById("blkSaveBtn"));
  ok("a general blank with none yet: put in on opening it", on(empty).split("; ").length === 4);
  await save(empty, { colors: [{ color: "Black", sizes: [{ size: "S", quantity: 0, baseQuantity: 0 }] }] });
  await open(empty); await new Promise(res => setTimeout(res, 60));
  ok("…one that has some is left as it is, with the button there", shown() === "Black: S" && seen("blkCommon") && says() === "");
  // Save pressed before the answer is back waits for it.
  const late = await blank("Late general", { Black: { S: 1 } });
  await open(late); tick("blkStandIns", p1, true); box(true);
  m = await press(); await until(() => !d.getElementById("blkSaveBtn"));
  ok("Save waits for them", on(late).split("; ").length === 6 && price(late, "S") === 800);
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); console.log("test803 crashed: false"); process.exit(1); });
