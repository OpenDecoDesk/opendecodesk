const fs = require("fs");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { createD1 } = require("./testlib/d1-shim.js");

// A date typed with no time, in a business at UTC+12 or later (review follow-up, 2026-12-06). Such a date is stored as
// a time: noon UTC that day. Behind UTC+12 that is the same day where the business is, but in New Zealand, Fiji,
// Tonga, Samoa or Kiribati noon UTC is already the next day — so a payment, a blank receipt or write-off, a local sale
// or an imported order typed for 31 March was counted on 1 April by the reports and closed months, which read the
// business's day of a time. Now db.js dayStamp_ stores it at noon UTC where that is still the day typed (every zone
// behind UTC+12: nothing changes there) and at noon where the business is otherwise; the helpers that show such a date
// as a date, and count it as the whole day, know both. The closed-month check of an order import reads the business's
// month too. Real db.js / orders.js on sql.js; invented data.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + `\nreturn { insertOrder, createProduct, createBlank, setBlankLink, setLocaleSettings, dayStamp_, stampDay_, monthOf, businessDayOf_, shopTime_, timeFloor_, termsDay_, importDate_, importOrdersCsv, stageTimeError, resolveTimeZone };`)();
const makeApi = () => new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'owner@test'; " + require("./testlib/roles").adminAs() + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  strip(read("functions/_lib/board.js")) + "\n" + strip(read("functions/_lib/boardViews.js")) + "\n" + dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };
const AKL = "Pacific/Auckland";

(async () => {
  console.log("=== The stored time of a typed date ===");
  const zones = ["America/Los_Angeles", "America/New_York", "Europe/London", "Asia/Tokyo", "Australia/Sydney", AKL, "Pacific/Chatham", "Pacific/Tongatapu", "Pacific/Kiritimati", "Pacific/Pago_Pago"];
  const days = ["2026-01-01", "2026-03-31", "2026-04-05", "2026-07-31", "2026-09-27", "2026-12-31"];
  ok("in every zone, every day: the stored time is that day where the business is", zones.every((tz) => days.every((d) => lib.businessDayOf_(lib.dayStamp_(d, tz), tz) === d && lib.monthOf(lib.dayStamp_(d, tz), tz) === d.slice(0, 7))));
  ok("behind UTC+12 it is noon UTC, as before (nothing stored differently)", ["America/Los_Angeles", "America/New_York", "Europe/London", "Asia/Tokyo", "Australia/Sydney", "Pacific/Pago_Pago"]
    .every((tz) => days.every((d) => lib.dayStamp_(d, tz) === d + "T12:00:00.000Z")));
  ok("in New Zealand it is noon there: 11 pm UTC the day before in summer, midnight UTC in winter",
    lib.dayStamp_("2026-03-31", AKL) === "2026-03-30T23:00:00.000Z" && lib.dayStamp_("2026-07-31", AKL) === "2026-07-31T00:00:00.000Z");
  ok("no zone (or one that isn't): noon UTC", lib.dayStamp_("2026-03-31", "") === "2026-03-31T12:00:00.000Z" && lib.dayStamp_("2026-03-31", "Not/AZone") === "2026-03-31T12:00:00.000Z");
  ok("(noon UTC in New Zealand was the next day: the bug)", lib.businessDayOf_("2026-03-31T12:00:00.000Z", AKL) === "2026-04-01");

  console.log("\n=== Still a date, not a time ===");
  const akl = lib.dayStamp_("2026-03-31", AKL);
  ok("shown as a date with no time, on its own day", lib.shopTime_(akl, AKL) === "Mar 31, 2026" && lib.shopTime_("2026-03-31T12:00:00.000Z", AKL) === "Mar 31, 2026");
  ok("…while a real time at that moment elsewhere is a time", /PM|AM/.test(lib.shopTime_(akl, "America/New_York")) && lib.stampDay_("2026-03-30T23:30:00.000Z", AKL) === "");
  ok("its day for payment terms is the day typed", lib.termsDay_(akl, AKL) === "2026-03-31" && lib.termsDay_("2026-03-31", AKL) === "2026-03-31" && lib.termsDay_("2026-03-31T12:00:00.000Z", AKL) === "2026-03-31");
  ok("a stamp that isn't a time at all is no day", lib.stampDay_("not a time", AKL) === "" && lib.stampDay_("", AKL) === "");

  console.log("\n=== Imports ===");
  ok("an imported date with no time is stored for the business's day", lib.importDate_("03/31/2026", AKL) === akl && lib.importDate_("2026-03-31", AKL) === akl &&
    lib.importDate_("2026-03-31", "America/New_York") === "2026-03-31T12:00:00.000Z");
  ok("…an impossible one rolls over as before, a time keeps its zone, nonsense is NaN", lib.importDate_("2026-02-30", "") === "2026-03-02T12:00:00.000Z" &&
    lib.importDate_("2026-03-31 22:00 -0400", AKL) === "2026-04-01T02:00:00.000Z" && Number.isNaN(lib.importDate_("31st of March", AKL)) && Number.isNaN(lib.importDate_("13/40/2026", AKL)));

  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Acme','t','t',1);`);
  require("./testlib/vendors.js").seedVendors(d1, ["Example Supply"]);
  const close = (m) => d1._raw.run("INSERT OR IGNORE INTO closed_periods (month, closedAt, closedBy) VALUES (?, 't', 'x')", [m]);
  const reopen = (m) => d1._raw.run("DELETE FROM closed_periods WHERE month=?", [m]);
  await lib.setLocaleSettings(d1, { timeZone: "America/New_York" });
  close("2026-03");
  const row = (date) => [{ row: 2, lines: [{ order: "N-1", date, customer: "Pat", email: "pat@example.test", item: "Mug", qty: "1", price: "10", paid: "yes" }] }];
  let imp = await lib.importOrdersCsv(d1, "acme", row("2026-03-31 22:00 -0400"), { dryRun: true });
  ok("an order imported at 10 pm on 31 March (New York; April in UTC) with March closed: not imported", /2026-03, a month that's closed/.test(imp.results[0].problems.join()));
  imp = await lib.importOrdersCsv(d1, "acme", row("2026-04-01 01:00 -0400"), { dryRun: true });
  ok("…one at 1 am on 1 April is", !/closed/.test(imp.results[0].problems.join()));
  reopen("2026-03");

  console.log("\n=== Typed dates in a New Zealand business ===");
  await lib.setLocaleSettings(d1, { timeZone: AKL });
  const api = makeApi();   // a fresh program: the zone is resolved by the request itself
  const call = async (body) => {
    const res = await api({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x", org: "acme" }, body), clone: () => ({ json: async () => Object.assign({ key: "x", org: "acme" }, body) }), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  await lib.createProduct(d1, "acme", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true });
  const blankId = (await lib.createBlank(d1, { name: "Cap blank", productType: "cap", vendor: "Example Supply", color: "", colors: [{ color: "Navy", sizes: [{ size: "OSFA", quantity: 10, purchasePrice: 3 }] }] })).id;
  await lib.setBlankLink(d1, "acme", "cap", "", "OSFA", blankId, "Navy", "OSFA");
  await lib.insertOrder(d1, { orderId: "NZ1", orgId: "acme", customerName: "Pat", contact: "pat@example.test", paymentMethod: "Cash", placedAt: "2026-03-20T00:00:00.000Z" },
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 1, unitPrice: 20 }]);
  close("2026-04");
  let r = await call({ action: "addPayment", orderId: "NZ1", amount: 5, method: "cash", date: "2026-03-31" });
  const pay = d1.q("SELECT receivedAt FROM order_payments WHERE orderId='NZ1' ORDER BY id DESC")[0];
  ok("a payment dated 31 March, April closed: recorded, on 31 March where the business is (it was 1 April, in the closed month)",
    r.status === 200 && pay && pay.receivedAt === akl && lib.monthOf(pay.receivedAt, AKL) === "2026-03");
  r = await call({ action: "receiveBlanks", blankId, lines: [{ color: "Navy", size: "OSFA", qty: 5, unitCost: 3 }], vendor: "Example Supply", receivedAt: "2026-03-31" });
  const got = d1.q("SELECT occurredAt FROM inventory_movements WHERE kind='purchase' ORDER BY id DESC")[0];
  ok("blanks received 31 March: on 31 March there", r.status === 200 && got && got.occurredAt === akl);
  r = await call({ action: "writeOffBlanks", blankId, color: "Navy", size: "OSFA", qty: 1, reason: "testing", note: "Test", occurredAt: "2026-03-31" });
  const wo = d1.q("SELECT occurredAt FROM inventory_movements WHERE kind='writeoff' ORDER BY id DESC")[0];
  ok("…a write-off dated 31 March: on 31 March there", r.status === 200 && wo && wo.occurredAt === akl);
  r = await call({ action: "createLocalSale", placedAt: "2026-03-31", customerName: "Walk-in", items: [{ productId: "cap", size: "OSFA", qty: 1 }], paymentMethod: "Cash" });
  ok("a local sale dated 31 March: placed on 31 March there", r.status === 200 && d1.q("SELECT COUNT(*) AS n FROM orders WHERE placedAt=?", akl)[0].n === 1);
  reopen("2026-04"); close("2026-03");
  r = await call({ action: "addPayment", orderId: "NZ1", amount: 1, method: "cash", date: "2026-03-31" });
  ok("…and with March closed instead, a payment dated 31 March is refused (it is March's)", r.status === 409 && /March 2026 is closed/.test(r.body.message));
  r = await call({ action: "addPayment", orderId: "NZ1", amount: 1, method: "cash", date: "2026-04-01" });
  const apr = d1.q("SELECT receivedAt FROM order_payments WHERE orderId='NZ1' ORDER BY id DESC")[0];
  ok("…while 1 April goes through, in April", r.status === 200 && lib.monthOf(apr.receivedAt, AKL) === "2026-04" && lib.businessDayOf_(apr.receivedAt, AKL) === "2026-04-01");
  await lib.resolveTimeZone({ DB: d1 });   // as a request does (orders.js onRequestPost)
  ok("an order dated (date only) 31 March counts as all of that day there for the step checks: 9 am on the 31st is after it",
    lib.stageTimeError({ placedAt: akl }, "blankOrdered", "2026-03-30T20:00:00.000Z") === "");
  ok("…11 pm on the 30th is before it, and 11 pm on the 31st is within it", /can't be before the order date \(Mar 31, 2026\)/.test(lib.stageTimeError({ placedAt: akl }, "blankOrdered", "2026-03-30T10:00:00.000Z")) &&
    lib.stageTimeError({ placedAt: "2026-03-20T00:00:00.000Z", blankOrderedAt: akl }, "placed", "2026-03-31T10:00:00.000Z") === "");

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error(e); console.log("test516 ran to the end without crashing: false"); process.exitCode = 1; });
