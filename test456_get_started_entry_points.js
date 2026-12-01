process.env.TZ = "America/Chicago";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// How Get started (Settings → Setup questions, #getstarted) is reached, phase 11. The real orders.js and db.js on sql.js,
// the real admin.js (and the Get started scripts, loaded on demand) in jsdom. Invented data only; nothing outside is called.
//   1. The server's side of it: getSetupWizard's `fresh` (no Features saved, no setup questions state, no order; any
//      doubt is "not new") and who may read it or skip the questions.
//   2. Straight after signing in, openGetStartedOrSettings_: a new install opens #getstarted; questions started but
//      not finished stay put (the Home banner says so); otherwise the Setup status redirect as before.
//   3. getStartedInfo_ (read once a minute) and the Home banner "Finish the setup questions. You're on step N of 4."
//   4. Global settings: "Run the setup questions again", the one-time card for an install set up before the questions
//      ("No thanks" skips them for good), the banner, and id="gs-<section>" on each heading (#settings/<section>).
//   5. Settings → Setup questions in the menu, who sees it, the Roles screen (no switch of its own), and the route that
//      loads the two scripts.
//   6. The Production switch is "Run order and production" wherever it is named.
//   7. The shop wizard: its Payment step offers only the methods Global settings leaves on, and its Decoration step
//      says "Picked up from your setup answers" once the questions were applied.

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const ENV = { DB: d1, SIGNING_SECRET: "a-signing-secret-for-tests-0123456789abcdef" };
  globalThis.__srvRole = "admin";
  const dbSrc = strip(read("functions/_lib/db.js"));
  const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
    strip(read("functions/_lib/setupStatus.js")) + "\n" + strip(read("functions/_lib/cloudflareSetup.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) + "\n" +
    read("functions/_lib/permissions.js").replace(/export (async function|function|const)/g, "$1") + "\n" +
    "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[globalThis.__srvRole] || null, need === 'staff' ? '*' : need) ? null : new Response(JSON.stringify({ status: 'error', code: 'forbidden' }), { status: 403 });\n" +
    "const adminActor = () => 'pat@example.com'; " + roles.adminAs({ roleFrom: "globalThis.__srvRole" }) + "\n const copyVendorImage = async () => ({ ok: false });\n" +
    "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
    "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
    "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async (env) => ({ subdomainMap: {}, orgs: {}, features: await getFeatures(env.DB) });\n" +
    "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
    "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false }), ensureWorkerHostname = async () => ({ steps: [] });\n" +
    dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
  const lib = new Function(dbSrc + "\nreturn { setupWizardFresh_, FEATURES, normalizeFeatures };")();
  const srv = async (body, role = "admin") => {
    globalThis.__srvRole = role;
    try {
      const res = await api({ env: ENV, waitUntil: (pr) => Promise.resolve(pr).catch(() => {}),
        request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
      return { status: res.status, body: JSON.parse(await res.text()) };
    } finally { globalThis.__srvRole = "admin"; }
  };
  const setting = (key) => (d1.q("SELECT value FROM global_settings WHERE key = ?", key)[0] || {}).value;
  const putSetting = (key, value) => d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, ?)", [key, typeof value === "string" ? value : JSON.stringify(value)]);
  const dropSetting = (key) => d1._raw.run("DELETE FROM global_settings WHERE key = ?", [key]);

  console.log("=== 1. getSetupWizard: is this a new install, and who may ask ===");
  ok("the migrations alone leave no Features and no setup questions state saved (a new install)", setting("features") == null && setting("setupWizard") == null &&
    Number(d1.q("SELECT count(*) AS n FROM orders")[0].n) === 0);
  let r = await srv({ action: "getSetupWizard" });
  ok("a new install: fresh, no state yet", r.status === 200 && r.body.status === "ok" && r.body.fresh === true && r.body.state === null);
  ok("…the answer says which services are ready in yes/no only, and has the in-use counts", !!r.body.ready && Object.values(r.body.ready).every(v => typeof v === "boolean") &&
    "cloudflare" in r.body.ready && !!r.body.inUse && typeof r.body.inUse === "object");
  putSetting("features", { quotes: false });
  ok("Features saved once: not new any more", (await srv({ action: "getSetupWizard" })).body.fresh === false);
  dropSetting("features");
  // The desktop program saves the internet-only switches off at every start (functions/_lib/desktop.js): that alone
  // isn't the owner setting up, so a new desktop install still opens the setup questions.
  const desktopOff = { storefront: false, digital: false, shipping: false, designVerification: false };
  putSetting("features", desktopOff);
  ok("the web edition: Features saved, even only those off, is not new", (await srv({ action: "getSetupWizard" })).body.fresh === false);
  const desk = { autoOff: ["storefront", "digital", "shipping", "designVerification"] };
  ok("the desktop edition: only the switches its start-up step saves off — still new", (await lib.setupWizardFresh_(d1, desk)) === true);
  putSetting("features", { ...lib.normalizeFeatures(desktopOff) });
  ok("…saved in full (every switch written out, as setFeatures does) — still new", (await lib.setupWizardFresh_(d1, desk)) === true);
  putSetting("features", { ...desktopOff, quotes: false });
  ok("…but any other switch changed by the owner: not new", (await lib.setupWizardFresh_(d1, desk)) === false);
  putSetting("features", { ...desktopOff, timeClock: true });
  ok("…an off-unless-ticked switch ticked: not new either", (await lib.setupWizardFresh_(d1, desk)) === false);
  putSetting("features", "not json");
  ok("…and a value that can't be read: not new (no redirect on a doubt)", (await lib.setupWizardFresh_(d1, desk)) === false);
  dropSetting("features");
  const srcOrders = read("functions/api/orders.js");
  ok("orders.js asks with the desktop list only on the desktop edition", /setupWizardFresh_\(env\.DB, \{ autoOff: isDesktopEdition\(env\) \? DESKTOP_AUTO_OFF_FEATURES : \[\] \}\)/.test(srcOrders));
  const hc = read("functions/_lib/hostConfig.js"), m = /DESKTOP_AUTO_OFF_FEATURES = (\[[^\]]*\])/.exec(hc), list = m ? JSON.parse(m[1]) : [];
  ok("…and that list covers every switch desktopLockedFeatures can save off", ["storefront", "digital", "shipping", "designVerification"].every(k => list.includes(k)) &&
    (/return \[([^\]]*)\]/.exec(hc.slice(hc.indexOf("export function desktopLockedFeatures"))) || [, ""])[1].match(/"(\w+)"/g).map(x => x.replace(/"/g, "")).every(k => list.includes(k)));
  putSetting("setupWizard", { v: 1, dismissedAt: "2026-11-02T06:00:00.000Z", created: {} });
  r = await srv({ action: "getSetupWizard" });
  ok("the setup questions skipped once: not new, and the state comes back", r.body.fresh === false && r.body.state && r.body.state.dismissedAt === "2026-11-02T06:00:00.000Z");
  dropSetting("setupWizard");
  const orderCols = d1.q("PRAGMA table_info(orders)").map(c => c.name);
  const need = d1.q("PRAGMA table_info(orders)").filter(c => c.notnull && c.dflt_value == null && !c.pk).map(c => c.name);
  const vals = need.map(c => /cents|qty|total|amount|^paid$/i.test(c) ? 0 : "x");
  d1._raw.run("PRAGMA foreign_keys = OFF");
  d1._raw.run(`INSERT INTO orders (orderId${need.length ? ", " + need.join(", ") : ""}) VALUES ('ORD-EX-1'${need.map(() => ", ?").join("")})`, vals);
  ok("one order taken (on a database that has the orders table): not new", orderCols.includes("orderId") && (await srv({ action: "getSetupWizard" })).body.fresh === false);
  d1._raw.run("DELETE FROM orders");
  d1._raw.run("PRAGMA foreign_keys = ON");
  ok("…and with nothing saved and no order again, new again", (await srv({ action: "getSetupWizard" })).body.fresh === true);
  const broken = { prepare: () => { throw new Error("no such table: global_settings"); } };
  ok("a read that fails counts as not new (no redirect on a doubt)", (await lib.setupWizardFresh_(broken)) === false);
  const noOrders = { prepare: (sql) => ({ bind: () => ({ first: async () => null }), first: async () => { if (/FROM orders/.test(sql)) throw new Error("no such table: orders"); return null; } }) };
  ok("…an older database without the orders table too", (await lib.setupWizardFresh_(noOrders)) === false);
  r = await srv({ action: "getSetupWizard" }, "manager");
  ok("Manager (reads Global settings) can read the setup questions", r.status === 200 && r.body.fresh === true);
  ok("Back office and Production can't (403)", (await srv({ action: "getSetupWizard" }, "staff")).status === 403 && (await srv({ action: "getSetupWizard" }, "production")).status === 403);
  ok("Manager can't skip them (saveSetupWizard needs edit: 403), and nothing is saved", (await srv({ action: "saveSetupWizard", dismiss: true }, "manager")).status === 403 && setting("setupWizard") == null);

  console.log("\n=== The admin page in jsdom ===");
  const stub = {}, sent = [];
  const call = async (body) => { sent.push(body); if (stub[body.action]) return stub[body.action](body); return srv(body); };
  const files = { "/admin.js": read("public/admin.js"), "/admin-getstarted-model.js": read("public/admin-getstarted-model.js"), "/admin-getstarted.js": read("public/admin-getstarted.js") };
  const loader = { missing: new Set(), hold: null };
  class L extends ResourceLoader {
    fetch(url) {
      const k = new URL(url).pathname;
      if (loader.missing.has(k)) return Promise.reject(new Error("404 " + k));
      const go = () => Buffer.from(files[k] || "");
      return loader.hold && k !== "/admin.js" ? loader.hold.then(go) : Promise.resolve(go());
    }
  }
  const errors = [], toasts = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => { const m = String(e && (e.message || e)); if (!/Could not load script/.test(m)) errors.push(m); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(win) {
      autoConfirm(win, () => true);
      win.open = () => null; win.scrollTo = () => {};
      win.fetch = async (url, init) => {
        if (String(url).includes("/api/orders")) { const x = await call(JSON.parse(init.body)); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
        return { ok: true, status: 200, json: async () => ({ status: "admin", site: { rootDomain: ROOT } }) };
      };
    } });
  const w = dom.window, d = w.document, q = (s) => d.querySelector(s);
  await pause(150);
  await w.loadAdminScript();
  w.showToast = (m, bad) => { toasts.push((bad ? "error: " : "") + m); };
  const signIn = (role) => w.eval('adminKey = "cookie"; ' + roles.asRole(role, { name: "Pat", email: "pat@example.com" }) + " adminOrgs = [];");
  signIn("admin");
  const forget = () => w.eval("_getStartedInfo = null; _getStartedInfoAt = 0;");
  const acts = () => sent.map(b => b.action);

  console.log("\n=== 2. After signing in: openGetStartedOrSettings_ ===");
  const landFrom = async (hash, { wizard, status, role = "admin" } = {}) => {
    signIn(role); forget();
    if (wizard === undefined) delete stub.getSetupWizard; else stub.getSetupWizard = () => typeof wizard === "function" ? wizard() : { status: 200, body: Object.assign({ status: "ok", inUse: {}, ready: {} }, wizard) };
    if (status === undefined) delete stub.getSetupStatus; else stub.getSetupStatus = () => typeof status === "function" ? status() : { status: 200, body: { status: "ok", summary: status } };
    w.history.replaceState(null, "", hash ? "#" + hash : w.location.pathname);
    sent.length = 0;
    await w.eval("openGetStartedOrSettings_()");
    return w.location.hash.replace(/^#/, "");
  };
  const gaps = { required: 1, recommended: 0 }, noGaps = { required: 0, recommended: 0 };
  ok("a new install (the real server: fresh, no state) opens the setup questions, #getstarted", await landFrom("orders") === "getstarted");
  ok("…from the plain landing addresses too: none, #picker, #home", await landFrom("") === "getstarted" && await landFrom("picker") === "getstarted" && await landFrom("home") === "getstarted");
  ok("…and the Setup status isn't asked for then", !acts().includes("getSetupStatus"));
  ok("a link to a particular page still goes there (#customers): nothing is even asked", await landFrom("customers", { wizard: { fresh: true, state: null }, status: gaps }) === "customers" && sent.length === 0);
  ok("a role that can't open Global settings stays put, nothing asked (Back office)", await landFrom("orders", { role: "staff", wizard: { fresh: true, state: null }, status: gaps }) === "orders" && sent.length === 0);
  const started = (extra) => Object.assign({ v: 1, startedAt: "2026-11-02T06:00:00.000Z", step: "d:payments", created: {} }, extra || {});
  ok("questions started but not applied or skipped: no redirect at all, even with setup gaps", await landFrom("orders", { wizard: { fresh: false, state: started() }, status: gaps }) === "orders" &&
    acts().join() === "getSetupWizard");
  ok("questions applied: the Setup status redirect as before (gaps → #settings)", await landFrom("orders", { wizard: { fresh: false, state: started({ appliedAt: "2026-11-03T06:00:00.000Z" }) }, status: gaps }) === "settings" &&
    acts().join() === "getSetupWizard,getSetupStatus");
  ok("…a recommended gap counts too", await landFrom("orders", { wizard: { fresh: false, state: started({ appliedAt: "2026-11-03T06:00:00.000Z" }) }, status: { required: 0, recommended: 2 } }) === "settings");
  ok("…and nothing missing: stays on Orders", await landFrom("orders", { wizard: { fresh: false, state: started({ appliedAt: "2026-11-03T06:00:00.000Z" }) }, status: noGaps }) === "orders");
  ok("questions skipped (dismissed): the Setup status redirect, never the questions", await landFrom("home", { wizard: { fresh: false, state: started({ dismissedAt: "2026-11-03T06:00:00.000Z" }) }, status: gaps }) === "settings");
  ok("a state never started (only skipped from the card): the Setup status redirect", await landFrom("orders", { wizard: { fresh: false, state: { v: 1, dismissedAt: "2026-11-03T06:00:00.000Z" } }, status: gaps }) === "settings");
  ok("fresh but a state already there (a second admin's first sign-in after Skip): not the questions", await landFrom("orders", { wizard: { fresh: true, state: { v: 1, dismissedAt: "2026-11-03T06:00:00.000Z" } }, status: noGaps }) === "orders");
  ok("an install set up before the questions (not fresh, no state): today's redirect", await landFrom("orders", { wizard: { fresh: false, state: null }, status: gaps }) === "settings");
  ok("an older server without the questions (getSetupWizard refused): today's redirect", await landFrom("orders", { wizard: () => ({ status: 400, body: { status: "error", message: "Unknown action" } }), status: gaps }) === "settings");
  ok("…or one that can't be reached: today's redirect, and signing in isn't stopped", await landFrom("orders", { wizard: () => { throw new Error("offline"); }, status: gaps }) === "settings");
  ok("the Setup status failing too: Orders it is", await landFrom("orders", { wizard: { fresh: false, state: null }, status: () => { throw new Error("offline"); } }) === "orders");
  const adminJs = files["/admin.js"];
  ok("only someone who can change Global settings is sent through it after signing in (the sign-in code)", /if \(adminCan_\("settings\.global", "edit"\)\) await openGetStartedOrSettings_\(\);/.test(adminJs) &&
    !/openSettingsIfSetupIncomplete_/.test(adminJs));

  console.log("\n=== 3. getStartedInfo_ and the Home banner ===");
  signIn("admin"); forget(); delete stub.getSetupWizard; sent.length = 0;
  let info = await w.eval("getStartedInfo_(false)");
  ok("getStartedInfo_ reads getSetupWizard: { state, fresh, inUse, ready }", info && info.fresh === true && info.state === null && !!info.ready && "inUse" in info && acts().join() === "getSetupWizard");
  await w.eval("getStartedInfo_(false)");
  ok("…a second read within the minute is the same answer, not asked again", acts().length === 1);
  await w.eval("getStartedInfo_(true)");
  ok("…forced (as after signing in), asked again", acts().length === 2);
  w.eval("_getStartedInfoAt = Date.now() - 61000");
  await w.eval("getStartedInfo_(false)");
  ok("…and after a minute, asked again", acts().length === 3);
  stub.getSetupWizard = () => ({ status: 403, body: { status: "error", code: "forbidden" } });
  ok("a refused read is null (never throws)", (await w.eval("getStartedInfo_(true)")) === null);
  stub.getSetupWizard = () => ({ status: 200, body: { status: "ok", state: null, fresh: "yes" } });
  info = await w.eval("getStartedInfo_(true)");
  ok("…fresh is only ever true when the server says true; no ready is {}", info.fresh === false && JSON.stringify(info.ready) === "{}" && info.inUse === null);
  signIn("staff"); sent.length = 0;
  ok("a role without Global settings gets null, and nothing is asked", (await w.eval("getStartedInfo_(true)")) === null && sent.length === 0);

  const homeBox = async (state, { role = "admin", where = "home", fresh = false, fail = false } = {}) => {
    signIn(role); forget();
    stub.getSetupWizard = () => fail ? { status: 500, body: { status: "error", message: "broken" } } : ({ status: 200, body: { status: "ok", state, fresh, inUse: {}, ready: {} } });
    let box = q("#t456Box");
    if (!box) { box = d.createElement("div"); box.id = "t456Box"; d.body.appendChild(box); }
    box.innerHTML = "(untouched)";
    await w.eval(`drawGetStartedBox_("t456Box", ${JSON.stringify(where)})`);
    return box;
  };
  let box = await homeBox(started({ step: "types" }));
  ok("questions started, on the decoration types: \"Finish the setup questions. You're on step 1 of 4.\"", /Finish the setup questions\. You're on step 1 of 4\./.test(box.textContent) && !!box.querySelector('.gs-banner[role="status"]'));
  ok("…with Continue, to #getstarted", (box.querySelector(".gs-banner a") || {}).textContent === "Continue" && box.querySelector(".gs-banner a").getAttribute("href") === "#getstarted");
  ok("…on a \"how you work\" question (f:…): step 2", /step 2 of 4/.test((await homeBox(started({ step: "f:storefront" }))).textContent));
  ok("…on a detail page (d:…): step 3", /step 3 of 4/.test((await homeBox(started({ step: "d:payments" }))).textContent));
  ok("…on the review: step 4; while applying: step 4", /step 4 of 4/.test((await homeBox(started({ step: "review" }))).textContent) && /step 4 of 4/.test((await homeBox(started({ step: "apply" }))).textContent));
  ok("…no step saved yet: step 1", /step 1 of 4/.test((await homeBox(started({ step: undefined }))).textContent));
  box = await homeBox(started({ step: "review" }));
  ok("on Home there is never the card or Run again", !box.querySelector("#gsNewCard") && !box.querySelector("#gsRunAgain"));
  ok("applied: no banner on Home (the box is empty)", (await homeBox(started({ appliedAt: "2026-11-03T06:00:00.000Z" }))).innerHTML === "");
  ok("skipped: no banner", (await homeBox(started({ dismissedAt: "2026-11-03T06:00:00.000Z" }))).innerHTML === "");
  ok("never started (no state): no banner on Home, nor the card", (await homeBox(null)).innerHTML === "");
  ok("Manager (reads Global settings, can't change it): no banner, since only an admin can finish them", (await homeBox(started({ step: "types" }), { role: "manager" })).innerHTML === "");
  ok("Back office: the box isn't touched at all", (await homeBox(started({ step: "types" }), { role: "staff" })).innerHTML === "(untouched)");
  ok("the state can't be read: the box is left empty", (await homeBox(started(), { fail: true })).innerHTML === "");

  signIn("admin"); forget();
  stub.getSetupWizard = () => ({ status: 200, body: { status: "ok", state: started({ step: "f:quotes" }), fresh: false, inUse: {}, ready: {} } });
  w.location.hash = "#home";
  await w.eval("adminRoute()");
  await until(() => q("#gsHomeBox .gs-banner"));
  ok("the Home page has the box above the dashboard, and draws the banner into it", !!q("#gsHomeBox .gs-banner") && /step 2 of 4/.test(q("#gsHomeBox").textContent) &&
    !!(q("#gsHomeBox").compareDocumentPosition(q(".home-dash")) & w.Node.DOCUMENT_POSITION_FOLLOWING));

  console.log("\n=== 4. Global settings: Run again, the one-time card, the banner, the section ids ===");
  const settingsBox = (state, opts) => homeBox(state, Object.assign({ where: "settings" }, opts || {}));
  box = await settingsBox(null);
  ok("an install set up before the questions (not new, never started): the one-time card", !!box.querySelector("#gsNewCard") &&
    /New: answer a few questions to tidy up your menus\./.test(box.textContent) && /Pages you don't use go away\. Nothing is deleted\./.test(box.textContent));
  ok("…with Answer the questions (#getstarted) and No thanks", (box.querySelector('#gsNewCard a[href="#getstarted"]') || {}).textContent === "Answer the questions" &&
    (box.querySelector("#gsNewCardDismiss") || {}).textContent === "No thanks");
  ok("…and below it Run the setup questions again, to #getstarted", (box.querySelector("#gsRunAgain") || {}).textContent === "Run the setup questions again" && box.querySelector("#gsRunAgain").getAttribute("href") === "#getstarted");
  box = await settingsBox(null, { fresh: true });
  ok("a new install gets no card (it is sent to the questions instead), only Run again", !box.querySelector("#gsNewCard") && !!box.querySelector("#gsRunAgain"));
  box = await settingsBox(started({ step: "d:email" }));
  ok("started: the banner (step 3 of 4) and Run again, no card", /Finish the setup questions\. You're on step 3 of 4\./.test(box.textContent) && !box.querySelector("#gsNewCard") && !!box.querySelector("#gsRunAgain"));
  box = await settingsBox(started({ appliedAt: "2026-11-03T06:00:00.000Z" }));
  ok("applied: only Run the setup questions again", !box.querySelector(".gs-banner") && !box.querySelector("#gsNewCard") && !!box.querySelector("#gsRunAgain"));
  box = await settingsBox({ v: 1, dismissedAt: "2026-11-03T06:00:00.000Z" });
  ok("skipped from the card: the card never comes back, Run again stays", !box.querySelector("#gsNewCard") && !!box.querySelector("#gsRunAgain"));
  box = await settingsBox(null, { role: "manager" });
  ok("Manager sees Global settings but none of it (no card, no Run again)", box.innerHTML === "");
  box = await settingsBox(null, { fail: true });
  ok("the state can't be read: no card and no Run again", box.innerHTML === "");

  // No thanks: the real server saves dismissedAt.
  signIn("admin"); forget(); delete stub.getSetupWizard; dropSetting("setupWizard");
  putSetting("features", { quotes: true });   // set up before the questions: not new
  w.location.hash = "#settings";
  await w.eval("adminRoute()");
  await until(() => q("#gsSettingsBox #gsNewCard") && q("#adminPanel h2#gs-business"));
  ok("Global settings has the box at the top, with the card for this older install", !!q("#gsSettingsBox #gsNewCard") && !!q("#gsSettingsBox #gsRunAgain"));
  stub.saveSetupWizard = () => ({ status: 500, body: { status: "error", message: "The database is busy" } });
  sent.length = 0; toasts.length = 0;
  q("#gsNewCardDismiss").click();
  ok("No thanks is pressed once (disabled while it saves)", q("#gsNewCardDismiss").disabled === true);
  await until(() => toasts.length);
  ok("a failed save says so, keeps the card and lets it be pressed again", /^error: Couldn't save that: /.test(toasts[0] || "") && !!q("#gsNewCard") && q("#gsNewCardDismiss").disabled === false &&
    setting("setupWizard") == null);
  delete stub.saveSetupWizard;
  sent.length = 0;
  q("#gsNewCardDismiss").click();
  await until(() => !q("#gsNewCard"));
  const dis = sent.find(b => b.action === "saveSetupWizard") || {};
  ok("No thanks sends saveSetupWizard { dismiss: true } and nothing else", dis.dismiss === true && dis.state === undefined);
  const savedState = JSON.parse(setting("setupWizard") || "{}");
  ok("…the server records when and who (dismissedAt, dismissedBy)", !!savedState.dismissedAt && savedState.dismissedBy === "pat@example.com" && !savedState.appliedAt);
  ok("…the card goes at once, Run the setup questions again stays", !q("#gsNewCard") && !!q("#gsRunAgain"));
  sent.length = 0;
  await w.eval("getStartedInfo_(false)");
  ok("…and the remembered state is dropped, so the next look asks again", acts().includes("getSetupWizard"));
  w.location.hash = "#settings";
  await w.eval("adminRoute()");
  await until(() => q("#gsSettingsBox #gsRunAgain") && q("#adminPanel h2#gs-business"));
  ok("Global settings again: no card any more", !q("#gsNewCard") && !!q("#gsRunAgain"));
  sent.length = 0;
  forget();
  ok("signing in after No thanks: the Setup status redirect, never the questions", await landFrom("orders", { status: gaps }) === "settings");

  // The headings' ids.
  w.location.hash = "#settings";
  await w.eval("adminRoute()");
  await until(() => q("#adminPanel h2#gs-business"));
  await pause(100);
  const ids = [...d.querySelectorAll("#adminPanel [id^='gs-']")].map(e => e.id);
  const want = ["gs-business", "gs-email", "gs-locale", "gs-decoration", "gs-payments", "gs-terms", "gs-capacity", "gs-discountRules", "gs-giftCards", "gs-salesTax", "gs-accounting", "gs-pricing", "gs-rush", "gs-features"];
  const missingIds = want.filter(i => !ids.includes(i));
  ok("every Global settings section has its id" + (missingIds.length ? " (missing " + missingIds.join(", ") + ")" : ""), missingIds.length === 0);
  ok("…each once", new Set(ids).size === ids.length);
  const heading = (id, re) => { const e = q("#" + id); return !!e && e.tagName === "H2" && re.test(e.textContent); };
  ok("…on the headings they name: Business profile, Customer emails, Region, Decoration types, Payment methods", heading("gs-business", /^Business profile$/) && heading("gs-email", /^Customer emails$/) &&
    heading("gs-locale", /^Region$/) && heading("gs-decoration", /^Decoration types$/) && heading("gs-payments", /^Payment methods$/));
  ok("…Net 30 terms, Discount codes, Gift cards, Sales tax, Bookkeeping, Pricing, Rush orders, Features", heading("gs-terms", /^Net 30 terms$/) && heading("gs-discountRules", /^Discount codes$/) &&
    heading("gs-giftCards", /^Gift cards$/) && heading("gs-salesTax", /^Sales tax$/) && heading("gs-accounting", /^Bookkeeping$/) && heading("gs-pricing", /^Pricing$/) &&
    heading("gs-rush", /^Rush orders$/) && heading("gs-features", /^Features$/));
  ok("…and Scheduling's anchor sits right before its heading", !!q("#gs-capacity") && q("#gs-capacity").nextElementSibling && q("#gs-capacity").nextElementSibling.id === "gCapSection");
  let scrolled = [];
  w.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.id); };
  w.location.hash = "#settings/salesTax";
  await w.eval("adminRoute()");
  await until(() => scrolled.length);
  ok("#settings/salesTax opens Global settings scrolled to Sales tax", scrolled.join() === "gs-salesTax" && !!q("#adminPanel h2#gs-salesTax") && w.eval("window._gScrollTo") === null);
  scrolled = [];
  w.location.hash = "#settings/giftCards";
  await w.eval("adminRoute()");
  await until(() => scrolled.length);
  ok("#settings/giftCards to Gift cards", scrolled.join() === "gs-giftCards");
  scrolled = [];
  w.location.hash = "#settings/nothingHere";
  await w.eval("adminRoute()");
  await until(() => q("#adminPanel h2#gs-business"));
  await pause(100);
  ok("an unknown section opens Global settings at the top (no scroll)", scrolled.length === 0 && !!q("#gs-business"));
  w.eval("window._gScrollTo = null");

  console.log("\n=== 5. Settings → Setup questions: the menu, who sees it, the Roles screen, the route ===");
  const settingsMenu = () => (w.eval("adminNavGroups_()").find(g => g.label === "Settings") || { items: [] }).items.filter(Array.isArray).map(i => i[0] + "=" + i[1]);
  signIn("admin");
  const adm = settingsMenu();
  ok("the Settings menu has Setup questions right after Global settings", adm.indexOf("getstarted=Setup questions") === adm.indexOf("settings=Global settings") + 1 && adm.indexOf("settings=Global settings") >= 0);
  signIn("manager");
  ok("Manager sees it (reads Global settings)", settingsMenu().includes("getstarted=Setup questions") && w.eval('adminCanOpen_("#getstarted/types")') === true);
  signIn("staff");
  ok("Back office doesn't, and can't open #getstarted", !settingsMenu().includes("getstarted=Setup questions") && w.eval('adminCanOpen_("getstarted")') === false);
  signIn("production");
  ok("Production doesn't either", !settingsMenu().includes("getstarted=Setup questions") && w.eval('adminCanOpen_("getstarted")') === false);
  const P = roles;
  const gsItem = P.PERMISSION_AREAS.flatMap(m => m.items).find(i => i.hash === "getstarted") || {};
  ok("permissions.js: the Settings item Setup questions follows Global settings, with the same function", gsItem.label === "Setup questions" && gsItem.follows === "settings" &&
    JSON.stringify(gsItem.fns.map(f => f[0])) === '["settings.global"]' && P.PERMISSION_AREAS.find(m => m.items.includes(gsItem)).key === P.PERMISSION_AREAS.find(m => m.items.some(i => i.hash === "settings")).key);
  const permLib = new Function(read("functions/_lib/permissions.js").replace(/export (async function|function|const)/g, "$1") + "\nreturn { ITEM_OF_FN, MENU_OF_ITEM };")();
  ok("…so settings.global stays Global settings' own function", permLib.ITEM_OF_FN["settings.global"] === "settings");
  ok("the actions behind it: getSetupWizard at read, saveSetupWizard at edit", JSON.stringify(P.ACTION_PERM.getSetupWizard) === JSON.stringify([["settings.global", "read"]]) &&
    JSON.stringify(P.ACTION_PERM.saveSetupWizard) === JSON.stringify([["settings.global", "edit"]]));
  // The Roles screen: no switch of its own.
  signIn("admin");
  const panel = d.createElement("div"); panel.id = "adminPanel"; q("#app").innerHTML = ""; q("#app").appendChild(panel);
  w.eval(`_rolesData = { areas: ${JSON.stringify(P.PERMISSION_AREAS)}, roles: [], myRank: 9, myLevels: ${JSON.stringify(P.effectivePermissions(P.DEFAULT_ROLES.admin))}, everywhere: [] };
    _roleDraft = { key: "", name: "Example role", canEdit: true, permissions: { menus: {}, items: {}, fns: { "settings.global": "read" } } };`);
  w.eval("renderRolesTab_()");
  ok("the Roles screen shows Global settings with its switch, and no second switch for Setup questions", !!panel.querySelector('input[data-item="settings"]') && !panel.querySelector('input[data-item="getstarted"]') &&
    panel.querySelectorAll('input[data-item="settings"]').length === 1);
  w.eval('roleSetMenu_("settings", true)');
  ok("turning the Settings menu on doesn't touch Setup questions' own entry", !("getstarted" in w.eval("_roleDraft.permissions.items")) && w.eval('_roleDraft.permissions.fns["settings.global"]') === "read");
  w.eval('roleSetMenu_("settings", false)');
  ok("…off: every Settings function to none (Global settings' too)", w.eval('_roleDraft.permissions.fns["settings.global"]') === "none" && w.eval('_roleDraft.permissions.menus.settings') === false);
  w.eval("_rolesData = null; _roleDraft = null;");

  // The route loads the two scripts in order, once.
  signIn("admin"); forget(); delete stub.getSetupWizard;
  ok("before #getstarted is opened, neither script is loaded", typeof w.renderGetStarted === "undefined" && !w.__getStarted);
  loader.missing.add("/admin-getstarted.js");
  w.location.hash = "#getstarted";
  await w.eval("adminRoute()");
  await until(() => /Couldn't load the setup questions/.test(q("#app").textContent));
  ok("the screens' script failing to load: \"Couldn't load the setup questions. Check your connection and reload the page.\"",
    /Couldn't load the setup questions\. Check your connection and reload the page\./.test(q("#app").textContent) && /Setup questions/.test(d.title) && /^#getstarted$/.test(w.location.hash));
  ok("…the model had loaded (it comes first)", !!w.__getStarted && typeof w.renderGetStarted === "undefined");
  loader.missing.clear();
  w.location.hash = "#getstarted";
  await w.eval("adminRoute()");
  await until(() => q("#gsRoot"));
  ok("…opened again once it can load: the questions, \"Set up OpenDecoDesk for your shop\"", !!q("#gsRoot") && typeof w.renderGetStarted === "function" && /Set up OpenDecoDesk for your shop/.test(q("#app").textContent));
  const scripts = () => [...d.querySelectorAll("script[src]")].map(s => new URL(s.src).pathname).filter(p => /getstarted/.test(p));
  ok("…each script is in the page once (the failed one was taken out)", scripts().filter(p => p === "/admin-getstarted.js").length === 1 && scripts().filter(p => p === "/admin-getstarted-model.js").length === 1);
  const real = w.renderGetStarted, calls = [];
  w.renderGetStarted = async (app, step) => { calls.push(step); };
  w.location.hash = "#getstarted/d%3Apayments";
  await w.eval("adminRoute()");
  ok("#getstarted/<step> hands the step on, decoded (d:payments)", calls.join() === "d:payments");
  w.location.hash = "#getstarted";
  await w.eval("adminRoute()");
  ok("#getstarted alone hands on no step", calls.length === 2 && calls[1] === "");
  w.renderGetStarted = real;
  ok("a loaded page doesn't load the scripts again", scripts().length === 2);
  // Moving away while the screens' script is still loading: nothing is drawn over the page now open.
  w.eval("delete window.renderGetStarted; _getStartedPagePromise = null;");
  let release; loader.hold = new Promise(res => { release = res; });
  w.location.hash = "#getstarted";
  const routing = w.eval("adminRoute()");
  await pause(50);
  w.history.replaceState(null, "", "#customers");
  q("#app").innerHTML = "<p id=\"t456Here\">Customers</p>";
  release(); loader.hold = null;
  await routing;
  await pause(50);
  ok("leaving #getstarted while its script loads: the page left open isn't drawn over", !!q("#t456Here") && !q("#gsRoot") && typeof w.renderGetStarted === "function");
  ok("…and only the screens' script was fetched again (the model was there)", scripts().filter(p => p === "/admin-getstarted-model.js").length === 1);
  ok("Get started's own styles: the banner, the card, its buttons and Run again", /\.gs-banner, \.gs-card\{/.test(read("public/admin.css")) && /\.gs-card-actions\{/.test(read("public/admin.css")) && /\.gs-again\{/.test(read("public/admin.css")));

  console.log("\n=== 6. The Production switch is \"Run order and production\" ===");
  const prod = lib.FEATURES.find(f => f.key === "production");
  ok("the server's feature list names it Run order and production", prod.label === "Run order and production");
  ok("…and says it covers the Run order of every decoration type", /The Run order and Run times for every decoration type/.test(prod.description) && /Off: orders are still moved through their stages by hand/.test(prod.description));
  ok("the admin's own list (before Global settings loads) says the same", w.eval("FEATURE_LABELS_.production") === "Run order and production");
  dropSetting("features");
  putSetting("features", { production: false });
  r = await srv({ action: "listThreads" });
  ok("a production action with it off: 403 \"Run order and production is turned off…\"", r.status === 403 && r.body.message === "Run order and production is turned off. Turn it on under Settings → Global settings → Features.");
  r = await srv({ action: "saveGlobalSettingsAll", settings: { machine: {} } });
  ok("a Global settings section that needs it, saved with it off, names it the same way", r.status >= 400 && /Run order and production is turned off/.test(JSON.stringify(r.body)));
  w.location.hash = "#settings";
  await w.eval("adminRoute()");
  await until(() => q("#gFeatures") && q("#adminPanel h2#gs-business"));
  const row = q("#gFeatRow-production") || [...d.querySelectorAll("#gFeatures *")].find(e => /^Run order and production$/.test((e.textContent || "").trim()));
  ok("Global settings → Features shows the row as Run order and production", !!row && /Run order and production/.test((q("#gFeatRow-production") || row).textContent) &&
    ![...d.querySelectorAll("#gFeatures label, #gFeatures strong, #gFeatures span")].some(e => /^Production$/.test(e.textContent.trim())));
  w.eval("renderFeatureOff_(document.getElementById('app'), 'production', 'runorder')");
  ok("its \"turned off\" page: Run order and production is turned off", /^Run order and production is turned off$/.test(q("#app h1").textContent) && /Run order and production is turned off/.test(d.title));
  const badge = w.eval('siteFeatures = { production: false }; fulfillmentBadge("", { needsDigitizing: false }, "digitizingComplete")');
  ok("an order's Not needed badge (digitizing, with it off) names it too", /title="Run order and production is turned off \(Global settings → Features\)/.test(badge));
  w.eval("siteFeatures = {}");
  dropSetting("features"); putSetting("features", { quotes: true });
  const readme = read("README.md"), conf = read("docs/configuration.md"), ops = read("docs/operations.md");
  ok("README lists the switch as **Run order and production**", /\*\*Run order and production\*\*/.test(readme) && !/- \*\*Production\*\* —/.test(readme));
  ok("docs/configuration.md lists it in the Features row", /Storefront, Run order and production, Bookkeeping/.test(conf));
  ok("docs/operations.md's setup questions table maps the Run order question to it", /Do you want to track each job on a Run order\? \| Run order and production \|/.test(ops));

  console.log("\n=== 7. The shop wizard: the Payment step and the setup answers note ===");
  signIn("admin");
  r = await srv({ action: "createOrg", orgId: "example-club", subdomain: "exampleclub", name: "Example Club", ready: false, deliveryOptions: [{ id: "pickup", type: "pickup", label: "Local pickup", fee: 0 }],
    enabledPayments: { card: true, venmo: true, zelle: false, check: true } });
  ok("a shop to set up (Example Club)", r.status === 200);
  // Global settings → Payment methods, saved as the page saves it (the payments section of saveGlobalSettingsAll).
  const setGlobalPayments = async (pay) => {
    const cur = (await srv({ action: "getGlobalSettings" })).body.globalSettings;
    return srv({ action: "saveGlobalSettingsAll", settings: { payments: Object.assign({}, cur.enabledPayments, pay) } });
  };
  const g1 = await setGlobalPayments({ venmo: false });
  ok("Venmo turned off for every shop (Global settings → Payment methods)", g1.status === 200 && (await srv({ action: "getGlobalSettings" })).body.globalSettings.enabledPayments.venmo === false);

  const openWizard = async (role) => { signIn(role || "admin"); sent.length = 0; await w.eval('renderShopWizard(document.getElementById("app"), "example-club")'); };
  delete stub.getSetupWizard;
  dropSetting("setupWizard");
  await openWizard();
  ok("the wizard reads the Global payment methods and the setup questions' state before its first screen", acts().includes("getGlobalSettings") && acts().includes("getSetupWizard") &&
    w.eval("JSON.stringify(_wiz.data.globals)") === JSON.stringify({ payments: Object.assign({}, (await srv({ action: "getGlobalSettings" })).body.globalSettings.enabledPayments), setupApplied: false }));
  const screen = (id) => { w.eval(`_wiz.state.step = ${JSON.stringify(id)}; wizDraw_();`); return q("#wizRoot"); };
  let root = screen("payment");
  let offered = [...root.querySelectorAll('input[name="wizPay"]')].map(i => i.value);
  ok("the Payment step offers Card, Zelle and Check, not Venmo", offered.join() === "card,zelle,check");
  ok("…and says \"Venmo is turned off for every shop. You can turn it on in Settings → Global settings → Payment methods.\"",
    (q("#wizPayOff") || {}).textContent === "Venmo is turned off for every shop. You can turn it on in Settings → Global settings → Payment methods.");
  ok("…the shop's own ticks are as saved (Zelle unticked for this shop)", [...root.querySelectorAll('input[name="wizPay"]:checked')].map(i => i.value).join() === "card,check");
  root.querySelectorAll('input[name="wizPay"]').forEach(i => { i.checked = false; });
  ok("nothing ticked: \"Pick at least one way to pay.\"", (await w.eval('wizScreen_({ id: "payment" }).save()')) === "Pick at least one way to pay.");
  root.querySelector('input[value="zelle"]').checked = true;
  root.querySelector('input[value="check"]').checked = true;
  sent.length = 0;
  ok("Zelle and Check ticked: saved", (await w.eval('wizScreen_({ id: "payment" }).save()')) === "");
  let saved = JSON.parse(d1.q("SELECT enabledPayments AS p FROM orgs WHERE orgId = 'example-club'").map(x => x.p)[0] || "{}");
  ok("…the shop keeps its own Venmo tick (a method off for every shop isn't touched), the others as ticked", saved.venmo === true && saved.card === false && saved.zelle === true && saved.check === true);
  await setGlobalPayments({ zelle: false });
  await openWizard();
  root = screen("payment");
  ok("two off: \"Venmo, Zelle are turned off for every shop. You can turn them on…\"", (q("#wizPayOff") || {}).textContent === "Venmo, Zelle are turned off for every shop. You can turn them on in Settings → Global settings → Payment methods." &&
    [...root.querySelectorAll('input[name="wizPay"]')].map(i => i.value).join() === "card,check");
  await setGlobalPayments({ card: false, check: false });
  await openWizard();
  root = screen("payment");
  ok("every method off for every shop: no boxes, the step says to turn one on first", !root.querySelector('input[name="wizPay"]') &&
    /Every payment method is turned off for all shops\. Turn one on in Settings → Global settings → Payment methods, then come back to this step\./.test(root.textContent) &&
    /Card, Venmo, Zelle, Check are turned off for every shop/.test((q("#wizPayOff") || {}).textContent));
  const before = d1.q("SELECT enabledPayments AS p FROM orgs WHERE orgId = 'example-club'")[0].p;
  sent.length = 0;
  ok("…its Next saves nothing to the shop", (await w.eval('wizScreen_({ id: "payment" }).save()')) === "" && !acts().includes("updateOrg") &&
    d1.q("SELECT enabledPayments AS p FROM orgs WHERE orgId = 'example-club'")[0].p === before);
  w.eval("_wiz.state.live = false; _wiz.state.checkOk = true");
  const live = w.eval("wizLiveScreen_()");
  ok("the Go live summary's Payment line: a dash when none is on", /<li>Payment: —<\/li>/.test(live.html || ""));
  await setGlobalPayments({ card: true, venmo: true, zelle: true, check: true });
  await openWizard();
  root = screen("payment");
  ok("all on again: all four offered, no note", [...root.querySelectorAll('input[name="wizPay"]')].map(i => i.value).join() === "card,venmo,zelle,check" && !q("#wizPayOff"));
  const live2 = w.eval("wizLiveScreen_()");
  ok("…and the Go live summary lists the shop's own (Venmo, Zelle, Check)", /<li>Payment: Venmo, Zelle, Check<\/li>/.test(live2.html || ""));
  // Reads that fail, or a role without Global settings: nothing narrowed.
  stub.getGlobalSettings = () => { throw new Error("offline"); };
  stub.getSetupWizard = () => { throw new Error("offline"); };
  await openWizard();
  ok("Global settings unreadable: payments unknown (null), every method offered", w.eval("JSON.stringify(_wiz.data.globals)") === JSON.stringify({ payments: null, setupApplied: false }) &&
    w.eval("wizPaymentsOn_().map(x => x[0]).join()") === "card,venmo,zelle,check");
  delete stub.getGlobalSettings; delete stub.getSetupWizard;
  signIn("staff"); sent.length = 0;
  const g = await w.eval("wizGlobals_()");
  ok("a role without Global settings: nothing asked, nothing narrowed", JSON.stringify(g) === JSON.stringify({ payments: null, setupApplied: false }) && sent.length === 0);
  stub.getGlobalSettings = () => ({ status: 200, body: { status: "ok", globalSettings: {} } });
  await openWizard();
  ok("Global settings with no payment methods saved: an empty map, every method offered", w.eval("JSON.stringify(_wiz.data.globals.payments)") === "{}" && w.eval("wizPaymentsOn_().length") === 4);
  delete stub.getGlobalSettings;

  // The Decoration step's note.
  await openWizard();
  root = screen("decorate");
  ok("setup questions never applied: the Decoration step has no note", !!root.querySelector('input[name="wizDeco"]') && !q("#wizDecoFromSetup"));
  putSetting("setupWizard", started({ step: "review" }));
  await openWizard();
  root = screen("decorate");
  ok("…started but not applied: still no note", !q("#wizDecoFromSetup"));
  putSetting("setupWizard", started({ appliedAt: "2026-11-03T06:00:00.000Z" }));
  await openWizard();
  root = screen("decorate");
  ok("applied: \"Picked up from your setup answers\" under the choices", !!q("#wizDecoFromSetup") && /^Picked up from your setup answers: these are the kinds of decoration you said you do\. To change them, go to Settings → Setup questions\.$/.test(q("#wizDecoFromSetup").textContent));
  ok("…its link opens the setup questions", (q("#wizDecoFromSetup a") || {}).getAttribute && q("#wizDecoFromSetup a").getAttribute("href") === "#getstarted");
  ok("…and the note is after the last choice", !!(root.querySelectorAll('input[name="wizDeco"]')[root.querySelectorAll('input[name="wizDeco"]').length - 1].compareDocumentPosition(q("#wizDecoFromSetup")) & w.Node.DOCUMENT_POSITION_FOLLOWING));
  await w.eval('renderShopWizard(document.getElementById("app"), null)');
  ok("a brand-new shop (#wizard/new) reads them too, before its first screen", w.eval("_wiz.data.globals.setupApplied") === true && /^#wizard\/new$/.test(w.location.hash));

  ok("no page errors in jsdom" + (errors.length ? " (" + errors.slice(0, 3).join(" | ") + ")" : ""), errors.length === 0);
  finished = true;
  dom.window.close();
  process.exit();
})();
