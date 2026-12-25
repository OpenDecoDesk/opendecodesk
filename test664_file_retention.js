const assert = require("node:assert/strict");

(async () => {
  const { retention } = await import("./scripts/file-retention.mjs");
  const base = "shop/files/", stamp = "2027-03-08T030000Z";
  const key = date => base + "snapshots/" + date + ".json.gz";
  const ref = n => ({ version: String(n).repeat(64), digest: "a".repeat(64), size: 7 });
  const blob = n => base + "objects/" + ref(n).version + "/" + ref(n).digest;
  const old = "2027-01-01T000000Z", expired = "2027-02-01T025959Z", edge = "2027-02-01T030000Z";
  function fixture() {
    const rows = new Map(), inventories = new Map(), removed = [];
    for (const [date, ids] of [[old, [1]], ["2027-02-01T020000Z", [1]], [expired, [1,2,3]], [edge, [3]], [stamp, [4]]]) {
      rows.set(key(date), { key: key(date), etag: date });
      inventories.set(key(date), { db: "shop", stamp: date, entries: ids.map(ref) });
    }
    for (const n of [1,2,3,4,5,6]) rows.set(blob(n), { key: blob(n), size: 7,
      last_modified: n === 5 ? "2027-03-01T02:00:00Z" : n === 6 ? undefined : "2027-01-01T02:00:00Z" });
    for (const name of ["shop/daily/file.sql.gz", "other/files/objects/a/b", base + "objects/notes"])
      rows.set(name, { key: name, last_modified: "2026-01-01T00:00:00Z", size: 10 });
    const opts = {
      db: "shop", stamp, mode: "apply",
      async *list(prefix) { yield* [...rows.values()].reverse().filter(row => row.key.startsWith(prefix)); },
      read: k => inventories.get(k),
      remove(k) { assert.ok(rows.delete(k)); removed.push(k); },
    };
    return { rows, inventories, removed, opts };
  }
  let f = fixture();
  assert.deepEqual(await retention(f.opts), { mode: "apply", kept: 4, expired: 1, files: 1, bytes: 7 });
  assert.deepEqual(f.removed, [key(expired), blob(2)]);
  assert.equal((await retention(f.opts)).files, 0);
  for (const change of [
    f => f.rows.delete(blob(3)),
    f => { f.rows.set(blob(1) + "-repeat", f.rows.get(blob(1))); },
    f => { f.inventories.get(key(old)).entries[0].size = 99; },
    f => { f.rows.get(blob(1)).size = 6; },
    f => { f.inventories.get(key(old)).db = "wrong"; },
    f => { f.inventories.get(key(edge)).entries[0].digest = "../bad"; },
    f => { f.opts.mode = "true"; },
    f => f.rows.delete(key(stamp)),
    f => f.rows.set(key("2027-02-30T030000Z"), { key: key("2027-02-30T030000Z"), etag: "bad" }),
    f => { const read = f.opts.read; f.opts.read = k => { f.rows.get(key(old)).etag = "changed"; return read(k); }; },
  ]) {
    f = fixture();
    change(f);
    await assert.rejects(retention(f.opts));
    assert.deepEqual(f.removed, []);
  }
  f = fixture();
  // A large incident must still produce a short, actionable diagnostic.
  for (const n of [1, 3, 4]) f.rows.delete(blob(n));
  f.inventories.get(key(stamp)).entries.push(ref(7));
  await assert.rejects(retention(f.opts), e => {
    assert.match(e.message, /Missing 4/);
    for (const [n, date] of [[1, old], [3, edge], [4, stamp]]) {
      assert.ok(e.message.includes(blob(n)) && e.message.includes(key(date)));
    }
    assert.ok(!e.message.includes(blob(7)));
    return true;
  });
  assert.deepEqual(f.removed, []);
  f = fixture();
  f.rows.get(blob(3)).size = 9;
  await assert.rejects(retention(f.opts), e => e.message.includes(blob(3)) &&
    e.message.includes(key(edge)) && e.message.includes("Expected 7 bytes, found 9"));
  assert.deepEqual(f.removed, []);
  f = fixture();
  f.opts.read = () => { throw new Error("Unreadable gzip"); };
  await assert.rejects(retention(f.opts), e => e.message.includes(key(old)) && e.message.includes("Unreadable gzip"));
  assert.deepEqual(f.removed, []);
  f = fixture();
  const remove = f.opts.remove;
  f.opts.remove = k => { if (k === blob(2)) throw new Error("interrupted"); remove(k); };
  await assert.rejects(retention(f.opts), /interrupted/);
  assert.deepEqual(f.removed, [key(expired)]);
  f.opts.remove = remove;
  await retention(f.opts);
  assert.deepEqual(f.removed, [key(expired), blob(2)]);
  f = fixture();
  const drop = f.opts.remove;
  f.opts.remove = k => {
    drop(k);
    const later = key("2027-03-09T030000Z");
    f.rows.set(later, { key: later, etag: "new" });
  };
  await assert.rejects(retention(f.opts), /new backup/);
  assert.deepEqual(f.removed, [key(expired)]);
  console.log("Retention boundaries, shared files, incomplete backups, concurrent changes and retry: true");
})();
