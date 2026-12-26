// node perf/board-reads.js [path to another checkout] — local D1 only.
// Use the same driver and data for each revision. Count every statement in a batch,
// including authentication and waitUntil work. No user database or deployment needed.
const assert = require("node:assert/strict");
const path = require("node:path");
const { Miniflare } = require("miniflare");
const root = path.resolve(process.argv.slice(2).find(arg => arg !== "--shift") || path.join(__dirname, ".."));
const { migrate, readSources } = require(path.join(root, "desktop/migrate.js"));
const { seedSession } = require(path.join(root, "testlib/platform-db.js"));
const { countD1, startWorker } = require(path.join(root, "testlib/query-count.js"));

function meter(db) {
  let reads = 0, writes = 0;
  const record = r => {
    assert.ok(Number.isFinite(r.meta.rows_read));
    reads += r.meta.rows_read;
    writes += r.meta.rows_written;
    return r;
  };
  const wrap = (st, sql, params) => ({
    _sql: sql, _params: params,
    bind: (...args) => wrap(st.bind(...args), sql, args),
    all: async () => record(await st.all()),
    run: async () => record(await st.run()),
    async first(col) {
      const row = record(await st.all()).results[0];
      return row ? (col ? row[col] : row) : null;
    },
  });
  return {
    prepare: sql => wrap(db.prepare(sql), sql, []),
    async batch(list) {
      const out = await db.batch(list.map(s => db.prepare(s._sql).bind(...s._params)));
      return out.map(record);
    },
    reset() { reads = writes = 0; },
    totals: () => ({ reads, writes }),
  };
}

async function measure(db) {
  await migrate(db, readSources(root));
  const run = sql => db.prepare(sql).run();
  const seq = n => `WITH RECURSIVE s(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM s WHERE n<${n}) `;
  await run("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Example','t','t')");
  await run(seq(1000) + "INSERT INTO customers(id,name,createdAt,updatedAt) SELECT n,printf('Name%04d',n),'t','t' FROM s");
  const token = "sess_" + "a".repeat(48);
  await seedSession(db, token, new Date(Date.now() + 86400000).toISOString());
  const worker = await startWorker(), watched = meter(db);
  const env = { DB: countD1(watched), ROOT_DOMAIN: "example.com", PROXY_ADMIN_PASSPHRASE: "local-test-only" };
  async function ask(body) {
    watched.reset();
    const result = await worker.send(env, "https://admin.example.com/api/orders", {
      body, headers: { Cookie: "__Host-odd_admin=" + token },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body).slice(0, 200));
    return { ...watched.totals(), body: result.body };
  }
  const board = { action: "getBoardOrders", viewId: "all-steps", closedDays: 14, poll: true };
  for (const n of [50, 100, 360]) {
    await run(seq(n + 5000) + `INSERT OR IGNORE INTO orders(orderId,orgId,customerName,contact,placedAt,completedAt,customerId,paid)
      SELECT 'o'||n,'shop','Example','',datetime('2025-01-01','+'||n||' minutes'),
        CASE WHEN n<=5000 THEN '2025-02-01' END,1+((n-1)%1000),1 FROM s`);
    await run(`INSERT INTO order_items(orderId,orgId,name,type,qty) SELECT orderId,'shop','shirt','shirt',1
      FROM orders WHERE orderId NOT IN (SELECT orderId FROM order_items)`);
    for (let lines = 1; lines <= 4; lines++) {
      if (lines > 1) await run("INSERT INTO order_items(orderId,orgId,name,type,qty) SELECT orderId,'shop','extra','shirt',1 FROM orders WHERE completedAt IS NULL");
      const full = await ask(board);
      assert.equal(full.body.orders.length, n);
      const poll = await ask({ ...board, known: full.body.snapshot });
      if (full.body.snapshot) assert.equal(poll.body.unchanged, true);
      else assert.equal(poll.body.orders.length, n);
      const change = await run("UPDATE orders SET customerName=customerName||'!' WHERE orderId='o5001'");
      const edit = await ask({ ...board, known: full.body.snapshot });
      const name = r => r.body.orders.find(o => o.orderId === "o5001").customerName;
      assert.equal(name(edit), name(full) + "!");
      // What the page asks for (`delta`): only the changed order's card, on a version that has it.
      await run("UPDATE orders SET customerName=customerName||'!' WHERE orderId='o5001'");
      const part = await ask({ ...board, known: edit.body.snapshot, delta: true });
      assert.equal(name(part), name(edit) + "!");
      console.log(JSON.stringify({ n, lines, full: full.reads, changedOnly: part.reads, cards: part.body.orders.length, poll: poll.reads, pollWrites: poll.writes,
        afterEdit: edit.reads, fullWrites: full.writes, updateWrites: change.meta.rows_written, refreshWrites: edit.writes }));
      if (n === 360 && lines === 4 && process.argv.includes("--shift"))
        await shift(ask, board);
    }
    await run("DELETE FROM order_items WHERE name='extra'");
  }
  for (const inactive of [false, true]) {
    if (inactive) await run(seq(50) + "INSERT INTO customers(name,createdAt,updatedAt) SELECT printf('First%04d',n),'t','t' FROM s");
    for (const limit of [50, 9]) {
      const r = await ask({ action: "listCustomers", limit, q: limit === 9 ? (inactive ? "first" : "name") : "" });
      assert.equal(r.body.customers.length, limit);
      assert.equal(r.body.customers[0].orderCount === 0, inactive);
      console.log(JSON.stringify({ inactive, limit, reads: r.reads, writes: r.writes }));
    }
  }
}

// Advance the Worker clock only, leaving real D1 statements and row accounting intact.
// 320 events in [08:00,16:00), including the initial load and hourly reconciliations.
async function shift(ask, board) {
  const Clock = Date;
  let now = new Clock().setUTCHours(8, 0, 0, 0);
  globalThis.Date = class extends Clock {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  try {
    let known, reads = 0, writes = 0, full = 0;
    for (let i = 0; i < 320; i++, now += 90000) {
      const r = await ask({ ...board, known });
      if (!r.body.unchanged) {
        assert.equal(r.body.orders.length, 360);
        known = r.body.snapshot;
        full++;
      }
      reads += r.reads;
      writes += r.writes;
    }
    console.log(JSON.stringify({ shift: 320, full, reads, writes }));
  } finally { globalThis.Date = Clock; }
}

const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('ok')}}", d1Databases: ["DB"] });
mf.getD1Database("DB").then(measure).finally(() => mf.dispose());
