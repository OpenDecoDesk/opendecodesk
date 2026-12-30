const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { gzipSync } = require("node:zlib");

(async () => {
  const { storage } = await import("./scripts/file-backup.mjs");
  const { run, monitor } = await import("./scripts/backup-monitor.mjs");
  const cli = require("node:child_process").spawnSync(process.execPath, ["scripts/backup-monitor.mjs"], { env: {}, encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /Backup check failed.*Cloudflare credentials/);
  const workflow = fs.readFileSync("scripts/backup-monitor.yml", "utf8");
  assert.equal(workflow, fs.readFileSync(".github/workflows/backup-monitor.yml", "utf8"));
  assert.match(workflow, /17 11 \* \* \*/);
  assert.match(workflow, /vars.D1_BACKUP_ENABLED == 'true'/);
  assert.match(workflow, /group: d1-backup/);
  assert.match(workflow, /node scripts\/backup-monitor.mjs/);
  for (const action of workflow.matchAll(/uses: (\S+)/g)) assert.match(action[1], /@[0-9a-f]{40}$/);
  const db = "shop", id = "12345678-1234-1234-1234-123456789abc";
  const now = Date.parse("2027-04-10T11:17:00Z");
  const day = 86400000;
  const stamp = "2027-04-10T030000Z";
  const recent = db + "/daily/" + stamp + ".sql.gz";
  const snap = db + "/files/snapshots/" + stamp + ".json.gz";
  const upd = (t, who = id) => db + "-" + who + "-" + t + "-before-2026.12.01.01.sql";
  const daily = "shop/daily/2026-12-12T030000Z.sql.gz";
  const monthly = "shop/monthly/2026-11.sql.gz";
  const update = upd("20261001T000000Z");
  const row = (key, age = 200) => ({ key, size: 9, etag: "abc", last_modified: new Date(now - age * day).toISOString() });
  const entry = { source: "images", version: "a".repeat(64), digest: "b".repeat(64), size: 9 };
  const object = "shop/files/objects/" + entry.version + "/" + entry.digest;
  const fixture = [row(recent, 0), row(snap, 0), row(object), row("shop/files/cleanup-status.json"),
    row(daily), row(monthly), row("shop/monthly/2027-01.sql.gz"), row(update), row(upd("20261101T000000Z")),
    row(upd("20261001T000000Z", "87654321-1234-1234-1234-123456789abc")), row("shop/legacy.sql.gz"),
    row("shop-20261210T000000Z-before-2026.12.01.01.sql"), row("shop/daily/2026-12-20T000000Z.sql.gz", 2),
    row("shop/daily/2027-03-06T111700Z.sql.gz"), row("shop/monthly/2026-01.sql.gz", 35),
    row("shop/daily/2026-12-14T000000Z.sql.gz.bak"), row("shop-other/daily/2026-11-01T000000Z.sql.gz")];
  const env = { D1_BACKUP_DATABASE_ID: id, D1_KEEP_DAILY_DAYS: "35", D1_KEEP_MONTHLY_DAYS: "35", D1_KEEP_UPDATES_DAYS: "35" };
  const on = { ...env, D1_RESTORE_DRILL:"shop@2027-04-09", D1_RETENTION: "apply" };
  let rows, removed, report, inv, checks;
  function reset() {
    rows = [...fixture]; removed = []; report = []; checks = 0;
    inv = { db, stamp, sources: ["images"], entries: [entry] };
  }
  const store = { db, sources: ["images"], async inventory(s) { assert.equal(s, stamp); return inv; },
    async *list(prefix) { yield* rows.filter(r => r.key.startsWith(prefix)); },
    async verifyDatabase(uuid) { assert.equal(uuid, id); checks++; },
    async remove(key) { removed.push(key); } };
  const check = (opts = on, at = now, obj = store) => monitor(obj, opts, at, m => report.push(m));
  reset();
  const summary = await check(env);
  assert.deepEqual(summary.counts.daily, { count: 4, bytes: 36 });
  assert.equal(summary.counts.monthly.count, 3);
  assert.equal(summary.counts.updates.count, 2);
  assert.equal(summary.counts.files.bytes, 27);
  assert.equal(summary.batch.length, 0);
  assert.match(report[0], /Latest matching set by timestamp — 2027-04-10T03:00:00.000Z/);
  assert.equal((await check({ D1_RETENTION: "apply" })).batch.length, 0);
  for(const drill of ["","another@2027-02-01","shop@2027-02-30","shop@2027-04-11"]) {
    await assert.rejects(check({...on,D1_RESTORE_DRILL:drill}),/Cleanup paused/);
    assert.deepEqual(removed,[]);
  }
  const plan = await check({ ...on, D1_RETENTION: "preview" });
  assert.deepEqual(plan.batch.map(r => r.key), [update, monthly, daily]);
  assert.equal(checks, 0);
  assert.deepEqual(removed, []);
  await check();
  assert.deepEqual(removed, [update, monthly, daily]);
  assert.equal(checks, 1);
  console.log("Read-only defaults, exact scope, age boundaries, newest copies and independent retention policies: true");

  for (const cfg of [{ D1_RETENTION: "apply " }, { D1_BACKUP_DATABASE_ID: "" }, { D1_BACKUP_DATABASE_ID: "bad" },
    ...["0", "34", " 60", "123.5", "-99", "2e3", "100000"].map(D1_KEEP_MONTHLY_DAYS => ({ D1_KEEP_MONTHLY_DAYS }))]) {
    reset();
    await assert.rejects(check({ ...on, ...cfg }));
    assert.deepEqual(removed, []);
  }
  for (const bad of [{ ...inv, db: "other" }, { ...inv, stamp: "old" }, { ...inv, sources: ["other"] }, { ...inv, entries: null }]) {
    reset(); inv = bad;
    await assert.rejects(check(), /inventory does not match/);
    assert.deepEqual(removed, []);
  }
  for (const bad of [null, { ...entry, size: 7 }, { ...entry, digest: "d".repeat(64) }, { ...entry, version: "../" }]) {
    reset();
    inv.entries = [bad];
    await assert.rejects(check(), /Invalid inventory entry|Archived file missing/);
    assert.deepEqual(removed, []);
  }
  for (const key of [recent, snap]) {
    reset();
    rows = rows.filter(r => r.key !== key);
    await assert.rejects(check(), /30 hours|no matching/);
    assert.deepEqual(removed, []);
    assert.match(report[0], /Latest matching set by timestamp — none/);
  }
  reset();
  rows = [row(recent)];
  const sqlOnly = { ...store, sources: [] };
  const boundary = Date.parse("2027-04-11T09:00:00Z");
  await check({}, boundary, sqlOnly);
  await assert.rejects(check({}, boundary + 1, sqlOnly), /30 hours/);
  rows = [];
  await assert.rejects(check({}, now, sqlOnly), /missing/);
  // Simulate a missed night, then an interrupted copy, then the inventory arriving.
  const old = "2027-04-08T030000Z";
  rows = [row(recent.replace(stamp, old)), row(snap.replace(stamp, old))];
  await assert.rejects(check(), /30 hours/);
  rows.push(row(recent));
  await assert.rejects(check(), /no matching/);
  assert.match(report.at(-1), /Latest matching set by timestamp — 2027-04-08/);
  rows.push(row(snap), row(object));
  await check();
  assert.match(report.at(-3), /Latest matching set by timestamp — 2027-04-10/);
  assert.deepEqual(removed, []);
  for (const extra of [row(recent), { ...row(daily), key: "shop/daily/2026-10-10T000000Z.sql.gz", size: 0 },
    row("shop/monthly/2099-01.sql.gz"), row("shop/monthly/2026-13.sql.gz")]) {
    reset(); rows.push(extra);
    await assert.rejects(check());
    assert.deepEqual(removed, []);
  }
  reset();
  let scans = 0;
  await assert.rejects(check(on, now, { ...store, async *list(prefix) {
    if (++scans === 3) rows = rows.map(r => r.key === daily ? { ...r, etag: "changed" } : r);
    yield* store.list(prefix);
  } }), /listing changed/);
  assert.deepEqual(removed, []);
  reset();
  scans = 0;
  await assert.rejects(check(on, now, { ...store, async *list(prefix) {
    if (++scans === 3) rows = rows.filter(r => r.key !== object);
    yield* store.list(prefix);
  } }), /Archived files changed/);
  assert.deepEqual(removed, []);
  reset();
  await assert.rejects(check(on, now, { ...store, async remove(k) { removed.push(k); throw Error("interrupted"); } }), /interrupted/);
  assert.deepEqual(removed, [update]);
  reset();
  for (let i = 0; i < 65; i++) {
    const time = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString().replaceAll(":", "").replace(".000Z", "Z");
    rows.push(row("shop/daily/" + time + ".sql.gz"));
  }
  await check();
  assert.equal(removed.length, 50);
  console.log("Missed runs, incomplete uploads, invalid settings, concurrent changes and bounded cleanup: true");

  // The real paginated Cloudflare adapter, with no outside requests.
  reset();
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "odd-check-"));
  const out = path.join(dir, "summary");
  const settings = { ...on, DATABASE: db, BACKUP_BUCKET: "private", CLOUDFLARE_ACCOUNT_ID: "acct",
    CLOUDFLARE_API_TOKEN: "fixture-token", R2_BACKUP_BUCKETS: "images", GITHUB_STEP_SUMMARY: out };
  let wrong = true, exposed = false, deny = false;
  const send = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const reply = (result, result_info) => Response.json({ success: true, result, result_info });
    assert.equal(init.headers.Authorization, "Bearer fixture-token");
    if (pathname.endsWith("/domains/managed")) return reply({ enabled: exposed });
    if (pathname.endsWith("/domains/custom")) return reply({ domains: [] });
    if (pathname.endsWith("/d1/database/" + id)) return reply({ uuid: id, name: wrong ? "other" : db });
    if (pathname.endsWith("/objects")) {
      const all = rows.filter(r => r.key.startsWith(searchParams.get("prefix")));
      const start = Number(searchParams.get("cursor"));
      return reply(all.slice(start, start + 5), { is_truncated: start + 5 < all.length, cursor: String(start + 5) });
    }
    if (init.method === "DELETE") {
      if (deny) return new Response("", { status: 403 });
      removed.push(pathname.split("/objects/")[1]); return reply(null);
    }
    assert.ok(pathname.endsWith(snap));
    return new Response(gzipSync(JSON.stringify(inv)));
  };
  try {
    const runJob = opts => run({ ...settings, ...opts }, send, now, () => {});
    exposed = true;
    await assert.rejects(runJob(), /r2.dev/);
    exposed = false;
    await assert.rejects(runJob(), /could not be verified/);
    wrong = false; deny = true;
    await assert.rejects(runJob(), /403/);
    assert.deepEqual(removed, []);
    deny = false;
    // Exercise the actual Cloudflare transport without network requests or real delays.
    const verify = async (failures, expectedDelays, error) => {
      let calls = 0;
      const waits = [];
      const client = storage(settings, async (url, init) => {
        if (url.endsWith("/d1/database/" + id)) {
          assert.equal(init.method, "GET");
          assert.equal(init.redirect, "error");
          assert.equal(removed.length, 0);
          const failure = failures[calls++];
          if (failure === "timeout") throw new DOMException("slow", "TimeoutError");
          if (failure === "wrong") return Response.json({ success: true, result: { uuid: id, name: "elsewhere" } });
          if (failure) return new Response("", { status: failure, headers: failure === 429 ? { "Retry-After": "5" } : {} });
        }
        return send(url, init);
      }, async ms => waits.push(ms));
      const checking = monitor(await client.archive(db), settings, now, () => {});
      if (error) await assert.rejects(checking, error);
      else await checking;
      assert.deepEqual(waits, expectedDelays);
      assert.equal(calls, expectedDelays.length + 1);
      assert.deepEqual(removed, error ? [] : [update, monthly, daily]);
      removed = [];
    };
    await verify([429, 503, "timeout"], [5000, 2000, 4000]);
    await verify([503, 503, 503, 503], [1000, 2000, 4000], /D1 database identity check failed.*503/);
    await verify([403], [], /403/);
    await verify([429, "wrong"], [5000], /could not be verified/);
    await runJob();
    assert.deepEqual(removed, [update, monthly, daily]);
    await runJob({ R2_BACKUP_BUCKETS: "", D1_RETENTION: "off" });
    const text = fs.readFileSync(out, "utf8");
    assert.match(text, /SQL backups removed — 3/);
    assert.match(text, /not configured/);
    assert.match(text, /Backup check failed/);
    assert.ok(!text.includes(object));
    assert.doesNotMatch(text, /fixture-token/);
  } finally { fs.rmSync(dir, { force: true, recursive: true }); }
  console.log("Private R2, database identity, pagination, permissions and Actions summary: true");
})().catch(e => { console.error(e); process.exitCode = 1; });
