// The desktop program's server: the Worker (src/worker.js) run by Miniflare — Cloudflare's own
// local runtime, the one `wrangler dev` uses — with its database, files and Durable Object kept in
// a folder on this computer. desktop/main.js starts it and points the window at it; it also runs on
// its own, without Electron, for trying the desktop edition in a browser:
//
//   node desktop/server.js [data folder]      → prints the address to open
//
// Nothing here talks to Cloudflare. The server listens on 127.0.0.1 only, and the Worker answers
// only to the names localhost / 127.0.0.1 (hostConfig.js, EDITION=desktop).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { readSources, migrate, pendingMigrations } = require("./migrate.js");
const { FileStore, copyFromR2 } = require("./files.js");
const { Mailer, cleanSmtpSettings } = require("./mailer.js");
const { newBindingKey, guard } = require("./binding-key.js");
const { startGuarded } = require("./loopback-guard.js");
const { noteServer, forgetServer, stopLeftover } = require("./leftover-server.js");
const { RECOVERY_FILE, SEALED_SECRETS, newRecoveryKey, readKey, keyMark, secretsMark, open, databaseSums, isMacSidecar, sealInto, readSealed, sealedIn } = require("./recovery.js");
const { displayVersion } = require("./version.js");

// Pictures are stored with this address (R2_PUBLIC_BASE), whatever port the server is on, so they
// keep working when the port changes. ".invalid" can never be a real address (RFC 2606); the
// desktop window answers it from the IMAGES bucket (main.js), and the Worker's own picture
// handling (image-proxy.js, orphanImages.js) reads it like any image host.
const IMAGES_HOST = "images.desktop.invalid";
const IMAGES_BASE = "https://" + IMAGES_HOST;

// Where the Worker's own fetch() may connect: the public internet only. Miniflare's default also allows
// this computer and its private network (for local development), so a link the Worker is asked to fetch —
// a vendor image (vendorImages.js), a supplier's web-service address — could reach the owner's router or
// another machine at home or at work. This is the same network service Miniflare uses by default (workerd
// resolves the name and checks every address it connects to, so a name that resolves to a private address
// is refused too), minus the private ranges; the deny list adds blocks that aren't the public internet but
// may not count as "private". Public requests go exactly as before. The MAILER binding and the
// buckets aren't outbound requests and aren't affected. Windows needs the system's root certificates
// listed, as Miniflare does for its default.
const WORKER_OUTBOUND = {
  network: {
    allow: ["public"],
    deny: ["0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4", "fc00::/7", "fe80::/10", "ff00::/8"],
    tlsOptions: { trustBrowserCas: true, trustedCertificates: process.platform === "win32" ? Array.from(require("tls").rootCertificates) : [] },
  },
};

// The repository files the program carries: the Worker, the pages, the database files.
function appRoot() {
  return path.join(__dirname, "..");
}

// desktop.json in the data folder: the port to reuse, the secrets the Worker signs and
// encrypts with, and the last migration this database has had. `protect` / `unprotect` encrypt the
// secrets at rest when the program provides them (Electron's safeStorage, main.js); without them
// (node desktop/server.js) the file holds them as they are — it is the user's own folder.
//
// Without those secrets nobody's password works, so desktop-copy.json is a second copy, written each time just after it
// and read when desktop.json is missing or damaged, or its secrets can't be opened. → { cfg, secrets, bytes, fromCopy }:
// secrets null when neither file gives them (cfg then says whether there are any, saved but unreadable here), bytes the
// file as it was read.
const CONFIG_FILE = "desktop.json", CONFIG_COPY = "desktop-copy.json";
function loadConfig(dataDir, { unprotect } = {}) {
  let locked = null, bare = null;
  for (const name of [CONFIG_FILE, CONFIG_COPY]) {
    let bytes, cfg, secrets = null;
    try { bytes = fs.readFileSync(path.join(dataDir, name)); cfg = JSON.parse(bytes.toString("utf8")); } catch (e) { continue; }   // missing or damaged
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    const found = { cfg, secrets: null, bytes, fromCopy: name === CONFIG_COPY };
    if (cfg.secrets && typeof cfg.secrets === "object") secrets = cfg.secrets;
    else if (typeof cfg.secretsProtected === "string") {
      if (unprotect) { try { secrets = JSON.parse(unprotect(cfg.secretsProtected)); } catch (e) { secrets = null; } }
      if (!secrets || typeof secrets !== "object") { locked = locked || found; continue; }
    } else { bare = bare || found; continue; }   // no secrets in it at all
    return { ...found, secrets };
  }
  return locked || bare || { cfg: {}, secrets: null, bytes: null, fromCopy: false };
}
// Written beside the file and moved into its place once it is safely on the disk, so a power cut leaves the old file or
// the new one, never part of one.
function writeWhole_(file, data) {
  try {
    const f = fs.openSync(file + ".tmp", "w", 0o600);
    try { fs.writeFileSync(f, data); fs.fsyncSync(f); } finally { fs.closeSync(f); }
    renameFolder(file + ".tmp", file);
  } catch (e) {
    rmQuietly(file + ".tmp");
    throw Object.assign(new Error("Writing " + file + " did not finish: " + copyFailure(e) + "."), { code: e && e.code });
  }
}
// desktop.json, then its second copy. One that can't be written now is removed: it would hold older secrets.
function writeConfig_(dataDir, data) {
  fs.mkdirSync(dataDir, { recursive: true });
  writeWhole_(path.join(dataDir, CONFIG_FILE), data);
  const copy = path.join(dataDir, CONFIG_COPY);
  try { writeWhole_(copy, data); } catch (e) { rmQuietly(copy + ".tmp"); rmQuietly(copy); }
}
function saveConfig(dataDir, cfg, secrets, { protect } = {}) {
  const out = { ...cfg };
  delete out.secrets; delete out.secretsProtected;
  if (protect) out.secretsProtected = protect(JSON.stringify(secrets));
  else out.secrets = secrets;
  writeConfig_(dataDir, JSON.stringify(out, null, 2));
}
const newSecret = () => crypto.randomBytes(32).toString("hex");
// RECOVERY_KEY opens the program's backups on another computer (recovery.js). Never given to the Worker.
function makeSecrets() {
  // SIGNING_SECRET: short-lived links to receipts and design files. PROXY_ADMIN_PASSPHRASE: the
  // installer's passphrase (adminAuth.js) — the way in to a new install, which the program uses
  // for the first sign-in and nobody types. VENDOR_CREDENTIALS_KEY: encrypts saved supplier logins.
  // PASSWORD_PEPPER: the key every stored password is hashed with (adminAuth.js).
  return { SIGNING_SECRET: newSecret(), PROXY_ADMIN_PASSPHRASE: newSecret(), VENDOR_CREDENTIALS_KEY: newSecret(), PASSWORD_PEPPER: newSecret(), RECOVERY_KEY: newRecoveryKey() };
}
// Secrets a newer program needs that an older one didn't make, added to the saved ones — never replacing one that
// is there: a new PASSWORD_PEPPER would void every password made under the old one. (Passwords from before there
// was a pepper keep working, and move to it as each user next signs in.)
function withNewSecrets(secrets) {
  return secrets.PASSWORD_PEPPER && secrets.RECOVERY_KEY ? secrets
    : { ...secrets, PASSWORD_PEPPER: secrets.PASSWORD_PEPPER || newSecret(), RECOVERY_KEY: secrets.RECOVERY_KEY || newRecoveryKey() };
}

// public/_headers is written for the web. In the window (main.js) its Content-Security-Policy is
// rewritten by this, without the parts that only make sense online: Cloudflare's analytics and bot
// check, and web fonts from Google (bundled instead).
function desktopCsp(csp) {
  return csp.split(";").map(d => d.trim()).filter(Boolean).map(d => {
    const [name, ...vals] = d.split(/\s+/);
    // http://127.0.0.1:8787 stays: it is the send-agent on this same computer (machines, admin.js).
    const keep = vals.filter(v => !/cloudflareinsights|challenges\.cloudflare|fonts\.googleapis|fonts\.gstatic/.test(v));
    if (name === "font-src") keep.push("'self'");
    if (name === "frame-src" && !keep.length) keep.push("'none'");
    return [name, ...new Set(keep)].join(" ");
  }).join("; ");
}

// Whether an active admin has a password that works under this passphrase — when none does, the
// passphrase opens the admin (adminAuth.js bootstrapState). A password record carries a mark of
// the passphrase it was made under (adminAuth.js secretMark_), so after Reset sign-in no record
// counts. Asked before offering the passphrase, so a normal start never spends a failed sign-in.
const passphraseMark_ = (passphrase) => crypto.createHmac("sha256", String(passphrase)).update("odd-admin-password-v1").digest("hex").slice(0, 16);
async function adminPasswordMarks_(db) {
  const { results } = await db.prepare("SELECT password FROM users WHERE role = 'admin' AND status = 'active'").all();
  return (results || []).map((r) => { try { return JSON.parse(r.password).mark; } catch (e) { return null; } }).filter(Boolean);
}
const adminMarks_ = async (db) => [...new Set(await adminPasswordMarks_(db))].sort();
async function adminHasUsablePassword(db, passphrase) {
  return (await adminPasswordMarks_(db)).includes(passphraseMark_(passphrase));
}

// Whether this database, when desktop.json can't be read, would be opened with secrets it doesn't go with: going on would
// void passwords. With none (`secrets` null) that is any database in use. The second copy may be older than a reset or a
// restore made with a program that didn't know of it, so its secrets must be shown to be the ones, by the marks of the
// Admins' passwords: each was made under them, or was there already at the start that noted them (cfg.adminMarks). When
// none was made under them (sign-in was reset and the account not set up yet; a restored backup nobody here can sign in
// to), they must be the very marks of that start.
async function secretsLost_(db, cfg, secrets) {
  try {
    const { n } = await db.prepare("SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM orgs) + (SELECT count(*) FROM orders) AS n").first();
    if (!Number(n)) return false;
    if (!secrets) return true;
    const marks = await adminMarks_(db), own = passphraseMark_(secrets.PROXY_ADMIN_PASSPHRASE), seen = Array.isArray(cfg.adminMarks) ? cfg.adminMarks : null;
    if (marks.includes(own)) return !marks.every((m) => m === own || (seen || []).includes(m));
    return !seen || marks.join() !== seen.join();
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return false;   // a first start that was cut off: nothing in it yet
    throw e;
  }
}

// The passphrase for the program's own first sign-in (main.js), and only while no admin has a password yet — after
// that the server refuses it anyway (adminAuth.js). Never once a backup has been restored here (cfg.restored, set by
// noteRestored): a backup whose users table was edited to leave no Admin password would otherwise hand the program to
// whoever restored it. Reset sign-in (which clears the mark) or Start fresh (wipeData removes desktop.json) is the
// way past that.
async function firstRunKeyFor(db, cfg, secrets) {
  if (cfg && cfg.restored) return null;
  return (await adminHasUsablePassword(db, secrets.PROXY_ADMIN_PASSPHRASE)) ? null : secrets.PROXY_ADMIN_PASSPHRASE;
}
async function lockedOutAfterRestoreFor(db, cfg, secrets) {
  return !!(cfg && cfg.restored) && !(await adminHasUsablePassword(db, secrets.PROXY_ADMIN_PASSPHRASE));
}

// Where everything is kept, inside the data folder.
// files/ holds pictures, receipts and design files as ordinary files (desktop/files.js); r2/ is where
// Miniflare kept them before that, copied into files/ on the first start that finds it.
const statePaths = (dataDir) => {
  const state = path.join(dataDir, "state");
  return { state, d1: path.join(state, "d1"), files: path.join(state, "files"), r2: path.join(state, "r2"), durableObjects: path.join(state, "do") };
};

// Why a copy stopped, in plain words, from the system's error (a full disk, a drive pulled out, …).
const COPY_FAILURES = {
  ENOSPC: "the disk is full", EDQUOT: "the disk is full", EROFS: "that disk can't be written to",
  EACCES: "this program isn't allowed to read or write there", EPERM: "this program isn't allowed to read or write there",
  ENOENT: "a folder or file was no longer there (was the disk disconnected?)", EIO: "the disk reported an error", ENOTCONN: "the disk was disconnected",
};
function copyFailure(e) {
  const plain = COPY_FAILURES[e && e.code], raw = String((e && e.message) || e);
  return plain ? plain + " (" + raw + ")" : raw;
}
const rmQuietly = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ } };
// Renames a folder (or a file), trying again for a couple of seconds when the system says it is busy: on Windows
// a virus scanner or the search index often still has a just-copied file open for a moment.
function renameFolder(from, to) {
  for (let tries = 0; ; tries++) {
    try { return fs.renameSync(from, to); }
    catch (e) {
      if (tries >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(e && e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

// Copies the stored state (database, files, mailbox) to a new folder — only while the server is
// stopped, so the copy is whole. Returns the folder (null when there is nothing to copy yet).
// The copy is made under another name, <dest>.partial, and gets its real name only once every file
// is there: a folder named like a backup is always a whole one. When the copy stops part-way (a full
// disk, a drive pulled out) the half-made folder is removed and this throws; nothing is left at dest.
// The secrets its passwords need go in too, sealed with the recovery key (recovery.js), once there is one.
// `cp` is fs.cpSync, replaced in the tests.
const PARTIAL = ".partial";
function copyState(dataDir, dest, { cp = fs.cpSync, unprotect, secrets, portable = false } = {}) {
  const { state } = statePaths(dataDir);
  if (!fs.existsSync(state)) return null;
  if (portable) return require("./portable.js").backup(dataDir, state, dest, secrets || loadConfig(dataDir, { unprotect }).secrets, renameFolder);
  if (fs.existsSync(dest)) throw new Error("There is already a folder named " + dest + "; nothing was copied.");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const partial = dest + PARTIAL;
  rmQuietly(partial);   // left by a copy that was cut off (the program closed part-way)
  try {
    cp(state, partial, { recursive: true, errorOnExist: true, force: false });
    sealInto(partial, secrets || loadConfig(dataDir, { unprotect }).secrets);
    renameFolder(partial, dest);
  } catch (e) {
    rmQuietly(partial);
    throw Object.assign(new Error("Copying the data to " + dest + " did not finish: " + copyFailure(e) + ". The half-made copy was removed."), { code: "COPY_FAILED", why: copyFailure(e) });
  }
  return dest;
}
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);

// The stamp of a new copy, later than every copy there is: they are kept and deleted by their stamps (pruneUpdateCopies),
// and on a computer whose clock was set back the new one would otherwise be the first to go.
function stampAfter_(names) {
  const last = names.map((n) => n.replace(/-first$/, "")).filter((n) => UPDATE_COPY_RE.test(n)).sort().pop(), now = stamp();
  if (!last || "before-update-" + now > last) return now;
  const at = Date.parse(last.slice(14, 24) + "T" + last.slice(25, 33).replace(/-/g, ":") + "Z");
  return Number.isFinite(at) ? new Date(at + 1000).toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19) : now;
}

// The copies made before an update are whole copies of the data (database and every stored file), one per
// update, so only the newest KEEP_UPDATE_COPIES are kept: older ones are deleted after a start that
// updated the database without trouble, but never the first or the last of an update that isn't through or has just
// gone through (copyBeforeUpdate_).
// Only folders named before-update-<stamp> directly inside
// backups/ are ever touched — never the data itself (state/), the owner's own backups, or the copies
// made before a restore (before-restore-…), which are the only copy of what was there.
// A before-update-<stamp>.partial folder is a copy that was cut off before it finished (copyState):
// it is never counted as one of the copies to keep, and is deleted here.
const KEEP_UPDATE_COPIES = 3;
const UPDATE_COPY_RE = /^before-update-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-first)?$/;
const UPDATE_PARTIAL_RE = /^before-update-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.partial$/;
function pruneUpdateCopies(dataDir, { keep = KEEP_UPDATE_COPIES, log = () => {} } = {}) {
  const backups = path.join(dataDir, "backups");
  let names;
  try {
    const dirs = fs.readdirSync(backups, { withFileTypes: true }).filter((d) => d.isDirectory());
    names = dirs.filter((d) => UPDATE_COPY_RE.test(d.name)).map((d) => d.name);
    for (const d of dirs) if (UPDATE_PARTIAL_RE.test(d.name)) rmQuietly(path.join(backups, d.name));
  }
  catch (e) { return []; }   // no backups folder yet
  const note = readUpdateNote_(dataDir) || {}, held = (n) => n === note.first || n === note.copy || (Array.isArray(note.made) && note.made.includes(n));
  // The stamps sort by time; the newest is always kept.
  const old = names.sort().reverse().sort((a, b) => held(b) - held(a)).slice(Math.max(1, keep));
  const state = path.resolve(statePaths(dataDir).state);
  const removed = [];
  for (const name of old) {
    const dir = path.resolve(backups, name);
    if (path.dirname(dir) !== path.resolve(backups) || dir === state) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); removed.push(dir); }
    catch (e) { log("Couldn't delete an old copy made before an update (" + dir + "): " + ((e && e.message) || e)); }
  }
  if (removed.length) log("Deleted " + removed.length + " older cop" + (removed.length === 1 ? "y" : "ies") + " made before an update (the newest " + Math.max(1, keep) + " are kept).");
  return removed;
}

// The copy made before an update changes the database. An update that fails is tried again at every start, each migration
// that went through staying in, so one copy serves all the tries. update-unfinished.json says, until the update is
// through: which copy (`copy`), what the data folder looked like when the last try ended (`left`), the first copy since
// the update began failing (`first`), all of its copies (`made`), and the migration it was to reach (`to`). The copy serves again only while the
// folder is exactly as that try left it. Otherwise it has been used since (by the version before, which still opens it
// when no migration went through) or is other data, so it is copied anew, and the first copy is kept too: named -first,
// which versions from before this leave alone when they delete older ones.
const updateNote_ = (dataDir) => path.join(dataDir, "update-unfinished.json");
function readUpdateNote_(dataDir) {
  try { const n = JSON.parse(fs.readFileSync(updateNote_(dataDir), "utf8")); return n && UPDATE_COPY_RE.test(n.copy) ? n : null; }
  catch (e) { return null; }
}
// Every file's name, size and time, in short. (-shm: SQLite's scratch memory, made anew whenever the database is opened.)
function folderMark_(dir) {
  const h = crypto.createHash("sha256");
  const walk = (d, rel) => {
    for (const x of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, x.name), name = rel + "/" + x.name;
      if (x.isDirectory()) walk(p, name);
      else if (!name.endsWith("-shm")) { const st = fs.statSync(p); h.update(JSON.stringify([name, st.size, st.mtimeMs])); }
    }
  };
  try { walk(dir, ""); } catch (e) { return null; }
  return h.digest("hex");
}
// Copies made before an update by a version that wrote no note: it copied everything at each try. They are the ones made
// since desktop.json was written, which every start that succeeds does — unless that file was put back from an earlier
// day (it keeps its date, but the disk's own record of the change is new): then some may be from other updates, and the
// newest two are left to the usual rule (pruneUpdateCopies).
function copiesWithoutNote_(dataDir, names) {
  const at = (name) => Date.parse(name.slice(14, 24) + "T" + name.slice(25, 33).replace(/-/g, ":") + "Z");
  let st = null;
  try { st = fs.statSync(path.join(dataDir, CONFIG_FILE)); } catch (e) { return { first: null, made: [] }; }
  const since = names.filter((n) => UPDATE_COPY_RE.test(n) && at(n) > st.mtimeMs && at(n) <= Date.now()).sort();
  return { first: since[0] || null, made: Math.abs(st.ctimeMs - st.mtimeMs) < 60000 ? since : since.slice(0, -2) };
}
// `asLeft`: the folder's mark at the beginning of this start, before anything opened the database.
//
// However a try ends (a power cut leaves no word of it, and then the data is copied again), at most two copies of one
// update stay: the first, and the newest that is whole. `made` lists its copies, so that no other is ever deleted here;
// the one before the newest goes only once the newest is whole.
function copyBeforeUpdate_(dataDir, { secrets, log, asLeft, latest }) {
  const backups = path.join(dataDir, "backups"), { state } = statePaths(dataDir), note = readUpdateNote_(dataDir);
  const whole = (name) => UPDATE_COPY_RE.test(name || "") && hasDatabase(path.join(backups, name));
  const save = (n) => writeWhole_(updateNote_(dataDir), JSON.stringify(n));
  let names = [];
  try { names = fs.readdirSync(backups); } catch (e) { names = []; }
  const before = note ? { first: note.first, made: [...(Array.isArray(note.made) ? note.made : []), note.copy] } : copiesWithoutNote_(dataDir, names);
  const made = [...new Set(before.made)].filter((n) => UPDATE_COPY_RE.test(n) && names.includes(n));
  // (Its new name, when the program was stopped just after giving it.)
  let first = [before.first, before.first + "-first", ...made].find(whole) || null;
  const deleteBut = (newest) => {
    for (const n of made) if (n !== first && n !== newest) rmQuietly(path.join(backups, n));
    return made.filter((n) => fs.existsSync(path.join(backups, n)));
  };
  if (note && note.left && note.left === asLeft && whole(note.copy)) {
    save({ ...note, to: latest, made: deleteBut(note.copy) });
    return log("The last update didn't finish. The data as it was before it is in " + path.join(backups, note.copy) + "; it isn't copied again.");
  }
  deleteBut(made.filter((n) => n !== first && whole(n)).pop());
  if (first && !first.endsWith("-first")) {
    try { renameFolder(path.join(backups, first), path.join(backups, first + "-first")); first += "-first"; } catch (e) { /* kept under its own name */ }
  }
  const name = "before-update-" + stampAfter_(names);
  made.push(name);
  const next = { copy: name, first: first || name, made, to: latest, left: folderMark_(state) };
  save(next);
  for (const n of names) if (UPDATE_PARTIAL_RE.test(n)) rmQuietly(path.join(backups, n));   // copies cut off part-way
  log("Copied the database before updating it: " + copyState(dataDir, path.join(backups, name), { secrets }));
  first = next.first;
  save({ ...next, made: deleteBut(name) });
}
// The try failed: what it left.
function noteUpdateLeft_(dataDir) {
  const note = readUpdateNote_(dataDir);
  try { if (note) writeWhole_(updateNote_(dataDir), JSON.stringify({ ...note, left: folderMark_(statePaths(dataDir).state) })); } catch (e) { /* then it is copied again */ }
}

// stopLeftover has closed the old worker. No prior owner can still be
// writing to the isolated database during startup.
async function unlockWorkspace(db) {
  await db.batch([
    db.prepare("DELETE FROM exchange_links WHERE kind='guidedLock' AND remote='step'"),
    db.prepare("UPDATE exchange_pair SET lease=0 WHERE side='desktop' AND lease<>0")
  ]);
}

// Starts the server. Returns { url, port, mf, migrations, stop() }.
//   dataDir       the data folder (made if missing)
//   port          the port to try first (0 or missing: any free one); the one used is remembered
//   protect, unprotect   encrypt / decrypt the secrets at rest (optional, see loadConfig)
//   log           called with each message of the program's own (start-up, updates, copies)
//   onOutput      called with what the Worker prints (its console.log / console.error), as text;
//                 without it, Miniflare prints it to the terminal
//   renderPdf     (html, pageSize) → a PDF Buffer, for invoices emailed with their PDF (main.js);
//                 without it they go without one
//   mailTransport  stands in for the mail server (an object with sendMail), for the tests only
async function startServer({ dataDir, port, protect, unprotect, migrateVault, noAutoSignIn, log = () => {}, onOutput, renderPdf, mailTransport } = {}) {
  const { Miniflare } = require("miniflare");
  const root = appRoot();
  fs.mkdirSync(dataDir, { recursive: true });
  await stopLeftover(dataDir, { log });   // this program's own server, when it was stopped by force last time
  const workspace = require("./hybrid-workspace.js").recoverWorkspace(dataDir);
  finishWipe(dataDir, { protect, unprotect, log });   // Start fresh, cut off
  const putBack = putBackUnfinished(dataDir, { log });   // a restore that was cut off
  let { cfg, secrets, fromCopy } = loadConfig(dataDir, { unprotect });
  if (!secrets && (cfg.secrets || cfg.secretsProtected)) {
    // Saved secrets this start can't read (the system keychain locked or unavailable, or the folder
    // copied from another computer). Never replaced silently: every password is keyed with the
    // passphrase (adminAuth.js), so new secrets would void them all. The program asks first
    // (main.js), and resetSignIn() is the deliberate way to start over.
    throw Object.assign(new Error("The saved secrets in desktop.json couldn't be read on this computer."), { code: "SECRETS_UNREADABLE" });
  }
  const fresh = !secrets, had = secrets, { state } = statePaths(dataDir), asLeft = readUpdateNote_(dataDir) ? folderMark_(state) : null;
  // Secrets that may not be the ones this data goes with: asked of the database before anything is written.
  if ((fresh || fromCopy) && hasDatabase(state) && await withDatabase_(state, (db) => secretsLost_(db, cfg, secrets))) {
    throw Object.assign(new Error("The program's settings file (desktop.json), which holds the secrets your passwords are made with, is missing or damaged, and its second copy (desktop-copy.json) can't stand in for it. Nothing was changed. " +
      "If you have an earlier desktop.json, from a backup of this computer, put it back in the data folder and open the program again."), { code: "SECRETS_UNREADABLE", damaged: true });
  }
  let copyFrom = null;   // when the second copy was written, once it has taken the first one's place
  if (fromCopy) {
    copyFrom = fs.statSync(path.join(dataDir, CONFIG_COPY)).mtime.toISOString();
    log("desktop.json was missing or damaged: its second copy, desktop-copy.json, written " + copyFrom + ", took its place. A Shippo key, mailbox, supplier connections or recovery key changed after that with an older version of the program are as they were then.");
  }
  secrets = fresh ? makeSecrets() : withNewSecrets(secrets);
  // Saved now: the copy made next is sealed with them, and a first start that is cut off leaves no data without them.
  const back = takeBackUnread_(cfg, secrets, { unprotect, log });
  if (back.took) ({ cfg, secrets } = back);
  if (noAutoSignIn) {
    delete secrets.AUTO_SIGNIN_PASSWORD;
    delete cfg.autoSignInEmail;
    delete cfg.autoSignInSinceRestore;
  }
  if (secrets !== had || fromCopy || migrateVault || noAutoSignIn || (protect && cfg.secrets))
    saveConfig(dataDir, cfg, secrets, { protect });
  const src = readSources(root);
  const latest = src.migrations[src.migrations.length - 1].name;
  // Check the actual migration log, even when desktop.json already names the latest
  // file. Close the database before copying, then verify the plan before the first write.
  const pending = hasDatabase(state) ? await withDatabase_(state, (db) => pendingMigrations(db, src.migrations)) : [];
  if (pending.length) copyBeforeUpdate_(dataDir, { secrets, log, asLeft, latest });
  const beforeChange = (names) => {
    if (names.length !== pending.length || names.some((name, i) => name !== pending[i].name))
      throw new Error("The database changed during startup. No updates were applied. Open the program again.");
  };
  const paths = statePaths(dataDir);
  const store = new FileStore(paths.files);
  // Website recovery archives outlive both the disposable database and its
  // reset. They are never addressable through the three application buckets.
  const recoveryStore = workspace.active && new FileStore(path.join(dataDir, "backups", "website-recovery"), ["recovery"]);
  await copyOldR2_(Miniflare, paths, store, dataDir, log);
  // This start's key for the program's own services (binding-key.js): Miniflare answers the Node
  // functions below through a web server of its own on 127.0.0.1, which any program on this computer
  // could reach, so the store and the mail sender answer only requests carrying the key. Kept in memory
  // only (not in desktop.json, the log or a backup) and given only to the "files" and "mailer"
  // workers, whose wrapped bindings add it; the app Worker's own bindings don't include it.
  const bindingKey = newBindingKey();
  // The Worker's buckets (IMAGES, RECEIPTS, DESIGNS) are files in state/files: each is a "wrapped
  // binding" made by desktop/r2-files-binding.mjs, whose requests the store answers here in Node.
  const bucket = (name) => ({ scriptName: "files", bindings: { BUCKET: name } });
  // Email through the owner's mailbox (Global settings → Email), once it is set up: the Worker's
  // MAILER binding (desktop/mailer-binding.mjs) is answered here by mailer.js, which alone holds the password.
  // Turned off (Global settings → Features → Email unticked) the mailbox is kept for next time, unused.
  const mailer = cfg.smtp && secrets.SMTP_PASSWORD && !cfg.emailOff ? new Mailer(cfg.smtp, secrets.SMTP_PASSWORD, { log, renderPdf, transport: mailTransport }) : null;
  const options = (p) => ({
    host: "127.0.0.1",
    port: p,
    ...(onOutput ? { handleRuntimeStdio: (stdout, stderr) => {
      stdout.on("data", (d) => onOutput(String(d)));
      stderr.on("data", (d) => onOutput(String(d)));
    } } : {}),
    d1Persist: paths.d1,
    durableObjectsPersist: paths.durableObjects,
    cachePersist: false,
    workers: [{
      name: "app",
      modules: true,
      modulesRoot: root,
      // The Worker's files are ES modules with a .js name (there is no package.json "type" for them).
      modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
      scriptPath: path.join(root, "src", "worker.js"),
      compatibilityDate: "2025-09-01",
      assets: {
        directory: path.join(root, "public"),
        binding: "ASSETS",
        routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: false, static_routing: { user_worker: ["/api/*"] } },
        assetConfig: { not_found_handling: "single-page-application", html_handling: "auto-trailing-slash", has_static_routing: true },
      },
      d1Databases: { DB: "desktop" },
      wrappedBindings: { IMAGES: bucket("images"), RECEIPTS: bucket("receipts"), DESIGNS: bucket("designs"), ...(recoveryStore ? { HYBRID_RECOVERY: bucket("recovery") } : {}), ...(mailer ? { MAILER: { scriptName: "mailer" } } : {}) },
      durableObjects: { AGENT_MAILBOX: "AgentMailbox" },
      // DESKTOP_SUPPLIERS: the owner turned on supplier connections (Global settings), which need the
      // internet — hostConfig.js desktopSuppliersOn. DESKTOP_EMAIL: email is set up (desktopEmailOn),
      // sent from EMAIL_FROM, the mailbox's address. The mailbox password isn't the Worker's.
      // DESKTOP_VERSION: the program's version (version.js), shown in the admin's header.
      bindings: { EDITION: "desktop", DESKTOP_VERSION: displayVersion(require("./package.json").version), R2_PUBLIC_BASE: IMAGES_BASE, ...withoutMailbox_(secrets), ...(cfg.supplierConnections ? { DESKTOP_SUPPLIERS: "on" } : {}),
        ...(workspace.active ? { HYBRID_WORKSPACE: JSON.stringify(workspace) } : {}),
        ...(mailer ? { DESKTOP_EMAIL: "on", EMAIL_FROM: mailer.settings.from } : {}) },
      outboundService: WORKER_OUTBOUND,
    }, {
      name: "files",
      modules: true,
      scriptPath: path.join(__dirname, "r2-files-binding.mjs"),
      bindings: { BINDING_KEY: bindingKey },
      serviceBindings: { STORE: guard(bindingKey, (request) => {
        const target = recoveryStore && new URL(request.url).pathname === "/recovery" ? recoveryStore : store;
        return target.handle(request);
      }) },
    }, ...(mailer ? [{
      name: "mailer",
      modules: true,
      scriptPath: path.join(__dirname, "mailer-binding.mjs"),
      bindings: { BINDING_KEY: bindingKey },
      serviceBindings: { SEND: guard(bindingKey, (request) => mailer.handle(request)) },
    }] : [])],
  });
  let mf = null, used = null;
  for (const p of [...new Set([port, cfg.port].filter(n => Number.isInteger(n) && n > 0)), 0]) {
    try {
      mf = await startGuarded(Miniflare, options(p), bindingKey, (child, command) => noteServer(dataDir, child, command));
      const url = await mf.ready;
      used = Number(url.port);
      break;
    } catch (e) {
      // The port is taken (another program, or this one already open): try the next. Anything
      // else is a real failure.
      if (p === 0 || !/EADDRINUSE|address already in use/i.test(String((e && e.message) || "") + String((e && e.code) || ""))) throw e;
      log("Port " + p + " isn't free; trying another.");
    }
  }
  let db, result, written, adminMarks;
  try {
    db = await mf.getD1Database("DB");
    result = await migrate(db, src, { beforeChange });
    await holdCampaigns(db, cfg, log);
    written = await recordDesktopEvents(db, cfg, log);   // menu resets, restores
    await holdHybridAfterRestore(db,cfg);
    if (workspace.active) await unlockWorkspace(db);
    adminMarks = await adminMarks_(db);
  } catch (e) {   // Stop before main.js attempts a restore.
    try { await mf.dispose(); forgetServer(dataDir); } catch (_) { /* best effort */ }
    noteUpdateLeft_(dataDir);
    throw e;
  }
  cfg = { ...cfg, adminMarks, port: used, lastMigration: latest, createdAt: cfg.createdAt || new Date().toISOString() };
  for (const k of written) delete cfg[k];
  saveConfig(dataDir, cfg, secrets, { protect });
  // The update went through: older copies made before updates can go (the newest few stay).
  pruneUpdateCopies(dataDir, { log });
  // Through, unless this is the version before, opened between tries of a newer one.
  if (!((readUpdateNote_(dataDir) || {}).to > latest)) rmQuietly(updateNote_(dataDir));
  const url = "http://localhost:" + used + "/";
  return {
    url, port: used, mf, migrations: result, fresh, putBack, copyFrom, hybridActive: workspace.active,
    async resumeConnection() {
      if (workspace.active) return true;
      return !!await db.prepare(`SELECT 1 FROM exchange_links a JOIN exchange_pair p
        ON p.workspace=json_extract(a.local,'$.identity.workspace')
        WHERE a.kind='guidedApproval' AND a.remote='current' AND p.side='desktop' AND p.peer IS NULL
        AND (json_extract(a.local,'$.rollbackPending')=1 OR json_extract(a.local,'$.expires')>?)`).bind(Date.now()).first();
    },
    // The passphrase for the program's own first sign-in (main.js); see firstRunKeyFor.
    firstRunKey: () => firstRunKeyFor(db, cfg, secrets),
    // A restored backup with no Admin who can sign in here: the sign-in screen points to Start fresh (main.js).
    lockedOutAfterRestore: () => lockedOutAfterRestoreFor(db, cfg, secrets),
    // A picture from the IMAGES bucket, for the window's images.desktop.invalid address — read
    // straight from its file.
    async image(key) {
      let obj = null;
      try { obj = store.get("images", key); } catch (e) { return null; }   // not a valid key
      if (!obj) return null;
      return { body: obj.body, contentType: (obj.httpMetadata && obj.httpMetadata.contentType) || "application/octet-stream" };
    },
    // Whether a Shippo key is set (carrier shipping, Global settings → Carrier shipping), never the key.
    hasShippoKey: () => !!secrets.SHIPPO_API_KEY,
    // Whether supplier connections (PromoStandards) are turned on.
    suppliersOn: () => !!cfg.supplierConnections,
    // Email (Global settings → Features → Email): the mailbox's saved settings, never its password,
    // and whether email is on; null when no mailbox has been saved.
    emailSettings: () => (cfg.smtp ? { ...cfg.smtp, on: !!mailer } : null),
    // When this data folder was first used and last backed up (File → Back up…), for the reminder.
    backupStatus: () => ({
      createdAt: cfg.createdAt || null, lastBackupAt: cfg.lastBackupAt || null, lastOtherVolumeAt: cfg.lastOtherVolumeAt || null,
      daily: cfg.dailyBackup ? { keep:cfg.dailyBackup.keep || 0, lastAt:cfg.dailyBackup.lastAt || null, failed:!!cfg.dailyBackup.failed } : null,
    }),
    // The path comes from the native picker only. Never give the renderer the file system path.
    configureDailyBackup(folder,keep=0) {
      require("./hybrid-workspace.js").noWorkspace(dataDir);
      const current=loadConfig(dataDir,{unprotect});
      if (!current.secrets) throw Error("Cannot save the backup schedule.");
      const dailyBackup=folder ? chooseBackupFolder(dataDir,folder) : null;
      if (dailyBackup && keep===7) dailyBackup.keep=7;
      saveConfig(dataDir,{...current.cfg,dailyBackup},current.secrets,{protect});
      cfg.dailyBackup=dailyBackup;
    },
    dailyBackupDue: () => !workspace.active && dailyBackupDue(cfg.dailyBackup),
    // The Worker's scheduled handler, which in the desktop version only checks tracking (src/worker.js):
    // run by main.js while the program is open, since there is no cron here.
    async runHybrid(force) {
      const worker=await mf.getWorker();
      await worker.scheduled({scheduledTime:new Date(),cron:force ? "hybrid-wake" : "hybrid"});
      const state=await db.prepare(`SELECT minutes,lastSync,
        (SELECT local FROM exchange_links WHERE kind='hybridHealth' AND remote='automatic') automatic
        FROM exchange_pair WHERE side='desktop' AND minutes>0 AND revoked=0`).first();
      if (!state) return 300000;
      const last=JSON.parse(state.automatic || "{}");
      const next=(!state.lastSync || last.at>=state.lastSync) && last.next || Date.parse(state.lastSync)+state.minutes*60000;
      return next>Date.now() ? Math.min(3600000,next-Date.now()) : 60000;
    },
    async runScheduled() {
      const worker = await mf.getWorker();
      return worker.scheduled({ scheduledTime: new Date(), cron: "desktop" });
    },
    // Email campaigns (migrations/0117): scheduled ones that are due start and the next emails go — called every
    // minute by main.js while email is set up (the Worker's scheduled handler, cron "campaigns", does only that).
    async runCampaigns() {
      const worker = await mf.getWorker();
      return worker.scheduled({ scheduledTime: new Date(), cron: "campaigns" });
    },
    async stop() { await mf.dispose(); forgetServer(dataDir); },
  };
}

// Pictures, receipts and design files kept by Miniflare's own storage (the desktop program before they
// became plain files, or a backup from then that was restored) are copied into state/files once.
// Miniflare's folder then moves to backups/ — out of state/, so later backups don't carry it twice —
// and is kept there until the owner deletes it.
async function copyOldR2_(Miniflare, paths, store, dataDir, log) {
  if (!fs.existsSync(paths.r2)) return 0;
  const mf = await startGuarded(Miniflare, { host: "127.0.0.1", port: 0, modules: true, script: "export default { fetch() { return new Response(null); } }",
    r2Buckets: ["IMAGES", "RECEIPTS", "DESIGNS"], r2Persist: paths.r2 });
  let copied;
  try { copied = await copyFromR2(store, (name) => mf.getR2Bucket(name)); }
  finally { await mf.dispose(); }
  const aside = path.join(dataDir, "backups", "miniflare-files-" + stamp());
  fs.mkdirSync(path.dirname(aside), { recursive: true });
  fs.renameSync(paths.r2, aside);
  log("Moved " + copied + " stored file(s) from Miniflare's storage to " + paths.files + " (the old copy is in " + aside + ").");
  return copied;
}

const UNREAD_KEPT = 5;
// Secrets set aside unread when sign-in was reset: once they open, the set joins the earlier ones (so the backups made
// under it open again here), and what nothing has taken the place of — a Shippo key, a mailbox's password — comes back.
// The passwords made under them don't: those accounts were set up again. Nor does what was set or removed since, or
// anything at all once Start fresh ran (notFromUnread_): the set then only opens the backups made under it.
function notFromUnread_(cfg, keys) {
  if (!Array.isArray(cfg.secretsUnread) || !cfg.secretsUnread.length) return cfg;
  return { ...cfg, secretsUnread: cfg.secretsUnread.map((x) => {
    const was = typeof x === "string" ? { set: x, not: [] } : x || {};
    return { set: was.set, not: keys === "any" || was.not === "any" ? "any" : [...new Set([...(was.not || []), ...keys])] };
  }) };
}
function takeBackUnread_(cfg, secrets, { unprotect, log }) {
  if (!Array.isArray(cfg.secretsUnread) || !cfg.secretsUnread.length || !unprotect) return { cfg, secrets, took: false };
  const still = [], next = { ...cfg };
  let out = secrets, took = false;
  for (const x of cfg.secretsUnread) {
    const { set, not } = typeof x === "string" ? { set: x, not: [] } : { set: x && x.set, not: (x && x.not) || [] };
    let had = null;
    try { had = JSON.parse(unprotect(set)); } catch (e) { had = null; }
    if (!had || typeof had !== "object") { still.push(x); continue; }
    const seen = new Set([secretsMark(out)]);
    const sets = [...earlierSets_(out), ...withThisSet_(cfg, had)].filter((s) => !seen.has(secretsMark(s)) && seen.add(secretsMark(s))).slice(0, EARLIER_KEPT);
    const { AUTO_SIGNIN_PASSWORD, ...rest } = had;
    for (const k of not === "any" ? Object.keys(rest) : not) delete rest[k];
    out = { ...rest, ...out, EARLIER_SECRETS: sets };
    took = true;
  }
  if (still.length) next.secretsUnread = still; else delete next.secretsUnread;
  if (took) log("Saved secrets that couldn't be read when sign-in was reset can be read again: backups made with them open here again.");
  return { cfg: next, secrets: out, took };
}
// Locked out: new secrets. Every password stops working (they are keyed with the passphrase,
// adminAuth.js), so the next start signs in with the new passphrase and asks for a name, email and
// password again — the desktop version of `npm run setup -- --new-passphrase`. Only while stopped.
// The time is kept (signInResetAt) for the next start to write in the audit log (recordDesktopEvents).
function resetSignIn(dataDir, { protect, unprotect } = {}) {
  require("./hybrid-workspace.js").noWorkspace(dataDir);
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  const next = { ...(secrets || makeSecrets()), PROXY_ADMIN_PASSPHRASE: newSecret() };
  // No-login ends too: its password no longer works, and the account is set up again.
  delete next.AUTO_SIGNIN_PASSWORD;
  const nextCfg = { ...cfg, signInResetAt: new Date().toISOString() };
  delete nextCfg.autoSignInEmail;
  delete nextCfg.autoSignInSinceRestore;
  // Secrets the keychain won't open now may open later (it was locked, or refused): kept as they are, still encrypted,
  // for a later start to take back what they hold (takeBackUnread_).
  if (!secrets && typeof cfg.secretsProtected === "string") nextCfg.secretsUnread = [cfg.secretsProtected, ...(Array.isArray(cfg.secretsUnread) ? cfg.secretsUnread : [])].slice(0, UNREAD_KEPT);
  // A deliberate reset (an Admin signed in, or "No login required" on: menu-gate.js) sets the account up again even
  // on a restored install, so the setup passphrase is offered once more (firstRunKey).
  delete nextCfg.restored;
  saveConfig(dataDir, nextCfg, next, { protect });
}

// File → Restore a backup… finished (main.js): kept, like a reset, for the next start to write down (restoredAt), and
// for good (restored: firstRunKey never offers the setup passphrase again). desktop.json isn't in a backup, so the
// mark stays through later restores; Start fresh (wipeData) removes it with the rest. Only while stopped. The file is
// rewritten as it was read, the saved secrets untouched, so a mark is kept even when they can't be read here.
//
// "No login required" ends too (review, 2026-12-06). It was turned on by an Admin of the data that was here; the
// restored data has its own users, and its own Admins who may not want the computer to open without a password. Left
// on, the menu gate (menu-gate.js: single-user, so no sign-in asked) would let whoever is at the computer reset
// sign-in over the restored data and make themselves its Admin: Start fresh keeping the passwords → a new account with
// No login required → restore the before-wipe backup → Reset sign-in. So the email goes (autoSignIn is then off
// whatever the secrets hold), and the kept password with it when the secrets can be read and saved again here.
//
// The last step of a restore: what was here before gets its own secrets, sealed, if it has none yet, and the note that a
// restore is under way goes (putInPlace_).
function noteRestored(dataDir, { protect, unprotect } = {}) {
  const under = readUnfinished_(dataDir);
  if (under && under.aside) {
    const aside = path.join(dataDir, "backups", under.aside);
    if (fs.existsSync(aside) && !fs.existsSync(path.join(aside, RECOVERY_FILE))) sealInto(aside, loadConfig(dataDir, { unprotect }).secrets);
  }
  const { cfg } = loadConfig(dataDir, { unprotect });
  const next = { ...cfg, restoredAt: new Date().toISOString(), restored: true };
  delete next.autoSignInEmail;
  delete next.autoSignInSinceRestore;
  delete next.dailyBackup;  // The restored owner must choose where their records go.
  if (next.secrets && typeof next.secrets === "object") {
    next.secrets = { ...next.secrets };
    delete next.secrets.AUTO_SIGNIN_PASSWORD;
  } else if (typeof next.secretsProtected === "string" && protect && unprotect) {
    let secrets = null;
    try { secrets = JSON.parse(unprotect(next.secretsProtected)); } catch (e) { secrets = null; }
    if (secrets && "AUTO_SIGNIN_PASSWORD" in secrets) {
      delete secrets.AUTO_SIGNIN_PASSWORD;
      next.secretsProtected = protect(JSON.stringify(secrets));
    }
  }
  writeConfig_(dataDir, JSON.stringify(next, null, 2));
  fs.rmSync(unfinishedFile_(dataDir), { force: true });
}

// Reset sign-in and Restore a backup from the program's menu (main.js) can make whoever used them the Admin
// (menu-gate.js), so each is written down at the next start, in the database it started on: an audit log entry
// (actor "desktop") and a problem for the owner's roll-up and Communications (system_issues, kind desktop_menu).
// Both in one batch, so a failure writes neither, is logged, and the next start tries again (it never stops the
// start). Returns the desktop.json keys written (the caller clears them).
const DESKTOP_EVENTS = [
  { key: "signInResetAt", action: "security.desktop_signin_reset", say: "Sign-in was reset in the desktop program" },
  { key: "restoredAt", action: "security.desktop_restore", say: "A backup was restored from the desktop program's menu" },
];
// After a restore, no email campaign goes on by itself: the backup may be older than emails that have gone out since, and
// a campaign that was scheduled, getting ready or sending in it would send them again. Each waits (functions/_lib/campaigns.js
// HELD_KEY) until someone presses Go on. Done once for each restore, and before anything can send: when it can't be
// written the program doesn't start on this data.
async function holdCampaigns(db, cfg, log = () => {}) {
  if (!cfg || !cfg.restoredAt) return 0;
  const when = String(cfg.restoredAt), now = new Date().toISOString();
  const waiting = "FROM email_campaigns WHERE status IN ('scheduled', 'sending') AND NOT EXISTS (SELECT 1 FROM global_settings WHERE key = 'campaignsHeldFor' AND value = ?)";
  const r = await db.batch([
    db.prepare(`INSERT INTO system_issues (kind, n, sample, at) SELECT 'campaign_failed', count(*), 'Paused because a backup was restored. Open each on the Email campaigns page and press Go on, or cancel it.', ? ${waiting} HAVING count(*) > 0`).bind(now, when),
    db.prepare(`INSERT OR REPLACE INTO global_settings (key, value) SELECT 'campaignHeld:' || id, json_object('at', ?, 'why', 'restored') ${waiting}`).bind(now, when),
    db.prepare("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('campaignsHeldFor', ?)").bind(when),
  ]);
  const n = Number(r && r[1] && r[1].meta && r[1].meta.changes) || 0;
  if (n) log("Email campaigns paused after the restore: " + n);
  return n;
}
async function holdHybridAfterRestore(db, cfg) {
  // Persist the review gate before the transient restore event can be cleared.
  // Do not allow an old in-flight lease to block a reviewed recovery forever.
  if (cfg.restoredAt) await db.batch([
    db.prepare(`INSERT OR REPLACE INTO exchange_links(kind,remote,local,revision)
      SELECT 'hybridHealth','restore',?,0 FROM exchange_pair WHERE id=1 AND side='desktop'`).bind(cfg.restoredAt),
    db.prepare("UPDATE exchange_pair SET lease=0 WHERE id=1 AND side='desktop'"),
  ]);
}

async function recordDesktopEvents(db, cfg, log = () => {}) {
  const due = DESKTOP_EVENTS.filter((e) => cfg && cfg[e.key]);
  if (!due.length) return [];
  const now = new Date().toISOString();
  try {
    await db.batch(due.flatMap((e) => [
      db.prepare("INSERT INTO audit_log (createdAt, orgId, orderId, action, detail, actor, ip) VALUES (?, NULL, NULL, ?, ?, 'desktop', NULL)")
        .bind(now, e.action, JSON.stringify({ at: String(cfg[e.key]) })),
      db.prepare("INSERT INTO system_issues (kind, n, sample, at) VALUES ('desktop_menu', 1, ?, ?)")
        .bind((e.say + " at " + String(cfg[e.key])).slice(0, 200), now),
    ]));
  } catch (e) {
    log("Couldn't write the reset or restore in the audit log (tried again at the next start): " + ((e && e.message) || e));
    return [];
  }
  log("Written in the audit log: " + due.map((e) => e.action).join(", "));
  return due.map((e) => e.key);
}

// The Shippo key (carrier rates, labels, tracking), kept with the other secrets in desktop.json —
// encrypted where the system has a keychain. null removes it. Only while stopped: the server reads
// the secrets when it starts.
function setShippoKey(dataDir, key, { protect, unprotect } = {}) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (!secrets) throw new Error("The saved secrets couldn't be read, so the key can't be saved with them.");
  const next = { ...secrets };
  const k = key == null ? "" : String(key).trim();
  if (k) next.SHIPPO_API_KEY = k; else delete next.SHIPPO_API_KEY;
  saveConfig(dataDir, notFromUnread_(cfg, ["SHIPPO_API_KEY"]), next, { protect });
}

// The secrets the Worker gets: all but the mailbox password, which only mailer.js uses, and the no-login password,
// which only main.js uses (setAutoSignIn).
function withoutMailbox_(secrets) {
  const out = { ...secrets };
  delete out.SMTP_PASSWORD;
  delete out.AUTO_SIGNIN_PASSWORD;
  delete out.RECOVERY_KEY;
  delete out.EARLIER_SECRETS;
  return out;
}

// "Open without a password on this computer" (Global settings, and the first setup): the admin's email in
// desktop.json and their password with the secrets (encrypted where the system has a keychain). main.js signs the
// window in with them when it opens (odd:auto-sign-in), through the normal sign-in, so a changed password, a
// disabled account or two-step sign-in simply ends it and the sign-in screen shows. Never given to the page or the
// Worker. null turns it off. Safe while the server runs: the server never reads these.
function setAutoSignIn(dataDir, creds, { protect, unprotect, noAutoSignIn } = {}) {
  if (creds && noAutoSignIn) throw Error("No login required needs the system keychain.");
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (!secrets) throw new Error("The saved secrets couldn't be read, so the setting can't be saved with them.");
  const nextCfg = { ...cfg }, nextSecrets = { ...secrets };
  if (creds && creds.email && creds.password) {
    nextCfg.autoSignInEmail = String(creds.email).trim().toLowerCase(); nextSecrets.AUTO_SIGNIN_PASSWORD = String(creds.password);
    // Turned on over restored data, by one of its own Admins (autoSignIn).
    if (cfg.restored) nextCfg.autoSignInSinceRestore = true; else delete nextCfg.autoSignInSinceRestore;
  } else { delete nextCfg.autoSignInEmail; delete nextCfg.autoSignInSinceRestore; delete nextSecrets.AUTO_SIGNIN_PASSWORD; }
  saveConfig(dataDir, nextCfg, nextSecrets, { protect });
}
// { email, password } when it's on and readable, else null. Never on restored data unless it was turned on after the
// restore (autoSignInSinceRestore): a restore ends it (noteRestored), and an install restored by an older program,
// which left it on, has it off until an Admin of the restored data turns it on again.
function autoSignIn(dataDir, { unprotect, noAutoSignIn } = {}) {
  if (noAutoSignIn) return null;
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (cfg.restored && !cfg.autoSignInSinceRestore) return null;
  return cfg.autoSignInEmail && secrets && secrets.AUTO_SIGNIN_PASSWORD ? { email: cfg.autoSignInEmail, password: secrets.AUTO_SIGNIN_PASSWORD } : null;
}

// Start fresh (the sign-in screen, main.js backUpAndWipe), one of two ways. Only while stopped. The log stays either way
// (it holds no passwords or keys, and says what happened).
//
// keepPasswords: true — "Back up and keep my passwords", after a whole backup was made into
// backups/before-wipe-<stamp>. The database and stored files (state/) and the other copies in backups/ (before
// updates and restores) are removed; the backups Start fresh made stay. desktop.json is rewritten with the port, new
// secrets, and the ones there were (EARLIER_SECRETS: what the old passwords and saved supplier logins need), saved as
// before (saveConfig: encrypted with the keychain where there is one, mode 0600) and never copied anywhere else, so a
// backup holds them only sealed with the recovery key. Everything else in it goes: the Shippo key, the mailbox and its
// password, No login required, the mark of a restore. The next start is a first start (no admin in an empty database,
// never restored: the setup passphrase is offered). The new account's secrets and recovery key are its own: whoever
// starts fresh can't open what was there before with them. Restoring the before-wipe backup on this computer finds its
// secrets among the earlier ones (restoreChecked) and signs in with its old passwords — until Delete everything.
// Throws, removing nothing, when the saved secrets can't be read.
//
// Otherwise — "Delete everything, no backup": state/, every copy in backups/ (Start fresh's too) and desktop.json
// (every secret) are removed. A truly new start.
const WIPE_BACKUP_PREFIX = "before-wipe-";
const WIPE_BACKUP_RE = /^before-wipe-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;
// The sets of secrets this program had before (Start fresh, or a restored backup's took their place), newest first, so
// the backups made under them still open here. In desktop.json with the others; never shown, and never the Worker's.
const EARLIER_KEPT = 20;
const earlierSets_ = (secrets) => (secrets && Array.isArray(secrets.EARLIER_SECRETS) ? secrets.EARLIER_SECRETS : []);
function withThisSet_(cfg, secrets) {
  if (!secrets || !SEALED_SECRETS.every((k) => secrets[k])) return earlierSets_(secrets);
  const set = Object.fromEntries([...SEALED_SECRETS, "RECOVERY_KEY"].filter((k) => secrets[k]).map((k) => [k, secrets[k]]));
  if (set.RECOVERY_KEY && cfg.recoveryKeyShown === keyMark(set.RECOVERY_KEY)) set.shown = true;
  return [set, ...earlierSets_(secrets).filter((s) => secretsMark(s) !== secretsMark(set))].slice(0, EARLIER_KEPT);
}
// `keepBackups` (finishWipe): the backups Start fresh made stay though the secrets are gone — whoever asked for them to be
// kept still has the recovery key.
function wipeData(dataDir, { keepPasswords = false, keepBackups = keepPasswords, protect, unprotect, rm = fs.rmSync } = {}) {
  require("./hybrid-workspace.js").noWorkspace(dataDir);
  let kept = null;
  if (keepPasswords) {
    const { cfg, secrets } = loadConfig(dataDir, { unprotect });
    if (!secrets) throw new Error("The saved passwords' secrets couldn't be read on this computer, so they can't be kept. Nothing was wiped.");
    kept = { cfg: { ...(cfg.port ? { port: cfg.port } : {}), ...(Array.isArray(cfg.secretsUnread) ? { secretsUnread: notFromUnread_(cfg, "any").secretsUnread } : {}) }, secrets: { ...makeSecrets(), EARLIER_SECRETS: withThisSet_(cfg, secrets) } };
  }
  // Written first and removed last: a start that finds it finishes the job (finishWipe), so a power cut never leaves part
  // of the old data under a program that says it is empty.
  fs.mkdirSync(dataDir, { recursive: true });
  const note = path.join(dataDir, WIPE_NOTE);
  writeWhole_(note, JSON.stringify({ keepPasswords: !!kept || keepBackups }));
  rm(path.join(dataDir, "state"), { recursive: true, force: true });
  // The second copy before desktop.json: cut off between the two, it is never the one that is read.
  for (const name of [CONFIG_FILE + ".tmp", CONFIG_COPY + ".tmp", CONFIG_COPY, "update-unfinished.json"]) rm(path.join(dataDir, name), { recursive: true, force: true });
  if (kept) saveConfig(dataDir, kept.cfg, kept.secrets, { protect });
  else rm(path.join(dataDir, "desktop.json"), { recursive: true, force: true });
  const backups = path.join(dataDir, "backups");
  if (!keepBackups) { rm(backups, { recursive: true, force: true }); rm(note, { force: true }); return; }
  let names = [];
  try { names = fs.readdirSync(backups); } catch (e) { names = []; }
  for (const name of names) if (!WIPE_BACKUP_RE.test(name)) rm(path.join(backups, name), { recursive: true, force: true });
  rm(note, { force: true });
}
// Start fresh was cut off part-way: finished before anything else is opened. Throws when it can't be, note and all: the
// program then doesn't open, rather than take new work a later start would wipe. Saved secrets that can't be read now
// are left for startServer to ask about; the rest is finished at the start after that.
const WIPE_NOTE = "wipe-unfinished.json";
function finishWipe(dataDir, { protect, unprotect, log = () => {}, rm } = {}) {
  let note = null;
  // There but not readable now: the program doesn't open, or what is entered meanwhile would go when it is read again.
  let text = "";
  try { text = fs.readFileSync(path.join(dataDir, WIPE_NOTE), "utf8"); } catch (e) { if (e && e.code === "ENOENT") return false; throw e; }
  try { note = JSON.parse(text); } catch (e) { note = null; }
  if (!note || typeof note !== "object") note = { keepPasswords: true };   // damaged: finished the way that keeps the most
  const { cfg, secrets } = loadConfig(dataDir, { unprotect }), locked = !secrets && !!(cfg.secrets || cfg.secretsProtected);
  if (note.keepPasswords && locked) return false;
  wipeData(dataDir, { keepPasswords: !!note.keepPasswords && !!secrets, keepBackups: !!note.keepPasswords, protect, unprotect, ...(rm ? { rm } : {}) });
  log("Start fresh had been cut off part-way: finished it.");
  return true;
}

// The saved mailbox password goes only to the server it was saved for, as the same username: another
// server or username needs it typed again, so nothing can point the saved password at a server of its
// own (as on the web, functions/api/orders.js). A new port or security is fine: mailer.js only ever
// sends it encrypted, to a server proving that name.
const SMTP_OTHER_SERVER = "The mail server or username changed: enter the mailbox's password again.";
function smtpPasswordFits_(saved, clean) {
  return !!(saved && clean) && String(saved.host || "") === clean.host && String(saved.user || "") === clean.user;
}

// Email through the owner's mailbox: the server settings in desktop.json, the password with the
// secrets (encrypted where the system has a keychain). `password` empty keeps the saved one (a new
// port or security, not a new server or username); null settings turn email off and forget both.
// Returns the settings saved. Only while stopped, like setShippoKey.
function setSmtp(dataDir, settings, password, { protect, unprotect } = {}) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (!secrets) throw new Error("The saved secrets couldn't be read, so the password can't be saved with them.");
  const nextCfg = { ...notFromUnread_(cfg, ["SMTP_PASSWORD"]) }, nextSecrets = { ...secrets };
  if (settings == null) {
    delete nextCfg.smtp; delete nextSecrets.SMTP_PASSWORD;
    saveConfig(dataDir, nextCfg, nextSecrets, { protect });
    return null;
  }
  const clean = cleanSmtpSettings(settings);
  const pass = password == null ? "" : String(password);
  if (!pass && nextSecrets.SMTP_PASSWORD && !smtpPasswordFits_(cfg.smtp, clean)) throw new Error(SMTP_OTHER_SERVER);
  if (pass) nextSecrets.SMTP_PASSWORD = pass;
  if (!nextSecrets.SMTP_PASSWORD) throw new Error("Enter the mailbox's password (or app password).");
  nextCfg.smtp = clean;
  saveConfig(dataDir, nextCfg, nextSecrets, { protect });
  return clean;
}

// Email on or off, keeping the mailbox (settings and password) either way. Only while stopped.
function setEmailOn(dataDir, on, { protect, unprotect } = {}) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (!secrets) throw new Error("The saved secrets couldn't be read, so the setting can't be saved with them.");
  const next = { ...cfg };
  if (on) delete next.emailOff; else next.emailOff = true;
  saveConfig(dataDir, next, secrets, { protect });
}

// The saved mailbox password, for checking new settings before they are saved (main.js) when the
// owner changes the port or security but not the password. Never given to the page. With `settings`,
// throws when they are for another server or username (see smtpPasswordFits_).
function savedSmtpPassword(dataDir, { unprotect } = {}, settings) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  const pass = (secrets && secrets.SMTP_PASSWORD) || "";
  if (pass && settings !== undefined && !smtpPasswordFits_(cfg.smtp, cleanSmtpSettings(settings))) throw new Error(SMTP_OTHER_SERVER);
  return pass;
}

// Supplier connections (Vendor integrations: a supplier's live product data, ordering from it, its
// shipment tracking) on or off — not a secret, so kept in desktop.json beside the port. The
// suppliers' own logins are saved in the database, encrypted with VENDOR_CREDENTIALS_KEY. Only while
// stopped, like setShippoKey.
function setSupplierConnections(dataDir, on, { unprotect, protect } = {}) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (!secrets) throw new Error("The saved secrets couldn't be read, so the setting can't be saved with them.");
  const next = { ...cfg };
  if (on) next.supplierConnections = true; else delete next.supplierConnections;
  saveConfig(dataDir, next, secrets, { protect });
}

// Keep a destination marker so a disconnected drive cannot silently turn into a
// freshly created local directory, or a different drive at the same mount point.
function chooseBackupFolder(dataDir,folder) {
  const target=require("./portable.js").destination(dataDir,folder);
  const marker=".opendecodesk-"+crypto.randomUUID();
  fs.writeFileSync(path.join(target,marker),"OpenDecoDesk daily backup destination\n",{flag:"wx",mode:0o600});
  return {target,marker};
}
function dailyBackupDue(plan,now=Date.now()) {
  if (!plan?.target || !plan.marker) return false;
  const last=Date.parse(plan.lastAt), attempt=Date.parse(plan.attemptAt);
  return !(last>now-86400000) && !(attempt>now-3600000);
}
// Called only while stopped. A failed attempt never marks the copy as current.
// Keep keychain work here. The worker only receives the in-memory snapshot.
async function runDailyBackup(dataDir,opts={}) {
  const workspace=require("./hybrid-workspace.js");
  workspace.noWorkspace(dataDir);
  const {cfg,secrets}=loadConfig(dataDir,opts);
  const plan=cfg.dailyBackup;
  if (!secrets || !dailyBackupDue(plan)) return false;
  plan.attemptAt=new Date().toISOString();
  plan.failed=true;
  saveConfig(dataDir,cfg,secrets,opts);
  const job={dataDir,plan,secrets};
  const result=opts.background ? await backgroundCopy(job) : await dailyCopy(job);
  if (plan.keep===7) plan.copies=result.copies;
  plan.lastAt=new Date().toISOString();
  plan.failed=false;
  saveConfig(dataDir,cfg,secrets,opts);
  recordBackup(dataDir,opts,result.dest);
  return true;
}

function backgroundCopy(job) {
  const { Worker }=require("node:worker_threads");
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{dailyCopy:job}});
    let result;
    worker.once("message",value=>{result=value;});
    worker.once("error",reject);
    worker.once("exit",code=>{
      if (code || !result?.dest) reject(Error("Daily copy stopped before verification."));
      else resolve(result);
    });
  });
}

// A schedule remembers its own verified copies in desktop.json. Never discover
// deletion candidates by scanning a folder, or follow links on a shared drive.
async function fingerprint(folder) {
  const hash=crypto.createHash("sha256");
  async function visit(item,rel) {
    const stat=fs.lstatSync(item);
    if (stat.isDirectory()) {
      hash.update(JSON.stringify(["dir",rel]));
      for (const name of fs.readdirSync(item).sort()) await visit(path.join(item,name),path.join(rel,name));
    } else if (stat.isFile()) {
      hash.update(JSON.stringify(["file",rel,stat.size]));
      for await (const chunk of fs.createReadStream(item)) hash.update(chunk);
    } else throw Error("Unexpected backup entry.");
  }
  await visit(folder,"");
  return hash.digest("hex");
}

async function retainDaily(plan,dest) {
  if (plan.keep!==7) return [];
  const name=path.basename(dest);
  const prior=Array.isArray(plan.copies) ? plan.copies : [];
  const copies=[];
  for (const entry of prior) {
    if (!/^OpenDecoDesk daily backup [0-9-]{10}_[0-9-]{8}-[a-f0-9]{8}$/.test(entry?.name) ||
        entry.name===name || copies.some(x=>x.name===entry.name)) continue;
    try {
      if (fs.lstatSync(path.join(plan.target,entry.name)).isDirectory()) copies.push(entry);
    } catch { /* Missing copies do not count towards the minimum. */ }
  }
  copies.push({name,digest:await fingerprint(dest)});
  // A newer folder still existing does not mean its contents survived. Only
  // retire a known-good older copy when seven newer ones still verify.
  // Work backwards so a damaged or inaccessible copy is never a candidate.
  for (let i=copies.length-2; copies.length>7 && i>=copies.length-7; i--) {
    const folder=path.join(plan.target,copies[i].name);
    try {
      if (fs.realpathSync(folder)===folder && await fingerprint(folder)===copies[i].digest) continue;
    } catch { /* Leave the folder alone and stop counting it. */ }
    copies.splice(i,1);
  }
  while (copies.length>7) {
    const expired=copies.shift(), folder=path.join(plan.target,expired.name);
    try {
      if (fs.realpathSync(folder)===folder && await fingerprint(folder)===expired.digest)
        fs.rmSync(folder,{recursive:true});
    } catch { /* Leave uncertain, locked or changed copies for manual cleanup. */ }
  }
  return copies;
}

async function dailyCopy({dataDir,plan,secrets}) {
  if (fs.realpathSync(plan.target)!==plan.target || !fs.lstatSync(path.join(plan.target,plan.marker)).isFile())
    throw Error("Connect the daily backup drive or choose its folder again.");
  const dest=path.join(plan.target,"OpenDecoDesk daily backup "+stamp()+"-"+crypto.randomUUID().slice(0,8));
  if (!await copyState(dataDir,dest,{secrets,portable:true})) throw Error("No desktop data to copy.");
  return {dest,copies:await retainDaily(plan,dest)};
}

// File → Back up… finished: remember when, for the reminder in the admin. Only while stopped.
function recordBackup(dataDir, { protect, unprotect } = {}, destination) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (!secrets) return;
  const lastBackupAt = new Date().toISOString();
  // Different volumes are observable. An upload by a sync client is not.
  let otherVolume = false;
  try { otherVolume = !!destination && fs.statSync(destination).dev !== fs.statSync(dataDir).dev; }
  catch (_) { /* the drive was disconnected since the copy completed */ }
  saveConfig(dataDir, { ...cfg, lastBackupAt, ...(otherVolume ? { lastOtherVolumeAt:lastBackupAt } : {}) }, secrets, { protect });
}

// Whether a state folder (or a copy of one) holds a database: a file with something in it somewhere
// under its d1 folder (Miniflare keeps the database a folder or two down).
function hasDatabase(dir) {
  const size = (f) => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
  const walk = (d, depth) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return false; }
    return entries.some((x) => x.isDirectory() ? depth < 4 && walk(path.join(d, x.name), depth + 1) : x.isFile() && size(path.join(d, x.name)) > 0);
  };
  return walk(path.join(dir, "d1"), 0);
}

// Puts a copy made by copyState back, after moving the current state aside (never deleting it).
// The backup is first copied whole into a folder next to the state (state.restoring) and checked;
// only then is the current state moved aside and the copy given its place, by two renames. If the
// backup can't be copied in full (a drive pulled out, files not downloaded, a half-made backup) the
// copy is removed and the current state is exactly as it was: the program never restarts on half a
// database or an empty one. `cp` is fs.cpSync and `rename` renameFolder, replaced in the tests.
const NOT_RESTORED = "The backup was not restored, and your data is unchanged: ";
function restoreState(dataDir, from, opts = {}) {
  return putInPlace_(dataDir, copyIn_(dataDir, from, opts), opts);
}
// The same, with the copy's database opened and checked before it is given its place, and what undoRestore needs to put
// everything back should the program not start on it: { aside, config } (desktop.json as it was). `earlier` is the
// earlier set of secrets the backup goes with ({ key, secrets, shown }, for adoptSecrets), or null.
// `check` is checkDatabase, replaced in the tests: "" or what is wrong with the backup.
async function restoreChecked(dataDir, from, { check = checkDatabase, unprotect, ...opts } = {}) {
  require("./hybrid-workspace.js").noWorkspace(dataDir);
  const read = readSealed(from), seen = { marks: [] };
  // An encrypted folder has no usable database without the recovery
  // inventory. Never suggest deleting its only copy to try a legacy restore.
  if (!read.sealed?.portable && read.wrong !== "newer" &&
      fs.existsSync(path.join(from,"0.bin")) && !fs.existsSync(path.join(from,"d1")))
    throw Error(NOT_RESTORED + "This encrypted backup needs its original " + RECOVERY_FILE + ". Keep this folder intact and recover the file from the same backup or choose another copy.");
  if (read.wrong) throw new Error(NOT_RESTORED + (read.wrong === "newer" ? NEWER : "that backup is damaged: its " + RECOVERY_FILE + " can't be read. Try another backup. If this is the only one, delete that file from it and try again: " +
    "it then opens only on the computer it was made on, and the program can't tell whether part of its database is missing."));
  const { secrets, bytes: config } = loadConfig(dataDir, { unprotect });
  const portable = read.sealed?.portable;
  let incoming;
  if (portable) {
    if (portable !== 1) throw Error(NOT_RESTORED + NEWER);
    const key = opts.recoveryKey || localKey(secrets,read.sealed);
    if (!key) throw Error(NOT_RESTORED + "enter this encrypted backup's recovery key.");
    incoming = statePaths(dataDir).state + ".restoring";
    rmQuietly(incoming);
    fs.mkdirSync(incoming,{mode:0o700});
    try {
      await require("./portable.js").unpack(from,read.sealed,key,incoming);
      tidyCopy_(incoming);
      if (!hasDatabase(incoming)) throw Error("The backup has no database.");
    } catch (e) {
      rmQuietly(incoming);
      throw Error(NOT_RESTORED + e.message);
    }
  } else incoming = copyIn_(dataDir, from, opts);
  const made = !portable && read.sealed?.database;
  let wrong;
  try {
    const now = made ? databaseSums(incoming) : {};
    wrong = made && Object.keys({ ...made, ...now }).some((f) => made[f] !== now[f]) ? damaged("part of its database is missing or changed since the backup was made") : await check(incoming, seen);
  }
  catch (e) { wrong = damaged("its database can't be opened (" + String((e && e.message) || e).slice(0, 200) + ")"); }
  if (wrong) { rmQuietly(incoming); throw new Error(NOT_RESTORED + wrong); }
  const earlier = earlierSetFor_(secrets, read.sealed, seen.marks);
  return { ...putInPlace_(dataDir, incoming, { ...opts, config, unfinished: true }), config, earlier };
}
// Which earlier set of secrets a backup goes with: by its mark, or for one made before there was a recovery key by the
// Admins' passwords in it. Null when it goes with the ones in use, or with none that is known here.
function earlierSetFor_(secrets, sealed, marks) {
  const suits = (s) => (sealed ? sealed.mark === secretsMark(s) : marks.includes(passphraseMark_(s.PROXY_ADMIN_PASSPHRASE)));
  if (!secrets || suits(secrets)) return null;
  const set = earlierSets_(secrets).find(suits);
  return set ? { key: set.RECOVERY_KEY || newRecoveryKey(), secrets: Object.fromEntries(SEALED_SECRETS.map((k) => [k, set[k]])), shown: !!set.shown } : null;
}
const NEWER = "that backup was made by a newer version of OpenDecoDesk. Update this program first (Help → Check for updates…), then restore it.";
const damaged = (why) => "that backup is damaged: " + why + ". Try another backup.";
// Opens the database in a state folder with the program's own engine and reads all of it. → "" when it is whole and one
// this program can use, or what is wrong.
async function checkDatabase(dir, seen = {}) {
  return withDatabase_(dir, async (db) => {
    const { results: found } = await db.prepare("PRAGMA quick_check").all();
    const said = (found || []).map((r) => String(Object.values(r)[0]));
    if (said.length !== 1 || said[0] !== "ok") return damaged("its database has errors (" + (said[0] || "no answer").slice(0, 200) + ")");
    const { results: tables } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('orgs', 'orders', 'users', 'd1_migrations')").all();
    if (tables.length !== 4) return damaged("its database is empty, or isn't OpenDecoDesk's");
    // One a newer program has updated: this one doesn't know what changed in it.
    const { results: had } = await db.prepare("SELECT name FROM d1_migrations").all(), known = new Set(readSources(appRoot()).migrations.map((m) => m.name));
    if (!had.every((r) => known.has(r.name))) return NEWER;
    seen.marks = await adminPasswordMarks_(db).catch(() => []);
    return "";
  });
}
// `ask` with the database of a state folder open, and only that: no Worker.
async function withDatabase_(dir, ask) {
  const { Miniflare } = require("miniflare");
  const mf = await startGuarded(Miniflare, { host: "127.0.0.1", port: 0, modules: true, script: "export default { fetch() { return new Response(null); } }",
    d1Persist: path.join(dir, "d1"), d1Databases: { DB: "desktop" } });
  try { return await ask(await mf.getD1Database("DB")); }
  finally { await mf.dispose(); }
}
// The program couldn't start on a restored backup: the data and desktop.json as they were, and the backup's copy kept
// aside as backups/failed-restore-…. Returns false when there was nothing to put back. Only while stopped.
function undoRestore(dataDir, done, { rename = renameFolder } = {}) {
  if (!done || !done.aside) return false;
  noteUnfinished_(dataDir, path.basename(done.aside), done.config);
  return putBackUnfinished(dataDir, { rename });
}

// While a restore changes places, restore-unfinished.json says which folder the data was moved to, and what desktop.json
// said. The program can be cut off at any moment (the power goes, the computer restarts), and the next start puts
// everything back as it was, rather than open an empty program, or the restored data with the wrong secrets.
const unusedFolder_ = (dir) => { let to = dir; for (let i = 2; fs.existsSync(to); i++) to = dir + "-" + i; return to; };
const unfinishedFile_ = (dataDir) => path.join(dataDir, "restore-unfinished.json");
function noteUnfinished_(dataDir, aside, config) {
  writeWhole_(unfinishedFile_(dataDir), JSON.stringify({ aside, config: config ? Buffer.from(config).toString("base64") : null }));
}
function readUnfinished_(dataDir) {
  try { const m = JSON.parse(fs.readFileSync(unfinishedFile_(dataDir), "utf8")); return m && typeof m === "object" ? { ...m, aside: m.aside ? path.basename(String(m.aside)) : null } : null; }
  catch (e) { return null; }
}
// → true when the data was put back. Safe to be cut off itself: the note goes last.
function putBackUnfinished(dataDir, { rename = renameFolder, log = () => {} } = {}) {
  const under = readUnfinished_(dataDir);
  if (!under) return false;
  const { state } = statePaths(dataDir), backups = path.join(dataDir, "backups"), aside = under.aside && path.join(backups, under.aside);
  const done = (moved) => { rmQuietly(state + ".restoring"); fs.rmSync(unfinishedFile_(dataDir), { force: true }); return moved; };
  if (aside && !fs.existsSync(aside)) {   // not moved yet, or back already
    if (fs.existsSync(state)) return done(false);
    throw new Error("Your data isn't where it should be. A restore was moving it to " + aside + ", and that folder is gone. If you have it elsewhere, put it at " + state + " and open the program again. To begin with an empty program instead, delete " + unfinishedFile_(dataDir) + ".");
  }
  if (under.config) writeConfig_(dataDir, Buffer.from(String(under.config), "base64"));
  if (fs.existsSync(state)) rename(state, unusedFolder_(path.join(backups, "failed-restore-" + stamp())));
  if (aside) { rename(aside, state); rmQuietly(path.join(state, RECOVERY_FILE)); }
  log("A restore didn't finish. The data is as it was before it" + (aside ? "" : ": none") + ".");
  return done(true);
}

// ---- A backup from another computer (recovery.js) ----
// What restoring this backup needs: "none" (made before there was a recovery key: it signs in only where its secrets
// are), "same" (its secrets are the ones here, now or earlier), or "key".
function localKey(secrets,sealed) {
  return [secrets,...earlierSets_(secrets)].find(s=>s?.RECOVERY_KEY &&
    secretsMark(s)===sealed.mark && open(sealed,s.RECOVERY_KEY))?.RECOVERY_KEY;
}
function recoveryNeeded(dataDir, from, { unprotect } = {}, details = {}) {
  const sealed = sealedIn(from), { secrets } = loadConfig(dataDir, { unprotect });
  details.encrypted = !!sealed?.portable;
  if (details.encrypted) return localKey(secrets,sealed) ? "same" : "key";
  if (!sealed) return "none";
  return secrets && [secrets, ...earlierSets_(secrets)].some((s) => sealed.mark === secretsMark(s)) ? "same" : "key";
}
// The backup's secrets, opened with the key somebody typed: { key, secrets }, or { message } saying why not.
function openWithKey(from, typed) {
  const key = readKey(typed);
  if (!key) return { message: "The recovery key has 25 letters and digits. Check what you typed." };
  const secrets = open(sealedIn(from) || {}, key);
  return secrets ? { key, secrets } : { message: "That key doesn't open this backup. Use the key of the program that made it." };
}
// Match the authenticated secrets, never just the backup header. The key used to open an
// older copy can have been retired since it was made, even for a remembered installation.
function knownRecovery_(secrets, theirs) {
  if (!theirs) return null;
  const mark = secretsMark(theirs);
  return [secrets, ...earlierSets_(secrets)].find(s => s?.RECOVERY_KEY && secretsMark(s) === mark);
}
// The restored database's passwords work with these secrets. Only take the supplied key for a new set.
// The ones there were are kept (EARLIER_SECRETS), so everything backed up under them still opens here, and what was here
// before (`aside`) is sealed with its own key. The mailbox, the Shippo key and the rest of desktop.json stay as they
// are. Only while stopped.
function adoptSecrets(dataDir, { key, secrets: theirs, shown = true }, aside, { protect, unprotect } = {}) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect }), next = { ...cfg };
  if (aside && secrets) sealInto(aside, secrets);
  const known = knownRecovery_(secrets, theirs);
  if (known && known === secrets) return;
  if (known) {
    key = known.RECOVERY_KEY;
    shown = !!known.shown;
  }
  if (shown) next.recoveryKeyShown = keyMark(key); else delete next.recoveryKeyShown;
  saveConfig(dataDir, next, { ...(secrets || {}), ...theirs, RECOVERY_KEY: key, EARLIER_SECRETS: withThisSet_(cfg, secrets).filter((s) => secretsMark(s) !== secretsMark(theirs)) }, { protect });
}
// File → Recovery key… → New key: backups from now on are sealed with it. The ones already made keep theirs.
function changeRecoveryKey(dataDir, { protect, unprotect } = {}) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (!secrets) throw new Error("The program couldn't read its saved secrets.");
  const { recoveryKeyShown, ...rest } = cfg;
  saveConfig(dataDir, rest, { ...secrets, RECOVERY_KEY: newRecoveryKey() }, { protect });
}
// This program's recovery key, to show: { key, shown } — shown: whether it has been before. Null before the first start.
// When previewing a restore, tell the confirmation dialog which key will be used.
function recoveryKey(dataDir, { unprotect } = {}, restoring) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  const key = secrets && secrets.RECOVERY_KEY;
  if (!key) return null;
  const result = { key, shown: cfg.recoveryKeyShown === keyMark(key) };
  if (restoring) {
    const known = knownRecovery_(secrets, restoring);
    result.restore = known === secrets ? "current" : known ? "remembered" : "new";
  }
  return result;
}
function noteRecoveryKeyShown(dataDir, { protect, unprotect } = {}) {
  const { cfg, secrets } = loadConfig(dataDir, { unprotect });
  if (secrets && secrets.RECOVERY_KEY) saveConfig(dataDir, { ...cfg, recoveryKeyShown: keyMark(secrets.RECOVERY_KEY) }, secrets, { protect });
}

function copyIn_(dataDir, from, { cp = fs.cpSync } = {}) {
  const { state } = statePaths(dataDir);
  if (String(from).replace(/[\\/]+$/, "").endsWith(PARTIAL)) throw new Error("That folder is a backup that didn't finish (its name ends in " + PARTIAL + "), so it can't be restored. Choose a finished backup.");
  if (!fs.existsSync(path.join(from, "d1"))) throw new Error("That folder isn't an OpenDecoDesk backup (it has no d1 folder).");
  if (!hasDatabase(from)) throw new Error("That folder isn't a whole OpenDecoDesk backup (there is no database in its d1 folder).");
  const incoming = state + ".restoring";
  rmQuietly(incoming);   // left by a restore that was cut off
  try {
    cp(from, incoming, { recursive: true });
    tidyCopy_(incoming);
    if (!hasDatabase(incoming)) throw new Error("the copy of the backup has no database in it");
    fs.rmSync(path.join(incoming, RECOVERY_FILE), { force: true });   // belongs to the backup, not to the data
  } catch (e) {
    rmQuietly(incoming);
    throw new Error(NOT_RESTORED + "copying the backup did not finish — " + copyFailure(e) + ".");
  }
  return incoming;
}
// A copy taken from a read-only disk, or a USB stick a Mac wrote to: everything in it can be written, and the Mac's
// "._" files beside the database are gone.
function tidyCopy_(dir) {
  const writable = (p, bits) => { const { mode } = fs.statSync(p); if ((mode & bits) !== bits) fs.chmodSync(p, mode | bits); };
  writable(dir, 0o700);
  for (const x of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, x.name);
    if (x.isDirectory()) tidyCopy_(p);
    else if (x.isFile() && isMacSidecar(x.name) && /\.sqlite(-wal|-shm)?$/.test(x.name)) fs.rmSync(p, { force: true });
    else if (x.isFile()) writable(p, 0o600);
  }
}
// `unfinished`: note what is being moved where, until noteRestored says the restore is complete (putBackUnfinished).
function putInPlace_(dataDir, incoming, { rename = renameFolder, unfinished = false, config = null } = {}) {
  const { state } = statePaths(dataDir);
  let aside = null;
  try {
    const to = fs.existsSync(state) ? unusedFolder_(path.join(dataDir, "backups", "before-restore-" + stamp())) : null;
    if (unfinished) noteUnfinished_(dataDir, to && path.basename(to), config);
    if (to) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      rename(state, to);
      aside = to;
    }
    rename(incoming, state);
  } catch (e) {
    // Put back what was moved aside, so the program starts on the data it had.
    let putBack = true;
    if (aside) { try { renameFolder(aside, state); } catch (e2) { putBack = false; } }
    rmQuietly(incoming);
    if (!putBack) throw new Error("The backup was not restored: " + copyFailure(e) + ". Your data was moved to " + aside + " and could not be moved back" + (unfinished ? " yet: the program tries again each time it opens. If it still can't," : ";") + " move that folder back to " + state + " before using the program.");
    if (unfinished) fs.rmSync(unfinishedFile_(dataDir), { force: true });
    throw new Error(NOT_RESTORED + copyFailure(e) + ".");
  }
  return { aside };
}

module.exports = { renameFolder, dailyBackupDue, runDailyBackup, withDatabase_, startServer, finishWipe, takeBackUnread_, stampAfter_, adminHasUsablePassword, firstRunKeyFor, lockedOutAfterRestoreFor, withNewSecrets, copyState, restoreState, restoreChecked, checkDatabase, undoRestore, putBackUnfinished, recoveryNeeded, openWithKey, adoptSecrets, recoveryKey, noteRecoveryKeyShown, changeRecoveryKey, pruneUpdateCopies, resetSignIn, noteRestored, recordDesktopEvents, holdCampaigns, setShippoKey, setSupplierConnections, setSmtp, setEmailOn, savedSmtpPassword, recordBackup, setAutoSignIn, autoSignIn, wipeData, WIPE_BACKUP_PREFIX, withoutMailbox_, stamp, statePaths, IMAGES_HOST, IMAGES_BASE, WORKER_OUTBOUND, desktopCsp };

const threads=require("node:worker_threads");
if (!threads.isMainThread && threads.workerData?.dailyCopy) {
  dailyCopy(threads.workerData.dailyCopy).then(result=>threads.parentPort.postMessage(result))
    .catch(error=>{ throw error; });
} else if (require.main === module) {
  const dataDir = path.resolve(process.argv[2] || path.join(process.cwd(), "desktop-data"));
  startServer({ dataDir, port: 8791, log: (m) => console.log(m) }).then((s) => {
    console.log("OpenDecoDesk " + displayVersion(require("./package.json").version) + ", desktop edition, data in " + dataDir);
    console.log(s.migrations.isNew ? "New database." : "Database updates applied: " + (s.migrations.applied.join(", ") || "none"));
    console.log("Open " + s.url);
    const stop = () => s.stop().then(() => process.exit(0));
    process.on("SIGINT", stop); process.on("SIGTERM", stop);
  }).catch((e) => { console.error(e); process.exit(1); });
}
