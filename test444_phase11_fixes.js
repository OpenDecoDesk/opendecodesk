process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { makeAuth, prelude, strip, read, request, answer } = require("./testlib/auth-harness");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 11 fixes: the real sign-in code and orders.js on sql.js (testlib/auth-harness.js), the real admin.js and
// admin-getstarted.js in jsdom. Invented keys and accounts only; every outside call (Cloudflare, Stripe) is a stand-in.
//   1. Removing a service key: removeServiceKey { service, password } (settings.global full, the password asked again as
//      saveServiceKey asks it) deletes the Worker secret(s) through the Cloudflare API (DELETE …/workers/scripts/<name>/
//      secrets/<secret>), Stripe's webhook endpoint for this site too (best effort, a note when it couldn't), and writes
//      settings.service_key_removed { service }. File storage and the mailbox key aren't removed. The key panels have a
//      Remove button, confirmed, then the password.
//   2. D0 "Connect your Cloudflare account" links to the full settings (#settings/domain): Global settings → Your domain's
//      heading is id="gs-domain", and the page scrolls to it once the box is drawn.
//   3. The off message for production reads "Run order and production is turned off…" everywhere (agent.js, design.js,
//      the order badge), as orders.js says it.
//   4. e2e accessibility.spec lists Settings → Setup questions (#getstarted) after Global settings, as the menu does.

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };

const STRIPE_KEY = "sk_test_Invented_fake_key_0000_4242";
const CF_TOKEN = "Abc_def-1234567890ghijklmnopqrstuv";

// Cloudflare and Stripe stand-ins. Secrets on the Worker: `secrets`; Stripe's endpoints: `hooks`.
function world() {
  const st = { calls: [], secrets: new Set(), hooks: [], stripeDown: false };
  const j = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  st.fetch = async (url, init = {}) => {
    const u = new URL(url), m = init.method || "GET", auth = String((init.headers || {}).Authorization || "");
    st.calls.push(m + " " + u.host + u.pathname);
    if (u.host === "api.stripe.com") {
      if (auth !== "Bearer " + STRIPE_KEY) return j(401, { error: { message: "Invalid API Key" } });
      if (st.stripeDown) return j(500, { error: { message: "Stripe is having a moment" } });
      if (u.pathname === "/v1/webhook_endpoints" && m === "GET") return j(200, { data: st.hooks.map(h => ({ id: h.id, url: h.url })), has_more: false });
      const mm = /^\/v1\/webhook_endpoints\/(we_\w+)$/.exec(u.pathname);
      if (mm && m === "DELETE") { st.hooks = st.hooks.filter(h => h.id !== mm[1]); return j(200, { deleted: true }); }
      return j(404, { error: { message: "no stand-in" } });
    }
    if (u.host === "api.cloudflare.com") {
      if (auth !== "Bearer " + CF_TOKEN) return j(403, { success: false, errors: [{ message: "Authentication error" }] });
      const p = u.pathname.replace(/^\/client\/v4/, "");
      const q = /^\/accounts\/acct-1\/workers\/scripts\/opendecodesk\/secrets\/([A-Z0-9_]+)$/.exec(p);
      if (q && m === "DELETE") {
        if (!st.secrets.has(q[1])) return j(404, { success: false, errors: [{ code: 10056, message: "secret not found" }] });
        st.secrets.delete(q[1]); return j(200, { success: true, result: null });
      }
      return j(404, { success: false, errors: [{ message: "no stand-in " + m + " " + p }] });
    }
    throw new Error("unexpected outside call: " + url);
  };
  return st;
}

(async () => {
  console.log("=== 1. removeServiceKey on the server ===");
  const A = await makeAuth();
  const admin = await A.firstAdmin("Olive Owner", "olive@example.test", "correct horse battery");
  const manager = await A.addUser(admin, "manager", "Max Manager", "max@example.test", "managers own password");
  // orders.js as the harness loads it, with serviceKeys.js (the harness's own prelude leaves it out).
  const ordersPost = new Function("__hits", prelude(false, false) + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
    "const invalidateCatalogVersionCache = () => {}; const selectBox = () => null;\n" +
    strip(read("functions/_lib/setupStatus.js")) + "\n" + strip(read("functions/_lib/vendorCredentials.js")) + "\n" + strip(read("functions/_lib/smtp.js")) + "\n" +
    strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")(A.hits);
  const env = A.env;
  Object.assign(env, { CF_API_TOKEN: CF_TOKEN, CF_ACCOUNT_ID: "acct-1", CF_WORKER_NAME: "opendecodesk", STRIPE_SECRET_KEY: STRIPE_KEY, STRIPE_WEBHOOK_SECRET: "whsec_invented0001zzzz", SHIPPO_API_KEY: "shippo_test_0123456789abcdef0123456789abcdef" });
  const W = world();
  global.fetch = W.fetch;
  const orders = async (body, cookie) => answer(await ordersPost({ request: request("/api/orders", body, { cookie }), env, waitUntil: (p) => Promise.resolve(p).catch(() => {}) }));
  const reset = () => {
    W.calls.length = 0; W.stripeDown = false;
    W.secrets = new Set(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "SHIPPO_API_KEY", "RESEND_API_KEY", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "CF_API_TOKEN", "VENDOR_CREDENTIALS_KEY", "R2_PUBLIC_BASE"]);
    W.hooks = [{ id: "we_site", url: "https://admin." + env.ROOT_DOMAIN + "/api/stripe-webhook" }, { id: "we_other", url: "https://elsewhere.example.net/api/stripe-webhook" }];
  };
  const deletes = () => W.calls.filter(c => c.startsWith("DELETE api.cloudflare.com")).map(c => c.split("/").pop());
  const removed = () => A.audit("settings.service_key_removed");
  reset();

  let r = await orders({ action: "removeServiceKey", service: "shippo", password: "managers own password" }, manager);
  ok("a Manager (no full Global settings) can't remove a key", r.status === 403 && W.calls.length === 0 && W.secrets.has("SHIPPO_API_KEY"));
  r = await orders({ action: "removeServiceKey", service: "shippo" }, admin);
  ok("with no password it is refused as a wrong password, and nothing is removed", r.status === 401 && r.body.code === "wrong_password" && W.calls.length === 0);
  r = await orders({ action: "removeServiceKey", service: "shippo", password: "not my password" }, admin);
  ok("a wrong password is refused, nothing removed, and the session goes on", r.status === 401 && r.body.code === "wrong_password" && W.calls.length === 0 &&
    W.secrets.has("SHIPPO_API_KEY") && removed().length === 0 && (await orders({ action: "getServiceKeysStatus" }, admin)).status === 200);
  r = await orders({ action: "removeServiceKey", service: "nonsense", password: "correct horse battery" }, admin);
  ok("an unknown service is refused", r.status === 400 && /That service isn't recognized/.test(r.body.message));

  r = await orders({ action: "removeServiceKey", service: "shippo", password: "correct horse battery" }, admin);
  ok("Shippo: the right password removes SHIPPO_API_KEY from the Worker (one DELETE to …/workers/scripts/opendecodesk/secrets/SHIPPO_API_KEY)",
    r.status === 200 && r.body.status === "ok" && !W.secrets.has("SHIPPO_API_KEY") && W.calls.join() === "DELETE api.cloudflare.com/client/v4/accounts/acct-1/workers/scripts/opendecodesk/secrets/SHIPPO_API_KEY");
  ok("…the answer names it and says when the site stops using it", JSON.stringify(r.body.removed.names) === '["SHIPPO_API_KEY"]' && /Removed/.test(r.body.message));
  const a1 = removed();
  ok("…and the audit log says settings.service_key_removed { service: shippo }, no key in it",
    a1.length === 1 && JSON.parse(a1[0].detail || "{}").service === "shippo" && !String(a1[0].detail).includes("shippo_test_"));

  reset();
  r = await orders({ action: "removeServiceKey", service: "stripe", password: "correct horse battery" }, admin);
  ok("Stripe: the key first, then its signing secret", r.status === 200 && deletes().join() === "STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET" &&
    !W.secrets.has("STRIPE_SECRET_KEY") && !W.secrets.has("STRIPE_WEBHOOK_SECRET"));
  ok("…and the webhook endpoint it made for this site is removed (another address's is left)", r.body.removed.webhook === "removed" &&
    W.hooks.map(h => h.id).join() === "we_other" && W.calls.indexOf("DELETE api.stripe.com/v1/webhook_endpoints/we_site") > W.calls.findIndex(c => /secrets\/STRIPE_WEBHOOK_SECRET$/.test(c)));
  ok("…audited as Stripe", removed().length === 2 && JSON.parse(removed()[1].detail).service === "stripe");

  reset(); W.stripeDown = true;
  r = await orders({ action: "removeServiceKey", service: "stripe", password: "correct horse battery" }, admin);
  ok("Stripe can't remove its webhook: the key is still removed, and the answer says to remove the webhook in Stripe",
    r.status === 200 && !W.secrets.has("STRIPE_SECRET_KEY") && r.body.removed.webhook === "failed" &&
    r.body.removed.notes.some(n => /webhook for this site couldn't be removed/.test(n) && /Developers → Webhooks/.test(n)) && W.hooks.length === 2);

  reset();
  r = await orders({ action: "removeServiceKey", service: "turnstile", password: "correct horse battery" }, admin);
  ok("Turnstile: the secret key before the site key", r.status === 200 && deletes().join() === "TURNSTILE_SECRET_KEY,TURNSTILE_SITE_KEY");
  reset();
  r = await orders({ action: "removeServiceKey", service: "resend", password: "correct horse battery" }, admin);
  ok("Resend: RESEND_API_KEY only", r.status === 200 && deletes().join() === "RESEND_API_KEY");

  reset();
  for (const svc of ["mailboxKey", "r2"]) {
    r = await orders({ action: "removeServiceKey", service: svc, password: "correct horse battery" }, admin);
    ok(`${svc} isn't removed here (it says why), and nothing is deleted`, r.status === 400 && r.body.code === "not_removable" && W.calls.length === 0 && W.secrets.has("VENDOR_CREDENTIALS_KEY"));
  }
  W.secrets.delete("SHIPPO_API_KEY");
  r = await orders({ action: "removeServiceKey", service: "shippo", password: "correct horse battery" }, admin);
  ok("a key that isn't saved on the Worker (Cloudflare answers 404) says so, and nothing is audited", r.status === 400 && r.body.code === "not_set" && removed().length === 5);
  const savedToken = env.CF_API_TOKEN; delete env.CF_API_TOKEN;
  W.calls.length = 0;
  r = await orders({ action: "removeServiceKey", service: "shippo", password: "correct horse battery" }, admin);
  ok("without the Cloudflare key it asks for Cloudflare to be connected first", r.status === 400 && r.body.code === "needs_cloudflare" && W.calls.length === 0);
  env.CF_API_TOKEN = savedToken;
  reset();
  W.calls.length = 0;
  const realFetch = W.fetch;
  global.fetch = async (url, init) => (init && init.method === "DELETE" && /SHIPPO/.test(url)) ? { ok: false, status: 500, json: async () => ({ success: false, errors: [{ message: "internal" }] }) } : realFetch(url, init);
  r = await orders({ action: "removeServiceKey", service: "shippo", password: "correct horse battery" }, admin);
  ok("Cloudflare refusing the delete is said, and nothing is audited", r.status === 400 && /Couldn't remove SHIPPO_API_KEY/.test(r.body.message) && removed().length === 5);
  global.fetch = W.fetch;
  const perms = read("functions/_lib/permissions.js");
  ok("permissions: removeServiceKey is settings.global full, beside saveServiceKey", /full: \["saveServiceKey", "removeServiceKey"[,\]]/.test(perms));

  console.log("\n=== 1, 2. The key panels' Remove, and D0's Open the full settings (jsdom, admin.js + admin-getstarted.js) ===");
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
  const stub = {}, sent = [];
  const call = async (body) => {
    sent.push(body);
    if (stub[body.action]) return stub[body.action](body);
    const res = await api({ env: ENV, waitUntil: (pr) => Promise.resolve(pr).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const keyRow = (set, extra) => Object.assign({ set, mode: "", last4: set ? "4242" : "", ready: set, needs: "" }, extra || {});
  let cfSet = true;
  const keyStatus = () => ({ status: 200, body: { status: "ok", keys: { tokenLink: "https://dash.cloudflare.com/profile/api-tokens", services: {
    cloudflare: keyRow(cfSet), stripe: keyRow(true, { mode: "test" }), shippo: keyRow(false), resend: keyRow(false), mailboxKey: keyRow(true), turnstile: keyRow(true), r2: keyRow(true) } } } });
  stub.getServiceKeysStatus = keyStatus;
  stub.removeServiceKey = () => ({ status: 200, body: { status: "ok", removed: { service: "stripe", names: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"], notes: [], webhook: "removed" },
    message: "Removed. The site stops using it within a few seconds." } });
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
      win.fetch = async (url, init) => {
        if (String(url).includes("/api/orders")) { const x = await call(JSON.parse(init.body)); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
        return { ok: true, status: 200, json: async () => ({ status: "admin", site: { rootDomain: ROOT } }) };
      };
    } });
  const w = dom.window, d = w.document, q = (s) => d.querySelector(s);
  await pause(150);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; ' + roles.asRole("admin", { name: "Olive", email: "olive@example.test" }) + " adminOrgs = [];");

  w.location.hash = "#getstarted/d:payments";
  await w.eval("adminRoute()");
  await until(() => q('.gs-key[data-service="stripe"]'));
  const stripePanel = () => q('.gs-key[data-service="stripe"]');
  ok("the Stripe panel (a key set) has a Remove button", !!stripePanel() && !!stripePanel().querySelector("[data-key-remove]") && /^Remove$/.test(stripePanel().querySelector("[data-key-remove]").textContent));
  // Cancel at the question: nothing asked, nothing sent.
  confirmAnswer = false; sent.length = 0;
  stripePanel().querySelector("[data-key-remove]").click();
  await until(() => !!confirmText); await pause(60);
  ok("Remove asks first, saying what stops (and that the webhook goes too)", /Remove the key for Card payments \(Stripe\)\?/.test(confirmText) && /can't take cards/.test(confirmText) && /webhook/.test(confirmText));
  ok("…Cancel there asks no password and sends nothing", !q("#gsPw") && !sent.some(b => b.action === "removeServiceKey"));
  confirmAnswer = true; confirmText = "";
  stripePanel().querySelector("[data-key-remove]").click();
  await until(() => q("#gsPw"));
  ok("Yes asks for the password again, to remove the key", !!q("#gsPw") && /To remove a key/.test(q("#gsPwForm").textContent) && /Remove the key/.test(q('#gsPwForm button[type="submit"]').textContent));
  q("#gsPw").value = "correct horse battery";
  q("#gsPwForm").dispatchEvent(new w.Event("submit", { cancelable: true }));
  await until(() => sent.some(b => b.action === "removeServiceKey"));
  const rm = sent.find(b => b.action === "removeServiceKey") || {};
  ok("…then removeServiceKey goes with the service and the password, and no key", rm.service === "stripe" && rm.password === "correct horse battery" && !("serviceKey" in rm));
  await until(() => /Removed/.test((stripePanel() && stripePanel().querySelector("[data-key-msg]") || {}).textContent || ""));
  ok("…and the panel says it is removed, the webhook too", /Removed\. The site stops using it/.test(stripePanel().querySelector("[data-key-msg]").textContent) &&
    /webhook for this site is removed too/.test(stripePanel().querySelector("[data-key-msg]").textContent));
  w.location.hash = "#getstarted/d:email";
  await w.eval("adminRoute()");
  await until(() => q('.gs-key[data-service="resend"]'));
  ok("a panel with no key set has no Remove (Resend), nor has the mailbox key (set)", !!q('.gs-key[data-service="resend"]') && !q('.gs-key[data-service="resend"] [data-key-remove]') &&
    !!q('.gs-key[data-service="mailboxKey"]') && !q('.gs-key[data-service="mailboxKey"] [data-key-remove]'));
  w.location.hash = "#getstarted/d:sitekeys";
  await w.eval("adminRoute()");
  await until(() => q('.gs-key[data-service="r2"]'));
  ok("file storage has no Remove; the bot check (set) has one", !!q('.gs-key[data-service="r2"]') && !q('.gs-key[data-service="r2"] [data-key-remove]') && !!q('.gs-key[data-service="turnstile"] [data-key-remove]'));

  // Two keys being typed, the storage checked meanwhile: the page is drawn again from the new state, and what is typed and said stays.
  const bot = () => q('.gs-key[data-service="turnstile"]'), boxes = () => [...bot().querySelectorAll("input")];
  boxes().forEach((x, i) => { x.value = "typed_" + i; }); bot().querySelector("[data-key-msg]").innerHTML = "Its own answer."; const drawn = bot();
  stub.saveServiceKey = () => ({ status: 200, body: { status: "ok", message: "File storage works.", saved: {} } });
  q('.gs-key[data-service="r2"] [data-key-save]').click(); await until(() => q("#gsPw") || bot() !== drawn);
  if (q("#gsPw")) { q("#gsPw").value = "correct horse battery"; q("#gsPwForm").dispatchEvent(new w.Event("submit", { cancelable: true })); }
  for (let i = 0; i < 160 && bot() === drawn; i++) await pause(50);   // read again four seconds after a save
  await pause(40);
  ok("a key's page drawn again after another key was saved: what is typed stays, with what each panel said", bot() !== drawn && boxes().length > 0 && boxes().every((x, i) => x.value === "typed_" + i) &&
    bot().querySelector("[data-key-msg]").textContent === "Its own answer." && q('.gs-key[data-service="r2"] [data-key-msg]').textContent.trim().length > 3);

  // 2. D0 (shown while Cloudflare isn't connected) links to #settings/domain.
  cfSet = false;
  w.location.hash = "#getstarted/d:cloudflare";
  await w.eval("adminRoute()");
  await until(() => q('.gs-key[data-service="cloudflare"]'));
  const full = [...d.querySelectorAll("#gsRoot a")].find(a => /Open the full settings/.test(a.textContent));
  ok("D0 \"Connect your Cloudflare account\" has Open the full settings, to #settings/domain", /^#getstarted\/d:cloudflare$/.test(w.location.hash) && !!full && full.getAttribute("href") === "#settings/domain");
  stub.getCloudflareSetup = () => ({ status: 200, body: { status: "ok", cloudflare: { onWorkersDev: true, hasDomain: false, adminSubdomain: "admin", tokenLink: "https://dash.cloudflare.com/profile/api-tokens" } } });
  let scrolled = "";
  w.HTMLElement.prototype.scrollIntoView = function () { scrolled = this.id || this.tagName; };
  w.location.hash = "#settings/domain";
  await w.eval("adminRoute()");
  await until(() => q("#domainSetupBox h2") && scrolled === "gs-domain");
  ok("Global settings → Your domain's heading is id=\"gs-domain\"", !!q("#domainSetupBox h2#gs-domain") && /Your domain/.test(q("#gs-domain").textContent));
  ok("…and #settings/domain scrolls to it once the box is drawn", scrolled === "gs-domain");
  const adminJs = read("public/admin.js");
  ok("…the connected box's heading has the anchor too", /<h2 id="gs-domain" class="admin-h2 admin-h-flush">Your domain is connected<\/h2>/.test(adminJs));

  console.log("\n=== 3. The production off message, one wording ===");
  const agentJs = read("functions/api/agent.js"), designJs = read("functions/api/design.js");
  ok("agent.js says Run order and production", /featureOffResponse\("production", "Run order and production"\)/.test(agentJs) && !/featureOffResponse\("production", "Production"\)/.test(agentJs));
  ok("design.js says Run order and production (both places)", (designJs.match(/featureOffResponse\("production", "Run order and production"\)/g) || []).length === 2 && !/featureOffResponse\("production", "Production"\)/.test(designJs));
  const http = new Function(strip(read("functions/_lib/http.js")) + "\nreturn { featureOffResponse };")();
  const off = JSON.parse(await http.featureOffResponse("production", (agentJs.match(/featureOffResponse\("production", "([^"]+)"\)/) || [])[1]).text());
  ok("…so the agent's answer reads as orders.js's", off.message === "Run order and production is turned off. Turn it on under Settings → Global settings → Features.");
  const left = [];
  const walk = (dir) => { for (const f of fs.readdirSync(__dirname + "/" + dir, { withFileTypes: true })) {
    const p = dir + "/" + f.name;
    if (f.isDirectory()) walk(p); else if (/\.(js|mjs|html|md)$/.test(f.name) && /(^|[^ ])Production is turned off/.test(read(p).replace(/Run order and production is turned off/g, ""))) left.push(p);
  } };
  ["functions", "public", "docs", "desktop", "scripts", "e2e"].filter(x => fs.existsSync(__dirname + "/" + x)).forEach(walk);
  ok("nothing in functions, public, docs, desktop, scripts or e2e says \"Production is turned off\" (" + left.join(", ") + ")", left.length === 0);
  ok("the order badge's title says Run order and production", /"Run order and production is turned off \(Global settings → Features\), so no digitizing step is asked for"/.test(adminJs));

  console.log("\n=== 4. accessibility.spec reaches Settings → Setup questions ===");
  const spec = read("e2e/specs/accessibility.spec.mjs");
  const settingsRow = (spec.match(/\n  Settings: \[([\s\S]*?)\],\n\};/) || [])[1] || "";
  ok("the Settings group lists [\"getstarted\", \"Setup questions\", \"Setup questions\"]", settingsRow.includes('["getstarted", "Setup questions", "Setup questions"]'));
  const menu = (adminJs.match(/\["settings", "Global settings"\], \["getstarted", "Setup questions"\]/) || [])[0];
  ok("…right after Global settings, in the menu's order", !!menu && /\["settings", "Global settings", "Global settings"\], \["getstarted", "Setup questions", "Setup questions"\], \["vendors"/.test(settingsRow));

  ok("no page errors in jsdom (" + errors.slice(0, 3).join(" | ") + ")", errors.length === 0);
  finished = true;
  dom.window.close();
  process.exit();
})();
