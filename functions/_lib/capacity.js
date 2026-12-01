// Scheduling and capacity (phase 9, migrations/0122): the pure planner. No database, no clock (only days.js's day check) — the
// callers (functions/api/orders.js, functions/api/catalog.js) read the data with db.js (getCapacityJobs,
// listCapacityResources, listCapacityExceptions, getCapacitySettings, getShipEstimateInputs) and pass it in.
//
// The plan is worked out on every call and never stored. Time is counted in chunks of 10, 15 or 20 minutes (the
// Scheduling setting): every job rounds UP to whole chunks, its people time and its machine time separately, and a
// resource's day has floor(minutes / chunk) chunks. Jobs are placed forward, earliest free first, in order of due
// date (none last), then when the order was placed, then order id, then line. A job may split across days and across
// people (or machines that do its decoration type). All dates are plain "YYYY-MM-DD" strings worked on as UTC dates.

import { isRealDay } from "./days.js";

export const CHUNK_CHOICES = [10, 15, 20];
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

// The Scheduling setting's defaults — db.js keeps the same values (DEFAULT_CAPACITY_SETTINGS; it can't import this file).
export const DEFAULT_CAPACITY_SETTINGS = {
  chunkMinutes: 15,
  typeMinutes: {
    embroidery: { setup: 10, perPiece: 0 },   // the machine time (stitches ÷ speed) covers the sewing
    dtf: { setup: 5, perPiece: 0.5 },
    screenprint: { setup: 30, perPiece: 0.5 },
    vinyl: { setup: 5, perPiece: 2 },
    dtg: { setup: 5, perPiece: 2 },
    sublimation: { setup: 5, perPiece: 1.5 },
  },
  defaultPeopleMinutes: 2,
  defaultStitchesPerMinute: 700,
  blankLeadDays: 5,
  shipDays: ["mon", "tue", "wed", "thu", "fri"],
  planWeeks: 6,
};
const MAX_PLAN_DAYS_ = 7 * 53;   // a bound on any loop over days, whatever is passed

const capNum_ = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const round3_ = (x) => Math.round(x * 1000) / 1000;   // float noise (0.1 × 3) must never cost a whole chunk
const DAY_RE_ = { test: (s) => isRealDay(String(s)) };   // a real calendar day (days.js), not 2026-02-30

// Fills anything missing or unreadable from the defaults (the planner never refuses: db.js checks what is saved).
export function normalizeCapacitySettings(s) {
  const d = DEFAULT_CAPACITY_SETTINGS, v = s && typeof s === "object" ? s : {};
  const typeMinutes = {};
  const keys = new Set([...Object.keys(d.typeMinutes), ...Object.keys(v.typeMinutes && typeof v.typeMinutes === "object" ? v.typeMinutes : {})]);
  for (const k of keys) {
    const def = d.typeMinutes[k] || { setup: 0, perPiece: 0 }, got = (v.typeMinutes && v.typeMinutes[k]) || {};
    typeMinutes[k] = { setup: Math.max(0, capNum_(got.setup, def.setup)), perPiece: Math.max(0, capNum_(got.perPiece, def.perPiece)) };
  }
  const shipDays = Array.isArray(v.shipDays) ? WEEKDAYS.filter(w => v.shipDays.includes(w)) : [];
  return {
    chunkMinutes: CHUNK_CHOICES.includes(v.chunkMinutes) ? v.chunkMinutes : d.chunkMinutes,
    typeMinutes,
    defaultPeopleMinutes: Math.max(0, capNum_(v.defaultPeopleMinutes, d.defaultPeopleMinutes)),
    defaultStitchesPerMinute: Math.max(1, capNum_(v.defaultStitchesPerMinute, d.defaultStitchesPerMinute)),
    blankLeadDays: Math.max(0, Math.floor(capNum_(v.blankLeadDays, d.blankLeadDays))),
    shipDays: shipDays.length ? shipDays : d.shipDays.slice(),
    planWeeks: Math.min(12, Math.max(1, Math.floor(capNum_(v.planWeeks, d.planWeeks)))),
  };
}

// ---- Dates (plain strings, UTC arithmetic) ----
export function addDays(day, n) {
  const t = Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}
export function weekdayOf(day) {
  return WEEKDAYS[new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10))).getUTCDay()];
}
// n business days (Monday–Friday) after day; 0 = day itself.
export function addBusinessDays(day, n) {
  let d = day;
  for (let left = Math.max(0, Math.floor(n || 0)); left > 0;) { d = addDays(d, 1); const w = weekdayOf(d); if (w !== "sat" && w !== "sun") left--; }
  return d;
}

// ---- Time per job ----
// chunksFor(minutes, chunk): whole chunks, rounded up; 0 minutes = 0 chunks, any positive time at least 1.
export function chunksFor(minutes, chunk) {
  const c = CHUNK_CHOICES.includes(chunk) ? chunk : DEFAULT_CAPACITY_SETTINGS.chunkMinutes;
  const m = round3_(Math.max(0, capNum_(minutes, 0)));
  return Math.ceil(m / c);
}

// One job (an order line, one decoration type) → { peopleMinutes, machineMinutes }.
//   job: { qty, type (or types: [...] — each type's part is added), runMinutes (the product's minutes per piece, may be
//   null), avgRunMinutes (measured per piece, may be null), stitchCount (embroidery, per piece), machineSpm (null = the
//   setting's default), heads (default 1), skipHandling (true = the per-piece handling is counted on another job of the
//   same line — db.js getCapacityJobs sets it on a line's second and later types) }.
//   people  = (runMinutes ?? avgRunMinutes ?? defaultPeopleMinutes) × qty + each type's setup
//   machine = embroidery: ceil(qty / heads) × stitchCount / speed (no stitch count: avgRunMinutes × qty, or 0);
//             any other type: its perPiece × qty.
export function jobMinutes(job, settings) {
  const s = normalizeCapacitySettings(settings), j = job || {};
  const qty = Math.max(0, Math.floor(capNum_(j.qty, 0)));
  const types = Array.isArray(j.types) && j.types.length ? j.types : [j.type || "embroidery"];
  const nn = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) || v === "" ? null : Number(v));
  const runMinutes = nn(j.runMinutes), avg = nn(j.avgRunMinutes);
  const perPiece = runMinutes ?? avg ?? s.defaultPeopleMinutes;
  let people = j.skipHandling ? 0 : Math.max(0, perPiece) * qty, machine = 0;
  if (qty > 0) for (const t of types) {
    const tm = s.typeMinutes[t] || { setup: 0, perPiece: 0 };
    people += tm.setup;
    if (t === "embroidery") {
      const stitches = Math.max(0, capNum_(Number(j.stitchCount), 0));
      const heads = Math.max(1, Math.floor(capNum_(Number(j.heads), 1)));
      const spm = nn(j.machineSpm) && nn(j.machineSpm) > 0 ? nn(j.machineSpm) : s.defaultStitchesPerMinute;
      machine += stitches > 0 ? Math.ceil(qty / heads) * stitches / spm : (avg != null ? Math.max(0, avg) * qty : 0);
    } else {
      machine += tm.perPiece * qty;
    }
  }
  return { peopleMinutes: round3_(people), machineMinutes: round3_(machine) };
}

// ---- The plan ----
const weekOf_ = (r) => {
  if (r && typeof r.weekJson === "string") { try { return JSON.parse(r.weekJson) || {}; } catch (e) { return {}; } }
  return (r && (r.weekJson || r.week)) || {};
};
const typesOf_ = (r) => {
  const v = r && r.decorationTypes;
  if (Array.isArray(v)) return v;
  if (typeof v === "string") { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  return [];
};
const cmp_ = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const cmpId_ = (a, b) => {
  const na = Number(a), nb = Number(b);
  return Number.isFinite(na) && Number.isFinite(nb) && String(a) !== "" && String(b) !== "" ? na - nb : cmp_(String(a ?? ""), String(b ?? ""));
};
// Due date (none last), then when placed, then order id, then line.
export function jobOrder(a, b) {
  const da = a.dueDate || "", db = b.dueDate || "";
  if (!!da !== !!db) return da ? -1 : 1;
  return cmp_(da, db) || cmp_(String(a.placedAt || ""), String(b.placedAt || "")) || cmp_(String(a.orderId || ""), String(b.orderId || "")) || cmpId_(a.itemId, b.itemId);
}

// The calendar every placement draws from: each active resource's chunks per day from `from` for `n` days.
function capacityBook_(resources, exceptions, chunk, from, n) {
  const ex = new Map();
  for (const e of exceptions || []) if (e && DAY_RE_.test(String(e.day || ""))) ex.set(Number(e.resourceId) + "|" + e.day, Math.max(0, capNum_(Number(e.minutes), 0)));
  const days = [];
  for (let i = 0; i < n; i++) days.push(addDays(from, i));
  const res = (resources || []).filter(r => r && r.active !== 0 && r.active !== false)
    .slice().sort((a, b) => (capNum_(a.sortOrder, 0) - capNum_(b.sortOrder, 0)) || cmpId_(a.id, b.id))
    .map(r => {
      const week = weekOf_(r), avail = {}, booked = {};
      for (const d of days) {
        const k = Number(r.id) + "|" + d;
        const minutes = ex.has(k) ? ex.get(k) : Math.max(0, capNum_(Number(week[weekdayOf(d)]), 0));
        avail[d] = Math.floor(minutes / chunk); booked[d] = 0;
      }
      return { id: r.id, kind: r.kind === "machine" ? "machine" : "person", name: String(r.name || ""), types: typesOf_(r), avail, booked };
    });
  return { days, res };
}
// Takes `need` chunks from `pool` (resources), earliest day first, from `fromIdx` on; returns what was taken.
function take_(book, pool, need, fromIdx) {
  const allocations = [];
  let left = need;
  for (let i = fromIdx; i < book.days.length && left > 0; i++) {
    const d = book.days[i];
    for (const r of pool) {
      if (left <= 0) break;
      const free = r.avail[d] - r.booked[d];
      if (free <= 0) continue;
      const n = Math.min(free, left);
      r.booked[d] += n; left -= n;
      allocations.push([r.id, d, n]);
    }
  }
  return { allocations, left };
}
// Places one job on the book; the job's computed fields.
function placeJob_(book, job, s, startIdx, warn, typeLabels = {}) {
  const { peopleMinutes, machineMinutes } = jobMinutes(job, s);
  const peopleChunks = chunksFor(peopleMinutes, s.chunkMinutes), machineChunks = chunksFor(machineMinutes, s.chunkMinutes);
  const type = job.type || (Array.isArray(job.types) && job.types[0]) || "embroidery";
  const people = book.res.filter(r => r.kind === "person"), machines = book.res.filter(r => r.kind === "machine" && r.types.includes(type));
  const allocations = [];
  let left = 0;
  if (peopleChunks > 0) {
    if (!people.length) warn("No people set up");
    else { const t = take_(book, people, peopleChunks, startIdx); allocations.push(...t.allocations); left += t.left; }
  }
  if (machineChunks > 0) {
    if (!machines.length) warn("No machine set up for " + ((typeLabels && typeof typeLabels[type] === "string" && typeLabels[type]) || type));
    else { const t = take_(book, machines, machineChunks, startIdx); allocations.push(...t.allocations); left += t.left; }
  }
  const plannedDays = [...new Set(allocations.map(a => a[1]))].sort();
  const unplaceable = left > 0;
  const finishDay = unplaceable ? "" : (plannedDays.length ? plannedDays[plannedDays.length - 1] : book.days[startIdx] || "");
  const dueDate = job.dueDate || "";
  return {
    peopleMinutes, machineMinutes, peopleChunks, machineChunks,
    resourceIds: [...new Set(allocations.map(a => a[0]))], plannedDays, allocations, finishDay, dueDate,
    late: !!dueDate && (unplaceable || finishDay > dueDate), unplaceable,
    reason: unplaceable ? "Not enough time in the next " + Math.ceil((book.days.length - startIdx) / 7) + " weeks" : "",
  };
}
const weeksWord_ = (r) => r.replace(/next 1 weeks$/, "next week");

// planCapacity({ jobs, resources, exceptions, settings, startDay, days, today }) → { days, resources, jobs, warnings,
// chunkMinutes }.
//   startDay..startDay + days − 1 is the window shown (days defaults to planWeeks × 7); jobs are placed from `today`
//   (nothing earlier; startDay when today isn't given) up to the window's end or planWeeks after today, whichever is
//   later — so a week further ahead still shows what earlier weeks didn't fit, and viewing one week never calls a job
//   unplaceable just because it finishes the week after.
//   resources: [{ id, kind, name, byDay: { day: { availableChunks, bookedChunks } } }] for the window's days.
//   jobs (in plan order): the job's own fields plus peopleMinutes, machineMinutes, peopleChunks, machineChunks,
//   resourceIds, plannedDays, allocations ([resourceId, day, chunks]…), finishDay ("" when unplaceable), dueDate, late,
//   unplaceable, reason.
//   typeLabels: { typeKey: "Label" } for the warnings ("No machine set up for Screen print"); a key without one is used as is.
export function planCapacity({ jobs = [], resources = [], exceptions = [], settings = null, startDay = "", days = 0, today = "", typeLabels = {} } = {}) {
  const s = normalizeCapacitySettings(settings);
  const planFrom = DAY_RE_.test(today) ? today : DAY_RE_.test(startDay) ? startDay : "";
  const winFrom = DAY_RE_.test(startDay) ? startDay : planFrom;
  if (!planFrom) return { days: [], resources: [], jobs: [], warnings: ["No start day"], chunkMinutes: s.chunkMinutes };
  const winN = Math.min(MAX_PLAN_DAYS_, Math.max(1, Math.floor(capNum_(Number(days), 0)) || s.planWeeks * 7));
  const winEnd = addDays(winFrom, winN - 1), horizonEnd = [winEnd, addDays(planFrom, s.planWeeks * 7 - 1)].sort()[1];
  // The book covers both the window and the placing span: from the earlier start to the later end.
  const bookFrom = winFrom < planFrom ? winFrom : planFrom;
  const bookN = Math.min(MAX_PLAN_DAYS_, Math.round((Date.parse(horizonEnd) - Date.parse(bookFrom)) / 86400000) + 1);
  const book = capacityBook_(resources, exceptions, s.chunkMinutes, bookFrom, Math.max(1, bookN));
  const startIdx = Math.max(0, book.days.indexOf(planFrom));
  const warnings = [], warn = (w) => { if (!warnings.includes(w)) warnings.push(w); };
  const out = (jobs || []).filter(Boolean).slice().sort(jobOrder).map(j => {
    const p = placeJob_(book, j, s, startIdx, warn, typeLabels);
    p.reason = weeksWord_(p.reason);
    return { ...j, id: j.id ?? (j.orderId + "#" + j.itemId), orderId: j.orderId, itemId: j.itemId, ...p };
  });
  const winDays = book.days.filter(d => d >= winFrom && d <= winEnd);
  return {
    days: winDays,
    resources: book.res.map(r => {
      const byDay = {};
      for (const d of winDays) byDay[d] = { availableChunks: r.avail[d], bookedChunks: r.booked[d] };
      return { id: r.id, kind: r.kind, name: r.name, byDay };
    }),
    jobs: out, warnings, chunkMinutes: s.chunkMinutes,
  };
}

// estimateShipDate({ plan, cartJobs, resources, exceptions, settings, today, needsBlanks }) → { shipDay, finishDay }
// or { shipDay: "", reason }. The cart's jobs are placed on what the current plan leaves free (plan = planCapacity's
// answer; its jobs' allocations are booked first), starting `today` plus the blank lead days (business days) when the
// cart needs blanks the shop doesn't have. shipDay = the first ship day after the day the work finishes. Nothing about
// other orders is in the answer.
export function estimateShipDate({ plan = null, cartJobs = [], resources = [], exceptions = [], settings = null, today = "", needsBlanks = false } = {}) {
  const s = normalizeCapacitySettings(settings);
  if (!DAY_RE_.test(today)) return { shipDay: "", reason: "No start day" };
  const active = (resources || []).filter(r => r && r.active !== 0 && r.active !== false);
  if (!active.length) return { shipDay: "", reason: "No people or machines set up" };
  const start = addBusinessDays(today, needsBlanks ? s.blankLeadDays : 0);
  const end = addDays(start, s.planWeeks * 7 - 1);
  const bookFrom = today;
  const bookN = Math.min(MAX_PLAN_DAYS_, Math.round((Date.parse(end) - Date.parse(bookFrom)) / 86400000) + 1);
  const book = capacityBook_(active, exceptions, s.chunkMinutes, bookFrom, bookN);
  const byId = new Map(book.res.map(r => [String(r.id), r]));
  for (const j of (plan && plan.jobs) || []) for (const a of j.allocations || []) {
    const r = byId.get(String(a[0]));
    if (r && a[1] in r.booked) r.booked[a[1]] += capNum_(Number(a[2]), 0);
  }
  const startIdx = Math.max(0, book.days.indexOf(start));
  let finishDay = start;
  const warn = () => {};
  for (const j of (cartJobs || []).filter(Boolean).slice().sort(jobOrder)) {
    const p = placeJob_(book, j, s, startIdx, warn);
    if (p.unplaceable) return { shipDay: "", reason: weeksWord_("Not enough time in the next " + s.planWeeks + " weeks") };
    if (p.finishDay > finishDay) finishDay = p.finishDay;
  }
  let shipDay = addDays(finishDay, 1);
  for (let i = 0; i < 7 && !s.shipDays.includes(weekdayOf(shipDay)); i++) shipDay = addDays(shipDay, 1);
  return { shipDay, finishDay };
}
