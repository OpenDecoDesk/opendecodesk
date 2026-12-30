/**
 * Public invoice endpoint — no admin sign-in; the token in the emailed link is the credential.
 * ========================================================================
 * File location: functions/api/invoice.js  →  https://<shop>.<domain>/api/invoice
 *
 * The admin emails a customer a link to their invoice (admin → Orders → Send invoice…, or the
 * "Email an invoice" box on a local sale): /?invoice=<token> on the shop's own address. That page
 * calls this endpoint:
 *
 *   GET  /api/invoice?token=…            → what they owe, how they can get it, how they can pay
 *   POST /api/invoice {token, action:"setDelivery", …} → the customer's delivery choice, written to
 *                                          the order (fee, method, ship-to address, sales tax)
 *   POST /api/invoice {token, action:"applyCode", code}     → a discount code on this order (migrations/0120)
 *   POST /api/invoice {token, action:"removeCode", code}    → takes one of this order's codes off again (phase 10)
 *   POST /api/invoice {token, action:"applyGiftCard", code} → a gift card pays what is still owed on this order
 *   POST /api/invoice {token, action:"setInvoicePo", poNumber} → the customer's PO number on a Net 30 order (migrations/0121)
 *
 * Paying by card goes through the existing /api/checkout (it charges the order's balance due and
 * takes `invoiceToken` only to bring the customer back to this page afterwards).
 *
 * ---- WHAT THE CUSTOMER CAN CHANGE ----
 * Only how the order reaches them, and only while that still makes sense: the admin left delivery
 * open on this invoice, the order isn't paid in full, shipped, delivered, completed or cancelled,
 * has no shipping label, and its month isn't closed. Nothing money-related is taken from the
 * request: a shop's own option brings the fee from the shop's list, and a carrier rate is accepted
 * only as a signed quote (functions/_lib/quoteToken.js) for this shop, these items and this ZIP —
 * the same rules as placing an order on the storefront.
 *
 * ---- CODES AND GIFT CARDS (migrations/0120) ----
 * Before paying the balance the customer can type a discount code and/or a gift card number. Both only for THIS
 * invoice's order and only while it still has a balance due and isn't paid; the work is db.js's
 * (applyOrderDiscountCode, redeemGiftCard — the same functions the order page uses), so the rules are the shop's:
 * a code works only when the order has no discount of its own, and more than one only when Global settings allows it;
 * a gift card pays up to its balance, never more than is owed. Each is rate limited per address (a number or code can't be
 * guessed here), and a wrong one is answered the same whatever it was — never anything about whose it is.
 *
 * ---- NET 30 AND THE PO NUMBER (migrations/0121) ----
 * A Net 30 order shows its terms: the PO and the day payment is due (worked out when read, by db.js, from Global
 * settings → Net 30 terms), or "PO needed". While the order has no accepted PO the customer can type one here. It is
 * saved as the customer's (poTypedAt) and is NOT accepted: the order only counts as cleared for work once staff click
 * Accept PO (db.js net30Cleared). Once a PO is accepted it can't be changed from here. Rate limited per address, and only
 * ever this invoice's order.
 *
 * ---- WHAT IT SHOWS ----
 * One order: its lines, totals, what's been paid, and the ship-to address the customer entered.
 * Never anything about another order or another shop. The token is 122 random bits and stops
 * working 60 days after the invoice was last sent (INVOICE_LINK_TTL_DAYS).
 */

import { exchangeSide, getOrderInvoice, invoiceExpired, markInvoiceViewed, markInvoiceDeliveryChosen, getOrderById, getOrgById,
  getGlobalSettings, getProductsByOrg, productShipWeightOz, cleanShippingAddress, customDeliveryAddress, updateOrderShipping, isMonthClosed, insertAuditLog,
  getLocaleSettings, getFeatures, getSalesTaxSettings, taxReturnState_, stateCode, getBoxPresets, getCategoryPackMap, carrierSettings, carrierShippingProblem, rushPayByMissed, localToday, resolveTimeZone,
  getDiscountRules, applyOrderDiscountCode, removeOrderDiscountCode, redeemGiftCard, getTerms, setOrderTerms, monthOf, termsZone_ } from "../_lib/db.js";
import { selectBox } from "../_lib/boxSize.js";
import { sendInvoiceDeliveryNotification, lineDetailText } from "../_lib/email.js";
import { verifyQuote, canonicalItems } from "../_lib/quoteToken.js";
import { rateLimited, rateLimitResponse } from "../_lib/rateLimit.js";
import { jsonResponse } from "../_lib/http.js";

const TOKEN_RE = /^[a-z0-9]{16,64}$/;

// The payment methods this shop accepts — the same rule /api/catalog applies (a method is offered
// unless it's switched off globally or for the shop; Card also needs Stripe to be configured).
function paymentMethods_(org, globalSettings, stripeConfigured) {
  const g = (globalSettings && globalSettings.enabledPayments) || {}, o = (org && org.enabledPayments) || {};
  const on = (k) => g[k] !== false && o[k] !== false;
  return [on("card") && stripeConfigured ? "Card" : "", on("venmo") ? "Venmo" : "", on("zelle") ? "Zelle" : "", on("check") ? "Check" : ""].filter(Boolean);
}

// Whether this shop has a discount code that could work now (the checkout's rule: on, not used up, not past its last day) —
// so the box only shows where there is something to type. Same query as catalog.js's checkout box, with its day of slack.
const INVOICE_CODE_BOX_SQL_ = `SELECT 1 AS ok FROM discount_codes d
  WHERE d.active = 1 AND (d.orgId IS NULL OR d.orgId = ?) AND (d.expiresOn IS NULL OR d.expiresOn >= ?)
    AND (SELECT COUNT(*) FROM discount_code_uses u WHERE u.codeId = d.id AND u.releasedAt IS NULL) < d.maxUses
  LIMIT 1`;
const INVOICE_MAX_CODES_ = 5;

// What the customer may add to this invoice right now: { code, giftCard, multiple }. Nothing once it's paid or there is
// no balance; a code only with the Discount codes feature on, a usable code at the shop, no discount typed in by the
// shop's staff (a code and a manual discount don't mix) and room under the rules; a gift card only with the Gift cards
// feature on and the method not switched off for the shop. Any failure to find out is "no".
async function addOns_(env, order, org, globalSettings) {
  const none = { code: false, giftCard: false, multiple: false };
  const owing = !order.voidedAt && !order.completedAt && !(order.paid && Number(order.balanceDue) <= 0) && Number(order.balanceDue) > 0;
  if (!owing) return none;
  const features = await getFeatures(env.DB).catch(() => ({}));
  const g = (globalSettings && globalSettings.enabledPayments) || {}, o = (org && org.enabledPayments) || {};
  const giftCard = features.giftCards !== false && g.giftCard !== false && o.giftCard !== false &&
    await exchangeSide(env.DB)!=="web";
  const rules = await Promise.resolve().then(() => getDiscountRules(env.DB)).catch(() => ({ multiple: false }));
  const multiple = !!(rules && rules.multiple);
  const codes = Array.isArray(order.discountCodes) ? order.discountCodes : (order.discountCode ? [String(order.discountCode)] : []);
  const manual = Number(order.discountAmount) > 0 && !codes.length;
  let code = false;
  if (features.discounts !== false && !manual && codes.length < (multiple ? INVOICE_MAX_CODES_ : 1)) {
    const since = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    code = !!(await Promise.resolve().then(() => env.DB.prepare(INVOICE_CODE_BOX_SQL_).bind(order.orgId, since).first()).catch(() => null));
  }
  return { code, giftCard, multiple };
}

// Whether the customer may take a code back off this invoice's order now: the order has a code, still owes something
// and isn't paid, void or completed (applyCode_'s rule), the Discount codes feature is on, and its month isn't closed.
// Any failure to find out is "no".
async function codesRemovable_(env, order) {
  const codes = Array.isArray(order.discountCodes) ? order.discountCodes.filter(Boolean) : [];
  if (!codes.length) return false;
  const owing = !order.voidedAt && !order.completedAt && !order.refundedAt && !(order.paid && Number(order.balanceDue) <= 0) && Number(order.balanceDue) > 0;
  if (!owing) return false;
  const features = await getFeatures(env.DB).catch(() => null);
  if (!features || features.discounts === false) return false;
  if (order.placedAt && await isMonthClosed(env.DB, await placedMonth_(env.DB, order)).catch(() => true)) return false;
  return true;
}

// The Net 30 terms the page shows (null for an order without them). The due date is db.js's (termsDueDate, worked out
// when the order is read); when it isn't known yet — terms that start when the order ships or is picked up — the page
// says when the days start instead. The box for a PO shows while there is none and none has been accepted.
const INVOICE_PO_MAX_ = 60;
async function termsView_(env, order){
  if (!order || !order.net30) return null;
  const terms = await Promise.resolve().then(() => getTerms(env.DB)).catch(() => null);
  const days = Number(order.termsDays) > 0 ? Number(order.termsDays) : (terms && Number(terms.defaultDays) > 0 ? Number(terms.defaultDays) : 30);
  const poNumber = String(order.poNumber || "").trim();
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(order.termsDueDate || "")) ? String(order.termsDueDate) : "";
  const dueText = dueDate ? "" : (terms && terms.startsAt === "completed" ? "due " + days + " days after your order ships or is picked up"
    : "due within " + days + " days of the invoice");
  const paidUp = !!order.paid && Number(order.balanceDue) <= 0;
  return {
    net30: true, termsDays: days, poNumber, dueDate, dueText,
    poStatus: String(order.poStatus || (poNumber ? (order.poAcceptedAt ? "accepted" : "PO to check") : "PO needed")),
    canSetPo: !poNumber && !order.poAcceptedAt && !order.voidedAt && !paidUp,
  };
}

// What the shop offers: its saved list, or — for a shop that never saved one — local pickup, plus
// shipping when it ships (the same fallback order submission uses). Carrier shipping is quoted by US
// ZIP, so it's only offered on a US install with the Shipping feature on (Global settings → Region,
// → Features) and with a working Shippo key — the same rule as placing an order.
async function deliveryOptions_(env, org, country) {
  const db = env.DB;
  const list = Array.isArray(org.deliveryOptions) && org.deliveryOptions.length ? org.deliveryOptions
    : [{ id: "pickup", type: "pickup", label: "Local pickup", fee: 0 }].concat(org.shippingEnabled ? [{ id: "shipping", type: "shipping", label: "Shipping", fee: null }] : []);
  const [features, prices] = await Promise.all([getFeatures(db).catch(() => ({})), carrierSettings(db).catch(() => null)]);
  const carrier = country === "US" && features.shipping !== false && !carrierShippingProblem(env, prices);
  return list.filter(o => carrier || o.type !== "shipping");
}

// Why the customer can't change delivery on this invoice any more ("" = they can).
// The order's month as closed periods (and the reports) count it: the business's time zone, not UTC's — an order placed
// the evening of 31 March in New York is a March sale there.
async function placedMonth_(db, order) { return monthOf(order.placedAt, await termsZone_(db)); }
async function deliveryLock_(db, inv, order) {
  if (!inv.allowDelivery) return "fixed";
  if (order.completedAt || order.deliveredAt) return "delivered";
  if (order.shippedAt || (order.labels || []).some(l => !l.voidedAt)) return "shipped";
  if (order.paid && Number(order.balanceDue) <= 0) return "paid";
  if (order.placedAt && await isMonthClosed(db, await placedMonth_(db, order))) return "closed";
  return "";
}

// Return files carry a paid flag only. Web receipts can be incomplete after pairing.
async function desktopCollects_(db, orderId) {
  return await exchangeSide(db) === "web" && !!await db.prepare(
    "SELECT 1 FROM exchange_links WHERE kind='collection' AND local=?").bind(orderId).first();
}

// The page's whole picture of the order. Money is what's on the books (effectiveTotal / balanceDue).
async function invoiceView_(env, inv, order, org) {
  const items = (order.items || []).filter(it => !it.cancelDate);
  const { country } = await getLocaleSettings(env.DB);
  const options = await deliveryOptions_(env, org, country);
  const desktopCollection = await desktopCollects_(env.DB, order.orderId);
  const lock = desktopCollection ? "shop" : await deliveryLock_(env.DB, inv, order);
  const choice = inv.deliveryChoice || "";
  const addr = order.shippingAddress || null;
  // What's on the order now, in the customer's words.
  let current = null;
  if (choice === "shipping-quote") current = { kind: "shipping-quote", label: "Shipping — cost to follow", fee: null };
  else if (order.shippingMethod && addr && (addr.country === "GB" || choice.startsWith("option:") || (!choice && options.some(o=>o.type==="custom" && o.requireAddress && o.label===order.shippingMethod)))) current = { kind: "option", label: order.shippingMethod, fee: Number(order.shippingCost) || 0 };
  else if (Number(order.shippingCost) > 0 && addr && addr.zip) current = { kind: "shipping", label: "Shipping" + (order.shippingMethod ? " (" + order.shippingMethod + ")" : ""), fee: Number(order.shippingCost) };
  else if (order.shippingMethod && !(addr && addr.zip)) current = { kind: "option", label: order.shippingMethod, fee: Number(order.shippingCost) || 0 };
  else if (choice === "pickup") current = { kind: "pickup", label: (options.find(o => o.type === "pickup") || { label: "Local pickup" }).label, fee: 0 };
  // A carrier rate can only be quoted from catalog weights, so every line has to be a product the
  // shop still lists; otherwise shipping is offered as "cost to follow".
  let quotable = false;
  if (options.some(o => o.type === "shipping")) {
    try {
      const visible = new Set((await getProductsByOrg(env.DB, order.orgId, true)).map(p => p.productId));
      quotable = items.length > 0 && items.every(it => visible.has(it.productId));
    } catch (e) { quotable = false; }
  }
  const settings = await getGlobalSettings(env.DB).catch(() => ({}));
  const tax = await getSalesTaxSettings(env.DB).catch(() => ({}));
  return {
    orderId: order.orderId, orgId: order.orgId, orgName: org.name || order.orgId, orgAccent: org.accent || "#1d4ed8",
    customerName: order.customerName === "Local Sale" ? "" : (order.customerName || ""), placedAt: order.placedAt || "",
    // The business's time zone, so the page shows the day the order was placed on the shop's calendar (not the viewer's).
    timeZone: await resolveTimeZone(env).catch(() => ""),
    message: inv.message || "",
    items: items.map(it => ({ productId: it.productId, name: it.name, size: it.size && it.size !== "OSFA" ? it.size : "", qty: it.qty,
      detail: lineDetailText(it), unitPrice: it.unitPrice, lineTotal: it.lineTotal })),
    subtotal: Number(order.itemsSubtotal) || 0, discount: Number(order.discountAmount) || 0, discountNote: order.discountNote || "",
    // The codes on the order (migrations/0120) and what free-shipping codes took off its shipping (shown as "Free shipping").
    discountCodes: Array.isArray(order.discountCodes) ? order.discountCodes.map(String) : (order.discountCode ? [String(order.discountCode)] : []),
    // …with whether each makes shipping free (phase 10: "Free shipping (code SHIPFREE)"), and whether a "Remove" shows by each.
    discountCodeDetails: (Array.isArray(order.discountCodeDetails) ? order.discountCodeDetails : [])
      .map(d => ({ code: String(d && d.code || ""), freeShipping: !!(d && d.freeShipping) })).filter(d => d.code),
    canRemoveCodes: !desktopCollection && await codesRemovable_(env, order),
    shippingDiscount: Number(order.shippingDiscount) || 0,
    shipping: Number(order.shippingCost) || 0, total: Number(order.effectiveTotal) || 0,
    // Rush (migrations/0082): the fee, or still to follow — which doesn't stop paying the rest.
    rushRequested: !!order.rushRequested, rushFee: Number(order.rushFee) || 0, rushFeePending: !!order.rushFeePending,
    // A rush order's needed-by date and the date full payment must be received by to keep it (migrations/0083),
    // and whether that date has passed with something still owed (the shop's day).
    neededBy: order.rushRequested ? order.dueDate || "" : "", rushPayBy: order.rushRequested ? order.rushPayBy || "" : "",
    rushPayByPassed: rushPayByMissed(order, await localToday(env)),
    desktopCollection,
    received: desktopCollection ? null : Number(order.amountReceived) || 0,
    balanceDue: desktopCollection ? (order.paid ? 0 : null) : Number(order.balanceDue) || 0,
    paid: !!order.paid && (desktopCollection || Number(order.balanceDue) <= 0),
    salesTax: Number(order.salesTax) || 0, taxRate: Number(order.taxRate) || 0, taxExempt: !!order.taxExempt,
    // Tax in the listed prices or added on top (migrations/0052) — the page shows a tax line for the latter.
    taxMode: order.taxMode === "exclusive" ? "exclusive" : "inclusive",
    // The state the order is taxed for (phase 10): a listed other state it ships to, else the home state.
    taxJurisdiction: ((st) => st && st !== stateCode(tax.jurisdiction) ? st : tax.jurisdiction || "")(taxReturnState_(tax, addr && addr.state)),
    country,
    delivery: {
      // Offered only when there's a real choice to make: more than local pickup alone.
      options: options.length === 1 && options[0].type === "pickup" ? [] : options.map(o => ({ id: o.id, type: o.type, label: o.label, fee: o.fee, ...(country === "US" && o.requireAddress ? {requireAddress:true} : {}) })),
      current, chosen: !!inv.deliveryChosenAt, locked: lock, quotable,
      address: addr && addr.zip ? { name: addr.name || "", line1: addr.line1 || "", line2: addr.line2 || "", city: addr.city || "", state: addr.state || "", zip: addr.zip || "" } : null,
    },
    payments: desktopCollection ? [] : paymentMethods_(org, settings, !!env.STRIPE_SECRET_KEY),
    // Paid by gift card so far (a payment, listed as "Paid by gift card ••1234"), and what can still be added.
    giftCardPaid: (order.payments || []).filter(p => !p.voidedAt && /^Gift card/i.test(String(p.reference || "")) && Number(p.amount) > 0)
      .map(p => ({ label: String(p.reference).slice(0, 40), amount: Number(p.amount) })),
    addOns: desktopCollection ? {} : await addOns_(env, order, org, settings),
    terms: desktopCollection ? null : await termsView_(env, order),
  };
}

// Loads the invoice + its order + its shop, or answers why it can't be shown.
async function loadInvoice_(env, token) {
  if (!TOKEN_RE.test(token)) return { error: jsonResponse({ status: "error", message: "This invoice link isn't valid." }, 404) };
  const inv = await getOrderInvoice(env.DB, token);
  if (!inv) return { error: jsonResponse({ status: "error", message: "This invoice link isn't valid." }, 404) };
  if (invoiceExpired(inv)) return { error: jsonResponse({ status: "error", message: "This invoice link has expired — contact us for a new one." }, 410) };
  const order = await getOrderById(env.DB, inv.orderId);
  if (!order) return { error: jsonResponse({ status: "error", message: "This invoice link isn't valid." }, 404) };
  if (order.voidedAt || !(order.items || []).some(it => !it.cancelDate)) {
    return { error: jsonResponse({ status: "error", message: "This order was cancelled — there's nothing to pay." }, 410) };
  }
  const org = await getOrgById(env.DB, order.orgId);
  if (!org) return { error: jsonResponse({ status: "error", message: "This invoice link isn't valid." }, 404) };
  return { inv, order, org };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) return jsonResponse({ status: "error", message: "The server isn't set up correctly." }, 500);
  const rl = await rateLimited(env, "invoice", request, 60);
  if (rl.blocked) return rateLimitResponse(rl.retryAfter);
  const token = String(new URL(request.url).searchParams.get("token") || "").trim();
  const got = await loadInvoice_(env, token);
  if (got.error) return got.error;
  if (!got.inv.viewedAt) await markInvoiceViewed(env.DB, token).catch(() => {});
  return jsonResponse({ status: "ok", invoice: await invoiceView_(env, got.inv, got.order, got.org) });
}

// The fresh answer after a code or a card was added.
async function freshInvoice_(env, token, orderId, org) {
  const fresh = await getOrderById(env.DB, orderId);
  const freshInv = await getOrderInvoice(env.DB, token);
  return jsonResponse({ status: "ok", invoice: await invoiceView_(env, freshInv, fresh, org) });
}
const INVOICE_CHANGE_CLOSED_ = "This order can no longer be changed online — contact us.";

// A discount code typed on the invoice: the same db function the order page uses, for this order only.
async function applyCode_(context, body, got, token) {
  const { request, env } = context;
  const { order, org } = got;
  const rl = await rateLimited(env, "invoice_code", request, 10);
  if (rl.blocked) return rateLimitResponse(rl.retryAfter);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!code) return jsonResponse({ status: "error", message: "Enter a discount code." }, 400);
  if (code.length > 64) return jsonResponse({ status: "error", message: "This code isn't valid." }, 400);
  const add = await addOns_(env, order, org, await getGlobalSettings(env.DB).catch(() => ({})));
  if (!add.code) return jsonResponse({ status: "error", message: "A discount code can't be added to this order now." }, 409);
  if (order.placedAt && await isMonthClosed(env.DB, await placedMonth_(env.DB, order))) return jsonResponse({ status: "error", message: INVOICE_CHANGE_CLOSED_ }, 409);
  let r;
  try { r = await applyOrderDiscountCode(env.DB, { orderId: order.orderId, code, today: await localToday(env), by: "customer-invoice" }); }
  catch (e) { console.error("A discount code on an invoice failed:", order.orderId, e); return jsonResponse({ status: "error", message: "We couldn't check that code just now. Please try again." }, 500); }
  if (!r || r.ok === false) return jsonResponse({ status: "error", message: String((r && (r.reason || r.message)) || "This code isn't valid.") }, 400);
  const record = insertAuditLog(env.DB, { orgId: order.orgId, orderId: order.orderId, action: "order.invoice_code_applied",
    detail: { code: code.toUpperCase().slice(0, 64) }, actor: "customer-invoice", ip: request.headers.get("CF-Connecting-IP") || null })
    .catch((e) => console.error("Invoice code applied, but recording it failed:", order.orderId, e));
  if (typeof context.waitUntil === "function") context.waitUntil(record); else await record;
  return freshInvoice_(env, token, order.orderId, org);
}

// Taking a code back off the invoice's order (the Remove by it): the same db function the order page uses, for this order
// only, while codesRemovable_ says the order can still change. Rate limited as applyCode is.
async function removeCode_(context, body, got, token) {
  const { request, env } = context;
  const { order, org } = got;
  const rl = await rateLimited(env, "invoice_code", request, 10);
  if (rl.blocked) return rateLimitResponse(rl.retryAfter);
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  if (!code || code.length > 64) return jsonResponse({ status: "error", message: "That code isn't on this order." }, 400);
  if (!(Array.isArray(order.discountCodes) ? order.discountCodes : []).some(c => String(c).toUpperCase() === code)) {
    return jsonResponse({ status: "error", message: "That code isn't on this order." }, 400);
  }
  if (order.placedAt && await isMonthClosed(env.DB, await placedMonth_(env.DB, order))) return jsonResponse({ status: "error", message: INVOICE_CHANGE_CLOSED_ }, 409);
  if (!(await codesRemovable_(env, order))) return jsonResponse({ status: "error", message: "A code can't be taken off this order now." }, 409);
  let r;
  try { r = await removeOrderDiscountCode(env.DB, { orderId: order.orderId, code }); }
  catch (e) { console.error("Taking a code off an invoice failed:", order.orderId, e); return jsonResponse({ status: "error", message: "We couldn't take that code off just now. Please try again." }, 500); }
  if (!r || r.ok === false) return jsonResponse({ status: "error", message: String((r && (r.reason || r.message)) || "That code isn't on this order.") }, 400);
  const record = insertAuditLog(env.DB, { orgId: order.orgId, orderId: order.orderId, action: "order.invoice_code_removed",
    detail: { code: String(r.removed || code).slice(0, 64), discount: { from: Number(order.discountAmount) || 0, to: (Number(r.discountCents) || 0) / 100 } },
    actor: "customer-invoice", ip: request.headers.get("CF-Connecting-IP") || null })
    .catch((e) => console.error("Invoice code removed, but recording it failed:", order.orderId, e));
  if (typeof context.waitUntil === "function") context.waitUntil(record); else await record;
  return freshInvoice_(env, token, order.orderId, org);
}

// A gift card typed on the invoice: it pays up to its balance of what is owed (redeemGiftCard takes the smallest of the
// amount asked, the balance and the balance due, in one conditional step). Only the last four digits are ever kept in a log.
async function applyGiftCard_(context, body, got, token) {
  const { request, env } = context;
  const { order, org } = got;
  const rl = await rateLimited(env, "invoice_giftcard", request, 10);
  if (rl.blocked) return rateLimitResponse(rl.retryAfter);
  const typed = String(typeof body.code === "string" ? body.code : "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!typed) return jsonResponse({ status: "error", message: "Enter your gift card number." }, 400);
  if (typed.length !== 16) return jsonResponse({ status: "error", message: "That gift card number isn't right." }, 400);
  const add = await addOns_(env, order, org, await getGlobalSettings(env.DB).catch(() => ({})));
  if (!add.giftCard) return jsonResponse({ status: "error", message: "A gift card can't be used on this order now." }, 409);
  const today = await localToday(env);
  if (await isMonthClosed(env.DB, String(today).slice(0, 7))) return jsonResponse({ status: "error", message: INVOICE_CHANGE_CLOSED_ }, 409);
  const dueCents = Math.round(Number(order.balanceDue) * 100);
  const last4 = typed.slice(-4);
  // The key names this state of the order (its payment rows, voided ones included): a double click repeats it, but the
  // same card typed again after staff voided its payment is a new spend, not a "done already" that pays nothing.
  const payRows = Array.isArray(order.payments) ? order.payments.length : 0;
  let r;
  try {
    r = await redeemGiftCard(env.DB, { code: typed, orderId: order.orderId, amountCents: dueCents, by: "customer-invoice",
      requestKey: "invgc:" + order.orderId + ":" + last4 + ":" + dueCents + ":" + payRows });
  } catch (e) { console.error("A gift card on an invoice failed:", order.orderId, e); return jsonResponse({ status: "error", message: "We couldn't use that gift card just now. Please try again." }, 500); }
  if (!r || r.ok === false) return jsonResponse({ status: "error", message: String((r && (r.reason || r.message)) || "That gift card number isn't right.") }, 400);
  const record = insertAuditLog(env.DB, { orgId: order.orgId, orderId: order.orderId, action: "order.invoice_gift_card_used",
    detail: { card: "••" + last4, takenCents: Number(r.takenCents) || 0 }, actor: "customer-invoice", ip: request.headers.get("CF-Connecting-IP") || null })
    .catch((e) => console.error("Invoice gift card used, but recording it failed:", order.orderId, e));
  if (typeof context.waitUntil === "function") context.waitUntil(record); else await record;
  return freshInvoice_(env, token, order.orderId, org);
}

// A PO number typed on the invoice of a Net 30 order: saved as the customer's (not accepted — staff confirm it), for
// this order only. Refused once the shop has accepted a PO, and on an order without Net 30 terms.
async function setInvoicePo_(context, body, got, token) {
  const { request, env } = context;
  const { order, org } = got;
  const rl = await rateLimited(env, "invoice_po", request, 10);
  if (rl.blocked) return rateLimitResponse(rl.retryAfter);
  const poNumber = typeof body.poNumber === "string" ? body.poNumber.trim() : "";
  if (!poNumber) return jsonResponse({ status: "error", message: "Enter your PO number." }, 400);
  if (poNumber.length > INVOICE_PO_MAX_) return jsonResponse({ status: "error", message: "A PO number can be up to 60 characters." }, 400);
  if (!order.net30) return jsonResponse({ status: "error", message: "This order doesn't take a PO number — contact us if you need one on it." }, 409);
  if (order.poAcceptedAt) return jsonResponse({ status: "error", message: "Your PO is already on this order — contact us to change it." }, 409);
  if (order.paid && Number(order.balanceDue) <= 0) return jsonResponse({ status: "error", message: "This order is already paid — contact us if you need your PO number on it." }, 409);
  const before = String(order.poNumber || "");
  let r;
  try {
    r = await setOrderTerms(env.DB, order.orderId, { net30: true, termsDays: Number(order.termsDays) > 0 ? Number(order.termsDays) : null,
      poNumber, typedByCustomer: true, by: "customer-invoice" });
  } catch (e) { console.error("A PO number on an invoice failed:", order.orderId, e); return jsonResponse({ status: "error", message: "We couldn't save your PO number just now. Please try again." }, 500); }
  // A refusal from the rules (accepted meanwhile, say) is the db's sentence; it is written for the customer.
  if (r && (r.ok === false || r.error)) return jsonResponse({ status: "error", message: String(r.error || r.reason || r.message || "We couldn't save your PO number.") }, 409);
  const record = insertAuditLog(env.DB, { orgId: order.orgId, orderId: order.orderId, action: "order.invoice_po_typed",
    detail: { poNumber: { from: before, to: poNumber } }, actor: "customer-invoice", ip: request.headers.get("CF-Connecting-IP") || null })
    .catch((e) => console.error("Invoice PO number saved, but recording it failed:", order.orderId, e));
  if (typeof context.waitUntil === "function") context.waitUntil(record); else await record;
  return freshInvoice_(env, token, order.orderId, org);
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return jsonResponse({ status: "error", message: "The server isn't set up correctly." }, 500);
  const rl = await rateLimited(env, "invoice", request, 30);
  if (rl.blocked) return rateLimitResponse(rl.retryAfter);
  let body;
  try { body = await request.json(); }
  catch { return jsonResponse({ status: "error", message: "The request couldn't be read." }, 400); }
  const token = String((body && body.token) || "").trim();
  const got = await loadInvoice_(env, token);
  if (got.error) return got.error;
  const { inv, order, org } = got;
  if (await desktopCollects_(env.DB, order.orderId))
    return jsonResponse({ status: "error", message: "The shop handles changes and payments for this order. Please contact the shop." }, 409);
  if (body.action === "applyCode") return applyCode_(context, body, got, token);
  if (body.action === "removeCode") return removeCode_(context, body, got, token);
  if (body.action === "applyGiftCard") return applyGiftCard_(context, body, got, token);
  if (body.action === "setInvoicePo") return setInvoicePo_(context, body, got, token);
  if (body.action !== "setDelivery") return jsonResponse({ status: "error", message: "That action isn't recognized." }, 400);

  const lock = await deliveryLock_(env.DB, inv, order);
  if (lock) {
    const why = { fixed: "The delivery method for this order is already set.", delivered: "This order has already been delivered.",
      shipped: "This order has already shipped.", paid: "This order is already paid — contact us to change how you'll get it.",
      closed: "This order can no longer be changed online — contact us." }[lock];
    return jsonResponse({ status: "error", message: why }, 409);
  }

  const { country } = await getLocaleSettings(env.DB);
  const options = await deliveryOptions_(env, org, country);
  const offersShipping = options.some(o => o.type === "shipping");
  const items = (order.items || []).filter(it => !it.cancelDate);
  const quoteToken = body.quoteToken ? String(body.quoteToken) : "";
  const wantsQuoteLater = !!body.manualShipping;
  let cost = 0, method = "", address = null, choice = "", label = "";

  if (quoteToken || wantsQuoteLater) {
    if (!offersShipping) return jsonResponse({ status: "error", message: "This shop doesn't offer shipping — please choose another option." }, 400);
    // Same whitelist + state-vs-ZIP check as a storefront order (the state decides the sales tax).
    const ac = cleanShippingAddress(body.shippingAddress, country);
    if (ac.error) return jsonResponse({ status: "error", message: ac.error }, 400);
    address = ac.address;
    if (!address || !address.line1 || !address.city || !address.zip) return jsonResponse({ status: "error", message: "Enter the full address to ship to." }, 400);
    if (quoteToken) {
      const q = await verifyQuote(env, quoteToken);
      if (!q.ok) return jsonResponse({ status: "error", message: q.reason }, 400);
      if (q.orgId !== order.orgId || q.items !== canonicalItems(items.map(it => ({ productId: it.productId, qty: it.qty })))) {
        return jsonResponse({ status: "error", message: "This order changed since shipping was quoted — please get the shipping rates again." }, 400);
      }
      if (address.zip !== q.zip) return jsonResponse({ status: "error", message: "The ZIP doesn't match the one the rate was quoted for — please get the shipping rates again." }, 400);
      cost = q.amountCents / 100; method = String(q.method || "").slice(0, 100);
      choice = "shipping"; label = `Shipping (${method}) — $${cost.toFixed(2)}`;
    } else {
      // "Cost to follow" is the server's call, as on the storefront (orders.js): only an order no box
      // fits may skip a carrier rate — otherwise asking for it would be a way to ship with no charge.
      let fitsABox = true;
      try {
        const products = await getProductsByOrg(env.DB, order.orgId, false);
        const weightOf = new Map(products.map(p => [String(p.productId), p.shipWeightOz]));
        const digital = new Set(products.filter(p => p.digital).map(p => String(p.productId)));   // nothing to box, as in /api/shipping
        let presets = null, packAs = null;
        try { presets = await getBoxPresets(env.DB); } catch (_) {}
        try { packAs = await getCategoryPackMap(env.DB); } catch (_) {}
        fitsABox = !!selectBox(items.filter(it => !digital.has(String(it.productId))).map(it => ({ type: it.type, qty: Number(it.qty) || 1,
          weightOz: typeof weightOf.get(it.productId) === "number" ? weightOf.get(it.productId) : 0 })), presets, packAs);
      } catch (e) { console.error("Could not check the box for an invoice's cost-to-follow:", e); }
      if (fitsABox) return jsonResponse({ status: "error", message: "Shipping for this order can be quoted now — tap “Show shipping options” and choose a rate." }, 400);
      choice = "shipping-quote"; label = "Shipping — cost to follow";
    }
  } else {
    const wanted = String(body.deliveryOptionId == null ? "" : body.deliveryOptionId);
    const pick = options.filter(o => o.type !== "shipping").find(o => o.id === wanted);
    if (!pick) return jsonResponse({ status: "error", message: wanted ? "That option is no longer offered — please reload the page and choose again." : "Please choose how you'd like to get your order." }, 400);
    const checked = customDeliveryAddress(pick, country, body.shippingAddress);
    if (checked.error) return jsonResponse({ status: "error", message: checked.error }, 400);
    address = checked.address;
    if (pick.type === "custom") { cost = Number(pick.fee) || 0; method = pick.label; choice = "option:" + pick.id; label = `${pick.label} — ${cost > 0 ? "$" + cost.toFixed(2) : "Free"}`; }
    else { choice = "pickup"; label = pick.label || "Local pickup"; }
  }

  // Weight from the catalog (used later to buy a label), as order submission does.
  let weightOz = Number(order.totalWeightOz) || 0;
  try {
    const byId = Object.fromEntries((await getProductsByOrg(env.DB, order.orgId, false)).map(p => [p.productId, p]));
    weightOz = items.reduce((sum, it) => { const w = productShipWeightOz(byId[it.productId], it.size); return sum + (w > 0 ? w : 8) * (Number(it.qty) || 1); }, 0);
  } catch (e) {}

  const before = { shippingCost: order.shippingCost, shippingMethod: order.shippingMethod, hasAddress: !!(order.shippingAddress && order.shippingAddress.zip) };
  await updateOrderShipping(env.DB, order.orderId, { shippingAddress: address, totalWeightOz: weightOz, shippingCost: cost, shippingMethod: method,
    parcelLength: order.parcelLength, parcelWidth: order.parcelWidth, parcelHeight: order.parcelHeight });
  await markInvoiceDeliveryChosen(env.DB, token, choice);

  // On the record: who changed the order's delivery (the customer, through their invoice link), from where.
  const where = address ? [address.name, address.line1, address.line2, `${address.city}, ${address.state} ${address.zip}`].filter(Boolean).join(", ") : "";
  const record = Promise.all([
    insertAuditLog(env.DB, { orgId: order.orgId, orderId: order.orderId, action: "order.invoice_delivery_chosen",
      detail: { choice, label, from: before, shipTo: where || undefined }, actor: "customer-invoice", ip: request.headers.get("CF-Connecting-IP") || null }),
    sendInvoiceDeliveryNotification(env, { orderId: order.orderId, orgId: order.orgId, customerName: order.customerName, choice: label, detail: where ? "Ship to: " + where : "" }),
  ]).catch((e) => console.error("Invoice delivery choice saved, but recording it failed:", order.orderId, e));
  if (typeof context.waitUntil === "function") context.waitUntil(record); else await record;

  const fresh = await getOrderById(env.DB, order.orderId);
  const freshInv = await getOrderInvoice(env.DB, token);
  return jsonResponse({ status: "ok", invoice: await invoiceView_(env, freshInv, fresh, org) });
}
