const { budgetShop } = require("./testlib/budget-shop.js");

// The QuickBooks Desktop file, month by month (repeat review 2026-12-22). A shop exports each month once, soon after it
// ends, and never again, so what each file said then has to add up to the truth later: every payment and refund in, sales
// as the tax packet counts them, and what the customer owes. Refunds recorded before their line was cancelled, orders
// made smaller after the sale, and cancelled lines nobody was refunded for all broke that. A few orders by hand, then
// many made up at random. Real database, real admin API. Invented data only.
let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log(label + ": " + !!cond); };
const cents = (x) => Math.round(Number(x) * 100), pad = (n) => String(n).padStart(2, "0");
const DAYS = [31, 28, 31, 30, 31];

(async () => {
  const S = await budgetShop({ products: 1 }), { db, d1 } = S;
  const act = async (b) => { const r = await S.admin(b, { warm: true }); if (r.status !== 200) throw new Error(b.action + " " + r.status + " " + JSON.stringify(r.body)); return r.body; };
  const at = (m, d) => `2025-${pad(m)}-${pad(d)}T18:00:00.000Z`;
  const make = async (id, placed, lines, extra = {}) => {
    await db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.test", placedAt: placed,
      shippingAddress: { name: "Pat", line1: "1 Main St", city: "Denver", state: "CO", zip: "80202" }, ...extra },
      lines.map(([price, taxable], n) => ({ productId: "", name: "Line " + (n + 1), type: "shirt", size: "L", qty: 1, unitPrice: price, taxable: taxable !== false })));
    return d1.q("SELECT id FROM order_items WHERE orderId = ? ORDER BY id", id).map(r => r.id);
  };
  const ship = (id, when) => d1._raw.exec(`UPDATE orders SET shippedAt = '${when}' WHERE orderId = '${id}'`);
  const pay = (id, amount, when, more = {}) => db.addOrderPayment(d1, id, amount, "", "", { method: "venmo", kind: amount < 0 ? "refund" : "payment", receivedAt: when, ...more });
  const discount = async (id, amount, when) => { await db.setOrderDiscount(d1, id, amount, "Later"); await db.insertAuditLog(d1, { orgId: "club", orderId: id, action: "order.discount_set", detail: {} });
    d1._raw.exec(`UPDATE audit_log SET createdAt = '${when}' WHERE id = (SELECT MAX(id) FROM audit_log)`); };
  const files = async (from, to, format = "desktop") => (await act({ action: "getQuickBooksExport", dateFrom: from, dateTo: to, format, parts: ["sales", "payments"] })).files;
  const read = (list) => {
    const books = {}; let cols = null;
    for (const f of list) for (const ln of f.text.split("\r\n")) {
      const c = ln.split("\t");
      if (c[0] === "!TRNS") cols = c;
      else if (c[0] === "TRNS" || c[0] === "SPL") { const a = c[cols.indexOf("ACCNT")]; books[a] = (books[a] || 0) + cents(c[cols.indexOf("AMOUNT")]); }
    }
    for (const k of Object.keys(books)) if (!books[k]) delete books[k];
    return books;
  };
  const month = async (m) => read(await files(`2025-${pad(m)}-01`, `2025-${pad(m)}-${DAYS[m - 1]}`));
  const sum = (list) => { const t = {}; for (const b of list) for (const [k, v] of Object.entries(b)) t[k] = (t[k] || 0) + v; for (const k of Object.keys(t)) if (!t[k]) delete t[k]; return t; };
  const same = (a, b) => { const s = (o) => JSON.stringify(Object.entries(o).sort()); return s(a) === s(b); };
  const is = (label, got, want) => { const good = same(got, want); ok(label, good); if (!good) console.log("   got " + JSON.stringify(got)); };
  const wipe = () => d1._raw.exec("DELETE FROM order_payments; DELETE FROM order_items; DELETE FROM audit_log; DELETE FROM orders;");
  const tax = (rate, mode) => db.setSalesTaxSettings(d1, { rateBps: rate, jurisdiction: "CO", taxMode: mode });
  const UF = "Undeposited Funds", AR = "Accounts Receivable", SALES = "Sales";
  await tax(0, "exclusive");

  console.log("=== The refund first, the line cancelled later ===");
  let ids = await make("A", at(3, 5), [[60], [40]]); await pay("A", 100, at(3, 5)); ship("A", at(3, 6));
  await pay("A", -40, at(3, 10)); let march = await month(3);
  is("a refund with nothing cancelled comes off sales", march, { [UF]: 6000, [SALES]: -6000 });
  await db.cancelLineItemWithReason(d1, ids[1], "changed mind", at(4, 2));
  is("the line cancelled in April: nothing more comes off, and nobody owes anything", sum([march, await month(4)]), { [UF]: 6000, [SALES]: -6000 });
  is("…March exported again says what it said", await month(3), march);
  is("…and so does one file for both", read(await files("2025-03-01", "2025-04-30")), { [UF]: 6000, [SALES]: -6000 });
  wipe();

  console.log("\n=== Cancelled, and not refunded (yet) ===");
  ids = await make("B", at(3, 5), [[60], [40]]); await pay("B", 100, at(3, 5)); ship("B", at(3, 6)); march = await month(3);
  await db.cancelLineItemWithReason(d1, ids[1], "changed mind", at(4, 2)); const april = await month(4);
  is("the money is still there, as the customer's credit", sum([march, april]), { [UF]: 10000, [SALES]: -6000, [AR]: -4000 });
  await pay("B", -25, at(5, 9));
  is("…$25 of it given back in May", sum([march, april, await month(5)]), { [UF]: 7500, [SALES]: -6000, [AR]: -1500 });
  {
    const list = await files("2025-04-01", "2025-05-31", "online"), credits = list.find(f => /odd-qbo-credits-/.test(f.filename)), bank = list.find(f => /odd-qbo-payments-/.test(f.filename));
    ok("Online: the credit is in a file of its own, as a journal entry that balances", !!credits && /^JournalNo,JournalDate,AccountName,Debits,Credits,Description,Name/.test(credits.text) &&
      /C-B-20250402,04\/02\/2025,Sales,40\.00,,Cancelled - order B - Line 2,Pat Example/.test(credits.text) && /,Accounts Receivable,,40\.00,/.test(credits.text));
    ok("…and the refund's bank line says to put it to that credit", !!bank && /Refund - order B - put to Accounts Receivable/.test(bank.text));
  }
  wipe();

  console.log("\n=== Made smaller after the sale ===");
  await make("C", at(3, 5), [[100]]); await pay("C", 100, at(3, 5)); ship("C", at(3, 6)); march = await month(3);
  await discount("C", 10, at(4, 3)); await pay("C", -10, at(4, 4));
  is("$10 off in April and $10 given back: $90 in the end", sum([march, await month(4)]), { [UF]: 9000, [SALES]: -10000, "Discounts Given": 1000 });
  await make("D", at(3, 5), [[50]]); await pay("D", 50, at(3, 5)); await pay("D", 50, at(3, 5)); ship("D", at(3, 6));
  await pay("D", -50, at(4, 4));
  is("a bill paid twice, no edit: the second payment waits as the customer's credit", read(await files("2025-03-06", "2025-03-06")), { [UF]: 20000, [SALES]: -15000, [AR]: -5000 });
  is("…and goes out of it again", read(await files("2025-03-01", "2025-04-30")), { [UF]: 14000, [SALES]: -15000, "Discounts Given": 1000 });
  wipe();

  console.log("\n=== Many orders at random, each month exported once at its end ===");
  let seed = 20251222; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648, pick = (n) => Math.floor(rnd() * n);
  const bad = [], kinds = {};
  for (let run = 0; run < 24; run++) {
    const [rate, mode] = [[0, "exclusive"], [725, "exclusive"], [600, "inclusive"]][run % 3]; await tax(rate, mode);
    const events = [];
    for (let k = 0; k < 5; k++) {
      const id = `R${run}-${k}`, lines = Array.from({ length: 2 + pick(3) }, () => [5 + pick(9000) / 100, pick(5) > 0]), shippingCost = pick(3) ? 0 : 7.35;
      const sold = 20 + pick(40), day = (d) => { let m = 1; while (d > DAYS[m - 1]) d -= DAYS[m++ - 1]; return [m, d]; };
      const lineIds = []; let paidInFull = false;
      const owed = async () => { const o = await db.getOrderById(d1, id); return cents(o.effectiveTotal); };
      events.push([1 + pick(10), async (t) => { lineIds.push(...await make(id, t, lines, shippingCost ? { shippingCost } : {})); }]);
      const how = pick(4);   // paid up front, a deposit, nothing, paid twice
      if (how !== 2) events.push([12 + pick(6), async (t) => { const c = await owed(); await pay(id, (how === 1 ? Math.round(c / 2) : c) / 100, t); if (how === 3) await pay(id, c / 100, t); paidInFull = how === 0; }]);
      events.push([sold, async (t) => ship(id, t)]);
      const refundFirst = pick(2), what = pick(5), later = sold + 1 + pick(35); kinds[what] = (kinds[what] || 0) + 1;
      const back = async (c, t, more) => { const have = d1.q("SELECT COALESCE(SUM(amountCents), 0) AS n FROM order_payments WHERE orderId = ?", id)[0].n; c = Math.min(c, have); if (c > 0) await pay(id, -c / 100, t, more); };
      if (what === 0) {   // a line cancelled, its money given back before or after
        const cancel = async (t) => { await db.cancelLineItemWithReason(d1, lineIds[0], "changed mind", t); }, price = cents(lines[0][0]);
        events.push([later, refundFirst ? (t) => back(price, t) : cancel], [later + 3 + pick(25), refundFirst ? cancel : (t) => back(price, t)]);
      } else if (what === 1) events.push([later, (t) => back(1 + pick(1500), t)], [later + 5, async (t) => { await db.cancelLineItemWithReason(d1, lineIds[1], "changed mind", t); }], [later + 9, (t) => back(cents(lines[1][0]), t)]);
      else if (what === 2) events.push([later, async (t) => { if (!paidInFull) return; const was = await owed(); await discount(id, 3, t); await back(was - await owed(), t); }]);
      else if (what === 3) for (const n of lines.keys()) events.push([later + n * 4, async (t) => { await db.cancelLineItemWithReason(d1, lineIds[n], "changed mind", t); }], [later + n * 4 + 1, (t) => back(cents(lines[n][0]), t)]);
      if (how === 1 || how === 2) events.push([sold + 10 + pick(30), async (t) => { const o = await db.getOrderById(d1, id); if (Number(o.balanceDue) > 0) await pay(id, Number(o.balanceDue), t); }]);
      for (const e of events) if (!e[2]) e[2] = day(Math.min(e[0], 150));
    }
    events.sort((a, b) => a[0] - b[0]);
    const exported = [];
    for (let m = 1; m <= 5; m++) { for (const e of events) if (e[2][0] === m) await e[1](at(...e[2])); exported.push(await month(m)); }
    const all = read(await files("2025-01-01", "2025-05-31")), inBank = d1.q("SELECT COALESCE(SUM(amountCents), 0) AS n FROM order_payments")[0].n;
    const rev = (await act({ action: "getRevenueReport", dateFrom: "2025-01-01", dateTo: "2025-05-31" })).total, tx = (await act({ action: "getSalesTaxReport", dateFrom: "2025-01-01", dateTo: "2025-05-31" })).totals;
    const income = -(all[SALES] || 0) - (all["Shipping Income"] || 0) - (all["Discounts Given"] || 0), owes = d1.q("SELECT orderId FROM orders").map(r => r.orderId);
    let due = 0; for (const id of owes) due += Math.max(0, cents((await db.getOrderById(d1, id)).balanceDue || 0));
    const wrong = [!same(sum(exported), all) && "months " + JSON.stringify(sum(exported)) + " one file " + JSON.stringify(all), (all[UF] || 0) !== inBank && `cash ${all[UF]} is ${inBank}`,
      income !== cents(rev.grossReceipts) - cents(tx.returned) && `income ${income} packet ${cents(rev.grossReceipts) - cents(tx.returned)}`,
      -(all["Sales Tax Payable"] || 0) !== cents(tx.netTaxDue) && `tax ${-(all["Sales Tax Payable"] || 0)} report ${cents(tx.netTaxDue)}`].filter(Boolean);
    if (wrong.length) bad.push(`run ${run} (${rate} ${mode}): ` + wrong.join("; "));
    wipe();
  }
  ok("120 orders of every kind were tried", Object.keys(kinds).length === 5);
  ok("the five files, as exported at the time, add up to one file for all of it; the cash is the cash; income and tax are what the tax packet says", !bad.length);
  bad.slice(0, 6).forEach(b => console.log("   " + b));
  console.log(failed ? `\n${failed} FAILED` : "\nAll passed");
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
