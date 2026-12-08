const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");
const { ADMIN_ORIGIN, shopOrigin } = require("./testlib/hosts.js");

// A shop's set delivery dates through the real orders.js (migrations/0131): the shop form's updateOrg (checked, saved,
// refused in plain words), the form's "Next dates" (previewDeliveryDates), and placing an order for a delivery date —
// only one of the shop's own dates still open by its order-by day; the order's due date becomes the day the work must
// be done by. Real migrations, db.js, capacity.js and orders.js on sql.js. Invented shop and people only. The days are
// one-off dates counted from today, so the test reads the same on any day.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const mail = [];
global.fetch = async (url, init) => { if (captureMail(url, init, mail)) return MAIL_OK; throw new Error("unexpected fetch " + url); };
const M = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test'; const adminUser = () => null;\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { acme: 'acme' }, orgs: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({});\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/_lib/capacity.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, createProduct, getOrderById, getOrgById, localToday, setOrgDeliveryOptions, cleanDeliveryOptions };")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };
const addDays = (day, n) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (day) => new Date(day + "T12:00:00Z").getUTCDay();
// n business days (Monday–Friday) before day.
const bizBack = (day, n) => { let d = day; while (n > 0) { d = addDays(d, -1); if (weekday(d) % 6) n--; } return d; };

(async () => {
  const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, accent, createdAt, updatedAt, ready) VALUES ('acme','acme','Example Club','#1E7A4C','t','t',1);`);
  await M.setOrgDeliveryOptions(d1, "acme", M.cleanDeliveryOptions([{ type: "pickup" }]).options);
  await M.createProduct(d1, "acme", { productId: "cap", type: "cap", name: "Example Cap", pricingMode: "flat", flatPrice: 25, visible: true, noDesignNeeded: true });
  const env = { DB: d1, SIGNING_SECRET: "s", TIMEZONE: "America/New_York", ...MAIL_ENV };
  const ctx = (request) => ({ env, request, waitUntil: (p) => Promise.resolve(p).catch(() => {}) });
  const post = async (url, body) => { const res = await M.ordersApi(ctx({ url, json: async () => body, headers: { get: () => null } })); return { status: res.status, body: JSON.parse(await res.text()) }; };
  const admin = (body) => post(ADMIN_ORIGIN + "/api/orders", Object.assign({ key: "x" }, body));
  const today = await M.localToday(env);
  const OPEN = addDays(today, 30), CLOSED = addDays(today, 10);
  const SETTINGS = { mode: "dates", extraDates: [OPEN, CLOSED], label: "meeting", minLead: { n: 14, unit: "days" }, handoff: { kind: "bring", readyDaysBefore: 1 } };

  console.log("=== The shop form ===");
  let r = await admin({ action: "updateOrg", orgId: "acme", ready: true, deliveryDates: { mode: "dates", rules: [], extraDates: [] } });
  ok("set dates with no pattern and no date is refused in plain words", r.status === 400 && /Add a pattern or a date/.test(r.body.message));
  r = await admin({ action: "updateOrg", orgId: "acme", ready: true, deliveryDates: { mode: "dates", extraDates: ["2027-02-30"] } });
  ok("a date that doesn't exist is refused", r.status === 400 && /isn't a date/.test(r.body.message));
  r = await admin({ action: "updateOrg", orgId: "acme", ready: true, deliveryDates: { mode: "dates", extraDates: Array.from({ length: 51 }, (_, i) => addDays(today, i + 1)) } });
  ok("more than 50 one-off dates is refused", r.status === 400 && /at most 50/.test(r.body.message));
  r = await admin({ action: "updateOrg", orgId: "acme", ready: true, deliveryDates: { ...SETTINGS, label: "x".repeat(61) } });
  ok("a name over 60 characters is refused", r.status === 400 && /60 characters/.test(r.body.message));
  ok("…and nothing was saved", (await M.getOrgById(d1, "acme")).deliveryDates === null);
  r = await admin({ action: "updateOrg", orgId: "acme", ready: true, deliveryDates: SETTINGS });
  const saved = (await M.getOrgById(d1, "acme")).deliveryDates;
  ok("good settings are saved, tidied", r.status === 200 && saved.mode === "dates" && saved.label === "meeting" && JSON.stringify(saved.extraDates) === JSON.stringify([CLOSED, OPEN]));
  const aud = d1.q("SELECT detail FROM audit_log WHERE action='org.updated' ORDER BY id DESC LIMIT 1")[0];
  ok("the change is in the audit log", !!aud && /deliveryDates/.test(aud.detail));
  r = await admin({ action: "previewDeliveryDates", deliveryDates: SETTINGS });
  ok("Next dates: only dates still open by the order-by day, each with it", r.status === 200 && r.body.dates.length === 1 && r.body.dates[0].day === OPEN && r.body.dates[0].orderBy === addDays(OPEN, -14));
  r = await admin({ action: "previewDeliveryDates", deliveryDates: { mode: "dates", rules: [{ kind: "weekly", weekday: "thu" }] } });
  ok("…at most three, and every one a Thursday", r.body.dates.length === 3 && r.body.dates.every(d => weekday(d.day) === 4 && d.orderBy === ""));
  r = await admin({ action: "previewDeliveryDates", deliveryDates: { mode: "dates" } });
  ok("…a setting that can't be saved says why instead", r.status === 200 && r.body.dates.length === 0 && /Add a pattern/.test(r.body.message));

  console.log("\n=== Ordering for a delivery date ===");
  let seq = 0;
  const order = async (extra = {}) => { const orderId = "P-" + (++seq);
    const res = await post(shopOrigin("acme") + "/api/orders", Object.assign({ orderId, orgId: "acme", customerName: "Alex Sample", contact: "alex@example.com", paymentMethod: "Venmo",
      deliveryOptionId: "pickup", items: [{ productId: "cap", size: "OSFA", qty: 1 }] }, extra));
    return { r: res, orderId }; };
  let o = await order({ deliveryDate: OPEN });
  let ord = await M.getOrderById(d1, o.orderId);
  ok("an open date: the order keeps it and its name", o.r.status === 200 && ord.deliveryDate === OPEN && ord.deliveryLabel === "meeting");
  ok("…and is due the business day before (brought, ready 1 business day before)", ord.dueDate === bizBack(OPEN, 1));
  await new Promise(res => setTimeout(res, 100));
  const longDay = new Date(OPEN + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  ok("the order email says which meeting it's planned for", mail.some(m => JSON.stringify(m).includes(`Your order is planned for the meeting on ${longDay}.`)));
  o = await order({ deliveryDate: OPEN, neededBy: addDays(today, 5) });
  ok("an earlier needed-by date stays the due date", (await M.getOrderById(d1, o.orderId)).dueDate === addDays(today, 5));
  o = await order({ deliveryDate: CLOSED });
  ok("a date past its order-by day is refused, with what to do", o.r.status === 400 && /no longer open/.test(o.r.body.message) && /Refresh/.test(o.r.body.message));
  o = await order({ deliveryDate: addDays(today, 31) });
  ok("a day that isn't one of the shop's dates is refused", o.r.status === 400 && /no longer open/.test(o.r.body.message));
  o = await order({ deliveryDate: "soon" });
  ok("something that isn't a date is refused", o.r.status === 400);
  o = await order({});
  ord = await M.getOrderById(d1, o.orderId);
  ok("no delivery date asked for: an ordinary order", o.r.status === 200 && ord.deliveryDate === "" && !ord.dueDate);

  await admin({ action: "updateOrg", orgId: "acme", ready: true, deliveryDates: { mode: "ship" } });
  ok("Shipped on the form clears the dates", (await M.getOrderById(d1, o.orderId)) && (await M.getOrgById(d1, "acme")).deliveryDates === null);
  o = await order({ deliveryDate: OPEN });
  ord = await M.getOrderById(d1, o.orderId);
  ok("a shop that ships ignores a delivery date sent by an old page", o.r.status === 200 && ord.deliveryDate === "");

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
