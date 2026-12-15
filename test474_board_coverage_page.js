process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The Orders board page (phase 12, public/admin-board.js) with answers the real server seldom gives: views and rows with
// parts missing or of the wrong kind, a server that can't be reached or answers late, admin.js helpers that aren't there,
// a browser that keeps nothing, a phone, the small menu (no moves script), the views window's after-save, the footer's
// window. The real admin.js and admin-board.js run in jsdom; fetch answers from the test's own lists (no moves script, so
// the board's own fallbacks run). Invented shops, orders and people only.
// The clock is fixed: Nov 9, 2026, 11:30 PM in Chicago (Nov 10, 05:30 UTC), the business time zone America/Chicago.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const RealDate = Date;
const NOW = RealDate.parse("2026-11-10T05:30:00.000Z");
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const ago = (days, hours = 0) => new RealDate(NOW - days * 864e5 - hours * 36e5).toISOString();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); finished = true; process.exit(1); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = RealDate.now(); while (RealDate.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };
const clone = (x) => JSON.parse(JSON.stringify(x));

// ---- The server's views ---------------------------------------------------------------------------------------------
const MAIN = { id: 7, key: "main", name: "Main", definition: JSON.stringify({
  columns: [null, { steps: ["unpaid", "poNeeded"] }, { key: "made", label: "Made", steps: ["made"], where: { none: ["late"] } },
    { key: "packed", label: "Packed", steps: ["packedToShip", "packedForPickup", "readyForPickup", "digitalOpen"] },
    { key: "ready", label: "Ready", steps: ["readyToRun"], wip: 1 }],
  catchAll: {}, cardFields: ["customer", "shop", "due", "qty", "decorations", "payment", "blockers", "aging", "placed"] }) };
// No definition at all: its parts sit on the view itself (and are wrong), its id is text.
const TEXTID = { id: "abc", name: "", columns: [{ key: "x", label: "Ready", steps: ["readyToRun"] }], lanes: "sideways", sortInColumn: "random",
  cardFields: ["bogus"], filters: { rushOnly: true } };
const LOOSE = { name: "Loose", definition: { columns: [{ key: "open", label: "Open", steps: ["readyToRun", "unpaid"] }], cardFields: "id" } };
const NUMBERDEF = { id: 8, name: "Seven", definition: "7" };
const BROKEN = { id: 9, name: "Broken", definition: { columns: "x" } };
const DECO = { id: 20, key: "deco-lanes", name: "By decoration", definition: { lanes: "decoration", columns: [{ key: "ready", label: "Ready", steps: ["readyToRun"] }] } };
const CUST = { id: 21, key: "cust-lanes", name: "By customer", definition: { lanes: "customer", sortInColumn: "customer", columns: [{ key: "open", label: "Open", steps: ["blanksToOrder"] }] } };
const PLACED = { id: 22, key: "placed", name: "By placed", definition: { sortInColumn: "placed", columns: [{ key: "np", label: "Not paid", steps: ["unpaid", "poNeeded"] }] } };
const DIGI = { id: 23, key: "digi", name: "Digitizing", definition: { columns: [{ key: "dg", label: "Digitizing", steps: ["digitizing"] }] } };
let VIEWS = [null, MAIN, TEXTID, LOOSE, NUMBERDEF, BROKEN, DECO, CUST, PLACED, DIGI];

// ---- The server's rows ----------------------------------------------------------------------------------------------
const BASE = [
  null, { orgId: "club", step: "unpaid" },
  { orderId: "A1", step: "unpaid", decorations: '{"a":1}', facts: {} },
  { orderId: "A2", orgId: "club", customerName: "Pat Example", step: "poNeeded", net30: 1, dueDate: "2026-11-10", facts: { net30: true }, placedAt: ago(1), decorations: "not json" },
  { orderId: "M1", orgId: "district", customerName: "Lee", step: "made", dueDate: "2026-11-12", facts: { late: false }, placedAt: ago(2) },
  { orderId: "M2", orgId: "club", customerName: "Lee", step: "made", dueDate: "2026-11-01", facts: { late: true }, placedAt: ago(2) },
  { orderId: "Q1", orgId: "club", customerName: "Sam", step: "mystery", placedAt: ago(2) },
  { orderId: "Q2", orgId: "club", placedAt: ago(2) },
  { orderId: "D1", orgId: "club", customerName: "Kim", step: "digitalOpen", paid: 1, placedAt: ago(1) },
  { orderId: "P2", orgId: "club", customerName: "Kim", step: "packedToShip", placedAt: ago(1), blockers: ["Waiting on a call", { text: "Thread low" }, {}, null] },
  { orderId: "P3", orgId: "club", customerName: "Kim", step: "packedToShip", balanceDueCents: 2500, placedAt: ago(1) },
  { orderId: "R1", orgId: "club", customerName: "Ann", step: "readyToRun", dueDate: "2026-11-08", facts: {}, placedAt: ago(3, 1), verification: "pending", decorations: ["embroidery"] },
  { orderId: "R2", orgId: "club", customerName: "Bo", step: "readyToRun", stepAt: ago(1, 1), placedAt: ago(9), ownWaiting: 1, rush: 1 },
];
let ORDERS = clone(BASE);

(async () => {
  // ---- The page ------------------------------------------------------------------------------------------------------
  const sent = [], prefsSent = [];
  const hold = {}, fail = {}, answer = {};
  let prefsMode = "ok", MOBILE = false, BREAK_LS = false;
  class Loader extends ResourceLoader {
    fetch(url) {
      const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1];
      return Promise.resolve(Buffer.from(n === "admin.js" || n === "admin-board.js" ? read("public/" + n) : ""));
    }
  }
  const pageErrors = [];
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) { pageErrors.push(e); console.error(e); } });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.__nowMs = () => NOW;
      win.eval("(() => { const R = Date; window.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(window.__nowMs()); } static now() { return window.__nowMs(); } }; })();");
      win.matchMedia = (q) => ({ matches: MOBILE && /max-width:\s*760px/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      // A private window: the browser keeps nothing of the board's (only its key; the rest of the admin as usual).
      const gi = win.Storage.prototype.getItem, si = win.Storage.prototype.setItem;
      win.Storage.prototype.getItem = function (k) { if (BREAK_LS && k === "odd_board") throw new Error("private window"); return gi.call(this, k); };
      win.Storage.prototype.setItem = function (k, v) { if (BREAK_LS && k === "odd_board") throw new Error("private window"); return si.call(this, k, v); };
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (u.includes("/api/admin-users")) {
          if (b.action === "savePrefs") {
            prefsSent.push(b.prefs);
            if (prefsMode === "down") throw new Error("offline");
            if (prefsMode === "badjson") return { ok: false, status: 502, json: () => Promise.reject(new Error("not JSON")), headers: { get: () => null } };
            return reply(200, { status: "ok", prefs: { board: Object.assign({}, b.prefs.board, { viewId: "from-the-account" }) } });
          }
          return reply(200, { status: "ok", prefs: {} });
        }
        if (!u.includes("/api/orders")) return reply(200, { status: "ok" });
        sent.push(b);
        if (hold[b.action]) await hold[b.action];
        if (fail[b.action]) { const e = fail[b.action]; if (!e.keep) delete fail[b.action]; throw e; }
        if (answer[b.action]) return reply(200, answer[b.action](b));
        if (b.action === "listBoardViews") return reply(200, { status: "ok", views: clone(VIEWS) });
        if (b.action === "getBoardOrders") {
          let rows = clone(ORDERS);
          if (b.ids) rows = rows.filter(r => r && r.orderId != null && b.ids.includes(String(r.orderId)));
          return reply(200, { status: "ok", orders: rows, more: false, asOf: "2026-11-10T05:30:00.000Z" });
        }
        return reply(200, { status: "ok" });
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const as = (role, account = true) => { w.eval(roles.asRole(role, Object.assign({ name: "Pat " + role, email: "pat@example.com" }, account ? { id: 1 } : {})) + " adminPrefs = {};"); };
  const go = async (hash) => { w.location.hash = hash; await pause(5); await w.adminRoute(); await pause(40); };
  const card = (id) => d.querySelector(`[data-board-card][data-order="${id}"]`);
  const cardsIn = (col) => [...d.querySelectorAll(`[data-board-col="${col}"] [data-board-card]`)].map(el => el.dataset.order);
  const head = (col) => d.querySelector(`[data-board-col-head="${col}"]`);
  const heads = () => [...d.querySelectorAll("#bdBoard .bd-heads [data-board-col-head]")].map(h => text(h.querySelector(".bd-col-label")));
  const boards = () => sent.filter(b => b.action === "getBoardOrders");
  const lastBoard = () => boards().slice(-1)[0] || {};
  const settle = async () => { await pause(25); await waitFor(() => !/Loading/.test(text(d.getElementById("bdUpdated")))); await pause(15); };
  const fire = (el, type, init = {}) => el.dispatchEvent(new w.Event(type, Object.assign({ bubbles: true, cancelable: true }, init)));
  const key = (el, k, more = {}) => el.dispatchEvent(new w.KeyboardEvent("keydown", Object.assign({ key: k, bubbles: true, cancelable: true }, more)));
  const setSel = async (sel, v) => { sel.value = v; fire(sel, "change"); await settle(); };
  const toast = () => text(d.getElementById("toastRegion"));
  const later = () => { let done; const p = new Promise(r => { done = r; }); return { p, done }; };
  const B = () => w.__board;
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }, { orgId: "district", name: "Example School District" }]) + ";");
  w.adminSetWorkingShop_("all");   // the menu bar's Shop picker on All shops: the board shows every shop
  w.eval('setAdminTimeZone_("America/Chicago");');
  ok("the page's day is the business's (Chicago: Nov 9)", w.eval("localToday_()") === "2026-11-09");

  console.log("\n=== The board's script is in, the board not drawn yet ===");
  as("admin");
  await w.ensureBoardPage_();
  ok("no board on the page: a card or a column asked for is none", B().cardEl("club", "A1") === null && Array.isArray(B().columnEls("ready")) && B().columnEls("ready").length === 0);
  B().announce("Moved");
  await pause(50);
  ok("…an announcement has nowhere to go and nothing breaks", !d.getElementById("bdLive"));
  let rows = await B().fetch("R1");
  ok("one order asked for by a plain id (not a list): the server is asked for [R1], with no view", lastBoard().ids && lastBoard().ids.join() === "R1" && !("viewId" in lastBoard()) &&
    rows.map(r => r.orderId).join() === "R1");
  ok("…with no view, no closed orders and no cancelled ones", lastBoard().closedDays === 0 && lastBoard().completedDays === 0 && lastBoard().cancelledDays === 0 && lastBoard().includeCancelled === false);
  let n = boards().length;
  await B().refresh([null]);
  ok("a refresh of an empty id is a refresh of every order", boards().length === n + 1 && !lastBoard().ids);
  ok("…and draws nothing while the board isn't on screen", !d.getElementById("boardPage") && !d.getElementById("bdStatus"));
  fail.getBoardOrders = new Error("offline");
  await B().refresh();
  ok("an answer that never came, off the board: nothing is said", !d.getElementById("boardPage") && !/Couldn't load the board/.test(text(d.body)));
  rows = await B().refresh([["club", "R1"], "R2"]);
  ok("some orders afresh off the board: the rows come back, nothing drawn", rows.map(r => r.orderId).sort().join() === "R1,R2" && !d.getElementById("boardPage"));
  B().redraw();
  ok("a redraw with no board on screen draws nothing", !d.getElementById("bdBoard") && !d.querySelector("[data-board-card]"));
  n = boards().length;
  const r0 = await w.boardRefreshOrders_("club");
  ok("an order action's redraw while the board isn't on screen asks nothing", r0 === undefined && boards().length === n);

  console.log("\n=== A private window (no account): views and rows with parts missing ===");
  as("admin", false);
  BREAK_LS = true;
  await go("#orders/board");
  await waitFor(() => card("A1")); await settle();
  const viewOpts = () => [...d.getElementById("bdView").options].map(o => o.textContent + "=" + o.value);
  ok("the views that can't be drawn are left out (none, columns not a list, a definition that is a number): " + viewOpts().join(" | "),
    viewOpts().join("|") === "Main=main|Board=abc|Loose=|By decoration=deco-lanes|By customer=cust-lanes|By placed=placed|Digitizing=digi");
  ok("no default view and nothing kept in the browser: the first view, Main", d.getElementById("bdView").value === "main" && w.location.hash === "#orders/board/main");
  ok("its columns: a column with no key or label is Column 2, the catch-all with no label is Other: " + heads().join(" | "), heads().join("|") === "Column 2|Made|Packed|Ready|Other");
  ok("…a column with no key gets col1", !!head("col1") && cardsIn("col1").sort().join() === "A1,A2");
  ok("rows with no order id are left out (" + d.querySelectorAll("[data-board-card]").length + " cards)", d.querySelectorAll("[data-board-card]").length === 11);
  const a1 = card("A1");
  ok("an order with no customer, shop or dates reads aloud as Order A1 only", a1.getAttribute("aria-label") === "Order A1" && a1.dataset.placed === "" && a1.dataset.org === "");
  ok("…a view without the id field shows no order number, and no name to show", text(a1.querySelector(".bd-card-id")) === "" && !a1.querySelector("strong"));
  ok("…its shop line is empty (no shop known), a shop from the list by its id, the row's own name", text(a1.querySelector(".bd-shop")) === "" &&
    text(card("A2").querySelector(".bd-shop")) === "Example Club" && text(card("M1").querySelector(".bd-shop")) === "Example School District");
  ok("…no aging when no time is known; 1d for the day-old order (from when it was placed)", !a1.querySelector(".bd-aging") && text(card("A2").querySelector(".bd-aging")) === "1d in this step");
  ok("…decorations that are text, not a list, or not JSON: no chips", !a1.querySelector(".ro-chip, .rt-chip") && card("A2").querySelectorAll(".bd-line .ro-chip").length === 0);
  ok("a column whose none-fact is true leaves the card to the catch-all: Made has M1, Other has the late M2", cardsIn("made").join() === "M1" && cardsIn("__other").includes("M2"));
  ok("…a step not known and no step at all go to Other: " + cardsIn("__other").join(" "), cardsIn("__other").sort().join() === "M2,Q1,Q2" && card("Q1").dataset.step === "mystery" && card("Q2").dataset.step === "");
  ok("no late fact sent: due yesterday is LATE, due tomorrow is soon", text(card("R1").querySelector(".bd-due-late")) === "LATE · Nov 8" && card("A2").querySelector(".bd-due").classList.contains("bd-due-soon"));
  ok("…late sent as false and due in three days: Due Nov 12, not soon", text(card("M1").querySelector(".bd-due")) === "Due Nov 12" && !card("M1").querySelector(".bd-due-soon"));
  ok("a digital order among packed ones: a Digital chip", text(card("D1").querySelector(".bd-chip")) === "Digital");
  ok("the server's own blockers: words and { text } only, the empty ones dropped", [...card("P2").querySelectorAll(".bd-blockers li")].map(text).join("|") === "Waiting on a call|Thread low");
  ok("a balance sent in cents: Balance due $25.00", text(card("P3").querySelector(".bd-blockers")) === "Balance due $25.00");
  ok("one line of their own garments waiting: (1 line)", /Waiting on garments \(1 line\)/.test(text(card("R2").querySelector(".bd-blockers"))));
  ok("a proof out with no date sent: Proof out", [...card("R1").querySelectorAll(".bd-blockers li")].map(text).includes("Proof out"));
  ok("PO needed for the Net 30 order", /PO needed/.test(text(card("A2").querySelector(".bd-blockers"))));
  ok("a rush given as a number on the row (no facts): first in its column, aging from its step's time", cardsIn("ready").join() === "R2,R1" &&
    text(card("R2").querySelector(".bd-aging")) === "1d in this step" && text(card("R1").querySelector(".bd-aging")) === "3d in this step");
  head("made").querySelector("[data-bd-collapse]").click();
  await pause(20);
  ok("folding Made with the browser keeping nothing: folded on this visit", head("made").classList.contains("bd-shut") && prefsSent.length === 0);
  await go("#orders/board/main");
  await waitFor(() => card("A1")); await settle();
  ok("…opened again, still folded (kept on the page)", head("made").classList.contains("bd-shut"));
  head("made").querySelector("[data-bd-collapse]").click();
  await pause(20);
  BREAK_LS = false;

  console.log("\n=== Folding with an account: the save behind it ===");
  as("admin");
  prefsMode = "badjson";
  head("made").querySelector("[data-bd-collapse]").click();
  await pause(30);
  ok("an answer that isn't JSON: the fold stays, the account copy is this visit's", head("made").classList.contains("bd-shut") && prefsSent.length === 1 &&
    JSON.stringify(w.eval("adminPrefs.board.collapsed.main")) === '["made"]');
  prefsMode = "down";
  head("made").querySelector("[data-bd-collapse]").click();
  await pause(30);
  ok("…the server out of reach: unfolded all the same", !head("made").classList.contains("bd-shut") && prefsSent.length === 2 && JSON.stringify(w.eval("adminPrefs.board.collapsed.main")) === "[]");
  prefsMode = "ok";
  head("made").querySelector("[data-bd-collapse]").click();
  await pause(30);
  ok("…saved: the account's answer is what the page keeps", w.eval("adminPrefs.board.viewId") === "from-the-account" && JSON.stringify(w.eval("adminPrefs.board.collapsed.main")) === '["made"]');
  head("made").querySelector("[data-bd-collapse]").click();
  await pause(30);

  console.log("\n=== Loading: errors with no words, an empty answer, an order new to the board ===");
  fail.getBoardOrders = new Error("");
  d.getElementById("bdRefresh").click();
  await settle();
  ok("an error with no words: Couldn't load the board: unknown error.", /Couldn't load the board: unknown error\./.test(text(d.getElementById("bdStatus"))) && !!card("A1"));
  answer.getBoardOrders = () => ({ status: "ok" });
  d.querySelector("[data-bd-retry]").click();
  await settle();
  delete answer.getBoardOrders;
  ok("an answer with no orders and no time: No open orders., Updated now (11:30 PM)", text(d.querySelector(".bd-none")) === "No open orders." &&
    text(d.getElementById("bdUpdated")) === "Updated 11:30 PM" && text(d.getElementById("bdStatus")) === "");
  d.getElementById("bdRefresh").click();
  await settle();
  ORDERS.push({ orderId: "N9", orgId: "club", customerName: "Nia", step: "made", placedAt: ago(0, 2) });
  await B().refresh([["club", "N9"]]);
  ok("an order new to the board, asked for by id, is added to its column", cardsIn("made").sort().join() === "M1,N9");
  ORDERS = clone(BASE);
  await B().refresh(["N9"]);
  ok("…and leaves when the server no longer sends it", !card("N9"));
  n = boards().length;
  await w.boardRefreshOrders_("club");
  ok("an order action's redraw with no ids: every order afresh", boards().length === n + 1 && !lastBoard().ids);

  console.log("\n=== Show cancelled on a view with no closed column ===");
  const filt = (k) => d.querySelector(`[data-bd-filter="${k}"]`);
  filt("showCancelled").checked = true; fire(filt("showCancelled"), "change");
  await settle();
  ok("cancelled orders of the Cancelled column's 14 days are asked for, no completed ones (no column shows them)", lastBoard().includeCancelled === true && lastBoard().cancelledDays === 14 &&
    lastBoard().closedDays === 14 && lastBoard().completedDays === 0);
  ok("…the view's id goes as a number", lastBoard().viewId === 7);
  await setSel(d.getElementById("bdView"), "abc");
  await waitFor(() => card("R2")); await settle();
  ok("a view with a text id asks for it as text", lastBoard().viewId === "abc" && w.location.hash === "#orders/board/abc");
  ok("…its parts from the view itself: Board, its one column, the default card fields (the id shown)", d.getElementById("bdView").selectedOptions[0].textContent === "Board" &&
    heads().join() === "Ready" && text(card("R2").querySelector(".bd-card-id strong")) === "R2");
  ok("…its Rush only filter starts ticked: the rush given as a number only", filt("rushOnly").checked && cardsIn("x").join() === "R2");
  ok("…a lanes kind not known is no lanes, a sort not known is by due date", !d.querySelector(".bd-lane-head") && d.querySelectorAll(".bd-lane").length === 1);
  await setSel(d.getElementById("bdView"), "main");
  await waitFor(() => card("A1")); await settle();
  ok("back on Main: Show cancelled is still ticked (this visit)", filt("showCancelled").checked);
  filt("showCancelled").checked = false; fire(filt("showCancelled"), "change");
  await settle();

  console.log("\n=== The search box while the view changes ===");
  const search = d.getElementById("bdSearch");
  search.focus(); search.value = "typing";
  await setSel(d.getElementById("bdView"), "abc");
  ok("a view changed while someone types in Search: what they typed is kept", search.value === "typing" && d.activeElement === search);
  d.getElementById("bdView").focus();
  await setSel(d.getElementById("bdView"), "main");
  ok("…not typing: Search shows the view's own search (empty)", search.value === "");
  n = boards().length;
  const before = d.querySelectorAll("[data-board-card]").length;
  search.value = "Ann"; fire(search, "change");
  await pause(260);
  ok("a change event in Search (no typing) changes nothing", d.querySelectorAll("[data-board-card]").length === before && boards().length === n);
  search.value = "";
  filt("due").value = "0"; fire(filt("due"), "input");
  await pause(260);
  ok("…an input event on a filter that isn't Search changes nothing either", d.querySelectorAll("[data-board-card]").length === before);
  filt("due").value = "";

  console.log("\n=== The board's own helpers ===");
  w.eval("_currentAdminHash = null");
  ok("with no address set, the board isn't showing", B().showing() === false);
  w.eval('_currentAdminHash = "orders/board/main"');
  ok("…with its own, it is", B().showing() === true);
  B().setPending(null, null, "Moving…");
  ok("a pending mark for no order marks no card", !d.querySelector(".bd-pending"));
  B().setPending(null, null, null);
  B().setPending("club", "R1", true);
  ok("…a card being moved: Saving… on it", text(card("R1").querySelector(".bd-pending-note")) === "Saving…" && card("R1").getAttribute("aria-busy") === "true");
  B().setPending("club", "R1", null);
  ok("…cleared", !d.querySelector(".bd-pending"));
  B().announce(null);
  await pause(50);
  ok("an announcement of nothing leaves the live region empty", d.getElementById("bdLive").textContent === "");
  B().announce("Moved R1 to Made");
  await pause(50);
  ok("…an announcement is read out", d.getElementById("bdLive").textContent === "Moved R1 to Made");
  const activeDesc = Object.getOwnPropertyDescriptor(w.Document.prototype, "activeElement");
  Object.defineProperty(d, "activeElement", { configurable: true, get: () => null });
  B().redraw();
  delete d.activeElement;
  ok("a redraw with nothing focused draws the board and puts the first card in the Tab order", !!activeDesc && d.querySelectorAll('[data-board-card][tabindex="0"]').length === 1 && !!card("A1"));
  let afterRan = 0;
  w.__boardHooks = { afterDraw: () => { afterRan++; throw new Error("a hook that breaks"); } };
  B().redraw();
  ok("an afterDraw hook that throws: the board stays drawn", afterRan === 1 && !!card("A1") && heads().length === 5);
  delete w.__boardHooks;
  // Loading… while a new view's cards are on their way
  const h1 = later(); hold.getBoardOrders = h1.p;
  fire(Object.assign(d.getElementById("bdView"), { value: "abc" }), "change");
  await pause(20);
  B().redraw();
  ok("a redraw while a view's first cards are on their way: Loading…", text(d.getElementById("bdBoard")) === "Loading…" && text(d.getElementById("bdUpdated")) === "Loading…");
  delete hold.getBoardOrders; h1.done();
  await settle();
  ok("…then the cards", cardsIn("x").join() === "R2");

  console.log("\n=== Switching views ===");
  n = boards().length;
  fire(d.getElementById("bdView"), "change");
  await pause(20);
  ok("picking the view already shown asks nothing", boards().length === n && w.location.hash === "#orders/board/abc");
  const ghost = d.createElement("option"); ghost.value = "ghost"; ghost.textContent = "Ghost";
  d.getElementById("bdView").appendChild(ghost);
  await setSel(d.getElementById("bdView"), "ghost");
  ok("…a view not in the list asks nothing either", boards().length === n && w.location.hash === "#orders/board/abc");
  await setSel(d.getElementById("bdView"), "");
  await waitFor(() => head("open")); await settle();
  ok("a view with no key or id (Loose): the plain address, no view id asked for", w.location.hash === "#orders/board" && !("viewId" in lastBoard()) && heads().join() === "Open");
  ok("…saved as the view used last (its id, none)", prefsSent.slice(-1)[0].board.viewId === "");
  ok("…a card-fields value that isn't a list: the default fields", text(card("R1").querySelector(".bd-card-id strong")) === "R1");

  console.log("\n=== The footer's window: open orders this view doesn't take ===");
  ok("the footer counts them: 8 open orders aren't on this view", text(d.getElementById("bdFoot")) === "8 open orders aren't on this view");
  d.getElementById("bdOffView").click();
  await waitFor(() => d.querySelector(".admin-modal"));
  let modal = d.querySelector(".admin-modal");
  ok("its words for someone who may change views: a column can be added under ⚙ Views", /a column for their step can be added under ⚙ Views/.test(text(modal)) && /No column of "Loose"/.test(text(modal)));
  const offRow = (id) => [...modal.querySelectorAll("tbody tr")].find(tr => text(tr.querySelector("td")) === id);
  ok("…a step not known is shown as it came; no step, no customer: empty cells", text(offRow("Q1").querySelectorAll("td")[3]) === "mystery" &&
    text(offRow("Q2").querySelectorAll("td")[3]) === "" && text(offRow("Q2").querySelectorAll("td")[1]) === "" && text(offRow("Q2").querySelectorAll("td")[2]) === "Example Club");
  ok("…no '…and more' under 100", !/…and/.test(text(modal)));
  const opened = [];
  w.openOrderFromDashboard_ = (...a) => { opened.push(a); };
  fire(modal.querySelector("table"), "click");
  ok("a click in the window off the order buttons does nothing", modal.isConnected && opened.length === 0);
  offRow("M2").querySelector(".bd-off-open").click();
  ok("…an order's button closes the window and opens the order (club, M2, when placed)", !modal.isConnected && opened.length === 1 && opened[0][0] === "club" && opened[0][1] === "M2" && opened[0][2] === ago(2));
  for (let i = 0; i < 100; i++) ORDERS.push({ orderId: "E" + String(i).padStart(3, "0"), orgId: "district", customerName: "Lee", step: "made", placedAt: ago(1) });
  d.getElementById("bdRefresh").click(); await settle();
  d.getElementById("bdOffView").click();
  await waitFor(() => d.querySelector(".admin-modal"));
  modal = d.querySelector(".admin-modal");
  ok("108 of them: the first 100 listed, then …and 8 more.", modal.querySelectorAll("tbody tr").length === 100 && /…and 8 more\./.test(text(modal)) && /108 open orders not on this view/.test(text(modal)));
  modal.remove();
  ORDERS = clone(BASE);
  d.getElementById("bdRefresh").click(); await settle();
  B().openOrder("club", "ZZ9");
  ok("opening an order the board hasn't got: no placed time", opened.slice(-1)[0].join("|") === "club|ZZ9|");

  console.log("\n=== ⚙ Views: the editor opened on views of every kind, and after a save ===");
  let edited = null;
  w.openBoardViewsEditor = (o) => { edited = o; };
  d.getElementById("bdViews").click();
  await waitFor(() => edited);
  ok("on a view with no id or key: the editor gets an empty view id", edited && edited.viewId === "" && edited.orders.length === 11);
  await setSel(d.getElementById("bdView"), "abc");
  await waitFor(() => card("R2")); await settle();
  edited = null;
  d.getElementById("bdViews").click();
  await waitFor(() => edited);
  ok("…on a view with a text id: that id as text", edited.viewId === "abc");
  TEXTID.filters = { dueWithinDays: 7 };
  n = boards().length;
  await edited.onChange();
  await settle();
  ok("after a save that changed this view's filters: the board starts from the new ones (Due within a week, Rush only off)", filt("due").value === "7" && !filt("rushOnly").checked &&
    d.getElementById("bdView").value === "abc" && boards().length === n + 1);
  ok("…its cards follow: R1 only (R2 has no due date)", cardsIn("x").join() === "R1");
  w.eval('_currentAdminHash = "home"');
  n = boards().length;
  const lists = sent.filter(b => b.action === "listBoardViews").length;
  await edited.onChange();
  w.eval('_currentAdminHash = "orders/board/abc"');
  ok("…a save that lands after the board was left: the views are read, nothing drawn or asked", sent.filter(b => b.action === "listBoardViews").length === lists + 1 && boards().length === n);
  const keepEnsure = w.ensureBoardViewsEditor_;
  w.ensureBoardViewsEditor_ = () => Promise.reject({});
  d.getElementById("bdViews").click();
  await waitFor(() => /Couldn't load the board views/.test(toast()));
  ok("the editor's script couldn't be loaded, with no words: Couldn't load the board views", /Couldn't load the board views/.test(toast()));
  w.ensureBoardViewsEditor_ = keepEnsure;
  TEXTID.filters = { rushOnly: true };

  console.log("\n=== The small menu (no moves script) ===");
  await setSel(d.getElementById("bdView"), "main");
  await waitFor(() => card("R1")); await settle();
  B().openMenu(null);
  ok("a menu for no card opens nothing", !d.querySelector(".bd-menu"));
  B().fallbackMenu(card("R1"), null);
  let menu = d.querySelector(".bd-menu");
  ok("the small menu placed by the card itself: Open in Orders list, Open in Run order, Copy order #", [...menu.querySelectorAll("[data-bd-menu]")].map(text).join("|") === "Open in Orders list|Open in Run order|Copy order #" &&
    /px$/.test(menu.style.top) && /px$/.test(menu.style.left));
  fire(menu, "click");
  ok("…a click on the menu between its items keeps it open", menu.isConnected);
  Object.defineProperty(w.navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } });
  menu.querySelector('[data-bd-menu="copy"]').click();
  await pause(20);
  ok("Copy order # refused by the browser: Couldn't copy.", /Couldn't copy\./.test(toast()) && !d.querySelector(".bd-menu"));
  const ctx = new w.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  card("A2").querySelector(".bd-card-top").dispatchEvent(ctx);
  menu = d.querySelector(".bd-menu");
  ok("a right-click on a card opens the small menu, without Run order for a step not on the floor", ctx.defaultPrevented && !!menu && menu.getAttribute("aria-label") === "Order A2" &&
    [...menu.querySelectorAll("[data-bd-menu]")].map(text).join("|") === "Open in Orders list|Copy order #");
  key(menu, "Escape");
  B().openMenu(card("R2"), card("R2").querySelector("[data-board-more]"));
  menu = d.querySelector(".bd-menu");
  ok("the menu asked for by the moves' api: the small menu for R2", !!menu && menu.getAttribute("aria-label") === "Order R2");
  key(menu, "Escape");

  console.log("\n=== Keyboard: a card outside the columns, the arrow keys ===");
  let scrolled = 0;
  w.Element.prototype.scrollIntoView = function () { scrolled++; };
  const stray = d.createElement("div");
  stray.setAttribute("data-board-card", ""); stray.tabIndex = 0;
  d.getElementById("bdFoot").appendChild(stray);
  stray.focus();
  const errs = pageErrors.length;
  key(stray, "ArrowDown");
  ok("an arrow key on a card that isn't in a column moves nothing", d.activeElement === stray && scrolled === 0);
  ok("…and breaks nothing on the page", pageErrors.length === errs);
  stray.remove();
  card("R2").focus();
  key(card("R2"), "ArrowDown");
  ok("…down from R2 goes to R1, brought into view", d.activeElement === card("R1") && card("R1").getAttribute("tabindex") === "0" && scrolled === 1);
  ok("a Home tile's link: the Run column is marked and brought into view", B().focusHome("run") === "ready" && head("ready").classList.contains("bd-col-focus") && scrolled === 2);
  d.querySelector("#bdBoard .bd-heads").remove();
  w.Element.prototype.scrollIntoView = function () { throw new Error("can't scroll"); };
  ok("…with the column heads not drawn (and a browser that can't scroll it into view), the column's cell is marked instead", B().focusHome("qa") === "made" && d.querySelector('[data-board-col="made"]').classList.contains("bd-col-focus"));
  delete w.Element.prototype.scrollIntoView;
  B().redraw();

  console.log("\n=== Lanes: by decoration, by customer; sorted by when placed ===");
  await setSel(d.getElementById("bdView"), "deco-lanes");
  await waitFor(() => d.querySelector(".bd-lane-head")); await settle();
  const laneHeads = () => [...d.querySelectorAll("#bdBoard .bd-lane-head")].map(text);
  ok("by decoration: " + laneHeads().join(" | "), laneHeads().join("|") === "▾ Embroidery 1|▾ No decoration 1");
  for (let i = 0; i < 9; i++) for (let j = 1; j <= 2; j++) ORDERS.push({ orderId: "C" + "ABCDEFGHI"[i] + j, orgId: "club", customerName: "Cust " + "ABCDEFGHI"[i], step: "blanksToOrder", placedAt: ago(5 - j) });
  ORDERS.push({ orderId: "C0", orgId: "club", step: "blanksToOrder", placedAt: ago(1) });
  await setSel(d.getElementById("bdView"), "cust-lanes");
  await waitFor(() => d.querySelector(".bd-lane-head")); await settle();
  ok("by customer: the 8 with the most cards, then Everyone else (one with no name among them): " + laneHeads().join(" | "),
    laneHeads().join("|") === "▾ Cust A 2|▾ Cust B 2|▾ Cust C 2|▾ Cust D 2|▾ Cust E 2|▾ Cust F 2|▾ Cust G 2|▾ Cust H 2|▾ Everyone else 3");
  ok("…sorted by name (none first), then oldest placed: " + cardsIn("open").slice(-3).join(" "),
    [...d.querySelectorAll('[data-lane="c:__other"] [data-board-card]')].map(el => el.dataset.order).join(" ") === "C0 CI1 CI2" &&
    [...d.querySelectorAll('[data-lane="c:Cust A"] [data-board-card]')].map(el => el.dataset.order).join(" ") === "CA1 CA2");
  ORDERS.push({ orderId: "C9", orgId: "club", step: "blanksToOrder", placedAt: ago(1) });
  ORDERS = ORDERS.filter(o => !(o && /^C[A-I]/.test(o.orderId)));
  d.getElementById("bdRefresh").click(); await settle();
  ok("…two cards with no name: one lane of their own, —", laneHeads().join("|") === "▾ — 2");
  ORDERS = clone(BASE);
  await setSel(d.getElementById("bdView"), "placed");
  await waitFor(() => head("np")); await settle();
  ok("sorted by when placed: the one with no date first", cardsIn("np").join() === "A1,A2");

  console.log("\n=== admin.js's helpers not there ===");
  const keep = w.eval("({ net30Status_, runTypeChip_, paidLabel_, runTypeLabel_, decorationTypesOn_, ordersViewToggle_ })");
  for (const k of ["net30Status_", "runTypeChip_", "paidLabel_", "runTypeLabel_", "ordersViewToggle_"]) w[k] = undefined;
  w.decorationTypesOn_ = () => ["embroidery", "dtf"];
  await go("#orders/board/main");
  await waitFor(() => card("R1")); await settle();
  ok("no List | Board switch without its helper", !!d.getElementById("boardPage") && !d.querySelector("#boardPage .ord-view-toggle"));
  ok("the Decoration filter names the types by their keys", [...filt("deco").options].map(o => o.textContent).join("|") === "All types|embroidery|dtf");
  ok("…a card's decorations as plain chips, its payment as plain words", text(card("R1").querySelector(".ro-chip")) === "embroidery" && text(card("R1").querySelector(".bd-pay")) === "unpaid" &&
    text(card("D1").querySelector(".bd-pay")) === "paid");
  ok("…no PO needed without the Net 30 helper", !card("A2").querySelector(".bd-blockers") && text(card("A2").querySelector(".bd-step")) === "PO needed");
  await setSel(d.getElementById("bdView"), "deco-lanes");
  await waitFor(() => d.querySelector(".bd-lane-head")); await settle();
  ok("…decoration lanes named by their keys: " + laneHeads().join(" | "), laneHeads().join("|") === "▾ embroidery 1|▾ No decoration 1");
  w.decorationTypesOn_ = undefined;
  await go("#orders/board/main");
  await waitFor(() => card("R1")); await settle();
  ok("no list of decoration types: no Decoration filter", !filt("deco") && !!filt("due"));
  for (const k of Object.keys(keep)) w[k] = keep[k];
  w.eval("adminOrgs = null");
  B().redraw();
  ok("no shop list: no shop line on the cards", !d.querySelector(".bd-shop") && !!card("A2"));
  await setSel(d.getElementById("bdView"), "abc");
  await waitFor(() => card("R2")); await settle();
  ok("…and no Shop filter", !filt("orgId") && !!filt("rushOnly"));
  ok("…R1 on the board before a search", !!card("R1"));
  d.getElementById("bdSearch").value = "example club"; fire(d.getElementById("bdSearch"), "input"); await pause(260);
  ok("…its shop's name searched for doesn't find R1 (no shop list to name the shop)", !card("R1") && !!head("x"));
  d.getElementById("bdSearch").value = ""; fire(d.getElementById("bdSearch"), "input"); await pause(260);
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }, { orgId: "district", name: "Example School District" }]) + ";");

  console.log("\n=== The board left while its views were on their way ===");
  const h2 = later(); hold.listBoardViews = h2.p;
  n = boards().length;
  const p = w.renderOrdersBoard(d.getElementById("app"), "main");
  await pause(20);
  w.eval('_currentAdminHash = "home"');
  delete hold.listBoardViews; h2.done();
  await p;
  ok("…nothing more is drawn or asked: no views in the list, no cards asked for", d.getElementById("bdView").options.length === 0 && boards().length === n);

  console.log("\n=== The views list can't be read ===");
  fail.listBoardViews = Object.assign(new Error(""), { keep: true });
  await go("#orders/board");
  await waitFor(() => card("R1")); await settle();
  ok("the built-in All steps view, and a note that the saved views couldn't be loaded", /couldn't be loaded, so this is the built-in "All steps" view/.test(text(d.getElementById("bdStatus"))) &&
    d.getElementById("bdView").closest("label").style.display === "none" && heads()[0] === "Unpaid");
  edited = null;
  d.getElementById("bdViews").click();
  await waitFor(() => edited);
  ok("…⚙ Views opens on no view (the built-in one isn't saved)", edited && edited.viewId === undefined && !("viewId" in lastBoard()));
  delete w.openBoardViewsEditor;
  delete fail.listBoardViews;

  console.log("\n=== On a phone ===");
  MOBILE = true;
  await go("#orders/board/main");
  await waitFor(() => card("A1")); await settle();
  const chips = () => [...d.querySelectorAll("#bdChips [data-bd-mcol]")];
  const chip = (k) => chips().find(c => c.dataset.bdMcol === k);
  ok("one column at a time, with chips; Ready over its limit is amber: " + chips().map(text).join(" | "), chip("ready").classList.contains("bd-over") && text(chip("ready")) === "Ready 2 / 1" &&
    !chip("made").classList.contains("bd-over"));
  const shown = () => d.querySelector("#bdChips .bd-chip-on").dataset.bdMcol;
  const board = d.getElementById("bdBoard");
  const touch = (type, x, y, target, nTouches = 1) => {
    const e = new w.Event(type, { bubbles: true });
    const list = Array.from({ length: nTouches }, () => ({ clientX: x, clientY: y }));
    Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : list });
    Object.defineProperty(e, "changedTouches", { value: list });
    target.dispatchEvent(e);
  };
  const first = shown();
  touch("touchstart", 300, 200, d.getElementById("bdFilters"));
  touch("touchend", 100, 200, board);
  ok("a swipe that starts off the board moves no column", shown() === first);
  touch("touchstart", 300, 200, board, 2);
  touch("touchend", 100, 200, board, 2);
  ok("…nor one with two fingers", shown() === first);
  touch("touchstart", 300, 200, board);
  touch("touchend", 100, 200, board);
  ok("…a swipe to the left with one finger on the board: the next column", shown() !== first);
  w.eval("applyFeatures_({ production: false })");
  await setSel(d.getElementById("bdView"), "digi");
  await settle();
  ok("a view whose only column's step is switched off, with no order in it: no column, no chip, no head", chips().length === 0 && !d.querySelector("[data-board-col-head]") &&
    text(d.getElementById("bdFoot")) === "11 open orders aren't on this view");
  w.eval("applyFeatures_({})");
  MOBILE = false;
  await setSel(d.getElementById("bdView"), "deco-lanes");
  await waitFor(() => d.querySelector(".bd-lane-head")); await settle();
  const laneBtn = d.querySelector('[data-bd-lane="d:embroidery"]');
  MOBILE = true;
  laneBtn.click();
  await pause(20);
  ok("a lane folded just as the screen became a phone's: saved, drawn for the phone, no lane button to keep the keyboard",
    JSON.stringify(w.eval("adminPrefs.board.lanesCollapsed['deco-lanes']")) === '["d:embroidery"]' && !d.querySelector("[data-bd-lane]") && !!d.querySelector(".bd-lane-title") &&
    d.activeElement !== laneBtn);
  MOBILE = false;
  B().redraw();

  console.log("\n=== Open in Run order (leaves the board) ===");
  B().openInRunOrder("club");
  await pause(30);
  ok("with no order number: the Run order isn't narrowed, and the address is #runorder", w._runOrderFocusOrder === "" && w.location.hash === "#runorder");
  await pause(200);

  finished = true;
  process.exit(process.exitCode || 0);
})();
