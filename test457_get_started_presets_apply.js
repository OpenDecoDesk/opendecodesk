process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const G = require("./public/admin-getstarted-model.js");

// Get started (phase 11), end to end on the server: each of the five common setups applied on a new, empty database
// through the real db.js and orders.js (sql.js), the way Settings → Setup questions does it — the live settings read
// with the page's own getters, the answers from the preset plus what the owner types on the detail pages, the model's
// buildPayload and diff, then phase A (one saveGlobalSettingsAll with the setupWizard section) and phase B (machines,
// capacity hours and supplies, one request each, the created map saved after each).
// Then: what each setup turned on and off (features, decoration types, payments, sales tax, scheduling, prices), the
// records it made, a re-run with one answer changed changing only that, a re-run with nothing changed, two admins (the
// settings changed after the questions were loaded), and that turning things off deleted nothing.
// The business's time zone is America/Chicago; the machine's own zone and date play no part. No outside service is
// called: fetch throws. Invented data only.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
global.fetch = async (url) => { throw new Error("unexpected outside call " + url); };
global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") + "\nasync function send_(env, m) { return true; }\n";
const SRC = strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/setupStatus.js")) + "\n" +
  strip(read("functions/_lib/vendorCredentials.js")) + "\n" + strip(read("functions/_lib/smtp.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => (globalThis.__role || 'admin') + '@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi };";

const ADMIN = "https://admin.example.com";
// A new, empty install: every migration, no settings saved, no orders. The orders endpoint as the role in
// globalThis.__role (the Admin when unset).
async function install(extraEnv) {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const L = new Function(SRC)();
  const env = Object.assign({ DB: d1, ROOT_DOMAIN: "example.com", SIGNING_SECRET: "test-signing-secret-for-457" }, extraEnv || {});
  const call = async (body, role) => {
    globalThis.__role = role || "admin";
    const res = await L.ordersApi({ env, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await res.text();
    let b; try { b = JSON.parse(text); } catch (e) { b = text; }
    return { status: res.status, body: b, ok: res.status >= 200 && res.status < 300 };
  };
  const q = (sql) => { const r = d1._raw.exec(sql)[0]; return r ? r.values : []; };
  const setting = (key) => { const r = q(`SELECT value FROM global_settings WHERE key = '${key}'`)[0]; return r ? JSON.parse(r[0]) : undefined; };
  // Every settings row but the list caches and the catalog version (both move on their own after a save).
  const settingsRows = (except = []) => Object.fromEntries(q("SELECT key, value FROM global_settings ORDER BY key")
    .filter(([k]) => !/^listCache/.test(k) && k !== "catalogVersion" && !except.includes(k)));
  const audits = (action) => q(`SELECT detail FROM audit_log WHERE action = '${action}' ORDER BY id`).map(r => JSON.parse(r[0] || "null"));
  return { d1, env, call, q, setting, settingsRows, audits };
}

// ---- The page's side (admin-getstarted.js), without the screens: the same reads, the same model calls, the same
// requests, in the same order. ----
async function loadLive(I) {
  const get = async (body, pick) => { const r = await I.call(body); return r.ok ? pick(r.body) : undefined; };
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
  const [feat, glob, business, loc, salesTax, shipFrom, accounting, email, digital, pricing, rush, discountRules, giftCards, terms, capacity, deco,
    machines, capacityResources, supplies] = await Promise.all([
    get({ action: "getFeatures" }, r => r),
    get({ action: "getGlobalSettings" }, r => obj(r.globalSettings).enabledPayments),
    get({ action: "getBusinessProfile" }, r => r.business),
    get({ action: "getLocaleSettings" }, r => r),
    get({ action: "getSalesTaxSettings" }, r => r.salesTax),
    get({ action: "getShipFromAddress" }, r => r.shipFrom),
    get({ action: "getAccountingSettings" }, r => r.accounting),
    get({ action: "getEmailSettings" }, r => r),
    get({ action: "getDigitalSettings" }, r => r.digital),
    get({ action: "getPricingSettings" }, r => r.pricing),
    get({ action: "getRushSettings" }, r => r.rush),
    get({ action: "getDiscountRules" }, r => r.discountRules || r.rules),
    get({ action: "getGiftCardSettings" }, r => r.giftCards || r.settings),
    get({ action: "getTermsSettings" }, r => r.terms),
    get({ action: "getCapacitySettings" }, r => r.capacity || r.settings),
    get({ action: "getDecorationSettings" }, r => r),
    get({ action: "listMachines" }, r => r.machines),
    get({ action: "listCapacityResources" }, r => r.resources),
    get({ action: "listSupplies", includeInactive: true }, r => r.supplies),
  ]);
  const f = obj(feat);
  return {
    features: obj(f.features), payments: glob, business, locale: loc && loc.locale, salesTax, accounting,
    email: email && email.emailSettings, digital, pricing, rush, discountRules, giftCards, terms, capacity,
    decoration: deco && Array.isArray(deco.types) ? { types: deco.types, pricing: deco.pricing || {} } : undefined,
    shipFrom, machines: Array.isArray(machines) ? machines : [], capacityResources: Array.isArray(capacityResources) ? capacityResources : [],
    supplies: Array.isArray(supplies) ? supplies : [], locked: Array.isArray(f.locked) ? f.locked : [],
  };
}
async function loadInfo(I) { const r = await I.call({ action: "getSetupWizard" }); return r.body; }
const ctxFor = (info, live, extra) => Object.assign({ desktop: false, locked: live.locked, costsView: true, phone: false, fresh: info.fresh === true, shopCount: 0,
  cloudflare: false, ready: Object.assign({}, info.ready), inUse: info.inUse || {}, created: Object.assign({}, (info.state || {}).created), skipped: [] }, extra || {});
// Step 1 and the preset (what the owner ticks and picks), then what they type on the detail pages.
function answersFor(live, ctx, types, presetId, details, stored) {
  let a = G.startAnswers(live, ctx, stored);
  a.types = types.slice();
  if (presetId) a = G.applyPreset(a, presetId, live, ctx).answers;
  for (const [page, parts] of Object.entries(details || {})) {
    if (page === "f") { Object.assign(a.f, parts); continue; }
    a.d[page] = a.d[page] || {};
    for (const [k, v] of Object.entries(parts)) a.d[page][k] = v && typeof v === "object" && !Array.isArray(v) ? Object.assign({}, a.d[page][k], v) : v;
  }
  return a;
}
// Review, then Apply: phase A (all or nothing), then phase B (the created map saved after each record).
async function applyAll(I, answers, opts = {}) {
  const live = await loadLive(I), info = await loadInfo(I);
  const ctx = ctxFor(info, live, opts.ctx);
  const payload = G.buildPayload(answers, live, ctx), diff = G.diff(live, payload);
  const out = { live, ctx, payload, diff, blocks: payload.warnings.filter(w => w.block), created: Object.assign({}, ctx.created), made: [], failed: [] };
  if (out.blocks.length && !opts.force) return out;
  await I.call({ action: "saveSetupWizard", state: { v: 1, step: "review", preset: answers.preset || null, answers } });
  const settings = Object.assign({}, diff.settings, { setupWizard: { preset: answers.preset || null, answers } });
  out.res = await I.call({ action: "saveGlobalSettingsAll", settings });
  if (!out.res.ok) return out;
  for (const rec of payload.records) {
    if (out.created[rec.cid] != null) continue;
    const r = G.resolveRecord(rec, out.created);
    const d = await I.call(Object.assign({ action: r.action }, r.body));
    if (!d.ok) { out.failed.push({ rec, d }); continue; }
    out.created[rec.cid] = d.body.id != null ? d.body.id : "made";
    out.made.push(rec.label);
    await I.call({ action: "saveSetupWizard", state: { step: "done", created: out.created } });
  }
  return out;
}
const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o[k]]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const featuresOf = (I) => I.call({ action: "getFeatures" }).then(r => r.body.features);
const FEATURE_KEYS = ["storefront", "production", "bookkeeping", "shipping", "designVerification", "digital", "quotes", "discounts", "giftCards",
  "emailCampaigns", "ownGarments", "scheduling", "supplies", "timeClock"];
const onOff = (f) => Object.fromEntries(FEATURE_KEYS.map(k => [k, f[k]]));
const BUSINESS = (name) => ({ business: { business: { name, supportEmail: "pat@example.com", ownerEmail: "pat@example.com", phone: "555-0100" },
  locale: { timeZone: "America/Chicago", country: "US" } } });
const SHIP_FROM = { name: "Example Print Co", street1: "12 Elm St", city: "Example City", state: "TX", zip: "75001", phone: "555-0100", email: "ship@example.com" };

(async () => {
  console.log("=== 1. Home embroidery shop: one person, embroidery, orders online and at pickup ===");
  {
    const I = await install();
    let info = await loadInfo(I);
    ok("a new database is fresh: the questions open on their own", info.fresh === true && info.state === null);
    ok("…and it holds no machines, capacity hours or supplies yet", I.q("SELECT count(*) FROM machines")[0][0] === 0 &&
      I.q("SELECT count(*) FROM capacity_resources")[0][0] === 0 && I.q("SELECT count(*) FROM supplies")[0][0] === 0);
    const live0 = await loadLive(I), ctx0 = ctxFor(info, live0);
    const answers = answersFor(live0, ctx0, ["embroidery"], "home-embroidery", Object.assign(BUSINESS("Example Club Stitching"), {
      payments: { business: { venmo: "example-club", zelle: "pat@example.com", mailingAddress: "12 Elm St, Example City, TX 75001" } },
      "pricing:embroidery": { pricing: { stitchPricing: true, centsPer1000: 125, minStitches: 5000, minCents: 600 } },
      fees: { pricing: { targetHourly: 40 } },
    }));
    const A = await applyAll(I, answers);
    ok("nothing on the review stops Apply", A.blocks.length === 0);
    ok("Apply saves every changed section in one request", A.res.ok && A.res.body.status === "ok");
    ok("…the answer lists the sections, with Setup questions last",
      same(A.res.body.sections.slice(-1), ["Setup questions"]) && ["Features", "Payment methods", "Business profile", "Region", "Decoration types"].every(s => A.res.body.sections.includes(s)));
    const sw = A.res.body.settings.setupWizard || {};
    ok("…and records it as applied, by whom, for the Home embroidery preset",
      sw.preset === "home-embroidery" && sw.appliedBy === "admin@example.com" && !!sw.appliedAt);
    const f = await featuresOf(I);
    ok("features on: online shop, Run order and production, design approval, quotes, discount codes, bookkeeping, supplies, customer garments",
      ["storefront", "production", "designVerification", "quotes", "discounts", "bookkeeping", "supplies", "ownGarments"].every(k => f[k] === true));
    ok("features off: digital products, gift cards, email campaigns, scheduling, time clock, and carrier shipping (pickup, no Shippo key)",
      ["digital", "giftCards", "emailCampaigns", "scheduling", "timeClock", "shipping"].every(k => f[k] === false));
    const deco = (await I.call({ action: "getDecorationSettings" })).body;
    ok("decoration types: embroidery only", same(deco.types, ["embroidery"]));
    ok("embroidery is priced by stitches: $1.25 a thousand, 5,000 at least, $6.00 at least",
      deco.pricing.embroidery.stitchPricing === true && deco.pricing.embroidery.centsPer1000 === 125 && deco.pricing.embroidery.minStitches === 5000 && deco.pricing.embroidery.minCents === 600);
    const pay = (await I.call({ action: "getGlobalSettings" })).body.globalSettings.enabledPayments;
    ok("payments: Venmo, Zelle and Check; no Card without a Stripe key; pay on pickup for local sales only; no gift card or Net 30",
      same(pick(pay, ["card", "venmo", "zelle", "check", "onDelivery", "onDeliveryLocalOnly", "giftCard", "net30"]),
        { card: false, venmo: true, zelle: true, check: true, onDelivery: true, onDeliveryLocalOnly: true, giftCard: false, net30: false }));
    const biz = (await I.call({ action: "getBusinessProfile" })).body.business;
    ok("the business profile has the name, emails, Venmo, Zelle and the address for checks",
      biz.name === "Example Club Stitching" && biz.supportEmail === "pat@example.com" && biz.venmo === "example-club" && biz.zelle === "pat@example.com" && /Example City/.test(biz.mailingAddress));
    const loc = (await I.call({ action: "getLocaleSettings" })).body.locale;
    ok("the business's time zone is America/Chicago", loc.timeZone === "America/Chicago" && loc.country === "US");
    const tax = (await I.call({ action: "getSalesTaxSettings" })).body.salesTax;
    ok("sales tax wasn't answered: it stays at none", tax.rateBps === 0 && tax.states.length === 0);
    const pr = (await I.call({ action: "getPricingSettings" })).body.pricing;
    ok("the target per hour is $40, the card fee left as it was", Number(pr.targetHourly) === 40 && Number(pr.cardPct) === 2.9);
    ok("the rush fee stays off", (await I.call({ action: "getRushSettings" })).body.rush.rule.mode === "off");
    ok("scheduling was never sent (it is off), so its settings row was never written", I.setting("capacity") === undefined && A.diff.settings.capacity === undefined);
    const machines = I.q("SELECT name, heads, needleCount FROM machines");
    ok("phase B made one machine: Machine A, 1 head, 15 needles", same(machines, [["Machine A", 1, 15]]));
    ok("…and the four embroidery supplies, each at a count of 0",
      same(I.q("SELECT name, kind, unit, quantity FROM supplies ORDER BY id"), [["Backing", "backing", "yard", 0], ["Bobbins", "bobbin", "each", 0], ["Needles", "needle", "each", 0], ["Thread", "thread", "cone", 0]]));
    ok("…and no capacity hours (scheduling is off)", I.q("SELECT count(*) FROM capacity_resources")[0][0] === 0);
    const st = I.setting("setupWizard") || { created: {} };
    ok("the created map names each record by its client id and its new id",
      st.created.m1 === machines.length && ["s:backing", "s:bobbins", "s:needles", "s:thread"].every(c => Number.isInteger(st.created[c])) && Object.keys(st.created).length === 5);
    ok("the stored state keeps the applied answers and the preset", st.preset === "home-embroidery" && same(st.appliedAnswers.types, ["embroidery"]) && !!st.appliedAt);
    const au = I.audits("settings.setup_wizard_applied");
    ok("the audit log says settings.setup_wizard_applied once, with the preset and the sections changed",
      au.length === 1 && au[0].preset === "home-embroidery" && au[0].sectionsChanged.includes("Features") && !au[0].sectionsChanged.includes("Setup questions"));
    info = await loadInfo(I);
    ok("once applied the database is no longer fresh", info.fresh === false && !!info.state.appliedAt);

    console.log("=== 2. Home embroidery again: one answer changed changes only that ===");
    const before = I.settingsRows(["features", "setupWizard"]), featBefore = I.setting("features");
    const recordsBefore = I.q("SELECT (SELECT count(*) FROM machines), (SELECT count(*) FROM supplies), (SELECT count(*) FROM capacity_resources)")[0];
    let r = await I.call({ action: "saveSetupWizard", state: { answers: Object.assign({}, answers, { f: Object.assign({}, answers.f, { quotes: false }) }) } });
    ok("changing the applied answers is refused until the questions are started again", r.status === 400 && /already applied/.test(r.body.message));
    r = await I.call({ action: "saveSetupWizard", restart: true });
    ok("Run the setup questions again: the last Apply is kept as lastAppliedAt and the made records stay in the map",
      r.ok && r.body.state.appliedAt === null && r.body.state.lastAppliedAt === st.appliedAt && r.body.state.created.m1 === st.created.m1);
    const live1 = await loadLive(I), info1 = await loadInfo(I), ctx1 = ctxFor(info1, live1);
    const re = G.answersFromSettings(live1, st.appliedAnswers, ctx1);
    ok("a re-run reads every answer back from the live settings, and the preset from the last Apply",
      re.preset === "home-embroidery" && same(re.types, ["embroidery"]) && re.f.quotes === true && re.f.giftCards === false && re.f.shipping === "pickup" && re.f.onDelivery === "local");
    re.f.quotes = false;
    const R = await applyAll(I, re);
    ok("the review lists one change: Quotes turns off", same(R.diff.changed, ["features"]) && same(R.diff.settings, { features: { quotes: false } }) &&
      R.diff.sections.find(s => s.key === "features").rows.filter(x => x.changed).map(x => x.label + " " + x.turns).join() === "Quotes off");
    ok("…and nothing is to be added: the machine and supplies are already there", R.payload.records.length === 0);
    ok("Apply saves Features and Setup questions only", R.res.ok && same(R.res.body.sections, ["Features", "Setup questions"]));
    const featAfter = I.setting("features");
    ok("Quotes is off now", featAfter.quotes === false);
    ok("…and every other switch is as it was", same(Object.assign({}, featAfter, { quotes: true }), featBefore));
    ok("…and every other setting is exactly as it was", same(I.settingsRows(["features", "setupWizard"]), before));
    ok("…and no machine, supply or capacity hour was added twice",
      same(I.q("SELECT (SELECT count(*) FROM machines), (SELECT count(*) FROM supplies), (SELECT count(*) FROM capacity_resources)")[0], recordsBefore));
    ok("the audit names the one section changed", same(I.audits("settings.setup_wizard_applied")[1].sectionsChanged, ["Features"]));

    console.log("=== 3. Home embroidery again: nothing changed ===");
    await I.call({ action: "saveSetupWizard", restart: true });
    const before3 = I.settingsRows(["setupWizard"]), appliedBefore = I.setting("setupWizard").lastAppliedAt;
    const live3 = await loadLive(I), info3 = await loadInfo(I), ctx3 = ctxFor(info3, live3);
    const same3 = G.answersFromSettings(live3, I.setting("setupWizard").appliedAnswers || re, ctx3);
    const N = await applyAll(I, same3);
    ok("the review says nothing changes: every section the answers touch reads the same as it is",
      N.diff.nothing === true && same(N.diff.settings, {}) && N.diff.sections.length > 5 && N.diff.sections.every(s => !s.changed));
    ok("…and nothing is to be added", N.payload.records.length === 0 && N.blocks.length === 0);
    ok("Apply with nothing changed still records it as applied (the Setup questions section alone)", N.res.ok && same(N.res.body.sections, ["Setup questions"]));
    const st3 = I.setting("setupWizard");
    ok("…with a new appliedAt, the earlier one kept as lastAppliedAt", !!st3.appliedAt && st3.lastAppliedAt === appliedBefore);
    ok("…and not one setting moved", same(I.settingsRows(["setupWizard"]), before3));
    ok("…and the audit says no section changed", same(I.audits("settings.setup_wizard_applied")[2].sectionsChanged, []));
    // The same records again, with the created map emptied: the live names still stop a second copy.
    const again = G.buildPayload(Object.assign({}, answers), await loadLive(I), Object.assign(ctxFor(await loadInfo(I), await loadLive(I)), { created: {} }));
    ok("with the created map lost, the machine and supplies are still not added again (found by name)", again.records.length === 0);
  }

  console.log("=== 4. DTF and screen print shop: staff, scheduling, Net 30, rush ===");
  {
    const I = await install({ SHIPPO_API_KEY: "test-key-for-stub" });
    const info = await loadInfo(I), live0 = await loadLive(I), ctx0 = ctxFor(info, live0);
    ok("with a Shippo key on the server the questions see shipping as ready", info.ready.shippo === true && info.ready.stripe === false);
    const bare = answersFor(live0, ctx0, ["dtf", "screenprint"], "dtf-screenprint", BUSINESS("Example Print Co"));
    const B0 = G.buildPayload(bare, live0, ctx0);
    ok("the preset's rush fee (the greater of two) stops Apply until its amount and percentage are filled in",
      B0.warnings.some(w => w.block && w.code === "rush_rule" && w.page === "d:extras" && /an amount and a percentage/.test(w.message)));
    const forced = await applyAll(I, bare, { force: true });
    ok("…and the server refuses it too, naming the Rush fee, and nothing is saved",
      forced.res.status === 400 && forced.res.body.section === "Rush fee" && I.setting("features") === undefined && I.setting("setupWizard").appliedAt === null);
    const answers = answersFor(live0, ctx0, ["dtf", "screenprint"], "dtf-screenprint", Object.assign(BUSINESS("Example Print Co"), {
      extras: { rush: { rule: { mode: "greater", amount: 10, pct: 15 }, taxable: true } },
      shipping: { shipFrom: SHIP_FROM },
      salesTax: { collect: true, salesTax: { ratePercent: 8.25, jurisdiction: "tx", taxMode: "exclusive", states: [{ state: "ok", ratePercent: 4.5 }] } },
      capacity: { capacity: { chunkMinutes: 20 }, resources: [
        { cid: "r1", kind: "person", name: "Pat Example", week: { mon: 480, tue: 480, wed: 480, thu: 480, fri: 240 } },
        { cid: "r2", kind: "machine", name: "Example Press", decorationTypes: ["dtf", "embroidery"], week: { mon: 600, tue: 600 } }] },
      "pricing:screenprint": { pricing: { inkColorCents: 75, screenSetupCents: 2000, maxColors: 6 } },
      "pricing:dtf": { pricing: { priceCents: 450, setupCents: 0 } },
    }));
    const A = await applyAll(I, answers);
    ok("with the amounts in, nothing stops Apply and it saves", A.blocks.length === 0 && A.res.ok);
    const f = await featuresOf(I);
    ok("features on: online shop, carrier shipping, production, design approval, quotes, discounts, gift cards, bookkeeping, scheduling, supplies, time clock, customer garments",
      ["storefront", "shipping", "production", "designVerification", "quotes", "discounts", "giftCards", "bookkeeping", "scheduling", "supplies", "timeClock", "ownGarments"].every(k => f[k] === true));
    ok("features off: digital products, and email campaigns (a new install's answer)", f.digital === false && f.emailCampaigns === false);
    ok("the ship-from address was saved with Shipping", same(pick((await I.call({ action: "getShipFromAddress" })).body.shipFrom, ["name", "street1", "city", "state", "zip"]),
      pick(SHIP_FROM, ["name", "street1", "city", "state", "zip"])));
    const deco = (await I.call({ action: "getDecorationSettings" })).body;
    ok("decoration types: DTF and screen print", same(deco.types, ["dtf", "screenprint"]));
    ok("screen print: 75¢ an ink colour, $20 a screen, 6 colours at most; DTF $4.50 a piece",
      deco.pricing.screenprint.inkColorCents === 75 && deco.pricing.screenprint.screenSetupCents === 2000 && deco.pricing.screenprint.maxColors === 6 && deco.pricing.dtf.priceCents === 450);
    const pay = (await I.call({ action: "getGlobalSettings" })).body.globalSettings.enabledPayments;
    ok("payments: Card, Venmo, Zelle, Check (as they were), gift cards at checkout and Net 30 on; no pay on delivery",
      same(pick(pay, ["card", "venmo", "zelle", "check", "onDelivery", "giftCard", "net30"]), { card: true, venmo: true, zelle: true, check: true, onDelivery: false, giftCard: true, net30: true }));
    const tax = (await I.call({ action: "getSalesTaxSettings" })).body.salesTax;
    ok("sales tax: 8.25% in TX on top of prices, and 4.5% for OK", tax.rateBps === 825 && tax.jurisdiction === "TX" && tax.taxMode === "exclusive" &&
      same(tax.states.map(s => [s.state, s.ratePercent]), [["OK", 4.5]]));
    const cap = (await I.call({ action: "getCapacitySettings" })).body.capacity;
    ok("scheduling: 20-minute chunks, DTF 5 minutes to set up and half a minute a piece", cap.chunkMinutes === 20 && cap.typeMinutes.dtf.setup === 5 && cap.typeMinutes.dtf.perPiece === 0.5);
    const rush = (await I.call({ action: "getRushSettings" })).body.rush;
    ok("the rush fee is the greater of $10 or 15%, taxed", rush.rule.mode === "greater" && Number(rush.rule.amount) === 10 && Number(rush.rule.pct) === 15 && rush.taxable === true);
    const res = (await I.call({ action: "listCapacityResources" })).body.resources;
    ok("phase B put Pat Example and Example Press on the capacity calendar with their hours",
      res.length === 2 && res.find(x => x.name === "Pat Example").kind === "person" && res.find(x => x.name === "Pat Example").weekJson.fri === 240 &&
      res.find(x => x.name === "Example Press").weekJson.mon === 600);
    ok("…the press takes only the shop's own types (embroidery, not ticked, is left out)", same(res.find(x => x.name === "Example Press").decorationTypes, ["dtf"]));
    ok("…and the starter supplies: DTF film, DTF powder and Plastisol ink (DTF ink wasn't picked)",
      same(I.q("SELECT name FROM supplies ORDER BY id").map(r => r[0]), ["DTF film", "DTF powder", "Plastisol ink"]));
    ok("…and no machine (no embroidery)", I.q("SELECT count(*) FROM machines")[0][0] === 0);
    ok("the created map has both hours and the three supplies", ["r1", "r2", "s:film", "s:powder", "s:plastisol"].every(c => Number.isInteger(I.setting("setupWizard").created[c])));
    ok("the audit names the preset", I.audits("settings.setup_wizard_applied")[0].preset === "dtf-screenprint");
  }

  console.log("=== 5. School and team stores: Net 30, pay on delivery, no carriers ===");
  {
    const I = await install();
    const info = await loadInfo(I), live0 = await loadLive(I), ctx0 = ctxFor(info, live0);
    const answers = answersFor(live0, ctx0, ["embroidery", "dtf"], "school-stores", Object.assign(BUSINESS("Example School District Stores"), {
      salesTax: { collect: false },
      extras: { terms: { defaultDays: 45 } },
    }));
    const A = await applyAll(I, answers);
    ok("it applies", A.blocks.length === 0 && A.res.ok);
    const f = await featuresOf(I);
    ok("features on: online shop, production, design approval, quotes, discounts, email campaigns, bookkeeping",
      ["storefront", "production", "designVerification", "quotes", "discounts", "emailCampaigns", "bookkeeping"].every(k => f[k] === true));
    ok("features off: carrier shipping (bulk delivery), gift cards, digital, customer garments, time clock",
      ["shipping", "giftCards", "digital", "ownGarments", "timeClock"].every(k => f[k] === false));
    ok("scheduling and supplies keep a new install's answer (on)", f.scheduling === true && f.supplies === true);
    const pay = (await I.call({ action: "getGlobalSettings" })).body.globalSettings.enabledPayments;
    ok("payments: Net 30 on, pay on delivery for local sales only, no gift card",
      pay.net30 === true && pay.onDelivery === true && pay.onDeliveryLocalOnly === true && pay.giftCard === false);
    const terms = (await I.call({ action: "getTermsSettings" })).body.terms;
    ok("Net 30 terms: 45 days, starting at the invoice", terms.defaultDays === 45 && terms.startsAt === "invoice");
    ok("decoration types: embroidery and DTF", same((await I.call({ action: "getDecorationSettings" })).body.types, ["embroidery", "dtf"]));
    ok("I don't collect sales tax: no rate, no other states", (await I.call({ action: "getSalesTaxSettings" })).body.salesTax.rateBps === 0);
    ok("no machine, hours or supplies were picked, so none were made",
      A.payload.records.length === 0 && I.q("SELECT (SELECT count(*) FROM machines) + (SELECT count(*) FROM supplies) + (SELECT count(*) FROM capacity_resources)")[0][0] === 0);
  }

  console.log("=== 6. Craft and online seller: vinyl and sublimation, shipped, files to download ===");
  {
    const I = await install({ SHIPPO_API_KEY: "test-key-for-stub" });
    const info = await loadInfo(I), live0 = await loadLive(I), ctx0 = ctxFor(info, live0);
    const answers = answersFor(live0, ctx0, ["vinyl", "sublimation"], "craft-online", Object.assign(BUSINESS("Example Crafts"), {
      extras: { digital: { days: 14, downloads: 3 } },
      "pricing:vinyl": { pricing: { priceCents: 300, setupCents: 100 } },
      supplies: { picked: ["vinylRoll", "subPaper", "thread"] },   // Thread is an embroidery supply
    }));
    const A = await applyAll(I, answers);
    ok("it applies", A.blocks.length === 0 && A.res.ok);
    const f = await featuresOf(I);
    ok("features on: online shop, carrier shipping, digital products, discounts, gift cards, email campaigns, production, bookkeeping, supplies",
      ["storefront", "shipping", "digital", "discounts", "giftCards", "emailCampaigns", "production", "bookkeeping", "supplies"].every(k => f[k] === true));
    ok("features off: quotes, design approval, scheduling, time clock, customer garments",
      ["quotes", "designVerification", "scheduling", "timeClock", "ownGarments"].every(k => f[k] === false));
    const deco = (await I.call({ action: "getDecorationSettings" })).body;
    ok("decoration types: vinyl and sublimation (embroidery and DTF go off)", same(deco.types, ["vinyl", "sublimation"]));
    ok("vinyl: $3.00 a piece and $1.00 setup", deco.pricing.vinyl.priceCents === 300 && deco.pricing.vinyl.setupCents === 100);
    const pay = (await I.call({ action: "getGlobalSettings" })).body.globalSettings.enabledPayments;
    ok("payments: Card on, gift cards at checkout (a box never saved counts as on), no Net 30", pay.card === true && pay.giftCard !== false && pay.net30 !== true);
    ok("…already so on a new install, so Payment methods wasn't sent", A.diff.settings.payments === undefined && !A.res.body.sections.includes("Payment methods"));
    const dg = (await I.call({ action: "getDigitalSettings" })).body.digital;
    ok("downloads: 14 days, 3 downloads", dg.days === 14 && dg.downloads === 3);
    ok("the review warned that Card needs a Stripe key (it doesn't stop Apply)", A.payload.warnings.some(w => w.code === "card_not_ready" && !w.block));
    ok("supplies made: Heat transfer vinyl and Sublimation paper (Thread, picked earlier, is for embroidery, which isn't ticked)", same(I.q("SELECT name FROM supplies ORDER BY id").map(r => r[0]), ["Heat transfer vinyl", "Sublimation paper"]));
    ok("no machine: embroidery isn't ticked", I.q("SELECT count(*) FROM machines")[0][0] === 0);
  }

  console.log("=== 7. Contract decorator: business to business, no online shop ===");
  {
    const I = await install();
    const info = await loadInfo(I), live0 = await loadLive(I), ctx0 = ctxFor(info, live0);
    const answers = answersFor(live0, ctx0, ["embroidery", "dtf", "screenprint"], "contract", Object.assign(BUSINESS("Example Contract Embroidery"), {
      machines: { machines: [{ cid: "m1", name: "Example Six-Head", heads: 6, stitchesPerMinute: 900, needleCount: 15 }] },
      capacity: { resources: [{ cid: "r1", kind: "machine", name: "Six-head hours", machineCid: "m1", decorationTypes: ["embroidery"], week: { mon: 480 } },
        { cid: "r2", kind: "person", name: "Sam Example", week: { mon: 480, tue: 480 } }] },
      supplies: { picked: ["thread", "plastisol"] },
    }));
    const A = await applyAll(I, answers);
    ok("it applies", A.blocks.length === 0 && A.res.ok);
    const f = await featuresOf(I);
    ok("features on: production, quotes, customer garments, bookkeeping, scheduling, supplies, design approval (a new install's answer)",
      ["production", "quotes", "ownGarments", "bookkeeping", "scheduling", "supplies", "designVerification"].every(k => f[k] === true));
    ok("features off: online shop, gift cards, email campaigns, discount codes, carrier shipping",
      ["storefront", "giftCards", "emailCampaigns", "discounts", "shipping"].every(k => f[k] === false));
    ok("…and Digital products, on before, is turned off too though the question isn't asked without an online shop (§3)",
      (await featuresOf(await install())).digital === true && f.digital === false && !G.questionsFor(answers, ctx0).includes("digital"));
    const pay = (await I.call({ action: "getGlobalSettings" })).body.globalSettings.enabledPayments;
    ok("payments: Net 30 on, pay on pickup or delivery for any order", pay.net30 === true && pay.onDelivery === true && pay.onDeliveryLocalOnly === false);
    ok("decoration types: embroidery, DTF and screen print", same((await I.call({ action: "getDecorationSettings" })).body.types, ["embroidery", "dtf", "screenprint"]));
    const m = I.q("SELECT id, name, heads FROM machines");
    ok("phase B made the machine: Example Six-Head, 6 heads", m.length === 1 && m[0][1] === "Example Six-Head" && m[0][2] === 6);
    const res = (await I.call({ action: "listCapacityResources" })).body.resources;
    ok("…then its capacity hours, linked to the machine just made (its client id filled in with the new id)",
      res.find(x => x.name === "Six-head hours").machineId === m[0][0] && A.created.m1 === m[0][0]);
    ok("…and Sam Example's hours", res.some(x => x.name === "Sam Example" && x.kind === "person"));
    ok("…and Thread and Plastisol ink", same(I.q("SELECT name FROM supplies ORDER BY id").map(r => r[0]), ["Thread", "Plastisol ink"]));
    ok("the machine is made before the hours that name it", A.made.indexOf("Example Six-Head") < A.made.indexOf("Six-head hours"));
  }

  console.log("=== 8. Two admins: the settings changed after the questions were loaded ===");
  {
    const I = await install();
    const info = await loadInfo(I), liveA = await loadLive(I), ctxA = ctxFor(info, liveA);
    const answers = answersFor(liveA, ctxA, ["embroidery", "dtf"], "school-stores", BUSINESS("Example School District Stores"));
    const snapshot = JSON.stringify(G.liveFull(liveA));
    // The second admin saves Global settings meanwhile: a tagline and website (not asked in the questions), the PDF
    // receipt off (on the Email page of the questions), and Quotes off.
    const full = (await I.call({ action: "getBusinessProfile" }, "admin")).body.business;
    const b = await I.call({ action: "saveGlobalSettingsAll", settings: { business: Object.assign({}, full, { name: "Example Eagles", tagline: "Go Example Eagles", website: "eagles.example.com" }),
      email: { attachPdf: false, readyForPickup: true, shipped: true }, features: { quotes: false } } });
    ok("the second admin's save goes through", b.ok);
    const liveB = await loadLive(I);
    ok("the review sees the settings changed since the questions were loaded", JSON.stringify(G.liveFull(liveB)) !== snapshot);
    const A = await applyAll(I, answers);
    ok("the first admin's review re-reads them before building what Apply sends", A.res.ok);
    const rowsOf = (key) => (A.diff.sections.find(s => s.key === key) || { rows: [] }).rows.filter(r => r.changed);
    ok("the business name the first admin typed is a change from the second admin's (Example Eagles → their own)",
      rowsOf("business").some(r => r.key === "name" && r.was === "Example Eagles" && r.willBe === "Example School District Stores"));
    ok("the tagline and website, which the questions don't ask, aren't in the review as changes", !rowsOf("business").some(r => r.key === "tagline" || r.key === "website"));
    ok("the PDF receipt the second admin turned off shows as turning back on (the Email page held the earlier value)",
      rowsOf("email").some(r => r.key === "attachPdf" && r.was === "Off" && r.willBe === "On" && r.turns === "on"));
    ok("Quotes, turned off by the second admin, shows as turning on (the preset says yes)", rowsOf("features").some(r => r.key === "quotes" && r.turns === "on"));
    const biz = (await I.call({ action: "getBusinessProfile" })).body.business;
    ok("after Apply the second admin's tagline and website are still there (the profile is merged, not replaced)",
      biz.tagline === "Go Example Eagles" && biz.website === "https://eagles.example.com" && biz.name === "Example School District Stores");
    // Built from the values first loaded instead, the profile would have dropped them: the reason the review reads again.
    const stale = G.diff(liveA, G.buildPayload(answers, liveA, ctxA)).settings.business;
    ok("(built from the first read instead, the profile sent would have lost the tagline)", stale && stale.tagline === "");
  }

  console.log("=== 9. Turning things off deletes nothing ===");
  {
    const I = await install();
    const t = "2026-11-02T15:00:00.000Z";
    I.d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','${t}','${t}');
      INSERT INTO gift_cards (code, last4, initialCents, balanceCents, status, createdAt) VALUES ('GCEXAMPLE0000001','0001',5000,3400,'active','${t}');
      INSERT INTO discount_codes (code, kind, percentBps, maxUses, active, createdAt) VALUES ('EXAMPLE10','percent',1000,10,1,'${t}');
      INSERT INTO email_campaigns (name, subject, status, createdAt, updatedAt) VALUES ('Example fall sale','Fall sale','scheduled','${t}','${t}');
      INSERT INTO products (productId, orgId, type, name, createdAt, updatedAt, decorationType) VALUES ('tee','club','shirt','Club Tee','${t}','${t}','dtf');
      INSERT INTO products (productId, orgId, type, name, createdAt, updatedAt, digital) VALUES ('file','club','digital','Club Logo File','${t}','${t}',1);
      INSERT INTO transfers (name, quantity, createdAt, updatedAt) VALUES ('Example Club logo', 25, '${t}', '${t}');`);
    const counts = () => Object.fromEntries(I.q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('global_settings', 'audit_log', 'rate_limits') AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .map(([n]) => [n, I.q(`SELECT count(*) FROM "${n}"`)[0][0]]));
    const before = counts();
    const info = await loadInfo(I), live0 = await loadLive(I), ctx0 = ctxFor(info, live0);
    ok("the in-use counts see the gift card's balance, the code, the campaign and the DTF product",
      info.inUse.giftCards.count === 1 && info.inUse.giftCards.balanceCents === 3400 && info.inUse.discountCodes === 1 && info.inUse.campaigns === 1 && info.inUse.productsByType.dtf === 1);
    // Contract decorator with embroidery only: the online shop, gift cards, campaigns, discount codes and DTF go off.
    const answers = answersFor(live0, ctx0, ["embroidery"], "contract", BUSINESS("Example Club"));
    const A = await applyAll(I, answers);
    const say = (code) => (A.payload.warnings.find(w => w.code === code) || {}).message || "";
    ok("the review warns: 1 gift card still holds $34.00", /^1 gift card still hold/.test(say("off_giftCards")) && /\$34\.00/.test(say("off_giftCards")) && say("off_giftCards").includes(G.OFF_NOTE));
    ok("…1 discount code is still active", /^1 discount code is still active/.test(say("off_discounts")));
    ok("…1 campaign is scheduled and won't send", /^1 campaign is scheduled/.test(say("off_emailCampaigns")));
    ok("…1 product is DTF transfers, and stays", /^1 product is dtf transfers\. They stay/.test(say("off_type_dtf")));
    ok("…none of these stops Apply", A.blocks.length === 0 && A.res.ok);
    const f = await featuresOf(I);
    ok("the switches are off", ["storefront", "giftCards", "emailCampaigns", "discounts"].every(k => f[k] === false) &&
      same((await I.call({ action: "getDecorationSettings" })).body.types, ["embroidery"]));
    const after = counts();
    ok("not one row was deleted from any table: gift cards, codes, campaigns, products and transfers are all still there",
      Object.keys(before).every(k => after[k] >= before[k]) && after.gift_cards === 1 && after.discount_codes === 1 && after.email_campaigns === 1 && after.products === 2 && after.transfers === 1);
    ok("…and only the records the answers asked for were added (none here)", same(after, before));
    ok("the gift card still holds its balance, the campaign is still scheduled, the product is still DTF",
      I.q("SELECT balanceCents, status FROM gift_cards")[0].join() === "3400,active" && I.q("SELECT status FROM email_campaigns")[0][0] === "scheduled" &&
      I.q("SELECT decorationType FROM products WHERE productId = 'tee'")[0][0] === "dtf");
    const offList = await I.call({ action: "listGiftCards" });
    ok("while Gift cards is off its list is refused (hidden, not gone)", offList.status === 403);
    const back = await I.call({ action: "saveGlobalSettingsAll", settings: { features: { giftCards: true, discounts: true }, decoration: { types: ["embroidery", "dtf"] } } });
    const gc = await I.call({ action: "listGiftCards" }), dc = await I.call({ action: "listDiscountCodes" });
    ok("turned back on, the gift card and the code are listed again as they were",
      back.ok && gc.ok && gc.body.cards.length === 1 && gc.body.cards[0].last4 === "0001" && gc.body.cards[0].balanceCents === 3400 &&
      dc.ok && dc.body.codes.length === 1 && dc.body.codes[0].code === "EXAMPLE10" && dc.body.codes[0].active === true);
  }

  finished = true;
})();
