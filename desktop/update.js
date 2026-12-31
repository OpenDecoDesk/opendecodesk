// Updating the built program from the project's GitHub releases: is there a newer one, download it,
// put it where this copy is, start it. No Electron here (updater.js is the program's side of it).
//
// Only a release build does any of this (it has a date version, version.js; a run from the source
// says "dev"). The one thing asked of the network when the program opens is GitHub's "latest release"
// for this project. Nothing is downloaded until someone asks for the update, and a download is only
// used if its size and SHA-256 match what GitHub lists for it. The same rules as the other
// OpenDecoDesk desktop apps' updaters.
//
// The data folder is never touched: it is not where the program is. The new version copies the
// database before it updates it (server.js, backups/before-update-…).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const childProcess = require("child_process");
const { TAG_PREFIX, toSemver } = require("./version.js");

const REPO = "OpenDecoDesk/opendecodesk";
const LATEST_URL = "https://api.github.com/repos/" + REPO + "/releases/latest";
const DOWNLOAD_PREFIX = "https://github.com/" + REPO + "/releases/download/";
// The release's downloads, as .github/workflows/desktop.yml names them.
const ASSETS = { "win32 x64": "OpenDecoDesk-Windows.zip", "darwin arm64": "OpenDecoDesk-macOS-AppleSilicon.zip", "darwin x64": "OpenDecoDesk-macOS-Intel.zip" };
const MAC_APP = "OpenDecoDesk.app";
const WINDOWS_EXE = "OpenDecoDesk.exe";
const OLD_SUFFIX = ".before-update";            // the replaced Mac app, removed the next time the program starts
const WORK_PREFIX = ".opendecodesk-update-";    // where a download is unpacked, beside what it replaces
const CHECK_TIMEOUT_MS = 8000;
const STALL_TIMEOUT_MS = 30000;                 // a download with no data arriving
const MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024;

// "2026.11.01.02" (or "desktop-v…") → "2026.11.01.02" when it is a real release version, else null.
function releaseVersion(v) {
  const s = String(v || "").startsWith(TAG_PREFIX) ? String(v).slice(TAG_PREFIX.length) : String(v || "");
  return toSemver(s) ? s : null;
}
// Release versions are fixed width (YYYY.MM.DD.NN), so they compare as text.
const isNewer = (theirs, mine) => theirs > mine;

const assetName = (platform = process.platform, arch = process.arch) => ASSETS[platform + " " + arch] || null;

// Public Ed25519 SPKI PEMs only. A distribution enabling signing pins
// these at build time. Network metadata cannot enable or disable enforcement.
const PUBLISHERS = Object.freeze([]);
const MANIFEST = "desktop-signatures.json";
function signatureInput(info) {
  return Buffer.from(JSON.stringify(["desktop-v1", REPO, TAG_PREFIX + info.version,
    info.name, info.size, info.sha256]));
}
function verifyPublisher(info, signatures, publishers = PUBLISHERS) {
  const signature = signatures?.[info.name];
  if (typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature))
    throw Error("Missing desktop publisher signature.");
  const verified = publishers.some(pem => {
    const key = crypto.createPublicKey(pem);
    return key.asymmetricKeyType === "ed25519" &&
      crypto.verify(null, signatureInput(info), key, Buffer.from(signature,"base64"));
  });
  if (!verified) throw Error("The desktop publisher or release details could not be verified.");
}

async function signedManifest(tag, fetch, timeout) {
  const reply = await fetch(DOWNLOAD_PREFIX + tag + "/" + MANIFEST, {
    headers: {"User-Agent":"opendecodesk-updater"}, signal: AbortSignal.timeout(timeout)
  });
  if (!reply.ok || !reply.body) throw Error("The release is missing its signed manifest.");
  const parts = [];
  let length = 0;
  for await (const chunk of reply.body) {
    length += chunk.length;
    if (length > 16384) throw Error("Invalid release manifest size.");
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

// { version, name, url, size, sha256 } of the latest release if it is newer than `current` and has a
// download for this computer; null if not (or `current` isn't a release). Throws when GitHub can't be asked.
async function check(current, { fetch = globalThis.fetch, platform, arch, log = () => {}, timeout = CHECK_TIMEOUT_MS } = {}) {
  const mine = releaseVersion(current), name = assetName(platform, arch);
  if (!mine || !name) return null;
  const reply = await fetch(LATEST_URL, { headers: { "User-Agent": "opendecodesk-updater", Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(timeout) });
  if (!reply.ok) throw new Error("GitHub answered " + reply.status + ".");
  const release = await reply.json();
  if (!release || typeof release !== "object") throw new Error("GitHub's answer isn't a release.");
  const tag = String(release.tag_name || "");
  const theirs = tag.startsWith(TAG_PREFIX) ? releaseVersion(tag) : null;
  if (!theirs || !isNewer(theirs, mine)) {
    log("Update check: the latest release is " + (tag || "(none)") + ", this is " + mine + ": nothing newer.");
    return null;
  }
  for (const a of Array.isArray(release.assets) ? release.assets : []) {
    if (!a || a.name !== name) continue;
    const url = String(a.browser_download_url || ""), sha = /^sha256:([0-9a-f]{64})$/i.exec(String(a.digest || ""));
    if (url === DOWNLOAD_PREFIX + tag + "/" + name && Number.isInteger(a.size) && a.size > 0 && a.size <= MAX_DOWNLOAD_BYTES && sha) {
      const info = { version: theirs, name, url, size: a.size, sha256: sha[1].toLowerCase() };
      if (PUBLISHERS.length) verifyPublisher(info, await signedManifest(tag, fetch, timeout));
      log("Update check: " + theirs + " is available (this is " + mine + ").");
      return info;
    }
  }
  log("Update check: " + theirs + " is newer but has no usable " + name + ".");
  return null;
}

function remove(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {}   // what can't be deleted now is left
}

// Saves the release's download to `file`. Throws (and leaves nothing) unless all of it arrived and
// it is the file GitHub listed.
async function download(info, file, { fetch = globalThis.fetch, progress = () => {}, stall = STALL_TIMEOUT_MS } = {}) {
  const abort = new AbortController();
  let timer = null, fd = null, got = 0, shown = -1;
  const wait = () => { clearTimeout(timer); timer = setTimeout(() => abort.abort(), stall); };
  const hash = crypto.createHash("sha256");
  try {
    wait();
    const reply = await fetch(info.url, { headers: { "User-Agent": "opendecodesk-updater" }, signal: abort.signal });
    if (!reply.ok || !reply.body) throw new Error("GitHub answered " + reply.status + ".");
    fd = fs.openSync(file, "w");
    for await (const chunk of reply.body) {
      wait();
      got += chunk.length;
      if (got > info.size) break;
      hash.update(chunk);
      fs.writeSync(fd, chunk);
      const percent = Math.floor(got * 100 / info.size);
      if (percent !== shown) { shown = percent; progress("Downloading version " + info.version + "… " + percent + "%"); }
    }
    fs.closeSync(fd); fd = null;
    if (got !== info.size || hash.digest("hex") !== info.sha256) throw new Error("The download didn't match the release (cut short or changed). Try again.");
  } catch (e) {
    if (fd !== null) fs.closeSync(fd);
    remove(file);
    throw new Error("Couldn't download the update: " + ((e && e.message) || e));
  } finally { clearTimeout(timer); }
}

// What an update replaces: the .app bundle on a Mac, the folder holding OpenDecoDesk.exe on Windows.
function runningCopy(exe = process.execPath, platform = process.platform) {
  if (platform === "win32") return path.win32.dirname(exe);
  for (let p = exe; path.dirname(p) !== p; p = path.dirname(p)) if (p.toLowerCase().endsWith(".app")) return p;
  throw new Error("This copy isn't a Mac app, so it can't update itself.");
}

// Can this copy be replaced where it is? A Mac runs a downloaded app that was never moved from a
// read-only stand-in ("translocation"); and the folder has to be writable.
function canReplace(target, platform) {
  if (target.includes("/AppTranslocation/")) return false;
  const folder = platform === "win32" ? target : path.dirname(target);
  try {
    const probe = fs.mkdtempSync(path.join(folder, WORK_PREFIX));
    fs.rmdirSync(probe);
    return true;
  } catch (e) { return false; }
}

// On Windows the program is a folder of files, and updating in place moves the new version's files over the ones of
// the same name. That is only safe in a folder of the program's own: one shared with other things (unpacked onto the
// Desktop, say) could hold someone's own "resources" or "locales". So any name that isn't the program's (as
// electron-builder lays it out: these names, and runtime files ending .dll .pak .bin .dat) means the new version goes
// to Downloads instead. The Desktop builds workflow tries a real build's folder, so a name a new Electron adds shows.
// .wrangler is the local Worker's cache, made in the folder the program is started in (its own, when opened from there
// or started again by an update): left out, the update after next would always go to Downloads.
const OWN_NAMES = new Set(["opendecodesk.exe", "locales", "resources", "license.electron.txt", "licenses.chromium.html", "vk_swiftshader_icd.json", "debug.log", ".wrangler"]);
const OWN_RUNTIME = /^[\w.-]+\.(dll|pak|bin|dat)$/i;
function notTheProgram(folder) {
  let names;
  try { names = fs.readdirSync(folder); } catch (e) { return []; }
  return names.filter((n) => !n.startsWith(WORK_PREFIX) && !OWN_NAMES.has(n.toLowerCase()) && !OWN_RUNTIME.test(n));
}

// ditto on a Mac (an app bundle has links and executable bits that have to survive); on Windows the
// tar that comes with Windows 10 and 11, which reads zip files.
function unzip(archive, into, platform = process.platform, run = childProcess.execFile) {
  fs.mkdirSync(into, { recursive: true });
  const [cmd, args] = platform === "darwin" ? ["/usr/bin/ditto", ["-x", "-k", archive, into]]
    : [path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-xf", archive, "-C", into]];
  return new Promise((resolve, reject) => {
    run(cmd, args, { windowsHide: true, maxBuffer: 1024 * 1024 }, (err, out, errText) =>
      err ? reject(new Error("Couldn't unpack the update: " + (String(errText || "").trim() || err.message))) : resolve());
  });
}

// Downloads the release, unpacks it and gets it ready to take this copy's place. Nothing of this copy
// is changed yet (finish does that, once the server is stopped). Returns
//   { replace: true,  version, target, work, fresh }   fresh: the unpacked new app (Mac) or folder (Windows)
//   { replace: false, version, saved, others }         this copy can't be replaced: the new one is in Downloads.
//                                                      others: what in its folder (Windows) isn't the program's, if that's why
async function prepare(info, { exe = process.execPath, platform = process.platform, downloads, fetch, progress = () => {}, unpack = unzip, stall } = {}) {
  const target = runningCopy(exe, platform);
  const others = platform === "win32" ? notTheProgram(target) : [];
  const replace = !others.length && canReplace(target, platform);
  const home = !replace ? downloads : platform === "win32" ? target : path.dirname(target);
  let work;
  try {
    fs.mkdirSync(home, { recursive: true });
    work = fs.mkdtempSync(path.join(home, WORK_PREFIX));
  } catch (e) { throw new Error("Couldn't save the update in " + home + ": " + e.message); }
  let keep = false;
  try {
    const archive = path.join(work, info.name);
    await download(info, archive, { fetch, progress, stall });
    progress("Unpacking the update…");
    const unpacked = path.join(work, "new");
    await unpack(archive, unpacked, platform);
    remove(archive);
    const fresh = platform === "darwin" ? path.join(unpacked, MAC_APP) : unpacked;
    if (!fs.existsSync(platform === "darwin" ? fresh : path.join(fresh, WINDOWS_EXE))) throw new Error("The update doesn't hold the program. Download it from the releases page.");
    if (replace) { keep = true; return { replace: true, version: info.version, target, work, fresh }; }
    const saved = path.join(home, platform === "darwin" ? "OpenDecoDesk " + info.version + ".app" : "OpenDecoDesk " + info.version);
    remove(saved);                                  // an earlier try at this same version
    fs.renameSync(fresh, saved);
    return { replace: false, version: info.version, saved, others };
  } finally { if (!keep) remove(work); }
}

// Windows won't move a program's files while it runs, so a small PowerShell script does it once the
// program has closed: each file and folder the new version brings takes the place of the one of the same
// name (anything else in the folder is left alone), and the program is started again. If one can't be
// moved, the ones already moved go back, the old version starts and a message says what may have blocked
// it. Paths (and the message's words) arrive in the environment, never in the script's text.
const WINDOWS_SWAP = [
  "$ErrorActionPreference = 'Stop'",
  "$log = $env:ODD_UPDATE_LOG",
  "function Say($m) { try { Add-Content -LiteralPath $log -Value ((Get-Date -Format s) + ' update: ' + $m) } catch {} }",
  // The program waits for this mark before it closes (helperStarted); without it, it stays open and says so.
  "try { Set-Content -LiteralPath $env:ODD_UPDATE_STARTED -Value 'started' } catch {}",
  "Say 'waiting for the program to close'",
  "try { Wait-Process -Id ([int]$env:ODD_UPDATE_PID) -Timeout 120 } catch {}",
  // Too late: the program gave up waiting for the mark above and carried on, so nothing is moved.
  "if (Test-Path -LiteralPath $env:ODD_UPDATE_CANCEL) { Say 'cancelled: the program carried on without this update'; exit }",
  "$target = $env:ODD_UPDATE_TARGET; $fresh = $env:ODD_UPDATE_FRESH; $old = Join-Path $env:ODD_UPDATE_WORK 'old'",
  "New-Item -ItemType Directory -Force -Path $old | Out-Null",
  "$done = @(); $failed = $false",
  "function Move-Patiently($from, $to) { for ($i = 0; ; $i++) { try { Move-Item -LiteralPath $from -Destination $to; return } catch { if ($i -ge 60) { throw }; Start-Sleep -Milliseconds 500 } } }",
  "try {",
  "  foreach ($item in Get-ChildItem -LiteralPath $fresh -Force) {",
  "    $here = Join-Path $target $item.Name",
  "    $had = Test-Path -LiteralPath $here",
  "    if ($had) { Move-Patiently $here (Join-Path $old $item.Name) }",
  "    $done += ,@($item.Name, $had)",
  "    Move-Patiently $item.FullName $here",
  "  }",
  "  Say 'the new version is in place'",
  "} catch {",
  "  $failed = $true",
  "  Say ('failed, putting the old version back: ' + $_)",
  "  foreach ($d in $done) {",
  "    $here = Join-Path $target $d[0]; $was = Join-Path $old $d[0]",
  "    if ((Test-Path -LiteralPath $here) -and ((Test-Path -LiteralPath $was) -or -not $d[1])) { Move-Item -LiteralPath $here -Destination (Join-Path $fresh $d[0]) -Force }",
  "    if (Test-Path -LiteralPath $was) { Move-Item -LiteralPath $was -Destination $here -Force }",
  "  }",
  "}",
  "$start = @{ FilePath = (Join-Path $target 'OpenDecoDesk.exe'); WorkingDirectory = $target }",
  "if ($env:ODD_UPDATE_ARGS) { $start.ArgumentList = $env:ODD_UPDATE_ARGS }",
  "Start-Process @start",
  // Told, not only logged: otherwise it looks as if the update did nothing.
  "if ($failed) {",
  "  Say 'telling the person it failed'",
  "  $m = 'The update to version ' + $env:ODD_UPDATE_VERSION + ' could not be installed, so the version you had was opened again.' + [Environment]::NewLine + [Environment]::NewLine + $env:ODD_UPDATE_HINT",
  "  try { (New-Object -ComObject WScript.Shell).Popup($m, 0, 'OpenDecoDesk', 48 + 4096) | Out-Null } catch {}",
  "}",
].join("\n");

// Puts the new version in place and gets it started. Call with the server stopped, then quit.
//   args   what this copy was started with that the new one should be too (--data-dir=…)
//   Mac: the running app is renamed aside, the new one takes its name, and `open -n` starts it.
//   Windows: the script above is left running; it does the rest once this program (pid) has gone.
function finish(ready, { platform = process.platform, args = [], pid = process.pid, logFile = "", hint = "", spawn = childProcess.spawn, run = childProcess.execFileSync } = {}) {
  if (platform === "win32") return finishWindows(ready, { args, pid, logFile, hint, spawn });
  const old = ready.target + OLD_SUFFIX;
  remove(old);
  fs.renameSync(ready.target, old);
  try { fs.renameSync(ready.fresh, ready.target); }
  catch (e) { fs.renameSync(old, ready.target); throw e; }
  remove(ready.work);
  try { run("/usr/bin/open", ["-n", ready.target, ...(args.length ? ["--args", ...args] : [])]); }
  catch (e) { throw new Error("Version " + ready.version + " is installed but couldn't be started. Open OpenDecoDesk again."); }
}

// PowerShell started straight from here as a process of its own (detached) gets no console and never runs its
// script, so cmd's `start` launches it, with a console of its own that stays hidden.
function finishWindows(ready, { args, pid, logFile, hint, spawn }) {
  const quoted = args.map((a) => '"' + String(a).replace(/"/g, "") + '"').join(" ");
  const system = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const shell = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  const line = 'start "" /min "' + shell + '" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + Buffer.from(WINDOWS_SWAP, "utf16le").toString("base64");
  const child = spawn(path.join(system, "cmd.exe"), ["/d", "/s", "/c", '"' + line + '"'], {
    detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true, cwd: path.dirname(ready.target),
    env: { ...process.env, ODD_UPDATE_PID: String(pid), ODD_UPDATE_TARGET: ready.target, ODD_UPDATE_FRESH: ready.fresh, ODD_UPDATE_WORK: ready.work, ODD_UPDATE_LOG: logFile, ODD_UPDATE_ARGS: quoted,
      ODD_UPDATE_VERSION: String(ready.version || ""), ODD_UPDATE_HINT: hint, ODD_UPDATE_STARTED: startedMark(ready), ODD_UPDATE_CANCEL: cancelMark(ready) },
  });
  child.unref();
  return child;
}

// Windows: the PowerShell script marks that it has started. Antivirus or a company policy can stop it from
// running at all, and then the program would close and nothing would open again. So the program waits for the
// mark before it closes; without it, it leaves a cancel mark (in case the script starts late) and carries on.
const startedMark = (ready) => path.join(ready.work, "helper-started");
const cancelMark = (ready) => path.join(ready.work, "helper-cancelled");
async function helperStarted(ready, { platform = process.platform, seconds = 15, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (platform !== "win32") return true;
  for (let i = 0; i < seconds * 4; i++) {
    if (fs.existsSync(startedMark(ready))) return true;
    await wait(250);
  }
  try { fs.writeFileSync(cancelMark(ready), "cancelled"); } catch (e) {}
  return fs.existsSync(startedMark(ready)) && !fs.existsSync(cancelMark(ready));
}

// True once finish has put the new Mac app under the old one's name (even if it then couldn't be started).
function isInPlace(ready, { platform = process.platform } = {}) {
  return platform !== "win32" && fs.existsSync(ready.target) && !fs.existsSync(ready.fresh) && fs.existsSync(ready.target + OLD_SUFFIX);
}

// At start-up: clear away what the last update left behind (the replaced Mac app; the work folder,
// which on Windows holds the replaced files).
function removeLeftovers({ exe = process.execPath, platform = process.platform } = {}) {
  let target;
  try { target = runningCopy(exe, platform); } catch (e) { return; }
  const folder = platform === "win32" ? target : path.dirname(target);
  if (platform !== "win32") remove(target + OLD_SUFFIX);
  try {
    for (const name of fs.readdirSync(folder)) if (name.startsWith(WORK_PREFIX)) remove(path.join(folder, name));
  } catch (e) {}
}

module.exports = { signatureInput, verifyPublisher, MANIFEST, PUBLISHERS, REPO, LATEST_URL, DOWNLOAD_PREFIX, ASSETS, MAC_APP, WINDOWS_EXE, OLD_SUFFIX, WORK_PREFIX, releaseVersion, assetName, check, download, runningCopy, canReplace, notTheProgram, unzip, prepare, finish, helperStarted, WINDOWS_SWAP, isInPlace, removeLeftovers };
