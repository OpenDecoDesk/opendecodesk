process.env.TZ = "America/Chicago";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 10 in the admin pages, the parts the other tests leave unrun (a V8 coverage measurement found them):
//   1. Orders: "Send the pickup email again" clicked through the page's own click handling, and its failure with no
//      message; "Pulled from stock" in the stage menu; the bulk bar for a role without the later steps; a stage set
//      for an order the page has no list for; a receipt's free-shipping code from details with a nameless entry;
//      the Dates window's Manufactured row before the order is made.
//   2. Global settings: the other states' box outside the US, a states list that isn't a list, a state saved with
//      rateBps only; the email preview's "No PDF attached" note.
//   3. The shop form's access code helpers and the Minimum order helpers with parts of their form missing.
//   4. The Sales tax report's returns by state with a home return that has no state, its CSV, and a stale button.
//   5. The Shop rate page: an answer without equipment or a home, shared home expenses as the server may send them,
//      fields left empty, people linked to users, a refresh that fails or comes back after the page was left, the
//      clicks the panel ignores, removing a cost not in expenses.
//   6. Expenses: a depreciation expense's method, a type with no label, no shared home note; the tax packet's home
//      office in its other shapes and its Other states table with no home state.
//   7. Edit items and a quote with a line whose quantity isn't a number; a quote with no lines in the answer; the
//      quote page with an older admin.js (no minimum helper).
// The real admin.js and admin-quotes.js in jsdom, every call answered by the real orders.js on sql.js (every
// migration applied) unless a check scripts the answer. Invented data only; the clock is fixed at 2026-11-16 09:00
// in the business time zone (America/Chicago), on the server and in the page.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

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
  "return { ordersApi, createProduct, getOrderById, insertOrder };")();

global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
// The page gets the answer object itself (not a copy), so a check can hold on to what the page holds.
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
const gate = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-447", TIME_ZONE: "America/Chicago", RESEND_API_KEY: "re_test_447", FROM_EMAIL: "shop@example.com" };
  const t = "2026-10-01T15:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${t}','${t}',1);
    INSERT INTO customers (name, email, createdAt, updatedAt) VALUES ('Pat Example','pat@example.com','${t}','${t}');`);
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true });
  await L.createProduct(d1, "club", { productId: "polo", type: "shirt", name: "Club Polo", pricingMode: "sized", sizePricing: { S: 30, M: 30 }, visible: true, noDesignNeeded: true, noBlankNeeded: true, minQty: 12 });

  const adminCall = async (body) => {
    const waits = [];
    const res = await L.ordersApi({ env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };

  // The admin page in jsdom. `scripted` answers the next request for an action instead of the server (optionally
  // after a gate opens, or by failing); `tweaks` changes the server's next answer for an action.
  const adminJs = read("public/admin.js"), quotesJs = read("public/admin-quotes.js");
  const sent = [], scripted = [], tweaks = {};
  let inflight = 0;
  class Loader extends ResourceLoader {
    fetch(url) {
      const name = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1];
      if (name === "admin.js") return Promise.resolve(Buffer.from(adminJs));
      if (name === "admin-quotes.js") return Promise.resolve(Buffer.from(quotesJs));
      return Promise.resolve(Buffer.from(""));
    }
  }
  const avc = new VirtualConsole(); avc.sendTo(console, { omitJSDOMErrors: true });
  let pageErrors = 0;
  avc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) { pageErrors++; console.error(e); } });
  const adom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: avc, url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true,
    beforeParse(win) {
      win.Date = fixClock(win.Date);
      win.scrollTo = () => {};
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (!u.includes("/api/orders")) return reply(404, { status: "error", message: "not here" });
        sent.push(b); inflight++;
        try {
          const i = scripted.findIndex(s => s.action === b.action);
          if (i >= 0) {
            const s = scripted.splice(i, 1)[0];
            if (s.gate) await s.gate;
            if (s.throws != null) throw new Error(s.throws);
            return reply(s.status || 200, s.body);
          }
          const r = await adminCall(b);
          const tw = tweaks[b.action];
          if (tw) { delete tweaks[b.action]; return reply(r.status, tw(r.body)); }
          return reply(r.status, r.body);
        } finally { inflight--; }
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
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const idle = async () => { for (let calm = 0, i = 0; calm < 3 && i < 500; i++) { await pause(10); calm = inflight === 0 ? calm + 1 : 0; } };
  const lastSent = (action) => [...sent].reverse().find(b => b.action === action);
  const confirmBox = () => ad.querySelector(".confirm-modal");
  const answer = async (yes) => {
    await wait(() => !!confirmBox()); const box = confirmBox();
    const msg = box.dataset.message || text(box);
    box.querySelector(yes ? "#cmOk" : "#cmCancel").click(); await pause(30);
    return msg;
  };
  const org = { orgId: "club", name: "Example Club" };

  // ======================================================================================================
  console.log("=== 1. Orders ===");
  const line = { productId: "tee", name: "Club Tee", type: "shirt", size: "", qty: 2, unitPrice: 20, personalizationFee: 0 };
  const place = async (orderId, placedAt) => {
    await L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt }, [line]);
    const o = await L.getOrderById(d1, orderId);
    await adminCall({ action: "addPayment", org: "club", orderId, amount: o.total, method: "Check", at: placedAt });
  };
  await place("PU-1", "2026-11-10T15:00:00.000Z");
  await place("PU-2", "2026-11-11T15:00:00.000Z");
  await place("PU-3", "2026-11-12T15:00:00.000Z");
  d1._raw.exec(`UPDATE orders SET manufacturedAt = '2026-11-13T15:00:00.000Z', qaPackedAt = '2026-11-13T16:00:00.000Z' WHERE orderId IN ('PU-1','PU-2');
    UPDATE orders SET digitizingCompleteAt = '2026-11-12T16:00:00.000Z' WHERE orderId = 'PU-3';`);
  const byId = async (ids) => (await adminCall({ action: "getOrdersByIds", org: "club", orderIds: ids })).body.orders;
  const ready = await adminCall({ action: "setFulfillmentStage", org: "club", orderId: "PU-1", stage: "readyForPickup", at: new Date(NOW - 3600000).toISOString() });
  ok("(PU-1 is ready for pickup, its email sent; PU-2 is packed; PU-3 is paid and digitized, not made)", ready.status === 200 && global.__mails.length === 1);
  let [pu1, pu2, pu3] = await byId(["PU-1", "PU-2", "PU-3"]);
  {
    const refreshed = [];
    aw.refreshOrderRows_ = async (o, ids) => { refreshed.push(o + ":" + ids.join()); };
    // The order's actions (orderActionList_, which the row's ⋯ menu is drawn from: the pieces the Action cell used to
    // stack), put in the page so a click goes through its own button handling.
    appEl().innerHTML = `<div id="cellBox">${aw.orderActionList_(org, pu1, true).filter(a => a && a.cell === "action").map(a => a.html).join("")}</div>`;
    const btn = appEl().querySelector('[data-admin-action="resendPickupEmail_"]');
    ok("(the ready order's actions have 'Send the pickup email again')", !!btn && btn.dataset.order === "PU-1");
    global.__mails.length = 0; sent.length = 0; toasts.length = 0;
    btn.click();
    const asked = await answer(true);
    await idle(); await pause(20);
    ok("clicked through the page's own button handling: it asks first, naming the order", /^Send the “ready for pickup” email for PU-1 to the customer again\?/.test(asked));
    ok("…then sends resendEmail for the ready-for-pickup email of that order", !!lastSent("resendEmail") && lastSent("resendEmail").which === "readyForPickup" &&
      lastSent("resendEmail").orderId === "PU-1" && lastSent("resendEmail").org === "club");
    ok("…the customer gets it again, says so, and the row is read again", global.__mails.length === 1 && /^Your order is ready for pickup — PU-1$/.test(global.__mails[0].subject) &&
      toasts.some(x => x.m === "“Ready for pickup” email sent." && !x.bad) && refreshed.includes("club:PU-1"));

    // The server can't be reached and the error has no words of its own.
    global.__mails.length = 0; toasts.length = 0; refreshed.length = 0;
    scripted.push({ action: "resendEmail", throws: "" });
    appEl().querySelector('[data-admin-action="resendPickupEmail_"]').click();
    await answer(true); await idle(); await pause(20);
    ok("a failure with no message: 'Couldn't send the pickup email: unknown error', nothing sent, the row not read again",
      toasts.some(x => x.m === "Couldn't send the pickup email: unknown error" && x.bad) && global.__mails.length === 0 && !refreshed.length &&
      !toasts.some(x => /email sent/.test(x.m)));
    aw.refreshOrderRows_ = async () => {};
  }
  {
    // The steps an order offers: its setOrderStage_ items (the row's ⋯ menu's steps, which the old stage dropdown offered).
    const opts = (o) => aw.orderActionList_(org, o, false).filter(a => a && a.act === "setOrderStage_").map(a => a.data.stage + "=" + a.label);
    ok("an order filled from stock: the made step reads 'Pulled from stock'", opts(Object.assign({}, pu3, { allFromStock: true })).includes("manufactured=Pulled from stock"));
    ok("…an ordinary order's made step doesn't", opts(pu3).some(x => /^manufactured=/.test(x)) && !opts(pu3).includes("manufactured=Pulled from stock"));
  }
  {
    // A role with the early steps only: the bulk bar has no later-step buttons.
    aw.eval(roles.asRole("staff", {})); aw.eval('adminPerms["orders.stepsLate"] = "none"');
    await aw.renderAdminOrders(appEl(), org); await wait(() => !!ad.querySelector('tr[data-order="PU-1"]')); await pause(50);
    const bulk = (s) => ad.querySelector(`#bulkBar [data-admin-action="bulkSetFulfillmentStage"][data-stage="${s}"]`);
    ok("a role without the later steps: the bulk bar has no Ready for pickup, Manufactured, QA, Shipped or Delivered",
      !bulk("readyForPickup") && !bulk("manufactured") && !bulk("qaPacked") && !bulk("shipped") && !bulk("delivered"));
    ok("…but keeps the early steps (Blank ordered)", !!bulk("blankOrdered"));
    aw.eval(roles.asRole("admin"));
  }
  {
    // A stage set for an order the page holds no list for (a link, another page): it still asks, by the stage's own words.
    aw.eval("window._ordersCache = undefined");
    global.__mails.length = 0; sent.length = 0; toasts.length = 0;
    const p = aw.setFulfillmentStage("club", "PU-2", "readyForPickup");
    const asked = await answer(true); await p; await idle();
    ok("no list on the page: Ready for pickup still asks with its own words (the email, unless switched off)",
      /^Mark order PU-2 as ready for pickup\? The customer gets the “ready for pickup” email/.test(asked));
    ok("…and once answered the order is ready and the customer emailed", lastSent("setFulfillmentStage").stage === "readyForPickup" && !!(await byId(["PU-2"]))[0].readyForPickupAt &&
      global.__mails.some(m => /^Your order is ready for pickup — PU-2$/.test(m.subject)));
    const p2 = aw.setFulfillmentStage("club", "PU-2", "delivered");
    const asked2 = await answer(false); await p2;
    ok("…Delivered for it, with no list to say it's a pickup order, asks 'as delivered' (not 'picked up'); cancelled, nothing changes",
      /^Mark order PU-2 as delivered\?/.test(asked2) && !(await byId(["PU-2"]))[0].deliveredAt);
  }
  {
    const note = (o, codes) => aw.freeShipCodeNote_(o, codes);
    ok("a receipt's free-shipping note: details with a nameless entry still match the order's codes and name only the free-shipping one",
      note({ discountCodeDetails: [{ code: "SHIPFREE", freeShipping: true }, { freeShipping: true }, null] }, ["SHIPFREE", "", ""]) === " (code SHIPFREE)");
    ok("…details that don't match the order's codes: every code named, as before", note({ discountCodeDetails: [{ code: "OTHER", freeShipping: true }] }, ["SHIPFREE", "TEN"]) === " (SHIPFREE, TEN)");
  }
  {
    // The Dates window of an order not made yet: Manufactured can't be typed in (it's set by marking the order made).
    [pu3] = await byId(["PU-3"]);
    aw.eval("window._ordersCache = " + JSON.stringify({ club: [pu3] }));
    await aw.showOrderDates_("club", "PU-3"); await pause(20);
    const inp = ad.querySelector('.od-input[data-col="manufacturedAt"]');
    ok("Dates of an order not made: Manufactured is empty and greyed out, saying it's set by marking the order made, with no ✕",
      !!inp && inp.value === "" && inp.disabled && inp.title === "Set by marking the order made" && !ad.querySelector('.od-clear[data-col="manufacturedAt"]'));
    ok("…and no Ready for pickup row until it's ready", !ad.querySelector('.od-input[data-col="readyForPickupAt"]'));
    $("odCancel").click(); await pause(20);
  }

  // ======================================================================================================
  console.log("\n=== 2. Global settings ===");
  {
    scripted.push({ action: "getLocaleSettings", body: { status: "ok", locale: { country: "OTHER", timeZone: "America/Chicago" }, effectiveTimeZone: "America/Chicago" } });
    scripted.push({ action: "getSalesTaxSettings", body: { status: "ok", salesTax: { ratePercent: 13, jurisdiction: "Ontario", taxMode: "inclusive", states: "IN" } } });
    await aw.renderGlobalSettings(appEl()); await wait(() => !!$("gTaxStatesBox")); await pause(30);
    ok("outside the US: the other states' box is there but hidden", $("gTaxStatesBox").style.display === "none");
    ok("…and a states setting that isn't a list gives no rows", $("gTaxStates").querySelectorAll(".gTaxStateRow").length === 0);
    scripted.push({ action: "getSalesTaxSettings", body: { status: "ok", salesTax: { ratePercent: 6.25, jurisdiction: "IL", taxMode: "inclusive", states: [{ state: "IN", rateBps: 700 }, { state: "OH" }] } } });
    await aw.renderGlobalSettings(appEl()); await wait(() => !!$("gTaxStatesBox")); await pause(30);
    const rows = [...$("gTaxStates").querySelectorAll(".gTaxStateRow")].map(r => r.querySelector(".gTaxStateCode").value + "=" + r.querySelector(".gTaxStateRate").value);
    ok("in the US: shown, a state saved with rateBps only reads as percent (700 → 7), one with no rate as 0", $("gTaxStatesBox").style.display === "" && JSON.stringify(rows) === JSON.stringify(["IN=7", "OH=0"]));
  }
  {
    const r = await adminCall({ action: "updateEmailSettings", emailSettings: { attachPdf: false } });
    tweaks.previewCustomerEmail = (b) => { if (b.preview) b.preview.attachments = []; return b; };
    aw.showEmailPreview_();
    await wait(() => !!$("epSubject") && $("epSubject").textContent !== "…" && $("epSubject").textContent !== ""); await idle();
    ok("the email preview of 'Order received' with nothing attached says why (switched off, or shipping still to come)", r.status === 200 && $("epKind").value === "received" &&
      $("epAttach").textContent === "No PDF attached (switched off above, or the shipping cost is still to come).");
    $("epClose").click(); await pause(20);
  }

  // ======================================================================================================
  console.log("\n=== 3. The shop form and product form helpers ===");
  {
    const dv = ad.createElement("div"); dv.innerHTML = aw.orgAccessSectionHtml_({ accessCodeSet: true });
    ok("a code set with no date known: 'A code is set.' (no 'changed')", text(dv.querySelector("#orgFormAccessState span")) === "A code is set.");
    appEl().innerHTML = `<input type="checkbox" id="orgFormAccessOn">`;
    aw.wireOrgAccess_();
    $("orgFormAccessOn").checked = true; fire($("orgFormAccessOn"), "change");
    ok("a form without the section's box: wiring it is left alone (nothing appears)", appEl().children.length === 1);
    appEl().innerHTML = `<input type="checkbox" id="orgFormAccessOn" checked><div id="orgFormAccessBox" data-set="0"></div>`;
    ok("ticked with no code field and no message field: asks for the code", JSON.stringify(aw.readOrgAccess_()) === JSON.stringify({ error: "Type the access code, or untick “Require an access code”." }));
    $("orgFormAccessBox").dataset.set = "1";
    ok("…with a code already set: kept, with an empty message", JSON.stringify(aw.readOrgAccess_()) === JSON.stringify({ accessMessage: "" }));
  }
  {
    appEl().innerHTML = `<div id="prodFormMinQtyNote" style="display:none;">before</div>`;
    aw.minQtyBreakNote_();
    ok("the minimum's note with no Minimum box on the form: left as it is", $("prodFormMinQtyNote").textContent === "before" && $("prodFormMinQtyNote").style.display === "none");
    appEl().innerHTML = `<input id="prodFormMinQty" value="60"><div id="prodFormMinQtyNote" style="display:none;"></div>`;
    aw.eval("window._prodDecoProduct = undefined");
    aw.minQtyBreakNote_();
    ok("no quantity breaks, no pricing mode, no product loaded (one choice): a minimum of 60 can't be reached online",
      $("prodFormMinQtyNote").style.display === "" && $("prodFormMinQtyNote").textContent === "Customers can order at most 50 of one size online, so this minimum can't be reached with one size.");
    type($("prodFormMinQty"), "12"); aw.minQtyBreakNote_();
    ok("…12 can: no note", $("prodFormMinQtyNote").style.display === "none" && $("prodFormMinQtyNote").textContent === "");
    ok("the staff warning with nothing counted and no products: none", aw.minQtyWarnings_(undefined, undefined).length === 0);
    ok("…a product with no name is named by its id, '1 piece' for one",
      JSON.stringify(aw.minQtyWarnings_(new aw.Map([["cap", 1]]), [{ productId: "cap", minQty: 6 }])) === JSON.stringify(["Below the shop's minimum of 6: cap has 1 piece."]));
  }

  // ======================================================================================================
  console.log("\n=== 4. The Sales tax report: returns by state ===");
  {
    let held = null;
    const ret = (state, home, ratePct, n) => ({ state, home, rateBps: ratePct == null ? null : ratePct * 100, ratePct,
      months: [{ month: "2026-11", grossSales: n, exemptSales: 0, interstateSales: 0, nonTaxableSales: 0, taxableSales: n, taxCollected: 1, taxRefunded: 0, useTax: 0, totalDue: 1 }],
      total: { grossSales: n, exemptSales: 0, interstateSales: 0, nonTaxableSales: 0, taxableSales: n, taxCollected: 1, taxRefunded: 0, useTax: 0, totalDue: 1 }, useTaxItems: [] });
    tweaks.getSalesTaxReport = (b) => { b.taxReturn.returns = [ret("", true, 6.25, 100), ret("IN", false, null, 50)]; held = b; return b; };
    const csvs = [];
    aw.downloadCsv_ = (name, rows) => { csvs.push({ name, rows }); };
    await aw.renderSalesTaxReport(appEl()); await wait(() => !!ad.querySelector(".taxStateReturns")); await pause(20);
    const rows = [...ad.querySelectorAll(".taxStateReturns tbody tr")];
    ok("a home return with no state reads 'Home (home)'; a listed state with no rate on file says so",
      rows.length === 2 && text(rows[0].cells[0]) === "Home (home)" && text(rows[1].cells[0]) === "IN" && text(rows[1].cells[1]) === "not on file");
    rows[0].querySelector(".taxReturnCsv").click();
    const from = $("taxFrom").value, to = $("taxTo").value;
    ok("its CSV is named for the home return", csvs.length === 1 && csvs[0].name === `sales-tax-return-home-${from}-to-${to}.csv` && csvs[0].rows.length === 2 && csvs[0].rows[1].month === "Total");
    held.taxReturn.returns = undefined;
    rows[1].querySelector(".taxReturnCsv").click();
    ok("a button whose return is gone from the answer downloads nothing", csvs.length === 1);
  }

  // ======================================================================================================
  console.log("\n=== 5. The Shop rate page ===");
  {
    tweaks.getShopRate = (b) => {
      delete b.input.equipment; delete b.input.home;
      b.shopRate.home = Object.assign({}, b.shopRate.home, { shared: [{ categoryName: "Shared home costs", amountCents: 12345 }, { category: "Utilities", description: "Water", date: "2026-10-01", amount: "abc" }, { description: "Gas", amountCents: "n/a" }] });
      return b;
    };
    await aw.renderShopRate(appEl()); await wait(() => !!$("srHome")); await pause(30);
    ok("an answer without equipment or a home: no own equipment rows, no home costs, the home fields empty, Actual ticked, the tax tick off",
      ad.querySelectorAll("#srOwnEquip tr").length === 0 && ad.querySelectorAll("#srHomeCosts tr").length === 0 && $("srHomeTotal").value === "" &&
      ad.querySelector('input[name="srHomeMethod"][value="actual"]').checked && !$("srHomeTax").checked);
    const shared = [...ad.querySelectorAll("#srHomeShared tr")].map(tr => [...tr.cells].map(c => text(c)));
    ok("shared home expenses as the server may send them: a category's other name and cents; an amount that isn't a number as $0.00; no category at all; the date written as the admin writes dates",
      shared.length === 3 && shared[0][1] === "Shared home costs" && shared[0][2] === "$123.45" && shared[0][0] === "" &&
      shared[1][0] === "10/1/2026" && shared[1][1] === "WaterUtilities" && shared[1][2] === "$0.00" &&
      shared[2][1] === "Gas" && shared[2][2] === "$0.00");
    ok("…and none at all without a home in the answer", JSON.stringify(aw.eval("srSharedOf_(null)")) === "[]");

    // Fields left empty.
    $("srAddEquip").click(); await pause(10);
    const own = ad.querySelector("#srOwnEquip tr.sr-own");
    type(own.querySelector(".sr-ename"), "Heat press"); type(own.querySelector(".sr-ecost"), "100");
    type(own.querySelector(".sr-eyears"), "");
    ok("an item with no years: its year shows '—'", text(own.querySelector(".sr-eperyear")) === "—");
    own.querySelector(".sr-edate").remove();
    ad.querySelectorAll('input[name="srHomeMethod"]').forEach(r => { r.checked = false; });
    const ch = aw.shopRateChoices_();
    ok("what Save sends for it: no date field gives an empty date, no years gives 0", ch.equipment.length === 1 && ch.equipment[0].name === "Heat press" &&
      ch.equipment[0].inServiceDate === "" && ch.equipment[0].years === 0 && ch.equipment[0].costCents === 10000);
    ok("…and no method ticked reads as Actual", ch.home.method === "actual");
    type($("srHomeTotal"), "0"); type($("srHomeBiz"), "100");
    ok("a whole home of 0 sq ft: no share, asking for both figures", text($("srHomeShare")) === "Enter both to see the business share." &&
      aw.shopRateHomeCalc_(aw._sr.view).total === 0 && aw.shopRateHomeCalc_(aw._sr.view).method === "actual");
    await idle(); await pause(400); await idle();

    // Clicks the panel ignores, and × on a cost not in expenses.
    $("srAddExtra").click(); await pause(10);
    type(ad.querySelector("#srExtras .sr-extra:last-child .sr-xlabel"), "Shop insurance"); await pause(400); await idle();
    const nExtras = ad.querySelectorAll("#srExtras .sr-extra").length, nOwn = ad.querySelectorAll("#srOwnEquip tr").length;
    const words = ad.createTextNode("just words");
    $("srPanel").appendChild(words);
    // (A script's click on a text node: only the panel's own handler is shown it; the page's document-wide ones expect elements.)
    const stop = (e) => e.stopPropagation();
    appEl().addEventListener("click", stop);
    words.dispatchEvent(new aw.Event("click", { bubbles: true }));
    appEl().removeEventListener("click", stop);
    $("srPanel").querySelector("h2").click();
    ok("a click on plain text or a heading in the panel removes nothing", ad.querySelectorAll("#srExtras .sr-extra").length === nExtras && ad.querySelectorAll("#srOwnEquip tr").length === nOwn && nExtras >= 1);
    sent.length = 0;
    ad.querySelector("#srExtras .sr-extra:last-child .sr-xdel").click();
    ok("× on a cost not in expenses removes it", ad.querySelectorAll("#srExtras .sr-extra").length === nExtras - 1);
    await wait(() => sent.some(b => b.action === "getShopRate"), 100); await idle();
    ok("…and the figures are asked again without it", !!lastSent("getShopRate") && !lastSent("getShopRate").shopRate.extras.some(x => x.label === "Shop insurance"));

    // A refresh that fails, and one answered after the page was left.
    scripted.push({ action: "getShopRate", status: 400, body: { status: "error", message: "Hours a week must be from 1 to 100." } });
    type($("srProfit"), "15");
    await wait(() => $("srError") && $("srError").textContent !== "", 100);
    ok("a refresh the server refuses: its words shown under the page", $("srError").textContent === "Hours a week must be from 1 to 100.");
    const g = gate(); sent.length = 0;
    scripted.push({ action: "getShopRate", gate: g.p, body: { status: "ok", shopRate: Object.assign({}, aw._sr.view, { rate: 999 }) } });
    type($("srProfit"), "20");
    await wait(() => sent.some(b => b.action === "getShopRate"), 100);
    const viewBefore = aw._sr.view;
    appEl().innerHTML = "<p id='elsewhere'>Another page</p>";
    g.open(); await idle(); await pause(20);
    ok("an answer that comes back after the page was left changes nothing", aw._sr.view === viewBefore && !!$("elsewhere") && !$("srPanel"));
    aw.shopRateHomeUpdate_(viewBefore);
    ok("…and the home office figures aren't drawn on the other page", !!$("elsewhere") && !$("srHomeShare"));
  }
  {
    const html = (s) => { const tb = ad.createElement("tbody"); tb.innerHTML = s; return tb; };
    const eq = html(aw.shopRateOwnEquipHtml_({ id: "e9", name: "Press" }));
    ok("an added item saved with no date: the date field is empty", eq.querySelector(".sr-edate").value === "" && eq.querySelector(".sr-ename").value === "Press");
    ok("the added items the server counts: its own rows, and the equipment rows that aren't expenses",
      JSON.stringify(aw.eval('srOwnRows_({ equipment: [{ expenseId: 4, id: "x" }, { id: "e2" }] })')) === JSON.stringify([{ id: "e2" }]) && JSON.stringify(aw.eval("srOwnRows_({})")) === "[]");
    const person = (p, v) => html(aw.shopRatePersonHtml_(p, v));
    ok("a person with no user list: no Linked user column", !person({ id: "p1", name: "Pat" }, null).querySelector(".sr-puser"));
    const users = { users: [{ userId: 7, email: "pat@example.com" }, { userId: 8 }] };
    const opts = (tr) => [...tr.querySelectorAll(".sr-puser option")].map(o => o.value + "=" + o.textContent + (o.selected ? "*" : ""));
    ok("users known by userId: named by email, or by id with neither; the linked one selected",
      JSON.stringify(opts(person({ id: "p1", name: "Pat", userId: 7 }, users))) === JSON.stringify(["=—", "7=pat@example.com*", "8=8"]));
    ok("…linked to a user no longer in the list: 'A user no longer active', selected",
      JSON.stringify(opts(person({ id: "p2", name: "Sam", userId: 9 }, users))) === JSON.stringify(["=—", "7=pat@example.com", "8=8", "9=A user no longer active*"]));
    const fixed = (v) => { const dv = ad.createElement("div"); dv.innerHTML = aw.eval("shopRateFixedLinesHtml_")(v); return [...dv.querySelectorAll(".sr-fixed-line")].map(x => text(x)); };
    ok("running lines that aren't a category: named by name or label, '—' when left out; none in an answer without running costs",
      JSON.stringify(fixed({ running: [{ categoryId: 3, name: "Software", amount: 5 }, { categoryId: null, label: "Rent share", amount: 12.5 }, { categoryId: null, excluded: true }] })) ===
        JSON.stringify(["Rent share$12.50", "—"]) && JSON.stringify(fixed({})) === "[]");
    // The page was typed in and not saved: leaving it would ask first (the leave guard). This test leaves it as is.
    ok("(the Shop rate page typed in and not saved counts as unsaved changes)", aw._prodFormDirty === true);
    aw._prodFormDirty = false;
  }

  // ======================================================================================================
  console.log("\n=== 6. Expenses and the tax packet ===");
  {
    await aw.renderExpenses(appEl()); await wait(() => !!$("expList") && !!$("expYear")); await pause(80);
    const cats = aw.eval("_exp.categories");
    const methods = aw.eval("_exp.methods");
    const mKey = Object.keys(methods)[0];
    const plain = cats.find(c => !c.sharedHome);
    const ex = (id, deductionType, extra) => Object.assign({ id, date: "2026-03-02", description: "Item " + id, vendor: "", category: plain.name, categoryId: plain.id, deductionType,
      scheduleCLine: "", amount: 900, deductible: 0, businessUsePct: 100, isRefund: false }, extra || {});
    tweaks.listExpenses = (b) => { b.expenses = [ex(1, "depreciation", { depMethod: mKey, description: "Embroidery machine", scheduleCLine: "13" }), ex(2, "other", { description: "Odd one" }),
      ex(3, "depreciation", { depMethod: "retiredMethod", description: "Old press" })]; return b; };
    await aw.expLoad_(); await pause(30);
    const row = (id) => ad.querySelector(`tr[data-expense-row="${id}"]`);
    ok("a depreciation expense names its Schedule C line and its method after the type", !!row(1) && text(row(1).cells[2]).includes("Depreciation · line 13 · " + methods[mKey]));
    ok("…a method no longer known: the type with nothing after the dot", !!row(3) && text(row(3).cells[2]) === plain.name + "Depreciation ·");
    ok("a type with no label shows none", !!row(2) && text(row(2).cells[2]) === plain.name);
    ok("no shared home expense on the list: no shared home note", !/expenses are shared home costs/.test($("expList").textContent));
    ok("a category list not loaded: an expense isn't taken for a shared home one",
      aw.eval("(() => { const c = _exp.categories; _exp.categories = undefined; const r = expSharedHome_({ categoryId: 1 }); _exp.categories = c; return r; })()") === false);
  }
  {
    const ho = (h) => aw.taxPacketHomeOffice_(h);
    const a = ho({ method: "actual", yearlyCents: "x", sqFt: { totalSqFt: 2000, businessSqFt: 400 },
      lines: [{ category: "Utilities", yearly: 1200, business: 240 }, { kind: "rent", amountCents: 120000, shareCents: 24000 }, {}] });
    ok("the home office in other shapes: square feet named totalSqFt/businessSqFt, money that isn't a number as 0, no share as 0%",
      a.totalSqFt === 2000 && a.businessSqFt === 400 && a.yearly === 0 && a.sharePct === 0 && a.method === "actual");
    ok("…lines named by category or kind (or nothing), amounts as yearly/amount and business/share",
      JSON.stringify(a.lines) === JSON.stringify([{ label: "Utilities", yearly: 1200, business: 240 }, { label: "rent", yearly: 1200, business: 240 }, { label: "", yearly: 0, business: 0 }]));
    const b = ho({ sqFt: {}, totalSqFt: 1500, businessSqFt: 300, share: 0.2 });
    ok("…square feet on the home office itself, no lines", b.totalSqFt === 1500 && b.businessSqFt === 300 && b.sharePct === 20 && b.lines.length === 0);
    const c = ho({});
    ok("…nothing at all: 0 sq ft", c.totalSqFt === 0 && c.businessSqFt === 0 && c.method === "actual");

    const data = await aw.loadTaxPacket_("2026-01-01", "2026-11-16");
    data.extras = Object.assign({}, data.extras, { homeOffice: { method: "actual", share: 0, sqFt: { total: 0, business: 0 }, yearlyCents: 0, lines: [] } });
    data.tax.jurisdiction = ""; data.extras.jurisdiction = "";
    data.tax.taxReturn.returns = undefined;
    const page = (dd) => { const doc = new aw.DOMParser().parseFromString(aw.taxPacketHtml_(dd, ["expenses", "salestax"], { business: "Example Club", today: "2026-11-16" }), "text/html"); return doc; };
    let doc = page(data);
    const sec = [...doc.querySelectorAll("section")].find(s => /Home office/.test(s.querySelector("h1").textContent));
    const cellsOf = (tr) => [...tr.cells].map(x => text(x));
    const rowsOf = (s) => [...s.querySelectorAll("tr")].map(cellsOf);
    ok("the packet's home office with no square feet: '—' for both", !!sec && rowsOf(sec).some(r => r[0] === "Whole home" && r[1] === "—") && rowsOf(sec).some(r => r[0] === "Used only for the business" && r[1] === "—"));
    ok("…and no home costs: 'No home costs entered.', no total row", /No home costs entered\./.test(sec.textContent) && !rowsOf(sec).some(r => r[0] === "Total"));
    ok("a tax answer with no returns: no Other states table", !/Other states/.test(doc.body.textContent));
    data.tax.taxReturn.returns = [{ state: "", home: true, ratePct: 6.25, total: {} }, { state: "IN", home: false, ratePct: 7,
      total: { grossSales: 50, exemptSales: 0, nonTaxableSales: 0, taxableSales: 50, taxCollected: 3.5, taxRefunded: 0, totalDue: 3.5 } }];
    doc = page(data);
    ok("Other states with no home state on file: the note says 'the home state's return'",
      /Other states/.test(doc.body.textContent) && /The figures above are the home state's return/.test(doc.body.textContent.replace(/\s+/g, " ")));
  }

  // ======================================================================================================
  console.log("\n=== 7. Edit items and a quote: a quantity that isn't a number ===");
  {
    const pl = (size, qty) => ({ productId: "polo", name: "Club Polo", type: "shirt", size, qty, unitPrice: 30, personalizationFee: 0 });
    await L.insertOrder(d1, { orderId: "PO-1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-11-14T15:00:00.000Z" }, [pl("S", 2), pl("M", 3)]);
    const order = JSON.parse(JSON.stringify(await L.getOrderById(d1, "PO-1")));
    order.items[1].qty = null;
    const products = (await adminCall({ action: "listProducts", org: "club" })).body.products;
    const pending = aw.showEditOrderModal(order, products);
    await pause(40);
    const en = $("editOrderMinNote");
    ok("Edit items with a line whose quantity isn't a number: that line counts 0 pieces (2 polos, not 5)",
      !!en && en.textContent === "Below the shop's minimum of 12: Club Polo has 2 pieces. Online orders are held to it; this one isn't.");
    $("editOrderCancel").click();
    await Promise.race([pending, pause(200)]);
  }
  {
    const cust = d1.q("SELECT id FROM customers WHERE email = 'pat@example.com'")[0].id;
    let r = await adminCall({ action: "createEstimate", org: "club", customerId: cust });
    const qid = r.body.id;
    r = await adminCall({ action: "saveEstimate", id: qid, items: [{ kind: "product", productId: "polo", size: "S", qty: 2 }, { kind: "product", productId: "polo", size: "M", qty: 3 }] });
    ok("(a quote with 5 polos is saved)", r.status === 200);
    const open = async (tw) => {
      if (tw) tweaks.getEstimate = tw;
      aw.location.hash = "#home"; await pause(30);
      aw.location.hash = "#quotes/" + qid;
      await wait(() => !!$("qtForm") && !!$("qtTotals"), 600); await idle(); await pause(30);
    };
    // The quote page with an older admin.js (no minimum helper): no note box is made.
    const helper = aw.minQtyNoteShow_;
    aw.minQtyNoteShow_ = undefined;
    await open();
    ok("the quote page with an admin.js that has no minimum helper: it opens and makes no note box", !!$("qtTotals") && !$("qtMinNote"));
    aw.minQtyNoteShow_ = helper;
    let seen = null;
    await open((b) => { b.items[1].qty = null; seen = b; return b; });
    const nModals = ad.querySelectorAll(".admin-modal").length;
    $("qtAddProduct").click();
    await wait(() => ad.querySelectorAll(".admin-modal").length === nModals + 1 && !!ad.querySelector(".admin-modal #qtProdForm"));
    const pm = [...ad.querySelectorAll(".admin-modal")].pop();
    ok("(the product window loaded the shop's products)", !!pm.querySelector("#qtProd"));
    pm.querySelector(".admin-modal-close, [data-close], .admin-btn-secondary") && pm.remove();
    // Paint again (a change of the quote's lines), now with the products known.
    aw.location.hash = "#home"; await pause(30); aw.location.hash = "#quotes/" + qid;
    tweaks.getEstimate = (b) => { b.items[1].qty = null; return b; };
    await wait(() => !!$("qtForm") && !!$("qtMinNote"), 600); await idle(); await pause(30);
    ok("a quote line whose quantity isn't a number counts 0 pieces: the note says 2 polos, not 5", !!seen && !!$("qtMinNote") &&
      $("qtMinNote").textContent === "Below the shop's minimum of 12: Club Polo has 2 pieces. Online orders are held to it; this one isn't.");
    await open((b) => { delete b.items; return b; });
    ok("an answer with no lines: the quote opens, no warning shown", !!$("qtForm") && (!$("qtMinNote") || $("qtMinNote").style.display === "none"));
  }

  ok("no page error along the way", pageErrors === 0);
  finished = true;
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
