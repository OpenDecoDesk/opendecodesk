process.env.TZ = "America/Chicago";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// Phase 10's fallbacks in db.js and email.js that the feature tests (test435–test443) never reach: an answer with no
// results list, a row with a field missing, a database from before a migration or one that fails, an older caller's
// shape. The real db.js and email.js (hostConfig.js, http.js and catalogValidation.js beside them) on sql.js with every
// migration applied; a few statements are failed or reshaped by a wrapper around the database. Invented data only.
//   1. Sales tax by state: no list of other states; a quote check that can't be read; no rows to look at; a move back
//      to a home rate of 0; an order to a state not collected in at a home rate of 0.
//   2. The shop access token with no "set at" time; a shop row whose code has no "set at" time (the org, the catalog).
//   3. A product's minimum on a database that fails; the pickup email's invoice token without the table, or failing.
//   4. The Shop rate: a stored setting that isn't an object, generated ids (with and without crypto.randomUUID), rows
//      typed without ids or names, the shared home expenses read failing or answering oddly, a stored setting that
//      can't be read while saving; the tax packet's home office when the Shop rate can't be read.
//   5. The codes on orders: as a list, before migrations/0120 (no freeShipping), before 0115, failing reads, odd rows.
//   6. The sales tax return's taxed rush fee in tax-inclusive prices, a refund
//      summary without per-state figures, and a refund of an order stored at 0%.
//   7. Email: the receipt's free-shipping code note from the order's code details, the per-email switch when the
//      settings can't be read, the pickup email with no items list, a quote's free-shipping codes.
// Every date is fixed; the time zone is America/Chicago.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rejects = async (p) => { try { await p; return null; } catch (e) { return e || new Error("rejected"); } };

global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };
global.caches = { default: { async match() { return undefined; }, async put() {} } };
const sent = [];
// The real email.js, then a send_ that only records (the later declaration of the same name is the one that runs).
const emailSrc = strip(read("functions/_lib/email.js")) + "\nasync function send_(env, m) { sent.push(m); return true; }\n";
const L = new Function("sent",
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + emailSrc + "\n" +
  // Swap one real function for a stand-in (the old one is handed back to put it back).
  "const swap = { getSalesTaxRefunds: (f) => { const o = getSalesTaxRefunds; getSalesTaxRefunds = f; return o; },\n" +
  "  getShopRate: (f) => { const o = getShopRate; getShopRate = f; return o; }, getEmailSettings: (f) => { const o = getEmailSettings; getEmailSettings = f; return o; } };\n" +
  "return { swap, taxRateForState_, recomputeOrderTax_, insertOrder, setSalesTaxSettings, getOrderById, updateOrderShipping, setLocaleSettings, createProduct, publishShop,\n" +
  "  signShopAccessToken, verifyShopAccessToken, parseOrg_, getPublicCatalogShop, setProductMinQty_, getOrderInvoiceToken, getShopRate, computeShopRate, setShopRate,\n" +
  "  taxPacketHomeOffice_, discountCodeListByOrder_, discountCodeDetailsByOrder_, parseOrder_, getSalesTaxReturn, getSalesTaxRefunds,\n" +
  "  freeShipCodeNote_, sendShippedEmail, buildReadyForPickupEmail, estimateShipCodes };")(sent);

process.on("unhandledRejection", (e) => { process.stdout.write("an unexpected failure " + String(e && e.stack) + "\n"); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { process.stdout.write("the test ran to its end: false\n"); process.exitCode = 1; } });

const freshDb = async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  return d1;
};
// A database that fails the statements matching `re` with `message`, and answers the rest as usual.
function failing(db, re, message) {
  const boom = () => { const s = { bind: () => s, run: async () => { throw new Error(message); }, all: async () => { throw new Error(message); }, first: async () => { throw new Error(message); } }; return s; };
  return new Proxy(db, { get(t, k) { if (k === "prepare") return (sql) => (re.test(sql) ? boom() : t.prepare(sql)); const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
}
// A database that runs the statements matching `re` and hands `fix(method, answer)` back instead of the answer.
function shaped(db, re, fix) {
  const wrap = (sql, st) => ({ bind: (...p) => wrap(sql, db.prepare(sql).bind(...p)),
    first: async (c) => fix("first", await st.first(c)), all: async () => fix("all", await st.all()), run: async () => fix("run", await st.run()) });
  return new Proxy(db, { get(t, k) { if (k === "prepare") return (sql) => (re.test(sql) ? wrap(sql, t.prepare(sql)) : t.prepare(sql)); const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
}
// A database made of one function: every statement's answer is `answer(sql)` (a throw is the statement failing).
const fakeDb = (answer) => ({ prepare: (sql) => { const s = { bind: () => s, all: async () => answer(sql), first: async () => answer(sql), run: async () => answer(sql) }; return s; } });
const plain = (o) => JSON.parse(JSON.stringify(Object.assign({}, o)));

const T = "2026-10-01T05:00:00.000Z";
const ZIP = { IN: "46201", IL: "60601", OH: "43215" };
const addr = (st) => ({ name: "Pat Example", line1: "1 Main St", city: "Example City", state: st, zip: ZIP[st] });
const line = (qty = 5, unitPrice = 20) => ({ productId: "tee", name: "Example Tee", type: "shirt", size: "", qty, unitPrice, personalizationFee: 0 });

(async () => {
  const d1 = await freshDb();
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${T}','${T}',1);`);
  await L.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Example Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true, reorderQr: "none" });
  const place = (db, orderId, st, extra = {}, items = [line()], opts) => L.insertOrder(db, Object.assign({ orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com",
    placedAt: "2026-10-15T15:00:00.000Z", ...(st ? { shippingAddress: addr(st) } : {}) }, extra), items, opts);
  const rate = (db, id) => (db.q("SELECT taxRateBps FROM orders WHERE orderId = ?", id)[0] || {}).taxRateBps;

  console.log("=== 1. Sales tax by state ===");
  {
    ok("settings with no list of other states: another state's rate is 0, the home state's its own",
      L.taxRateForState_({ rateBps: 625, jurisdiction: "IL" }, "IN") === 0 && L.taxRateForState_({ rateBps: 625, jurisdiction: "IL" }, "IL") === 625);
    ok("…and a list that isn't a list is no other states", L.taxRateForState_({ rateBps: 625, jurisdiction: "IL", states: "IN" }, "IN") === 0);

    // Orders to Ohio while it isn't collected in: untaxed, the home rate stored as a stand-in. Then Ohio is listed.
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [] });
    await place(d1, "Q-1", "OH"); await place(d1, "Q-2", "OH");
    ok("an order to a state not collected in keeps the home rate as a stand-in, untaxed", rate(d1, "Q-1") === 625 && (await L.getOrderById(d1, "Q-1")).salesTax === 0);
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "OH", rateBps: 575 }] });
    await L.recomputeOrderTax_(failing(d1, /FROM estimates/, "no such table: estimates"), "Q-1");
    ok("Ohio listed later, on an install without the quotes table: the order isn't from a quote, so it takes Ohio's 5.75% on its next edit",
      rate(d1, "Q-1") === 575 && (await L.getOrderById(d1, "Q-1")).salesTax === 5.75);
    await L.recomputeOrderTax_(shaped(d1, /SELECT taxable, taxRateBps FROM order_items/, (m, r) => (m === "all" ? { ...r, results: undefined } : r)), "Q-2");
    ok("…an answer with no lines list reads as placed untaxed: the order takes Ohio's rate", rate(d1, "Q-2") === 575);

    // A home rate of 0: an order moved from a listed state back home takes 0, not the listed state's rate.
    await L.setSalesTaxSettings(d1, { rateBps: 0, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }] });
    await place(d1, "Q-3", "IN");
    ok("an order to Indiana (7%) with no home rate is taxed at Indiana's", rate(d1, "Q-3") === 700 && (await L.getOrderById(d1, "Q-3")).salesTax === 7);
    await L.updateOrderShipping(d1, "Q-3", { shippingAddress: addr("IL") });
    ok("…moved home where the rate is 0: 0% stored and no tax", rate(d1, "Q-3") === 0 && (await L.getOrderById(d1, "Q-3")).salesTax === 0);
    await place(d1, "Q-4", "OH");
    ok("an order to a state not collected in, with a home rate of 0, stores 0 as its stand-in", rate(d1, "Q-4") === 0);
  }

  console.log("\n=== 2. Shop access codes with no set-at time ===");
  {
    const env = { SIGNING_SECRET: "test-signing-secret-for-445" };
    const realNow = Date.now;
    Date.now = () => Date.parse("2026-11-20T18:00:00Z");
    const tok = await L.signShopAccessToken(env, "club", null);
    ok("a token signed with no set-at time is good for no set-at time (blank)", typeof tok === "string" && await L.verifyShopAccessToken(env, "club", "", tok) === true &&
      await L.verifyShopAccessToken(env, "club", undefined, tok) === true);
    ok("…and not once the code has a set-at time", await L.verifyShopAccessToken(env, "club", "2026-11-01T00:00:00.000Z", tok) === false);
    Date.now = realNow;

    const org = L.parseOrg_({ orgId: "club", subdomain: "club", name: "Example Club", accessCodeHash: "a".repeat(64), accessCodeSetAt: null, accessMessage: null });
    ok("a shop row with a code but no set-at time: the code is set, its time blank, and the hash never handed out",
      org.accessCodeSet === true && org.accessCodeSetAt === "" && org.accessMessage === "" && !JSON.stringify(org).includes("a".repeat(64)));

    await L.publishShop(d1, "club", "pat@example.com");
    d1.q("UPDATE orgs SET accessCodeHash = ?, accessCodeSetAt = NULL WHERE orgId = 'club'", "b".repeat(64));
    const shop = await L.getPublicCatalogShop(d1, "club");
    ok("the published shop follows the live code: set, with a blank set-at time",
      !!shop && shop.accessCodeSet === true && shop.accessCodeSetAt === "" && !JSON.stringify(shop).includes("b".repeat(64)));
    d1.q("UPDATE orgs SET accessCodeHash = NULL WHERE orgId = 'club'");
  }

  console.log("\n=== 3. Minimums and invoice tokens on a database that fails ===");
  {
    const e = await rejects(L.setProductMinQty_(failing(d1, /UPDATE products SET minQty/, "database is locked"), "club", "tee", 12));
    ok("saving a minimum when the database fails: the failure is passed on, not swallowed", !!e && e.message === "database is locked");
    ok("…before migrations/0123 (no minQty column) it is quietly skipped",
      (await rejects(L.setProductMinQty_(failing(d1, /UPDATE products SET minQty/, "no such column: minQty"), "club", "tee", 12))) === null);
    ok("the invoice token without the invoices table: none (blank)", await L.getOrderInvoiceToken(failing(d1, /FROM order_invoices/, "no such table: order_invoices"), "Q-1") === "");
    const e2 = await rejects(L.getOrderInvoiceToken(failing(d1, /FROM order_invoices/, "database is locked"), "Q-1"));
    ok("…a database that fails otherwise: the failure is passed on", !!e2 && e2.message === "database is locked");
  }

  console.log("\n=== 4. The Shop rate ===");
  {
    const today = new Date("2026-11-28T18:00:00Z");
    const s0 = await freshDb();
    s0.q("INSERT INTO global_settings (key, value) VALUES ('shopRate', '5')");
    ok("a stored Shop rate that isn't an object reads as nothing saved", same(await L.getShopRate(s0), {}));

    const base = { hoursPerWeek: 40, weeksPerYear: 50 };
    const eq = { name: "Example embroidery machine", costCents: 1000000, inServiceDate: "2026-01-01", years: 10 };
    let r = await L.setShopRate(s0, { ...base, equipment: [eq] }, { today });
    ok("equipment typed with no id gets one made up (eq and 8 characters)", /^eq[0-9a-f]{8}$/.test(r.equipmentItems[0].id));
    const desc = Object.getOwnPropertyDescriptor(globalThis, "crypto"), realNow = Date.now;
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
    Date.now = () => 1234567890123;
    try { r = await L.setShopRate(s0, { ...base, equipment: [eq, { ...eq, id: "bad id!" }] }, { today }); }
    finally { if (desc) Object.defineProperty(globalThis, "crypto", desc); else delete globalThis.crypto; Date.now = realNow; }
    ok("…without crypto.randomUUID: an id from the clock and the row's place (eq678901230, eq678901231)",
      same(r.equipmentItems.map(x => x.id), ["eq678901230", "eq678901231"]));

    let e = await rejects(L.setShopRate(s0, { ...base, people: [null] }, { today }));
    ok("a person row that isn't an object is refused for its missing name", !!e && e.status === 400 && e.message === "Give each person a name (up to 80 characters).");
    e = await rejects(L.setShopRate(s0, { ...base, people: [{ name: null, annualPayCents: 100 }] }, { today }));
    ok("…as is one whose name is null", !!e && e.message === "Give each person a name (up to 80 characters).");

    const input = { ...base, equipment: [{ name: "Example press", costCents: 500000, inServiceDate: "2026-01-01", years: 5 }], people: [{ annualPayCents: 5200000 }],
      home: { totalSqFt: 1000, businessSqFt: 100, costs: [{ kind: "rent", amountCents: 100000, per: "month" }] } };
    r = await L.computeShopRate(s0, { ...input, equipment: [...input.equipment, { costCents: 100000, inServiceDate: "2026-01-01", years: 1 }] }, { today });
    ok("figures from rows with no ids: equipment, a person and a home cost each read with a blank id",
      r.equipmentItems[0].id === "" && r.people[0].id === "" && r.home.costs[0].id === "" && r.equipmentItems[0].name === "Example press");
    ok("…equipment with no name reads blank and still counts ($1,000 over 1 year)", r.equipmentItems[1].name === "" && r.equipmentItems[1].countedCents === 100000);
    ok("…a person with no name reads blank and is still paid ($52,000, $26 an hour over 2,000 hours)", r.people[0].name === "" && r.people[0].annualPayCents === 5200000 && r.people[0].hourlyCents === 2600);
    ok("…a home cost with no label is named for its kind (Rent), $12,000 a year, 10% of it the business's", r.home.costs[0].label === "Rent" && r.home.costs[0].yearlyCents === 1200000 && r.home.costs[0].businessCents === 120000);

    const sharedRe = /COALESCE\(c\.sharedHome, 0\) = 1/;
    r = await L.computeShopRate(shaped(s0, sharedRe, (m, a) => (m === "all" ? { ...a, results: undefined } : a)), input, { today });
    ok("shared home expenses answered with no results list: none", same(r.home.shared, []) && r.home.yearlyCents === 120000);
    r = await L.computeShopRate(shaped(s0, sharedRe, (m, a) => (m === "all" ? { results: [{ id: 9, expenseDate: "2026-05-01", categoryId: 3, categoryName: null, description: null, amountCents: 240000 }] } : a)), input, { today });
    ok("a shared home expense with no category name or description reads blank, its business share 10% ($240)",
      r.home.shared.length === 1 && r.home.shared[0].category === "" && r.home.shared[0].description === "" && r.home.shared[0].businessCents === 24000 &&
      r.home.sharedByCategory[0].name === "" && r.home.yearlyCents === 144000);
    e = await rejects(L.computeShopRate(failing(s0, sharedRe, "database is locked"), input, { today }));
    ok("reading the shared home expenses failing (not a missing column): the failure is passed on", !!e && e.message === "database is locked");
    ok("…a missing column (before migrations/0123) is no shared expenses",
      same((await L.computeShopRate(failing(s0, sharedRe, "no such column: c.sharedHome"), input, { today })).home.shared, []));

    await L.setShopRate(s0, { ...base, equipment: [eq] }, { today });
    r = await L.setShopRate(failing(s0, /SELECT value FROM global_settings WHERE key = \?/, "database is locked"), { ...base }, { today });
    ok("saving while the stored Shop rate can't be read: saved, with nothing carried over from it", !!r && same(r.equipmentItems, []) && same(r.people, []));

    await L.setShopRate(s0, { ...base, home: { totalSqFt: 1000, businessSqFt: 100, costs: [{ kind: "rent", amountCents: 100000, per: "month" }], includeInTaxPacket: true } }, { today });
    const ho = await L.taxPacketHomeOffice_(s0, "2026-01-01", "2026-12-31");
    ok("the tax packet's home office with the Shop rate ticked for it: $1,200 of $12,000 rent", !!ho && ho.yearlyCents === 120000);
    const old = L.swap.getShopRate(async () => { throw new Error("database is locked"); });
    try { ok("…when the Shop rate can't be read: no home office section (and no failure)", await L.taxPacketHomeOffice_(s0, "2026-01-01", "2026-12-31") === null); }
    finally { L.swap.getShopRate(old); }
  }

  console.log("\n=== 5. The codes on orders ===");
  {
    const rows = [{ orderId: "A", code: "SAVE10", freeShipping: 0 }, { orderId: "A", code: "SHIPFREE", freeShipping: 1 }, { orderId: "B", code: "TEAM5", freeShipping: 0 }];
    const db = fakeDb(() => ({ results: rows }));
    ok("the codes by order, as a list of names", same(plain(await L.discountCodeListByOrder_(db, "?", ["A"])), { A: ["SAVE10", "SHIPFREE"], B: ["TEAM5"] }));
    const before0120 = fakeDb((sql) => { if (/c\.freeShipping/.test(sql)) throw new Error("no such column: c.freeShipping"); return { results: [{ orderId: "A", code: "SHIPFREE" }] }; });
    ok("before migrations/0120 (no freeShipping column): the codes read again without it, none making shipping free",
      same(plain(await L.discountCodeDetailsByOrder_(before0120, "?", ["A"])), { A: [{ code: "SHIPFREE", freeShipping: false }] }));
    ok("before migrations/0115 (no codes table): none",
      same(plain(await L.discountCodeDetailsByOrder_(fakeDb(() => { throw new Error("no such table: discount_code_uses"); }), "?", ["A"])), {}));
    let e = await rejects(L.discountCodeDetailsByOrder_(fakeDb(() => { throw new Error("database is locked"); }), "?", ["A"]));
    ok("a read that fails otherwise: the failure is passed on", !!e && e.message === "database is locked");
    const noTableEither = fakeDb((sql) => { throw new Error(/c\.freeShipping/.test(sql) ? "no such column: c.freeShipping" : "no such table: discount_codes"); });
    ok("no freeShipping column and then no codes table: none", same(plain(await L.discountCodeDetailsByOrder_(noTableEither, "?", ["A"])), {}));
    const secondFails = fakeDb((sql) => { throw new Error(/c\.freeShipping/.test(sql) ? "no such column: c.freeShipping" : "disk I/O error"); });
    e = await rejects(L.discountCodeDetailsByOrder_(secondFails, "?", ["A"]));
    ok("…the second read failing otherwise: the failure is passed on", !!e && e.message === "disk I/O error");
    ok("an answer with no results list: none", same(plain(await L.discountCodeDetailsByOrder_(fakeDb(() => ({})), "?", ["A"])), {}));
    ok("a use whose code has no text reads as a blank code",
      same(plain(await L.discountCodeDetailsByOrder_(fakeDb(() => ({ results: [{ orderId: "A", code: null, freeShipping: 1 }] })), "?", ["A"])), { A: [{ code: "", freeShipping: true }] }));
  }

  console.log("\n=== 6. The sales tax return ===");
  {
    const r1 = await freshDb();
    r1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${T}','${T}',1);`);
    await L.setLocaleSettings(r1, { timeZone: "America/Chicago", country: "US" });
    await L.createProduct(r1, "club", { productId: "tee", type: "shirt", name: "Example Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true, reorderQr: "none" });
    await L.setSalesTaxSettings(r1, { rateBps: 625, jurisdiction: "IL", taxMode: "inclusive", states: [] });
    await place(r1, "R-INC", "IL", { rushRequested: true, rushFee: 50, rushFeeTaxable: true });
    const oct = ["2026-10-01T00:00:00.000Z", "2026-10-31T23:59:59.999Z"];
    let ret = await L.getSalesTaxReturn(r1, ...oct);
    const IL = ret.returns.find(x => x.state === "IL");
    // $100 of tees and the $50 rush fee, tax inside both at 6.25%: $5.88 + $2.94 = $8.82; sales without tax $141.18.
    ok("a taxed rush fee in tax-inclusive prices: its tax is collected and taken out of taxable sales ($141.18, $8.82 tax)",
      !!IL && IL.total.taxCollected === 8.82 && IL.total.taxableSales === 141.18);

    const oldRefunds = L.swap.getSalesTaxRefunds(async () => [{ month: "2026-10", refunds: 1, refunded: 21.25, taxRefunded: 1.25 }]);
    try {
      ret = await L.getSalesTaxReturn(r1, ...oct);
      ok("a refund summary without per-state figures goes on the home return ($1.25 of tax back)", ret.returns.find(x => x.state === "IL").total.taxRefunded === 1.25);
    } finally { L.swap.getSalesTaxRefunds(oldRefunds); }

    // A November order whose fixed rate (a quote's) is 0, refunded: no tax comes back.
    await place(r1, "R-ZERO", "IL", { placedAt: "2026-11-10T15:00:00.000Z" }, [line()], { taxRateBps: 0 });
    r1._raw.exec("INSERT INTO order_payments (orderId, amountCents, receivedAt, note, kind) VALUES ('R-ZERO', -2000, '2026-11-12T12:00:00.000Z', 'x', 'refund')");
    const ref = await L.getSalesTaxRefunds(r1, "2026-11-01T00:00:00.000Z", "2026-11-30T23:59:59.999Z");
    ok("a refund of an order stored at 0%: $20 back, no tax", ref.length === 1 && ref[0].refunded === 20 && ref[0].taxRefunded === 0 && ref[0].byState[0].state === "IL");
  }

  console.log("\n=== 7. Email ===");
  {
    ok("a receipt names the free-shipping code from the order's code details when its codes list has no names",
      L.freeShipCodeNote_({ discountCodes: [{ amount: 5 }], discountCodeDetails: [{ freeShipping: true }, { code: "SHIPFREE", freeShipping: true }, { code: "SAVE10", freeShipping: false }] }) === " (code SHIPFREE)");
    ok("…and nothing when no detail names a code", L.freeShipCodeNote_({ discountCodes: [], discountCodeDetails: [{ freeShipping: true }] }) === "");

    const env = { DB: d1 };
    const order = { orderId: "E-1", contact: "pat@example.com", customerName: "Pat Example", items: [] };
    const old = L.swap.getEmailSettings(async () => { throw new Error("database is locked"); });
    try {
      sent.length = 0;
      ok("the shipped email when the email settings can't be read: sent (a switch reads as on)", await L.sendShippedEmail(env, order, { carrier: "USPS", tracking: "9400" }) === true && sent.length === 1);
      L.swap.getEmailSettings(async () => ({ shipped: false }));
      sent.length = 0;
      ok("…but not when the switch reads as off", await L.sendShippedEmail(env, order, { carrier: "USPS", tracking: "9400" }) === false && sent.length === 0);
    } finally { L.swap.getEmailSettings(old); }

    const m = await L.buildReadyForPickupEmail({ DB: d1 }, { orderId: "E-2", customerName: "Pat Example", contact: "pat@example.com", shippingMethod: "Pickup", balanceDue: 0 },
      { profile: { mailingAddress: "1 Example Way\nExample City" } });
    ok("the pickup email for an order with no items list: built, with the business's address",
      !!m && /ready for pickup — E-2/.test(m.subject) && /Pick it up at: 1 Example Way, Example City/.test(m.text));

    ok("a quote's free-shipping codes: named ones only, each once, trimmed",
      same(L.estimateShipCodes({ discountCodes: [{ code: "SHIPFREE", freeShipping: true }, { code: "SAVE10" }] }, [{ freeShipping: true }, { code: " SHIPFREE ", freeShipping: true }]), ["SHIPFREE"]));
  }

  finished = true;
})();
