// Stand-in blanks (migrations/0134) — a real garment that fills a general blank, picked for one order line:
//   * a blank's "stands in for", one level only;
//   * a pick wins over the product's link: making takes the picked garment's stock and cost, and Blanks to order, the
//     set-aside stock, Blanks from stock, Run order and the order's line follow it;
//   * a line with no linked blank can have one picked;
//   * refused once a piece is made, on a color or size the blank doesn't have, and without the role;
//   * delete and merge clean up; a database from before 0134 still works.
// Real SQL (sql.js) under the real db.js and orders.js; the sign-in stood in for with the real role tables.
// Invented shops, garments and people only.
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const roles = require("./testlib/roles");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");

const dbSrc = strip(read("functions/_lib/db.js"));
const load = () => new Function(dbSrc + `\nreturn { insertOrder, getOrderById, createProduct, createBlank, updateBlank, deleteBlank, mergeBlanks, getAllBlanks, setBlankLink, receiveBlanks,
  getBlanksToOrder, getBlankReservations, getBlankStockCoverage, useBlanksFromStock, markItemPieceManufactured, getRunQueue, getProductionQueue,
  getLineBlankChoices, setLineBlank, writeOffBlanks };`)();
const lib = load();

const LEVELS = {};
for (const k of Object.keys(roles.DEFAULT_ROLES)) LEVELS[k] = roles.effectivePermissions(roles.DEFAULT_ROLES[k]);
const authSrc = `
const __LV = ${JSON.stringify(LEVELS)};
const __rank = (l) => l === "full" ? 3 : l === "edit" ? 2 : l === "read" ? 1 : 0;
const adminUser = () => { const k = globalThis.__who530; return k && __LV[k] ? { id: 1, email: k + "@example.test", name: k, role: k, roleInfo: { key: k }, pending: null, bootstrap: false } : null; };
const adminLevel = (request, fn) => { const u = adminUser(); return u ? (__LV[u.role][fn] || "none") : "none"; };
const adminCan = (request, fn, level) => __rank(adminLevel(request, fn)) >= __rank(level || "read");
const requireAdmin = async (env, host, key, request, msg, need) => {
  const u = adminUser();
  if (!u) return jsonResponse({ status: "error", message: "Unauthorized" }, 401);
  const okay = need === "*" || (Array.isArray(need) ? need.some(([fn, l]) => adminCan(request, fn, l)) : u.role === "admin");
  return okay ? null : jsonResponse({ status: "error", code: "forbidden", message: "Your role can't do this. Ask an admin." }, 403);
};
const adminActor = () => (globalThis.__who530 || "nobody") + "@example.test";
`;
const S = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/quoteToken.js")) + "\n" + authSrc + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyTurnstile = async () => ({ ok: true });\nconst invalidateCatalogVersionCache = () => {};\n" +
  "const getCatalogData = async () => ({ subdomainMap: { club: 'club' }, orgs: {}, features: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/_lib/vendorCredentials.js")) + "\n" + strip(read("functions/_lib/smtp.js")) + "\n" +
  strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/digital.js")) + "\n" + strip(read("functions/_lib/campaigns.js")) + "\n" +
  strip(read("functions/api/orders.js")) + `\nreturn { post: onRequestPost };`)();

globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => "" });
console.error = () => {};

const migrationFiles = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
async function freshDb(before) {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrationFiles) if (!before || f < before) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1);`);
  return d1;
}

(async () => {
  const d1 = await freshDb();
  const env = { DB: d1, SIGNING_SECRET: "s", TIMEZONE: "America/New_York" };
  const post = async (who, body) => {
    globalThis.__who530 = who;
    const res = await S.post({ env, request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => body, headers: { get: () => null } }, waitUntil: (p) => Promise.resolve(p).catch(() => {}) });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const one = async (sql, ...b) => d1.prepare(sql).bind(...b).first();
  const stock = async (blankId) => (await one("SELECT quantity FROM blank_sizes WHERE blankId = ? AND size = 'M'", blankId)).quantity;

  const sizes = [{ size: "M", quantity: 0 }, { size: "L", quantity: 0 }];
  const general = (await lib.createBlank(d1, { name: "Black dress shirt", color: "Black", productType: "shirt" }, sizes)).id;
  const standIn = (await lib.createBlank(d1, { name: "Example maker dress shirt", color: "Black", productType: "shirt", standsInForIds: [general] }, sizes)).id;
  await lib.receiveBlanks(d1, { blankId: standIn, lines: [{ size: "M", qty: 3, unitCost: 12 }] });
  await lib.createProduct(d1, "club", { productId: "dress", type: "shirt", name: "Dress Shirt", pricingMode: "sized", sizePricing: { M: 30, L: 30 }, visible: true, noDesignNeeded: true });
  await lib.createProduct(d1, "club", { productId: "odd", type: "shirt", name: "Odd Shirt", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true });
  await lib.setBlankLink(d1, "club", "dress", "", "M", general, "Black", "M");
  const orderId = "ODD-530";
  await lib.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-05-01T12:00:00.000Z", paid: true },
    [{ productId: "dress", name: "Dress Shirt", type: "shirt", size: "M", qty: 2, unitPrice: 30, lineTotal: 60 },
      { productId: "odd", name: "Odd Shirt", type: "shirt", size: "OSFA", qty: 1, unitPrice: 20, lineTotal: 20 }]);
  d1._raw.exec(`UPDATE orders SET paid = 1 WHERE orderId = '${orderId}'`);
  const [line, odd] = (await lib.getOrderById(d1, orderId)).items;

  console.log("=== Stands in for ===");
  ok("saved on the blank", (await lib.getAllBlanks(d1)).find(b => b.id === standIn).standsInForIds.join() === String(general));
  const refused = async (fn) => { try { await fn(); return false; } catch (e) { return !!e.userFacing; } };
  ok("one level only: nothing stands in for a stand-in", await refused(() => lib.createBlank(d1, { name: "Deeper", standsInForIds: [standIn] }, [])));
  ok("…and a blank with stand-ins can't become one", await refused(() => lib.updateBlank(d1, general, { name: "Black dress shirt", color: "Black", standsInForIds: [standIn] }, null)));
  const other = (await lib.createBlank(d1, { name: "White dress shirt", color: "Black", productType: "shirt" }, sizes)).id;
  const save = (ids) => lib.updateBlank(d1, standIn, { name: "Example maker dress shirt", color: "Black", standsInForIds: ids }, null);
  const fills = async () => (await lib.getAllBlanks(d1)).find(b => b.id === standIn).standsInForIds.join();
  await save([general, other, other]);
  ok("one garment can stand in for several general blanks", await fills() === [general, other].join());
  await save([general]);
  ok("…and unticking one drops just that one", await fills() === String(general));
  ok("the order's line says its blank has stand-ins", line.hasStandIns && line.blankPick === null && !odd.hasStandIns);

  console.log("\n=== Before a pick ===");
  let cov = (await lib.getBlankStockCoverage(d1, [orderId]))[orderId];
  ok("the general blank has none; the stand-in's free pieces are named, not taken", !cov.covered && cov.lines[0].standIns[0].blankId === standIn && cov.lines[0].standIns[0].free === 3);
  let rows = (await lib.getBlanksToOrder(d1)).suppliers.flatMap(s => s.rows);
  ok("Blanks to order lists the general blank, with the stand-in as a hint", rows.length === 1 && rows[0].blankId === general && rows[0].standIns[0].free === 3);

  console.log("\n=== Choosing ===");
  let r = await post("admin", { action: "getLineBlankChoices", org: "club", orderId, itemId: line.id });
  ok("the stand-in comes first, the general blank is what it normally uses", r.status === 200 && r.body.general.blankId === general && r.body.choices[0].blankId === standIn && r.body.choices[0].standIn === true);
  r = await post("admin", { action: "setLineBlank", org: "club", orderId, itemId: line.id, blankId: standIn, color: "Black", size: "XXL" });
  ok("a size the blank doesn't come in is refused", r.status === 409);
  r = await post(null, { action: "setLineBlank", org: "club", orderId, itemId: line.id, blankId: standIn, color: "Black", size: "M" });
  ok("signed out is refused", r.status === 401);
  r = await post("admin", { action: "setLineBlank", org: "club", orderId, itemId: line.id, blankId: standIn, color: "Black", size: "M" });
  ok("picked", r.status === 200 && /Example maker/.test(r.body.to) && /Black dress shirt/.test(r.body.from));
  ok("audited", !!(await one("SELECT 1 AS x FROM audit_log WHERE action = 'order.line_garment_changed'")));
  const after = (await lib.getOrderById(d1, orderId)).items[0];
  ok("the order's line names the garment", after.blankPick.blankId === standIn && after.blankPick.name === "Example maker dress shirt" && after.blankPick.size === "M");

  console.log("\n=== Everything follows the pick ===");
  rows = (await lib.getBlanksToOrder(d1)).suppliers.flatMap(s => s.rows);
  ok("Blanks to order now asks for the stand-in", rows.length === 1 && rows[0].blankId === standIn && rows[0].needed === 2);
  cov = (await lib.getBlankStockCoverage(d1, [orderId]))[orderId];
  ok("the second line has no blank yet", cov.unlinked === 1 && cov.lines[0].blank === "Example maker dress shirt" && cov.lines[0].free === 3);

  console.log("\n=== A one-off on a product with no blank ===");
  r = await post("admin", { action: "setLineBlank", org: "club", orderId, itemId: odd.id, blankId: standIn, color: "Black", size: "M" });
  ok("picked", r.status === 200);
  await lib.useBlanksFromStock(d1, orderId);
  d1._raw.exec(`UPDATE orders SET digitizingCompleteAt = '2026-05-02T12:00:00.000Z' WHERE orderId = '${orderId}'`);
  const held = await lib.getBlankReservations(d1, { blankIds: [standIn] });
  ok("set aside against the stand-in", held[[standIn, "Black", "M"].join("|")] === 3);
  ok("nothing set aside against the general blank", !(await lib.getBlankReservations(d1, { blankIds: [general] }))[[general, "Black", "M"].join("|")]);
  const q = await lib.getProductionQueue(d1);
  ok("Run order shows the garment", q.length === 2 && q.every(j => j.blank && j.blank.id === standIn));

  console.log("\n=== Making ===");
  await lib.markItemPieceManufactured(d1, orderId, line.id);
  ok("one comes off the stand-in, none off the general blank", (await stock(standIn)) === 2 && (await stock(general)) === 0);
  const mv = await one("SELECT blankId, unitCostCents FROM inventory_movements WHERE kind = 'consume' AND orderId = ?", orderId);
  ok("its history and cost are the stand-in's", mv.blankId === standIn && mv.unitCostCents === 1200);
  r = await post("admin", { action: "setLineBlank", org: "club", orderId, itemId: line.id });
  ok("no changing it once a piece is made", r.status === 409 && /already made/.test(r.body.message));
  r = await post("admin", { action: "setLineBlank", org: "club", orderId, itemId: odd.id });
  ok("an unmade line can go back to the product's blank", r.status === 200 && (await lib.getOrderById(d1, orderId)).items[1].blankPick === null);

  console.log("\n=== Merge and delete ===");
  const twin = (await lib.createBlank(d1, { name: "Twin", color: "Black", standsInForIds: [general] }, sizes)).id;
  await lib.mergeBlanks(d1, { targetId: twin, sourceIds: [standIn] });
  ok("a merged-away garment's pick follows", (await lib.getOrderById(d1, orderId)).items[0].blankPick.blankId === twin);
  // A blank with stock can't be deleted (test626): both are emptied first.
  for (const id of [general, twin]) for (const z of d1.q("SELECT color, size, quantity q FROM blank_sizes WHERE blankId = ? AND quantity > 0", id)) await lib.writeOffBlanks(d1, { blankId: id, color: z.color, size: z.size, qty: z.q, note: "Sold off", reason: "other" });
  d1._raw.exec("UPDATE orders SET shippedAt = '2026-11-20T00:00:00Z'");   // nor one that open orders hold
  await lib.deleteBlank(d1, general);
  ok("deleting the general blank leaves its stand-ins standing on their own", (await lib.getAllBlanks(d1)).find(b => b.id === twin).standsInForIds.length === 0);
  await lib.deleteBlank(d1, twin);
  ok("deleting a picked garment clears the pick", (await lib.getOrderById(d1, orderId)).items[0].blankPick === null);

  console.log("\n=== Moving from one general blank to several ===");
  const mid = await freshDb("0135");
  mid._raw.exec("INSERT INTO blanks (id, name, color, createdAt, updatedAt) VALUES (1,'General','Black','t','t'); INSERT INTO blanks (id, name, color, createdAt, updatedAt, standsInForId) VALUES (2,'Garment','Black','t','t',1)");
  mid.execFile(read("migrations/0135_stand_in_many.sql"));
  ok("a stand-in saved before keeps its general blank", (await load().getAllBlanks(mid)).find(b => b.id === 2).standsInForIds.join() === "1");

  console.log("\n=== Before the migration ===");
  const old = await freshDb("0134");
  const libOld = load();
  const g = (await libOld.createBlank(old, { name: "Black dress shirt", color: "Black" }, sizes)).id;
  await libOld.createProduct(old, "club", { productId: "dress", type: "shirt", name: "Dress Shirt", pricingMode: "sized", sizePricing: { M: 30 }, visible: true, noDesignNeeded: true });
  await libOld.setBlankLink(old, "club", "dress", "", "M", g, "Black", "M");
  await libOld.insertOrder(old, { orderId: "OLD-530", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-05-01T12:00:00.000Z" },
    [{ productId: "dress", name: "Dress Shirt", type: "shirt", size: "M", qty: 1, unitPrice: 30 }]);
  old._raw.exec("UPDATE orders SET paid = 1");
  const oldItem = (await libOld.getOrderById(old, "OLD-530")).items[0];
  ok("orders still load", oldItem.blankPick === null && !oldItem.hasStandIns);
  ok("Blanks to order still works", (await libOld.getBlanksToOrder(old)).suppliers[0].rows[0].blankId === g);
  await libOld.markItemPieceManufactured(old, "OLD-530", oldItem.id);
  ok("making still takes the linked blank", (await old.prepare("SELECT quantity FROM blank_sizes WHERE blankId = ? AND size = 'M'").bind(g).first()).quantity === -1);
  ok("choosing says the update is needed", await refused(() => libOld.getLineBlankChoices(old, "OLD-530", oldItem.id)));
})().catch((e) => { console.log("crashed: " + (e && e.stack || e) + ":", false); process.exit(1); });
