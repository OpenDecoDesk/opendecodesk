// Ordering blanks from a supplier through PromoStandards (migrations/0072) — the part shared by the admin
// actions (functions/api/orders.js: previewSupplierOrder / placeSupplierOrder / checkSupplierOrderShipments)
// and the 6 AM roll-up (daily-digest.js), which asks the supplier for the tracking numbers of orders placed here.
//
// Nothing the browser sends about parts, prices or stock is trusted: planSupplierOrder() looks each blank up
// in our database, finds the supplier's part for its color + size with a live getProduct, and (when the
// connection has the Inventory service) checks the supplier's stock.
import { getVendorConnectionRow, listVendorConnections, getBlanksForSupplierOrder, supplierOrdersAwaitingShipment, CHECK_DUE_MS, setSupplierOrdersChecked, recordSupplierShipments, getShipFromAddress,
  brandContext_, brandRuleFor_, brandApprovalCovers_, itemColorOf_, lineBlankIdOf_ } from "./db.js";
import { psGetParts, psPartFor_, psNorm_, psSizeKey_, psGetInventory, psGetShipments, PS_OVERRIDES } from "./promostandards.js";
import { decryptVendorCredentials } from "./vendorCredentials.js";
import { vendorLogFetch } from "./vendorLog.js";

export const SUPPLIER_ORDER_MAX_LINES = 100;
export const SUPPLIER_ORDER_MAX_QTY = 5000;
const SUPPLIER_ORDER_MAX_STYLES = 20;

// A connection ready to call: {conn} or {error, code}. The login is decrypted here and used only for the calls.
// `log` = {context, actor, defer}: every call with this connection is logged in full (vendorLog.js).
export async function supplierConnection(env, id, log = {}) {
  const row = await getVendorConnectionRow(env.DB, id);
  if (!row) return { error: "Connection not found", code: 404 };
  let credentials;
  try { credentials = await decryptVendorCredentials(env, row.credentialsEnc); }
  catch (e) { return { error: e.message, code: 400 }; }
  if (!credentials) return { error: "This connection has no login yet — add it under Vendor integrations.", code: 400 };
  let endpoints = {}, overrides = {};
  try { endpoints = JSON.parse(row.endpointsJson || "{}"); } catch (e) {}
  try { overrides = JSON.parse(row.overridesJson || "{}"); } catch (e) {}
  return { conn: { id: Number(row.id), name: row.name, companyCode: row.companyCode, endpoints, overrides, credentials, environment: endpoints.environment === "test" ? "test" : "production",
    fetch: vendorLogFetch(env, Number(row.id), log) } };
}

// Which waiting order lines a supplier order takes care of. `rows` = Blanks to order's rows (getBlanksToOrder), `lines` =
// the order's (blankId, color, size, qty, restockQty), `want` = the line ids it was placed for. A line counts only when all
// its pieces are covered by what was ordered, the free stock on hand and what is already on its way, longest waiting first;
// one that isn't stays on Blanks to order. → { itemIds, short: how many of `want` stay, spareOf(line): the pieces it buys
// beyond the lines covered (below 0: what they take from the shelf or from pieces already on their way) }.
export function supplierOrderCovers(rows, lines, want) {
  const keyOf = (x) => x.blankId + "\u0001" + (x.color || "") + "\u0001" + (x.size || "");
  const rowAt = new Map(rows.map(r => [keyOf(r), r])), itemIds = [], usedOf = new Map();
  let short = 0;
  for (const l of lines) {
    const r = rowAt.get(keyOf(l));
    if (!r) continue;
    const free = Math.max(0, (Number(r.onHand) || 0) - (Number(r.reserved) || 0));
    const have = l.qty + Math.max(0, free + (Number(r.restockOnOrder) || 0));
    let used = 0;
    (r.items || []).forEach((id, i) => {
      if (!want.has(id)) return;
      const n = Number((r.itemQtys || [])[i]) || 0;
      if (used + n <= have) { used += n; itemIds.push(id); } else short++;
    });
    usedOf.set(keyOf(l), used);
  }
  return { itemIds, short, spareOf: (l) => l.qty - (usedOf.get(keyOf(l)) || 0) };
}

// The ship methods offered for a supplier (its override list, else UPS Ground only).
export function supplierShipMethods(companyCode) {
  const o = PS_OVERRIDES[companyCode];
  return o && Array.isArray(o.shipMethods) && o.shipMethods.length ? o.shipMethods : [{ carrier: "UPS", service: "GROUND", label: "UPS Ground" }];
}

// The shop's address as the order's ship-to; `missing` lists what's blank (the order is refused until it's set).
export async function supplierShipTo(env) {
  const a = await getShipFromAddress(env.DB, env);
  const missing = [["street1", "street"], ["city", "city"], ["state", "state"], ["zip", "ZIP"]].filter(([k]) => !String(a[k] || "").trim()).map(([, label]) => label);
  return { shipTo: { company: a.name || "", street1: a.street1 || "", street2: "", city: a.city || "", state: a.state || "", zip: a.zip || "", email: a.email || "", phone: a.phone || "" }, missing };
}

// Cleans what the browser sent: [{blankId, color, size, qty}] → merged (one line per blank / color / size — a
// supplier checks stock per line), or {error}.
export function cleanSupplierOrderLines(lines) {
  if (!Array.isArray(lines) || !lines.length) return { error: "Nothing to order." };
  if (lines.length > SUPPLIER_ORDER_MAX_LINES) return { error: `At most ${SUPPLIER_ORDER_MAX_LINES} lines in one order.` };
  const merged = new Map();
  for (const l of lines) {
    const blankId = Number(l && l.blankId);
    const qty = l && l.qty;
    if (!Number.isInteger(blankId) || blankId <= 0) return { error: "A line has no blank." };
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1 || qty > SUPPLIER_ORDER_MAX_QTY) return { error: `Each quantity must be a whole number from 1 to ${SUPPLIER_ORDER_MAX_QTY}.` };
    const color = String((l && l.color) || "").slice(0, 60), size = String((l && l.size) || "").slice(0, 40);
    const restockQty = Math.min(qty, Math.max(0, Math.floor(Number(l && l.restockQty) || 0)));   // beyond the order lines it's for
    const key = blankId + "\u0001" + color + "\u0001" + size;
    const prev = merged.get(key);
    if (prev) { prev.qty += qty; prev.restockQty += restockQty; } else merged.set(key, { blankId, color, size, qty, restockQty });
  }
  const out = [...merged.values()];
  if (out.some(l => l.qty > SUPPLIER_ORDER_MAX_QTY)) return { error: `Each quantity must be a whole number from 1 to ${SUPPLIER_ORDER_MAX_QTY}.` };
  return { lines: out };
}

// The order as it would go to the supplier: per line the supplier's part, its stock (when the connection has the
// Inventory service), our unit price (the blank's vendor price, else its average cost) and what's wrong with it.
// A line with a `problem` can't be ordered; a `note` is only worth knowing.
export async function planSupplierOrder(env, conn, rawLines) {
  const cleaned = cleanSupplierOrderLines(rawLines);
  if (cleaned.error) return { error: cleaned.error };
  const info = await getBlanksForSupplierOrder(env.DB, cleaned.lines.map(l => l.blankId));
  const sameCompany = new Set((await listVendorConnections(env.DB)).filter(c => c.companyCode === conn.companyCode).map(c => Number(c.id)));
  const lines = cleaned.lines.map(l => {
    const e = info.get(l.blankId);
    const b = e ? e.blank : null;
    const z = e ? e.sizes.get(l.color + "\u0001" + l.size) : null;
    const unitCents = z ? (z.vendorPriceCents != null ? Number(z.vendorPriceCents) : Number(z.purchasePriceCents) || 0) : 0;
    const out = { blankId: l.blankId, blank: b ? b.name || "" : "", brand: b ? b.brand || "" : "", color: l.color, size: l.size, style: b ? String(b.sku || "").trim() : "",
      qty: l.qty, restockQty: l.restockQty || 0, unitCents, productId: "", partId: "", available: null, problem: "", problemKind: "", note: "" };
    // problemKind: "blank" (ours: gone, no style #, not linked), "part" (the supplier has no such part), "stock"
    // (short), "lookup" (the supplier couldn't be asked) — the window unticks only the first two.
    const bad = (kind, msg) => { out.problem = msg; out.problemKind = kind; };
    if (!b) bad("blank", "This blank no longer exists.");
    else if (!z) bad("blank", "The blank has no such color and size.");
    else if (!out.style) bad("blank", "The blank has no style # (its SKU), so the supplier can't be asked for it.");
    else if (!sameCompany.has(Number(b.vendorConnectionId))) bad("blank", `This blank isn't linked to ${conn.name} — link it under Settings → Vendor integrations.`);
    if (!out.problem && !unitCents) out.note = "No price on file — the supplier charges its own price.";
    return out;
  });
  const styles = [...new Map(lines.filter(l => !l.problem).map(l => [l.style + "\u0001" + l.brand, { style: l.style, brand: l.brand }])).values()];
  if (styles.length > SUPPLIER_ORDER_MAX_STYLES) return { error: `At most ${SUPPLIER_ORDER_MAX_STYLES} different styles in one order — split it in two.` };
  const checked = await Promise.all(styles.map(async (s) => {
    try {
      const parts = await psGetParts(conn, s.style, { brand: s.brand });
      return { ...s, parts };
    } catch (e) { return { ...s, error: e.message || "The supplier couldn't be asked about this style." }; }
  }));
  const byStyle = new Map(checked.map(c => [c.style + "\u0001" + c.brand, c]));
  for (const l of lines) {
    if (l.problem) continue;
    const c = byStyle.get(l.style + "\u0001" + l.brand);
    if (c.error) { l.problem = c.error; l.problemKind = /not found|no product/i.test(c.error) ? "part" : "lookup"; continue; }
    l.productId = c.parts.productId;
    l.partId = psPartFor_(c.parts, l.color, l.size);
    const ambiguous = c.parts.ambiguous && c.parts.ambiguous[psNorm_(l.color) + "|" + psSizeKey_(l.size)];
    if (!l.partId) { l.problem = ambiguous ? `${conn.name} lists more than one part for ${[l.color, l.size].filter(Boolean).join(" / ")} in style ${l.style} — order it by hand.`
      : `${conn.name} has no ${[l.color, l.size].filter(Boolean).join(" / ") || "such part"} in style ${l.style}.`; l.problemKind = "part"; }
  }
  // Stock: one call per style, for its parts only.
  let stockChecked = false;
  if (conn.endpoints.inv) {
    stockChecked = true;
    await Promise.all(checked.filter(c => !c.error).map(async (c) => {
      const mine = lines.filter(l => !l.problem && l.style === c.style && l.brand === c.brand);
      if (!mine.length) return;
      try {
        const levels = await psGetInventory(conn, c.parts.productId, mine.map(l => l.partId));
        for (const l of mine) {
          l.available = levels[l.partId] != null ? levels[l.partId] : 0;
          if (l.qty > l.available) { l.problem = l.available ? `Only ${l.available} in stock at ${conn.name}.` : `Out of stock at ${conn.name}.`; l.problemKind = "stock"; }
        }
      } catch (e) { for (const l of mine) l.note = (l.note ? l.note + " " : "") + "Stock couldn't be checked: " + (e.message || "error"); }
    }));
  }
  const totalCents = lines.filter(l => !l.problem).reduce((t, l) => t + l.unitCents * l.qty, 0);
  const lookup = lines.find(l => l.problemKind === "lookup");
  return { lines, totalCents, total: totalCents / 100, problems: lines.filter(l => l.problem).length, stockChecked, lookupError: lookup ? lookup.problem : "" };
}

// Asks the supplier for the shipments of orders placed here and records each new tracking number as a blank
// shipment. `opts.order` checks one order; otherwise up to `opts.limit` placed orders from the last 30 days, the ones
// longest without a look first. A connection without the Order Shipment Notification service is never asked, one with no
// login takes no turns, and one that fails twice in a row isn't asked again in this run, so the others get theirs.
// `opts.dueOnly`: only the ones not looked at yet today (the morning's own checks). `opts.limit` 0: none, just say if any are due.
// Returns {checked, added, errors: [{poNumber, message}], more?: some that are due weren't reached}. Never throws for one order's failure.
export async function checkSupplierShipments(env, opts = {}) {
  const limit = opts.limit ?? 10, orders = opts.order ? [opts.order] : await supplierOrdersAwaitingShipment(env.DB, { days: 30, limit: limit + 1, dueOnly: !!opts.dueOnly });
  const out = { checked: 0, added: 0, errors: [] }, logs = [];
  const conns = new Map(), failed = new Map(), due = Date.now() - CHECK_DUE_MS;
  // Their turn is used up first, whatever comes of it: an order that can't be asked about goes to the back of the line.
  const now = new Date().toISOString(), marked = new Set(orders.slice(0, limit)), reached = new Set();
  if (marked.size) await setSupplierOrdersChecked(env.DB, [...marked].map(o => [o.id, now]));
  let asked = 0;
  for (const o of orders) {
    if ((failed.get(o.connectionId) || 0) >= 2) continue;
    // A counted database (db.js runDatabase) that can't make many more queries on top of the `keep` the caller needs.
    if (asked >= limit || (typeof env.DB.queriesLeft === "function" && env.DB.queriesLeft() - (opts.keep || 0) < 9)) { if (!(Date.parse(o.lastShipmentCheckAt) > due)) out.more = true; if (asked >= limit) continue; break; }
    if (!conns.has(o.connectionId)) conns.set(o.connectionId, await supplierConnection(env, o.connectionId, { context: opts.context || "shipment-check", actor: opts.actor || "", defer: (p) => logs.push(p) }));
    const c = conns.get(o.connectionId), problem = c.error || (c.conn.endpoints.osn ? "" : `${c.conn.name} has no shipment service set up, so its tracking numbers can't be looked up here. Add them on the order.`);
    if (problem) { out.errors.push({ poNumber: o.poNumber, message: problem }); failed.set(o.connectionId, 2); continue; }
    if (!marked.has(o)) await setSupplierOrdersChecked(env.DB, [[o.id, now]]);
    reached.add(o); asked++;
    try {
      const shipments = await psGetShipments(c.conn, o.poNumber);
      out.added += await recordSupplierShipments(env.DB, o, shipments);
      out.checked++;
      failed.set(o.connectionId, 0);
    } catch (e) { failed.set(o.connectionId, (failed.get(o.connectionId) || 0) + 1); out.errors.push({ poNumber: o.poNumber, message: e.message || "Failed" }); }
  }
  // The ones not asked after all keep their place.
  const back = [...marked].filter(o => !reached.has(o));
  if (back.length) await setSupplierOrdersChecked(env.DB, back.map(o => [o.id, o.lastShipmentCheckAt]));
  await Promise.all(logs);
  return out;
}

// Restricted brands (migrations/0075): a style (blank) of a ruled brand ordered at or over its large quantity needs
// the supplier's logo approval on every product the pieces are for (found from the order lines, itemIds). Returns
// {needsApproval: [{brand, style, blank, pieces, threshold, note, missing: [{orgId, productId, name}]}], restockOnly:
// [{brand, style, pieces, threshold}]} — restockOnly = a large quantity with no order line behind it (no logo to
// review yet): shown, not blocking.
export async function supplierOrderApprovalCheck(env, planLines, itemIds) {
  const ctx = await brandContext_(env.DB);
  const styles = new Map();
  for (const l of planLines || []) {
    const b = ctx.blankAt.get(Number(l.blankId));
    const rule = b ? brandRuleFor_(ctx.rules, b.brand) : null;
    if (!rule || !rule.largeNeedsApproval) continue;
    const e = styles.get(l.blankId) || styles.set(l.blankId, { brand: rule.brand, style: b.sku || b.name || "", blank: b.name || "", pieces: 0, threshold: rule.threshold, note: rule.note || "" }).get(l.blankId);
    e.pieces += Number(l.qty) || 0;
  }
  const big = [...styles.entries()].filter(([, e]) => e.pieces >= e.threshold);
  const out = { needsApproval: [], restockOnly: [] };
  if (!big.length) return out;
  const ids = [...new Set((itemIds || []).map(Number).filter(Boolean))].slice(0, 5000);
  const { results: lines } = await env.DB.prepare(`SELECT oi.*, p.name AS productName FROM order_items oi LEFT JOIN products p ON p.orgId = oi.orgId AND p.productId = oi.productId
    WHERE oi.id IN (SELECT value FROM json_each(?)) AND oi.cancelDate IS NULL`).bind(JSON.stringify(ids)).all();
  for (const [blankId, e] of big) {
    const products = new Map();
    for (const ln of lines) {
      if (!ln.productId) continue;
      if (lineBlankIdOf_(ln, ctx.linkAt.get([ln.orgId, ln.productId, itemColorOf_(ln), ln.size || ""].join("\u0001"))) !== Number(blankId)) continue;
      products.set(ln.orgId + "|" + ln.productId, { orgId: ln.orgId, productId: ln.productId, name: ln.productName || ln.productId });
    }
    if (!products.size) { out.restockOnly.push({ brand: e.brand, style: e.style, pieces: e.pieces, threshold: e.threshold }); continue; }
    const missing = [...products.values()].filter(p => !brandApprovalCovers_(ctx.approvals, p.orgId, p.productId, e.brand, e.pieces));
    if (missing.length) out.needsApproval.push({ ...e, missing });
  }
  return out;
}
