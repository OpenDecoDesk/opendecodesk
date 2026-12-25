// Match the D1 daily window and keep a file recovery point for every month.
// Only manage the H2 layout for this database. Never expire an object just by age.
const DAY = 86400000;
const stampPattern = /^(\d{4}-\d\d-\d\d)T(\d\d)(\d\d)(\d\d)Z$/;
const id = /^[a-f0-9]{64}$/;

function time(stamp) {
  const match = stampPattern.exec(stamp);
  if (match) {
    const iso = match[1] + "T" + match.slice(2).join(":") + ".000Z";
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && new Date(ms).toISOString() === iso) return ms;
  }
  throw new Error("Invalid backup timestamp");
}

export async function retention({ db, stamp, mode, list, read, remove }) {
  if (!["preview", "apply"].includes(mode) || !/^[a-zA-Z0-9_-]+$/.test(db))
    throw new Error("Invalid retention settings");
  const cutoff = time(stamp) - 35 * DAY;
  const base = db + "/files/", snapshots = base + "snapshots/", objects = base + "objects/";
  async function scan() {
    const rows = [];
    for await (const row of list(snapshots)) {
      if (!row.key.startsWith(snapshots) || !row.key.endsWith(".json.gz") || !row.etag)
        throw new Error("Unrecognized inventory in snapshot folder");
      const date = row.key.slice(snapshots.length, -8);
      rows.push({ key: row.key, date, ms: time(date), tag: row.etag });
    }
    rows.sort((a, b) => a.ms - b.ms);
    if (rows.at(-1)?.date !== stamp || new Set(rows.map(r => r.key)).size !== rows.length)
      throw new Error("Expected a unique listing ending with the new backup");
    return rows;
  }
  const inventories = await scan();
  const keep = [], expired = [], referenced = new Map();
  let month;
  for (const row of inventories) {
    const saved = await read(row.key);
    if (saved.db !== db || saved.stamp !== row.date || !Array.isArray(saved.entries))
      throw new Error("Incorrect file inventory");
    const current = row.date.slice(0, 7);
    const protect = current !== month || row.ms >= cutoff;
    month = current;
    (protect ? keep : expired).push(row);
    for (const { version, digest, size } of saved.entries) {
      if (typeof version !== "string" || !id.test(version) || typeof digest !== "string" || !id.test(digest) ||
          !Number.isSafeInteger(size) || size < 0)
        throw new Error("Bad file reference");
      const key = objects + version + "/" + digest;
      if (protect && referenced.has(key) && referenced.get(key) !== size)
        throw new Error("Inconsistent file size across retained inventories");
      if (protect) referenced.set(key, size);
    }
  }

  const garbage = [], seen = new Set();
  let bytes = 0;
  for await (const row of list(objects)) {
    if (seen.has(row.key)) throw new Error("Duplicate file in backup listing");
    seen.add(row.key);
    if (referenced.has(row.key)) {
      if (referenced.get(row.key) !== row.size) throw new Error("Retained backup file size mismatch");
      referenced.delete(row.key);
      continue;
    }
    // Old partial runs and interrupted cleanups may also leave objects behind.
    // Ignore unrelated keys and objects with uncertain age.
    const parts = row.key.slice(objects.length).split("/");
    if (row.key.startsWith(objects) && parts.length === 2 && parts.every(s => id.test(s)) &&
        Number.isSafeInteger(row.size) && row.size >= 0 && Date.parse(row.last_modified) < cutoff) {
      garbage.push(row.key);
      bytes += row.size;
    }
  }
  if (referenced.size) throw new Error("A retained backup is missing files");
  const plan = { mode, kept: keep.length, expired: expired.length, files: garbage.length, bytes };
  if (mode === "apply" && (expired.length || garbage.length)) {
    const unchanged = async expected => {
      if (JSON.stringify(await scan()) !== JSON.stringify(expected))
        throw new Error("Inventories changed during cleanup");
    };
    await unchanged(inventories);
    // Remove inventories first. If interrupted, the next run can reclaim any
    // leftover blobs without leaving a published snapshot pointing at deleted files.
    for (const row of expired) await remove(row.key);
    if (garbage.length) {
      await unchanged(keep);
      for (const key of garbage) await remove(key);
    }
  }
  return plan;
}
