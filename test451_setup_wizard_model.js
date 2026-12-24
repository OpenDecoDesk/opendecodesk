process.env.TZ = "UTC";
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");

// Get started (phase 11), the model: public/admin-getstarted-model.js (window.__getStarted), the pure code behind the
// setup questions. It is loaded here as the page loads it (a plain script that sets window.__getStarted) and also as a
// module. Every question's switch (the plan's §2 mapping, with phase 9 and 10's settings), "Not sure" sending nothing,
// payments and the business profile merged with the live values (fields the questions never show survive), sections
// whose feature ends up off left out, the presets, the screens changing with the answers, resume, the review's
// "Was → Will be", every warning (the blocking ones too) and the "turning this off" texts.
// The last part sends every preset's Apply through the real saveGlobalSettingsAll (real db.js and orders.js on sql.js,
// the sign-in gate stubbed as test247 does), then reads the settings back: they give the same answers again.
// Invented data only. No outside service is called. The business time zone is fixed (America/Chicago), and the
// machine's zone is UTC.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const SRC = read("public/admin-getstarted-model.js");
// As the page loads it: a script on a window.
const win = {};
new Function("window", "module", SRC)(win, undefined);
const G = win.__getStarted;
// And as Node loads it.
const M = require("./public/admin-getstarted-model.js");
const J = (v) => JSON.stringify(v);
const eq = (a, b) => J(a) === J(b);
const codes = (w) => w.map(x => x.code);
const warnOf = (w, code) => w.find(x => x.code === code);

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

// The server's own lists, to check the model's copies against (db.js, permissions-free).
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" +
  "const __as = { role: null };\n" +
  "const requireAdmin = async () => null;\n" +
  "const adminActor = () => 'pat@example.com';\n" +
  "const adminUser = () => null;\n" +
  "const adminCan = () => true;\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const sendShippingPaymentEmail = async () => true; const sendCancellationEmail = async () => true; const vendorCredentialsReady = () => false;\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/api/orders.js")) +
  "\nreturn { post: onRequestPost, DECORATION_TYPES, FEATURES, normalizeFeatures };")();

async function migratedDb() {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  return d1;
}

// A full set of answers (every question answered), the shape the page keeps.
const allYes = () => ({ types: ["embroidery", "dtf"], preset: "", f: { storefront: true, digital: true, shipping: "carriers", production: true, designVerification: true,
  quotes: true, discounts: true, giftCards: true, emailCampaigns: true, net30: true, onDelivery: "local", ownGarments: true, bookkeeping: true, scheduling: true,
  supplies: true, timeClock: true, rush: true }, d: {} });
const unsureAll = () => ({ types: ["embroidery"], preset: "", f: Object.fromEntries(G.QUESTIONS.map(q => [q.id, "unsure"])), d: {} });
const SHIP_FROM = { name: "Example Stitch", street1: "12 Elm St", city: "Columbus", state: "OH", zip: "43004", phone: "614-555-0100", email: "ship@example.com" };

(async () => {
  console.log("=== The model loads as the page loads it, and as a module ===");
  ok("the page's script sets window.__getStarted, version 1", G && G.VERSION === 1);
  ok("under Node the same functions come from module.exports", typeof M.buildPayload === "function" && M.QUESTIONS.length === G.QUESTIONS.length);
  ok("it is pure: no DOM, no network, no admin.js helpers in its code", !/document\.|fetch\(|adminApi_|localStorage|XMLHttpRequest/.test(SRC));

  console.log("=== Step 1: what you make ===");
  ok("the six decoration types are the server's (db.js DECORATION_TYPES), same keys, same order", eq(G.TYPE_KEYS, api.DECORATION_TYPES.map(t => t.key)));
  ok("each type has a label and a sentence of what it turns on", G.TYPES.every(t => t.label && t.text.length > 20));
  ok("no type ticked is refused: Tick at least one decoration type.", G.checkTypes([]) === "Tick at least one decoration type." && G.checkTypes(null) === "Tick at least one decoration type.");
  ok("a type that isn't one is named, cut to 40 characters", G.checkTypes(["embroidery", "x".repeat(50)]) === "That isn't a decoration type: " + "x".repeat(40));
  ok("known types pass", G.checkTypes(["dtg", "vinyl"]) === "");
  ok("a type's label, or the key itself when it isn't one", G.typeLabel("dtf") === "DTF transfers" && G.typeLabel("other") === "other");

  console.log("=== Money helpers ===");
  ok("dollars to cents: $12.5 is 1250, 12.05 is 1205, 7 is 700", G.dollarsToCents("$12.5") === 1250 && G.dollarsToCents("12.05") === 1205 && G.dollarsToCents(7) === 700);
  ok("dollars to cents: three decimals are rounded (3.335 is 334), blank and words are no amount", G.dollarsToCents("3.335") === 334 && G.dollarsToCents("") === null && G.dollarsToCents(null) === null && G.dollarsToCents("abc") === null);
  ok("cents to dollars: 1250 is 12.50, nothing or words are blank", G.centsToDollars(1250) === "12.50" && G.centsToDollars(null) === "" && G.centsToDollars("") === "" && G.centsToDollars("x") === "");

  console.log("=== The live settings, with the server's defaults where a part is missing ===");
  {
    const L = G.liveFull({});
    ok("every feature is on when nothing was saved, but customer-supplied garments and the time clock (as normalizeFeatures)",
      G.FEATURE_KEYS.every(k => L.features[k] === api.normalizeFeatures(null)[k]));
    ok("the model's feature list is the server's (db.js FEATURES)", eq(G.FEATURE_KEYS.slice().sort(), api.FEATURES.map(f => f.key).sort()));
    ok("the Production switch is labelled Run order and production, as on the server",
      G.FEATURE_LABELS.production === "Run order and production" && api.FEATURES.find(f => f.key === "production").label === "Run order and production");
    ok("payments default: card, Venmo, Zelle, check and gift card on; pay on delivery, local only and Net 30 off",
      eq(L.payments, { card: true, venmo: true, zelle: true, check: true, onDelivery: false, onDeliveryLocalOnly: false, giftCard: true, net30: false }));
    ok("the business profile has every field, blank", G.liveFull({}).business.footer === "" && Object.keys(L.business).length === 14);
    ok("region defaults to the US with no time zone", eq(L.locale, { timeZone: "", country: "US" }) && G.liveFull({ locale: { country: "OTHER" } }).locale.country === "OTHER");
    const st = G.liveFull({ salesTax: { rateBps: 725, jurisdiction: "OH", taxMode: "exclusive", states: [{ state: "KY", rateBps: 600 }, { state: "IN", ratePercent: 7 }] } }).salesTax;
    ok("sales tax read from basis points when there is no percent (725 is 7.25%), each other state too", st.ratePercent === 7.25 && st.states[0].ratePercent === 6 && st.states[1].ratePercent === 7 && st.taxMode === "exclusive");
    ok("sales tax prices are inclusive unless exclusive is saved", L.salesTax.taxMode === "inclusive" && L.salesTax.ratePercent === 0);
    ok("a sale counts when shipped unless placed is saved", L.accounting.saleDate === "shipped" && G.liveFull({ accounting: { saleDate: "placed" } }).accounting.saleDate === "placed");
    ok("emails: all four on unless saved off", eq(L.email, { attachPdf: true, paymentReceived: true, readyForPickup: true, shipped: true }) && G.liveFull({ email: { shipped: false } }).email.shipped === false);
    ok("digital defaults: 7 days, 5 downloads, files attached up to 10 MB", L.digital.days === 7 && L.digital.downloads === 5 && L.digital.attachMb === 10);
    ok("pricing defaults: card fee 2.9% and $0.30, no supplies, no targets", L.pricing.cardPct === 2.9 && L.pricing.cardFixed === 0.3 && L.pricing.supplies === 0 && L.pricing.targetHourly === null);
    ok("rush is off with its label", L.rush.rule.mode === "off" && L.rush.rule.label === "Rush my order" && L.rush.taxable === false);
    ok("decoration types default to embroidery and DTF; an unknown saved type is dropped", eq(L.decoration.types, ["embroidery", "dtf"]) &&
      eq(G.liveFull({ decoration: { types: ["nope"] } }).decoration.types, ["embroidery", "dtf"]) && eq(G.liveFull({ decoration: { types: ["dtg", "nope"] } }).decoration.types, ["dtg"]));
    ok("each type's prices are filled from its defaults (screen print up to 6 colours)", L.decoration.pricing.screenprint.maxColors === 6 && L.decoration.pricing.embroidery.stitchPricing === false);
    ok("gift card defaults: not sold online, $25, $50, $100, custom $5 to $500", eq(L.giftCards, { sellOnline: false, amounts: [2500, 5000, 10000], minCents: 500, maxCents: 50000 }));
    ok("Net 30 terms default to 30 days from the invoice; a start that isn't one reads as the invoice", eq(L.terms, { defaultDays: 30, startsAt: "invoice" }) && G.liveFull({ terms: { startsAt: "never", defaultDays: 15 } }).terms.startsAt === "invoice");
    ok("scheduling defaults: 15-minute chunks, ship Monday to Friday, DTF set up in 5 minutes", L.capacity.chunkMinutes === 15 && L.capacity.shipDays.length === 5 && L.capacity.typeMinutes.dtf.setup === 5);
    ok("a saved waiver line is kept with the switches", G.liveFull({ features: { ownGarmentsWaiver: "At your risk." } }).features.ownGarmentsWaiver === "At your risk.");
    ok("machines, capacity people and supplies are lists (none when missing)", eq(L.machines, []) && eq(L.capacityResources, []) && eq(L.supplies, []));
  }

  console.log("=== Step 2: every question, and the switch it sets (§2) ===");
  {
    const want = { storefront: ["F1", "storefront"], digital: ["F2", "digital"], shipping: ["F3", "shipping"], production: ["F4", "production"],
      designVerification: ["F5", "designVerification"], quotes: ["F6", "quotes"], discounts: ["F7", "discounts"], giftCards: ["F8", "giftCards"],
      emailCampaigns: ["F9", "emailCampaigns"], net30: ["F10", undefined], onDelivery: ["F11", undefined], ownGarments: ["F12", "ownGarments"],
      bookkeeping: ["F13", "bookkeeping"], scheduling: ["F14", "scheduling"], supplies: ["F15", "supplies"], timeClock: ["F16", "timeClock"], rush: ["F17", undefined] };
    ok("seventeen questions, F1 to F17 in order", G.QUESTIONS.map(q => q.code).join(",") === Array.from({ length: 17 }, (_, i) => "F" + (i + 1)).join(","));
    ok("each question sets the switch in the plan's table (Net 30, pay on delivery and rush are not switches)", G.QUESTIONS.every(q => want[q.id] && want[q.id][0] === q.code && q.feature === want[q.id][1]));
    ok("each question has plain help and says what changes", G.QUESTIONS.every(q => q.q.endsWith("?") && q.help && q.changes));
    ok("each question with a switch says that turning it off deletes nothing", G.QUESTIONS.filter(q => q.feature).every(q => q.offNote === G.OFF_NOTE) && /Nothing is deleted/.test(G.OFF_NOTE));
    ok("the desktop screens group every question exactly once", eq(G.QUESTION_GROUPS.flat().sort(), G.QUESTIONS.map(q => q.id).sort()));
    ok("how orders get there: carriers, pickup only or both", eq(G.QUESTIONS.find(q => q.id === "shipping").choices.map(c => c.value), ["carriers", "pickup", "both"]));
    ok("paying at pickup: any order, local sales only, or no", eq(G.QUESTIONS.find(q => q.id === "onDelivery").choices.map(c => c.value), ["any", "local", "no"]));

    const all = G.QUESTIONS.map(q => q.id);
    ok("every question is asked on a cloud install", eq(G.questionsFor(allYes(), {}), all));
    ok("the desktop version doesn't ask about the online shop or digital products", !G.questionsFor(allYes(), { desktop: true }).includes("storefront") && !G.questionsFor(allYes(), { desktop: true }).includes("digital"));
    const noShop = allYes(); noShop.f.storefront = false;
    ok("digital products are asked only while customers order online", !G.questionsFor(noShop, {}).includes("digital") && G.questionsFor({ f: { storefront: "unsure" } }, {}).includes("digital"));
    ok("a switch locked off (carrier shipping, design approval) isn't asked", !G.questionsFor(allYes(), { locked: ["shipping", "designVerification"] }).some(id => id === "shipping" || id === "designVerification"));
  }

  console.log("=== A switch as it will be: the answer, else the live value ===");
  {
    ok("a locked switch is off whatever the answer", G.featureOn("quotes", allYes(), {}, { locked: ["quotes"] }) === false);
    ok("on the desktop the online shop and digital products are off", G.featureOn("storefront", allYes(), {}, { desktop: true }) === false && G.featureOn("digital", allYes(), {}, { desktop: true }) === false);
    ok("shipping: pickup is off, carriers and both are on", G.featureOn("shipping", { f: { shipping: "pickup" } }, {}) === false && G.featureOn("shipping", { f: { shipping: "both" } }, {}) === true);
    ok("Not sure reads the live value", G.featureOn("quotes", { f: { quotes: "unsure" } }, { features: { quotes: false } }) === false && G.featureOn("quotes", { f: { quotes: "unsure" } }, {}) === true);
    ok("with no live settings an unanswered switch is not known", G.featureOn("quotes", { f: {} }, null) === null);
    ok("an answer to a question no longer asked doesn't count (digital with no online shop)", G.featureOn("digital", { f: { storefront: false, digital: true } }, { features: { digital: false } }) === false);
    const eff = G.effectiveFeatures({ f: { timeClock: true } }, {}, {});
    ok("all the switches at once: answers on top of the live ones", eff.timeClock === true && eff.ownGarments === false && eff.quotes === true && Object.keys(eff).length === G.FEATURE_KEYS.length);
  }

  console.log("=== Step 3: the detail pages, and when each is shown ===");
  {
    ok("D0 to D15 and D5b (spam protection and file storage)", G.DETAIL_PAGES.map(p => p.code).join(",") === "D0,D1,D2,D3,D4,D5,D5b,D6,D7,D8,D9,D10,D11,D12,D13,D14,D15");
    const ids = (a, ctx, live) => G.detailPagesFor(a, live || {}, ctx || {}).map(p => p.id);
    const yes = ids(allYes(), { costsView: true });
    ok("everything on, with costs: every page, with one pricing page for each ticked type",
      eq(yes, ["cloudflare", "business", "payments", "salesTax", "shipping", "email", "sitekeys", "pricing:embroidery", "pricing:dtf", "machines", "capacity", "supplies", "timeClock", "books", "fees", "extras", "team", "firstShop"]));
    ok("each type's pricing page names it: How do you price dtf transfers?", G.detailPagesFor(allYes(), {}, {}).find(p => p.id === "pricing:dtf").title === "How do you price dtf transfers?");
    ok("D0 Connect your Cloudflare account is left out once connected, and on the desktop", !ids(allYes(), { cloudflare: true }).includes("cloudflare") && !ids(allYes(), { desktop: true }).includes("cloudflare"));
    ok("D5b is cloud only; D5 Email shows on the desktop too", !ids(allYes(), { desktop: true }).includes("sitekeys") && ids(allYes(), { desktop: true }).includes("email"));
    const no = allYes(); Object.assign(no.f, { shipping: "pickup", production: false, scheduling: false, supplies: false, timeClock: false, bookkeeping: false,
      rush: false, discounts: false, giftCards: false, net30: false, digital: false, ownGarments: false, storefront: false });
    const off = ids(no, {}, { features: { digital: false } });
    ok("pickup only drops D4 Where do you ship from", !off.includes("shipping"));
    ok("Run order off drops D7 machines, scheduling off drops D8, supplies off drops D9, time clock off drops D10, bookkeeping off drops D11",
      ["machines", "capacity", "supplies", "timeClock", "books"].every(id => !off.includes(id)));
    ok("D12 fees only for a role that sees costs", !off.includes("fees") && !ids(allYes(), {}).includes("fees"));
    ok("D13 extras is left out when nothing it covers is on", !off.includes("extras"));
    ok("D15 your first shop: only with the online shop on and no shop yet", !off.includes("firstShop") && !ids(allYes(), { shopCount: 2 }).includes("firstShop"));
    ok("D7 machines needs embroidery ticked", !ids({ ...allYes(), types: ["dtf"] }, {}).includes("machines"));
    ok("D1, D2, D3, D5 and D14 are always shown", ["business", "payments", "salesTax", "email", "team"].every(id => off.includes(id)));
    ok("an unanswered switch follows the live one (scheduling off live, no answer: no D8)", !ids({ types: ["dtf"], f: {} }, {}, { features: { scheduling: false } }).includes("capacity"));

    const parts = (f, live) => G.extrasParts({ f }, live || {}, {});
    ok("extras: one part per thing turned on (rush, discount rules, gift cards, Net 30 terms, digital, the waiver)",
      eq(parts(allYes().f), ["rush", "discountRules", "giftCards", "terms", "digital", "waiver"]));
    ok("extras: Net 30 and rush follow the live payments and rule when not answered", eq(parts({ discounts: false, giftCards: false, digital: false, ownGarments: false },
      { payments: { net30: true }, rush: { rule: { mode: "fixed", amount: 5 } } }), ["rush", "terms"]));

    ok("the key panels: Stripe on D2, Shippo on D4, Resend and the mailbox key on D5, Turnstile and R2 on D5b, Cloudflare on D0",
      eq(G.keysFor("payments", {}), ["stripe"]) && eq(G.keysFor("shipping", {}), ["shippo"]) && eq(G.keysFor("email", {}), ["resend", "mailboxKey"]) &&
      eq(G.keysFor("sitekeys", {}), ["turnstile", "r2"]) && eq(G.keysFor("cloudflare", {}), ["cloudflare"]));
    ok("no key panels on the desktop, nor on a page with none", eq(G.keysFor("payments", { desktop: true }), []) && eq(G.keysFor("pricing:dtf", {}), []) && eq(G.keysFor("nothing", {}), []));
    const k = G.keysFor("email", {}); k.push("x");
    ok("the key list given out is a copy", eq(G.keysFor("email", {}), ["resend", "mailboxKey"]));
  }

  console.log("=== Starter supplies by type ===");
  ok("embroidery: backing, bobbins, needles, thread", eq(G.startersFor(["embroidery"]).map(s => s.id), ["backing", "bobbins", "needles", "thread"]));
  ok("DTF and screen print: film, powder, DTF ink, plastisol, emulsion", eq(G.startersFor(["screenprint", "dtf"]).map(s => s.id), ["film", "powder", "dtfInk", "plastisol", "emulsion"]));
  ok("no types: no starters", eq(G.startersFor([]), []) && eq(G.startersFor(null), []));
  ok("each starter's kind is one saveSupply takes", G.STARTER_SUPPLIES.every(s => ["backing", "bobbin", "needle", "thread", "ink", "film", "powder", "other"].includes(s.kind)));

  console.log("=== Presets: offered for the ticked types, starting points only ===");
  {
    const offered = (t) => G.presetsFor(t).map(p => p.id).join(",");
    ok("embroidery: home embroidery, school stores, contract", offered(["embroidery"]) === "home-embroidery,school-stores,contract");
    ok("DTF: DTF and screen print, school stores, contract", offered(["dtf"]) === "dtf-screenprint,school-stores,contract");
    ok("screen print: DTF and screen print, contract", offered(["screenprint"]) === "dtf-screenprint,contract");
    ok("vinyl: school stores, craft, contract; sublimation: craft, contract; DTG: contract only",
      offered(["vinyl"]) === "school-stores,craft-online,contract" && offered(["sublimation"]) === "craft-online,contract" && offered(["dtg"]) === "contract");
    const start = { types: ["dtg"], f: { quotes: false }, d: { payments: { business: { venmo: "example-club" } } } };
    const before = J(start);
    const r = G.applyPreset(start, "home-embroidery", {}, { ready: { shippo: true, stripe: true } });
    ok("a preset keeps the types as ticked", eq(r.answers.types, ["dtg"]));
    ok("a preset fills in the answers and records its id", r.answers.f.quotes === true && r.answers.f.ownGarments === true && r.answers.preset === "home-embroidery");
    ok("home embroidery with a Shippo key ships by carrier, with a Stripe key takes cards", r.answers.f.shipping === "carriers" && r.answers.d.payments.payments.card === true);
    ok("its detail answers are merged in, an answer already given on that page stays", r.answers.d.payments.business.venmo === "example-club" && r.answers.d.payments.payments.venmo === true);
    ok("the answers passed in are not changed", J(start) === before);
    const h = G.applyPreset({}, "home-embroidery", { machines: [{ name: "Machine A" }] }, {});
    ok("home embroidery without keys: pickup and no card; no types ticked takes the preset's", h.answers.f.shipping === "pickup" && h.answers.d.payments.payments.card === false && eq(h.answers.types, ["embroidery"]));
    ok("home embroidery suggests one machine, unless the shop has machines already", eq(h.answers.d.machines.machines, []) &&
      G.applyPreset({}, "home-embroidery", {}, {}).answers.d.machines.machines[0].name === "Machine A");
    ok("the contract preset with no types ticked starts from embroidery and DTF", eq(G.applyPreset({}, "contract", {}, {}).answers.types, ["embroidery", "dtf"]));
    const d = G.applyPreset({}, "dtf-screenprint", {}, { desktop: true, locked: ["shipping"] });
    ok("on the desktop a preset drops the online shop, digital products and locked switches, and says which", eq(d.dropped.sort(), ["digital", "shipping", "storefront"]) &&
      !("storefront" in d.answers.f) && !("shipping" in d.answers.f) && d.answers.f.quotes === true);
    const u = G.applyPreset({ f: { quotes: false } }, "no-such-preset", {}, {});
    ok("a preset that isn't one changes nothing", u.answers.f.quotes === false && eq(u.dropped, []) && u.answers.preset === undefined);
    ok("school stores explains that deadlines and the fundraiser are set for each shop", /each shop/.test(G.PRESETS.find(p => p.id === "school-stores").note));
  }

  console.log("=== Where a run starts ===");
  {
    const fresh = G.startAnswers({}, { fresh: true });
    ok("a new install: digital, gift cards and campaigns off (changed from today's on), pickup until a Shippo key exists",
      fresh.f.digital === false && fresh.f.giftCards === false && fresh.f.emailCampaigns === false && fresh.f.shipping === "pickup");
    ok("a new install: online shop, Run order, approval, quotes, discounts, books, scheduling and supplies on; no Net 30, no pay on delivery, no rush",
      ["storefront", "production", "designVerification", "quotes", "discounts", "bookkeeping", "scheduling", "supplies"].every(k => fresh.f[k] === true) &&
      fresh.f.net30 === false && fresh.f.onDelivery === "no" && fresh.f.rush === false && fresh.f.timeClock === false && fresh.f.ownGarments === false);
    ok("a new install with a Shippo key ships by carrier", G.freshAnswers({}, { ready: { shippo: true } }).f.shipping === "carriers");
    const fd = G.freshAnswers({}, { desktop: true, locked: ["designVerification"] });
    ok("a new desktop install has no answer for the online shop, digital or a locked switch", !("storefront" in fd.f) && !("digital" in fd.f) && !("designVerification" in fd.f));
    const live = { features: { shipping: true, quotes: false, timeClock: true }, payments: { net30: true, onDelivery: true, onDeliveryLocalOnly: true },
      rush: { rule: { mode: "percent", pct: 10 } } };
    const again = G.startAnswers(live, {}, { preset: "contract", f: { shipping: "both" } });
    ok("a re-run reads every answer from the live settings", again.f.quotes === false && again.f.timeClock === true && again.f.net30 === true && again.f.rush === true && again.f.onDelivery === "local");
    ok("a re-run keeps the preset and carriers vs both from the last answers", again.preset === "contract" && again.f.shipping === "both");
    ok("pay on delivery on any order reads as any", G.answersFromSettings({ payments: { onDelivery: true } }).f.onDelivery === "any");
    ok("shipping off reads as pickup whatever was stored", G.answersFromSettings({ features: { shipping: false } }, { f: { shipping: "both" } }).f.shipping === "pickup");
    ok("on and no stored answer reads as carriers; a stored preset that isn't text is none", G.answersFromSettings({}, { preset: 5 }).f.shipping === "carriers" && G.answersFromSettings({}, { preset: 5 }).preset === "");
    const back = G.answersFromSettings({ business: { name: "Example Club", tagline: "Kept" }, features: { ownGarmentsWaiver: "Your risk." }, decoration: { types: ["dtg"], pricing: { dtg: { priceCents: 900 } } } }, null, { costsView: true });
    ok("a re-run fills the detail pages: D1's fields, a pricing page per type, the waiver, and D12's fees with costs",
      back.d.business.business.name === "Example Club" && back.d["pricing:dtg"].pricing.priceCents === 900 && back.d.extras.features.ownGarmentsWaiver === "Your risk." && back.d.fees.pricing.cardPct === 2.9);
    ok("without costs there is no fees page in the answers", !("fees" in G.answersFromSettings({}, null, {}).d));
    ok("on the desktop a re-run leaves out the online shop and digital answers", !("storefront" in G.answersFromSettings({}, null, { desktop: true }).f));
    ok("sales tax is collected when there is a rate or another state", G.answersFromSettings({ salesTax: { states: [{ state: "KY", ratePercent: 6 }] } }).d.salesTax.collect === true &&
      G.answersFromSettings({}).d.salesTax.collect === false);
  }

  console.log("=== The screens, rebuilt from the answers ===");
  {
    const desk = G.stepList(allYes(), {});
    ok("the screens: What do you make, the questions, the summary, the details, Review and apply, Done",
      desk[0].id === "types" && desk[1].id === "f:storefront,digital" && desk.some(s => s.id === "summary") && desk[desk.length - 2].id === "review" && desk[desk.length - 1].id === "done");
    ok("the desktop groups two or three questions a screen", desk.filter(s => s.kind === "questions").map(s => s.questions.length).join(",") === "2,2,2,3,2,2,1,3");
    const phone = G.stepList(allYes(), { phone: true });
    ok("a phone gets one question a screen", phone.filter(s => s.kind === "questions").length === 17 && phone[1].id === "f:storefront");
    ok("a questions screen's title is its first question", desk[1].title === G.QUESTIONS[0].q);
    const noShop = allYes(); noShop.f.storefront = false; noShop.f.shipping = "pickup";
    const fewer = G.stepList(noShop, {});
    ok("answering No to the online shop drops the digital question and the first shop page", fewer[1].id === "f:storefront" && !fewer.some(s => s.id === "d:firstShop"));
    ok("pickup only drops Where do you ship from; carriers brings it back", !fewer.some(s => s.id === "d:shipping") && desk.some(s => s.id === "d:shipping"));
    ok("the detail screens carry their page and type", desk.find(s => s.id === "d:pricing:dtf").page === "pricing" && desk.find(s => s.id === "d:pricing:dtf").type === "dtf");
    const live = { features: { scheduling: false } };
    ok("the live settings (third argument or ctx.live) decide the pages a Not sure leaves open",
      !G.stepList({ types: ["dtf"], f: {} }, {}, live).some(s => s.id === "d:capacity") && !G.stepList({ types: ["dtf"], f: {} }, { live }).some(s => s.id === "d:capacity") &&
      G.stepList({ types: ["dtf"], f: {} }, {}).some(s => s.id === "d:capacity"));

    console.log("=== Resume: the same screen, or the nearest one ===");
    ok("the same id", G.findStep(desk, "review") === desk.findIndex(s => s.id === "review"));
    ok("a desktop question screen on a phone opens its first question", G.findStep(phone, "f:storefront,digital") === phone.findIndex(s => s.id === "f:storefront"));
    ok("a phone question on the desktop opens the screen holding it", G.findStep(desk, "f:giftCards") === desk.findIndex(s => s.id === "f:quotes,discounts,giftCards"));
    ok("a question no longer asked opens the summary", G.findStep(fewer, "f:digital") === fewer.findIndex(s => s.id === "summary"));
    ok("a detail page no longer shown opens the first detail page", G.findStep(fewer, "d:shipping") === fewer.findIndex(s => s.kind === "detail"));
    ok("a detail page with no detail pages left opens the review", G.findStep([{ id: "types", kind: "types" }, { id: "review", kind: "review" }], "d:x") === 1);
    ok("anything else, or nothing, opens the first screen", G.findStep(desk, "nowhere") === 0 && G.findStep(desk, null) === 0);

    console.log("=== Progress ===");
    const p = G.progress(desk, "f:quotes,discounts,giftCards");
    ok("Step 2 of 4 · Question 7 of 17", p.text === "Step 2 of 4 · Question 7 of 17" && p.questionNo === 7 && p.questionTotal === 17 && p.group === 2);
    ok("the first screen is Step 1 of 4, at 0%", G.progress(desk, "types").text === "Step 1 of 4" && G.progress(desk, "types").percent === 0);
    ok("Done is just Done, at 100%", G.progress(desk, "done").text === "Done" && G.progress(desk, "done").percent === 100);
    ok("a detail page is Step 3 of 4, the review Step 4 of 4", G.progress(desk, "d:business").text === "Step 3 of 4" && G.progress(desk, "review").text === "Step 4 of 4");
    ok("an unknown screen counts as the first", G.progress(desk, "nowhere").index === 0);

    const sum = G.summary(noShop, {}, {});
    ok("the summary says what you'll use and what you won't, with Net 30 and the rush fee", sum.off.includes("Online shop") && sum.on.includes("Net 30 terms") && sum.on.includes("Rush fee") && eq(sum.types, ["Embroidery", "DTF transfers"]));
    ok("the desktop summary doesn't mention the online shop or digital products", !G.summary(allYes(), {}, { desktop: true }).on.concat(G.summary(allYes(), {}, { desktop: true }).off).some(x => x === "Online shop" || x === "Digital products"));
    ok("no Net 30 and no rush are listed as not used", G.summary({ f: { net30: false, rush: false } }, {}, {}).off.includes("Net 30 terms") && G.summary({ f: { rush: false } }, {}, {}).off.includes("Rush fee"));
  }

  console.log("=== Apply: features ===");
  {
    const p = G.buildPayload(allYes(), {}, { ready: { shippo: true, stripe: true } });
    ok("every answered switch is sent as the plan maps it", G.FEATURE_KEYS.every(k => p.settings.features[k] === true));
    const u = G.buildPayload(unsureAll(), {}, {});
    ok("Not sure everywhere sends no switch at all", !u.settings.features);
    ok("Not sure on Net 30 and pay on delivery leaves the payment boxes as they are", eq(u.settings.payments, G.liveFull({}).payments));
    ok("Not sure on rush sends no rush rule", !u.settings.rush);
    const pick = unsureAll(); pick.f.quotes = false; pick.f.shipping = "pickup";
    ok("only the answered switches are sent (quotes off, shipping off at pickup)", eq(G.buildPayload(pick, {}, {}).settings.features, { shipping: false, quotes: false }));
    ok("a locked switch isn't sent even when answered", !("quotes" in (G.buildPayload({ types: ["dtf"], f: { quotes: true, discounts: true } }, {}, { locked: ["quotes"] }).settings.features || {})));
    ok("the desktop sends no online shop or digital switch", !("storefront" in G.buildPayload(allYes(), {}, { desktop: true }).settings.features));
    const w = allYes(); w.d.extras = { features: { ownGarmentsWaiver: "  Garments at your risk.  " } };
    ok("the waiver line goes with the switches, trimmed", G.buildPayload(w, {}, {}).settings.features.ownGarmentsWaiver === "Garments at your risk.");
    w.d.extras.features.ownGarmentsWaiver = "x".repeat(1200);
    ok("the waiver line is cut to 1,000 characters", G.buildPayload(w, {}, {}).settings.features.ownGarmentsWaiver.length === 1000);
    w.f.ownGarments = false;
    ok("no waiver line while customer-supplied garments end up off", !("ownGarmentsWaiver" in G.buildPayload(w, {}, {}).settings.features));
    // A question not asked because of another answer (digital, with no online shop) still sends the preset's value:
    // the contract preset turns Digital products off (§3), though digital isn't asked once the online shop is off.
    const liveOn = { features: { storefront: true, digital: true } };
    const ct = G.applyPreset({ types: ["embroidery"] }, "contract", liveOn, {}).answers;
    ok("the contract preset: digital isn't asked (no online shop) …", !G.questionsFor(ct, {}).includes("digital"));
    ok("…but its Digital products off is sent with the online shop off", G.buildPayload(ct, liveOn, {}).settings.features.digital === false &&
      G.buildPayload(ct, liveOn, {}).settings.features.storefront === false && G.featureOn("digital", ct, liveOn, {}) === false);
    const ctDesk = G.applyPreset({ types: ["embroidery"] }, "contract", liveOn, { desktop: true }).answers;
    ok("…not on the desktop, which has no digital switch to send", !("digital" in (G.buildPayload(ctDesk, liveOn, { desktop: true }).settings.features || {})));
    const changed = JSON.parse(JSON.stringify(ct)); changed.f.digital = true;
    ok("a hidden answer that is no longer the preset's (the person changed it) sends nothing", !("digital" in G.buildPayload(changed, liveOn, {}).settings.features));
    const noPreset = JSON.parse(JSON.stringify(ct)); noPreset.preset = "";
    ok("…and without a preset a question not asked sends nothing, as before", !("digital" in G.buildPayload(noPreset, liveOn, {}).settings.features));
    const skippedQ = JSON.parse(JSON.stringify(ct)); skippedQ.f.storefront = true; skippedQ.f.digital = "unsure";
    ok("a question the person was asked and answered Not sure still sends nothing, preset or not", G.questionsFor(skippedQ, {}).includes("digital") &&
      !("digital" in G.buildPayload(skippedQ, liveOn, {}).settings.features));
  }

  console.log("=== Apply: carrier shipping and the ship-from address ===");
  {
    const a = allYes(); a.d.shipping = { shipFrom: { ...SHIP_FROM } };
    const live = { features: { shipping: false } };
    const p = G.buildPayload(a, live, { ready: { shippo: true } });
    ok("turning carriers on with a Shippo key and the whole address: the switch and the address go together, no warning",
      p.settings.features.shipping === true && eq(p.settings.shipFrom, SHIP_FROM) && !codes(p.warnings).some(c => /^shipping/.test(c)));
    const n = G.buildPayload(a, live, {});
    const w = warnOf(n.warnings, "shipping_setup");
    ok("without a Shippo key turning it on is stopped: Carrier shipping needs a Shippo key.", w && w.block && w.page === "d:shipping" && w.section === "features" &&
      w.message === "Carrier shipping needs a Shippo key. Fill it in, or choose pickup for now.");
    const b = allYes(); b.d.shipping = { shipFrom: { name: "Example Stitch" } };
    ok("without the whole address it is stopped: needs the whole ship-from address", warnOf(G.buildPayload(b, live, { ready: { shippo: true } }).warnings, "shipping_setup").message ===
      "Carrier shipping needs the whole ship-from address. Fill it in, or choose pickup for now.");
    ok("with neither: needs a Shippo key and the whole ship-from address", warnOf(G.buildPayload(b, live, {}).warnings, "shipping_setup").message ===
      "Carrier shipping needs a Shippo key and the whole ship-from address. Fill it in, or choose pickup for now.");
    const merged = G.buildPayload(b, { features: { shipping: true }, shipFrom: { ...SHIP_FROM, name: "Old name" } }, { ready: { shippo: true } });
    ok("the address answered is merged over the live one", eq(merged.settings.shipFrom, { ...SHIP_FROM, name: "Example Stitch" }));
    const on = G.buildPayload(allYes(), {}, {});
    const nk = warnOf(on.warnings, "shipping_no_key");
    ok("already on with no Shippo key: a reminder that doesn't stop Apply", nk && !nk.block && nk.message === "Labels need a Shippo key. Until then, offer pickup." && !warnOf(on.warnings, "shipping_setup"));
    const sk = allYes(); sk.d.shipping = { shipFrom: { ...SHIP_FROM } };
    ok("a skipped ship-from page sends no address", !G.buildPayload(sk, {}, { ready: { shippo: true }, skipped: ["d:shipping"] }).settings.shipFrom);
    ok("pickup sends no address and no shipping warnings", (() => { const x = G.buildPayload({ ...sk, f: { ...sk.f, shipping: "pickup" } }, {}, {}); return !x.settings.shipFrom && !codes(x.warnings).some(c => /^shipping/.test(c)); })());
  }

  console.log("=== Apply: payments, merged with the live boxes ===");
  {
    const live = { payments: { card: false, venmo: true, zelle: false, check: true, onDelivery: false, onDeliveryLocalOnly: false, giftCard: true, net30: false, legacy: true } };
    const a = unsureAll(); a.f.net30 = true; a.f.onDelivery = "local"; a.f.giftCards = false;
    a.d.payments = { payments: { zelle: true, extra: true } };
    const p = G.buildPayload(a, live, {}).settings.payments;
    ok("all eight boxes are sent, the live ones with the answers on top, nothing else", eq(Object.keys(p).sort(), G.PAY_KEYS.slice().sort()) && p.check === true && p.zelle === true && p.card === false);
    ok("Net 30 yes ticks Net 30; pay on delivery at local sales ticks both boxes; gift cards no unticks the gift card box", p.net30 === true && p.onDelivery === true && p.onDeliveryLocalOnly === true && p.giftCard === false);
    a.f.onDelivery = "any";
    ok("pay on delivery on any order: on, not local only", (() => { const x = G.buildPayload(a, live, {}).settings.payments; return x.onDelivery && !x.onDeliveryLocalOnly; })());
    a.f.onDelivery = "no";
    ok("pay on delivery no: both off", (() => { const x = G.buildPayload(a, live, {}).settings.payments; return !x.onDelivery && !x.onDeliveryLocalOnly; })());
    ok("with D2 skipped and nothing changed, no payments are sent", !G.buildPayload(unsureAll(), {}, { skipped: ["d:payments"] }).settings.payments);
    const s = unsureAll(); s.f.net30 = true;
    ok("with D2 skipped a Net 30 answer still sends the boxes", G.buildPayload(s, {}, { skipped: ["d:payments"] }).settings.payments.net30 === true);
  }

  console.log("=== Apply: the business profile, merged with the live one ===");
  {
    const live = { business: { name: "Old", tagline: "Stitched with care", footer: "Thanks!", website: "example.com", poPrefix: "PO-", receiptsEmail: "books@example.com", venmo: "example-club" } };
    const a = unsureAll(); a.d.business = { business: { name: "  Example Club  ", supportEmail: "pat@example.com", bogus: "x" }, locale: { timeZone: "America/Chicago" } };
    a.d.payments = { business: { zelle: "pat@example.com", mailingAddress: "12 Elm St" } };
    const b = G.buildPayload(a, live, { ready: { stripe: true } }).settings.business;
    ok("fields the questions never show (tagline, footer, website, PO prefix, receipts inbox) survive", b.tagline === "Stitched with care" && b.footer === "Thanks!" && b.website === "example.com" && b.poPrefix === "PO-" && b.receiptsEmail === "books@example.com");
    ok("D1's and D2's fields go on top, trimmed; a field that isn't one is dropped", b.name === "Example Club" && b.zelle === "pat@example.com" && b.mailingAddress === "12 Elm St" && !("bogus" in b));
    ok("every one of the fourteen fields is sent", Object.keys(b).length === 14);
    ok("with D1 and D2 both skipped no profile is sent", !G.buildPayload(a, live, { skipped: ["d:business", "d:payments"] }).settings.business);
    a.d.business.business.supportEmail = "not-an-email";
    const w = warnOf(G.buildPayload(a, live, {}).warnings, "business_email");
    ok("an email that isn't one stops Apply, on D1", w && w.block && w.page === "d:business" && w.message === "That doesn't look like an email: not-an-email" && w.section === "business");
    ok("with D1 skipped the same check points at D2", warnOf(G.buildPayload(unsureAll(), { business: { ownerEmail: "bad@" } }, { skipped: ["d:business"] }).warnings, "business_email").page === "d:payments");
    const v = unsureAll(); v.d.payments = { business: { venmo: "pat smith!" } };
    const vw = warnOf(G.buildPayload(v, {}, {}).warnings, "venmo_name");
    ok("a Venmo username with spaces stops Apply", vw && vw.block && vw.message === "A Venmo username has only letters, numbers, - and _.");
    ok("an @ in front of a Venmo username is fine", !warnOf(G.buildPayload({ ...v, d: { payments: { business: { venmo: "@example-club" } } } }, {}, {}).warnings, "venmo_name"));
    const none = G.buildPayload(unsureAll(), {}, {}).warnings;
    ok("Venmo, Zelle and Check ticked with nothing filled in: three reminders that don't stop Apply", ["venmo_missing", "zelle_missing", "check_missing"].every(c => warnOf(none, c) && !warnOf(none, c).block));
    ok("the reminders say what's missing", warnOf(none, "venmo_missing").message === "Venmo is ticked, but there's no Venmo username. Customers won't know where to pay." &&
      warnOf(none, "zelle_missing").message === "Zelle is ticked, but there's no Zelle email or phone." && warnOf(none, "check_missing").message === "Check is ticked, but there's no address to mail checks to.");
    ok("Card ticked without a Stripe key: Card payments need a Stripe key.", warnOf(none, "card_not_ready").message === "Card payments need a Stripe key. Until it's set, customers can't pay by card." && !warnOf(none, "card_not_ready").block);
    ok("with a Stripe key there's no card reminder", !warnOf(G.buildPayload(unsureAll(), {}, { ready: { stripe: true } }).warnings, "card_not_ready"));
    const nop = unsureAll(); nop.d.payments = { payments: { card: false, venmo: false, zelle: false, check: false } };
    ok("no way to pay ticked: Tick at least one.", warnOf(G.buildPayload(nop, {}, {}).warnings, "no_payments").message === "No way to pay is ticked. Tick at least one.");
    nop.f.net30 = true;
    ok("Net 30 alone counts as a way to pay", !warnOf(G.buildPayload(nop, {}, {}).warnings, "no_payments"));
    nop.f.net30 = false; nop.f.onDelivery = "any";
    ok("pay on delivery alone counts as a way to pay", !warnOf(G.buildPayload(nop, {}, {}).warnings, "no_payments"));
  }

  console.log("=== Apply: region and sales tax ===");
  {
    const a = unsureAll(); a.d.business = { locale: { timeZone: " America/Chicago " } };
    ok("the time zone is sent trimmed, with the country", eq(G.buildPayload(a, {}, {}).settings.locale, { timeZone: "America/Chicago", country: "US" }));
    a.d.business.locale = { timeZone: "Mars/Olympus" };
    const tz = warnOf(G.buildPayload(a, {}, {}).warnings, "time_zone");
    ok("a time zone that isn't one stops Apply", tz && tz.block && tz.section === "locale" && tz.message === "That isn't a time zone this site knows. Use a name like America/Chicago.");
    ok("no region answer sends no region", !G.buildPayload(unsureAll(), {}, {}).settings.locale);
    a.d.business.locale = { timeZone: "", country: "OTHER" };
    ok("a blank time zone is allowed, and outside the US is OTHER", eq(G.buildPayload(a, {}, {}).settings.locale, { timeZone: "", country: "OTHER" }) && !warnOf(G.buildPayload(a, {}, {}).warnings, "time_zone"));

    const t = unsureAll(); t.d.salesTax = { collect: true, salesTax: { ratePercent: 7.25, jurisdiction: " oh ", taxMode: "exclusive", states: [{ state: " ky ", ratePercent: "6" }] } };
    ok("sales tax: the rate, the state trimmed, other states in capitals", eq(G.buildPayload(t, {}, {}).settings.salesTax, { ratePercent: 7.25, jurisdiction: "oh", taxMode: "exclusive", states: [{ state: "KY", ratePercent: 6 }] }));
    const off = unsureAll(); off.d.salesTax = { collect: false };
    ok("I don't collect sales tax: 0% and no other states", (() => { const x = G.buildPayload(off, { salesTax: { ratePercent: 8, states: [{ state: "KY", ratePercent: 6 }] } }, {}).settings.salesTax; return x.ratePercent === 0 && eq(x.states, []); })());
    const hi = unsureAll(); hi.d.salesTax = { salesTax: { ratePercent: 16 } };
    ok("a rate over 15% stops Apply", warnOf(G.buildPayload(hi, {}, {}).warnings, "tax_rate").message === "The tax rate must be between 0% and 15%." && warnOf(G.buildPayload(hi, {}, {}).warnings, "tax_rate").block);
    hi.d.salesTax.salesTax.ratePercent = "lots";
    ok("a rate that isn't a number stops Apply and sends 0", warnOf(G.buildPayload(hi, {}, {}).warnings, "tax_rate") && G.buildPayload(hi, {}, {}).settings.salesTax.ratePercent === 0);
    const st = unsureAll(); st.d.salesTax = { salesTax: { jurisdiction: "Ohio" } };
    ok("in the US the home state is two letters", warnOf(G.buildPayload(st, {}, {}).warnings, "tax_state").message === "The home state is its 2-letter code, like OH.");
    st.d.business = { locale: { country: "OTHER" } };
    ok("outside the US the home state can be any name", !warnOf(G.buildPayload(st, {}, {}).warnings, "tax_state"));
    st.d.salesTax.salesTax.states = [{ state: "KY", ratePercent: 6 }];
    ok("outside the US other states' rates stop Apply", warnOf(G.buildPayload(st, {}, {}).warnings, "tax_states_us").message === "Other states' rates are for US addresses only.");
    const bad = unsureAll(); bad.d.salesTax = { salesTax: { states: [{ state: "Kentucky", ratePercent: 6 }, { state: "IN", ratePercent: 20 }] } };
    const bw = G.buildPayload(bad, {}, {}).warnings.filter(w => w.code === "tax_states");
    ok("another state with a long name or a rate over 15% stops Apply, said once", bw.length === 1 && bw[0].block && bw[0].message === "Each other state needs its 2-letter code and a rate from 0% to 15%.");
    ok("sales tax prices default to inclusive", G.buildPayload(unsureAll(), {}, {}).settings.salesTax.taxMode === "inclusive");
  }

  console.log("=== Apply: sections whose feature ends up off are left out ===");
  {
    const a = allYes();
    a.d.books = { accounting: { saleDate: "placed" } };
    a.d.capacity = { capacity: { chunkMinutes: 20 } };
    a.d.extras = { discountRules: { multiple: true }, giftCards: { amounts: [2000] }, terms: { defaultDays: 15 }, digital: { days: 3 }, rush: { rule: { mode: "fixed", amount: 10 } } };
    const on = G.buildPayload(a, {}, { ready: { stripe: true, shippo: true } }).settings;
    ok("with everything on, each section is sent", on.accounting.saleDate === "placed" && on.capacity.chunkMinutes === 20 && on.discountRules.multiple === true &&
      eq(on.giftCards.amounts, [2000]) && on.terms.defaultDays === 15 && on.digital.days === 3 && on.rush.rule.amount === 10);
    Object.assign(a.f, { bookkeeping: false, scheduling: false, discounts: false, giftCards: false, net30: false, digital: false });
    const off = G.buildPayload(a, {}, {}).settings;
    ok("bookkeeping off: no Bookkeeping section; scheduling off: no Scheduling", !off.accounting && !off.capacity);
    ok("discounts off: no discount rules; gift cards off: no gift card settings; Net 30 off: no terms; digital off: no digital settings",
      !off.discountRules && !off.giftCards && !off.terms && !off.digital);
    ok("a sale date that isn't placed is sent as shipped", G.buildPayload({ ...allYes(), d: { books: { accounting: { saleDate: "later" } } } }, {}, {}).settings.accounting.saleDate === "shipped");
    ok("a skipped page sends nothing (Bookkeeping skipped)", !G.buildPayload({ ...allYes(), d: { books: { accounting: { saleDate: "placed" } } } }, {}, { skipped: ["d:books"] }).settings.accounting);
    const e = unsureAll(); e.d.email = { email: { shipped: false } };
    ok("email switches are merged with the live ones", eq(G.buildPayload(e, { email: { attachPdf: false } }, {}).settings.email, { attachPdf: false, paymentReceived: true, readyForPickup: true, shipped: false }));
    ok("no email answer sends no email section", !G.buildPayload(unsureAll(), {}, {}).settings.email);
    const f = unsureAll(); f.d.fees = { pricing: { cardPct: 3.1 } };
    ok("fees and targets go only for a role that sees costs", G.buildPayload(f, {}, { costsView: true }).settings.pricing.cardPct === 3.1 && G.buildPayload(f, {}, { costsView: true }).settings.pricing.cardFixed === 0.3 &&
      !G.buildPayload(f, {}, {}).settings.pricing);
  }

  console.log("=== Apply: decoration types and prices ===");
  {
    const a = unsureAll(); a.types = ["dtf", "embroidery"];
    a.d["pricing:dtf"] = { pricing: { priceCents: 800, costCents: 300, bogus: 1 } };
    a.d["pricing:embroidery"] = { pricing: { stitchPricing: true, centsPer1000: 75 } };
    const live = { decoration: { types: ["embroidery"], pricing: { dtf: { costCents: 250 }, screenprint: { costCents: 40 } } } };
    const c = G.buildPayload(a, live, { costsView: true }).settings.decoration;
    ok("the types are sent in the server's order", eq(c.types, ["embroidery", "dtf"]));
    ok("with costs: every type's prices, the answers on top, a field that isn't one dropped", c.pricing.dtf.priceCents === 800 && c.pricing.dtf.costCents === 300 && !("bogus" in c.pricing.dtf) &&
      c.pricing.embroidery.centsPer1000 === 75 && c.pricing.screenprint.costCents === 40);
    const n = G.buildPayload(a, live, {}).settings.decoration;
    ok("without costs no cost is sent for any type (the server keeps them)", Object.values(n.pricing).every(v => !("costCents" in v)) && n.pricing.dtf.priceCents === 800);
    ok("no pricing page answered: only the types", eq(Object.keys(G.buildPayload(unsureAll(), {}, {}).settings.decoration), ["types"]));
    ok("a skipped pricing page sends no prices", !G.buildPayload(a, live, { skipped: ["d:pricing:dtf", "d:pricing:embroidery"] }).settings.decoration.pricing);
    const none = unsureAll(); none.types = [];
    const p = G.buildPayload(none, {}, {});
    const w = warnOf(p.warnings, "types");
    ok("no type ticked stops Apply on the first screen, and no decoration section is sent", w && w.block && w.page === "types" && w.section === "decoration" && !p.settings.decoration);
  }

  console.log("=== Apply: the rush fee ===");
  {
    const a = unsureAll(); a.f.rush = false;
    const live = { rush: { rule: { mode: "fixed", amount: 12, label: "Hurry" }, taxable: true } };
    const off = G.buildPayload(a, live, {}).settings.rush;
    ok("No turns the rule off and keeps the rest of it", off.rule.mode === "off" && off.rule.amount === 12 && off.rule.label === "Hurry" && off.taxable === true);
    a.f.rush = true;
    const on = G.buildPayload(a, {}, {});
    ok("Yes with no rule chosen starts a fixed fee, and stops Apply until it has an amount", on.settings.rush.rule.mode === "fixed" && warnOf(on.warnings, "rush_rule").message === "The rush fee needs an amount." && warnOf(on.warnings, "rush_rule").block);
    a.d.extras = { rush: { rule: { mode: "percent", pct: 0 } } };
    ok("a percentage fee needs a percentage", warnOf(G.buildPayload(a, {}, {}).warnings, "rush_rule").message === "The rush fee needs a percentage.");
    a.d.extras = { rush: { rule: { mode: "greater" } } };
    ok("the greater of the two needs both", warnOf(G.buildPayload(a, {}, {}).warnings, "rush_rule").message === "The rush fee needs an amount and a percentage.");
    a.d.extras = { rush: { rule: { mode: "greater", amount: 15, pct: 10 }, taxable: true } };
    const g = G.buildPayload(a, {}, {});
    ok("a complete rule is sent with its taxed choice, no warning", g.settings.rush.rule.amount === 15 && g.settings.rush.taxable === true && !warnOf(g.warnings, "rush_rule"));
    const u = unsureAll(); u.d.extras = { rush: { rule: { mode: "fixed", amount: 20 } } };
    ok("Not sure, with rush on live: the extras page's rule is still sent", G.buildPayload(u, live, {}).settings.rush.rule.amount === 20 && G.buildPayload(u, live, {}).settings.rush.taxable === true);
    ok("Not sure, with rush off live: the extras page's rule is not sent", !G.buildPayload(u, {}, {}).settings.rush);
  }

  console.log("=== Apply: discount rules, gift cards, terms, digital ===");
  {
    const a = allYes(); a.d.extras = { giftCards: { sellOnline: true, amounts: [1000, 2000] } };
    a.d.payments = { payments: { card: true } };
    const ok1 = G.buildPayload(a, {}, { ready: { stripe: true } });
    ok("gift cards sold online with card payments and a Stripe key: sent, no warning", ok1.settings.giftCards.sellOnline === true && eq(ok1.settings.giftCards.amounts, [1000, 2000]) &&
      ok1.settings.giftCards.minCents === 500 && !warnOf(ok1.warnings, "gift_card_card"));
    const no = G.buildPayload(a, {}, {});
    ok("without a Stripe key selling gift cards online stops Apply", warnOf(no.warnings, "gift_card_card").block &&
      warnOf(no.warnings, "gift_card_card").message === "Selling gift cards online needs card payments, with a Stripe key. Tick Card, or untick selling online.");
    a.d.payments.payments.card = false;
    ok("with Card unticked it stops Apply too", !!warnOf(G.buildPayload(a, {}, { ready: { stripe: true } }).warnings, "gift_card_card"));
    a.d.extras = { discountRules: { multiple: "yes" }, terms: { startsAt: "completed" }, digital: { downloads: 9 } };
    const s = G.buildPayload(a, { terms: { defaultDays: 45 }, digital: { days: 30 } }, {}).settings;
    ok("more than one code is true only when ticked", s.discountRules.multiple === false);
    ok("terms and digital settings are merged with the live ones", eq(s.terms, { defaultDays: 45, startsAt: "completed" }) && s.digital.days === 30 && s.digital.downloads === 9);
  }

  console.log("=== Apply: scheduling ===");
  {
    const a = allYes(); a.d.capacity = { capacity: { chunkMinutes: 10, typeMinutes: { dtf: { perPiece: 1 }, nope: { setup: 3 } } } };
    const c = G.buildPayload(a, {}, {}).settings.capacity;
    ok("the chunk and each type's minutes are merged with the live ones; a type that isn't one is dropped", c.chunkMinutes === 10 && c.typeMinutes.dtf.perPiece === 1 && c.typeMinutes.dtf.setup === 5 && !("nope" in c.typeMinutes) && c.planWeeks === 6);
    a.d.capacity.capacity.chunkMinutes = 25;
    ok("a chunk that isn't 10, 15 or 20 minutes stops Apply", warnOf(G.buildPayload(a, {}, {}).warnings, "capacity_chunk").message === "A chunk is 10, 15 or 20 minutes." && warnOf(G.buildPayload(a, {}, {}).warnings, "capacity_chunk").block);
    a.d.capacity.capacity = { shipDays: [] };
    ok("no ship day ticked stops Apply", warnOf(G.buildPayload(a, {}, {}).warnings, "capacity_ship_days").message === "Tick at least one day you ship.");
  }

  console.log("=== Phase B records: machines, capacity hours, starter supplies, never twice ===");
  {
    const a = allYes();
    a.d.machines = { machines: [
      { cid: "m1", name: " Machine A ", heads: 2, stitchesPerMinute: 800, needleCount: 12 },
      { cid: "m2", name: "Machine B", heads: "", stitchesPerMinute: "" },
      { cid: "m3", name: "Already made" }, { cid: "m4", name: "machine c" }, { name: "No cid" }, { cid: "m5", name: "  " },
      { cid: "m6", name: "Too big", heads: 60 }, { cid: "m7", name: "Too slow", stitchesPerMinute: 20 }, { cid: "m8", name: "Half", heads: 1.5 } ] };
    a.d.capacity = { resources: [
      { cid: "r1", name: "Pat", week: { mon: 480, tue: 2000, wed: -5, thu: "abc" } },
      { cid: "r2", name: "Machine A", kind: "machine", decorationTypes: ["embroidery", "screenprint", "nope"], machineCid: "m1" },
      { cid: "r3", name: "Old press", kind: "machine", machineId: "4" }, { cid: "r4", name: "sam" } ] };
    a.d.supplies = { picked: ["backing", "thread", "film", "needles", "plastisol"] };
    const live = { machines: [{ name: "Machine C" }], capacityResources: [{ kind: "person", name: "Sam" }], supplies: [{ name: "thread" }] };
    const p = G.buildPayload(a, live, { created: { m3: 11, "s:needles": 5 } });
    const rec = (cid) => p.records.find(r => r.cid === cid);
    ok("a machine: saveMachine with its name trimmed, heads, speed and needles", eq(rec("m1"), { kind: "machine", cid: "m1", label: "Machine A", action: "saveMachine",
      body: { machine: { name: "Machine A", heads: 2, stitchesPerMinute: 800, needleCount: 12 } } }));
    ok("blank heads is 1, a blank speed is none, needles default to 15", eq(rec("m2").body.machine, { name: "Machine B", heads: 1, stitchesPerMinute: null, needleCount: 15 }));
    ok("not again: one made on an earlier Apply, one the shop has by that name (any case), one with no name or no id", !rec("m3") && !rec("m4") && !rec("m5") && p.records.filter(r => r.kind === "machine").length === 2);
    ok("heads over 50 stops Apply: Too big: heads is a whole number from 1 to 50.", warnOf(p.warnings, "machine_heads").message === "Too big: heads is a whole number from 1 to 50." && warnOf(p.warnings, "machine_heads").block && warnOf(p.warnings, "machine_heads").page === "d:machines");
    ok("a speed under 50 stops Apply: whole number from 50 to 3,000", warnOf(p.warnings, "machine_spm").message === "Too slow: stitches per minute is a whole number from 50 to 3,000.");
    ok("half a head stops Apply too, and none of the three is sent", p.warnings.filter(w => w.code === "machine_heads").length === 2 && !rec("m6") && !rec("m7") && !rec("m8"));
    const zero = allYes(); zero.d.machines = { machines: [{ cid: "z1", name: "Zero", heads: 0 }, { cid: "z2", name: "Typed zero", heads: "0" }] };
    const pz = G.buildPayload(zero, {}, {});
    ok("heads of 0 (a number or typed) is refused like 51, not made 1", pz.warnings.filter(w => w.code === "machine_heads").map(w => w.message).join("|") ===
      "Zero: heads is a whole number from 1 to 50.|Typed zero: heads is a whole number from 1 to 50." && !pz.records.some(r => r.kind === "machine"));
    ok("a person's hours: each day kept between 0 and 1,440 minutes", eq(rec("r1").body.resource, { kind: "person", name: "Pat", week: { sun: 0, mon: 480, tue: 1440, wed: 0, thu: 0, fri: 0, sat: 0 } }) && rec("r1").action === "saveCapacityResource");
    ok("a machine's types are only ticked ones, and it waits for the machine made before it", eq(rec("r2").body.resource.decorationTypes, ["embroidery"]) && rec("r2").machineCid === "m1");
    ok("a machine already in the shop is linked by its id", rec("r3").body.resource.machineId === 4);
    ok("a person the shop has by that name (any case) isn't added again", !rec("r4"));
    const sup = p.records.filter(r => r.kind === "supply");
    ok("starter supplies: only the picked ones for the ticked types, each with its kind and unit", eq(sup.map(r => r.cid), ["s:backing", "s:film"]) &&
      eq(sup[0].body, { supply: { name: "Backing", kind: "backing", unit: "yard" } }) && sup[0].action === "saveSupply");
    ok("no supply twice: made before (needles), the shop has it (thread), or not for a ticked type (plastisol)", !rec("s:needles") && !rec("s:thread") && !rec("s:plastisol"));
    const off = { ...a, f: { ...a.f, production: false, scheduling: false, supplies: false } };
    ok("with the Run order, scheduling and supplies off there are no records", eq(G.buildPayload(off, live, {}).records, []));
    ok("no embroidery ticked: no machines", !G.buildPayload({ ...a, types: ["dtf"] }, live, {}).records.some(r => r.kind === "machine"));

    const made = G.resolveRecord(rec("r2"), { m1: 31 });
    ok("a resource sent after its machine gets the machine's id", made.body.resource.machineId === 31 && !("machineId" in rec("r2").body.resource));
    ok("without the machine made it goes without one; other records are unchanged", !("machineId" in G.resolveRecord(rec("r2"), {}).body.resource) && eq(G.resolveRecord(rec("m1"), { m1: 31 }), rec("m1")));
    const again = G.buildPayload(a, live, { created: { m1: 31, m2: 32, m3: 11, "s:needles": 5, r1: 1, r2: 2, r3: 3, "s:backing": 7, "s:film": 8 } });
    ok("Retry after part of phase B: what was made is not sent again", eq(again.records, []));
  }

  console.log("=== Turning off something that holds data: the warnings' words ===");
  {
    const live = { features: { giftCards: true, quotes: true, discounts: true, emailCampaigns: true, digital: true, ownGarments: true, timeClock: true },
      payments: { net30: true }, decoration: { types: ["embroidery", "dtf", "screenprint"] } };
    const a = { types: ["embroidery"], f: { giftCards: false, quotes: false, discounts: false, emailCampaigns: false, digital: false, ownGarments: false, timeClock: false, net30: false }, d: {} };
    const many = { giftCards: { count: 2, balanceCents: 4500 }, quotes: 3, discountCodes: 4, campaigns: 2, digitalProducts: 5, ownGarmentOrders: 2, openTimeEntries: 3, net30Unpaid: 2,
      productsByType: { dtf: 4, screenprint: 1 } };
    const w = G.buildPayload(a, live, { inUse: many }).warnings;
    const m = (c) => (warnOf(w, c) || {}).message;
    const tail = " " + G.OFF_NOTE;
    ok("gift cards: 2 gift cards still hold $45.00", m("off_giftCards") === "2 gift cards still hold $45.00. Turning Gift cards off means they can't be spent until you turn it back on." + tail);
    ok("quotes: 3 quotes are waiting for an answer", m("off_quotes") === "3 quotes are waiting for an answer. Their links will say quotes aren't available." + tail);
    ok("discounts: 4 discount codes are still active", m("off_discounts") === "4 discount codes are still active. They won't work while this is off." + tail);
    ok("campaigns: 2 campaigns are scheduled and won't send", m("off_emailCampaigns") === "2 campaigns are scheduled and won't send." + tail);
    ok("digital: 5 digital products are on your shops", m("off_digital") === "5 digital products are on your shops. They can't be ordered while this is off." + tail);
    ok("own garments: 2 open orders have customer garments", m("off_ownGarments") === "2 open orders have customer garments. Their lines keep their mark." + tail);
    ok("time clock: 3 people are still clocked in", m("off_timeClock") === "3 people are still clocked in." + tail);
    ok("Net 30: 2 Net 30 orders are unpaid, they keep their terms", m("off_net30") === "2 Net 30 orders are unpaid. They keep their terms. Only new orders lose the choice." && warnOf(w, "off_net30").section === "payments");
    ok("a type unticked: 4 products are dtf transfers, 1 product is screen print", m("off_type_dtf") === "4 products are dtf transfers. They stay, shown as switched off." &&
      m("off_type_screenprint") === "1 product is screen print. They stay, shown as switched off." && warnOf(w, "off_type_dtf").page === "types");
    ok("each points at its question, and none stops Apply", warnOf(w, "off_quotes").page === "f:quotes" && w.filter(x => /^off_/.test(x.code)).every(x => !x.block));
    const one = { giftCards: { count: 1, balanceCents: 100 }, quotes: 1, discountCodes: 1, campaigns: 1, digitalProducts: 1, ownGarmentOrders: 1, openTimeEntries: 1, net30Unpaid: 1 };
    const w1 = G.buildPayload(a, live, { inUse: one }).warnings;
    const m1 = (c) => (warnOf(w1, c) || {}).message || "";
    ok("one of each reads in the singular (1 gift card still holds $1.00)", m1("off_giftCards") === "1 gift card still holds $1.00. Turning Gift cards off means they can't be spent until you turn it back on. " + G.OFF_NOTE && m1("off_quotes").startsWith("1 quote is") && m1("off_discounts").startsWith("1 discount code is") &&
      m1("off_emailCampaigns").startsWith("1 campaign is") && m1("off_digital").startsWith("1 digital product is") && m1("off_ownGarments").startsWith("1 open order has") &&
      m1("off_timeClock").startsWith("1 person is") && m1("off_net30").startsWith("1 Net 30 order is"));
    ok("nothing in use (or counts a database before the table gives as none): no warning", !G.buildPayload(a, live, { inUse: { quotes: 0, giftCards: null, discountCodes: "x" } }).warnings.some(x => /^off_/.test(x.code)));
    ok("already off live: no warning", !G.buildPayload(a, {}, { inUse: many }).warnings.some(x => ["off_ownGarments", "off_timeClock", "off_net30"].includes(x.code)));
  }

  console.log("=== The review: Was → Will be, only what changes ===");
  {
    const live = { features: { quotes: true, shipping: false }, business: { name: "Old name", tagline: "Kept" }, rush: { rule: { mode: "fixed", amount: 10 } },
      salesTax: { ratePercent: 7.25, jurisdiction: "OH" }, giftCards: { amounts: [2500] }, decoration: { types: ["embroidery"], pricing: { dtf: { costCents: 250 } } } };
    const payload = { settings: {
      features: { quotes: false, discounts: true },
      business: { ...G.liveFull(live).business, name: "Example Club" },
      rush: { rule: { ...G.liveFull(live).rush.rule, amount: "10" }, taxable: false },
      salesTax: { ratePercent: "7.25", jurisdiction: "oh", taxMode: "inclusive", states: [] },
      giftCards: { sellOnline: false, amounts: [2500, 5000], minCents: 500, maxCents: 50000 },
      decoration: { types: ["embroidery", "dtf"], pricing: { dtf: { priceCents: 0 } } },
      email: { attachPdf: true, readyForPickup: true, shipped: true },
      machine: { showDeleteButton: true } } };
    const d = G.diff(live, payload);
    const sec = (k) => d.sections.find(s => s.key === k);
    const row = (k, f) => sec(k).rows.find(r => r.key === f);
    ok("the sections come in the review's order, one it doesn't know at the end", d.sections.map(s => s.key).join(",") === "decoration,features,business,salesTax,email,rush,giftCards,machine");
    ok("a switch turned off: Was On, Will be Off, turns off, labelled as on Global settings", row("features", "quotes").was === "On" && row("features", "quotes").willBe === "Off" && row("features", "quotes").turns === "off" && row("features", "quotes").label === "Quotes");
    ok("a switch already on is a row that doesn't change", row("features", "discounts").changed === false && row("features", "discounts").turns === "");
    ok("only changed switches are sent", eq(d.settings.features, { quotes: false }));
    ok("the business name: Was Old name, Will be Example Club", row("business", "name").was === "Old name" && row("business", "name").willBe === "Example Club" && row("business", "name").label === "Business name");
    ok("a rush rule of $10 typed as text doesn't count as a change; rush is sent for the taxed choice only if it changes", row("rush", "rule").changed === false && row("rush", "taxable").changed === false && !sec("rush").changed && !d.settings.rush);
    ok("sales tax: oh is OH, and 7.25 typed is 7.25, so nothing changes", !sec("salesTax").changed && !d.settings.salesTax);
    ok("gift card amounts are shown in dollars", row("giftCards", "amounts").was === "$25.00" && row("giftCards", "amounts").willBe === "$25.00, $50.00" && row("giftCards", "minCents").willBe === "$5.00");
    ok("decoration types are shown by name", row("decoration", "types").was === "Embroidery" && row("decoration", "types").willBe === "Embroidery, DTF transfers");
    ok("prices change only by the fields sent (a cost not sent is not a change)", row("decoration", "pricing").changed === false);
    ok("a section that doesn't change is shown, not sent (Email)", sec("email").changed === false && !d.settings.email);
    ok("an unknown section keeps its own label from the server's names (Machine settings) and is sent when it changes", sec("machine").label === "Machine settings" && d.settings.machine.showDeleteButton === true);
    ok("changed lists the sections that change; nothing is false", eq(d.changed, ["decoration", "features", "business", "giftCards", "machine"]) && d.nothing === false);
    ok("the same settings again: nothing changes", G.diff(live, { settings: { features: { quotes: true } } }).nothing === true && eq(G.diff(live, { settings: {} }).settings, {}));
    ok("no payload at all: nothing", G.diff({}, null).nothing === true);

    const s = (v, sc, k) => G.diff({}, { settings: { [sc]: { [k]: v } } }).sections[0].rows[0].willBe;
    ok("the rush fee in words: $15; 10%; $15 or 10%, whichever is more; Quoted per order; Off",
      s({ mode: "fixed", amount: 15 }, "rush", "rule") === "$15" && s({ mode: "percent", pct: 10 }, "rush", "rule") === "10%" &&
      s({ mode: "greater", amount: 15, pct: 10 }, "rush", "rule") === "$15 or 10%, whichever is more" && s({ mode: "quote" }, "rush", "rule") === "Quoted per order" && s({ mode: "off" }, "rush", "rule") === "Off");
    ok("other states: KY 6%, or (none)", s([{ state: "KY", ratePercent: 6 }], "salesTax", "states") === "KY 6%" && s([], "salesTax", "states") === "(none)");
    ok("a blank is (none), a list is joined, an object is shown as it is", s("", "business", "name") === "(none)" && s(["mon", "tue"], "capacity", "shipDays") === "mon, tue" &&
      s({ dtf: { setup: 5 } }, "capacity", "typeMinutes") === J({ dtf: { setup: 5 } }) && s(12, "terms", "defaultDays") === "12");

    const ship = G.diff({ features: { shipping: true } }, { settings: { shipFrom: SHIP_FROM } });
    ok("a new ship-from address is sent with Shipping switched on in the same request", ship.settings.features.shipping === true && eq(ship.settings.shipFrom, SHIP_FROM));
    const turn = G.diff({ features: { shipping: false }, shipFrom: SHIP_FROM }, { settings: { features: { shipping: true }, shipFrom: SHIP_FROM } });
    ok("turning Shipping on sends the address even when it didn't change", eq(turn.settings.shipFrom, SHIP_FROM) && turn.settings.features.shipping === true);
    const jur = G.diff({ salesTax: { jurisdiction: "OH" } }, { settings: { salesTax: { jurisdiction: "KY", ratePercent: 0 } } });
    ok("a different home state is a change", jur.changed.includes("salesTax") && jur.sections[0].rows.find(r => r.key === "jurisdiction").changed);
    ok("every section has the label Global settings uses", Object.keys(G.SECTION_LABELS).length === 17 && G.SECTION_LABELS.capacity === "Scheduling" && G.SECTION_LABELS.shipFrom === "Ship-from address");
  }

  console.log("=== Round trip: the answers come back from the settings they make ===");
  {
    const check = (label, a, live, ctx) => {
      const p = G.buildPayload(a, live, ctx);
      const after = G.liveAfter(live, G.diff(live, p).settings);
      const back = G.answersFromSettings(after, a, ctx);
      const want = Object.fromEntries(Object.entries(a.f).filter(([k, v]) => v !== "unsure" && G.questionsFor(a, ctx).includes(k)));
      ok(label, Object.keys(want).every(k => eq(back.f[k], want[k])) && eq(back.types, G.liveFull({ decoration: { types: a.types } }).decoration.types));
    };
    check("everything Yes comes back as Yes", allYes(), {}, { ready: { stripe: true, shippo: true } });
    const no = allYes(); for (const k of Object.keys(no.f)) no.f[k] = false; Object.assign(no.f, { shipping: "pickup", onDelivery: "no" }); no.types = ["sublimation"];
    check("everything No comes back as No", no, { features: { ownGarments: true, timeClock: true }, payments: { net30: true }, rush: { rule: { mode: "fixed", amount: 5 } } }, {});
    const mix = allYes(); Object.assign(mix.f, { shipping: "both", onDelivery: "any", quotes: false, timeClock: false }); mix.d.extras = { rush: { rule: { mode: "percent", pct: 5 } } };
    check("a mix (both ways of shipping, pay on any order) comes back the same", mix, {}, { ready: { stripe: true, shippo: true } });
    for (const pr of G.PRESETS) check("the " + pr.label + " preset comes back the same", G.applyPreset(G.startAnswers({}, { fresh: true }), pr.id, {}, {}).answers, {}, {});
    check("on the desktop the answers it asks come back the same", G.applyPreset(G.startAnswers({}, { fresh: true, desktop: true }), "home-embroidery", {}, { desktop: true }).answers, {}, { desktop: true });
    const live = { business: { name: "Old", tagline: "Kept" }, salesTax: { jurisdiction: "oh" } };
    const after = G.liveAfter(live, { business: { ...G.liveFull(live).business, venmo: "@example-club" }, salesTax: { ratePercent: 6, jurisdiction: "ky" }, rush: { rule: { mode: "fixed", amount: 9 }, taxable: "yes" },
      decoration: { types: ["dtg", "nope"], pricing: { dtg: { priceCents: 700 } } }, capacity: { chunkMinutes: 20 }, locale: { timeZone: "America/Chicago" }, terms: { defaultDays: 10 },
      shipFrom: { city: "Columbus" }, payments: { card: false }, features: { quotes: false } });
    ok("liveAfter: Venmo without its @, the home state in capitals, rush taxed only when true", after.business.venmo === "example-club" && after.business.tagline === "Kept" && after.salesTax.jurisdiction === "KY" && after.rush.taxable === false);
    ok("liveAfter: types cleaned, prices merged, every other section merged", eq(after.decoration.types, ["dtg"]) && after.decoration.pricing.dtg.priceCents === 700 && after.decoration.pricing.dtg.costCents === 0 &&
      after.capacity.chunkMinutes === 20 && after.capacity.planWeeks === 6 && after.locale.timeZone === "America/Chicago" && after.terms.defaultDays === 10 && after.shipFrom.city === "Columbus" &&
      eq(after.payments, { card: false }) && after.features.quotes === false);
  }

  console.log("=== Every preset's Apply, through the real saveGlobalSettingsAll ===");
  {
    // The page's loadLive (admin-getstarted.js), against the real server.
    const fresh = async (envExtra) => {
      const d1 = await migratedDb();
      const env = Object.assign({ DB: d1, ROOT_DOMAIN: "example.com" }, envExtra || {});
      const pending = [];
      const call = async (body) => {
        const full = Object.assign({ key: "x" }, body);
        const req = { url: env.EDITION ? "http://localhost:8787/api/orders" : "https://admin.example.com/api/orders", json: async () => full, clone: () => ({ json: async () => full }), headers: { get: () => null } };
        const res = await api.post({ env, waitUntil: (p) => pending.push(p), request: req });
        await Promise.all(pending.splice(0));
        return { status: res.status, body: JSON.parse(await res.text()) };
      };
      const loadLive = async () => {
        const g = async (body, pick) => { const r = await call(body); return r.status === 200 ? pick(r.body) : undefined; };
        const f = await g({ action: "getFeatures" }, r => r);
        const deco = await g({ action: "getDecorationSettings" }, r => r);
        return { live: { features: (f || {}).features, payments: await g({ action: "getGlobalSettings" }, r => (r.globalSettings || {}).enabledPayments),
          business: await g({ action: "getBusinessProfile" }, r => r.business), locale: await g({ action: "getLocaleSettings" }, r => r.locale),
          salesTax: await g({ action: "getSalesTaxSettings" }, r => r.salesTax), accounting: await g({ action: "getAccountingSettings" }, r => r.accounting),
          email: await g({ action: "getEmailSettings" }, r => r.emailSettings), digital: await g({ action: "getDigitalSettings" }, r => r.digital),
          pricing: await g({ action: "getPricingSettings" }, r => r.pricing), rush: await g({ action: "getRushSettings" }, r => r.rush),
          discountRules: await g({ action: "getDiscountRules" }, r => r.discountRules || r.rules), giftCards: await g({ action: "getGiftCardSettings" }, r => r.giftCards || r.settings),
          terms: await g({ action: "getTermsSettings" }, r => r.terms), capacity: await g({ action: "getCapacitySettings" }, r => r.capacity || r.settings),
          decoration: deco && Array.isArray(deco.types) ? { types: deco.types, pricing: deco.pricing || {} } : undefined,
          shipFrom: await g({ action: "getShipFromAddress" }, r => r.shipFrom),
          machines: (await g({ action: "listMachines" }, r => r.machines)) || [], capacityResources: (await g({ action: "listCapacityResources" }, r => r.resources)) || [],
          supplies: (await g({ action: "listSupplies", includeInactive: true }, r => r.supplies)) || [] }, locked: (f || {}).locked || [] };
      };
      return { d1, call, loadLive };
    };
    // What the page's Apply does: phase A (one saveGlobalSettingsAll with the setupWizard section), then phase B.
    const apply = async (srv, presetId, ctxExtra, fill) => {
      const { live, locked } = await srv.loadLive();
      const ctx = Object.assign({ costsView: true, locked, ready: {} }, ctxExtra || {});
      let a = G.applyPreset(G.startAnswers(live, Object.assign({ fresh: true }, ctx)), presetId, live, ctx).answers;
      a.d.business = { business: { name: "Example Club", supportEmail: "pat@example.com" }, locale: { timeZone: "America/Chicago", country: "US" } };
      a.d.payments = a.d.payments || {};
      a.d.payments.business = { venmo: "example-club", zelle: "pat@example.com", mailingAddress: "12 Elm St, Columbus OH" };
      if (fill) fill(a);
      const p = G.buildPayload(a, live, ctx);
      const blocks = p.warnings.filter(w => w.block).map(w => w.code);
      const d = G.diff(live, p);
      const res = await srv.call({ action: "saveGlobalSettingsAll", settings: Object.assign({}, d.settings, { setupWizard: { preset: a.preset, answers: a } }) });
      const created = {};
      for (const rec of p.records) {
        const r = await srv.call(Object.assign({ action: rec.action }, G.resolveRecord(rec, created).body));
        if (r.status === 200) created[rec.cid] = (r.body.machine && r.body.machine.id) || (r.body.resource && r.body.resource.id) || (r.body.supply && r.body.supply.id) || r.body.id || true;
      }
      const after = await srv.loadLive();
      return { a, p, d, res, blocks, created, after, ctx, live };
    };
    for (const pr of G.PRESETS) {
      const srv = await fresh();
      const fill = pr.id === "dtf-screenprint" ? (a) => { a.d.extras.rush.rule = { mode: "greater", amount: 15, pct: 10 }; } : null;
      const r = await apply(srv, pr.id, {}, fill);
      ok(pr.label + ": nothing stops Apply", eq(r.blocks, []));
      ok(pr.label + ": the real saveGlobalSettingsAll saves it all", r.res.status === 200 && r.res.body.status === "ok");
      ok(pr.label + ": every phase B record is accepted by its own action", Object.keys(r.created).length === r.p.records.length);
      const back = G.answersFromSettings(r.after.live, r.a, r.ctx);
      ok(pr.label + ": the saved settings give the same answers back", Object.keys(r.a.f).every(k => !G.questionsFor(r.a, r.ctx).includes(k) || eq(back.f[k], r.a.f[k])) && eq(back.types, G.liveFull({ decoration: { types: r.a.types } }).decoration.types));
      ok(pr.label + ": the setup questions are on record as applied with the preset", (() => {
        const row = srv.d1._raw.exec("SELECT value FROM global_settings WHERE key = 'setupWizard'")[0];
        const v = row ? JSON.parse(row.values[0][0]) : {}; return !!v.appliedAt && v.preset === pr.id; })());
      const again = G.buildPayload(r.a, r.after.live, Object.assign({}, r.ctx, { created: {} }));
      ok(pr.label + ": applying again makes no record twice, even with the made list lost", again.records.length === 0);
      ok(pr.label + ": applying the same answers again changes no switch", !G.diff(r.after.live, again).changed.includes("features"));
    }
    {
      const srv = await fresh();
      const r = await apply(srv, "dtf-screenprint", {});
      ok("the DTF and screen print preset's greater-of rush fee waits for an amount and a percentage before Apply", eq(r.blocks, ["rush_rule"]) && r.res.status === 400);
    }
    {
      const srv = await fresh({ EDITION: "desktop" });
      const r = await apply(srv, "dtf-screenprint", { desktop: true }, (a) => { a.d.extras.rush.rule = { mode: "fixed", amount: 15 }; });
      ok("the desktop version locks the online shop, digital, shipping without a Shippo key and approval without email", ["storefront", "digital", "shipping", "designVerification"].every(k => r.ctx.locked.includes(k)));
      ok("on the desktop the preset sends no locked switch", !Object.keys(r.p.settings.features || {}).some(k => r.ctx.locked.includes(k)));
      ok("on the desktop the real saveGlobalSettingsAll saves it all", r.res.status === 200 && eq(r.blocks, []));
    }
    {
      const srv = await fresh();
      await srv.call({ action: "updateFeatures", features: { quotes: false } });
      const r = await apply(srv, "contract", {}, (a) => { a.f.quotes = "unsure"; a.f.giftCards = "unsure"; });
      ok("Not sure leaves a switch as it was on the server (quotes stay off, gift cards stay on)", r.res.status === 200 && r.after.live.features.quotes === false && r.after.live.features.giftCards === true);
    }
  }

  finished = true;
})();
