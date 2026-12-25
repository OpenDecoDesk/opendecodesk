process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// The Orders board's card menu (phase 12: ⋯, right-click, Shift+F10 / the menu key, long-press) and the Orders list it
// shares its actions with. The real orders.js / db.js / board.js on sql.js; the real admin.js and board scripts in jsdom,
// with fetch routed to that orders.js. Invented shops, orders and people only; fixed dates, the business on Chicago time.
//   1. When the order can't be read, a small menu still opens (Open in Orders list, Open in Run order, Copy order #).
//   2. The menu is built from orderActionList_: for every order state and built-in role, the same actions (and data) as
//      the Orders list offers that role, each a data-admin-action button the dispatcher runs — nothing the role can't use.
//   3. Grouped (Move to, Steps, Payment, Shipping, Documents & emails, Order, Close out, Danger last), separators between.
//   4. Disabled items stay, with their reason; a step item runs through the board's moves, not the list's setOrderStage_.
//   5. Move to ▸: the columns it can go to, then a separator and those it can't with why; "Nowhere from here".
//   6. Keyboard: Shift+F10 and the menu key open it on the first usable item; arrows, Home, End, → into a submenu, ← and
//      Escape back out of it, Escape / Tab close it and focus goes back to the card. Right-click opens it at the pointer,
//      a long press on a touch screen opens it too, a press elsewhere closes it; a phone gets a sheet with ‹ Back.
//   7. Pay on delivery and Net 30… follow the shop's rules (allowed, turned off, local sales only) and the role.
//   8. Open in Run order (Ready to run / In production, run.queue read and the production feature on) opens the Run
//      order on that one order. Print job ticket prints that order's ticket. Payments ▸ opens the window on one part.
//      The lines (Cancel a line ▸, Record a refund ▸, Check in garments…), Send design proof…, Add tracking…, Copy order #.
//   9. The Orders list after the refactor: its tracking and invoice cells are byte for byte what they were before phase 12
//      (a frozen copy below), and the actions its stacked Action cell offered are all still there (orderActionList_'s
//      cell pieces, byte for byte, and each on the row's ⋯ menu), for every order and role. The Action cell itself is now
//      the order's state notes, one primary (Mark as paid, else Mark completed, else the next step) and a ⋯ that opens
//      the board's menu in list mode. The only other changes are the money rule, and that a role without payments at Read
//      has no invoice or receipt button.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(20); } return !!f(); };

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\nreturn { insertOrder, createProduct };")();
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => globalThis.__actor || 'pat@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(ordersSource()) + "\nreturn onRequestPost;")();

// Fixed dates (UTC ISO), at the edges of a Chicago day: 00:10 and 23:50 Central.
const PLACED = "2026-11-02T06:10:00.000Z", LATE = "2026-11-03T05:50:00.000Z", STEP = "2026-11-04T15:00:00.000Z";

// ---- The Orders list's cells as they were before phase 12 (public/admin.js at the commit before the board), frozen here:
// phase 12 split adminActionCell into orderActionList_ + a renderer, and trackingCell / invoiceCell_ into their parts, and the
// list must draw exactly what it drew before. Run inside the page (its helpers: escapeHtml, adminCan_, podRule_, …).
function frozenCells() {
function frozenActionCell_(org, o){
  const dataAttrs = `data-org="${escapeHtml(org.orgId)}" data-order="${escapeHtml(o.orderId)}"`;
  // Each button only for a role that may use it (Users → Roles and permissions); the server refuses the rest anyway.
  const can = (fn, lvl) => adminCan_(fn, lvl);
  const deleteBtn = !can("orders.details", "full") ? "" : `<button class="admin-btn admin-btn-danger admin-btn-danger-solid" ${dataAttrs} data-need="orders.details:full" data-admin-action="deleteTransaction" style="margin-top:6px;">Void…</button>`;

  // Reorder (migrations/0120): a new Local sale in this shop with this order's items. Written out here, not through a helper
  // (tests lift this function out of the file on its own). For a role that may record a sale; a sale of a gift card has nothing to reorder.
  const reorderBtn = !can("orders.details", "edit") || (o.items || []).some(it => it.productId === "__giftcard__") ? "" : `<button class="admin-btn" ${dataAttrs} data-need="orders.details:edit" data-admin-action="reorderOrder_" title="Start a new Local sale with this order's items" style="margin-top:4px;">Reorder</button>`;
  const paymentsBtn = !can("orders.payments", "read") ? "" : `<button class="admin-btn" ${dataAttrs} data-admin-action="showPaymentsModal" style="margin-top:4px;">💰 Payments</button>`;
  // Link to a customer… / Unlink customer (migrations/0108). A voided order is left on the record it was on.
  // Written out here, not through a helper: tests lift this function out of the file on its own.
  const customerBtn = o.voidedAt || !can("customers.records", "edit") ? ""
    : Number.isInteger(Number(o.customerId)) && Number(o.customerId) > 0
      ? `<button class="admin-btn" ${dataAttrs} data-need="customers.records:edit" data-admin-action="unlinkOrderCustomer_" title="Take this order off its customer's record" style="margin-top:4px;">Unlink customer</button>`
      : `<button class="admin-btn" ${dataAttrs} data-need="customers.records:edit" data-admin-action="linkOrderCustomer_" title="Put this order on a customer's record" style="margin-top:4px;">Link to a customer…</button>`;

  if(o.items.every(it => it.cancelDate)){
    // Payments stays available: money recorded on a cancelled order must be voided/refunded before the order can be voided.
    return `<span class="muted-cell" style="font-size:12px;">Cancelled</span>` + reorderBtn + paymentsBtn + deleteBtn;
  }
  // The two customer emails are "Order received" and "Payment received" (email.js) — the button says which.
  const resendLabel = !o.paid ? (o.receivedEmailAt ? "Resend “Order received”" : "Send “Order received”") :
                      (o.confirmedEmailAt ? "Resend “Payment received”" : "Send “Payment received”");
  // Digital products (migrations/0086): the order's downloads — what's been used, Resend / Reset / Revoke — and, once
  // it's paid, Resend downloads straight from the row (a new link, emailed with the files when they fit).
  const digitalOn = featureOn_("digital");
  const dlBtn = (o.hasDownloads || o.hasDigital) && digitalOn ? `<button class="admin-btn" ${dataAttrs} data-admin-action="showDownloadsModal_" title="The customer's download link and files: what's been used, Reset, Revoke" style="margin-top:4px;">Downloads…</button>` : "";
  const resendDlBtn = o.hasDigital && digitalOn && (o.paid || o.paidForWork) && adminCan_("orders.downloads", "edit")
    ? `<button class="admin-btn" ${dataAttrs} data-need="orders.downloads:edit" data-admin-action="resendDownloadsNow_" title="Email the customer a new download link, with the files attached when they fit (the old link stops working)" style="margin-top:4px;">Resend downloads</button>` : "";
  // Downloads only: nothing to make or ship, so no rush, no shipping and no stages — paid, then completed.
  const rushBtn = o.digitalOnly || !can("orders.payments", "edit") ? "" : `<button class="admin-btn" ${dataAttrs} data-need="orders.payments:full" data-admin-action="showRushFeeModal_" title="Rush this order, or change its rush fee" style="margin-top:4px;">${o.rushRequested ? "Rush…" : "+ Rush…"}</button>`;

  // Pay on delivery (migrations/0105): offered on an unpaid order where the shop allows it — not when the shop limits it
  // to local sales (chosen in the Local sale window) — to a role with "Set orders to pay on delivery"; taken off again
  // from the same role. The steps go on before it's paid.
  const pod = podRule_(org.orgId);
  const podOnBtn = !o.paid && !o.payOnDelivery && !o.digitalOnly && !o.completedAt && pod.allowed && !pod.localSaleOnly && can("orders.payOnDelivery", "edit")
    ? `<button class="admin-btn" ${dataAttrs} data-on="1" data-need="orders.payOnDelivery:edit" data-admin-action="setPayOnDelivery_" title="The customer pays when it's delivered: blanks, the run and delivery go ahead before it's paid" style="margin-top:4px;">Pay on delivery</button>` : "";
  const podOffBtn = o.payOnDelivery && !o.paid && !o.completedAt && can("orders.payOnDelivery", "edit")
    ? `<button class="admin-btn" ${dataAttrs} data-on="0" data-need="orders.payOnDelivery:edit" data-admin-action="setPayOnDelivery_" title="Back to the usual rule: the steps wait for payment" style="margin-top:4px;">Not pay on delivery</button>` : "";
  const podTag = o.payOnDelivery && !o.paid ? `<div class="mono" style="font-size:11px;color:#b45309;margin-bottom:4px;" title="The steps go on before it's paid; it's completed once paid in full">Pay on delivery</div>` : "";
  // Net 30 terms (migrations/0121): Net 30… where the shop's orders may go on terms (or the order is on them already), and
  // Accept PO for a PO the customer typed — for a role with Net 30 terms on orders. Written out here, not through a helper
  // (tests lift this function out of the file on its own).
  const n30Allowed = !!(((window._ordersNet30 || {})[org.orgId]) || {}).allowed;
  const n30Status = !o.net30 ? "" : o.poStatus || (!String(o.poNumber || "").trim() ? "PO needed" : o.poAcceptedAt ? "accepted" : "PO to check");
  const termsBtn = !o.voidedAt && (o.net30 || (n30Allowed && !o.paid && !o.completedAt)) && can("orders.terms", "edit")
    ? `<button class="admin-btn" ${dataAttrs} data-need="orders.terms:edit" data-admin-action="showOrderTerms_" title="${o.net30 ? "This order's Net 30 terms: its PO, days and due date" : "Let the customer pay by invoice: the work goes ahead once a PO is in"}" style="margin-top:4px;">Net 30…</button>` : "";
  const acceptPoBtn = n30Status === "PO to check" && !o.voidedAt && can("orders.terms", "edit")
    ? `<button class="admin-btn" ${dataAttrs} data-need="orders.terms:edit" data-admin-action="acceptOrderPoRow_" title="The customer typed this PO: accept it to clear the order for work" style="margin-top:4px;">Accept PO</button>` : "";

  // Digitizing is often sent out before the order is paid, so Digitizing… is offered on an unpaid order too.
  const digitizingBtn = !can("production.digitizing", "read") ? "" : `<button class="admin-btn" ${dataAttrs} data-admin-action="showOrderDigitizing_" title="Designs sent to an outside digitizer for this order, and what they cost" style="margin-top:4px;">Digitizing…</button>`;
  // Every date on the order (paid or not: an unpaid order's dates can need fixing too, phase 9).
  const datesBtn = !can("orders.details", "edit") ? "" : `<button class="admin-btn" ${dataAttrs} data-need="orders.details:edit" data-admin-action="showOrderDates_" title="Every date on this order — change or clear any of them" style="margin-top:4px;">Dates…</button>`;
  // The printable job ticket (phase 9, public/admin-jobticket.js): the work order with its barcodes. Not for downloads only.
  const ticketBtn = o.digitalOnly || !can("orders.details", "read") ? "" : `<button class="admin-btn" ${dataAttrs} data-need="orders.details:read" data-admin-action="printJobTicket_" title="Print this order's job ticket: what to make, with barcodes to scan on the Run order" style="margin-top:4px;">Print job ticket</button>`;

  // Paid for everything but a rush fee (migrations/0082) counts as paid for the work: the stages go on — and so does
  // an order set to pay on delivery (migrations/0105).
  if(!workCleared_(o)){
    return (can("orders.payments", "edit") ? `<button class="admin-btn" ${dataAttrs} data-need="orders.payments:edit" data-admin-action="markOrderPaid">Mark as paid</button>` : `<span class="muted-cell" style="font-size:12px;">Unpaid</span>`) + podOnBtn + acceptPoBtn + termsBtn +
      (adminDesktopNoEmail_() || o.voidedAt || !can("orders.invoices", "edit") ? "" : `<button class="admin-btn" ${dataAttrs} data-need="orders.invoices:edit" data-admin-action="resendEmail" style="margin-top:4px;">${resendLabel}</button>`) +
      (can("orders.invoices", "read") ? frozenInvoiceCell_(org, o) : "") +
      (can("orders.details", "edit") ? `<button class="admin-btn" ${dataAttrs} data-need="orders.details:edit" data-admin-action="editOrder" style="margin-top:4px;">Edit items</button>` : "") +
      datesBtn + digitizingBtn + ticketBtn + rushBtn + dlBtn + customerBtn + reorderBtn + paymentsBtn + deleteBtn;
  }

  const eligibleAll = FULFILLMENT_STAGES.filter(s => (s.prereqMet ? s.prereqMet(o) : s.prereqCheck(o[s.prereqField])) && (!s.prereq2 || s.prereq2(o)) && !o[FULFILLMENT_FIELD[s.stage]]);
  // Digitizing / Design approved wait for the order designs of typed-in personalization (the server
  // refuses them too) — shown greyed out with the reason rather than silently missing.
  const waitingUpload = s => Number(o.orderDesignsMissing) > 0 && (s.stage === "digitizingComplete" || s.stage === "designApproved");
  // Only the steps this role may set: Production moves made → QA packed → shipped, not the blank steps.
  const eligible = eligibleAll.filter(s => !waitingUpload(s) && can(FULFILLMENT_LATE_.includes(s.stage) ? "orders.stepsLate" : "orders.stepsEarly", "edit"));
  const waiting = eligibleAll.filter(waitingUpload);
  const stageEl = o.digitalOnly
    ? `<span class="mono" style="font-size:11px;color:var(--ink-soft);" title="Everything on this order is a digital product: nothing to make or ship">Downloads only</span>`
    : eligible.length === 0 && waiting.length === 0
    ? `<span class="mono" style="font-size:11px;color:var(--ink-soft);">All stages ✓</span>`
    : `<select ${dataAttrs} data-admin-change="pickFulfillmentStage_" style="font-size:12px;padding:4px 6px;border:1px solid var(--border,#ccc);border-radius:4px;background:var(--surface,#fff);color:var(--ink,#111);cursor:pointer;display:block;width:100%;margin-bottom:4px;">
        <option value="">— Stage —</option>
        ${eligible.map(s => `<option value="${escapeHtml(s.stage)}">${escapeHtml(s.stage === "manufactured" && o.allFromStock ? "Pulled from stock" : s.stage === "delivered" && o.pickup ? "Picked up" : s.label.replace(/^Mark /, "").replace(/^ready/, "Ready"))}</option>`).join("")}
        ${waiting.map(s => `<option value="" disabled>${escapeHtml(s.label.replace(/^Mark /, ""))} — upload the order design first</option>`).join("")}
      </select>`;
  const emailBtn = (adminDesktopNoEmail_() || o.voidedAt || !can("orders.invoices", "edit") ? "" : `<button class="admin-btn" ${dataAttrs} data-need="orders.invoices:edit" data-admin-action="resendEmail" style="margin-top:4px;">${resendLabel}</button>`) +
    // The pickup email again (migrations/0123), once the pickup order is marked ready and until it's picked up.
    (adminDesktopNoEmail_() || !can("orders.invoices", "edit") || !o.readyForPickupAt || o.deliveredAt || o.voidedAt || o.isTest ? ""
      : `<button class="admin-btn" ${dataAttrs} data-need="orders.invoices:edit" data-admin-action="resendPickupEmail_" title="${o.readyEmailAt ? "Last sent " + escapeHtml(adminDate_(o.readyEmailAt)) : "Not sent yet"}" style="margin-top:4px;">Send the pickup email again</button>`);
  const hasAddr = o.shippingAddress && o.shippingAddress.line1;
  const shipBtn = o.digitalOnly || !can("orders.shipping", "edit") ? "" : `<button class="admin-btn" ${dataAttrs} data-need="orders.shipping:edit" data-admin-action="setShippingInfo" style="margin-top:4px;">${hasAddr ? "Edit shipping" : "Set shipping"}</button>`;
  const editBtn = !can("orders.details", "edit") ? "" : `<button class="admin-btn" ${dataAttrs} data-need="orders.details:edit" data-admin-action="editOrder" style="margin-top:4px;">Edit items</button>`;
  const completeBtn = o.completedAt
    ? `<div class="mono" style="font-size:11px;color:var(--ink-soft);margin-top:4px;">Completed ${escapeHtml(adminDate_(o.completedAt))}</div><button class="admin-btn" ${dataAttrs} data-need="orders.stepsLate:edit" data-admin-action="completeOrders" style="margin-top:4px;">Reopen</button>`
    : canCompleteOrder(o) && can("orders.stepsLate", "edit")
      ? `<button class="admin-btn" ${dataAttrs} data-need="orders.stepsLate:edit" data-admin-action="completeOrdersAsk_" title="${o.digitalOnly ? "Paid in full, and its downloads have gone out" : "Delivered and paid in full"} — close it out" style="margin-top:4px;background:#166534;color:#fff;border-color:#166534;">Mark completed</button>`
      : "";
  // The rush fee still owed (the rest is paid), or a pay-on-delivery order's balance: Mark as paid settles it.
  const payRushBtn = !o.paid && Number(o.balanceDue) > 0 && can("orders.payments", "edit") ? `<button class="admin-btn" ${dataAttrs} data-need="orders.payments:edit" data-admin-action="markOrderPaid" title="${o.payOnDelivery && !o.paidForWork ? "Record the balance as paid" : "Record the rest of the balance — the rush fee — as paid"}" style="margin-top:4px;">Mark as paid</button>` : "";
  return podTag + stageEl + completeBtn + payRushBtn + podOffBtn + acceptPoBtn + termsBtn + resendDlBtn + emailBtn + (can("orders.invoices", "read") ? frozenInvoiceCell_(org, o) : "") + shipBtn + editBtn + datesBtn + digitizingBtn + ticketBtn + rushBtn + dlBtn + customerBtn + reorderBtn + paymentsBtn + deleteBtn;
}
function frozenTrackingCell_(org, o){
  // A label bought through the site is on the order even if the tracking number was never copied onto it.
  const lbl = (o.labels || []).find(l => !l.voidedAt);
  const tracking = o.trackingNumber || (lbl && lbl.trackingNumber) || "";
  // Buying and reprinting labels belong to the Shipping feature; a tracking number typed by hand still shows.
  const shippingOn = typeof featureOn_ !== "function" || featureOn_("shipping");
  const labelBtn = lbl && shippingOn ? ` <button class="admin-btn admin-btn-sm" data-org="${escapeHtml(org.orgId)}" data-order="${escapeHtml(o.orderId)}" data-need="orders.shipping:edit" data-admin-action="reprintLabel" title="Open the label PDF (nothing is bought)">Label</button>` : "";
  if(tracking){
    const tn = escapeHtml(tracking);
    let trackUrl = "https://tools.usps.com/go/TrackConfirmAction?tLabels=" + encodeURIComponent(tracking);
    const method = String(o.shippingMethod || "").toUpperCase();
    if(method.startsWith("UPS")){
      trackUrl = "https://www.ups.com/track?tracknum=" + encodeURIComponent(tracking);
    } else if(method.startsWith("FEDEX")){
      trackUrl = "https://www.fedex.com/fedextrack/?trknbr=" + encodeURIComponent(tracking);
    }
    return `<a href="${trackUrl}" target="_blank" rel="noopener" style="font-family:monospace;font-size:12px;">${tn}</a>${labelBtn}`;
  }
  // Already has a label: never offer "Ship" again (that would buy a second one).
  if(lbl) return labelBtn.trim();
  if(shippingOn && o.shippingAddress && o.shippingAddress.line1 && !o.items.every(it => it.cancelDate)){
    if(!o.paid && !o.payOnDelivery){   // pay on delivery (migrations/0105) ships before it's paid
      return `<span style="color:var(--ink-soft);font-size:12px;">Awaiting payment</span>`;
    }
    return `<button class="admin-btn admin-btn-sm" data-org="${escapeHtml(org.orgId)}" data-order="${escapeHtml(o.orderId)}" data-need="orders.shipping:edit" data-admin-action="shipOrder">Ship</button>`;
  }
  return '<span style="color:var(--ink-soft)">—</span>';
}
function frozenInvoiceCell_(org, o){
  const inv = o.invoice || null, owes = Number(o.balanceDue) > 0 && !o.voidedAt;
  const mayOpen = adminCan_("orders.payments", "read");   // changed since, on purpose: invoices and receipts need payments at Read
  // M/D on the business's calendar (the ISO text's own date is the UTC day: tomorrow, on a US evening).
  const day = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ? adminDay_(iso) : ""); return m ? `${+m[2]}/${+m[3]}` : ""; };
  // (The desktop program's invoice is the email itself, with no page to open: no "opened" to report.)
  const status = inv ? `<div class="mono invoice-status" style="font-size:11px;color:var(--ink-soft);margin-top:4px;line-height:1.35;">Invoice sent ${escapeHtml(day(inv.sentAt))}` +
    `${adminDesktop_() ? "" : inv.viewedAt ? " · opened" : " · not opened yet"}${inv.deliveryChosenAt ? " · delivery chosen" : ""}</div>` : "";
  const btn = mayOpen && owes && !adminDesktopNoEmail_() ? `<button class="admin-btn" data-org="${escapeHtml(org.orgId)}" data-order="${escapeHtml(o.orderId)}" data-need="orders.invoices:edit" data-admin-action="showSendInvoiceModal" title="${adminDesktop_() ? "Email the customer the invoice (with a PDF of it) and how to pay" : "Email the customer a link to choose delivery and pay online"}" style="margin-top:4px;">${inv ? "Resend invoice…" : "Send invoice…"}</button>` : "";
  // The desktop program can save the invoice as a PDF (to print, or hand over) — email or not, and
  // for a paid order too (it then says "Paid in full").
  const pdfBtn = mayOpen && adminDesktop_() && !o.voidedAt && window.oddDesktop && typeof window.oddDesktop.saveInvoicePdf === "function"
    ? `<button class="admin-btn admin-btn-secondary" data-org="${escapeHtml(org.orgId)}" data-order="${escapeHtml(o.orderId)}" data-admin-action="saveInvoicePdf_" title="Save this order's invoice as a PDF, to print or send yourself" style="margin-top:4px;">Save invoice PDF…</button>` : "";
  // On the web: the same PDF the customer's emails carry — an invoice while something is owed, a receipt once paid.
  const webPdfBtn = mayOpen && !adminDesktop_() && !o.voidedAt
    ? `<button class="admin-btn admin-btn-secondary" data-org="${escapeHtml(org.orgId)}" data-order="${escapeHtml(o.orderId)}" data-admin-action="downloadOrderPdf_" title="Download this order's ${owes ? "invoice" : "receipt"} as a PDF" style="margin-top:4px;">${owes ? "Invoice PDF" : "Receipt PDF"}</button>` : "";
  return btn + pdfBtn + webPdfBtn + status;
}
window.frozenActionCell_ = frozenActionCell_; window.frozenTrackingCell_ = frozenTrackingCell_; window.frozenInvoiceCell_ = frozenInvoiceCell_;
}

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES
    ('acme','acme','Example Club','t','t','{"card":true}'),
    ('rec','rec','Example School District','t','t','{"card":true,"onDelivery":false,"net30":false}'),
    ('loc','loc','Example League','t','t','{"card":true,"onDeliveryLocalOnly":true}');`);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", [JSON.stringify({ card: true, onDelivery: true, net30: true })]);
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('timeZone', ?)", [JSON.stringify("America/Chicago")]);
  for (const org of ["acme", "rec", "loc"]) {
    await lib.createProduct(d1, org, { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
    await lib.createProduct(d1, org, { productId: "tee", type: "tshirt", name: "Tee", pricingMode: "flat", flatPrice: 15, visible: true });
  }
  const add = (id, org, extra = {}, items) => lib.insertOrder(d1, Object.assign({ orderId: id, orgId: org, customerName: "Pat Example", contact: "pat@example.com",
    placedAt: PLACED, shippingAddress: { name: "Pat Example", line1: "1 Main St", city: "Town", state: "OH", zip: "44000" } }, extra),
    items || [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }, { productId: "tee", name: "Tee", type: "tshirt", size: "L", qty: 2, unitPrice: 15 }]);
  const set = (id, sql, args = []) => d1._raw.run(`UPDATE orders SET ${sql} WHERE orderId = ?`, [...args, id]);
  const ready = (id) => { set(id, "paid = 1, digitizingCompleteAt = ?, blankOrderedAt = ?, blankReceivedAt = ?", [STEP, STEP, STEP]); d1._raw.run("UPDATE order_items SET blankOrderedAt = ?, blankReceivedAt = ? WHERE orderId = ?", [STEP, STEP, id]); };
  await add("NEW1", "acme");                                               // not paid: Mark as paid, Pay on delivery, Net 30…
  await add("POD1", "acme"); set("POD1", "payOnDelivery = 1");              // pay on delivery: Not pay on delivery
  await add("PO1", "acme"); set("PO1", "net30 = 1, poNumber = 'PO-77', poTypedAt = ?", [STEP]);   // PO to check: Accept PO
  await add("RUN1", "acme"); ready("RUN1");                                 // Ready to run: Open in Run order
  await add("MADE1", "acme"); ready("MADE1"); set("MADE1", "manufacturedAt = ?", [STEP]);
  await add("SHIP1", "acme", { placedAt: LATE }); ready("SHIP1"); set("SHIP1", "manufacturedAt = ?, qaPackedAt = ?", [STEP, STEP]);
  await add("CAN1", "acme"); await (await import("./functions/_lib/db.js")).addOrderPayment(d1, "CAN1", d1.q("SELECT SUM(lineTotalCents) AS c FROM order_items WHERE orderId = 'CAN1'")[0].c / 100, "Cash", "", { method: "cash", receivedAt: STEP }); set("CAN1", "paid = 1, digitizingCompleteAt = ?", [STEP]);   // paid, one line cancelled: Record a refund
  d1._raw.run("UPDATE order_items SET cancelDate = ?, cancelReason = 'Changed mind' WHERE orderId = 'CAN1' AND productId = 'tee'", [STEP]);
  await add("REC1", "rec");                                                 // a shop with both turned off
  await add("LOC1", "loc");                                                 // pay on delivery for local sales only
  await add("LOC2", "loc"); set("LOC2", "net30 = 1");                      // on terms already, PO needed

  const call = async (body) => {
    const x = await api({ env: { DB: d1 }, waitUntil: (p) => p, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    return { status: x.status, text, body: JSON.parse(text) };
  };

  // ---- The page --------------------------------------------------------------------------------------------------
  const sent = [];
  let failByIds = false;
  class Loader extends ResourceLoader {
    fetch(url) { const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (!u.includes("/api/orders")) return reply(200, { status: "ok", prefs: {} });
        sent.push(b);
        if (failByIds && b.action === "getOrdersByIds") return reply(500, { status: "error", message: "The server is resting." });
        const x = await call(b);
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const as = (role) => { globalThis.__role = role; w.eval(roles.asRole(role, { id: 1, name: "Tester " + role })); };
  const go = async (hash) => { w.location.hash = hash; await pause(5); await w.adminRoute(); await pause(120); };
  const card = (id) => d.querySelector(`[data-board-card][data-order="${id}"]`);
  const menu = () => d.querySelector(".bd-menu:not([data-parent-index])");
  const sub = () => d.querySelector(".bd-menu[data-parent-index]");
  const key = (el, k, extra) => el.dispatchEvent(new w.KeyboardEvent("keydown", Object.assign({ key: k, bubbles: true, cancelable: true }, extra || {})));
  const escape = async () => { const m = d.querySelector(".bd-menu"); if (m) key(m, "Escape"); await pause(10); while (d.querySelector(".bd-menu")) { key(d.querySelector(".bd-menu"), "Escape"); await pause(10); } };
  const itemsOf = (m) => m ? [...m.querySelectorAll(":scope > button, :scope > [role=separator]")] : [];
  const labelOf = (b) => b.getAttribute("role") === "separator" ? "—" : (b.childNodes[0] && b.childNodes[0].nodeType === 3 ? b.childNodes[0].textContent : text(b)).trim();
  const openMore = async (id) => {
    await escape(); await pause(750);   // two opens of one order within 0.7 s count as one (long-press and right-click)
    card(id).querySelector("[data-board-more]").click();
    await waitFor(() => menu() && !/Loading/.test(text(menu())), 3000);
    return menu();
  };
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; adminTimeZone = "America/Chicago";');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "acme", name: "Example Club" }, { orgId: "rec", name: "Example School District" }, { orgId: "loc", name: "Example League" }]) + ";");
  // Copy order # writes here.
  let clip = null;
  Object.defineProperty(w.navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { clip = t; } } });

  const BM = () => w.__boardMoves;
  const flat = (items) => items.flatMap(it => it.sub ? [it].concat(flat(it.sub)) : [it]);
  const dataOf = (obj) => Object.keys(obj || {}).filter(k => !["org", "order", "need", "adminAction", "adminChange", "permOff"].includes(k)).sort().map(k => k + "=" + obj[k]).join(",");
  const sig = (act, data) => act + "(" + dataOf(data) + ")";
  const itemsFor = async (orgId, id, tweak) => {
    const row = w.__board.order(orgId, id);
    let fo = await BM().ensureFull(orgId, id, row && row.fingerprint);
    if (tweak) fo = Object.assign({}, fo, tweak);
    return { row, fo, items: BM().menuItems(orgId, id, row, fo) };
  };
  const ORG = { orgId: "acme", name: "Example Club" };
  w._ordersFilter = { from: "2026-10-01", to: "2026-12-31" }; w._ordersFilterAuto_ = { from: null, to: null };

  console.log("=== 1. When the order can't be read, a small menu still opens ===");
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("NEW1") && card("RUN1"));
  ok("the board is drawn with the orders on it", !!card("NEW1") && !!card("RUN1") && !!card("SHIP1"));
  failByIds = true;
  card("RUN1").querySelector("[data-board-more]").click();
  await waitFor(() => d.querySelector(".bd-menu [data-bd-menu]"), 3000);
  let m = menu();
  ok("the server's answer is shown in a toast", /The server is resting/.test(text(d.getElementById("adminToast")) + text(d.body)));
  ok("…and a small menu opens: Open in Orders list, Open in Run order (a Ready to run card), Copy order #",
    !!m && [...m.querySelectorAll("[data-bd-menu]")].map(b => b.dataset.bdMenu).join(",") === "open,run,copy" && itemsOf(m).map(labelOf).join(" | ") === "Open in Orders list | Open in Run order | Copy order #");
  ok("…its first item has the focus", d.activeElement === m.querySelector("[data-bd-menu=open]"));
  key(d.activeElement, "ArrowDown");
  ok("…↓ moves to the next item", d.activeElement === m.querySelector("[data-bd-menu=run]"));
  key(d.activeElement, "End");
  ok("…End to the last", d.activeElement === m.querySelector("[data-bd-menu=copy]"));
  key(d.activeElement, "ArrowDown");
  ok("…↓ from the last wraps to the first", d.activeElement === m.querySelector("[data-bd-menu=open]"));
  key(d.activeElement, "ArrowUp");
  ok("…↑ from the first wraps to the last", d.activeElement === m.querySelector("[data-bd-menu=copy]"));
  key(d.activeElement, "Home");
  ok("…Home to the first", d.activeElement === m.querySelector("[data-bd-menu=open]"));
  key(d.activeElement, "Escape");
  ok("…Escape closes it and the card has the focus again", !d.querySelector(".bd-menu") && d.activeElement === card("RUN1"));
  await pause(750);
  card("RUN1").querySelector("[data-board-more]").click();
  await waitFor(() => d.querySelector(".bd-menu [data-bd-menu=copy]"), 3000);
  clip = null;
  d.querySelector(".bd-menu [data-bd-menu=copy]").click();
  await pause(30);
  ok("…Copy order # copies the number and closes it", clip === "RUN1" && !d.querySelector(".bd-menu") && d.activeElement === card("RUN1"));
  failByIds = false;
  // The board without its moves script: ⋯ still opens the small menu (a Unpaid card has no Run order).
  const hookMenu = w.__boardHooks.openMenu;
  w.__boardHooks.openMenu = null;
  card("NEW1").querySelector("[data-board-more]").click();
  await pause(30);
  m = menu();
  ok("without the moves script: the small menu, no Run order for a Unpaid card", !!m && [...m.querySelectorAll("[data-bd-menu]")].map(b => b.dataset.bdMenu).join(",") === "open,copy");
  key(d.activeElement, "Tab");
  ok("…Tab closes it, back to the card", !d.querySelector(".bd-menu") && d.activeElement === card("NEW1"));
  w.__boardHooks.openMenu = hookMenu;

  console.log("\n=== 2. The menu is built from orderActionList_: the Orders list's actions, for each order and role ===");
  // The Orders list's date range is set here (never today's): the orders were placed in November 2026.
  const IDS = ["NEW1", "POD1", "PO1", "RUN1", "MADE1", "SHIP1", "CAN1"];
  const NEVER = { production: ["markOrderPaid", "showPaymentsModal", "setPayOnDelivery_", "showOrderTerms_", "acceptOrderPoRow_", "deleteTransaction", "showRushFeeModal_", "editOrder", "showOrderDates_", "cancelLineItem", "setLineItemRefund", "sendDesignVerificationFor_", "linkOrderCustomer_", "unlinkOrderCustomer_", "reorderOrder_"],
    staff: ["setPayOnDelivery_", "deleteTransaction", "showRushFeeModal_", "cancelLineItem", "setLineItemRefund"], manager: [], admin: [] };
  for (const role of ["admin", "manager", "staff", "production"]) {
    as(role);
    await go("#orders/acme");
    await waitFor(() => d.querySelector('tr[data-order="NEW1"]') && d.querySelector('tr[data-order="CAN1"]'));
    // What the Orders list offers this role on each order: the row's own buttons (those not hidden from the role) outside
    // its Action cell, and the actions the stacked Action cell drew (now behind the row's ⋯: orderActionList_'s "action"
    // pieces, drawn in a scratch box) and the steps its stage dropdown offered (now the setOrderStage_ items).
    const listOf = {};
    for (const id of IDS) {
      const trs = [...d.querySelectorAll(`tr[data-order="${id}"]`)];
      const lo = ((w._ordersCache || {}).acme || []).find(x => x && x.orderId === id);
      const scratch = d.createElement("div");
      scratch.innerHTML = lo ? w.orderActionList_(ORG, lo, true).filter(a => a && a.cell === "action").map(a => a.html).join("") : "";
      const rowBtns = trs.flatMap(tr => [...tr.querySelectorAll("[data-admin-action]")]).filter(b => !b.closest("td[data-action-td]") && !b.hasAttribute("data-perm-off") && !b.disabled);
      const cellBtns = [...scratch.querySelectorAll("[data-admin-action]")].filter(b => (!b.dataset.need || w.adminPermOk_(b.dataset.need)) && !b.disabled);
      const stages = lo ? w.orderActionList_(ORG, lo, false).filter(a => a && a.act === "setOrderStage_" && a.enabled && (!a.need || w.adminPermOk_(a.need))).map(a => a.data.stage) : null;
      listOf[id] = { sigs: rowBtns.concat(cellBtns).map(b => sig(b.dataset.adminAction, b.dataset)), stages: stages || ["(not in the list)"] };
    }
    await go("#orders/board");
    await waitFor(() => card("NEW1") && card("CAN1"));
    const bad = [], extra = [], steps = [], perm = [], fromList = [];
    for (const id of IDS) {
      const { fo, items } = await itemsFor("acme", id);
      const all = flat(items);
      const menuSigs = all.filter(x => x.act).map(x => sig(x.act, x.data));
      // (The row's own ✎ for the order date and due date: Dates… on the menu does both.)
      for (const s of listOf[id].sigs) if (!/^editOrder(Due)?Date\(/.test(s) && !menuSigs.includes(s)) bad.push(id + " " + s);
      const listed = w.orderActionList_(ORG, fo, false).filter(a => a.act && (!a.need || w.adminPermOk_(a.need)));
      const listedSigs = listed.filter(a => a.act !== "setOrderStage_").map(a => sig(a.act, a.data));
      for (const s of menuSigs) if (!listedSigs.includes(s) && !/^showPaymentsModal\(section=/.test(s)) extra.push(id + " " + s);
      for (const s of listedSigs) if (!menuSigs.includes(s) && !/^setOrderStage_/.test(s)) fromList.push(id + " " + s);
      // The steps: one item for each step the list offers, in its order, each run by the moves (no data-admin-action).
      const stepIt = all.filter(x => x.fn && listed.some(a => a.act === "setOrderStage_" && a.label === x.label));
      const want = listed.filter(a => a.act === "setOrderStage_" && a.enabled).map(a => a.data.stage);
      if (want.join(",") !== listOf[id].stages.join(",") || stepIt.length !== want.length) steps.push(id + ": " + want.join(",") + " / list " + listOf[id].stages.join(","));
      for (const x of all) if (x.act && NEVER[role].includes(x.act)) perm.push(id + " " + x.act);
    }
    ok(`${role}: every button the Orders list shows on these orders is on the menu, with the same data (${bad.slice(0, 3).join("; ") || "all"})`, bad.length === 0);
    ok(`${role}: every menu action is one of orderActionList_'s for the order, allowed for the role (${extra.slice(0, 3).join("; ") || "none other"})`, extra.length === 0);
    ok(`${role}: and none of orderActionList_'s allowed actions is left off (${fromList.slice(0, 3).join("; ") || "none"})`, fromList.length === 0);
    ok(`${role}: one step item per step the list offers, in its order, run by the board's moves (${steps.slice(0, 2).join("; ") || "same"})`, steps.length === 0);
    ok(`${role}: nothing the role can't use (${perm.slice(0, 3).join("; ") || "none"})`, perm.length === 0);
  }
  as("staff");
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  let r = await itemsFor("acme", "NEW1");
  ok("Back office: Rush… needs Full on payments (Back office has Edit): left off, as the list hides it", w.orderActionList_(ORG, r.fo, false).some(a => a.act === "showRushFeeModal_") && !flat(r.items).some(x => x.act === "showRushFeeModal_"));
  ok("Back office: Send design proof… (Edit on order details) is on the menu", flat(r.items).some(x => x.act === "sendDesignVerificationFor_"));
  as("production");
  await go("#orders/board");
  await waitFor(() => card("SHIP1"));
  r = await itemsFor("acme", "SHIP1");
  ok("Production: Add tracking… and Ship (Edit on shipping) are on its menu", flat(r.items).some(x => x.act === "addTrackingFor_") && flat(r.items).some(x => x.act === "shipOrder"));
  ok("Production: no Payments at all (no Read on payments)", !flat(r.items).some(x => /Payments/.test(x.label)));

  console.log("\n=== 3. Grouped, in a fixed order, with a separator between groups ===");
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  m = await openMore("NEW1");
  const seqNew = itemsOf(m).map(labelOf).join(" | ");
  ok("a Unpaid order: " + seqNew, seqNew === "Move to | — | Set aside stock… | Send design proof… | — | Mark as paid | Pay on delivery | Net 30… | + Rush… | 💰 Payments | — | Add tracking… | — | " +
    "Send “Order received” | Send invoice… | Invoice PDF | Print job ticket | — | Open in Orders list | Edit items | Dates… | Digitizing… | Unlink customer | Reorder | Choose garment | Copy order # | — | Cancel a line | Void…");
  ok("…the separators are role=separator, never two in a row, none first or last", itemsOf(m)[0].getAttribute("role") === "menuitem" && itemsOf(m).slice(-1)[0].getAttribute("role") === "menuitem" &&
    !/— \| —/.test(seqNew) && m.querySelectorAll("[role=separator].bd-menu-sep").length === 6);
  ok("…Void… and Cancel a line are red (danger), last", m.querySelector('[data-admin-action="deleteTransaction"]').classList.contains("bd-menu-danger") && [...m.querySelectorAll("[data-bd-sub]")].pop().classList.contains("bd-menu-danger") &&
    !m.querySelector('[data-admin-action="markOrderPaid"]').classList.contains("bd-menu-danger"));
  const btn = (act, extra) => m.querySelector(`[data-admin-action="${act}"]${extra || ""}`);
  ok("…each action is a menuitem button carrying data-admin-action, the shop and the order", [...m.querySelectorAll("[data-admin-action]")].every(b => b.getAttribute("role") === "menuitem" && b.tabIndex === -1 && b.dataset.org === "acme" && b.dataset.order === "NEW1"));
  ok("…with the list button's own data (Pay on delivery: data-on=1) and title", btn("setPayOnDelivery_").dataset.on === "1" && /pays when it's delivered/.test(btn("setPayOnDelivery_").title));
  await escape();
  r = await itemsFor("acme", "RUN1");
  const seqRun = r.items.map(x => x.sep ? "—" : x.label).join(" | ");
  ok("a Ready to run order: " + seqRun, seqRun === "Move to | — | Send design proof… | Mark blank shipped… | Mark manufactured | Open in Run order | — | + Rush… | 💰 Payments | — | Edit shipping | Add tracking… | Ship | — | " +
    "Send “Payment received” | Send invoice… | Invoice PDF | Print job ticket | — | Open in Orders list | Edit items | Dates… | Digitizing… | Unlink customer | Reorder | Choose garment | Copy order # | — | Void…");
  // A completed order: Reopen under Close out (the board shows completed orders for 14 days; asked for by its row here).
  r = await itemsFor("acme", "SHIP1", { completedAt: STEP, deliveredAt: STEP, shippedAt: STEP });
  const closeOut = r.items.map(x => x.sep ? "—" : x.label).join(" | ");
  ok("a completed order: Reopen in its own group, just before the danger group", /— \| Reopen \| — \| [^—]*Void…$/.test(closeOut));

  console.log("\n=== 4. Disabled items stay, with the reason ===");
  // An order whose designs aren't uploaded: Mark digitizing complete waits for them (the list shows it greyed out too).
  r = await itemsFor("acme", "CAN1", { digitizingCompleteAt: null, needsDigitizing: true, orderDesignsMissing: 1 });
  const wait = flat(r.items).find(x => /digitizing complete/.test(x.label));
  ok("a step waiting for the order design: on the menu with \"Upload the order design first\"", !!wait && wait.why === "Upload the order design first" && !wait.fn && !wait.act);
  // The server sends no proof for it either, so Send design proof… is not offered until the design is uploaded.
  ok("…and Send design proof… is not offered before the order design is uploaded", flat(r.items).length > 0 && !flat(r.items).some(x => /design proof/i.test(x.label)));
  const cache = await BM().ensureFull("acme", "CAN1", w.__board.order("acme", "CAN1").fingerprint);
  const keep = { digitizingCompleteAt: cache.digitizingCompleteAt, needsDigitizing: cache.needsDigitizing, orderDesignsMissing: cache.orderDesignsMissing };
  Object.assign(cache, { digitizingCompleteAt: null, needsDigitizing: true, orderDesignsMissing: 1 });
  m = await openMore("CAN1");
  const off = [...m.querySelectorAll("[data-bd-off]")].find(b => /digitizing complete/.test(b.textContent));
  ok("…drawn as a disabled menuitem (aria-disabled), its reason in the title and under the label",
    !!off && off.getAttribute("aria-disabled") === "true" && off.title === "Upload the order design first" && text(off.querySelector(".bd-menu-why")) === "Upload the order design first" && !off.hasAttribute("data-admin-action"));
  ok("…the focus starts on the first usable item, not a disabled one", d.activeElement && !d.activeElement.hasAttribute("data-bd-off") && labelOf(d.activeElement) === "Move to");
  const before = sent.length;
  off.click();
  await pause(80);
  ok("…clicking it does nothing but say why (the live region), and the menu stays open", !!menu() && sent.length === before && text(d.getElementById("bdLive")) === "Upload the order design first");
  await escape();
  Object.assign(cache, keep);
  // Any item the list marks not usable now (enabled false) keeps its place with why — or "Not now" / "Not yet".
  const realList = w.orderActionList_;
  w.eval(`orderActionList_ = function (org, o, cellOnly) {
    return [{ group: "documents", label: "Send invoice…", act: "showSendInvoiceModal", need: "", data: {}, enabled: false, why: "No email address on file" },
      { group: "order", label: "Edit items", act: "editOrder", need: "", data: {}, enabled: false, why: "" },
      { group: "steps", label: "Mark QA and packed", act: "setOrderStage_", need: "", data: { stage: "qaPacked" }, enabled: false, why: "" },
      { group: "nowhere", label: "Something new", act: "printJobTicket_", need: "", data: {}, enabled: true }];
  };`);
  r = await itemsFor("acme", "NEW1");
  const byLabel = (l) => flat(r.items).find(x => x.label === l);
  ok("a not-usable item keeps its place with the list's why, and no action", byLabel("Send invoice…").why === "No email address on file" && !byLabel("Send invoice…").act);
  ok("…\"Not now\" when the list gives no why", byLabel("Edit items").why === "Not now" && !byLabel("Edit items").act);
  ok("…a step not usable yet: \"Not yet\"", byLabel("Mark QA and packed").why === "Not yet" && !byLabel("Mark QA and packed").fn);
  ok("…an item of a group the menu doesn't know goes under Order", r.items.findIndex(x => x.label === "Something new") > r.items.findIndex(x => x.label === "Open in Orders list"));
  w.eval(`orderActionList_ = function () { throw new Error("broken"); };`);
  const errs = []; const ce = w.console.error; w.console.error = (...a) => errs.push(a.join(" "));
  r = await itemsFor("acme", "NEW1");
  w.console.error = ce;
  ok("if the list can't be worked out, the menu still has the board's own items (Move to, Open in Orders list, Copy order #)",
    r.items.filter(x => !x.sep).map(x => x.label).join(",") === "Move to,Open in Orders list,Copy order #" && errs.some(e => /Board menu/.test(e)));
  w.orderActionList_ = realList;
  ok("(the real orderActionList_ is back)", w.orderActionList_ === realList && /orderActionList_/.test(String(w.orderActionList_).slice(0, 60)));

  console.log("\n=== 5. Move to ▸ ===");
  m = await openMore("RUN1");
  const moveBtn = [...m.querySelectorAll("[data-bd-sub]")].find(b => labelOf(b) === "Move to");
  ok("Move to is a submenu button (aria-haspopup, ▸, collapsed)", !!moveBtn && moveBtn.getAttribute("aria-haspopup") === "menu" && moveBtn.getAttribute("aria-expanded") === "false" && /▸/.test(moveBtn.textContent));
  moveBtn.click();
  await pause(20);
  let s = sub();
  const subSeq = itemsOf(s).map(b => b.getAttribute("role") === "separator" ? "—" : labelOf(b) + (b.hasAttribute("data-bd-off") ? "[" + b.title + "]" : ""));
  ok("…opens beside it, expanded, labelled Move to", !!s && s.getAttribute("aria-label") === "Move to" && moveBtn.getAttribute("aria-expanded") === "true" && d.activeElement === itemsOf(s)[0]);
  const sepAt = subSeq.indexOf("—");
  ok("…the columns it can go to first, then a separator, then those it can't, each with why (" + subSeq.join(" | ") + ")",
    sepAt > 0 && subSeq.slice(0, sepAt).every(x => !/\[/.test(x)) && subSeq.slice(sepAt + 1).length > 0 && subSeq.slice(sepAt + 1).every(x => /\[.+\]$/.test(x)));
  ok("…the column it's in isn't offered; In production says to start it on the Run order", !subSeq.some(x => /^Ready to run/.test(x)) && subSeq.some(x => /^In production\[.*Run order/.test(x)));
  ok("…a usable column is a plain menu item (run by the board's move, not data-admin-action)", itemsOf(s).slice(0, sepAt).every(b => b.hasAttribute("data-bd-fn") && !b.hasAttribute("data-admin-action")));
  await escape();
  as("production");
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  r = await itemsFor("acme", "NEW1");
  const mv = r.items.find(x => x.label === "Move to");
  ok("Production on a Unpaid order: every column it can't reach, with why (" + mv.sub.map(x => x.label + ": " + x.why).slice(0, 2).join("; ") + ")", mv.sub.length > 0 && mv.sub.every(x => x.why && !x.fn));
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  // A view whose only other column it can't be judged for: "Nowhere from here", with what holds it.
  const realCols = w.__board.columns;
  w.__board.columns = () => [];
  r = await itemsFor("acme", "NEW1");
  w.__board.columns = realCols;
  ok("no column to offer: \"Nowhere from here\" with what holds it (" + r.items[0].sub.map(x => x.label + ": " + x.why).join("") + ")",
    r.items[0].label === "Move to" && r.items[0].sub.length === 1 && r.items[0].sub[0].label === "Nowhere from here" && r.items[0].sub[0].why === "The order isn't paid yet");
  r = await itemsFor("acme", "CAN1");
  const cancelledRow = Object.assign({}, r.row, { step: "cancelled" });
  ok("a cancelled or voided card has no Move to", !BM().menuItems("acme", "CAN1", cancelledRow, r.fo).some(x => x.label === "Move to") && !BM().menuItems("acme", "CAN1", Object.assign({}, r.row, { step: "voided" }), r.fo).some(x => x.label === "Move to"));
  ok("no board row (an order read on its own): no Move to and no Run order, the rest as usual", !BM().menuItems("acme", "RUN1", null, (await itemsFor("acme", "RUN1")).fo).some(x => /Move to|Run order/.test(x.label || "")));

  console.log("\n=== 6. Keyboard, right-click, long-press, phone ===");
  card("RUN1").focus();
  key(card("RUN1"), "F10", { shiftKey: true });
  await waitFor(() => menu() && !/Loading/.test(text(menu())));
  m = menu();
  ok("Shift+F10 on a focused card opens its menu, the focus on its first item", !!m && m.getAttribute("aria-label") === "Order RUN1" && d.activeElement === itemsOf(m)[0]);
  const live = itemsOf(m).filter(b => b.tagName === "BUTTON");
  key(d.activeElement, "ArrowDown");
  ok("↓ moves to the next item (separators skipped)", d.activeElement === live[1]);
  key(d.activeElement, "ArrowUp"); key(d.activeElement, "ArrowUp");
  ok("↑ from the first wraps to the last", d.activeElement === live[live.length - 1]);
  key(d.activeElement, "Home");
  ok("Home: the first", d.activeElement === live[0]);
  key(d.activeElement, "End");
  ok("End: the last", d.activeElement === live[live.length - 1]);
  key(d.activeElement, "Home");
  key(d.activeElement, "ArrowRight");
  s = sub();
  ok("→ on Move to opens it, the focus on its first column", !!s && d.activeElement === itemsOf(s)[0]);
  key(d.activeElement, "ArrowDown");
  ok("↓ inside the submenu stays inside it", s.contains(d.activeElement));
  key(d.activeElement, "ArrowLeft");
  ok("← closes just the submenu, back on Move to (collapsed)", !sub() && !!menu() && d.activeElement === live[0] && live[0].getAttribute("aria-expanded") === "false");
  key(d.activeElement, "ArrowRight");
  key(d.activeElement, "Escape");
  ok("Escape in the submenu closes just the submenu", !sub() && !!menu() && d.activeElement === live[0]);
  key(d.activeElement, "ArrowDown");
  key(d.activeElement, "ArrowRight");
  ok("→ on an item without a submenu does nothing", !sub() && d.activeElement === live[1]);
  key(d.activeElement, "Escape");
  ok("Escape closes the menu and the card has the focus again", !d.querySelector(".bd-menu") && d.activeElement === card("RUN1"));
  await pause(750);
  key(card("RUN1"), "ContextMenu");
  await waitFor(() => menu() && !/Loading/.test(text(menu())));
  ok("the menu key opens it too", !!menu() && menu().getAttribute("aria-label") === "Order RUN1");
  key(d.activeElement, "Tab");
  ok("Tab closes it, back on the card", !d.querySelector(".bd-menu") && d.activeElement === card("RUN1"));
  await pause(750);
  // Right-click: at the pointer, the card focused; a second open within 0.7 s (long-press then contextmenu) is one menu.
  d.activeElement && d.activeElement.blur && d.activeElement.blur();
  card("MADE1").dispatchEvent(new w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 150 }));
  card("MADE1").dispatchEvent(new w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 150 }));
  await waitFor(() => menu() && !/Loading/.test(text(menu())));
  ok("right-click on a card opens its menu at the pointer (one menu for two opens within 0.7 s)", d.querySelectorAll(".bd-menu").length === 1 && menu().style.left === "200px" && menu().style.top === "150px" && menu().getAttribute("aria-label") === "Order MADE1");
  ok("…the browser's own menu doesn't open (the event is taken)", (() => { const e = new w.MouseEvent("contextmenu", { bubbles: true, cancelable: true }); card("MADE1").dispatchEvent(e); return e.defaultPrevented; })());
  await pause(30);
  d.body.dispatchEvent(new w.MouseEvent("pointerdown", { bubbles: true }));
  ok("a press anywhere else closes it", !d.querySelector(".bd-menu"));
  await pause(750);
  m = await openMore("MADE1");
  m.dispatchEvent(new w.MouseEvent("pointerdown", { bubbles: true }));
  ok("…but a press inside it doesn't", !!menu());
  w.dispatchEvent(new w.Event("resize"));
  ok("the window resized: closed", !d.querySelector(".bd-menu"));
  await pause(750);
  // Long-press on a touch screen (half a second without moving): the menu.
  const pe = (type, x, y) => { const e = new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }); Object.defineProperty(e, "pointerType", { value: "touch" }); Object.defineProperty(e, "pointerId", { value: 7 }); return e; };
  card("MADE1").dispatchEvent(pe("pointerdown", 50, 50));
  await pause(300);
  ok("a touch held for 0.3 s: no menu yet", !d.querySelector(".bd-menu"));
  await waitFor(() => menu() && !/Loading/.test(text(menu())), 2000);
  ok("held for half a second: its menu opens", !!menu() && menu().getAttribute("aria-label") === "Order MADE1");
  d.dispatchEvent(pe("pointerup", 50, 50));
  await escape();
  await pause(750);
  // A phone: the menu is a sheet, a submenu replaces it with ‹ Back first.
  const realMobile = w.adminIsMobile_;
  w.adminIsMobile_ = () => true;
  m = await openMore("RUN1");
  ok("on a phone the menu is a sheet", m.classList.contains("bd-menu-sheet") && !m.style.left);
  [...m.querySelectorAll("[data-bd-sub]")].find(b => labelOf(b) === "Move to").click();
  await pause(20);
  s = sub();
  ok("…a submenu starts with ‹ Back", !!s && s.classList.contains("bd-menu-sheet") && labelOf(itemsOf(s)[0]) === "‹ Back");
  itemsOf(s)[0].click();
  await pause(20);
  ok("…‹ Back closes the submenu, back on Move to", !sub() && !!menu() && labelOf(d.activeElement) === "Move to");
  await escape();
  w.adminIsMobile_ = realMobile;
  // Leaving the board closes the menu.
  await pause(750);
  m = await openMore("RUN1");
  w.location.hash = "#home";
  await pause(80);
  ok("leaving the board closes the menu", !d.querySelector(".bd-menu"));
  await go("#orders/board");
  await waitFor(() => card("NEW1"));

  console.log("\n=== 7. Pay on delivery and Net 30… follow the shop's rules and the role ===");
  const actsOf = async (orgId, id) => flat((await itemsFor(orgId, id)).items).filter(x => x.act).map(x => sig(x.act, x.data));
  // From the board alone: each shop's rules come with the board's orders (nothing from the Orders list).
  w.adminSetWorkingShop_("all");   // Request all three shops before comparing their payment rules.
  w.eval("window._ordersPod = {}; window._ordersNet30 = {};");
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  ok("the board's load brings every shop's pay on delivery and Net 30 rules", w._ordersPod.acme && w._ordersPod.acme.allowed === true && w._ordersPod.rec.allowed === false &&
    w._ordersPod.loc.localSaleOnly === true && w._ordersNet30.acme.allowed === true && w._ordersNet30.rec.allowed === false);
  let a = await actsOf("acme", "NEW1");
  ok("admin, a shop that allows both: Pay on delivery (on) and Net 30…", a.includes("setPayOnDelivery_(on=1)") && a.includes("showOrderTerms_()"));
  a = await actsOf("rec", "REC1");
  ok("a shop that turned both off: neither", !a.some(x => /setPayOnDelivery_|showOrderTerms_/.test(x)));
  a = await actsOf("loc", "LOC1");
  ok("a shop with pay on delivery for local sales only: no Pay on delivery, Net 30… yes", !a.some(x => /setPayOnDelivery_/.test(x)) && a.includes("showOrderTerms_()"));
  a = await actsOf("loc", "LOC2");
  ok("an order already on Net 30: Net 30… (its terms), no Accept PO while there's no PO", a.includes("showOrderTerms_()") && !a.some(x => /acceptOrderPoRow_/.test(x)));
  a = await actsOf("acme", "POD1");
  ok("an order set to pay on delivery: Not pay on delivery (off), no Pay on delivery", a.includes("setPayOnDelivery_(on=0)") && !a.includes("setPayOnDelivery_(on=1)"));
  a = await actsOf("acme", "PO1");
  ok("a PO the customer typed: Accept PO and Net 30…", a.includes("acceptOrderPoRow_()") && a.includes("showOrderTerms_()"));
  a = await actsOf("acme", "RUN1");
  ok("a paid order: neither (nothing to set)", !a.some(x => /setPayOnDelivery_|showOrderTerms_/.test(x)));
  as("staff");
  a = await actsOf("acme", "NEW1");
  ok("Back office (no pay on delivery for its role): Net 30… only", !a.some(x => /setPayOnDelivery_/.test(x)) && a.includes("showOrderTerms_()"));
  as("production");
  a = await actsOf("acme", "NEW1");
  ok("Production: neither", !a.some(x => /setPayOnDelivery_|showOrderTerms_|acceptOrderPoRow_/.test(x)));
  as("admin");
  // Pay on delivery from the menu: the list's own handler (its question), then the server, then the card redrawn.
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  m = await openMore("NEW1");
  btn("setPayOnDelivery_").click();
  await waitFor(() => d.getElementById("cmOk"));
  ok("Pay on delivery asks first (the list's question), the menu closed", /Set order NEW1 to pay on delivery\?/.test(text(d.querySelector(".admin-modal") || d.body)) && !d.querySelector(".bd-menu"));
  d.getElementById("cmOk").click();
  await waitFor(() => sent.some(b => b.action === "setPayOnDelivery" && b.orderId === "NEW1"));
  await pause(300);
  ok("…then sets it on the server for that order", sent.some(b => b.action === "setPayOnDelivery" && b.orderId === "NEW1" && b.org === "acme" && b.on === true) &&
    d1._raw.exec("SELECT payOnDelivery FROM orders WHERE orderId = 'NEW1'")[0].values[0][0] === 1);
  d1._raw.run("UPDATE orders SET payOnDelivery = 0 WHERE orderId = 'NEW1'");

  console.log("\n=== 8. Open in Run order, Print job ticket, Payments ▸, the lines ===");
  await go("#orders/board");
  await waitFor(() => card("RUN1"));
  for (const role of ["admin", "staff", "production"]) {
    as(role);
    r = await itemsFor("acme", "RUN1");
    ok(`${role}: a Ready to run card has Open in Run order under Steps`, r.items.some(x => x.label === "Open in Run order" && x.fn));
  }
  as("admin");
  ok("a card on another step doesn't", !(await itemsFor("acme", "MADE1")).items.some(x => x.label === "Open in Run order") && !(await itemsFor("acme", "NEW1")).items.some(x => x.label === "Open in Run order"));
  r = await itemsFor("acme", "RUN1");
  ok("In production (pieces started) has it too", BM().menuItems("acme", "RUN1", Object.assign({}, r.row, { step: "inProduction" }), r.fo).some(x => x.label === "Open in Run order"));
  w.eval("siteFeatures.production = false;");
  ok("with the production feature off: not offered", !BM().menuItems("acme", "RUN1", r.row, r.fo).some(x => x.label === "Open in Run order"));
  w.eval("delete siteFeatures.production; adminPerms['run.queue'] = 'none';");
  ok("for a role without Run order Read: not offered", !BM().menuItems("acme", "RUN1", r.row, r.fo).some(x => x.label === "Open in Run order"));
  as("admin");
  m = await openMore("RUN1");
  [...m.querySelectorAll("[data-bd-fn]")].find(b => labelOf(b) === "Open in Run order").click();
  await waitFor(() => /Showing order/.test(text(d.querySelector("#roBar"))), 4000);
  await pause(100);
  const shown = [...new Set([...d.querySelectorAll("#roBody [data-ro-order]")].map(el => el.dataset.roOrder))];
  ok("Open in Run order goes to the Run order showing just that order (" + shown.join(",") + ")", /^#runorder/.test(w.location.hash) && /Showing order RUN1/.test(text(d.querySelector("#roBar"))) && shown.join(",") === "RUN1");
  await go("#orders/board");
  await waitFor(() => card("RUN1"));
  // Print job ticket: the same handler as the list's button, for that order.
  const tickets = [];
  w.showJobTicket_ = (orgId, orderId) => { tickets.push(orgId + "/" + orderId); };
  for (const role of ["production", "admin"]) {
    as(role);
    m = await openMore("RUN1");
    ok(`${role}: Print job ticket is on the menu under Documents`, !!btn("printJobTicket_") && btn("printJobTicket_").title === "Print this order's job ticket: what to make, with barcodes to scan on the Run order");
    btn("printJobTicket_").click();
    await pause(50);
    ok(`${role}: …it prints that order's ticket, and the menu closes`, tickets.pop() === "acme/RUN1" && !d.querySelector(".bd-menu"));
  }
  r = await itemsFor("acme", "RUN1", { digitalOnly: true });
  ok("an order of downloads only: no job ticket", !flat(r.items).some(x => x.act === "printJobTicket_"));
  // Payments ▸ (Edit on payments): the window, or opened on one part of it.
  r = await itemsFor("acme", "NEW1");
  let pay = r.items.find(x => x.label === "💰 Payments");
  ok("Payments ▸ for a role with Edit on payments: Payments…, Record a payment…, Discount…, Discount code…, Gift card…, Refund…",
    pay && pay.sub.map(x => x.label + (x.data.section ? "(" + x.data.section + ")" : "")).join(", ") === "💰 Payments…, Record a payment…(payment), Discount…(discount), Discount code…(code), Gift card…(giftcard), Refund…(refund)" &&
    pay.sub.every(x => x.act === "showPaymentsModal"));
  w.eval("siteFeatures.discounts = false; siteFeatures.giftCards = false;");
  pay = (await itemsFor("acme", "NEW1")).items.find(x => x.label === "💰 Payments");
  ok("…no Discount code… with discount codes off, no Gift card… with gift cards off", pay.sub.map(x => x.label).join(", ") === "💰 Payments…, Record a payment…, Discount…, Refund…");
  w.eval("delete siteFeatures.discounts; delete siteFeatures.giftCards; adminPerms['orders.payments'] = 'read';");
  r = await itemsFor("acme", "NEW1");
  ok("Read on payments only: one 💰 Payments… item, no submenu", r.items.some(x => x.label === "💰 Payments…" && x.act === "showPaymentsModal" && !x.sub) && !flat(r.items).some(x => x.data && x.data.section));
  as("admin");
  m = await openMore("NEW1");
  [...m.querySelectorAll("[data-bd-sub]")].find(b => labelOf(b) === "💰 Payments").click();
  await pause(20);
  const disc = [...sub().querySelectorAll("[data-admin-action]")].find(b => labelOf(b) === "Discount…");
  ok("…the submenu's items carry the part to open (data-section)", disc && disc.dataset.section === "discount" && disc.dataset.order === "NEW1");
  disc.click();
  await waitFor(() => d.querySelector("#pmDiscountAmount"), 4000);
  await waitFor(() => d.activeElement && d.activeElement.id === "pmDiscountAmount", 1500);
  ok("Discount… opens that order's Payments window on its discount (the box has the focus), the menu closed",
    !!d.querySelector("#pmDiscountAmount") && d.activeElement && d.activeElement.id === "pmDiscountAmount" && !d.querySelector(".bd-menu"));
  ok("…and the card doesn't take the focus back from the window", d.activeElement !== card("NEW1"));
  d.querySelectorAll(".admin-modal, .pm-overlay, [class*=overlay]").forEach(x => x.remove());
  // The lines: Cancel a line ▸ (one per live line, Full on order details), Record a refund ▸ (a cancelled line of a paid order).
  r = await itemsFor("acme", "NEW1");
  let can = r.items.find(x => x.label === "Cancel a line");
  ok("Cancel a line ▸: one red item per line, with the line's row (" + (can ? can.sub.map(x => x.label).join(", ") : "") + ")",
    can && can.danger && can.sub.map(x => x.label).join(", ") === "Cancel 3 × Cap, Cancel 2 × Tee" && can.sub.every(x => x.act === "cancelLineItem" && x.danger && x.data.row && x.data.name));
  r = await itemsFor("acme", "RUN1");
  ok("…none once its blanks are ordered (as the list says: too late)", !r.items.some(x => x.label === "Cancel a line"));
  r = await itemsFor("acme", "CAN1");
  const refund = r.items.find(x => x.label === "Record a refund");
  ok("Record a refund ▸ on a paid order with a cancelled line: that line, with its amount", refund && refund.sub.length === 1 && refund.sub[0].label === "Record refund: Tee" && refund.sub[0].act === "setLineItemRefund" && refund.sub[0].data.amount === "30.00");
  ok("…both just before Void…, in the danger group (Cancel a line first)", (() => { const l = r.items.map(x => x.label); return l.indexOf("Record a refund") === l.length - 2 && l[l.length - 1] === "Void…"; })());
  as("staff");
  r = await itemsFor("acme", "NEW1");
  ok("Back office (Edit, not Full, on order details): no Cancel a line, no Void…", !r.items.some(x => /Cancel a line|Void/.test(x.label || "")));
  as("admin");
  // A line on the customer's own garments: Check in garments… names the line.
  r = await itemsFor("acme", "RUN1");
  const own = Object.assign({}, r.fo, { items: r.fo.items.map((it, i) => i === 0 ? Object.assign({}, it, { customerOwned: true }) : it) });
  const chk = flat(BM().menuItems("acme", "RUN1", r.row, own)).find(x => x.act === "showGarmentCheckinFor_");
  ok("a line on the customer's garments: \"Check in garments… (Cap)\" under Steps, with its line", chk && chk.label === "Check in garments… (Cap)" && String(chk.data.item) === String(own.items[0].sheetRow != null ? own.items[0].sheetRow : own.items[0].id));
  // Send design proof… and Add tracking…: the bulk bar's flows for just this order (the ticks are left alone).
  const calls = [];
  const realSend = w.bulkSendDesignVerification, realTrack = w.bulkAddTracking;
  w.bulkSendDesignVerification = (orgId, ids) => { calls.push("proof " + orgId + " " + JSON.stringify(ids)); };
  w.bulkAddTracking = (orgId, ids) => { calls.push("tracking " + orgId + " " + JSON.stringify(ids)); };
  m = await openMore("NEW1");
  btn("sendDesignVerificationFor_").click();
  await pause(20);
  m = await openMore("NEW1");
  btn("addTrackingFor_").click();
  await pause(20);
  ok("Send design proof… and Add tracking… run the bulk flows for just this order", calls.join(" | ") === 'proof acme ["NEW1"] | tracking acme ["NEW1"]');
  w.bulkSendDesignVerification = realSend; w.bulkAddTracking = realTrack;
  // A step from the menu: the dispatcher's setOrderStage_ is the list dropdown's setFulfillmentStage, with the step.
  const stageCalls = [];
  const realStage = w.setFulfillmentStage;
  w.setFulfillmentStage = (orgId, orderId, stage) => { stageCalls.push([orgId, orderId, stage].join(" ")); };
  const b2 = d.createElement("button");
  b2.dataset.adminAction = "setOrderStage_"; b2.dataset.org = "acme"; b2.dataset.order = "MADE1"; b2.dataset.stage = "qaPacked";
  d.body.appendChild(b2); b2.click(); b2.remove();
  w.setFulfillmentStage = realStage;
  ok("the setOrderStage_ action (a step item outside the board) runs setFulfillmentStage with its step", stageCalls.join() === "acme MADE1 qaPacked");
  // Open in Orders list and Copy order #.
  m = await openMore("NEW1");
  clip = null;
  [...m.querySelectorAll("[data-bd-fn]")].find(b => labelOf(b) === "Copy order #").click();
  await pause(30);
  ok("Copy order # copies the order number, says so, and closes", clip === "NEW1" && /Copied NEW1/.test(text(d.body)) && !d.querySelector(".bd-menu"));
  Object.defineProperty(w.navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("no")) } });
  m = await openMore("NEW1");
  [...m.querySelectorAll("[data-bd-fn]")].find(b => labelOf(b) === "Copy order #").click();
  await pause(30);
  ok("…\"Couldn't copy.\" when the browser won't", /Couldn't copy\./.test(text(d.body)));
  m = await openMore("NEW1");
  [...m.querySelectorAll("[data-bd-fn]")].find(b => labelOf(b) === "Open in Orders list").click();
  await waitFor(() => d.querySelector('#adminPanel tr[data-order="NEW1"]'), 4000);
  ok("Open in Orders list opens the shop's Orders list on that order", /^#orders\/acme/.test(w.location.hash) && !!d.querySelector('#adminPanel tr[data-order="NEW1"]'));

  console.log("\n=== 9. The Orders list after the refactor: the same actions as before phase 12, behind one primary and a ⋯ ===");
  w.eval("(" + frozenCells.toString() + ")()");
  // Every order of the list, as each role is sent it, and variants for the states the fixtures don't reach.
  const variants = (o) => [o,
    Object.assign({}, o, { completedAt: STEP }),
    Object.assign({}, o, { digitalOnly: true, hasDigital: true, paid: true }),
    Object.assign({}, o, { voidedAt: STEP }),
    Object.assign({}, o, { items: o.items.map(it => Object.assign({}, it, { cancelDate: STEP })) }),
    Object.assign({}, o, { pickup: true, qaPackedAt: STEP, readyForPickupAt: STEP, readyEmailAt: STEP }),
    Object.assign({}, o, { orderDesignsMissing: 2, needsDigitizing: true, needsDesignApproval: true, digitizingCompleteAt: null }),
    Object.assign({}, o, { trackingNumber: "1Z999", shippedAt: STEP, shippingMethod: "UPS Ground" }),
    Object.assign({}, o, { labels: [{ id: 4, trackingNumber: "9400", carrier: "usps" }] }),
    Object.assign({}, o, { invoice: { sentAt: STEP, viewedAt: STEP, deliveryChosenAt: STEP } }),
    Object.assign({}, o, { allFromStock: true, rushRequested: true, payOnDelivery: true, paid: false, balanceDue: 12 }),
    Object.assign({}, o, { net30: true, poNumber: "PO-1", poAcceptedAt: STEP, customerId: null }),
    Object.assign({}, o, { deliveredAt: STEP, paid: true, balanceDue: 0, hasDownloads: true }),
  ];
  for (const role of ["admin", "manager", "staff", "production"]) {
    as(role);
    const list = [];
    for (const org of ["acme", "rec", "loc"]) {
      const got = (await call({ action: "getOrders", org })).body.orders || [];
      got.forEach(o => list.push([{ orgId: org, name: org }, o]));
    }
    let n = 0; const diff = [], lost = [], shape = [], prim = [], moreBad = [];
    const usableBtn = (b) => (!b.dataset.need || w.adminPermOk_(b.dataset.need)) && !b.disabled;
    const NOTE = /^(Cancelled|Unpaid|Pay on delivery|All stages ✓|Downloads only|Completed .+|Invoice sent[\s\S]*)$/;
    // A voided order is closed since then (test660): what it offers is checked by itself, below.
    const voidOffers = new Set(["showPaymentsModal", "reorderOrder_", "showOrderDigitizing_", "labelRefunded_", "reprintLabel", "setLineItemRefund"]), voidMore = [];
    for (const [org, o0] of list) for (const o of variants(o0)) {
      if (o.voidedAt) { voidMore.push(...w.orderActionList_(org, o, false).filter(a => a && a.act && !voidOffers.has(a.act)).map(a => o.orderId + " " + a.act)); continue; }
      n++;
      // What the stacked cell offered: orderActionList_'s cell pieces, still exactly the frozen cell's markup.
      const cellPieces = w.orderActionList_(org, o, true).filter(a => a && a.cell === "action").map(a => a.html).join("");
      const was = w.frozenActionCell_(org, o);
      const pairs = [["Action cell's actions", cellPieces, was], ["tracking cell", w.trackingCell(org, o), w.frozenTrackingCell_(org, o)], ["invoice cell", w.invoiceCell_(org, o), w.frozenInvoiceCell_(org, o)]];
      for (const [name, now, then] of pairs) if (now !== then) diff.push(o.orderId + " " + name);
      // Each button the frozen cell drew for the role, and each step its dropdown offered, is on the row's ⋯ menu.
      const old = d.createElement("div"); old.innerHTML = was;
      const oldBtns = [...old.querySelectorAll("button[data-admin-action]")].filter(usableBtn);
      const sel = old.querySelector('select[data-admin-change="pickFulfillmentStage_"]');
      const oldStages = sel ? [...sel.options].filter(x => x.value && !x.disabled).map(x => x.value) : [];
      const menuSigs = flat(BM().menuItems(org.orgId, o.orderId, null, o, { list: true })).filter(x => x.act).map(x => sig(x.act, x.data));
      const oldSigs = oldBtns.map(b => sig(b.dataset.adminAction, b.dataset)).concat(oldStages.map(st => sig("setOrderStage_", { stage: st })));
      for (const sg of oldSigs) if (!menuSigs.includes(sg)) lost.push(o.orderId + " " + sg);
      // The cell now: the frozen cell's state notes, then one box with at most one primary and the ⋯ — nothing else.
      const now = d.createElement("div"); now.innerHTML = w.adminActionCell(org, o);
      const box = now.querySelector(":scope > .oa-cell");
      const notesNow = [...now.children].filter(el => el !== box).map(el => el.outerHTML).join("");
      const notesWas = [...old.children].filter(el => !/^(BUTTON|SELECT)$/.test(el.tagName) && NOTE.test(el.textContent.trim())).map(el => el.outerHTML).join("");
      const primaries = box ? [...box.querySelectorAll(".oa-primary")] : [];
      const more = box ? box.querySelector(":scope > .oa-more") : null;
      if (!box || now.lastElementChild !== box || notesNow !== notesWas || primaries.length > 1 || now.querySelector("select") ||
        (box && box.children.length !== primaries.length + (more ? 1 : 0))) shape.push(o.orderId);
      // The primary, read off the frozen cell: Mark as paid while it waits for payment, else Mark completed, else the
      // first step its dropdown offered — never on a completed order, and on one already shipped, picked up or delivered
      // only Mark delivered (it is past the make steps, as the board and Home count it); none when none of these is there.
      const oldPaid = oldBtns.find(b => b.dataset.adminAction === "markOrderPaid"), oldDone = oldBtns.find(b => b.dataset.adminAction === "completeOrdersAsk_");
      const out = o.shippedAt || o.deliveredAt || o.readyForPickupAt;
      const stepsOk = o.completedAt ? [] : oldStages.filter(st => !out || st === "delivered");
      const nextStep = stepsOk.find(st => st !== "blankShipped") || stepsOk[0] || "";   // Blank shipped may be skipped
      const want = oldPaid ? "markOrderPaid" : oldDone ? "completeOrdersAsk_" : nextStep ? "setOrderStage_(stage=" + nextStep + ")" : "";
      const p = primaries[0];
      const got = !p ? "" : p.dataset.adminAction === "setOrderStage_" ? "setOrderStage_(stage=" + p.dataset.stage + ")" : p.dataset.adminAction;
      if (got !== want || (p && (p.dataset.org !== org.orgId || p.dataset.order !== o.orderId))) prim.push(o.orderId + " " + (got || "none") + " / " + (want || "none"));
      // The ⋯ is there whenever the menu has an action besides the primary (the tracking cell's own buttons aside), and
      // names the order.
      const trackSigs = [...(() => { const t = d.createElement("div"); t.innerHTML = w.trackingCell(org, o); return t.querySelectorAll("[data-admin-action]"); })()].map(b => sig(b.dataset.adminAction, b.dataset));
      const pSig = p ? sig(p.dataset.adminAction, p.dataset) : null;
      const others = menuSigs.filter(sg => sg !== pSig && !trackSigs.includes(sg));
      if (!!more !== (others.length > 0) || (more && (more.dataset.adminAction !== "openOrderMenu_" || more.dataset.order !== o.orderId || more.getAttribute("aria-label") !== "Actions for order " + o.orderId)))
        moreBad.push(o.orderId + (more ? " ⋯" : " no ⋯") + " / " + others.slice(0, 2).join(","));
    }
    ok(`${role}: a voided order offers its Payments, papers, digitizing costs and Reorder, and nothing that goes on with it (${voidMore.slice(0, 4).join("; ") || "none"})`, voidMore.length === 0);
    ok(`${role}: the actions the Action cell offered, and the tracking and invoice cells, are what they were before, for ${n} orders (${diff.slice(0, 3).join("; ") || "all the same"})`, n >= 100 && diff.length === 0);
    ok(`${role}: every button the old Action cell showed, and every step of its dropdown, is on the row's ⋯ menu (${lost.slice(0, 3).join("; ") || "all"})`, lost.length === 0);
    ok(`${role}: the Action cell is the old cell's state notes, then one primary at most and the ⋯ (${shape.slice(0, 3).join("; ") || "all"})`, shape.length === 0);
    ok(`${role}: its primary is Mark as paid, else Mark completed, else the next step (${prim.slice(0, 3).join("; ") || "all"})`, prim.length === 0);
    ok(`${role}: the ⋯ is there when the menu has more to do, labelled with the order (${moreBad.slice(0, 3).join("; ") || "all"})`, moreBad.length === 0);
  }
  // The row's ⋯ on the Orders list opens the board's menu in list mode, under it; its items run through the dispatcher.
  as("admin");
  await go("#orders/acme");
  await waitFor(() => d.querySelector('tr[data-order="RUN1"] td[data-action-td] .oa-more'));
  const rowMore = (id) => d.querySelector(`tr[data-order="${id}"] td[data-action-td] .oa-more`);
  const listFo = (id) => (w._ordersCache.acme || []).find(x => x.orderId === id);
  await escape();
  rowMore("NEW1").click();
  await waitFor(() => menu(), 3000);
  m = menu();
  const wantLabels = BM().menuItems("acme", "NEW1", null, listFo("NEW1"), { list: true }).map(x => x.sep ? "—" : x.label).join(" | ");
  ok("a row's ⋯ opens the order's menu: the list-mode items, " + (m ? itemsOf(m).map(labelOf).join(" | ") : "none"),
    !!m && itemsOf(m).map(labelOf).join(" | ") === wantLabels && m.getAttribute("aria-label") === "Order NEW1" && rowMore("NEW1").getAttribute("aria-expanded") === "true");
  ok("…with no Move to, Undo, Open in Run order or Open in Orders list", !!m && !itemsOf(m).some(b => /^(Move to|Undo|Open in Run order|Open in Orders list)/.test(labelOf(b))));
  ok("…the row's primary is on it too (Mark as paid)", !!m && !!m.querySelector('[data-admin-action="markOrderPaid"]') && !!d.querySelector('tr[data-order="NEW1"] td[data-action-td] .oa-primary[data-admin-action="markOrderPaid"]'));
  rowMore("NEW1").click();
  await pause(30);
  ok("…a second press on ⋯ closes it, the ⋯ keeps the focus", !d.querySelector(".bd-menu") && rowMore("NEW1").getAttribute("aria-expanded") === "false" && d.activeElement === rowMore("NEW1"));
  // A step on the list's menu is a setOrderStage_ item: the dispatcher runs setFulfillmentStage with its step.
  const stageCalls2 = [];
  const realStage2 = w.setFulfillmentStage;
  w.setFulfillmentStage = (orgId, orderId, stage) => { stageCalls2.push([orgId, orderId, stage].join(" ")); };
  rowMore("RUN1").click();
  await waitFor(() => menu(), 3000);
  m = menu();
  const stepBtn = m && [...m.querySelectorAll('[data-admin-action="setOrderStage_"]')].find(b => b.dataset.stage === "manufactured");
  if (stepBtn) stepBtn.click();
  await pause(30);
  w.setFulfillmentStage = realStage2;
  ok("…a step on it (Mark manufactured) runs setFulfillmentStage with that step, and the menu closes, focus back on ⋯",
    stageCalls2.join() === "acme RUN1 manufactured" && !d.querySelector(".bd-menu") && d.activeElement === rowMore("RUN1"));

  // The money rule: with orders.payments Read the list draws as before; without it, each line's total is left blank and
  // the Money cell holds no amount (and the totals line and Payment totals go). The rest of every row is the same; the
  // Money cell keeps what isn't money — the Paid label (Paid · Unpaid · on delivery · Net 30).
  as("admin");
  const acmeOrders = (await call({ action: "getOrders", org: "acme" })).body.orders;
  const rowsWith = w.orderRowsHtml_(acmeOrders, () => ORG, () => null, false);
  const realMoney = w.orderMoneyOk_;
  w.orderMoneyOk_ = () => false;
  const rowsWithout = w.orderRowsHtml_(acmeOrders, () => ORG, () => null, false);
  const sumWithout = w.ordersMoneySummary_(acmeOrders), breakWithout = w.renderOrderBreakdown(acmeOrders, [], []);
  w.orderMoneyOk_ = realMoney;
  const MONEY_TD = /(<td class="ot-money" data-balance-td>)[\s\S]*?(<\/td>)/g;
  const unpriced = (h) => h.replace(/(<span class="ot-num">)[\s\S]*?(<\/span>)/g, "$1$2").replace(MONEY_TD, "$1$2");
  const tb = (h) => { const x = d.createElement("tbody"); x.innerHTML = h; return x; };
  const tWith = tb(rowsWith), tWithout = tb(rowsWithout);
  const paidLabels = (t) => [...t.querySelectorAll("tr[data-order]")].map(tr => text(tr.querySelector("td.ot-money [data-paid-td]")) || "none").join(",");
  ok("the Orders list rows without Payments Read: exactly the rows with it, but each line total and the Money cell's amounts are gone",
    unpriced(rowsWithout) === unpriced(rowsWith) && rowsWith !== rowsWithout && /\$60\.00/.test(rowsWith) &&
    [...tWithout.querySelectorAll(".ot-num")].every(n => text(n) === "") && [...tWithout.querySelectorAll("td.ot-money")].every(td => !/\$\s*\d|Settled|due/.test(text(td))) &&
    !tWithout.querySelector(".ot-total, .ot-due, [data-discount-td]"));
  ok("…the Money cell still says Paid / Unpaid (" + paidLabels(tWithout) + " / with Payments: " + paidLabels(tWith) + ")", paidLabels(tWithout) === paidLabels(tWith) && !/none/.test(paidLabels(tWith)));
  ok("the totals line: \" · $X active total · $Y balance due\" with it, nothing without", /active total .*balance due/.test(w.ordersMoneySummary_(acmeOrders)) && sumWithout === "");
  ok("Payment totals: shown with it, not without", /Payment totals/.test(w.renderOrderBreakdown(acmeOrders, [], [])) && !/Payment totals/.test(breakWithout));
  ok("the money rule is orders.payments Read: admin yes, Back office yes, Production no",
    (as("admin"), w.orderMoneyOk_()) && (as("staff"), w.orderMoneyOk_()) && !(as("production"), w.orderMoneyOk_()));

  console.log("\n=== Set aside stock… on an unpaid card ===");
  as("admin");
  await go("#orders/board");
  await waitFor(() => card("NEW1"));
  w.eval("window.__aside = []; useBlanksFromStock_ = async (g, i) => { window.__aside.push(g + ' ' + i); return false; };");
  itemsOf(await openMore("NEW1")).find(x => /Set aside stock/.test(x.textContent)).click();
  await waitFor(() => w.__aside.length);
  ok("the card's menu runs the same step as the Orders list", w.__aside.join() === "acme NEW1");
  finished = true;
  w.close();
  process.exit();
})().catch(e => { console.error(e); ok("the test ran without crashing", false); finished = true; process.exit(); });
