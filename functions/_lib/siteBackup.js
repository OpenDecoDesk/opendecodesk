// The website's own database backup, for approving a desktop migration without copying details out of Cloudflare.
// Update now (selfUpdate.js) already saves a full export in the site's R2 bucket. This finds the newest one from the
// last 24 hours, or makes one with the same steps under its own run ("webBackupRun"), so neither disturbs the other.
// Only its time and size leave this file: never the bucket, the file name, a download link or a key.
import { isDesktopEdition } from "./hostConfig.js";
import { BACKUP_MAX_AGE_MS } from "./hybridReadiness.js";
import { SELF_UPDATE_RUN_KEY, BACKUP_BUCKET, DATABASE_NAME, STEP_LOCK_MS, EXPORT_LOCK_MS, cloudflareCfg, runLeft_, suCf_, suErr_, suParse_, suReadRaw_, suStepBackup_, suStepExport_, suSwap_, suTimed_, suPrivateBackup_, suDatabase_ } from "./selfUpdate.js";

export const SITE_BACKUP_RUN_KEY = "webBackupRun";
const LOOK_MS = 10000;   // the approval page waits for the whole look, so it is a short one
const running = run => !!run && ["backup", "export"].includes(run.phase);

// The update's steps word their refusals for an update, and some pass on Cloudflare's own text or name the bucket. The
// page gets these instead. The original goes to the log.
const KEY_ = "make the key again in Settings → Setup questions → Connect Cloudflare, then try again.";
const SAY = {
  cloudflare_unavailable: "Cloudflare didn't answer in time. Try the backup again in a minute.",
  timeout: "Cloudflare didn't answer in time. Try the backup again in a minute.",
  database_mismatch: "Cloudflare's settings for this Worker point at a different database. Check the Worker name and its DB binding in Cloudflare, then try again.",
  no_database: "This Worker needs a D1 database bound as DB. Check its bindings in Cloudflare, then try again.",
  worker_settings: "Cloudflare couldn't read this Worker's settings. Check the Worker name and key in Settings → Setup questions → Connect Cloudflare.",
  d1_permission: "The Cloudflare key saved on this site needs D1 permission: " + KEY_,
  d1_error: "Cloudflare couldn't back up the database. Try again in a minute.",
  export_failed: "Cloudflare couldn't export the database. Try again in a minute.",
  r2_off: "Backups are saved on R2 (Cloudflare's file storage), which isn't switched on for this Cloudflare account. Open R2 in Cloudflare's menu and switch it on, then try again. It asks for a payment method. Small backups stay within the free allowance.",
  r2_failed: "Cloudflare couldn't prepare R2 storage for the backup. If it keeps happening, the key may need R2 permission: " + KEY_,
  backup_privacy: "Check R2 permissions, disable r2.dev and remove custom domains from the backup bucket before retrying.",
  backup_failed: "The backup couldn't be saved in R2 storage. If it keeps happening, the key may need R2 permission: " + KEY_,
};
const say = e => SAY[e?.code] || "The backup didn't finish. Try again.";
const UNCHECKED = "Couldn't check the last backup with Cloudflare.";

// A time limit (suTimed_) ends when an answer starts. Reading Cloudflare's short answers whole keeps a stalled one inside
// it. The export itself, on another address, is still streamed.
const whole = f => async (url, init) => {
  const r = await (f || fetch)(url, init);
  if (!String(url).startsWith("https://api.cloudflare.com/")) return r;
  const text = await r.text();
  return new Response([204, 205, 304].includes(r.status) ? null : text, { status: r.status, headers: r.headers });
};

function saved(run, now) {
  const b = run?.backup, at = Date.parse(b?.at);
  if (!b || typeof b.key !== "string" || !run.dbId || !b.key.startsWith(DATABASE_NAME + "-" + run.dbId + "-") || b.bucket !== BACKUP_BUCKET ||
      !Number.isSafeInteger(b.bytes) || b.bytes < 1 || !(at <= now) || now - at > BACKUP_MAX_AGE_MS) return null;
  return { at: new Date(at).toISOString(), bytes: b.bytes, key: b.key, dbId: run.dbId };
}

/**
 * siteBackup(env, hostname, { at }) → { backup: { at, bytes } | null, canMake, problem }
 * The newest backup this site made of the database it is using now (or the one made at `at`), once Cloudflare confirms
 * the file is still there at its full size. canMake: a Cloudflare account is connected. Never throws, and answers within
 * LOOK_MS: approving must work without Cloudflare.
 */
export async function siteBackup(env, hostname, opts = {}) {
  const cfg = isDesktopEdition(env) ? null : cloudflareCfg(env, hostname);
  if (!cfg) return { backup: null, canMake: false, problem: null };
  const none = problem => ({ backup: null, canMake: true, problem });
  let timer;
  try {
    const now = opts.now || Date.now(), limit = opts.timeoutMs || LOOK_MS;
    const runs = await Promise.all([SITE_BACKUP_RUN_KEY, SELF_UPDATE_RUN_KEY].map(async k => suParse_(await suReadRaw_(env.DB, k))));
    const found = runs.map(r => saved(r, now)).filter(b => b && (opts.at === undefined || b.at === opts.at))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    if (!found.length) return none(null);
    const late = new Promise(done => { timer = setTimeout(() => done(none(UNCHECKED)), limit); });
    return await Promise.race([confirm(env, cfg, found, suTimed_(whole(opts.fetch), limit), none).catch(e => {
      console.error("Looking for the site's backup failed:", e && (e.message || e.name));
      return none(["database_mismatch","backup_privacy"].includes(e?.code) ? say(e) : UNCHECKED);
    }), late]);
  } catch (e) {
    console.error("Looking for the site's backup failed:", e && (e.message || e.name));
    return none(UNCHECKED);
  } finally { clearTimeout(timer); }
}
async function confirm(env, cfg, found, f, none) {
  // A database copied to another site brings the first site's records with it, and a Worker name can point at the wrong
  // site. A mark written here and read back through Cloudflare shows that both are the same database.
  const id = crypto.randomUUID(), key = "webBackupCheck:" + id;
  let dbId;
  await suSwap_(env.DB, key, null, { id });
  try { dbId = await suDatabase_(f, cfg, { id, phase: "backup" }, key); }
  finally { await env.DB.prepare("DELETE FROM global_settings WHERE key = ?").bind(key).run(); }
  await suPrivateBackup_(f, cfg);
  for (const b of found.filter(x => x.dbId === dbId)) {
    const r = await suCf_(f, cfg.token, "GET", `/accounts/${cfg.accountId}/r2/buckets/${BACKUP_BUCKET}/objects?per_page=2&prefix=${encodeURIComponent(b.key)}`);
    if (!r.ok || !Array.isArray(r.data.result)) return none(UNCHECKED);
    if (r.data.result.some(o => o?.key === b.key && o.size === b.bytes)) return { backup: { at: b.at, bytes: b.bytes }, canMake: true, problem: null };
  }
  return none(null);
}

const view = (run, more) => ({ id: run.id, running: running(run), error: run.phase === "failed" ? run.error : null, ...more });

/**
 * makeSiteBackup(env, { id, hostname }) starts a backup (no id), or does the next step of the one with that id.
 * → { id, running, error, busy }. Call again with the id while running. A step that fails is saved on the run.
 */
export async function makeSiteBackup(env, req = {}, opts = {}) {
  const now = () => opts.now || Date.now(), stamp = ms => new Date(ms).toISOString();
  if (isDesktopEdition(env)) throw suErr_("Back up the web database on the website.");
  const cfg = cloudflareCfg(env, req.hostname);
  if (!cfg) throw suErr_("Connect your Cloudflare account first (Settings → Setup questions → Connect Cloudflare).", "needs_cloudflare");
  const raw = await suReadRaw_(env.DB, SITE_BACKUP_RUN_KEY), run = suParse_(raw);
  if (!req.id) {
    if (running(run) && !runLeft_(run, now())) return view(run);   // pressed twice, or on another computer: the same one
    // Update now may still start during this backup. Cloudflare refuses or queues the second export, and either can be retried.
    const update = suParse_(await suReadRaw_(env.DB, SELF_UPDATE_RUN_KEY));
    if (running(update) && !runLeft_(update, now())) throw suErr_("Update now is backing up the database. Wait for it to finish, then reload this page.", "running");
    const next = { id: crypto.randomUUID(), phase: "backup", target: "hybrid", startedAt: stamp(now()), updatedAt: stamp(now()) };
    // The last backup stays usable until this one is saved.
    if (run?.backup) { next.backup = run.backup; next.dbId = run.dbId; }
    if (!(await suSwap_(env.DB, SITE_BACKUP_RUN_KEY, raw, next))) throw suErr_("Another backup just started. Try again.", "running");
    return view(next, { started: true });
  }
  if (!run || run.id !== req.id) throw suErr_("Another backup was started. Reload the page.", "no_run");
  if (!running(run)) return view(run);
  if (run.busyUntil && Date.parse(run.busyUntil) > now()) return view(run, { busy: true });
  const claimed = { ...run, busyUntil: stamp(now() + (run.phase === "export" ? EXPORT_LOCK_MS : STEP_LOCK_MS)), updatedAt: stamp(now()) };
  if (runLeft_(run, now())) { delete claimed.busyUntil; Object.assign(claimed, { phase: "failed", error: "The backup stopped part-way. Try again." }); }
  if (!(await suSwap_(env.DB, SITE_BACKUP_RUN_KEY, raw, claimed))) return view(run, { busy: true });
  if (!running(claimed)) return view(claimed);
  let next = { ...claimed };
  try {
    const io = { ...opts, fetch: whole(opts.fetch) }, f = suTimed_(io.fetch, opts.timeoutMs);
    if (run.phase === "backup") next = await suStepBackup_(f, cfg, next, { ...io, runKey: SITE_BACKUP_RUN_KEY });
    else {
      await suDatabase_(f, cfg, run, SITE_BACKUP_RUN_KEY);
      next = await suStepExport_(f, cfg, next, io, now);
      if (next.phase !== "export") next.phase = "done";
    }
  } catch (e) {
    console.error("Site backup: step " + run.phase + " failed:", e && (e.message || e.name));
    Object.assign(next, { phase: "failed", error: say(e) });
  }
  delete next.busyUntil;
  next.updatedAt = stamp(now());
  if (await suSwap_(env.DB, SITE_BACKUP_RUN_KEY, JSON.stringify(claimed), next)) return view(next);
  const now_ = suParse_(await suReadRaw_(env.DB, SITE_BACKUP_RUN_KEY));   // it outlasted its lock and moved on without this step
  return now_ && now_.id === run.id ? view(now_) : view({ ...next, phase: "failed", error: "Another backup was started. Reload the page." });
}
