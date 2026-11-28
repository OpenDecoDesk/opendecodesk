process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { shopOrigin, ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 10 fixes: the real db.js, email.js, catalog.js and orders.js on sql.js, the real admin.js and storefront.js in
// jsdom. Invented data only.
//   1. Shop rate → People and pay: getShopRate / saveShopRate send `users: [{ id, name }]` (active users only) and the
//      "Linked user" select is drawn from it; only roles that can open the Shop rate get those answers.
//   2. The product form warns when the minimum can't be reached online (50 of one size/color a line): "Customers can
//      order at most 50 of one size online, so this minimum can't be reached with one size." Save isn't refused.
//   3. A shop whose access ran out (or whose code changed) mid-checkout: the 403 {status:"locked"} on Place order (or a
//      code check) brings the access-code page back, the cart kept in sessionStorage; the right code opens the shop
//      again with the cart.
//   4. Tax after a state is added: an order placed to a state not collected in (home rate stored, untaxed) is taxed at
//      that state's own rate once it is edited after the state is added — not at the stale home rate. Reading it never
//      changes it; a taxed order keeps its rate; an order made from a quote keeps the quote's.
//   5. saveGlobalSettingsAll by an Admin: a bad list of other states (a duplicate, the home state, an unknown code, a
//      rate over 15%) refuses the whole save, naming the Sales tax section.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { return true; }\n";
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "const catalogApi = (function(){\n" + strip(read("functions/api/catalog.js")) + "\nreturn { onRequestGet }; })();\n" +
  "return { ordersApi, catalogGet: catalogApi.onRequestGet, createProduct, publishShop, _resetCatalogCacheState, getOrderById, insertOrder, addOrderItem,\n" +
  "  updateOrderShipping, setSalesTaxSettings, getSalesTaxSettings, getAccountingSettings, setOrgAccess, shopAccessCodeHash };")();

global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const reply = (status, text) => ({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text, headers: { get: () => null } });

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-435", TIME_ZONE: "UTC" };
  const t = "2026-11-02T15:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${t}','${t}',1);
    INSERT INTO users (id, email, name, role, status, createdAt, updatedAt) VALUES (7,'pat@example.com','Pat Example','production','active','${t}','${t}');
    INSERT INTO users (id, email, name, role, status, createdAt, updatedAt) VALUES (8,'sam@example.com','Sam Example','staff','disabled','${t}','${t}');
    INSERT INTO users (id, email, name, role, status, createdAt, updatedAt) VALUES (9,'lee@example.com','','manager','active','${t}','${t}');`);
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true, reorderQr: "none" });
  await L.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Club Cap", pricingMode: "flat", flatPrice: 15, visible: true, noDesignNeeded: true, noBlankNeeded: true, minQty: 60 });
  await L.createProduct(d1, "club", { productId: "polo", type: "shirt", name: "Club Polo", pricingMode: "sized", sizePricing: { S: 30, M: 30 }, visible: true, noDesignNeeded: true, noBlankNeeded: true, minQty: 120 });

  // The admin side: real orders.js on the admin host, as the role in globalThis.__role (Admin when unset).
  const adminCall = async (body) => {
    const res = await L.ordersApi({ env, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };

  console.log("=== 1. Shop rate: the People table's linked users ===");
  {
    const a = await adminCall({ action: "getShopRate" });
    const users = a.body.shopRate && a.body.shopRate.users;
    ok("getShopRate sends users as [{ id, name }]", a.status === 200 && Array.isArray(users) && users.every(u => Object.keys(u).sort().join() === "id,name"));
    ok("…active users only (Sam, disabled, isn't there); a user with no name goes by the email",
      JSON.stringify(users) === JSON.stringify([{ id: 9, name: "lee@example.com" }, { id: 7, name: "Pat Example" }]));
    const s = await adminCall({ action: "saveShopRate", shopRate: { hoursPerWeek: 20, weeksPerYear: 48, people: [{ id: "p1", name: "Pat", userId: 7, annualPayCents: 3000000 }] } });
    ok("saveShopRate's answer carries them too (the page redraws from it)", s.status === 200 && Array.isArray(s.body.shopRate.users) && s.body.shopRate.users.length === 2);
    ok("only roles that can open the Shop rate get these answers (Admin; not Manager, Back office or Production)",
      roles.lowest("getShopRate") === "admin" && roles.lowest("saveShopRate") === "admin" && !roles.may("manager", "getShopRate"));
  }

  // The admin page in jsdom, every call answered by the real orders.js.
  const adminJs = read("public/admin.js");
  const sent = [];
  class Loader extends ResourceLoader { fetch(url, o) { if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return Promise.resolve(Buffer.from("")); } }
  const avc = new VirtualConsole(); avc.sendTo(console, { omitJSDOMErrors: true });
  const adom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: avc, url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true,
    beforeParse(win) {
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
  aw.showToast = () => {};
  aw.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }]; window._adminOrgRegistry = [{ orgId: "club", name: "Example Club" }];');
  aw.eval(roles.asRole("admin"));
  const appEl = () => ad.getElementById("app");

  {
    await aw.renderShopRate(appEl()); await pause(100);
    const sel = ad.querySelector("#srPeople tr.sr-person .sr-puser");
    ok("the Shop rate page draws a User column and a Linked user select on each person", !!sel && [...ad.querySelectorAll("#srPanel th")].some(th => th.textContent.trim() === "User"));
    const opts = sel ? [...sel.options].map(o => [o.value, o.textContent]) : [];
    ok("…choices: none, then the active users by name (no disabled user)", JSON.stringify(opts) === JSON.stringify([["", "—"], ["9", "lee@example.com"], ["7", "Pat Example"]]));
    ok("…Pat's saved link is selected", !!sel && sel.value === "7");
    ad.getElementById("srAddPerson").click(); await pause(20);
    const rows = [...ad.querySelectorAll("#srPeople tr.sr-person")];
    ok("a person added on the page gets the select too", rows.length === 2 && !!rows[1].querySelector(".sr-puser"));
    rows[1].querySelector(".sr-pname").value = "Lee"; rows[1].querySelector(".sr-puser").value = "9";
    ok("the choice is what the page saves (userId)", JSON.stringify(aw.shopRateChoices_().people.map(p => p.userId)) === JSON.stringify([7, 9]));
  }

  console.log("\n=== 2. The product form: a minimum that can't be reached online ===");
  const MSG = "Customers can order at most 50 of one size online, so this minimum can't be reached with one size.";
  const productOf = async (pid) => (await adminCall({ action: "listProducts", org: "club" })).body.products.find(p => p.productId === pid);
  const note = () => ad.getElementById("prodFormMinQtyNote");
  const typeMin = (v) => { const b = ad.getElementById("prodFormMinQty"); b.value = String(v); b.dispatchEvent(new aw.Event("input", { bubbles: true })); };
  {
    aw.renderProductForm(appEl(), "club", await productOf("cap")); await pause(80);
    ok("a one-size product with a minimum of 60: the form warns, in words", !!note() && note().textContent.includes(MSG) && note().style.display !== "none");
    ok("…in the box's status line (role=status)", note().getAttribute("role") === "status");
    typeMin(50); await pause(10);
    ok("50 can be reached (one line of 50): no warning", !note().textContent.includes(MSG) && note().style.display === "none");
    typeMin(51); await pause(10);
    ok("51 warns again, as it is typed", note().textContent.includes(MSG) && note().style.display !== "none");
    sent.length = 0;
    ad.querySelector('[data-admin-action="submitProductForm"]').click();
    await wait(() => sent.some(b => b.action === "updateProduct"));
    await pause(150);
    ok("Save isn't refused: the product is saved with the minimum of 51", (await productOf("cap")).minQty === 51 && !(ad.getElementById("prodFormError") && ad.getElementById("prodFormError").textContent.trim()));
  }
  {
    aw.renderProductForm(appEl(), "club", await productOf("polo")); await pause(80);
    ok("two sizes (S, M) and a minimum of 120: over 50 × 2, so the form warns, naming the 100 pieces at most", /at most 50 of each size and color online — 2 choices, 100 pieces at most/.test(note().textContent) && note().style.display !== "none");
    typeMin(100); await pause(10);
    ok("100 can be reached with two sizes: no warning", note().style.display === "none");
    const l = ad.getElementById("prodFormSize-L"); l.value = "32"; l.dispatchEvent(new aw.Event("input", { bubbles: true }));
    typeMin(120); await pause(10);
    ok("a third size offered makes 120 reachable: no warning", note().style.display === "none");
  }

  console.log("\n=== 3. The shop's access runs out mid-checkout ===");
  {
    // A coded shop, unlocked through the real unlockShop; the browser's cookie jar is the fetch stand-in's.
    await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Lions 2026"), message: "Ask your coach for the code." });
    await L.publishShop(d1, "club").catch(() => {});
    let jar = "";
    const calls = [];
    const vc = new VirtualConsole(); vc.on("jsdomError", () => {});
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("club") + "/", pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.scrollTo = () => {}; win.alert = () => {};
        win.fetch = async (u, opts) => {
          const url = shopOrigin("club") + String(u), body = opts && opts.body ? JSON.parse(opts.body) : null;
          calls.push({ url: String(u), body });
          const waits = [];
          const ctx = { env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
            request: { url, method: opts && opts.method || "GET", json: async () => body, headers: { get: (n) => /^cookie$/i.test(n) ? jar : null } } };
          L._resetCatalogCacheState();
          const res = String(u).startsWith("/api/catalog") ? await L.catalogGet(ctx) : await L.ordersApi(ctx);
          await Promise.all(waits);
          const set = res.headers.get("Set-Cookie");
          if (set) jar = set.split(";")[0];
          return reply(res.status, await res.text());
        };
      } });
    const w = dom.window, d = w.document, $ = (id) => d.getElementById(id);
    await wait(() => !!$("shopLockedForm"));
    ok("(the coded shop opens on its access-code page)", !!$("shopLockedForm") && !$("shopLockedAgain"));
    $("shopLockedCode").value = "lions 2026";
    $("shopLockedForm").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
    await wait(() => !!$("ticketPanel"));
    ok("(the right code opens the shop)", !!$("ticketPanel") && /odd_shop_club=/.test(jar));
    d.querySelector('[data-action="add"][data-pid="tee"]').click();
    d.querySelector('.cart-line [data-action="qty"][data-d="1"]').click();
    ok("(two Club Tees in the cart)", w.eval("cart.length === 1 && cart[0].qty === 2"));

    // The owner changes the code: this visitor's cookie no longer opens the shop.
    await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Tigers 2027") });
    $("custName").value = "Pat Example"; $("custContact").value = "pat@example.com";
    if ($("custPaymentMethod")) $("custPaymentMethod").value = "Check";
    const before = calls.length;
    $("placeOrderBtn").click();
    await wait(() => !!$("shopLockedForm"));
    const submit = calls.slice(before).find(c => c.url.startsWith("/api/orders") && c.body && !c.body.action);
    ok("Place order went to the server, which refused it as locked", !!submit && !d.querySelector(".confirmation"));
    ok("the access-code page comes back instead of only a message", !!$("shopLockedForm") && !$("ticketPanel"));
    ok("…saying the access ended and the cart is kept", !!$("shopLockedAgain") && /your cart is kept/.test($("shopLockedAgain").textContent));
    ok("…with the shop's own message from the catalog", /Ask your coach for the code\./.test($("shopLocked").textContent));
    const kept = JSON.parse(w.sessionStorage.getItem("cart:club") || "null");
    ok("the cart is kept in sessionStorage", Array.isArray(kept) && kept.length === 1 && kept[0].productId === "tee" && kept[0].qty === 2);
    $("shopLockedCode").value = "Tigers 2027";
    $("shopLockedForm").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
    await wait(() => !!$("ticketPanel"));
    ok("the new code opens the shop again", !!$("ticketPanel") && !$("shopLockedForm"));
    ok("…with the cart as it was (two Club Tees)", w.eval("cart.length === 1 && cart[0].productId === 'tee' && cart[0].qty === 2") && !!d.querySelector(".cart-line"));

    // Any other gated action (a code or gift card check, Net 30, shipping, the ship date, an upload) goes through the same
    // check on its answer.
    await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Bears 2028") });
    const relock = w.eval("shopRelockIf_");
    ok("any gated action's 403 {status:'locked'} is recognised (and only that)", relock({ status: 403 }, { status: "locked" }) === true &&
      relock({ status: 403 }, { status: "error", message: "no" }) === false && relock({ status: 400 }, { status: "locked" }) === false);
    await wait(() => !!$("shopLockedForm"));
    ok("…and brings the access-code page back, the cart still kept", !!$("shopLockedAgain") && JSON.parse(w.sessionStorage.getItem("cart:club") || "[]").length === 1);
    await L.setOrgAccess(d1, "club", { hash: null });
  }

  console.log("\n=== 4. Tax after a state is added ===");
  {
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [] });
    const line = (qty = 1) => ({ productId: "tee", name: "Club Tee", type: "shirt", size: "", qty, unitPrice: 20, personalizationFee: 0 });
    const place = (orderId, state, opts) => L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat", contact: "pat@example.com", placedAt: t,
      shippingAddress: { name: "Pat", line1: "1 Main St", city: "Indianapolis", state, zip: state === "IN" ? "46201" : "60601" } }, [line(5)], opts);
    const order = async (id) => L.getOrderById(d1, id);
    const rate = (id) => d1.q("SELECT taxRateBps FROM orders WHERE orderId = ?", id)[0].taxRateBps;
    await place("IN-1", "IN");
    await place("IN-2", "IN");
    await place("IN-Q", "IN", { taxRateBps: 625 });
    d1._raw.exec(`INSERT OR IGNORE INTO customers (name, email, createdAt, updatedAt) VALUES ('Pat','pat@example.com','${t}','${t}');
      INSERT INTO estimates (number, orgId, customerId, status, orderId, createdAt, updatedAt, taxRateBps) VALUES ('Q-00001','club',(SELECT id FROM customers WHERE email = 'pat@example.com'),'converted','IN-Q','${t}','${t}',625);`);
    ok("(placed to Indiana, not collected in: untaxed, the home rate stored)", (await order("IN-1")).salesTax === 0 && rate("IN-1") === 625);
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }] });
    const read1 = await order("IN-1");
    ok("Indiana added at 7%: reading the order doesn't change it (still untaxed, home rate stored)", read1.salesTax === 0 && rate("IN-1") === 625);
    await L.addOrderItem(d1, "IN-1", "club", { productId: "tee", name: "Club Tee", type: "shirt", size: "", qty: 1, unitPrice: 20 });
    const o1 = await order("IN-1");
    ok("an item added: the order is taxed at Indiana's 7% ($120 → $8.40), not the stale home 6.25%", rate("IN-1") === 700 && o1.salesTax === 8.4 && o1.items.every(i => i.taxRate === 7));
    await L.updateOrderShipping(d1, "IN-2", { shippingAddress: { name: "Pat", line1: "2 Elm St", city: "Indianapolis", state: "IN", zip: "46202" }, totalWeightOz: 0, shippingCost: 0, shippingMethod: "" });
    const o2 = await order("IN-2");
    ok("an address edited within Indiana: Indiana's 7% too ($100 → $7.00)", rate("IN-2") === 700 && o2.salesTax === 7);
    await L.addOrderItem(d1, "IN-Q", "club", { productId: "tee", name: "Club Tee", type: "shirt", size: "", qty: 1, unitPrice: 20 });
    ok("an order made from a quote keeps the quote's rate", rate("IN-Q") === 625);
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 750 }] });
    await L.addOrderItem(d1, "IN-1", "club", { productId: "tee", name: "Club Tee", type: "shirt", size: "", qty: 1, unitPrice: 20 });
    ok("an order already taxed keeps its own rate when Indiana's changes (7%, not 7.5%)", rate("IN-1") === 700 && (await order("IN-1")).items.every(i => i.taxRate === 7));
  }

  console.log("\n=== 5. Global settings → Save with a bad list of other states ===");
  {
    globalThis.__role = "admin";
    ok("(an Admin may save Global settings)", roles.may("admin", "saveGlobalSettingsAll"));
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }] });
    const taxBefore = JSON.stringify(await L.getSalesTaxSettings(d1)), saleDateBefore = (await L.getAccountingSettings(d1)).saleDate;
    const other = saleDateBefore === "placed" ? "shipped" : "placed";
    const save = (states) => adminCall({ action: "saveGlobalSettingsAll", settings: { accounting: { saleDate: other }, salesTax: { ratePercent: 6.25, jurisdiction: "IL", taxMode: "exclusive", states } } });
    const cases = [
      ["a state twice", [{ state: "IN", ratePercent: 7 }, { state: "IN", ratePercent: 7 }]],
      ["the home state in the list", [{ state: "IL", ratePercent: 6 }]],
      ["a code that isn't a state", [{ state: "ZZ", ratePercent: 5 }]],
      ["a rate over 15%", [{ state: "OH", ratePercent: 15.5 }]],
    ];
    for (const [what, states] of cases) {
      const r = await save(states);
      const unchanged = JSON.stringify(await L.getSalesTaxSettings(d1)) === taxBefore && (await L.getAccountingSettings(d1)).saleDate === saleDateBefore;
      ok(`${what}: refused (400), naming the Sales tax section, with a sentence`, r.status === 400 && r.body.section === "Sales tax" && typeof r.body.message === "string" && r.body.message.length > 5);
      ok(`…and nothing saved — not the tax, nor the Bookkeeping section sent with it (${what})`, unchanged);
    }
    const good = await save([{ state: "IN", ratePercent: 7 }, { state: "WI", ratePercent: 5 }]);
    ok("a good list saves, with the rest of the save", good.status === 200 && JSON.stringify((await L.getSalesTaxSettings(d1)).states) === JSON.stringify([{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }]) &&
      (await L.getAccountingSettings(d1)).saleDate === other);
  }
  finished = true;
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
