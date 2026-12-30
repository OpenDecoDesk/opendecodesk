/**
 * Cloudflare Worker entry point.
 * ========================================================================
 * public/ is served as static assets; the API handlers live one per file in functions/api/*.js,
 * each exporting onRequestGet / onRequestPost / … (the Cloudflare Pages Functions convention).
 * This small router calls them, and a `scheduled` handler runs the daily roll-up.
 *
 *   - `[assets]` (wrangler.toml) serves public/ directly and only invokes this Worker for
 *     /api/* (run_worker_first), so page views cost no Worker invocation.
 *   - fetch(): /api/<name> → functions/api/<name>.js, calling onRequest<Method>(context) with the
 *     context shape Pages Functions use ({request, env, params, waitUntil, next, data}).
 *   - scheduled(): the daily roll-up, at the configured local hour (functions/_lib/schedule.js), and an
 *     hour before it the daily housekeeping: Stripe fees still to fill in, old vendor web-service logs,
 *     customers' design uploads no order used (functions/api/customer-design.js), and receipts and
 *     design / order / digital files whose form was never saved (functions/_lib/unsavedUploads.js). On the web
 *     (not the desktop program) it also asks GitHub, at most once a day, whether a newer web release is out
 *     (functions/_lib/updateCheck.js, Global settings → Updates).
 */

import * as adminTwoFa from "../functions/api/admin-2fa.js";
import * as adminPassword from "../functions/api/admin-password.js";
import * as adminSession from "../functions/api/admin-session.js";
import * as adminUsers from "../functions/api/admin-users.js";
import * as agent from "../functions/api/agent.js";
import * as catalog from "../functions/api/catalog.js";
import * as checkout from "../functions/api/checkout.js";
import * as customerDesign from "../functions/api/customer-design.js";
import { cleanUpVendorApiLog } from "../functions/_lib/vendorLog.js";
import { cleanUpUnsavedUploads } from "../functions/_lib/unsavedUploads.js";
import * as dailyDigest from "../functions/api/daily-digest.js";
import * as design from "../functions/api/design.js";
import * as download from "../functions/api/download.js";
import * as estimate from "../functions/api/estimate.js";
import * as imageProxy from "../functions/api/image-proxy.js";
import * as invoice from "../functions/api/invoice.js";
import * as orders from "../functions/api/orders.js";
import * as receipt from "../functions/api/receipt.js";
import * as shipping from "../functions/api/shipping.js";
import * as shippoLabel from "../functions/api/shippo-label.js";
import * as stripeWebhook from "../functions/api/stripe-webhook.js";
import * as uploadVerify from "../functions/api/upload-verify.js";
import * as upload from "../functions/api/upload.js";
import * as verify from "../functions/api/verify.js";
import * as unsubscribe from "../functions/api/unsubscribe.js";
import { automaticSync, migrationAlert } from "../functions/_lib/hybridHealth.js";
import { exchange } from "../functions/_lib/exchange.js";
import { sendDailyDigestEmail } from "../functions/_lib/email.js";
import { runCampaignQueue } from "../functions/_lib/campaigns.js";
import { recordSystemIssue, exchangeSide, resolveTimeZone, getDigestRun, ensureSigningSecret, cleanUpOrderPresence, runDatabase, workersQueryLimit } from "../functions/_lib/db.js";
import { getSettingRaw, setSettingRaw, dropStoredSigningSecret } from "../functions/_lib/db.js";
import { localHour, localDay, digestHour, housekeepingHour, scheduledJobDue, scheduledAttempt } from "../functions/_lib/schedule.js";
import { pendingMigrations } from "../functions/_lib/migrationCheck.js";
import { jsonResponse } from "../functions/_lib/http.js";
import { isDesktopEdition, desktopSuppliersOn, desktopEmailOn } from "../functions/_lib/hostConfig.js";
import { ensureDesktopReady } from "../functions/_lib/desktop.js";
import { fillMissingCardFees } from "../functions/_lib/stripeFees.js";
import { sendMissedDownloads } from "../functions/_lib/digital.js";
import { checkShippedDeliveries, checkBlankShipments } from "../functions/_lib/deliveryCheck.js";
import { checkSupplierShipments } from "../functions/_lib/supplierOrders.js";
import { runUpdateCheck } from "../functions/_lib/updateCheck.js";
import { WEB_VERSION } from "../functions/_lib/version.js";

// The send-agent relay's mailbox is a Durable Object (one globally consistent instance); the class must be
// exported from the Worker entry for the AGENT_MAILBOX binding in wrangler.toml.
export { AgentMailbox } from "../functions/_lib/agentMailbox.js";

export const ROUTES = {
  "admin-2fa": adminTwoFa,
  "admin-password": adminPassword,
  "admin-session": adminSession,
  "admin-users": adminUsers,
  "agent": agent,
  "catalog": catalog,
  "checkout": checkout,
  "customer-design": customerDesign,
  "daily-digest": dailyDigest,
  "design": design,
  "download": download,
  "estimate": estimate,
  "image-proxy": imageProxy,
  "invoice": invoice,
  "orders": orders,
  "receipt": receipt,
  "shipping": shipping,
  "shippo-label": shippoLabel,
  "stripe-webhook": stripeWebhook,
  "upload-verify": uploadVerify,
  "upload": upload,
  "verify": verify,
  "unsubscribe": unsubscribe,
};

const text = (body, status, extra = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...extra } });

// The handler for a method is named onRequestGet, onRequestPost, …; HEAD is served by the GET handler.
function handlerFor(mod, method) {
  const m = method === "HEAD" ? "Get" : method.charAt(0) + method.slice(1).toLowerCase();
  return mod["onRequest" + m] || mod.onRequest || null;
}

// A site with no SIGNING_SECRET of its own (a Deploy-button install, until its domain step saves the value as a
// Worker secret — functions/_lib/cloudflareSetup.js) signs with one it made and keeps in the database
// (ensureSigningSecret), read once per isolate. Every handler then sees env.SIGNING_SECRET as if it were set, with
// SIGNING_SECRET_FROM_DB saying where it came from (Setup status warns about it; the domain step copies it to the
// Worker). If the database can't be read, the env is passed on as it is. Once the Worker has the secret and it is
// the stored copy's value, the copy is deleted (tried once per isolate), so a copy of the database can't sign links.
let madeSigningSecret = null, storedCopyChecked = false;
export async function withSigningSecret(env) {
  if (!env || !env.DB) return env;
  if (env.SIGNING_SECRET) {
    if (!storedCopyChecked) {
      storedCopyChecked = true;
      try { await dropStoredSigningSecret(env.DB, env.SIGNING_SECRET); }
      catch (e) { console.error("Could not remove the stored copy of the signing secret:", e); }
    }
    return env;
  }
  try {
    if (!madeSigningSecret) madeSigningSecret = await ensureSigningSecret(env.DB);
    return madeSigningSecret ? { ...env, SIGNING_SECRET: madeSigningSecret, SIGNING_SECRET_FROM_DB: true } : env;
  } catch (e) { console.error("Could not read or make the signing secret:", e); return env; }
}

// The desktop edition's start-up step (functions/_lib/desktop.js), once per process: every request
// waits for the same promise, and a failure is retried by the next request.
let desktopReady_ = null;
function desktopReady(env) {
  if (!desktopReady_) desktopReady_ = ensureDesktopReady(env).catch((e) => { desktopReady_ = null; throw e; });
  return desktopReady_;
}

// Every API answer says not to guess its type; an answer to a read isn't to be kept unless its handler said how long
// (the catalog's stock, an image, a download keep what they set). A browser never keeps the answer to a POST or DELETE,
// and one marked no-store whose body the page doesn't read leaves the request open, so those aren't marked.
export function apiHeaders_(res, method = "GET") {
  if (!res || !res.headers || res.status === 101) return res;
  const out = new Response(res.body, res);
  if (!out.headers.has("X-Content-Type-Options")) out.headers.set("X-Content-Type-Options", "nosniff");
  if ((method === "GET" || method === "HEAD") && !out.headers.has("Cache-Control")) out.headers.set("Cache-Control", "no-store");
  return out;
}

export async function handleRequest(request, env, ctx) {
  if(env?.RESTORE_MAINTENANCE==="1" && !isDesktopEdition(env))
    return new Response("Website recovery in progress. Try again later.",{status:503,headers:{"Cache-Control":"no-store","Retry-After":"300"}});
  const url = new URL(request.url);
  if (isDesktopEdition(env)) {
    // The desktop program answers its own window only, by the name the request was really sent to: a header can make the
    // address above say localhost when a web page reached this computer under a name of its own (hostConfig.js classifyHost).
    const host = request.headers && request.headers.get("Host");
    if (host && !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) return text("Not found", 404);
  }
  if (isDesktopEdition(env) && env.DB) {
    try { await desktopReady(env); }
    catch (e) { console.error("Desktop start-up step failed:", e); return text("The database isn't ready. Close the program and open it again.", 503); }
  }
  const match = /^\/api\/([a-z0-9-]+)\/?$/.exec(url.pathname);
  const mod = match && Object.prototype.hasOwnProperty.call(ROUTES, match[1]) ? ROUTES[match[1]] : null;
  if (!mod) {
    // Not an API route. Static files are served by the assets layer before this Worker is called;
    // anything that still reaches us (an unknown /api/ path) is a 404.
    return text("Not found", 404);
  }
  if (isDesktopEdition(env) && env.HYBRID_WORKSPACE) {
    const route=match[1];
    // The migration has a disposable local database, never disposable external side effects.
    // Keep only the shell and sign-in requests. orders.js narrows actions separately.
    const allowed=route==="orders" || route==="admin-session" || route==="catalog" && ["GET","HEAD"].includes(request.method)
      || route==="admin-users" && (await request.clone().json().catch(()=>null))?.action==="me";
    if (!allowed) return apiHeaders_(Response.json({status:"error",message:"Finish or cancel the migration first."},{status:409}));
  }
  // Separate endpoints can also authorize a chargeable shipping label,
  // commit a quote or send a job to a production machine.
  if (["shippo-label","agent","estimate","verify","upload-verify"].includes(match[1]) &&
      typeof exchangeSide === "function" && env.DB && await exchangeSide(env.DB) === "web")
    return apiHeaders_(Response.json({ status: "error", message: "Managed on the paired desktop." }, { status: 403 }));
  const handler = handlerFor(mod, request.method);
  if (!handler) return text("Method not allowed", 405);
  // One view of the database for the whole request: the settings are read once and reads asked for together are one query,
  // to conserve our 50-call budget on Free. A few are kept back for what is written after the answer.
  // The desktop version has no such limit and uses its database as it is.
  if (env && env.DB && !isDesktopEdition(env)) env = { ...env, DB: runDatabase(env.DB, { max: workersQueryLimit(env) - 5 }) };
  env = await withSigningSecret(env);
  try {
    return apiHeaders_(await handler({
      request,
      env,
      params: {},
      data: {},
      waitUntil: (p) => ctx.waitUntil(p),
      passThroughOnException: () => ctx.passThroughOnException(),
      next: (req) => (env.ASSETS ? env.ASSETS.fetch(req || request) : text("Not found", 404)),
    }), request.method);
  } catch (e) {
    // A handler that throws (a bug, a database that refused a statement no one caught) would otherwise give
    // the runtime's bare 500 page, which the admin's and the shop's pages can't read, and leave the error only
    // in the Worker's log. The caller gets a plain JSON error (never the stack), and the error goes into the
    // next roll-up's system problems (recorded after the answer, so a database that is down can't hold it up).
    const route = match[1];
    console.error("/api/" + route + " failed:", e);
    const message = String((e && e.message) || e || "unknown error");
    const record = recordSystemIssue(env && env.DB, "api_error", route + ": " + message);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(record);
    else await record;
    const res = jsonResponse({ status: "error", message: "Something went wrong — it has been logged." }, 500);
    res.headers.set("Cache-Control", "no-store");
    return apiHeaders_(res, request.method);
  }
}

// The desktop program's roll-up is due when it is the roll-up's hour or later, in the business's time zone, and today's
// hasn't gone out (the program may be closed at the hour itself, so "on or after", not "at"). One that failed is tried
// again at the program's later runs that day, up to SCHEDULED_MAX_ATTEMPTS tries: the same record as on the web.
// Returns the record to save before the try, or null when none is due. The roll-up's own last-run record is read too: it
// is all an older version left behind (its one try counts), and it knows of a run whose record here couldn't be saved.
async function desktopRollUpTry_(env, when) {
  const tz = await resolveTimeZone(env), day = localDay(when, tz);
  const last = await getDigestRun(env.DB).catch(() => null);
  const ranToday = !!last && last.trigger === "scheduled" && !!last.at && localDay(new Date(last.at), tz) === day;
  if (ranToday && rollUpWent_(last)) return null;
  let entry = await scheduledEntry_(env, DIGEST_SCHEDULE_KEY);
  if (!entry || entry.day !== day) entry = ranToday ? { day, attempts: 1, ok: false } : { day: "" };
  return scheduledJobDue(entry, { hour: localHour(when, tz), jobHour: digestHour(env), day }) ? scheduledAttempt(entry, day) : null;
}
// Whether a scheduled roll-up run did all it had to: it completed, and a quiet morning's short email wasn't refused.
const rollUpWent_ = (run) => run.ok !== false && run.heartbeat !== "failed";

// The daily housekeeping (the tick an hour before the roll-up's — functions/_lib/schedule.js). Each job is
// on its own: one failing never stops the others. A failed clean-up is recorded, so the roll-up an hour
// later reports it.
async function runHousekeeping_(env, { firstTry = true } = {}) {
  const out = {};
  console.log("OpenDecoDesk web " + WEB_VERSION + ": daily housekeeping");   // which version is running, once a day in the log
  // Safety net: fill in Stripe fees the webhook couldn't read yet (see functions/_lib/stripeFees.js). Stripe refusing
  // (a revoked or restricted key) is one problem for the roll-up, however many payments it stopped, and only on the
  // day's first try: a retry an hour later would only meet the same refused key again.
  try {
    const f = await fillMissingCardFees(env);
    out.cardFees = f;
    if (f.filled) console.log("Filled Stripe fees on", f.filled, "of", f.checked, "card payments");
    const refused = f.errors || [];
    if (refused.length) {
      console.error("Stripe refused card fee lookups:", refused.join(" | "));
      if (firstTry) await recordSystemIssue(env.DB, "card_fees_failed", refused[0] + (refused.length > 1 ? ` (and ${refused.length - 1} more)` : ""));
    }
  } catch (e) { console.error("Filling missing Stripe fees failed:", e); out.cardFees = { error: String(e && e.message) }; await recordSystemIssue(env.DB, "card_fees_failed", "Card fees: " + (e && e.message)); }
  // Vendor web-service logs (vendorLog.js) older than 30 days: their payloads and rows go.
  try {
    const v = await cleanUpVendorApiLog(env);
    out.vendorLog = v;
    if (v.deleted) console.log("Deleted", v.deleted, "vendor API log entr" + (v.deleted === 1 ? "y" : "ies"), "older than 30 days");
  } catch (e) { console.error("Cleaning up the vendor API log failed:", e); out.vendorLog = { error: String(e && e.message) }; await recordSystemIssue(env.DB, "cleanup_failed", "Vendor API log: " + (e && e.message)); }
  // Customers' design uploads that never made it onto an order are deleted after 48 hours (a capped number a run).
  try {
    const c = await customerDesign.cleanUpCustomerDesigns(env);
    out.customerDesigns = c;
    if (c.deleted) console.log("Deleted", c.deleted, "customer design upload(s) no order used");
  } catch (e) { console.error("Cleaning up customer design uploads failed:", e); out.customerDesigns = { error: String(e && e.message) }; await recordSystemIssue(env.DB, "cleanup_failed", "Customer design uploads: " + (e && e.message)); }
  // Receipts and design / order / digital files uploaded more than 30 days ago that nothing in the database names
  // (their form was never saved): at most 1,000 a run, within a time limit; a missing bucket is skipped.
  try {
    const u = await cleanUpUnsavedUploads(env);
    out.unsavedUploads = u;
    if (u.deleted) console.log("Deleted", u.deleted, "upload(s) whose form was never saved");
    for (const m of u.errors || []) { console.error("Cleaning up unsaved uploads:", m); await recordSystemIssue(env.DB, "cleanup_failed", "Unsaved uploads: " + m); }
  } catch (e) { console.error("Cleaning up unsaved uploads failed:", e); out.unsavedUploads = { error: String(e && e.message) }; await recordSystemIssue(env.DB, "cleanup_failed", "Unsaved uploads: " + (e && e.message)); }
  return out;
}

// The scheduled jobs' records of the day ({day, attempts, ok} — functions/_lib/schedule.js), in global_settings.
// Not the roll-up's own last-run record (dailyDigestRun): a roll-up sent by hand overwrites that one.
const DIGEST_SCHEDULE_KEY = "dailyDigestScheduled";
const HOUSEKEEPING_SCHEDULE_KEY = "housekeepingScheduled";
async function scheduledEntry_(env, key) {
  try { const v = await getSettingRaw(env.DB, key); return v ? JSON.parse(v) : null; }
  catch (e) { return null; }
}
async function saveScheduledEntry_(env, key, entry) {
  try { await setSettingRaw(env.DB, key, JSON.stringify(entry)); }
  catch (e) { console.error("Could not save the scheduled run's record", key, e); }
}

const TRACKING_HOURS = 4;   // at most this many hours a day go to it, so campaigns always get their turn
// The rest of a morning's tracking checks (blanks on their way, deliveries, suppliers' shipment notices), in an hour of
// their own: only what hasn't been looked at yet today. Of the requests and database queries one run may make, blanks and
// deliveries each have a share of their own, and the supplier check gets what they leave. What nobody needed goes to the
// deliveries, then the blanks, still waiting. `more` when there is still some left.
const HOUR_REQUESTS = 38, HOUR_QUERIES_KEPT = 4;
const HOUR_SHARES = { blanks: 10, deliveries: 20 };   // lookups
const HOUR_BLANKS_LEAVE = 28;                          // queries: a label just picked up takes about 20 to mark shipped and email
async function finishTrackingChecks_(env) {
  if (typeof exchangeSide === "function" && env.DB && await exchangeSide(env.DB) === "web") return { more: false };
  const out = { requests: 0, more: false }, waiting = {}, keep = HOUR_QUERIES_KEPT, dueOnly = true;
  const run = async (what, check, share, keepBack = keep) => {
    const limit = Math.min(share, HOUR_REQUESTS - out.requests);
    try {
      const r = await check(env, { limit, keep: keepBack, dueOnly });
      out.requests += r.requests != null ? r.requests : (r.checked || 0) + (Array.isArray(r.errors) ? r.errors.length : 0);
      waiting[what] = !!r.more;
      return r;
    } catch (e) { out.requests += limit; console.error(what + " failed:", e); return {}; }
  };
  const left = () => HOUR_REQUESTS - out.requests, blanks = "Blank shipment check", deliveries = "Tracking check";
  await run(blanks, checkBlankShipments, HOUR_SHARES.blanks, keep + HOUR_BLANKS_LEAVE);
  await run(deliveries, checkShippedDeliveries, HOUR_SHARES.deliveries);
  const { added } = await run("Supplier shipment check", checkSupplierShipments, 15);
  if (waiting[deliveries] && left() > 0) await run(deliveries, checkShippedDeliveries, left());
  if ((added || waiting[blanks]) && left() > 0) await run(blanks, checkBlankShipments, left());   // the boxes suppliers just told of too
  out.more = Object.values(waiting).some(Boolean);
  return out;
}

// The scheduled roll-up. The cron wakes the Worker every hour (UTC); the tick that lands on the
// configured local hour runs it, so it goes out once a day at the same local time all year (and the
// tick an hour before runs the housekeeping above); a failed run is tried again on the next ticks. The
// time zone is the install's one zone: Global settings → Region, else TIMEZONE, else UTC.
//
// Email campaigns (migrations/0117): scheduled ones that are due start, and the next emails go. On the web only on a
// tick with neither job to do (22 of the day's 24), so campaign emails never use up the requests and database queries
// one run may make (50 of each on Cloudflare's Free plan) that the roll-up or the housekeeping needs.
export async function handleScheduled(event, env) {
  if(env?.RESTORE_MAINTENANCE==="1" && !isDesktopEdition(env)) return {ran:false,reason:"restore maintenance"};
  env = await withSigningSecret(env);
  // The queries this run makes are counted from here (withSigningSecret may have made three).
  if (env && env.DB && !isDesktopEdition(env)) env = { ...env, DB: runDatabase(env.DB, { scheduled: true, max: workersQueryLimit(env) - 3 }) };
  if (isDesktopEdition(env) && env.HYBRID_WORKSPACE) return { ran:false, reason:"migration workspace" };
  if (isDesktopEdition(env) && (event?.cron === "hybrid" || event?.cron === "hybrid-wake")) {
    await automaticSync(env, exchange, event.cron === "hybrid-wake");
    return {ran:true,desktop:true};
  }
  const runCampaigns = async () => {
    try { return await runCampaignQueue(env); }
    catch (e) { console.error("Email campaigns run failed:", e); return { error: String(e && e.message) }; }
  };
  // The desktop program has no such limits: its timer calls this with cron "campaigns", every minute while it is open,
  // for the campaigns alone, and its other runs send too.
  if (event && event.cron === "campaigns") return { ran: true, campaigns: await runCampaigns() };
  if (isDesktopEdition(env)) await runCampaigns();
  // Who has an order open (migrations/0126): rows a day old go, on every hourly tick (the desktop program's runs too).
  // One cheap statement; failing never stops the jobs below.
  if (env.DB) try { await cleanUpOrderPresence(env.DB); }
  catch (e) { console.error("Cleaning up who has orders open failed:", e); }
  // The desktop program has no cron: desktop/main.js calls this while it is open (a minute after it
  // opens, then every two hours). Of the jobs below only these apply there (no Stripe, no customer
  // uploads): carrier tracking with a Shippo key (both check functions also skip themselves while
  // Shipping is switched off), suppliers' shipment notices once supplier connections are turned on,
  // and — with email set up — the morning roll-up, at the first run on or after its hour each day.
  if (isDesktopEdition(env)) {
    const suppliers = desktopSuppliersOn(env);
    if (!env.SHIPPO_API_KEY && !suppliers && !desktopEmailOn(env)) return { ran: false, reason: "desktop edition, nothing online turned on" };
    const out = { ran: true, desktop: true };
    const rollUpTry = desktopEmailOn(env) ? await desktopRollUpTry_(env, new Date(event && event.scheduledTime ? event.scheduledTime : Date.now())) : null;
    if (rollUpTry) {
      // As on the web: the try counts even if the program is closed in the middle of it, and the day is done as soon as
      // the email is out.
      const markDone = () => saveScheduledEntry_(env, DIGEST_SCHEDULE_KEY, { ...rollUpTry, ok: true });
      await saveScheduledEntry_(env, DIGEST_SCHEDULE_KEY, rollUpTry);
      // The roll-up checks tracking and suppliers' shipment notices itself, before it writes.
      try {
        const res = await dailyDigest.runDailyDigest(env, "scheduled", { onSent: markDone });
        out.rollUp = await res.clone().json().catch(() => ({}));
        if (res.ok && rollUpWent_(out.rollUp)) await markDone();
        if (!res.ok) await recordSystemIssue(env.DB, "digest_failed", out.rollUp.message || ("HTTP " + res.status));
      } catch (e) {
        console.error("Daily roll-up crashed:", e);
        await recordSystemIssue(env.DB, "digest_failed", e && e.message);
        out.rollUp = { error: String(e && e.message) };
      }
      return out;
    }
    if (env.SHIPPO_API_KEY) {
      try { out.deliveries = await checkShippedDeliveries(env); }
      catch (e) { console.error("Tracking check failed:", e); out.deliveries = { error: String(e && e.message) }; }
      try { out.blankShipments = await checkBlankShipments(env); }
      catch (e) { console.error("Blank shipment check failed:", e); out.blankShipments = { error: String(e && e.message) }; }
    }
    if (suppliers) {
      try { out.supplierShipments = await checkSupplierShipments(env, { limit: 10 }); }
      catch (e) { console.error("Supplier shipment check failed:", e); out.supplierShipments = { error: String(e && e.message) }; }
      // The vendor web-service log (vendorLog.js) is only written with supplier connections on; entries older than
      // 30 days go here, as in the daily run below (this is the desktop program's only scheduled run).
      try { out.vendorLog = await cleanUpVendorApiLog(env); }
      catch (e) { console.error("Cleaning up the vendor API log failed:", e); out.vendorLog = { error: String(e && e.message) }; await recordSystemIssue(env.DB, "cleanup_failed", "Vendor API log: " + (e && e.message)); }
    }
    return out;
  }
  const when = new Date(event && event.scheduledTime ? event.scheduledTime : Date.now());
  // Is a newer web release out? At most once a day, with a short time limit; a failure is only logged
  // (functions/_lib/updateCheck.js). Off in Global settings → Updates, or a "dev" build: nothing is asked.
  await runUpdateCheck(env, { now: when.getTime() });
  const timeZone = await resolveTimeZone(env);
  // Settings carry the migration flag. Keep the tracking query allowance intact on ordinary days.
  if (env.DB && env.DB.scheduledMigration?.() !== 0 && typeof migrationAlert === "function") {
    try { await migrationAlert(env, when.getTime(), sendDailyDigestEmail); }
    catch (e) { console.error("Migration alert could not be checked", e); }
  }
  // Each job runs at its hour or, if that try failed or its tick never came, at a later tick the same day, up
  // to 3 tries (functions/_lib/schedule.js scheduledJobDue). The record is the scheduled runs' own: a roll-up
  // sent by hand (Communications) neither counts as a try nor stops one. Never both jobs on one tick: the
  // roll-up first; a housekeeping still due goes on the next tick.
  const hour = localHour(when, timeZone), day = localDay(when, timeZone);
  const rollUpEntry = await scheduledEntry_(env, DIGEST_SCHEDULE_KEY);
  if (!scheduledJobDue(rollUpEntry, { hour, jobHour: digestHour(env), day })) {
    // An hour before the roll-up: the housekeeping, on its own tick, so its requests (up to 20 to Stripe, the
    // clean-ups' storage and database calls) never come out of the roll-up's per-run allowance.
    const hkEntry = await scheduledEntry_(env, HOUSEKEEPING_SCHEDULE_KEY);
    if (!scheduledJobDue(hkEntry, { hour, jobHour: housekeepingHour(env), day })) {
      // Tracking the morning's roll-up had no queries left to look up: this hour is for that, and what it finds is
      // queued for the next roll-up like any other news. Campaigns carry on in the next hour.
      if (rollUpEntry && rollUpEntry.day === day && rollUpEntry.ok && rollUpEntry.more) {
        const checks = await finishTrackingChecks_(env);
        await saveScheduledEntry_(env, DIGEST_SCHEDULE_KEY, { ...rollUpEntry, more: checks.more ? rollUpEntry.more - 1 : 0 });
        return { ran: true, checks };
      }
      // Downloads emails that never went (the email service was down as the payment came in): every second hour, so
      // campaigns, which wait when this used the run's queries, always get the hour between.
      if (when.getUTCHours() % 2 === 0) try {
        const downloads = await sendMissedDownloads(env);
        if (downloads.sent) console.log("Sent", downloads.sent, "downloads email(s) that hadn't gone out");
        if (downloads.tried && env.DB.queriesLeft() < 40) return { ran: true, downloads };
      } catch (e) { console.error("Sending missed downloads emails failed:", e); await recordSystemIssue(env.DB, "downloads_email_failed", "The check for them stopped: " + (e && e.message)); }
      return { ran: false, reason: "not the digest hour", campaigns: await runCampaigns() };
    }
    const attempt = scheduledAttempt(hkEntry, day);
    await saveScheduledEntry_(env, HOUSEKEEPING_SCHEDULE_KEY, attempt);
    const housekeeping = await runHousekeeping_(env, { firstTry: attempt.attempts === 1 });
    const failed = Object.values(housekeeping).some(r => r && (r.error || (Array.isArray(r.errors) && r.errors.length)));
    await saveScheduledEntry_(env, HOUSEKEEPING_SCHEDULE_KEY, { ...attempt, ok: !failed });
    return { ran: true, housekeeping };
  }
  const attempt = scheduledAttempt(rollUpEntry, day);
  await saveScheduledEntry_(env, DIGEST_SCHEDULE_KEY, attempt);
  // Done as soon as the email is out (runDailyDigest's onSent), before the roll-up saves its progress: if
  // saving that fails, a retry would send the same email again.
  let checksLeft = false;
  const markDone = () => saveScheduledEntry_(env, DIGEST_SCHEDULE_KEY, { ...attempt, ok: true, ...(checksLeft ? { more: TRACKING_HOURS } : {}) });
  // Database updates this code needs that the database hasn't had (code deployed without its migrations, or one
  // that failed partway — functions/_lib/migrationCheck.js): reported in this roll-up, every day until applied
  // (once a day: a retry's roll-up still has the first try's report to send).
  if (attempt.attempts === 1) try {
    const pending = await pendingMigrations(env.DB);
    if (pending && pending.length) await recordSystemIssue(env.DB, "migrations_pending", pending.length + " not applied, starting with " + pending[0]);
  } catch (e) { console.error("Checking for database updates failed (continuing with the roll-up):", e); }
  try {
    const res = await dailyDigest.runDailyDigest(env, "scheduled", { onSent: markDone, onChecksLeft: () => { checksLeft = true; } });
    const body = await res.clone().json().catch(() => ({}));
    if (!res.ok) {
      console.error("Daily roll-up did not complete:", res.status, JSON.stringify(body).slice(0, 300));
      await recordSystemIssue(env.DB, "digest_failed", (body && body.message) || ("HTTP " + res.status));
      return { ran: true, ok: false, body };
    }
    // A quiet morning whose short email couldn't be sent is tried again too (the failed email is a recorded problem already).
    if (!rollUpWent_(body)) return { ran: true, ok: false, body };
    await markDone();
    return { ran: true, ok: true, body };
  } catch (e) {
    console.error("Daily roll-up crashed:", e);
    await recordSystemIssue(env.DB, "digest_failed", e && e.message);
    return { ran: true, ok: false, error: String(e && e.message) };
  }
}

export default {
  fetch: (request, env, ctx) => handleRequest(request, env, ctx),
  scheduled: (event, env, ctx) => { ctx.waitUntil(handleScheduled(event, env)); },
};
