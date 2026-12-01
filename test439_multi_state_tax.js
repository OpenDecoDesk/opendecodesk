process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { shopOrigin, ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Sales tax in several states (phase 10). The real db.js, catalog.js, orders.js and invoice.js on sql.js (every
// migration applied); the real admin.js in jsdom; the storefront's own cart tax functions cut from storefront.js.
// Invented data only: the home state is IL at 6.25%, the business also collects in IN (7%) and WI (5%); OH is a state
// it doesn't collect in. Every order date is fixed (October 2026, at the day and month edges), the business time zone
// is America/Chicago, and nothing depends on the machine's date or zone.
//   1. Settings: getSalesTaxSettings (no row, a row from before the other states, junk entries), the checks on the list
//      (a list, at most 50, a US code, not the home state, not twice, 0–15% whole basis points, a home state first),
//      sorted; a save that leaves the list out keeps it (less a state that became home). orders.js salesTaxInput_,
//      updateSalesTaxSettings / getSalesTaxSettings answers, Region outside the US, and saveGlobalSettingsAll refusals.
//   2. taxRateForState_, collectsInState_, taxReturnState_.
//   3. insertOrder: the rate stored and charged by ship-to state, pickup, exempt shops and customers, a quote's fixed
//      rate, exclusive and inclusive prices, shipping never taxed, a taxable rush fee at the state's rate.
//   4. recomputeOrderTax_ through updateOrderShipping: the address moves the rate; a move within one rate keeps the
//      order's own; an exempt order stays untaxed; an order not edited keeps its stored rate.
//   5. The catalog's salesTaxStates; the invoice page's taxJurisdiction.
//   6. getSalesTaxReport rates per state; getSalesTaxReturn's returns per state (home first, compatibility fields,
//      use tax on the home return only, a state since removed); getSalesTaxRefunds by state.
//   7. The storefront cart's rate by ZIP (cartTaxRate_, cartTax_).
//   8. The admin pages: Global settings' "Other states you collect in" rows, the Sales tax report's returns by state
//      and CSV, the tax packet's "Other states" table.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { return true; }\n";
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/digital.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "const catalogApi = (function(){\n" + strip(read("functions/api/catalog.js")) + "\nreturn { onRequestGet }; })();\n" +
  "const invoiceApi = (function(){\n" + strip(read("functions/api/invoice.js")) + "\nreturn { onRequestGet }; })();\n" +
  "return { ordersApi, catalogGet: catalogApi.onRequestGet, invoiceGet: invoiceApi.onRequestGet, createProduct, publishShop, _resetCatalogCacheState, getOrderById, insertOrder,\n" +
  "  addOrderItem, updateOrderShipping, setSalesTaxSettings, getSalesTaxSettings, buildSalesTaxSettings, setLocaleSettings, setOrgTaxExemption, sendOrderInvoice,\n" +
  "  taxRateForState_, collectsInState_, taxReturnState_, getSalesTaxReport, getSalesTaxReturn, getSalesTaxRefunds, MAX_SALES_TAX_STATES, bumpCatalogVersion };")();

global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const reply = (status, text) => ({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text, headers: { get: () => null } });
const refusal = async (p) => { try { await p; return ""; } catch (e) { return (e && e.userFacing ? "" : "(not user facing) ") + String(e && e.message); } };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-439", TIME_ZONE: "America/Chicago" };
  const t = "2026-10-01T05:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${t}','${t}',1);
    INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('school','school','Example School District','Gear.','#654321','${t}','${t}',1);`);
  await L.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
  for (const org of ["club", "school"]) {
    await L.createProduct(d1, org, { productId: "tee", type: "shirt", name: "Example Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true, reorderQr: "none" });
    await L.createProduct(d1, org, { productId: "svc", type: "shirt", name: "Setup service", pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true, noBlankNeeded: true, reorderQr: "none", taxable: false });
  }

  const adminCall = async (body) => {
    const res = await L.ordersApi({ env, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const settingsRow = () => (d1.q("SELECT value FROM global_settings WHERE key='salesTax'")[0] || {}).value;

  console.log("=== 1. The settings: other states and their rates ===");
  {
    ok("no setting saved yet: no other states (an empty list)", same((await L.getSalesTaxSettings(d1)).states, []));
    d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('salesTax', ?)", JSON.stringify({ rateBps: 625, jurisdiction: "IL", taxMode: "exclusive" }));
    const old = await L.getSalesTaxSettings(d1);
    ok("a setting saved before other states existed reads as none, the home rate and state unchanged", same(old.states, []) && old.rateBps === 625 && old.jurisdiction === "IL");
    d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('salesTax', ?)", JSON.stringify({ rateBps: 625, jurisdiction: "IL", states: [null, { rate: 5 }, { state: "IN", rateBps: "700.4" }, { state: "WI", rateBps: -3 }] }));
    ok("stored junk is read safely: entries without a state dropped, rates rounded and never below 0",
      same((await L.getSalesTaxSettings(d1)).states, [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 0 }]));
    d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('salesTax', ?)", JSON.stringify({ rateBps: 625, jurisdiction: "IL", states: "IN" }));
    ok("a stored list that isn't a list reads as none", same((await L.getSalesTaxSettings(d1)).states, []));

    const base = { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive" };
    await L.setSalesTaxSettings(d1, { ...base, states: [] });
    const before = settingsRow();
    const cases = [
      ["not a list", "IN", "The other states must be a list."],
      ["51 states, over the most (50)", Array.from({ length: 51 }, () => ({ state: "IN", rateBps: 700 })), "At most 50 other states."],
      ["a code that isn't a US state (ZZ)", [{ state: "ZZ", rateBps: 500 }], "\"ZZ\" isn't a US state. Use its 2-letter code (OH)."],
      ["no state at all", [{ rateBps: 500 }], "\"\" isn't a US state. Use its 2-letter code (OH)."],
      ["the home state (il, any case)", [{ state: "il", rateBps: 600 }], "IL is the home state; its rate is the main rate, not another state's."],
      ["a state twice (IN and in)", [{ state: "IN", rateBps: 700 }, { state: "in", rateBps: 700 }], "IN is listed twice."],
      ["a rate over 15% (1501 basis points)", [{ state: "OH", rateBps: 1501 }], "OH's tax rate must be between 0% and 15%."],
      ["a rate below 0%", [{ state: "OH", rateBps: -1 }], "OH's tax rate must be between 0% and 15%."],
      ["a rate that isn't whole basis points", [{ state: "OH", rateBps: 575.5 }], "OH's tax rate must be between 0% and 15%."],
    ];
    for (const [what, states, msg] of cases) {
      const why = await refusal(L.setSalesTaxSettings(d1, { ...base, states }));
      ok(`refused, ${what}, in words the owner reads`, why === msg);
    }
    ok("…and none of those refusals saved anything", settingsRow() === before);
    ok("the most is 50 states", L.MAX_SALES_TAX_STATES === 50);
    ok("other states with no home state set: refused, asking for the home state first",
      await refusal(L.setSalesTaxSettings(d1, { rateBps: 0, jurisdiction: "", states: [{ state: "IN", rateBps: 700 }] })) === "Set the home state before adding other states.");
    ok("no home state and no other states is fine", (await refusal(L.setSalesTaxSettings(d1, { rateBps: 0, jurisdiction: "", states: [] }))) === "");
    await L.setSalesTaxSettings(d1, { ...base, states: [{ state: "wi", rateBps: 500 }, { state: " IN ", rateBps: 700 }, { state: "OH", rateBps: 0 }, { state: "TX", rateBps: 1500 }] });
    ok("a good list is saved with each code in capitals, sorted by state, 0% and 15% allowed",
      same((await L.getSalesTaxSettings(d1)).states, [{ state: "IN", rateBps: 700 }, { state: "OH", rateBps: 0 }, { state: "TX", rateBps: 1500 }, { state: "WI", rateBps: 500 }]));
    await L.setSalesTaxSettings(d1, { rateBps: 650, jurisdiction: "IL" });
    ok("a save that leaves the list out keeps it (the home rate changed)", (await L.getSalesTaxSettings(d1)).states.length === 4 && (await L.getSalesTaxSettings(d1)).rateBps === 650);
    await L.setSalesTaxSettings(d1, { rateBps: 700, jurisdiction: "in" });
    ok("the home state moved onto a listed state (IN): that state leaves the list, the others stay",
      same((await L.getSalesTaxSettings(d1)).states.map(x => x.state), ["OH", "TX", "WI"]));
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "" });
    ok("the home state cleared with the list left out: the list is kept as it was", (await L.getSalesTaxSettings(d1)).states.length === 3);
    ok("the save keeps the tax mode when it isn't sent", (await L.getSalesTaxSettings(d1)).taxMode === "exclusive");
  }

  console.log("\n=== 1b. The admin actions: updateSalesTaxSettings, getSalesTaxSettings ===");
  {
    const up = (b) => adminCall({ action: "updateSalesTaxSettings", ratePercent: 6.25, jurisdiction: "IL", taxMode: "exclusive", ...b });
    let r = await up({ states: [{ state: "in", ratePercent: 7 }, { state: "WI", ratePercent: "5" }] });
    ok("saved through the action: each rate typed in percent, kept in basis points", r.status === 200 && same((await L.getSalesTaxSettings(d1)).states, [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }]));
    ok("…the answer lists the states with both basis points and percent", same(r.body.salesTax.states, [{ state: "IN", rateBps: 700, ratePercent: 7 }, { state: "WI", rateBps: 500, ratePercent: 5 }]));
    r = await up({ states: [{ state: "OH", ratePercent: 5.75 }] });
    ok("a rate with decimals (5.75%) is 575 basis points", r.status === 200 && same((await L.getSalesTaxSettings(d1)).states, [{ state: "OH", rateBps: 575 }]));
    const kept = settingsRow();
    const bad = [
      ["not a list", { states: "OH" }, "The other states must be a list."],
      ["a code that isn't 2 letters", { states: [{ state: "Ohio", ratePercent: 5 }] }, "Each other state needs its 2-letter state code."],
      ["an empty row", { states: [null] }, "Each other state needs its 2-letter state code."],
      ["a rate left blank", { states: [{ state: "OH", ratePercent: "" }] }, "OH's tax rate must be between 0% and 15%."],
      ["no rate at all", { states: [{ state: "OH" }] }, "OH's tax rate must be between 0% and 15%."],
      ["a rate that isn't a number", { states: [{ state: "OH", ratePercent: "five" }] }, "OH's tax rate must be between 0% and 15%."],
      ["a rate over 15%", { states: [{ state: "OH", ratePercent: 15.01 }] }, "OH's tax rate must be between 0% and 15%."],
      ["a rate below 0%", { states: [{ state: "OH", ratePercent: -1 }] }, "OH's tax rate must be between 0% and 15%."],
      ["the home state, which db.js refuses", { states: [{ state: "IL", ratePercent: 6 }] }, "IL is the home state; its rate is the main rate, not another state's."],
      ["a code that isn't a state (ZZ), which db.js refuses", { states: [{ state: "ZZ", ratePercent: 6 }] }, "\"ZZ\" isn't a US state. Use its 2-letter code (OH)."],
    ];
    for (const [what, b, msg] of bad) {
      r = await up(b);
      ok(`updateSalesTaxSettings refuses ${what} (400, in words)`, r.status === 400 && r.body.message === msg);
    }
    ok("…none of those saved anything", settingsRow() === kept);
    r = await up({ states: null });
    ok("states sent as null: the list is left as it is", r.status === 200 && same((await L.getSalesTaxSettings(d1)).states, [{ state: "OH", rateBps: 575 }]));
    await L.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "OTHER" });
    r = await adminCall({ action: "updateSalesTaxSettings", ratePercent: 13, jurisdiction: "Ontario", states: [{ state: "OH", ratePercent: 5 }] });
    ok("Region outside the US: other states' rates are refused, saying they are for US addresses", r.status === 400 && r.body.message === "Other states' rates are for US addresses only (Region → United States).");
    r = await adminCall({ action: "updateSalesTaxSettings", ratePercent: 6.25, jurisdiction: "IL", states: [] });
    ok("…an empty list is fine there", r.status === 200);
    await L.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
    r = await up({ states: [{ state: "IN", ratePercent: 7 }, { state: "WI", ratePercent: 5 }] });
    r = await adminCall({ action: "getSalesTaxSettings" });
    ok("getSalesTaxSettings sends the states in percent too", r.status === 200 && same(r.body.salesTax.states, [{ state: "IN", rateBps: 700, ratePercent: 7 }, { state: "WI", rateBps: 500, ratePercent: 5 }]) && r.body.salesTax.ratePercent === 6.25);
    const audit = d1.q("SELECT detail FROM audit_log WHERE action = 'settings.sales_tax_set' ORDER BY id DESC LIMIT 1")[0];
    const det = audit ? JSON.parse(audit.detail) : {};
    ok("the audit log records the states before and after", Array.isArray(det.from && det.from.states) && same(det.to.states, [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }]));
    ok("who may: only Admin changes the sales tax settings; Manager reads them; Back office and Production neither",
      roles.lowest("updateSalesTaxSettings") === "admin" && roles.lowest("saveGlobalSettingsAll") === "admin" && roles.lowest("getSalesTaxSettings") === "manager");
    ok("…and the Sales tax report is Manager and up", roles.may("manager", "getSalesTaxReport") && !roles.may("staff", "getSalesTaxReport"));
  }

  console.log("\n=== 1c. Global settings → Save with other states ===");
  {
    const before = settingsRow();
    const save = (salesTax, extra = {}) => adminCall({ action: "saveGlobalSettingsAll", settings: { salesTax: { ratePercent: 6.25, jurisdiction: "IL", taxMode: "exclusive", ...salesTax }, ...extra } });
    let r = await save({ states: "IN" });
    ok("a list that isn't a list: refused naming the Sales tax section, nothing saved", r.status === 400 && r.body.section === "Sales tax" && r.body.message === "The other states must be a list." && settingsRow() === before);
    r = await save({ states: [{ state: "IN", ratePercent: 7 }, { state: "IN", ratePercent: 8 }] });
    ok("a state twice: refused by db.js, naming the Sales tax section", r.status === 400 && r.body.section === "Sales tax" && r.body.message === "IN is listed twice." && settingsRow() === before);
    r = await save({ states: [{ state: "OH", ratePercent: 5 }] }, { locale: { timeZone: "America/Chicago", country: "OTHER" } });
    ok("Region switched outside the US in the same save: other states refused, nothing saved", r.status === 400 && r.body.section === "Sales tax" && /US addresses only/.test(r.body.message) && settingsRow() === before);
    r = await save({ states: [{ state: "WI", ratePercent: 5 }, { state: "IN", ratePercent: 7 }] });
    ok("a good list saves; the answer sends it back in percent", r.status === 200 && same(r.body.settings.salesTax.states, [{ state: "IN", rateBps: 700, ratePercent: 7 }, { state: "WI", rateBps: 500, ratePercent: 5 }]));
    r = await save({});
    ok("a save without states keeps them", r.status === 200 && (await L.getSalesTaxSettings(d1)).states.length === 2);
  }

  console.log("\n=== 2. The rate for a ship-to state ===");
  {
    const s = { rateBps: 625, jurisdiction: "IL", states: [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 0 }] };
    ok("blank (pickup, no address): the home rate", L.taxRateForState_(s, "") === 625 && L.taxRateForState_(s, undefined) === 625);
    ok("the home state, any case: the home rate", L.taxRateForState_(s, "il") === 625);
    ok("a listed state: its own rate", L.taxRateForState_(s, "IN") === 700 && L.taxRateForState_(s, " in ") === 700);
    ok("a state not collected in: no tax", L.taxRateForState_(s, "OH") === 0);
    ok("a listed state at 0%: 0, but still a state the business collects in", L.taxRateForState_(s, "WI") === 0 && L.collectsInState_(s, "WI") === true);
    ok("collects in: blank, home and listed yes; OH no", L.collectsInState_(s, "") && L.collectsInState_(s, "IL") && L.collectsInState_(s, "IN") && !L.collectsInState_(s, "OH"));
    ok("no home state set: every state at the one rate (nothing is out of state)", L.taxRateForState_({ rateBps: 500, jurisdiction: "" }, "OH") === 500 && L.collectsInState_({ jurisdiction: "" }, "OH"));
    ok("no settings at all: no rate, nothing out of state", L.taxRateForState_(null, "OH") === 0 && L.collectsInState_(null, "OH") === true && L.taxReturnState_(null, "OH") === "");
    ok("the return a sale goes on: a listed state's own; home, pickup and a state not collected in go on the home return",
      L.taxReturnState_(s, "IN") === "IN" && L.taxReturnState_(s, "IL") === "IL" && L.taxReturnState_(s, "") === "IL" && L.taxReturnState_(s, "OH") === "IL");
    ok("a rate stored as junk counts as 0", L.taxRateForState_({ rateBps: "x", jurisdiction: "IL", states: [{ state: "IN", rateBps: "y" }] }, "IN") === 0 && L.taxRateForState_({ rateBps: "x", jurisdiction: "IL" }, "IL") === 0);
  }

  console.log("\n=== 3. A new order's rate, by where it goes ===");
  const ZIP = { IN: "46201", IL: "60601", OH: "43215", WI: "53202" };
  const addr = (st) => ({ name: "Pat Example", line1: "1 Main St", city: "Example City", state: st, zip: ZIP[st] });
  const line = (productId, qty, unitPrice = 20) => ({ productId, name: productId === "tee" ? "Example Tee" : "Setup service", type: "shirt", size: "", qty, unitPrice, personalizationFee: 0 });
  const place = (orderId, st, extra = {}, items = [line("tee", 5)], opts) => L.insertOrder(d1, Object.assign({ orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com",
    placedAt: "2026-10-15T15:00:00.000Z", ...(st ? { shippingAddress: addr(st) } : {}) }, extra), items, opts);
  const row = (id) => d1.q("SELECT taxRateBps, taxExempt, rushFeeTaxCents, totalCents FROM orders WHERE orderId = ?", id)[0];
  const order = (id) => L.getOrderById(d1, id);
  {
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }] });
    await place("X-IN", "IN");
    let o = await order("X-IN");
    ok("shipped to Indiana (listed, 7%): 7% stored and charged on $100 ($7.00), each line at 7%", row("X-IN").taxRateBps === 700 && o.salesTax === 7 && o.items.every(i => i.taxRate === 7));
    await place("X-IL", "IL");
    o = await order("X-IL");
    ok("shipped within Illinois (home): 6.25% ($6.25)", row("X-IL").taxRateBps === 625 && o.salesTax === 6.25);
    await place("X-PU", "");
    o = await order("X-PU");
    ok("pickup (no address): the home rate, 6.25%", row("X-PU").taxRateBps === 625 && o.salesTax === 6.25);
    await place("X-OH", "OH");
    o = await order("X-OH");
    ok("shipped to Ohio (not collected in): no tax; the home rate kept on the order", row("X-OH").taxRateBps === 625 && o.salesTax === 0 && o.items.every(i => i.taxRate === 0));
    await place("X-WI", "WI", { shippingCost: 10 });
    o = await order("X-WI");
    ok("Wisconsin (5%) with $10 shipping: shipping isn't taxed ($5.00 on the $100 of goods only)", row("X-WI").taxRateBps === 500 && o.salesTax === 5 && row("X-WI").totalCents === 11500);
    await place("X-MIX", "IN", {}, [line("tee", 5), line("svc", 2, 10)]);
    o = await order("X-MIX");
    ok("a non-taxable line on an Indiana order carries no tax; the taxable lines take 7%", o.salesTax === 7 && o.items.find(i => i.productId === "svc").taxRate === 0);
    await place("X-RUSH", "IN", { rushRequested: true, rushFee: 50, rushFeeTaxable: true });
    ok("a taxable rush fee on an Indiana order is taxed at Indiana's 7% ($3.50)", row("X-RUSH").rushFeeTaxCents === 350);
    await place("X-RUSHOH", "OH", { rushRequested: true, rushFee: 50, rushFeeTaxable: true });
    ok("…on an Ohio order, no tax on the rush fee", row("X-RUSHOH").rushFeeTaxCents === 0);
    await place("X-RUSHNT", "IN", { rushRequested: true, rushFee: 50, rushFeeTaxable: false });
    ok("…a rush fee not set as taxable carries none, even to Indiana", row("X-RUSHNT").rushFeeTaxCents === 0);

    await L.setOrgTaxExemption(d1, "school", { taxExempt: true, certificate: "EX-1", expires: null });
    await place("X-EXS", "IN", { orgId: "school" });
    ok("a tax-exempt shop's order to Indiana: exempt, no tax", row("X-EXS").taxExempt === 1 && (await order("X-EXS")).salesTax === 0);
    d1._raw.exec(`INSERT INTO customers (name, email, taxExempt, createdAt, updatedAt) VALUES ('Example School District','district@example.com',1,'${t}','${t}')`);
    const cid = d1.q("SELECT id FROM customers WHERE email = 'district@example.com'")[0].id;
    await place("X-EXC", "WI", { contact: "district@example.com" }, undefined, { customerId: cid });
    ok("a tax-exempt customer picked for a Wisconsin order: exempt, no tax", row("X-EXC").taxExempt === 1 && (await order("X-EXC")).salesTax === 0);
    await place("X-Q", "IN", {}, undefined, { taxRateBps: 625 });
    ok("a quote's fixed rate (6.25%) is kept on an order shipped to Indiana", row("X-Q").taxRateBps === 625 && (await order("X-Q")).salesTax === 6.25);
    await place("X-Q0", "IN", { orgId: "school" }, undefined, { taxRateBps: 0 });
    ok("a quote at 0% for an exempt shop is filed as exempt", row("X-Q0").taxExempt === 1 && row("X-Q0").taxRateBps === 0);
    await place("X-QOH", "OH", {}, undefined, { taxRateBps: 625 });
    ok("a quote's rate on an order to a state not collected in: the rate kept, no tax charged", row("X-QOH").taxRateBps === 625 && (await order("X-QOH")).salesTax === 0);

    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "inclusive" });
    await place("X-INCL", "IN");
    o = await order("X-INCL");
    ok("prices including tax: $100 to Indiana holds $6.54 of 7% tax, the total stays $100", row("X-INCL").taxRateBps === 700 && o.salesTax === 6.54 && row("X-INCL").totalCents === 10000);
    await place("X-INCLOH", "OH");
    ok("…to Ohio, none of the $100 is tax", (await order("X-INCLOH")).salesTax === 0);
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive" });
  }

  console.log("\n=== 4. An order's address changes ===");
  {
    const move = (id, st) => L.updateOrderShipping(d1, id, { shippingAddress: st ? addr(st) : null, totalWeightOz: 0, shippingCost: 0, shippingMethod: "" });
    await place("M-1", "IL");
    await move("M-1", "IN");
    let o = await order("M-1");
    ok("Illinois → Indiana: re-picked at 7% ($7.00), the total with it", row("M-1").taxRateBps === 700 && o.salesTax === 7 && row("M-1").totalCents === 10700);
    await move("M-1", "WI");
    ok("Indiana → Wisconsin: 5%", row("M-1").taxRateBps === 500 && (await order("M-1")).salesTax === 5);
    await move("M-1", "IL");
    ok("Wisconsin → Illinois: back to the home 6.25%", row("M-1").taxRateBps === 625 && (await order("M-1")).salesTax === 6.25);
    await move("M-1", "OH");
    ok("Illinois → Ohio: untaxed (the home rate stays stored)", row("M-1").taxRateBps === 625 && (await order("M-1")).salesTax === 0);
    await move("M-1", "IN");
    ok("Ohio → Indiana: taxed at 7%", row("M-1").taxRateBps === 700 && (await order("M-1")).salesTax === 7);
    await move("M-1", "OH");
    ok("Indiana → Ohio: untaxed, the home rate stored again", row("M-1").taxRateBps === 625 && (await order("M-1")).salesTax === 0);

    // A move within one rate keeps the order's own rate: placed in Illinois at 6%, the home rate since raised.
    await L.setSalesTaxSettings(d1, { rateBps: 600, jurisdiction: "IL" });
    await place("M-2", "IL");
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL" });
    await move("M-2", "");
    ok("Illinois → pickup after the home rate changed: the order keeps its own 6%", row("M-2").taxRateBps === 600 && (await order("M-2")).salesTax === 6);
    await place("M-3", "IN");
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", states: [{ state: "IN", rateBps: 750 }, { state: "WI", rateBps: 500 }] });
    ok("Indiana's rate changed: an order not edited keeps the 7% it was placed with", row("M-3").taxRateBps === 700 && (await order("M-3")).salesTax === 7);
    await move("M-3", "IN");
    ok("…an address edited within Indiana keeps 7% too", row("M-3").taxRateBps === 700 && (await order("M-3")).salesTax === 7);
    await move("M-3", "WI");
    ok("…moved to Wisconsin it takes today's 5%", row("M-3").taxRateBps === 500);
    await place("M-EX", "IL", { orgId: "school" });
    await move("M-EX", "IN");
    ok("an exempt order moved to Indiana stays exempt and untaxed", row("M-EX").taxExempt === 1 && (await order("M-EX")).salesTax === 0);
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", states: [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }] });
  }

  console.log("\n=== 5. The catalog and the invoice page ===");
  {
    await L.publishShop(d1, "club").catch(() => {});
    await L.publishShop(d1, "school").catch(() => {});
    const cat = async (org) => {
      L._resetCatalogCacheState();
      const res = await L.catalogGet({ env, waitUntil: () => {}, request: { url: shopOrigin(org) + "/api/catalog", method: "GET", headers: { get: () => null } } });
      return JSON.parse(await res.text());
    };
    let c = await cat("club");
    ok("the catalog sends the other states in percent ({ IN: 7, WI: 5 }) next to the home rate", same(c.catalog.salesTaxStates, { IN: 7, WI: 5 }) && c.catalog.salesTaxRate === 6.25 && c.catalog.salesTaxJurisdiction === "IL");
    c = await cat("school");
    ok("a tax-exempt shop's catalog: no other states and no home rate", same(c.catalog.salesTaxStates, {}) && c.catalog.salesTaxRate === 0);
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", states: [{ state: "IN", rateBps: 575 }] });
    await L.bumpCatalogVersion(d1);
    c = await cat("club");
    ok("a changed list reaches the catalog (IN at 5.75%, WI gone)", same(c.catalog.salesTaxStates, { IN: 5.75 }));
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", states: [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }] });

    const inv = async (id) => {
      const tok = (await L.sendOrderInvoice(d1, { orderId: id, orgId: "club", sentTo: "pat@example.com", message: "", allowDelivery: false })).token;
      const res = await L.invoiceGet({ env, request: { url: shopOrigin("club") + "/api/invoice?token=" + tok, headers: { get: () => null } } });
      return JSON.parse(await res.text()).invoice;
    };
    let v = await inv("X-IN");
    ok("the invoice page of an Indiana order names Indiana and its 7%", v.taxJurisdiction === "IN" && v.taxRate === 7);
    v = await inv("X-IL");
    ok("…an Illinois order names Illinois", v.taxJurisdiction === "IL" && v.taxRate === 6.25);
    v = await inv("X-PU");
    ok("…a pickup order names the home state", v.taxJurisdiction === "IL");
    v = await inv("X-OH");
    ok("…an Ohio order (not collected in) names the home state, with no tax", v.taxJurisdiction === "IL" && v.salesTax === 0);
  }

  console.log("\n=== 6. The reports, by state ===");
  // A fresh set of October orders, at the edges of the month, on a database of their own.
  const r1 = await createD1();
  r1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) r1.execFile(read("migrations/" + f));
  r1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${t}','${t}',1);
    INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready, taxExempt) VALUES ('school','school','Example School District','Gear.','#654321','${t}','${t}',1,1);`);
  await L.setLocaleSettings(r1, { timeZone: "America/Chicago", country: "US" });
  for (const org of ["club", "school"]) {
    await L.createProduct(r1, org, { productId: "tee", type: "shirt", name: "Example Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true, reorderQr: "none" });
    await L.createProduct(r1, org, { productId: "svc", type: "shirt", name: "Setup service", pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true, noBlankNeeded: true, reorderQr: "none", taxable: false });
  }
  await L.setSalesTaxSettings(r1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }, { state: "MI", rateBps: 600 }] });
  const put = (orderId, st, placedAt, extra = {}, items = [line("tee", 5)]) => L.insertOrder(r1, Object.assign({ orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com",
    placedAt, ...(st ? { shippingAddress: addr(st) } : {}) }, extra), items);
  await put("R-SEP", "IN", "2026-10-01T04:59:59.000Z");             // the moment before October in Chicago (11:59:59 PM Sep 30): never in it
  await put("R-IN1", "IN", "2026-10-01T05:00:00.000Z");             // midnight starting Oct 1 in Chicago; $100, $7.00
  await put("R-IN2", "IN", "2026-11-01T04:59:59.000Z", { rushRequested: true, rushFee: 50, rushFeeTaxable: true }, [line("tee", 5), line("svc", 1, 10)]);
  await put("R-IL", "IL", "2026-10-10T12:00:00.000Z");              // $6.25
  await put("R-PU", "", "2026-10-11T12:00:00.000Z");                // $6.25
  await put("R-OH", "OH", "2026-10-12T12:00:00.000Z");              // untaxed
  await put("R-WI", "WI", "2026-10-13T12:00:00.000Z");              // $5.00, WI is later taken off the list
  await put("R-EXIN", "IN", "2026-10-14T12:00:00.000Z", { orgId: "school" });
  await put("R-NOV", "IN", "2026-11-01T05:00:00.000Z");             // the moment after October in Chicago: never in it
  // Refunds in October: $21.40 of an Indiana order (tax inside: $1.40), $10.625 rounded of Illinois, and $50 of Ohio.
  r1._raw.exec(`INSERT INTO order_payments (orderId, amountCents, receivedAt, note, kind) VALUES ('R-IN1', -2140, '2026-10-20T12:00:00.000Z', 'x', 'refund'),
    ('R-IL', -2125, '2026-10-21T12:00:00.000Z', 'x', 'refund'), ('R-OH', -5000, '2026-10-22T12:00:00.000Z', 'x', 'refund');
    INSERT INTO expense_categories (name, deductionType, scheduleCLine, deductiblePct, useTaxable, createdAt, updatedAt) VALUES ('Shop supplies (use tax)','deductible','22',100,1,'t','t');`);
  r1._raw.run("INSERT INTO expenses (expenseDate, description, categoryId, amountCents, vendor, vendorChargedTax, createdAt, updatedAt) VALUES ('2026-10-05','Example thread',(SELECT id FROM expense_categories WHERE name = 'Shop supplies (use tax)'),10000,'Example Supply',0,'t','t')");
  await L.setSalesTaxSettings(r1, { rateBps: 625, jurisdiction: "IL", states: [{ state: "IN", rateBps: 700 }, { state: "MI", rateBps: 600 }] });   // WI removed after its sale
  // October on the business's clock (Chicago), as the report's action asks for it (businessRange_); its months are Chicago's.
  const FROM = "2026-10-01T05:00:00.000Z", TO = "2026-11-01T04:59:59.999Z";
  {
    const rep = await L.getSalesTaxReport(r1, FROM, TO);
    const at = (st, ex = false) => rep.find(r => r.state === st && r.exempt === ex);
    ok("the report's rows carry each state's rate on file: Indiana 7, Illinois 6.25, pickup the home 6.25",
      at("IN").ratePct === 7 && at("IL").ratePct === 6.25 && at("").ratePct === 6.25);
    ok("…Ohio (not collected in) and Wisconsin (taken off the list) have none", at("OH").ratePct === null && at("WI").ratePct === null);
    ok("…the month's edges: the Indiana rows hold October's two orders only (not September's, not November's)", at("IN").orders === 2);

    const ret = await L.getSalesTaxReturn(r1, FROM, TO);
    const st = ret.returns.map(r => r.state);
    ok("one return per state: the home state first, then the listed states in the list's order, then a state since removed that has taxed sales", same(st, ["IL", "IN", "MI", "WI"]));
    const R = Object.fromEntries(ret.returns.map(r => [r.state, r]));
    ok("each return says home or not and its rate (basis points and percent)", R.IL.home === true && R.IL.rateBps === 625 && R.IL.ratePct === 6.25 &&
      R.IN.home === false && R.IN.rateBps === 700 && R.IN.ratePct === 7 && R.MI.rateBps === 600);
    ok("the removed state (WI) has no rate on file", R.WI.rateBps === null && R.WI.ratePct === null);
    ok("the old top-level fields are the home state's return", same(ret.months, R.IL.months) && same(ret.total, R.IL.total) && ret.jurisdiction === "IL" && ret.ratePct === 6.25 && same(ret.useTaxItems, R.IL.useTaxItems));
    ok("Indiana's return: its own taxable sales ($100 + $100 goods + the $50 taxed rush fee = $250) and tax ($7 + $7 + $3.50 = $17.50)",
      R.IN.total.taxableSales === 250 && R.IN.total.taxCollected === 17.5);
    ok("…the non-taxable service line ($10) and the exempt shop's $100 Indiana order are its deductions", R.IN.total.nonTaxableSales === 10 && R.IN.total.exemptSales === 100);
    ok("…Indiana's refund takes off its tax ($1.40) on Indiana's return", R.IN.total.taxRefunded === 1.4 && R.IN.total.totalDue === 16.1);
    ok("…no use tax on another state's return", R.IN.total.useTax === 0 && same(R.IN.useTaxItems, []));
    ok("Illinois's return: its own and pickup sales taxable ($200, $12.50 tax)", R.IL.total.taxableSales === 200 && R.IL.total.taxCollected === 12.5);
    ok("…every sale shipped to another state is its interstate deduction (IN $210 + $50 rush, OH $100, WI $100)", R.IL.total.interstateSales === 460);
    ok("…the exempt shop's Indiana sale is the home return's exempt sale", R.IL.total.exemptSales === 100);
    ok("…its refund of tax: Illinois's $1.25 (Ohio's refund carried none)", R.IL.total.taxRefunded === 1.25);
    ok("…use tax at the home rate on the untaxed $100 purchase ($6.25), on the home return only", R.IL.total.useTax === 6.25 && R.IL.useTaxItems.length === 1 && R.IL.useTaxItems[0].useTax === 6.25);
    ok("…what's due: $12.50 − $1.25 + $6.25 = $17.50", R.IL.total.totalDue === 17.5);
    ok("a listed state with no sales still has its return, empty", R.MI.months.length === 0 && R.MI.total.grossSales === 0 && R.MI.total.taxCollected === 0);
    ok("Wisconsin, taken off the list after a taxed sale, still files that sale ($100, $5 tax)", R.WI.total.taxableSales === 100 && R.WI.total.taxCollected === 5);
    ok("an order to a state never collected in (Ohio) has no return of its own", !("OH" in R));
    ok("each return's months are October's", R.IN.months.length === 1 && R.IN.months[0].month === "2026-10" && R.IL.months[0].month === "2026-10");

    const ref = await L.getSalesTaxRefunds(r1, FROM, TO);
    ok("refunds by state: Indiana's on IN, Illinois's and Ohio's on the home return", ref.length === 1 &&
      same(ref[0].byState, [{ state: "IL", refunds: 2, refunded: 71.25, taxRefunded: 1.25 }, { state: "IN", refunds: 1, refunded: 21.4, taxRefunded: 1.4 }]));
    ok("…the month's totals add the states together", ref[0].refunds === 3 && ref[0].taxRefunded === 2.65);
    // A refund of the Wisconsin order (taxed at 5%, the state since taken off the list) follows its tax: $21.00 back
    // takes $1.00 of tax off Wisconsin's return, not the home return.
    r1._raw.exec("INSERT INTO order_payments (orderId, amountCents, receivedAt, note, kind) VALUES ('R-WI', -2100, '2026-10-23T12:00:00.000Z', 'wi-refund', 'refund')");
    {
      const refWi = (await L.getSalesTaxRefunds(r1, FROM, TO))[0].byState.find(x => x.state === "WI");
      ok("a refund of an order taxed in a state since removed comes off that state, at the order's rate ($1.00 of $21.00)",
        !!refWi && refWi.refunds === 1 && refWi.refunded === 21 && refWi.taxRefunded === 1);
      const R2 = Object.fromEntries((await L.getSalesTaxReturn(r1, FROM, TO)).returns.map(r => [r.state, r]));
      ok("…on Wisconsin's return, beside the sale's tax ($5 − $1 = $4 due), and the home return's refund unchanged ($1.25)",
        R2.WI.total.taxRefunded === 1 && R2.WI.total.totalDue === 4 && R2.IL.total.taxRefunded === 1.25);
    }
    r1._raw.exec("DELETE FROM order_payments WHERE note = 'wi-refund'");

    // With no home state: the one return holds everything, filed under no state.
    const r2 = await createD1();
    r2._raw.exec(read("testlib/schema-pre-0006.sql"));
    for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) r2.execFile(read("migrations/" + f));
    const none = await L.getSalesTaxReturn(r2, FROM, TO);
    ok("no settings and no sales: one empty home return with no state", none.returns.length === 1 && none.returns[0].state === "" && none.returns[0].home === true && none.total.taxCollected === 0);

    // The admin action sends the lot.
    const envR = { DB: r1, SIGNING_SECRET: env.SIGNING_SECRET, TIME_ZONE: "America/Chicago" };
    const res = await L.ordersApi({ env: envR, waitUntil: () => {}, request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => ({ key: "x", action: "getSalesTaxReport", dateFrom: "2026-10-01", dateTo: "2026-10-31" }), headers: { get: () => null } } });
    const body = JSON.parse(await res.text());
    ok("getSalesTaxReport (the action) sends the states, the returns and the rows with rates", res.status === 200 &&
      same(body.states, [{ state: "IN", rateBps: 700, ratePercent: 7 }, { state: "MI", rateBps: 600, ratePercent: 6 }]) && body.taxReturn.returns.length === 4 && body.rows.some(r => r.ratePct === 7));
    globalThis.__report = body;
  }

  console.log("\n=== 7. The storefront cart's rate by ZIP ===");
  {
    const sf = read("public/storefront.js");
    const cut = (name) => { const a = sf.indexOf("\nfunction " + name + "("); if (a < 0) throw new Error("no " + name); return sf.slice(a, sf.indexOf("\n}\n", a) + 3); };
    const zipConst = sf.slice(sf.indexOf("const ZIP3_STATES_"), sf.indexOf(";\n", sf.indexOf("const ZIP3_STATES_")) + 2);
    const S = new Function("let shippingZip = '', siteCountry = 'US', cart = [];\n" + zipConst + cut("zipStates_") + cut("isUS_") + cut("cartTaxRate_") + cut("cartTax_") +
      "\nreturn { cartTaxRate_, cartTax_, set(z, c, k){ shippingZip = z; siteCountry = c || 'US'; if (k) cart = k; } };")();
    const org = { salesTaxRate: 6.25, salesTaxJurisdiction: "IL", salesTaxStates: { IN: 7, WI: 5 }, salesTaxMode: "exclusive", products: [{ id: "tee" }, { id: "svc", taxable: false }] };
    const ship = { kind: "quote" };
    S.set("46201");
    ok("a ZIP in Indiana (listed): Indiana's 7%", same(S.cartTaxRate_(org, ship), { rate: 7, state: "IN", outOfState: false }));
    S.set("60601");
    ok("a ZIP in Illinois: the home 6.25%", same(S.cartTaxRate_(org, ship), { rate: 6.25, state: "IL", outOfState: false }));
    S.set("43215");
    ok("a ZIP in Ohio (not collected in): no tax, out of state", same(S.cartTaxRate_(org, ship), { rate: 0, state: "OH", outOfState: true }));
    S.set("46201");
    ok("pickup (no shipping chosen), even with an Indiana ZIP typed: the home rate", S.cartTaxRate_(org, { kind: "pickup" }).rate === 6.25 && S.cartTaxRate_(org, null).state === "IL");
    ok("a shop's own delivery charge typed in (manual) counts as shipping", S.cartTaxRate_(org, { kind: "manual" }).state === "IN");
    S.set("46201", "OTHER");
    ok("outside the US the ZIP isn't read: the home rate", S.cartTaxRate_(org, ship).rate === 6.25);
    S.set("462");
    ok("a ZIP too short to read: the home rate", S.cartTaxRate_(org, ship).rate === 6.25);
    S.set("46201", "US", [{ productId: "tee", lineTotal: 100 }, { productId: "svc", lineTotal: 10 }]);
    let c = S.cartTax_(org, ship, 0, 0);
    ok("the cart adds Indiana's 7% on the taxable goods only ($7.00), naming the rate and state", c.added && c.tax === 7 && c.rate === 7 && c.state === "IN" && !c.outOfState);
    c = S.cartTax_({ ...org, rush: { taxable: true } }, ship, 50, 20);
    ok("…a taxed rush fee at 7% and a $20 code's share off ($7 + $3.50 − $1.27 = $9.23)", c.tax === 9.23);
    S.set("43215");
    c = S.cartTax_(org, ship, 0, 0);
    ok("to Ohio: no tax, out of state, naming Ohio", c.added && c.tax === 0 && c.outOfState && c.state === "OH");
    S.set("46201");
    c = S.cartTax_({ ...org, salesTaxRate: 0, salesTaxJurisdiction: "IL" }, ship, 0, 0);
    ok("a home rate of 0% with other states listed still taxes an Indiana cart", c.added && c.tax === 7);
    c = S.cartTax_({ ...org, salesTaxRate: 0, salesTaxStates: {} }, ship, 0, 0);
    ok("no home rate and no other states: nothing added", !c.added && c.tax === 0);
    c = S.cartTax_({ ...org, salesTaxMode: "inclusive" }, ship, 0, 0);
    ok("prices including tax: the cart adds nothing", !c.added && c.tax === 0);
  }

  console.log("\n=== 8. The admin pages ===");
  {
    const adminJs = read("public/admin.js");
    const sent = [];
    class Loader extends ResourceLoader { fetch(url) { if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return Promise.resolve(Buffer.from("")); } }
    const avc = new VirtualConsole(); avc.sendTo(console, { omitJSDOMErrors: true });
    const adom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: avc, url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true,
      beforeParse(win) {
        win.confirm = () => true; win.scrollTo = () => {};
        win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
        win.fetch = async (url, init) => {
          const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
          if (!u.includes("/api/orders")) return reply(404, JSON.stringify({ status: "error", message: "not here" }));
          sent.push(b);
          if (b.action === "getSalesTaxReport") return reply(200, JSON.stringify(globalThis.__report));
          const r = await adminCall(b);
          return reply(r.status, JSON.stringify(r.body));
        };
      } });
    const aw = adom.window, ad = aw.document;
    await pause(150);
    await aw.loadAdminScript();
    aw.showToast = () => {};
    aw.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }]; window._adminOrgRegistry = [{ orgId: "club", name: "Example Club" }];');
    aw.eval(roles.asRole("admin"));
    const app = () => ad.getElementById("app");

    await aw.renderGlobalSettings(app()); await wait(() => !!ad.getElementById("gTaxStatesBox")); await pause(100);
    const rows = () => [...ad.querySelectorAll("#gTaxStates .gTaxStateRow")];
    ok("Global settings → Sales tax shows \"Other states you collect in\" with a row per saved state", /Other states you collect in/.test(ad.getElementById("gTaxStatesBox").textContent) &&
      same(rows().map(r => [r.querySelector(".gTaxStateCode").value, r.querySelector(".gTaxStateRate").value]), [["IN", "7"], ["WI", "5"]]));
    ok("…with help that local rates aren't added and pickup is taxed at the home rate", /local and county rates aren't added/.test(ad.getElementById("gTaxStatesBox").textContent) && /pickup is taxed at the home rate/.test(ad.getElementById("gTaxStatesBox").textContent));
    ok("…each row a state select (every state and DC), a rate box 0–15 and Remove", rows()[0].querySelectorAll(".gTaxStateCode option").length === 52 && rows()[0].querySelector(".gTaxStateRate").max === "15" && /Remove/.test(rows()[0].textContent));
    ad.getElementById("gTaxStateAdd").click(); await pause(10);
    ok("Add a state adds an empty row", rows().length === 3 && rows()[2].querySelector(".gTaxStateCode").value === "" && rows()[2].querySelector(".gTaxStateRate").value === "");
    ok("…a completely blank row isn't sent", same(aw.taxStatesCollect_(), [{ state: "IN", ratePercent: 7 }, { state: "WI", ratePercent: 5 }]));
    rows()[2].querySelector(".gTaxStateCode").value = "MI";
    ok("…a state chosen without a rate is sent with a blank rate (the server refuses it)", same(aw.taxStatesCollect_()[2], { state: "MI", ratePercent: "" }));
    rows()[2].querySelector(".gTaxStateRate").value = "6";
    rows()[1].querySelector('[data-admin-action="taxStateRemove_"]').click(); await pause(10);
    ok("Remove takes its row off", same(aw.taxStatesCollect_(), [{ state: "IN", ratePercent: 7 }, { state: "MI", ratePercent: 6 }]));
    sent.length = 0;
    aw.submitGlobalSettings();
    await wait(() => sent.some(b => b.action === "saveGlobalSettingsAll")); await pause(150);
    const s = sent.find(b => b.action === "saveGlobalSettingsAll");
    ok("Save sends the rows with the sales tax section", !!s && same(s.settings.salesTax.states, [{ state: "IN", ratePercent: 7 }, { state: "MI", ratePercent: 6 }]));
    ok("…and they are saved", same((await L.getSalesTaxSettings(d1)).states, [{ state: "IN", rateBps: 700 }, { state: "MI", rateBps: 600 }]));
    const country = ad.getElementById("gLocaleCountry");
    country.value = "OTHER"; country.dispatchEvent(new aw.Event("change", { bubbles: true })); aw.regionCountryChanged_(); await pause(10);
    ok("Region outside the US hides the other states and sends no list (kept as it is)", ad.getElementById("gTaxStatesBox").style.display === "none" && aw.taxStatesCollect_() === null);
    ok("the row html escapes and upper-cases what it is given", /value="OH" selected/.test(aw.taxStateRowHtml_("oh", 5)) && /aria-label="State tax rate/.test(aw.taxStateRowHtml_("", "")));

    // The Sales tax report: a table of returns by state, each other state's return, and a CSV each.
    const csvs = [];
    aw.downloadCsv_ = (name, rows, cols) => csvs.push({ name, rows, cols });
    await aw.renderSalesTaxReport(app());
    await wait(() => !!ad.querySelector(".taxStateReturns")); await pause(50);
    const trs = [...ad.querySelectorAll(".taxStateReturns tbody tr")];
    ok("the report shows Returns by state: IL (home), IN, MI, WI", same(trs.map(tr => tr.dataset.state), ["IL", "IN", "MI", "WI"]) && /IL \(home\)/.test(trs[0].textContent));
    ok("…with each state's rate, \"not on file\" for the state since removed", /7%/.test(trs[1].textContent) && /not on file/.test(trs[3].textContent));
    ok("…Indiana's due ($16.10)", /\$16\.10/.test(trs[1].textContent));
    const tIN = ad.querySelector('.taxStateReturn[data-state="IN"]'), tMI = ad.querySelector('.taxStateReturn[data-state="MI"]');
    ok("each other state's own return table, by month; none for the home state (it's the main table)", !!tIN && !!tMI && !ad.querySelector('.taxStateReturn[data-state="IL"]') && /Oct/.test(tIN.textContent));
    ok("…a listed state with no sales says so", /No sales shipped to MI in this period\./.test(tMI.textContent));
    ok("the detail by ship-to state names each state's rate, or not collected", [...ad.querySelectorAll("td")].some(td => /^OH · not collected$/.test(td.textContent.trim())) && [...ad.querySelectorAll("td")].some(td => /^IN · 7%$/.test(td.textContent.trim())));
    trs[1].querySelector(".taxReturnCsv").click();
    const csv = csvs[0];
    ok("Download on Indiana's row gives Indiana's return as a CSV named for the state and dates", !!csv && csv.name === "sales-tax-return-IN-2026-10-01-to-2026-10-31.csv");
    ok("…month by month then the total, each row with the state and rate", !!csv && csv.rows.length === 2 && csv.rows[1].month === "Total" && csv.rows.every(r => r.state === "IN" && r.ratePct === 7) && csv.rows[1].taxCollected === 17.5);

    // The tax packet's sales tax section.
    const html = aw.taxPacketHtml_({ dateFrom: "2026-10-01", dateTo: "2026-10-31", errors: {}, tax: globalThis.__report }, ["salestax"], { today: "2026-11-02" });
    const pd = new JSDOM(html).window.document;
    const h = [...pd.querySelectorAll("h3")].find(x => x.textContent === "Other states");
    const tbl = h && h.nextElementSibling && h.nextElementSibling.nextElementSibling;
    const trows = tbl ? [...tbl.querySelectorAll("tbody tr")].map(tr => [...tr.children].map(td => td.textContent.trim())) : [];
    ok("the tax packet lists the other states' returns under \"Other states\", saying use tax is the home state's only", !!h && /Use tax is the home state's only/.test(h.nextElementSibling.textContent));
    ok("…one row each (IN, MI, WI) with rate and due", same(trows.map(r => r[0]), ["IN", "MI", "WI"]) && trows[0][1] === "7%" && trows[2][1] === "not on file" && trows[0][8] === "$16.10");
    const one = aw.taxPacketHtml_({ dateFrom: "2026-10-01", dateTo: "2026-10-31", errors: {}, tax: { ...globalThis.__report, taxReturn: { ...globalThis.__report.taxReturn, returns: [globalThis.__report.taxReturn.returns[0]] } } }, ["salestax"], { today: "2026-11-02" });
    ok("…and no such section when the home state is the only one", !/<h3>Other states<\/h3>/.test(one));
  }

  finished = true;
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
