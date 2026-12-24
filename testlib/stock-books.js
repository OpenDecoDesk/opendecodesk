// What the books say about stock, for the tests of inventory: every size's, transfer's and finished size's own count and
// average cost, against the value the reports and the balance sheet work out from the history.
//   const { wrong, worth } = require("./testlib/stock-books")(S);     S: testlib/budget-shop.js
//   await wrong()    [] when they agree, else a line for each difference (blanks or transfers since deleted too)
//   await hidden()   [] when the inventory report says what doesn't add up, to the cent: bought + corrected in, less cost of goods,
//                    write-offs and the change in inventory. (It may not add up: an order keeps the cost it was made with.)
//                    And when an order line's cost of goods is what its own uses cost
//   await worth()    { blanks, transfers, finished } in dollars, as the reports say
module.exports = ({ d1, db, admin }) => {
  const FAR = "2999-01-01T00:00:00.000Z", cents = (x) => Math.round(Number(x || 0) * 100);
  const values = async () => ({ blanks: await db.getInventoryValuation(d1, FAR), transfers: await db.getTransferValuation(d1, FAR), finished: await db.getFinishedGoodsValuation(d1, FAR) });
  const worth = async () => { const v = await values(); return { blanks: v.blanks.value, transfers: v.transfers.value, finished: v.finished.value }; };
  const wrong = async ({ averages = true } = {}) => {   // averages: false when things were dated back, which the average on file takes as they are entered
    // (Re-work average cost works it out again)
    const v = await values(), out = [];
    const check = (what, rows, keyOf, onFile) => {
      const have = new Map(onFile.map(r => [r.k, r]));
      for (const r of rows) {
        const own = have.get(keyOf(r));
        if (!own) { out.push(`${what} ${keyOf(r)}: ${r.qty} worth $${r.value} in the books, not on file`); continue; }
        have.delete(keyOf(r));
        if (own.q !== r.qty) out.push(`${what} ${own.k}: ${own.q} on hand, ${r.qty} in its history`);
        if (averages && r.qty > 0 && own.c !== cents(r.avgCost)) out.push(`${what} ${own.k}: ${own.c}c each on file, ${cents(r.avgCost)}c in the books`);
        if (r.qty > 0 && r.qty * cents(r.avgCost) !== cents(r.value)) out.push(`${what} ${own.k}: worth ${cents(r.value)}c, not quantity times cost`);
      }
      for (const r of have.values()) if (r.q) out.push(`${what} ${r.k}: ${r.q} on hand, none in its history`);
    };
    check("blank", v.blanks.rows, r => [r.blankId, r.color, r.size].join("|"), d1.q("SELECT blankId || '|' || color || '|' || size AS k, quantity q, purchasePriceCents c FROM blank_sizes"));
    check("transfer", v.transfers.rows, r => String(r.transferId), d1.q("SELECT CAST(id AS TEXT) AS k, quantity q, purchasePriceCents c FROM transfers"));
    check("finished", v.finished.rows, r => [r.orgId, r.productId, r.size, r.variant].join("|"), d1.q("SELECT orgId || '|' || productId || '|' || size || '|' || variant AS k, quantity q, avgCostCents c FROM ready_to_ship"));
    return out;
  };
  const hidden = async () => {
    const out = [];
    const r = (await admin({ action: "getInventoryReport", dateFrom: "2026-01-01", dateTo: "2030-12-31" }, { warm: true })).body, t = r.transfers;
    const bought = cents(r.totals.purchases) + cents(t.totals.purchases), corr = cents(r.totals.corrections) + cents(t.totals.corrections);
    const used = cents(r.totals.cogsBlanks) + cents(r.totals.cogsFinished) + cents(t.totals.cogs) + cents(r.totals.writeoffs) + cents(t.totals.writeoffs);
    const change = cents(r.rollForward.ending) - cents(r.rollForward.beginning) + cents(t.ending.value) + cents(t.notYetSold.ending) - cents(t.beginning.value) - cents(t.notYetSold.beginning);
    const off = bought + corr - used - change;
    if (off !== cents(r.rollForward.check) + cents(t.check)) out.push(`the report says ${r.rollForward.check} and ${t.check} don't add up; it is ${off}c`);
    // An order line's cost of goods is what its own uses cost.
    for (const l of d1.q(`SELECT i.id, i.cogsCents c, (SELECT COALESCE(SUM(-qtyDelta * unitCostCents), 0) FROM inventory_movements WHERE itemId = i.id AND kind = 'consume' AND voidedAt IS NULL)
      + (SELECT COALESCE(SUM(-qtyDelta * unitCostCents), 0) FROM transfer_movements WHERE itemId = i.id AND kind = 'consume' AND voidedAt IS NULL) AS n FROM order_items i WHERE i.cogsSource = 'consumed' AND COALESCE(i.fromStock, 0) = 0`)) if (l.c !== l.n) out.push(`order line ${l.id}: cost of goods ${l.c}c, its uses ${l.n}c`);
    return out;
  };
  return { wrong, worth, hidden };
};
