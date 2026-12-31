process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { shopOrigin, ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 10 on the shop's own pages: public/storefront.js in jsdom, every call answered by the real catalog.js, orders.js
// and invoice.js over the real db.js on sql.js (with every migration). Invented shops, people, codes and rates only; the
// business time zone is America/Chicago and every order date the checks read is fixed.
//   1. A shop with an access code: the locked page (its name, eyebrow, accent and message, the code box, Open the shop,
//      the errors in its role=alert line, where focus goes), and the right code loading the shop again in place.
//   2. Locked again while in the shop: each gated answer's 403 {status:"locked"} brings the access-code page back, once,
//      the cart kept; not on a preview, not when the shop turns out to be open again.
//   3. Minimum order quantities: the note on the product, "Add N more…" under the cart's last line of that product, and
//      Place order held with its reason (said again if it is pressed anyway).
//   4. The cart's sales tax by where the order goes: another state the business collects in (its rate), a state it
//      doesn't (none, said why), the home state, and pickup (home rate).
//   5. The invoice page: the codes on the order with a Remove each, "Removing…", "Code removed." announced, focus moved
//      on, the refusals in the alert line; "Free shipping (code SHIPFREE)"; the quote page's free-shipping row.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

const mail = [];
global.fetch = async (url, init) => { if (captureMail(url, init, mail)) return MAIL_OK; throw new Error("unexpected fetch " + url); };
globalThis.__rlBlock443 = "";
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/digital.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'pat@example.com';\n" + roles.adminAs() + "\n" +
  "const rateLimited = async (env, bucket) => ({ blocked: globalThis.__rlBlock443 === bucket, retryAfter: 30 });\n" +
  "const rateLimitResponse = (s) => jsonResponse({ status: 'error', message: 'Too many tries — wait ' + s + ' seconds.' }, 429);\n" +
  "const rateLimitReserve = async (env, bucket) => ({ blocked: globalThis.__rlBlock443 !== '' && bucket.startsWith(globalThis.__rlBlock443), retryAfter: 30 }); const rateLimitRelease = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "const catalogApi = (function(){\n" + strip(read("functions/api/catalog.js")) + "\nreturn { onRequestGet }; })();\n" +
  "const invoiceApi = (function(){\n" + strip(read("functions/api/invoice.js")) + "\nreturn { onRequestGet, onRequestPost }; })();\n" +
  "return { ordersApi, catalogGet: catalogApi.onRequestGet, invoiceApi, createProduct, publishShop, _resetCatalogCacheState, insertOrder, setSalesTaxSettings,\n" +
  "  setOrgAccess, shopAccessCodeHash, saveDiscountCode, setDiscountRules, setLocaleSettings, getOrderInvoiceToken, getOrderById, setFeatures };")();

global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const reply = (status, text) => ({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text, headers: { get: () => null } });
const jsonReply = (status, obj) => reply(status, JSON.stringify(obj));
const LOCKED = () => jsonReply(403, { status: "locked", message: "This shop needs its access code." });
const txt = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : null;

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-443", TIME_ZONE: "America/Chicago", STRIPE_SECRET_KEY: "sk_test_example", SHIPPO_API_KEY: "shippo_test_x", SHIP_FROM_ZIP: "80202", DESIGNS: {}, ...MAIL_ENV };
  await L.setLocaleSettings(d1, { timeZone: "America/Chicago" });
  const t = "2026-11-02T15:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, eyebrow, "desc", accent, createdAt, updatedAt, ready, shippingEnabled) VALUES ('club','club','Example Club','Spring gear','Gear.','#123456','${t}','${t}',1,1);
    INSERT OR REPLACE INTO global_settings (key, value) VALUES ('business', '{"name":"Example Embroidery","mailingAddress":"Demo Street"}');`);
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "sized", sizePricing: { S: 20, M: 20, L: 20 }, visible: true, noDesignNeeded: true, noBlankNeeded: true, minQty: 12 });
  await L.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Club Cap", pricingMode: "flat", flatPrice: 15, visible: true, noDesignNeeded: true, noBlankNeeded: true });
  await L.createProduct(d1, "club", { productId: "bag", type: "bag", name: "Club Bag", pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true, noBlankNeeded: true, minQty: 6 });
  await L.publishShop(d1, "club").catch(() => {});
  await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Lions 2026"), message: "Ask your coach for the code." });

  // The shop page in jsdom. Its cookie jar is this stand-in's; `srv.over(url, body)` may answer a call itself.
  const shopPage = async (opts = {}) => {
    const s = { jar: "", calls: [], over: opts.over || null, keepCookie: opts.keepCookie !== false, navErrors: 0 };
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (/navigation/i.test(String(e && e.message))) s.navErrors++; });
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("club") + (opts.path || "/"), pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.scrollTo = () => {}; win.alert = () => {};
        win.fetch = async (u, o) => {
          const url = shopOrigin("club") + String(u), body = o && o.body ? JSON.parse(o.body) : null;
          s.calls.push({ url: String(u), body, method: (o && o.method) || "GET" });
          if (s.over) { const r = await s.over(String(u), body); if (r) return r; }
          const waits = [];
          const ctx = { env, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
            request: { url, method: (o && o.method) || "GET", json: async () => body, headers: { get: (n) => /^cookie$/i.test(n) ? s.jar : null } } };
          L._resetCatalogCacheState();
          const res = String(u).startsWith("/api/catalog") ? await L.catalogGet(ctx) : await L.ordersApi(ctx);
          await Promise.all(waits);
          const set = res.headers.get("Set-Cookie");
          if (set && s.keepCookie) s.jar = set.split(";")[0];
          return reply(res.status, await res.text());
        };
      } });
    s.w = dom.window; s.d = s.w.document; s.$ = (id) => s.d.getElementById(id);
    s.submit = (code) => { s.$("shopLockedCode").value = code; s.$("shopLockedForm").dispatchEvent(new s.w.Event("submit", { bubbles: true, cancelable: true })); };
    s.catalogGets = () => s.calls.filter(c => c.url.startsWith("/api/catalog")).length;
    s.unlockPosts = () => s.calls.filter(c => c.body && c.body.action === "unlockShop");
    await wait(() => !!s.$("shopLockedForm") || !!s.$("ticketPanel"));
    return s;
  };

  console.log("=== 1. The locked page of a shop with an access code ===");
  {
    const p = await shopPage();
    const { $, d } = p;
    ok("a coded shop opens on its access-code page, with none of the shop's products", !!$("shopLockedForm") && !$("ticketPanel") && !d.querySelector('[data-action="add"]') && !/Club Tee/.test(d.body.textContent));
    ok("the tab reads \"Example Club — Access code\"", d.title === "Example Club — Access code");
    ok("the shop's name is the heading, under its eyebrow \"Spring gear\"", txt(d.querySelector(".org-hero h1")) === "Example Club" && txt(d.querySelector(".org-hero .org-eyebrow-lg")) === "Spring gear");
    ok("the shop's accent colour is on the page and the button's colours come from it", /--org-accent:#123456/.test(d.querySelector(".org-hero").getAttribute("style")) &&
      /--org-accent:#123456/.test($("shopLocked").getAttribute("style")) && /var\(--org-accent\)/.test($("shopLockedOpen").getAttribute("style")));
    ok("\"This shop needs an access code\", then the owner's message \"Ask your coach for the code.\"", txt($("shopLockedTitle")) === "This shop needs an access code" &&
      /Ask your coach for the code\./.test(txt($("shopLocked"))) && !$("shopLockedAgain"));
    const box = $("shopLockedCode");
    ok("the code box is labelled \"Access code\", up to 64 characters, no autocomplete, autocapitalize or spellcheck", txt(d.querySelector('label[for="shopLockedCode"]')).startsWith("Access code") &&
      box.maxLength === 64 && box.getAttribute("autocomplete") === "off" && box.getAttribute("autocapitalize") === "off" && box.getAttribute("spellcheck") === "false");
    ok("…described by the error line, which is an assertive alert (empty at first)", box.getAttribute("aria-describedby") === "shopLockedError" &&
      $("shopLockedError").getAttribute("role") === "alert" && $("shopLockedError").getAttribute("aria-live") === "assertive" && $("shopLockedError").textContent === "");
    ok("the button reads \"Open the shop\" (a submit button)", txt($("shopLockedOpen")) === "Open the shop" && $("shopLockedOpen").type === "submit" && !$("shopLockedOpen").disabled);
    ok("the code box has the focus when the page opens", d.activeElement === box);

    const before = p.calls.length;
    p.submit("   ");
    ok("Open with nothing typed: \"Type the access code.\" in the alert line, nothing sent", $("shopLockedError").textContent === "Type the access code." && p.calls.length === before);
    ok("…the box is marked invalid and has the focus again", box.getAttribute("aria-invalid") === "true" && d.activeElement === box);

    // A slow answer: the button says so while it waits.
    let release; const gate = new Promise(r => { release = r; });
    p.over = async (u, b) => { if (b && b.action === "unlockShop") { await gate; } return null; };
    p.submit("  Wrong Code  ");
    await pause(20);
    ok("while the code is checked: \"Opening…\", the button disabled, the alert line cleared", txt($("shopLockedOpen")) === "Opening…" && $("shopLockedOpen").disabled && $("shopLockedError").textContent === "");
    release(); await wait(() => $("shopLockedError").textContent !== "");
    p.over = null;
    ok("…sent as unlockShop for this shop with the code trimmed", JSON.stringify(p.unlockPosts().pop().body) === JSON.stringify({ action: "unlockShop", orgId: "club", code: "Wrong Code" }));
    ok("a wrong code: \"That code isn't right.\", the button back to \"Open the shop\", the box focused and marked invalid",
      $("shopLockedError").textContent === "That code isn't right." && txt($("shopLockedOpen")) === "Open the shop" && !$("shopLockedOpen").disabled &&
      d.activeElement === box && box.getAttribute("aria-invalid") === "true" && !!$("shopLockedForm"));

    p.over = async (u, b) => { if (b && b.action === "unlockShop") throw new TypeError("Failed to fetch"); return null; };
    p.submit("Lions 2026"); await wait(() => /reach/.test($("shopLockedError").textContent));
    ok("no answer at all: \"We couldn't reach the shop — check your connection and try again.\"", $("shopLockedError").textContent === "We couldn't reach the shop — check your connection and try again." && !$("shopLockedOpen").disabled);

    globalThis.__rlBlock443 = "shop_unlock_club"; p.over = null;
    p.submit("Lions 2026"); await wait(() => /Too many/.test($("shopLockedError").textContent));
    globalThis.__rlBlock443 = "";
    ok("too many wrong tries (429): the server's own sentence", $("shopLockedError").textContent === "Too many tries — wait 30 seconds." && !$("shopLockedOpen").disabled);

    p.over = async (u, b) => (b && b.action === "unlockShop") ? reply(500, "not json") : null;
    p.submit("Lions 2026"); await wait(() => /Something/.test($("shopLockedError").textContent));
    ok("an answer that isn't one: \"Something went wrong — please try again.\"", $("shopLockedError").textContent === "Something went wrong — please try again.");
    p.over = async (u, b) => (b && b.action === "unlockShop") ? jsonReply(200, { status: "ok", ok: false }) : null;
    p.submit("Lions 2026"); await wait(() => /isn't right/.test($("shopLockedError").textContent));
    ok("a refusal without a sentence still says \"That code isn't right.\"", $("shopLockedError").textContent === "That code isn't right.");
    p.over = null;

    const tokens = [];
    p.w.getTurnstileToken = async (box, key) => { tokens.push([box.id,key]); return "verified"; };
    p.over = async (u, b) => b?.action === "unlockShop" ? !b.turnstileToken
      ? jsonReply(429, {status:"challenge", turnstileSiteKey:"site"})
      : jsonReply(200, {status:"ok", ok:false, message:"Checked."}) : null;
    p.submit("Demo");
    await wait(() => $("shopLockedError").textContent === "Checked.");
    ok("busy shop prompts once and retries with the token", tokens.length === 1 && tokens[0].join() === "shopLockedChallenge,site" &&
      p.unlockPosts().pop().body.turnstileToken === "verified" && !$("shopLockedOpen").disabled);
    p.over = null;
    p.keepCookie = false;
    p.submit("Lions 2026"); await wait(() => /cookies/.test($("shopLockedError").textContent));
    ok("the right code but the browser keeps no cookie: \"Your browser didn't keep the code. Allow cookies for this site, then try again.\"",
      $("shopLockedError").textContent === "Your browser didn't keep the code. Allow cookies for this site, then try again." && !!$("shopLockedForm"));
    p.keepCookie = true;

    const gets = p.catalogGets(), posts = p.unlockPosts().length;
    p.submit("lions   2026");
    await wait(() => !!$("ticketPanel"));
    ok("the right code (any case and spacing): the shop's catalog is loaded again, and the shop opens in place", p.unlockPosts().length === posts + 1 && p.catalogGets() === gets + 1 &&
      !!$("ticketPanel") && !$("shopLockedForm") && !!d.querySelector('[data-action="add"][data-pid="tee"]') && /^odd_shop_club=/.test(p.jar));
    const h1 = d.querySelector("#app h1");
    ok("…and the focus goes to the shop's heading (tabindex -1)", !!h1 && d.activeElement === h1 && h1.getAttribute("tabindex") === "-1");
    ok("…the address is the shop's (route org)", p.w.eval("route.view === 'org' && route.org === 'club' && currentOrg.orgId === 'club'"));

    const again = await shopPage({ path: "/" });
    again.jar = p.jar;
    ok("(a visit without the cookie is asked again)", !!again.$("shopLockedForm"));
  }
  {
    // No message from the owner: a sentence of its own. No eyebrow: none drawn.
    await L.setOrgAccess(d1, "club", { message: "" });
    d1._raw.exec("UPDATE orgs SET eyebrow = '' WHERE orgId = 'club'"); await L.publishShop(d1, "club");
    const p = await shopPage();
    ok("without a message: \"Type the code you were given to see the shop.\", and no eyebrow", /Type the code you were given to see the shop\./.test(txt(p.$("shopLocked"))) &&
      !p.d.querySelector(".org-hero .org-eyebrow-lg"));
    ok("an owner's message is shown as text, never as markup", (await (async () => {
      await L.setOrgAccess(d1, "club", { message: "<b>Bring</b> the <i>code</i>" });
      const q = await shopPage();
      return /<b>Bring<\/b> the <i>code<\/i>/.test(q.$("shopLocked").textContent) && !q.$("shopLocked").querySelector("b, i");
    })()));
    await L.setOrgAccess(d1, "club", { message: "Ask your coach for the code." });
    d1._raw.exec("UPDATE orgs SET eyebrow = 'Spring gear' WHERE orgId = 'club'"); await L.publishShop(d1, "club");

    // The shop can't be read once the code is right (a passing failure): the page is loaded again from the top.
    const q = await shopPage();
    let n = 0;
    q.over = async (u) => (u.startsWith("/api/catalog") && ++n === 1) ? jsonReply(503, { status: "error", message: "The catalog isn't available right now. Try again in a minute." }) : null;
    q.submit("Lions 2026");
    await wait(() => q.navErrors > 0);
    ok("the right code but the shop can't be loaded just then: the page reloads (no half-open shop)", q.navErrors > 0 && !q.$("ticketPanel"));
  }

  console.log("\n=== 2. Locked again while in the shop ===");
  const openShop = async (opts) => {
    const p = await shopPage(opts);
    p.submit("Lions 2026");
    await wait(() => !!p.$("ticketPanel"));
    // A spy on the page's own check: every gated answer goes through it.
    p.w.eval("window.__relock = []; const realRelock = shopRelockIf_; shopRelockIf_ = function(res, data){ const v = realRelock(res, data); window.__relock.push([res && res.status, data && data.status, v]); return v; };");
    return p;
  };
  {
    const p = await openShop();
    const { $, w } = p;
    p.d.querySelector('[data-action="add"][data-pid="cap"]').click();
    ok("(a Club Cap in the cart)", w.eval("cart.length === 1 && cart[0].productId === 'cap'"));
    const relock = w.eval("shopRelockIf_");
    ok("only a 403 whose answer is {status:\"locked\"} counts as locked", relock({ status: 400 }, { status: "locked" }) === false && relock({ status: 403 }, { status: "error" }) === false &&
      relock({ status: 403 }, null) === false && relock(null, { status: "locked" }) === false);
    w.eval("currentOrg.preview = true");
    ok("on the admin's preview it is recognised but the page stays as it is", relock({ status: 403 }, { status: "locked" }) === true);
    const g0 = p.catalogGets();
    p.over = async (u, b) => (b && b.action === "checkDiscountCode") ? jsonReply(403, { status: "locked" }) : null;
    const pv = await w.eval("askDiscountCode_('SAVE10', [])");
    p.over = null;
    ok("a locked answer with no sentence: the code check says \"This shop needs its access code.\"", pv.ok === false && pv.message === "This shop needs its access code.");
    await pause(60);
    ok("…(no access-code page, no catalog asked)", !!$("ticketPanel") && !$("shopLockedForm") && p.catalogGets() === g0);
    w.eval("currentOrg.preview = false");

    // A gated answer says locked, but the shop is open to this visitor again: nothing changes.
    const gets = p.catalogGets();
    // (The checkout no longer asks checkNet30 per email — migrations/0128 — so a discount-code check stands in here.)
    p.over = async (u, b) => (b && b.action === "checkDiscountCode") ? LOCKED() : null;
    const n30 = await w.eval("askDiscountCode_('SAVE10', [])");
    await wait(() => p.catalogGets() > gets); await pause(60);
    p.over = null;
    ok("a code check answered locked: the answer is no, and the check runs (the catalog is asked once)", n30.ok === false && p.catalogGets() === gets + 1 &&
      JSON.stringify(w.__relock.pop()) === JSON.stringify([403, "locked", true]));
    ok("…the shop turns out to be open to this visitor: it stays as it was", !!$("ticketPanel") && !$("shopLockedForm"));

    // The shop's code changes: the next gated answer brings the access-code page back, once.
    await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Tigers 2027") });
    const g2 = p.catalogGets();
    const code = await w.eval("askDiscountCode_('SAVE10', [])");
    ok("a discount code checked then: not applied, with \"This shop needs its access code.\"", code.ok === false && code.message === "This shop needs its access code.");
    ok("…and only one catalog read for two locked answers at once", (w.eval("shopRelockIf_({ status: 403 }, { status: 'locked' })") === true) && await wait(() => !!$("shopLockedForm")) && p.catalogGets() === g2 + 1);
    ok("the access-code page is back, saying access ended and the cart is kept", !!$("shopLockedAgain") &&
      txt($("shopLockedAgain")) === "Your access to this shop has ended — the code may have changed. Type it again to carry on; your cart is kept.");
    ok("…with the shop's name and message from the catalog's locked answer", txt(p.d.querySelector(".org-hero h1")) === "Example Club" && /Ask your coach for the code\./.test(txt($("shopLocked"))));
    const kept = JSON.parse(w.sessionStorage.getItem("cart:club") || "null");
    ok("…the cart saved in sessionStorage", Array.isArray(kept) && kept.length === 1 && kept[0].productId === "cap");
    ok("…and the page's own state is the locked view (no shop held)", w.eval("route.view === 'locked' && currentOrgId === null"));
    const late = w.eval("shopRelockIf_({ status: 403 }, { status: 'locked' })");
    await pause(60);
    ok("a late locked answer on the access-code page: recognised, the page left alone", late === true && !!$("shopLockedForm") && txt($("shopLockedAgain")) !== null);
    p.submit("Tigers 2027");
    await wait(() => !!$("ticketPanel"));
    ok("the new code opens the shop again with the cart", !!$("ticketPanel") && w.eval("cart.length === 1 && cart[0].productId === 'cap'") && !!p.d.querySelector(".cart-line"));
  }
  {
    // Every other gated answer goes through the same check: a gift card, buying one, the ship date, shipping rates.
    await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Lions 2026") });
    const p = await openShop();
    const { w, $ } = p;
    p.d.querySelector('[data-action="add"][data-pid="cap"]').click();
    // From here this visitor's every gated answer is locked, and the catalog can't be reached at all.
    p.over = async (u) => { if (u.startsWith("/api/catalog")) throw new TypeError("Failed to fetch"); return LOCKED(); };
    const est = await w.eval("askShipEstimate_('club', [{ productId: 'cap', qty: 1 }])");
    ok("the ship-date estimate answered locked: no estimate, and the check sees it", est.ok === false && JSON.stringify(w.__relock[0]) === JSON.stringify([403, "locked", true]));
    await wait(() => !!$("shopLockedForm"));
    ok("the catalog unreachable as it is checked: the access-code page all the same, with the shop's name as the page had it", !!$("shopLockedAgain") && txt(p.d.querySelector(".org-hero h1")) === "Example Club");
    ok("…and, with no message of the owner's to hand, \"Type the code you were given to see the shop.\"", /Type the code you were given to see the shop\./.test(txt($("shopLocked"))));
  }
  for (const [what, setup, call] of [
    ["a gift card checked", "giftInput_ = 'ABCD-EFGH-JKLM-NPQR';", "checkGiftCard_()"],
    ["a gift card bought", "currentOrg.giftCards = { sellOnline: true, amounts: [25], min: 10, max: 500 }; Object.assign(gb_, { amount: 25, recipientName: 'Lee Example', recipientEmail: 'lee@example.com', buyerName: 'Pat Example', buyerEmail: 'pat@example.com' });", "giftBuySubmit_()"],
    ["shipping rates asked", "currentOrg.deliveryOptions = [{ id: 'shipping', type: 'shipping', label: 'Shipping', fee: null }]; shippingZip = '46201';", "fetchShippingQuote()"],
  ]) {
    const p = await openShop();
    p.d.querySelector('[data-action="add"][data-pid="cap"]').click();
    p.w.eval(setup);
    if (call === "fetchShippingQuote()") p.over = async (u) => u.startsWith("/api/shipping") ? LOCKED() : null;   // shipping.js's gate answers so
    await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Bears 2028") });
    await p.w.eval(call);
    await wait(() => !!p.$("shopLockedForm"));
    ok(`${what} while the code has changed: the server's locked answer reaches the check, and the access-code page comes back`,
      p.w.__relock.some(x => x[0] === 403 && x[1] === "locked" && x[2] === true) && !!p.$("shopLockedAgain"));
    p.over = null;
    await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Lions 2026") });
  }
  {
    // The shop's code changed under a visitor who presses Place order: no "could not be submitted" message.
    const p = await openShop();
    const { $, w, d } = p;
    d.querySelector('[data-action="add"][data-pid="cap"]').click();
    $("custName").value = "Pat Example"; $("custContact").value = "pat@example.com";
    if ($("custPaymentMethod")) $("custPaymentMethod").value = "Check";
    p.over = async (u, b) => (u.startsWith("/api/orders") && b && !b.action) ? LOCKED() : null;
    // The catalog is held back, so the shop's page is still there when Place order's answer has been dealt with.
    let release; const gate = new Promise(r => { release = r; });
    p.over = async (u, b) => { if (u.startsWith("/api/catalog")) { await gate; return null; } return (u.startsWith("/api/orders") && b && !b.action) ? LOCKED() : null; };
    $("placeOrderBtn").click();
    await wait(() => w.__relock.length > 0); await pause(30);
    ok("Place order answered locked: the check sees it", JSON.stringify(w.__relock[0]) === JSON.stringify([403, "locked", true]));
    ok("…the button is free again (\"Place order\", not stuck)", !!$("placeOrderBtn") && !$("placeOrderBtn").disabled && txt($("placeOrderBtn")) === "Place order");
    ok("…with no \"could not be submitted\" message", !/could not be submitted/.test($("checkoutMsg").textContent) && $("checkoutMsg").hidden);
    // The order's answer was the gate's; the code really has changed by the time the catalog is asked.
    await L.setOrgAccess(d1, "club", { hash: await L.shopAccessCodeHash(env, "club", "Bears 2028") });
    p.over = null; release();
    await wait(() => !!$("shopLockedForm"));
    ok("…then the access-code page, the cart kept", !!$("shopLockedAgain") && JSON.parse(w.sessionStorage.getItem("cart:club") || "[]").length === 1);
  }
  await L.setOrgAccess(d1, "club", { hash: null });

  console.log("\n=== 3. Minimum order quantities ===");
  {
    const p = await shopPage();
    const { $, d, w } = p;
    ok("(the shop has no code now: it opens straight away)", !!$("ticketPanel"));
    const notes = [...d.querySelectorAll(".min-qty-note")];
    const owner = (el) => { for (let e = el; e; e = e.parentElement) { const b = e.querySelector('[data-action="add"][data-pid]'); if (b) return b.getAttribute("data-pid"); } return ""; };
    ok("Club Tee's card says \"Minimum order: 12 pieces (any sizes)\"; the Club Cap, with none, says nothing", notes.length === 2 &&
      notes.some(n => owner(n) === "tee" && txt(n) === "Minimum order: 12 pieces (any sizes)") && notes.some(n => owner(n) === "bag" && txt(n) === "Minimum order: 6 pieces (any sizes)") &&
      !notes.some(n => owner(n) === "cap"));
    const cfg = w.eval("renderConfigurableProduct(Object.assign({}, currentOrg.products.find(x => x.id === 'tee'), { configurable: true }), currentOrg)");
    ok("a configurable product's card says it too", /<div class="min-qty-note"[^>]*>Minimum order: 12 pieces \(any sizes\)<\/div>/.test(cfg));
    const minOf = (v) => w.eval("minQtyOf_(" + JSON.stringify(v) + ")");
    ok("a minimum counts from 2 pieces, whole numbers only (1, 2.5, none, \"\" and a missing product have none)",
      minOf({ minQty: 2 }) === 2 && minOf({ minQty: 12 }) === 12 && minOf({ minQty: 1 }) === 0 && minOf({ minQty: 2.5 }) === 0 && minOf({ minQty: null }) === 0 &&
      minOf({}) === 0 && minOf({ minQty: "" }) === 0 && minOf(null) === 0);
    ok("an empty cart: Place order disabled, with no minimum reason", $("placeOrderBtn").disabled && !$("minQtyHold") && !$("placeOrderBtn").hasAttribute("aria-describedby"));

    const addTee = (size, extra) => { $("size-tee").value = size; d.querySelector('[data-action="add"][data-pid="tee"]').click();
      const i = w.eval("cart.findIndex(c => c.productId === 'tee' && c.size === " + JSON.stringify(size) + ")");
      for (let k = 0; k < extra; k++) d.querySelector('.cart-line [data-action="qty"][data-d="1"][data-idx="' + i + '"]').click(); };
    addTee("S", 4);
    addTee("M", 2);
    d.querySelector('[data-action="add"][data-pid="cap"]').click();
    ok("(5 small and 3 medium Club Tees and a Club Cap in the cart)", w.eval("JSON.stringify(cart.map(c => [c.productId, c.size || '', c.qty]))") === JSON.stringify([["tee", "S", 5], ["tee", "M", 3], ["cap", "OSFA", 1]]));
    const shorts = () => [...d.querySelectorAll(".cart-line")].map(l => txt(l.querySelector(".min-qty-short")));
    ok("\"Add 4 more to reach the minimum of 12\" under the tee's last line only (8 pieces across both sizes), nothing under the cap",
      JSON.stringify(shorts()) === JSON.stringify([null, "Add 4 more to reach the minimum of 12", null]));
    ok("Place order is held, saying why: \"Club Tee has a minimum of 12 pieces — add 4 more to place your order.\"",
      txt($("minQtyHold")) === "Club Tee has a minimum of 12 pieces — add 4 more to place your order." && $("placeOrderBtn").disabled && $("placeOrderBtn").getAttribute("aria-describedby") === "minQtyHold");
    $("custName").value = "Pat Example"; $("custContact").value = "pat@example.com";
    if ($("custPaymentMethod")) $("custPaymentMethod").value = "Check";
    const before = p.calls.length;
    await w.eval("placeOrder('club')");
    ok("Place order pressed anyway: the same sentence in the checkout's alert line, and nothing sent", txt($("checkoutMsg")) === "Club Tee has a minimum of 12 pieces — add 4 more to place your order." &&
      !$("checkoutMsg").hidden && $("checkoutMsg").getAttribute("role") === "alert" && !p.calls.slice(before).some(c => c.url.startsWith("/api/orders")));
    d.querySelector('[data-action="add"][data-pid="bag"]').click();
    ok("two products short: the first in the cart is named first (Club Tee, then Club Bag's own line note)", txt($("minQtyHold")).startsWith("Club Tee has a minimum of 12") &&
      JSON.stringify(shorts()) === JSON.stringify([null, "Add 4 more to reach the minimum of 12", null, "Add 5 more to reach the minimum of 6"]));
    d.querySelector('.cart-line [data-action="remove"][data-idx="3"]').click();
    const mIdx = 1;
    for (let k = 0; k < 3; k++) d.querySelector('.cart-line [data-action="qty"][data-d="1"][data-idx="' + mIdx + '"]').click();
    ok("11 pieces: \"Add 1 more to reach the minimum of 12\"", JSON.stringify(shorts()) === JSON.stringify([null, "Add 1 more to reach the minimum of 12", null]) &&
      txt($("minQtyHold")) === "Club Tee has a minimum of 12 pieces — add 1 more to place your order.");
    d.querySelector('.cart-line [data-action="qty"][data-d="1"][data-idx="0"]').click();
    ok("12 pieces (6 S + 6 M): no note, no reason, and Place order can be pressed", JSON.stringify(shorts()) === JSON.stringify([null, null, null]) && !$("minQtyHold") &&
      !$("placeOrderBtn").disabled && !$("placeOrderBtn").hasAttribute("aria-describedby"));
    d.querySelector('.cart-line [data-action="qty"][data-d="-1"][data-idx="0"]').click();
    ok("one taken off again: held again", $("placeOrderBtn").disabled && txt($("minQtyHold")) === "Club Tee has a minimum of 12 pieces — add 1 more to place your order.");
  }

  console.log("\n=== 4. The cart's sales tax by where the order goes ===");
  {
    await L.setSalesTaxSettings(d1, { rateBps: 625, jurisdiction: "IL", taxMode: "exclusive", states: [{ state: "IN", rateBps: 700 }, { state: "WI", rateBps: 500 }] });
    const p = await shopPage();
    const { d, w } = p;
    ok("the catalog sends the other states' rates in percent ({ IN: 7, WI: 5 })", JSON.stringify(w.eval("currentOrg.salesTaxStates")) === JSON.stringify({ IN: 7, WI: 5 }) &&
      w.eval("currentOrg.salesTaxRate") === 6.25 && w.eval("currentOrg.salesTaxJurisdiction") === "IL");
    d.querySelector('[data-action="add"][data-pid="cap"]').click();
    d.querySelector('.cart-line [data-action="qty"][data-d="1"]').click();
    ok("(two Club Caps: $30.00)", w.eval("cart[0].qty") === 2 && w.eval("cart[0].lineTotal") === 30);
    const SHIP = "currentOrg.deliveryOptions = [{ id: 'shipping', type: 'shipping', label: 'Shipping', fee: null }]; shippingManual = true; shippingManualPicked = true; shippingQuote = null;";
    const PICK = "currentOrg.deliveryOptions = [{ id: 'pickup', type: 'pickup', label: 'Pick up at the shop', fee: 0 }]; shippingManual = false; shippingManualPicked = false; shippingQuote = null;";
    const at = (setup) => { w.eval(setup + " renderTicket(currentOrg, route.org);");
      return { line: txt(d.querySelector(".ticket-tax-line")), note: txt(d.querySelector(".ticket-tax-note")), total: txt(d.querySelector(".ticket-total .t-amount")) }; };
    let r = at(SHIP + " shippingZip = '46201';");
    ok("shipped to an Indiana ZIP (a state collected in at 7%): \"Sales tax (7%) $2.10\" on $30.00", r.line === "Sales tax (7%)$2.10" && r.total === "$32.10");
    ok("…\"7% IN sales tax is added to the listed prices; shipping is not taxed.\"", r.note === "7% IN sales tax is added to the listed prices; shipping is not taxed.");
    ok("…the cart's figure for it: { rate 7, state IN }", JSON.stringify(w.eval("(({ rate, state, outOfState }) => ({ rate, state, outOfState }))(cartTaxRate_(currentOrg, currentDelivery_(currentOrg)))")) === JSON.stringify({ rate: 7, state: "IN", outOfState: false }));
    r = at(SHIP + " shippingZip = '53703';");
    ok("a Wisconsin ZIP: its own 5% (\"Sales tax (5%) $1.50\")", r.line === "Sales tax (5%)$1.50" && r.note === "5% WI sales tax is added to the listed prices; shipping is not taxed.");
    r = at(SHIP + " shippingZip = '43215';");
    ok("an Ohio ZIP (not collected in): no tax line, $30.00, \"No IL sales tax on orders shipped to another state.\"", r.line === null && r.total === "$30.00" && r.note === "No IL sales tax on orders shipped to another state.");
    ok("…cartTax_ says so: added, no tax, out of state (OH)", JSON.stringify(w.eval("cartTax_(currentOrg, currentDelivery_(currentOrg), 0, 0)")) === JSON.stringify({ added: true, tax: 0, outOfState: true, state: "OH" }));
    r = at(SHIP + " shippingZip = '60601';");
    ok("an Illinois ZIP (home): \"Sales tax (6.25%) $1.88\", \"6.25% IL sales tax is added…\"", r.line === "Sales tax (6.25%)$1.88" && r.note === "6.25% IL sales tax is added to the listed prices; shipping is not taxed.");
    r = at(SHIP + " shippingZip = '';");
    ok("no ZIP typed yet: the home rate", r.line === "Sales tax (6.25%)$1.88");
    r = at(PICK + " shippingZip = '46201';");
    ok("picked up (an Indiana ZIP typed earlier makes no difference): the home rate, \"6.25% IL sales tax is added to the listed prices.\"", r.line === "Sales tax (6.25%)$1.88" && r.total === "$31.88" &&
      r.note === "6.25% IL sales tax is added to the listed prices.");
    w.eval("siteCountry = 'OTHER';");
    r = at(SHIP + " shippingZip = '46201';");
    ok("outside the US (Region Other) a ZIP picks no state: the home rate", r.line === "Sales tax (6.25%)$1.88");
    w.eval("siteCountry = 'US';");

    // The home state at 0%, the other states still taxed.
    w.eval("currentOrg.salesTaxRate = 0;");
    r = at(SHIP + " shippingZip = '46201';");
    ok("a home rate of 0% with Indiana at 7%: an Indiana order is still taxed (\"Sales tax (7%) $2.10\")", r.line === "Sales tax (7%)$2.10" && r.note === "7% IN sales tax is added to the listed prices; shipping is not taxed.");
    r = at(PICK);
    ok("…a pickup at 0%: no tax line and no tax note", r.line === null && r.note === null && r.total === "$30.00");
    w.eval("currentOrg.salesTaxStates = {};");
    r = at(SHIP + " shippingZip = '46201';");
    ok("no rates at all: no tax line, no note", r.line === null && r.note === null);
    w.eval("currentOrg.salesTaxRate = 6.25; currentOrg.salesTaxStates = { IN: 7, WI: 5 }; currentOrg.salesTaxMode = 'inclusive';");
    r = at(SHIP + " shippingZip = '46201';");
    ok("prices that include the tax: \"Prices include 7% IN sales tax; shipping is not taxed.\" for Indiana, nothing added", r.line === null && r.total === "$30.00" &&
      r.note === "Prices include 7% IN sales tax; shipping is not taxed.");
    r = at(SHIP + " shippingZip = '43215';");
    ok("…and for Ohio, the home rate's wording (\"Prices include 6.25% IL sales tax…\")", r.note === "Prices include 6.25% IL sales tax; shipping is not taxed.");
    r = at(PICK);
    ok("…and for a pickup: \"Prices include 6.25% IL sales tax.\"", r.note === "Prices include 6.25% IL sales tax.");
    await L.setSalesTaxSettings(d1, { rateBps: 0, jurisdiction: "", taxMode: "inclusive", states: [] });
  }

  console.log("\n=== 5. The invoice page: taking a code off ===");
  {
    await L.setDiscountRules(d1, { multiple: true });
    const s1 = await L.saveDiscountCode(d1, { code: "SAVE10", kind: "percent", percent: 10, maxUses: 100 }, { actor: "test" });
    const s2 = await L.saveDiscountCode(d1, { code: "SHIPFREE", kind: "shipping", maxUses: 100 }, { actor: "test" });
    if (s1.error || s2.error) throw new Error("codes " + JSON.stringify([s1, s2]));
  }
  const adminCall = async (body) => {
    const res = await L.ordersApi({ env, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x", org: "club" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const invCall = async (body) => {
    const res = await L.invoiceApi.onRequestPost({ env, waitUntil: () => {}, request: { url: shopOrigin("club") + "/api/invoice", json: async () => body, headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  let nOrder = 0;
  const invoiceOrder = async (codes) => {
    const orderId = "CLUB-" + (1001 + nOrder++);
    // Placed late on a November evening in Chicago (early the next day in UTC): fixed, never today.
    await L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-11-03T05:30:00.000Z", paymentMethod: "Check",
      shippingCost: 8, shippingMethod: "UPS Ground", shippingAddress: { name: "Pat Example", line1: "1 Main St", city: "Chicago", state: "IL", zip: "60601" } },
      [{ productId: "cap", name: "Club Cap", type: "cap", size: "", qty: 4, unitPrice: 15, personalizationFee: 0 }]);
    const sent = await adminCall({ action: "sendInvoice", orderId });
    if (sent.status !== 200) throw new Error("sendInvoice " + JSON.stringify(sent));
    const token = await L.getOrderInvoiceToken(d1, orderId);
    for (const c of codes) { const r = await invCall({ token, action: "applyCode", code: c }); if (r.status !== 200) throw new Error("applyCode " + JSON.stringify(r)); }
    // The customer has chosen the delivery already, so the page offers paying (and the code box) at once.
    d1.q("UPDATE order_invoices SET deliveryChosenAt = '2026-11-03T06:00:00.000Z', deliveryChoice = 'shipping' WHERE orderId = ?", orderId);
    return { orderId, token };
  };
  const invPage = async (token, over) => {
    const s = { calls: [], over: over || null };
    const vc = new VirtualConsole(); vc.on("jsdomError", () => {});
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("club") + "/?invoice=" + token, pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.scrollTo = () => {};
        win.fetch = async (u, o) => {
          const url = String(u), body = o && o.body ? JSON.parse(o.body) : null;
          s.calls.push({ url, body });
          if (s.over) { const r = await s.over(url, body); if (r) return r; }
          const wrapRes = async (res) => reply(res.status, await res.text());
          const req = { url: shopOrigin("club") + url, json: async () => body, headers: { get: () => null } };
          if (url.startsWith("/api/invoice?")) return wrapRes(await L.invoiceApi.onRequestGet({ env, request: req }));
          if (url === "/api/invoice") return wrapRes(await L.invoiceApi.onRequestPost({ env, waitUntil: () => {}, request: req }));
          return jsonReply(200, { status: "error", message: "n/a", country: "US", business: { name: "Example Embroidery" } });
        };
      } });
    s.w = dom.window; s.d = s.w.document; s.$ = (id) => s.d.getElementById(id);
    await wait(() => !!s.d.querySelector(".inv h1, .inv h2, .inv-err"));
    s.removes = () => [...s.d.querySelectorAll("[data-inv-code-remove]")];
    s.chips = () => [...s.d.querySelectorAll(".inv-code-chip")].map(c => txt(c.querySelector("span")));
    s.rows = () => [...s.d.querySelectorAll(".inv-totals tr, .inv table tr")].map(r => txt(r));
    s.status = () => { const r = s.$("statusRegion"); return r ? r.textContent : ""; };
    s.posts = () => s.calls.filter(c => c.url === "/api/invoice");
    return s;
  };
  {
    const I = await invoiceOrder(["SAVE10", "SHIPFREE"]);
    const p = await invPage(I.token);
    const { d, $ } = p;
    const group = d.querySelector(".inv-codes");
    ok("an invoice with two codes: \"Codes on this order:\" in a group named \"Discount codes on this order\"", !!group && group.getAttribute("role") === "group" &&
      group.getAttribute("aria-label") === "Discount codes on this order" && txt(group.querySelector(":scope > span")) === "Codes on this order:");
    ok("…a chip for each, SAVE10 then SHIPFREE, each with a \"Remove\" named for its code", JSON.stringify(p.chips()) === JSON.stringify(["SAVE10", "SHIPFREE"]) &&
      JSON.stringify(p.removes().map(b => [txt(b), b.getAttribute("aria-label"), b.type])) === JSON.stringify([["Remove", "Remove code SAVE10", "button"], ["Remove", "Remove code SHIPFREE", "button"]]));
    ok("…its alert line under them (empty)", !!$("invCodeRemoveMsg") && $("invCodeRemoveMsg").getAttribute("role") === "alert" && $("invCodeRemoveMsg").textContent === "");
    ok("the free shipping row names the code that made it free: \"Free shipping (code SHIPFREE)\" −$8.00", p.rows().includes("Free shipping (code SHIPFREE)−$8.00"));

    let release; const gate = new Promise(r => { release = r; });
    p.over = async (u) => { if (u === "/api/invoice") await gate; return null; };
    p.removes()[0].click(); await pause(20);
    ok("Remove pressed: every Remove reads \"Removing…\" and is disabled while it is asked", p.removes().every(b => txt(b) === "Removing…" && b.disabled));
    p.removes()[1].click(); await pause(10);
    ok("…a second press meanwhile sends nothing more", p.posts().length === 1);
    release(); p.over = null;
    await wait(() => p.chips().length === 1);
    ok("…sent as removeCode with the invoice's token and that code", JSON.stringify(p.posts()[0].body) === JSON.stringify({ token: I.token, action: "removeCode", code: "SAVE10" }));
    ok("SAVE10 is off: one chip left (\"Code on this order:\" SHIPFREE), and \"Code removed.\" announced", JSON.stringify(p.chips()) === JSON.stringify(["SHIPFREE"]) &&
      txt(d.querySelector(".inv-codes > span")) === "Code on this order:" && p.status() === "Code removed.");
    ok("…the focus moves to the next code's Remove", d.activeElement === p.removes()[0] && p.removes()[0].getAttribute("aria-label") === "Remove code SHIPFREE");
    const o1 = await L.getOrderById(d1, I.orderId);
    ok("…and the order has no discount from it now (the free shipping kept)", JSON.stringify(o1.discountCodes) === JSON.stringify(["SHIPFREE"]) && Number(o1.discountAmount) === 0 && Number(o1.shippingDiscount) === 8);
    p.removes()[0].click();
    await wait(() => p.chips().length === 0);
    ok("the last code taken off: the codes list is gone, no free shipping row", !d.querySelector(".inv-codes") && !p.rows().some(r => /^Free shipping/.test(r)));
    ok("…and the focus goes to the code box (\"Have a discount code?\")", !!$("invCode") && d.activeElement === $("invCode") && txt(d.querySelector('label[for="invCode"]')) === "Have a discount code?");
    ok("the invoice's date is the day it was placed on the business's calendar (Chicago: November 2, not the UTC November 3)",
      /· November 2, 2026$/.test(txt(d.querySelector(".inv-sub"))));
  }
  {
    // The last code taken off while the delivery is still to choose: the card button is disabled and there's no code
    // box, so the focus goes to the page's heading.
    const I = await invoiceOrder(["SAVE10"]);
    d1.q("UPDATE order_invoices SET deliveryChosenAt = NULL, deliveryChoice = '' WHERE orderId = ?", I.orderId);
    const p = await invPage(I.token);
    const { d, $ } = p;
    ok("(the delivery still to choose: the card button disabled, no code box)", !!$("invPayCard") && $("invPayCard").disabled && !$("invCode") && p.removes().length === 1);
    p.removes()[0].click();
    await wait(() => p.chips().length === 0);
    const h1 = d.querySelector(".inv h1");
    ok("…the last code taken off: the focus goes to the page's heading (tabindex -1), not the disabled card button",
      !!h1 && d.activeElement === h1 && h1.getAttribute("tabindex") === "-1" && p.status() === "Code removed.");
  }
  {
    // The server's refusals and failures, in the alert line under the codes; the codes stay.
    const I = await invoiceOrder(["SAVE10"]);
    const p = await invPage(I.token);
    const { $ } = p;
    ok("one code: \"Code on this order:\"", txt(p.d.querySelector(".inv-codes > span")) === "Code on this order:");
    const tryWith = async (answer) => { p.over = async (u) => u === "/api/invoice" ? answer() : null; p.removes()[0].click();
      await wait(() => $("invCodeRemoveMsg") && $("invCodeRemoveMsg").textContent !== "" && !p.removes()[0].disabled); p.over = null; return $("invCodeRemoveMsg").textContent; };
    ok("refused (409) with a sentence: that sentence", await tryWith(() => jsonReply(409, { status: "error", message: "A code can't be taken off this order now." })) === "A code can't be taken off this order now.");
    ok("…the code still listed, its Remove back to \"Remove\"", JSON.stringify(p.chips()) === JSON.stringify(["SAVE10"]) && txt(p.removes()[0]) === "Remove" && p.status() !== "Code removed.");
    ok("too many tries (429): \"Too many tries — please wait a minute and try again.\"", await tryWith(() => jsonReply(429, { status: "error", message: "Too many tries — wait 30 seconds." })) === "Too many tries — please wait a minute and try again.");
    ok("a server error (500, its message not shown): \"We couldn't take that code off just now. Please try again.\"",
      await tryWith(() => jsonReply(500, { status: "error", message: "D1_ERROR internal" })) === "We couldn't take that code off just now. Please try again.");
    ok("an answer that isn't JSON: the same sentence", await tryWith(() => reply(502, "<html>bad gateway</html>")) === "We couldn't take that code off just now. Please try again.");
    ok("no answer at all: \"We couldn't reach the server — try again.\"", await tryWith(() => { throw new TypeError("Failed to fetch"); }) === "We couldn't reach the server — try again.");
    p.removes()[0].click();
    await wait(() => p.chips().length === 0);
    ok("then a Remove that works clears the message (and the code)", !$("invCodeRemoveMsg") && p.status() === "Code removed.");
  }
  {
    // When no Remove shows: the server says the order can't change (a closed month), or the order is paid.
    const I = await invoiceOrder(["SAVE10"]);
    await L.setFeatures(d1, { discounts: false });
    const off = await invPage(I.token);
    await L.setFeatures(d1, { discounts: true });
    ok("the Discount codes feature off: no codes list and no Remove", !off.d.querySelector(".inv-codes") && off.removes().length === 0);
    const paid = await invPage(I.token, async (u) => {
      if (!u.startsWith("/api/invoice?")) return null;
      const res = await L.invoiceApi.onRequestGet({ env, request: { url: shopOrigin("club") + u, headers: { get: () => null } } });
      const body = JSON.parse(await res.text()); body.invoice.paid = true; body.invoice.canRemoveCodes = true;
      return jsonReply(200, body);
    });
    ok("a paid invoice: \"Paid in full\", with no codes list or Remove even if the server allowed it", /Paid in full/.test(txt(paid.d.querySelector(".inv"))) && !paid.d.querySelector(".inv-codes") && paid.removes().length === 0);
  }
  {
    // The free shipping row's wording, from the invoice answer's discountCodeDetails (and an older answer without them).
    const I = await invoiceOrder(["SAVE10", "SHIPFREE"]);
    const as = async (edit) => invPage(I.token, async (u) => {
      if (!u.startsWith("/api/invoice?")) return null;
      const res = await L.invoiceApi.onRequestGet({ env, request: { url: shopOrigin("club") + u, headers: { get: () => null } } });
      const body = JSON.parse(await res.text()); edit(body.invoice); return jsonReply(200, body);
    });
    const freeRow = (pg) => pg.rows().find(r => /^Free shipping/.test(r)) || null;
    ok("two free-shipping codes: \"Free shipping (codes SHIPFREE, SHIP2)\"", freeRow(await as(v => { v.discountCodeDetails = [{ code: "SAVE10", freeShipping: false }, { code: "SHIPFREE", freeShipping: true }, { code: "SHIP2", freeShipping: true }]; })) ===
      "Free shipping (codes SHIPFREE, SHIP2)−$8.00");
    ok("details that name no free-shipping code: just \"Free shipping\"", freeRow(await as(v => { v.discountCodeDetails = [{ code: "SAVE10", freeShipping: false }]; })) === "Free shipping−$8.00");
    ok("an older answer without the details: every code, as before (\"Free shipping (SAVE10, SHIPFREE)\")", freeRow(await as(v => { delete v.discountCodeDetails; })) === "Free shipping (SAVE10, SHIPFREE)−$8.00");
    ok("…and with an empty list of details the same", freeRow(await as(v => { v.discountCodeDetails = []; })) === "Free shipping (SAVE10, SHIPFREE)−$8.00");
    ok("a code is shown as text, never as markup", (await as(v => { v.discountCodes = ["<B>X</B>"]; v.discountCodeDetails = [{ code: "<B>X</B>", freeShipping: true }]; })).d.querySelector(".inv-codes").querySelectorAll("b").length === 0);
  }
  {
    // The quote page's free-shipping row names its codes too (shippingOffCodes).
    const p = await invPage("x");
    const rows = (v) => p.w.eval("estDiscountRows_(" + JSON.stringify(v) + ")").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    ok("a quote's free shipping from one code: \"Free shipping (code SHIPFREE)\"", rows({ shippingOff: 8, shippingOffCodes: ["SHIPFREE"] }) === "Free shipping (code SHIPFREE) −$8.00");
    ok("…from two: \"Free shipping (codes SHIPFREE, SHIP2)\"", rows({ shippingOff: 8, shippingOffCodes: ["SHIPFREE", "SHIP2"] }) === "Free shipping (codes SHIPFREE, SHIP2) −$8.00");
    ok("…an older quote without them: \"Free shipping\"", rows({ shippingOff: 8 }) === "Free shipping −$8.00" && rows({ shippingOff: 8, shippingOffCodes: [""] }) === "Free shipping −$8.00");
    ok("…no free shipping: no row", rows({ shippingOff: 0, shippingOffCodes: ["SHIPFREE"] }) === "");
    ok("…a missing code (null) in the list is left out, never \"(code null)\"", rows({ shippingOff: 8, shippingOffCodes: [null, "SHIPFREE"] }) === "Free shipping (code SHIPFREE) −$8.00" &&
      rows({ shippingOff: 8, shippingOffCodes: [null] }) === "Free shipping −$8.00");
  }

  finished = true;
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
