import { contactWarning } from "../_lib/hybridHealth.js";
// Daily order roll-up for the owner — one email a day instead of one per order.
//
// Runs at ~6 AM local time from the Worker's `scheduled` handler (src/worker.js), which calls
// runDailyDigest(env) directly. The POST endpoint below is the manual / external trigger: it takes
// {key} and checks it against CRON_SECRET. Lists new orders and every queued owner notice (owner_notices: Stripe
// payments/refunds/disputes, design responses). Sends nothing when no new orders were placed since
// the last roll-up. Progress is only saved after the email goes out, so a failed send is retried by
// the next run. With no email service set up at all there is nothing to retry: the run does its checks,
// sends nothing, and counts as done for the day (progress isn't saved, so the first roll-up after email
// is set up reports everything since).

import { jsonResponse } from "../_lib/http.js";
import { timingSafeEqual } from "../_lib/adminAuth.js";
import { rateLimited, rateLimitResponse } from "../_lib/rateLimit.js";
import { getDigestState, setDigestState, setDigestRun, getOrdersForDigest, getAllOrgs, getUnsentOwnerNotices, markOwnerNoticesSent,
  getFailedAdminLogins, clearFailedAdminLogins, getSystemIssues, clearSystemIssues, getOrdersAwaitingBlanks, localToday,
  getBlankPriceReminder, setBlankPriceReminderSent, getNewPricingAlerts, listMaintenanceTasks, getFeatures, getRushFeesToSet,
  recordDueRecurringExpenses, exchangeSide, getRecurringExpensesForDigest, getOwnerEmailSettings, ownerNoticeKey, recordSystemIssue, insertAuditLog, getUnconfirmedShipments, getUnpaidPoReport } from "../_lib/db.js";
import { sendDailyDigestEmail, sendDigestHeartbeatEmail, emailCanSend } from "../_lib/email.js";
import { checkShippedDeliveries, checkBlankShipments } from "../_lib/deliveryCheck.js";
import { checkSupplierShipments } from "../_lib/supplierOrders.js";

const SECURITY_ALERT_THRESHOLD = 5;
// Outside requests one roll-up run may make (see runDailyDigestInner_): under the Free plan's 50 a run,
// with room to spare for anything not counted. Of these, DIGEST_EMAIL_RESERVE are kept for the email.
const DIGEST_REQUEST_BUDGET = 40;
const DIGEST_EMAIL_RESERVE = 2;
// Database queries kept back for the roll-up itself while the checks before it run, and while recurring expenses are
// recorded: we budget 50 per run on Free (db.js runDatabase; test564 counts them).
const DIGEST_QUERY_RESERVE = 34;
const DIGEST_REPORT_QUERIES = 31;
// Blanks on their way have this share of a run's lookups, taken first, and leave these queries for the deliveries.
const BLANK_LOOKUPS = 8;
const DELIVERY_QUERIES = 6;

export async function onRequestPost({ request, env }) {
  const rl = await rateLimited(env, "daily_digest", request, 10);
  if (rl.blocked) return rateLimitResponse(rl.retryAfter);
  if (!env.CRON_SECRET || !env.DB) {
    return jsonResponse({ status: "error", message: "The daily digest isn't set up." }, 500);
  }
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ status: "error", message: "The request couldn't be read." }, 400); }
  if (!timingSafeEqual(String((body && body.key) || ""), env.CRON_SECRET)) {
    return jsonResponse({ status: "error", message: "Unauthorized" }, 401);
  }
  return runDailyDigest(env, "manual");
}

// The roll-up, minus authentication, with a record of the run left behind (see setDigestRun) — also
// when it found nothing or failed, so Communications can say "last checked 6:00 AM — nothing new".
// `trigger`: "scheduled" (the Worker's cron) or "manual" (the POST above). Returns the JSON Response.
// `onSent`: called once the email is out, before the run saves its progress (src/worker.js marks the
// scheduled try done there, so a failure after the send can't make a retry send it twice).
// `onChecksLeft`: called when the tracking checks stopped before they were done (a run may make only so many database queries).
export async function runDailyDigest(env, trigger = "manual", { onSent, onChecksLeft } = {}) {
  const pairedWeb = typeof exchangeSide === "function" && env.DB && await exchangeSide(env.DB) === "web";
  const record = async (fields) => {
    try { await setDigestRun(env.DB, { at: new Date().toISOString(), trigger, ...fields }); }
    catch (e) { console.error("Could not record the roll-up run:", e); }
  };
  let res;
  const sentHook = async () => { if (onSent) { try { await onSent(); } catch (e) { console.error("onSent failed:", e); } } };
  try { res = await runDailyDigestInner_(env, trigger, sentHook, onChecksLeft, pairedWeb); }
  catch (e) { await record({ ok: false, sent: false, message: String((e && e.message) || e).slice(0, 300) }); throw e; }
  const body = await res.clone().json().catch(() => ({}));
  await record({ ok: res.ok, sent: !!body.sent, heartbeat: body.heartbeat || "", reason: res.ok ? String(body.reason || "") : "", orders: Number(body.orders) || 0, notices: Number(body.notices) || 0,
    delivered: Number(body.delivered) || 0, pickedUp: Number(body.pickedUp) || 0, message: res.ok ? "" : String(body.message || "HTTP " + res.status).slice(0, 300) });
  console.log("Daily roll-up", trigger, res.ok ? (body.sent ? "sent" : body.reason ? "not sent — " + body.reason : "nothing new" + (body.heartbeat ? " — heartbeat email " + body.heartbeat : " — no email")) : "FAILED", JSON.stringify(body).slice(0, 200));
  return res;
}

async function runDailyDigestInner_(env, trigger, onSent = async () => {}, onChecksLeft = null, pairedWeb = false) {

  // Check tracking for shipped orders first: delivered ones are marked delivered
  // and queued as "delivered" notices, so they land in THIS email. In-transit
  // orders are passed through to the email directly (not queued as notices —
  // they'll be checked again tomorrow). Never lets a Shippo hiccup stop the
  // roll-up — anything missed is checked again tomorrow.
  //
  // Every outside request this run makes comes out of ONE budget (`TRACKING_LOOKUP_BUDGET`), so the run
  // stays under the Workers limit on requests per invocation (50 on the Free plan): each Shippo
  // lookup, each "your order has shipped" email a pickup sends, and each supplier call. Room for the
  // roll-up email itself is kept back (`DIGEST_EMAIL_RESERVE`), so a busy morning can't use it up and
  // leave the roll-up unsent. Stripe fees and the clean-ups don't run here: they have their own tick,
  // an hour earlier (src/worker.js). Blanks on their way have a small share, customer deliveries
  // the rest, and supplier calls whatever is left (src/worker.js carries on with what is still due in the hours after). All are
  // idempotent and take the ones looked up longest ago first, so anything skipped today is picked up on a later run.
  //
  // Features (Global settings → Features): with Shipping switched off both checks return at once
  // without a single lookup (deliveryCheck.js), so the picked-up / in-transit / awaiting-pickup
  // sections below are simply empty; with Design approval off no approval notices are ever queued.
  const TRACKING_LOOKUP_BUDGET = DIGEST_REQUEST_BUDGET - DIGEST_EMAIL_RESERVE;
  let left = TRACKING_LOOKUP_BUDGET, checksLeft = false;   // checksLeft: some weren't reached; src/worker.js carries on in a later hour
  // Blank (garment) shipments (migrations/0039): stores scan history + updates each shipment's status, which the "Blanks
  // ordered, not yet received" section then shows live. A delivered one queues an owner notice (so it rides the roll-up);
  // never auto-receives. (A failed check spent an unknown share: all it may have used counts as used.)
  const blanks = async (limit, keep, dueOnly) => {
    try { const r = await checkBlankShipments(env, { limit, keep, dueOnly }); checksLeft = checksLeft || !!r.more; left -= r.checked || 0; }
    catch (e) { left -= limit; console.error("Blank-shipment check failed — sending the roll-up without it:", e); }
  };
  if (!pairedWeb) await blanks(BLANK_LOOKUPS, DIGEST_QUERY_RESERVE + DELIVERY_QUERIES, false);
  let deliveries = { delivered: [], inTransit: [], pickedUp: [], awaitingPickup: [], checked: 0, requests: null };
  if (!pairedWeb) try { deliveries = await checkShippedDeliveries(env, { limit: left, keep: DIGEST_QUERY_RESERVE }); }
  catch (e) { console.error("Delivery check failed — sending the roll-up without it:", e); }
  checksLeft = checksLeft || !!deliveries.more;
  left = Math.max(0, left - (deliveries.requests != null ? deliveries.requests : left));
  // Orders placed with a supplier from Blanks to order (migrations/0072) not asked about yet today: its shipment notices turn
  // into blank shipments (one supplier call per order, at most 10), looked up right after with whatever is left then.
  // (Not in the desktop program while supplier connections are off there: nothing goes to suppliers —
  // hostConfig.js desktopSuppliersOn, repeated so this file needs no other import.)
  const suppliersOff = String(env.EDITION || "").trim().toLowerCase() === "desktop" && String(env.DESKTOP_SUPPLIERS || "") !== "on";
  if (!pairedWeb && !suppliersOff) {
    const limit = Math.min(10, left);
    let added = 0;
    try { const r = await checkSupplierShipments(env, { limit, keep: DIGEST_QUERY_RESERVE, dueOnly: true }); checksLeft = checksLeft || !!r.more; left -= (r.checked || 0) + (r.errors || []).length; added = r.added || 0; }
    catch (e) { left -= limit; console.error("Supplier-shipment check failed — sending the roll-up without it:", e); }
    if (added && left > 0) await blanks(Math.min(added, left), DIGEST_QUERY_RESERVE, true);
  }

  if (checksLeft && onChecksLeft) onChecksLeft();

  // Recurring expenses that came due (migrations/0085) are recorded first, so this email lists them. A rule that can't be
  // recorded (its account was made inactive) is a problem for this roll-up; it's recorded once fixed.
  // Not while the bookkeeping feature is switched off (the Expenses screen is hidden then).
  const booksOn = !pairedWeb && (await getFeatures(env.DB).catch(() => ({ bookkeeping: true }))).bookkeeping !== false;
  try {
    const rec = booksOn ? await recordDueRecurringExpenses(env.DB, await localToday(env), { keep: DIGEST_REPORT_QUERIES }) : { recorded: [], skipped: [] };
    for (const x of rec.recorded) await insertAuditLog(env.DB, { orgId: null, orderId: null, action: "expense.created", actor: "recurring",
      detail: { id: x.id, recurringId: x.ruleId, date: x.date, amount: x.amount, description: x.description } }).catch(() => {});
    for (const x of rec.skipped) await recordSystemIssue(env.DB, "recurring_expense_skipped", `${x.description} — ${x.reason}`);
  } catch (e) { console.error("Recording recurring expenses failed (continuing with the roll-up):", e); }

  // No email service set up (the desktop program before its mailbox is added, or a site with no provider): the
  // checks above have run, and there is no one to send the roll-up to. Done for the day — not a failure to
  // retry 3 times a day and report as a problem every morning. Nothing is marked sent and progress isn't saved:
  // the first roll-up once email is set up reports it all. (Setup status says email isn't set up.)
  if (!(await emailCanSend(env).catch(() => false))) {
    return jsonResponse({ status: "ok", sent: false, reason: "email not set up", orders: 0, notices: 0, delivered: deliveries.delivered.length, inTransit: 0 });
  }

  let state = await getDigestState(env.DB);
  // The first one ever: where it begins is kept, so that if it can't be sent, the next one begins there too.
  if (!state) {
    state = { firstFrom: new Date(Date.now() - 86400000).toISOString(), recurringThrough: await localToday(env, new Date(Date.now() - 2 * 86400000)) };
    await setDigestState(env.DB, state).catch((e) => console.error("Saving where the first roll-up begins failed:", e));
  }
  // Communications → Email settings: the roll-up on or off, a quiet morning's email, a recurring expense alone, and which
  // kinds of news the roll-up lists (`inRoll`). Whatever it leaves out is still shown on Communications until this run.
  const opts = await getOwnerEmailSettings(env.DB);
  const inRoll = opts.inRollUp;
  const { orders: allOrders, cursor, more: allMore = 0 } = await getOrdersForDigest(env.DB, state);
  const orders = inRoll.orders ? allOrders : [], more = inRoll.orders ? allMore : 0;
  // Recurring expenses recorded on a business day since the last one listed, up to yesterday: each is listed once, the
  // morning after it was recorded, however many quiet mornings come between (db.js getRecurringExpensesForDigest).
  const recurringDay = state && state.recurringThrough ? state.recurringThrough : "";
  const rec = pairedWeb ? { list: [], through: recurringDay } : await getRecurringExpensesForDigest(env, recurringDay).catch((e) => { console.error("getRecurringExpensesForDigest failed:", e); return { list: [], through: recurringDay }; });
  const recurringRecorded = inRoll.recurring ? rec.list : [];
  const allNotices = await getUnsentOwnerNotices(env.DB);
  // A notice the roll-up doesn't list is still marked handled below; one that needs attention (urgent) is always listed.
  // So is one whose right-away email didn't go (email.js queueOwnerNotice_): a right-away email that went is marked
  // sent at once unless the roll-up lists it too, so a notice of a kind emailed right away that is still queued here,
  // though the roll-up leaves its kind out (or roll-ups are off), is one the owner never got. Marking it handled unsent
  // would lose it; it rides this email instead.
  const missedRightAway = (x) => !!opts.live[ownerNoticeKey(x)] && (!opts.rollUp || !inRoll[ownerNoticeKey(x)]);
  const notices = allNotices.filter(x => x.urgent || inRoll[ownerNoticeKey(x)] || missedRightAway(x));
  // Failed admin sign-ins ride along with any roll-up; 5+ send one on their own.
  // (These four are asked for together: with queries counted, together is one.)
  const [security, issueRows, alerts, orgRows] = await Promise.all([getFailedAdminLogins(env.DB), getSystemIssues(env.DB).catch(() => null),
    getNewPricingAlerts(env.DB).catch((e) => { console.error("getNewPricingAlerts failed:", e); return { products: [], commit: async () => {} }; }), getAllOrgs(env.DB)]);
  const securityAlert = !!security && security.count >= SECURITY_ALERT_THRESHOLD;
  // Email/webhook failures since the last roll-up: always worth an email.
  const issues = issueRows || [];
  const hybridWarning = pairedWeb && typeof contactWarning === "function" ? await contactWarning(env.DB) : "";
  // `alerts`: products that slipped below a pricing target since the last roll-up (migrations/0067) — a blank's cost, a fee
  // or a target changed. Each is reported once; a reason to send on its own (when listed).
  const orgNames = Object.fromEntries(orgRows.map(o => [o.orgId, o.name]));
  const recurringThrough = (day) => (day ? { recurringThrough: day } : {});

  // Roll-ups switched off: the checks above have run; only problems are emailed — failed or 5+ failed sign-ins, a
  // problem list, a notice that needs attention, or a right-away email that failed. The day is then closed, so turning roll-ups back on never sends a
  // backlog: orders and notices are marked handled, and the problems emailed are cleared (only those; others stay).
  if (!opts.rollUp) {
    const urgentNotices = allNotices.filter(x => x.urgent || missedRightAway(x));
    const worth = securityAlert || issues.length || urgentNotices.length || !!hybridWarning;
    if (worth) {
      const sentProblems = await sendDailyDigestEmail(env, { problemsOnly: true, hybridWarning, notices: urgentNotices, orgNames, security: securityAlert ? security : null, issues });
      if (!sentProblems) return jsonResponse({ status: "error", message: "The email wasn't sent. It will be tried again on the next run." }, 502);
      await onSent();
      if (securityAlert) await clearFailedAdminLogins(env.DB, security);
      if (issues.length) await clearSystemIssues(env.DB, issues);
    }
    await setDigestState(env.DB, { ...cursor, sentAt: state ? state.sentAt || "" : "", ...recurringThrough(rec.through) });
    await alerts.commit().catch(() => {});
    await markOwnerNoticesSent(env.DB, allNotices.map(x => x.id));
    return jsonResponse({ status: "ok", sent: !!worth, problemsOnly: true, ...(worth ? {} : { reason: "roll-ups off" }), orders: 0, notices: urgentNotices.length, delivered: deliveries.delivered.length, inTransit: 0 });
  }

  // Blanks ordered from a vendor but not yet received — so a lost or late vendor order
  // surfaces every morning with its status instead of being silently forgotten. Overdue ones
  // (past the expected date) are a reason to send the roll-up on their own.
  const today = await localToday(env);   // the business's own calendar day (Region time zone)
  // What the rest of the email lists, asked for together (each is explained where it is used, below).
  const [blanksRows, reminder, tasks, rushToSet, unconfirmed, unpaidPos] = await Promise.all([
    pairedWeb || !inRoll.blanksInTransit ? [] : getOrdersAwaitingBlanks(env.DB).catch(() => []),
    !inRoll.priceCheck ? null : getBlankPriceReminder(env.DB).catch((e) => { console.error("getBlankPriceReminder failed:", e); return null; }),
    pairedWeb || !inRoll.maintenance ? [] : getFeatures(env.DB).catch(() => ({ production: true })).then(f => f.production ? listMaintenanceTasks(env.DB).catch(() => []) : []),
    pairedWeb || !inRoll.rushToSet ? [] : getRushFeesToSet(env.DB).catch(() => []),
    pairedWeb || !inRoll.inTransit ? { count: 0, orders: [] } : getUnconfirmedShipments(env.DB).catch((e) => { console.error("getUnconfirmedShipments failed:", e); return { count: 0, orders: [] }; }),
    pairedWeb || !inRoll.unpaidPos ? null : unpaidPosForDigest_(env, today, state && state.sentAt ? state.sentAt : ""),
  ]);
  const awaitingBlanks = (blanksRows || []).map(o => {
    const orderedDate = o.blankOrderedAt ? String(o.blankOrderedAt).slice(0, 10) : "";
    const expected = o.blankEstDelivery ? String(o.blankEstDelivery).slice(0, 10) : "";
    const overdue = !!expected && expected < today;
    const daysWaiting = orderedDate ? Math.max(0, Math.round((Date.parse(today) - Date.parse(orderedDate)) / 86400000)) : null;
    const daysLate = overdue ? Math.round((Date.parse(today) - Date.parse(expected)) / 86400000) : 0;
    const statusLabel = overdue ? `Overdue — expected ${expected} (${daysLate} day${daysLate === 1 ? "" : "s"} late)`
      : expected ? `Expected ${expected}`
      : `No ETA${daysWaiting != null ? ` — ordered ${daysWaiting} day${daysWaiting === 1 ? "" : "s"} ago` : ""}`;
    return { ...o, orderedDate, expected, overdue, daysWaiting, daysLate, statusLabel };
  });
  const blanksOverdue = awaitingBlanks.filter(o => o.overdue);
  // Every 30 days (migrations/0062): blanks for sale on visible products whose vendor prices haven't
  // been checked in 30 days, and products priced on blank prices that have since changed. A reason to
  // send on its own when due; once sent, the next one is 30 days later. Left unmarked while it isn't listed.
  const priceReminder = reminder && reminder.due && (reminder.blanks.length || reminder.products.length) ? reminder : null;
  const belowTarget = inRoll.belowTarget ? alerts.products : [];
  // Machine maintenance that's due (migrations/0071): listed whenever an email goes out, never a reason on its own.
  // (Not while the production feature is switched off.)
  const maintenanceDue = tasks.filter(t => t.status === "due");
  // `rushToSet`: rush orders with the fee still to follow (migrations/0082): listed, never a reason to send on their own.
  // `unconfirmed`: shipments the tracking check has stopped looking up (90 days on, still not delivered): listed for a person
  // to check, the oldest 20 and how many in all; never a reason to send on their own.
  // `unpaidPos`: Net 30 orders still owed (migrations/0121): POs the customer typed that staff haven't accepted, and POs past
  // their due date — those due since the last roll-up marked newly late. Listed, never a reason to send on their own;
  // the quiet-morning email counts them among what's being watched.
  const inTransit = inRoll.inTransit ? (deliveries.inTransit || []) : [];
  // Picked up by the carrier is news: each pickup is a queued owner notice (kind 'picked_up', deliveryCheck.js), so
  // it is in `notices` above, including one from a run whose email failed or a day email wasn't set up, and it is
  // marked sent with the others. A label still waiting for a scan is listed in the email for the record but never
  // a reason to send one on its own.
  const awaitingPickup = inRoll.awaitingPickup ? (deliveries.awaitingPickup || []) : [];
  const deliveredNow = inRoll.delivered ? deliveries.delivered : [];
  const pickedUpCount = notices.filter(x => x.kind === "picked_up").length;
  // A recurring expense recorded yesterday is news on its own only when Communications says so (opts.expenseAlone);
  // otherwise it is listed whenever an email goes out. In transit alone isn't news either: otherwise the email would go
  // out every day while any package was on its way, with nothing new in it. It's still listed whenever something else sends one.
  const expenseNews = opts.expenseAlone && recurringRecorded.length > 0;
  if (!orders.length && !notices.length && !securityAlert && !deliveredNow.length && !hybridWarning && !issues.length && !blanksOverdue.length && !priceReminder && !belowTarget.length && !expenseNews) {
    // Nothing to report; move the marker past any test/voided orders. What the roll-up doesn't list is handled too, and
    // a scheduled run has looked at yesterday's recurring expenses (none are news; a manual run leaves them for the morning).
    await setDigestState(env.DB, { ...cursor, sentAt: state ? state.sentAt || "" : "", ...recurringThrough(trigger === "scheduled" ? rec.through : recurringDay) });
    await alerts.commit().catch(() => {});   // nothing new below target — remember the recoveries
    if (allNotices.length) await markOwnerNoticesSent(env.DB, allNotices.map(x => x.id));
    // A quiet morning still gets a short "nothing new" email from the SCHEDULED run, so silence can
    // never mean "it didn't run" — unless Communications says not to. (A manual run doesn't — it would send one every
    // time it's pressed.) It reports nothing, so the last-sent time above is left alone; a failed send is recorded as an
    // email problem by send_, and the scheduled run is tried again later the same day (src/worker.js rollUpWent_).
    let heartbeat = "";
    if (trigger === "scheduled" && opts.sendQuiet) {
      const ok = await sendDigestHeartbeatEmail(env, { lastSentAt: state ? state.sentAt || "" : "", inTransit, awaitingPickup, awaitingBlanks, maintenanceDue, rushToSet, recurringRecorded: [], unconfirmed, unpaidPos });
      heartbeat = ok ? "sent" : "failed";
      if (ok) await onSent();
    }
    return jsonResponse({ status: "ok", sent: false, heartbeat, ...(trigger === "scheduled" && !opts.sendQuiet ? { reason: "nothing new" } : {}), orders: 0, notices: 0, delivered: deliveredNow.length, inTransit: 0 });
  }
  const sent = await sendDailyDigestEmail(env, { hybridWarning, orders, more, notices, orgNames, security, inTransit, awaitingPickup, issues, awaitingBlanks, priceReminder, belowTarget, maintenanceDue, rushToSet, recurringRecorded, unconfirmed, unpaidPos });
  if (!sent) return jsonResponse({ status: "error", message: "The email wasn't sent. It will be tried again on the next run." }, 502);
  await onSent();
  if (priceReminder) await setBlankPriceReminderSent(env.DB).catch((e) => console.error("setBlankPriceReminderSent failed:", e));
  await alerts.commit().catch((e) => console.error("pricing alerts commit failed:", e));
  await setDigestState(env.DB, { ...cursor, sentAt: new Date().toISOString(), ...recurringThrough(rec.through) });
  await markOwnerNoticesSent(env.DB, allNotices.map(x => x.id));
  if (security) await clearFailedAdminLogins(env.DB, security);   // only what this email reported
  if (issues.length) await clearSystemIssues(env.DB, issues);
  return jsonResponse({ status: "ok", sent: true, orders: orders.length, more, notices: notices.length, delivered: deliveredNow.length, inTransit: inTransit.length, pickedUp: pickedUpCount });
}

// The roll-up's part of the Unpaid POs report (db.js getUnpaidPoReport) as of the business's today: the POs to check,
// the late ones (most days late first; `newlyLate` when the due date is on or after the day of the last roll-up, so
// it became late since), and the totals. Null when there are none, or the report can't be read (the roll-up goes
// without it).
async function unpaidPosForDigest_(env, today, lastSentAt) {
  try {
    if (typeof getUnpaidPoReport !== "function") return null;
    const rep = await getUnpaidPoReport(env.DB, { asOf: today });
    const rows = (rep && rep.rows) || [];
    if (!rows.length) return null;
    let lastDay = "";
    if (lastSentAt) { try { lastDay = await localToday(env, new Date(lastSentAt)); } catch (e) { lastDay = String(lastSentAt).slice(0, 10); } }
    const toCheck = rows.filter(r => r.poStatus === "PO to check");
    const late = rows.filter(r => Number(r.daysLate) > 0 && r.dueDate && r.dueDate < today)
      .map(r => ({ ...r, newlyLate: !!lastDay && r.dueDate >= lastDay }))
      .sort((a, b) => Number(b.daysLate) - Number(a.daysLate) || String(a.orderId).localeCompare(String(b.orderId)));
    const t = rep.totals || {};
    return { toCheck, late, totals: { count: Number(t.count) || rows.length, owedCents: Number(t.owedCents) || 0, lateCents: Number(t.lateCents) || 0, toCheck: Number(t.toCheck) || toCheck.length } };
  } catch (e) {
    console.error("getUnpaidPoReport failed — sending the roll-up without unpaid POs:", e);
    return null;
  }
}

export async function onRequestGet() {
  return jsonResponse({ status: "error", message: "Use POST." }, 405);
}
