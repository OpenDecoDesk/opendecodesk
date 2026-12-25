const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

(async () => {
  const { storage } = await import("./scripts/file-backup.mjs");
  const workflow = fs.readFileSync(".github/workflows/d1-backup.yml", "utf8");
  assert.equal(workflow, fs.readFileSync("scripts/nightly-backup.yml", "utf8"));
  assert.match(workflow, /vars\.R2_BACKUP_BUCKETS/);
  const env = { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "example", BACKUP_BUCKET: "private",
    R2_BACKUP_BUCKETS: "images, receipts, designs" };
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
      return response(rows.slice(at, at + 1).map(([key, data]) => ({ key, size: data.length, etag: tag(data),
        custom_metadata: { name: "Original file" }, http_metadata: { contentType: "image/jpeg" } })),
        { is_truncated: at + 1 < rows.length, cursor: badCursor ? "" : String(at + 1) });
    }
    const key = decodeURIComponent(action.slice("objects/".length));
    if (init.method === "PUT") {
      assert.equal(bucket, "private");
      if (failPut) return new Response("", { status: 503 });
      saved.set(key, Buffer.from(init.body));
      return response({ key });
    }
    const body = store.get(key);
    return body ? new Response(body, { headers: { etag: '"' + (changed ? "changed" : tag(body)) + '"' } }) : new Response("", { status: 404 });
  }
  const client = storage(env, send);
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
  const first = await run(11);
  assert.equal(first.copied, 2);
  assert.equal(first.total, 3);
  assert.equal((await run(12)).copied, 0);
  live.images.delete("other");
  live.images.set("a/b #1.jpg", Buffer.from("new"));
  failPut = true;
  await assert.rejects(run(13), /503/);
  assert.ok(![...saved.keys()].some(key => key.includes("2026-12-13")));
  failPut = false;
  const next = await run(14);
  assert.equal(next.copied, 1);
  assert.equal(next.total, 2);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-restore-"));
  try {
    const dir = path.join(tmp, "old");
    assert.equal((await client.restore(first.inventory, dir)).verified, 3);
    const { entries } = JSON.parse(fs.readFileSync(path.join(dir, "inventory.json")));
    assert.equal(entries[0].custom.name, "Original file");
    assert.equal(entries[0].http.contentType, "image/jpeg");
    assert.deepEqual(entries.map(e => fs.readFileSync(path.join(dir, e.version))), [Buffer.from([0,255,12]), Buffer.from("B"), Buffer.from("receipt")]);
    await assert.rejects(client.restore(first.inventory, dir), /EEXIST/);
    saved.set("shop/files/objects/" + entries[0].version + "/" + entries[0].digest, Buffer.from("bad"));
    await assert.rejects(client.restore(first.inventory, path.join(tmp, "bad")), /verification/);
    assert.ok(!fs.existsSync(path.join(tmp, "bad", "inventory.json")));
    // Exercise the actual nightly shell entry point without Cloudflare credentials or network.
    if (process.platform !== "win32") {
      const mock = path.join(tmp, "mock.cjs");
      fs.writeFileSync(mock, `
        const fs = require("node:fs");
        global.fetch = async (url, init) => {
          const { pathname } = new URL(url);
          fs.appendFileSync(process.env.EVENTS, pathname + "\\n");
          if (pathname.endsWith("/domains/managed")) return Response.json({success:true,result:{enabled:!!process.env.PUBLIC_TEST}});
          if (pathname.endsWith("/domains/custom")) return Response.json({success:true,result:{domains:[]}});
          if (pathname.endsWith("/objects")) return Response.json({success:true,result:[],result_info:{is_truncated:false}});
          if (init.method === "PUT") return Response.json({success:true});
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
      const invoke = flag => require("node:child_process").spawnSync("bash", ["scripts/d1-backup.sh", "shop"], {
        encoding: "utf8", env: { ...env, PATH: tmp + ":" + process.env.PATH, WRANGLER: "wrangler", EVENTS: events,
          PUBLIC_TEST: flag, NODE_OPTIONS: '--require="' + mock + '"' },
      });
      assert.notEqual(invoke("yes").status, 0);
      assert.ok(!fs.readFileSync(events, "utf8").includes("d1 export"));
      const result = invoke("");
      assert.equal(result.status, 0, result.stderr);
      const log = fs.readFileSync(events, "utf8");
      const stamp = /shop\/daily\/([0-9TZ-]+)\.sql\.gz/.exec(log)[1];
      assert.ok(log.includes("/shop/files/snapshots/" + stamp + ".json.gz"));
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log("Private bucket, pagination, partial retry, incremental copy and verified recovery: true");
})();
