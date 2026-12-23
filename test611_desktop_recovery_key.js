// The desktop program's recovery key (desktop/recovery.js) and the check of a backup before it is restored.
// A backup's passwords are keyed with secrets that stay on the computer it was made on, so a backup used to open nowhere
// else. Now each backup carries them sealed with one key the owner prints or saves.
//   A. The key and the seal.
//   B. The real program on two data folders, as two computers: an account made on one, a backup, restored on the other with
//      the key, and a real sign-in there with the usual password.
//   C. Damaged backups are refused, by the program's own database engine, with nothing moved.
//   D. The windows (desktop/main.js), with Electron stood in for.
process.env.TZ = "UTC";
const fs = require("fs"), os = require("os"), path = require("path");
const { JSDOM } = require("jsdom");
let failed = 0, finished = false;
const ok = (label, cond, got) => { if (!cond) failed++; console.log(label + ": " + !!cond); if (!cond && got !== undefined) console.log("   got " + JSON.stringify(got)); };
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const R = require("./desktop/recovery.js"), server = require("./desktop/server.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-recovery-"));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise(r => setTimeout(r, 5)); return f(); };

(async () => {
  console.log("=== A. The key and the seal ===");
  const key = R.newRecoveryKey(), SECRETS = { PASSWORD_PEPPER: "pepper", PROXY_ADMIN_PASSPHRASE: "phrase", VENDOR_CREDENTIALS_KEY: "vendor", SIGNING_SECRET: "sign" };
  ok("25 letters and digits, a new one each time, shown in fives", /^[0-9A-HJKMNP-TV-Z]{25}$/.test(key) && key !== R.newRecoveryKey() && /^(\w{5}-){4}\w{5}$/.test(R.showKey(key)));
  ok("typed in lower case, with spaces or dashes, and O for 0 or l for 1, it is the same key", R.readKey(" abcde-fghjk mnpqr stvwx-yzO1l ") === "ABCDEFGHJKMNPQRSTVWXYZ011" && R.readKey(R.showKey(key).toLowerCase()) === key);
  ok("one that can't be a key isn't taken for one", R.readKey("ABCDE") === "" && R.readKey("") === "" && R.readKey(null) === "" && R.readKey("U".repeat(25)) === "");
  const sealed = R.seal({ ...SECRETS, SMTP_PASSWORD: "mailbox", SHIPPO_API_KEY: "shippo" }, key);
  ok("the key opens the seal: the four sign-in secrets, and nothing else", same(R.open(sealed, key), SECRETS));
  ok("another key doesn't", R.open(sealed, R.newRecoveryKey()) === null);
  ok("a changed file doesn't open, nor one with a shortened tag, nor nonsense", R.open({ ...sealed, data: Buffer.from("x" + sealed.data).toString("base64") }, key) === null && R.open({ ...sealed, tag: "AAAA" }, key) === null && R.open({}, key) === null);
  ok("nothing in it can be read without the key", ![...Object.values(SECRETS), key, "mailbox"].some(v => JSON.stringify({ ...sealed, about: "" }).includes(v)));
  ok("sealed twice, it looks different each time", R.seal(SECRETS, key).data !== sealed.data);
  ok("its mark says only whether these are the same secrets", R.secretsMark(SECRETS) === sealed.mark && R.secretsMark({ ...SECRETS, PROXY_ADMIN_PASSPHRASE: "other" }) !== sealed.mark && R.secretsMark({ ...SECRETS, PASSWORD_PEPPER: "other" }) !== sealed.mark);
  const page = R.recoveryPage(key, "1/2/2027");
  ok("the page to print has the key, what it's for, and no script or link", page.includes(R.showKey(key)) && /another computer/.test(page) && !/<script|src=|href=/.test(page));

  console.log("\n=== B. Two computers ===");
  // Each "computer" encrypts its desktop.json its own way, as two keychains would.
  const keychain = (name) => ({ protect: (s) => Buffer.from(name + ":" + s).toString("base64"), unprotect: (s) => { const t = Buffer.from(s, "base64").toString(); if (!t.startsWith(name + ":")) throw new Error("not this keychain"); return t.slice(name.length + 1); } });
  const one = { dir: path.join(tmp, "one"), crypt: keychain("one") }, two = { dir: path.join(tmp, "two"), crypt: keychain("two") };
  const startOn = (c) => server.startServer({ dataDir: c.dir, ...c.crypt });
  const post = async (s, where, body, cookie) => { const r = await fetch(s.url + where, { method: "POST", headers: { "Content-Type": "application/json", Origin: s.url.replace(/\/$/, ""), ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json(), cookie: (r.headers.get("set-cookie") || "").split(";")[0] }; };
  const account = async (s, email, password) => { const a = await post(s, "api/admin-session", { email: "", key: await s.firstRunKey() }); return post(s, "api/admin-password", { action: "account", name: "Pat Example", email, next: password }, a.cookie); };
  const signIn = (s, email, password) => post(s, "api/admin-session", { email, key: password });
  const [s1, s2] = await Promise.all([startOn(one), startOn(two)]);
  let bindings;
  try {
    const made = await account(s1, "pat@example.com", "the usual password 1"), other = await account(s2, "new@example.com", "another password 22");
    ok("(an account on each)", made.status === 200 && other.status === 200, [made, other]);
    ok("(the first signs in on its own computer)", (await signIn(s1, "pat@example.com", "the usual password 1")).status === 200);
    bindings = await s1.mf.getBindings("app");
  } finally { await Promise.all([s1.stop(), s2.stop()]); }
  const rk = server.recoveryKey(one.dir, one.crypt);
  ok("the program has a recovery key from its first start, not shown yet", R.readKey(rk.key) === rk.key && rk.shown === false);
  ok("…which the Worker never gets", !Object.values(bindings).includes(rk.key) && !("RECOVERY_KEY" in bindings));
  server.noteRecoveryKeyShown(one.dir, one.crypt);
  ok("…and remembers once it has been shown", server.recoveryKey(one.dir, one.crypt).shown === true);
  const backup = server.copyState(one.dir, path.join(tmp, "usb", "backup"), one.crypt), json = fs.readFileSync(path.join(backup, R.RECOVERY_FILE), "utf8");
  ok("a backup has the secrets, sealed", !!R.open(JSON.parse(json), rk.key) && !json.includes(rk.key));
  ok("on its own computer it needs no key; on another it does", server.recoveryNeeded(one.dir, backup, one.crypt) === "same" && server.recoveryNeeded(two.dir, backup, two.crypt) === "key");
  ok("a wrong key, or half a key, says so", /doesn't open this backup/.test(server.openWithKey(backup, R.newRecoveryKey()).message) && /25 letters/.test(server.openWithKey(backup, "abc").message));
  const restoreOn = async (c, from, opened) => { const put = await server.restoreChecked(c.dir, from, c.crypt), theirs = opened || put.earlier; if (theirs) server.adoptSecrets(c.dir, theirs, put.aside, c.crypt); server.noteRestored(c.dir, c.crypt); return put; };
  const opened = server.openWithKey(backup, R.showKey(rk.key).toLowerCase());
  const twoKey = server.recoveryKey(two.dir, two.crypt).key, put = await restoreOn(two, backup, opened);
  ok("the sealed file isn't copied into the data", !fs.existsSync(path.join(two.dir, "state", R.RECOVERY_FILE)));
  let s = await startOn(two);
  try {
    const yes = await signIn(s, "pat@example.com", "the usual password 1");
    ok("restored on the other computer, the usual password signs in", yes.status === 200 && yes.body.user && yes.body.user.email === "pat@example.com", yes);
    ok("…a wrong one doesn't, and neither does that computer's old account", (await signIn(s, "pat@example.com", "wrong password 123")).status === 401 && (await signIn(s, "new@example.com", "another password 22")).status === 401);
    ok("…and the program doesn't offer a first set-up over the restored data", (await s.firstRunKey()) === null && (await s.lockedOutAfterRestore()) === false);
  } finally { await s.stop(); }
  ok("the same key goes on being the key there", server.recoveryKey(two.dir, two.crypt).key === rk.key && server.recoveryKey(two.dir, two.crypt).shown === true && twoKey !== rk.key);
  ok("what was there before is sealed with that computer's own key, and needs none there", !!server.openWithKey(put.aside, twoKey).secrets && !!server.openWithKey(put.aside, rk.key).message && server.recoveryNeeded(two.dir, put.aside, two.crypt) === "same");
  const back = await restoreOn(two, put.aside);
  s = await startOn(two);
  try { ok("…so that can be gone back to, with its own password", (await signIn(s, "new@example.com", "another password 22")).status === 200); }
  finally { await s.stop(); }
  ok("…and its own recovery key again", server.recoveryKey(two.dir, two.crypt).key === twoKey);
  // A copy the other computer's data was kept in, as an older program left it: no recovery.json, whose it is shows in its Admins' passwords.
  fs.rmSync(path.join(back.aside, R.RECOVERY_FILE));
  await restoreOn(two, back.aside);
  bindings = null; s = await startOn(two);
  try {
    ok("a copy with no sealed secrets, made here under earlier ones, signs in too", (await signIn(s, "pat@example.com", "the usual password 1")).status === 200);
    bindings = await s.mf.getBindings("app");
  } finally { await s.stop(); }
  ok("the Worker never gets the earlier secrets", !("EARLIER_SECRETS" in bindings) && !JSON.stringify(Object.values(bindings).filter(v => typeof v === "string")).includes(twoKey));
  // The power goes while a restore is changing places: the next start puts everything back.
  const held = fs.readFileSync(path.join(two.dir, "desktop.json"), "utf8"), cutOff = await server.restoreChecked(two.dir, backup, two.crypt);
  fs.renameSync(path.join(two.dir, "state"), path.join(two.dir, "state.restoring"));
  s = await startOn(two);
  try { ok("cut off between the two moves: the next start is on the data there was, and says so", s.putBack === true && !s.migrations.isNew && (await signIn(s, "pat@example.com", "the usual password 1")).status === 200); }
  finally { await s.stop(); }
  ok("…with nothing left of it", !fs.existsSync(cutOff.aside) && !fs.existsSync(path.join(two.dir, "state.restoring")) && !fs.existsSync(path.join(two.dir, "restore-unfinished.json")) && JSON.parse(held).secretsProtected.length > 0);
  const old = path.join(tmp, "old"); fs.cpSync(backup, old, { recursive: true }); fs.rmSync(path.join(old, R.RECOVERY_FILE));
  ok("a backup from before there was a key: none is asked for", server.recoveryNeeded(two.dir, old, two.crypt) === "none");
  server.wipeData(one.dir, { keepPasswords: true, ...one.crypt });
  ok("Start fresh keeping the passwords: the program gets a key of its own, and the backups made before still need none here", server.recoveryKey(one.dir, one.crypt).key !== rk.key && server.recoveryKey(one.dir, one.crypt).shown === false &&
    server.recoveryNeeded(one.dir, backup, one.crypt) === "same");

  console.log("\n=== C. A damaged backup ===");
  const inD1 = (dir) => fs.readdirSync(path.join(dir, "d1"), { recursive: true }).map(f => path.join(dir, "d1", String(f))).filter(f => fs.statSync(f).isFile());
  const files = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).filter(f => fs.statSync(path.join(dir, f)).isFile()).sort().map(f => f + ":" + fs.statSync(path.join(dir, f)).size).join("|");
  const copyOf = (from, name, how) => { const d = path.join(tmp, name); fs.cpSync(from, d, { recursive: true }); how(d); return d; };
  const journal = (dir) => inD1(dir).filter(f => /-wal$/.test(f)).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
  const cutTo = (f, part) => fs.truncateSync(f, Math.floor(fs.statSync(f).size * part));
  const before = files(path.join(two.dir, "state")), refusal = async (from) => { try { await server.restoreChecked(two.dir, from); return "restored"; } catch (e) { return e.message; } };
  const refused = async (what, dir, why) => { const said = await refusal(dir);
    ok(what + ": refused, and the data is untouched", said.startsWith("The backup was not restored, and your data is unchanged: that backup ") && why.test(said) && files(path.join(two.dir, "state")) === before && !fs.existsSync(path.join(two.dir, "state.restoring")), said); };
  // The latest changes are in the journal beside the database: SQLite opens one with its end missing as older data.
  const short = copyOf(backup, "short", (d) => cutTo(journal(d), 0.9));
  ok("(a database with the end of its journal missing opens without a word)", (await server.checkDatabase(copyOf(short, "short2", () => {}))) === "");
  await refused("the end of its journal missing", short, /part of its database is missing or changed/);
  await refused("the journal gone", copyOf(backup, "gone", (d) => fs.rmSync(journal(d))), /part of its database is missing or changed/);
  // Backups from before that was written down, with the data in the database file itself: the engine's own check.
  const SQL = await require("sql.js")(), raw = new SQL.Database();
  raw.run("CREATE TABLE orgs (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE orders (id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX o ON orders (name);");
  for (let i = 0; i < 3000; i++) raw.run("INSERT INTO orders (name) VALUES (?)", ["order " + i + " for an invented customer with a long enough name"]);
  const bytes = Buffer.from(raw.export());
  raw.run("INSERT INTO d1_migrations (name) VALUES ('9999_from_the_future.sql')");
  const later = Buffer.from(raw.export());
  const older = (name, data) => copyOf(old, name, (d) => { const main = journal(d).replace(/-wal$/, ""); for (const f of [main + "-wal", main + "-shm"]) fs.rmSync(f, { force: true }); fs.writeFileSync(main, data); });
  ok("(an older backup that is whole passes)", (await server.checkDatabase(older("whole", bytes))) === "");
  await refused("an older backup cut short", older("cut", bytes.subarray(0, Math.floor(bytes.length / 2))), /damaged: its database/);
  const holes = Buffer.from(bytes); for (let at = 8192; at < holes.length; at += 16384) holes.fill(0x5a, at, at + 2048);
  await refused("one overwritten in places", older("holes", holes), /damaged: its database/);
  await refused("one that isn't a database at all", older("text", Buffer.from("this is not a database, ".repeat(500))), /damaged: its database/);
  await refused("one from a newer version of the program", older("later", later), /made by a newer version of OpenDecoDesk\. Update this program first/);
  const blank = path.join(tmp, "blank"); fs.mkdirSync(path.join(blank, "d1"), { recursive: true }); fs.writeFileSync(path.join(blank, "d1", "other.sqlite"), "x");
  await refused("a folder whose database isn't OpenDecoDesk's", blank, /is empty, or isn't OpenDecoDesk's/);
  ok("the whole one passes", (await server.checkDatabase(old)) === "");

  console.log("\n=== D. The windows ===");
  const main = read("desktop/main.js"), cut = (from, to) => { const i = main.indexOf(from), j = main.indexOf(to, i); if (i < 0 || j < 0) throw new Error("main.js has no " + from); return main.slice(i, j); };
  const showing = (answers, over = {}) => {
    const seen = { boxes: [], copied: "", printed: 0, noted: 0, logs: [] }, out = path.join(tmp, "key.pdf");
    const show = new Function("d", "const { dialog, win, app, path, fs, dataDir, crypt, recoveryKey, noteRecoveryKeyShown, renderPdf, printPage, clipboard, log, showKey, recoveryPage } = d;\n" + cut("async function showRecoveryKey()", "// Asks for the recovery key") + "\nreturn showRecoveryKey;")({
      dialog: { showMessageBox: async (w, o) => { seen.boxes.push(o); return { response: answers[seen.boxes.length - 1] ?? 3 }; }, showSaveDialog: async () => (over.noFile ? { canceled: true } : { filePath: out }) },
      win: {}, app: { getPath: () => tmp }, path, fs, dataDir: tmp, crypt: () => ({}), recoveryKey: () => (over.none ? null : { key, shown: false }), noteRecoveryKeyShown: () => { seen.noted++; },
      renderPdf: async (html) => { if (over.pdfFails) throw new Error("no room"); return Buffer.from(html); }, printPage: async () => { seen.printed++; return over.noPrinter ? "It wasn't printed." : ""; }, clipboard: { writeText: (t) => { seen.copied = t; } }, log: (m) => seen.logs.push(m), showKey: R.showKey, recoveryPage: R.recoveryPage });
    return show().then(() => ({ ...seen, out }));
  };
  let v = await showing([0, 1, 2, 3]);
  ok("it shows the key, and saves, prints and copies it until Done", v.boxes.length === 4 && v.boxes[0].message.includes(R.showKey(key)) && fs.readFileSync(v.out, "utf8").includes(R.showKey(key)) && v.printed === 1 && v.copied === R.showKey(key) && v.noted === 4);
  v = await showing([0, 3], { noFile: true }); ok("no file chosen: back to the key, nothing noted for that", v.boxes.length === 2 && v.noted === 1);
  v = await showing([1, 3], { noPrinter: true }); ok("not printed: it says so", /wasn't printed/.test(v.boxes[1].detail) && v.noted === 1);
  v = await showing([0, 3], { pdfFails: true }); ok("a file that can't be written: it says why", /That didn't work: no room/.test(v.boxes[1].detail) && !v.logs.join().includes(key));
  v = await showing([], { none: true }); ok("no key yet: it says so", /no recovery key yet/.test(v.boxes[0].message));

  // The window that asks: main.js's own code and page, and recovery-preload.js, in a stand-in window.
  const asking = () => {
    let handler = null; const shown = {};
    class BrowserWindow { constructor(o) { shown.options = o; shown.win = this; this.webContents = { id: 77 }; this.on = (ev, f) => { this.closed = f; }; this.gone = false; this.isDestroyed = () => this.gone; this.close = () => { if (!this.gone) { this.gone = true; this.closed(); } };
      this.loadURL = (u) => { shown.dom = new JSDOM(decodeURIComponent(u.slice(u.indexOf(",") + 1)), { url: "http://localhost/" }); shown.dom.window.document.dispatchEvent(new shown.dom.window.Event("x"));
        new Function("require", "window", "document", read("desktop/recovery-preload.js"))(() => ({ ipcRenderer: { invoke: async (ch, a) => handler({ sender: { id: 77 } }, a) } }), shown.dom.window, shown.dom.window.document);
        shown.dom.window.dispatchEvent(new shown.dom.window.Event("DOMContentLoaded")); }; } }
    const ask = new Function("d", "const { BrowserWindow, win, path, __dirname, ipcMain, openWithKey } = d;\n" + cut("let recoveryAsk = null;", "\n// Back up, Restore, Reset") + "\nreturn askRecoveryKey;")({
      BrowserWindow, win: null, path, __dirname: "/program", ipcMain: { handle: (ch, f) => { handler = f; } }, openWithKey: server.openWithKey });
    const answer = ask(backup);
    return { shown, answer, el: (id) => shown.dom.window.document.getElementById(id), handler: (...a) => handler(...a) };
  };
  let w = asking();
  ok("the asking window can run nothing of its own", w.shown.options.webPreferences.sandbox && w.shown.options.webPreferences.contextIsolation && !w.shown.options.webPreferences.nodeIntegration && /default-src 'none'/.test(w.shown.dom.serialize()) && !w.shown.dom.window.document.querySelector("script"));
  ok("another page can't answer for it", (await w.handler({ sender: { id: 5 } }, { without: true })) === null && !w.shown.win.gone);
  const type = (x, text) => { x.el("key").value = text; x.el("form").dispatchEvent(new x.shown.dom.window.Event("submit", { cancelable: true })); };
  type(w, "ABC"); await until(() => /25 letters/.test(w.el("msg").textContent));
  ok("a key that can't be right: it says so and stays open", /25 letters/.test(w.el("msg").textContent) && !w.shown.win.gone && !w.el("go").disabled);
  type(w, R.showKey(rk.key));
  const got = await w.answer;
  ok("the right key: the window closes and hands over what it opened", got.key === rk.key && got.secrets.PASSWORD_PEPPER && w.shown.win.gone);
  w = asking(); w.el("without").click(); ok("\"I don't have the key\" goes on without it", same(await w.answer, { without: true }));
  w = asking(); w.el("cancel").click(); ok("Cancel stops", (await w.answer) === null);
  w = asking(); w.shown.win.close(); ok("…and so does closing the window", (await w.answer) === null);
  finished = true;
})().catch((e) => { failed++; console.error(e); }).finally(() => { fs.rmSync(tmp, { recursive: true, force: true }); if (!finished) failed++; console.log(failed ? "\nFAILED " + failed : "\nall passed"); process.exit(failed ? 1 : 0); });
