process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The ledger, stock bought, closed periods and the Fundraising report on the business's own days (phase 13, track B).
// Real db.js / orders.js / permissions.js on sql.js. The business is in America/Los_Angeles; a payment and a stock
// purchase at 11:30 PM on March 31 there (06:30 on April 1 in UTC) are March 31's:
//   - Accounts & money: the account's balance on Mar 31, its register and Reconcile's moves (listMoneyMoves) date it
//     Mar 31; stock bought (listStockPurchases) and stock paid personally (getMoneySummary) too;
//   - closed periods: it is in March (paymentMonth / orderMonth / movementMonth), so a closed March refuses a payment
//     dated then, and a closed April doesn't;
//   - the Fundraising report's range is the business's days.
// An east-of-UTC business (Pacific/Auckland) goes the other way: 10:30 PM UTC on March 31 is already April 1 there.
// With no time zone set, everything is UTC as before. Invented shops, people and products only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  read("functions/_lib/permissions.js").replace(/export (async function|function|const)/g, "$1") + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const r = request.headers.get('x-role') || 'admin'; return roleAllows(DEFAULT_ROLES[r] || null, need === 'staff' ? '*' : need) ? null : new Response(JSON.stringify({ status: 'error', code: 'forbidden' }), { status: 403 }); };\n" +
  "const adminActor = () => 'owner@example.test'; " + roles.adminAs({ roleFrom: "request.headers.get('x-role') || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {}, features: {} });\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/api/orders.js")) +
  "\nreturn { post: onRequestPost, listAccounts, getAccountRegister, listMoneyMoves, listStockPurchases, getMoneySummary, paymentMonth, orderMonth, movementMonth," +
  " monthOf, getFundraisingReport, businessDaySql_: typeof businessDaySql_ === 'function' ? businessDaySql_ : () => '' };")();
const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const q = (s) => s == null ? "NULL" : "'" + String(s).replace(/'/g, "''") + "'";
const LATE = "2026-04-01T06:30:00.000Z";   // 11:30 PM on March 31 in Los Angeles
const fresh = async (zone) => {
  const d = await createD1();
  d._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) d.execFile(read("migrations/" + f));
  d._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1);`);
  d._raw.exec(`INSERT INTO accounts (name, type, openingBalanceCents, openingDate, createdAt, updatedAt) VALUES ('Example checking', 'checking', 0, '2026-01-01', 't', 't')`);
  if (zone) d._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('locale', '{"timeZone":"${zone}","country":"US"}')`);
  return d;
};
const one = (d1, sql) => { const r = d1._raw.exec(sql); return r.length ? r[0].values[0][0] : null; };
// An order paid into the account at `at`, and a blank bought from it at the same moment (one paid personally too).
const seed = (d1, at) => {
  const acct = one(d1, "SELECT id FROM accounts WHERE name = 'Example checking'");
  d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, shippedAt, isTest, taxMode) VALUES ('LATE-1', 'club', 'Pat Example', 'pat@example.com', ${q(at)}, ${q(at)}, 0, 'exclusive')`);
  d1._raw.exec(`INSERT INTO order_items (orderId, orgId, productId, name, type, qty, lineTotalCents, taxCents, configJson) VALUES ('LATE-1', 'club', 'tee', 'Example tee', 'shirt', 1, 5000, 0, '{}')`);
  d1._raw.exec(`INSERT INTO order_payments (orderId, amountCents, receivedAt, method, kind, feeCents, accountId) VALUES ('LATE-1', 5000, ${q(at)}, 'check', 'payment', 0, ${acct})`);
  d1._raw.exec(`INSERT INTO inventory_movements (blankId, blankName, size, qtyDelta, unitCostCents, kind, occurredAt, createdAt, accountId, vendor)
    VALUES (1, 'Example blank', 'M', 4, 500, 'purchase', ${q(at)}, 't', ${acct}, 'Example Supply')`);
  d1._raw.exec(`INSERT INTO inventory_movements (blankId, blankName, size, qtyDelta, unitCostCents, kind, occurredAt, createdAt, paidPersonally, vendor)
    VALUES (1, 'Example blank', 'L', 2, 300, 'purchase', ${q(at)}, 't', 1, 'Example Supply')`);
  return { acct, payId: one(d1, "SELECT id FROM order_payments WHERE orderId = 'LATE-1'"), mvId: one(d1, "SELECT id FROM inventory_movements WHERE paidPersonally = 0") };
};
const callOn = (d1) => async (body, role = "admin") => {
  const res = await L.post({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
    request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: (h) => h.toLowerCase() === "x-role" ? role : null } } });
  return { status: res.status, body: JSON.parse(await res.text()) };
};
const bal = (list, id) => (list.find(a => a.id === id) || {}).balance;

(async () => {
  console.log("=== Accounts & money: 11:30 PM on March 31 in Los Angeles is March 31 ===");
  const d1 = await fresh("America/Los_Angeles"), call = callOn(d1);
  const { acct, payId, mvId } = seed(d1, LATE);
  ok("the account's balance at the end of Mar 31 has the payment in and the blanks out", bal(await L.listAccounts(d1, "2026-03-31"), acct) === 30);
  ok("…and at the end of Mar 30 neither", bal(await L.listAccounts(d1, "2026-03-30"), acct) === 0);
  const reg = await L.getAccountRegister(d1, acct, "2026-03-01", "2026-03-31");
  const regRows = JSON.stringify(reg);
  ok("the account's register for March lists both, dated Mar 31", reg && regRows.includes('"date":"2026-03-31"') && !regRows.includes('"date":"2026-04-01"') &&
    /"src":"payment"/.test(regRows) && /"src":"blanks"/.test(regRows));
  const aprReg = JSON.stringify(await L.getAccountRegister(d1, acct, "2026-04-01", "2026-04-30"));
  ok("…April's register has neither", !/"src":"payment"/.test(aprReg) && !/"src":"blanks"/.test(aprReg));
  const moves = await L.listMoneyMoves(d1, acct, "2026-03-31", "2026-03-31");
  ok("Reconcile's moves on Mar 31: the payment and the blanks, dated Mar 31", moves.length === 2 && moves.every(m => m.date === "2026-03-31"));
  ok("…none on Apr 1", (await L.listMoneyMoves(d1, acct, "2026-04-01", "2026-04-01")).length === 0);
  const stock = await L.listStockPurchases(d1, "2026-03-01", "2026-03-31");
  ok("Stock bought in March: both receives, dated Mar 31", stock.length === 2 && stock.every(s => s.date === "2026-03-31"));
  ok("…and none in April", (await L.listStockPurchases(d1, "2026-04-01", "2026-04-30")).length === 0);
  ok("Stock paid personally is March's owner money", (await L.getMoneySummary(d1, "2026-03-01", "2026-03-31")).owner.paidPersonally === 6 &&
    (await L.getMoneySummary(d1, "2026-04-01", "2026-04-30")).owner.paidPersonally === 0);
  const listed = await call({ action: "listMoney", dateFrom: "2026-03-01", dateTo: "2026-03-31" });
  ok("…the same through the Accounts & money page's request", listed.status === 200 && listed.body.stockPurchases.length === 2);

  console.log("\n=== Closed periods are the business's months ===");
  ok("the payment, its order and the stock purchase are March's", await L.paymentMonth(d1, payId) === "2026-03" &&
    await L.orderMonth(d1, "LATE-1") === "2026-03" && await L.movementMonth(d1, mvId) === "2026-03");
  ok("monthOf: a time on the business's calendar, a plain day as written, UTC with no zone",
    L.monthOf(LATE, "America/Los_Angeles") === "2026-03" && L.monthOf("2026-04-01", "America/Los_Angeles") === "2026-04" && L.monthOf(LATE) === "2026-04" && L.monthOf(LATE, "") === "2026-04");
  let r = await call({ action: "closePeriod", month: "2026-03" });
  ok("(March closed)", r.status === 200);
  r = await call({ action: "addPayment", orderId: "LATE-1", amount: 1, method: "cash", at: LATE });
  ok("a payment dated 11:30 PM on Mar 31 there is refused: March is closed", r.status === 409 && /March 2026 is closed/.test(r.body.message));
  r = await call({ action: "setPaymentAccount", paymentId: payId, accountId: acct });
  ok("…and so is moving the March payment to another account", r.status === 409 && /March 2026/.test(r.body.message));
  await call({ action: "reopenPeriod", month: "2026-03" });
  await call({ action: "closePeriod", month: "2026-04" });
  r = await call({ action: "addPayment", orderId: "LATE-1", amount: 1, method: "cash", at: LATE });
  ok("with April closed instead, the same payment goes in (it isn't April's)", r.status === 200);
  r = await call({ action: "addPayment", orderId: "LATE-1", amount: 1, method: "cash", at: "2026-04-01T07:30:00.000Z" });
  ok("…while one at 12:30 AM on Apr 1 there is refused", r.status === 409 && /April 2026 is closed/.test(r.body.message));

  console.log("\n=== The Fundraising report's range is the business's days ===");
  {
    const f = await fresh("America/Los_Angeles");
    f._raw.exec(`UPDATE orgs SET fundraiserJson = '{"mode":"percent","percent":10,"label":"Example band"}' WHERE orgId = 'club'`);
    f._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, shippedAt, isTest, paid, taxMode) VALUES ('FUND-1', 'club', 'Pat Example', 'pat@example.com', ${q(LATE)}, ${q(LATE)}, 0, 1, 'exclusive')`);
    f._raw.exec(`INSERT INTO order_items (orderId, orgId, productId, name, type, qty, lineTotalCents, taxCents, fundraiserCents, configJson) VALUES ('FUND-1', 'club', 'tee', 'Example tee', 'shirt', 1, 2000, 0, 200, '{}')`);
    const mar = await L.getFundraisingReport(f, { dateFrom: "2026-03-01", dateTo: "2026-03-31", basis: "placed" });
    const apr = await L.getFundraisingReport(f, { dateFrom: "2026-04-01", dateTo: "2026-04-30", basis: "placed" });
    ok("an order at 11:30 PM on Mar 31 there raised its money in March", mar.orders.length === 1 && mar.totals.raised === 2 && apr.orders.length === 0);
    ok("…and is owed as of Mar 31", mar.totals.owed === 2);
  }

  console.log("\n=== East of UTC: Auckland ===");
  {
    const a = await fresh("Pacific/Auckland");
    const { acct: ac, payId: pid } = seed(a, "2026-03-31T22:30:00.000Z");   // 11:30 AM on April 1 there
    ok("10:30 PM UTC on Mar 31 is Apr 1 in Auckland: April's month and day", await L.paymentMonth(a, pid) === "2026-04" &&
      (await L.listMoneyMoves(a, ac, "2026-04-01", "2026-04-01")).length === 2 && (await L.listMoneyMoves(a, ac, "2026-03-31", "2026-03-31")).length === 0);
    ok("the day in SQL allows for the clock change (Auckland's summer time ends Apr 5 2026)", (() => {
      const sql = L.businessDaySql_("x", "Pacific/Auckland");
      const day = (iso) => one(a, `SELECT ${sql.replace(/\bx\b/g, q(iso))}`);
      return day("2026-04-04T10:59:00.000Z") === "2026-04-04" && day("2026-04-04T11:00:00.000Z") === "2026-04-05" &&
        day("2026-04-05T11:59:00.000Z") === "2026-04-05" && day("2026-04-05T12:00:00.000Z") === "2026-04-06" && day("2026-04-05") === "2026-04-05";
    })());
  }

  console.log("\n=== With no time zone set, nothing changes: UTC days ===");
  {
    const u = await fresh(null), callU = callOn(u);
    const { acct: ua, payId: up } = seed(u, LATE);
    ok("the payment and blanks are Apr 1's", bal(await L.listAccounts(u, "2026-03-31"), ua) === 0 && bal(await L.listAccounts(u, "2026-04-01"), ua) === 30 &&
      (await L.listMoneyMoves(u, ua, "2026-04-01", "2026-04-01")).length === 2);
    ok("stock bought is April's", (await L.listStockPurchases(u, "2026-04-01", "2026-04-30")).length === 2 && (await L.listStockPurchases(u, "2026-03-01", "2026-03-31")).length === 0);
    ok("the payment's closed-period month is April", await L.paymentMonth(u, up) === "2026-04");
    await callU({ action: "closePeriod", month: "2026-03" });
    ok("…so a closed March doesn't refuse it", (await callU({ action: "addPayment", orderId: "LATE-1", amount: 1, method: "cash", at: LATE })).status === 200);
    ok("the day in SQL is the column's first 10 characters (what the indexes are on)", L.businessDaySql_("p.receivedAt", "") === "substr(p.receivedAt, 1, 10)" &&
      L.businessDaySql_("p.receivedAt", "UTC") === "substr(p.receivedAt, 1, 10)");
  }
})().catch(e => { console.error(e); process.exit(1); });
