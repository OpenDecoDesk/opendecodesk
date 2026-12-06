/**
 * The domain step of a Deploy-button install (Global settings → Your domain), all through Cloudflare's API
 * with one key the owner creates from a ready-made link (cloudflareTokenLink):
 *
 *   1. check the key, and find the owner's domain on the account (one domain is picked for them; with
 *      several they choose, so this may answer { status: "choose", zones })
 *   2. check the domain and this Worker are on the same account: the account's workers.dev subdomain is
 *      the one in the address the admin is open on (<worker>.<account>.workers.dev)
 *   3. attach admin.<domain> to this Worker (a Workers Custom Domain: Cloudflare makes the DNS record and
 *      the certificate; an existing DNS record there is refused, never overwritten)
 *   4. store the key and the ids as Worker secrets — CF_API_TOKEN, CF_ACCOUNT_ID, CF_ZONE_ID,
 *      CF_WORKER_NAME, and ROOT_DOMAIN last, the switch that makes the site use its domain — the same
 *      names the command-line installer uses, so "Automatic hostnames for new shops" works from then on.
 *      Before them, SIGNING_SECRET, when the site signs with one it keeps in the database (src/worker.js
 *      withSigningSecret): the same value, so links already sent keep working, and the database copy is
 *      deleted once the Worker has it.
 *
 * The caller (the connectCloudflare action in functions/api/orders.js) records the domain in the database
 * (the `site` setting, which the build reads) and attaches the hostnames of shops built before the domain.
 * The workers.dev address is switched off later (disableWorkersDev), once someone has signed in on
 * admin.<domain> — so a certificate that is slow to arrive can't lock the owner out.
 *
 * Nothing here logs or returns the key; errors say what to do, in words for a shop owner.
 */
import { ensureWorkerHostname } from "./customDomain.js";

const CF_SETUP_API = "https://api.cloudflare.com/client/v4";

// What the key may do. Workers Scripts: write this Worker's secrets and switch workers.dev off.
// Workers Routes + DNS: attach hostnames. Zone: find the domain. R2: the file storage buckets.
// Turnstile (challenge_widgets): make the bot check's widget (Get started → service keys). D1: the one-click update's
// restore point and full export of the database before it updates (selfUpdate.js; Global settings → Updates).
export const TOKEN_PERMISSIONS = [
  { key: "workers_scripts", type: "edit" },
  { key: "workers_routes", type: "edit" },
  { key: "zone", type: "read" },
  { key: "dns", type: "edit" },
  { key: "workers_r2", type: "edit" },
  { key: "challenge_widgets", type: "edit" },
  { key: "d1", type: "edit" },
];
export function cloudflareTokenLink() {
  return "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=" + encodeURIComponent(JSON.stringify(TOKEN_PERMISSIONS))
    + "&accountId=%2A&zoneId=all&name=" + encodeURIComponent("OpenDecoDesk");
}

// The secrets this step writes, in order (ROOT_DOMAIN last).
export const SETUP_SECRET_NAMES = ["CF_API_TOKEN", "CF_ACCOUNT_ID", "CF_ZONE_ID", "CF_WORKER_NAME", "ROOT_DOMAIN"];

// "<worker>.<account>.workers.dev" → { worker, account }; anything else → null.
export function workersDevParts(hostname) {
  const m = /^([a-z0-9-]+)\.([a-z0-9-]+)\.workers\.dev$/.exec(String(hostname || "").toLowerCase().replace(/\.$/, ""));
  return m ? { worker: m[1], account: m[2] } : null;
}

// What the owner typed as their domain: "https://www.MyShop.com/" → "myshop.com"; "" when it isn't one.
export function cleanDomain(raw) {
  const d = String(raw || "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "").replace(/^www\./, "");
  return /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d) ? d : "";
}

function setupError_(message, code) { const e = new Error(message); e.userFacing = true; if (code) e.code = code; return e; }

// `f`: the fetch to use (the service-keys steps pass one with a time limit; tests pass a stand-in). Default: fetch.
async function cfSetup_(token, method, path, body, f) {
  const res = await (f || fetch)(CF_SETUP_API + path, {
    method,
    headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && data.success !== false, data };
}
const cfSetupMessage_ = (r) => ((r.data && r.data.errors) || []).map(e => e.message).filter(Boolean).join("; ") || ("HTTP " + r.status);
// Cloudflare's own words, ending a sentence of ours: one full stop, never two.
const cfSetupSentence_ = (r) => cfSetupMessage_(r).replace(/[.\s]+$/, "") + ".";
const RECREATE_KEY = " Make the key again with the button on this page: it asks for exactly the permissions needed.";
const refused_ = (r) => (r.status === 401 || r.status === 403) ? RECREATE_KEY : "";

const ZONE_WAITING = (name) => `Cloudflare is still waiting for ${name} to point at it. At the company where you bought the domain, change its nameservers to the two Cloudflare shows for it (Cloudflare → Domains → ${name}). It can take up to a day; when it shows Active, come back and connect again.`;

/**
 * connectCloudflare({ token, domain, hostname, adminSubdomain, signingSecret })
 *   token     the key the owner pasted
 *   domain    the chosen domain, or "" to pick the only one
 *   hostname  the address this request came in on (must be this Worker's workers.dev address)
 *   signingSecret  the signing secret kept in the database, to save as the Worker's SIGNING_SECRET ("" for none)
 * → { status: "choose", zones: [{ name, active }] }  when there is more than one domain to pick from, or
 *   { status: "connected", rootDomain, adminHost, adminUrl, steps, cfg }  (cfg holds the key: for the caller
 *   to attach shop hostnames with, never to send back)
 */
export async function connectCloudflare({ token, domain, hostname, adminSubdomain = "admin", signingSecret = "" }) {
  token = String(token || "").trim();
  if (!token) throw setupError_("Paste the key Cloudflare showed you.");
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) throw setupError_("That doesn't look like a Cloudflare key: it is one line of letters, numbers, - and _. Copy it again from Cloudflare's page.");
  const here = workersDevParts(hostname);
  if (!here) throw setupError_("Do this step on the admin's workers.dev address (the one Cloudflare gave you when you deployed).");

  // 1. The key, and the domain.
  const verify = await cfSetup_(token, "GET", "/user/tokens/verify");
  if (!verify.ok || !verify.data.result || verify.data.result.status !== "active")
    throw setupError_("Cloudflare didn't accept that key (" + cfSetupMessage_(verify) + "). Copy it again, or make a new one with the button on this page.");
  let zone;
  const wanted = String(domain || "").trim() ? cleanDomain(domain) : "";
  if (String(domain || "").trim() && !wanted) throw setupError_(`"${domain}" isn't a domain name (it looks like myshop.com).`);
  if (wanted) {
    const r = await cfSetup_(token, "GET", "/zones?name=" + encodeURIComponent(wanted));
    if (!r.ok) throw setupError_("Couldn't look up your domain on Cloudflare: " + cfSetupSentence_(r) + refused_(r));
    zone = (r.data.result || []).find(z => String(z.name).toLowerCase() === wanted);
    if (!zone) throw setupError_(`${wanted} isn't on this Cloudflare account, or the key can't see it. Add it in Cloudflare (Domains → Add a domain) and connect again.`);
  } else {
    const r = await cfSetup_(token, "GET", "/zones?per_page=50");
    if (!r.ok) throw setupError_("Couldn't list your domains on Cloudflare: " + cfSetupSentence_(r) + refused_(r));
    const zones = r.data.result || [];
    if (!zones.length) throw setupError_("There is no domain on this Cloudflare account yet. Add yours in Cloudflare (Domains → Add a domain: Cloudflare walks you through it), then come back and connect again.", "no_zone");
    if (zones.length > 1) return { status: "choose", zones: zones.map(z => ({ name: String(z.name).toLowerCase(), active: z.status === "active" })).sort((a, b) => a.name.localeCompare(b.name)) };
    zone = zones[0];
  }
  const rootDomain = String(zone.name).toLowerCase();
  if (zone.status !== "active") throw setupError_(ZONE_WAITING(rootDomain), "zone_pending");
  const accountId = zone.account && zone.account.id;
  if (!accountId) throw setupError_("Cloudflare didn't say which account " + rootDomain + " is on. Try again in a minute.");

  // 2. Same account as this Worker?
  const sub = await cfSetup_(token, "GET", `/accounts/${accountId}/workers/subdomain`);
  if (!sub.ok) throw setupError_("Couldn't check this site's Cloudflare account: " + cfSetupSentence_(sub) + refused_(sub));
  if (String((sub.data.result || {}).subdomain || "").toLowerCase() !== here.account)
    throw setupError_(`${rootDomain} is on a different Cloudflare account from this site. Add the domain to the account this site runs on, or make the key while signed in to that account.`);
  const settings = await cfSetup_(token, "GET", `/accounts/${accountId}/workers/scripts/${encodeURIComponent(here.worker)}/settings`);
  if (!settings.ok) throw setupError_("Couldn't find this site's Worker on Cloudflare: " + cfSetupSentence_(settings) + refused_(settings));
  // SIGNING_SECRET first, when there is a stored one to move; ROOT_DOMAIN stays last.
  const names = signingSecret ? ["SIGNING_SECRET", ...SETUP_SECRET_NAMES] : SETUP_SECRET_NAMES;
  // A plain setting (in wrangler.toml [vars]) of the same name would clash with the secret.
  const plain = ((settings.data.result || {}).bindings || []).filter(b => b.type === "plain_text" && names.includes(b.name)).map(b => b.name);
  if (plain.length) throw setupError_(`This site already sets ${plain.join(", ")} in wrangler.toml. It was installed from the command line: change the domain with \`npm run setup\` instead.`);

  // 3. admin.<domain>
  const cfg = { token, accountId, zoneId: zone.id, service: here.worker };
  const adminHost = adminSubdomain + "." + rootDomain;
  const attached = await ensureWorkerHostname(cfg, adminHost);
  const steps = [adminHost + ": " + (attached.steps || []).join(", ")];

  // 4. The secrets; ROOT_DOMAIN last.
  const values = { SIGNING_SECRET: signingSecret, CF_API_TOKEN: token, CF_ACCOUNT_ID: accountId, CF_ZONE_ID: zone.id, CF_WORKER_NAME: here.worker, ROOT_DOMAIN: rootDomain };
  for (const name of names) {
    const r = await cfSetup_(token, "PUT", `/accounts/${accountId}/workers/scripts/${encodeURIComponent(here.worker)}/secrets`, { name, text: values[name], type: "secret_text" });
    if (!r.ok) throw setupError_(`Couldn't save the setting ${name} on this site's Worker: ${cfSetupMessage_(r)}.` + refused_(r) + " Nothing is lost: connect again.");
  }
  steps.push("saved on the Worker: " + names.join(", "));
  return { status: "connected", rootDomain, adminHost, adminUrl: "https://" + adminHost + "/", steps, cfg };
}

// Switches this Worker's workers.dev address (and its preview addresses) off. cfg as customDomainConfig gives it.
export async function disableWorkersDev(cfg) {
  const r = await cfSetup_(cfg.token, "POST", `/accounts/${cfg.accountId}/workers/scripts/${encodeURIComponent(cfg.service)}/subdomain`, { enabled: false, previews_enabled: false });
  if (!r.ok) throw setupError_("Couldn't switch the workers.dev address off: " + cfSetupSentence_(r) + refused_(r));
  return true;
}

// ---- Service keys (Get started, phase 11: functions/_lib/serviceKeys.js) ------------------------------------------
// The same Cloudflare key, used to save the other services' keys as Worker secrets, make the file storage buckets and
// the bot check's widget. Every call takes `opts.fetch` (tests pass a stand-in) and has a time limit. Nothing here logs
// or returns a key: the widget's secret goes back to serviceKeys.js only, to be saved as a secret.

const CF_CALL_MS = 15000;
// A fetch with a time limit. `f` is looked up when called, so a test can swap the global fetch between calls.
export function cfTimedFetch_(f, ms) {
  const limit = Number(ms) > 0 ? Number(ms) : CF_CALL_MS;
  return (url, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(setupError_("Cloudflare didn't answer within " + Math.round(limit / 1000) + " seconds. Try again in a minute.", "timeout")), limit);
    Promise.resolve().then(() => (f || fetch)(url, init)).then((r) => { clearTimeout(timer); resolve(r); }, (e) => { clearTimeout(timer); reject(e); });
  });
}
const cfErrorCodes_ = (r) => ((r.data && r.data.errors) || []).map(e => Number(e.code)).filter(Boolean);

// The secrets the key step writes when it is done on its own (no domain): the key, the account and the Worker. The
// zone id too when the site already answers on a domain of that account.
export const CF_TOKEN_SECRET_NAMES = ["CF_API_TOKEN", "CF_ACCOUNT_ID", "CF_WORKER_NAME", "CF_ZONE_ID"];

// The three file storage buckets wrangler.toml binds (IMAGES, RECEIPTS, DESIGNS), by their usual names.
export const R2_BUCKET_NAMES = { IMAGES: "opendecodesk-images", RECEIPTS: "opendecodesk-receipts", DESIGNS: "opendecodesk-designs" };
export const TURNSTILE_WIDGET_NAME = "OpenDecoDesk";

/**
 * putWorkerSecrets(cfg, { NAME: value, … }, opts) saves each value as a secret on this site's Worker, in the order given.
 *   cfg   { token, accountId, service }   (service: the Worker's name)
 *   opts  { fetch, checkPlain: true }     checkPlain first refuses a name the deploy config sets as a plain setting
 * Each secret saved makes a new version of the Worker; it is live within seconds. → { saved: [names] }.
 * A failure part way says which were saved (e.saved).
 */
export async function putWorkerSecrets(cfg, values, opts = {}) {
  const f = cfTimedFetch_(opts.fetch, opts.timeoutMs);
  if (!cfg || !cfg.token || !cfg.accountId || !cfg.service) throw setupError_("Connect your Cloudflare account first.", "needs_cloudflare");
  const names = Object.keys(values || {});
  for (const n of names) {
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(n)) throw new Error("Not a setting name: " + n);
    if (typeof values[n] !== "string" || !values[n]) throw new Error("No value for " + n);
  }
  const worker = `/accounts/${cfg.accountId}/workers/scripts/${encodeURIComponent(cfg.service)}`;
  if (opts.checkPlain !== false) {
    const settings = await cfSetup_(cfg.token, "GET", worker + "/settings", null, f);
    if (!settings.ok) throw setupError_("Couldn't find this site's Worker on Cloudflare: " + cfSetupSentence_(settings) + refused_(settings));
    const plain = ((settings.data.result || {}).bindings || []).filter(b => b.type === "plain_text" && names.includes(b.name)).map(b => b.name);
    if (plain.length) throw setupError_(`This site sets ${plain.join(", ")} in its deploy settings (wrangler.toml), so it can't be saved here. Change it with \`npm run setup\` instead.`, "plain_setting");
  }
  const saved = [];
  for (const name of names) {
    const r = await cfSetup_(cfg.token, "PUT", worker + "/secrets", { name, text: values[name], type: "secret_text" }, f);
    if (!r.ok) {
      const e = setupError_(`Couldn't save ${name} on this site's Worker: ${cfSetupMessage_(r)}.` + refused_(r) + (saved.length ? " Saved before it: " + saved.join(", ") + "." : "") + " Try again.", "secret_failed");
      e.saved = saved;
      throw e;
    }
    saved.push(name);
  }
  return { saved };
}

/**
 * deleteWorkerSecrets(cfg, [names], opts) removes each secret from this site's Worker, in the order given
 * (DELETE /accounts/{id}/workers/scripts/{name}/secrets/{secret}). One the Worker doesn't have (404) is skipped and
 * listed in `missing`. Each removal makes a new version of the Worker. → { removed: [names], missing: [names] }.
 * A failure part way says which were removed (e.removed).
 */
export async function deleteWorkerSecrets(cfg, names, opts = {}) {
  const f = cfTimedFetch_(opts.fetch, opts.timeoutMs);
  if (!cfg || !cfg.token || !cfg.accountId || !cfg.service) throw setupError_("Connect your Cloudflare account first.", "needs_cloudflare");
  for (const n of names || []) if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(n)) throw new Error("Not a setting name: " + n);
  const worker = `/accounts/${cfg.accountId}/workers/scripts/${encodeURIComponent(cfg.service)}`;
  const removed = [], missing = [];
  for (const name of names || []) {
    const r = await cfSetup_(cfg.token, "DELETE", worker + "/secrets/" + encodeURIComponent(name), null, f);
    if (r.status === 404) { missing.push(name); continue; }
    if (!r.ok) {
      const e = setupError_(`Couldn't remove ${name} from this site's Worker: ${cfSetupMessage_(r)}.` + refused_(r) + (removed.length ? " Removed before it: " + removed.join(", ") + "." : "") + " Try again.", "secret_failed");
      e.removed = removed;
      throw e;
    }
    removed.push(name);
  }
  return { removed, missing };
}

// The account (and Worker, and zone) this site runs on, as the key sees them. On the workers.dev address the account is
// the one whose workers.dev subdomain is in the address; on its own domain, the account with a Workers Custom Domain for
// the address. → { accountId, service, zoneId } or null.
async function cfAccountForHost_(token, hostname, f, onlyAccount) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  const here = workersDevParts(host);
  let accounts;
  if (onlyAccount) accounts = [{ id: onlyAccount }];
  else {
    const r = await cfSetup_(token, "GET", "/accounts?per_page=50", null, f);
    if (!r.ok) throw setupError_("Couldn't list your Cloudflare accounts: " + cfSetupSentence_(r) + refused_(r));
    accounts = r.data.result || [];
  }
  for (const a of accounts) {
    if (!a || !a.id) continue;
    if (here) {
      const sub = await cfSetup_(token, "GET", `/accounts/${a.id}/workers/subdomain`, null, f);
      if (sub.ok && String((sub.data.result || {}).subdomain || "").toLowerCase() === here.account) return { accountId: a.id, service: here.worker, zoneId: "" };
    } else {
      const d = await cfSetup_(token, "GET", `/accounts/${a.id}/workers/domains?hostname=` + encodeURIComponent(host), null, f);
      const rec = d.ok ? (d.data.result || []).find(x => String(x.hostname || "").toLowerCase() === host) : null;
      if (rec && rec.service) return { accountId: a.id, service: String(rec.service), zoneId: String(rec.zone_id || "") };
    }
  }
  return null;
}

/**
 * connectCloudflareToken(token, opts) — the key on its own, without the domain step (Get started's "Connect your
 * Cloudflare account"). Checks the key, finds this site's account and Worker, and saves CF_API_TOKEN, CF_ACCOUNT_ID and
 * CF_WORKER_NAME (CF_ZONE_ID too, on a site that already answers on its domain) as Worker secrets. A name the deploy
 * config already sets as a plain setting is left as it is.
 *   opts { hostname (the address this request came in on), accountId / service / zoneId (what the site already
 *          has, "" for none), fetch }
 * → { accountId, service, zoneId, saved: [names], cfg }   (cfg holds the key: for the caller's next step, never to send back)
 */
export async function connectCloudflareToken(token, opts = {}) {
  const f = cfTimedFetch_(opts.fetch, opts.timeoutMs);
  token = String(token || "").trim();
  if (!token) throw setupError_("Paste the key Cloudflare showed you.");
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) throw setupError_("That doesn't look like a Cloudflare key: it is one line of letters, numbers, - and _. Copy it again from Cloudflare's page.");
  const verify = await cfSetup_(token, "GET", "/user/tokens/verify", null, f);
  if (!verify.ok || !verify.data.result || verify.data.result.status !== "active")
    throw setupError_("Cloudflare didn't accept that key. Copy it again, or make a new one with the button on this page.", "refused");
  let accountId = String(opts.accountId || ""), service = String(opts.service || ""), zoneId = String(opts.zoneId || "");
  if (!accountId || !service) {
    const found = await cfAccountForHost_(token, opts.hostname, f, accountId || "");
    if (!found) throw setupError_("This key can't see the Cloudflare account this site runs on. Make the key while signed in to that account, with the button on this page.", "wrong_account");
    accountId = found.accountId; service = service || found.service; zoneId = zoneId || found.zoneId;
  }
  const settings = await cfSetup_(token, "GET", `/accounts/${accountId}/workers/scripts/${encodeURIComponent(service)}/settings`, null, f);
  if (!settings.ok) throw setupError_("Couldn't find this site's Worker on Cloudflare: " + cfSetupSentence_(settings) + refused_(settings));
  const plain = new Set(((settings.data.result || {}).bindings || []).filter(b => b.type === "plain_text").map(b => b.name));
  if (plain.has("CF_API_TOKEN")) throw setupError_("This site sets CF_API_TOKEN in its deploy settings (wrangler.toml). Change it with `npm run setup` instead.", "plain_setting");
  const values = { CF_API_TOKEN: token, CF_ACCOUNT_ID: accountId, CF_WORKER_NAME: service };
  if (zoneId && !opts.zoneId) values.CF_ZONE_ID = zoneId;
  for (const n of Object.keys(values)) if (n !== "CF_API_TOKEN" && plain.has(n)) delete values[n];
  const cfg = { token, accountId, service };
  const { saved } = await putWorkerSecrets(cfg, values, { fetch: opts.fetch, timeoutMs: opts.timeoutMs, checkPlain: false });
  return { accountId, service, zoneId, saved, cfg };
}

/**
 * ensureR2Buckets(cfg, opts) makes the three file storage buckets, keeping ones that are there already, and gives the
 * pictures bucket its public r2.dev address when `opts.publicImages` (the site shows product pictures from it).
 * → { buckets: [{ binding, name, status: "created" | "existed" }], publicBase: "https://…" | "", publicError }
 */
export async function ensureR2Buckets(cfg, opts = {}) {
  const f = cfTimedFetch_(opts.fetch, opts.timeoutMs);
  if (!cfg || !cfg.token || !cfg.accountId) throw setupError_("Connect your Cloudflare account first.", "needs_cloudflare");
  // opts.only: just these buckets ({ BINDING: name }), e.g. the one-click update's database backups (selfUpdate.js).
  const names = opts.only ? Object.assign({}, opts.only) : Object.assign({}, R2_BUCKET_NAMES, opts.names || {});
  const buckets = [];
  for (const binding of Object.keys(names)) {
    const name = names[binding];
    const r = await cfSetup_(cfg.token, "POST", `/accounts/${cfg.accountId}/r2/buckets`, { name }, f);
    const codes = cfErrorCodes_(r), msg = cfSetupMessage_(r);
    if (r.ok) buckets.push({ binding, name, status: "created" });
    else if (r.status === 409 || codes.includes(10004) || /already exists|already own/i.test(msg)) buckets.push({ binding, name, status: "existed" });
    else if (codes.includes(10042) || /enable R2/i.test(msg)) throw setupError_("File storage (R2) isn't switched on for this Cloudflare account yet. Switch it on in Cloudflare (R2 in the menu; it asks for a payment method), then try again.", "r2_off");
    else throw setupError_(`Couldn't make the bucket ${name}: ${msg}.` + refused_(r), "r2_failed");
  }
  let publicBase = "", publicError = "";
  if (opts.publicImages && names.IMAGES) {
    const r = await cfSetup_(cfg.token, "PUT", `/accounts/${cfg.accountId}/r2/buckets/${encodeURIComponent(names.IMAGES)}/domains/managed`, { enabled: true }, f);
    const domain = r.ok ? String((r.data.result || {}).domain || "") : "";
    if (domain && /^[a-z0-9.-]+$/i.test(domain)) publicBase = "https://" + domain.toLowerCase();
    else publicError = "Couldn't give the pictures bucket a public address: " + cfSetupSentence_(r);
  }
  return { buckets, publicBase, publicError };
}

/**
 * ensureTurnstileWidget(cfg, { domains, fetch }) finds this site's Turnstile widget (named TURNSTILE_WIDGET_NAME and
 * covering the domains) or makes one, in Managed mode. → { sitekey, secret, status: "created" | "reused" }.
 * A key without the Turnstile permission is refused with code "turnstile_permission" (paste the two keys instead).
 */
export async function ensureTurnstileWidget(cfg, opts = {}) {
  const f = cfTimedFetch_(opts.fetch, opts.timeoutMs);
  if (!cfg || !cfg.token || !cfg.accountId) throw setupError_("Connect your Cloudflare account first.", "needs_cloudflare");
  const domains = [...new Set((opts.domains || []).map(d => String(d || "").trim().toLowerCase()).filter(Boolean))];
  if (!domains.length) throw setupError_("Connect your domain first: the bot check is made for it.", "needs_domain");
  const base = `/accounts/${cfg.accountId}/challenges/widgets`;
  const noPermission = () => setupError_("Your Cloudflare key can't make the bot check. Make the key again with the button on this page (it now asks for Turnstile), or make the widget in Cloudflare (Turnstile → Add widget) and paste its two keys here.", "turnstile_permission");
  const list = await cfSetup_(cfg.token, "GET", base + "?per_page=50", null, f);
  if (!list.ok) { if (list.status === 401 || list.status === 403) throw noPermission(); throw setupError_("Couldn't list your Turnstile widgets: " + cfSetupSentence_(list), "turnstile_failed"); }
  const mine = (list.data.result || []).find(w => w && w.name === (opts.name || TURNSTILE_WIDGET_NAME) && domains.every(d => (w.domains || []).map(x => String(x).toLowerCase()).includes(d)));
  if (mine && mine.sitekey) {
    const one = await cfSetup_(cfg.token, "GET", base + "/" + encodeURIComponent(mine.sitekey), null, f);
    const w = one.ok ? (one.data.result || {}) : {};
    if (w.sitekey && w.secret) return { sitekey: String(w.sitekey), secret: String(w.secret), status: "reused" };
  }
  const made = await cfSetup_(cfg.token, "POST", base, { name: opts.name || TURNSTILE_WIDGET_NAME, domains, mode: "managed" }, f);
  if (!made.ok) { if (made.status === 401 || made.status === 403) throw noPermission(); throw setupError_("Couldn't make the bot check's widget: " + cfSetupSentence_(made), "turnstile_failed"); }
  const w = made.data.result || {};
  if (!w.sitekey || !w.secret) throw setupError_("Cloudflare made the widget but didn't send its keys. Try again in a minute.", "turnstile_failed");
  return { sitekey: String(w.sitekey), secret: String(w.secret), status: "created" };
}
