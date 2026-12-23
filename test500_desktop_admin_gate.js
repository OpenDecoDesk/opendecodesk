const fs = require("fs");
const os = require("os");
const path = require("path");
const { createD1 } = require("./testlib/d1-shim.js");
const { readSources, migrate } = require("./desktop/migrate.js");

// Who may use the desktop program's risky menu items (owner's design, 2026-12-01). File → Back up… (and the admin's
// Back up now, IPC odd:back-up), File → Restore a backup…, File → Open the data folder and Help → Locked out? Reset
// sign-in…:
//   - "No login required" on (single-user): they just run, after their own "are you sure?";
//   - logins on: only with an Admin signed in in the window. Nobody signed in (or an ended session) is refused now —
//     before, it was allowed, and a staff member could sign out, back up, edit the users table, restore and take over.
// Start fresh on the sign-in screen stays open to anyone (its two choices: test502), backs up into the data folder, and is the
// way back in for someone locked out of every Admin account. And after a restore, the program never offers the
// first-run setup passphrase again (desktop.json's `restored`), while a fresh install still does.
// main.js's own functions run here with Electron's parts handed in; the passphrase on a real database (d1 shim).

let failed = 0, passed = 0;
const ok = (label, cond) => { cond ? passed++ : failed++; console.log(label + ": " + !!cond); };
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-admin-gate-"));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

(async () => {
  const server = require("./desktop/server.js");
  const { menuGateDecision } = require("./desktop/menu-gate.js");
  const main = read("desktop/main.js");
  const fnSrc = (name) => { const i = main.indexOf("async function " + name + "("), j = main.indexOf("\n}\n", i); if (i < 0 || j < 0) throw new Error("main.js has no " + name); return main.slice(i, j + 3); };
  const ipcLine = (ch) => { const i = main.indexOf('ipcMain.handle("' + ch + '"'), j = main.indexOf("\n", i); if (i < 0) throw new Error("main.js has no " + ch); return main.slice(i, j + 1); };
  const build = new Function("d",
    "const recoveryNeeded = () => 'none', undoRestore = () => false, recoveryKey = () => null; let { dialog, shell, copyState, restoreChecked, resetSignIn, noteRestored, recordBackup, wipeData, log, stop, start, showPage, path, stamp, dataDir, crypt, win, server, session, " +
    "askWhoIsSignedIn, autoSignIn, menuGateDecision, isOurs, WIPE_BACKUP_PREFIX } = d; let busy = false; const postToServer = async () => ({ status: 200 });\n" +
    "const handlers = {}; const ipcMain = { handle: (ch, f) => { handlers[ch] = f; } };\n" +
    fnSrc("whileStopped") + fnSrc("noLoginStillGood_") + fnSrc("menuActionMayRun") + fnSrc("backUp") + fnSrc("restore") + fnSrc("resetSignInMenu") + fnSrc("openDataFolder") +
    main.match(/^const START_FRESH_KEEP = .*$/m)[0] + "\n" + fnSrc("backUpAndWipe") + fnSrc("startFreshKeepingPasswords_") + fnSrc("startFreshDeletingEverything_") +
    ipcLine("odd:back-up") + ipcLine("odd:backup-and-wipe") +
    "\nreturn { backUp, restore, resetSignInMenu, openDataFolder, backUpAndWipe, handlers };");

  // One program: `who` is what the server says of the window's session (null: no cookie), `single` whether No login
  // required is on. Every dialog says yes; the folder chosen is `folder`.
  let n = 0;
  const program = ({ who = null, single = false, askFails = false } = {}) => {
    const data = path.join(tmp, "data" + (++n));
    write(path.join(data, "state/d1/db.sqlite"), "the database");
    write(path.join(data, "desktop.json"), JSON.stringify({ port: 1, secrets: { PROXY_ADMIN_PASSPHRASE: "p" } }));
    const folder = path.join(tmp, "chosen" + n);
    const backup = path.join(tmp, "backup" + n);
    write(path.join(backup, "d1/db.sqlite"), "the backup");
    fs.mkdirSync(folder, { recursive: true });
    const seen = { asked: 0, warnings: [], messages: [], errors: [], opened: 0, resets: 0, restored: 0, notes: 0, backups: 0, wiped: 0, starts: 0 };
    const dialog = {
      showOpenDialog: async (w, o) => ({ canceled: false, filePaths: [/Restore/.test(o.title) ? backup : folder] }),
      showMessageBox: async (w, o) => { seen.messages.push(o); if (o.type === "warning" && !o.buttons) seen.warnings.push(o); return { response: 0 }; },
      showErrorBox: (t, text) => seen.errors.push(text),
    };
    const p = build({
      dialog, shell: { openPath: () => { seen.opened++; } },
      copyState: (d, dest) => { const r = server.copyState(d, dest); if (r && !/before-wipe-/.test(dest)) seen.backups++; return r; },
      restoreChecked: (d, from) => { seen.restored++; return server.restoreChecked(d, from, { check: async () => "" }); }, resetSignIn: () => { seen.resets++; }, noteRestored: () => { seen.notes++; },
      recordBackup: () => {}, wipeData: (d, o) => { seen.wiped++; server.wipeData(d, o); }, log: () => {}, stop: async () => {}, start: async () => { seen.starts++; }, showPage: () => {},
      path, stamp: () => "2026-12-01_10-00-00", dataDir: data, crypt: () => ({}), win: {}, server: { url: "http://localhost:1/" },
      session: { defaultSession: { clearStorageData: async () => {} } },
      askWhoIsSignedIn: async () => { seen.asked++; if (askFails) throw new Error("the server isn't running"); return who; },
      autoSignIn: () => (single ? { email: "owner@shop.test", password: "x" } : null),
      menuGateDecision, isOurs: (u) => u === "http://localhost:1/", WIPE_BACKUP_PREFIX: server.WIPE_BACKUP_PREFIX,
    });
    return { ...p, seen, data, folder };
  };
  const me = (role) => ({ status: 200, body: { status: "ok", user: { id: 1, name: "Someone", role } } });
  const ownPage = { senderFrame: { url: "http://localhost:1/" } };
  // Runs each gated action on its own program; returns { name: { ran, seen } }.
  const runAll = async (opts) => {
    const out = {};
    const a = program(opts); await a.backUp(); out["Back up…"] = { ran: a.seen.backups === 1 && fs.readdirSync(a.folder).length === 1, seen: a.seen };
    const b = program(opts); await b.handlers["odd:back-up"](ownPage); out["Back up now (odd:back-up)"] = { ran: b.seen.backups === 1 && fs.readdirSync(b.folder).length === 1, seen: b.seen };
    const c = program(opts); await c.restore(); out["Restore a backup…"] = { ran: c.seen.restored === 1 && c.seen.notes === 1 && fs.readFileSync(path.join(c.data, "state/d1/db.sqlite"), "utf8") === "the backup", seen: c.seen };
    const d = program(opts); await d.resetSignInMenu(); out["Reset sign-in…"] = { ran: d.seen.resets === 1, seen: d.seen };
    const e = program(opts); await e.openDataFolder(); out["Open the data folder"] = { ran: e.seen.opened === 1, seen: e.seen };
    return out;
  };
  const untouched = (r) => r.seen.backups === 0 && r.seen.restored === 0 && r.seen.resets === 0 && r.seen.opened === 0 && r.seen.starts === 0;

  console.log("=== Logins on, nobody signed in in the window ===");
  for (const [what, who] of [["no session cookie", null], ["a session that has ended (401)", { status: 401, body: { status: "error" } }]]) {
    for (const [name, r] of Object.entries(await runAll({ who }))) {
      ok(name + ", " + what + ": refused, nothing done", !r.ran && untouched(r) && r.seen.asked === 1);
      ok("…saying to sign in as an Admin, or use Start fresh", r.seen.warnings.length === 1 && r.seen.warnings[0].message === "Sign in as an Admin first." &&
        /Start fresh/.test(r.seen.warnings[0].detail) && r.seen.messages.length === 1);
    }
  }
  console.log("\n=== Logins on, someone signed in ===");
  for (const [name, r] of Object.entries(await runAll({ who: me("admin") }))) ok(name + ", an Admin signed in: runs", r.ran && r.seen.asked === 1 && r.seen.warnings.length === 0);
  for (const role of ["manager", "staff", "production"]) {
    for (const [name, r] of Object.entries(await runAll({ who: me(role) }))) ok(name + ", " + role + " signed in: refused, nothing done", !r.ran && untouched(r) && r.seen.warnings.length === 1 && r.seen.warnings[0].message === "An Admin must be signed in to do this.");
  }
  for (const [name, r] of Object.entries(await runAll({ askFails: true }))) ok(name + ", the server couldn't be asked: refused", !r.ran && untouched(r) && /Couldn't check who is signed in/.test(r.seen.warnings[0].message));

  console.log("\n=== No login required on (single-user) ===");
  for (const [name, r] of Object.entries(await runAll({ single: true, who: null }))) ok(name + ": just runs, whoever is signed in", r.ran && r.seen.warnings.length === 0);
  const asked = (await runAll({ single: true, who: me("staff") }));
  ok("…whoever is signed in in the window", Object.values(asked).every((r) => r.ran));
  const single = program({ single: true });
  await single.restore();
  ok("…and a restore there still asks \"are you sure?\" and notes the restore", single.seen.messages.some((m) => m.message === "Replace everything with this backup?") && single.seen.notes === 1);

  console.log("\n=== Start fresh, open to anyone ===");
  for (const [what, opts] of [["logins on, nobody signed in", { who: null }], ["logins on, staff signed in", { who: me("staff") }], ["the server couldn't be asked", { askFails: true }], ["No login required on", { single: true }]]) {
    const p = program(opts);
    const r = await p.handlers["odd:backup-and-wipe"](ownPage);
    const dest = path.join(p.data, "backups", "before-wipe-2026-12-01_10-00-00");
    ok("Start fresh, " + what + ": runs without asking who is signed in", r.ok && p.seen.asked === 0 && p.seen.wiped === 1);
    // Every dialog says its first button: "Back up and keep my passwords" (both choices in detail: test502).
    ok("…its backup is in the data folder's backups, and is kept by the wipe", fs.readFileSync(path.join(dest, "d1/db.sqlite"), "utf8") === "the database" &&
      !fs.existsSync(path.join(p.data, "state")) && fs.readdirSync(p.folder).length === 0);
    ok("…and the last message says where", p.seen.messages[p.seen.messages.length - 1].detail.includes(dest));
  }
  const other = program({ who: null });
  ok("Start fresh from anywhere but the program's own page: nothing", (await other.handlers["odd:backup-and-wipe"]({ senderFrame: { url: "https://elsewhere.test/" } })).ok === false && other.seen.wiped === 0);
  ok("Back up now from anywhere but the program's own page: nothing", (await other.handlers["odd:back-up"]({ senderFrame: { url: "https://elsewhere.test/" } }), other.seen.backups === 0 && other.seen.asked === 0));

  console.log("\n=== The first-run setup passphrase, fresh and restored (desktop/server.js) ===");
  const db = await createD1();
  await migrate(db, readSources(__dirname));
  const secrets = { PROXY_ADMIN_PASSPHRASE: "p".repeat(64) };
  ok("a genuinely new install (no admin with a password, never restored): offered", await server.firstRunKeyFor(db, { port: 1 }, secrets) === secrets.PROXY_ADMIN_PASSPHRASE);
  ok("…and the sign-in screen has nothing to say", !(await server.lockedOutAfterRestoreFor(db, { port: 1 }, secrets)));
  ok("a restored install with no admin who can sign in: never offered", await server.firstRunKeyFor(db, { restored: true }, secrets) === null);
  ok("…the sign-in screen points to Start fresh instead", await server.lockedOutAfterRestoreFor(db, { restored: true }, secrets) === true);
  const auth = await import("./functions/_lib/adminAuth.js");
  db.q("INSERT INTO users (email, name, role, status, createdAt, updatedAt) VALUES ('o@x.com', 'Owner', 'admin', 'active', 't', 't')");
  await auth.setUserPassword({ DB: db, PROXY_ADMIN_PASSPHRASE: secrets.PROXY_ADMIN_PASSPHRASE }, db.q("SELECT id FROM users")[0].id, "a long enough password");
  ok("a restored install whose Admin can sign in: no passphrase, and no Start fresh note", await server.firstRunKeyFor(db, { restored: true }, secrets) === null && !(await server.lockedOutAfterRestoreFor(db, { restored: true }, secrets)));
  const src = read("desktop/server.js");
  ok("the program's server answers with them", /firstRunKey: \(\) => firstRunKeyFor\(db, cfg, secrets\)/.test(src) && /lockedOutAfterRestore: \(\) => lockedOutAfterRestoreFor\(db, cfg, secrets\)/.test(src));

  const dir = path.join(tmp, "marks");
  const cfgOf = () => JSON.parse(fs.readFileSync(path.join(dir, "desktop.json"), "utf8"));
  write(path.join(dir, "desktop.json"), JSON.stringify({ port: 2, secrets: { SIGNING_SECRET: "s", PROXY_ADMIN_PASSPHRASE: "p", PASSWORD_PEPPER: "pp" } }));
  server.noteRestored(dir);
  ok("a restore marks desktop.json for good, keeping the secrets", cfgOf().restored === true && cfgOf().secrets.PASSWORD_PEPPER === "pp");
  const db2 = await createD1();
  await migrate(db2, readSources(__dirname));
  const written = await server.recordDesktopEvents(db2, cfgOf());
  ok("…the next start writes the restore down and clears only its time, not the mark", written.join() === "restoredAt" && !written.includes("restored"));
  write(path.join(dir, "state/d1/db.sqlite"), "x");
  const copy = server.copyState(dir, path.join(tmp, "marks-backup"));
  ok("…and desktop.json is never in a backup, so a backup can't carry the mark away", fs.existsSync(path.join(copy, "d1/db.sqlite")) && !fs.existsSync(path.join(copy, "desktop.json")));
  server.resetSignIn(dir);
  ok("a deliberate Reset sign-in (Admin signed in, or No login required on) clears the mark, so the account can be set up again", !("restored" in cfgOf()) && cfgOf().secrets.PROXY_ADMIN_PASSPHRASE !== "p");
  server.noteRestored(dir);
  server.wipeData(dir, { keepPasswords: true });
  ok("Start fresh, keeping the passwords: the mark goes, so the next start is a new install again", fs.existsSync(path.join(dir, "desktop.json")) && !("restored" in cfgOf()) &&
    await server.firstRunKeyFor(db2, cfgOf(), cfgOf().secrets) === cfgOf().secrets.PROXY_ADMIN_PASSPHRASE);
  server.noteRestored(dir);
  server.wipeData(dir);
  ok("Start fresh, deleting everything: desktop.json goes with the mark, so the next start is a new install again", !fs.existsSync(path.join(dir, "desktop.json")));

  console.log("\n=== The sign-in screen and the wiring ===");
  const preload = read("desktop/preload.js"), admin = read("public/admin.js");
  const help = ipcLine("odd:sign-in-help") + main.slice(main.indexOf('ipcMain.handle("odd:sign-in-help"'), main.indexOf("});", main.indexOf('ipcMain.handle("odd:sign-in-help"')));
  ok("odd:sign-in-help: only for the program's own page, from the server's lockedOutAfterRestore", /isOurs\(e\.senderFrame/.test(help) && /server\.lockedOutAfterRestore\(\)/.test(help) && preload.includes('ipcRenderer.invoke("odd:sign-in-help")'));
  ok("the sign-in prompt shows the note and the Start fresh button", /opts\.startFresh \?/.test(admin) && /has no Admin who can sign in on this computer/.test(admin) && /oddDesktop\.signInHelp\(\)/.test(admin) &&
    /promptAdminPassphrase\(signInHelp\)/.test(admin));
  ok("the restore's own question warns about it", /only way back in is Start fresh/.test(fnSrc("restore")));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error(e); console.log("test500 ran to the end without crashing: false"); process.exitCode = 1; });
