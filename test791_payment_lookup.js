// Compare identical workloads by giving an optional baseline checkout as the argument.
// The normal run asserts a bounded row budget as well as the ledger outcomes.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Miniflare } = require("miniflare");
const root = path.resolve(process.argv[2] || __dirname);
const { splitSql } = require(path.join(root, "desktop/migrate"));
const { refreshPaidStatus, paidRefreshStmt_, setPaymentDate, settleOrderBalanceOnce } = require(path.join(root, "functions/_lib/db.js"));

(async () => {
  const { metered } = await import("./perf/lib/hybrid-pilot.mjs");
  const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response()}}", d1Databases: ["DB"] });
  try {
    const db = await mf.getD1Database("DB");
    await db.batch(splitSql(fs.readFileSync(path.join(root, "schema.sql"), "utf8")).map(q => db.prepare(q)));
    const run = q => db.prepare(q).run();
    const paidAt = () => db.prepare("SELECT paidAt FROM orders WHERE orderId='target'").first("paidAt");
    async function measure(label, fn) {
      const stats = { read: 0, written: 0, statements: 0 };
      const result = await fn(metered(db, stats));
      console.log(label, stats);
      assert.ok(!stats.incomplete);
      if (!process.argv[2]) assert.ok(stats.read < 500, label + ": too many reads");
      return result;
    }
    await run("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Demo','t','t')");
    await run(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,subtotalCents,totalCents)
               VALUES('target','shop','Example','','2024-01-01',1000,1000), ('other','shop','Demo','','2025-01-01',1000,1000)`);
    await run("INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('target','shop','Hat','hat',1,1000,1000)");
    // Nothing paid yet on the target, with many more recent payments elsewhere.
    await run(`WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM s WHERE i<10000)
               INSERT INTO order_payments(orderId,amountCents,receivedAt) SELECT 'other',100,datetime('2025-01-01','+'||i||' minutes') FROM s`);
    const empty = await measure("No payments", d => refreshPaidStatus(d, "target"));
    assert.equal(empty.paid, false);
    assert.equal(await paidAt(), null);
    assert.equal(await refreshPaidStatus(db, "missing"), null);
    const first = "2024-01-02T00:00:00.000Z", second = "2024-01-03T00:00:00.000Z";
    await run(`INSERT INTO order_payments(orderId,amountCents,receivedAt,kind,voidedAt) VALUES
      ('target',600,'${second}','payment',NULL), ('target',400,'${first}','payment',NULL),
      ('target',300,'2024-02-01','payment','t'), ('target',-10,'2024-02-02','refund',NULL),
      ('target',-5,'2024-02-03','dispute',NULL)`);
    const settled = await measure("Old payment", d => refreshPaidStatus(d, "target"));
    assert.equal(settled.paid, true);
    assert.equal(settled.receivedCents, 1000);
    assert.equal(await paidAt(), second);
    await run("UPDATE orders SET paid=0,paidAt=NULL WHERE orderId='target'");
    await measure("Atomic ledger refresh", async d => (await paidRefreshStmt_(d, "target")).run());
    assert.equal(await paidAt(), second);
    const id = await db.prepare("SELECT id FROM order_payments WHERE orderId='target' AND amountCents=600").first("id");
    await measure("Correct date", d => setPaymentDate(d, id, "2024-01-01T12:00:00.000Z"));
    assert.equal(await paidAt(), first);
    await run("UPDATE order_payments SET voidedAt='t' WHERE orderId='target' AND amountCents=600");
    const partial = await measure("Voided payment", d => refreshPaidStatus(d, "target"));
    assert.equal(partial.paid, false);
    assert.equal(await paidAt(), null);
    const mark = d => settleOrderBalanceOnce(d, "target", "Manual", second);
    assert.equal((await measure("Settle remaining balance", mark)).recorded, 6);
    assert.equal(await paidAt(), second);
    assert.equal((await measure("Repeat settlement", mark)).recorded, 0);
  } finally { await mf.dispose(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
