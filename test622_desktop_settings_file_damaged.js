// The desktop program's desktop.json holds the secrets every password is made with. Damaged (a power cut, a bad disk),
// it was taken for a first start: new secrets went over it and nobody's password worked again.
//   A. The real program on a throwaway folder: with desktop.json damaged or gone, its second copy takes its place.
//   B. Neither can be used and there is data: it stops, says so, and changes nothing. A new program still starts.
//   C. What else writes or removes desktop.json keeps the two together.
//   D. The window that says so (desktop/main.js).
process.env.TZ = "UTC";
const fs = require("fs"), os = require("os"), path = require("path");
const { ok } = require("./testlib/check");
const server = require("./desktop/server.js"), R = require("./desktop/recovery.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-settings-file-"));
// Each computer encrypts in its own way, and one can't open what another encrypted.
const keychain = (name) => ({ protect: (s) => Buffer.from(name + ":" + s).toString("base64"), unprotect: (s) => { const t = Buffer.from(s, "base64").toString(); if (!t.startsWith(name + ":")) throw new Error("not this keychain"); return t.slice(name.length + 1); } });
const crypt = keychain("mine"), PASSWORD = "the usual password 1", EMAIL = "pat@example.com";
const logs = [];
const start = (dir, c = crypt) => server.startServer({ dataDir: dir, ...c, log: (m) => logs.push(m) });
const post = async (s, where, body, cookie) => { const r = await fetch(s.url + where, { method: "POST", headers: { "Content-Type": "application/json", Origin: s.url.replace(/\/$/, ""), ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json(), cookie: (r.headers.get("set-cookie") || "").split(";")[0] }; };
const signIn = async (s) => (await post(s, "api/admin-session", { email: EMAIL, key: PASSWORD })).status;
const setUp = async (s, email = EMAIL) => { const a = await post(s, "api/admin-session", { email: "", key: await s.firstRunKey() }); return (await post(s, "api/admin-password", { action: "account", name: "Pat Example", email, next: PASSWORD }, a.cookie)).status; };
const using = async (dir, f, c) => { const s = await start(dir, c); try { return await f(s); } finally { await s.stop(); } };
const main = (dir) => path.join(dir, "desktop.json"), second = (dir) => path.join(dir, "desktop-copy.json");
const text = (f) => { try { return fs.readFileSync(f, "utf8"); } catch (e) { return null; } };
const put = (f, t) => (t === null ? fs.rmSync(f, { force: true }) : fs.writeFileSync(f, t));
const copyOf = (from, name) => { const d = path.join(tmp, name); fs.cpSync(from, d, { recursive: true }); return d; };
const stopped = async (dir, c) => { try { await (await start(dir, c)).stop(); return null; } catch (e) { return e; } };
const all = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !/-shm$/.test(f)).sort().map((f) => { const p = path.join(dir, f); return f + (fs.statSync(p).isFile() && !/-wal$|\.sqlite$/.test(f) ? ":" + fs.readFileSync(p, "base64") : ""); }).join("\n");

(async () => {
  console.log("=== A. desktop.json is damaged ===");
  // (Each case has its own copy of the shop: the sign-in only takes so many tries in a while.)
  const shop = path.join(tmp, "shop");
  ok("(an account is made)", (await using(shop, setUp)) === 200);
  const good = text(main(shop)), secretsNow = (dir) => JSON.parse(crypt.unprotect(JSON.parse(text(main(dir))).secretsProtected));
  const mine = secretsNow(shop);
  ok("there are two of it, the same, readable by this user only", text(second(shop)) === good && [main(shop), second(shop)].every((f) => process.platform === "win32" || (fs.statSync(f).mode & 0o777) === 0o600) && !fs.readdirSync(shop).some((f) => f.endsWith(".tmp")));
  const cfg = JSON.parse(good);
  const ways = { "empty": "", "nothing but zeros": "\0".repeat(good.length), "cut short": good.slice(0, 200), "\"null\"": "null", "a list": "[]", "with its secrets gone": JSON.stringify({ port: cfg.port }),
    "its secrets changed": JSON.stringify({ ...cfg, secretsProtected: "AAAA" + cfg.secretsProtected.slice(4) }), "gone": null };
  for (const [what, t] of Object.entries(ways)) {
    const d = copyOf(shop, "way-" + what.replace(/\W/g, "-")); put(main(d), t); logs.length = 0;
    const r = await using(d, async (s) => [await signIn(s), await s.firstRunKey()]).catch((e) => [e.message]);
    ok(`desktop.json ${what}: the usual password still signs in, no first set-up is offered, and the file is whole again`, r[0] === 200 && r[1] === null && text(main(d)) !== null && JSON.stringify(secretsNow(d)) === JSON.stringify(mine) && text(second(d)) === text(main(d)) && logs.some((m) => /second copy/.test(m)));
  }
  put(second(shop), "half of"); 
  ok("the second copy damaged: nothing is noticed, and it is written again", (await using(shop, signIn)) === 200 && text(second(shop)) === text(main(shop)));
  put(second(shop), null);
  ok("a folder from before there was one gets it at the first start", (await using(shop, signIn)) === 200 && text(second(shop)) === text(main(shop)));

  console.log("\n=== B. Neither can be used ===");
  for (const [what, a, b] of [["both damaged", "\0\0\0", good.slice(0, 90)], ["both gone", null, null], ["one damaged and no second copy yet", "", null], ["neither with secrets in it", "{}", "{}"]]) {
    const d = copyOf(shop, "none-" + what.replace(/ /g, "-")); put(main(d), a); put(second(d), b);
    const was = all(d), e = await stopped(d);
    ok(`${what}: it stops, says what is wrong and what to do, and writes nothing`, !!e && e.code === "SECRETS_UNREADABLE" && e.damaged === true && /desktop\.json/.test(e.message) && /missing or damaged/.test(e.message) && /Nothing was changed/.test(e.message) && all(d) === was);
    ok("…again the next time", (await stopped(d) || {}).damaged === true && all(d) === was);
    if (a !== null) continue;
    put(main(d), good);
    ok("an earlier desktop.json put back: the usual password signs in", (await using(d, signIn)) === 200);
    put(main(d), ""); put(second(d), "");
    server.resetSignIn(d, crypt);
    ok("Reset sign-in, chosen: it opens on the same data and the account is set up again", (await using(d, async (s) => [await signIn(s), !!(await s.firstRunKey()), await setUp(s, "pat.two@example.com")].join())) === "401,true,200");
  }
  // A second copy from before a reset, or this computer's while the data is another's.
  const reset = copyOf(shop, "reset"), before = text(second(reset));
  server.resetSignIn(reset, crypt); await using(reset, (s) => setUp(s, "pat.two@example.com"));
  put(second(reset), before); put(main(reset), "");
  let e = await stopped(reset);
  ok("a second copy whose secrets aren't this data's isn't used: no first set-up over the data", !!e && e.damaged === true && text(second(reset)) === before && text(main(reset)) === "");
  // An install that was once restored, then used with a version from before there was a second copy (it writes only
  // desktop.json): sign-in reset and the account set up again there.
  const olderVersion = async (dir, f) => { const c = text(second(dir)); await f(); put(second(dir), c); };
  const was = copyOf(shop, "restored-then-older"); server.noteRestored(was, crypt); await using(was, async () => {});
  await olderVersion(was, async () => { server.resetSignIn(was, crypt); await using(was, (s) => setUp(s, "pat.two@example.com")); });
  const good2 = text(main(was)); put(main(was), "damaged");
  e = await stopped(was);
  ok("…nor on an install that was once restored: it stops, and the damaged file stays as it is", !!e && e.damaged === true && text(main(was)) === "damaged");
  put(main(was), good2);
  ok("…where nobody is locked out", (await using(was, (s) => s.lockedOutAfterRestore())) === false);
  // Two Admins, of whom only one has set a password again since that reset.
  const pair = copyOf(shop, "two-admins"), users = (dir, sql) => { const p = path.join(dir, "state/d1/miniflare-D1DatabaseObject"), db = new (require("node:sqlite").DatabaseSync)(path.join(p, fs.readdirSync(p).filter((n) => /\.sqlite$/.test(n) && n !== "metadata.sqlite")[0])); try { return sql.startsWith("SELECT") ? db.prepare(sql).all() : db.exec(sql); } finally { db.close(); } };
  const addAdmin = "CREATE TEMP TABLE one AS SELECT * FROM users LIMIT 1; UPDATE one SET id = 2, name = 'Sam Example', email = 'sam@example.com'; INSERT INTO users SELECT * FROM one;";
  users(pair, addAdmin);
  await olderVersion(pair, async () => { server.resetSignIn(pair, crypt); await using(pair, (s) => setUp(s, "pat.two@example.com")); });
  put(main(pair), "damaged"); e = await stopped(pair);
  ok("…nor with two Admins, of whom one still has a password from before the reset", users(pair, "SELECT password FROM users WHERE role = 'admin' AND status = 'active' AND password IS NOT NULL").length === 2 && !!e && e.damaged === true && text(main(pair)) === "damaged");
  // The same two, all in the program that keeps the second copy: an Admin's old password is no reason to stop.
  const twoNow = copyOf(shop, "two-admins-now"); users(twoNow, addAdmin); server.resetSignIn(twoNow, crypt); await using(twoNow, (s) => setUp(s, "pat.two@example.com")); put(main(twoNow), "");
  ok("…but one that was there already is no reason to stop", (await using(twoNow, async (s) => s.lockedOutAfterRestore())) === false);
  const none = copyOf(shop, "no-admin-password"); users(none, "UPDATE users SET password = NULL"); put(main(none), ""); e = await stopped(none);
  ok("data with no Admin's password left in it, which it had: it stops", !!e && e.damaged === true);
  // Reset, opened, and closed before the account was set up: no password was made with the new secrets, but nothing has changed since.
  const early2 = copyOf(shop, "reset-not-set-up"); server.resetSignIn(early2, crypt); await using(early2, async () => {}); put(main(early2), "");
  ok("sign-in reset, the account not set up yet, then damaged: the second copy is used and set-up goes on", (await using(early2, async (s) => [!!(await s.firstRunKey()), await setUp(s, "pat.two@example.com")].join())) === "true,200");
  // A backup restored without its key: nobody here can sign in, as before the damage.
  const locked = copyOf(shop, "restored-no-key"); fs.rmSync(path.join(locked, "state"), { recursive: true }); 
  const others = path.join(tmp, "others"); await using(others, (s) => setUp(s, "other@example.com")); fs.cpSync(path.join(others, "state"), path.join(locked, "state"), { recursive: true });
  server.noteRestored(locked, crypt); await using(locked, async () => {}); put(main(locked), "");
  ok("a restored backup nobody here can sign in to: as it was, and no first set-up is offered", (await using(locked, async (s) => [await s.firstRunKey(), await s.lockedOutAfterRestore()].join())) === ",true");
  // A key changed with the older version isn't in the second copy: when it was written is told.
  const shippo = copyOf(shop, "older-shippo"); await olderVersion(shippo, async () => server.setShippoKey(shippo, "shippo_test_9", crypt)); put(main(shippo), ""); logs.length = 0;
  const wrote = fs.statSync(second(shippo)).mtime.toISOString();
  ok("the second copy in use: when it was written, and what may be out of date", (await using(shippo, async (s) => s.copyFrom)) === wrote && logs.some((m) => m.includes(wrote) && /Shippo key, mailbox, supplier connections or recovery key/.test(m)) && (await using(shippo, async (s) => s.copyFrom)) === null);

  const theirs = path.join(tmp, "theirs"), here = path.join(tmp, "here");
  await using(theirs, setUp, keychain("theirs")); await using(here, (s) => setUp(s, "other@example.com"));
  fs.rmSync(path.join(here, "state"), { recursive: true }); fs.cpSync(path.join(theirs, "state"), path.join(here, "state"), { recursive: true }); fs.copyFileSync(main(theirs), main(here));
  e = await stopped(here);
  ok("another computer's folder copied over this one's: it stops there too", !!e && e.code === "SECRETS_UNREADABLE" && text(main(here)) === text(main(theirs)));

  const fresh = path.join(tmp, "fresh");
  ok("a new program starts, and has its secrets saved before there is any data", await using(fresh, async (s) => !!(await s.firstRunKey()) && s.migrations.isNew));
  const early = path.join(tmp, "early"); fs.mkdirSync(early); put(main(early), "");
  ok("…also with a damaged desktop.json and no data", (await using(early, setUp)) === 200);
  const half = path.join(tmp, "half"); await using(half, async () => {}); put(main(half), null); put(second(half), null);
  ok("a first start that was cut off, with nobody's account in it yet, goes on", (await using(half, setUp)) === 200);
  const empty = path.join(tmp, "no-tables"); fs.mkdirSync(path.join(empty, "state/d1/miniflare-D1DatabaseObject"), { recursive: true });
  for (const f of fs.readdirSync(path.join(half, "state/d1/miniflare-D1DatabaseObject")).filter((n) => /\.sqlite$/.test(n) && n !== "metadata.sqlite")) {
    const db = new (require("node:sqlite").DatabaseSync)(path.join(empty, "state/d1/miniflare-D1DatabaseObject", f)); db.exec("CREATE TABLE x (y); DROP TABLE x"); db.close();
  }
  ok("…and one cut off before its tables were made", (await using(empty, setUp)) === 200);
  const both2 = copyOf(shop, "all-damaged"), d1 = path.join(both2, "state/d1/miniflare-D1DatabaseObject"); put(main(both2), ""); put(second(both2), "");
  for (const f of fs.readdirSync(d1)) fs.writeFileSync(path.join(d1, f), "not a database at all, but there is something here".repeat(200));
  ok("the settings and the database both damaged: it doesn't open, and no new secrets are written", !!(await stopped(both2)) && text(main(both2)) === "" && text(second(both2)) === "");

  console.log("\n=== C. The two stay together ===");
  const w = copyOf(shop, "writes"), both = () => text(main(w)) === text(second(w)) && !!text(main(w));
  server.setShippoKey(w, "shippo_test_1", crypt); const one = both();
  server.recordBackup(w, crypt); server.noteRecoveryKeyShown(w, crypt); server.changeRecoveryKey(w, crypt); const two = both();
  server.setAutoSignIn(w, { email: EMAIL, password: PASSWORD }, crypt); const three = both(); server.noteRestored(w, crypt); const four = both();
  server.resetSignIn(w, crypt);
  ok("every change is written to both", one && two && three && four && both());
  put(main(w), "");
  ok("damaged while the program is open: the next change starts from the second copy", (server.setSupplierConnections(w, true, crypt), both() && secretsNow(w).SHIPPO_API_KEY === "shippo_test_1" && JSON.parse(text(main(w))).supplierConnections === true));
  // A second copy that can't be written must not go on holding the secrets from before.
  put(second(w), null); fs.mkdirSync(path.join(second(w), "in the way"), { recursive: true });
  server.setShippoKey(w, null, crypt);
  ok("a second copy that can't be written is taken away, and the change still counts", !fs.existsSync(second(w)) && !("SHIPPO_API_KEY" in secretsNow(w)));
  fs.mkdirSync(main(w) + ".tmp"); const kept = text(main(w)); let threw = false;
  try { server.setShippoKey(w, "shippo_test_2", crypt); } catch (err) { threw = true; }
  fs.rmSync(main(w) + ".tmp", { recursive: true, force: true });
  ok("desktop.json that can't be written: an error, and the file as it was", threw && text(main(w)) === kept);
  // A restore cut off: both go back.
  const a = copyOf(shop, "restoring"), b = copyOf(theirs, "backed-up"), from = server.copyState(b, path.join(tmp, "usb", "b"), keychain("theirs")), check = async () => "";
  put(main(a), "");   // damaged while the program was open
  const done = await server.restoreChecked(a, from, { ...crypt, check });
  server.adoptSecrets(a, server.openWithKey(from, server.recoveryKey(b, keychain("theirs")).key), done.aside, crypt);
  const changed = secretsNow(a).PASSWORD_PEPPER !== mine.PASSWORD_PEPPER;
  ok("a restore cut off after its secrets were saved: both files go back with the data", changed && server.putBackUnfinished(a) && text(main(a)) === text(second(a)) && JSON.stringify(secretsNow(a)) === JSON.stringify(mine) && (await using(a, signIn)) === 200);
  const wiped = copyOf(shop, "wiped"); fs.writeFileSync(second(wiped) + ".tmp", good);
  server.wipeData(wiped, { keepPasswords: true, ...crypt });
  ok("Start fresh, keeping the passwords: the same new secrets in both", text(main(wiped)) === text(second(wiped)) && secretsNow(wiped).PASSWORD_PEPPER !== mine.PASSWORD_PEPPER && !fs.existsSync(second(wiped) + ".tmp"));
  server.wipeData(wiped);
  ok("…deleting everything: neither is left", !fs.readdirSync(wiped).some((f) => /desktop|unfinished/.test(f)));
  ok("neither is in a backup", !fs.readdirSync(from).some((f) => /^desktop/.test(f)) && fs.existsSync(path.join(from, R.RECOVERY_FILE)));

  console.log("\n=== D. The window ===");
  const src = fs.readFileSync(path.join(__dirname, "desktop/main.js"), "utf8"), i = src.indexOf("  try { await start(); }\n  catch (e) {"), j = src.indexOf("  setUpSession();\n", i);
  const opening = async (err, response) => {
    const seen = { boxes: [], reset: 0, starts: 0, exit: null };
    const run = new Function("d", "const { start, dialog, dataDir, resetSignIn, crypt, app, log, logFile } = d; return (async () => {\n" + src.slice(i, j) + "\nreturn 'opened'; })();");
    seen.end = await run({ start: async () => { if (!seen.starts++) throw err; }, dialog: { showMessageBox: async (o) => { seen.boxes.push(o); return { response }; }, showErrorBox: () => {} }, dataDir: "/data", resetSignIn: () => { seen.reset++; }, crypt: () => ({}), app: { exit: (n) => { seen.exit = n; } }, log: () => {}, logFile: { file: "" } });
    return seen;
  };
  const lost = await stopped((() => { const d = copyOf(shop, "window"); put(main(d), ""); put(second(d), ""); return d; })());
  let seen = await opening(lost, 1);
  ok("it says the settings file is damaged, what to do first, what a reset costs; Quit is what Enter does, and changes nothing", /settings file is missing or damaged/.test(seen.boxes[0].message) && /earlier desktop\.json/.test(seen.boxes[0].detail) && /every password stops working/.test(seen.boxes[0].detail) && seen.boxes[0].defaultId === 1 && seen.reset === 0 && seen.exit === 0 && seen.end !== "opened");
  seen = await opening(lost, 0);
  ok("Reset sign-in and open", seen.reset === 1 && seen.end === "opened");
  seen = await opening(Object.assign(new Error("x"), { code: "SECRETS_UNREADABLE" }), 1);
  ok("secrets this computer can't open are still told apart", /can't read its saved sign-in secret on this computer/.test(seen.boxes[0].message) && /copied from another computer/.test(seen.boxes[0].detail));
  const said = src.slice(src.indexOf("  if (server.copyFrom)"), src.indexOf("\n", src.indexOf("  if (server.copyFrom)"))), boxes = [];
  const show = (copyFrom) => new Function("server", "dialog", "win", said)({ copyFrom }, { showMessageBox: (w, o) => boxes.push(o) }, {});
  show(null); show("2026-05-04T03:02:01.000Z");
  ok("the second copy used: the window says so once, and what to check", boxes.length === 1 && /second copy was used/.test(boxes[0].message) && /2026/.test(boxes[0].detail) && /Shippo key/.test(boxes[0].detail) && /mailbox/.test(boxes[0].detail) && /recovery key/.test(boxes[0].detail));
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(process.exitCode || 0); });
