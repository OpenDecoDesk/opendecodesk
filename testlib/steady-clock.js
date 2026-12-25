// Test helper: a test whose result mustn't depend on the time of day, or on the date, it runs. Require it first:
//
//   require("./testlib/steady-clock.js");                                       // today, just after a quarter-hour
//   require("./testlib/steady-clock.js").startAt("2026-12-15T15:00:01Z");       // always that day
//
// The first: the sign-in limits count per clock minute, 5 minutes or 15 minutes, and two-step codes change every 30
// seconds. A test that uses a limit up ("ten wrong guesses, then the right password is refused") failed whenever one
// of those ended half-way through it. All of them start afresh on a quarter of an hour, so the clock starts just
// after one: 29 seconds before the first ends. The second: a test that works with fixed dates ("everything in 2026")
// and also records something "now" stopped finding it once the year was over.
//
// Nothing waits, and time passes at its usual speed. Every "now" in this process agrees: Date.now(), new Date() and
// SQLite's. A test that replaces Date.now itself still can. A jsdom window and a program the test starts have clocks
// of their own.
const RealDate = Date, realNow = RealDate.now.bind(RealDate), QUARTER = 15 * 60 * 1000;
let shift = 1000 - realNow() % QUARTER;
const now = () => realNow() + shift;
RealDate.now = now;
globalThis.Date = new Proxy(RealDate, {
  construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
  apply: () => new RealDate(now()).toString(),
});

function startAt(iso) {
  const at = RealDate.parse(iso);
  if (!Number.isFinite(at)) throw new Error("steady-clock: not a time: " + iso);
  shift = at - realNow();
}

module.exports = { startAt };
