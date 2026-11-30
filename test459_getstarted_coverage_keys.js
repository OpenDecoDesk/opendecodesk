process.env.TZ = "America/Chicago";
const fs = require("fs");
const { ok } = require("./testlib/check");

// Get started's service keys (phase 11), the paths the other tests leave alone: functions/_lib/serviceKeys.js and the
// Cloudflare steps it uses (functions/_lib/cloudflareSetup.js), glued from their sources the way the admin tests load
// them. Each check drives a fallback, a refusal or an answer with a part missing — a key or address not given, a
// Stripe account with no name, a webhook list over two pages or with no list in it, a Resend domain list with holes,
// a Cloudflare answer with no result, an account list with gaps — and checks what the owner is told.
// No outside service is called: every answer comes from a stand-in fetch, and the real fetch refuses. Nothing here
// depends on a date. Every key, account and address is invented.

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const strayCalls = [];
globalThis.fetch = async (url) => { strayCalls.push(String(url)); throw new Error("the real fetch must not be used here"); };

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(strip(read("functions/_lib/cloudflareSetup.js")) + "\n" + strip(read("functions/_lib/serviceKeys.js")) + "\n" +
  "return { putWorkerSecrets, deleteWorkerSecrets, connectCloudflareToken, ensureR2Buckets, ensureTurnstileWidget, checkStripeKey, ensureStripeWebhook," +
  " checkShippoKey, checkResendKey, checkTurnstileKeys, saveServiceKeyValue, removeServiceKeyValue, sameUrl_, skScrub_ };")();

// ---- Invented keys and addresses ----
const S_KEY = "sk_test_key_for_stub_0001";
const SH_KEY = "shippo_test_key_for_stub_01";
const RE_KEY = "re_key_for_stub_01";
const CF_TOKEN = "cf-token-for-stub-00000001";
const WD_HOST = "opendecodesk.exampleclub.workers.dev";
const HOOK_URL = "https://admin.example.com/api/stripe-webhook";
const RECREATE = " Make the key again with the button on this page: it asks for exactly the permissions needed.";
const cfg = { token: CF_TOKEN, accountId: "acct-1", service: "opendecodesk" };

// A stand-in for every service: `answer(call)` gives [status, body] (body undefined: no JSON at all).
function stand(answer) {
  const st = { calls: [] };
  st.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const call = { m: String(init.method || "GET").toUpperCase(), host: u.host, path: u.pathname.replace(/^\/client\/v4/, ""), q: u.searchParams,
      body: typeof init.body === "string" ? init.body : "" };
    st.calls.push(call);
    const [status, body] = (await answer(call)) || [404, { success: false, errors: [{ message: "no stand-in" }] }];
    return { ok: status >= 200 && status < 300, status, json: async () => { if (body === undefined) throw new SyntaxError("Unexpected end of JSON input"); return body; } };
  };
  st.seen = () => st.calls.map(c => c.m + " " + c.path + (c.q.toString() ? "?" + c.q.toString() : ""));
  return st;
}
const tryIt = async (fn) => { try { return { r: await fn() }; } catch (e) { return { e }; } };
const cfOk = (result) => [200, result === undefined ? { success: true } : { success: true, result }];
const cfErr = (status, message) => [status, { success: false, errors: message ? [{ code: 1, message }] : [] }];

(async () => {
  console.log("=== A service that can't be reached ===");
  let a = await tryIt(() => L.checkShippoKey(SH_KEY, { fetch: () => Promise.reject(undefined) }));
  ok("a connection that fails with nothing to say is told as: Couldn't reach Shippo, try again", a.e && a.e.userFacing === true && a.e.code === "unreachable" &&
    a.e.message === "Shippo couldn't be reached. Try again in a minute.");
  const own = Object.assign(new Error("Stripe is down for upkeep."), { userFacing: true, code: "down" });
  a = await tryIt(() => L.checkStripeKey(S_KEY, { fetch: () => Promise.reject(own) }));
  ok("a failure that already speaks to the owner is passed on as it is, not reworded", a.e === own && a.e.message === "Stripe is down for upkeep." && a.e.code === "down");
  a = await tryIt(() => L.checkShippoKey(SH_KEY, { fetch: () => { throw new Error("socket hang up"); } }));
  ok("a raw network error is never shown: it is told as Couldn't reach Shippo", a.e && a.e.code === "unreachable" && !/socket/.test(a.e.message));

  console.log("\n=== Stripe: the key and the account ===");
  a = await tryIt(() => L.checkStripeKey(undefined, { fetch: stand(() => null).fetch }));
  const a2 = await tryIt(() => L.checkStripeKey("   ", { fetch: stand(() => null).fetch }));
  ok("no key at all (or only spaces) asks for the Stripe secret key, without asking Stripe", a.e.code === "missing" && a.e.message === "Paste the Stripe secret key." && a2.e.code === "missing");
  let st = stand(() => [200, { id: "acct_two", business_profile: { name: "Example School District" } }]);
  a = await tryIt(() => L.checkStripeKey(S_KEY, { fetch: st.fetch }));
  ok("an account with no dashboard name is named by its business profile", a.r && a.r.accountName === "Example School District" && a.r.accountId === "acct_two" && a.r.mode === "test");
  st = stand(() => [200, { settings: { dashboard: {} }, business_profile: {} }]);
  a = await tryIt(() => L.checkStripeKey(S_KEY, { fetch: st.fetch }));
  ok("an account with no name and no id is still accepted, with both left empty", a.r && a.r.accountName === "" && a.r.accountId === "" && a.r.mode === "test");
  st = stand(() => [200, { id: "acct_one", settings: { dashboard: { display_name: "Example Club " + "x".repeat(150) } } }]);
  a = await tryIt(() => L.checkStripeKey(S_KEY, { fetch: st.fetch }));
  ok("a long account name is cut to 100 characters", a.r && a.r.accountName.length === 100 && a.r.accountName.startsWith("Example Club "));

  console.log("\n=== Stripe: the webhook ===");
  ok("the same address is the same webhook whatever its capitals, spaces or closing slash", L.sameUrl_(" HTTPS://Admin.Example.com/api/stripe-webhook/ ", HOOK_URL) === true);
  ok("an endpoint with no address is never taken for this site's", L.sameUrl_(undefined, HOOK_URL) === false && L.sameUrl_(HOOK_URL, null) === false);
  ok("a provider's message is cut to 300 characters with the key and anything key-like taken out, and no message gives no text",
    L.skScrub_(undefined, S_KEY) === "" && L.skScrub_("Invalid API Key provided: " + S_KEY, S_KEY) === "Invalid API Key provided: …" &&
    L.skScrub_("bad whsec_abc123 and rk_live_zzz9", "") === "bad … and …" && L.skScrub_("x".repeat(400)).length === 300);
  st = stand((c) => c.m === "GET" ? [200, {}] : c.m === "POST" ? [200, { secret: "whsec_stub_1" }] : null);
  a = await tryIt(() => L.ensureStripeWebhook(S_KEY, { url: HOOK_URL, fetch: st.fetch }));
  ok("a webhook list with no list in it counts as none there: one is made, after one look", a.r && a.r.status === "created" && a.r.secret === "whsec_stub_1" &&
    JSON.stringify(st.seen()) === JSON.stringify(["GET /v1/webhook_endpoints?limit=100", "POST /v1/webhook_endpoints"]));
  ok("…and Stripe's answer without the endpoint's id gives an empty id, not a crash", a.r && a.r.id === "");
  st = stand((c) => c.m === "GET" ? [200, { data: [{ id: "we_other", url: "https://admin.example.org/api/stripe-webhook" }, { id: "we_nourl" }], has_more: false }]
    : c.m === "POST" ? [200, { id: "we_new", secret: "whsec_stub_2" }] : null);
  a = await tryIt(() => L.ensureStripeWebhook(S_KEY, { url: HOOK_URL, fetch: st.fetch }));
  ok("endpoints for other addresses, or with none, are left alone: a new one is made and nothing removed", a.r && a.r.status === "created" && a.r.id === "we_new" &&
    !st.calls.some(c => c.m === "DELETE"));

  console.log("\n=== Resend: the domain list ===");
  st = stand(() => [200, { data: [null, { status: "verified" }, { name: "Example.COM", status: "verified" }, { name: "example.org", status: "pending" }] }]);
  a = await tryIt(() => L.checkResendKey(RE_KEY, { from: "pat@example.com", fetch: st.fetch }));
  ok("a domain list with an empty entry and a nameless one is read without a crash: no name, and an empty entry is not verified",
    a.r && JSON.stringify(a.r.domains) === JSON.stringify([{ name: "", verified: false }, { name: "", verified: true }, { name: "example.com", verified: true }, { name: "example.org", verified: false }]));
  ok("…and the sending address's domain is found verified, its capitals aside", a.r && a.r.fromVerified === true && a.r.restricted === false);

  console.log("\n=== Turnstile: pasted keys ===");
  st = stand(() => null);
  const t1 = await tryIt(() => L.checkTurnstileKeys(undefined, undefined, { fetch: st.fetch }));
  const t2 = await tryIt(() => L.checkTurnstileKeys("0x4AAAstubsitekey", null, { fetch: st.fetch }));
  const t3 = await tryIt(() => L.checkTurnstileKeys(null, "0x4AAAstubsecretkey01", { fetch: st.fetch }));
  ok("a missing site key or secret key asks for both, without asking Cloudflare", [t1, t2, t3].every(x => x.e && x.e.code === "missing" &&
    x.e.message === "Paste both keys: the site key and the secret key.") && st.calls.length === 0);

  console.log("\n=== Saving and removing with nothing asked ===");
  const s1 = await tryIt(() => L.saveServiceKeyValue(undefined, undefined, { fetch: st.fetch }));
  const s2 = await tryIt(() => L.saveServiceKeyValue({}, { key: S_KEY }, { fetch: st.fetch }));
  ok("saving with no service named is refused as an unknown service, and nothing is called", [s1, s2].every(x => x.e && x.e.code === "unknown_service" && x.e.message === "That service isn't recognized.") && st.calls.length === 0);
  const r1 = await tryIt(() => L.removeServiceKeyValue(undefined, undefined, { fetch: st.fetch }));
  const r2 = await tryIt(() => L.removeServiceKeyValue({ CF_API_TOKEN: CF_TOKEN }, {}, { fetch: st.fetch }));
  ok("removing with no service named is refused as an unknown service, and nothing is called", [r1, r2].every(x => x.e && x.e.code === "unknown_service" && x.e.message === "That service isn't recognized.") && st.calls.length === 0);

  console.log("\n=== Removing the Stripe key: its webhook ===");
  const stripeEnv = { CF_API_TOKEN: CF_TOKEN, CF_ACCOUNT_ID: "acct-1", CF_WORKER_NAME: "opendecodesk", STRIPE_SECRET_KEY: S_KEY, STRIPE_WEBHOOK_SECRET: "whsec_stub_1" };
  const cfDeletes = (c) => c.host === "api.cloudflare.com" && c.m === "DELETE" ? cfOk(null) : null;
  st = stand((c) => cfDeletes(c) || (c.host === "api.stripe.com" && c.m === "GET"
    ? (c.q.get("starting_after") === "we_1" ? [200, { data: [{ id: "we_2", url: HOOK_URL }], has_more: false }] : [200, { data: [{ id: "we_1", url: "https://admin.example.org/api/stripe-webhook" }], has_more: true }])
    : c.host === "api.stripe.com" && c.m === "DELETE" ? [200, { deleted: true }] : null));
  a = await tryIt(() => L.removeServiceKeyValue(stripeEnv, { service: "stripe", hostname: "admin.example.com", adminHost: "admin.example.com" }, { fetch: st.fetch }));
  ok("the webhook is looked for on the next page too, after the last endpoint of the first, and the one for this site is removed", a.r && a.r.webhook === "removed" &&
    JSON.stringify(st.seen().filter(x => /webhook/.test(x))) === JSON.stringify(["GET /v1/webhook_endpoints?limit=100", "GET /v1/webhook_endpoints?limit=100&starting_after=we_1", "DELETE /v1/webhook_endpoints/we_2"]) &&
    a.r.names.join() === "STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET" && a.r.notes.length === 0);
  st = stand((c) => cfDeletes(c) || (c.host === "api.stripe.com" && c.m === "GET" ? [200, { has_more: false }] : null));
  a = await tryIt(() => L.removeServiceKeyValue(stripeEnv, { service: "stripe", adminHost: "admin.example.com" }, { fetch: st.fetch }));
  ok("a webhook list with no list in it means there is none to remove, said without a note", a.r && a.r.webhook === "none" && a.r.notes.length === 0 &&
    !st.calls.some(c => c.host === "api.stripe.com" && c.m === "DELETE"));
  st = stand((c) => cfDeletes(c) || (c.host === "api.stripe.com" && c.m === "GET" ? [200, { data: [{ id: "we_1", url: HOOK_URL }, null], has_more: true }] : null));
  a = await tryIt(() => L.removeServiceKeyValue(stripeEnv, { service: "stripe", adminHost: "admin.example.com" }, { fetch: st.fetch }));
  ok("a webhook list Stripe sends broken doesn't stop the key's removal: the webhook is said to be left, to remove in Stripe", a.r && a.r.webhook === "failed" &&
    a.r.names.join() === "STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET" &&
    a.r.notes.join() === "The Stripe webhook for this site couldn't be removed (Stripe couldn't be reached). Remove it in Stripe: Developers → Webhooks.");
  st = stand((c) => { if (cfDeletes(c)) return cfDeletes(c); throw Object.assign(new Error("Stripe is down for upkeep."), { userFacing: true }); });
  a = await tryIt(() => L.removeServiceKeyValue(stripeEnv, { service: "stripe", adminHost: "admin.example.com" }, { fetch: st.fetch }));
  ok("…and a Stripe that can't be reached is named with its own words in the note", a.r && a.r.webhook === "failed" &&
    a.r.notes.join() === "The Stripe webhook for this site couldn't be removed (Stripe is down for upkeep.). Remove it in Stripe: Developers → Webhooks.");

  console.log("\n=== Saving Worker secrets ===");
  st = stand(() => null);
  const noCfg = await Promise.all([undefined, {}, { token: CF_TOKEN, accountId: "acct-1" }, { token: CF_TOKEN, service: "opendecodesk" }, { accountId: "acct-1", service: "opendecodesk" }]
    .map(x => tryIt(() => L.putWorkerSecrets(x, { SHIPPO_API_KEY: SH_KEY }, { fetch: st.fetch }))));
  ok("without the key, the account or the Worker: Connect your Cloudflare account first, and Cloudflare isn't asked", noCfg.every(x => x.e && x.e.code === "needs_cloudflare" &&
    x.e.message === "Connect your Cloudflare account first.") && st.calls.length === 0);
  a = await tryIt(() => L.putWorkerSecrets(cfg, { shippo_key: SH_KEY }, { fetch: st.fetch }));
  const nv = await tryIt(() => L.putWorkerSecrets(cfg, { SHIPPO_API_KEY: "" }, { fetch: st.fetch }));
  ok("a name that isn't a setting name, or a name with no value, is a programming error and nothing is saved", a.e && a.e.message === "Not a setting name: shippo_key" && !a.e.userFacing &&
    nv.e && nv.e.message === "No value for SHIPPO_API_KEY" && !nv.e.userFacing && st.calls.length === 0);
  st = stand((c) => c.m === "GET" ? cfOk({}) : null);
  a = await tryIt(() => L.putWorkerSecrets(cfg, undefined, { fetch: st.fetch }));
  ok("nothing to save: the Worker is looked up and nothing is saved", a.r && a.r.saved.length === 0 && JSON.stringify(st.seen()) === JSON.stringify(["GET /accounts/acct-1/workers/scripts/opendecodesk/settings"]));
  st = stand((c) => c.m === "GET" ? cfOk() : c.m === "PUT" ? cfOk({}) : null);
  a = await tryIt(() => L.putWorkerSecrets(cfg, { SHIPPO_API_KEY: SH_KEY }, { fetch: st.fetch }));
  ok("Worker settings with no result (no bindings listed) have nothing plain in the way: the secret is saved", a.r && a.r.saved.join() === "SHIPPO_API_KEY");
  st = stand((c) => c.m === "GET" ? cfOk({}) : c.m === "PUT" ? cfErr(403, "Authentication error") : null);
  a = await tryIt(() => L.putWorkerSecrets(cfg, { SHIPPO_API_KEY: SH_KEY, RESEND_API_KEY: RE_KEY }, { fetch: st.fetch }));
  ok("a first save refused: names it, says to make the key again, and nothing about what was saved before", a.e && a.e.code === "secret_failed" && a.e.saved.length === 0 &&
    a.e.message === "Couldn't save SHIPPO_API_KEY on this site's Worker: Authentication error." + RECREATE + " Try again.");
  let puts = 0;
  st = stand((c) => c.m === "GET" ? cfOk({}) : c.m === "PUT" ? (++puts === 1 ? cfOk({}) : cfErr(500)) : null);
  a = await tryIt(() => L.putWorkerSecrets(cfg, { SHIPPO_API_KEY: SH_KEY, RESEND_API_KEY: RE_KEY }, { fetch: st.fetch }));
  ok("a second save failing says which was saved before it, and doesn't ask for a new key", a.e && a.e.saved.join() === "SHIPPO_API_KEY" &&
    a.e.message === "Couldn't save RESEND_API_KEY on this site's Worker: HTTP 500. Saved before it: SHIPPO_API_KEY. Try again.");

  console.log("\n=== Removing Worker secrets ===");
  st = stand(() => null);
  const dc = await Promise.all([undefined, { token: CF_TOKEN, accountId: "acct-1" }].map(x => tryIt(() => L.deleteWorkerSecrets(x, ["SHIPPO_API_KEY"], { fetch: st.fetch }))));
  ok("removing without the key, the account or the Worker: Connect your Cloudflare account first", dc.every(x => x.e && x.e.code === "needs_cloudflare") && st.calls.length === 0);
  a = await tryIt(() => L.deleteWorkerSecrets(cfg, ["SHIPPO_API_KEY", "shippo"], { fetch: st.fetch }));
  ok("a name that isn't a setting name stops it before anything is removed", a.e && a.e.message === "Not a setting name: shippo" && !a.e.userFacing && st.calls.length === 0);
  a = await tryIt(() => L.deleteWorkerSecrets(cfg, undefined, { fetch: st.fetch }));
  ok("no names: nothing is removed, nothing is missing, and Cloudflare isn't asked", a.r && a.r.removed.length === 0 && a.r.missing.length === 0 && st.calls.length === 0);

  console.log("\n=== The Cloudflare key on its own: finding the site's account ===");
  const cfVerify = (c) => c.path === "/user/tokens/verify" ? cfOk({ status: "active" }) : null;
  const cfSave = (c) => /\/settings$/.test(c.path) ? cfOk({ bindings: [] }) : /\/secrets$/.test(c.path) && c.m === "PUT" ? cfOk({}) : null;
  st = stand((c) => cfVerify(c) || (c.path === "/accounts" ? cfOk([{ id: "acct-1" }]) : /\/workers\/domains$/.test(c.path) ? cfOk([]) : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { fetch: st.fetch }));
  ok("with no address to go on, no account is taken for the site's: the key is said not to see it", a.e && a.e.code === "wrong_account" &&
    st.calls.some(c => /\/workers\/domains$/.test(c.path) && c.q.get("hostname") === ""));
  st = stand((c) => cfVerify(c) || (c.path === "/accounts" ? cfErr(403, "Authentication error") : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { hostname: WD_HOST, fetch: st.fetch }));
  ok("the account list refused for the key: says so, and to make the key again", a.e && a.e.userFacing &&
    a.e.message === "Couldn't list your Cloudflare accounts: Authentication error." + RECREATE);
  st = stand((c) => cfVerify(c) || (c.path === "/accounts" ? cfErr(500) : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { hostname: WD_HOST, fetch: st.fetch }));
  ok("…and failing otherwise says so without asking for a new key", a.e && a.e.message === "Couldn't list your Cloudflare accounts: HTTP 500.");
  st = stand((c) => cfVerify(c) || (c.path === "/accounts" ? cfOk() : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { hostname: WD_HOST, fetch: st.fetch }));
  ok("an account list with no result means the key sees no account of the site", a.e && a.e.code === "wrong_account");
  st = stand((c) => cfVerify(c) || cfSave(c) || (c.path === "/accounts" ? cfOk([null, { name: "Example Club (no id)" }, { id: "acct-0" }, { id: "acct-2" }, { id: "acct-1" }])
    : c.path === "/accounts/acct-0/workers/subdomain" ? cfOk() : c.path === "/accounts/acct-2/workers/subdomain" ? cfErr(404, "no subdomain")
      : c.path === "/accounts/acct-1/workers/subdomain" ? cfOk({ subdomain: "ExampleClub" }) : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { hostname: WD_HOST, fetch: st.fetch }));
  ok("on the workers.dev address, accounts without an id, without a workers.dev name, or refused are passed over, and the one in the address is found",
    a.r && a.r.accountId === "acct-1" && a.r.service === "opendecodesk" && a.r.zoneId === "" && a.r.saved.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME" &&
    st.seen().filter(x => /subdomain/.test(x)).join() === "GET /accounts/acct-0/workers/subdomain,GET /accounts/acct-2/workers/subdomain,GET /accounts/acct-1/workers/subdomain");
  st = stand((c) => cfVerify(c) || cfSave(c) || (c.path === "/accounts/acct-1/workers/subdomain" ? cfOk({ subdomain: "exampleclub" }) : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { hostname: WD_HOST, accountId: "acct-1", fetch: st.fetch }));
  ok("with the account already known, only that account is checked (no list) and the Worker comes from the address", a.r && a.r.accountId === "acct-1" && a.r.service === "opendecodesk" &&
    !st.calls.some(c => c.path === "/accounts") && a.r.saved.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME");
  st = stand((c) => cfVerify(c) || cfSave(c) || (c.path === "/accounts" ? cfOk([{ id: "acct-x" }, { id: "acct-y" }, { id: "acct-z" }, { id: "acct-1" }])
    : c.path === "/accounts/acct-x/workers/domains" ? cfErr(500)
      : c.path === "/accounts/acct-y/workers/domains" ? cfOk()
        : c.path === "/accounts/acct-z/workers/domains" ? cfOk([{ hostname: "admin.example.com" }])
          : c.path === "/accounts/acct-1/workers/domains" ? cfOk([{ service: "elsewhere" }, { hostname: "ADMIN.Example.com", service: "opendecodesk" }]) : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { hostname: "admin.example.com.", fetch: st.fetch }));
  ok("on the site's own domain, an account that fails, lists nothing, or has the address with no Worker is passed over; the address's Worker is found, capitals aside",
    a.r && a.r.accountId === "acct-1" && a.r.service === "opendecodesk" && a.r.zoneId === "" && a.r.saved.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME");
  st = stand((c) => cfVerify(c) || (/\/settings$/.test(c.path) ? cfErr(403, "Authentication error") : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { accountId: "acct-1", service: "opendecodesk", fetch: st.fetch }));
  ok("the Worker's settings refused for the key: says it can't find the Worker, and to make the key again", a.e && a.e.message ===
    "Couldn't find this site's Worker on Cloudflare: Authentication error." + RECREATE && !st.calls.some(c => c.m === "PUT"));
  st = stand((c) => cfVerify(c) || (/\/settings$/.test(c.path) ? cfErr(404, "This Worker does not exist on your account") : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { accountId: "acct-1", service: "opendecodesk", fetch: st.fetch }));
  ok("…and a Worker not there says so without asking for a new key", a.e && a.e.message === "Couldn't find this site's Worker on Cloudflare: This Worker does not exist on your account.");
  st = stand((c) => cfVerify(c) || (/\/settings$/.test(c.path) ? cfOk() : /\/secrets$/.test(c.path) ? cfOk({}) : null));
  a = await tryIt(() => L.connectCloudflareToken(CF_TOKEN, { accountId: "acct-1", service: "opendecodesk", zoneId: "zone-1", fetch: st.fetch }));
  ok("Worker settings with no result have nothing plain: the key, account and Worker are saved (the zone it already has isn't saved again)",
    a.r && a.r.saved.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME" && a.r.zoneId === "zone-1");

  console.log("\n=== File storage ===");
  st = stand(() => null);
  const rc = await Promise.all([undefined, { token: CF_TOKEN }, { accountId: "acct-1" }].map(x => tryIt(() => L.ensureR2Buckets(x, { fetch: st.fetch }))));
  ok("making the buckets without the key or the account: Connect your Cloudflare account first", rc.every(x => x.e && x.e.code === "needs_cloudflare") && st.calls.length === 0);
  st = stand((c) => c.m === "POST" ? cfOk({}) : c.m === "PUT" ? cfOk() : null);
  a = await tryIt(() => L.ensureR2Buckets(cfg, { publicImages: true, fetch: st.fetch }));
  ok("a public address switched on but not sent back leaves no address, and says it couldn't be given", a.r && a.r.publicBase === "" && a.r.buckets.length === 3 &&
    a.r.publicError === "Couldn't give the pictures bucket a public address: HTTP 200.");
  st = stand((c) => c.m === "POST" ? cfOk({}) : c.m === "PUT" ? cfOk({ domain: "pub stub/../x" }) : null);
  a = await tryIt(() => L.ensureR2Buckets(cfg, { publicImages: true, fetch: st.fetch }));
  ok("an address that isn't a plain host name is never used for the pictures", a.r && a.r.publicBase === "" && /^Couldn't give the pictures bucket a public address/.test(a.r.publicError));

  console.log("\n=== The bot check's widget ===");
  st = stand(() => null);
  const wc = await Promise.all([undefined, { token: CF_TOKEN }, { accountId: "acct-1" }].map(x => tryIt(() => L.ensureTurnstileWidget(x, { domains: ["example.com"], fetch: st.fetch }))));
  ok("making the widget without the key or the account: Connect your Cloudflare account first", wc.every(x => x.e && x.e.code === "needs_cloudflare") && st.calls.length === 0);
  const nd = await Promise.all([undefined, [], [null, "", "  "]].map(d => tryIt(() => L.ensureTurnstileWidget(cfg, { domains: d, fetch: st.fetch }))));
  ok("no domain (none given, or only empty ones): Connect your domain first, and Cloudflare isn't asked", nd.every(x => x.e && x.e.code === "needs_domain" &&
    x.e.message === "Connect your domain first: the bot check is made for it.") && st.calls.length === 0);
  let made = [];
  st = stand((c) => c.m === "GET" && /widgets$/.test(c.path) ? cfOk() : c.m === "POST" ? (made.push(JSON.parse(c.body)), cfOk({ sitekey: "0x4AAAmadesitekey1", secret: "0x4AAAmadesecret1" })) : null);
  a = await tryIt(() => L.ensureTurnstileWidget(cfg, { domains: [null, " Example.COM ", "", "example.com"], fetch: st.fetch }));
  ok("the domains are cleaned (trimmed, small letters, empty ones and repeats dropped), and a widget list with no result means one is made",
    a.r && a.r.status === "created" && a.r.sitekey === "0x4AAAmadesitekey1" && made.length === 1 && JSON.stringify(made[0]) === JSON.stringify({ name: "OpenDecoDesk", domains: ["example.com"], mode: "managed" }));
  st = stand((c) => c.m === "GET" && /widgets$/.test(c.path) ? cfOk([null, { name: "OpenDecoDesk", sitekey: "0x4AAAnodomains" }, { name: "Example Club", sitekey: "0x4AAAclubnodomains" }, { name: "Example Club", sitekey: "0x4AAAclubkey", domains: ["EXAMPLE.com"] }])
    : c.m === "GET" && /0x4AAAclubkey$/.test(c.path) ? cfOk({ sitekey: "0x4AAAclubkey", secret: "0x4AAAclubsecret" }) : null);
  a = await tryIt(() => L.ensureTurnstileWidget(cfg, { domains: ["example.com"], name: "Example Club", fetch: st.fetch }));
  ok("a widget of the given name covering the domain is reused; an empty entry, another name and one of the name with no domains are passed over", a.r && a.r.status === "reused" &&
    st.seen().filter(x => /widgets\//.test(x)).join() === "GET /accounts/acct-1/challenges/widgets/0x4AAAclubkey" &&
    a.r.sitekey === "0x4AAAclubkey" && a.r.secret === "0x4AAAclubsecret" && !st.calls.some(c => c.m === "POST"));
  made = [];
  st = stand((c) => c.m === "GET" && /widgets$/.test(c.path) ? cfOk([{ name: "OpenDecoDesk", sitekey: "0x4AAAoldkey", domains: ["example.com"] }])
    : c.m === "GET" ? cfErr(500) : c.m === "POST" ? (made.push(1), cfOk({ sitekey: "0x4AAAmadesitekey2", secret: "0x4AAAmadesecret2" })) : null);
  a = await tryIt(() => L.ensureTurnstileWidget(cfg, { domains: ["example.com"], fetch: st.fetch }));
  ok("a widget whose keys can't be read is replaced by a new one", a.r && a.r.status === "created" && a.r.sitekey === "0x4AAAmadesitekey2" && made.length === 1);
  made = [];
  st = stand((c) => c.m === "GET" && /widgets$/.test(c.path) ? cfOk([{ name: "OpenDecoDesk", sitekey: "0x4AAAoldkey", domains: ["example.com"] }])
    : c.m === "GET" ? cfOk() : c.m === "POST" ? (made.push(1), cfOk({ sitekey: "0x4AAAmadesitekey3", secret: "0x4AAAmadesecret3" })) : null);
  a = await tryIt(() => L.ensureTurnstileWidget(cfg, { domains: ["example.com"], fetch: st.fetch }));
  ok("…and so is one Cloudflare sends back with nothing in it", a.r && a.r.status === "created" && a.r.sitekey === "0x4AAAmadesitekey3" && made.length === 1);
  st = stand((c) => c.m === "GET" ? cfOk([]) : c.m === "POST" ? cfErr(403, "Authentication error") : null);
  a = await tryIt(() => L.ensureTurnstileWidget(cfg, { domains: ["example.com"], fetch: st.fetch }));
  ok("making the widget refused for the key: says the key can't make the bot check, and how to paste the keys instead", a.e && a.e.code === "turnstile_permission" &&
    /^Your Cloudflare key can't make the bot check\./.test(a.e.message));
  st = stand((c) => c.m === "GET" ? cfOk([]) : c.m === "POST" ? cfErr(500, "Too many widgets") : null);
  a = await tryIt(() => L.ensureTurnstileWidget(cfg, { domains: ["example.com"], fetch: st.fetch }));
  ok("…and failing otherwise passes on Cloudflare's words", a.e && a.e.code === "turnstile_failed" && a.e.message === "Couldn't make the bot check's widget: Too many widgets.");
  st = stand((c) => c.m === "GET" ? cfOk([]) : c.m === "POST" ? cfOk() : null);
  a = await tryIt(() => L.ensureTurnstileWidget(cfg, { domains: ["example.com"], fetch: st.fetch }));
  ok("a widget made with no keys sent back says so, to try again", a.e && a.e.code === "turnstile_failed" && a.e.message === "Cloudflare made the widget but didn't send its keys. Try again in a minute.");

  ok("the real fetch was never used", strayCalls.length === 0);
  finished = true;
})();
