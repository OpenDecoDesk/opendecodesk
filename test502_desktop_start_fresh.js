const fs = require("fs");
const os = require("os");
const path = require("path");
const { createD1 } = require("./testlib/d1-shim.js");
const { readSources, migrate } = require("./desktop/migrate.js");

// The desktop program's Start fresh (the sign-in screen; owner's decision, 2026-12-02): open to anyone, in either mode,
// with two explicit choices and Cancel.
//   "Back up and keep my passwords": a whole backup into backups/before-wipe-<stamp>; then the data, every user, the
//     Shippo key, the mailbox, No login required and the other copies go, but the secrets the stored passwords are
//     made with stay in desktop.json — encrypted and 0600 as before, never copied into the backup — so restoring that
//     backup on this computer signs in with its old passwords. A backup that fails wipes nothing.
//   "Delete everything, no backup": asked again with a box to tick; no backup, and the data, every copy and every
//     secret go.
// After either, the next start is a first start (the setup passphrase offered); after a restore it never is.
// main.js's own functions run here with Electron's parts handed in; passwords on a real database (d1 shim).

let failed = 0, passed = 0;
const ok = (label, cond) => { cond ? passed++ : failed++; console.log(label + ": " + !!cond); };
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-start-fresh-"));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
// A stand-in for Electron's safeStorage: reversible, and not the plain text.
const crypt = { protect: (s) => "P:" + Buffer.from(s).toString("base64"), unprotect: (s) => { if (!String(s).startsWith("P:")) throw new Error("not ours"); return Buffer.from(String(s).slice(2), "base64").toString(); } };
const PEPPER = "a1".repeat(32), PASSPHRASE = "b2".repeat(32), VENDOR = "c3".repeat(32), SIGNING = "d4".repeat(32);
const ALL_SECRETS = { PASSWORD_PEPPER: PEPPER, PROXY_ADMIN_PASSPHRASE: PASSPHRASE, VENDOR_CREDENTIALS_KEY: VENDOR, SIGNING_SECRET: SIGNING,
  SHIPPO_API_KEY: "shippo_live_key", SMTP_PASSWORD: "mailbox-password", AUTO_SIGNIN_PASSWORD: "no-login-password" };
// Every file under a folder, as text (to look for a secret anywhere in it).
const allText = (dir) => { let out = ""; const walk = (d) => { for (const x of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, x.name); if (x.isDirectory()) walk(p); else out += fs.readFileSync(p, "latin1"); } }; if (fs.existsSync(dir)) walk(dir); return out; };
const anySecretIn = (text) => [PEPPER, PASSPHRASE, VENDOR, SIGNING, "mailbox-password", "no-login-password", "shippo_live_key"].some((s) => text.includes(s));

let n = 0;
const dataFolder = () => {
  const data = path.join(tmp, "data" + (++n));
  write(path.join(data, "state/d1/db.sqlite"), "the database");
  write(path.join(data, "state/files/images/a.png"), "a picture");
  write(path.join(data, "backups/before-update-2026-11-01_00-00-00/d1/db.sqlite"), "old copy");
  write(path.join(data, "backups/before-restore-2026-11-02_00-00-00/d1/db.sqlite"), "old copy");
  write(path.join(data, "backups/before-wipe-2026-11-03_00-00-00/d1/db.sqlite"), "an earlier Start fresh backup");
  write(path.join(data, "logs/opendecodesk.log"), "log");
  write(path.join(data, "desktop.json"), JSON.stringify({ port: 47830, lastMigration: "0200", createdAt: "2026-11-01T00:00:00Z", smtp: { host: "smtp.example.test" },
    autoSignInEmail: "owner@shop.test", supplierConnections: true, restored: true, secretsProtected: crypt.protect(JSON.stringify(ALL_SECRETS)) }));
  return data;
};
const desktopJson = (data) => JSON.parse(fs.readFileSync(path.join(data, "desktop.json"), "utf8"));
const secretsOf = (data) => JSON.parse(crypt.unprotect(desktopJson(data).secretsProtected));

(async () => {
  const server = require("./desktop/server.js");

  console.log("=== Keep my passwords: the wipe (desktop/server.js) ===");
  {
    const data = dataFolder();
    server.wipeData(data, { keepPasswords: true, ...crypt });
    const cfg = desktopJson(data), kept = secretsOf(data);
    ok("the data and the other copies are removed; Start fresh's backups and the log stay", !fs.existsSync(path.join(data, "state")) &&
      fs.readdirSync(path.join(data, "backups")).join() === "before-wipe-2026-11-03_00-00-00" && fs.existsSync(path.join(data, "logs/opendecodesk.log")));
    const earlier = (kept.EARLIER_SECRETS || [])[0] || {};
    ok("desktop.json keeps only the port, and the secrets the old passwords and database depend on as earlier ones", Object.keys(cfg).sort().join() === "port,secretsProtected" && kept.EARLIER_SECRETS.length === 1 &&
      Object.keys(earlier).sort().join() === "PASSWORD_PEPPER,PROXY_ADMIN_PASSPHRASE,SIGNING_SECRET,VENDOR_CREDENTIALS_KEY" &&
      earlier.PASSWORD_PEPPER === PEPPER && earlier.PROXY_ADMIN_PASSPHRASE === PASSPHRASE && earlier.VENDOR_CREDENTIALS_KEY === VENDOR);
    ok("…the new program's own are new, so its Admin's key opens nothing of what was here", Object.keys(kept).sort().join() === "EARLIER_SECRETS,PASSWORD_PEPPER,PROXY_ADMIN_PASSPHRASE,RECOVERY_KEY,SIGNING_SECRET,VENDOR_CREDENTIALS_KEY" &&
      ![PEPPER, PASSPHRASE, VENDOR, SIGNING].some(v => [kept.PASSWORD_PEPPER, kept.PROXY_ADMIN_PASSPHRASE, kept.VENDOR_CREDENTIALS_KEY, kept.SIGNING_SECRET].includes(v)) && !("EARLIER_SECRETS" in server.withoutMailbox_(kept)));
    ok("…so the Shippo key, the mailbox and its password, No login required and the restore mark are gone", !("smtp" in cfg) && !("autoSignInEmail" in cfg) && !("restored" in cfg) &&
      !("SHIPPO_API_KEY" in kept) && !("SMTP_PASSWORD" in kept) && !("AUTO_SIGNIN_PASSWORD" in kept) && server.autoSignIn(data, crypt) === null);
    ok("…the secrets still encrypted, never in plain text", !anySecretIn(fs.readFileSync(path.join(data, "desktop.json"), "utf8")));
    if (process.platform !== "win32") ok("…and the file is still readable by this user only (0600)", (fs.statSync(path.join(data, "desktop.json")).mode & 0o777) === 0o600);
    ok("no secret anywhere in backups/", !anySecretIn(allText(path.join(data, "backups"))));

    const locked = dataFolder();
    const before = fs.readFileSync(path.join(locked, "desktop.json"), "utf8");
    let threw = null;
    try { server.wipeData(locked, { keepPasswords: true, protect: crypt.protect, unprotect: () => { throw new Error("keychain locked"); } }); } catch (e) { threw = e; }
    ok("secrets that can't be read: it refuses, and nothing at all is removed", threw && /Nothing was wiped/.test(threw.message) && fs.existsSync(path.join(locked, "state/d1/db.sqlite")) &&
      fs.readdirSync(path.join(locked, "backups")).length === 3 && fs.readFileSync(path.join(locked, "desktop.json"), "utf8") === before);
  }

  console.log("\n=== Delete everything: the wipe (desktop/server.js) ===");
  {
    const data = dataFolder();
    server.wipeData(data);
    ok("the data, every backup (Start fresh's too) and desktop.json with every secret are removed", !fs.existsSync(path.join(data, "state")) && !fs.existsSync(path.join(data, "backups")) &&
      !fs.existsSync(path.join(data, "desktop.json")) && !anySecretIn(allText(data)));
    ok("…only the log stays", fs.readdirSync(data).join() === "logs");
  }

  console.log("\n=== File → Back up… never carries a secret ===");
  {
    const data = dataFolder();
    const copy = server.copyState(data, path.join(tmp, "usb", "OpenDecoDesk backup 1"));
    ok("a normal backup holds the data, and no desktop.json or secret", fs.readFileSync(path.join(copy, "d1/db.sqlite"), "utf8") === "the database" &&
      !fs.existsSync(path.join(copy, "desktop.json")) && !anySecretIn(allText(copy)));
  }

  console.log("\n=== Start fresh… (desktop/main.js) ===");
  const main = read("desktop/main.js");
  const fnSrc = (name) => { const i = main.indexOf("async function " + name + "("), j = main.indexOf("\n}\n", i); if (i < 0 || j < 0) throw new Error("main.js has no " + name); return main.slice(i, j + 3); };
  // No menuActionMayRun or autoSignIn handed in: Start fresh never asks who is signed in or which mode (it would throw).
  const build = new Function("d", "let { dialog, copyState, wipeData, log, stop, start, showPage, path, stamp, dataDir, win, server, session, crypt, WIPE_BACKUP_PREFIX } = d; let busy = false;\n" +
    main.match(/^const START_FRESH_KEEP = .*$/m)[0] + "\n" + fnSrc("whileStopped") + fnSrc("backUpAndWipe") + fnSrc("startFreshKeepingPasswords_") + fnSrc("startFreshDeletingEverything_") +
    "\nreturn { backUpAndWipe };");
  // `answers`: the response to each question in turn ({ response, checkboxChecked }).
  const program = ({ data, answers, cp }) => {
    const seen = { errors: [], messages: [], copies: 0, wiped: 0, cleared: 0, starts: 0, folderAsked: 0 };
    const dialog = {
      showOpenDialog: async () => { seen.folderAsked++; return { canceled: true, filePaths: [] }; },
      showErrorBox: (t, text) => seen.errors.push(text),
      showMessageBox: async (w, o) => { seen.messages.push(o); return answers[seen.messages.length - 1] || { response: 0 }; },
    };
    const p = build({ dialog, copyState: (d, dest) => { seen.copies++; return server.copyState(d, dest, cp ? { cp } : {}); }, wipeData: (d, o) => { seen.wiped++; server.wipeData(d, o); },
      log: () => {}, stop: async () => {}, start: async () => { seen.starts++; }, showPage: () => {}, path, stamp: () => "2026-12-02_09-00-00", dataDir: data, win: {},
      server: { url: "http://localhost:1/" }, session: { defaultSession: { clearStorageData: async () => { seen.cleared++; } } }, crypt: () => crypt, WIPE_BACKUP_PREFIX: server.WIPE_BACKUP_PREFIX });
    return { ...p, seen };
  };
  const KEEP = { response: 0 }, DELETE = { response: 1 }, CANCEL = { response: 2 };

  {
    const data = dataFolder();
    const p = program({ data, answers: [KEEP] });
    const r = await p.backUpAndWipe();
    const first = p.seen.messages[0];
    ok("it asks with two explicit choices and Cancel (Cancel the default)", first.message === "Start fresh?" &&
      first.buttons.join("|") === "Back up and keep my passwords|Delete everything, no backup|Cancel" && first.cancelId === 2 && first.defaultId === 2);
    ok("…and says the kept passwords make the backup as sensitive as the computer", /signs in with the passwords it had/.test(first.detail) && /keep it as safe as the computer/.test(first.detail));
    const dest = path.join(data, "backups", "before-wipe-2026-12-02_09-00-00");
    ok("Keep my passwords: the backup first, into the data folder (no folder asked for)", r.ok && p.seen.folderAsked === 0 && fs.readFileSync(path.join(dest, "d1/db.sqlite"), "utf8") === "the database" &&
      fs.readFileSync(path.join(dest, "files/images/a.png"), "utf8") === "a picture");
    ok("…the backup holds no secret", !fs.existsSync(path.join(dest, "desktop.json")) && !anySecretIn(allText(dest)));
    ok("…then the data is wiped, the passwords' secrets kept, the window's sign-in forgotten and the program started again", !fs.existsSync(path.join(data, "state")) &&
      secretsOf(data).EARLIER_SECRETS[0].PASSWORD_PEPPER === PEPPER && !("SMTP_PASSWORD" in secretsOf(data)) && p.seen.cleared === 1 && p.seen.starts === 1);
    ok("…and the last message says where the backup is", p.seen.messages[p.seen.messages.length - 1].message === "The program has started fresh." && p.seen.messages[p.seen.messages.length - 1].detail.includes(dest));
  }
  {
    const data = dataFolder();
    const before = fs.readFileSync(path.join(data, "desktop.json"), "utf8");
    const p = program({ data, answers: [KEEP], cp: () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); } });
    const r = await p.backUpAndWipe();
    ok("Keep my passwords with a backup that fails: nothing is wiped, desktop.json untouched", !r.ok && p.seen.wiped === 0 && fs.readFileSync(path.join(data, "state/d1/db.sqlite"), "utf8") === "the database" &&
      fs.readFileSync(path.join(data, "desktop.json"), "utf8") === before && fs.readdirSync(path.join(data, "backups")).length === 3);
    ok("…it says so, and the server is started again", p.seen.errors.length === 1 && /nothing was wiped/.test(p.seen.errors[0]) && p.seen.starts === 1 && p.seen.cleared === 0);
  }
  {
    const data = dataFolder();
    const p = program({ data, answers: [DELETE, { response: 0, checkboxChecked: true }] });
    const r = await p.backUpAndWipe();
    const second = p.seen.messages[1];
    ok("Delete everything asks a second time, with a box to tick, Cancel the default", second.message === "Delete everything, with no backup?" && /can't be undone/.test(second.checkboxLabel) &&
      second.checkboxChecked === false && second.buttons.join("|") === "Delete everything|Cancel" && second.cancelId === 1 && second.defaultId === 1);
    ok("…ticked and confirmed: no backup is made, and no secret and no backup are left", r.ok && p.seen.copies === 0 && !fs.existsSync(path.join(data, "backups")) &&
      !fs.existsSync(path.join(data, "desktop.json")) && !fs.existsSync(path.join(data, "state")) && !anySecretIn(allText(data)) && p.seen.cleared === 1 && p.seen.starts === 1);
    ok("…and says so", p.seen.messages[2].message === "Everything was deleted.");
  }
  for (const [what, answers] of [["Cancel", [CANCEL]], ["the dialog closed", [{ response: 2 }]], ["Delete everything, then Cancel", [DELETE, { response: 1, checkboxChecked: true }]],
    ["Delete everything without ticking the box", [DELETE, { response: 0, checkboxChecked: false }]]]) {
    const data = dataFolder();
    const before = fs.readFileSync(path.join(data, "desktop.json"), "utf8");
    const p = program({ data, answers });
    const r = await p.backUpAndWipe();
    ok(what + ": nothing is copied, wiped or restarted", !r.ok && p.seen.copies === 0 && p.seen.wiped === 0 && p.seen.starts === 0 && fs.existsSync(path.join(data, "state/d1/db.sqlite")) &&
      fs.readdirSync(path.join(data, "backups")).length === 3 && fs.readFileSync(path.join(data, "desktop.json"), "utf8") === before);
  }
  ok("both choices whatever the mode: Start fresh asks nothing about who is signed in or No login required",
    !/menuActionMayRun|autoSignIn|askWhoIsSignedIn/.test(fnSrc("backUpAndWipe") + fnSrc("startFreshKeepingPasswords_") + fnSrc("startFreshDeletingEverything_")));

  console.log("\n=== Signing in afterwards (real passwords, desktop/server.js) ===");
  {
    const auth = await import("./functions/_lib/adminAuth.js");
    // The database as it was backed up: an Admin with a password made under this computer's secrets.
    const old = await createD1();
    await migrate(old, readSources(__dirname));
    old.q("INSERT INTO users (email, name, role, status, createdAt, updatedAt) VALUES ('o@x.com', 'Owner', 'admin', 'active', 't', 't')");
    const envFor = (secrets) => ({ DB: old, PROXY_ADMIN_PASSPHRASE: secrets.PROXY_ADMIN_PASSPHRASE, PASSWORD_PEPPER: secrets.PASSWORD_PEPPER });
    await auth.setUserPassword(envFor(ALL_SECRETS), old.q("SELECT id FROM users")[0].id, "the old admin password");
    const owner = () => old.q("SELECT * FROM users WHERE email = 'o@x.com'")[0];
    ok("(the old password works before Start fresh)", await auth.verifyUserPassword(envFor(ALL_SECRETS), owner(), "the old admin password"));

    const empty = await createD1();
    await migrate(empty, readSources(__dirname));
    const keep = dataFolder();
    server.wipeData(keep, { keepPasswords: true, ...crypt });
    const keptCfg = desktopJson(keep), first = secretsOf(keep);
    ok("after Keep my passwords the next start is a first start: a new setup passphrase is offered on the empty database", await server.firstRunKeyFor(empty, keptCfg, first) === first.PROXY_ADMIN_PASSPHRASE && first.PROXY_ADMIN_PASSPHRASE !== PASSPHRASE);
    // A before-wipe backup of a program that had no recovery key yet: whose it is shows in its Admins' passwords.
    write(path.join(keep, "state/d1/db.sqlite"), "the new program's data");
    const put = await server.restoreChecked(keep, path.join(keep, "backups/before-wipe-2026-11-03_00-00-00"), { ...crypt, check: async (dir, seen) => { seen.marks = [JSON.parse(owner().password).mark]; return ""; } });
    server.adoptSecrets(keep, put.earlier, put.aside, crypt);
    server.noteRestored(keep, crypt);
    const kept = secretsOf(keep);
    const restoredCfg = desktopJson(keep);
    ok("restoring the before-wipe backup on this computer: the old Admin signs in with the old password", await auth.verifyUserPassword(envFor(kept), owner(), "the old admin password") &&
      !(await auth.verifyUserPassword(envFor(kept), owner(), "a wrong password")));
    ok("…with no setup passphrase offered, and no Start fresh note", restoredCfg.restored === true && await server.firstRunKeyFor(old, restoredCfg, kept) === null &&
      !(await server.lockedOutAfterRestoreFor(old, restoredCfg, kept)));

    const gone = dataFolder();
    server.wipeData(gone);
    ok("after Delete everything there is no desktop.json, so the next start makes new secrets and is a first start", !fs.existsSync(path.join(gone, "desktop.json")) &&
      await server.firstRunKeyFor(empty, {}, { PROXY_ADMIN_PASSPHRASE: "e5".repeat(32) }) === "e5".repeat(32));
    const fresh = { PROXY_ADMIN_PASSPHRASE: "e5".repeat(32), PASSWORD_PEPPER: "f6".repeat(32) };
    ok("…and a backup made before it no longer signs in here (the sign-in screen points to Start fresh)", !(await auth.verifyUserPassword(envFor(fresh), owner(), "the old admin password")) &&
      await server.lockedOutAfterRestoreFor(old, { restored: true }, fresh) === true);
  }

  console.log("\n=== Wording and wiring ===");
  {
    const admin = read("public/admin.js"), docs = read("docs/desktop.md"), notes = read("desktop/RELEASE_NOTES.md");
    ok("the sign-in screen's button is Start fresh…", />Start fresh…<\/button>/.test(admin) && !/back up and wipe\)…/.test(admin));
    ok("the docs and release notes name both choices", /\*\*Back up and keep my passwords\.\*\*/.test(docs) && /\*\*Delete everything, no backup\.\*\*/.test(docs) &&
      /Back up and keep my passwords/.test(notes) && /Delete everything, no backup/.test(notes));
    ok("the docs say a backup holds the secrets only locked with the recovery key", /the backup has them only locked with your\n  \[recovery key\]/.test(docs) && /locked with the key \(AES-256-GCM/.test(docs));
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error(e); console.log("test502 ran to the end without crashing: false"); process.exitCode = 1; });
