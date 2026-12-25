const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const Module = require("module");
const { ok } = require("./testlib/check");
const update = require("./desktop/update.js");
const { createUpdater, readCheckAtStart, writeCheckAtStart, BLOCKED_HINT } = require("./desktop/updater.js");

// The desktop program's update button: a newer release on GitHub is downloaded, checked, put where this copy is and
// started (desktop/update.js), asked for from the admin page or Help → Check for updates… (desktop/updater.js).
// The real Windows and Mac swap is tried by the Desktop builds workflow (testlib/try-desktop-update.js).

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-update-"));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const throws = async (fn) => { try { await fn(); } catch (e) { return String(e.message || e); } return ""; };
const bytes = Buffer.from("the new release's zip".repeat(500));
const sha = crypto.createHash("sha256").update(bytes).digest("hex");
const URL_ = update.DOWNLOAD_PREFIX + "desktop-v2026.12.09.01/OpenDecoDesk-macOS-AppleSilicon.zip";
const info = { version: "2026.12.09.01", name: "OpenDecoDesk-macOS-AppleSilicon.zip", url: URL_, size: bytes.length, sha256: sha };
const asset = (over = {}) => ({ name: info.name, browser_download_url: URL_, size: bytes.length, digest: "sha256:" + sha, ...over });
const release = (over = {}) => ({ tag_name: "desktop-v2026.12.09.01", assets: [asset()], ...over });
const github = (rel) => async (url) => url === update.LATEST_URL ? new Response(JSON.stringify(rel)) : new Response(bytes);
const mac = { platform: "darwin", arch: "arm64" };
const unpackMac = async (archive, into) => write(path.join(into, update.MAC_APP, "Contents", "new.txt"), "new");
function macCopy(name) {
  const target = path.join(tmp, name, "Applications", update.MAC_APP);
  write(path.join(target, "Contents", "MacOS", "OpenDecoDesk"), "old");
  return { target, exe: path.join(target, "Contents", "MacOS", "OpenDecoDesk"), downloads: path.join(tmp, name, "Downloads") };
}

(async () => {
  console.log("=== Is there a newer release? ===");
  const ask = (rel, current = "2026.12.01.01", where = mac) => update.check(current, { fetch: github(rel), ...where });
  const found = await ask(release());
  ok("a newer release with this computer's download: offered, with its size and SHA-256", found && found.version === "2026.12.09.01" && found.size === bytes.length && found.sha256 === sha && found.url === URL_);
  ok("the same version, or an older one: nothing", (await ask(release(), "2026.12.09.01")) === null && (await ask(release(), "2026.12.10.01")) === null);
  ok("…a second release the same day counts as newer", !!(await ask(release(), "2026.12.08.99")));
  ok("a copy run from the source (dev) never asks", (await update.check("dev", { fetch: async () => { throw new Error("asked"); }, ...mac })) === null);
  ok("each computer has its own download, and one with none is offered nothing", update.assetName("win32", "x64") === "OpenDecoDesk-Windows.zip" &&
    update.assetName("darwin", "x64") === "OpenDecoDesk-macOS-Intel.zip" && update.assetName("linux", "x64") === null);
  const bad = [asset({ digest: "" }), asset({ browser_download_url: "https://example.com/x.zip" }), asset({ size: 0 }), asset({ size: 1e12 }), asset({ name: "other.zip" })];
  let offered = 0;
  for (const a of bad) if (await ask(release({ assets: [a] }))) offered++;
  ok("a download with no SHA-256, from elsewhere, of a silly size or another name is not offered", offered === 0);
  ok("a tag that isn't a desktop release is not offered", (await ask(release({ tag_name: "v2027.01.01.01" }))) === null && (await ask(release({ tag_name: "desktop-v9" }))) === null);
  ok("GitHub refusing, or nonsense, throws", /403/.test(await throws(() => update.check("2026.12.01.01", { fetch: async () => new Response("", { status: 403 }), ...mac }))) &&
    /isn't a release/.test(await throws(() => ask(null))));
  const names = [...read(".github/workflows/desktop.yml").matchAll(/release\/(OpenDecoDesk-[A-Za-z-]+\.zip)/g)].map((m) => m[1]);
  ok("the names it looks for are the ones the release workflow publishes", Object.values(update.ASSETS).every((n) => names.includes(n)));

  console.log("=== The download is checked ===");
  const file = path.join(tmp, "dl.zip"), said = [];
  await update.download(info, file, { fetch: github(release()), progress: (t) => said.push(t) });
  ok("the right file is saved, with progress", fs.readFileSync(file).equals(bytes) && /100%/.test(said[said.length - 1]));
  const wrong = [{ ...info, sha256: "0".repeat(64) }, { ...info, size: info.size + 1 }, { ...info, size: info.size - 1 }];
  let refused = 0;
  for (const w of wrong) if (/didn't match/.test(await throws(() => update.download(w, file, { fetch: github(release()) }))) && !fs.existsSync(file)) refused++;
  ok("changed, cut short or too long: refused, and nothing is left", refused === 3);
  ok("GitHub refusing the file: refused", /Couldn't download/.test(await throws(() => update.download(info, file, { fetch: async () => new Response("", { status: 404 }) }))));
  const stalls = async (url, o) => new Promise((r, reject) => o.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  ok("a download that stops arriving gives up", /aborted/.test(await throws(() => update.download(info, file, { fetch: stalls, stall: 20 }))));

  console.log("=== Taking this copy's place (Mac) ===");
  const a = macCopy("a");
  const ready = await update.prepare(info, { ...a, platform: "darwin", fetch: github(release()), unpack: unpackMac });
  ok("prepared beside the app, which isn't changed yet", ready.replace && ready.target === a.target && fs.existsSync(ready.fresh) && fs.existsSync(a.exe));
  ok("…not yet in place", update.isInPlace(ready, { platform: "darwin" }) === false);
  let opened = null;
  update.finish(ready, { platform: "darwin", args: ["--data-dir=/x"], run: (cmd, args) => { opened = [cmd, ...args]; } });
  ok("the new app takes its name and is opened, with the same data folder", fs.existsSync(path.join(a.target, "Contents", "new.txt")) && opened.join(" ") === "/usr/bin/open -n " + a.target + " --args --data-dir=/x");
  ok("…the old one is set aside", fs.existsSync(a.target + update.OLD_SUFFIX) && !fs.existsSync(ready.work));
  update.removeLeftovers({ exe: a.exe, platform: "darwin" });
  ok("…and removed at the next start", !fs.existsSync(a.target + update.OLD_SUFFIX) && fs.existsSync(a.target));
  const b = macCopy("b");
  const rb = await update.prepare(info, { ...b, platform: "darwin", fetch: github(release()), unpack: unpackMac });
  ok("installed but not startable: it says so, and is in place", /couldn't be started/.test(await throws(() => update.finish(rb, { platform: "darwin", run: () => { throw new Error("no"); } }))) && update.isInPlace(rb, { platform: "darwin" }));
  const c = macCopy("c");
  const rc = await update.prepare(info, { ...c, platform: "darwin", fetch: github(release()), unpack: unpackMac });
  fs.rmSync(rc.fresh, { recursive: true });
  ok("if the new one can't be moved in, the old one stays where it was", !!(await throws(() => update.finish(rc, { platform: "darwin", run: () => {} }))) && fs.existsSync(c.exe));
  const translocated = path.join(tmp, "d", "AppTranslocation", "1", update.MAC_APP);
  write(path.join(translocated, "Contents", "MacOS", "OpenDecoDesk"), "old");
  const rd = await update.prepare(info, { exe: path.join(translocated, "Contents", "MacOS", "OpenDecoDesk"), downloads: path.join(tmp, "d", "Downloads"), platform: "darwin", fetch: github(release()), unpack: unpackMac });
  ok("a copy that can't be replaced: the new one goes to Downloads and this one is left", rd.replace === false && rd.saved.endsWith("OpenDecoDesk 2026.12.09.01.app") && fs.existsSync(rd.saved) && fs.existsSync(translocated));
  const e = macCopy("e");
  ok("an update without the program in it is refused, leaving nothing behind", /doesn't hold the program/.test(await throws(() => update.prepare(info, { ...e, platform: "darwin", fetch: github(release()), unpack: async () => {} }))) &&
    fs.readdirSync(path.dirname(e.target)).join() === update.MAC_APP);
  ok("not an app bundle on a Mac: can't update itself", /isn't a Mac app/.test(await throws(() => update.runningCopy("/usr/local/bin/node", "darwin"))));
  update.removeLeftovers({ exe: "/usr/local/bin/node", platform: "darwin" });

  console.log("=== Windows ===");
  // runningCopy uses Windows' own path rules; the rest runs on this system's paths.
  ok("what is replaced is the folder holding OpenDecoDesk.exe", update.runningCopy("C:\\Shop\\OpenDecoDesk\\OpenDecoDesk.exe", "win32") === "C:\\Shop\\OpenDecoDesk");
  const win = path.join(tmp, "win", "OpenDecoDesk"), winExe = path.join(win, update.WINDOWS_EXE);
  for (const n of [update.WINDOWS_EXE, "ffmpeg.dll", "resources.pak", "icudtl.dat", "LICENSE.electron.txt", "LICENSES.chromium.html", "vk_swiftshader_icd.json", "resources/app.asar", "locales/en-US.pak", ".opendecodesk-update-x/old/a"]) write(path.join(win, n), "old");
  ok("a folder of the program's own files (and an earlier update's leftovers) is the program's", update.notTheProgram(win).length === 0);
  const unpackWin = async (archive, into) => { write(path.join(into, update.WINDOWS_EXE), "new"); write(path.join(into, "resources", "app.asar"), "new"); };
  const winDl = path.join(tmp, "win", "Downloads"), winOpts = { exe: winExe, downloads: winDl, platform: "win32", fetch: github(release()), unpack: unpackWin };
  const rw = await update.prepare(info, winOpts);
  ok("…so it is updated in place", rw.replace === true && fs.existsSync(path.join(rw.fresh, update.WINDOWS_EXE)) && fs.readFileSync(winExe, "utf8") === "old");
  fs.rmSync(rw.work, { recursive: true, force: true });
  write(path.join(win, "Budget 2026.xlsx"), "mine"); write(path.join(win, "Photos", "a.jpg"), "mine");
  ok("a folder shared with other things is not the program's: those are named", update.notTheProgram(win).sort().join() === "Budget 2026.xlsx,Photos");
  const rs = await update.prepare(info, winOpts);
  ok("…so the new version goes to Downloads and nothing in the folder is moved", rs.replace === false && rs.saved === path.join(winDl, "OpenDecoDesk 2026.12.09.01") && fs.existsSync(path.join(rs.saved, update.WINDOWS_EXE)) &&
    rs.others.length === 2 && fs.readFileSync(winExe, "utf8") === "old" && fs.readFileSync(path.join(win, "Budget 2026.xlsx"), "utf8") === "mine" && fs.readdirSync(win).filter((n) => n.startsWith(update.WORK_PREFIX)).join() === ".opendecodesk-update-x");
  fs.mkdirSync(path.join(win, ".wrangler", "state"), { recursive: true });
  ok("the local Worker's cache (.wrangler, made where the program starts) is the program's own", !update.notTheProgram(win).includes(".wrangler"));
  ok("a folder that can't be read names nothing (the write check decides)", update.notTheProgram(path.join(tmp, "nowhere")).length === 0);
  let spawned = null, let_go = false;
  const w = { replace: true, version: info.version, target: path.join(tmp, "w", "app"), work: path.join(tmp, "w", "app", ".opendecodesk-update-1"), fresh: path.join(tmp, "w", "app", ".opendecodesk-update-1", "new") };
  update.finish(w, { platform: "win32", pid: 4321, logFile: "log.txt", hint: "Antivirus? Pause it.", args: ["--data-dir=C:\\My \"Shop\""], spawn: (cmd, args, o) => { spawned = { cmd, args, o }; return { unref: () => { let_go = true; } }; } });
  const line = spawned.args[spawned.args.length - 1];
  const script = Buffer.from((/-EncodedCommand ([A-Za-z0-9+/=]+)"$/.exec(line) || [])[1] || "", "base64").toString("utf16le");
  ok("a PowerShell script is left running on its own, to move the files once the program has gone", /cmd\.exe$/.test(spawned.cmd) && /start "" \/min ".*powershell\.exe" /.test(line) && spawned.o.windowsVerbatimArguments && spawned.o.detached && let_go && script === update.WINDOWS_SWAP && /Wait-Process/.test(script));
  ok("…the paths are handed to it in the environment, never written into it", spawned.o.env.ODD_UPDATE_TARGET === w.target && spawned.o.env.ODD_UPDATE_FRESH === w.fresh && spawned.o.env.ODD_UPDATE_PID === "4321" &&
    spawned.o.env.ODD_UPDATE_ARGS === "\"--data-dir=C:\\My Shop\"" && !script.includes(w.target));
  ok("…it only moves what the new version brings, and puts the old files back if one fails", !/Remove-Item/.test(script) && /putting the old version back/.test(script));
  ok("…and its command line fits in what cmd allows", line.length < 8000);
  ok("…it marks that it started, and stops if the program has given up on it", /ODD_UPDATE_STARTED/.test(script) && script.indexOf("ODD_UPDATE_STARTED") < script.indexOf("Wait-Process") &&
    /Test-Path -LiteralPath \$env:ODD_UPDATE_CANCEL\) \{ Say 'cancelled[^']*'; exit \}/.test(script) && spawned.o.env.ODD_UPDATE_STARTED.startsWith(w.work) && spawned.o.env.ODD_UPDATE_CANCEL.startsWith(w.work));
  fs.mkdirSync(w.work, { recursive: true });
  const noWait = { platform: "win32", seconds: 1, wait: async () => {} };
  ok("the program goes on once the mark is there", (fs.writeFileSync(spawned.o.env.ODD_UPDATE_STARTED, "started"), await update.helperStarted(w, noWait)) === true && !fs.existsSync(spawned.o.env.ODD_UPDATE_CANCEL));
  fs.rmSync(spawned.o.env.ODD_UPDATE_STARTED);
  ok("…without it, it gives up and leaves the cancel mark", (await update.helperStarted(w, noWait)) === false && fs.existsSync(spawned.o.env.ODD_UPDATE_CANCEL));
  ok("…and on a Mac there is nothing to wait for", (await update.helperStarted(w, { platform: "darwin" })) === true);
  ok("…if it fails, a message says so after the old version starts, with what may have blocked it", /if \(\$failed\)/.test(script) && /WScript\.Shell\)\.Popup/.test(script) &&
    script.indexOf("Popup") > script.indexOf("Start-Process @start") && spawned.o.env.ODD_UPDATE_VERSION === info.version && spawned.o.env.ODD_UPDATE_HINT === "Antivirus? Pause it." && !script.includes("Antivirus"));
  const calls = [];
  await update.unzip("a.zip", path.join(tmp, "u1"), "win32", (cmd, args, o, cb) => { calls.push([cmd, ...args]); cb(null); });
  await update.unzip("a.zip", path.join(tmp, "u2"), "darwin", (cmd, args, o, cb) => { calls.push([cmd, ...args]); cb(null); });
  ok("unpacked with Windows' own tar, and ditto on a Mac", /tar\.exe$/.test(calls[0][0]) && calls[1][0] === "/usr/bin/ditto");
  ok("…and a failure to unpack is said", /Couldn't unpack the update: broken/.test(await throws(() => update.unzip("a.zip", path.join(tmp, "u3"), "darwin", (c_, a_, o, cb) => cb(new Error("x"), "", "broken")))));
  console.log("=== The program's side (updater.js) ===");
  function program(over = {}) {
    const log = [], boxes = [], sent = [], events = [];
    const answers = over.answers || [];
    const fake = {
      releaseVersion: update.releaseVersion, assetName: update.assetName, removeLeftovers: () => events.push("tidied"),
      check: over.check || (async () => ({ ...info })),
      prepare: over.prepare || (async (i, o) => { o.progress("Downloading…"); return { replace: true, version: i.version }; }),
      finish: over.finish || (() => events.push("finished")), isInPlace: () => !!over.inPlace,
      helperStarted: async () => over.helper !== false,
    };
    const p = createUpdater({
      version: over.version || "2026.12.01.01", packaged: over.packaged !== false, platform: "darwin", arch: "arm64", exe: "/x", downloads: "/d", update: fake,
      dialog: { showMessageBox: async (w_, o) => { boxes.push(o); return { response: answers.length ? answers.shift() : 0 }; } },
      shell: { showItemInFolder: (f) => events.push("shown " + f) },
      getWindow: () => over.noWindow ? null : { isDestroyed: () => false, webContents: { send: (ch, t) => sent.push(ch + " " + t) } },
      mayRun: async () => over.mayRun !== false, stopServer: async () => { events.push("stopped"); return over.idle !== false; }, startAgain: async () => events.push("started again"),
      quit: () => events.push("quit"), releaseLock: () => events.push("lock released"), log: (m) => log.push(m), settingsFile: over.settingsFile || "",
    });
    return { p, log, boxes, sent, events };
  }
  let t = program();
  t.p.begin();
  ok("at start it tidies up and asks; the page is told the newer version", (await t.p.status()).version === info.version && t.events.join() === "tidied");
  let r = await t.p.install();
  ok("the button: confirm, download, stop the server, put it in place, close", r.ok && t.events.join() === "tidied,stopped,lock released,finished,quit" && /Update to version 2026\.12\.09\.01\?/.test(t.boxes[0].message) && t.sent.includes("odd:update-progress Downloading…"));
  t = program({ answers: [1] });
  ok("Cancel changes nothing", (await t.p.install()).ok === false && t.events.length === 0);
  t = program({ mayRun: false });
  ok("not allowed (logins on and no Admin signed in): nothing happens", (await t.p.install()).ok === false && t.boxes.length === 0 && t.events.length === 0);
  t = program({ prepare: async () => { throw new Error("The download didn't match"); } });
  ok("a bad download: said, and the program carries on", (await t.p.install()).ok === false && t.events.length === 0 && /didn't match/.test(t.boxes[1].detail));
  ok("…keeps protection on and offers a manual download", t.boxes[1].detail.endsWith(BLOCKED_HINT) &&
    /Keep antivirus protection on/.test(BLOCKED_HINT) && /Releases page/.test(BLOCKED_HINT) && /confirm the file is safe/.test(BLOCKED_HINT) && !/pause|disable|turn off|IT support/i.test(BLOCKED_HINT));
  t = program({ idle: false });
  ok("busy (a backup running): not now", (await t.p.install()).ok === false && !t.events.includes("quit") && /busy/.test(t.boxes[1].detail));
  t = program({ finish: () => { throw new Error("denied"); } });
  t = program({ finish: (ready, o) => { t.events.push("hint " + (o.hint === BLOCKED_HINT)); } });
  await t.p.install();
  ok("the Windows script is given the same words, for when it can't move the files", t.events.includes("hint true"));
  t = program({ finish: () => { throw new Error("denied"); } });
  ok("it can't be put in place: the server starts again", (await t.p.install()).ok === false && t.events.join() === "stopped,lock released,started again" && t.boxes[1].detail.endsWith(BLOCKED_HINT));
  t = program({ helper: false });
  ok("Windows doesn't let the helper start: the server starts again, it stays open and says why", (await t.p.install()).ok === false && t.events.join() === "stopped,lock released,finished,started again" &&
    /PowerShell/.test(t.boxes[1].detail) && t.boxes[1].detail.endsWith(BLOCKED_HINT));
  t = program({ finish: () => { throw new Error("couldn't be started"); }, inPlace: true });
  ok("in place but not startable: said, then closed", (await t.p.install()).ok === true && t.events.includes("quit") && !t.events.includes("started again"));
  t = program({ prepare: async () => ({ replace: false, saved: "/d/new.app" }), noWindow: true });
  ok("saved to Downloads: shown, and this copy stays open", (r = await t.p.install()).ok === true && r.saved === true && t.events.join() === "shown /d/new.app" && /can't change/.test(t.boxes[1].detail));
  t = program({ prepare: async () => ({ replace: false, saved: "/d/OpenDecoDesk 2", others: ["Budget.xlsx", "Photos", "a.txt", "b.txt"] }) });
  ok("…a shared folder: says what else is in it, and to give the program a folder of its own", (await t.p.install()).ok === true && /Budget\.xlsx, Photos, a\.txt, …/.test(t.boxes[1].detail) && /folder of its own/.test(t.boxes[1].detail) && t.log.some((l) => /also holds Budget\.xlsx, Photos, a\.txt, b\.txt/.test(l)));
  let release_;
  t = program({ prepare: () => new Promise((res) => { release_ = res; }) });
  const first = t.p.install();
  await new Promise((res) => setTimeout(res, 20));
  ok("a second press while it downloads does nothing", (await t.p.install()).ok === false);
  release_({ replace: true, version: info.version });
  await first;
  t = program({ check: async () => null });
  ok("nothing newer: no button, and nothing to install", (await t.p.begin()) === null && (await t.p.status()) === null && (await t.p.install()).ok === false);
  await t.p.checkFromMenu();
  ok("Help → Check for updates… says it is the latest", /latest version/.test(t.boxes[0].message));
  t = program({ check: async () => { throw new Error("offline"); } });
  ok("offline at start: no button, only a line in the log", (await t.p.begin()) === null && t.boxes.length === 0 && t.log.some((l) => /offline/.test(l)));
  await t.p.checkFromMenu();
  ok("…and from the menu it says it couldn't check", /Couldn't check/.test(t.boxes[0].message));
  t = program();
  await t.p.checkFromMenu();
  ok("from the menu, a newer one goes straight on to installing", t.events.includes("quit"));
  t = program({ version: "dev", check: async () => { throw new Error("asked"); } });
  await t.p.begin();
  await t.p.checkFromMenu();
  ok("a copy run from the source never asks, and says why from the menu", /can't update itself/.test(t.boxes[0].message) && t.log.length === 0);

  const prefs = path.join(tmp, "updates.json");
  ok("the startup check is on when nothing was saved, or what was saved can't be read", readCheckAtStart(prefs) === true && (write(prefs, "{not json"), readCheckAtStart(prefs)) === true);
  let asked = 0;
  writeCheckAtStart(prefs, false);
  t = program({ settingsFile: prefs, check: async () => { asked++; return { ...info }; } });
  ok("turned off: at start it tidies up but doesn't ask", (await t.p.begin()) === null && asked === 0 && t.p.checksAtStart() === false && t.events.join() === "tidied" && t.log.some((l) => /turned off/.test(l)));
  await t.p.setCheckAtStart(true);
  ok("turned on again: remembered, and it asks now", readCheckAtStart(prefs) === true && asked === 1 && (await t.p.status()).version === info.version);
  await t.p.setCheckAtStart(false);
  ok("…turned off: remembered, and not asked again", readCheckAtStart(prefs) === false && asked === 1);
  await t.p.checkFromMenu();
  ok("…Help → Check for updates… still asks when told to", t.events.includes("quit"));

  console.log("=== The page's button ===");
  const calls_ = [];
  let exposed = null, progressTo = null;
  const load = Module._load;
  Module._load = function (name, ...rest) {
    if (name !== "electron") return load.call(this, name, ...rest);
    return { contextBridge: { exposeInMainWorld: (k, v) => { exposed = v; } }, ipcRenderer: { invoke: (ch) => { calls_.push(ch); return ch; }, on: (ch, fn) => { progressTo = fn; } } };
  };
  require("./desktop/preload.js");
  Module._load = load;
  const heard = [];
  exposed.updateStatus(); exposed.installUpdate(); exposed.onUpdateProgress((x) => heard.push(x)); progressTo({}, "Downloading… 5%");
  ok("the page gets the two calls and the progress, nothing else about updating", calls_.join() === "odd:update-status,odd:install-update" && heard.join() === "Downloading… 5%");
  const { JSDOM } = require("jsdom");
  const admin = read("public/admin.js");
  const from = admin.indexOf("let _desktopUpdateListening"), to = admin.indexOf("function renderDesktopOff_");
  const dom = new JSDOM('<div id="adminNav"></div><div id="app"></div>');
  let answer = { ok: false }, say = null, pressed = 0;
  dom.window.oddDesktop = { updateStatus: async () => ({ version: "2026.12.09.01" }), installUpdate: async () => { pressed++; say("Downloading… 40%"); heard.push(dom.window.document.getElementById("desktopUpdateNow").textContent); return answer; }, onUpdateProgress: (fn) => { say = fn; } };
  const make = new Function("window", "document", "adminDesktop_", "escapeHtml", admin.slice(from, to) + "\nreturn adminDesktopUpdateButton_;");
  const show = make(dom.window, dom.window.document, () => true, (s) => String(s));
  await show(); await show();
  const buttons = dom.window.document.querySelectorAll("#desktopUpdateNow");
  ok("a newer release puts one button under the menu", buttons.length === 1 && buttons[0].textContent === "Click Here to Update to 2026.12.09.01");
  await buttons[0].onclick();
  ok("pressing it shows the progress on it", pressed === 1 && heard[heard.length - 1] === "Downloading… 40%");
  ok("…and when nothing was changed it can be pressed again", buttons[0].disabled === false && /Click Here/.test(buttons[0].textContent));
  answer = { ok: true };
  await buttons[0].onclick();
  ok("…while the program closes for the new version it stays off", buttons[0].disabled === true);
  answer = { ok: true, saved: true }; buttons[0].disabled = false;
  await buttons[0].onclick();
  ok("…saved to Downloads instead: the button says so and stays off", buttons[0].disabled === true && buttons[0].textContent === "Version 2026.12.09.01 is in your Downloads folder");
  const quiet = new JSDOM('<div id="adminNav"></div>');
  quiet.window.oddDesktop = { updateStatus: async () => null };
  await make(quiet.window, quiet.window.document, () => true, String)();
  ok("no newer release: no button", !quiet.window.document.getElementById("desktopUpdateNow"));

  console.log("=== In the program ===");
  const main = read("desktop/main.js"), files = JSON.parse(read("desktop/package.json")).build.files;
  ok("the installed program carries the updater", files.includes("update.js") && files.includes("updater.js"));
  ok("it asks as it opens, from Help too, and installing takes the same Admin as a backup", /updater\.begin\(\)/.test(main) && /Check for updates…/.test(main) && /mayRun: menuActionMayRun/.test(main));
  ok("a failed install takes the single-instance lock back before starting again, or closes if another copy has it", /startAgain: async \(\) => \{[\s\S]{0,400}requestSingleInstanceLock\(\)\) \{[^}]*app\.quit\(\); return; \}[\s\S]{0,80}await start\(\)/.test(main));
  ok("the Help menu has the startup check as a tick, kept in the data folder", /label: "Check for updates when OpenDecoDesk opens", type: "checkbox", checked: updater\.checksAtStart\(\)/.test(main) && /settingsFile: path\.join\(dataDir, "updates\.json"\)/.test(main));
  ok("only the program's own page may ask", /odd:update-status", async \(e\) => \(isOurs\(/.test(main) && /odd:install-update", async \(e\) => \(isOurs\(/.test(main));
  ok("the build tries a real update on Windows and on a Mac", (read(".github/workflows/desktop.yml").match(/try_update: true/g) || []).length === 2);

  fs.rmSync(tmp, { recursive: true, force: true });
})();
