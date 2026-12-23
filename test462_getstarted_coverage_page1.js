process.env.TZ = "America/Chicago";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 11, the Get started pages (public/admin-getstarted.js, its first half: loading, the drawing and moving, step 1,
// the questions, the summary and the detail pages up to the machines): the paths the other Get started tests don't take.
// The real admin.js, the real model and the page in jsdom, every call answered by the real orders.js on sql.js (every
// migration applied) unless a check stands in for one answer (an older or differently shaped answer, a failure, a
// draft as saved). Invented data only; the clock is fixed at 2026-11-16 09:00 in the business time zone
// (America/Chicago), on the server and in the page. No outside service is called.
//   1. The setup questions not loaded; Skip all refused, then saved.
//   2. The live settings in other shapes: rules / settings / services, no list of locked switches, no business time
//      zone, decoration types without prices, lists that fail, no list of shops, no in-use counts, no cost view.
//   3. A draft as saved: no types, no step, lists that aren't lists; Not sure for a missing answer; the summary with
//      nothing ticked and with nothing off.
//   4. The questions: the two choice questions, the Shippo note, the turning-off note for pickup, nothing picked.
//   5. Business: outside the US, this computer's time zone, a field that's gone.
//   6. Payments: Stripe ready, the hidden boxes, a Venmo name that isn't one.
//   7. Sales tax: rows, add and remove, each refusal, not collecting, outside the US, a half-drawn screen.
//   8. Shipping and email with their keys ready.
//   9. Prices: amounts that aren't amounts, empty fields, a count out of range, a type with no price fields.
//  10. Machines: the live machines, add, remove, an added one kept, stitches a minute out of range.
//  11. Capacity: ship days and people missing from the draft.
//  12. Moving: a save refused or answered without a state, Save & exit refused, leaving while saving or loading,
//      done before Apply, scrolling and focus that throw, a screen whose wiring fails.
//  13. Someone else's draft read by a person with no email; a model with steps the page doesn't know.
//  14. The desktop program: its note, the presets' dropped answers, leaving during Next, payments without cards.
//  15. Apply when noting the records made can't be saved.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

const NOW = Date.parse("2026-11-16T15:00:00.000Z");   // 09:00 in Chicago
const fixClock = (D) => { const F = class extends D { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } }; return F; };
global.Date = fixClock(Date);

const outside = [];
global.fetch = async (url) => { outside.push(String(url)); throw new Error("unexpected outside call " + url); };
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/setupStatus.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role || 'admin'" }) + "\n" +
  "const copyVendorImage = async () => ({ ok: false }); const vendorCredentialsReady = () => false;\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi };")();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-462", TIME_ZONE: "America/Chicago" };

  globalThis.__role = "admin";
  const call = async (body) => {
    const waits = [];
    const res = await L.ordersApi({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const wizard = () => { const r = d1.q("SELECT value FROM global_settings WHERE key = 'setupWizard'")[0]; return r ? JSON.parse(r.value) : null; };

  const files = { "/admin.js": read("public/admin.js"), "/admin-getstarted-model.js": read("public/admin-getstarted-model.js"), "/admin-getstarted.js": read("public/admin-getstarted.js") };
  class Loader extends ResourceLoader { fetch(url) { const p = new URL(url).pathname; return Promise.resolve(Buffer.from(files[p] || "")); } }
  const sent = [], hook = {};
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(String(e && (e.stack || e.message) || e)));
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true,
    beforeParse(win) {
      win.Date = fixClock(win.Date);
      autoConfirm(win, () => true); win.open = () => null; win.scrollTo = () => {};
      win.matchMedia = (q) => ({ media: q, matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      win.fetch = async (url, init) => {
        const u = String(url);
        if (!u.includes("/api/orders")) return reply(200, { status: "admin", site: { rootDomain: ROOT } });
        const b = JSON.parse(init.body);
        sent.push(b);
        if (hook[b.action]) { const x = await hook[b.action](b); if (x) return x; }
        const r = await call(b);
        return reply(r.status, r.body);
      };
    } });
  const w = dom.window, d = w.document;
  await pause(150);
  await w.loadAdminScript();
  const toasts = [];
  let onToast = null;
  w.showToast = (m, bad) => { toasts.push({ m: String(m), bad: !!bad }); if (onToast) { const f = onToast; onToast = null; f(); } };
  const ADMIN = roles.asRole("admin", { name: "Pat Example", email: "pat@example.com" });
  w.eval('adminKey = "cookie"; adminOrgs = []; ' + ADMIN);
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const text = (s) => ((q(s) || {}).textContent || "").replace(/\s+/g, " ").trim();
  const hash = () => w.location.hash;
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const sentOf = (action) => sent.filter(b => b.action === action);
  const railIds = () => qa("[data-gs-step]").map(b => b.dataset.gsStep);
  // A side-list step's name, without its mark and its screen-reader word.
  const railName = (id) => { const b = q(`[data-gs-step="${id}"]`); if (!b) return ""; const c = b.cloneNode(true); c.querySelectorAll(".wiz-mark, .sr-only").forEach(x => x.remove()); return c.textContent.replace(/\s+/g, " ").trim(); };
  const open = async (h) => { w.location.hash = h; await w.eval("adminRoute()"); await wait(() => q("#gsQ") || /admin-empty/.test((q("#gsRoot") || {}).innerHTML || "")); await pause(30); };
  const pick = (name, value) => { const el = q(`input[name="${name}"][value="${value}"]`); el.checked = true; fire(el, "change"); return el; };
  const tick = (el, on) => { el.checked = on; fire(el, "change"); };
  const next = async () => { const was = hash(); q("#gsNext").click(); await wait(() => hash() !== was || text("#gsErr")); await pause(30); };
  const setVal = (sel, v) => { const el = typeof sel === "string" ? q(sel) : sel; el.value = v; return el; };
  // A draft as getSetupWizard gives it back (the server's own copy stays as it is until the page saves).
  const draft = (answers, extra) => Object.assign({ v: 1, step: "", answers, skipped: [], visited: [], created: {}, startedBy: "pat@example.com", startedAt: "2026-11-15T15:00:00.000Z",
    appliedAt: null, dismissedAt: null }, extra || {});
  const resume = (state, ready) => { hook.getSetupWizard = () => reply(200, { status: "ok", state, fresh: false, inUse: {}, ready: Object.assign({ desktop: false, cloudflare: false }, ready || {}) }); };
  const saved = () => (wizard() || {}).answers || {};
  const ALL_ON = { storefront: true, digital: true, shipping: "carriers", production: true, designVerification: true, quotes: true, discounts: true, giftCards: true,
    emailCampaigns: true, net30: true, onDelivery: "any", ownGarments: true, bookkeeping: true, scheduling: true, supplies: true, timeClock: true, rush: true };

  // ======================================================================================================
  console.log("=== 1. Not loaded; Skip all ===");
  {
    await open("#getstarted");
    ok("a new install opens on What do you make? with Skip all", text("#gsQ") === "What do you make?" && !!q("#gsSkipAll"));
    const model = w.__getStarted;
    w.__getStarted = undefined;
    await open("#getstarted/types");
    ok("the questions' model missing: The setup questions didn't load. Reload the page.", text("#gsRoot") === "The setup questions didn't load. Reload the page." && !q("#gsQ"));
    w.__getStarted = model;
    await open("#getstarted");
    hook.saveSetupWizard = () => reply(500, { status: "error", message: "The database is busy. Try again in a moment." });
    sent.length = 0;
    q("#gsSkipAll").click();
    ok("Skip all is locked while it saves", q("#gsSkipAll").disabled === true);
    await wait(() => text("#gsErr"));
    ok("Skip all refused: the server's reason under the buttons", text("#gsErr") === "The database is busy. Try again in a moment.");
    ok("…the page stays, Skip all can be pressed again, and nothing is saved", hash() === "#getstarted" && q("#gsSkipAll").disabled === false && wizard() === null);
    ok("…it asked to dismiss the questions", sentOf("saveSetupWizard").length === 1 && sentOf("saveSetupWizard")[0].dismiss === true);
    delete hook.saveSetupWizard;
    q("#gsSkipAll").click();
    await wait(() => hash() === "#settings");
    ok("Skip all saved: on to Global settings", hash() === "#settings");
    ok("…the questions are noted as dismissed by Pat, with no answers", !!wizard() && wizard().dismissedAt === "2026-11-16T15:00:00.000Z" && wizard().dismissedBy === "pat@example.com" && !wizard().answers);
    await open("#getstarted");
    ok("…and opening them again offers no Skip all", text("#gsQ") === "What do you make?" && !q("#gsSkipAll"));
  }

  // ======================================================================================================
  console.log("=== 2. The live settings in other shapes ===");
  {
    hook.getDiscountRules = () => reply(200, { status: "ok", rules: { multiple: true } });
    hook.getGiftCardSettings = () => reply(200, { status: "ok", settings: { sellOnline: false, amounts: [1500, 4000] } });
    hook.getCapacitySettings = () => reply(200, { status: "ok", settings: { chunkMinutes: 20 } });
    hook.getDecorationSettings = () => reply(200, { status: "ok", types: ["embroidery", "screenprint"] });
    hook.listMachines = () => reply(500, { status: "error", message: "busy" });
    hook.listCapacityResources = () => reply(500, { status: "error", message: "busy" });
    hook.listSupplies = () => reply(500, { status: "error", message: "busy" });
    hook.getFeatures = () => reply(200, { status: "ok", features: {} });
    hook.getLocaleSettings = () => reply(200, { status: "ok", locale: { country: "OTHER", timeZone: "" } });
    hook.getServiceKeysStatus = () => reply(200, { status: "ok", services: { cloudflare: { set: true, ready: true } } });
    hook.getEmailSettings = () => reply(200, { status: "ok", emailSettings: { attachPdf: false, readyForPickup: true, shipped: true }, mailbox: { via: "resend" } });
    hook.getSetupWizard = () => reply(200, { status: "ok", state: null, fresh: false });
    await open("#getstarted");
    // The list of shops not loaded (null): the page is drawn straight, without the route that loads it.
    w.eval("adminOrgs = null;");
    await w.eval("renderGetStarted(document.getElementById('app'))");
    await wait(() => q("#gsQ"));
    ok("decoration types answered without prices: Embroidery and Screen print ticked", qa('input[name="gsType"]:checked').map(x => x.value).join() === "embroidery,screenprint");
    ok("the key states answered as services: Cloudflare connected, so no Connect Cloudflare page", !railIds().includes("d:cloudflare") && railIds().includes("d:sitekeys"));
    ok("no list of shops: counted as none, so Your first shop is offered", railIds().includes("d:firstShop"));
    ok("features answered without lists: the online shop and scheduling read as on (Hours and capacity is a page)", railIds().includes("d:capacity") && railIds().includes("d:pricing:screenprint"));
    await open("#getstarted/d:business");
    ok("a region outside the US: Other (outside the US) is picked", q("#gsCountry").value === "OTHER" && q('#gsCountry option[value="US"]').selected === false);
    ok("no business time zone given: the box's example is America/Chicago", q("#gsTz").placeholder === "America/Chicago" && q("#gsTz").value === "");
    // This computer's time zone that can't be read: the box is emptied, or left as it is.
    const DTF = w.Intl.DateTimeFormat;
    setVal("#gsTz", "Europe/Paris");
    w.Intl.DateTimeFormat = function () { return { resolvedOptions: () => ({ timeZone: undefined }) }; };
    q("#gsTzHere").click();
    ok("a computer that gives no time zone: the box is emptied", q("#gsTz").value === "");
    setVal("#gsTz", "Europe/Paris");
    w.Intl.DateTimeFormat = function () { throw new w.RangeError("no time zones here"); };
    q("#gsTzHere").click();
    ok("a computer whose time zone can't be read: the box is left as it is, no error", q("#gsTz").value === "Europe/Paris");
    w.Intl.DateTimeFormat = DTF;
    await open("#getstarted/d:salesTax");
    ok("outside the US the tax page asks for a State or region, up to 50 letters", /State or region/.test(text('label[for="gsTaxState"]')) && q("#gsTaxState").getAttribute("maxlength") === "50");
    ok("…and has no other-states list", !q("#gsTaxAdd") && !q("#gsTaxStates"));
    await open("#getstarted/d:extras");
    { const dm = q('input[name="gsDiscMultiple"]'); ok("discount rules answered as rules: more than one code on an order is ticked", !!dm && dm.checked === true); }
    ok("gift card settings answered as settings: the amounts are 15, 40", q("#gsGiftAmounts").value === "15, 40");
    await next();
    const ex = saved().d.extras;
    ok("…and Next saves what the ticks say: more than one code, gift cards not sold online, 15 and 40", hash() !== "#getstarted/d:extras" && ex.discountRules.multiple === true &&
      ex.giftCards.sellOnline === false && JSON.stringify(ex.giftCards.amounts) === "[1500,4000]");
    await open("#getstarted/d:capacity");
    ok("capacity settings answered as settings: jobs round up to 20 minutes", q("#gsCapChunk").value === "20");
    await open("#getstarted/d:machines");
    ok("machines that can't be listed read as none", /You have no machines yet/.test(text(".wiz-body")));
    await open("#getstarted/d:email");
    ok("the email settings read: the PDF receipt box unticked, the other two ticked",
      q('input[name="gsEmail"][value="attachPdf"]').checked === false && q('input[name="gsEmail"][value="shipped"]').checked === true);
    sent.length = 0;
    const perms = w.eval("adminPerms");
    w.eval(`adminPerms = Object.assign({}, adminPerms, { "costs.view": "none" });`);
    await open("#getstarted");
    ok("someone who can't see costs: the prices aren't asked for, and there's no fees page", sentOf("getPricingSettings").length === 0 && !railIds().includes("d:fees"));
    w.eval("adminPerms = " + JSON.stringify(perms) + "; adminOrgs = [];");
    hook.getDecorationSettings = () => reply(200, { status: "ok" });
    await open("#getstarted");
    ok("decoration settings without a list of types: Embroidery and DTF, as on a new install", qa('input[name="gsType"]:checked').map(x => x.value).join() === "embroidery,dtf");
    for (const k of Object.keys(hook)) delete hook[k];
    sent.length = 0;
    await open("#getstarted");
    ok("the real email settings answer too (no stand-in)", sentOf("getEmailSettings").length === 1 && text("#gsQ") === "What do you make?");
    ok("…and the cost view asks for the prices", sentOf("getPricingSettings").length === 1 && railIds().includes("d:fees"));
  }

  // ======================================================================================================
  console.log("=== 3. A draft as saved ===");
  {
    resume(draft({ f: {}, d: {} }, { step: undefined, skipped: "d:business", visited: null }));
    await open("#getstarted");
    ok("a draft with no step opens on What do you make?", hash() === "#getstarted" && text("#gsQ") === "What do you make?");
    ok("…no types in it: nothing ticked", qa('input[name="gsType"]').length === 6 && qa('input[name="gsType"]:checked').length === 0);
    ok("…so only the contract decorator setup is offered", qa('input[name="gsPreset"]').map(x => x.value).filter(Boolean).join() === "contract");
    ok("…skipped and seen that aren't lists read as none", !qa(".wiz-step").some(b => b.classList.contains("wiz-warn")) && !q('[data-gs-step="d:business"]').classList.contains("wiz-done"));
    await open("#getstarted/f:quotes,discounts,giftCards");
    ok("questions with no answer in the draft show Not sure", ["quotes", "discounts", "giftCards"].every(id => q(`input[name="gsQ-${id}"][value="unsure"]`).checked));
    await open("#getstarted/summary");
    ok("the summary with nothing ticked: What you make: none ticked", /What you make: none ticked/.test(text(".wiz-body")));
    resume(draft({ types: ["embroidery"], preset: "", f: Object.assign({}, ALL_ON), d: {} }, { step: "summary" }));
    await open("#getstarted");
    ok("a draft that was on its summary resumes there", hash() === "#getstarted/summary" && text("#gsQ") === "Here's what you'll use");
    const lists = qa(".gs-sum");
    ok("everything answered Yes: Turned off says Nothing", lists.length === 2 && lists[1].textContent.trim() === "Nothing" && /Net 30 terms/.test(lists[0].textContent) && /Rush fee/.test(lists[0].textContent));
    // An applied run whose answers don't name the preset: the one saved beside them is kept.
    resume(draft(null, { preset: "school-stores", appliedAt: "2026-11-10T15:00:00.000Z", appliedAnswers: { f: {} } }));
    await open("#getstarted");
    ok("a re-run after Apply keeps the preset saved with it (school and team stores)", q('input[name="gsPreset"][value="school-stores"]').checked === true);
  }

  // ======================================================================================================
  console.log("=== 4. The questions ===");
  {
    resume(draft({ types: ["embroidery"], preset: "", f: { shipping: "pickup", onDelivery: "local" }, d: {} }, { step: "f:shipping,onDelivery" }));
    await open("#getstarted");
    ok("the shipping and pay-on-pickup screen", hash() === "#getstarted/f:shipping,onDelivery" && qa("fieldset[data-q]").length === 2);
    ok("shipping offers its three ways and Not sure", qa('input[name="gsQ-shipping"]').map(x => x.value).join() === "carriers,pickup,both,unsure" && /Carriers \(UPS or USPS, through Shippo\)/.test(text('fieldset[data-q="shipping"]')));
    ok("pay on pickup offers any order, local sales only, no and Not sure", qa('input[name="gsQ-onDelivery"]').map(x => x.value).join() === "any,local,no,unsure");
    ok("…with the draft's answers picked (pickup, local)", q('input[name="gsQ-shipping"][value="pickup"]').checked && q('input[name="gsQ-onDelivery"][value="local"]').checked);
    ok("pickup only while shipping is on: the turning-off note shows", !!q('[data-off-note="shipping"]') && q('[data-off-note="shipping"]').hidden === false);
    ok("no Shippo key: Labels need a Shippo key. Until then, offer pickup.", /Labels need a Shippo key\. You can add it on a later page\. Until then, offer pickup\./.test(text('fieldset[data-q="shipping"]')));
    pick("gsQ-onDelivery", "any");
    ok("changing a question with no turning-off note leaves the page as it is", !q('[data-off-note="onDelivery"]') && q('[data-off-note="shipping"]').hidden === false);
    for (const x of qa('input[name="gsQ-shipping"]')) x.checked = false;
    await next();
    ok("nothing picked for shipping counts as Not sure, and the choice keeps its word (any)", saved().f && saved().f.shipping === "unsure" && saved().f.onDelivery === "any");
  }

  // ======================================================================================================
  console.log("=== 5. Business ===");
  {
    hook.getLocaleSettings = () => reply(200, { status: "ok", locale: { country: "OTHER", timeZone: "" } });
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: { business: { business: { name: "Example Club", phone: "555-0100" } } } }, { step: "d:business" }));
    await open("#getstarted");
    ok("the business page, the phone from the draft", hash() === "#getstarted/d:business" && q("#gsBizPhone").value === "555-0100");
    setVal("#gsTz", "");
    q("#gsTzHere").click();
    ok("Use this computer's time zone fills in America/Chicago", q("#gsTz").value === "America/Chicago");
    q("#gsBizPhone").closest("label").remove();
    await next();
    ok("a field no longer on the screen saves as empty", saved().d.business.business.phone === "" && saved().d.business.business.name === "Example Club");
    ok("…the region outside the US is kept with the time zone", saved().d.business.locale.country === "OTHER" && saved().d.business.locale.timeZone === "America/Chicago");
    delete hook.getLocaleSettings;
  }

  // ======================================================================================================
  console.log("=== 6. Payments ===");
  {
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: { payments: { payments: { card: true, venmo: false, zelle: false, check: false } } } }, { step: "d:payments" }), { stripe: true });
    await open("#getstarted");
    ok("a Stripe key that works: Card says Ready.", hash() === "#getstarted/d:payments" && /Card\s*Ready\./.test(text(".wiz-methods")));
    ok("Venmo, Zelle and Check not ticked: their boxes are hidden", ["venmo", "zelle", "check"].every(k => q(`[data-pay-field="${k}"]`).hidden === true));
    tick(q('input[name="gsPay"][value="venmo"]'), true);
    ok("ticking Venmo shows its username box", q('[data-pay-field="venmo"]').hidden === false);
    tick(q('input[name="gsPay"][value="zelle"]'), true); tick(q('input[name="gsPay"][value="zelle"]'), false);
    ok("ticking then unticking Zelle hides its box again", q('[data-pay-field="zelle"]').hidden === true);
    setVal("#gsBizVenmo", "@example club");
    await next();
    ok("a Venmo username with a space is refused", text("#gsErr") === "A Venmo username has only letters, numbers, - and _." && hash() === "#getstarted/d:payments");
    setVal("#gsBizVenmo", "@example-club");
    await next();
    ok("…a good one is saved without its @, Venmo ticked and Card kept", hash() !== "#getstarted/d:payments" && saved().d.payments.business.venmo === "example-club" &&
      saved().d.payments.payments.venmo === true && saved().d.payments.payments.card === true);
  }

  // ======================================================================================================
  console.log("=== 7. Sales tax ===");
  {
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: { salesTax: { salesTax: { ratePercent: 0, jurisdiction: null, taxMode: "exclusive", states: [{ state: "KY", ratePercent: 6 }] } } } }, { step: "d:salesTax" }));
    await open("#getstarted");
    ok("another state in the draft and no yes or no: I collect sales tax is picked, the fields shown", q('input[name="gsTaxCollect"][value="yes"]').checked && q("#gsTaxFields").hidden === false);
    ok("…the home state left empty, Home state (2 letters) in the US", q("#gsTaxState").value === "" && /Home state \(2 letters\)/.test(text('label[for="gsTaxState"]')));
    ok("…prices have tax added on top", q("#gsTaxMode").value === "exclusive");
    ok("…the other state's row: KY at 6%", qa("[data-tax-row]").length === 1 && q("[data-tax-state]").value === "KY" && q("[data-tax-rate]").value === "6");
    q("#gsTaxAdd").click();
    ok("Add a state adds an empty row", qa("[data-tax-row]").length === 2 && qa("[data-tax-state]")[1].value === "");
    qa("[data-tax-remove]")[0].click();
    ok("Remove takes the KY row away", qa("[data-tax-row]").length === 1 && q("[data-tax-state]").value === "");
    setVal("#gsTaxRate", "20");
    await next();
    ok("a rate of 20% is refused", text("#gsErr") === "The tax rate must be between 0% and 15%." && hash() === "#getstarted/d:salesTax");
    setVal("#gsTaxRate", "");
    await next();
    ok("no rate typed is refused, not taken as 0%", text("#gsErr") === "Type the sales tax rate, or choose that you don't collect sales tax." && hash() === "#getstarted/d:salesTax");
    setVal("#gsTaxRate", "0"); setVal("#gsTaxState", "O1");
    await next();
    ok("a home state that isn't two letters is refused", text("#gsErr") === "The home state is its 2-letter code, like OH.");
    setVal("#gsTaxState", "oh"); setVal("[data-tax-state]", "k"); setVal("[data-tax-rate]", "6");
    await next();
    ok("another state that isn't two letters is refused", text("#gsErr") === "Each other state needs its 2-letter code and a rate from 0% to 15%.");
    setVal("[data-tax-state]", "in"); setVal("[data-tax-rate]", "7");
    q("#gsTaxAdd").click();
    await next();
    ok("good values move on", hash() !== "#getstarted/d:salesTax" && !text("#gsErr"));
    const t = saved().d.salesTax;
    ok("…saved: collecting, no rate typed is 0, OH, added on top, IN at 7% (the empty row left out)", t.collect === true && t.salesTax.ratePercent === 0 && t.salesTax.jurisdiction === "OH" &&
      t.salesTax.taxMode === "exclusive" && JSON.stringify(t.salesTax.states) === '[{"state":"IN","ratePercent":7}]');
    // A screen half gone when Back is pressed: what can be read isn't, and the move still happens.
    const after = hash();
    q("#gsBack").click();
    await wait(() => hash() === "#getstarted/d:salesTax");
    q("[data-tax-state]").remove();
    setVal("#gsTaxRate", "5");
    q("#gsBack").click();
    await wait(() => hash() !== "#getstarted/d:salesTax");
    ok("a row missing its state box: Back still moves", hash() === "#getstarted/d:payments" && after !== hash());
    ok("…and the answers weren't half read (the rate is still 0, IN still there)", saved().d.salesTax.salesTax.ratePercent === 0 && saved().d.salesTax.salesTax.states.length === 1);
    await open("#getstarted/d:salesTax");
    pick("gsTaxCollect", "no");
    ok("I don't collect sales tax hides the fields", q("#gsTaxFields").hidden === true);
    setVal("#gsTaxRate", "99");
    await next();
    ok("…and nothing on them is checked: it moves on with collect off", hash() !== "#getstarted/d:salesTax" && saved().d.salesTax.collect === false);
  }

  // ======================================================================================================
  console.log("=== 8. Shipping and email, keys ready ===");
  {
    resume(draft({ types: ["embroidery"], preset: "", f: { shipping: "carriers" }, d: {} }, { step: "d:shipping" }), { shippo: true, email: true });
    await open("#getstarted");
    ok("the ship-from page with a Shippo key: Shippo is set up", hash() === "#getstarted/d:shipping" && text(".wiz-body .wiz-ok") === "Shippo is set up. Rate quotes and labels work.");
    await open("#getstarted/d:email");
    ok("the email page with a way to send: Emails can go out now.", text(".wiz-body .wiz-ok") === "Emails can go out now." && !q(".wiz-body .wiz-warn"));
  }

  // ======================================================================================================
  console.log("=== 9. Prices ===");
  {
    resume(draft({ types: ["embroidery", "screenprint", "dtf"], preset: "", f: {}, d: {
      "pricing:embroidery": { pricing: { stitchPricing: true, centsPer1000: "abc", minStitches: null } },
      "pricing:screenprint": { pricing: { maxColors: null } } } }, { step: "d:pricing:embroidery" }));
    await open("#getstarted");
    ok("the embroidery prices: a price that isn't a number shows empty", hash() === "#getstarted/d:pricing:embroidery" && q("#gsPrice-centsPer1000").value === "");
    ok("…a count with no value and no lowest shows 0", q("#gsPrice-minStitches").value === "0");
    ok("…the stitch pricing blurb", /Stitch pricing works out a price from a design's stitch count/.test(text(".wiz-body")));
    setVal("#gsPrice-centsPer1000", "4.555");
    await next();
    ok("an amount with three decimals is refused, said without the ($)", text("#gsErr") === "Price per 1,000 stitches: type an amount in dollars, like 4.50." && hash() === "#getstarted/d:pricing:embroidery");
    setVal("#gsPrice-centsPer1000", "5"); setVal("#gsPrice-minStitches", "-5");
    await next();
    ok("a negative stitch minimum is refused: a whole number (it has no top)", text("#gsErr") === "Minimum stitches billed: a whole number.");
    setVal("#gsPrice-minCents", ""); setVal("#gsPrice-minStitches", "");
    await next();
    const pe = saved().d["pricing:embroidery"].pricing;
    ok("whole dollars, and empty boxes, are saved: $5 is 500 cents, the empty minimums 0", hash() === "#getstarted/d:pricing:dtf" && pe.centsPer1000 === 500 && pe.minCents === 0 && pe.minStitches === 0);
    ok("DTF: the price per location blurb, with its price box", /A job costs the price per location, plus one setup fee\./.test(text(".wiz-body")) && !!q("#gsPrice-priceCents"));
    await next();
    ok("screen print: the colours blurb", hash() === "#getstarted/d:pricing:screenprint" && /A job costs colours times the colour price for each location, plus a setup fee for every screen\./.test(text(".wiz-body")));
    ok("…Most colours with no value shows its lowest, 1, between 1 and 12", q("#gsPrice-maxColors").value === "1" && q("#gsPrice-maxColors").min === "1" && q("#gsPrice-maxColors").max === "12");
    ok("…the cost per colour is asked of someone who sees costs", !!q("#gsPrice-costCents"));
    setVal("#gsPrice-maxColors", "13");
    await next();
    ok("13 colours is refused: a whole number from 1 to 12", text("#gsErr") === "Most colours: a whole number from 1 to 12.");
    setVal("#gsPrice-maxColors", "6");
    await next();
    ok("6 colours is saved and moves on", hash() !== "#getstarted/d:pricing:screenprint" && saved().d["pricing:screenprint"].pricing.maxColors === 6);
    const dtfFields = w.eval("DECO_FIELDS_.dtf");
    w.eval("delete DECO_FIELDS_.dtf;");
    await open("#getstarted/d:pricing:dtf");
    ok("a type the admin page has no price fields for: only the blurb, no boxes", hash() === "#getstarted/d:pricing:dtf" && !q(".wiz-body input") && /plus one setup fee/.test(text(".wiz-body")));
    await next();
    ok("…and Next saves no prices for it", hash() !== "#getstarted/d:pricing:dtf" && JSON.stringify(saved().d["pricing:dtf"].pricing) === "{}");
    w.DECO_FIELDS_dtf = dtfFields; w.eval("DECO_FIELDS_.dtf = window.DECO_FIELDS_dtf; delete window.DECO_FIELDS_dtf;");
  }

  // ======================================================================================================
  console.log("=== 10. Machines ===");
  {
    hook.listMachines = () => reply(200, { status: "ok", machines: [{ id: 7, name: "Machine B" }] });
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: { machines: {} } }, { step: "d:machines" }));
    await open("#getstarted");
    ok("the machines page lists the machines you have now", hash() === "#getstarted/d:machines" && /Your machines now: Machine B/.test(text(".wiz-body")));
    ok("…a draft with no list of machines to add has no rows", qa("[data-mrow]").length === 0);
    q("#gsMachineAdd").click();
    ok("Add a machine adds a row with 1 head, no stitches a minute, a Remove, and the focus in its name", qa("[data-mrow]").length === 1 && q('[data-m="heads"]').value === "1" &&
      q('[data-m="spm"]').value === "" && !!q("[data-mremove]") && d.activeElement === q('[data-m="name"]'));
    setVal('[data-m="name"]', "Machine C"); setVal('[data-m="spm"]', "20");
    await next();
    ok("20 stitches a minute is refused", text("#gsErr") === "Machine C: stitches a minute is a whole number from 50 to 3,000." && hash() === "#getstarted/d:machines");
    setVal('[data-m="spm"]', "");
    await next();
    const m = saved().d.machines.machines;
    ok("no stitches a minute is saved as none, with 1 head and 15 needles", hash() !== "#getstarted/d:machines" && m.length === 1 && m[0].name === "Machine C" &&
      m[0].heads === 1 && m[0].stitchesPerMinute === null && m[0].needleCount === 15 && /^m/.test(m[0].cid));
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: { machines: { machines: [{ cid: "m1", name: "", heads: null, stitchesPerMinute: 700, needleCount: 12 },
      { cid: "m2", name: "Machine D", heads: 2, stitchesPerMinute: null }] } } }, { step: "d:machines", created: { m1: 4 } }));
    await open("#getstarted");
    const rows = qa("[data-mrow]");
    ok("a machine already added says Added, with no Remove", rows.length === 2 && /Added/.test(rows[0].textContent) && !rows[0].querySelector("[data-mremove]"));
    ok("…its heads, missing, show 1", rows[0].querySelector('[data-m="heads"]').value === "1");
    ok("one not added yet has Remove", !!rows[1].querySelector("[data-mremove]"));
    rows[1].querySelector("[data-mremove]").click();
    ok("Remove takes its row away", qa("[data-mrow]").length === 1);
    await next();
    const m2 = saved().d.machines.machines;
    ok("the added machine is kept though its name is empty, with its needles; the removed one is gone", m2.length === 1 && m2[0].cid === "m1" && m2[0].name === "" && m2[0].needleCount === 12 && m2[0].stitchesPerMinute === 700);
    delete hook.listMachines;
  }

  // ======================================================================================================
  console.log("=== 11. Capacity ===");
  {
    resume(draft({ types: ["embroidery"], preset: "", f: { scheduling: true }, d: { capacity: { capacity: { shipDays: null } } } }, { step: "d:capacity" }));
    await open("#getstarted");
    ok("ship days missing from the draft: Monday to Friday", hash() === "#getstarted/d:capacity" && qa('input[name="gsShipDay"]:checked').map(x => x.value).join() === "mon,tue,wed,thu,fri");
    ok("…no people or machines in the draft: none listed", qa("[data-rrow]").length === 0);
  }

  // ======================================================================================================
  console.log("=== 12. Moving ===");
  {
    const base = draft({ types: ["embroidery"], preset: "", f: {}, d: {} });
    resume(base);
    await open("#getstarted/done");
    ok("Done asked for before Apply: the review", hash() === "#getstarted/review" && text("#gsQ") === "Review and apply");
    await open("#getstarted/d:team");
    hook.saveSetupWizard = () => reply(500, { status: "error", message: "The database is busy." });
    toasts.length = 0;
    await next();
    ok("a draft that can't be saved: Couldn't save your answers, with the reason", toasts.some(t => t.bad && t.m === "Couldn't save your answers: The database is busy."));
    ok("…the move still happens", hash() !== "#getstarted/d:team");
    const at = hash();
    q("#gsExit").click();
    await wait(() => toasts.length > 1);
    await pause(40);
    ok("Save & exit refused: the page stays, with no Saved message", hash() === at && !toasts.some(t => /^Saved\./.test(t.m)));
    hook.saveSetupWizard = () => reply(200, { status: "ok" });
    toasts.length = 0;
    q("#gsBack").click();
    await wait(() => hash() !== at);
    ok("a save answered without the state: the move happens, no error", hash() !== at && !toasts.some(t => t.bad));
    delete hook.saveSetupWizard;
    // Leaving while the draft saves: the page that opened meanwhile is left alone.
    let release = null;
    hook.saveSetupWizard = () => new Promise(r => { release = () => r(null); });
    await open("#getstarted/d:team");
    q("#gsNext").click();
    await wait(() => !!release);
    w.location.hash = "#home"; await w.eval("adminRoute()"); await pause(30);
    release(); await pause(80);
    ok("leaving while it saves: Home stays, the questions aren't drawn over it", hash() === "#home" && !q("#gsRoot"));
    delete hook.saveSetupWizard;
    // Leaving while the page loads.
    await open("#getstarted");
    let loaded = null;
    hook.getSetupWizard = () => new Promise(r => { loaded = () => r(reply(200, { status: "ok", state: base, fresh: false, inUse: {}, ready: {} })); });
    const drawing = w.eval("renderGetStarted(document.getElementById('app'))");
    await wait(() => !!loaded);
    w.eval("_currentAdminHash = null;");
    loaded(); await drawing; await pause(30);
    ok("the page left while it loads (no page noted): it stops at Loading", /Loading/.test(text("#gsRoot")) && !q("#gsQ"));
    resume(base);
    // Scrolling and focus that throw don't stop a move.
    await open("#getstarted/d:team");
    w.scrollTo = () => { throw new Error("no scrolling here"); };
    const focus0 = w.HTMLElement.prototype.focus;
    w.HTMLElement.prototype.focus = function () { throw new Error("no focus here"); };
    await next();
    ok("scrolling and focus that fail: Next still moves on", hash() !== "#getstarted/d:team" && !!q("#gsQ"));
    w.scrollTo = () => {}; w.HTMLElement.prototype.focus = focus0;
    // A screen whose wiring fails says so, in place of the error line.
    const root = q("#gsRoot");
    let thrown = new w.Error("The machine list didn't draw.");
    root.querySelector = function (s) { if (s === "#gsMachineAdd") throw thrown; return w.Element.prototype.querySelector.call(this, s); };
    q('[data-gs-step="d:machines"]').click();
    await wait(() => hash() === "#getstarted/d:machines" && text("#gsErr"));
    ok("a screen whose wiring fails shows why", hash() === "#getstarted/d:machines" && text("#gsErr") === "The machine list didn't draw.");
    thrown = {};
    q('[data-gs-step="d:team"]').click();
    await wait(() => hash() === "#getstarted/d:team");
    q('[data-gs-step="d:machines"]').click();
    await wait(() => hash() === "#getstarted/d:machines" && text("#gsErr"));
    ok("…and a failure with no words: Something didn't load. Try again.", text("#gsErr") === "Something didn't load. Try again.");
    delete root.querySelector;
  }

  // ======================================================================================================
  console.log("=== 13. Someone else's draft; steps the page doesn't know ===");
  {
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: {} }, { startedBy: "sam@example.com", startedAt: undefined }));
    w.eval(roles.asRole("admin", { name: "Pat Example" }));
    await open("#getstarted/types");
    ok("someone else's draft with no start date, read by someone with no email: their name, no date",
      text(".wiz-body .wiz-warn") === "sam@example.com started these questions. Continue their answers, or start over." && !!q("#gsStartOver"));
    w.eval(ADMIN);
    // A model newer than the page: groups it has no name for, pages and questions the page doesn't know.
    const G = w.__getStarted;
    const extra = [{ id: "d:loose", group: 3, kind: "detail", page: "loose", title: "A loose page" }, { id: "d:unknown", group: 3, kind: "detail", page: "unknown", title: "An unknown page" }];
    w.__getStarted = Object.assign({}, G, {
      RAIL_GROUPS: [],
      DETAIL_PAGES: G.DETAIL_PAGES.concat([{ id: "loose", title: "A loose page", what: "Something new." }]),
      presetsFor: () => [],
      stepList: (a, ctx, live) => {
        const l = G.stepList(a, ctx, live);
        l.splice(l.findIndex(s => s.id === "review"), 0, ...extra);
        l.splice(l.findIndex(s => s.id === "summary"), 0, { id: "f:mystery", group: 2, kind: "questions", questions: ["mystery"], title: "A new question" });
        return l;
      } });
    resume(draft({ types: ["embroidery"], preset: "home-embroidery", f: {}, d: {} }));
    await open("#getstarted/types");
    ok("group headings the model has no name for show just the number", qa(".wiz-group").map(g => g.textContent.trim()).join("|") === "1 ·|2 ·|3 ·|4 ·");
    ok("a page the model names but the page doesn't: its title in the side list", railName("d:loose") === "A loose page");
    ok("a page neither knows: its id", railName("d:unknown") === "unknown");
    ok("a question the page has no short name for: its id", railName("f:mystery") === "mystery");
    ok("no common setups fit: no setups box", q("#gsPresetBox").innerHTML === "");
    await next();
    ok("Next with no setup to pick clears the preset", hash() !== "#getstarted" && saved().preset === "");
    await open("#getstarted/d:loose");
    ok("the loose page: its title and what it does, no fields, Skip for now", text("#gsQ") === "A loose page" && text(".wiz-help") === "What this does: Something new." && text(".wiz-body") === "" && !!q("#gsSkip"));
    await open("#getstarted/d:unknown");
    ok("a page the model doesn't describe: its title, an empty what-this-does", text("#gsQ") === "An unknown page" && text(".wiz-help") === "What this does:");
    // checkTypes that lets an empty pick through (a model that allows it): the preset's types fill in.
    w.__getStarted = Object.assign({}, G, { checkTypes: () => "" });
    resume(draft({ types: [], preset: "", f: {}, d: {} }));
    await open("#getstarted/types");
    pick("gsPreset", "contract");
    await next();
    ok("a setup picked with no types ticked: the setup's types are used (Embroidery and DTF for contract)", saved().preset === "contract" && JSON.stringify(saved().types) === '["embroidery","dtf"]');
    w.__getStarted = G;
    // The plain model: No, I'll answer each question clears a preset that was picked.
    resume(draft({ types: ["embroidery"], preset: "home-embroidery", f: {}, d: {} }));
    await open("#getstarted/types");
    pick("gsPreset", "");
    await next();
    ok("No, I'll answer each question: the preset is cleared", saved().preset === "" && hash() !== "#getstarted");
  }

  // ======================================================================================================
  console.log("=== 14. The desktop program ===");
  {
    const edition = w.eval("typeof siteEdition === 'undefined' ? null : siteEdition");
    w.eval("siteEdition = 'desktop';");
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: {} }));
    await open("#getstarted/types");
    ok("the desktop program: a note that an online shop and downloads aren't part of it", /An online shop and downloads are not part of the desktop version, so a setup leaves them out\./.test(text("#gsPresetBox")));
    toasts.length = 0;
    pick("gsPreset", "home-embroidery");
    await next();
    ok("a setup on the desktop program says what it left out", toasts.some(t => t.m === "Not part of the desktop version: Online shop, Digital products." && !t.bad));
    ok("…and leaves them out of the answers", hash() !== "#getstarted" && saved().preset === "home-embroidery" && !("storefront" in saved().f) && !("digital" in saved().f));
    // Leaving during Next (here, as the toast shows): the page doesn't move on or save.
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: {} }));
    await open("#getstarted/types");
    pick("gsPreset", "school-stores");
    sent.length = 0;
    onToast = () => w.eval('_currentAdminHash = "home";');
    q("#gsNext").click();
    await pause(80);
    ok("the page left during Next: no move and no save", hash() === "#getstarted" && sentOf("saveSetupWizard").length === 0 && text("#gsQ") === "What do you make?");
    w.eval('_currentAdminHash = "getstarted";');
    await open("#getstarted/d:payments");
    ok("desktop payments: no Card box", !q('input[name="gsPay"][value="card"]') && !!q('input[name="gsPay"][value="venmo"]'));
    await next();
    ok("…and Next saves the other three, no card", Object.keys(saved().d.payments.payments).sort().join() === "check,venmo,zelle");
    w.eval("siteEdition = " + JSON.stringify(edition) + ";");
  }

  // ======================================================================================================
  console.log("=== 15. Apply, when noting the records can't be saved ===");
  {
    resume(draft({ types: ["embroidery"], preset: "", f: {}, d: { machines: { machines: [{ cid: "m9", name: "Machine E", heads: 1, stitchesPerMinute: 700, needleCount: 15 }] } } }, { step: "review" }));
    await open("#getstarted");
    await wait(() => q("#gsApply") || /Fix these first/.test(text("#gsReview")));
    ok("the review offers Apply, with Machine E to add", !!q("#gsApply") && /Machine: Machine E/.test(text("#gsReview")));
    hook.saveSetupWizard = (b) => (b.state && !("answers" in b.state) ? reply(500, { status: "error", message: "The database is busy." }) : null);
    toasts.length = 0;
    q("#gsApply").click();
    await wait(() => hash() === "#getstarted/done", 800);
    await pause(60);
    ok("Apply still ends on Done, saying Machine E was added", hash() === "#getstarted/done" && /Added: Machine E/.test(text(".wiz-body")));
    ok("…the machine is made once", d1.q("SELECT count(*) AS n FROM machines WHERE name = 'Machine E'")[0].n === 1);
    ok("…the record made couldn't be noted, and that isn't shown as an error", !Object.keys((wizard() || {}).created || {}).includes("m9") && !toasts.some(t => t.bad));
    delete hook.saveSetupWizard;
    delete hook.getSetupWizard;
  }

  console.log("=== The end ===");
  ok("no page error was thrown", errors.length === 0 || (console.log(errors.join("\n")), false));
  ok("no outside service was called", outside.length === 0);
  finished = true;
  const { passed, failed } = require("./testlib/check").counts();
  console.log(`${passed} checks passed, ${failed} failed`);
})();
