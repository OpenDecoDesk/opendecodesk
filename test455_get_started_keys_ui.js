process.env.TZ = "America/Chicago";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { strip, read } = require("./testlib/auth-harness");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Get started's service key panels (phase 11), on the real admin.js, admin-getstarted-model.js and admin-getstarted.js
// in jsdom. The settings come from the real orders.js and db.js on sql.js; the key actions (getServiceKeysStatus,
// saveServiceKey, removeServiceKey) are stand-ins, so no outside service is ever called. Invented keys only.
//   D0 "Connect your Cloudflare account": its key panel, the Make the key on Cloudflare link, Open the full settings
//   (#settings/domain), and every other panel sending the owner there while Cloudflare isn't connected.
//   The panels on D2 (Stripe), D4 (Shippo), D5 (Resend and the mailbox key) and D5b (Turnstile and R2): the state shown
//   (set, test or live, the last 4, not working yet), the password asked again before a save and before a remove, the
//   errors in plain words, Switch to live keys while test keys are in use, Remove with its question, Open the full
//   settings, and a key never shown again on the page after it is sent.

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(10); } return !!f(); };

// Obviously invented keys (never real-looking ones).
const STRIPE_TEST = "sk_test_invented-key-for-stub";
const STRIPE_LIVE = "sk_live_invented-key-for-stub";
const SHIPPO_KEY = "shippo_test_invented-key-for-stub";
const RESEND_KEY = "re_invented-key-for-stub";
const CF_KEY = "cloudflare-invented-key-for-stub";
const TS_SECRET = "turnstile-secret-for-stub", TS_SITE = "turnstile-site-for-stub";
const PASSWORD = "an invented password";

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const ENV = { DB: d1, SIGNING_SECRET: "a-signing-secret-for-tests-0123456789abcdef" };
  const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
    strip(read("functions/_lib/setupStatus.js")) + "\n" + strip(read("functions/_lib/cloudflareSetup.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) + "\n" +
    read("functions/_lib/permissions.js").replace(/export (async function|function|const)/g, "$1") + "\n" +
    "const requireAdmin = async () => null; const adminActor = () => 'owner@test'; " + roles.adminAs({ roleFrom: "'admin'" }) + "\n const copyVendorImage = async () => ({ ok: false });\n" +
    "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
    "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
    "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
    "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
    "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false }), ensureWorkerHostname = async () => ({ steps: [] });\n" +
    strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
  // Any outside call from the server code would be a mistake here: there are no keys in ENV, and fetch refuses.
  const outside = [];
  global.fetch = async (url) => { outside.push(String(url)); throw new Error("no outside calls in this test"); };

  const stub = {}, sent = [];
  const realCall = async (body) => {
    const res = await api({ env: ENV, waitUntil: (pr) => Promise.resolve(pr).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const call = async (body) => { sent.push(body); return stub[body.action] ? stub[body.action](body) : realCall(body); };

  // The key states the page reads (getServiceKeysStatus). Never a key in here: set, mode, last4, ready, needs.
  const row = (set, extra) => Object.assign({ set, mode: "", last4: set ? "4242" : "", ready: set, needs: "" }, extra || {});
  let services, tokenLink = "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=invented";
  const setAll = (over) => {
    services = { cloudflare: row(true), stripe: row(false), shippo: row(false), resend: row(false), mailboxKey: row(false), turnstile: row(false), r2: row(false) };
    Object.assign(services, over || {});
  };
  setAll();
  let statusFails = false;
  stub.getServiceKeysStatus = () => statusFails ? { status: 500, body: { status: "error", message: "Server error" } }
    : { status: 200, body: { status: "ok", keys: { tokenLink, services: JSON.parse(JSON.stringify(services)) } } };
  // saveServiceKey / removeServiceKey answers, swapped per check; `hold` keeps the answer back until released.
  let saveAnswer = null, removeAnswer = null, hold = null;
  stub.saveServiceKey = async (b) => { if (hold) await hold.promise; return saveAnswer(b); };
  stub.removeServiceKey = async (b) => removeAnswer(b);
  // A raw reply for the next /api/orders call that is saveServiceKey or removeServiceKey (a page that isn't JSON, a
  // network failure).
  let rawNext = null;

  const files = { "/admin.js": read("public/admin.js"), "/admin-getstarted-model.js": read("public/admin-getstarted-model.js"), "/admin-getstarted.js": read("public/admin-getstarted.js") };
  class L extends ResourceLoader { fetch(url) { const k = new URL(url).pathname; return Promise.resolve(Buffer.from(files[k] || "")); } }
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(String(e && (e.message || e))));
  let confirmText = "", confirmAnswer = true;
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: ADMIN_ORIGIN + "/#home", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(win) {
      autoConfirm(win, (m) => { confirmText = m; return confirmAnswer; });
      win.open = () => null; win.scrollTo = () => {};
      // The page waits 4 s after a save for the new Worker version; here that wait is a moment.
      const st = win.setTimeout.bind(win);
      win.setTimeout = (f, ms, ...a) => st(f, ms === 4000 ? 200 : ms, ...a);
      win.fetch = async (url, init) => {
        if (String(url).includes("/api/orders")) {
          const body = JSON.parse(init.body);
          if (rawNext && /ServiceKey$/.test(body.action) && body.action !== "getServiceKeysStatus") { const r = rawNext; rawNext = null; sent.push(body); return r(); }
          const x = await call(body);
          return { ok: x.status < 400, status: x.status, json: async () => x.body };
        }
        return { ok: true, status: 200, json: async () => ({ status: "admin", site: { rootDomain: ROOT } }) };
      };
    } });
  const w = dom.window, d = w.document, q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  await pause(150);
  await w.loadAdminScript();
  const signIn = (role) => w.eval('adminKey = "cookie"; ' + roles.asRole(role || "admin", { name: "Pat", email: "pat@example.com" }) + " adminOrgs = []; siteEdition = 'cloud';");
  signIn("admin");
  // Shipping on (with a ship-from address), so the shipping page and its Shippo panel are among the steps.
  const feat = await realCall({ action: "getFeatures" });
  const shipOn = await realCall({ action: "updateFeatures", features: Object.assign({}, feat.body.features, { shipping: true }),
    shipFrom: { name: "Example Club", street1: "1 Example Way", city: "Springfield", state: "IL", zip: "62701", phone: "555-0100", email: "pat@example.com" } });
  if (shipOn.status !== 200) console.log("shipping turned on for the test: false", JSON.stringify(shipOn.body));

  const open = async (step) => {
    w.location.hash = "#getstarted/" + step;
    await w.eval("adminRoute()");
    await until(() => q(`#gsRoot .wiz-screen[data-screen="${step}"]`));
    await pause(20);
    return !!q(`#gsRoot .wiz-screen[data-screen="${step}"]`);
  };
  const panel = (svc) => q(`.gs-key[data-service="${svc}"]`);
  const pin = (svc, sel) => { const p = panel(svc); return p ? p.querySelector(sel) : null; };
  const stateOf = (svc) => (pin(svc, "[data-key-state]") || {}).textContent || "";
  const msgOf = (svc) => (pin(svc, "[data-key-msg]") || {}).textContent || "";
  const keyBtn = (svc) => pin(svc, "[data-key-save]:not([data-key-paste])");
  const panelsHere = () => qa("#gsRoot .gs-key[data-service]").map(p => p.dataset.service).join(",");
  const railHas = (id) => !!q(`#gsRoot [data-gs-step="${id}"]`);
  const fullLink = () => qa("#gsRoot .wiz-help a").find(a => /Open the full settings/.test(a.textContent)) || null;
  const pwOpen = () => !!q("#gsPw");
  const givePassword = async (pw) => {
    await until(pwOpen);
    q("#gsPw").value = pw;
    q("#gsPwForm").dispatchEvent(new w.Event("submit", { cancelable: true }));
    await until(() => !pwOpen());
  };
  const keySends = () => sent.filter(b => b.action === "saveServiceKey");
  const removeSends = () => sent.filter(b => b.action === "removeServiceKey");
  const statusReads = () => sent.filter(b => b.action === "getServiceKeysStatus").length;
  // After a save or a remove the page reads the key states again and draws the page again.
  const afterReload = async (before) => { await until(() => statusReads() > before); await pause(60); };
  // A save's read-again (after the wait for the new Worker version) finished before the next check starts.
  const settle = async () => { const n = statusReads(); await until(() => statusReads() > n, 1500); await pause(80); };
  const typeKey = (svc, v) => { const i = pin(svc, "[data-key-input]"); i.value = v; return i; };
  const okSave = (extra) => () => ({ status: 200, body: Object.assign({ status: "ok", message: "Saved. The site starts using it within a few seconds." }, extra || {}) });

  console.log("=== Which page has which key panel (Cloudflare connected, an admin) ===");
  ok("the payments page has the Stripe panel only", await open("d:payments") && panelsHere() === "stripe");
  ok("the email page has Resend and the mailbox key", await open("d:email") && panelsHere() === "resend,mailboxKey");
  ok("the spam protection and storage page has the bot check and file storage", await open("d:sitekeys") && panelsHere() === "turnstile,r2");
  ok("the business page has no key panel", await open("d:business") && panelsHere() === "");
  ok("D0 Connect Cloudflare isn't in the steps while the Cloudflare key is saved and working", !railHas("d:cloudflare") && railHas("d:payments"));
  ok("each panel is a section named by its title, with the title as a heading", await open("d:email") &&
    panel("resend").getAttribute("aria-label") === "Sending email (Resend)" && panel("resend").querySelector("h3").textContent === "Sending email (Resend)" &&
    panel("mailboxKey").querySelector("h3").textContent === "Your own mailbox's lock key");
  ok("each panel says what the key is for, in plain words", /say whether your sending domain is verified/.test(panel("resend").textContent) &&
    /Make that key here once, then set the mailbox in Global settings → Email/.test(panel("mailboxKey").textContent));

  console.log("\n=== Shipping (D4): the Shippo panel ===");
  const shipShown = await open("d:shipping");
  ok("with shipping on, the shipping page has the Shippo panel", shipShown && panelsHere() === "shippo");
  ok("…its input asks for a shippo_live_ or shippo_test_ key", pin("shippo", "[data-key-input]").placeholder === "shippo_live_… or shippo_test_…");

  console.log("\n=== The state shown: set or not, test or live, the last 4, never the key ===");
  setAll({ stripe: row(true, { mode: "live", last4: "9876" }), shippo: row(true, { last4: "", ready: false }), resend: row(false), mailboxKey: row(true, { last4: "" }) });
  await open("d:payments");
  ok("a live Stripe key: Set. Live mode. Ends …9876.", stateOf("stripe") === "Set. Live mode. Ends …9876.");
  ok("…no Switch to live keys while live keys are in use", !pin("stripe", "[data-key-live]") && !/test keys/.test(panel("stripe").textContent));
  ok("…the button reads Replace once a key is set", keyBtn("stripe").textContent === "Replace");
  await open("d:shipping");
  ok("a key that is set but not working (no mode, no last 4): Set. Not working yet.", stateOf("shippo") === "Set. Not working yet.");
  await open("d:email");
  ok("a key not set: Not set.", stateOf("resend") === "Not set.");
  ok("…and its button reads Check and save", keyBtn("resend").textContent === "Check and save");
  setAll({ stripe: row(true, { mode: "test", last4: "<i>42" }) });
  await open("d:payments");
  ok("a test key: Set. Test mode. Ends … and the last 4 are shown as text, never as markup", stateOf("stripe") === "Set. Test mode. Ends …<i>42." && !pin("stripe", "[data-key-state] i"));
  ok("the key box is a password box the browser doesn't fill or check", (() => { const i = pin("stripe", "[data-key-input]"); return i.type === "password" && i.getAttribute("autocomplete") === "off" && i.getAttribute("spellcheck") === "false" && i.value === ""; })());
  ok("…its hint names both kinds of secret key", pin("stripe", "[data-key-input]").placeholder === "sk_live_… or sk_test_…");

  console.log("\n=== Switch to live keys (while test keys are in use) ===");
  ok("test keys: the panel says no real money moves, and offers Switch to live keys", /You're using test keys: no real money moves/.test(panel("stripe").textContent) &&
    pin("stripe", "[data-key-live]").textContent === "Switch to live keys");
  pin("stripe", "[data-key-live]").click();
  ok("Switch to live keys asks for an sk_live_ key in the box, and puts the cursor there", pin("stripe", "[data-key-input]").placeholder === "sk_live_…" && d.activeElement === pin("stripe", "[data-key-input]"));
  ok("…and sends nothing by itself", keySends().length === 0 && !pwOpen());
  setAll({ stripe: row(false) });
  await open("d:payments");
  ok("no Stripe key yet: no Switch to live keys", !pin("stripe", "[data-key-live]"));
  setAll({ stripe: row(true, { mode: "" }) });
  await open("d:payments");
  ok("a key whose mode isn't known: no Switch to live keys either", !pin("stripe", "[data-key-live]") && stateOf("stripe") === "Set. Ends …4242.");

  console.log("\n=== Before the password: what the page catches itself ===");
  setAll();
  await open("d:payments");
  keyBtn("stripe").click(); await pause(30);
  ok("an empty box: Paste the key first., the cursor in the box, no password asked, nothing sent",
    msgOf("stripe") === "Paste the key first." && d.activeElement === pin("stripe", "[data-key-input]") && !pwOpen() && keySends().length === 0);
  typeKey("stripe", "pk_test_invented-key-for-stub");
  keyBtn("stripe").click(); await pause(30);
  ok("a publishable key: This is a publishable key. Paste the secret key that starts sk_. (no password asked, nothing sent)",
    msgOf("stripe") === "This is a publishable key. Paste the secret key that starts sk_." && !pwOpen() && keySends().length === 0);
  typeKey("stripe", "   ");
  keyBtn("stripe").click(); await pause(30);
  ok("spaces only count as empty", msgOf("stripe") === "Paste the key first." && !pwOpen());

  console.log("\n=== The password, asked again before a save ===");
  typeKey("stripe", STRIPE_TEST);
  keyBtn("stripe").click();
  await until(pwOpen);
  ok("a key typed: the password is asked again, saying you stay signed in", pwOpen() && /To save a key, type your own password again\. You stay signed in either way\./.test(q("#gsPwForm").textContent));
  ok("…its box is a password box, and its button reads Save the key", q("#gsPw").type === "password" && q('#gsPwForm button[type="submit"]').textContent === "Save the key" && d.activeElement === q("#gsPw"));
  q("#gsPwCancel").click(); await pause(30);
  ok("Cancel closes it and sends nothing", !pwOpen() && keySends().length === 0 && keyBtn("stripe").disabled === false);
  keyBtn("stripe").click();
  await until(pwOpen);
  q(".admin-modal [data-modal-close]").click(); await pause(30);
  ok("closing it with ✕ sends nothing", !pwOpen() && keySends().length === 0);
  keyBtn("stripe").click();
  await givePassword("");
  await pause(30);
  ok("an empty password sends nothing", keySends().length === 0);

  console.log("\n=== Saving a key: what goes, what comes back, and the key never shown again ===");
  saveAnswer = okSave({ saved: { mode: "test", last4: "stub", names: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"], account: "Example Club", webhook: "created",
    notes: ["Card payments use test mode: no real money moves."], remaining: ["Turn on Card under How customers pay."] } });
  let release; hold = { promise: new Promise(r => { release = r; }) };
  const draftsBefore = sent.filter(b => b.action === "saveSetupWizard").length;
  let reads = statusReads();
  keyBtn("stripe").click();
  await givePassword(PASSWORD);
  await until(() => keySends().length === 1);
  ok("while Stripe is being asked, the button reads Checking… and can't be pressed again", keyBtn("stripe").textContent === "Checking…" && keyBtn("stripe").disabled === true);
  // What the server will say once the new Worker version is up.
  setAll({ stripe: row(true, { mode: "test", last4: "stub", ready: true }) });
  hold = null; release();
  await until(() => /Saved/.test(msgOf("stripe")));
  const s1 = keySends()[0];
  ok("saveServiceKey goes once, with the service, the password and the key as serviceKey; the sign-in stays in key",
    keySends().length === 1 && s1.service === "stripe" && s1.password === PASSWORD && s1.serviceKey === STRIPE_TEST && !("siteKey" in s1) && !("from" in s1));
  ok("…the key box is emptied at once", pin("stripe", "[data-key-input]").value === "");
  ok("…the button reads Check and save again and can be pressed", keyBtn("stripe").textContent === "Check and save" && !keyBtn("stripe").disabled);
  ok("the panel says what the check found: saved, the Stripe account, test mode, Stripe's messages set up",
    /^Saved\. The site starts using it within a few seconds\. Stripe account: Example Club\. Test mode\. Stripe's messages to this site are set up\./.test(msgOf("stripe")));
  ok("…with the notes and what's left to do as a list", pin("stripe", "[data-key-msg] ul.gs-list") &&
    pin("stripe", "[data-key-msg] ul").textContent === "Card payments use test mode: no real money moves.Turn on Card under How customers pay." &&
    pin("stripe", "[data-key-msg]").className === "wiz-note gs-ok");
  await afterReload(reads);
  ok("then the key states are read again and the page drawn again: Set. Test mode., Replace, Switch to live keys",
    /^Set\. Test mode\. Ends …stub\.$/.test(stateOf("stripe")) && keyBtn("stripe").textContent === "Replace" && !!pin("stripe", "[data-key-live]"));
  ok("…the answer stays on the redrawn panel, now ending Ready.", / Ready\.$/.test(pin("stripe", "[data-key-msg]").firstChild.textContent) && !!pin("stripe", "[data-key-msg] ul"));
  const html = d.documentElement.outerHTML;
  ok("the key appears nowhere on the page after the save (no box, no text, no attribute)", !html.includes(STRIPE_TEST) && qa("input").every(i => i.value !== STRIPE_TEST));
  ok("…nor in any other request the page sent (the answers saved as a draft included)",
    sent.filter(b => b.action !== "saveServiceKey").every(b => !JSON.stringify(b).includes(STRIPE_TEST)) && sent.filter(b => b.action === "saveSetupWizard").length >= draftsBefore);
  ok("…nor the password", !d.documentElement.outerHTML.includes(PASSWORD) && sent.filter(b => !/ServiceKey$/.test(b.action)).every(b => !JSON.stringify(b).includes(PASSWORD)));

  // A webhook that was already there, and a live key; no notes.
  saveAnswer = okSave({ saved: { mode: "live", last4: "stub", account: "Example Club", webhook: "reused", notes: [], remaining: [] } });
  setAll({ stripe: row(true, { mode: "test", ready: false }) });
  await open("d:payments");
  pin("stripe", "[data-key-live]").click();
  typeKey("stripe", STRIPE_LIVE);
  reads = statusReads();
  keyBtn("stripe").click();
  await givePassword(PASSWORD);
  await until(() => /Saved/.test(msgOf("stripe")));
  ok("a live key: Live mode., and Stripe's messages were already set up (the webhook kept, not made twice)",
    /Live mode\. Stripe's messages to this site were already set up\.$/.test(msgOf("stripe")) && !pin("stripe", "[data-key-msg] ul") && keySends().pop().serviceKey === STRIPE_LIVE);
  await afterReload(reads);
  ok("…a key still not working after the save doesn't say Ready.", !/Ready\./.test(msgOf("stripe")) && /Not working yet\./.test(stateOf("stripe")));
  ok("…and the live key isn't on the page either", !d.documentElement.outerHTML.includes(STRIPE_LIVE));

  // The server's words are shown as text.
  saveAnswer = () => ({ status: 200, body: { status: "ok", message: "Saved <b>now</b>.", saved: { notes: ["<img src=x>"] } } });
  setAll({ stripe: row(false) });
  await open("d:payments");
  typeKey("stripe", STRIPE_TEST);
  keyBtn("stripe").click();
  await givePassword(PASSWORD);
  await until(() => /Saved/.test(msgOf("stripe")));
  ok("the server's words are shown as text, never as markup", /^Saved <b>now<\/b>\./.test(msgOf("stripe")) && !pin("stripe", "[data-key-msg] b") && !pin("stripe", "[data-key-msg] img"));
  ok("…with no mode or account in the answer, none is claimed", !/mode\.|Stripe account/.test(msgOf("stripe")));
  await settle();

  console.log("\n=== Errors, in plain words ===");
  const tryStripe = async (answer, raw) => {
    setAll({ stripe: row(false) });
    await open("d:payments");
    saveAnswer = answer; if (raw) rawNext = raw;
    typeKey("stripe", STRIPE_TEST);
    const n = keySends().length;
    keyBtn("stripe").click();
    await givePassword(PASSWORD);
    await until(() => keySends().length > n && msgOf("stripe") !== "");
    await pause(30);
    return msgOf("stripe");
  };
  let m = await tryStripe(() => ({ status: 400, body: { status: "error", code: "invalid_key", message: "Stripe says this key isn't valid." } }));
  ok("Stripe refusing the key: Stripe says this key isn't valid.", m === "Stripe says this key isn't valid." && pin("stripe", "[data-key-msg]").className === "wiz-err");
  ok("…the box is emptied (the key isn't kept on the page), the button back to Check and save", pin("stripe", "[data-key-input]").value === "" && keyBtn("stripe").textContent === "Check and save" && !keyBtn("stripe").disabled);
  ok("…and nothing is read again (no new Worker version to wait for)", await (async () => { const n = statusReads(); await pause(60); return statusReads() === n; })());
  m = await tryStripe(() => ({ status: 401, body: { status: "error", code: "wrong_password", message: "That password isn't right." } }));
  ok("a wrong password: That password isn't right. Try again. and the session goes on", m === "That password isn't right. Try again." && w.eval("adminKey") === "cookie");
  m = await tryStripe(() => ({ status: 504, body: { status: "error", code: "timeout", message: "Stripe didn't answer in time. Try again in a minute." } }));
  ok("Stripe not answering: the server's own words", m === "Stripe didn't answer in time. Try again in a minute.");
  m = await tryStripe(() => ({ status: 403, body: { status: "error", code: "own_account" } }));
  ok("a refusal with no words: That key wasn't saved.", m === "That key wasn't saved.");
  m = await tryStripe(null, async () => ({ ok: false, status: 502, json: async () => { throw new Error("not JSON"); } }));
  ok("a reply that isn't JSON: Server error (502)", m === "Server error (502)");
  m = await tryStripe(null, async () => { throw new Error("offline"); });
  ok("no connection: Couldn't reach the server. Try again.", m === "Couldn't reach the server. Try again.");
  ok("…and the key is on the page after none of these", !d.documentElement.outerHTML.includes(STRIPE_TEST));
  w.eval('adminKey = ""');
  setAll({ stripe: row(false) });
  // The page itself is already drawn; only the save runs without a sign-in.
  typeKey("stripe", STRIPE_TEST);
  let n0 = keySends().length;
  keyBtn("stripe").click();
  await givePassword(PASSWORD);
  await until(() => msgOf("stripe") !== "");
  ok("signed out meanwhile: Your session ended. Sign in again, then save the key. (nothing sent)", msgOf("stripe") === "Your session ended. Sign in again, then save the key." && keySends().length === n0);
  signIn("admin");

  console.log("\n=== Email (D5): Resend with its from address, and the mailbox key ===");
  setAll();
  saveAnswer = okSave({ saved: { mode: "", last4: "stub", domains: ["example.com"], fromVerified: true, notes: ["Your sending domain example.com is verified."], remaining: [] } });
  await open("d:email");
  ok("Resend has an optional Send from box", !!pin("resend", "[data-key-from]") && pin("resend", "[data-key-from]").type === "email" && /Send from/.test(pin("resend", "label").textContent));
  ok("…and the mailbox key panel has none (no key box, just Make the key)", !pin("mailboxKey", "[data-key-input]") && !pin("mailboxKey", "[data-key-from]") && keyBtn("mailboxKey").textContent === "Make the key");
  typeKey("resend", RESEND_KEY);
  pin("resend", "[data-key-from]").value = " orders@example.com ";
  keyBtn("resend").click();
  await givePassword(PASSWORD);
  await until(() => /Saved/.test(msgOf("resend")));
  let s2 = keySends().pop();
  ok("Resend sends the key and the from address (trimmed)", s2.service === "resend" && s2.serviceKey === RESEND_KEY && s2.from === "orders@example.com");
  ok("…and says whether the domain is verified", /Your sending domain example\.com is verified\./.test(msgOf("resend")));
  await settle();
  await open("d:email");
  typeKey("resend", RESEND_KEY);
  keyBtn("resend").click();
  await givePassword(PASSWORD);
  await until(() => /Saved/.test(msgOf("resend")));
  ok("with Send from left empty, no from is sent", !("from" in keySends().pop()));
  await settle();
  await open("d:email");
  keyBtn("mailboxKey").click();
  await givePassword(PASSWORD);
  await until(() => /Saved/.test(msgOf("mailboxKey")));
  s2 = keySends().pop();
  ok("Make the key asks the password, then sends the mailbox key with no key of its own", s2.service === "mailboxKey" && s2.password === PASSWORD && !("serviceKey" in s2));
  await settle();
  setAll({ mailboxKey: row(true, { last4: "" }) });
  await open("d:email");
  ok("once made, the mailbox key is never made again here (it would lock the saved password away), and has no Remove",
    /It is never replaced here: a new one would lock the saved mailbox password away\./.test(panel("mailboxKey").textContent) && !keyBtn("mailboxKey") && !pin("mailboxKey", "[data-key-remove]"));
  ok("the email page links to Global settings → Email for your own mailbox, in a new tab",
    qa("#gsRoot .wiz-body a").some(a => a.getAttribute("href") === "#settings/email" && a.target === "_blank" && /Global settings → Email/.test(a.textContent)) &&
    /never ask for a mailbox password/.test(q("#gsRoot .wiz-body").textContent));

  console.log("\n=== Spam protection and file storage (D5b): Turnstile and R2 ===");
  setAll();
  await open("d:sitekeys");
  ok("no bot check yet: Make it for me, and Or paste the two keys", keyBtn("turnstile").textContent === "Make it for me" &&
    /Or paste the two keys/.test(pin("turnstile", "details summary").textContent) && pin("turnstile", "[data-key-paste]").textContent === "Save the two keys");
  ok("…the pasted secret is a password box; the site key is plain", pin("turnstile", "[data-key-input]").type === "password" && pin("turnstile", "[data-key-site]").type === "text");
  ok("no storage yet: Make the storage, with no key box", keyBtn("r2").textContent === "Make the storage" && !pin("r2", "[data-key-input]"));
  saveAnswer = okSave({ saved: { widget: "made", names: ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"], notes: [], remaining: [] } });
  typeKey("turnstile", "left in the paste box");
  keyBtn("turnstile").click();
  await givePassword(PASSWORD);
  await until(() => /Saved/.test(msgOf("turnstile")));
  s2 = keySends().pop();
  ok("Make it for me sends neither key (Cloudflare makes them), even with something in the paste box", s2.service === "turnstile" && !("serviceKey" in s2) && !("siteKey" in s2));
  await settle();
  await open("d:sitekeys");
  pin("turnstile", "[data-key-paste]").click(); await pause(30);
  ok("Save the two keys with nothing pasted: Paste the key first.", msgOf("turnstile") === "Paste the key first." && !pwOpen());
  typeKey("turnstile", TS_SECRET);
  pin("turnstile", "[data-key-paste]").click(); await pause(30);
  ok("…with only the secret: Paste the site key too.", msgOf("turnstile") === "Paste the site key too." && !pwOpen());
  pin("turnstile", "[data-key-site]").value = " " + TS_SITE + " ";
  pin("turnstile", "[data-key-paste]").click();
  await givePassword(PASSWORD);
  await until(() => /Saved/.test(msgOf("turnstile")));
  s2 = keySends().pop();
  ok("…with both: the secret as serviceKey and the site key (trimmed), and both boxes' secret emptied", s2.serviceKey === TS_SECRET && s2.siteKey === TS_SITE && pin("turnstile", "[data-key-input]").value === "");
  await settle();
  ok("…the pasted secret isn't on the page afterwards", !d.documentElement.outerHTML.includes(TS_SECRET));
  saveAnswer = okSave({ saved: { buckets: ["opendecodesk-images"], bound: false, notes: [],
    remaining: ["Remove the # from the [[r2_buckets]] lines in wrangler.toml, or run npm run setup."] } });
  await open("d:sitekeys");
  keyBtn("r2").click();
  await givePassword(PASSWORD);
  await until(() => /Saved/.test(msgOf("r2")));
  s2 = keySends().pop();
  ok("Make the storage asks the password and sends no key", s2.service === "r2" && s2.password === PASSWORD && !("serviceKey" in s2));
  ok("…and lists what is left to do by hand", pin("r2", "[data-key-msg] li") && /\[\[r2_buckets\]\]/.test(pin("r2", "[data-key-msg] li").textContent));
  await settle();
  setAll({ turnstile: row(true, { last4: "" }), r2: row(true, { last4: "" }) });
  await open("d:sitekeys");
  ok("once set: Make a new one, and Check the storage again", keyBtn("turnstile").textContent === "Make a new one" && keyBtn("r2").textContent === "Check the storage again");
  ok("…the bot check can be removed, the storage can't", !!pin("turnstile", "[data-key-remove]") && !pin("r2", "[data-key-remove]"));
  ok("this page has no Open the full settings (there is no one section for it)", !fullLink());

  console.log("\n=== Remove, with its question and the password ===");
  setAll({ shippo: row(true, { mode: "test" }) });
  await open("d:shipping");
  confirmAnswer = false; confirmText = "";
  pin("shippo", "[data-key-remove]").click();
  await until(() => !!confirmText); await pause(30);
  ok("Remove asks first, naming the key and what stops", confirmText === "Remove the key for Shipping labels (Shippo)?\n\nShipping labels and live rates stop until a key is saved again.");
  ok("…No there: no password asked, nothing sent", !pwOpen() && removeSends().length === 0);
  confirmAnswer = true;
  pin("shippo", "[data-key-remove]").click();
  await until(pwOpen);
  ok("Yes asks for the password, to remove a key", /To remove a key, type your own password again/.test(q("#gsPwForm").textContent) && q('#gsPwForm button[type="submit"]').textContent === "Remove the key");
  q("#gsPwCancel").click(); await pause(30);
  ok("…Cancel there sends nothing", removeSends().length === 0 && pin("shippo", "[data-key-remove]").textContent === "Remove");
  removeAnswer = () => ({ status: 400, body: { status: "error", code: "not_set", message: "That key isn't saved on the site." } });
  pin("shippo", "[data-key-remove]").click();
  await givePassword(PASSWORD);
  await until(() => msgOf("shippo") !== "");
  ok("a refused remove says why, in the server's words", msgOf("shippo") === "That key isn't saved on the site." && removeSends().pop().service === "shippo");
  ok("…and the button reads Remove again", pin("shippo", "[data-key-remove]").textContent === "Remove" && !pin("shippo", "[data-key-remove]").disabled);
  removeAnswer = () => ({ status: 401, body: { status: "error", code: "wrong_password" } });
  pin("shippo", "[data-key-remove]").click();
  await givePassword("not it");
  await until(() => /password/.test(msgOf("shippo")));
  ok("a wrong password: That password isn't right. Try again.", msgOf("shippo") === "That password isn't right. Try again." && w.eval("adminKey") === "cookie");
  removeAnswer = () => ({ status: 502, body: { status: "error" } });
  pin("shippo", "[data-key-remove]").click();
  await givePassword(PASSWORD);
  await until(() => /removed/.test(msgOf("shippo")));
  ok("a refusal with no words: That key wasn't removed.", msgOf("shippo") === "That key wasn't removed.");
  removeAnswer = () => ({ status: 200, body: { status: "ok", message: "Removed. The site stops using it within a few seconds.",
    removed: { service: "shippo", names: ["SHIPPO_API_KEY"], notes: ["Rate quotes fall back to pickup."] } } });
  reads = statusReads();
  setAll({ shippo: row(false) });
  pin("shippo", "[data-key-remove]").click();
  await givePassword(PASSWORD);
  await until(() => /^Removed/.test(msgOf("shippo")));
  const r1 = removeSends().pop();
  ok("removeServiceKey goes with the service and the password, and no key", r1.service === "shippo" && r1.password === PASSWORD && !("serviceKey" in r1) && !("siteKey" in r1));
  ok("…the panel says it is removed, with the server's notes, and says nothing about a webhook", /^Removed\. The site stops using it within a few seconds\.Rate quotes fall back to pickup\.$/.test(msgOf("shippo")) &&
    !/webhook/.test(msgOf("shippo")));
  await afterReload(reads);
  ok("…then the states are read again: Not set., no Remove, the message kept", stateOf("shippo") === "Not set." && !pin("shippo", "[data-key-remove]") && /^Removed/.test(msgOf("shippo")));
  // Each removable key's question.
  const asked = {}, removesSoFar = removeSends().length;
  confirmAnswer = false;
  for (const [svc, page] of [["stripe", "d:payments"], ["resend", "d:email"], ["turnstile", "d:sitekeys"]]) {
    setAll({ [svc]: row(true) });
    await open(page);
    confirmText = "";
    pin(svc, "[data-key-remove]").click();
    await until(() => !!confirmText); await pause(20);
    asked[svc] = confirmText;
  }
  ok("Stripe's question: cards stop, and Stripe's webhook for this site goes too", asked.stripe === "Remove the key for Card payments (Stripe)?\n\nCard payments stop: the shop can't take cards until a key is saved again. Stripe's webhook for this site is removed too.");
  ok("Resend's question: email stops sending through Resend", asked.resend === "Remove the key for Sending email (Resend)?\n\nEmail stops sending through Resend until a key is saved again.");
  ok("the bot check's question: it is switched off on checkout", asked.turnstile === "Remove the key for Bot check (Turnstile)?\n\nThe bot check on your shop's checkout is switched off.");
  ok("…and none of them sent anything", removeSends().length === removesSoFar);
  confirmAnswer = true;

  console.log("\n=== D0 Connect Cloudflare (no Cloudflare key yet) ===");
  setAll({ cloudflare: row(false), stripe: row(true, { mode: "test" }) });
  await open("d:payments");
  ok("D0 Connect Cloudflare shows in the steps, before the payments page", railHas("d:cloudflare") &&
    qa("#gsRoot [data-gs-step]").findIndex(b => b.dataset.gsStep === "d:cloudflare") < qa("#gsRoot [data-gs-step]").findIndex(b => b.dataset.gsStep === "d:payments"));
  ok("every other panel says Connect Cloudflare to do this here, with the manual way, and has no key box", /^Connect Cloudflare to do this here\. Connect Cloudflare\. Or: Set it by hand with npm run setup, or in Cloudflare's dashboard under the Worker's Variables and Secrets\. See docs\/accounts-and-keys\.md\.$/.test(pin("stripe", "p.wiz-note:last-of-type").textContent) &&
    !pin("stripe", "[data-key-input]") && !keyBtn("stripe"));
  ok("…the state is still shown (Set. Test mode.), but no Switch to live keys and no Remove", /^Set\. Test mode\./.test(stateOf("stripe")) && !pin("stripe", "[data-key-live]") && !pin("stripe", "[data-key-remove]"));
  const draftsAt = sent.filter(b => b.action === "saveSetupWizard").length;
  pin("stripe", "[data-gs-go]").click();
  await until(() => q('#gsRoot .wiz-screen[data-screen="d:cloudflare"]'));
  ok("Connect Cloudflare goes to D0, saving where you were first", !!q('#gsRoot .wiz-screen[data-screen="d:cloudflare"]') && w.location.hash === "#getstarted/d:cloudflare" &&
    sent.filter(b => b.action === "saveSetupWizard").length > draftsAt);
  ok("D0 is titled Connect your Cloudflare account and says how, in three steps", q("#gsQ").textContent === "Connect your Cloudflare account" && qa("#gsRoot ol.gs-list li").length === 3 &&
    /Make the key on Cloudflare/.test(q("#gsRoot ol.gs-list").textContent) && /Check and save/.test(q("#gsRoot ol.gs-list").textContent));
  ok("…and that you can skip it and set keys by hand", /No Cloudflare account to connect\? Skip this\./.test(q("#gsRoot .wiz-body").textContent) && !!q("#gsSkip"));
  ok("D0's own panel is the Cloudflare key: Not set., a password box, Check and save", panelsHere() === "cloudflare" && stateOf("cloudflare") === "Not set." &&
    pin("cloudflare", "[data-key-input]").type === "password" && pin("cloudflare", "[data-key-input]").placeholder === "The key from Cloudflare" && keyBtn("cloudflare").textContent === "Check and save");
  ok("…it never says Connect Cloudflare about itself", !/Connect Cloudflare to do this here/.test(panel("cloudflare").textContent));
  const cfLink = q("#gsCfLink");
  ok("Make the key on Cloudflare opens Cloudflare's page with the permissions filled in, in a new tab", cfLink && cfLink.getAttribute("href") === tokenLink && cfLink.target === "_blank" && cfLink.rel === "noopener");
  const fl = fullLink();
  ok("Open the full settings goes to Global settings → Your domain (#settings/domain), in a new tab", fl && fl.getAttribute("href") === "#settings/domain" && fl.target === "_blank" && fl.rel === "noopener");
  tokenLink = "https://elsewhere.example.net/make-a-key";
  await open("d:cloudflare");
  ok("a token link that isn't Cloudflare's own is never used: Cloudflare's API tokens page instead", q("#gsCfLink").getAttribute("href") === "https://dash.cloudflare.com/profile/api-tokens");
  tokenLink = "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=invented";
  const enterAt = sent.length, stepAt = w.location.hash;
  typeKey("cloudflare", CF_KEY).dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await pause(60);
  ok("Enter in a key box doesn't press Save & continue (nothing saved, the page stays)", w.location.hash === stepAt && sent.length === enterAt && !pwOpen());
  saveAnswer = okSave({ saved: { names: ["CF_API_TOKEN", "CF_ACCOUNT_ID"], account: "", notes: [], remaining: [] } });
  reads = statusReads();
  keyBtn("cloudflare").click();
  await givePassword(PASSWORD);
  setAll({ cloudflare: row(true) });
  const cfPanel = panel("cloudflare");
  await until(() => /Saved/.test(cfPanel.querySelector("[data-key-msg]").textContent));
  s2 = keySends().pop();
  ok("Check and save sends the Cloudflare key as serviceKey, with the password", s2.serviceKey === CF_KEY && s2.password === PASSWORD);
  ok("…the box is emptied and the key isn't on the page", cfPanel.querySelector("[data-key-input]").value === "" && !d.documentElement.outerHTML.includes(CF_KEY));
  await afterReload(reads);
  ok("once the key works, D0 leaves the steps", !railHas("d:cloudflare"));
  await open("d:payments");
  ok("…and the Stripe panel can take a key here again", !!pin("stripe", "[data-key-input]") && !/Connect Cloudflare to do this here/.test(panel("stripe").textContent));
  // The Cloudflare key's own panel when it is set (D0 opened by its address).
  setAll({ cloudflare: row(true, { ready: false }) });
  await open("d:cloudflare");
  ok("a saved Cloudflare key that isn't working keeps D0, says Not working yet., and offers Replace and Remove",
    /Not working yet\./.test(stateOf("cloudflare")) && keyBtn("cloudflare").textContent === "Replace" && !!pin("cloudflare", "[data-key-remove]"));
  confirmAnswer = false; confirmText = "";
  pin("cloudflare", "[data-key-remove]").click();
  await until(() => !!confirmText); await pause(20);
  ok("…its Remove says this site can't save or remove your other keys until it is saved again", /^Remove the key for Your Cloudflare key\?\n\nThis site can't save or remove your other keys any more/.test(confirmText));
  confirmAnswer = true;
  // getSetupWizard's ready.cloudflare alone also counts as connected.
  const realWizard = async (b) => { const r = await realCall(b); r.body.ready = Object.assign({}, r.body.ready, { cloudflare: true }); return r; };
  stub.getSetupWizard = realWizard;
  setAll({ cloudflare: row(false) });
  await open("d:payments");
  ok("setup status saying Cloudflare is connected is enough: no D0, and Stripe takes a key", !railHas("d:cloudflare") && !!pin("stripe", "[data-key-input]"));
  delete stub.getSetupWizard;

  console.log("\n=== A key that needs something first ===");
  setAll({ stripe: row(false, { needs: "cloudflare" }) });
  await open("d:payments");
  ok("needs Cloudflare (as the server says), even with Cloudflare connected: Connect Cloudflare to do this here", /Connect Cloudflare to do this here/.test(panel("stripe").textContent) && !pin("stripe", "[data-key-input]"));
  setAll({ stripe: row(true, { mode: "test", needs: "domain" }) });
  await open("d:payments");
  ok("needs the domain: This needs your site's own domain first, linking to Global settings in a new tab", /This needs your site's own domain first\. Connect it in Global settings → Your domain, then come back\./.test(panel("stripe").textContent) &&
    pin("stripe", 'a[href="#settings"]').target === "_blank" && !pin("stripe", "[data-key-input]") && !pin("stripe", "[data-key-live]"));
  ok("…a key already set can still be removed", !!pin("stripe", "[data-key-remove]"));

  console.log("\n=== Open the full settings, on each key page ===");
  setAll();
  await open("d:payments");
  ok("payments: #settings/payments, in a new tab", fullLink() && fullLink().getAttribute("href") === "#settings/payments" && fullLink().target === "_blank");
  await open("d:shipping");
  ok("shipping: #settings/features (where the Shipping switch is)", fullLink() && fullLink().getAttribute("href") === "#settings/features");
  await open("d:email");
  ok("email: #settings/email", fullLink() && fullLink().getAttribute("href") === "#settings/email");
  ok("each one comes after What this does:", /^What this does: .+ Open the full settings\.$/.test(q("#gsRoot .wiz-help").textContent));

  console.log("\n=== Who can set keys ===");
  setAll({ stripe: row(true, { mode: "test" }), resend: row(true), mailboxKey: row(false), turnstile: row(true), r2: row(false) });
  signIn("manager");
  await open("d:payments");
  ok("a Manager (reads Global settings) sees the state, and Only an admin can set keys.", stateOf("stripe") === "Set. Test mode. Ends …4242." && /Only an admin can set keys\./.test(panel("stripe").textContent));
  ok("…no key box, no Check and save, no Switch to live keys, no Remove", !pin("stripe", "input") && !pin("stripe", "button"));
  await open("d:sitekeys");
  ok("…nor on the bot check and storage panels", qa("#gsRoot .gs-key button, #gsRoot .gs-key input").length === 0 && qa("#gsRoot .gs-key").every(p => /Only an admin can set keys\./.test(p.textContent)));
  signIn("admin");
  w.eval('adminPerms = Object.assign({}, adminPerms, { "settings.global": "edit" });');
  await open("d:email");
  ok("someone who can change Global settings but not at full level can't set keys either", /Only an admin can set keys\./.test(panel("resend").textContent) && !pin("resend", "[data-key-input]") && !pin("resend", "[data-key-remove]") &&
    !!q("#gsNext"));
  signIn("admin");

  console.log("\n=== The desktop program, and the key states not loading ===");
  const readsBefore = statusReads();
  w.eval("siteEdition = 'desktop';");
  await open("d:payments");
  ok("desktop: no key panels (it keeps its own Shippo key and mailbox), and no key states asked for", panelsHere() === "" && statusReads() === readsBefore);
  await open("d:email");
  ok("…the email page has no panels either", panelsHere() === "");
  ok("…and neither D0 nor the spam protection and storage page is a step", !railHas("d:cloudflare") && !railHas("d:sitekeys"));
  w.eval("siteEdition = 'cloud';");
  statusFails = true;
  await open("d:payments");
  ok("the key states failing to load: the page still draws, the key says Not set., and Connect Cloudflare is asked", stateOf("stripe") === "Not set." && /Connect Cloudflare to do this here/.test(panel("stripe").textContent) && railHas("d:cloudflare"));
  statusFails = false;

  console.log("\n=== A session that ended (last) ===");
  setAll();
  await open("d:payments");
  saveAnswer = () => ({ status: 401, body: { status: "error", message: "Unauthorized" } });
  typeKey("stripe", STRIPE_TEST);
  n0 = keySends().length;
  const p = panel("stripe");
  keyBtn("stripe").click();
  await givePassword(PASSWORD);
  await until(() => p.querySelector("[data-key-msg]").textContent !== "");
  ok("any other 401: Your session ended. Sign in again, then save the key., sent once and never again", p.querySelector("[data-key-msg]").textContent === "Your session ended. Sign in again, then save the key." && keySends().length === n0 + 1);
  ok("…and the sign-in is cleared", !w.eval("adminKey"));
  ok("…the key isn't kept in the box", p.querySelector("[data-key-input]").value === "");

  ok("no outside service was called", outside.length === 0);
  ok("no page errors in jsdom (" + errors.slice(0, 3).join(" | ") + ")", errors.length === 0);
  finished = true;
  dom.window.close();
  process.exit();
})();
