// Compare identical new and returning checkout identities across the alias migration.
const { strict: assert } = require("node:assert");
const { readFileSync } = require("node:fs");
const { Miniflare } = require("miniflare");
const { splitSql } = require("./desktop/migrate");
const { findOrCreateCustomerForOrder_ } = require("./functions/_lib/db.js");

(async () => {
  const { metered } = await import("./perf/lib/hybrid-pilot.mjs");
  const mf = new Miniflare({ modules:true, script:"export default {fetch(){return new Response()}}", d1Databases:["DB"] });
  try {
    const db = await mf.getD1Database("DB");
    const run = sql => db.prepare(sql).run();
    const install = name => db.batch(splitSql(readFileSync(name,"utf8")).map(sql => db.prepare(sql)));
    await install("schema.sql");
    await run("DROP INDEX idx_customers_merged_email");
    // Two valid aliases point at different targets. A newer one points at a non-live intermediate.
    await run(`INSERT INTO customers (id,name,email,mergedIntoId,createdAt,updatedAt) VALUES
      (1,'First','first@example.com',NULL,'t','t'),(2,'Latest','latest@example.com',NULL,'t','t'),
      (3,'Duplicate','alias@example.com',1,'t','t'),(4,'Duplicate','alias@example.com',2,'t','t'),
      (5,'Intermediate','other@example.com',1,'t','t'),(6,'Duplicate','alias@example.com',5,'t','t')`);
    await run(`WITH RECURSIVE seq(i) AS (VALUES(7) UNION ALL SELECT i+1 FROM seq WHERE i<10050)
      INSERT INTO customers(id,email,createdAt,updatedAt,mergedIntoId)
      SELECT i,'c'||i||'@example.com','t','t',CASE WHEN i%10=0 THEN 1 END FROM seq`);
    async function sample() {
      const counts = {};
      async function check(key, contact, expected, findOnly=true) {
        const c = { read:0, written:0, statements:0 };
        const id = await findOrCreateCustomerForOrder_(metered(db,c), { contact, findOnly });
        assert.equal(id,expected,key);
        assert.ok(!c.incomplete);
        counts[key] = [c.read,c.written];
      }
      await check("invalid","not an email",null);
      await check("live"," Latest@Example.com ",2);
      await check("merged"," ALIAS@example.com ",2);
      await check("missing","new@example.com",null);
      await check("create","new@example.com",10051,false);
      await check("return","new@example.com",10051,false);
      return counts;
    }
    const before = await sample();
    await run("DELETE FROM customers WHERE id=10051");
    await run("UPDATE sqlite_sequence SET seq=10050 WHERE name='customers'");
    await install("migrations/0156_checkout_email_alias.sql");
    await install("migrations/0156_checkout_email_alias.sql");
    const after = await sample();
    console.log("Checkout reads/writes", { before, after });
    for (const key of ["merged","missing","create"]) {
      assert.ok(before[key][0]>=10000);
      assert.ok(after[key][0]<10);
      assert.equal(after[key][1],before[key][1]);
    }
    for (const key of ["invalid","live","return"]) assert.deepEqual(after[key],before[key]);
    await run("UPDATE customers SET email='alias@example.com',archivedAt='t' WHERE id=10051");
    assert.equal(await findOrCreateCustomerForOrder_(db,{contact:"alias@example.com"}),10051);
    await run("UPDATE customers SET mergedIntoId=1 WHERE id=10051");
    assert.equal(await findOrCreateCustomerForOrder_(db,{contact:"alias@example.com"}),1);
    assert.equal((await db.prepare("SELECT count(*) AS n FROM customers").first()).n,10051);
  } finally { await mf.dispose(); }
})().catch(e => { console.error(e); process.exitCode=1; });
