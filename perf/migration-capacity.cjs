// Node 22+, from an OpenDecoDesk checkout with dependencies installed.
// node --no-warnings perf/migration-capacity.cjs
// Local, disposable Miniflare D1, no deployment or real credentials.
// One customer, one completed order, one line, one card payment per unit.
// Reads and writes are local engine counters, not Cloudflare billing records.
// Run the same script in the base checkout to measure the former order seed.

const local = require('node:module').createRequire(process.cwd() + '/package.json');
const { pathToFileURL } = require('node:url');
const { Miniflare } = local('miniflare');
const { migrate, readSources } = local('./desktop/migrate');
const { exchange, seedOrderPacks } = local('./functions/_lib/exchange.js');
const assert = require('node:assert/strict');
const { webReadiness } = local('./functions/_lib/hybridReadiness');
const { migrationPage } = local('./functions/_lib/exchangeMigration');

async function measure(db) {
  const { metered } = await import(pathToFileURL(process.cwd() + '/perf/lib/hybrid-pilot.mjs'));
  await migrate(db, readSources(process.cwd()));
  const desktop = await mf.getD1Database('DESKTOP');
  await migrate(desktop, readSources(process.cwd()));
  const {request,code} = await exchange({DB:desktop,EDITION:"desktop"},{op:"pair",confirm:true},"Owner");
  const run = sql => db.prepare(sql).run();
  await run("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Example','t','t')");
  const seq = n => 'WITH RECURSIVE s(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM s WHERE n<' + n + ') ';
  for (const n of [1000, 10000, 50000, 100000]) {
    await run(seq(n) + `INSERT OR IGNORE INTO customers(id,name,createdAt,updatedAt)
      SELECT n,printf('Client%06d',n),'t','t' FROM s`);
    await run(seq(n) + `INSERT OR IGNORE INTO orders(orderId,orgId,customerName,contact,placedAt,
      completedAt,customerId,paid,totalCents,subtotalCents)
      SELECT printf('ORDE-LS-%020d',n),'shop','Example','',datetime('2025-01-01','+'||n||' minutes'),
        '2025-12-31',n,1,100,100 FROM s`);
    await run(`INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
      SELECT orderId,orgId,'shirt','shirt',1,100,100 FROM orders WHERE orderId NOT IN
      (SELECT orderId FROM order_items)`);
    const loaded = await run(`INSERT INTO order_payments(orderId,amountCents,method,receivedAt,externalRef)
      SELECT orderId,100,'card',placedAt,'pi_'||orderId FROM orders WHERE orderId NOT IN
      (SELECT orderId FROM order_payments)`);
    console.log(JSON.stringify({ n, databaseBytes: loaded.meta.size_after }));
    const operations = {
      free: async d => {
        try { return await webReadiness({DB:d}); }
        catch(e) {
          if(!e.exchange || !e.message.includes("safety budget")) throw e;
          return "stopped";
        }
      },
      ready: d => webReadiness({ DB: d, HYBRID_MIGRATION_PLAN:"paid" }),
      manifest: d => migrationPage(d, k => k === 'manifest' ? ['1'] : [], '[]'),
    };
    for (const [name, fn] of Object.entries(operations)) {
      const cost = { read: 0, written: 0, statements: 0 };
      const start = Date.now();
      const result = await fn(metered(db, cost));
      if(name==="free" && seedOrderPacks) assert.equal(result==="stopped",n>=10000);
      if(name==="ready" || (name==="free" && result!=="stopped")) {
        assert.equal(result.totals.orders,n);
        assert.equal(result.totals.salesCents,n*100);
        assert.equal(result.totals.paymentsCents,n*100);
        assert.equal(result.totals.outstandingCents,0);
      }
      if(name==="manifest") assert.equal(result.audit.ids.length,n);
      const ms = Date.now() - start;
      if (cost.incomplete) throw new Error('Incomplete statement counters');
      console.log(JSON.stringify({ n, name, ...cost, ms, jsonBytes: Buffer.byteLength(JSON.stringify(result)) }));
    }
    // Meter the whole stage call, including all indexes and metadata. Use
    // the explicit operator override only for sizes rejected by default.
    const cost = { read: 0, written: 0, statements: 0 };
    const env = { DB:metered(db,cost), EDITION:"web", HYBRID_MIGRATION_PLAN:n>=10000?"paid":undefined };
    const stage = await exchange(env,{op:"stage",request,code,confirm:true,followUp:true},"Owner");
    assert.ok(stage.staged && !cost.incomplete);
    console.log(JSON.stringify({n,name:"stage",...cost}));
    await exchange({DB:db,EDITION:"web"},{op:"cancelStage",confirm:true},"Owner");
    const {meta} = seedOrderPacks ? await seedOrderPacks(db).run() :
      await run("INSERT INTO exchange_feed(kind,ref) SELECT 'order',orderId FROM orders WHERE isTest=0");
    console.log(JSON.stringify({ n, name:"order seed", read:meta.rows_read, written:meta.rows_written }));
    if(seedOrderPacks) {
      assert.ok(meta.rows_written<=Math.ceil(n/64)*2+1);
      assert.equal((await db.prepare("SELECT SUM(json_array_length(ref)) n FROM exchange_feed").first()).n,n);
    }
    await run("DELETE FROM exchange_feed");
  }
}
const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('ok')}}", d1Databases: ['DB','DESKTOP'] });
mf.getD1Database('DB').then(measure).catch(e => {
  console.error(e);
  process.exitCode = 1;
}).finally(() => mf.dispose());
