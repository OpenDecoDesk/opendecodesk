process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// The Orders board's moves (public/admin-board-moves.js, phase 12): where a card may go (chains of up to 3 steps, a
// How? choice, each column lit up or dimmed with its reason), the read before acting, the card pending and drawn back
// where the server says when a step is refused, dragging with the pointer, the keyboard's move mode and its live
// region, a long press, the confirmations before steps that can't be taken back or email the customer, and Production's
// Undo (undoFulfillmentStage) within 15 minutes, never for Made, Shipped or Ready for pickup.
// The real orders.js / db.js / board.js on sql.js, the real admin.js and board scripts in jsdom with fetch routed to
// that orders.js. A fixed clock (both sides) and the business time zone America/Chicago. Invented shops and people only.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const RealDate = Date;
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = RealDate.now(); while (RealDate.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };

// ---- A fixed clock: 23:40 in Chicago on 2026-03-09 (05:40 UTC on the 10th), moved on only by the test ----------------
const BASE = Date.parse("2026-03-10T05:40:00.000Z");
let shift = 0;
const clockNow = () => BASE + shift;

class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(clockNow()); }
  static now() { return clockNow(); }
}
global.Date = FixedDate;
{ const err = console.error; console.error = (...a) => { if (!/^No email provider is set up/.test(String(a[0]))) err(...a); }; }
const later = (minutes) => { shift += minutes * 60000; };

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\nreturn { insertOrder, createProduct, setLocaleSettings, stagePrereqError };")();
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => globalThis.__actor || 'someone@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(ordersSource()) + "\nreturn onRequestPost;")();
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString();

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES ('club','club','Example Club','t','t','{"card":true}');`);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", [JSON.stringify({ card: true, onDelivery: true, net30: true })]);
  await lib.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
  await lib.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const add = (id, days, extra = {}) => lib.insertOrder(d1, Object.assign({ orderId: id, orgId: "club", customerName: "Pat " + id, contact: "pat@example.com",
    placedAt: daysAgo(days), shippingAddress: { name: "Pat", line1: "1 Main St", city: "Town", state: "IL", zip: "60000" } }, extra),
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }]);
  const set = (id, cols) => d1._raw.run(`UPDATE orders SET paid = 1${cols.map(c => ", " + c + " = ?").join("")} WHERE orderId = ?`, [...cols.map(() => daysAgo(1)), id]);
  const blanksIn = (id) => d1._raw.run("UPDATE order_items SET blankOrderedAt = ?, blankReceivedAt = ? WHERE orderId = ?", [daysAgo(1), daysAgo(1), id]);
  const DONE_DESIGN = ["digitizingCompleteAt"];
  const RAN = [...DONE_DESIGN, "blankOrderedAt", "blankReceivedAt"];
  for (const id of ["NEW1", "NEW2", "FAR1", "GONE1"]) await add(id, 30);
  await add("BTO1", 25); set("BTO1", DONE_DESIGN);
  for (const id of ["RUN1", "RUN2", "RUN3"]) { await add(id, 20); set(id, RAN); blanksIn(id); }
  for (const id of ["MADE1", "MADE2", "MADE3", "MADE4", "MADE5", "MADE6"]) { await add(id, 15); set(id, [...RAN, "manufacturedAt"]); blanksIn(id); }
  await add("PACK1", 12); set("PACK1", [...RAN, "manufacturedAt", "qaPackedAt"]); blanksIn("PACK1");
  await add("PACK2", 12); set("PACK2", [...RAN, "manufacturedAt", "qaPackedAt"]); blanksIn("PACK2");
  for (const id of ["PICK1", "PICK2"]) { await add(id, 11, { shippingAddress: null }); set(id, [...RAN, "manufacturedAt", "qaPackedAt"]); blanksIn(id); }
  set("PICK2", ["readyForPickupAt"]);
  await add("SHIP1", 10); set("SHIP1", [...RAN, "manufacturedAt", "qaPackedAt", "shippedAt"]); blanksIn("SHIP1");
  await add("DEL1", 9); set("DEL1", [...RAN, "manufacturedAt", "qaPackedAt", "shippedAt", "deliveredAt"]); blanksIn("DEL1");
  await add("DONE1", 8); set("DONE1", [...RAN, "manufacturedAt", "qaPackedAt", "shippedAt", "deliveredAt", "completedAt"]); blanksIn("DONE1");
  await add("POD1", 7); d1._raw.run("UPDATE orders SET payOnDelivery = 1 WHERE orderId = 'POD1'");

  const call = async (body) => {
    const x = await api({ env: { DB: d1 }, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    return { status: x.status, text, body: JSON.parse(text) };
  };

  const sent = [], hooks = { before: null, fail: null };
  class Loader extends ResourceLoader {
    fetch(url) { const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.__clockNow = clockNow;
      win.eval(`(function(){ const R = Date; class D extends R { constructor(...a){ if (a.length) super(...a); else super(window.__clockNow()); } static now(){ return window.__clockNow(); } } window.Date = D; })();`);
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (!u.includes("/api/orders")) return reply(200, { status: "ok", prefs: {} });
        sent.push(b);
        if (hooks.before) await hooks.before(b);
        const f = hooks.fail && hooks.fail(b);
        if (f) return reply(f.status, f.body);
        const x = await call(b);
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const as = (role) => { globalThis.__role = role; globalThis.__actor = role + "@example.com"; w.eval(roles.asRole(role, { id: 1, name: "Pat " + role })); };
  const go = async (hash) => { w.location.hash = hash; await pause(5); await w.adminRoute(); await pause(120); };
  const card = (id) => d.querySelector(`[data-board-card][data-order="${id}"]`);
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }]) + ";");
  const toastLog = [];
  { const orig = w.showToast; w.showToast = (m, e) => { toastLog.push(String(m)); return orig(m, e); }; }
  const lastToast = () => toastLog[toastLog.length - 1] || "";
  const live = async () => { await pause(45); return text(d.getElementById("bdLive")); };
  const sentOf = (action, id) => sent.filter(b => b.action === action && (!id || b.orderId === id || (b.orderIds || []).includes(id)));
  const key = (el, k, extra = {}) => { const e = new w.KeyboardEvent("keydown", Object.assign({ key: k, bubbles: true, cancelable: true }, extra)); el.dispatchEvent(e); return e; };
  const answer = async (yes = true) => { await waitFor(() => d.getElementById(yes ? "cmOk" : "cmCancel")); const b = d.getElementById(yes ? "cmOk" : "cmCancel"); const t = text(d.querySelector(".admin-modal")); if (b) b.click(); await pause(20); return t; };
  const confirmText = async () => { await waitFor(() => d.getElementById("cmOk")); return text(d.querySelector(".admin-modal")); };
  const settle = async (ms = 250) => { await pause(ms); };
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  const B = w.__board, M = w.__boardMoves;
  const full = async (id) => M.ensureFull("club", id, B.order("club", id).fingerprint, true);
  const T = async (id, rowExtra, foExtra) => M.targets(Object.assign({}, B.order("club", id), rowExtra || {}), Object.assign({}, await full(id), foExtra || {}));
  const firsts = (t) => t && t.ok ? t.chains.map(ch => ch.map(n => n.hop.id).join(" then ")).join(" | ") : "";

  console.log("=== 1. Where a card may go: chains of up to 3 steps, and why not ===");
  let t = await T("NEW1");
  ok("an unpaid order may go to Design three ways (a How? choice): Mark as paid, Set to pay on delivery, Put it on Net 30",
    t.design.ok && firsts(t.design) === "markPaid | podOn | terms");
  ok("…to Ready to run in 3 steps: paid, digitizing complete, blanks from stock", t.ready.ok && t.ready.chains[0].map(n => n.hop.id).join(",") === "markPaid,digitizingComplete,blanksFromStock");
  ok("…but not to Made: that's more than 3 steps away", !t.made.ok && t.made.why === "That's more than 3 steps away: move it a column or two at a time");
  ok("…and never into In production: that's the Run order's", !t["in-production"].ok && t["in-production"].why === "Start it on the Run order");
  ok("its own column says it's there", !t["not-paid"].ok && t["not-paid"].here === true && t["not-paid"].why === "It's in this column");
  t = await T("BTO1");
  ok("a choice keeps the shortest chain and one a step longer: Ready to run by blanks from stock, or ordered then received",
    firsts(t.ready) === "blanksFromStock | blankOrdered then blankReceived");
  ok("a paid order can't go back to Unpaid: the payment is voided in Payments", !t["not-paid"].ok && t["not-paid"].why === "Void the payment in 💰 Payments");
  ok("an Admin may take a step back with Dates… (Design: clear digitizing complete)", firsts(t.design) === "dates:digitizingComplete" &&
    t.design.chains[0][0].hop.label() === "Change it in Dates… (clear digitizing complete)");
  t = await T("RUN1");
  ok("ready to run → Packed is one chain: mark made, then QA'd and packed", firsts(t.packed) === "manufactured then qaPacked");
  ok("…and further back than one step it can't go", !t["blanks-to-order"].ok && t["blanks-to-order"].why === "It can't go back there from Ready to run");
  t = await T("MADE1");
  ok("made → Ready to run: Manufactured can't be taken back", !t.ready.ok && t.ready.why === "Manufactured can't be taken back — the blanks were used.");
  ok("made → Completed in 3: QA'd and packed, delivered, completed", firsts(t.completed) === "qaPacked then delivered then complete");
  t = await T("SHIP1");
  ok("shipped → Made: Manufactured can't be taken back (no hop at all reaches it)", !t.made.ok && t.made.why === "Manufactured can't be taken back — the blanks were used.");
  ok("shipped → Packed: Dates… (clear shipped), warning that the customer was emailed", firsts(t.packed) === "dates:shipped" &&
    t.packed.chains[0][0].hop.warn() === "The customer was already emailed that it shipped.");
  t = await T("DONE1");
  ok("a completed order goes back only to Delivered, by Reopen it", firsts(t.delivered) === "reopen" && t.delivered.chains[0][0].hop.label() === "Reopen it");
  ok("…anywhere else: Reopen it first", ["not-paid", "ready", "shipped"].every(k => !t[k].ok && t[k].why === "Reopen it first"));
  t = await T("POD1");
  ok("a pay on delivery order goes back to Unpaid by taking pay on delivery off", firsts(t["not-paid"]) === "podOff" && t["not-paid"].chains[0][0].hop.label() === "Take pay on delivery off");
  const fullPOD1 = await full("POD1");
  t = await T("POD1", { designsMissing: 1 });
  ok("design missing: digitizing can't be marked complete (one design)", !t["blanks-to-order"].ok && t["blanks-to-order"].why === "1 order design hasn't been uploaded yet (Edit items → Files → Order design)");
  t = await T("POD1", { designsMissing: 2 });
  ok("…two designs", t["blanks-to-order"].why === "2 order designs haven't been uploaded yet (Edit items → Files → Order design)");
  ok("…in the server's own words (db.js stagePrereqError), one design and two", [1, 2].every(n => {
    const server = lib.stagePrereqError({ orderDesignsMissing: n, paid: true }, "digitizingComplete");
    return server && server === M.targets(Object.assign({}, B.order("club", "POD1"), { designsMissing: n }), fullPOD1)["blanks-to-order"].why; }));
  t = await T("PICK1");
  ok("a pickup order is never shipped: Shipped says so plainly (not \"more than 3 steps away\")", !t.shipped.ok && t.shipped.why === "A pickup order isn't shipped: use Ready for pickup");
  t = await T("MADE1", { step: "readyToRun", fingerprint: "drawn-a-while-ago" });
  ok("a card drawn before it was made, dropped on Made where it really is now: It's already there — refresh", !t.made.ok && t.made.why === "It's already there — refresh");
  ok("…while the card's own column still says it's in it", t.ready.here === true);
  t = await T("NEW1", { step: "cancelled" }, { items: [{ id: 1, name: "Cap", cancelDate: "2026-03-01" }] });
  ok("a cancelled order stays where it is", Object.values(t).every(x => !x.ok) && t.design.why === "A cancelled or voided order stays where it is");
  t = await T("RUN1", { step: "garmentsWaiting", ownWaiting: 1 });
  ok("an order held at its step (no step ahead open, only one back) says what holds it: the customer's garments", !t.ready.ok && !t.made.ok &&
    t.ready.why === "The customer's garments haven't been checked in yet" && t.made.why === t.ready.why && t.design.ok);
  {
    const cols = B.columns;
    B.columns = () => cols().concat([{ key: "gone", label: "Cancelled", steps: ["cancelled", "voided"] }]);
    t = await T("NEW1");
    B.columns = cols;
    ok("a column of cancelled and voided orders: cancel or void it from its ⋯ menu", !t.gone.ok && t.gone.why === "Cancel or void it from its ⋯ menu");
  }
  as("production");
  t = await T("NEW1");
  ok("Production: Design needs a payment its role can't record", !t.design.ok && t.design.why === "Your role can't record payments");
  t = await T("PACK1");
  ok("Production: someone else's QA'd and packed is taken back only by a manager with Dates…", !t.made.ok &&
    t.made.why === "Only your own step can be taken back, within 15 minutes. Ask a manager to change it with Dates….");
  t = await T("MADE1");
  ok("Production: made → Packed (QA'd and packed is its step)", firsts(t.packed) === "qaPacked");
  as("staff");
  t = await T("NEW1");
  ok("Back office: Design by a payment or Net 30, not pay on delivery (its role can't)", firsts(t.design) === "markPaid | terms");
  t = await T("POD1");
  ok("Back office: can't take pay on delivery off", !t["not-paid"].ok && t["not-paid"].why === "Your role can't change pay on delivery");
  as("admin");

  console.log("\n=== 2. Lighting up the columns, and moving with the keyboard (the live region says each step) ===");
  const head = (k) => [...d.querySelectorAll("[data-board-col-head]")].find(el => el.dataset.boardColHead === k);
  const cell = (k) => B.columnEls(k)[0];
  const busy = () => w.__boardHooks.busy();
  const title0 = head("made").getAttribute("title");
  let c = card("NEW1");
  c.focus();
  let e = key(c, " ");
  ok("Space on a card picks it up (the key is taken)", e.defaultPrevented && busy());
  ok("…while its order is read every column waits, its own column marked as where it's from",
    cell("design").classList.contains("bd-drop-wait") && head("made").classList.contains("bd-drop-wait") && cell("not-paid").classList.contains("bd-drop-from"));
  ok("…the card is marked as held", card("NEW1").classList.contains("bd-grabbed") && card("NEW1").getAttribute("aria-grabbed") === "true");
  e = key(card("NEW1"), "ArrowRight");
  ok("…arrow keys before it's read are taken and do nothing yet", e.defaultPrevented);
  await waitFor(() => !cell("design").classList.contains("bd-drop-wait"));
  ok("the live region lists where it can go and how to choose", await live() === "Picked up order NEW1. It can go to: Design, Blanks to order, Blanks ordered, Ready to run. Use Left and Right to choose, Enter to drop, Escape to cancel.");
  ok("columns it can go to light up, saying how", cell("design").classList.contains("bd-drop-ok") && head("design").getAttribute("title") === "Drop here: Mark as paid");
  ok("columns it can't are dimmed, with why", head("made").classList.contains("bd-drop-no") && head("made").getAttribute("title") === "That's more than 3 steps away: move it a column or two at a time"
    && cell("in-production").classList.contains("bd-drop-no") && cell("in-production").getAttribute("title") === "Start it on the Run order");
  key(card("NEW1"), "ArrowRight");
  ok("Right: the next column it can go to, and how", await live() === "Design: Mark as paid." && cell("design").classList.contains("bd-drop-over"));
  key(card("NEW1"), "End");
  ok("End: the last (3 steps, said in turn)", await live() === "Ready to run: Mark as paid, then mark digitizing complete, then use blanks from stock." &&
    cell("ready").classList.contains("bd-drop-over") && !cell("design").classList.contains("bd-drop-over"));
  key(card("NEW1"), "ArrowLeft");
  ok("Left: the one before (Blanks ordered)", await live() === "Blanks ordered: Mark as paid, then mark digitizing complete, then mark blank ordered.");
  key(card("NEW1"), "Home"); await live();
  key(card("NEW1"), "ArrowLeft");
  ok("Home, then Left at the first: stays on Design", await live() === "Design: Mark as paid.");
  key(card("NEW1"), "ArrowRight"); key(card("NEW1"), "ArrowRight"); key(card("NEW1"), "ArrowRight"); key(card("NEW1"), "ArrowRight");
  ok("Right past the last: stays on Ready to run", await live() === "Ready to run: Mark as paid, then mark digitizing complete, then use blanks from stock.");
  ok("Up and Down are taken while it's held; other keys are not", key(card("NEW1"), "ArrowUp").defaultPrevented && !key(card("NEW1"), "a").defaultPrevented);
  ok("the board doesn't refresh under a held card", busy());
  key(card("NEW1"), "Escape");
  ok("Escape: Move cancelled", await live() === "Move cancelled." && !busy());
  ok("…every column as it was, its title back", !d.querySelector(".bd-drop-ok, .bd-drop-no, .bd-drop-wait, .bd-drop-from, .bd-drop-over, .bd-grabbed, [data-bd-title0]") &&
    head("made").getAttribute("title") === title0 && !cell("design").hasAttribute("title"));
  key(card("NEW1"), " "); await waitFor(() => d.querySelector(".bd-drop-ok"));
  e = key(card("NEW1"), "Tab");
  ok("Tab drops it too, and leaves Tab to move on", !e.defaultPrevented && !busy() && await live() === "Move cancelled.");
  key(card("NEW1"), " "); await waitFor(() => d.querySelector(".bd-drop-ok"));
  key(card("NEW1"), "Enter");
  ok("Enter with no column chosen: dropped where it was", await live() === "No column chosen. Dropped where it was." && !busy() && sentOf("markPaidManual").length === 0);
  key(card("NEW1"), " "); await waitFor(() => d.querySelector(".bd-drop-ok"));
  key(card("BTO1"), " ");
  await waitFor(() => d.querySelector(".bd-drop-ok"));
  ok("Space on another card drops the first and picks that one up", card("BTO1").classList.contains("bd-grabbed") && !card("NEW1").classList.contains("bd-grabbed") &&
    /^Picked up order BTO1\. It can go to: Design, Blanks ordered, Ready to run, Made · to QA, Packed\./.test(await live()));
  key(card("BTO1"), "Escape"); await live();
  hooks.fail = (b) => b.action === "getOrdersByIds" && b.orderIds[0] === "FAR1" ? { status: 500, body: { status: "error", message: "The server is resting." } } : null;
  key(card("FAR1"), " ");
  await waitFor(() => !busy());
  const why0 = await live();
  ok("an order that can't be read: the live region says so and it's put down", why0 === "The server is resting." && !busy() && !d.querySelector(".bd-grabbed"));
  hooks.fail = null;

  console.log("\n=== 3. A move: read first, How?, each step's own window, pending, drawn where the server says ===");
  key(card("NEW1"), " "); await waitFor(() => d.querySelector(".bd-drop-ok"));
  key(card("NEW1"), "ArrowRight");
  key(card("NEW1"), "Enter");
  await waitFor(() => d.querySelector("[data-bd-pick]"));
  let modal = d.querySelector(".admin-modal");
  ok("Enter on Design: the How? window, one button for each way", /Move order NEW1 to Design/.test(text(modal)) && /How\?/.test(text(modal)) &&
    [...modal.querySelectorAll("[data-bd-pick]")].map(text).join(" | ") === "Mark as paid | Set to pay on delivery | Put it on Net 30… | Cancel");
  ok("…the card is pending meanwhile", card("NEW1").classList.contains("bd-pending") && text(card("NEW1").querySelector(".bd-pending-note")) === "Checking…" && busy());
  ok("…and the order was read again first (getBoardOrders for it)", sent.some(b => b.action === "getBoardOrders" && JSON.stringify(b).includes("NEW1")));
  modal.querySelector('[data-bd-pick="-1"]').click();
  await waitFor(() => !card("NEW1").classList.contains("bd-pending"));
  ok("Cancel: nothing done, the card not pending, still in Unpaid, the keyboard back on it",
    sentOf("markPaidManual").length === 0 && B.columnOf(B.order("club", "NEW1")) === "not-paid" && d.activeElement === card("NEW1") && !busy());
  key(card("NEW1"), " "); await waitFor(() => d.querySelector(".bd-drop-ok"));
  key(card("NEW1"), "ArrowRight"); key(card("NEW1"), "Enter");
  await waitFor(() => d.querySelector("[data-bd-pick]"));
  d.querySelector(".admin-modal").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await waitFor(() => !card("NEW1").classList.contains("bd-pending"));
  ok("Escape on the How? window is Cancel", !d.querySelector("[data-bd-pick]") && sentOf("markPaidManual").length === 0 && !busy());
  key(card("NEW1"), " "); await waitFor(() => d.querySelector(".bd-drop-ok"));
  key(card("NEW1"), "ArrowRight"); key(card("NEW1"), "Enter");
  await waitFor(() => d.querySelector("[data-bd-pick]"));
  d.querySelector('[data-bd-pick="0"]').click();
  await waitFor(() => d.getElementById("cmOk"));
  ok("Mark as paid: its own window (When was it paid?), the card saying what's under way", /Mark order NEW1 as paid\?/.test(text(d.querySelector(".admin-modal"))) &&
    text(card("NEW1").querySelector(".bd-pending-note")) === "Mark as paid…");
  await answer(true);
  await waitFor(() => B.columnOf(B.order("club", "NEW1")) === "design" && !card("NEW1").classList.contains("bd-pending"));
  ok("…paid on the server and drawn in Design", sentOf("markPaidManual", "NEW1").length === 1 && B.columnOf(B.order("club", "NEW1")) === "design");
  ok("…the live region says where it went", await live() === "Moved order NEW1 to Design.");
  ok("…no Undo for a payment", !d.querySelector(".bd-undo"));

  // Someone else changes it after the board was drawn.
  d1._raw.run("UPDATE orders SET paid = 1 WHERE orderId = 'FAR1'");
  await M.doMove("club", "FAR1", "design", { how: "keyboard" });
  ok("read before acting: changed by someone else — nothing done, it says where it is now", lastToast() === "Changed by someone else — it's now in Design." &&
    await live() === "Changed by someone else — it's now in Design." && sentOf("markPaidManual", "FAR1").length === 0);
  ok("…and the card is drawn there", B.columnOf(B.order("club", "FAR1")) === "design" && !card("FAR1").classList.contains("bd-pending"));
  d1._raw.run("UPDATE orders SET voidedAt = ? WHERE orderId = 'GONE1'", [daysAgo(0)]);
  await M.doMove("club", "GONE1", "design", { how: "keyboard" });
  ok("an order voided meanwhile: changed by someone else, now voided (not on this view)", lastToast() === "Changed by someone else — it's now in Voided (not on this view)." &&
    sentOf("markPaidManual", "GONE1").length === 0);
  d1._raw.run("DELETE FROM order_items WHERE orderId = 'GONE1'"); d1._raw.run("DELETE FROM orders WHERE orderId = 'GONE1'");
  await M.doMove("club", "GONE1", "design", { how: "keyboard" });
  ok("an order gone meanwhile: it isn't on the board any more", lastToast() === "Order GONE1 isn't on the board any more." && sentOf("markPaidManual", "GONE1").length === 0);
  await M.doMove("club", "BTO1", "in-production", { how: "menu" });
  ok("a column it can't go to (asked directly): why, and nothing done", lastToast() === "Start it on the Run order" && sentOf("setFulfillmentStage", "BTO1").length === 0);

  let p = M.doMove("club", "RUN1", "packed", { how: "drag" });
  let q = await confirmText();
  ok("two steps in one move ask first, naming each and what can't be undone",
    /Move order RUN1 to Packed\?/.test(q) && q.includes("Mark made, then mark QA'd and packed. Each step asks for its details in turn.") && q.includes("Marking it made uses up the blanks and transfers. It can't be taken back."));
  ok("…its Move button is the danger kind", d.getElementById("cmOk").classList.contains("admin-btn-danger") && text(d.getElementById("cmOk")) === "Move");
  await answer(false); await p;
  ok("Cancel: nothing sent", sentOf("setFulfillmentStage", "RUN1").length === 0 && B.columnOf(B.order("club", "RUN1")) === "ready");
  p = M.doMove("club", "RUN1", "packed", { how: "drag" });
  await answer(true);
  q = await answer(true);
  ok("…Move: the first step's own window (Mark order RUN1 as manufactured?)", /Mark order RUN1 as manufactured\?/.test(q));
  q = await answer(true);
  ok("…then the second's (QA and packed)", /Mark order RUN1 as QA and packed\?/.test(q));
  await p;
  ok("both steps sent in order, and the card drawn in Packed", sentOf("setFulfillmentStage", "RUN1").map(b => b.stage).join(",") === "manufactured,qaPacked" &&
    B.columnOf(B.order("club", "RUN1")) === "packed");
  ok("…the Undo toast names the last step as it's written: QA'd and packed", text(d.querySelector(".bd-undo span")) === "Order RUN1: QA'd and packed.");
  d.querySelector(".bd-undo-x").click();
  ok("✕ closes the Undo toast", !d.querySelector(".bd-undo"));

  p = M.doMove("club", "RUN2", "packed", { how: "drag" });
  await answer(true); await answer(true);
  await answer(false);
  await p;
  ok("a step cancelled half way: the move stops, the card where the server says (Made)", sentOf("setFulfillmentStage", "RUN2").map(b => b.stage).join(",") === "manufactured" &&
    B.columnOf(B.order("club", "RUN2")) === "made");
  ok("…and the toast says so", lastToast() === "Order RUN2 is now in Made · to QA." && !d.querySelector(".bd-undo"));

  hooks.fail = (b) => b.action === "setFulfillmentStage" && b.orderId === "MADE1" ? { status: 409, body: { status: "error", message: "Example refusal." } } : null;
  c = card("MADE1"); c.focus();
  key(c, " "); await waitFor(() => d.querySelector(".bd-drop-ok"));
  key(card("MADE1"), "ArrowRight"); key(card("MADE1"), "Enter");
  await answer(true);
  await waitFor(() => !card("MADE1").classList.contains("bd-pending"));
  await pause(50);
  hooks.fail = null;
  ok("refused by the server: its message shown", toastLog.includes("Couldn't update stage: Example refusal."));
  ok("…the card snaps back to Made, not pending, the keyboard on it", B.columnOf(B.order("club", "MADE1")) === "made" && !card("MADE1").classList.contains("bd-pending") && d.activeElement === card("MADE1"));
  ok("…no Undo and no word of a move", !d.querySelector(".bd-undo") && !/Moved order MADE1/.test(await live()));
  hooks.fail = (b) => b.action === "setFulfillmentStage" && b.orderId === "MADE1" ? { status: 409, body: { status: "error", message: "Example refusal." } } : null;
  for (const how of ["drag", "keyboard"]) {
    d.activeElement && d.activeElement.blur && d.activeElement.blur();
    p = M.doMove("club", "MADE1", "packed", { how });
    await answer(true); await p;
    ok(how === "keyboard" ? "…a keyboard move refused puts the keyboard back on its card" : "…a dragged one leaves the focus alone", (d.activeElement === card("MADE1")) === (how === "keyboard"));
  }
  hooks.fail = null;

  p = M.doMove("club", "MADE4", "packed", { how: "drag" });
  const p2 = M.doMove("club", "MADE4", "packed", { how: "drag" });
  await p2;
  await answer(true); await p;
  ok("a second move of the same card while one runs does nothing", sentOf("setFulfillmentStage", "MADE4").length === 1 && B.columnOf(B.order("club", "MADE4")) === "packed");
  if (d.querySelector(".bd-undo-x")) d.querySelector(".bd-undo-x").click();

  // Someone else marks it delivered between the read and the act: the server's 409 already_done is no error and no move.
  hooks.before = async (b) => { if (b.action === "setFulfillmentStage" && b.orderId === "PACK1") d1._raw.run("UPDATE orders SET deliveredAt = ? WHERE orderId = 'PACK1'", [daysAgo(0)]); };
  const toastsBefore = toastLog.length;
  p = M.doMove("club", "PACK1", null, { hopId: "delivered", menu: true });
  q = await answer(true); await p;
  hooks.before = null;
  const raceToasts = toastLog.slice(toastsBefore);
  ok("a step someone else set meanwhile (409 already_done): Already done by someone else, no \"Could not update stage\"", /Mark order PACK1 as delivered\?/.test(q) &&
    raceToasts.some(m => /^Already done by someone else/.test(m)) && !raceToasts.some(m => /^Could not update stage/.test(m)));
  ok("…the card refreshed to where it really is, with no Undo and no word of a move", B.columnOf(B.order("club", "PACK1")) === "delivered" && !d.querySelector(".bd-undo") &&
    !/Moved order PACK1/.test(await live()) && !M.menuItems("club", "PACK1", B.order("club", "PACK1"), await full("PACK1")).some(it => /^Undo/.test(it.label)));

  console.log("\n=== 3b. One step from the card's menu (through the moves: read, warn, pending) ===");
  await M.doMove("club", "MADE4", null, { hopId: "manufactured", menu: true });
  ok("a step already done: That step isn't open for it any more", lastToast() === "That step isn't open for order MADE4 any more.");
  p = M.doMove("club", "PACK2", null, { hopId: "shipped", menu: true });
  q = await confirmText();
  ok("Mark shipped asks first: the customer is emailed", /Move order PACK2 to Shipped\?/.test(q) && q.includes("Mark shipped.") && q.includes("The customer is emailed that it shipped.") &&
    !d.getElementById("cmOk").classList.contains("admin-btn-danger"));
  await answer(false); await p;
  ok("…Cancel: nothing sent", sentOf("setFulfillmentStage", "PACK2").length === 0);
  p = M.doMove("club", "PACK2", null, { hopId: "shipped", menu: true });
  await answer(true);
  await waitFor(() => d.querySelector(".admin-pass-overlay form"));
  d.querySelector(".admin-pass-overlay form").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await p;
  ok("…Move, then the tracking window: shipped, in Shipped", sentOf("setFulfillmentStage", "PACK2").map(b => b.stage).join() === "shipped" && B.columnOf(B.order("club", "PACK2")) === "shipped");
  ok("…and no Undo for Shipped (the customer was emailed)", !d.querySelector(".bd-undo"));
  t = await T("BTO1", {}, { needsDesignApproval: true, needsDigitizing: false });
  ok("marking a design approved the customer hasn't approved warns first", t["blanks-ordered"].ok && t["blanks-ordered"].chains[0][0].hop.id === "designApproved" &&
    t["blanks-ordered"].chains[0][0].hop.warn(t["blanks-ordered"].chains[0][0].before) === "The customer hasn't approved the proof.");
  hooks.fail = (b) => b.action === "getOrdersByIds" && b.orderIds[0] === "NEW2" ? { status: 500, body: { status: "error", message: "The server is resting." } } : null;
  await M.doMove("club", "NEW2", "design", { how: "drag" });
  hooks.fail = null;
  ok("an order that can't be read when moved: the message, and the card not pending", lastToast() === "Couldn't move it: The server is resting." && !card("NEW2").classList.contains("bd-pending") && !busy());

  console.log("\n=== 4. Steps back, and Undo within 15 minutes ===");
  const tenSec = [], cleared = new Set();
  { const st = w.setTimeout, ct = w.clearTimeout;
    w.setTimeout = (fn, ms, ...a) => { const id = st(fn, ms, ...a); if (ms === 10000) tenSec.push({ fn, id }); return id; };
    w.clearTimeout = (id) => { cleared.add(id); return ct(id); }; }
  const undoBox = () => d.querySelector(".bd-undo");
  p = M.doMove("club", "NEW2", "design", { how: "drag" });
  await waitFor(() => d.querySelector("[data-bd-pick]"));
  d.querySelector('[data-bd-pick="1"]').click();
  q = await answer(true);
  ok("Set to pay on delivery: its own question first", /Set order NEW2 to pay on delivery\?/.test(q));
  await p;
  ok("…set on the server, the card in Design, and an Undo toast: pay on delivery", sentOf("setPayOnDelivery", "NEW2").map(b => b.on).join() === "true" &&
    B.columnOf(B.order("club", "NEW2")) === "design" && text(undoBox() && undoBox().querySelector("span")) === "Order NEW2: pay on delivery.");
  ok("…the live region says Undo stays on the menu for 15 minutes", await live() === "Order NEW2: pay on delivery. Undo is on the order's menu for 15 minutes.");
  ok("…the toast goes by itself after 10 seconds", tenSec.length > 0);
  const armed = tenSec[tenSec.length - 1];
  undoBox().dispatchEvent(new w.Event("pointerenter"));
  ok("…but not while the pointer is on it", cleared.has(armed.id));
  undoBox().dispatchEvent(new w.Event("pointerleave"));
  ok("…and the 10 seconds start again when it leaves", tenSec[tenSec.length - 1] !== armed);
  undoBox().querySelector("[data-bd-undo]").click();
  q = await answer(true);
  ok("Undo: pay on delivery is taken off again (its own question)", /Take pay on delivery off order NEW2\?/.test(q));
  await waitFor(() => B.columnOf(B.order("club", "NEW2")) === "not-paid");
  ok("…sent, the toast gone, the card back in Unpaid", sentOf("setPayOnDelivery", "NEW2").map(b => b.on).join() === "true,false" && !undoBox() && B.columnOf(B.order("club", "NEW2")) === "not-paid");

  p = M.doMove("club", "DEL1", "completed", { how: "drag" });
  q = await answer(true);
  await p;
  ok("Delivered → Completed: When was it completed?, then an Undo toast", /Mark order DEL1 as completed\?/.test(q) && sentOf("setOrderCompleted", "DEL1").map(b => b.completed).join() === "true" &&
    text(undoBox() && undoBox().querySelector("span")) === "Order DEL1: completed.");
  undoBox().querySelector("[data-bd-undo]").click();
  await waitFor(() => sentOf("setOrderCompleted", "DEL1").length === 2);
  await waitFor(() => B.columnOf(B.order("club", "DEL1")) === "delivered");
  ok("…Undo reopens it, back in Delivered", sentOf("setOrderCompleted", "DEL1").map(b => b.completed).join() === "true,false" && B.columnOf(B.order("club", "DEL1")) === "delivered");

  p = M.doMove("club", "DONE1", "delivered", { how: "drag" });
  q = await answer(false); await p;
  ok("Completed → Delivered asks Reopen order …? first; Back does nothing", /Reopen order DONE1\?/.test(q) && sentOf("setOrderCompleted", "DONE1").length === 0);
  p = M.doMove("club", "DONE1", "delivered", { how: "drag" });
  await answer(true); await p;
  ok("…Reopen: reopened, in Delivered, no Undo", sentOf("setOrderCompleted", "DONE1").map(b => b.completed).join() === "false" && B.columnOf(B.order("club", "DONE1")) === "delivered" && !undoBox());

  p = M.doMove("club", "SHIP1", "packed", { how: "drag" });
  q = await answer(true);
  ok("Shipped → Packed for an Admin: Dates…, warning the customer was already emailed", q.includes("Change it in Dates… (clear shipped).") && q.includes("The customer was already emailed that it shipped."));
  await waitFor(() => d.querySelector(".admin-modal [data-modal-close]"));
  ok("…the toast says what to clear, and the Dates window opens", toastLog.includes("Clear the Shipped date, then Save.") && !!d.querySelector(".admin-modal"));
  d.querySelector(".admin-modal [data-modal-close]").click();
  await p;
  ok("…closed without saving: nothing changed, still in Shipped", B.columnOf(B.order("club", "SHIP1")) === "shipped" && !card("SHIP1").classList.contains("bd-pending"));

  // Production, on its own view.
  as("production");
  await go("#orders/board");
  await waitFor(() => card("MADE2"));
  ok("Production lands on its own view (Ready to run, In production, Made, QA'd and packed)", B.columns().map(x => x.label).join(", ") === "Ready to run, In production, Made, QA'd and packed");
  c = card("MADE2"); c.focus();
  key(c, " "); await waitFor(() => d.querySelector(".bd-drop-ok"));
  ok("Production picks up a made order: it can go to QA'd and packed only", /It can go to: QA'd and packed\./.test(await live()));
  key(card("MADE2"), "ArrowRight"); key(card("MADE2"), "Enter");
  q = await answer(true);
  await waitFor(() => undoBox());
  ok("one step with nothing to warn of: no Move question, straight to its own window", /Mark order MADE2 as QA and packed\?/.test(q));
  ok("…an Undo toast for Production's own step", text(undoBox().querySelector("span")) === "Order MADE2: QA'd and packed." && B.columnOf(B.order("club", "MADE2")) === "packed");
  undoBox().querySelector("[data-bd-undo]").click();
  await waitFor(() => sentOf("undoFulfillmentStage", "MADE2").length && B.columnOf(B.order("club", "MADE2")) === "made");
  const u = sentOf("undoFulfillmentStage", "MADE2")[0];
  ok("Undo calls undoFulfillmentStage for that step", u && u.stage === "qaPacked" && u.org === "club");
  ok("…it's taken back: the card in Made again, and the toast says so", B.columnOf(B.order("club", "MADE2")) === "made" && toastLog.includes("Took back QA'd and packed on order MADE2.") && !undoBox());

  p = M.doMove("club", "MADE3", "packed", { how: "drag" });
  await answer(true); await p;
  later(10);
  tenSec[tenSec.length - 1].fn();
  ok("the toast goes after its 10 seconds", !undoBox());
  let row = B.order("club", "MADE3"), fo = await full("MADE3");
  let items = M.menuItems("club", "MADE3", row, fo);
  ok("10 minutes on, Undo is on the card's menu", items.some(it => it.label === "Undo: QA'd and packed" && typeof it.fn === "function"));
  t = M.targets(row, fo);
  ok("…and Made lights up for it: Take back QA'd and packed", t.made.ok && t.made.chains[0][0].hop.id === "undo:qaPacked" && t.made.chains[0][0].hop.label() === "Take back QA'd and packed");
  await M.doMove("club", "MADE3", "made", { how: "drag" });
  ok("…dragged back, it's taken back with undoFulfillmentStage", sentOf("undoFulfillmentStage", "MADE3").map(b => b.stage).join() === "qaPacked" && B.columnOf(B.order("club", "MADE3")) === "made" &&
    toastLog.includes("Took back QA'd and packed on order MADE3."));

  p = M.doMove("club", "MADE5", "packed", { how: "drag" });
  await answer(true); await p;
  await call({ action: "setFulfillmentStage", org: "club", orderId: "MADE5", stage: "delivered", at: new Date().toISOString() }).catch(() => null);
  undoBox().querySelector("[data-bd-undo]").click();
  await waitFor(() => sentOf("undoFulfillmentStage", "MADE5").length);
  await pause(100);
  ok("Undo the server refuses (delivered since): its message shown", lastToast() === "Couldn't take it back: Delivered is done too: take that back first.");
  p = M.doMove("club", "MADE6", "packed", { how: "drag" });
  await answer(true); await p;
  later(16);
  row = B.order("club", "MADE6"); fo = await full("MADE6");
  items = M.menuItems("club", "MADE6", row, fo);
  ok("16 minutes on: no Undo on the menu", !items.some(it => /^Undo/.test(it.label)));
  t = M.targets(row, fo);
  ok("…Made is dimmed: only your own step, within 15 minutes", !t.made.ok && t.made.why === "Only your own step can be taken back, within 15 minutes. Ask a manager to change it with Dates….");
  await M.runUndo("club", "MADE6");
  ok("…the toast's Undo pressed late says so, and nothing is sent", lastToast() === "It's been more than 15 minutes. Ask a manager to change it with Dates…." && sentOf("undoFulfillmentStage", "MADE6").length === 0);

  if (undoBox()) undoBox().querySelector(".bd-undo-x").click();
  p = M.doMove("club", "RUN3", "made", { how: "drag" });
  q = await confirmText();
  ok("Production marks an order made: asked first, the danger kind — it can't be taken back", q.includes("Move order RUN3 to Made?") && q.includes("Marking it made uses up the blanks and transfers. It can't be taken back.") &&
    d.getElementById("cmOk").classList.contains("admin-btn-danger"));
  await answer(true); await answer(true); await p;
  row = B.order("club", "RUN3"); fo = await full("RUN3");
  ok("…made, and never an Undo for it: no toast, none on the menu", B.columnOf(row) === "made" && !undoBox() && !M.menuItems("club", "RUN3", row, fo).some(it => /^Undo/.test(it.label)));
  ok("…and Ready to run says why", M.targets(row, fo).ready.why === "Manufactured can't be taken back — the blanks were used.");

  p = M.doMove("club", "PICK1", null, { hopId: "readyForPickup", menu: true });
  q = await answer(true);
  ok("Ready for pickup asks first: the customer is emailed", q.includes("Move order PICK1 to QA'd and packed?") && q.includes("The customer is emailed that it's ready."));
  await answer(true); await p;
  ok("…marked, and no Undo for Ready for pickup", sentOf("setFulfillmentStage", "PICK1").map(b => b.stage).join() === "readyForPickup" && !undoBox());
  await M.doMove("club", "NEW2", null, { hopId: "markPaid", menu: true });
  ok("a menu step the role can't do: why, nothing sent", lastToast() === "Your role can't record payments" && sentOf("markPaidManual", "NEW2").length === 0);
  c = card("PICK2"); c.focus();
  key(c, " ");
  await waitFor(() => !busy());
  ok("nowhere to go: the live region says what holds it and it's put down", await live() === "Order PICK2 can't be moved from here. It hasn't been picked up yet. Dropped." && !d.querySelector(".bd-grabbed"));

  console.log("\n=== 5. Dragging with the pointer, a held touch, a long press ===");
  let pointAt = null;
  d.elementFromPoint = () => pointAt;
  const ptr = (type, el, x, y, o = {}) => {
    const ev = new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: o.button || 0 });
    Object.defineProperty(ev, "pointerId", { value: o.id || 1 }); Object.defineProperty(ev, "pointerType", { value: o.type || "mouse" });
    el.dispatchEvent(ev); return ev;
  };
  const ghost = () => d.querySelector(".bd-ghost");
  ptr("pointerdown", card("MADE1"), 100, 100, { button: 2 });
  ptr("pointermove", d, 160, 100, { button: 2 });
  ok("a right-button press doesn't drag", !ghost() && !busy());
  ptr("pointerdown", card("MADE1"), 100, 100);
  ptr("pointermove", d, 103, 102);
  ok("a mouse press that moves less than 6 pixels isn't a drag", !ghost());
  pointAt = cell("in-production");
  ptr("pointermove", d, 160, 100);
  ok("…further: a ghost of the card follows the pointer, and the board stays put", !!ghost() && d.body.classList.contains("bd-drag-on") && busy() && ghost().getAttribute("aria-hidden") === "true" && !ghost().hasAttribute("data-board-card"));
  await waitFor(() => d.querySelector(".bd-drop-ok"));
  ptr("pointermove", d, 170, 100);
  ok("over a column it can't go to: dimmed, and the ghost says why", cell("in-production").classList.contains("bd-drop-over") && cell("in-production").classList.contains("bd-drop-no") &&
    text(ghost().querySelector(".bd-ghost-why")) === "Start it on the Run order" && ghost().querySelector(".bd-ghost-why").classList.contains("bd-why-no"));
  pointAt = cell("packed");
  ptr("pointermove", d, 260, 100);
  ok("over one it can: → its name", cell("packed").classList.contains("bd-drop-ok") && text(ghost().querySelector(".bd-ghost-why")) === "→ QA'd and packed" &&
    !ghost().querySelector(".bd-ghost-why").classList.contains("bd-why-no"));
  pointAt = cell("made");
  ptr("pointermove", d, 120, 100);
  ok("over its own column: nothing said", text(ghost().querySelector(".bd-ghost-why")) === "");
  pointAt = cell("ready");
  ptr("pointermove", d, 40, 100);
  const reads = sent.filter(b => b.action === "getBoardOrders" && JSON.stringify(b).includes("MADE1")).length;
  ptr("pointerup", d, 40, 100);
  await pause(60);
  ok("dropped where it can't go: why at once (not even read again), nothing sent", sent.filter(b => b.action === "getBoardOrders" && JSON.stringify(b).includes("MADE1")).length === reads && lastToast() === "Manufactured can't be taken back — the blanks were used." && await live() === "Manufactured can't be taken back — the blanks were used." &&
    !ghost() && !busy() && sentOf("setFulfillmentStage", "MADE1").length === 3);
  const click = new w.MouseEvent("click", { bubbles: true, cancelable: true });
  card("MADE1").dispatchEvent(click);
  ok("the click that ends a drag doesn't open the card", click.defaultPrevented);
  ptr("pointerdown", card("MADE1"), 100, 100); pointAt = cell("packed"); ptr("pointermove", d, 200, 100);
  key(d.body, "Escape");
  ok("Escape while dragging: Move cancelled", !ghost() && !busy() && await live() === "Move cancelled.");
  ptr("pointerdown", card("MADE1"), 100, 100); ptr("pointermove", d, 200, 100);
  ptr("pointercancel", d, 200, 100);
  ok("a cancelled pointer ends the drag", !ghost() && !busy() && !d.querySelector(".bd-drop-ok, .bd-drop-wait"));
  ptr("pointerdown", card("MADE1"), 100, 100); pointAt = cell("made"); ptr("pointermove", d, 130, 100); ptr("pointerup", d, 130, 100);
  await pause(50);
  ok("dropped on its own column: nothing", sentOf("setFulfillmentStage", "MADE1").length === 3 && !d.getElementById("cmOk"));
  ptr("pointerdown", card("MADE1"), 100, 100); pointAt = cell("packed"); ptr("pointermove", d, 260, 100);
  await waitFor(() => d.querySelector(".bd-drop-ok"));
  ptr("pointerup", d, 260, 100);
  q = await answer(true);
  await waitFor(() => B.columnOf(B.order("club", "MADE1")) === "packed");
  ok("dropped on QA'd and packed: its window, then it's there", /Mark order MADE1 as QA and packed\?/.test(q) && B.columnOf(B.order("club", "MADE1")) === "packed" &&
    sentOf("setFulfillmentStage", "MADE1").map(b => b.stage).join() === "qaPacked,qaPacked,qaPacked,qaPacked");
  await pause(50);
  ok("…the live region says where it went", await live() === "Order MADE1: QA'd and packed. Undo is on the order's menu for 15 minutes.");
  if (undoBox()) undoBox().querySelector(".bd-undo-x").click();
  const sel = w.getSelection(), rg = d.createRange();
  rg.selectNodeContents(card("MADE2")); sel.removeAllRanges(); sel.addRange(rg);
  ptr("pointerdown", card("MADE2"), 100, 100);
  ok("a press on a card lets go of text selected in it (else the browser drags the text, not the card)", sel.rangeCount === 0 || sel.isCollapsed);
  ptr("pointerup", d, 100, 100);

  ptr("pointerdown", card("MADE2"), 100, 100, { type: "touch", id: 7 });
  ptr("pointermove", d, 100, 140, { type: "touch", id: 7 });
  await pause(600);
  ok("a touch that moves at once is a scroll: no drag, no menu", !ghost() && !d.querySelector(".bd-menu") && !busy());
  ptr("pointerdown", card("MADE2"), 100, 100, { type: "touch", id: 8 });
  await pause(200);
  let tm = new w.Event("touchmove", { bubbles: true, cancelable: true }); d.dispatchEvent(tm);
  ok("a held touch keeps the page from scrolling", tm.defaultPrevented);
  pointAt = cell("packed");
  ptr("pointermove", d, 200, 100, { type: "touch", id: 8 });
  ptr("pointermove", d, 200, 100, { type: "touch", id: 9 });
  ok("…and moving it drags the card (another finger's moves are ignored)", !!ghost());
  pointAt = null;
  ptr("pointerup", d, 200, 400, { type: "touch", id: 8 });
  await pause(50);
  ok("…let go off the columns: nothing", !ghost() && !busy() && sentOf("setFulfillmentStage", "MADE2").length === 1);
  ptr("pointerdown", card("MADE2"), 100, 100, { type: "touch", id: 10 });
  await waitFor(() => d.querySelector(".bd-menu"), 1500);
  await waitFor(() => d.querySelector(".bd-menu [data-bd-fn], .bd-menu [data-admin-action]"), 2000);
  ok("a long press opens the card's menu", d.querySelector(".bd-menu") && d.querySelector(".bd-menu").getAttribute("aria-label") === "Order MADE2" && !ghost());
  ptr("pointerup", d, 100, 100, { type: "touch", id: 10 });
  key(d.querySelector(".bd-menu"), "Escape");
  await pause(20);
  const mm = w.matchMedia;
  w.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  ptr("pointerdown", card("MADE2"), 100, 100, { type: "touch", id: 11 });
  await pause(200);
  tm = new w.Event("touchmove", { bubbles: true, cancelable: true }); d.dispatchEvent(tm);
  ptr("pointermove", d, 200, 100, { type: "touch", id: 11 });
  w.matchMedia = mm;
  ok("on a phone a held touch never drags (the page scrolls)", !ghost() && !tm.defaultPrevented && !busy());
  d.querySelectorAll(".bd-menu").forEach(m => m.remove());

  console.log("\n=== 6. Leaving the board ===");
  p = M.doMove("club", "MADE2", "packed", { how: "drag" });
  await answer(true); await p;
  ok("an Undo toast is up", !!undoBox());
  ptr("pointerdown", card("RUN2"), 100, 100); ptr("pointermove", d, 200, 100);
  await go("#home");
  ok("leaving the board takes the toast and any held card away", !undoBox() && !ghost() && !busy());
  finished = true;
  w.close();
  process.exit();
})().catch(e => { console.error(e); ok("the test ran without crashing", false); finished = true; process.exit(); });
