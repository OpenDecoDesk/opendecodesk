const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

(async () => {
  const { storage, rawObject } = await import("./scripts/file-backup.mjs");
  const workflow = fs.readFileSync(".github/workflows/d1-backup.yml", "utf8");
  assert.equal(workflow, fs.readFileSync("scripts/nightly-backup.yml", "utf8"));
  assert.match(workflow, /vars\.R2_BACKUP_BUCKETS/);
  const env = { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "example", BACKUP_BUCKET: "private",
    R2_BACKUP_BUCKETS: "images, receipts, designs" };
  const deleted = [];
  const saved = new Map(), live = {
    images: new Map([["a/b #1.jpg", Buffer.from([0, 255, 12])], ["other", Buffer.from("B")]]),
    receipts: new Map([["a/b #1.jpg", Buffer.from("receipt")]]), designs: new Map(),
  };
  let exposed = false, custom = [], changed = false, badCursor = false, failPut = false;
  const response = (result, result_info) => Response.json({ success: true, result, result_info });
  const tag = data => createHash("sha256").update(data).digest("hex");
  async function send(url, init) {
    const u = new URL(url);
    assert.equal(u.origin, "https://api.cloudflare.com");
    assert.equal(init.headers.Authorization, "Bearer example");
    const [, bucket, action] = /^\/client\/v4\/accounts\/acct\/r2\/buckets\/([^/]+)\/(.*)$/.exec(u.pathname);
    if (action === "domains/managed") return response({ enabled: exposed });
    if (action === "domains/custom") return response({ domains: custom });
    const store = bucket === "private" ? saved : live[bucket];
    if (!store) return new Response("", { status: 404 });
    if (action === "objects") {
      const rows = [...store].filter(([key]) => key.startsWith(u.searchParams.get("prefix") || ""));
      const at = Number(u.searchParams.get("cursor"));
      return response(rows.slice(at, at + 1).map(([key, data]) => ({ key, size: data.length, last_modified: "2026-12-14T03:00:00Z", etag: Buffer.isBuffer(data) ? tag(data) : "huge",
        custom_metadata: { name: "Original file" }, http_metadata: { contentType: "image/jpeg" } })),
        { is_truncated: at + 1 < rows.length, cursor: badCursor ? "" : String(at + 1) });
    }
    const key = decodeURIComponent(action.slice("objects/".length));
    if (init.method === "DELETE") {
      assert.equal(bucket, "private");
      assert.ok(saved.delete(key));
      deleted.push(key);
      return response(null);
    }
    if (init.method === "PUT") {
      assert.equal(bucket, "private");
      if (failPut) return new Response("", { status: 503 });
      saved.set(key, Buffer.from(init.body));
      return response({ key });
    }
    const body = store.get(key);
    return body ? new Response(body, { headers: { etag: '"' + (changed ? "changed" : tag(body)) + '"' } }) : new Response("", { status: 404 });
  }
  const waits = [];
  const client = storage(env, send, async ms => waits.push(ms));
  // A real HTTPS response stream carries encoded bytes, unlike fetch.
  const compressed = require("node:zlib").gzipSync("hello");
  const raw = await rawObject("https://example.com", {}, (_, init, ready) => {
    const res = require("node:stream").Readable.from([compressed]);
    res.statusCode = 200;
    res.headers = { "content-encoding": "gzip" };
    ready(res);
    return res;
  });
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), compressed);
  let transient = 0;
  const flaky = storage(env, async (url, init) => {
    if (++transient === 1) throw new DOMException("timeout", "TimeoutError");
    if (transient === 2) return new Response("", { status: 429, headers: { "Retry-After": "9" } });
    if (transient === 3) return new Response("", { status: 503 });
    return send(url, init);
  }, async ms => waits.push(ms));
  await flaky.preflight();
  assert.deepEqual(waits.splice(0), [1000, 9000, 4000]);
  const missingFlag = storage(env, async (url, init) => {
    const r = await send(url, init);
    if (!url.includes("objects?")) return r;
    const page = await r.json();
    if (!page.result_info.is_truncated) delete page.result_info.cursor;
    delete page.result_info.is_truncated;
    return Response.json(page);
  });
  const run = day => client.backup("shop", "2026-12-" + day + "T030000Z");
  exposed = true;
  await assert.rejects(run(10), /r2.dev/);
  exposed = false; custom = [{ domain: "example.com" }];
  await assert.rejects(run(10), /custom domains/);
  custom = [];
  await assert.rejects(storage({ ...env, R2_BACKUP_BUCKETS: "private" }, send).preflight(), /excluding/);
  changed = true;
  await assert.rejects(run(10), /changed/);
  changed = false;
  assert.equal(saved.size, 0);
  badCursor = true;
  await assert.rejects(run(10), /cursor/);
  assert.equal(saved.size, 1); // partial copy, no inventory
  badCursor = false;
  live.designs.set("folder/", Buffer.alloc(0));
  const first = await missingFlag.backup("shop", "2026-12-11T030000Z");
  assert.equal(first.copied, 2);
  assert.equal(first.total, 3);
  // Use the real inventory writer and monitor together, including the next missed night.
  const { monitor } = await import("./scripts/backup-monitor.mjs");
  const archive = await client.archive("shop"), summary = [];
  saved.set("shop/daily/2026-12-11T030000Z.sql.gz", require("node:zlib").gzipSync("CREATE TABLE shop(id);"));
  await monitor(archive, {}, Date.parse("2026-12-11T11:17:00Z"), text => summary.push(text));
  assert.ok(summary.includes("Verified inventory references — 3"));
  await assert.rejects(monitor(archive, {}, Date.parse("2026-12-12T11:17:00Z"), () => {}), /30 hours/);
  assert.deepEqual(deleted, []);
  assert.equal((await run(12)).copied, 0);
  live.images.delete("other");
  live.images.set("a/b #1.jpg", Buffer.from("new"));
  failPut = true;
  await assert.rejects(run(13), /503/);
  assert.ok(![...saved.keys()].some(key => key.includes("2026-12-13")));
  assert.deepEqual(waits.splice(0), [1000, 2000, 4000]);
  failPut = false;
  const next = await run(14);
  assert.equal(next.copied, 1);
  assert.equal(next.total, 2);
  live.designs.set("bad/../key", Buffer.from("bad"));
  await assert.rejects(run(13), /designs\/bad\/\.\.\/key/);
  live.designs.delete("bad/../key");
  live.designs.set("huge", { length: 300000001 });
  await assert.rejects(run(13), /300 MB.*designs\/huge/);
  live.designs.delete("huge");
  assert.equal(next.retention, undefined);
  live.images.delete("a/b #1.jpg");
  env.R2_FILE_RETENTION = "preview";
  const preview = await client.backup("shop", "2027-02-01T030000Z");
  assert.deepEqual(preview.retention, { mode: "preview", kept: 2, expired: 2, files: 1, bytes: 3 });
  assert.equal(deleted.length, 0);
  for (const [i, value] of ["Preview", "true", "apply "].entries()) {
    env.R2_FILE_RETENTION = value;
    const skipped = await client.backup("shop", "2027-02-01T04000" + i + "Z");
    assert.ok(saved.has(skipped.inventory));
    assert.equal(skipped.retention.status, "skipped");
    assert.ok(skipped.retention.warning.includes(JSON.stringify(value)));
    assert.equal(deleted.length, 0);
  }
  env.R2_FILE_RETENTION = "apply";
  let attempts = 0, status;
  const blocked = storage(env, async (url, init) => {
    if (init.method !== "DELETE") return send(url, init);
    attempts++;
    if (status === "timeout") throw new DOMException("Timed out", "TimeoutError");
    return new Response("", { status });
  }, async () => {});
  for (const [i, failure] of [503, 429, "timeout"].entries()) {
    status = failure;
    const interrupted = await blocked.backup("shop", "2027-02-02T03000" + i + "Z");
    assert.ok(saved.has(interrupted.inventory));
    assert.equal(interrupted.retention.status, "unfinished");
    assert.match(interrupted.retention.warning, /Cleanup unfinished/);
    assert.equal(attempts, i + 1); // each new run plans again, no blind retry
  }
  status = 403;
  await assert.rejects(blocked.backup("shop", "2027-02-02T040000Z"), /File backup saved.*Retention failed.*403/);
  assert.equal(attempts, 4);
  assert.equal(deleted.length, 0);
  // Let both expired inventories go, then lose the response to the object deletion.
  const partialCleanup = storage(env, async (url, init) => {
    if (init.method === "DELETE" && url.includes("/files/objects/")) return new Response("", { status: 429 });
    return send(url, init);
  });
  const stopped = await partialCleanup.backup("shop", "2027-02-03T030000Z");
  assert.match(stopped.retention.warning, /unfinished.*files\/objects.*429/);
  assert.equal(deleted.length, 2);
  assert.ok(saved.has(stopped.inventory));
  // That version reappears. It must be protected even though it was eligible last night.
  live.images.set("a/b #1.jpg", Buffer.from("new"));
  const applied = await client.backup("shop", "2027-02-04T030000Z");
  assert.deepEqual(applied.retention, { mode: "apply", kept: 11, expired: 0, files: 0, bytes: 0 });
  assert.equal(applied.copied, 0);
  assert.equal(deleted.length, 2);
  live.images.delete("a/b #1.jpg");
  const later = await client.backup("shop", "2027-04-01T030000Z");
  assert.equal(later.retention.files, 1);
  assert.equal(deleted.filter(k => k.includes("/objects/")).length, 1);
  assert.ok(deleted[0].includes("/snapshots/") && deleted[1] === next.inventory && deleted.at(-1).includes("/objects/"));
  assert.ok(saved.has(first.inventory) && saved.has(preview.inventory));
  // Persist the first failure across runners and stop reporting success at the exact week boundary.
  const marker = "shop/files/cleanup-status.json";
  assert.equal(JSON.parse(saved.get(marker)).since, null);
  const orphan = "shop/files/objects/" + "c".repeat(64) + "/" + "d".repeat(64);
  saved.set(orphan, Buffer.from("unreferenced"));
  const beforeFailures = deleted.length;
  const interruptedRead = (kind, code) => {
    let attempts = 0;
    const runner = storage(env, async (url, init) => {
      const u = new URL(url);
      const matches = kind === "scan" ? u.searchParams.get("prefix") === "shop/files/snapshots/" :
        u.pathname.includes("/files/snapshots/");
      if (init.method === "GET" && matches) {
        attempts++;
        if (code === "timeout") throw new DOMException("Timed out", "TimeoutError");
        return new Response("", { status: code });
      }
      return send(url, init);
    }, async () => {});
    return { runner, count: () => attempts };
  };
  for (const [kind, code, day] of [["scan", 429, "02"], ["read", 503, "03"], ["read", "timeout", "04"]]) {
    const { runner, count } = interruptedRead(kind, code);
    const result = await runner.backup("shop", "2027-04-" + day + "T030000Z");
    assert.equal(count(), 4);
    assert.equal(result.retention.status, "unfinished");
    assert.ok(saved.has(result.inventory));
    if (kind === "read") assert.match(result.retention.warning, /Cannot read inventory/);
    assert.equal(JSON.parse(saved.get(marker)).since, "2027-04-02T030000Z");
  }
  await assert.rejects(interruptedRead("read", 403).runner.backup("shop", "2027-04-05T030000Z"), /Retention failed.*403/);
  status = 503;
  assert.equal((await blocked.backup("shop", "2027-04-09T025959Z")).retention.status, "unfinished");
  await assert.rejects(blocked.backup("shop", "2027-04-09T030000Z"), /File backup saved.*7 days.*503/);
  assert.ok(saved.has("shop/files/snapshots/2027-04-09T030000Z.json.gz"));
  env.R2_FILE_RETENTION = "preview";
  assert.equal((await interruptedRead("scan", 503).runner.backup("shop", "2027-04-10T030000Z")).retention.status, "unfinished");
  env.R2_FILE_RETENTION = "off";
  await client.backup("shop", "2027-04-11T030000Z");
  assert.equal(JSON.parse(saved.get(marker)).since, "2027-04-02T030000Z");
  assert.equal(deleted.length, beforeFailures);
  env.R2_FILE_RETENTION = "apply";
  await assert.rejects(interruptedRead("scan", 429).runner.backup("shop", "2027-04-12T030000Z"), /7 days.*429/);
  await client.backup("shop", "2027-04-13T030000Z");
  assert.ok(!saved.has(orphan));
  assert.equal(JSON.parse(saved.get(marker)).since, null);
  assert.equal((await interruptedRead("read", 503).runner.backup("shop", "2027-04-14T030000Z")).retention.status, "unfinished");
  assert.equal(JSON.parse(saved.get(marker)).since, "2027-04-14T030000Z");
  const previous = saved.get(marker);
  for (const [i, value] of ["broken", '{"since":""}', '{"since":"2099-12-31T000000Z"}'].entries()) {
    saved.set(marker, Buffer.from(value));
    await assert.rejects(client.backup("shop", "2027-04-15T03000" + i + "Z"), /File backup saved.*Cannot track cleanup/);
    assert.equal(saved.get(marker).toString(), value);
  }
  saved.set(marker, previous);
  for (const method of ["GET", "PUT"]) {
    const unavailable = storage(env, (url, init) => url.endsWith(marker) && init.method === method ?
      new Response("", { status: 503 }) : send(url, init), async () => {});
    await assert.rejects(unavailable.backup("shop", "2027-04-16T03000" + (method === "GET" ? 0 : 1) + "Z"),
      /File backup saved.*Cannot track cleanup.*503/);
    assert.equal(saved.get(marker), previous);
  }
  delete env.R2_FILE_RETENTION; // shell fixture exercises the default, without cleanup
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-restore-"));
  try {
    const dir = path.join(tmp, "old");
    assert.equal((await client.restore(first.inventory, dir)).verified, 3);
    const { entries } = JSON.parse(fs.readFileSync(path.join(dir, "inventory.json")));
    assert.equal(entries[0].custom.name, "Original file");
    assert.equal(entries[0].http.contentType, "image/jpeg");
    assert.deepEqual(entries.map(e => fs.readFileSync(path.join(dir, e.version))), [Buffer.from([0,255,12]), Buffer.from("B"), Buffer.from("receipt")]);
    await assert.rejects(client.restore(first.inventory, dir), /EEXIST/);
    const { uploadRecovery } = await import("./scripts/upload-recovery.mjs");
    const credentials = { ...env, CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), AWS_ACCESS_KEY_ID: "example", AWS_SECRET_ACCESS_KEY: "example" };
    const uploads = [];
    let exists = false;
    const bucketApi = async (url, init) => {
      if (url.endsWith("/buckets/new-private")) return new Response("", { status: exists ? 200 : 404 });
      if (url.endsWith("/buckets") && init.method === "POST") return response({ name: JSON.parse(init.body).name });
      return send(url.replace(credentials.CLOUDFLARE_ACCOUNT_ID, "acct"), init);
    };
    const upload = target => uploadRecovery(dir, "images", target, credentials, bucketApi, (cmd, args, opts) => {
      assert.equal(cmd, "aws");
      assert.equal(opts.env.CLOUDFLARE_API_TOKEN, undefined);
      if (args[0] !== "--version") uploads.push(JSON.parse(args[args.indexOf("--cli-input-json") + 1]));
    });
    await assert.rejects(upload("images"), /separate/);
    exists = true;
    await assert.rejects(upload("new-private"), /destination is new/);
    exists = false; exposed = true;
    await assert.rejects(upload("new-private"), /r2.dev/);
    assert.equal(uploads.length, 0);
    exposed = false;
    assert.equal((await upload("new-private")).uploaded, 2);
    assert.deepEqual(uploads.map(o => o.Key), ["a/b #1.jpg", "other"]);
    assert.ok(uploads.every(o => o.IfNoneMatch === "*" && o.Bucket === "new-private" &&
      o.Metadata.name === "Original file" && o.ContentType === "image/jpeg"));
    const partial = path.join(tmp, "partial");
    let block = true;
    const downloads = [];
    const interrupted = storage(env, async (url, init) => {
      const entry = entries.findIndex(e => url.endsWith(e.digest));
      if (entry >= 0) downloads.push(entry);
      if (block && entry === 2) return new Response("", { status: 503 });
      return send(url, init);
    }, async () => {});
    await assert.rejects(interrupted.restore(first.inventory, partial), /503/);
    assert.deepEqual(downloads.splice(0), [0, 1, 2, 2, 2, 2]);
    assert.ok(!fs.existsSync(path.join(partial, "inventory.json")));
    await assert.rejects(client.restore(preview.inventory, partial), /matching partial/);
    fs.writeFileSync(path.join(partial, entries[1].version), "Z");
    block = false;
    assert.equal((await interrupted.restore(first.inventory, partial)).verified, 3);
    assert.deepEqual(downloads, [1, 2]); // keep verified bytes, replace corrupt ones
    assert.equal(fs.readFileSync(path.join(partial, entries[1].version), "utf8"), "B");
    saved.set("shop/files/objects/" + entries[0].version + "/" + entries[0].digest, Buffer.from("bad"));
    await assert.rejects(client.restore(first.inventory, path.join(tmp, "bad")), /verification/);
    assert.ok(!fs.existsSync(path.join(tmp, "bad", "inventory.json")));
    // Reproduce the reported interruption at file 149 of 200.
    const many = new Map();
    for (let i = 0; i < 200; i++) many.set("file-" + i, Buffer.from(String(i)));
    live.batch = many;
    const batchEnv = { ...env, R2_BACKUP_BUCKETS: "batch" };
    let reads = 0, down = true;
    const batch = storage(batchEnv, async (url, init) => {
      if (init.method === "GET" && url.includes("/private/objects/big/files/objects/")) {
        reads++;
        if (down && reads >= 149) return new Response("", { status: 503 });
      }
      return send(url, init);
    }, async () => {});
    const archive = await batch.backup("big", "2026-12-15T030000Z");
    const folder = path.join(tmp, "batch");
    await assert.rejects(batch.restore(archive.inventory, folder), /503/);
    assert.equal(reads, 152);
    down = false; reads = 0;
    assert.equal((await batch.restore(archive.inventory, folder)).verified, 200);
    assert.equal(reads, 52);
    // Exercise the actual nightly shell entry point without Cloudflare credentials or network.
    if (process.platform !== "win32") {
      const mock = path.join(tmp, "mock.cjs");
      fs.writeFileSync(mock, `
        const fs = require("node:fs");
        const inventories = new Map();
        global.fetch = async (url, init) => {
          const { pathname, searchParams } = new URL(url);
          fs.appendFileSync(process.env.EVENTS, pathname + "\\n");
          if (process.env.DOWN) return new Response("", {status:503, headers:{"retry-after":"180"}});
          if (pathname.endsWith("/domains/managed")) return Response.json({success:true,result:{enabled:!!process.env.PUBLIC_TEST}});
          if (pathname.endsWith("/domains/custom")) return Response.json({success:true,result:{domains:[]}});
          const key = pathname.split("/objects/")[1];
          if (init.method === "PUT") {
            inventories.set(key, init.body);
            return Response.json({success:true});
          }
          if (init.method === "DELETE") return new Response("", { status: 503 });
          if (key === "shop/files/cleanup-status.json" && !inventories.has(key)) return new Response("", { status: 404 });
          if (inventories.has(key)) return new Response(inventories.get(key));
          if (pathname.endsWith("/objects")) {
            const result = [];
            if (searchParams.get("prefix") === "shop/files/snapshots/")
              for (const key of inventories.keys()) result.push({key, etag:"tag"});
            if (searchParams.get("prefix") === "shop/files/objects/" && inventories.size)
              result.push({key:"shop/files/objects/" + "a".repeat(64) + "/" + "b".repeat(64), size:1, last_modified:"2000-01-01T00:00:00Z"});
            return Response.json({success:true,result,result_info:{is_truncated:false}});
          }
          throw Error("Unexpected request");
        };
      `);
      const cli = path.join(tmp, "wrangler");
      fs.writeFileSync(cli, `#!/bin/bash
echo "$*" >> "$EVENTS"
if [[ "$1" == d1 ]]; then
  printf 'CREATE TABLE t (n);\\nINSERT INTO t VALUES(1);\\n' > "$6"
fi
`, { mode: 0o700 });
      const events = path.join(tmp, "events");
      const invoke = (flag, extra = {}) => require("node:child_process").spawnSync("bash", ["scripts/d1-backup.sh", "shop"], {
        encoding: "utf8", env: { ...env, PATH: tmp + ":" + process.env.PATH, WRANGLER: "wrangler", EVENTS: events,
          PUBLIC_TEST: flag, TMPDIR: tmp, ...extra, NODE_OPTIONS: '--require="' + mock + '"' },
      });
      assert.notEqual(invoke("yes").status, 0);
      assert.ok(!fs.readFileSync(events, "utf8").includes("d1 export"));
      const typo = invoke("", { R2_BACKUP_BUCKETS: "Images_typo" });
      assert.notEqual(typo.status, 0);
      assert.match(fs.readFileSync(events, "utf8"), /r2 object put private\/shop\/daily/);
      fs.writeFileSync(events, "");
      const outage = invoke("", { DOWN: "yes" });
      assert.notEqual(outage.status, 0);
      assert.match(fs.readFileSync(events, "utf8"), /d1 export/);
      assert.doesNotMatch(fs.readFileSync(events, "utf8"), /r2 object put/);
      assert.ok(fs.existsSync(/SQL export kept at (.*) on this machine/.exec(outage.stderr)[1]));
      fs.writeFileSync(events, "");
      const invalid = invoke("", { R2_FILE_RETENTION: "apply ", GITHUB_ACTIONS: "true" });
      assert.equal(invalid.status, 0, invalid.stderr);
      assert.match(invalid.stderr, /::warning::File backup saved.*R2_FILE_RETENTION.*"apply ".*Cleanup skipped/);
      assert.ok(invalid.stderr.includes("/docs/file-retention.md"));
      const interrupted = invoke("", { R2_FILE_RETENTION: "apply", GITHUB_ACTIONS: "true" });
      assert.equal(interrupted.status, 0, interrupted.stderr);
      assert.ok(interrupted.stderr.includes("/docs/file-retention.md"));
      assert.match(interrupted.stderr, /::warning::File backup saved.*Cleanup unfinished.*503/);
      fs.writeFileSync(events, "");
      const result = invoke("");
      assert.equal(result.status, 0, result.stderr);
      const log = fs.readFileSync(events, "utf8");
      const stamp = /shop\/daily\/([0-9TZ-]+)\.sql\.gz/.exec(log)[1];
      assert.ok(log.includes("/shop/files/snapshots/" + stamp + ".json.gz"));
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log("Private bucket, pagination, partial retry, incremental copy and verified recovery: true");
})();
