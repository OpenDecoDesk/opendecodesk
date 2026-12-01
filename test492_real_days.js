// Real calendar days only (phase 13): functions/_lib/days.js isRealDay, "YYYY-MM-DD" that really exists, checked by a
// UTC round-trip (Date.parse alone rolls 2026-02-30 into March 2). Then the copy db.js keeps (db.js has no imports so
// every test harness can glue it in) is the same text, and the pure helpers that used to take any 4-2-2 digits now
// leave an impossible day out the way they leave out a badly formed one. Invented data only.
const fs = require("fs");
const path = require("path");
const { ok } = require("./testlib/check");
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const lib = (p) => import(path.join(__dirname, "functions/_lib", p));
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

(async () => {
  const { isRealDay } = await lib("days.js");

  console.log("=== isRealDay ===");
  const table = [
    ["2028-02-29", true, "Feb 29 in a leap year"],
    ["2000-02-29", true, "Feb 29 in 2000 (a leap year, divisible by 400)"],
    ["2026-02-29", false, "Feb 29 in a year that isn't a leap year"],
    ["1900-02-29", false, "Feb 29 in 1900 (not a leap year, divisible by 100)"],
    ["2026-02-30", false, "Feb 30"],
    ["2026-04-31", false, "Apr 31"],
    ["2026-04-30", true, "Apr 30"],
    ["2026-13-01", false, "a 13th month"],
    ["2026-00-10", false, "month 00"],
    ["2026-01-00", false, "day 00"],
    ["2026-12-32", false, "day 32"],
    ["2026-12-31", true, "Dec 31"],
    ["2026-01-01", true, "Jan 1"],
    ["2026-1-01", false, "a one-digit month"],
    ["2026-01-01T00:00:00Z", false, "a date and time"],
    [" 2026-01-01", false, "a leading space"],
    ["", false, "an empty string"],
  ];
  for (const [s, want, label] of table) ok(`${label} (${JSON.stringify(s)}) is ${want ? "a real day" : "refused"}`, isRealDay(s) === want);
  ok("anything that isn't a string is refused (null, undefined, a number, a Date)",
    [null, undefined, 20260101, new Date("2026-01-01T00:00:00Z")].every(v => isRealDay(v) === false));

  console.log("\n=== db.js keeps the same check ===");
  const fnText = (src) => { const m = /export function isRealDay\(s\) \{[\s\S]*?\n\}/.exec(src); return m ? m[0] : null; };
  ok("db.js's isRealDay is the same text as days.js's", fnText(read("functions/_lib/db.js")) !== null && fnText(read("functions/_lib/db.js")) === fnText(read("functions/_lib/days.js")));
  const db = await lib("db.js");
  ok("…and gives the same answers on the whole table", table.every(([s, want]) => db.isRealDay(s) === want));

  console.log("\n=== Helpers that leave an impossible day out ===");
  ok("rushPayByFor: no pay-by date for a needed-by of Feb 30 (as for a badly formed one)",
    db.rushPayByFor({ payByDays: 3 }, "2027-02-30", "2027-01-10") === "" && db.rushPayByFor({ payByDays: 3 }, "2027-03-02", "2027-01-10") === "2027-02-27");
  ok("estimateExpired: an estimate 'expiring' on Apr 31 isn't read as expired", db.estimateExpired({ expiresOn: "2026-04-31" }, Date.parse("2026-06-01T12:00:00Z"), "UTC") === false &&
    db.estimateExpired({ expiresOn: "2026-04-30" }, Date.parse("2026-06-01T12:00:00Z"), "UTC") === true);
  const campaigns = await lib("campaigns.js");
  ok("a campaign's 'last order before' date of Feb 30 is dropped", campaigns.cleanAudience({ last: { mode: "before", date: "2026-02-30" } }).last.date === "" &&
    campaigns.cleanAudience({ last: { mode: "before", date: "2026-02-28" } }).last.date === "2026-02-28");
  ok("a campaign code's expiry of Feb 30 is dropped", campaigns.cleanDiscount({ mode: "unique", kind: "percent", percent: 10, expiresOn: "2026-02-30" }).expiresOn === null &&
    campaigns.cleanDiscount({ mode: "unique", kind: "percent", percent: 10, expiresOn: "2026-02-28" }).expiresOn === "2026-02-28");
  const ai = await lib("invoiceAi.js");
  ok("an invoice date of Feb 30 read from a PDF is left blank", ai.invoiceFromModel({ invoiceDate: "2026-02-30", lines: [] }, "").receivedAt === "" &&
    ai.invoiceFromModel({ invoiceDate: "2026-02-27", lines: [] }, "").receivedAt === "2026-02-27");
  const cap = await lib("capacity.js");
  ok("the ship-date estimate has no start day on Feb 30", cap.estimateShipDate({ today: "2026-02-30", resources: [{ id: 1, active: 1 }] }).reason === "No start day");

  finished = true;
})().catch((e) => { console.log(String(e && e.stack)); ok("the test ran without an error", false); });
