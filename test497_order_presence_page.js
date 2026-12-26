process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// Who has an order open (phase 13, migrations/0127) in the back office: the real orders.js / db.js / board.js on sql.js,
// the real admin.js and board scripts in jsdom with fetch routed to that orders.js. Several people (invented) share it:
// whoever globalThis.__user names is the one signed in for each request. A fixed clock, moved on only by the test.
//   1. The board's card: "Sam is editing" / "Sam is looking", the count when more than one, never your own window.
//   2. It follows the board's refresh: gone once nobody has sent it for 2 minutes, a new one shown.
//   3. A move on a card someone is editing asks first ("Sam is editing this order. Move it anyway?"); looking doesn't.
//   4. Edit items says 'editing' when it opens, again every 60 seconds, 'none' when it closes; Dates… the same as
//      'viewing' (✕ and Cancel both). Quiet: a failure shows nothing, and signed out it sends nothing.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const RealDate = Date;
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = RealDate.now(); while (RealDate.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };

const BASE = Date.parse("2026-12-01T15:00:00.000Z");
let shift = 0;
const clockNow = () => BASE + shift;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(clockNow()); }
  static now() { return clockNow(); }
}
global.Date = FixedDate;
{ const err = console.error; console.error = (...a) => { if (!/^No email provider is set up/.test(String(a[0]))) err(...a); }; }
const later = (ms) => { shift += ms; };
const SEC = 1000, MIN = 60000;

const ROLES = {}, LEVELS = {};
for (const k of Object.keys(roles.DEFAULT_ROLES)) { ROLES[k] = roles.DEFAULT_ROLES[k]; LEVELS[k] = roles.effectivePermissions(roles.DEFAULT_ROLES[k]); }
const who = `const { adminUser, adminLevel, adminCan } = (() => {
  const ROLES = ${JSON.stringify(ROLES)}, LEVELS = ${JSON.stringify(LEVELS)};
  const rank = (l) => l === "full" ? 3 : l === "edit" ? 2 : l === "read" ? 1 : 0;
  const adminUser = () => { const u = globalThis.__user; return u && ROLES[u.role] ? Object.assign({ roleInfo: ROLES[u.role], pending: null, bootstrap: false }, u) : null; };
  const adminLevel = (request, fn) => { const u = adminUser(); if (!u) return "none"; return u.roleInfo.locked && u.roleInfo.key === "admin" ? "full" : (LEVELS[u.role][fn] || "none"); };
  const adminCan = (request, fn, level) => rank(adminLevel(request, fn)) >= rank(level || "read");
  return { adminUser, adminLevel, adminCan };
})();`;
const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\nreturn { insertOrder, createProduct, setLocaleSettings };")();
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => (globalThis.__user && globalThis.__user.email) || 'unknown';\n" + who + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(ordersSource()) + "\nreturn onRequestPost;")();
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString();

const ME = { id: 5, name: "Pat", email: "pat@example.com", role: "admin" };
const SAM = { id: 2, name: "Sam", email: "sam@example.com", role: "manager" };
const LEE = { id: 3, name: "Lee", email: "lee@example.com", role: "production" };
const KIM = { id: 4, name: "Kim", email: "kim@example.com", role: "staff" };
const ODD = { id: 7, name: "Jo <b>Bold</b>", email: "jo@example.com", role: "staff" };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES ('club','club','Example Club','t','t','{"card":true}');`);
  await lib.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
  await lib.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const add = (id, days) => lib.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat " + id, contact: "pat@example.com",
    placedAt: daysAgo(days), shippingAddress: { name: "Pat", line1: "1 Main St", city: "Town", state: "IL", zip: "60000" } },
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }]);
  const set = (id, cols) => d1._raw.run(`UPDATE orders SET paid = 1${cols.map(c => ", " + c + " = ?").join("")} WHERE orderId = ?`, [...cols.map(() => daysAgo(1)), id]);
  const blanksIn = (id) => d1._raw.run("UPDATE order_items SET blankOrderedAt = ?, blankReceivedAt = ? WHERE orderId = ?", [daysAgo(1), daysAgo(1), id]);
  const RAN = ["digitizingCompleteAt", "blankOrderedAt", "blankReceivedAt"];
  await add("NEW1", 30); await add("NEW2", 29);
  await add("RUN1", 20); set("RUN1", RAN); blanksIn("RUN1");
  await add("MADE1", 15); set("MADE1", [...RAN, "manufacturedAt"]); blanksIn("MADE1");
  await add("PACK1", 12); set("PACK1", [...RAN, "manufacturedAt", "qaPackedAt"]); blanksIn("PACK1");

  const call = async (user, body) => {
    globalThis.__user = user;
    const x = await api({ env: { DB: d1 }, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: x.status, body: JSON.parse(await x.text()) };
  };
  const touch = (user, orderId, mode) => call(user, { action: "touchOrderPresence", orderId, mode });
  const presence = () => { const r = d1._raw.exec("SELECT orderId, userId, mode FROM order_presence ORDER BY orderId, userId")[0]; return r ? r.values.map(v => v.join(":")) : []; };

  const sent = [], hooks = { fail: null };
  class Loader extends ResourceLoader {
    fetch(url) { const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script|Could not load link/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.__clockNow = clockNow;
      win.eval(`(function(){ const R = Date; class D extends R { constructor(...a){ if (a.length) super(...a); else super(window.__clockNow()); } static now(){ return window.__clockNow(); } } window.Date = D; })();`);
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (!u.includes("/api/orders")) return reply(200, { status: "ok", prefs: {} });
        sent.push(Object.assign({ _init: init }, b));
        const f = hooks.fail && hooks.fail(b);
        if (f === "reject") throw new TypeError("Failed to fetch");
        if (f) return reply(f.status, f.body);
        const x = await call(ME, b);   // the page is Pat's
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const go = async (hash) => { w.location.hash = hash; await pause(5); await w.adminRoute(); await pause(120); };
  const card = (id) => d.querySelector(`[data-board-card][data-order="${id}"]`);
  const badge = (id) => card(id) && card(id).querySelector(".bd-presence");
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }]) + ";");
  w.eval(roles.asRole("admin", { id: ME.id, name: ME.name }));
  const toastLog = [];
  { const orig = w.showToast; w.showToast = (m, e) => { toastLog.push(String(m)); return orig(m, e); }; }
  const touches = () => sent.filter(b => b.action === "touchOrderPresence");
  const touchesOf = (id) => touches().filter(b => b.orderId === id).map(b => b.mode);
  const sentOf = (action, id) => sent.filter(b => b.action === action && b.orderId === id);
  const answer = async (yes = true) => { await waitFor(() => d.getElementById(yes ? "cmOk" : "cmCancel")); const b = d.getElementById(yes ? "cmOk" : "cmCancel"); const t = text(d.querySelector(".admin-modal")); if (b) b.click(); await pause(20); return t; };

  console.log("=== 1. The board's card says who else has the order open ===");
  await touch(SAM, "RUN1", "editing");
  await touch(LEE, "RUN1", "viewing");
  await touch(LEE, "MADE1", "viewing");
  await touch(ME, "PACK1", "viewing");
  await touch(ODD, "NEW2", "viewing");
  await go("#orders/board");
  await waitFor(() => card("RUN1"));
  const B = w.__board, M = w.__boardMoves;
  ok("someone editing: \"Sam is editing\", with how many more when more than one", badge("RUN1") && text(badge("RUN1")) === "Sam is editing +1" && badge("RUN1").classList.contains("bd-presence-editing"));
  ok("…and everyone, on hover", badge("RUN1").getAttribute("title") === "Sam is editing · Lee is looking");
  ok("only looking: \"Lee is looking\", no count", badge("MADE1") && text(badge("MADE1")) === "Lee is looking" && badge("MADE1").classList.contains("bd-presence-viewing") && !badge("MADE1").querySelector(".bd-presence-count"));
  ok("your own window isn't on your board", !badge("PACK1"));
  ok("no one: nothing on the card", !badge("NEW1"));
  ok("a name is shown as text, never as markup", text(badge("NEW2")) === "Jo <b>Bold</b> is looking" && !badge("NEW2").querySelector("b"));

  console.log("\n=== 2. It follows the board's refresh ===");
  later(3 * MIN);
  await touch(KIM, "NEW1", "editing");
  ok("the board refreshes every 90 seconds (its poll)", /POLL_MS = 90000/.test(read("public/admin-board.js")));
  d.dispatchEvent(new w.Event("visibilitychange"));   // back on screen after the 90 seconds: the same refresh
  await waitFor(() => badge("NEW1") && !badge("RUN1"));
  ok("after the refresh: Kim's new one is shown", badge("NEW1") && text(badge("NEW1")) === "Kim is editing");
  ok("…and the ones nobody sent for 2 minutes are gone", !badge("RUN1") && !badge("MADE1"));

  console.log("\n=== 3. Moving a card someone is editing asks first ===");
  await touch(SAM, "RUN1", "editing");
  let p = M.doMove("club", "RUN1", "made", { how: "drag" });
  let q = await answer(false);
  await p;
  ok("the question names who: \"Sam is editing this order. Move it anyway?\"", q.includes("Sam is editing this order. Move it anyway?"));
  ok("…Cancel: nothing done, the card where it was", sentOf("setFulfillmentStage", "RUN1").length === 0 && B.columnOf(B.order("club", "RUN1")) === "ready");
  p = M.doMove("club", "RUN1", "made", { how: "drag" });
  q = await answer(true);
  ok("…asked again on the next try", q.includes("Sam is editing this order. Move it anyway?"));
  q = await answer(true);
  ok("…Move anyway: the move goes on to its usual question (Made can't be taken back)", /Move order RUN1 to Made/.test(q) && !q.includes("Move it anyway"));
  q = await answer(true);
  ok("…then the step's own window", /Mark order RUN1 as manufactured\?/.test(q));
  await p;
  ok("…and the step is sent", sentOf("setFulfillmentStage", "RUN1").map(b => b.stage).join() === "manufactured");
  await touch(LEE, "MADE1", "viewing");
  p = M.doMove("club", "MADE1", "packed", { how: "drag" });
  q = await answer(false);
  await p;
  ok("someone only looking: no question about them, straight to the step's own window", !q.includes("Move it anyway") && /Mark order MADE1 as QA and packed\?/.test(q));
  // The card menu's "Mark as paid" (the Orders list's own button, data-admin-action) asks the same; elsewhere it doesn't.
  await touch(KIM, "NEW1", "editing");
  const payBtn = (inMenu) => {
    const host = d.createElement("div"); if (inMenu) host.className = "bd-menu";
    host.innerHTML = '<button type="button" data-admin-action="markOrderPaid" data-org="club" data-order="NEW1">Mark as paid</button>';
    d.body.appendChild(host); return host;
  };
  let host = payBtn(true);
  host.querySelector("button").click();
  q = await answer(false);
  await pause(50);
  ok("Mark as paid from the card menu, Kim editing: \"Kim is editing this order. Move it anyway?\"", q.includes("Kim is editing this order. Move it anyway?"));
  ok("…Cancel: no payment window, nothing sent", !d.querySelector(".admin-modal") && sentOf("markPaidManual", "NEW1").length === 0);
  host.querySelector("button").click();
  q = await answer(true);
  q = await answer(false);
  ok("…Move anyway: then the payment window as usual", /Mark order NEW1 as paid\?/.test(q) && sentOf("markPaidManual", "NEW1").length === 0);
  host.remove();
  host = payBtn(false);
  host.querySelector("button").click();
  q = await answer(false);
  ok("Mark as paid outside the board's menu: straight to the payment window", /Mark order NEW1 as paid\?/.test(q) && !q.includes("Move it anyway"));
  host.remove();

  console.log("\n=== 4. The order windows say so ===");
  // The repeat is a 60-second interval: caught here so the test can run it.
  const timers = [];
  const realSet = w.setInterval, realClear = w.clearInterval;
  const cleared = [];
  const catchTimers = () => { w.setInterval = (fn, ms) => { timers.push({ fn, ms }); return 900000 + timers.length; }; w.clearInterval = (id) => { cleared.push(id); return realClear(id); }; };
  const freeTimers = () => { w.setInterval = realSet; w.clearInterval = realClear; };
  await M.ensureFull("club", "NEW1", B.order("club", "NEW1").fingerprint, true);   // the order in the Orders list's cache, as editOrder reads it
  sent.length = 0;
  catchTimers();
  const editing = w.editOrder("club", "NEW1");
  await waitFor(() => d.getElementById("editOrderCancel"));
  ok("Edit items opens: 'editing' for that order, once", d.getElementById("editOrderCancel") && JSON.stringify(touchesOf("NEW1")) === '["editing"]');
  ok("…the person is the session's (nothing about who in the request)", touches().every(b => !("userId" in b) && !("userName" in b) && b.key === "cookie"));
  ok("…and the server has Pat on it", presence().includes("NEW1:5:editing"));
  const rep = timers.find(t => t.ms === 60000);
  ok("it repeats every 60 seconds while open", !!rep);
  rep.fn(); await pause(30);
  ok("…the repeat says 'editing' again", JSON.stringify(touchesOf("NEW1")) === '["editing","editing"]');
  const visibility = value => {
    Object.defineProperty(d, "visibilityState", { configurable: true, value });
    d.dispatchEvent(new w.Event("visibilitychange"));
  };
  visibility("hidden");
  for (let i = 0; i < 3; i++) rep.fn();
  await pause(30);
  ok("editing renews past the two-minute expiry while hidden", touchesOf("NEW1").join() === Array(5).fill("editing").join());
  visibility("visible"); await pause(30);
  ok("returning immediately renews editing", touchesOf("NEW1").join() === Array(6).fill("editing").join());
  d.getElementById("editOrderCancel").click();
  await editing; await pause(30);
  freeTimers();
  visibility("hidden"); visibility("visible"); await pause(30);
  ok("closed: 'none', and the repeat stopped", touchesOf("NEW1").join() === Array(6).fill("editing").concat("none").join() && cleared.includes(900000 + timers.indexOf(rep) + 1));
  ok("…and the server no longer has Pat on it", !presence().some(r => r.startsWith("NEW1:5:")));
  ok("the closing one is sent to survive the page going away (keepalive)", touches().filter(b => b.mode === "none").every(b => b._init.keepalive === true) && touches().filter(b => b.mode !== "none").every(b => b._init.keepalive === false));

  sent.length = 0; timers.length = 0; cleared.length = 0;
  catchTimers();
  await w.showOrderDates_("club", "NEW1");
  await waitFor(() => d.getElementById("odCancel"));
  ok("Dates… opens: 'viewing'", JSON.stringify(touchesOf("NEW1")) === '["viewing"]' && presence().includes("NEW1:5:viewing"));
  ok("…repeating every 60 seconds", timers.some(t => t.ms === 60000));
  visibility("hidden");
  const viewTimer = timers.find(t => t.ms === 60000);
  for (let i = 0; i < 480; i++) viewTimer.fn();
  await pause(30);
  ok("eight hours of hidden viewing send no extra touches", touchesOf("NEW1").join() === "viewing");
  visibility("visible"); await pause(30);
  ok("returning renews viewing immediately", touchesOf("NEW1").join() === "viewing,viewing");
  d.querySelector(".admin-modal [data-modal-close]").click();
  await pause(30);
  freeTimers();
  ok("✕ closes it: 'none', and the repeat stopped", JSON.stringify(touchesOf("NEW1")) === '["viewing","viewing","none"]' && cleared.length === 1 && !presence().some(r => r.startsWith("NEW1:5:")));
  sent.length = 0;
  await w.showOrderDates_("club", "NEW1");
  await waitFor(() => d.getElementById("odCancel"));
  d.getElementById("odCancel").click();
  await pause(30);
  ok("Cancel closes it: 'none' too, once", JSON.stringify(touchesOf("NEW1")) === '["viewing","none"]');

  // Quiet: a failure shows nothing.
  const toasts = toastLog.length;
  hooks.fail = (b) => b.action === "touchOrderPresence" ? (b.mode === "viewing" ? "reject" : { status: 500, body: { status: "error", message: "Example failure." } }) : null;
  sent.length = 0;
  await w.showOrderDates_("club", "NEW1");
  await waitFor(() => d.getElementById("odCancel"));
  ok("the server can't be reached: the window opens as usual", !!d.getElementById("odCancel"));
  d.getElementById("odCancel").click();
  await pause(40);
  ok("…the server refuses the closing one: nothing shown either", JSON.stringify(touchesOf("NEW1")) === '["viewing","none"]' && toastLog.length === toasts && !d.querySelector(".admin-modal"));
  hooks.fail = null;
  // Signed out (no key): nothing sent, and it doesn't ask to sign in.
  let asked = 0;
  const realLogin = w.adminLogin;
  w.adminLogin = async () => { asked++; return ""; };
  w.eval('adminKey = "";');
  sent.length = 0;
  await w.showOrderDates_("club", "NEW1");
  await waitFor(() => d.getElementById("odCancel"));
  d.getElementById("odCancel").click();
  await pause(30);
  ok("no session key: nothing sent, and no sign-in asked for", touches().length === 0 && asked === 0);
  w.adminLogin = realLogin;
  w.eval('adminKey = "cookie";');

  finished = true;
  w.close();
  process.exit(0);
})().catch((e) => { console.log("test497 crashed:", false); console.error(e); process.exit(1); });
