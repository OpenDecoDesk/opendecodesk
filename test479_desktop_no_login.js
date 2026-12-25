const fs = require("fs");
const os = require("os");
const path = require("path");
const server = require("./desktop/server.js");

// The desktop program's "No login required", and the wiring of the sign-in screen's "Start fresh…".
//
// No login: the program keeps the admin's email and password (desktop.json, the password with the other secrets,
// encrypted) and signs the window in with them through the normal sign-in each time it opens; the password never goes
// to the Worker or the page. Reset sign-in ends it.
// Start fresh's two choices are test502's; who may use the menus is test358's and test500's.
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
    ok("the sign-in prompt offers Start fresh on the desktop", /admin-pass-wipe/.test(admin) && />Start fresh…<\/button>/.test(admin) && /oddDesktop\.backupAndWipe\(\)/.test(admin));
    ok("the first setup offers No login required", /id="acctNoLogin"/.test(admin) && /adminRandomPassword_\(\)/.test(admin) && /oddDesktop\.setAutoSignIn\(\{ email, password: next \}\)/.test(admin));
    const warnings = admin.split("\n").filter(line => line.includes("Anyone who can use this computer"));
    ok("setup and settings explain automatic return, two-step and storage", admin.split("${desktopNoLoginWarning_()}").length === 4 && warnings.length === 1 && warnings.every(line =>
      /Signing out signs you back in automatically/.test(line) && /Two-step sign-in is unavailable/.test(line) && /encrypt the drive and backups/.test(line)));
    ok("Global settings can turn it on and off", /drawDesktopSignInBox_\(\);/.test(admin) && /oddDesktop\.clearAutoSignIn\(next\)/.test(admin));
    const login = admin.slice(admin.indexOf("async function adminLoginOnce_"), admin.indexOf("async function fetchOrders"));
    ok("…and counts as a sign-in, so a new install goes on to the setup questions", /_adminJustSignedIn = true;[^\n]*\n\s*rememberAdminEmail_\(\(auto\.user/.test(login));
    ok("opening signs in by itself before the prompt", login.indexOf("oddDesktop.autoSignIn()") > 0 && login.indexOf("oddDesktop.autoSignIn()") < login.indexOf("promptAdminPassphrase(signInHelp)"));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => { console.log("crashed: false"); console.error(e); process.exit(1); });
