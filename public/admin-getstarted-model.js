// Settings → Setup questions ("Get started", #getstarted): the model. Pure: no DOM, no network, no admin.js helpers, so the
// page (admin-getstarted.js, loaded after this file) and the unit tests use the same code. It adds one global,
// window.__getStarted (and module.exports under Node).
//
// What it holds (the phase 11 plan, §2 and §3):
// - QUESTIONS, QUESTION_GROUPS, DETAIL_PAGES, PRESETS, STARTER_SUPPLIES: the data the screens are drawn from.
// - startAnswers / answersFromSettings: the answers a run starts with (a fresh install's defaults, or read back from the
//   live settings on a re-run).
// - stepList(answers, ctx): the screens in order, rebuilt from the answers (a feature turned off drops its detail page).
// - buildPayload(answers, live, ctx) → { settings, records, warnings }: what Apply sends. `settings` is one
//   saveGlobalSettingsAll request; payments and business are merged with the live values (both are replaced as a
//   whole on the server); "Not sure" sends nothing; a section whose feature ends up off is left out.
// - diff(live, payload): the review's "Was → Will be" rows, and only the sections that change (what Apply sends).
// - liveAfter(live, settings): the live settings as that save would leave them (the round trip, and the Done page).
//
// The shapes:
// answers = { types: ["embroidery", …], preset: "home-embroidery" | "", f: { <question id>: answer },
//             d: { <detail page id>: { <section>: { fields exactly as saveGlobalSettingsAll takes that section } } } }
//   A yes/no answer is true / false; "unsure" = Not sure (sends nothing). shipping: "carriers" | "pickup" | "both";
//   onDelivery: "any" | "local" | "no". Money fields keep the section's own units (decoration prices and gift cards in
//   cents, fees and the rush rule in dollars, as the server takes them): dollarsToCents / centsToDollars convert.
// live = { features, payments (enabledPayments), business, locale, salesTax (with ratePercent and states[{state,
//          ratePercent}]), accounting, email (emailSettings), digital, pricing (getPricingSettings' dollars view), rush
//          { rule (rushRuleView), taxable }, decoration { types, pricing (cents) }, discountRules, giftCards, terms,
//          capacity, shipFrom, machines: [], capacityResources: [], supplies: [] } — what the getters answer; any
//          part missing counts as the server's default.
// ctx  = { desktop, locked: [features locked off], costsView, phone, fresh, shopCount, cloudflare (connected),
//          ready: { stripe, shippo, email, turnstile, images }, inUse (getSetupWizard's counts), created: { cid: id },
//          skipped: ["d:email", …] }
(function (root) {
  "use strict";

  // ---- Small helpers ----
  const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
  const dollarsToCents = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const m = /^\s*\$?(\d+)(?:\.(\d{1,2}))?\s*$/.exec(String(v));
    if (m) return Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0"));
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 100) : null;
  };
  const centsToDollars = (c) => (c === null || c === undefined || c === "" || !Number.isFinite(Number(c)) ? "" : (Number(c) / 100).toFixed(2));
  const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
  const OFF_NOTE = "Turning this off hides it. Nothing is deleted. Turn it back on any time and everything is still there.";
  const LATER = (where) => "You can change this any time in Settings → Global settings → " + where + ".";

  // ---- Step 1: what you make (db.js DECORATION_TYPES; same keys, same order) ----
  const TYPES = [
    { key: "embroidery", label: "Embroidery", text: "Stitched designs made on an embroidery machine. Turns on machines, hoops, threads, stitch files and stitch-count pricing." },
    { key: "dtf", label: "DTF transfers", text: "Full-colour prints on film, pressed onto the garment. You make them or buy them. Turns on the Transfers page and transfer stock." },
    { key: "screenprint", label: "Screen print", text: "Ink pushed through a screen, one screen per colour. Priced per ink colour, with screen setup fees." },
    { key: "vinyl", label: "Vinyl / heat transfer", text: "Designs cut from vinyl and heat pressed." },
    { key: "dtg", label: "DTG", text: "Printed straight onto the garment with an inkjet printer." },
    { key: "sublimation", label: "Sublimation", text: "Dye pressed into polyester or coated items." },
  ];
  const TYPE_KEYS = TYPES.map(t => t.key);
  const DEFAULT_TYPES = ["embroidery", "dtf"];
  const typeLabel = (k) => (TYPES.find(t => t.key === k) || {}).label || k;
  const checkTypes = (types) => {
    if (!Array.isArray(types) || !types.length) return "Tick at least one decoration type.";
    const bad = types.find(k => !TYPE_KEYS.includes(k));
    return bad !== undefined ? "That isn't a decoration type: " + String(bad).slice(0, 40) : "";
  };
  const cleanTypes = (types) => TYPE_KEYS.filter(k => Array.isArray(types) && types.includes(k));

  // ---- Server defaults (what a missing setting reads as) ----
  const FEATURE_KEYS = ["storefront", "production", "bookkeeping", "shipping", "designVerification", "digital", "quotes", "discounts",
    "giftCards", "emailCampaigns", "ownGarments", "scheduling", "supplies", "timeClock"];
  const FEATURES_OFF_UNLESS_ON = ["ownGarments", "timeClock"];
  const FEATURE_LABELS = { storefront: "Online shop", production: "Run order and production", bookkeeping: "Bookkeeping", shipping: "Carrier shipping",
    designVerification: "Design approval", digital: "Digital products", quotes: "Quotes", discounts: "Discount codes", giftCards: "Gift cards",
    emailCampaigns: "Email campaigns", ownGarments: "Customer-supplied garments", scheduling: "Scheduling and capacity", supplies: "Supplies stock",
    timeClock: "Time clock" };
  const PAY_KEYS = ["card", "venmo", "zelle", "check", "onDelivery", "onDeliveryLocalOnly", "giftCard", "net30"];
  const BUSINESS_KEYS = ["name", "legalName", "tagline", "supportEmail", "ownerEmail", "receiptsEmail", "mailingAddress", "venmo", "zelle",
    "footer", "poPrefix", "phone", "website", "paymentNote"];
  const SHIP_FROM_KEYS = ["name", "street1", "city", "state", "zip", "phone", "email"];
  const DECORATION_PRICING_DEFAULT = {
    embroidery: { stitchPricing: false, centsPer1000: 0, minStitches: 0, minCents: 0 },
    dtf: { costCents: 0, priceCents: 0, setupCents: 0 },
    screenprint: { inkColorCents: 0, screenSetupCents: 0, reorderSetupCents: 0, costCents: 0, maxColors: 6 },
    vinyl: { costCents: 0, priceCents: 0, setupCents: 0 },
    dtg: { costCents: 0, priceCents: 0, setupCents: 0 },
    sublimation: { costCents: 0, priceCents: 0, setupCents: 0 },
  };
  const CAPACITY_DEFAULT = { chunkMinutes: 15,
    typeMinutes: { embroidery: { setup: 10, perPiece: 0 }, dtf: { setup: 5, perPiece: 0.5 }, screenprint: { setup: 30, perPiece: 0.5 },
      vinyl: { setup: 5, perPiece: 2 }, dtg: { setup: 5, perPiece: 2 }, sublimation: { setup: 5, perPiece: 1.5 } },
    defaultPeopleMinutes: 2, defaultStitchesPerMinute: 700, blankLeadDays: 5, shipDays: ["mon", "tue", "wed", "thu", "fri"], planWeeks: 6 };
  const RUSH_OFF = { mode: "off", amount: null, pct: null, estLow: null, estHigh: null, label: "Rush my order", note: "", payByDays: null };

  // The live settings with every part filled in from the server's defaults.
  function liveFull(live) {
    const l = obj(live);
    const f = obj(l.features), features = {};
    for (const k of FEATURE_KEYS) features[k] = FEATURES_OFF_UNLESS_ON.includes(k) ? f[k] === true : f[k] !== false;
    if (typeof f.ownGarmentsWaiver === "string") features.ownGarmentsWaiver = f.ownGarmentsWaiver;
    const p = obj(l.payments);
    const payments = { card: p.card !== false, venmo: p.venmo !== false, zelle: p.zelle !== false, check: p.check !== false,
      onDelivery: p.onDelivery === true, onDeliveryLocalOnly: p.onDeliveryLocalOnly === true, giftCard: p.giftCard !== false, net30: p.net30 === true };
    const b = obj(l.business), business = {};
    for (const k of BUSINESS_KEYS) business[k] = b[k] == null ? "" : String(b[k]);
    const loc = obj(l.locale), st = obj(l.salesTax);
    const salesTax = { ratePercent: Number.isFinite(Number(st.ratePercent)) ? Number(st.ratePercent) : (Number(st.rateBps) || 0) / 100,
      jurisdiction: String(st.jurisdiction || ""), taxMode: st.taxMode === "exclusive" ? "exclusive" : "inclusive",
      states: (Array.isArray(st.states) ? st.states : []).map(x => ({ state: String(x.state || ""), ratePercent: x.ratePercent != null ? Number(x.ratePercent) : (Number(x.rateBps) || 0) / 100 })) };
    const em = obj(l.email), dec = obj(l.decoration), decPricing = {};
    for (const k of TYPE_KEYS) decPricing[k] = { ...DECORATION_PRICING_DEFAULT[k], ...obj(obj(dec.pricing)[k]) };
    const cap = obj(l.capacity), typeMinutes = {};
    for (const k of TYPE_KEYS) typeMinutes[k] = { ...CAPACITY_DEFAULT.typeMinutes[k], ...obj(obj(cap.typeMinutes)[k]) };
    const pr = obj(l.pricing), rush = obj(l.rush), gc = obj(l.giftCards), tm = obj(l.terms), dg = obj(l.digital), sf = obj(l.shipFrom);
    const shipFrom = {};
    for (const k of SHIP_FROM_KEYS) shipFrom[k] = sf[k] == null ? "" : String(sf[k]);
    return {
      features, payments, business,
      locale: { timeZone: String(loc.timeZone || ""), country: ["GB", "OTHER"].includes(loc.country) ? loc.country : "US" },
      salesTax,
      accounting: { saleDate: obj(l.accounting).saleDate === "placed" ? "placed" : "shipped" },
      email: { attachPdf: em.attachPdf !== false, paymentReceived: em.paymentReceived !== false, readyForPickup: em.readyForPickup !== false, shipped: em.shipped !== false },
      digital: { days: 7, downloads: 5, attach: true, email: true, attachMb: 10, ...dg },
      pricing: { cardPct: pr.cardPct != null ? pr.cardPct : 2.9, cardFixed: pr.cardFixed != null ? pr.cardFixed : 0.3, supplies: pr.supplies != null ? pr.supplies : 0,
        targetHourly: pr.targetHourly != null ? pr.targetHourly : null, targetIncome: pr.targetIncome != null ? pr.targetIncome : null },
      rush: { rule: { ...RUSH_OFF, ...obj(rush.rule) }, taxable: rush.taxable === true },
      decoration: { types: cleanTypes(dec.types).length ? cleanTypes(dec.types) : DEFAULT_TYPES.slice(), pricing: decPricing },
      discountRules: { multiple: obj(l.discountRules).multiple === true },
      giftCards: { sellOnline: gc.sellOnline === true, amounts: Array.isArray(gc.amounts) && gc.amounts.length ? gc.amounts.slice() : [2500, 5000, 10000],
        minCents: Number.isInteger(gc.minCents) ? gc.minCents : 500, maxCents: Number.isInteger(gc.maxCents) ? gc.maxCents : 50000 },
      terms: { defaultDays: Number.isInteger(tm.defaultDays) ? tm.defaultDays : 30, startsAt: ["invoice", "order", "completed"].includes(tm.startsAt) ? tm.startsAt : "invoice" },
      capacity: { ...CAPACITY_DEFAULT, ...cap, typeMinutes, shipDays: Array.isArray(cap.shipDays) && cap.shipDays.length ? cap.shipDays.slice() : CAPACITY_DEFAULT.shipDays.slice() },
      shipFrom,
      machines: Array.isArray(l.machines) ? l.machines : [],
      capacityResources: Array.isArray(l.capacityResources) ? l.capacityResources : [],
      supplies: Array.isArray(l.supplies) ? l.supplies : [],
    };
  }

  // ---- Step 2: how you work (§2's F1–F17) ----
  // kind "yesno": answers true / false. `feature`: the switch it sets. askIf(answers, ctx): whether it is asked.
  // Every question also offers "Not sure — leave it as it is" ("unsure"), which sends nothing.
  const QUESTIONS = [
    { id: "storefront", code: "F1", kind: "yesno", feature: "storefront",
      q: "Do customers order from you online, through shop pages you set up here?",
      yes: "Yes", no: "No, I take orders myself",
      help: "Each shop gets its own web page where customers pick products and pay. " + LATER("Features"),
      changes: "No: every shop address says online ordering isn't available. You still enter orders yourself, and payment links and proofs still work.",
      askIf: (a, ctx) => !ctx.desktop },
    { id: "digital", code: "F2", kind: "yesno", feature: "digital",
      q: "Do you sell files people download, like digitized designs or cut files?",
      help: "Customers pay, then get a download page and an email with the files. " + LATER("Features"),
      changes: "Yes: digital products, the download page and download emails.",
      askIf: (a, ctx) => !ctx.desktop && featureOn("storefront", a, null, ctx) !== false },
    { id: "shipping", code: "F3", kind: "choice", feature: "shipping",
      q: "How do orders get to customers?",
      choices: [{ value: "carriers", label: "Carriers (UPS or USPS, through Shippo)" }, { value: "pickup", label: "Pickup or my own delivery only" },
        { value: "both", label: "Both" }],
      help: "Carrier shipping gives rate quotes at checkout, labels and tracking emails. Labels need a Shippo key. " + LATER("Features"),
      changes: "Pickup only: no rate quotes, labels, package sizes or tracking emails.",
      askIf: (a, ctx) => !(ctx.locked || []).includes("shipping") },
    { id: "production", code: "F4", kind: "yesno", feature: "production",
      q: "Do you want to track each job on a Run order (started, made, packed)?",
      yes: "Yes", no: "No, I move orders along by hand",
      help: "The Run order covers every decoration type, not just embroidery. A DTF-only shop should answer Yes too. " + LATER("Features"),
      changes: "No: the Run order, Run times, and for embroidery the machines, designs, threads and hoops go away. Orders still move through their steps on the Orders page." },
    { id: "designVerification", code: "F5", kind: "yesno", feature: "designVerification",
      q: "Do customers approve a proof before you make the order?",
      help: "You email the customer a proof. The order waits until they approve it. " + LATER("Features"),
      changes: "No: no order waits for approval, and the \"Design approved\" step goes away.",
      askIf: (a, ctx) => !(ctx.locked || []).includes("designVerification") },
    { id: "quotes", code: "F6", kind: "yesno", feature: "quotes",
      q: "Do you send price quotes that customers accept online?",
      help: "A quote is a link the customer opens to accept or ask for changes. An accepted quote becomes an order. " + LATER("Features"),
      changes: "The Quotes page and Leads → Quotes." },
    { id: "discounts", code: "F7", kind: "yesno", feature: "discounts",
      q: "Do you give discount codes?",
      help: "Customers type a code at checkout for money off. " + LATER("Features"),
      changes: "The Discount codes page and the code box at checkout." },
    { id: "giftCards", code: "F8", kind: "yesno", feature: "giftCards",
      q: "Do you sell gift cards?",
      help: "A gift card is a payment. Its balance can pay part or all of an order. " + LATER("Features"),
      changes: "The Gift cards page, the gift card box at checkout and the liability report." },
    { id: "emailCampaigns", code: "F9", kind: "yesno", feature: "emailCampaigns",
      q: "Do you want to send marketing emails to your customers?",
      help: "Pick who gets an email, start from a theme, and send now or later. " + LATER("Features"),
      changes: "The Email campaigns page, and the \"yes to shop news\" box at checkout." },
    { id: "net30", code: "F10", kind: "yesno",
      q: "Do schools or businesses pay you later on a purchase order?",
      help: "Net 30 means they pay within 30 days, on a purchase order. " + LATER("Payment methods"),
      changes: "The Net 30 payment choice, PO numbers and the Unpaid POs report." },
    { id: "onDelivery", code: "F11", kind: "choice",
      q: "Can customers pay when they pick up, or when you deliver?",
      choices: [{ value: "any", label: "Yes, on any order" }, { value: "local", label: "Yes, but only on a local sale" }, { value: "no", label: "No" }],
      help: "The order goes ahead before it is paid. It is paid at pickup or delivery. " + LATER("Payment methods"),
      changes: "The \"Pay on pickup or delivery\" choice at checkout and on the Local sale." },
    { id: "ownGarments", code: "F12", kind: "yesno", feature: "ownGarments",
      q: "Do customers bring their own garments for you to decorate?",
      help: "You check their garments in by size, with a slip they sign. " + LATER("Features"),
      changes: "The \"Customer's own garment\" tick, garment check-in and the waiver slip." },
    { id: "bookkeeping", code: "F13", kind: "yesno", feature: "bookkeeping",
      q: "Do you want to keep your books here (expenses, accounts, reconciling, closing months)?",
      yes: "Yes", no: "No, my bookkeeper uses something else",
      help: "Payments on orders and the Revenue and Sales tax reports stay either way. " + LATER("Features"),
      changes: "No: Expenses, Accounts and money, Reconcile, Periods and export, Shop rate and the QuickBooks export go away." },
    { id: "scheduling", code: "F14", kind: "yesno", feature: "scheduling",
      q: "Do you want to plan the week's work against your people's and machines' hours?",
      help: "A capacity calendar places every open job on your people and machines. " + LATER("Features"),
      changes: "The Capacity calendar, and the shop's \"soonest ship date\" option." },
    { id: "supplies", code: "F15", kind: "yesno", feature: "supplies",
      q: "Do you want to count supplies like backing, bobbins, film and ink?",
      help: "Supplies are used up as pieces are made, and their cost goes into profit. " + LATER("Features"),
      changes: "The Supplies page." },
    { id: "timeClock", code: "F16", kind: "yesno", feature: "timeClock",
      q: "Do people clock in and out, and do you want labour in your job profit?",
      help: "Staff clock in from the menu bar. Time on each job comes from the Run order. " + LATER("Features"),
      changes: "The clock-in button, the Timesheets page and labour in profit per job." },
    { id: "rush", code: "F17", kind: "yesno",
      q: "Do you charge extra for rush orders?",
      help: "You set how the rush fee is worked out on a later page. " + LATER("Rush fee"),
      changes: "The rush fee on orders and at checkout." },
  ];
  const Q = Object.fromEntries(QUESTIONS.map(q => [q.id, q]));
  for (const q of QUESTIONS) if (q.feature) q.offNote = OFF_NOTE;
  // Desktop screens: two or three questions per screen (phones: one each).
  const QUESTION_GROUPS = [["storefront", "digital"], ["shipping", "onDelivery"], ["production", "designVerification"], ["quotes", "discounts", "giftCards"],
    ["emailCampaigns", "net30"], ["ownGarments", "rush"], ["bookkeeping"], ["scheduling", "supplies", "timeClock"]];

  const answered = (v) => v !== undefined && v !== null && v !== "unsure" && v !== "";
  const asked = (id, a, ctx) => { const q = Q[id]; return !!q && (!q.askIf || q.askIf(a || {}, ctx || {})); };
  // A question's answer as it counts: an answered question that is asked now, or one not asked because of another
  // answer (digital, with no online shop) whose value is still the chosen preset's (the contract preset turns digital
  // off). A question the person skipped or answered Not sure sends nothing.
  const answerOf = (id, a, ctx) => {
    const v = obj(obj(a).f)[id];
    if (!answered(v)) return undefined;
    if (asked(id, a, ctx)) return v;
    const p = PRESETS.find(x => x.id === obj(a).preset), set = p ? obj(p.f(ctx || {})) : {};
    return has(set, id) && same(set[id], v) ? v : undefined;
  };

  // A feature as it will be: the answer, else the live value (null = unknown, no live given). Locked ones are off.
  function featureOn(k, a, live, ctx) {
    ctx = ctx || {};
    if ((ctx.locked || []).includes(k) || (ctx.desktop && (k === "storefront" || k === "digital"))) return false;
    const v = answerOf(k, a, ctx);
    if (k === "shipping" && v !== undefined) return v !== "pickup";
    if (v !== undefined) return v === true;
    if (!live) return null;
    return liveFull(live).features[k];
  }
  function effectiveFeatures(a, live, ctx) {
    const out = {};
    for (const k of FEATURE_KEYS) out[k] = featureOn(k, a, live || {}, ctx);
    return out;
  }
  // Net 30 and pay on delivery as they will be (payments, not features).
  const net30On = (a, live, ctx) => { const v = answerOf("net30", a, ctx); return v !== undefined ? v === true : liveFull(live).payments.net30; };
  const rushOn = (a, live, ctx) => { const v = answerOf("rush", a, ctx); return v !== undefined ? v === true : liveFull(live).rush.rule.mode !== "off"; };

  // ---- Step 3: the details (§1's D0–D15). shownWhen(answers, live, ctx). `keys`: the service key panels it has
  // (cloud only; the desktop program keeps its own Shippo key and mailbox). `sections`: what it saves. ----
  const DETAIL_PAGES = [
    { id: "cloudflare", code: "D0", title: "Connect your Cloudflare account",
      what: "Your keys are kept on Cloudflare, with the app. Connect your account once, and the next pages can save each key for you. You can skip this and set keys by hand.",
      anchor: "gs-domain", keys: ["cloudflare"], sections: [],
      shownWhen: (a, live, ctx) => !ctx.desktop && ctx.cloudflare !== true },
    { id: "business", code: "D1", title: "Where is your business, and what's it called?",
      what: "Your name and email go on the shop page, on every email and on receipts. The time zone decides what \"today\" is for deadlines and reports. " + LATER("Business profile and Region"),
      anchor: "gs-business", sections: ["business", "locale"], shownWhen: () => true },
    { id: "payments", code: "D2", title: "How do customers pay you?",
      what: "Tick the ways you take money. Customers see only these at checkout. Card payments need a Stripe key. " + LATER("Payment methods"),
      anchor: "gs-payments", keys: ["stripe"], sections: ["payments", "business"], shownWhen: () => true },
    { id: "salesTax", code: "D3", title: "Do you collect sales tax?",
      what: "The rate is added to, or included in, your prices. It applies to new orders only. " + LATER("Sales tax"),
      anchor: "gs-salesTax", sections: ["salesTax"], shownWhen: () => true },
    { id: "shipping", code: "D4", title: "Where do you ship from?",
      what: "Labels and rate quotes start from this address. Labels need a Shippo key. Until then, offer pickup. " + LATER("Features → Shipping"),
      anchor: "gs-features", keys: ["shippo"], sections: ["shipFrom"],
      shownWhen: (a, live, ctx) => featureOn("shipping", a, live, ctx) === true },
    { id: "email", code: "D5", title: "How do your emails go out?",
      what: "Order, payment and pickup emails go to your customers. Choose which ones are sent. " + LATER("Email"),
      anchor: "gs-email", keys: ["resend", "mailboxKey"], sections: ["email"], shownWhen: () => true },
    { id: "sitekeys", code: "D5b", title: "Spam protection and file storage",
      what: "A bot check keeps spam out of your shop's checkout. File storage keeps product pictures and design files. Both are on Cloudflare.",
      anchor: "", keys: ["turnstile", "r2"], sections: [], shownWhen: (a, live, ctx) => !ctx.desktop },
    // One pricing page per ticked type: "pricing:<type>".
    { id: "pricing", code: "D6", perType: true, title: "How do you price {type}?",
      what: "These prices fill in new products and quotes. You can still change any product's price. " + LATER("Decoration types"),
      anchor: "gs-decoration", sections: ["decoration"], shownWhen: () => true },
    { id: "machines", code: "D7", title: "Your embroidery machines",
      what: "Machines are where jobs run on the Run order. Add the ones you have. You can add more details later on the Machines page.",
      anchor: "", records: "machines", sections: [],
      shownWhen: (a, live, ctx) => cleanTypes(a.types).includes("embroidery") && featureOn("production", a, live, ctx) === true },
    { id: "capacity", code: "D8", title: "Your shop hours and capacity",
      what: "The capacity calendar uses these to place each job. Times are rounded up to whole chunks. " + LATER("Scheduling"),
      anchor: "gs-capacity", records: "resources", sections: ["capacity"],
      shownWhen: (a, live, ctx) => featureOn("scheduling", a, live, ctx) === true },
    { id: "supplies", code: "D9", title: "Which supplies do you want to count?",
      what: "Each one is added with a count of 0. Receive stock on the Supplies page when it arrives.",
      anchor: "", records: "supplies", sections: [], shownWhen: (a, live, ctx) => featureOn("supplies", a, live, ctx) === true },
    { id: "timeClock", code: "D10", title: "How the time clock works",
      what: "Staff clock in and out from the menu bar. Time on each job comes from the Run order's Start and Mark made. Set each person's hourly rate on the Users page.",
      anchor: "", sections: [], shownWhen: (a, live, ctx) => featureOn("timeClock", a, live, ctx) === true },
    { id: "books", code: "D11", title: "When does a sale count in your books?",
      what: "A sale counts when it ships (or is picked up), or when it is placed. Its cost counts on the same day. " + LATER("Bookkeeping"),
      anchor: "gs-accounting", sections: ["accounting"], shownWhen: (a, live, ctx) => featureOn("bookkeeping", a, live, ctx) === true },
    { id: "fees", code: "D12", title: "Your fees and targets",
      what: "Card fees and shop supplies come off each sale's profit. The targets flag prices that are too low. " + LATER("Pricing"),
      anchor: "gs-pricing", sections: ["pricing"], shownWhen: (a, live, ctx) => ctx.costsView === true },
    { id: "extras", code: "D13", title: "A few more choices",
      what: "Each part here is for something you turned on. " + LATER("the matching section"),
      anchor: "", sections: ["rush", "discountRules", "giftCards", "terms", "digital", "features"],
      shownWhen: (a, live, ctx) => extrasParts(a, live, ctx).length > 0 },
    { id: "team", code: "D14", title: "Your team",
      what: "Admin can do everything. Manager runs the shop day to day. Back office handles money and orders. Production makes the orders. Add people on the Users page.",
      anchor: "", sections: [], shownWhen: () => true },
    { id: "firstShop", code: "D15", title: "Your first shop",
      what: "After you apply, press Make your first shop to open Shop setup. It walks you through your first shop page.",
      anchor: "", sections: [], shownWhen: (a, live, ctx) => featureOn("storefront", a, live, ctx) === true && !(Number(ctx.shopCount) > 0) },
  ];
  const PAGE = Object.fromEntries(DETAIL_PAGES.map(p => [p.id, p]));
  // The parts of the Extras page that apply: one per feature that is on.
  function extrasParts(a, live, ctx) {
    const out = [];
    if (rushOn(a, live, ctx)) out.push("rush");
    if (featureOn("discounts", a, live, ctx) === true) out.push("discountRules");
    if (featureOn("giftCards", a, live, ctx) === true) out.push("giftCards");
    if (net30On(a, live, ctx)) out.push("terms");
    if (featureOn("digital", a, live, ctx) === true) out.push("digital");
    if (featureOn("ownGarments", a, live, ctx) === true) out.push("waiver");
    return out;
  }
  const keysFor = (pageId, ctx) => (ctx && ctx.desktop ? [] : ((PAGE[String(pageId).split(":")[0]] || {}).keys || []).slice());

  // Starter supplies (D9), by type. saveSupply's kinds: backing, bobbin, needle, thread, ink, film, powder, other.
  const STARTER_SUPPLIES = [
    { id: "backing", name: "Backing", kind: "backing", unit: "yard", types: ["embroidery"] },
    { id: "bobbins", name: "Bobbins", kind: "bobbin", unit: "each", types: ["embroidery"] },
    { id: "needles", name: "Needles", kind: "needle", unit: "each", types: ["embroidery"] },
    { id: "thread", name: "Thread", kind: "thread", unit: "cone", types: ["embroidery"] },
    { id: "film", name: "DTF film", kind: "film", unit: "sheet", types: ["dtf"] },
    { id: "powder", name: "DTF powder", kind: "powder", unit: "lb", types: ["dtf"] },
    { id: "dtfInk", name: "DTF ink", kind: "ink", unit: "ml", types: ["dtf"] },
    { id: "plastisol", name: "Plastisol ink", kind: "ink", unit: "quart", types: ["screenprint"] },
    { id: "emulsion", name: "Screen emulsion", kind: "other", unit: "quart", types: ["screenprint"] },
    { id: "vinylRoll", name: "Heat transfer vinyl", kind: "other", unit: "yard", types: ["vinyl"] },
    { id: "dtgInk", name: "DTG ink", kind: "ink", unit: "ml", types: ["dtg"] },
    { id: "pretreat", name: "Pretreatment", kind: "other", unit: "liter", types: ["dtg"] },
    { id: "subPaper", name: "Sublimation paper", kind: "other", unit: "sheet", types: ["sublimation"] },
    { id: "subInk", name: "Sublimation ink", kind: "ink", unit: "ml", types: ["sublimation"] },
  ];
  const startersFor = (types) => STARTER_SUPPLIES.filter(s => s.types.some(t => cleanTypes(types).includes(t)));

  // ---- §3 presets: starting points, never locked in. fits(types): offered under Step 1 for the ticked types. ----
  // f: the answers it fills in. d(live, ctx): detail page answers it fills in.
  const PRESETS = [
    { id: "home-embroidery", label: "Home embroidery shop", blurb: "One person, embroidery, orders online and at pickup.", types: ["embroidery"],
      fits: (t) => t.includes("embroidery"),
      f: (ctx) => ({ storefront: true, digital: false, shipping: ctx.ready && ctx.ready.shippo ? "carriers" : "pickup", production: true, designVerification: true,
        quotes: true, discounts: true, giftCards: false, emailCampaigns: false, net30: false, onDelivery: "local", ownGarments: true, bookkeeping: true,
        scheduling: false, supplies: true, timeClock: false, rush: false }),
      d: (live, ctx) => ({
        "pricing:embroidery": { pricing: { stitchPricing: true } },
        machines: { machines: liveFull(live).machines.length ? [] : [{ cid: "m1", name: "Machine A", heads: 1, stitchesPerMinute: 700, needleCount: 15 }] },
        books: { accounting: { saleDate: "shipped" } },
        payments: { payments: { venmo: true, zelle: true, check: true, card: !!(ctx.ready && ctx.ready.stripe) } },
        supplies: { picked: ["backing", "bobbins", "needles", "thread"] },
      }) },
    { id: "dtf-screenprint", label: "DTF and screen print shop", blurb: "A shop with staff, printing for shops and businesses.", types: ["dtf", "screenprint"],
      fits: (t) => t.includes("dtf") || t.includes("screenprint"),
      f: () => ({ storefront: true, digital: false, shipping: "both", production: true, designVerification: true, quotes: true, discounts: true,
        giftCards: true, net30: true, bookkeeping: true, scheduling: true, supplies: true, timeClock: true, ownGarments: true, rush: true }),
      d: () => ({
        "pricing:screenprint": { pricing: { maxColors: 6 } },
        capacity: { capacity: { chunkMinutes: 15, typeMinutes: { dtf: { setup: 5, perPiece: 0.5 } } } },
        supplies: { picked: ["film", "powder", "plastisol"] },
        extras: { rush: { rule: { mode: "greater" } } },
      }) },
    { id: "school-stores", label: "School and team stores with fundraising", blurb: "Shops for schools and teams, delivered in bulk.", types: ["embroidery", "dtf"],
      fits: (t) => t.includes("embroidery") || t.includes("dtf") || t.includes("vinyl"),
      f: () => ({ storefront: true, digital: false, shipping: "pickup", production: true, designVerification: true, quotes: true, discounts: true,
        giftCards: false, emailCampaigns: true, net30: true, onDelivery: "local", ownGarments: false, bookkeeping: true, timeClock: false }),
      d: () => ({ extras: { terms: { startsAt: "invoice" } } }),
      note: "Order deadlines and the fundraiser are set for each shop, in Shop setup and the shop's settings." },
    { id: "craft-online", label: "Craft and online seller", blurb: "Vinyl or sublimation, sold online and shipped.", types: ["vinyl", "sublimation"],
      fits: (t) => t.includes("vinyl") || t.includes("sublimation"),
      f: () => ({ storefront: true, shipping: "carriers", digital: true, discounts: true, giftCards: true, emailCampaigns: true, production: true,
        bookkeeping: true, supplies: true, quotes: false, net30: false, designVerification: false, scheduling: false, timeClock: false, ownGarments: false }),
      d: () => ({ payments: { payments: { card: true } } }) },
    { id: "contract", label: "Contract decorator", blurb: "Business to business, no online shop.", types: [],
      fits: () => true,
      f: () => ({ production: true, quotes: true, net30: true, ownGarments: true, bookkeeping: true, scheduling: true, supplies: true,
        storefront: false, digital: false, giftCards: false, emailCampaigns: false, discounts: false, shipping: "pickup", onDelivery: "any" }),
      d: () => ({}) },
  ];
  const presetsFor = (types) => PRESETS.filter(p => p.fits(cleanTypes(types)));
  // The desktop version has no online shop or digital products, and some switches are locked off there.
  const desktopDrops = (ctx) => (ctx && ctx.desktop ? ["storefront", "digital"] : []).concat((ctx && ctx.locked) || []);

  // Fills the answers from a preset (types are kept as ticked; none ticked = the preset's). → { answers, dropped }:
  // dropped = the answers left out because they aren't part of the desktop version ("Not part of the desktop version").
  function applyPreset(answers, presetId, live, ctx) {
    ctx = ctx || {};
    const p = PRESETS.find(x => x.id === presetId);
    const a = clone(obj(answers));
    a.f = obj(a.f); a.d = obj(a.d);
    if (!p) return { answers: a, dropped: [] };
    if (!cleanTypes(a.types).length) a.types = (p.types.length ? p.types : DEFAULT_TYPES).slice();
    const drops = desktopDrops(ctx), dropped = [];
    for (const [k, v] of Object.entries(p.f(ctx))) {
      if (drops.includes(k)) { dropped.push(k); continue; }
      a.f[k] = v;
    }
    for (const [page, parts] of Object.entries(p.d(live || {}, ctx))) a.d[page] = deepMerge(a.d[page], parts);
    a.preset = p.id;
    return { answers: a, dropped };
  }
  function deepMerge(base, over) {
    const out = clone(obj(base));
    for (const [k, v] of Object.entries(obj(over))) {
      out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(out[k], v) : clone(v);
    }
    return out;
  }

  // ---- Where a run starts ----
  // A fresh install: today's settings with §2's new defaults (digital, gift cards and campaigns off; shipping at pickup
  // until a Shippo key exists).
  function freshAnswers(live, ctx) {
    ctx = ctx || {};
    const a = answersFromSettings(live, null, ctx);
    Object.assign(a.f, { storefront: true, digital: false, shipping: ctx.ready && ctx.ready.shippo ? "carriers" : "pickup", production: true,
      designVerification: true, quotes: true, discounts: true, giftCards: false, emailCampaigns: false, net30: false, onDelivery: "no",
      ownGarments: false, bookkeeping: true, scheduling: true, supplies: true, timeClock: false, rush: false });
    for (const k of desktopDrops(ctx)) delete a.f[k];
    return a;
  }
  function startAnswers(live, ctx, stored) {
    ctx = ctx || {};
    return ctx.fresh ? freshAnswers(live, ctx) : answersFromSettings(live, stored, ctx);
  }
  // Every answer read back from the live settings. `stored` (the last applied answers) gives only what a setting can't:
  // the preset, and "carriers" vs "both" while shipping is on.
  function answersFromSettings(live, stored, ctx) {
    ctx = ctx || {};
    const L = liveFull(live), s = obj(stored), sf = obj(s.f);
    const f = {};
    for (const k of FEATURE_KEYS) if (k !== "shipping") f[k] = L.features[k];
    f.shipping = L.features.shipping ? (sf.shipping === "both" ? "both" : "carriers") : "pickup";
    f.net30 = L.payments.net30;
    f.onDelivery = !L.payments.onDelivery ? "no" : L.payments.onDeliveryLocalOnly ? "local" : "any";
    f.rush = L.rush.rule.mode !== "off";
    for (const k of desktopDrops(ctx)) delete f[k];
    const pick = (src, keys) => Object.fromEntries(keys.map(k => [k, src[k]]));
    const d = {
      business: { business: pick(L.business, ["name", "supportEmail", "ownerEmail", "phone"]), locale: { ...L.locale } },
      payments: { payments: pick(L.payments, ["card", "venmo", "zelle", "check"]), business: pick(L.business, ["venmo", "zelle", "legalName", "mailingAddress", "paymentNote"]) },
      salesTax: { collect: L.salesTax.ratePercent > 0 || L.salesTax.states.length > 0, salesTax: clone(L.salesTax) },
      shipping: { shipFrom: { ...L.shipFrom } },
      email: { email: { ...L.email } },
      machines: { machines: [] },
      capacity: { capacity: clone(L.capacity), resources: [] },
      supplies: { picked: [] },
      books: { accounting: { ...L.accounting } },
      extras: { rush: clone(L.rush), discountRules: { ...L.discountRules }, giftCards: clone(L.giftCards), terms: { ...L.terms }, digital: { ...L.digital } },
    };
    if (ctx.costsView) d.fees = { pricing: { ...L.pricing } };
    if (typeof L.features.ownGarmentsWaiver === "string") d.extras.features = { ownGarmentsWaiver: L.features.ownGarmentsWaiver };
    for (const t of L.decoration.types) d["pricing:" + t] = { pricing: { ...L.decoration.pricing[t] } };
    return { types: L.decoration.types.slice(), preset: typeof s.preset === "string" ? s.preset : "", f, d };
  }

  // ---- The screens ----
  const RAIL_GROUPS = [{ n: 1, label: "What you make" }, { n: 2, label: "How you work" }, { n: 3, label: "The details" }, { n: 4, label: "Review & apply" }];
  function questionsFor(a, ctx) { return QUESTIONS.filter(q => asked(q.id, a, ctx)).map(q => q.id); }
  function detailPagesFor(a, live, ctx) {
    ctx = ctx || {}; a = obj(a);
    const out = [];
    for (const p of DETAIL_PAGES) {
      if (!p.shownWhen(a, live || {}, ctx)) continue;
      if (p.perType) { for (const t of cleanTypes(a.types)) out.push({ id: "pricing:" + t, page: p, type: t, title: p.title.replace("{type}", typeLabel(t).toLowerCase()) }); }
      else out.push({ id: p.id, page: p, title: p.title });
    }
    return out;
  }
  // [{ id, group, kind, title, questions?, page?, type? }] — ids: "types", "f:<id>[,<id>…]", "summary", "d:<page>", "review", "done".
  // ctx.phone: one question per screen; else the QUESTION_GROUPS. `live` is optional (the detail pages need it to know
  // what is on when a question isn't answered; without it, unanswered = as the answers say only).
  function stepList(a, ctx, live) {
    ctx = ctx || {}; a = obj(a);
    const steps = [{ id: "types", group: 1, kind: "types", title: "What do you make?" }];
    const qs = questionsFor(a, ctx);
    const groups = ctx.phone ? qs.map(id => [id]) : QUESTION_GROUPS.map(g => g.filter(id => qs.includes(id))).filter(g => g.length);
    for (const g of groups) steps.push({ id: "f:" + g.join(","), group: 2, kind: "questions", questions: g, title: Q[g[0]].q });
    steps.push({ id: "summary", group: 2, kind: "summary", title: "Here's what you'll use" });
    for (const p of detailPagesFor(a, live || ctx.live || {}, ctx)) steps.push({ id: "d:" + p.id, group: 3, kind: "detail", page: p.page.id, type: p.type, title: p.title });
    steps.push({ id: "review", group: 4, kind: "review", title: "Review and apply" });
    steps.push({ id: "done", group: 5, kind: "done", title: "Done" });
    return steps;
  }
  // The step to resume on: the same id, else the screen holding that question (phone ↔ desktop), else the nearest
  // detail page of the same group, else the first step. → index.
  function findStep(list, id) {
    id = String(id || "");
    let i = list.findIndex(s => s.id === id);
    if (i >= 0) return i;
    if (id.startsWith("f:")) {
      const qs = id.slice(2).split(",");
      i = list.findIndex(s => s.kind === "questions" && s.questions.some(q => qs.includes(q)));
      if (i >= 0) return i;
      return Math.max(0, list.findIndex(s => s.id === "summary"));
    }
    if (id.startsWith("d:")) {
      i = list.findIndex(s => s.kind === "detail");
      return i >= 0 ? i : Math.max(0, list.findIndex(s => s.kind === "review"));
    }
    return 0;
  }
  // "Step 2 of 4 · Question 5 of 14".
  function progress(list, id) {
    const i = Math.max(0, list.findIndex(s => s.id === id));
    const step = list[i];
    const qSteps = list.filter(s => s.kind === "questions");
    const qIndex = qSteps.findIndex(s => s.id === step.id);
    const qBefore = qSteps.slice(0, Math.max(0, qIndex)).reduce((n, s) => n + s.questions.length, 0);
    const qTotal = qSteps.reduce((n, s) => n + s.questions.length, 0);
    const group = Math.min(4, step.group);
    const text = step.kind === "done" ? "Done" : "Step " + group + " of 4" + (qIndex >= 0 ? " · Question " + (qBefore + 1) + " of " + qTotal : "");
    return { index: i, total: list.length, group, groups: 4, questionNo: qIndex >= 0 ? qBefore + 1 : null, questionTotal: qTotal,
      percent: Math.round((i / Math.max(1, list.length - 1)) * 100), text };
  }
  // The end of Step 2: what you'll use and what you won't.
  function summary(a, live, ctx) {
    ctx = ctx || {};
    const eff = effectiveFeatures(a, live, ctx), on = [], off = [];
    for (const k of FEATURE_KEYS) {
      if (ctx.desktop && (k === "storefront" || k === "digital")) continue;
      (eff[k] ? on : off).push(FEATURE_LABELS[k]);
    }
    (net30On(a, live, ctx) ? on : off).push("Net 30 terms");
    (rushOn(a, live, ctx) ? on : off).push("Rush fee");
    return { types: cleanTypes(a.types).map(typeLabel), on, off };
  }

  // ---- Apply: the payload ----
  const SECTION_LABELS = { locale: "Region", features: "Features", payments: "Payment methods", salesTax: "Sales tax", accounting: "Bookkeeping",
    business: "Business profile", email: "Email", digital: "Digital products", machine: "Machine settings", pricing: "Pricing", rush: "Rush fee",
    decoration: "Decoration types", discountRules: "Discount codes", giftCards: "Gift cards", terms: "Net 30 terms", capacity: "Scheduling",
    shipFrom: "Ship-from address" };
  const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
  const validTimeZone = (tz) => {
    if (!tz) return true;
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch (e) { return false; }
  };

  function buildPayload(answers, live, ctx) {
    ctx = ctx || {};
    const a = obj(answers), L = liveFull(live), dd = obj(a.d), skipped = new Set(Array.isArray(ctx.skipped) ? ctx.skipped : []);
    const settings = {}, records = [], warnings = [];
    const warn = (code, page, message, block, section) => warnings.push({ code, page: page.startsWith("d:") || page.startsWith("f:") || page === "types" ? page : "d:" + page, message, block: !!block, section: section || "" });
    const shown = new Set(detailPagesFor(a, live, ctx).map(p => p.id));
    // A detail page's answers count when the page is in the list and wasn't skipped.
    const page = (id) => (shown.has(id) && !skipped.has("d:" + id) ? obj(dd[id]) : null);
    const eff = effectiveFeatures(a, live, ctx);

    // Decoration types (S1).
    const types = cleanTypes(a.types);
    const typeErr = checkTypes(a.types);
    if (typeErr) warn("types", "types", typeErr, true, "decoration");

    // Features: only the answered ones. "Not sure" (and a question not asked) sends nothing.
    const features = {};
    for (const q of QUESTIONS) {
      if (!q.feature) continue;
      const v = answerOf(q.id, a, ctx);
      if (v === undefined || desktopDrops(ctx).includes(q.feature)) continue;
      features[q.feature] = q.id === "shipping" ? v !== "pickup" : v === true;
    }
    const ex = page("extras");
    if (ex && has(ex.features, "ownGarmentsWaiver") && eff.ownGarments) features.ownGarmentsWaiver = String(ex.features.ownGarmentsWaiver || "").trim().slice(0, 1000);
    if (Object.keys(features).length) settings.features = features;

    // Shipping on: the ship-from address goes with the switch (the server saves both, or neither).
    const shipPage = page("shipping");
    const shipFrom = { ...L.shipFrom, ...obj(shipPage && shipPage.shipFrom) };
    if (eff.shipping) {
      const turningOn = features.shipping === true && !L.features.shipping;
      if (shipPage && shipPage.shipFrom) { settings.features = settings.features || {}; settings.features.shipping = true; settings.shipFrom = shipFrom; }
      const uk = (obj(obj(page("business")).locale).country || L.locale.country) === "GB";
      const missing = SHIP_FROM_KEYS.filter(k => !(uk && k === "state") && !String(shipFrom[k] || "").trim());
      if (turningOn && (!(ctx.ready && ctx.ready.shippo) || missing.length)) {
        warn("shipping_setup", "shipping", "Carrier shipping needs " + [!(ctx.ready && ctx.ready.shippo) ? "a Shippo key" : "", missing.length ? "the whole ship-from address" : ""].filter(Boolean).join(" and ") +
          ". Fill it in, or choose pickup for now.", true, "features");
      } else if (!(ctx.ready && ctx.ready.shippo)) warn("shipping_no_key", "shipping", "Labels need a Shippo key. Until then, offer pickup.", false, "features");
    }

    // Payments: all eight boxes, the live ones with the answers on top (the server replaces the whole set).
    const payPage = page("payments");
    const payments = { ...L.payments, ...obj(payPage && payPage.payments) };
    for (const k of Object.keys(payments)) if (!PAY_KEYS.includes(k)) delete payments[k];
    const n30 = answerOf("net30", a, ctx);
    if (n30 !== undefined) payments.net30 = n30 === true;
    const od = answerOf("onDelivery", a, ctx);
    if (od !== undefined) { payments.onDelivery = od !== "no"; payments.onDeliveryLocalOnly = od === "local"; }
    const gcAns = answerOf("giftCards", a, ctx);
    if (gcAns !== undefined) payments.giftCard = gcAns === true;
    if (!same(payments, L.payments) || payPage) settings.payments = payments;

    // Business profile: the whole live profile, with D1's and D2's fields on top (the server replaces the whole profile).
    const bizPage = page("business");
    const business = { ...L.business, ...obj(bizPage && bizPage.business), ...obj(payPage && payPage.business) };
    for (const k of Object.keys(business)) if (!BUSINESS_KEYS.includes(k)) delete business[k]; else business[k] = String(business[k] == null ? "" : business[k]).trim();
    if (bizPage || payPage) {
      settings.business = business;
      for (const k of ["supportEmail", "ownerEmail", "receiptsEmail"]) if (business[k] && !EMAIL_RE.test(business[k])) warn("business_email", bizPage ? "business" : "payments", "That doesn't look like an email: " + business[k], true, "business");
      if (business.venmo && !/^@?[A-Za-z0-9_-]+$/.test(business.venmo)) warn("venmo_name", "payments", "A Venmo username has only letters, numbers, - and _.", true, "business");
    }
    if (payments.venmo && !business.venmo) warn("venmo_missing", "payments", "Venmo is ticked, but there's no Venmo username. Customers won't know where to pay.", false, "business");
    if (payments.zelle && !business.zelle) warn("zelle_missing", "payments", "Zelle is ticked, but there's no Zelle email or phone.", false, "business");
    if (payments.check && !business.mailingAddress) warn("check_missing", "payments", "Check is ticked, but there's no address to mail checks to.", false, "business");
    if (payments.card && !(ctx.ready && ctx.ready.stripe)) warn("card_not_ready", "payments", "Card payments need a Stripe key. Until it's set, customers can't pay by card.", false, "payments");
    if (!PAY_KEYS.slice(0, 4).some(k => payments[k]) && !payments.onDelivery && !payments.net30) warn("no_payments", "payments", "No way to pay is ticked. Tick at least one.", false, "payments");

    // Region.
    if (bizPage && bizPage.locale) {
      const locale = { ...L.locale, ...obj(bizPage.locale) };
      locale.timeZone = String(locale.timeZone || "").trim();
      if (!validTimeZone(locale.timeZone)) warn("time_zone", "business", "That isn't a time zone this site knows. Use a name like America/Chicago.", true, "locale");
      settings.locale = { timeZone: locale.timeZone, country: ["GB", "OTHER"].includes(locale.country) ? locale.country : "US" };
    }
    const country = (settings.locale || L.locale).country;

    // Sales tax (D3): "I don't collect sales tax" is a 0% rate and no other states.
    const taxPage = page("salesTax");
    if (taxPage) {
      const t = { ...L.salesTax, ...obj(taxPage.salesTax) };
      if (taxPage.collect === false) { t.ratePercent = 0; t.states = []; }
      const pct = t.ratePercent == null || String(t.ratePercent).trim() === "" ? NaN : Number(t.ratePercent);   // nothing typed isn't 0%
      if (!Number.isFinite(pct) || pct < 0 || pct > 15) warn("tax_rate", "salesTax", "The tax rate must be between 0% and 15%.", true, "salesTax");
      if (country === "US" && t.jurisdiction && !/^[A-Za-z]{2}$/.test(String(t.jurisdiction).trim())) warn("tax_state", "salesTax", "The home state is its 2-letter code, like OH.", true, "salesTax");
      const states = (Array.isArray(t.states) ? t.states : []).map(x => ({ state: String(x.state || "").trim().toUpperCase(), ratePercent: x.ratePercent == null || String(x.ratePercent).trim() === "" ? NaN : Number(x.ratePercent) }));
      if (country !== "US" && states.length) warn("tax_states_us", "salesTax", "Other states' rates are for US addresses only.", true, "salesTax");
      for (const x of states) if (!/^[A-Z]{2}$/.test(x.state) || !(x.ratePercent >= 0 && x.ratePercent <= 15)) { warn("tax_states", "salesTax", "Each other state needs its 2-letter code and a rate from 0% to 15%.", true, "salesTax"); break; }
      settings.salesTax = { ratePercent: Number.isFinite(pct) ? pct : 0, jurisdiction: String(t.jurisdiction || "").trim(), taxMode: t.taxMode === "exclusive" ? "exclusive" : "inclusive", states };
    }

    // Bookkeeping (D11), only while it is on.
    const books = page("books");
    if (books && eff.bookkeeping && books.accounting) settings.accounting = { saleDate: books.accounting.saleDate === "placed" ? "placed" : "shipped" };

    // Email switches (D5).
    const emailPage = page("email");
    if (emailPage && emailPage.email) settings.email = { ...L.email, ...obj(emailPage.email) };

    // Fees and targets (D12): only for a role with costs.view (the server refuses it otherwise).
    const fees = page("fees");
    if (fees && fees.pricing) {
      if (ctx.costsView) settings.pricing = { ...L.pricing, ...obj(fees.pricing) };
    }

    // Decoration types and prices (S1 + D6 per type, cents).
    const decoration = {};
    if (types.length) decoration.types = types;   // diff() leaves it out when it is what the shop has
    const pricing = clone(L.decoration.pricing);
    let priced = false;
    for (const t of types) {
      const pg = page("pricing:" + t);
      if (!pg || !pg.pricing) continue;
      const sent = { ...obj(pg.pricing) };
      if (!ctx.costsView) delete sent.costCents;
      for (const k of Object.keys(sent)) if (!has(DECORATION_PRICING_DEFAULT[t], k)) delete sent[k];
      pricing[t] = { ...pricing[t], ...sent };
      priced = true;
    }
    if (priced) decoration.pricing = ctx.costsView ? pricing : Object.fromEntries(Object.entries(pricing).map(([k, v]) => { const { costCents, ...rest } = v; return [k, rest]; }));
    if (Object.keys(decoration).length && !typeErr) settings.decoration = decoration;

    // Extras (D13): each part only while its feature is on.
    const parts = extrasParts(a, live, ctx);
    const rAns = answerOf("rush", a, ctx);
    if (rAns === false) settings.rush = { rule: { ...L.rush.rule, mode: "off" }, taxable: L.rush.taxable };
    else if (rAns === true || (ex && ex.rush && parts.includes("rush"))) {
      const r = ex && ex.rush ? obj(ex.rush) : {};
      const rule = { ...L.rush.rule, ...obj(r.rule) };
      if (rule.mode === "off") rule.mode = "fixed";
      const need = [];
      if ((rule.mode === "fixed" || rule.mode === "greater") && (rule.amount === null || rule.amount === "" || rule.amount === undefined)) need.push("an amount");
      if ((rule.mode === "percent" || rule.mode === "greater") && !(Number(rule.pct) > 0)) need.push("a percentage");
      if (need.length) warn("rush_rule", "extras", "The rush fee needs " + need.join(" and ") + ".", true, "rush");
      settings.rush = { rule, taxable: has(r, "taxable") ? r.taxable === true : L.rush.taxable };
    }
    if (ex && ex.discountRules && parts.includes("discountRules")) settings.discountRules = { multiple: ex.discountRules.multiple === true };
    if (ex && ex.giftCards && parts.includes("giftCards")) {
      const g = { ...L.giftCards, ...obj(ex.giftCards) };
      settings.giftCards = { sellOnline: g.sellOnline === true, amounts: g.amounts, minCents: g.minCents, maxCents: g.maxCents };
      if (g.sellOnline === true && !(payments.card && ctx.ready && ctx.ready.stripe)) warn("gift_card_card", "extras", "Selling gift cards online needs card payments, with a Stripe key. Tick Card, or untick selling online.", true, "giftCards");
    }
    if (ex && ex.terms && parts.includes("terms")) settings.terms = { ...L.terms, ...obj(ex.terms) };
    if (ex && ex.digital && parts.includes("digital")) settings.digital = { ...L.digital, ...obj(ex.digital) };

    // Scheduling (D8), only while it is on.
    const capPage = page("capacity");
    if (capPage && eff.scheduling && capPage.capacity) {
      const c = obj(capPage.capacity), typeMinutes = clone(L.capacity.typeMinutes);
      for (const [k, v] of Object.entries(obj(c.typeMinutes))) if (TYPE_KEYS.includes(k)) typeMinutes[k] = { ...typeMinutes[k], ...obj(v) };
      settings.capacity = { ...L.capacity, ...c, typeMinutes };
      if (![10, 15, 20].includes(Number(settings.capacity.chunkMinutes))) warn("capacity_chunk", "capacity", "A chunk is 10, 15 or 20 minutes.", true, "capacity");
      if (!Array.isArray(settings.capacity.shipDays) || !settings.capacity.shipDays.length) warn("capacity_ship_days", "capacity", "Tick at least one day you ship.", true, "capacity");
    }

    // ---- Records (phase B): one request each, skipped when already made (ctx.created[cid]) ----
    const created = obj(ctx.created);
    const machinesPage = page("machines");
    const liveMachineNames = new Set(L.machines.map(m => String(m.name || "").trim().toLowerCase()));
    if (machinesPage && eff.production && types.includes("embroidery")) {
      for (const m of Array.isArray(machinesPage.machines) ? machinesPage.machines : []) {
        const name = String(m.name || "").trim();
        if (!name || !m.cid || created[m.cid] != null || liveMachineNames.has(name.toLowerCase())) continue;
        const heads = m.heads == null || String(m.heads).trim() === "" ? 1 : Number(m.heads), spm = m.stitchesPerMinute === "" || m.stitchesPerMinute == null ? null : Number(m.stitchesPerMinute);
        if (!(Number.isInteger(heads) && heads >= 1 && heads <= 50)) { warn("machine_heads", "machines", name + ": heads is a whole number from 1 to 50.", true); continue; }
        if (spm !== null && !(Number.isInteger(spm) && spm >= 50 && spm <= 3000)) { warn("machine_spm", "machines", name + ": stitches per minute is a whole number from 50 to 3,000.", true); continue; }
        records.push({ kind: "machine", cid: m.cid, label: name, action: "saveMachine",
          body: { machine: { name, heads, stitchesPerMinute: spm, needleCount: Math.max(1, Math.floor(Number(m.needleCount) || 15)) } } });
      }
    }
    if (capPage && eff.scheduling) {
      const liveRes = new Set(L.capacityResources.map(r => String(r.kind) + ":" + String(r.name || "").trim().toLowerCase()));
      for (const r of Array.isArray(capPage.resources) ? capPage.resources : []) {
        const name = String(r.name || "").trim(), kind = r.kind === "machine" ? "machine" : "person";
        if (!name || !r.cid || created[r.cid] != null || liveRes.has(kind + ":" + name.toLowerCase())) continue;
        const week = {};
        for (const d of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]) week[d] = Math.max(0, Math.min(1440, Math.round(Number(obj(r.week)[d]) || 0)));
        const resource = { kind, name, week };
        if (kind === "machine") resource.decorationTypes = cleanTypes(r.decorationTypes).filter(t => types.includes(t));
        if (r.machineId) resource.machineId = Number(r.machineId);
        records.push({ kind: "resource", cid: r.cid, label: name, action: "saveCapacityResource", body: { resource }, machineCid: r.machineCid || "" });
      }
    }
    const supPage = page("supplies");
    if (supPage && eff.supplies) {
      const liveSup = new Set(L.supplies.map(s => String(s.name || "").trim().toLowerCase()));
      const picked = Array.isArray(supPage.picked) ? supPage.picked : [];
      for (const s of startersFor(types)) {
        const cid = "s:" + s.id;
        if (!picked.includes(s.id) || created[cid] != null || liveSup.has(s.name.toLowerCase())) continue;
        records.push({ kind: "supply", cid, label: s.name, action: "saveSupply", body: { supply: { name: s.name, kind: s.kind, unit: s.unit } } });
      }
    }

    // ---- Turning off something that holds data: the counts from getSetupWizard → inUse ----
    const inUse = obj(ctx.inUse), n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const off = (k) => settings.features && settings.features[k] === false && L.features[k] === true;
    const say = (code, k, msg) => warn(code, "f:" + k, msg + " " + OFF_NOTE, false, "features");
    const gc = obj(inUse.giftCards);
    if (off("giftCards") && n(gc.count)) say("off_giftCards", "giftCards", plural(n(gc.count), "gift card still holds", "gift cards still hold") + " $" + centsToDollars(n(gc.balanceCents)) + ". Turning Gift cards off means they can't be spent until you turn it back on.");
    if (off("quotes") && n(inUse.quotes)) say("off_quotes", "quotes", plural(n(inUse.quotes), "quote is", "quotes are") + " waiting for an answer. Their links will say quotes aren't available.");
    if (off("discounts") && n(inUse.discountCodes)) say("off_discounts", "discounts", plural(n(inUse.discountCodes), "discount code is", "discount codes are") + " still active. They won't work while this is off.");
    if (off("emailCampaigns") && n(inUse.campaigns)) say("off_emailCampaigns", "emailCampaigns", plural(n(inUse.campaigns), "campaign is", "campaigns are") + " scheduled and won't send.");
    if (off("digital") && n(inUse.digitalProducts)) say("off_digital", "digital", plural(n(inUse.digitalProducts), "digital product is", "digital products are") + " on your shops. They can't be ordered while this is off.");
    if (off("ownGarments") && n(inUse.ownGarmentOrders)) say("off_ownGarments", "ownGarments", plural(n(inUse.ownGarmentOrders), "open order has", "open orders have") + " customer garments. Their lines keep their mark.");
    if (off("timeClock") && n(inUse.openTimeEntries)) say("off_timeClock", "timeClock", plural(n(inUse.openTimeEntries), "person is", "people are") + " still clocked in.");
    if (payments.net30 === false && L.payments.net30 && n(inUse.net30Unpaid)) warn("off_net30", "f:net30", plural(n(inUse.net30Unpaid), "Net 30 order is", "Net 30 orders are") + " unpaid. They keep their terms. Only new orders lose the choice.", false, "payments");
    const byType = obj(inUse.productsByType);
    if (settings.decoration && settings.decoration.types) {
      for (const t of L.decoration.types) if (!types.includes(t) && n(byType[t])) warn("off_type_" + t, "types", plural(n(byType[t]), "product is", "products are") + " " + typeLabel(t).toLowerCase() + ". They stay, shown as switched off.", false, "decoration");
    }
    return { settings, records, warnings };
  }

  // The record a phase B request sends, with a resource's machine filled in from the machines made before it.
  function resolveRecord(rec, created) {
    const r = clone(rec);
    if (r && r.kind === "resource" && r.machineCid && obj(created)[r.machineCid] != null) r.body.resource.machineId = Number(created[r.machineCid]);
    return r;
  }

  // ---- The review: "Was → Will be" ----
  const FIELD_LABELS = {
    features: FEATURE_LABELS, payments: { card: "Card", venmo: "Venmo", zelle: "Zelle", check: "Check", onDelivery: "Pay on pickup or delivery",
      onDeliveryLocalOnly: "Pay on pickup only on a local sale", giftCard: "Gift card at checkout", net30: "Net 30" },
    business: { name: "Business name", legalName: "Legal name", supportEmail: "Contact email", ownerEmail: "Your inbox", receiptsEmail: "Receipts inbox",
      mailingAddress: "Business postal address (checks are mailed here)", venmo: "Venmo username", zelle: "Zelle", phone: "Phone", paymentNote: "Payment note", tagline: "Tagline",
      footer: "Footer", poPrefix: "PO prefix", website: "Website" },
    locale: { timeZone: "Time zone", country: "Country" },
    salesTax: { ratePercent: "Tax rate (%)", jurisdiction: "Home state", taxMode: "Prices", states: "Other states" },
    accounting: { saleDate: "A sale counts when" }, email: { attachPdf: "Attach a PDF receipt", paymentReceived: "\"Payment received\" email", readyForPickup: "\"Ready for pickup\" email", shipped: "\"Shipped\" email" },
    rush: { rule: "Rush fee", taxable: "Rush fee is taxed" }, discountRules: { multiple: "More than one code per order" },
    giftCards: { sellOnline: "Sell gift cards online", amounts: "Gift card amounts", minCents: "Smallest custom amount", maxCents: "Largest custom amount" },
    terms: { defaultDays: "Days to pay", startsAt: "The days start at" },
    pricing: { cardPct: "Card fee (%)", cardFixed: "Card fee ($)", supplies: "Shop supplies per piece ($)", targetHourly: "Target per hour ($)", targetIncome: "Target per year ($)" },
    digital: { days: "Download days", downloads: "Downloads allowed", email: "Email the link", attach: "Attach the files", attachMb: "Attach up to (MB)" },
    capacity: { chunkMinutes: "Chunk (minutes)", typeMinutes: "Minutes per type", shipDays: "Ship days", blankLeadDays: "Blank lead days", defaultPeopleMinutes: "Handling per piece",
      defaultStitchesPerMinute: "Stitches per minute", planWeeks: "Plan ahead (weeks)" },
    decoration: { types: "Decoration types", pricing: "Prices" },
    shipFrom: { name: "Name", street1: "Street", city: "City", state: "State", zip: "ZIP", phone: "Phone", email: "Email" },
  };
  const show = (v, sec, k) => {
    if (v === true) return "On";
    if (v === false) return "Off";
    if (v === null || v === undefined || v === "") return "(none)";
    if (sec === "giftCards" && (k === "minCents" || k === "maxCents")) return "$" + centsToDollars(v);
    if (sec === "giftCards" && k === "amounts" && Array.isArray(v)) return v.map(c => "$" + centsToDollars(c)).join(", ");
    if (sec === "decoration" && k === "types" && Array.isArray(v)) return v.map(typeLabel).join(", ");
    if (sec === "salesTax" && k === "states" && Array.isArray(v)) return v.length ? v.map(x => x.state + " " + x.ratePercent + "%").join(", ") : "(none)";
    if (sec === "rush" && k === "rule") return v.mode === "off" ? "Off" : v.mode === "fixed" ? "$" + v.amount : v.mode === "percent" ? v.pct + "%" : v.mode === "greater" ? "$" + v.amount + " or " + v.pct + "%, whichever is more" : "Quoted per order";
    if (Array.isArray(v)) return v.join(", ");
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
  };
  // → { sections: [{ key, label, changed, rows: [{ key, label, was, willBe, changed, turns }] }], changed: [keys],
  //     settings: only what changes (what Apply sends), nothing: true when nothing changes }.
  function diff(live, payload) {
    const L = liveFull(live), s = obj(obj(payload).settings), sections = [], send = {};
    const order = ["decoration", "features", "shipFrom", "payments", "business", "locale", "salesTax", "accounting", "email", "pricing", "rush",
      "discountRules", "giftCards", "terms", "digital", "capacity"];
    for (const key of order.concat(Object.keys(s).filter(k => !order.includes(k)))) {
      if (!has(s, key)) continue;
      const next = obj(s[key]), was = key === "features" ? L.features : obj(L[key]);
      const rows = [];
      for (const k of Object.keys(next)) {
        const a = was[k], b = next[k];
        let changed = !same(a, b);
        if (key === "rush" && k === "rule") changed = !same(rushKey(a), rushKey(b));
        if (key === "salesTax" && k === "jurisdiction") changed = String(a || "").toUpperCase() !== String(b || "").toUpperCase();
        if (key === "salesTax" && k === "ratePercent") changed = Number(a) !== Number(b);
        // Prices: only the fields sent count (a role without costs.view sends no costs; the server keeps them).
        if (key === "decoration" && k === "pricing") changed = Object.keys(obj(b)).some(t => Object.keys(obj(b[t])).some(f => !same(obj(obj(a)[t])[f], b[t][f])));
        rows.push({ key: k, label: (FIELD_LABELS[key] || {})[k] || k, was: show(a, key, k), willBe: show(b, key, k), changed,
          turns: typeof b === "boolean" && changed ? (b ? "on" : "off") : "" });
      }
      const changed = rows.some(r => r.changed);
      sections.push({ key, label: SECTION_LABELS[key] || key, changed, rows });
      if (!changed) continue;
      if (key === "features") send.features = Object.fromEntries(rows.filter(r => r.changed).map(r => [r.key, next[r.key]]));
      else send[key] = clone(next);
    }
    // The ship-from address is saved only with Shipping switched on in the same request.
    if (send.shipFrom) { send.features = Object.assign({}, send.features, { shipping: true }); }
    if (send.features && send.features.shipping === true && s.shipFrom && !send.shipFrom) send.shipFrom = clone(s.shipFrom);
    const changedKeys = sections.filter(x => x.changed).map(x => x.key);
    return { sections, changed: changedKeys, settings: send, nothing: !changedKeys.length };
  }
  const rushKey = (r) => { r = obj(r); return r.mode === "off" ? { mode: "off" } : { mode: r.mode, amount: r.amount == null || r.amount === "" ? null : Number(r.amount), pct: r.pct == null || r.pct === "" ? null : Number(r.pct),
    estLow: r.estLow == null || r.estLow === "" ? null : Number(r.estLow), estHigh: r.estHigh == null || r.estHigh === "" ? null : Number(r.estHigh), label: r.label || "", note: r.note || "", payByDays: r.payByDays == null || r.payByDays === "" ? null : Number(r.payByDays) }; };

  // The live settings as a save of `settings` would leave them (each section as the server stores it, roughly).
  function liveAfter(live, settings) {
    const L = liveFull(live), s = obj(settings), out = clone(L);
    if (s.features) { for (const [k, v] of Object.entries(s.features)) out.features[k] = v; }
    if (s.shipFrom) out.shipFrom = { ...out.shipFrom, ...s.shipFrom };
    if (s.payments) out.payments = { ...s.payments };
    if (s.business) out.business = { ...s.business, venmo: String(s.business.venmo || "").replace(/^@/, "") };
    if (s.locale) out.locale = { ...out.locale, ...s.locale };
    if (s.salesTax) out.salesTax = { ...out.salesTax, ...s.salesTax, jurisdiction: String(s.salesTax.jurisdiction || "").toUpperCase() };
    for (const k of ["accounting", "email", "pricing", "discountRules", "giftCards", "terms", "digital"]) if (s[k]) out[k] = { ...out[k], ...s[k] };
    if (s.rush) out.rush = { rule: { ...s.rush.rule }, taxable: s.rush.taxable === true };
    if (s.decoration) {
      if (s.decoration.types) out.decoration.types = cleanTypes(s.decoration.types);
      if (s.decoration.pricing) for (const t of TYPE_KEYS) out.decoration.pricing[t] = { ...out.decoration.pricing[t], ...obj(s.decoration.pricing[t]) };
    }
    if (s.capacity) out.capacity = { ...out.capacity, ...s.capacity };
    return out;
  }

  const api = {
    VERSION: 1, OFF_NOTE, TYPES, TYPE_KEYS, QUESTIONS, QUESTION_GROUPS, DETAIL_PAGES, PRESETS, STARTER_SUPPLIES, RAIL_GROUPS,
    FEATURE_KEYS, FEATURE_LABELS, PAY_KEYS, SECTION_LABELS, FIELD_LABELS,
    checkTypes, typeLabel, liveFull, featureOn, effectiveFeatures, extrasParts, keysFor, startersFor,
    presetsFor, applyPreset, freshAnswers, startAnswers, answersFromSettings,
    questionsFor, detailPagesFor, stepList, findStep, progress, summary,
    buildPayload, resolveRecord, diff, liveAfter, dollarsToCents, centsToDollars,
  };
  root.__getStarted = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
