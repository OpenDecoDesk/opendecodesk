// Incremental companion to d1-backup.sh. Only the final inventory marks a complete snapshot.
// Restore to a new local directory. Remote object names are data, never local paths.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const check = (ok, why) => { if (!ok) throw new Error(why); };
const cleanTag = tag => String(tag || "").replace(/^"|"$/g, "");
const objectPath = key => {
  const parts = key.split("/");
  check(parts.every(p => p && p !== "." && p !== ".."), "Unsupported R2 object path");
  return "objects/" + parts.map(encodeURIComponent).join("/");
};

export function storage(env, send = fetch) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, BACKUP_BUCKET: dest = "opendecodesk-db-backups" } = env;
  const bucket = b => /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(b);
  check(account && token && bucket(dest), "Set Cloudflare credentials and a valid private backup bucket");
  const root = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) + "/r2/buckets/";
  async function request(b, path, body) {
    const headers = { Authorization: "Bearer " + token, "Accept-Encoding": "identity" };
    if (body) headers["Content-Type"] = "application/octet-stream";
    // Space out requests on a large first run. A retry reuses completed uploads.
    if (send === fetch) await pause(300);
    const r = await send(root + b + "/" + path, { method: body ? "PUT" : "GET", headers, body,
      redirect: "error", signal: AbortSignal.timeout(120000) });
    check(r.ok, "R2 request failed for " + b + " (HTTP " + r.status + ")");
    return r;
  }
  async function api(b, path, body) {
    const data = await (await request(b, path, body)).json();
    check(data.success === true, "R2 rejected a request for " + b);
    return data;
  }
  async function* list(b, prefix = "") {
    const params = new URLSearchParams({ per_page: "1000" });
    if (prefix) params.set("prefix", prefix);
    const seen = new Set();
    for (;;) {
      const { result, result_info: info } = await api(b, "objects?" + params);
      check(Array.isArray(result) && typeof info?.is_truncated === "boolean", "Incomplete R2 listing");
      yield* result;
      if (!info.is_truncated) return;
      check(info.cursor && !seen.has(info.cursor), "Missing or repeated R2 cursor");
      seen.add(info.cursor);
      params.set("cursor", info.cursor);
    }
  }
  async function preflight() {
    const sources = env.R2_BACKUP_BUCKETS?.split(",").map(s => s.trim());
    check(sources?.every(bucket) && new Set(sources).size === sources.length && !sources.includes(dest),
      "Set R2_BACKUP_BUCKETS to distinct source buckets, excluding the backup bucket");
    const managed = (await api(dest, "domains/managed")).result;
    const custom = (await api(dest, "domains/custom")).result;
    check(managed?.enabled === false && Array.isArray(custom?.domains) && !custom.domains.length,
      "Backup bucket must have r2.dev disabled and no custom domains");
    return sources;
  }
  async function backup(db, stamp) {
    check(/^[a-zA-Z0-9_-]+$/.test(db) && /^\d{4}-\d\d-\d\dT\d{6}Z$/.test(stamp), "Invalid database name or timestamp");
    const sources = await preflight();
    const base = db + "/files/", objects = base + "objects/";
    const existing = new Map(), entries = [];
    for await (const o of list(dest, objects)) {
      const [version, digest] = o.key.slice(objects.length).split("/");
      if (/^[a-f0-9]{64}$/.test(digest)) existing.set(version, { digest, size: o.size });
    }
    let copied = 0;
    for (const source of sources) {
      for await (const o of list(source)) {
        const tag = cleanTag(o.etag);
        check(tag && Number.isSafeInteger(o.size) && o.size >= 0 && o.size <= 300000000, "Missing version or unsupported file size");
        const version = hash(JSON.stringify([source, o.key, tag, o.size]));
        let digest = existing.get(version)?.digest;
        if (!digest || existing.get(version).size !== o.size) {
          const r = await request(source, objectPath(o.key));
          const data = Buffer.from(await r.arrayBuffer());
          check(cleanTag(r.headers.get("etag")) === tag && data.length === o.size, "File changed during backup. Run again.");
          digest = hash(data);
          await api(dest, objectPath(objects + version + "/" + digest), data);
          copied++;
        }
        entries.push({ source, key: o.key, size: o.size, version, digest, http: o.http_metadata, custom: o.custom_metadata });
      }
    }
    const inventory = base + "snapshots/" + stamp + ".json.gz";
    await api(dest, objectPath(inventory), gzipSync(JSON.stringify({ db, stamp, sources, entries })));
    return { inventory, copied, total: entries.length };
  }
  async function restore(inventory, dir) {
    const match = /^([a-zA-Z0-9_-]+)\/files\/snapshots\/(\d{4}-\d\d-\d\dT\d{6}Z)\.json\.gz$/.exec(inventory);
    check(match && dir, "Supply the snapshot key and a new recovery directory");
    const raw = await (await request(dest, objectPath(inventory))).arrayBuffer();
    const saved = JSON.parse(gunzipSync(Buffer.from(raw)));
    check(saved.db === match[1] && saved.stamp === match[2] && Array.isArray(saved.entries), "Invalid file inventory");
    await mkdir(dir, { mode: 0o700 });
    for (const { version, digest, size } of saved.entries) {
      check([version, digest].every(s => /^[a-f0-9]{64}$/.test(s)), "Invalid object reference");
      const key = saved.db + "/files/objects/" + version + "/" + digest;
      const data = Buffer.from(await (await request(dest, objectPath(key))).arrayBuffer());
      check(data.length === size && hash(data) === digest, "Backup file failed verification");
      await writeFile(join(dir, version), data, { flag: "wx", mode: 0o600 });
    }
    await writeFile(join(dir, "inventory.json"), JSON.stringify(saved, null, 2), { flag: "wx", mode: 0o600 });
    return { verified: saved.entries.length };
  }
  return { preflight, backup, restore };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, a, b] = process.argv.slice(2);
  const client = storage(process.env);
  if (command === "check") await client.preflight();
  else if (command === "backup") console.log(await client.backup(a, b));
  else if (command === "restore") console.log(await client.restore(a, b));
  else throw new Error("Expected check, backup or restore");
}
