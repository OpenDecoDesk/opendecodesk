// A right-away owner email that failed is never lost (review, 2026-12-06). A notice of a kind Communications emails
// right away is queued, emailed at once, and marked sent at once unless the roll-up lists it too (email.js
// queueOwnerNotice_); a failed email leaves it queued. But the morning run marked every queued notice handled, listing
// only the kinds the roll-up lists, so a failed right-away notice whose kind the roll-up leaves out (or with roll-ups
// off) was marked handled without the owner ever getting it. Now the morning run lists it (daily-digest.js
// missedRightAway), and with roll-ups off a right-away email that went is marked done at once (no roll-up will list it).
// Real SQL (sql.js), the real migrations, db.js, email.js, deliveryCheck.js and daily-digest.js; invented data.
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + "\nreturn { insertOrder, recordSystemIssue, addOwnerNotice, getOwnerEmailSettings, buildOwnerEmailSettings, setOwnerEmailSettings, ownerNoticeKey, saveRecurringExpense, getRecurringExpensesForDigest, localToday };")();
const mail = new Function(dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\nreturn { sendStripePaymentNotification, sendDisputeNotification, sendEstimateResponseNotification, sendOwnerNewOrderEmail, sendPaymentProblemNotification };")();
const digest = new Function(strip(read("functions/_lib/http.js")) + "\n" +
  "function timingSafeEqual(a, b){ return typeof a === 'string' && a === b; }\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const checkSupplierShipments = async () => ({ checked: 0, errors: [] });\n" +
  dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" + strip(read("functions/api/daily-digest.js")) +
  "\nreturn { runDailyDigest };")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };
const newDb = async () => {
  const d = await createD1();
  d._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d.execFile(read("migrations/" + f));
  d._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t')");
  require("./testlib/vendors.js").seedVendors(d);
  return d;
};
const order = (d, orderId, extra) => lib.insertOrder(d, { orderId, orgId: "acme", customerName: "Cust " + orderId, contact: orderId.toLowerCase() + "@example.test",
  paymentMethod: "Venmo", placedAt: new Date().toISOString(), ...(extra || {}) }, [{ productId: "", name: "Polo", type: "shirt", size: "L", qty: 1, unitPrice: 20 }]);
const dayAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

(async () => {
  const emails = [];
  let mailOk = true;
  global.fetch = async (url, init) => { if (captureMail(url, init, emails)) return mailOk ? MAIL_OK : { ok: false, status: 500, text: async () => "boom", json: async () => ({}) }; return { ok: true, json: async () => ({}) }; };
  const env = (d) => ({ DB: d, ROOT_DOMAIN: "example.test", CRON_SECRET: "k", ...MAIL_ENV });
  const run = async (d, trigger = "scheduled") => { emails.length = 0; const r = await digest.runDailyDigest(env(d), trigger); return { status: r.status, body: JSON.parse(await r.text()) }; };
  const sentAt = (d, id) => d.q("SELECT sentAt FROM owner_notices WHERE orderId = ?", id)[0].sentAt;
  const save = (d, s) => lib.setOwnerEmailSettings(d, s);
  const pay = async (d, orderId, ok_) => { mailOk = ok_; emails.length = 0; const quiet = console.error; console.error = () => {}; try { await mail.sendStripePaymentNotification(env(d), orderId, "acme", 30); } finally { console.error = quiet; mailOk = true; } return emails.length; };

  console.log("=== Right away, left out of the roll-up ===");
  let d1 = await newDb();
  await save(d1, { live: { payments: true }, inRollUp: { payments: false } });
  await pay(d1, "F1", false);
  ok("(the right-away email fails: the notice stays queued)", sentAt(d1, "F1") === null);
  let x = await run(d1);
  ok("the morning roll-up lists it though payments are left out of the roll-up, and it is then handled",
    x.body.sent === true && x.body.notices === 1 && /F1/.test(emails[0].body) && sentAt(d1, "F1") !== null);
  await pay(d1, "S1", true);
  ok("(a right-away email that goes is marked sent at once)", sentAt(d1, "S1") !== null);
  x = await run(d1);
  ok("…so the next morning doesn't list it again: nothing new", x.body.sent === false && emails.every((e) => !/S1/.test(e.body)));

  console.log("\n=== Not right away, left out of the roll-up (unchanged) ===");
  d1 = await newDb();
  await save(d1, { inRollUp: { payments: false } });
  await pay(d1, "Q1", true);
  ok("(not emailed right away: queued)", emails.length === 0 && sentAt(d1, "Q1") === null);
  x = await run(d1);
  ok("left out of the roll-up as chosen, and handled", x.body.sent === false && emails.every((e) => !/Q1/.test(e.body)) && sentAt(d1, "Q1") !== null);

  console.log("\n=== Roll-ups off ===");
  d1 = await newDb();
  await save(d1, { rollUp: false, live: { payments: true } });
  await pay(d1, "R1", true);
  ok("a right-away email that goes, roll-ups off: marked done at once (no roll-up will list it)", emails.length === 1 && sentAt(d1, "R1") !== null);
  await pay(d1, "R2", false);
  ok("(one that fails stays queued)", sentAt(d1, "R2") === null);
  x = await run(d1);
  ok("the morning's problems-only email lists the one that failed, and it is then handled",
    x.body.sent === true && x.body.problemsOnly === true && x.body.notices === 1 && /^Problems to look at/.test(emails[0].subject) && /R2/.test(emails[0].body) && !/R1/.test(emails[0].body) && sentAt(d1, "R2") !== null);
  x = await run(d1);
  ok("…and the next morning there is nothing to send", x.body.sent === false && emails.length === 0);
  await save(d1, { rollUp: false, live: { payments: false } });
  await pay(d1, "R3", true);
  x = await run(d1);
  ok("roll-ups off and not right away: still only handled, not emailed (unchanged)", x.body.sent === false && emails.length === 0 && sentAt(d1, "R3") !== null);

  console.log("\n=== The failed send is still kept when the problems email itself fails ===");
  d1 = await newDb();
  await save(d1, { rollUp: false, live: { payments: true } });
  await pay(d1, "K1", false);
  mailOk = false;
  const quiet = console.error; console.error = () => {};
  try { x = await run(d1); } finally { console.error = quiet; mailOk = true; }
  ok("the problems email fails too: the run says so and the notice stays queued for the next run", x.status === 502 && sentAt(d1, "K1") === null);
  x = await run(d1);
  ok("…which sends it", x.body.sent === true && /K1/.test(emails[0].body) && sentAt(d1, "K1") !== null);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); console.log("test515 ran to the end without crashing: false"); process.exit(1); });
