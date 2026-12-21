process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// The Orders board's moves (public/admin-board-moves.js, phase 12), the parts test469 and test470 leave out: the
// order's step worked out in the browser for the rarer steps (voided, digitizing, proof changes, garments waiting),
// the hops for a PO, Net 30, a design proof, checking in the customer's garments and a balance still due, the
// columns' reasons when nothing better is known, a hop that fails or lands somewhere else, the board gone mid-move,
// the keyboard and pointer edges (a column head, scrolling while dragging, a held card on a redraw), the Undo toast's
// focus, and the card's menu (a submenu over another, one that would run off the screen, an order that can't be read,
// a menu closed before its order arrives, its own steps and Move to items, Copy without a clipboard).
// The real orders.js / db.js / board.js on sql.js, the real admin.js and board scripts in jsdom with fetch routed to
// that orders.js. A fixed clock (both sides) and the business time zone America/Chicago. Invented shops and people only.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
// A move left waiting on a window no check answers would hang the run: it fails instead.
setTimeout(() => { console.log("the test finished within two minutes: false"); process.exit(1); }, 120000).unref();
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

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\nreturn { insertOrder, createProduct, setLocaleSettings };")();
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
  const RAN = ["digitizingCompleteAt", "blankOrderedAt", "blankReceivedAt"];
  for (const id of ["NEW1", "NEW2", "NEW3", "NEW4", "NEW5"]) await add(id, 30);
  await add("BORD1", 25); set("BORD1", ["digitizingCompleteAt", "blankOrderedAt"]); d1._raw.run("UPDATE order_items SET blankOrderedAt = ? WHERE orderId = 'BORD1'", [daysAgo(1)]);
  for (const id of ["RUN1", "RUN2", "RUN3", "RUN4", "RUN5"]) { await add(id, 20); set(id, RAN); blanksIn(id); }
  for (const id of ["MADE1", "MADE2", "MADE3"]) { await add(id, 15); set(id, [...RAN, "manufacturedAt"]); blanksIn(id); }
  await add("DEL1", 9); set("DEL1", [...RAN, "manufacturedAt", "qaPackedAt", "shippedAt", "deliveredAt"]); blanksIn("DEL1");
  await add("DONE1", 8); set("DONE1", [...RAN, "manufacturedAt", "qaPackedAt", "shippedAt", "deliveredAt", "completedAt"]); blanksIn("DONE1");
  await add("POD1", 7); d1._raw.run("UPDATE orders SET payOnDelivery = 1 WHERE orderId = 'POD1'");
  await add("POD2", 7); d1._raw.run("UPDATE orders SET payOnDelivery = 1 WHERE orderId = 'POD2'");
  await add("NET1", 6); d1._raw.run("UPDATE orders SET net30 = 1, poNumber = 'PO 1001' WHERE orderId = 'NET1'");
  await add("NET0", 6); d1._raw.run("UPDATE orders SET net30 = 1, poNumber = '' WHERE orderId = 'NET0'");
  await add("PICK1", 11, { shippingAddress: null }); set("PICK1", [...RAN, "manufacturedAt", "qaPackedAt", "readyForPickupAt"]); blanksIn("PICK1");
  for (const id of ["MENU1", "MENU2", "MENU3"]) await add(id, 5);

  const call = async (body) => {
    const x = await api({ env: { DB: d1 }, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    return { status: x.status, text, body: JSON.parse(text) };
  };

  // hooks.before: runs before the server answers (a gate can hold it); hooks.fail: an answer instead of the server's;
  // hooks.edit: changes the server's answer (fields the board's row or the full order would have in another shop).
  const sent = [], hooks = { before: null, fail: null, edit: null };
  class Loader extends ResourceLoader {
    fetch(url) { const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const scrolled = [];
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = (x, y) => { scrolled.push(y); };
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
        if (hooks.edit) hooks.edit(b, x.body);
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
  // A gate: hold the server's answer to one action until let go.
  const gate = (action) => { let open; const p = new Promise(r => { open = r; }); hooks.before = async (b) => { if (b.action === action) await p; }; return () => { hooks.before = null; open(); }; };
  // console.error caught for a stretch (the moves log a failed reckoning there): what was said.
  const quietErrors = () => { const orig = w.console.error, got = []; w.console.error = (...a) => { got.push(a.map(String).join(" ")); }; return () => { w.console.error = orig; return got; }; };
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  const B = w.__board, M = w.__boardMoves, H = w.__boardHooks;
  const full = async (id) => M.ensureFull("club", id, B.order("club", id).fingerprint, true);
  const T = async (id, rowExtra, foExtra) => M.targets(Object.assign({}, B.order("club", id), rowExtra || {}), Object.assign({}, await full(id), foExtra || {}));
  const firsts = (t) => t && t.ok ? t.chains.map(ch => ch.map(n => n.hop.id).join(" then ")).join(" | ") : "";
  const busy = () => H.busy();
  const head = (k) => [...d.querySelectorAll("[data-board-col-head]")].find(el => el.dataset.boardColHead === k);
  const cell = (k) => B.columnEls(k)[0];

  console.log("=== 1. The step worked out in the browser, the rarer hops, and each column's reason ===");
  const base = { paid: true, items: [{ id: 1, name: "Cap" }] };
  const stepOf = (x) => M.stepOf(Object.assign({}, base, x));
  ok("a voided order is voided, before completed or anything else", stepOf({ voidedAt: daysAgo(0), completedAt: daysAgo(0) }) === "voided");
  ok("a design to approve that isn't digitized yet waits on digitizing", stepOf({ needsDesignApproval: true, needsDigitizing: true }) === "digitizing");
  ok("…digitized, it waits on the proof", stepOf({ needsDesignApproval: true, needsDigitizing: true, digitizingCompleteAt: daysAgo(1) }) === "proofToSend");
  ok("a proof the customer asked changes to: proof changes", stepOf({ needsDesignApproval: true, needsDigitizing: false, proofStatus: "revision" }) === "proofChanges");
  ok("blanks ordered and only the customer's garments still to come: garments waiting", stepOf({ blankOrderedAt: daysAgo(1), ownWaiting: 1, blankWaiting: 0 }) === "garmentsWaiting");
  ok("…with a blank still to come as well: blanks ordered", stepOf({ blankOrderedAt: daysAgo(1), ownWaiting: 1, blankWaiting: 1 }) === "blanksOrdered");
  let t;
  {
    // A view with garments waiting in a column of its own: a card there whose blank isn't received yet.
    const cols = B.columns, cof = B.columnOf;
    B.columns = () => cols().map(c => c.key === "blanks-ordered" ? Object.assign({}, c, { steps: ["blanksOrdered"] }) : c).concat([{ key: "garments", label: "Garments", steps: ["garmentsWaiting"] }]);
    B.columnOf = (o) => o && o.step === "garmentsWaiting" ? "garments" : cof(o);
    t = await T("BORD1", { step: "garmentsWaiting", ownWaiting: 1 });
    B.columns = cols; B.columnOf = cof;
  }
  ok("a card in garments waiting with its blank not received counts no blank waiting: held by the garments, not 'already' in Blanks ordered",
    !t.ready.ok && t.ready.why === "The customer's garments haven't been checked in yet" && t.garments.here === true && t["blanks-ordered"].why === "It can't go back there from Waiting on garments");
  t = await T("NEW1", { facts: undefined });
  ok("a row without its facts still says where it may go", firsts(t.design) === "markPaid | podOn | terms");
  t = await T("RUN1", {}, { allFromStock: true });
  ok("an order made all from stock: Mark pulled from stock", t.made.ok && t.made.chains[0][0].hop.label(t.made.chains[0][0].before) === "Mark pulled from stock");
  t = await T("PICK1");
  ok("a pickup order is marked picked up, not delivered", t.delivered.ok && t.delivered.chains[0][0].hop.label(t.delivered.chains[0][0].before) === "Mark picked up");
  t = await T("DEL1", {}, { paid: false, payOnDelivery: true });
  ok("a pay on delivery order delivered with nothing paid can't be completed: a balance is still due", !t.completed.ok && t.completed.why === "A balance is still due");
  t = await T("DEL1");
  ok("taking delivered back with Dates… warns of nothing (only Shipped warns: the customer was emailed)", firsts(t.shipped) === "dates:delivered" && t.shipped.chains[0][0].hop.warn() === "");

  // The order in full: an answer without the order, the shop's rules arriving, and a shop the page doesn't list.
  hooks.fail = (b) => b.action === "getOrdersByIds" && b.orderIds[0] === "NEW4" ? { status: 200, body: { status: "ok" } } : null;
  let err = await M.ensureFull("club", "NEW4", "fp", true).then(() => "", (e) => e.message);
  hooks.fail = null;
  ok("an answer without the order: it couldn't be read, refresh the board", err === "Order NEW4 couldn't be read. Refresh the board.");
  w._ordersPod = undefined; w._ordersNet30 = undefined;
  let fo = await full("NEW1");
  t = M.targets(B.order("club", "NEW1"), fo);
  ok("the shop's pay on delivery and Net 30 rules come with the order when none were known", !!w._ordersPod && w._ordersPod.club.allowed === true && !!w._ordersNet30 && w._ordersNet30.club.allowed === true &&
    firsts(t.design) === "markPaid | podOn | terms");
  w._ordersNet30 = undefined;
  t = M.targets(B.order("club", "NEW1"), fo);
  ok("…with no Net 30 rule known, Put it on Net 30 isn't offered", firsts(t.design) === "markPaid | podOn");
  await full("NEW1");
  w.eval("adminOrgs = null;");
  fo = await full("NEW5");
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }]) + ";");
  ok("a shop the page doesn't list: the order is still read, its shop named by its id", fo.orderId === "NEW5" && fo._org.orgId === "club" && fo._org.name === "club");

  // Net 30: a PO to accept, a PO to type.
  t = await T("NET1");
  let ch = t.design.ok ? t.design.chains.find(c => c[0].hop.id === "acceptPo") : null;
  ok("a PO to check goes to Design by accepting it", !!ch && ch[0].hop.label(ch[0].before) === "Accept the PO");
  t = await T("NET0");
  ch = t.design.ok ? t.design.chains.find(c => c[0].hop.id === "terms") : null;
  ok("a Net 30 order with no PO yet: Type the PO (Net 30…)", !!ch && ch[0].hop.label(ch[0].before) === "Type the PO (Net 30…)");

  // A design proof (on by default), and the customer's own garments (on here).
  const proofFo = { needsDesignApproval: true, needsDigitizing: false, designApprovedAt: null };
  t = await T("BORD1", { step: "proofToSend", verification: "" }, proofFo);
  ch = t["blanks-ordered"].ok ? t["blanks-ordered"].chains.find(c => c[0].hop.id === "sendProof") : null;
  ok("a proof to send: Blanks ordered by sending the design proof, then marking it approved", !!ch && ch.map(n => n.hop.id).join() === "sendProof,designApproved" &&
    ch[0].hop.label(ch[0].before) === "Send the design proof");
  t = await T("BORD1", { step: "proofChanges", verification: "revision" }, proofFo);
  ch = t["blanks-ordered"].ok ? t["blanks-ordered"].chains.find(c => c[0].hop.id === "sendProof") : null;
  ok("…changes asked for: Send a new design proof", !!ch && ch[0].hop.label(ch[0].before) === "Send a new design proof");
  w.eval("siteFeatures.ownGarments = true;");
  const ownItems = [{ id: 1, name: "Cap" }, { id: "own7", name: "Jacket", customerOwned: true }];
  t = await T("BORD1", { step: "garmentsWaiting", ownWaiting: 1 }, { blankReceivedAt: daysAgo(1), items: ownItems });
  ok("garments to check in: Ready to run by checking them in", firsts(t.ready) === "checkIn" && t.ready.chains[0][0].hop.label() === "Check in the customer's garments");
  t = await T("BORD1", { step: "garmentsWaiting", ownWaiting: 1 }, { blankReceivedAt: daysAgo(1), items: [{ id: 1, name: "Cap" }, { id: 2, name: "Hat", customerOwned: true, ownReceivedAt: daysAgo(1) }] });
  ok("…when no line is still waiting on the order as read: open the order to check them in", !t.ready.ok && t.ready.why === "Open the order to check in its garments");
  t = await T("BORD1", { step: "garmentsWaiting", ownWaiting: 0 }, { blankReceivedAt: daysAgo(1), items: ownItems });
  ok("…none waiting by the card: no check-in hop (Ready to run isn't open from there)", !firsts(t.ready).includes("checkIn"));

  // Columns with no better reason.
  {
    const cols = B.columns;
    B.columns = () => cols().concat([{ key: "loose", label: "Loose" }, { key: "run-made", label: "Run or made", steps: ["inProduction", "made"] }]);
    t = await T("NEW1");
    ok("a column with no steps: it can't go back there from Unpaid", !t.loose.ok && t.loose.why === "It can't go back there from Unpaid");
    ok("a column of In production and Made, out of reach: more than 3 steps away (not 'Start it on the Run order')", !t["run-made"].ok && t["run-made"].why === "That's more than 3 steps away: move it a column or two at a time");
    B.columns = cols;
  }
  t = await T("NEW1", { step: "digitalOpen" }, { digitalOnly: true, payOnDelivery: true });
  ok("a digital order open with a balance due, nothing ahead open: it can't go there yet", !t.design.ok && t.design.why === "It can't go there yet");

  console.log("\n=== 2. Running the hops, and a move that fails, lands elsewhere, or loses the board ===");
  // The board's row and the full order as another shop would have them (a proof, the customer's garments).
  const editFor = (id, rowPatch, orderPatch) => {
    hooks.edit = (b, body) => {
      if (b.action === "getBoardOrders" && body && Array.isArray(body.orders)) body.orders.forEach(r => { if (r.orderId === id) Object.assign(r, rowPatch); });
      if (b.action === "getOrdersByIds" && body && Array.isArray(body.orders)) body.orders.forEach(o => { if (o.orderId === id) Object.assign(o, orderPatch); });
    };
  };
  const stubbed = {};
  const stub = (name, fn) => { if (!(name in stubbed)) stubbed[name] = w[name]; w[name] = fn; };
  const unstub = () => { for (const n of Object.keys(stubbed)) { w[n] = stubbed[n]; delete stubbed[n]; } };
  const calls = [];
  let p = M.doMove("club", "NET1", null, { hopId: "acceptPo", menu: true });
  let q = await answer(true);
  await p;
  ok("Accept the PO from the menu: its own question, then accepted on the server and drawn in Design", /^Accept PO 1001 for order NET1\?/.test(q) &&
    sentOf("acceptOrderPo", "NET1").length === 1 && B.columnOf(B.order("club", "NET1")) === "design");
  stub("showOrderTerms_", async (g, i) => { calls.push(["terms", g, i]); });
  await M.doMove("club", "NET0", null, { hopId: "terms", menu: true });
  ok("Type the PO: the order's Net 30 window opens (nothing asked first)", JSON.stringify(calls.pop()) === JSON.stringify(["terms", "club", "NET0"]) && !d.getElementById("cmOk"));
  stub("sendDesignVerificationFor_", async (g, i) => { calls.push(["proof", g, i]); });
  editFor("BORD1", { verification: "" }, proofFo);
  p = M.doMove("club", "BORD1", null, { hopId: "sendProof", menu: true });
  q = await answer(true);
  await p;
  ok("Send the design proof: asked first, the customer is emailed the proof, then the proof window", q.includes("Move order BORD1 to Design?") && q.includes("Send the design proof.") &&
    q.includes("The customer is emailed the proof.") && JSON.stringify(calls.pop()) === JSON.stringify(["proof", "club", "BORD1"]));
  stub("showGarmentCheckinFor_", async (g, i, line) => { calls.push(["checkin", g, i, line]); });
  editFor("BORD1", { ownWaiting: 1, step: "garmentsWaiting" }, { blankReceivedAt: daysAgo(1), items: ownItems });
  await M.doMove("club", "BORD1", null, { hopId: "checkIn", menu: true });
  ok("Check in the customer's garments: the check-in window for the line still waiting", JSON.stringify(calls.pop()) === JSON.stringify(["checkin", "club", "BORD1", "own7"]));
  editFor("BORD1", { ownWaiting: 1, step: "garmentsWaiting" }, { blankReceivedAt: daysAgo(1),
    items: [{ id: 1, sheetRow: 4, name: "Cap" }, { id: 8, sheetRow: 5, name: "Jacket", customerOwned: true, ownReceivedAt: daysAgo(1) }, { id: 9, sheetRow: 6, name: "Hat", customerOwned: true }] });
  await M.doMove("club", "BORD1", null, { hopId: "checkIn", menu: true });
  ok("…the line by its sheet row when it has one, past a line already checked in", JSON.stringify(calls.pop()) === JSON.stringify(["checkin", "club", "BORD1", "6"]));
  hooks.edit = null;
  w.eval("siteFeatures.ownGarments = false;");

  p = M.doMove("club", "POD1", "not-paid", { how: "drag" });
  q = await answer(true);
  await p;
  ok("a pay on delivery order dragged back to Unpaid: Take pay on delivery off (its own question), and it's there",
    /^Take pay on delivery off order POD1\?/.test(q) && sentOf("setPayOnDelivery", "POD1").map(b => b.on).join() === "false" && B.columnOf(B.order("club", "POD1")) === "not-paid");

  await M.doMove("club", "NEW1", "nowhere");
  ok("a move to a column the view doesn't have: it can't go there", lastToast() === "It can't go there." && sentOf("markPaidManual", "NEW1").length === 0);
  w.__board = {};
  let n0 = sent.length;
  await M.doMove("club", "NEW1", "design", { how: "drag" });
  w.__board = B;
  ok("with no board on the page a move does nothing", sent.length === n0);

  stub("markOrderPaid", async () => { throw {}; });
  await M.doMove("club", "NEW2", null, { hopId: "markPaid", menu: true });
  ok("a step whose window fails without words: Couldn't do that, and it stays", lastToast() === "Couldn't do that: unknown error" && B.columnOf(B.order("club", "NEW2")) === "not-paid" && !card("NEW2").classList.contains("bd-pending"));
  stub("markOrderPaid", async () => { throw new Error("Example failure."); });
  await M.doMove("club", "NEW2", null, { hopId: "markPaid", menu: true });
  ok("…with words: its words", lastToast() === "Couldn't do that: Example failure.");

  // Marking it paid lands it further on than planned (someone else did the rest meanwhile): the move stops there.
  stub("markOrderPaid", async () => {
    d1._raw.run("UPDATE orders SET paid = 1, digitizingCompleteAt = ?, blankOrderedAt = ? WHERE orderId = 'NEW3'", [daysAgo(0), daysAgo(0)]);
    d1._raw.run("UPDATE order_items SET blankOrderedAt = ? WHERE orderId = 'NEW3'", [daysAgo(0)]);
  });
  p = M.doMove("club", "NEW3", "blanks-to-order", { how: "drag" });
  await waitFor(() => d.querySelector("[data-bd-pick]"));
  d.querySelector(".admin-modal .cust-note").click();
  ok("a click in the How? window off its buttons does nothing", !!d.querySelector("[data-bd-pick]"));
  d.querySelector('[data-bd-pick="0"]').click();
  q = await answer(true);
  await Promise.race([p, pause(3000)]);
  const secondWindow = !!d.getElementById("cmCancel");
  if (secondWindow) { await answer(false); await p; }   // the second step's window (it shouldn't come)
  ok("two steps with nothing to warn of: named in turn, with no warning after", q.includes("Move order NEW3 to Blanks to order?") && q.endsWith("Mark as paid, then mark digitizing complete. Each step asks for its details in turn. Cancel Move"));
  ok("…the first lands it in Blanks ordered: the second isn't run, and the toast says where it is", !secondWindow && sentOf("setFulfillmentStage", "NEW3").length === 0 &&
    B.columnOf(B.order("club", "NEW3")) === "blanks-ordered" && lastToast() === "Order NEW3 is now in Blanks ordered.");

  // The board goes away while a step's window is open.
  stub("markOrderPaid", async () => { w.__board = {}; });
  n0 = sentOf("getBoardOrders").length;
  await M.doMove("club", "NEW4", null, { hopId: "markPaid", menu: true });
  w.__board = B; B.setPending("club", "NEW4", null);
  ok("the board gone after a step: nothing read again, nothing more done", sentOf("getBoardOrders").length === n0 + 1);
  unstub();

  {
    const f = B.fetch, r = B.refresh;
    B.fetch = () => Promise.reject({}); B.refresh = () => Promise.reject(new Error("The server is resting."));
    await M.doMove("club", "NEW2", "design", { how: "drag" });
    B.fetch = f; B.refresh = r;
    ok("the read before acting fails without words: Couldn't move it, and the card isn't left pending (a failed redraw is left for the next)",
      lastToast() === "Couldn't move it: unknown error" && !card("NEW2").classList.contains("bd-pending") && !busy());
  }

  console.log("\n=== 3. Undo: from the menu, twice at once, failing; and a step back the role can't take ===");
  const undoBox = () => d.querySelector(".bd-undo");
  n0 = sent.length;
  await M.runUndo(undefined, undefined);
  ok("Undo with no order named: nothing of yours to take back, nothing sent", lastToast() === "It's been more than 15 minutes. Ask a manager to change it with Dates…." && sent.length === n0);
  p = M.doMove("club", "NEW5", null, { hopId: "podOn", menu: true });
  await answer(true); await p;
  ok("pay on delivery set from the menu: an Undo toast", text(undoBox() && undoBox().querySelector("span")) === "Order NEW5: pay on delivery.");
  {
    const ct = w.clearTimeout; let n = 0;
    w.clearTimeout = (id) => { n++; return ct(id); };
    undoBox().dispatchEvent(new w.Event("focusin"));
    w.clearTimeout = ct;
    ok("…the keyboard on the toast stops it going by itself", n === 1);
  }
  let items = M.menuItems("club", "NEW5", B.order("club", "NEW5"), await full("NEW5"));
  const undoItem = items.find(it => /^Undo/.test(it.label));
  ok("…and the card's menu has Undo: pay on delivery", !!undoItem && undoItem.label === "Undo: pay on delivery" && typeof undoItem.fn === "function");
  undoItem.fn();
  await waitFor(() => d.getElementById("cmOk"));
  await M.runUndo("club", "NEW5");
  ok("Undo pressed again while the first asks: nothing more (one question)", d.querySelectorAll(".admin-modal").length === 1);
  q = await answer(true);
  await waitFor(() => B.columnOf(B.order("club", "NEW5")) === "not-paid");
  ok("…the first takes pay on delivery off", /^Take pay on delivery off order NEW5\?/.test(q) && sentOf("setPayOnDelivery", "NEW5").map(b => b.on).join() === "true,false");
  if (undoBox()) undoBox().querySelector(".bd-undo-x").click();
  p = M.doMove("club", "NEW5", null, { hopId: "podOn", menu: true });
  await answer(true); await p;
  if (undoBox()) undoBox().querySelector(".bd-undo-x").click();
  stub("setPayOnDelivery_", async () => { throw {}; });
  { const r = B.refresh; B.refresh = () => Promise.reject(new Error("The server is resting."));
    await M.runUndo("club", "NEW5");
    B.refresh = r; }
  unstub();
  ok("an Undo that fails without words: Couldn't take it back (and a failed redraw is left for the next)", lastToast() === "Couldn't take it back: unknown error" && !card("NEW5").classList.contains("bd-pending"));

  p = M.doMove("club", "MADE2", "packed", { how: "drag" });
  await answer(true); await p;
  if (undoBox()) undoBox().querySelector(".bd-undo-x").click();
  w.eval("adminPerms['orders.stepsLate'] = 'read';");
  t = await T("MADE2");
  ok("your own QA'd and packed, with a role that no longer marks late steps: it can't take it back", B.columnOf(B.order("club", "MADE2")) === "packed" && !t.made.ok && t.made.why === "Your role can't do that");
  {
    // A completed order picked up with nothing it can do: the live region says so, without an empty reason.
    const row = (await B.fetch([["club", "DONE1"]]))[0], ord = B.order;
    B.order = (g, i) => i === "DONE1" ? row : ord(g, i);
    const fake = d.createElement("div"); fake.dataset.org = "club"; fake.dataset.order = "DONE1";
    H.keydown({ key: " " }, fake);
    await waitFor(() => !busy());
    B.order = ord;
    ok("a completed order with Reopen out of reach: it can't be moved from here, dropped (no empty reason)", await live() === "Order DONE1 can't be moved from here. Dropped.");
    const m = M.menuItems("club", "DONE1", row, await M.ensureFull("club", "DONE1", row.fingerprint)).find(it => it.label === "Move to");
    ok("…and its menu's Move to: Delivered, which its role can't reopen", !!m && m.sub.some(x => x.label === "Delivered · to close" && x.why === "Your role can't reopen orders"));
  }
  as("admin");

  console.log("\n=== 4. The keyboard and the pointer at their edges ===");
  {
    const fake = d.createElement("div"); fake.dataset.org = "club"; fake.dataset.order = "NOPE1";
    ok("Space on a card the board has no order for: nothing is picked up", H.keydown({ key: " " }, fake) === true && !busy() && !d.querySelector(".bd-grabbed"));
  }
  const into = [];
  w.Element.prototype.scrollIntoView = function () { into.push(this); };
  key(card("NEW2"), " ");
  await waitFor(() => d.querySelector(".bd-drop-ok"));
  B.redraw();
  ok("a card held while the board redraws: the new columns are lit up again", cell("design").classList.contains("bd-drop-ok") && cell("not-paid").classList.contains("bd-drop-from"));
  key(card("NEW2"), "ArrowRight");
  ok("Right: the chosen column is scrolled into view", into.length === 1 && into[0] === cell("design"));
  delete w.Element.prototype.scrollIntoView;
  await H.openMenu(card("NEW2"), null, { how: "button" });
  await waitFor(() => d.querySelector(".bd-menu [data-bd-fn]"));
  ok("opening the card's menu puts a held card down", !busy() && !d.querySelector(".bd-grabbed") && !!d.querySelector(".bd-menu"));
  key(d.querySelector(".bd-menu"), "Escape");
  key(card("NEW2"), " ");
  await waitFor(() => d.querySelector(".bd-drop-ok"));
  await go("#home");
  ok("leaving the board puts a card held with the keyboard down", !busy());
  await go("#orders/board");
  await waitFor(() => card("NEW2"));

  let pointAt = null;
  d.elementFromPoint = () => pointAt;
  const ptr = (type, el, x, y, o = {}) => {
    const ev = new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: o.button || 0 });
    Object.defineProperty(ev, "pointerId", { value: o.id || 1 }); Object.defineProperty(ev, "pointerType", { value: o.type || "mouse" });
    el.dispatchEvent(ev); return ev;
  };
  const ghost = () => d.querySelector(".bd-ghost");
  const why = () => text(ghost() && ghost().querySelector(".bd-ghost-why"));
  ptr("pointerdown", card("MADE3"), 100, 100); ptr("pointerup", d, 100, 100);
  ok("a press and release without moving: no drag", !ghost() && !busy() && !d.getElementById("cmOk"));
  pointAt = cell("made");
  ptr("pointerdown", card("MADE3"), 100, 100); ptr("pointermove", d, 200, 100);
  ptr("pointerup", d, 200, 100, { id: 5 });
  ok("another pointer let go: the drag goes on", !!ghost());
  ptr("pointerdown", card("RUN1"), 100, 100, { id: 2 });
  ok("a second card pressed while one is dragged: still the first", ghost() && ghost().dataset.order === "MADE3");
  {
    const bd = d.getElementById("bdBoard"), sl = [];
    Object.defineProperty(bd, "scrollLeft", { configurable: true, get: () => 100, set: (v) => { sl.push(v); } });
    scrolled.length = 0;
    ptr("pointermove", d, 10, 10);
    ok("dragged to the left and top edges: the board scrolls left, the page up", sl.includes(84) && scrolled.includes(-14));
    ptr("pointermove", d, 300, w.innerHeight - 5);
    ok("…to the right and bottom: right, and down", sl.includes(116) && scrolled.includes(14));
    delete bd.scrollLeft;
  }
  await waitFor(() => d.querySelector(".bd-drop-ok"));
  pointAt = d.body;
  ptr("pointermove", d, 300, 300);
  ok("off every column: the ghost says nothing", why() === "");
  pointAt = head("packed");
  ptr("pointermove", d, 310, 300);
  ok("over a column's heading: that column, → its name", why() === "→ Packed" && head("packed").classList.contains("bd-drop-over"));
  w.__board = {};
  ptr("pointermove", d, 312, 300);
  w.__board = B;
  ok("…with the board gone meanwhile, no name to give", why() === "→");
  ptr("pointerup", d, 312, 300);
  q = await answer(true);
  await waitFor(() => B.columnOf(B.order("club", "MADE3")) === "packed");
  ok("dropped on the heading: moved to that column", /Mark order MADE3 as QA and packed\?/.test(q) && B.columnOf(B.order("club", "MADE3")) === "packed");
  if (undoBox()) undoBox().querySelector(".bd-undo-x").click();

  {
    const ord = B.order;
    B.order = (g, i) => i === "MADE1" ? Object.assign({}, ord(g, i), { step: "voided" }) : ord(g, i);
    ptr("pointerdown", card("MADE1"), 100, 100); ptr("pointermove", d, 200, 100);
    ok("a voided card can't be dragged", !ghost() && !busy());
    B.order = (g, i) => i === "MADE1" ? Object.assign({}, ord(g, i), { step: "completed" }) : ord(g, i);
    ptr("pointerdown", card("MADE1"), 100, 100); ptr("pointermove", d, 200, 100);
    ok("…a completed one can (to be reopened)", !!ghost());
    ptr("pointercancel", d, 200, 100);
    B.order = ord;
  }
  ptr("pointerdown", card("MADE1"), 100, 100, { type: "touch", id: 20 });
  let tm = new w.Event("touchmove", { bubbles: true, cancelable: true }); d.dispatchEvent(tm);
  ptr("pointerup", d, 100, 100, { type: "touch", id: 20 });
  ok("a touch that moves before it's held scrolls the page", !tm.defaultPrevented && !ghost());

  hooks.fail = (b) => b.action === "getOrdersByIds" && b.orderIds[0] === "RUN3" ? { status: 500, body: { status: "error", message: "The server is resting." } } : null;
  ptr("pointerdown", card("RUN3"), 100, 100);
  await pause(50);
  ptr("pointerup", d, 100, 100);
  hooks.fail = null;
  ok("a press whose order can't be read yet: nothing fails (it's asked again on the drop)", !busy() && !ghost());
  {
    const orig = w.adminApi_;
    w.adminApi_ = (b) => b.action === "getOrdersByIds" ? Promise.reject({}) : orig(b);
    key(card("RUN3"), " ");
    await waitFor(() => !busy());
    w.adminApi_ = orig;
    ok("picked up with the keyboard and unreadable without words: this order couldn't be read", await live() === "This order couldn't be read." && !d.querySelector(".bd-grabbed"));
  }

  let release = gate("getOrdersByIds");
  pointAt = cell("made");
  ptr("pointerdown", card("RUN4"), 100, 100); ptr("pointermove", d, 200, 100);
  ok("dragged before its order is read: Checking…", why() === "Checking…" && cell("made").classList.contains("bd-drop-wait"));
  ptr("pointerup", d, 200, 100);
  await pause(30);
  release();
  q = await answer(false);
  await waitFor(() => !busy());
  ok("…dropped then: the move reads it and asks as usual", q.includes("Move order RUN4 to Made · to QA?") && sentOf("setFulfillmentStage", "RUN4").length === 0);

  release = gate("getOrdersByIds");
  ptr("pointerdown", card("RUN5"), 100, 100); ptr("pointermove", d, 200, 100);
  w.__board = {};
  const said = quietErrors();
  release();
  await pause(60);
  const errs = said();
  w.__board = B;
  ok("the board gone before the order is read: where it may go isn't worked out, and the columns are left as they were",
    errs.length === 1 && /^Board moves:/.test(errs[0]) && cell("made").classList.contains("bd-drop-wait") && !cell("made").classList.contains("bd-drop-no"));
  ptr("pointercancel", d, 200, 100);
  ok("…cancelled, nothing held", !ghost() && !busy() && !d.querySelector(".bd-drop-wait"));

  {
    const ord = B.order;
    ptr("pointerdown", card("RUN5"), 100, 100, { id: 30 });
    B.order = () => null;
    ptr("pointermove", d, 200, 100, { id: 30 });
    B.order = ord;
    ok("a card gone from the board as it starts to drag: a ghost with nothing lit up", !!ghost() && why() === "" && !d.querySelector(".bd-drop-wait, .bd-drop-ok"));
    n0 = sent.length;
    ptr("pointerup", d, 200, 100, { id: 30 });
    await pause(30);
    ok("…let go: nothing done", !ghost() && !busy() && sent.length === n0 && !d.getElementById("cmOk"));
  }
  {
    const nowhere = d.createElement("div"); nowhere.setAttribute("data-board-col", "nowhere"); d.body.appendChild(nowhere);
    ptr("pointerdown", card("RUN5"), 100, 100); ptr("pointermove", d, 200, 100);
    await waitFor(() => d.querySelector(".bd-drop-ok"));
    pointAt = nowhere;
    ptr("pointermove", d, 220, 100);
    ok("over a column the view doesn't know: the ghost says nothing", why() === "" && !ghost().querySelector(".bd-ghost-why").classList.contains("bd-why-no"));
    ptr("pointerup", d, 220, 100);
    await waitFor(() => !busy());
    nowhere.remove();
    ok("…dropped there: it can't go there", lastToast() === "It can't go there." && sentOf("setFulfillmentStage", "RUN5").length === 0);
  }

  console.log("\n=== 5. The card's menu ===");
  const menus = () => [...d.querySelectorAll(".bd-menu")];
  const menuBtn = (m, label) => [...m.querySelectorAll(":scope > button")].find(b => text(b).replace("▸", "").trim() === label);
  await H.openMenu(null);
  ok("no card: no menu", menus().length === 0);
  await H.openMenu(card("MADE1"), null, { how: "button" });
  await waitFor(() => d.querySelector(".bd-menu [data-bd-fn]"));
  let main = menus()[0];
  main.querySelector(".bd-menu-sep").click();
  ok("a click on the menu off its items does nothing", menus().length === 1 && main.isConnected);
  const moveTo = menuBtn(main, "Move to");
  moveTo.getBoundingClientRect = () => ({ left: 300, right: 500, top: 100, bottom: 120, width: 200, height: 20 });
  moveTo.click();
  let sub = menus().find(m => m.getAttribute("aria-label") === "Move to");
  ok("a submenu that would run off the right of the screen opens to the left of its item", !!sub && sub.style.left === "304px");
  menuBtn(main, "💰 Payments").click();
  ok("another submenu from the same menu: the first one closes", menus().length === 2 && !sub.isConnected && menus()[1].getAttribute("aria-label") === "💰 Payments");
  const pay = menuBtn(main, "💰 Payments");
  pay.setAttribute("data-bd-sub", "99");
  pay.click();
  sub = menus()[1];
  ok("…a submenu with nothing behind it opens empty", menus().length === 2 && sub.getAttribute("aria-label") === "💰 Payments" && sub.querySelectorAll("button").length === 0);
  key(sub, "Escape");
  menuBtn(menus()[0], "Mark QA and packed").click();
  q = await answer(true);
  await waitFor(() => B.columnOf(B.order("club", "MADE1")) === "packed");
  ok("a step on the menu runs through the move: its own window, then it's there", /Mark order MADE1 as QA and packed\?/.test(q) && menus().length === 0 &&
    B.columnOf(B.order("club", "MADE1")) === "packed");
  if (undoBox()) undoBox().querySelector(".bd-undo-x").click();

  await H.openMenu(card("RUN5"), null, { how: "button" });
  await waitFor(() => d.querySelector(".bd-menu [data-bd-fn]"));
  menuBtn(menus()[0], "Move to").click();
  menuBtn(menus()[1], "Made · to QA").click();
  q = await answer(false);
  await waitFor(() => !busy());
  ok("Move to ▸ Made · to QA: the move, asked first", q.includes("Move order RUN5 to Made · to QA?") && menus().length === 0 && sentOf("setFulfillmentStage", "RUN5").length === 0);
  {
    const cols = B.columns;
    B.columns = () => cols().filter(c => c.key === "ready" || c.key === "made");
    const m = M.menuItems("club", "RUN5", B.order("club", "RUN5"), await full("RUN5")).find(it => it.label === "Move to");
    B.columns = cols;
    ok("a view whose every other column it can go to: Move to lists those alone, with no line under them", !!m && m.sub.length === 1 && m.sub[0].label === "Made · to QA" && !m.sub.some(x => x.sep));
  }
  {
    const row = (await B.fetch([["club", "DONE1"]]))[0], fo1 = await M.ensureFull("club", "DONE1", row.fingerprint);
    const cof = B.columnOf, said1 = quietErrors();
    B.columnOf = () => { throw new Error("Example failure."); };
    const m = M.menuItems("club", "DONE1", row, fo1).find(it => it.label === "Move to");
    B.columnOf = cof;
    const errs1 = said1();
    ok("where it may go can't be worked out: Move to says nowhere from here, and the failure is logged", !!m && m.sub.length === 1 && m.sub[0].label === "Nowhere from here" &&
      m.sub[0].why === " " && errs1.length === 1 && /^Board moves:/.test(errs1[0]));
  }
  items = M.menuItems("club", "RUN5", B.order("club", "RUN5"), await full("RUN5"));
  Object.defineProperty(w.navigator, "clipboard", { configurable: true, value: undefined });
  items.find(it => it.label === "Copy order #").fn();
  ok("Copy order # with no clipboard: Couldn't copy", lastToast() === "Couldn't copy.");

  stub("orderActionList_", () => [
    { act: "showGarmentCheckinFor_", label: "Check in garments…", enabled: true, group: "steps", data: { item: "12" } },
    { act: "showGarmentCheckinFor_", label: "Check in garments…", enabled: true, group: "steps", data: { item: "99" } },
    { act: "showOrderNotes_", label: "Notes…", enabled: true, group: "order" },
    { act: "showOrderLine_", label: "Line…", enabled: true, group: "order", data: { lineItem: 3 } },
  ]);
  items = M.menuItems("club", "RUN5", B.order("club", "RUN5"), { items: [{ sheetRow: 12, name: "Jacket" }, { id: 99, name: "Hat" }] });
  ok("checking in garments names each line, by its sheet row or its id", items.filter(it => /^Check in garments/.test(it.label)).map(it => it.label).join(" | ") === "Check in garments… (Jacket) | Check in garments… (Hat)");
  items = M.menuItems("club", "RUN5", B.order("club", "RUN5"), {});
  ok("…an order read without its lines still has its menu", items.some(it => it.label === "Open in Orders list") && items.filter(it => /^Check in garments/.test(it.label)).length === 2);
  await H.openMenu(card("RUN5"), null, { how: "button" });
  await waitFor(() => d.querySelector(".bd-menu [data-admin-action]"));
  main = menus()[0];
  const notes = main.querySelector('[data-admin-action="showOrderNotes_"]'), line = main.querySelector('[data-admin-action="showOrderLine_"]');
  ok("an item with no details: just its order", !!notes && [...notes.attributes].filter(a => /^data-/.test(a.name)).map(a => a.name).sort().join() === "data-admin-action,data-order,data-org");
  ok("an item's details as data attributes, in the page's own spelling", !!line && line.getAttribute("data-line-item") === "3");
  key(main, "Escape");
  unstub();

  // The order can't be read for the menu; the menu closed before the order arrives.
  {
    const orig = w.adminApi_, fb = B.fallbackMenu, got = [];
    w.adminApi_ = (b) => b.action === "getOrdersByIds" ? Promise.reject({}) : orig(b);
    B.fallbackMenu = (c, a) => { got.push([c, a]); };
    const c = card("MENU1");
    await H.openMenu(c, null, { how: "button" });
    ok("an order that can't be read: Couldn't read the order, and the small menu by the card's ⋯ instead", lastToast() === "Couldn't read the order: unknown error" &&
      got.length === 1 && got[0][0] === c && got[0][1] === c.querySelector("[data-board-more]") && !!got[0][1] && menus().length === 0);
    w.adminApi_ = orig;
    release = gate("getOrdersByIds");
    hooks.fail = (b) => b.action === "getOrdersByIds" ? { status: 500, body: { status: "error", message: "The server is resting." } } : null;
    const t0 = toastLog.length;
    p = H.openMenu(card("MENU2"), null, { how: "button" });
    await pause(20);
    ok("while the order is read: Loading…", menus().length === 1 && text(menus()[0]) === "Loading…");
    w.dispatchEvent(new w.Event("resize"));
    release(); await p;
    hooks.fail = null;
    ok("closed before its order failed to arrive: nothing said, no small menu", toastLog.length === t0 && got.length === 1 && menus().length === 0);
    B.fallbackMenu = fb;
    release = gate("getOrdersByIds");
    p = H.openMenu(card("MENU3"), null, { how: "button" });
    await pause(20);
    w.dispatchEvent(new w.Event("resize"));
    release(); await p;
    ok("closed before its order arrived: it doesn't open again", menus().length === 0);
  }

  finished = true;
  w.close();
  process.exit();
})().catch(e => { console.error(e); ok("the test ran without crashing", false); finished = true; process.exit(); });
