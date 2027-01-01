const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");

// Money given back comes off income once (review 2026-12-22). A cancelled line is already out of the sales reports, so
// the money refunded for it must not be taken off again: the tax packet's line 2 did (a $100 order with a $40 line
// cancelled and refunded came to $20 instead of $60), and so did the QuickBooks export. The QuickBooks export also sent
// unpaid orders over as money received, and refunds never reduced Sales Tax Payable. Now db.js refundParts_ says what
// each refund was, a sale goes over as it stood on its sale day, a line cancelled later is an entry of its own, and an
// order not paid in full is an invoice. Real SQL (sql.js), real db.js and quickbooks.js. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const lib = new Function(strip(read("functions/_lib/db.js")) + `\nreturn { insertOrder, addOrderPayment, cancelLineItemWithReason,
  getSalesTaxRefunds, getSalesTaxReturn, getRevenueData, getQuickBooksData, setQuickBooksSettings };`)();
const QB = new Function(strip(read("functions/_lib/quickbooks.js")) + `\nreturn { buildQuickBooksExport, iifBalanced };`)();

let failed = 0, finished = false;
const ok = (label, cond) => { if (!cond) failed++; console.log(label + ": " + !!cond); };
const cents = (x) => Math.round(Number(x) * 100);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t');`);
  const setTax = (bps) => d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('salesTax', '{"rateBps":${bps},"taxShipping":false,"jurisdiction":"OH"}')`);
  const day = (m, d) => `2025-${m}-${String(d).padStart(2, "0")}T12:00:00.000Z`;
  const span = (from, to = from) => [`2025-${from}-01T00:00:00.000Z`, `2025-${to}-31T23:59:59.999Z`];
  // Sold (shipped) on `ship`; paid: [amount, day, extra] rows.
  const order = async (id, placed, ship, lines, paid = [], extra = {}) => {
    await lib.insertOrder(d1, { orderId: id, orgId: "acme", customerName: "Pat Example", contact: "pat@example.test", placedAt: placed,
      shippingAddress: { name: "Pat Example", line1: "1 Main St", city: "Springfield", state: "OH", zip: "45503" }, ...extra },
      lines.map(([price, taxable], n) => ({ productId: "", name: "Line " + (n + 1), type: "shirt", size: "L", qty: 1, unitPrice: price, taxable: taxable !== false })));
    if (ship) d1._raw.exec(`UPDATE orders SET shippedAt = '${ship}' WHERE orderId = '${id}'`);
    for (const [amount, at, more] of paid) await pay(id, amount, at, more);
    return d1.q("SELECT id FROM order_items WHERE orderId = ? ORDER BY id", id).map(r => r.id);
  };
  const pay = (id, amount, at, more = {}) => lib.addOrderPayment(d1, id, amount, "", "", { method: "venmo", kind: amount < 0 ? "refund" : "payment", receivedAt: at, ...more });
  const cancel = (itemId, at) => lib.cancelLineItemWithReason(d1, itemId, "Customer changed their mind", at);
  // The tax packet's lines 1 and 2, as admin.js reads them.
  const line1 = async (from, to) => (await lib.getRevenueData(d1, ...span(from, to))).reduce((t, r) => t + r.netSalesCents + r.shippingCents + r.rushNetCents, 0);
  const line2 = async (from, to) => (await lib.getSalesTaxRefunds(d1, ...span(from, to))).reduce((t, r) => t + cents(r.returned), 0);
  // An export's balances per account (debits positive), and the transaction types in it.
  const books = async (from, to, toDay = "31") => {
    const data = await lib.getQuickBooksData(d1, { dateFrom: `2025-${from}-01`, dateTo: `2025-${to || from}-${toDay}` });
    const iif = QB.buildQuickBooksExport(data, "desktop", ["sales", "payments"]).files[0].text, at = {}, types = [];
    let cols = null;
    for (const ln of iif.split("\r\n")) {
      const f = ln.split("\t");
      if (f[0] === "!TRNS") cols = f;
      else if (f[0] === "TRNS" || f[0] === "SPL") { const a = f[cols.indexOf("ACCNT")]; at[a] = (at[a] || 0) + cents(f[cols.indexOf("AMOUNT")]); if (f[0] === "TRNS") types.push(f[1]); }
    }
    for (const k of Object.keys(at)) if (!at[k]) delete at[k];
    return { at, types, data, balanced: QB.iifBalanced(iif).ok };
  };
  const plus = (...list) => { const t = {}; for (const b of list) for (const [k, v] of Object.entries(b.at)) t[k] = (t[k] || 0) + v; for (const k of Object.keys(t)) if (!t[k]) delete t[k]; return t; };
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  const is = (label, got, want) => { const good = same(sorted(got), sorted(want)); ok(label, good); if (!good) console.log("   got " + JSON.stringify(got)); };

  console.log("=== The tax packet: gross receipts and returns ===");
  setTax(0);
  let ids = await order("A", day("01", 5), day("01", 20), [[60], [40]], [[100, day("01", 5)]]);
  await cancel(ids[1], day("01", 10)); await pay("A", -40, day("01", 11));
  ok("$100 paid, a $40 line cancelled and refunded: receipts $60, returns $0, so $60 is reported", await line1("01") === 6000 && await line2("01") === 0);
  await order("B", day("02", 5), day("02", 6), [[50]], [[50, day("02", 5)], [50, day("02", 7)]]);
  await pay("B", -50, day("02", 8));
  ok("a bill paid twice, one payment given back: receipts $50, returns $0", await line1("02") === 5000 && await line2("02") === 0);
  await order("C", day("03", 5), day("03", 6), [[50]], [[50, day("03", 5)]]);
  await pay("C", -10, day("03", 8));
  ok("a goodwill refund on a line that stays does come off: receipts $50, returns $10", await line1("03") === 5000 && await line2("03") === 1000);
  ids = await order("D", day("04", 5), day("04", 20), [[60], [40]], [[100, day("04", 5)]]);
  await cancel(ids[1], day("04", 10)); await pay("D", -40, day("04", 11)); await pay("D", -5, day("04", 25));
  ok("both on one order: only the goodwill $5 is a return", await line1("04") === 6000 && await line2("04") === 500);
  ids = await order("E", day("05", 5), day("05", 20), [[60], [40]], [[60, day("05", 12)]]);
  await cancel(ids[1], day("05", 6)); await pay("E", -10, day("05", 25));
  ok("a line cancelled before it was ever paid for doesn't hide a later goodwill refund", await line1("05") === 6000 && await line2("05") === 1000);
  {
    const src = read("public/admin.js"), api = read("functions/api/orders.js");
    ok("the report answers the returns, and the packet's line 2 reads them", /returned: Math\.round\(refunds\.reduce/.test(api) && /const accrual2 = taxTotals\.returned != null \? num\(taxTotals\.returned\)/.test(src) && /line2 = method === "cash" \? num\(cashT\.returns\) : accrual2;/.test(src));
  }

  console.log("\n=== QuickBooks: a line cancelled and refunded ===");
  let b = await books("01");
  is("cancelled before it was sold: $60 of sales, and $60 waiting in Undeposited Funds", b.at, { "Undeposited Funds": 6000, Sales: -6000 });
  ok("…one cash sale and nothing else; it balances", same(b.types, ["CASH SALE"]) && b.balanced);
  ids = await order("F", day("06", 5), day("06", 6), [[60], [40]], [[100, day("06", 5)]]);
  const june = await books("06", "06", "30");
  is("a paid $100 order, exported in June", june.at, { "Undeposited Funds": 10000, Sales: -10000 });
  await cancel(ids[1], day("07", 10)); await pay("F", -40, day("07", 11));
  const july = await books("07");
  is("a line cancelled and refunded in July: July's export takes $40 off, once", july.at, { "Undeposited Funds": -4000, Sales: 4000 });
  is("…June exported again still says $100", (await books("06", "06", "30")).at, june.at);
  is("…June and July in one export: $60, the same as the two added together", (await books("06", "07")).at, { "Undeposited Funds": 6000, Sales: -6000 });
  is("…(the two files)", plus(june, july), { "Undeposited Funds": 6000, Sales: -6000 });
  ok("…a credit on the customer's account, and the money given back uses it up", same(july.types, ["GENERAL JOURNAL", "GENERAL JOURNAL"]) && july.balanced);

  console.log("\n=== QuickBooks: orders not paid in full ===");
  await order("G", day("08", 5), day("08", 6), [[200]], [[25, day("08", 5)]]);
  const aug = await books("08");
  is("$200 sold with $25 paid: $25 received, $175 owed", aug.at, { "Undeposited Funds": 2500, "Accounts Receivable": 17500, Sales: -20000 });
  ok("…an invoice and the payment that had come in", same(aug.types, ["INVOICE", "PAYMENT"]) && aug.balanced);
  await pay("G", 175, day("09", 9));
  is("…the rest, paid in September, clears what was owed", (await books("09", "09", "30")).at, { "Undeposited Funds": 17500, "Accounts Receivable": -17500 });
  is("…and August still exports the same", (await books("08")).at, aug.at);
  {
    const online = QB.buildQuickBooksExport(aug.data, "online", ["sales"]).files.map(f => f.filename);
    ok("Online: it is in the invoices file, not among the sales receipts", same(online, ["odd-qbo-invoices-2025-08-01-to-2025-08-31.csv"]));
  }
  ids = await order("H", day("10", 5), day("10", 6), [[60], [40]]);
  await cancel(ids[1], day("10", 8));
  b = await books("10");
  is("an unpaid order with a line cancelled after it shipped: $60 owed", b.at, { "Accounts Receivable": 6000, Sales: -6000 });
  ok("…as an invoice and a credit", same(b.types, ["INVOICE", "GENERAL JOURNAL"]));
  await pay("H", 100, day("10", 9)); await pay("H", -40, day("10", 12));
  is("…paid $100 by mistake and $40 given back: nothing owed, $60 received", (await books("10")).at, { "Undeposited Funds": 6000, Sales: -6000 });

  console.log("\n=== QuickBooks: sales tax and shipping in a refund ===");
  setTax(600);
  await order("I", day("11", 5), day("11", 6), [[106]], [[106, day("11", 5)]]);
  await pay("I", -53, day("11", 8));
  b = await books("11", "11", "30");
  is("half of a $106 sale (6% inside) refunded: $50 off Sales, $3 off Sales Tax Payable", b.at, { "Undeposited Funds": 5300, Sales: -5000, "Sales Tax Payable": -300 });
  const ret = (await lib.getSalesTaxReturn(d1, `2025-11-01T00:00:00.000Z`, `2025-11-30T23:59:59.999Z`)).total;
  ok("…what's left in Sales Tax Payable is what the sales tax return says is due", cents(ret.totalDue) === 300);
  setTax(0);
  await order("J", day("12", 5), day("12", 6), [[50]], [[58, day("12", 5)]], { shippingCost: 8 });
  await pay("J", -8, day("12", 8), { shippingCents: 800 });
  b = await books("12");
  is("shipping given back comes off Shipping Income", b.at, { "Undeposited Funds": 5000, Sales: -5000 });

  console.log("\n=== QuickBooks: money straight to the bank, and a gift card order ===");
  d1._raw.exec("INSERT INTO accounts (id, name, type, createdAt, updatedAt) SELECT 901, 'Example Checking', 'checking', 't', 't' WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = 901)");
  ids = await order("K", day("12", 9), day("12", 20), [[60], [40]], [[100, day("12", 10), { method: "check", accountId: 901 }]]);
  await cancel(ids[1], day("12", 11)); await pay("K", -40, day("12", 12), { method: "check", accountId: 901 });
  d1._raw.exec("UPDATE order_payments SET accountId = 901 WHERE orderId = 'K'");
  const dec = await books("12");
  is("a check for $100, $40 of it given back from the bank: $60 in the bank, nothing left waiting", dec.at, { "Undeposited Funds": 5000, "Example Checking": 6000, Sales: -11000 });
  d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, shippedAt, completedAt) SELECT 'GC', 'acme', 'Pat Example', 'pat@example.test', '${"2025-12-15T12:00:00.000Z"}', NULL, '2025-12-15T12:00:00.000Z';
    INSERT INTO order_items (orderId, orgId, productId, name, type, size, qty, lineTotalCents, taxCents, taxable) VALUES ('GC', 'acme', '__giftcard__', 'Gift card', '', '', 1, 5000, 0, 0)`);
  await pay("GC", 50, "2025-12-15T12:00:00.000Z"); await pay("GC", -50, day("12", 18));
  is("a gift card sold online and refunded: the liability is back to nothing, Sales untouched", (await books("12")).at, dec.at);

  await lib.setQuickBooksSettings(d1, { salesAs: "invoices" });
  is("sales as invoices: the cancelled and refunded line comes out the same", (await books("06", "07")).at, { "Undeposited Funds": 6000, Sales: -6000 });
  is("…and so does the one cancelled before it shipped", (await books("01")).at, { "Undeposited Funds": 6000, Sales: -6000 });

  finished = true;
})().catch((e) => { failed++; console.error(e); }).finally(() => { if (!finished) failed++; console.log(failed ? "\nFAILED " + failed : "\nall passed"); if (failed) process.exitCode = 1; });
