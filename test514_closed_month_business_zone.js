const fs = require("fs");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { createD1 } = require("./testlib/d1-shim.js");

// Closed months are the business's months (review, 2026-12-06). The reports put a moment in the month its time zone
// reads (db.js monthOf / businessMonth_), but several closed-month guards in orders.js took the month as the first 7
// characters of the stored time, which is UTC's: an order placed at 10 pm on 31 March in New York (already 1 April in
// UTC) could be moved out of a closed March with Dates…, and the like. Each guard that reads a date and time now asks
// the business's month: Dates… (setOrderDates), taking back a board step, a local sale dated into the past, voiding a
// Made for stock entry, a transfer write-off with a time, and the blank catch-up's preview and apply. The business's time
// zone here is America/New_York; every moment is in March or April 2026. Real db.js / orders.js on sql.js; invented data.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + `\nreturn { insertOrder, createProduct, createBlank, setBlankLink, setLocaleSettings };`)();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'owner@test'; " + require("./testlib/roles").adminAs() + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  strip(read("functions/_lib/board.js")) + "\n" + strip(read("functions/_lib/boardViews.js")) + "\n" + dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };

// 10 pm on 31 March in New York, and 10 pm on 28 February: the next day in UTC.
const LATE_MARCH = "2026-04-01T02:00:00.000Z", LATE_FEB = "2026-03-01T03:00:00.000Z";
const MARCH_CLOSED = /March 2026 is closed/;

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  await lib.setLocaleSettings(d1, { timeZone: "America/New_York" });
  const call = async (body) => {
    const res = await api({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => Object.assign({ key: "x", org: "acme" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Acme','t','t',1);`);
  await lib.createProduct(d1, "acme", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true, noDesignNeeded: true });
  const blankId = (await lib.createBlank(d1, { name: "Cap blank", productType: "cap", vendor: "Example Supply", color: "", colors: [{ color: "Navy", sizes: [{ size: "OSFA", quantity: 10, purchasePrice: 3 }] }] })).id;
  await lib.setBlankLink(d1, "acme", "cap", "", "OSFA", blankId, "Navy", "OSFA");
  let n = 0;
  const order = async (placedAt, extra = {}) => {
    const orderId = "Z" + (++n);
    await lib.insertOrder(d1, { orderId, orgId: "acme", customerName: "Cust", contact: "c@example.test", paymentMethod: "Venmo", placedAt },
      [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 1, unitPrice: 20 }]);
    d1._raw.run("UPDATE orders SET paid=1 WHERE orderId=?", [orderId]);
    for (const [k, v] of Object.entries(extra)) d1._raw.run(`UPDATE orders SET ${k}=? WHERE orderId=?`, [v, orderId]);
    return orderId;
  };
  const col = (id, c) => d1.q(`SELECT ${c} AS v FROM orders WHERE orderId=?`, id)[0].v;
  const close = (m) => d1._raw.run("INSERT OR IGNORE INTO closed_periods (month, closedAt, closedBy) VALUES (?, 't', 'x')", [m]);
  const reopen = (m) => d1._raw.run("DELETE FROM closed_periods WHERE month=?", [m]);

  // Shipped at 10 pm on 31 March (New York) by this person, before March is closed: the board step to take back below.
  const shipped = await order("2026-03-20T15:00:00.000Z", { blankOrderedAt: "2026-03-21T15:00:00.000Z", blankReceivedAt: "2026-03-22T15:00:00.000Z",
    manufacturedAt: "2026-03-25T15:00:00.000Z", qaPackedAt: "2026-03-26T15:00:00.000Z" });
  let r = await call({ action: "setFulfillmentStage", orderId: shipped, stage: "shipped", at: LATE_MARCH });
  ok("(an order shipped at 10 pm on 31 March, New York time)", r.status === 200 && col(shipped, "shippedAt") === LATE_MARCH);

  console.log("=== Dates… (setOrderDates) ===");
  const lateMarch = await order(LATE_MARCH), lateFeb = await order(LATE_FEB);
  close("2026-03");
  r = await call({ action: "setOrderDates", orderId: lateMarch, dates: { placedAt: "2026-04-10T15:00:00.000Z" } });
  ok("an order placed the evening of 31 March can't be moved out of a closed March (UTC called it April)", r.status === 409 && MARCH_CLOSED.test(r.body.message) && col(lateMarch, "placedAt") === LATE_MARCH);
  r = await call({ action: "setOrderDates", orderId: lateFeb, dates: { placedAt: "2026-02-20T15:00:00.000Z" } });
  ok("…and one placed the evening of 28 February is in February, so March being closed doesn't stop it (UTC called it March)",
    r.status === 200 && col(lateFeb, "placedAt") === "2026-02-20T15:00:00.000Z");
  r = await call({ action: "setOrderDates", orderId: lateFeb, dates: { placedAt: LATE_MARCH } });
  ok("…nor can an order be moved into the evening of 31 March", r.status === 409 && MARCH_CLOSED.test(r.body.message) && col(lateFeb, "placedAt") === "2026-02-20T15:00:00.000Z");
  r = await call({ action: "setOrderDates", orderId: lateFeb, dates: { placedAt: "2026-04-01T05:00:00.000Z" } });
  ok("…while 1 am on 1 April (New York) is April, and goes through", r.status === 200 && col(lateFeb, "placedAt") === "2026-04-01T05:00:00.000Z");

  console.log("\n=== Taking back a board step ===");
  r = await call({ action: "undoFulfillmentStage", orderId: shipped, stage: "shipped" });
  ok("taking back Shipped dated 10 pm on 31 March, March closed (sales counted when shipped): refused", r.status === 409 && /That month is closed/.test(r.body.message) && col(shipped, "shippedAt") === LATE_MARCH);
  reopen("2026-03");
  r = await call({ action: "undoFulfillmentStage", orderId: shipped, stage: "shipped" });
  ok("…March reopened: it goes through", r.status === 200 && col(shipped, "shippedAt") === null);
  close("2026-03");

  console.log("\n=== A local sale dated into the past ===");
  const sale = { action: "createLocalSale", customerName: "Walk-in", items: [{ productId: "cap", size: "OSFA", qty: 1 }], paymentMethod: "Cash" };
  r = await call({ ...sale, placedAt: LATE_MARCH });
  ok("a local sale at 10 pm on 31 March, March closed: refused", r.status === 409 && MARCH_CLOSED.test(r.body.message));
  r = await call({ ...sale, placedAt: LATE_FEB });
  ok("…one at 10 pm on 28 February: February is open, so it is made", r.status === 200 && d1.q("SELECT COUNT(*) AS n FROM orders WHERE placedAt=?", LATE_FEB)[0].n === 1);
  r = await call({ ...sale, placedAt: "2026-03-15" });
  ok("…a bare date in March: refused, as before", r.status === 409 && MARCH_CLOSED.test(r.body.message));

  console.log("\n=== Voiding a Made for stock entry ===");
  d1._raw.run("INSERT INTO finished_goods_movements (orgId, productId, productName, size, qtyDelta, kind, occurredAt, createdAt) VALUES ('acme','cap','Cap','',1,'make',?,?)", [LATE_MARCH, LATE_MARCH]);
  const fgId = d1.q("SELECT max(id) AS id FROM finished_goods_movements")[0].id;
  r = await call({ action: "voidFinishedGoodsMovement", movementId: fgId, reason: "entered twice" });
  ok("an entry made at 10 pm on 31 March, March closed: can't be voided", r.status === 409 && MARCH_CLOSED.test(r.body.message) && d1.q("SELECT voidedAt FROM finished_goods_movements WHERE id=?", fgId)[0].voidedAt === null);

  console.log("\n=== A transfer write-off with a time ===");
  r = await call({ action: "writeOffTransfers", transferId: 1, qty: 1, occurredAt: LATE_MARCH });
  ok("a write-off at 10 pm on 31 March, March closed: refused", r.status === 409 && MARCH_CLOSED.test(r.body.message));
  r = await call({ action: "writeOffTransfers", transferId: 1, qty: 1, occurredAt: "garbage" });
  ok("…a date that isn't one is still refused as such", r.status === 400);

  console.log("\n=== The blank catch-up ===");
  const madeLate = await order("2026-03-20T15:00:00.000Z", { manufacturedAt: LATE_MARCH });
  const madeApril = await order("2026-03-20T15:00:00.000Z", { manufacturedAt: "2026-04-02T15:00:00.000Z" });
  r = await call({ action: "previewBlankCatchUp" });
  const line = (id) => (r.body.lines || []).find((l) => l.orderId === id);
  ok("the preview locks a line made at 10 pm on 31 March (March closed), not one made in April", r.status === 200 && line(madeLate) && line(madeLate).locked === true && line(madeApril) && line(madeApril).locked === false);
  const itemOf = (id) => d1.q("SELECT id FROM order_items WHERE orderId=?", id)[0].id;
  r = await call({ action: "applyBlankCatchUp", itemIds: [itemOf(madeLate)] });
  ok("…and applying it is refused", r.status === 409 && MARCH_CLOSED.test(r.body.message) && d1.q("SELECT COUNT(*) AS n FROM inventory_movements WHERE orderId=?", madeLate)[0].n === 0);
  r = await call({ action: "applyBlankCatchUp", itemIds: [itemOf(madeApril)] });
  ok("…while the April one goes through", r.status === 200 && r.body.applied === 1);

  console.log("\n=== No guard left on the UTC month of a stored time ===");
  const src = read("functions/api/orders.js");
  ok("orders.js takes no closed month from the first 7 characters of an order's dates, a stock entry's time or a catch-up line's date",
    !/String\(order\[col\]\)\.slice\(0, 7\)/.test(src) && !/String\(r\.occurredAt\)\.slice\(0, 7\)/.test(src) && !/String\(l\.useDate\)\.slice\(0, 7\)/.test(src) &&
    !/String\(b\.placedAt\)\.slice\(0, 7\)/.test(src) && !/\.map\(v => String\(v\)\.slice\(0, 7\)\)/.test(src));
  ok("invoice.js asks the business's month of the order date", !/String\(order\.placedAt\)\.slice\(0, 7\)/.test(read("functions/api/invoice.js")));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error(e); console.log("test514 ran to the end without crashing: false"); process.exitCode = 1; });
