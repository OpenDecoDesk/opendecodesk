/**
 * Service keys set from the app (Get started, phase 11): Stripe, Shippo, Resend, the bot check (Turnstile), file storage
 * (R2), the mailbox key (VENDOR_CREDENTIALS_KEY) and the Cloudflare key itself.
 *
 * Each key is checked with its service first, then saved as a secret on this site's Worker through the owner's
 * Cloudflare key (cloudflareSetup.js putWorkerSecrets). A secret saved there makes a new version of the Worker, live
 * within seconds. Nothing is stored in the database, and no key leaves this file: the answers carry the mode ("test" /
 * "live") and the last 4 characters at most. The caller (orders.js saveServiceKey) asks for the password first and
 * writes the audit line.
 *
 * No database here. Every outside call goes through `opts.fetch` (default: the global fetch, looked up when called) with
 * a time limit, so tests can stand in for Stripe, Shippo, Resend and Cloudflare.
 */
import { putWorkerSecrets, deleteWorkerSecrets, connectCloudflareToken, ensureR2Buckets, ensureTurnstileWidget, workersDevParts, cloudflareTokenLink } from "./cloudflareSetup.js";

export const SERVICE_KEY_SERVICES = ["stripe", "shippo", "resend", "turnstile", "r2", "mailboxKey", "cloudflare"];
// The events the site reads (functions/api/stripe-webhook.js; docs/accounts-and-keys.md lists the same nine).
export const STRIPE_EVENTS_NEEDED = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed",
  "charge.refunded", "charge.dispute.created", "charge.dispute.closed", "payout.paid", "payout.failed", "refund.failed"];
const SK_CALL_MS = 15000;
const SK_MAX_KEY = 500;

function skError_(message, code) { const e = new Error(message); e.userFacing = true; if (code) e.code = code; return e; }
const skSet_ = (v) => v != null && String(v).trim() !== "";
// The last 4 characters of a key, for "ends …4242". Nothing for a value too short to keep the rest hidden.
export const skLast4 = (v) => { const s = String(v == null ? "" : v).trim(); return s.length >= 12 ? s.slice(-4) : ""; };
// A provider's message with anything key-like taken out (Stripe repeats part of a refused key).
const skScrub_ = (msg, key) => {
  let s = String(msg || "").slice(0, 300);
  if (key) s = s.split(String(key)).join("…");
  return s.replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9*]+/g, "…").replace(/\b(whsec|re|shippo_test|shippo_live)_[A-Za-z0-9*_]+/g, "…");
};
// A fetch with a time limit; `who` names the service in the message.
function skFetch_(f, who, ms) {
  const limit = Number(ms) > 0 ? Number(ms) : SK_CALL_MS;
  return (url, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(skError_(who + " didn't answer within " + Math.round(limit / 1000) + " seconds. Try again in a minute.", "timeout")), limit);
    Promise.resolve().then(() => (f || fetch)(url, init)).then((r) => { clearTimeout(timer); resolve(r); }, (e) => {
      clearTimeout(timer);
      reject(e && e.userFacing ? e : skError_(who + " couldn't be reached. Try again in a minute.", "unreachable"));
    });
  });
}
// The answer's JSON object, or {} when there's none to read (no body, not JSON, or JSON that isn't an object: null, a
// list, a string), so a field read off it is never a crash.
async function skJson_(res) {
  try { const d = await res.json(); return d && typeof d === "object" && !Array.isArray(d) ? d : {}; } catch (_) { return {}; }
}

// ---- Stripe ----------------------------------------------------------------------------------------------------------
export function stripeKeyMode(key) {
  const k = String(key || "").trim();
  return /^(sk|rk)_test_/.test(k) ? "test" : /^(sk|rk)_live_/.test(k) ? "live" : "";
}
async function stripeCall_(f, key, method, path, params) {
  const body = params ? new URLSearchParams(params).toString() : undefined;
  const res = await f("https://api.stripe.com" + path, { method, headers: Object.assign({ "Authorization": "Bearer " + key },
    body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), body });
  const data = await skJson_(res);
  return { status: res.status, ok: !!res.ok, data, message: (data && data.error && data.error.message) || ("HTTP " + res.status) };
}
// Checks a secret key with Stripe (GET /v1/account). → { mode, accountId, accountName }. Refuses a publishable key or a
// webhook secret with what to paste instead.
export async function checkStripeKey(key, opts = {}) {
  key = String(key || "").trim();
  if (!key) throw skError_("Paste the Stripe secret key.", "missing");
  if (/^pk_/.test(key)) throw skError_("This is a publishable key. Paste the secret key that starts sk_.", "publishable");
  if (/^whsec_/.test(key)) throw skError_("This is a webhook signing secret. Paste the secret key that starts sk_. The webhook is made for you.", "wrong_kind");
  const mode = stripeKeyMode(key);
  if (!mode || !/^[A-Za-z0-9_]{20,255}$/.test(key)) throw skError_("That doesn't look like a Stripe secret key. It starts sk_test_ or sk_live_.", "wrong_kind");
  const f = skFetch_(opts.fetch, "Stripe", opts.timeoutMs);
  const r = await stripeCall_(f, key, "GET", "/v1/account");
  if (r.status === 401) throw skError_("Stripe says this key isn't valid. Copy it again from Stripe (Developers → API keys).", "refused");
  if (r.status === 403) throw skError_("Stripe says this key can't read your account. Use the standard secret key (it starts sk_), not a restricted one.", "restricted");
  if (!r.ok) throw skError_("Stripe answered with an error: " + skScrub_(r.message, key), "stripe_error");
  const a = r.data || {};
  const name = (a.settings && a.settings.dashboard && a.settings.dashboard.display_name) || (a.business_profile && a.business_profile.name) || "";
  return { mode, accountId: String(a.id || ""), accountName: String(name).slice(0, 100) };
}
const sameUrl_ = (a, b) => String(a || "").trim().toLowerCase().replace(/\/+$/, "") === String(b || "").trim().toLowerCase().replace(/\/+$/, "");
/**
 * ensureStripeWebhook(key, { url, canKeep, fetch }) — the webhook endpoint for `url`, with the nine events.
 *   One already there for the address is reused (its events set again) when `canKeep()` says the site already has its
 *   signing secret: → { status: "reused", id, secret: "" }. Stripe shows a secret only when an endpoint is made, so
 *   otherwise the old one is removed and a new one made: "replaced". None there: "created". Either way there is one
 *   endpoint for the address afterwards, never two.
 */
export async function ensureStripeWebhook(key, opts = {}) {
  const f = skFetch_(opts.fetch, "Stripe", opts.timeoutMs);
  const url = String(opts.url || "");
  if (!/^https:\/\/[a-z0-9.-]+\/api\/stripe-webhook$/i.test(url)) throw skError_("Connect your domain first: Stripe needs the site's own address.", "needs_domain");
  const found = [];
  let after = "";
  for (let page = 0; page < 10; page++) {
    const r = await stripeCall_(f, key, "GET", "/v1/webhook_endpoints?limit=100" + (after ? "&starting_after=" + encodeURIComponent(after) : ""));
    if (r.status === 401 || r.status === 403) throw skError_("Stripe says this key can't see its webhooks. Use the standard secret key (it starts sk_).", "restricted");
    if (!r.ok) throw skError_("Your Stripe webhooks couldn't be listed: " + skScrub_(r.message, key), "stripe_error");
    const list = (r.data && r.data.data) || [];
    for (const e of list) if (e && e.id && sameUrl_(e.url, url)) found.push(e);
    if (!r.data.has_more || !list.length) break;
    after = list[list.length - 1].id;
  }
  const events = STRIPE_EVENTS_NEEDED.map(e => ["enabled_events[]", e]);
  const keep = found.length && opts.canKeep ? await opts.canKeep() : false;
  if (keep) {
    const [first, ...extra] = found;
    const r = await stripeCall_(f, key, "POST", "/v1/webhook_endpoints/" + encodeURIComponent(first.id), [...events, ["disabled", "false"]]);
    if (!r.ok) throw skError_("Your Stripe webhook couldn't be updated: " + skScrub_(r.message, key), "stripe_error");
    for (const e of extra) await stripeCall_(f, key, "DELETE", "/v1/webhook_endpoints/" + encodeURIComponent(e.id));
    return { status: "reused", id: first.id, secret: "" };
  }
  for (const e of found) {
    const r = await stripeCall_(f, key, "DELETE", "/v1/webhook_endpoints/" + encodeURIComponent(e.id));
    if (!r.ok && r.status !== 404) throw skError_("Your old Stripe webhook couldn't be replaced: " + skScrub_(r.message, key), "stripe_error");
  }
  const r = await stripeCall_(f, key, "POST", "/v1/webhook_endpoints", [["url", url], ...events, ["description", "OpenDecoDesk"], ["metadata[app]", "opendecodesk"]]);
  if (!r.ok) throw skError_("The Stripe webhook couldn't be made: " + skScrub_(r.message, key), "stripe_error");
  const secret = String((r.data && r.data.secret) || "");
  if (!/^whsec_/.test(secret)) throw skError_("Stripe made the webhook but didn't send its signing secret. Try again.", "stripe_error");
  return { status: found.length ? "replaced" : "created", id: String(r.data.id || ""), secret };
}

// ---- Shippo ----------------------------------------------------------------------------------------------------------
export function shippoKeyMode(key) {
  const k = String(key || "").trim();
  return /^shippo_test_/.test(k) ? "test" : /^shippo_live_/.test(k) ? "live" : "";
}
// A cheap call that needs a valid key: one saved address. → { mode }.
export async function checkShippoKey(key, opts = {}) {
  key = String(key || "").trim();
  if (!key) throw skError_("Paste the Shippo key.", "missing");
  const mode = shippoKeyMode(key);
  if (!mode || !/^[A-Za-z0-9_]{16,200}$/.test(key)) throw skError_("That doesn't look like a Shippo key. It starts shippo_test_ or shippo_live_.", "wrong_kind");
  const f = skFetch_(opts.fetch, "Shippo", opts.timeoutMs);
  const res = await f("https://api.goshippo.com/addresses/?results=1", { method: "GET", headers: { "Authorization": "ShippoToken " + key } });
  if (res.status === 401 || res.status === 403) throw skError_("Shippo says this key isn't valid. Copy it again from Shippo (API → Developer keys).", "refused");
  if (!res.ok) { const d = await skJson_(res); throw skError_("Shippo answered with an error: " + skScrub_(d.detail || d.message || ("HTTP " + res.status), key), "shippo_error"); }
  return { mode };
}

// ---- Resend ----------------------------------------------------------------------------------------------------------
const EMAIL_RE_ = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/**
 * checkResendKey(key, { from, fetch }) — GET /domains. → { domains: [{ name, verified }] | null, restricted, fromVerified }
 * A "Sending access" key (the kind the docs recommend) can't list domains: it is accepted, with domains null.
 */
export async function checkResendKey(key, opts = {}) {
  key = String(key || "").trim();
  if (!key) throw skError_("Paste the Resend key.", "missing");
  if (!/^re_[A-Za-z0-9_]{8,200}$/.test(key)) throw skError_("That doesn't look like a Resend key. It starts re_.", "wrong_kind");
  const f = skFetch_(opts.fetch, "Resend", opts.timeoutMs);
  const res = await f("https://api.resend.com/domains", { method: "GET", headers: { "Authorization": "Bearer " + key } });
  const d = await skJson_(res);
  let domains = null, restricted = false;
  if (res.ok && !Array.isArray(d.data)) throw skError_("Resend's answer couldn't be read. Try again in a minute.", "resend_error");
  if (res.ok) domains = d.data.map(x => ({ name: String((x && x.name) || "").toLowerCase(), verified: !!x && x.status === "verified" }));
  else if (res.status === 401 && (d.name === "restricted_api_key" || /restricted|only send/i.test(String(d.message || "")))) restricted = true;
  else if (res.status === 400 || res.status === 401 || res.status === 403) throw skError_("Resend says this key isn't valid. Copy it again from Resend (API keys).", "refused");
  else throw skError_("Resend answered with an error: " + skScrub_(d.message || ("HTTP " + res.status), key), "resend_error");
  const from = String(opts.from || "").trim().toLowerCase();
  const fromDomain = from.includes("@") ? from.split("@").pop() : "";
  const fromVerified = domains && fromDomain ? domains.some(x => x.verified && x.name === fromDomain) : null;
  return { domains, restricted, fromVerified };
}

// ---- Turnstile (pasted keys) -----------------------------------------------------------------------------------------
// The secret is checked with Cloudflare's own check: a made-up answer is refused either way, but a wrong secret is
// refused for the secret.
export async function checkTurnstileKeys(siteKey, secret, opts = {}) {
  siteKey = String(siteKey || "").trim(); secret = String(secret || "").trim();
  if (!siteKey || !secret) throw skError_("Paste both keys: the site key and the secret key.", "missing");
  if (!/^[A-Za-z0-9_-]{6,100}$/.test(siteKey) || !/^[A-Za-z0-9_-]{10,200}$/.test(secret)) throw skError_("Those don't look like Turnstile keys. Copy them again from Cloudflare (Turnstile → your widget).", "wrong_kind");
  if (siteKey === secret) throw skError_("The site key and the secret key are the same. Copy each one again.", "wrong_kind");
  const f = skFetch_(opts.fetch, "Cloudflare Turnstile", opts.timeoutMs);
  const res = await f("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ secret, response: "opendecodesk-key-check" }).toString() });
  const d = await skJson_(res);
  const codes = (d && d["error-codes"]) || [];
  if (codes.includes("invalid-input-secret") || codes.includes("missing-input-secret")) throw skError_("Cloudflare says this secret key isn't valid. Copy it again from Turnstile → your widget.", "refused");
  if (!res.ok && !codes.length) throw skError_("Cloudflare Turnstile answered with an error (HTTP " + res.status + "). Try again in a minute.", "turnstile_error");
  return { ok: true };
}

// ---- Status and saving -----------------------------------------------------------------------------------------------
// The Worker the keys are saved on: the Cloudflare key, its account and the Worker's name (or the workers.dev address).
function skWorkerCfg_(env, hostname) {
  const here = workersDevParts(hostname);
  const service = String(env.CF_WORKER_NAME || "").trim() || (here ? here.worker : "");
  return skSet_(env.CF_API_TOKEN) && skSet_(env.CF_ACCOUNT_ID) && service ? { token: String(env.CF_API_TOKEN).trim(), accountId: String(env.CF_ACCOUNT_ID).trim(), service } : null;
}

/**
 * serviceKeysStatus(env, { hostname, rootDomain }) — what each service has, for Get started's key panels. Never a key:
 *   { services: { <service>: { set, mode: "test"|"live"|"", last4, ready, needs: "cloudflare"|"domain"|"" } }, tokenLink }
 *   needs "cloudflare": connect the Cloudflare account first; "domain": Stripe and the made widget need the site's domain.
 */
export function serviceKeysStatus(env, opts = {}) {
  env = env || {};
  const cf = !!skWorkerCfg_(env, opts.hostname);
  const domain = !!String(opts.rootDomain || "").trim();
  const needs = (svc) => svc === "cloudflare" ? "" : !cf ? "cloudflare" : (!domain && svc === "stripe") ? "domain" : "";
  const row = (svc, set, mode, last4, ready) => ({ set: !!set, mode: mode || "", last4: last4 || "", ready: !!ready, needs: needs(svc) });
  const sk = String(env.STRIPE_SECRET_KEY || "").trim();
  const images = !!env.IMAGES, receipts = !!env.RECEIPTS, designs = !!env.DESIGNS;
  return {
    services: {
      stripe: row("stripe", sk, stripeKeyMode(sk), skLast4(sk), sk && skSet_(env.STRIPE_WEBHOOK_SECRET)),
      shippo: row("shippo", skSet_(env.SHIPPO_API_KEY), shippoKeyMode(env.SHIPPO_API_KEY), skLast4(env.SHIPPO_API_KEY), skSet_(env.SHIPPO_API_KEY)),
      resend: row("resend", skSet_(env.RESEND_API_KEY), "", skLast4(env.RESEND_API_KEY), skSet_(env.RESEND_API_KEY)),
      turnstile: row("turnstile", skSet_(env.TURNSTILE_SITE_KEY) || skSet_(env.TURNSTILE_SECRET_KEY), "", skLast4(env.TURNSTILE_SITE_KEY),
        skSet_(env.TURNSTILE_SITE_KEY) && skSet_(env.TURNSTILE_SECRET_KEY)),
      r2: row("r2", images || receipts || designs, "", "", images && receipts && designs && skSet_(env.R2_PUBLIC_BASE)),
      mailboxKey: row("mailboxKey", skSet_(env.VENDOR_CREDENTIALS_KEY), "", "", String(env.VENDOR_CREDENTIALS_KEY || "").length >= 16),
      cloudflare: row("cloudflare", skSet_(env.CF_API_TOKEN), "", skLast4(env.CF_API_TOKEN), cf),
    },
    tokenLink: cloudflareTokenLink(),
  };
}

const R2_REMAINING_ = "The buckets are ready, but this version of the site doesn't use them yet. In your copy of the site on GitHub, open wrangler.toml and find the two lines with \"npm run setup: file storage\". Remove the # and the space after it from the start of every line between them: the three [[r2_buckets]] lines, and the binding and bucket_name lines under each. Leave the two lines themselves as they are. Cloudflare then builds the site again with them. A site installed from the command line: run `npm run setup` again instead.";

/**
 * saveServiceKeyValue(env, req, opts) checks a key and saves it (with what goes with it) as Worker secrets.
 *   req   { service, key, siteKey (Turnstile, pasted), from (Resend's sender address, optional), hostname (this request's
 *           address), rootDomain ("" without one), adminHost ("admin.<domain>", "" without a domain) }
 *   opts  { fetch, timeoutMs }
 * → { service, mode, last4, names: [secrets saved], notes: [plain sentences], remaining: [what's still to do], … }
 *   plus: stripe { account, webhook: "created"|"reused"|"replaced" }, resend { domains, fromVerified }, turnstile { widget },
 *   r2 { buckets, bound }. Throws an Error with userFacing (and code) for anything the owner can fix.
 */
export async function saveServiceKeyValue(env, req, opts = {}) {
  env = env || {}; req = req || {};
  const service = String(req.service || "");
  if (!SERVICE_KEY_SERVICES.includes(service)) throw skError_("That service isn't recognized.", "unknown_service");
  const key = String(req.key == null ? "" : req.key).trim();
  if (key.length > SK_MAX_KEY) throw skError_("That is too long to be a key. Copy it again.", "wrong_kind");
  const io = { fetch: opts.fetch, timeoutMs: opts.timeoutMs };
  const notes = [], remaining = [];

  if (service === "cloudflare") {
    const r = await connectCloudflareToken(key, { hostname: req.hostname, accountId: env.CF_ACCOUNT_ID || "", service: env.CF_WORKER_NAME || "", zoneId: env.CF_ZONE_ID || "", ...io });
    return { service, mode: "", last4: skLast4(key), names: r.saved, notes, remaining };
  }
  const cfg = skWorkerCfg_(env, req.hostname);
  if (!cfg) throw skError_("Connect your Cloudflare account first: the keys are saved on the site through it.", "needs_cloudflare");
  const put = (values) => putWorkerSecrets(cfg, values, io);

  if (service === "stripe") {
    if (!req.adminHost) throw skError_("Connect your domain first (Your domain, in Global settings): Stripe needs the site's own address to tell it about payments.", "needs_domain");
    const check = await checkStripeKey(key, io);
    const old = String(env.STRIPE_SECRET_KEY || "").trim();
    // The site's signing secret still fits when the endpoint is the same Stripe account's, in the same mode.
    const canKeep = async () => {
      if (!skSet_(env.STRIPE_WEBHOOK_SECRET) || !old) return false;
      if (old === key) return true;
      if (stripeKeyMode(old) !== check.mode) return false;
      try { return (await checkStripeKey(old, io)).accountId === check.accountId; } catch (_) { return false; }
    };
    const hook = await ensureStripeWebhook(key, { url: "https://" + req.adminHost + "/api/stripe-webhook", canKeep, ...io });
    // The signing secret first: a key without it would take card payments that never reach their orders.
    const { saved } = await put(hook.secret ? { STRIPE_WEBHOOK_SECRET: hook.secret, STRIPE_SECRET_KEY: key } : { STRIPE_SECRET_KEY: key });
    if (check.mode === "test") notes.push("These are test keys: no real money moves. Switch to live keys when you are ready to take real payments.");
    return { service, mode: check.mode, last4: skLast4(key), names: saved, notes, remaining, account: check.accountName, webhook: hook.status };
  }

  if (service === "shippo") {
    const check = await checkShippoKey(key, io);
    const { saved } = await put({ SHIPPO_API_KEY: key });
    if (check.mode === "test") notes.push("This is a test key: rates come back, but labels bought with it aren't real.");
    return { service, mode: check.mode, last4: skLast4(key), names: saved, notes, remaining };
  }

  if (service === "resend") {
    const from = String(req.from || "").trim().toLowerCase();
    if (from && (!EMAIL_RE_.test(from) || from.length > 200)) throw skError_(`"${from.slice(0, 60)}" isn't an email address.`, "bad_from");
    const check = await checkResendKey(key, { from, ...io });
    const { saved } = await put(from ? { RESEND_API_KEY: key, EMAIL_FROM: from } : { RESEND_API_KEY: key });
    if (check.restricted) notes.push("This key can only send, so the sending domain couldn't be checked. Check it says Verified on Resend's Domains page.");
    else if (check.fromVerified === false) remaining.push("The sending domain isn't verified on Resend yet, so no email is sent until it is. Open Resend → Domains.");
    else if (check.domains && !check.domains.some(d => d.verified)) remaining.push("No domain is verified on Resend yet. Add yours on Resend's Domains page.");
    return { service, mode: "", last4: skLast4(key), names: saved, notes, remaining, domains: check.domains, fromVerified: check.fromVerified };
  }

  if (service === "turnstile") {
    const siteKey = String(req.siteKey == null ? "" : req.siteKey).trim();
    let widget, keys;
    if (key || siteKey) { await checkTurnstileKeys(siteKey, key, io); keys = { site: siteKey, secret: key }; widget = "pasted"; }
    else {
      if (!req.rootDomain) throw skError_("Connect your domain first (Your domain, in Global settings): the bot check is made for it.", "needs_domain");
      const w = await ensureTurnstileWidget(cfg, { domains: [req.rootDomain], ...io });
      keys = { site: w.sitekey, secret: w.secret }; widget = w.status;
    }
    // The site key first: the secret alone switches the check on with nothing to show, and every order is refused.
    const { saved } = await put({ TURNSTILE_SITE_KEY: keys.site, TURNSTILE_SECRET_KEY: keys.secret });
    return { service, mode: "", last4: skLast4(keys.site), names: saved, notes, remaining, widget };
  }

  if (service === "r2") {
    const made = await ensureR2Buckets(cfg, { publicImages: !skSet_(env.R2_PUBLIC_BASE), ...io });
    let names = [];
    if (made.publicBase) {
      try { names = (await put({ R2_PUBLIC_BASE: made.publicBase })).saved; }
      catch (e) { if (!e.userFacing) throw e; remaining.push(e.message); }
    } else if (made.publicError) remaining.push(made.publicError + " Give the pictures bucket a public address in Cloudflare (R2 → the bucket → Settings), then save it again here.");
    const bound = ["IMAGES", "RECEIPTS", "DESIGNS"].filter(b => !!env[b]);
    if (bound.length < 3) remaining.push(R2_REMAINING_);
    return { service, mode: "", last4: "", names, notes, remaining, buckets: made.buckets, bound };
  }

  // mailboxKey: made once. A new one would make the saved mailbox password and vendor logins unreadable.
  if (skSet_(env.VENDOR_CREDENTIALS_KEY)) throw skError_("The mailbox key is already set. It isn't replaced here: a new one would make the saved mailbox password and vendor logins unreadable.", "already_set");
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const value = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  const { saved } = await put({ VENDOR_CREDENTIALS_KEY: value });
  return { service, mode: "", last4: "", names: saved, notes, remaining };
}

// ---- Removing a key --------------------------------------------------------------------------------------------------
// The Worker secrets each service's Remove deletes, in order: the key that switches the service on goes first (Stripe's
// key before its signing secret, so no card is taken that can't reach its order; Turnstile's secret before its site key,
// so the check is never on with nothing to show). File storage and the mailbox key aren't removed here.
export const SERVICE_KEY_SECRETS = {
  stripe: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"],
  shippo: ["SHIPPO_API_KEY"],
  resend: ["RESEND_API_KEY"],
  turnstile: ["TURNSTILE_SECRET_KEY", "TURNSTILE_SITE_KEY"],
  cloudflare: ["CF_API_TOKEN"],
};
// Removes the webhook endpoints for `url` that `key` made. Best effort: → "removed" | "none" | "failed".
async function removeStripeWebhook_(key, url, io) {
  if (!key || !url) return { status: "none" };
  try {
    const f = skFetch_(io.fetch, "Stripe", io.timeoutMs);
    const found = [];
    let after = "";
    for (let page = 0; page < 10; page++) {
      const r = await stripeCall_(f, key, "GET", "/v1/webhook_endpoints?limit=100" + (after ? "&starting_after=" + encodeURIComponent(after) : ""));
      if (!r.ok) return { status: "failed", message: skScrub_(r.message, key) };
      const list = (r.data && r.data.data) || [];
      for (const e of list) if (e && e.id && sameUrl_(e.url, url)) found.push(e);
      if (!r.data.has_more || !list.length) break;
      after = list[list.length - 1].id;
    }
    if (!found.length) return { status: "none" };
    for (const e of found) {
      const r = await stripeCall_(f, key, "DELETE", "/v1/webhook_endpoints/" + encodeURIComponent(e.id));
      if (!r.ok && r.status !== 404) return { status: "failed", message: skScrub_(r.message, key) };
    }
    return { status: "removed" };
  } catch (e) { return { status: "failed", message: (e && e.userFacing && e.message) || "Stripe couldn't be reached" }; }
}

/**
 * removeServiceKeyValue(env, req, opts) deletes a service's key (and what goes with it) from the Worker's secrets.
 *   req   { service, hostname, adminHost ("admin.<domain>", "" without a domain) }   opts { fetch, timeoutMs }
 * → { service, names: [secrets removed], notes, webhook (Stripe: "removed"|"none"|"failed") }. Stripe's webhook endpoint
 *   for this site is removed too, best effort: a note says when it couldn't be. Throws a userFacing Error otherwise.
 */
export async function removeServiceKeyValue(env, req, opts = {}) {
  env = env || {}; req = req || {};
  const service = String(req.service || "");
  if (!SERVICE_KEY_SERVICES.includes(service)) throw skError_("That service isn't recognized.", "unknown_service");
  if (service === "mailboxKey") throw skError_("The mailbox key isn't removed here: without it the saved mailbox password and vendor logins can't be read.", "not_removable");
  if (service === "r2") throw skError_("File storage isn't removed here: it holds your pictures and files. Remove the buckets in Cloudflare (R2) if you mean to.", "not_removable");
  const cfg = skWorkerCfg_(env, req.hostname);
  if (!cfg) throw skError_("Connect your Cloudflare account first: keys are removed from the site through it.", "needs_cloudflare");
  const io = { fetch: opts.fetch, timeoutMs: opts.timeoutMs };
  const oldStripe = String(env.STRIPE_SECRET_KEY || "").trim();
  const { removed, missing } = await deleteWorkerSecrets(cfg, SERVICE_KEY_SECRETS[service], io);
  if (!removed.length) throw skError_("There's no key saved on the site to remove. A key set in wrangler.toml is removed there.", "not_set");
  const notes = [];
  if (missing.length) notes.push("Not saved on the site, so left as it is: " + missing.join(", ") + ".");
  if (service !== "stripe") return { service, names: removed, notes };
  const hook = await removeStripeWebhook_(oldStripe, req.adminHost ? "https://" + req.adminHost + "/api/stripe-webhook" : "", io);
  if (hook.status === "failed") notes.push("The Stripe webhook for this site couldn't be removed" + (hook.message ? " (" + hook.message + ")" : "") + ". Remove it in Stripe: Developers → Webhooks.");
  return { service, names: removed, notes, webhook: hook.status };
}
