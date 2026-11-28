process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// Staff time in db.js (phase 9): clock in and out, a person's status, job time from the Run order (runs and lines, the
// 12-hour cap on a job closed automatically and its note), the hourly rate fixed when an entry closes, the entries
// list, a manager's edits and their limits, voiding, the timesheet per person per business day, labor in an order's
// profit (with the Time clock on, and 0 with it off), a person's hourly rate, and the Run order choices kept on the
// account. Real db.js on sql.js with the real migrations; the business is in America/Chicago and every time is fixed.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" + strip(read("functions/_lib/capacity.js")) + "\n" +
  strip(read("functions/_lib/db.js")) +
  "\nreturn { clockIn, clockOut, myTimeStatus, startJobTime_, stopJobTime_, listTimeEntries, saveTimeEntry, voidTimeEntry, getTimesheet," +
  " getOrderProfit, getUserHourlyRate, setUserHourlyRate, listUsers, getUserPrefs, cleanUserPrefs, saveUserPrefs, setFeatures, getFeatures, RUN_ORDER_SORTS };")();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const H = 3600000, M = 60000;
const at = (base, hours) => new Date(Date.parse(base) + hours * H).toISOString();
const NOTE = "Closed automatically — check the time";
const OVER = "Over 16 hours — check the time";
const T0 = "2026-11-02T15:00:00.000Z";

// A database whose matching statements answer or fail as the check needs (a race, an old database, a broken one).
function hooked(d1, hook) {
  return {
    _raw: d1._raw, q: d1.q, batch: (s) => d1.batch(s),
    prepare(sql) {
      const base = d1.prepare(sql), h = hook(sql);
      if (!h) return base;
      const wrap = (b) => ({ ...b, first: h.first ? (...a) => h.first(b, ...a) : b.first, all: h.all ? (...a) => h.all(b, ...a) : b.all, run: h.run ? (...a) => h.run(b, ...a) : b.run });
      return Object.assign(wrap(base), { bind: (...p) => wrap(base.bind(...p)) });
    },
  };
}
const boom = (msg) => async () => { throw new Error(msg); };
const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re.test(String(e && e.message)); } };

async function freshDb(upTo = "9999") {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006" && f < upTo).sort()) d1.execFile(read("migrations/" + f));
  return d1;
}

(async () => {
  const d1 = await freshDb();
  const t = T0;
  d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"America/Chicago"}');
    INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Example Club','${t}','${t}',1);
    INSERT INTO products (productId, orgId, type, name, pricingMode, flatPriceCents, createdAt, updatedAt) VALUES ('tee','acme','Tee','Club tee','flat',2000,'${t}','${t}');
    INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (7,'pat@example.com','Pat Example','production','${t}','${t}',1800);
    INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (8,'sam@example.com','Sam Example','production','${t}','${t}',NULL);
    INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (9,'lee@example.com','','production','${t}','${t}',1500);
    INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (10,'alex@example.com','Alex Example','manager','${t}','${t}',2000);
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('ACME-1','acme','Example Club','buyer@example.com','${t}',1,'2026-12-20');
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid, dueDate) VALUES ('ACME-2','acme','Example Club','buyer@example.com','${t}',1,'2026-12-20');
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents) VALUES (1,'ACME-1','acme','tee','Club tee','Tee','M',10,20000);
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents) VALUES (2,'ACME-1','acme','tee','Club tee','Tee','L',10,20000);
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents) VALUES (3,'ACME-2','acme','tee','Club tee','Tee','S',4,8000);
    INSERT INTO production_runs (id, orgId, orderId, itemId, machineName, startedAt, createdAt) VALUES (50,'acme','ACME-1','2','Machine A','${t}','${t}');`);
  const all = async () => (await L.listTimeEntries(d1, { from: "2026-01-01", to: "2026-12-31" })).entries;
  const entry = async (id) => (await all()).find(e => e.id === id);
  const raw = (sql) => d1._raw.exec(sql);

  console.log("=== Clock in ===");
  {
    ok("someone who isn't on file can't clock in ('That person isn't on file.')", (await L.clockIn(d1, { userId: 99, at: t })).error === "That person isn't on file.");
    ok("a time that isn't a time is refused ('That isn't a date and time.')", (await L.clockIn(d1, { userId: 7, at: "soon" })).error === "That isn't a date and time.");
    const r = await L.clockIn(d1, { userId: 7, at: "2026-11-02T08:00:00-06:00", note: "  Opening shift  " });
    ok("clocking in opens a shift at that moment, kept in UTC", !r.error && r.entry.kind === "shift" && r.entry.startedAt === "2026-11-02T14:00:00.000Z" && r.entry.endedAt === null);
    ok("the note is kept, trimmed", r.entry.note === "Opening shift");
    ok("an open shift has no rate and no minutes yet", r.entry.rateCents === null && r.entry.minutes === 0 && r.entry.laborCents === 0);
    ok("the entry names the person", r.entry.userName === "Pat Example" && r.entry.userId === 7);
    ok("clocking in again is refused ('You're already clocked in.')", (await L.clockIn(d1, { userId: 7, at: at(t, 1) })).error === "You're already clocked in.");
    const before = Date.now();
    const now = await L.clockIn(d1, { userId: 10 });
    ok("with no time given, the clock-in is now", !now.error && Date.parse(now.entry.startedAt) >= before - 1000 && Date.parse(now.entry.startedAt) <= Date.now() + 1000);
    await L.voidTimeEntry(d1, now.entry.id, "test");
    const long = await L.clockIn(d1, { userId: 10, at: t, note: "x".repeat(400) });
    ok("a clock-in note is cut to 300 characters", long.entry.note.length === 300);
    await L.voidTimeEntry(d1, long.entry.id, "test");
    // Someone else clocked the person in between the check and the write.
    const raceA = hooked(d1, (sql) => /FROM time_entries t WHERE t.userId = \? AND t.kind = 'shift' AND t.endedAt IS NULL/.test(sql) ? { first: async () => null } : null);
    ok("a clock-in that loses the race to another is refused, not doubled", (await L.clockIn(raceA, { userId: 7, at: t })).error === "You're already clocked in.");
    const raceB = hooked(d1, (sql) => /FROM time_entries t WHERE t.userId = \? AND t.kind = 'shift' AND t.endedAt IS NULL/.test(sql) ? { first: async () => null }
      : /INSERT INTO time_entries \(userId, kind, startedAt, note\)/.test(sql) ? { run: boom("UNIQUE constraint failed: time_entries.userId") } : null);
    ok("the one-open-shift rule in the database also answers 'You're already clocked in.'", (await L.clockIn(raceB, { userId: 7, at: t })).error === "You're already clocked in.");
    const broken = hooked(d1, (sql) => /INSERT INTO time_entries \(userId, kind, startedAt, note\)/.test(sql) ? { run: boom("disk I/O error") } : null);
    ok("any other database failure on clock-in is not hidden", await rejects(L.clockIn(broken, { userId: 8, at: t }), /disk I\/O/));
    ok("only one open shift exists for the person", d1.q("SELECT COUNT(*) AS n FROM time_entries WHERE userId = 7 AND kind = 'shift' AND endedAt IS NULL AND voidedAt IS NULL")[0].n === 1);
  }

  console.log("=== A person's status ===");
  {
    const s = await L.myTimeStatus(d1, 7);
    ok("a clocked-in person sees their open shift", s.clockedIn === true && s.shift && s.shift.startedAt === "2026-11-02T14:00:00.000Z");
    ok("and no open jobs yet", Array.isArray(s.openJobs) && s.openJobs.length === 0);
    const n = await L.myTimeStatus(d1, 8);
    ok("someone not clocked in sees no shift", n.clockedIn === false && n.shift === null && n.openJobs.length === 0);
  }

  console.log("=== Job time from the Run order ===");
  {
    ok("a job needs an order or a run ('No job to time.')", (await L.startJobTime_(d1, { userId: 7 })).error === "No job to time.");
    ok("and a person", (await L.startJobTime_(d1, { userId: 0, orderId: "ACME-1", itemId: 1 })).error === "No job to time.");
    const line = await L.startJobTime_(d1, { userId: 7, orderId: "ACME-1", itemId: "1", at: at(t, 1) });
    ok("starting a line's job opens a job entry for that order and line", !line.error && line.entry.kind === "job" && line.entry.orderId === "ACME-1" && line.entry.itemId === 1 && line.entry.runId === null);
    const again = await L.startJobTime_(d1, { userId: 7, orderId: "ACME-1", itemId: 1, at: at(t, 2) });
    ok("starting the same job again keeps the open entry, not a second one", again.entry.id === line.entry.id && again.entry.startedAt === at(t, 1));
    const run = await L.startJobTime_(d1, { userId: 7, runId: "50", at: at(t, 1) });
    ok("an embroidery run's job takes its order and line from the run", run.entry.runId === 50 && run.entry.orderId === "ACME-1" && run.entry.itemId === 2);
    const ghost = await L.startJobTime_(d1, { userId: 8, runId: 999, orderId: "ACME-2", itemId: 3, at: at(t, 1) });
    ok("a run not on file falls back to the order and line given", ghost.entry.runId === 999 && ghost.entry.orderId === "ACME-2" && ghost.entry.itemId === 3);
    await L.stopJobTime_(d1, { runId: 999, voidIt: true, at: at(t, 1) });
    const whole = await L.startJobTime_(d1, { userId: 8, orderId: "ACME-2", itemId: "", at: at(t, 1) });
    ok("a job for a whole order (no line) is timed with no line", whole.entry.itemId === null && whole.entry.orderId === "ACME-2");
    const whole2 = await L.startJobTime_(d1, { userId: 8, orderId: "ACME-2", at: at(t, 2) });
    ok("and starting it again keeps that entry", whole2.entry.id === whole.entry.id);
    const before = Date.now();
    const nowJob = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-2", itemId: 3 });
    ok("with no time given, job time starts now", Date.parse(nowJob.entry.startedAt) >= before - 1000 && Date.parse(nowJob.entry.startedAt) <= Date.now() + 1000);
    const nr = await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, voidIt: true });
    ok("an undone Start voids the open entry, with nobody named when no person is given", nr.closed === 1 && d1.q("SELECT editedBy FROM time_entries WHERE id = ?", nowJob.entry.id)[0].editedBy === "");
    const lostRun = hooked(d1, (sql) => /FROM production_runs WHERE id = \?/.test(sql) ? { first: () => Promise.reject(new Error("no such table: production_runs")) } : null);
    const lr = await L.startJobTime_(lostRun, { userId: 9, runId: 51, orderId: "ACME-2", itemId: 3, at: at(t, 1) });
    ok("a run that can't be looked up still times the order and line given", !lr.error && lr.entry.runId === 51 && lr.entry.orderId === "ACME-2");
    await L.stopJobTime_(d1, { runId: 51, voidIt: true, at: at(t, 1) });
    const st = await L.myTimeStatus(d1, 7);
    ok("the person's status lists their two open jobs", st.openJobs.length === 2 && st.openJobs.every(j => j.kind === "job" && j.endedAt === null));
    ok("a job is timed even when the person isn't clocked in", (await L.myTimeStatus(d1, 8)).clockedIn === false && (await L.myTimeStatus(d1, 8)).openJobs.length === 1);

    ok("stopping with no order and no run closes nothing", (await L.stopJobTime_(d1, { userId: 7 })).closed === 0);
    ok("stopping a job with nothing open closes nothing", (await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(t, 3) })).closed === 0);
    const sr = await L.stopJobTime_(d1, { userId: 7, runId: 50, at: at(t, 3) });
    const runE = await entry(run.entry.id), lineE = await entry(line.entry.id);
    ok("stopping a run closes its entry when it was stopped", sr.closed === 1 && runE.endedAt === at(t, 3) && runE.minutes === 120);
    ok("its rate is the person's rate at that moment ($18.00), and its labor is 2 hours of it", runE.rateCents === 1800 && runE.laborCents === 3600);
    ok("the line's own entry for the same line is left open (a run and a line are different jobs)", lineE.endedAt === null);
    // Sam joins the line's job; marking it made closes both, each at their own rate.
    const sam = await L.startJobTime_(d1, { userId: 8, orderId: "ACME-1", itemId: 1, at: at(t, 2) });
    const both = await L.stopJobTime_(d1, { userId: 10, orderId: "ACME-1", itemId: 1, at: at(t, 4) });
    const p = await entry(line.entry.id), s = await entry(sam.entry.id);
    ok("marking a line made closes every open entry of that job, whoever opened it", both.closed === 2 && p.endedAt === at(t, 4) && s.endedAt === at(t, 4));
    ok("each closes at its own person's rate", p.rateCents === 1800 && p.laborCents === 5400);
    ok("someone with no hourly rate closes with no rate and no labor", s.rateCents === null && s.laborCents === 0 && s.minutes === 120);
    raw("UPDATE users SET hourlyRateCents = 2500 WHERE id = 7");
    ok("a later raise never changes labor already closed", (await entry(line.entry.id)).rateCents === 1800 && (await entry(line.entry.id)).laborCents === 5400);
    raw("UPDATE users SET hourlyRateCents = 1800 WHERE id = 7");
    // A Start undone by a named person.
    const u = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-1", itemId: 2, at: at(t, 5) });
    const ur = await L.stopJobTime_(d1, { userId: 9, orderId: "ACME-1", itemId: 2, at: at(t, 5), voidIt: true });
    const ue = await entry(u.entry.id);
    ok("an undone Start voids the entry instead of closing it, noting who", ur.closed === 1 && !!ue.voidedAt && ue.endedAt === null && ue.check === "" && d1.q("SELECT editedBy FROM time_entries WHERE id = ?", u.entry.id)[0].editedBy === "9");
    // Stopped before it started (a clock behind): closes at its start.
    const early = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-1", itemId: 2, at: at(t, 6) });
    await L.stopJobTime_(d1, { orderId: "ACME-1", itemId: 2, at: at(t, 5) });
    const ee = await entry(early.entry.id);
    ok("a job stopped at a time before its start closes at its start, with no minutes", ee.endedAt === at(t, 6) && ee.minutes === 0 && ee.laborCents === 0);
  }

  console.log("=== A job left running is capped when it is closed automatically ===");
  {
    const base = "2026-11-09T14:00:00.000Z";
    const a = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-2", itemId: 3, at: base });
    raw(`UPDATE time_entries SET note = 'Front print' WHERE id = ${a.entry.id}`);
    await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(base, 50) });
    const ae = await entry(a.entry.id);
    ok("a job closed 50 hours after it started, with no shift to go on, closes 12 hours after its start", ae.endedAt === at(base, 12) && ae.minutes === 720);
    ok("its own note is kept and 'Closed automatically — check the time' is added", ae.note === "Front print · " + NOTE && ae.check === NOTE);
    ok("its labor is 12 hours at $15.00", ae.laborCents === 18000);
    const exact = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-2", itemId: 3, at: at(base, 100) });
    await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(base, 112) });
    const xe = await entry(exact.entry.id);
    ok("a job closed exactly 12 hours after it started is not capped or noted", xe.endedAt === at(base, 112) && xe.note === "" && xe.check === "");
    const b = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-2", itemId: 3, at: at(base, 200) });
    raw(`UPDATE time_entries SET note = '${"n".repeat(300)}' WHERE id = ${b.entry.id}`);
    await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(base, 230) });
    const be = await entry(b.entry.id);
    ok("a long note is shortened so the added words still fit in 300 characters", be.note.length <= 300 && be.note.endsWith(" · " + NOTE));
    const c = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-2", itemId: 3, at: at(base, 300) });
    raw(`UPDATE time_entries SET note = 'Already: ${NOTE}' WHERE id = ${c.entry.id}`);
    await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(base, 330) });
    ok("a note that already says it isn't said twice", (await entry(c.entry.id)).note === "Already: " + NOTE);
    // A shift that closed 30 hours after the job started is too far to go on: 12 hours instead.
    const shiftStart = at(base, 400);
    await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: shiftStart, endedAt: at(shiftStart, 15) }, "owner@example.test");
    await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: at(shiftStart, 16), endedAt: at(shiftStart, 30) }, "owner@example.test");
    const v = await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: at(shiftStart, 3), endedAt: at(shiftStart, 5) }, "owner@example.test");
    await L.voidTimeEntry(d1, v.entry.id, "owner@example.test");
    const d = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-2", itemId: 3, at: at(shiftStart, 1) });
    await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(shiftStart, 40) });
    const de = await entry(d.entry.id);
    ok("it closes at the end of the first shift that ended after it started (a voided shift doesn't count)", de.endedAt === at(shiftStart, 15) && de.check === NOTE);
    raw(`UPDATE time_entries SET voidedAt = '${t}' WHERE userId = 9 AND kind = 'shift' AND startedAt = '${shiftStart}'`);
    const e2 = await L.startJobTime_(d1, { userId: 9, orderId: "ACME-2", itemId: 3, at: at(shiftStart, 1) });
    raw(`UPDATE time_entries SET voidedAt = '${t}' WHERE id = ${d.entry.id}`);
    await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(shiftStart, 40) });
    const ee2 = await entry(e2.entry.id);
    ok("a shift that ended more than 24 hours after the job's start is too far: 12 hours after the start instead", ee2.endedAt === at(shiftStart, 13) && ee2.minutes === 720);
    // A shift that closed after the job was stopped is no reason to cap it later.
    const late = "2026-11-25T14:00:00.000Z";
    await L.saveTimeEntry(d1, { userId: 8, kind: "shift", startedAt: late, endedAt: at(late, 16) }, "owner@example.test");
    const f = await L.startJobTime_(d1, { userId: 8, orderId: "ACME-2", itemId: 3, at: late });
    await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(late, 14) });
    const fe = await entry(f.entry.id);
    ok("a shift that ended after the job was stopped doesn't count: 12 hours after the start", fe.endedAt === at(late, 12));
  }

  console.log("=== Clock out ===");
  {
    ok("someone not clocked in can't clock out ('You're not clocked in.')", (await L.clockOut(d1, { userId: 8, at: t })).error === "You're not clocked in.");
    ok("a time that isn't a time is refused", (await L.clockOut(d1, { userId: 7, at: "later" })).error === "That isn't a date and time.");
    ok("a clock-out before the clock-in is refused ('That's before you clocked in.')", (await L.clockOut(d1, { userId: 7, at: "2026-11-02T13:59:00.000Z" })).error === "That's before you clocked in.");
    const base = "2026-11-02T14:00:00.000Z";
    const j1 = await L.startJobTime_(d1, { userId: 7, orderId: "ACME-2", itemId: 3, at: at(base, 2) });
    const j2 = await L.startJobTime_(d1, { userId: 7, orderId: "ACME-1", itemId: 1, at: at(base, 9) });
    const other = await L.startJobTime_(d1, { userId: 10, orderId: "ACME-2", itemId: 3, at: at(base, 2) });
    const out = await L.clockOut(d1, { userId: 7, at: at(base, 8) });
    ok("clocking out closes the shift then", !out.error && out.shift.endedAt === at(base, 8) && out.shift.minutes === 480);
    ok("the shift keeps the person's rate", out.shift.rateCents === 1800);
    ok("an 8-hour shift is not flagged", out.shift.check === "");
    ok("it also closes the person's open jobs (two)", out.closedJobs === 2);
    const e1 = await entry(j1.entry.id), e2 = await entry(j2.entry.id);
    ok("an open job closes at the clock-out, at the person's rate", e1.endedAt === at(base, 8) && e1.rateCents === 1800 && e1.laborCents === 10800);
    ok("a job started after the clock-out time closes at its own start", e2.endedAt === at(base, 9) && e2.minutes === 0);
    ok("someone else's job on the same order stays open", (await entry(other.entry.id)).endedAt === null);
    ok("the person is no longer clocked in", (await L.myTimeStatus(d1, 7)).clockedIn === false);
    await L.stopJobTime_(d1, { orderId: "ACME-2", itemId: 3, at: at(base, 3) });

    // Sam has no rate: the shift closes with none.
    await L.clockIn(d1, { userId: 8, at: "2026-11-03T14:00:00.000Z" });
    const so = await L.clockOut(d1, { userId: 8, at: "2026-11-03T22:00:00.000Z" });
    ok("a shift of someone with no rate closes with no rate, and closes their whole-order job too", !so.error && so.shift.rateCents === null && so.closedJobs === 1 && (await L.myTimeStatus(d1, 8)).openJobs.length === 0);

    // A forgotten clock-out.
    const lb = "2026-11-16T13:00:00.000Z";
    await L.clockIn(d1, { userId: 10, at: lb });
    const lj = await L.startJobTime_(d1, { userId: 10, orderId: "ACME-1", itemId: 1, at: at(lb, 1) });
    const lo = await L.clockOut(d1, { userId: 10, at: at(lb, 20) });
    ok("clocking out 20 hours later is never refused, and the shift is flagged 'Over 16 hours — check the time'", !lo.error && lo.shift.minutes === 1200 && lo.shift.check === OVER);
    const lje = await entry(lj.entry.id);
    ok("the job left running closes 12 hours after its start, flagged", lo.closedJobs === 1 && lje.endedAt === at(lb, 13) && lje.check === NOTE);
    // A shift closed by someone else between the check and the write.
    await L.clockIn(d1, { userId: 10, at: "2026-11-20T13:00:00.000Z" });
    const sneaky = hooked(d1, (sql) => /SELECT id, userId, startedAt, note FROM time_entries WHERE userId = \?/.test(sql)
      ? { all: async (b) => { raw("UPDATE time_entries SET endedAt = '2026-11-20T15:00:00.000Z' WHERE userId = 10 AND kind = 'shift' AND endedAt IS NULL"); return b.all(); } } : null);
    ok("a shift closed by someone else meanwhile answers 'You're not clocked in.'", (await L.clockOut(sneaky, { userId: 10, at: "2026-11-20T16:00:00.000Z" })).error === "You're not clocked in.");
    const before = Date.now();
    await L.clockIn(d1, { userId: 10, at: new Date(before - 60000).toISOString() });
    const nowOut = await L.clockOut(d1, { userId: 10 });
    ok("with no time given, the clock-out is now", !nowOut.error && Date.parse(nowOut.shift.endedAt) >= before - 1000 && Date.parse(nowOut.shift.endedAt) <= Date.now() + 1000);
  }

  console.log("=== The entries list ===");
  {
    ok("dates that aren't YYYY-MM-DD are refused", (await L.listTimeEntries(d1, { from: "11/02/2026", to: "2026-11-30" })).error === "Choose the dates as YYYY-MM-DD.");
    ok("a start after the end is refused", (await L.listTimeEntries(d1, { from: "2026-11-30", to: "2026-11-01" })).error === "The start date is after the end date.");
    // Business days in Chicago: 05:30 UTC on the 4th is 11:30 pm on the 3rd; 06:00 UTC is midnight on the 4th.
    const n1 = await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: "2026-11-04T05:30:00.000Z", endedAt: "2026-11-04T07:30:00.000Z" }, "owner@example.test");
    const n2 = await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: "2026-11-04T06:00:00.000Z", endedAt: "2026-11-04T08:00:00.000Z" }, "owner@example.test");
    const d3 = (await L.listTimeEntries(d1, { from: "2026-11-03", to: "2026-11-03", userId: 9 })).entries.map(e => e.id);
    const d4 = (await L.listTimeEntries(d1, { from: "2026-11-04", to: "2026-11-04", userId: 9 })).entries.map(e => e.id);
    ok("an entry started at 11:30 pm Chicago time is on that business day", d3.includes(n1.entry.id) && !d4.includes(n1.entry.id));
    ok("one started at midnight Chicago time is on the next", d4.includes(n2.entry.id) && !d3.includes(n2.entry.id));
    const pat = (await L.listTimeEntries(d1, { from: "2026-11-01", to: "2026-11-30", userId: "7" })).entries;
    ok("one person's entries can be listed alone", pat.length > 0 && pat.every(e => e.userId === 7));
    const every = (await L.listTimeEntries(d1, { from: "2026-11-01", to: "2026-11-30", userId: "" })).entries;
    ok("a blank person lists everyone's", new Set(every.map(e => e.userId)).size >= 4);
    ok("entries come oldest first", every.every((e, i) => i === 0 || every[i - 1].startedAt <= e.startedAt));
    ok("voided entries are listed too, marked voided", every.some(e => e.voidedAt));
    ok("someone with no name is shown by email", n1.entry.userName === "lee@example.com");
  }

  console.log("=== A manager's edits ===");
  {
    const by = "owner@example.test";
    const day = "2026-11-12T14:00:00.000Z";
    ok("a start is needed ('Give the start time.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "shift" }, by)).error === "Give the start time.");
    ok("a start that isn't a time is the same", (await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: "noon" }, by)).error === "Give the start time.");
    ok("an end that isn't a time is refused ('The end isn't a date and time.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: day, endedAt: "later" }, by)).error === "The end isn't a date and time.");
    ok("a note over 300 characters is refused", (await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: day, note: "x".repeat(301) }, by)).error === "The note is 300 characters at most.");
    ok("an entry not on file is refused", (await L.saveTimeEntry(d1, { id: 99999, startedAt: day }, by)).error === "That entry isn't on file any more.");
    ok("a new entry must be a shift or a job ('Choose a shift or a job.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "break", startedAt: day }, by)).error === "Choose a shift or a job.");
    ok("the end can't be before the start ('The end is before the start.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: day, endedAt: at(day, -1) }, by)).error === "The end is before the start.");
    ok("a shift over 16 hours is refused ('A shift is 16 hours at most.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: day, endedAt: new Date(Date.parse(day) + 16 * H + M).toISOString() }, by)).error === "A shift is 16 hours at most.");
    ok("a job over 24 hours is refused ('A job entry is 24 hours at most.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "job", orderId: "ACME-1", startedAt: day, endedAt: new Date(Date.parse(day) + 24 * H + M).toISOString() }, by)).error === "A job entry is 24 hours at most.");
    ok("a missed entry needs a person ('Choose the person.')", (await L.saveTimeEntry(d1, { kind: "shift", startedAt: day }, by)).error === "Choose the person.");
    ok("someone not on file is the same", (await L.saveTimeEntry(d1, { userId: 99, kind: "shift", startedAt: day }, by)).error === "Choose the person.");
    ok("job time needs an order ('Say which order the job time is for.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "job", startedAt: day }, by)).error === "Say which order the job time is for.");
    ok("an order not on file is refused ('There's no order ACME-9.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "job", orderId: "ACME-9", startedAt: day }, by)).error === "There's no order ACME-9.");
    const shift16 = await L.saveTimeEntry(d1, { userId: 7, kind: "shift", startedAt: day, endedAt: at(day, 16), note: " Missed " }, by);
    ok("a missed shift of exactly 16 hours is added, closed at the person's rate", !shift16.error && shift16.entry.minutes === 960 && shift16.entry.rateCents === 1800 && shift16.entry.note === "Missed");
    ok("it notes who added it", shift16.entry.editedBy === by);
    const job24 = await L.saveTimeEntry(d1, { userId: 7, kind: "job", orderId: "ACME-1", itemId: 1, startedAt: day, endedAt: at(day, 24), note: "y".repeat(300) }, by);
    ok("a missed job of exactly 24 hours with a 300-character note is added for that order and line", !job24.error && job24.entry.minutes === 1440 && job24.entry.orderId === "ACME-1" && job24.entry.itemId === 1 && job24.entry.laborCents === 43200);
    const runJob = await L.saveTimeEntry(d1, { userId: 8, kind: "job", runId: 50, startedAt: day, endedAt: at(day, 1) }, by);
    ok("a missed job for a run takes the run's order and line; someone with no rate has none", runJob.entry.runId === 50 && runJob.entry.orderId === "ACME-1" && runJob.entry.itemId === 2 && runJob.entry.rateCents === null);
    const open = await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: day }, by);
    ok("an entry added with no end is open, with no rate", !open.error && open.entry.endedAt === null && open.entry.rateCents === null);
    ok("a second open shift for that person is refused ('That person already has an open shift.')", (await L.saveTimeEntry(d1, { userId: 9, kind: "shift", startedAt: at(day, 1), endedAt: "" }, by)).error === "That person already has an open shift.");
    const closed = await L.saveTimeEntry(d1, { id: open.entry.id, startedAt: day, endedAt: at(day, 7), note: "Fixed" }, "x".repeat(250));
    ok("closing it by an edit takes the person's rate then", !closed.error && closed.entry.endedAt === at(day, 7) && closed.entry.rateCents === 1500 && closed.entry.note === "Fixed");
    ok("the editor's name is cut to 200 characters", closed.entry.editedBy.length === 200);
    raw("UPDATE users SET hourlyRateCents = 1600 WHERE id = 9");
    const moved = await L.saveTimeEntry(d1, { id: open.entry.id, startedAt: at(day, 1), endedAt: at(day, 7) }, by);
    ok("editing a closed entry keeps the rate it closed with", moved.entry.rateCents === 1500 && moved.entry.minutes === 360);
    const reopened = await L.saveTimeEntry(d1, { id: open.entry.id, startedAt: at(day, 1), endedAt: "" }, by);
    ok("opening it again clears the rate", reopened.entry.endedAt === null && reopened.entry.rateCents === null);
    const reclosed = await L.saveTimeEntry(d1, { id: open.entry.id, startedAt: at(day, 1), endedAt: at(day, 2) }, by);
    ok("and closing it again takes the rate now", reclosed.entry.rateCents === 1600);
    raw("UPDATE users SET hourlyRateCents = 1500 WHERE id = 9");
    const kindKept = await L.saveTimeEntry(d1, { id: job24.entry.id, kind: "shift", startedAt: day, endedAt: at(day, 20) }, by);
    ok("an edit keeps the entry's kind (a job stays a job, so 20 hours is allowed)", !kindKept.error && kindKept.entry.kind === "job");
    const broken = hooked(d1, (sql) => /INSERT INTO time_entries \(userId, kind, startedAt, endedAt/.test(sql) ? { run: boom("disk I/O error") } : null);
    ok("any other database failure on a save is not hidden", await rejects(L.saveTimeEntry(broken, { userId: 7, kind: "shift", startedAt: day, endedAt: at(day, 1) }, by), /disk I\/O/));

    console.log("=== Voiding ===");
    const vr = await L.voidTimeEntry(d1, shift16.entry.id, "Alex Example");
    const ve = await entry(shift16.entry.id);
    ok("a manager voids an entry", vr.ok === true && !!ve.voidedAt && ve.editedBy === "Alex Example");
    ok("voiding it again is refused", (await L.voidTimeEntry(d1, shift16.entry.id, "Alex Example")).error === "That entry isn't on file, or is already voided.");
    ok("voiding an entry not on file is refused", (await L.voidTimeEntry(d1, 99999, "Alex Example")).error === "That entry isn't on file, or is already voided.");
    ok("a voided entry can't be edited ('That entry is voided.')", (await L.saveTimeEntry(d1, { id: shift16.entry.id, startedAt: day }, by)).error === "That entry is voided.");
  }

  console.log("=== The timesheet ===");
  {
    ok("dates that aren't YYYY-MM-DD are refused", (await L.getTimesheet(d1, { from: "2026-11", to: "2026-11-30" })).error === "Choose the dates as YYYY-MM-DD.");
    ok("a start after the end is refused", (await L.getTimesheet(d1, { from: "2026-12-02", to: "2026-12-01" })).error === "The start date is after the end date.");
    const d2 = await freshDb();
    d2._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"America/Chicago"}');
      INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Example Club','${t}','${t}',1);
      INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (1,'zoe@example.com','Zoe Example','production','${t}','${t}',2000);
      INSERT INTO users (id, email, name, role, createdAt, updatedAt, hourlyRateCents) VALUES (2,'amy@example.com','','production','${t}','${t}',1200);
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('ACME-7','acme','Example Club','buyer@example.com','${t}',1);
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, rateCents) VALUES (1,'shift','2026-12-01T05:59:00.000Z','2026-12-01T06:59:00.000Z',2000);
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, rateCents) VALUES (1,'shift','2026-12-01T14:00:00.000Z','2026-12-01T22:00:00.000Z',2000);
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, orderId, rateCents) VALUES (1,'job','2026-12-01T15:00:00.000Z','2026-12-01T16:30:30.000Z','ACME-7',2000);
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, orderId, rateCents) VALUES (1,'job','2026-12-01T17:00:00.000Z','2026-12-01T17:45:00.000Z','ACME-7',NULL);
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, orderId, rateCents, voidedAt) VALUES (1,'job','2026-12-01T18:00:00.000Z','2026-12-01T20:00:00.000Z','ACME-7',2000,'2026-12-02T00:00:00.000Z');
      INSERT INTO time_entries (userId, kind, startedAt, orderId) VALUES (1,'job','2026-12-02T15:00:00.000Z','ACME-7');
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, orderId, rateCents) VALUES (2,'job','2026-12-02T15:00:00.000Z','2026-12-02T15:50:00.000Z','ACME-7',1200);
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, rateCents) VALUES (2,'shift','2026-12-02T14:00:00.000Z','2026-12-02T16:00:00.000Z',1200);
      INSERT INTO time_entries (userId, kind, startedAt, endedAt, rateCents) VALUES (2,'shift','2026-12-04T14:00:00.000Z','2026-12-04T15:00:00.000Z',1200);`);
    const ts = await L.getTimesheet(d2, { from: "2026-11-30", to: "2026-12-02" });
    ok("the timesheet answers its range", ts.from === "2026-11-30" && ts.to === "2026-12-02");
    const zoe30 = ts.days.find(c => c.userId === 1 && c.day === "2026-11-30"), zoe1 = ts.days.find(c => c.userId === 1 && c.day === "2026-12-01");
    ok("a shift started at 11:59 pm Chicago time counts on that business day", zoe30 && zoe30.shiftMinutes === 60 && zoe30.jobMinutes === 0 && zoe30.laborCents === 0);
    ok("the next day's shift minutes are its 8 hours", zoe1 && zoe1.shiftMinutes === 480);
    ok("job minutes add up every closed live job (90.5 + 45 → 136), leaving out the voided one", zoe1.jobMinutes === 136);
    ok("labor is job time at the rate it closed with, a job with no rate adding none ($30.17)", zoe1.laborCents === 3017);
    ok("a shift adds no labor", ts.days.filter(c => c.userId === 1).reduce((s, c) => s + c.laborCents, 0) === 3017);
    const amy = ts.days.find(c => c.userId === 2 && c.day === "2026-12-02");
    ok("each person has their own day; someone with no name is shown by email", amy && amy.name === "amy@example.com" && amy.shiftMinutes === 120 && amy.jobMinutes === 50 && amy.laborCents === 1000);
    ok("entries after the range are left out", !ts.days.some(c => c.day === "2026-12-04"));
    ok("days are sorted by name, then day", ts.days.map(c => c.name + " " + c.day).join("|") === "amy@example.com 2026-12-02|Zoe Example 2026-11-30|Zoe Example 2026-12-01");
    const zoe = ts.people.find(p => p.userId === 1);
    ok("each person's totals add their days", zoe.shiftMinutes === 540 && zoe.jobMinutes === 136 && zoe.laborCents === 3017);
    ok("and say how many entries are still open (not counted in minutes)", zoe.open === 1 && ts.people.find(p => p.userId === 2).open === 0);
    ok("people are sorted by name", ts.people.map(p => p.userId).join(",") === "2,1");
    ok("the totals add every person", ts.totals.shiftMinutes === 660 && ts.totals.jobMinutes === 186 && ts.totals.laborCents === 4017);
    const one = await L.getTimesheet(d2, { from: "2026-11-30", to: "2026-12-04", userId: "2" });
    ok("one person's timesheet has only them", one.people.length === 1 && one.people[0].userId === 2 && one.days.every(c => c.userId === 2) && one.days.length === 2);
    const none = await L.getTimesheet(d2, { from: "2026-10-01", to: "2026-10-31" });
    ok("a range with nothing in it has no days, no people and zero totals", none.days.length === 0 && none.people.length === 0 && none.totals.shiftMinutes === 0 && none.totals.laborCents === 0);
    // Same name, two people: by id.
    d2._raw.exec(`INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (3,'zoe2@example.com','Zoe Example','production','${t}','${t}');
      INSERT INTO time_entries (userId, kind, startedAt, endedAt) VALUES (3,'shift','2026-12-01T14:00:00.000Z','2026-12-01T15:00:00.000Z');`);
    const same = await L.getTimesheet(d2, { from: "2026-12-01", to: "2026-12-01" });
    ok("two people with the same name are kept apart, by their number", same.people.map(p => p.userId).join(",") === "1,3" && same.days.map(c => c.userId).join(",") === "1,3");

    console.log("=== Labor in an order's profit ===");
    const off = await L.getOrderProfit(d2, "ACME-7");
    ok("with the Time clock off (as it starts), an order's labor is 0", (await L.getFeatures(d2)).timeClock === false && off.costs.laborCents === 0);
    await L.setFeatures(d2, { timeClock: true });
    const on = await L.getOrderProfit(d2, "ACME-7");
    ok("with it on, labor is closed live job time at the rate each closed with, rounded ($30.17 + $10.00)", on.costs.laborCents === 4017);
    ok("open jobs, voided ones and ones with no rate add nothing", on.costs.laborCents === Math.round(90.5 * 2000 / 60 + 50 * 1200 / 60));
    ok("labor is part of the order's cost and comes off its profit", on.costCents - off.costCents === 4017 && off.profitCents - on.profitCents === 4017);
    const old = await freshDb("0122");
    old._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Example Club','${t}','${t}',1);
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('ACME-7','acme','Example Club','buyer@example.com','${t}',1);
      INSERT INTO global_settings (key, value) VALUES ('features', '{"timeClock":true}');`);
    const op = await L.getOrderProfit(old, "ACME-7");
    ok("on a database from before the time clock, the profit still works with labor 0", op && op.costs.laborCents === 0);

    console.log("=== A database from before the time clock ===");
    ok("a person's status there is not clocked in, with nothing open", JSON.stringify(await L.myTimeStatus(old, 1)) === JSON.stringify({ clockedIn: false, shift: null, openJobs: [] }));
    const sick = hooked(d1, (sql) => /FROM time_entries t WHERE t.userId = \? AND t.kind = 'shift'/.test(sql) ? { first: boom("disk I/O error") } : null);
    ok("any other failure reading a status is not hidden", await rejects(L.myTimeStatus(sick, 7), /disk I\/O/));
    old._raw.exec(`INSERT INTO users (id, email, name, role, createdAt, updatedAt) VALUES (1,'pat@example.com','Pat Example','production','${t}','${t}')`);
    ok("a person's hourly rate there is none", (await L.getUserHourlyRate(old, 1)) === null);
    const ou = await L.listUsers(old);
    ok("people are listed there without a rate", ou.length === 1 && !("hourlyRateCents" in ou[0]) && ou[0].email === "pat@example.com");
  }

  console.log("=== A person's hourly rate ===");
  {
    ok("a person's rate is read in cents", (await L.getUserHourlyRate(d1, 7)) === 1800);
    ok("someone with no rate has none", (await L.getUserHourlyRate(d1, 8)) === null);
    ok("someone not on file has none", (await L.getUserHourlyRate(d1, 99)) === null);
    const sick = hooked(d1, (sql) => /SELECT hourlyRateCents FROM users/.test(sql) ? { first: boom("disk I/O error") } : null);
    ok("any other failure reading a rate is not hidden", await rejects(L.getUserHourlyRate(sick, 7), /disk I\/O/));
    const set = await L.setUserHourlyRate(d1, 8, "2250");
    ok("a rate is saved in cents", set.ok === true && set.hourlyRateCents === 2250 && (await L.getUserHourlyRate(d1, 8)) === 2250);
    ok("$0 is a rate", (await L.setUserHourlyRate(d1, 8, 0)).hourlyRateCents === 0 && (await L.getUserHourlyRate(d1, 8)) === 0);
    ok("$1,000 is the most", (await L.setUserHourlyRate(d1, 8, 100000)).hourlyRateCents === 100000);
    const msg = "The hourly rate is an amount from $0 to $1,000.";
    ok("more than $1,000 is refused", (await L.setUserHourlyRate(d1, 8, 100001)).error === msg);
    ok("less than $0 is refused", (await L.setUserHourlyRate(d1, 8, -1)).error === msg);
    ok("part of a cent is refused", (await L.setUserHourlyRate(d1, 8, 12.5)).error === msg);
    ok("words are refused", (await L.setUserHourlyRate(d1, 8, "lots")).error === msg);
    ok("a refused rate leaves the saved one", (await L.getUserHourlyRate(d1, 8)) === 100000);
    ok("a blank rate clears it", (await L.setUserHourlyRate(d1, 8, "")).hourlyRateCents === null && (await L.getUserHourlyRate(d1, 8)) === null);
    await L.setUserHourlyRate(d1, 8, 900);
    ok("no rate clears it too", (await L.setUserHourlyRate(d1, 8, null)).hourlyRateCents === null && (await L.getUserHourlyRate(d1, 8)) === null);
    ok("someone not on file is refused ('That person isn't on file any more.')", (await L.setUserHourlyRate(d1, 99, 1000)).error === "That person isn't on file any more.");
    const list = await L.listUsers(d1);
    ok("the people list carries each rate", list.find(u => u.id === 7).hourlyRateCents === 1800 && list.find(u => u.id === 8).hourlyRateCents === null);
    const bad = hooked(d1, (sql) => /SELECT .*hourlyRateCents FROM users ORDER BY/.test(sql) ? { all: boom("disk I/O error") } : null);
    ok("any other failure listing people is not hidden", await rejects(L.listUsers(bad), /disk I\/O/));
  }

  console.log("=== The Run order choices kept on the account ===");
  {
    ok("the Run order's sorts are due, order, customer, type and blank", L.RUN_ORDER_SORTS.join(",") === "due,order,customer,type,blank");
    ok("settings that aren't an object can't be cleaned", L.cleanUserPrefs(null) === null && L.cleanUserPrefs("x") === null && L.cleanUserPrefs([]) === null);
    ok("a Run order choice that isn't an object is refused", L.cleanUserPrefs({ runorder: "dtf" }) === null && L.cleanUserPrefs({ runorder: ["dtf"] }) === null && L.cleanUserPrefs({ runorder: null }) === null);
    ok("a type of 'all' and a known sort are kept", JSON.stringify(L.cleanUserPrefs({ runorder: { type: "all", sort: "customer" } })) === JSON.stringify({ runorder: { type: "all", sort: "customer" } }));
    ok("a decoration type is kept", L.cleanUserPrefs({ runorder: { type: "embroidery" } }).runorder.type === "embroidery");
    ok("an unknown type and an unknown sort are dropped", JSON.stringify(L.cleanUserPrefs({ runorder: { type: "knitting", sort: "price", extra: 1 } })) === JSON.stringify({ runorder: {} }));
    ok("unknown settings are dropped and Home's still cleaned", JSON.stringify(L.cleanUserPrefs({ theme: "dark", home: { hidden: ["sales", "nope"] } })) === JSON.stringify({ home: { hidden: ["sales"] } }));
    ok("a Home part that isn't a list is still refused", L.cleanUserPrefs({ home: { hidden: "sales" } }) === null);
    const s1 = await L.saveUserPrefs(d1, 7, { home: { hidden: ["pies"] } });
    const s2 = await L.saveUserPrefs(d1, 7, { runorder: { type: "dtf" } });
    ok("a Run order type is saved beside Home's settings", !s2.error && s2.prefs.runorder.type === "dtf" && s2.prefs.home.hidden[0] === "pies" && !s1.error);
    const s3 = await L.saveUserPrefs(d1, 7, { runorder: { sort: "due" } });
    ok("saving the sort alone keeps the saved type", s3.prefs.runorder.type === "dtf" && s3.prefs.runorder.sort === "due");
    const s4 = await L.saveUserPrefs(d1, 7, { runorder: { type: "all", sort: "bogus" } });
    ok("a bad sort keeps the saved one while the type changes", s4.prefs.runorder.type === "all" && s4.prefs.runorder.sort === "due");
    ok("the choices are read back from the account", JSON.stringify((await L.getUserPrefs(d1, 7)).runorder) === JSON.stringify({ type: "all", sort: "due" }));
    ok("settings in the wrong form are refused", (await L.saveUserPrefs(d1, 7, { runorder: 5 })).error === "Those settings aren't in a form that can be saved.");
    raw(`UPDATE users SET prefs = '{"runorder":"dtf"}' WHERE id = 10`);
    const s5 = await L.saveUserPrefs(d1, 10, { runorder: { sort: "blank" } });
    ok("a stored Run order value that isn't an object is replaced", JSON.stringify(s5.prefs.runorder) === JSON.stringify({ sort: "blank" }));
    raw(`UPDATE users SET prefs = '${JSON.stringify({ old: "z".repeat(4100) })}' WHERE id = 9`);
    ok("settings too big to save are refused", (await L.saveUserPrefs(d1, 9, { runorder: { sort: "due" } })).error === "Those settings are too big to save.");
    raw(`UPDATE users SET prefs = 'not json' WHERE id = 9`);
    ok("unreadable saved settings read as none", JSON.stringify(await L.getUserPrefs(d1, 9)) === "{}");
    raw(`UPDATE users SET prefs = '[1,2]' WHERE id = 9`);
    ok("saved settings that are a list read as none", JSON.stringify(await L.getUserPrefs(d1, 9)) === "{}");
    ok("someone not on file has none", JSON.stringify(await L.getUserPrefs(d1, 99)) === "{}");
  }
  finished = true;
})();
