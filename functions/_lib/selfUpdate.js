// One-click update for the web version (Global settings → Updates → Update now). An Admin connects the site's own copy
// on GitHub once (a fine-grained token that can write to that one repository), and from then on "Update now":
//
//   1. backup   makes the backups bucket on R2 if it isn't there (R2 switched off on the account stops here, with how
//               to switch it on), finds the database, and asks D1 Time Travel for a restore point (a bookmark);
//   2. export   has D1 export the whole database as SQL and saves the file in that bucket;
//   3. plan     compares three trees by their blob ids — the release this site runs, the new release, and the copy —
//               and works out the files to bring over. Files the owner changed are listed and left alone unless the
//               Admin says to replace them; wrangler.toml (the copy's own settings) and .github/ are never touched,
//               and a release that changes wrangler.toml is left to be done by hand;
//   4. copy     copies those files' contents from the public repository into the copy (a few each request);
//   5. commit   makes one commit on the copy's branch, which only goes in if nothing else was pushed meanwhile.
//
// Cloudflare's build of the copy (Workers Builds, set up by the Deploy button) then runs `npm run deploy`: new
// migrations (with their own Time Travel restore point) and the new code. The page waits for the site to report the
// new version. Each step is its own request, so no request makes more than about 40 calls out (the free plan allows
// 50), and the run's state is kept in global_settings ("webUpdateRun"); two tabs can't run a step at the same time.
// Nothing here runs on the desktop program (it has its own updater) or on a dev build. Keys never leave the server
// and are never logged; the GitHub token is a Worker secret (GITHUB_UPDATE_TOKEN), saved with the Cloudflare key.
import { verifyBackupDestination } from "./backupPrivacy.js";
import { WEB_VERSION } from "./version.js";
import { isDesktopEdition } from "./hostConfig.js";
import { parseWebVersion, webVersionText, compareWebVersions, getLastUpdateCheck, getUpdateCheckSetting, UPDATE_TAG_PREFIX } from "./updateCheck.js";
import { putWorkerSecrets, deleteWorkerSecrets, ensureR2Buckets, workersDevParts } from "./cloudflareSetup.js";

export const UPSTREAM_REPO = "OpenDecoDesk/opendecodesk";
export const SELF_UPDATE_RUN_KEY = "webUpdateRun";       // global_settings: the run in progress (or the last one)
export const SELF_UPDATE_COPY_KEY = "webUpdateCopy";     // global_settings: { repo, branch, connectedAt, last4 }
export const SELF_UPDATE_TOKEN_SECRET = "GITHUB_UPDATE_TOKEN";
export const BACKUP_BUCKET = "opendecodesk-db-backups";  // the bucket scripts/d1-backup.sh uses too
export const DATABASE_NAME = "opendecodesk-db";          // wrangler.toml's database_name
export const SKIPPED_PATHS = ["wrangler.toml"];          // the copy's own settings (its database id is in it)
export const SKIPPED_PREFIXES = [".github/"];             // the Deploy button's copy has no .github folder
export const FILES_PER_STEP = 15;                        // two calls each: read from the release, write to the copy
// …and no more than about this many bytes of files in one step (always at least one file), so a step of big files
// stays within a Worker request's CPU time on the free plan (public/admin.js alone is a few MB).
export const COPY_BYTES_PER_STEP = 1000000;
export const EXPORT_WAIT_MS = 20000;
export const EXPORT_MOVE_MS = 120000;                    // the time limit for downloading the export and saving it to R2                     // how long one request waits for D1's export before handing back
export const STEP_LOCK_MS = 90000;                       // a step taken longer than this is treated as abandoned
export const EXPORT_LOCK_MS = EXPORT_WAIT_MS + 2 * EXPORT_MOVE_MS + 40000;   // …the export's: D1's wait, the file down and up again
export const STALE_RUN_MS = 6 * 60 * 60 * 1000;          // a run waiting on Cloudflare or on an answer: started over after this
export const LEFT_RUN_MS = 15 * 60 * 1000;               // a run between steps, untouched this long, has stopped (runLeft_)
export const TOKEN_SETTLE_MS = 5 * 60 * 1000;            // how long after connecting a site may still be without the new token
export const BACKUP_FRESH_MS = 90 * 60 * 1000;           // a commit waits for a new backup when the run's is older than this; longer than GITHUB_WAIT_MAX_MS
export const LIMITED_RUN_MS = 12 * 60 * 60 * 1000;       // a run still held up by GitHub's limits after this ends
export const GITHUB_API = "https://api.github.com";
export const GITHUB_WAIT_MS = 60 * 1000;                 // GitHub asks for a wait without saying how long
export const GITHUB_WAIT_MAX_MS = 65 * 60 * 1000;        // its limits are by the hour
const SU_CF_API = "https://api.cloudflare.com/client/v4";
const SU_CALL_MS = 15000;
const SU_PHASES = ["backup", "export", "plan", "conflicts", "copy", "commit", "deploying", "failed", "cancelled"];

// A pre-filled fine-grained token form: Contents read and write, a year. GitHub can't pre-select the repository.
export function githubTokenLink() {
  return "https://github.com/settings/personal-access-tokens/new?name=" + encodeURIComponent("OpenDecoDesk updates") +
    "&description=" + encodeURIComponent("Lets the OpenDecoDesk site commit a new release into its own copy. Choose only that repository.") +
    "&expires_in=365&contents=write";
}

export function suErr_(message, code) { const e = new Error(message); e.userFacing = true; if (code) e.code = code; return e; }

// A fetch with a time limit (the request is aborted after it).
export function suTimed_(f, ms) {
  const limit = Number(ms) > 0 ? Number(ms) : SU_CALL_MS;
  return (url, init = {}) => new Promise((resolve, reject) => {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = setTimeout(() => { reject(suErr_("No answer within " + Math.round(limit / 1000) + " seconds. Try again in a minute.", "timeout")); if (ctrl) ctrl.abort(); }, limit);
    Promise.resolve().then(() => (f || fetch)(url, Object.assign({}, init, ctrl ? { signal: ctrl.signal } : {})))
      .then((r) => { clearTimeout(timer); resolve(r); }, (e) => { clearTimeout(timer); reject(e); });
  });
}
const suSleep_ = (ms) => new Promise(r => setTimeout(r, ms));

// ---- GitHub ----------------------------------------------------------------------------------------------------------
const suGhHeaders_ = (token, json) => Object.assign({ "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "OpenDecoDesk" },
  token ? { "Authorization": "Bearer " + token } : {}, json ? { "Content-Type": "application/json" } : {});
async function suGh_(f, token, method, path, body) {
  const res = await f(GITHUB_API + path, { method, headers: suGhHeaders_(token, !!body), body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data, headers: res.headers };
}
const suGhWhy_ = (r) => (r.data && r.data.message ? String(r.data.message).slice(0, 200) : "HTTP " + r.status);
// GitHub asks to wait, with 403 or 429: the hour's requests are used up (x-ratelimit-remaining 0, until x-ratelimit-reset),
// or too many came close together (a "secondary" limit, with retry-after or nothing but its message). Neither says
// anything about the token. → how long to wait, in ms, or 0 when it isn't that.
const SU_LOGINS_RE = /login attempts exceeded/i;   // 403 after many tries with a token that isn't right: no limit on requests
function suGhWait_(r, now = Date.now()) {
  if (r.status !== 403 && r.status !== 429) return 0;
  const head = (k) => { const v = r.headers && typeof r.headers.get === "function" ? r.headers.get(k) : null; return v == null || v === "" ? NaN : Number(v); };
  const why = String((r.data && r.data.message) || ""), after = head("retry-after"), used = head("x-ratelimit-remaining") === 0, reset = head("x-ratelimit-reset");
  const limited = r.status === 429 || !Number.isNaN(after) || /rate limit|abuse detection|too many requests/i.test(why) || (used && !/not accessible/i.test(why));
  if (!limited || SU_LOGINS_RE.test(why)) return 0;
  const ms = after >= 0 ? after * 1000 : used && reset > 0 ? reset * 1000 - now + 5000 : GITHUB_WAIT_MS;
  return Math.min(Math.max(ms, 5000), GITHUB_WAIT_MAX_MS);
}
function suGhLimited_(ms) {
  const minutes = Math.ceil(ms / 60000);
  const e = suErr_(`GitHub is limiting how many requests this site may make just now. That doesn't mean anything is wrong with the token. Try again in ${minutes === 1 ? "a minute" : minutes + " minutes"}.`, "github_limit");
  e.waitMs = ms;
  return e;
}
const suGhRefused_ = (r, what) => suGhWait_(r) ? suGhLimited_(suGhWait_(r)) : SU_LOGINS_RE.test(suGhWhy_(r)) ? suErr_("GitHub is refusing sign-ins for a while, after too many with a token it didn't accept. The token may have expired or been deleted: look at it on GitHub, make a new one if so, and connect again in a few minutes.", "github_token")
  : r.status === 401 ? suErr_("GitHub didn't accept the token (it may have expired or been deleted). Make a new one and connect again.", "github_token")
  : r.status === 403 || r.status === 404 ? suErr_(`The token can't ${what}. It needs this one repository chosen and Contents set to Read and write. Make a new one and connect again.`, "github_permission")
  : suErr_(`GitHub refused to ${what}: ${suGhWhy_(r)}.`, "github_error");

const SU_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;   // owner/name, as GitHub allows them
// "https://github.com/me/shop", "github.com/me/shop.git", "me/shop" → "me/shop"; "" for anything else.
export function cleanRepoName(raw) {
  const s = String(raw || "").trim().replace(/^https?:\/\//i, "").replace(/^github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return SU_REPO_RE.test(s) ? s : "";
}
const suSameRepo_ = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const suEncPath_ = (p) => String(p).split("/").map(encodeURIComponent).join("/");

// The version written in a version.js file's text, or null.
export function versionInSource(text) {
  const m = /export const WEB_VERSION = "([^"]*)"/.exec(String(text || ""));
  return m ? m[1] : null;
}
function suFromBase64Text_(b64) {
  const bin = atob(String(b64 || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// A recursive tree → Map(path → { mode, sha }) of its files (blobs and links; folders and submodules left out).
async function suTreeFiles_(f, token, repo, treeish) {
  const r = await suGh_(f, token, "GET", `/repos/${repo}/git/trees/${encodeURIComponent(treeish)}?recursive=1`);
  if (!r.ok || !r.data || !Array.isArray(r.data.tree)) {
    if (r.status === 404 && suSameRepo_(repo, UPSTREAM_REPO)) throw suErr_(`The release ${treeish} wasn't found on GitHub.`, "no_release");
    throw suGhRefused_(r, "read " + repo);
  }
  if (r.data.truncated) throw suErr_("GitHub sent only part of the file list. Update by hand this time.", "truncated");
  const files = new Map();
  for (const e of r.data.tree) if (e && e.type === "blob" && typeof e.path === "string" && typeof e.sha === "string")
    files.set(e.path, { mode: String(e.mode || "100644"), sha: e.sha, ...(Number(e.size) >= 0 ? { size: Number(e.size) } : {}) });
  return { files, sha: r.data.sha };
}

const suSkipped_ = (p) => SKIPPED_PATHS.includes(p) || SKIPPED_PREFIXES.some(x => p.startsWith(x));
const suSame_ = (a, b) => (!a && !b) || (!!a && !!b && a.sha === b.sha && a.mode === b.mode);

/**
 * planFiles(oldFiles, newFiles, copyFiles) — what to change in the copy to bring it from the old release to the new one.
 * Each is a Map(path → { mode, sha }). → { changes: [{ path, mode, sha | null }], conflicts: [same], settingsChanged }
 *   a change with sha null deletes the file; a conflict is a change to a file the copy has changed too (or added), held
 *   back until the Admin says to replace it. Files only the copy has, and files the release didn't change, are left alone.
 */
export function planFiles(oldFiles, newFiles, copyFiles) {
  const changes = [], conflicts = [];
  let settingsChanged = false;
  const paths = new Set([...oldFiles.keys(), ...newFiles.keys()]);
  for (const path of [...paths].sort()) {
    const o = oldFiles.get(path), n = newFiles.get(path), c = copyFiles.get(path);
    if (suSame_(o, n)) continue;                     // the release didn't change it
    if (suSkipped_(path)) { if (SKIPPED_PATHS.includes(path)) settingsChanged = true; continue; }
    if (suSame_(c, n)) continue;                     // the copy has it already
    const change = { path, mode: n ? n.mode : (o ? o.mode : "100644"), sha: n ? n.sha : null, ...(n && n.size != null ? { size: n.size } : {}) };
    if (suSame_(c, o)) changes.push(change);
    else conflicts.push(change);
  }
  return { changes, conflicts, settingsChanged };
}

// ---- Cloudflare (D1 and R2) ------------------------------------------------------------------------------------------
export async function suCf_(f, token, method, path, body, raw) {
  const res = await f(SU_CF_API + path, {
    method,
    headers: Object.assign({ "Authorization": "Bearer " + token }, raw ? raw.headers : { "Content-Type": "application/json" }),
    body: raw ? raw.body : (body ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && data.success !== false, data, headers: res.headers };
}
const suCfWhy_ = (r) => ((r.data && r.data.errors) || []).map(e => e && e.message).filter(Boolean).join("; ").slice(0, 200) || ("HTTP " + r.status);
const SU_D1_KEY_ = " The Cloudflare key saved on this site needs D1 permission: make the key again in Settings → Setup questions → Connect Cloudflare (its button asks for Account → D1 → Edit too), then try again.";
const suCfRefusedD1_ = (r, what) => suErr_(`Cloudflare refused to ${what}: ${suCfWhy_(r)}.` + (r.status === 401 || r.status === 403 ? SU_D1_KEY_ : ""), r.status === 401 || r.status === 403 ? "d1_permission" : "d1_error");

// The site's Cloudflare key, account and Worker, or null.
export function cloudflareCfg(env, hostname) {
  const here = workersDevParts(hostname);
  const s = (v) => String(v == null ? "" : v).trim();
  const service = s(env.CF_WORKER_NAME) || (here ? here.worker : "");
  return s(env.CF_API_TOKEN) && s(env.CF_ACCOUNT_ID) && service ? { token: s(env.CF_API_TOKEN), accountId: s(env.CF_ACCOUNT_ID), service } : null;
}

// ---- Stored state ----------------------------------------------------------------------------------------------------
export async function suReadRaw_(db, key) {
  const row = await db.prepare("SELECT value FROM global_settings WHERE key = ?").bind(key).first();
  return row && typeof row.value === "string" ? row.value : null;
}
export const suParse_ = (raw) => { try { const v = raw ? JSON.parse(raw) : null; return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch (_) { return null; } };
async function suWrite_(db, key, value) { await db.prepare("INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, ?)").bind(key, JSON.stringify(value)).run(); }
// Replace the stored value only if it is still `oldRaw` (null: only if there is none). → true when it was replaced.
export async function suSwap_(db, key, oldRaw, value) {
  const text = JSON.stringify(value);
  const r = oldRaw == null
    ? await db.prepare("INSERT OR IGNORE INTO global_settings (key, value) VALUES (?, ?)").bind(key, text).run()
    : await db.prepare("UPDATE global_settings SET value = ? WHERE key = ? AND value = ?").bind(text, key, oldRaw).run();
  return !!(r && r.meta && r.meta.changes > 0);
}

export async function getCopySetting(db) {
  const v = suParse_(await suReadRaw_(db, SELF_UPDATE_COPY_KEY));
  return v && cleanRepoName(v.repo) ? { repo: cleanRepoName(v.repo), branch: String(v.branch || "main"), connectedAt: v.connectedAt || null, last4: String(v.last4 || "") } : null;
}
// The copy's token as this request sees it: "set", "missing", or "settling" — connected a moment ago, while the part of
// the site that answers was started before that and still has no token, or the one before. A secret saved on the Worker
// reaches the whole site within seconds.
function suTokenState_(env, copy, now) {
  const token = String(env[SELF_UPDATE_TOKEN_SECRET] || "").trim(), since = copy ? now - Date.parse(copy.connectedAt || 0) : NaN;
  if (copy && !(token && token.slice(-4) === copy.last4) && since >= -SU_CALL_MS && since < TOKEN_SETTLE_MS) return "settling";
  return token ? "set" : "missing";
}
export async function getSelfUpdateRun(db) { return suParse_(await suReadRaw_(db, SELF_UPDATE_RUN_KEY)); }

// What the page shows of a run (no keys, no file contents).
// A run part-way that nobody has moved for a while is over: it isn't carried on, only started again (with the password).
// The restore point is taken during a run, so a database put back to it has that run in it, part-way: going on with it
// would install the very version that was just undone.
export function runLeft_(run, now = Date.now()) {
  if (run && run.busyUntil && Date.parse(run.busyUntil) > now) return false;   // a step is at work on it
  if (!run || !["backup", "export", "plan", "conflicts", "copy", "commit"].includes(run.phase)) return false;
  // One waiting for GitHub is untouched until then: the time counts from the end of the wait.
  return !(now - Math.max(Date.parse(run.updatedAt || 0), Date.parse(run.waitUntil || 0)) < (run.phase === "conflicts" ? STALE_RUN_MS : LEFT_RUN_MS));
}
const suWaiting_ = (run, now) => ["backup", "export", "plan", "copy", "commit"].includes(run.phase) && Date.parse(run.waitUntil || 0) > now;
export function runView(run, version = WEB_VERSION, now = Date.now()) {
  if (!run) return null;
  if (runLeft_(run, now)) run = Object.assign({}, run, { left: run.phase, phase: "cancelled" });
  const changes = Array.isArray(run.changes) ? run.changes : [];
  const live = run.phase === "deploying" && compareWebVersions(version, run.target) >= 0;
  return {
    id: run.id, from: run.from, target: run.target, phase: live ? "done" : run.phase, startedAt: run.startedAt || null, updatedAt: run.updatedAt || null,
    dbId: run.dbId || null, bookmark: run.bookmark || null, backup: run.backup || null,
    files: changes.length, copied: changes.filter(c => c.sha === null || c.done).length,
    conflicts: Array.isArray(run.conflicts) ? run.conflicts.slice(0, 50) : [], conflictCount: Array.isArray(run.conflicts) ? run.conflicts.length : 0,
    replace: run.replace === true, commit: run.commit || null, error: run.error || null, code: run.code || null,
    next: ["backup", "export", "plan", "copy", "commit"].includes(run.phase),
    // Retry the same step when the wait ends. What is copied stays copied.
    cloudflareWait: !!run.cfRetries && suWaiting_(run, now),
    waitUntil: suWaiting_(run, now) ? run.waitUntil : null,
    // Cancel was pressed while a step was running: the run stops as cancelled when that step ends.
    cancelRequested: run.cancelRequested === true,
    // It was left part-way and stopped by itself (the step it had got to), not cancelled by somebody.
    left: run.phase === "cancelled" ? run.left || null : null,
  };
}

// Why "Update now" can't be used here, or "" when it can. `latest`: the newest release the daily check found.
function suBlocker_(env, version, cf, copy, latest, tokenSet) {
  if (isDesktopEdition(env)) return "desktop";
  if (!parseWebVersion(version)) return "dev";
  if (!cf) return "no_cloudflare";
  if (!copy || !tokenSet) return "no_copy";
  if (!latest || compareWebVersions(latest, version) <= 0) return "up_to_date";
  return "";
}

/**
 * selfUpdateStatus(env, { version, hostname }) → what Global settings → Updates shows of the one-click update:
 *   { blocker, cloudflare, copy: { repo, branch, connectedAt, last4 } | null, tokenSet, available, run, tokenLink, bucket }
 *   blocker: "" | "desktop" | "dev" | "no_cloudflare" | "no_copy" | "up_to_date"
 */
export async function selfUpdateStatus(env, opts = {}) {
  env = env || {};
  const version = opts.version || WEB_VERSION;
  const desktop = isDesktopEdition(env);
  const cf = !!cloudflareCfg(env, opts.hostname);
  const copy = env.DB && !desktop ? await getCopySetting(env.DB) : null;
  const tokenSet = suTokenState_(env, copy, opts.now || Date.now()) !== "missing";
  let available = null;
  if (env.DB && !desktop && (await getUpdateCheckSetting(env.DB)).on) {
    const last = await getLastUpdateCheck(env.DB);
    if (last && last.latest && compareWebVersions(last.latest.version, version) > 0) available = webVersionText(last.latest.version);
  }
  const run = env.DB && !desktop ? runView(await getSelfUpdateRun(env.DB), version, opts.now) : null;
  return { blocker: suBlocker_(env, version, cf, copy, available, tokenSet), cloudflare: cf, copy, tokenSet, available, run,
    tokenLink: githubTokenLink(), bucket: BACKUP_BUCKET };
}

/**
 * connectSelfUpdate(env, { token, repo, hostname }, opts) checks the token against the copy and saves it (as the Worker
 * secret GITHUB_UPDATE_TOKEN, through the site's Cloudflare key) with the copy's name and branch.
 *   repo  "owner/name" or the copy's address; empty: the one repository the token can write to.
 * → { repo, branch, version, last4 }. Throws an Error with userFacing (and code) for anything the owner can fix.
 */
export async function connectSelfUpdate(env, req, opts = {}) {
  env = env || {}; req = req || {};
  if (isDesktopEdition(env)) throw suErr_("The desktop program updates itself (Help → Check for updates).", "desktop");
  const cfg = cloudflareCfg(env, req.hostname);
  if (!cfg) throw suErr_("Connect your Cloudflare account first (Settings → Setup questions → Connect Cloudflare): the token is saved on the site through it.", "needs_cloudflare");
  const token = String(req.token == null ? "" : req.token).trim();
  if (!token) throw suErr_("Paste the GitHub token first.", "no_token");
  if (token.length > 255 || !/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(token)) throw suErr_("That isn't a GitHub token. Fine-grained tokens start with github_pat_. Copy it again.", "wrong_kind");
  const f = suTimed_(opts.fetch, opts.timeoutMs);
  let repo = "";
  if (String(req.repo || "").trim()) {
    repo = cleanRepoName(req.repo);
    if (!repo) throw suErr_("Write the copy's name as owner/name, like the end of its GitHub address.", "bad_repo");
  } else {
    const r = await suGh_(f, token, "GET", "/user/repos?per_page=100&sort=updated");
    if (!r.ok) throw suGhRefused_(r, "list its repositories");
    const mine = (r.ok && Array.isArray(r.data) ? r.data : []).filter(x => x && x.full_name && !suSameRepo_(x.full_name, UPSTREAM_REPO) && (!x.permissions || x.permissions.push !== false));
    if (mine.length !== 1) throw suErr_(mine.length ? "The token can reach more than one repository. Write the copy's name (owner/name) too." : "The token can't reach any repository. When you make it, choose only the copy under Repository access.", mine.length ? "which_repo" : "no_repo");
    repo = mine[0].full_name;
  }
  if (suSameRepo_(repo, UPSTREAM_REPO)) throw suErr_("That is OpenDecoDesk's own repository. Choose your site's copy.", "upstream");
  const r = await suGh_(f, token, "GET", `/repos/${repo}`);
  if (!r.ok || !r.data) throw r.status === 404 ? suErr_(`The token can't see ${repo}. Check the name, and that the token was made for that repository.`, "github_permission") : suGhRefused_(r, "read " + repo);
  if (r.data.archived) throw suErr_(`${repo} is archived on GitHub, so nothing can be committed to it.`, "archived");
  if (r.data.permissions && r.data.permissions.push === false) throw suErr_(`Your GitHub account can't write to ${repo}.`, "github_permission");
  repo = String(r.data.full_name || repo);
  const branch = String(r.data.default_branch || "main");
  const v = await suGh_(f, token, "GET", `/repos/${repo}/contents/functions/_lib/version.js?ref=${encodeURIComponent(branch)}`);
  if (!v.ok && v.status !== 404) throw suGhRefused_(v, "read " + repo);
  if (!v.ok || !v.data || typeof v.data.content !== "string") throw suErr_(`${repo} doesn't look like a copy of OpenDecoDesk (no functions/_lib/version.js on ${branch}).`, "not_a_copy");
  const version = versionInSource(suFromBase64Text_(v.data.content));
  await putWorkerSecrets(cfg, { [SELF_UPDATE_TOKEN_SECRET]: token }, { fetch: opts.fetch, timeoutMs: opts.timeoutMs });
  const last4 = token.slice(-4);
  await suWrite_(env.DB, SELF_UPDATE_COPY_KEY, { repo, branch, connectedAt: new Date(opts.now || Date.now()).toISOString(), last4 });
  return { repo, branch, version, last4 };
}

// Forget the copy and remove the token from the Worker.
export async function disconnectSelfUpdate(env, req = {}, opts = {}) {
  const cfg = cloudflareCfg(env || {}, req.hostname);
  let removed = [];
  if (cfg) removed = (await deleteWorkerSecrets(cfg, [SELF_UPDATE_TOKEN_SECRET], { fetch: opts.fetch, timeoutMs: opts.timeoutMs })).removed;
  await env.DB.prepare("DELETE FROM global_settings WHERE key = ?").bind(SELF_UPDATE_COPY_KEY).run();
  return { removed };
}

/**
 * startSelfUpdate(env, { by, hostname }, opts) begins a run to the newest release the daily check found.
 * → the run's view. Refused while another run is under way (one left part-way can be started over: runLeft_).
 */
export async function startSelfUpdate(env, req = {}, opts = {}) {
  const version = opts.version || WEB_VERSION;
  const now = opts.now || Date.now();
  const st = await selfUpdateStatus(env, { version, hostname: req.hostname });
  const why = {
    desktop: "The desktop program updates itself (Help → Check for updates).",
    dev: "This is a development build, which has no release to update from. Update it by hand.",
    no_cloudflare: "Connect your Cloudflare account first (Settings → Setup questions → Connect Cloudflare).",
    no_copy: "Connect the site's copy on GitHub first (below).",
    up_to_date: "There is no newer version to update to. The check runs once a day.",
  }[st.blocker];
  if (why) throw suErr_(why, st.blocker);
  const oldRaw = await suReadRaw_(env.DB, SELF_UPDATE_RUN_KEY);
  const old = suParse_(oldRaw);
  if (old && ["backup", "export", "plan", "conflicts", "copy", "commit"].includes(old.phase) && !runLeft_(old, now))
    throw suErr_("An update is already under way. Carry on with it, or cancel it first.", "running");
  if (old && old.phase === "deploying" && old.target === st.available && now - Date.parse(old.updatedAt || 0) < STALE_RUN_MS)
    throw suErr_(`Version ${old.target} was already committed to your copy; Cloudflare is building it. Check Workers & Pages → your Worker → Deployments.`, "deploying");
  const run = { id: Math.random().toString(36).slice(2, 10) + now.toString(36), from: webVersionText(version), target: st.available, phase: "backup",
    by: req.by == null ? null : req.by, repo: st.copy.repo, branch: st.copy.branch, startedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
  if (!(await suSwap_(env.DB, SELF_UPDATE_RUN_KEY, oldRaw, run))) throw suErr_("Someone else just started an update. Reload the page.", "running");
  return runView(run, version, now);
}

// Cancel a run that hasn't committed yet (nothing in the copy has changed; the backup stays in the bucket).
//   While a step is running it can't be stopped halfway: the run is marked (cancelRequested) and stepSelfUpdate ends
//   it as cancelled when that step is done — so the answer never says "cancelled" while the step goes on. The commit
//   step can't be cancelled once it has started (it may already have moved the copy's branch).
//   A run waiting for Cloudflare to deploy (deploying) is closed instead: the commit stays, the page stops waiting
//   and a new update can be started.
export async function cancelSelfUpdate(env, opts = {}) {
  const now = opts.now || Date.now();
  const raw = await suReadRaw_(env.DB, SELF_UPDATE_RUN_KEY);
  const run = suParse_(raw);
  if (!run || !["backup", "export", "plan", "conflicts", "copy", "commit", "failed", "deploying"].includes(run.phase)) throw suErr_("There is no update to cancel.", "no_run");
  const stamp = new Date(now).toISOString();
  let next;
  if (run.phase === "deploying") next = Object.assign({}, run, { phase: "closed", updatedAt: stamp });
  else if (run.busyUntil && Date.parse(run.busyUntil) > now) {
    if (run.phase === "commit") throw suErr_("The update is being committed to your copy right now, so it can't be cancelled. Wait a moment.", "committing");
    next = Object.assign({}, run, { cancelRequested: true });
  } else {
    next = Object.assign({}, run, { phase: "cancelled", updatedAt: stamp });
    delete next.busyUntil; delete next.cancelRequested;
  }
  if (!(await suSwap_(env.DB, SELF_UPDATE_RUN_KEY, raw, next))) throw suErr_("The update moved on meanwhile. Reload the page.", "busy");
  return runView(next, opts.version || WEB_VERSION, now);
}

/**
 * stepSelfUpdate(env, { id, replace, hostname }, opts) does the run's next step and saves where it got to.
 *   id       the run's id (from startSelfUpdate), so an old page can't push a newer run along
 *   replace  true at the "conflicts" stop: replace the copy's changed files with the release's
 *   opts     { fetch, now, version, timeoutMs, exportWaitMs, pollMs }
 * → the run's view (view.next: call again; view.did: the step just taken). A failure is saved on the run (phase "failed", error) and returned, not thrown;
 * only a wrong id, a run already being stepped, or the database refusing throws.
 */
export async function stepSelfUpdate(env, req = {}, opts = {}) {
  const version = opts.version || WEB_VERSION;
  const now = () => opts.now || Date.now();
  const raw = await suReadRaw_(env.DB, SELF_UPDATE_RUN_KEY);
  const run = suParse_(raw);
  if (!run || run.id !== req.id) throw suErr_("That update isn't the current one. Reload the page.", "no_run");
  if (runLeft_(run, now())) {
    const ended = Object.assign({}, run, { left: run.phase, phase: "cancelled" });   // updatedAt stays: when it stopped
    delete ended.busyUntil; delete ended.cancelRequested;
    if (!(await suSwap_(env.DB, SELF_UPDATE_RUN_KEY, raw, ended))) throw suErr_("The update moved on meanwhile. Reload the page.", "busy");
    return runView(ended, version, now());
  }
  if (run.phase === "conflicts") {
    if (req.replace !== true) return runView(run, version, now());
    run.phase = "copy"; run.replace = true;
    run.changes = (run.changes || []).concat(run.pending || []);
    delete run.pending;
  }
  if (!["backup", "export", "plan", "copy", "commit"].includes(run.phase)) return runView(run, version, now());
  if (run.busyUntil && Date.parse(run.busyUntil) > now()) throw suErr_("That step is still running. Wait a moment.", "busy");
  if (run.cancelRequested) {
    // Cancel was pressed during a step that was then abandoned: it ends here, cancelled.
    const done = Object.assign({}, run, { phase: "cancelled", updatedAt: new Date(now()).toISOString() });
    delete done.busyUntil; delete done.cancelRequested;
    if (!(await suSwap_(env.DB, SELF_UPDATE_RUN_KEY, raw, done))) throw suErr_("That step is still running. Wait a moment.", "busy");
    return runView(done, version, now());
  }
  if (suWaiting_(run, now())) return runView(run, version, now());
  if (suTokenState_(env, await getCopySetting(env.DB), now()) === "settling") throw suErr_("The site is still picking up the new GitHub token. Wait a moment.", "busy");
  const claimed = Object.assign({}, run, { busyUntil: new Date(now() + (run.phase === "export" ? EXPORT_LOCK_MS : STEP_LOCK_MS)).toISOString(), updatedAt: new Date(now()).toISOString() });
  delete claimed.waitUntil;
  if (!(await suSwap_(env.DB, SELF_UPDATE_RUN_KEY, raw, claimed))) throw suErr_("That step is still running. Wait a moment.", "busy");

  const f = suTimed_(opts.fetch, opts.timeoutMs);
  const cfg = cloudflareCfg(env, req.hostname);
  const token = String(env[SELF_UPDATE_TOKEN_SECRET] || "").trim();
  let next = Object.assign({}, claimed);
  delete next.cfRetries; // only consecutive failures of the read-only database check count
  try {
    if (!cfg) throw suErr_("The site's Cloudflare key is gone. Connect Cloudflare again (Settings → Setup questions → Connect Cloudflare).", "needs_cloudflare");
    if (!token) throw suErr_("The GitHub token is gone from the site. Connect the copy again.", "no_copy");
    // A paused update can resume after a binding change or an upgrade from the name-based updater.
    if (run.phase === "export" || run.phase === "commit") await suDatabase_(f, cfg, run);
    if (run.phase === "backup") {
      // Before anything is done: a copy that already runs code newer than the release would lose it (checked once).
      if (!next.aheadChecked) { await suCheckNotAhead_(f, token, next); next.aheadChecked = true; }
      next = await suStepBackup_(f, cfg, next, opts);
    }
    else if (run.phase === "export") next = await suStepExport_(f, cfg, next, opts, now);
    else if (run.phase === "plan") next = await suStepPlan_(f, token, next);
    else if (run.phase === "copy") next = await suStepCopy_(f, token, next);
    else if (run.phase === "commit" && !suBackupFresh_(run, now())) {
      // Held up for long (GitHub's limits, a page closed and come back to): what was saved since isn't in the backup, so
      // it is made again first. The files already copied stay copied, and the export step comes straight back here.
      // Once: a backup is a whole export of the database, and a second one that grew too old means hours of limits.
      if (next.backedUpAgain) throw suHeldUp_();
      next.phase = "backup"; next.backedUpAgain = true; delete next.backup; delete next.bookmark; delete next.exportBookmark;
    }
    else if (run.phase === "commit") {
      await suPrivateBackup_(f, cfg);
      next = await suStepCommit_(f, token, next);
    }
  } catch (err) {
    const e = err && err.code === "github_limit" && now() - Date.parse(run.startedAt || "") > LIMITED_RUN_MS ? suHeldUp_() : err;
    const retries = run.cfRetries || 0;
    if (e?.code === "cloudflare_unavailable" && retries < 3 && !(e.waitMs > 300000)) {
      next.cfRetries = retries + 1;
      next.waitUntil = new Date(now() + Math.max(15000 * 2 ** retries, e.waitMs || 0)).toISOString();
    }
    else if (e && e.code === "github_limit") next.waitUntil = new Date(now() + e.waitMs).toISOString();   // the same step again, then
    else {
      if (!e || !e.userFacing) console.error("One-click update: step " + run.phase + " failed:", e && (e.message || e.name));
      next.phase = "failed";
      next.failedAt = run.phase;
      next.code = (e && e.code) || "unexpected";
      next.error = e && e.userFacing ? e.message : "Something went wrong (" + String((e && e.message) || e).slice(0, 120) + "). " + (next.pushed ? SU_LOOK_ : "Nothing in your copy has changed. Try again.");
    }
  }
  delete next.busyUntil;
  next.updatedAt = new Date(now()).toISOString();
  // Saved only over the run as this step claimed it: if Cancel marked it meanwhile, the run ends cancelled instead
  // (nothing in the copy changed — only the commit step changes it, and that one can't be cancelled once started). A step
  // that outlasted its lock finds the run moved on without it — cancelled, taken again, another one started — and leaves
  // that as it is. Only a commit that went in is written down whatever happened to the run.
  if (!(await suSwap_(env.DB, SELF_UPDATE_RUN_KEY, JSON.stringify(claimed), next))) {
    const cur = suParse_(await suReadRaw_(env.DB, SELF_UPDATE_RUN_KEY));
    const ours = !!cur && cur.id === next.id;
    if (next.phase === "deploying" ? ours : ours && cur.busyUntil === claimed.busyUntil) {
      if (cur.cancelRequested && next.phase !== "deploying") { next = Object.assign({}, next, { phase: "cancelled" }); delete next.cancelRequested; }
      await suWrite_(env.DB, SELF_UPDATE_RUN_KEY, next);
    } else if (cur) next = cur;
  }
  return Object.assign(runView(next, version, now()), { did: run.phase });
}

// 0. A copy that takes OpenDecoDesk's main branch itself (merging it in, as a site run from the project's own code does)
// can run changes newer than the release it would be updated to. Update now would then treat those files as the owner's
// own changes, and "Replace them" would put the release's older versions back. So it refuses when the copy's recent
// history has a commit of OpenDecoDesk's main that the release doesn't: two calls, one when main is at the release.
// A copy made with the Deploy button has its own fresh history and is never refused for this.
async function suCheckNotAhead_(f, token, run) {
  const cmp = await suGh_(f, token, "GET", `/repos/${UPSTREAM_REPO}/compare/${encodeURIComponent(UPDATE_TAG_PREFIX + run.target)}...main`);
  if (!cmp.ok || !cmp.data) throw suGhRefused_(cmp, "compare version " + run.target + " with OpenDecoDesk's main branch");
  const newer = new Set((Array.isArray(cmp.data.commits) ? cmp.data.commits : []).map(c => c && c.sha).filter(Boolean));
  if (!newer.size) return;
  const list = await suGh_(f, token, "GET", `/repos/${run.repo}/commits?sha=${encodeURIComponent(run.branch)}&per_page=100`);
  if (!list.ok || !Array.isArray(list.data)) throw suGhRefused_(list, "read the history of " + run.repo);
  const hit = list.data.find(c => c && newer.has(c.sha));
  if (hit) throw suErr_(`Your copy ${run.repo} already has changes from OpenDecoDesk's main branch that are newer than version ${run.target} ` +
    `(commit ${String(hit.sha).slice(0, 7)}), so Update now would put older code back. Keep updating this copy the way you have been, ` +
    `by bringing in OpenDecoDesk's main branch. Nothing has changed.`, "copy_ahead");
}

const suHeldUp_ = () => suErr_("GitHub has been limiting how many requests this site may make for hours, so the update has stopped. Nothing in your copy has changed. Start it again later.", "github_limit_long");
const suBackupFresh_ = (run, now) => now - Date.parse((run.backup && run.backup.at) || 0) < BACKUP_FRESH_MS;

// Retry only the two read-only checks. A timeout on an export or push could mean it already started.
async function suVerificationRequest_(f, cfg, method, path, body) {
  const unavailable = suErr_("Cloudflare couldn't verify this site's database in time. Your GitHub copy hasn't changed. Try the update again later.", "cloudflare_unavailable");
  let r;
  try { r = await suCf_(f, cfg.token, method, path, body); }
  catch (e) {
    if (e?.code === "timeout" || e?.name === "TimeoutError" || e?.name === "AbortError" || e instanceof TypeError) throw unavailable;
    throw e;
  }
  if (r.status === 408 || r.status === 429 || r.status >= 500) {
    const after = r.headers?.get?.("retry-after");
    if (after) unavailable.waitMs = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    throw unavailable;
  }
  return r;
}

// The id of the D1 database this Worker has bound as DB.
export async function suBoundDatabase_(f, cfg) {
  const settings = await suVerificationRequest_(f, cfg, "GET", `/accounts/${cfg.accountId}/workers/scripts/${encodeURIComponent(cfg.service)}/settings`);
  if (!settings.ok) throw suErr_("Cloudflare couldn't read this Worker's settings. Check the Worker name and API token in Settings → Setup questions → Connect Cloudflare.", "worker_settings");
  const bindings = settings.data.result?.bindings;
  const matches = Array.isArray(bindings) ? bindings.filter(b => b?.name === "DB") : [];
  const dbId = matches.length === 1 && matches[0].type === "d1" && matches[0].id;
  if (typeof dbId !== "string" || !/^[a-z0-9-]+$/i.test(dbId))
    throw suErr_("This Worker needs a D1 database bound as DB. Check its bindings in Cloudflare before updating.", "no_database");
  return dbId;
}

// A Worker name can itself be misconfigured. Check that its DB binding sees the
// run we just claimed through env.DB before using the Cloudflare API for backups.
// runKey: where that run is kept (siteBackup.js has its own).
export async function suDatabase_(f, cfg, run, runKey = SELF_UPDATE_RUN_KEY) {
  const dbId = await suBoundDatabase_(f, cfg);
  const mismatch = () => suErr_("The Worker's DB binding doesn't match this update. Check the Worker and database in Cloudflare, then start a new update.", "database_mismatch");
  if (run.phase !== "backup" && run.dbId !== dbId) throw mismatch();
  const check = await suVerificationRequest_(f, cfg, "POST", `/accounts/${cfg.accountId}/d1/database/${dbId}/query`, {
    sql: "SELECT 1 AS matched FROM global_settings WHERE key = ? AND json_extract(value, '$.id') = ?",
    params: [runKey, run.id],
  });
  if (!check.ok) throw suCfRefusedD1_(check, "verify this site's database");
  const result = check.data.result?.[0];
  if (!result?.success || result.results?.[0]?.matched !== 1) throw mismatch();
  return dbId;
}

export async function suPrivateBackup_(f, cfg) {
  try {
    await verifyBackupDestination(async path => {
      const r = await suCf_(f, cfg.token, "GET", `/accounts/${cfg.accountId}/r2/buckets/${BACKUP_BUCKET}/${path}`);
      if (!r.ok || r.data?.success !== true) throw new Error("Cannot verify R2 privacy");
      return r.data.result;
    });
  } catch (e) {
    throw suErr_(e.code === "PUBLIC_BUCKET" ? e.message + " before continuing."
      : "Cannot verify backup bucket privacy. Check the Cloudflare token's R2 permissions and retry.", "backup_privacy");
  }
}

// 1. The database, the bucket (R2 switched on) and a Time Travel restore point.
export async function suStepBackup_(f, cfg, run, opts) {
  const dbId = await suDatabase_(f, cfg, run, opts.runKey);
  try { await ensureR2Buckets(cfg, { only: { BACKUPS: BACKUP_BUCKET }, fetch: opts.fetch, timeoutMs: opts.timeoutMs }); }
  catch (e) {
    if (e && e.code === "r2_off") throw suErr_("The backup is saved on R2 (Cloudflare's file storage), and R2 isn't switched on for this Cloudflare account yet. In Cloudflare, open R2 in the menu and switch it on (it asks for a payment method; small backups stay within the free allowance), then press Update now again. Nothing has changed yet.", "r2_off");
    throw e;
  }
  await suPrivateBackup_(f, cfg);
  const bm = await suCf_(f, cfg.token, "GET", `/accounts/${cfg.accountId}/d1/database/${dbId}/time_travel/bookmark`);
  const bookmark = bm.ok && bm.data.result ? String(bm.data.result.bookmark || "") : "";
  if (!bookmark) throw suCfRefusedD1_(bm, "give a restore point");
  return Object.assign(run, { phase: "export", dbId, bookmark });
}

// 2. A full SQL export of the database, saved in the bucket. D1 cancels an export nobody asks about, so this keeps
// asking (every pollMs) for up to exportWaitMs, then hands back and the page calls again at once.
export async function suStepExport_(f, cfg, run, opts, now) {
  const path = `/accounts/${cfg.accountId}/d1/database/${run.dbId}/export`;
  const until = now() + (Number(opts.exportWaitMs) >= 0 ? Number(opts.exportWaitMs) : EXPORT_WAIT_MS);
  const pollMs = Number(opts.pollMs) >= 0 ? Number(opts.pollMs) : 1000;
  for (;;) {
    const r = await suCf_(f, cfg.token, "POST", path, Object.assign({ output_format: "polling" }, run.exportBookmark ? { current_bookmark: run.exportBookmark } : {}));
    if (!r.ok) throw suCfRefusedD1_(r, "export the database");
    const res = r.data.result || {};
    if (res.at_bookmark) run.exportBookmark = String(res.at_bookmark);
    if (res.status === "error") throw suErr_("D1 couldn't export the database: " + String(res.error || "no reason given").slice(0, 200) + ". Nothing has changed. Try again.", "export_failed");
    const url = res.status === "complete" && res.result ? String(res.result.signed_url || "") : "";
    if (url) {
      await suPrivateBackup_(f, cfg);
      const big = suTimed_(opts.fetch, Math.max(EXPORT_MOVE_MS, Number(opts.timeoutMs) || 0));   // a big database takes a while to move
      const file = await big(url, { method: "GET" });
      if (!file.ok || !file.body) throw suErr_("The database export couldn't be downloaded (HTTP " + file.status + "). Try again.", "export_failed");
      const stamp = new Date(now()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const key = `${DATABASE_NAME}-${run.dbId}-${stamp}-before-${run.target}.sql`;
      const len = Number(file.headers && file.headers.get ? file.headers.get("content-length") : NaN);
      let body;
      if (Number.isFinite(len) && len > 0 && typeof FixedLengthStream === "function") {   // Workers: stream it, whatever its size
        const fixed = new FixedLengthStream(len);    // eslint-disable-line no-undef
        file.body.pipeTo(fixed.writable).catch(() => {});
        body = fixed.readable;
      } else body = await file.arrayBuffer();
      const bytes = Number.isFinite(len) && len > 0 ? len : body.byteLength;
      const put = await suCf_(big, cfg.token, "PUT", `/accounts/${cfg.accountId}/r2/buckets/${BACKUP_BUCKET}/objects/${encodeURIComponent(key)}`, null,
        { headers: { "Content-Type": "application/sql" }, body });
      if (!put.ok) throw suErr_(`The export couldn't be saved in the bucket ${BACKUP_BUCKET}: ${suCfWhy_(put)}.` + (put.status === 401 || put.status === 403 ? " The Cloudflare key needs R2 permission (Account → Workers R2 Storage → Edit): make it again in Settings → Setup questions → Connect Cloudflare." : "") + " Nothing has changed. Try again.", "backup_failed");
      run.backup = { bucket: BACKUP_BUCKET, key, bytes, at: new Date(now()).toISOString() };
      delete run.exportBookmark;
      run.phase = Array.isArray(run.changes) && run.base && !run.changes.some(c => c.sha && !c.done) ? "commit" : "plan";   // planned and copied already: made again (stepSelfUpdate)
      return run;
    }
    if (now() + pollMs >= until) return run;          // still exporting: the page asks again
    await suSleep_(pollMs);
  }
}

// 3. Which files to bring over.
async function suStepPlan_(f, token, run) {
  const ref = await suGh_(f, token, "GET", `/repos/${run.repo}/git/ref/heads/${suEncPath_(run.branch)}`);
  if (!ref.ok || !ref.data || !ref.data.object) throw suGhRefused_(ref, "read the copy's branch " + run.branch);
  const head = String(ref.data.object.sha);
  const commit = await suGh_(f, token, "GET", `/repos/${run.repo}/git/commits/${head}`);
  if (!commit.ok || !commit.data || !commit.data.tree) throw suGhRefused_(commit, "read the copy's latest commit");
  const copy = await suTreeFiles_(f, token, run.repo, commit.data.tree.sha);
  const oldT = await suTreeFiles_(f, token, UPSTREAM_REPO, UPDATE_TAG_PREFIX + run.from);
  const newT = await suTreeFiles_(f, token, UPSTREAM_REPO, UPDATE_TAG_PREFIX + run.target);
  // The copy must be at the version this site runs, or the comparison would undo or redo someone's changes.
  const vf = "functions/_lib/version.js";
  const cv = copy.files.get(vf), ov = oldT.files.get(vf);
  if (!cv) throw suErr_(`${run.repo} has no ${vf}, so it isn't this site's copy. Connect the right one.`, "not_a_copy");
  if (!ov || cv.sha !== ov.sha) {
    const nv = newT.files.get(vf);
    throw suErr_(nv && cv.sha === nv.sha
      ? `Your copy already has version ${run.target}; Cloudflare may still be building it. Check Workers & Pages → your Worker → Deployments.`
      : `Your copy on GitHub isn't at version ${run.from}, the version this site runs: a build may have failed or not run yet. Check Workers & Pages → your Worker → Deployments, or update by hand.`, "copy_mismatch");
  }
  const plan = planFiles(oldT.files, newT.files, copy.files);
  if (plan.settingsChanged) throw suErr_(`Version ${run.target} changes wrangler.toml, the file with your site's own settings, so it has to be updated by hand: see its release notes. Nothing has changed.`, "manual");
  // Files the owner changed wait (run.pending) until the Admin says to replace them.
  Object.assign(run, { base: { commit: head, tree: copy.sha }, changes: plan.changes, conflicts: plan.conflicts.map(c => c.path), pending: plan.conflicts });
  run.phase = plan.conflicts.length ? "conflicts" : "copy";
  if (run.phase === "copy") delete run.pending;
  if (!run.changes.length && run.phase === "copy") throw suErr_("Your copy already has every file of version " + run.target + ".", "nothing_to_do");
  return run;
}

// 4. Copy a few files' contents from the release into the copy (blob for blob: the ids must match). Up to FILES_PER_STEP
// files and about COPY_BYTES_PER_STEP bytes a step. A file's content is moved as text — read out of GitHub's answer and
// written into the request — never parsed into an object and written out again, which costs a big file most of a
// request's CPU time.
async function suStepCopy_(f, token, run) {
  const left = (run.changes || []).filter(c => c.sha && !c.done);
  const todo = [];
  let bytes = 0;
  for (const c of left) {
    if (todo.length >= FILES_PER_STEP || (todo.length && bytes + (Number(c.size) || 0) > COPY_BYTES_PER_STEP)) break;
    todo.push(c); bytes += Number(c.size) || 0;
  }
  for (const c of todo) {
    const content = await suReadBlob_(f, token, c);
    const made = await suGhText_(f, token, "POST", `/repos/${run.repo}/git/blobs`, '{"content":"' + content + '","encoding":"base64"}');
    if (!made.ok || !made.data) throw suGhRefused_(made, "write to " + run.repo);
    if (made.data.sha !== c.sha) throw suErr_(`${c.path} came out different in the copy. Nothing has been committed. Try again.`, "blob_mismatch");
    c.done = true;
  }
  if (!(run.changes || []).some(c => c.sha && !c.done)) run.phase = "commit";
  return run;
}

// A release blob's base64 content, line breaks taken out, cut from GitHub's answer as text (base64 needs no escaping).
async function suReadBlob_(f, token, c) {
  const res = await f(GITHUB_API + `/repos/${UPSTREAM_REPO}/git/blobs/${c.sha}`, { method: "GET", headers: suGhHeaders_(token, false) });
  const text = await res.text().catch(() => "");
  const refuse = () => { let data = null; try { data = JSON.parse(text); } catch (_) {} return suGhRefused_({ status: res.status, ok: res.ok, data, headers: res.headers }, "read " + c.path + " from the release"); };
  if (!res.ok) throw refuse();
  const key = '"content":"', at = text.indexOf(key);
  const end = at < 0 ? -1 : text.indexOf('"', at + key.length);
  if (at < 0 || end < 0) throw refuse();
  const content = text.slice(at + key.length, end).split("\\n").join("");
  if (!/^[A-Za-z0-9+/=]*$/.test(content.slice(0, 200)) || !/^[A-Za-z0-9+/=]*$/.test(content.slice(-200))) throw refuse();
  return content;
}
// suGh_ with a body already written as JSON text.
async function suGhText_(f, token, method, path, bodyText) {
  const res = await f(GITHUB_API + path, { method, headers: suGhHeaders_(token, true), body: bodyText });
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data, headers: res.headers };
}

// The copy's branch now: "in" when the update's commit is on it (this one, or the same change made by a try whose answer
// got lost), "same" when the branch is where the plan found it, "moved" when something else is on it, "" when GitHub
// doesn't say.
async function suBranchHas_(f, token, run, tree, sha) {
  try {
    const ref = await suGh_(f, token, "GET", `/repos/${run.repo}/git/ref/heads/${suEncPath_(run.branch)}`);
    const at = ref.ok && ref.data && ref.data.object ? String(ref.data.object.sha) : "";
    if (!at) return { is: "" };
    if (at === sha) return { is: "in", sha: at };
    if (at === run.base.commit) return { is: "same" };
    const c = await suGh_(f, token, "GET", `/repos/${run.repo}/git/commits/${at}`);
    if (!c.ok || !c.data) return { is: "" };
    if (c.data.tree && c.data.tree.sha === tree && (c.data.parents || []).some(p => p && p.sha === run.base.commit)) return { is: "in", sha: at };
    // Something was pushed on top of it already: the branch has it all the same.
    if ((c.data.parents || []).some(p => p && p.sha === sha)) return { is: "in", sha };
    const cmp = await suGh_(f, token, "GET", `/repos/${run.repo}/compare/${sha}...${at}`);
    return cmp.ok && cmp.data && cmp.data.status === "ahead" ? { is: "in", sha } : { is: "moved" };
  } catch (_) { return { is: "" }; }
}
const SU_LOOK_ = "It may have gone through: look at the latest commit in your copy on GitHub before you start another update.";

// 5. One commit with every change, on top of the commit the plan was made from. If something else was pushed meanwhile,
// GitHub refuses (not a fast-forward) and nothing changes. When GitHub's answer to the last call is lost or says
// something went wrong, the branch itself is asked.
async function suStepCommit_(f, token, run) {
  const tree = await suGh_(f, token, "POST", `/repos/${run.repo}/git/trees`, {
    base_tree: run.base.tree,
    tree: run.changes.map(c => ({ path: c.path, mode: c.mode, type: "blob", sha: c.sha })),
  });
  if (!tree.ok || !tree.data || !tree.data.sha) throw suGhRefused_(tree, "write to " + run.repo);
  const message = `OpenDecoDesk web ${run.target}\n\nUpdated from ${run.from} with Update now (Global settings → Updates).\n` +
    `Release notes: https://github.com/${UPSTREAM_REPO}/releases/tag/${UPDATE_TAG_PREFIX}${run.target}\n` +
    (run.backup ? `Database backup: R2 ${run.backup.bucket}/${run.backup.key}\n` : "") + (run.bookmark ? `D1 Time Travel bookmark: ${run.bookmark}\n` : "");
  const commit = await suGh_(f, token, "POST", `/repos/${run.repo}/git/commits`, { message, tree: tree.data.sha, parents: [run.base.commit] });
  if (!commit.ok || !commit.data || !commit.data.sha) throw suGhRefused_(commit, "write to " + run.repo);
  let sha = commit.data.sha, moved = null;
  run.pushed = true;   // from here on, a lost answer can mean it went through
  try { moved = await suGh_(f, token, "PATCH", `/repos/${run.repo}/git/refs/heads/${suEncPath_(run.branch)}`, { sha, force: false }); } catch (_) { moved = null; }
  if (!moved || (!moved.ok && (moved.status === 422 || moved.status >= 500))) {
    const now = await suBranchHas_(f, token, run, tree.data.sha, sha);
    if (now.is === "in") sha = now.sha;
    else if (now.is === "moved" || (moved && moved.status === 422)) throw suErr_(`Something else was committed to ${run.branch} while the update ran, so nothing was changed. Press Update now again.`, "branch_moved");
    else if (now.is === "same") throw suErr_("GitHub didn't put the update into your copy. Nothing has changed. Press Update now again in a minute.", "github_error");
    else throw suErr_("GitHub didn't answer the last step. " + SU_LOOK_, "commit_unknown");
  } else if (!moved.ok) throw suGhRefused_(moved, "update the branch " + run.branch);
  run.commit = { sha, url: `https://github.com/${run.repo}/commit/${sha}` };
  run.phase = "deploying";
  run.committedAt = new Date().toISOString();
  return run;
}

export const SELF_UPDATE_PHASES = SU_PHASES;
