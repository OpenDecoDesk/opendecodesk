const { ok } = require("./testlib/check");

// The Cloudflare side of Get started's service keys (functions/_lib/cloudflareSetup.js, phase 11): the saved
// Cloudflare key on its own (connectCloudflareToken), saving and removing Worker secrets (putWorkerSecrets,
// deleteWorkerSecrets), making the three file storage buckets (ensureR2Buckets) and the bot check's widget
// (ensureTurnstileWidget), each call with a time limit (cfTimedFetch_) — and the domain step (connectCloudflare)
// working as before. Cloudflare is a stand-in here that keeps what was asked of it; the real fetch is never used.

const KEY = "test-key-for-stub-0000000000";          // shaped like a key (letters, digits, - and _), obviously fake
const OTHER_KEY = "test-key-refused-stub-00000000";
const BASE = "https://api.cloudflare.com/client/v4";

// Anything that reaches the real fetch is a mistake: it is recorded and refused.
const strayCalls = [];
globalThis.fetch = async (url) => { strayCalls.push(String(url)); throw new Error("the real fetch must not be used here"); };

const reply = (status, result, errors, success) => ({ ok: status < 400, status, json: async () => ({ success: success === undefined ? status < 400 : success, result, errors: errors || [] }) });

// A stand-in Cloudflare account. `st.rules` answer first: [{ method, re, fn(match, call) }].
function cloudflare() {
  const st = {
    keys: { [KEY]: "active" },
    accounts: [{ id: "acct-1" }],
    subdomains: { "acct-1": "someone" },
    workerDomains: [],                         // { hostname, service, zone_id, account }
    zones: [{ id: "zone-1", name: "example-club.com", status: "active", account: { id: "acct-1" } }],
    bindings: [{ name: "SOME_SECRET", type: "secret_text" }],
    secrets: {}, puts: [], deletes: [], buckets: [], widgets: [], domains: [], dns: [],
    calls: [], rules: [],
  };
  st.fetch = async (url, init = {}) => {
    const u = new URL(url), path = u.pathname.replace(/^\/client\/v4/, ""), method = init.method || "GET";
    const headers = init.headers || {};
    const call = { url: String(url), method, path, search: u.search, body: init.body === undefined ? undefined : JSON.parse(init.body),
      auth: headers.Authorization, ctype: headers["Content-Type"], rawBody: init.body };
    st.calls.push(call);
    for (const r of st.rules) { const m = (!r.method || r.method === method) && r.re.exec(path); if (m) { const out = await r.fn(m, call); if (out) return out; } }
    const key = String(call.auth || "").replace(/^Bearer /, "");
    if (path === "/user/tokens/verify") return st.keys[key] ? reply(200, { status: st.keys[key] }) : reply(401, null, [{ code: 1000, message: "Invalid API Token" }]);
    if (!st.keys[key]) return reply(403, null, [{ code: 10000, message: "Authentication error" }]);
    let m;
    if (path === "/accounts" && method === "GET") return reply(200, st.accounts);
    if (path === "/zones" && method === "GET") return reply(200, u.searchParams.get("name") ? st.zones.filter(z => z.name === u.searchParams.get("name")) : st.zones);
    if ((m = /^\/accounts\/([^/]+)\/workers\/subdomain$/.exec(path))) return st.subdomains[m[1]] ? reply(200, { subdomain: st.subdomains[m[1]] }) : reply(404, null, [{ message: "no subdomain" }]);
    if ((m = /^\/accounts\/([^/]+)\/workers\/domains$/.exec(path)) && method === "GET") return reply(200, st.workerDomains.filter(d => d.account === m[1] && (!u.searchParams.get("hostname") || d.hostname === u.searchParams.get("hostname"))).concat(st.domains.filter(d => d.hostname === u.searchParams.get("hostname"))));
    if (/^\/accounts\/[^/]+\/workers\/domains$/.test(path) && method === "PUT") { st.domains.push(call.body); return reply(200, call.body); }
    if (/^\/zones\/[^/]+\/workers\/routes$/.test(path)) return reply(200, []);
    if (/^\/zones\/[^/]+\/dns_records$/.test(path) && method === "GET") return reply(200, st.dns.filter(r => r.name === u.searchParams.get("name")));
    if ((m = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)\/settings$/.exec(path))) return reply(200, { bindings: st.bindings });
    if ((m = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)\/secrets$/.exec(path)) && method === "PUT") { st.puts.push({ account: m[1], worker: m[2], ...call.body }); st.secrets[call.body.name] = call.body.text; return reply(200, { name: call.body.name, type: call.body.type }); }
    if ((m = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)\/secrets\/([^/]+)$/.exec(path)) && method === "DELETE") {
      const name = decodeURIComponent(m[3]);
      if (!(name in st.secrets)) return reply(404, null, [{ code: 10056, message: "secret not found" }]);
      delete st.secrets[name]; st.deletes.push({ account: m[1], worker: m[2], name }); return reply(200, null);
    }
    if ((m = /^\/accounts\/([^/]+)\/r2\/buckets$/.exec(path)) && method === "POST") {
      if (st.buckets.includes(call.body.name)) return reply(409, null, [{ code: 10004, message: "The bucket you tried to create already exists, and you own it." }]);
      st.buckets.push(call.body.name); return reply(200, { name: call.body.name });
    }
    if ((m = /^\/accounts\/([^/]+)\/r2\/buckets\/([^/]+)\/domains\/managed$/.exec(path)) && method === "PUT") return reply(200, { bucketId: "b-1", domain: "pub-0000example.r2.dev", enabled: true });
    if ((m = /^\/accounts\/([^/]+)\/challenges\/widgets$/.exec(path)) && method === "GET") return reply(200, st.widgets.map(w => ({ name: w.name, sitekey: w.sitekey, domains: w.domains, mode: w.mode })));
    if ((m = /^\/accounts\/([^/]+)\/challenges\/widgets\/([^/]+)$/.exec(path)) && method === "GET") { const w = st.widgets.find(x => x.sitekey === decodeURIComponent(m[2])); return w ? reply(200, w) : reply(404, null, [{ message: "no widget" }]); }
    if ((m = /^\/accounts\/([^/]+)\/challenges\/widgets$/.exec(path)) && method === "POST") {
      const w = { ...call.body, sitekey: "test-sitekey-" + (st.widgets.length + 1), secret: "test-widget-secret-" + (st.widgets.length + 1) };
      st.widgets.push(w); return reply(200, w);
    }
    return reply(404, null, [{ message: "no such stand-in: " + method + " " + path }]);
  };
  return st;
}
const tryIt = async (fn) => { try { return { r: await fn() }; } catch (e) { return { e }; } };
const callsOf = (cf) => cf.calls.map(c => c.method + " " + c.path + c.search);

(async () => {
  const S = await import("./functions/_lib/cloudflareSetup.js");
  const cfg = { token: KEY, accountId: "acct-1", service: "opendecodesk" };

  console.log("=== What the key asks for and the names it uses ===");
  const perms = JSON.parse(new URL(S.cloudflareTokenLink()).searchParams.get("permissionGroupKeys"));
  ok("the key's link now also asks to edit Turnstile widgets, after the five it asked for before, and D1 (for the one-click update) last", perms.map(p => p.key + ":" + p.type).join() ===
    "workers_scripts:edit,workers_routes:edit,zone:read,dns:edit,workers_r2:edit,challenge_widgets:edit,d1:edit");
  ok("the key step on its own saves the key, the account, the Worker and (on a domain) the zone", S.CF_TOKEN_SECRET_NAMES.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME,CF_ZONE_ID");
  ok("the three buckets have the names wrangler.toml binds", JSON.stringify(S.R2_BUCKET_NAMES) === '{"IMAGES":"opendecodesk-images","RECEIPTS":"opendecodesk-receipts","DESIGNS":"opendecodesk-designs"}');
  ok("the bot check's widget is named for the app", S.TURNSTILE_WIDGET_NAME === "OpenDecoDesk");

  console.log("\n=== Every call has a time limit ===");
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  const timers = [], cleared = [];
  const watchTimers = () => {
    globalThis.setTimeout = (fn, ms) => { timers.push(ms); const t = realSetTimeout(fn, 0); return t; };
    globalThis.clearTimeout = (t) => { cleared.push(t); return realClearTimeout(t); };
  };
  const unwatchTimers = () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; };
  const never = () => new Promise(() => {});
  watchTimers();
  let a = await tryIt(() => S.cfTimedFetch_(never)("https://api.cloudflare.com/client/v4/x", {}));
  const b = await tryIt(() => S.cfTimedFetch_(never, 2500)("https://api.cloudflare.com/client/v4/x", {}));
  const c = await tryIt(() => S.cfTimedFetch_(never, -5)("https://api.cloudflare.com/client/v4/x", {}));
  const d = await tryIt(() => S.cfTimedFetch_(never, "soon")("https://api.cloudflare.com/client/v4/x", {}));
  unwatchTimers();
  ok("a call Cloudflare doesn't answer stops after 15 seconds and says to try again, in words for a shop owner", timers[0] === 15000 && a.e.code === "timeout" && a.e.userFacing === true &&
    a.e.message === "Cloudflare didn't answer within 15 seconds. Try again in a minute.");
  ok("a time limit can be given in milliseconds, and the message rounds it to seconds", timers[1] === 2500 && /within 3 seconds/.test(b.e.message));
  ok("a limit that isn't a positive number falls back to 15 seconds", timers[2] === 15000 && timers[3] === 15000 && /within 15 seconds/.test(c.e.message) && /within 15 seconds/.test(d.e.message));
  timers.length = 0; cleared.length = 0;
  watchTimers();
  const seen = [];
  const quick = async (url, init) => { seen.push([url, init.method]); return reply(200, { fine: true }); };
  const answered = await S.cfTimedFetch_(quick, 60000)("https://api.cloudflare.com/client/v4/y", { method: "PATCH" });
  const broken = await tryIt(() => S.cfTimedFetch_(async () => { throw new Error("network down"); }, 60000)("https://api.cloudflare.com/client/v4/z", {}));
  unwatchTimers();
  ok("an answer in time is passed through untouched, with the same address and request, and its timer cleared", answered.status === 200 && seen.length === 1 && seen[0][0] === "https://api.cloudflare.com/client/v4/y" && seen[0][1] === "PATCH" && cleared.length >= 1);
  ok("a failed connection comes back as it was, not as a time-out, and its timer is cleared too", broken.e.message === "network down" && broken.e.code === undefined && cleared.length >= 2);
  const swapped = []; const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { swapped.push(url); return reply(200, {}); };
  const lateBound = S.cfTimedFetch_(undefined, 60000);
  await lateBound("https://api.cloudflare.com/client/v4/one");
  globalThis.fetch = async (url) => { swapped.push("second:" + url); return reply(200, {}); };
  await lateBound("https://api.cloudflare.com/client/v4/two");
  globalThis.fetch = savedFetch;
  ok("with no fetch given, the global fetch is looked up on each call (so it can be swapped between calls)", swapped.join() === "https://api.cloudflare.com/client/v4/one,second:https://api.cloudflare.com/client/v4/two");

  console.log("\n=== Saving Worker secrets ===");
  let cf = cloudflare();
  const noCfg = await Promise.all([undefined, {}, { token: KEY, accountId: "acct-1" }, { token: KEY, service: "opendecodesk" }, { accountId: "acct-1", service: "opendecodesk" }]
    .map(x => tryIt(() => S.putWorkerSecrets(x, { SHIPPO_API_KEY: "test-key-for-stub" }, { fetch: cf.fetch }))));
  ok("without the key, the account or the Worker: Connect your Cloudflare account first, and Cloudflare isn't asked", noCfg.every(x => x.e.code === "needs_cloudflare" && x.e.userFacing &&
    x.e.message === "Connect your Cloudflare account first.") && cf.calls.length === 0);
  const badNames = await Promise.all(["shippo_key", "A", "1ABC", "SHIPPO-KEY", "X".repeat(65)].map(n => tryIt(() => S.putWorkerSecrets(cfg, { [n]: "v" }, { fetch: cf.fetch }))));
  ok("a name that isn't a setting name (capitals, digits and _, starting with a letter, 2 to 64 long) is a programming error, not a message for the owner",
    badNames.every(x => /^Not a setting name: /.test(x.e.message) && !x.e.userFacing) && cf.calls.length === 0);
  const goodLong = await tryIt(() => S.putWorkerSecrets(cfg, { ["X".repeat(64)]: "v" }, { fetch: cf.fetch, checkPlain: false }));
  ok("…a 64-letter name is still a name", goodLong.r && goodLong.r.saved.length === 1);
  cf = cloudflare();
  const noValues = await Promise.all([{ A_KEY: "" }, { A_KEY: 12 }, { A_KEY: null }].map(v => tryIt(() => S.putWorkerSecrets(cfg, v, { fetch: cf.fetch }))));
  ok("an empty or non-text value is refused before anything is saved", noValues.every(x => x.e.message === "No value for A_KEY" && !x.e.userFacing) && cf.calls.length === 0);

  cf = cloudflare();
  a = await tryIt(() => S.putWorkerSecrets({ ...cfg, service: "my worker" }, { SHIPPO_API_KEY: "test-key-for-stub-1", RESEND_API_KEY: "test-key-for-stub-2" }, { fetch: cf.fetch }));
  ok("it first reads the Worker's settings, then saves each value in the order given", JSON.stringify(callsOf(cf)) === JSON.stringify([
    "GET /accounts/acct-1/workers/scripts/my%20worker/settings", "PUT /accounts/acct-1/workers/scripts/my%20worker/secrets", "PUT /accounts/acct-1/workers/scripts/my%20worker/secrets"]));
  ok("…each one as a secret, name and value, and the answer lists what was saved", JSON.stringify(cf.puts.map(p => [p.name, p.text, p.type])) === JSON.stringify([["SHIPPO_API_KEY", "test-key-for-stub-1", "secret_text"], ["RESEND_API_KEY", "test-key-for-stub-2", "secret_text"]]) &&
    JSON.stringify(a.r) === '{"saved":["SHIPPO_API_KEY","RESEND_API_KEY"]}');
  ok("…every request goes to Cloudflare's API with the key as a bearer token and a JSON body (the read has none)", cf.calls.every(x => x.url.startsWith(BASE + "/accounts/") && x.auth === "Bearer " + KEY && x.ctype === "application/json") &&
    cf.calls[0].rawBody === undefined && typeof cf.calls[1].rawBody === "string");
  ok("…and the global fetch was never used", strayCalls.length === 0);

  cf = cloudflare(); cf.bindings.push({ name: "RESEND_API_KEY", type: "plain_text" }, { name: "SHIPPO_API_KEY", type: "plain_text" }, { name: "MAIL_FROM", type: "plain_text" });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { SHIPPO_API_KEY: "test-key-for-stub-1", RESEND_API_KEY: "test-key-for-stub-2", STRIPE_SECRET_KEY: "test-key-for-stub-3" }, { fetch: cf.fetch }));
  ok("a name the deploy config sets as a plain setting is refused before anything is saved, naming each one and pointing to npm run setup", a.e.code === "plain_setting" && a.e.userFacing &&
    a.e.message === "This site sets RESEND_API_KEY, SHIPPO_API_KEY in its deploy settings (wrangler.toml), so it can't be saved here. Change it with `npm run setup` instead." && cf.puts.length === 0);
  cf = cloudflare(); cf.bindings.push({ name: "MAIL_FROM", type: "plain_text" }, { name: "SHIPPO_API_KEY", type: "secret_text" });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { SHIPPO_API_KEY: "test-key-for-stub-1" }, { fetch: cf.fetch }));
  ok("…other plain settings, or the same name already a secret, don't stop it", a.r && a.r.saved.join() === "SHIPPO_API_KEY");
  cf = cloudflare(); cf.bindings.push({ name: "SHIPPO_API_KEY", type: "plain_text" });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { SHIPPO_API_KEY: "test-key-for-stub-1" }, { fetch: cf.fetch, checkPlain: false }));
  ok("with checkPlain off the settings aren't read and the value is saved straight away", a.r && a.r.saved.join() === "SHIPPO_API_KEY" && callsOf(cf).join() === "PUT /accounts/acct-1/workers/scripts/opendecodesk/secrets");

  cf = cloudflare(); cf.rules.push({ method: "GET", re: /\/settings$/, fn: () => reply(403, null, [{ code: 10000, message: "Authentication error" }]) });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { SHIPPO_API_KEY: "test-key-for-stub-1" }, { fetch: cf.fetch }));
  ok("the Worker's settings refused for the key: says so, and says to make the key again", a.e.userFacing && a.e.message ===
    "Couldn't find this site's Worker on Cloudflare: Authentication error. Make the key again with the button on this page: it asks for exactly the permissions needed." && cf.puts.length === 0);
  cf = cloudflare(); cf.rules.push({ method: "GET", re: /\/settings$/, fn: () => reply(404, null, [{ message: "This Worker does not exist on your account." }, { message: "" }, { message: "Check its name." }]) });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { SHIPPO_API_KEY: "test-key-for-stub-1" }, { fetch: cf.fetch }));
  ok("…a Worker that isn't there: Cloudflare's messages joined, ending in one full stop, and no make-the-key-again hint", a.e.message === "Couldn't find this site's Worker on Cloudflare: This Worker does not exist on your account.; Check its name." && cf.puts.length === 0);

  cf = cloudflare(); let putN = 0;
  cf.rules.push({ method: "PUT", re: /\/secrets$/, fn: () => (++putN === 2 ? reply(500, null, []) : null) });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { STRIPE_SECRET_KEY: "test-key-for-stub-1", STRIPE_WEBHOOK_SECRET: "test-key-for-stub-2", THIRD_ONE: "test-key-for-stub-3" }, { fetch: cf.fetch }));
  ok("a save that fails part way stops there and says which were saved before it", a.e.code === "secret_failed" && a.e.userFacing && JSON.stringify(a.e.saved) === '["STRIPE_SECRET_KEY"]' &&
    a.e.message === "Couldn't save STRIPE_WEBHOOK_SECRET on this site's Worker: HTTP 500. Saved before it: STRIPE_SECRET_KEY. Try again." && cf.puts.map(p => p.name).join() === "STRIPE_SECRET_KEY" && putN === 2);
  ok("…the values themselves are never in the message", !/test-key-for-stub/.test(a.e.message));
  cf = cloudflare();
  cf.rules.push({ method: "PUT", re: /\/secrets$/, fn: () => reply(403, null, [{ code: 10000, message: "Authentication error" }]) });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { STRIPE_SECRET_KEY: "test-key-for-stub-1" }, { fetch: cf.fetch }));
  ok("a first save refused for the key: says to make the key again, and nothing about what was saved before", JSON.stringify(a.e.saved) === "[]" &&
    a.e.message === "Couldn't save STRIPE_SECRET_KEY on this site's Worker: Authentication error. Make the key again with the button on this page: it asks for exactly the permissions needed. Try again.");
  cf = cloudflare();
  cf.rules.push({ method: "PUT", re: /\/secrets$/, fn: () => reply(200, null, [{ message: "quota reached" }], false) });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { STRIPE_SECRET_KEY: "test-key-for-stub-1" }, { fetch: cf.fetch, checkPlain: false }));
  ok("an answer of 200 that says success false is a failure too", a.e && a.e.code === "secret_failed" && /: quota reached\./.test(a.e.message));
  cf = cloudflare();
  cf.rules.push({ method: "PUT", re: /\/secrets$/, fn: () => ({ ok: false, status: 502, json: async () => { throw new Error("not JSON"); } }) });
  a = await tryIt(() => S.putWorkerSecrets(cfg, { STRIPE_SECRET_KEY: "test-key-for-stub-1" }, { fetch: cf.fetch, checkPlain: false }));
  ok("an answer that isn't JSON (a gateway page) is read as its status", a.e && /: HTTP 502\./.test(a.e.message));
  cf = cloudflare();
  a = await tryIt(() => S.putWorkerSecrets(cfg, {}, { fetch: cf.fetch, checkPlain: false }));
  const a2 = await tryIt(() => S.putWorkerSecrets(cfg, undefined, { fetch: cf.fetch, checkPlain: false }));
  ok("nothing to save saves nothing", a.r.saved.length === 0 && a2.r.saved.length === 0 && cf.calls.length === 0);
  watchTimers(); timers.length = 0;
  a = await tryIt(() => S.putWorkerSecrets(cfg, { SHIPPO_API_KEY: "test-key-for-stub-1" }, { fetch: never, timeoutMs: 4000 }));
  unwatchTimers();
  ok("a time limit passed in is used for its calls", timers[0] === 4000 && a.e.code === "timeout" && /within 4 seconds/.test(a.e.message));

  console.log("\n=== Removing Worker secrets ===");
  cf = cloudflare();
  a = await tryIt(() => S.deleteWorkerSecrets({ token: KEY, accountId: "acct-1" }, ["SHIPPO_API_KEY"], { fetch: cf.fetch }));
  ok("without the Worker: Connect your Cloudflare account first, and Cloudflare isn't asked", a.e.code === "needs_cloudflare" && a.e.userFacing && cf.calls.length === 0);
  a = await tryIt(() => S.deleteWorkerSecrets(cfg, ["SHIPPO_API_KEY", "shippo"], { fetch: cf.fetch }));
  ok("a name that isn't a setting name is refused before anything is removed", a.e.message === "Not a setting name: shippo" && !a.e.userFacing && cf.calls.length === 0);
  cf = cloudflare(); Object.assign(cf.secrets, { STRIPE_SECRET_KEY: "x", STRIPE_WEBHOOK_SECRET: "y", OTHER_KEPT: "z" });
  a = await tryIt(() => S.deleteWorkerSecrets({ ...cfg, service: "my worker" }, ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE", "STRIPE_WEBHOOK_SECRET"], { fetch: cf.fetch }));
  ok("each secret is removed in the order given, by its own address, with the key as a bearer token", JSON.stringify(callsOf(cf)) === JSON.stringify([
    "DELETE /accounts/acct-1/workers/scripts/my%20worker/secrets/STRIPE_SECRET_KEY", "DELETE /accounts/acct-1/workers/scripts/my%20worker/secrets/STRIPE_PUBLISHABLE",
    "DELETE /accounts/acct-1/workers/scripts/my%20worker/secrets/STRIPE_WEBHOOK_SECRET"]) && cf.calls.every(x => x.auth === "Bearer " + KEY && x.rawBody === undefined));
  ok("…one the Worker doesn't have is skipped and listed as missing, the others removed, and nothing else touched", JSON.stringify(a.r) ===
    '{"removed":["STRIPE_SECRET_KEY","STRIPE_WEBHOOK_SECRET"],"missing":["STRIPE_PUBLISHABLE"]}' && Object.keys(cf.secrets).join() === "OTHER_KEPT");
  cf = cloudflare(); Object.assign(cf.secrets, { A_KEY: "x", B_KEY: "y", C_KEY: "z" });
  cf.rules.push({ method: "DELETE", re: /\/B_KEY$/, fn: () => reply(500, null, [{ message: "internal error" }]) });
  a = await tryIt(() => S.deleteWorkerSecrets(cfg, ["A_KEY", "B_KEY", "C_KEY"], { fetch: cf.fetch }));
  ok("a removal that fails part way stops there and says which were removed before it", a.e.code === "secret_failed" && a.e.userFacing && JSON.stringify(a.e.removed) === '["A_KEY"]' &&
    a.e.message === "Couldn't remove B_KEY from this site's Worker: internal error. Removed before it: A_KEY. Try again." && "C_KEY" in cf.secrets && "B_KEY" in cf.secrets);
  cf = cloudflare(); cf.secrets.A_KEY = "x";
  cf.rules.push({ method: "DELETE", re: /\/secrets\//, fn: () => reply(401, null, [{ message: "Authentication error" }]) });
  a = await tryIt(() => S.deleteWorkerSecrets(cfg, ["A_KEY"], { fetch: cf.fetch }));
  ok("a first removal refused for the key: says to make the key again, and nothing about earlier removals", JSON.stringify(a.e.removed) === "[]" &&
    a.e.message === "Couldn't remove A_KEY from this site's Worker: Authentication error. Make the key again with the button on this page: it asks for exactly the permissions needed. Try again.");
  cf = cloudflare();
  a = await tryIt(() => S.deleteWorkerSecrets(cfg, undefined, { fetch: cf.fetch }));
  ok("no names removes nothing", JSON.stringify(a.r) === '{"removed":[],"missing":[]}' && cf.calls.length === 0);

  console.log("\n=== Connecting the key on its own (no domain) ===");
  const H = "opendecodesk.someone.workers.dev";
  const connect = (cf, token, opts = {}) => tryIt(() => S.connectCloudflareToken(token, { hostname: H, fetch: cf.fetch, ...opts }));
  cf = cloudflare();
  const refusedEarly = [await connect(cf, ""), await connect(cf, "   "), await connect(cf, undefined), await connect(cf, "not a key at all"), await connect(cf, "short-key"), await connect(cf, "x".repeat(201))];
  ok("no key, or something that isn't one: refused before Cloudflare is asked anything", refusedEarly.slice(0, 3).every(x => x.e.message === "Paste the key Cloudflare showed you." && x.e.userFacing) &&
    refusedEarly.slice(3).every(x => /^That doesn't look like a Cloudflare key/.test(x.e.message) && x.e.userFacing) && cf.calls.length === 0);
  a = await connect(cf, OTHER_KEY);
  ok("a key Cloudflare doesn't accept: code refused, and only the key check was asked", a.e.code === "refused" && a.e.userFacing &&
    a.e.message === "Cloudflare didn't accept that key. Copy it again, or make a new one with the button on this page." && callsOf(cf).join() === "GET /user/tokens/verify" && cf.calls[0].auth === "Bearer " + OTHER_KEY);
  cf = cloudflare(); cf.keys[KEY] = "disabled";
  a = await connect(cf, KEY);
  ok("…nor one Cloudflare knows but has switched off", a.e.code === "refused" && cf.puts.length === 0 && cf.calls.length === 1);
  cf = cloudflare(); cf.rules.push({ re: /^\/user\/tokens\/verify$/, fn: () => reply(200, null) });
  a = await connect(cf, KEY);
  ok("…nor an answer that doesn't say what the key is", a.e.code === "refused" && cf.puts.length === 0);

  cf = cloudflare(); cf.accounts = [{ id: "acct-0" }, {}, { id: "acct-1" }, { id: "acct-2" }]; cf.subdomains = { "acct-0": "other", "acct-1": "SOMEONE", "acct-2": "someone" };
  cf.rules.push({ re: /^\/accounts\/acct-0\/workers\/subdomain$/, fn: () => reply(200, { subdomain: "other" }) });
  a = await connect(cf, "  " + KEY + "\n", { hostname: "OpenDecoDesk.Someone.workers.dev." });
  ok("on the workers.dev address it finds the account whose workers.dev name is in the address, asking account by account and stopping there", a.r &&
    JSON.stringify(callsOf(cf).slice(0, 4)) === JSON.stringify(["GET /user/tokens/verify", "GET /accounts?per_page=50", "GET /accounts/acct-0/workers/subdomain", "GET /accounts/acct-1/workers/subdomain"]) &&
    !callsOf(cf).includes("GET /accounts/acct-2/workers/subdomain") && a.r.accountId === "acct-1" && a.r.service === "opendecodesk" && a.r.zoneId === "");
  ok("…then reads that Worker's settings once and saves the key, the account and the Worker as secrets, in that order (no zone on workers.dev)",
    JSON.stringify(callsOf(cf).slice(4)) === JSON.stringify(["GET /accounts/acct-1/workers/scripts/opendecodesk/settings", "PUT /accounts/acct-1/workers/scripts/opendecodesk/secrets",
      "PUT /accounts/acct-1/workers/scripts/opendecodesk/secrets", "PUT /accounts/acct-1/workers/scripts/opendecodesk/secrets"]) &&
    JSON.stringify(cf.puts.map(p => [p.name, p.text, p.type])) === JSON.stringify([["CF_API_TOKEN", KEY, "secret_text"], ["CF_ACCOUNT_ID", "acct-1", "secret_text"], ["CF_WORKER_NAME", "opendecodesk", "secret_text"]]));
  ok("…the key is trimmed before it is checked or saved, and sent as the bearer token every time", cf.calls.every(x => x.auth === "Bearer " + KEY));
  ok("…the answer lists what was saved, and carries the key only in cfg (for the caller's next step)", a.r.saved.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME" &&
    JSON.stringify(a.r.cfg) === JSON.stringify({ token: KEY, accountId: "acct-1", service: "opendecodesk" }) && !JSON.stringify({ ...a.r, cfg: undefined }).includes(KEY));
  ok("…and the global fetch was never used", strayCalls.length === 0);

  cf = cloudflare(); cf.accounts = [{ id: "acct-0" }, { id: "acct-1" }];
  cf.workerDomains.push({ hostname: "admin.example-club.com", service: "club-worker", zone_id: "zone-9", account: "acct-1" }, { hostname: "shop.example-club.com", service: "other", zone_id: "zone-9", account: "acct-1" });
  a = await connect(cf, KEY, { hostname: "Admin.Example-Club.com." });
  ok("on its own domain it finds the account with a Workers Custom Domain for the address, and takes the Worker and the zone from it", a.r &&
    callsOf(cf).includes("GET /accounts/acct-0/workers/domains?hostname=admin.example-club.com") && callsOf(cf).includes("GET /accounts/acct-1/workers/domains?hostname=admin.example-club.com") &&
    a.r.accountId === "acct-1" && a.r.service === "club-worker" && a.r.zoneId === "zone-9" && !callsOf(cf).some(x => /workers\/subdomain/.test(x)));
  ok("…and saves the zone too, last", cf.puts.map(p => p.name + "=" + p.text).join() === `CF_API_TOKEN=${KEY},CF_ACCOUNT_ID=acct-1,CF_WORKER_NAME=club-worker,CF_ZONE_ID=zone-9` &&
    a.r.saved.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME,CF_ZONE_ID" && cf.puts.every(p => p.worker === "club-worker" && p.account === "acct-1"));
  cf = cloudflare(); cf.workerDomains.push({ hostname: "admin.example-club.com", zone_id: "zone-9", account: "acct-1" });
  a = await connect(cf, KEY, { hostname: "admin.example-club.com" });
  ok("a custom domain record that doesn't name a Worker doesn't count", a.e.code === "wrong_account" && cf.puts.length === 0);
  cf = cloudflare(); cf.workerDomains.push({ hostname: "admin.example-club.com", service: "club-worker", account: "acct-1" });
  a = await connect(cf, KEY, { hostname: "admin.example-club.com" });
  ok("…one with no zone gives no zone, and none is saved", a.r && a.r.zoneId === "" && a.r.saved.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME");
  cf = cloudflare(); cf.accounts = [{ id: "acct-1" }, { id: "acct-2" }];
  cf.workerDomains.push({ hostname: "admin.example-club.com", service: "club-worker", zone_id: "zone-9", account: "acct-2" });
  cf.rules.push({ re: /^\/accounts\/acct-1\/workers\/domains$/, fn: () => reply(403, null, [{ message: "Authentication error" }]) });
  a = await connect(cf, KEY, { hostname: "admin.example-club.com" });
  ok("an account whose custom domains can't be read is passed over, not a failure", a.r && a.r.accountId === "acct-2");
  cf = cloudflare(); cf.accounts = [{ id: "acct-1" }, { id: "acct-2" }]; cf.subdomains = { "acct-2": "someone" };
  a = await connect(cf, KEY);
  ok("…the same for an account whose workers.dev name can't be read", a.r && a.r.accountId === "acct-2");

  cf = cloudflare(); cf.subdomains = { "acct-1": "someone-else" };
  a = await connect(cf, KEY);
  ok("a key that can't see this site's account: code wrong_account, says to make the key in that account, and nothing is saved", a.e.code === "wrong_account" && a.e.userFacing &&
    a.e.message === "This key can't see the Cloudflare account this site runs on. Make the key while signed in to that account, with the button on this page." && cf.puts.length === 0 && !callsOf(cf).some(x => /settings/.test(x)));
  cf = cloudflare(); cf.accounts = [];
  a = await connect(cf, KEY);
  ok("…the same with no account at all", a.e.code === "wrong_account" && cf.puts.length === 0);
  cf = cloudflare(); cf.rules.push({ re: /^\/accounts$/, fn: () => reply(403, null, [{ message: "Authentication error" }]) });
  a = await connect(cf, KEY);
  ok("accounts that can't be listed: says so, with the make-the-key-again hint for a refusal", a.e.userFacing && a.e.message ===
    "Couldn't list your Cloudflare accounts: Authentication error. Make the key again with the button on this page: it asks for exactly the permissions needed." && cf.puts.length === 0);
  cf = cloudflare(); cf.rules.push({ re: /^\/accounts$/, fn: () => reply(500, null, []) });
  a = await connect(cf, KEY);
  ok("…and without the hint for anything else", a.e.message === "Couldn't list your Cloudflare accounts: HTTP 500.");

  cf = cloudflare();
  a = await connect(cf, KEY, { accountId: "acct-1", service: "opendecodesk", zoneId: "zone-1" });
  ok("a site that already knows its account and Worker isn't looked up again: straight to its settings", a.r &&
    JSON.stringify(callsOf(cf).slice(0, 2)) === JSON.stringify(["GET /user/tokens/verify", "GET /accounts/acct-1/workers/scripts/opendecodesk/settings"]));
  ok("…and a zone the site already has is kept and not saved again", a.r.zoneId === "zone-1" && a.r.saved.join() === "CF_API_TOKEN,CF_ACCOUNT_ID,CF_WORKER_NAME");
  cf = cloudflare(); cf.accounts = [{ id: "acct-0" }, { id: "acct-1" }];
  a = await connect(cf, KEY, { accountId: "acct-1" });
  ok("with the account known but not the Worker, only that account is asked (the account list isn't read)", a.r && !callsOf(cf).includes("GET /accounts?per_page=50") &&
    !callsOf(cf).some(x => /acct-0/.test(x)) && callsOf(cf).includes("GET /accounts/acct-1/workers/subdomain") && a.r.service === "opendecodesk");
  cf = cloudflare(); cf.subdomains = { "acct-1": "someone-else" };
  a = await connect(cf, KEY, { accountId: "acct-1" });
  ok("…and if it doesn't match the address, the key can't see this site's account", a.e.code === "wrong_account");
  cf = cloudflare();
  a = await connect(cf, KEY, { service: "kept-name" });
  ok("with the Worker's name known but not the account, the account is found and the name kept", a.r && a.r.accountId === "acct-1" && a.r.service === "kept-name" &&
    callsOf(cf).includes("GET /accounts/acct-1/workers/scripts/kept-name/settings") && cf.puts.find(p => p.name === "CF_WORKER_NAME").text === "kept-name");
  cf = cloudflare(); cf.workerDomains.push({ hostname: "admin.example-club.com", service: "club-worker", zone_id: "zone-9", account: "acct-1" });
  a = await connect(cf, KEY, { hostname: "admin.example-club.com", zoneId: "zone-kept" });
  ok("a zone the site already has wins over the one found", a.r && a.r.zoneId === "zone-kept" && !a.r.saved.includes("CF_ZONE_ID"));

  cf = cloudflare(); cf.rules.push({ method: "GET", re: /\/settings$/, fn: () => reply(403, null, [{ message: "Authentication error" }]) });
  a = await connect(cf, KEY);
  ok("the Worker's settings refused: says so with the make-the-key-again hint, and nothing is saved", a.e.userFacing && a.e.message ===
    "Couldn't find this site's Worker on Cloudflare: Authentication error. Make the key again with the button on this page: it asks for exactly the permissions needed." && cf.puts.length === 0);
  cf = cloudflare(); cf.bindings.push({ name: "CF_API_TOKEN", type: "plain_text" });
  a = await connect(cf, KEY);
  ok("a site whose deploy settings set the key as a plain setting is sent to npm run setup, with nothing saved", a.e.code === "plain_setting" && a.e.userFacing &&
    a.e.message === "This site sets CF_API_TOKEN in its deploy settings (wrangler.toml). Change it with `npm run setup` instead." && cf.puts.length === 0);
  cf = cloudflare(); cf.bindings.push({ name: "CF_ACCOUNT_ID", type: "plain_text" }, { name: "CF_ZONE_ID", type: "plain_text" }, { name: "CF_API_TOKEN", type: "secret_text" });
  cf.workerDomains.push({ hostname: "admin.example-club.com", service: "club-worker", zone_id: "zone-9", account: "acct-1" });
  a = await connect(cf, KEY, { hostname: "admin.example-club.com" });
  ok("other names the deploy settings already set are left as they are, and the rest saved", a.r && a.r.saved.join() === "CF_API_TOKEN,CF_WORKER_NAME" &&
    cf.puts.map(p => p.name).join() === "CF_API_TOKEN,CF_WORKER_NAME" && callsOf(cf).filter(x => /settings$/.test(x)).length === 1);
  cf = cloudflare(); let n2 = 0; cf.rules.push({ method: "PUT", re: /\/secrets$/, fn: () => (++n2 === 2 ? reply(500, null, [{ message: "internal error" }]) : null) });
  a = await connect(cf, KEY);
  ok("a secret that fails to save part way comes back as that failure, saying what was saved", a.e.code === "secret_failed" && JSON.stringify(a.e.saved) === '["CF_API_TOKEN"]' &&
    /Couldn't save CF_ACCOUNT_ID/.test(a.e.message) && !a.e.message.includes(KEY));
  watchTimers(); timers.length = 0;
  a = await tryIt(() => S.connectCloudflareToken(KEY, { hostname: H, fetch: never, timeoutMs: 7000 }));
  unwatchTimers();
  ok("its calls have the time limit given", timers[0] === 7000 && a.e.code === "timeout");
  cf = cloudflare(); let seenTimeout = [];
  watchTimers(); timers.length = 0;
  a = await tryIt(() => S.connectCloudflareToken(KEY, { hostname: H, fetch: cf.fetch, timeoutMs: 9000 }));
  unwatchTimers(); seenTimeout = timers.slice();
  ok("…the secrets it saves too", a.r && seenTimeout.length === cf.calls.length && seenTimeout.every(ms => ms === 9000));

  console.log("\n=== The file storage buckets ===");
  cf = cloudflare();
  const noR2 = await Promise.all([undefined, { token: KEY }, { accountId: "acct-1" }].map(x => tryIt(() => S.ensureR2Buckets(x, { fetch: cf.fetch }))));
  ok("without the key or the account: Connect your Cloudflare account first, and Cloudflare isn't asked", noR2.every(x => x.e.code === "needs_cloudflare" && x.e.userFacing) && cf.calls.length === 0);
  a = await tryIt(() => S.ensureR2Buckets({ token: KEY, accountId: "acct-1" }, { fetch: cf.fetch }));
  ok("it makes the pictures, receipts and designs buckets, in that order, by name, on the account (the Worker isn't needed)", JSON.stringify(cf.calls.map(x => [x.method, x.path, x.body])) === JSON.stringify([
    ["POST", "/accounts/acct-1/r2/buckets", { name: "opendecodesk-images" }], ["POST", "/accounts/acct-1/r2/buckets", { name: "opendecodesk-receipts" }], ["POST", "/accounts/acct-1/r2/buckets", { name: "opendecodesk-designs" }]]) &&
    cf.calls.every(x => x.auth === "Bearer " + KEY));
  ok("…says each one was made, and without publicImages no public address is asked for", JSON.stringify(a.r) === JSON.stringify({ buckets: [
    { binding: "IMAGES", name: "opendecodesk-images", status: "created" }, { binding: "RECEIPTS", name: "opendecodesk-receipts", status: "created" }, { binding: "DESIGNS", name: "opendecodesk-designs", status: "created" }], publicBase: "", publicError: "" }));
  cf.calls.length = 0;
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch }));
  ok("run again, the buckets already there are kept (Cloudflare's 409)", a.r && a.r.buckets.every(x => x.status === "existed") && cf.buckets.length === 3);
  cf = cloudflare(); cf.buckets = ["opendecodesk-images"];
  cf.rules.push({ method: "POST", re: /\/r2\/buckets$/, fn: (m, x) => x.body.name === "opendecodesk-receipts" ? reply(400, null, [{ code: 10004, message: "conflict" }]) : null });
  cf.rules.push({ method: "POST", re: /\/r2\/buckets$/, fn: (m, x) => x.body.name === "opendecodesk-designs" ? reply(400, null, [{ code: 1, message: "You already own this bucket." }]) : null });
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch }));
  ok("…and so is one Cloudflare answers with its already-exists code, or with words saying it is already yours", a.r && a.r.buckets.map(x => x.status).join() === "existed,existed,existed");
  cf = cloudflare(); cf.rules.push({ method: "POST", re: /\/r2\/buckets$/, fn: () => reply(403, null, [{ code: 10042, message: "Please enable R2 through the Cloudflare Dashboard." }]) });
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch }));
  ok("R2 not yet switched on for the account: code r2_off, says where to switch it on, and stops at the first bucket", a.e.code === "r2_off" && a.e.userFacing &&
    a.e.message === "File storage (R2) isn't switched on for this Cloudflare account yet. Switch it on in Cloudflare (R2 in the menu; it asks for a payment method), then try again." && cf.calls.length === 1);
  cf = cloudflare(); cf.rules.push({ method: "POST", re: /\/r2\/buckets$/, fn: () => reply(400, null, [{ code: 7, message: "You must enable R2 first" }]) });
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch }));
  ok("…also when Cloudflare only says it in words", a.e.code === "r2_off");
  cf = cloudflare(); cf.rules.push({ method: "POST", re: /\/r2\/buckets$/, fn: (m, x) => x.body.name === "opendecodesk-receipts" ? reply(403, null, [{ code: 10000, message: "Authentication error" }]) : null });
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch }));
  ok("a bucket refused for the key: code r2_failed, names the bucket, says to make the key again, and stops there", a.e.code === "r2_failed" && a.e.userFacing &&
    a.e.message === "Couldn't make the bucket opendecodesk-receipts: Authentication error. Make the key again with the button on this page: it asks for exactly the permissions needed." && cf.calls.length === 2);
  cf = cloudflare(); cf.rules.push({ method: "POST", re: /\/r2\/buckets$/, fn: () => reply(400, null, [{ code: 10005, message: "The bucket name is not valid." }]) });
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch }));
  ok("…any other failure says Cloudflare's words, without the hint", a.e.code === "r2_failed" && a.e.message === "Couldn't make the bucket opendecodesk-images: The bucket name is not valid..");
  cf = cloudflare();
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch, names: { RECEIPTS: "example-club-receipts" } }));
  ok("other names can be given for some buckets, keeping the usual ones for the rest", a.r && a.r.buckets.map(x => x.binding + "=" + x.name).join() === "IMAGES=opendecodesk-images,RECEIPTS=example-club-receipts,DESIGNS=opendecodesk-designs");

  cf = cloudflare();
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch, publicImages: true }));
  ok("with publicImages the pictures bucket gets its public r2.dev address", a.r && a.r.publicBase === "https://pub-0000example.r2.dev" && a.r.publicError === "" &&
    JSON.stringify(cf.calls.slice(-1).map(x => [x.method, x.path, x.body])) === JSON.stringify([["PUT", "/accounts/acct-1/r2/buckets/opendecodesk-images/domains/managed", { enabled: true }]]));
  cf = cloudflare(); cf.rules.push({ method: "PUT", re: /domains\/managed$/, fn: () => reply(200, { domain: "PUB-ABC.R2.DEV" }) });
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch, publicImages: true, names: { IMAGES: "pictures here" } }));
  ok("…on the pictures bucket by its own name, with the address made lower case", a.r && a.r.publicBase === "https://pub-abc.r2.dev" && cf.calls.slice(-1)[0].path === "/accounts/acct-1/r2/buckets/pictures%20here/domains/managed");
  cf = cloudflare(); cf.rules.push({ method: "PUT", re: /domains\/managed$/, fn: () => reply(403, null, [{ message: "Authentication error" }]) });
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch, publicImages: true }));
  ok("an address that can't be given is reported, not thrown: the buckets are still made", a.r && a.r.buckets.length === 3 && a.r.publicBase === "" &&
    a.r.publicError === "Couldn't give the pictures bucket a public address: Authentication error.");
  cf = cloudflare(); cf.rules.push({ method: "PUT", re: /domains\/managed$/, fn: () => reply(200, { domain: "evil.example/<script>" }) });
  a = await tryIt(() => S.ensureR2Buckets(cfg, { fetch: cf.fetch, publicImages: true }));
  const a3 = await tryIt(() => { const cf2 = cloudflare(); cf2.rules.push({ method: "PUT", re: /domains\/managed$/, fn: () => reply(200, {}) }); return S.ensureR2Buckets(cfg, { fetch: cf2.fetch, publicImages: true }); });
  ok("…and an answer whose address isn't a plain host name, or has none, is not used", a.r.publicBase === "" && /^Couldn't give the pictures bucket a public address/.test(a.r.publicError) && a3.r.publicBase === "" && a3.r.publicError !== "");

  console.log("\n=== The bot check's widget ===");
  cf = cloudflare();
  const noTs = await Promise.all([undefined, { token: KEY }, { accountId: "acct-1" }].map(x => tryIt(() => S.ensureTurnstileWidget(x, { fetch: cf.fetch, domains: ["example-club.com"] }))));
  ok("without the key or the account: Connect your Cloudflare account first", noTs.every(x => x.e.code === "needs_cloudflare" && x.e.userFacing) && cf.calls.length === 0);
  const noDomain = [await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch })), await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["", "  ", null] }))];
  ok("without a domain: code needs_domain, connect the domain first, and Cloudflare isn't asked", noDomain.every(x => x.e.code === "needs_domain" && x.e.userFacing &&
    x.e.message === "Connect your domain first: the bot check is made for it.") && cf.calls.length === 0);
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: [" Example-Club.com ", "example-club.com", "shop.example-club.com"] }));
  ok("with no widget yet, it lists the widgets and then makes one: named for the app, for the domains (trimmed, lower case, once each), in Managed mode",
    JSON.stringify(cf.calls.map(x => [x.method, x.path + x.search, x.body])) === JSON.stringify([["GET", "/accounts/acct-1/challenges/widgets?per_page=50", undefined],
      ["POST", "/accounts/acct-1/challenges/widgets", { name: "OpenDecoDesk", domains: ["example-club.com", "shop.example-club.com"], mode: "managed" }]]) && cf.calls.every(x => x.auth === "Bearer " + KEY));
  ok("…and gives back its two keys, marked created", JSON.stringify(a.r) === '{"sitekey":"test-sitekey-1","secret":"test-widget-secret-1","status":"created"}');
  cf.calls.length = 0;
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
  ok("run again, the widget that covers the domain is reused: its keys read from it, nothing new made", JSON.stringify(a.r) === '{"sitekey":"test-sitekey-1","secret":"test-widget-secret-1","status":"reused"}' &&
    callsOf(cf).join() === "GET /accounts/acct-1/challenges/widgets?per_page=50,GET /accounts/acct-1/challenges/widgets/test-sitekey-1" && cf.widgets.length === 1);
  cf.calls.length = 0;
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com", "new.example-club.com"] }));
  ok("a widget that doesn't cover every domain isn't reused: a new one is made", a.r && a.r.status === "created" && a.r.sitekey === "test-sitekey-2" && cf.widgets.length === 2);
  cf = cloudflare(); cf.widgets.push({ name: "Someone Else", sitekey: "test-sitekey-x", secret: "test-widget-secret-x", domains: ["example-club.com"] }, { name: "OpenDecoDesk", sitekey: "test-sitekey-y", secret: "test-widget-secret-y", domains: ["EXAMPLE-CLUB.COM"] });
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
  ok("only a widget with the app's name is reused (its domains compared without case)", a.r && a.r.status === "reused" && a.r.sitekey === "test-sitekey-y");
  cf = cloudflare(); cf.widgets.push({ name: "Example Club bot check", sitekey: "test-sitekey-c", secret: "test-widget-secret-c", domains: ["example-club.com"] });
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"], name: "Example Club bot check" }));
  const madeNamed = await tryIt(() => { const cf2 = cloudflare(); return S.ensureTurnstileWidget(cfg, { fetch: cf2.fetch, domains: ["example-club.com"], name: "Example Club bot check" }).then(r => ({ r, body: cf2.calls[1].body })); });
  ok("another name can be given, both to find and to make the widget", a.r.status === "reused" && a.r.sitekey === "test-sitekey-c" && madeNamed.r.body.name === "Example Club bot check");
  cf = cloudflare(); cf.widgets.push({ name: "OpenDecoDesk", sitekey: "test-sitekey-z", domains: ["example-club.com"] });
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
  ok("a widget whose secret Cloudflare doesn't give back is not reused: a new one is made", a.r && a.r.status === "created" && callsOf(cf).filter(x => x.startsWith("POST")).length === 1);
  cf = cloudflare(); cf.widgets.push({ name: "OpenDecoDesk", sitekey: "test-sitekey-z", secret: "test-widget-secret-z", domains: ["example-club.com"] });
  cf.rules.push({ method: "GET", re: /\/challenges\/widgets\/.+$/, fn: () => reply(500, null, []) });
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
  ok("…nor one that can't be read", a.r && a.r.status === "created");
  cf = cloudflare(); cf.widgets.push({ name: "OpenDecoDesk", domains: ["example-club.com"] });
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
  ok("…nor one listed without its site key (it isn't asked for)", a.r && a.r.status === "created" && !callsOf(cf).some(x => /widgets\/undefined/.test(x)));

  for (const st of [401, 403]) {
    cf = cloudflare(); cf.rules.push({ method: "GET", re: /\/challenges\/widgets$/, fn: () => reply(st, null, [{ message: "Authentication error" }]) });
    a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
    ok(`a key without the Turnstile permission (${st} on the list): code turnstile_permission, says to make the key again or paste the two keys`, a.e.code === "turnstile_permission" && a.e.userFacing &&
      a.e.message === "Your Cloudflare key can't make the bot check. Make the key again with the button on this page (it now asks for Turnstile), or make the widget in Cloudflare (Turnstile → Add widget) and paste its two keys here." && cf.calls.length === 1);
  }
  cf = cloudflare(); cf.rules.push({ method: "GET", re: /\/challenges\/widgets$/, fn: () => reply(500, null, [{ message: "internal error" }]) });
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
  ok("a list that fails otherwise: code turnstile_failed, in Cloudflare's words, and nothing made", a.e.code === "turnstile_failed" && a.e.message === "Couldn't list your Turnstile widgets: internal error." && cf.calls.length === 1);
  for (const st of [401, 403]) {
    cf = cloudflare(); cf.rules.push({ method: "POST", re: /\/challenges\/widgets$/, fn: () => reply(st, null, [{ message: "Authentication error" }]) });
    a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
    ok(`making the widget refused for the key (${st}): turnstile_permission too`, a.e.code === "turnstile_permission");
  }
  cf = cloudflare(); cf.rules.push({ method: "POST", re: /\/challenges\/widgets$/, fn: () => reply(400, null, [{ message: "domain not allowed" }]) });
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
  ok("making the widget failing otherwise: turnstile_failed, in Cloudflare's words", a.e.code === "turnstile_failed" && a.e.message === "Couldn't make the bot check's widget: domain not allowed.");
  cf = cloudflare(); cf.rules.push({ method: "POST", re: /\/challenges\/widgets$/, fn: () => reply(200, { sitekey: "test-sitekey-only" }) });
  a = await tryIt(() => S.ensureTurnstileWidget(cfg, { fetch: cf.fetch, domains: ["example-club.com"] }));
  ok("a widget made but sent back without its secret: turnstile_failed, try again in a minute", a.e.code === "turnstile_failed" && a.e.message === "Cloudflare made the widget but didn't send its keys. Try again in a minute.");

  console.log("\n=== The domain step works as before ===");
  cf = cloudflare(); cf.calls.length = 0;
  globalThis.fetch = cf.fetch;                                          // the domain step uses the global fetch, as before
  a = await tryIt(() => S.connectCloudflare({ token: KEY, domain: "", hostname: H, signingSecret: "test-signing-secret-for-stub" }));
  ok("connecting the domain still attaches admin.<domain> through the global fetch, with no time limit wrapper needed", a.r && a.r.status === "connected" && a.r.adminHost === "admin.example-club.com" &&
    cf.domains.length === 1 && cf.domains[0].hostname === "admin.example-club.com" && cf.domains[0].service === "opendecodesk");
  ok("…and saves the signing secret first and ROOT_DOMAIN last, as before", cf.puts.map(p => p.name).join() === "SIGNING_SECRET,CF_API_TOKEN,CF_ACCOUNT_ID,CF_ZONE_ID,CF_WORKER_NAME,ROOT_DOMAIN" &&
    cf.puts[0].text === "test-signing-secret-for-stub" && cf.puts[5].text === "example-club.com");
  cf = cloudflare(); cf.calls.length = 0; globalThis.fetch = cf.fetch;
  a = await tryIt(() => S.connectCloudflare({ token: OTHER_KEY, domain: "", hostname: H }));
  ok("…a refused key still says Cloudflare's own words there", /didn't accept that key \(Invalid API Token\)/.test(a.e.message));
  globalThis.fetch = async (url) => { strayCalls.push(String(url)); throw new Error("the real fetch must not be used here"); };
  await S.disableWorkersDev(cfg).catch(() => {});
  ok("switching workers.dev off still goes through the global fetch", strayCalls.length === 1 && strayCalls[0] === BASE + "/accounts/acct-1/workers/scripts/opendecodesk/subdomain");
})().catch(e => { console.log("test453 crashed", e && e.stack); ok("test453 ran to the end", false); });
