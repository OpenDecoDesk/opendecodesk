// The Worker runs in a program of its own (workerd) that this one starts and stops. When this one is stopped by force
// (Force Quit, Task Manager, a crash) there is nobody left to stop it: it goes on running, holding the port and the
// database. So each one started is written down in the data folder, and the next start stops the one written there
// first, if it is still running and nobody is using it.
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const noteFile = (dataDir) => path.join(dataDir, "server-running.json");
const isWorkerd = (exe) => /^workerd(\.exe)?$/i.test(path.basename(String(exe || "").replace(/\\/g, "/")));

function noteServer(dataDir, child, command) {
  if (!child || !child.pid || !isWorkerd(command)) return;
  try { fs.writeFileSync(noteFile(dataDir), JSON.stringify({ pid: child.pid, owner: process.pid, exe: String(command) })); }
  catch (e) { /* only a tidy-up is lost */ }
}
function forgetServer(dataDir) { try { fs.rmSync(noteFile(dataDir), { force: true }); } catch (e) { /* read, and found gone, next time */ } }

const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const ask = (file, args) => new Promise((resolve) => execFile(file, args, { timeout: 15000, windowsHide: true }, (e, out) => resolve(e ? "" : String(out).trim())));
// What is running under a process number: its command line, or on Windows the program's path.
function commandOf(pid, platform = process.platform) {
  if (platform !== "win32") return ask("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)]);
  return ask(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${Number(pid)}).Path`]);
}

// Answers whether one was stopped. The number may have gone to another program since, so it is only stopped while it is
// the very workerd that was written down, and the program that started it is gone.
async function stopLeftover(dataDir, { log = () => {}, command = commandOf } = {}) {
  let note = null;
  try { note = JSON.parse(fs.readFileSync(noteFile(dataDir), "utf8")); } catch (e) { return false; }
  const pid = Number(note && note.pid), owner = Number(note && note.owner);
  if (!Number.isInteger(pid) || pid < 2 || pid === process.pid || !isWorkerd(note.exe)) { forgetServer(dataDir); return false; }
  if (Number.isInteger(owner) && owner > 1 && owner !== process.pid && running(owner)) return false;   // still in use
  if (!running(pid)) { forgetServer(dataDir); return false; }
  const is = await command(pid), same = process.platform === "win32" ? is.toLowerCase() === note.exe.toLowerCase() : is === note.exe || is.startsWith(note.exe + " ");
  if (!same) { if (is) forgetServer(dataDir); return false; }
  try { process.kill(pid, "SIGKILL"); } catch (e) { return false; }
  for (let i = 0; i < 100 && running(pid); i++) await new Promise(r => setTimeout(r, 50));
  forgetServer(dataDir);
  log("The program was stopped by force last time and its local server was still running: it was stopped.");
  return true;
}

module.exports = { noteServer, forgetServer, stopLeftover, noteFile };
