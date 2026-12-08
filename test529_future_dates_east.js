const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");

// "Not in the future" east of UTC (review, 2026-12-08): the admin forms fill in the browser's own day, but the server
// compared it with UTC's, so in the morning east of UTC today's date was refused as "in the future" (expenses, blank
// receipts, write-offs, date-only payments, approvals). Now the latest of the business's day (Region zone) and UTC's
// is allowed; a later day is still refused. The clock is pinned: 2026-12-08 20:00 UTC is 2026-12-09 10:00 in a UTC+14
// zone. Real SQL, real db.js and orders.js. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const NOW = Date.parse("2026-12-08T20:00:00Z");
class FakeDate extends Date { constructor(...a) { a.length ? super(...a) : super(NOW); } static now() { return NOW; } }
const api = new Function("Date", strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test';\n" + require("./testlib/roles").adminAs() + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")(FakeDate);
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const call = async (env, body) => { const res = await api({ env: Object.assign({ DB: d1 }, env), waitUntil: (p) => Promise.resolve(p).catch(() => {}),
    request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return JSON.parse(await res.text()); };
  const future = (r) => /in the future/.test(String(r.message || ""));
  const east = { TIMEZONE: "Pacific/Kiritimati" }, utc = {};
  const expense = (env, date) => call(env, { action: "saveExpense", expense: { date, description: "Thread", amount: 5, categoryId: 999999 } });
  const receive = (env, receivedAt) => call(env, { action: "receiveBlankOrder", receivedAt, lines: [] });

  ok("east of UTC, an expense dated the business's today isn't 'in the future'", !future(await expense(east, "2026-12-09")));
  ok("…the day after is", future(await expense(east, "2026-12-10")));
  ok("in UTC, the next UTC day still is", future(await expense(utc, "2026-12-09")));
  ok("received blanks: the business's today is allowed east of UTC", !future(await receive(east, "2026-12-09")));
  ok("…the day after isn't", future(await receive(east, "2026-12-10")));
  ok("…and in UTC the next UTC day isn't", future(await receive(utc, "2026-12-09")));
  console.log(`\n${fail ? "FAIL" : "ALL PASS"} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); console.log("test529 crashed: false"); process.exit(1); });
