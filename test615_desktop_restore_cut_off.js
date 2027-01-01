// The desktop program: a restore that is cut off, fails half-way, or meets an odd backup (repeat review 2026-12-22).
//   - Cut off at any moment, the next start puts the data and desktop.json back as they were.
//   - The backup's secrets can't be saved: the same, at once.
//   - A backup a Mac copied to a USB stick ("._" files), one on a read-only disk, one whose recovery.json is damaged.
//   - The secrets there were are kept, so older backups still open here; a new recovery key when somebody has the old one.
//   - The program's inner server answers only with this start's key, and the Worker only under the name localhost.
// The database itself is test611's; here it is a stand-in.
process.env.TZ = "UTC";
const fs = require("fs"), os = require("os"), path = require("path");
const R = require("./desktop/recovery.js"), server = require("./desktop/server.js");
let failed = 0, finished = false;
const ok = (label, cond, got) => { if (!cond) failed++; console.log(label + ": " + !!cond); if (!cond && got !== undefined) console.log("   got " + JSON.stringify(got)); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-cutoff-"));
const write = (p, t) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t); };
const DB = "d1/miniflare-D1DatabaseObject/a.sqlite", crypt = { protect: (s) => "enc:" + Buffer.from(s).toString("base64"), unprotect: (s) => Buffer.from(String(s).slice(4), "base64").toString() };
const check = async () => "";
const secretsFor = (n) => ({ PASSWORD_PEPPER: "pepper" + n, PROXY_ADMIN_PASSPHRASE: "phrase" + n, VENDOR_CREDENTIALS_KEY: "vendor" + n, SIGNING_SECRET: "sign" + n, RECOVERY_KEY: R.newRecoveryKey() });
let n = 0;
// A computer with some data, and a backup made on it.
const computer = (says) => {
  const dir = path.join(tmp, "c" + (++n)), secrets = secretsFor(n);
  write(path.join(dir, "state", DB), says); write(path.join(dir, "state", DB + "-wal"), says + " journal"); write(path.join(dir, "state/files/images/a.png"), "a picture");
  write(path.join(dir, "desktop.json"), JSON.stringify({ port: n, lastMigration: "0001", secretsProtected: crypt.protect(JSON.stringify(secrets)) }));
  return { dir, secrets, says: () => fs.readFileSync(path.join(dir, "state", DB), "utf8"), cfg: () => fs.readFileSync(path.join(dir, "desktop.json"), "utf8"), has: (p) => fs.existsSync(path.join(dir, p)),
    now: () => JSON.parse(crypt.unprotect(JSON.parse(fs.readFileSync(path.join(dir, "desktop.json"), "utf8")).secretsProtected)), backup: (name) => server.copyState(dir, path.join(tmp, "usb", name || "b" + n), crypt), folders: () => fs.readdirSync(path.join(dir, "backups")).sort() };
};
const why = async (f) => { try { await f(); return ""; } catch (e) { return e.message; } };

(async () => {
  console.log("=== Cut off part-way ===");
  let a = computer("ours"), b = computer("theirs"), from = b.backup(), cfg = a.cfg();
  await server.restoreChecked(a.dir, from, { ...crypt, check });
  ok("(the backup's data is in place, its secrets not yet)", a.says() === "theirs" && a.cfg() === cfg && a.has("restore-unfinished.json"));
  ok("cut off there: the next start puts the data back", server.putBackUnfinished(a.dir) === true && a.says() === "ours" && a.cfg() === cfg && !a.has("restore-unfinished.json") && a.folders().join().startsWith("failed-restore-"));
  ok("…once", server.putBackUnfinished(a.dir) === false && a.says() === "ours");
  fs.rmSync(path.join(a.dir, "backups"), { recursive: true });
  let put = await server.restoreChecked(a.dir, from, { ...crypt, check });
  server.adoptSecrets(a.dir, server.openWithKey(from, b.secrets.RECOVERY_KEY), put.aside, crypt);
  ok("cut off once the secrets are saved, before it is written down: data and secrets both go back", a.now().PASSWORD_PEPPER === "pepper2" && server.putBackUnfinished(a.dir) && a.says() === "ours" && a.cfg() === cfg && !a.has("state/recovery.json"));
  fs.rmSync(path.join(a.dir, "backups"), { recursive: true });
  put = await server.restoreChecked(a.dir, from, { ...crypt, check });
  fs.renameSync(path.join(a.dir, "state"), path.join(a.dir, "state.restoring"));
  ok("cut off between the two moves: never an empty program", server.putBackUnfinished(a.dir) && a.says() === "ours" && !a.has("state.restoring") && !a.folders().length);
  // Putting it back is cut off too.
  put = await server.restoreChecked(a.dir, from, { ...crypt, check }); let moves = 0;
  const cut = await why(() => server.putBackUnfinished(a.dir, { rename: (x, y) => { if (++moves === 2) throw new Error("power"); fs.renameSync(x, y); } }));
  ok("putting it back is cut off as well: the start after that finishes", cut === "power" && !a.has("state") && server.putBackUnfinished(a.dir) && a.says() === "ours");
  put = await server.restoreChecked(a.dir, from, { ...crypt, check }); fs.rmSync(put.aside, { recursive: true }); fs.rmSync(path.join(a.dir, "state"), { recursive: true });
  const lost = await why(() => server.startServer({ dataDir: a.dir, ...crypt }));
  ok("the data is nowhere: it says where it looked, and doesn't make an empty program", lost.includes(put.aside) && lost.includes(path.join(a.dir, "state")) && !a.has("state"), lost);
  a = computer("ours"); cfg = a.cfg(); write(path.join(a.dir, "restore-unfinished.json"), JSON.stringify({ aside: "before-restore-x", config: Buffer.from("old").toString("base64") }));
  ok("cut off before anything moved: nothing changes", server.putBackUnfinished(a.dir) === false && a.says() === "ours" && a.cfg() === cfg && !a.has("restore-unfinished.json"));
  put = await server.restoreChecked(a.dir, from, { ...crypt, check }); server.noteRestored(a.dir, crypt);
  ok("finished: it stays restored, and what was there before is sealed with its own key", !a.has("restore-unfinished.json") && server.putBackUnfinished(a.dir) === false && a.says() === "theirs" && !!server.openWithKey(put.aside, a.secrets.RECOVERY_KEY).secrets);

  console.log("\n=== Its secrets can't be saved (desktop/main.js) ===");
  {
    const main = fs.readFileSync(__dirname + "/desktop/main.js", "utf8"), fn = (name) => { const i = main.indexOf("async function " + name + "("), j = main.indexOf("\n}\n", i); return main.slice(i, j + 3); };
    a = computer("ours"); cfg = a.cfg();
    const errors = [], asked = []; let started = "", full = false, answers = [];
    const c = { ...crypt, protect: (s) => { if (full) throw new Error("the disk is full"); return crypt.protect(s); } };
    const build = (names, d) => new Function("d", `let { ${Object.keys(d).join(", ")} } = d; let busy = false;\n` + names.map(fn).join("") + `\nreturn { ${names.join(", ")} };`)(d);
    const d = { dialog: { showOpenDialog: async () => ({ filePaths: [from] }), showMessageBox: async (w, o) => { asked.push(o); return { response: answers.length ? answers.shift() : 0 }; }, showErrorBox: (t, e) => errors.push(e) }, menuActionMayRun: async () => true,
      askRecoveryKey: async () => server.openWithKey(from, b.secrets.RECOVERY_KEY), restoreChecked: (dir, f, k) => { full = true; return server.restoreChecked(dir, f, { ...k, check }); }, undoRestore: server.undoRestore, recoveryNeeded: server.recoveryNeeded, recoveryKey: server.recoveryKey,
      adoptSecrets: server.adoptSecrets, noteRestored: server.noteRestored, showKey: R.showKey, log: () => {}, stop: async () => {}, start: async () => { started = a.says(); }, showPage: () => {}, dataDir: a.dir, crypt: () => c, win: {}, server: { url: "http://localhost:1/" } };
    await build(["whileStopped", "restore"], d).restore();
    ok("the data and desktop.json are as they were, it starts on them, and says why", errors.length === 1 && /couldn't be saved \(the disk is full\)\. Your data is back as it was/.test(errors[0]) && started === "ours" && a.cfg() === cfg && !a.has("restore-unfinished.json"), errors);
    ok("before that it said what becomes of this program's own key", asked[0].detail.includes(R.showKey(a.secrets.RECOVERY_KEY)) && /still open on this computer/.test(asked[0].detail));
    full = false; d.restoreChecked = (dir, f, k) => server.restoreChecked(dir, f, { ...k, check });
    await build(["whileStopped", "restore"], d).restore();
    ok("with room for them, it restores", errors.length === 1 && started === "theirs" && a.now().PASSWORD_PEPPER === "pepper2" && a.now().EARLIER_SECRETS[0].PASSWORD_PEPPER === a.secrets.PASSWORD_PEPPER);

    console.log("\n=== A new recovery key ===");
    a = computer("ours"); const old = a.backup("old"); asked.length = 0; server.noteRecoveryKeyShown(a.dir, crypt);
    const portable = path.join(tmp, "usb", "before-rotation");
    await server.copyState(a.dir, portable, { ...crypt, portable: true });
    const keyWindow = (list) => { answers = list; return build(["showRecoveryKey"], { ...d, dataDir: a.dir, crypt: () => crypt, changeRecoveryKey: server.changeRecoveryKey, noteRecoveryKeyShown: server.noteRecoveryKeyShown, recoveryPage: R.recoveryPage, clipboard: {}, app: {}, path, fs, renderPdf: null, printPage: null }).showRecoveryKey(); };
    await keyWindow([4, 1, 3]);
    ok("New key…, then Cancel: the same key", a.now().RECOVERY_KEY === a.secrets.RECOVERY_KEY && asked.length === 3);
    asked.length = 0; await keyWindow([4, 0, 3]);
    const next = a.now().RECOVERY_KEY;
    ok("New key…: another one, shown at once, with the old one to keep for the backups already made", next !== a.secrets.RECOVERY_KEY && asked[1].detail.includes(R.showKey(a.secrets.RECOVERY_KEY)) && asked[2].message.includes(R.showKey(next)) && /new key/.test(asked[2].detail));
    const later = a.backup("later");
    ok("backups from then on open with the new one only; the older one with the old one; neither needs one here", !!server.openWithKey(later, next).secrets && !server.openWithKey(later, a.secrets.RECOVERY_KEY).secrets && !!server.openWithKey(old, a.secrets.RECOVERY_KEY).secrets &&
      server.recoveryNeeded(a.dir, old, crypt) === "same" && server.recoveryNeeded(a.dir, later, crypt) === "same");
    asked.length = 0;
    from = portable;
    await build(["whileStopped", "restore"], { ...d, dataDir: a.dir,
      askRecoveryKey: async () => server.openWithKey(from, a.secrets.RECOVERY_KEY) }).restore();
    ok("restoring a pre-rotation portable copy keeps the new key without displaying it",
      /still use your current recovery key/.test(asked[0].detail) && !asked[0].detail.includes(R.showKey(next)) &&
      a.now().RECOVERY_KEY === next && server.recoveryKey(a.dir, crypt).shown && errors.length === 1);
    ok("secrets that can't be read: no new key", /couldn't read/.test(await why(() => server.changeRecoveryKey(path.join(tmp, "none"), crypt))));
  }

  console.log("\n=== Odd backups ===");
  a = computer("ours"); from = b.backup("mac");
  for (const f of [DB, DB + "-wal", "files/images/a.png"]) write(path.join(from, path.dirname(f), "._" + path.basename(f)), "Mac OS X");
  await server.restoreChecked(a.dir, from, { ...crypt, check });
  ok("a Mac's \"._\" files on a USB stick don't make a good backup damaged, and stay out of the database", a.says() === "theirs" && !fs.readdirSync(path.join(a.dir, "state", path.dirname(DB))).some(f => f.startsWith("._")) && a.has("state/files/images/._a.png"));
  ok("…nor are they counted when one is made from a folder that has them", !Object.keys(R.databaseSums(from)).some(f => f.includes("._")) && Object.keys(R.databaseSums(from)).length === 2);
  a = computer("ours"); from = b.backup("readonly");
  const modes = (dir, file, folder) => { for (const x of fs.readdirSync(dir, { recursive: true }).map(String).reverse()) { const p = path.join(dir, x); fs.chmodSync(p, fs.statSync(p).isDirectory() ? folder : file); } fs.chmodSync(dir, folder); };
  modes(from, 0o444, 0o555);
  const said = await why(() => server.restoreChecked(a.dir, from, { ...crypt, check: async (dir) => { fs.appendFileSync(path.join(dir, DB), ""); write(path.join(dir, path.dirname(DB), "new"), "x"); return ""; } }));
  modes(from, 0o644, 0o755);
  ok("one on a read-only disk is restored to files that can be written", said === "" && a.says() === "theirs" && (fs.statSync(path.join(a.dir, "state", DB)).mode & 0o600) === 0o600, said);
  a = computer("ours"); from = b.backup("spoilt"); const file = path.join(from, "recovery.json"), good = fs.readFileSync(file, "utf8");
  for (const [what, text] of [["cut short", good.slice(0, 300)], ["empty", ""], ["without its list of database files", JSON.stringify({ ...JSON.parse(good), database: undefined })]]) {
    fs.writeFileSync(file, text);
    const e = await why(() => server.restoreChecked(a.dir, from, { ...crypt, check }));
    ok(`recovery.json ${what}: refused, not taken for an older backup, and it says what to do`, /recovery\.json can't be read/.test(e) && /delete that file/.test(e) && a.says() === "ours" && !a.has("state.restoring"), e);
  }
  fs.writeFileSync(file, JSON.stringify({ v: 2, data: "x" }));
  ok("one written by a later version of the program: update first", /newer version of OpenDecoDesk\. Update this program/.test(await why(() => server.restoreChecked(a.dir, from, { ...crypt, check }))));
  const key = R.newRecoveryKey(), shown = R.showKey(key);
  ok("a key pasted with other dashes, or invisible spaces, is still the key", ["\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2212", "\u00A0", "\u200B"].every(x => R.readKey("\uFEFF" + shown.replace(/-/g, x)) === key));

  console.log("\n=== Earlier secrets ===");
  a = computer("ours"); from = b.backup("again"); const mine = a.backup("mine");
  for (let i = 0; i < 3; i++) {
    put = await server.restoreChecked(a.dir, from, { ...crypt, check }); server.adoptSecrets(a.dir, i ? put.earlier : server.openWithKey(from, b.secrets.RECOVERY_KEY), put.aside, crypt); server.noteRestored(a.dir, crypt);
    put = await server.restoreChecked(a.dir, mine, { ...crypt, check }); server.adoptSecrets(a.dir, put.earlier, put.aside, crypt); server.noteRestored(a.dir, crypt);
  }
  ok("back and forth between two backups: each opens without a key after the first time, and each set is kept once", a.says() === "ours" && a.now().PASSWORD_PEPPER === a.secrets.PASSWORD_PEPPER && a.now().RECOVERY_KEY === a.secrets.RECOVERY_KEY &&
    a.now().EARLIER_SECRETS.length === 1 && a.now().EARLIER_SECRETS[0].RECOVERY_KEY === b.secrets.RECOVERY_KEY);
  put = await server.restoreChecked(a.dir, mine, { ...crypt, check });
  ok("a backup that goes with the secrets in use changes none", put.earlier === null);

  console.log("\n=== Who the program answers ===");
  {
    const http = require("http"), { answerServicesOnly } = require("./desktop/loopback-guard.js"), KEY = "k".repeat(64);
    const srv = answerServicesOnly(http.createServer((q, s) => s.end("the store")), KEY); await new Promise(r => srv.listen(0, "127.0.0.1", r));
    const ask = async (headers) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/`, { headers }); return r.status + " " + await r.text(); };
    ok("the inner server: only with this start's key", await ask({ "MF-Custom-Fetch-Service": "x", "X-Desktop-Binding-Key": KEY }) === "200 the store" && await ask({ "MF-Custom-Fetch-Service": "x" }) === "403 Forbidden" &&
      await ask({ "MF-Custom-Fetch-Service": "x", "X-Desktop-Binding-Key": "j".repeat(64) }) === "403 Forbidden" && await ask({ "X-Desktop-Binding-Key": KEY }) === "403 Forbidden");
    await new Promise(r => srv.close(r));
    const { handleRequest } = await import("./src/worker.js");
    const as = async (host, env = { EDITION: "desktop" }) => { const h = new Headers(); const q = { url: "http://localhost:47830/api/nothing-here", method: "GET", headers: { get: (k) => (/^host$/i.test(k) ? host : h.get(k)) } }; const r = await handleRequest(q, env, {}); return r.status; };
    const asked = async (host) => { let reached = false; const env = { EDITION: "desktop", get DB() { reached = true; return undefined; } }; await as(host, env); return reached; };
    ok("the Worker: a web page that got here under another name is turned away before anything is read, whatever address its headers claim", await as("evil.example:47830") === 404 && !(await asked("evil.example:47830")) && !(await asked("localhost.evil.example")));
    ok("…the program's own window isn't", await asked("localhost:47830") && await asked("127.0.0.1:47830") && await asked(null));
  }
  finished = true;
})().catch((e) => { failed++; console.error(e); }).finally(() => { fs.rmSync(tmp, { recursive: true, force: true }); if (!finished) failed++; console.log(failed ? "\nFAILED " + failed : "\nall passed"); process.exit(failed ? 1 : 0); });
