process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// The Orders board page (phase 12, public/admin-board.js): the real admin.js and board scripts in jsdom, fetch routed to
// the real orders.js / db.js / board.js on sql.js. Invented shops, orders and people only.
// The clock is fixed: Nov 9, 2026, 11:30 PM in Chicago (Nov 10, 05:30 UTC: the machine's day is already the next one),
// and the business time zone is America/Chicago, on the server and on the page.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

// A fixed clock for the server (node) and the page (jsdom): Date.now() and new Date() with no arguments.
const RealDate = Date;
let NOW = RealDate.parse("2026-11-10T05:30:00.000Z");
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const ago = (days, hours = 0) => new RealDate(NOW - days * 864e5 - hours * 36e5).toISOString();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = RealDate.now(); while (RealDate.now() - t < ms) { if (f()) return true; await pause(20); } return !!f(); };

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\nreturn { insertOrder, createProduct, setLocaleSettings };")();
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => globalThis.__actor || 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(ordersSource()) + "\nreturn onRequestPost;")();

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t'), ('district','district','Example School District','t','t');`);
  await lib.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
  for (const org of ["club", "district"]) await lib.createProduct(d1, org, { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const sql = (q, b = []) => d1._raw.run(q, b);
  const add = (id, org, placedDays, extra = {}, qty = 3) => lib.insertOrder(d1, Object.assign({ orderId: id, orgId: org, customerName: "Pat " + id, contact: id.toLowerCase() + "@example.com",
    placedAt: ago(placedDays), shippingAddress: { name: "Pat", line1: "1 Main St", city: "Town", state: "IL", zip: "62701" } }, extra),
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty, unitPrice: 20 }]);
  // Steps, as the server works them out: paid, then blanks, then made, packed, shipped, delivered.
  const paidThrough = (id, upto, at) => {
    const order = ["paid", "blankOrderedAt", "blankReceivedAt", "manufacturedAt", "qaPackedAt", "shippedAt", "deliveredAt", "completedAt"];
    const cols = order.slice(1, order.indexOf(upto) + 1);
    sql(`UPDATE orders SET paid = 1, digitizingCompleteAt = ?, designApprovedAt = ?${cols.map(c => ", " + c + " = ?").join("")} WHERE orderId = ?`, [at, at, ...cols.map(() => at), id]);
    if (cols.includes("blankOrderedAt")) sql("UPDATE order_items SET blankOrderedAt = ? WHERE orderId = ?", [at, id]);
    if (cols.includes("blankReceivedAt")) sql("UPDATE order_items SET blankReceivedAt = ? WHERE orderId = ?", [at, id]);
  };

  // ---- The orders: one or more at each step, two shops, due dates at the day's edges -------------------------------
  const due = (id, day) => sql("UPDATE orders SET dueDate = ? WHERE orderId = ?", [day, id]);
  await add("N1", "club", 6); due("N1", "2026-11-09");                    // due today in Chicago (tomorrow already in UTC)
  await add("N2", "district", 5); due("N2", "2026-11-08");                // late
  await add("B1", "club", 5); paidThrough("B1", "paid", ago(1));
  await add("O1", "club", 5); paidThrough("O1", "blankOrderedAt", ago(1)); sql("UPDATE orders SET blankEstDelivery = '2026-11-12' WHERE orderId = 'O1'");
  // Sixteen ready to run (the column's limit is 15). R02 has waited 4 days, R03 7 days; R01 is a rush.
  const RDUE = { R04: "2026-11-05", R05: "2026-11-09", R06: "2026-11-12", R07: "2026-12-01", R08: "2026-11-15", R09: "2026-11-16" };
  for (let i = 1; i <= 16; i++) {
    const id = "R" + String(i).padStart(2, "0");
    await add(id, i % 4 === 0 ? "district" : "club", 20 + i);
    paidThrough(id, "blankReceivedAt", id === "R02" ? ago(4, 1) : id === "R03" ? ago(7, 1) : ago(0, 3));
    if (RDUE[id]) due(id, RDUE[id]);
  }
  sql("UPDATE orders SET rushRequested = 1, dueDate = '2026-11-20' WHERE orderId = 'R01'");
  await add("I1", "club", 12); paidThrough("I1", "blankReceivedAt", ago(1)); sql("UPDATE order_items SET decStartedAt = ? WHERE orderId = 'I1'", [ago(0, 5)]);
  await add("M1", "district", 8); paidThrough("M1", "manufacturedAt", ago(0, 2));
  await add("P1", "club", 7); paidThrough("P1", "qaPackedAt", ago(0, 1));
  await add("P2", "club", 7); paidThrough("P2", "qaPackedAt", ago(0, 1)); sql("UPDATE orders SET paid = 0, payOnDelivery = 1 WHERE orderId = 'P2'");
  await add("K1", "club", 7, { shippingAddress: null }); paidThrough("K1", "qaPackedAt", ago(0, 1));
  await add("K2", "club", 7, { shippingAddress: null }); paidThrough("K2", "qaPackedAt", ago(0, 1)); sql("UPDATE orders SET readyForPickupAt = ? WHERE orderId = 'K2'", [ago(0, 1)]);
  await add("S1", "club", 9); paidThrough("S1", "shippedAt", ago(1));
  await add("D1", "club", 9); paidThrough("D1", "deliveredAt", ago(1));
  await add("C1", "club", 10); paidThrough("C1", "completedAt", ago(3));
  await add("X1", "club", 4); sql("UPDATE orders SET voidedAt = ? WHERE orderId = 'X1'", [ago(2)]);

  const call = async (body) => {
    const x = await api({ env: { DB: d1 }, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    return { status: x.status, text, body: JSON.parse(text) };
  };
  globalThis.__role = "admin";
  const steps = Object.fromEntries((await call({ action: "getBoardOrders", closedDays: 14, includeCancelled: true })).body.orders.map(o => [o.orderId, o.step]));
  console.log("=== The orders, at the steps the server works out ===");
  ok("each step the board shows has an order: " + ["N1", "B1", "O1", "R01", "I1", "M1", "P1", "P2", "K1", "K2", "S1", "D1", "C1", "X1"].map(k => k + " " + steps[k]).join(", "),
    steps.N1 === "unpaid" && steps.N2 === "unpaid" && steps.B1 === "blanksToOrder" && steps.O1 === "blanksOrdered" && steps.R01 === "readyToRun" && steps.R16 === "readyToRun" &&
    steps.I1 === "inProduction" && steps.M1 === "made" && steps.P1 === "packedToShip" && steps.P2 === "packedToShip" && steps.K1 === "packedForPickup" &&
    steps.K2 === "readyForPickup" && steps.S1 === "shipped" && steps.D1 === "deliveredOpen" && steps.C1 === "completed" && steps.X1 === "voided");

  // ---- The page ------------------------------------------------------------------------------------------------------
  const sent = [], prefsSaved = [];
  // tweak[action](body, answer) may change the server's answer (or return a whole new { status, body }) for one test.
  const tweak = {};
  let failScript = false, MOBILE = false;
  class Loader extends ResourceLoader {
    fetch(url) {
      const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1];
      if (failScript && n === "admin-board.js") return Promise.reject(new Error("offline"));
      return Promise.resolve(Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : ""));
    }
  }
  const polls = new Map();
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script|offline/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      // The page's clock is the test's.
      win.__nowMs = () => NOW;
      win.eval("(() => { const R = Date; window.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(window.__nowMs()); } static now() { return window.__nowMs(); } }; })();");
      // A phone or a desk: the admin's one media query.
      win.matchMedia = (q) => ({ matches: MOBILE && /max-width:\s*760px/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      // The board's 90-second refresh, run here when the test says 90 seconds have passed.
      let id = 1e6;
      const si = win.setInterval.bind(win), ci = win.clearInterval.bind(win);
      win.setInterval = (fn, ms, ...a) => { if (ms === 90000 && /heldByMoves/.test(String(fn))) { polls.set(++id, fn); return id; } return si(fn, ms, ...a); };
      win.clearInterval = (x) => { if (polls.has(x)) polls.delete(x); else ci(x); };
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (u.includes("/api/admin-users")) {
          if (b.action === "savePrefs") prefsSaved.push(b.prefs);
          if (b.action === "me" && globalThis.__me) return reply(200, globalThis.__me);
          return reply(200, { status: "ok", prefs: {} });
        }
        if (!u.includes("/api/orders")) return reply(200, { status: "ok" });
        sent.push(b);
        let x = await call(b);
        if (tweak[b.action]) { const t = await tweak[b.action](b, x.body); if (t && t.status) x = t; }
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const as = (role) => { globalThis.__role = role; w.eval(roles.asRole(role, { id: 1, name: "Pat " + role, email: "pat@example.com" }) + " adminPrefs = {};"); };
  // Opening an order from the board goes to its shop's Orders list, which makes that shop the menu bar's: the board is
  // opened again on All shops unless the test is about the menu bar's shop.
  let keepShop = false;
  const go = async (hash) => { if (/^#orders\/board/.test(hash) && !keepShop) w.adminSetWorkingShop_("all"); w.location.hash = hash; await pause(5); await w.adminRoute(); await pause(60); };
  const card = (id) => d.querySelector(`[data-board-card][data-order="${id}"]`);
  const cardsIn = (col) => [...d.querySelectorAll(`[data-board-col="${col}"] [data-board-card]`)].map(el => el.dataset.order);
  const head = (col) => d.querySelector(`[data-board-col-head="${col}"]`);
  const heads = () => [...d.querySelectorAll("#bdBoard .bd-heads [data-board-col-head]")];
  const boards = () => sent.filter(b => b.action === "getBoardOrders" && !b.ids);
  const lastBoard = () => boards().slice(-1)[0] || {};
  const settle = async () => { await pause(30); await waitFor(() => !/Loading/.test(text(d.getElementById("bdUpdated")))); await pause(20); };
  const fire = (el, type, init = {}) => el.dispatchEvent(new w.Event(type, Object.assign({ bubbles: true, cancelable: true }, init)));
  const key = (el, k, more = {}) => el.dispatchEvent(new w.KeyboardEvent("keydown", Object.assign({ key: k, bubbles: true, cancelable: true }, more)));
  const setSel = async (sel, v) => { sel.value = v; fire(sel, "change"); await settle(); };
  const toast = () => text(d.getElementById("toastRegion"));
  const runPolls = () => { for (const fn of polls.values()) fn(); };
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }, { orgId: "district", name: "Example School District" }]) + ";");
  w.adminSetWorkingShop_("all");   // the menu bar's Shop picker on All shops: the board shows every shop
  w.eval('setAdminTimeZone_("America/Chicago");');
  ok("the page's day is the business's (Chicago: Nov 9), not the machine's (UTC: Nov 10)", w.eval("localToday_()") === "2026-11-09");

  console.log("\n=== The board's script couldn't be loaded ===");
  as("admin");
  failScript = true;
  await go("#orders/board");
  await waitFor(() => /Couldn't load the Orders board/.test(text(d.getElementById("app"))));
  ok("the page says so, and to check the connection and reload", /Couldn't load the Orders board\. Check your connection and reload the page\./.test(text(d.getElementById("app"))));
  ok("…with the board's title and the address kept", /Orders board/.test(d.title) && w.location.hash === "#orders/board");
  failScript = false;

  console.log("\n=== Admin: Sales → Orders → Board, the All steps view ===");
  await go("#orders/board");
  await waitFor(() => card("N1"));
  await settle();
  const app = d.getElementById("app");
  ok("#orders/board opens the board (the title says Orders board)", !!d.getElementById("boardPage") && /Orders board/.test(d.title));
  const toggle = d.querySelector("#boardPage .ord-view-toggle");
  const tLinks = toggle ? [...toggle.querySelectorAll("a")] : [];
  ok("the List | Board switch: Board is the current one", tLinks.length === 2 && text(tLinks[0]) === "List" && text(tLinks[1]) === "Board" &&
    tLinks[1].getAttribute("aria-current") === "page" && !tLinks[0].hasAttribute("aria-current"));
  ok("…List goes back to the Orders list of the last shop", tLinks[0] && tLinks[0].getAttribute("href") === "#orders/club");
  const viewSel = d.getElementById("bdView");
  const viewOpts = viewSel ? [...viewSel.options].map(o => o.textContent) : [];
  ok("the View list has every view for an admin, All steps picked (" + viewOpts.join(", ") + ")",
    viewOpts.join("|") === "All steps|Payments to chase|Back office|Production|Coming up|Ship & pick up" && viewSel.selectedOptions[0].textContent === "All steps" && viewSel.closest("label").style.display === "");
  ok("a Search box, a Refresh button and ⚙ Views (an admin may change views)", !!d.getElementById("bdSearch") && text(d.getElementById("bdRefresh")) === "Refresh" && /Views/.test(text(d.getElementById("bdViews"))));
  const filterNames = [...d.querySelectorAll("#bdFilters [data-bd-filter]")].map(el => el.dataset.bdFilter);
  ok("the filters: Decoration, Due, Payment, Rush only, Show cancelled (the Shop is the menu bar's picker)", filterNames.join(",") === "deco,due,payment,rushOnly,showCancelled");
  ok("Updated at the server's time, on the business's clock (11:30 PM in Chicago)", text(d.getElementById("bdUpdated")) === "Updated 11:30 PM");
  const count0 = (col) => text(head(col) && head(col).querySelector(".bd-count"));
  const labels = heads().map(h => text(h.querySelector(".bd-col-label")));
  ok("the columns, in step order: " + labels.join(" | "), labels.join("|") === "Unpaid|Design|Blanks to order|Blanks ordered|Ready to run|In production|Made · to QA|Packed|Shipped|Delivered · to close|Completed (14 days)");
  ok("…the Design column is there, empty, while Production and Design verification are on", count0("design") === "0" && !!d.querySelector('[data-board-col="design"] .bd-empty'));
  w.eval("applyFeatures_({ production: false, designVerification: false })");
  w.__board.redraw();
  ok("…with both switched off and no order in it, it is left out", !head("design") && heads().length === 10);
  w.eval("applyFeatures_({})");
  w.__board.redraw();
  ok("…the board asked for the All steps view, with completed orders of the last 14 days and no cancelled ones",
    typeof lastBoard().viewId === "number" && lastBoard().completedDays === 14 && lastBoard().cancelledDays === 0 && lastBoard().includeCancelled === false);
  const count = (col) => text(head(col) && head(col).querySelector(".bd-count"));
  ok("counts: Unpaid 2, Blanks to order 1, Packed 4", count("not-paid") === "2" && count("blanks-to-order") === "1" && count("packed") === "4");
  ok("a column over its limit shows 16 / 15 in amber, and says it is a warning only", count("ready") === "16 / 15" && head("ready").classList.contains("bd-over") &&
    /over the limit of 15 — a warning only/.test(head("ready").getAttribute("title")));
  sql("UPDATE orders SET voidedAt = ? WHERE orderId = 'R16'", [ago(0)]);
  await w.__board.refresh([["district", "R16"]]);
  ok("…at its limit exactly (15 / 15): not amber", count0("ready") === "15 / 15" && !head("ready").classList.contains("bd-over") && /limit 15$/.test(head("ready").getAttribute("title")));
  sql("UPDATE orders SET voidedAt = NULL WHERE orderId = 'R16'");
  await w.__board.refresh([["district", "R16"]]);
  ok("…a column under its limit: 1 / 10, not amber", count("in-production") === "1 / 10" && !head("in-production").classList.contains("bd-over") && /limit 10$/.test(head("in-production").getAttribute("title")));
  ok("…the cell's label says over the limit too", /Ready to run, 16 orders, over the limit of 15/.test(d.querySelector('[data-board-col="ready"]').getAttribute("aria-label")));
  ok("money: an admin sees each column's total (Unpaid $120.00)", text(head("not-paid").querySelector(".bd-money")) === "$120.00");
  ok("cards in each column: " + ["not-paid", "packed", "shipped", "delivered"].map(c => c + " " + cardsIn(c).join(" ")).join("; "),
    cardsIn("not-paid").sort().join() === "N1,N2" && cardsIn("packed").sort().join() === "K1,K2,P1,P2" && cardsIn("shipped").join() === "S1" && cardsIn("delivered").join() === "D1");
  ok("Completed (14 days) is folded: a thin column with its count, no cards", head("completed").classList.contains("bd-shut") && !card("C1") &&
    text(d.querySelector('[data-board-col="completed"] .bd-thin-n')) === "1" && head("completed").querySelector("[data-bd-collapse]").getAttribute("aria-expanded") === "false");
  ok("…and a folded column shows no money", !head("completed").querySelector(".bd-money"));
  ok("the voided order isn't on the board (Show cancelled is off)", !card("X1"));
  ok("every open order is on this view: no footer", text(d.getElementById("bdFoot")) === "");

  console.log("\n=== A card ===");
  const n1 = card("N1");
  ok("the order number, the customer and the shop (two shops, no shop filter)", text(n1.querySelector(".bd-card-id")) === "N1 Pat N1" && text(n1.querySelector(".bd-shop")) === "Example Club");
  ok("due today on the business's day: Due Nov 9, soon, not late (the machine's day is already Nov 10)", text(n1.querySelector(".bd-due")) === "Due Nov 9" &&
    n1.querySelector(".bd-due").classList.contains("bd-due-soon") && !n1.querySelector(".bd-due-late"));
  ok("a late order: LATE · Nov 8", text(card("N2").querySelector(".bd-due-late")) === "LATE · Nov 8");
  ok("pieces and payment: 3 pieces, Unpaid", text(n1.querySelector(".bd-qty")) === "3 pieces" && text(n1.querySelector(".bd-pay")) === "Unpaid" && n1.querySelector(".bd-pay").classList.contains("bd-pay-unpaid"));
  ok("…a column of several steps says the card's own step (Unpaid)", text(n1.querySelector(".bd-step")) === "Unpaid");
  ok("…a one-step column doesn't", !card("B1").querySelector(".bd-step"));
  ok("the card reads aloud as Order N1, Pat N1, due Nov 9", n1.getAttribute("aria-label") === "Order N1, Pat N1, due Nov 9" && n1.getAttribute("role") === "listitem");
  ok("an ⋯ button for the order's actions", n1.querySelector("[data-board-more]").getAttribute("aria-label") === "Actions for order N1");
  ok("one card in the Tab order (the first), the rest reached with the arrow keys", d.querySelectorAll('[data-board-card][tabindex="0"]').length === 1);
  ok("Packed: a Ship chip, a Pickup chip, and Pickup · ready", text(card("P1").querySelector(".bd-chip")) === "Ship" && text(card("K1").querySelector(".bd-chip")) === "Pickup" &&
    text(card("K2").querySelector(".bd-chip")) === "Pickup · ready" && !card("P1").querySelector(".bd-step"));
  ok("what an order waits on: Blanks due 11/12", text(card("O1").querySelector(".bd-blockers")) === "Blanks due 11/12");
  ok("…packed, on pay on delivery: Balance due $60.00 (an admin sees money)", /Balance due \$60\.00/.test(text(card("P2").querySelector(".bd-blockers"))) && text(card("P2").querySelector(".bd-pay")) === "Unpaid · on delivery");
  ok("sorted by due date with the rush first: " + cardsIn("ready").slice(0, 6).join(" "), cardsIn("ready").slice(0, 6).join(" ") === "R01 R04 R05 R06 R08 R09");
  ok("…the rush card has its pill", /RUSH/i.test(text(card("R01"))));
  ok("…orders with no due date last, oldest placed first", cardsIn("ready").slice(-2).join(" ") === "R03 R02");

  console.log("\n=== Filters and search (this visit only) ===");
  const allCards = () => [...d.querySelectorAll("#bdBoard [data-board-card]")].map(el => el.dataset.order).sort();
  const filt = (k) => d.querySelector(`[data-bd-filter="${k}"]`);
  let before = boards().length;
  keepShop = true; w.adminSetWorkingShop_("district"); await go("#orders/board"); await settle(); before = boards().length - 1;   // the menu bar's shop; the board is read again for it
  ok("shop is sent before limiting", lastBoard().orgIds?.join() === "district");
  ok("The menu bar's shop, Example School District: its cards only: " + allCards().join(" "), allCards().join(" ") === "M1 N2 R04 R08 R12 R16");
  ok("…no shop line on the cards (one shop shown)", !card("M1").querySelector(".bd-shop"));
  ok("…and the board was asked for once more, no more", boards().length === before + 1);
  keepShop = false; await go("#orders/board"); await settle();
  await setSel(filt("due"), "0");
  ok("business day sent before limiting", lastBoard().dueThrough === "2026-11-09");
  ok("Due today or late (on the business's day): " + allCards().join(" "), allCards().join(" ") === "N1 N2 R04 R05");
  await setSel(filt("due"), "7");
  ok("Due within a week: up to Nov 16 as well", allCards().join(" ") === "N1 N2 R04 R05 R06 R08 R09");
  await setSel(filt("due"), "");
  await setSel(filt("payment"), "pod");
  ok("Payment On delivery: the pay on delivery order only", allCards().join(" ") === "P2");
  await setSel(filt("payment"), "unpaid");
  ok("Payment Unpaid: " + allCards().join(" "), allCards().join(" ") === "N1 N2");
  await setSel(filt("payment"), "paid");
  ok("Payment Paid: not the unpaid ones", allCards().length > 20 && !allCards().includes("N1") && !allCards().includes("P2"));
  await setSel(filt("payment"), "");
  filt("rushOnly").checked = true; fire(filt("rushOnly"), "change"); await settle();
  ok("Rush only: the rush order", allCards().join(" ") === "R01");
  filt("rushOnly").checked = false; fire(filt("rushOnly"), "change"); await settle();
  const decoSel = filt("deco");
  ok("Decoration lists the shop's types after All types", [...decoSel.options].map(o => o.value).join(",") === ",embroidery,dtf");
  await setSel(filt("deco"), "dtf");
  ok("Decoration DTF: no order has it, so No orders match these filters.", allCards().length === 0 && text(d.querySelector(".bd-none")) === "No orders match these filters.");
  await setSel(filt("deco"), "");
  before = boards().length;
  filt("showCancelled").checked = true; fire(filt("showCancelled"), "change");
  await waitFor(() => card("X1")); await settle();
  ok("Show cancelled asks the server again, for cancelled and voided orders", boards().length === before + 1 && lastBoard().includeCancelled === true && lastBoard().cancelledDays === 14);
  ok("…and adds a Cancelled or voided column with the voided order", text(head("__cancelled").querySelector(".bd-col-label")) === "Cancelled or voided" && cardsIn("__cancelled").join() === "X1");
  filt("showCancelled").checked = false; fire(filt("showCancelled"), "change");
  await waitFor(() => !card("X1")); await settle();
  ok("…unticked: the column and the order go again", !head("__cancelled") && !card("X1"));
  const search = d.getElementById("bdSearch");
  search.value = "school district"; fire(search, "input");
  ok("Search waits for typing to pause", allCards().length > 20);
  await pause(260);
  ok("…then every word must match (the shop's name): " + allCards().join(" "), allCards().join(" ") === "M1 N2 R04 R08 R12 R16");
  search.value = "pat r1"; fire(search, "input"); await pause(260);
  ok("…the customer's name: " + allCards().join(" "), allCards().join(" ") === "R10 R11 R12 R13 R14 R15 R16");
  search.value = "N2"; fire(search, "input"); await pause(260);
  ok("…the order number", allCards().join(" ") === "N2");
  search.value = "nobody here"; fire(search, "input"); await pause(260);
  ok("…nothing found: No orders match these filters.", text(d.querySelector(".bd-none")) === "No orders match these filters.");
  search.value = ""; fire(search, "input"); await pause(260);
  ok("…cleared: every card again", allCards().length === 28);

  console.log("\n=== Refresh, and folding columns (kept on the account) ===");
  before = boards().length;
  d.getElementById("bdRefresh").click();
  ok("Refresh says Loading… while it asks", text(d.getElementById("bdUpdated")) === "Loading…");
  await settle();
  ok("…asks the server again and draws the answer", boards().length === before + 1 && !!card("N1") && text(d.getElementById("bdUpdated")) === "Updated 11:30 PM");
  head("completed").querySelector("[data-bd-collapse]").click();
  await pause(20);
  ok("unfolding Completed shows its card", !head("completed").classList.contains("bd-shut") && cardsIn("completed").join() === "C1" && head("completed").querySelector("[data-bd-collapse]").getAttribute("aria-expanded") === "true");
  ok("…a closed order has no aging and no LATE", !card("C1").querySelector(".bd-due-late"));
  ok("…the choice is saved on the account (no column folded on All steps)", prefsSaved.length > 0 && JSON.stringify(prefsSaved.slice(-1)[0].board.collapsed["all-steps"]) === "[]");
  ok("…and the toggle keeps the keyboard", d.activeElement === head("completed").querySelector("[data-bd-collapse]"));
  head("ready").querySelector("[data-bd-collapse]").click();
  await pause(20);
  ok("folding Ready to run: a thin column with 16, the head keeps 16 / 15", head("ready").classList.contains("bd-shut") && text(d.querySelector('[data-board-col="ready"] .bd-thin-n')) === "16" && count("ready") === "16 / 15");
  ok("…saved: " + JSON.stringify(prefsSaved.slice(-1)[0].board.collapsed["all-steps"]), JSON.stringify(prefsSaved.slice(-1)[0].board.collapsed["all-steps"]) === '["ready"]');
  d.querySelector('[data-board-col="ready"].bd-cell-thin').click();
  await pause(20);
  ok("clicking a thin column opens it again", !head("ready").classList.contains("bd-shut") && cardsIn("ready").length === 16);
  await go("#orders/board");
  await waitFor(() => card("N1")); await settle();
  ok("opened again, the board remembers Completed unfolded", !!card("C1"));
  head("completed").querySelector("[data-bd-collapse]").click();
  await pause(20);

  console.log("\n=== Views: picking one, the last one used, one that isn't yours ===");
  await setSel(d.getElementById("bdView"), "payments");
  await waitFor(() => head("pay-on-delivery")); await settle();
  ok("picking Payments to chase puts it in the address", w.location.hash === "#orders/board/payments");
  ok("…asks for that view's cards (by its id)", typeof lastBoard().viewId === "number" && lastBoard().viewId !== boards()[boards().length - 2].viewId);
  ok("…its columns: " + heads().map(h => text(h.querySelector(".bd-col-label"))).join(" | "),
    heads().map(h => h.dataset.boardColHead).join(",") === "not-paid,pay-on-delivery,balance-due,net30-owed");
  ok("…a column with a fact: Working, pay on delivery holds P2 only", cardsIn("pay-on-delivery").join() === "P2");
  ok("…its cards show the order total ($60.00) and how long they've waited (Today in this step)", text(card("P2").querySelector(".bd-total")) === "$60.00" &&
    text(card("P2").querySelector(".bd-aging")) === "Today in this step");
  ok("…sorted by when placed: oldest first", cardsIn("not-paid").join(" ") === "N1 N2");
  const offFoot = text(d.getElementById("bdFoot"));
  ok("…the open orders this view doesn't take are counted in the footer: " + offFoot, /^\d+ open orders aren't on this view$/.test(offFoot) && Number(offFoot.split(" ")[0]) === 25);
  ok("…saved as the view used last", prefsSaved.slice(-1)[0].board.viewId === "payments");
  await go("#orders/board");
  await waitFor(() => head("pay-on-delivery")); await settle();
  ok("the plain address opens the view used last (Payments to chase)", d.getElementById("bdView").value === "payments" && w.location.hash === "#orders/board/payments");
  await setSel(d.getElementById("bdView"), "all-steps");
  await waitFor(() => head("ready")); await settle();
  ok("back on the role's default view, the address is plain #orders/board", w.location.hash === "#orders/board");
  await go("#orders/board/production");
  await waitFor(() => head("packed") && d.querySelector('[data-lane-key="overdue"]')); await settle();
  ok("#orders/board/production opens that view by its name", d.getElementById("bdView").value === "production" && w.location.hash === "#orders/board/production");
  await go("#orders/board/nobody-s-view");
  await waitFor(() => /isn't one of yours/.test(toast())); await settle();
  ok("a view that isn't one of the role's: a message, and the default view", /That board view isn't one of yours — showing All steps\./.test(toast()) &&
    d.getElementById("bdView").value === "all-steps" && w.location.hash === "#orders/board");

  console.log("\n=== ⚙ Views ===");
  d.getElementById("bdViews").click();
  await waitFor(() => d.querySelector(".admin-modal"), 3000);
  ok("⚙ Views opens the views window", !!d.querySelector(".admin-modal") && /views/i.test(text(d.querySelector(".admin-modal"))));
  d.querySelectorAll(".admin-modal-overlay, .admin-modal").forEach(m => m.remove());
  let ctxSeen = null;
  w.boardEditViews_ = (ctx) => { ctxSeen = ctx; };
  d.getElementById("bdViews").click();
  ok("…a page that brings its own editor (boardEditViews_) gets the views, the view and the cards", ctxSeen && ctxSeen.view.key === "all-steps" && ctxSeen.views.length === 6 && ctxSeen.orders.length > 20 && ctxSeen.api === w.__board);
  w.boardEditViews_ = undefined;
  ctxSeen = null;
  w.__boardHooks.editViews = (ctx) => { ctxSeen = ctx; };
  d.getElementById("bdViews").click();
  ok("…and the editViews hook comes first", ctxSeen && ctxSeen.view.key === "all-steps");
  delete w.__boardHooks.editViews;
  const keepEditor = w.ensureBoardViewsEditor_;
  w.eval("ensureBoardViewsEditor_ = undefined;");
  d.getElementById("bdViews").click();
  await pause(10);
  ok("…without the editor: The views editor isn't available.", /The views editor isn't available\./.test(toast()));
  w.ensureBoardViewsEditor_ = keepEditor;
  w.eval("ensureBoardViewsEditor_ = window.ensureBoardViewsEditor_;");
  // After a save in the editor, the board reads the views again and stays on the same view.
  let onChange = null;
  const keepOpen = w.openBoardViewsEditor;
  w.openBoardViewsEditor = (o) => { onChange = o.onChange; ctxSeen = o; };
  d.getElementById("bdViews").click();
  await waitFor(() => onChange);
  ok("…the editor is opened on this view (its id) with the cards for its counts", typeof ctxSeen.viewId === "number" && ctxSeen.orders.length > 20);
  const saved = await call({ action: "saveBoardView", name: "Example lanes", definition: { lanes: "shop", columns: [{ key: "open", label: "Open work", steps: ["readyToRun", "inProduction", "made"] }] } });
  const lists = sent.filter(b => b.action === "listBoardViews").length;
  await onChange();
  await settle();
  ok("…after a save: the views read again, the new one listed, the board still on All steps", sent.filter(b => b.action === "listBoardViews").length === lists + 1 &&
    [...d.getElementById("bdView").options].some(o => o.textContent === "Example lanes") && d.getElementById("bdView").value === "all-steps" && !!head("ready"));
  w.openBoardViewsEditor = keepOpen;

  console.log("\n=== Lanes ===");
  const viewId = saved.body.viewId;
  const laneView = async (def) => {
    await call({ action: "saveBoardView", viewId, name: "Example lanes", definition: def });
    await go("#orders/board/" + viewId);
    await waitFor(() => head(def.columns[0].key)); await settle();
    return [...d.querySelectorAll("#bdBoard .bd-lane")].map(s => text(s.querySelector(".bd-lane-head")));
  };
  const COLS = [{ key: "open", label: "Open work", steps: ["readyToRun", "inProduction", "made"] }];
  let lanes = await laneView({ lanes: "shop", columns: COLS });
  ok("by shop, in name order, with each lane's count: " + lanes.join(" | "), lanes.join("|") === "▾ Example Club 13|▾ Example School District 5");
  ok("…the cards don't repeat the shop (the lane says it)", !card("R01").querySelector(".bd-shop"));
  ok("…a view opened by its id keeps its id in the address", w.location.hash === "#orders/board/" + viewId);
  lanes = await laneView({ lanes: "rush", columns: COLS });
  ok("by rush: " + lanes.join(" | "), lanes.join("|") === "▾ Rush 1|▾ Not rush 17");
  lanes = await laneView({ lanes: "payment", columns: [{ key: "open", label: "Open", steps: ["unpaid", "packedToShip"] }] });
  ok("by payment, every lane even when empty: " + lanes.join(" | "), lanes.join("|") === "▾ Paid 1|▾ On delivery 1|▾ Net 30 0|▾ Unpaid 2");
  tweak.getBoardOrders = (b, a) => { for (const o of a.orders || []) { if (o.orderId === "R01") o.decorations = ["embroidery", "dtf"]; if (o.orderId === "R02") o.decorations = JSON.stringify([]); } };
  lanes = await laneView({ lanes: "decoration", columns: COLS });
  delete tweak.getBoardOrders;
  ok("by decoration, in the types' order, then Mixed and No decoration: " + lanes.join(" | "), lanes.join("|") === "▾ Embroidery 16|▾ Mixed 1|▾ No decoration 1");
  lanes = await laneView({ lanes: "customer", columns: COLS });
  ok("by customer: the 8 with the most cards, then Everyone else (" + lanes.join(" | ") + ")", lanes.join("|") === "▾ Pat I1 1|▾ Pat M1 1|▾ Pat R01 1|▾ Pat R02 1|▾ Pat R03 1|▾ Pat R04 1|▾ Pat R05 1|▾ Pat R06 1|▾ Everyone else 10");
  lanes = await laneView({ lanes: "due", columns: COLS, sortInColumn: "customer", catchAll: { label: "Everything else" } });
  ok("by due date on the business's day (Nov 9 is Today, not Overdue): " + lanes.join(" | "), lanes.join("|") === "▾ Overdue 2|▾ Today 2|▾ This week 2|▾ Later 3|▾ No due date 19");
  ok("a catch-all column takes every other open order, so no footer", text(head("__other").querySelector(".bd-col-label")) === "Everything else" && text(d.getElementById("bdFoot")) === "" &&
    d.querySelectorAll('[data-board-col="__other"] [data-board-card]').length === 10 && !d.querySelector('[data-board-col="__other"] [data-board-card][data-order="C1"]'));
  ok("…sorted by customer name", [...d.querySelectorAll('[data-lane="none"][data-board-col="open"] [data-board-card]')].map(el => el.dataset.order).join(" ") === "I1 M1 R02 R03 R10 R11 R12 R13 R14 R15 R16");
  const laneBtn = d.querySelector('[data-bd-lane="none"]');
  laneBtn.click(); await pause(20);
  ok("folding a lane hides its row, keeps its count, and is saved", !d.querySelector('[data-lane-key="none"] .bd-row') && /No due date 19/.test(text(d.querySelector('[data-bd-lane="none"]'))) &&
    d.querySelector('[data-bd-lane="none"]').getAttribute("aria-expanded") === "false" && JSON.stringify(prefsSaved.slice(-1)[0].board.lanesCollapsed[String(viewId)]) === '["none"]' &&
    d.activeElement === d.querySelector('[data-bd-lane="none"]'));
  d.querySelector('[data-bd-lane="none"]').click(); await pause(20);
  ok("…and unfolding brings it back", !!d.querySelector('[data-lane-key="none"] .bd-row'));
  lanes = await laneView({ lanes: "none", sortInColumn: "aging", cardFields: ["id", "aging", "placed", "pills"], columns: COLS });
  ok("sorted by how long they've waited: the longest first (" + cardsIn("open").slice(0, 2).join(" ") + ")", cardsIn("open").slice(0, 2).join(" ") === "R03 R02");
  ok("…aging: 7d in this step is red, 4d amber, a fresh card neither", text(card("R03").querySelector(".bd-aging")) === "7d in this step" && card("R03").classList.contains("bd-age-red") &&
    text(card("R02").querySelector(".bd-aging")) === "4d in this step" && card("R02").classList.contains("bd-age-amber") && !card("R04").className.includes("bd-age"));
  ok("…the fields the view asks for only: no customer, due, pieces or payment; Placed Nov 6", !card("R04").querySelector(".bd-card-name") && !card("R04").querySelector(".bd-due") &&
    !card("R04").querySelector(".bd-qty") && !card("R04").querySelector(".bd-pay") && /Placed /.test(text(card("I1").querySelector(".bd-placed"))) && text(card("M1").querySelector(".bd-placed")) === "Placed Nov 1");
  await laneView({ lanes: "none", columns: [{ key: "open", label: "Open work", steps: ["readyToRun", "inProduction", "made"], agingDays: 1 }], cardFields: ["id", "aging"] });
  ok("a column's own aging days: amber after 1 day, red after 2", card("I1").classList.contains("bd-age-amber") && card("R02").classList.contains("bd-age-red") && !card("R04").className.includes("bd-age"));

  console.log("\n=== What a card says it waits on, worked out from the row ===");
  const card0 = { orgId: "club", orgName: "Example Club", customerName: "Pat Example", placedAt: ago(3), dueDate: "", stepAt: ago(1), decorations: [], paid: true };
  const rows = [
    { orderId: "W1", step: "poNeeded", net30: true, poStatus: "PO needed", paid: false, facts: { net30: true } },
    { orderId: "W2", step: "garmentsWaiting", ownWaiting: 2, ownLines: 3, facts: { ownGarments: true } },
    { orderId: "W3", step: "garmentsWaiting", ownWaiting: 0, facts: { ownGarments: true } },
    { orderId: "W4", step: "blanksToOrder", designsMissing: 2, verification: "revision" },
    { orderId: "W5", step: "readyToRun", verification: "pending", verificationSentAt: ago(3), facts: { labelCreated: true, rushPayByPassed: true, designsMissing: true } },
    { orderId: "W6", step: "proofOut", verificationSentAt: ago(2) },
    { orderId: "W7", step: "made", blockers: [{ key: "hold", text: "Example hold" }, "Checked by Pat"], source: "csv", facts: { imported: true, fromQuote: true }, fundraiserId: "f1",
      totalCents: 1234, qty: 1, pieces: undefined },
    { orderId: "W8", step: "packedToShip", paid: false, balanceDue: 25, facts: {} },
    { orderId: "W9", step: "shipped", facts: { labelCreated: true } },
    { orderId: "W10", step: "voided", facts: {} },
  ].map(r => Object.assign({}, card0, r));
  as("admin");
  w.eval("applyFeatures_({ ownGarments: true })");
  await call({ action: "saveBoardView", viewId, name: "Example lanes", definition: { lanes: "none", cardFields: ["id", "qty", "payment", "blockers", "total", "pills"],
    columns: [{ key: "work", label: "Work", steps: ["poNeeded", "garmentsWaiting", "blanksToOrder", "readyToRun", "proofOut", "made", "packedToShip", "shipped", "voided"] }] } });
  tweak.getBoardOrders = (b, a) => { if (!b.ids) a.orders = rows.map(r => JSON.parse(JSON.stringify(r))); };
  await go("#orders/board/" + viewId);
  await waitFor(() => card("W1")); await settle();
  const waits = (id) => [...card(id).querySelectorAll(".bd-blockers li")].map(text).join(" · ");
  ok("Net 30 with no PO: PO needed", waits("W1") === "PO needed");
  ok("the customer's garments: Waiting on garments (2 of 3 lines)", waits("W2") === "Waiting on garments (2 of 3 lines)");
  ok("…or, without the counts, Waiting on garments", waits("W3") === "Waiting on garments");
  ok("designs not uploaded and changes asked for: " + waits("W4"), waits("W4") === "2 order designs not uploaded · Changes requested");
  ok("more than two: the first two, then +2 with the rest in its title: " + waits("W5"), waits("W5") === "Order design not uploaded · Proof out 3d · +2" &&
    card("W5").querySelector(".bd-blockers-more").getAttribute("title") === "Label created, not shipped · Pay-by passed");
  ok("a proof out 2 days: Proof out 2d", waits("W6") === "Proof out 2d");
  ok("the server's own list when it sends one", waits("W7") === "Example hold · Checked by Pat");
  ok("…the pills: Imported, From quote, Fundraiser", [...card("W7").querySelectorAll(".bd-pill")].map(text).join("|") === "Imported|From quote|Fundraiser");
  ok("…a total sent in cents, and 1 piece", text(card("W7").querySelector(".bd-total")) === "$12.34" && text(card("W7").querySelector(".bd-qty")) === "1 piece");
  ok("packed with money owed: Balance due $25.00", waits("W8") === "Balance due $25.00");
  ok("shipped: no Label created, not shipped", !card("W9").querySelector(".bd-blockers"));
  ok("a voided order in a column that names its step: still hidden until Show cancelled", !card("W10"));
  ok("the Net 30 order's payment: Unpaid · Net 30", text(card("W1").querySelector(".bd-pay")) === "Unpaid · Net 30" && card("W1").querySelector(".bd-pay").classList.contains("bd-pay-net30"));
  delete tweak.getBoardOrders;

  console.log("\n=== A view's own filters, and a view sent as text ===");
  const fview = (await call({ action: "saveBoardView", name: "Example filters", definition: { lanes: "none", columns: COLS,
    filters: { orgIds: ["district"], decorations: ["embroidery"], dueWithinDays: 7, payment: ["paid"], rushOnly: false } } })).body.viewId;
  tweak.listBoardViews = (b, a) => { for (const v of a.views || []) v.definition = JSON.stringify(v.definition); };
  await go("#orders/board/" + fview);
  await waitFor(() => d.querySelector('[data-bd-filter="deco"]') && d.querySelector('[data-bd-filter="deco"]').value === "embroidery"); await settle();
  ok("the view's decoration, due and payment start the filters", d.querySelector('[data-bd-filter="deco"]').value === "embroidery" &&
    d.querySelector('[data-bd-filter="due"]').value === "7" && d.querySelector('[data-bd-filter="payment"]').value === "paid");
  ok("…and with the menu bar on All shops the view's own shop narrows the cards: " + allCards().join(" "), allCards().join(" ") === "R04 R08");
  delete tweak.listBoardViews;
  // The views window saves new starting filters for this view: the board starts from them, not this visit's old ones.
  {
    let changed = null;
    const keep = w.openBoardViewsEditor;
    w.openBoardViewsEditor = (o) => { changed = o.onChange; };
    d.getElementById("bdViews").click();
    await waitFor(() => changed);
    await call({ action: "saveBoardView", viewId: fview, name: "Example filters", definition: { lanes: "none", columns: COLS, filters: { orgIds: ["district", "league"] } } });
    await changed();
    await settle();
    w.openBoardViewsEditor = keep;
    ok("after the views window saves new filters, the board starts from them (no decoration, due or payment left over)",
      d.querySelector('[data-bd-filter="deco"]').value === "" && d.querySelector('[data-bd-filter="due"]').value === "" && d.querySelector('[data-bd-filter="payment"]').value === "");
    ok("a view's Shops filter of two shops is kept: only their cards (" + allCards().join(" ") + ")", allCards().join(" ") === "M1 R04 R08 R12 R16");
    keepShop = true; w.adminSetWorkingShop_("club"); await go("#orders/board/" + fview); await settle();
    ok("…and a shop picked in the menu bar shows just that shop's, whatever the view names", allCards().length === 13 && !allCards().includes("M1"));
    keepShop = false; await go("#orders/board/" + fview); await settle();
  }

  console.log("\n=== Coming up: folded columns, and a step a switched-off feature can't reach ===");
  as("production");
  w.eval("applyFeatures_({})");
  await go("#orders/board/coming-up");
  await waitFor(() => head("design")); await settle();
  ok("every column starts folded: " + heads().map(h => h.dataset.boardColHead).join(", "), heads().every(h => h.classList.contains("bd-shut")) && heads().length === 3);
  ok("…Garments to check in is left out while Customer-supplied garments is off", !head("garments"));
  ok("…a thin column still shows how many: Blanks ordered 1", text(d.querySelector('[data-board-col="blanks-ordered"] .bd-thin-n')) === "1");

  console.log("\n=== Choices kept in this browser when signed in without an account ===");
  as("admin");
  w.eval("adminMe = { role: 'admin' }; adminPrefs = null;");
  try { w.localStorage.removeItem("odd_board"); } catch (e) { /* none */ }
  await go("#orders/board");
  await waitFor(() => head("completed")); await settle();
  const saves = prefsSaved.length;
  head("made").querySelector("[data-bd-collapse]").click(); await pause(20);
  const kept = JSON.parse(w.localStorage.getItem("odd_board") || "null");
  ok("folding a column is kept in this browser, not sent to an account", prefsSaved.length === saves && kept && JSON.stringify(kept.collapsed["all-steps"]) === '["completed","made"]');
  await go("#orders/board");
  await waitFor(() => head("made")); await settle();
  ok("…and read back from there", head("made").classList.contains("bd-shut"));
  as("admin");
  const many = {}; for (let i = 1; i <= 21; i++) many["v" + i] = [];
  w.eval("adminPrefs = { board: { viewId: 'all-steps', collapsed: " + JSON.stringify(many) + ", lanesCollapsed: {} } };");
  await go("#orders/board");
  await waitFor(() => head("made")); await settle();
  head("made").querySelector("[data-bd-collapse]").click(); await pause(20);
  const kept2 = prefsSaved.slice(-1)[0].board;
  ok("only the 20 views used last are kept", Object.keys(kept2.collapsed).length === 20 && "all-steps" in kept2.collapsed && !("v1" in kept2.collapsed) && !("v2" in kept2.collapsed) && kept2.viewId === "all-steps");
  head("made").querySelector("[data-bd-collapse]").click(); await pause(20);

  console.log("\n=== Back office: its own view, with money, no ⚙ Views ===");
  as("staff");
  await go("#orders/board");
  await waitFor(() => head("to-ship")); await settle();
  ok("Back office opens on its Back office view; it has two views", d.getElementById("bdView").value === "back-office" && d.getElementById("bdView").options.length === 2);
  ok("…no ⚙ Views (Back office reads views, doesn't change them)", !d.getElementById("bdViews"));
  ok("…its columns keep ship and pickup apart: " + heads().map(h => text(h.querySelector(".bd-col-label"))).join(" | "),
    cardsIn("to-ship").sort().join() === "P1,P2" && cardsIn("pickup").sort().join() === "K1,K2");
  ok("…the PO to check column is left out while no order is on Net 30", !head("po") && !!head("not-paid"));
  ok("…card totals and column money (Back office sees payments)", text(card("P1").querySelector(".bd-total")) === "$60.00" && text(head("to-ship").querySelector(".bd-money")) === "$120.00");
  ok("…Completed (7 days) asked for 7 days back", lastBoard().completedDays === 7 && head("completed").classList.contains("bd-shut"));
  ok("…every open order is on it: no footer", text(d.getElementById("bdFoot")) === "");

  console.log("\n=== Production: its own view, by due date, no money anywhere ===");
  as("production");
  let pmoney = null;
  // As if an older server sent the money anyway, without saying whether: the page still shows none to a role without Payments.
  tweak.getBoardOrders = (b, a) => { pmoney = a.money; delete a.money; for (const o of a.orders || []) { o.total = 60; o.balanceDue = 60; } };
  await go("#orders/board");
  await waitFor(() => head("packed") && d.querySelector('[data-lane-key="overdue"]')); await settle();
  ok("Production opens on its Production view, three views to pick from", d.getElementById("bdView").value === "production" && d.getElementById("bdView").options.length === 3);
  ok("…the server sent no money for Production", pmoney === false);
  ok("…no ⚙ Views", !d.getElementById("bdViews"));
  ok("…columns: Ready to run, In production, Made, QA'd and packed", heads().map(h => text(h.querySelector(".bd-col-label"))).join("|") === "Ready to run|In production|Made|QA'd and packed");
  const plane = [...d.querySelectorAll("#bdBoard .bd-lane")].map(s => text(s.querySelector(".bd-lane-head")));
  ok("…lanes by due date, every one shown: " + plane.join(" | "), plane.join("|") === "▾ Overdue 1|▾ Today 1|▾ This week 2|▾ Later 3|▾ No due date 15");
  const pText = text(d.getElementById("bdBoard"));
  ok("…no money: no totals, no column money, no Balance due, no $", !/\$/.test(pText) && !d.querySelector(".bd-money, .bd-total") && !/Balance due/.test(pText));
  ok("…aging on the cards: 7d in this step, 4d, Today", text(card("R03").querySelector(".bd-aging")) === "7d in this step" && text(card("R02").querySelector(".bd-aging")) === "4d in this step" &&
    text(card("R05").querySelector(".bd-aging")) === "Today in this step");
  ok("…no payment on the cards (the view leaves it out)", !d.querySelector("#bdBoard .bd-pay"));
  const pfoot = d.getElementById("bdOffView");
  ok("…the open orders not on it, in the footer: " + text(pfoot), text(pfoot) === "6 open orders aren't on this view");
  pfoot.click();
  await waitFor(() => d.querySelector(".bd-off-open"));
  const modal = d.querySelector(".bd-off-open").closest(".admin-modal") || d.querySelector(".admin-modal");
  const offRows = [...d.querySelectorAll(".bd-off-open")].map(b => b.dataset.order).sort();
  ok("…the footer opens a list of them: " + offRows.join(" "), offRows.join(" ") === "B1 D1 N1 N2 O1 S1");
  ok("…with each one's shop and step, and no ⚙ Views hint for Production", /6 open orders not on this view/.test(text(modal)) && /No column of "Production" takes these orders' steps\. They are on the Orders list\./.test(text(modal)) &&
    /Example School District/.test(text(modal)) && /Blanks to order/.test(text(modal)));
  d.querySelectorAll(".admin-modal-overlay, .admin-modal").forEach(m => m.remove());
  delete tweak.getBoardOrders;
  const search2 = d.getElementById("bdSearch");
  search2.value = "S1"; fire(search2, "input"); await pause(260);
  ok("one order off the view: 1 open order isn't on this view", text(d.getElementById("bdOffView")) === "1 open order isn't on this view");
  search2.value = ""; fire(search2, "input"); await pause(260);
  d.querySelector('[data-bd-lane="overdue"]').click(); await pause(20);
  ok("folding the Overdue lane (saved per view)", !d.querySelector('[data-lane-key="overdue"] .bd-row') && JSON.stringify(prefsSaved.slice(-1)[0].board.lanesCollapsed.production) === '["overdue"]');
  d.querySelector('[data-bd-lane="overdue"]').click(); await pause(20);

  console.log("\n=== An answer that says no money: none shown, whatever the role ===");
  as("admin");
  tweak.getBoardOrders = (b, a) => { a.money = false; };
  await go("#orders/board");
  await waitFor(() => card("N1")); await settle();
  ok("money: false from the server hides the column money and Balance due for an admin too", !d.querySelector(".bd-money") && !/Balance due/.test(text(card("P2"))));
  delete tweak.getBoardOrders;

  console.log("\n=== Many cards: 50 at first, then 40 more at a time ===");
  const extra = Array.from({ length: 93 }, (_, i) => ({ orderId: "MX" + String(i).padStart(3, "0"), orgId: "club", orgName: "Example Club", customerName: "Pat Many", placedAt: ago(30 - i / 10),
    dueDate: "", step: "made", stepAt: ago(1), facts: {}, pieces: 1, decorations: [], paid: true }));
  tweak.getBoardOrders = (b, a) => { if (!b.ids) a.orders = (a.orders || []).concat(JSON.parse(JSON.stringify(extra))); };
  await go("#orders/board");
  await waitFor(() => card("MX000")); await settle();
  const madeCount = () => cardsIn("made").length;
  ok("a column of 94: 50 cards drawn and Show 40 more", madeCount() === 50 && text(d.querySelector('[data-board-col="made"] .bd-show-more')) === "Show 40 more" && count("made") === "94");
  d.querySelector('[data-board-col="made"] .bd-show-more').click(); await pause(20);
  ok("…then 90 and Show 4 more", madeCount() === 90 && text(d.querySelector('[data-board-col="made"] .bd-show-more')) === "Show 4 more");
  d.querySelector('[data-board-col="made"] .bd-show-more').click(); await pause(20);
  ok("…then all 94, no button", madeCount() === 94 && !d.querySelector('[data-board-col="made"] .bd-show-more'));
  ok("…a row sent without facts or a due date: no due line, payment Paid", !card("MX000").querySelector(".bd-due") && text(card("MX000").querySelector(".bd-pay")) === "Paid");
  w.__board.redraw();
  ok("…the cell keeps what was shown on a redraw this visit", madeCount() === 94);
  delete tweak.getBoardOrders;

  console.log("\n=== When the server can't answer ===");
  tweak.getBoardOrders = () => ({ status: 500, body: { status: "error", message: "Example outage" } });
  d.getElementById("bdRefresh").click();
  await waitFor(() => d.querySelector("[data-bd-retry]")); await settle();
  ok("the board can't load: the reason and Try again", /Couldn't load the board: Example outage\. Try again/.test(text(d.getElementById("bdStatus"))));
  ok("…the cards it had stay", !!card("N1"));
  delete tweak.getBoardOrders;
  d.querySelector("[data-bd-retry]").click();
  await waitFor(() => !d.querySelector("[data-bd-retry]")); await settle();
  ok("…Try again loads it and the message goes", text(d.getElementById("bdStatus")) === "" && !!card("N1"));
  tweak.getBoardOrders = (b, a) => { a.more = true; };
  d.getElementById("bdRefresh").click(); await settle();
  ok("overflow links to Orders", !!d.querySelector('#bdStatus a[href="#orders"]'));
  let releasePoll;
  tweak.getBoardOrders = b => b.openOffset
    ? { status: 503, body: { status: "error", message: "Page unavailable" } }
    : new Promise(resolve => { releasePoll = resolve; });
  runPolls(); await waitFor(() => releasePoll);
  d.querySelector('[data-bd-page="1"]').click(); await settle();
  ok("Next during an automatic refresh requests page two", lastBoard().openOffset === 1500);
  releasePoll(); await settle();
  ok("a late refresh cannot erase the failed navigation", !!card("N1") && !!d.querySelector("[data-bd-retry]"));
  delete tweak.getBoardOrders;
  runPolls(); await settle();
  d.querySelector("[data-bd-retry]").click(); await settle();
  ok("retry requests page two even after another automatic refresh", lastBoard().openOffset === 1500 && !card("N1"));
  ok("an empty second page explains how to return", /No open orders remain on this page.*Previous/.test(text(d.getElementById("bdStatus"))));
  d.getElementById("bdRefresh").click(); await settle();
  ok("refresh stays on the current page", lastBoard().openOffset === 1500);
  tweak.getBoardOrders = b => !b.openOffset ? { status: 503, body: { status: "error", message: "Unavailable" } } : undefined;
  d.querySelector('[data-bd-page="-1"]').click(); await settle();
  delete tweak.getBoardOrders;
  d.querySelector("[data-bd-retry]").click(); await settle();
  ok("retrying previous restores the first page", !lastBoard().openOffset && !!card("N1"));
  tweak.listBoardViews = () => ({ status: 500, body: { status: "error", message: "Example outage" } });
  await go("#orders/board/payments");
  await waitFor(() => card("N1")); await settle();
  ok("the views can't be read: the built-in All steps, and a note saying so", /The saved views couldn't be loaded, so this is the built-in "All steps" view\./.test(text(d.getElementById("bdStatus"))) && !!head("ready"));
  ok("…its columns as shipped (Paid · blanks to order)", text(head("blanks-to-order").querySelector(".bd-col-label")) === "Paid · blanks to order" && heads().length === 11);
  ok("…only one view, so no View list", d.getElementById("bdView").closest("label").style.display === "none");
  ok("…the cards asked for without a view", !("viewId" in lastBoard()) && lastBoard().completedDays === 14);
  ok("…and the address it asked for isn't one it has: the message", /isn't one of yours — showing All steps/.test(toast()));
  delete tweak.listBoardViews;

  console.log("\n=== Fresh every 90 seconds, while the board is on screen and nothing is in the way ===");
  await go("#orders/board");
  await waitFor(() => card("N1")); await settle();
  ok("one 90-second refresh is running", polls.size === 1);
  let n0 = boards().length;
  runPolls(); await settle();
  ok("after 90 seconds the board asks again", boards().length === n0 + 1);
  ok("the timer checks the snapshot and keeps the cards", !!lastBoard().known?.key && !!card("N1"));
  const cached = w.__board.order("club", "N1");
  sql("INSERT INTO order_presence VALUES ('N1', 887, 'Kim', 'editing', ?)", [new Date(NOW).toISOString()]);
  runPolls(); await settle();
  ok("a viewer appears without replacing the card data", w.__board.order("club", "N1") === cached && text(card("N1")).includes("Kim is editing"));
  sql("DELETE FROM order_presence WHERE userId=887");
  runPolls(); await settle();
  ok("a viewer leaves without replacing the card data", w.__board.order("club", "N1") === cached && !text(card("N1")).includes("Kim is editing"));
  const originalName = w.__board.order("club", "N1").customerName;
  const others = w.__board.orders().filter(o => o.orderId !== "N1");
  sql("UPDATE orders SET customerName='Changed elsewhere' WHERE orderId='N1'");
  runPolls(); await settle();
  ok("another session changed the order: next poll shows it", text(card("N1")).includes("Changed elsewhere"));
  ok("…and every other card is the one already there (only the changed order came)", !!lastBoard().delta && others.length > 5 && others.every(o => w.__board.orders().includes(o)));
  const placed = () => w.__board.orders().filter(o => !["completed", "cancelled", "voided"].includes(o.step)).map(o => o.placedAt);
  sql("INSERT INTO orders (orderId,orgId,customerName,contact,placedAt) VALUES ('N9','club','Late Arrival','','2020-01-01T00:00:00.000Z')");
  sql("INSERT INTO order_items (orderId,orgId,name,type,qty) VALUES ('N9','club','Tee','shirt',2)");
  runPolls(); await settle();
  ok("a new order gets its card, in the order they were placed", text(card("N9")).includes("Late Arrival") && w.__board.orders()[0].orderId === "N9" &&
    placed().join() === placed().slice().sort().join());
  sql("UPDATE orders SET voidedAt=? WHERE orderId='N9'", [new Date(NOW).toISOString()]);
  runPolls(); await settle();
  ok("an order voided elsewhere leaves the board", !card("N9") && !w.__board.order("club", "N9") && others.every(o => w.__board.orders().includes(o)));
  // The in-stock note of a card nobody touched follows the shelf.
  const waiting = w.__board.orders().filter(o => o.step === "blanksToOrder"), note = waiting.length && waiting[0].orderId;
  tweak.getBoardOrders = (b, a) => { if (a.delta) a.inStock = [note]; };
  sql("UPDATE orders SET customerName='Again' WHERE orderId='N1'");
  runPolls(); await settle();
  ok("another order's blanks are in stock now: its card says so", waiting.length > 0 && waiting[0].blanksInStock === true && text(card(note)).includes("Blanks are in stock"));
  tweak.getBoardOrders = (b, a) => { if (a.delta) a.inStock = []; };
  sql("UPDATE orders SET customerName='And again' WHERE orderId='N1'");
  runPolls(); await settle();
  ok("…and no longer, once they are spoken for", !waiting[0].blanksInStock && !text(card(note)).includes("Blanks are in stock"));
  // A failed stock check clears even unchanged cards and withholds the snapshot.
  tweak.getBoardOrders = (b, a) => { if (a.delta) a.inStock = [note]; };
  sql("UPDATE orders SET customerName='Restocked' WHERE orderId='N1'");
  runPolls(); await settle();
  ok("the badge is back before the outage", text(card(note)).includes("Blanks are in stock"));
  tweak.getBoardOrders = (b, a) => { if (a.delta) { a.inStock = []; a.snapshot = null; } };
  sql("UPDATE orders SET customerName='Outage' WHERE orderId='N1'");
  runPolls(); await settle();
  ok("the outage clears stale badges without losing the card", card(note) && !text(card(note)).includes("Blanks are in stock"));
  delete tweak.getBoardOrders;
  runPolls(); await settle();
  ok("the next timer reads the board in full", !lastBoard().known && !lastBoard().delta);
  runPolls(); await settle();
  ok("normal polling resumes after recovery", !!lastBoard().known?.key);
  sql("INSERT INTO order_presence VALUES ('N1', 887, 'Kim', 'editing', ?)", [new Date(NOW).toISOString()]);
  sql("UPDATE orders SET customerName='With Kim' WHERE orderId='N2'");
  runPolls(); await settle();
  ok("changes elsewhere bring who has the other orders open", text(card("N1")).includes("Kim is editing"));
  sql("DELETE FROM order_presence WHERE userId=887");
  // More open orders than a page holds, after a change: the next check asks for the page afresh.
  tweak.getBoardOrders = (b, a) => { a.max = 2; };
  d.getElementById("bdRefresh").click(); await settle();
  sql("UPDATE orders SET customerName='Over the page' WHERE orderId='N1'");
  runPolls(); await settle();
  runPolls(); await settle();
  ok("more open orders than one page: the next check reads the page whole", !lastBoard().known);
  tweak.getBoardOrders = (b, a) => { a.max = 1500; };
  d.getElementById("bdRefresh").click(); await settle();
  delete tweak.getBoardOrders;
  // One card asked for, its answer late; meanwhile someone else changes the order and the whole board is read.
  {
    const usual = w.fetch;
    const lateRead = async (times) => {
      let held = 0; const release = [];
      w.fetch = async (u, init) => {
        const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {}, r = await usual(u, init);
        if (b.action === "getBoardOrders" && b.ids && held < times) { held++; const j = await r.json(); await new Promise(go => release.push(go)); return { ...r, ok: r.ok, status: r.status, json: async () => j, text: async () => JSON.stringify(j) }; }
        return r;
      };
      const done = w.__board.refresh([["club", "N1"]]);
      for (let i = 0; i < times; i++) {
        await waitFor(() => release.length > i);
        sql("UPDATE orders SET customerName=? WHERE orderId='N1'", ["Newer " + i]);
        d.getElementById("bdRefresh").click(); await settle();
        release[i]();
      }
      await done; await settle(); w.fetch = usual;
    };
    await lateRead(1);
    ok("a late answer for one card doesn't put back what the board has read since", w.__board.order("club", "N1").customerName === "Newer 0");
    await lateRead(3);
    runPolls(); await settle();
    ok("…and if that keeps happening, the next check reads every card", !lastBoard().known && w.__board.order("club", "N1").customerName === "Newer 2");
  }
  sql("UPDATE orders SET customerName=? WHERE orderId='N1'", [originalName]);
  d.getElementById("bdRefresh").click(); await settle();
  ok("manual refresh requests fresh cards unconditionally", !lastBoard().known && w.__board.order("club", "N1").customerName === originalName);
  // A day later (Production's view, which shows aging): the cards have waited a day longer, and a due date of today is late.
  as("production");
  await go("#orders/board/production");
  await waitFor(() => card("R05")); await settle();
  ok("Production, tonight: R05 has just arrived (Today in this step), due today", text(card("R05").querySelector(".bd-aging")) === "Today in this step" && !!d.querySelector('[data-lane="today"] [data-board-card][data-order="R05"]'));
  NOW += 864e5;
  runPolls(); await settle();
  ok("…90 seconds after a day has passed: 1d in this step, and it is Overdue (LATE · Nov 9)", text(card("R05").querySelector(".bd-aging")) === "1d in this step" &&
    !!d.querySelector('[data-lane="overdue"] [data-board-card][data-order="R05"]') && text(card("R05").querySelector(".bd-due-late")) === "LATE · Nov 9" && text(d.getElementById("bdUpdated")) === "Updated 11:30 PM");
  NOW -= 864e5;
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("N1")); await settle();
  let vis = "hidden";
  Object.defineProperty(d, "visibilityState", { configurable: true, get: () => vis });
  n0 = boards().length;
  runPolls(); await settle();
  ok("…not while the tab is hidden", boards().length === n0);
  vis = "visible";
  w.__board.setPending("club", "N1", "Moving…");
  runPolls(); await settle();
  ok("…not while a card is being moved", boards().length === n0);
  ok("a card being moved: dimmed, busy, with what is happening", card("N1").classList.contains("bd-pending") && card("N1").getAttribute("aria-busy") === "true" && text(card("N1").querySelector(".bd-pending-note")) === "Moving…");
  w.__board.setPending("club", "N1", true);
  ok("…true says Saving…", text(card("N1").querySelector(".bd-pending-note")) === "Saving…");
  w.__board.setPending("club", "N1", null);
  ok("…null clears it", !card("N1").classList.contains("bd-pending") && !card("N1").hasAttribute("aria-busy"));
  const menuBox = d.createElement("div"); menuBox.className = "bd-menu"; d.body.appendChild(menuBox);
  runPolls(); await settle();
  ok("…not while a menu is open", boards().length === n0);
  menuBox.remove();
  const keepBusy = w.__boardHooks.busy;
  w.__boardHooks.busy = () => true;
  runPolls(); await settle();
  ok("…not while a card is held (the moves say busy)", boards().length === n0);
  w.__boardHooks.busy = () => { throw new Error("broken"); };
  runPolls(); await settle();
  ok("…a moves script that fails to answer doesn't stop it", boards().length === n0 + 1);
  w.__boardHooks.busy = keepBusy;
  n0 = boards().length;
  NOW += 120000;
  fire(d, "visibilitychange", { bubbles: false });
  await settle();
  ok("coming back to the tab after more than 90 seconds: fresh at once", boards().length === n0 + 1);
  fire(d, "visibilitychange", { bubbles: false });
  await settle();
  ok("…but not again right after", boards().length === n0 + 1);
  NOW -= 120000;

  console.log("\n=== Some cards afresh after an action (what admin.js's order handlers call) ===");
  sql("UPDATE orders SET paid = 1, digitizingCompleteAt = ?, designApprovedAt = ? WHERE orderId = 'N1'", [ago(0), ago(0)]);
  const got = await w.boardRefreshOrders_("club", ["N1"]);
  ok("boardRefreshOrders_ asks for just that order", sent.slice(-1)[0].action === "getBoardOrders" && JSON.stringify(sent.slice(-1)[0].ids) === '["N1"]');
  ok("…and the card moves to its new column (Blanks to order)", cardsIn("blanks-to-order").includes("N1") && !cardsIn("not-paid").includes("N1") && Array.isArray(got));
  sql("UPDATE orders SET voidedAt = ? WHERE orderId = 'N2'", [ago(0)]);
  await w.__board.refresh([["district", "N2"]]);
  ok("…an order voided meanwhile leaves the board", !card("N2") && !w.__board.orders().some(o => o.orderId === "N2" && o.step !== "voided"));
  sql("UPDATE orders SET voidedAt = NULL WHERE orderId = 'N2'");
  sql("UPDATE orders SET paid = 0, digitizingCompleteAt = NULL, designApprovedAt = NULL WHERE orderId = 'N1'");
  n0 = boards().length;
  await w.__board.refresh([]);
  ok("…no ids: the whole board afresh", boards().length === n0 + 1 && !!card("N2") && cardsIn("not-paid").includes("N1"));

  console.log("\n=== What the moves, the menu and the views editor use (window.__board) ===");
  const B = w.__board;
  ok("showing, the view, its views and columns", B.showing() === true && B.view().key === "all-steps" && B.views().length === 8 && B.columns()[0].key === "not-paid");
  ok("an order by shop and number, and its column", B.order("club", "R01").step === "readyToRun" && B.columnOf(B.order("club", "R01")) === "ready" && B.columnOf(null) === null && B.order("club", "NOPE") === null);
  ok("the steps in board order (design before blanks, Ready for pickup after packed for pickup)", B.steps().indexOf("proofChanges") < B.steps().indexOf("blanksToOrder") &&
    B.steps().indexOf("packedForPickup") + 1 === B.steps().indexOf("readyForPickup") && B.stepLabel("readyForPickup") === "Ready for pickup" && B.stepLabel("odd") === "odd");
  ok("a card's element and a column's cells", B.cardEl("club", "R01") === card("R01") && B.cardEl(null, "R01") === card("R01") && B.columnEls("ready").length === 1 && B.columnEls("nope").length === 0);
  ok("money for this role", B.money() === true);
  const fresh = await B.fetch(["R01"]);
  ok("fetch reads rows without drawing", fresh.length === 1 && fresh[0].orderId === "R01");
  B.announce("Moved to Made.");
  await pause(60);
  ok("announce speaks through the board's live region", d.getElementById("bdLive").textContent === "Moved to Made.");

  console.log("\n=== The keyboard ===");
  const ready = cardsIn("ready");
  card(ready[0]).focus();
  key(card(ready[0]), "ArrowDown");
  ok("Down: the next card in the column", d.activeElement === card(ready[1]) && card(ready[1]).getAttribute("tabindex") === "0" && card(ready[0]).getAttribute("tabindex") === "-1");
  key(d.activeElement, "End");
  ok("End: the column's last card", d.activeElement === card(ready[ready.length - 1]));
  key(d.activeElement, "Home");
  ok("Home: its first", d.activeElement === card(ready[0]));
  key(d.activeElement, "ArrowUp");
  ok("Up at the top stays put", d.activeElement === card(ready[0]));
  key(d.activeElement, "ArrowRight");
  ok("Right: the next column with cards (In production)", d.activeElement === card("I1"));
  key(d.activeElement, "ArrowLeft");
  key(d.activeElement, "ArrowLeft");
  ok("Left twice: back to Ready to run, then Blanks ordered", d.activeElement === card("O1"));
  key(d.activeElement, "ArrowLeft");
  key(d.activeElement, "ArrowLeft");
  ok("…and on past the empty Design column to Unpaid", d.activeElement === card(cardsIn("not-paid")[0]));
  key(d.activeElement, "ArrowLeft");
  ok("…the first column: Left stays put", d.activeElement === card(cardsIn("not-paid")[0]));
  card("O1").focus();
  w.__board.redraw();
  ok("a redraw keeps the card that had the keyboard", d.activeElement === card("O1") && card("O1").getAttribute("tabindex") === "0");
  key(card("O1"), "x");
  key(card("N1").querySelector("[data-board-more]"), "ArrowDown");
  ok("another key does nothing, nor an arrow on a card's ⋯ button", d.activeElement === card("O1"));
  key(card("O1"), "Enter");
  await waitFor(() => w.location.hash === "#orders/club", 3000);
  ok("Enter opens the order on the Orders list", w.location.hash === "#orders/club" && w._ordersFocus === "O1");
  await go("#orders/board");
  await waitFor(() => card("N1")); await settle();
  fire(card("D1"), "dblclick");
  await waitFor(() => w.location.hash === "#orders/club", 3000);
  ok("a double-click opens it too", w._ordersFocus === "D1");
  await go("#orders/board");
  await waitFor(() => card("N1")); await settle();

  console.log("\n=== The menu ===");
  const seen = [];
  const keepMenu = w.__boardHooks.openMenu, keepKey = w.__boardHooks.keydown, keepClick = w.__boardHooks.cardClick, keepDown = w.__boardHooks.pointerdown;
  w.__boardHooks.openMenu = (c, anchor, ctx) => seen.push([c.dataset.order, anchor && anchor.matches("[data-board-more]") ? "⋯" : anchor ? "card" : "none", ctx.how, ctx.order && ctx.order.orderId, ctx.api === w.__board]);
  card("R01").querySelector("[data-board-more]").click();
  fire(card("R02"), "contextmenu");
  key(card("R03"), "ContextMenu");
  key(card("R04"), "F10", { shiftKey: true });
  ok("⋯, right-click, the menu key and Shift+F10 open the order's menu: " + seen.map(s => s.slice(0, 3).join(" ")).join("; "),
    JSON.stringify(seen.map(s => s.slice(0, 3))) === JSON.stringify([["R01", "⋯", "button"], ["R02", "⋯", "contextmenu"], ["R03", "⋯", "keyboard"], ["R04", "⋯", "keyboard"]]) &&
    seen.every(s => s[3] === s[0] && s[4]));
  seen.length = 0;
  const filterSel = d.querySelector('[data-bd-filter="due"]');
  fire(filterSel, "contextmenu");
  ok("…not from the filters", seen.length === 0);
  let clicked = 0, downs = 0, keys = 0;
  w.__boardHooks.cardClick = () => { clicked++; };
  w.__boardHooks.pointerdown = () => { downs++; };
  w.__boardHooks.keydown = () => { keys++; return true; };
  card("R05").click();
  card("R05").querySelector("[data-board-more]").dispatchEvent(new w.Event("pointerdown", { bubbles: true }));
  card("R05").dispatchEvent(new w.Event("pointerdown", { bubbles: true }));
  card("R05").focus();
  key(card("R05"), "ArrowDown");
  ok("a card's click and press go to the moves (not from its ⋯ button); a key they take is theirs", clicked === 1 && downs === 1 && keys === 1 && d.activeElement === card("R05"));
  w.__boardHooks.openMenu = undefined; w.__boardHooks.keydown = keepKey; w.__boardHooks.cardClick = keepClick; w.__boardHooks.pointerdown = keepDown;
  // Without the moves' menu: the board's own small one.
  card("R01").querySelector("[data-board-more]").click();
  let m = d.querySelector(".bd-menu");
  ok("without the moves script: a small menu of Open in Orders list, Open in Run order, Copy order #",
    m && [...m.querySelectorAll("[data-bd-menu]")].map(b => text(b)).join("|") === "Open in Orders list|Open in Run order|Copy order #" && d.activeElement === m.querySelector("[data-bd-menu]"));
  key(d.activeElement, "ArrowDown");
  ok("…Down moves through it", d.activeElement === m.querySelectorAll("[data-bd-menu]")[1]);
  key(d.activeElement, "End");
  ok("…End to the last", d.activeElement === m.querySelectorAll("[data-bd-menu]")[2]);
  key(d.activeElement, "ArrowDown");
  ok("…and round again", d.activeElement === m.querySelectorAll("[data-bd-menu]")[0]);
  key(d.activeElement, "ArrowUp");
  key(d.activeElement, "Home");
  ok("…Up and Home", d.activeElement === m.querySelectorAll("[data-bd-menu]")[0]);
  key(d.activeElement, "Escape");
  ok("…Escape closes it and gives the card the keyboard back", !d.querySelector(".bd-menu") && d.activeElement === card("R01"));
  card("N1").querySelector("[data-board-more]").click();
  ok("an order not ready to run: no Open in Run order", [...d.querySelectorAll(".bd-menu [data-bd-menu]")].map(b => b.dataset.bdMenu).join() === "open,copy");
  await pause(5);
  d.body.dispatchEvent(new w.Event("pointerdown", { bubbles: true }));
  ok("…a press outside closes it", !d.querySelector(".bd-menu"));
  card("N1").querySelector("[data-board-more]").click();
  d.querySelector('.bd-menu [data-bd-menu="copy"]').click();
  await pause(10);
  ok("Copy order #: says it couldn't where the browser won't copy", /Couldn't copy\./.test(toast()) && !d.querySelector(".bd-menu"));
  let copied = "";
  Object.defineProperty(w.navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { copied = t; } } });
  card("N1").querySelector("[data-board-more]").click();
  d.querySelector('.bd-menu [data-bd-menu="copy"]').click();
  await pause(10);
  ok("…and copies it where it can", copied === "N1" && /Copied N1/.test(toast()));
  w.eval("adminPerms['run.queue'] = 'none';");
  card("R01").querySelector("[data-board-more]").click();
  ok("a role without the Run order: no Open in Run order", [...d.querySelectorAll(".bd-menu [data-bd-menu]")].map(b => b.dataset.bdMenu).join() === "open,copy");
  key(d.activeElement, "Tab");
  w.eval("adminPerms['run.queue'] = 'full';");
  card("R01").querySelector("[data-board-more]").click();
  d.querySelector('.bd-menu [data-bd-menu="run"]').click();
  await waitFor(() => w.location.hash === "#runorder");
  await waitFor(() => /Showing order R01/.test(text(d.querySelector("#roBar"))), 3000);
  ok("Open in Run order goes to the Run order, on that order", w.location.hash === "#runorder" && /Showing order R01/.test(text(d.querySelector("#roBar"))));
  await go("#orders/board");
  await waitFor(() => card("N1")); await settle();
  card("B1").querySelector("[data-board-more]").click();
  d.querySelector('.bd-menu [data-bd-menu="open"]').click();
  await waitFor(() => w.location.hash === "#orders/club");
  ok("Open in Orders list goes to the order", w._ordersFocus === "B1");
  w.__boardHooks.openMenu = keepMenu;

  console.log("\n=== A Home tile's \"on the board\" link marks a column ===");
  // As a person's click does it: the address changes and the page's own hashchange listener routes, once.
  const follow = async (hash) => { w.location.hash = hash; await pause(300); };
  const marked = () => [...d.querySelectorAll(".bd-col-focus")].map(el => el.dataset.boardColHead || el.dataset.boardCol);
  await follow("#orders/board?home=new");
  await waitFor(() => marked().length); await settle();
  ok("?home=new marks Unpaid", marked().join() === "not-paid" && !!d.getElementById("boardPage"));
  await follow("#orders/board?home=ship");
  await waitFor(() => marked().length); await settle();
  ok("?home=ship marks Packed, the first column holding Home's Ship orders", marked().join() === "packed");
  ok("…the address keeps no ?home= once the board is open", w.location.hash === "#orders/board");
  as("production");
  await follow("#orders/board?home=new");
  await waitFor(() => card("R01")); await settle();
  ok("Production's view has no column for Home's New orders: nothing marked", marked().length === 0 && w.__board.focusHome("new") === null);
  ok("…the focusHome call for a column it has answers that column", w.__board.focusHome("run") === "ready" && marked().join() === "ready");

  console.log("\n=== On a phone: one column at a time ===");
  as("admin");
  MOBILE = true;
  await go("#orders/board");
  await waitFor(() => card("N1") || card("N2")); await settle();
  const chips = () => [...d.querySelectorAll("#bdChips [data-bd-mcol]")];
  ok("column chips with their counts, the first column with cards picked", !d.getElementById("bdChips").hidden && chips().length === 11 &&
    text(chips()[0]) === "Unpaid 2" && chips()[0].getAttribute("aria-selected") === "true" && text(chips()[4]) === "Ready to run 16 / 15" && chips()[4].classList.contains("bd-over"));
  ok("…only that column drawn, with its head (and no fold button)", d.querySelectorAll("[data-board-col]").length === 1 && !!d.querySelector(".bd-col-head-one") &&
    d.querySelector(".bd-col-head-one [data-bd-collapse]").hasAttribute("hidden") && !d.querySelector(".bd-heads"));
  chips()[4].click(); await pause(20);
  ok("a chip picks its column", cardsIn("ready").length === 16 && d.querySelectorAll("[data-board-col]").length === 1 && chips()[4].getAttribute("aria-selected") === "true");
  const touch = (type, x, y) => { const e = new w.Event(type, { bubbles: true }); const t = [{ clientX: x, clientY: y }];
    Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : t }); Object.defineProperty(e, "changedTouches", { value: t }); d.getElementById("bdBoard").dispatchEvent(e); };
  touch("touchstart", 300, 200); touch("touchend", 150, 210); await pause(10);
  ok("a swipe to the left: the next column (In production)", cardsIn("in-production").join() === "I1" && d.querySelectorAll("[data-board-col]").length === 1);
  touch("touchstart", 100, 200); touch("touchend", 260, 190); await pause(10);
  ok("…to the right: back to Ready to run", cardsIn("ready").length === 16);
  touch("touchstart", 100, 200); touch("touchend", 130, 200); await pause(10);
  ok("…a short or slanting swipe does nothing", cardsIn("ready").length === 16);
  touch("touchstart", 100, 200); touch("touchend", 300, 300); await pause(10);
  ok("…nor a mostly up-and-down one", cardsIn("ready").length === 16);
  for (let i = 0; i < 12; i++) { touch("touchstart", 300, 200); touch("touchend", 100, 200); }
  await pause(10);
  ok("…the last column stays the last", !!d.querySelector('[data-board-col="completed"]') && d.querySelectorAll("[data-board-col]").length === 1);
  ok("…where Completed shows its card: a phone never folds a column", !!card("C1"));
  as("production");
  await go("#orders/board");
  await waitFor(() => d.querySelector("#bdChips [data-bd-mcol]")); await settle();
  ok("Production on a phone: lanes are plain headings with counts", [...d.querySelectorAll(".bd-lane-title")].map(text).join("|") === "Overdue 1|Today 1|This week 2|Later 3|No due date 9" && !d.querySelector("[data-bd-lane]"));
  await follow("#orders/board?home=qa");
  await waitFor(() => marked().length); await settle();
  ok("?home=qa on a phone picks the Made column as the one shown", d.querySelectorAll("[data-board-col]").length >= 1 && [...d.querySelectorAll("[data-board-col]")].every(el => el.dataset.boardCol === "made") &&
    chips().find(c => c.getAttribute("aria-selected") === "true").dataset.bdMcol === "made");
  // Turned to a desk-sized window: drawn again as columns.
  fire(w, "resize", { bubbles: false }); await pause(200);
  MOBILE = false;
  fire(w, "resize", { bubbles: false }); await pause(200);
  ok("a phone turned to a wide window: the board is drawn as columns again", d.getElementById("bdChips").hidden && d.querySelectorAll(".bd-heads [data-board-col-head]").length === 4 && !d.getElementById("bdBoard").classList.contains("bd-mobile"));
  fire(w, "resize", { bubbles: false }); await pause(200);
  touch("touchstart", 300, 200); touch("touchend", 100, 200); await pause(10);
  ok("…where a swipe changes nothing", d.querySelectorAll(".bd-heads [data-board-col-head]").length === 4);

  console.log("\n=== Leaving the board ===");
  await go("#home");
  ok("the 90-second refresh stops on the next tick", (runPolls(), polls.size === 0));
  ok("…the board's api says it isn't showing", w.__board.showing() === false);
  n0 = sent.length;
  await w.boardRefreshOrders_("club", ["N1"]);
  ok("…and an order handler's refresh asks for nothing", sent.length === n0);

  console.log("\n=== The List | Board switch on the Orders list, and who may open the board ===");
  as("admin");
  await go("#orders/club");
  await waitFor(() => d.querySelector("#app .ord-view-toggle"));
  const lt = [...d.querySelectorAll("#app .ord-view-toggle a")];
  ok("the Orders list: List is current, Board goes to #orders/board", lt.length === 2 && lt[0].getAttribute("aria-current") === "page" && lt[1].getAttribute("href") === "#orders/board");
  w.eval("adminPerms['orders.details'] = 'none';");
  ok("a role without order details: no switch", w.ordersViewToggle_("list") === "");
  await go("#orders/board");
  ok("…and #orders/board says it isn't available", /Not available to you/.test(text(d.getElementById("app"))) && !d.getElementById("boardPage"));

  console.log("\n=== Production lands on the board after signing in; other roles keep Home ===");
  const signIn = async (role) => {
    as(role);
    const perms = roles.effectivePermissions(roles.DEFAULT_ROLES[role]);
    globalThis.__me = { status: "ok", user: { id: 1, role, name: "Pat " + role, email: "pat@example.com" }, permissions: perms, areas: roles.PERMISSION_AREAS, prefs: {}, timeZone: "America/Chicago" };
    w.history.replaceState(null, "", "/");
    w.eval("_adminJustSignedIn = true;");
    await w.loadAdminOrgList();
    await pause(150);
    globalThis.__me = null;
  };
  await signIn("production");
  await waitFor(() => d.getElementById("boardPage") && card("R01"), 4000); await settle();
  ok("Production: #orders/board, its Production view", w.location.hash === "#orders/board" && d.getElementById("bdView").value === "production");
  await signIn("staff");
  await pause(200);
  ok("Back office: Home", w.location.hash !== "#orders/board" && !d.getElementById("boardPage"));
  as("production");
  w.location.hash = "#customers";
  ok("Production signing in from a link to a page stays on that page", w.boardLandsHere_() === false);
  w.history.replaceState(null, "", "/#home");
  ok("…from #home it is the board", w.boardLandsHere_() === true);

  console.log("\n=== Before the database has the board views (migrations/0124) ===");
  d1._raw.exec("ALTER TABLE board_view_roles RENAME TO board_view_roles_kept; ALTER TABLE board_views RENAME TO board_views_kept;");
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("R01")); await settle();
  ok("the built-in views as they ship, by name: All steps", d.getElementById("bdView").value === "all-steps" && [...d.getElementById("bdView").options].length === 6 && !!head("ready"));
  ok("…the cards asked for without a view id (none exists yet), no note about the views", !("viewId" in lastBoard()) && !/couldn't be loaded/.test(text(d.getElementById("bdStatus"))));
  await setSel(d.getElementById("bdView"), "production");
  await waitFor(() => d.querySelector('[data-lane-key="overdue"]')); await settle();
  ok("…another built-in by its name in the address", w.location.hash === "#orders/board/production" && !("viewId" in lastBoard()));
  d1._raw.exec("ALTER TABLE board_views_kept RENAME TO board_views; ALTER TABLE board_view_roles_kept RENAME TO board_view_roles;");
  finished = true;
  process.exit();
})().catch(e => { console.error(e); ok("the test ran without crashing", false); finished = true; process.exit(); });
