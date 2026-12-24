/**
 * Daily delivery check — part of the 6 AM roll-up (functions/api/daily-digest.js),
 * also run on demand from the Communications page.
 *
 * PICKUP: buying a label does NOT mean the carrier has the package. Orders with a label
 * or tracking number that aren't marked shipped are looked up first; once tracking shows a carrier
 * scan (anything past PRE_TRANSIT), the order is marked shipped — dated by the carrier's first scan,
 * not the label — the customer gets their one "your order has shipped" email, and it's queued as an owner
 * notice (kind 'picked_up', migrations/0113; urgent when email is set up and that email couldn't be sent) that the roll-up lists
 * under "Picked up by the carrier". Already delivered by then → marked delivered too.
 * Still pre-transit → left alone ("label created, not shipped yet") and checked again next run.
 *
 * For every order that's been shipped but not yet marked delivered (and has a
 * tracking number — its own, else the site-bought label's), ask Shippo's
 * tracking API for the carrier's status. A DELIVERED one is marked delivered
 * (dated by the carrier's delivery time) and queued as an owner notice, which
 * the roll-up email lists under "Delivered" and the Communications page shows.
 * The order is then ready to be marked completed (paid in full) from the
 * orders screen.
 *
 * Bounded: at most `limit` outside requests per run (Cloudflare caps subrequests per
 * invocation) — each tracking lookup is one, and each "your order has shipped" email a pickup sends
 * is another. `requests` in the result says how many it used. Each step takes the shipments looked up
 * longest ago first and stamps every lookup (orders.trackingCheckedAt, migrations/0111), so with more
 * waiting than one run can look up, each gets its turn on a later run; the pickup step gets at most half
 * of the run's lookups, so deliveries are always looked up too. Shipments TRACKING_CHECK_DAYS old
 * are no longer looked up: the roll-up lists them for a person (db.js getUnconfirmedShipments). Anything
 * not delivered yet, unknown to the carrier, or that errors is simply checked again on a later run — a
 * failure here never stops the roll-up (the caller wraps it).
 *
 * Database queries are limited the same way (50 a run on the Free plan): given a database that counts them (db.js
 * runDatabase), a check stops while the caller still has `keep` left and says so with `more`; src/worker.js then
 * carries on in a later hour. `more` is also said when the run's lookups were used up with some not looked at yet today;
 * with `dueOnly` only those are looked up (that later hour: the ones done in the morning don't use up its share again).
 */

import { getShippedAwaitingDelivery, getLabeledAwaitingShipment, markOrderShippedByCarrier, markOrderDelivered, markTrackingChecked, openMonthDate,
  addOwnerNotice, insertAuditLog, getOrderById,
  listActiveBlankShipments, CHECK_DUE_MS, recordBlankTracking, resolveTimeZone, getFeatures } from "./db.js";
import { sendShippedEmail, emailCanSend } from "./email.js";
import { fetchWithTimeout } from "./http.js";

// Shippo's carrier token for a label's carrier / the order's shipping method
// ("USPS Ground Advantage", "UPS Ground Saver"…). "usps" first: it contains "ups".
// A tracking number starting "SHIPPO_" (SHIPPO_PRE_TRANSIT / _TRANSIT / _DELIVERED / _RETURNED /
// _FAILURE / _UNKNOWN) is one of Shippo's test-mode fake numbers: they're looked up under Shippo's
// own test carrier, "shippo", and return that status. Real tracking numbers never look like this,
// so real shipments are unaffected; it lets a test install walk an order through pickup → delivery.
export function carrierToken(labelCarrier, shippingMethod, tracking) {
  if (/^SHIPPO_/i.test(String(tracking || "").trim())) return "shippo";
  const t = String(labelCarrier || shippingMethod || "").toLowerCase();
  if (/usps|postal/.test(t)) return "usps";
  if (/\bups\b/.test(t)) return "ups";
  if (/fedex/.test(t)) return "fedex";
  if (/dhl/.test(t)) return "dhl_express";
  return "usps";
}

// "Oct 3" on the business's own calendar (Region setting, else TIMEZONE, else UTC — resolveTimeZone).
const localDateLabeler_ = async (env) => {
  let timeZone = "UTC";
  try { timeZone = await resolveTimeZone(env); } catch (e) { /* UTC */ }
  return (iso) => new Date(iso).toLocaleDateString("en-US", { timeZone, month: "short", day: "numeric" });
};

// Human-readable status labels from Shippo's enum
const STATUS_LABEL = {
  TRANSIT:    "In transit",
  DELIVERED:  "Delivered",
  RETURNED:   "Return to sender",
  FAILURE:    "Carrier issue",
  UNKNOWN:    "Unknown",
  PRE_TRANSIT: "Pre-transit",
};

// One Shippo tracking lookup → { status, statusDate, statusDetail, firstScanDate } or null on error.
// firstScanDate = the earliest history event showing the carrier has the package (not PRE_TRANSIT).
async function lookupTracking_(env, carrier, tracking) {
  const res = await fetchWithTimeout("https://api.goshippo.com/tracks/" + encodeURIComponent(carrier) + "/" + encodeURIComponent(tracking), {
    headers: { "Authorization": "ShippoToken " + env.SHIPPO_API_KEY },
  });
  const t = await res.json();
  const ts = t && t.tracking_status;
  const scans = (Array.isArray(t && t.tracking_history) ? t.tracking_history : [])
    .filter(h => h && CARRIER_HAS_IT.has(String(h.status || "").toUpperCase()) && h.status_date)
    .map(h => h.status_date).sort();
  // The full per-scan history (migrations/0039 blank tracking stores these): one event per scan.
  const loc = (h) => { const l = h && h.location; if (!l) return ""; return [l.city, l.state, l.zip, l.country].filter(Boolean).join(", "); };
  const events = (Array.isArray(t && t.tracking_history) ? t.tracking_history : [])
    .filter(h => h && (h.status || h.status_date))
    .map(h => ({ status: String(h.status || "").toUpperCase(), statusDetail: h.status_details || "", location: loc(h), occurredAt: h.status_date || "" }));
  return {
    status: String((ts && ts.status) || "").toUpperCase(),
    statusDate: (ts && ts.status_date) || "",
    statusDetail: (ts && ts.status_details) || "",
    firstScanDate: scans[0] || "",
    events,
  };
}
// Statuses that mean the carrier physically has (or had) the package.
const CARRIER_HAS_IT = new Set(["TRANSIT", "DELIVERED", "RETURNED", "FAILURE"]);
// A carrier timestamp as ISO, or `fallback` if it's missing, unparseable or in the future.
const isoOr_ = (d, fallback) => { const t = new Date(d); return d && !isNaN(t.getTime()) && t.getTime() <= Date.now() + 86400000 ? t.toISOString() : fallback; };

// Room for `n` more queries on top of the `keep` the caller needs afterwards?
const roomFor_ = (env, keep, n) => typeof env.DB.queriesLeft !== "function" || env.DB.queriesLeft() - keep >= n;

// Not looked up yet today.
const isDue_ = (x) => !(Date.parse(x.checkedAt) > Date.now() - CHECK_DUE_MS);

export async function checkShippedDeliveries(env, { limit = 40, keep = 0, dueOnly = false } = {}) {
  const localDate = await localDateLabeler_(env);
  const out = { checked: 0, requests: 0, delivered: [], inTransit: [], pickedUp: [], awaitingPickup: [], unknown: 0, errors: 0 };
  if (!env || !env.DB || !env.SHIPPO_API_KEY) return { ...out, skipped: "Shippo isn't configured" };
  // Tracking lookups belong to the Shipping feature (Global settings → Features): off = nothing is looked up.
  if (!(await getFeatures(env.DB)).shipping) return { ...out, skipped: "Shipping is turned off" };

  // Each lookup is stamped on the order, found or failed, so the next run starts with the ones not looked up
  // for longest. (A stamp that can't be written only means the order may come round again sooner.) Twenty at a time.
  let looked = [];
  const stampAll = async () => {
    const ids = looked; looked = [];
    if (ids.length) try { await markTrackingChecked(env.DB, ids); } catch (e) { console.error("Delivery check: could not stamp", ids.join(", "), e); }
  };
  const stamp = async (orderId) => { if (looked.push(orderId) >= 20) await stampAll(); };

  // 1) Labeled but not shipped: has the carrier scanned it yet? At most half the run's requests (rounded up), so a long
  // list of labels the carrier hasn't scanned can't leave nothing for the deliveries in step 2.
  const pickupLimit = Math.ceil(limit / 2);
  if (!roomFor_(env, keep, 2)) return { ...out, more: true };
  const [awaiting, shipped] = (await Promise.all([pickupLimit >= 2 ? getLabeledAwaitingShipment(env.DB, pickupLimit) : [], getShippedAwaitingDelivery(env.DB, limit + 1)]))
    .map(list => list.filter(c => !dueOnly || isDue_(c)));
  for (const c of awaiting) {
    // A lookup here may lead to a shipped email: room for both, or this step stops (the rest wait for the next run).
    if (out.requests + 2 > pickupLimit) { if (isDue_(c)) out.more = true; break; }
    if (!roomFor_(env, keep, 3)) { out.more = true; break; }
    out.checked++; out.requests++;
    const carrier = carrierToken(c.labelCarrier, c.shippingMethod, c.tracking);
    const label = carrier.toUpperCase().replace("_EXPRESS", "");
    let tr;
    try { tr = await lookupTracking_(env, carrier, c.tracking); }
    catch (e) { out.errors++; console.error("Pickup check: tracking lookup failed for", c.orderId, e); await stamp(c.orderId); continue; }
    // Scanned, but marking it shipped and emailing the customer takes more queries than are left: not stamped, so the
    // run that carries on looks it up first.
    if (CARRIER_HAS_IT.has(tr.status) && !roomFor_(env, keep, 19)) { out.more = true; continue; }
    await stamp(c.orderId);
    if (!CARRIER_HAS_IT.has(tr.status)) {
      out.awaitingPickup.push({ orderId: c.orderId, orgId: c.orgId, customerName: c.customerName, tracking: c.tracking, carrier: label,
        labelAt: c.labelAt, labelAtLabel: c.labelAt ? localDate(c.labelAt) : "", status: STATUS_LABEL[tr.status] || tr.status || "Awaiting scan" });
      continue;
    }
    const shippedIso = await openMonthDate(env.DB, isoOr_(tr.firstScanDate || tr.statusDate, new Date().toISOString()));
    if (!(await markOrderShippedByCarrier(env.DB, c.orderId, shippedIso))) continue; // a person got there first
    let customerEmailed = false, emailReady = true;
    try {
      emailReady = await emailCanSend(env);
      const order = await getOrderById(env.DB, c.orderId);
      out.requests++;
      customerEmailed = await sendShippedEmail(env, order, { carrier: label, tracking: c.tracking, shippedAt: shippedIso });
    } catch (e) { console.error("Pickup check: shipped email failed for", c.orderId, e); }
    try {
      await insertAuditLog(env.DB, { orgId: c.orgId, orderId: c.orderId, action: "order.shipped_auto", actor: "delivery-check",
        detail: { carrier, tracking: c.tracking, shippedAt: shippedIso, carrierStatus: tr.status, customerEmailed } });
    } catch (e) { console.error("Pickup check: could not audit", c.orderId, e); }
    // Queued for the roll-up, as deliveries are: the order is no longer awaiting pickup, so a roll-up email that fails
    // (or a morning with no email set up) would otherwise lose it, and with it a customer who never got their tracking.
    try {
      // Urgent only when email is set up and this one still didn't go: with no email at all (a desktop install with
      // email off, say) every pickup would otherwise land in Needs attention, and Setup status already says so once.
      await addOwnerNotice(env.DB, { kind: "picked_up", orderId: c.orderId, orgId: c.orgId, urgent: emailReady && !customerEmailed,
        summary: `${c.customerName} — ${label} ${c.tracking} picked up ${localDate(shippedIso)}`,
        detail: customerEmailed ? "Marked shipped; the customer was emailed their tracking."
          : !emailReady ? "Marked shipped. Email isn't set up, so the customer wasn't emailed their tracking."
          : "Marked shipped, but the customer's \"your order has shipped\" email couldn't be sent. Send them their tracking yourself." });
    } catch (e) { console.error("Pickup check: could not queue the notice for", c.orderId, e); }
    out.pickedUp.push({ orderId: c.orderId, orgId: c.orgId, customerName: c.customerName, tracking: c.tracking, carrier: label,
      shippedAt: shippedIso, shippedAtLabel: localDate(shippedIso), customerEmailed });
    if (tr.status === "DELIVERED") {
      const iso = isoOr_(tr.statusDate, new Date().toISOString());
      if (await markOrderDelivered(env.DB, c.orderId, iso)) await deliveredFollowUp_(env, out, c, carrier, label, iso);
    }
  }

  // 2) Shipped, waiting on delivery (whatever lookups are left this run; read before step 1, so not the ones it just marked shipped).
  const candidates = shipped, remaining = Math.max(0, limit - out.requests);
  if (candidates.splice(remaining).some(isDue_)) out.more = true;
  for (const c of candidates) {
    if (!roomFor_(env, keep, 5)) { out.more = true; break; }
    out.checked++; out.requests++;
    const carrier = carrierToken(c.labelCarrier, c.shippingMethod, c.tracking);
    let tr;
    try { tr = await lookupTracking_(env, carrier, c.tracking); }
    catch (e) {
      out.errors++;
      console.error("Delivery check: tracking lookup failed for", c.orderId, e);
      await stamp(c.orderId);
      continue;
    }
    await stamp(c.orderId);
    const { status, statusDate, statusDetail } = tr;
    const label = carrier.toUpperCase().replace("_EXPRESS", "");

    if (status === "DELIVERED") {
      const iso = isoOr_(statusDate, new Date().toISOString());
      // Only if a person hasn't marked it delivered in the meantime.
      if (!(await markOrderDelivered(env.DB, c.orderId, iso))) continue;
      await deliveredFollowUp_(env, out, c, carrier, label, iso);
    } else {
      out.inTransit.push({
        orderId: c.orderId, orgId: c.orgId, customerName: c.customerName,
        tracking: c.tracking, carrier: label, shippedAt: c.shippedAt,
        status: STATUS_LABEL[status] || status || "Awaiting scan",
        statusDate: statusDate ? localDate(statusDate) : "",
        statusDetail: statusDetail || "",
      });
    }
  }
  await stampAll();
  return out;
}

// After the check marks an order delivered: queue the owner notice, audit it, record it in `out`.
async function deliveredFollowUp_(env, out, c, carrier, label, iso) {
  const localDate = await localDateLabeler_(env);
  const next = c.paid ? "Paid in full — ready to mark completed." : "A balance is still due, so it can't be completed yet.";
  try {
    await addOwnerNotice(env.DB, { kind: "delivered", orderId: c.orderId, orgId: c.orgId,
      summary: `${c.customerName} — ${label} ${c.tracking} delivered ${localDate(iso)}`, detail: next });
  } catch (e) { console.error("Delivery check: could not queue the notice for", c.orderId, e); }
  try {
    await insertAuditLog(env.DB, { orgId: c.orgId, orderId: c.orderId, action: "order.delivered_auto", actor: "delivery-check",
      detail: { carrier, tracking: c.tracking, deliveredAt: iso } });
  } catch (e) { console.error("Delivery check: could not audit", c.orderId, e); }
  out.delivered.push({ orderId: c.orderId, orgId: c.orgId, customerName: c.customerName, tracking: c.tracking, carrier: label, deliveredAt: iso, paid: c.paid });
}

// Polls each active blank (garment) shipment via Shippo (migrations/0039), stores every new scan
// event in blank_tracking_events (deduped), and updates the shipment's latest status. On DELIVERED
// it marks the shipment delivered and queues a "blanks delivered — mark received" owner notice, but
// NEVER auto-marks the line items received (receiving drives inventory/COGS — a person verifies the
// count). Returns { checked, delivered[], inTransit[], more? }. Shares the per-invocation subrequest budget.
export async function checkBlankShipments(env, { limit = 20, keep = 0, dueOnly = false } = {}) {
  const localDate = await localDateLabeler_(env);
  const out = { checked: 0, delivered: [], inTransit: [], errors: 0 };
  if (!env || !env.DB || !env.SHIPPO_API_KEY) return { ...out, skipped: "Shippo isn't configured" };
  if (!(await getFeatures(env.DB)).shipping) return { ...out, skipped: "Shipping is turned off" };
  if (!roomFor_(env, keep, 2)) return { ...out, more: true };
  const shipments = (await listActiveBlankShipments(env.DB, limit + 1)).filter(s => !dueOnly || isDue_(s));
  if (shipments.splice(limit).some(isDue_)) out.more = true;
  let found = [];   // written ten at a time (one query); a delivered one with its notice, at once
  const store = async () => { const list = found; found = []; try { await recordBlankTracking(env.DB, list); return true; } catch (e) { console.error("Blank tracking: could not save", e); return false; } };
  for (const s of shipments) {
    if (!roomFor_(env, keep, 1)) { out.more = true; break; }
    out.checked++;
    const carrier = carrierToken(s.carrier, "", s.trackingNumber);
    let tr;
    try { tr = await lookupTracking_(env, carrier, s.trackingNumber); }
    catch (e) { out.errors++; console.error("Blank tracking lookup failed for shipment", s.id, e); found.push({ id: s.id, trackingNumber: s.trackingNumber, failed: true }); if (found.length >= 10) await store(); continue; }
    const delivered = tr.status === "DELIVERED";
    if (delivered && !roomFor_(env, keep, 3)) { out.more = true; continue; }   // not saved: the run that carries on looks it up first
    found.push({ id: s.id, trackingNumber: s.trackingNumber, status: tr.status, statusDetail: tr.statusDetail, statusDate: tr.statusDate,
      deliveredAt: delivered ? isoOr_(tr.statusDate, new Date().toISOString()) : null, events: tr.events });
    if ((delivered || found.length >= 10) && !(await store()) && delivered) { out.errors++; continue; }
    const row = { shipmentId: s.id, orderId: s.orderId, orgId: s.orgId, customerName: s.customerName, poNumber: s.poNumber,
      carrier: carrier.toUpperCase().replace("_EXPRESS", ""), tracking: s.trackingNumber,
      status: STATUS_LABEL[tr.status] || tr.status || "Unknown", statusDate: tr.statusDate ? localDate(tr.statusDate) : "", statusDetail: tr.statusDetail || "" };
    if (delivered) {
      try {
        await addOwnerNotice(env.DB, { kind: "delivered", orderId: s.orderId || "", orgId: s.orgId || "",
          summary: `Blanks delivered (${row.carrier} ${s.trackingNumber}${s.poNumber && !s.orderId ? ", supplier order " + s.poNumber : ""}) — mark them received when counted`,
          detail: row.statusDetail || "" });
        await insertAuditLog(env.DB, { orgId: s.orgId || null, orderId: s.orderId || null, action: "blank.shipment_delivered_auto", actor: "delivery-check",
          detail: { shipmentId: s.id, carrier: row.carrier, tracking: s.trackingNumber } });
      } catch (e) { console.error("Blank delivered notice failed", s.id, e); }
      out.delivered.push(row);
    } else {
      out.inTransit.push(row);
    }
  }
  await store();
  return out;
}
