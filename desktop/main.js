// The desktop program: one window on the server in server.js, and a menu for what a cloud install
// does elsewhere (backups, restoring one, getting back in when locked out).
//
//   cd desktop && npm install && npm start
//
// The data folder is the system's per-user app data folder (on a Mac ~/Library/Application
// Support/OpenDecoDesk, on Windows %APPDATA%\OpenDecoDesk) — never next to the program, which
// can be read-only or moved. `--data-dir=<folder>` uses another one.

const { app, BrowserWindow, Menu, dialog, shell, ipcMain, safeStorage, session, net } = require("electron");
const fs = require("fs");
// A downloaded program refuses Chromium's remote-debugging switches: with them, anything else on this computer could
// drive the window (and the signed-in session) over a local port. Electron has no fuse for these, so the check is
// here, before a window or the server exists. `--inspect` and friends are switched off by the build's fuses
// (package.json → build.electronFuses). Run from the source (npm start) both still work, for development.
const DEBUG_SWITCHES = ["remote-debugging-port", "remote-debugging-pipe", "remote-debugging-address", "remote-allow-origins"];
if (app.isPackaged && DEBUG_SWITCHES.some((s) => app.commandLine.hasSwitch(s))) {
  console.error("OpenDecoDesk: remote-debugging switches aren't allowed in the installed program.");
  app.exit(1);
}
const path = require("path");
const { menuGateDecision } = require("./menu-gate.js");
const { startServer, copyState, restoreState, resetSignIn, noteRestored, setShippoKey, setSupplierConnections, setSmtp, setEmailOn, savedSmtpPassword, recordBackup, setAutoSignIn, autoSignIn, wipeData, WIPE_BACKUP_PREFIX, stamp, IMAGES_HOST, desktopCsp } = require("./server.js");
const { Mailer, cleanSmtpSettings, cleanPdf } = require("./mailer.js");
const { createLog } = require("./log.js");
const { displayVersion } = require("./version.js");
const { networkFolder, networkFolderMessage } = require("./network-folder.js");
const { createUpdater } = require("./updater.js");

const SOURCE_URL = "https://github.com/opendecodesk/opendecodesk";
// The release's date and build number (version.js), or "dev" when run from the source.
const VERSION = displayVersion(app.getVersion());
// The About window (OpenDecoDesk → About on a Mac) shows the same, "Version 2026.11.01.01", not
// package.json's 2026.11.101; the empty build number keeps a second number out of it.
app.setAboutPanelOptions({ applicationName: "OpenDecoDesk", applicationVersion: VERSION, version: "" });
const argData = process.argv.find(a => a.startsWith("--data-dir="));
const dataDir = argData ? path.resolve(argData.slice("--data-dir=".length)) : path.join(app.getPath("appData"), "OpenDecoDesk");
app.setPath("userData", path.join(dataDir, "electron"));   // the window's own storage, kept with the data

let server = null, win = null, busy = false;

// Everything the program and the Worker print goes to logs/opendecodesk.log too (desktop/log.js;
// Help → Open the log), and anything that would otherwise vanish — an error nobody caught — is kept.
const logFile = createLog(dataDir);
const log = (m) => { console.log(m); logFile.write(m, "program"); };
// (Catching it would otherwise hide Electron's own error box, so it's still shown.)
process.on("uncaughtException", (e) => {
  logFile.write("Uncaught: " + ((e && e.stack) || e), "program");
  try { dialog.showErrorBox("OpenDecoDesk", String((e && e.message) || e) + "\n\nThe log is in " + logFile.file); } catch (_) {}
});
process.on("unhandledRejection", (e) => logFile.write("Unhandled: " + ((e && e.stack) || e), "program"));
// Run from a shared or network folder (in Parallels, often the Mac's own Downloads), Windows won't
// start the program's helper processes and it would close with nothing on screen
// (network-folder.js): it says so instead, before anything else starts.
const misplaced = process.platform === "win32" && app.isPackaged ? networkFolder(path.dirname(process.execPath)) : null;
if (misplaced) {
  log("Can't run from a shared or network folder: " + misplaced);
  dialog.showErrorBox("OpenDecoDesk can't run from this folder", networkFolderMessage(misplaced, app.getPath("home")));
  app.exit(1);
}
// A helper process Windows wouldn't start for another reason (antivirus, say) still closes the
// program; the log at least says which.
app.on("child-process-gone", (e, d) => {
  if (d.reason === "launch-failed") log("Windows wouldn't start the program's " + d.type + " process (error " + d.exitCode + "); it is in " + path.dirname(process.execPath));
});
// Two copies of the program on one database would each think they own it: the second one just
// brings the first one's window forward (and writes nothing to the log).
const primary = !misplaced && app.requestSingleInstanceLock();
if (primary) log("OpenDecoDesk " + VERSION + " starting (Electron " + process.versions.electron + ", " + process.platform + " " + process.arch + "), data in " + dataDir);

if (!primary) app.quit();
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

// The secrets in desktop.json are encrypted with the operating system's keychain when it has one.
const crypt = () => safeStorage.isEncryptionAvailable() ? {
  protect: (s) => safeStorage.encryptString(s).toString("base64"),
  unprotect: (s) => safeStorage.decryptString(Buffer.from(s, "base64")),
} : {};

// A page made into a PDF (the invoice: email.js invoiceDocument) with Chromium's own printing. The
// page is drawn in a hidden window of its own, on a session of its own kept in memory, with
// JavaScript off and every request but the page itself refused: it can't run anything or reach
// anything, on this computer or off it. Returns the PDF as a Buffer.
let pdfSession = null;
async function renderPdf(html, pageSize) {
  if (!pdfSession) {
    pdfSession = session.fromPartition("odd-pdf");
    pdfSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !details.url.startsWith("data:text/html") }));
    pdfSession.setPermissionRequestHandler((wc, permission, cb) => cb(false));
  }
  const page = new BrowserWindow({ show: false, webPreferences: { partition: "odd-pdf", javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await page.loadURL("data:text/html;charset=utf-8;base64," + Buffer.from(String(html)).toString("base64"));
    return await page.webContents.printToPDF({ pageSize: pageSize === "A4" ? "A4" : "Letter", printBackground: true, margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 } });
  } finally { page.destroy(); }
}

async function start() {
  server = await startServer({ dataDir, port: 47830, ...crypt(), log, onOutput: (t) => logFile.write(t, "worker"), renderPdf });
  log("Server ready on " + server.url + (server.migrations.isNew ? " (new database)" : server.migrations.applied.length ? " (database updated: " + server.migrations.applied.join(", ") + ")" : ""));
  return server;
}
async function stop() {
  if (server) { const s = server; server = null; await s.stop(); }
}
const isOurs = (u) => { try { const x = new URL(u); return x.hostname === "localhost" && server && Number(x.port) === server.port; } catch (e) { return false; } };

// A window shows this program's own pages only: links to anywhere else open in the person's browser. The same for
// every window it opens (printing, a receipt or a design file), and any window one of those opens.
function guardNavigation(contents) {
  // Links to anywhere else open in the person's browser, not in this window.
  contents.setWindowOpenHandler(({ url }) => {
    // Printing labels and packing slips opens an empty window the page writes into; a receipt or
    // design file opens from this server.
    if (isOurs(url) || url === "" || url === "about:blank") return { action: "allow" };
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (e, url) => {
    if (!isOurs(url)) { e.preventDefault(); if (/^https?:\/\//i.test(url)) shell.openExternal(url); }
  });
  contents.on("did-create-window", (child) => guardNavigation(child.webContents));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, title: "OpenDecoDesk " + VERSION,
    // Windows and Linux show this in the title bar and taskbar; a Mac uses the app's icon.icns.
    ...(process.platform === "darwin" ? {} : { icon: path.join(__dirname, "icons", "icon.png") }),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: !app.isPackaged },
  });
  guardNavigation(win.webContents);
  // The title bar keeps the program's name and version: the page's own title (the business, the
  // admin page open) would otherwise replace it.
  win.on("page-title-updated", (e) => e.preventDefault());
  win.loadURL(server.url);
}

function setUpSession() {
  const ses = session.defaultSession;
  // Pictures are stored as https://images.desktop.invalid/<key> (server.js): answered here from
  // the IMAGES bucket. Any other https address is fetched as normal (a picture linked from a
  // supplier's site, when there is a connection).
  ses.protocol.handle("https", async (req) => {
    const u = new URL(req.url);
    if (u.hostname !== IMAGES_HOST) return net.fetch(req, { bypassCustomProtocolHandlers: true });
    let key = u.pathname.replace(/^\/+/, "");
    try { key = decodeURIComponent(key); } catch (e) {}
    const img = server && key && !key.includes("..") ? await server.image(key).catch(() => null) : null;
    if (!img) return new Response("Not found", { status: 404 });
    return new Response(img.body, { headers: { "Content-Type": img.contentType, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
  });
  // public/_headers is written for the web: here the page's fonts are bundled, there is no
  // Cloudflare analytics or bot check, and no HTTPS to insist on.
  ses.webRequest.onHeadersReceived((details, cb) => {
    if (!isOurs(details.url)) return cb({});
    const headers = { ...details.responseHeaders };
    for (const k of Object.keys(headers)) {
      const l = k.toLowerCase();
      if (l === "strict-transport-security") delete headers[k];
      else if (l === "content-security-policy") headers[k] = headers[k].map(desktopCsp);
    }
    cb({ responseHeaders: headers });
  });
  // The page asks for nothing on this computer (no camera, location, …).
  ses.setPermissionRequestHandler((wc, permission, cb) => cb(permission === "clipboard-sanitized-write"));
}

// Opens `url` in the window, reloading it when the window is already there: loading the same
// address again (…/#settings from …/#settings) would only move within the page.
function showPage(url) {
  if (win.webContents.getURL() === url) win.webContents.reload();
  else win.loadURL(url);
}

// Stops the server, does `work` while nothing is using the database, starts it again and reloads
// (at `hash`, an admin page such as "settings", when given) — or not, with { reload: false }, when
// the page carries on itself (Global settings → Save).
async function whileStopped(work, hash, { reload = true } = {}) {
  if (busy) return false;
  busy = true;
  try {
    await stop();
    try { await work(); }
    finally { await start(); if (win && reload) showPage(server.url + (hash ? "#" + hash : "")); }
    return true;
  } catch (e) {
    log("Failed: " + ((e && e.stack) || e));
    dialog.showErrorBox("OpenDecoDesk", String((e && e.message) || e));
    return false;
  } finally { busy = false; }
}

// Tracking checks (carrier shipping with a Shippo key; suppliers' shipment notices with supplier
// connections on) and the morning roll-up email (with email set up): there is no cron on this
// computer, so the Worker's scheduled handler (src/worker.js) runs a minute after the program opens
// and every two hours while it stays open. With none of them turned on it isn't called.
const TRACKING_EVERY_MS = 2 * 60 * 60 * 1000;
function startTrackingChecks() {
  const run = async () => {
    if (!server || busy || !(server.hasShippoKey() || server.suppliersOn() || server.emailSettings())) return;
    try { await server.runScheduled(); }
    catch (e) { log("Tracking check failed: " + ((e && e.stack) || e)); }
  };
  setTimeout(run, 60 * 1000);
  setInterval(run, TRACKING_EVERY_MS);
  // Email campaigns: every minute while email is set up (and the program is open), the queue sends its next few. A
  // campaign scheduled while the program was closed starts at the first run after it opens.
  setInterval(async () => {
    if (!server || busy || !server.emailSettings() || typeof server.runCampaigns !== "function") return;
    try { await server.runCampaigns(); }
    catch (e) { log("Email campaigns run failed: " + ((e && e.stack) || e)); }
  }, 60 * 1000);
}

// Only for an Admin signed in in the window, or with "No login required" on (menu-gate.js): File → Back up… and the
// admin's backup reminder (odd:back-up) both come here.
async function backUp() {
  if (!(await menuActionMayRun())) return;
  const r = await dialog.showOpenDialog(win, { title: "Back up to which folder?", buttonLabel: "Back up here", properties: ["openDirectory", "createDirectory"] });
  if (r.canceled || !r.filePaths[0]) return;
  const dest = path.join(r.filePaths[0], "OpenDecoDesk backup " + stamp());
  // "Backed up." only when the copy finished: copyState gives the folder back once every file is in
  // it, and throws (leaving nothing behind) when the copy stopped part-way. whileStopped shows the error.
  let made = null;
  const done = await whileStopped(async () => {
    try { made = copyState(dataDir, dest); }
    catch (e) { made = null; throw new Error("The backup was not made.\n\n" + String((e && e.message) || e) + "\n\nYour data is unchanged. Check the folder you chose and try again."); }
    if (made) recordBackup(dataDir, crypt());
  });
  if (!done || !made) return;
  log("Backed up to " + made);
  dialog.showMessageBox(win, { message: "Backed up.", detail: "Everything — orders, books, stock, pictures and files — is in\n" + made + "\n\nKeep a copy somewhere other than this computer." });
}

// Back up, Restore, Reset sign-in and Open the data folder each reach past the program's roles (menu-gate.js): with
// "No login required" on they just go on; otherwise only with an Admin signed in in the window. Says why when not.
// True to go on.
async function menuActionMayRun() {
  let answer = null;
  const singleUser = !!autoSignIn(dataDir, crypt());
  if (!singleUser) {
    try { answer = await askWhoIsSignedIn(); }
    catch (err) { log("Couldn't check who is signed in: " + ((err && err.message) || err)); answer = { error: true }; }
  }
  const d = menuGateDecision(answer, { singleUser });
  if (!d.ok) {
    log("Refused from the menu: " + d.message);
    await dialog.showMessageBox(win, { type: "warning", message: d.message, detail: d.detail });
  }
  return d.ok;
}

async function restore() {
  if (!(await menuActionMayRun())) return;
  const r = await dialog.showOpenDialog(win, { title: "Restore which backup?", buttonLabel: "Restore", properties: ["openDirectory"] });
  if (r.canceled || !r.filePaths[0]) return;
  const ok = await dialog.showMessageBox(win, { type: "warning", buttons: ["Restore", "Cancel"], defaultId: 1, cancelId: 1,
    message: "Replace everything with this backup?",
    detail: "What is here now is not deleted: it is moved to the backups folder inside the data folder first.\n\nYou sign in with the password that was in use when the backup was made. If no Admin in the backup can sign in on this computer (a backup from another computer, or one made before Reset sign-in or Start fresh → Delete everything), the only way back in is Start fresh on the sign-in screen." });
  if (ok.response !== 0) return;
  await whileStopped(async () => {
    restoreState(dataDir, r.filePaths[0]);
    // Written in the restored database's audit log at the start just after this (server.js recordDesktopEvents), and
    // from now on the program never offers the first-run setup passphrase (server.js firstRunKey). No login required
    // ends here too: the restored data's own Admins sign in, so the menu gate asks for one again (menu-gate.js).
    noteRestored(dataDir, crypt());
  });
}

async function resetSignInMenu() {
  if (!(await menuActionMayRun())) return;
  const ok = await dialog.showMessageBox(win, { type: "warning", buttons: ["Reset sign-in", "Cancel"], defaultId: 1, cancelId: 1,
    message: "Locked out?",
    detail: "This clears every password and two-step sign-in. You then set up your account again (name, email, password); other users get a new password from you under Settings → Users.\n\nNo orders, books or settings are changed. The reset is written in the audit log." });
  if (ok.response !== 0) return;
  await whileStopped(async () => {
    resetSignIn(dataDir, crypt());
    await session.defaultSession.clearStorageData({ storages: ["cookies", "localstorage"] });
  });
}

// The data folder holds everything (the database, the backups): the same rule as Back up.
async function openDataFolder() {
  if (!(await menuActionMayRun())) return;
  shell.openPath(dataDir);
}

// The update button in the admin and Help → Check for updates… (updater.js): a newer release from GitHub, put in
// this copy's place. The same rule as Back up for who may install it.
const updater = createUpdater({
  version: VERSION, packaged: app.isPackaged, dialog, shell, log, logFile: logFile.file, settingsFile: path.join(dataDir, "updates.json"),
  getWindow: () => win, mayRun: menuActionMayRun,
  fetch: (url, options) => net.fetch(url, { ...options, bypassCustomProtocolHandlers: true }),
  downloads: app.getPath("downloads"), args: argData ? ["--data-dir=" + dataDir] : [],
  stopServer: async () => { if (busy) return false; busy = true; await stop(); return true; },
  // A failed install carries on as this copy: the single-instance lock was let go for the new one, so it is taken back
  // first. If another copy took it meanwhile, that one has the data folder now and this one closes.
  startAgain: async () => {
    try {
      if (!app.requestSingleInstanceLock()) { log("Another copy started during the update; this one closes."); app.quit(); return; }
      await start(); if (win) showPage(server.url);
    } finally { busy = false; }
  },
  releaseLock: () => app.releaseSingleInstanceLock(), quit: () => app.quit(),
});
ipcMain.handle("odd:update-status", async (e) => (isOurs(e.senderFrame && e.senderFrame.url) ? updater.status() : null));
ipcMain.handle("odd:install-update", async (e) => (isOurs(e.senderFrame && e.senderFrame.url) ? updater.install() : { ok: false }));

function buildMenu() {
  const mac = process.platform === "darwin";
  const template = [
    ...(mac ? [{ role: "appMenu" }] : []),
    { label: "File", submenu: [
      { label: "Back up…", click: backUp },
      { label: "Restore a backup…", click: restore },
      { type: "separator" },
      { label: "Open the data folder", click: openDataFolder },
      { type: "separator" },
      mac ? { role: "close" } : { role: "quit" },
    ] },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "reload" }, { role: "togglefullscreen" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      // The developer tools only when run from the source: in the installed program they would let anyone
      // at the computer call the program's own functions from the page.
      ...(app.isPackaged ? [] : [{ type: "separator" }, { role: "toggleDevTools" }])] },
    { role: "windowMenu" },
    { label: "Settings", submenu: [
      // Global settings has the Email and Carrier shipping (Shippo) sections near the top in the desktop version.
      { label: "Global settings, email and shipping…", click: () => { if (win && server) win.loadURL(server.url + "#settings"); } },
    ] },
    { role: "help", submenu: [
      { label: "Locked out? Reset sign-in…", click: resetSignInMenu },
      { label: "Open the log", click: () => shell.openPath(logFile.file) },
      { label: "Check for updates…", click: () => updater.checkFromMenu() },
      { label: "Check for updates when OpenDecoDesk opens", type: "checkbox", checked: updater.checksAtStart(), click: (item) => updater.setCheckAtStart(item.checked) },
      { type: "separator" },
      { label: "Source code and licence (AGPL-3.0)", click: () => shell.openExternal(SOURCE_URL) },
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Global settings → Features: what the program itself keeps for the page's Shipping, Email and
// Supplier connections panels — never a key or password, only whether one is saved.
ipcMain.handle("odd:has-shippo-key", async (e) => !!(isOurs(e.senderFrame && e.senderFrame.url) && server && server.hasShippoKey()));
ipcMain.handle("odd:suppliers-on", async (e) => !!(isOurs(e.senderFrame && e.senderFrame.url) && server && server.suppliersOn()));
ipcMain.handle("odd:email-settings", async (e) => (isOurs(e.senderFrame && e.senderFrame.url) && server ? server.emailSettings() : null));

// Whether whoever is signed in on the window may change Global settings (settings.global at edit, as
// the server asks of the page's own Save): asked of the server itself with the window's session
// cookie, so the program's settings follow the same roles as everything else.
const NOT_YOURS = { ok: false, message: "Your role can't change Global settings. Ask an admin." };
async function signedInMayEditSettings() {
  if (!server) return false;
  try {
    const answer = await askWhoIsSignedIn();
    if (!answer) return false;
    const level = answer.body && answer.body.permissions && answer.body.permissions["settings.global"];
    return answer.status === 200 && answer.body.status === "ok" && !answer.body.pending && (level === "edit" || level === "full");
  } catch (err) {
    log("Couldn't check who is signed in: " + ((err && err.message) || err));
    return false;
  }
}
// The server's answer to { action: "me" } for the window's session cookie ({ status, body }), or null when the
// window has none. Throws when the server can't be asked.
async function askWhoIsSignedIn() {
  if (!server) throw new Error("the server isn't running");
  // By domain, not URL: the session cookie is a Secure one, and the page's address is plain http on localhost.
  const cookies = await session.defaultSession.cookies.get({ domain: "localhost" });
  if (!cookies.length) return null;
  return await postToServer("/api/admin-users", { action: "me" }, cookies);
}
// A POST to the program's own server as the page would make it: to 127.0.0.1, where the server listens
// (server.js), under the page's own name and origin, with `cookies` (the window's) when given.
// { status, body, setCookie: [header…] }. Throws when the server can't be asked.
function postToServer(urlPath, payload, cookies) {
  const origin = new URL(server.url).origin, body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = require("http").request({ host: "127.0.0.1", port: server.port, path: urlPath, method: "POST", headers: {
      Host: "localhost:" + server.port, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Origin: origin,
      ...(cookies && cookies.length ? { Cookie: cookies.map(c => c.name + "=" + c.value).join("; ") } : {}) } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { text += d; if (text.length > 1e6) req.destroy(new Error("too long")); });
      res.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(text); } catch (err) { return reject(err); }
        const sc = res.headers["set-cookie"];
        resolve({ status: res.statusCode, body: parsed, setCookie: Array.isArray(sc) ? sc : sc ? [sc] : [] });
      });
    });
    req.on("error", reject);
    req.setTimeout(10000, () => req.destroy(new Error("timed out")));
    req.end(body);
  });
}

// ---- Open without a password on this computer (no login) -------------------------------------------------------
// The window is signed in as the admin who turned it on, through the normal sign-in (/api/admin-session) with the
// password kept in desktop.json (server.js setAutoSignIn) — the session cookie the server sets is put in the
// window's cookie store here, so neither the password nor the session token ever reaches the page. A sign-in that
// doesn't go through (the password changed, the account disabled, two-step sign-in turned on) just shows the
// normal sign-in screen, and is logged.
async function signInWith_(email, password) {
  const r = await postToServer("/api/admin-session", { email, key: password });
  if (r.status !== 200 || !r.body || r.body.status !== "ok") return { ok: false, status: r.status, body: r.body };
  for (const header of r.setCookie) {
    const m = /^([^=;\s]+)=([^;]*)/.exec(header);
    if (!m || !m[2]) continue;
    const age = /;\s*max-age=(\d+)/i.exec(header);
    await session.defaultSession.cookies.set({ url: server.url, name: m[1], value: m[2], path: "/", secure: true, httpOnly: true, sameSite: "strict",
      ...(age ? { expirationDate: Math.floor(Date.now() / 1000) + Number(age[1]) } : {}) });
  }
  return { ok: true, body: r.body };
}
ipcMain.handle("odd:auto-sign-in", async (e) => {
  if (!isOurs(e.senderFrame && e.senderFrame.url) || !server) return null;
  const creds = autoSignIn(dataDir, crypt());
  if (!creds) return null;
  try {
    const r = await signInWith_(creds.email, creds.password);
    if (!r.ok) { log("Opening without a password didn't sign in (" + r.status + " " + ((r.body && (r.body.status === "totp_required" ? "two-step sign-in is on" : r.body.message)) || "") + "): the sign-in screen shows instead."); return null; }
    log("Signed in without a password (no-login is on).");
    const b = r.body;
    return { status: "ok", session: "cookie", user: b.user || null, pending: b.pending || null, expires: b.expires || null, timeZone: b.timeZone || null };
  } catch (err) { log("Opening without a password failed: " + ((err && err.message) || err)); return null; }
});
ipcMain.handle("odd:auto-sign-in-status", async (e) => {
  if (!isOurs(e.senderFrame && e.senderFrame.url)) return null;
  const creds = autoSignIn(dataDir, crypt());
  return { on: !!creds, email: creds ? creds.email : "" };
});
// Turn it on: as an admin, with their email and password — checked by signing in with them (which also signs the
// window in as them). From Global settings (signed in: it must be that admin) or the first setup (just after the
// account was made, when the page has signed out). { ok, message }.
ipcMain.handle("odd:set-auto-sign-in", async (e, creds) => {
  if (!isOurs(e.senderFrame && e.senderFrame.url) || !server) return { ok: false, message: "Not allowed." };
  const email = String((creds && creds.email) || "").trim().toLowerCase(), password = String((creds && creds.password) || "");
  if (!email || !password) return { ok: false, message: "Enter your password." };
  let who = null;
  try { who = await askWhoIsSignedIn(); } catch (err) { who = null; }
  const me = who && who.status === 200 && who.body && who.body.user;
  if (me && String(me.email || "").toLowerCase() !== email) return { ok: false, message: "Only the admin signed in can turn this on for themselves." };
  let r;
  try { r = await signInWith_(email, password); } catch (err) { return { ok: false, message: "Couldn't reach the program's server." }; }
  if (!r.ok) return { ok: false, message: r.body && r.body.status === "totp_required" ? "Turn off two-step sign-in first: the program can't type the code for you." : "That password isn't right." };
  if (!r.body.user || r.body.user.role !== "admin") return { ok: false, message: "Only an admin can open the program without a password." };
  setAutoSignIn(dataDir, { email, password }, crypt());
  log("No-login turned on for " + email + ".");
  return { ok: true };
});
// Turn it off: signed in as the admin it opens as (or any admin), with a new password to sign in with from now on —
// set through the normal change of password with the kept one as the current password. { ok, message }.
ipcMain.handle("odd:clear-auto-sign-in", async (e, next) => {
  if (!isOurs(e.senderFrame && e.senderFrame.url) || !server) return { ok: false, message: "Not allowed." };
  const creds = autoSignIn(dataDir, crypt());
  if (!creds) return { ok: true };
  let who;
  try { who = await askWhoIsSignedIn(); } catch (err) { return { ok: false, message: "Couldn't check who is signed in." }; }
  const me = who && who.status === 200 && who.body && who.body.user;
  if (!me || me.role !== "admin") return { ok: false, message: "Only an admin can change this." };
  if (String(me.email || "").toLowerCase() === creds.email) {
    const pw = String(next || "");
    const cookies = await session.defaultSession.cookies.get({ domain: "localhost" });
    let r;
    try { r = await postToServer("/api/admin-password", { action: "change", current: creds.password, next: pw }, cookies); }
    catch (err) { return { ok: false, message: "Couldn't reach the program's server." }; }
    if (r.status !== 200 || !r.body || r.body.status !== "ok") return { ok: false, message: (r.body && r.body.message) || "The new password wasn't accepted." };
  }
  setAutoSignIn(dataDir, null, crypt());
  log("No-login turned off.");
  return { ok: true, signInAgain: String(me.email || "").toLowerCase() === creds.email };
});

// ---- Start fresh — the sign-in screen -----------------------------------------------------------------------------
// For anyone locked out of every Admin account, or starting again: the program is emptied and starts as new. Anyone at
// the computer may use it, signed in or not, in either mode: it hands nobody the old data, only a new, empty program
// (the old passwords still guard the backup). Cancel does nothing. Two ways, each its own button (server.js wipeData):
//   Back up and keep my passwords — the backup, then the data goes but the secrets the passwords are made with stay
//     in desktop.json (encrypted as before, never copied into the backup), so File → Restore a backup… of it on this
//     computer signs in with the old passwords. Nothing is wiped unless the backup was made.
//   Delete everything, no backup — no backup; the data, every copy and every secret go. Asked a second time, with a
//     box to tick, as it can't be undone.
const START_FRESH_KEEP = 0, START_FRESH_DELETE = 1, START_FRESH_CANCEL = 2;
async function backUpAndWipe() {
  const choice = await dialog.showMessageBox(win, { type: "warning", buttons: ["Back up and keep my passwords", "Delete everything, no backup", "Cancel"],
    defaultId: START_FRESH_CANCEL, cancelId: START_FRESH_CANCEL, noLink: true,
    message: "Start fresh?",
    detail: "Back up and keep my passwords: a complete backup is made — orders, books, stock, pictures and files — in the backups folder inside the program's data folder. Then the data, every user, the saved Shippo key and mailbox, and the other copies in the data folder are removed. The secrets your passwords are made with stay on this computer, so restoring that backup here (File → Restore a backup…) signs in with the passwords it had. Anyone who can use this computer account and has that backup can do the same, so keep it as safe as the computer.\n\nDelete everything, no backup: everything is removed — the data, every backup in the data folder, every user, password and saved secret. It can't be undone.\n\nEither way the program then starts as new, and you set up your account again." });
  if (choice.response === START_FRESH_KEEP) return startFreshKeepingPasswords_();
  if (choice.response === START_FRESH_DELETE) return startFreshDeletingEverything_();
  return { ok: false };
}
async function startFreshKeepingPasswords_() {
  const dest = path.join(dataDir, "backups", WIPE_BACKUP_PREFIX + stamp());
  let made = null;
  const done = await whileStopped(async () => {
    try { made = copyState(dataDir, dest); }
    catch (err) { made = null; throw new Error("The backup was not made, so nothing was wiped.\n\n" + String((err && err.message) || err) + "\n\nYour data is unchanged."); }
    wipeData(dataDir, { keepPasswords: true, ...crypt() });
    await session.defaultSession.clearStorageData({ storages: ["cookies", "localstorage"] });
  });
  if (!done) return { ok: false };
  log("Started fresh: backed up to " + (made || "(nothing to back up)") + " and wiped the data, keeping the passwords' secrets.");
  await dialog.showMessageBox(win, { message: "The program has started fresh.", detail: (made ? "The backup is in the program's data folder, at\n" + made + "\n\nFile → Restore a backup… of it on this computer signs in with the passwords it had, as long as you don't choose Delete everything or Reset sign-in first. Copy it somewhere other than this computer if you want to keep it.\n\n" : "There was nothing to back up yet.\n\n") + "Set up your account to begin." });
  return { ok: true };
}
async function startFreshDeletingEverything_() {
  const sure = await dialog.showMessageBox(win, { type: "warning", buttons: ["Delete everything", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
    message: "Delete everything, with no backup?",
    detail: "Every order, book, picture and file, every backup in the program's data folder, every user and password, and every saved secret are removed for good. A backup you saved elsewhere (File → Back up…) is not touched, but its passwords won't work here afterwards.",
    checkboxLabel: "I understand this can't be undone", checkboxChecked: false });
  if (sure.response !== 0 || !sure.checkboxChecked) return { ok: false };
  const done = await whileStopped(async () => {
    wipeData(dataDir);
    await session.defaultSession.clearStorageData({ storages: ["cookies", "localstorage"] });
  });
  if (!done) return { ok: false };
  log("Started fresh: deleted everything, with no backup.");
  await dialog.showMessageBox(win, { message: "Everything was deleted.", detail: "The program starts as new. Set up your account to begin." });
  return { ok: true };
}
ipcMain.handle("odd:backup-and-wipe", async (e) => (isOurs(e.senderFrame && e.senderFrame.url) ? backUpAndWipe() : { ok: false }));

// A mailbox's settings, tried before Global settings saves anything: signs in to the server, sends
// nothing, saves nothing. An empty password tries the saved one, and only on the server and username
// it was saved for. { ok, message }.
ipcMain.handle("odd:check-email", async (e, settings, password) => {
  if (!isOurs(e.senderFrame && e.senderFrame.url)) return { ok: false, message: "Not allowed." };
  if (!(await signedInMayEditSettings())) return NOT_YOURS;
  let clean, pass;
  try {
    clean = cleanSmtpSettings(settings);
    pass = String(password || "") || savedSmtpPassword(dataDir, crypt(), clean);
  } catch (err) { return { ok: false, message: err.message }; }
  if (!pass) return { ok: false, message: "Enter the mailbox's password (or app password)." };
  const tried = await new Mailer(clean, pass).verify();
  if (!tried.ok) log("Email settings not saved: " + tried.message);
  return tried;
});

// Global settings → Save: the program's part of it, all at once, with one restart of the server (the
// page then saves the rest, to the restarted server, and reloads itself):
//   shippoKey   a new key, null to remove it, or left out
//   email       { on, settings, password } — on with the mailbox (an empty password keeps the saved
//               one), or { on: false } to stop sending and keep the mailbox — or left out
//   suppliers   true / false, or left out
// The page has checked the mailbox first (odd:check-email). { ok, message }.
ipcMain.handle("odd:apply-settings", async (e, s) => {
  if (!isOurs(e.senderFrame && e.senderFrame.url)) return { ok: false, message: "Not allowed." };
  if (!(await signedInMayEditSettings())) return NOT_YOURS;
  s = s && typeof s === "object" ? s : {};
  let key;
  if (s.shippoKey !== undefined) {
    key = s.shippoKey == null ? null : String(s.shippoKey).trim();
    if (key !== null && (!key || key.length > 200 || /\s/.test(key))) return { ok: false, message: "That doesn't look like a Shippo API token." };
  }
  let mail = null;
  if (s.email && typeof s.email === "object") {
    if (s.email.on) {
      try {
        mail = { on: true, settings: cleanSmtpSettings(s.email.settings), password: String(s.email.password || "") };
        if (!mail.password && !savedSmtpPassword(dataDir, crypt(), mail.settings)) return { ok: false, message: "Enter the mailbox's password (or app password)." };
      } catch (err) { return { ok: false, message: err.message }; }
    } else mail = { on: false };
  }
  const suppliers = typeof s.suppliers === "boolean" ? s.suppliers : undefined;
  const ok = await whileStopped(async () => {
    if (key !== undefined) setShippoKey(dataDir, key, crypt());
    if (mail && mail.on) setSmtp(dataDir, mail.settings, mail.password, crypt());
    if (mail) setEmailOn(dataDir, mail.on, crypt());
    if (suppliers !== undefined) setSupplierConnections(dataDir, suppliers, crypt());
  }, null, { reload: false });
  if (ok) log("Settings applied:" + [key !== undefined ? (key ? " Shippo key saved" : " Shippo key removed") : "", mail ? (mail.on ? " email on (" + mail.settings.host + ")" : " email off") : "",
    suppliers !== undefined ? " supplier connections " + (suppliers ? "on" : "off") : ""].join(""));
  return { ok, message: ok ? "" : "The program's settings couldn't be saved." };
});

// A page made into a PDF and saved where the owner chooses. { ok, path } or { ok: false }.
//   Orders → Save invoice PDF…: the invoice page the admin got from the server (orders.js getInvoiceDocument).
//   Reports → Tax packet → Save PDF…: the packet the admin built (admin.js taxPacketHtml_).
// Either way the page is drawn by renderPdf: no JavaScript, no requests.
async function savePagePdf_(e, doc, title, notOne) {
  if (!isOurs(e.senderFrame && e.senderFrame.url)) return { ok: false, message: "Not allowed." };
  const d = cleanPdf(doc);
  if (!d) return { ok: false, message: notOne };
  const r = await dialog.showSaveDialog(win, { title, buttonLabel: "Save", defaultPath: path.join(app.getPath("documents"), d.filename), filters: [{ name: "PDF", extensions: ["pdf"] }] });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  try {
    fs.writeFileSync(r.filePath, await renderPdf(d.html, d.pageSize));
    log("Saved " + d.filename);
    return { ok: true, path: r.filePath };
  } catch (err) {
    log("Couldn't save " + d.filename + ": " + ((err && err.message) || err));
    return { ok: false, message: "Couldn't save the PDF: " + ((err && err.message) || err) };
  }
}
ipcMain.handle("odd:save-invoice-pdf", (e, doc) => savePagePdf_(e, doc, "Save the invoice", "That isn't an invoice."));
ipcMain.handle("odd:save-report-pdf", (e, doc) => savePagePdf_(e, doc, "Save the tax packet", "That isn't a report."));

// The backup reminder in the admin (admin.js adminDesktopBackupNudge_): when this data folder was first
// used and last backed up, and a button that opens File → Back up….
ipcMain.handle("odd:backup-status", async (e) => isOurs(e.senderFrame && e.senderFrame.url) && server ? server.backupStatus() : null);
ipcMain.handle("odd:back-up", async (e) => { if (isOurs(e.senderFrame && e.senderFrame.url)) await backUp(); });

ipcMain.handle("odd:first-run-key", async (e) => {
  // Only the program's own page may ask.
  if (!isOurs(e.senderFrame && e.senderFrame.url)) return null;
  return server ? server.firstRunKey() : null;
});
// The sign-in screen's note when a restored backup has no Admin who can sign in (server.js lockedOutAfterRestore):
// { startFresh: true } points to Start fresh; null otherwise.
ipcMain.handle("odd:sign-in-help", async (e) => {
  if (!isOurs(e.senderFrame && e.senderFrame.url) || !server) return null;
  try { return (await server.lockedOutAfterRestore()) ? { startFresh: true } : null; }
  catch (err) { log("Couldn't check for a usable Admin: " + ((err && err.message) || err)); return null; }
});

app.whenReady().then(async () => {
  if (misplaced) return;
  // Run from the source (npm start) on a Mac, the dock would show Electron's own icon.
  if (process.platform === "darwin" && !app.isPackaged) app.dock.setIcon(path.join(__dirname, "icons", "dock.png"));
  try { await start(); }
  catch (e) {
    let started = false;
    if (e && e.code === "SECRETS_UNREADABLE") {
      const r = await dialog.showMessageBox({ type: "warning", buttons: ["Reset sign-in and open", "Quit"], defaultId: 1, cancelId: 1,
        message: "OpenDecoDesk can't read its saved sign-in secret on this computer.",
        detail: "This happens when the data folder was copied from another computer, or the system's keychain isn't available.\n\nResetting sign-in keeps every order, book and setting; you set up your account (name, email, password) again.\n\nData folder: " + dataDir });
      if (r.response === 0) {
        try { resetSignIn(dataDir, crypt()); await start(); started = true; } catch (e2) { e = e2; }
      } else { app.exit(0); return; }
    }
    if (!started) {
      log("Couldn't start: " + ((e && e.stack) || e));
      dialog.showErrorBox("OpenDecoDesk couldn't start", String((e && e.message) || e) + "\n\nData folder: " + dataDir + "\nThe log is in " + logFile.file);
      app.exit(1);
      return;
    }
  }
  setUpSession();
  updater.begin();
  buildMenu();
  createWindow();
  startTrackingChecks();
});

app.on("window-all-closed", () => app.quit());
// The database is closed properly before the program ends.
let quitting = false;
app.on("before-quit", (e) => {
  if (quitting || !server) return;
  e.preventDefault();
  quitting = true;
  stop().catch(() => {}).finally(() => app.quit());
});
