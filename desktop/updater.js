// The program's side of updating (update.js does the work): asking GitHub once when the program
// opens, what the admin's update button and Help → Check for updates… do, and the dialogs. Everything
// Electron is handed in by main.js, so it can be tested without it.

const fs = require("fs");
const realUpdate = require("./update.js");

// Said after any failed update: antivirus is the usual reason new files can't be put in place or started.
const BLOCKED_HINT = "If the update keeps failing, antivirus software may be blocking it. Pause it for a moment, try the update again, then turn it back on. Or download the new version from the project's Releases page on GitHub.";

// Help → Check for updates when OpenDecoDesk opens: on unless it was turned off. Kept in updates.json in the data folder.
function readCheckAtStart(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")).checkAtStart !== false; }
  catch (e) { return true; }
}
function writeCheckAtStart(file, on) {
  try { fs.writeFileSync(file, JSON.stringify({ checkAtStart: !!on }, null, 2)); return true; }
  catch (e) { return false; }
}

function createUpdater({ version, packaged, dialog, shell, getWindow, mayRun, stopServer, startAgain, quit, releaseLock, downloads, fetch, args = [], logFile = "", log = () => {}, settingsFile = "",
  update = realUpdate, platform = process.platform, arch = process.arch, exe = process.execPath }) {
  let found = null, asking = null, installing = false;
  // Only an installed release can update itself: a copy run from the source, or a build that isn't a release, can't.
  const canUpdate = () => !!packaged && !!update.releaseVersion(version) && !!update.assetName(platform, arch);

  // Asks GitHub; one question at a time. Resolves to the newer release or null; throws when GitHub can't be asked.
  function ask() {
    if (!canUpdate()) return Promise.resolve(null);
    if (!asking) asking = update.check(version, { fetch, platform, arch, log }).then((info) => (found = info)).finally(() => { asking = null; });
    return asking;
  }
  const quietly = () => ask().catch((e) => { log("Update check failed: " + ((e && e.message) || e)); return null; });

  let first = Promise.resolve(null);
  const checksAtStart = () => !settingsFile || readCheckAtStart(settingsFile);
  function begin() {
    if (packaged) update.removeLeftovers({ exe, platform });
    if (checksAtStart()) first = quietly();
    else log("Not checking for updates: turned off (Help menu).");
    return first;
  }
  // The Help menu's tick: remembered; turned on, it asks now (the admin's button shows once the page loads again).
  function setCheckAtStart(on) {
    if (settingsFile) writeCheckAtStart(settingsFile, on);
    log("Check for updates when OpenDecoDesk opens: " + (on ? "on" : "off") + ".");
    if (on && !found) first = quietly();
    return first;
  }
  // For the admin page: { version } of a newer release, or null. Waits for the question asked at start.
  async function status() {
    await first;
    return found ? { version: found.version } : null;
  }

  const box = (o) => dialog.showMessageBox(getWindow(), o);
  const progress = (text) => {
    const w = getWindow();
    if (w && !w.isDestroyed()) w.webContents.send("odd:update-progress", text);
  };

  // The button: { ok: true } once the program is closing for the new version (or the new one is saved
  // in Downloads), { ok: false } when nothing was changed.
  async function install() {
    if (installing) return { ok: false };
    installing = true;
    try { return await install_(); }
    finally { installing = false; }
  }
  async function install_() {
    if (!found) await quietly();
    if (!found) return { ok: false };
    if (!(await mayRun())) return { ok: false };
    const info = found;
    const sure = await box({ type: "question", buttons: ["Update", "Cancel"], defaultId: 0, cancelId: 1, noLink: true,
      message: "Update to version " + info.version + "?",
      detail: "OpenDecoDesk downloads it (about " + Math.round(info.size / 1048576) + " MB), then closes and opens again as the new version. Save anything you are typing first.\n\nYour data stays where it is. If the new version changes the database, it copies it first." });
    if (sure.response !== 0) return { ok: false };
    let ready;
    try {
      log("Downloading version " + info.version + ".");
      ready = await update.prepare(info, { exe, platform, downloads, fetch, progress });
    } catch (e) { return failed(e); }
    if (!ready.replace) {
      const others = ready.others || [];
      log("Version " + info.version + " saved as " + ready.saved + ": this copy can't be replaced" + (others.length ? " (its folder also holds " + others.join(", ") + ")." : "."));
      const why = others.length
        ? "OpenDecoDesk's folder also holds things that aren't the program (" + others.slice(0, 3).join(", ") + (others.length > 3 ? ", …" : "") + "), so the program wasn't replaced there. Quit OpenDecoDesk, put the new one in a folder of its own, and open it from there:"
        : "This copy is in a place the program can't change, so it was left as it is. Quit OpenDecoDesk, move the new one where you keep it, and open it:";
      await box({ message: "Version " + info.version + " is in your Downloads folder.", detail: why + "\n\n" + ready.saved });
      shell.showItemInFolder(ready.saved);
      return { ok: true, saved: true };
    }
    progress("Installing the update…");
    if (!(await stopServer())) return failed(new Error("OpenDecoDesk is busy with something else. Try again in a moment."));
    try {
      releaseLock();                  // the new copy starts while this one is still closing
      update.finish(ready, { platform, args, logFile, hint: BLOCKED_HINT });
      if (!(await update.helperStarted(ready, { platform }))) throw new Error("Windows didn't let the update's helper (PowerShell) start, so nothing was changed.");
    } catch (e) {
      // The program is either still the old one (go on with it) or already the new one (close).
      if (update.isInPlace(ready, { platform })) { await failed(e); quit(); return { ok: true }; }
      await startAgain();
      return failed(e);
    }
    log("Closing for version " + info.version + ".");
    quit();
    return { ok: true };
  }
  async function failed(e) {
    const why = String((e && e.message) || e);
    log("Update failed: " + why);
    await box({ type: "warning", message: "The update didn't happen.", detail: why + "\n\n" + BLOCKED_HINT });
    return { ok: false };
  }

  // Help → Check for updates…
  async function checkFromMenu() {
    if (!canUpdate()) return box({ message: "This copy can't update itself.", detail: "Only an installed release does. This one is " + version + "." });
    try { await ask(); }
    catch (e) {
      log("Update check failed: " + ((e && e.message) || e));
      return box({ type: "warning", message: "Couldn't check for updates.", detail: "GitHub couldn't be asked. Check the internet connection and try again." });
    }
    if (!found) return box({ message: "You have the latest version.", detail: "OpenDecoDesk " + version });
    return install();
  }

  return { begin, status, install, checkFromMenu, checksAtStart, setCheckAtStart };
}

module.exports = { createUpdater, readCheckAtStart, writeCheckAtStart, BLOCKED_HINT };
