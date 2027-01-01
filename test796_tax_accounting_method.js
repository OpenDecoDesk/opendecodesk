// The tax accounting method (Global settings → Bookkeeping, docs/tax-packet.md): the same orders and expenses on the
// accrual and the cash method, with the year end in the shop's own time zone, unpaid and Net 30 orders, deposits, refunds,
// voids, gift cards and sales tax; the setting, and the years left on the method they had; and the packet and its files,
// which name the method. Invented data, real db.js, orders.js and admin.js.
require("./testlib/steady-clock.js").startAt("2027-03-15T15:00:01Z");
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { realModules } = require("./testlib/real-modules");
const { signedInAs } = require("./testlib/roles");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, ResourceLoader } = require("jsdom");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const cents = (n) => Math.round(Number(n) * 100);

(async () => {
  const M = await realModules({ replace: { "functions/_lib/adminAuth.js": signedInAs("admin") } });
  const { onRequestPost } = await M.load("functions/api/orders.js");
  const L = await M.load("functions/_lib/db.js");
  const shop = async ({ taxMode = "exclusive", saleDate = "placed" } = {}) => {
    const d1 = await createD1();
    d1._raw.exec(read("schema.sql"));
    d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('shop','shop','Example Shop','t','t');`);
    await L.setLocaleSettings(d1, { timeZone: "America/New_York", country: "US" });
    await L.setSalesTaxSettings(d1, { rateBps: 1000, jurisdiction: "", taxMode });
    await L.setAccountingSettings(d1, { saleDate });
    return d1;
  };
  const caller = (d1) => async (body) => {
    const waiting = [], res = await onRequestPost({ env: { DB: d1 }, waitUntil: (p) => waiting.push(p.catch(() => {})),
      request: new Request("https://admin.example.com/api/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: "x", ...body }) }) });
    await Promise.all(waiting);
    return { status: res.status, body: await res.json() };
  };
  const tee = (price, more = {}) => ({ productId: "__custom__", name: "Tee", type: "shirt", size: "L", qty: 1, unitPrice: price, taxable: true, ...more });
  const order = (d1, orderId, placedAt, items, more = {}) => L.insertOrder(d1, { orderId, orgId: "shop", customerName: "Pat Example", contact: "pat@example.com", placedAt, ...more }, items);
  const pay = (d1, id, amount, at, more = {}) => L.addOrderPayment(d1, id, amount, "", "", { method: "check", receivedAt: at, ...more });
  const back = (d1, id, amount, at, more = {}) => pay(d1, id, -amount, at, { kind: "refund", ...more });
  // Schedule C line 1 less line 2 over one year, from the export's months (the method is the setting's).
  const yearOf = async (call, y) => {
    const r = (await call({ action: "getAccountantExport", dateFrom: y + "-01-01", dateTo: y + "-12-31" })).body;
    const sum = (k) => r.summary.reduce((n, m) => n + cents(m[k]), 0) / 100;
    return { receipts: sum("scheduleCReceipts"), returns: sum("scheduleCReturns"), cogs: sum("cogsSold"), methods: [...new Set(r.summary.map(m => m.taxMethod))].join(), all: r };
  };
  const set = async (call, taxMethod, more = {}) => (await call({ action: "updateAccountingSettings", saleDate: "placed", taxMethod, ...more }));
  // One order's life on both methods: [2026 line 1, 2026 line 2, 2027 line 1, 2027 line 2].
  const both = async (fill, opts) => {
    const d1 = await shop(opts), call = caller(d1);
    await fill(d1);
    const out = {};
    for (const m of ["accrual", "cash"]) {
      await call({ action: "updateAccountingSettings", saleDate: (opts && opts.saleDate) || "placed", taxMethod: m });
      const a = await yearOf(call, 2026), b = await yearOf(call, 2027);
      out[m] = [a.receipts, a.returns, b.receipts, b.returns].join();
    }
    return out;
  };
  const is = (name, got, accrual, cash) => ok(`${name}: accrual ${accrual}, cash ${cash}` + (got.accrual === accrual && got.cash === cash ? "" : ` (got ${got.accrual} and ${got.cash})`), got.accrual === accrual && got.cash === cash);

  const cashIs = (name, got, cash) => ok(`${name}: cash ${cash}` + (got.cash === cash ? "" : ` (got ${got.cash})`), got.cash === cash);

  console.log("=== The same order on both methods (2026 line 1, 2026 line 2, 2027 line 1, 2027 line 2; a $100 shirt + $10 tax) ===");
  const nov = "2026-11-10T15:00:00.000Z", dec = "2026-12-20T15:00:00.000Z", jan = "2027-01-15T15:00:00.000Z", feb = "2027-02-15T15:00:00.000Z";
  is("paid when ordered", await both(async d => { await order(d, "A", nov, [tee(100)]); await pay(d, "A", 110, nov); }), "100,0,0,0", "100,0,0,0");
  is("never paid", await both(async d => { await order(d, "A", nov, [tee(100)]); }), "100,0,0,0", "0,0,0,0");
  is("Net 30, paid in January", await both(async d => { await order(d, "A", dec, [tee(100)], { net30: true }); await pay(d, "A", 110, jan); }), "100,0,0,0", "0,0,100,0");
  is("half down in December, the rest in January", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 55, dec); await pay(d, "A", 55, jan); }), "100,0,0,0", "50,0,50,0");
  is("a deposit in December on an order shipped in January (sale date: shipped)", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 55, dec); await pay(d, "A", 55, jan);
    d._raw.exec(`UPDATE orders SET shippedAt = '${jan}', manufacturedAt = '${jan}' WHERE orderId = 'A'`); }, { saleDate: "shipped" }), "0,0,100,0", "50,0,50,0");
  is("part paid, the rest still owed", await both(async d => { await order(d, "A", nov, [tee(100)]); await pay(d, "A", 33, nov); }), "100,0,0,0", "30,0,0,0");
  is("10 pm on December 31 in the shop's time zone (January 1 in UTC)", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, "2027-01-01T03:00:00.000Z"); }), "100,0,0,0", "100,0,0,0");
  is("half past midnight on January 1 there", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, "2027-01-01T05:30:00.000Z"); }), "100,0,0,0", "0,0,100,0");
  is("ordered 10 pm on December 31, paid just after midnight", await both(async d => { await order(d, "A", "2027-01-01T03:00:00.000Z", [tee(100)]); await pay(d, "A", 110, "2027-01-01T05:00:00.000Z"); }), "100,0,0,0", "0,0,100,0");
  is("a goodwill refund in January", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, dec); await back(d, "A", 22, jan); }), "100,0,0,20", "100,0,0,20");
  is("all of it refunded in January", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, dec); await back(d, "A", 110, jan); }), "100,0,0,100", "100,0,0,100");
  is("a lost dispute in January", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, dec); await back(d, "A", 110, jan, { kind: "dispute" }); }), "100,0,0,100", "100,0,0,100");
  is("one of two shirts cancelled and refunded in January", await both(async d => { await order(d, "A", dec, [tee(100), tee(60)]); await pay(d, "A", 176, dec);
    const id = d.q("SELECT id FROM order_items ORDER BY id DESC LIMIT 1")[0].id; await L.cancelLineItem(d, id); await L.setLineItemRefund(d, id, 66, jan); await back(d, "A", 66, jan); }), "100,0,0,0", "160,0,0,60");
  is("voided in January, its money given back", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, dec); await back(d, "A", 110, jan); await L.voidOrder(d, "A", "changed their mind"); }), "0,0,0,0", "100,0,0,100");
  is("paid twice, the second given back in January", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, dec); await pay(d, "A", 110, dec); await back(d, "A", 110, jan); }), "100,0,0,0", "200,0,0,100");
  is("a payment voided as a mistake", await both(async d => { await order(d, "A", dec, [tee(100)]); await L.voidPayment(d, await pay(d, "A", 110, dec), "typed wrong"); await pay(d, "A", 110, jan); }), "100,0,0,0", "0,0,100,0");
  is("a test order", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, dec); d._raw.exec("UPDATE orders SET isTest = 1"); }), "0,0,0,0", "0,0,0,0");
  is("shipping charged, and given back in January", await both(async d => { await order(d, "A", dec, [tee(100)], { shippingCost: 8 }); await pay(d, "A", 118, dec); await back(d, "A", 8, jan, { shippingCents: 800 }); }), "108,0,0,8", "108,0,0,8");
  is("tax inside the price", await both(async d => { await order(d, "A", dec, [tee(110)]); await pay(d, "A", 55, dec); await pay(d, "A", 55, jan); }, { taxMode: "inclusive" }), "100,0,0,0", "50,0,50,0");
  is("a tax-exempt order", await both(async d => { await order(d, "A", dec, [tee(100, { taxable: false })]); await pay(d, "A", 40, dec); await pay(d, "A", 60, jan); }), "100,0,0,0", "40,0,60,0");

  is("paid, given back (a bounced check) and paid again in January", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, dec); await back(d, "A", 110, "2026-12-28T15:00:00.000Z"); await pay(d, "A", 110, jan); }), "100,0,0,0", "100,100,100,0");
  is("the price halved after it was paid, and the difference given back in January", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 110, dec); d._raw.exec("UPDATE order_items SET lineTotalCents = 5000, taxCents = 500, unitPriceCents = 5000"); await back(d, "A", 55, jan); }), "50,0,0,0", "100,0,0,50");
  cashIs("a taxed and an untaxed item, a refund in December, the untaxed one cancelled in January", await both(async d => { await order(d, "A", dec, [tee(100), tee(90, { taxable: false })]); await pay(d, "A", 200, dec); await back(d, "A", 20, "2026-12-28T15:00:00.000Z");
    const id = d.q("SELECT id FROM order_items ORDER BY id DESC LIMIT 1")[0].id; await L.cancelLineItem(d, id); d.q("UPDATE order_items SET cancelDate = ? WHERE id = ?", jan, id); await L.setLineItemRefund(d, id, 90, jan); await back(d, "A", 90, jan); }), "190,19,0,89.18");
  cashIs("a gift card and a shirt on one order, all given back", await both(async d => { await order(d, "A", dec, [tee(100), { productId: "__giftcard__", name: "Gift card", type: "giftcard", size: "", qty: 1, unitPrice: 55 }]); await pay(d, "A", 165, dec); await back(d, "A", 165, jan); }), "155,0,0,155");

  // A line cancelled on a day of its own. The tax is put right that month; the year before stays as it was.
  const cancelOn = async (d, n, at) => { const id = d.q("SELECT id FROM order_items ORDER BY id LIMIT 1 OFFSET " + n)[0].id; await L.cancelLineItem(d, id); d.q("UPDATE order_items SET cancelDate = ? WHERE id = ?", at, id); };
  const two = [tee(100), tee(100, { taxable: false })];
  cashIs("half paid in December, the untaxed shirt cancelled in January, nothing more owed", await both(async d => { await order(d, "A", dec, two); await pay(d, "A", 110, dec); await cancelOn(d, 1, jan); }), "104.76,0,-4.76,0");
  cashIs("…the taxed one cancelled instead", await both(async d => { await order(d, "A", dec, two); await pay(d, "A", 100, dec); await cancelOn(d, 0, jan); }), "95.24,0,4.76,0");
  cashIs("the untaxed shirt refunded in January, cancelled in February", await both(async d => { await order(d, "A", dec, two); await pay(d, "A", 210, dec); await back(d, "A", 100, jan); await cancelOn(d, 1, feb); }), "200,0,-4.76,95.24");
  cashIs("…refunded an hour before it was cancelled", await both(async d => { await order(d, "A", dec, two); await pay(d, "A", 210, dec); await back(d, "A", 100, jan); await cancelOn(d, 1, "2027-01-15T16:00:00.000Z"); }), "200,0,0,100");
  cashIs("$60 of shipping, all given back, then all paid again in January", await both(async d => { await order(d, "A", dec, [tee(100)], { shippingCost: 60 }); await pay(d, "A", 170, dec); await back(d, "A", 170, "2026-12-28T15:00:00.000Z", { shippingCents: 6000 }); await pay(d, "A", 170, jan); }), "160,160,160,0");
  cashIs("the shipping given back, then the rest", await both(async d => { await order(d, "A", dec, [tee(100)], { shippingCost: 60 }); await pay(d, "A", 170, dec); await back(d, "A", 60, "2026-12-28T15:00:00.000Z", { shippingCents: 6000 }); await back(d, "A", 55, jan); }), "160,60,0,50");
  cashIs("everything given back with the shipping not marked", await both(async d => { await order(d, "A", dec, [tee(100)], { shippingCost: 60 }); await pay(d, "A", 170, dec); await back(d, "A", 170, jan); }), "160,0,0,160");
  cashIs("a refund entered the day before its payment", await both(async d => { await order(d, "A", nov, [tee(100)]); await back(d, "A", 110, "2026-12-09T15:00:00.000Z"); await pay(d, "A", 110, "2026-12-10T15:00:00.000Z"); }), "100,100,0,0");
  cashIs("…and at the same moment, saved first", await both(async d => { await order(d, "A", nov, [tee(100)]); await back(d, "A", 110, dec); await pay(d, "A", 110, dec); }), "100,100,0,0");
  cashIs("given back twice by mistake", await both(async d => { await order(d, "A", nov, [tee(100)]); await pay(d, "A", 110, dec); await back(d, "A", 220, jan); }), "100,0,0,200");
  cashIs("voided in December, half given back then and the rest in January", await both(async d => { await order(d, "A", dec, [tee(100), tee(50, { taxable: false })], { shippingCost: 10 }); await pay(d, "A", 170, dec); await L.voidOrder(d, "A", "x"); d._raw.exec(`UPDATE orders SET voidedAt = '${dec}'`); await back(d, "A", 85, "2026-12-28T15:00:00.000Z"); await back(d, "A", 85, feb); }), "160,80,0,80");
  cashIs("half paid on an order with $60 of shipping, all of it given back, marked as shipping first", await both(async d => { await order(d, "A", dec, [tee(100)], { shippingCost: 60 }); await pay(d, "A", 85, dec); await back(d, "A", 85, jan, { shippingCents: 6000 }); }), "80,0,0,80");
  cashIs("the shipping given back, half the rest too, and that half paid again", await both(async d => { await order(d, "A", dec, [tee(100)], { shippingCost: 60 }); await pay(d, "A", 170, dec); await back(d, "A", 60, "2026-12-28T15:00:00.000Z", { shippingCents: 6000 }); await back(d, "A", 55, jan); await pay(d, "A", 55, feb); }), "160,60,50,50");
  cashIs("…and the order paid again after it was voided, and given back", await both(async d => { await order(d, "A", dec, [tee(100)]); await pay(d, "A", 55, dec); await back(d, "A", 55, dec); await L.voidOrder(d, "A", "x"); d._raw.exec(`UPDATE orders SET voidedAt = '${jan}'`); await pay(d, "A", 110, feb); await back(d, "A", 110, feb); }), "50,50,100,100");

  console.log("=== What happens in a later period leaves the one before as it was ===");
  {
    const IT = ["line1", "line2", "salesTax", "refundTax"];
    // A $100 taxed and a $90 untaxed shirt, $200 paid and $20 given back at 10 pm on the last day; `later` is what happens after
    // that. [the first period before it, after it, the second period], and whether the two add up to both at once.
    const across = async (last, later, { placed = dec, from, next, end }, shippingCost = 0) => {
      const d = await shop(); await order(d, "A", placed, [tee(100), tee(90, { taxable: false })], { shippingCost }); await pay(d, "A", 200 + shippingCost, placed); await back(d, "A", 20, last);
      const edge = new Date(Date.parse(next) - 1).toISOString();
      const of = async (a, b) => { const t = (await L.getCashIncome(d, a, b)).total; return [t.receipts, t.returns, t.salesTax, t.refundTax].map(cents); };
      const before = await of(from, edge); await later(d);
      const after = await of(from, edge), second = await of(next, end), all = await of(from, end);
      return { before: before.join(), after: after.join(), second: second.join(), adds: IT.every((_, i) => after[i] + second[i] === all[i]) };
    };
    const cancelUntaxed = (at) => (d) => cancelLast(d, at), cancelLast = async (d, at) => { const id = d.q("SELECT max(id) AS id FROM order_items")[0].id; await L.cancelLineItem(d, id); d.q("UPDATE order_items SET cancelDate = ? WHERE id = ?", at, id); };
    const voidAt = (at) => async (d) => { await L.voidOrder(d, "A", "x"); d.q("UPDATE orders SET voidedAt = ?", at); };
    const year = { from: "2026-12-01T05:00:00.000Z", next: "2027-01-01T05:00:00.000Z", end: "2027-02-01T04:59:59.999Z" };
    const month = { placed: nov, from: "2026-11-01T04:00:00.000Z", next: "2026-12-01T05:00:00.000Z", end: "2027-01-01T04:59:59.999Z" };
    const steady = (name, r, first, second) => ok(`${name}` + (r.before === first && r.after === first && r.second === second && r.adds ? "" : ` (got ${JSON.stringify(r)})`), r.before === first && r.after === first && r.second === second && r.adds);
    const DEC31 = "2027-01-01T03:00:00.000Z", NOV30 = "2026-12-01T03:00:00.000Z";
    steady("an item cancelled at 9 am on January 1: December stays $190 and $19", await across(DEC31, cancelUntaxed("2027-01-01T14:00:00.000Z"), year), "19000,1900,1000,100", "0,0,0,0");
    steady("…at midnight exactly", await across(DEC31, cancelUntaxed("2027-01-01T05:00:00.000Z"), year), "19000,1900,1000,100", "0,0,0,0");
    steady("…and its refund noted on January 1, cancelled weeks later", await across(DEC31, async d => { await cancelLast(d, "2027-01-20T15:00:00.000Z"); d.q("UPDATE order_items SET refundDate = '2027-01-01T14:00:00.000Z', refundCents = 9000 WHERE cancelDate IS NOT NULL"); }, year), "19000,1900,1000,100", "0,0,0,0");
    steady("…with the $90 given back that day too: the tax is put right in January", await across(DEC31, async d => { await cancelUntaxed("2027-01-01T14:00:00.000Z")(d); await back(d, "A", 90, "2027-01-01T15:00:00.000Z"); }, year), "19000,1900,1000,100", "0,8918,0,82");
    steady("the order, with $60 of shipping, voided at 9 am on January 1", await across(DEC31, voidAt("2027-01-01T14:00:00.000Z"), year, 60), "25000,1900,1000,100", "0,0,0,0");
    steady("the same at the end of a month: cancelled", await across(NOV30, cancelUntaxed("2026-12-01T14:00:00.000Z"), month), "19000,1900,1000,100", "0,0,0,0");
    steady("…and voided", await across(NOV30, voidAt("2026-12-01T14:00:00.000Z"), month, 60), "25000,1900,1000,100", "0,0,0,0");
    {   // A card refund of December 31, and the line's own note of it made in January with that day's date: the note moves no money.
      const noted = async (give, paid) => { const d = await shop(), call = caller(d); await order(d, "A", dec, [tee(100), tee(90, { taxable: false })]); await pay(d, "A", paid, dec, { method: "card" }); if (give) await back(d, "A", give, "2026-12-31T17:00:00.000Z", { method: "card" });
        const id = d.q("SELECT max(id) AS id FROM order_items")[0].id, of = async () => JSON.stringify(await L.getCashIncome(d, year.from, "2027-01-01T04:59:59.999Z")), was = await of();
        await cancelUntaxed("2027-01-04T15:00:00.000Z")(d); const mid = await of();
        const r = await call({ action: "setLineItemRefund", org: "shop", sheetRow: id, refundAmount: give, method: "card", at: "2026-12-31T17:00:00.000Z" });
        return r.status === 200 && /^2026-12-31/.test(d.q("SELECT refundDate FROM order_items WHERE id = ?", id)[0].refundDate) && was === mid && was === await of(); };
      ok("an item cancelled in January with its refund noted as December 31: December stays as it was", await noted(90, 200) && await noted(0, 110));
    }
    // The same evening it does go with the refund: $20 of the untaxed item's own money, so no tax in it.
    const sameDay = async (later, ship) => { const r = await across("2027-01-01T01:00:00.000Z", later, year, ship); return r.after + (r.adds ? "" : " doesn't add up"); };
    ok("a refund at 8 pm for an item cancelled at 11 pm that day goes with it, as one cancelled just before does", await sameDay(cancelUntaxed("2027-01-01T04:00:00.000Z")) === "19000,2000,1000,0" && await sameDay(cancelUntaxed("2027-01-01T00:59:00.000Z")) === "19000,2000,1000,0");
    ok("…and one for an order voided at 11 pm, as one voided just before", await sameDay(voidAt("2027-01-01T04:00:00.000Z"), 60) === "25000,1923,1000,77" && await sameDay(voidAt("2027-01-01T00:59:00.000Z"), 60) === "25000,1923,1000,77");
    // A discounted order: the discount's share of the tax doesn't move either.
    const d = await shop(); await order(d, "A", dec, [tee(100), tee(100, { taxable: false })]); await L.setOrderDiscount(d, "A", 20, "x"); await pay(d, "A", 189, dec);
    const was = JSON.stringify(await L.getCashIncome(d, year.from, "2027-01-01T04:59:59.999Z")); await cancelLast(d, "2027-01-01T14:00:00.000Z");
    ok("with a discount on the order, an item cancelled in January leaves December as it was", was === JSON.stringify(await L.getCashIncome(d, year.from, "2027-01-01T04:59:59.999Z")));
  }

  console.log("=== What the cash figures read ===");
  {
    const d = await shop(), seen = new Map(), call = caller(d), watch = new Proxy(d, { get(t, k) { if (k === "prepare") return (sql) => { if (/UNION SELECT orderId FROM order_items/.test(sql)) seen.set(sql, (seen.get(sql) || 0) + 1); return t.prepare(sql); }; const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
    await order(d, "A", dec, [tee(100), tee(90, { taxable: false })]); await pay(d, "A", 200, dec);
    await cancelOn(d, 1, jan); d.q("UPDATE order_items SET refundDate = ? WHERE cancelDate IS NOT NULL", feb); await back(d, "A", 90, feb);
    const range = ["2027-01-01T05:00:00.000Z", "2027-03-01T04:59:59.999Z"], got = JSON.stringify(await L.getCashIncome(watch, ...range));
    const plans = [...seen.keys()].map(sql => d.q("EXPLAIN QUERY PLAN " + sql, ...Array((sql.match(/\?/g) || []).length).fill("2027-01-01")).map(x => x.detail).join("\n"));
    ok("a range is read by index: no pass over every line or payment", plans.length === 2 && plans.every(p => !/SCAN (order_items|order_payments|orders|p|o)\b/.test(p) && /idx_items_cancelled_day/.test(p)) && !plans.some(p => /SEARCH p USING INDEX idx_payments_(kind_)?received/.test(p)));
    d._raw.exec("DROP INDEX idx_items_cancelled_day;");
    ok("a database without that index yet has the same figures", got === JSON.stringify(await L.getCashIncome(d, ...range)) && /"returns":/.test(got));
    // One packet works the figures out once: the export has them, so the lists leave them out when asked to.
    await set(call, "cash");
    const ask = (action, more) => call({ action, dateFrom: "2027-01-01", dateTo: "2027-02-28", ...more }).then(x => x.body);
    const books = await ask("getAccountantExport"), full = await ask("getTaxPacketExtras"), lean = await ask("getTaxPacketExtras", { cash: false });
    ok("the export has the cash figures the lists have, and the lists leave them out only when asked", books.cashIncome && JSON.stringify(books.cashIncome) === JSON.stringify(full.cash) && full.cash && !("cash" in lean) && lean.accounting.method === "cash");
    await set(call, "accrual");
    ok("…and on Accrual neither has them", !("cashIncome" in await ask("getAccountantExport")) && !("cash" in await ask("getTaxPacketExtras")));
  }

  console.log("=== Gift cards: on the cash method the money counts when the card is sold ===");
  const gift = (amount) => ({ productId: "__giftcard__", name: "Gift card", type: "giftcard", size: "", qty: 1, unitPrice: amount });
  const sell = async (d, at = dec) => { await order(d, "G", at, [gift(55)]); await pay(d, "G", 55, at, { method: "card" }); return L.issueGiftCard(d, { amountCents: 5500, recipientName: "Sam", sourceOrderId: "G", now: at }); };
  is("sold in December, not spent", await both(d => sell(d)), "0,0,0,0", "55,0,0,0");
  is("sold in December, spent in January with $55 in cash", await both(async d => { const c = await sell(d); await order(d, "A", jan, [tee(100)]); await L.redeemGiftCard(d, { code: c.code, orderId: "A", amountCents: 5500, now: jan }); await pay(d, "A", 55, jan); }),
    "0,0,100,0", "55,0,45,0");
  is("…and that order's card share put back on the card in February", await both(async d => { const c = await sell(d); await order(d, "A", jan, [tee(100)]); const r = await L.redeemGiftCard(d, { code: c.code, orderId: "A", amountCents: 5500, now: jan }); await pay(d, "A", 55, jan);
    const g = await L.refundToGiftCard(d, { paymentId: d.q("SELECT id FROM order_payments WHERE orderId = 'A' AND giftCardId IS NOT NULL")[0].id, now: feb }); ok("(the card took and gave)", r.ok && g.ok);
    ok("money put back on a card isn't a card sold", (await L.getCashIncome(d, "2026-01-01T05:00:00.000Z", "2028-01-01T04:59:59.999Z")).total.giftCardsSold === 55); }), "0,0,100,50", "55,0,50,0");
  is("a card the shop gave away, spent in January: no money in, and the order's tax is still owed", await both(async d => { const c = await L.issueGiftCard(d, { amountCents: 11000, recipientName: "Lee", by: "Staff", now: dec }); await order(d, "A", jan, [tee(100)]); await L.redeemGiftCard(d, { code: c.code, orderId: "A", now: jan }); }),
    "0,0,100,0", "0,0,-10,0");

  console.log("=== Any order that ends up settled comes to the same income on both methods, whatever the order of events ===");
  {
    let s = 20270101;
    const r = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; }, n = (k) => Math.floor(r() * k);
    let off = [], apart = [], moved = [], tried = 0;
    for (const taxMode of ["exclusive", "inclusive"]) {
      const d1 = await shop({ taxMode });
      let was = 0;
      const range = ["2025-01-01T05:00:00.000Z", "2028-01-01T04:59:59.999Z"];
      const day = (k) => new Date(Date.parse("2026-10-01T04:00:00Z") + k * 86400000 + n(86400) * 1000).toISOString();
      for (let i = 0; i < 60; i++) {
        const id = taxMode + i, t = n(80), items = Array.from({ length: 1 + n(3) }, () => tee(5 + n(9000) / 100, { qty: 1 + n(3), taxable: r() < 0.8 }));
        await order(d1, id, day(t), items, { shippingCost: r() < 0.4 ? 8.5 : 0 });
        const owed = async () => cents((await L.getOrderById(d1, id)).balanceDue);
        // What happens later leaves the days before it as they were.
        const upTo = (d) => L.getCashIncome(d1, range[0], new Date(Date.parse("2026-10-01T04:00:00Z") + (d - 1) * 86400000).toISOString()).then(x => JSON.stringify(x));
        const steady = async (d, f) => { const was = await upTo(d); await f(); if (was !== await upTo(d)) moved.push(id); };
        let left = await owed(), k = t;
        const due = left;
        while (left > 0) { const part = r() < 0.5 ? left : 1 + n(left); k += n(30); await steady(k, () => pay(d1, id, part / 100, day(k))); left -= part; }
        const how = n(5);
        k += n(40);
        await steady(k, async () => {
          if (how === 1) await back(d1, id, (1 + n(Math.floor(due / 2))) / 100, day(k));
          const ship = { shippingCents: cents((await L.getOrderById(d1, id)).shippingCost) };
          if (how === 2) await back(d1, id, due / 100, day(k), ship);
          if (how === 3) { await back(d1, id, due / 100, day(k), ship); await L.voidOrder(d1, id, "x"); }
          if (how === 4) {
            const it = d1.q("SELECT id, lineTotalCents, taxCents FROM order_items WHERE orderId = ? ORDER BY id LIMIT 1", id)[0], give = (it.lineTotalCents + (taxMode === "exclusive" ? it.taxCents : 0)) / 100;
            await L.cancelLineItem(d1, it.id); const at = day(k); await L.setLineItemRefund(d1, it.id, give, at);
            d1.q("UPDATE order_items SET cancelDate = ?, refundDate = ? WHERE id = ?", day(k + n(40)), r() < 0.5 ? at : null, it.id);   // the same day, or up to weeks after the money went back
            await back(d1, id, items.length > 1 ? give : due / 100, at, items.length > 1 ? {} : ship);   // nothing left on the order: all of it goes back
          }
        });
        const cash = (await L.getCashIncome(d1, ...range)).total;
        const sold = (await L.getRevenueData(d1, ...range, { basis: "placed" })).reduce((a, x) => a + x.netSalesCents + x.shippingCents + x.rushNetCents, 0);
        const returned = (await L.getSalesTaxRefunds(d1, ...range)).reduce((a, x) => a + cents(x.returned), 0);
        const gap = cents(cash.receipts) - cents(cash.returns) - (sold - returned);
        if (Math.abs(gap - was) > 1) off.push(`${id} (kind ${how}): ${gap - was}c`);
        was = gap; tried++;
      }
      // Two ranges side by side add up to the whole, wherever they meet.
      const whole = (await L.getCashIncome(d1, ...range)).total;
      for (let k = 0; k < 12; k++) {
        const cut = Date.parse(day(n(150))), a = (await L.getCashIncome(d1, range[0], new Date(cut).toISOString())).total, b = (await L.getCashIncome(d1, new Date(cut + 1).toISOString(), range[1])).total;
        for (const key of Object.keys(whole)) if (cents(a[key]) + cents(b[key]) !== cents(whole[key])) apart.push(key);
      }
      const m = await L.getCashIncome(d1, ...range);
      ok(`${taxMode}: line 1 is the money received less its tax, and the months add up to the total`, cents(whole.receipts) === cents(whole.received) - cents(whole.salesTax) && ["receipts", "returns", "received"].every(k => m.months.reduce((a, x) => a + cents(x[k]), 0) === cents(whole[k])));
    }
    ok(`${tried} varied orders: the two methods end at the same income, to a cent` + (off.length ? " — " + off.slice(0, 6).join("; ") : ""), tried === 120 && !off.length);
    ok("nothing that happens later changes what the days before it came to" + (moved.length ? " — " + moved.slice(0, 5).join() : ""), !moved.length);
    ok("two ranges side by side add up to the whole" + (apart.length ? " — " + [...new Set(apart)].join() : ""), !apart.length);
  }

  console.log("=== The setting ===");
  const d1 = await shop(), call = caller(d1);
  await order(d1, "N1", dec, [tee(100)]); await pay(d1, "N1", 110, jan);
  await order(d1, "N2", nov, [tee(50)]); await pay(d1, "N2", 55, nov, { feeCents: 190 });
  const cat = d1.q("SELECT id FROM expense_categories WHERE name = 'Software & subscriptions'")[0].id;
  await call({ action: "saveExpense", expense: { accountId: 2, date: "2026-12-31", description: "Design program", categoryId: cat, amount: 40 } });
  d1.q("DELETE FROM global_settings WHERE key = 'accounting'");
  let r = await call({ action: "getAccountingSettings" });
  ok("never saved: Accrual, which is how the packet has always counted", r.body.accounting.taxMethod === "accrual" && r.body.closedYears.length === 0);
  await call({ action: "updateAccountingSettings", saleDate: "placed" });
  const before = await yearOf(call, 2026);
  ok("…and line 1 is the sales of the Revenue report", before.receipts === 150 && before.methods === "accrual");
  for (const bad of ["hybrid", "", "Cash", 1, null, {}]) { r = await set(call, bad); ok(`only Cash and Accrual are taken: ${JSON.stringify(bad)} is refused`, r.status === 400); }
  const dump = () => JSON.stringify(d1.q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(t => t.name)
    .filter(t => !["global_settings", "audit_log"].includes(t)).map(t => [t, d1.q(`SELECT * FROM "${t}"`)]));
  const rows = dump(), others = JSON.stringify(d1.q("SELECT * FROM global_settings WHERE key <> 'accounting' ORDER BY key"));
  r = await set(call, "cash");
  const cash26 = await yearOf(call, 2026), cash27 = await yearOf(call, 2027);
  ok("Cash: 2026 has what was received in 2026, and 2027 the rest", r.status === 200 && cash26.receipts === 50 && cash27.receipts === 100 && cash26.methods === "cash");
  ok("changing it changes no record: every other table and setting is as it was", dump() === rows && JSON.stringify(d1.q("SELECT * FROM global_settings WHERE key <> 'accounting' ORDER BY key")) === others);
  ok("…and is in the audit log, from and to", (() => { const d = JSON.parse(d1.q("SELECT detail FROM audit_log WHERE action = 'settings.accounting_set' ORDER BY id DESC LIMIT 1")[0].detail); return d.from.taxMethod === "accrual" && d.to.taxMethod === "cash"; })());
  const same = (k) => JSON.stringify(before.all[k]) === JSON.stringify(cash26.all[k]);
  ok("sales, sales tax, card fees and expenses are the same figures on both", ["expenses", "sales"].every(same) && ["taxCollected", "processingFees", "cogsSold", "sales", "refunds"].every(k => JSON.stringify(before.all.summary.map(m => m[k])) === JSON.stringify(cash26.all.summary.map(m => m[k]))));
  const taxReport = async () => JSON.stringify((await call({ action: "getSalesTaxReport", dateFrom: "2026-01-01", dateTo: "2027-12-31" })).body);
  const taxCash = await taxReport(); await set(call, "accrual");
  ok("the sales tax report doesn't go by it", taxCash === await taxReport() && /"taxCollected"|"tax/.test(taxCash));
  await set(call, "cash");
  r = await call({ action: "updateAccountingSettings", saleDate: "shipped" });
  ok("a page from before this, saving the sale date alone, keeps the method", r.status === 200 && r.body.accounting.taxMethod === "cash" && r.body.accounting.saleDate === "shipped");
  await call({ action: "updateAccountingSettings", saleDate: "placed" });

  console.log("=== Years with a closed month ===");
  const method = async (y) => (await call({ action: "getTaxPacketExtras", dateFrom: y + "-01-01", dateTo: y + "-12-31" })).body;
  const acct = async (y) => (await method(y)).accounting;
  await set(call, "accrual");
  d1._raw.exec("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-11', 't', 'x')");
  r = await set(call, "cash");
  ok("a year with a closed month stays on the method it had", r.body.accounting.taxMethod === "cash" && JSON.stringify(r.body.accounting.taxMethodYears) === '{"2026":"accrual"}');
  ok("…so its packet and export don't change, and the next year is on the new one", (await yearOf(call, 2026)).receipts === 150 && (await acct(2026)).method === "accrual" && (await acct(2027)).method === "cash" && (await yearOf(call, 2027)).receipts === 100);
  ok("the year of the change says the year before was on the other method, and no other year does", (await acct(2027)).changed === true && (await acct(2026)).changed === false && (await acct(2025)).method === "accrual" && (await acct(2028)).changed === false);
  r = await call({ action: "getTaxPacketExtras", dateFrom: "2026-07-01", dateTo: "2027-06-30" });
  ok("a range over both says so", r.body.accounting.mixed === true && r.body.accounting.years["2026"] === "accrual" && r.body.accounting.years["2027"] === "cash");
  const span = (await call({ action: "getAccountantExport", dateFrom: "2026-01-01", dateTo: "2027-12-31" })).body.summary;
  ok("…and the export has each month on its own year's method", span.find(m => m.month === "2026-12").scheduleCReceipts === 100 && span.find(m => m.month === "2026-12").taxMethod === "accrual" && span.find(m => m.month === "2027-01").scheduleCReceipts === 100 && span.find(m => m.month === "2027-01").taxMethod === "cash");
  await set(call, "cash");
  ok("saving the same settings again keeps it there", (await acct(2026)).method === "accrual");
  d1._raw.exec("DELETE FROM closed_periods"); await set(call, "cash");
  ok("…and so does reopening the month", (await acct(2026)).method === "accrual");
  r = await set(call, "cash", { taxMethodClosedYears: "yes" });
  ok("only a plain yes moves the closed years", (await acct(2026)).method === "accrual");
  r = await set(call, "cash", { taxMethodClosedYears: true });
  ok("with the box ticked every year is on the chosen method", (await acct(2026)).method === "cash" && JSON.stringify(r.body.accounting.taxMethodYears) === "{}");

  // Changed, a year closed on the new one, and changed back: each stretch keeps its own.
  d1._raw.exec("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2025-12', 't', 'x')"); await set(call, "accrual");
  d1._raw.exec("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-12', 't', 'x')"); r = await set(call, "cash");
  ok("two changes: cash up to 2025, accrual for 2026, cash from 2027", (await Promise.all([2024, 2025, 2026, 2027, 2028].map(acct))).map(a => a.method).join() === "cash,cash,accrual,cash,cash");
  await set(call, "cash", { taxMethodClosedYears: true }); d1._raw.exec("DELETE FROM closed_periods");

  console.log("=== A database without closed months yet ===");
  const old = await shop(), ocall = caller(old); old._raw.exec("DROP TABLE closed_periods");
  r = await ocall({ action: "getAccountingSettings" });
  ok("the settings are read and saved as before", r.status === 200 && r.body.closedYears.length === 0 && (await set(ocall, "cash")).body.accounting.taxMethod === "cash");

  console.log("=== A settings read that fails ===");
  const broken = new Proxy(d1, { get(t, k) { if (k === "prepare") return (sql) => { if (/FROM global_settings/.test(sql)) { const s = { bind: (...p) => { if (p.includes("accounting") || /'accounting'/.test(sql)) { const f = async () => { throw new Error("D1_ERROR: busy"); }; return { first: f, all: f, run: f }; } return t.prepare(sql).bind(...p); }, first: async () => { throw new Error("D1_ERROR: busy"); }, all: async () => { throw new Error("D1_ERROR: busy"); } }; return s; } return t.prepare(sql); }; const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
  const fails = async (f) => { try { await f(); return false; } catch (e) { return /busy/.test(e.message); } };
  ok("is an error, not the default method: saving", await fails(() => L.setAccountingSettings(broken, { saleDate: "placed" })));
  ok("…and the packet", await fails(() => L.getTaxMethods(broken, "2026-01-01T05:00:00.000Z", "2027-01-01T04:59:59.999Z")));
  ok("…and the setting is as it was", (await call({ action: "getAccountingSettings" })).body.accounting.taxMethod === "cash");

  console.log("=== The cash report ===");
  const g = await shop(), gcall = caller(g), c = await sell(g, nov);
  await order(g, "A", dec, [tee(100)]); await L.redeemGiftCard(g, { code: c.code, orderId: "A", amountCents: 5500, now: dec }); await pay(g, "A", 55, dec);
  r = await gcall({ action: "getRevenueReport", basis: "cash", dateFrom: "2026-01-01", dateTo: "2026-12-31" });
  ok("a gift card's money is in the cash report once, when it was sold", /110/.test(JSON.stringify(r.body)) && !/165/.test(JSON.stringify(r.body)));

  console.log("=== The packet, its files and Global settings ===");
  const adminJs = read("public/admin.js");
  class RL extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? adminJs : "")); } }
  const page = async (api) => {
    const w = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new RL(), url: "https://admin.example.com/", pretendToBeVisual: true,
      beforeParse(win) { win.fetch = async (u, init) => {
        if (String(u).includes("/api/orders")) { const x = await api(init && typeof init.body === "string" ? JSON.parse(init.body) : {}); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
        return { ok: true, status: 200, json: async () => ({ status: "ok" }) };
      }; } }).window;
    await new Promise(res => setTimeout(res, 150));
    await w.loadAdminScript();
    w.eval('adminKey = "cookie"');
    w.setAdminTimeZone_("America/New_York");   // as signing in does: the shop's zone, not this computer's
    return w;
  };
  const w = await page(call), gw = await page(gcall);
  const ALL = ["cover", "decisions", "revenue", "cogs", "expenses", "owner", "mileage", "assets", "receivables"];
  const packet = async (win, from, to, edit = (x) => x) => new JSDOM(win.taxPacketHtml_(edit(await win.loadTaxPacket_(from, to)), ALL, { business: "Example Shop" })).window.document.body.textContent.replace(/\s+/g, " ");
  let t = await packet(w, "2026-01-01", "2026-12-31");
  ok("the packet names the Cash method", /Cash method|Accounting method:? ?Cash/i.test(t) && !/Accrual method/.test(t.replace(/accrual method would|on the accrual method/gi, "")));
  const rowsOf = async (win, from, to) => { const doc = new JSDOM(win.taxPacketHtml_(await win.loadTaxPacket_(from, to), ALL, {})).window.document;
    const of = (re) => { const tr = [...doc.querySelectorAll("tr")].find(x => re.test(x.textContent)); return tr ? tr.lastElementChild.textContent : ""; };
    return { line1: of(/^1Gross receipts/), line2: of(/^2Returns/), cover: of(/^Gross receipts \(Schedule C line 1\)/), text: doc.body.textContent.replace(/\s+/g, " ") }; };
  const p26 = await rowsOf(w, "2026-01-01", "2026-12-31");
  ok("…with line 1, and the cover, as the money received less its tax", p26.line1 === "$50.00" && p26.cover === "$50.00" && p26.line2 === "$0.00");
  {
    const asked = [], real = w.hoopApi_; let down = false;
    w.hoopApi_ = (b) => { asked.push(b); return down && b.action === "getAccountantExport" ? Promise.reject(new Error("down")) : real(b); };
    const d = await w.loadTaxPacket_("2026-01-01", "2026-12-31"), lists = () => asked.filter(b => b.action === "getTaxPacketExtras").map(b => String(b.cash)).join();
    ok("the packet takes the cash figures from the export instead of having them worked out twice", lists() === "false" && d.extras.cash.total.receipts === 50);
    asked.length = 0; down = true;
    const e = await w.loadTaxPacket_("2026-01-01", "2026-12-31");
    ok("…and asks for them with the lists when the export doesn't load", lists() === "false,true" && e.extras.cash.total.receipts === 50 && Object.keys(e.errors).join() === "books");
    asked.length = 0; down = false; w.eval('adminPerms = { "reports.taxpacket": "read" }');
    const f = await w.loadTaxPacket_("2026-01-01", "2026-12-31");
    ok("…or straight away for a role that can't open the export", lists() === "undefined" && f.extras.cash.total.receipts === 50);
    w.eval("adminPerms = null"); w.hoopApi_ = (b) => b.action === "getAccountantExport" || b.cash === true ? Promise.reject(new Error("down")) : real(b);
    const n = await w.loadTaxPacket_("2026-01-01", "2026-12-31"), txt = new JSDOM(w.taxPacketHtml_(n, ALL, {})).window.document.body.textContent.replace(/\s+/g, " ");
    ok("…and when neither answers, lines 1 and 2 say so instead of $0.00", n.errors.cashIncome === "down" && /The money received couldn't be loaded: down/.test(txt) && (txt.match(/less the sales tax in (it|them)[^$]*?not loaded/g) || []).length === 2 && !/How line 1 was worked out/.test(txt));
    w.hoopApi_ = real;
  }
  ok("…and says what the records can't tell", /not tax advice/.test(t) && /doesn.t keep the date of a bill apart from the date it was paid/.test(t) && /Cost of goods sold stays on the inventory records/.test(t));
  await set(call, "accrual");
  const ta = await packet(w, "2026-01-01", "2026-12-31");
  ok("the same year on Accrual says Accrual, with what was sold", /Accrual/.test(ta) && (await rowsOf(w, "2026-01-01", "2026-12-31")).line1 === "$150.00");
  d1._raw.exec("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2026-11', 't', 'x')"); await set(call, "cash");
  t = await packet(w, "2027-01-01", "2027-12-31");
  ok("the year after a change names Form 3115 and the one-time adjustment", /year before was on the other accounting method/.test(t) && /481\(a\)/.test(t) && !/year before was on the other/.test(ta));
  t = await packet(w, "2026-07-01", "2027-06-30");
  ok("a range over two methods is flagged", /2026/.test(t) && /(different|both|two) (accounting )?methods/i.test(t));
  t = await packet(w, "2026-01-01", "2026-12-31", d => { delete d.extras; d.errors.extras = "down"; return d; });
  ok("when the method can't be read the packet doesn't pass for either", /(couldn.t|could not|not) (be )?(read|load|know)/i.test(t));
  t = await packet(gw, "2026-01-01", "2026-12-31", x => x);
  await gcall({ action: "updateAccountingSettings", saleDate: "placed", taxMethod: "cash" });
  const tg = await packet(gw, "2026-01-01", "2026-12-31");
  ok("the gift card sold is named on the Cash packet, and no card staff issued", /Gift cards sold in the period: \$55\.00/.test(tg) && !/Gift cards staff issued/.test(tg) && tg !== t);
  // A card staff issued, a card order given back and voided, and a refund at 10 pm on December 31.
  await L.issueGiftCard(g, { amountCents: 3000, recipientName: "Lee", by: "Staff", now: dec });
  await order(g, "V", dec, [tee(100)]); await pay(g, "V", 110, dec, { method: "card" }); await back(g, "V", 110, dec, { method: "card" }); await L.voidOrder(g, "V", "x");
  await back(g, "A", 11, "2027-01-01T03:00:00.000Z", { method: "card" });
  const pg = await rowsOf(gw, "2026-01-01", "2026-12-31");
  ok("a card staff issued has no payment on record: the packet says to add the money if it was sold", /Gift cards staff issued in the period: \$30\.00/.test(pg.text) && /Gift cards sold in the period: \$55\.00/.test(pg.text));
  ok("line 2 is the refunds less their tax", pg.line2 === "$110.00" && pg.line1 === "$200.00");
  ok("the 1099-K table says what card money on voided orders it leaves out, and that line 1 has it", /card payments of \$110\.00 on orders voided later: a 1099-K counts them, and so does line 1/.test(pg.text));
  ok("…and a card refund at 10 pm on December 31 is in December", /Dec 2026\$[\d.]+−\$11\.00/.test(pg.text));

  const until = async (f, n = 100) => { for (let i = 0; i < n; i++) { const v = f(); if (v) return v; await new Promise(res => setTimeout(res, 30)); } return null; };
  const D = w.document, app = D.getElementById("app");
  let file = null;
  w.downloadCsv_ = (name, rows, columns) => { file = { name, rows, columns }; };
  await w.renderBooks(app);
  for (const kind of ["summary", "sales", "ledger", "expenses"]) {
    file = null; D.getElementById("expFrom").value = "2026-01-01"; D.getElementById("expTo").value = "2027-12-31";
    D.querySelector(`[data-exp="${kind}"]`).click();
    await until(() => file);
    const day = (x) => String(x.month || w.adminDay_(x.date)).slice(0, 4);
    ok(`the ${kind} file names each row's method, by its own year`, file && file.rows.length > 0 && file.columns.some(c => c[1] === "Tax accounting method") && file.rows.every(x => x.taxMethod === (day(x) === "2026" ? "Accrual" : "Cash")));
    await until(() => /Downloaded/.test(D.getElementById("expStatus").textContent));
  }
  ok("an expense of January 1 is that year's, not the one before", w.adminDay_("2027-01-01") === "2027-01-01");

  const pick = (v) => { const sel = D.getElementById("gAcctMethod"); sel.value = v; sel.dispatchEvent(new w.Event("change", { bubbles: true })); };
  const shown = (id) => D.getElementById(id).style.display !== "none", closedText = () => D.getElementById("gAcctClosedText").textContent;
  await w.renderGlobalSettings(app);
  await until(() => D.getElementById("gAcctMethod"));
  const sel = D.getElementById("gAcctMethod");
  ok("Global settings has Tax accounting method, with exactly Cash and Accrual", sel && [...sel.options].map(o => o.textContent).join() === "Cash,Accrual" && sel.value === "cash");
  ok("2026 was left on the other method: the box to change that is there, not ticked", shown("gAcctClosedRow") && !D.getElementById("gAcctClosed").checked && /^Use Cash for 2026 and earlier too\. 2026 had closed months when the method was changed/.test(closedText()));
  D.getElementById("gAcctClosed").checked = true; pick("accrual");
  ok("choosing the method those years are on: nothing to ask", !shown("gAcctClosedRow") && !D.getElementById("gAcctClosed").checked);
  pick("cash");
  ok("…and back: asked again, not ticked", shown("gAcctClosedRow") && !D.getElementById("gAcctClosed").checked);
  await set(call, "accrual", { taxMethodClosedYears: true });
  await w.renderGlobalSettings(app); await until(() => (D.getElementById("gAcctMethod") || {}).value === "accrual");
  ok("nothing held back: no box", !shown("gAcctClosedRow"));
  pick("cash");
  ok("changing it with a closed month in 2026 says those years stay unless ticked", shown("gAcctClosedRow") && /2026 has closed months, so the years up to it stay on the method they had unless you tick this/.test(closedText()));
  await w.submitGlobalSettings(); await new Promise(res => setTimeout(res, 200));
  let saved = (await call({ action: "getAccountingSettings" })).body.accounting;
  ok("Save puts it in, with those years held", saved.taxMethod === "cash" && JSON.stringify(saved.taxMethodYears) === '{"2026":"accrual"}');
  await w.renderGlobalSettings(app); await until(() => (D.getElementById("gAcctMethod") || {}).value === "cash");
  D.getElementById("gAcctClosed").checked = true;
  await w.submitGlobalSettings(); await new Promise(res => setTimeout(res, 200));
  saved = (await call({ action: "getAccountingSettings" })).body.accounting;
  ok("…and with the box ticked, every year", saved.taxMethod === "cash" && JSON.stringify(saved.taxMethodYears) === "{}");
  await w.renderGlobalSettings(app); await until(() => (D.getElementById("gAcctMethod") || {}).value === "cash");
  await set(call, "accrual", { taxMethodClosedYears: true });
  await w.submitGlobalSettings(); await new Promise(res => setTimeout(res, 200));
  ok("a page left open while someone else changed the method doesn't put it back", (await call({ action: "getAccountingSettings" })).body.accounting.taxMethod === "accrual");
  d1._raw.exec("INSERT INTO closed_periods (month, closedAt, closedBy) VALUES ('2027-01', 't', 'x')");
  await w.renderGlobalSettings(app); await until(() => (D.getElementById("gAcctMethod") || {}).value === "accrual"); pick("cash");
  ok("this year has a closed month: it says how to start with this year only", /To start with 2027 only, reopen its closed months first/.test(closedText()));
  const say = (from, to) => w.auditDetailSummary("settings.accounting_set", { from, to });
  ok("the audit log says what changed and what was held", say({ saleDate: "placed", taxMethod: "accrual" }, { saleDate: "placed", taxMethod: "cash", taxMethodYears: { 2026: "accrual" } }) === "Tax accounting method: Accrual → Cash · 2026 and earlier stay on Accrual" &&
    say({ saleDate: "placed", taxMethod: "cash", taxMethodYears: { 2026: "accrual" } }, { saleDate: "placed", taxMethod: "cash", taxMethodYears: {} }) === "every year on Cash");
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("test796 ran to the end", false); process.exit(1); });
