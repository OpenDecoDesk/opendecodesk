// Incremental companion to d1-backup.sh. Only the final inventory marks a complete snapshot.
// Restore to a new local directory. Remote object names are data, never local paths.
import { inventoryTime, retention } from "./file-retention.mjs";
import { createHash, randomUUID } from "node:crypto";
import { get } from "node:https";
import { mkdir, writeFile, readFile, lstat, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

class TemporaryRequestError extends Error {}
const guide = "https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/file-retention.md";
const week = 7 * 86400000;

function retentionWarning(mode) {
  if (mode && !["off", "preview", "apply"].includes(mode))
    return `Unrecognized R2_FILE_RETENTION value ${JSON.stringify(mode)}. Use off, preview or apply. Cleanup skipped.`;
}

function warn(message) {
  // Keep a mistyped variable on one line, including in GitHub Actions annotations.
  const text = (message + " See " + guide).replaceAll("\r", " ").replaceAll("\n", " ");
  console.warn(process.env.GITHUB_ACTIONS === "true" ? "::warning::" + text.replaceAll("%", "%25") : "Warning: " + text);
}

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const check = (ok, why) => { if (!ok) throw new Error(why); };
const cleanTag = tag => String(tag || "").replace(/^"|"$/g, "");
const objectPath = key => {
  const parts = key.split("/");
  check(parts.every(p => p && p !== "." && p !== ".."), "Unsupported R2 object path");
  return "objects/" + parts.map(encodeURIComponent).join("/");
};

// fetch automatically decodes Content-Encoding, even when the request asked for
// identity. Read source objects as stored, so the inventory describes the exact bytes.
export function rawObject(url, init, open = get) {
  return new Promise((resolve, reject) => {
    open(url, { headers: init.headers, signal: init.signal }, res => {
      // A 304 or 204 cannot have a Response body.
      const empty = [204, 205, 304].includes(res.statusCode);
      if (empty) res.resume();
      resolve(new Response(empty ? null : res, { status: res.statusCode, headers: res.headers }));
    }).on("error", reject);
  });
}

export function storage(env, send = fetch, sleep = pause) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, BACKUP_BUCKET: dest = "opendecodesk-db-backups" } = env;
  const bucket = b => /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(b);
  check(account && token && bucket(dest), "Set Cloudflare credentials and a valid private backup bucket");
  const root = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) + "/r2/buckets/";
  async function request(b, path, body, binary = false, method = body ? "PUT" : "GET", optional = false) {
    const transport = binary && b !== dest && send === fetch ? rawObject : send;
    return cloudflareRequest(root + b + "/" + path, {
      method, body, binary, optional, transport, path, label: "R2 request failed for " + b,
    });
  }
  async function cloudflareRequest(url, { method, body, binary, optional, transport = send, path, label, timeout = 120000 }) {
    const headers = { Authorization: "Bearer " + token, "Accept-Encoding": "identity" };
    if (body) headers["Content-Type"] = "application/octet-stream";
    // Retry reads and repeatable archive uploads. Replan cleanup on the next run after a failed deletion.
    for (let attempt = 0; ; attempt++) {
      if (send === fetch) await sleep(300);
      let delay = 1000 * 2 ** attempt;
      let failure;
      try {
        const r = await transport(url, { method, headers, body,
          redirect: "error", signal: AbortSignal.timeout(timeout) });
        if (r.ok) return binary ? { headers: r.headers, data: Buffer.from(await r.arrayBuffer()) } : await r.json();
        await r.body?.cancel();
        if (optional && r.status === 404) return null;
        failure = new Error(label + " (HTTP " + r.status + ")");
        if (![408, 429].includes(r.status) && r.status < 500) throw failure;
        const after = r.headers.get("retry-after");
        if (after) {
          const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
          if (ms > delay) delay = ms;
        }
      } catch (e) {
        if (!["TimeoutError", "AbortError", "TypeError"].includes(e.name) &&
            !["ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"].includes(e.code)) throw e;
        failure = e;
      }
      if (method === "DELETE") throw new TemporaryRequestError("Could not delete " + path + ". " + failure.message, { cause: failure });
      if (attempt >= 3 || delay > 120000)
        throw new TemporaryRequestError(failure.message, { cause: failure });
      await sleep(delay);
    }
  }
  async function api(b, path, body) {
    const data = await request(b, path, body);
    check(data.success === true, "R2 rejected a request for " + b);
    return data;
  }
  async function* list(b, prefix = "") {
    const params = new URLSearchParams({ per_page: "1000" });
    if (prefix) params.set("prefix", prefix);
    const seen = new Set();
    for (;;) {
      const { result, result_info: info } = await api(b, "objects?" + params);
      check(Array.isArray(result) && (info?.is_truncated == null || typeof info.is_truncated === "boolean"), "Incomplete R2 listing");
      yield* result;
      if (info?.is_truncated === false) return;
      if (info?.is_truncated == null && !info?.cursor) {
        check(result.length < (info?.per_page || 1000), "Full R2 page without a continuation marker");
        return;
      }
      check(info.cursor && !seen.has(info.cursor), "Missing or repeated R2 cursor");
      seen.add(info.cursor);
      params.set("cursor", info.cursor);
    }
  }
  async function destination() {
    const managed = (await api(dest, "domains/managed")).result;
    if (managed?.enabled === true) throw Object.assign(new Error("Disable r2.dev on the backup bucket"), { code: "PUBLIC_BUCKET" });
    const custom = (await api(dest, "domains/custom")).result;
    if (custom?.domains?.length) throw Object.assign(new Error("Remove custom domains from the backup bucket"), { code: "PUBLIC_BUCKET" });
    check(managed?.enabled === false && Array.isArray(custom?.domains), "Cannot verify backup bucket privacy");
  }
  async function preflight() {
    await destination();
    const sources = env.R2_BACKUP_BUCKETS?.split(",").map(s => s.trim());
    check(sources?.every(bucket) && new Set(sources).size === sources.length && !sources.includes(dest),
      "Set R2_BACKUP_BUCKETS to distinct source buckets, excluding the backup bucket");
    return sources;
  }
  // One small record per database, outside the inventories and archived files.
  // Only the first interruption and a subsequent successful apply need a write.
  async function trackCleanup(base, stamp, interrupted) {
    const path = objectPath(base + "cleanup-status.json");
    const stored = await request(dest, path, undefined, true, "GET", true);
    const state = stored ? JSON.parse(stored.data) : { since: null };
    check(state && Object.keys(state).length === 1 && (state.since === null ||
      (typeof state.since === "string" && inventoryTime(state.since) <= inventoryTime(stamp))), "Invalid cleanup status");
    const since = state.since;
    const next = interrupted ? since ?? stamp : null;
    if (since !== next) await api(dest, path, Buffer.from(JSON.stringify({ since: next })));
    return next && inventoryTime(stamp) - inventoryTime(next) >= week ? next : null;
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
        const label = JSON.stringify(source + "/" + o.key);
        if (o.key.endsWith("/") && o.size === 0) continue; // dashboard folder marker
        check(o.key.split("/").every(p => p && p !== "." && p !== ".."), "Unsupported object path " + label);
        const tag = cleanTag(o.etag);
        check(tag && Number.isSafeInteger(o.size) && o.size >= 0 && o.size <= 300000000, "Missing version or unsupported file size (maximum 300 MB) for " + label);
        const version = hash(JSON.stringify([source, o.key, tag, o.size]));
        let digest = existing.get(version)?.digest;
        if (!digest || existing.get(version).size !== o.size) {
          const { headers, data } = await request(source, objectPath(o.key), undefined, true);
          check(cleanTag(headers.get("etag")) === tag && data.length === o.size, "File changed during backup: " + label + ". Run again.");
          digest = hash(data);
          await api(dest, objectPath(objects + version + "/" + digest), data);
          copied++;
        }
        entries.push({ source, key: o.key, size: o.size, version, digest, http: o.http_metadata, custom: o.custom_metadata });
      }
    }
    const inventory = base + "snapshots/" + stamp + ".json.gz";
    await api(dest, objectPath(inventory), gzipSync(JSON.stringify({ db, stamp, sources, entries })));
    const result = { inventory, copied, total: entries.length };
    const mode = env.R2_FILE_RETENTION;
    const warning = retentionWarning(mode);
    if (warning) result.retention = { status: "skipped", warning };
    else if (mode && mode !== "off") {
      let interrupted;
      const plan = await retention({
        db, stamp, mode, list: prefix => list(dest, prefix),
        async read(key) {
          const { data } = await request(dest, objectPath(key), undefined, true);
          return JSON.parse(gunzipSync(data));
        },
        async remove(key) {
          const r = await request(dest, objectPath(key), undefined, false, "DELETE");
          check(r.success === true, "R2 refused cleanup of " + key);
        },
      }).catch(error => {
        // Inventory reads wrap transport errors with the affected key. Never
        // downgrade a malformed inventory, missing object or permission failure.
        if (!(error instanceof TemporaryRequestError || error.cause instanceof TemporaryRequestError))
          throw new Error(`File backup saved at ${inventory}. Retention failed. ${error.message} See ${guide}`, { cause: error });
        interrupted = error;
      });
      if (mode === "apply") {
        let since;
        try { since = await trackCleanup(base, stamp, interrupted); }
        catch (error) {
          throw new Error(`File backup saved at ${inventory}. Cannot track cleanup. ${error.message} See ${guide}`, { cause: error });
        }
        if (since) throw new Error(`File backup saved at ${inventory}. Cleanup unfinished for at least 7 days (since ${since}). ${interrupted.message} See ${guide}`, { cause: interrupted });
      }
      result.retention = interrupted ? {
        mode, status: "unfinished",
        warning: "Cleanup unfinished. " + interrupted.message + ". Cleanup will be planned again after the next successful backup.",
      } : plan;
    }
    return result;
  }
  async function restore(inventory, dir) {
    const match = /^([a-zA-Z0-9_-]+)\/files\/snapshots\/(\d{4}-\d\d-\d\dT\d{6}Z)\.json\.gz$/.exec(inventory);
    check(match && dir, "Supply the snapshot key and a new recovery directory");
    const { data: raw } = await request(dest, objectPath(inventory), undefined, true);
    const saved = JSON.parse(gunzipSync(Buffer.from(raw)));
    check(saved.db === match[1] && saved.stamp === match[2] && Array.isArray(saved.entries), "Invalid file inventory");
    // A partial recovery belongs to one exact inventory, even if its key is later reused.
    const marker = join(dir, ".recovering");
    const completed = join(dir, "inventory.json");
    const identity = hash(raw);
    const stat = file => lstat(file).catch(e => { if (e.code !== "ENOENT") throw e; });
    const folder = await stat(dir);
    if (folder) {
      check(folder.isDirectory() && !(await stat(completed)) && (await stat(marker))?.isFile() &&
        await readFile(marker, "utf8") === identity, "EEXIST: choose a new directory or the matching partial recovery");
    } else {
      await mkdir(dir, { mode: 0o700 });
      await writeFile(marker, identity, { flag: "wx", mode: 0o600 });
    }
    for (const { version, digest, size } of saved.entries) {
      check([version, digest].every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)), "Invalid object reference");
      const key = saved.db + "/files/objects/" + version + "/" + digest;
      const file = join(dir, version);
      const prior = await stat(file);
      if (prior) {
        check(prior.isFile(), "Unexpected path in recovery directory");
        if (prior.size === size && hash(await readFile(file)) === digest) continue;
      }
      const { data } = await request(dest, objectPath(key), undefined, true);
      check(data.length === size && hash(data) === digest, "Backup file failed verification");
      if (prior) await unlink(file);
      await writeFile(file, data, { flag: "wx", mode: 0o600 });
    }
    const temp = join(dir, ".inventory-" + randomUUID());
    await writeFile(temp, JSON.stringify(saved, null, 2), { flag: "wx", mode: 0o600 });
    await rename(temp, completed);
    await unlink(marker);
    return { verified: saved.entries.length };
  }
  // Scope monitoring to the same private destination as the nightly backup.
  async function archive(db) {
    check(/^[a-zA-Z0-9_-]+$/.test(db), "Invalid database name");
    let sources = [];
    if (env.R2_BACKUP_BUCKETS) sources = await preflight();
    else await destination();
    return {
      db, sources,
      list: prefix => list(dest, prefix),
      async verifyDatabase(id) {
        const uri = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) +
          "/d1/database/" + encodeURIComponent(id);
        const data = await cloudflareRequest(uri, {
          method: "GET", label: "D1 database identity check failed", timeout: 30000,
        });
        check(data.success && data.result?.uuid === id && data.result.name === db, "D1 database ID and name could not be verified.");
      },
      async inventory(stamp) {
        const key = db + "/files/snapshots/" + stamp + ".json.gz";
        const { data } = await request(dest, objectPath(key), undefined, true);
        return JSON.parse(gunzipSync(data));
      },
      async remove(key) {
        const r = await request(dest, objectPath(key), undefined, false, "DELETE");
        check(r.success === true, "R2 refused SQL cleanup of " + key);
      },
    };
  }
  async function publishHealth(status) {
    await destination();
    await api(dest,objectPath("website-backup-health.json"),Buffer.from(JSON.stringify(status)));
  }
  return { destination, preflight, backup, restore, archive, publishHealth };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, a, b] = process.argv.slice(2);
  const client = storage(process.env);
  if (command === "destination") {
    try { await client.destination(); }
    catch (e) { console.error(e.message); process.exitCode = e.code === "PUBLIC_BUCKET" ? 2 : 1; }
  }
  else if (command === "check") {
    await client.preflight();
    const warning = retentionWarning(process.env.R2_FILE_RETENTION);
    if (warning) warn(warning);
    console.log("Both domain checks passed and the source bucket names are valid.");
  }
  else if (command === "backup") {
    const result = await client.backup(a, b);
    if (result.retention?.warning) {
      warn("File backup saved at " + result.inventory + ". " + result.retention.warning);
      console.log({ inventory: result.inventory, copied: result.copied, total: result.total, cleanup: result.retention.status });
    } else console.log(result);
  }
  else if (command === "restore") console.log(await client.restore(a, b));
  else throw new Error("Expected check, backup or restore");
}
