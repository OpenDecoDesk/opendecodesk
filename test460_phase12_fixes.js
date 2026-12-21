process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// Phase 12 fixes (the Orders board): the real orders.js / db.js / board.js on sql.js, the real admin.js and board scripts
// in jsdom with fetch routed to that orders.js. Invented shops, orders and people only.
//   1. Order money only for a role with orders.payments Read: getOrders, getOrdersByIds, getOrdersAllShops, getOpenOrders,
//      getBoardOrders and a step change's answer send Production no amounts (line and order totals, payments, discount,
//      tax, rush fee, balance), keep the work (items, qty, dates, steps, the shipping rate) and say `owes` yes/no. The
//      list, its phone cards, Home's lists and the CSV show "—" / nothing, never $NaN or $0.
//   2. getOrdersByIds and getBoardOrders send the shops' pay on delivery and Net 30 rules, so the board's menu offers
//      "Pay on delivery" and "Net 30…" without the Orders list having been opened.
//   3. Open in Run order from the board opens the Run order on that one order ("Showing order X · Show all").
//   4. Home's order tiles have an "on the board" link (#orders/board?home=<stage>) that opens the board on the first
//      column holding that tile's orders.
//   5. schema.sql builds a new database again: wrangler's splitter read everything after a "CASE … END)" as one statement,
//      too long for D1 once the board's views were added.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(20); } return !!f(); };

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\nreturn { insertOrder, createProduct };")();
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => globalThis.__actor || 'someone@example.test';\n" + roles.adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(ordersSource()) + "\nreturn onRequestPost;")();
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString();

// What a role without orders.payments Read must never be sent.
const ORDER_MONEY = ["subtotal", "itemsSubtotal", "total", "effectiveTotal", "amountReceived", "refundedAmount", "netReceived", "processorFees",
  "balanceDue", "payments", "discountAmount", "discountTax", "salesTax", "netSales", "rushFee", "rushFeeTax", "fundraiserRaised"];
const LINE_MONEY = ["unitPrice", "personalizationFee", "lineTotal", "tax", "netAmount", "refundAmount", "fundraiserCents", "fundraiser"];
const moneyIn = (o) => ORDER_MONEY.filter(k => k in o).concat((o.items || []).flatMap(it => LINE_MONEY.filter(k => k in it).map(k => "items." + k)));

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES
    ('acme','acme','Example Club','t','t','{"card":true}'), ('rec','rec','Rec League','t','t','{"card":true,"onDelivery":false,"net30":false}');`);
  // Pay on delivery and Net 30 allowed for every shop (Rec League turns both off for itself).
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", [JSON.stringify({ card: true, onDelivery: true, net30: true })]);
  await lib.createProduct(d1, "acme", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  await lib.createProduct(d1, "rec", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const add = (id, org, days, extra = {}) => lib.insertOrder(d1, Object.assign({ orderId: id, orgId: org, customerName: "Customer " + id, contact: id.toLowerCase() + "@example.com",
    placedAt: daysAgo(days), shippingAddress: { name: "A", line1: "1 Main St", city: "Town", state: "OH", zip: "44000" } }, extra),
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }]);
  const set = (id, cols) => d1._raw.run(`UPDATE orders SET paid = 1, ${cols.map(c => c + " = ?").join(", ")} WHERE orderId = ?`, [...cols.map(() => daysAgo(1)), id]);
  await add("NEW1", "acme", 30);
  await add("REC1", "rec", 29);
  await add("RUN1", "acme", 20); set("RUN1", ["digitizingCompleteAt", "blankOrderedAt", "blankReceivedAt"]);
  await add("RUN2", "acme", 19); set("RUN2", ["digitizingCompleteAt", "blankOrderedAt", "blankReceivedAt"]);
  d1._raw.run("UPDATE order_items SET blankOrderedAt = ?, blankReceivedAt = ? WHERE orderId IN ('RUN1','RUN2')", [daysAgo(1), daysAgo(1)]);
  await add("QA1", "acme", 15); set("QA1", ["digitizingCompleteAt", "blankOrderedAt", "blankReceivedAt", "manufacturedAt"]);
  await add("RUSH1", "acme", 3, { dueDate: daysAgo(-5).slice(0, 10) });
  d1._raw.run("UPDATE orders SET rushRequested = 1, rushFeeCents = 1500, discountCents = 500, shippingCostCents = 899, shippingMethod = 'Ground' WHERE orderId = 'RUSH1'");
  d1._raw.run("INSERT INTO order_payments (orderId, amountCents, method, kind, receivedAt, note) VALUES ('RUSH1', 1000, 'cash', 'payment', ?, 'Deposit')", [daysAgo(2)]);

  const call = async (body) => {
    const x = await api({ env: { DB: d1 }, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    return { status: x.status, text, body: JSON.parse(text) };
  };

  console.log("=== 1. Order money only with orders.payments Read, on the server ===");
  for (const role of ["admin", "manager", "staff", "production"]) {
    globalThis.__role = role;
    const money = role !== "production";
    const answers = {
      getOrders: (await call({ action: "getOrders", org: "acme" })).body.orders || [],
      getOrdersByIds: (await call({ action: "getOrdersByIds", org: "acme", orderIds: ["RUSH1", "NEW1"] })).body.orders || [],
      getOrdersAllShops: ((await call({ action: "getOrdersAllShops" })).body.shops || []).flatMap(s => s.orders),
      getOpenOrders: (await call({ action: "getOpenOrders" })).body.orders || [],
      "getOpenOrders (one tile)": (await call({ action: "getOpenOrders", stage: "run" })).body.orders || [],
    };
    for (const [name, list] of Object.entries(answers)) {
      if (money) ok(`${role}: ${name} sends the order money (the rush order's lines, total and balance due)`,
        list.length > 0 && list.every(o => moneyIn(o).length > 0) && (name === "getOpenOrders (one tile)" || list.some(o => o.orderId === "RUSH1" && o.items[0].lineTotal === 60 && o.balanceDue > 0 && o.discountAmount === 5 && o.rushFee === 15)));
      else ok(`${role}: ${name} sends no order money at all (${list.flatMap(moneyIn).slice(0, 4).join(", ") || "none"})`, list.length > 0 && list.every(o => moneyIn(o).length === 0));
    }
    const rush = answers.getOrders.find(o => o.orderId === "RUSH1"), fresh = answers.getOrders.find(o => o.orderId === "RUN1");
    ok(`${role}: the work stays — items, qty, dates, steps, the shipping rate and the rush`, rush && rush.items.length === 1 && rush.items[0].qty === 3 && rush.items[0].name === "Cap" &&
      !!rush.placedAt && rush.dueDate && rush.rushRequested === true && rush.shippingCost === 8.99 && fresh && !!fresh.blankReceivedAt && !!fresh.digitizingCompleteAt);
    ok(`${role}: ${money ? "no `owes` added (the amounts are there)" : "`owes` says money is still owed, yes or no"}`,
      money ? !("owes" in rush) : rush.owes === true && answers.getOrders.every(o => typeof o.owes === "boolean"));
    const board = (await call({ action: "getBoardOrders" })).body;
    ok(`${role}: getBoardOrders money ${money}`, board.money === money && board.orders.length > 0 && board.orders.every(o => ("total" in o) === money && ("balanceDue" in o) === money));
  }
  globalThis.__role = "production";
  globalThis.__actor = "pat@example.test";
  let r = await call({ action: "setFulfillmentStage", org: "acme", orderId: "QA1", stage: "qaPacked" });
  r = r.status === 200 ? await call({ action: "undoFulfillmentStage", org: "acme", orderId: "QA1", stage: "qaPacked" }) : r;
  ok("production: an order action's answer (the row the page redraws: Undo here) has no money either", r.status === 200 && r.body.order && r.body.order.orderId === "QA1" &&
    moneyIn(r.body.order).length === 0 && !r.body.order.qaPackedAt && r.body.order.items.length === 1);

  console.log("\n=== 2. The shops' pay on delivery and Net 30 rules come with getOrdersByIds and getBoardOrders ===");
  globalThis.__role = "admin";
  r = await call({ action: "getOrdersByIds", org: "acme", orderIds: ["NEW1"] });
  ok("getOrdersByIds: the shop's pay on delivery rule", r.body.payOnDelivery && r.body.payOnDelivery.allowed === true && r.body.payOnDelivery.localSaleOnly === false);
  ok("getOrdersByIds: the shop's Net 30 rule with its default days", r.body.net30 && r.body.net30.allowed === true && Number(r.body.net30.defaultDays) > 0);
  r = await call({ action: "getOrdersByIds", org: "rec", orderIds: ["REC1"] });
  ok("getOrdersByIds: a shop that turned both off says so", r.body.payOnDelivery && r.body.payOnDelivery.allowed === false && r.body.net30 && r.body.net30.allowed === false);
  r = await call({ action: "getBoardOrders" });
  ok("getBoardOrders: rules for each shop on the cards", r.body.rules && r.body.rules.acme && r.body.rules.acme.payOnDelivery.allowed === true && r.body.rules.acme.net30.allowed === true &&
    r.body.rules.rec && r.body.rules.rec.payOnDelivery.allowed === false && r.body.rules.rec.net30.allowed === false);
  globalThis.__role = "production";
  r = await call({ action: "getBoardOrders" });
  ok("getBoardOrders: the rules for Production too (the menu decides by role)", r.body.rules && r.body.rules.acme && r.body.rules.acme.payOnDelivery.allowed === true);

  // ---- The page --------------------------------------------------------------------------------------------------
  const sent = [];
  class Loader extends ResourceLoader {
    fetch(url) { const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (!u.includes("/api/orders")) return reply(200, { status: "ok", prefs: {} });
        sent.push(b);
        const x = await call(b);
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const as = (role) => { globalThis.__role = role; w.eval(roles.asRole(role, { id: 1, name: "Tester " + role })); };
  const go = async (hash) => { w.location.hash = hash; await pause(5); await w.adminRoute(); await pause(120); };
  // As a person's click does it: the address changes and the page's hashchange listener routes, once.
  const follow = async (hash) => { w.location.hash = hash; await pause(300); };
  const card = (id) => d.querySelector(`[data-board-card][data-order="${id}"]`);
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "acme", name: "Example Club" }, { orgId: "rec", name: "Rec League" }]) + ";");
  w.adminSetWorkingShop_("all");   // the menu bar's Shop picker on All shops: the board shows every shop

  console.log("\n=== 1. …and in the browser: no amounts, no $NaN, no $0 for Production ===");
  as("production");
  await go("#orders/acme");
  await waitFor(() => d.querySelector('tr[data-order="RUSH1"]'));
  const rows = [...d.querySelectorAll('tr[data-order]')];
  const listText = rows.map(text).join(" ");
  ok("Production's Orders list is drawn", rows.length >= 4);
  ok("…with no NaN anywhere on the page", !/NaN/.test(text(d.getElementById("app"))));
  ok("…its Line Total cells read —, never a price", !/\$60\.00|\$0\.00/.test(listText));
  ok("…and no Payment totals for it", !/Payment totals/.test(text(d.getElementById("app"))));
  ok("…the rush pill names no fee it wasn't sent (not \"no fee\")", !/no fee/.test(text(d.querySelector('tr[data-order="RUSH1"]'))) && /RUSH/.test(text(d.querySelector('tr[data-order="RUSH1"]'))));
  ok("…the shipping rate still shows (Edit shipping needs it)", /\$8\.99/.test(text(d.querySelector('tr[data-order="RUSH1"]'))));
  const cardHtml = w.orderCardHtml_(w._ordersCache.acme.find(o => o.orderId === "RUSH1"), { orgId: "acme", name: "Example Club" }, null, false);
  ok("…a phone's order card has no prices and no $NaN", !/NaN|\$60|\$0\.00/.test(cardHtml.replace(/<[^>]+>/g, " ")) && /Cap/.test(cardHtml));
  let copied = "";
  w.eval("void 0");
  const csvBox = () => d.getElementById("exportBox");
  try { w.exportCsv("acme"); copied = csvBox() ? csvBox().value : ""; } catch (e) { copied = "threw: " + e.message; }
  ok("…Copy as spreadsheet text works, leaving the amounts out", !/threw|NaN/.test(copied) && /RUSH1/.test(copied) && !/\t60\.00\t/.test(copied));
  await go("#home/run");
  await waitFor(() => d.querySelector('.dash-row[data-order="RUN1"]'));
  const homeRow = text(d.querySelector('.dash-row[data-order="RUN1"]'));
  ok("Home's list for Production: — for the total, no $0 and no \"Paid\" made up", !!homeRow && !/\$/.test(homeRow) && /—/.test(homeRow));
  as("admin");
  await go("#orders/acme");
  await waitFor(() => d.querySelector('tr[data-order="RUSH1"]'));
  ok("Admin's Orders list still shows the line totals and balance due", /\$60\.00/.test(text(d.querySelector('tr[data-order="RUSH1"]'))) && /Payment totals/.test(text(d.getElementById("app"))));

  console.log("\n=== 2. The board's menu offers Pay on delivery and Net 30… without the Orders list ===");
  w.eval("window._ordersPod = {}; window._ordersNet30 = {}; window._ordersCache = {};");
  as("admin");
  w.adminSetWorkingShop_("all");   // the Orders list above made its shop the menu bar's
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  const menuOf = async (id) => {
    const m0 = d.querySelector(".bd-menu"); if (m0) m0.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    card(id).querySelector("[data-board-more]").click();
    await waitFor(() => d.querySelector(".bd-menu [data-admin-action]"), 3000);
    const m = d.querySelector(".bd-menu");
    const html = m ? m.innerHTML : "";
    if (m) m.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await pause(20);
    return html;
  };
  let html = await menuOf("NEW1");
  ok("an unpaid order of a shop that allows them: Pay on delivery on the menu", /data-admin-action="setPayOnDelivery_"/.test(html));
  ok("…and Net 30…", /data-admin-action="showOrderTerms_"/.test(html));
  html = await menuOf("REC1");
  ok("a shop that turned them off: neither", !!html && !/setPayOnDelivery_/.test(html) && !/showOrderTerms_/.test(html));

  console.log("\n=== 3. Open in Run order shows just that order ===");
  w.__board.openInRunOrder("acme", "RUN1");
  await waitFor(() => d.querySelector("#roBody [data-ro-order]") || /Showing order/.test(text(d.querySelector("#roBar"))), 4000);
  await pause(100);
  const shownOrders = [...new Set([...d.querySelectorAll("#roBody [data-ro-order]")].map(el => el.dataset.roOrder))];
  ok("the Run order says which order it shows, with Show all", /Showing order RUN1/.test(text(d.querySelector("#roBar"))) && !!d.getElementById("roScanAll"));
  ok("…only that order's cards (" + shownOrders.join(", ") + ")", shownOrders.length === 1 && shownOrders[0] === "RUN1");
  d.getElementById("roScanAll") && d.getElementById("roScanAll").click();
  await pause(50);
  ok("Show all brings the other orders back", [...d.querySelectorAll("#roBody [data-ro-order]")].some(el => el.dataset.roOrder === "RUN2"));
  await go("#runorder");
  await pause(100);
  ok("opened again from the menu, the Run order shows every order", !/Showing order/.test(text(d.querySelector("#roBar"))));

  console.log("\n=== 4. Home's tiles link to the board ===");
  await go("#home");
  await waitFor(() => d.querySelector("#homeStages"));
  const links = [...d.querySelectorAll("#homeStages .home-board-link")];
  ok("each Home order tile has an \"on the board\" link (" + links.length + ")", links.length === 6 && links.every(a => text(a) === "on the board"));
  ok("…to #orders/board?home=<its stage>", links.map(a => a.getAttribute("href")).join(" ") === "#orders/board?home=new #orders/board?home=paid #orders/board?home=blanks #orders/board?home=run #orders/board?home=qa #orders/board?home=ship");
  ok("the tiles themselves still open Home's lists", d.querySelectorAll("#homeStages .home-tile").length === 6 && d.querySelector('#homeStages .home-tile[data-stage="run"]').getAttribute("href") === "#home/run");
  const focused = () => [...d.querySelectorAll(".bd-col-focus")].map(el => el.dataset.boardColHead || el.dataset.boardCol);
  await follow("#orders/board?home=run");
  await waitFor(() => focused().length, 3000);
  ok("#orders/board?home=run opens the board on Ready to run (" + focused().join(",") + ")", !!d.querySelector("#boardPage") && focused().join(",") === "ready");
  await follow("#orders/board?home=paid");
  await waitFor(() => focused().length, 3000);
  ok("?home=paid: the Design column, the first holding Home's Paid orders (" + focused().join(",") + ")", focused().join(",") === "design");
  as("production");
  await follow("#orders/board?home=qa");
  await waitFor(() => focused().length, 3000);
  ok("Production's own view: ?home=qa marks its Made column (" + focused().join(",") + ")", focused().length === 1 && w.__board.columns().find(c => c.key === focused()[0]).steps.includes("made"));
  await go("#orders/board");
  await pause(100);
  ok("the plain board address marks no column", focused().length === 0);

  console.log("\n=== 5. A new database builds (wrangler d1 execute --file splits schema.sql into its statements) ===");
  // Wrangler's splitter ends a CASE only at "END" then a space or ";": "END)" made it read the rest of schema.sql as one
  // statement, which grew past D1's limit with the board's views (SQLITE_TOOBIG on every new install and e2e run).
  const schema = read("schema.sql").replace(/--[^\n]*/g, "");
  ok("schema.sql: every CASE … END is followed by a space or ;", (schema.match(/\bCASE\b/gi) || []).length > 0 && !/\bEND\)/.test(schema));

  finished = true;
  w.close();
  process.exit();
})().catch(e => { console.error(e); ok("the test ran without crashing", false); finished = true; process.exit(); });
