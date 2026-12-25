const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createD1 } = require("./testlib/d1-shim");
const { listCustomers } = require("./functions/_lib/db.js");

(async () => {
  const db = await createD1();
  db.execFile(fs.readFileSync("schema.sql", "utf8"));
  db.execFile(`
    DROP INDEX idx_orders_customer_history;
    INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES ('s','s','Shop','t','t');
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<101)
    INSERT INTO customers(name,createdAt,updatedAt) SELECT printf('Pat %03d',n),'t','t' FROM seq;
    UPDATE customers SET archivedAt='t' WHERE id=3;
    UPDATE customers SET mergedIntoId=1 WHERE id=4;
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,customerId,isTest,voidedAt) VALUES
      ('a','s','Pat','','2026-01-01',1,0,NULL), ('b','s','Pat','','2026-01-02',1,0,NULL),
      ('c','s','Pat','','2026-01-03',1,1,NULL), ('d','s','Pat','','2026-01-04',1,0,'t'),
      ('e','s','Pat','','2026-01-05',NULL,0,NULL), ('f','s','Pat','','2026-01-06',3,0,NULL);
  `);
  const cases = [{}, { limit: 9, q: "pat" }, { includeArchived: true }, { offset: 50 }, { q: "missing" }];
  const read = () => Promise.all(cases.map(opts => listCustomers(db, opts)));
  const before = await read();
  assert.equal(before[0].customers[0].orderCount, 2);
  assert.equal(before[0].customers[0].lastOrderAt, "2026-01-02");
  assert.equal(before[0].customers[1].orderCount, 0);
  db.execFile(fs.readFileSync("migrations/0139_customer_history.sql", "utf8"));
  const prepare = db.prepare;
  let checks = 0;
  db.prepare = sql => {
    if (sql.includes("AS lastOrderAt")) {
      const { bind } = prepare(sql);
      return { bind(...args) {
        const plan = db.q("EXPLAIN QUERY PLAN " + sql, ...args);
        assert.equal(plan.filter(r => /SEARCH o USING COVERING INDEX idx_orders_customer_history/.test(r.detail)).length, 2);
        checks++;
        return bind(...args);
      } };
    }
    return prepare(sql);
  };
  assert.deepEqual(await read(), before);
  assert.equal(checks, cases.length);
  console.log("Customer list and picker retain results and use two covering index lookups: true");
})();
