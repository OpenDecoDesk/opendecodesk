process.env.TZ = "America/Chicago";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 11, the Get started pages (Settings → Setup questions, public/admin-getstarted.js): the real admin.js, the real
// model (admin-getstarted-model.js) and the page in jsdom, every call answered by the real orders.js on sql.js (every
// migration applied), the role checks through permissions.js. Invented data only; the clock is fixed at 2026-11-16 09:00
// in the business time zone (America/Chicago), on the server and in the page. No outside service is called.
//   1. Loading: the head, a load that fails, the six types, Skip all on a new install.
//   2. Step 1: an empty pick is refused (nothing saved); the common setups under it follow the ticked types; a preset
//      fills the answers; Next saves the draft.
//   3. The steps down the side follow the answers (a question answered No drops its detail page, Yes adds it).
//   4. Back and Next keep the answers; the "turning this off" note; Not sure.
//   5. Save & exit, then the questions resume on the same screen with what was typed; the detail page checks.
//   6. Skip on a detail page: marked skipped, its section left out of the review and of Apply; Next un-skips.
//   7. The review: Was → Will be rows, "no change" sections, what will be added, the in-use warnings (gift cards with
//      money on them, discount codes in use), "Settings changed since you started".
//   8. Apply refused by the server: the section is marked, Fix this goes to its page, nothing at all is saved; a server
//      that can't be reached.
//   9. Apply, phase B with one record failing: Done says what wasn't added; Try again adds only that one; a re-run adds
//      nothing twice.
//  10. Done: Still to do from Setup status (or everything set up, or nothing when it can't be read), the links.
//  11. The read-only view (Manager): no Save, Skip or Apply, the fields locked, nothing sent.
//  12. Keyboard: focus moves to the question on each move (not on the first draw); Enter in the last field is Next.
//  13. The phone layout: one question per screen, the steps as a select that moves; back to grouped on a computer.
//  14. Someone else's draft: their name and date, Start over.
//  15. No inline event handlers anywhere on the pages.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

// A fixed clock, in node (the server) and in the page.
const NOW = Date.parse("2026-11-16T15:00:00.000Z");   // 09:00 in Chicago
const fixClock = (D) => { const F = class extends D { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } }; return F; };
global.Date = fixClock(Date);

// No outside service is ever called (Stripe, Shippo, Resend, Cloudflare): any fetch from the server code fails the test.
const outside = [];
global.fetch = async (url) => { outside.push(String(url)); throw new Error("unexpected outside call " + url); };
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/setupStatus.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role || 'admin'" }) + "\n" +
  "const copyVendorImage = async () => ({ ok: false });\n" +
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
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-454", TIME_ZONE: "America/Chicago" };
  const t0 = "2026-11-01T15:00:00.000Z";
  // What the review warns about when a feature is turned off: two gift cards with money on them, one discount code.
  d1._raw.exec(`INSERT INTO gift_cards (code, last4, initialCents, balanceCents, status, createdAt) VALUES ('GCEXAMPLE0001','0001',5000,5000,'active','${t0}'), ('GCEXAMPLE0002','0002',5000,2500,'active','${t0}');
    INSERT INTO discount_codes (code, kind, percentBps, maxUses, active, createdAt) VALUES ('SAVE10','percent',1000,100,1,'${t0}');`);

  globalThis.__role = "admin";
  const call = async (body) => {
    const waits = [];
    const res = await L.ordersApi({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const wizard = () => { const r = d1.q("SELECT value FROM global_settings WHERE key = 'setupWizard'")[0]; return r ? JSON.parse(r.value) : null; };
  const setting = (k) => { const r = d1.q("SELECT value FROM global_settings WHERE key = ?", k)[0]; return r ? JSON.parse(r.value) : null; };

  // The page in jsdom. `hook[action]` can answer a call in place of the server (a failure, a stand-in); `sent` holds
  // every body the page posted. matchMedia is ours: `phone` is the width, `mqFire()` the width crossing over.
  const files = { "/admin.js": read("public/admin.js"), "/admin-getstarted-model.js": read("public/admin-getstarted-model.js"), "/admin-getstarted.js": read("public/admin-getstarted.js") };
  class Loader extends ResourceLoader { fetch(url) { const p = new URL(url).pathname; return Promise.resolve(Buffer.from(files[p] || "")); } }
  const sent = [], hook = {};
  let phone = false;
  const mqListeners = [];
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(String(e && (e.stack || e.message) || e)));
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true,
    beforeParse(win) {
      win.Date = fixClock(win.Date);
      autoConfirm(win, () => true); win.open = () => null; win.scrollTo = () => {};
      win.matchMedia = (q) => {
        const isPhoneQ = /max-width:\s*760px/.test(q);
        return { media: q, get matches() { return isPhoneQ ? phone : false; }, addEventListener(t, f) { if (isPhoneQ) mqListeners.push(f); }, removeEventListener() {},
          addListener(f) { if (isPhoneQ) mqListeners.push(f); }, removeListener() {} };
      };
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
  w.showToast = (m, bad) => { toasts.push({ m: String(m), bad: !!bad }); };
  w.eval('adminKey = "cookie"; adminOrgs = []; ' + roles.asRole("admin", { name: "Pat Example", email: "pat@example.com" }));
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const text = (s) => ((q(s) || {}).textContent || "").replace(/\s+/g, " ").trim();
  const hash = () => w.location.hash;
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const sentOf = (action) => sent.filter(b => b.action === action);
  const railIds = () => qa("[data-gs-step]").map(b => b.dataset.gsStep);
  const open = async (h) => { w.location.hash = h; await w.eval("adminRoute()"); await wait(() => q("#gsQ") || /admin-empty/.test((q("#gsRoot") || {}).innerHTML || "")); await pause(30); };
  const pick = (name, value) => { const el = q(`input[name="${name}"][value="${value}"]`); el.checked = true; fire(el, "change"); return el; };
  const next = async () => { const was = hash(); q("#gsNext").click(); await wait(() => hash() !== was || text("#gsErr")); await pause(30); };
  // Every screen drawn is checked for inline handlers (onclick=… and the like): the admin's CSP has no 'unsafe-inline'.
  const inline = [];
  const noInline = () => { for (const el of qa("#app *")) for (const a of el.attributes) if (/^on/i.test(a.name)) inline.push(hash() + " " + el.tagName + " " + a.name); };

  // ======================================================================================================
  console.log("=== 1. Loading ===");
  {
    hook.getSetupWizard = () => reply(500, { status: "error", message: "The database is busy. Try again in a moment." });
    await open("#getstarted");
    ok("a failed load says why, in place of the questions", /The database is busy/.test(text("#gsRoot")) && !q("#gsQ"));
    delete hook.getSetupWizard;
    sent.length = 0;
    await open("#getstarted");
    ok("the page head reads Set up OpenDecoDesk for your shop, under Settings → Setup questions", /Set up OpenDecoDesk for your shop/.test(text("#app h1")) && /Settings/.test(text("#app")) && /Setup questions/.test(text("#app")));
    ok("the tab's title names Setup questions", /Setup questions/.test(d.title));
    ok("the first screen asks What do you make?", text("#gsQ") === "What do you make?");
    ok("…with the six kinds of decoration as tick boxes", qa('input[name="gsType"]').length === 6 && qa('input[name="gsType"]').every(x => x.type === "checkbox"));
    ok("…a new install starts with Embroidery and DTF ticked", qa('input[name="gsType"]:checked').map(x => x.value).join() === "embroidery,dtf");
    ok("a new install offers Skip — I'll set things up myself", !!q("#gsSkipAll") && /Skip — I'll set things up myself/.test(text("#gsSkipAll")));
    ok("the first screen has no Back", !q("#gsBack"));
    ok("the progress bar says Step 1 of 4", /^Step 1 of 4/.test(text("#gsStepLine")) && q('.wiz-progress[role="progressbar"]').getAttribute("aria-valuenow") === "0");
    ok("Save & exit is offered to someone who can change Global settings", !!q("#gsExit"));
    ok("the steps down the side are grouped 1 What you make, 2 How you work, 3 The details, 4 Review & apply",
      qa(".wiz-group").map(g => g.textContent.trim()).join("|") === "1 · What you make|2 · How you work|3 · The details|4 · Review & apply");
    ok("the current step is marked for screen readers (aria-current)", q('[data-gs-step="types"]').getAttribute("aria-current") === "step");
    ok("the first draw does not move the focus to the question", d.activeElement !== q("#gsQ"));
    ok("opening the page only reads: no draft is saved yet", sentOf("saveSetupWizard").length === 0 && wizard() === null);
    noInline();
  }

  // ======================================================================================================
  console.log("=== 2. Step 1: what you make, and the common setups ===");
  {
    const presetIds = () => qa('input[name="gsPreset"]').map(x => x.value).filter(Boolean).join();
    ok("the common setups for Embroidery and DTF: home embroidery, DTF and screen print, school stores, contract", presetIds() === "home-embroidery,dtf-screenprint,school-stores,contract");
    ok("…with No, I'll answer each question picked until one is chosen", q('input[name="gsPreset"][value=""]').checked);
    ok("…each with its blurb", /One person, embroidery, orders online and at pickup/.test(text("#gsPresetBox")));
    for (const x of qa('input[name="gsType"]')) { x.checked = false; fire(x, "change"); }
    ok("nothing ticked: only the contract decorator setup fits", presetIds() === "contract");
    sent.length = 0;
    await next();
    ok("an empty pick is refused: Tick at least one decoration type", text("#gsErr") === "Tick at least one decoration type.");
    ok("…the page stays on Step 1 and nothing is saved", hash() === "#getstarted" && text("#gsQ") === "What do you make?" && sentOf("saveSetupWizard").length === 0 && wizard() === null);
    pick("gsType", "screenprint");
    ok("Screen print ticked: the DTF and screen print shop and contract, not home embroidery", presetIds() === "dtf-screenprint,contract");
    q('input[name="gsType"][value="screenprint"]').checked = false;
    pick("gsType", "vinyl");
    ok("Vinyl ticked: school stores, craft and online seller, contract", presetIds() === "school-stores,craft-online,contract");
    q('input[name="gsType"][value="vinyl"]').checked = false;
    pick("gsType", "embroidery");
    ok("Embroidery ticked: home embroidery, school stores, contract", presetIds() === "home-embroidery,school-stores,contract");
    pick("gsPreset", "home-embroidery");
    const focusBefore = d.activeElement;
    await next();
    ok("Save & continue moves to the first questions (online shop and downloads)", hash() === "#getstarted/f:storefront,digital");
    ok("…and the error is gone", !text("#gsErr"));
    ok("keyboard: after a move the focus is on the new question's heading", d.activeElement === q("#gsQ") && d.activeElement !== focusBefore && q("#gsQ").getAttribute("tabindex") === "-1");
    const st = wizard();
    ok("the draft is saved with the step, the preset and Embroidery only", st && st.step === "f:storefront,digital" && st.preset === "home-embroidery" && st.answers.types.join() === "embroidery");
    ok("…the preset filled the answers (gift cards and campaigns no, customer garments yes, pickup only without a Shippo key)",
      st.answers.f.giftCards === false && st.answers.f.emailCampaigns === false && st.answers.f.ownGarments === true && st.answers.f.shipping === "pickup");
    ok("…and its detail answers (a first machine, Machine A)", JSON.stringify(st.answers.d.machines.machines.map(m => m.name)) === '["Machine A"]');
    ok("…and records who started it", st.startedBy === "pat@example.com" && st.startedAt === "2026-11-16T15:00:00.000Z");
    ok("Step 1 is marked as seen in the side list", /\(seen\)/.test(q('[data-gs-step="types"]').textContent) && q('[data-gs-step="types"]').classList.contains("wiz-done"));
    ok("the progress bar says Step 2 of 4 · Question 1", /^Step 2 of 4 · Question 1 of \d+$/.test(text("#gsStepLine")));
    noInline();
  }

  // ======================================================================================================
  console.log("=== 3. The side list follows the answers ===");
  {
    ok("the preset's answers give the detail pages: Cloudflare (none connected), business, payments, sales tax, email, site keys, prices, machines, supplies, books, fees, extras, team, first shop",
      railIds().filter(x => x.startsWith("d:")).join() === "d:cloudflare,d:business,d:payments,d:salesTax,d:email,d:sitekeys,d:pricing:embroidery,d:machines,d:supplies,d:books,d:fees,d:extras,d:team,d:firstShop");
    ok("…no capacity page while scheduling is answered No, and no shipping page with pickup only", !railIds().includes("d:capacity") && !railIds().includes("d:shipping"));
    ok("…the details not yet seen are marked to do, not done", !q('[data-gs-step="d:cloudflare"]').classList.contains("wiz-done") && q('[data-gs-step="d:business"]').classList.contains("wiz-todo"));
    q('[data-gs-step="f:bookkeeping"]').click();
    await wait(() => hash() === "#getstarted/f:bookkeeping");
    ok("a side step moves straight to its screen", hash() === "#getstarted/f:bookkeeping" && /keep your books here/.test(text("#gsQ")));
    pick("gsQ-bookkeeping", "no");
    await next();
    ok("bookkeeping answered No: Your books leaves the side list", !railIds().includes("d:books"));
    ok("…and the answer is saved with the move", wizard().answers.f.bookkeeping === false);
    await open("#getstarted/f:scheduling,supplies,timeClock");
    pick("gsQ-scheduling", "yes");
    await next();
    ok("scheduling answered Yes: Hours and capacity joins the side list", railIds().includes("d:capacity") && /Hours and capacity/.test(text('[data-gs-step="d:capacity"]')));
    ok("…and a question screen's side label is its short questions", text('[data-gs-step="f:scheduling,supplies,timeClock"]').includes("Capacity, Supplies, Time clock"));
    await open("#getstarted/f:bookkeeping");
    pick("gsQ-bookkeeping", "yes");
    await next();
    ok("bookkeeping back to Yes: Your books is back", railIds().includes("d:books"));
    noInline();
  }

  // ======================================================================================================
  console.log("=== 4. Back and Next keep the answers ===");
  {
    await open("#getstarted/f:quotes,discounts,giftCards");
    ok("three questions on one screen on a computer, under How you work", qa("fieldset[data-q]").length === 3 && text(".wiz-kicker") === "How you work" && text("#gsQ") === "How you work");
    ok("each question says what changes, and has Not sure — leave it as it is", qa("fieldset[data-q]").every(f => /What changes:/.test(f.textContent) && f.querySelector('input[value="unsure"]')));
    const note = q('[data-off-note="discounts"]');
    ok("the turning-off note is there for a feature that is on now, hidden while the answer is Yes", !!note && note.hidden);
    pick("gsQ-discounts", "no");
    ok("answering No shows it: turning this off hides it, nothing is deleted", !note.hidden && /Nothing is deleted/.test(note.textContent));
    pick("gsQ-quotes", "unsure");
    await next();
    ok("Next moves on", hash() !== "#getstarted/f:quotes,discounts,giftCards");
    ok("…the answers are saved: discounts No, quotes Not sure", wizard().answers.f.discounts === false && wizard().answers.f.quotes === "unsure");
    q("#gsBack").click();
    await wait(() => hash() === "#getstarted/f:quotes,discounts,giftCards");
    ok("Back returns to the screen before", hash() === "#getstarted/f:quotes,discounts,giftCards");
    ok("…with No still picked for discounts, Not sure for quotes and No for gift cards",
      q('input[name="gsQ-discounts"][value="no"]').checked && q('input[name="gsQ-quotes"][value="unsure"]').checked && q('input[name="gsQ-giftCards"][value="no"]').checked);
    ok("…and the note still showing", !q('[data-off-note="discounts"]').hidden);
    pick("gsQ-quotes", "yes");
    await next();
    noInline();
  }

  // ======================================================================================================
  console.log("=== 5. Save & exit, and resume ===");
  {
    await open("#getstarted/d:business");
    ok("the business page", /Where is your business/.test(text("#gsQ")) && !!q("#gsBizName"));
    ok("…says what it does, with a link to the full settings", /What this does:/.test(text(".wiz-help")) && q('.wiz-help a[href="#settings/business"]'));
    q("#gsBizName").value = "Example Club";
    q("#gsBizSupport").value = "not an email";
    await next();
    ok("a contact email that isn't one is refused on the page", text("#gsErr") === "That doesn't look like an email address: the contact email." && hash() === "#getstarted/d:business");
    q("#gsBizSupport").value = "pat@example.com";
    q("#gsTz").value = "Mars/Olympus";
    await next();
    ok("a time zone the site doesn't know is refused", /isn't a time zone this site knows/.test(text("#gsErr")) && hash() === "#getstarted/d:business");
    q("#gsTz").value = "America/Chicago";
    sent.length = 0; toasts.length = 0;
    q("#gsExit").click();
    await wait(() => hash() === "#home");
    ok("Save & exit goes Home, saying where it picks up", hash() === "#home" && toasts.some(t => t.m === "Saved. Settings → Setup questions picks up here." && !t.bad));
    const st = wizard();
    ok("…the step and what was typed are saved, unchecked", st.step === "d:business" && st.answers.d.business.business.name === "Example Club" && st.answers.d.business.locale.timeZone === "America/Chicago");
    ok("…nothing was applied", !st.appliedAt && !setting("business"));
    await open("#getstarted");
    ok("opening Setup questions again resumes on the same screen", hash() === "#getstarted/d:business" && /Where is your business/.test(text("#gsQ")));
    ok("…with what was typed", q("#gsBizName").value === "Example Club" && q("#gsBizSupport").value === "pat@example.com" && q("#gsTz").value === "America/Chicago");
    ok("…and no Skip all once questions were started", !q("#gsSkipAll"));
    ok("a detail page offers Skip for now", !!q("#gsSkip") && /Skip for now/.test(text("#gsSkip")));
    // Keyboard: Enter in a field that isn't the last stays; Enter in the last one is Next.
    q("#gsBizName").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await pause(60);
    ok("Enter in the first field does not move on", hash() === "#getstarted/d:business");
    q("#gsTz").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await wait(() => hash() !== "#getstarted/d:business");
    ok("Enter in the last field is Save & continue", hash() === "#getstarted/d:payments");
    ok("…and the focus moved to the new heading", d.activeElement === q("#gsQ"));
    noInline();
  }

  // ======================================================================================================
  console.log("=== 6. Skip on a detail page ===");
  {
    ok("the payments page shows the Venmo box the preset ticked", hash() === "#getstarted/d:payments" && !q('[data-pay-field="venmo"]').hidden);
    q("#gsBizVenmo").value = "@exampleclub";
    await next();
    ok("payments done: on to sales tax", hash() === "#getstarted/d:salesTax");
    pick("gsTaxCollect", "yes");
    ok("I collect sales tax shows the rate and state", !q("#gsTaxFields").hidden);
    q("#gsTaxRate").value = "7"; q("#gsTaxState").value = "oh";
    q("#gsSkip").click();
    await wait(() => hash() !== "#getstarted/d:salesTax");
    ok("Skip for now moves to the next page", hash() === "#getstarted/d:email");
    ok("…the page is noted as skipped in the draft", wizard().skipped.includes("d:salesTax"));
    ok("…and marked skipped in the side list", /\(skipped\)/.test(q('[data-gs-step="d:salesTax"]').textContent) && q('[data-gs-step="d:salesTax"]').classList.contains("wiz-warn"));
    q("#gsSkip").click();
    await wait(() => hash() === "#getstarted/d:sitekeys");
    ok("the email page skipped too", wizard().skipped.includes("d:email"));
    q("#gsBack").click();
    await wait(() => hash() === "#getstarted/d:email");
    await next();
    ok("coming back and pressing Save & continue un-skips it", hash() === "#getstarted/d:sitekeys" && !wizard().skipped.includes("d:email") && wizard().skipped.includes("d:salesTax"));
    ok("the site keys page has its two panels, each asking for Cloudflare first", !!q('.gs-key[data-service="turnstile"]') && !!q('.gs-key[data-service="r2"]') && /Connect Cloudflare/.test(text('.gs-key[data-service="r2"]')));
    await next();
    ok("the embroidery prices page", hash() === "#getstarted/d:pricing:embroidery" && /How do you price embroidery/.test(text("#gsQ")));
    await next();
    ok("the machines page, with Machine A from the preset", hash() === "#getstarted/d:machines" && qa("[data-mrow]").length === 1 && q('[data-m="name"]').value === "Machine A");
    for (const typed of ["0", "51"]) {
      q('[data-m="heads"]').value = typed;
      await next();
      ok(`Heads typed as ${typed} is refused and the page stays`, hash() === "#getstarted/d:machines" && /Machine A: heads is a whole number from 1 to 50\./.test(text("#gsErr")));
    }
    q('[data-m="heads"]').value = "";
    await next();
    ok("…Heads left empty is 1", hash() !== "#getstarted/d:machines" && wizard().answers.d.machines.machines[0].heads === 1);
    q("#gsBack").click();
    await wait(() => hash() === "#getstarted/d:machines");
    await next();
    ok("the capacity page", hash() === "#getstarted/d:capacity");
    q("#gsSkip").click();
    await wait(() => hash() === "#getstarted/d:supplies");
    ok("the supplies page lists the embroidery starters, the preset's four ticked", ["backing", "bobbins", "needles", "thread"].every(id => q(`input[name="gsSupply"][value="${id}"]`).checked));
    await next();
    ok("the books page", hash() === "#getstarted/d:books");
    await next();
    ok("the fees page", hash() === "#getstarted/d:fees");
    q("#gsFeePct").value = "2.9"; q("#gsFeeFixed").value = "25"; q("#gsFeeSupplies").value = "0.25";
    await next();
    ok("the extras page has the customer garments waiver line (and nothing for the switches answered No)", hash() === "#getstarted/d:extras" && !!q("#gsWaiver") && !q("#gsGiftAmounts") && !q("#gsDiscMultiple"));
    await next();
    ok("the team page can't be skipped (it only explains)", hash() === "#getstarted/d:team" && !q("#gsSkip"));
    await next();
    ok("the first shop page", hash() === "#getstarted/d:firstShop" && /Make your first shop/.test(text(".wiz-body")));
    await next();
    noInline();
  }

  // ======================================================================================================
  console.log("=== 7. The review ===");
  const reviewReady = () => q("#gsApply") || /Fix these first|Nothing to change/.test(text("#gsReview"));
  {
    await wait(reviewReady);
    ok("the review page", hash() === "#getstarted/review" && text("#gsQ") === "Review and apply" && /Nothing is saved until you apply it/.test(text(".wiz-help")));
    ok("the review has no Save & continue of its own", !q("#gsNext"));
    const sec = (k) => q(`details[data-section="${k}"]`);
    const rows = (k) => [...sec(k).querySelectorAll("tbody tr")].map(tr => [...tr.cells].map(c => c.textContent.replace(/\s+/g, " ").trim()));
    ok("the skipped sales tax page sends nothing: no Sales tax section", !sec("salesTax"));
    ok("the skipped capacity page sends nothing: no Scheduling section", !sec("capacity"));
    ok("each changed section is open, with Setting / Was / Will be columns", sec("business").open && [...sec("business").querySelectorAll("thead th")].map(t => t.textContent).join() === "Setting,Was,Will be");
    ok("Business profile: Business name was (none), will be Example Club", rows("business").some(r => r.join("|") === "Business name|(none)|Example Club"));
    ok("…Venmo username without its @", rows("business").some(r => r.join("|") === "Venmo username|(none)|exampleclub"));
    ok("Features: Gift cards On → Off (turns off)", rows("features").some(r => r.join("|") === "Gift cards|On|Off (turns off)"));
    ok("…Discount codes On → Off (turns off)", rows("features").some(r => r.join("|") === "Discount codes|On|Off (turns off)"));
    ok("…a row that doesn't change is greyed out", [...sec("features").querySelectorAll("tbody tr")].some(tr => tr.classList.contains("gs-same") && /Online shop/.test(tr.textContent)));
    ok("Pricing: Card fee ($) will be 25", rows("pricing").some(r => r[0] === "Card fee ($)" && r[2] === "25"));
    ok("Decoration types: Embroidery, DTF transfers → Embroidery", rows("decoration").some(r => r.join("|") === "Decoration types|Embroidery, DTF transfers|Embroidery"));
    ok("…the prices are one row per price that changes, in words: Prices · Embroidery · Price by stitch count Off → On", rows("decoration").some(r => r.join("|") === "Prices · Embroidery · Price by stitch count|Off|On (turns on)"));
    ok("a section with nothing to change says so and stays closed (Email)", /Email — no change/.test(sec("email").querySelector("summary").textContent) && !sec("email").open && !sec("email").classList.contains("gs-refused"))
    const good = text("#gsReview .wiz-note");
    ok("in use: 2 gift cards still hold $75.00, under Good to know", /Good to know:/.test(good) && /2 gift cards still hold \$75\.00/.test(good));
    ok("in use: 1 discount code is still active", /1 discount code is still active\. They won't work while this is off\./.test(good));
    ok("…each with the turning-off note (nothing is deleted)", (good.match(/Nothing is deleted/g) || []).length >= 2);
    // On a computer the questions are grouped ("f:a,b,c"), so a warning about one question ("f:giftCards") links to the
    // screen that holds it, the way the side list names it.
    const fixOf = (re) => { const li = [...qa("#gsReview .wiz-note li")].find(x => re.test(x.textContent)); return li && li.querySelector("a[data-gs-go]"); };
    const gcFix = fixOf(/gift cards still hold/), dcFix = fixOf(/discount code is still active/);
    ok("…each in-use warning has a Fix this link to the grouped questions screen that holds it", !!gcFix && !!dcFix &&
      [gcFix, dcFix].every(a => /^f:.+,/.test(a.dataset.gsGo) && a.getAttribute("href") === "#getstarted/" + a.dataset.gsGo && /^Fix this/.test(a.textContent) && !!q(`[data-gs-step="${a.dataset.gsGo}"]`)) &&
      gcFix.dataset.gsGo.slice(2).split(",").includes("giftCards") && dcFix.dataset.gsGo.slice(2).split(",").includes("discounts"));
    ok("in use warnings don't stop Apply", !!q("#gsApply") && !q("#gsApply").disabled);
    const added = [...qa("#gsReview details")].find(x => /Will be added/.test(x.querySelector("summary").textContent));
    ok("Will be added: Machine A and the four supplies", !!added && ["Machine: Machine A", "Supply: Backing", "Supply: Bobbins", "Supply: Needles", "Supply: Thread"].every(s => added.textContent.includes(s)));
    ok("…no warning that settings changed while nothing did", !/Settings changed since you started/.test(text("#gsReview")));
    await call({ action: "updateBusinessProfile", business: { tagline: "Stitched with care" } });
    q('[data-gs-step="review"]').click();
    await wait(() => /Settings changed since you started/.test(text("#gsReview")));
    ok("a setting changed by someone else meanwhile: Settings changed since you started", /Settings changed since you started\. Check the review again\./.test(text("#gsReview")));
    ok("…and the business section keeps their tagline as it is", rows("business").some(r => r.join("|") === "Tagline|Stitched with care|Stitched with care"));
    noInline();
  }

  // ======================================================================================================
  console.log("=== 8. Apply refused ===");
  const auditCount = (a) => d1.q("SELECT count(*) AS n FROM audit_log WHERE action = ?", a)[0].n;
  {
    await wait(reviewReady);
    // A server that can't be reached first: nothing saved, said in plain words.
    hook.saveGlobalSettingsAll = () => { throw new TypeError("Failed to fetch"); };
    q("#gsApply").click();
    await wait(() => /Couldn't reach the server/.test(text("#gsApplyMsg")));
    ok("a server that can't be reached: Nothing was saved. Couldn't reach the server. Try again.", text("#gsApplyMsg") === "Nothing was saved. Couldn't reach the server. Try again.");
    ok("…no section is marked, nothing is applied", !q("details.gs-refused") && !wizard().appliedAt);
    delete hook.saveGlobalSettingsAll;
    await wait(reviewReady);
    sent.length = 0;
    const featuresBefore = JSON.stringify(setting("features")), businessBefore = JSON.stringify(setting("business"));
    q("#gsApply").click();
    ok("Apply says Applying… while it works", q("#gsApply").disabled && q("#gsApply").textContent === "Applying…");
    await wait(() => /Pricing/.test(text("#gsApplyMsg")));
    ok("the server refuses the card fee: Nothing was saved. Pricing: A pricing setting is out of range.", text("#gsApplyMsg") === "Nothing was saved. Pricing: A pricing setting is out of range.");
    const apply = sentOf("saveGlobalSettingsAll");
    ok("Apply sent ONE saveGlobalSettingsAll with the changed sections and the setup answers", apply.length === 1 && !!apply[0].settings.setupWizard && apply[0].settings.setupWizard.preset === "home-embroidery" &&
      !!apply[0].settings.features && !!apply[0].settings.business && !!apply[0].settings.pricing);
    ok("…without the skipped sections (sales tax, scheduling)", !("salesTax" in apply[0].settings) && !("capacity" in apply[0].settings));
    ok("…and nothing that didn't change (email)", !("email" in apply[0].settings));
    const refused = q("details.gs-refused");
    ok("the Pricing section is marked, open, with the reason", !!refused && refused.dataset.section === "pricing" && refused.open && /A pricing setting is out of range/.test(refused.textContent));
    ok("…only that section", qa("details.gs-refused").length === 1);
    ok("…with Fix this going to the fees page", !!refused && !!refused.querySelector('a[data-gs-go="d:fees"]') && /Fix this/.test(refused.querySelector('a[data-gs-go="d:fees"]').textContent));
    ok("nothing at all was saved: features, business, the applied mark, the audit", JSON.stringify(setting("features")) === featuresBefore && JSON.stringify(setting("business")) === businessBefore &&
      !wizard().appliedAt && auditCount("settings.setup_wizard_applied") === 0);
    ok("…and no machine or supply was added", sentOf("saveMachine").length === 0 && sentOf("saveSupply").length === 0 && d1.q("SELECT count(*) AS n FROM machines")[0].n === 0);
    ok("Apply is offered again", !!q("#gsApply") && !q("#gsApply").disabled && q("#gsApply").textContent === "Apply these settings");
    refused.querySelector('a[data-gs-go="d:fees"]').click();
    await wait(() => hash() === "#getstarted/d:fees");
    ok("Fix this opens the fees page, with the 25 still typed", hash() === "#getstarted/d:fees" && q("#gsFeeFixed").value === "25");
    q("#gsFeeFixed").value = "0.30";
    const sel = q(".wiz-rail-pick"); sel.value = "review"; fire(sel, "change");
    await wait(() => hash() === "#getstarted/review");
    await wait(reviewReady);
    ok("…and the side list's select goes back to the review", hash() === "#getstarted/review" && !!q("#gsApply"));
  }
  // ======================================================================================================
  console.log("=== 9. Apply, and phase B with one record failing ===");
  {
    sent.length = 0;
    let threadTries = 0;
    hook.saveSupply = (b) => (b.supply && b.supply.name === "Thread" && threadTries++ === 0 ? reply(500, { status: "error", message: "The supply list is busy. Try again." }) : null);
    q("#gsApply").click();
    await wait(() => hash() === "#getstarted/done", 800);
    await wait(() => !/Checking what's still to do/.test(text("#gsStillToDo")));
    ok("Apply ends on Done: You're set up, already live", hash() === "#getstarted/done" && text("#gsQ") === "You're set up" && /Your settings are saved and already live/.test(text(".wiz-body")));
    ok("…the settings were saved: business, features, pricing", setting("business").name === "Example Club" && setting("features").giftCards === false && setting("features").discounts === false);
    ok("…the skipped sales tax page changed nothing", !setting("salesTax") || !(setting("salesTax").rateBps > 0));
    ok("…the applied mark and its audit, in the same save", !!wizard().appliedAt && wizard().appliedBy === "pat@example.com" && auditCount("settings.setup_wizard_applied") === 1);
    ok("Done lists what changed", /Changed: .*Features.*Business profile.*Pricing/.test(text(".wiz-body")));
    ok("…what was added: Machine A, Backing, Bobbins, Needles", /Added: Machine A, Backing, Bobbins, Needles\./.test(text(".wiz-body")));
    ok("…and what wasn't, with the server's reason: Not added: Thread", /Settings are saved\. Not added: Thread\. The supply list is busy\. Try again\./.test(text(".wiz-body .wiz-warn")));
    ok("…with Try again", !!q("#gsRetry"));
    const created = () => Object.keys(wizard().created || {}).sort().join();
    ok("the records made are noted in created, the failed one not", created() === "m1,s:backing,s:bobbins,s:needles");
    ok("after Apply, the draft saves send only the step and created (the answers stay as applied)", sentOf("saveSetupWizard").length > 0 && sentOf("saveSetupWizard").every(b => !("answers" in b.state) && !("preset" in b.state)));
    sent.length = 0;
    q("#gsRetry").click();
    await wait(() => !q("#gsRetry"));
    await pause(60);
    ok("Try again adds only the one that failed", sentOf("saveSupply").length === 1 && sentOf("saveSupply")[0].supply.name === "Thread" && sentOf("saveMachine").length === 0);
    ok("…Done now says Thread was added, with no warning left", /Added: .*Thread/.test(text(".wiz-body")) && !q(".wiz-body .wiz-warn"));
    ok("…created holds it too", created() === "m1,s:backing,s:bobbins,s:needles,s:thread");
    const supplies = d1.q("SELECT name, count(*) AS n FROM supplies GROUP BY name").map(r => r.name + "×" + r.n).sort().join();
    ok("each supply exists once: Backing, Bobbins, Needles, Thread", supplies === "Backing×1,Bobbins×1,Needles×1,Thread×1");
    ok("Machine A exists once", d1.q("SELECT count(*) AS n FROM machines WHERE name = 'Machine A'")[0].n === 1);
    delete hook.saveSupply;
    noInline();
  }

  // ======================================================================================================
  console.log("=== 10. Done ===");
  {
    ok("Done has no Back, Save & exit or Next", !q("#gsBack") && !q("#gsExit") && !q("#gsNext"));
    ok("Done joins the side list once applied", railIds().includes("done"));
    const rowsNeeded = qa("#gsStillToDo .setup-row");
    ok("Still to do, from Setup status: only the things not ready that aren't optional", /^Still to do/.test(text("#gsStillToDo")) && rowsNeeded.length > 0 &&
      rowsNeeded.every(r => r.dataset.ready === "0" && r.dataset.level !== "optional") && /\d+ things? still needs? setting up/.test(text("#gsStillToDo")));
    ok("…without Setup status's own heading", !q("#gsStillToDo h2"));
    ok("Make your first shop (the online shop is on, no shop yet), Add your team and Go to Home",
      !!q('.wiz-actions a[href="#wizard/new"]') && /Make your first shop/.test(text('.wiz-actions a[href="#wizard/new"]')) && !!q('.wiz-actions a[href="#users"]') && !!q('.wiz-actions a[href="#home"]'));
    hook.getSetupStatus = () => reply(200, { status: "ok", items: [{ key: "stripe", label: "Card payments", level: "required", ready: true }, { key: "x", label: "Extra", level: "optional", ready: false }] });
    q('[data-gs-step="done"]').click();
    await wait(() => /Everything required is set up/.test(text("#gsStillToDo")));
    ok("everything required ready (an optional one left): Everything required is set up.", text("#gsStillToDo") === "Everything required is set up.");
    ok("moving to Done after Apply isn't refused as a changed answer", !toasts.some(t => t.bad && /Couldn't save your answers/.test(t.m)));
    hook.getSetupStatus = () => reply(500, { status: "error", message: "busy" });
    q('[data-gs-step="done"]').click();
    await pause(80); await wait(() => !/Checking what's still to do/.test(text("#gsStillToDo")));
    ok("Setup status can't be read: the box is left empty, no error shown", text("#gsStillToDo") === "" && hash() === "#getstarted/done");
    delete hook.getSetupStatus;
  }

  // ======================================================================================================
  console.log("=== 11. Running the questions again ===");
  {
    sent.length = 0;
    await open("#getstarted");
    ok("a re-run starts on What do you make? with the live types (Embroidery only)", text("#gsQ") === "What do you make?" && qa('input[name="gsType"]:checked').map(x => x.value).join() === "embroidery");
    ok("…no Skip all on a re-run", !q("#gsSkipAll"));
    ok("…the last preset is kept", q('input[name="gsPreset"][value="home-embroidery"]').checked);
    const sel = q(".wiz-rail-pick"); sel.value = "review"; fire(sel, "change");
    await wait(() => hash() === "#getstarted/review"); await wait(reviewReady);
    ok("the first move starts a new draft (restart), keeping created", sentOf("saveSetupWizard")[0].restart === true && !wizard().appliedAt && !!wizard().lastAppliedAt && Object.keys(wizard().created).length === 5);
    ok("its review adds nothing again: no Will be added", !/Will be added/.test(text("#gsReview")));
    ok("…the in-use warnings are gone (gift cards are already off)", !/still hold/.test(text("#gsReview")));
  }

  // ======================================================================================================
  console.log("=== 12. Read only (Manager) ===");
  {
    globalThis.__role = "manager";
    w.eval(roles.asRole("manager", { name: "Max Example", email: "max@example.com" }));
    sent.length = 0;
    await open("#getstarted/types");
    ok("a Manager sees the questions, with a note that only someone who can change Global settings can save", text("#gsQ") === "What do you make?" && /Only someone who can change Global settings can save or apply them/.test(text(".wiz-screen")));
    ok("…no Save & exit and no Skip all", !q("#gsExit") && !q("#gsSkipAll"));
    ok("…the button says Next, not Save & continue", q("#gsNext").textContent.trim() === "Next");
    ok("…the tick boxes are locked", qa(".wiz-body input").length > 0 && qa(".wiz-body input").every(x => x.disabled));
    await next();
    ok("Next moves on without saving anything", /^#getstarted\/f:/.test(hash()) && sentOf("saveSetupWizard").length === 0);
    await open("#getstarted/d:business");
    ok("a detail page has no Skip for now, its fields locked", !q("#gsSkip") && q("#gsBizName").disabled);
    await open("#getstarted/d:payments");
    ok("a key panel says only an admin can set keys", /Only an admin can set keys/.test(text('.gs-key[data-service="stripe"]')) && !q('.gs-key[data-service="stripe"] [data-key-save]'));
    await open("#getstarted/review");
    await wait(() => !/Checking your settings/.test(text("#gsReview")));
    ok("the review is shown, without Apply", !!q("#gsReview details") && !q("#gsApply"));
    ok("…and a Manager never saved a draft", sentOf("saveSetupWizard").length === 0 && sentOf("saveGlobalSettingsAll").length === 0);
    globalThis.__role = "admin";
    w.eval(roles.asRole("admin", { name: "Pat Example", email: "pat@example.com" }));
  }

  // ======================================================================================================
  console.log("=== 13. The phone layout ===");
  {
    await open("#getstarted/f:quotes,discounts,giftCards");
    ok("on a computer: three questions on the screen", qa("fieldset[data-q]").length === 3);
    phone = true; for (const f of mqListeners) f();
    await wait(() => hash() === "#getstarted/f:quotes");
    ok("narrowed to a phone: one question per screen, the one that was first", hash() === "#getstarted/f:quotes" && qa("fieldset[data-q]").length === 1);
    ok("…the question is the heading, its legend kept for screen readers", /price quotes/.test(text("#gsQ")) && q("fieldset[data-q] legend").classList.contains("sr-only"));
    const sel = q(".wiz-rail-pick");
    const opts = [...sel.options];
    ok("the steps are a select labelled Go to a screen, one option per step", sel.getAttribute("aria-label") === "Go to a screen" && opts.length === qa("[data-gs-step]").length);
    ok("…each option says where it is: n of all, and its name", opts.every((o, i) => o.textContent.startsWith((i + 1) + " of " + opts.length + ": ")) && sel.value === "f:quotes" && /Quotes$/.test(opts[sel.selectedIndex].textContent));
    ok("…every question has its own step", ["f:discounts", "f:giftCards", "f:net30", "f:rush"].every(id => opts.some(o => o.value === id)));
    ok("the progress counts the question itself", /^Step 2 of 4 · Question \d+ of \d+$/.test(text("#gsStepLine")));
    sel.value = "f:giftCards"; fire(sel, "change");
    await wait(() => hash() === "#getstarted/f:giftCards");
    ok("picking a step in the select goes there", hash() === "#getstarted/f:giftCards" && /gift cards/.test(text("#gsQ")));
    phone = false; for (const f of mqListeners) f();
    await wait(() => hash() === "#getstarted/f:quotes,discounts,giftCards");
    ok("wide again: back to the grouped screen holding that question", hash() === "#getstarted/f:quotes,discounts,giftCards" && qa("fieldset[data-q]").length === 3);
    noInline();
  }

  // ======================================================================================================
  console.log("=== 14. Someone else's draft ===");
  {
    const st = wizard();
    d1.q("UPDATE global_settings SET value = ? WHERE key = 'setupWizard'", JSON.stringify(Object.assign({}, st, { startedBy: "sam@example.com", startedAt: "2026-11-10T15:00:00.000Z", appliedAt: null })));
    await open("#getstarted/types");
    ok("a draft someone else started says who and when, with start over", /sam@example\.com started these questions on Nov 10\. Continue their answers, or start over\./.test(text(".wiz-body .wiz-warn")) && !!q("#gsStartOver"));
    autoConfirm(w, () => false);
    sent.length = 0;
    q("#gsStartOver").click();
    await pause(120);
    ok("start over, then Cancel: nothing changes", sentOf("saveSetupWizard").length === 0 && wizard().startedBy === "sam@example.com");
    let asked = "";
    autoConfirm(w, (m) => { asked = m; return true; });
    q("#gsStartOver").click();
    await wait(() => sentOf("saveSetupWizard").length > 0);
    await pause(60);
    ok("start over asks first: the answers so far are cleared, nothing has been applied", /Start the questions over\?/.test(asked) && /Nothing has been applied/.test(asked));
    ok("…then starts a new draft in this person's name", sentOf("saveSetupWizard")[0].restart === true && wizard().startedBy === "pat@example.com" && !q("#gsStartOver"));
    autoConfirm(w, () => true);
  }

  // ======================================================================================================
  console.log("=== 15. No inline handlers ===");
  {
    const src = read("public/admin-getstarted.js");
    ok("the page's markup has no inline event handlers (onclick= and the like) or javascript: links", !/\son[a-z]+=["'\\]/i.test(src) && !/javascript:/i.test(src));
    ok("none on any screen drawn in this test", inline.length === 0);
    ok("no page error was thrown", errors.length === 0);
    ok("no outside service was called", outside.length === 0);
  }

  finished = true;
  const { passed, failed } = require("./testlib/check").counts();
  console.log(`${passed} checks passed, ${failed} failed`);
})();
