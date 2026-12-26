// node perf/orphan-reads.js — local D1 and a synthetic image listing, no real bucket.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Miniflare } = require("miniflare");
const read = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const scan = new Function(read("functions/_lib/orphanImages.js").replace(/export /g, "") + "\nreturn scanOrphanImages;")();

async function measure(db) {
  const schema = read("migrations/0106_orphan_scan_transfer_item_index.sql").replace(/^--.*$/gm, "").split("CREATE INDEX")[0];
  for (const sql of schema.split(";").filter(s => s.trim())) await db.prepare(sql).run();
  await db.prepare("CREATE TABLE pictures (note TEXT, image TEXT)").run();
  const env = { IMAGES: { list: async () => ({ objects: [
    { key: "uploads/1.jpg" }, { key: "uploads/free.jpg" }, { key: "uploads/new.jpg", uploaded: new Date() },
  ] }) } };
  for (const spacing of [100, 1]) {
    await db.prepare("DELETE FROM pictures").run();
    await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<91250)
      INSERT INTO pictures SELECT 'Sample', CASE WHEN (i-1)%?=0 THEN 'uploads/'||i||'.jpg' ELSE '' END FROM n`).bind(spacing).run();
    let result;
    for (const phase of ["scan", "recheck"]) {
      let reads = 0, writes = 0, peak = 0, requests = 0;
      async function record(promise) {
        const r = await promise;
        reads += r.meta.rows_read;
        writes += r.meta.rows_written;
        peak = Math.max(peak, r.meta.rows_read);
        return r;
      }
      const wrap = s => ({
        bind: (...a) => wrap(s.bind(...a)), all: () => record(s.all()), run: () => record(s.run()),
        first: async () => (await record(s.all())).results[0],
      });
      const orphans = [];
      const started = performance.now();
      do {
        result = await scan(env, { prepare: sql => wrap(db.prepare(sql)) },
          { scanId: result?.scanId, recheck: phase === "recheck" && requests === 0 });
        orphans.push(...result.orphans.map(o => o.key));
        assert.ok(++requests < 500);
      } while (!result.done);
      assert.deepEqual(orphans, phase === "scan" ? ["uploads/free.jpg"] : []);
      assert.equal(result.recent, 1);
      console.log({ spacing, phase, reads, writes, peak, requests, ms: Math.round(performance.now() - started) });
    }
    for (const table of ["orphan_scan_keys", "orphan_scans"]) await db.prepare("DELETE FROM " + table).run();
  }
}
const mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('ok')}}", d1Databases: ["DB"] });
mf.getD1Database("DB").then(measure).finally(() => mf.dispose());
