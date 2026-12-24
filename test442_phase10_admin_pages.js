process.env.TZ = "America/Chicago";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 10, the admin pages: the real admin.js in jsdom, every call answered by the real orders.js on sql.js (every
// migration applied), the role checks through permissions.js. Invented data only; the clock is fixed at
// 2026-11-16 09:00 in the business time zone (America/Chicago), on the server and in the page.
//   1. The shop form's access code: set, keep, replace, remove; never shown back; the locked page's message; each refusal.
//   2. The product form's Minimum order box: its warnings (a quantity break below it, a minimum that can't be reached
//      online), what Save sends, and the staff warning helpers.
//   3. Global settings: the other states' sales tax rows (add, remove, what Save sends, hidden outside the US) and the
//      customer email switches (Ready for pickup, Shipped) with the Ready for pickup preview.
//   4. The orders page's stage buttons: Ready for pickup on pickup orders after QA, Picked up, the pickup email again,
//      the bulk button, the row's Key dates and Next, the card and the Dates window.
//   5. The Shop rate page: equipment added here, people and pay (annual ↔ hourly both ways), the home office panel
//      (method, home costs, shared home expenses, the tax packet tick and its note).
//   6. Expense categories: the Shared home tick, its tag on Expenses and in the category choices.
//   7. The tax packet's Home office section and Other states table; the Sales tax report's returns by state.
// Every name typed by a person carries <b>, & and quotes: the pages show it as text.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

// A fixed clock, in node (the server) and in the page.
const NOW = Date.parse("2026-11-16T15:00:00.000Z");   // 09:00 in Chicago
const fixClock = (D) => { const F = class extends D { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } }; return F; };
global.Date = fixClock(Date);

global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };
global.__mails = [];
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { globalThis.__mails.push(m); return true; }\n";
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true }); const vendorCredentialsReady = () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, createProduct, getOrderById, insertOrder, setSalesTaxSettings, getSalesTaxSettings };")();

global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const reply = (status, text) => ({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text, headers: { get: () => null } });
const NASTY = `<b>Pat & "Co"</b>`;   // a typed name: shown as text, never as markup

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-442", TIME_ZONE: "America/Chicago", RESEND_API_KEY: "re_test_442", FROM_EMAIL: "shop@example.com" };
  const t = "2026-10-01T15:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${t}','${t}',1);
    INSERT INTO users (id, email, name, role, status, createdAt, updatedAt) VALUES (7,'pat@example.com','Pat Example','production','active','${t}','${t}');`);
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true });
  await L.createProduct(d1, "club", { productId: "polo", type: "shirt", name: "Club Polo", pricingMode: "sized", sizePricing: { S: 30, M: 30 }, visible: true, noDesignNeeded: true, noBlankNeeded: true,
    qtyBreaks: [{ minQty: 6, off: 1 }, { minQty: 10, off: 2 }], minQty: 12 });

  const adminCall = async (body) => {
    const waits = [];
    const res = await L.ordersApi({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const audits = (action) => d1.q("SELECT * FROM audit_log WHERE action = ?", action);

  // The admin page in jsdom.
  const adminJs = read("public/admin.js");
  const sent = [];
  class Loader extends ResourceLoader { fetch(url) { if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return Promise.resolve(Buffer.from("")); } }
  const avc = new VirtualConsole(); avc.sendTo(console, { omitJSDOMErrors: true });
  const adom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: avc, url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true,
    beforeParse(win) {
      win.Date = fixClock(win.Date);
      win.confirm = () => true; win.scrollTo = () => {};
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (!u.includes("/api/orders")) return reply(404, JSON.stringify({ status: "error", message: "not here" }));
        sent.push(b);
        const r = await adminCall(b);
        return reply(r.status, JSON.stringify(r.body));
      };
    } });
  const aw = adom.window, ad = aw.document;
  await pause(150);
  await aw.loadAdminScript();
  const toasts = [];
  aw.showToast = (m, bad) => { toasts.push({ m: String(m), bad: !!bad }); };
  aw.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }]; window._adminOrgRegistry = [{ orgId: "club", name: "Example Club" }];');
  aw.eval(roles.asRole("admin"));
  const appEl = () => ad.getElementById("app");
  const $ = (id) => ad.getElementById(id);
  const fire = (el, type) => el.dispatchEvent(new aw.Event(type, { bubbles: true }));
  const type = (el, v) => { el.value = String(v); fire(el, "input"); };
  const lastSent = (action) => [...sent].reverse().find(b => b.action === action);

  // ======================================================================================================
  console.log("=== 1. The shop form: Access code ===");
  {
    const orgNow = async () => (await adminCall({ action: "listOrgsAdmin" })).body.orgs.find(o => o.orgId === "club");
    const hash = () => d1.q("SELECT accessCodeHash FROM orgs WHERE orgId = 'club'")[0].accessCodeHash;
    const form = async () => { aw.renderOrgForm(appEl(), await orgNow()); await pause(60); };
    const save = async () => {
      sent.length = 0;
      await aw.submitOrgForm(true); await pause(60);
      return lastSent("updateOrg");
    };
    await form();
    ok("a shop with no code: the Access code section, its tick off and the box hidden", !!$("orgFormAccessOn") && !$("orgFormAccessOn").checked && $("orgFormAccessBox").style.display === "none" &&
      [...ad.querySelectorAll("h3")].some(h => h.textContent.trim() === "Access code"));
    ok("…says what it does: typed once, remembered 30 days, invoice and proof links keep working",
      /type the code once/.test(appEl().textContent) && /30 days/.test(appEl().textContent) && /invoice, quote and proof links keep working/.test(appEl().textContent));
    ok("…no 'A code is set' line and no Replace or Remove", !$("orgFormAccessState") && !$("orgFormAccessReplace") && !$("orgFormAccessRemove"));
    ok("…the box is labelled Access code, with the not-case-sensitive note", /^Access code/.test($("orgFormAccessCodeRow").textContent.trim()) && /Not case-sensitive/.test($("orgFormAccessCodeNote").textContent));
    ok("left unticked, Save sends no code at all (only the empty message)", JSON.stringify(aw.readOrgAccess_()) === JSON.stringify({ accessMessage: "" }));
    $("orgFormAccessOn").checked = true; fire($("orgFormAccessOn"), "change");
    ok("ticking it shows the box and the code field, and puts the cursor in it", $("orgFormAccessBox").style.display === "" && $("orgFormAccessCodeRow").style.display === "" && ad.activeElement === $("orgFormAccessCode"));
    let b = await save();
    ok("ticked with no code typed: Save stops, saying to type one or untick", !b && /Type the access code, or untick/.test($("orgFormError").textContent));
    type($("orgFormAccessCode"), "abc"); b = await save();
    ok("3 characters: refused on the page (6 to 64), nothing sent", !b && /needs 6 to 64 characters/.test($("orgFormError").textContent));
    type($("orgFormAccessCode"), "x".repeat(65)); b = await save();
    ok("65 characters: refused too", !b && /needs 6 to 64 characters/.test($("orgFormError").textContent));
    type($("orgFormAccessCode"), "Lions 2026"); $("orgFormAccessMessage").value = "y".repeat(301); b = await save();
    ok("a locked-page message over 300 characters: refused, saying so", !b && /up to 300 characters/.test($("orgFormError").textContent));
    $("orgFormAccessMessage").value = "  Ask your coach — " + NASTY + "  ";
    b = await save();
    ok("a good code and message: Save sends both (the message trimmed)", !!b && b.accessCode === "Lions 2026" && b.accessMessage === "Ask your coach — " + NASTY && !($("orgFormError") || {}).textContent);
    ok("the server keeps only a hash, never the code", !!hash() && !String(hash()).includes("Lions") && !JSON.stringify(d1.q("SELECT * FROM orgs")).includes("Lions 2026"));
    ok("…and logs 'set' with nothing in it about the code", audits("shop.access_code_set").length === 1 && !String(audits("shop.access_code_set")[0].detail || "").includes("Lions"));
    const listed = await adminCall({ action: "listOrgsAdmin" });
    ok("the shop list says a code is set, when — never the code or its hash", (await orgNow()).accessCodeSet === true && !!(await orgNow()).accessCodeSetAt &&
      !JSON.stringify(listed.body).includes("Lions") && !JSON.stringify(listed.body).includes(hash()) && !("accessCodeHash" in (await orgNow())));
    const first = hash();

    await form();
    ok("opened again: ticked, 'A code is set (changed Nov 16)', with Replace and Remove", $("orgFormAccessOn").checked && $("orgFormAccessBox").style.display === "" &&
      /A code is set \(changed Nov 16\)\./.test($("orgFormAccessState").textContent) && !!$("orgFormAccessReplace") && !!$("orgFormAccessRemove"));
    ok("…the code is never shown back: the field is empty and hidden, the page has no trace of it", $("orgFormAccessCode").value === "" && $("orgFormAccessCodeRow").style.display === "none" &&
      $("orgFormAccessCodeNote").style.display === "none" && !appEl().innerHTML.includes("Lions"));
    ok("…the field is labelled New access code", /^New access code/.test($("orgFormAccessCodeRow").textContent.trim()));
    ok("…the message comes back as text in its box (no markup made from it)", $("orgFormAccessMessage").value === "Ask your coach — " + NASTY && !$("orgFormAccessBox").querySelector("b"));
    ok("ticking off and on again doesn't open the code field while a code is set", (() => { $("orgFormAccessOn").checked = false; fire($("orgFormAccessOn"), "change");
      const hidden = $("orgFormAccessBox").style.display === "none"; $("orgFormAccessOn").checked = true; fire($("orgFormAccessOn"), "change");
      return hidden && $("orgFormAccessBox").style.display === "" && $("orgFormAccessCodeRow").style.display === "none"; })());
    ok("kept as it is: Save sends the message only, no code", JSON.stringify(aw.readOrgAccess_()) === JSON.stringify({ accessMessage: "Ask your coach — " + NASTY }));
    b = await save();
    ok("…and the saved code stays (same hash)", !!b && !("accessCode" in b) && hash() === first);

    await form();
    $("orgFormAccessReplace").click();
    ok("Replace opens the code field (cursor in it) and greys itself out", $("orgFormAccessCodeRow").style.display === "" && $("orgFormAccessCodeNote").style.display === "" &&
      ad.activeElement === $("orgFormAccessCode") && $("orgFormAccessReplace").disabled === true);
    type($("orgFormAccessCode"), "Tigers 2027"); b = await save();
    ok("a new code typed: Save sends it and the hash changes", !!b && b.accessCode === "Tigers 2027" && !!hash() && hash() !== first && audits("shop.access_code_set").length === 2);

    await form();
    $("orgFormAccessRemove").click();
    ok("Remove unticks, hides the box, clears the field and puts the cursor on the tick", !$("orgFormAccessOn").checked && $("orgFormAccessBox").style.display === "none" &&
      $("orgFormAccessCode").value === "" && ad.activeElement === $("orgFormAccessOn"));
    ok("…so Save sends accessCode null (remove) with the message", JSON.stringify(aw.readOrgAccess_()) === JSON.stringify({ accessCode: null, accessMessage: "Ask your coach — " + NASTY }));
    b = await save();
    ok("…and the code is gone, logged as removed", !!b && b.accessCode === null && hash() === null && audits("shop.access_code_removed").length === 1 && (await orgNow()).accessCodeSet === false);
    ok("the Audit log names both entries in words", aw.eval('AUDIT_ACTION_LABELS["shop.access_code_set"]') === "Shop access code set" && aw.eval('AUDIT_ACTION_LABELS["shop.access_code_removed"]') === "Shop access code removed");

    ok("who may change it: Manager and Admin (the shop's settings), not Back office or Production", roles.may("manager", "updateOrg") && !roles.may("staff", "updateOrg") && !roles.may("production", "updateOrg"));
    await form();
    ok("a form with no Access code section sends nothing about it", (() => { $("orgFormAccessOn").remove(); return JSON.stringify(aw.readOrgAccess_()) === "{}"; })());
  }

  // ======================================================================================================
  console.log("\n=== 2. The product form: Minimum order ===");
  {
    const productOf = async (pid) => (await adminCall({ action: "listProducts", org: "club" })).body.products.find(p => p.productId === pid);
    const note = () => $("prodFormMinQtyNote");
    const shown = () => note().style.display !== "none" && note().textContent.trim() !== "";
    const polo = await productOf("polo");
    ok("(the polo: sizes S and M, breaks from 6 and 10 pieces, a minimum of 12)", polo.minQty === 12 && polo.qtyBreaks.length === 2);
    aw.renderProductForm(appEl(), "club", polo); await pause(80);
    ok("the box 'Minimum order (pieces)' shows the saved 12, 2 to 1,000, empty for none", $("prodFormMinQty").value === "12" && $("prodFormMinQty").min === "2" && $("prodFormMinQty").max === "1000" &&
      /Minimum order \(pieces\)/.test($("minQtySection").textContent) && $("prodFormMinQty").placeholder === "None");
    ok("…with what it does: online orders held to it, Local sales, Edit items and quotes only warned", /all sizes and colors together/.test($("prodFormMinQtyHelp").textContent) &&
      /Local sales, Edit items and quotes aren't held to it/.test($("prodFormMinQtyHelp").textContent) && $("prodFormMinQty").getAttribute("aria-describedby") === "prodFormMinQtyHelp");
    ok("two breaks below the minimum: one note naming both, plural, in a status line", shown() && note().getAttribute("role") === "status" &&
      note().textContent === "Quantity breaks from 6, 10 pieces are below the minimum of 12. That's allowed, but online orders always start at 12, so they only matter for staff orders.");
    type($("prodFormMinQty"), 8);
    ok("a minimum of 8: one break below it, singular", note().textContent === "The quantity break from 6 pieces is below the minimum of 8. That's allowed, but online orders always start at 8, so it only matters for staff orders.");
    type($("prodFormMinQty"), 6);
    ok("a minimum of 6: a break AT the minimum isn't below it, no note", !shown());
    type($("prodFormMinQty"), "");
    ok("no minimum: no note", !shown());
    type($("prodFormMinQty"), 5);
    const brk = ad.querySelectorAll("#qtyBreakRows .qtyBreakMin")[0]; brk.value = "3"; fire(brk, "input");
    ok("a break typed down to 3 (minimum 5): the note follows the break as it's typed", note().textContent.startsWith("The quantity break from 3 pieces is below the minimum of 5."));
    brk.value = "6"; fire(brk, "change");
    ok("…and goes when the break is back at 6", !shown());
    type($("prodFormMinQty"), 101);
    ok("two sizes: 101 can't be reached online (50 of each, 2 choices, 100 pieces at most)",
      note().textContent.endsWith(" Customers can order at most 50 of each size and color online — 2 choices, 100 pieces at most — so this minimum can't be reached."));
    aw.eval('window._prodDecoProduct = Object.assign({}, window._prodDecoProduct, { garmentColors: ["Navy", "Red"] })');
    type($("prodFormMinQty"), 150);
    ok("two sizes in two colors: 150 can be reached (4 choices, 200 at most)", !/can't be reached/.test(note().textContent));
    type($("prodFormMinQty"), 201);
    ok("…201 can't: 4 choices, 200 pieces at most", /4 choices, 200 pieces at most/.test(note().textContent));
    type($("prodFormMinQty"), 7);
    const both = () => { const b = ad.querySelectorAll("#qtyBreakRows .qtyBreakMin")[1]; b.value = "4"; fire(b, "input"); };
    aw.eval('window._prodDecoProduct = Object.assign({}, window._prodDecoProduct, { garmentColors: [] })');
    type($("prodFormMinQty"), 120); both();
    ok("both notes at once: the breaks below it, then the one it can't reach", /^Quantity breaks from 6, 4 pieces are below the minimum of 120\..* Customers can order at most 50 of each size and color online — 2 choices, 100 pieces at most/.test(note().textContent));
    const mode = $("prodFormPricingMode");
    if (mode) { mode.value = "flat"; fire(mode, "change"); }
    ok("the pricing mode switched to one price: one choice, so the one-size warning", !!mode && note().textContent.includes("Customers can order at most 50 of one size online, so this minimum can't be reached with one size."));
    mode.value = "sized"; fire(mode, "change");
    const sz = $("prodFormSize-M"); sz.value = ""; fire(sz, "input");
    ok("a size price cleared (that size not offered): the count follows (one choice left)", note().textContent.includes("at most 50 of one size online"));
    sz.value = "30"; fire(sz, "input");
    both(); const b2 = ad.querySelectorAll("#qtyBreakRows .qtyBreakMin")[1]; b2.value = "10"; fire(b2, "input");

    // What Save sends.
    const tries = [["1", "below 2"], ["1001", "over 1,000"], ["2.5", "not whole"]];
    for (const [v, what] of tries) {
      $("prodFormMinQty").value = v;
      ok(`${what} (${v}): refused, the cursor put back in the box`, JSON.stringify(Object.keys(aw.readMinQty_())) === JSON.stringify(["error", "focus"]) &&
        aw.readMinQty_().error === "The minimum order is a whole number of pieces from 2 to 1,000 — leave it empty for none." && aw.readMinQty_().focus === $("prodFormMinQty"));
    }
    ok("empty: none (null)", ($("prodFormMinQty").value = "", JSON.stringify(aw.readMinQty_()) === '{"minQty":null}'));
    ok("2 and 1,000 are the ends", ($("prodFormMinQty").value = "2", aw.readMinQty_().minQty === 2) && ($("prodFormMinQty").value = "1000", aw.readMinQty_().minQty === 1000));
    $("prodFormMinQty").value = "0"; sent.length = 0;
    ad.querySelector('[data-admin-action="submitProductForm"]').click(); await pause(150);
    ok("Save with a bad minimum: the error on the form, nothing sent, the box focused", !sent.some(b => b.action === "updateProduct") &&
      /whole number of pieces from 2 to 1,000/.test($("prodFormError").textContent) && ad.activeElement === $("prodFormMinQty"));
    $("prodFormMinQty").value = "24"; sent.length = 0;
    ad.querySelector('[data-admin-action="submitProductForm"]').click();
    await wait(() => sent.some(b => b.action === "updateProduct")); await pause(150);
    ok("Save with 24: sent as minQty 24 and saved", lastSent("updateProduct").minQty === 24 && (await productOf("polo")).minQty === 24);
    aw.renderProductForm(appEl(), "club", await productOf("polo")); await pause(80);
    $("prodFormMinQty").value = ""; sent.length = 0;
    ad.querySelector('[data-admin-action="submitProductForm"]').click();
    await wait(() => sent.some(b => b.action === "updateProduct")); await pause(150);
    ok("Save with the box emptied: sent as null, and the product has no minimum", lastSent("updateProduct").minQty === null && (await productOf("polo")).minQty === null);

    const old = Object.assign({}, await productOf("tee")); delete old.minQty;
    aw.renderProductForm(appEl(), "club", old); await pause(80);
    ok("a product from a server older than the minimum (no minQty field): no box, and Save sends nothing about it", !$("prodFormMinQty") && !$("minQtySection") && aw.readMinQty_() === null);
    aw.renderProductForm(appEl(), "club", null); await pause(80);
    ok("a new product: the box, empty", !!$("prodFormMinQty") && $("prodFormMinQty").value === "" && !shown());
    const esc = Object.assign({}, await productOf("tee"), { minQty: '12"><b id="x">' });
    aw.renderProductForm(appEl(), "club", esc); await pause(80);
    ok("a minimum is put in the box as text (no markup from it)", !$("x") && !!$("prodFormMinQty"));

    // The staff windows' warning (Local sale, Edit items, quotes) is worked out by the page from the products it has.
    const prods = [{ productId: "tee", name: NASTY, minQty: 12 }, { productId: "polo", name: "Club Polo", minQty: 2 }, { productId: "cap", name: "Club Cap", minQty: null }];
    const pieces = new aw.Map([["tee", 1], ["polo", 2], ["cap", 1], ["gone", 3]]);
    ok("staff warning: one line per product under its minimum, 'piece' for one", JSON.stringify(aw.minQtyWarnings_(pieces, prods)) === JSON.stringify([`Below the shop's minimum of 12: ${NASTY} has 1 piece.`]));
    ok("…plural, and the products may come keyed by id", JSON.stringify(aw.minQtyWarnings_(new aw.Map([["tee", 5]]), { tee: { id: "tee", name: "Club Tee", minQty: 12 } })) === JSON.stringify(["Below the shop's minimum of 12: Club Tee has 5 pieces."]));
    ok("…none for 0 pieces, at the minimum, or with no minimum", aw.minQtyWarnings_(new aw.Map([["tee", 0], ["polo", 2], ["cap", 1]]), prods).length === 0);
    const el = ad.createElement("div");
    aw.minQtyNoteShow_(el, pieces, prods);
    ok("…shown as text, saying the online rule doesn't hold this order", el.textContent === `Below the shop's minimum of 12: ${NASTY} has 1 piece. Online orders are held to it; this one isn't.` && !el.querySelector("b") && el.style.display === "");
    aw.minQtyNoteShow_(el, new aw.Map(), prods);
    ok("…and hidden when nothing is under", el.style.display === "none" && el.textContent === "");
    ok("…a window with no note box is left alone", (aw.minQtyNoteShow_(null, pieces, prods), true));
  }

  // ======================================================================================================
  console.log("\n=== 3. Global settings: other states' sales tax, and the customer email switches ===");
  {
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }] });
    const open = async () => { await aw.renderGlobalSettings(appEl()); await wait(() => !!$("gTaxStatesBox")); await pause(50); };
    const rows = () => [...ad.querySelectorAll("#gTaxStates .gTaxStateRow")];
    const save = async () => { sent.length = 0; await aw.submitGlobalSettings(); await pause(100); return lastSent("saveGlobalSettingsAll"); };
    await open();
    ok("Sales tax shows 'Other states you collect in' under the home state (US region)", $("gTaxStatesBox").style.display !== "none" && /Other states you collect in/.test($("gTaxStatesBox").textContent));
    ok("…saying: only registered states, each at the rate typed, any other state untaxed, pickup at the home rate, no local rates",
      /registered to collect/.test($("gTaxStatesBox").textContent) && /any other state carries no tax/.test($("gTaxStatesBox").textContent) &&
      /pickup is taxed at the home rate/.test($("gTaxStatesBox").textContent) && /local and county rates aren't added/.test($("gTaxStatesBox").textContent));
    ok("the saved Indiana at 7%: one row, the state chosen and its rate", rows().length === 1 && rows()[0].querySelector(".gTaxStateCode").value === "IN" && rows()[0].querySelector(".gTaxStateRate").value === "7");
    ok("…the state list is every state plus DC, after a blank 'State…' (51 + 1 choices)", rows()[0].querySelector(".gTaxStateCode").options.length === 52 &&
      rows()[0].querySelector(".gTaxStateCode").options[0].textContent === "State…" && [...rows()[0].querySelector(".gTaxStateCode").options].some(o => o.value === "DC"));
    ok("…the rate box: 0 to 15, labelled with the state", rows()[0].querySelector(".gTaxStateRate").min === "0" && rows()[0].querySelector(".gTaxStateRate").max === "15" &&
      rows()[0].querySelector(".gTaxStateRate").getAttribute("aria-label") === "IN tax rate (%)");
    ok("…Add a state and Remove need Global settings edit", $("gTaxStateAdd").dataset.need === "settings.global:edit" && rows()[0].querySelector('[data-admin-action="taxStateRemove_"]').dataset.need === "settings.global:edit");
    $("gTaxStateAdd").click(); await pause(10);
    ok("Add a state: a new empty row, its state choice focused", rows().length === 2 && rows()[1].querySelector(".gTaxStateCode").value === "" && rows()[1].querySelector(".gTaxStateRate").value === "" &&
      ad.activeElement === rows()[1].querySelector(".gTaxStateCode") && rows()[1].querySelector(".gTaxStateRate").getAttribute("aria-label") === "State tax rate (%)");
    ok("a row left blank isn't sent", JSON.stringify(aw.taxStatesCollect_()) === JSON.stringify([{ state: "IN", ratePercent: 7 }]));
    rows()[1].querySelector(".gTaxStateCode").value = "OH";
    ok("a state with no rate yet is sent with an empty rate (for the server to refuse)", JSON.stringify(aw.taxStatesCollect_()[1]) === JSON.stringify({ state: "OH", ratePercent: "" }));
    rows()[1].querySelector(".gTaxStateRate").value = "5.75";
    ok("…with its rate, as a number", JSON.stringify(aw.taxStatesCollect_()) === JSON.stringify([{ state: "IN", ratePercent: 7 }, { state: "OH", ratePercent: 5.75 }]));
    let b = await save();
    ok("Save sends the list with the sales tax", !!b && JSON.stringify(b.settings.salesTax.states) === JSON.stringify([{ state: "IN", ratePercent: 7 }, { state: "OH", ratePercent: 5.75 }]));
    ok("…and the server keeps both (rates in basis points)", JSON.stringify((await L.getSalesTaxSettings(d1)).states) === JSON.stringify([{ state: "IN", rateBps: 700 }, { state: "OH", rateBps: 575 }]));
    await open();
    ok("opened again: both rows", rows().map(r => r.querySelector(".gTaxStateCode").value + "=" + r.querySelector(".gTaxStateRate").value).join() === "IN=7,OH=5.75");
    rows()[0].querySelector('[data-admin-action="taxStateRemove_"]').click(); await pause(10);
    ok("Remove takes its row off the page", rows().length === 1 && rows()[0].querySelector(".gTaxStateCode").value === "OH");
    $("gTaxStateAdd").click(); await pause(10);
    rows()[1].querySelector(".gTaxStateCode").value = "IL"; rows()[1].querySelector(".gTaxStateRate").value = "6";
    b = await save();
    ok("the home state typed as another state: the server refuses, the page says why, nothing changes",
      !!b && /\S/.test(($("globalSettingsError") || {}).textContent || "") && JSON.stringify((await L.getSalesTaxSettings(d1)).states) === JSON.stringify([{ state: "IN", rateBps: 700 }, { state: "OH", rateBps: 575 }]));
    rows()[1].remove();
    b = await save();
    ok("with the bad row gone, Save takes Indiana off (only Ohio left)", JSON.stringify((await L.getSalesTaxSettings(d1)).states) === JSON.stringify([{ state: "OH", rateBps: 575 }]));

    const country = $("gLocaleCountry");
    ok("(the Region country box is on the page)", !!country);
    country.value = "OTHER"; fire(country, "change"); await pause(10);
    ok("Region outside the US: the other states box hides", $("gTaxStatesBox").style.display === "none");
    ok("…and Save leaves the saved list alone (no states sent)", aw.taxStatesCollect_() === null);
    country.value = "US"; fire(country, "change"); await pause(10);
    ok("back to the US: the box shows again", $("gTaxStatesBox").style.display === "");
    ok("a page without the box sends no list", (() => { const box = $("gTaxStatesBox"); box.id = "gone"; const r = aw.taxStatesCollect_(); box.id = "gTaxStatesBox"; return r === null; })());
    const tmp = ad.createElement("div"); tmp.innerHTML = aw.taxStateRowHtml_('<b id="x1">', '7"><i id="x2">');
    ok("a row is drawn as text: a strange state or rate makes no markup", !tmp.querySelector("#x1") && !tmp.querySelector("#x2") && tmp.querySelector(".gTaxStateCode").value === "");
    tmp.innerHTML = aw.taxStateRowHtml_("wi", 5);
    ok("…a state in small letters is chosen all the same", tmp.querySelector(".gTaxStateCode").value === "WI" && tmp.querySelector(".gTaxStateRate").value === "5");
    ok("…a missing rate draws an empty box", (tmp.innerHTML = aw.taxStateRowHtml_("WI", null), tmp.querySelector(".gTaxStateRate").value === ""));
    ok("Add a state with no list on the page does nothing", (() => { const g = $("gTaxStates"); g.id = "gone2"; aw.taxStateAdd_(); g.id = "gTaxStates"; return rows().length === 1; })());

    // Customer emails: the switches moved to Communications; Global settings keeps the explanation and a link there.
    ok("Global settings has no email switches any more: Customer emails points to Communications", !$("gEmailReadyForPickup") && !$("gEmailShipped") && !$("gEmailAttachPdf") &&
      !!$("gs-email") && !!appEl().querySelector('a[href="#comms"]') && /Communications/.test(appEl().textContent));
    const owner = null;   // (the page draws the defaults when it has nothing else)
    ok("Communications has the switches: 'Send the “Ready for pickup” email' and 'Send the “Your order has shipped” email', both on by default",
      (() => { const host = ad.createElement("div"); host.innerHTML = aw.commsSettingsHtml_(owner || { rollUp: true, sendQuiet: true, expenseAlone: true, live: {}, inRollUp: {} }, { attachPdf: true, readyForPickup: true, shipped: true });
        const q = (id) => host.querySelector("#" + id);
        return q("commsPickup").checked && q("commsShipped").checked && !q("commsPickup").disabled && !q("commsShipped").disabled &&
          /Send the “Ready for pickup” email/.test(q("commsPickup").parentElement.textContent) && /Send the “Your order has shipped” email/.test(q("commsShipped").parentElement.textContent) &&
          /“Send the pickup email again” on the order works even when this is off/.test(host.textContent) && /the carrier first scans the package/.test(host.textContent); })());
    // Switch one off and save: the customer switches go to updateEmailSettings (with the PDF one), the rest to updateOwnerEmailSettings.
    appEl().innerHTML = aw.commsSettingsHtml_({ rollUp: true, sendQuiet: true, expenseAlone: true, live: { orders: false, payments: false, refunds: false, disputes: false, design: false, quote: false, invoice: false, giftCards: false },
      inRollUp: Object.fromEntries(aw.eval('[...COMMS_LIVE_, ...COMMS_DAILY_].map(x => x[0])').map(k => [k, true])) }, { attachPdf: true, readyForPickup: true, shipped: true });
    aw.commsSettingsChanged_(true);
    $("commsPickup").checked = false;
    sent.length = 0; await aw.commsSaveSettings_($("commsSaveBtn")); await pause(100);
    const sentEmail = lastSent("updateEmailSettings");
    ok("Ready for pickup switched off: Save sends all four customer switches", !!sentEmail && JSON.stringify(sentEmail.emailSettings) === JSON.stringify({ attachPdf: true, paymentReceived: true, readyForPickup: false, shipped: true }));
    ok("…and yours go to updateOwnerEmailSettings in the same Save", !!lastSent("updateOwnerEmailSettings") && lastSent("updateOwnerEmailSettings").settings.rollUp === true);
    const es = (await adminCall({ action: "getEmailSettings" })).body.emailSettings;
    ok("…and it's saved", es.readyForPickup === false && es.shipped === true);
    appEl().innerHTML = aw.commsSettingsHtml_({ rollUp: true, sendQuiet: true, expenseAlone: true, live: {}, inRollUp: {} }, { attachPdf: true, readyForPickup: true, shipped: true });
    $("commsPickup").checked = true; $("commsShipped").checked = false; sent.length = 0;
    await aw.commsSaveSettings_($("commsSaveBtn")); await pause(100);
    ok("Shipped switched off too: saved", (await adminCall({ action: "getEmailSettings" })).body.emailSettings.shipped === false && es.readyForPickup === false);
    aw.eval(roles.asRole("manager"));
    const box = ad.createElement("div"); box.innerHTML = aw.commsSettingsHtml_({ rollUp: true, sendQuiet: true, expenseAlone: true, live: {}, inRollUp: {} }, { attachPdf: true, readyForPickup: false, shipped: true });
    ok("a role that can't change Global settings sees the customer switches greyed out (as saved)", box.querySelector("#commsPickup").disabled && box.querySelector("#commsShipped").disabled &&
      !box.querySelector("#commsPickup").checked && box.querySelector("#commsShipped").checked && !box.querySelector("#commsRollUp").disabled);
    aw.eval(roles.asRole("admin"));
    ok("only an Admin may change the email settings", roles.lowest("updateEmailSettings") === "admin");

    // The preview: "Ready for pickup" among the emails.
    aw.showEmailPreview_({}); await pause(50);
    const kind = ad.getElementById("epKind");
    ok("Preview emails lists Ready for pickup", [...kind.options].map(o => o.textContent).join("|") === "Order received|Payment received|Invoice|Shipped|Ready for pickup");
    kind.value = "ready"; ad.getElementById("epExample").value = "pickup"; fire(kind, "change");
    await wait(() => /ready for pickup/i.test(ad.getElementById("epSubject").textContent)); await pause(30);
    ok("…its preview is the pickup email (subject 'Your order is ready for pickup — …'), from the server", lastSent("previewCustomerEmail").kind === "ready" &&
      /^Your order is ready for pickup — /.test(ad.getElementById("epSubject").textContent) && !ad.getElementById("epErr").textContent);
    ok("…with no 'No PDF attached' line (it never carries one)", ad.getElementById("epAttach").textContent === "");
    kind.value = "received"; fire(kind, "change"); await wait(() => /No PDF attached|Attached/.test(ad.getElementById("epAttach").textContent));
    ok("(the Order received preview does say whether a PDF is attached)", /No PDF attached|Attached:/.test(ad.getElementById("epAttach").textContent));
    const close = ad.getElementById("epClose"); if (close) close.click();
  }

  // ======================================================================================================
  console.log("\n=== 4. Orders: Ready for pickup, Picked up, the pickup email again ===");
  {
    const line = { productId: "tee", name: "Club Tee", type: "shirt", size: "", qty: 2, unitPrice: 20, personalizationFee: 0 };
    const place = async (orderId, addr, placedAt) => {
      await L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt, ...(addr ? { shippingAddress: addr } : {}) }, [line]);
      const o = await L.getOrderById(d1, orderId);
      await adminCall({ action: "addPayment", org: "club", orderId, amount: o.total, method: "Check", at: placedAt });
    };
    const addr = { name: "Pat Example", line1: "1 Main St", city: "Indianapolis", state: "IN", zip: "46201" };
    // Placed at the edges of the business day in Chicago (00:00:30 and 23:59:30 local).
    await place("PU-1", null, "2026-11-10T06:00:30.000Z");
    await place("PU-2", null, "2026-11-11T05:59:30.000Z");
    await place("PU-3", null, "2026-11-12T15:00:00.000Z");
    await place("SH-1", addr, "2026-11-12T16:00:00.000Z");
    d1._raw.exec(`UPDATE orders SET manufacturedAt = '2026-11-13T15:00:00.000Z', qaPackedAt = '2026-11-13T16:00:00.000Z' WHERE orderId IN ('PU-1','PU-2','SH-1');
      UPDATE orders SET manufacturedAt = '2026-11-13T15:00:00.000Z' WHERE orderId = 'PU-3';`);
    const byId = async (ids) => (await adminCall({ action: "getOrdersByIds", org: "club", orderIds: ids })).body.orders;
    let [pu1, pu2, pu3, sh1] = await byId(["PU-1", "PU-2", "PU-3", "SH-1"]);
    ok("(the three without an address are pickup orders, paid; the fourth ships)", pu1.pickup === true && pu3.pickup === true && sh1.pickup === false && pu1.paid === true && sh1.paid === true);
    const org = { orgId: "club", name: "Example Club" };
    // What an order offers (orderActionList_, which the row's ⋯ menu is drawn from): the pieces the Action cell used to
    // stack, and the steps (setOrderStage_ items — the menu's step items, which the old stage dropdown offered).
    const cell = (o) => { const d = ad.createElement("div"); d.innerHTML = aw.orderActionList_(org, o, true).filter(a => a && a.cell === "action").map(a => a.html).join(""); return d; };
    const steps = (o) => aw.orderActionList_(org, o, false).filter(a => a && a.act === "setOrderStage_");
    // The later steps' choices (the early ones — digitizing, design — come and go with the order's needs).
    const stageOpts = (o) => steps(o).filter(a => ["qaPacked", "readyForPickup", "shipped", "delivered"].includes(a.data.stage)).map(a => a.data.stage + "=" + a.label + (a.enabled ? "" : " (off)"));
    ok("a pickup order after QA: the steps offered are Ready for pickup and Picked up, never Shipped", JSON.stringify(stageOpts(pu1)) === JSON.stringify(["readyForPickup=Mark ready for pickup", "delivered=Mark picked up"]));
    ok("an order that ships, after QA: Shipped and Delivered, no Ready for pickup", JSON.stringify(stageOpts(sh1)) === JSON.stringify(["shipped=Mark shipped", "delivered=Mark delivered"]));
    ok("a pickup order not QA'd yet: QA and packed only, no Ready for pickup", JSON.stringify(stageOpts(pu3)) === JSON.stringify(["qaPacked=Mark QA and packed"]));
    ok("not ready yet: no 'Send the pickup email again'", !cell(pu1).querySelector('[data-admin-action="resendPickupEmail_"]'));
    aw.eval(roles.asRole("production"));
    ok("Production (made → packed → out) gets Ready for pickup too", stageOpts(pu1).includes("readyForPickup=Mark ready for pickup") && roles.may("production", "setFulfillmentStage"));
    aw.eval(roles.asRole("admin"));

    // The orders page itself.
    await aw.renderAdminOrders(appEl(), org); await wait(() => !!ad.querySelector('tr[data-order="PU-1"]')); await pause(50);
    const bulkBtn = ad.querySelector('[data-admin-action="bulkSetFulfillmentStage"][data-stage="readyForPickup"]');
    ok("the bulk bar's Move to step has 'Ready for pickup', between QA & packed and Shipped, saying it's for pickup orders and emails them",
      !!bulkBtn && bulkBtn.textContent.trim() === "Ready for pickup" && /Pickup orders only/.test(bulkBtn.title) &&
      bulkBtn.previousElementSibling.dataset.stage === "qaPacked" && bulkBtn.nextElementSibling.dataset.stage === "shipped");
    const pageOrder = (id) => ((aw._ordersCache || {}).club || []).find(x => x.orderId === id);
    ok("the page's own order rows have the pickup choices (from the orders the server sent)",
      !!ad.querySelector('tr[data-order="PU-1"]') && !!pageOrder("PU-1") && steps(pageOrder("PU-1")).some(a => a.data.stage === "readyForPickup" && a.enabled));
    { const td = ad.querySelector('tr[data-order="PU-1"] td[data-action-td]');
      ok("…and the row itself shows one primary action and a ⋯ for the rest, no stage dropdown", !!td && td.querySelectorAll(".oa-primary").length === 1 && td.querySelectorAll(".oa-more").length === 1 &&
        td.querySelector(".oa-more").dataset.order === "PU-1" && !td.querySelector("select")); }

    // Mark ready, from the row's menu: its Mark ready for pickup item (the order's setOrderStage_ markup, put in the
    // document so the click goes through the page's own dispatcher, as the menu's items do).
    const asked = []; let answer = new Date(NOW).toISOString();
    aw.askWhen_ = async (m) => { asked.push(m); return answer; };
    const refreshed = [];
    const realRefresh = aw.refreshOrderRows_;
    aw.refreshOrderRows_ = async (o, ids) => { refreshed.push(ids.join()); return realRefresh(o, ids); };
    global.__mails.length = 0; toasts.length = 0; sent.length = 0;
    const stepHost = ad.createElement("div"); ad.body.append(stepHost);
    stepHost.innerHTML = steps(pageOrder("PU-1")).find(a => a.data.stage === "readyForPickup").html;
    stepHost.querySelector('[data-admin-action="setOrderStage_"][data-stage="readyForPickup"]').click();
    await wait(() => sent.some(b => b.action === "setFulfillmentStage")); await pause(100);
    stepHost.remove();
    ok("it asks when, saying the customer gets the pickup email unless it's switched off", asked[0] === "Mark order PU-1 as ready for pickup? The customer gets the “ready for pickup” email (unless it's switched off on Communications).");
    ok("…sends the stage with that time", lastSent("setFulfillmentStage").stage === "readyForPickup" && lastSent("setFulfillmentStage").at === new Date(NOW).toISOString());
    ok("…says 'Marked ready for pickup.'", toasts.some(x => x.m === "Marked ready for pickup." && !x.bad));
    ok("…and the customer got the email", global.__mails.length === 1 && /^Your order is ready for pickup — PU-1$/.test(global.__mails[0].subject) && global.__mails[0].to === "pat@example.com");
    await wait(() => refreshed.includes("PU-1"), 300); await pause(100);
    ok("a moment later the row is read again, showing when the email went", refreshed.includes("PU-1"));
    [pu1] = await byId(["PU-1"]);
    ok("(the order is ready for pickup, the email time stamped)", !!pu1.readyForPickupAt && !!pu1.readyEmailAt);
    // The row's Key dates: one line per step reached (its label, then its date); a step not reached has no line.
    const dateLine = (scope, field) => { const v = scope && scope.querySelector(`td.ot-dates [data-stage-td="${field}"]`); return v ? v.closest(".ot-date") : null; };
    const dateLabel = (line) => line ? line.querySelector(".ot-date-k").textContent.trim() : "";
    const puRow = ad.querySelector('tr[data-order="PU-1"]');
    ok("the Key dates read 'Ready for pickup 11/16/2026' until it's picked up (no Picked up line yet), and Next is 'Pickup'", !!dateLine(puRow, "readyForPickupAt") &&
      dateLabel(dateLine(puRow, "readyForPickupAt")) === "Ready for pickup" && puRow.querySelector('td.ot-dates [data-stage-td="readyForPickupAt"]').textContent.trim() === "11/16/2026" &&
      !dateLine(puRow, "deliveredAt") && puRow.querySelector("td.ot-next .ot-next-step").textContent.trim() === "Pickup");
    let resend = cell(pu1).querySelector('[data-admin-action="resendPickupEmail_"]');
    ok("'Send the pickup email again' is among the order's actions now, saying when it was last sent", !!resend && resend.textContent === "Send the pickup email again" &&
      /^Last sent /.test(resend.title) && resend.dataset.need === "orders.invoices:edit");
    ok("…'Not sent yet' when no email went", /Not sent yet/.test(cell(Object.assign({}, pu1, { readyEmailAt: null })).querySelector('[data-admin-action="resendPickupEmail_"]').title));
    ok("…none once picked up, voided, a test, or with no email on this install", !cell(Object.assign({}, pu1, { deliveredAt: t })).querySelector('[data-admin-action="resendPickupEmail_"]') &&
      !cell(Object.assign({}, pu1, { voidedAt: t })).querySelector('[data-admin-action="resendPickupEmail_"]') &&
      !cell(Object.assign({}, pu1, { isTest: true })).querySelector('[data-admin-action="resendPickupEmail_"]') &&
      (() => { const real = aw.adminDesktopNoEmail_; aw.adminDesktopNoEmail_ = () => true; const none = !cell(pu1).querySelector('[data-admin-action="resendPickupEmail_"]'); aw.adminDesktopNoEmail_ = real; return none; })());
    aw.eval(roles.asRole("production"));
    ok("…none for a role that can't send invoices and emails (Production)", !cell(pu1).querySelector('[data-admin-action="resendPickupEmail_"]'));
    aw.eval(roles.asRole("staff"));
    ok("…Back office has it", !!cell(pu1).querySelector('[data-admin-action="resendPickupEmail_"]') && roles.may("staff", "resendEmail"));
    aw.eval(roles.asRole("admin"));
    ok("ready: the steps now offer only Picked up", JSON.stringify(stageOpts(pu1)) === JSON.stringify(["delivered=Mark picked up"]));

    // Send it again.
    const confirms = []; let yes = false;
    aw.askConfirm_ = async (m) => { confirms.push(m); return yes; };
    global.__mails.length = 0; sent.length = 0;
    await aw.resendPickupEmail_("club", "PU-1");
    ok("Send again asks first; No sends nothing", confirms[0] === "Send the “ready for pickup” email for PU-1 to the customer again?" && !sent.some(b => b.action === "resendEmail") && global.__mails.length === 0);
    yes = true; toasts.length = 0;
    await adminCall({ action: "updateEmailSettings", emailSettings: { readyForPickup: false } });
    await aw.resendPickupEmail_("club", "PU-1"); await pause(50);
    ok("Yes: resendEmail which=readyForPickup — sent even with the switch off, and said so", JSON.stringify((({ action, which, org, orderId }) => ({ action, which, org, orderId }))(lastSent("resendEmail"))) ===
      JSON.stringify({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "PU-1" }) && global.__mails.length === 1 && toasts.some(x => x.m === "“Ready for pickup” email sent." && !x.bad));
    ok("…logged as 'Pickup email sent again'", audits("order.pickup_email_resent").length === 1 && aw.eval('AUDIT_ACTION_LABELS["order.pickup_email_resent"]') === "Pickup email sent again");
    toasts.length = 0;
    await aw.resendPickupEmail_("club", "PU-2"); await pause(50);
    ok("an order not marked ready: the server refuses and the page says why", toasts.some(x => x.bad && x.m === "Couldn't send the pickup email: Mark the order Ready for pickup first."));

    // The switch off: marking ready sends nothing.
    global.__mails.length = 0;
    const cb = ad.createElement("input"); cb.type = "checkbox"; cb.className = "order-select"; cb.dataset.order = "PU-2"; cb.checked = true;
    const cb2 = cb.cloneNode(); cb2.dataset.order = "SH-1"; cb2.checked = true;
    const holder = ad.createElement("div"); holder.append(cb, cb2); ad.body.append(holder);
    asked.length = 0; toasts.length = 0; sent.length = 0;
    await aw.bulkSetFulfillmentStage("club", "readyForPickup"); await pause(100);
    holder.remove();
    ok("bulk → Ready for pickup asks once for the time, in words", asked[0] === "Mark 2 orders as ready for pickup?");
    [pu2, sh1] = await byId(["PU-2", "SH-1"]);
    ok("…marks the pickup order and skips the one that ships", !!pu2.readyForPickupAt && !sh1.readyForPickupAt && lastSent("bulkSetFulfillmentStage").stage === "readyForPickup");
    ok("…with the email switched off, no email goes out", global.__mails.length === 0);
    await adminCall({ action: "updateEmailSettings", emailSettings: { readyForPickup: true } });

    // Picked up.
    asked.length = 0; sent.length = 0;
    await aw.setFulfillmentStage("club", "PU-1", "delivered"); await pause(50);
    ok("Picked up on a pickup order asks 'as picked up?'", asked[0] === "Mark order PU-1 as picked up?" && lastSent("setFulfillmentStage").stage === "delivered");
    asked.length = 0; answer = null; sent.length = 0;
    await aw.setFulfillmentStage("club", "SH-1", "delivered"); await pause(20);
    ok("an order that ships keeps 'as delivered?'; cancelled, nothing is sent", asked[0] === "Mark order SH-1 as delivered?" && !sent.some(b => b.action === "setFulfillmentStage"));
    asked.length = 0;
    await aw.setFulfillmentStage("club", "PU-3", "qaPacked");
    ok("…and other steps their own words ('as QA and packed?')", asked[0] === "Mark order PU-3 as QA and packed?");
    answer = new Date(NOW).toISOString();

    [pu1, pu2, pu3, sh1] = await byId(["PU-1", "PU-2", "PU-3", "SH-1"]);
    const rowsOf = (o) => { const tb = ad.createElement("tbody"); tb.innerHTML = aw.orderRowsHtml_([o], () => org, () => null, false); return tb; };
    ok("picked up: the Key dates have a 'Picked up 11/16/2026' line (after Ready for pickup), and Next no longer says 'Pickup'", (() => { const r = rowsOf(pu1), l = dateLine(r, "deliveredAt");
      return !!l && dateLabel(l) === "Picked up" && r.querySelector('td.ot-dates [data-stage-td="deliveredAt"]').textContent.trim() === "11/16/2026" && !!dateLine(r, "readyForPickupAt") &&
        r.querySelector("td.ot-next .ot-next-step").textContent.trim() !== "Pickup"; })());
    ok("an order not ready: no Ready for pickup line and no Delivered line in its Key dates", (() => { const r = rowsOf(sh1);
      return !!r.querySelector("td.ot-dates") && !dateLine(r, "readyForPickupAt") && !dateLine(r, "deliveredAt") && !/Ready for pickup/.test(r.querySelector("td.ot-dates").textContent); })());
    const card = (o) => { const d = ad.createElement("div"); d.innerHTML = aw.orderCardHtml_(o, org, null, false); return [...d.querySelectorAll("dt")].map(x => x.textContent); };
    ok("the phone card of a pickup order lists Ready for pickup and Picked up (no Delivered)", card(pu2).includes("Ready for pickup") && card(pu2).includes("Picked up") && !card(pu2).includes("Delivered"));
    ok("…of an order that ships: Shipped and Delivered, no Ready for pickup", card(sh1).includes("Delivered") && card(sh1).includes("Shipped") && !card(sh1).includes("Ready for pickup") && !card(sh1).includes("Picked up"));
    ok("…an order marked ready that later got an address still shows when it was ready", card(Object.assign({}, pu2, { pickup: false })).includes("Ready for pickup"));
    ok("the home page's status list knows Ready for pickup (after QA & packed)", JSON.stringify(aw.eval("DASH_STATUSES_").find(x => x[0] === "readyForPickupAt")) === JSON.stringify(["readyForPickupAt", "Ready for pickup"]) &&
      aw.eval("DASH_STATUSES_.findIndex(x => x[0] === 'readyForPickupAt') === DASH_STATUSES_.findIndex(x => x[0] === 'qaPackedAt') + 1"));

    // The Dates window.
    aw.eval("window._ordersCache = window._ordersCache || {}"); aw._ordersCache.club = [pu1, pu2, pu3, sh1];
    const dates = async (id) => { await aw.showOrderDates_("club", id); await pause(30); const rows = [...ad.querySelectorAll("tr[data-date-row]")]; return rows; };
    const closeModal = () => { const c = [...ad.querySelectorAll("button")].reverse().find(b => /^(Cancel|Close)$/.test(b.textContent.trim())); if (c) c.click(); };
    let drows = await dates("PU-2");
    const rdy = drows.find(r => r.dataset.dateRow === "readyForPickupAt");
    ok("Dates on a ready pickup order: a Ready for pickup row, after QA and packed, that can be changed", !!rdy && rdy.previousElementSibling.dataset.dateRow === "qaPackedAt" && !rdy.querySelector("input").disabled &&
      rdy.querySelector("td").textContent === "Ready for pickup");
    ok("…and Delivered reads Picked up", drows.find(r => r.dataset.dateRow === "deliveredAt").querySelector("td").textContent === "Picked up");
    closeModal(); await pause(20);
    drows = await dates("SH-1");
    ok("on an order never marked ready: no Ready for pickup row, Delivered as it was", !drows.some(r => r.dataset.dateRow === "readyForPickupAt") && drows.find(r => r.dataset.dateRow === "deliveredAt").querySelector("td").textContent === "Delivered");
    closeModal(); await pause(20);
    aw.eval(roles.asRole("staff", {})); aw.eval('adminPerms["orders.stepsLate"] = "none"');
    drows = await dates("PU-2");
    ok("a role without the later steps sees the Ready for pickup date but can't change it", drows.find(r => r.dataset.dateRow === "readyForPickupAt").querySelector("input").disabled &&
      /Your role can't change this step/.test(drows.find(r => r.dataset.dateRow === "readyForPickupAt").querySelector("input").title));
    closeModal(); await pause(20);
    aw.eval(roles.asRole("admin"));
    ok("Ready for pickup is one of the later steps (orders.stepsLate)", aw.eval("FULFILLMENT_LATE_").includes("readyForPickup") && aw.eval("FULFILLMENT_FIELD").readyForPickup === "readyForPickupAt");
    aw.refreshOrderRows_ = realRefresh;
  }

  // ======================================================================================================
  console.log("\n=== 5. The Shop rate page: equipment added here, people and pay, the home office ===");
  const cat = (name) => d1.q("SELECT id FROM expense_categories WHERE name = ?", name)[0].id;
  const addExpense = (date, desc, catName, cents) => d1._raw.run(
    "INSERT INTO expenses (expenseDate, description, categoryId, amountCents, businessUsePct, paidPersonally, createdAt, updatedAt) VALUES (?,?,?,?,100,1,?,?)",
    [date, desc, cat(catName), cents, t, t]);
  addExpense("2026-06-01", "Electric bill " + NASTY, "Shared home costs", 20000);
  addExpense("2026-03-01", "Website plan", "Software & subscriptions", 120000);
  {
    const saved = await adminCall({ action: "saveShopRate", shopRate: { hoursPerWeek: 20, weeksPerYear: 50, profitPct: 0,
      equipment: [{ id: "e1", name: NASTY, costCents: 500000, inServiceDate: "2025-01-01", years: 5 },
        { id: "e2", name: "Old press", costCents: 100000, inServiceDate: "2015-01-01", years: 2 },
        { id: "e3", name: "Heat press", costCents: 30000, inServiceDate: "2026-01-01", years: 3, alsoInExpenses: true }],
      people: [{ id: "p1", name: NASTY, annualPayCents: 3000000 }, { id: "p2", name: "Sam", annualPayCents: 1000000, hoursPerWeek: 10, weeksPerYear: 40 }],
      home: { totalSqFt: 2000, businessSqFt: 500, method: "actual", includeInTaxPacket: false,
        costs: [{ id: "h1", kind: "mortgage", label: "Mortgage " + NASTY, amountCents: 150000, per: "month" }, { id: "h2", kind: "insurance", label: "Home insurance", amountCents: 120000, per: "year" }] } } });
    ok("(saved: the actual method gives (12 × $1,500 + $1,200 + the $200 shared electric bill) × 25% = $4,850 a year)", saved.status === 200 && saved.body.shopRate.homeOffice === 4850);
    await aw.renderShopRate(appEl()); await wait(() => !!$("srHome")); await pause(50);
    const panel = $("srPanel");
    ok("every typed name is shown as text (no markup from it anywhere on the page)", ![...panel.querySelectorAll("b")].some(b => b.textContent === `Pat & "Co"`));

    // Equipment added here.
    const own = () => [...ad.querySelectorAll("#srOwnEquip tr.sr-own")];
    const yr = (i) => own()[i].querySelector(".sr-eperyear").textContent.trim();
    ok("'Added here': the three items, as saved", own().length === 3 && own()[0].querySelector(".sr-ename").value === NASTY && own()[0].querySelector(".sr-ecost").value === "5000" &&
      own()[0].querySelector(".sr-edate").value === "2025-01-01" && own()[0].querySelector(".sr-eyears").value === "5" && own()[2].querySelector(".sr-ealso").checked);
    ok("…a year each: $1,000.00 (cost ÷ years), 'not in this period' (its years used up), 'in expenses' (not counted twice)",
      yr(0) === "$1,000.00" && yr(1) === "not in this period" && yr(2) === "in expenses");
    ok("…its own heading, explanation and '+ Add equipment' (Shop rate edit)", /Added here/.test(panel.textContent) && /Tick Already in expenses for an item/.test(panel.textContent.replace(/\s+/g, " ")) &&
      $("srAddEquip").dataset.need === "finance.shoprate:edit");
    ok("the equipment total counts the one in service only ($1,000.00 a year; there are no capital expenses)", $("srEquipmentTotal").textContent === "$1,000.00");
    type(own()[0].querySelector(".sr-ecost"), "6000");
    ok("a cost typed: its year follows at once ($6,000 ÷ 5 = $1,200.00)", yr(0) === "$1,200.00");
    await wait(() => $("srEquipmentTotal").textContent === "$1,200.00", 100);
    ok("…and the server's total follows", $("srEquipmentTotal").textContent === "$1,200.00");
    own()[2].querySelector(".sr-ealso").checked = false; fire(own()[2].querySelector(".sr-ealso"), "change");
    ok("'Already in expenses' unticked: counted ($300 ÷ 3 = $100.00)", yr(2) === "$100.00");
    own()[2].querySelector(".sr-ealso").checked = true; fire(own()[2].querySelector(".sr-ealso"), "change");
    $("srAddEquip").click(); await pause(10);
    ok("+ Add equipment: an empty row, in service today, over 5 years, its name focused, '—' a year", own().length === 4 && own()[3].querySelector(".sr-ename").value === "" &&
      own()[3].querySelector(".sr-edate").value === "2026-11-16" && own()[3].querySelector(".sr-eyears").value === "5" && ad.activeElement === own()[3].querySelector(".sr-ename") && yr(3) === "—");
    ok("…an empty row isn't saved", aw.shopRateChoices_().equipment.length === 3);
    type(own()[3].querySelector(".sr-ename"), "Hooping station");
    ok("…a named one is, with its id, cost in cents and dates", JSON.stringify(aw.shopRateChoices_().equipment[3]) === JSON.stringify({ id: own()[3].dataset.id, name: "Hooping station", costCents: 0,
      inServiceDate: "2026-11-16", years: 5, alsoInExpenses: false }));
    own()[3].querySelector(".sr-edel").click(); await pause(10);
    ok("× takes the row away and puts the cursor on + Add equipment", own().length === 3 && ad.activeElement === $("srAddEquip"));
    ok("its × button is named for the item", own()[1].querySelector(".sr-edel").getAttribute("aria-label") === "Remove Old press");

    // People and pay.
    const people = () => [...ad.querySelectorAll("#srPeople tr.sr-person")];
    const f = (i, c) => people()[i].querySelector(c);
    ok("People and pay: one row each, the name as typed", people().length === 2 && f(0, ".sr-pname").value === NASTY && f(1, ".sr-pname").value === "Sam");
    ok("…the hourly worked out from the yearly over that person's hours: $30,000 ÷ (20 × 50) = 30.00; Sam's own 10 × 40 hours: $10,000 → 25.00",
      f(0, ".sr-phourly").value === "30.00" && f(1, ".sr-phourly").value === "25.00");
    ok("…blank hours show the shop's as a hint (20 a week, 50 weeks)", f(0, ".sr-phours").value === "" && f(0, ".sr-phours").placeholder === "20" && f(0, ".sr-pweeks").placeholder === "50");
    type(f(0, ".sr-phourly"), "40");
    ok("an hourly typed: the yearly follows (40 × 1,000 hours = 40000)", f(0, ".sr-pannual").value === "40000");
    type(f(0, ".sr-pannual"), "50000");
    ok("a yearly typed: the hourly follows (50.00)", f(0, ".sr-phourly").value === "50.00");
    type($("srHours"), "25");
    ok("the shop's hours changed: everyone on the shop's hours follows ($50,000 ÷ 1,250 = 40.00); Sam's own hours don't move him",
      f(0, ".sr-phourly").value === "40.00" && f(1, ".sr-phourly").value === "25.00" && f(0, ".sr-phours").placeholder === "25");
    type(f(1, ".sr-phours"), "20");
    ok("a person's own hours typed: their hourly follows ($10,000 ÷ (20 × 40) = 12.50)", f(1, ".sr-phourly").value === "12.50");
    type($("srHours"), ""); type($("srWeeks"), "");
    ok("no shop hours: no hourly for someone on the shop's hours ('—'), weeks hint back to 48", f(0, ".sr-phourly").value === "" && f(0, ".sr-phourly").placeholder === "—" && f(0, ".sr-pweeks").placeholder === "48");
    type(f(0, ".sr-phourly"), "99");
    ok("…and an hourly typed then can't make a yearly (it stays 50000)", f(0, ".sr-pannual").value === "50000");
    type($("srHours"), "20"); type($("srWeeks"), "50"); type(f(0, ".sr-pannual"), "30000"); type(f(1, ".sr-phours"), "10");
    await pause(450);
    ok("the rate's pay line says everyone's pay with two people", /\+ everyone's pay/.test($("srResult").textContent));
    const ch = aw.shopRateChoices_().people;
    ok("…what Save sends: each person's yearly pay in cents, their own hours only when typed, everyone's pay as the old 'your pay'",
      JSON.stringify(ch.map(p => [p.name, p.annualPayCents, p.hoursPerWeek, p.weeksPerYear])) === JSON.stringify([[NASTY, 3000000, null, null], ["Sam", 1000000, 10, 40]]) &&
      !("hoursPerWeek" in ch[0]) && aw.shopRateChoices_().ownerPayCents === 4000000);
    f(1, ".sr-pdel").click(); await pause(10);
    ok("× on Sam: gone, the cursor on + Add a person", people().length === 1 && ad.activeElement === $("srAddPerson"));
    await pause(450);
    ok("…one person left: the line is '+ pay'", /\+ pay/.test($("srResult").textContent) && !/everyone's pay/.test($("srResult").textContent));
    $("srAddPerson").click(); await pause(10);
    ok("+ Add a person: an empty row, the name focused, the shop's hours as hints", people().length === 2 && ad.activeElement === f(1, ".sr-pname") && f(1, ".sr-phours").placeholder === "20" && f(1, ".sr-pannual").value === "");
    ok("…an empty person isn't saved", aw.shopRateChoices_().people.length === 1);
    f(1, ".sr-pdel").click(); await pause(10);
    const tmp = ad.createElement("tbody");
    tmp.innerHTML = aw.shopRatePersonHtml_({ id: "p9", name: "Lee", userId: 99 }, { users: [{ id: 7, name: NASTY }] });
    ok("a person linked to a user no longer active: 'A user no longer active', kept selected", tmp.querySelector(".sr-puser").value === "99" &&
      tmp.querySelector(".sr-puser").selectedOptions[0].textContent === "A user no longer active" && tmp.querySelector(".sr-puser").options[1].textContent === NASTY);
    tmp.innerHTML = aw.shopRatePersonHtml_({ id: "p9", name: "Lee" }, { users: [] });
    ok("no users to link: no select", !tmp.querySelector(".sr-puser"));
    ok("an older saved setting with only 'your pay' reads as one person, You", JSON.stringify(aw.shopRatePeopleOf_({ ownerPayCents: 4500000 })) === JSON.stringify([{ id: "you", name: "You", annualPayCents: 4500000 }]) &&
      JSON.stringify(aw.shopRatePeopleOf_({})) === "[]");

    // The home office.
    const res = () => [...$("srHomeResult").querySelectorAll(".sr-fixed-line")].map(l => l.children[0].textContent + " = " + l.children[1].textContent);
    ok("Home office: the square feet as saved, 'Business share: 25%'", $("srHomeTotal").value === "2000" && $("srHomeBiz").value === "500" && $("srHomeShare").textContent === "Business share: 25%");
    ok("…the actual method chosen; the simplified note hidden; the costs not greyed", ad.querySelector('input[name="srHomeMethod"][value="actual"]').checked && $("srHomeSimpleNote").hidden && !$("srHomeActual").classList.contains("sr-dim"));
    const hc = [...ad.querySelectorAll("#srHomeCosts tr.sr-hcost")];
    ok("…the home's costs: kind, what (as text), amount, per", hc.length === 2 && hc[0].querySelector(".sr-hkind").value === "mortgage" && hc[0].querySelector(".sr-hlabel").value === "Mortgage " + NASTY &&
      hc[0].querySelector(".sr-hamt").value === "1500" && hc[0].querySelector(".sr-hper").value === "month" && hc[1].querySelector(".sr-hper").value === "year" && hc[1].querySelector(".sr-hkind").value === "insurance");
    ok("…the kinds offered", [...hc[0].querySelector(".sr-hkind").options].map(o => o.value).join() === "mortgage,rent,utilities,maintenance,insurance,propertyTax,hoa,other");
    const sh = [...$("srHomeShared").querySelectorAll("tr")];
    ok("…the period's shared home expense, listed with its category and the business share ($200.00 → $50.00)", sh.length === 1 &&
      sh[0].children[1].firstChild.textContent === "Electric bill " + NASTY && sh[0].children[1].querySelector(".sr-muted").textContent === "Shared home costs" &&
      sh[0].children[2].textContent === "$200.00" && sh[0].children[3].textContent === "$50.00" && !$("srHomeShared").querySelector("b"));
    ok("…the result, line by line", JSON.stringify(res()) === JSON.stringify(["The home's costs = $19,200.00 a year", "Shared home expenses = $200.00", "Together = $19,400.00",
      "Home office (business share, 25%) = $4,850.00 a year · $404.17 a month"]));
    ok("the running costs show the home office's share as its own line (from the server)", /Home office \(business share\)— from the Home office section below\$4,850\.00/.test($("srRunningFixed").textContent.replace(/\s+/g, " ").replace(/ (?=[—$])/g, "")));
    ok("…and the shared electric bill isn't a running cost of its own", ![...ad.querySelectorAll("#srRunning tr[data-cat]")].some(tr => /Shared home/.test(tr.textContent)));
    ok("unticked for the tax packet: the note says it's for the shop rate only", !$("srHomeTax").checked && !$("srHomeTaxNote").hidden && /isn't added to your tax packet/.test($("srHomeTaxNote").textContent));
    $("srHomeTax").checked = true; fire($("srHomeTax"), "change");
    ok("ticked: the note goes", $("srHomeTaxNote").hidden);
    const simple = ad.querySelector('input[name="srHomeMethod"][value="simplified"]'); simple.checked = true; fire(simple, "change");
    ok("the simplified method: its note shows and the actual costs grey out", !$("srHomeSimpleNote").hidden && $("srHomeActual").classList.contains("sr-dim") && /\$5 for each square foot/.test($("srHomeSimpleNote").textContent));
    ok("…500 sq ft counts as 300: $1,500.00 a year, $125.00 a month", JSON.stringify(res()) === JSON.stringify(["300 sq ft × $5 (simplified method) = $1,500.00 a year", "Home office (business share) = $1,500.00 a year · $125.00 a month"]));
    type($("srHomeBiz"), "200");
    ok("…200 sq ft: $1,000.00", res()[0] === "200 sq ft × $5 (simplified method) = $1,000.00 a year");
    type($("srHomeBiz"), "2500");
    ok("more business space than the home: said in red", /The business space can't be more than the whole home\./.test($("srHomeShare").textContent) && !!$("srHomeShare").querySelector(".sr-warn"));
    type($("srHomeTotal"), "");
    ok("no whole-home figure: 'Enter both to see the business share.'", $("srHomeShare").textContent === "Enter both to see the business share.");
    type($("srHomeTotal"), "2000"); type($("srHomeBiz"), "500");
    const actual = ad.querySelector('input[name="srHomeMethod"][value="actual"]'); actual.checked = true; fire(actual, "change");
    $("srAddHomeCost").click(); await pause(10);
    const hc2 = () => [...ad.querySelectorAll("#srHomeCosts tr.sr-hcost")];
    ok("+ Add a home cost: a row, its kind focused, per month", hc2().length === 3 && ad.activeElement === hc2()[2].querySelector(".sr-hkind") && hc2()[2].querySelector(".sr-hper").value === "month");
    hc2()[2].querySelector(".sr-hkind").value = "utilities"; type(hc2()[2].querySelector(".sr-hamt"), "100");
    ok("…$100 a month added: the costs a year follow at once ($20,400.00) and the share ($5,150.00)", res()[0] === "The home's costs = $20,400.00 a year" && /\$5,150\.00 a year/.test(res()[3]));
    hc2()[2].querySelector(".sr-hper").value = "year"; fire(hc2()[2].querySelector(".sr-hper"), "change");
    ok("…per year instead: $19,300.00", res()[0] === "The home's costs = $19,300.00 a year");
    ok("…what Save sends for it", JSON.stringify((({ kind, label, amountCents, per }) => ({ kind, label, amountCents, per }))(aw.shopRateChoices_().home.costs[2])) === JSON.stringify({ kind: "utilities", label: "", amountCents: 10000, per: "year" }));
    hc2()[2].querySelector(".sr-hdel").click(); await pause(10);
    ok("× on it: gone, the cursor on + Add a home cost, the figures back", hc2().length === 2 && ad.activeElement === $("srAddHomeCost") && res()[0] === "The home's costs = $19,200.00 a year");

    // Save, and a refusal.
    simple.checked = true; fire(simple, "change");
    type($("srHomeBiz"), "2500"); toasts.length = 0;
    $("srSave").click(); await wait(() => !!$("srError").textContent);
    ok("Save with more business space than the home: the server's reason under the page", $("srError").textContent === "The business area can't be more than the home's total area.");
    type($("srHomeBiz"), "500"); sent.length = 0;
    $("srSave").click(); await wait(() => toasts.some(x => /^Shop rate saved/.test(x.m)));
    const sv = lastSent("saveShopRate").shopRate;
    ok("Save sends the home office as typed: square feet, the method, the costs, the tick", sv.home.totalSqFt === 2000 && sv.home.businessSqFt === 500 && sv.home.method === "simplified" &&
      sv.home.includeInTaxPacket === true && sv.home.costs.length === 2 && sv.equipment.length === 3 && sv.people.length === 1);
    const back = (await adminCall({ action: "getShopRate" })).body;
    ok("…saved: the simplified method, ticked for the tax packet, $1,500 in the rate", back.input.home.method === "simplified" && back.input.home.includeInTaxPacket === true && back.shopRate.homeOffice === 1500);
    await pause(50);
    ok("the page is drawn again from the answer: simplified chosen, the tick on and its note hidden", ad.querySelector('input[name="srHomeMethod"][value="simplified"]').checked && $("srHomeTax").checked && $("srHomeTaxNote").hidden);
    ok("only an Admin opens the Shop rate", roles.lowest("getShopRate") === "admin" && roles.lowest("saveShopRate") === "admin");
    aw._sr.view = Object.assign({}, aw._sr.view, { home: Object.assign({}, aw._sr.view.home, { shared: [] }) });
    aw.shopRateHomeUpdate_(aw._sr.view);
    ok("no shared home expenses in the period: 'None in this period.'", $("srHomeShared").textContent.trim() === "None in this period.");
    await pause(450);   // (the page's last refresh lands before leaving it)
    // Typing and then leaving the page within the refresh's pause: the refresh finds no page and does nothing.
    let leftErr = null;
    const onLeft = (e) => { leftErr = e; };
    process.on("unhandledRejection", onLeft);
    const sentBefore = sent.length;
    type($("srHours"), "21");
    appEl().innerHTML = "";
    await pause(450);
    process.off("unhandledRejection", onLeft);
    ok("typing on the Shop rate and leaving within the pause: no error, and nothing sent", leftErr === null && sent.length === sentBefore);
  }

  // ======================================================================================================
  console.log("\n=== 6. Expense categories: Shared home ===");
  {
    await aw.renderExpenses(appEl()); await wait(() => !!$("expList") && !!$("expYear")); await pause(80);
    $("expYear").value = "2026"; $("expMonth").value = "";
    await aw.expLoad_(); await pause(30);
    const row = (desc) => [...ad.querySelectorAll("#expList tr[data-expense-row]")].find(tr => tr.textContent.includes(desc));
    const elec = row("Electric bill"), web = row("Website plan");
    ok("Expenses: an expense in a shared home category carries the 'Shared home' tag by its category", !!elec && !!elec.querySelector(".exp-tag-shared") &&
      elec.querySelector(".exp-tag-shared").textContent === "Shared home" && /only in the Shop rate's home office share/.test(elec.querySelector(".exp-tag-shared").title));
    ok("…others don't", !!web && !web.querySelector(".exp-tag-shared"));
    ok("…its description shown as text", elec.textContent.includes("Electric bill " + NASTY) && !elec.querySelector("td b"));
    ok("…and a note under the list says what the tag means, linking to the Shop rate's home office", [...$("expList").querySelectorAll(".admin-note")].some(n => /Shared home expenses are shared home costs/.test(n.textContent) && !!n.querySelector('a[href="#shoprate"]')));
    const opt = $("expCat") ? [...$("expCat").options].find(o => o.value === String(cat("Shared home costs"))) : null;
    ok("the category choice names it '(shared home)'", !!opt && opt.textContent === "Shared home costs (shared home)");

    aw.showExpenseCategoriesModal_(); await pause(40);
    const heads = [...ad.querySelectorAll("#expCatRows")].length && [...ad.querySelector("#expCatRows").closest("table").querySelectorAll("thead th")].map(th => th.textContent);
    ok("the categories window has a Shared home column, after Capital", Array.isArray(heads) && heads.indexOf("Shared home") === heads.indexOf("Capital") + 1);
    ok("…explained: a shared home cost, left out of the Shop rate's running costs, counted only in its home office share",
      /Shared home: a shared home cost \(less than 100% business use\)/.test(ad.body.textContent) && /left out of the Shop rate's running costs and counts only in its home office share/.test(ad.body.textContent));
    const catRow = (name) => [...ad.querySelectorAll("#expCatRows tr")].find(tr => tr.querySelector('[data-f="name"]') && tr.querySelector('[data-f="name"]').value === name);
    ok("…ticked on the built-in Shared home costs, not on others", catRow("Shared home costs").querySelector('[data-f="sharedHome"]').checked &&
      !catRow("Software & subscriptions").querySelector('[data-f="sharedHome"]').checked && catRow("Software & subscriptions").querySelector('[data-f="sharedHome"]').getAttribute("aria-label") === "Shared home cost (less than 100% business use)");
    const sw = catRow("Software & subscriptions");
    sw.querySelector('[data-f="sharedHome"]').checked = true; sent.length = 0;
    sw.querySelector("[data-save]").click();
    await wait(() => sent.some(b => b.action === "saveExpenseCategory")); await pause(60);
    ok("ticked and saved: Save sends sharedHome true, and it's saved", lastSent("saveExpenseCategory").category.sharedHome === true &&
      d1.q("SELECT sharedHome FROM expense_categories WHERE name = 'Software & subscriptions'")[0].sharedHome === 1);
    const sw2 = catRow("Software & subscriptions");
    ok("…the window draws it ticked", !!sw2 && sw2.querySelector('[data-f="sharedHome"]').checked);
    sw2.querySelector('[data-f="sharedHome"]').checked = false; sent.length = 0;
    sw2.querySelector("[data-save]").click();
    await wait(() => sent.some(b => b.action === "saveExpenseCategory")); await pause(60);
    ok("unticked and saved: false, and saved", lastSent("saveExpenseCategory").category.sharedHome === false &&
      d1.q("SELECT sharedHome FROM expense_categories WHERE name = 'Software & subscriptions'")[0].sharedHome === 0);
    const add = [...ad.querySelectorAll("#expCatRows tr")].find(tr => tr.querySelector('[data-save="new"]'));
    add.querySelector('[data-f="name"]').value = "Home internet " + NASTY; add.querySelector('[data-f="sharedHome"]').checked = true;
    const dt = add.querySelector('[data-f="deductionType"]'); if (dt) dt.value = "none";
    sent.length = 0; add.querySelector('[data-save="new"]').click();
    await wait(() => sent.some(b => b.action === "saveExpenseCategory")); await pause(60);
    ok("a new category added with the tick: saved as a shared home cost", d1.q("SELECT sharedHome FROM expense_categories WHERE name = ?", "Home internet " + NASTY).map(r => r.sharedHome).join() === "1");
    ok("…and its name is drawn as text in the window", !!catRow("Home internet " + NASTY) && ![...ad.querySelectorAll("#expCatRows b")].length);
    ok("an expense row that says sharedHome itself is tagged; one whose category isn't known isn't", aw.expSharedHome_({ sharedHome: true }) === true && aw.expSharedHome_({ categoryId: -5 }) === false && aw.expSharedHome_(null) === false);
    ok("who may change categories: Manager and Admin (not Back office or Production)", roles.may("manager", "saveExpenseCategory") && !roles.may("staff", "saveExpenseCategory") && !roles.may("production", "saveExpenseCategory"));
    const x = [...ad.querySelectorAll("button")].reverse().find(b => /^(Close|×|Done)$/.test(b.textContent.trim())); if (x) x.click();
  }

  // ======================================================================================================
  console.log("\n=== 7. The Sales tax report's returns by state, and the tax packet ===");
  {
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }] });
    const line = { productId: "tee", name: "Club Tee", type: "shirt", size: "", qty: 5, unitPrice: 20, personalizationFee: 0 };
    const ship = (state, zip) => ({ shippingAddress: { name: "Pat Example", line1: "1 Main St", city: "Example City", state, zip } });
    const put = (orderId, placedAt, extra) => L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt, ...extra }, [line]);
    await put("TX-IN", "2026-10-01T05:00:30.000Z", ship("IN", "46201"));   // the first minute of October 1 in Chicago
    await put("TX-OH", "2026-10-14T15:00:00.000Z", ship("OH", "43004"));
    await put("TX-IL", "2026-10-15T15:00:00.000Z", ship("IL", "60601"));
    await put("TX-PU", "2026-10-16T15:00:00.000Z", {});
    ok("(Indiana taxed at its 7% ($7.00), Ohio not at all, Illinois and pickup at the home 6.25% ($6.25 each))",
      (await L.getOrderById(d1, "TX-IN")).salesTax === 7 && (await L.getOrderById(d1, "TX-OH")).salesTax === 0 && (await L.getOrderById(d1, "TX-IL")).salesTax === 6.25 && (await L.getOrderById(d1, "TX-PU")).salesTax === 6.25);

    const csvs = [];
    aw.downloadCsv_ = (name, rows, cols) => { csvs.push({ name, rows, cols }); };
    const report = async (from, to) => {
      aw.renderSalesTaxReport(appEl()); await wait(() => !!$("taxFrom"));
      $("taxFrom").value = from; $("taxTo").value = to;
      $("taxFilters").dispatchEvent(new aw.Event("submit", { bubbles: true, cancelable: true }));
      await wait(() => !/Loading/.test($("taxResults").textContent) && $("taxResults").textContent.trim() !== ""); await pause(30);
    };
    await report("2026-10-01", "2026-10-31");
    const sum = $("taxResults").querySelector("table.taxStateReturns");
    const srow = (st) => sum && sum.querySelector(`tr[data-state="${st}"]`);
    const cells = (tr) => tr ? [...tr.children].map(td => td.textContent.trim()) : [];
    ok("Returns by state: one row per state collected in — the home state first, then each listed one", !!sum && [...sum.querySelectorAll("tbody tr")].map(tr => tr.dataset.state).join() === "IL,IN,WI" &&
      /Returns by state/.test($("taxResults").textContent));
    ok("…the home row: 'IL (home)', 6.25%, the tax from Illinois and pickup ($12.50)", cells(srow("IL"))[0] === "IL (home)" && cells(srow("IL"))[1] === "6.25%" && cells(srow("IL"))[3] === "$12.50");
    ok("…Indiana: 7%, $100.00 taxable, $7.00 collected, nothing refunded, no use tax, $7.00 due", JSON.stringify(cells(srow("IN")).slice(0, 7)) === JSON.stringify(["IN", "7%", "$100.00", "$7.00", "—", "—", "$7.00"]));
    ok("…each with a CSV button", [...sum.querySelectorAll("button.taxReturnCsv")].map(b => b.textContent.trim() + b.dataset.n).join() === "Download0,Download1,Download2");
    const inT = $("taxResults").querySelector('table.taxStateReturn[data-state="IN"]');
    ok("Indiana's own return: its heading with the rate, October's row and the total", !!inT && [...$("taxResults").querySelectorAll("h3")].some(h => h.textContent === "IN sales tax return (7%)") &&
      cells(inT.querySelector("tbody tr"))[0] === "Oct 2026" && cells(inT.querySelector("tbody tr"))[5] === "$7.00" && cells(inT.querySelector("tfoot tr"))[0] === "Total" && cells(inT.querySelector("tfoot tr"))[7] === "$7.00");
    ok("…Indiana's sale placed in the first minute of October 1 (Chicago) is in October", cells(inT.querySelector("tbody tr"))[1] === "$100.00");
    ok("Wisconsin (listed, nothing shipped there): 'No sales shipped to WI in this period.'", /No sales shipped to WI in this period\./.test($("taxResults").querySelector('table.taxStateReturn[data-state="WI"]').textContent));
    ok("no separate table for the home state (its return is the one above)", !$("taxResults").querySelector('table.taxStateReturn[data-state="IL"]'));
    const detail = [...$("taxResults").querySelectorAll("table")].find(tb => /Ship-to|State/.test(tb.querySelector("thead") ? tb.querySelector("thead").textContent : "") && /local \/ pickup/.test(tb.textContent));
    const stCells = detail ? [...detail.querySelectorAll("tbody tr")].map(tr => tr.children[1].textContent.trim()) : [];
    ok("Detail by ship-to state: each state with its rate on file, 'not collected' for Ohio, pickup as before",
      stCells.includes("IN · 7%") && stCells.includes("OH · not collected") && stCells.includes("IL · 6.25%") && stCells.includes("— (local / pickup)"));
    sum.querySelectorAll("button.taxReturnCsv")[1].click(); await pause(10);
    const c = csvs[0];
    ok("Download on Indiana: a CSV named for the state and the dates", !!c && c.name === "sales-tax-return-IN-2026-10-01-to-2026-10-31.csv");
    ok("…month by month, then the total, each row naming the state and its rate", !!c && c.rows.map(r => r.month).join() === "2026-10,Total" && c.rows.every(r => r.state === "IN" && r.ratePct === 7) && c.rows[1].taxCollected === 7);
    ok("…with every column of a return", !!c && c.cols.map(x => x[1]).join("|") === "State|Rate %|Month|Gross sales|Exempt sales|Out of state|Non-taxable|Taxable sales|Tax collected|Tax refunded|Use tax|Total due");

    // Indiana dropped from the list after taxing a sale there: its return stays, its rate no longer on file.
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "WI", rateBps: 500 }] });
    await report("2026-10-01", "2026-10-31");
    ok("a state taken off the list that still has tax collected keeps its return, rate 'not on file'", cells($("taxResults").querySelector('table.taxStateReturns tr[data-state="IN"]'))[1] === "not on file" &&
      [...$("taxResults").querySelectorAll("h3")].some(h => h.textContent === "IN sales tax return (not on file)"));
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [] });
    await report("2026-10-14", "2026-10-31");
    ok("only the home state (one return): no Returns by state section", !$("taxResults").querySelector("table.taxStateReturns") && !/Returns by state/.test($("taxResults").textContent));
    const detail2 = [...$("taxResults").querySelectorAll("table")].find(tb => /local \/ pickup/.test(tb.textContent));
    ok("…and no rates in the detail (no other states set up): the states alone", !!detail2 && ![...detail2.querySelectorAll("tbody tr")].some(tr => / · /.test(tr.children[1].textContent)));
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }] });
    ok("the Sales tax report is Manager's and Admin's", roles.lowest("getSalesTaxReport") === "manager");

    // The tax packet.
    const html = async (sections, from = "2026-06-01", to = "2026-10-31") => {
      const data = await aw.loadTaxPacket_(from, to);
      const d = ad.createElement("div"); d.innerHTML = aw.taxPacketHtml_(data, sections, { business: "Example Club", today: "2026-11-16" }).replace(/^[\s\S]*<body[^>]*>|<\/body>[\s\S]*$/g, "");
      return d;
    };
    const ALL = aw.eval("TAX_PACKET_SECTIONS_").map(x => x[0]);
    const sect = (d, title) => [...d.querySelectorAll("section")].find(x => x.querySelector("h1") && x.querySelector("h1").textContent.includes(title));
    const rowsOf = (tb) => [...tb.querySelectorAll("tr")].map(tr => [...tr.children].map(td => td.textContent.trim()));
    let p = await html(ALL);
    let ho = sect(p, "Home office");
    ok("ticked for the tax packet (simplified method, from the Shop rate): a Home office section", !!ho && ho.querySelector("h1").textContent === "Home office (business use of home)");
    ok("…method, whole home, business space, share", !!ho && JSON.stringify(rowsOf(ho.querySelector("table")).filter(r => r.length === 2 && r[0])) ===
      JSON.stringify([["Method", "Simplified method ($5 per sq ft, up to 300 sq ft)"], ["Whole home", "2,000 sq ft"], ["Used only for the business", "500 sq ft"], ["Business share", "25%"]]));
    ok("…no table of the home's costs (the simplified method doesn't use them)", !!ho && !/The home's costs for the year/.test(ho.textContent));
    ok("…Schedule C line 30: $1,500.00", !!ho && rowsOf(ho.querySelectorAll("table")[ho.querySelectorAll("table").length - 1]).some(r => r[0] === "30" && /Expenses for business use of the home/.test(r[1]) && r[2] === "$1,500.00"));
    ok("…the cover's figures list it, and its contents name it with Expenses",
      /Business use of home \(Schedule C line 30\)[^$]*\$1,500\.00/.test(p.querySelector("section").textContent) && [...p.querySelectorAll("ol li")].some(li => li.textContent === "Expenses by Schedule C line; home office"));
    ok("…printed right after the Expenses section", (() => { const ss = [...p.querySelectorAll("section")]; const i = ss.indexOf(ho); return i > 0 && /Expenses/.test(ss[i - 1].querySelector("h1").textContent); })());
    await adminCall({ action: "saveShopRate", shopRate: Object.assign({}, (await adminCall({ action: "getShopRate" })).body.input, { home: Object.assign({}, (await adminCall({ action: "getShopRate" })).body.input.home, { method: "actual" }) }) });
    p = await html(ALL); ho = sect(p, "Home office");
    const costs = ho && [...ho.querySelectorAll("table")].find(tb => /A year/.test(tb.textContent) && /Business share/.test(tb.querySelector("tr").textContent));
    ok("the actual method: the home's costs for the year, each a year and its business share, the shared expenses by category, a total",
      !!costs && JSON.stringify(rowsOf(costs).slice(1)) === JSON.stringify([["Mortgage " + NASTY, "$18,000.00", "$4,500.00"], ["Home insurance", "$1,200.00", "$300.00"], ["Shared home costs", "$200.00", "$50.00"], ["Total", "$19,400.00", "$4,850.00"]]));
    ok("…typed names as text", !!costs && !costs.querySelector("td b"));
    ok("…line 30: $4,850.00", rowsOf(ho.querySelectorAll("table")[ho.querySelectorAll("table").length - 1]).some(r => r[0] === "30" && r[2] === "$4,850.00"));
    p = await html(ALL.filter(k => k !== "expenses"));
    ok("Expenses not ticked: no Home office section, no line 30 on the cover", !sect(p, "Home office") && !/Schedule C line 30/.test(p.textContent));
    const so = sect(await html(ALL, "2026-10-01", "2026-10-31"), "sales & use tax");
    const other = so && [...so.querySelectorAll("h3")].find(h => h.textContent === "Other states");
    const otbl = other && other.nextElementSibling && other.nextElementSibling.nextElementSibling;
    ok("Sales & use tax: an Other states table — each other state's return, its rate, the sales shipped there", !!otbl && JSON.stringify(rowsOf(otbl)[1].slice(0, 2)) === JSON.stringify(["IN", "7%"]) && rowsOf(otbl)[1][6] === "$7.00");
    ok("…saying each files its own return and the figures above are the home state's", !!other && /files its own return/.test(other.nextElementSibling.textContent) && /IL's return/.test(other.nextElementSibling.textContent));
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [] });
    const so2 = sect(await html(ALL, "2026-10-01", "2026-10-31"), "sales & use tax");
    ok("…an Indiana no longer listed: 'not on file' for its rate", !![...so2.querySelectorAll("tr")].find(tr => tr.children[0] && tr.children[0].textContent === "IN" && tr.children[1].textContent === "not on file"));
    const so3 = sect(await html(ALL, "2026-06-01", "2026-06-30"), "sales & use tax");
    ok("…no other states with sales: no Other states table", !!so3 && ![...so3.querySelectorAll("h3")].some(h => h.textContent === "Other states"));
    const cur = (await adminCall({ action: "getShopRate" })).body.input;
    await adminCall({ action: "saveShopRate", shopRate: Object.assign({}, cur, { home: Object.assign({}, cur.home, { includeInTaxPacket: false }) }) });
    p = await html(ALL);
    ok("the Shop rate's tick off: no Home office in the packet at all", !sect(p, "Home office") && !/home office/i.test([...p.querySelectorAll("ol li")].map(li => li.textContent).join()));

    // The packet's reading of the server's figures.
    ok("taxPacketHomeOffice_: nothing for no figures", aw.taxPacketHomeOffice_(null) === null && aw.taxPacketHomeOffice_("x") === null);
    ok("…cents or dollars, a share as a fraction or a percent, square feet as an object or a number",
      JSON.stringify(aw.taxPacketHomeOffice_({ method: "actual", share: 0.125, sqFt: { total: 1600, business: 200 }, yearlyCents: 12345, lines: [{ label: "Rent", yearlyCents: 1200000, businessCents: 150000 }] })) ===
        JSON.stringify({ method: "actual", totalSqFt: 1600, businessSqFt: 200, sharePct: 12.5, yearly: 123.45, lines: [{ label: "Rent", yearly: 12000, business: 1500 }] }) &&
      JSON.stringify(aw.taxPacketHomeOffice_({ method: "simplified", share: 25, sqFt: 300, totalSqFt: 1200, yearly: 1500, lines: [{ description: "Gas", amount: 600, share: 150 }] })) ===
        JSON.stringify({ method: "simplified", totalSqFt: 1200, businessSqFt: 300, sharePct: 25, yearly: 1500, lines: [{ label: "Gas", yearly: 600, business: 150 }] }));
  }

  finished = true;
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
