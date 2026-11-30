process.env.TZ = "UTC";
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");

// Phase 9's shop-floor admin pages, the parts test428 leaves unrun: the fallbacks for odd or missing values in an
// answer, a role that can only read, a list that can't be fetched, an answer that comes after the page was left or
// after a newer one, and a stale button. Run in jsdom like test428, with the real orders.js / db.js behind fetch; most
// answers here are given by the test so each odd shape can be sent.
//   Production → Capacity calendar (public/admin-capacity.js), Inventory → Supplies (public/admin-supplies.js) and
//   Settings → Timesheets (public/admin-timeclock.js).
// Invented shops, people and machines only. "Today" is fixed (Sunday 2026-12-06 when a page is first drawn, then
// Wednesday 2026-12-02) and the business is in America/Chicago.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
globalThis.__f434 = {};
globalThis.__role434 = "admin";
const L = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[globalThis.__role434] || null, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do that here.' }, 403);\n" +
  "const adminActor = () => 'owner@example.test';\n" + roles.adminAs({ roleFrom: "globalThis.__role434" }) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  strip(read("functions/_lib/capacity.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { club: 'club' }, orgs: {}, features: globalThis.__f434 });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false;\n" +
  "const sendInvoiceEmail = async () => false, sendEstimateEmail = async () => false, sendGiftCardEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const setMarketingChoice = async () => ({});\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/quickbooks.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost };")();
const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 500) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const TODAY = "2026-12-02";    // a Wednesday
const SUNDAY = "2026-12-06";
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
  const T0 = "2026-11-01T12:00:00.000Z";
  d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"America/Chicago","country":"US"}');
    INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','${T0}','${T0}',1);
    INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (1,'owner@example.test','Owner Example','admin','${T0}','${T0}');
    INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (5,'pat@example.com','Pat <Example>','production','${T0}','${T0}');
    INSERT INTO machines (id, name, needleCount, ipAddress, embDir, createdAt, updatedAt) VALUES (1,'Machine A',15,'','/EMB','${T0}','${T0}');`);

  // ---- The page ---------------------------------------------------------------------------------------------------
  const adminJs = read("public/admin.js");
  const pages = { "admin-capacity.js": read("public/admin-capacity.js"), "admin-supplies.js": read("public/admin-supplies.js"), "admin-timeclock.js": read("public/admin-timeclock.js") };
  const sent = [], toasts = [], usersSent = [], csvs = [], opened = [], pageErrors = [];
  let scripted = [];           // [{ action, status, body, empty, gate }]: the next request for that action gets this
  const answers = {};          // action → (body) => { status?, body } | undefined: every request for it, while set
  let usersThrow = false, usersGate = null;
  const USERS = [
    { id: 1, name: "Owner Example", email: "owner@example.test", role: "admin", status: "active" },
    { id: 5, name: "Pat <Example>", email: "pat@example.com", role: "production", status: "active" },
    { id: 8, name: "", email: "kim@example.com", role: "production", status: "active" },
  ];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  class Loader extends ResourceLoader {
    fetch(url) {
      const name = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1];
      if (pages[name]) return Promise.resolve(Buffer.from(pages[name]));
      if (name === "admin.js") return Promise.resolve(Buffer.from(adminJs));
      return Promise.resolve(Buffer.from(""));
    }
  }
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) { pageErrors.push(e.message); console.error(e.message); } });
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
          if (usersGate) { const g = usersGate; usersGate = null; await g; }
          if (usersThrow) throw new Error("offline");
          if (b.action === "list") return reply(200, { status: "ok", users: JSON.parse(JSON.stringify(USERS)), me: 1 });
          return reply(200, { status: "ok" });
        }
        if (!u.includes("/api/orders")) return reply(404, { status: "error", message: "not here" });
        sent.push(JSON.parse(JSON.stringify(b))); inflight++;
        try {
          const i = scripted.findIndex(s => s.action === b.action);
          if (i >= 0) { const s = scripted.splice(i, 1)[0]; if (s.gate) await s.gate; if (s.empty) throw new Error(""); return reply(s.status || 200, s.body); }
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
  const setToday = (day) => w.eval(`localToday_ = function (off) { const t = ${JSON.stringify(day)}; return off ? addDays_(t, off) : t; };`);
  setToday(SUNDAY);
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }]) + ";");
  w.openOrderFromDashboard_ = (...a) => { opened.push(a); };
  w.downloadCsv_ = (name, rows, cols) => { csvs.push({ name, rows: JSON.parse(JSON.stringify(rows)), cols: JSON.parse(JSON.stringify(cols)) }); };
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const id = (s) => d.getElementById(s);
  const app = id("app");
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const words = (el) => { if (!el) return ""; const out = [], tw = d.createTreeWalker(el, 4); while (tw.nextNode()) out.push(tw.currentNode.nodeValue); return out.join(" ").replace(/\s+/g, " ").trim(); };
  const idle = async () => { for (let calm = 0, i = 0; calm < 4 && i < 600; i++) { await pause(10); calm = inflight === 0 ? calm + 1 : 0; } };
  const of = (action) => sent.filter(b => b.action === action).map(b => { const c = Object.assign({}, b); delete c.key; delete c.listHeld; delete c.listVersion; delete c.cacheVersion; return c; });
  const reset = () => { sent.length = 0; toasts.length = 0; usersSent.length = 0; csvs.length = 0; opened.length = 0; };
  const lastToast = () => toasts[toasts.length - 1] || { m: "", err: false };
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const typeIn = (el, v) => { el.value = v; fire(el, "input"); };
  const levelsOf = (role) => roles.effectivePermissions(roles.DEFAULT_ROLES[role]);
  const asRoles = (pageRole) => { globalThis.__role434 = pageRole; w.eval(roles.asRole(pageRole, { id: 1, name: "Tester", email: "tester@example.test" })); };
  const signInWith = (perms) => { globalThis.__role434 = "admin"; w.eval(`adminMe = { id: 1, role: "custom", roleName: "Front desk" }; adminPerms = ${JSON.stringify(perms)}; adminAreas = ${JSON.stringify(roles.PERMISSION_AREAS)};`); };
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
  const features = (f) => { globalThis.__f434 = Object.assign({}, f); w.applyFeatures_(Object.assign({}, f)); };
  // A value box that reads as null (no value at all), to see the page treat it as blank.
  const nullValue = (el) => Object.defineProperty(el, "value", { configurable: true, get: () => null, set: () => {} });
  // Something in the page that has no button under it, clicked.
  const clickOn = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  // A button left behind for something that is no longer there, put into a page and clicked.
  const stale = async (root, attrs, tag) => {
    const b = d.createElement(tag || "button"); b.type = "button";
    for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
    root.appendChild(b); clickOn(b); await idle(); await pause(20); b.remove();
  };
  // A page drawn while one answer is held back; the admin moves elsewhere before it comes.
  const leaveWhileWaiting = async (render, g) => {
    const p = render(app); await pause(40);
    w.adminSetHash("home");
    g.open(); await p; await idle();
  };
  asRoles("admin");
  features({ timeClock: true });
  w.renderAdminNav();

  // ==============================================================================================================
  console.log("=== Capacity calendar: odd plans and lists ===");
  // ==============================================================================================================
  const res = (rid, kind, name, byDay) => ({ id: rid, kind, name, byDay });
  const PLAN = () => ({ status: "ok", today: TODAY, startDay: "2026-11-30", weeks: 1, includeUnpaid: false, settings: { chunkMinutes: 15 },
    resources: [res(21, "machine", "", { "2026-11-30": { availableChunks: 8, bookedChunks: 2 } }), res(22, "person", "Pat", { "2026-12-01": { availableChunks: 32, bookedChunks: 4 } })],
    jobs: [
      { orgId: "club", placedAt: T0, customerName: "Example Club", type: null, qty: "x", peopleChunks: 1, machineChunks: 0, plannedDays: ["2026-12-01"], finishDay: "2026-12-01" },
      { orderId: "CLUB-7", orgId: "club", placedAt: T0, customerName: "Example School District", productName: "Club Tee", type: "glitter", qty: 2, peopleChunks: 1, machineChunks: 0, late: true },
    ] });
  let planNow = PLAN;
  answers.getCapacityPlan = () => ({ body: planNow() });
  const RES = () => ({ status: "ok",
    resources: [
      { id: 31, kind: "machine", name: "Press 9", userId: null, machineId: 7, decorationTypes: '{"a":1}', weekJson: "5", active: 1, sortOrder: 0 },
      { id: 32, kind: "person", name: "Kim", userId: 8, machineId: null, decorationTypes: [], weekJson: { mon: 60 }, active: 1, sortOrder: 0 },
      { id: 33, kind: "person", name: "Lou", userId: 9, machineId: null, decorationTypes: [], weekJson: {}, active: 1, sortOrder: 1 },
      { id: 34, kind: "machine", name: "", userId: null, machineId: null, decorationTypes: ["embroidery"], weekJson: {}, active: 1, sortOrder: 1 },
    ],
    users: [{ id: 8, email: "kim@example.com" }], machines: [] });
  let resNow = RES;
  answers.listCapacityResources = () => ({ body: resNow() });
  answers.saveCapacityResource = () => ({ body: { status: "ok" } });

  reset(); w.location.hash = "#capacity"; await wait(() => !!id("capPage")); await idle();
  ok("first drawn on a Sunday, the week shown is the Monday before: “Nov 30 – Dec 6, 2026”",
    text(id("capWeekLabel")) === "Nov 30 – Dec 6, 2026" && of("getCapacityPlan").length === 1 && of("getCapacityPlan")[0].startDay === "2026-11-30");
  setToday(TODAY);
  const openCap = async () => { reset(); closeModals(); await w.renderCapacity(app); await idle(); };
  const gridRows = () => qa("#capGrid tbody tr");
  ok("a plan that lists no days: every day of every row is a dot", qa("#capGrid td[data-cap-cell]").length === 14 && qa("#capGrid td[data-cap-cell]").every(td => text(td) === "·"));
  ok("…and with no exceptions in the answer, no day is marked changed", !q("#capGrid .cap-ex"));
  ok("a machine with no name in the plan has a blank name (people first)", gridRows().map(r => words(r.querySelector(".cap-rname"))).join("|") === "Pat Person|Machine");
  gridRows()[1].querySelectorAll("td[data-cap-cell]")[1].click(); await wait(() => !!mq("#capDHours"));
  ok("a day of a machine with no name (known only from the plan): its window is titled by the day alone", modalTitle() === "— Tuesday, December 1" && /Usual hours that weekday: a day off\./.test(text(modal())));
  closeModals();
  const jobRows = () => qa("#capJobs tbody tr");
  const jobCells = (i) => [...jobRows()[i].querySelectorAll("td")].map(words);
  ok("a job with no order number shows none and no button to open it", jobRows().length === 2 && !jobRows()[0].querySelector("[data-cap-open]") && text(jobRows()[0].querySelector(".mono")) === "");
  ok("…no product is blank, no type is blank, a quantity that isn't a number is 0", jobCells(0)[2] === "" && jobCells(0)[3] === "" && jobCells(0)[4] === "0" && jobCells(0)[1] === "Example Club");
  ok("a late job with no planned days is listed with a dash for them; a type the registry doesn't know shows its key",
    jobCells(1)[0] === "CLUB-7" && jobCells(1)[7] === "—" && jobCells(1)[9] === "LATE" && jobCells(1)[3] === "glitter");
  const resRows = () => qa("#capResources tbody tr");
  const resCells = (i) => [...resRows()[i].querySelectorAll("td")].map(text);
  ok("the people and machines sent with the users and machines: people first (Kim, Lou), then machines by their order",
    resRows().map(r => text(r.querySelector("strong"))).join("|") === "Kim|Lou|Press 9|");
  const resIdx = (name) => resRows().findIndex(r => text(r.querySelector("strong")) === name);
  ok("a person linked to a user with no name shows the user's email", resCells(resIdx("Kim"))[2] === "kim@example.com");
  ok("a person linked to a user that isn't listed (and no name sent) reads “User 9”", resCells(resIdx("Lou"))[2] === "User 9");
  ok("a machine linked to one that isn't on the list (no name sent) reads “Machine 7”", resCells(resIdx("Press 9"))[2] === "Machine 7");
  ok("types that aren't a list read “No types”; hours that aren't a set of days are none", resCells(resIdx("Press 9"))[3] === "No types" && resCells(resIdx("Press 9")).slice(4, 11).every(c => c === "—"));
  ok("a machine with no name has a blank name in the panel", resIdx("") >= 0 && resCells(resIdx(""))[1] === "Machine");

  // Edit the machine with no name: users and machines are already known from the list's answer.
  const saveRes = async () => { mq("#capRSave").click(); await idle(); return mq("#capRErr") ? mq("#capRErr").textContent : ""; };
  reset(); resRows()[resIdx("")].querySelector("[data-cap-edit]").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("Edit on a machine with no name: “Edit”, no link to pick (no machines listed), the users and machines not asked for again",
    modalTitle() === "Edit" && !mq("#capRLink") && !/Linked to/.test(text(modal())) && usersSent.length === 0 && of("listMachines").length === 0);
  mq("#capRName").value = "Press 10";
  reset(); await saveRes();
  ok("…saved with its id and no machine linked (it had none)", of("saveCapacityResource").length === 1 && of("saveCapacityResource")[0].resource.id === 34 && of("saveCapacityResource")[0].resource.machineId === null && lastToast().m === "Press 10 saved.");
  resRows()[resIdx("")].querySelector("[data-cap-edit]").click(); await wait(() => !!mq("#capRName"));
  mq("#capRName").value = "Press 10";
  scripted = [{ action: "saveCapacityResource", empty: true }];
  ok("a save that fails with no message: “Couldn't save.”, the window stays", (await saveRes()) === "Couldn't save." && !mq("#capRSave").disabled);
  // A box that reads as no value at all counts as blank (a day off).
  nullValue(modal().querySelector('.capRHours[data-day="mon"]'));
  reset(); await saveRes();
  ok("an hours box with no value at all is a day off (0)", of("saveCapacityResource").length === 1 && of("saveCapacityResource")[0].resource.weekJson.mon === 0);

  // The answers in other shapes.
  resNow = () => [{ id: 41, kind: "person", name: "Ann", weekJson: { tue: 120 }, active: 1 }];
  await openCap();
  ok("the people and machines answered as a bare list are drawn", resRows().length === 1 && same(resCells(0).slice(0, 4), ["Ann", "Person", "—", "Every job"]) && resCells(0)[5] === "2 h");
  resNow = () => "nothing";
  planNow = () => "nothing";
  await openCap();
  ok("answers that are neither: “No people or machines yet.” in the panel, and the plan is drawn as empty",
    text(id("capResources")) === "No people or machines yet." && /^No people or machines are set up yet/.test(text(id("capGrid"))) && /^No open work to plan/.test(text(id("capJobs"))));
  planNow = PLAN;

  // Links: the users and machines asked for by Add.
  resNow = () => ({ status: "ok", resources: [{ id: 51, kind: "machine", name: "Machine A", machineId: 1, decorationTypes: ["embroidery"], weekJson: {}, active: 1 }] });
  await openCap();
  reset(); q("[data-cap-add='person']").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("Add a person: a user with no name is offered by their email", [...mq("#capRLink").options].map(o => o.textContent).includes("kim@example.com") && mq("#capRLink").value === "");
  mq("#capRName").value = "Jo Example";
  reset(); await saveRes();
  ok("…left at Nobody, it is saved linked to nobody", of("saveCapacityResource").length === 1 && of("saveCapacityResource")[0].resource.userId === null && lastToast().m === "Jo Example added.");
  reset(); resRows()[0].querySelector("[data-cap-edit]").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("Edit on a machine linked to one on the Machines page: that machine is chosen", mq("#capRLink").value === "1" && [...mq("#capRLink").options].find(o => o.selected).textContent === "Machine A");
  reset(); await saveRes();
  ok("…and saved linked to it (by number)", of("saveCapacityResource")[0].resource.machineId === 1 && lastToast().m === "Machine A saved.");
  // Neither list can be had.
  usersThrow = true;
  scripted = [{ action: "listMachines", body: { status: "ok" } }];
  await openCap();
  reset(); q("[data-cap-add='person']").click(); await wait(() => !!mq("#capRName")); await idle();
  ok("users that can't be fetched at all and machines answered with no list: Add a person offers no link", usersSent.length === 1 && of("listMachines").length === 1 && !mq("#capRLink") && !/Linked to/.test(text(modal())));
  mq("#capRName").value = "Sam Example";
  reset(); await saveRes();
  ok("…and saves the new person linked to nobody", of("saveCapacityResource")[0].resource.userId === null && lastToast().m === "Sam Example added.");
  reset(); q("[data-cap-add='machine']").click(); await wait(() => !!mq("#capRName")); await idle();
  mq("#capRName").value = "Press 11"; modal().querySelector(".capRType[value='embroidery']").checked = true;
  reset(); await saveRes();
  ok("Add a machine with no machines to pick from: saved linked to none", !!of("saveCapacityResource")[0] && of("saveCapacityResource")[0].resource.machineId === null && same(of("saveCapacityResource")[0].resource.decorationTypes, ["embroidery"]));
  { const keep = w.decorationTypesOn_;
    w.decorationTypesOn_ = undefined;
    reset(); q("[data-cap-add='machine']").click(); await wait(() => !!mq("#capRName")); await idle();
    ok("with no list of switched-on types, a new machine's window says “No decoration types are switched on.”", /No decoration types are switched on\./.test(text(mq(".cap-types"))) && !mq(".capRType"));
    mq("#capRName").value = "Press 12";
    ok("…and it can't be saved without a type", (await saveRes()) === "Tick the decoration types this machine does." && of("saveCapacityResource").length === 0);
    w.decorationTypesOn_ = keep; }
  usersThrow = false;
  // Leaving while the links are fetched.
  { const g = gate();
    await openCap();
    usersGate = g.p;
    reset(); q("[data-cap-add='person']").click(); await pause(30);
    w.adminSetHash("home");
    g.open(); await idle(); await pause(20);
    ok("leaving the page while the users are fetched opens no window", usersSent.length === 1 && !modal());
    w.adminSetHash("capacity"); }
  // A list that fails after the page was left.
  { const g = gate();
    closeModals();
    scripted = [{ action: "listCapacityResources", gate: g.p, status: 500, body: { status: "error", message: "List <down>" } }];
    await leaveWhileWaiting((a) => w.renderCapacity(a), g);
    ok("the people and machines failing after the page was left: nothing is drawn on it", !q("#capResources .cust-err") && !/List <down>/.test(text(app))); }

  // A today that can't be read.
  resNow = RES;
  await openCap();
  setToday("");
  reset(); q("[data-cap-week='0']").click(); await idle();
  ok("This week with a today that can't be read: no week, the plan asked for with no start day", of("getCapacityPlan").length === 1 && of("getCapacityPlan")[0].startDay === "" && text(id("capWeekLabel")) === "–");
  setToday(TODAY);
  q("[data-cap-week='0']").click(); await idle();
  ok("…and This week with today readable again comes back to Nov 30", text(id("capWeekLabel")) === "Nov 30 – Dec 6, 2026");

  // Buttons left behind once the plan couldn't be had.
  scripted = [{ action: "getCapacityPlan", status: 500, body: { status: "error", message: "Plan <down>" } }];
  reset(); q("[data-cap-week='0']").click(); await idle();
  ok("(the plan can't be had: its message in the grid's place)", text(q("#capGrid .cust-err")) === "Plan <down>");
  const capPage = id("capPage");
  await stale(capPage, { "data-cap-cell": "99", "data-day": "2026-12-01" }, "div");
  ok("a day of someone no longer there opens nothing", !modal() && pageErrors.length === 0);
  await stale(capPage, { "data-cap-open": "0" });
  ok("an order button with no plan opens nothing", opened.length === 0 && pageErrors.length === 0);
  await stale(capPage, { "data-cap-remove": "99" });
  ok("a Remove for someone no longer listed asks nothing and removes nothing", !confirmBox() && of("deleteCapacityResource").length === 0 && pageErrors.length === 0);
  await stale(capPage, { id: "capShowAll" });
  ok("Show every job with no plan: “No open work to plan”", /^No open work to plan/.test(text(id("capJobs"))) && pageErrors.length === 0);
  await stale(capPage, { id: "capShowAll" });

  // ==============================================================================================================
  console.log("\n=== Supplies: odd answers, a read-only role, the history ===");
  // ==============================================================================================================
  const SUP = () => [
    { id: 1, name: "Backing", kind: "glitter", unit: "", quantity: 5, reorderLevel: null, avgCostCents: 120, note: "", active: 1 },
    { id: 2, name: "", kind: "", unit: "yard", quantity: 2, reorderLevel: null, avgCostCents: null, note: "", active: 1 },
    { id: 3, name: "Old film", kind: "film", unit: "sheet", quantity: 0, reorderLevel: null, avgCostCents: null, note: "", active: 0 },
  ];
  let supNow = () => ({ status: "ok", supplies: SUP() });
  answers.listSupplies = () => ({ body: supNow() });
  const USAGE = () => ({ status: "ok", products: [{ id: "p1", name: "Club Tee" }],
    usage: [{ supplyId: 1, decorationType: "", productId: "p1", perPiece: "abc", per1000Stitches: null }, { supplyId: 2, decorationType: "glitter", productId: "", perPiece: 2, per1000Stitches: 0 }] });
  let usageNow = USAGE;
  answers.listSupplyUsage = () => ({ body: usageNow() });
  answers.saveSupplyUsage = () => ({ body: { status: "ok" } });
  answers.saveSupply = () => ({ body: { status: "ok" } });
  reset(); w.location.hash = "#supplies"; await wait(() => !!id("supPage")); await idle();
  const openSup = async () => { reset(); closeModals(); await w.renderSupplies(app); await idle(); };
  const supRows = () => qa("#supBody tbody tr");
  const supCells = (i) => [...supRows()[i].querySelectorAll("td")].map(words);
  ok("a kind the page doesn't know shows as sent; no unit is “each”; the average per each", supRows().length === 2 && same(supCells(0).slice(0, 4), ["Backing", "glitter", "5 each", "—"]) && supCells(0)[4] === "$1.20 per each");
  ok("no name is blank, no kind is “Other”, no average cost is a dash", supCells(1)[0] === "" && supCells(1)[1] === "Other" && supCells(1)[4] === "—");
  ok("the rules' supply list names no unit as “each”", [...q("#supUsage select[data-f='supplyId']").options].map(o => o.textContent).join("|") === "Backing (each)| (yard)");
  const usageRow = (i) => qa("#supUsage tbody tr")[i];
  ok("the product a rule is for is chosen from the products; a rule for any product has “Any product”",
    usageRow(0).querySelector("select[data-f='productId']").value === "p1" && usageRow(1).querySelector("select[data-f='productId']").value === "" &&
    [...usageRow(1).querySelector("select[data-f='productId']").options].map(o => o.textContent).join("|") === "Any product|Club Tee");
  ok("amounts that aren't numbers are read as 0", usageRow(0).querySelector("[data-f='perPiece']").value === "0" && usageRow(0).querySelector("[data-f='per1000Stitches']").value === "0");
  ok("a rule's type the registry doesn't know shows its key", [...usageRow(1).querySelector("select[data-f='decorationType']").options].find(o => o.selected).textContent === "glitter");
  // Save the rules: a blank per piece with an amount per 1,000 stitches.
  typeIn(usageRow(0).querySelector("[data-f='perPiece']"), ""); typeIn(usageRow(0).querySelector("[data-f='per1000Stitches']"), "2");
  reset(); id("supUSave").click(); await idle();
  ok("a blank per piece with 2 per 1,000 stitches is saved as 0 per piece and 2 per 1,000 (any type keeps it)",
    of("saveSupplyUsage").length === 1 && same(of("saveSupplyUsage")[0].rows[0], { supplyId: 1, decorationType: "", productId: "p1", perPiece: 0, per1000Stitches: 2 }) &&
    of("saveSupplyUsage")[0].rows[1].perPiece === 2 && of("saveSupplyUsage")[0].rows[1].per1000Stitches === 0);
  // Show ones no longer used, drawn again.
  const tickBox = (el, v) => { el.checked = v; fire(el, "change"); };
  tickBox(id("supInactive"), true);
  await openSup();
  ok("Show ones no longer used stays ticked when the page is drawn again, and Old film is listed", id("supInactive").checked && supRows().length === 3 && /Not used/.test(text(supRows()[2])));
  tickBox(id("supInactive"), false);
  // No list of switched-on types.
  { const keep = w.decorationTypesOn_;
    w.decorationTypesOn_ = undefined;
    await openSup();
    ok("with no list of switched-on types, a rule's type list is Any type and the types its rules use", [...usageRow(0).querySelector("select[data-f='decorationType']").options].map(o => o.textContent).join("|") === "Any type|glitter");
    w.decorationTypesOn_ = keep; }
  // A role that can only read.
  signInWith(withLevels("admin", { "supplies.stock": "read" }));
  await openSup();
  ok("a role that can only read Supplies sees the product of each rule, but can't change it", usageRow(0).querySelector("select[data-f='productId']").disabled && !id("supUSave") && !id("supNew"));
  asRoles("admin");
  await openSup();
  // Edit and Receive on a supply with no unit.
  supRows()[0].querySelector("[data-sup='edit']").click(); await wait(() => !!mq("#supFName"));
  ok("Edit on a supply with no unit offers “each”", mq("#supFUnit").value === "each" && mq("#supFActive").checked);
  reset(); mq("#supFSave").click(); await idle();
  ok("…saved still in use (1), with “each”", of("saveSupply").length === 1 && of("saveSupply")[0].supply.active === 1 && of("saveSupply")[0].supply.unit === "each" && lastToast().m === "Backing saved.");
  supRows()[0].querySelector("[data-sup='edit']").click(); await wait(() => !!mq("#supFName"));
  scripted = [{ action: "saveSupply", empty: true }];
  mq("#supFSave").click(); await idle();
  ok("a save that fails with no message: “Couldn't save.”", mq("#supFErr").textContent === "Couldn't save." && !mq("#supFSave").disabled);
  closeModals();
  supRows()[0].querySelector("[data-sup='receive']").click(); await wait(() => !!mq("#supMQty"));
  ok("Receive on a supply with no unit counts in “each”", /Quantity received \(each\)/.test(text(modal())));
  nullValue(mq("#supMQty"));
  reset(); mq("#supMSave").click(); await idle();
  ok("a quantity box with no value at all: “The quantity received is more than 0.”", mq("#supMErr").textContent === "The quantity received is more than 0." && of("receiveSupply").length === 0);
  closeModals();
  // The history.
  const PAGE1 = { status: "ok", movements: [{ id: 50, kind: "transfer", qty: 3, at: "2026-12-01T15:00:00.000Z", by: "pat@example.com" }, { id: 49, qty: -1, at: "2026-11-30T15:00:00.000Z" }], next: 49 };
  const PAGE2 = { status: "ok", movements: [{ id: 48, kind: "purchase", qty: 1, at: "2026-11-29T15:00:00.000Z" }], next: null };
  answers.listSupplyMovements = (b) => ({ body: b.before ? PAGE2 : PAGE1 });
  reset(); supRows()[0].querySelector("[data-sup='history']").click(); await wait(() => !!mq(".sup-hist")); await idle();
  const histRows = () => [...modal().querySelectorAll(".sup-hist tbody tr")];
  ok("a movement of a kind the page doesn't know shows it as sent; one with no kind shows none",
    histRows().length === 2 && text(histRows()[0].querySelectorAll("td")[1]) === "transfer" && text(histRows()[1].querySelectorAll("td")[1]) === "");
  reset(); clickOn(histRows()[0].querySelector("td")); await idle();
  ok("a click in the history that isn't on a button does nothing", sent.length === 0 && pageErrors.length === 0 && !confirmBox());
  { const g = gate();
    scripted = [{ action: "listSupplyMovements", gate: g.p, body: PAGE2 }];
    reset(); mq("#supHMore").click(); await pause(20);
    mq("#supHMore").click(); await idle();
    g.open(); await pause(20); await idle();
    ok("Older pressed twice: the slower, older answer isn't added again", of("listSupplyMovements").length === 2 && histRows().length === 3 && !mq("#supHMore")); }
  { const v = histRows()[0].querySelector("[data-sup-void]");
    v.setAttribute("data-sup-void", "99"); v.click(); await pause(30);
    ok("a Void for a movement no longer in the list asks nothing", !confirmBox() && pageErrors.length === 0);
    v.setAttribute("data-sup-void", "0"); }
  histRows()[0].querySelector("[data-sup-void]").click();
  ok("Void on a movement of an unknown kind in a supply with no unit: “It 3 each is undone”",
    (await answer(false)) === "Void this movement?\n\nIt 3 each is undone: the quantity goes back as it was. It stays in the history, marked void." && of("voidSupplyMovement").length === 0);
  closeModals();
  answers.listSupplyMovements = () => ({ body: "nothing" });
  supRows()[0].querySelector("[data-sup='history']").click(); await wait(() => !!mq("#supHBody")); await idle();
  ok("a history answered with no list: “Nothing has moved yet.”", text(mq("#supHBody")) === "Nothing has moved yet.");
  closeModals();
  // Clicks that aren't on a button, and a button for a row no longer there.
  reset(); clickOn(id("supTotals")); await idle();
  ok("a click on the page that isn't on a button does nothing", sent.length === 0 && pageErrors.length === 0 && !modal());
  await stale(id("supPage"), { "data-sup": "edit", "data-i": "99" });
  ok("an Edit for a supply no longer listed opens nothing", !modal() && pageErrors.length === 0);
  // Answers in other shapes.
  supNow = () => SUP().slice(0, 1);
  usageNow = () => ({ status: "ok" });
  await openSup();
  ok("supplies answered as a bare list are drawn; rules answered with no list: “No rules yet”",
    supRows().length === 1 && supCells(0)[0] === "Backing" && /^No rules yet: making a piece uses no supplies\./.test(text(id("supUsage"))));
  supNow = () => "nothing";
  await openSup();
  ok("supplies answered as neither: “No supplies yet.”", /^No supplies yet\./.test(text(id("supBody"))));
  // Answers that come after the page was left.
  supNow = () => ({ status: "ok", supplies: SUP() });
  usageNow = USAGE;
  for (const [action, failing, what] of [["listSupplies", false, "the supplies"], ["listSupplies", true, "the supplies failing"], ["listSupplyUsage", false, "the rules"], ["listSupplyUsage", true, "the rules failing"]]) {
    const g = gate();
    scripted = [failing ? { action, gate: g.p, status: 500, body: { status: "error", message: "List <down>" } } : { action, gate: g.p, body: action === "listSupplies" ? supNow() : usageNow() }];
    await leaveWhileWaiting((a) => w.renderSupplies(a), g);
    const box = id(action === "listSupplies" ? "supBody" : "supUsage");
    ok(`${what} answered after the page was left: nothing is drawn on it`, text(box) === "Loading…");
  }
  // Add a rule when no supply is in use any more (the rules were being changed, so they weren't drawn again).
  supNow = () => ({ status: "ok", supplies: SUP().slice(0, 1) });
  await openSup();
  typeIn(usageRow(0).querySelector("[data-f='perPiece']"), "3");
  supRows()[0].querySelector("[data-sup='edit']").click(); await wait(() => !!mq("#supFActive"));
  mq("#supFActive").checked = false;
  supNow = () => ({ status: "ok", supplies: [Object.assign(SUP()[0], { active: 0 })] });
  reset(); mq("#supFSave").click(); await idle();
  ok("(Backing saved as no longer used, while a rule was being changed)", of("saveSupply")[0].supply.active === 0 && !id("supUAdd").disabled);
  id("supUAdd").click(); await idle();
  ok("+ Add a rule with no supply in use: the new rule has no supply chosen", qa("#supUsage tbody tr").length === 3 && usageRow(2).querySelector("select[data-f='supplyId']").value === "");
  reset(); id("supUSave").click(); await idle();
  ok("…and Save rules says “Rule 3: choose a supply.”", text(id("supUErr")) === "Rule 3: choose a supply." && of("saveSupplyUsage").length === 0);

  // ==============================================================================================================
  console.log("\n=== Timesheets: odd answers, edits, the CSV, leaving early ===");
  // ==============================================================================================================
  setToday(SUNDAY);
  let sheetNow = () => [{ userId: 5, day: "2026-12-01", shiftMinutes: 60, jobMinutes: 30, laborCents: 900 }];
  const ENTRIES = () => ({ status: "ok", entries: [
    { id: 1, userId: 5, kind: "break", startedAt: "2026-12-01T15:00:00.000Z", endedAt: "2026-12-01T16:00:00.000Z" },
    { id: 2, userId: 5, startedAt: "2026-12-01T17:00:00.000Z", voidedAt: "2026-12-01T18:00:00.000Z" },
    { id: 3, userId: 14, name: "Lee Example", kind: "job", orderId: "CLUB-9" },
  ] });
  let entriesNow = ENTRIES;
  answers.getTimesheet = () => ({ body: sheetNow() });
  answers.listTimeEntries = () => ({ body: entriesNow() });
  answers.saveTimeEntry = () => ({ body: { status: "ok" } });
  reset(); w.location.hash = "#timesheets"; await wait(() => !!id("tsPage")); await idle();
  ok("first drawn on a Sunday, the dates are that week, Monday Nov 30 to Sunday Dec 6",
    id("tsFrom").value === "2026-11-30" && id("tsTo").value === "2026-12-06" && of("getTimesheet").length === 1 && of("getTimesheet")[0].from === "2026-11-30");
  setToday(TODAY);
  const openTs = async () => { reset(); closeModals(); await w.renderTimesheets(app); await idle(); };
  ok("the Person list names a user with no name by their email", [...id("tsUser").options].map(o => o.textContent).includes("kim@example.com"));
  const sheetRows = () => qa("#tsSheet tbody tr");
  ok("a timesheet answered as a bare list of days is drawn", sheetRows().length === 2 && words(sheetRows()[0].querySelector("td")) === "Pat <Example>" && /1:00/.test(text(sheetRows()[0])));
  const entRows = () => qa("#tsEntries tbody tr");
  const entCells = (i) => [...entRows()[i].querySelectorAll("td")].map(text);
  ok("an entry of a kind the page doesn't know shows it as sent", entCells(0)[1] === "break" && entCells(0)[4] === "1:00");
  ok("a voided entry with no kind shows only Void, and a dash for its end (not Running)", entCells(1)[1] === "Void" && entCells(1)[3] === "—");
  ok("an entry with no start shows no start; its person named as sent", entCells(2)[2] === "" && entCells(2)[0] === "Lee Example" && entCells(2)[3] === "Running");
  ok("…and that person joins the Person list", [...id("tsUser").options].some(o => o.value === "14" && o.textContent === "Lee Example"));
  // Edit.
  reset(); entRows()[0].querySelector("[data-ts-edit]").click(); await wait(() => !!mq("#tsEStart"));
  ok("Edit on an entry of an unknown kind: “Entry — Pat <Example>”", modalTitle() === "Entry — Pat <Example>" && mq("#tsEStart").value === "2026-12-01T09:00");
  mq("#tsEEnd").value = "10000-01-01T00:00";
  mq("#tsESave").click(); await idle();
  ok("an end the page can't read as a time: “The end is a date and time, or blank.”", mq("#tsEErr").textContent === "The end is a date and time, or blank." && of("saveTimeEntry").length === 0);
  closeModals();
  entRows()[2].querySelector("[data-ts-edit]").click(); await wait(() => !!mq("#tsEStart"));
  ok("Edit on an entry with no start: the start box is empty, named by the entry's own name", mq("#tsEStart").value === "" && modalTitle() === "Job — Lee Example");
  mq("#tsESave").click(); await idle();
  ok("…and saving asks for it: “Give the start date and time.”", mq("#tsEErr").textContent === "Give the start date and time." && of("saveTimeEntry").length === 0);
  closeModals();
  // The CSV.
  reset(); id("tsCsv").click();
  { const e = csvs.find(c => /-entries\.csv$/.test(c.name));
    ok("the entries' CSV: the person by name, an unknown kind as sent, no start blank",
      !!e && e.rows[0].person === "Pat <Example>" && e.rows[0].kind === "break" && e.rows[2].started === "" && e.rows[2].person === "Lee Example" && e.rows[2].ended === ""); }
  reset(); clickOn(id("tsTotals")); await idle();
  ok("a click on the page that isn't on a button does nothing", sent.length === 0 && csvs.length === 0 && pageErrors.length === 0);
  // People named in the answer by id.
  sheetNow = () => ({ status: "ok", timesheet: { rows: [], people: [{ id: 15, name: "Ann Example" }] } });
  reset(); id("tsThisWeek").click(); await idle();
  ok("people the timesheet names by id join the Person list", [...id("tsUser").options].some(o => o.value === "15" && o.textContent === "Ann Example"));
  // A today that can't be read.
  setToday("");
  reset(); id("tsThisWeek").click(); await idle();
  ok("This week with a today that can't be read asks with no dates", of("getTimesheet").length === 1 && of("getTimesheet")[0].from === "" && of("getTimesheet")[0].to === "");
  setToday(TODAY);
  reset(); id("tsThisWeek").click(); await idle();
  ok("…and with today readable again, Monday Nov 30 to Sunday Dec 6", of("getTimesheet")[0].from === "2026-11-30" && of("getTimesheet")[0].to === "2026-12-06");
  // Answers that are neither.
  sheetNow = () => "nothing"; entriesNow = () => "nothing";
  await openTs();
  ok("a timesheet and entries answered as neither: “No time recorded” and “No entries”", text(id("tsSheet")) === "No time recorded in these dates." && text(id("tsEntries")) === "No entries in these dates." && id("tsCsv").disabled);
  sheetNow = () => [{ userId: 5, day: "2026-12-01", shiftMinutes: 60, jobMinutes: 30 }]; entriesNow = ENTRIES;
  // The users can't be fetched.
  usersThrow = true;
  await openTs();
  ok("users that can't be fetched: the Person list comes from the answers", [...id("tsUser").options].map(o => o.textContent).join("|") === "Everyone|User 5|Lee Example" && entRows().length === 3);
  usersThrow = false;
  // Leaving early.
  { const g = gate();
    usersGate = g.p; reset();
    await leaveWhileWaiting((a) => w.renderTimesheets(a), g);
    ok("leaving while the users are fetched: no timesheet is asked for", usersSent.length === 1 && of("getTimesheet").length === 0); }
  { const g = gate();
    scripted = [{ action: "getTimesheet", gate: g.p, status: 500, body: { status: "error", message: "Sheet <down>" } }];
    await leaveWhileWaiting((a) => w.renderTimesheets(a), g);
    ok("a timesheet failing after the page was left: nothing is drawn on it", !/Sheet <down>/.test(text(app)) && text(id("tsSheet")) === "Loading…"); }

  ok("no error was raised in the page along the way", pageErrors.length === 0);
  finished = true;
  console.log("\nThe shop-floor pages coverage test ran to its end.");
  w.close();
  process.exit(process.exitCode || 0);
})();
