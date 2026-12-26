const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createD1 } = require("./testlib/d1-shim");
const { countD1 } = require("./testlib/query-count");
const { getBoardOrders, touchOrderPresence, setTrackingNumbers, approvePendingDesignVerifications } = require("./functions/_lib/db.js");

(async () => {
  const db = countD1(await createD1());
  db.execFile(fs.readFileSync("schema.sql", "utf8"));
  const sql = s => db._raw.exec(s);
  sql("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('s','s','Shop','t','t')");
  let known;
  const load = async (opts = {}) => {
    const result = await getBoardOrders(db, { poll: true, money: true, presence: { userId: 1 }, known, ...opts });
    if (result.snapshot) known = result.snapshot;
    return result;
  };
  const unchanged = async () => {
    db.resetCounts();
    const result = await load();
    assert.equal(result.unchanged, true);
    assert.equal(result.orders, undefined);
    assert.ok(db.counts.trips <= 3);
    assert.ok(!db.counts.log.some(s => /FROM orders\b|FROM order_items\b|INSERT|UPDATE|DELETE/i.test(s)));
    return result.openBy;
  };
  assert.deepEqual((await load()).orders, []);
  await unchanged();
  sql(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('A','s','Pat','','2026-01-01');
      INSERT INTO order_items(orderId,orgId,name,type,qty) VALUES('A','s','shirt','shirt',2)`);
  assert.equal((await load()).orders[0].pieces, 2);
  await unchanged();
  sql("UPDATE order_items SET qty=3");
  assert.equal((await load()).orders[0].pieces, 3);
  // A rollback restores the previous token too. A committed edit during the load
  // must invalidate the returned token, even if its SELECT already saw old data.
  sql("BEGIN; UPDATE orders SET customerName='Rolled back'; ROLLBACK;");
  await unchanged();
  const prepare = db.prepare;
  let racing = true;
  db.prepare = query => {
    const stmt = prepare(query);
    if (!query.includes("AS activeLines")) return stmt;
    const bind = stmt.bind;
    stmt.bind = (...args) => {
      const bound = bind(...args);
      const all = bound.all;
      bound.all = async () => {
        const result = await all();
        if (racing) {
          racing = false;
          sql("UPDATE orders SET customerName='New name' WHERE orderId='A'");
        }
        return result;
      };
      return bound;
    };
    return stmt;
  };
  assert.equal((await load({ known: null })).orders[0].customerName, "Pat");
  db.prepare = prepare;
  assert.equal((await load()).orders[0].customerName, "New name");
  await unchanged();
  sql("INSERT INTO order_payments(orderId,amountCents,method,kind,receivedAt) VALUES('A',100,'cash','payment','t')");
  assert.ok((await load()).orders);
  sql("UPDATE orgs SET name='Another shop'");
  assert.ok((await load()).orders);
  sql("INSERT INTO blanks(name,createdAt,updatedAt) VALUES('Sample','t','t')");
  assert.ok((await load()).orders);
  sql("INSERT OR REPLACE INTO global_settings(key,value) VALUES('features','{}')");
  assert.ok((await load()).orders);
  sql("INSERT OR REPLACE INTO global_settings(key,value) VALUES('unrelated','t')");
  await unchanged();
  const person = { orderId: "A", userId: 2, userName: "Kim", mode: "editing" };
  await touchOrderPresence(db, person);
  await touchOrderPresence(db, { ...person, userId: 1, userName: "Me" });
  const kim = { name: "Kim", mode: "editing" }, pat = { name: "Pat", mode: "editing" };
  assert.deepEqual(await unchanged(), { A: [kim] });
  const other = { ...person, userId: 3, userName: "Pat" };
  for (const latest of [other, person, other]) {
    sql("UPDATE order_presence SET at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-45 seconds')");
    await touchOrderPresence(db, latest);
    assert.deepEqual(await unchanged(), { A: latest === person ? [kim, pat] : [pat, kim] });
  }
  await touchOrderPresence(db, { ...other, mode: "none" });
  assert.deepEqual(await unchanged(), { A: [kim] });
  sql("UPDATE order_presence SET at='2025-01-01'");
  assert.deepEqual(await unchanged(), {});
  assert.equal((await setTrackingNumbers(db, ["A","missing"], "tracking")).updated, 1);
  assert.ok((await load()).orders);
  sql("INSERT INTO design_verifications(token,orgId,orderId,customerEmail,status,sentAt) VALUES('t','s','A','p@example.com','pending','t')");
  assert.equal((await load()).orders[0].verification, "pending");
  assert.equal(await approvePendingDesignVerifications(db, "A", "t"), 1);
  assert.equal((await load()).orders[0].verification, "approved");
  await unchanged();
  assert.ok((await load({ known: { ...known, until: Date.now() - 1 } })).orders);
  const prior = known;
  sql("DELETE FROM order_items");
  assert.deepEqual((await load()).orders, []);
  assert.equal(known.key, prior.key);
  assert.ok(known.gen > prior.gen);
  // A rolling window must expire earlier than the hourly reconciliation.
  const end = Date.now() + 60000;
  const closedAt = new Date(end - 86400000).toISOString();
  await db.prepare("UPDATE orders SET completedAt=? WHERE orderId='A'").bind(closedAt).run();
  assert.equal((await load({ completedDays: 1 })).snapshot.until, end);
  await db.prepare("UPDATE orders SET completedAt=NULL, voidedAt=? WHERE orderId='A'").bind(closedAt).run();
  assert.equal((await load({ cancelledDays: 1 })).snapshot.until, end);
  // Rolling deploy: the old database has no snapshot table or triggers.
  for (const t of db.q("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'board_%'")) sql("DROP TRIGGER " + t.name);
  sql("DROP TABLE board_changes; DROP TABLE board_state;");
  assert.deepEqual((await load()).orders, []);
  console.log("Board snapshots, expiry, trigger counts and pre-migration fallback: true");
})();
