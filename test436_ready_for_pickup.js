process.env.TZ = "America/Chicago";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ADMIN_ORIGIN, ROOT } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Ready for pickup (phase 10, migrations/0123): the real db.js, email.js and orders.js on sql.js. Invented data only.
//   1. What a pickup order is (db.js isPickupOrder_): no ship-to address, no tracking number, no live label, and no
//      method or a method that says pickup (a shop's own "Pick up at practice") — never a carrier, never the shop's own
//      delivery, never downloads only. Parsed orders carry pickup, readyForPickupAt and readyEmailAt.
//   2. The stage readyForPickup: a pickup order only, after QA/packed, before it's picked up (delivered); its date fits the
//      others; set one at a time and in bulk; cleared, changed but never first set in the Dates window.
//   3. Who may: the later steps (orders.stepsLate); resending is orders.invoices edit.
//   4. The email: subject, items, where to pick up, what to bring, the pay-online link, the footer; never for a test,
//      voided or email-less order; sent once (readyEmailAt), again on "Send the pickup email again".
//   5. The per-email switches (readyForPickup, shipped): on by default, checked on save, kept when left out; the shipped
//      email follows its switch too.
//   6. The preview and sample kind "ready", and the desktop program's send path.
// The clock is fixed (Nov 20, 2026, noon in Chicago) and the business time zone is America/Chicago.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

// A fixed clock: Date.now() and new Date() with no arguments.
const RealDate = Date;
let NOW = RealDate.parse("2026-11-20T18:00:00.000Z");
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};

global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };
// Who is signed in: globalThis.__role (a built-in role); globalThis.__deny lists functions taken away from it (a custom
// role without the later steps). requireAdmin answers as adminAuth.js does for the action's ACTION_PERM entry.
const rolesCode = roles.adminAs({ roleFrom: "globalThis.__role" }).replace("const { adminUser, adminLevel, adminCan } =", "const __base =");
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const vendorCredentialsReady = () => false;\n" +
  "const smtpSend = async () => ({ ok: false, message: 'no smtp here' }); const decryptVendorCredentials = async () => null;\n" +
  rolesCode + "\n" +
  "const adminUser = __base.adminUser, adminLevel = (r, fn) => (globalThis.__deny || []).includes(fn) ? 'none' : __base.adminLevel(r, fn);\n" +
  "const adminCan = (r, fn, lvl) => !(globalThis.__deny || []).includes(fn) && __base.adminCan(r, fn, lvl);\n" +
  "const requireAdmin = async (env, host, key, request, msg, spec) => { const u = adminUser(request);\n" +
  "  if (!u) return new Response(JSON.stringify({ status: 'error', message: 'Sign in' }), { status: 401 });\n" +
  "  const okay = spec === '*' || (Array.isArray(spec) ? spec.some(e => adminCan(request, e[0], e[1])) : u.role === 'admin');\n" +
  "  return okay ? null : new Response(JSON.stringify({ status: 'error', message: 'Your role cannot do that.' }), { status: 403 }); };\n" +
  "const adminActor = () => 'pat@example.com';\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, createProduct, insertOrder, getOrderById, isPickupOrder_, stagePrereqError, stageTimeError, setFulfillmentStage, orderDatesError,\n" +
  "  getEmailSettings, buildEmailSettings, setEmailSettings, EMAIL_SWITCHES, setBusinessProfile, sendReadyForPickupEmail, buildReadyForPickupEmail, sendShippedEmail,\n" +
  "  setOrderEmailTimestamp, getOrderInvoiceToken, ORDER_DATE_FIELDS, setFeatures, setLocaleSettings, resolveTimeZone, addOrderPayment };")();
const P = new Function(read("functions/_lib/permissions.js").replace(/export (async function|function|const)/g, "$1") + "\nreturn { LATE_STAGES, stageFn };")();

global.caches = { default: { async match() { return undefined; }, async put() {} } };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  // Every email the install sends goes through the real send_ to an EMAIL binding that records it.
  const mail = [];
  let mailFails = false;
  const quiet = async (fn) => { const e = console.error; console.error = () => {}; mailFails = true; try { return await fn(); } finally { mailFails = false; console.error = e; } };
  const env = { DB: d1, SIGNING_SECRET: "test-signing-secret-for-436", TIMEZONE: "America/Chicago",
    EMAIL: { async send(m) { if (mailFails) throw new Error("provider down"); mail.push(m); } } };
  const t = "2026-11-02T15:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, "desc", accent, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','Gear.','#123456','${t}','${t}',1);`);
  await L.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
  ok("the business time zone is Chicago (Global settings → Region)", (await L.resolveTimeZone(env)) === "America/Chicago");
  await L.setBusinessProfile(d1, { name: "Example Stitch Co", mailingAddress: "1 Example Way\nSpringfield, IL 62701", supportEmail: "help@example.com" });
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Club Tee", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true, noBlankNeeded: true });

  const waits = [];
  const settle = async () => { while (waits.length) await Promise.all(waits.splice(0)); };
  const call = async (body, role = "admin", e = env) => {
    globalThis.__role = role;
    const res = await L.ordersApi({ env: e, waitUntil: (p) => { waits.push(Promise.resolve(p).catch(() => {})); },
      request: { url: (e.EDITION === "desktop" ? "http://localhost:8787" : ADMIN_ORIGIN) + "/api/orders", json: async () => Object.assign({ key: "x" }, body), clone() { return this; }, headers: { get: () => null } } });
    const out = { status: res.status, body: JSON.parse(await res.text()) };
    await settle();
    return out;
  };
  const sql = (q) => d1._raw.exec(q);
  const row = (q) => { const r = d1._raw.exec(q); return r.length ? Object.fromEntries(r[0].columns.map((c, i) => [c, r[0].values[0][i]])) : null; };
  const audits = (action) => { const r = d1._raw.exec(`SELECT detail FROM audit_log WHERE action='${action}' ORDER BY id`); return r.length ? r[0].values.map(v => JSON.parse(v[0] || "{}")) : []; };
  // An order of 2 Club Tees ($40), placed Nov 2; `packed` sets made + QA'd and packed (Nov 10, 11:30 PM in Chicago).
  const PACKED = "2026-11-11T05:30:00.000Z";
  const place = async (orderId, extra = {}, { packed = true } = {}) => {
    await L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: t, ...extra },
      [{ productId: "tee", name: "Club Tee", type: "shirt", size: "M", qty: 2, unitPrice: 20 }]);
    if (packed) sql(`UPDATE orders SET manufacturedAt='2026-11-10T15:00:00.000Z', qaPackedAt='${PACKED}' WHERE orderId='${orderId}'`);
    return L.getOrderById(d1, orderId);
  };
  const ADDR = { name: "Pat Example", line1: "12 Elm St", city: "Springfield", state: "IL", zip: "62701" };
  const stage = (orderId, s, extra = {}, role) => call({ action: "setFulfillmentStage", org: "club", orderId, stage: s, ...extra }, role);
  const sentTo = (orderId) => mail.filter(m => String(m.subject).includes(orderId));

  console.log("=== 1. What a pickup order is ===");
  {
    const P_ = L.isPickupOrder_;
    ok("nothing is not a pickup order", P_(null) === false && P_(undefined) === false);
    ok("an order with no address, no tracking and no method is a pickup order", P_({}) === true && P_({ shippingAddress: null, shippingMethod: "" }) === true);
    ok("…an address saved as the text null, as an empty text or with every part blank still is",
      P_({ shippingAddress: "null" }) && P_({ shippingAddress: "  " }) && P_({ shippingAddress: { name: "", line1: " ", city: null } }) && P_({ shippingAddress: JSON.stringify({ line1: "" }) }));
    ok("a ship-to address makes it a shipment, as an object or as saved JSON", !P_({ shippingAddress: ADDR }) && !P_({ shippingAddress: JSON.stringify(ADDR) }));
    ok("…an address that is plain text (not JSON) also counts as an address", P_({ shippingAddress: "12 Elm St, Springfield" }) === false);
    ok("a tracking number makes it a shipment", P_({ trackingNumber: "9400100000000000000001" }) === false && P_({ trackingNumber: "   " }) === true);
    ok("a live shipping label makes it a shipment; a voided label doesn't",
      P_({ labels: [{ trackingNumber: "1Z" }] }) === false && P_({ labels: [{ trackingNumber: "1Z", voidedAt: "2026-11-05T00:00:00Z" }] }) === true && P_({ labels: [null] }) === true);
    ok("downloads only is never a pickup order", P_({ digitalOnly: true }) === false);
    ok("the default option Local pickup, a shop's own option that says pick up, and pick-up spelled with a hyphen are pickup",
      P_({ shippingMethod: "Local pickup" }) && P_({ shippingMethod: "Pick up at practice" }) && P_({ shippingMethod: "Pick-up at the school office" }) && P_({ shippingMethod: "PICKUP" }));
    ok("a shop's own delivery option is not pickup (Team delivery, Hand delivered by the coach)",
      !P_({ shippingMethod: "Team delivery" }) && !P_({ shippingMethod: "Hand delivered by the coach" }));
    ok("a carrier's name is never pickup, even one that mentions pickup (UPS pickup point, USPS Ground Advantage)",
      !P_({ shippingMethod: "UPS pickup point" }) && !P_({ shippingMethod: "USPS Ground Advantage" }) && !P_({ shippingMethod: "FedEx pick up" }) && !P_({ shippingMethod: "Carrier pickup" }));
    ok("a pickup option with an address on the order is a shipment (own delivery with an address is not pickup)",
      !P_({ shippingMethod: "Pick up at practice", shippingAddress: ADDR }) && !P_({ shippingMethod: "Team delivery", shippingAddress: ADDR }));
    ok("…and the word has to stand alone: Pickuptruck freight is not pickup", P_({ shippingMethod: "Pickuptruck freight" }) === false);

    const a = await place("RP-1", {}, { packed: false });
    const b = await place("RP-2", { shippingMethod: "USPS Ground Advantage", shippingAddress: ADDR }, { packed: false });
    const c = await place("RP-3", { shippingMethod: "Pick up at practice" }, { packed: false });
    const dd = await place("RP-4", { shippingMethod: "Team delivery" }, { packed: false });
    ok("an order read back says pickup: true for a pickup order (no method, or a pickup option of the shop's own)", a.pickup === true && c.pickup === true);
    ok("…and pickup: false for a carrier shipment and for the shop's own delivery", b.pickup === false && dd.pickup === false);
    ok("a new order has no Ready for pickup date and no pickup email sent", a.readyForPickupAt === "" && a.readyEmailAt === "");
    sql("INSERT INTO shipping_labels (orderId, shippoTransactionId, carrier, service, amountCents, trackingNumber, purchasedAt) VALUES ('RP-3','tx-436-1','USPS','Ground',500,'9400100000000000000009','2026-11-05T00:00:00Z')");
    ok("an order with a live label bought for it is read back as not pickup", (await L.getOrderById(d1, "RP-3")).pickup === false);
    sql("UPDATE shipping_labels SET voidedAt='2026-11-06T00:00:00Z' WHERE shippoTransactionId='tx-436-1'");
    ok("…and as pickup again once that label is voided", (await L.getOrderById(d1, "RP-3")).pickup === true);
  }

  console.log("=== 2. The stage: a pickup order only, after QA and packed, before it is picked up ===");
  {
    ok("the stage's rule: not a pickup order is refused, saying why",
      L.stagePrereqError({ shippingAddress: ADDR, qaPackedAt: PACKED }, "readyForPickup") === "it isn't a pickup order — it ships or goes out by the shop's own delivery");
    ok("…a pickup order not yet packed is refused, saying so", L.stagePrereqError({ manufacturedAt: PACKED }, "readyForPickup") === "it isn't QA'd and packed yet");
    ok("…a packed pickup order may be marked ready", L.stagePrereqError({ qaPackedAt: PACKED }, "readyForPickup") === "");
    ok("…downloads only says it has nothing to make or ship", /digital product/.test(L.stagePrereqError({ digitalOnly: true, qaPackedAt: PACKED }, "readyForPickup")));
    ok("…an order already picked up (delivered) can't be marked ready again",
      L.stagePrereqError({ qaPackedAt: PACKED, deliveredAt: "2026-11-12T00:00:00.000Z" }, "readyForPickup") === "it's already been picked up");
    ok("Picked up (delivered) still needs only QA and packed on a pickup order", L.stagePrereqError({ qaPackedAt: PACKED }, "delivered") === "");

    await place("RS-SHIP", { shippingMethod: "USPS Ground Advantage", shippingAddress: ADDR });
    let r = await stage("RS-SHIP", "readyForPickup");
    ok("Mark ready for pickup on an order that ships is refused (409), saying it isn't a pickup order",
      r.status === 409 && r.body.message === "Can't mark readyForPickup: it isn't a pickup order — it ships or goes out by the shop's own delivery.");
    await place("RS-TRK", {});
    sql("UPDATE orders SET trackingNumber='9400100000000000000002' WHERE orderId='RS-TRK'");
    r = await stage("RS-TRK", "readyForPickup");
    ok("…and on an order with a tracking number (a carrier shipment)", r.status === 409 && /isn't a pickup order/.test(r.body.message));
    await place("RS-OWN", { shippingMethod: "Team delivery" });
    r = await stage("RS-OWN", "readyForPickup");
    ok("…and on an order going out by the shop's own delivery", r.status === 409 && /isn't a pickup order/.test(r.body.message));
    await place("RS-NEW", {}, { packed: false });
    r = await stage("RS-NEW", "readyForPickup");
    ok("…and on a pickup order not yet QA'd and packed", r.status === 409 && r.body.message === "Can't mark readyForPickup: it isn't QA'd and packed yet.");
    ok("nothing was stamped and nothing was sent by those refusals",
      ["RS-SHIP", "RS-TRK", "RS-OWN", "RS-NEW"].every(id => !row(`SELECT readyForPickupAt FROM orders WHERE orderId='${id}'`).readyForPickupAt) && mail.length === 0);

    await place("RS-1", {});
    r = await stage("RS-1", "readyForPickup", { at: "2026-11-11T05:00:00.000Z" });
    ok("a time before it was QA'd and packed is refused (409), on the shop's clock (Chicago: Nov 10, 11:30 PM)",
      r.status === 409 && r.body.message === "Ready for pickup can't be before it was QA'd and packed (Nov 10, 2026, 11:30 PM).");
    r = await stage("RS-1", "readyForPickup", { at: "2026-11-21T18:00:00.000Z" });
    ok("a time in the future is refused (400)", r.status === 400 && r.body.message === "That's in the future — pick when it happened.");
    r = await stage("RS-1", "readyForPickup", { at: "2026-11-12T06:15:00.000Z" });
    ok("a packed pickup order is marked ready (200) at the chosen time", r.status === 200 && r.body.timestamp === "2026-11-12T06:15:00.000Z"
      && row("SELECT readyForPickupAt FROM orders WHERE orderId='RS-1'").readyForPickupAt === "2026-11-12T06:15:00.000Z");
    const o1 = await L.getOrderById(d1, "RS-1");
    ok("…the customer gets one pickup email, and readyEmailAt says when it went out", sentTo("RS-1").length === 1 && o1.readyEmailAt === new Date(NOW).toISOString());
    const au = audits("order.fulfillment_stage").pop();
    ok("…the step is in the audit log", au && au.stage === "readyForPickup" && au.at === "2026-11-12T06:15:00.000Z");

    NOW += 60000;
    r = await stage("RS-1", "readyForPickup");
    // Phase 12: a step already done is refused (409 already_done) rather than taken again; either way the email goes once.
    ok("marking it ready again is refused as already done and sends nothing more (the email goes once)", r.status === 409 && r.body.code === "already_done" && sentTo("RS-1").length === 1
      && (await L.getOrderById(d1, "RS-1")).readyEmailAt === o1.readyEmailAt);
    ok("…and keeps the first Ready for pickup time (no new date without a chosen time)",
      row("SELECT readyForPickupAt FROM orders WHERE orderId='RS-1'").readyForPickupAt === "2026-11-12T06:15:00.000Z");
    ok("…the step's own result says whether this call made it ready",
      (await L.setFulfillmentStage(d1, "RS-1", "readyForPickup", { at: "2026-11-12T06:15:00.000Z" })).changed === false);

    r = await stage("RS-1", "delivered", { at: "2026-11-12T06:00:00.000Z" });
    ok("Picked up (delivered) before it was ready for pickup is refused (409)",
      r.status === 409 && r.body.message === "Delivered can't be before it was ready for pickup (Nov 12, 2026, 12:15 AM).");
    r = await stage("RS-1", "delivered", { at: "2026-11-13T23:30:00.000Z" });
    ok("Picked up after it was ready is accepted", r.status === 200 && row("SELECT deliveredAt FROM orders WHERE orderId='RS-1'").deliveredAt === "2026-11-13T23:30:00.000Z");
    ok("a Ready for pickup time after it was picked up is refused, naming the pickup",
      L.stageTimeError(await L.getOrderById(d1, "RS-1"), "readyForPickup", "2026-11-14T12:00:00.000Z") === "Ready for pickup can't be after it was delivered (Nov 13, 2026, 5:30 PM)");
    const mailsBefore = mail.length;
    sql("UPDATE orders SET readyForPickupAt=NULL WHERE orderId='RS-1'");
    r = await stage("RS-1", "readyForPickup");
    ok("an order already picked up can't be marked ready for pickup (409) and the customer isn't emailed",
      r.status === 409 && r.body.message === "Can't mark readyForPickup: it's already been picked up." && mail.length === mailsBefore);
    sql("UPDATE orders SET readyForPickupAt='2026-11-12T06:15:00.000Z' WHERE orderId='RS-1'");
    // The Orders page's stage menu (admin.js FULFILLMENT_STAGES) offers it on the same orders.
    const menu = new Function("return " + read("public/admin.js").match(/\{ stage: "readyForPickup",[^\n]*?\}(?=,\n)/)[0])();
    const offered = (o) => menu.prereqCheck(o[menu.prereqField]) && menu.prereq2(o);
    ok("the stage menu offers Mark ready for pickup on a packed pickup order only, and not once it's picked up",
      menu.label === "Mark ready for pickup" && offered({ pickup: true, qaPackedAt: PACKED }) && !offered({ pickup: false, qaPackedAt: PACKED })
      && !offered({ pickup: true, qaPackedAt: "" }) && !offered({ pickup: true, qaPackedAt: PACKED, deliveredAt: "2026-11-13T23:30:00.000Z" }));

    r = await call({ action: "setFulfillmentStage", org: "club", orderId: "RS-1" });
    ok("a step with no stage named is refused (400)", r.status === 400 && r.body.message === "Pick a shop, an order and a stage.");
    ok("the stage has its own date column and comes after QA/packed in the list of an order's dates",
      L.ORDER_DATE_FIELDS.indexOf("readyForPickupAt") === L.ORDER_DATE_FIELDS.indexOf("qaPackedAt") + 1 && L.ORDER_DATE_FIELDS.indexOf("readyForPickupAt") < L.ORDER_DATE_FIELDS.indexOf("deliveredAt"));
    ok("a whole set of dates with Ready for pickup before QA and packed is out of order",
      L.orderDatesError({ placedAt: t, qaPackedAt: PACKED, readyForPickupAt: "2026-11-11T04:00:00.000Z" }) === "Ready for pickup (Nov 10, 2026, 10:00 PM) can't be before it was QA'd and packed (Nov 10, 2026, 11:30 PM)");
    ok("…and Picked up before Ready for pickup is too",
      L.orderDatesError({ placedAt: t, qaPackedAt: PACKED, readyForPickupAt: "2026-11-12T00:00:00.000Z", deliveredAt: "2026-11-11T23:00:00.000Z" }) === "Delivered (Nov 11, 2026, 5:00 PM) can't be before it was ready for pickup (Nov 11, 2026, 6:00 PM)");
  }

  console.log("=== 3. The Dates window: Ready for pickup is changed or cleared there, never first set ===");
  {
    await place("RD-1", {});
    let r = await call({ action: "setOrderDates", orderId: "RD-1", dates: { readyForPickupAt: "2026-11-12T00:00:00.000Z" } });
    ok("setting Ready for pickup for the first time in the Dates window is refused (400), pointing to the stage menu",
      r.status === 400 && r.body.message === "Ready for pickup is set by marking the order ready (stage menu), not here." && !(await L.getOrderById(d1, "RD-1")).readyForPickupAt);
    r = await call({ action: "setOrderDates", orderId: "RD-1", dates: { readyForPickupAt: "" } });
    ok("clearing a date the order doesn't have changes nothing", r.status === 200 && r.body.changed === 0);
    await stage("RD-1", "readyForPickup", { at: "2026-11-12T00:00:00.000Z" });
    const firstSent = sentTo("RD-1").length;
    r = await call({ action: "setOrderDates", orderId: "RD-1", dates: { readyForPickupAt: "2026-11-12T03:00:00.000Z" } });
    ok("once set, its date can be changed there (200)", r.status === 200 && (await L.getOrderById(d1, "RD-1")).readyForPickupAt === "2026-11-12T03:00:00.000Z");
    r = await call({ action: "setOrderDates", orderId: "RD-1", dates: { readyForPickupAt: "2026-11-11T05:00:00.000Z" } });
    ok("…but not to before it was QA'd and packed (409)", r.status === 409 && r.body.message === "Ready for pickup (Nov 10, 2026, 11:00 PM) can't be before it was QA'd and packed (Nov 10, 2026, 11:30 PM).");
    r = await call({ action: "setOrderDates", orderId: "RD-1", dates: { readyForPickupAt: "not a date" } });
    ok("…a date that isn't one is refused, naming the step", r.status === 400 && r.body.message === "Ready for pickup: That date and time isn't valid.");
    r = await call({ action: "setOrderDates", orderId: "RD-1", dates: { readyForPickupAt: "2026-11-13T00:00:00.000Z" } }, "admin");
    globalThis.__deny = ["orders.stepsLate"];
    r = await call({ action: "setOrderDates", orderId: "RD-1", dates: { readyForPickupAt: "2026-11-13T01:00:00.000Z" } }, "manager");
    ok("…changing it needs the later steps: a role without them is refused (403)", r.status === 403 && r.body.message === "Your role can't set that step. Ask an admin.");
    globalThis.__deny = [];
    r = await call({ action: "setOrderDates", orderId: "RD-1", dates: { readyForPickupAt: null } });
    ok("Undo: clearing Ready for pickup there takes the step off (200)", r.status === 200 && (await L.getOrderById(d1, "RD-1")).readyForPickupAt === "");
    ok("…changing or clearing the date sends no email", sentTo("RD-1").length === firstSent);
    NOW += 60000;
    r = await stage("RD-1", "readyForPickup");
    ok("marking it ready again after an undo sends the pickup email again and moves readyEmailAt",
      r.status === 200 && sentTo("RD-1").length === firstSent + 1 && (await L.getOrderById(d1, "RD-1")).readyEmailAt === new Date(NOW).toISOString());
  }

  console.log("=== 4. In bulk ===");
  {
    await place("RB-1", {});
    await place("RB-2", { shippingMethod: "Local pickup" });
    await place("RB-3", { shippingMethod: "USPS Ground Advantage", shippingAddress: ADDR });
    await place("RB-4", {}, { packed: false });
    let r = await call({ action: "bulkSetFulfillmentStage", org: "club", stage: "readyForPickup", orderIds: ["RB-1", "RB-2", "RB-3", "RB-4", "RB-1"] });
    ok("→ Ready for pickup marks the packed pickup orders and skips the rest, saying why",
      r.status === 200 && r.body.updated === 2 && r.body.skipped === 2
      && JSON.stringify(r.body.errors) === JSON.stringify(["RB-3: can't mark readyForPickup — it isn't a pickup order — it ships or goes out by the shop's own delivery", "RB-4: can't mark readyForPickup — it isn't QA'd and packed yet"]));
    ok("…each pickup order marked ready gets its one pickup email; the skipped ones get none",
      sentTo("RB-1").length === 1 && sentTo("RB-2").length === 1 && sentTo("RB-3").length === 0 && sentTo("RB-4").length === 0
      && !!(await L.getOrderById(d1, "RB-2")).readyEmailAt && !(await L.getOrderById(d1, "RB-3")).readyForPickupAt);
    const au = audits("order.bulk_fulfillment_stage").pop();
    ok("…and the audit log says how many were done and skipped", au && au.stage === "readyForPickup" && au.updated === 2 && au.skipped === 2);
    r = await call({ action: "bulkSetFulfillmentStage", org: "club", stage: "readyForPickup", orderIds: ["RB-1", "RB-2"] });
    ok("doing it again sends nothing more", r.status === 200 && r.body.updated === 2 && sentTo("RB-1").length === 1 && sentTo("RB-2").length === 1);
    await place("RB-5", {});
    r = await call({ action: "bulkSetFulfillmentStage", org: "club", stage: "readyForPickup", orderIds: ["RB-5"], at: "2026-11-11T05:00:00.000Z" });
    ok("one time for all that doesn't fit an order skips it, saying why",
      r.body.updated === 0 && r.body.errors[0] === "RB-5: can't mark readyForPickup — Ready for pickup can't be before it was QA'd and packed (Nov 10, 2026, 11:30 PM)" && sentTo("RB-5").length === 0);
    r = await call({ action: "bulkSetFulfillmentStage", org: "club", stage: "readyToGo", orderIds: ["RB-5"] });
    ok("an unknown stage is still refused (400)", r.status === 400 && r.body.message === "That isn't one of the order stages.");
  }

  console.log("=== 5. Who may ===");
  {
    ok("Ready for pickup is one of the later steps (orders.stepsLate), like Shipped and Delivered",
      P.LATE_STAGES.includes("readyForPickup") && P.stageFn("readyForPickup") === "orders.stepsLate" && P.stageFn("blankOrdered") === "orders.stepsEarly");
    for (const role of ["production", "staff", "manager", "admin"]) {
      const id = "RW-" + role.toUpperCase();
      await place(id, {});
      const r = await stage(id, "readyForPickup", {}, role);
      ok(`${{ production: "Production", staff: "Back office", manager: "Manager", admin: "Admin" }[role]} may mark an order ready for pickup`, r.status === 200 && sentTo(id).length === 1);
    }
    await place("RW-NONE", {});
    globalThis.__deny = ["orders.stepsLate"];
    let r = await stage("RW-NONE", "readyForPickup", {}, "manager");
    ok("a role without the later steps is refused (403), and nothing is sent", r.status === 403 && r.body.message === "Your role can't set that step. Ask an admin." && sentTo("RW-NONE").length === 0);
    r = await call({ action: "bulkSetFulfillmentStage", org: "club", stage: "readyForPickup", orderIds: ["RW-NONE"] }, "manager");
    ok("…in bulk too", r.status === 403 && !(await L.getOrderById(d1, "RW-NONE")).readyForPickupAt);
    globalThis.__deny = [];
    r = await stage("RW-NONE", "readyForPickup", {}, null);
    ok("nobody signed in is refused", r.status === 401);
    ok("sending the pickup email again: Back office, Manager and Admin (orders.invoices edit), not Production",
      roles.may("staff", "resendEmail") && roles.may("manager", "resendEmail") && !roles.may("production", "resendEmail"));
    r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RW-ADMIN" }, "production");
    ok("…Production asking is refused (403)", r.status === 403);
    r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RW-ADMIN" }, "staff");
    ok("…Back office asking sends it", r.status === 200 && r.body.resent === "readyForPickup" && sentTo("RW-ADMIN").length === 2);
    ok("turning the email switches on or off and sending a sample are Admin only; a Manager may read them and preview",
      roles.lowest("updateEmailSettings") === "admin" && roles.lowest("sendSampleEmail") === "admin" && roles.lowest("getEmailSettings") === "manager" && roles.lowest("previewCustomerEmail") === "manager");
    r = await call({ action: "updateEmailSettings", emailSettings: { readyForPickup: false } }, "manager");
    ok("…a Manager turning a switch off is refused (403) and it stays on", r.status === 403 && (await L.getEmailSettings(d1)).readyForPickup === true);
  }

  console.log("=== 6. The email ===");
  {
    const before = mail.length;
    await place("RE-1", { shippingMethod: "Pick up at practice", customerName: "Pat <Example>" });
    await stage("RE-1", "readyForPickup");
    const m = sentTo("RE-1")[0];
    ok("subject: Your order is ready for pickup — the order number", !!m && m.subject === "Your order is ready for pickup — RE-1" && mail.length === before + 1);
    ok("it goes to the customer", m.to === "pat@example.com");
    ok("it names the items (Club Tee, size M, 2)", /Club Tee/.test(m.html) && /Club Tee/.test(m.text) && /\bM\b/.test(m.text));
    ok("where: the shop's pickup option, then the business's mailing address on one line",
      m.text.includes("Pick it up at: Pick up at practice — 1 Example Way, Springfield, IL 62701") && m.html.includes("<strong>Pick it up at:</strong> Pick up at practice — 1 Example Way, Springfield, IL 62701"));
    ok("the customer's name is written safely (escaped in the html)", m.html.includes("Hi Pat &lt;Example&gt;,") && !m.html.includes("<Example>"));
    ok("with a balance due and no invoice page: Please bring the amount, with no pay-online link",
      m.text.includes("Please bring $40.00 when you pick it up.") && !/Pay online/.test(m.text) && !/Pay online/.test(m.html));
    ok("the footer is the business's own (name, address, support email)",
      m.text.includes("Example Stitch Co") && m.text.includes("help@example.com") && m.html.includes("Example Stitch Co") && !/%%FOOTER/.test(m.html + m.text));
    ok("it says how to ask a question", m.text.includes("Questions? Reply to this email."));

    await place("RE-2", { shippingMethod: "Local pickup" });
    sql("INSERT INTO order_invoices (token, orderId, orgId, sentTo, sentAt) VALUES ('tok436pickupAAAA','RE-2','club','pat@example.com','2026-11-03T00:00:00Z')");
    await stage("RE-2", "readyForPickup");
    const m2 = sentTo("RE-2")[0];
    ok("the default Local pickup option isn't repeated: the address alone", m2.text.includes("Pick it up at: 1 Example Way, Springfield, IL 62701") && !/Local pickup —/.test(m2.text));
    ok("with an invoice page: Please bring the amount, or pay online, linking to the shop's invoice page",
      m2.text.includes("Please bring $40.00 when you pick it up, or pay online before you come.") && m2.text.includes("Pay online: https://club." + ROOT + "/?invoice=tok436pickupAAAA")
      && m2.html.includes('<a href="https://club.' + ROOT + '/?invoice=tok436pickupAAAA">Pay online</a>'));

    await place("RE-3", {});
    await L.addOrderPayment(d1, "RE-3", 40, "Check 1001", "", { receivedAt: "2026-11-03T00:00:00Z" });
    sql("INSERT INTO order_invoices (token, orderId, orgId, sentTo, sentAt) VALUES ('tok436pickupBBBB','RE-3','club','pat@example.com','2026-11-03T00:00:00Z')");
    const o3 = await L.getOrderById(d1, "RE-3");
    await stage("RE-3", "readyForPickup");
    const m3 = sentTo("RE-3")[0];
    ok("paid in full: nothing to bring and no pay link", Number(o3.balanceDue) === 0 && !!m3 && !/Please bring/.test(m3.text) && !/invoice=/.test(m3.text + m3.html));

    const net = L.buildReadyForPickupEmail(env, { orderId: "RE-N30", contact: "pat@example.com", customerName: "Pat", items: [], balanceDue: 40, net30: 1 }, { payUrl: "https://club.example.com/?invoice=x" });
    ok("on Net 30 terms the balance isn't asked for at pickup", !/Please bring/.test((await net).text));
    const noWhere = await L.buildReadyForPickupEmail(env, { orderId: "RE-X", contact: "pat@example.com", customerName: "Pat", items: [], balanceDue: 0, shippingMethod: "" }, { profile: { name: "Example Stitch Co" } });
    ok("with no pickup option named and no address on file: it asks the customer to reply for where and when",
      noWhere.text.includes("Reply to this email and we'll tell you where and when to pick it up.") && noWhere.html.includes("Reply to this email and we") && !/Pick it up at/.test(noWhere.text));
    const placeOnly = await L.buildReadyForPickupEmail(env, { orderId: "RE-Y", contact: "pat@example.com", items: [], balanceDue: 0, shippingMethod: "Pick up at the gym" }, { profile: {} });
    ok("…a named option with no address on file names the option alone", placeOnly.text.includes("Pick it up at: Pick up at the gym\n"));
    const pickupWord = await L.buildReadyForPickupEmail(env, { orderId: "RE-Z", contact: "pat@example.com", items: [], balanceDue: 0, shippingMethod: "Pick-up" }, { profile: { mailingAddress: "9 Example Rd" } });
    ok("…an option called just Pickup (or Pick-up) isn't a place: the address alone", pickupWord.text.includes("Pick it up at: 9 Example Rd\n"));
    const cancelled = await L.buildReadyForPickupEmail(env, { orderId: "RE-C", contact: "pat@example.com", balanceDue: 0,
      items: [{ name: "Club Tee", size: "M", qty: 1, unitPrice: 20, lineTotal: 20 }, { name: "Example Scarf", qty: 1, unitPrice: 15, lineTotal: 15, cancelDate: "2026-11-04" }] }, { profile: {} });
    ok("a cancelled line isn't in the items", /Club Tee/.test(cancelled.html) && !/Example Scarf/.test(cancelled.html + cancelled.text));

    const sends = mail.length;
    await place("RE-T", { isTest: true });
    let r = await stage("RE-T", "readyForPickup");
    ok("a test order is marked ready but no email goes out", r.status === 200 && mail.length === sends && !(await L.getOrderById(d1, "RE-T")).readyEmailAt);
    await place("RE-V", {});
    sql("UPDATE orders SET voidedAt='2026-11-15T00:00:00Z' WHERE orderId='RE-V'");
    ok("a voided order gets no email", (await L.sendReadyForPickupEmail(env, await L.getOrderById(d1, "RE-V"), { force: true })) === false && mail.length === sends);
    await place("RE-E", { contact: "in person" });
    r = await stage("RE-E", "readyForPickup");
    ok("an order with no email address is marked ready, nothing is sent, readyEmailAt stays empty",
      r.status === 200 && mail.length === sends && !(await L.getOrderById(d1, "RE-E")).readyEmailAt);
    ok("…the send itself says no for each of those", (await L.sendReadyForPickupEmail(env, null)) === false
      && (await L.sendReadyForPickupEmail(env, { orderId: "x", contact: "", items: [] })) === false
      && (await L.sendReadyForPickupEmail(env, { orderId: "x", contact: "pat@example.com", isTest: true, items: [] })) === false);

    await place("RE-F", {});
    r = await quiet(() => stage("RE-F", "readyForPickup"));
    ok("when the provider fails, the step still stands but readyEmailAt stays empty (nothing went out)",
      r.status === 200 && !!(await L.getOrderById(d1, "RE-F")).readyForPickupAt && !(await L.getOrderById(d1, "RE-F")).readyEmailAt);
    ok("…and the failure is recorded for Communications", !!row("SELECT kind FROM system_issues WHERE kind='email_failed'"));
  }

  console.log("=== 7. Send the pickup email again ===");
  {
    await place("RR-1", {});
    let r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RR-1" });
    ok("before the order is marked ready it is refused (409)", r.status === 409 && r.body.message === "Mark the order Ready for pickup first.");
    await stage("RR-1", "readyForPickup");
    const first = (await L.getOrderById(d1, "RR-1")).readyEmailAt;
    NOW += 3600000;
    r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RR-1" });
    ok("once ready, it sends the email again (200) and readyEmailAt moves to now",
      r.status === 200 && r.body.resent === "readyForPickup" && r.body.readyEmailAt === new Date(NOW).toISOString() && r.body.readyEmailAt !== first && sentTo("RR-1").length === 2);
    const au = audits("order.pickup_email_resent").pop();
    ok("…and the audit log says it was sent again, to whom", !!au && au.to === "pat@example.com");
    await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, readyForPickup: false, shipped: true } });
    r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RR-1" });
    ok("…it sends even with the Ready for pickup email switched off", r.status === 200 && sentTo("RR-1").length === 3);
    await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, readyForPickup: true, shipped: true } });
    r = await quiet(() => call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RR-1" }));
    ok("a send that fails answers 502, pointing to Communications", r.status === 502 && r.body.message === "The email couldn't be sent — see Communications.");
    await place("RR-T", { isTest: true });
    sql("UPDATE orders SET readyForPickupAt='2026-11-12T00:00:00.000Z' WHERE orderId='RR-T'");
    r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RR-T" });
    ok("a test order is refused (409)", r.status === 409 && r.body.message === "This is a test or voided order — no pickup email goes out.");
    await place("RR-V", {});
    sql("UPDATE orders SET readyForPickupAt='2026-11-12T00:00:00.000Z', voidedAt='2026-11-13T00:00:00Z' WHERE orderId='RR-V'");
    r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RR-V" });
    ok("…and a voided one", r.status === 409 && r.body.message === "This is a test or voided order — no pickup email goes out.");
    await place("RR-E", { contact: "call 555-0100" });
    sql("UPDATE orders SET readyForPickupAt='2026-11-12T00:00:00.000Z' WHERE orderId='RR-E'");
    r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RR-E" });
    ok("an order without an email address is refused (400)", r.status === 400 && r.body.message === "This order has no valid email address on file.");
    const n = sentTo("RR-1").length;
    r = await call({ action: "resendEmail", org: "club", orderId: "RR-1" });
    ok("without which: readyForPickup, Resend still sends the order-received email (not the pickup one)",
      r.status === 200 && sentTo("RR-1").length === n + 1 && !/ready for pickup/.test(sentTo("RR-1").pop().subject));
  }

  console.log("=== 8. The per-email switches ===");
  {
    sql("DELETE FROM global_settings WHERE key='emailSettings'");
    ok("all are on by default, with attachPdf", JSON.stringify(await L.getEmailSettings(d1)) === JSON.stringify({ attachPdf: true, paymentReceived: true, readyForPickup: true, shipped: true }));
    ok("the switches are paymentReceived, readyForPickup and shipped", JSON.stringify(L.EMAIL_SWITCHES) === JSON.stringify(["paymentReceived", "readyForPickup", "shipped"]));
    ok("with no database or no settings table the defaults stand (before the migration)",
      JSON.stringify(await L.getEmailSettings(null)) === JSON.stringify({ attachPdf: true, paymentReceived: true, readyForPickup: true, shipped: true })
      && (await L.getEmailSettings({ prepare() { throw new Error("no such table: global_settings"); } })).shipped === true);
    let r = await call({ action: "getEmailSettings" });
    ok("getEmailSettings answers all three", r.status === 200 && r.body.emailSettings.readyForPickup === true && r.body.emailSettings.shipped === true);
    r = await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, readyForPickup: false } });
    ok("turning Ready for pickup off saves it, the shipped switch left as it was",
      r.status === 200 && r.body.emailSettings.readyForPickup === false && r.body.emailSettings.shipped === true);
    const au = audits("settings.email_set").pop();
    ok("…the audit log has what changed, from and to", !!au && JSON.stringify(au.readyForPickup) === JSON.stringify({ from: true, to: false }) && !("shipped" in au));
    r = await call({ action: "updateEmailSettings", emailSettings: { attachPdf: false } });
    ok("a save that leaves the switches out keeps what is saved (attachPdf only)", r.status === 200 && r.body.emailSettings.readyForPickup === false && r.body.emailSettings.attachPdf === false);
    r = await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, readyForPickup: "yes" } });
    ok("a switch that isn't true or false is refused (400), saying which", r.status === 400 && r.body.message === "The ready for pickup email switch must be on or off.");
    r = await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, shipped: 1 } });
    ok("…the shipped one too", r.status === 400 && r.body.message === "The shipped email switch must be on or off.");
    ok("…and a refused save changes nothing", JSON.stringify(await L.getEmailSettings(d1)) === JSON.stringify({ attachPdf: false, paymentReceived: true, readyForPickup: false, shipped: true }));
    let threw = "";
    try { await L.buildEmailSettings(d1, { readyForPickup: null }); } catch (e) { threw = e.userFacing ? e.message : ""; }
    ok("buildEmailSettings refuses null as a switch, as a message for the user", threw === "The ready for pickup email switch must be on or off.");
    ok("buildEmailSettings with nothing given keeps the saved switches", JSON.stringify((await L.buildEmailSettings(d1, null)).value) === JSON.stringify({ attachPdf: true, paymentReceived: true, readyForPickup: false, shipped: true }));

    r = await call({ action: "saveGlobalSettingsAll", settings: { email: { attachPdf: true, readyForPickup: true, shipped: "off" } } });
    ok("Save all with a bad switch is refused (400), naming it and its section, and saves nothing", r.status === 400 && r.body.message === "The shipped email switch must be on or off." && !!r.body.section
      && (await L.getEmailSettings(d1)).readyForPickup === false);
    r = await call({ action: "saveGlobalSettingsAll", settings: { email: { attachPdf: true, readyForPickup: true, shipped: false } } });
    ok("Save all saves both switches", r.status === 200 && JSON.stringify(await L.getEmailSettings(d1)) === JSON.stringify({ attachPdf: true, paymentReceived: true, readyForPickup: true, shipped: false }));

    await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, readyForPickup: false, shipped: false } });
    await place("RX-1", {});
    const n = mail.length;
    r = await stage("RX-1", "readyForPickup");
    ok("with Ready for pickup off, marking ready sends nothing and readyEmailAt stays empty",
      r.status === 200 && mail.length === n && !(await L.getOrderById(d1, "RX-1")).readyEmailAt);
    await place("RX-S", { shippingMethod: "USPS Ground Advantage", shippingAddress: ADDR });
    r = await stage("RX-S", "shipped", { trackingNumber: "9400100000000000000003" });
    ok("with Shipped off, marking an order shipped sends no shipped email", r.status === 200 && mail.length === n);
    ok("…the shipped email's own send says no while it is off", (await L.sendShippedEmail(env, await L.getOrderById(d1, "RX-S"), { carrier: "USPS", tracking: "9400100000000000000003" })) === false);
    await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, readyForPickup: true, shipped: true } });
    await place("RX-S2", { shippingMethod: "USPS Ground Advantage", shippingAddress: ADDR });
    r = await stage("RX-S2", "shipped", { trackingNumber: "9400100000000000000004" });
    ok("with Shipped back on, the shipped email goes out", r.status === 200 && sentTo("RX-S2").length === 1 && /has shipped/.test(sentTo("RX-S2")[0].subject));
    ok("a database that can't be read leaves every email on", (await L.sendShippedEmail({ ...env, DB: { prepare() { throw new Error("down"); } } },
      { orderId: "RX-S3", contact: "pat@example.com", items: [], customerName: "Pat" }, { carrier: "USPS", tracking: "1" })) === true);
  }

  console.log("=== 9. The preview and sample: kind ready ===");
  {
    let r = await call({ action: "previewCustomerEmail", kind: "ready" });
    const pv = r.body.preview || {};
    ok("the preview of kind ready is the pickup email for the sample order", r.status === 200 && pv.subject === "Your order is ready for pickup — SAMPLE-1001");
    ok("…a pickup example: its items, no shipping address, the business's address as where to pick up",
      /Club T-shirt/.test(pv.text) && /Sticker pack/.test(pv.text) && pv.text.includes("Pick it up at: 1 Example Way, Springfield, IL 62701") && !/Elm St/.test(pv.text));
    ok("…with what to bring and a pay-online link to a sample invoice on the install's domain",
      /Please bring \$\d+\.\d\d when you pick it up, or pay online before you come\./.test(pv.text) && pv.text.includes("Pay online: https://" + ROOT + "/?invoice=SAMPLE"));
    ok("…and the business's footer filled in", pv.text.includes("Example Stitch Co") && !/%%/.test(pv.text + pv.html));
    r = await call({ action: "previewCustomerEmail", kind: "ready", example: "shipping" });
    ok("kind ready is always the pickup example, even when the shipping example is asked for", r.body.preview.text.includes("Club T-shirt") && !/Elm St/.test(r.body.preview.text));
    r = await call({ action: "previewCustomerEmail", kind: "readyish" });
    ok("an unknown kind still previews the order-received email", r.status === 200 && !/ready for pickup/i.test(r.body.preview.subject));
    const n = mail.length;
    r = await call({ action: "sendSampleEmail", kind: "ready" });
    ok("Send me a sample of kind ready sends it to the owner, marked as a sample",
      r.status === 200 && r.body.message === "Sent to your inbox." && mail.length === n + 1 && mail[mail.length - 1].subject === "[Sample] Your order is ready for pickup — SAMPLE-1001");
    await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, readyForPickup: false, shipped: true } });
    r = await call({ action: "previewCustomerEmail", kind: "ready" });
    ok("the preview still shows with the switch off", r.status === 200 && r.body.preview.subject === "Your order is ready for pickup — SAMPLE-1001");
    await call({ action: "updateEmailSettings", emailSettings: { attachPdf: true, readyForPickup: true, shipped: true } });
  }

  console.log("=== 10. The desktop program ===");
  {
    const posted = [];
    const desk = { DB: d1, EDITION: "desktop", TIMEZONE: "America/Chicago",
      MAILER: { async fetch(url, init) { posted.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; } } };
    await place("RK-1", {});
    sql("INSERT INTO order_invoices (token, orderId, orgId, sentTo, sentAt) VALUES ('tok436pickupCCCC','RK-1','club','pat@example.com','2026-11-03T00:00:00Z')");
    let r = await call({ action: "setFulfillmentStage", org: "club", orderId: "RK-1", stage: "readyForPickup" }, "admin", desk);
    const p = posted[0];
    ok("on the desktop, marking ready sends the pickup email through the program's mailbox", r.status === 200 && posted.length === 1 && p.url === "https://mailer.desktop.invalid/send"
      && p.body.subject === "Your order is ready for pickup — RK-1" && p.body.to === "pat@example.com");
    ok("…with the balance to bring but no pay-online link (the desktop has no site)",
      p.body.text.includes("Please bring $40.00 when you pick it up.") && !/invoice=|Pay online/.test(p.body.text + p.body.html));
    ok("…and readyEmailAt is stamped", !!(await L.getOrderById(d1, "RK-1")).readyEmailAt);
    r = await call({ action: "previewCustomerEmail", kind: "ready" }, "admin", desk);
    ok("the desktop preview has no pay-online link either", r.status === 200 && !/invoice=|Pay online/.test(r.body.preview.text));
    await place("RK-2", {});
    const off = { DB: d1, EDITION: "desktop", TIMEZONE: "America/Chicago" };
    r = await call({ action: "setFulfillmentStage", org: "club", orderId: "RK-2", stage: "readyForPickup" }, "admin", off);
    ok("before the desktop's email is set up, marking ready sends nothing and readyEmailAt stays empty",
      r.status === 200 && posted.length === 1 && !(await L.getOrderById(d1, "RK-2")).readyEmailAt);
    r = await call({ action: "resendEmail", which: "readyForPickup", org: "club", orderId: "RK-2" }, "admin", off);
    ok("…and Send the pickup email again is refused (403), saying email isn't set up",
      r.status === 403 && r.body.code === "desktop" && r.body.message === "Email isn't set up. Add your mailbox under Global settings → Email.");
    ok("a pay link given to the builder is dropped on the desktop",
      !/Pay online/.test((await L.buildReadyForPickupEmail(desk, { orderId: "RK-3", contact: "pat@example.com", items: [], balanceDue: 5 }, { payUrl: "https://club.example.com/?invoice=z", profile: {} })).text));
  }

  finished = true;
})();
