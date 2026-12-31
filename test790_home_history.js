// Exercise the hourly path against the same database's uncached financial reports.
const assert = require("node:assert/strict");
const V = require("./testlib/varied-orders");
const api = require("./functions/_lib/db.js");
(async () => {
  const d = await V.migrated(), raw = sql => d._raw.exec(sql);
  const marker = () => d.q("SELECT token FROM home_history_marker WHERE id=1")[0]?.token;
  const cache = () => JSON.parse(d.q("SELECT value FROM global_settings WHERE key='dashboardCache'")[0].value);
  const blocks = ["totals", "inout", "pies"];
  let now = Date.parse("2026-12-20T10:00:00Z"), today = "2026-12-20";
  const compare = async (extra = {}) => {
    now += api.DASHBOARD_TTL_MS;
    const got = await api.getDashboard(d, { today, blocks, now, ...extra });
    const args = { yearFrom: today.slice(0,4) + "-01-01", monthFrom: today.slice(0,7) + "-01", to: today };
    const expected = await api.getDashboardMoney(d, args);
    assert.deepEqual(got.year, expected.year);
    assert.deepEqual(got.month, expected.month);
    assert.deepEqual(got.inOut, await api.getMoneyInOutByMonth(d, args));
    return got;
  };
  await V.seedVaried(d,{orders:75});
  await api.setLocaleSettings(d,{timeZone:"America/New_York"});
  raw(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,manufacturedAt,completedAt)
       VALUES ('prior','north','Example','','2026-11-14T00:00:00.000Z','2026-11-30T00:00:00.000Z','2026-12-01T04:59:59.999Z'),
              ('current','north','Example','','2026-12-01T05:00:00.000Z','2026-12-03T00:00:00.000Z','2026-12-04T00:00:00.000Z');
       INSERT INTO order_items(orderId,orgId,productId,name,type,qty,unitPriceCents,lineTotalCents,taxCents)
       SELECT orderId,'north','test-blank','Hat','hat',1,10700,10700,700 FROM orders WHERE orderId IN ('prior','current');
       INSERT INTO order_payments(orderId,receivedAt,amountCents,feeCents,kind)
       VALUES ('prior','2026-12-01T04:59:59.999Z',10700,15,'payment'),('prior','2026-12-01T05:00:00.000Z',-199,0,'refund'),
              ('current','2026-12-10T20:00:00.000Z',5350,0,'payment');`);
  const first = await compare();
  assert.equal(cache().history.cutoff,"2026-12-01T05:00:00.000Z");
  assert.equal(Object.keys(cache().history.cash).length,11);
  const tok = marker();
  const warm = await api.getDashboard(d,{today,blocks,now:now+1});
  assert.equal(warm.cached,true);
  assert.equal(warm.history,undefined);
  const watched = V.watch(d);
  const again = await api.getDashboard(watched,{today,blocks,now:now+api.DASHBOARD_TTL_MS});
  now += api.DASHBOARD_TTL_MS;
  assert.deepEqual(again.year,first.year);
  const amounts = watched.log.filter(x=>/FROM order_payments p (?:CROSS )?JOIN orders o/.test(x.sql));
  assert.ok(amounts.length >= 2);
  assert.ok(amounts.every(x=>x.params[0] === cache().history.cutoff));
  raw("UPDATE order_payments SET amountCents=1000 WHERE orderId='current'");
  assert.equal(marker(),tok);
  await compare();
  const historical = async sql => {
    assert.ok(marker());
    raw(sql);
    assert.equal(marker(),undefined,sql);
    return compare();
  };
  const product = await historical("INSERT INTO products(orgId,productId,name,type,createdAt,updatedAt,noBlankNeeded) VALUES('north','test-blank','Hat','hat','t','t',1)");
  assert.equal(product.year.missingCost,first.year.missingCost-2);
  const changed = await historical("UPDATE products SET noBlankNeeded=0 WHERE productId='test-blank'");
  assert.equal(changed.year.missingCost,first.year.missingCost);
  await historical("DELETE FROM products WHERE productId='test-blank'");
  await historical("UPDATE order_items SET taxCents=600, cogsSource='estimate', cogsCents=321 WHERE orderId='prior'");
  await historical("UPDATE order_items SET productId='__giftcard__' WHERE orderId='prior'");
  await historical("UPDATE order_items SET productId='test-blank' WHERE orderId='prior'");
  await historical("UPDATE order_payments SET giftCardId=8 WHERE orderId='prior' AND kind='payment'");
  await historical("UPDATE order_payments SET giftCardId=NULL,feeCents=74 WHERE orderId='prior' AND kind='payment'");
  await historical("UPDATE order_payments SET receivedAt='2026-12-04T05:00:00.000Z' WHERE orderId='prior'");
  await historical("UPDATE order_payments SET receivedAt='2026-11-25T05:00:00.000Z' WHERE orderId='current'");
  await historical("UPDATE order_items SET taxCents=500 WHERE orderId='current'");
  await historical("DELETE FROM order_payments WHERE orderId='current'");
  await historical("UPDATE orders SET completedAt='2026-12-10T00:00:00.000Z' WHERE orderId='prior'");
  await historical("UPDATE orders SET shippedAt='2026-10-10T00:00:00.000Z' WHERE orderId='prior'");
  await historical("INSERT INTO inventory_movements(blankId,qtyDelta,unitCostCents,kind,orderId,occurredAt,createdAt) VALUES(1,-1,100,'consume','prior','2026-12-01T13:00:00.000Z','t')");
  await historical("INSERT INTO transfer_movements(transferId,qtyDelta,unitCostCents,kind,occurredAt,createdAt) VALUES(1,-1,100,'writeoff','2026-11-12T13:00:00.000Z','t')");
  await historical("INSERT INTO finished_goods_movements(orgId,productId,qtyDelta,unitCostCents,kind,orderId,occurredAt,createdAt) VALUES('north','p0',-1,300,'sell','prior','2026-12-08T01:00:00.000Z','t')");
  await historical("UPDATE orders SET voidedAt='t' WHERE orderId='prior'");
  const beforeExpense = marker();
  raw("INSERT INTO expenses(expenseDate,description,amountCents,createdAt,updatedAt,categoryId) SELECT '2026-05-02','Example',999,'t','t',id FROM expense_categories WHERE systemKey='sales_tax_paid'");
  assert.equal(marker(),beforeExpense);
  const exp = await compare();
  assert.equal(exp.year.taxPaid,9.99);
  // Old cache publication after a concurrent historical change cannot revive its marker.
  const previous = cache();
  await historical("UPDATE orders SET voidedAt=NULL WHERE orderId='prior'");
  d._raw.run("UPDATE global_settings SET value=? WHERE key='dashboardCache'",[JSON.stringify(previous)]);
  await compare();
  // Legacy ISO dates may omit milliseconds. The last second must belong
  // to exactly one interval in both the sales and cost totals.
  for (const [timeZone, last, boundary] of [
    ["America/New_York","2026-12-01T04:59:59","2026-12-01T05:00:00.000Z"],
    ["UTC","2026-11-30T23:59:59","2026-12-01T00:00:00.000Z"],
  ]) {
    await api.setLocaleSettings(d,{timeZone});
    for (const saleDate of ["shipped","placed"]) {
      await api.setAccountingSettings(d,{saleDate});
      for (const stamp of [last+"Z",last+".9Z",last+".999Z",boundary]) {
        d._raw.run("UPDATE orders SET placedAt=?,shippedAt=?,voidedAt=NULL WHERE orderId='prior'",[stamp,stamp]);
        d._raw.run("UPDATE transfer_movements SET occurredAt=? WHERE transferId=1 AND kind='writeoff'",[stamp]);
        await compare({fresh:true});
        await compare();
      }
    }
  }
  await api.setLocaleSettings(d,{timeZone:"Asia/Kolkata"});
  await compare();
  await api.setAccountingSettings(d,{saleDate:"placed"});
  await compare();
  await compare({fresh:true});
  today = "2027-01-02";
  await compare();
  assert.ok(!cache().history);
  const old = await V.migrated("0154");
  const fallback = await api.getDashboard(old,{today:"2026-12-15",blocks});
  assert.equal(fallback.year.orders,0);
  console.log("Home history reuse, month boundaries, invalidation, accounting parity and compatibility passed");
})().catch(e=>{console.error(e);process.exitCode=1;});
