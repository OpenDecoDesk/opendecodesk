process.env.TZ = "UTC";
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");

// Phase 9's shop-floor admin pages (migrations/0122), run in jsdom with the real orders.js / db.js / capacity.js on
// sql.js behind fetch:
//   the menu, the routes and lazy loaders, the feature switches and who may open each page;
//   Production → Capacity calendar (public/admin-capacity.js): the week picker, Include unpaid orders, the grid of
//   booked / available chunks with over-booked, off, past, today and changed days, the jobs in plan order (late,
//   can't place, rush, unpaid), the warnings, the Availability panel (people and machines, their hours, what they're
//   linked to), adding, changing and removing them, one day's exception, and the read-only view;
//   Inventory → Supplies (public/admin-supplies.js): the list and its totals, Low, costs only with costs.view, New and
//   Edit, Receive, Count, Adjust, the history with Void and Older, and the "How supplies are used" rules;
//   Settings → Timesheets (public/admin-timeclock.js): the dates and person, each person's days, every entry with its
//   Check, Running and Void marks, Edit and Void, the CSV, costs only with costs.view;
//   and in admin.js: the menu bar's Clock in button, Global settings → Scheduling, a machine's speed and heads, and a
//   user's hourly rate.
// Invented shops, people and machines only. "Today" on the page is fixed at Wednesday 2026-12-02 and the business is in
// America/Chicago on both sides; time entries sit at the day edges (23:30 Chicago is the next day in UTC). The capacity
// plan the page draws is answered by the test (the planner itself is test422's and others'), except one real answer
// whose figures don't depend on the date.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
globalThis.__f428 = {};
globalThis.__role428 = "admin";
const L = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[globalThis.__role428] || null, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do that here.' }, 403);\n" +
  "const adminActor = () => 'owner@example.test';\n" + roles.adminAs({ roleFrom: "globalThis.__role428" }) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  strip(read("functions/_lib/capacity.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { club: 'club' }, orgs: {}, features: globalThis.__f428 });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false;\n" +
  "const sendInvoiceEmail = async () => false, sendEstimateEmail = async () => false, sendGiftCardEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const setMarketingChoice = async () => ({});\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/quickbooks.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost };")();
// Equal as data: objects compared whatever order their keys were written in.
const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const sorted = (o) => JSON.stringify(Object.keys(o || {}).sort().map(k => [k, o[k]]));
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 500) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const TODAY = "2026-12-02";   // a Wednesday
const WEEK = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"];
const gate = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const call = async (body) => {
    const waits = [];
    const res = await L.post({ env: { DB: d1, DESIGNS: {} }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const must = async (body) => { const r = await call(body); if (r.status !== 200) throw new Error("seed " + body.action + ": " + JSON.stringify(r.body)); return r.body; };
  const T0 = "2026-11-01T12:00:00.000Z";
  d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"America/Chicago","country":"US"}');
    INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','${T0}','${T0}',1);
    INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (1,'owner@example.test','Owner Example','admin','${T0}','${T0}');
    INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (5,'pat@example.com','Pat <Example>','production','${T0}','${T0}',1800);
    INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (6,'sam@example.com','Sam Example','staff','${T0}','${T0}');
    INSERT INTO machines (id, name, needleCount, ipAddress, embDir, createdAt, updatedAt) VALUES (1,'Machine A',15,'','/EMB','${T0}','${T0}');
    INSERT INTO capacity_resources (id, kind, name, userId, machineId, decorationTypes, weekJson, active, sortOrder, createdAt) VALUES
      (1,'person','Pat',5,NULL,'[]','{"mon":480,"tue":480,"wed":450,"thu":480,"fri":480}',1,0,'${T0}'),
      (2,'machine','Machine A',NULL,1,'["embroidery"]','{"mon":480,"tue":480,"wed":480,"thu":480,"fri":240}',1,0,'${T0}'),
      (3,'person','Sam <b>Example</b>',NULL,NULL,'[]','{}',1,1,'${T0}'),
      (4,'machine','Press 1',NULL,NULL,'[]','{"sat":300}',1,1,'${T0}'),
      (5,'person','Old Hand',NULL,NULL,'[]','{"mon":480}',0,0,'${T0}'),
      (6,'machine','Heat Press',NULL,NULL,'["sublimation"]','{"mon":60}',1,2,'${T0}');`);

  // ---- The page ---------------------------------------------------------------------------------------------------
  const adminJs = read("public/admin.js");
  const pages = { "admin-capacity.js": read("public/admin-capacity.js"), "admin-supplies.js": read("public/admin-supplies.js"), "admin-timeclock.js": read("public/admin-timeclock.js") };
  const sent = [], toasts = [], served = [], usersSent = [], csvs = [], opened = [];
  let scripted = [];           // [{ action, status, body, throws, empty, gate }]: the next request for that action gets this
  const answers = {};          // action → (body) => { status?, body } | undefined: every request for it, while set
  let failScript = null, scriptGate = null;
  let usersRefuse = false;
  const USERS = [
    { id: 1, name: "Owner Example", email: "owner@example.test", role: "admin", status: "active", passwordUsable: true },
    { id: 5, name: "Pat <Example>", email: "pat@example.com", role: "production", status: "active", passwordUsable: true, hourlyRateCents: 1800 },
    { id: 6, name: "Sam Example", email: "sam@example.com", role: "staff", status: "active", passwordUsable: true, hourlyRateCents: null },
    { id: 7, name: "Lee Gone", email: "lee@example.com", role: "production", status: "disabled", passwordUsable: true },
  ];
  const ROLE_LIST = [{ key: "admin", name: "Admin", rank: 40 }, { key: "manager", name: "Manager", rank: 30 }, { key: "staff", name: "Back office", rank: 20 }, { key: "production", name: "Production", rank: 10 }];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  class Loader extends ResourceLoader {
    fetch(url) {
      served.push(String(url));
      const name = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1];
      if (name && name === failScript) return Promise.reject(new Error("offline"));
      if (scriptGate && name === scriptGate.name) { const g = scriptGate.gate; scriptGate = null; return g.then(() => Buffer.from(pages[name])); }
      if (pages[name]) return Promise.resolve(Buffer.from(pages[name]));
      if (name === "admin.js") return Promise.resolve(Buffer.from(adminJs));
      return Promise.resolve(Buffer.from(""));
    }
  }
  const vc = new VirtualConsole();
  vc.sendTo(console, { omitJSDOMErrors: true });
  vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  let inflight = 0;
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.scrollTo = () => {};
      win.URL.createObjectURL = () => "blob:x";
      win.URL.revokeObjectURL = () => {};
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (u.includes("/api/admin-users")) {
          usersSent.push(JSON.parse(JSON.stringify(b)));
          if (usersRefuse) return reply(403, { status: "error", message: "Your role can't do that here." });
          if (b.action === "list") return reply(200, { status: "ok", users: JSON.parse(JSON.stringify(USERS)), me: 1 });
          if (b.action === "listRoles") return reply(200, { status: "ok", roles: ROLE_LIST, myRank: 40, myRole: "admin" });
          return reply(200, { status: "ok" });
        }
        if (!u.includes("/api/orders")) return reply(404, { status: "error", message: "not here" });
        sent.push(JSON.parse(JSON.stringify(b))); inflight++;
        try {
          const i = scripted.findIndex(s => s.action === b.action);
          if (i >= 0) { const s = scripted.splice(i, 1)[0]; if (s.gate) await s.gate; if (s.empty) throw new Error(""); if (s.throws) throw new Error(s.throws); return reply(s.status || 200, s.body); }
          if (answers[b.action]) { const a = answers[b.action](b); if (a) return reply(a.status || 200, a.body); }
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
  w.openOrderFromDashboard_ = (...a) => { opened.push(a); };
  w.downloadCsv_ = (name, rows, cols) => { csvs.push({ name, rows: JSON.parse(JSON.stringify(rows)), cols: JSON.parse(JSON.stringify(cols)) }); };
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const id = (s) => d.getElementById(s);
  const app = id("app");
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  // A cell's words, its pieces kept apart ("3 chunks" and "45 min" in two lines read "3 chunks 45 min").
  const words = (el) => { if (!el) return ""; const out = [], tw = d.createTreeWalker(el, 4); while (tw.nextNode()) out.push(tw.currentNode.nodeValue); return out.join(" ").replace(/\s+/g, " ").trim(); };
  const idle = async () => { for (let calm = 0, i = 0; calm < 4 && i < 600; i++) { await pause(10); calm = inflight === 0 ? calm + 1 : 0; } };
  const of = (action) => sent.filter(b => b.action === action).map(b => { const c = Object.assign({}, b); delete c.key; delete c.listHeld; delete c.listVersion; if (["receiveSupply", "adjustSupply"].includes(action) && /^[\w-]{8,64}$/.test(c.requestId)) delete c.requestId; return c; });
  const reset = () => { sent.length = 0; toasts.length = 0; usersSent.length = 0; csvs.length = 0; opened.length = 0; };
  const lastToast = () => toasts[toasts.length - 1] || { m: "", err: false };
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const typeIn = (el, v) => { el.value = v; fire(el, "input"); };
  const choose = (el, v) => { el.value = v; fire(el, "change"); };
  const tick = (el, v) => { el.checked = v; fire(el, "change"); };
  const levelsOf = (role) => roles.effectivePermissions(roles.DEFAULT_ROLES[role]);
  const asRoles = (pageRole, serverRole) => { globalThis.__role428 = serverRole || pageRole; w.eval(roles.asRole(pageRole, { id: 1, name: "Tester", email: "tester@example.test" })); };
  const signInWith = (perms, serverRole) => { globalThis.__role428 = serverRole || "admin"; w.eval(`adminMe = { id: 1, role: "custom", roleName: "Front desk" }; adminPerms = ${JSON.stringify(perms)}; adminAreas = ${JSON.stringify(roles.PERMISSION_AREAS)};`); };
  const withLevels = (role, changes) => Object.assign({}, levelsOf(role), changes);
  const modal = () => { const all = qa(".admin-modal"); return all[all.length - 1] || null; };
  const closeModals = () => qa(".admin-modal").forEach(m => m.remove());
  const mq = (s) => modal() && modal().querySelector(s);
  const modalTitle = () => text(mq("[data-dialog-title]"));
  const confirmBox = () => q(".confirm-modal");
  const answer = async (yes) => {
    await wait(() => !!confirmBox()); const box = confirmBox();
    const msg = box.dataset.message || text(box);
    box.querySelector(yes ? "#cmOk" : "#cmCancel").click(); await pause(30);
    return msg;
  };
  const hashNow = () => w.location.hash.replace(/^#\/?/, "");
  const fetched = (name) => served.filter(u => u.endsWith("/" + name)).length;
  const features = (f) => { globalThis.__f428 = Object.assign({}, f); w.applyFeatures_(Object.assign({}, f)); };
  const navItems = (label) => { const g = w.adminNavGroups_().find(x => x.label === label); return g ? g.items.filter(Array.isArray).map(it => it[0]) : []; };
  asRoles("admin");
  features({ timeClock: true });
  w.renderAdminNav();

  // ==============================================================================================================
  console.log("=== The menu, the switches and who may open the three pages ===");
  // ==============================================================================================================
  const groups = w.eval("ADMIN_NAV_GROUPS");
  const itemsOf = (label) => groups.find(g => g.label === label).items.filter(Array.isArray);
  ok("Production has “Capacity calendar” (#capacity), last after Abort reasons", same(itemsOf("Production").slice(-2), [["abortreasons", "Abort reasons"], ["capacity", "Capacity calendar"]]));
  ok("Inventory has “Supplies” (#supplies) after Transfers", same(itemsOf("Inventory").slice(-2), [["transfers", "Transfers"], ["supplies", "Supplies"]]));
  ok("Settings has “Timesheets” (#timesheets) right after Users", same(itemsOf("Settings").slice(5, 7), [["users", "Users"], ["timesheets", "Timesheets"]]));
  ok("the pages follow the switches Scheduling and capacity, Supplies stock and Time clock",
    w.adminPageFeature_("capacity") === "scheduling" && w.adminPageFeature_("#supplies") === "supplies" && w.adminPageFeature_("timesheets/x") === "timeClock" &&
    w.eval("FEATURE_LABELS_.scheduling") === "Scheduling and capacity" && w.eval("FEATURE_LABELS_.supplies") === "Supplies stock" && w.eval("FEATURE_LABELS_.timeClock") === "Time clock");
  ok("an admin with the Time clock on sees all three in the menu", navItems("Production").includes("capacity") && navItems("Inventory").includes("supplies") && navItems("Settings").includes("timesheets"));
  ok("(the built-in roles) Capacity calendar: Admin and Manager full, Back office and Production read",
    ["admin", "manager"].every(r => levelsOf(r)["scheduling.plan"] === "full") && ["staff", "production"].every(r => levelsOf(r)["scheduling.plan"] === "read"));
  ok("(the built-in roles) Supplies: Admin and Manager full, Back office and Production edit; Timesheets: Admin and Manager full, the others none",
    ["admin", "manager"].every(r => levelsOf(r)["supplies.stock"] === "full" && levelsOf(r)["time.manage"] === "full") &&
    ["staff", "production"].every(r => levelsOf(r)["supplies.stock"] === "edit" && levelsOf(r)["time.manage"] === "none"));
  for (const [role, label] of [["manager", "Manager"], ["staff", "Back office"], ["production", "Production"]]) {
    asRoles(role);
    const ts = role === "manager";
    ok(`${label} may open the Capacity calendar and Supplies${ts ? " and Timesheets" : ", not Timesheets"}`,
      w.adminCanOpen_("capacity") === true && w.adminCanOpen_("supplies") === true && w.adminCanOpen_("timesheets") === ts && navItems("Settings").includes("timesheets") === ts);
  }
  signInWith(withLevels("admin", { "scheduling.plan": "none", "supplies.stock": "none", "time.manage": "none" }));
  ok("None on each: the three are out of the menu and can't be opened by their address",
    !w.adminCanOpen_("capacity") && !w.adminCanOpen_("supplies") && !w.adminCanOpen_("timesheets") && !navItems("Production").includes("capacity") && !navItems("Inventory").includes("supplies"));
  signInWith(withLevels("production", { "time.manage": "read" }));
  ok("Read on Timesheets alone is enough to open it", w.adminCanOpen_("timesheets") === true);
  asRoles("admin");
  features({ scheduling: false, supplies: false, timeClock: true });
  ok("Scheduling switched off takes the Capacity calendar out of the menu; Supplies stock off takes Supplies out", !navItems("Production").includes("capacity") && !navItems("Inventory").includes("supplies") && w.adminPageOn_("capacity") === false);
  features({ timeClock: false });
  ok("the Time clock off takes Timesheets out", !navItems("Settings").includes("timesheets") && w.timeClockOn_() === false);
  features({ timeClock: "yes" }); ok("the Time clock counts as on only when it is exactly true", w.timeClockOn_() === false);
  features({}); ok("…and is off when the catalog never sent it", w.timeClockOn_() === false);
  features({ timeClock: true }); ok("…on when true", w.timeClockOn_() === true);

  // ==============================================================================================================
  console.log("\n=== The routes and the lazy loaders ===");
  // ==============================================================================================================
  ok("no page script is loaded before its page is opened", fetched("admin-capacity.js") === 0 && fetched("admin-supplies.js") === 0 && fetched("admin-timeclock.js") === 0 && typeof w.renderCapacity === "undefined");
  { let err = ""; try { await w.ensureFloorPage_("nope"); } catch (e) { err = e.message; } ok("the loader refuses a page it doesn't know: “No such page”", err === "No such page"); }
  failScript = "admin-supplies.js";
  reset(); w.location.hash = "#supplies";
  await wait(() => /Couldn't load the Supplies page/.test(text(app)));
  ok("a Supplies script that can't be fetched: “Couldn't load the Supplies page. Check your connection and reload the page.”",
    /Couldn't load the Supplies page\. Check your connection and reload the page\./.test(text(app)) && /Supplies \(Admin\)$/.test(d.title) && !q("script[src='/admin-supplies.js']"));
  failScript = null;
  w.location.hash = "#home"; await idle();
  reset(); w.location.hash = "#supplies";
  await wait(() => !!id("supPage")); await idle();
  ok("opened again it is fetched again (the failed try isn't kept) and the page is drawn", fetched("admin-supplies.js") === 2 && !!id("supPage") && /Supplies \(Admin\)$/.test(d.title));
  w.location.hash = "#home"; await idle();
  reset(); w.location.hash = "#supplies"; await wait(() => !!id("supPage")); await idle();
  ok("a third visit uses the script already there", fetched("admin-supplies.js") === 2);
  { const g = gate(); scriptGate = { name: "admin-capacity.js", gate: g.p };
    reset(); w.location.hash = "#capacity"; await pause(40);
    w.location.hash = "#home"; await idle();
    g.open(); await pause(60); await idle();
    ok("leaving before the Capacity calendar script arrives: the page isn't drawn over the one now open", typeof w.renderCapacity === "function" && !id("capPage") && of("getCapacityPlan").length === 0); }
  reset(); w.location.hash = "#capacity"; await wait(() => !!id("capPage")); await idle();
  ok("#capacity draws the Capacity calendar", !!id("capPage") && /Capacity calendar \(Admin\)$/.test(d.title) && of("getCapacityPlan").length === 1 && of("listCapacityResources").length === 1);
  reset(); w.location.hash = "#timesheets"; await wait(() => !!id("tsPage")); await idle();
  ok("#timesheets draws Timesheets", !!id("tsPage") && /Timesheets \(Admin\)$/.test(d.title) && fetched("admin-timeclock.js") === 1);
  features({ timeClock: false });
  w.location.hash = "#home"; await idle();
  reset(); w.location.hash = "#timesheets"; await idle();
  ok("Timesheets with the Time clock switched off says so instead (no timesheet asked for)", !id("tsPage") && /Time clock/.test(text(app)) && of("getTimesheet").length === 0);
  features({ timeClock: true });
  asRoles("staff");
  w.location.hash = "#home"; await idle();
  reset(); w.location.hash = "#timesheets"; await idle();
  ok("Back office is told its role can't open Timesheets", !id("tsPage") && of("getTimesheet").length === 0);
  asRoles("admin");
  w.location.hash = "#home"; await idle();

  // ==============================================================================================================
  console.log("\n=== Capacity calendar: the grid ===");
  // ==============================================================================================================
  const res = (rid, kind, name, byDay) => ({ id: rid, kind, name, byDay });
  const cellsOf = (by) => Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { availableChunks: v[0], bookedChunks: v[1] }]));
  const JOBS = [
    { orderId: "CLUB-1", orgId: "club", placedAt: "2026-11-20T15:00:00.000Z", customerName: "Pat <Example>", productName: "Club <Tee>", type: "embroidery", qty: 12, peopleChunks: 3, machineChunks: 5,
      plannedDays: ["2026-11-30", "2026-12-01"], finishDay: "2026-12-01", dueDate: "2026-12-04", rush: true, cleared: true },
    { orderId: "CLUB-2", orgId: "club", customerName: "", productName: "Club Mug", type: "screenprint", qty: 1, peopleChunks: 1, machineChunks: 0, plannedDays: ["2026-12-02"], finishDay: "2026-12-02", dueDate: null, cleared: false },
    { orderId: "CLUB-3", orgId: "club", customerName: "Example School District", productName: "Club Cap", type: "dtg", qty: 4, peopleChunks: 2, machineChunks: 2, plannedDays: ["2026-12-14"], finishDay: "2026-12-14", dueDate: "2026-12-10", late: true },
    { orderId: "CLUB-4", orgId: "club", customerName: "Example Club", productName: "Club Bag", type: "vinyl", qty: 2, peopleChunks: 1, machineChunks: 0, plannedDays: [], unplaceable: true, reason: "No machine set up for <Vinyl>" },
    { orderId: "CLUB-5", orgId: "club", customerName: "Example Club", productName: "Club Scarf", type: "dtf", qty: 3, peopleChunks: 1, machineChunks: 1, plannedDays: ["2026-12-15"], finishDay: "2026-12-15", dueDate: "2026-12-20", reason: "not shown" },
  ];
  const plan1 = (extra) => Object.assign({ status: "ok", today: TODAY, startDay: WEEK[0], weeks: 1, includeUnpaid: false, days: WEEK.slice(0, 6), chunkMinutes: 15, settings: { chunkMinutes: 15 },
    resources: [
      res(2, "machine", "Machine A", cellsOf({ "2026-11-30": [32, 32], "2026-12-01": [32, 0], "2026-12-02": [0, 3], "2026-12-03": [32, 8], "2026-12-04": [16, 4], "2026-12-05": [0, 0], "2026-12-06": [0, 0] })),
      res(1, "person", "Pat", cellsOf({ "2026-11-30": [32, 10], "2026-12-01": [32, 40], "2026-12-02": [30, 0], "2026-12-03": [16, 8], "2026-12-04": [32, 0], "2026-12-05": [0, 0] })),
    ],
    exceptions: [{ resourceId: 1, day: "2026-12-03", minutes: 240, note: "<i>Training</i>" }, { resourceId: 2, day: "2026-12-04", minutes: 0, note: "" }],
    warnings: ["No machine set up for Screen print", "<script>x</script>", "", null], jobs: JSON.parse(JSON.stringify(JOBS)) }, extra || {});
  let planNow = plan1;
  answers.getCapacityPlan = (b) => ({ body: planNow(b) });
  const capPage = () => id("capPage");
  const openCap = async () => { reset(); closeModals(); await w.renderCapacity(app); await idle(); };
  await openCap();
  const gridRows = () => qa("#capGrid tbody tr");
  const cellAt = (row, col) => gridRows()[row] && gridRows()[row].querySelectorAll("td")[col + 1];
  ok("the page asks for this week's plan: from Monday Nov 30, one week, unpaid orders left out",
    same(of("getCapacityPlan"), [{ action: "getCapacityPlan", startDay: "2026-11-30", weeks: 1, includeUnpaid: false }]));
  ok("the week reads “Nov 30 – Dec 6, 2026” between ← and →, with This week", text(id("capWeekLabel")) === "Nov 30 – Dec 6, 2026" &&
    qa("[data-cap-week]").map(b => b.dataset.capWeek + "=" + (b.getAttribute("aria-label") || text(b))).join(",") === "-7=Previous week,7=Next week,0=This week");
  ok("the chunk is explained: “1 chunk = 15 min. Every job is rounded up to whole chunks — people time and machine time separately.”",
    /^1 chunk = 15 min\. Every job is rounded up to whole chunks — people time and machine time separately\. Each cell is booked \/ available chunks for that day\.$/.test(text(id("capChunk"))));
  ok("the warnings are listed as text, blank ones left out", qa("#capWarnings div").map(text).join("|") === "No machine set up for Screen print|<script>x</script>" && !q("#capWarnings script"));
  ok("people come before machines, whatever order the server sent", gridRows().map(r => words(r.querySelector(".cap-rname"))).join("|") === "Pat Person|Machine A Machine");
  ok("the days run Monday to Sunday with their dates, today (Wednesday) marked",
    qa("#capGrid thead th.cap-dayh").map(words).join("|") === "Mon Nov 30|Tue Dec 1|Wed Dec 2|Thu Dec 3|Fri Dec 4|Sat Dec 5|Sun Dec 6" &&
    qa("#capGrid thead th.cap-today").length === 1 && words(q("#capGrid thead th.cap-today")) === "Wed Dec 2");
  ok("a cell is booked / available: Pat on Monday “10 / 32”, its bar 31% full, marked past", text(cellAt(0, 0).querySelector(".cap-n")) === "10 / 32" && cellAt(0, 0).querySelector(".cap-bar-i").style.width === "31%" && cellAt(0, 0).classList.contains("cap-past"));
  ok("booked past what is available is red: Pat on Tuesday “40 / 32”, its bar full", cellAt(0, 1).classList.contains("cap-over") && text(cellAt(0, 1).querySelector(".cap-n")) === "40 / 32" && cellAt(0, 1).querySelector(".cap-bar-i").style.width === "100%");
  ok("booked exactly what is available isn't over-booked: Machine A on Monday “32 / 32”", text(cellAt(1, 0).querySelector(".cap-n")) === "32 / 32" && !cellAt(1, 0).classList.contains("cap-over") && cellAt(1, 0).querySelector(".cap-bar-i").style.width === "100%");
  ok("today and later aren't marked past", !cellAt(0, 2).classList.contains("cap-past") && !cellAt(0, 3).classList.contains("cap-past"));
  ok("work booked on a day with nothing available is over-booked too: Machine A on Wednesday “3 / 0”, the bar full", cellAt(1, 2).classList.contains("cap-over") && text(cellAt(1, 2).querySelector(".cap-n")) === "3 / 0" && cellAt(1, 2).querySelector(".cap-bar-i").style.width === "100%");
  ok("a day with nothing available or booked reads “off”, with no bar", text(cellAt(0, 5)) === "off" && cellAt(0, 5).classList.contains("cap-off") && !cellAt(0, 5).querySelector(".cap-bar-o"));
  ok("a day outside the plan's days (or missing for that row) is a dot", text(cellAt(0, 6)) === "·" && cellAt(0, 6).classList.contains("cap-cell-none") && text(cellAt(1, 6)) === "·");
  ok("a changed day is marked with its note, as text", cellAt(0, 3).classList.contains("cap-ex") && text(cellAt(0, 3).querySelector(".cap-ex-note")) === "<i>Training</i>" && !cellAt(0, 3).querySelector("i"));
  ok("…and a change with no note says “Changed”", text(cellAt(1, 4).querySelector(".cap-ex-note")) === "Changed");
  ok("every day can be clicked to change it (the dots too), with a title", qa("#capGrid td[data-cap-cell]").length === 14 && cellAt(0, 6).dataset.capCell === "1" && cellAt(0, 6).dataset.day === "2026-12-06" && cellAt(0, 0).title === "Change this day's hours");
  ok("a note under the grid says what red means", /Red: booked past what is available that day\. A job that doesn't fit is moved on to later days\./.test(text(id("capGrid"))));

  console.log("\n=== Capacity calendar: the jobs ===");
  const jobRows = () => qa("#capJobs tbody tr");
  const jobCells = (i) => [...jobRows()[i].querySelectorAll("td")].map(words);
  ok("this week's jobs and any late or unplaceable one are listed: “4 jobs this week (with any late or unplaceable), of 5 in the plan.”",
    text(q("#capJobs .cap-jobs-head .cust-note")) === "4 jobs this week (with any late or unplaceable), of 5 in the plan." && jobRows().length === 4 && text(id("capShowAll")) === "Show every job");
  ok("a job's row: order, customer and product as text, the type's label, quantity",
    same(jobCells(0).slice(0, 5), ["CLUB-1", "Pat <Example>", "Club <Tee>", "Embroidery", "12"]) && !jobRows()[0].querySelector("td:nth-child(3) tee"));
  ok("…people and machine time as chunks and minutes (3 chunks, 45 min; 5 chunks, 1 h 15 min)", jobCells(0)[5] === "3 chunks 45 min" && jobCells(0)[6] === "5 chunks 1 h 15 min");
  ok("…the planned days with the finish day, the due date, and Rush", jobCells(0)[7] === "Nov 30 – Dec 1 done Dec 1" && jobCells(0)[8] === "12/4/2026" && jobCells(0)[9] === "Rush");
  ok("one chunk is “1 chunk, 15 min”; no machine time is a dash; one planned day is that day; no due date a dash; an unpaid order is tagged",
    jobCells(1)[5] === "1 chunk 15 min" && jobCells(1)[6] === "—" && jobCells(1)[7] === "Dec 2 done Dec 2" && jobCells(1)[8] === "—" && jobCells(1)[9] === "Unpaid" && jobCells(1)[1] === "—" && jobCells(1)[3] === "Screen print");
  ok("a late job is flagged LATE and its row marked", jobCells(2)[9] === "LATE" && jobRows()[2].classList.contains("cap-late") && jobCells(2)[3] === "DTG");
  ok("one that can't be placed says so with the reason, as text; no planned days is a dash",
    jobCells(3)[9] === "Can't place No machine set up for <Vinyl>" && jobCells(3)[7] === "—" && jobRows()[3].classList.contains("cap-late"));
  reset(); q("#capJobs [data-cap-open='0']").click(); await pause(10);
  ok("the order number opens the order in its shop's orders", same(opened, [["club", "CLUB-1", "2026-11-20T15:00:00.000Z"]]) && q("#capJobs [data-cap-open='0']").title === "Open this order in its shop's orders");
  reset(); id("capShowAll").click(); await pause(10);
  ok("Show every job lists all five (a reason shows only for one that can't be placed)", text(q("#capJobs .cap-jobs-head .cust-note")) === "All 5 jobs in the plan." && jobRows().length === 5 &&
    text(id("capShowAll")) === "Only this week" && jobCells(4)[9] === "" && of("getCapacityPlan").length === 0);
  id("capShowAll").click(); await pause(10);
  ok("Only this week goes back", jobRows().length === 4);
  signInWith(withLevels("admin", Object.fromEntries(roles.PERMISSION_AREAS.flatMap(m => m.items).find(it => it.hash === "orders").fns.map(([fn]) => [fn, "none"]))));
  ok("(a role that can't open Orders)", w.adminCanOpen_("orders") === false);
  await openCap();
  ok("…sees the order number as plain text, not a button", !q("#capJobs [data-cap-open]") && text(q("#capJobs tbody .mono")) === "CLUB-1");
  asRoles("admin");

  console.log("\n=== Capacity calendar: weeks, unpaid orders, odd answers ===");
  await openCap();
  reset(); q("[data-cap-week='7']").click(); await idle();
  ok("→ asks for the next week and relabels it", of("getCapacityPlan")[0].startDay === "2026-12-07" && text(id("capWeekLabel")) === "Dec 7 – Dec 13, 2026" && words(q("#capGrid thead th.cap-dayh")) === "Mon Dec 7");
  ok("…a week with nothing of its own lists only the late and unplaceable ones", jobRows().length === 2);
  q("[data-cap-week='-7']").click(); await idle(); q("[data-cap-week='-7']").click(); await idle();
  ok("← twice goes back a week before this one", of("getCapacityPlan").pop().startDay === "2026-11-23" && text(id("capWeekLabel")) === "Nov 23 – Nov 29, 2026");
  q("[data-cap-week='0']").click(); await idle();
  ok("This week comes back to Monday Nov 30", of("getCapacityPlan").pop().startDay === "2026-11-30");
  q("[data-cap-week='7']").click(); await idle();
  await openCap();
  ok("the week is kept while the admin is open: drawn again, the page asks for the week it was showing", of("getCapacityPlan")[0].startDay === "2026-12-07");
  q("[data-cap-week='0']").click(); await idle();
  reset(); tick(id("capUnpaid"), true); await idle();
  ok("Include unpaid orders asks again with includeUnpaid", same(of("getCapacityPlan").map(b => b.includeUnpaid), [true]));
  await openCap();
  ok("…and stays ticked when the page is drawn again", id("capUnpaid").checked && of("getCapacityPlan")[0].includeUnpaid === true);
  planNow = () => plan1({ resources: [], jobs: [] });
  await openCap();
  ok("no open work: “No open work to plan.” (unpaid orders already included)", text(id("capJobs")) === "No open work to plan.");
  tick(id("capUnpaid"), false); await idle();
  ok("…with unpaid orders left out it says how to add them", text(id("capJobs")) === "No open work to plan (unpaid orders are left out — tick Include unpaid orders to add them).");
  ok("nobody set up: “No people or machines are set up yet” and where to add them", /^No people or machines are set up yet, so nothing can be planned\. Add them under Availability below, with their usual hours\.$/.test(text(id("capGrid"))));
  planNow = () => plan1({ jobs: [JOBS[4]] });
  await openCap();
  ok("jobs in the plan but none this week: “Nothing is planned in this week.”", /Nothing is planned in this week\.$/.test(text(id("capJobs"))) && /^0 jobs this week/.test(text(id("capJobs"))));
  planNow = () => plan1({ settings: { chunkMinutes: 20 } });
  await openCap();
  ok("a 20-minute chunk: the note and the minutes follow (3 chunks are 1 h)", /^1 chunk = 20 min\./.test(text(id("capChunk"))) && jobCells(0)[5] === "3 chunks 1 h");
  planNow = () => plan1({ settings: { chunkMinutes: 25 }, chunkMinutes: 10 });
  await openCap();
  ok("a chunk size that isn't 10, 15 or 20 is taken as 15", /^1 chunk = 15 min\./.test(text(id("capChunk"))));
  planNow = () => { const p = plan1({ chunkMinutes: 10 }); delete p.settings; return p; };
  await openCap();
  ok("with no settings in the answer, the plan's own chunk is used", /^1 chunk = 10 min\./.test(text(id("capChunk"))));
  planNow = () => { const p = plan1(); const inner = Object.assign({}, p); delete inner.settings; delete inner.exceptions; delete inner.status; return { status: "ok", plan: inner, settings: { chunkMinutes: 20 }, exceptions: p.exceptions }; };
  await openCap();
  ok("a plan nested under “plan” is read too, its settings and exceptions taken from the top", /^1 chunk = 20 min\./.test(text(id("capChunk"))) && cellAt(0, 3).classList.contains("cap-ex") && jobRows().length === 4);
  planNow = () => ({ status: "ok", warnings: "not a list", resources: "nope", jobs: {} });
  await openCap();
  ok("an answer with nothing readable draws the empty grid and no jobs, without failing", /No people or machines are set up yet/.test(text(id("capGrid"))) && /^No open work to plan/.test(text(id("capJobs"))) && text(id("capWarnings")) === "");
  planNow = plan1;
  scripted = [{ action: "getCapacityPlan", status: 500, body: { status: "error", message: "Plan <down>" } }];
  await openCap();
  ok("a plan the server can't give: its message in the grid's place, as text, and no jobs", text(q("#capGrid .cust-err")) === "Plan <down>" && q("#capGrid .cust-err").getAttribute("role") === "alert" && text(id("capJobs")) === "");
  scripted = [{ action: "getCapacityPlan", empty: true }];
  await openCap();
  ok("…with no message: “Couldn't load the plan.”", text(q("#capGrid .cust-err")) === "Couldn't load the plan.");
  scripted = [{ action: "listCapacityResources", status: 500, body: { status: "error", message: "List <down>" } }];
  await openCap();
  ok("the people and machines the server can't list: the message in the Availability panel", text(q("#capResources .cust-err")) === "List <down>");
  scripted = [{ action: "listCapacityResources", empty: true }];
  await openCap();
  ok("…with no message: “Couldn't load the people and machines.”", text(q("#capResources .cust-err")) === "Couldn't load the people and machines.");
  { const g = gate();
    await openCap();
    scripted = [{ action: "getCapacityPlan", gate: g.p, body: plan1({ warnings: ["Old answer"] }) }];
    q("[data-cap-week='7']").click(); await pause(30);
    planNow = () => plan1({ warnings: ["New answer"] });
    q("[data-cap-week='-7']").click(); await idle();
    g.open(); await pause(30); await idle();
    ok("a slower, older plan answer doesn't replace a newer one", text(id("capWarnings")) === "New answer");
    planNow = plan1; }
  { const g = gate();
    await openCap();
    scripted = [{ action: "getCapacityPlan", gate: g.p, status: 500, body: { status: "error", message: "late failure" } }];
    q("[data-cap-week='0']").click(); await pause(30);
    w.adminSetHash("home");
    g.open(); await pause(30); await idle();
    ok("an answer that comes after the page was left changes nothing on it", !/late failure/.test(text(app)));
    w.adminSetHash("capacity"); }

  console.log("\n=== Capacity calendar: the real plan's answer ===");
  delete answers.getCapacityPlan;
  await openCap();
  ok("the server's own plan is drawn: Pat's usual 8 hours on Monday are 32 chunks of 15 minutes, nothing booked; Saturday off",
    text(cellAt(0, 0).querySelector(".cap-n")) === "0 / 32" && text(cellAt(0, 2).querySelector(".cap-n")) === "0 / 30" && text(cellAt(0, 5)) === "off");
  ok("…people first (Pat, Sam), then machines (Machine A, Press 1, Heat Press); a removed one isn't there",
    gridRows().map(r => text(r.querySelector(".cap-rname strong"))).join("|") === "Pat|Sam <b>Example</b>|Machine A|Press 1|Heat Press");
  ok("…no open work, so no jobs", /^No open work to plan/.test(text(id("capJobs"))));
  answers.getCapacityPlan = (b) => ({ body: planNow(b) });

  console.log("\n=== Capacity calendar: Availability ===");
  await openCap();
  const resRows = () => qa("#capResources tbody tr");
  const resCells = (i) => [...resRows()[i].querySelectorAll("td")].map(text);
  ok("people (by their order) then machines are listed; the removed one isn't", resRows().map(r => text(r.querySelector("strong"))).join("|") === "Pat|Sam <b>Example</b>|Machine A|Press 1|Heat Press");
  ok("Pat: a person, linked to the user Pat <Example> (as text), does every job, 8 h Mon, Tue, Thu, Fri, 7:30 h Wednesday, weekend off",
    same(resCells(0).slice(0, 11), ["Pat", "Person", "Pat <Example>", "Every job", "8 h", "8 h", "7:30 h", "8 h", "8 h", "—", "—"]));
  ok("a person linked to nobody shows a dash; a name with markup shows as text", resCells(1)[2] === "—" && !resRows()[1].querySelector("strong b"));
  ok("Machine A: linked to the machine Machine A, does Embroidery, 4 h on Friday", same(resCells(2).slice(0, 4), ["Machine A", "Machine", "Machine A", "Embroidery"]) && resCells(2)[8] === "4 h");
  ok("a machine with no types ticked is flagged “No types”", resCells(3)[3] === "No types" && !!resRows()[3].querySelector(".cust-tag-warn") && resCells(3)[9] === "5 h");
  ok("a type switched off still shows its label (Sublimation)", resCells(4)[3] === "Sublimation" && resCells(4)[4] === "1 h");
  ok("each has Edit and Remove; the panel has “+ Add a person” and “+ Add a machine”, and the note says a day can be clicked",
    resRows().every(r => !!r.querySelector("[data-cap-edit]") && !!r.querySelector("[data-cap-remove]")) && qa("[data-cap-add]").map(text).join("|") === "+ Add a person|+ Add a machine" &&
    /Click a day in the calendar above to change that one day/.test(text(capPage())));
  planNow = () => plan1({ resourceList: [{ id: 9, kind: "person", name: "From the plan", weekJson: '{"mon":"60"}', decorationTypes: "[]", active: 1 }] });
  await openCap();
  ok("people and machines sent with the plan (resourceList) fill the panel, hours as text read too", resRows().length === 1 && same(resCells(0).slice(0, 5), ["From the plan", "Person", "—", "Every job", "1 h"]));
  planNow = plan1;
  await openCap();

  // Add a person.
  reset(); q("[data-cap-add='person']").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("Add a person asks who can be linked: the users (and the machines)", usersSent.filter(b => b.action === "list").length === 1 && of("listMachines").length === 1);
  ok("its window: “Add a person”, a name, Signs in as (nobody, or a user not disabled), 8 hours Monday to Friday",
    modalTitle() === "Add a person" && mq("#capRName").placeholder === "e.g. Pat" &&
    [...mq("#capRLink").options].map(o => o.value + "=" + o.textContent).join("|") === "=Nobody (a worker without a sign-in)|1=Owner Example|5=Pat <Example>|6=Sam Example" &&
    [...modal().querySelectorAll(".capRHours")].map(b => b.dataset.day + "=" + b.value).join(",") === "mon=8,tue=8,wed=8,thu=8,fri=8,sat=,sun=" && !mq(".cap-types") && text(mq("#capRSave")) === "Add");
  const saveRes = async () => { mq("#capRSave").click(); await idle(); return mq("#capRErr") ? mq("#capRErr").textContent : ""; };
  const hoursBox = (day) => modal().querySelector(`.capRHours[data-day="${day}"]`);
  ok("no name: “Give it a name.”", (await saveRes()) === "Give it a name." && of("saveCapacityResource").length === 0);
  mq("#capRName").value = "x".repeat(81);
  ok("a name over 80 characters: “The name is up to 80 characters.”", (await saveRes()) === "The name is up to 80 characters.");
  mq("#capRName").value = "Jo Example";
  for (const bad of ["25", "8:60", "24:01", "abc", "1.234", "-1"]) {
    typeIn(hoursBox("tue"), bad);
    const err = await saveRes();
    ok(`hours “${bad}”: “Tue: type hours like 8, 7.5 or 7:30 (at most 24).”`, err === "Tue: type hours like 8, 7.5 or 7:30 (at most 24)." && d.activeElement === hoursBox("tue") && of("saveCapacityResource").length === 0);
  }
  typeIn(hoursBox("tue"), "7:30"); typeIn(hoursBox("wed"), "7.5"); typeIn(hoursBox("thu"), ""); typeIn(hoursBox("fri"), "0:45"); typeIn(hoursBox("sat"), "24"); typeIn(hoursBox("sun"), " 24:00 ");
  choose(mq("#capRLink"), "6");
  reset(); await saveRes();
  { const s = of("saveCapacityResource")[0];
    ok("saved: a person, the name, linked to Sam, hours as minutes (7:30 and 7.5 are 450, blank 0, 24 hours 1,440)",
      !!s && s.resource.kind === "person" && s.resource.name === "Jo Example" && s.resource.userId === 6 && !("id" in s.resource) &&
      sorted(s.resource.weekJson) === sorted({ mon: 480, tue: 450, wed: 450, thu: 0, fri: 45, sat: 1440, sun: 1440 })); }
  ok("…the window closes, “Jo Example added.”, and the panel and plan are asked for again", !modal() && lastToast().m === "Jo Example added." && of("listCapacityResources").length === 1 && of("getCapacityPlan").length === 1);
  ok("…and Jo is in the panel, linked to Sam Example (the user list is known now)", resRows().some(r => text(r.querySelector("strong")) === "Jo Example" && text(r.querySelectorAll("td")[2]) === "Sam Example"));
  // Add a machine.
  reset(); q("[data-cap-add='machine']").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("the links are asked for once per visit", usersSent.length === 0 && of("listMachines").length === 0);
  ok("Add a machine: its title, a machine to link (None, or one on the Machines page), the switched-on types unticked",
    modalTitle() === "Add a machine" && mq("#capRName").placeholder === "e.g. Machine A" &&
    [...mq("#capRLink").options].map(o => o.value + "=" + o.textContent).join("|") === "=None (a press or printer not on Machines)|1=Machine A" &&
    [...modal().querySelectorAll(".capRType")].map(b => b.value + (b.checked ? "*" : "")).join(",") === "embroidery,dtf" && /Decoration types it does/.test(text(mq(".cap-types"))));
  mq("#capRName").value = "Press 2";
  ok("no type ticked: “Tick the decoration types this machine does.”", (await saveRes()) === "Tick the decoration types this machine does." && of("saveCapacityResource").length === 0);
  modal().querySelector(".capRType[value='dtf']").checked = true;
  choose(mq("#capRLink"), "");
  scripted = [{ action: "saveCapacityResource", status: 400, body: { status: "error", message: "Not <saved>" } }];
  ok("a refusal is shown in the window, which stays open with Add enabled again", (await saveRes()) === "Not <saved>" && !mq("#capRSave").disabled);
  reset(); await saveRes();
  { const s = of("saveCapacityResource")[0];
    ok("saved: a machine, no machine linked, DTF", !!s && s.resource.kind === "machine" && s.resource.machineId === null && same(s.resource.decorationTypes, ["dtf"]) && lastToast().m === "Press 2 added."); }
  // Edit one, with a type switched off.
  const editIdx = (name) => resRows().findIndex(r => text(r.querySelector("strong")) === name);
  reset(); resRows()[editIdx("Heat Press")].querySelector("[data-cap-edit]").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("Edit: “Edit Heat Press”, its hours, and its switched-off type still offered, ticked",
    modalTitle() === "Edit Heat Press" && text(mq("#capRSave")) === "Save" && hoursBox("mon").value === "1" &&
    [...modal().querySelectorAll(".capRType")].map(b => b.value + (b.checked ? "*" : "")).join(",") === "embroidery,dtf,sublimation*");
  modal().querySelector(".capRType[value='embroidery']").checked = true; typeIn(hoursBox("sat"), "6");
  reset(); await saveRes();
  { const s = of("saveCapacityResource")[0];
    ok("saved with its id, both types and Saturday's 6 hours: “Heat Press saved.”", !!s && s.resource.id === 6 && same(s.resource.decorationTypes.slice().sort(), ["embroidery", "sublimation"]) && s.resource.weekJson.sat === 360 && lastToast().m === "Heat Press saved."); }
  reset(); resRows()[editIdx("Pat")].querySelector("[data-cap-edit]").click(); await wait(() => !!mq("#capRName"));
  ok("editing Pat selects the user Pat is linked to", mq("#capRLink").value === "5" && mq("#capRName").value === "Pat");
  mq("#capRCancel").click(); await pause(10);
  ok("Cancel closes the window and saves nothing", !modal() && of("saveCapacityResource").length === 0);
  // Links that can't be listed.
  usersRefuse = true;
  scripted = [{ action: "listMachines", status: 403, body: { status: "error", message: "no" } }];
  await openCap();
  reset(); resRows()[editIdx("Pat")].querySelector("[data-cap-edit]").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("users that can't be listed: no picker, “Linked to Pat <Example> (kept).”", !mq("#capRLink") && /Linked to Pat <Example> \(kept\)\./.test(text(modal())));
  reset(); await saveRes();
  ok("…and saving keeps the link", of("saveCapacityResource")[0].resource.userId === 5);
  reset(); resRows()[editIdx("Machine A")].querySelector("[data-cap-edit]").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("machines that can't be listed: “Linked to Machine A (kept).”, and saving keeps it", !mq("#capRLink") && /Linked to Machine A \(kept\)\./.test(text(modal())) && (await saveRes(), of("saveCapacityResource")[0].resource.machineId === 1));
  reset(); resRows()[editIdx("Sam <b>Example</b>")].querySelector("[data-cap-edit]").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("one with no link and nothing to pick from says nothing about links, and saves none", !mq("#capRLink") && !/Linked to/.test(text(modal())) && modalTitle() === "Edit Sam <b>Example</b>" && (await saveRes(), of("saveCapacityResource")[0].resource.userId === null));
  usersRefuse = false;
  // Remove.
  await openCap();
  reset(); resRows()[editIdx("Sam <b>Example</b>")].querySelector("[data-cap-remove]").click();
  ok("Remove asks first, naming the person", (await answer(false)) === "Remove Sam <b>Example</b>?\n\nThe plan stops using this person. Nothing else changes." && of("deleteCapacityResource").length === 0);
  resRows()[editIdx("Sam <b>Example</b>")].querySelector("[data-cap-remove]").click(); await answer(true); await idle();
  ok("…yes removes it: “Sam <b>Example</b> removed.”, and it leaves the panel", same(of("deleteCapacityResource"), [{ action: "deleteCapacityResource", id: 3 }]) && lastToast().m === "Sam <b>Example</b> removed." && editIdx("Sam <b>Example</b>") === -1);
  reset(); resRows()[editIdx("Press 2")].querySelector("[data-cap-remove]").click();
  ok("a machine's question says “this machine”", /The plan stops using this machine\./.test(await answer(false)));
  scripted = [{ action: "deleteCapacityResource", status: 400, body: { status: "error", message: "Busy <now>" } }];
  resRows()[editIdx("Press 2")].querySelector("[data-cap-remove]").click(); await answer(true); await idle();
  ok("a refused removal: “Couldn't remove it: Busy <now>”", lastToast().m === "Couldn't remove it: Busy <now>" && lastToast().err && editIdx("Press 2") >= 0);
  scripted = [{ action: "deleteCapacityResource", empty: true }];
  resRows()[editIdx("Press 2")].querySelector("[data-cap-remove]").click(); await answer(true); await idle();
  ok("…with no message: “Couldn't remove it: unknown error”", lastToast().m === "Couldn't remove it: unknown error");

  console.log("\n=== Capacity calendar: one day's hours ===");
  await openCap();
  reset(); cellAt(0, 3).click(); await wait(() => !!mq("#capDHours"));
  ok("clicking Pat's Thursday opens “Pat — Thursday, December 3”", modalTitle() === "Pat — Thursday, December 3");
  ok("…saying the usual 8 h and that this day is changed to 4 h, with the note as text", /Usual hours that weekday: 8 h\. This day is changed to 4 h\./.test(text(modal())) && mq("#capDHours").value === "4" && mq("#capDNote").value === "<i>Training</i>");
  typeIn(mq("#capDHours"), "abc"); mq("#capDSave").click(); await idle();
  ok("hours that aren't hours: “Type hours like 8, 7.5 or 7:30 (at most 24).”", mq("#capDErr").textContent === "Type hours like 8, 7.5 or 7:30 (at most 24)." && of("setCapacityException").length === 0);
  typeIn(mq("#capDHours"), ""); mq("#capDNote").value = "  Holiday  "; mq("#capDSave").click(); await idle();
  ok("blank is a day off: sent as 0 minutes with the note trimmed, “Day saved.”, the plan asked for again",
    same(of("setCapacityException"), [{ action: "setCapacityException", resourceId: 1, day: "2026-12-03", minutes: 0, note: "Holiday" }]) && lastToast().m === "Day saved." && !modal() && of("getCapacityPlan").length === 1);
  { const row = d1.q("SELECT minutes, note FROM capacity_exceptions WHERE resourceId = 1 AND day = '2026-12-03'")[0];
    ok("…and kept on the server", !!row && row.minutes === 0 && row.note === "Holiday"); }
  reset(); cellAt(0, 0).click(); await wait(() => !!mq("#capDHours"));
  ok("an unchanged day shows its usual hours in the box", !/This day is changed/.test(text(modal())) && mq("#capDHours").value === "8");
  typeIn(mq("#capDHours"), "10:15"); mq("#capDSave").click(); await idle();
  ok("10:15 is sent as 615 minutes", of("setCapacityException")[0].minutes === 615 && of("setCapacityException")[0].day === "2026-11-30");
  reset(); cellAt(1, 4).click(); await wait(() => !!mq("#capDHours"));
  ok("Machine A's Friday: usual 4 h, changed to a day off", modalTitle() === "Machine A — Friday, December 4" && /Usual hours that weekday: 4 h\. This day is changed to a day off\./.test(text(modal())) && mq("#capDHours").value === "");
  mq("#capDClear").click(); await idle();
  ok("Back to usual hours sends no minutes: “Back to the usual hours.”", same(of("setCapacityException"), [{ action: "setCapacityException", resourceId: 2, day: "2026-12-04", minutes: null, note: "" }]) && lastToast().m === "Back to the usual hours.");
  reset(); cellAt(0, 5).click(); await wait(() => !!mq("#capDHours"));
  ok("a usual day off reads “a day off”", /Usual hours that weekday: a day off\./.test(text(modal())) && mq("#capDHours").value === "");
  scripted = [{ action: "setCapacityException", status: 400, body: { status: "error", message: "Not <that> day" } }];
  typeIn(mq("#capDHours"), "2"); mq("#capDSave").click(); await idle();
  ok("a refusal stays in the window, Save enabled again", mq("#capDErr").textContent === "Not <that> day" && !mq("#capDSave").disabled);
  scripted = [{ action: "setCapacityException", empty: true }];
  mq("#capDClear").click(); await idle();
  ok("…with no message: “Couldn't save.”", mq("#capDErr").textContent === "Couldn't save.");
  mq("#capDCancel").click(); await pause(10);
  ok("Cancel closes it", !modal());
  scripted = [{ action: "listCapacityResources", status: 500, body: { status: "error", message: "down" } }];
  await openCap();
  reset(); cellAt(0, 0).click(); await wait(() => !!mq("#capDHours"));
  ok("with the panel's list missing, the plan's own row is used (its usual hours unknown: a day off)", modalTitle() === "Pat — Monday, November 30" && /Usual hours that weekday: a day off\./.test(text(modal())));
  closeModals();

  console.log("\n=== Capacity calendar: read only ===");
  asRoles("production");
  await openCap();
  ok("Production (read) sees the grid and jobs but can't click a day", gridRows().length === 2 && jobRows().length === 4 && qa("#capGrid [data-cap-cell]").length === 0);
  cellAt(0, 0).click(); await pause(20);
  ok("…clicking a day opens nothing", !modal());
  ok("…no Add buttons, no Edit or Remove, and no “Click a day” note", qa("[data-cap-add]").length === 0 && qa("#capResources [data-cap-edit], #capResources [data-cap-remove]").length === 0 &&
    !/Click a day/.test(text(capPage())) && /A machine only takes jobs of the decoration types ticked for it/.test(text(capPage())));
  planNow = () => plan1({ resources: [] });
  await openCap();
  ok("…and with nobody set up it is told a manager adds them", /A manager adds them under Availability\.$/.test(text(id("capGrid"))));
  planNow = plan1;
  asRoles("admin");

  // ==============================================================================================================
  console.log("\n=== Supplies: the list ===");
  // ==============================================================================================================
  const openSup = async () => { reset(); closeModals(); await w.renderSupplies(app); await idle(); };
  const totals = () => qa("#supTotals .gc-total").map(words);
  const supRows = () => qa("#supBody tbody tr");
  const supRow = (name) => supRows().find(r => text(r.querySelector("strong")) === name);
  const supCells = (name) => [...supRow(name).querySelectorAll("td")].map(words);
  await openSup();
  ok("the page asks for every supply (the unused ones too) and the rules", same(of("listSupplies"), [{ action: "listSupplies", includeInactive: true }]) && of("listSupplyUsage").length === 1);
  ok("none yet: totals 0 supplies, 0 running low, $0.00 stock value", same(totals(), ["0 Supplies", "0 Running low None at or below its reorder level", "$0.00 Stock value At average cost"]));
  ok("…“No supplies yet.” with how to add them, and the rules say to add a supply first",
    /^No supplies yet\. Add the backing, bobbins, needles, thread or ink you want to keep count of with New supply\.$/.test(text(id("supBody"))) && text(id("supUsage")) === "Add a supply first; then say here how much of it a piece uses.");
  ok("the rules are explained: a product's rule wins over its type's; per 1,000 stitches for embroidery; stock never holds up a piece",
    /A rule for a product wins over a rule for its decoration type for the same supply/.test(text(id("supPage"))) && /it can go below zero until supplies are received or counted/.test(text(id("supPage"))));
  // New supply.
  const saveSup = async () => { mq("#supFSave").click(); await idle(); return mq("#supFErr") ? mq("#supFErr").textContent : ""; };
  const newSupply = async (f) => {
    id("supNew").click(); await wait(() => !!mq("#supFName"));
    mq("#supFName").value = f.name; choose(mq("#supFKind"), f.kind || "other"); mq("#supFUnit").value = f.unit || ""; mq("#supFReorder").value = f.reorder || ""; mq("#supFNote").value = f.note || "";
    return saveSup();
  };
  id("supNew").click(); await wait(() => !!mq("#supFName"));
  ok("New supply: name, eight kinds (Other first chosen), unit “each”, reorder level, a note, start at zero; no In use tick",
    modalTitle() === "New supply" && [...mq("#supFKind").options].map(o => o.textContent).join(",") === "Backing,Bobbins,Needles,Thread,Ink,Film,Powder,Other" && mq("#supFKind").value === "other" &&
    mq("#supFUnit").value === "each" && /Start it at zero, then Receive or Count what you have\./.test(text(modal())) && !mq("#supFActive") && text(mq("#supFSave")) === "Add supply");
  ok("no name: “Give the supply a name.”", (await saveSup()) === "Give the supply a name." && of("saveSupply").length === 0);
  mq("#supFName").value = "Cut-away <backing>";
  for (const bad of ["-1", "abc", "1.2345"]) { mq("#supFReorder").value = bad; ok(`reorder at “${bad}”: “Reorder at is a number of 0 or more, or blank.”`, (await saveSup()) === "Reorder at is a number of 0 or more, or blank."); }
  mq("#supFCancel").click(); await pause(10);
  ok("Cancel closes it unsaved", !modal() && of("saveSupply").length === 0);
  reset(); await newSupply({ name: "  Cut-away <backing>  ", kind: "backing", unit: "yard", reorder: "6", note: "Rolls <by> the door" });
  ok("saved: the name trimmed, Backing, yard, reorder at 6, the note: “Cut-away <backing> added.”",
    same(of("saveSupply"), [{ action: "saveSupply", supply: { name: "Cut-away <backing>", kind: "backing", unit: "yard", reorderLevel: 6, note: "Rolls <by> the door" } }]) && lastToast().m === "Cut-away <backing> added." && !modal());
  ok("…listed with Low (0 is at or below 6), Backing, “0 yard”, reorder 6, $0.00 per yard, the note as text",
    same(supCells("Cut-away <backing>").slice(0, 5), ["Cut-away <backing> Low Rolls <by> the door", "Backing", "0 yard", "6", "$0.00 per yard"]) && !supRow("Cut-away <backing>").querySelector("strong b"));
  ok("…with Receive, Count, Adjust, History and Edit", [...supRow("Cut-away <backing>").querySelectorAll("button")].map(text).join(",") === "Receive,Count,Adjust,History,Edit");
  reset(); await newSupply({ name: "Bobbins", kind: "bobbin", unit: "  ", reorder: "" });
  ok("a blank unit is “each”; no reorder level is sent as none and shown as a dash", of("saveSupply")[0].supply.unit === "each" && of("saveSupply")[0].supply.reorderLevel === null && supCells("Bobbins")[3] === "—" && !/Low/.test(supCells("Bobbins")[0]));
  await newSupply({ name: "Thread cone", kind: "thread", unit: "cone", reorder: "2" });
  await newSupply({ name: "Ink", kind: "ink", unit: "oz", reorder: "1" });
  await newSupply({ name: "Film", kind: "film", unit: "sheet", reorder: "0.5" });
  ok("four at or below their level: “4 Running low”, three named and “…”", totals()[1] === "4 Running low Cut-away <backing>, Film, Ink…" && q("#supTotals .ar-total-warn") && totals()[0] === "5 Supplies");
  // Receive.
  const moveSave = async () => { mq("#supMSave").click(); await idle(); return mq("#supMErr") ? mq("#supMErr").textContent : ""; };
  const openMove = async (name, kind) => { supRow(name).querySelector(`[data-sup="${kind}"]`).click(); await wait(() => !!mq("#supMQty")); };
  await openMove("Cut-away <backing>", "receive");
  ok("Receive: “Receive — Cut-away <backing>”, the quantity in yards, the total cost and how the average follows",
    modalTitle() === "Receive — Cut-away <backing>" && /Quantity received \(yard\)/.test(text(modal())) && !!mq("#supMCost") && /The average cost per yard becomes/.test(text(modal())) && /Note \(optional\)/.test(text(modal())));
  for (const bad of ["0", "-2", "abc", ""]) { mq("#supMQty").value = bad; ok(`received “${bad}”: “The quantity received is more than 0.”`, (await moveSave()) === "The quantity received is more than 0."); }
  mq("#supMQty").value = "10";
  for (const bad of ["4.555", "-1", "abc"]) { mq("#supMCost").value = bad; ok(`a cost of “${bad}”: “The total cost is dollars and cents, like 42.50.”`, (await moveSave()) === "The total cost is dollars and cents, like 42.50." && of("receiveSupply").length === 0); }
  mq("#supMCost").value = "$42.50"; mq("#supMNote").value = " Order <b>7</b> ";
  reset(); await moveSave();
  const supId = (name) => d1.q("SELECT id FROM supplies WHERE name = ?", name)[0].id;
  ok("received: 10 for $42.50 (4,250 cents) with the note trimmed: “Received.”", same(of("receiveSupply"), [{ action: "receiveSupply", supplyId: supId("Cut-away <backing>"), note: "Order <b>7</b>", qty: 10, totalCostCents: 4250 }]) && lastToast().m === "Received." && !modal());
  // A blank total cost sends no cost (the server uses the current average); a typed 0 is a free receipt. The server's
  // answer is held back here, so the stock below stays as it was.
  for (const [cost, want] of [["", null], ["0", 0]]) {
    await openMove("Cut-away <backing>", "receive"); mq("#supMQty").value = "2"; mq("#supMCost").value = cost;
    reset(); scripted = [{ action: "receiveSupply", status: 400, body: { status: "error", message: "Held <here>" } }];
    const said = await moveSave(), sentNow = of("receiveSupply");
    ok(cost === "" ? "a blank total cost sends no cost — the current average, not a free receipt" : "a typed total cost of 0 is sent as 0 (a free receipt)",
      said === "Held <here>" && sentNow.length === 1 && sentNow[0].qty === 2 && (want === null ? !("totalCostCents" in sentNow[0]) : sentNow[0].totalCostCents === 0));
    closeModals();
  }
  ok("…10 yard in stock at $4.25 a yard, no longer low; stock value $42.50", supCells("Cut-away <backing>")[2] === "10 yard" && supCells("Cut-away <backing>")[4] === "$4.25 per yard" && !/Low/.test(supCells("Cut-away <backing>")[0]) && totals()[2] === "$42.50 Stock value At average cost");
  // Count.
  await openMove("Cut-away <backing>", "count");
  ok("Count: what is in stock now (10 yard) and a box for what was counted", modalTitle() === "Count — Cut-away <backing>" && /In stock now: 10 yard\. Type what you counted; the difference is recorded\./.test(text(modal())) && text(mq("#supMSave")) === "Save count");
  for (const bad of ["-1", "abc", ""]) { mq("#supMQty").value = bad; ok(`counted “${bad}”: “What you counted is 0 or more.”`, (await moveSave()) === "What you counted is 0 or more."); }
  mq("#supMQty").value = "8"; mq("#supMNote").value = "Shelf count";
  reset(); await moveSave();
  ok("counted 8: “Count saved.”, 8 in stock", same(of("countSupply"), [{ action: "countSupply", supplyId: supId("Cut-away <backing>"), note: "Shelf count", counted: 8, onHand: 10 }]) && lastToast().m === "Count saved." && supCells("Cut-away <backing>")[2] === "8 yard");
  // Adjust.
  await openMove("Cut-away <backing>", "adjust");
  ok("Adjust: in stock now, add or take away with a minus, the note asks why", modalTitle() === "Adjust — Cut-away <backing>" && /Add with a plain number, take away with a minus/.test(text(modal())) && /Note \(why\)/.test(text(modal())) && mq("#supMNote").placeholder === "e.g. Damaged roll");
  for (const bad of ["0", "abc", ""]) { mq("#supMQty").value = bad; ok(`a change of “${bad}”: “Type the change, like 5 or -3.”`, (await moveSave()) === "Type the change, like 5 or -3."); }
  mq("#supMQty").value = "-3";
  ok("no note: “Say why in the note.”", (await moveSave()) === "Say why in the note." && of("adjustSupply").length === 0);
  mq("#supMNote").value = "Damaged roll";
  reset(); await moveSave();
  ok("adjusted −3: “Adjusted.”, 5 left, low again", /Low/.test(supCells("Cut-away <backing>")[0]) && same(of("adjustSupply"), [{ action: "adjustSupply", supplyId: supId("Cut-away <backing>"), note: "Damaged roll", qty: -3 }]) && lastToast().m === "Adjusted." && supCells("Cut-away <backing>")[2] === "5 yard");
  await openMove("Bobbins", "adjust"); mq("#supMQty").value = "-2.5"; mq("#supMNote").value = "Lost";
  ok("taking away more than there is is refused, pointing to Count", /is none in stock.*Use Count/.test(await moveSave()));
  closeModals();
  d1._raw.exec("UPDATE supplies SET quantity = -2.5 WHERE name = 'Bobbins'");   // used by orders before it was received
  await openSup();
  ok("stock below zero shows with a real minus and in red: “−2.5 each”", supCells("Bobbins")[2] === "−2.5 each" && supRow("Bobbins").querySelector("td:nth-child(3)").classList.contains("sr-negn"));
  ok("…and counts as nothing in the stock value ($21.25 = 5 × $4.25)", totals()[2] === "$21.25 Stock value At average cost");
  scripted = [{ action: "adjustSupply", status: 400, body: { status: "error", message: "No <way>" } }];
  await openMove("Bobbins", "adjust"); mq("#supMQty").value = "1"; mq("#supMNote").value = "x";
  ok("a refusal stays in the window, its button enabled again", (await moveSave()) === "No <way>" && !mq("#supMSave").disabled);
  scripted = [{ action: "adjustSupply", empty: true }];
  ok("…and an answer that never came says it may be recorded already", /^The answer didn't come back, so this may be recorded already\. To make sure, choose Adjust again/.test(await moveSave()));
  mq("#supMCancel").click(); await pause(10);

  console.log("\n=== Supplies: history and void ===");
  reset(); supRow("Cut-away <backing>").querySelector("[data-sup='history']").click(); await wait(() => !!q(".sup-hist")); await idle();
  const histRows = () => qa(".sup-hist tbody tr");
  const histCells = (i) => [...histRows()[i].querySelectorAll("td")].map(words);
  ok("History asks for the supply's last 50 movements", same(of("listSupplyMovements"), [{ action: "listSupplyMovements", supplyId: supId("Cut-away <backing>"), limit: 50 }]) && modalTitle() === "History — Cut-away <backing>");
  ok("newest first: Adjusted −3, Counted −2, Received +10", histRows().map((r, i) => histCells(i)[1] + " " + histCells(i)[2]).join("|") === "Adjusted −3|Counted −2|Received +10");
  ok("…each shows its unit cost (the average for a count or an adjustment); notes as text; who did it; no order is a dash", histCells(2)[3] === "$4.25" && histCells(0)[3] === "$4.25" && histCells(2)[5] === "Order <b>7</b>" && !histRows()[2].querySelector("b") && histCells(2)[6] === "owner@example.test" && histCells(2)[4] === "—");
  ok("…a taking-away is red, and each has Void", histRows()[0].querySelector("td:nth-child(3)").classList.contains("sr-negn") && histRows().every(r => !!r.querySelector("[data-sup-void]")));
  ok("…when is shown on the business's clock", /^12\/\d{1,2}\/2026, \d{1,2}:\d{2} [AP]M$|^1[01]\/\d{1,2}\/2026, \d{1,2}:\d{2} [AP]M$|^\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2} [AP]M$/.test(histCells(0)[0]));
  histRows()[0].querySelector("[data-sup-void]").click();
  ok("Void asks first, saying what is undone", (await answer(false)) === "Void this movement?\n\nAdjusted −3 yard is undone: the quantity goes back as it was. It stays in the history, marked void." && of("voidSupplyMovement").length === 0);
  const voidId = d1.q("SELECT id FROM supply_movements WHERE kind = 'adjust' AND supplyId = ?", supId("Cut-away <backing>"))[0].id;
  reset(); histRows()[0].querySelector("[data-sup-void]").click(); await answer(true); await idle();
  ok("yes voids it: “Voided.”, the history read again with it marked Void and no button", same(of("voidSupplyMovement"), [{ action: "voidSupplyMovement", id: voidId }]) && lastToast().m === "Voided." &&
    histCells(0)[1] === "Adjusted Void" && histRows()[0].classList.contains("cust-row-archived") && !histRows()[0].querySelector("[data-sup-void]") && /voided by owner@example\.test/.test(histCells(0)[5]));
  ok("…and the list behind shows the 3 yards back (8)", supCells("Cut-away <backing>")[2] === "8 yard");
  scripted = [{ action: "voidSupplyMovement", status: 400, body: { status: "error", message: "Too <late>" } }];
  histRows()[1].querySelector("[data-sup-void]").click(); await answer(true); await idle();
  ok("a refused void: “Couldn't void it: Too <late>”, the button enabled again", lastToast().m === "Couldn't void it: Too <late>" && lastToast().err && !histRows()[1].querySelector("[data-sup-void]").disabled);
  scripted = [{ action: "voidSupplyMovement", empty: true }];
  histRows()[1].querySelector("[data-sup-void]").click(); await answer(true); await idle();
  ok("…with no message: “Couldn't void it: unknown error”", lastToast().m === "Couldn't void it: unknown error");
  const usedUp = { action: "voidSupplyMovement", status: 400, body: { status: "error", code: "alreadyUsed", message: "Some of it is used." } };
  scripted = [usedUp]; reset();
  histRows()[1].querySelector("[data-sup-void]").click(); await answer(true); await idle();
  ok("one that has been used says it isn't voided and why, in a window that stays, and sends nothing more", q(".void-refused").textContent === "Some of it is used." && of("voidSupplyMovement").length === 1 && !histRows()[1].querySelector("[data-sup-void]").disabled);
  q("#voidRefusedOk").click();
  ok("…OK closes it", !q(".void-refused"));
  closeModals();
  const mv = (n, extra) => Object.assign({ id: n, supplyId: 1, kind: "consume", qty: -0.5, unitCostCents: 0, orderId: "CLUB-" + n, note: "", at: "2026-12-01T18:00:00.000Z", by: "" }, extra || {});
  scripted = [{ action: "listSupplyMovements", body: { status: "ok", movements: [mv(90, { kind: "odd" })], next: 77 } }, ];
  reset(); supRow("Bobbins").querySelector("[data-sup='history']").click(); await wait(() => !!q(".sup-hist")); await idle();
  ok("a page with more behind it has “Older”; a use shows its order; no unit cost is a dash; an unknown kind its own name", !!mq("#supHMore") && histCells(0)[4] === "CLUB-90" && histCells(0)[3] === "—" && histCells(0)[1] === "odd");
  scripted = [{ action: "listSupplyMovements", body: { status: "ok", movements: [mv(70, { kind: "consume" })], next: null } }];
  mq("#supHMore").click(); await idle();
  ok("Older asks for the ones before the cursor and adds them below; no more, no Older", of("listSupplyMovements").pop().before === 77 && histRows().length === 2 && histCells(1)[1] === "Used" && !mq("#supHMore"));
  closeModals();
  scripted = [{ action: "listSupplyMovements", body: { status: "ok", movements: Array.from({ length: 50 }, (_, i) => mv(200 - i)) } }];
  supRow("Bobbins").querySelector("[data-sup='history']").click(); await wait(() => !!q(".sup-hist")); await idle();
  ok("an older server with no cursor: a full page of 50 offers Older from its last row", !!mq("#supHMore"));
  scripted = [{ action: "listSupplyMovements", body: [mv(10)] }];
  reset(); mq("#supHMore").click(); await idle();
  ok("…which asks before that row's id; a bare list is read too", of("listSupplyMovements").pop().before === 151 && histRows().length === 51 && !mq("#supHMore"));
  closeModals();
  scripted = [{ action: "listSupplyMovements", body: { status: "ok", movements: [] } }];
  supRow("Film").querySelector("[data-sup='history']").click(); await wait(() => /Nothing has moved yet/.test(text(modal()))); await idle();
  ok("no movements: “Nothing has moved yet.”", text(mq("#supHBody")) === "Nothing has moved yet.");
  closeModals();
  scripted = [{ action: "listSupplyMovements", status: 500, body: { status: "error", message: "History <down>" } }];
  supRow("Film").querySelector("[data-sup='history']").click(); await wait(() => !!mq("#supHBody .cust-err"));
  ok("a history that can't be read: its message as text", text(mq("#supHBody .cust-err")) === "History <down>");
  closeModals();
  scripted = [{ action: "listSupplyMovements", empty: true }];
  supRow("Film").querySelector("[data-sup='history']").click(); await wait(() => !!mq("#supHBody .cust-err"));
  ok("…with no message: “Couldn't load the history.”", text(mq("#supHBody .cust-err")) === "Couldn't load the history.");
  closeModals();

  console.log("\n=== Supplies: edit and the unused ones ===");
  supRow("Ink").querySelector("[data-sup='edit']").click(); await wait(() => !!mq("#supFName"));
  ok("Edit: “Edit Ink”, its values, and In use ticked", modalTitle() === "Edit Ink" && mq("#supFKind").value === "ink" && mq("#supFUnit").value === "oz" && mq("#supFReorder").value === "1" && mq("#supFActive").checked && text(mq("#supFSave")) === "Save" && !/Start it at zero/.test(text(modal())));
  mq("#supFActive").checked = false;
  scripted = [{ action: "saveSupply", status: 400, body: { status: "error", message: "Name <taken>" } }];
  ok("a refusal stays in the window", (await saveSup()) === "Name <taken>" && !mq("#supFSave").disabled);
  reset(); await saveSup();
  ok("unticked In use: saved with its id and active 0, “Ink saved.”", of("saveSupply")[0].supply.id === supId("Ink") && of("saveSupply")[0].supply.active === 0 && lastToast().m === "Ink saved.");
  ok("…and it leaves the list and the low count (Film and Thread cone are low now)", !supRow("Ink") && totals()[1] === "2 Running low Film, Thread cone" && totals()[0] === "4 Supplies");
  tick(id("supInactive"), true);
  ok("Show ones no longer used lists it, marked “Not used”, with only History and Edit", !!supRow("Ink") && /Not used/.test(supCells("Ink")[0]) && !/Low/.test(supCells("Ink")[0]) &&
    supRow("Ink").classList.contains("cust-row-archived") && [...supRow("Ink").querySelectorAll("button")].map(text).join(",") === "History,Edit" && totals()[0] === "5 Supplies" && /^2 Running low/.test(totals()[1]));
  supRow("Ink").querySelector("[data-sup='edit']").click(); await wait(() => !!mq("#supFName"));
  ok("an unused one's window has In use unticked", mq("#supFActive").checked === false);
  closeModals(); tick(id("supInactive"), false);

  console.log("\n=== Supplies: how supplies are used ===");
  await openSup();
  ok("no rules yet: “No rules yet: making a piece uses no supplies.”, Add a rule on, Save rules off", /^No rules yet: making a piece uses no supplies\./.test(text(id("supUsage"))) && !id("supUAdd").disabled && id("supUSave").disabled);
  id("supUAdd").click(); await pause(10);
  const uRows = () => qa(".sup-usage tbody tr");
  const uField = (i, f) => uRows()[i].querySelector(`[data-f="${f}"]`);
  ok("Add a rule: the first supply in use, any type, any product, 1 per piece; Save rules on",
    uRows().length === 1 && uField(0, "supplyId").value === String(supId("Bobbins")) && uField(0, "decorationType").value === "" && uField(0, "productId").value === "" &&
    uField(0, "perPiece").value === "1" && uField(0, "per1000Stitches").value === "0" && !id("supUSave").disabled);
  ok("…the supplies offered are those in use, with their units; the types are Any, then the switched-on ones",
    [...uField(0, "supplyId").options].map(o => o.textContent).join("|") === "Bobbins (each)|Cut-away <backing> (yard)|Film (sheet)|Thread cone (cone)" &&
    [...uField(0, "decorationType").options].map(o => o.value + "=" + o.textContent).join("|") === "=Any type|embroidery=Embroidery|dtf=DTF transfer" && uField(0, "productId").tagName === "INPUT");
  const saveRules = async () => { id("supUSave").click(); await idle(); return id("supUErr") ? id("supUErr").textContent : ""; };
  typeIn(uField(0, "perPiece"), "abc");
  ok("an amount that isn't a number: “Rule 1: amounts are numbers of 0 or more (up to 3 decimals).”", (await saveRules()) === "Rule 1: amounts are numbers of 0 or more (up to 3 decimals)." && of("saveSupplyUsage").length === 0);
  typeIn(uField(0, "perPiece"), "-1");
  ok("…a negative one too", (await saveRules()) === "Rule 1: amounts are numbers of 0 or more (up to 3 decimals).");
  typeIn(uField(0, "perPiece"), "0"); typeIn(uField(0, "per1000Stitches"), "");
  ok("no amount at all: “Rule 1: give an amount per piece or per 1,000 stitches (or remove the rule).”", (await saveRules()) === "Rule 1: give an amount per piece or per 1,000 stitches (or remove the rule).");
  typeIn(uField(0, "perPiece"), "0.5"); choose(uField(0, "supplyId"), "");
  ok("no supply chosen: “Rule 1: choose a supply.”", (await saveRules()) === "Rule 1: choose a supply.");
  choose(uField(0, "supplyId"), String(supId("Cut-away <backing>"))); typeIn(uField(0, "productId"), "  club-tee  "); typeIn(uField(0, "per1000Stitches"), "0.25");
  id("supUAdd").click(); await pause(10);
  choose(uField(1, "supplyId"), String(supId("Thread cone"))); typeIn(uField(1, "per1000Stitches"), "3"); choose(uField(1, "decorationType"), "dtf");
  ok("a rule for a type other than embroidery has no per 1,000 stitches box", uField(1, "per1000Stitches").disabled && uField(1, "per1000Stitches").title === "Embroidery only" && !uField(0, "per1000Stitches").disabled);
  typeIn(uField(1, "perPiece"), "2");
  id("supUAdd").click(); await pause(10);
  uRows()[2].querySelector("[data-sup-urm]").click(); await pause(10);
  ok("Remove takes a rule out (the others keep what was typed)", uRows().length === 2 && uField(0, "productId").value === "  club-tee  " && uField(1, "perPiece").value === "2");
  reset(); await saveRules();
  ok("Save rules sends every rule: numbers, the product trimmed, per 1,000 stitches only for embroidery or any type",
    same(of("saveSupplyUsage"), [{ action: "saveSupplyUsage", rows: [
      { supplyId: supId("Cut-away <backing>"), decorationType: "", productId: "club-tee", perPiece: 0.5, per1000Stitches: 0.25 },
      { supplyId: supId("Thread cone"), decorationType: "dtf", productId: "", perPiece: 2, per1000Stitches: 0 }] }]));
  ok("…“Rules saved. Pieces made from now on use them.”, read back, Save rules off", lastToast().m === "Rules saved. Pieces made from now on use them." && of("listSupplyUsage").length === 1 && uRows().length === 2 && id("supUSave").disabled);
  ok("…and the rules read back as saved", uField(0, "supplyId").value === String(supId("Cut-away <backing>")) && uField(0, "productId").value === "club-tee" && uField(0, "per1000Stitches").value === "0.25" && uField(1, "decorationType").value === "dtf");
  typeIn(uField(0, "perPiece"), "0.75");
  ok("typing in a rule turns Save rules on", !id("supUSave").disabled);
  await openMove("Film", "receive"); mq("#supMQty").value = "1"; mq("#supMCost").value = "1"; await moveSave();
  ok("a change made elsewhere while rules are being edited leaves the edit as it was", uField(0, "perPiece").value === "0.75" && !id("supUSave").disabled);
  scripted = [{ action: "saveSupplyUsage", status: 400, body: { status: "error", message: "Rule <bad>" } }];
  ok("a refused save is shown, Save rules enabled again", (await saveRules()) === "Rule <bad>" && !id("supUSave").disabled);
  scripted = [{ action: "saveSupplyUsage", empty: true }];
  ok("…with no message: “Couldn't save the rules.”", (await saveRules()) === "Couldn't save the rules.");
  scripted = [{ action: "listSupplyUsage", body: { status: "ok", rows: [{ supplyId: supId("Ink"), decorationType: "screenprint", productId: "gone-1", perPiece: "2", per1000Stitches: null }],
    products: [{ id: "club-tee", name: "Club <Tee>" }, { id: "club-cap", name: "" }] } }];
  await openSup();
  ok("rules sent as “rows” are read; a rule's unused supply and switched-off type are still offered, selected",
    uRows().length === 1 && uField(0, "supplyId").value === String(supId("Ink")) && uField(0, "decorationType").value === "screenprint" && /Screen print/.test(text(uField(0, "decorationType"))));
  ok("with the products sent, Product is a list (names as text, an id when unnamed) keeping a product no longer there",
    uField(0, "productId").tagName === "SELECT" && [...uField(0, "productId").options].map(o => o.value + "=" + o.textContent).join("|") === "=Any product|club-tee=Club <Tee>|club-cap=club-cap|gone-1=gone-1" && uField(0, "productId").value === "gone-1");
  scripted = [{ action: "listSupplyUsage", body: [{ supplyId: supId("Bobbins"), perPiece: 1 }] }];
  await openSup();
  ok("a bare list of rules is read too", uRows().length === 1 && uField(0, "supplyId").value === String(supId("Bobbins")));
  scripted = [{ action: "listSupplyUsage", status: 500, body: { status: "error", message: "Rules <down>" } }];
  await openSup();
  ok("rules that can't be read: the message as text", text(q("#supUsage .cust-err")) === "Rules <down>");
  scripted = [{ action: "listSupplyUsage", empty: true }];
  await openSup();
  ok("…with no message: “Couldn't load the rules.”", text(q("#supUsage .cust-err")) === "Couldn't load the rules.");
  scripted = [{ action: "listSupplies", status: 500, body: { status: "error", message: "Supplies <down>" } }];
  await openSup();
  ok("supplies that can't be read: no totals, the message as text", text(q("#supBody .cust-err")) === "Supplies <down>" && text(id("supTotals")) === "");
  scripted = [{ action: "listSupplies", empty: true }];
  await openSup();
  ok("…with no message: “Couldn't load the supplies.”", text(q("#supBody .cust-err")) === "Couldn't load the supplies.");
  { await openSup();
    const g = gate();
    scripted = [{ action: "listSupplies", gate: g.p, body: { status: "ok", supplies: [{ id: 99, name: "Stale answer", quantity: 1, active: 1 }] } }];
    await openMove("Film", "count"); mq("#supMQty").value = "3"; mq("#supMSave").click(); await pause(40);
    await openMove("Film", "count"); mq("#supMQty").value = "4"; await moveSave();
    g.open(); await pause(30); await idle();
    ok("a slower, older list doesn't replace a newer one", !supRow("Stale answer") && supCells("Film")[2] === "4 sheet"); }

  console.log("\n=== Supplies: without costs, and read only ===");
  asRoles("production");
  await openSup();
  ok("Production (no costs.view): no stock value and no average cost column", totals().length === 2 && !qa("#supBody th").some(th => text(th) === "Avg cost") && supCells("Cut-away <backing>").length === 5);
  ok("…but it can receive, count and adjust", [...supRow("Film").querySelectorAll("button")].map(text).join(",") === "Receive,Count,Adjust,History,Edit");
  await openMove("Film", "receive");
  ok("Receive has no cost box: “Its cost is added by someone who sees costs.”", !mq("#supMCost") && /Its cost is added by someone who sees costs\./.test(text(modal())));
  mq("#supMQty").value = "2"; reset(); await moveSave();
  ok("…and sends no cost (the server uses the average)", of("receiveSupply").length === 1 && !("totalCostCents" in of("receiveSupply")[0]));
  supRow("Cut-away <backing>").querySelector("[data-sup='history']").click(); await wait(() => !!q(".sup-hist")); await idle();
  ok("…its history has no unit cost column", !qa(".sup-hist th").some(th => text(th) === "Unit cost") && histCells(0).length === 7);
  closeModals();
  signInWith(withLevels("production", { "supplies.stock": "read" }), "production");
  await openSup();
  ok("read only: no New supply, and each row has only History", !id("supNew") && supRows().every(r => [...r.querySelectorAll("button")].map(text).join(",") === "History"));
  supRow("Cut-away <backing>").querySelector("[data-sup='history']").click(); await wait(() => !!q(".sup-hist")); await idle();
  ok("…its history has no Void column", !qa(".sup-hist [data-sup-void]").length && histCells(0).length === 6);
  closeModals();
  ok("…the rules are shown but can't be changed (no Add, Save or Remove)", uRows().length === 2 && uRows().every(r => [...r.querySelectorAll("select, input")].every(x => x.disabled)) && !id("supUAdd") && !id("supUSave") && !q("[data-sup-urm]"));
  scripted = [{ action: "listSupplies", body: { status: "ok", supplies: [] } }, { action: "listSupplyUsage", body: { status: "ok", usage: [] } }];
  await openSup();
  ok("…and with none yet it isn't told to add one", text(id("supBody")) === "No supplies yet.");
  asRoles("admin");

  // ==============================================================================================================
  console.log("\n=== Timesheets ===");
  // ==============================================================================================================
  const AUTO = "Closed automatically — check the time";
  d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('CLUB-1','club','Example Club','pat@example.com','${T0}',1), ('CLUB-2','club','Example Club','pat@example.com','${T0}',1);
    INSERT INTO time_entries (id, userId, kind, startedAt, endedAt, orderId, itemId, rateCents, note, editedBy, voidedAt) VALUES
    (1, 5, 'shift', '2026-11-30T14:00:00.000Z', '2026-11-30T22:00:00.000Z', NULL, NULL, NULL, '', '', NULL),
    (2, 5, 'job',   '2026-11-30T15:00:00.000Z', '2026-11-30T17:30:00.000Z', 'CLUB-1', 3, 1800, '', '', NULL),
    (3, 6, 'shift', '2026-12-01T05:30:00.000Z', '2026-12-01T07:30:00.000Z', NULL, NULL, NULL, 'Late <night>', '', NULL),
    (4, 6, 'job',   '2026-12-01T15:00:00.000Z', '2026-12-01T16:00:00.000Z', 'CLUB-2', NULL, NULL, '', 'owner@example.test', '2026-12-01T17:00:00.000Z'),
    (5, 6, 'job',   '2026-12-02T15:00:00.000Z', NULL, 'CLUB-2', 4, NULL, 'On the press', '', NULL),
    (6, 5, 'job',   '2026-12-01T14:00:00.000Z', '2026-12-02T02:00:00.000Z', 'CLUB-1', 3, 1800, '${AUTO}', 'Manager <M>', NULL),
    (7, 6, 'shift', '2026-12-03T13:00:00.000Z', '2026-12-04T06:00:00.000Z', NULL, NULL, NULL, '', '', NULL),
    (8, 5, 'shift', '2026-11-30T05:30:00.000Z', '2026-11-30T06:30:00.000Z', NULL, NULL, NULL, 'Sunday night', '', NULL),
    (9, 6, 'shift', '2026-12-07T05:30:00.000Z', '2026-12-07T06:00:00.000Z', NULL, NULL, NULL, '', '', NULL);`);
  const openTs = async () => { reset(); closeModals(); await w.renderTimesheets(app); await idle(); };
  const tsTotals = () => qa("#tsTotals .gc-total").map(words);
  const sheetRows = () => qa("#tsSheet tbody tr").map(r => [...r.querySelectorAll("td")].map(words));
  const entRows = () => qa("#tsEntries tbody tr");
  const entCells = (i) => [...entRows()[i].querySelectorAll("td")].map(words);
  await openTs();
  ok("the page opens on this week, Monday to Sunday, for everyone", id("tsFrom").value === "2026-11-30" && id("tsTo").value === "2026-12-06" && id("tsUser").value === "" &&
    same(of("getTimesheet"), [{ action: "getTimesheet", from: "2026-11-30", to: "2026-12-06" }]) && same(of("listTimeEntries"), [{ action: "listTimeEntries", from: "2026-11-30", to: "2026-12-06" }]));
  ok("the Person list is everyone the role may list (names as text)", [...id("tsUser").options].map(o => o.value + "=" + o.textContent).join("|") === "=Everyone|1=Owner Example|5=Pat <Example>|6=Sam Example|7=Lee Gone" && usersSent.filter(b => b.action === "list").length === 1);
  ok("the totals: shift time 27:30, job time 14:30, labor $261.00, 1 still running", same(tsTotals(), ["27:30 Shift time hours:minutes", "14:30 Job time hours:minutes", "$261.00 Labor", "1 Still running Clocked in or a job not finished"]));
  ok("by person and day, on the business's days: a shift started 11:30 PM on Monday counts on Monday, one at 11:30 PM Sunday Dec 6 on Dec 6, one at 11:30 PM Sunday Nov 29 not at all",
    same(sheetRows(), [
      ["Pat <Example>", "Mon, Nov 30", "8:00", "2:30", "$45.00"], ["", "Tue, Dec 1", "0:00", "12:00", "$216.00"], ["", "Total", "8:00", "14:30", "$261.00"],
      ["Sam Example", "Mon, Nov 30", "2:00", "0:00", "$0.00"], ["", "Thu, Dec 3", "17:00", "0:00", "$0.00"], ["", "Sun, Dec 6", "0:30", "0:00", "$0.00"], ["", "Total", "19:30", "0:00", "$0.00"]]));
  ok("every entry that started in the dates is listed, voided ones too, oldest first", entRows().length === 8 && entCells(0)[0] === "Pat <Example>" && entCells(7)[2] === "Dec 6 11:30 PM");
  ok("a job: person, kind, start and end on the business's clock, time, order / line, the rate it closed at",
    same(entCells(1).slice(0, 8), ["Pat <Example>", "Job", "Nov 30 9:00 AM", "Nov 30 11:30 AM", "2:30", "CLUB-1 / 3", "$18.00/h", ""]));
  ok("a shift has no job and no rate", entCells(0)[5] === "—" && entCells(0)[6] === "—" && entCells(0)[1] === "Shift");
  ok("a note shows as text", entCells(2)[7] === "Late <night>");
  const rowOf = (startText) => entRows().findIndex(r => text(r.querySelectorAll("td")[2]) === startText);
  const auto = rowOf("Dec 1 8:00 AM"), voided = rowOf("Dec 1 9:00 AM"), running = rowOf("Dec 2 9:00 AM"), long = rowOf("Dec 3 7:00 AM");
  ok("a job closed automatically is marked Check (its note already says why) and shows who changed it, as text",
    entCells(auto)[1] === "Job Check" && entRows()[auto].querySelector(".ts-check").title === AUTO && !entRows()[auto].querySelector("td:nth-child(2) .cap-sub") && entCells(auto)[7] === AUTO + " Changed by Manager <M>" && entCells(auto)[4] === "12:00");
  ok("a shift over 16 hours is marked Check with the reason under it", entCells(long)[1] === "Shift Check Over 16 hours — check the time" && entCells(long)[4] === "17:00");
  ok("a job still running says Running, no time; a job with no line shows the order alone", entCells(running)[3] === "Running" && entCells(running)[4] === "—" && entCells(running)[5] === "CLUB-2 / 4" && entCells(voided)[5] === "CLUB-2");
  ok("a voided entry is marked Void (never Check), greyed, with no buttons", entCells(voided)[1] === "Job Void" && entRows()[voided].classList.contains("cust-row-archived") && !entRows()[voided].querySelector("button"));
  ok("the others have Edit and Void", entRows().filter((r, i) => i !== voided).every(r => [...r.querySelectorAll("button")].map(text).join(",") === "Edit,Void"));
  ok("the note under the page explains shifts, jobs, Check and labor", /A job left running over 12 hours, or a shift over 16 hours, is marked Check for a manager to correct\./.test(text(id("tsPage"))) && /Labor is job time × the person's hourly rate when the entry closed/.test(text(id("tsPage"))) && !q(".ts-off"));
  ok("Export CSV is on", !id("tsCsv").disabled);
  reset(); id("tsCsv").click();
  ok("Export CSV gives two files named by the dates: the days and the entries", csvs.map(c => c.name).join(",") === "timesheet-2026-11-30-to-2026-12-06.csv,timesheet-2026-11-30-to-2026-12-06-entries.csv");
  ok("…the days: person, day, shift and job hours, labor in dollars",
    same(csvs[0].cols, [["person", "Person"], ["day", "Day"], ["shiftHours", "Shift hours"], ["jobHours", "Job hours"], ["labor", "Labor"]]) &&
    same(csvs[0].rows[0], { person: "Pat <Example>", day: "2026-11-30", shiftHours: 8, jobHours: 2.5, labor: 45 }) && csvs[0].rows.length === 5);
  ok("…the entries: times on the business's clock, minutes, order, line, note, void, hourly rate",
    same(csvs[1].cols.map(c => c[1]), ["Person", "Kind", "Started", "Ended", "Minutes", "Order #", "Line", "Note", "Void", "Hourly rate"]) &&
    same(csvs[1].rows[1], { person: "Pat <Example>", kind: "Job", started: "2026-11-30 09:00", ended: "2026-11-30 11:30", minutes: 150, orderId: "CLUB-1", itemId: 3, note: "", void: "", rate: 18 }) &&
    csvs[1].rows[running].ended === "" && csvs[1].rows[running].minutes === "" && csvs[1].rows[voided].void === "yes" && csvs[1].rows[0].rate === "");
  // Filters.
  reset(); choose(id("tsUser"), "6"); await idle();
  ok("choosing a person asks for theirs only", of("getTimesheet")[0].userId === 6 && of("listTimeEntries")[0].userId === 6 && entRows().length === 5 && sheetRows().every(r => r[0] === "" || r[0] === "Sam Example"));
  reset(); id("tsLastWeek").click(); await idle();
  ok("Last week: Nov 23 to Nov 29, still Sam's", id("tsFrom").value === "2026-11-23" && id("tsTo").value === "2026-11-29" && of("getTimesheet")[0].from === "2026-11-23" && of("getTimesheet")[0].userId === 6);
  ok("…nothing: “No time recorded in these dates.”, “No entries in these dates.”, CSV off", text(id("tsSheet")) === "No time recorded in these dates." && text(id("tsEntries")) === "No entries in these dates." && id("tsCsv").disabled &&
    tsTotals()[3] === "0 Still running");
  choose(id("tsUser"), ""); await idle();
  ok("everyone last week: the Sunday-night shift that started before Monday", entRows().length === 1 && entCells(0)[7] === "Sunday night" && entCells(0)[2] === "Nov 29 11:30 PM");
  reset(); id("tsThisWeek").click(); await idle();
  ok("This week comes back", id("tsFrom").value === "2026-11-30" && of("getTimesheet")[0].to === "2026-12-06");
  reset(); choose(id("tsFrom"), "2026-12-02"); await idle();
  ok("a new From asks again from that day", of("getTimesheet")[0].from === "2026-12-02" && of("getTimesheet")[0].to === "2026-12-06");
  reset(); choose(id("tsTo"), "2026-12-01"); await idle();
  ok("a To before the From moves the From back to it", id("tsFrom").value === "2026-12-01" && same([of("getTimesheet")[0].from, of("getTimesheet")[0].to], ["2026-12-01", "2026-12-01"]));
  reset(); choose(id("tsFrom"), "2026-12-05"); await idle();
  ok("a From after the To moves the To up to it", id("tsTo").value === "2026-12-05" && same([of("getTimesheet")[0].from, of("getTimesheet")[0].to], ["2026-12-05", "2026-12-05"]));
  reset(); choose(id("tsFrom"), ""); await pause(20);
  ok("a From cleared asks for nothing", of("getTimesheet").length === 0);
  choose(id("tsFrom"), "2026-12-02"); choose(id("tsTo"), "2026-12-02"); choose(id("tsUser"), "6"); await idle();
  ok("a day with only a running job: no days, one entry, so the CSV is on", text(id("tsSheet")) === "No time recorded in these dates." && entRows().length === 1 && !id("tsCsv").disabled);
  reset(); id("tsCsv").click();
  ok("…and gives the entries file alone", csvs.map(c => c.name).join(",") === "timesheet-2026-12-02-to-2026-12-02-entries.csv");
  reset(); fire(id("tsFilters"), "submit"); await idle();
  ok("the form's submit (Enter) asks again", of("getTimesheet").length === 1);
  id("tsThisWeek").click(); choose(id("tsUser"), ""); await idle();
  // Edit.
  const tsSave = async () => { mq("#tsESave").click(); await idle(); return mq("#tsEErr") ? mq("#tsEErr").textContent : ""; };
  reset(); entRows()[0].querySelector("[data-ts-edit]").click(); await wait(() => !!mq("#tsEStart"));
  ok("Edit a shift: “Shift — Pat <Example>”, its start and end on the business's clock, at most 16 hours",
    modalTitle() === "Shift — Pat <Example>" && mq("#tsEStart").value === "2026-11-30T08:00" && mq("#tsEEnd").value === "2026-11-30T16:00" && /At most 16 hours\. Times are on the business's clock\./.test(text(modal())) && !/still running/.test(text(modal())));
  mq("#tsEStart").value = "";
  ok("no start: “Give the start date and time.”", (await tsSave()) === "Give the start date and time." && of("saveTimeEntry").length === 0);
  mq("#tsEStart").value = "2026-11-30T08:00"; mq("#tsEEnd").value = "2026-11-30T07:59";
  ok("an end before the start: “The end can't be before the start.”", (await tsSave()) === "The end can't be before the start.");
  mq("#tsEEnd").value = "2026-12-01T00:01";
  ok("a shift over 16 hours: “A shift is at most 16 hours.”", (await tsSave()) === "A shift is at most 16 hours.");
  mq("#tsEEnd").value = "2026-11-30T15:00"; mq("#tsENote").value = " Left <early> ";
  reset(); await tsSave();
  ok("saved: start and end as UTC times (8 AM and 3 PM Chicago), the note trimmed: “Entry saved.”",
    same(of("saveTimeEntry"), [{ action: "saveTimeEntry", entry: { id: 1, startedAt: "2026-11-30T14:00:00.000Z", endedAt: "2026-11-30T21:00:00.000Z", note: "Left <early>" } }]) && lastToast().m === "Entry saved." && !modal());
  ok("…read again: the shift is 7:00 and shows who changed it", entCells(0)[4] === "7:00" && entCells(0)[7] === "Left <early> Changed by owner@example.test" && of("getTimesheet").length === 1);
  reset(); entRows()[running].querySelector("[data-ts-edit]").click(); await wait(() => !!mq("#tsEStart"));
  ok("Edit a running job: “Job — Sam Example”, the end blank (still running), at most 24 hours", modalTitle() === "Job — Sam Example" && mq("#tsEEnd").value === "" && /Ended \(blank: still running\)/.test(text(modal())) && /At most 24 hours\./.test(text(modal())));
  mq("#tsEEnd").value = "2026-12-03T09:01";
  ok("a job over 24 hours: “A job entry is at most 24 hours.”", (await tsSave()) === "A job entry is at most 24 hours.");
  mq("#tsEEnd").value = "";
  scripted = [{ action: "saveTimeEntry", status: 400, body: { status: "error", message: "Not <now>" } }];
  ok("a refusal stays in the window, Save enabled again", (await tsSave()) === "Not <now>" && !mq("#tsESave").disabled);
  scripted = [{ action: "saveTimeEntry", empty: true }];
  ok("…with no message: “Couldn't save.”", (await tsSave()) === "Couldn't save.");
  reset(); await tsSave();
  ok("left blank, the end is sent as none (still running)", of("saveTimeEntry")[0].entry.endedAt === null && of("saveTimeEntry")[0].entry.note === "On the press");
  reset(); entRows()[1].querySelector("[data-ts-edit]").click(); await wait(() => !!mq("#tsEStart"));
  mq("#tsECancel").click(); await pause(10);
  ok("Cancel closes the window, nothing sent", !modal() && of("saveTimeEntry").length === 0);
  // Void.
  entRows()[1].querySelector("[data-ts-void]").click();
  ok("Void a job asks first: its time no longer counts toward the job's labor", (await answer(false)) === "Void this job entry?\n\nIts time no longer counts toward the job's labor. It stays on this page, marked void." && of("voidTimeEntry").length === 0);
  entRows()[0].querySelector("[data-ts-void]").click();
  ok("…a shift: “Void this shift?”", (await answer(false)) === "Void this shift?\n\nIts time no longer counts. It stays on this page, marked void.");
  reset(); entRows()[1].querySelector("[data-ts-void]").click(); await answer(true); await idle();
  ok("yes voids it: “Voided.”, read again, the job's labor gone from the totals", same(of("voidTimeEntry"), [{ action: "voidTimeEntry", id: 2 }]) && lastToast().m === "Voided." && entCells(1)[1] === "Job Void" && tsTotals()[2] === "$216.00 Labor");
  scripted = [{ action: "voidTimeEntry", status: 400, body: { status: "error", message: "Gone <already>" } }];
  entRows()[0].querySelector("[data-ts-void]").click(); await answer(true); await idle();
  ok("a refused void: “Couldn't void it: Gone <already>”, the button enabled again", lastToast().m === "Couldn't void it: Gone <already>" && lastToast().err && !entRows()[0].querySelector("[data-ts-void]").disabled);
  scripted = [{ action: "voidTimeEntry", empty: true }];
  entRows()[0].querySelector("[data-ts-void]").click(); await answer(true); await idle();
  ok("…with no message: “Couldn't void it: unknown error”", lastToast().m === "Couldn't void it: unknown error");
  // Odd answers and failures.
  scripted = [{ action: "getTimesheet", status: 500, body: { status: "error", message: "Sheet <down>" } }];
  await openTs();
  ok("a timesheet the server can't give: its message as text, no totals or entries", text(q("#tsSheet .cust-err")) === "Sheet <down>" && text(id("tsTotals")) === "" && text(id("tsEntries")) === "" && id("tsCsv").disabled);
  scripted = [{ action: "listTimeEntries", empty: true }];
  await openTs();
  ok("…with no message: “Couldn't load the timesheet.”", text(q("#tsSheet .cust-err")) === "Couldn't load the timesheet.");
  scripted = [{ action: "getTimesheet", body: { status: "ok", timesheet: { rows: [{ userId: 9, day: "2026-12-01", shiftMinutes: 61, jobMinutes: 0, laborCents: null }] } } },
    { action: "listTimeEntries", body: [{ id: 50, userId: 9, kind: "odd", startedAt: "2026-12-01T15:00:00.000Z", endedAt: "2026-12-01T14:00:00.000Z" }] }];
  usersRefuse = true;
  await openTs();
  ok("users that can't be listed: the Person list is filled from the answers (an unnamed one is “User 9”)", [...id("tsUser").options].map(o => o.value + "=" + o.textContent).join("|") === "=Everyone|9=User 9");
  ok("a timesheet's “rows” are read; no labor is a dash; an end before the start has no time; an unknown kind shows as sent",
    same(sheetRows()[0], ["User 9", "Tue, Dec 1", "1:01", "0:00", "—"]) && entCells(0)[1] === "odd" && entCells(0)[4] === "—");
  scripted = [{ action: "getTimesheet", body: { status: "ok", days: [], people: [{ userId: 5, name: "Pat <Example>" }] } }, { action: "listTimeEntries", body: { status: "ok", entries: [] } }];
  choose(id("tsUser"), "9"); await idle();
  ok("the people named in an answer are added, and the person chosen stays chosen", [...id("tsUser").options].map(o => o.value).join(",") === ",9,5" && id("tsUser").value === "9");
  usersRefuse = false;
  await openTs();
  ok("the chosen person is kept while the admin is open, even one the list doesn't have", id("tsUser").value === "9" && of("getTimesheet")[0].userId === 9 && [...id("tsUser").options].pop().textContent === "User 9");
  choose(id("tsUser"), ""); await idle();
  { const g = gate();
    scripted = [{ action: "getTimesheet", gate: g.p, body: { status: "ok", timesheet: { days: [{ userId: 5, name: "Stale", day: "2026-12-01", shiftMinutes: 1 }] } } }];
    choose(id("tsUser"), "5"); await pause(30);
    choose(id("tsUser"), "6"); await idle();
    g.open(); await pause(30); await idle();
    ok("a slower, older answer doesn't replace a newer one", !/Stale/.test(text(id("tsSheet"))) && /Sam Example/.test(text(id("tsSheet"))));
    choose(id("tsUser"), ""); await idle(); }
  // Without costs, read only, the switch.
  signInWith(withLevels("manager", { "costs.view": "none" }), "manager");
  globalThis.__role428 = "manager";
  await openTs();
  ok("without costs.view: no Labor total or column, no rate column, no labor sentence", tsTotals().length === 3 && !qa("#tsSheet th, #tsEntries th").some(th => /Labor|Rate/.test(text(th))) &&
    !/Labor is job time/.test(text(id("tsPage"))) && sheetRows()[0].length === 4);
  reset(); id("tsCsv").click();
  ok("…and the CSV has no labor or rate", !csvs[0].cols.some(c => c[0] === "labor") && !csvs[1].cols.some(c => c[0] === "rate") && !("labor" in csvs[0].rows[0]));
  signInWith(withLevels("manager", { "time.manage": "read" }), "manager");
  await openTs();
  ok("read only on Timesheets: no Edit or Void", entRows().length > 0 && !q("#tsEntries [data-ts-edit], #tsEntries [data-ts-void]"));
  asRoles("admin");
  features({ timeClock: "yes" }); globalThis.__f428 = { timeClock: true };
  await openTs();
  ok("the Time clock not switched on: the page says so, with a link to Global settings → Features for one who can open it", /^The Time clock is switched off, so nobody can clock in and no job time is recorded\. Turn it on under Global settings → Features\. What was recorded before is below\.$/.test(text(q(".ts-off"))) &&
    q(".ts-off a").getAttribute("href") === "#settings");
  signInWith(withLevels("manager", { "settings.global": "none" }), "manager");
  await openTs();
  ok("…and for one who can't, says an admin can", /An admin can turn it on under Global settings → Features\./.test(text(q(".ts-off"))) && !q(".ts-off a"));
  asRoles("admin");
  features({ timeClock: true });

  // ==============================================================================================================
  console.log("\n=== The menu bar's Clock in button ===");
  // ==============================================================================================================
  const clockBtns = () => qa("#adminNav .admin-nav-clock-btn");
  const navAgain = async () => { w.renderAdminNav(); await idle(); };
  const freshClock = () => w.eval("_navClock.at = 0; _navClock.status = null;");
  w.location.hash = "#home"; await idle();
  features({ timeClock: false }); freshClock();
  reset(); await navAgain();
  ok("the Time clock off: no button, and nothing asked", clockBtns().length === 0 && of("myTimeStatus").length === 0);
  features({ timeClock: true });
  signInWith(withLevels("admin", { "time.clock": "read" }));
  reset(); await navAgain();
  ok("a role with only Read on its own time: no button", clockBtns().length === 0 && of("myTimeStatus").length === 0);
  w.eval(roles.asRole("admin", { name: "Tester" })); globalThis.__role428 = "admin";
  reset(); await navAgain();
  ok("a sign-in the server hasn't named yet (no user id): no button", clockBtns().length === 0);
  asRoles("admin");
  { const g = gate();
    scripted = [{ action: "myTimeStatus", gate: g.p, body: { status: "ok", time: { clockedIn: false, shift: null, openJobs: [] } } }];
    freshClock(); reset(); w.renderAdminNav(); await pause(20);
    ok("while it asks, the button reads “Clock in…” and is off", clockBtns().length === 2 && clockBtns().every(b => text(b) === "Clock in…" && b.disabled));
    g.open(); await idle(); }
  ok("then “Clock in”, in the menu row and beside the phone menu", clockBtns().length === 2 && clockBtns().every(b => text(b) === "Clock in" && !b.disabled && b.title === "Clock in: start your shift" && !b.classList.contains("on")) &&
    !!q("#adminNav .admin-nav-row .admin-nav-clock") && q("#adminNav .admin-nav-mobile > .admin-nav-clock + .admin-nav-menu") !== null && of("myTimeStatus").length === 1);
  reset(); await navAgain();
  ok("drawn again within a few minutes it doesn't ask again", of("myTimeStatus").length === 0 && clockBtns().length === 2);
  w.eval("_navClock.at = Date.now() - 6 * 60 * 1000;");
  reset(); await navAgain();
  ok("after five minutes it asks again (a clock-out on another device shows)", of("myTimeStatus").length === 1);
  reset(); clockBtns()[0].click(); await idle();
  ok("Clock in: clocks in, “Clocked in at <time>.”, and asks again", of("clockIn").length === 1 && /^Clocked in at \d{1,2}:\d{2}\s[AP]M\.$/.test(lastToast().m) && !lastToast().err && of("myTimeStatus").length === 1);
  ok("…the button now reads “Clocked in 0:00 · Clock out”, marked on", clockBtns().every(b => text(b) === "Clocked in 0:00 · Clock out" && b.classList.contains("on") && b.title === "Clock out: end your shift"));
  ok("…and a timer keeps its minutes going", w.eval("!!_navClock.timer"));
  { const was = w.eval("JSON.stringify(_navClock.status)");
    w.eval("_navClock.status = { clockedIn: true, shift: null, openJobs: [] }; _navClock.at = Date.now();");
    await navAgain();
    ok("an answer saying clocked in with no shift reads “Clocked in · Clock out” (no time), marked on", clockBtns().length === 2 && clockBtns().every(b => text(b) === "Clocked in · Clock out" && b.classList.contains("on")));
    w.eval("_navClock.status = " + was + ";"); await navAgain(); }
  ok("…the shift is open on the server for the signed-in user", d1.q("SELECT COUNT(*) AS n FROM time_entries WHERE userId = 1 AND kind = 'shift' AND endedAt IS NULL")[0].n === 1);
  reset(); clockBtns()[0].click(); await idle();
  ok("Clock out with no job running asks nothing: “Clocked out at <time>.”", of("clockOut").length === 1 && /^Clocked out at \d{1,2}:\d{2}\s[AP]M\.$/.test(lastToast().m) && clockBtns().every(b => text(b) === "Clock in") && w.eval("_navClock.timer === null"));
  await must({ action: "clockIn" });
  d1._raw.exec(`INSERT INTO time_entries (userId, kind, startedAt, orderId, itemId) VALUES (1, 'job', '${new Date(Date.now() - 600000).toISOString()}', 'CLUB-1', 3)`);
  freshClock(); reset(); await navAgain();
  reset(); clockBtns()[0].click();
  ok("with a job running, Clock out asks first: “The job you started is stopped too.”", (await answer(false)) === "Clock out?\n\nThe job you started is stopped too." && of("clockOut").length === 0);
  await idle();
  d1._raw.exec(`INSERT INTO time_entries (userId, kind, startedAt, orderId, itemId) VALUES (1, 'job', '${new Date(Date.now() - 300000).toISOString()}', 'CLUB-2', 4)`);
  freshClock(); await navAgain();
  reset(); clockBtns()[0].click();
  ok("…two: “2 jobs you started are stopped too.”", (await answer(true)) === "Clock out?\n\n2 jobs you started are stopped too.");
  await idle();
  ok("…yes clocks out, and the jobs end with it", of("clockOut").length === 1 && d1.q("SELECT COUNT(*) AS n FROM time_entries WHERE userId = 1 AND endedAt IS NULL")[0].n === 0 && clockBtns().every(b => text(b) === "Clock in"));
  scripted = [{ action: "myTimeStatus", body: { status: "ok", time: { clockedIn: true, shift: { startedAt: new Date(Date.now() - 125 * 60000 - 5000).toISOString() }, openJobs: [] } } }];
  freshClock(); await navAgain();
  ok("a shift started 2 h 5 min ago reads “Clocked in 2:05 · Clock out”", clockBtns().every(b => text(b) === "Clocked in 2:05 · Clock out"));
  scripted = [{ action: "myTimeStatus", body: { status: { clockedIn: true, shift: { startedAt: "not a time" } } } }];
  freshClock(); await navAgain();
  ok("an answer under “status” is read too; a start that isn't a time counts as 0:00", clockBtns().every(b => text(b) === "Clocked in 0:00 · Clock out"));
  scripted = [{ action: "myTimeStatus", body: { clockedIn: true, shift: {} } }];
  freshClock(); await navAgain();
  ok("…and one at the top level (a shift with no start: no time shown)", clockBtns().every(b => text(b) === "Clocked in · Clock out"));
  scripted = [{ action: "clockOut", status: 400, body: { status: "error", message: "Not <now>" } }];
  reset(); clockBtns()[0].click(); await idle();
  ok("a refused clock out: “Couldn't clock out: Not <now>”", lastToast().m === "Couldn't clock out: Not <now>" && lastToast().err && !clockBtns()[0].disabled);
  scripted = [{ action: "myTimeStatus", status: 500, body: { status: "error", message: "down" } }];
  freshClock(); await navAgain();
  ok("a status the server can't give: “Clock in”", clockBtns().every(b => text(b) === "Clock in" && !b.disabled));
  scripted = [{ action: "clockIn", empty: true }];
  reset(); clockBtns()[0].click(); await idle();
  ok("a clock in that fails with no message: “Couldn't clock in: unknown error”", lastToast().m === "Couldn't clock in: unknown error" && lastToast().err);
  reset(); w.eval("_navClock.busy = true;"); clockBtns()[0].click(); await idle();
  ok("a click while one is on its way does nothing", of("clockIn").length === 0 && of("clockOut").length === 0);
  w.eval("_navClock.busy = false;");
  scripted = [{ action: "myTimeStatus", body: { status: "ok", time: { clockedIn: true, shift: { startedAt: new Date().toISOString() } } } }];
  freshClock(); await navAgain();
  ok("(clocked in, the timer is running)", w.eval("!!_navClock.timer"));
  features({ timeClock: false }); await navAgain();
  ok("switching the Time clock off takes the button away and stops the timer", clockBtns().length === 0 && w.eval("_navClock.timer === null"));
  features({ timeClock: true });
  scripted = [{ action: "myTimeStatus", body: { status: "ok", time: { clockedIn: true, shift: { startedAt: new Date().toISOString() } } } }];
  freshClock(); await navAgain();
  reset(); w.eval('adminKey = "another";'); await navAgain(); w.eval('adminKey = "cookie";');
  ok("another sign-in forgets the last one's status and asks again", of("myTimeStatus").length === 1);
  await must({ action: "clockOut" }).catch(() => null);
  features({ timeClock: false }); await navAgain(); features({ timeClock: true });

  // ==============================================================================================================
  console.log("\n=== Global settings → Scheduling ===");
  // ==============================================================================================================
  const drawSettings = async () => { reset(); await w.renderGlobalSettings(app); await wait(() => !!id("gPayCard")); await idle(); };
  const saveSettings = async () => { reset(); await w.submitGlobalSettings(); await idle(); return of("saveGlobalSettingsAll"); };
  const errNow = () => id("globalSettingsError") ? id("globalSettingsError").textContent : "";
  const setupBox = (k) => q(`.gCapSetup[data-type="${k}"]`), perBox = (k) => q(`.gCapPer[data-type="${k}"]`);
  await drawSettings();
  ok("the page reads the Scheduling settings", of("getCapacitySettings").length === 1);
  ok("a “Scheduling” section linking to the Capacity calendar, saying jobs round up to whole chunks", !!id("gCapSection") && text(id("gCapSection")) === "Scheduling" &&
    !!q("#adminPanel a[href='#capacity']") && /Every job is rounded up to whole chunks — people time and machine time separately\./.test(text(id("adminPanel"))));
  ok("the defaults: 15-minute chunks (of 10, 15, 20), 2 minutes handling, 700 stitches a minute, 5 lead days, 6 weeks, Monday to Friday",
    id("gCapChunk").value === "15" && [...id("gCapChunk").options].map(o => o.textContent).join(",") === "10 minutes,15 minutes,20 minutes" && id("gCapPeople").value === "2" && id("gCapSpm").value === "700" &&
    id("gCapLead").value === "5" && id("gCapWeeks").value === "6" && qa(".gCapShip").map(b => b.value + (b.checked ? "*" : "")).join(",") === "mon*,tue*,wed*,thu*,fri*,sat,sun");
  ok("a row per switched-on type: Embroidery (setup 10, machine time 0, explained) and DTF transfer (5, 0.5)",
    qa(".cap-set-types tbody tr").map(r => text(r.querySelector("td"))).join(",") === "Embroidery,DTF transfer" && setupBox("embroidery").value === "10" && perBox("embroidery").value === "0" &&
    /comes from the stitch count/.test(perBox("embroidery").title) && setupBox("dtf").value === "5" && perBox("dtf").value === "0.5" && !perBox("dtf").title);
  id("gCapChunk").value = "20"; id("gCapPeople").value = "1.5"; id("gCapSpm").value = "800"; setupBox("embroidery").value = "12"; perBox("embroidery").value = "";
  setupBox("dtf").value = ""; perBox("dtf").value = "0.75"; id("gCapLead").value = "3"; id("gCapWeeks").value = "4";
  q(".gCapShip[value='fri']").checked = false; q(".gCapShip[value='sat']").checked = true;
  let saves = await saveSettings();
  { const c = saves.length === 1 && saves[0].settings.capacity;
    ok("Save sends the section in the one saveGlobalSettingsAll: chunk 20, 1.5 minutes, 800, 3 days, 4 weeks, Mon–Thu and Saturday",
      !!c && c.chunkMinutes === 20 && c.defaultPeopleMinutes === 1.5 && c.defaultStitchesPerMinute === 800 && c.blankLeadDays === 3 && c.planWeeks === 4 && same(c.shipDays, ["mon", "tue", "wed", "thu", "sat"]) && errNow() === "");
    ok("…blank minutes are 0; the switched-off types' minutes go back as they were saved",
      !!c && same(c.typeMinutes.embroidery, { setup: 12, perPiece: 0 }) && same(c.typeMinutes.dtf, { setup: 0, perPiece: 0.75 }) && same(c.typeMinutes.screenprint, { setup: 30, perPiece: 0.5 }) && same(c.typeMinutes.sublimation, { setup: 5, perPiece: 1.5 })); }
  { const s = (await must({ action: "getCapacitySettings" })).capacity;
    ok("…and the server keeps them", s.chunkMinutes === 20 && s.planWeeks === 4 && same(s.shipDays, ["mon", "tue", "wed", "thu", "sat"]) && same(s.typeMinutes.dtf, { setup: 0, perPiece: 0.75 })); }
  await drawSettings();
  ok("drawn again, they read back", id("gCapChunk").value === "20" && id("gCapPeople").value === "1.5" && setupBox("embroidery").value === "12" && perBox("dtf").value === "0.75" && q(".gCapShip[value='sat']").checked && !q(".gCapShip[value='fri']").checked);
  const BAD = [
    ["the chunk", () => { const o = d.createElement("option"); o.value = "25"; id("gCapChunk").appendChild(o); id("gCapChunk").value = "25"; }, "the chunk is 10, 15 or 20 minutes."],
    ["no handling", () => { id("gCapPeople").value = ""; }, "handling per piece is 0 to 600 minutes."],
    ["601 minutes handling", () => { id("gCapPeople").value = "601"; }, "handling per piece is 0 to 600 minutes."],
    ["49 stitches a minute", () => { id("gCapSpm").value = "49"; }, "stitches per minute is a whole number from 50 to 3,000."],
    ["700.5 stitches a minute", () => { id("gCapSpm").value = "700.5"; }, "stitches per minute is a whole number from 50 to 3,000."],
    ["61 lead days", () => { id("gCapLead").value = "61"; }, "the blank lead time is a whole number of days from 0 to 60."],
    ["1.5 lead days", () => { id("gCapLead").value = "1.5"; }, "the blank lead time is a whole number of days from 0 to 60."],
    ["0 weeks", () => { id("gCapWeeks").value = "0"; }, "plan ahead is 1 to 12 weeks."],
    ["13 weeks", () => { id("gCapWeeks").value = "13"; }, "plan ahead is 1 to 12 weeks."],
    ["a setup of 1.5", () => { setupBox("embroidery").value = "1.5"; }, "Embroidery: setup is a whole number of minutes from 0 to 600."],
    ["a setup of 601", () => { setupBox("dtf").value = "601"; }, "DTF transfer: setup is a whole number of minutes from 0 to 600."],
    ["121 minutes a piece", () => { perBox("dtf").value = "121"; }, "DTF transfer: machine time per piece is 0 to 120 minutes."],
    ["no ship day", () => { qa(".gCapShip").forEach(b => { b.checked = false; }); }, "tick at least one day you ship."],
  ];
  for (const [label, spoil, msg] of BAD) {
    await drawSettings(); spoil();
    saves = await saveSettings();
    ok(`${label}: “Nothing was saved. Scheduling: ${msg}”`, saves.length === 0 && errNow() === "Nothing was saved. Scheduling: " + msg);
  }
  await drawSettings();
  q('#adminPanel input[data-feature="scheduling"]').checked = false;
  saves = await saveSettings();
  ok("with Scheduling unticked on the same form, the section isn't sent", saves.length === 1 && !("capacity" in saves[0].settings) && saves[0].settings.features.scheduling === false);
  await drawSettings();
  ok("Scheduling switched off: the settings aren't asked for and the section isn't drawn", of("getCapacitySettings").length === 0 && !id("gCapSection"));
  await must({ action: "updateFeatures", features: { scheduling: true } });
  signInWith(withLevels("admin", { "settings.global": "read" }));
  await drawSettings(); saves = await saveSettings();
  ok("a role that can only read Global settings sees the section but sends none", !!id("gCapSection") && saves.length === 1 && !("capacity" in saves[0].settings));
  asRoles("admin");
  scripted = [{ action: "getCapacitySettings", status: 500, body: { status: "error", message: "down" } }];
  await drawSettings();
  ok("settings the server can't give: no section, so the defaults can't be saved over the real ones", !id("gCapSection") && !("capacity" in ((await saveSettings())[0] || { settings: {} }).settings));
  scripted = [{ action: "getCapacitySettings", body: { status: "ok", capacity: { chunkMinutes: 25 } } }];
  await drawSettings();
  ok("a chunk the page doesn't know: no section", !id("gCapSection"));
  scripted = [{ action: "getCapacitySettings", body: { status: "ok", settings: { chunkMinutes: 10, typeMinutes: { embroidery: { setup: 1, perPiece: 0 } } } } }];
  await drawSettings();
  ok("settings sent as “settings” are read; a type with none saved has blank boxes; no ship days saved means Monday to Friday",
    id("gCapChunk").value === "10" && setupBox("embroidery").value === "1" && setupBox("dtf").value === "" && id("gCapPeople").value === "" && qa(".gCapShip:checked").length === 5);
  scripted = [{ action: "getCapacitySettings", body: { status: "ok", chunkMinutes: 15, shipDays: ["sun"] } }];
  await drawSettings();
  ok("…and at the top level", id("gCapChunk").value === "15" && qa(".gCapShip:checked").map(b => b.value).join(",") === "sun");

  // ==============================================================================================================
  console.log("\n=== A machine's speed and heads ===");
  // ==============================================================================================================
  reset(); closeModals();
  let doneCalls = 0;
  w.showMachineFormModal_(null, [], () => { doneCalls++; }); await pause(10);
  const mchSave = async () => { mq("#mchfSave").click(); await idle(); return mq("#mchfErr") ? mq("#mchfErr").textContent : ""; };
  ok("a new machine: Stitches per minute (optional, blank is the Scheduling default) and Heads (1)",
    !!mq("#mchfSpm") && mq("#mchfSpm").value === "" && mq("#mchfSpm").placeholder === "the Scheduling default" && mq("#mchfHeads").value === "1" && /Used by the Capacity calendar/.test(text(modal())));
  mq("#mchfName").value = "Machine B";
  for (const bad of ["49", "3001", "75.5"]) { mq("#mchfSpm").value = bad; ok(`speed “${bad}”: “Stitches per minute is a whole number from 50 to 3,000, or blank.”`, (await mchSave()) === "Stitches per minute is a whole number from 50 to 3,000, or blank." && of("saveMachine").length === 0); }
  mq("#mchfSpm").value = "";
  for (const bad of ["0", "51", "1.5"]) { mq("#mchfHeads").value = bad; ok(`heads “${bad}”: “Heads is a whole number from 1 to 50.”`, (await mchSave()) === "Heads is a whole number from 1 to 50."); }
  mq("#mchfHeads").value = "";
  reset(); await mchSave();
  ok("saved: no speed (the default) and blank heads as 1", of("saveMachine").length === 1 && of("saveMachine")[0].machine.stitchesPerMinute === null && of("saveMachine")[0].machine.heads === 1 && lastToast().m === "Machine created." && doneCalls === 1);
  const m2 = d1.q("SELECT * FROM machines WHERE name = 'Machine B'")[0];
  ok("…kept on the server that way", !!m2 && m2.stitchesPerMinute === null && m2.heads === 1);
  w.showMachineFormModal_({ id: m2.id, name: "Machine B", needleCount: 15, ipAddress: "", embDir: "/EMB", macAddress: "", notes: "", hoopIds: [], stitchesPerMinute: 900, heads: 4 }, [], () => {}); await pause(10);
  ok("editing shows its speed and heads", mq("#mchfSpm").value === "900" && mq("#mchfHeads").value === "4");
  mq("#mchfSpm").value = "1200"; mq("#mchfHeads").value = "6";
  reset(); await mchSave();
  ok("…and saves the new ones", of("saveMachine")[0].machine.stitchesPerMinute === 1200 && of("saveMachine")[0].machine.heads === 6 && same(d1.q("SELECT stitchesPerMinute, heads FROM machines WHERE id = ?", m2.id)[0], { stitchesPerMinute: 1200, heads: 6 }));
  w.showMachineFormModal_({ id: m2.id, name: "Machine B", needleCount: 15, ipAddress: "", embDir: "/EMB", macAddress: "", notes: "", hoopIds: [], stitchesPerMinute: null }, [], () => {}); await pause(10);
  ok("a machine with no speed and no heads on file shows blank and 1", mq("#mchfSpm").value === "" && mq("#mchfHeads").value === "1");
  closeModals();
  w.agentFetch_ = async () => ({ ok: true, status: 200, json: async () => ({ status: "ok", machines: [{ model: "Model X", ip: "10.0.0.9", mac: "AA:BB:CC:00:11:99" }] }) });
  const scanAssign = async (machine) => {
    w._mchCtx = { machines: [machine] };
    reset(); closeModals();
    w.showMachineScanModal_([], () => {}); await wait(() => !!q(".mchScanAssignSelect"));
    choose(q(".mchScanAssignSelect"), String(machine.id)); await idle();
    return of("saveMachine")[0];
  };
  { const s = await scanAssign({ id: m2.id, name: "Machine B", needleCount: 15, embDir: "/EMB", notes: "", hoopIds: [], macAddress: "", stitchesPerMinute: 1200, heads: 6 });
    ok("a scan linked to a machine keeps its speed and heads", !!s && s.machine.stitchesPerMinute === 1200 && s.machine.heads === 6 && s.machine.ipAddress === "10.0.0.9"); }
  { const s = await scanAssign({ id: m2.id, name: "Machine B", needleCount: 15, embDir: "/EMB", notes: "", hoopIds: [], macAddress: "" });
    ok("…and one from a server that never sent them sends neither", !!s && !("stitchesPerMinute" in s.machine) && !("heads" in s.machine)); }
  closeModals();

  // ==============================================================================================================
  console.log("\n=== A user's hourly rate ===");
  // ==============================================================================================================
  const openUsers = async () => { reset(); await w.renderUsers(app); await wait(() => !!id("usersTable")); await idle(); };
  const rateWrapShown = () => !!id("userRateWrap") && id("userRateWrap").style.display !== "none";
  await openUsers();
  ok("an admin's user form has an Hourly rate ($) box, hidden while adding", !!id("userRate") && /Hourly rate \(\$\)/.test(text(id("userRateWrap"))) && !rateWrapShown() &&
    /× this rate is the labor in Profit per job \(while the Time clock is on\)/.test(text(id("userRateWrap"))));
  w.usersEdit_(5);
  ok("editing Pat shows the rate, $18.00", rateWrapShown() && id("userRate").value === "18.00" && !id("userRate").disabled);
  ok("…unchanged, it isn't sent", same(w.usersRateTyped_(), {}));
  for (const [typed, want] of [["19.5", { cents: 1950 }], ["$20", { cents: 2000 }], ["1000", { cents: 100000 }], ["0", { cents: 0 }], ["", { cents: null }],
    ["1000.01", { error: "The hourly rate is an amount from $0 to $1,000, like 18.50." }], ["12.345", { error: "The hourly rate is an amount from $0 to $1,000, like 18.50." }], ["abc", { error: "The hourly rate is an amount from $0 to $1,000, like 18.50." }]]) {
    id("userRate").value = typed;
    ok(`a rate of “${typed}” is ${want.error ? "refused" : want.cents === null ? "no rate" : want.cents + " cents"}`, same(w.usersRateTyped_(), want));
  }
  id("userRate").value = "21.25";
  reset(); await w.usersSave_(); await idle();
  ok("Save sends the rate in cents with the user's change", usersSent.some(b => b.action === "update" && b.id === 5 && b.hourlyRateCents === 2125) && lastToast().m === "Saved.");
  w.usersEdit_(5); id("userRate").value = "abc";
  reset(); await w.usersSave_(); await idle();
  ok("a rate that isn't an amount isn't saved: the reason is shown and the box focused", !usersSent.some(b => b.action === "update") && lastToast().err && lastToast().m === "The hourly rate is an amount from $0 to $1,000, like 18.50." && d.activeElement === id("userRate"));
  w.usersEdit_(5);
  reset(); await w.usersSave_(); await idle();
  ok("unchanged, the save carries no rate", usersSent.some(b => b.action === "update" && b.id === 5 && !("hourlyRateCents" in b)));
  w.usersEdit_(6);
  ok("someone with no rate shows a blank box", rateWrapShown() && id("userRate").value === "");
  w.usersEdit_(1);
  ok("an admin may set their own", rateWrapShown() && !id("userRate").disabled);
  w.usersEdit_(null);
  ok("back to adding, it is hidden and not sent", !rateWrapShown() && id("userRate").disabled && same(w.usersRateTyped_(), {}));
  signInWith(withLevels("admin", { "settings.users": "edit" }));
  await openUsers();
  w.usersEdit_(1);
  ok("anyone else can't set their own (hidden, off)", !rateWrapShown() && id("userRate").disabled && same(w.usersRateTyped_(), {}));
  w.usersEdit_(5);
  ok("…but can set another's", rateWrapShown() && id("userRate").value === "18.00");
  signInWith(withLevels("admin", { "costs.view": "none" }));
  await openUsers();
  ok("without costs.view there is no rate box at all", !id("userRate") && w.usersRateShown_() === false);
  w.usersEdit_(5);
  ok("…and nothing to send", same(w.usersRateTyped_(), {}));
  asRoles("admin");

  finished = true;
  console.log("\nThe floor admin pages test ran to its end.");
  w.close();
  process.exit(process.exitCode || 0);
})();
