process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// Phase 12 (the Orders board): the parts of public/admin.js and public/admin-board-views.js the other board tests leave
// unrun. The real orders.js / db.js / board.js on sql.js; the real admin.js and board scripts in jsdom, with fetch routed
// to that orders.js. Invented shops, orders and people only; fixed dates, the business on Chicago time.
//   1. The board's address: its scripts failing to load, the address changing while they load (no board drawn over the
//      next page), a view name that isn't an id, and the page script fetched only once.
//   2. Home's tiles without the board; Home's open orders with one order and nothing owed.
//   3. The Orders list's money line with one order and nothing owed (one shop, All shops, after a payment), the
//      Money cell of an order with nothing received, and the CSV's totals when the server sent none.
//   4. The board's menu items: Pulled from stock, Mark picked up, a label with no tracking number.
//   5. While the board is on screen, the list's redraws go to the board (and a board that can't say falls back).
//   6. Send design proof… and Add tracking… for one order from the board's menu; the bulk bar's ticks.
//   7. A step someone else set meanwhile (409 already_done with no words) goes to the board, not an error toast.
//   8. The Payments window opened on one part.
//   9. Board views… from Users → Roles with no role, and when the window can't open; the audit log's board lines.
//  10. The views window with odd answers from the server, a new view's column key, an answer without the view, a
//      window closed while saving, and the guards on its listeners.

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
  "const adminActor = () => globalThis.__actor || 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(ordersSource()) + "\nreturn onRequestPost;")();

// Fixed dates (UTC ISO), at the edges of a Chicago day: 00:10 and 23:50 Central.
const PLACED = "2026-11-02T06:10:00.000Z", LATE = "2026-11-03T05:50:00.000Z", STEP = "2026-11-04T15:00:00.000Z";

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES
    ('acme','acme','Example Club','t','t','{"card":true}'),
    ('solo','solo','Example School District','t','t','{"card":true}');`);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('timeZone', ?)", [JSON.stringify("America/Chicago")]);
  for (const org of ["acme", "solo"]) {
    await lib.createProduct(d1, org, { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
    await lib.createProduct(d1, org, { productId: "tee", type: "tshirt", name: "Tee", pricingMode: "flat", flatPrice: 15, visible: true });
  }
  const add = (id, org, extra = {}, items) => lib.insertOrder(d1, Object.assign({ orderId: id, orgId: org, customerName: "Pat Example", contact: "pat@example.com",
    placedAt: PLACED, shippingAddress: { name: "Pat Example", line1: "1 Main St", city: "Town", state: "OH", zip: "44000" } }, extra),
    items || [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }, { productId: "tee", name: "Tee", type: "tshirt", size: "L", qty: 2, unitPrice: 15 }]);
  const set = (id, sql, args = []) => d1._raw.run(`UPDATE orders SET ${sql} WHERE orderId = ?`, [...args, id]);
  const ready = (id) => { set(id, "paid = 1, digitizingCompleteAt = ?, blankOrderedAt = ?, blankReceivedAt = ?", [STEP, STEP, STEP]); d1._raw.run("UPDATE order_items SET blankOrderedAt = ?, blankReceivedAt = ? WHERE orderId = ?", [STEP, STEP, id]); };
  await add("NEW1", "acme");
  await add("RUN1", "acme"); ready("RUN1");
  await add("SHIP1", "acme", { placedAt: LATE }); ready("SHIP1"); set("SHIP1", "manufacturedAt = ?, qaPackedAt = ?", [STEP, STEP]);
  await add("SOLO1", "solo", {}, [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }]);

  const call = async (body) => {
    const x = await api({ env: { DB: d1 }, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    return { status: x.status, text, body: JSON.parse(text) };
  };
  const asServer = async (role, body) => { const was = globalThis.__role; globalThis.__role = role; try { return await call(body); } finally { globalThis.__role = was; } };
  // SOLO1 paid in full through the ledger (Mark as paid), so it owes nothing.
  const paid = await asServer("admin", { action: "markPaidManual", org: "solo", orderId: "SOLO1" });
  ok("the one order of Example School District is paid in full through the ledger", paid.status === 200 && paid.body.status === "ok");

  // ---- The page --------------------------------------------------------------------------------------------------
  let sent = [], hook = null, failMoves = false, delayMoves = 0;
  const loads = {};
  class Loader extends ResourceLoader {
    fetch(url) {
      const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1];
      if (n) loads[n] = (loads[n] || 0) + 1;
      if (n === "admin-board-moves.js" && failMoves) return Promise.reject(new Error("offline"));
      const body = Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : "");
      if (n === "admin-board-moves.js" && delayMoves) return pause(delayMoves).then(() => body);
      return Promise.resolve(body);
    }
  }
  const pageErrors = [];
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script|offline/.test(e.message)) { pageErrors.push(e.message); console.error(e); } });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (!u.includes("/api/orders")) return reply(200, { status: "ok", prefs: {} });
        sent.push(b);
        if (hook) { const h = await hook(b); if (h) return reply(h.status, h.body); }
        const x = await call(b);
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const as = (role) => { globalThis.__role = role; w.eval(roles.asRole(role, { id: 1, name: "Tester " + role })); };
  const go = async (hash) => { if (/^#orders\/board/.test(hash)) w.adminSetWorkingShop_("all"); w.location.hash = hash; await pause(5); await w.adminRoute(); await pause(120); };
  const card = (id) => d.querySelector(`[data-board-card][data-order="${id}"]`);
  const menu = () => d.querySelector(".bd-menu:not([data-parent-index])");
  const key = (el, k) => el.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  const escape = async () => { for (let i = 0; i < 4 && d.querySelector(".bd-menu"); i++) { key(d.querySelector(".bd-menu"), "Escape"); await pause(10); } };
  const openMore = async (id) => {
    await escape(); await pause(750);   // two opens of one order within 0.7 s count as one
    card(id).querySelector("[data-board-more]").click();
    await waitFor(() => menu() && !/Loading/.test(text(menu())), 3000);
    return menu();
  };
  const toasts = [];
  await pause(100);
  await w.loadAdminScript();
  const realToast = w.showToast;
  w.showToast = (m, err) => { toasts.push([String(m), !!err]); return realToast(m, err); };
  const lastToast = () => toasts.length ? toasts[toasts.length - 1] : ["", false];
  autoConfirm(w, () => true);
  w.eval('adminKey = "cookie"; adminTimeZone = "America/Chicago";');
  const ORGS = [{ orgId: "acme", name: "Example Club" }, { orgId: "solo", name: "Example School District" }];
  const setOrgs = (list) => { w.eval("adminOrgs = " + (list === undefined ? "undefined" : JSON.stringify(list)) + ";"); if (list) w.adminSetWorkingShop_("all"); };   // the menu bar's shop on All shops: the board shows every shop
  w._ordersFilter = { from: "2026-10-01", to: "2026-12-31" }; w._ordersFilterAuto_ = { from: null, to: null };
  const sentOf = (action) => sent.filter(b => b.action === action);

  console.log("=== 1. The board's address ===");
  as("admin");
  setOrgs([]);
  const toggle = d.createElement("div"); toggle.innerHTML = w.ordersViewToggle_("board");
  ok("before any shop is known, the List | Board switch's List goes to All shops (#orders/all)", toggle.querySelector("a").getAttribute("href") === "#orders/all" &&
    toggle.querySelectorAll("a")[1].classList.contains("ord-view-on"));
  setOrgs(ORGS);
  failMoves = true;
  await go("#orders/board");
  ok("the board's scripts can't load: the page says so, and no board is drawn",
    /Couldn't load the Orders board\. Check your connection and reload the page\./.test(text(d.getElementById("app"))) && !d.getElementById("bdView"));
  // (The address change and the page's own call each try: the moves script is asked for again after a failure.)
  const movesTries = loads["admin-board-moves.js"];
  ok("…the page script loaded, its moves script didn't", loads["admin-board.js"] === 1 && movesTries >= 1);
  failMoves = false; delayMoves = 300;
  w.location.hash = "#orders/board";
  const slow = w.adminRoute();
  await pause(40);
  w.location.hash = "#home";
  await pause(5); await w.adminRoute();
  await slow; await pause(450);
  ok("the address moved on to Home while the board's scripts were loading: Home stays, no board is drawn over it",
    !d.getElementById("bdView") && !!d.querySelector("#app .home-tile") && w.location.hash === "#home");
  ok("…and the page script already on the page isn't fetched again (only the moves script is)", loads["admin-board.js"] === 1 && loads["admin-board-moves.js"] === movesTries + 1);
  delayMoves = 0; toasts.length = 0;
  await go("#orders/board/not%20a%20view");
  await waitFor(() => card("NEW1"));
  const viewSel = d.getElementById("bdView");
  ok("#orders/board/<a name that isn't an id>: the board opens on the role's own view (All steps), with no warning",
    !!viewSel && viewSel.selectedOptions[0].textContent === "All steps" && !!card("NEW1") && !toasts.some(t => /isn't one of yours/.test(t[0])));
  ok("…and the board's scripts are still fetched once each since they loaded", loads["admin-board.js"] === 1 && loads["admin-board-moves.js"] === movesTries + 1);

  console.log("\n=== 2. Home ===");
  const tile = { key: "paid", label: "Paid", hint: "Design or blanks to do" };
  const tileBox = d.createElement("div"); tileBox.innerHTML = w.homeTileHtml_(tile);
  ok("a role with the board: a Home tile has its \"on the board\" link to #orders/board?home=paid",
    !!tileBox.querySelector(".home-board-link") && tileBox.querySelector(".home-board-link").getAttribute("href") === "#orders/board?home=paid");
  w.eval('adminPerms["orders.details"] = "none";');
  tileBox.innerHTML = w.homeTileHtml_(tile);
  ok("a role that can't read order details (no board): the plain tile, no \"on the board\" link",
    !tileBox.querySelector(".home-board-link") && tileBox.firstElementChild.classList.contains("home-tile") && text(tileBox) === "Paid…Design or blanks to do");
  as("admin");
  const dash = d.createElement("div"); dash.id = "dashBody"; d.getElementById("app").appendChild(dash);
  hook = async (b) => { if (b.action !== "getOpenOrders") return null; const x = await call(b); x.body.orders = x.body.orders.filter(o => o.orderId === "SOLO1"); return x; };
  w._dashFilter = "";
  await w.loadOpenOrdersDashboard_();
  hook = null;
  const dashHead = dash.querySelector("div");
  ok("Home's open orders, one order paid in full: \"1 open order · $0.00 balance due\", the balance not in red (" + text(dashHead) + ")",
    /^1 open order · \$0\.00 balance due · Example School District: 1$/.test(text(dashHead)) && dashHead.querySelector("strong:nth-of-type(2)").style.color === "inherit");
  dash.remove();

  console.log("\n=== 3. The Orders list's money line, balance cell and CSV ===");
  await go("#orders/solo");
  await waitFor(() => d.querySelector('tr[data-order="SOLO1"]'));
  const bar = () => d.getElementById("ordSummaryBar");
  ok("one shop's list with one order paid in full: \"1 order · $40.00 active total · $0.00 balance due\" (" + text(bar()) + ")",
    text(bar()) === "1 order · $40.00 active total · $0.00 balance due");
  ok("…the balance due not in red", bar().querySelectorAll("strong")[2].style.color === "var(--ink-soft)");
  bar().textContent = "";
  w._refreshOrderFinancials();
  ok("…redrawn after a payment the same way: 1 order (no plural), $0.00 balance due", text(bar()) === "1 order · $40.00 active total · $0.00 balance due");
  const soloOrder = w._ordersCache.solo.find(o => o.orderId === "SOLO1");
  setOrgs([ORGS[1]]);
  const allLine = d.createElement("div"); allLine.innerHTML = w.allShopsSummaryHtml_([soloOrder]);
  ok("All shops, one shop with one order: \"1 order across 1 shop\" (" + text(allLine) + ")", text(allLine) === "1 order across 1 shop · $40.00 active total · $0.00 balance due");
  setOrgs(ORGS);
  // The Money cell (data-balance-td): an amount still owed is "$X due" (.ot-due); paid off, "Settled". The row is redrawn
  // whole from the cache, so (as the payment windows do) the cache takes the change first, and the cell is looked up
  // again after each update.
  const soloSaved = JSON.parse(JSON.stringify(soloOrder));
  w.updateOrderCache("solo", "SOLO1", { balanceDue: 0, amountReceived: 0 });
  w.updateOrderTableRow("solo", "SOLO1", soloOrder);
  const balTd = () => d.querySelector('tr[data-order="SOLO1"] td[data-balance-td]');
  const settled = () => [...balTd().querySelectorAll(".ot-dim")].filter(el => text(el) === "Settled").length;
  ok("an order that owes nothing and has nothing received: its Money cell says neither an amount due nor Settled (" + text(balTd()) + ")",
    !!balTd() && !balTd().querySelector(".ot-due") && settled() === 0 && /^\$40\.00/.test(text(balTd().querySelector(".ot-total"))));
  w.updateOrderCache("solo", "SOLO1", { balanceDue: soloSaved.balanceDue, amountReceived: soloSaved.amountReceived });
  w.updateOrderTableRow("solo", "SOLO1", soloOrder);
  ok("…and Settled once something was received (" + text(balTd()) + ")", !balTd().querySelector(".ot-due") && settled() === 1);
  // An order loaded without a net amount on its lines: Line Net is the line total.
  const csvCols = () => d.getElementById("exportBox").value.trim().split("\n").map(l => l.split("\t"));
  const net = soloOrder.items[0].netAmount, eff = soloOrder.effectiveTotal;
  delete soloOrder.items[0].netAmount; delete soloOrder.effectiveTotal;
  w.exportCsv("solo");
  let rows = csvCols();
  ok("CSV: a line without a net amount puts its line total under Line Net (" + rows[1][10] + ")", rows[0][10] === "Line Net" && rows[1][10] === "40.00" && rows[1][8] === "40.00");
  ok("CSV: an order without an effective total shows its total under Order Total (" + rows[1][16] + ")", rows[0][16] === "Order Total" && rows[1][16] === "40.00");
  soloOrder.items[0].netAmount = net; soloOrder.effectiveTotal = eff;
  as("production");
  await go("#orders/solo");
  await waitFor(() => d.querySelector('tr[data-order="SOLO1"]'));
  w.exportCsv("solo");
  rows = csvCols();
  ok("Production's CSV (the server sends it no money): Order Total and the line totals are empty", rows[0][16] === "Order Total" && rows[1][16] === "" && rows[1][8] === "" && rows[1][10] === "" && rows[1][3] === "SOLO1");
  ok("Production's list: no money line at all", text(bar()) === "1 order");

  console.log("\n=== 4. The board's menu items ===");
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("RUN1") && card("SHIP1"));
  const ORG = ORGS[0];
  const full = async (id) => { const row = w.__board.order("acme", id); return w.__boardMoves.ensureFull("acme", id, row && row.fingerprint); };
  const runFull = await full("RUN1"), shipFull = await full("SHIP1");
  const stepLabels = (o) => w.orderActionList_(ORG, o, false).filter(a => a.act === "setOrderStage_").map(a => a.label);
  ok("a Ready to run order: Mark manufactured (" + stepLabels(runFull).join(", ") + ")", stepLabels(runFull).includes("Mark manufactured") && !stepLabels(runFull).includes("Pulled from stock"));
  ok("…all from stock: the same step says Pulled from stock", stepLabels(Object.assign({}, runFull, { allFromStock: true })).includes("Pulled from stock") &&
    !stepLabels(Object.assign({}, runFull, { allFromStock: true })).includes("Mark manufactured"));
  ok("a packed order: Mark delivered (" + stepLabels(shipFull).join(", ") + ")", stepLabels(shipFull).includes("Mark delivered"));
  ok("…a pickup order: the same step says Mark picked up", stepLabels(Object.assign({}, shipFull, { pickup: true })).includes("Mark picked up") &&
    !stepLabels(Object.assign({}, shipFull, { pickup: true })).includes("Mark delivered"));
  const lblParts = w.trackingCellParts_(ORG, Object.assign({}, shipFull, { trackingNumber: "", labels: [{ id: 1, trackingNumber: "", voidedAt: null }] }));
  ok("an order with a label bought but no tracking number: only the Label button (never Ship, which would buy a second)",
    lblParts.length === 1 && /data-admin-action="reprintLabel"/.test(lblParts[0]) && /^<button/.test(lblParts[0]) && !/shipOrder/.test(lblParts.join("")));

  console.log("\n=== 5. While the board is on screen, the list's redraws go to the board ===");
  const realRefresh = w.boardRefreshOrders_;
  const refreshCalls = [];
  w.boardRefreshOrders_ = (...a) => { refreshCalls.push(a); return realRefresh(...a); };
  ok("the board is on screen", w.boardShowing_() === true);
  await w.refreshOrdersInPlace_(ORG);
  ok("a full reload for a shop: the board refreshes (all its orders), the Orders list isn't drawn",
    JSON.stringify(refreshCalls.pop()) === JSON.stringify(["acme", null, null]) && !!d.getElementById("bdView") && !d.querySelector('tr[data-order="NEW1"]'));
  await w.refreshOrdersInPlace_(null);
  ok("…for no shop in particular: the board refreshes everything", JSON.stringify(refreshCalls.pop()) === JSON.stringify([null, null, null]));
  await w.refreshOrderRows_("acme", ["RUN1", "", null, 7]);
  ok("some orders' rows: the board refreshes just those (as text, the empty ones dropped)", JSON.stringify(refreshCalls.pop()) === JSON.stringify(["acme", ["RUN1", "7"], null]));
  await w.refreshOrderRows_("acme");
  ok("…no orders named: an empty list, so the board reloads", JSON.stringify(refreshCalls.pop()) === JSON.stringify(["acme", [], null]) && !!d.getElementById("bdView"));
  set("NEW1", "customerName = 'Robin Example'");
  const fresh = (await asServer("admin", { action: "getOrdersByIds", org: "acme", orderIds: ["NEW1"] })).body.orders[0];
  w._ordersCache = { acme: [{ orderId: "NEW1", customerName: "Pat Example" }] };
  const replaced = await w.replaceOrderRows_("acme", [fresh, null, { orderId: 7 }]);
  await pause(100);
  const rc = refreshCalls.pop();
  ok("the answer for some orders: handed to the board (only those with an order id), and it says it redrew them",
    replaced === true && rc[0] === "acme" && JSON.stringify(rc[1]) === JSON.stringify(["NEW1"]) && rc[2].length === 1 && rc[2][0].orderId === "NEW1");
  ok("…the loaded copy the order handlers read takes the answer", w._ordersCache.acme[0].customerName === "Robin Example");
  ok("…and the board's card shows it", await waitFor(() => /Robin Example/.test(text(card("NEW1")))));
  const cacheWas = w._ordersCache;
  w._ordersCache = undefined;
  ok("no orders loaded on the page at all: the answer still goes to the board", await w.replaceOrderRows_("acme", [fresh]) === true && JSON.stringify(refreshCalls.pop()[1]) === JSON.stringify(["NEW1"]) &&
    w._ordersCache === undefined);
  w._ordersCache = cacheWas;
  ok("an answer with nothing usable: the board refreshes everything", await w.replaceOrderRows_("acme", null) === true && JSON.stringify(refreshCalls.pop()) === JSON.stringify(["acme", null, null]));
  ok("…an empty answer too", await w.replaceOrderRows_("acme", []) === true && JSON.stringify(refreshCalls.pop()) === JSON.stringify(["acme", null, null]));
  const realShowing = w.__board.showing;
  w.__board.showing = () => { throw new Error("gone"); };
  ok("a board that can't say whether it's on screen counts as not showing (the list's own redraw runs)", w.boardShowing_() === false);
  w.__board.showing = realShowing;
  ok("…and as showing again once it can", w.boardShowing_() === true);

  console.log("\n=== 6. Send design proof… and Add tracking… for one order ===");
  w.eval("applyFeatures_({ designVerification: true })");
  const tickBox = (id) => { const c = d.createElement("input"); c.type = "checkbox"; c.className = "order-select"; c.dataset.order = id; c.checked = true; d.body.appendChild(c); return c; };
  const proofModal = () => [...d.querySelectorAll(".admin-modal")].find(m => m.querySelector("#dvMessage"));
  const fillProof = async () => {
    await waitFor(() => proofModal());
    const m = proofModal();
    m.querySelector("#dvMessage").value = "Please check the cap design.";
    m.querySelector("#dvImg1").value = "https://example.com/proof-cap.png";
    m.querySelector("#dvSend").click();
  };
  hook = (b) => b.action === "sendDesignVerification" ? { status: 200, body: { status: "ok", sent: (b.orderIds || []).length, skipped: 0, skippedReasons: [] } } : null;
  const tickRun = tickBox("RUN1");
  let m = await openMore("NEW1");
  const proofItem = m && m.querySelector('[data-admin-action="sendDesignVerificationFor_"]');
  ok("the board's menu for a Unpaid order has Send design proof…", !!proofItem);
  sent = []; toasts.length = 0;
  proofItem.click();
  await fillProof();
  await waitFor(() => sentOf("sendDesignVerification").length && /Verification email sent/.test(lastToast()[0]));
  ok("…it sends the proof for that one order only (" + JSON.stringify(sentOf("sendDesignVerification").map(b => b.orderIds)) + ")",
    sentOf("sendDesignVerification").length === 1 && JSON.stringify(sentOf("sendDesignVerification")[0].orderIds) === JSON.stringify(["NEW1"]) && sentOf("sendDesignVerification")[0].org === "acme" &&
    sentOf("sendDesignVerification")[0].message === "Please check the cap design.");
  ok("…\"✓ Verification email sent to 1 order.\"", lastToast()[0] === "✓ Verification email sent to 1 order." && !lastToast()[1]);
  ok("…and a tick on the Orders list's bulk bar is left alone", tickRun.checked === true);
  tickRun.remove();
  toasts.length = 0; sent = [];
  await w.bulkSendDesignVerification("acme");
  ok("the bulk bar's Send verification with nothing ticked: \"No orders selected.\", nothing sent, no window", lastToast()[0] === "No orders selected." && lastToast()[1] && !proofModal() && sentOf("sendDesignVerification").length === 0);
  const t1 = tickBox("NEW1"), t2 = tickBox("RUN1");
  const bulk = w.bulkSendDesignVerification("acme");
  await fillProof(); await bulk;
  ok("…with two ticked: both are sent, and the ticks are cleared afterwards",
    JSON.stringify(sentOf("sendDesignVerification")[0].orderIds) === JSON.stringify(["NEW1", "RUN1"]) && lastToast()[0] === "✓ Verification email sent to 2 orders." && !t1.checked && !t2.checked);
  t1.remove(); t2.remove();
  hook = null;
  m = await openMore("SHIP1");
  const trackItem = m && m.querySelector('[data-admin-action="addTrackingFor_"]');
  ok("the board's menu for a packed order has Add tracking…", !!trackItem);
  toasts.length = 0; sent = [];
  trackItem.click();
  await waitFor(() => d.querySelector(".admin-pass-overlay .tracking-input"));
  const tov = d.querySelector(".admin-pass-overlay");
  ok("…its window is for one order: \"Add tracking — 1 order\"", text(tov.querySelector("[data-dialog-title]")) === "Add tracking — 1 order");
  tov.querySelector(".tracking-input").value = "1Z999AA10123456784";
  tov.querySelector("form").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await waitFor(() => /Tracking saved/.test(lastToast()[0]));
  await pause(100);
  const shipNow = (await asServer("admin", { action: "getOrdersByIds", org: "acme", orderIds: ["SHIP1"] })).body.orders[0];
  ok("…saved for that order only: \"Tracking saved for 1 order.\", and the order has the number",
    lastToast()[0] === "Tracking saved for 1 order." && JSON.stringify(sentOf("bulkRecordTracking")[0].orderIds) === JSON.stringify(["SHIP1"]) && shipNow.trackingNumber === "1Z999AA10123456784");
  ok("…and the board, not the list, redraws that order", refreshCalls.some(c => c[0] === "acme" && JSON.stringify(c[1]) === JSON.stringify(["SHIP1"])) && !!d.getElementById("bdView"));
  toasts.length = 0;
  await w.bulkAddTracking("acme", []);
  ok("Add tracking with an empty list and nothing ticked: \"No orders selected.\", no window", lastToast()[0] === "No orders selected." && !d.querySelector(".admin-pass-overlay"));

  console.log("\n=== 7. A step someone else already set ===");
  hook = (b) => b.action === "setFulfillmentStage" ? { status: 409, body: { status: "error", code: "already_done" } } : null;
  toasts.length = 0;
  const already = [];
  await w.setFulfillmentStage("acme", "RUN1", "manufactured", { onAlreadyDone: (msg) => already.push(msg) });
  ok("409 already_done with no words: the board's handler is told (with empty words), no error toast",
    already.length === 1 && already[0] === "" && !toasts.some(t => /Could not update stage/.test(t[0])));
  hook = (b) => b.action === "setFulfillmentStage" ? { status: 409, body: { status: "error", code: "already_done", message: "Someone marked it made a moment ago." } } : null;
  await w.setFulfillmentStage("acme", "RUN1", "manufactured", { onAlreadyDone: (msg) => already.push(msg) });
  ok("…with words: they're passed on", already[1] === "Someone marked it made a moment ago.");
  await w.setFulfillmentStage("acme", "RUN1", "manufactured");
  ok("…and without a handler (the Orders list): the error toast", /^Couldn't update stage: Someone marked it made/.test(lastToast()[0]) && lastToast()[1]);
  hook = null;
  w.boardRefreshOrders_ = realRefresh;

  console.log("\n=== 8. The Payments window opened on one part ===");
  const pmOv = d.createElement("div");
  pmOv.innerHTML = `<select id="pmMethod"><option value="cash">Cash</option><option value="__giftcard__">Gift card</option></select>
    <input id="pmAmount"><div id="gcBox" hidden><input id="pmGiftCode"></div><input id="pmRefundAmount" disabled><input id="pmDiscountAmount">`;
  d.body.appendChild(pmOv);
  pmOv.querySelector("#pmMethod").addEventListener("change", (e) => { pmOv.querySelector("#gcBox").hidden = e.target.value !== "__giftcard__"; });
  const scrolled = [];
  pmOv.querySelectorAll("input").forEach(el => { el.scrollIntoView = (o) => scrolled.push([el.id, o && o.block]); });
  d.body.focus();
  w.pmShowSection_(pmOv, "payment");
  ok("on Payment: the amount box is scrolled to the middle and has the focus", d.activeElement.id === "pmAmount" && JSON.stringify(scrolled.pop()) === JSON.stringify(["pmAmount", "center"]));
  d.activeElement.blur();
  w.pmShowSection_(pmOv, "everything");
  w.pmShowSection_(null, "payment");
  ok("a part it doesn't know, or no window: nothing moves", d.activeElement === d.body && scrolled.length === 0);
  w.pmShowSection_(pmOv, "refund");
  ok("a part that's switched off (the refund amount disabled): nothing moves", d.activeElement === d.body && scrolled.length === 0);
  w.pmShowSection_(pmOv, "giftcard");
  ok("Gift card: Gift card is picked as the way to pay (its box appears), and the code box has the focus",
    pmOv.querySelector("#pmMethod").value === "__giftcard__" && !pmOv.querySelector("#gcBox").hidden && d.activeElement.id === "pmGiftCode");
  d.activeElement.blur();
  pmOv.querySelector("#pmMethod").value = "cash"; pmOv.querySelector("#gcBox").hidden = true;
  pmOv.querySelector('#pmMethod option[value="__giftcard__"]').remove();
  w.pmShowSection_(pmOv, "giftcard");
  ok("Gift card on an order that can't take one (no Gift card way to pay): the hidden code box isn't focused", pmOv.querySelector("#pmMethod").value === "cash" && d.activeElement === d.body);
  const disc = pmOv.querySelector("#pmDiscountAmount");
  delete disc.scrollIntoView;
  Object.defineProperty(disc, "scrollIntoView", { value: undefined, configurable: true });
  disc.focus = () => { throw new Error("can't focus"); };
  let threw = false;
  try { w.pmShowSection_(pmOv, "discount"); } catch (e) { threw = true; }
  ok("a box that can't be scrolled to or focused: no error", threw === false);
  pmOv.remove();

  console.log("\n=== 9. Board views… from Users → Roles; the audit log ===");
  const bvOv = () => [...d.querySelectorAll(".admin-modal")].find(m => m.querySelector("[data-bv-root]")) || null;
  const root = () => { const o = bvOv(); return o ? o.querySelector("[data-bv-root]") : null; };
  const $ = (sel) => { const r = root(); return r ? r.querySelector(sel) : null; };
  const $$ = (sel) => { const r = root(); return r ? [...r.querySelectorAll(sel)] : []; };
  const closeAll = () => d.querySelectorAll(".admin-modal").forEach(x => x.remove());
  const selected = () => text($(".bv-item.on .bv-item-name")) || text($(".bv-item.on"));
  const preview = () => text($("[data-bv-preview]"));
  await w.openBoardViewsFor_();
  await waitFor(() => $(".bv-item"));
  ok("Board views… with no role: the window opens on the first view, on its View part", selected() === "All steps" &&
    $('[data-bv="tab"][data-tab="view"]').getAttribute("aria-selected") === "true" && !$("tr.bv-hl"));
  closeAll();
  const realOpen = w.openBoardViewsEditor;
  w.openBoardViewsEditor = () => { throw new Error(""); };
  toasts.length = 0;
  await w.openBoardViewsFor_("production");
  ok("…when the window fails with no words of its own: \"Couldn't load the board views.\"", lastToast()[0] === "Couldn't load the board views." && lastToast()[1] && !bvOv());
  w.openBoardViewsEditor = realOpen;
  const audit = (a, det) => w.auditDetailSummary(a, det);
  ok("audit: a step taken back shows the step", audit("order.fulfillment_stage_undone", { stage: "qaPacked" }) === "qaPacked" && audit("order.fulfillment_stage_undone", {}) === "");
  ok("audit: a board view saved shows its name, and (new) when it was made", audit("board.view_saved", { name: "Rush <board>", created: true }) === "Rush &lt;board&gt; (new)" &&
    audit("board.view_saved", { name: "Rush board" }) === "Rush board");
  ok("audit: a board view deleted, or its roles set, shows its name", audit("board.view_deleted", { name: "Old view" }) === "Old view" && audit("board.view_roles_set", { name: "Production" }) === "Production" &&
    audit("board.view_roles_set", {}) === "");
  ok("audit: a built-in put back shows its key", audit("board.view_reset", { key: "back-office" }) === "back-office" && audit("board.view_reset", {}) === "");

  console.log("\n=== 10. The views window ===");
  const open = async (opts) => { closeAll(); await (opts === undefined ? w.openBoardViewsEditor() : w.openBoardViewsEditor(opts)); await pause(60); };
  const type = async (el, v) => { el.value = v; el.dispatchEvent(new w.Event("input", { bubbles: true })); await pause(5); };
  const tick = async (el, on) => { el.checked = on; el.dispatchEvent(new w.Event("change", { bubbles: true })); await pause(5); };
  const press = async (el, ms = 150) => { el.click(); await pause(ms); };
  const btn = (a) => $(`[data-bv="${a}"]`);
  await open(undefined);
  ok("opened with no options at all: on the first view", selected() === "All steps" && !!btn("save"));
  // The guards on the window's listeners: with no view to change, a box claiming to be the name changes nothing.
  hook = (b) => b.action === "listBoardViews" ? { status: 200, body: { status: "ok" } } : null;
  await open({});
  ok("an answer with no list of views: \"No views yet. Press + New.\"", /No views yet\. Press \+ New\./.test(text(root())) && btn("copy").disabled);
  const stray = d.createElement("input"); stray.dataset.bv = "name"; root().appendChild(stray);
  const errs = []; const onErr = (e) => errs.push(e.message || String(e.error)); w.addEventListener("error", onErr);
  const before = pageErrors.length;
  stray.value = "x";
  stray.dispatchEvent(new w.Event("input", { bubbles: true }));
  stray.dispatchEvent(new w.Event("change", { bubbles: true }));
  const plain = d.createElement("span"); root().appendChild(plain);
  plain.dispatchEvent(new w.Event("input", { bubbles: true })); plain.dispatchEvent(new w.Event("change", { bubbles: true }));
  await pause(20);
  w.removeEventListener("error", onErr);
  ok("…typing or changing anything there with no view open does nothing (no error)", errs.length === 0 && pageErrors.length === before);
  // Odd views from the server: a definition that is JSON null, columns without names or steps, a `where` with no lists,
  // a step it doesn't know, no sortOrder, no roles, a default for a role it doesn't know.
  const ODD = [
    { id: 901, key: null, builtIn: false, name: "Zeta board", definition: "null", roles: [{ roleKey: "ghost", isDefault: true }] },
    { id: 902, key: null, builtIn: false, name: "Alpha board", definition: JSON.stringify({ columns: [
      { key: "b", steps: ["made"], where: {} }, { key: "a", label: "A" },
      { key: "m1", label: "M1", steps: ["mystery"] }, { key: "m2", label: "M2", steps: ["mystery"] }] }) },
  ];
  hook = (b) => b.action === "listBoardViews" ? { status: 200, body: { status: "ok", views: ODD, roles: [{ key: "admin", name: "Admin" }] } }
    : b.action === "getBoardOrders" ? { status: 200, body: { status: "ok" } } : null;
  await open({});
  await pause(60);
  ok("no sortOrder: the views are in name order (Alpha board, Zeta board), on the first", $$(".bv-item .bv-item-name").map(text).join("|") === "Alpha board|Zeta board" && selected() === "Alpha board");
  ok("a default for a role it doesn't know names the role by its key: \"Opens first for ghost\"", /Opens first for ghost/.test(text($$(".bv-item")[1])));
  ok("a column with no name: \"Column 1 needs a name.\"", /Column 1 needs a name\./.test(preview()));
  ok("…its `where` with no lists shows as Only some orders, none chosen", text($$("fieldset.bv-col")[0].querySelector(".bv-where summary")) === "Only some orders");
  ok("a step the window doesn't know, on two columns: the warning names it by its key", /“M2” gets no mystery orders: “M1” comes first\./.test(preview()));
  ok("…and a column of only such steps isn't called hidden", !/is hidden/.test(preview()));
  ok("an answer from getBoardOrders with no orders: every column counts 0", $$("[data-bv-count]").length === 4 && $$("[data-bv-count]").every(el => text(el) === "0 orders now") &&
    /Every open order is on this view\./.test(preview()));
  await type($('[data-bv="label"][data-col="0"]'), "Made");
  ok("named: the next check, a column with no steps (\"“A” has no steps ticked.\")", /“A” has no steps ticked\./.test(preview()) && !/needs a name/.test(preview()));
  await press($$(".bv-item")[1]);
  await waitFor(() => selected() === "Zeta board");
  ok("a definition that is JSON null opens as an empty view: \"Add at least one column.\"", selected() === "Zeta board" && /Add at least one column\./.test(preview()) && $$("fieldset.bv-col").length === 0);
  await press($('[data-bv="tab"][data-tab="roles"]'));
  ok("its Roles part, beside a view with no roles at all: one row per role, nothing marked as \"now\"", $$("table.bv-roles tbody tr").length === 1 && !/now:/.test(text(root())));
  const cf = { columns: [{ key: "x", label: "X" }, { key: "y", label: "Y", steps: ["unpaid"] }] };
  ok("boardColumnFor: a column with no steps is skipped, the next one with the step wins", w.boardColumnFor(cf, { step: "unpaid" }) === "y" && w.boardColumnFor(cf, { step: "made" }) === "");
  // Shops and decorations: no shop list at all, one shop with no name; no decorations helper.
  hook = null;
  setOrgs(undefined);
  const realDecos = w.decorationTypesOn_;
  w.decorationTypesOn_ = undefined;
  await open({ viewId: "all-steps" });
  ok("no shop list and no decoration helper on the page: no Shops or Decoration filters, the rest as usual",
    !/Shops:/.test(text(root())) && !/Decoration:/.test(text(root())) && /Payment:/.test(text(root())) && selected() === "All steps");
  w.decorationTypesOn_ = realDecos;
  setOrgs([{ orgId: "acme", name: "Example Club" }, { orgId: "solo" }]);
  await open({ viewId: "all-steps" });
  const shopRow = $$(".bv-wrap").find(el => /Shops:/.test(text(el)));
  ok("a shop with no name is shown by its id", !!shopRow && text(shopRow) === "Shops: Example Club solo");
  setOrgs(ORGS);
  // A new view: its unnamed draft in the list, a column named only with symbols gets the key "column".
  await press(btn("new"));
  await type(btn("name"), "");
  await press(btn("add"));
  ok("a new view with its name cleared: the list shows it as \"New view\"", text($(".bv-item.on")) === "New view" && $$("fieldset.bv-col").length === 2);
  await press($('[data-bv="remove"][data-col="1"]'));
  await type(btn("name"), "Rush board");
  await type($('[data-bv="label"][data-col="0"]'), "!!!");
  await tick($('[data-bv="step"][data-col="0"][value="unpaid"]'), true);
  // The server's answer names the new view by viewId only (no view object).
  hook = async (b) => { if (b.action !== "saveBoardView") return null; const x = await call(b); return { status: x.status, body: { status: "ok", viewId: x.body.view.id } }; };
  toasts.length = 0;
  await press(btn("save"), 250);
  let saved = (await asServer("admin", { action: "listBoardViews" })).body.views.find(v => v.name === "Rush board");
  ok("saved: a column named only with symbols gets the key \"column\"", !!saved && saved.definition.columns.length === 1 && saved.definition.columns[0].key === "column" && saved.definition.columns[0].label === "!!!");
  ok("…an answer with only the new view's id: the window is on the new view", lastToast()[0] === "View added." && selected() === "Rush board");
  // Folded up at first, ticked then unticked: saved without it. The answer has no id at all: the window stays on it.
  const fold = $('[data-bv="collapsed"][data-col="0"]');
  await tick(fold, true);
  await tick($('[data-bv="collapsed"][data-col="0"]'), false);
  hook = async (b) => { if (b.action !== "saveBoardView") return null; await call(b); return { status: 200, body: { status: "ok" } }; };
  toasts.length = 0;
  await press(btn("save"), 250);
  saved = (await asServer("admin", { action: "listBoardViews" })).body.views.find(v => v.name === "Rush board");
  ok("Folded up at first ticked then unticked: saved without it", !!saved && !("collapsed" in saved.definition.columns[0]));
  ok("…an answer with no id: the window stays on the view it saved", lastToast()[0] === "View saved." && selected() === "Rush board");
  // ▲ on the first column, somehow pressed while it can't move: nothing changes.
  await press(btn("add"));
  await type($('[data-bv="label"][data-col="1"]'), "Second");
  const up0 = $('[data-bv="up"][data-col="0"]');
  up0.disabled = false;
  const errs2 = []; const onErr2 = (e) => errs2.push(e.message); w.addEventListener("error", onErr2);
  await press(up0);
  w.removeEventListener("error", onErr2);
  ok("▲ on the first column (pressed though it can't move): the columns stay as they are", $$('[data-bv="label"]').map(i => i.value).join("|") === "!!!|Second" && errs2.length === 0);
  // The window closed while a save is on its way: it isn't drawn again.
  await press($('[data-bv="undo"]'));
  await type(btn("name"), "Rush board 2");
  hook = async (b) => { if (b.action !== "saveBoardView") return null; await pause(200); const x = await call(b); return { status: x.status, body: x.body }; };
  const oldRoot = root(), oldList = oldRoot.querySelector(".bv-list");
  toasts.length = 0;
  btn("save").click();
  await pause(20);
  closeAll();
  await pause(400);
  ok("closed while saving: the save still goes through and says so", lastToast()[0] === "View saved." &&
    (await asServer("admin", { action: "listBoardViews" })).body.views.some(v => v.name === "Rush board 2"));
  ok("…and the closed window isn't drawn again", oldRoot.contains(oldList) && !bvOv());
  hook = null;
  // The window's first load failing with no words: "Couldn't load the views."
  hook = (b) => { if (b.action === "listBoardViews") throw new Error(""); return null; };
  await open({});
  ok("the first load failing with no words of its own: \"Couldn't load the views.\"", text(root()) === "Couldn't load the views.");
  hook = null;
  closeAll();

  finished = true;
  await pause(50);
  process.exit();
})().catch(e => { console.error(e); ok("the test ran without crashing", false); finished = true; process.exit(); });
