// Read-only by default. Run separately from the writer so a missed run is visible.
import { restoreDrill, requireDrill } from "./restore-drill.mjs";
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { storage } from "./file-backup.mjs";
import { inventoryTime } from "./file-retention.mjs";

const DAY = 86400000;
const BATCH = 50;
const groups = ["daily", "monthly", "updates", "files", "other"];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const timestamp = ms => new Date(ms).toISOString().replaceAll(":", "").replace(".000Z", "Z");

function policy(env) {
  const mode = env.D1_RETENTION || "off";
  const id = env.D1_BACKUP_DATABASE_ID || "";
  if (!["off", "preview", "apply"].includes(mode)) throw Error("Use off, preview or apply for D1_RETENTION.");
  if (id && !uuid.test(id)) throw Error("Invalid D1_BACKUP_DATABASE_ID.");
  const days = {};
  for (const group of ["daily", "monthly", "updates"]) {
    const name = "D1_KEEP_" + group.toUpperCase() + "_DAYS";
    const raw = env[name];
    if (!raw) continue;
    if (!/^[1-9]\d{0,4}$/.test(raw) || Number(raw) < 35) throw Error(name + " must be 35 to 99999 whole days.");
    if (group === "updates" && !id) throw Error("Choose D1_BACKUP_DATABASE_ID before managing pre-update exports.");
    days[group] = Number(raw);
  }
  return { mode, id, days };
}

// Only recognize the exact names written by d1-backup.sh and selfUpdate.js.
// Legacy exports and backups of another installation never enter a deletion plan.
function classify(db, id, key) {
  if (key.startsWith(db + "/files/")) {
    const m = /^snapshots\/(\d{4}-\d\d-\d\dT\d{6}Z)\.json\.gz$/.exec(key.slice((db + "/files/").length));
    return { group: "files", ms: m && inventoryTime(m[1]) };
  }
  const local = key.slice(db.length + 1);
  if (key.startsWith(db + "/")) {
    const daily = /^daily\/(\d{4}-\d\d-\d\dT\d{6}Z)\.sql\.gz$/.exec(local);
    if (daily) return { group: "daily", ms: inventoryTime(daily[1]) };
    const month = /^monthly\/(\d{4}-\d\d)\.sql\.gz$/.exec(local);
    if (month) return { group: "monthly", ms: inventoryTime(month[1] + "-01T000000Z") };
  }
  if (id && key.startsWith(db + "-" + id + "-")) {
    const update = /^(\d{4})(\d\d)(\d\d)(T\d{6}Z)-before-\d{4}\.\d\d\.\d\d\.\d+\.sql$/.exec(local.slice(id.length + 1));
    if (update) return { group: "updates", ms: inventoryTime(update[1] + "-" + update[2] + "-" + update[3] + update[4]) };
  }
  return { group: "other" };
}

async function scan(store, id, now) {
  const { db } = store;
  const counts = Object.fromEntries(groups.map(g => [g, { count: 0, bytes: 0 }]));
  const sizes = new Map(), records = [];
  for (const prefix of [db + "/", db + "-"]) {
    for await (const row of store.list(prefix)) {
      const { key, size, etag, last_modified } = row;
      if (!key.startsWith(prefix) || sizes.has(key) || !Number.isSafeInteger(size) || size < 0)
        throw Error("Invalid or duplicate object in backup listing.");
      sizes.set(key, size);
      const { group, ms } = classify(db, id, key);
      counts[group].count++;
      counts[group].bytes += size;
      if (ms == null) continue;
      if (!size || ms > now) throw Error("Empty or future-dated backup in " + group + ".");
      records.push({ key, group, ms, size, etag, modified: Date.parse(last_modified) });
    }
  }
  records.sort((a, b) => b.ms - a.ms || a.key.localeCompare(b.key));
  return { counts, records, sizes };
}

export async function monitor(store, env, now = Date.now(), report = console.log, health = {}) {
  const { mode, id, days } = policy(env);
  const { counts, records, sizes } = await scan(store, id, now);
  const latest = group => records.find(r => r.group === group);
  const sql = latest("daily"), files = latest("files");
  const needsFiles = store.sources.length > 0;
  health.database=sql?.ms ?? null;
  health.filesConfigured=needsFiles;
  const dates = new Set(records.filter(r => r.group === "files").map(r => r.ms));
  const complete = records.find(r => r.group === "daily" && (!needsFiles || dates.has(r.ms)));
  const date = row => row ? new Date(row.ms).toISOString() : "none";
  const lines = ["## Backup status for " + store.db, "", "Latest daily SQL export — " + date(sql), "",
    "Latest file inventory — " + (needsFiles ? date(files) : "not configured"), "",
    "Latest matching set by timestamp — " + date(complete), "",
    "| Storage | Objects | Bytes |", "|---|---:|---:|"];
  for (const group of groups) lines.push(`| ${group} | ${counts[group].count} | ${counts[group].bytes} |`);
  if (!id) lines.push("", "Set D1_BACKUP_DATABASE_ID to separate pre-update exports from other objects.");
  await report(lines.join("\n"));
  if (!sql || now - sql.ms > 30 * 3600000) throw Error("Nightly database backup missing or more than 30 hours old.");
  const required = new Map();
  if (needsFiles) {
    if (complete !== sql) throw Error("The latest daily SQL export has no matching file inventory.");
    const stamp = timestamp(sql.ms);
    const inv = await store.inventory(stamp);
    if (inv?.stamp !== stamp || inv.db !== store.db || !Array.isArray(inv.entries) || !Array.isArray(inv.sources) ||
        inv.sources.length !== store.sources.length || !store.sources.every(s => inv.sources.includes(s)))
      throw Error("Latest file inventory does not match this database and its configured buckets.");
    // Only inventory metadata and object sizes are needed here. Restore verifies the actual bytes.
    for (const entry of inv.entries) {
      if (!entry || !store.sources.includes(entry.source) || !/^[a-f0-9]{64}$/.test(entry.version) ||
          !/^[a-f0-9]{64}$/.test(entry.digest) || !Number.isSafeInteger(entry.size))
        throw Error("Invalid inventory entry in the latest file backup.");
      const key = store.db + "/files/objects/" + entry.version + "/" + entry.digest;
      if (sizes.get(key) !== entry.size) throw Error("Archived file missing or wrong size in the latest file backup.");
      required.set(key, entry.size);
    }
    health.files=sql.ms;
    await report("Verified inventory references — " + inv.entries.length);
  }
  const newest = new Set(Object.keys(days).map(latest));
  const candidates = mode === "off" ? [] : records.filter(r => {
    if (!days[r.group] || newest.has(r)) return false;
    const cutoff = now - days[r.group] * DAY;
    return r.ms < cutoff && r.modified < cutoff && !!r.etag;
  }).reverse();
  const batch = candidates.slice(0, BATCH);
  await report(`SQL retention **${mode}** — ${candidates.length} eligible, ${batch.length} in this batch (${batch.reduce((a, r) => a + r.size, 0)} bytes).`);
  for (const row of batch) await report("- " + row.key);
  if (mode === "apply" && batch.length) {
    requireDrill(env,store.db,now);
    if (batch.some(r => r.group === "updates")) await store.verifyDatabase(id);
    const again = await scan(store, id, now);
    for (const [key, size] of required)
      if (again.sizes.get(key) !== size) throw Error("Archived files changed. Run the check again.");
    if (JSON.stringify(again.records) !== JSON.stringify(records)) throw Error("Backup listing changed. Run the check again.");
    // Never retry a DELETE with an uncertain result. Re-plan on the next run.
    for (const row of batch) await store.remove(row.key);
    await report("SQL backups removed — " + batch.length);
  }
  return { counts, mode, batch };
}

export async function run(env, send, now=Date.now(), log = console.log) {
  const db = env.DATABASE || "opendecodesk-db";
  // Opt in with a separate private bucket. Neither the app nor the owner
  // dashboard needs credentials for reading or changing real backup files.
  const target=env.D1_HEALTH_BUCKET;
  if(target && (target===(env.BACKUP_BUCKET || "opendecodesk-db-backups") ||
     env.R2_BACKUP_BUCKETS?.split(",").map(s=>s.trim()).includes(target)))
    throw Error("Choose a separate private bucket for backup status.");
  const health={checked:now,database:null,files:null,filesConfigured:false,drill:restoreDrill(env,db,now),ok:false};
  const report = async message => {
    log(message);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, message + "\n\n");
  };
  try {
    const store = await storage(env, send).archive(db);
    await monitor(store, env, now, report, health);
    health.ok=true;
  }
  catch (error) {
    await report("**Backup check failed.** Review the job log. Check the nightly backup schedule, configured buckets and credentials before relying on this recovery point.");
    throw error;
  } finally {
    if(target) await storage({...env,BACKUP_BUCKET:target},send).publishHealth(health);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.env).catch(error => {
    console.error("Backup check failed. " + error.message);
    process.exitCode = 1;
  });
}
