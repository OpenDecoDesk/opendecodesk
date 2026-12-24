process.env.TZ = "America/Chicago";
const { makeAuth, prelude, strip, read, request, answer } = require("./testlib/auth-harness");
const { ok } = require("./testlib/check");

// Service keys set from the app (Get started, phase 11): functions/_lib/serviceKeys.js with the Cloudflare steps it uses
// (cloudflareSetup.js), and the orders.js actions getServiceKeysStatus, saveServiceKey and removeServiceKey behind the
// real sign-in code (testlib/auth-harness.js, sql.js).
// No outside service is ever called: Stripe, Shippo, Resend, Turnstile's check and Cloudflare are all one stand-in
// (`world`), and every key, account and domain is invented. Nothing here depends on a date.

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

// ---- Invented keys (none looks like a real one) ----
const S_TEST = "sk_test_key_for_stub_0001";        // Example Club's test key
const S_TEST_SAME = "sk_test_other_key_same_acct_02"; // another test key of the same account
const S_LIVE = "sk_live_key_for_stub_0003";        // the same account, live
const S_OTHER = "sk_test_key_other_account_04";    // a different account (Example School District), test
const S_RESTRICTED = "rk_test_key_for_stub_0005";  // can't read the account
const S_BAD = "sk_test_key_never_valid_0006";      // Stripe refuses it
const SH_TEST = "shippo_test_key_for_stub_01", SH_LIVE = "shippo_live_key_for_stub_02", SH_BAD = "shippo_test_key_never_valid";
const RE_FULL = "re_key_for_stub_01", RE_SEND = "re_send_only_stub_02", RE_BAD = "re_key_never_valid_03";
const TS_SITE = "0x4AAAstubsitekey", TS_SECRET = "0x4AAAstubsecretkey01", TS_WRONG = "0x4AAAstubwrongsecret";
const CF_TOKEN = "cf-token-for-stub-00000001", CF_NEW = "cf-token-for-stub-00000002", CF_DEAD = "cf-token-for-stub-00000009";
const WD_HOST = "opendecodesk.exampleclub.workers.dev";
const ROOT = "example.com", ADMIN_HOST = "admin." + ROOT, HOOK_URL = "https://admin.example.com/api/stripe-webhook";

// ---- The stand-in for every outside service ----
function world() {
  const st = { calls: [], secrets: {}, puts: [], dels: [], hooks: [], hookSeq: 0, fail: [], plain: [], buckets: new Set(), widgets: [], widgetSeq: 0,
    hang: null, boom: null, resendDomains: [], customDomain: false, noTurnstile: false, r2Off: false, managedFail: false, noSecret: false, pageSize: 100,
    cfTokens: new Set([CF_TOKEN, CF_NEW]), inactive: new Set([CF_DEAD]) };
  const j = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (body === undefined) throw new SyntaxError("Unexpected end of JSON input"); return body; } });
  const ACCTS = {
    [S_TEST]: { id: "acct_one", settings: { dashboard: { display_name: "Example Club" } } },
    [S_TEST_SAME]: { id: "acct_one", settings: { dashboard: { display_name: "Example Club" } } },
    [S_LIVE]: { id: "acct_one", settings: { dashboard: { display_name: "Example Club" } } },
    [S_OTHER]: { id: "acct_two", business_profile: { name: "Example School District" } },
  };
  st.fetch = async (url, init = {}) => {
    const u = new URL(url), m = String(init.method || "GET").toUpperCase(), h = init.headers || {};
    const auth = String(h.Authorization || h.authorization || ""), raw = typeof init.body === "string" ? init.body : "";
    st.calls.push({ m, host: u.host, path: u.pathname, search: u.search, auth, body: raw });
    const sig = m + " " + u.host + u.pathname;
    if (st.hang && st.hang.test(sig)) return new Promise(() => {});
    if (st.boom && st.boom.test(sig)) throw new Error("socket hang up");
    for (const [re, status, body] of st.fail) if (re.test(sig)) return j(status, body);
    if (u.host === "api.stripe.com") {
      const key = auth.replace(/^Bearer /, ""), acct = ACCTS[key];
      if (u.pathname === "/v1/account") {
        if (key === S_RESTRICTED) return j(403, { error: { message: "The provided key does not have access to account" } });
        return acct ? j(200, acct) : j(401, { error: { message: "Invalid API Key provided: " + key } });
      }
      if (!acct) return j(401, { error: { message: "Invalid API Key provided: " + key } });
      const p = new URLSearchParams(raw);
      if (u.pathname === "/v1/webhook_endpoints" && m === "GET") {
        const after = u.searchParams.get("starting_after"), start = after ? st.hooks.findIndex(x => x.id === after) + 1 : 0;
        return j(200, { data: st.hooks.slice(start, start + st.pageSize).map(x => ({ id: x.id, url: x.url })), has_more: start + st.pageSize < st.hooks.length });
      }
      if (u.pathname === "/v1/webhook_endpoints" && m === "POST") {
        const id = "we_made" + (++st.hookSeq);
        st.hooks.push({ id, url: p.get("url"), events: p.getAll("enabled_events[]"), description: p.get("description"), meta: p.get("metadata[app]") });
        return j(200, { id, secret: st.noSecret ? "" : "whsec_stub_" + st.hookSeq });
      }
      const mm = /^\/v1\/webhook_endpoints\/(\w+)$/.exec(u.pathname);
      const hk = mm && st.hooks.find(x => x.id === mm[1]);
      if (mm && m === "POST") { if (!hk) return j(404, { error: { message: "No such webhook endpoint" } }); hk.events = p.getAll("enabled_events[]"); hk.disabled = p.get("disabled"); return j(200, { id: hk.id }); }
      if (mm && m === "DELETE") { if (!hk) return j(404, { error: { message: "No such webhook endpoint" } }); st.hooks = st.hooks.filter(x => x !== hk); return j(200, { id: hk.id, deleted: true }); }
      return j(404, { error: { message: "no stand-in" } });
    }
    if (u.host === "api.goshippo.com") {
      const key = auth.replace(/^ShippoToken /, "");
      return [SH_TEST, SH_LIVE].includes(key) ? j(200, { results: [] }) : j(401, { detail: "Invalid token." });
    }
    if (u.host === "api.resend.com") {
      const key = auth.replace(/^Bearer /, "");
      if (key === RE_FULL) return j(200, { data: st.resendDomains });
      if (key === RE_SEND) return j(401, { name: "restricted_api_key", message: "This API key is restricted to only send emails" });
      return j(401, { name: "validation_error", message: "API key is invalid" });
    }
    if (u.host === "challenges.cloudflare.com") {
      const p = new URLSearchParams(raw);
      return p.get("secret") === TS_SECRET || /^0x4AAAmadesecret/.test(p.get("secret")) ? j(200, { success: false, "error-codes": ["invalid-input-response"] })
        : j(200, { success: false, "error-codes": ["invalid-input-secret"] });
    }
    if (u.host === "api.cloudflare.com") {
      const tok = auth.replace(/^Bearer /, "");
      const p = u.pathname.replace(/^\/client\/v4/, ""), b = raw ? JSON.parse(raw) : null;
      if (p === "/user/tokens/verify") return st.inactive.has(tok) ? j(200, { success: true, result: { status: "disabled" } })
        : st.cfTokens.has(tok) ? j(200, { success: true, result: { status: "active" } }) : j(401, { success: false, errors: [{ code: 1000, message: "Invalid API Token" }] });
      if (!st.cfTokens.has(tok)) return j(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
      let x;
      if (p === "/accounts") return j(200, { success: true, result: [{ id: "acct-0" }, { id: "acct-1" }] });
      if ((x = /^\/accounts\/([\w-]+)\/workers\/subdomain$/.exec(p))) return j(200, { success: true, result: { subdomain: x[1] === "acct-1" ? "exampleclub" : "someoneelse" } });
      if ((x = /^\/accounts\/([\w-]+)\/workers\/domains$/.exec(p))) return j(200, { success: true,
        result: st.customDomain && x[1] === "acct-1" ? [{ hostname: u.searchParams.get("hostname"), service: "opendecodesk", zone_id: "zone-1" }] : [] });
      const WK = "/accounts/acct-1/workers/scripts/opendecodesk";
      if (p === WK + "/settings") return j(200, { success: true, result: { bindings: st.plain.map(n => ({ type: "plain_text", name: n })).concat([{ type: "secret_text", name: "SIGNING_SECRET" }]) } });
      if (p === WK + "/secrets" && m === "PUT") { st.secrets[b.name] = b.text; st.puts.push(b.name); return j(200, { success: true, result: { name: b.name, type: b.type } }); }
      if ((x = /^\/accounts\/acct-1\/workers\/scripts\/opendecodesk\/secrets\/([A-Z0-9_]+)$/.exec(p)) && m === "DELETE") {
        if (!(x[1] in st.secrets)) return j(404, { success: false, errors: [{ code: 10056, message: "secret not found" }] });
        delete st.secrets[x[1]]; st.dels.push(x[1]); return j(200, { success: true, result: null });
      }
      if (p === "/accounts/acct-1/r2/buckets" && m === "POST") {
        if (st.r2Off) return j(403, { success: false, errors: [{ code: 10042, message: "Please enable R2 through the Cloudflare Dashboard." }] });
        if (st.buckets.has(b.name)) return j(409, { success: false, errors: [{ code: 10004, message: "The bucket you tried to create already exists, and you own it." }] });
        st.buckets.add(b.name); return j(200, { success: true, result: { name: b.name } });
      }
      if (/^\/accounts\/acct-1\/r2\/buckets\/[\w-]+\/domains\/managed$/.test(p) && m === "PUT")
        return st.managedFail ? j(400, { success: false, errors: [{ message: "bucket not ready" }] }) : j(200, { success: true, result: { domain: "pub-stub0001.r2.dev", enabled: b.enabled } });
      const WG = "/accounts/acct-1/challenges/widgets";
      if (p.startsWith(WG) && st.noTurnstile) return j(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
      if (p === WG && m === "GET") return j(200, { success: true, result: st.widgets.map(w => ({ sitekey: w.sitekey, name: w.name, domains: w.domains })) });
      if (p === WG && m === "POST") {
        const n = ++st.widgetSeq, w = { sitekey: "0x4AAAmadesitekey" + n, secret: "0x4AAAmadesecret" + n, name: b.name, domains: b.domains, mode: b.mode };
        st.widgets.push(w); return j(200, { success: true, result: w });
      }
      if ((x = /^\/accounts\/acct-1\/challenges\/widgets\/([\w-]+)$/.exec(p))) { const w = st.widgets.find(v => v.sitekey === x[1]); return w ? j(200, { success: true, result: w }) : j(404, { success: false, errors: [{ message: "no widget" }] }); }
      return j(404, { success: false, errors: [{ message: "no stand-in " + m + " " + p }] });
    }
    throw new Error("unexpected outside call: " + url);
  };
  st.hosts = () => [...new Set(st.calls.map(c => c.host))].sort().join(",");
  st.reset = () => { Object.assign(st, { calls: [], secrets: {}, puts: [], dels: [], hooks: [], fail: [], plain: [], buckets: new Set(), widgets: [], hang: null, boom: null,
    resendDomains: [], customDomain: false, noTurnstile: false, r2Off: false, managedFail: false, noSecret: false, pageSize: 100 }); };
  return st;
}

const W = world();
global.fetch = async (url) => { throw new Error("a real outside call was tried: " + url); };   // the actions read the global fetch; set per section
const L = new Function(
  "const ensureWorkerHostname = async () => ({ steps: [] });\n" + strip(read("functions/_lib/cloudflareSetup.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) +
  "\nreturn { skLast4, stripeKeyMode, shippoKeyMode, checkStripeKey, ensureStripeWebhook, checkShippoKey, checkResendKey, checkTurnstileKeys, serviceKeysStatus," +
  " saveServiceKeyValue, removeServiceKeyValue, SERVICE_KEY_SERVICES, STRIPE_EVENTS_NEEDED, SERVICE_KEY_SECRETS, TOKEN_PERMISSIONS, cloudflareTokenLink, R2_BUCKET_NAMES };")();
const io = { fetch: W.fetch };
const fails = async (p) => { try { await p; return null; } catch (e) { return e; } };
const code = (e) => e && e.userFacing ? e.code : "(" + (e ? e.message : "no error") + ")";
const CF_ENV = () => ({ CF_API_TOKEN: CF_TOKEN, CF_ACCOUNT_ID: "acct-1", CF_WORKER_NAME: "opendecodesk" });
const REQ = (service, extra) => Object.assign({ service, hostname: ADMIN_HOST, rootDomain: ROOT, adminHost: ADMIN_HOST }, extra || {});

(async () => {
  console.log("=== The basics ===");
  ok("the services are Stripe, Shippo, Resend, Turnstile, R2, the mailbox key and Cloudflare",
    L.SERVICE_KEY_SERVICES.join() === "stripe,shippo,resend,turnstile,r2,mailboxKey,cloudflare");
  ok("Stripe's webhook asks for the nine events the site reads", L.STRIPE_EVENTS_NEEDED.length === 9 &&
    ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "charge.refunded", "charge.dispute.created", "charge.dispute.closed", "payout.paid", "payout.failed", "refund.failed"].every(e => L.STRIPE_EVENTS_NEEDED.includes(e)));
  ok("the last 4 characters are shown only for a value of 12 or more", L.skLast4(S_TEST) === "0001" && L.skLast4("short-value") === "" && L.skLast4(null) === "" && L.skLast4("  abcdefghijkl  ") === "ijkl");
  ok("a Stripe key's mode comes from its start (sk and rk, test and live, else none)", L.stripeKeyMode(S_TEST) === "test" && L.stripeKeyMode(S_LIVE) === "live" &&
    L.stripeKeyMode(S_RESTRICTED) === "test" && L.stripeKeyMode("rk_live_x") === "live" && L.stripeKeyMode("pk_test_x") === "" && L.stripeKeyMode("") === "");
  ok("a Shippo key's mode comes from its start", L.shippoKeyMode(SH_TEST) === "test" && L.shippoKeyMode(SH_LIVE) === "live" && L.shippoKeyMode("shippo_other") === "");
  ok("the Cloudflare key link asks for the Turnstile permission too", L.TOKEN_PERMISSIONS.some(p => p.key === "challenge_widgets" && p.type === "edit") &&
    decodeURIComponent(L.cloudflareTokenLink()).includes('"challenge_widgets"'));

  console.log("\n=== Stripe: the key is checked first ===");
  W.reset();
  let e = await fails(L.checkStripeKey("  ", io));
  ok("an empty key is asked for, and Stripe isn't called", code(e) === "missing" && /Paste the Stripe secret key/.test(e.message) && W.calls.length === 0);
  e = await fails(L.checkStripeKey("pk_test_key_for_stub_0004", io));
  ok("a publishable key is refused with what to paste instead (sk_)", code(e) === "publishable" && /publishable key/.test(e.message) && /starts sk_/.test(e.message) && W.calls.length === 0);
  e = await fails(L.checkStripeKey("whsec_pasted_by_mistake", io));
  ok("a webhook signing secret is refused: the webhook is made for you", code(e) === "wrong_kind" && /webhook signing secret/.test(e.message) && /made for you/.test(e.message));
  e = await fails(L.checkStripeKey("sk_test_short", io));
  ok("a key too short to be one is refused", code(e) === "wrong_kind" && /starts sk_test_ or sk_live_/.test(e.message));
  e = await fails(L.checkStripeKey("xk_test_key_for_stub_0001", io));
  ok("a key with another start is refused", code(e) === "wrong_kind" && W.calls.length === 0);
  e = await fails(L.checkStripeKey(S_BAD, io));
  ok("a key Stripe refuses (401) says to copy it again", code(e) === "refused" && /isn't valid/.test(e.message));
  ok("…the key was sent to GET /v1/account as a Bearer key", W.calls.length === 1 && W.calls[0].path === "/v1/account" && W.calls[0].m === "GET" && W.calls[0].auth === "Bearer " + S_BAD);
  e = await fails(L.checkStripeKey(S_RESTRICTED, io));
  ok("a restricted key that can't read the account (403) asks for the standard secret key", code(e) === "restricted" && /standard secret key/.test(e.message));
  W.fail = [[/api\.stripe\.com\/v1\/account$/, 500, { error: { message: "Something broke for " + S_TEST + " and whsec_abcdefabcdef" } }]];
  e = await fails(L.checkStripeKey(S_TEST, io));
  ok("another Stripe error is said, with the key taken out of Stripe's message", code(e) === "stripe_error" && /Stripe answered with an error: Something broke for …/.test(e.message) &&
    !e.message.includes(S_TEST) && !e.message.includes("whsec_abc"));
  W.fail = [[/api\.stripe\.com\/v1\/account$/, 502, "not json"]];
  e = await fails(L.checkStripeKey(S_TEST, io));
  ok("…and an error with no message of its own says its HTTP status", code(e) === "stripe_error" && /HTTP 502/.test(e.message));
  W.fail = [];
  let c = await L.checkStripeKey(S_TEST, io);
  ok("a good test key → test mode, the account and its dashboard name", c.mode === "test" && c.accountId === "acct_one" && c.accountName === "Example Club");
  c = await L.checkStripeKey(S_LIVE, io);
  ok("live keys are accepted (live mode)", c.mode === "live" && c.accountId === "acct_one");
  c = await L.checkStripeKey(S_OTHER, io);
  ok("without a dashboard name, the business name is used", c.accountName === "Example School District" && c.accountId === "acct_two");
  e = await fails(L.checkStripeKey(S_TEST, { fetch: () => new Promise(() => {}), timeoutMs: 30 }));
  ok("Stripe not answering in time is a timeout that says to try again", code(e) === "timeout" && /Stripe didn't answer within/.test(e.message) && /Try again/.test(e.message));
  e = await fails(L.checkStripeKey(S_TEST, { fetch: async () => { throw new Error("getaddrinfo ENOTFOUND " + S_TEST); } }));
  ok("Stripe not reachable says so, without the network's own words", code(e) === "unreachable" && /Stripe couldn't be reached/.test(e.message) && !e.message.includes(S_TEST));
  e = await fails(L.checkStripeKey("sk_test_" + "a_".repeat(130), io));
  ok("a key over 255 characters isn't sent", code(e) === "wrong_kind" && W.calls.filter(x => x.auth.length > 270).length === 0);

  console.log("\n=== Stripe: the webhook, made or reused, never two ===");
  W.reset();
  e = await fails(L.ensureStripeWebhook(S_TEST, { url: "https://opendecodesk.exampleclub.workers.dev/somewhere", fetch: W.fetch }));
  ok("without the site's own webhook address it needs the domain, and Stripe isn't called", code(e) === "needs_domain" && W.calls.length === 0);
  e = await fails(L.ensureStripeWebhook(S_TEST, { fetch: W.fetch }));
  ok("…nor with no address at all", code(e) === "needs_domain");
  W.hooks = [{ id: "we_other", url: "https://elsewhere.example.net/api/stripe-webhook" }];
  let canKeepAsked = 0;
  let h = await L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, canKeep: async () => { canKeepAsked++; return true; }, fetch: W.fetch });
  ok("none for this address: one is created, with its signing secret", h.status === "created" && /^whsec_stub_/.test(h.secret) && h.id === "we_made1");
  ok("…for the site's address, with the eight events, named for the app", W.hooks.length === 2 && W.hooks[1].url === HOOK_URL &&
    W.hooks[1].events.join() === L.STRIPE_EVENTS_NEEDED.join() && W.hooks[1].description === "OpenDecoDesk" && W.hooks[1].meta === "opendecodesk");
  ok("…another address's endpoint is left alone, and nobody was asked whether the secret fits (nothing to keep)", W.hooks[0].id === "we_other" && canKeepAsked === 0);
  W.calls = [];
  W.hooks[1].url = HOOK_URL + "/";
  h = await L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, canKeep: async () => false, fetch: W.fetch });
  ok("one there (its address with a trailing /) but its secret isn't known: deleted and made again (replaced), still one for the address",
    h.status === "replaced" && W.hooks.filter(x => x.url.replace(/\/$/, "") === HOOK_URL).length === 1 && !W.hooks.some(x => x.id === "we_made1") && /^whsec_stub_/.test(h.secret));
  ok("…the old one is deleted before the new one is made", W.calls.map(x => x.m + " " + x.path).join() === "GET /v1/webhook_endpoints,DELETE /v1/webhook_endpoints/we_made1,POST /v1/webhook_endpoints");
  W.calls = [];
  const before = W.hooks.map(x => x.id).join();
  W.hooks.find(x => x.url === HOOK_URL).events = ["charge.refunded"];
  h = await L.ensureStripeWebhook(S_TEST, { url: "https://ADMIN.example.com/api/stripe-webhook", canKeep: async () => true, fetch: W.fetch });
  ok("one there whose secret the site has: reused, no secret sent back, nothing made (the address matched whatever its case)",
    h.status === "reused" && h.secret === "" && W.hooks.map(x => x.id).join() === before && !W.calls.some(x => x.m === "POST" && x.path === "/v1/webhook_endpoints"));
  ok("…its eight events set again, and it is switched on", W.hooks.find(x => x.id === h.id).events.join() === L.STRIPE_EVENTS_NEEDED.join() && W.hooks.find(x => x.id === h.id).disabled === "false");
  W.hooks.push({ id: "we_dup", url: HOOK_URL });
  h = await L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, canKeep: async () => true, fetch: W.fetch });
  ok("two for the address and reused: the first is kept, the extra deleted (never two)", h.status === "reused" && W.hooks.filter(x => x.url === HOOK_URL).length === 1 && !W.hooks.some(x => x.id === "we_dup"));
  W.hooks.push({ id: "we_dup2", url: HOOK_URL });
  h = await L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, fetch: W.fetch });
  ok("two and no way to know the secret: both deleted, one made", h.status === "replaced" && W.hooks.filter(x => x.url === HOOK_URL).length === 1 && W.hooks.find(x => x.url === HOOK_URL).id === h.id);
  // Paging: the site's endpoint on the second page.
  W.reset(); W.pageSize = 2;
  W.hooks = [{ id: "we_a", url: "https://a.example.net/api/stripe-webhook" }, { id: "we_b", url: "https://b.example.net/api/stripe-webhook" }, { id: "we_site", url: HOOK_URL }];
  h = await L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, canKeep: async () => true, fetch: W.fetch });
  ok("an endpoint on Stripe's second page is found (starting_after the last of the first)", h.status === "reused" && h.id === "we_site" &&
    W.calls.some(x => x.search.includes("starting_after=we_b")) && W.hooks.length === 3);
  W.reset();
  e = await fails(L.ensureStripeWebhook(S_BAD, { url: HOOK_URL, fetch: W.fetch }));
  ok("a key that can't list webhooks asks for the standard secret key", code(e) === "restricted" && /can't see its webhooks/.test(e.message));
  W.fail = [[/GET api\.stripe\.com\/v1\/webhook_endpoints$/, 500, { error: { message: "list broke" } }]];
  e = await fails(L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, fetch: W.fetch }));
  ok("Stripe failing to list them is said", code(e) === "stripe_error" && /Your Stripe webhooks couldn't be listed: list broke/.test(e.message));
  W.reset(); W.noSecret = true;
  e = await fails(L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, fetch: W.fetch }));
  ok("a webhook made without its signing secret is an error (try again)", code(e) === "stripe_error" && /didn't send its signing secret/.test(e.message));
  W.reset(); W.fail = [[/POST api\.stripe\.com\/v1\/webhook_endpoints$/, 400, { error: { message: "url invalid" } }]];
  e = await fails(L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, fetch: W.fetch }));
  ok("Stripe refusing to make it is said", code(e) === "stripe_error" && /The Stripe webhook couldn't be made: url invalid/.test(e.message));
  W.reset(); W.hooks = [{ id: "we_site", url: HOOK_URL }];
  W.fail = [[/DELETE api\.stripe\.com/, 500, { error: { message: "delete broke" } }]];
  e = await fails(L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, fetch: W.fetch }));
  ok("the old one failing to delete stops before a second is made", code(e) === "stripe_error" && /Your old Stripe webhook couldn't be replaced/.test(e.message) && W.hooks.length === 1);
  W.fail = [[/DELETE api\.stripe\.com/, 404, { error: { message: "gone already" } }]];
  h = await L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, fetch: W.fetch });
  ok("…but one already gone (404) is fine: a new one is made", h.status === "replaced");
  W.reset(); W.hooks = [{ id: "we_site", url: HOOK_URL }];
  W.fail = [[/POST api\.stripe\.com\/v1\/webhook_endpoints\/we_site$/, 500, { error: { message: "update broke" } }]];
  e = await fails(L.ensureStripeWebhook(S_TEST, { url: HOOK_URL, canKeep: async () => true, fetch: W.fetch }));
  ok("Stripe refusing to update the kept one is said", code(e) === "stripe_error" && /Your Stripe webhook couldn't be updated: update broke/.test(e.message));

  console.log("\n=== Shippo ===");
  W.reset();
  e = await fails(L.checkShippoKey("", io));
  ok("an empty key is asked for", code(e) === "missing" && /Paste the Shippo key/.test(e.message));
  e = await fails(L.checkShippoKey("shippo_tst_key_for_stub_01", io));
  ok("a key with another start is refused before Shippo is called", code(e) === "wrong_kind" && /shippo_test_ or shippo_live_/.test(e.message) && W.calls.length === 0);
  e = await fails(L.checkShippoKey("shippo_test_x", io));
  ok("…and one too short", code(e) === "wrong_kind");
  e = await fails(L.checkShippoKey(SH_BAD, io));
  ok("a key Shippo refuses says to copy it again", code(e) === "refused" && /Shippo says this key isn't valid/.test(e.message));
  ok("…it was sent as a ShippoToken to one saved address", W.calls[0].host === "api.goshippo.com" && W.calls[0].auth === "ShippoToken " + SH_BAD && W.calls[0].search === "?results=1");
  ok("a test key → test mode", (await L.checkShippoKey(SH_TEST, io)).mode === "test");
  ok("a live key → live mode", (await L.checkShippoKey(SH_LIVE, io)).mode === "live");
  W.fail = [[/goshippo/, 503, { detail: "down for " + SH_TEST }]];
  e = await fails(L.checkShippoKey(SH_TEST, io));
  ok("another Shippo error is said, the key taken out", code(e) === "shippo_error" && /Shippo answered with an error: down for …/.test(e.message) && !e.message.includes(SH_TEST));
  W.fail = [[/goshippo/, 500, {}]];
  e = await fails(L.checkShippoKey(SH_TEST, io));
  ok("…with its HTTP status when it says nothing", /HTTP 500/.test(e.message));
  W.fail = [[/goshippo/, 500, null]];
  e = await fails(L.checkShippoKey(SH_TEST, io));
  ok("…an error whose answer is JSON null is said plainly (not a crash)", code(e) === "shippo_error" && /Shippo answered with an error: HTTP 500/.test(e.message));
  W.fail = [[/goshippo/, 401, null]];
  ok("…a refusal with a null answer is still a refusal", code(await fails(L.checkShippoKey(SH_TEST, io))) === "refused");
  e = await fails(L.checkShippoKey(SH_TEST, { fetch: () => new Promise(() => {}), timeoutMs: 20 }));
  ok("Shippo not answering is a timeout", code(e) === "timeout" && /Shippo didn't answer/.test(e.message));

  console.log("\n=== Resend ===");
  W.reset();
  e = await fails(L.checkResendKey("", io));
  ok("an empty key is asked for", code(e) === "missing");
  e = await fails(L.checkResendKey("rx_key_for_stub_01", io));
  ok("a key not starting re_ is refused", code(e) === "wrong_kind" && /starts re_/.test(e.message) && W.calls.length === 0);
  W.resendDomains = [{ name: "Example.com", status: "verified" }, { name: "shop.example.org", status: "pending" }];
  c = await L.checkResendKey(RE_FULL, { from: "orders@example.com", fetch: W.fetch });
  ok("a valid key lists its domains, and which are verified", JSON.stringify(c.domains) === '[{"name":"example.com","verified":true},{"name":"shop.example.org","verified":false}]' && c.restricted === false);
  ok("…the sending address's domain is verified", c.fromVerified === true && W.calls[0].path === "/domains" && W.calls[0].auth === "Bearer " + RE_FULL);
  c = await L.checkResendKey(RE_FULL, { from: "orders@shop.example.org", fetch: W.fetch });
  ok("a sending address on a domain not verified yet → fromVerified false", c.fromVerified === false);
  c = await L.checkResendKey(RE_FULL, { fetch: W.fetch });
  ok("no sending address → fromVerified unknown", c.fromVerified === null);
  c = await L.checkResendKey(RE_SEND, { from: "orders@example.com", fetch: W.fetch });
  ok("a send-only key is accepted, with no domain list (it can't read one)", c.restricted === true && c.domains === null && c.fromVerified === null);
  e = await fails(L.checkResendKey(RE_BAD, io));
  ok("a key Resend refuses says to copy it again", code(e) === "refused" && /Resend says this key isn't valid/.test(e.message));
  W.fail = [[/resend/, 400, { message: "bad" }]];
  ok("…a 400 is a refusal too", code(await fails(L.checkResendKey(RE_FULL, io))) === "refused");
  W.fail = [[/resend/, 403, { message: "forbidden" }]];
  ok("…and a 403", code(await fails(L.checkResendKey(RE_FULL, io))) === "refused");
  W.fail = [[/resend/, 500, { message: "internal for " + RE_FULL }]];
  e = await fails(L.checkResendKey(RE_FULL, io));
  ok("another Resend error is said, the key taken out", code(e) === "resend_error" && /Resend answered with an error: internal for …/.test(e.message) && !e.message.includes(RE_FULL));
  W.fail = [[/resend/, 502, undefined]];
  e = await fails(L.checkResendKey(RE_FULL, io));
  ok("…with its HTTP status when there is no answer to read", code(e) === "resend_error" && /HTTP 502/.test(e.message));
  W.fail = [[/resend/, 401, null]];
  e = await fails(L.checkResendKey(RE_FULL, io));
  ok("a refusal whose answer is JSON null is a refusal (not a crash)", code(e) === "refused" && /Resend says this key isn't valid/.test(e.message));
  W.fail = [[/resend/, 500, null]];
  e = await fails(L.checkResendKey(RE_FULL, io));
  ok("…an error with a null answer gives its HTTP status", code(e) === "resend_error" && /HTTP 500/.test(e.message));
  for (const body of [null, "ok", [1], { data: "x" }]) {
    W.fail = [[/resend/, 200, body]];
    e = await fails(L.checkResendKey(RE_FULL, io));
    ok("…an OK whose answer isn't a domain list (" + JSON.stringify(body) + ") is said plainly", code(e) === "resend_error" && /^Resend's answer couldn't be read\. Try again in a minute\.$/.test(e.message));
  }
  W.fail = [];

  console.log("\n=== Turnstile, pasted keys ===");
  W.reset();
  e = await fails(L.checkTurnstileKeys(TS_SITE, "", io));
  ok("both keys are needed", code(e) === "missing" && /Paste both keys/.test(e.message));
  e = await fails(L.checkTurnstileKeys("ab", TS_SECRET, io));
  ok("keys that don't look like Turnstile's are refused", code(e) === "wrong_kind" && /don't look like Turnstile keys/.test(e.message));
  e = await fails(L.checkTurnstileKeys(TS_SECRET, TS_SECRET, io));
  ok("the same key in both boxes is refused", code(e) === "wrong_kind" && /are the same/.test(e.message) && W.calls.length === 0);
  e = await fails(L.checkTurnstileKeys(TS_SITE, TS_WRONG, io));
  ok("a secret Cloudflare refuses (invalid-input-secret) is said", code(e) === "refused" && /secret key isn't valid/.test(e.message));
  ok("…checked at Turnstile's siteverify with a made-up answer", W.calls[0].host === "challenges.cloudflare.com" && W.calls[0].path === "/turnstile/v0/siteverify" &&
    new URLSearchParams(W.calls[0].body).get("response") === "opendecodesk-key-check");
  ok("a good secret (only the made-up answer refused) passes", (await L.checkTurnstileKeys(TS_SITE, TS_SECRET, io)).ok === true);
  W.fail = [[/challenges/, 200, { "error-codes": ["missing-input-secret"] }]];
  ok("a missing-secret answer is a refusal too", code(await fails(L.checkTurnstileKeys(TS_SITE, TS_SECRET, io))) === "refused");
  W.fail = [[/challenges/, 500, {}]];
  e = await fails(L.checkTurnstileKeys(TS_SITE, TS_SECRET, io));
  ok("Turnstile failing with no codes is an error to try again", code(e) === "turnstile_error" && /HTTP 500/.test(e.message));

  console.log("\n=== What each service has (serviceKeysStatus) ===");
  let s = L.serviceKeysStatus({}, { hostname: ADMIN_HOST, rootDomain: "" }).services;
  ok("nothing set: every service needs Cloudflare first (Cloudflare itself needs nothing)", Object.keys(s).join() === L.SERVICE_KEY_SERVICES.join() &&
    L.SERVICE_KEY_SERVICES.every(k => s[k].set === false && s[k].ready === false && s[k].needs === (k === "cloudflare" ? "" : "cloudflare")));
  s = L.serviceKeysStatus(Object.assign(CF_ENV(), { CF_WORKER_NAME: "" }), { hostname: ADMIN_HOST, rootDomain: ROOT }).services;
  ok("the Cloudflare key without the Worker's name, away from workers.dev, isn't ready", s.cloudflare.set === true && s.cloudflare.ready === false && s.shippo.needs === "cloudflare");
  s = L.serviceKeysStatus(Object.assign(CF_ENV(), { CF_WORKER_NAME: "" }), { hostname: WD_HOST, rootDomain: "" }).services;
  ok("on the workers.dev address the Worker's name comes from it; without a domain only Stripe needs one", s.cloudflare.ready === true && s.stripe.needs === "domain" &&
    s.turnstile.needs === "" && s.shippo.needs === "");
  const full = Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_LIVE, STRIPE_WEBHOOK_SECRET: "whsec_stub_9", SHIPPO_API_KEY: SH_TEST, RESEND_API_KEY: RE_FULL,
    TURNSTILE_SITE_KEY: TS_SITE, TURNSTILE_SECRET_KEY: TS_SECRET, IMAGES: {}, RECEIPTS: {}, DESIGNS: {}, R2_PUBLIC_BASE: "https://pub-stub0001.r2.dev", VENDOR_CREDENTIALS_KEY: "ab".repeat(32) });
  const st = L.serviceKeysStatus(full, { hostname: ADMIN_HOST, rootDomain: ROOT });
  s = st.services;
  ok("everything set and ready, with Stripe live and Shippo test", L.SERVICE_KEY_SERVICES.every(k => s[k].set && s[k].ready && s[k].needs === "") && s.stripe.mode === "live" && s.shippo.mode === "test");
  ok("…the last 4 of Stripe, Shippo, Resend, the Turnstile site key and the Cloudflare key; none for storage or the mailbox key",
    s.stripe.last4 === "0003" && s.shippo.last4 === "b_01" && s.resend.last4 === "b_01" && s.turnstile.last4 === "ekey" && s.cloudflare.last4 === "0001" && s.r2.last4 === "" && s.mailboxKey.last4 === "");
  ok("…and never a key", ![S_LIVE, "whsec_stub_9", SH_TEST, RE_FULL, TS_SITE, TS_SECRET, CF_TOKEN, "ab".repeat(32)].some(k => JSON.stringify(st).includes(k)));
  ok("…with the link to make the Cloudflare key", st.tokenLink === L.cloudflareTokenLink());
  s = L.serviceKeysStatus(Object.assign({}, full, { STRIPE_WEBHOOK_SECRET: "", TURNSTILE_SITE_KEY: "", DESIGNS: null, R2_PUBLIC_BASE: "", VENDOR_CREDENTIALS_KEY: "too-short" }), { hostname: ADMIN_HOST, rootDomain: ROOT }).services;
  ok("Stripe without its signing secret is set but not ready", s.stripe.set && !s.stripe.ready);
  ok("Turnstile with one key of two is set but not ready", s.turnstile.set && !s.turnstile.ready);
  ok("storage with a bucket missing is set but not ready", s.r2.set && !s.r2.ready);
  ok("a mailbox key under 16 characters isn't ready", s.mailboxKey.set && !s.mailboxKey.ready);
  s = L.serviceKeysStatus(Object.assign({}, full, { R2_PUBLIC_BASE: "" }), { hostname: ADMIN_HOST, rootDomain: ROOT }).services;
  ok("all three buckets bound but no pictures address: not ready", s.r2.set && !s.r2.ready);
  ok("no env at all still answers", L.serviceKeysStatus(undefined, {}).services.stripe.set === false);

  console.log("\n=== Saving: what every service shares ===");
  W.reset();
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("paypal", { key: "x" }), io));
  ok("an unknown service is refused", code(e) === "unknown_service" && W.calls.length === 0);
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("shippo", { key: "shippo_test_" + "a".repeat(500) }), io));
  ok("a value over 500 characters is refused before anything is called", code(e) === "wrong_kind" && /too long/.test(e.message) && W.calls.length === 0);
  for (const svc of ["stripe", "shippo", "resend", "turnstile", "r2", "mailboxKey"]) {
    e = await fails(L.saveServiceKeyValue({}, REQ(svc, { key: svc === "stripe" ? S_TEST : SH_TEST }), io));
    ok(svc + " without the Cloudflare key: connect Cloudflare first, nothing called", code(e) === "needs_cloudflare" && /Connect your Cloudflare account first/.test(e.message) && W.calls.length === 0);
  }
  W.plain = ["SHIPPO_API_KEY"];
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("shippo", { key: SH_TEST }), io));
  ok("a name the deploy settings set as plain text isn't overwritten (it says to use npm run setup)", code(e) === "plain_setting" && /wrangler\.toml/.test(e.message) && W.puts.length === 0);
  W.reset(); W.fail = [[/PUT api\.cloudflare\.com.*\/secrets$/, 500, { success: false, errors: [{ message: "worker busy" }] }]];
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("shippo", { key: SH_TEST }), io));
  ok("Cloudflare refusing the secret is said, with its reason", code(e) === "secret_failed" && /Couldn't save SHIPPO_API_KEY on this site's Worker: worker busy/.test(e.message) && !e.message.includes(SH_TEST));
  W.reset(); W.fail = [[/settings$/, 404, { success: false, errors: [{ message: "script not found" }] }]];
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("shippo", { key: SH_TEST }), io));
  ok("a Worker Cloudflare can't find is said", e && e.userFacing && /Couldn't find this site's Worker on Cloudflare: script not found/.test(e.message));
  W.reset();
  e = await fails(L.saveServiceKeyValue(Object.assign(CF_ENV(), { CF_API_TOKEN: CF_DEAD }), REQ("shippo", { key: SH_TEST }), io));
  ok("a Cloudflare key that no longer works says to make it again", e && e.userFacing && /Make the key again/.test(e.message));

  console.log("\n=== Saving Stripe ===");
  W.reset();
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("stripe", { key: S_TEST, adminHost: "", rootDomain: "" }), io));
  ok("without the domain Stripe is refused (needs_domain), and nothing is called", code(e) === "needs_domain" && /Connect your domain first/.test(e.message) && W.calls.length === 0);
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("stripe", { key: "pk_test_key_for_stub_0004" }), io));
  ok("a publishable key is refused, and no secret is written", code(e) === "publishable" && W.puts.length === 0);
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("stripe", { key: S_BAD }), io));
  ok("a refused key writes nothing and makes no webhook", code(e) === "refused" && W.puts.length === 0 && W.hooks.length === 0);
  W.reset();
  let r = await L.saveServiceKeyValue(CF_ENV(), REQ("stripe", { key: S_TEST }), io);
  ok("a first test key: the webhook is created, and both secrets saved, the signing secret first",
    r.webhook === "created" && r.names.join() === "STRIPE_WEBHOOK_SECRET,STRIPE_SECRET_KEY" && W.puts.join() === "STRIPE_WEBHOOK_SECRET,STRIPE_SECRET_KEY" &&
    W.secrets.STRIPE_SECRET_KEY === S_TEST && /^whsec_stub_/.test(W.secrets.STRIPE_WEBHOOK_SECRET));
  ok("…the webhook is at https://admin.<domain>/api/stripe-webhook", W.hooks.length === 1 && W.hooks[0].url === HOOK_URL);
  ok("…the answer: test mode, last 4, the account's name, and a note that no real money moves", r.service === "stripe" && r.mode === "test" && r.last4 === "0001" &&
    r.account === "Example Club" && r.notes.length === 1 && /test keys: no real money moves/.test(r.notes[0]) && r.remaining.length === 0);
  ok("…the secrets went to the Cloudflare secrets API of this Worker, with the Cloudflare key", W.calls.filter(x => x.m === "PUT").every(x =>
    x.host === "api.cloudflare.com" && x.path === "/client/v4/accounts/acct-1/workers/scripts/opendecodesk/secrets" && x.auth === "Bearer " + CF_TOKEN && JSON.parse(x.body).type === "secret_text"));
  ok("…and the answer holds no key and no signing secret", !JSON.stringify(r).includes(S_TEST) && !JSON.stringify(r).includes("whsec_"));
  const env1 = Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_TEST, STRIPE_WEBHOOK_SECRET: W.secrets.STRIPE_WEBHOOK_SECRET });
  const firstHook = W.hooks[0].id;
  W.puts = []; W.calls = [];
  r = await L.saveServiceKeyValue(env1, REQ("stripe", { key: S_TEST }), io);
  ok("the same key again: the webhook is reused, only the key saved (the signing secret kept)", r.webhook === "reused" && r.names.join() === "STRIPE_SECRET_KEY" && W.hooks.length === 1 && W.hooks[0].id === firstHook);
  W.puts = [];
  r = await L.saveServiceKeyValue(env1, REQ("stripe", { key: S_TEST_SAME }), io);
  ok("another key of the same account and mode: reused (the old key is checked for its account)", r.webhook === "reused" && W.hooks.length === 1 &&
    W.calls.some(x => x.path === "/v1/account" && x.auth === "Bearer " + S_TEST));
  W.puts = [];
  r = await L.saveServiceKeyValue(env1, REQ("stripe", { key: S_LIVE }), io);
  ok("switching to live keys: replaced (a test secret doesn't fit live), a new signing secret saved, still one endpoint",
    r.webhook === "replaced" && r.mode === "live" && r.notes.length === 0 && W.puts.join() === "STRIPE_WEBHOOK_SECRET,STRIPE_SECRET_KEY" && W.hooks.length === 1 && W.hooks[0].id !== firstHook);
  W.puts = [];
  r = await L.saveServiceKeyValue(env1, REQ("stripe", { key: S_OTHER }), io);
  ok("another account's key: replaced", r.webhook === "replaced" && W.hooks.length === 1 && r.account === "Example School District");
  r = await L.saveServiceKeyValue(Object.assign({}, env1, { STRIPE_WEBHOOK_SECRET: "" }), REQ("stripe", { key: S_TEST }), io);
  ok("the same key but no signing secret on the site: replaced", r.webhook === "replaced" && W.hooks.length === 1);
  r = await L.saveServiceKeyValue(Object.assign({}, env1, { STRIPE_SECRET_KEY: S_BAD }), REQ("stripe", { key: S_TEST }), io);
  ok("an old key Stripe no longer takes: replaced (its secret can't be trusted)", r.webhook === "replaced" && W.hooks.length === 1);
  W.reset(); W.fail = [[/PUT api\.cloudflare\.com.*\/secrets$/, 500, { success: false, errors: [{ message: "busy" }] }]];
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("stripe", { key: S_TEST }), io));
  ok("the signing secret failing to save stops before the key: card payments never start without it", code(e) === "secret_failed" && /STRIPE_WEBHOOK_SECRET/.test(e.message) && W.puts.length === 0);

  console.log("\n=== Saving Shippo and Resend ===");
  W.reset();
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("shippo", { key: SH_BAD }), io));
  ok("a refused Shippo key saves nothing", code(e) === "refused" && W.puts.length === 0);
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("shippo", { key: SH_TEST }), io);
  ok("a Shippo test key is saved as SHIPPO_API_KEY, with a note that its labels aren't real", r.names.join() === "SHIPPO_API_KEY" && W.secrets.SHIPPO_API_KEY === SH_TEST &&
    r.mode === "test" && r.last4 === "b_01" && /labels bought with it aren't real/.test(r.notes.join()));
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("shippo", { key: "  " + SH_LIVE + "  " }), io);
  ok("a live key (spaces trimmed) has no note", r.mode === "live" && r.notes.length === 0 && W.secrets.SHIPPO_API_KEY === SH_LIVE);
  W.reset();
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("resend", { key: RE_FULL, from: "not an address" }), io));
  ok("a sending address that isn't one is refused before Resend is called", code(e) === "bad_from" && /isn't an email address/.test(e.message) && W.calls.length === 0);
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("resend", { key: RE_FULL, from: "a@" + "b".repeat(200) + ".com" }), io));
  ok("…and one over 200 characters", code(e) === "bad_from");
  W.resendDomains = [{ name: "example.com", status: "verified" }];
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("resend", { key: RE_FULL, from: "Orders@Example.com" }), io);
  ok("a valid key with a verified sending domain: the key and EMAIL_FROM saved, nothing left to do", r.names.join() === "RESEND_API_KEY,EMAIL_FROM" &&
    W.secrets.EMAIL_FROM === "orders@example.com" && r.fromVerified === true && r.remaining.length === 0 && r.notes.length === 0 && r.domains.length === 1 && r.mode === "");
  W.puts = [];
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("resend", { key: RE_FULL }), io);
  ok("no sending address: only the key is saved", W.puts.join() === "RESEND_API_KEY" && r.fromVerified === null && r.remaining.length === 0);
  W.resendDomains = [{ name: "example.com", status: "pending" }];
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("resend", { key: RE_FULL, from: "orders@example.com" }), io);
  ok("the sending domain not verified yet: saved, and still to do says no email goes until it is", r.fromVerified === false && /isn't verified on Resend yet/.test(r.remaining.join()));
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("resend", { key: RE_FULL }), io);
  ok("no domain verified at all: still to do says to add one", /No domain is verified on Resend yet/.test(r.remaining.join()));
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("resend", { key: RE_SEND, from: "orders@example.com" }), io);
  ok("a send-only key: saved, with a note to check the domain on Resend", r.domains === null && /can only send/.test(r.notes.join()) && r.remaining.length === 0);
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("resend", { key: RE_BAD }), io));
  ok("a refused Resend key is refused", code(e) === "refused");

  console.log("\n=== Saving Turnstile ===");
  W.reset();
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", { key: "", rootDomain: "", adminHost: "" }), io));
  ok("no keys pasted and no domain: the widget can't be made (needs_domain), nothing called", code(e) === "needs_domain" && W.calls.length === 0);
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", { key: "" }), io);
  ok("with the domain and a key that may: the widget is created, managed, for the domain", r.widget === "created" && W.widgets.length === 1 &&
    W.widgets[0].name === "OpenDecoDesk" && W.widgets[0].domains.join() === ROOT && W.widgets[0].mode === "managed");
  ok("…both keys saved, the site key first, the answer showing the site key's last 4 only", r.names.join() === "TURNSTILE_SITE_KEY,TURNSTILE_SECRET_KEY" &&
    W.secrets.TURNSTILE_SITE_KEY === "0x4AAAmadesitekey1" && W.secrets.TURNSTILE_SECRET_KEY === "0x4AAAmadesecret1" && r.last4 === "key1" && !JSON.stringify(r).includes("madesecret"));
  W.puts = [];
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", {}), io);
  ok("again: the same widget is reused, none made", r.widget === "reused" && W.widgets.length === 1 && W.secrets.TURNSTILE_SITE_KEY === "0x4AAAmadesitekey1");
  W.widgets[0].domains = ["other.example.org"];
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", {}), io);
  ok("a widget of that name for another domain isn't taken: a new one is made", r.widget === "created" && W.widgets.length === 2);
  W.reset(); W.noTurnstile = true;
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", {}), io));
  ok("a Cloudflare key without the Turnstile permission: make the key again, or paste the two keys", code(e) === "turnstile_permission" && /paste its two keys/.test(e.message) && W.puts.length === 0);
  W.reset(); W.fail = [[/POST api\.cloudflare\.com.*challenges\/widgets$/, 403, { success: false, errors: [{ message: "no" }] }]];
  ok("…refused when making it too", code(await fails(L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", {}), io))) === "turnstile_permission");
  W.reset(); W.fail = [[/GET api\.cloudflare\.com.*challenges\/widgets$/, 500, { success: false, errors: [{ message: "list down" }] }]];
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", {}), io));
  ok("listing widgets failing otherwise is said", code(e) === "turnstile_failed" && /list down/.test(e.message));
  W.reset(); W.fail = [[/POST api\.cloudflare\.com.*challenges\/widgets$/, 200, { success: true, result: { sitekey: "0x4AAAx" } }]];
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", {}), io));
  ok("a widget made without its keys is an error, nothing saved", code(e) === "turnstile_failed" && W.puts.length === 0);
  W.reset();
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", { key: TS_SECRET, siteKey: TS_SITE, rootDomain: "", adminHost: "" }), io);
  ok("pasted keys work without a domain: checked, then both saved (site key first), no widget made", r.widget === "pasted" && W.widgets.length === 0 &&
    W.puts.join() === "TURNSTILE_SITE_KEY,TURNSTILE_SECRET_KEY" && W.secrets.TURNSTILE_SECRET_KEY === TS_SECRET);
  W.puts = [];
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", { key: TS_WRONG, siteKey: TS_SITE }), io));
  ok("a pasted secret Cloudflare refuses saves nothing", code(e) === "refused" && W.puts.length === 0);
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("turnstile", { key: "", siteKey: TS_SITE }), io));
  ok("only the site key pasted asks for both", code(e) === "missing");

  console.log("\n=== Saving file storage (R2) ===");
  W.reset();
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("r2", {}), io);
  ok("the three buckets are made", r.buckets.map(b => b.binding + ":" + b.name + ":" + b.status).join() ===
    "IMAGES:opendecodesk-images:created,RECEIPTS:opendecodesk-receipts:created,DESIGNS:opendecodesk-designs:created" && W.buckets.size === 3);
  ok("…the pictures bucket gets its public address, saved as R2_PUBLIC_BASE", r.names.join() === "R2_PUBLIC_BASE" && W.secrets.R2_PUBLIC_BASE === "https://pub-stub0001.r2.dev" &&
    W.calls.some(x => x.m === "PUT" && /r2\/buckets\/opendecodesk-images\/domains\/managed$/.test(x.path)));
  ok("…and, none bound yet, still to do says to remove the # from the file storage lines (or run npm run setup)", r.bound.length === 0 && r.remaining.length === 1 &&
    /Remove the # and the space after it from the start of every line between them: the three \[\[r2_buckets\]\] lines/.test(r.remaining[0]) && /npm run setup/.test(r.remaining[0]) && r.last4 === "" && r.mode === "");
  W.calls = []; W.puts = [];
  r = await L.saveServiceKeyValue(Object.assign(CF_ENV(), { IMAGES: {}, RECEIPTS: {}, DESIGNS: {}, R2_PUBLIC_BASE: "https://pub-stub0001.r2.dev" }), REQ("r2", {}), io);
  ok("again with the buckets there and bound: kept (existed), no public address asked for again, nothing left", r.buckets.every(b => b.status === "existed") &&
    r.bound.join() === "IMAGES,RECEIPTS,DESIGNS" && r.remaining.length === 0 && r.names.length === 0 && !W.calls.some(x => /managed/.test(x.path)) && W.puts.length === 0);
  r = await L.saveServiceKeyValue(Object.assign(CF_ENV(), { IMAGES: {}, R2_PUBLIC_BASE: "https://pub-stub0001.r2.dev" }), REQ("r2", {}), io);
  ok("one of three bound: the binding step is still to do", r.bound.join() === "IMAGES" && r.remaining.length === 1);
  W.reset(); W.managedFail = true;
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("r2", {}), io);
  ok("the public address failing: buckets made, and still to do says to give it one in Cloudflare", r.names.length === 0 &&
    /Couldn't give the pictures bucket a public address: bucket not ready/.test(r.remaining[0]) && /R2 → the bucket → Settings/.test(r.remaining[0]) && r.remaining.length === 2);
  W.reset(); W.plain = ["R2_PUBLIC_BASE"];
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("r2", {}), io);
  ok("R2_PUBLIC_BASE set as plain text in the deploy settings: the buckets are still made, and the refusal is still to do", r.buckets.length === 3 && r.names.length === 0 &&
    /wrangler\.toml/.test(r.remaining[0]));
  W.reset(); W.r2Off = true;
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("r2", {}), io));
  ok("R2 not switched on for the account says to switch it on", code(e) === "r2_off" && /isn't switched on/.test(e.message));
  W.reset(); W.fail = [[/r2\/buckets$/, 400, { success: false, errors: [{ message: "name taken by another account" }] }]];
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("r2", {}), io));
  ok("a bucket that can't be made says which", code(e) === "r2_failed" && /Couldn't make the bucket opendecodesk-images: name taken/.test(e.message));
  W.reset(); W.boom = /secrets$/;
  e = await fails(L.saveServiceKeyValue(CF_ENV(), REQ("r2", {}), io));
  ok("a network failure saving the address isn't hidden as still to do (it is thrown)", e && !e.userFacing);

  console.log("\n=== The mailbox key ===");
  W.reset();
  r = await L.saveServiceKeyValue(CF_ENV(), REQ("mailboxKey", {}), io);
  const made = W.secrets.VENDOR_CREDENTIALS_KEY || "";
  ok("a mailbox key is made (64 hex characters, 32 random bytes) and saved as VENDOR_CREDENTIALS_KEY", r.names.join() === "VENDOR_CREDENTIALS_KEY" && /^[0-9a-f]{64}$/.test(made));
  ok("…the answer shows none of it", r.last4 === "" && !JSON.stringify(r).includes(made.slice(-8)));
  W.reset();
  await L.saveServiceKeyValue(CF_ENV(), REQ("mailboxKey", {}), io);
  ok("each one made is new", W.secrets.VENDOR_CREDENTIALS_KEY !== made);
  W.reset();
  e = await fails(L.saveServiceKeyValue(Object.assign(CF_ENV(), { VENDOR_CREDENTIALS_KEY: made }), REQ("mailboxKey", {}), io));
  ok("once set it is never replaced (the saved passwords would be unreadable)", code(e) === "already_set" && /isn't replaced/.test(e.message) && W.calls.length === 0);

  console.log("\n=== Connecting the Cloudflare key ===");
  W.reset();
  r = await L.saveServiceKeyValue({}, REQ("cloudflare", { key: CF_NEW, hostname: WD_HOST, rootDomain: "", adminHost: "" }), io);
  ok("without a domain, on workers.dev: the key is checked, the account found by its workers.dev name, and the key, account and Worker saved",
    r.names.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME" && W.secrets.CF_API_TOKEN === CF_NEW && W.secrets.CF_ACCOUNT_ID === "acct-1" && W.secrets.CF_WORKER_NAME === "opendecodesk");
  ok("…through the Cloudflare secrets API, with the new key; the answer has its last 4 and no key", W.calls[0].path === "/client/v4/user/tokens/verify" &&
    W.calls.filter(x => x.m === "PUT").every(x => x.auth === "Bearer " + CF_NEW) && r.last4 === "0002" && r.mode === "" && !JSON.stringify(r).includes(CF_NEW));
  W.reset(); W.customDomain = true;
  r = await L.saveServiceKeyValue({}, REQ("cloudflare", { key: CF_NEW }), io);
  ok("on the site's own domain: the account found by its custom domain, the zone saved too", r.names.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME,CF_ZONE_ID" && W.secrets.CF_ZONE_ID === "zone-1");
  W.reset();
  r = await L.saveServiceKeyValue(Object.assign(CF_ENV(), { CF_ZONE_ID: "zone-1" }), REQ("cloudflare", { key: CF_NEW }), io);
  ok("replacing the key on a site that has its account: no account lookup, the zone isn't written again",
    r.names.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME" && !W.calls.some(x => /\/accounts$|subdomain|workers\/domains/.test(x.path)));
  W.reset(); W.plain = ["CF_ACCOUNT_ID", "CF_WORKER_NAME"];
  r = await L.saveServiceKeyValue({}, REQ("cloudflare", { key: CF_NEW, hostname: WD_HOST }), io);
  ok("names the deploy settings set as plain text are left as they are", r.names.join() === "CF_API_TOKEN");
  W.reset(); W.plain = ["CF_API_TOKEN"];
  e = await fails(L.saveServiceKeyValue({}, REQ("cloudflare", { key: CF_NEW, hostname: WD_HOST }), io));
  ok("…but CF_API_TOKEN itself set there is refused", code(e) === "plain_setting" && W.puts.length === 0);
  W.reset();
  e = await fails(L.saveServiceKeyValue({}, REQ("cloudflare", { key: "", hostname: WD_HOST }), io));
  ok("an empty Cloudflare key is asked for", e && e.userFacing && /Paste the key Cloudflare showed you/.test(e.message) && W.calls.length === 0);
  e = await fails(L.saveServiceKeyValue({}, REQ("cloudflare", { key: "not a key!", hostname: WD_HOST }), io));
  ok("one that doesn't look like a key is refused", e && e.userFacing && /doesn't look like a Cloudflare key/.test(e.message) && W.calls.length === 0);
  e = await fails(L.saveServiceKeyValue({}, REQ("cloudflare", { key: CF_DEAD, hostname: WD_HOST }), io));
  ok("a key Cloudflare doesn't accept is refused, nothing saved", code(e) === "refused" && W.puts.length === 0);
  e = await fails(L.saveServiceKeyValue({}, REQ("cloudflare", { key: CF_NEW, hostname: "opendecodesk.someoneunknown.workers.dev" }), io));
  ok("a key that can't see this site's account says so", code(e) === "wrong_account" && /can't see the Cloudflare account/.test(e.message));
  e = await fails(L.saveServiceKeyValue({}, REQ("cloudflare", { key: CF_NEW, hostname: WD_HOST }), { fetch: () => new Promise(() => {}), timeoutMs: 20 }));
  ok("Cloudflare not answering is a timeout", code(e) === "timeout" && /Cloudflare didn't answer/.test(e.message));

  console.log("\n=== Removing (removeServiceKeyValue) ===");
  const allSecrets = () => ({ STRIPE_SECRET_KEY: S_TEST, STRIPE_WEBHOOK_SECRET: "whsec_stub_1", SHIPPO_API_KEY: SH_TEST, RESEND_API_KEY: RE_FULL, TURNSTILE_SITE_KEY: TS_SITE,
    TURNSTILE_SECRET_KEY: TS_SECRET, CF_API_TOKEN: CF_TOKEN, VENDOR_CREDENTIALS_KEY: made, R2_PUBLIC_BASE: "https://pub-stub0001.r2.dev" });
  ok("the secrets each Remove deletes: the switch first", JSON.stringify(L.SERVICE_KEY_SECRETS) === JSON.stringify({ stripe: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"],
    shippo: ["SHIPPO_API_KEY"], resend: ["RESEND_API_KEY"], turnstile: ["TURNSTILE_SECRET_KEY", "TURNSTILE_SITE_KEY"], cloudflare: ["CF_API_TOKEN"] }));
  W.reset(); W.secrets = allSecrets();
  e = await fails(L.removeServiceKeyValue(CF_ENV(), { service: "nope" }, io));
  ok("an unknown service is refused", code(e) === "unknown_service");
  e = await fails(L.removeServiceKeyValue(CF_ENV(), { service: "mailboxKey", hostname: ADMIN_HOST }, io));
  ok("the mailbox key isn't removable (not_removable), nothing called", code(e) === "not_removable" && /mailbox password/.test(e.message) && W.calls.length === 0);
  e = await fails(L.removeServiceKeyValue(CF_ENV(), { service: "r2", hostname: ADMIN_HOST }, io));
  ok("file storage isn't removable here either", code(e) === "not_removable" && /holds your pictures/.test(e.message) && W.calls.length === 0);
  e = await fails(L.removeServiceKeyValue({}, { service: "shippo", hostname: ADMIN_HOST }, io));
  ok("without the Cloudflare key: connect it first", code(e) === "needs_cloudflare" && W.calls.length === 0);
  for (const svc of ["shippo", "resend", "turnstile", "cloudflare"]) {
    W.dels = []; W.calls = [];
    r = await L.removeServiceKeyValue(CF_ENV(), { service: svc, hostname: ADMIN_HOST, adminHost: ADMIN_HOST }, io);
    ok(svc + ": " + L.SERVICE_KEY_SECRETS[svc].join(" then ") + " deleted from the Worker, and Stripe untouched", W.dels.join() === L.SERVICE_KEY_SECRETS[svc].join() &&
      r.names.join() === W.dels.join() && r.notes.length === 0 && !("webhook" in r) && !W.calls.some(x => x.host !== "api.cloudflare.com"));
  }
  W.secrets = allSecrets(); W.hooks = [{ id: "we_site", url: HOOK_URL }, { id: "we_other", url: "https://elsewhere.example.net/api/stripe-webhook" }]; W.dels = [];
  r = await L.removeServiceKeyValue(Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_TEST }), { service: "stripe", hostname: ADMIN_HOST, adminHost: ADMIN_HOST }, io);
  ok("Stripe: the key, then the signing secret, then this site's webhook removed with the old key", W.dels.join() === "STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET" &&
    r.webhook === "removed" && W.hooks.map(x => x.id).join() === "we_other");
  W.secrets = allSecrets();
  r = await L.removeServiceKeyValue(Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_TEST }), { service: "stripe", hostname: ADMIN_HOST, adminHost: ADMIN_HOST }, io);
  ok("…no endpoint left for this site: webhook none, no note", r.webhook === "none" && r.notes.length === 0);
  W.secrets = allSecrets(); W.calls = [];
  r = await L.removeServiceKeyValue(Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_TEST }), { service: "stripe", hostname: ADMIN_HOST, adminHost: "" }, io);
  ok("…without a domain there is no webhook to look for (none, Stripe not called)", r.webhook === "none" && !W.calls.some(x => x.host === "api.stripe.com"));
  W.secrets = allSecrets(); W.hooks = [{ id: "we_site", url: HOOK_URL }];
  r = await L.removeServiceKeyValue(CF_ENV(), { service: "stripe", hostname: ADMIN_HOST, adminHost: ADMIN_HOST }, io);
  ok("…and no old key on the site: none", r.webhook === "none" && W.hooks.length === 1);
  W.secrets = allSecrets(); W.fail = [[/DELETE api\.stripe\.com/, 500, { error: { message: "cannot delete for " + S_TEST } }]];
  r = await L.removeServiceKeyValue(Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_TEST }), { service: "stripe", hostname: ADMIN_HOST, adminHost: ADMIN_HOST }, io);
  ok("…Stripe refusing the delete: the keys are still removed, a note says to remove it in Stripe, the key taken out", r.webhook === "failed" &&
    r.names.length === 2 && /couldn't be removed \(cannot delete for …\)/.test(r.notes[0]) && /Developers → Webhooks/.test(r.notes[0]) && !r.notes[0].includes(S_TEST));
  W.secrets = allSecrets(); W.fail = [[/GET api\.stripe\.com/, 401, { error: { message: "expired key" } }]];
  r = await L.removeServiceKeyValue(Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_TEST }), { service: "stripe", hostname: ADMIN_HOST, adminHost: ADMIN_HOST }, io);
  ok("…Stripe refusing the list: failed, with its reason", r.webhook === "failed" && /expired key/.test(r.notes[0]));
  W.secrets = allSecrets(); W.fail = []; W.hooks = [{ id: "we_site", url: HOOK_URL }]; W.fail = [[/DELETE api\.stripe\.com/, 404, { error: { message: "gone" } }]];
  r = await L.removeServiceKeyValue(Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_TEST }), { service: "stripe", hostname: ADMIN_HOST, adminHost: ADMIN_HOST }, io);
  ok("…an endpoint already gone (404) counts as removed", r.webhook === "removed");
  W.fail = []; W.secrets = allSecrets(); W.hang = /api\.stripe\.com/;
  r = await L.removeServiceKeyValue(Object.assign(CF_ENV(), { STRIPE_SECRET_KEY: S_TEST }), { service: "stripe", hostname: ADMIN_HOST, adminHost: ADMIN_HOST }, { fetch: W.fetch, timeoutMs: 20 });
  ok("…Stripe not answering: failed, with the reason in the note", r.webhook === "failed" && /Stripe didn't answer/.test(r.notes[0]) && r.names.length === 2);
  W.hang = null;
  W.secrets = { STRIPE_SECRET_KEY: S_TEST };
  r = await L.removeServiceKeyValue(CF_ENV(), { service: "stripe", hostname: ADMIN_HOST, adminHost: "" }, io);
  ok("one of two secrets not on the Worker: the other removed, a note names what was left", r.names.join() === "STRIPE_SECRET_KEY" && /left as it is: STRIPE_WEBHOOK_SECRET\./.test(r.notes[0]));
  W.secrets = {};
  e = await fails(L.removeServiceKeyValue(CF_ENV(), { service: "shippo", hostname: ADMIN_HOST }, io));
  ok("none on the Worker: not_set (a key in wrangler.toml is removed there)", code(e) === "not_set" && /wrangler\.toml/.test(e.message));
  W.secrets = allSecrets(); W.fail = [[/DELETE api\.cloudflare\.com.*TURNSTILE_SITE_KEY$/, 500, { success: false, errors: [{ message: "busy" }] }]];
  e = await fails(L.removeServiceKeyValue(CF_ENV(), { service: "turnstile", hostname: ADMIN_HOST }, io));
  ok("Cloudflare failing part way says what was removed before it", code(e) === "secret_failed" && /Couldn't remove TURNSTILE_SITE_KEY/.test(e.message) && /Removed before it: TURNSTILE_SECRET_KEY/.test(e.message));
  W.fail = [];

  // ---- The actions, behind the real sign-in ----
  console.log("\n=== The actions: who may, the password again, the desktop edition ===");
  const A = await makeAuth();
  const admin = await A.firstAdmin("Olive Owner", "olive@example.com", "correct horse battery");
  const manager = await A.addUser(admin, "manager", "Max Manager", "max@example.com", "managers own password");
  const staff = await A.addUser(admin, "staff", "Pat Office", "pat@example.com", "pats own password");
  const prod = await A.addUser(admin, "production", "Sam Floor", "sam@example.com", "sams own password");
  const ordersPost = new Function("__hits", prelude(false, false) + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
    "const invalidateCatalogVersionCache = () => {}; const selectBox = () => null;\n" +
    strip(read("functions/_lib/setupStatus.js")) + "\n" + strip(read("functions/_lib/vendorCredentials.js")) + "\n" + strip(read("functions/_lib/smtp.js")) + "\n" +
    strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")(A.hits);
  const env = A.env;
  Object.assign(env, CF_ENV());
  const answers = [];
  const orders = async (body, cookie, local) => { const rq = request("/api/orders", body, local ? { cookie, origin: "http://localhost" } : { cookie }); if (local) rq.url = "http://localhost/api/orders";
    const x = await answer(await ordersPost({ request: rq, env, waitUntil: (p) => Promise.resolve(p).catch(() => {}) })); answers.push(x.body); return x; };
  W.reset();
  global.fetch = W.fetch;
  const saved = () => A.audit("settings.service_key_saved"), failed = () => A.audit("settings.service_key_failed");
  const PW = "correct horse battery";

  r = await orders({ action: "getServiceKeysStatus" }, admin);
  ok("an Admin reads which keys are set: every service, with the token link", r.status === 200 && Object.keys(r.body.keys.services).join() === L.SERVICE_KEY_SERVICES.join() &&
    r.body.keys.services.cloudflare.ready === true && /dash\.cloudflare\.com/.test(r.body.keys.tokenLink));
  ok("…on the site's domain Stripe needs nothing more", r.body.keys.services.stripe.needs === "");
  r = await orders({ action: "getServiceKeysStatus" }, manager);
  ok("a Manager (Global settings at read) reads it too", r.status === 200 && !!r.body.keys.services.stripe);
  for (const [who, ck] of [["Back office", staff], ["Production", prod]]) {
    r = await orders({ action: "getServiceKeysStatus" }, ck);
    ok(who + " can't read it", r.status === 403);
  }
  for (const [who, ck, pw] of [["a Manager", manager, "managers own password"], ["Back office", staff, "pats own password"], ["Production", prod, "sams own password"]]) {
    W.calls = [];
    r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_TEST, password: pw }, ck);
    ok(who + " can't save a key (it needs Global settings at full), and nothing outside is called", r.status === 403 && W.calls.length === 0 && !W.secrets.SHIPPO_API_KEY);
    r = await orders({ action: "removeServiceKey", service: "shippo", password: pw }, ck);
    ok("…nor remove one", r.status === 403 && W.calls.length === 0);
  }
  r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_TEST, password: "not my password" }, admin);
  ok("an Admin with a wrong password: 401 wrong_password, and Shippo and Cloudflare are never called", r.status === 401 && r.body.code === "wrong_password" && W.calls.length === 0);
  ok("…nothing is audited as saved or failed", saved().length === 0 && failed().length === 0);
  ok("…the wrong guess counts against the sign-in budget", A.hits.length > 0);
  r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_TEST }, admin);
  ok("no password at all is a wrong password too", r.status === 401 && r.body.code === "wrong_password" && W.calls.length === 0);
  r = await orders({ action: "saveServiceKey", service: "paypal", serviceKey: SH_TEST, password: PW }, admin);
  ok("an unknown service: 400 before the password is checked", r.status === 400 && /That service isn't recognized/.test(r.body.message) && W.calls.length === 0);

  env.EDITION = "desktop";
  r = await orders({ action: "getServiceKeysStatus" }, admin, true);
  ok("on the desktop edition the status says desktop, with no services and no link", r.status === 200 && r.body.desktop === true &&
    JSON.stringify(r.body.keys) === '{"services":{},"tokenLink":""}');
  r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_TEST, password: PW }, admin, true);
  ok("…saving is refused there: keys are set in the desktop program (403 desktop), nothing called", r.status === 403 && r.body.code === "desktop" && /desktop program/.test(r.body.message) && W.calls.length === 0);
  r = await orders({ action: "removeServiceKey", service: "shippo", password: PW }, admin, true);
  ok("…and so is removing", r.status === 403 && r.body.code === "desktop");
  delete env.EDITION;

  const B = await makeAuth();
  Object.assign(B.env, CF_ENV());
  const bootOrders = new Function("__hits", prelude(false, false) + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
    "const invalidateCatalogVersionCache = () => {}; const selectBox = () => null;\n" + strip(read("functions/_lib/setupStatus.js")) + "\n" + strip(read("functions/_lib/vendorCredentials.js")) + "\n" +
    strip(read("functions/_lib/smtp.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")(B.hits);
  const boot = (await B.signIn("", B.PRINTED)).cookie;
  r = await answer(await bootOrders({ request: request("/api/orders", { action: "saveServiceKey", service: "shippo", serviceKey: SH_TEST, password: B.PRINTED }, { cookie: boot }), env: B.env, waitUntil: () => {} }));
  answers.push(r.body);
  ok("the installer's passphrase session can't set a key (403: finish your own account first), nothing called", r.status === 403 && r.body.code === "setup_required" && W.calls.length === 0);

  console.log("\n=== The actions: saving ===");
  r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_TEST, password: PW }, admin);
  ok("an Admin with the password saves the Shippo key: 200, saved and live within seconds", r.status === 200 && r.body.status === "ok" && /Saved\. The site starts using it/.test(r.body.message) &&
    r.body.saved.names.join() === "SHIPPO_API_KEY" && r.body.saved.mode === "test" && r.body.saved.last4 === "b_01");
  ok("…it went to the Worker's secrets through Cloudflare, nowhere else", W.secrets.SHIPPO_API_KEY === SH_TEST && W.hosts() === "api.cloudflare.com,api.goshippo.com");
  const s1 = saved();
  ok("…audited as settings.service_key_saved { service, mode, last4 } and nothing more", s1.length === 1 && JSON.stringify(JSON.parse(s1[0].detail)) === '{"service":"shippo","mode":"test","last4":"b_01"}');
  ok("…by the Admin", /olive@example\.com/.test(JSON.stringify(s1[0])));
  W.calls = [];
  r = await orders({ action: "saveServiceKey", service: "shippo", key: SH_LIVE, password: PW }, admin);
  ok("a key sent as `key` (the sign-in field) isn't taken for the service key: it is asked for", r.status === 400 && r.body.code === "missing" && !W.calls.some(x => x.host === "api.goshippo.com"));
  ok("…and the refusal is audited with its code only", failed().length === 1 && JSON.stringify(JSON.parse(failed()[0].detail)) === '{"service":"shippo","code":"missing"}');
  r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_BAD, password: PW }, admin);
  ok("a key Shippo refuses: 400 with the reason, the old key kept", r.status === 400 && r.body.code === "refused" && W.secrets.SHIPPO_API_KEY === SH_TEST);
  r = await orders({ action: "saveServiceKey", service: "stripe", serviceKey: S_TEST, password: PW }, admin);
  ok("Stripe on the site's domain: the webhook made at https://admin.example.com/api/stripe-webhook, both secrets saved",
    r.status === 200 && r.body.saved.webhook === "created" && W.hooks[0].url === HOOK_URL && r.body.saved.account === "Example Club" && W.secrets.STRIPE_SECRET_KEY === S_TEST && /^whsec_/.test(W.secrets.STRIPE_WEBHOOK_SECRET));
  ok("…the answer has the mode and last 4, no key or signing secret", r.body.saved.mode === "test" && r.body.saved.last4 === "0001" && !JSON.stringify(r.body).includes(S_TEST) && !JSON.stringify(r.body).includes("whsec_"));
  const savedRoot = env.ROOT_DOMAIN; delete env.ROOT_DOMAIN;
  W.calls = [];
  r = await orders({ action: "saveServiceKey", service: "stripe", serviceKey: S_TEST, password: PW }, admin);
  ok("without a domain Stripe is refused: 400 needs_domain, Stripe not called", r.status === 400 && r.body.code === "needs_domain" && !W.calls.some(x => x.host === "api.stripe.com"));
  r = await orders({ action: "getServiceKeysStatus" }, admin);
  ok("…and the status says Stripe needs the domain", r.body.keys.services.stripe.needs === "domain");
  env.ROOT_DOMAIN = savedRoot;
  r = await orders({ action: "saveServiceKey", service: "turnstile", serviceKey: TS_SECRET, siteKey: TS_SITE, password: PW }, admin);
  ok("Turnstile's pasted keys: siteKey and serviceKey, both saved", r.status === 200 && r.body.saved.widget === "pasted" && W.secrets.TURNSTILE_SITE_KEY === TS_SITE && W.secrets.TURNSTILE_SECRET_KEY === TS_SECRET);
  W.resendDomains = [{ name: "example.com", status: "verified" }];
  r = await orders({ action: "saveServiceKey", service: "resend", serviceKey: RE_FULL, from: "orders@example.com", password: PW }, admin);
  ok("Resend with its sending address (from): saved, verified", r.status === 200 && r.body.saved.fromVerified === true && W.secrets.EMAIL_FROM === "orders@example.com");
  r = await orders({ action: "saveServiceKey", service: "mailboxKey", password: PW }, admin);
  ok("the mailbox key made from the app", r.status === 200 && /^[0-9a-f]{64}$/.test(W.secrets.VENDOR_CREDENTIALS_KEY || ""));
  r = await orders({ action: "saveServiceKey", service: "r2", password: PW }, admin);
  ok("file storage from the app: buckets, R2_PUBLIC_BASE, and the binding step still to do", r.status === 200 && r.body.saved.buckets.length === 3 && W.secrets.R2_PUBLIC_BASE === "https://pub-stub0001.r2.dev" && r.body.saved.remaining.length === 1);
  W.customDomain = true;
  const cfBefore = { CF_ACCOUNT_ID: env.CF_ACCOUNT_ID, CF_WORKER_NAME: env.CF_WORKER_NAME };
  delete env.CF_API_TOKEN; delete env.CF_ACCOUNT_ID; delete env.CF_WORKER_NAME;
  r = await orders({ action: "getServiceKeysStatus" }, admin);
  ok("before the Cloudflare key, every other service needs it", Object.entries(r.body.keys.services).every(([k, v]) => v.needs === (k === "cloudflare" ? "" : "cloudflare")));
  r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_TEST, password: PW }, admin);
  ok("…and saving one says connect Cloudflare first (400 needs_cloudflare)", r.status === 400 && r.body.code === "needs_cloudflare");
  r = await orders({ action: "saveServiceKey", service: "cloudflare", serviceKey: CF_NEW, password: PW }, admin);
  ok("the Cloudflare key connected from the app: the key, account, Worker and zone saved", r.status === 200 && r.body.saved.names.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME,CF_ZONE_ID" && W.secrets.CF_API_TOKEN === CF_NEW);
  ok("…audited with its last 4 only", JSON.stringify(JSON.parse(saved().pop().detail)) === '{"service":"cloudflare","mode":"","last4":"0002"}');
  Object.assign(env, { CF_API_TOKEN: CF_TOKEN }, cfBefore);
  W.customDomain = false;

  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms >= 15000 ? 25 : ms, ...a);
  W.hang = /goshippo/;
  r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_LIVE, password: PW }, admin);
  ok("Shippo not answering within the limit: 504 timeout, the old key kept", r.status === 504 && r.body.code === "timeout" && /didn't answer within 15 seconds/.test(r.body.message) && W.secrets.SHIPPO_API_KEY === SH_TEST);
  ok("…audited as failed with code timeout", JSON.parse(failed().pop().detail).code === "timeout");
  W.hang = /DELETE api\.cloudflare/;
  r = await orders({ action: "removeServiceKey", service: "shippo", password: PW }, admin);
  ok("Cloudflare not answering a Remove: 504", r.status === 504 && r.body.code === "timeout" && W.secrets.SHIPPO_API_KEY === SH_TEST);
  global.setTimeout = realSetTimeout;
  W.hang = null;
  W.boom = /api\.cloudflare\.com/;
  const errLog = console.error; const logged = []; console.error = (...a) => logged.push(a.join(" "));
  r = await orders({ action: "saveServiceKey", service: "shippo", serviceKey: SH_LIVE, password: PW }, admin);
  ok("Cloudflare unreachable while saving: 502, a plain message, audited as unexpected", r.status === 502 && r.body.code === null && /The service couldn't be reached/.test(r.body.message) &&
    JSON.parse(failed().pop().detail).code === "unexpected");
  r = await orders({ action: "removeServiceKey", service: "shippo", password: PW }, admin);
  ok("…and while removing: 502, couldn't reach Cloudflare, nothing audited as removed", r.status === 502 && /Cloudflare couldn't be reached/.test(r.body.message) && A.audit("settings.service_key_removed").length === 0);
  console.error = errLog;
  ok("…the server log names the service and the error kind, never a key", logged.length === 2 && logged.every(l => !l.includes(SH_LIVE) && !l.includes(CF_TOKEN)));
  W.boom = null;

  console.log("\n=== The actions: removing ===");
  r = await orders({ action: "removeServiceKey", service: "shippo", password: "not my password" }, admin);
  ok("a wrong password removes nothing and calls nothing outside", r.status === 401 && r.body.code === "wrong_password" && W.secrets.SHIPPO_API_KEY === SH_TEST);
  env.STRIPE_SECRET_KEY = S_TEST; env.STRIPE_WEBHOOK_SECRET = W.secrets.STRIPE_WEBHOOK_SECRET;
  r = await orders({ action: "removeServiceKey", service: "stripe", password: PW }, admin);
  ok("Stripe removed: both secrets gone, the site's webhook removed with them", r.status === 200 && !W.secrets.STRIPE_SECRET_KEY && !W.secrets.STRIPE_WEBHOOK_SECRET &&
    r.body.removed.webhook === "removed" && W.hooks.length === 0 && /Removed\. The site stops using it/.test(r.body.message));
  ok("…audited as settings.service_key_removed { service } only", JSON.stringify(JSON.parse(A.audit("settings.service_key_removed")[0].detail)) === '{"service":"stripe"}');
  r = await orders({ action: "removeServiceKey", service: "stripe", password: PW }, admin);
  ok("again: nothing there to remove (400 not_set), not audited", r.status === 400 && r.body.code === "not_set" && A.audit("settings.service_key_removed").length === 1);
  r = await orders({ action: "removeServiceKey", service: "mailboxKey", password: PW }, admin);
  ok("the mailbox key: 400 not_removable, still on the Worker", r.status === 400 && r.body.code === "not_removable" && !!W.secrets.VENDOR_CREDENTIALS_KEY);
  r = await orders({ action: "removeServiceKey", service: "r2", password: PW }, admin);
  ok("file storage: 400 not_removable", r.status === 400 && r.body.code === "not_removable");
  delete env.STRIPE_SECRET_KEY; delete env.STRIPE_WEBHOOK_SECRET;

  console.log("\n=== No key anywhere it shouldn't be ===");
  const everyKey = [S_TEST, S_LIVE, S_OTHER, SH_TEST, SH_LIVE, SH_BAD, RE_FULL, TS_SITE, TS_SECRET, CF_TOKEN, CF_NEW, W.secrets.VENDOR_CREDENTIALS_KEY, "whsec_stub_"].filter(Boolean);
  const answerText = JSON.stringify(answers);
  ok("no key, signing secret or mailbox key in any answer (" + answers.length + " answers)", answers.length > 30 && !everyKey.some(k => answerText.includes(k)));
  const auditText = JSON.stringify(A.d1.q("SELECT * FROM audit_log"));
  ok("none in any audit row", /settings\.service_key_saved/.test(auditText) && !everyKey.some(k => auditText.includes(k)));
  const tables = A.d1.q("SELECT name FROM sqlite_master WHERE type='table'").map(t => t.name);
  const dbText = tables.map(t => JSON.stringify(A.d1.q('SELECT * FROM "' + t + '"'))).join("\n");
  ok("none in any of the " + tables.length + " database tables", tables.length > 50 && !everyKey.some(k => dbText.includes(k)));
  ok("every secret was written through the Cloudflare secrets API (PUT …/workers/scripts/<worker>/secrets)", W.calls.length > 0 &&
    Object.keys(W.secrets).length >= 8 && W.puts.length >= 10);
  ok("no call went anywhere but the stand-ins", W.calls.every(x => ["api.stripe.com", "api.goshippo.com", "api.resend.com", "challenges.cloudflare.com", "api.cloudflare.com"].includes(x.host)));

  finished = true;
  process.exit();
})();
