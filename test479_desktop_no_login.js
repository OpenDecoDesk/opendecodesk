const fs = require("fs");
const os = require("os");
const path = require("path");
const server = require("./desktop/server.js");

// The desktop program's "No login required" and the sign-in screen's "Start fresh (back up and wipe)…".
//
// No login: the program keeps the admin's email and password (desktop.json, the password with the other secrets,
// encrypted) and signs the window in with them through the normal sign-in each time it opens; the password never goes
// to the Worker or the page. Reset sign-in ends it.
// Start fresh: anyone may use it; a whole backup first, into the data folder's backups/ (kept by the wipe); nothing is
// removed unless that copy was made. Who may use the menus is test358's and test500's.
const ok = (d, c) => { console.log(d + ":", !!c); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-desktop-nologin-"));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
// A stand-in for Electron's safeStorage: reversible, and not the plain text.
const crypt = { protect: (s) => "P:" + Buffer.from(s).toString("base64"), unprotect: (s) => Buffer.from(String(s).slice(2), "base64").toString() };

(async () => {
  console.log("=== Keeping the admin's sign-in (desktop/server.js) ===");
  {
    const data = path.join(tmp, "keep");
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, "desktop.json"), JSON.stringify({ secretsProtected: crypt.protect(JSON.stringify({ SIGNING_SECRET: "s", PROXY_ADMIN_PASSPHRASE: "p" })) }));
    ok("off to begin with", server.autoSignIn(data, crypt) === null);
    server.setAutoSignIn(data, { email: "Owner@Shop.Test", password: "a-long-password-123" }, crypt);
    const got = server.autoSignIn(data, crypt);
    ok("on: the email (lower case) and password come back", got && got.email === "owner@shop.test" && got.password === "a-long-password-123");
    const raw = fs.readFileSync(path.join(data, "desktop.json"), "utf8");
    ok("…the password is kept encrypted, never in plain text", !raw.includes("a-long-password-123"));
    ok("…and the other secrets are kept", JSON.parse(crypt.unprotect(JSON.parse(raw).secretsProtected)).SIGNING_SECRET === "s");
    ok("the Worker never gets it (nor the mailbox password)", !("AUTO_SIGNIN_PASSWORD" in server.withoutMailbox_({ A: 1, AUTO_SIGNIN_PASSWORD: "x", SMTP_PASSWORD: "y" })) &&
      !("SMTP_PASSWORD" in server.withoutMailbox_({ SMTP_PASSWORD: "y" })) && server.withoutMailbox_({ A: 1 }).A === 1);
    server.setAutoSignIn(data, null, crypt);
    ok("turned off: nothing comes back, and the password is gone", server.autoSignIn(data, crypt) === null &&
      !("AUTO_SIGNIN_PASSWORD" in JSON.parse(crypt.unprotect(JSON.parse(fs.readFileSync(path.join(data, "desktop.json"), "utf8")).secretsProtected))));
    server.setAutoSignIn(data, { email: "owner@shop.test", password: "another-password-456" }, crypt);
    server.resetSignIn(data, crypt);
    ok("Help → Reset sign-in turns it off too", server.autoSignIn(data, crypt) === null && !JSON.parse(fs.readFileSync(path.join(data, "desktop.json"), "utf8")).autoSignInEmail);
    let threw = false;
    try { server.setAutoSignIn(data, { email: "a@b.test", password: "x" }, { protect: crypt.protect, unprotect: () => { throw new Error("locked"); } }); } catch (e) { threw = true; }
    ok("secrets that can't be read: it refuses rather than saving over them", threw);
  }

  console.log("\n=== Wiping (desktop/server.js) ===");
  {
    const data = path.join(tmp, "wipe");
    write(path.join(data, "state/d1/db.sqlite"), "db");
    write(path.join(data, "backups/before-update-1/x"), "old copy");
    write(path.join(data, "backups/before-restore-2026-11-01_00-00-00/x"), "old copy");
    write(path.join(data, "backups/before-wipe-2026-11-30_09-00-00/d1/db.sqlite"), "the wipe's backup");
    write(path.join(data, "desktop.json"), "{}");
    write(path.join(data, "logs/opendecodesk.log"), "log");
    server.wipeData(data);
    ok("the data, the other copies and the settings and secrets are removed", !fs.existsSync(path.join(data, "state")) && fs.readdirSync(path.join(data, "backups")).join() === "before-wipe-2026-11-30_09-00-00" && !fs.existsSync(path.join(data, "desktop.json")));
    ok("…the backup Start fresh made, and the log, are kept", fs.readFileSync(path.join(data, "backups/before-wipe-2026-11-30_09-00-00/d1/db.sqlite"), "utf8") === "the wipe's backup" && fs.existsSync(path.join(data, "logs/opendecodesk.log")));
  }

  console.log("\n=== Start fresh (back up and wipe)… (desktop/main.js) ===");
  {
    const main = fs.readFileSync(__dirname + "/desktop/main.js", "utf8");
    const fnSrc = (name) => { const i = main.indexOf("async function " + name + "("), j = main.indexOf("\n}\n", i); if (i < 0 || j < 0) throw new Error("main.js has no " + name); return main.slice(i, j + 3); };
    // No menuActionMayRun handed in: Start fresh never asks who is signed in (it would throw if it did).
    const build = new Function("d", "let { dialog, copyState, wipeData, log, stop, start, showPage, path, stamp, dataDir, win, server, session, WIPE_BACKUP_PREFIX } = d; let busy = false;\n" +
      fnSrc("whileStopped") + fnSrc("backUpAndWipe") + "\nreturn { backUpAndWipe };");
    const program = ({ data, cp, answer = 0 }) => {
      const seen = { errors: [], messages: [], logs: [], wiped: 0, cleared: 0, starts: 0, folderAsked: 0 };
      const dialog = {
        showOpenDialog: async () => { seen.folderAsked++; return { canceled: true, filePaths: [] }; },
        showErrorBox: (t, text) => seen.errors.push(text),
        showMessageBox: (w, o) => { seen.messages.push(o); return Promise.resolve({ response: seen.messages.length === 1 ? answer : 0 }); },
      };
      const p = build({ dialog, copyState: (d, dest) => server.copyState(d, dest, cp ? { cp } : {}), wipeData: (d) => { seen.wiped++; server.wipeData(d); }, log: (m) => seen.logs.push(m),
        stop: async () => {}, start: async () => { seen.starts++; }, showPage: () => {}, path, stamp: () => "2026-11-30_09-00-00", dataDir: data, win: {}, server: { url: "http://localhost:1/" },
        session: { defaultSession: { clearStorageData: async () => { seen.cleared++; } } }, WIPE_BACKUP_PREFIX: server.WIPE_BACKUP_PREFIX });
      return { ...p, seen };
    };
    const fresh = (name) => { const d = path.join(tmp, name); write(path.join(d, "state/d1/db.sqlite"), "the database"); write(path.join(d, "desktop.json"), "{}"); return d; };

    const data = fresh("w1");
    const good = program({ data });
    const r = await good.backUpAndWipe();
    const dest = path.join(data, "backups", "before-wipe-2026-11-30_09-00-00");
    ok("backed up first, into the data folder's backups (no folder asked for): the copy holds the database", r.ok && good.seen.folderAsked === 0 && fs.readFileSync(path.join(dest, "d1/db.sqlite"), "utf8") === "the database");
    ok("…then everything else is wiped, the window's sign-in forgotten, and the program started again", good.seen.wiped === 1 && !fs.existsSync(path.join(data, "state")) && !fs.existsSync(path.join(data, "desktop.json")) &&
      fs.existsSync(dest) && good.seen.cleared === 1 && good.seen.starts === 1);
    ok("…and it says where the backup is", good.seen.messages.some(m => /started fresh/.test(m.message) && m.detail.includes(dest) && /data folder/.test(m.detail)));
    ok("it asks first, as Start fresh", /^Start fresh\?$/.test(good.seen.messages[0].message) && good.seen.messages[0].buttons[0] === "Back up and start fresh");

    const data2 = fresh("w2");
    const bad = program({ data: data2, cp: () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); } });
    const r2 = await bad.backUpAndWipe();
    ok("a backup that fails: nothing is wiped", !r2.ok && bad.seen.wiped === 0 && fs.readFileSync(path.join(data2, "state/d1/db.sqlite"), "utf8") === "the database" && fs.existsSync(path.join(data2, "desktop.json")));
    ok("…it says so, and the server is started again", bad.seen.errors.length === 1 && /nothing was wiped/.test(bad.seen.errors[0]) && bad.seen.starts === 1 && bad.seen.cleared === 0);

    const d3 = fresh("w-cancel");
    const p3 = program({ data: d3, answer: 1 });
    const r3 = await p3.backUpAndWipe();
    ok("Cancel: nothing is copied or wiped", !r3.ok && p3.seen.wiped === 0 && !fs.existsSync(path.join(d3, "backups")) && fs.existsSync(path.join(d3, "state")));
    ok("no Touch ID and no who-is-signed-in check in it", !/menuActionMayRun|TouchId/.test(fnSrc("backUpAndWipe")));
  }

  console.log("\n=== Wiring ===");
  {
    const main = fs.readFileSync(__dirname + "/desktop/main.js", "utf8"), preload = fs.readFileSync(__dirname + "/desktop/preload.js", "utf8"), admin = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
    for (const ch of ["odd:auto-sign-in", "odd:auto-sign-in-status", "odd:set-auto-sign-in", "odd:clear-auto-sign-in", "odd:backup-and-wipe"]) {
      const i = main.indexOf('ipcMain.handle("' + ch + '"');
      ok(ch + ": only for the program's own page", i >= 0 && /isOurs\(e\.senderFrame/.test(main.slice(i, i + 300)) && preload.includes('ipcRenderer.invoke("' + ch + '"'));
    }
    const auto = main.slice(main.indexOf('ipcMain.handle("odd:auto-sign-in"'), main.indexOf('ipcMain.handle("odd:auto-sign-in-status"'));
    ok("the page gets the signed-in user, never the password", !/password/i.test(auto.slice(auto.indexOf("return { status"), auto.indexOf("\n", auto.indexOf("return { status")))) && /session: "cookie"/.test(auto));
    const set = main.slice(main.indexOf('ipcMain.handle("odd:set-auto-sign-in"'), main.indexOf('ipcMain.handle("odd:clear-auto-sign-in"'));
    ok("turning it on checks the password by signing in, and only for an admin", /signInWith_\(email, password\)/.test(set) && /role !== "admin"/.test(set) && set.indexOf("signInWith_(") < set.indexOf("setAutoSignIn("));
    ok("the sign-in prompt offers Start fresh on the desktop", /admin-pass-wipe/.test(admin) && /Start fresh \(back up and wipe\)…<\/button>/.test(admin) && /oddDesktop\.backupAndWipe\(\)/.test(admin));
    ok("the first setup offers No login required", /id="acctNoLogin"/.test(admin) && /adminRandomPassword_\(\)/.test(admin) && /oddDesktop\.setAutoSignIn\(\{ email, password: next \}\)/.test(admin));
    ok("Global settings can turn it on and off", /drawDesktopSignInBox_\(\);/.test(admin) && /oddDesktop\.clearAutoSignIn\(next\)/.test(admin));
    const login = admin.slice(admin.indexOf("async function adminLoginOnce_"), admin.indexOf("async function fetchOrders"));
    ok("…and counts as a sign-in, so a new install goes on to the setup questions", /_adminJustSignedIn = true;[^\n]*\n\s*rememberAdminEmail_\(\(auto\.user/.test(login));
    ok("opening signs in by itself before the prompt", login.indexOf("oddDesktop.autoSignIn()") > 0 && login.indexOf("oddDesktop.autoSignIn()") < login.indexOf("promptAdminPassphrase(signInHelp)"));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => { console.log("crashed: false"); console.error(e); process.exit(1); });
