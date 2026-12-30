import { addOwnerNotice, markOwnerNoticesSent, getOwnerEmailSettings, ownerNoticeKey, recordSystemIssue, getBusinessProfile, resolveTimeZone, getLocaleSettings, getGlobalSettings, getOrgById, getEmailSettings, getEmailMailbox, splitTaxInclusive, getTerms } from "./db.js";
import { pdfDocument, pdfWrap, pdfTextWidth, pdfBase64 } from "./pdf.js";
import { smtpSend } from "./smtp.js";
import { decryptVendorCredentials } from "./vendorCredentials.js";
import { fetchWithTimeout } from "./http.js";
import { isRealDay } from "./days.js";

/**
 * Transactional email, sent through Cloudflare Email Service. Sends from EMAIL_FROM (default
 * orders@<root domain>) under the business's name, with reply-to the owner's inbox, and BCCs a
 * receipts inbox when one is set (EMAIL_BCC, or Business profile → Receipts inbox) so there's a copy
 * of everything sent. Who the business is comes from the Business profile setting (db.js).
 * An install on the free Workers plan (no Cloudflare email) can send through Resend instead: set
 * RESEND_API_KEY and that provider is used for everything (sendViaResend_). Or it can send through the
 * owner's own mailbox (SMTP — Global settings → Email → "Your own mailbox": sendViaSmtp_, smtp.js),
 * which then is used for everything instead of the hosted services. The desktop program
 * sends through the owner's own mailbox instead (SMTP, its MAILER binding: sendViaMailer_), once
 * email is set up there; until then it sends nothing (desktopEmail_). Cloudflare sending uses the `EMAIL` send_email binding if one is configured, otherwise the REST API
 * with CF_EMAIL_API_TOKEN (encrypted; a token with Email Sending permission only) + CF_ACCOUNT_ID.
 *
 * There is no second transport: a send that fails (API error, network, a chosen mailbox that's
 * incomplete, or the customer's address permanently bouncing) returns false and is recorded as an
 * `email_failed` system issue, which the 6 AM roll-up and the Communications page report. With no
 * provider set up at all nothing is sent and nothing recorded (Setup status says email isn't set up).
 *
 * All functions return true on success, false on failure — never throw.
 * Templates say who they are from / to with placeholders (OWNER_, BUSINESS_, SITE_ below); send_ —
 * the one place every email goes through — fills them in from the Business profile.
 */

// Placeholders, filled in by send_ (fillTemplate_): the owner's inbox, the business name, the site.
const ORDER_NOTIFICATION_EMAIL = "%%OWNER_EMAIL%%";
const BUSINESS_ = "%%BUSINESS%%";
const SITE_ = "%%SITE%%";
// The install's root domain and admin address (ROOT_DOMAIN / ADMIN_SUBDOMAIN — the same rule as
// hostConfig.js, repeated here so this file has no import beyond db.js).
const siteRoot_ = (env) => String((env && env.ROOT_DOMAIN) || "example.com").trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
// The desktop program (EDITION=desktop, hostConfig.js) has no site and no admin address anyone else
// can open: its emails name neither, and carry no links back to it.
const isDesktop_ = (env) => String((env && env.EDITION) || "").trim().toLowerCase() === "desktop";
const adminSiteUrl_ = (env) => isDesktop_(env) ? "" : "https://" + (String((env && env.ADMIN_SUBDOMAIN) || "admin").split(",")[0].trim() || "admin") + "." + siteRoot_(env);
// The desktop program sends only once email is set up there (Global settings → Email: the owner's
// mailbox, the MAILER binding). "off" until then: nothing is sent, and nothing is recorded as a
// failure — no email is the desktop's normal state, not a problem.
const desktopEmail_ = (env) => !isDesktop_(env) ? "" : (env.MAILER && typeof env.MAILER.fetch === "function" ? "on" : "off");
// A cloud install's own mailbox (db.js getEmailMailbox), when Global settings → Email says to send
// through it; null when it sends through a hosted service. Once chosen it is used even while
// incomplete: a send then fails and says why, rather than quietly going out another way.
async function webMailbox_(env) {
  if (isDesktop_(env) || typeof getEmailMailbox !== "function") return null;
  try { const m = await getEmailMailbox(env && env.DB); return m && m.via === "mailbox" ? m : null; }
  catch (e) { return null; }
}

// Who this install is, for one message: the saved Business profile with its fallbacks.
//   owner inbox: the profile's, else OWNER_EMAIL, else owner@<root domain>
//   receipts BCC: EMAIL_BCC, else the profile's (none by default)
async function mailIdentity_(env) {
  let p = {};
  try { p = (await getBusinessProfile(env && env.DB)) || {}; } catch (e) { p = {}; }
  const site = isDesktop_(env) ? "" : siteRoot_(env);
  return { name: p.name || "Our shop", site, profile: p, env,
    owner: p.ownerEmail || String((env && env.OWNER_EMAIL) || "").trim() || (site ? "owner@" + site : String((env && env.EMAIL_FROM) || "").trim()),
    bcc: String((env && env.EMAIL_BCC) || "").trim() || p.receiptsEmail || "" };
}
function fillTemplate_(msg, id) {
  // No site (the desktop program): "Business — site" footers end at the business's name.
  const noSite = (v) => id.site ? v : v.split(" — %%SITE%%").join("").split(", %%SITE%%").join("");
  // Customer emails end with who you are (%%FOOTER_HTML%% / %%FOOTER_TEXT%%): businessBlock_ from the Business profile.
  const biz = businessBlock_(id.profile || { name: id.name }, id.env);
  const footer = (v) => String(v).split("%%FOOTER_HTML%%").join(biz.html).split("%%FOOTER_TEXT%%").join(biz.text);
  const fill = (v, html) => v == null ? v : footer(noSite(String(v))).split("%%OWNER_EMAIL%%").join(id.owner).split("%%BUSINESS%%").join(html ? escHtml(id.name) : id.name).split("%%SITE%%").join(id.site);
  return { ...msg, to: fill(msg.to), subject: fill(msg.subject), html: fill(msg.html, true), text: fill(msg.text) };
}

// Owner notices are queued for the daily roll-up (see sendDailyDigestEmail), and also emailed right away when
// Communications says so for their kind (db.js getOwnerEmailSettings: live[kind]). One emailed right away that the
// roll-up doesn't list (its kind left out, or roll-ups off) is marked sent at once; one that is also listed stays queued
// for the roll-up. A failed right-away email leaves the notice queued whatever the settings say, and the next roll-up
// (or problems-only email) lists it even when its kind is left out (daily-digest.js missedRightAway). Only if queueing fails (no DB binding, table
// not migrated, D1 error) is the notice emailed right away instead, so nothing is ever lost.
async function queueOwnerNotice_(env, notice, fallbackEmail) {
  if (env && env.DB) {
    let id = null;
    try { id = await addOwnerNotice(env.DB, notice); }
    catch (e) { console.error("Could not queue owner notice — emailing it now instead:", e); return send_(env, fallbackEmail); }
    try {
      const opts = await getOwnerEmailSettings(env.DB), key = ownerNoticeKey(notice);
      if (opts.live[key]) {
        const sent = await send_(env, fallbackEmail);
        // Roll-ups off: no roll-up will list it, so it is done too (the morning run lists only those still queued: daily-digest.js).
        if (sent && id && (!opts.inRollUp[key] || !opts.rollUp)) await markOwnerNoticesSent(env.DB, [id]);
      }
    } catch (e) { console.error("The right-away owner email failed (the notice stays queued for the roll-up):", e); }
    return true;
  }
  return send_(env, fallbackEmail);
}

// A new order, emailed to the owner right away when Communications says so (live.orders). Never for a test or void
// order. The caller runs it after the customer's answer is on its way, and a failure is the send's own recorded
// email problem — it never fails the order.
export async function sendOwnerNewOrderEmail(env, order) {
  if (!order || order.isTest || order.voidedAt || !order.orderId) return false;
  let opts;
  try { opts = await getOwnerEmailSettings(env && env.DB); } catch (e) { return false; }
  if (!opts.live.orders) return false;
  let shop = order.orgId || "";
  try { const org = order.shop || await getOrgById(env.DB, order.orgId); if (org && org.name) shop = org.name; } catch (e) { /* the id will do */ }
  const tz = await timeZone_(env);
  const when = new Date(order.placedAt || Date.now()).toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const items = (order.items || []).map(it => `${it.qty}× ${it.name}${it.size ? ` (${it.size})` : ""}${lineDetail_(it) ? ` [${lineDetail_(it)}]` : ""}${it.cancelDate ? " — cancelled" : ""}`);
  const pay = digestPayment_(order, 30) + (order.paid ? " (paid)" : " (unpaid)");
  const subject = `New order ${order.orderId} — ${fmt$(order.total)}`;
  const adminUrl = adminSiteUrl_(env);
  const text = [`New order ${order.orderId} — ${fmt$(order.total)}`, `${shop} · ${when}`, `${order.customerName || ""} <${order.contact || ""}>`, pay, ...items.map(x => "  " + x), adminUrl ? adminUrl + "/#orders" : ""].filter(Boolean).join("\n");
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto"><h2 style="margin:0 0 4px">New order ${escHtml(order.orderId)} — ${fmt$(order.total)}</h2>
    <p style="color:#555;margin:0 0 12px">${escHtml(shop)} · ${escHtml(when)}</p>
    <p style="margin:0 0 8px">${escHtml(order.customerName || "")}<br><span style="color:#666;font-size:13px">${escHtml(order.contact || "")}</span></p>
    <p style="margin:0 0 8px;font-size:14px">${escHtml(pay)}${order.rushRequested ? ` · <strong style="color:#b45309">${escHtml(rushTag_(order))}</strong>` : ""}</p>
    <ul style="margin:0 0 12px;padding-left:18px;font-size:14px">${items.map(x => `<li>${escHtml(x)}</li>`).join("")}</ul>
    ${adminUrl ? `<p style="margin:0"><a href="${escHtml(adminUrl)}/#orders">Open Orders</a></p>` : ""}
    <hr/><p style="font-size:12px;color:#666">%%BUSINESS%% — sent right away (Communications)</p></div>`;
  return send_(env, { to: ORDER_NOTIFICATION_EMAIL, subject, html, text });
}

// A non-production install can mark every subject (EMAIL_SUBJECT_TAG, e.g. "[TEST]") so its emails
// can't be mistaken for the real site's when both send to the same inboxes. Unset by default.
function tagSubject_(env, msg) {
  const tag = env && env.EMAIL_SUBJECT_TAG ? String(env.EMAIL_SUBJECT_TAG).trim().slice(0, 30) : "";
  return tag && !String(msg.subject || "").startsWith(tag) ? { ...msg, subject: `${tag} ${msg.subject || ""}`.trim() } : msg;
}
const mailVia_ = (env, mailbox) => desktopEmail_(env) === "on" ? "mailbox" : mailbox ? "smtp" : env && env.RESEND_API_KEY ? "resend" : "cloudflare";
const cloudflareMailSet_ = (env) => !!(env && ((env.EMAIL && typeof env.EMAIL.send === "function") || (env.CF_EMAIL_API_TOKEN && env.CF_ACCOUNT_ID)));

async function send_(env, msg) {
  if (!msg || !msg.to) return false;
  if (desktopEmail_(env) === "off") return false;
  const id = await mailIdentity_(env);
  // A marketing email (email campaigns) goes to one customer each, and a gift card's number is only for who gets the
  // card: no copy to the receipts inbox.
  if (msg.noBcc) id.bcc = "";
  msg = fillTemplate_(msg, id);
  if (!String(msg.to).includes("@")) return false;
  msg = tagSubject_(env, msg);
  // One provider per install: the owner's mailbox in the desktop program; on a cloud install the
  // owner's mailbox when Global settings → Email says so, else Resend when RESEND_API_KEY is set,
  // otherwise Cloudflare Email Service. Never two — a failed send is a failure, not a reason to try
  // somewhere else.
  const mailbox = await webMailbox_(env);
  const via = mailVia_(env, mailbox);
  // No provider set up at all (no Cloudflare binding or API token either — emailCanSend says no): nothing is
  // sent, and it isn't recorded as a failed send — every email would be one, and the list of problems would
  // only ever say what Setup status already does ("Email isn't set up").
  if (via === "cloudflare" && !cloudflareMailSet_(env)) {
    console.error("No email provider is set up — not sent:", msg.subject);
    return false;
  }
  const r = via === "mailbox" ? await sendViaMailer_(env, msg, id) : via === "smtp" ? await sendViaSmtp_(env, msg, id, null, mailbox)
    : via === "resend" ? await sendViaResend_(env, msg, id) : await sendViaCloudflare_(env, msg, id);
  if (r === true) return true;
  if (r !== "bounced") console.error({ mailbox: "Mailbox (SMTP)", smtp: "Your mailbox (SMTP)", resend: "Resend", cloudflare: "Cloudflare Email Service" }[via] + " send failed for:", msg.subject);
  await recordSystemIssue(env && env.DB, "email_failed", msg.subject);
  return false;
}

// The desktop program's mailbox (desktop/mailer.js, over its MAILER binding): the program sends from
// the mailbox's own address (EMAIL_FROM) under the business's name. Returns true or false; `report`
// as for Resend, with the mail server's answer.
async function sendViaMailer_(env, { to, subject, html, text, attachments, pdf, listUnsubscribe }, id, report) {
  const bcc = id.bcc && id.bcc.toLowerCase() !== String(to).trim().toLowerCase() ? [id.bcc] : [];
  try {
    const res = await env.MAILER.fetch("https://mailer.desktop.invalid/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, fromName: id.name, replyTo: id.owner, bcc, subject, html: html || undefined, text: text || "(no plain-text body)",
        ...((attachments || []).length ? { attachments } : {}), ...(pdf ? { pdf } : {}), ...(listUnsubscribe ? { listUnsubscribe } : {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (report) Object.assign(report, { httpStatus: res.status, providerMessage: String(data.message || "").slice(0, 500) });
    if (!res.ok || !data.ok) { console.error("Mailbox send failed:", String(data.message || res.status).slice(0, 300)); return false; }
    return true;
  } catch (e) {
    console.error("Mailbox send error:", e);
    if (report) report.providerMessage = "Couldn't reach the program's mail sender: " + String((e && e.message) || e).slice(0, 300);
    return false;
  }
}

// A cloud install's own mailbox (smtp.js): sent from the mailbox's own address under the business's
// name, reply-to the owner, BCC the receipts inbox. The password is decrypted here, only to sign in.
// Returns true or false; `report` as for Resend, with the mail server's answer.
async function sendViaSmtp_(env, { to, subject, html, text, attachments, listUnsubscribe }, id, report, mailbox) {
  const m = mailbox || await webMailbox_(env);
  const fail = (why) => { console.error("Mailbox (SMTP) send failed:", why.slice(0, 300)); if (report) report.providerMessage = why.slice(0, 500); return false; };
  if (!m) return fail("No mailbox is set up.");
  let password = "";
  try { password = (m.password && (await decryptVendorCredentials(env, m.password) || {}).password) || ""; }
  catch (e) { return fail(String((e && e.message) || e).replace(/vendor login/g, "mailbox password")); }
  if (!password) return fail("The mailbox's password isn't saved. Enter it under Global settings → Email.");
  const bcc = id.bcc && id.bcc.toLowerCase() !== String(to).trim().toLowerCase() ? [id.bcc] : [];
  const r = await smtpSend(m, password, { to, fromName: id.name, replyTo: id.owner, bcc, subject, html, text, attachments: mailAttachments_(attachments), ...(listUnsubscribe ? { listUnsubscribe } : {}) },
    { connect: env && env.__SMTP_CONNECT_FOR_TESTS });
  if (report) report.providerMessage = String(r.message || "").slice(0, 500);
  if (!r.ok) { console.error("Mailbox (SMTP) send failed:", String(r.message).slice(0, 300)); return false; }
  return true;
}

// Resend (https://resend.com) — an alternative for an install that can't use Cloudflare's email
// (it needs the paid Workers plan). Set RESEND_API_KEY and verify the sending domain with Resend;
// the sender is still EMAIL_FROM. Returns true (accepted) or false. Unlike Cloudflare's API, Resend
// reports a bounce later (by webhook), so a permanently bouncing address isn't detected here.
// `report` (optional, the test send on the Communications page): filled with what the provider said.
// `msg.sendKey` (campaigns): Resend sends a request with a key it has had in the last 24 hours only once.
function resendBody_(env, { to, subject, html, text, attachments, listUnsubscribe }, id) {
  const from = String(env.EMAIL_FROM || ("orders@" + siteRoot_(env))).trim();
  const bcc = id.bcc && id.bcc.toLowerCase() !== String(to).trim().toLowerCase() ? [id.bcc] : [];
  // A name with a comma, a dot… goes in quotes (RFC 5322); bare, "Smith, Jones & Co" reads as two addresses.
  const name = String(id.name).replace(/[<>"\\\r\n]/g, ""), shown = /[(),.:;@[\]]/.test(name) ? `"${name}"` : name;
  return {
    from: `${shown} <${from}>`, to: [to], reply_to: id.owner,
    ...(bcc.length ? { bcc } : {}), subject, html: html || undefined, text: text || "(no plain-text body)",
    ...(listUnsubscribe ? { headers: { "List-Unsubscribe": listUnsubscribe } } : {}),
    ...(mailAttachments_(attachments).length ? { attachments: mailAttachments_(attachments).map(x => ({ filename: x.filename, content: x.contentBase64, content_type: x.contentType })) } : {}),
  };
}
async function sendViaResend_(env, msg, id, report) {
  try {
    const res = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${String(env.RESEND_API_KEY).trim()}`, "Content-Type": "application/json", ...(msg.sendKey ? { "Idempotency-Key": msg.sendKey } : {}) },
      body: JSON.stringify(resendBody_(env, msg, id)),
    });
    const data = await res.json().catch(() => ({}));
    if (report) Object.assign(report, { httpStatus: res.status, providerId: data.id || "",
      providerMessage: String(data.message || data.error || (data.name ? data.name : "") || "").slice(0, 500), providerName: data.name || "" });
    if (!res.ok || !data.id) {
      console.error(`Resend HTTP ${res.status}:`, JSON.stringify(data).slice(0, 500));
      return false;
    }
    return true;
  } catch (e) {
    console.error("Resend error:", e);
    if (report) report.providerMessage = "Couldn't reach Resend: " + String((e && e.message) || e).slice(0, 300);
    return false;
  }
}

// Cloudflare Email Service. Returns true (sent), "bounced" (the recipient's address permanently
// bounced), or false (not configured / failed).
// Attachments as every provider gets them: [{ filename, contentType, contentBase64 }] — a PDF receipt, a
// design proof's pictures. Anything malformed is dropped rather than failing the email.
function mailAttachments_(list) {
  return (Array.isArray(list) ? list : []).filter(a => a && a.filename && a.contentBase64 && a.contentType)
    .map(a => ({ filename: String(a.filename).replace(/[^A-Za-z0-9 ._-]/g, "_").slice(0, 80), contentType: String(a.contentType), contentBase64: String(a.contentBase64), ...(a.cid ? { cid: String(a.cid) } : {}) }));
}
const b64ToBytes_ = (b64) => { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
async function sendViaCloudflare_(env, { to, subject, html, text, attachments }, id, report) {
  const from = String(env.EMAIL_FROM || ("orders@" + siteRoot_(env))).trim();
  const fromName = id.name;
  const bccAddr = id.bcc;
  // Mail already addressed TO the receipts inbox doesn't need a second, BCC'd copy.
  const bcc = bccAddr && bccAddr.toLowerCase() !== String(to).trim().toLowerCase() ? [bccAddr] : [];
  try {
    if (env.EMAIL && typeof env.EMAIL.send === "function") {
      const att = mailAttachments_(attachments);
      await env.EMAIL.send({
        to, from: { email: from, name: fromName }, replyTo: id.owner,
        ...(bcc.length ? { bcc } : {}), subject, html: html || undefined, text: text || "(no plain-text body)",
        ...(att.length ? { attachments: att.map(x => ({ content: b64ToBytes_(x.contentBase64).buffer, filename: x.filename, type: x.contentType,
          disposition: x.cid ? "inline" : "attachment", ...(x.cid ? { contentId: x.cid } : {}) })) } : {}),
      });
      return true;
    }
    if (!env.CF_EMAIL_API_TOKEN || !env.CF_ACCOUNT_ID) {
      console.error("Email is not configured: set an EMAIL binding, or CF_EMAIL_API_TOKEN + CF_ACCOUNT_ID");
      if (report) report.providerMessage = "No email provider is set up (no RESEND_API_KEY, no EMAIL binding, no CF_EMAIL_API_TOKEN + CF_ACCOUNT_ID).";
      return false;
    }
    const res = await fetchWithTimeout(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/email/sending/send`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${env.CF_EMAIL_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        to, from: { address: from, name: fromName }, reply_to: id.owner,
        ...(bcc.length ? { bcc } : {}), subject, html: html || undefined, text: text || "(no plain-text body)",
        ...(mailAttachments_(attachments).length ? { attachments: mailAttachments_(attachments).map(x => ({ content: x.contentBase64, filename: x.filename, type: x.contentType,
          disposition: x.cid ? "inline" : "attachment", ...(x.cid ? { content_id: x.cid } : {}) })) } : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (report) Object.assign(report, { httpStatus: res.status,
      providerMessage: ((data.errors || []).map(e => (e.code ? e.code + ": " : "") + (e.message || "")).join("; ") || "").slice(0, 500) });
    if (!res.ok || !data.success) {
      console.error(`Cloudflare email HTTP ${res.status}:`, JSON.stringify(data.errors || data).slice(0, 500));
      return false;
    }
    const bounced = ((data.result && data.result.permanent_bounces) || []).map((a) => String(a).toLowerCase());
    if (bounced.includes(String(to).trim().toLowerCase())) {
      console.error("Cloudflare email: recipient permanently bounced:", to);
      return "bounced";
    }
    return true;
  } catch (e) {
    console.error("Cloudflare email error:", e);
    if (report) report.providerName = String((e && e.code) || "");
    if (report) report.providerMessage = "Couldn't send through Cloudflare: " + String((e && e.message) || e).slice(0, 300);
    return false;
  }
}

// ---- The test send (Settings → Communications → Send a test email) ---------------------------------
// One short message to `to`, through exactly the path every other email takes, and a report of what
// happened that someone can act on: which provider, from which address, what it answered, and — for
// the usual mistakes — what to do. Never records an email_failed issue (it's a deliberate test).
// Secrets are never returned: a key is described (set or not, its length, whether it looks right).
// Whether this install can send email at all (a provider is set up), for pages that would otherwise promise one —
// the order confirmation's "We'll email a copy to …". Not whether a given email will arrive.
// One marketing email (email campaigns, functions/_lib/campaigns.js): to one customer, with no copy to the receipts
// inbox, and a List-Unsubscribe header where the provider takes one (the desktop's mailbox, a cloud mailbox, Resend).
// msg: { to, subject, html, text, attachments?, listUnsubscribe? }. true when the provider accepted it.
export async function sendCampaignEmail(env, msg) {
  if (!msg || !msg.to) return false;
  const lu = String(msg.listUnsubscribe || "").replace(/[\r\n]+/g, " ").slice(0, 900);
  return send_(env, { to: msg.to, subject: msg.subject, html: msg.html, text: msg.text, noBcc: true,
    ...(Array.isArray(msg.attachments) && msg.attachments.length ? { attachments: msg.attachments } : {}), ...(lu ? { listUnsubscribe: lu } : {}) });
}
// Many marketing emails in one run (campaigns.js runCampaignQueue): who the business is and how it sends are read once.
// null when email isn't set up. { via, businessName, postalAddress, batchMax, one(msg, key), many(msgs, key) }; batchMax is how many
// `many` takes in one request (Resend only, else 0). Both answer with one of:
//   { ok }         accepted (or, by its key, accepted already the first time it was asked)
//   { error }      refused, so it didn't go
//   { wait, error} nothing went and nothing will for now: "day" / "month" (a sending limit), "soon" (too fast),
//                  "refused" (the key or the sending domain)
//   { unknown }    no clear answer; asking again with the same key can't send it twice (Resend)
//   { unsure }     no clear answer, and asking again could send it twice (Cloudflare)
export async function campaignMailer(env) {
  if (desktopEmail_(env) === "off") return null;
  const mailbox = await webMailbox_(env), via = mailVia_(env, mailbox);
  if (via === "cloudflare" && !cloudflareMailSet_(env)) return null;
  const id = { ...(await mailIdentity_(env)), bcc: "" };
  const ready = (msg) => tagSubject_(env, fillTemplate_({ ...msg, listUnsubscribe: String(msg.listUnsubscribe || "").replace(/[\r\n]+/g, " ").slice(0, 900) }, id));
  const one = async (msg, key) => {
    const m = { ...ready(msg), ...(key ? { sendKey: key } : {}) }, report = {};
    const r = via === "mailbox" ? await sendViaMailer_(env, m, id, report) : via === "smtp" ? await sendViaSmtp_(env, m, id, report, mailbox)
      : via === "resend" ? await sendViaResend_(env, m, id, report) : await sendViaCloudflare_(env, m, id, report);
    return r === true ? { ok: true } : r === "bounced" ? { error: "The address doesn't accept email." } : mailRefusal_(via, report);
  };
  const many = async (msgs, key) => {
    const report = {};
    try {
      const res = await fetchWithTimeout("https://api.resend.com/emails/batch", {
        method: "POST",
        headers: { "Authorization": `Bearer ${String(env.RESEND_API_KEY).trim()}`, "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(msgs.map(m => resendBody_(env, ready(m), id))),
      }, 30000);
      if (res.ok) return { ok: true };
      const data = await res.json().catch(() => ({}));
      Object.assign(report, { httpStatus: res.status, providerName: data.name || "", providerMessage: String(data.message || "").slice(0, 500) });
      console.error(`Resend HTTP ${res.status} (batch):`, JSON.stringify(data).slice(0, 500));
    } catch (e) { console.error("Resend error (batch):", e); }
    return mailRefusal_(via, report);
  };
  return { via, businessName: (id.profile && id.profile.name) || "", postalAddress: (id.profile && id.profile.mailingAddress) || "", batchMax: via === "resend" ? 50 : 0, one, many };
}
function mailRefusal_(via, { httpStatus = 0, providerName = "", providerMessage = "" }) {
  const error = providerMessage.slice(0, 200) || "The email service didn't accept it.";
  if (via !== "resend" && via !== "cloudflare") return { error };
  if (httpStatus === 429 || /^E_(DAILY|RATE)_LIMIT/.test(providerName)) {
    return { error, wait: /monthly/i.test(providerName) ? "month" : /daily/i.test(providerName + " " + providerMessage) ? "day" : "soon" };
  }
  if (httpStatus === 401 || httpStatus === 403) return { error, wait: "refused" };
  if (via === "resend") {
    // The key was used with other contents (someone unsubscribed since, a changed business address): the first one went.
    if (httpStatus === 409) return /invalid_idempotent/.test(providerName) ? { ok: true } : { unknown: true };
    return !httpStatus || httpStatus >= 500 || httpStatus < 300 ? { unknown: true } : { error };
  }
  // The binding names why it refused; without a name or an answer from the API the email may have gone.
  return (!httpStatus && !providerName) || httpStatus >= 500 ? { unsure: true } : { error };
}
export async function emailCanSend(env) {
  const desktop = desktopEmail_(env);
  if (desktop === "on") return true;
  if (desktop === "off") return false;
  if (await webMailbox_(env)) return true;
  return !!(env && (env.RESEND_API_KEY || (env.EMAIL && typeof env.EMAIL.send === "function") || (env.CF_EMAIL_API_TOKEN && env.CF_ACCOUNT_ID)));
}
export async function sendTestEmail(env, to) {
  const id = await mailIdentity_(env);
  const desktop = desktopEmail_(env);
  const mailbox = await webMailbox_(env);
  const from = mailbox && mailbox.from ? mailbox.from : String((env && env.EMAIL_FROM) || ("orders@" + siteRoot_(env))).trim();
  const key = !desktop && !mailbox && env && env.RESEND_API_KEY != null ? String(env.RESEND_API_KEY) : "";
  const provider = desktop === "on" ? "mailbox" : desktop === "off" ? "none" : mailbox ? "smtp" : key ? "resend" : (env && env.EMAIL && typeof env.EMAIL.send === "function") ? "cloudflare-binding"
    : (env && env.CF_EMAIL_API_TOKEN && env.CF_ACCOUNT_ID) ? "cloudflare-api" : "none";
  const report = { provider, from, fromDomain: from.split("@")[1] || "", to: String(to || ""), replyTo: id.owner, bcc: id.bcc || "",
    businessName: id.name, rootDomain: siteRoot_(env), subjectTag: env && env.EMAIL_SUBJECT_TAG ? String(env.EMAIL_SUBJECT_TAG).trim() : "",
    key: key ? { length: key.trim().length, looksLikeResend: /^re_[A-Za-z0-9_]+$/.test(key.trim()), spaceInside: /\s/.test(key.trim()), paddedEnds: key !== key.trim() } : null,
    httpStatus: null, providerMessage: "", providerId: "", ok: false, hints: [] };
  const hint = (t) => report.hints.push(t);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(report.to)) { hint("Enter an email address to send the test to."); return report; }
  if (report.fromDomain === "example.com" && !desktop && !mailbox) hint("ROOT_DOMAIN isn't set, so emails would come from an example.com address. Set ROOT_DOMAIN (or EMAIL_FROM) to your own domain.");
  if (key && report.key.spaceInside) hint("RESEND_API_KEY has a space or line break in the middle — copy it again (wrangler secret put RESEND_API_KEY) and redeploy.");
  else if (key && report.key.paddedEnds) hint("RESEND_API_KEY was saved with a space or line break at the end. Emails now ignore it, but it's worth setting the key again cleanly.");
  else if (key && !report.key.looksLikeResend) hint("RESEND_API_KEY doesn't look like a Resend key (they start with re_). Check you pasted the API key itself.");
  if (provider === "none") { hint(desktop ? "Email isn't set up. Add your mailbox under Global settings → Email." : "No email provider is set up. Set RESEND_API_KEY (a secret), or Cloudflare Email Service — see docs/email.md."); return report; }
  const tag = report.subjectTag;
  const where = desktop ? "the OpenDecoDesk program" : report.rootDomain;
  const msg = { to: report.to, subject: (tag ? tag + " " : "") + "Test email from " + id.name,
    html: `<div style="font-family:sans-serif"><p>This is a test email from <strong>${escHtml(id.name)}</strong> (${escHtml(where)}), sent from Settings → Communications.</p><p>If you can read this, email is working.</p></div>`,
    text: `This is a test email from ${id.name} (${where}), sent from Settings → Communications.\n\nIf you can read this, email is working.` };
  const r = provider === "mailbox" ? await sendViaMailer_(env, msg, id, report) : provider === "smtp" ? await sendViaSmtp_(env, msg, id, report, mailbox) : provider === "resend" ? await sendViaResend_(env, msg, id, report) : await sendViaCloudflare_(env, msg, id, report);
  report.ok = r === true;
  if (r === "bounced") hint("That address permanently bounced — try another one.");
  if (!report.ok && provider === "resend") {
    const m = report.providerMessage.toLowerCase(), st = report.httpStatus;
    if (st === 401 || (st === 403 && /api key/.test(m))) hint("Resend refused the API key. Make a new key in Resend (API Keys, with sending access), set it again with wrangler secret put RESEND_API_KEY, and redeploy.");
    if (/domain/.test(m) && /verif|not.*(found|added)/.test(m)) hint(`Resend hasn't verified the domain you send from (${report.fromDomain}). In Resend → Domains add ${report.fromDomain}, put its DNS records in Cloudflare DNS, and wait until it shows Verified. Or set EMAIL_FROM to an address on a domain that is verified.`);
    if (/only send testing emails to your own email/.test(m)) hint("Resend is in testing mode: without a verified domain it only sends to your own Resend account's address. Verify your domain in Resend → Domains.");
    if (st === 422 && /from/.test(m)) hint(`Resend didn't accept the From address (${report.from}). Set EMAIL_FROM to a plain address on your verified domain, like orders@${report.rootDomain}.`);
    if (st === 429) hint("Resend's rate limit — wait a minute and try again.");
    if (!report.hints.length || report.hints.every(h => /ROOT_DOMAIN/.test(h))) hint("See Resend's message above; the Logs page in your Resend account shows the same attempt.");
  }
  if (!report.ok && (provider === "mailbox" || provider === "smtp")) hint("See the mail server's answer above. Global settings → Email has the mailbox's settings.");
  if (report.ok) hint(provider === "mailbox" || provider === "smtp" ? "Your mail server accepted it. If it doesn't arrive, check spam; it is also in the mailbox's Sent folder with Gmail, iCloud and most others." : provider === "resend"
    ? "Resend accepted it. If it doesn't arrive, check spam, and the Logs page in your Resend account for this email's id (above)."
    : "Accepted for sending. If it doesn't arrive, check spam.");
  return report;
}

// ---- Preview (Global settings → Customer emails) ----------------------------------------------------------
// A built message with its placeholders filled in exactly as send_ would — the subject, the HTML and the text
// a customer would get — without sending it. Attachments are described (name, size), not returned.
export async function previewMessage(env, msg) {
  const id = await mailIdentity_(env);
  const m = fillTemplate_(msg, id);
  const tag = env && env.EMAIL_SUBJECT_TAG ? String(env.EMAIL_SUBJECT_TAG).trim().slice(0, 30) : "";
  return { subject: tag && !String(m.subject || "").startsWith(tag) ? `${tag} ${m.subject || ""}`.trim() : m.subject, html: m.html, text: m.text,
    attachments: mailAttachments_(m.attachments).map(a => ({ filename: a.filename, bytes: Math.floor(a.contentBase64.length * 3 / 4) })) };
}
// The same message sent to the owner's inbox, marked as a sample.
export async function sendSampleMessage(env, msg) {
  return send_(env, { ...msg, to: ORDER_NOTIFICATION_EMAIL, subject: "[Sample] " + (msg.subject || "") });
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmt$(n) {
  return "$" + Number(n).toFixed(2);
}

// Raw Shippo status (stored on a blank shipment) → a readable label for the roll-up.
function blankStatusLabel_(s) {
  return { TRANSIT: "In transit", DELIVERED: "Delivered", RETURNED: "Returned to sender",
    FAILURE: "Carrier issue", UNKNOWN: "Unknown", PRE_TRANSIT: "Pre-transit" }[String(s || "").toUpperCase()] || s || "";
}
// The carrier's own wording (e.g. UPS "Loaded on Delivery Vehicle") preferred over the coarse
// normalized status, so the roll-up isn't vaguely "In transit" when the carrier knows more.
// What a shipment holds of the order's blanks, when that isn't all of its lines (db.js blankShipmentsByOrder_), as admin.js's.
function blankPartText_(s) {
  const named = (s.supplierNamed || []).length ? ` (it named ${s.supplierNamed.join(", ")}, which no line here matches)` : "";
  return s.linesUnknown || named ? "part shipped, supplier didn't say which" + named : (s.partItemIds || []).length ? "part shipped, the rest to come" : "";
}
function blankStatusText_(shipment) {
  const detail = String((shipment && shipment.statusDetail) || "").trim();
  const label = blankStatusLabel_(shipment && shipment.status);
  if (detail && label && detail.toLowerCase() !== label.toLowerCase()) return detail;
  return detail || label;
}

// A configurable line's picks as plain text — "Navy · Front: Lockup (White) · Back: Capital".
// The invisible reorder-QR application and any auto-added entries are left out. Mirrors
// cfgSummary_ in admin.js so receipts read the same as the admin order view. Returns "".
function configSummary_(it) {
  const c = it && it.config;
  if (!c || !Array.isArray(c.locations)) return "";
  const parts = c.locations
    .filter((l) => !l.auto && !l.fixed && l.location !== "reorderqr")
    .map((l) => `${l.label || l.location}: ${l.graphicName}${l.ink ? " (" + l.ink + ")" : ""}`);
  return [c.garmentColor, ...parts].filter(Boolean).join(" · ");
}

// What to print after a line's name: a configurable line's picks, plus the personalization (typed name or
// preset word) when there is one — both can apply to the same line.
export function lineDetailText(it) { return lineDetail_(it); }   // for the invoice page
function lineDetail_(it) {
  const cfg = configSummary_(it);
  const pers = it && it.personalized ? `“${it.persName || ""}”` : "";
  return [cfg, pers].filter(Boolean).join(" · ");
}

// A line decorated on the customer's own garments (migrations/0121: customerOwned on order and quote lines) says so
// after its name, on receipts, invoices and the quote: "Polo (your garments)".
const ownGarmentsTag_ = (it) => it && Number(it.customerOwned) ? " (your garments)" : "";

const RUSH_FOLLOW_TEXT_ = "to follow — we'll send it separately";
// The delivery line's label. A shop's own option ("Delivery at practice" — migrations/0045) has a
// method name but no ship-to address, and reads as itself; a carrier reads "Shipping (USPS Priority)".
// (No address alone isn't proof — an old or hand-built order can carry "USPS Ground Advantage" without
// one — so a method that starts with a carrier's name is always shipping.)
const CARRIER_NAME_RE_ = /^(usps|ups|fedex|dhl|ontrac|lasership|carrier)\b/i;
function deliveryIsCustom_(order) {
  return !!(order && order.shippingMethod && !order.shippingAddress && !order.manualShipping && !CARRIER_NAME_RE_.test(String(order.shippingMethod).trim()));
}
function deliveryLabel_(order) {
  if (deliveryIsCustom_(order)) return String(order.shippingMethod);
  return `Shipping${order.shippingMethod ? " (" + order.shippingMethod + ")" : ""}`;
}
// "⚡ RUSH · needed by 2026-11-20 · pay by 2026-11-16 · fee to follow" — how the roll-up marks a rush order.
function rushTag_(o) {
  return ["⚡ RUSH", o.dueDate ? "needed by " + o.dueDate : "", o.rushPayBy ? "pay by " + o.rushPayBy : "", o.rushFeePending ? "fee to follow" : (Number(o.rushFee) > 0 ? "fee " + fmt$(o.rushFee) : "")].filter(Boolean).join(" · ");
}
// "Monday, November 16, 2026" from YYYY-MM-DD (a calendar day — no time zone shift).
function longDate_(day) {
  const d = new Date(String(day) + "T12:00:00Z");
  return isNaN(d) ? String(day || "") : d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}
// A rush order's payment deadline (migrations/0083): the date full payment must be received by to keep the rush
// date, and plainly that without it the date can't be guaranteed. Null when there's no pay-by date, or nothing is
// left to pay (a rush fee still to follow is still to pay). {html, text}.
function rushPayByNotice_(order) {
  if (!order || !order.rushRequested || !order.rushPayBy || order.payOnDelivery) return null;   // (pay on delivery: the work doesn't wait for the money)
  if (order.balanceDue != null && !(Number(order.balanceDue) > 0) && !order.rushFeePending) return null;
  const pay = longDate_(order.rushPayBy), need = order.dueDate ? longDate_(order.dueDate) : "";
  const lead = need ? `This is a rush order with a rush delivery date of ${need}.` : "This is a rush order.";
  const ask = `To keep ${need ? "that date" : "the rush"}, we must receive full payment by ${pay}` +
    (order.rushFeePending ? " — including the rush fee, which we'll send you separately." : ".") + " A mailed check has to arrive by then.";
  const warn = `If we have not received full payment by ${pay}, we cannot guarantee the rush delivery date${need ? " of " + need : ""}.`;
  return {
    html: `<div style="background:#fff7ed;border:2px solid #ea580c;border-radius:6px;padding:12px 16px;margin:16px 0;font-size:15px;line-height:1.45">
      <div style="font-size:16px;font-weight:bold;color:#9a3412;margin-bottom:4px">⚡ Rush order — full payment due by ${escHtml(pay)}</div>
      <div>${escHtml(lead)} ${escHtml(ask)}</div>
      <div style="margin-top:6px;font-weight:bold;color:#9a3412">${escHtml(warn)}</div>
    </div>`,
    text: `RUSH ORDER — FULL PAYMENT DUE BY ${pay.toUpperCase()}\n${lead} ${ask}\n${warn}\n`,
  };
}
// ---- What an order comes to, line by line — one model for the HTML email, the plain-text email and the PDF ----
// Prices are shown BEFORE tax and the sales tax is its own line above the Total, whichever way the shop
// prices: with tax included in the price (the default) each line's tax is backed out of it — the tax
// recorded on the line, or for an order not saved yet splitTaxInclusive (db.js, the one formula) at the
// order's rate — and the discount and rush fee are shown without the tax inside them; with tax added on
// top the line totals already are before tax. The Total is always what the customer pays (the order's
// effectiveTotal), and Subtotal + shipping + rush − discount + tax adds up to it to the cent.
// Only when a line's tax can't be known (an old caller that sends neither) are prices shown as charged,
// with "Includes sales tax" under the Total.
const rcCents_ = (v) => Math.round((Number(v) || 0) * 100);
const fmtCents_ = (c) => fmt$((Number(c) || 0) / 100);
function receiptLines_(order) {
  const items = (order.items || []).filter(it => !it.cancelDate);
  const exclusive = order.taxMode === "exclusive";
  const rateBps = Math.round((Number(order.taxRate) || 0) * 100);
  const lineTax = (it) => {
    if (it.tax != null && it.tax !== "" && !isNaN(Number(it.tax))) return rcCents_(it.tax);
    if (exclusive || order.taxExempt || !rateBps || it.taxable === false) return 0;
    return typeof splitTaxInclusive === "function" ? splitTaxInclusive(rcCents_(it.lineTotal), rateBps).taxCents : null;
  };
  const taxes = items.map(lineTax);
  const known = taxes.every(t => t != null);
  const beforeTax = exclusive || known;
  const lines = items.map((it, i) => {
    const qty = Math.max(1, Number(it.qty) || 1);
    const amountCents = rcCents_(it.lineTotal) - (!exclusive && known ? taxes[i] : 0);
    return { name: String(it.name || "") + ownGarmentsTag_(it), detail: lineDetail_(it), size: String(it.size || ""), qty, amountCents, unitCents: Math.round(amountCents / qty) };
  });
  const lineTaxCents = known ? taxes.reduce((t, x) => t + x, 0) : 0;
  const subtotalCents = lines.reduce((t, l) => t + l.amountCents, 0);
  const shippingCents = rcCents_(order.shippingCost);
  const rushOn = !!order.rushRequested, rushPending = !!(rushOn && order.rushFeePending);
  const rushCents = rushOn ? rcCents_(order.rushFee) : 0;
  const rushTaxCents = rushOn ? rcCents_(order.rushFeeTax) : 0;
  const discountCents = rcCents_(order.discountAmount);
  const discountTaxCents = order.discountTax != null && order.discountTax !== "" ? rcCents_(order.discountTax)
    : (!exclusive && known && order.salesTax != null ? Math.max(0, Math.min(discountCents, lineTaxCents + rushTaxCents - rcCents_(order.salesTax))) : 0);
  const taxCents = order.salesTax != null && order.salesTax !== "" ? rcCents_(order.salesTax) : Math.max(0, lineTaxCents - discountTaxCents + rushTaxCents);
  // Free shipping from a code (migrations/0120): shipping stays at its full price on the receipt and its own
  // line takes it off, so a customer sees what the code saved. orderAmounts already subtracts it from the total.
  const shipOffCents = shippingOffCents_(order, shippingCents);
  const rushShown = beforeTax && !exclusive ? rushCents - rushTaxCents : rushCents;
  const discountShown = beforeTax && !exclusive ? discountCents - discountTaxCents : discountCents;
  const tbd = !!(order.manualShipping || order.shippingPending);
  const totalCents = order.effectiveTotal != null && order.effectiveTotal !== "" ? rcCents_(order.effectiveTotal)
    : order.total != null && order.total !== "" ? rcCents_(order.total)
    : subtotalCents + shippingCents - shipOffCents + rushShown - discountShown + (beforeTax ? taxCents : 0);
  const rows = [{ label: "Subtotal", value: fmtCents_(subtotalCents) }];
  if (tbd) rows.push({ label: "Shipping", value: "TBD", muted: true });
  else if (shippingCents > 0) rows.push({ label: deliveryLabel_(order), value: fmtCents_(shippingCents) });
  else if (deliveryIsCustom_(order)) rows.push({ label: deliveryLabel_(order), value: "Free" });
  if (rushPending) rows.push({ label: "Rush fee", value: RUSH_FOLLOW_TEXT_, muted: true });
  else if (rushCents > 0) rows.push({ label: "Rush fee", value: fmtCents_(rushShown) });
  if (shipOffCents > 0) rows.push({ label: "Free shipping" + freeShipCodeNote_(order), value: "−" + fmtCents_(shipOffCents), green: true });
  if (discountCents > 0) {
    // One line per code when the order knows what each took off (discountCodes as { code, amount }); the one
    // combined line otherwise, which also names every code of a list of plain strings.
    const per = codeAmounts_(order);
    if (per.length > 1 && per.reduce((t, c) => t + c.cents, 0) === discountCents) {
      let left = discountShown;
      per.forEach((c, i) => {
        const share = i === per.length - 1 ? left : Math.min(left, beforeTax && !exclusive && discountCents ? Math.round(c.cents * discountShown / discountCents) : c.cents);
        left -= share;
        rows.push({ label: "Discount (" + c.code + ")", value: "−" + fmtCents_(share), green: true });
      });
    } else rows.push({ label: "Discount" + discountLabelNote_(order), value: "−" + fmtCents_(discountShown), green: true });
  }
  const taxLabel = "Sales tax" + (order.taxRate ? ` (${order.taxRate}%)` : "");
  if (order.taxExempt) rows.push({ label: "Sales tax", value: "Tax-exempt", muted: true });
  else if (beforeTax && taxCents > 0) rows.push({ label: taxLabel, value: fmtCents_(taxCents) });
  if (!tbd) rows.push({ label: "Total", value: fmtCents_(totalCents), strong: true, rule: true });
  const note = !beforeTax && !order.taxExempt && taxCents > 0 ? { label: "Includes " + taxLabel.toLowerCase(), value: fmtCents_(taxCents) } : null;
  if (note) rows.push({ ...note, muted: true, small: true });
  // A unit price that had to be rounded (2 for $47.17 → $23.59 each) is said so, so it doesn't look like a sum that's off.
  const roundedUnits = lines.some(l => l.unitCents * l.qty !== l.amountCents);
  return { lines, rows, totalCents, tbd, beforeTax, roundedUnits, // "Before tax" is only worth saying when there is tax on the order.
    note: [beforeTax && taxCents > 0 ? "Prices are shown before sales tax." : "", roundedUnits ? "Unit prices are rounded to the cent; the amounts are exact." : ""].filter(Boolean).join(" ") };
}
// " (SAVE10)" after "Discount": a discount code's own text (migrations/0115 — discountCode, the code of the order's live
// use) rather than its stored note "Code SAVE10", plus anything the owner added to the note since ("SAVE10; Balance
// waived"). Without a code, the manual discount's note as before; nothing when neither is set.
// What free-shipping codes took off shipping, in cents: shippingDiscountCents or shippingDiscount (dollars) on the
// order, never more than the shipping itself.
function shippingOffCents_(order, shippingCents) {
  const c = order.shippingDiscountCents != null && order.shippingDiscountCents !== "" ? Math.round(Number(order.shippingDiscountCents))
    : order.shippingDiscount != null && order.shippingDiscount !== "" ? rcCents_(order.shippingDiscount) : 0;
  return Math.max(0, Math.min(c || 0, shippingCents));
}
// The order's codes: `discountCodes` is a list of "SAVE10" or { code, amount, freeShipping }; `discountCode` the joined text.
// An order read by db.js also carries `discountCodeDetails` [{ code, freeShipping }] (phase 10), which says which of the
// plain names made shipping free.
function codeList_(order) {
  const details = Array.isArray(order.discountCodeDetails) ? order.discountCodeDetails.filter(d => d && typeof d === "object" && String(d.code || "").trim()) : [];
  let list = Array.isArray(order.discountCodes) ? order.discountCodes : String(order.discountCode || "").split(",");
  if (!list.some(c => String(c && typeof c === "object" ? c.code || "" : c || "").trim()) && details.length) list = details;
  const freeByCode = new Map(details.map(d => [String(d.code).trim().toUpperCase(), !!d.freeShipping]));
  return list.map(c => c && typeof c === "object" ? { code: String(c.code || "").trim(), amount: c.amount, freeShipping: !!c.freeShipping } : { code: String(c || "").trim() })
    .filter(c => c.code)
    .map(c => freeByCode.has(c.code.toUpperCase()) ? { ...c, freeShipping: !!c.freeShipping || freeByCode.get(c.code.toUpperCase()) } : c);
}
// " (code SHIPFREE)" after "Free shipping": the free-shipping code(s) by name, when the order says which; "" otherwise.
function freeShipCodeNote_(order) {
  const ship = codeList_(order).filter(c => c.freeShipping).map(c => c.code);
  return ship.length ? " (code" + (ship.length > 1 ? "s " : " ") + ship.join(", ") + ")" : "";
}
function codeNames_(order, shippingOnly) {
  const all = codeList_(order), ship = all.filter(c => c.freeShipping);
  // Which code gave free shipping is only known when the order's codes say so ({ code, freeShipping }); a list of
  // plain names would name codes that didn't, so the line then says just "Free shipping".
  return (shippingOnly ? ship : all).map(c => c.code).join(", ");
}
function codeAmounts_(order) {
  return codeList_(order).filter(c => c.amount != null && c.amount !== "").map(c => ({ code: c.code, cents: rcCents_(c.amount) }));
}
function discountLabelNote_(order) {
  const code = codeNames_(order).trim();
  const note = String(order.discountNote || "").trim();
  if (!code) return note ? " (" + note + ")" : "";
  const rest = note.replace(new RegExp("^Codes? " + code.replace(/[^A-Za-z0-9_, -]/g, "").replace(/[, ]+/g, "[,; ]+") + "(?![A-Za-z0-9_-])(;\\s*)?", "i"), "").trim();
  return " (" + code + (rest ? "; " + rest : "") + ")";
}
// Paid so far / balance due under the totals (the invoice and the payment-received email).
// A gift card is a payment (migrations/0120: an order_payments row with giftCardId, reference "Gift card ••1234"),
// so it is listed here as "Paid by gift card ••1234" and what other money came in stays as "Paid".
function giftCardPayments_(order) {
  const out = [];
  for (const p of order.payments || []) {
    if (!p || p.voidedAt || (p.kind && p.kind !== "payment")) continue;
    if (!(p.giftCardId != null || /^Gift card/i.test(String(p.reference || "")))) continue;
    const cents = rcCents_(p.amount);
    if (cents > 0) out.push({ cents, label: /^Gift card/i.test(String(p.reference || "")) ? String(p.reference).replace(/^Gift card/i, "gift card") : "gift card" });
  }
  return out;
}
// An order that sold a gift card online (its line has productId "__giftcard__"): the card is made and emailed to the
// recipient once the order is paid, so the receipt says where it goes. { recipientName, recipientEmail } from the
// line's config, "" when the order has no such line.
function giftCardOrderNote_(order) {
  const line = (order.items || []).find(it => it && !it.cancelDate && it.productId === "__giftcard__");
  if (!line) return null;
  let cfg = line.config;
  if (!cfg && line.configJson) { try { cfg = JSON.parse(line.configJson); } catch (e) { cfg = null; } }
  const g = (cfg && cfg.giftCard) || {};
  const who = String(g.recipientName || "").trim(), to = String(g.recipientEmail || "").trim();
  const paid = !!order.paid || Math.max(0, rcCents_(order.balanceDue)) <= 0;
  const text = paid
    ? `Your gift card is on its way to ${who || to || "the person you chose"}${who && to ? " (" + to + ")" : ""} by email. It never expires.`
    : `Once this is paid, your gift card is emailed to ${who || to || "the person you chose"}${who && to ? " (" + to + ")" : ""}. It never expires.`;
  return { text, html: `<p style="background:#f0fdf4;border:1px solid #86efac;border-radius:4px;padding:10px 14px;font-size:14px">${escHtml(text)}</p>` };
}
function paymentRows_(order) {
  const received = rcCents_(order.amountReceived), due = Math.max(0, rcCents_(order.balanceDue));
  if (!(received > 0)) return [];
  const cards = giftCardPayments_(order), cardTotal = Math.min(received, cards.reduce((t, c) => t + c.cents, 0));
  const rows = cards.map(c => ({ label: "Paid by " + c.label, value: "−" + fmtCents_(c.cents), green: true }));
  if (received - cardTotal > 0) rows.push({ label: "Paid", value: "−" + fmtCents_(received - cardTotal), green: true });
  const back = rcCents_(order.refundedAmount);   // refunds, and card payments a customer's bank took back
  if (back > 0) rows.push({ label: "Returned to you", value: fmtCents_(back) });
  rows.push({ label: "Balance due", value: fmtCents_(due), strong: true });
  return rows;
}
// The payment a "Payment received" email is about: the one just recorded (`payment`, or its id), else the latest that
// still counts (Resend). Never the order's total received or its checkout payment method, which say something else once
// an order was paid in parts, by gift card, or another way than chosen. null when no money came in (the order costs
// nothing). An order that carries no payment list (the sample) has only its total to go by.
const PAID_BY_ = { card: "card", venmo: "Venmo", zelle: "Zelle", check: "check", cash: "cash" };
function receiptPayment_(order, payment) {
  const live = (order.payments || []).filter(p => p && !p.voidedAt && (!p.kind || p.kind === "payment") && rcCents_(p.amount) > 0);
  const id = payment && typeof payment === "object" ? payment.id : payment;
  let p = id != null ? live.find(x => Number(x.id) === Number(id)) : null;
  if (!p) for (const x of live) if (!p || String(x.receivedAt || "") >= String(p.receivedAt || "")) p = x;
  if (!p) return !(order.payments || []).length && rcCents_(order.amountReceived) > 0 ? { cents: rcCents_(order.amountReceived), by: order.paymentMethod || "", at: "", only: true } : null;
  const gift = giftCardPayments_({ payments: [p] })[0];
  return { cents: rcCents_(p.amount), by: gift ? gift.label : PAID_BY_[p.method] || "", at: p.receivedAt || "", only: live.length === 1 };
}
function itemsTableHtml_(r) {
  const td = "padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top";
  return `<table style="width:100%;border-collapse:collapse;font-size:14px">
    <thead><tr style="background:#f5f5f5">
      <th style="padding:6px 8px;text-align:left">Item</th>
      <th style="padding:6px 8px;text-align:center">Size</th>
      <th style="padding:6px 8px;text-align:center">Qty</th>
      <th style="padding:6px 8px;text-align:right">Unit price</th>
      <th style="padding:6px 8px;text-align:right">Amount</th>
    </tr></thead>
    <tbody>${r.lines.map(l => `<tr>
      <td style="${td}">${escHtml(l.name)}${l.detail ? `<div style="font-size:12px;color:#666">${escHtml(l.detail)}</div>` : ""}</td>
      <td style="${td};text-align:center">${escHtml(l.size || "One Size")}</td>
      <td style="${td};text-align:center">${l.qty}</td>
      <td style="${td};text-align:right">${fmtCents_(l.unitCents)}</td>
      <td style="${td};text-align:right">${fmtCents_(l.amountCents)}</td></tr>`).join("")}</tbody>
  </table>${r.note ? `<p style="font-size:12px;color:#666;margin:4px 0 0">${escHtml(r.note)}</p>` : ""}`;
}
function totalsHtml_(rows) {
  return `<table style="width:100%;font-size:14px;margin-top:8px">${rows.map(x => {
    const st = (x.rule ? "border-top:1px solid #ddd;padding-top:4px;" : "") + (x.muted ? "color:#666;" : "") + (x.green ? "color:#166534;" : "") + (x.small ? "font-size:13px;" : "");
    const v = (t) => x.strong ? `<strong>${t}</strong>` : t;
    return `<tr><td style="${st}">${v(escHtml(x.label))}</td><td style="text-align:right;${st}">${v(escHtml(x.value))}</td></tr>`;
  }).join("")}</table>`;
}
function itemsText_(r) {
  return r.lines.map(l => `  ${l.qty} × ${l.name}${l.size ? " (" + l.size + ")" : ""}${l.detail ? " — " + l.detail : ""}  ${fmtCents_(l.unitCents)} each  ${fmtCents_(l.amountCents)}`).join("\n") +
    (r.note ? "\n  (" + r.note.replace(/\.$/, "") + ")" : "");
}
function totalsText_(r, rows) {
  return rows.map(x => x.label === "Shipping" && x.value === "TBD"
    ? "Shipping: TBD — a follow-up email will include the shipping cost, total, and payment options."
    : `${x.label}: ${x.value}`).join("\n");
}
// The shapes the other emails (invoice, shipped) and the invoice page / document use.
function itemsTable(items, order) { return itemsTableHtml_(receiptLines_({ ...(order || {}), items })); }
function receiptTotalsHtml_(order) { return totalsHtml_(receiptLines_(order).rows); }
function receiptTotalsText_(order) { const r = receiptLines_(order); return totalsText_(r, r.rows); }

// ---- Who you are, at the bottom of every customer email and on the PDF ----------------------------------
// From the Business profile: name (and legal name), mailing address, phone, contact email, website, the
// footer line. A field left blank is left out. A website not set is the site itself (not on the desktop).
async function businessProfile_(env) {
  try { return (typeof getBusinessProfile === "function" ? await getBusinessProfile(env && env.DB) : null) || {}; } catch (e) { return {}; }
}
function businessLines_(p, env) {
  const site = p.website || (!isDesktop_(env) && siteRoot_(env) !== "example.com" ? "https://" + siteRoot_(env) : "");
  return {
    name: p.name || "Our shop", legal: p.legalName && p.legalName !== p.name ? p.legalName : "",
    details: [p.mailingAddress, p.phone, p.supportEmail, site.replace(/^https?:\/\//, "")].filter(x => String(x || "").trim()),
    site, footer: p.footer || "",
  };
}
function businessBlock_(p, env) {
  const b = businessLines_(p, env);
  const html = `<hr style="border:none;border-top:1px solid #ddd;margin:20px 0 10px"/>
    <div style="font-size:12px;color:#666;line-height:1.5">
      <strong style="color:#333">${escHtml(b.name)}</strong>${b.legal ? ` · ${escHtml(b.legal)}` : ""}<br>
      ${b.details.map(d => escHtml(d).replace(/\s*\r?\n\s*/g, ", ")).join(" · ")}${b.footer ? `<br>${escHtml(b.footer)}` : ""}
    </div>`;
  const text = [b.name + (b.legal ? " · " + b.legal : ""), ...b.details, b.footer].filter(Boolean).join("\n");
  return { html, text };
}

// ---- How to pay -------------------------------------------------------------------------------------------
// The method the customer chose first, with everything they need (a check: who it's payable to, where to
// mail it, the order number on the memo line), then the other ways the shop takes, then the shop's own note.
// Only ways switched on — site-wide (Global settings) and for the shop — and set up in the Business profile
// (a Venmo name, a Zelle address, a mailing address) are listed. `payUrl`: a page where the order can be
// paid by card (the invoice page).
const PAY_METHODS_ = ["check", "venmo", "zelle", "card"];
const methodKey_ = (m) => { const s = String(m || "").toLowerCase(); return PAY_METHODS_.find(k => s.includes(k)) || ""; };
async function paymentsAllowed_(env, order) {
  let g = null, o = null;
  try { if (typeof getGlobalSettings === "function") g = (await getGlobalSettings(env && env.DB)).enabledPayments; } catch (e) { g = null; }
  try { if (typeof getOrgById === "function" && order && order.orgId) { const org = order.shop || await getOrgById(env.DB, order.orgId); o = org && org.enabledPayments; } } catch (e) { o = null; }
  return (k) => (!g || g[k] !== false) && (!o || o[k] !== false);
}
// ---- Net 30 terms (migrations/0121) --------------------------------------------------------------------------
// An order on Net 30, as the customer is told it: the days (the order's own, else Global settings → Net 30 terms'
// default, else 30), the PO, and the due date db.js worked out when the order was read (`termsDueDate`, "" while
// it isn't known yet — a "completed" start before the order is shipped or picked up). Null for any other order.
//   label  "Net 30 · PO 1001 · Due Dec 31, 2026"   (what the invoice, the PDF and the emails show after "Terms:")
//   ask    "Payment is due within 30 days of the invoice (PO 1001)." — or, with no PO yet, that plus a request for it.
const NET30_STARTS_ = { invoice: "of the invoice", order: "of the order date", completed: "of when your order ships or is picked up" };
// "PO 1001" — a PO number that already starts with "PO" ("PO-1001") is shown as it is.
const poLabel_ = (po) => /^p\.?o\b/i.test(String(po || "").trim()) ? String(po).trim() : "PO " + String(po || "").trim();
const isDay_ = (s) => isRealDay(String(s || ""));
// "Dec 31, 2026" from YYYY-MM-DD (a calendar day — no time zone shift).
function shortDate_(day) {
  const d = new Date(String(day) + "T12:00:00Z");
  return isNaN(d) ? String(day || "") : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}
const termsAddDays_ = (day, n) => { const d = new Date(String(day) + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
async function termsSettings_(env) {
  try { if (typeof getTerms === "function") { const t = await getTerms(env && env.DB); if (t && typeof t === "object") return t; } } catch (e) { /* the default */ }
  return { defaultDays: 30, startsAt: "invoice" };
}
async function net30Terms_(env, order, { inEmail = true } = {}) {
  if (!order || !Number(order.net30)) return null;
  const t = await termsSettings_(env);
  const days = Number(order.termsDays) || Number(t.defaultDays) || 30;
  const startsAt = NET30_STARTS_[t.startsAt] ? t.startsAt : "invoice";
  const po = String(order.poNumber || "").trim();
  const dueDay = isDay_(order.termsDueDate) ? String(order.termsDueDate) : "";
  const due = dueDay ? shortDate_(dueDay) : "";
  const label = [`Net ${days}`, po ? poLabel_(po) : "", due ? "Due " + due : ""].filter(Boolean).join(" · ");
  const within = `Payment is due within ${days} days ${NET30_STARTS_[startsAt]}`;
  const ask = po ? `${within} (${poLabel_(po)}).`
    : `${within}. Please send your PO number${inEmail ? " — reply to this email" : ""}.`;
  return { days, startsAt, po, dueDay, due, label, ask, accepted: !!(po && order.poAcceptedAt) };
}
// The order as it reads on the invoice being sent now: with the days starting at the invoice (the default) and no
// invoice sent before, the due date counts from today — the send is about to record today as invoicedAt (db.js
// markInvoiced_), while the order read before it still counts from the order date.
async function invoicingOrder_(env, order) {
  if (!order || !Number(order.net30) || order.invoicedAt) return order;
  const t = await termsSettings_(env);
  if ((t.startsAt || "invoice") !== "invoice") return order;
  const days = Number(order.termsDays) || Number(t.defaultDays) || 30;
  const tz = await timeZone_(env);
  let today = "";
  try { today = new Date().toLocaleDateString("en-CA", { timeZone: tz }); } catch (e) { today = new Date().toISOString().slice(0, 10); }
  return isDay_(today) ? { ...order, termsDueDate: termsAddDays_(today, days) } : order;
}

async function howToPay_(env, order, { inEmail = true, payUrl = "", profile = null } = {}) {
  const p = profile || await businessProfile_(env);
  const terms = await net30Terms_(env, order, { inEmail });
  const allowed = await paymentsAllowed_(env, order);
  const due = Number(order.balanceDue != null ? order.balanceDue : order.effectiveTotal != null ? order.effectiveTotal : order.total) || 0;
  const amt = due > 0 ? fmt$(due) : "the amount due";
  const payee = p.legalName || p.name || "us";
  const chosen = methodKey_(order.paymentMethod);
  const memo = `Please write order number ${order.orderId} on the memo line.`;
  const way = {
    check: () => p.mailingAddress
      ? { title: "Check", text: `Make a check for ${amt} payable to “${payee}” and mail it to ${String(p.mailingAddress).replace(/\s*\n\s*/g, ", ")}. ${memo}` }
      : chosen === "check" ? { title: "Check", text: `Make a check for ${amt} payable to “${payee}”. ${memo} We'll send you the address to mail it to.` } : null,
    venmo: () => p.venmo ? { title: "Venmo", text: `Send ${amt} to @${p.venmo} on Venmo, with order ${order.orderId} in the note.`,
      href: `https://venmo.com/u/${encodeURIComponent(p.venmo)}?txn=pay&amount=${due.toFixed(2)}&note=${encodeURIComponent("Order " + order.orderId)}`, link: "Pay with Venmo" } : null,
    zelle: () => p.zelle ? { title: "Zelle", text: `Send ${amt} by Zelle to ${p.zelle}, with order ${order.orderId} in the memo.` } : null,
    card: () => payUrl ? { title: "Card", text: `Pay ${amt} by card online.`, href: payUrl, link: "Pay by card" }
      : chosen === "card" ? { title: "Card", text: inEmail ? "If your card payment didn't go through, reply to this email and we'll send you a link to pay." : "Contact us for a link to pay by card." } : null,
  };
  const first = chosen && allowed(chosen) ? way[chosen]() : (chosen ? way[chosen]() : null);
  const others = PAY_METHODS_.filter(k => k !== chosen && allowed(k)).map(k => way[k]()).filter(Boolean);
  const close = inEmail ? "Questions? Reply to this email." : p.supportEmail ? `Questions? Email ${p.supportEmail}.` : "";
  const lineHtml = (w) => `<strong>${escHtml(w.title)}:</strong> ${escHtml(w.text)}${w.href ? ` <a href="${escHtml(w.href)}">${escHtml(w.link)} &rarr;</a>` : ""}`;
  const html = `<div style="margin:20px 0;padding:12px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:14px;line-height:1.5">
      <div style="font-size:16px;font-weight:bold;margin-bottom:6px">How to pay${due > 0 ? " " + escHtml(fmt$(due)) : ""}</div>
      ${terms ? `<div style="margin-bottom:8px"><strong>Terms:</strong> ${escHtml(terms.label)}<br>${escHtml(terms.ask)}</div>` : ""}
      ${first ? `<div style="margin-bottom:8px">${lineHtml(first)}</div>` : ""}
      ${others.length ? `<div style="color:#555;margin:6px 0 2px">${first ? "Other ways to pay:" : "Ways to pay:"}</div><ul style="margin:0;padding-left:20px">${others.map(w => `<li>${lineHtml(w)}</li>`).join("")}</ul>` : ""}
      ${p.paymentNote ? `<div style="margin-top:8px">${escHtml(p.paymentNote)}</div>` : ""}
      ${close ? `<div style="margin-top:8px;font-size:13px;color:#555">${escHtml(close)}</div>` : ""}
    </div>`;
  const textLines = [`How to pay${due > 0 ? " " + fmt$(due) : ""}:`];
  if (terms) textLines.push(`  Terms: ${terms.label}`, `  ${terms.ask}`);
  if (first) textLines.push(`  ${first.title}: ${first.text}${first.href ? "\n    " + first.href : ""}`);
  if (others.length) { textLines.push(first ? "Other ways to pay:" : "Ways to pay:"); for (const w of others) textLines.push(`  ${w.title}: ${w.text}${w.href ? "\n    " + w.href : ""}`); }
  if (p.paymentNote) textLines.push(p.paymentNote);
  if (close) textLines.push(close);
  return { html, text: textLines.join("\n"), first, others, note: p.paymentNote || "", close, terms, any: !!(terms || first || others.length) };
}

// ---- The PDF of an order: an invoice while something is owed, a receipt once it's paid -------------------
// Drawn with pdf.js (no browser — works on the free plan). Returned as an email attachment
// { filename, contentType, contentBase64 }. Null when PDFs are switched off (Global settings → Customer
// emails) or can't be made here; a failure is logged and the email goes without it.
async function orderPdfAttachment_(env, order, opts = {}) {
  try {
    if (typeof pdfDocument !== "function") return null;
    if (!opts.force && typeof getEmailSettings === "function") {
      try { if ((await getEmailSettings(env && env.DB)).attachPdf === false) return null; } catch (e) { /* default: on */ }
    }
    const doc = await orderPdf(env, order, opts);
    return { filename: doc.filename, contentType: "application/pdf", contentBase64: pdfBase64(doc.bytes) };
  } catch (e) {
    console.error("Couldn't make the PDF for order", order && order.orderId, e);
    return null;
  }
}
// For the admin's Download PDF and the sample PDF: { filename, contentBase64 }.
export async function orderPdfFile(env, order, opts = {}) {
  const doc = await orderPdf(env, order, opts);
  return { filename: doc.filename, contentBase64: pdfBase64(doc.bytes) };
}
// { filename, bytes } — `kind` "invoice" | "receipt" (default: receipt when nothing is owed).
const NET30_HELD_NOTE_ = "Net 30 terms are for approved accounts, so we confirm them before we start. Your request is pending. If you receive a confirmation link, use it to verify your order. Otherwise, we'll be in touch about billing.";
export async function orderPdf(env, order, { kind = "", orgName = "", message = "", payUrl = "" } = {}) {
  const p = await businessProfile_(env);
  let country = "US";
  try { if (typeof getLocaleSettings === "function") country = ((await getLocaleSettings(env && env.DB)) || {}).country || "US"; } catch (e) { country = "US"; }
  const tz = await timeZone_(env);
  const day = (d) => { const t = new Date(d || Date.now()); return isNaN(t) ? "" : t.toLocaleDateString("en-US", { timeZone: tz, month: "long", day: "numeric", year: "numeric" }); };
  const r = receiptLines_(order);
  const due = Math.max(0, Number(order.balanceDue != null ? order.balanceDue : r.totalCents / 100) || 0);
  const isReceipt = kind ? kind === "receipt" : !(due > 0);
  const title = (isReceipt ? "RECEIPT" : "INVOICE") + (country === "GB" ? " (USD)" : "");
  const b = businessLines_(p, env);
  // Net 30 asked for at checkout and held until it is confirmed (migrations/0128): nothing to pay yet, so no balance due
  // and no ways to pay — the order emails say the same (buildOrderReceivedEmail's heldNote).
  const held = !isReceipt && due > 0 && !!order.net30HeldAt && !Number(order.net30);
  const pay = !isReceipt && due > 0 && !held ? await howToPay_(env, order, { inEmail: false, payUrl, profile: p }) : null;
  // Net 30 (migrations/0121): "Terms  Net 30 · PO 1001 · Due Dec 31, 2026" with the details while money is owed.
  const terms = due > 0 ? (pay && pay.terms) || await net30Terms_(env, order, { inEmail: false }) : null;
  const doc = pdfDocument({ pageSize: country === "US" ? "Letter" : "A4", title: `${isReceipt ? "Receipt" : "Invoice"} ${order.orderId}` });
  const M = 50, W = doc.width, R = W - M, BLUE = "#1f5f8b", GREY = "#5a6573";
  let y = 60;
  const ensure = (h, header) => { if (y + h > doc.height - 70) { doc.newPage(); y = 60; if (header) header(); } };
  // Header: who you are (left), INVOICE / RECEIPT and its details (right).
  const meta = [[isReceipt ? "Receipt no." : "Invoice no.", order.orderId], ["Date", day()], ...(order.placedAt ? [["Order date", day(order.placedAt)]] : []),
    ...(orgName ? [["Shop", orgName]] : []), ...(order.paymentMethod ? [["Payment", String(order.paymentMethod)]] : []),
    ...(terms ? [["Terms", terms.label]] : [])];
  // The details' values are as wide as the widest one (up to 200pt; longer ones wrap), with their labels
  // just left of them — a long order number or shop name used to run over its label.
  const valueW = Math.min(200, Math.max(110, ...meta.map(([, v]) => pdfTextWidth(String(v), 10))));
  const labelR = R - valueW - 10, labelW = Math.max(...meta.map(([k]) => pdfTextWidth(k, 10)));
  const leftW = Math.max(150, Math.min(270, labelR - labelW - 16 - M));
  doc.text(M, y, b.name, { size: 17, bold: true });
  let ly = y + 16;
  if (b.legal) for (const l of pdfWrap(b.legal, leftW, 10)) { doc.text(M, ly, l, { size: 10, color: GREY }); ly += 13; }
  for (const d of b.details) for (const l of pdfWrap(d, leftW, 10)) { doc.text(M, ly, l, { size: 10 }); ly += 13; }
  doc.text(R, y + 4, title, { size: 24, bold: true, color: BLUE, align: "right" });
  let my = y + 24;
  for (const [k, v] of meta) {
    doc.text(labelR, my, k, { size: 10, color: GREY, align: "right" });
    for (const l of pdfWrap(String(v), valueW, 10)) { doc.text(R, my, l, { size: 10, align: "right" }); my += 13; }
  }
  y = Math.max(ly, my) + 8;
  doc.line(M, y, R, y, { color: BLUE, width: 2 });
  y += 22;
  // Bill to / Ship to.
  const name = String(order.customerName || "").trim();
  const bill = [name && name !== "Local Sale" ? name : "", String(order.contact || "").includes("@") ? order.contact : ""].filter(Boolean);
  const a = order.shippingAddress && order.shippingAddress.line1 ? order.shippingAddress : null;
  const ship = a ? (a.country === "GB" ? [a.name, a.line1, a.line2, a.city, a.state, a.zip, "United Kingdom"] : [a.name, a.line1, a.line2, [a.city, a.state].filter(Boolean).join(", ") + (a.zip ? " " + a.zip : "")]).filter(s => String(s || "").trim()) : [];
  if (bill.length || ship.length) {
    let by = y;
    if (bill.length) { doc.text(M, by, "BILL TO", { size: 9, bold: true, color: GREY }); by += 13; for (const s of bill) for (const l of pdfWrap(s, 240, 10)) { doc.text(M, by, l, { size: 10 }); by += 13; } }
    let sy = y;
    if (ship.length) { doc.text(M + 260, sy, "SHIP TO", { size: 9, bold: true, color: GREY }); sy += 13; for (const s of ship) for (const l of pdfWrap(s, R - M - 260, 10)) { doc.text(M + 260, sy, l, { size: 10 }); sy += 13; } }
    y = Math.max(by, sy) + 12;
  }
  // The items: Item · Size · Qty · Unit price · Amount.
  const cx = { size: R - 190, qty: R - 140, unit: R - 75, amount: R };
  const header = () => {
    doc.rect(M, y - 12, R - M, 18, { fill: "#eef2f6" });
    doc.text(M + 6, y, "Item", { size: 9, bold: true }); doc.text(cx.size, y, "Size", { size: 9, bold: true, align: "center" });
    doc.text(cx.qty, y, "Qty", { size: 9, bold: true, align: "center" }); doc.text(cx.unit, y, "Unit price", { size: 9, bold: true, align: "right" });
    doc.text(cx.amount - 4, y, "Amount", { size: 9, bold: true, align: "right" });
    y += 18;
  };
  header();
  for (const l of r.lines) {
    const nameLines = pdfWrap(l.name, cx.size - M - 40, 10), detailLines = l.detail ? pdfWrap(l.detail, cx.size - M - 40, 8.5) : [];
    ensure(nameLines.length * 12 + detailLines.length * 10 + 8, header);
    const top = y;
    nameLines.forEach((t, i) => doc.text(M + 6, top + i * 12, t, { size: 10 }));
    detailLines.forEach((t, i) => doc.text(M + 6, top + nameLines.length * 12 + i * 10, t, { size: 8.5, color: GREY }));
    doc.text(cx.size, top, l.size || "One Size", { size: 10, align: "center" });
    doc.text(cx.qty, top, String(l.qty), { size: 10, align: "center" });
    doc.text(cx.unit, top, fmtCents_(l.unitCents), { size: 10, align: "right" });
    doc.text(cx.amount - 4, top, fmtCents_(l.amountCents), { size: 10, align: "right" });
    y = top + nameLines.length * 12 + detailLines.length * 10 + 4;
    doc.line(M, y, R, y, { color: "#e1ddd3", width: 0.5 });
    y += 14;
  }
  if (r.note) { for (const ln of pdfWrap(r.note, R - M - 12, 8.5)) { doc.text(M + 6, y - 4, ln, { size: 8.5, color: GREY }); y += 11; } }
  // The money lines, then paid / balance due.
  const rows = [...r.rows, ...paymentRows_(order)];
  ensure(rows.length * 15 + 40);
  for (const x of rows) {
    if (x.rule) { doc.line(R - 230, y - 10, R, y - 10, { color: "#999999", width: 0.75 }); y += 2; }
    const opt = { size: x.small ? 9 : 10.5, bold: !!x.strong, color: x.muted ? GREY : x.green ? "#166534" : "" };
    doc.text(R - 230, y, x.label, opt); doc.text(R - 4, y, x.value, { ...opt, align: "right" });
    y += x.strong ? 18 : 15;
  }
  y += 6;
  const gcNote = giftCardOrderNote_(order);
  if (gcNote) { for (const l of pdfWrap(gcNote.text, R - M, 10)) { ensure(14); doc.text(M, y, l, { size: 10 }); y += 13; } y += 8; }
  if (isReceipt) {
    ensure(34);
    doc.rect(M, y, R - M, 26, { stroke: "#15803d", width: 1.5 });
    doc.text(W / 2, y + 17, due > 0 ? `Payment received — balance due ${fmt$(due)}` : allReturned_(order) ? "Payment returned — nothing due" : "Paid in full — thank you", { size: 12, bold: true, color: "#15803d", align: "center" });
    y += 42;
  } else if (held && !r.tbd) {
    ensure(34);
    doc.rect(M, y, R - M, 26, { stroke: BLUE, width: 1.5 });
    doc.text(W / 2, y + 17, "Net 30 to be confirmed — nothing to pay yet", { size: 12, bold: true, align: "center" });
    y += 42;
    for (const l of pdfWrap(NET30_HELD_NOTE_, R - M, 10)) { ensure(14); doc.text(M, y, l, { size: 10 }); y += 13; }
    y += 8;
  } else if (due > 0 && !r.tbd) {
    ensure(34);
    doc.rect(M, y, R - M, 26, { stroke: BLUE, width: 1.5 });
    doc.text(M + 12, y + 17, "Balance due", { size: 12, bold: true }); doc.text(R - 12, y + 17, fmt$(due), { size: 12, bold: true, align: "right" });
    y += 42;
  }
  if (message) { for (const l of pdfWrap(message, R - M, 10)) { ensure(14); doc.text(M, y, l, { size: 10 }); y += 13; } y += 8; }
  if (pay && pay.any) {
    ensure(40);
    doc.text(M, y, `How to pay${due > 0 ? " " + fmt$(due) : ""}`, { size: 12, bold: true }); y += 16;
    const put = (t, opt = {}) => { for (const l of pdfWrap(t, R - M - 12, 10, opt.bold)) { ensure(14); doc.text(M + (opt.indent || 0), y, l, { size: 10, ...opt }); y += 13; } };
    if (pay.terms) { put(`Terms: ${pay.terms.label}`, { bold: true }); put(pay.terms.ask); y += 3; }
    if (pay.first) put(`${pay.first.title}: ${pay.first.text}${pay.first.href && pay.first.title === "Venmo" ? " " + pay.first.href : ""}`);
    if (pay.others.length) { y += 3; put(pay.first ? "Other ways to pay:" : "Ways to pay:", { color: GREY }); for (const w of pay.others) put(`• ${w.title}: ${w.text}`, { indent: 8 }); }
    if (pay.note) { y += 3; put(pay.note); }
    if (pay.close) { y += 3; put(pay.close, { color: GREY }); }
  }
  // Footer on the last page.
  const foot = [b.footer, [b.name, ...b.details].join(" · ")].filter(Boolean);
  let fy = doc.height - 40 - (foot.length - 1) * 11;
  doc.line(M, fy - 14, R, fy - 14, { color: "#e1ddd3", width: 0.5 });
  for (const f of foot) for (const l of pdfWrap(f, R - M, 8.5)) { doc.text(W / 2, fy, l, { size: 8.5, color: GREY, align: "center" }); fy += 11; }
  return { filename: `${isReceipt ? "Receipt" : "Invoice"} ${order.orderId}.pdf`, bytes: doc.bytes() };
}

// ---- The two emails every order gets -------------------------------------------------------------------
// Each says the same thing in its subject and its heading, so the customer can tell them apart in the inbox:
//   "Order received — ORD-1 · $54.06 due"   when the order is placed (or "… · paid" / no amount while
//                                             the shipping cost is still to come)
//   "Payment received — ORD-1 · paid in full" when the payment is recorded (Mark as paid, or Resend on a
//                                             paid order) — "· $12.00 still due" if part was paid.
// The items are priced before tax with the tax above the Total (receiptLines_); what's owed comes with how
// to pay it (howToPay_); every email ends with who you are (businessBlock_). A PDF of the invoice / receipt
// is attached unless that's switched off (Global settings → Customer emails).
// build…Email returns the message without sending it — Global settings' preview shows exactly that.
function orderReceivedSubject_(order) {
  const r = receiptLines_(order), due = order.balanceDue != null ? rcCents_(order.balanceDue) : r.totalCents;
  if (r.tbd) return `Order received — ${order.orderId}`;
  if (due > 0 && Number(order.net30)) return `Order received — ${order.orderId} · Net 30, nothing to pay now`;
  return due > 0 ? `Order received — ${order.orderId} · ${fmtCents_(due)} due` : `Order received and paid — ${order.orderId}`;
}
export async function buildOrderReceivedEmail(env, order, { pdf = true } = {}) {
  const subject = orderReceivedSubject_(order);
  const p = await businessProfile_(env);
  const rushNotice = rushPayByNotice_(order);
  // The shop's set delivery date the customer picked (migrations/0131): "Your order is planned for the meeting on …".
  const deliveryNote = /^\d{4}-\d{2}-\d{2}$/.test(String(order.deliveryDate || "")) ? (() => {
    const day = new Date(order.deliveryDate + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
    const t = `Your order is planned for the ${String(order.deliveryLabel || "delivery day")} on ${day}.`;
    return { text: t, html: `<p style="margin:12px 0">${escHtml(t)}</p>` };
  })() : null;
  const r = receiptLines_(order);
  const due = order.balanceDue != null ? Number(order.balanceDue) || 0 : r.totalCents / 100;
  // Net 30 (migrations/0121): nothing to pay now — the terms and the PO instead of how to pay; the invoice comes later.
  const terms = !r.tbd && due > 0 ? await net30Terms_(env, order) : null;
  // Net 30 asked for at checkout and held until it is confirmed (migrations/0128): nothing to pay now either, and no
  // ways to pay listed — the order waits for the confirmation, and says so.
  const held = !terms && !!order.net30HeldAt && due > 0;
  const pay = !r.tbd && due > 0 && !terms && !held ? await howToPay_(env, order, { profile: p }) : null;
  const heldNote = held ? NET30_HELD_NOTE_ : "";
  const attachment = pdf && !r.tbd ? await orderPdfAttachment_(env, order, { kind: due > 0 ? "invoice" : "receipt" }) : null;
  const biz = businessBlock_(p, env);
  const termsNext = !terms ? "" : !terms.po ? "Please send us your PO number (reply to this email) — we'll start on your order once we have it."
    : terms.accepted ? `Your ${poLabel_(terms.po)} is on file — we'll start on your order.` : `We'll confirm your ${poLabel_(terms.po)} and then start on your order.`;
  const termsLead = terms ? `No payment is needed now: we'll send you an invoice, and payment is due within ${terms.days} days ${NET30_STARTS_[terms.startsAt]}.` : "";
  const termsHtml = terms ? `<div style="margin:20px 0;padding:12px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:14px;line-height:1.5">
      <div style="font-size:16px;font-weight:bold;margin-bottom:6px">Terms: ${escHtml(terms.label)}</div>
      <div>${escHtml(termsNext)}</div></div>` : "";
  const termsText = terms ? `Terms: ${terms.label}\n${termsNext}` : "";
  const manualShippingNote = r.tbd
    ? `<p style="background:#fef9c3;border:1px solid #fde047;border-radius:4px;padding:10px 14px;font-size:14px;margin-top:12px;">
        <strong>Shipping quote pending:</strong> Your order requires a custom shipping quote.
        We'll follow up with a separate email that includes the shipping cost, updated total, and payment options.
       </p>`
    : "";
  const paidNow = due <= 0 && !r.tbd;
  // Pay on delivery (migrations/0105): the work doesn't wait for the money.
  const starts = paidNow ? " and your payment" : terms || held || !(due > 0) || r.tbd ? "" : order.payOnDelivery ? " and will start on it" : " and will start on it once it's paid";
  const podNote = order.payOnDelivery && !paidNow && !terms && !held ? ` You pay when ${order.pickup ? "you pick it up" : "it's delivered"}.` : "";
  const gcNote = giftCardOrderNote_(order);
  const attachedLine = paidNow ? " Your receipt is attached as a PDF." : terms || held ? " A copy of your order is attached as a PDF." : " Your invoice is attached as a PDF.";
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Order received${paidNow ? " — paid" : ""}</h2>
    <p>Hi ${escHtml(order.customerName)}, thank you — we received your order${starts}.${podNote}${terms ? " " + escHtml(termsLead) : ""}${attachment ? attachedLine : ""}</p>
    ${rushNotice ? rushNotice.html : ""}
    ${deliveryNote ? deliveryNote.html : ""}
    <p><strong>Order number:</strong> ${escHtml(order.orderId)}${order.paymentMethod ? ` &nbsp;·&nbsp; <strong>Payment:</strong> ${escHtml(order.paymentMethod)}` : ""}</p>
    ${itemsTableHtml_(r)}
    ${totalsHtml_(r.rows)}
    ${manualShippingNote}
    ${gcNote ? gcNote.html : ""}
    ${termsHtml}
    ${heldNote ? `<p style="margin:20px 0;padding:12px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:14px;line-height:1.5">${escHtml(heldNote)}</p>` : ""}
    ${pay && pay.any ? pay.html : ""}
    ${biz.html}
  </div>`;
  const text = `Order received${paidNow ? " — paid" : ""} — ${order.orderId}\n\nHi ${order.customerName},\nThank you — we received your order${starts}.${podNote}${terms ? " " + termsLead : ""}${attachment ? attachedLine : ""}\n${rushNotice ? "\n" + rushNotice.text + "\n" : ""}${deliveryNote ? "\n" + deliveryNote.text + "\n" : ""}` +
    `\nOrder number: ${order.orderId}${order.paymentMethod ? "\nPayment: " + order.paymentMethod : ""}\n\n${itemsText_(r)}\n\n${totalsText_(r, r.rows)}\n` +
    (gcNote ? "\n" + gcNote.text + "\n" : "") + (termsText ? "\n" + termsText + "\n" : "") + (heldNote ? "\n" + heldNote + "\n" : "") + (pay && pay.any ? "\n" + pay.text + "\n" : "") + `\n${biz.text}`;
  return { to: order.contact, subject, html, text, ...(attachment ? { attachments: [attachment] } : {}) };
}
export async function sendOrderReceivedEmail(env, order) {
  return send_(env, await buildOrderReceivedEmail(env, order));
}

// The install's one time zone — Global settings → Region, else the TIMEZONE variable, else UTC
// (resolveTimeZone in db.js). Every date and time an email prints is in it.
async function timeZone_(env) {
  try { return await resolveTimeZone(env); } catch (e) { return "UTC"; }
}

// The "nothing new" note the SCHEDULED roll-up sends on a quiet morning — an email goes out every
// day so that silence can't mean "it didn't run". Short on purpose: when it checked, since when
// nothing is new, and what is still being watched (packages on the way, labels not yet picked up,
// blanks on order). Lists no orders and moves no progress markers.
// "Machine 1: Oil the rotary hook (5.2 h of run time since it was last done)" — machine maintenance that's due
// (migrations/0071), for the roll-up and the quiet-morning email.
function maintenanceText_(tasks) {
  return (tasks || []).map(t => {
    const parts = [];
    if (t.everySeconds) parts.push(`${Math.round((Number(t.usedSeconds) || 0) / 360) / 10} h of run time`);
    if (t.everyStitches) parts.push(`${(Number(t.usedStitches) || 0).toLocaleString("en-US")} stitches`);
    return `${t.machineName || "Machine"}: ${t.name}${parts.length ? ` (${parts.join(", ")} since it was last done)` : ""}`;
  });
}

// Recurring expenses recorded automatically (migrations/0085): "Nov 5 · Design software — $29.99 (Monthly, Business card)".
function recurringText_(list) {
  return (list || []).map(x => {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(x.date || "")) ? new Date(x.date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : String(x.date || "");
    return `${d} · ${x.description} — $${Number(x.amount || 0).toFixed(2)} (${[x.frequency, x.paidFrom].filter(Boolean).join(", ")})`;
  });
}

// Shipments the tracking check stopped looking up 90 days on (db.js getUnconfirmedShipments: {count, orders}),
// for the roll-up and the quiet-morning email: "12345 — Pat Lee — 1Z… (shipped Jul 2, 2026)".
function unconfirmedText_(u, tz) {
  const day = (iso) => { const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(iso)) ? iso + "T12:00:00Z" : iso);
    return isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString("en-US", { timeZone: tz || "UTC", month: "short", day: "numeric", year: "numeric" }); };
  return ((u && u.orders) || []).map(x => `${x.orderId} — ${x.customerName || ""} — ${x.tracking} (${x.shipped ? "shipped" : "label"} ${x.since ? day(x.since) : "date unknown"})`);
}
// How many orders one roll-up lists at most (db.js DIGEST_MAX_ORDERS, repeated for the email's wording).
const DIGEST_LIST_MAX = 200;

// ---- Net 30 in the roll-up (migrations/0121) -----------------------------------------------------------------
// A new order's Payment cell: "Net 30 · PO 1001" / "Net 30 · PO needed" on Net 30, else the method as chosen; the
// tag under it says "PO to check" while a PO the customer typed waits for staff to accept it.
// `defaultDays`: Global settings → Net 30 terms' days, for an order without days of its own.
function digestPayment_(o, defaultDays = 30) {
  if (!o || !Number(o.net30)) return String((o && o.paymentMethod) || "");
  const po = String(o.poNumber || "").trim();
  return `Net ${Number(o.termsDays) || Number(defaultDays) || 30} · ${po ? poLabel_(po) : "PO needed"}`;
}
function digestPoTag_(o) {
  if (!o || !Number(o.net30)) return "";
  return o.poStatus === "PO to check" || (String(o.poNumber || "").trim() && !o.poAcceptedAt) ? "PO to check" : "";
}
// `unpaidPos` (daily-digest.js, from db.js getUnpaidPoReport): { toCheck: rows, late: rows (each may carry
// newlyLate: due since the last roll-up), totals: { count, owedCents, lateCents, toCheck } }.
const DIGEST_PO_MAX_ = 50;
function unpaidPoLine_(x, orgName) {
  const who = [x.customerName, x.company && x.company !== x.customerName ? x.company : ""].filter(Boolean).join(", ");
  const late = Number(x.daysLate) > 0 ? `${x.daysLate} day${Number(x.daysLate) === 1 ? "" : "s"} late` : "";
  return [`${x.orderId}${who ? " — " + who : ""} (${x.orgName || orgName(x.orgId)})`, x.poNumber ? poLabel_(x.poNumber) : "no PO",
    fmtCents_(x.owedCents) + " owed", x.dueDate ? "due " + shortDate_(x.dueDate) : "", late, x.newlyLate ? "newly late" : ""].filter(Boolean).join(" · ");
}
function unpaidPosSummary_(t) {
  const n = Number(t && t.count) || 0;
  return `${n} unpaid PO${n === 1 ? "" : "s"} in all: ${fmtCents_(t && t.owedCents)} owed, ${fmtCents_(t && t.lateCents)} of it late.`;
}
function unpaidPosHtml_(up, orgName, adminUrl) {
  const toCheck = up.toCheck || [], late = up.late || [];
  const list = (rows) => `<ul style="margin:0;padding-left:18px;font-size:14px">${rows.slice(0, DIGEST_PO_MAX_).map(x => `<li${x.newlyLate ? ' style="font-weight:600"' : ""}>${escHtml(unpaidPoLine_(x, orgName))}</li>`).join("")}${rows.length > DIGEST_PO_MAX_ ? `<li>…and ${rows.length - DIGEST_PO_MAX_} more</li>` : ""}</ul>`;
  return `<h3 style="margin:22px 0 6px;font-size:17px">📄 Unpaid POs</h3>
    <p style="margin:0 0 6px;color:#555;font-size:13px">${escHtml(unpaidPosSummary_(up.totals))}</p>
    ${toCheck.length ? `<h4 style="margin:10px 0 4px;font-size:15px">POs to check — ${toCheck.length}</h4>
    <p style="margin:0 0 4px;color:#555;font-size:13px">The customer typed these. Accept each one on the order (or on the Unpaid POs report) so the work can start.</p>${list(toCheck)}` : ""}
    ${late.length ? `<h4 style="margin:10px 0 4px;font-size:15px">Late — ${late.length}</h4>
    <p style="margin:0 0 4px;color:#555;font-size:13px">Past the due date and still owed${late.some(x => x.newlyLate) ? "; the ones in bold became late since the last roll-up" : ""}.</p>${list(late)}` : ""}
    ${adminUrl ? `<p style="margin:6px 0 0;font-size:13px"><a href="${escHtml(adminUrl)}/#unpaidpos">Unpaid POs report</a></p>` : ""}`;
}
function unpaidPosText_(up, orgName, adminUrl) {
  const toCheck = up.toCheck || [], late = up.late || [];
  const list = (rows) => rows.slice(0, DIGEST_PO_MAX_).map(x => "  " + unpaidPoLine_(x, orgName)).join("\n") + (rows.length > DIGEST_PO_MAX_ ? `\n  …and ${rows.length - DIGEST_PO_MAX_} more` : "");
  return [`UNPAID POS — ${unpaidPosSummary_(up.totals)}`,
    toCheck.length ? `POs to check — ${toCheck.length}\n${list(toCheck)}` : "",
    late.length ? `Late — ${late.length}\n${list(late)}` : "",
    adminUrl ? `${adminUrl}/#unpaidpos` : ""].filter(Boolean).join("\n");
}
// The quiet-morning email's "still being watched" part: "2 unpaid POs ($1250.00 owed, 1 to check)".
function unpaidPosWatching_(up) {
  const t = up && up.totals, n = Number(t && t.count) || 0;
  if (!n) return "";
  const k = Number(t.toCheck) || 0, lateC = Number(t.lateCents) || 0;
  return `${n} unpaid PO${n === 1 ? "" : "s"} (${[fmtCents_(t.owedCents) + " owed", lateC > 0 ? fmtCents_(lateC) + " late" : "", k ? k + " to check" : ""].filter(Boolean).join(", ")})`;
}

export async function sendDigestHeartbeatEmail(env, { lastSentAt = "", inTransit = [], awaitingPickup = [], awaitingBlanks = [], maintenanceDue = [], rushToSet = [], recurringRecorded = [], unconfirmed = null, unpaidPos = null, adminUrl = adminSiteUrl_(env) } = {}) {
  const tz = await timeZone_(env);   // Region setting, else TIMEZONE, else UTC
  const when = (iso) => new Date(iso).toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const watching = [
    inTransit.length ? n(inTransit.length, "package in transit", "packages in transit") : "",
    awaitingPickup.length ? n(awaitingPickup.length, "label waiting for the carrier", "labels waiting for the carrier") : "",
    awaitingBlanks.length ? n(awaitingBlanks.length, "blank order not yet received", "blank orders not yet received") : "",
    (rushToSet || []).length ? n(rushToSet.length, "rush fee still to set", "rush fees still to set") : "",
    unpaidPosWatching_(unpaidPos),
  ].filter(Boolean);
  const since = lastSentAt ? `since the last roll-up on ${when(lastSentAt)}` : "yet";
  const lines = [
    `The morning check ran at ${when(new Date().toISOString())} and found nothing new ${since}: no new orders, payments, refunds, deliveries or problems.`,
    watching.length ? `Still being watched: ${watching.join(", ")}.` : "",
    maintenanceDue.length ? `Machine maintenance due: ${maintenanceText_(maintenanceDue).join("; ")}.` : "",
    (recurringRecorded || []).length ? `Recurring expenses recorded: ${recurringText_(recurringRecorded).join("; ")}.` : "",
    unconfirmed && unconfirmed.count ? `${n(unconfirmed.count, "shipment", "shipments")} not confirmed after 90 days — check ${unconfirmed.count === 1 ? "it" : "them"} by hand: ${unconfirmedText_(unconfirmed, tz).join("; ")}${unconfirmed.count > unconfirmed.orders.length ? `; and ${unconfirmed.count - unconfirmed.orders.length} more` : ""}.` : "",
    adminUrl ? `Details: ${adminUrl}/#comms` : "Details: Settings → Communications in the program.",
  ].filter(Boolean);
  const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;color:#222;line-height:1.5;">` +
    lines.slice(0, -1).map(l => `<p style="margin:0 0 8px;">${escHtml(l)}</p>`).join("") +
    (adminUrl ? `<p style="margin:0;"><a href="${escHtml(adminUrl)}/#comms">Open Communications</a></p>` : `<p style="margin:0;">${escHtml(lines[lines.length - 1])}</p>`) + `</div>`;
  return send_(env, { to: ORDER_NOTIFICATION_EMAIL, subject: "Daily roll-up — nothing new", html, text: lines.join("\n\n") });
}

// What the urgent notices are, for the roll-up's subject: a chargeback, or a card payment that needs a look, told apart by
// what sendPaymentProblemNotification wrote (stripe-webhook.js `problem`).
function urgentWords_(list) {
  const said = (x) => String(x.detail || "").toLowerCase();
  const which = (x) => x.kind === "dispute" ? 0 : x.kind !== "payment" ? 5 : said(x).startsWith("the order had been voided") ? 1 : said(x).startsWith("the order was already paid") ? 2 : said(x).startsWith("the balance due was only") ? 3 : 4;
  const words = [["dispute filed", "disputes filed"], ["payment on a voided order", "payments on voided orders"], ["payment on an order already paid", "payments on orders already paid"],
    ["payment of more than was owed", "payments of more than was owed"], ["card payment to look at", "card payments to look at"], ["notice to look at", "notices to look at"]];
  return words.map(([one, many], i) => { const k = list.filter(x => which(x) === i).length; return k ? `${k} ${k === 1 ? one : many}` : ""; }).filter(Boolean);
}

// Sent to owner once a day (about 6 AM local time, from the Worker's scheduled handler —
// see src/worker.js): every order placed since the last roll-up plus
// every queued owner notice (Stripe payments/refunds/disputes, design
// responses) — in place of one email each. Not sent when there's nothing new (the scheduled run then
// sends sendDigestHeartbeatEmail instead, so a quiet morning still proves the roll-up ran).
// Orders the tracking check marked shipped (carrier's first scan) are 'picked_up' notices (deliveryCheck.js), so a
// pickup is reported once, by the roll-up that goes out; awaitingPickup = orders with a label the carrier hasn't
// scanned yet (listed for the record, never a reason to send).
// more = real orders still waiting after these (a roll-up takes at most 200: db.js getOrdersForDigest);
// unconfirmed = shipments the tracking check has stopped looking up (db.js getUnconfirmedShipments).
export async function sendDailyDigestEmail(env, { hybridWarning = "", orders = [], more = 0, notices = [], orgNames = {}, security = null, inTransit = [], awaitingPickup = [], issues = [], awaitingBlanks = [], priceReminder = null, belowTarget = [], maintenanceDue = [], rushToSet = [], recurringRecorded = [], unconfirmed = null, unpaidPos = null, adminUrl = adminSiteUrl_(env), problemsOnly = false }) {
  issues = issues || [];
  recurringRecorded = recurringRecorded || [];
  rushToSet = rushToSet || [];
  belowTarget = belowTarget || [];
  const pr = priceReminder && ((priceReminder.blanks || []).length || (priceReminder.products || []).length) ? priceReminder : null;
  // Unpaid POs (Net 30, migrations/0121): listed whenever the roll-up goes out, never a reason to send on their own.
  const up = unpaidPos && ((unpaidPos.toCheck || []).length || (unpaidPos.late || []).length) ? unpaidPos : null;
  awaitingBlanks = awaitingBlanks || [];
  const blanksOverdue = awaitingBlanks.filter(x => x.overdue);
  if (!hybridWarning && !orders.length && !notices.length && !(security && security.count) && !issues.length && !blanksOverdue.length && !pr && !belowTarget.length && !recurringRecorded.length) return false;
  // A new Net 30 order without days of its own reads with Global settings' days (migrations/0121).
  const termsDays = orders.some(o => o && Number(o.net30)) ? Number((await termsSettings_(env)).defaultDays) || 30 : 30;
  const orgName = (id) => orgNames[id] || id || "";
  const tz = await timeZone_(env);   // Region setting, else TIMEZONE, else UTC
  const when = (iso) => new Date(iso).toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const total = orders.reduce((s, o) => s + Math.round(Number(o.total) * 100), 0) / 100;
  const byOrg = {};
  for (const o of orders) {
    const g = (byOrg[o.orgId] = byOrg[o.orgId] || { name: orgName(o.orgId), orders: [], total: 0 });
    g.orders.push(o); g.total += Math.round(Number(o.total) * 100);
  }
  const groups = Object.values(byOrg).sort((a, b) => a.name.localeCompare(b.name));
  const urgent = notices.filter(x => x.urgent);
  const delivered = notices.filter(x => x.kind === "delivered" && !x.urgent);
  // Carrier pickups: the urgent ones (the customer couldn't be emailed) are under "Needs attention", the rest here.
  const pickedAll = notices.filter(x => x.kind === "picked_up");
  const pickedUp = pickedAll.filter(x => !x.urgent), pickedUrgent = pickedAll.length - pickedUp.length;
  const activity = notices.filter(x => !x.urgent && x.kind !== "delivered" && x.kind !== "picked_up");
  const giftsSold = activity.filter(x => x.kind === "gift_card");
  const giftsLine = giftsSold.length ? `Gift cards sold: ${giftsSold.length}` : "";
  const n = orders.length;
  const plural = (k, word) => `${k} ${word}${k === 1 ? "" : "s"}`;
  more = Math.max(0, Number(more) || 0);
  const moreText = more ? `${plural(more, "more order")} — see Orders` : "";
  const unconf = unconfirmed && Number(unconfirmed.count) > 0 ? { count: Number(unconfirmed.count), orders: unconfirmed.orders || [] } : null;
  const unconfLines = unconf ? unconfirmedText_(unconf, tz) : [];
  const unconfRest = unconf ? unconf.count - unconf.orders.length : 0;
  const kindCount = (kind, word) => { const k = notices.filter(x => x.kind === kind).length; return k ? plural(k, word) : ""; };
  const sec = security && security.count ? security : null;
  const issueCount = issues.reduce((s, x) => s + (Number(x.count) || 0), 0);
  const subjectParts = [
    hybridWarning ? "Hybrid exchange needs attention" : "",
    issueCount ? `⚠️ ${plural(issueCount, "problem")}` : "",
    blanksOverdue.length ? `⚠️ ${plural(blanksOverdue.length, "blank order")} overdue` : "",
    sec ? `🔒 ${plural(sec.count, "failed admin sign-in")}` : "",
    ...urgentWords_(urgent.filter(x => x.kind !== "picked_up")).map(x => "⚠️ " + x),
    pickedUrgent ? `⚠️ ${plural(pickedUrgent, "shipped email")} not sent` : "",
    n ? `${plural(n, "new order")} (${fmt$(total)})` : "",
    (k => k ? plural(k, "payment") : "")(activity.filter(x => x.kind === "payment").length), kindCount("refund", "refund"), (k => k ? `${plural(k, "gift card")} sold` : "")(giftsSold.length),
    (k => k ? plural(k, "dispute update") : "")(activity.filter(x => x.kind === "dispute").length),
    kindCount("design", "design response"), kindCount("quote", "quote answer"), kindCount("invoice", "invoice answer"), kindCount("po", "PO"),
    delivered.length ? `${delivered.length} ${delivered.length === 1 ? "delivery" : "deliveries"}` : "",
    pickedAll.length ? `${pickedAll.length} picked up by carrier` : "",
    inTransit.length ? `${inTransit.length} in transit` : "",
    pr ? "💲 blank prices to check" : "",
    belowTarget.length ? `📉 ${plural(belowTarget.length, "product")} below price target` : "",
    recurringRecorded.length ? plural(recurringRecorded.length, "recurring expense") + " recorded" : "",   // listed once, the morning after; alone it can be the whole news
  ].filter(Boolean);
  // With roll-ups switched off (Communications) the only email is this one, for problems: the same layout, named for what it is.
  const mailName = problemsOnly ? "Problems to look at" : "Daily roll-up";
  const subject = `${mailName} — ${subjectParts.join(", ")}`;

  const itemLine = (it) => `${it.qty}× ${it.name}${it.size ? ` (${it.size})` : ""}${lineDetail_(it) ? ` [${lineDetail_(it)}]` : ""}${Number(it.customerOwned) ? " — customer's own garments" : ""}${it.cancelDate ? " — cancelled" : ""}`;
  const orderHtml = (o) => `
    <tr style="border-top:1px solid #e5e7eb">
      <td style="padding:6px 8px;vertical-align:top;white-space:nowrap">${escHtml(o.orderId)}<br><span style="color:#666;font-size:12px">${escHtml(when(o.placedAt))}</span></td>
      <td style="padding:6px 8px;vertical-align:top">${escHtml(o.customerName)}<br><span style="color:#666;font-size:12px">${escHtml(o.contact || "")}</span>${o.rushRequested ? `<br><span style="color:#b45309;font-size:12px;font-weight:600">${escHtml(rushTag_(o))}</span>` : ""}</td>
      <td style="padding:6px 8px;vertical-align:top;font-size:13px">${(o.items || []).map(it => escHtml(itemLine(it))).join("<br>")}</td>
      <td style="padding:6px 8px;vertical-align:top;white-space:nowrap">${escHtml(digestPayment_(o, termsDays))}<br><span style="font-size:12px;color:${o.paid ? "#15803d" : "#b45309"}">${o.paid ? "Paid" : digestPoTag_(o) || "Unpaid"}</span></td>
      <td style="padding:6px 8px;vertical-align:top;text-align:right;white-space:nowrap">${fmt$(o.total)}</td>
    </tr>`;
  const kindName = (x) => x.kind === "payment" && x.urgent ? "Payment to check" : KIND[x.kind] || x.kind;
  const KIND = { payment: "Payment", refund: "Refund", dispute: "Dispute", design: "Design", delivered: "Delivered", invoice: "Invoice", picked_up: "Picked up", quote: "Quote", gift_card: "Gift card", po: "PO" };
  const noticeHtml = (x) => `
    <tr style="border-top:1px solid #e5e7eb">
      <td style="padding:6px 8px;vertical-align:top;white-space:nowrap;color:#666;font-size:12px">${escHtml(when(x.createdAt))}</td>
      <td style="padding:6px 8px;vertical-align:top;white-space:nowrap">${escHtml(kindName(x))}</td>
      <td style="padding:6px 8px;vertical-align:top;white-space:nowrap">${escHtml(x.orderId)}<br><span style="color:#666;font-size:12px">${escHtml(orgName(x.orgId))}</span></td>
      <td style="padding:6px 8px;vertical-align:top">${escHtml(x.summary)}${x.detail ? `<br><span style="color:#555;font-size:13px">${escHtml(x.detail).replace(/\n/g, "<br>")}</span>` : ""}${(x.imageUrls || []).length ? "<br>" + x.imageUrls.map((u, i) => `<a href="${escHtml(u)}" style="font-size:12px">image ${i + 1}</a>`).join(" · ") : ""}</td>
    </tr>`;
  const noticeTable = (rows) => `<table style="width:100%;border-collapse:collapse;font-size:14px">
      <thead><tr style="background:#f5f5f5;text-align:left"><th style="padding:4px 8px">When</th><th style="padding:4px 8px">Type</th><th style="padding:4px 8px">Order</th><th style="padding:4px 8px">Details</th></tr></thead>
      <tbody>${rows.map(noticeHtml).join("")}</tbody></table>`;

  const html = `<div style="font-family:sans-serif;max-width:760px;margin:auto">
    <h2 style="margin:0 0 4px">${mailName}</h2>
    <p style="color:#555;margin:0 0 16px">${problemsOnly ? "Daily roll-ups are switched off, so only problems are emailed (Communications)." : "Everything since the last roll-up."}${adminUrl ? ` <a href="${escHtml(adminUrl)}">Open the admin panel</a>` : ""}</p>
    ${sec ? `<div style="border:2px solid #b45309;border-radius:6px;padding:10px 12px;margin-bottom:18px;background:#fffbeb">
      <h3 style="margin:0 0 6px;color:#92400e;font-size:16px">🔒 ${plural(sec.count, "failed admin sign-in")}</h3>
      <p style="margin:0;font-size:14px">${Number(sec.passphrase || 0)} wrong password, ${Number(sec.code || 0)} wrong two-step code, between ${escHtml(when(sec.first))} and ${escHtml(when(sec.last))}, from ${escHtml((sec.ips || []).join(", ") || "unknown IPs")}.
      ${Number(sec.code || 0) > 0 ? "<br><strong>A wrong two-step code means the password was right — change it if that wasn't you.</strong>" : ""}</p></div>` : ""}
    ${hybridWarning ? `<p style="padding:12px;background:#fffbeb;color:#92400e"><strong>Hybrid exchange</strong><br>${escHtml(hybridWarning)}</p>` : ""}
    ${issues.length ? `<div style="border:2px solid #b45309;border-radius:6px;padding:10px 12px;margin-bottom:18px;background:#fffbeb">
      <h3 style="margin:0 0 6px;color:#92400e;font-size:16px">⚠️ Problems since the last roll-up</h3>
      <ul style="margin:0;padding-left:18px;font-size:14px">${issues.map(x => `<li><strong>${escHtml(x.label)}: ${Number(x.count)}</strong>
        <span style="color:#666;font-size:12px">(${escHtml(when(x.first))}${x.count > 1 ? " – " + escHtml(when(x.last)) : ""})</span>
        ${(x.samples || []).length ? `<br><span style="color:#555;font-size:12px">e.g. ${x.samples.map(escHtml).join(" · ")}</span>` : ""}</li>`).join("")}</ul>
      <p style="margin:6px 0 0;font-size:12px;color:#555">Details are in ${isDesktop_(env) ? "the program's log (Help → Open the log)" : "the Cloudflare logs"} for those times.</p></div>` : ""}
    ${urgent.length ? `<div style="border:2px solid #b91c1c;border-radius:6px;padding:10px 12px;margin-bottom:18px;background:#fef2f2">
      <h3 style="margin:0 0 6px;color:#b91c1c;font-size:16px">⚠️ Needs attention</h3>${noticeTable(urgent)}</div>` : ""}
    ${n ? `<h3 style="margin:0 0 4px;font-size:17px">${plural(n, "new order")} — ${fmt$(total)}</h3>` + groups.map(g => `
      <h4 style="margin:14px 0 6px;font-size:15px">${escHtml(g.name)} — ${plural(g.orders.length, "order")}, ${fmt$(g.total / 100)}</h4>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        <thead><tr style="background:#f5f5f5;text-align:left"><th style="padding:4px 8px">Order</th><th style="padding:4px 8px">Customer</th><th style="padding:4px 8px">Items</th><th style="padding:4px 8px">Payment</th><th style="padding:4px 8px;text-align:right">Total</th></tr></thead>
        <tbody>${g.orders.map(orderHtml).join("")}</tbody>
      </table>`).join("") : ""}
    ${more ? `<p style="margin:10px 0 0;font-size:14px;font-weight:600">${adminUrl ? `<a href="${escHtml(adminUrl)}/#orders">${escHtml(moreText)}</a>` : escHtml(moreText)}</p>
      <p style="margin:2px 0 0;color:#555;font-size:13px">A roll-up lists ${DIGEST_LIST_MAX} orders at most; the rest are in the next one.</p>` : ""}
    ${delivered.length ? `<h3 style="margin:22px 0 6px;font-size:17px">📦 Delivered — ${delivered.length}</h3>
      <p style="margin:0 0 6px;color:#555;font-size:13px">Tracking shows these arrived; they're marked delivered. Mark them completed on the orders screen once paid in full.</p>${noticeTable(delivered)}` : ""}
    ${pickedUp.length ? `<h3 style="margin:22px 0 6px;font-size:17px">📮 Picked up by the carrier — ${pickedUp.length}</h3>
      <p style="margin:0 0 6px;color:#555;font-size:13px">Tracking shows the carrier has these, so they're now marked shipped (dated by the first scan). Each customer was emailed their tracking, unless it says otherwise here.</p>${noticeTable(pickedUp)}` : ""}
    ${inTransit.length ? `<h3 style="margin:22px 0 6px;font-size:17px">🚚 In transit — ${inTransit.length}</h3>
      <p style="margin:0 0 6px;color:#555;font-size:13px">Shipped but not yet delivered. Status as of this morning's check.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        <thead><tr style="background:#f5f5f5;text-align:left"><th style="padding:4px 8px">Order</th><th style="padding:4px 8px">Customer</th><th style="padding:4px 8px">Tracking</th><th style="padding:4px 8px">Status</th></tr></thead>
        <tbody>${inTransit.map(x => `
          <tr style="border-top:1px solid #e5e7eb">
            <td style="padding:6px 8px;vertical-align:top;white-space:nowrap">${escHtml(x.orderId)}<br><span style="color:#666;font-size:12px">${escHtml(orgName(x.orgId))}</span></td>
            <td style="padding:6px 8px;vertical-align:top">${escHtml(x.customerName)}</td>
            <td style="padding:6px 8px;vertical-align:top;white-space:nowrap;font-size:13px">${escHtml(x.carrier)} ${escHtml(x.tracking)}</td>
            <td style="padding:6px 8px;vertical-align:top;font-size:13px">${escHtml(x.status)}${x.statusDate ? `<br><span style="color:#666;font-size:12px">${escHtml(x.statusDate)}</span>` : ""}${x.statusDetail ? `<br><span style="color:#888;font-size:12px">${escHtml(x.statusDetail)}</span>` : ""}</td>
          </tr>`).join("")}
        </tbody>
      </table>` : ""}
    ${awaitingPickup.length ? `<h3 style="margin:22px 0 6px;font-size:17px">🏷 Label created, not shipped yet — ${awaitingPickup.length}</h3>
      <p style="margin:0 0 6px;color:#555;font-size:13px">These have a label, but the carrier hasn't scanned them yet. They'll be marked shipped automatically once tracking shows a scan.</p>
      ${shipmentTable_(awaitingPickup, orgName, (x) => `Label ${escHtml(x.labelAtLabel || "")}`)}` : ""}
    ${unconf ? `<h3 style="margin:22px 0 6px;font-size:17px">❓ Shipments not confirmed after 90 days — ${unconf.count}</h3>
      <p style="margin:0 0 6px;color:#555;font-size:13px">Tracking is no longer checked for these. Check them by hand with the carrier, then mark each one delivered or completed on the orders screen.</p>
      <ul style="margin:0;padding-left:18px;font-size:14px">${unconfLines.map(x => `<li>${escHtml(x)}</li>`).join("")}${unconfRest > 0 ? `<li>…and ${unconfRest} more</li>` : ""}</ul>` : ""}
    ${awaitingBlanks.length ? `<h3 style="margin:22px 0 6px;font-size:17px">🧵 Blanks ordered, not yet received — ${awaitingBlanks.length}</h3>
      <p style="margin:0 0 6px;color:#555;font-size:13px">Ordered from a vendor but not marked received. Overdue ones (past the expected date) are flagged — chase the vendor so an order can't be lost.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        <thead><tr style="background:#f5f5f5;text-align:left"><th style="padding:4px 8px">Order</th><th style="padding:4px 8px">Vendor</th><th style="padding:4px 8px">Ordered</th><th style="padding:4px 8px">Status</th></tr></thead>
        <tbody>${awaitingBlanks.map(x => `<tr style="border-top:1px solid #e5e7eb">
          <td style="padding:6px 8px;vertical-align:top;white-space:nowrap">${escHtml(x.orderId)}<br><span style="color:#666;font-size:12px">${escHtml(x.customerName || "")} · ${escHtml(orgName(x.orgId))}</span></td>
          <td style="padding:6px 8px;vertical-align:top">${escHtml([x.blankVendor, x.blankVendorOrderId && "#" + x.blankVendorOrderId].filter(Boolean).join(" "))}</td>
          <td style="padding:6px 8px;vertical-align:top;white-space:nowrap;color:#666">${escHtml(x.orderedDate || "")}</td>
          <td style="padding:6px 8px;vertical-align:top;${x.overdue ? "color:#b03a2e;font-weight:600" : "color:#555"}">${escHtml(x.statusLabel || "")}${(x.shipments || []).map(s => `<div style="font-size:12px;color:#555;margin-top:2px;font-weight:400">📦 ${escHtml(s.carrier || "")} ${(u => u ? `<a href="${escHtml(u)}">${escHtml(s.trackingNumber)}</a>` : escHtml(s.trackingNumber))(trackingUrl(s.carrier, s.trackingNumber))}${s.status ? ` — ${escHtml(blankStatusText_(s))}` : ""}${s.statusDate ? " (" + escHtml(when(s.statusDate)) + ")" : ""}${blankPartText_(s) ? ` · ${escHtml(blankPartText_(s))}` : ""}</div>`).join("")}</td>
        </tr>`).join("")}</tbody></table>` : ""}
    ${activity.length ? `<h3 style="margin:22px 0 6px;font-size:17px">Payments, refunds &amp; customer responses</h3>${giftsLine ? `<p style="margin:0 0 6px;font-size:14px"><strong>🎁 ${escHtml(giftsLine)}</strong></p>` : ""}${noticeTable(activity)}` : ""}
    ${pr ? priceReminderHtml_(pr, orgName, tz) : ""}
    ${belowTarget.length ? `<h3 style="margin:22px 0 6px;font-size:17px">📉 Products now below your price targets — ${belowTarget.length}</h3>
    <p style="margin:0 0 6px;color:#555;font-size:13px">A blank's cost, a fee or a target changed since the last roll-up. The product's Pricing panel shows what each item costs and leaves.</p>
    <ul style="margin:0;padding-left:18px;font-size:14px">${belowTarget.map(p => `<li><strong>${escHtml(p.name)}</strong> <span style="color:#666">(${escHtml(orgName(p.orgId))})</span><br><span style="font-size:13px;color:#555">${(p.problems || []).map(escHtml).join("<br>")}</span></li>`).join("")}</ul>` : ""}
    ${rushToSet.length ? `<h3 style="margin:22px 0 6px;font-size:17px">⚡ Rush fees to set — ${rushToSet.length}</h3>
    <p style="margin:0 0 6px;color:#555;font-size:13px">These rush orders were placed with the fee to follow. Set it on the order (Orders → Rush…) and send the customer an invoice.</p>
    <ul style="margin:0;padding-left:18px;font-size:14px">${rushToSet.map(x => `<li>${escHtml(x.orderId)} — ${escHtml(x.customerName)} <span style="color:#666">(${escHtml(orgName(x.orgId))})</span>${x.dueDate ? ` · needed by ${escHtml(x.dueDate)}` : ""}</li>`).join("")}</ul>` : ""}
    ${up ? unpaidPosHtml_(up, orgName, adminUrl) : ""}
    ${maintenanceDue.length ? `<h3 style="margin:22px 0 6px;font-size:17px">🔧 Machine maintenance due — ${maintenanceDue.length}</h3>
    <ul style="margin:0;padding-left:18px;font-size:14px">${maintenanceText_(maintenanceDue).map(x => `<li>${escHtml(x)}</li>`).join("")}</ul>
    ${adminUrl ? `<p style="margin:6px 0 0;font-size:13px"><a href="${escHtml(adminUrl)}/#maintenance">Machine maintenance</a></p>` : ""}` : ""}
    ${recurringRecorded.length ? `<h3 style="margin:22px 0 6px;font-size:17px">🔁 Recurring expenses recorded — ${recurringRecorded.length}</h3>
    <ul style="margin:0;padding-left:18px;font-size:14px">${recurringText_(recurringRecorded).map(x => `<li>${escHtml(x)}</li>`).join("")}</ul>
    ${adminUrl ? `<p style="margin:6px 0 0;font-size:13px"><a href="${escHtml(adminUrl)}/#expenses">Expenses</a></p>` : ""}` : ""}
    <hr/><p style="font-size:12px;color:#666">%%BUSINESS%% — ${problemsOnly ? "problems only" : "daily roll-up"}</p>
  </div>`;
  const noticeText = (x) => `  ${when(x.createdAt)}  ${kindName(x)}  ${x.orderId} (${orgName(x.orgId)})  ${x.summary}${x.detail ? " — " + x.detail : ""}`;
  const text = [
    hybridWarning ? "HYBRID EXCHANGE\n" + hybridWarning : "",
    issues.length ? "PROBLEMS SINCE THE LAST ROLL-UP\n" + issues.map(x => `  ${x.label}: ${x.count}${(x.samples || []).length ? " — e.g. " + x.samples.join(" · ") : ""}`).join("\n") : "",
    sec ? `SECURITY: ${plural(sec.count, "failed admin sign-in")} (${Number(sec.passphrase || 0)} wrong password, ${Number(sec.code || 0)} wrong two-step code) from ${(sec.ips || []).join(", ") || "unknown IPs"}` +
      (Number(sec.code || 0) > 0 ? " — a wrong two-step code means the password was right; change it if that wasn't you." : "") : "",
    urgent.length ? "NEEDS ATTENTION\n" + urgent.map(noticeText).join("\n") : "",
    n ? `${plural(n, "new order")} — ${fmt$(total)}\n\n` + groups.map(g =>
      `${g.name} — ${plural(g.orders.length, "order")}, ${fmt$(g.total / 100)}\n` + g.orders.map(o =>
        `  ${o.orderId}  ${o.customerName} <${o.contact || ""}>  ${digestPayment_(o, termsDays)} ${o.paid ? "(paid)" : digestPoTag_(o) ? "(" + digestPoTag_(o).toLowerCase() + ")" : "(unpaid)"}  ${fmt$(o.total)}${o.rushRequested ? "  " + rushTag_(o) : ""}\n` +
        (o.items || []).map(it => "    " + itemLine(it)).join("\n")).join("\n")).join("\n\n") : "",
    more ? `${moreText}${adminUrl ? ": " + adminUrl + "/#orders" : ""} (a roll-up lists ${DIGEST_LIST_MAX} orders at most; the rest are in the next one)` : "",
    delivered.length ? `DELIVERED — ${delivered.length}\n` + delivered.map(noticeText).join("\n") : "",
    pickedUp.length ? `PICKED UP BY THE CARRIER (now marked shipped) — ${pickedUp.length}\n` + pickedUp.map(noticeText).join("\n") : "",
    awaitingPickup.length ? `LABEL CREATED, NOT SHIPPED YET — ${awaitingPickup.length}\n` + awaitingPickup.map(x =>
      `  ${x.orderId} (${orgName(x.orgId)})  ${x.customerName}  ${x.carrier} ${x.tracking}  label ${x.labelAtLabel || ""}`).join("\n") : "",
    inTransit.length ? `IN TRANSIT — ${inTransit.length}\n` + inTransit.map(x =>
      `  ${x.orderId} (${orgName(x.orgId)})  ${x.customerName}  ${x.carrier} ${x.tracking}  ${x.status}${x.statusDate ? " — " + x.statusDate : ""}${x.statusDetail ? " — " + x.statusDetail : ""}`).join("\n") : "",
    unconf ? `SHIPMENTS NOT CONFIRMED AFTER 90 DAYS — CHECK THEM BY HAND — ${unconf.count}\n` + unconfLines.map(x => "  " + x).join("\n") + (unconfRest > 0 ? `\n  …and ${unconfRest} more` : "") : "",
    awaitingBlanks.length ? `BLANKS ORDERED, NOT YET RECEIVED — ${awaitingBlanks.length}\n` + awaitingBlanks.map(x =>
      ((main) => main + (x.shipments || []).map(s => `\n      📦 ${s.carrier || ""} ${s.trackingNumber}${s.status ? " — " + blankStatusText_(s) : ""}${blankPartText_(s) ? " · " + blankPartText_(s) : ""} ${trackingUrl(s.carrier, s.trackingNumber)}`).join(""))(
      `  ${x.orderId} (${orgName(x.orgId)})  ${x.customerName || ""}  ${[x.blankVendor, x.blankVendorOrderId && "#" + x.blankVendorOrderId].filter(Boolean).join(" ")}  ordered ${x.orderedDate || "?"}  — ${x.statusLabel || ""}`)).join("\n") : "",
    activity.length ? "Payments, refunds & customer responses\n" + (giftsLine ? "  " + giftsLine + "\n" : "") + activity.map(noticeText).join("\n") : "",
    pr ? priceReminderText_(pr, orgName, tz) : "",
    belowTarget.length ? `PRODUCTS NOW BELOW YOUR PRICE TARGETS — ${belowTarget.length}\n` + belowTarget.map(p => `  ${p.name} (${orgName(p.orgId)})\n` + (p.problems || []).map(x => "    " + x).join("\n")).join("\n") : "",
    rushToSet.length ? `RUSH FEES TO SET — ${rushToSet.length}\n` + rushToSet.map(x => `  ${x.orderId} (${orgName(x.orgId)})  ${x.customerName}${x.dueDate ? "  needed by " + x.dueDate : ""}`).join("\n") : "",
    up ? unpaidPosText_(up, orgName, adminUrl) : "",
    maintenanceDue.length ? `MACHINE MAINTENANCE DUE — ${maintenanceDue.length}\n` + maintenanceText_(maintenanceDue).map(x => "  " + x).join("\n") : "",
    recurringRecorded.length ? `RECURRING EXPENSES RECORDED — ${recurringRecorded.length}\n` + recurringText_(recurringRecorded).map(x => "  " + x).join("\n") : "",
    adminUrl,
  ].filter(Boolean).join("\n\n");
  return send_(env, { to: ORDER_NOTIFICATION_EMAIL, subject, html, text });
}

// The 30-day vendor-price reminder (migrations/0062): blanks for sale on visible products whose vendor
// prices haven't been checked in 30 days, then products priced on blank prices that have changed.
const money_ = (v) => v == null ? "not entered" : fmt$(v);
const priceChecked_ = (b, tz) => b.checkedAt ? "last checked " + new Date(b.checkedAt).toLocaleDateString("en-US", { timeZone: tz || "UTC", month: "short", day: "numeric", year: "numeric" }) : "never checked";
const priceChange_ = (c) => `${c.blankName}${c.color ? " " + c.color : ""}${c.size ? " " + c.size : ""}: ${money_(c.from)} → ${money_(c.to)}`;
function priceReminderHtml_(pr, orgName, tz) {
  const blanks = pr.blanks || [], products = pr.products || [];
  return `<h3 style="margin:22px 0 6px;font-size:17px">💲 Blank prices to check (every 30 days)</h3>
    ${blanks.length ? `<p style="margin:0 0 6px;color:#555;font-size:13px">These blanks are used by products on sale. Check each one's prices with the vendor and enter any change on the blank (Blanks → Edit), or click “Prices are current” there.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      <thead><tr style="background:#f5f5f5;text-align:left"><th style="padding:4px 8px">Blank</th><th style="padding:4px 8px">Prices</th><th style="padding:4px 8px">Used by</th></tr></thead>
      <tbody>${blanks.map(b => `<tr style="border-top:1px solid #e5e7eb">
        <td style="padding:6px 8px;vertical-align:top">${escHtml(b.name)}${b.vendor ? `<br><span style="color:#666;font-size:12px">${escHtml(b.vendor)}</span>` : ""}</td>
        <td style="padding:6px 8px;vertical-align:top;font-size:13px;color:#555">${escHtml(priceChecked_(b, tz))}<br>${Number(b.sizesWithPrice) || 0} of ${Number(b.sizes) || 0} sizes have a vendor price</td>
        <td style="padding:6px 8px;vertical-align:top;font-size:13px">${(b.products || []).slice(0, 8).map(p => escHtml(p.name) + ` <span style="color:#666">(${escHtml(orgName(p.orgId))})</span>`).join("<br>")}${(b.products || []).length > 8 ? `<br>+${b.products.length - 8} more` : ""}</td>
      </tr>`).join("")}</tbody></table>` : ""}
    ${products.length ? `<h4 style="margin:14px 0 6px;font-size:15px">Products to re-price — ${products.length}</h4>
    <p style="margin:0 0 6px;color:#555;font-size:13px">Their prices were set when these blanks cost something else. Update the product's prices, or open it and click “Prices still OK”.</p>
    <ul style="margin:0;padding-left:18px;font-size:14px">${products.map(p => `<li><strong>${escHtml(p.name)}</strong> <span style="color:#666">(${escHtml(orgName(p.orgId))})</span><br><span style="font-size:13px;color:#555">${p.changes.map(c => escHtml(priceChange_(c))).join("<br>")}</span></li>`).join("")}</ul>` : ""}`;
}
function priceReminderText_(pr, orgName, tz) {
  const blanks = pr.blanks || [], products = pr.products || [];
  return [
    blanks.length ? `BLANK PRICES TO CHECK (every 30 days) — ${blanks.length}\n` + blanks.map(b =>
      `  ${b.name}${b.vendor ? " (" + b.vendor + ")" : ""} — ${priceChecked_(b, tz)}, ${Number(b.sizesWithPrice) || 0} of ${Number(b.sizes) || 0} sizes priced — used by ${(b.products || []).map(p => p.name + " (" + orgName(p.orgId) + ")").join(", ")}`).join("\n") : "",
    products.length ? `PRODUCTS TO RE-PRICE — ${products.length}\n` + products.map(p =>
      `  ${p.name} (${orgName(p.orgId)})\n` + p.changes.map(c => "    " + priceChange_(c)).join("\n")).join("\n") : "",
  ].filter(Boolean).join("\n\n");
}

// Order / customer / tracking / status table shared by the roll-up's shipment sections.
function shipmentTable_(rows, orgName, statusHtml) {
  return `<table style="width:100%;border-collapse:collapse;font-size:14px">
    <thead><tr style="background:#f5f5f5;text-align:left"><th style="padding:4px 8px">Order</th><th style="padding:4px 8px">Customer</th><th style="padding:4px 8px">Tracking</th><th style="padding:4px 8px">Status</th></tr></thead>
    <tbody>${rows.map(x => `
      <tr style="border-top:1px solid #e5e7eb">
        <td style="padding:6px 8px;vertical-align:top;white-space:nowrap">${escHtml(x.orderId)}<br><span style="color:#666;font-size:12px">${escHtml(orgName(x.orgId))}</span></td>
        <td style="padding:6px 8px;vertical-align:top">${escHtml(x.customerName)}</td>
        <td style="padding:6px 8px;vertical-align:top;white-space:nowrap;font-size:13px">${escHtml(x.carrier)} ${escHtml(x.tracking)}</td>
        <td style="padding:6px 8px;vertical-align:top;font-size:13px">${statusHtml(x)}</td>
      </tr>`).join("")}</tbody></table>`;
}

// "Includes $X.XX sales tax (6%)" under the total: with tax-inclusive prices the
// tax is shown as part of the total, never added to it (tax added on top gets a
// "Sales tax (6%)" row above the Total instead — receiptTotalsHtml_). Omitted when
// the order carries no tax figures or is tax-exempt.
// Sent to the customer when their payment is recorded (Mark as paid, or Resend on a paid order).
// All of it given back, with nothing owed: "paid in full" would be wrong.
const allReturned_ = (order) => rcCents_(order.refundedAmount) > 0 && rcCents_(order.refundedAmount) >= rcCents_(order.amountReceived);
function paymentReceivedSubject_(order) {
  const due = Math.max(0, rcCents_(order.balanceDue));
  return `Payment received — ${order.orderId} · ${due > 0 ? fmtCents_(due) + " still due" : allReturned_(order) ? "since returned to you" : "paid in full"}`;
}
// `payment`: the payment it is about (receiptPayment_).
export async function buildPaymentReceivedEmail(env, order, paidAt, { pdf = true, payment = null } = {}) {
  const paid = receiptPayment_(order, payment);
  // No payment on record: the order costs nothing, or it was marked paid without one (an old order): then no amount is stated.
  const free = !paid && !(rcCents_(order.effectiveTotal != null ? order.effectiveTotal : order.total) > 0);
  const subject = !free ? paymentReceivedSubject_(order) : `Nothing to pay — ${order.orderId}`;
  const p = await businessProfile_(env);
  const paidOn = (paid && paid.at) || paidAt;
  const paidDate = paidOn ? new Date(paidOn).toLocaleDateString("en-US", { timeZone: await timeZone_(env), month: "long", day: "numeric", year: "numeric" }) : "";
  const r = receiptLines_(order);
  const due = Math.max(0, Number(order.balanceDue) || 0);
  const back = Number(order.refundedAmount) || 0;
  const attachment = pdf ? await orderPdfAttachment_(env, order, { kind: "receipt" }) : null;
  const pay = due > 0 ? await howToPay_(env, order, { profile: p }) : null;
  const biz = businessBlock_(p, env);
  const what = free ? "There is nothing to pay on your order."
    : !paid ? `We received your payment${paidDate ? " on " + paidDate : ""}.`
    : `We received your payment of ${fmtCents_(paid.cents)}${paid.by ? " by " + paid.by : ""}${paidDate ? " on " + paidDate : ""}.` +
      (paid.only ? "" : ` You have paid ${fmtCents_(rcCents_(order.amountReceived))} in all.`) + (back > 0 ? ` ${fmt$(back)} has been returned to you.` : "");
  const status = due > 0 ? `${fmt$(due)} is still due.` : free ? "Thank you!" : allReturned_(order) ? "Nothing is due." : "Your order is paid in full. Thank you!";
  const title = !free ? "Payment received" : "Nothing to pay";
  const rows = [...r.rows, ...paymentRows_(order)];
  const gcNote = giftCardOrderNote_(order);
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#15803d">${title}</h2>
    <p>Hi ${escHtml(order.customerName)}, ${escHtml(what)} ${escHtml(status)}${attachment ? " Your receipt is attached as a PDF." : ""}</p>
    <p><strong>Order number:</strong> ${escHtml(order.orderId)}</p>
    ${itemsTableHtml_(r)}
    ${totalsHtml_(rows)}
    ${gcNote ? gcNote.html : ""}
    ${pay && pay.any ? pay.html : ""}
    ${biz.html}
  </div>`;
  const text = `${title} — ${order.orderId}\n\nHi ${order.customerName},\n${what} ${status}\n\nOrder number: ${order.orderId}\n\n${itemsText_(r)}\n\n${totalsText_(r, rows)}\n` +
    (gcNote ? "\n" + gcNote.text + "\n" : "") + (pay && pay.any ? "\n" + pay.text + "\n" : "") + `\n${biz.text}`;
  return { to: order.contact, subject, html, text, ...(attachment ? { attachments: [attachment] } : {}) };
}
// Never for a test or voided order, or one without an email address. `payment`: the payment it is about. `force` (Resend)
// sends even with the switch off (Communications → Customer emails).
export async function sendPaymentConfirmedEmail(env, order, paidAt, { payment = null, force = false } = {}) {
  if (!order || order.isTest || order.voidedAt || !order.contact || !String(order.contact).includes("@")) return false;
  if (!force && !(await emailSwitchOn_(env, "paymentReceived"))) return false;
  if (payment != null && !receiptPayment_(order, payment) && rcCents_(order.balanceDue) > 0) return false;   // voided meanwhile: there is no payment to speak of
  return send_(env, await buildPaymentReceivedEmail(env, order, paidAt, { payment }));
}

// The carrier's public tracking page for a tracking number. carrier is a label carrier / shipping
// method / Shippo token ("USPS Ground Advantage", "ups", "dhl_express"…); unknown → USPS.
export function trackingUrl(carrier, tracking) {
  const t = String(carrier || "").toLowerCase(), n = encodeURIComponent(String(tracking || "").trim());
  if (!n) return "";
  if (/\bups\b/.test(t) && !/usps/.test(t)) return "https://www.ups.com/track?tracknum=" + n;
  if (/fedex/.test(t)) return "https://www.fedex.com/fedextrack/?trknbr=" + n;
  if (/dhl/.test(t)) return "https://www.dhl.com/us-en/home/tracking/tracking-express.html?tracking-id=" + n;
  return "https://tools.usps.com/go/TrackConfirmAction?tLabels=" + n;
}

// Sent to the customer ONCE, when an order first becomes shipped — the daily tracking check saw the
// carrier's first scan, or the admin marked it shipped. Never when a label is merely bought.
// shipment = { carrier, tracking, shippedAt }. Returns true/false like every send here.
export async function sendShippedEmail(env, order, shipment = {}) {
  if (!order || !order.contact || !String(order.contact).includes("@")) return false;
  if (!(await emailSwitchOn_(env, "shipped"))) return false;   // Global settings → Customer emails (migrations/0123)
  return send_(env, buildShippedEmail(env, order, shipment));
}
// A per-email switch (db.js getEmailSettings: paymentReceived, readyForPickup, shipped) — on unless the owner turned it off.
async function emailSwitchOn_(env, which) {
  try { return typeof getEmailSettings !== "function" || (await getEmailSettings(env && env.DB))[which] !== false; } catch (e) { return true; }
}

// ---- "Your order is ready for pickup" (migrations/0123) ---------------------------------------------------------
// Sent to the customer when a pickup order (db.js isPickupOrder_) is first marked Ready for pickup, and again when the
// shop resends it from the order. The items, where to pick it up — the order's own pickup option when it names a
// place ("Pick up at practice"), else the business's mailing address (Business profile) — and anything still to pay:
// "Please bring $X", with a pay-online link when the order has an invoice page (`payUrl`). Skips test and voided
// orders and orders without an email address; `force` (a resend) sends even with the switch off.
const PICKUP_DEFAULT_LABEL_RE_ = /^(local\s+)?pick[\s-]?up$/i;
export async function sendReadyForPickupEmail(env, order, { payUrl = "", force = false } = {}) {
  if (!order || order.isTest || order.voidedAt || !order.contact || !String(order.contact).includes("@")) return false;
  if (!force && !(await emailSwitchOn_(env, "readyForPickup"))) return false;
  return send_(env, await buildReadyForPickupEmail(env, order, { payUrl }));
}
export async function buildReadyForPickupEmail(env, order, { payUrl = "", profile = null } = {}) {
  const p = profile || await businessProfile_(env);
  const subject = `Your order is ready for pickup — ${order.orderId}`;
  const active = (order.items || []).filter(it => !it.cancelDate);
  const method = String(order.shippingMethod || "").trim();
  const place = method && !PICKUP_DEFAULT_LABEL_RE_.test(method) ? method : "";
  const address = String(p.mailingAddress || "").trim().replace(/\s*\r?\n\s*/g, ", ");
  const where = place && address ? `${place} — ${address}` : place || address;
  const whereLine = where ? `Pick it up at: ${where}` : "Reply to this email and we'll tell you where and when to pick it up.";
  const due = Number(order.balanceDue) || 0;
  const onTerms = !!Number(order.net30);
  const link = isDesktop_(env) ? "" : String(payUrl || "");
  const payLine = due > 0 && !onTerms ? `Please bring ${fmt$(due)} when you pick it up${link ? ", or pay online before you come" : ""}.` : "";
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#15803d">Your order is ready for pickup</h2>
    <p>Hi ${escHtml(order.customerName || "")}, your order is packed and ready for you to collect.</p>
    <p><strong>Order ID:</strong> ${escHtml(order.orderId)}</p>
    <p>${where ? `<strong>Pick it up at:</strong> ${escHtml(where)}` : escHtml(whereLine)}</p>
    ${payLine ? `<p style="background:#fef9c3;border:1px solid #fde047;border-radius:4px;padding:10px 14px;font-size:14px"><strong>${escHtml(payLine)}</strong>${link ? `<br><a href="${escHtml(link)}">Pay online</a>` : ""}</p>` : ""}
    ${itemsTable(active, order)}
    <p style="font-size:13px;color:#555">Questions? Reply to this email.</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `Your order is ready for pickup — ${order.orderId}\n\nHi ${order.customerName || ""},\nYour order is packed and ready for you to collect.\n\n${whereLine}` +
    (payLine ? `\n\n${payLine}${link ? "\nPay online: " + link : ""}` : "") +
    `\n\n${itemsText_(receiptLines_({ ...order, items: active }))}\n\nQuestions? Reply to this email.\n\n%%FOOTER_TEXT%%`;
  return { to: order.contact, subject, html, text };
}
export function buildShippedEmail(env, order, shipment = {}) {
  const tracking = String(shipment.tracking || "").trim();
  const carrierName = String(shipment.carrier || "").trim();
  const url = trackingUrl(carrierName || order.shippingMethod, tracking);
  const subject = `Your order has shipped — ${order.orderId}`;
  const active = (order.items || []).filter(it => !it.cancelDate);
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#15803d">Your order is on its way</h2>
    <p>Hi ${escHtml(order.customerName)}, your order has been handed to the carrier.</p>
    <p><strong>Order ID:</strong> ${escHtml(order.orderId)}</p>
    ${tracking ? `<p><strong>Tracking${carrierName ? ` (${escHtml(carrierName)})` : ""}:</strong> ${url ? `<a href="${escHtml(url)}">${escHtml(tracking)}</a>` : escHtml(tracking)}</p>` : ""}
    ${itemsTable(active, order)}
    <p style="font-size:13px;color:#555">Questions? Reply to this email.</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `Your order has shipped — ${order.orderId}\n\nHi ${order.customerName},\nYour order has been handed to the carrier.` +
    (tracking ? `\nTracking${carrierName ? ` (${carrierName})` : ""}: ${tracking}${url ? `\n${url}` : ""}` : "") +
    `\n\nQuestions? Reply to this email.\n\n%%FOOTER_TEXT%%`;
  return { to: order.contact, subject, html, text };
}

// ---- Digital products: "Your downloads" (functions/_lib/digital.js deliverOrderDownloads) ---------------------
// Once an order with digital products is paid: the order's download link with each file's limits, and the files
// attached when they're small enough (`attachments`; `tooBig` says why they aren't).
const fileSize_ = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB";
function downloadLimits_(g) {
  const parts = [];
  if (g.maxDownloads != null) parts.push(`${g.maxDownloads} download${g.maxDownloads === 1 ? "" : "s"}`);
  if (g.expiresAt) parts.push(`until ${new Date(g.expiresAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })}`);
  return parts.join(", ");
}
export function buildDownloadsEmail(env, order, { link = "", grants = [], attachments = [], tooBig = false } = {}) {
  const subject = `Your downloads — ${order.orderId}`;
  const attached = attachments.length > 0;
  const rows = grants.map(g => `<tr><td style="padding:4px 8px;border-bottom:1px solid #eee">${escHtml(g.fileName || "File")}</td>
      <td style="padding:4px 8px;border-bottom:1px solid #eee;color:#555">${escHtml(fileSize_(g.bytes || 0))}</td>
      <td style="padding:4px 8px;border-bottom:1px solid #eee;color:#555">${escHtml(downloadLimits_(g) || "no limit")}</td></tr>`).join("");
  const note = attached ? "The files are attached to this email, and you can download them from the link too."
    : tooBig ? "The files are too large to attach to an email — download them from the link."
    : "Download them from the link.";
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#15803d">Your files are ready</h2>
    <p>Hi ${escHtml(order.customerName || "")}, thank you for your order. ${escHtml(note)}</p>
    <p><strong>Order ID:</strong> ${escHtml(order.orderId)}</p>
    ${link ? `<p><a href="${escHtml(link)}" style="display:inline-block;background:#15803d;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Download your files</a></p>` : ""}
    <table style="border-collapse:collapse;font-size:14px;margin:8px 0"><thead><tr><th style="text-align:left;padding:4px 8px">File</th><th style="text-align:left;padding:4px 8px">Size</th><th style="text-align:left;padding:4px 8px">The link works for</th></tr></thead><tbody>${rows}</tbody></table>
    <p style="font-size:13px;color:#555">Keep this email: the link is yours. If it runs out, reply and we'll send a new one.</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `Your downloads — ${order.orderId}\n\nHi ${order.customerName || ""}, thank you for your order. ${note}\n` +
    (link ? `\nDownload your files: ${link}\n` : "") +
    grants.map(g => `- ${g.fileName || "File"} (${fileSize_(g.bytes || 0)})${downloadLimits_(g) ? " — " + downloadLimits_(g) : ""}`).join("\n") +
    `\n\nKeep this email: the link is yours. If it runs out, reply and we'll send a new one.\n\n%%FOOTER_TEXT%%`;
  return { to: order.contact, subject, html, text, ...(attached ? { attachments } : {}) };
}
export async function sendDownloadsEmail(env, order, opts) {
  if (!order || !order.contact || !String(order.contact).includes("@")) return false;
  return send_(env, buildDownloadsEmail(env, order, opts));
}

// Sent to owner when Stripe auto-confirms a payment (webhook path).
export async function sendStripePaymentNotification(env, orderId, orgId, amountPaid) {
  const subject = `Payment confirmed (Stripe) — ${orgId} — ${orderId}`;
  const text = `Stripe confirmed payment of ${fmt$(amountPaid || 0)} for order ${orderId} (org: ${orgId}).`;
  return queueOwnerNotice_(env, { kind: "payment", orderId, orgId, summary: `Stripe payment ${fmt$(amountPaid || 0)}` },
    { to: ORDER_NOTIFICATION_EMAIL, subject, html: `<p>${escHtml(text)}</p>`, text });
}

// Sent to owner urgently when a card payment arrives that shouldn't have: more than the order owed (paid
// twice, or the total was lowered after the card page opened) or on a voided order. The money is in the
// ledger either way; the owner decides whether to refund it in Stripe.
export async function sendPaymentProblemNotification(env, orderId, orgId, amountPaid, problem) {
  const subject = `⚠️ Card payment needs a look — ${orgId} — ${orderId}`;
  const text = `Stripe took ${fmt$(amountPaid || 0)} for order ${orderId} (org: ${orgId}), but ${problem}. It is recorded under Payments; refund it in the Stripe Dashboard if the customer shouldn't have paid it.`;
  return queueOwnerNotice_(env, { kind: "payment", orderId, orgId, urgent: true,
      summary: `Card payment needs a look — ${fmt$(amountPaid || 0)}`,
      detail: `${problem.charAt(0).toUpperCase() + problem.slice(1)}. It is recorded under Payments; refund it in the Stripe Dashboard if the customer shouldn't have paid it.` },
    { to: ORDER_NOTIFICATION_EMAIL, subject, html: `<p>${escHtml(text)}</p>`, text });
}

// Sent to owner when a refund is processed by Stripe.
export async function sendRefundNotification(env, orderId, orgId, amountRefunded) {
  const subject = `Refund processed — ${orgId} — ${orderId}`;
  const text = `Stripe refund of ${fmt$(amountRefunded || 0)} processed for order ${orderId} (org: ${orgId}).`;
  return queueOwnerNotice_(env, { kind: "refund", orderId, orgId, summary: `Stripe refund ${fmt$(amountRefunded || 0)}` },
    { to: ORDER_NOTIFICATION_EMAIL, subject, html: `<p>${escHtml(text)}</p>`, text });
}

// Sent to owner urgently when a dispute is filed.
export async function sendDisputeNotification(env, orderId, orgId, status, reason, amount) {
  const isNew = status === "warning_needs_response";
  const subject = isNew
    ? `⚠️ DISPUTE FILED — ${orgId} — ${orderId}`
    : `Dispute ${status} — ${orgId} — ${orderId}`;
  const text = isNew
    ? `URGENT: A chargeback has been filed for order ${orderId} (org: ${orgId}). Reason: ${reason}. Amount: ${fmt$(amount || 0)}. You typically have 7–21 days to respond.`
    : `Dispute for order ${orderId} (org: ${orgId}) closed with status: ${status}. Amount: ${fmt$(amount || 0)}.`;
  return queueOwnerNotice_(env, { kind: "dispute", orderId, orgId, urgent: isNew,
      summary: isNew ? `DISPUTE FILED — ${fmt$(amount || 0)}` : `Dispute ${status} — ${fmt$(amount || 0)}`,
      detail: isNew ? `Reason: ${reason || "not given"}. Respond in the Stripe Dashboard — you typically have 7–21 days.` : "" },
    { to: ORDER_NOTIFICATION_EMAIL, subject, html: `<p>${escHtml(text)}</p>`, text });
}

// Sent to customer when a line item is cancelled.
export async function sendCancellationEmail(env, order, cancelledItems, reason, lateCancel) {
  const subject = `Order update — ${order.orderId}`;
  const itemList = cancelledItems.map((it) => `  • ${it.name} (${it.size || "One Size"})`).join("\n");
  const lateCancelNote = lateCancel ? "\n\nNote: Blank garments had already been ordered for this item. Please contact us regarding any restocking fees." : "";
  const text = `Hi ${order.customerName},\n\nThe following item(s) in order ${order.orderId} have been cancelled:\n${itemList}${reason ? "\nReason: " + reason : ""}${lateCancelNote}\n\n%%FOOTER_TEXT%%`;
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2>Order Update — Item Cancelled</h2>
    <p>Hi ${escHtml(order.customerName)},</p>
    <p>The following item(s) in order <strong>${escHtml(order.orderId)}</strong> have been cancelled:</p>
    <ul>${cancelledItems.map((it) => `<li>${escHtml(it.name)} (${escHtml(it.size || "One Size")})</li>`).join("")}</ul>
    ${reason ? `<p><strong>Reason:</strong> ${escHtml(reason)}</p>` : ""}
    ${lateCancel ? "<p><em>Note: Blank garments had already been ordered. Please contact us regarding any restocking fees.</em></p>" : ""}
    %%FOOTER_HTML%%
  </div>`;
  return send_(env, { to: order.contact, subject, html, text });
}

// Sent to customer with a link to review and approve/request changes on their design.
// With no verifyUrl (the desktop program: no page to open), the customer replies to the email instead,
// and `attachments` ({ filename, contentType, contentBase64, cid }) are the proof pictures, shown in
// the email by their cid.
export async function sendDesignVerificationEmail(env, { customerName, customerEmail, orderId, orgName, message, imageUrls, verifyUrl, attachments }) {
  const subject = `Design verification — ${orderId}`;
  const img = (src) => `<div style="margin:12px 0"><img src="${escHtml(src)}" alt="Design image" style="max-width:100%;border:1px solid #e5e7eb;border-radius:4px"></div>`;
  const imagesHtml = (attachments || []).map(a => img("cid:" + a.cid)).join("") + (imageUrls || []).filter(Boolean).map(img).join("");
  if (!verifyUrl) {
    const reply = "Please reply to this email: say “approved” if it's right, or tell us what you'd like changed.";
    const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Design Verification — ${escHtml(orderId)}</h2>
    <p>Hi ${escHtml(customerName)},</p>
    <p>${escHtml(message).replace(/\n/g, "<br>")}</p>
    ${imagesHtml}
    <p style="background:#f0fdf4;border-left:3px solid #15803d;padding:10px 14px">${escHtml(reply)}</p>
    <p style="font-size:13px;color:#555">We won't start on your order until you've approved the design.</p>
    %%FOOTER_HTML%%
  </div>`;
    const text = `Design Verification — ${orderId}\n\nHi ${customerName},\n\n${message}\n\n` +
      ((attachments || []).length ? `The design is attached (${attachments.map(a => a.filename).join(", ")}).\n\n` : "") +
      ((imageUrls || []).length ? imageUrls.join("\n") + "\n\n" : "") + `${reply}\n\n%%FOOTER_TEXT%%`;
    return send_(env, { to: customerEmail, subject, html, text, attachments: attachments || [] });
  }
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Design Verification — ${escHtml(orderId)}</h2>
    <p>Hi ${escHtml(customerName)},</p>
    <p>${escHtml(message).replace(/\n/g, "<br>")}</p>
    ${imagesHtml}
    <div style="margin:24px 0;text-align:center">
      <a href="${escHtml(verifyUrl)}" style="display:inline-block;background:#15803d;color:#fff;font-size:16px;font-weight:bold;padding:14px 32px;border-radius:6px;text-decoration:none">Review &amp; Respond →</a>
    </div>
    <p style="font-size:13px;color:#555">Use the button above to approve the design or request changes. If the button doesn't work, copy this link: ${escHtml(verifyUrl)}</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `Design Verification — ${orderId}\n\nHi ${customerName},\n\n${message}\n\nReview and respond here: ${verifyUrl}\n\n%%FOOTER_TEXT%%`;
  return send_(env, { to: customerEmail, subject, html, text });
}

// ---- Confirm a Net 30 order (migrations/0128) ----------------------------------------------------------------
// A storefront order that picked Net 30 is held until it is confirmed. This goes to the address on the customer's
// record (the one allowed Net 30) with a one-time link (/?net30confirm=<token> on the shop's own address) that stops
// working after `days` days. Nothing is made until it is confirmed; whoever didn't place it can ignore it.
export async function buildNet30ConfirmEmail(env, { to, customerName, orderId, orgName, confirmUrl, days = 7, total = null }) {
  const subject = `Please confirm your Net 30 order — ${orderId}`;
  const name = String(customerName || "").trim();
  const hello = name ? `Hi ${name},` : "Hello,";
  const amount = total != null && Number.isFinite(Number(total)) ? fmt$(Number(total)) : "";
  const lead = `An order${orgName ? " from " + orgName : ""} was placed with this email address on Net 30 terms (order ${orderId}${amount ? ", " + amount : ""}). ` +
    "Because Net 30 is billed to your account, we start on it only once you confirm it was you.";
  const ignore = "If you didn't place this order, don't use the link — the order won't go ahead on your account. You can ignore this email, or reply to let us know.";
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Confirm your Net 30 order — ${escHtml(orderId)}</h2>
    <p>${escHtml(hello)}</p>
    <p>${escHtml(lead)}</p>
    <div style="margin:24px 0;text-align:center">
      <a href="${escHtml(confirmUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;font-size:16px;font-weight:bold;padding:14px 32px;border-radius:6px;text-decoration:none">Confirm the order &rarr;</a>
    </div>
    <p style="font-size:13px;color:#555">The link works once and stops working after ${Number(days) || 7} days. If the button doesn't work, copy this link: ${escHtml(confirmUrl)}</p>
    <p style="font-size:14px">${escHtml(ignore)}</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `Confirm your Net 30 order — ${orderId}\n\n${hello}\n\n${lead}\n\nConfirm it here: ${confirmUrl}\n` +
    `(The link works once and stops working after ${Number(days) || 7} days.)\n\n${ignore}\n\n%%FOOTER_TEXT%%`;
  return { to, subject, html, text };
}
export async function sendNet30ConfirmEmail(env, args) {
  return send_(env, await buildNet30ConfirmEmail(env, args));
}

// The 6-digit code a personal discount code asks for at checkout (orders.js checkDiscountCode).
export async function sendDiscountEmailCode(env, { to, code, digits, orgName }) {
  const subject = `Your code to use discount ${code}: ${digits}`;
  const lead = `Someone is checking out${orgName ? " at " + orgName : ""} with your email address and discount code ${code}. To apply it, type this number at checkout:`;
  const ignore = "It works for about 10 minutes. If this wasn't you, you can ignore this email — without the number the discount isn't applied.";
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Your discount code check</h2>
    <p>${escHtml(lead)}</p>
    <p style="font-size:30px;font-weight:bold;letter-spacing:6px;text-align:center">${escHtml(digits)}</p>
    <p style="font-size:14px">${escHtml(ignore)}</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `${lead}\n\n${digits}\n\n${ignore}\n\n%%FOOTER_TEXT%%`;
  return send_(env, { to, subject, html, text, noBcc: true });
}

// Sent to customer with a Stripe link to pay for shipping separately.
export async function sendShippingPaymentEmail(env, { customerName, customerEmail, orderId, shippingCost, shippingMethod, paymentUrl, customBody }) {
  const subject = `Shipping payment for order ${orderId}`;
  const methodLabel = shippingMethod ? ` (${shippingMethod})` : "";
  const bodyText = customBody || `Hi ${customerName},\n\nYour order ${orderId} is ready to ship! Please pay the shipping fee of $${Number(shippingCost).toFixed(2)}${methodLabel} using the secure link below.`;
  const bodyHtml = escHtml(bodyText).replace(/\n/g, "<br>");
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Shipping Payment</h2>
    <p>${bodyHtml}</p>
    <div style="margin:24px 0;text-align:center">
      <a href="${escHtml(paymentUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;font-size:16px;font-weight:bold;padding:14px 32px;border-radius:6px;text-decoration:none">Pay Shipping &rarr;</a>
    </div>
    <p style="font-size:13px;color:#555">If the button doesn't work, copy this link: ${escHtml(paymentUrl)}</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `Shipping Payment for Order ${orderId}\n\n${bodyText}\n\n${paymentUrl}\n\n%%FOOTER_TEXT%%`;
  return send_(env, { to: customerEmail, subject, html, text });
}

// Sent to the customer when the shop changed their order (Edit items) and asked them to pay the
// difference. Not the shipping email: that one says the order is ready to ship, which is wrong here.
// `customBody` is the shop's own text from the Edit items dialog; without one, a plain note about the
// balance for the changes.
export async function sendOrderAdjustmentPaymentEmail(env, args) {
  return send_(env, buildOrderAdjustmentEmail(args));
}
export function buildOrderAdjustmentEmail({ customerName, customerEmail, orderId, amountDue, newTotal, paymentUrl, customBody }) {
  const subject = `Payment for changes to order ${orderId}`;
  const name = String(customerName || "").trim();
  const hello = name && name !== "Local Sale" ? `Hi ${name},` : "Hello,";
  const totalNote = Number(newTotal) > 0 ? ` The new order total is ${fmt$(newTotal)}.` : "";
  const bodyText = String(customBody || "").trim() ||
    `${hello}\n\nYour order ${orderId} has been updated.${totalNote} The balance for the changes is ${fmt$(amountDue)}. Please pay it using the secure link below.`;
  const bodyHtml = escHtml(bodyText).replace(/\n/g, "<br>");
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Order updated</h2>
    <p>${bodyHtml}</p>
    <div style="margin:24px 0;text-align:center">
      <a href="${escHtml(paymentUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;font-size:16px;font-weight:bold;padding:14px 32px;border-radius:6px;text-decoration:none">Pay balance &rarr;</a>
    </div>
    <p style="font-size:13px;color:#555">If the button doesn't work, copy this link: ${escHtml(paymentUrl)}</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `Order updated — ${orderId}\n\n${bodyText}\n\nPay balance: ${paymentUrl}\n\n%%FOOTER_TEXT%%`;
  return { to: customerEmail, subject, html, text };
}

// Sent to the customer with a link to their invoice page (/?invoice=<token>), where they choose how
// they'll get the order and pay what's owed. `order` is the saved order (so the totals are the ones on
// the books); `message` is the shop's optional note.
export async function sendInvoiceEmail(env, args) {
  return send_(env, await buildInvoiceEmail(env, args));
}
export async function buildInvoiceEmail(env, { order, orgName, invoiceUrl, message, allowDelivery }) {
  // Net 30 (migrations/0121): the terms, the PO and the due date (counted from today when this is the first invoice
  // and the days start at the invoice) — in the subject, under the totals, in how to pay and on the PDF.
  order = await invoicingOrder_(env, order);
  const terms = Number(order.balanceDue) > 0 ? await net30Terms_(env, order) : null;
  // A rush order's payment deadline (migrations/0083) goes in the subject and at the top, before anything else.
  const rushNotice = rushPayByNotice_(order);
  const subject = rushNotice
    ? `Invoice for your rush order — ${order.orderId} — full payment due by ${new Date(order.rushPayBy + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`
    : `Invoice — ${order.orderId}${Number(order.balanceDue) > 0 ? " · " + fmt$(order.balanceDue) + " due" + (terms ? terms.due ? " by " + terms.due : ` · Net ${terms.days}` : "") : ""}`;
  const name = String(order.customerName || "").trim();
  const hello = name && name !== "Local Sale" ? `Hi ${name},` : "Hello,";
  // No invoice page to link to (the desktop program: it isn't on the web): the email is the invoice,
  // with how to pay from the Business profile.
  const pay = invoiceUrl ? null : await howToPay_(env, order);
  const lead = !invoiceUrl ? "Here is your invoice." : allowDelivery
    ? "Your invoice is ready. Use the button below to choose how you'd like to get your order and to pay online."
    : "Your invoice is ready. Use the button below to see the details and pay online.";
  const note = String(message || "").trim();
  const items = (order.items || []).filter(it => !it.cancelDate);
  const due = Number(order.balanceDue) || 0;
  // …and a PDF of it, which the desktop program makes (desktop/mailer.js) and attaches.
  const pdf = invoiceUrl ? null : await invoiceDocument(env, order, { orgName, message: note });
  // On the web install the PDF is drawn here (orderPdf) and attached; it says how to pay, with the invoice page.
  const attachment = pdf ? null : await orderPdfAttachment_(env, order, { kind: "invoice", orgName, message: note, payUrl: invoiceUrl });
  const attached = !!(pdf || attachment);
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Invoice${orgName ? " — " + escHtml(orgName) : ""}</h2>
    <p>${escHtml(hello)} ${escHtml(lead)}${attached ? " It's also attached as a PDF." : ""}</p>
    ${rushNotice ? rushNotice.html : ""}
    ${note ? `<p style="background:#f8fafc;border-left:3px solid #1d4ed8;padding:10px 14px;white-space:pre-wrap">${escHtml(note)}</p>` : ""}
    <p><strong>Order ID:</strong> ${escHtml(order.orderId)}</p>
    ${itemsTable(items, order)}
    ${receiptTotalsHtml_(order)}
    ${Number(order.amountReceived) > 0 ? `<p style="font-size:14px">Paid so far: ${fmt$(order.amountReceived)} &nbsp;·&nbsp; <strong>Balance due: ${fmt$(due)}</strong></p>` : ""}
    ${terms && invoiceUrl ? `<p style="font-size:14px"><strong>Terms:</strong> ${escHtml(terms.label)}<br>${escHtml(terms.ask)}</p>` : ""}
    ${invoiceUrl ? `<div style="margin:24px 0;text-align:center">
      <a href="${escHtml(invoiceUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;font-size:16px;font-weight:bold;padding:14px 32px;border-radius:6px;text-decoration:none">View &amp; pay invoice &rarr;</a>
    </div>
    ${rushNotice ? `<p style="font-size:14px;color:#9a3412;font-weight:bold;text-align:center">Reminder: full payment is due by ${escHtml(longDate_(order.rushPayBy))} to keep the rush delivery date.</p>` : ""}
    <p style="font-size:13px;color:#555">If the button doesn't work, copy this link: ${escHtml(invoiceUrl)}</p>` : pay.html}
    %%FOOTER_HTML%%
  </div>`;
  const text = `Invoice for order ${order.orderId}\n\n${hello} ${lead}${attached ? " It's also attached as a PDF." : ""}\n${rushNotice ? "\n" + rushNotice.text : ""}${note ? "\n" + note + "\n" : ""}\n${itemsText_(receiptLines_({ ...order, items }))}\n\n${receiptTotalsText_(order)}\n` +
    (Number(order.amountReceived) > 0 ? `Paid so far: ${fmt$(order.amountReceived)} · Balance due: ${fmt$(due)}\n` : "") +
    (terms && invoiceUrl ? `Terms: ${terms.label}\n${terms.ask}\n` : "") +
    (invoiceUrl ? `\nView and pay: ${invoiceUrl}\n\n%%FOOTER_TEXT%%` : `\n${pay.text}\n\n%%FOOTER_TEXT%%`);
  return { to: order.contact, subject, html, text, ...(pdf ? { pdf } : {}), ...(attachment ? { attachments: [attachment] } : {}) };
}

// An order's invoice as a printable page, for the desktop program to make into a PDF (attached to
// the invoice email, or saved from the admin — orders.js getInvoiceDocument). Self-contained: its own
// styles, system fonts, nothing loaded from anywhere. Who it's from comes from the Business profile;
// the paper is Letter in the US and A4 elsewhere (Global settings → Region).
// Returns { filename, html, pageSize }.
export async function invoiceDocument(env, order, { orgName = "", message = "" } = {}) {
  let p = {}, country = "US";
  try { p = (await getBusinessProfile(env && env.DB)) || {}; } catch (e) { p = {}; }
  try { country = ((await getLocaleSettings(env && env.DB)) || {}).country || "US"; } catch (e) { country = "US"; }
  const tz = await timeZone_(env);
  const day = (d) => { const t = new Date(d || Date.now()); return isNaN(t) ? "" : t.toLocaleDateString("en-US", { timeZone: tz, month: "long", day: "numeric", year: "numeric" }); };
  const items = (order.items || []).filter(it => !it.cancelDate);
  const due = Math.max(0, Number(order.balanceDue) || 0), received = Number(order.amountReceived) || 0;
  const pay = due > 0 ? await howToPay_(env, order, { inEmail: false }) : null;
  const terms = due > 0 ? (pay && pay.terms) || await net30Terms_(env, order, { inEmail: false }) : null;   // Net 30 (migrations/0121)
  const lines = (v) => escHtml(String(v || "").trim()).replace(/\s*\n\s*/g, "<br>");
  const name = String(order.customerName || "").trim();
  const customer = name && name !== "Local Sale" ? name : "";
  const contact = String(order.contact || "").includes("@") ? String(order.contact) : "";
  const a = order.shippingAddress && order.shippingAddress.line1 ? order.shippingAddress : null;
  const shipTo = a ? (a.country === "GB" ? [a.name, a.line1, a.line2, a.city, a.state, a.zip, "United Kingdom"] : [a.name, a.line1, a.line2, [a.city, a.state].filter(Boolean).join(", ") + (a.zip ? " " + a.zip : "")]).filter(s => String(s || "").trim()) : [];
  const business = p.name || "Our shop";
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${escHtml(order.orderId)}</title>
<style>
  body{font-family:-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;color:#1c2430;font-size:13px;line-height:1.45;margin:0}
  .head{display:flex;justify-content:space-between;gap:24px;border-bottom:3px solid #1f5f8b;padding-bottom:14px;margin-bottom:18px}
  .biz{font-size:20px;font-weight:700;margin:0 0 4px}
  .muted{color:#5a6573}
  .title{font-size:28px;font-weight:700;letter-spacing:.06em;color:#1f5f8b;margin:0;text-align:right}
  .meta td{padding:1px 0 1px 14px;text-align:right}
  .parties{display:flex;gap:40px;margin-bottom:18px}
  .label{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#5a6573;margin:0 0 4px}
  .due{margin:18px 0 0;padding:12px 14px;border:2px solid #1f5f8b;border-radius:6px;display:flex;justify-content:space-between;font-size:16px}
  .paid{margin:18px 0 0;padding:12px 14px;border:2px solid #15803d;border-radius:6px;color:#15803d;font-size:16px;font-weight:700;text-align:center}
  .note{margin:16px 0 0;padding:10px 14px;background:#f7f6f2;border-left:3px solid #1f5f8b;white-space:pre-wrap}
  .foot{margin-top:28px;padding-top:10px;border-top:1px solid #e1ddd3;font-size:11px;color:#5a6573}
  table{page-break-inside:auto} tr{page-break-inside:avoid}
</style></head><body>
  <div class="head">
    <div>
      <p class="biz">${escHtml(business)}</p>
      ${p.legalName && p.legalName !== business ? `<div class="muted">${escHtml(p.legalName)}</div>` : ""}
      ${p.mailingAddress ? `<div>${lines(p.mailingAddress)}</div>` : ""}
      ${p.supportEmail ? `<div>${escHtml(p.supportEmail)}</div>` : ""}
    </div>
    <div>
      <p class="title">INVOICE${country === "GB" ? " (USD)" : ""}</p>
      <table class="meta"><tr><td class="muted">Invoice no.</td><td>${escHtml(order.orderId)}</td></tr>
        <tr><td class="muted">Date</td><td>${escHtml(day())}</td></tr>
        ${order.placedAt ? `<tr><td class="muted">Order date</td><td>${escHtml(day(order.placedAt))}</td></tr>` : ""}
        ${orgName ? `<tr><td class="muted">Shop</td><td>${escHtml(orgName)}</td></tr>` : ""}
        ${terms ? `<tr><td class="muted">Terms</td><td>${escHtml(terms.label)}</td></tr>` : ""}</table>
    </div>
  </div>
  <div class="parties">
    ${customer || contact ? `<div><p class="label">Bill to</p>${customer ? `<div>${escHtml(customer)}</div>` : ""}${contact ? `<div>${escHtml(contact)}</div>` : ""}</div>` : ""}
    ${shipTo.length ? `<div><p class="label">Ship to</p>${shipTo.map(s => `<div>${escHtml(s)}</div>`).join("")}</div>` : ""}
  </div>
  ${itemsTable(items, order)}
  ${receiptTotalsHtml_(order)}
  ${received > 0 ? `<table style="width:100%;font-size:14px;margin-top:4px"><tr><td>Paid so far</td><td style="text-align:right">−${fmt$(received)}</td></tr></table>` : ""}
  ${due > 0 ? `<div class="due"><strong>Balance due</strong><strong>${fmt$(due)}</strong></div>` : `<div class="paid">Paid in full — thank you</div>`}
  ${message ? `<div class="note">${escHtml(message)}</div>` : ""}
  ${pay ? pay.html : ""}
  <div class="foot">${[p.footer, business + (p.supportEmail ? " · " + p.supportEmail : "")].filter(Boolean).map(escHtml).join("<br>")}</div>
</body></html>`;
  return { filename: `Invoice ${order.orderId}.pdf`, html, pageSize: country === "US" ? "Letter" : "A4" };
}

// Queued for the owner's 6 AM roll-up when a customer chooses how they'll get their order on its
// invoice page (emailed at once only if it can't be queued).
export async function sendInvoiceDeliveryNotification(env, { orderId, orgId, customerName, choice, detail }) {
  const summary = `${customerName || "The customer"} chose ${choice} on their invoice`;
  const text = `${summary}\nOrder: ${orderId} (${orgId})${detail ? "\n" + detail : ""}`;
  return queueOwnerNotice_(env, { kind: "invoice", orderId, orgId, summary, detail: detail || "" },
    { to: ORDER_NOTIFICATION_EMAIL, subject: `Invoice — delivery chosen — ${orgId} — ${orderId}`,
      html: `<div style="font-family:sans-serif"><p>${escHtml(summary)}</p><p>Order ${escHtml(orderId)} (${escHtml(orgId)})</p>${detail ? `<p>${escHtml(detail)}</p>` : ""}</div>`, text });
}

// ---- Quotes (estimates in code: "quote" already means a signed shipping rate — quoteToken.js) ----------
// A quote's lines as the customer sees them — the email here and the quote page (functions/api/estimate.js)
// read them from this one place. Items are getEstimate's (db.js), in dollars, prices frozen when it was sent.
// Catalog and custom lines are `lines`; one-time charges (setup, digitizing, art) are `fees`. A line's "was"
// price is shown only when a quantity break took something off the list price, not when staff typed the price.
const ESTIMATE_FEE_LABELS_ = { setup: "Setup fee", digitizing: "Digitizing fee", art: "Art fee", other: "Fee" };
const estimateMoney_ = (v) => Number(v) || 0;   // dollars, as db.js gives them
export function estimateLinesView(items) {
  const lines = [], fees = [];
  for (const it of items || []) {
    if (!it) continue;
    const taxable = it.taxable !== false && it.taxable !== 0;
    if (it.kind === "fee") {
      const label = ESTIMATE_FEE_LABELS_[it.feeKind] || "Fee";
      const name = String(it.name || "").trim();
      fees.push({ feeKind: it.feeKind || "other", name: name && name.toLowerCase() !== label.toLowerCase() ? label + " — " + name : label,
        amount: estimateMoney_(it.lineTotal != null ? it.lineTotal : it.unitPrice), taxable });
      continue;
    }
    // configJson as stored, or already read into `config`: either way the same picks as on a receipt.
    let config = it.config;
    if (!config && it.configJson) { try { config = JSON.parse(it.configJson); } catch (e) { config = null; } }
    const unit = estimateMoney_(it.unitPrice), list = estimateMoney_(it.listUnitPrice != null ? it.listUnitPrice : it.listUnit);
    lines.push({ kind: it.kind === "custom" ? "custom" : "product", name: String(it.name || "") + ownGarmentsTag_(it),
      size: it.size && it.size !== "OSFA" ? String(it.size) : "", qty: Math.max(1, Number(it.qty) || 1),
      detail: lineDetail_({ config, personalized: !!it.personalized, persName: it.persName }),
      unitPrice: unit, wasPrice: it.kind === "product" && !it.customPrice && list > unit ? list : null,
      lineTotal: estimateMoney_(it.lineTotal), taxable });
  }
  return { lines, fees };
}
// Subtotal / tax / total as rows (totalsHtml_ / totalsText_). Tax is the snapshot taken when the quote was
// sent: added on top it is its own line; included in the prices it is noted under the Total, as receipts do
// when a line's tax isn't split out.
// The discount codes on a quote (phase 6): `discounts` is [{ code, amount }] (what each took off the goods, dollars),
// `shippingOff` what a free-shipping code took off. Shown under the Subtotal, then the lower Total.
// The discount part of a quote's totals, whatever the totals call it: the codes (["SAVE10"], or on the quote's own
// `discountCodes`), what they took off the goods in all and per code, and what a free-shipping code took off.
export function estimateDiscountView(totals, codes) {
  const t = totals || {};
  const list = (Array.isArray(codes) && codes.length ? codes : Array.isArray(t.discountCodes) ? t.discountCodes : [])
    .map(c => String(c && typeof c === "object" ? c.code : c || "").trim()).filter(Boolean);
  const num = (...v) => { for (const x of v) if (x != null && x !== "" && !isNaN(Number(x))) return Number(x); return 0; };
  // (db.js getEstimate's totals list each code as discountCodes [{ code, discount, freeShipping, label }].)
  const perSrc = Array.isArray(t.discounts) ? t.discounts : Array.isArray(t.perCode) ? t.perCode
    : Array.isArray(t.discountCodes) && t.discountCodes.some(d => d && typeof d === "object") ? t.discountCodes : [];
  const per = perSrc
    .map(d => ({ code: String(d && d.code || "").trim(), amount: num(d && d.amount, d && d.goodsOff, d && d.discount) })).filter(d => d.amount > 0);
  const discount = num(t.discount, t.discountAmount, per.reduce((a, d) => a + d.amount, 0));
  return { codes: list, discount, per, shippingOff: num(t.shippingOff, t.shippingDiscount) };
}
// The codes on a quote that make shipping free, by name (phase 10), when the quote says which ({ code, freeShipping } in
// its codes or its totals' discountCodes); [] otherwise.
export function estimateShipCodes(totals, codes) {
  const t = totals || {};
  return [...(Array.isArray(codes) ? codes : []), ...(Array.isArray(t.discountCodes) ? t.discountCodes : [])]
    .filter(c => c && typeof c === "object" && c.freeShipping).map(c => String(c.code || "").trim()).filter((c, i, a) => c && a.indexOf(c) === i);
}
function estimateTotalsRows_(totals, codes) {
  const t = totals || {};
  const dv = estimateDiscountView(t, codes);
  const tax = Number(t.tax) || 0, rate = (Number(t.taxRateBps) || 0) / 100;
  const label = "Sales tax" + (rate ? ` (${rate}%)` : "");
  const rows = [{ label: "Subtotal", value: fmt$(Number(t.subtotal) || 0) }];
  if (dv.per.length > 1) for (const d of dv.per) rows.push({ label: "Discount" + (d.code ? " (" + d.code + ")" : ""), value: "−" + fmt$(d.amount), green: true });
  else if (dv.discount > 0) rows.push({ label: "Discount" + (dv.codes.length ? " (" + dv.codes.join(", ") + ")" : ""), value: "−" + fmt$(dv.discount), green: true });
  const shipCodes = estimateShipCodes(t, codes);
  if (dv.shippingOff > 0) rows.push({ label: "Free shipping" + (shipCodes.length ? " (code" + (shipCodes.length > 1 ? "s " : " ") + shipCodes.join(", ") + ")" : ""), value: "−" + fmt$(dv.shippingOff), green: true });
  if (t.taxMode === "exclusive" && tax > 0) rows.push({ label, value: fmt$(tax) });
  rows.push({ label: "Total", value: fmt$(Number(t.total) || 0), strong: true, rule: true });
  if (t.taxMode !== "exclusive" && tax > 0) rows.push({ label: "Includes " + label.toLowerCase(), value: fmt$(tax), muted: true, small: true });
  return rows;
}
function estimateTableHtml_(view, taxed) {
  const td = "padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top";
  const was = (l) => l.wasPrice != null ? `<div style="font-size:12px;color:#666"><s>${fmt$(l.wasPrice)}</s> quantity price</div>` : "";
  const rows = view.lines.map(l => `<tr>
      <td style="${td}">${escHtml(l.name)}${l.detail ? `<div style="font-size:12px;color:#666">${escHtml(l.detail)}</div>` : ""}</td>
      <td style="${td};text-align:center">${escHtml(l.size || "—")}</td>
      <td style="${td};text-align:center">${l.qty}</td>
      <td style="${td};text-align:right">${fmt$(l.unitPrice)}${was(l)}</td>
      <td style="${td};text-align:right">${fmt$(l.lineTotal)}</td></tr>`).join("") +
    view.fees.map(f => `<tr>
      <td style="${td}" colspan="4">${escHtml(f.name)}${taxed && !f.taxable ? ` <span style="font-size:12px;color:#666">(not taxed)</span>` : ""}</td>
      <td style="${td};text-align:right">${fmt$(f.amount)}</td></tr>`).join("");
  return `<table style="width:100%;border-collapse:collapse;font-size:14px">
    <thead><tr style="background:#f5f5f5">
      <th style="padding:6px 8px;text-align:left">Item</th>
      <th style="padding:6px 8px;text-align:center">Size</th>
      <th style="padding:6px 8px;text-align:center">Qty</th>
      <th style="padding:6px 8px;text-align:right">Unit price</th>
      <th style="padding:6px 8px;text-align:right">Amount</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}
function estimateItemsText_(view, taxed) {
  return view.lines.map(l => `  ${l.qty} × ${l.name}${l.size ? " (" + l.size + ")" : ""}${l.detail ? " — " + l.detail : ""}  ${fmt$(l.unitPrice)} each${l.wasPrice != null ? " (was " + fmt$(l.wasPrice) + ")" : ""}  ${fmt$(l.lineTotal)}`)
    .concat(view.fees.map(f => `  ${f.name}${taxed && !f.taxable ? " (not taxed)" : ""}  ${fmt$(f.amount)}`)).join("\n");
}

// Sent to the customer with a link to their quote page (/?estimate=<token> on the shop's address), where they
// accept it or ask for changes. `message` is the note typed in the Send window (else the quote's own note);
// `to` defaults to the address the quote was sent to. No link (the desktop program: no page anyone else can
// open): the email is the quote, and the customer replies to it.
export async function sendEstimateEmail(env, args) {
  return send_(env, buildEstimateEmail(args || {}));
}
export function buildEstimateEmail({ estimate, items, totals, orgName, link, message, to, customerName }) {
  const e = estimate || {};
  const number = String(e.number || "");
  const view = estimateLinesView(items);
  const taxed = !!(totals && (Number(totals.taxRateBps) > 0 || Number(totals.tax) > 0));
  const total = Number(totals && totals.total) || 0;
  const subject = `Quote ${number}${orgName ? " — " + orgName : ""} · ${fmt$(total)}`;
  const name = String(customerName || e.customerName || "").trim();
  const hello = name ? `Hi ${name},` : "Hello,";
  const lead = link ? "Here is your quote. Use the button below to accept it or to ask for changes."
    : "Here is your quote. To accept it, or to ask for changes, reply to this email.";
  // The note from the Send window first; the quote's own note too when it says something else.
  const cover = String(message || "").trim(), own = String(e.message || "").trim();
  const notes = [cover, own && own !== cover ? own : ""].filter(Boolean);
  const until = e.expiresOn ? `This quote is good through ${longDate_(e.expiresOn)}.` : "";
  const title = String(e.title || "").trim();
  const noteHtml = (n) => `<p style="background:#f8fafc;border-left:3px solid #1d4ed8;padding:10px 14px;white-space:pre-wrap">${escHtml(n)}</p>`;
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#1d4ed8">Quote${orgName ? " — " + escHtml(orgName) : ""}</h2>
    <p>${escHtml(hello)} ${escHtml(lead)}</p>
    ${notes.map(noteHtml).join("")}
    <p><strong>Quote:</strong> ${escHtml(number)}${title ? ` · ${escHtml(title)}` : ""}</p>
    ${estimateTableHtml_(view, taxed)}
    ${totalsHtml_(estimateTotalsRows_(totals, e.discountCodes))}
    ${until ? `<p style="font-size:14px">${escHtml(until)}</p>` : ""}
    ${link ? `<div style="margin:24px 0;text-align:center">
      <a href="${escHtml(link)}" style="display:inline-block;background:#1d4ed8;color:#fff;font-size:16px;font-weight:bold;padding:14px 32px;border-radius:6px;text-decoration:none">View &amp; accept quote &rarr;</a>
    </div>
    <p style="font-size:13px;color:#555">If the button doesn't work, copy this link: ${escHtml(link)}</p>` : ""}
    %%FOOTER_HTML%%
  </div>`;
  const text = `Quote ${number}${title ? " — " + title : ""}\n\n${hello} ${lead}\n${notes.length ? "\n" + notes.join("\n\n") + "\n" : ""}\n` +
    `${estimateItemsText_(view, taxed)}\n\n${totalsText_(null, estimateTotalsRows_(totals, e.discountCodes))}\n` +
    (until ? `${until}\n` : "") + (link ? `\nView and accept: ${link}\n` : "") + `\n%%FOOTER_TEXT%%`;
  return { to: String(to || e.sentTo || "").trim(), subject, html, text };
}

// ---- Gift cards (phase 6) ----------------------------------------------------------------------------------
// "You've got a gift card from <buyer>" to the recipient: the amount, the number grouped XXXX-XXXX-XXXX-XXXX, the
// message, and how to spend it (at checkout, on any of the business's shops). It never expires. `card` is a parsed
// gift card (getGiftCard: initial / balance in dollars, recipientName, recipientEmail, buyerName, message) and `code`
// the full number (only the admin and the webhook that just made it ever hold it). `business` is the name (or the
// Business profile); `shopName` names the shop it was bought in. A staff-issued card without a buyer is "from <business>".
function giftCardGroups_(code) {
  const c = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return c.length === 16 ? c.replace(/(.{4})(?=.)/g, "$1-") : String(code || "");
}
export function buildGiftCardEmail({ card, code, business, shopName, to, giftUrl } = {}) {
  const c = card || {};
  // Who the card is for: the Business profile's name, else the shop it was bought from (shopName); with neither, the
  // wording falls back to "the shop" / "our site" rather than naming nothing.
  const bizName = String((business && typeof business === "object" ? business.name : business) || "").trim();
  const shop = String(shopName || "").trim();
  const biz = bizName || shop;
  const buyer = String(c.buyerName || "").trim();
  const from = buyer || biz || "the shop";
  const forWhom = buyer && biz && biz !== buyer ? " for " + biz : buyer && !biz ? " from the shop" : "";
  const amount = Number(c.initial != null ? c.initial : c.balance) || 0;
  const number = giftCardGroups_(code);
  const hello = String(c.recipientName || "").trim() ? `Hi ${String(c.recipientName).trim()},` : "Hello,";
  const message = String(c.message || "").trim();
  const subject = `You've got a gift card from ${from}`;
  const where = bizName ? "at checkout on any of " + (buyer ? bizName + "'s" : "our") + " shops" : shop ? "at checkout on the " + shop + " shop" : "at checkout on our site";
  const how = "To use it, enter the number in the Gift card box " + where + ". It can be spent over more than one order until the balance runs out, and it never expires.";
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2 style="color:#15803d">You've got a gift card</h2>
    <p>${escHtml(hello)} ${escHtml(from)} sent you a ${escHtml(fmt$(amount))} gift card${escHtml(forWhom)}.</p>
    ${message ? `<p style="background:#f8fafc;border-left:3px solid #15803d;padding:10px 14px;white-space:pre-wrap">${escHtml(message)}</p>` : ""}
    <div style="margin:20px 0;border:2px dashed #15803d;border-radius:8px;padding:16px;text-align:center">
      <div style="font-size:28px;font-weight:bold">${escHtml(fmt$(amount))}</div>
      <div style="font-family:monospace;font-size:20px;letter-spacing:1px;margin-top:6px">${escHtml(number)}</div>
    </div>
    <p style="font-size:14px">${escHtml(how)}</p>
    ${giftUrl ? `<p style="font-size:14px"><a href="${escHtml(giftUrl)}">${escHtml(giftUrl)}</a></p>` : ""}
    <p style="font-size:13px;color:#555">Keep this email: the number is the only record of the card.</p>
    %%FOOTER_HTML%%
  </div>`;
  const text = `You've got a gift card from ${from}\n\n${hello} ${from} sent you a ${fmt$(amount)} gift card${forWhom}.\n` +
    (message ? "\n" + message + "\n" : "") + `\nAmount: ${fmt$(amount)}\nGift card number: ${number}\n\n${how}\n${giftUrl ? "\n" + giftUrl + "\n" : ""}\nKeep this email: the number is the only record of the card.\n\n%%FOOTER_TEXT%%`;
  return { to: String(to || c.recipientEmail || "").trim(), subject, html, text };
}
export async function sendGiftCardEmail(env, args) {
  return send_(env, { ...buildGiftCardEmail(args || {}), noBcc: true });   // it has the whole number: no copy to the receipts inbox
}
// The buyer's note that the card went out (an online sale): a line they can keep with their receipt.
export async function sendGiftCardSentReceipt(env, { card, to, business, shopName } = {}) {
  const c = card || {}, addr = String(to || c.buyerEmail || "").trim();
  if (!addr.includes("@")) return false;
  const amount = Number(c.initial != null ? c.initial : c.balance) || 0;
  const who = String(c.recipientName || c.recipientEmail || "your recipient").trim();
  const biz = String((business && typeof business === "object" ? business.name : business) || shopName || "").trim();
  const line = `Your ${fmt$(amount)} gift card${biz ? " from " + biz : ""} was emailed to ${who}${c.recipientName && c.recipientEmail ? " (" + c.recipientEmail + ")" : ""}. It never expires.`;
  const name = String(c.buyerName || "").trim();
  return send_(env, { to: addr, subject: "Your gift card was sent", html: `<div style="font-family:sans-serif;max-width:600px;margin:auto"><h2 style="color:#15803d">Your gift card was sent</h2><p>${escHtml((name ? `Hi ${name}, ` : "") + line)}</p>%%FOOTER_HTML%%</div>`,
    text: `Your gift card was sent\n\n${name ? `Hi ${name}, ` : ""}${line}\n\n%%FOOTER_TEXT%%` });
}
// Queued for the morning roll-up (owner_notices.kind "gift_card", migrations/0119) when a gift card is sold online:
// "Gift card $50 for Pat — order X". Emailed at once only if it can't be queued, like the other owner notices.
export async function queueGiftCardSoldNotice(env, { orderId, orgId, amount, recipientName } = {}) {
  const who = String(recipientName || "").trim();
  const summary = `Gift card ${fmt$(Number(amount) || 0)}${who ? " for " + who : ""} — order ${orderId}`;
  return queueOwnerNotice_(env, { kind: "gift_card", orderId, orgId: orgId || "", summary },
    { to: ORDER_NOTIFICATION_EMAIL, subject: `Gift card sold — ${orderId}`, html: `<p>${escHtml(summary)}</p>`, text: summary });
}

// Queued for the owner's 6 AM roll-up when a customer answers a quote on its page (emailed at once only if
// it can't be queued). Under the roll-up's Quote heading (owner_notices.kind "quote", migrations/0119); a real
// invoice notice keeps "Invoice". Accepted with no `orderId` means the order couldn't be made — staff convert it on the Quotes page.
export async function sendEstimateResponseNotification(env, { estimate, accepted, note, orderId, customerName }) {
  const e = estimate || {};
  const who = String(customerName || e.customerName || "").trim() || "The customer";
  const number = String(e.number || "");
  const summary = accepted
    ? (orderId ? `${who} accepted quote ${number} — it is now order ${orderId}` : `${who} accepted quote ${number}, but it couldn't be made into an order — open it on the Quotes page and convert it`)
    : `${who} asked for changes to quote ${number}`;
  const detail = String(note || "").trim();
  const ref = orderId || number;
  const text = `${summary}\n${accepted && orderId ? "Order" : "Quote"}: ${ref} (${e.orgId || ""})${detail ? "\nTheir note: " + detail : ""}`;
  return queueOwnerNotice_(env, { kind: "quote", orderId: ref, orgId: e.orgId || "", summary, detail: detail ? "Their note: " + detail : "" },
    { to: ORDER_NOTIFICATION_EMAIL, subject: `Quote ${accepted ? "accepted" : "changes asked for"} — ${e.orgId || ""} — ${number}`,
      html: `<div style="font-family:sans-serif"><p>${escHtml(summary)}</p>${detail ? `<p><strong>Their note:</strong> ${escHtml(detail).replace(/\n/g, "<br>")}</p>` : ""}</div>`, text });
}

// Sent to admin when a customer responds to a design verification.
export async function sendDesignVerificationResponseNotification(env, { orderId, orgId, customerName, action, note, imageUrls }) {
  const label = action === "approved" ? "✓ APPROVED" : "⚠ REVISION REQUESTED";
  const subject = `Design ${action === "approved" ? "approved" : "revision requested"} — ${orgId} — ${orderId}`;
  const imagesHtml = (imageUrls || []).filter(Boolean).map(
    u => `<div style="margin:8px 0"><img src="${escHtml(u)}" alt="Customer image" style="max-width:400px;border:1px solid #e5e7eb"></div>`
  ).join("");
  const noteHtml = note ? `<p><strong>Customer note:</strong> ${escHtml(note).replace(/\n/g, "<br>")}</p>${imagesHtml}` : "";
  const text = `${label}\nOrder: ${orderId} (${orgId})\nCustomer: ${customerName}${note ? `\nNote: ${note}` : ""}`;
  const html = `<div style="font-family:sans-serif;max-width:600px;margin:auto">
    <h2>${escHtml(label)}</h2>
    <p><strong>Order:</strong> ${escHtml(orderId)} (${escHtml(orgId)})</p>
    <p><strong>Customer:</strong> ${escHtml(customerName)}</p>
    ${noteHtml}
    <hr/><p style="font-size:12px;color:#666">%%BUSINESS%% admin notification</p>
  </div>`;
  return queueOwnerNotice_(env, { kind: "design", orderId, orgId,
      summary: `Design ${action === "approved" ? "approved" : "revision requested"} by ${customerName}`,
      detail: note || "", imageUrls },
    { to: ORDER_NOTIFICATION_EMAIL, subject, html, text });
}
