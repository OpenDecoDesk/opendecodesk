// The updater on the real thing, run by the Desktop builds workflow on Windows and on a Mac (it needs the
// built program, so it isn't one of the unit tests): the build's own zip is unpacked as an installed copy,
// that copy is started, and then updated from the same zip served as "the latest release". It passes when
// the new files are in place of the old ones and the program that was started again is running.
//
//   node testlib/try-desktop-update.js <the build's zip>

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");
const update = require("../desktop/update.js");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, seconds, check) {
  for (let i = 0; i < seconds * 2; i++) { if (check()) return; await wait(500); }
  throw new Error("Gave up waiting for " + what + ".");
}
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch (e) { return ""; } };
const killAll = () => {
  try { process.platform === "win32" ? execFileSync("taskkill", ["/F", "/T", "/IM", "OpenDecoDesk.exe"], { stdio: "ignore" }) : execFileSync("pkill", ["-f", "odd-try-update"], { stdio: "ignore" }); } catch (e) {}
};

(async () => {
  const zip = path.resolve(process.argv[2]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odd-try-update-"));
  const home = path.join(root, "My Programs");            // a space, as in many real paths
  const data = path.join(root, "shop data");
  const logFile = path.join(data, "logs", "opendecodesk.log");
  const mac = process.platform === "darwin";
  await update.unzip(zip, mac ? home : path.join(home, "OpenDecoDesk"));
  const target = path.join(home, mac ? update.MAC_APP : "OpenDecoDesk");
  const exe = mac ? path.join(target, "Contents", "MacOS", "OpenDecoDesk") : path.join(target, update.WINDOWS_EXE);
  const marker = mac ? path.join(target, "Contents", "old-copy.txt") : path.join(target, "resources", "old-copy.txt");
  const mine = path.join(target, "left-from-an-older-version.dll");   // the program's kind of file, not in this version
  fs.writeFileSync(marker, "old");
  if (!mac) fs.writeFileSync(mine, "kept");
  const starts = () => (read(logFile).match(/ starting \(Electron /g) || []).length;

  const args = ["--data-dir=" + data];
  const old = spawn(exe, args, { stdio: "ignore" });
  try {
    await until("the installed copy to start", 90, () => starts() === 1);
    await wait(8000);
    const bytes = fs.readFileSync(zip);
    const info = { version: "2999.01.01.01", name: update.assetName(), url: update.DOWNLOAD_PREFIX + "x", size: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
    const ready = await update.prepare(info, { exe, fetch: async () => new Response(bytes), downloads: path.join(root, "Downloads") });
    if (!ready.replace) throw new Error("It didn't take this copy as one it can replace." + (ready.others && ready.others.length ? " Not the program's, it says: " + ready.others.join(", ") + " (update.js OWN_NAMES)." : ""));
    if (mac) {
      old.kill(); await wait(3000);                       // the program stops its server before this; here it just goes
      update.finish(ready, { args, logFile });
    } else {
      update.finish(ready, { args, logFile, pid: old.pid });
      await wait(5000);
      if (!fs.existsSync(marker)) throw new Error("The files moved while the program was still running.");
      execFileSync("taskkill", ["/F", "/T", "/PID", String(old.pid)], { stdio: "ignore" });
    }
    await until("the new files to take the old ones' place", 120, () => !fs.existsSync(marker) && fs.existsSync(exe));
    await until("the new version to start", 120, () => starts() >= 2);
    if (!mac && read(mine) !== "kept") throw new Error("A file the new version doesn't bring was lost.");
    console.log("The update replaced the running copy and started it again: true");
  } catch (e) {
    console.log("--- program log ---\n" + read(logFile));
    try { console.log("--- the program's folder ---\n" + fs.readdirSync(target).join("\n")); } catch (x) {}
    console.error(e);
    process.exitCode = 1;
  } finally {
    killAll();
    await wait(3000);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) {}
  }
})();
