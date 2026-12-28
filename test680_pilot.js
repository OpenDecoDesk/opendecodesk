const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");

async function check() {
  const { measure } = await import("./perf/lib/hybrid-pilot.mjs");
  const { records, summarize } = await import("./perf/hybrid-pilot-report.mjs");
  const { createD1 } = require("./testlib/d1-shim");
  const DB = await createD1();
  const logs = [];
  // Exercise metadata handling on a real SQL engine with deterministic
  // metadata added to the local shim. No hosting performance is inferred.
  const prepare = DB.prepare;
  function decorate(statement) {
    const add = r => ({ ...r, meta: { ...r.meta, rows_read: 4, rows_written: 1 } });
    const original = statement.all;
    statement.all = async () => add(await original());
    if (statement.bind) {
      const bind = statement.bind;
      statement.bind = (...args) => decorate(bind(...args));
    }
    return statement;
  }
  DB.prepare = sql => decorate(prepare(sql));
  const batch = DB.batch;
  DB.batch = async list => (await batch(list)).map(r => ({...r,meta:{rows_read:2,rows_written:0}}));
  const phases = [
    ["page",true,"artwork",1048576], ["page",true,"finish",0],
    ["stage",false,null,0], ["page",false,"finish",0], ["pull",false,"activated",0]
  ];
  for (const [i, [verb, trial, kind, bytes]] of phases.entries()) {
    const $metadata = {requestId: "internal-id-" + i};
    logs.push({ $metadata, $workers: { cpuTimeMs: i, wallTimeMs: 38, outcome: "ok" } });
    const result = await measure({ DB }, async env => {
      env.pilotLabel(verb === "pull" ? "pull" : "approvalTransport", verb, trial);
      if (kind) env.pilotPhase(kind, bytes);
      const row = await env.DB.prepare("SELECT ? AS name").bind("private-column").first("name");
      assert.equal(row, "private-column");
      await env.DB.batch([env.DB.prepare("SELECT 1"), env.DB.prepare("SELECT 2")]);
      return new Response("payload", { headers: { "content-length": "7" } });
    }, source => logs.push({$metadata,source}));
    assert.equal(await result.text(), "payload");
  }
  assert.ok(!JSON.stringify(logs).includes("private-column"));
  const summary = summarize(records(JSON.stringify(logs)));
  assert.deepEqual(summary.issues, []);
  assert.equal(summary.rowsRead, 40);
  assert.equal(summary.rowsWritten, 5);
  assert.equal(summary.groups["practice/artwork"].artworkBytes, 1048576);
  assert.equal(summary.groups["transfer/finish"].responseBytes, 7);
  assert.equal(summary.groups["pull/activated"].cpuMs.max, 4);
  assert.ok(Number.isFinite(summary.interruptionMs));
  assert.ok(!JSON.stringify(summary).includes("internal-id"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odd-pilot-report-"));
  try {
    const run = data => {
      const file = path.join(dir, "test.jsonl");
      fs.writeFileSync(file, data.map(row => JSON.stringify(row)).join("\n"));
      return spawnSync(process.execPath, ["perf/hybrid-pilot-report.mjs", file], { encoding:"utf8" });
    };
    const complete = run(logs);
    assert.equal(complete.status, 0, complete.stderr);
    assert.deepEqual(JSON.parse(complete.stdout), summary);
    const aborted = run(logs.slice(0,-1));
    assert.equal(aborted.status, 2);
    assert.equal(JSON.parse(aborted.stdout).interruptionMs, null);
    assert.equal(run([]).status, 1);
    logs[0].$workers.cpuTimeMs = 12;
    assert.ok(summarize(logs).issues.some(s => s.includes("CPU")));
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
  console.log("Pilot log measurements, redaction, interruption and failed-run handling: true");
}
check().catch(error => { console.error(error); process.exitCode=1; });
