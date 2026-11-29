process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The money rule (phase 12, owner 2026-11-28): order money goes only to a role with orders.payments Read.
//   Server (functions/api/orders.js orderCostsFor_ → orderMoneyFor_): getOrders, getOrdersByIds, getOrdersAllShops,
//   getOpenOrders (whole and one tile), Production's Undo, Dates… and the terms actions send such a role none of the order's
//   amounts (ORDER_MONEY_FIELDS_) nor its lines' (LINE_MONEY_FIELDS_), but keep the work (items, qty, dates, steps, flags,
//   the shipping rate) and add `owes` (still owed, yes or no). Costs (cost of goods, processor fees) follow costs.view
//   on their own. A role with Payments Read gets every amount and no `owes`.
//   Browser (public/admin.js): without Payments Read the Orders list's line totals are left blank and its Money cell has no total, discount or balance due,
//   the summary counts orders only, Payment totals is left out, the phone card has no prices, total or balance due, the
//   rush pill and the Net 30 tag judge "late" by `owes`, Home's lists show "—", and Copy as spreadsheet text leaves the
//   amounts blank — never $NaN or a made-up $0.
//   Fixed with this test (admin.js): a refunded line read "$NaN" to a role sent no amounts (refundCell: now "Refunded"
//   and the date), and its Cancel button carried data-total="NaN", so a role that may cancel items without Payments
//   (a custom one) was asked "Cancel this item? Cap ($NaN)" (cancelCell / cancelLineItem: now just the item's name).
// Every built-in role and two custom roles. The real orders.js / db.js on sql.js; the real admin.js in jsdom with fetch
// routed to that orders.js. "Now" is fixed at 2026-12-01 05:30 UTC — 11:30 PM on Nov 30 in the business's zone,
// America/Chicago — so dates at the day's edge tell the business's day from UTC's. Invented shops and people only.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(20); } return !!f(); };

// ---- The clock: the code's Date reads NOW (the test's own timers keep the real one) ----------------------------------
const NOW = Date.parse("2026-12-01T05:30:00Z");
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
}

// ---- Roles: the four built-ins and two custom ones -----------------------------------------------------------------
// "floorlead": a custom role that runs the floor and sees costs, with no Payments at all (Dates…, Net 30 terms, Cancel).
// "bookkeeper": a custom role with Payments Read only and no costs.view.
const none = Object.fromEntries(roles.PERM_FUNCTIONS.map(k => [k, "none"]));
const CUSTOM = {
  floorlead: { key: "floorlead", name: "Floor lead", rank: 40, builtIn: false, locked: false, permissions: { menus: {}, items: {}, costsApart: true,
    fns: Object.assign({}, none, { "home.counts": "read", "orders.details": "full", "orders.stepsEarly": "edit", "orders.stepsLate": "edit", "orders.terms": "edit",
      "orders.shipping": "edit", "orders.boardViews": "read", "costs.view": "read", "orders.payments": "none" }) } },
  bookkeeper: { key: "bookkeeper", name: "Bookkeeper", rank: 30, builtIn: false, locked: false, permissions: { menus: {}, items: {}, costsApart: true,
    fns: Object.assign({}, none, { "home.counts": "read", "orders.details": "read", "orders.payments": "read", "orders.boardViews": "read" }) } },
};
const ALL_ROLES = Object.assign({}, roles.DEFAULT_ROLES, CUSTOM);
const LEVELS = Object.fromEntries(Object.entries(ALL_ROLES).map(([k, r]) => [k, roles.effectivePermissions(r)]));
const rolesBlock = `const { adminUser, adminLevel, adminCan } = (() => {
  const ROLES = ${JSON.stringify(ALL_ROLES)}, LEVELS = ${JSON.stringify(LEVELS)};
  const rank = (l) => l === "full" ? 3 : l === "edit" ? 2 : l === "read" ? 1 : 0;
  const adminUser = () => { const k = globalThis.__role; const r = typeof k === "string" && Object.prototype.hasOwnProperty.call(ROLES, k) ? ROLES[k] : null;
    return r ? { id: 1, email: k + "@example.test", name: r.name, role: k, roleInfo: r, pending: null, bootstrap: false } : null; };
  const adminLevel = (request, fn) => { const u = adminUser(request); if (!u) return "none"; return u.roleInfo.locked && u.roleInfo.key === "admin" ? "full" : (LEVELS[u.role][fn] || "none"); };
  const adminCan = (request, fn, level) => rank(adminLevel(request, fn)) >= rank(level || "read");
  return { adminUser, adminLevel, adminCan };
})();`;
const ROLE_NAMES = { admin: "Admin", manager: "Manager", staff: "Back office", production: "Production", floorlead: "Floor lead (custom)", bookkeeper: "Bookkeeper (custom)" };
const PAYS = { admin: true, manager: true, staff: true, production: false, floorlead: false, bookkeeper: true };      // orders.payments Read
const COSTS = { admin: true, manager: true, staff: false, production: false, floorlead: true, bookkeeper: false };    // costs.view Read
ok("the roles as set up: Payments Read for Admin, Manager, Back office and the bookkeeper; not Production or the floor lead",
  Object.keys(PAYS).every(r => (["read", "edit", "full"].includes(LEVELS[r]["orders.payments"]) || r === "admin") === PAYS[r]));
ok("…costs.view for Admin, Manager and the floor lead only", Object.keys(COSTS).every(r => (LEVELS[r]["costs.view"] === "read" || LEVELS[r]["costs.view"] === "full" || r === "admin") === COSTS[r]));

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function("Date", boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\nreturn { insertOrder, createProduct };")(FixedDate);
const api = new Function("Date",
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => globalThis.__actor || 'someone@example.test';\n" + rolesBlock + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")(FixedDate);

// What a role without orders.payments Read must never be sent (orders.js ORDER_MONEY_FIELDS_ / LINE_MONEY_FIELDS_).
const ORDER_MONEY = ["subtotal", "itemsSubtotal", "total", "effectiveTotal", "amountReceived", "refundedAmount", "netReceived",
  "balanceDue", "payments", "discountAmount", "discountTax", "salesTax", "netSales", "rushFee", "rushFeeTax", "fundraiserRaised"];
const LINE_MONEY = ["unitPrice", "personalizationFee", "lineTotal", "tax", "netAmount", "refundAmount", "fundraiserCents", "fundraiser"];
const moneyIn = (o) => ORDER_MONEY.filter(k => k in o).concat((o.items || []).flatMap(it => LINE_MONEY.filter(k => k in it).map(k => "items." + k)));
const costsIn = (o) => ["processorFees"].filter(k => k in o).concat((o.items || []).flatMap(it => ["cogs", "cogsSource"].filter(k => k in it).map(k => "items." + k)))
  .concat((o.payments || []).flatMap(p => "fee" in p ? ["payments.fee"] : []));

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES
    ('club','club','Example Club','t','t','{"card":true}'), ('district','district','Example School District','t','t','{"card":true}');`);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", [JSON.stringify({ card: true, onDelivery: true, net30: true })]);
  for (const org of ["club", "district"]) await lib.createProduct(d1, org, { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const add = (id, org, placedAt, items, extra = {}) => lib.insertOrder(d1, Object.assign({ orderId: id, orgId: org, customerName: "Pat " + id, contact: "pat@example.com",
    placedAt, shippingAddress: { name: "Pat", line1: "1 Main St", city: "Town", state: "IL", zip: "60000" } }, extra),
    items || [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }]);
  const sql = (q, args) => d1._raw.run(q, args || []);
  const pay = (id, cents, fee = 0, at = "2026-11-28T16:00:00Z") => sql("INSERT INTO order_payments (orderId, amountCents, method, kind, receivedAt, note, feeCents) VALUES (?, ?, 'card', 'payment', ?, 'Card', ?)", [id, cents, at, fee]);
  // RUSH1: a rush with a fee, a discount, a shipping rate and a part payment (with a processor fee); full pay was due
  // Nov 29 — a day already gone in Chicago — so the rush date isn't guaranteed any more.
  await add("RUSH1", "club", "2026-11-25T15:00:00Z", null, { dueDate: "2026-12-04" });
  sql("UPDATE orders SET rushRequested = 1, rushFeeCents = 1500, rushPayBy = '2026-11-29', discountCents = 500, shippingCostCents = 899, shippingMethod = 'Ground' WHERE orderId = 'RUSH1'");
  sql("UPDATE order_items SET cogsCents = 700, cogsSource = 'estimate' WHERE orderId = 'RUSH1'");
  pay("RUSH1", 1000, 50);
  // RUSH2: a rush with no fee, pay by Nov 30 — still today in Chicago (it is already Dec 1 in UTC).
  await add("RUSH2", "club", "2026-11-26T15:00:00Z");
  sql("UPDATE orders SET rushRequested = 1, rushFeeCents = 0, rushPayBy = '2026-11-30' WHERE orderId = 'RUSH2'");
  // RUSH3: a rush whose fee is still to follow.
  await add("RUSH3", "club", "2026-11-26T16:00:00Z");
  sql("UPDATE orders SET rushRequested = 1, rushFeePending = 1 WHERE orderId = 'RUSH3'");
  // PAID1: paid in full (a rush whose pay-by passed, but nothing is owed), designs done: ready to run.
  await add("PAID1", "club", "2026-11-20T15:00:00Z");
  pay("PAID1", 6000);
  sql("UPDATE orders SET paid = 1, rushRequested = 1, rushFeeCents = 0, rushPayBy = '2026-11-29', digitizingCompleteAt = '2026-11-21T15:00:00Z', designApprovedAt = '2026-11-21T15:00:00Z', blankOrderedAt = '2026-11-22T15:00:00Z', blankReceivedAt = '2026-11-23T15:00:00Z' WHERE orderId = 'PAID1'");
  sql("UPDATE order_items SET blankOrderedAt = '2026-11-22T15:00:00Z', blankReceivedAt = '2026-11-23T15:00:00Z' WHERE orderId = 'PAID1'");
  // CXL1: paid, one of its two lines cancelled and refunded $20.
  await add("CXL1", "club", "2026-11-18T15:00:00Z", [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }, { productId: "cap", name: "Visor", type: "cap", size: "OSFA", qty: 1, unitPrice: 20 }]);
  pay("CXL1", 8000);
  sql("UPDATE orders SET paid = 1 WHERE orderId = 'CXL1'");
  sql("UPDATE order_items SET cancelDate = '2026-11-19T15:00:00Z', cancelReason = 'Changed mind', refundDate = '2026-11-19T16:00:00Z', refundCents = 2000 WHERE orderId = 'CXL1' AND name = 'Visor'");
  // QA1: paid, made — Production's step to take (QA and packed) and take back.
  await add("QA1", "club", "2026-11-15T15:00:00Z");
  pay("QA1", 6000);
  sql("UPDATE orders SET paid = 1, digitizingCompleteAt = '2026-11-16T15:00:00Z', blankOrderedAt = '2026-11-16T15:00:00Z', blankReceivedAt = '2026-11-17T15:00:00Z', manufacturedAt = '2026-11-18T15:00:00Z' WHERE orderId = 'QA1'");
  // N30A: the district's order on Net 30 with a PO the customer typed (to accept), nothing paid.
  await add("N30A", "district", "2026-11-10T15:00:00Z");
  sql("UPDATE orders SET net30 = 1, poNumber = 'PO-1001', poTypedAt = '2026-11-10T15:00:00Z' WHERE orderId = 'N30A'");
  // OVER1: the district's order paid more than it comes to — nothing owed.
  await add("OVER1", "district", "2026-11-12T15:00:00Z");
  pay("OVER1", 7000);
  sql("UPDATE orders SET paid = 1 WHERE orderId = 'OVER1'");

  const env = { DB: d1, TIMEZONE: "America/Chicago" };
  const call = async (body) => {
    const x = await api({ env, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    return { status: x.status, text, body: JSON.parse(text) };
  };
  const as = (role) => { globalThis.__role = role; globalThis.__actor = role + "@example.test"; };

  console.log("=== 1. Each role's order lists: amounts only with Payments Read ===");
  const lists = {};
  for (const role of Object.keys(ROLE_NAMES)) {
    as(role);
    const who = ROLE_NAMES[role], pays = PAYS[role];
    const got = {
      getOrders: (await call({ action: "getOrders", org: "club" })).body.orders || [],
      getOrdersByIds: (await call({ action: "getOrdersByIds", org: "club", orderIds: ["RUSH1", "PAID1", "CXL1"] })).body.orders || [],
      getOrdersAllShops: ((await call({ action: "getOrdersAllShops" })).body.shops || []).flatMap(s => s.orders),
      getOpenOrders: (await call({ action: "getOpenOrders" })).body.orders || [],
      "getOpenOrders for one tile": (await call({ action: "getOpenOrders", stage: "run" })).body.orders || [],
    };
    lists[role] = got;
    for (const [name, list] of Object.entries(got)) {
      if (pays) ok(`${who}: ${name} sends every order's amounts (${list.length} order${list.length === 1 ? "" : "s"})`, list.length > 0 && list.every(o => ["total", "effectiveTotal", "balanceDue", "amountReceived", "payments"].every(k => k in o) && o.items.every(it => "lineTotal" in it && "unitPrice" in it)));
      else ok(`${who}: ${name} sends no order amounts at all (${list.flatMap(moneyIn).slice(0, 3).join(", ") || "none"}, ${list.length} order${list.length === 1 ? "" : "s"})`, list.length > 0 && list.every(o => moneyIn(o).length === 0));
      ok(`${who}: ${name} ${pays ? "adds no owes field (the amounts say it)" : "says for each order whether money is owed, yes or no"}`, list.every(o => pays ? !("owes" in o) : typeof o.owes === "boolean"));
    }
    ok(`${who}: the one-tile list holds the paid order ready to run`, got["getOpenOrders for one tile"].some(o => o.orderId === "PAID1"));
  }

  console.log("\n=== 2. What is dropped and what is kept, order by order ===");
  const by = (role, id, name = "getOrders") => (lists[role][name] || []).find(o => o.orderId === id);
  let a = by("admin", "RUSH1"), p = by("production", "RUSH1");
  ok("Admin's rush order: line $60.00 at $20 each, discount $5, rush fee $15, shipping $8.99, $10 received", a.items[0].lineTotal === 60 && a.items[0].unitPrice === 20 &&
    a.discountAmount === 5 && a.rushFee === 15 && a.shippingCost === 8.99 && a.amountReceived === 10 && a.payments.length === 1);
  ok("…and a balance still due", a.balanceDue > 0);
  ok("Production's copy: the same order, the same line (Cap, OSFA, 3), its id and shop", p && p.orgId === "club" && p.items.length === 1 && p.items[0].name === "Cap" && p.items[0].size === "OSFA" && p.items[0].qty === 3 && p.items[0].sheetRow === a.items[0].sheetRow);
  ok("…its dates and due date kept", p.placedAt === a.placedAt && p.dueDate === "2026-12-04");
  ok("…the rush kept as a fact: rushRequested, its pay-by date, fee not pending", p.rushRequested === true && p.rushPayBy === "2026-11-29" && !p.rushFeePending);
  ok("…the shipping rate and method kept (Edit shipping sends them back)", p.shippingCost === 8.99 && p.shippingMethod === "Ground");
  ok("…the customer kept", p.customerName === "Pat RUSH1" && p.contact === "pat@example.com");
  ok("…the paid flags kept (paid, pay on delivery, Net 30)", p.paid === false && "payOnDelivery" in p && "net30" in p);
  ok("…the rush fee itself dropped", !("rushFee" in p) && !("rushFeeTax" in p));
  ok("…the discount dropped", !("discountAmount" in p) && !("discountTax" in p));
  ok("…the payments and what was received dropped", !("payments" in p) && !("amountReceived" in p) && !("netReceived" in p) && !("refundedAmount" in p));
  ok("…the totals, tax and balance dropped", ["subtotal", "itemsSubtotal", "total", "effectiveTotal", "salesTax", "netSales", "balanceDue"].every(k => !(k in p)));
  ok("…the line's price, total, tax and net dropped", ["unitPrice", "personalizationFee", "lineTotal", "tax", "netAmount"].every(k => !(k in p.items[0])));
  ok("…and owes: yes, $10 of it was paid", p.owes === true);
  ok("…the Admin's copy is otherwise the same order (every field Production has, Admin has with the same value)",
    Object.keys(p).filter(k => k !== "owes" && k !== "items").every(k => JSON.stringify(p[k]) === JSON.stringify(a[k])));
  ok("owes: no for the order paid in full", by("production", "PAID1").owes === false);
  ok("owes: no for the order paid more than it comes to", by("production", "OVER1", "getOrdersAllShops").owes === false);
  ok("owes: yes for an unpaid order", by("production", "RUSH2").owes === true && by("production", "N30A", "getOrdersAllShops").owes === true);
  ok("owes agrees with the Admin's balance due on every order sent", lists.production.getOrdersAllShops.every(o => {
    const twin = lists.admin.getOrdersAllShops.find(x => x.orderId === o.orderId); return twin && o.owes === (twin.balanceDue > 0.005); }));
  const c = by("production", "CXL1"), ca = by("admin", "CXL1");
  const visor = c.items.find(it => it.name === "Visor");
  ok("a cancelled, refunded line: Admin sees the $20 refund", ca.items.find(it => it.name === "Visor").refundAmount === 20);
  ok("…Production keeps the cancel and refund dates and reason, not the amount", visor.cancelDate && visor.refundDate && visor.cancelReason === "Changed mind" && !("refundAmount" in visor));
  ok("the Net 30 order: Production keeps its terms and PO", by("production", "N30A", "getOrdersAllShops").net30 === true && by("production", "N30A", "getOrdersAllShops").poNumber === "PO-1001");
  ok("the Home lists keep each order's step and shop name", by("production", "PAID1", "getOpenOrders").homeStage === "run" && by("production", "PAID1", "getOpenOrders").orgName === "Example Club");

  console.log("\n=== 3. Costs follow costs.view, on their own ===");
  for (const role of Object.keys(ROLE_NAMES)) {
    const o = by(role, "RUSH1"), who = ROLE_NAMES[role];
    const costs = costsIn(o);
    if (COSTS[role] && PAYS[role]) ok(`${who}: cost of goods, processor fees and each payment's fee are sent`, o.processorFees === 0.5 && o.items[0].cogs === 7 && o.payments[0].fee === 0.5);
    else if (COSTS[role]) ok(`${who}: cost of goods and processor fees sent (costs.view), no payments to carry a fee`, o.processorFees === 0.5 && o.items[0].cogs === 7 && !("payments" in o));
    else if (PAYS[role]) ok(`${who}: the payments, without their fee; no cost of goods or processor fees (${costs.join(", ") || "none"})`, costs.length === 0 && o.payments.length === 1 && o.payments[0].amount === 10);
    else ok(`${who}: no costs and no payments at all (${costs.join(", ") || "none"})`, costs.length === 0 && !("payments" in o));
  }

  console.log("\n=== 4. The order an action sends back follows the same rule ===");
  let r;
  // Undo (the board's, phase 12): the order it sends back is the row the page redraws.
  for (const role of ["production", "floorlead", "admin"]) {
    as(role);
    r = await call({ action: "setFulfillmentStage", org: "club", orderId: "QA1", stage: "qaPacked" });
    const set = r.status === 200;
    r = await call({ action: "undoFulfillmentStage", org: "club", orderId: "QA1", stage: "qaPacked" });
    const o = r.body.order || {};
    ok(`${ROLE_NAMES[role]}: QA and packed, then Undo — the step is taken back`, set && r.status === 200 && o.orderId === "QA1" && !o.qaPackedAt && o.items.length === 1);
    if (PAYS[role]) ok(`…and its answer carries the order's amounts`, moneyIn(o).length > 10 && o.balanceDue === 0 && !("owes" in o));
    else ok(`…and its answer carries no amounts (${moneyIn(o).join(", ") || "none"}), only owes: no`, moneyIn(o).length === 0 && o.owes === false);
  }
  // Dates… (setOrderDates): with a change and without one (its early answer).
  as("floorlead");
  r = await call({ action: "setOrderDates", orderId: "RUSH2", dueDate: "2026-12-10" });
  ok("Floor lead (custom): Dates… sets a due date; the order sent back has it and no amounts", r.status === 200 && r.body.changed === 1 && r.body.order.dueDate === "2026-12-10" && moneyIn(r.body.order).length === 0 && r.body.order.owes === true);
  r = await call({ action: "setOrderDates", orderId: "RUSH2", dueDate: "2026-12-10" });
  ok("…the same date again changes nothing, and that answer has no amounts either", r.status === 200 && r.body.changed === 0 && moneyIn(r.body.order).length === 0 && r.body.order.owes === true);
  as("manager");
  r = await call({ action: "setOrderDates", orderId: "RUSH2", dueDate: "2026-12-11" });
  ok("Manager: Dates… answers with the order's amounts", r.status === 200 && r.body.changed === 1 && r.body.order.items[0].lineTotal === 60 && r.body.order.balanceDue === 60 && !("owes" in r.body.order));
  r = await call({ action: "setOrderDates", orderId: "RUSH2", dueDate: "2026-12-11" });
  ok("…its no-change answer too", r.status === 200 && r.body.changed === 0 && r.body.order.balanceDue === 60);
  as("production");
  r = await call({ action: "setOrderDates", orderId: "RUSH2", dueDate: "2026-12-12" });
  ok("Production: Dates… is refused, and the refusal carries no order", r.status === 403 && !r.body.order && !/\$|60/.test(r.text));
  // Net 30 terms and Accept PO (orders.terms, not Payments).
  as("floorlead");
  r = await call({ action: "setOrderTerms", org: "club", orderId: "RUSH2", net30: true, poNumber: "PO-2002" });
  ok("Floor lead (custom): Net 30… puts an order on terms; its answer has no amounts", r.status === 200 && r.body.order && r.body.order.net30 === true && moneyIn(r.body.order).length === 0);
  ok("…but keeps the paid state the page needs (paid, Net 30, PO, cleared) and owes: yes", r.body.paid === false && r.body.net30 === true && r.body.poNumber === "PO-2002" && r.body.net30Cleared === true && r.body.order.owes === true);
  r = await call({ action: "acceptOrderPo", org: "district", orderId: "N30A" });
  ok("Floor lead (custom): Accept PO; the order sent back is accepted, with no amounts", r.status === 200 && r.body.order && r.body.order.poStatus === "accepted" && moneyIn(r.body.order).length === 0 && r.body.order.owes === true);
  as("staff");
  r = await call({ action: "setOrderTerms", org: "district", orderId: "N30A", termsDays: 45 });
  ok("Back office: Net 30… answers with the order's amounts (it reads payments)", r.status === 200 && r.body.order.termsDays === 45 && r.body.order.balanceDue === 60 && !("owes" in r.body.order));
  // The payment actions are Payments' own: a role without it never reaches one; with it, what comes back has the amounts.
  for (const role of ["production", "floorlead"]) {
    as(role);
    r = await call({ action: "addPayment", org: "club", orderId: "RUSH2", amount: 5, method: "cash" });
    ok(`${ROLE_NAMES[role]}: Add payment is refused, with no amounts in the answer`, r.status === 403 && !("payments" in r.body) && !("amountReceived" in r.body));
    r = await call({ action: "setRushFee", org: "club", orderId: "RUSH2", requested: true, amount: 12 });
    ok(`${ROLE_NAMES[role]}: Rush… (the fee) is refused`, r.status === 403 && !r.body.order);
  }
  as("staff");
  r = await call({ action: "addPayment", org: "club", orderId: "RUSH2", amount: 5, method: "cash", note: "Cash at the counter" });
  ok("Back office: Add payment answers with the payments and what was received, without processor fees", r.status === 200 && r.body.amountReceived === 5 &&
    Array.isArray(r.body.payments) && r.body.payments.length === 1 && r.body.payments.every(x => !("fee" in x)));
  as("manager");
  r = await call({ action: "setRushFee", org: "club", orderId: "RUSH2", requested: true, amount: 12 });
  ok("Manager: Rush… answers with the order and its $12 fee", r.status === 200 && r.body.order.rushFee === 12 && r.body.order.balanceDue > 0 && !("owes" in r.body.order));
  as("production");
  r = await call({ action: "getOrders", org: "club" });
  const rush2 = r.body.orders.find(o => o.orderId === "RUSH2");
  ok("Production, after the $5 payment and the $12 fee: still no amounts, still owes: yes", moneyIn(rush2).length === 0 && rush2.owes === true && rush2.rushRequested === true);

  // ---- The page --------------------------------------------------------------------------------------------------
  class Loader extends ResourceLoader {
    fetch(url) { const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      if (!win.CSS) win.CSS = { escape: (s) => String(s).replace(/["\\\]\[]/g, "\\$&") };
      const PageDate = win.Date;
      win.Date = class extends PageDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } };
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (!u.includes("/api/orders")) return reply(200, { status: "ok", prefs: {} });
        const x = await call(b);
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const asPage = (role) => { as(role); w.eval(`adminMe = ${JSON.stringify({ role, id: 1, name: "Pat " + role })}; adminPerms = ${JSON.stringify(LEVELS[role])}; adminAreas = ${JSON.stringify(roles.PERMISSION_AREAS)};`); };
  const go = async (hash) => { w.location.hash = hash; await pause(5); await w.adminRoute(); await pause(120); };
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; setAdminTimeZone_("America/Chicago");');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }, { orgId: "district", name: "Example School District" }]) + ";");
  ok("the page's clock and zone: it is Nov 30 in the business (Dec 1 in UTC)", w.localToday_() === "2026-11-30" && new w.Date().toISOString() === "2026-12-01T05:30:00.000Z");

  console.log("\n=== 5. The Orders list, role by role ===");
  // One row per order (2026-11): each line's total in the Items cell (.ot-num), the order's money in the Money cell
  // (data-balance-td: total, the Paid label data-paid-td, the Net 30 tag, the discount data-discount-td, "$X due" .ot-due).
  const row = (id) => d.querySelector(`tr[data-order="${id}"]`);
  const lineTotals = (id) => row(id) ? [...row(id).querySelectorAll(".ot-items .ot-lines > li")].map(li => text(li.querySelector(".ot-num"))) : [];
  const moneyCell = (id) => row(id) ? row(id).querySelector("td.ot-money") : null;
  const paidOf = (id) => text(row(id) && row(id).querySelector("[data-paid-td]"));
  // Each line's Cancel is on the order's ⋯ menu (orderActionList_, a "line" piece): what the menu's button carries.
  const cancelItems = (role) => cached[role].flatMap(o => w.orderActionList_({ orgId: "club", name: "Example Club" }, o, false)).filter(a => a && a.act === "cancelLineItem");
  const cached = {};
  for (const role of ["production", "floorlead", "staff", "bookkeeper", "manager", "admin"]) {
    asPage(role);
    w.eval("window._ordersCache = {};");
    await go("#orders/club");
    await waitFor(() => row("RUSH1") && row("CXL1"));
    const who = ROLE_NAMES[role], pays = PAYS[role];
    const app = d.getElementById("app");
    cached[role] = JSON.parse(JSON.stringify(w._ordersCache.club));
    ok(`${who}: the Orders list is drawn (${d.querySelectorAll("tr[data-order]").length} rows)`, !!row("RUSH1") && !!row("PAID1") && !!row("CXL1"));
    ok(`${who}: nothing on it reads NaN (text or markup)`, !/NaN/.test(text(app)) && !/NaN/.test(app.innerHTML));
    const bar = text(d.getElementById("ordSummaryBar"));
    if (pays) {
      ok(`${who}: line total $60.00 on the rush order (${lineTotals("RUSH1").join(", ")})`, lineTotals("RUSH1").join() === "$60.00");
      ok(`${who}: its Money cell has the discount −$5.00 and the balance due in dollars (${text(moneyCell("RUSH1"))})`,
        /−\$5\.00/.test(text(moneyCell("RUSH1").querySelector("[data-discount-td]"))) && /^\$\d+\.\d\d due$/.test(text(moneyCell("RUSH1").querySelector(".ot-due"))));
      ok(`${who}: the summary adds up the active total and balance due (${bar})`, /active total/.test(bar) && /balance due/.test(bar) && /\$/.test(bar));
      ok(`${who}: Payment totals are shown`, /Payment totals/.test(text(app)));
      ok(`${who}: the refunded line shows its $20.00 refund`, /^\$20\.00/.test(text(d.querySelector('tr[data-order="CXL1"] .refund-badge'))));
    } else {
      ok(`${who}: no line total on any line, the cancelled second line of a two-line order too (${lineTotals("CXL1").map(x => x || "blank").join(", ")})`,
        [...d.querySelectorAll("tr[data-order] .ot-items .ot-lines > li")].length > 0 && [...d.querySelectorAll("tr[data-order] .ot-items .ot-lines > li")].every(li => text(li.querySelector(".ot-num")) === "") &&
        lineTotals("CXL1").length === 2);
      ok(`${who}: no dollar amount anywhere in the list but the shipping rate`, [...d.querySelectorAll("tr[data-order] > td:not(.ot-ship)")].every(td => !/\$\s*[\d.,]/.test(text(td))));
      ok(`${who}: no total, discount or balance due in the Money cell (${text(moneyCell("RUSH1"))})`, !!moneyCell("RUSH1") && !moneyCell("RUSH1").querySelector(".ot-total, [data-discount-td], .ot-due") &&
        !/\$|Settled|due/.test(text(moneyCell("RUSH1"))));
      ok(`${who}: the summary counts orders only (${bar})`, /^\d+ orders?$/.test(bar));
      ok(`${who}: no Payment totals`, !/Payment totals/.test(text(app)));
      ok(`${who}: the refunded line reads "Refunded" and its date, with no amount (${text(d.querySelector('tr[data-order="CXL1"] .refund-badge'))})`,
        /^Refunded ?11\/19\/2026$/.test(text(d.querySelector('tr[data-order="CXL1"] .refund-badge'))));
      ok(`${who}: the Cancel items (on the ⋯ menu) carry no line total (data-total empty, never NaN)`, cancelItems(role).length > 0 && cancelItems(role).every(a => a.data.total === ""));
    }
    ok(`${who}: no line's Cancel button in the row itself (it is on the ⋯ menu)`, !d.querySelector('tr[data-order] [data-admin-action="cancelLineItem"]'));
    ok(`${who}: the Paid label still shows (${paidOf("PAID1") || "none"}, ${paidOf("RUSH1") || "none"})`, paidOf("PAID1") === "Paid" && paidOf("RUSH1") === "Unpaid");
    ok(`${who}: the shipping rate still shows ($8.99, Ground)`, /Ground \$8\.99/.test(text(row("RUSH1"))));
    const pill = text(row("RUSH1").querySelector(".rush-pill"));
    ok(`${who}: the rush pill says the pay-by date passed with money owed (${pill})`, /PAY-BY PASSED/.test(pill) && !!row("RUSH1").querySelector(".rush-pill-late"));
    ok(`${who}: …${pays ? "with its $15.00 fee" : "naming no fee it wasn't sent"}`, pays ? /\$15\.00/.test(pill) : !/\$|no fee/.test(pill));
    const pill2 = text(row("RUSH2").querySelector(".rush-pill"));
    ok(`${who}: pay by Nov 30 is still today in Chicago: not passed (${pill2})`, /pay by/.test(pill2) && !/PASSED/.test(pill2));
    ok(`${who}: the paid rush has nothing left to pay by`, !/pay by|PASSED/i.test(text(row("PAID1").querySelector(".rush-pill"))));
    ok(`${who}: a fee still to follow says so`, /fee to follow/.test(text(row("RUSH3").querySelector(".rush-pill"))));
  }

  for (const role of ["production", "admin"]) {
    asPage(role);
    w.eval("window._ordersCache = {};");
    await go("#orders/all");
    await waitFor(() => row("N30A") && row("RUSH1"));
    const bar = text(d.getElementById("ordSummaryBar")) || text(d.querySelector("#app .admin-summary"));
    if (PAYS[role]) ok(`Admin, All shops: the summary adds up the active total and balance due (${bar})`, /active total/.test(bar) && /balance due/.test(bar));
    else ok(`Production, All shops: the summary counts orders and shops only (${bar})`, /orders? across 2 shops$/.test(bar) && !/\$/.test(bar));
    ok(`${ROLE_NAMES[role]}, All shops: the district's order ${PAYS[role] ? "shows its line total and balance due" : "has no line total and no balance due"} (${lineTotals("N30A").join(", ") || "blank"}; ${text(moneyCell("N30A"))})`,
      PAYS[role] ? lineTotals("N30A").join() === "$60.00" && /^\$60\.00 due$/.test(text(moneyCell("N30A").querySelector(".ot-due")))
        : lineTotals("N30A").join() === "" && !!moneyCell("N30A") && !/\$/.test(text(moneyCell("N30A"))) && !moneyCell("N30A").querySelector(".ot-due"));
  }

  console.log("\n=== 6. Cancel an item: the window names the price only to a role that sees it ===");
  // From the row's ⋯: Cancel a line ▸, then the line's Cancel item.
  const cancelText = async (role) => {
    asPage(role);
    w.eval("window._ordersCache = {};");
    await go("#orders/club");
    await waitFor(() => row("RUSH1"));
    const more = row("RUSH1").querySelector("td[data-action-td] .oa-more");
    if (!more) return "no ⋯";
    more.click();
    await waitFor(() => d.querySelector(".bd-menu"));
    const subBtn = [...d.querySelectorAll(".bd-menu [data-bd-sub]")].find(b => /^Cancel a line/.test(text(b)));
    if (!subBtn) { d.querySelectorAll(".bd-menu").forEach(m => m.remove()); return "no Cancel a line"; }
    subBtn.click();
    await waitFor(() => d.querySelector('.bd-menu[data-parent-index] [data-admin-action="cancelLineItem"]'));
    const b = d.querySelector('.bd-menu[data-parent-index] [data-admin-action="cancelLineItem"]');
    if (!b) return "no button";
    b.click();
    await waitFor(() => d.querySelector(".cm-text"));
    const t = text(d.querySelector(".cm-text"));
    const keep = d.getElementById("cmCancel"); if (keep) keep.click();
    await pause(30);
    return t;
  };
  let t = await cancelText("floorlead");
  ok(`Floor lead (custom), who may cancel items but not see payments: "${t}"`, t === "Cap. This can't be undone.");
  t = await cancelText("admin");
  ok(`Admin: "${t}"`, t === "Cap ($60.00). This can't be undone.");
  ok("…and Keep it cancelled nothing", !d.querySelector(".cm-text") && !row("RUSH1").querySelector(".ot-line-cancelled") && !row("RUSH1").classList.contains("item-canceled"));

  console.log("\n=== 7. A phone's order card ===");
  const org = { orgId: "club", name: "Example Club" };
  const cardOf = (role, id) => { asPage(role); const h = w.orderCardHtml_(cached[role].find(o => o.orderId === id), org, null, false); const box = d.createElement("div"); box.innerHTML = h; return box; };
  for (const role of ["production", "floorlead", "staff", "admin"]) {
    const who = ROLE_NAMES[role];
    const c1 = cardOf(role, "RUSH1"), c3 = cardOf(role, "RUSH3"), cx = cardOf(role, "CXL1");
    const all = [c1, c3, cx].map(c => c.innerHTML).join(" ");
    ok(`${who}: no NaN on any card`, !/NaN/.test(all));
    if (PAYS[role]) {
      ok(`${who}: the card's total and each line's price`, !!c1.querySelector(".oc-total") && /\$/.test(text(c1.querySelector(".oc-total"))) && text(c1.querySelector(".oc-items .oc-num")) === "$60.00");
      ok(`${who}: its discount, rush fee and balance due`, /Discount −\$5\.00/.test(text(c1.querySelector(".oc-money"))) && /Rush fee \$15\.00/.test(text(c1.querySelector(".oc-money"))) && /Balance due \$/.test(text(c1.querySelector(".oc-money"))));
    } else {
      ok(`${who}: no total on the card`, !c1.querySelector(".oc-total"));
      ok(`${who}: no line prices`, [...c1.querySelectorAll(".oc-items .oc-num"), ...cx.querySelectorAll(".oc-items .oc-num")].every(n => text(n) === ""));
      ok(`${who}: no discount, rush fee or balance due lines — the shipping line stays (${text(c1.querySelector(".oc-money"))})`, text(c1.querySelector(".oc-money")) === "Shipping: Ground $8.99");
      ok(`${who}: the refunded line reads Refunded, with no amount`, /Refunded/.test(text(cx)) && !/\$/.test(text(cx)));
    }
    ok(`${who}: a fee to follow still shows as to follow`, /Rush fee to follow/.test(text(c3.querySelector(".oc-money"))));
    ok(`${who}: the Paid label and the rush pill still show`, /Unpaid/.test(text(c1.querySelector(".oc-amt"))) && /PAY-BY PASSED/.test(text(c1.querySelector(".rush-pill"))));
  }

  console.log("\n=== 8. A row redrawn in place after an action ===");
  for (const role of ["production", "admin"]) {
    asPage(role);
    w.eval("window._ordersCache = {};");
    await go("#orders/club");
    await waitFor(() => row("RUSH1"));
    const fresh = (await call({ action: "getOrdersByIds", org: "club", orderIds: ["RUSH1"] })).body.orders[0];
    w.updateOrderTableRow("club", "RUSH1", fresh);
    const cell = row("RUSH1").querySelector("[data-balance-td]");
    const bal = text(cell && cell.querySelector(".ot-due")), disc = text(cell && cell.querySelector("[data-discount-td]"));
    if (PAYS[role]) ok(`Admin: the redrawn row's balance due and discount in dollars (${bal}, ${disc})`, /^\$\d+\.\d\d due$/.test(bal) && /^Discount −\$5\.00/.test(disc));
    else ok(`Production: the redrawn row's Money cell has no balance due, discount or other amount (${text(cell)})`, !!cell && bal === "" && disc === "" && !/\$/.test(text(cell)));
  }

  console.log("\n=== 9. Home's order lists ===");
  const homeRow = (id) => d.querySelector(`#homeStageBody .dash-row[data-order="${id}"]`);
  const homeCells = (id) => homeRow(id) ? [...homeRow(id).children].map(text) : [];
  for (const role of ["production", "floorlead", "bookkeeper", "admin"]) {
    asPage(role);
    const who = ROLE_NAMES[role];
    await go("#home/new");
    await waitFor(() => homeRow("RUSH1"));
    const n = homeCells("RUSH1");
    ok(`${who}: Home's New list has no NaN`, !!homeRow("RUSH1") && !/NaN/.test(text(d.getElementById("homeStageBody"))));
    if (PAYS[role]) ok(`${who}: an unpaid order's total and balance due in dollars (${n[5]}, ${n[6]})`, /^\$/.test(n[5]) && /^\$/.test(n[6]));
    else ok(`${who}: an unpaid order's total and balance due read — (${n[5]}, ${n[6]})`, n[5] === "—" && n[6] === "—");
    ok(`${who}: the rush pill there judges the pay-by date by what's owed`, /PAY-BY PASSED/.test(n[3]));
    await go("#home/run");
    await waitFor(() => homeRow("PAID1"));
    const p1 = homeCells("PAID1");
    if (PAYS[role]) ok(`${who}: the paid order: its total in dollars and Paid (${p1[5]}, ${p1[6]})`, /^\$60(\.00)?$/.test(p1[5]) && p1[6] === "Paid");
    else ok(`${who}: the paid order: — for its total and Paid (${p1[5]}, ${p1[6]})`, p1[5] === "—" && p1[6] === "Paid");
    ok(`${who}: …a paid rush is not late`, !/PASSED/.test(p1[3]));
  }

  console.log("\n=== 10. The open orders list (Home's All open orders) ===");
  for (const role of ["production", "floorlead", "staff", "admin"]) {
    asPage(role);
    const who = ROLE_NAMES[role];
    const panel = d.createElement("div"); d.getElementById("app").innerHTML = ""; d.getElementById("app").appendChild(panel);
    w.renderPickerOrgButtons(panel);
    await waitFor(() => d.querySelector('#dashBody .dash-row[data-order="PAID1"]'));
    const summary = text(d.querySelector("#dashBody > div"));
    const cells = (id) => { const tr = d.querySelector(`#dashBody .dash-row[data-order="${id}"]`); return tr ? [...tr.children].map(text) : []; };
    const r1 = cells("RUSH1"), p1 = cells("PAID1");
    ok(`${who}: the open orders list has no NaN`, r1.length > 0 && !/NaN/.test(text(d.getElementById("dashBody"))));
    if (PAYS[role]) {
      ok(`${who}: its summary adds up the balance due (${summary})`, /\$[\d,.]+ balance due/.test(summary));
      ok(`${who}: the rush order's total and balance due in dollars, the paid one Paid (${r1[5]}, ${r1[6]}, ${p1[6]})`, /^\$/.test(r1[5]) && /^\$/.test(r1[6]) && p1[6] === "Paid");
    } else {
      ok(`${who}: its summary counts orders and shops only (${summary})`, !/balance due|\$/.test(summary) && /open orders/.test(summary) && /Example Club/.test(summary));
      ok(`${who}: — for the rush order's total and balance due, Paid for the paid one (${r1[5]}, ${r1[6]}, ${p1[6]})`, r1[5] === "—" && r1[6] === "—" && p1[5] === "—" && p1[6] === "Paid");
    }
  }

  console.log("\n=== 11. Copy as spreadsheet text ===");
  for (const role of ["production", "floorlead", "admin"]) {
    asPage(role);
    const who = ROLE_NAMES[role];
    w.eval("window._ordersCache = {};");
    await go("#orders/club");
    await waitFor(() => row("RUSH1"));
    let out = "";
    try { w.exportCsv("club"); out = d.getElementById("exportBox") ? d.getElementById("exportBox").value : ""; } catch (e) { out = "threw " + e.message; }
    const lines = out.trim().split("\n").map(l => l.split("\t")), head = lines[0] || [];
    const col = (cells, name) => cells[head.indexOf(name)];
    const lineOf = (id, item) => lines.find(c => c[3] === id && (!item || c[4] === item)) || [];
    const r1 = lineOf("RUSH1"), r3 = lineOf("RUSH3"), vis = lineOf("CXL1", "Visor");
    ok(`${who}: the text is made (${lines.length - 1} lines), with no NaN`, lines.length > 6 && !/threw|NaN/.test(out));
    if (PAYS[role]) {
      ok(`${who}: the rush order's line total, tax and net, order total and rush fee`, col(r1, "Line Total") === "60.00" && col(r1, "Line Tax") === "0.00" && col(r1, "Line Net") === "60.00" &&
        Number(col(r1, "Order Total")) > 0 && col(r1, "Rush Fee") === "15.00");
      ok(`${who}: the refunded line's refund amount`, col(vis, "Refund Amount") === "20.00");
    } else {
      ok(`${who}: the rush order's line total, tax and net, order total and rush fee are left blank`, ["Line Total", "Line Tax", "Line Net", "Order Total", "Rush Fee"].every(k => col(r1, k) === ""));
      ok(`${who}: the refunded line keeps its refund date, not the amount`, col(vis, "Refund Amount") === "" && col(vis, "Refund Date") === "11/19/2026");
    }
    ok(`${who}: a rush fee to follow says so`, col(r3, "Rush Fee") === "to follow");
    ok(`${who}: the work is all there (qty, paid, item)`, col(r1, "Qty") === "3" && col(r1, "Paid") === "N" && col(r1, "Item") === "Cap");
  }

  console.log("\n=== 12. The rush pill and the Net 30 tag: late only while money is owed ===");
  asPage("production");
  const pillOf = (o) => text((() => { const x = d.createElement("div"); x.innerHTML = w.rushPill_(Object.assign({ rushRequested: true, dueDate: "2026-12-04" }, o)); return x; })());
  const lateCls = (o) => /rush-pill-late/.test(w.rushPill_(Object.assign({ rushRequested: true }, o)));
  ok("pay by Nov 29, sent no amounts, owes: yes → PAY-BY PASSED", /PAY-BY PASSED/.test(pillOf({ rushPayBy: "2026-11-29", owes: true })) && lateCls({ rushPayBy: "2026-11-29", owes: true }));
  ok("pay by Nov 29, owes: no (and not marked paid) → not passed", !/PASSED/.test(pillOf({ rushPayBy: "2026-11-29", owes: false })) && !lateCls({ rushPayBy: "2026-11-29", owes: false }));
  ok("pay by Nov 29, no owes field at all → not passed", !lateCls({ rushPayBy: "2026-11-29" }));
  ok("pay by Nov 30 (today in Chicago, already Dec 1 in UTC), owes: yes → not passed", !lateCls({ rushPayBy: "2026-11-30", owes: true }));
  ok("with amounts, the balance due decides: $10 due → passed, even with owes: no", lateCls({ rushPayBy: "2026-11-29", balanceDue: 10, owes: false }));
  ok("…$0 due → not passed, even with owes: yes", !lateCls({ rushPayBy: "2026-11-29", balanceDue: 0, owes: true }));
  ok("no fee sent → the pill names no fee", !/fee|\$/.test(pillOf({ rushPayBy: "2026-11-30", owes: true })));
  ok("a $0 fee sent → no fee", /no fee/.test(pillOf({ rushFee: 0 })));
  ok("a $15 fee sent → $15.00", /\$15\.00/.test(pillOf({ rushFee: 15 })));
  ok("a fee to follow → fee to follow, with or without amounts", /fee to follow/.test(pillOf({ rushFeePending: true })) && /fee to follow/.test(pillOf({ rushFeePending: true, rushFee: 0 })));
  const tagOf = (o) => { const h = w.net30Tag_(Object.assign({ orgId: "club", net30: true, poNumber: "PO-1001", poStatus: "accepted" }, o)); const x = d.createElement("div"); x.innerHTML = h; return { text: text(x), late: /n30-tag-late/.test(h) }; };
  let g = tagOf({ termsDueDate: "2026-11-29", owes: true });
  ok(`Net 30 due Nov 29, owes: yes → was due, marked late (${g.text})`, /was due Nov 29/.test(g.text) && g.late);
  g = tagOf({ termsDueDate: "2026-11-29", owes: false });
  ok(`…owes: no → due, not late (${g.text})`, /due Nov 29/.test(g.text) && !/was due/.test(g.text) && !g.late);
  g = tagOf({ termsDueDate: "2026-11-30", owes: true });
  ok(`…due Nov 30, today in Chicago → not late yet (${g.text})`, /due Nov 30/.test(g.text) && !/was due/.test(g.text) && !g.late);
  g = tagOf({ termsDueDate: "", owes: true });
  ok(`…no due date yet and owes: yes → due date to come (${g.text})`, /due date to come/.test(g.text));
  g = tagOf({ termsDueDate: "", owes: false });
  ok(`…no due date and owes: no → the PO alone (${g.text})`, !/due/.test(g.text) && /PO-1001/.test(g.text));
  g = tagOf({ termsDueDate: "2026-11-29", balanceDue: 25, owes: false });
  ok(`…with amounts, $25 due decides: was due (${g.text})`, /was due/.test(g.text) && g.late);
  g = tagOf({ termsDueDate: "", balanceDue: 0, owes: true });
  ok(`…$0 due decides over owes: no due date to come (${g.text})`, !/due date to come/.test(g.text));

  finished = true;
  w.close();
  process.exit();

  process.exit();
})().catch(e => { console.error(e); ok("the test ran without crashing", false); finished = true; process.exit(); });
