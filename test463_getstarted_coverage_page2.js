process.env.TZ = "America/Chicago";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const G = require("./public/admin-getstarted-model.js");

// Phase 11, Get started (public/admin-getstarted.js), the parts of the later pages no other test reaches: the real
// admin.js, model and page in jsdom, every call answered by the real orders.js on sql.js (every migration applied)
// unless a check stands in for one answer. Each part starts from a draft written straight into the database.
//   1. Machines: Add a machine (the cursor in its name), Remove a row.
//   2. Hours and capacity: ship days that aren't a list, no rows yet, who is on the calendar now; rows drawn from
//      their week, hours or neither, one already added; Add and Remove; what is read back (blank minutes, a chunk
//      not in the list, lead days left blank, a row with no name) and the three refusals.
//   3. Supplies: one already on the Supplies page, one made by an earlier Apply, a type with no starter supplies.
//   4. Time clock and Your team, with and without costs and the Users page.
//   5. Your books (the live rule when the draft has none) and Fees (the two refusals).
//   6. More choices: rush, discount codes, gift cards, Net 30, downloads and the waiver; their refusals; an
//      admin.js without the rush fields.
//   7. Key panels: a save or remove the server answers with no message, the page left during the wait or the read,
//      a password window answered twice.
//   8. The review: left while it loads; a blocked one with nothing else; a warning whose question isn't asked; the
//      rows of a rush rule and a stitch price.
//   9. Apply: signed out, refused for a section with no page, an answer with no settings, a menu that fails to draw,
//      records (one with no id, one failing with no words, two with one id), nothing to change, Done's links and
//      Still to do.
// Invented data only; the clock is fixed at 2026-11-16 09:00 in the business time zone (America/Chicago), on the
// server and in the page. No outside service is called.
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
const gate = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };
const copy = (v) => JSON.parse(JSON.stringify(v));

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-463", TIME_ZONE: "America/Chicago" };
  globalThis.__role = "admin";
  const call = async (body) => {
    const waits = [];
    const res = await L.ordersApi({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const wizard = () => { const r = d1.q("SELECT value FROM global_settings WHERE key = 'setupWizard'")[0]; return r ? JSON.parse(r.value) : null; };
  // A draft as the page saves one, written straight into the database (not applied, started by the person signed in).
  const seed = (answers, opts = {}) => {
    const state = { v: 1, startedAt: "2026-11-16T14:00:00.000Z", startedBy: "pat@example.com", step: opts.step || "types", preset: answers.preset || null,
      answers, visited: [], skipped: opts.skipped || [], created: opts.created || {}, appliedAt: null, appliedBy: "", appliedAnswers: null, dismissedAt: null, dismissedBy: "" };
    d1._raw.exec("DELETE FROM global_settings WHERE key = 'setupWizard'");
    d1._raw.run("INSERT INTO global_settings (key, value) VALUES ('setupWizard', ?)", [JSON.stringify(state)]);
  };
  // The answers a new install starts with, then the types and question answers each part needs.
  const FRESH = G.startAnswers({}, { fresh: true }, null);
  const answers = (types, f, d) => { const a = copy(FRESH); a.types = types; a.preset = ""; Object.assign(a.f, f || {}); for (const [k, v] of Object.entries(d || {})) a.d[k] = v; return a; };

  // Records already on the site: a person on the capacity calendar and a supply.
  const madeRes = await call({ action: "saveCapacityResource", resource: { kind: "person", name: "Pat Example", week: { mon: 480, tue: 480 } } });
  const madeSup = await call({ action: "saveSupply", supply: { name: "Thread", kind: "thread", unit: "cone" } });
  if (madeRes.status !== 200 || madeSup.status !== 200) console.log("the records for the test were made: false");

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
      // The page waits 4 s after a key is saved or removed; here that wait is a moment.
      const st = win.setTimeout.bind(win);
      win.setTimeout = (f, ms, ...a) => st(f, ms === 4000 ? 150 : ms, ...a);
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
  const ADMIN_PERMS = w.eval('adminKey = "cookie"; adminOrgs = []; ' + roles.asRole("admin", { name: "Pat Example", email: "pat@example.com" }) + " JSON.stringify(adminPerms)");
  const perms = (over) => w.eval("adminPerms = " + JSON.stringify(Object.assign(JSON.parse(ADMIN_PERMS), over || {})) + "; true");
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const text = (s) => ((q(s) || {}).textContent || "").replace(/\s+/g, " ").trim();
  const hash = () => w.location.hash;
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const sentOf = (action) => sent.filter(b => b.action === action);
  const open = async (step) => {
    w.location.hash = "#getstarted/" + step;
    await w.eval("adminRoute()");
    await wait(() => q(`#gsRoot .wiz-screen[data-screen="${step}"]`));
    await pause(30);
    return !!q(`#gsRoot .wiz-screen[data-screen="${step}"]`);
  };
  const next = async () => { const was = hash(); q("#gsNext").click(); await wait(() => hash() !== was || text("#gsErr")); await pause(30); };
  const leave = async () => { w.location.hash = "#home"; await w.eval("adminRoute()"); await pause(30); };
  const draftD = (page) => wizard().answers.d[page];
  const reviewReady = () => !!q("#gsReview") && !/Checking your settings/.test(text("#gsReview"));
  const openReview = async () => { await open("review"); await wait(reviewReady); await pause(20); return reviewReady(); };
  // A real answer with something changed in it.
  const realWith = (change) => async (b) => { const r = await call(b); change(r.body); return reply(r.status, r.body); };

  // ======================================================================================================
  console.log("=== 1. Machines: Add and Remove ===");
  {
    seed(answers(["embroidery"], { production: true }, { machines: { machines: [{ cid: "m1", name: "Machine A", heads: 1, stitchesPerMinute: null }] } }));
    ok("the machines page opens with the draft's Machine A", await open("d:machines") && qa("[data-mrow]").length === 1 && q('[data-m="name"]').value === "Machine A");
    q("#gsMachineAdd").click();
    await pause(10);
    const rows = qa("[data-mrow]"), added = rows[1];
    ok("Add a machine adds an empty row with 1 head, the cursor in its name", rows.length === 2 && added.querySelector('[data-m="name"]').value === "" &&
      added.querySelector('[data-m="heads"]').value === "1" && d.activeElement === added.querySelector('[data-m="name"]'));
    ok("…the new row has its own Remove and a new id", !!added.querySelector("[data-mremove]") && /^m[0-9a-z]{1,5}\d+$/.test(added.dataset.mrow) && added.dataset.mrow !== "m1");
    added.querySelector('[data-m="name"]').value = "Machine B";
    q('[data-mrow="m1"] [data-mremove]').click();
    ok("Remove takes Machine A's row away, Machine B's stays", qa("[data-mrow]").length === 1 && !q('[data-mrow="m1"]') && q('[data-m="name"]').value === "Machine B");
    q("#gsMachines").click();   // a click in the list that isn't on a Remove button
    ok("a click elsewhere in the list removes nothing", qa("[data-mrow]").length === 1);
    await next();
    const ms = draftD("machines").machines;
    ok("Save & continue keeps only Machine B, with the new row's id", hash() !== "#getstarted/d:machines" && ms.length === 1 && ms[0].name === "Machine B" && ms[0].cid === added.dataset.mrow && ms[0].heads === 1);
  }

  // ======================================================================================================
  console.log("=== 2. Hours and capacity ===");
  {
    const cap = (over) => Object.assign(copy(FRESH.d.capacity.capacity), over);
    seed(answers(["embroidery", "dtf"], { scheduling: true }, { capacity: { capacity: cap({ shipDays: "weekdays" }) } }));
    ok("the capacity page opens", await open("d:capacity"));
    const shipTicked = () => qa('input[name="gsShipDay"]:checked').map(x => x.value).join();
    ok("ship days in the draft that aren't a list: Monday to Friday are ticked", shipTicked() === "mon,tue,wed,thu,fri");
    ok("no rows in the draft: none drawn, only Add", qa("[data-rrow]").length === 0 && !!q("#gsResAdd"));
    ok("who is on the calendar now is named: Pat Example", /On the calendar now: Pat Example\./.test(text("#gsRoot .wiz-body")));

    const week = (o) => Object.assign({ sun: 0, mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0 }, o);
    seed(answers(["embroidery", "dtf"], { scheduling: true }, { capacity: { capacity: cap({ shipDays: ["mon", "wed"], blankLeadDays: 9 }), resources: [
      { cid: "r1", name: "Sam Example", kind: "person", week: week({ mon: 360, tue: 300 }) },
      { cid: "r2", name: "Press 2", kind: "machine", hours: 10, week: {} },
      { cid: "r3", name: "Lee Example", kind: "person", week: {} },
      { cid: "r4", name: "Old Press", kind: "machine", week: week({ mon: 600 }), decorationTypes: ["embroidery"] },
    ] } }), { created: { r4: 12 } });
    await open("d:capacity");
    const row = (cid) => q(`[data-rrow="${cid}"]`);
    const days = (cid) => [...row(cid).querySelectorAll("[data-rday]:checked")].map(x => x.value).join();
    const val = (cid, k) => row(cid).querySelector(`[data-r="${k}"]`).value;
    ok("four rows, in the draft's order", qa("[data-rrow]").map(r => r.dataset.rrow).join() === "r1,r2,r3,r4");
    ok("a row with a week and no hours: its longest day in hours (6), the days it works ticked", val("r1", "hours") === "6" && days("r1") === "mon,tue" && val("r1", "kind") === "person");
    ok("a row with hours and no week: its hours (10), the ship days ticked, a Machine", val("r2", "hours") === "10" && days("r2") === "mon,wed" && val("r2", "kind") === "machine");
    ok("a row with neither: 8 hours, the ship days ticked", val("r3", "hours") === "8" && days("r3") === "mon,wed");
    ok("a row already added says Added, with no Remove", /Added/.test(row("r4").textContent) && !row("r4").querySelector("[data-rremove]") && !!row("r1").querySelector("[data-rremove]"));
    ok("each row's name is its own box, the days a group named Days worked", val("r1", "name") === "Sam Example" && row("r1").querySelector('.wiz-chips[role="group"]').getAttribute("aria-label") === "Days worked");

    q("#gsResAdd").click();
    await pause(10);
    const added = qa("[data-rrow]")[4];
    ok("Add a person or machine: a new Person row with 8 hours and the ship days, the cursor in its name",
      !!added && val(added.dataset.rrow, "kind") === "person" && val(added.dataset.rrow, "hours") === "8" && days(added.dataset.rrow) === "mon,wed" && d.activeElement === added.querySelector('[data-r="name"]'));
    ok("…with a new id", /^r[0-9a-z]{1,5}\d+$/.test(added.dataset.rrow));
    row("r3").querySelector("[data-rremove]").click();
    ok("Remove takes Lee Example's row away", !row("r3") && qa("[data-rrow]").length === 4);
    q("#gsRes").click();
    ok("a click in the list that isn't on Remove removes nothing", qa("[data-rrow]").length === 4);

    // The refusals, one at a time.
    qa('input[name="gsShipDay"]').forEach(x => { x.checked = false; });
    await next();
    ok("no ship day ticked: Tick at least one day you ship.", text("#gsErr") === "Tick at least one day you ship." && hash() === "#getstarted/d:capacity");
    q('input[name="gsShipDay"][value="tue"]').checked = true;
    q("#gsCapLead").value = "61";
    await next();
    ok("lead days of 61: Days to get blanks in is a whole number from 0 to 60.", text("#gsErr") === "Days to get blanks in is a whole number from 0 to 60." && hash() === "#getstarted/d:capacity");
    q("#gsCapLead").value = "";
    row("r1").querySelector('[data-r="hours"]').value = "25";
    await next();
    ok("25 hours a day: Sam Example: hours a day is 0 to 24.", text("#gsErr") === "Sam Example: hours a day is 0 to 24." && hash() === "#getstarted/d:capacity");
    row("r1").querySelector('[data-r="hours"]').value = "7.5";
    row("r1").querySelector('[data-rday][value="wed"]').checked = true;
    row("r2").querySelector('[data-r="hours"]').value = "";
    row("r4").querySelector('[data-r="name"]').value = "";
    q('tr[data-tm="embroidery"] [data-tm-setup]').value = "";
    q('tr[data-tm="dtf"] [data-tm-piece]').value = "0.75";
    q("#gsCapChunk").value = "7";   // not one of the choices: the select is left with none picked
    await next();
    ok("everything fixed: Save & continue moves on", hash() !== "#getstarted/d:capacity" && !text("#gsErr"));
    const dc = draftD("capacity"), c = dc.capacity, res = dc.resources;
    ok("a chunk with nothing picked is saved as 15", c.chunkMinutes === 15);
    ok("blank set-up minutes are 0; typed minutes per piece are kept", c.typeMinutes.embroidery.setup === 0 && c.typeMinutes.dtf.perPiece === 0.75 && c.typeMinutes.dtf.setup === 5);
    ok("only the types ticked are read (no screen print row)", Object.keys(c.typeMinutes).join() === "embroidery,dtf");
    ok("the ship day ticked is saved", c.shipDays.join() === "tue");
    ok("lead days left blank keep the draft's 9", c.blankLeadDays === 9);
    ok("the rows saved: Sam Example, Press 2 and the added Old Press (the empty new row and Lee Example are gone)", res.map(r => r.cid).join() === "r1,r2,r4");
    ok("Sam Example works 7.5 hours (450 minutes) on Monday, Tuesday and Wednesday, nothing else", res[0].hours === 7.5 &&
      JSON.stringify(res[0].week) === JSON.stringify({ mon: 450, tue: 450, wed: 450, thu: 0, fri: 0, sat: 0, sun: 0 }) && !("decorationTypes" in res[0]));
    ok("a machine with no types of its own takes the types ticked", JSON.stringify(res[1].decorationTypes) === '["embroidery","dtf"]' && res[1].week.tue === 0);
    ok("hours a day left empty are 0, and so is every day", res[1].hours === 0 && Object.values(res[1].week).every(v => v === 0));
    ok("a machine keeps its own types", JSON.stringify(res[2].decorationTypes) === '["embroidery"]');
    ok("a row already added stays even with its name cleared", res[2].name === "" && res[2].cid === "r4");
  }

  // ======================================================================================================
  console.log("=== 3. Supplies ===");
  {
    seed(answers(["embroidery"], { supplies: true }, { supplies: {} }), { created: { "s:bobbins": 3 } });
    // One supply on the list has no name (an old row): it is passed over.
    hook.listSupplies = realWith(b => { b.supplies = (b.supplies || []).concat([{ id: 999, name: null, kind: "other", unit: "each", active: 1 }]); });
    ok("the supplies page opens", await open("d:supplies"));
    delete hook.listSupplies;
    const box = (id) => q(`input[name="gsSupply"][value="${id}"]`);
    ok("Thread, already on the Supplies page, is a plain line (no box)", !box("thread") && /Thread\s*Already on your Supplies page\./.test(text("#gsRoot .gs-cards")));
    ok("Bobbins, made by an earlier Apply, is ticked though the draft picked nothing", box("bobbins").checked);
    ok("Backing and Needles are not ticked", !box("backing").checked && !box("needles").checked);
    box("needles").checked = true;
    await next();
    ok("Save & continue saves the ticked ones: Bobbins and Needles", JSON.stringify(draftD("supplies").picked) === '["bobbins","needles"]');
    seed(answers(["vinyl"], { supplies: true }, { supplies: {} }));
    const ex = await open("d:supplies");
    ok("Vinyl only: no vinyl supply is on the site yet, so Heat transfer vinyl is offered", ex && !!box("vinylRoll"));
    await call({ action: "saveSupply", supply: { name: "heat transfer vinyl ", kind: "other", unit: "yard" } });
    seed(answers(["vinyl"], { supplies: true }, { supplies: {} }));
    await open("d:supplies");
    ok("…once it is on the Supplies page (named in other capitals, with a space after) it is a plain line", !box("vinylRoll") && /Heat transfer vinyl\s*Already on your Supplies page\./.test(text("#gsRoot .wiz-body")));
    // A type list with no starter supplies at all (an old draft with an unknown type).
    seed(answers(["applique"], { supplies: true }, { supplies: {} }));
    await open("d:supplies");
    ok("no starter supplies for the types ticked: says so, and to add your own", /No starter supplies for the types you ticked\. Add your own on the Supplies page\./.test(text("#gsRoot .wiz-body")) && !q('input[name="gsSupply"]'));
  }

  // ======================================================================================================
  console.log("=== 4. Time clock and Your team ===");
  {
    seed(answers(["embroidery"], { timeClock: true }));
    ok("the time clock page opens", await open("d:timeClock"));
    ok("it says how the clock works: Clock in, the Run order, Timesheets", /Staff press Clock in in the menu bar/.test(text("#gsRoot .wiz-body")) &&
      /Time on each job comes from the Run order: Start, then Mark made\./.test(text("#gsRoot .wiz-body")) && !!q('#gsRoot .wiz-body a[href="#timesheets"]'));
    ok("…with labour and the Users page for someone who sees costs", /Labour counts in profit per job/.test(text("#gsRoot .wiz-body")) && !!q('#gsRoot .wiz-body a[href="#users"]'));
    ok("…and no Skip (there is nothing to answer)", !q("#gsSkip") && !!q("#gsNext"));
    perms({ "costs.view": "none" });
    await open("d:timeClock");
    ok("without costs: no labour line", !/Labour counts/.test(text("#gsRoot .wiz-body")) && /Clock in/.test(text("#gsRoot .wiz-body")));
    await open("d:team");
    ok("Your team, for someone who can open Users: the Users page link", !!q('#gsRoot .wiz-body a[href="#users"]') && /first password is shown once/.test(text("#gsRoot .wiz-body")));
    perms({ "settings.users": "none" });
    await open("d:team");
    ok("Your team, for someone who can't open Users: the roles, without the link", !q('#gsRoot .wiz-body a[href="#users"]') && !/first password/.test(text("#gsRoot .wiz-body")) && /Production makes the orders/.test(text("#gsRoot .wiz-body")));
    perms();
  }

  // ======================================================================================================
  console.log("=== 5. Your books and Fees ===");
  {
    seed(answers(["embroidery"], { bookkeeping: true }, { books: {} }));
    hook.getAccountingSettings = realWith(b => { b.accounting = Object.assign({}, b.accounting, { saleDate: "placed" }); });
    await open("d:books");
    ok("a draft with no answer here shows the live rule: When the order is placed", q('input[name="gsSaleDate"][value="placed"]').checked && !q('input[name="gsSaleDate"][value="shipped"]').checked);
    await next();
    ok("Save & continue keeps it: placed", draftD("books").accounting.saleDate === "placed");
    delete hook.getAccountingSettings;
    seed(answers(["embroidery"], { bookkeeping: true }, { books: { accounting: { saleDate: "shipped" } } }));
    await open("d:books");
    q('input[name="gsSaleDate"][value="placed"]').checked = true;
    await next();
    ok("When the order is placed, picked: saved as placed", draftD("books").accounting.saleDate === "placed");
    seed(answers(["embroidery"], { bookkeeping: true }, { books: { accounting: { saleDate: "placed" } } }));
    await open("d:books");
    q('input[name="gsSaleDate"][value="shipped"]').checked = true;
    await next();
    ok("When it ships, picked: saved as shipped", draftD("books").accounting.saleDate === "shipped");

    seed(answers(["embroidery"]));
    await open("d:fees");
    q("#gsFeePct").value = "";
    await next();
    ok("an empty card fee: The card fee is a percent from 0 to 20.", text("#gsErr") === "The card fee is a percent from 0 to 20." && hash() === "#getstarted/d:fees");
    q("#gsFeePct").value = "21";
    await next();
    ok("a card fee of 21%: refused the same way", text("#gsErr") === "The card fee is a percent from 0 to 20.");
    q("#gsFeePct").value = "2.9"; q("#gsFeeFixed").value = "-1";
    await next();
    ok("a card fee per payment of -1: Amounts are dollars, 0 or more.", text("#gsErr") === "Amounts are dollars, 0 or more." && hash() === "#getstarted/d:fees");
    q("#gsFeeFixed").value = "0.30"; q("#gsTargetIncome").value = "-5";
    await next();
    ok("a target below 0: refused the same way", text("#gsErr") === "Amounts are dollars, 0 or more.");
    q("#gsTargetIncome").value = "";
    await next();
    ok("fixed: Save & continue moves on with 2.9 and 0.30", hash() !== "#getstarted/d:fees" && draftD("fees").pricing.cardPct === "2.9" && draftD("fees").pricing.cardFixed === "0.30");
  }

  // ======================================================================================================
  console.log("=== 6. More choices ===");
  {
    const ALL = { storefront: true, digital: true, discounts: true, giftCards: true, net30: true, ownGarments: true, rush: true };
    const extras = () => ({ rush: { rule: { mode: "off", amount: null, pct: null, estLow: null, estHigh: null, label: "Rush my order", note: "", payByDays: null }, taxable: true },
      discountRules: { multiple: true }, giftCards: { sellOnline: false, amounts: [1250, 2500] }, terms: { defaultDays: 45, startsAt: "order" },
      digital: { days: null, downloads: null, email: false } });
    const WAIVER = "Example Club isn't responsible for garments you bring.";
    seed(answers(["embroidery"], ALL, { extras: extras() }));
    hook.getFeatures = realWith(b => { b.features = Object.assign({}, b.features, { ownGarmentsWaiver: WAIVER }); });
    ok("the extras page opens", await open("d:extras"));
    delete hook.getFeatures;
    const legends = qa("#gsRoot .wiz-body fieldset > legend").map(x => x.textContent).join("|");
    ok("one part for each thing turned on: Rush fee, Discount codes, Gift cards, Net 30 terms, Downloads, Customer garments", legends === "Rush fee|Discount codes|Gift cards|Net 30 terms|Downloads|Customer garments");
    ok("rush that is off in the draft offers a fixed fee (no Off choice here)", q("#gsRushMode").value === "fixed" && ![...q("#gsRushMode").options].some(o => o.value === "off"));
    ok("…the rush example is drawn by admin.js's rush fields", /On a \$40 order the rush fee is/.test(text("#gsRushExample")));
    q("#gsRushMode").value = "percent"; fire(q("#gsRushMode"), "change");
    ok("…changing the rule shows its own fields (percent: the % box, not the $ box)", q('[data-rush="pct"]').style.display === "" && q('[data-rush="amount"]').style.display === "none");
    q("#gsRushMode").value = "fixed"; fire(q("#gsRushMode"), "change");
    ok("the rush fee taxed, from the draft", q('input[name="gsRushTaxable"]').checked);
    ok("more than one code per order, from the draft", q('input[name="gsDiscMultiple"]').checked);
    ok("gift card amounts in dollars, cents shown only when there are some: 12.50, 25", q("#gsGiftAmounts").value === "12.50, 25" && !q('input[name="gsGiftSell"]').checked);
    ok("Net 30: 45 days, starting at the order", q("#gsTermsDays").value === "45" && q("#gsTermsStarts").value === "order");
    ok("downloads with no limits leave the boxes empty, and the email box unticked", q("#gsDigDays").value === "" && q("#gsDigDownloads").value === "" && !q('input[name="gsDigEmail"]').checked);
    ok("the waiver line, with no answer in the draft, is the live one", q("#gsWaiver").value === WAIVER);

    // Each refusal, then all fixed.
    q("#gsRushAmount").value = "1500";
    await next();
    ok("a fixed rush fee of $1,500: Rush fee: Enter the rush fee — $0 to $1,000.", text("#gsErr") === "Rush fee: Enter the rush fee — $0 to $1,000." && hash() === "#getstarted/d:extras");
    q("#gsRushAmount").value = "15";
    q("#gsGiftAmounts").value = "";
    await next();
    const giftErr = "Gift cards: enter 1 to 6 amounts, each from $1 to $10,000, like 25, 50, 100.";
    ok("no gift card amounts: " + giftErr, text("#gsErr") === giftErr);
    q("#gsGiftAmounts").value = "0.50";
    await next();
    ok("an amount under $1: refused the same way", text("#gsErr") === giftErr);
    q("#gsGiftAmounts").value = "10, 20, 30, 40, 50, 60, 70";
    await next();
    ok("seven amounts: refused the same way", text("#gsErr") === giftErr);
    q("#gsGiftAmounts").value = "fifty";
    await next();
    ok("an amount that isn't one: refused the same way", text("#gsErr") === giftErr);
    q("#gsGiftAmounts").value = "50, 25 25,12.50";
    q("#gsTermsDays").value = "0";
    await next();
    ok("Net 30 with 0 days: Net 30: the days to pay is a whole number from 1 to 365.", text("#gsErr") === "Net 30: the days to pay is a whole number from 1 to 365." && hash() === "#getstarted/d:extras");
    q("#gsTermsDays").value = "30"; q("#gsTermsStarts").value = "completed";
    q("#gsDigDownloads").value = "3"; q('input[name="gsDigEmail"]').checked = true;
    q('input[name="gsDiscMultiple"]').checked = false; q('input[name="gsGiftSell"]').checked = true;
    q("#gsWaiver").value = "Garments you bring are at your own risk.";
    await next();
    ok("all fixed: Save & continue moves on", hash() !== "#getstarted/d:extras" && !text("#gsErr"));
    const x = draftD("extras");
    ok("the rush rule saved: a fixed $15, taxed", x.rush.rule.mode === "fixed" && x.rush.rule.amount === 15 && x.rush.taxable === true && !("_rushError" in x && x._rushError));
    ok("one code per order saved", x.discountRules.multiple === false);
    ok("gift card amounts saved once each, smallest first, in cents: 1250, 2500, 5000; sold online", JSON.stringify(x.giftCards.amounts) === "[1250,2500,5000]" && x.giftCards.sellOnline === true);
    ok("Net 30 saved: 30 days from the order being done", x.terms.defaultDays === 30 && x.terms.startsAt === "completed");
    ok("downloads saved: no day limit, 3 downloads, the link emailed", x.digital.days === null && x.digital.downloads === 3 && x.digital.email === true);
    ok("the waiver line saved", x.features.ownGarmentsWaiver === "Garments you bring are at your own risk.");

    // No waiver line live (not a string): the box is empty. Downloads with limits, gift cards with no amounts.
    const ex1 = extras(); ex1.digital = { days: 7, downloads: 5, email: true }; ex1.giftCards = { sellOnline: false, amounts: null };
    seed(answers(["embroidery"], ALL, { extras: ex1 }));
    hook.getFeatures = realWith(b => { b.features = Object.assign({}, b.features, { ownGarmentsWaiver: null }); });
    await open("d:extras");
    delete hook.getFeatures;
    ok("no waiver line live and none in the draft: the box is empty", q("#gsWaiver").value === "");
    ok("downloads with limits show them: 7 days, 5 downloads, the email box ticked", q("#gsDigDays").value === "7" && q("#gsDigDownloads").value === "5" && q('input[name="gsDigEmail"]').checked);
    ok("gift cards with no amounts: the box is empty", q("#gsGiftAmounts").value === "");

    // An admin.js without the rush helpers (an older page cached with this file): the rush part has only its tick box,
    // and the draft's rule is kept as it was.
    const keep = w.eval("[rushRuleFieldsHtml_, readRushRule_, wireRushRule_]");
    w.eval("window.rushRuleFieldsHtml_ = undefined; window.readRushRule_ = undefined; window.wireRushRule_ = undefined; true");
    const ex2 = extras(); ex2.rush.rule = { mode: "percent", amount: null, pct: 5, estLow: null, estHigh: null, label: "Rush my order", note: "", payByDays: null };
    seed(answers(["embroidery"], ALL, { extras: ex2 }));
    await open("d:extras");
    ok("without the rush helpers: no rush fields, the taxed box still there", !q("#gsRushMode") && !!q('input[name="gsRushTaxable"]'));
    q('input[name="gsRushTaxable"]').checked = false;
    await next();
    ok("…Save & continue keeps the draft's rush answer as it was (5%, taxed)", hash() !== "#getstarted/d:extras" && draftD("extras").rush.rule.pct === 5 && draftD("extras").rush.taxable === true);
    w.rushRuleFieldsHtml_ = keep[0]; w.readRushRule_ = keep[1]; w.wireRushRule_ = keep[2];
    // The rush fields drawn but no reader for them: the rule drawn is kept; the taxed box is still read. A days-start
    // choice with nothing picked is the invoice.
    w.eval("window.readRushRule_ = undefined; true");
    seed(answers(["embroidery"], ALL, { extras: ex2 }));
    await open("d:extras");
    ok("the rush fields are drawn from the draft (5%)", q("#gsRushMode").value === "percent" && q("#gsRushPct").value === "5");
    q("#gsRushPct").value = "9";
    q('input[name="gsRushTaxable"]').checked = false;
    q("#gsTermsStarts").value = "never";
    await next();
    w.readRushRule_ = keep[1];
    ok("…with no reader, the rule drawn is kept (5%), the tick box read (not taxed)", hash() !== "#getstarted/d:extras" && draftD("extras").rush.rule.pct === 5 && draftD("extras").rush.taxable === false);
    ok("the days start at, with nothing picked: the invoice", draftD("extras").terms.startsAt === "invoice");
    ok("no page error so far", errors.length === 0);
  }

  // ======================================================================================================
  console.log("=== 7. Key panels ===");
  {
    const row = (set, extra) => Object.assign({ set, mode: "", last4: set ? "4242" : "", ready: set, needs: "" }, extra || {});
    let services = { cloudflare: row(true), stripe: row(false), shippo: row(false), resend: row(false), mailboxKey: row(false), turnstile: row(false), r2: row(false) };
    let statusGate = null;
    hook.getServiceKeysStatus = async () => { if (statusGate) await statusGate.p; return reply(200, { status: "ok", keys: { tokenLink: "", services: copy(services) } }); };
    hook.saveServiceKey = async () => reply(200, { status: "ok" });
    hook.removeServiceKey = async () => reply(200, { status: "ok" });
    const panel = (svc) => q(`.gs-key[data-service="${svc}"]`);
    const msgOf = (svc) => ((panel(svc) || {}).querySelector ? panel(svc).querySelector("[data-key-msg]").textContent : "");
    const givePassword = async () => { await wait(() => !!q("#gsPw")); q("#gsPw").value = "an invented password"; q("#gsPwForm").dispatchEvent(new w.Event("submit", { cancelable: true })); await wait(() => !q("#gsPw")); };
    const statusReads = () => sentOf("getServiceKeysStatus").length;
    seed(answers(["embroidery"]));

    await open("d:payments");
    panel("stripe").querySelector("[data-key-input]").value = "sk_test_invented-key-for-stub";
    panel("stripe").querySelector("[data-key-save]").click();
    await givePassword();
    await wait(() => /Saved/.test(msgOf("stripe")));
    ok("a save the server answers with no words: Saved.", msgOf("stripe") === "Saved." && panel("stripe").querySelector("[data-key-msg]").className === "wiz-note gs-ok");
    ok("…and no list of notes", !panel("stripe").querySelector("[data-key-msg] ul"));
    services.stripe = row(true, { mode: "test" });
    const n0 = statusReads();
    await wait(() => statusReads() > n0); await wait(() => /Ready/.test(msgOf("stripe")));
    ok("after the wait the state is read again: Set. Test mode., and the message adds Ready.", /Set\. Test mode\./.test(panel("stripe").querySelector("[data-key-state]").textContent) && msgOf("stripe") === "Saved. Ready.");

    // The page left during the wait for the new Worker version: nothing is read again.
    panel("stripe").querySelector("[data-key-input]").value = "sk_test_invented-key-for-stub";
    panel("stripe").querySelector("[data-key-save]").click();
    await givePassword();
    await wait(() => /Saved/.test(msgOf("stripe")));
    const n1 = statusReads();
    await leave();
    await pause(400);
    ok("left during the wait after a save: the key states aren't read again", statusReads() === n1 && !q("#gsRoot") && hash() === "#home");

    // The page left while the key states are being read again: the page isn't drawn over Home.
    await open("d:payments");
    panel("stripe").querySelector("[data-key-input]").value = "sk_test_invented-key-for-stub";
    statusGate = gate();
    panel("stripe").querySelector("[data-key-save]").click();
    await givePassword();
    const n2 = statusReads();
    await wait(() => statusReads() > n2);
    await leave();
    statusGate.open(); statusGate = null;
    await pause(150);
    ok("left while the states are read again: Home stays, the questions aren't drawn back", !q("#gsRoot") && hash() === "#home");

    // Remove, answered with no words and no notes.
    await open("d:payments");
    ok("a saved Stripe key has Remove", !!panel("stripe").querySelector("[data-key-remove]"));
    panel("stripe").querySelector("[data-key-remove]").click();
    await givePassword();
    await wait(() => /Removed/.test(msgOf("stripe")));
    ok("a remove the server answers with no words: Removed., no notes", msgOf("stripe") === "Removed." && !panel("stripe").querySelector("[data-key-msg] ul"));
    services.stripe = row(false);
    const n3 = statusReads();
    await wait(() => statusReads() > n3); await wait(() => /Not set/.test((panel("stripe") || d.body).querySelector("[data-key-state]") ? panel("stripe").querySelector("[data-key-state]").textContent : ""));
    ok("…then the state is read again: Not set., the message still there", panel("stripe").querySelector("[data-key-state]").textContent === "Not set." && msgOf("stripe") === "Removed.");

    services.stripe = row(true, { mode: "live" });
    await open("d:payments");
    panel("stripe").querySelector("[data-key-remove]").click();
    await givePassword();
    await wait(() => /Removed/.test(msgOf("stripe")));
    const n4 = statusReads();
    await leave();
    await pause(400);
    ok("left during the wait after a remove: the key states aren't read again", statusReads() === n4 && !q("#gsRoot"));

    await open("d:payments");
    statusGate = gate();
    panel("stripe").querySelector("[data-key-remove]").click();
    await givePassword();
    const n5 = statusReads();
    await wait(() => statusReads() > n5);
    await leave();
    statusGate.open(); statusGate = null;
    await pause(150);
    ok("left while the states are read again after a remove: Home stays", !q("#gsRoot") && hash() === "#home");

    // The password window answered twice (Cancel, then its form sent after it closed): only the first counts.
    await open("d:payments");
    const keySends = sentOf("saveServiceKey").length;
    panel("stripe").querySelector("[data-key-input]").value = "sk_test_invented-key-for-stub";
    panel("stripe").querySelector("[data-key-save]").click();
    await wait(() => !!q("#gsPw"));
    const form = q("#gsPwForm");
    q("#gsPwCancel").click();
    form.querySelector("#gsPw").value = "an invented password";
    form.dispatchEvent(new w.Event("submit", { cancelable: true }));
    await pause(100);
    ok("Cancel, then the closed window's form sent: nothing is saved", sentOf("saveServiceKey").length === keySends && !q("#gsPw") && msgOf("stripe") === "");
    delete hook.getServiceKeysStatus; delete hook.saveServiceKey; delete hook.removeServiceKey;
  }

  // ======================================================================================================
  console.log("=== 8. The review ===");
  {
    // Left while the review is still reading the settings.
    seed(answers(["embroidery"]));
    let infoReads = 0; const infoGate = gate();
    hook.getSetupWizard = async () => { if (++infoReads === 2) await infoGate.p; return null; };
    w.location.hash = "#getstarted/review"; await w.eval("adminRoute()");
    await wait(() => infoReads >= 2);
    await leave();
    infoGate.open();
    await pause(150);
    delete hook.getSetupWizard;
    ok("left while the review reads the settings: Home stays, no error", !q("#gsRoot") && !q("#gsReview") && hash() === "#home" && errors.length === 0);

    // Nothing ticked and every page skipped, with nothing else to say: only the block, no sections.
    const blank = answers([], {}, {});
    blank.f = {};
    const skipped = G.stepList(blank, {}, { features: { shipping: false } }).filter(s => s.kind === "detail").map(s => s.id);
    seed(blank, { skipped });
    hook.getFeatures = realWith(b => { b.features = Object.assign({}, b.features, { shipping: false }); });
    hook.getGlobalSettings = realWith(b => { b.globalSettings = Object.assign({}, b.globalSettings, { enabledPayments: { card: false, venmo: false, zelle: false, check: false, onDelivery: true } }); });
    ok("the review opens", await openReview());
    delete hook.getFeatures; delete hook.getGlobalSettings;
    ok("Fix these first: Tick at least one decoration type., with Fix this (What you make)", /Fix these first:\s*Tick at least one decoration type\. Fix this \(What you make\)/.test(text("#gsReview .wiz-warn")) &&
      !!q('#gsReview .wiz-warn a[data-gs-go="types"]'));
    ok("…Apply is there but switched off", !!q("#gsApply") && q("#gsApply").disabled === true);
    ok("…no Good to know, no sections, nothing to add", !/Good to know/.test(text("#gsReview")) && qa("#gsReview details[data-section]").length === 0 && !/Will be added/.test(text("#gsReview")));
    q('#gsReview .wiz-warn a[data-gs-go="types"]').click();
    await wait(() => hash() === "#getstarted");
    ok("Fix this opens What do you make?", hash() === "#getstarted" && text("#gsQ") === "What do you make?");

    // Downloads turned off by the contract setup, with no online shop (so the question isn't asked): its warning has
    // no Fix this, since there is no screen holding it.
    const contract = answers(["embroidery"], { storefront: false, digital: false }, {});
    contract.preset = "contract";
    seed(contract);
    hook.getFeatures = realWith(b => { b.features = Object.assign({}, b.features, { digital: true, storefront: true }); });
    hook.getSetupWizard = realWith(b => { b.inUse = Object.assign({}, b.inUse, { digitalProducts: 2 }); });
    await openReview();
    delete hook.getFeatures; delete hook.getSetupWizard;
    const li = qa("#gsReview .wiz-note li").find(l => /2 digital products are on your shops/.test(l.textContent));
    ok("Good to know: 2 digital products are on your shops…", !!li);
    ok("…with no Fix this: Downloads isn't asked without an online shop", !!li && !li.querySelector("a"));
    ok("…while the payments notes keep theirs", qa("#gsReview .wiz-note li").some(l => !!l.querySelector('a[data-gs-go="d:payments"]')));

    // A rush rule and a stitch price, one row per value that changes.
    const priced = answers(["embroidery"], { rush: true }, {});
    priced.d.extras.rush.rule = Object.assign({}, priced.d.extras.rush.rule, { mode: "fixed", amount: 15 });
    priced.d["pricing:embroidery"] = { pricing: { stitchPricing: false, centsPer1000: 125, minStitches: 0, minCents: 0 } };
    seed(priced);
    hook.getDecorationSettings = realWith(b => { b.pricing = Object.assign({}, b.pricing, { embroidery: Object.assign({}, (b.pricing || {}).embroidery, { stitchPricing: true, centsPer1000: 100 }) }); });
    await openReview();
    delete hook.getDecorationSettings;
    const rowsOf = (key) => qa(`#gsReview details[data-section="${key}"] tbody tr`).map(r => [...r.cells].map(c => c.textContent.replace(/\s+/g, " ").trim()).join(" | "));
    const rush = rowsOf("rush"), deco = rowsOf("decoration");
    ok("the rush rule's mode: off → fixed (a value in words, with no type)", rush.includes("Rush fee · mode | off | fixed"));
    ok("…its amount: (none) → 15", rush.includes("Rush fee · amount | (none) | 15"));
    ok("…a part that doesn't change has no row", !rush.some(r => /· label/.test(r)));
    ok("the stitch price switch: On → Off (turns off), named by its field", deco.includes("Prices · Embroidery · Price by stitch count | On | Off (turns off)"));
    ok("the price per 1,000 stitches, in dollars: $1.00 → $1.25", deco.includes("Prices · Embroidery · Price per 1,000 stitches | $1.00 | $1.25"));
  }

  // ======================================================================================================
  console.log("=== 9. Apply ===");
  {
    // Signed out when Apply is pressed.
    seed(answers(["embroidery"]));
    await openReview();
    const login = w.adminLogin;
    w.eval('adminKey = ""; true'); w.adminLogin = async () => "";
    q("#gsApply").click();
    await wait(() => /session ended/.test(text("#gsApplyMsg")));
    ok("signed out: Your session ended — save again and sign in., nothing sent", text("#gsApplyMsg") === "Your session ended — save again and sign in." && sentOf("saveGlobalSettingsAll").length === 0);
    ok("…Apply can be pressed again", q("#gsApply").disabled === false && q("#gsApply").textContent === "Apply these settings" && hash() === "#getstarted/review");
    w.eval('adminKey = "cookie"; true'); w.adminLogin = login;

    // Refused for a section with no page of its own to fix it on, and no words from the server.
    hook.saveGlobalSettingsAll = async () => reply(400, { status: "error", section: G.SECTION_LABELS.decoration });
    q("#gsApply").click();
    await wait(() => !!q("#gsReview details.gs-refused"));
    await pause(20);
    delete hook.saveGlobalSettingsAll;
    const refused = q("#gsReview details.gs-refused");
    ok("refused: the Decoration types section is opened and marked", !!refused && refused.dataset.section === "decoration" && refused.open);
    ok("…Nothing was saved. Decoration types: It couldn't be saved.", !!refused && /Nothing was saved\. Decoration types: It couldn't be saved\./.test(refused.querySelector(".wiz-err").textContent));
    ok("…with no Fix this (prices are a page per type)", !!refused && !refused.querySelector(".wiz-err a"));
    ok("…and under Apply: Nothing was saved. Decoration types", /^Nothing was saved\. Decoration types:$/.test(text("#gsApplyMsg")));
    ok("…nothing saved", !wizard().appliedAt && sentOf("saveGlobalSettingsAll").length === 1);

    // An answer with no settings in it, then the records: one saved with no id back, one failing with no words; a
    // machine and a capacity row that share one id (only the first is made).
    sent.length = 0;
    const recs = answers(["embroidery"], { production: true, scheduling: true, supplies: true }, {
      machines: { machines: [{ cid: "dup1", name: "Machine C", heads: 1, stitchesPerMinute: null }] },
      capacity: { capacity: copy(FRESH.d.capacity.capacity), resources: [{ cid: "dup1", name: "Shop machine", kind: "machine", week: { mon: 480 } }] },
      supplies: { picked: ["needles", "backing"] } });
    seed(recs);
    await openReview();
    ok("the review lists what will be added: Machine C, Shop machine, Backing, Needles",
      qa("#gsReview details:not([data-section]) li").map(l => l.textContent).join("|") === "Machine: Machine C|On the capacity calendar: Shop machine|Supply: Backing|Supply: Needles");
    hook.saveGlobalSettingsAll = async () => reply(200, { status: "ok" });
    hook.saveSupply = async (b) => { if (b.supply.name === "Needles") return reply(200, { status: "ok" }); throw new Error(""); };
    q("#gsApply").click();
    await wait(() => hash() === "#getstarted/done");
    await wait(() => !/Checking what's still to do/.test(text("#gsStillToDo")));
    delete hook.saveGlobalSettingsAll; delete hook.saveSupply;
    ok("an answer with no settings in it still ends on Done", hash() === "#getstarted/done" && text("#gsQ") === "You're set up");
    ok("Apply sent no preset as null", sentOf("saveGlobalSettingsAll")[0].settings.setupWizard.preset === null);
    ok("the machine is made; the capacity row with the same id is not sent", sentOf("saveMachine").length === 1 && sentOf("saveCapacityResource").length === 0);
    ok("Done: Added Machine C and Needles", /Added: Machine C, Needles\./.test(text(".wiz-body")));
    ok("…Not added: Backing, with no reason given (none came back)", /Settings are saved\. Not added: Backing\. Try again$/.test(text(".wiz-body .wiz-warn")));
    const notes = sentOf("saveSetupWizard").filter(b => b.state && b.state.created && "s:needles" in b.state.created);
    ok("a record saved with no id back is noted as made (\"made\", which the server keeps; true it refuses) in the created list the page sends; the failed one isn't",
      notes.length > 0 && notes.every(b => b.state.created["s:needles"] === "made" && !("s:backing" in b.state.created) && typeof b.state.created.dup1 === "number"));
    ok("the machine's id is kept in the saved draft", typeof wizard().created.dup1 === "number" && !("s:backing" in wizard().created));

    // The answer's settings, kept by the page: features onto switches that were never read, the decoration list as a
    // plain list, and a menu that fails to draw (the Done screen still comes).
    seed(answers(["embroidery"], { timeClock: true }));
    await openReview();
    const adl = w.applyDecorationList_, nav = w.renderAdminNav, lists = [];
    w.applyDecorationList_ = (l) => { lists.push(l); };
    let navFails = 1;
    w.renderAdminNav = function () { if (navFails-- > 0) throw new Error("the menu didn't draw"); return nav.apply(this, arguments); };
    w.eval("siteFeatures = null; true");
    hook.saveGlobalSettingsAll = async (b) => { const r = await call(b); r.body.settings = { features: { timeClock: true }, decoration: ["embroidery", "vinyl"] }; return reply(r.status, r.body); };
    q("#gsApply").click();
    await wait(() => hash() === "#getstarted/done");
    delete hook.saveGlobalSettingsAll;
    w.applyDecorationList_ = adl; w.renderAdminNav = nav;
    ok("a menu that fails to draw doesn't stop Apply: Done", hash() === "#getstarted/done" && text("#gsQ") === "You're set up");
    ok("switches never read before: the saved ones are used", w.eval("JSON.stringify(siteFeatures)") === '{"timeClock":true}');
    ok("a decoration list sent back as a plain list is used as it is (before the types are read again)", lists.length >= 1 && JSON.stringify(lists[0]) === '["embroidery","vinyl"]');
    w.eval("applyFeatures_({}); true");

    // Nothing to change: Done says so, adds nothing; with a shop already and no Users page, only Go to Home.
    const liveTypes = (await call({ action: "getDecorationSettings" })).body.types;
    const same = answers(liveTypes, {}, {});
    same.f = {};
    seed(same, { skipped: G.stepList(same, {}, {}).filter(s => s.kind === "detail").map(s => s.id).concat(["d:shipping", "d:capacity", "d:supplies", "d:books", "d:extras", "d:fees", "d:machines"]) });
    await openReview();
    ok("the review says Nothing to change.", /Nothing to change\./.test(text("#gsReview")));
    w.eval('adminOrgs = [{ orgId: 1, name: "Example School District" }]; true');
    perms({ "settings.users": "none" });
    hook.getSetupStatus = async () => reply(200, { status: "ok" });
    q("#gsApply").click();
    await wait(() => hash() === "#getstarted/done");
    await wait(() => !/Checking what's still to do/.test(text("#gsStillToDo")));
    ok("Done: Nothing needed changing., and no Added line", /Nothing needed changing\./.test(text(".wiz-body")) && !/Added:/.test(text(".wiz-body")) && !q("#gsRetry"));
    ok("…no Make your first shop (there is a shop already), no Add your team (Users can't be opened), Go to Home",
      !q('.wiz-actions a[href="#wizard/new"]') && !q('.wiz-actions a[href="#users"]') && !!q('.wiz-actions a[href="#home"]'));
    ok("Setup status with no list: Everything required is set up.", text("#gsStillToDo") === "Everything required is set up.");
    perms(); w.eval("adminOrgs = []; true");

    // Left while Still to do is read.
    const stGate = gate();
    hook.getSetupStatus = async () => { await stGate.p; return reply(200, { status: "ok", items: [{ key: "stripe", label: "Card payments", level: "required", ready: false }] }); };
    const reads = sentOf("getSetupStatus").length;
    q('[data-gs-step="done"]').click();
    await wait(() => sentOf("getSetupStatus").length > reads);
    const doneBox = q("#gsStillToDo");
    await leave();
    stGate.open();
    await pause(100);
    delete hook.getSetupStatus;
    ok("left while Still to do is read: the old box isn't filled in", !!doneBox && !doneBox.isConnected && /Checking what's still to do/.test(doneBox.textContent) && hash() === "#home");
  }

  ok("no outside service was called", outside.length === 0);
  ok("no page errors", errors.length === 0);
  if (errors.length) console.log(errors.slice(0, 3).join(" ~~ "));
  finished = true;
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("the test ran without throwing", false); finished = true; process.exit(1); });
