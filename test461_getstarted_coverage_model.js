process.env.TZ = "America/Chicago";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Get started (phase 11): the parts a coverage run found never ran under the other tests.
//   1. The model (public/admin-getstarted-model.js), called the way a caller may: without ctx or live (the server's
//      defaults then), records with no name (skipped, and a live one without a name blocks nothing), blank and null
//      fields (read as empty), a section the review doesn't know (shown under its own key), the rush rule's blank
//      estimate fields, and the script loaded with no window (globalThis) and as a module.
//   2. The admin page (public/admin.js, in jsdom with the real orders.js and db.js behind fetch): the sign-in step that
//      opens the setup questions (only for a role that can change Global settings), a Home box removed while its read
//      was out, the "no digitizing needed" badge with Run order on, the loader when only the screens are there, the
//      shop wizard when a read fails or answers without payment methods, and Your domain once the domain is connected.
// Invented data only (Example Club, pat@example.com). Nothing outside is called. Business zone America/Chicago.

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const J = (v) => JSON.stringify(v);
const eq = (a, b) => J(a) === J(b);

const SRC = read("public/admin-getstarted-model.js");
const win = {};
new Function("window", "module", SRC)(win, undefined);
const G = win.__getStarted;
const SHIP_FROM = { name: "Example Stitch", street1: "12 Elm St", city: "Columbus", state: "OH", zip: "43004", phone: "614-555-0100", email: "ship@example.com" };

(async () => {
  console.log("=== 1. The model: loaded with no window, and as a module ===");
  const mod = { exports: {} };
  const before = globalThis.__getStarted;
  new Function("window", "module", SRC)(undefined, mod);
  ok("with no window, it is set on globalThis", !!globalThis.__getStarted && globalThis.__getStarted.VERSION === 1 && before === undefined);
  ok("…and with a module, module.exports is the same set of functions", mod.exports === globalThis.__getStarted && typeof mod.exports.buildPayload === "function");
  delete globalThis.__getStarted;

  console.log("=== The model: callers that leave out ctx or live ===");
  ok("every question is asked with no answers and no ctx (the cloud version, nothing answered)", eq(G.questionsFor(), G.QUESTIONS.map(q => q.id)));
  const eff = G.effectiveFeatures({ f: { quotes: false } });
  ok("effectiveFeatures with no live: the server's defaults (Online shop on, Time clock and own garments off), the answers on top",
    eff.storefront === true && eff.timeClock === false && eff.ownGarments === false && eff.quotes === false && eff.shipping === true);
  ok("…where featureOn with no live says it doesn't know (null)", G.featureOn("storefront", { f: {} }, null) === null);
  let pr = G.applyPreset({}, "home-embroidery");
  ok("a preset with no live or ctx: pickup (no Shippo key known), and Machine A to add (no machines live)",
    pr.answers.f.shipping === "pickup" && pr.answers.d.machines.machines.length === 1 && pr.answers.d.machines.machines[0].name === "Machine A" && eq(pr.dropped, []));
  ok("…card not ticked (no Stripe key known), the embroidery type picked", pr.answers.d.payments.payments.card === false && eq(pr.answers.types, ["embroidery"]) && pr.answers.preset === "home-embroidery");
  pr = G.applyPreset({ d: { payments: { payments: { venmo: false, zelle: true } } } }, "home-embroidery");
  ok("…merged into the page's own answers (Venmo turned back on by the preset, Zelle kept)", pr.answers.d.payments.payments.venmo === true && pr.answers.d.payments.payments.zelle === true);
  const fresh = G.freshAnswers({ features: { quotes: false } });
  ok("freshAnswers with no ctx: a new install's defaults over the live ones (Quotes on, pickup, Online shop asked)",
    fresh.f.quotes === true && fresh.f.shipping === "pickup" && fresh.f.storefront === true && fresh.f.onDelivery === "no");
  const started = G.startAnswers({ features: { quotes: false } });
  ok("startAnswers with no ctx: read back from the live settings (Quotes stays off)", started.f.quotes === false && started.preset === "");
  const pages = G.detailPagesFor({ types: ["embroidery"] }).map(p => p.id);
  ok("detailPagesFor with no live or ctx: Connect Cloudflare first, the defaults' pages (machines, capacity, supplies, books, extras, first shop)",
    pages[0] === "cloudflare" && ["business", "payments", "pricing:embroidery", "machines", "capacity", "supplies", "books", "extras", "team", "firstShop"].every(x => pages.includes(x)) &&
    !pages.includes("fees") && !pages.includes("timeClock"));
  const steps = G.stepList({ types: ["dtf"] });
  ok("stepList with no ctx: the computer's grouping (8 question screens), types first, done last",
    steps[0].id === "types" && steps[steps.length - 1].id === "done" && steps.filter(s => s.kind === "questions").length === 8 && steps.some(s => s.id === "d:cloudflare"));
  const sum = G.summary({ types: ["dtg"], f: { quotes: false } }, {});
  ok("summary with no ctx: Online shop and Digital products counted (not the desktop version), Quotes off",
    sum.on.includes("Online shop") && sum.on.includes("Digital products") && sum.off.includes("Quotes") && eq(sum.types, ["DTG"]));
  let p = G.buildPayload({ types: ["embroidery"], f: {} }, {});
  ok("buildPayload with no ctx: nothing answered sends no switches, and a card with no Stripe key known is warned about",
    !p.settings.features && p.warnings.some(x => x.code === "card_not_ready" && x.page === "d:payments") && p.records.length === 0);
  ok("resolveRecord with nothing gives nothing back", G.resolveRecord(undefined) === undefined && G.resolveRecord(null) === null);

  console.log("=== The model: blank and missing fields ===");
  let L = G.liveFull({ salesTax: { states: [{}, { state: "OH", rateBps: 575 }] }, pricing: { targetHourly: 45, targetIncome: 60000 } });
  ok("a live other state with no code and no rate reads as \"\" at 0%; one in basis points as a percent", eq(L.salesTax.states, [{ state: "", ratePercent: 0 }, { state: "OH", ratePercent: 5.75 }]));
  ok("live targets per hour and per year are kept", L.pricing.targetHourly === 45 && L.pricing.targetIncome === 60000);
  ok("…and missing ones are no target (null)", G.liveFull({}).pricing.targetHourly === null && G.liveFull({}).pricing.targetIncome === null);

  p = G.buildPayload({ types: ["embroidery"], f: { ownGarments: true }, d: { extras: { features: { ownGarmentsWaiver: null } } } }, {}, { ready: { stripe: true } });
  ok("own garments on with the waiver cleared (null): the waiver is sent empty", p.settings.features.ownGarments === true && p.settings.features.ownGarmentsWaiver === "");
  p = G.buildPayload({ types: ["embroidery"], f: {}, d: { shipping: { shipFrom: SHIP_FROM } } }, {}, { ready: { shippo: true, stripe: true } });
  ok("shipping not answered but on (live default), with a ship-from address: the switch goes with it, nothing else",
    eq(p.settings.features, { shipping: true }) && p.settings.shipFrom.city === "Columbus" && !p.warnings.some(x => /^shipping/.test(x.code)));
  p = G.buildPayload({ types: ["embroidery"], f: {}, d: { business: { business: { name: null, tagline: "  Example Club stitching  ", supportEmail: "pat@example.com" } } } }, {}, { ready: { stripe: true } });
  ok("a business field cleared (null) is sent as \"\", the others trimmed", p.settings.business.name === "" && p.settings.business.tagline === "Example Club stitching" && p.settings.business.supportEmail === "pat@example.com");
  p = G.buildPayload({ types: ["embroidery"], f: {}, d: { salesTax: { collect: true, salesTax: { ratePercent: 7, jurisdiction: "OH", states: "OH" } } } }, {}, { ready: { stripe: true } });
  ok("other states that aren't a list are none", eq(p.settings.salesTax.states, []) && !p.warnings.some(x => /^tax/.test(x.code)));
  p = G.buildPayload({ types: ["embroidery"], f: {}, d: { salesTax: { collect: true, salesTax: { ratePercent: 7, jurisdiction: "OH", states: [{ ratePercent: 5 }] } } } }, {}, { ready: { stripe: true } });
  ok("an other state with no code: \"Each other state needs its 2-letter code…\", blocking", eq(p.settings.salesTax.states, [{ state: "", ratePercent: 5 }]) &&
    p.warnings.some(x => x.code === "tax_states" && x.block === true && x.page === "d:salesTax"));

  console.log("=== The model: records with no name ===");
  const live = { machines: [{ id: 1 }], capacityResources: [{ kind: "person" }], supplies: [{ id: 3 }] };
  p = G.buildPayload({ types: ["embroidery"], f: {}, d: {
    machines: { machines: [{ cid: "m1", name: "" }, { cid: "m2", heads: 1 }, { cid: "m3", name: "Machine B", heads: 2 }] },
    capacity: { resources: [{ cid: "r1", name: "", kind: "person" }, { cid: "r2", kind: "machine" }, { cid: "r3", name: "Pat", kind: "person", week: { mon: 480 } }] },
    supplies: { picked: ["backing"] } } }, live, { ready: { stripe: true } });
  const kinds = p.records.map(r => r.kind + ":" + r.label);
  ok("a machine with no name isn't made; a named one is, though a live machine has no name", eq(p.records.filter(r => r.kind === "machine").map(r => r.label), ["Machine B"]) &&
    p.records.find(r => r.label === "Machine B").body.machine.heads === 2);
  ok("a person or machine on the calendar with no name isn't added; Pat is, though a live one has no name", eq(p.records.filter(r => r.kind === "resource").map(r => r.label), ["Pat"]) &&
    p.records.find(r => r.label === "Pat").body.resource.week.mon === 480);
  ok("a starter supply is added though a live supply has no name", kinds.includes("supply:Backing") && p.records.length === 3);
  ok("…and nothing about them is warned", !p.warnings.some(x => /^machine/.test(x.code)));
  p = G.buildPayload({ types: ["embroidery"], f: {}, d: {
    machines: { machines: [{ cid: "m1", name: "  " }, { cid: "m2", heads: 1 }] },
    capacity: { resources: [{ cid: "r1", name: "", kind: "person" }, { cid: "r2", kind: "machine" }] } } }, {}, { ready: { stripe: true } });
  ok("with nothing live: machines and calendar rows with no name are still not made", p.records.length === 0 && !p.warnings.some(x => /^machine/.test(x.code)));

  console.log("=== The model: the review and the round trip ===");
  let df = G.diff({}, { settings: { extraPart: { note: "Example" } } });
  const extra = df.sections.find(s => s.key === "extraPart");
  ok("a section the review has no label for is shown under its own key, every field new", !!extra && extra.label === "extraPart" && extra.rows[0].was === "(none)" &&
    extra.rows[0].willBe === "Example" && extra.changed === true && eq(df.settings.extraPart, { note: "Example" }) && df.nothing === false);
  df = G.diff({}, { settings: { pricing: { targetHourly: undefined, cardPct: 2.9 } } });
  ok("a field sent as nothing (undefined) where the live one is none (null) is no change", df.nothing === true && df.sections[0].rows.find(r => r.key === "targetHourly").changed === false &&
    df.sections[0].rows.find(r => r.key === "targetHourly").willBe === "(none)");
  df = G.diff({}, { settings: { pricing: { targetHourly: undefined, targetIncome: 50000 } } });
  ok("…while a target set where there was none is, and the field sent as nothing isn't sent", df.changed.includes("pricing") && eq(df.settings.pricing, { targetIncome: 50000 }));
  const liveRush ={ rush: { rule: { mode: "fixed", amount: 10, pct: null, estLow: "", estHigh: "", label: "Rush my order", note: "", payByDays: "" } } };
  df = G.diff(liveRush, { settings: { rush: { rule: { mode: "fixed", amount: "10", pct: "", estLow: null, estHigh: null, label: "Rush my order", note: "", payByDays: null }, taxable: false } } });
  ok("a rush rule whose blank estimate fields are \"\" on one side and null on the other is the same rule", df.nothing === true && df.sections[0].rows.find(r => r.key === "rule").changed === false);
  df = G.diff(liveRush, { settings: { rush: { rule: { mode: "fixed", amount: 10, estLow: "2", estHigh: 4, payByDays: "3", label: "Rush my order", note: "" }, taxable: false } } });
  ok("…and estimates and a pay-by filled in are a change", df.changed.includes("rush") && df.sections[0].rows.find(r => r.key === "rule").changed === true);
  df = G.diff(liveRush, { settings: { rush: { rule: { mode: "fixed", amount: 10, estLow: 2, estHigh: 4, payByDays: 3 }, taxable: false } } });
  ok("…while numbers and the same numbers as text are not", G.diff({ rush: { rule: { mode: "fixed", amount: 10, estLow: 2, estHigh: 4, payByDays: 3 } } },
    { settings: { rush: { rule: { mode: "fixed", amount: "10", estLow: "2", estHigh: "4", payByDays: "3", label: "Rush my order" }, taxable: false } } }).nothing === true);
  L = G.liveAfter({ business: { venmo: "examplestitch" }, salesTax: { jurisdiction: "OH" } }, { business: { name: "Example Club" }, salesTax: { ratePercent: 5 } });
  ok("liveAfter: a business profile with no Venmo leaves Venmo empty (the profile is replaced whole)", L.business.name === "Example Club" && L.business.venmo === "");
  ok("…sales tax with no home state leaves it empty, the rate as sent", L.salesTax.jurisdiction === "" && L.salesTax.ratePercent === 5);

  console.log("\n=== 2. The admin page in jsdom ===");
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
  const srv = async (body, role = "admin") => {
    globalThis.__srvRole = role;
    try {
      const res = await api({ env: ENV, waitUntil: (pr) => Promise.resolve(pr).catch(() => {}),
        request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
      return { status: res.status, body: JSON.parse(await res.text()) };
    } finally { globalThis.__srvRole = "admin"; }
  };
  const stub = {}, sent = [];
  const call = async (body) => { sent.push(body); if (stub[body.action]) return stub[body.action](body); return srv(body); };
  const files = { "/admin.js": read("public/admin.js"), "/admin-getstarted-model.js": read("public/admin-getstarted-model.js"), "/admin-getstarted.js": read("public/admin-getstarted.js") };
  const fetched = [];
  class Loader extends ResourceLoader {
    fetch(url) { const k = new URL(url).pathname; fetched.push(k); return Promise.resolve(Buffer.from(files[k] || "")); }
  }
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => { const m = String(e && (e.message || e)); if (!/Could not load script/.test(m)) errors.push(m); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      autoConfirm(w, () => true);
      w.open = () => null; w.scrollTo = () => {};
      w.fetch = async (url, init) => {
        if (String(url).includes("/api/orders")) { const x = await call(JSON.parse(init.body)); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
        return { ok: true, status: 200, json: async () => ({ status: "admin", site: { rootDomain: ROOT } }) };
      };
    } });
  const w = dom.window, d = w.document, q = (s) => d.querySelector(s);
  await pause(150);
  await w.loadAdminScript();
  w.showToast = () => {};
  const signIn = (role) => w.eval('adminKey = "cookie"; ' + roles.asRole(role, { name: "Pat", email: "pat@example.com" }) + " adminOrgs = [];");
  signIn("admin");
  const forget = () => w.eval("_getStartedInfo = null; _getStartedInfoAt = 0;");
  const acts = () => sent.map(b => b.action);

  console.log("=== Loading the setup questions when only the screens are there ===");
  w.eval("window.renderGetStarted = function () { window.__t461Screens = true; }; delete window.__getStarted; _getStartedPagePromise = null;");
  fetched.length = 0;
  await w.eval("ensureGetStartedPage_()");
  ok("the screens there but not the model: only the model is fetched", fetched.join() === "/admin-getstarted-model.js" && w.eval("typeof window.__getStarted.buildPayload") === "function");
  ok("…and the screens already there are kept, not loaded again", w.eval("window.renderGetStarted.toString()").includes("__t461Screens"));
  w.eval("delete window.renderGetStarted; _getStartedPagePromise = null;");

  console.log("=== Straight after signing in ===");
  const signInFlow = async (role, hash) => {
    signIn(role); forget(); sent.length = 0;
    w.history.replaceState(null, "", "#" + hash);
    w.eval("_adminJustSignedIn = true");
    await w.eval("loadAdminOrgList()");
    return w.location.hash.replace(/^#/, "").split("/")[0];
  };
  ok("an admin signing in on a new install is sent to the setup questions", await signInFlow("admin", "orders") === "getstarted" && acts().includes("getSetupWizard") &&
    w.eval("_adminJustSignedIn") === false);
  await until(() => !!q("#app") && /setup|make/i.test(q("#app").textContent));
  ok("a Manager (reads Global settings, can't change them) stays on Orders, and the setup questions aren't asked for", await signInFlow("manager", "orders") === "orders" &&
    !acts().includes("getSetupWizard") && !acts().includes("getSetupStatus"));
  ok("Back office: the same", await signInFlow("staff", "orders") === "orders" && !acts().includes("getSetupWizard"));
  signIn("admin");

  console.log("=== The Home box, taken off the page while its read was out ===");
  let release;
  stub.getSetupWizard = () => new Promise(res => { release = () => res({ status: 200, body: { status: "ok", fresh: false, inUse: {}, ready: {},
    state: { v: 1, startedAt: "2026-11-02T06:00:00.000Z", step: "d:payments", created: {} } } }); });
  forget();
  const box = d.createElement("div"); box.id = "t461Box"; box.innerHTML = "(untouched)"; d.body.appendChild(box);
  const drawing = w.eval('drawGetStartedBox_("t461Box", "home")');
  await until(() => typeof release === "function");
  box.remove();
  release();
  await drawing;
  ok("the box left the page before the answer came: nothing is drawn into it", box.innerHTML === "(untouched)");
  d.body.appendChild(box);
  await w.eval('drawGetStartedBox_("t461Box", "home")');
  ok("…while one still on the page gets the banner (step 3 of 4)", /Finish the setup questions\. You're on step 3 of 4\./.test(box.textContent));
  box.remove();
  delete stub.getSetupWizard;

  console.log("=== An order's Not needed badge with Run order and production on ===");
  const badge = w.eval('siteFeatures = { production: true }; fulfillmentBadge("", { needsDigitizing: false }, "digitizingComplete")');
  ok("digitizing not needed: \"Every product on this order already has a design…\"", /title="Every product on this order already has a design, so no digitizing is needed"/.test(badge) && /Not/.test(badge));
  w.eval("siteFeatures = {}");

  console.log("=== The shop wizard ===");
  const r = await srv({ action: "createOrg", orgId: "example-club", subdomain: "exampleclub", name: "Example Club", ready: false,
    deliveryOptions: [{ id: "pickup", type: "pickup", label: "Local pickup", fee: 0 }], enabledPayments: { card: true, venmo: true, zelle: false, check: true } });
  ok("a shop to set up (Example Club)", r.status === 200);
  w.eval("window.__t461Deco = loadDecorationTypes_; loadDecorationTypes_ = () => { throw new Error('Example failure'); };");
  let threw = false;
  try { await w.eval('renderShopWizard(document.getElementById("app"), null)'); } catch (e) { threw = true; }
  w.eval("loadDecorationTypes_ = window.__t461Deco;");
  ok("a new shop whose first reads fail still opens on its first screen (nothing narrowed)", !threw && /^#wizard\/new$/.test(w.location.hash) &&
    !!q("#wizRoot") && !/Loading/.test(q("#wizRoot").textContent) && w.eval("_wiz.state.step") === "name" && w.eval("_wiz.data.globals === undefined"));
  stub.getPricingSettings = () => { throw new Error("offline"); };
  stub.listHoops = () => ({ status: 500, body: { status: "error", message: "broken" } });
  stub.getGlobalSettings = () => ({ status: 200, body: { status: "ok" } });
  w.eval("_wiz.data = {}");
  await w.eval('wizLoad_("pricing", "hoops", "globals")');
  ok("pricing that can't be read is {} and hoops are []", w.eval("JSON.stringify(_wiz.data.pricing)") === "{}" && w.eval("JSON.stringify(_wiz.data.hoops)") === "[]");
  ok("Global settings answering with no settings at all: payments {}, every method offered", w.eval("JSON.stringify(_wiz.data.globals.payments)") === "{}" &&
    w.eval("wizPaymentsOn_().map(x => x[0]).join()") === "card,venmo,zelle,check");
  delete stub.getPricingSettings; delete stub.listHoops; delete stub.getGlobalSettings;

  await w.eval('renderShopWizard(document.getElementById("app"), "example-club")');
  w.eval("delete _wiz.org.enabledPayments; _wiz.state.step = 'payment'; wizDraw_();");
  const root = q("#wizRoot");
  ok("a shop with no payment methods of its own: all four offered and all ticked", [...root.querySelectorAll('input[name="wizPay"]')].map(i => i.value).join() === "card,venmo,zelle,check" &&
    [...root.querySelectorAll('input[name="wizPay"]:checked')].map(i => i.value).join() === "card,venmo,zelle,check" && !q("#wizPayOff"));
  w.eval("_wiz.state.live = false; _wiz.state.checkOk = true");
  const liveScreen = w.eval("wizLiveScreen_()");
  ok("…and the Go live summary's Payment line lists all four", /<li>Payment: Card, Venmo, Zelle, Check<\/li>/.test(liveScreen.html || ""));

  console.log("=== Global settings → Your domain, once the domain is connected ===");
  stub.getCloudflareSetup = () => ({ status: 200, body: { status: "ok", cloudflare: { onWorkersDev: true, hasDomain: true, adminSubdomain: "admin", rootDomain: "example.com" } } });
  const dbox = d.createElement("div"); dbox.id = "domainSetupBox"; d.body.appendChild(dbox);
  let scrolled = 0;
  w.Element.prototype.scrollIntoView = function () { if (this.id === "gs-domain") scrolled++; };
  w.eval('window._gScrollTo = "gs-domain"');
  await w.eval("loadDomainSetup_()");
  ok("the box says \"Your domain is connected\", with the admin's new address", !!dbox.querySelector("h2#gs-domain") && /Your domain is connected/.test(dbox.querySelector("h2").textContent) &&
    (dbox.querySelector('a[href="https://admin.example.com/"]') || {}).textContent === "admin.example.com");
  ok("…and #settings/domain scrolls to it once", scrolled === 1 && w.eval("window._gScrollTo") === null);
  dbox.remove();
  delete stub.getCloudflareSetup;

  ok("no page errors in jsdom" + (errors.length ? " (" + errors.slice(0, 3).join(" | ") + ")" : ""), errors.length === 0);
  finished = true;
  dom.window.close();
  process.exit();
})();
