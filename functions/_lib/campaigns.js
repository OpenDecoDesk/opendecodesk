// Email campaigns (migrations/0117): marketing emails to customers, from the Discount codes page's Email campaigns tab.
//   - who asked for no marketing email (marketing_optouts) — the box at checkout and on a Local sale, the unsubscribe
//     link, a reply the owner records, or a tick on the customer;
//   - who a campaign goes to (campaignAudience): shops, the last order's date, how many orders, plus typed addresses;
//   - the campaigns themselves (draft → scheduled → sending → sent, or canceled), and their discount: none, one shared
//     code, or a single-use code made for each person (db.js createDiscountCodesForEmails);
//   - starting (startCampaign_): the people it goes to are written while the campaign is still 'scheduled', with
//     startedAt set ("getting ready"); only once the list is complete does it become 'sending'. A start cut off partway
//     is picked up by a later run where it stopped.
//   - sending (runCampaignQueue): a group at a time, taken by one conditional UPDATE before its emails go, so two
//     runners never send the same one. While a row is 'sending', its sentAt is when it was taken and its error is the
//     group's send key (settled either way once the answer is in). A run cut off in between leaves the group behind:
//     through Resend it is asked for again with the same key, which can't send it twice; through any other service it is
//     marked UNSURE_SEND and never sent again, for a person to look at. The web's hourly cron, the desktop program's
//     timer and the admin page (while it is open) all run it.
// The email itself is made by public/campaign-render.js (OddCampaignRender), the same code the editor's preview uses.
import "../../public/campaign-render.js";
import { normalizeCustomerEmail_, getDiscountCode, createDiscountCodesForEmails, resolveTimeZone, recordSystemIssue, getBusinessProfile,
  getSettingRaw, setSettingRaw, runDatabase, workersQueryLimit, DISCOUNT_CODES_BULK_MAX } from "./db.js";
import { sendCampaignEmail, emailCanSend, campaignMailer } from "./email.js";
import { isRealDay } from "./days.js";
import { unsubscribeToken } from "./http.js";
import { localHour, digestHour, housekeepingHour } from "./schedule.js";

const R = () => globalThis.OddCampaignRender;
export const AUDIENCE_MAX = 5000;          // the most addresses one campaign goes to
export const UNSURE_SEND = "Sending was cut off, so this one may or may not have arrived. It wasn't sent again.";
const LIST_STALE_MS = 5 * 60000;           // a list being written this long untouched was cut off: another run carries on
const SEND_STALE_MS = 20 * 60000;          // …and emails taken this long ago (a run lasts 15 minutes at most)
const SEND_KEY_MS = 23 * 3600000;          // Resend remembers a key for 24 hours
const SINGLES_GROUP = 5;                   // emails taken together where each is its own request: the most a cut-off run leaves unsure
const PAUSE_KEY = "campaignPause";         // global_settings: { until, why, at } while the email service won't take more
const ASKED_KEY = "campaignAddressAsked";  // global_settings: when the owner was told that campaigns wait for a postal address
// global_settings, one per campaign: { at, why: "restored" }. A backup knows nothing of what went out after it was made, so
// a campaign that was scheduled, getting ready or sending in it waits after a restore until someone presses Go on. Written
// by the desktop program's first start after a restore (desktop/server.js) and scripts/prepare-restore.mjs.
// why: "late": it was to be sent while the business had no postal address, more than LATE_MS before there was one.
const HELD_KEY = "campaignHeld:";
const heldSql_ = (table) => `EXISTS (SELECT 1 FROM global_settings h WHERE h.key = '${HELD_KEY}' || ${table}.id)`;
const heldValue_ = `(SELECT COALESCE(h.value, '{}') FROM global_settings h WHERE h.key = '${HELD_KEY}' || email_campaigns.id)`;
const LATE_MS = 24 * 3600000;
const letGo_ = (db, id) => db.prepare("DELETE FROM global_settings WHERE key = ?").bind(HELD_KEY + Number(id)).run();
const OPTOUT_SOURCES = ["checkout", "unsubscribe", "reply", "admin"];
const noCampaignsYet_ = (e) => /no such table: (marketing_optouts|email_campaigns|email_campaign_recipients)/i.test(String(e && e.message));
export const CAMPAIGNS_NOT_READY = "Email campaigns need the latest database update. Apply the migrations, then try again.";

// ---- Who asked for no marketing email ---------------------------------------------------------------------------
// optIn false: the address goes on the list (a later, stronger reason — an unsubscribe — replaces a checkout's).
// optIn true: taken off — by a checkout only when a checkout put it there (never undoing an unsubscribe), by the owner
// ("admin") whatever put it there. { ok, changed } | { ok: false, notReady }.
// `leftOn`: the box starts empty, and nobody touched it on this order. That isn't a yes, so the address goes on the list —
// unless it said yes before (marketing_yes, migrations/0138): nobody has to tick the box on every order.
const noYesYet_ = (e) => /no such table: marketing_yes/i.test(String(e && e.message));
export async function setMarketingChoice(db, email, optIn, source, now = new Date().toISOString(), { leftOn = "" } = {}) {
  const e = normalizeCustomerEmail_(email);
  if (!e || !OPTOUT_SOURCES.includes(source)) return { ok: false };
  const out = (unlessYes) => db.prepare(`INSERT INTO marketing_optouts (email, optedOutAt, source) SELECT ?1, ?2, ?3 WHERE ${unlessYes ? "NOT EXISTS (SELECT 1 FROM marketing_yes WHERE email = ?1)" : "1"}
    ON CONFLICT(email) DO UPDATE SET source = excluded.source, optedOutAt = excluded.optedOutAt
    WHERE marketing_optouts.source = 'checkout' AND excluded.source <> 'checkout'`).bind(e, now, source);
  const back = () => source === "admin" ? db.prepare("DELETE FROM marketing_optouts WHERE email = ?").bind(e)
    : db.prepare("DELETE FROM marketing_optouts WHERE email = ? AND source = 'checkout'").bind(e);
  const run = async (stmts) => { const r = (await db.batch(stmts))[0]; return { ok: true, changed: Number(r && r.meta && r.meta.changes) > 0 }; };
  try {
    try {
      if (!optIn) return await run(leftOn ? [out(true)] : [out(false), db.prepare("DELETE FROM marketing_yes WHERE email = ?").bind(e)]);
      // A yes only counts once the address is off the list: a tick at checkout never undoes an unsubscribe.
      return await run([back(), db.prepare(`INSERT INTO marketing_yes (email, at, source) SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM marketing_optouts WHERE email = ?1)
        ON CONFLICT(email) DO UPDATE SET at = excluded.at, source = excluded.source`).bind(e, now, source === "admin" ? "admin" : "checkout")]);
    } catch (err) { if (!noYesYet_(err)) throw err; return await run([optIn ? back() : out(false)]); }   // an update behind
  } catch (err) { if (noCampaignsYet_(err)) return { ok: false, notReady: true }; throw err; }
}
// { optedOut, source, at } for one address (optedOut false when it isn't on the list, or before 0117).
export async function getMarketingChoice(db, email) {
  const e = normalizeCustomerEmail_(email);
  if (!e) return { optedOut: false };
  try {
    const row = await db.prepare("SELECT optedOutAt, source FROM marketing_optouts WHERE email = ?").bind(e).first();
    return row ? { optedOut: true, source: row.source, at: row.optedOutAt } : { optedOut: false };
  } catch (err) { if (noCampaignsYet_(err)) return { optedOut: false }; throw err; }
}

// ---- Who a campaign goes to ---------------------------------------------------------------------------------------
// criteria (as the page sends it, cleaned here):
//   orgIds   []                       only customers with an order in one of these shops (and the next two count only
//                                      those shops' orders); [] = every shop
//   last     { mode: "any" | "olderThan" | "within" | "before", n, unit: "days" | "months", date }
//   orders   { mode: "any" | "atLeast" | "atMost" | "exactly", n }
//   extra    "a@b.com, c@d.com"       typed addresses, added whoever they are
//   onlyTyped true                     only the typed addresses (the rules above are ignored)
// Orders that count: not test orders, not voided. Customers: live ones (not archived, not merged away) with an email.
// Addresses on the opt-out list are always left out (and counted).
export function cleanAudience(c) {
  const src = c && typeof c === "object" ? c : {};
  const orgIds = [...new Set((Array.isArray(src.orgIds) ? src.orgIds : []).map(x => String(x || "").slice(0, 100)).filter(Boolean))].slice(0, 200);
  const l = src.last && typeof src.last === "object" ? src.last : {};
  const lastMode = ["olderThan", "within", "before"].includes(l.mode) ? l.mode : "any";
  const n = Math.round(Number(l.n));
  const last = lastMode === "any" ? { mode: "any" }
    : lastMode === "before" ? { mode: "before", date: isRealDay(String(l.date || "")) ? String(l.date) : "" }
    : { mode: lastMode, n: Number.isFinite(n) && n >= 1 && n <= 3650 ? n : 0, unit: l.unit === "months" ? "months" : "days" };
  const o = src.orders && typeof src.orders === "object" ? src.orders : {};
  const ordersMode = ["atLeast", "atMost", "exactly"].includes(o.mode) ? o.mode : "any";
  const on = Math.round(Number(o.n));
  const orders = ordersMode === "any" ? { mode: "any" } : { mode: ordersMode, n: Number.isFinite(on) && on >= 0 && on <= 100000 ? on : 0 };
  const extra = String(src.extra == null ? "" : src.extra).slice(0, 100000);
  return { orgIds, last, orders, extra, onlyTyped: src.onlyTyped === true };
}
export function audienceError(a) {
  if (a.onlyTyped) return splitEmails(a.extra).emails.length ? "" : "Type at least one address, or untick “Only these addresses”.";
  if ((a.last.mode === "olderThan" || a.last.mode === "within") && !a.last.n) return "Enter how many days or months ago the last order was.";
  if (a.last.mode === "before" && !a.last.date) return "Pick the date the last order was before.";
  return "";
}
// Midnight at the start of a local day, as an ISO instant (placedAt is stored in UTC).
function zonedMidnightIso_(day, timeZone) {
  const guess = new Date(day + "T00:00:00Z");
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(guess);
    const g = (t) => Number((parts.find(p => p.type === t) || {}).value);
    const asLocal = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"));
    return new Date(guess.getTime() - (asLocal - guess.getTime())).toISOString();
  } catch (e) { return guess.toISOString(); }
}
function cutoffIso_(last, now, timeZone) {
  if (last.mode === "before") return zonedMidnightIso_(last.date, timeZone);
  const d = new Date(now.getTime());
  if (last.unit === "months") d.setUTCMonth(d.getUTCMonth() - last.n); else d.setUTCDate(d.getUTCDate() - last.n);
  return d.toISOString();
}
export function splitEmails(text) {
  const out = [], bad = [], seen = new Set();
  for (const raw of String(text == null ? "" : text).split(/[\s,;]+/)) {
    const s = raw.trim().replace(/^<|>$/g, "");
    if (!s) continue;
    const e = normalizeCustomerEmail_(s);
    if (!e) { bad.push(s.slice(0, 200)); continue; }
    if (!seen.has(e)) { seen.add(e); out.push(e); }
  }
  return { emails: out, bad };
}

// { count, people: [{ email, name }] (at most `limit`, all of them when limit is 0), fromCustomers, typed, optedOut,
//   bad (typed text that isn't an address), tooMany } | { error } | { notReady }.
export async function campaignAudience(db, criteria, { now = new Date(), timeZone = "UTC", limit = 0 } = {}) {
  const a = cleanAudience(criteria);
  const err = audienceError(a);
  if (err) return { error: err };
  const binds = [];
  let ordersWhere = "COALESCE(o.isTest, 0) = 0 AND o.voidedAt IS NULL AND o.customerId IS NOT NULL";
  if (a.orgIds.length) { ordersWhere += ` AND o.orgId IN (${a.orgIds.map(() => "?").join(",")})`; binds.push(...a.orgIds); }
  const where = ["c.email <> ''", "c.mergedIntoId IS NULL", "c.archivedAt IS NULL"];
  const needOrders = a.orgIds.length || a.last.mode !== "any" || (a.orders.mode !== "any" && !(a.orders.mode === "atMost" || (a.orders.mode === "exactly" && a.orders.n === 0)));
  if (needOrders) where.push("s.n IS NOT NULL");
  if (a.last.mode !== "any") {
    where.push(a.last.mode === "within" ? "s.last >= ?" : "s.last < ?");
    binds.push(cutoffIso_(a.last, now, timeZone));
  }
  if (a.orders.mode === "atLeast") { where.push("COALESCE(s.n, 0) >= ?"); binds.push(a.orders.n); }
  else if (a.orders.mode === "atMost") { where.push("COALESCE(s.n, 0) <= ?"); binds.push(a.orders.n); }
  else if (a.orders.mode === "exactly") { where.push("COALESCE(s.n, 0) = ?"); binds.push(a.orders.n); }
  const sql = `WITH s AS (SELECT o.customerId AS customerId, count(*) AS n, max(o.placedAt) AS last FROM orders o WHERE ${ordersWhere} GROUP BY o.customerId)
    SELECT c.email AS email, c.name AS name, c.company AS company,
           EXISTS (SELECT 1 FROM marketing_optouts m WHERE m.email = c.email) AS out_
      FROM customers c LEFT JOIN s ON s.customerId = c.id
     WHERE ${where.join(" AND ")}
     ORDER BY c.email`;
  let rows;
  try { rows = a.onlyTyped ? [] : (await db.prepare(sql).bind(...binds).all()).results || []; }
  catch (e) { if (noCampaignsYet_(e) || /no such table: customers/i.test(String(e && e.message))) return { notReady: true, error: CAMPAIGNS_NOT_READY }; throw e; }
  const byEmail = new Map();
  let optedOut = 0;
  const outInRows = new Set();
  for (const r of rows) {
    if (Number(r.out_)) { optedOut++; outInRows.add(r.email); continue; }
    byEmail.set(r.email, { email: r.email, name: String(r.name || r.company || "") });
  }
  const fromCustomers = byEmail.size;
  const typed = splitEmails(a.extra);
  let typedAdded = 0;
  if (typed.emails.length) {
    const outSet = new Set(), names = new Map();
    // As one JSON list: thousands of addresses in two queries.
    const list = JSON.stringify(typed.emails);
    for (const r of (await db.prepare("SELECT email FROM marketing_optouts WHERE email IN (SELECT value FROM json_each(?))").bind(list).all()).results || []) outSet.add(r.email);
    for (const r of (await db.prepare("SELECT email, name, company FROM customers WHERE mergedIntoId IS NULL AND email IN (SELECT value FROM json_each(?))").bind(list).all()).results || []) {
      names.set(r.email, String(r.name || r.company || ""));
    }
    for (const e of typed.emails) {
      if (byEmail.has(e) || outInRows.has(e)) continue;   // already in (or already left out) by the criteria
      if (outSet.has(e)) { optedOut++; continue; }
      byEmail.set(e, { email: e, name: names.get(e) || "" });
      typedAdded++;
    }
  }
  const people = [...byEmail.values()];
  return { count: people.length, people: limit ? people.slice(0, limit) : people, fromCustomers, typed: typedAdded, optedOut,
    bad: typed.bad.slice(0, 20), tooMany: people.length > AUDIENCE_MAX };
}

// ---- The campaigns ------------------------------------------------------------------------------------------------
const tryJson_ = (s, d) => { try { const v = JSON.parse(s); return v && typeof v === "object" ? v : d; } catch (e) { return d; } };
// discount: { mode: "none" } | { mode: "shared", codeId } | { mode: "unique", kind, percent | amount, maxDiscount,
// orgId, expiresOn, prefix } — the unique codes' settings, made when the campaign starts.
export function cleanDiscount(d) {
  const src = d && typeof d === "object" ? d : {};
  if (src.mode === "shared") { const id = Number(src.codeId); return Number.isSafeInteger(id) && id > 0 ? { mode: "shared", codeId: id } : { mode: "none" }; }
  if (src.mode !== "unique") return { mode: "none" };
  const kind = src.kind === "amount" ? "amount" : "percent";
  const num = (v) => v === "" || v == null ? null : Number(v);
  return { mode: "unique", kind,
    percent: kind === "percent" ? num(src.percent) : null, amount: kind === "amount" ? num(src.amount) : null,
    maxDiscount: kind === "percent" ? num(src.maxDiscount) : null,
    orgId: src.orgId ? String(src.orgId).slice(0, 100) : null,
    expiresOn: isRealDay(String(src.expiresOn || "")) ? String(src.expiresOn) : null,
    prefix: String(src.prefix || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 12) };
}
function parseCampaign_(row, counts) {
  const c = counts || {}, held = row.held != null && ["scheduled", "sending"].includes(row.status);
  return { id: Number(row.id), name: row.name || "", subject: row.subject || "", preheader: row.preheader || "", theme: row.theme || "plain",
    design: tryJson_(row.designJson, { blocks: [] }), audience: cleanAudience(tryJson_(row.audienceJson, {})), discount: cleanDiscount(tryJson_(row.discountJson, {})),
    status: row.status, preparing: row.status === "scheduled" && !!row.startedAt, scheduledAt: row.scheduledAt || null, startedAt: row.startedAt || null, sentAt: row.sentAt || null,
    held, heldWhy: held ? tryJson_(row.held, {}).why || "restored" : "",   // waits for Go on (HELD_KEY)
    createdAt: row.createdAt, createdBy: row.createdBy || "", updatedAt: row.updatedAt,
    counts: { queued: Number(c.queued) || 0, sending: Number(c.sending) || 0, sent: Number(c.sent) || 0, failed: Number(c.failed) || 0, skipped: Number(c.skipped) || 0, unsure: Number(c.unsure) || 0,
      total: (Number(c.queued) || 0) + (Number(c.sending) || 0) + (Number(c.sent) || 0) + (Number(c.failed) || 0) + (Number(c.skipped) || 0) } };
}
async function countsFor_(db, ids) {
  const out = {};
  if (!ids.length) return out;
  const { results } = await db.prepare(`SELECT campaignId, status, count(*) AS n, sum(error = ?) AS unsure FROM email_campaign_recipients WHERE campaignId IN (SELECT value FROM json_each(?)) GROUP BY campaignId, status`).bind(UNSURE_SEND, JSON.stringify(ids)).all();
  for (const r of results || []) {
    const o = out[r.campaignId] = out[r.campaignId] || {};
    o[r.status] = Number(r.n) || 0;
    if (Number(r.unsure)) o.unsure = Number(r.unsure);   // counted among the failed ones too
  }
  return out;
}
// How many uses this campaign's codes have had: its shared code's uses since it started, or its own codes' uses.
async function codesUsed_(db, c) {
  try {
    if (c.discount.mode === "unique" && c.startedAt) {
      const r = await db.prepare(`SELECT count(*) AS n FROM discount_code_uses u JOIN discount_codes d ON d.id = u.codeId
        JOIN email_campaign_recipients r ON r.code = d.code AND r.campaignId = ? WHERE u.releasedAt IS NULL`).bind(c.id).first();
      return Number(r && r.n) || 0;
    }
    if (c.discount.mode === "shared" && c.startedAt) {
      const r = await db.prepare("SELECT count(*) AS n FROM discount_code_uses WHERE codeId = ? AND releasedAt IS NULL AND usedAt >= ?").bind(c.discount.codeId, c.startedAt).first();
      return Number(r && r.n) || 0;
    }
  } catch (e) { /* no discount tables: none */ }
  return 0;
}

// { campaigns, total } newest first; status "" = all.
export async function listCampaigns(db, { status = "", limit = 50, offset = 0 } = {}) {
  const lim = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50)), off = Math.max(0, Math.floor(Number(offset)) || 0);
  const ok = ["draft", "scheduled", "sending", "sent", "canceled"].includes(status);
  try {
    const w = ok ? " WHERE status = ?" : "";
    const b = ok ? [status] : [];
    const [{ results }, tot] = await Promise.all([
      db.prepare(`SELECT *, ${heldValue_} AS held FROM email_campaigns${w} ORDER BY updatedAt DESC, id DESC LIMIT ? OFFSET ?`).bind(...b, lim, off).all(),
      db.prepare(`SELECT count(*) AS n FROM email_campaigns${w}`).bind(...b).first(),
    ]);
    const rows = results || [];
    const counts = await countsFor_(db, rows.map(r => r.id));
    const list = rows.map(r => parseCampaign_(r, counts[r.id]));
    for (const c of list) { c.codesUsed = await codesUsed_(db, c); delete c.design; }
    return { campaigns: list, total: Number(tot && tot.n) || 0 };
  } catch (e) { if (noCampaignsYet_(e)) return { campaigns: [], total: 0, notReady: true }; throw e; }
}
export async function getCampaign(db, id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  try {
    const row = await db.prepare(`SELECT *, ${heldValue_} AS held FROM email_campaigns WHERE id = ?`).bind(n).first();
    if (!row) return null;
    const c = parseCampaign_(row, (await countsFor_(db, [n]))[n]);
    c.codesUsed = await codesUsed_(db, c);
    if (c.counts.unsure) {
      c.unsure = ((await db.prepare("SELECT email FROM email_campaign_recipients WHERE campaignId = ? AND status = 'failed' AND error = ? ORDER BY id LIMIT 100").bind(n, UNSURE_SEND).all()).results || []).map(r => r.email);
    }
    return c;
  } catch (e) { if (noCampaignsYet_(e)) return null; throw e; }
}

// A new campaign (no id) or a change to a draft or scheduled one (a scheduled one goes back to draft unless it is
// scheduled again). { campaign } | { error } | { notReady }.
export async function saveCampaign(db, input, { actor = "", now = new Date().toISOString() } = {}) {
  const p = input && typeof input === "object" ? input : {};
  const Rr = R();
  const themeKey = Rr.THEMES[p.theme] ? p.theme : "plain";
  // Refused, not cut: a page cut in the middle loses its end without anyone being told.
  if (p.design && typeof p.design.html === "string" && p.design.html.length > Rr.RAW_MAX) {
    return { error: `This HTML is too long (${p.design.html.length.toLocaleString("en-US")} characters; at most ${Rr.RAW_MAX.toLocaleString("en-US")}). Pictures pasted into it as text are the usual reason: use their web addresses instead.` };
  }
  const design = Rr.normalizeDesign(p.design);
  const designJson = JSON.stringify(design);
  if (designJson.length > 400000) return { error: "This email is too big. Take out some blocks or shorten the HTML." };
  const fields = {
    name: String(p.name == null ? "" : p.name).trim().slice(0, 120),
    subject: String(p.subject == null ? "" : p.subject).replace(/[\r\n]+/g, " ").trim().slice(0, 200),
    preheader: String(p.preheader == null ? "" : p.preheader).replace(/[\r\n]+/g, " ").trim().slice(0, 200),
    theme: themeKey, designJson,
    audienceJson: JSON.stringify(cleanAudience(p.audience)),
    discountJson: JSON.stringify(cleanDiscount(p.discount)),
  };
  const id = p.id == null || p.id === "" ? 0 : Number(p.id);
  try {
    if (!id) {
      const r = await db.prepare(`INSERT INTO email_campaigns (name, subject, preheader, theme, designJson, audienceJson, discountJson, status, createdAt, createdBy, updatedAt)
                                  VALUES (?,?,?,?,?,?,?, 'draft', ?, ?, ?)`)
        .bind(fields.name, fields.subject, fields.preheader, fields.theme, fields.designJson, fields.audienceJson, fields.discountJson, now, String(actor || "").slice(0, 200), now).run();
      return { campaign: await getCampaign(db, r.meta.last_row_id) };
    }
    if (!Number.isSafeInteger(id) || id < 1) return { error: "That campaign wasn't found." };
    const r = await db.prepare(`UPDATE email_campaigns SET name=?, subject=?, preheader=?, theme=?, designJson=?, audienceJson=?, discountJson=?, updatedAt=?,
                                       status = 'draft', scheduledAt = NULL
                                 WHERE id = ? AND status IN ('draft','scheduled') AND startedAt IS NULL`)
      .bind(fields.name, fields.subject, fields.preheader, fields.theme, fields.designJson, fields.audienceJson, fields.discountJson, now, id).run();
    if (!(Number(r && r.meta && r.meta.changes) > 0)) {
      const c = await getCampaign(db, id);
      return { error: c ? "This campaign has been sent or is sending, so it can't change. Copy it to make a new one." : "That campaign wasn't found." };
    }
    await letGo_(db, id);   // a draft: nothing goes by itself
    return { campaign: await getCampaign(db, id) };
  } catch (e) { if (noCampaignsYet_(e)) return { error: CAMPAIGNS_NOT_READY, notReady: true }; throw e; }
}

// Only a campaign that never started (a draft, or canceled before it began) can be deleted.
export async function deleteCampaign(db, id) {
  const n = Number(id);
  try {
    const r = await db.prepare("DELETE FROM email_campaigns WHERE id = ? AND startedAt IS NULL AND status IN ('draft','canceled','scheduled')").bind(n).run();
    if (Number(r && r.meta && r.meta.changes) > 0) { await letGo_(db, n); return { ok: true }; }
    return { error: (await getCampaign(db, n)) ? "This campaign has started sending, so it's kept for the record." : "That campaign wasn't found." };
  } catch (e) { if (noCampaignsYet_(e)) return { error: CAMPAIGNS_NOT_READY, notReady: true }; throw e; }
}
export async function copyCampaign(db, id, { actor = "", now = new Date().toISOString() } = {}) {
  const c = await getCampaign(db, id);
  if (!c) return { error: "That campaign wasn't found." };
  return saveCampaign(db, { name: (c.name || "Campaign") + " (copy)", subject: c.subject, preheader: c.preheader, theme: c.theme, design: c.design,
    audience: c.audience, discount: c.discount }, { actor, now });
}

// US rules for marketing email (CAN-SPAM) want the sender's postal address in every one. It is the Business profile's
// address, which every campaign ends with (email.js businessBlock_). Without it a campaign can't be scheduled, sent or
// gone on with, and one already under way waits; a test to yourself can still go. "-", "TBD" or "n/a" isn't an address.
export const NO_POSTAL_ADDRESS = "Add your business postal address first (Global settings → Business profile). Marketing emails have to show one, so campaigns can't be sent without it.";
export const isPostalAddress = (v) => (String(v == null ? "" : v).match(/[\p{L}\p{N}]/gu) || []).length >= 8;
// Read so that a database that can't answer stops the caller, never reads as "no address".
async function savedPostalAddress_(db) {
  const saved = tryJson_(await getSettingRaw(db, "business"), {});
  return isPostalAddress(saved.mailingAddress);
}

// What a campaign needs before it can be scheduled or sent: "" when it's ready.
export function campaignNotReady(c) {
  if (!c.subject) return "Give the email a subject.";
  const d = c.design || {};
  const raw = d.html != null && String(d.html).trim();
  if (!raw && !(Array.isArray(d.blocks) && d.blocks.length)) return "The email is empty. Add some blocks.";
  if (raw && !R().rawHasWords(d.html)) return "The email is empty: its HTML has no words or pictures that can go in an email. Check it on the HTML tab.";
  if (c.discount.mode === "unique") {
    if (c.discount.kind === "percent" && !(c.discount.percent > 0 && c.discount.percent <= 100)) return "Enter the percent off for the codes.";
    if (c.discount.kind === "amount" && !(c.discount.amount > 0)) return "Enter the amount off for the codes.";
  }
  return audienceError(c.audience);
}

// Schedule (at: an ISO time in the future) or send now (at: null): checks it, then a scheduled one waits; one sent
// now is started at once (startCampaign_). { campaign } | { error }.
export async function scheduleCampaign(env, id, at, { now = new Date() } = {}) {
  const db = env.DB;
  const c = await getCampaign(db, id);
  if (!c) return { error: "That campaign wasn't found." };
  if (!["draft", "scheduled"].includes(c.status) || c.startedAt) return { error: "This campaign has already been sent." };
  const notReady = campaignNotReady(c) || (await savedPostalAddress_(db) ? "" : NO_POSTAL_ADDRESS);
  if (notReady) return { error: notReady };
  if (c.discount.mode === "shared") {
    const code = await getDiscountCode(db, c.discount.codeId);
    if (!code) return { error: "The campaign's discount code wasn't found. Pick another." };
    if (code.status !== "active") return { error: `The code ${code.code} isn't usable now (${code.status === "off" ? "switched off" : code.status === "expired" ? "expired" : "used up"}). Pick another.` };
  }
  if (at) {
    const when = new Date(at);
    if (isNaN(when) || when.getTime() < now.getTime() + 60000) return { error: "Pick a time at least a minute from now." };
    if (when.getTime() > now.getTime() + 366 * 86400000) return { error: "Pick a time within the next year." };
    await db.prepare("UPDATE email_campaigns SET status = 'scheduled', scheduledAt = ?, updatedAt = ? WHERE id = ? AND status IN ('draft','scheduled') AND startedAt IS NULL")
      .bind(when.toISOString(), now.toISOString(), c.id).run();
    await letGo_(db, c.id);
    return { campaign: await getCampaign(db, c.id) };
  }
  const started = await startCampaign_(env, c, now);
  if (started.error) return started;
  await letGo_(db, c.id);
  return { campaign: await getCampaign(db, c.id) };
}
// "Go on" with a campaign that waits for it (HELD_KEY): it carries on from what is known. A scheduled one whose time has
// passed is started here, as Send now does. { campaign, resumed } | { error }.
export async function resumeCampaign(env, id, now = new Date()) {
  const db = env.DB, c = await getCampaign(db, id);
  if (!c) return { error: "That campaign wasn't found." };
  if (!["scheduled", "sending"].includes(c.status)) return { error: "Only a scheduled campaign, or one still sending, can go on." };
  if (!c.held) return { campaign: c, resumed: false };   // someone else pressed it first
  if (!(await savedPostalAddress_(db))) return { error: NO_POSTAL_ADDRESS };
  if (c.status === "scheduled" && !c.startedAt && !(Date.parse(c.scheduledAt) > now.getTime())) {
    if (!(await campaignMailer(env).catch(() => null))) return { error: "Email isn't set up yet, so nothing can be sent." };
    const started = await startCampaign_(env, c, now);   // still held meanwhile, so no other run takes it
    if (started.error) {
      const is = await getCampaign(db, c.id);
      return is && is.startedAt ? { campaign: is, resumed: false } : started;   // someone else's press started it
    }
  }
  const r = await letGo_(db, c.id);
  return { campaign: await getCampaign(db, c.id), resumed: Number(r && r.meta && r.meta.changes) > 0 };
}
export async function cancelCampaign(db, id, now = new Date().toISOString()) {
  const n = Number(id);
  try {
    const r = await db.prepare("UPDATE email_campaigns SET status = 'canceled', updatedAt = ? WHERE id = ? AND status IN ('scheduled','sending')").bind(now, n).run();
    if (!(Number(r && r.meta && r.meta.changes) > 0)) return { error: (await getCampaign(db, n)) ? "Only a scheduled campaign, or one still sending, can be canceled." : "That campaign wasn't found." };
    // The emails not sent yet aren't: marked skipped, so the counts say so.
    await db.prepare("UPDATE email_campaign_recipients SET status = 'skipped', error = 'Canceled' WHERE campaignId = ? AND status = 'queued'").bind(n).run();
    await letGo_(db, n);
    return { ok: true, campaign: await getCampaign(db, n) };
  } catch (e) { if (noCampaignsYet_(e)) return { error: CAMPAIGNS_NOT_READY, notReady: true }; throw e; }
}

// Starting: the audience as it is now becomes the recipient list (and each person's own code, for unique codes),
// then the campaign is 'sending'. One conditional UPDATE claims the start, so two runners can't both build the list;
// updatedAt says it is still being worked on. Every step can be done again without doubling anyone (one row per address,
// a code already made is used), so a start cut off partway carries on from what is there.
// { ok, count } | { error } | { busy } (another run has it) | { more } (this run's queries are used up; a later one carries on).
async function startCampaign_(env, c, now) {
  const db = env.DB, resumed = !!c.startedAt, began = resumed ? c.startedAt : now.toISOString();
  const left = () => typeof db.queriesLeft === "function" ? db.queriesLeft() : Infinity;
  const t0 = Date.now(), at = () => new Date(now.getTime() + 1 + Date.now() - t0).toISOString();   // never startedAt itself: that means free to take
  if (resumed) {
    const take = await db.prepare("UPDATE email_campaigns SET updatedAt = ? WHERE id = ? AND status = 'scheduled' AND startedAt = ? AND updatedAt = ?").bind(at(), c.id, began, c.updatedAt).run();
    if (!(Number(take && take.meta && take.meta.changes) > 0)) return { busy: true };
  }
  const timeZone = await resolveTimeZone(env).catch(() => "UTC");
  const aud = await campaignAudience(db, c.audience, { now: new Date(began), timeZone });
  // Picked up again with people on the list already: whatever the audience says now, those still go.
  if (!(resumed && c.counts.total)) {
    const no = aud.error ? aud.error : !aud.count ? "No one matches who this campaign is for (after leaving out anyone who unsubscribed)."
      : aud.tooMany ? `That's ${aud.count.toLocaleString("en-US")} people; one campaign goes to at most ${AUDIENCE_MAX.toLocaleString("en-US")}. Narrow who gets it.` : "";
    if (no) { if (resumed) await undoStart_(db, c.id); return { error: no }; }
  }
  if (!resumed) {
    const claim = await db.prepare("UPDATE email_campaigns SET status = 'scheduled', startedAt = ?, updatedAt = ? WHERE id = ? AND status IN ('draft','scheduled') AND startedAt IS NULL")
      .bind(began, at(), c.id).run();
    if (!(Number(claim && claim.meta && claim.meta.changes) > 0)) return { error: "This campaign has already started." };
  }
  // Only while it is still being got ready: canceled meanwhile, nobody more is added.
  const stillOn = "EXISTS (SELECT 1 FROM email_campaigns WHERE id = ? AND status = 'scheduled' AND startedAt IS NOT NULL)";
  const people = aud.people || [];
  for (let i = 0; i < people.length; i += 1000) {
    await db.prepare(`INSERT OR IGNORE INTO email_campaign_recipients (campaignId, email, name, code, status)
      SELECT ?, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), '', 'queued' FROM json_each(?) j WHERE ${stillOn} ORDER BY j.key`)
      .bind(c.id, JSON.stringify(people.slice(i, i + 1000).map(p => [p.email, p.name.slice(0, 200)])), c.id).run();
  }
  if (c.discount.mode === "unique") {
    const note = ("Campaign: " + (c.name || c.subject)).slice(0, 200);
    // Codes a start that was cut off had made but not yet put on the list (they carry its start time and note).
    if (resumed) await db.prepare(`UPDATE email_campaign_recipients AS r SET code = d.code FROM discount_codes d
      WHERE r.campaignId = ? AND r.code = '' AND d.email = r.email AND d.createdAt = ? AND d.note = ?
        AND NOT EXISTS (SELECT 1 FROM email_campaign_recipients x WHERE x.code = d.code)`).bind(c.id, began, note).run();
    const need = ((await db.prepare("SELECT email FROM email_campaign_recipients WHERE campaignId = ? AND code = '' ORDER BY id").bind(c.id).all()).results || []).map(r => r.email);
    for (let i = 0; i < need.length; i += DISCOUNT_CODES_BULK_MAX) {
      if (left() < 8) {
        await db.prepare("UPDATE email_campaigns SET updatedAt = ? WHERE id = ? AND status = 'scheduled'").bind(began, c.id).run();   // free for the next run at once
        return { more: true };
      }
      const r = await createDiscountCodesForEmails(db, { emails: need.slice(i, i + DISCOUNT_CODES_BULK_MAX), prefix: c.discount.prefix, kind: c.discount.kind, percent: c.discount.percent,
        amount: c.discount.amount, maxDiscount: c.discount.maxDiscount, orgId: c.discount.orgId, expiresOn: c.discount.expiresOn, note }, { actor: c.createdBy, now: began });
      if (r && r.error) { await undoStart_(db, c.id); return { error: "The codes weren't made: " + r.error }; }
      await db.batch([
        db.prepare(`UPDATE email_campaign_recipients AS r SET code = json_extract(j.value, '$.code') FROM json_each(?) j
          WHERE r.campaignId = ? AND r.email = json_extract(j.value, '$.email') AND r.code = ''`).bind(JSON.stringify((r && r.codes) || []), c.id),
        db.prepare("UPDATE email_campaigns SET updatedAt = ? WHERE id = ? AND status = 'scheduled'").bind(at(), c.id),
      ]);
    }
  }
  const go = await db.prepare("UPDATE email_campaigns SET status = 'sending', updatedAt = ? WHERE id = ? AND status = 'scheduled' AND startedAt = ?").bind(at(), c.id, began).run();
  if (!(Number(go && go.meta && go.meta.changes) > 0)) return { canceled: true, error: "This campaign was canceled while it was getting ready." };
  return { ok: true, count: people.length };
}
// Back to a draft that never started (nothing has been sent yet, so its list goes too).
async function undoStart_(db, id) {
  await db.batch([
    db.prepare("DELETE FROM email_campaign_recipients WHERE campaignId = ? AND EXISTS (SELECT 1 FROM email_campaigns WHERE id = ? AND status = 'scheduled')").bind(id, id),
    db.prepare("UPDATE email_campaigns SET status = 'draft', startedAt = NULL WHERE id = ? AND status = 'scheduled'").bind(id),
  ]);
}

// ---- Sending ------------------------------------------------------------------------------------------------------
const firstName_ = (name) => String(name || "").trim().split(/\s+/)[0] || "";
const cmpLongDate_ = (day) => { try { return new Date(day + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }); } catch (e) { return day; } };
const cmpDesktop_ = (env) => String((env && env.EDITION) || "").trim().toLowerCase() === "desktop";
function siteBase_(env) {
  const root = String((env && env.ROOT_DOMAIN) || "").trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  return cmpDesktop_(env) || !root ? "" : "https://" + root;
}
// The banner's picture: on the web a link to the site's copy; in the desktop program (no site anyone can open) the
// picture itself, attached to the email and shown from it (cid:). Read once per run.
async function bannerArt_(env, themeKey, cache) {
  if (cache.has(themeKey)) return cache.get(themeKey);
  let art = null;
  if (cmpDesktop_(env)) {
    try {
      if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
        const res = await env.ASSETS.fetch(new Request("http://localhost/email-art/" + themeKey + ".png"));
        if (res.ok) {
          const bytes = new Uint8Array(await res.arrayBuffer());
          let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          art = { url: "cid:art-" + themeKey, attachment: { filename: themeKey + ".png", contentType: "image/png", contentBase64: btoa(bin), cid: "art-" + themeKey } };
        }
      }
    } catch (e) { art = null; }
  } else {
    const base = siteBase_(env);
    art = base ? { url: base + "/email-art/" + themeKey + ".png" } : null;
  }
  cache.set(themeKey, art);
  return art;
}
// The footer every campaign email ends with: the business block (email.js fills %%FOOTER_*%%) and how to stop them.
async function footerFor_(env, email) {
  const R0 = R();
  if (cmpDesktop_(env)) {
    return { html: "%%FOOTER_HTML%%<br>You're getting this because you're a customer. Don't want these emails? Reply with UNSUBSCRIBE.",
      text: "%%FOOTER_TEXT%%\nYou're getting this because you're a customer. Don't want these emails? Reply with UNSUBSCRIBE.", listUnsubscribe: "" };
  }
  const token = await unsubscribeToken(env, email).catch(() => "");
  const base = siteBase_(env);
  const link = token && base ? `${base}/api/unsubscribe?e=${encodeURIComponent(email)}&t=${token}` : "";
  return { html: "%%FOOTER_HTML%%<br>You're getting this because you're a customer. " + (link ? `<a href="${R0.esc(link)}" style="color:#6b6558;">Unsubscribe</a>` : "Reply with UNSUBSCRIBE to stop these emails."),
    text: "%%FOOTER_TEXT%%\nYou're getting this because you're a customer. " + (link ? "Unsubscribe: " + link : "Reply with UNSUBSCRIBE to stop these emails."),
    listUnsubscribe: link ? `<${link}>` : "" };
}
// One email for one person: { to, subject, html, text, attachments, listUnsubscribe }.
export async function buildCampaignEmail(env, c, person, { artCache = new Map(), shared = null, business = "" } = {}) {
  const Rr = R();
  const art = await bannerArt_(env, c.theme, artCache);
  const footer = await footerFor_(env, person.email);
  const code = person.code || (shared ? shared.code : "");
  const codeInfo = shared || (person.codeInfo || null);
  const vars = { name: person.name || "", firstName: firstName_(person.name), code, business, shop: business,
    codeLabel: code && codeInfo ? codeInfo.label : "", expires: code && codeInfo && codeInfo.expiresOn ? cmpLongDate_(codeInfo.expiresOn) : "" };
  const out = Rr.render({ theme: c.theme, design: c.design, vars, preheader: c.preheader, subject: c.subject,
    shopUrl: siteBase_(env), assetBase: siteBase_(env), artUrl: () => art ? art.url : "", footerHtml: footer.html, footerText: footer.text });
  return { to: person.email, subject: Rr.merge(c.subject, vars, false), html: out.html, text: out.text,
    attachments: art && art.attachment && /cid:art-/.test(out.html) ? [art.attachment] : [], listUnsubscribe: footer.listUnsubscribe };
}

// A test send of a campaign (as it is now, saved or not) to one address — the owner's, usually.
export async function sendCampaignTest(env, c, to) {
  const email = normalizeCustomerEmail_(to);
  if (!email) return { error: "Enter the address to send the test to." };
  if (!(await emailCanSend(env))) return { error: "Email isn't set up yet." };
  const business = ((await getBusinessProfile(env.DB).catch(() => null)) || {}).name || "";
  let shared = null;
  if (c.discount && c.discount.mode === "shared") { const code = await getDiscountCode(env.DB, c.discount.codeId).catch(() => null); if (code) shared = code; }
  const sample = c.discount && c.discount.mode === "unique" ? { code: "SAMPLE-CODE", codeInfo: { label: sampleLabel_(c.discount), expiresOn: c.discount.expiresOn } } : {};
  const msg = await buildCampaignEmail(env, c, { email, name: "", ...sample }, { shared, business });
  const ok = await sendCampaignEmail(env, { ...msg, subject: "[Test] " + msg.subject });
  return ok ? { ok: true, sentTo: email } : { error: "The test couldn't be sent. Check the email settings (Global settings → Email)." };
}
function sampleLabel_(d) {
  if (d.kind === "amount") return "$" + Number(d.amount || 0).toFixed(2) + " off";
  return String(Number(d.percent || 0)) + "% off" + (d.maxDiscount ? ", up to $" + Number(d.maxDiscount).toFixed(2) : "");
}

// ---- How fast ------------------------------------------------------------------------------------------------------
// Emails one unattended run sends, and one request from the open page. On the web the unattended run is hourly and must
// stay within our Free plan budgets of 50 outside requests, 50 database calls and limited computing time.
// Resend takes 50 emails in one request, so it goes furthest. A shop's own mailbox keeps to 20 whatever the plan:
// mailbox providers have daily limits of their own. WORKERS_PLAN=paid (db.js workersQueryLimit) allows more.
export function campaignPace(env, via) {
  if (cmpDesktop_(env)) return { perRun: 20, perPage: 15, everyMinutes: 1 };
  const paid = workersQueryLimit(env) > 50;
  const perRun = via === "resend" ? (paid ? 500 : 100) : via === "cloudflare" ? (paid ? 200 : 40) : 20;
  return { perRun, perPage: via === "resend" ? 50 : 15, everyMinutes: 60 };
}
async function readPause_(db) {
  try { const p = JSON.parse((await getSettingRaw(db, PAUSE_KEY)) || "null"); return p && p.until ? p : null; }
  catch (e) { return null; }
}
// When a campaign that is getting ready or sending should be done, for its page (a scheduled one has only `paused`, while
// there is no postal address): { finishAt (with the page closed),
// perRun, everyMinutes, pageFaster, paused ({ why, until } while the email service won't take more; why "address" while
// the business has no postal address), sentToday,
// resendDays (how long 100 a day, Resend's free plan, would take) }. null when there is nothing to say.
export async function campaignOutlook(env, c, now = new Date()) {
  if (!c || c.held || !["scheduled", "sending"].includes(c.status)) return null;
  const db = env.DB, mailer = await campaignMailer(env).catch(() => null);
  if (!mailer || (!c.startedAt && isPostalAddress(mailer.postalAddress))) return null;
  const pace = campaignPace(env, mailer.via), mine = c.counts.queued + c.counts.sending;
  // Campaigns that started before this one go first.
  const before = await db.prepare(`SELECT count(*) AS n FROM email_campaign_recipients r JOIN email_campaigns k ON k.id = r.campaignId
    WHERE r.status = 'queued' AND k.status = 'sending' AND NOT ${heldSql_("k")} AND (k.startedAt < ? OR (k.startedAt = ? AND k.id < ?))`).bind(c.startedAt, c.startedAt, c.id).first();
  const saved = await readPause_(db), paused = !isPostalAddress(mailer.postalAddress) ? { why: "address", until: null }
    : saved && Date.parse(saved.until) > now.getTime() ? { why: saved.why, until: saved.until } : null;
  const out = { perRun: pace.perRun, everyMinutes: pace.everyMinutes, pageFaster: true, paused, finishAt: null, sentToday: 0,
    resendDays: mailer.via === "resend" && mine > 100 ? Math.ceil(mine / 100) : 0 };
  if (paused && paused.why !== "soon") {
    const day = await db.prepare("SELECT count(*) AS n FROM email_campaign_recipients WHERE status = 'sent' AND sentAt >= ?").bind(new Date(now.getTime() - 86400000).toISOString()).first();
    out.sentToday = Number(day && day.n) || 0;
    return out;
  }
  if (c.preparing) return out;   // how many it goes to isn't known yet
  let runs = Math.max(1, Math.ceil(((Number(before && before.n) || 0) + mine) / pace.perRun));
  if (pace.everyMinutes === 1) { out.finishAt = new Date(now.getTime() + runs * 60000).toISOString(); return out; }
  // Hour by hour, leaving out the two hours a day the roll-up and the housekeeping have to themselves (src/worker.js).
  const timeZone = await resolveTimeZone(env).catch(() => "UTC"), busy = [digestHour(env), housekeepingHour(env)];
  let t = Math.floor(now.getTime() / 3600000) * 3600000;
  while (runs > 0) { t += 3600000; if (!busy.includes(localHour(new Date(t), timeZone))) runs--; }
  out.finishAt = new Date(t).toISOString();
  return out;
}
// The database for one request from the campaign page: counted, and kept well inside the Free plan's allowance (the
// sign-in and the rest of the request need some of it).
export function campaignPageEnv(env) {
  return { ...env, DB: runDatabase(env.DB, { max: workersQueryLimit(env) - 15 }) };
}

// ---- The queue -----------------------------------------------------------------------------------------------------
// A send key: how the group was sent (b: one request for all; s: one each; x: one each, through a service that can't
// be asked twice), the campaign, when it was first taken, and a random part.
const sendKey_ = (mode, id, ms) => `cmp-${mode}-${id}-${ms.toString(36)}-${crypto.randomUUID().slice(0, 13)}`;
const readSendKey_ = (k) => { const m = /^cmp-([bsx])-\d+-([0-9a-z]+)-/.exec(String(k || "")); return m ? { mode: m[1], at: parseInt(m[2], 36) } : null; };

// One run of the queue: starts scheduled campaigns that are due (or picks up a start that was cut off), settles emails
// an earlier run left behind, then sends up to `limit` queued emails (oldest campaign first; `page`: the smaller number
// an open page asks for). { started, sent, failed, finished, unsure, paused } — never throws for one bad email.
export async function runCampaignQueue(env, { limit = null, page = false, now = new Date(), campaignId = null } = {}) {
  const out = { started: 0, sent: 0, failed: 0, finished: 0 };
  if (!env || !env.DB) return out;
  env = { ...env, DB: runDatabase(env.DB, { max: workersQueryLimit(env) }) };
  const db = env.DB, t0 = Date.now(), at = () => new Date(now.getTime() + Date.now() - t0);
  const mailer = await campaignMailer(env).catch(() => null);
  if (!mailer) return { ...out, noEmail: true };
  const stale = new Date(now.getTime() - LIST_STALE_MS).toISOString();
  let due;
  try {
    due = (await db.prepare(`SELECT id FROM email_campaigns WHERE status = 'scheduled' AND NOT ${heldSql_("email_campaigns")} AND ((startedAt IS NULL AND scheduledAt <= ?) OR (startedAt IS NOT NULL AND (updatedAt <= ? OR updatedAt = startedAt)))
      ORDER BY COALESCE(startedAt, scheduledAt), id LIMIT 5`).bind(now.toISOString(), stale).all()).results || [];
  } catch (e) { if (noCampaignsYet_(e)) return out; throw e; }
  // No postal address (taken out since, or a campaign from before one was asked for): nothing starts or goes out.
  const noAddress = !isPostalAddress(mailer.postalAddress);
  if (noAddress && await savedPostalAddress_(db)) return out;   // the mailer couldn't read it just now: the next run can
  if (!noAddress && await getSettingRaw(db, ASKED_KEY)) {
    // There is one again. A campaign whose time is long past isn't sent without asking: it waits for Go on.
    const late = await db.prepare(`INSERT OR IGNORE INTO global_settings (key, value) SELECT '${HELD_KEY}' || id, json_object('at', ?, 'why', 'late')
      FROM email_campaigns WHERE status = 'scheduled' AND startedAt IS NULL AND scheduledAt < ?`).bind(now.toISOString(), new Date(now.getTime() - LATE_MS).toISOString()).run();
    if (Number(late && late.meta && late.meta.changes) > 0) await recordSystemIssue(db, "campaign_failed",
      "The time of an email campaign passed while your business postal address was missing, so it wasn't sent. Open it on the Email campaigns page and press Go on, or cancel it.").catch(() => {});
    await db.prepare("DELETE FROM global_settings WHERE key = ?").bind(ASKED_KEY).run();
  }
  for (const d of noAddress ? [] : due) {
    if (db.queriesLeft() < 30) break;   // the next run starts it
    const c = await getCampaign(db, d.id);
    if (!c || c.held) continue;
    const r = await startCampaign_(env, c, now);
    if (r.ok) out.started++;
    else if (r.error && !r.canceled) {
      // Couldn't start (no one matches any more, a code gone): back to a draft, and the owner hears about it.
      await db.prepare("UPDATE email_campaigns SET status = 'draft', scheduledAt = NULL, updatedAt = ? WHERE id = ? AND status IN ('scheduled','draft') AND startedAt IS NULL").bind(now.toISOString(), c.id).run();
      await recordSystemIssue(db, "campaign_failed", (c.name || c.subject || "Campaign") + ": " + r.error).catch(() => {});
    }
  }

  const pace = campaignPace(env, mailer.via), artCache = new Map(), shares = new Map();
  let room = Math.max(1, Math.min(500, Math.floor(Number(limit)) || (page ? pace.perPage : pace.perRun))), stop = false;
  const paused = await readPause_(db);
  const resting = noAddress || (!!paused && Date.parse(paused.until) > now.getTime());
  if (resting) out.paused = noAddress ? "address" : paused.why;
  if (noAddress) {
    // Campaigns under way, and those whose time has come, wait for it. Said once.
    const waiting = await db.prepare("SELECT 1 AS n FROM email_campaigns WHERE (status = 'sending' OR (status = 'scheduled' AND (startedAt IS NOT NULL OR scheduledAt <= ?))) AND NOT " + heldSql_("email_campaigns") + " LIMIT 1").bind(now.toISOString()).first();
    if (waiting && !(await getSettingRaw(db, ASKED_KEY))) {
      await setSettingRaw(db, ASKED_KEY, now.toISOString());
      await recordSystemIssue(db, "campaign_failed", "Email campaigns are waiting. " + NO_POSTAL_ADDRESS);
    }
  }

  // What became of the emails taken: [id, status, error]. A row already marked UNSURE_SEND by a run that thought this one
  // was cut off is put right. One put back in the queue is skipped instead when the campaign was canceled meanwhile.
  const settle = async (rows) => {
    if (!rows.length) return;
    await db.prepare(`UPDATE email_campaign_recipients AS r SET
        status = CASE WHEN j.s = 'queued' AND (SELECT status FROM email_campaigns WHERE id = r.campaignId) = 'canceled' THEN 'skipped' ELSE j.s END,
        error = j.e, sentAt = CASE WHEN j.s = 'queued' THEN NULL ELSE ? END
      FROM (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS s, json_extract(value, '$[2]') AS e FROM json_each(?)) j
      WHERE r.id = j.id AND (r.status = 'sending' OR r.error = ?)`).bind(at().toISOString(), JSON.stringify(rows), UNSURE_SEND).run();
    for (const r of rows) { if (r[1] === "sent") out.sent++; else if (r[1] === "failed") out.failed++; }
  };
  const pause = async (r) => {
    stop = true; out.paused = r.wait;
    const until = new Date(at().getTime() + (r.wait === "soon" ? 2 : 50) * 60000).toISOString();
    await setSettingRaw(db, PAUSE_KEY, JSON.stringify({ until, why: r.wait, at: at().toISOString() }));
    // A key or domain that is refused, or a used-up month, needs someone to act: said once, not every hour.
    if ((r.wait === "refused" || r.wait === "month") && !(paused && paused.why === r.wait)) await recordSystemIssue(db, "campaign_failed", "Email campaigns are waiting: " + r.error);
  };
  // Sends the rows one group took. Anyone who has unsubscribed since the campaign started is skipped. `again`: a group an
  // earlier run left behind, which may have gone then: told to wait, it keeps its key rather than going back in the queue.
  const sendGroup = async (c, taken, key, again = false) => {
    const putBack = (list) => { if (!again) done.push(...list.map(x => [x.id, "queued", ""])); };
    const done = taken.filter(r => Number(r.out_)).map(r => [r.id, "skipped", "Unsubscribed"]), ready = [];
    if (c.discount.mode === "shared" && !shares.has(c.id)) shares.set(c.id, await getDiscountCode(db, c.discount.codeId).catch(() => null));
    const codeInfo = c.discount.mode === "unique" ? { label: sampleLabel_(c.discount), expiresOn: c.discount.expiresOn } : null;
    for (const r of taken) {
      if (Number(r.out_)) continue;
      try { ready.push({ id: r.id, msg: await buildCampaignEmail(env, c, { email: r.email, name: r.name, code: r.code, codeInfo }, { artCache, shared: shares.get(c.id) || null, business: mailer.businessName }) }); }
      catch (e) { done.push([r.id, "failed", String((e && e.message) || e).slice(0, 200)]); }
    }
    let mode = readSendKey_(key).mode, singles = ready, wait = null;
    if (mode === "b" && ready.length) {
      const r = await mailer.many(ready.map(x => x.msg), key);
      singles = [];
      if (r.ok) done.push(...ready.map(x => [x.id, "sent", ""]));
      else if (r.unknown) stop = true;                      // left as taken: a later run asks again with this key
      else if (r.wait) { wait = r; putBack(ready); }
      else {
        // Something in it was refused, so none of it went. The first few go one at a time, so only the bad one fails.
        singles = ready.slice(0, 20); mode = "s"; stop = true;
        done.push(...ready.slice(20).map(x => [x.id, "queued", ""]));
        key = sendKey_("s", c.id, at().getTime());
        await db.prepare("UPDATE email_campaign_recipients SET error = ? WHERE status = 'sending' AND id IN (SELECT value FROM json_each(?))").bind(key, JSON.stringify(singles.map(x => x.id))).run();
      }
    }
    for (const x of singles) {
      if (wait) { putBack([x]); continue; }
      const r = await mailer.one(x.msg, mode === "s" ? key + "/" + x.id : "");
      if (r.ok) done.push([x.id, "sent", ""]);
      else if (r.wait) { wait = r; putBack([x]); }
      else if (r.unsure) { done.push([x.id, "failed", UNSURE_SEND]); out.unsure = (out.unsure || 0) + 1; }
      else if (!r.unknown) done.push([x.id, "failed", r.error]);
    }
    await settle(done);
    if (wait) await pause(wait);
  };
  const takenCols = "id, campaignId, email, name, code, error, EXISTS (SELECT 1 FROM marketing_optouts m WHERE m.email = email_campaign_recipients.email) AS out_";

  // Emails an earlier run took and never settled.
  const cutoff = new Date(now.getTime() - SEND_STALE_MS).toISOString();
  const { results: left } = await db.prepare(`SELECT r.id, r.campaignId, r.error AS sendKey, c.status AS campaignStatus FROM email_campaign_recipients r JOIN email_campaigns c ON c.id = r.campaignId
    WHERE r.status = 'sending' AND COALESCE(r.sentAt, '') < ? AND NOT (c.status = 'sending' AND ${heldSql_("c")}) ORDER BY r.id LIMIT 500`).bind(cutoff).all();
  const again = new Map(), lost = [];
  for (const r of left || []) {
    const k = readSendKey_(r.sendKey);
    if (k && k.mode !== "x" && mailer.via === "resend" && r.campaignStatus === "sending" && now.getTime() - k.at < SEND_KEY_MS) again.set(r.sendKey, r.campaignId);
    else lost.push([r.id, "failed", UNSURE_SEND]);
  }
  if (lost.length) {
    await settle(lost);
    out.unsure = (out.unsure || 0) + lost.length;
  }
  if (!resting) for (const [key, id] of again) {
    if (stop || room <= 0 || db.queriesLeft() < 14) break;
    const c = await getCampaign(db, id);
    const { results: rows } = await db.prepare(`UPDATE email_campaign_recipients SET sentAt = ? WHERE campaignId = ? AND status = 'sending' AND error = ? AND sentAt < ? RETURNING ${takenCols}`)
      .bind(at().toISOString(), id, key, cutoff).all();
    if (!rows || !rows.length) continue;
    room -= rows.length;
    await sendGroup(c, rows.sort((a, b) => a.id - b.id), key, true);
  }

  const { results: sending } = await db.prepare(`SELECT c.*, EXISTS (SELECT 1 FROM email_campaign_recipients r WHERE r.campaignId = c.id) AS listed
    FROM email_campaigns c WHERE c.status = 'sending' AND NOT ${heldSql_("c")}${campaignId ? " AND c.id = ?" : ""} ORDER BY c.startedAt, c.id LIMIT 5`).bind(...(campaignId ? [Number(campaignId)] : [])).all();
  for (const s of sending || []) {
    if (!Number(s.listed)) {
      // Started by an earlier version that was cut off before it wrote anyone down: got ready again, not called sent.
      await db.prepare("UPDATE email_campaigns SET status = 'scheduled', updatedAt = startedAt WHERE id = ? AND status = 'sending'").bind(s.id).run();
      continue;
    }
    const c = parseCampaign_(s);
    while (!resting && !stop && room > 0 && db.queriesLeft() >= 12) {
      const many = mailer.batchMax > 0, size = Math.min(room, many ? mailer.batchMax : SINGLES_GROUP);
      const key = sendKey_(many ? "b" : "x", c.id, at().getTime());
      // Taken by this run, or by another one already: only the run that changed a row sends it.
      const { results: rows } = await db.prepare(`UPDATE email_campaign_recipients SET status = 'sending', sentAt = ?, error = ?
        WHERE status = 'queued' AND id IN (SELECT id FROM email_campaign_recipients WHERE campaignId = ? AND status = 'queued' ORDER BY id LIMIT ?)
          AND EXISTS (SELECT 1 FROM email_campaigns WHERE id = ? AND status = 'sending') RETURNING ${takenCols}`)
        .bind(at().toISOString(), key, c.id, size, c.id).all();
      if (!rows || !rows.length) break;
      room -= rows.length;
      await sendGroup(c, rows.sort((a, b) => a.id - b.id), key);
    }
    // Sent once nobody is waiting and nobody's answer is still out.
    const done = await db.prepare(`UPDATE email_campaigns SET status = 'sent', sentAt = ?, updatedAt = ? WHERE id = ? AND status = 'sending'
      AND NOT EXISTS (SELECT 1 FROM email_campaign_recipients WHERE campaignId = ? AND status IN ('queued','sending'))`).bind(at().toISOString(), at().toISOString(), c.id, c.id).run();
    if (Number(done && done.meta && done.meta.changes) > 0) out.finished++;
    if (stop || room <= 0 || db.queriesLeft() < 14) break;
  }
  if (paused && !out.paused && out.sent) await db.prepare("DELETE FROM global_settings WHERE key = ?").bind(PAUSE_KEY).run();
  const refused = out.failed - (out.unsure || 0);
  if (refused > 0) await recordSystemIssue(db, "email_failed", `Email campaign: ${refused} ${refused === 1 ? "person" : "people"}`);
  if (out.unsure) await recordSystemIssue(db, "campaign_failed", `Sending was cut off for ${out.unsure} ${out.unsure === 1 ? "person" : "people"}, who may or may not have got the email. See the campaign's page.`);
  return out;
}
