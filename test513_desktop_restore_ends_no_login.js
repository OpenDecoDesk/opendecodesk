const fs = require("fs");
const os = require("os");
const path = require("path");

// A restored backup can't inherit "No login required" (review, 2026-12-06). The desktop program's risky menu items
// (menu-gate.js) just run when No login required is on — one person, who is that admin anyway. But the setting lives
// in desktop.json, outside the data, and a restore left it on. So anyone at the computer could: Start fresh keeping
// the passwords → set up a new account with No login required → File → Restore a backup… the before-wipe backup (the
// gate passes: no sign-in asked) → Help → Reset sign-in… (passes again) → set up the Admin account over the old data.
// Now a restore ends No login required (server.js noteRestored), and on restored data it only counts when it was
// turned on after the restore (autoSignInSinceRestore), which also covers an install restored by an older program.
// A normal single-user install is unchanged. main.js's own menu functions run here with the real server.js.

let failed = 0, passed = 0;
const ok = (label, cond) => { cond ? passed++ : failed++; console.log(label + ": " + !!cond); };
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-restore-no-login-"));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

(async () => {
  const server = require("./desktop/server.js");
  const { menuGateDecision } = require("./desktop/menu-gate.js");
  const main = read("desktop/main.js");
  const fnSrc = (name) => { const i = main.indexOf("async function " + name + "("), j = main.indexOf("\n}\n", i); if (i < 0 || j < 0) throw new Error("main.js has no " + name); return main.slice(i, j + 3); };
  const build = new Function("d",
    "let { dialog, shell, restoreChecked, undoRestore, recoveryNeeded, recoveryKey, adoptSecrets, resetSignIn, noteRestored, log, stop, start, showPage, dataDir, crypt, win, server, session, askWhoIsSignedIn, autoSignIn, setAutoSignIn, postToServer, menuGateDecision } = d; let busy = false;\n" +
    fnSrc("whileStopped") + fnSrc("noLoginStillGood_") + fnSrc("menuActionMayRun") + fnSrc("restore") + fnSrc("resetSignInMenu") + fnSrc("openDataFolder") +
    "\nreturn { restore, resetSignInMenu, openDataFolder };");

  // The program on `data`, with the real restore, note, reset and No login required; the server says `state.who`
  // (null: nobody signed in in the window). Every dialog says yes; Restore picks `state.backup`.
  const mark = require("crypto").createHmac("sha256", "p").update("odd-admin-password-v1").digest("hex").slice(0, 16);   // the restored Admins' passwords
  const program = (data, state, crypt = () => ({})) => {
    const seen = { refused: [], opened: 0, resets: 0 };
    return { seen, ...build({
      dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [state.backup] }),
        showMessageBox: async (w, o) => { if (o.type === "warning" && !o.buttons) seen.refused.push(o.message); return { response: 0 }; },
        showErrorBox: (t, text) => { throw new Error(text); },
      },
      shell: { openPath: () => { seen.opened++; } },
      restoreChecked: (d, from, c) => server.restoreChecked(d, from, { ...c, check: async (dir, seen) => { seen.marks = [mark]; return ""; } }), undoRestore: server.undoRestore, recoveryNeeded: server.recoveryNeeded, recoveryKey: server.recoveryKey, adoptSecrets: server.adoptSecrets, noteRestored: server.noteRestored,
      resetSignIn: (d, c) => { seen.resets++; server.resetSignIn(d, c); },
      log: () => {}, stop: async () => {}, start: async () => {}, showPage: () => {}, dataDir: data, crypt, win: {}, server: { url: "http://localhost:1/" },
      session: { defaultSession: { clearStorageData: async () => {} } },
      askWhoIsSignedIn: async () => state.who, autoSignIn: server.autoSignIn, setAutoSignIn: server.setAutoSignIn, menuGateDecision,
      postToServer: async (url, b) => { seen.tried = (seen.tried || 0) + 1; if (state.down) throw new Error("the server isn't running"); return url === "/api/admin-session" && b.key === state.changedFrom ? { status: 401, body: { status: "error" } } : { status: 200, body: { status: "ok" } }; },
    }) };
  };
  const cfgOf = (data) => JSON.parse(fs.readFileSync(path.join(data, "desktop.json"), "utf8"));
  const SECRETS = { SIGNING_SECRET: "s", PROXY_ADMIN_PASSPHRASE: "p", VENDOR_CREDENTIALS_KEY: "v", PASSWORD_PEPPER: "pp" };
  const adminSignedIn = { status: 200, body: { status: "ok", user: { id: 1, name: "Owner", role: "admin" } } };

  console.log("=== The way round the gate, step by step ===");
  const data = path.join(tmp, "data");
  write(path.join(data, "state/d1/db.sqlite"), "the shop's data");
  write(path.join(data, "desktop.json"), JSON.stringify({ port: 1, secrets: SECRETS }));
  const state = { who: null, backup: null };
  // Start fresh, keeping the passwords (main.js startFreshKeepingPasswords_): a whole backup, then the wipe.
  state.backup = server.copyState(data, path.join(data, "backups", server.WIPE_BACKUP_PREFIX + "2026-12-06_10-00-00"));
  server.wipeData(data, { keepPasswords: true });
  ok("(Start fresh kept the passwords' secrets and the before-wipe backup)", cfgOf(data).secrets.EARLIER_SECRETS[0].PASSWORD_PEPPER === "pp" && fs.existsSync(path.join(state.backup, "d1/db.sqlite")));
  server.setAutoSignIn(data, { email: "Newcomer@Example.test", password: "a new password" });
  ok("a new account with No login required: on", JSON.stringify(server.autoSignIn(data)) === JSON.stringify({ email: "newcomer@example.test", password: "a new password" }));
  let p = program(data, state);
  await p.openDataFolder();
  ok("…and the menu items run without a sign-in, as on any single-user install", p.seen.opened === 1 && p.seen.refused.length === 0);
  write(path.join(data, "state/d1/db.sqlite"), "the new program's data");
  await p.restore();
  ok("File → Restore the before-wipe backup still runs (single-user)", fs.readFileSync(path.join(data, "state/d1/db.sqlite"), "utf8") === "the shop's data" && cfgOf(data).restored === true);
  ok("…and ends No login required: the email and the kept password are gone", server.autoSignIn(data) === null && !("autoSignInEmail" in cfgOf(data)) && !("AUTO_SIGNIN_PASSWORD" in cfgOf(data).secrets));
  ok("…keeping the passwords' secrets, so the restored data's own Admins sign in", cfgOf(data).secrets.PASSWORD_PEPPER === "pp" && cfgOf(data).secrets.PROXY_ADMIN_PASSPHRASE === "p");
  p = program(data, state);
  await p.resetSignInMenu();
  ok("Help → Reset sign-in… with nobody signed in is now refused, so nobody becomes Admin over the restored data", p.seen.resets === 0 && p.seen.refused.join() === "Sign in as an Admin first." && cfgOf(data).secrets.PROXY_ADMIN_PASSPHRASE === "p");
  await p.openDataFolder();
  ok("…and so is Open the data folder", p.seen.opened === 0 && p.seen.refused.length === 2);
  state.who = adminSignedIn;
  await p.resetSignInMenu();
  ok("an Admin of the restored data, signed in, may still reset sign-in", p.seen.resets === 1 && cfgOf(data).secrets.PROXY_ADMIN_PASSPHRASE !== "p");

  console.log("\n=== Turned on again after a restore ===");
  const d2 = path.join(tmp, "again");
  write(path.join(d2, "state/d1/db.sqlite"), "data");
  write(path.join(d2, "desktop.json"), JSON.stringify({ port: 1, restored: true, secrets: SECRETS }));
  server.setAutoSignIn(d2, { email: "owner@example.test", password: "pw" });
  ok("an Admin of the restored data turns No login required on: it counts", server.autoSignIn(d2) && server.autoSignIn(d2).email === "owner@example.test" && cfgOf(d2).autoSignInSinceRestore === true);
  p = program(d2, { who: null, backup: null });
  await p.openDataFolder();
  ok("…and the menu items run without a sign-in again (one person, as designed)", p.seen.opened === 1);
  server.noteRestored(d2);
  ok("another restore ends it again", server.autoSignIn(d2) === null && !("autoSignInSinceRestore" in cfgOf(d2)));
  server.setAutoSignIn(d2, { email: "owner@example.test", password: "pw" });
  server.setAutoSignIn(d2, null);
  ok("turned off: both marks go", !("autoSignInEmail" in cfgOf(d2)) && !("autoSignInSinceRestore" in cfgOf(d2)) && !("AUTO_SIGNIN_PASSWORD" in cfgOf(d2).secrets));
  server.setAutoSignIn(d2, { email: "owner@example.test", password: "pw" });
  server.resetSignIn(d2);
  ok("Reset sign-in ends it too, marks and all", server.autoSignIn(d2) === null && !("autoSignInSinceRestore" in cfgOf(d2)) && !("autoSignInEmail" in cfgOf(d2)));
  const d4 = path.join(tmp, "plain");
  write(path.join(d4, "desktop.json"), JSON.stringify({ port: 1, secrets: SECRETS }));
  server.setAutoSignIn(d4, { email: "solo@example.test", password: "pw" });
  ok("a never-restored install: on, with no restore mark at all (unchanged)", server.autoSignIn(d4).email === "solo@example.test" && !("autoSignInSinceRestore" in cfgOf(d4)));

  console.log("\n=== An install restored by an older program ===");
  const d3 = path.join(tmp, "older");
  write(path.join(d3, "desktop.json"), JSON.stringify({ port: 1, restored: true, autoSignInEmail: "newcomer@example.test", secrets: { ...SECRETS, AUTO_SIGNIN_PASSWORD: "x" } }));
  ok("No login required left on through a restore (no mark that it came after): off", server.autoSignIn(d3) === null);
  p = program(d3, { who: null, backup: null });
  await p.resetSignInMenu();
  ok("…so the gate asks for an Admin", p.seen.resets === 0 && p.seen.refused.join() === "Sign in as an Admin first.");

  console.log("\n=== Secrets kept encrypted (the keychain) ===");
  const crypt = { protect: (s) => "enc:" + Buffer.from(s).toString("base64"), unprotect: (s) => Buffer.from(String(s).replace(/^enc:/, ""), "base64").toString() };
  const d5 = path.join(tmp, "keychain");
  fs.mkdirSync(d5, { recursive: true });
  write(path.join(d5, "desktop.json"), JSON.stringify({ port: 1, secretsProtected: crypt.protect(JSON.stringify(SECRETS)) }));
  server.setAutoSignIn(d5, { email: "owner@example.test", password: "pw" }, crypt);
  ok("(on, encrypted)", server.autoSignIn(d5, crypt).password === "pw");
  server.noteRestored(d5, crypt);
  const left = JSON.parse(crypt.unprotect(cfgOf(d5).secretsProtected));
  ok("a restore takes the kept password out of the encrypted secrets, and keeps the rest", server.autoSignIn(d5, crypt) === null && !("AUTO_SIGNIN_PASSWORD" in left) && left.PASSWORD_PEPPER === "pp");
  write(path.join(d5, "desktop.json"), JSON.stringify({ port: 1, autoSignInEmail: "owner@example.test", secretsProtected: "not readable here" }));
  server.noteRestored(d5, { protect: crypt.protect, unprotect: () => { throw new Error("no keychain"); } });
  ok("secrets it can't read are kept as they were, and it is still off (no email)", cfgOf(d5).secretsProtected === "not readable here" && !("autoSignInEmail" in cfgOf(d5)) && cfgOf(d5).restored === true);
  write(path.join(d5, "desktop.json"), JSON.stringify({ port: 1, secretsProtected: crypt.protect(JSON.stringify(SECRETS)) }));
  const before = cfgOf(d5).secretsProtected;
  server.noteRestored(d5, crypt);
  ok("with no kept password, the encrypted secrets aren't rewritten", cfgOf(d5).secretsProtected === before);

  console.log("\n=== The password was changed since No login required was turned on ===");
  const d6 = path.join(tmp, "changed"), off = () => server.autoSignIn(d6) === null && !("AUTO_SIGNIN_PASSWORD" in cfgOf(d6).secrets), again = () => { write(path.join(d6, "desktop.json"), JSON.stringify({ port: 1, secrets: SECRETS })); server.setAutoSignIn(d6, { email: "owner@example.test", password: "the old one" }); };
  again();
  p = program(d6, { who: null, backup: null, changedFrom: "the old one", down: true });
  await p.openDataFolder();
  ok("the server isn't running: the menu still works (Restore is for a program that won't start)", p.seen.opened === 1 && !off());
  p = program(d6, { who: { status: 200, body: { status: "ok", user: { email: "Owner@example.test", role: "admin" } } }, backup: null, changedFrom: "the old one" });
  await p.openDataFolder();
  ok("that admin is signed in: nothing is tried, and it runs", p.seen.opened === 1 && !p.seen.tried);
  p = program(d6, { who: null, backup: null, changedFrom: "the old one" });
  await p.openDataFolder(); await p.resetSignInMenu();
  ok("nobody is: the menu asks for an Admin, tried once, and No login required is off", p.seen.opened === 0 && p.seen.resets === 0 && p.seen.refused.length === 2 && p.seen.tried === 1 && off());
  {
    // Global settings → Require a password, by that admin (their own password already changed).
    again();
    const i = main.indexOf('ipcMain.handle("odd:clear-auto-sign-in"'), handler = main.slice(i, main.indexOf("\n});\n", i) + 5), posts = [];
    const clear = (changed) => new Function("d", "let { isOurs, server, autoSignIn, setAutoSignIn, askWhoIsSignedIn, postToServer, session, dataDir, crypt, log } = d, handle; const ipcMain = { handle: (n, f) => { handle = f; } };\n" + fnSrc("noLoginStillGood_") + handler + "\nreturn handle;")({
      isOurs: () => true, server: {}, autoSignIn: server.autoSignIn, setAutoSignIn: server.setAutoSignIn, askWhoIsSignedIn: async () => ({ status: 200, body: { user: { email: "owner@example.test", role: "admin" } } }),
      postToServer: async (url, b) => { posts.push(url); return url === "/api/admin-session" && changed ? { status: 401 } : { status: 200, body: { status: "ok" } }; }, session: { defaultSession: { cookies: { get: async () => [] } } }, dataDir: d6, crypt: () => ({}), log: () => {} });
    let r = await clear(true)({}, "a password typed here");
    ok("Require a password turns it off, and says the password they changed to stays", r.ok && r.passwordKept === true && !r.signInAgain && off() && !posts.includes("/api/admin-password") && /the one you already changed to/.test(read("public/admin.js")));
    again(); r = await clear(false)({}, "a password typed here");
    ok("with the password unchanged it sets the new one, as before", r.ok && r.signInAgain === true && posts.includes("/api/admin-password") && off());
  }

  console.log("\n=== The wiring ===");
  ok("Restore notes the restore with the keychain, so the kept password can go", /noteRestored\(dataDir, crypt\(\)\);/.test(fnSrc("restore")));
  ok("the gate still asks server.js whether No login required is on", /const singleUser = await noLoginStillGood_\(\);/.test(fnSrc("menuActionMayRun")) && /const creds = autoSignIn\(dataDir, crypt\(\)\);/.test(fnSrc("noLoginStillGood_")));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error(e); console.log("test513 ran to the end without crashing: false"); process.exitCode = 1; });
