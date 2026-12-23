const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { adminAs } = require("./testlib/roles");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");

// Orders counted as sold when they ship (Global settings → Bookkeeping): the first there is of Shipped, Delivered and
// Completed is the sale date, so marking one of them can put a sale into a month, or take it out of one. A month that is
// closed refuses both. Real orders.js and db.js; and the carrier's scan (deliveryCheck.js), which nobody is there to refuse.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const names = [...new Set([...(read("functions/api/orders.js") + read("functions/_lib/deliveryCheck.js")).matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:\.\.\/_lib|\.)\/email\.js["']/g)]
  .flatMap(m => m[1].replace(/\/\/.*$/gm, "").split(",").map(s => s.trim().split(/\s+as\s+/).pop()).filter(Boolean)))];
const A = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test'; const stageFn = (s) => 'orders.' + s;\n" + adminAs() + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} }); const deliverOrderDownloads = async () => {};\n" +
  names.map(n => `const ${n} = async () => true;`).join("\n") + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, createProduct, setAccountingSettings, saleDateSql_, openMonthDate: typeof openMonthDate === 'function' ? openMonthDate : async (d, x) => x };")();

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t')");
  const q1 = (sql, ...b) => d1.q(sql, ...b)[0];
  const call = async (body) => {
    const waits = [];
    const res = await A.ordersApi({ env: { DB: d1 }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => ({ key: "x", org: "acme", ...body }), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, message: "", ...JSON.parse(await res.text()), code_: res.status };
  };
  // The last full month before this one is closed; the one before it stays open.
  const today = new Date(), month = (back) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 10, 15)).toISOString();
  const CLOSED = month(1), OPEN = month(2), LONG_AGO = month(4);
  let n = 0;
  const order = (dates = {}) => { const id = "ACME-" + (++n), o = { blankOrderedAt: LONG_AGO, blankReceivedAt: LONG_AGO, digitizingCompleteAt: LONG_AGO, designApprovedAt: LONG_AGO, manufacturedAt: LONG_AGO, qaPackedAt: LONG_AGO, ...dates };
    d1._raw.run(`INSERT INTO orders (orderId, orgId, customerName, contact, paymentMethod, paid, subtotalCents, totalCents, placedAt, ${Object.keys(o).join(", ")}) VALUES (?, 'acme', 'Pat', 'pat@example.com', 'Check', 1, 2000, 2000, ?${", ?".repeat(Object.keys(o).length)})`,
      [id, LONG_AGO, ...Object.values(o)]);
    d1._raw.run("INSERT INTO order_items (orderId, orgId, productId, name, type, qty, unitPriceCents, lineTotalCents) VALUES (?, 'acme', 'mug', 'Mug', 'mug', 1, 2000, 2000)", [id]);
    d1._raw.run("INSERT INTO order_payments (orderId, amountCents, note, receivedAt, method, kind) VALUES (?, 2000, '', ?, 'check', 'payment')", [id, LONG_AGO]);
    return id; };
  const saleMonth = (id) => String(q1(`SELECT ${A.saleDateSql_("shipped")} AS d FROM orders o WHERE o.orderId = ?`, id).d || "").slice(0, 7);
  const refused = (r) => r.code_ === 409 && /is closed \(already filed\)/.test(r.message);
  await call({ action: "closePeriod", month: CLOSED.slice(0, 7) });

  console.log("=== Sold when ordered ===");
  await A.setAccountingSettings(d1, { saleDate: "placed" });
  let id = order();
  let r = await call({ action: "setFulfillmentStage", orderId: id, stage: "shipped", at: CLOSED });
  ok("the shipped date moves no money, so a date in a closed month is taken", r.code_ === 200 && q1("SELECT shippedAt s FROM orders WHERE orderId=?", id).s === CLOSED);

  console.log("\n=== Sold when shipped ===");
  await A.setAccountingSettings(d1, { saleDate: "shipped" });
  id = order();
  r = await call({ action: "setFulfillmentStage", orderId: id, stage: "shipped", at: CLOSED });
  ok("Shipped dated in the closed month is refused, and nothing changes", refused(r) && !saleMonth(id));
  r = await call({ action: "setFulfillmentStage", orderId: id, stage: "shipped", at: OPEN });
  ok("…in an open month it is taken", r.code_ === 200 && saleMonth(id) === OPEN.slice(0, 7));
  r = await call({ action: "setFulfillmentStage", orderId: id, stage: "delivered", at: CLOSED });
  ok("Delivered after a Shipped date doesn't move the sale: a date in the closed month is taken", r.code_ === 200 && saleMonth(id) === OPEN.slice(0, 7));
  id = order();
  r = await call({ action: "setFulfillmentStage", orderId: id, stage: "shipped" });
  ok("marked now, with no date given: taken", r.code_ === 200 && saleMonth(id) === today.toISOString().slice(0, 7));

  console.log("\n=== Several at once ===");
  const a = order(), b = order(), had = order({ shippedAt: OPEN });
  r = await call({ action: "bulkSetFulfillmentStage", orderIds: [a, b], stage: "shipped", at: CLOSED });
  ok("a selection dated in the closed month is refused, all of it", refused(r) && !saleMonth(a) && !saleMonth(b));
  r = await call({ action: "bulkSetFulfillmentStage", orderIds: [had, a], stage: "shipped", at: CLOSED });
  ok("…even when only one of them would move", refused(r) && !saleMonth(a));
  r = await call({ action: "bulkSetFulfillmentStage", orderIds: [a, b], stage: "shipped", at: OPEN });
  ok("…and in an open month both are marked", r.code_ === 200 && saleMonth(a) === OPEN.slice(0, 7) && saleMonth(b) === OPEN.slice(0, 7));

  console.log("\n=== Out of a closed month ===");
  id = order({ deliveredAt: CLOSED });
  r = await call({ action: "setFulfillmentStage", orderId: id, stage: "shipped", at: OPEN });
  ok("an order sold in the closed month (delivered, never marked shipped) can't be moved out of it", (refused(r) || r.code_ === 409) && saleMonth(id) === CLOSED.slice(0, 7));
  id = order({ deliveredAt: CLOSED });
  r = await call({ action: "bulkSetFulfillmentStage", orderIds: [id], stage: "shipped" });
  ok("…nor by marking a selection shipped today", saleMonth(id) === CLOSED.slice(0, 7));

  console.log("\n=== Completed ===");
  // Downloads only: nothing ships, so Completed is its sale date.
  await A.createProduct(d1, "acme", { productId: "file", type: "other", name: "Rose design", pricingMode: "flat", flatPrice: 20, visible: true, digital: true });
  const dig = order({ blankOrderedAt: null, blankReceivedAt: null, digitizingCompleteAt: null, designApprovedAt: null, manufacturedAt: null, qaPackedAt: null });
  d1._raw.run("UPDATE order_items SET productId = 'file', type = 'other' WHERE orderId = ?", [dig]);
  r = await call({ action: "setOrderCompleted", orderIds: [dig], at: CLOSED });
  ok("completing an order with only downloads in the closed month is refused", refused(r) && !saleMonth(dig));
  r = await call({ action: "setOrderCompleted", orderIds: [dig], at: OPEN });
  ok("…and in an open month it is taken", r.code_ === 200 && r.updated === 1 && saleMonth(dig) === OPEN.slice(0, 7));
  id = order({ completedAt: CLOSED });
  r = await call({ action: "setOrderCompleted", orderIds: [id], completed: false });
  ok("reopening one whose only date is in the closed month is refused", refused(r) && saleMonth(id) === CLOSED.slice(0, 7));
  id = order({ shippedAt: OPEN, deliveredAt: OPEN });
  r = await call({ action: "setOrderCompleted", orderIds: [id], at: CLOSED });
  ok("completing an order that shipped before moves nothing: a date in the closed month is taken", r.code_ === 200 && r.updated === 1 && saleMonth(id) === OPEN.slice(0, 7));
  r = await call({ action: "setOrderCompleted", orderIds: [id], completed: false });
  ok("…and so is reopening it", r.code_ === 200 && r.updated === 1);

  console.log("\n=== The carrier's scan ===");
  ok("a scan dated in the closed month counts from today instead", (await A.openMonthDate(d1, CLOSED)).slice(0, 10) === new Date().toISOString().slice(0, 10));
  ok("…one in an open month keeps its date", await A.openMonthDate(d1, OPEN) === OPEN);
  ok("the delivery check uses it", /openMonthDate\(env\.DB, isoOr_\(tr\.firstScanDate/.test(read("functions/_lib/deliveryCheck.js")));
  await call({ action: "reopenPeriod", month: CLOSED.slice(0, 7) });
  id = order();
  r = await call({ action: "setFulfillmentStage", orderId: id, stage: "shipped", at: CLOSED });
  ok("reopened, the month takes it", r.code_ === 200 && saleMonth(id) === CLOSED.slice(0, 7));
  await call({ action: "closePeriod", month: CLOSED.slice(0, 7) });
  await A.setAccountingSettings(d1, { saleDate: "placed" });
  ok("sold when ordered: a scan keeps its date whatever is closed", await A.openMonthDate(d1, CLOSED) === CLOSED);
})().catch(e => { console.error(e); process.exit(1); });
