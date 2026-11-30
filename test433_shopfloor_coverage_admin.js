process.env.TZ = "UTC";
// Phase 9 admin pages, the parts no other test reaches, in jsdom with public/admin.js (and its page scripts
// admin-jobticket.js, admin-campaigns.js with campaign-render.js, admin-salesreports.js) and the real orders.js / db.js
// on sql.js behind fetch; an answer can be scripted (late, odd or failing) per action. Each check drives a fallback,
// a refusal or an error path and checks what the page then shows:
//   the menu           what it asks at sign-in when one ask fails, the Email campaigns ask failing, a dropdown that is
//                      gone (or was never a dropdown) when the menu is redrawn, a campaign status with nothing in it;
//   the clock button   asked twice at once, an answer that isn't an object, the jobs refresh failing before Clock out,
//                      the keyboard kept on the button after it is pressed (fixed here: the redraw used to drop it), a
//                      menu with no phone bar, the 30-second timer counting up and stopping;
//   orders             Open order with no placed date, an order's actions for a role without invoices, the Profit box's
//                      note with the Time clock on, the job ticket file that won't load (no message);
//   the job ticket     sizes and decorations with missing parts, no date or business-name helper, a print frame tidied
//                      by its afterprint and then its late timer (a second frame left alone), a failure with no message;
//   the Run order      a running embroidery card, an empty scan, the scanned card scrolled into view, a scanner typing
//                      with nothing focused, choices kept with no browser storage and moved onto the account;
//   leftovers          a scanned machine with no MAC, Scheduling settings with parts missing, the Hourly rate on your
//                      own email change, Discount codes → Email this code, the Email campaigns pages' addresses, and
//                      Profit per job's labor with the Time clock on.
// Invented shops, people and figures only. "Today" is fixed at 2026-01-15 on the page, the business on America/Chicago.
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const { autoConfirm } = require("./testlib/confirm.js");
const { stubFramePrint, frames } = require("./testlib/frame-print.js");
const roles = require("./testlib/roles");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + `\nreturn { insertOrder, createProduct, createBlank, setBlankLink, createHoop, saveDesign, addDesignVersion, setProductDesign, saveMachine, createThread };`)();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/capacity.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(globalThis.__role433, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do that here.' }, 403);\n" +
  "const adminActor = () => 'owner@example.test';\n" +
  "const adminUser = () => globalThis.__role433 ? { id: 1, email: 'pat@example.com', name: 'Pat Example', role: globalThis.__role433.key, roleInfo: globalThis.__role433 } : null;\n" +
  "const adminLevel = (request, fn) => effectiveLevel(globalThis.__role433, fn);\n" +
  "const adminCan = (request, fn, level) => permRank(adminLevel(request, fn)) >= permRank(level || 'read');\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false;\n" +
  "const sendInvoiceEmail = async () => false, sendEstimateEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/_lib/quickbooks.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost, DEFAULT_ROLES, PERMISSION_AREAS, effectivePermissions };")();
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const TODAY = "2026-01-15";

(async () => {
  globalThis.__role433 = api.DEFAULT_ROLES.admin;
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const call = async (body) => {
    const waits = [];
    const res = await api.post({ env: { DB: d1 }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const sql = (s, ...a) => d1._raw.run(s, a);
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t');`);
  const hoop = await lib.createHoop(d1, { name: "Cap Frame", isCapFrame: true });
  await lib.saveMachine(d1, { name: "Machine A", needleCount: 12, hoopIds: [hoop] });
  const thread = await lib.createThread(d1, { brand: "Example", type: "Poly", weight: "40", code: "1801", name: "Red", colorHex: "cc2222" });
  const capBlank = (await lib.createBlank(d1, { name: "Cap 112", brand: "Example", color: "Navy", productType: "cap" })).id;
  await lib.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Club Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const designId = await lib.saveDesign(d1, "club", { name: "Club Logo", stabilizer: "cutaway", hoopId: hoop });
  await lib.addDesignVersion(d1, designId, { designFileKey: "d/a.emb", designFileName: "a.emb", designFileExt: "emb", machineFileKey: "d/a.dst", machineFileName: "a.dst", machineFileExt: "dst", threadColors: [{ needle: 1, threadId: thread }] });
  sql("UPDATE design_versions SET stitchCount=8250 WHERE designId=?", designId);
  await lib.setProductDesign(d1, "club", "cap", designId);
  await lib.setBlankLink(d1, "club", "cap", "", "OSFA", capBlank, "Navy", "OSFA");
  await lib.insertOrder(d1, { orderId: "CLUB-1001", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-01-05T05:30:00Z" },
    [{ productId: "cap", name: "Club Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 20 }]);
  sql("UPDATE orders SET paid=1, dueDate='2026-02-10', blankReceivedAt='2026-01-02T00:00:00Z', designApprovedAt='2026-01-01', digitizingCompleteAt='2026-01-01' WHERE orderId='CLUB-1001'");
  const capItem = Number(d1._raw.exec("SELECT id FROM order_items WHERE orderId='CLUB-1001'")[0].values[0][0]);
  sql("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('decorationTypes', ?)", JSON.stringify(["embroidery", "dtf"]));

  // ---- The page -------------------------------------------------------------------------------------------------
  const scripts = { "admin.js": read("public/admin.js"), "admin-jobticket.js": read("public/admin-jobticket.js"), "admin-campaigns.js": read("public/admin-campaigns.js"),
    "campaign-render.js": read("public/campaign-render.js"), "admin-salesreports.js": read("public/admin-salesreports.js") };
  const sent = [], toasts = [], userCalls = [], confirms = [];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  // The next answer for an action: { status, body, gate }. Else `answers[action](body)`, else the real server.
  let scripted = [];
  const answers = {};
  let usersAnswer = null;
  class Loader extends ResourceLoader {
    fetch(url) { const name = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(scripts[name] || "")); }
  }
  const vc = new VirtualConsole();
  vc.sendTo(console, { omitJSDOMErrors: true });
  vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  let inflight = 0, confirmAnswer = true;
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.scrollTo = () => {};
      autoConfirm(win, (m) => { confirms.push(m); return confirmAnswer; });
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (u.includes("/api/admin-users")) { userCalls.push(b); return usersAnswer ? usersAnswer(b) : reply(200, { status: "ok", prefs: Object.assign({}, b.prefs) }); }
        if (!u.includes("/api/orders")) return reply(404, { status: "error", message: "not here" });
        sent.push(b); inflight++;
        try {
          const i = scripted.findIndex(x => x.action === b.action);
          const s = i >= 0 ? scripted.splice(i, 1)[0] : answers[b.action] ? answers[b.action](b) : null;
          if (s) { if (s.gate) await s.gate; return reply(s.status || 200, s.body); }
          const x = await call(b);
          return reply(x.status, x.body);
        } finally { inflight--; }
      };
    } });
  const w = dom.window, d = w.document;
  await pause(150);
  await w.loadAdminScript();
  w.showToast = (m, isErr) => toasts.push({ m: String(m), err: !!isErr });
  w.eval('adminKey = "cookie"; setAdminTimeZone_("America/Chicago");');
  w.eval(`localToday_ = function (off) { const t = "${TODAY}"; return off ? addDays_(t, off) : t; };`);
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }]) + ";");
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const app = d.getElementById("app");
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const idle = async () => { for (let calm = 0, i = 0; calm < 3 && i < 500; i++) { await pause(10); calm = inflight === 0 ? calm + 1 : 0; } };
  const of = (action) => sent.filter(b => b.action === action);
  const reset = () => { sent.length = 0; toasts.length = 0; userCalls.length = 0; confirms.length = 0; };
  const lastToast = () => toasts[toasts.length - 1] || { m: "", err: false };
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true, cancelable: true }));
  const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
  const gate = () => { let release; const g = new Promise(r => { release = r; }); return { g, release }; };
  const hashNow = () => w.location.hash.replace(/^#\/?/, "");
  const levelsOf = (role) => roles.effectivePermissions(roles.DEFAULT_ROLES[role]);
  const ME = { id: 1, name: "Pat Example", email: "pat@example.com" };
  const asRole = (role) => { globalThis.__role433 = api.DEFAULT_ROLES[role]; w.eval(roles.asRole(role, ME)); };
  const asCustom = (perms) => w.eval(`adminMe = ${JSON.stringify(Object.assign({ role: "custom", roleName: "Front desk" }, ME))}; adminPerms = ${JSON.stringify(perms)}; adminAreas = ${JSON.stringify(roles.PERMISSION_AREAS)};`);
  asRole("admin");
  w.applyFeatures_({ timeClock: true });
  w.eval("window._transferStockLeft = false;");
  answers.getCampaignStatus = () => ({ body: { status: "ok", emailReady: true } });
  const opened = [];
  w.openOrderFromDashboard_ = async (org, id, placed) => { opened.push([org, id, placed]); };

  // ==============================================================================================================
  console.log("=== The menu: what it asks, and redrawing it ===");
  // ==============================================================================================================
  const freshCampaigns = () => w.eval("_campaignsStatus = null; window._campaignsReady = undefined; window._campaignsNavAsked = false;");
  const drop = (label) => qa("#adminNav .admin-nav-row > .admin-nav-group").find(g => text(g.querySelector(":scope > .admin-nav-drop")) === label) || null;
  const openGroups = () => qa("#adminNav .admin-nav-group.open").map(g => g.classList.contains("admin-nav-mobile") ? "phone sheet" : text(g.querySelector(":scope > .admin-nav-drop")));
  {
    const realLoad = w.loadDecorationTypes_;
    let loads = 0;
    w.loadDecorationTypes_ = () => { loads++; return Promise.reject(new Error("offline")); };
    w.eval("window._transferStockLeft = undefined; window._decorationTypes = ['embroidery'];");
    freshCampaigns(); reset();
    let threw = "";
    try { await w.navSignInLoads_(); } catch (e) { threw = e.message || "thrown"; }
    ok("at sign-in, the transfers ask failing (DTF off, nothing known yet) doesn't stop the menu: the campaigns answer is still taken",
      threw === "" && loads === 1 && of("getCampaignStatus").length === 1 && w._campaignsReady === true);
    w.loadDecorationTypes_ = realLoad;
    w.eval("window._transferStockLeft = false; window._decorationTypes = ['embroidery', 'dtf'];");
  }
  {
    const realOn = w.dcCampaignsOn_;
    let asks = 0;
    w.dcCampaignsOn_ = () => { asks++; return Promise.reject(new Error("offline")); };
    freshCampaigns();
    w.navAskCampaigns_(); const busy = w._campaignsNavAsked === true;
    await pause(20);
    const after = w._campaignsNavAsked;
    w.navAskCampaigns_(); await pause(20);
    ok("the Email campaigns ask from a dropdown failing: nothing left unhandled, and it may be asked again (asked twice)", busy && after === false && asks === 2 && w._campaignsNavAsked === false);
    w.dcCampaignsOn_ = realOn;
  }
  {
    const realApi = w.adminApi_;
    w.adminApi_ = async () => null;
    freshCampaigns();
    const on = await w.dcCampaignsOn_();
    w.adminApi_ = realApi;
    ok("a campaign status answer with nothing in it: Email campaigns counts as not ready", on === false && w._campaignsReady === false);
    freshCampaigns(); await w.dcCampaignsOn_();
  }
  w.renderAdminNav();
  drop("Finance").classList.add("open");
  w.navRedrawKeepOpen_();
  ok("redrawn with Finance open, Finance is open again (and only it)", same(openGroups(), ["Finance"]));
  asRole("production");
  w.navRedrawKeepOpen_();
  ok("redrawn for a role without Finance: no Finance, and nothing left open (not the phone sheet either)", !drop("Finance") && same(openGroups(), []) && !!q("#adminNav .admin-nav-mobile"));
  asRole("admin"); w.renderAdminNav();
  q("#adminNav .admin-nav-row").insertAdjacentHTML("beforeend", '<div class="admin-nav-group open" id="oddGroup"><div class="admin-nav-menu"></div></div>');
  w.navRedrawKeepOpen_();
  ok("an open group with no dropdown button of its own: the menu is redrawn with nothing open", !q("#oddGroup") && same(openGroups(), []) && !!drop("Finance"));

  // ==============================================================================================================
  console.log("\n=== The menu's clock button ===");
  // ==============================================================================================================
  const clockBtns = () => qa("#adminNav .admin-nav-clock-btn");
  const rowClock = () => q("#adminNav .admin-nav-row .admin-nav-clock-btn"), sheetClock = () => q("#adminNav .admin-nav-mobile .admin-nav-clock-btn");
  const freshClock = () => w.eval("_navClock.at = 0; _navClock.status = null;");
  const status = (s) => ({ body: { status: "ok", time: s } });
  const shiftAgo = (min) => ({ clockedIn: true, shift: { startedAt: new Date(Date.now() - min * 60000 - 5000).toISOString() }, openJobs: [] });
  {
    const { g, release } = gate();
    scripted = [{ action: "myTimeStatus", gate: g, body: { status: "ok", time: { clockedIn: false, shift: null, openJobs: [] } } }];
    freshClock(); reset();
    const a = w.loadNavClock_(), b = w.loadNavClock_();
    release(); await a; await b; await idle();
    ok("asked twice at once (the menu drawn twice), the clock's status is asked for once", of("myTimeStatus").length === 1 && clockBtns().every(x => text(x) === "Clock in"));
  }
  w.eval("_navClock.status = { clockedIn: true, shift: null, openJobs: [] };");
  scripted = [{ action: "myTimeStatus", body: "not an object" }];
  reset(); await w.loadNavClock_(); await idle();
  ok("a status answer that isn't an object: nothing known, so “Clock in”", of("myTimeStatus").length === 1 && w.eval("_navClock.status === null") && clockBtns().length === 2 && clockBtns().every(x => text(x) === "Clock in" && !x.classList.contains("on")));
  scripted = [{ action: "myTimeStatus", body: { status: "ok", time: { clockedIn: true, shift: { startedAt: new Date(Date.now() - 600000).toISOString() }, openJobs: [{ id: 3 }] } } }];
  freshClock(); w.renderAdminNav(); await idle();
  scripted = [{ action: "myTimeStatus", status: 500, body: { status: "error", message: "Resting." } }];
  reset(); confirmAnswer = false; click(rowClock()); await idle(); await pause(20);
  ok("Clock out when the fresh look at running jobs fails: what was known stands — “The job you started is stopped too.” is asked",
    of("myTimeStatus").length === 1 && same(confirms, ["Clock out?\n\nThe job you started is stopped too."]) && of("clockOut").length === 0);
  confirmAnswer = true;
  scripted = [{ action: "myTimeStatus", ...status(shiftAgo(10)) }, { action: "clockOut", body: { status: "ok" } }, { action: "myTimeStatus", ...status({ clockedIn: false, shift: null, openJobs: [] }) }];
  reset(); rowClock().focus(); click(rowClock()); await idle(); await pause(20);
  ok("Clock out pressed in the menu row: clocked out, and the keyboard stays on the row's (redrawn) clock button",
    of("clockOut").length === 1 && /^Clocked out at /.test(lastToast().m) && d.activeElement === rowClock() && text(rowClock()) === "Clock in");
  scripted = [{ action: "clockIn", body: { status: "ok" } }, { action: "myTimeStatus", ...status(shiftAgo(0)) }];
  reset(); sheetClock().focus(); click(sheetClock()); await idle(); await pause(20);
  ok("Clock in pressed beside the phone menu: the keyboard stays on that one, not the row's", of("clockIn").length === 1 && d.activeElement === sheetClock() && text(sheetClock()) === "Clocked in 0:00 · Clock out");
  scripted = [{ action: "myTimeStatus", ...status(shiftAgo(5)) }, { action: "clockOut", body: { status: "ok" } }, { action: "myTimeStatus", ...status({ clockedIn: false, shift: null, openJobs: [] }) }];
  d.activeElement.blur(); reset(); await w.navClockToggle_(); await idle();
  ok("toggled with no button (nothing pressed): clocked out, and nothing is focused", of("clockOut").length === 1 && d.activeElement === d.body);
  let drewNothing = "";
  try { drewNothing = String(w.drawNavClock_(null)); } catch (e) { drewNothing = "threw"; }
  ok("drawing the clock with no menu does nothing", drewNothing === "undefined");
  { const nav = d.createElement("nav"); nav.innerHTML = '<div class="admin-nav-row"></div>'; d.body.appendChild(nav);
    w.drawNavClock_(nav);
    ok("a menu with a row but no phone bar gets one clock button, in the row", nav.querySelectorAll(".admin-nav-clock-btn").length === 1 && !!nav.querySelector(".admin-nav-row > .admin-nav-clock"));
    nav.remove(); }
  {
    const realSet = w.setInterval, realClear = w.clearInterval, ticks = [], cleared = [];
    w.setInterval = (fn, ms) => { ticks.push({ fn, ms }); return 4242; };
    w.clearInterval = (id) => { cleared.push(id); };
    w.eval("_navClock.timer = null; _navClock.at = Date.now();");
    w.eval("_navClock.status = " + JSON.stringify(shiftAgo(65)) + ";");
    w.renderAdminNav();
    const started = ticks.length === 1 && ticks[0].ms === 30000 && w.eval("_navClock.timer") === 4242 && clockBtns().every(b => text(b) === "Clocked in 1:05 · Clock out");
    w.eval("_navClock.status = " + JSON.stringify(shiftAgo(130)) + ";");
    ticks[0].fn();
    ok("while clocked in, a timer every 30 seconds counts the minutes up on both buttons (1:05, then 2:10)", started && clockBtns().every(b => text(b) === "Clocked in 2:10 · Clock out") && cleared.length === 0);
    w.eval("_navClock.status = { clockedIn: false, shift: null, openJobs: [] };");
    ticks[0].fn();
    ok("…and once clocked out, its next tick stops it", same(cleared, [4242]) && w.eval("_navClock.timer") === null && clockBtns().every(b => text(b) === "Clocked in 2:10 · Clock out"));
    w.setInterval = realSet; w.clearInterval = realClear;
    w.renderAdminNav();
  }

  // ==============================================================================================================
  console.log("\n=== Orders: Open order, an order's actions, the Profit box, the ticket file ===");
  // ==============================================================================================================
  app.insertAdjacentHTML("beforeend", '<a href="#orders" id="oddOpen" data-org="club" data-order="CLUB-1001" data-admin-action="openRunOrderCard_">Open order CLUB-1001</a>');
  { opened.length = 0; const ev = new w.MouseEvent("click", { bubbles: true, cancelable: true }); q("#oddOpen").dispatchEvent(ev);
    ok("Open order on a card with no placed date: that order on the Orders page, with an empty placed date, the link not followed", same(opened, [["club", "CLUB-1001", ""]]) && ev.defaultPrevented);
    q("#oddOpen").remove(); }
  { const order = { orderId: "CLUB-1001", paid: true, balanceDue: 0, items: [{ id: 1, productId: "cap", name: "Club Cap", qty: 2 }], placedAt: "2026-01-05T05:30:00Z" };
    // What the order offers (orderActionList_, which the row's ⋯ menu is drawn from): the pieces the Action cell used to stack.
    const cell = () => w.orderActionList_({ orgId: "club" }, order, true).filter(a => a && a.cell === "action").map(a => a.html).join("");
    const asAdmin = cell();
    asCustom(Object.assign({}, levelsOf("admin"), { "orders.invoices": "none" }));
    const noInv = cell();
    asRole("admin");
    ok("the order's actions for a role that may read invoices have the Receipt PDF; one without invoices has none, its other buttons still there",
      /data-admin-action="downloadOrderPdf_"/.test(asAdmin) && !/downloadOrderPdf_|showSendInvoiceModal|invoice-status/.test(noInv) && /data-admin-action="editOrder"/.test(noInv)); }
  { const b = d.createElement("div"); b.innerHTML = w.pmProfitHtml_({ revenueCents: 1000, profitCents: 1000, costs: {} });
    ok("the Profit box with the Time clock on: no “Labor is counted when the Time clock is on.”", text(b.querySelector(".pm-profit-note")) === "Revenue leaves out sales tax and gift cards sold."); }
  { const realEnsure = w.ensureJobTicketUi_, realShow = w.showJobTicket_;
    let shown = 0;
    w.ensureJobTicketUi_ = async () => { throw new Error(""); };
    w.showJobTicket_ = () => { shown++; };
    reset(); await w.printJobTicket_("club", "CLUB-1001");
    w.ensureJobTicketUi_ = realEnsure; w.showJobTicket_ = realShow;
    ok("the job ticket file failing with no message: “Couldn't load the job ticket”, nothing printed", lastToast().m === "Couldn't load the job ticket" && lastToast().err && shown === 0); }

  // ==============================================================================================================
  console.log("\n=== The job ticket ===");
  // ==============================================================================================================
  await w.ensureJobTicketUi_();
  // Tickets print from a hidden frame of their own (admin.js printInFrame_): what each frame held is in prints.
  const prints = stubFramePrint(w).prints;
  const printed = () => { const p = prints[prints.length - 1]; if (!p) return null; const div = d.createElement("div"); div.innerHTML = p.html; return div; };
  const frameAfterprint = () => { const f = frames(w)[0]; if (f) f.contentWindow.dispatchEvent(new f.contentWindow.Event("afterprint")); };
  const ticket = (o) => ({ body: { status: "ok", ticket: Object.assign({ orderId: "CLUB-1001", customerName: "Pat Example", placedAt: "2026-01-05T05:30:00Z", lines: [] }, o) } });
  {
    const realDate = w.adminDate_, realBiz = w.bizName_;
    w.adminDate_ = undefined; w.bizName_ = undefined;
    scripted = [{ action: "getJobTicket", ...ticket({ lines: [{ itemId: 7, productName: "Club Cap",
      sizes: [{ size: "", qty: null }, { size: "M", qty: 2 }],
      decorations: [{ type: "laser", location: "Back", designName: "Crest" }],
      productDesigns: [{}],
      lineDesigns: [{ threadColors: "red" }] }] }) }];
    reset(); await w.showJobTicket_("club", "CLUB-1001");
    w.adminDate_ = realDate; w.bizName_ = realBiz;
    const blk = printed();
    const rows = blk ? [...blk.querySelectorAll(".jt-decos tbody tr")].map(r => [...r.cells].map(text)) : [];
    ok("with no business-name helper and no shop in the answer, the ticket's shop line is empty", !!blk && text(blk.querySelector(".jt-shop")) === "");
    ok("…with no date helper, Placed is the answer's own date (2026-01-05)", !!blk && text([...blk.querySelectorAll(".jt-facts tr")].find(r => text(r.cells[0]) === "Placed").cells[1]) === "2026-01-05");
    ok("a size with no name is “—”, a size with no quantity an empty cell (the total still 2)", !!blk && same([...blk.querySelectorAll(".jt-sizes th")].map(text), ["—", "M", "Total"]) && same([...blk.querySelectorAll(".jt-sizes td")].map(text), ["", "2", "2"]));
    ok("a decoration type the page has no name for is shown by its key (laser)", same(rows[0], ["Back", "laser", "Crest", "", ""]));
    ok("a product design with nothing in it: no location, no type, “—”, no stitches or colours", same(rows[1], ["", "", "—", "", ""]));
    ok("a line's own design with no location, colours that aren't a list and no notes: “This line's own design” and nothing else", same(rows[2], ["", "", "This line's own design", "", ""]) && rows.length === 3);
  }
  {
    const realST = w.setTimeout, late = [];
    w.setTimeout = function (fn, ms) { if (ms === 60000) { late.push(fn); return 0; } return realST.apply(this, arguments); };
    frameAfterprint();
    scripted = [{ action: "getJobTicket", ...ticket({ orderId: "CLUB-1001" }) }];
    await w.showJobTicket_("club", "CLUB-1001");
    frameAfterprint();
    const firstGone = !frames(w).length;
    scripted = [{ action: "getJobTicket", ...ticket({ orderId: "CLUB-1002" }) }];
    await w.showJobTicket_("club", "CLUB-1002");
    late[0]();
    ok("a print tidied by afterprint, then its own late timer firing while a second ticket prints: the second ticket is left in place",
      firstGone && late.length === 2 && frames(w).length === 1 && /CLUB-1002/.test(frames(w)[0].contentWindow.document.querySelector(".jt-title").textContent));
    frameAfterprint();
    late[1]();
    ok("…the second is tidied by its own afterprint", !frames(w).length && !d.body.classList.contains("jt-printing") && !q(".jt-ticket"));
    w.setTimeout = realST;
  }
  { const realApi = w.adminApi_;
    w.adminApi_ = async () => { throw new Error(""); };
    reset(); const r = await w.showJobTicket_("club", "CLUB-1001");
    w.adminApi_ = realApi;
    ok("a ticket that fails with no message: “Couldn't print the job ticket: unknown error”, nothing printed", r === null && lastToast().m === "Couldn't print the job ticket: unknown error" && lastToast().err && !frames(w).length); }

  // ==============================================================================================================
  console.log("\n=== The Run order ===");
  // ==============================================================================================================
  {
    const realGet = w.Storage.prototype.getItem;
    w.Storage.prototype.getItem = function () { throw new Error("blocked"); };
    const before = w.runPrefLocal_("type");
    w.eval("adminMe = null;");
    w.runPrefSet_("type", "dtf");
    const afterSet = w.runPrefLocal_("type");
    w.Storage.prototype.getItem = realGet;
    asRole("admin");
    ok("browser storage that throws, with nothing chosen this visit: no choice (null)", before === null);
    ok("…a choice made then is still kept for this visit", afterSet === "dtf");
  }
  try { w.localStorage.removeItem("odd_runorder_type"); w.localStorage.removeItem("odd_runorder_sort"); } catch (e) { /* none */ }
  w.eval("adminPrefs = {};");
  reset(); w.runPrefSet_("sort", "placed"); await idle();
  ok("signed in with an account that has no Run order choice and nothing in this browser: All types and the sort chosen are kept on the account",
    same(w.eval("adminPrefs.runorder"), { type: "all", sort: "placed" }) && userCalls.length === 1 && userCalls[0].action === "savePrefs" && same(userCalls[0].prefs, { runorder: { type: "all", sort: "placed" } }));
  { const realSet = w.Storage.prototype.setItem;
    w.Storage.prototype.setItem = function () { throw new Error("private window"); };
    w.localStorage.removeItem("odd_runorder_type"); w.localStorage.removeItem("odd_runorder_sort");
    w.eval("adminPrefs = {}; delete runPrefMem_.type; delete runPrefMem_.sort;");
    reset(); w.runPrefSet_("type", "dtf"); await idle();
    w.Storage.prototype.setItem = realSet;
    ok("…a browser that won't keep it either, DTF chosen: DTF and the Due date sort are kept on the account", same(userCalls.map(c => c.prefs), [{ runorder: { type: "dtf", sort: "due" } }])); }
  w.eval("adminPrefs = { runorder: 'old' };");
  w.localStorage.setItem("odd_runorder_type", "embroidery"); w.localStorage.setItem("odd_runorder_sort", "due");
  reset(); w.runPrefSet_("sort", "placed"); await idle();
  ok("…a choice on the account that isn't readable: this browser's type (Embroidery) goes with the new sort", same(userCalls.map(c => c.prefs), [{ runorder: { type: "embroidery", sort: "placed" } }]));
  w.localStorage.setItem("odd_runorder_type", "all"); w.localStorage.setItem("odd_runorder_sort", "due");
  w.eval("adminPrefs = { runorder: { type: 'all', sort: 'due' } };");

  reset(); await w.renderRunOrder(app); await idle();
  const embCards = () => qa("#roBody .run-job-card");
  ok("the Run order shows the cap order's embroidery cards, not running (grey border, white)", embCards().length === 2 && embCards().every(c => /border:1px solid #ddd/.test(c.getAttribute("style")) && /background:#fff/.test(c.getAttribute("style"))));
  { const ctx = w._roCtx, first = Object.values(ctx.cards)[0];
    const machineId = Number(d1._raw.exec("SELECT id FROM machines WHERE name='Machine A'")[0].values[0][0]);
    const html = ctx.cardHtml(first.job, Object.assign({}, first.piece, { running: { stepNo: first.step.stepNo || 1, machineId, machineName: "Machine A", startedAt: "2026-01-05T15:00:00Z", runId: 41 } }));
    const box = d.createElement("div"); box.innerHTML = html;
    const card = box.querySelector(".run-job-card");
    ok("a piece running on a machine: its card has the green border and tint, “Running on Machine A” and Mark … done",
      !!card && /border:1px solid #2c6b2f/.test(card.getAttribute("style")) && /background:#f3f9f4/.test(card.getAttribute("style")) && /Running on Machine A/.test(text(card)) && !!card.querySelector(".run-complete-btn")); }
  reset();
  await w.runScan_(null); await w.runScan_(undefined); await w.runScan_("   ");
  ok("an empty scan (nothing, or spaces) asks nothing and says nothing", sent.length === 0 && toasts.length === 0 && w.runScanParse_(undefined) === null && w.runScanParse_(null) === null);
  {
    const scrolled = [];
    w.Element.prototype.scrollIntoView = function (o) { scrolled.push([this, o]); };
    const body = q("#roBody");
    w.runScanMark_(body, { orderId: "CLUB-1001", itemId: capItem });
    const hits = qa("#roBody .ro-scan-hit");
    ok("a scanned line: its cards marked, the first brought into view (nearest)", hits.length === 2 && scrolled.length === 1 && scrolled[0][0] === hits[0] && same(scrolled[0][1], { block: "nearest" }));
    hits.forEach(h => h.classList.remove("ro-scan-hit"));
    w.Element.prototype.scrollIntoView = function () { throw new Error("no layout"); };
    let threw = false;
    try { w.runScanMark_(body, { orderId: "CLUB-1001", itemId: null }); } catch (e) { threw = true; }
    ok("…a page that can't scroll still marks them", !threw && qa("#roBody .ro-scan-hit").length === 2);
    delete w.Element.prototype.scrollIntoView;
  }
  {
    let clock = 5000000;
    const realNow = w.Date.now;
    w.Date.now = () => clock;
    w.eval("window._roScan = null;");
    const key = (k) => { const e = new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }); d.dispatchEvent(e); return e; };
    if (d.activeElement && d.activeElement.blur) d.activeElement.blur();
    reset();
    let e;
    for (const ch of "CLUB-1001") { clock += 5; key(ch); }
    clock += 5; e = key("Enter");
    w.Date.now = realNow;
    await idle();
    ok("a scanner typing with nothing focused (the keys land on the page itself) is a scan: the Run order shows that order",
      e.defaultPrevented && !!w._roScan && w._roScan.orderId === "CLUB-1001" && of("findOrder").length === 0 && /Showing order CLUB-1001/.test(text(app)));
  }

  // ==============================================================================================================
  console.log("\n=== A scanned machine with no MAC ===");
  // ==============================================================================================================
  w.agentFetch_ = async () => ({ ok: true, status: 200, json: async () => ({ status: "ok", machines: [{ model: "Model X", ip: "10.0.0.7" }] }) });
  const scanAssign = async (machine) => {
    w._mchCtx = { machines: [machine] };
    reset();
    qa(".inv-modal-overlay, .modal-overlay, [role='dialog']").forEach(x => x.remove());
    answers.saveMachine = () => ({ body: { status: "ok" } });
    w.showMachineScanModal_([], () => {}); await wait(() => !!q(".mchScanAssignSelect"));
    const sel = q(".mchScanAssignSelect"); sel.value = String(machine.id); fire(sel, "change"); await idle();
    delete answers.saveMachine;
    return of("saveMachine")[0];
  };
  { const s = await scanAssign({ id: 31, name: "Machine B", needleCount: 15, embDir: "/EMB", notes: "", hoopIds: [] });
    ok("a scan with no MAC linked to a machine with none on file: saved with an empty MAC, no discovery recorded, “linked to MAC ?”",
      !!s && s.machine.macAddress === "" && s.machine.ipAddress === "10.0.0.7" && of("recordMachineDiscovery").length === 0 && lastToast().m === "Machine B linked to MAC ? at 10.0.0.7."); }
  { const s = await scanAssign({ id: 32, name: "Machine C", needleCount: 15, embDir: "/EMB", notes: "", hoopIds: [], macAddress: "AA:BB:CC:00:11:22" });
    ok("…to a machine with a MAC on file: its own MAC is kept", !!s && s.machine.macAddress === "AA:BB:CC:00:11:22"); }
  qa(".inv-modal-overlay, .modal-overlay, [role='dialog']").forEach(x => x.remove());

  // ==============================================================================================================
  console.log("\n=== Global settings → Scheduling ===");
  // ==============================================================================================================
  const capHost = d.createElement("div"); d.body.appendChild(capHost);
  const capBase = { chunkMinutes: 15, defaultPeopleMinutes: 2, defaultStitchesPerMinute: 800, blankLeadDays: 3, planWeeks: 4, shipDays: ["mon"] };
  w.eval("window._decorationTypes = [];");
  capHost.innerHTML = w.capacitySettingsHtml_(capBase);
  ok("no decoration types on: no Decoration type table", !capHost.querySelector(".cap-set-types") && !!capHost.querySelector("#gCapChunk"));
  { const r = w.capacitySettingsCollect_();
    ok("…saved with no typeMinutes read before: the types sent are none", !!r.value && same(r.value.typeMinutes, {}) && r.value.chunkMinutes === 15 && same(r.value.shipDays, ["mon"])); }
  w.eval("window._decorationTypes = ['embroidery'];");
  { const realLabel = w.decorationLabel_;
    w.decorationLabel_ = () => "";
    capHost.innerHTML = w.capacitySettingsHtml_(capBase);
    w.decorationLabel_ = realLabel;
    ok("a type the page has no name for is listed by its key", text(capHost.querySelector(".cap-set-types tbody td")) === "embroidery"); }
  capHost.innerHTML = w.capacitySettingsHtml_(capBase);
  capHost.querySelector(".cap-set-types tbody").insertAdjacentHTML("beforeend", '<tr><td><input class="gCapSetup" data-type="laser" value="1.5"></td></tr>');
  ok("a setup box for a type the page doesn't know, with 1.5 minutes: refused by its key — “laser: setup is a whole number of minutes from 0 to 600.”",
    w.capacitySettingsCollect_().error === "laser: setup is a whole number of minutes from 0 to 600.");
  capHost.querySelector('.gCapSetup[data-type="laser"]').closest("tr").remove();
  capHost.querySelector("#gCapPeople").remove();
  ok("no Handling per piece box: read as blank and refused — “handling per piece is 0 to 600 minutes.”", w.capacitySettingsCollect_().error === "handling per piece is 0 to 600 minutes.");
  capHost.innerHTML = "";
  w.eval("window._gCapSaved = null;");
  ok("no Scheduling section at all (nothing read): “the chunk is 10, 15 or 20 minutes.”", w.capacitySettingsCollect_().error === "the chunk is 10, 15 or 20 minutes.");
  capHost.remove();
  w.eval("window._decorationTypes = ['embroidery', 'dtf'];");

  // ==============================================================================================================
  console.log("\n=== Your own email and hourly rate ===");
  // ==============================================================================================================
  const usrHost = d.createElement("div"); d.body.appendChild(usrHost);
  usrHost.innerHTML = '<input id="userId" value="1"><input id="userName" value="Pat Example"><input id="userEmail" value="pat.new@example.com">' +
    '<input id="userRate" value="18.50"><input id="userCurrent" value="example-current"><div id="userCurrentError"></div>';
  w.eval(`_usersMe = 1; _usersList = [{ id: 1, name: "Pat Example", email: "pat@example.com" }];`);
  ok("a rate box that never showed a rate, left blank: no change", same(w.eval("(() => { const b = document.getElementById('userRate'); const v = b.value; b.value = ''; const r = usersRateTyped_(); b.value = v; return r; })()"), {}));
  ok("…18 typed in it: 1800 cents", same(w.eval("(() => { const b = document.getElementById('userRate'); const v = b.value; b.value = '18'; const r = usersRateTyped_(); b.value = v; return r; })()"), { cents: 1800 }));
  { const realLoad = w.loadUsers_; let reloads = 0;
    w.loadUsers_ = async () => { reloads++; };
    usersAnswer = (b) => reply(200, { status: "ok" });
    reset(); await w.usersSave_(); await idle();
    w.loadUsers_ = realLoad; usersAnswer = null;
    const u = userCalls[0] || {};
    ok("your own new email with a rate typed: sent once with your current password and the rate (1850 cents)",
      userCalls.length === 1 && u.action === "update" && u.id === 1 && u.email === "pat.new@example.com" && u.current === "example-current" && u.hourlyRateCents === 1850);
    ok("…“Saved. Sign in with the new email from now on.”, and the list read again", lastToast().m === "Saved. Sign in with the new email from now on." && reloads === 1); }
  usrHost.remove();

  // ==============================================================================================================
  console.log("\n=== Discount codes → Email this code, and the Email campaigns pages ===");
  // ==============================================================================================================
  const go = async (hash, cond) => { w.location.hash = "#" + hash; await wait(cond); await idle(); };
  freshCampaigns();
  answers.listDiscountCodes = () => ({ body: { status: "ok", codes: [{ id: 5, code: "SPRING10", label: "10% off", status: "active", used: 0, maxUses: 0, kind: "percent", percent: 10 }], total: 1 } });
  await go("discounts", () => !!q(".dc-email-btn"));
  click(q(".dc-email-btn"));
  const preset = w._campaignPreset ? Object.assign({}, w._campaignPreset) : null;
  ok("Email this code: the code is picked for a new campaign and #campaigns/new opens", same(preset, { codeId: 5, code: "SPRING10", label: "10% off" }) && hashNow() === "campaigns/new");
  answers.previewAudience = () => ({ body: { status: "ok", count: 3 } });
  await wait(() => !!q("#cmpEd")); await idle();
  ok("…the editor, at #campaigns/new, with the code taken", !!q("#cmpEd") && hashNow() === "campaigns/new" && w._campaignPreset === null);
  const counts0 = { total: 0, sent: 0, failed: 0, queued: 0, skipped: 0, sending: 0 };
  answers.saveCampaign = () => ({ body: { status: "ok", campaign: { id: 12, status: "draft", counts: counts0 } } });
  reset(); q("#cmpName").value = "Example Club spring"; fire(q("#cmpName"), "input");
  await wait(() => of("saveCampaign").length === 1, 400); await idle();
  ok("a name typed: the draft saves itself with the code, and its address becomes #campaigns/12",
    of("saveCampaign").length === 1 && of("saveCampaign")[0].campaign.discount.codeId === 5 && hashNow() === "campaigns/12" && text(q("#cmpSaved")) === "✓ Draft saved");

  const R = w.OddCampaignRender;
  const camp = (o) => Object.assign({ name: "", subject: "Hello", preheader: "", theme: "plain", design: R.starterDesign("plain", false), audience: { orgIds: [], last: { mode: "any" }, orders: { mode: "any" }, extra: "" },
    discount: { mode: "none" }, counts: counts0, updatedAt: "2026-01-02T00:00:00Z" }, o);
  const campaigns = { 7: camp({ id: 7, name: "Example Club spring", status: "draft" }), 8: camp({ id: 8, name: "Example School District fall", status: "canceled" }), 9: camp({ id: 9, name: "Copy of fall", status: "draft" }) };
  answers.listCampaigns = () => ({ body: { status: "ok", campaigns: [campaigns[7], camp({ id: 10, subject: "Spring news", status: "draft" }), camp({ id: 11, subject: "", status: "draft" })] } });
  answers.getCampaign = (b) => campaigns[b.id] ? { body: { status: "ok", campaign: campaigns[b.id] } } : { status: 404, body: { status: "error", message: "That campaign isn't here." } };
  await go("campaigns", () => !!q("#cmpList tr[data-cmp-row]"));
  { const links = qa("#cmpList tr[data-cmp-row] a.cust-link");
    ok("the list: each campaign links to #campaigns/<id>, by its name, else its subject, else “Untitled campaign”",
      same(links.map(a => a.getAttribute("href")), ["#campaigns/7", "#campaigns/10", "#campaigns/11"]) && same(links.map(text), ["Example Club spring", "Spring news", "Untitled campaign"])); }
  click(q("#cmpNew"));
  ok("+ New campaign goes to #campaigns/new", hashNow() === "campaigns/new");
  await wait(() => !!q("#cmpEd")); await idle();
  await go("campaigns", () => !!q("#cmpList tr[data-cmp-row]"));
  click(q("#cmpList tr[data-cmp-row] td:last-child"));
  ok("a click on a campaign's row goes to #campaigns/7", hashNow() === "campaigns/7");
  await wait(() => !!q("#cmpEd")); await idle();
  await go("campaigns/8", () => !!q("#cmpStatus"));
  ok("a canceled campaign opens where it stands, at #campaigns/8, with Copy and Delete", hashNow() === "campaigns/8" && /Example School District fall/.test(text(q("#cmpStatus h2"))) && !!q("#cmpCopy") && !!q("#cmpDelete"));
  scripted = [{ action: "copyCampaign", status: 500, body: { status: "error", message: "Copies are resting." } }];
  reset(); click(q("#cmpCopy")); await wait(() => toasts.length > 0); await idle();
  ok("Copy refused by the server: its message, and the page stays at #campaigns/8", lastToast().m === "Couldn't copy the campaign: Copies are resting." && lastToast().err && hashNow() === "campaigns/8" && !!q("#cmpStatus"));
  scripted = [{ action: "deleteCampaign", status: 500, body: { status: "error", message: "Deleting is resting." } }];
  reset(); click(q("#cmpDelete")); await wait(() => toasts.length > 0); await idle();
  ok("Delete refused by the server (after the question): its message, and the page stays at #campaigns/8", confirms.length === 1 && lastToast().m === "Couldn't delete the campaign: Deleting is resting." && lastToast().err && hashNow() === "campaigns/8");
  answers.copyCampaign = () => ({ body: { status: "ok", campaign: { id: 9 } } });
  reset(); click(q("#cmpCopy")); await wait(() => !!q("#cmpEd")); await idle();
  ok("Copy to a new campaign: “Copied. It's a new draft.”, and the copy opens in the editor at #campaigns/9",
    toasts.some(t => t.m === "Copied. It's a new draft.") && hashNow() === "campaigns/9" && q("#cmpName").value === "Copy of fall");
  await go("campaigns/8", () => !!q("#cmpStatus"));
  answers.deleteCampaign = () => ({ body: { status: "ok" } });
  reset(); click(q("#cmpDelete")); await wait(() => of("deleteCampaign").length === 1); await idle();
  ok("Delete (asked first): “Campaign deleted.”, and back to #campaigns", confirms.length === 1 && /Delete this campaign\?/.test(confirms[0]) && toasts.some(t => t.m === "Campaign deleted.") && hashNow() === "campaigns");
  await wait(() => !!q("#cmpList")); await idle();

  // ==============================================================================================================
  console.log("\n=== Profit per job with the Time clock on ===");
  // ==============================================================================================================
  answers.getProfitReport = () => ({ body: { status: "ok", report: { rows: [{ orderId: "CLUB-1001", orgId: "club", customerName: "Pat Example", saleDate: "2026-01-05",
    revenueCents: 2000, costCents: 500, profitCents: 1500, marginPct: 75, costs: { blanksCents: 500, laborCents: 0 } }], totals: { orders: 1, revenueCents: 2000, costCents: 500, profitCents: 1500 } } } });
  await go("profit", () => !!q("#srProfitPage [data-sr-toggle]"));
  const note = text(qa("#srProfitPage > .cust-note").pop());
  ok("the page's note says what labor is (the time recorded on each job at each person's rate), not that it waits for the Time clock",
    note.includes("Labor is the time staff recorded on each job (the Run order's Start to Done or Mark made) at each person's hourly rate.") && !note.includes("Labor is counted when the Time clock is on."));
  click(q("#srProfitPage [data-sr-toggle='0']")); await idle();
  { const parts = qa("#srProfitPage .sr-parts > div").map(x => [...x.children].map(text));
    ok("a job with no labor recorded: its cost parts show Blanks and “Labor none recorded”", same(parts, [["Blanks", w.adminMoney_(5)], ["Labor", "none recorded"]])); }

  finished = true;
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); ok("the test ran without an exception", false); finished = true; process.exit(1); });
