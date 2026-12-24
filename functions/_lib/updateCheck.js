// The web version's update check (Global settings → Updates). Once a day the Worker's hourly cron (src/worker.js)
// asks GitHub for this project's releases and keeps the newest web-v<version> one in global_settings; an Admin's
// next page then shows "Version X is available" under the menu (public/admin.js adminWebUpdateBanner_), until they
// close it, and again once a newer one comes out. The request is a plain GET of the public releases list: no
// address, name, key or count from the install goes with it. It has a short time limit, and a failure is only
// logged: it never touches a page. Not in the desktop program (it has its own updater, desktop/updater.js), and
// not for a "dev" build (functions/_lib/version.js), which has no release to compare with.
import { WEB_VERSION } from "./version.js";
import { isDesktopEdition } from "./hostConfig.js";

export const RELEASES_URL = "https://api.github.com/repos/OpenDecoDesk/opendecodesk/releases?per_page=50";
// GitHub's public Atom feed of the same releases (the newest 10): asked when the API refuses. Unsigned API requests are
// limited to 60 an hour per IP address, and a Worker shares its addresses with others, so the API often answers 403.
export const RELEASES_FEED_URL = "https://github.com/OpenDecoDesk/opendecodesk/releases.atom";
export const RELEASE_PAGE_PREFIX = "https://github.com/OpenDecoDesk/opendecodesk/releases/";
export const HOW_TO_UPDATE_URL = "https://github.com/OpenDecoDesk/opendecodesk/blob/main/docs/operations.md#upgrading-to-a-newer-version";
export const UPDATE_TAG_PREFIX = "web-v";
export const UPDATE_CHECK_KEY = "webUpdateCheck";      // global_settings: { checkedAt, ok, latest: { version, url, publishedAt } | null, error? }
export const UPDATE_SETTING_KEY = "updateCheck";       // global_settings: { on } (Global settings → Updates; on when never saved)
export const UPDATE_TIMEOUT_MS = 5000;
// Once a day: a check this recent is not made again. A few minutes short of 24 hours, so the hourly tick that comes a
// day later still counts as a day (cron ticks aren't to the second).
export const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60 * 1000 - 5 * 60 * 1000;
// Global settings → Updates → Check now asks at once, whatever the day's check did, but not twice within this long, so
// pressing it again and again doesn't use up GitHub's hourly limit for the address the Worker shares.
export const CHECK_NOW_GAP_MS = 60 * 1000;

// "2026.12.06.01", "web-v2026.12.06.01" or "v2026.12.06.01" → [2026, 12, 6, 1]; null for anything else ("dev" too).
export function parseWebVersion(v) {
  const m = /^(?:web-v|v)?(\d{4})\.(\d{2})\.(\d{2})\.(\d{2})$/.exec(String(v == null ? "" : v).trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts[1] < 1 || parts[1] > 12 || parts[2] < 1 || parts[2] > 31 || parts[3] < 1) return null;
  return parts;
}
// The plain form, "2026.12.06.01", or null.
export function webVersionText(v) {
  const p = parseWebVersion(v);
  return p ? p[0] + "." + p.slice(1).map(n => String(n).padStart(2, "0")).join(".") : null;
}
// < 0 when a is older than b, 0 the same, > 0 newer. Something that isn't a version is older than any version.
export function compareWebVersions(a, b) {
  const x = parseWebVersion(a), y = parseWebVersion(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// GitHub's releases list → the newest published web release { version, url, publishedAt }, or null. Drafts, pre-releases
// and other tags (desktop-v…) don't count. The link is the release's own page on this repository, or one made from the tag.
export function newestWebRelease(list) {
  let best = null;
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || r.draft || r.prerelease) continue;
    const tag = String(r.tag_name || "");
    if (!tag.startsWith(UPDATE_TAG_PREFIX)) continue;
    const version = webVersionText(tag);
    if (!version || (best && compareWebVersions(version, best.version) <= 0)) continue;
    const page = String(r.html_url || "");
    best = { version, url: page.startsWith(RELEASE_PAGE_PREFIX) ? page : RELEASE_PAGE_PREFIX + "tag/" + UPDATE_TAG_PREFIX + version,
      publishedAt: typeof r.published_at === "string" ? r.published_at.slice(0, 40) : null };
  }
  return best;
}

// The Atom feed → the same shape as the API's list ({ tag_name, html_url, published_at }); only this repository's
// release pages count. The feed has no drafts (they aren't public), and says nothing of pre-releases.
export function releasesFromFeed(xml) {
  const out = [];
  for (const m of String(xml || "").matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const href = /<link[^>]*rel="alternate"[^>]*href="([^"]+)"/.exec(m[1]) || /<link[^>]*href="([^"]+)"[^>]*rel="alternate"/.exec(m[1]);
    const t = href && /^https:\/\/github\.com\/OpenDecoDesk\/opendecodesk\/releases\/tag\/([A-Za-z0-9._-]+)$/.exec(href[1]);
    if (!t) continue;
    const updated = /<updated>([^<]{1,40})<\/updated>/.exec(m[1]);
    out.push({ tag_name: t[1], html_url: href[1], published_at: updated ? updated[1] : null, draft: false, prerelease: false });
  }
  return out;
}

const readJson_ = async (db, key) => {
  try {
    const row = await db.prepare("SELECT value FROM global_settings WHERE key = ?").bind(key).first();
    const v = row && row.value ? JSON.parse(row.value) : null;
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch (e) { return null; }
};
const writeStmt_ = (db, key, value) => db.prepare("INSERT OR REPLACE INTO global_settings (key, value) VALUES (?, ?)").bind(key, JSON.stringify(value));

// Global settings → Updates: { on } — on unless it was turned off.
export async function getUpdateCheckSetting(db) {
  const v = db ? await readJson_(db, UPDATE_SETTING_KEY) : null;
  return { on: !(v && v.on === false) };
}
// For Global settings → Save (orders.js saveGlobalSettingsAll): { value, stmts }. `on` must be true or false.
export function buildUpdateCheckSetting(db, input) {
  if (!input || typeof input.on !== "boolean") { const e = new Error("Say whether to check for updates (on or off)."); e.userFacing = true; throw e; }
  const value = { on: input.on };
  return { value, stmts: [writeStmt_(db, UPDATE_SETTING_KEY, value)] };
}
// The last check's record, as stored (or null).
export async function getLastUpdateCheck(db) { return db ? readJson_(db, UPDATE_CHECK_KEY) : null; }

// Why this install doesn't check, or "" when it does: the desktop program, a dev build, or switched off.
export async function updateCheckOff(env, version = WEB_VERSION) {
  if (isDesktopEdition(env)) return "desktop";
  if (!parseWebVersion(version)) return "dev";
  if (!env || !env.DB) return "no database";
  return (await getUpdateCheckSetting(env.DB)).on ? "" : "off";
}

// The daily check, from the hourly cron. → { ran: false, reason } or { ran: true, ok, latest }. Never throws: GitHub
// slow, down or answering nonsense, or the database refusing, is logged and that's all. `force` is Check now: it asks
// even if today's check has run, unless the last one was under a minute ago (CHECK_NOW_GAP_MS: reason "just checked").
// The next daily check counts its day from this one.
export async function runUpdateCheck(env, { now = Date.now(), fetchImpl = (typeof fetch === "function" ? fetch : null), version = WEB_VERSION, timeoutMs = UPDATE_TIMEOUT_MS, force = false } = {}) {
  try {
    const off = await updateCheckOff(env, version);
    if (off) return { ran: false, reason: off };
    const last = await getLastUpdateCheck(env.DB);
    const lastAt = last && Date.parse(last.checkedAt);
    if (Number.isFinite(lastAt) && now - lastAt >= 0 && now - lastAt < (force ? CHECK_NOW_GAP_MS : UPDATE_CHECK_EVERY_MS)) return { ran: false, reason: force ? "just checked" : "checked today" };
    const record = { checkedAt: new Date(now).toISOString(), ok: false, latest: (last && last.latest) || null };
    let latest = null, error = "";
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    let timer = null;
    try {
      if (!fetchImpl) throw new Error("no fetch");
      const late = new Promise((_, no) => { timer = setTimeout(() => { no(new Error("no answer in " + Math.round(timeoutMs / 1000) + " seconds")); if (ctrl) ctrl.abort(); }, timeoutMs); });
      late.catch(() => {});
      const ask = (url, accept, auth) => Promise.race([fetchImpl(url, { method: "GET", headers: Object.assign({ "Accept": accept, "User-Agent": "OpenDecoDesk" }, auth ? { "Authorization": "Bearer " + auth } : {}), signal: ctrl ? ctrl.signal : undefined }), late]);
      // The API first: with the one-click update's token (selfUpdate.js) when there is one, which has its own,
      // larger limit; nothing else goes with it.
      const token = String((env && env.GITHUB_UPDATE_TOKEN) || "").trim();
      let list = null, apiError = "", known = null;
      try {
        const res = await ask(RELEASES_URL, "application/vnd.github+json", token);
        if (!res || !res.ok) throw new Error("GitHub answered " + (res ? res.status : "nothing"));
        list = await Promise.race([res.json(), late]);
        if (!Array.isArray(list)) throw new Error("GitHub's answer wasn't a list of releases");
      } catch (e) {
        if (/^no answer in/.test(String(e && e.message))) throw e;
        apiError = String((e && e.message) || e);
        // Then the public feed of releases, which isn't held to the API's hourly limit.
        const res = await ask(RELEASES_FEED_URL, "application/atom+xml", "");
        if (!res || !res.ok) throw new Error(apiError + "; the releases feed answered " + (res ? res.status : "nothing"));
        const xml = await Promise.race([res.text(), late]);
        if (!/<feed[\s>]/.test(String(xml))) throw new Error(apiError + "; the releases feed wasn't a feed");
        list = releasesFromFeed(xml);
        known = last && last.latest;   // the feed has the last few releases of every kind: a newer one already known still counts
      }
      latest = newestWebRelease(list);
      if (known && compareWebVersions(known.version, latest && latest.version) > 0) latest = known;
    } catch (e) { error = String((e && e.message) || e).slice(0, 200); }
    finally { if (timer) clearTimeout(timer); }
    if (error) {
      record.error = error;
      console.warn("OpenDecoDesk web " + version + ": the update check failed (" + error + "); trying again tomorrow.");
    } else {
      record.ok = true;
      record.latest = latest;
      console.log("OpenDecoDesk web " + version + ": the newest web release is " + (latest ? latest.version : "none yet") +
        (latest && compareWebVersions(latest.version, version) > 0 ? " — an update is available." : "."));
    }
    try { await writeStmt_(env.DB, UPDATE_CHECK_KEY, record).run(); }
    catch (e) { console.warn("The update check's answer couldn't be saved:", (e && e.message) || e); }
    return { ran: true, ok: record.ok, latest: record.latest, error: error || undefined };
  } catch (e) {
    console.warn("The update check failed:", (e && e.message) || e);
    return { ran: false, reason: "error" };
  }
}

// What an Admin's page shows: { version, url, howTo } while a newer web release is known and they haven't closed it for
// that version or a newer one (their own prefs.webUpdate.dismissed), else null. Only reads the database.
export async function webUpdateNotice(env, prefs, version = WEB_VERSION) {
  if (await updateCheckOff(env, version)) return null;
  const last = await getLastUpdateCheck(env.DB);
  const latest = last && last.latest;
  if (!latest || compareWebVersions(latest.version, version) <= 0) return null;
  const dismissed = prefs && prefs.webUpdate && prefs.webUpdate.dismissed;
  if (dismissed && compareWebVersions(dismissed, latest.version) >= 0) return null;
  const url = String(latest.url || "");
  return { version: webVersionText(latest.version), url: url.startsWith(RELEASE_PAGE_PREFIX) ? url : RELEASE_PAGE_PREFIX + "tag/" + UPDATE_TAG_PREFIX + webVersionText(latest.version), howTo: HOW_TO_UPDATE_URL };
}

// Global settings → Updates: the version, the switch, the last check — and whether this install can check at all.
export async function updateCheckStatus(env, version = WEB_VERSION) {
  const desktop = isDesktopEdition(env);
  const setting = env && env.DB ? await getUpdateCheckSetting(env.DB) : { on: true };
  const last = env && env.DB && !desktop ? await getLastUpdateCheck(env.DB) : null;
  return { version: webVersionText(version) || "dev", dev: !parseWebVersion(version), desktop, on: setting.on,
    lastCheck: last ? { checkedAt: last.checkedAt || null, ok: last.ok === true, latest: last.latest ? webVersionText(last.latest.version) : null } : null,
    available: !desktop && parseWebVersion(version) && last && last.latest && compareWebVersions(last.latest.version, version) > 0 ? webVersionText(last.latest.version) : null };
}
