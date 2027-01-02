// The desktop program and database updates (desktop/server.js, desktop/migrate.js), on the real program with throwaway
// data folders. "A newer version" is this one with migrations added, "an older version" this one with its last ones gone.
//   A. An update that fails is tried again at every start: one copy of the data for all the tries, the one from before
//      the first, which stays until an update has gone through. A copy serves again only while the data is as it was left.
//   B. An older program doesn't open data a newer one has updated, and changes nothing.
process.env.TZ = "UTC";
const fs = require("fs"), os = require("os"), path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { ok } = require("./testlib/check");
// The program is started dozens of times here, one after another: on a slow computer that came to over the five minutes a
// file gets (run-tests.sh). So the checks are in three groups that share no folder, each a run of this file, side by side.
if (!process.argv[2]) {
  const groups = ["1", "2", "3"].map((n) => new Promise((done) => {
    let out = "";
    const run = require("child_process").spawn(process.execPath, [__filename, "group", n], { stdio: ["ignore", "pipe", "pipe"] });
    for (const from of [run.stdout, run.stderr]) from.setEncoding("utf8").on("data", (d) => { out += d; });
    run.on("error", (e) => { out += String(e) + "\n"; done({ out, ended: false }); }).on("close", (code) => done({ out, ended: code === 0 && /: true$/m.test(out) }));
  }));
  Promise.all(groups).then((all) => all.forEach(({ out, ended }, i) => { process.stdout.write(out); ok(`group ${i + 1} of ${all.length} ran to its end`, ended); }));
  return;
}
const migrateFile = require("./desktop/migrate.js"), realSources = migrateFile.readSources;
let change = (all) => all;
migrateFile.readSources = (root) => { const s = realSources(root); return { ...s, migrations: change(s.migrations) }; };
const server = require("./desktop/server.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-update-copies-"));
const GOOD = { name: "0900_first.sql", sql: "CREATE TABLE update_first (x TEXT);" };
const BAD = { name: "0901_second.sql", sql: "ALTER TABLE no_such_table_here ADD COLUMN y TEXT;" };
const FIXED = { name: "0901_second.sql", sql: "CREATE TABLE update_second (x TEXT);" };
const as = (...extra) => { change = (all) => all.concat(extra); };
const older = () => { change = (all) => all.slice(0, -2); };
// Run again by itself, below, as a program that is killed at a given moment of a failing update.
if (process.argv[2] === "killed") {
  const [, , , dataDir, moment] = process.argv, die = () => { require("child_process").spawnSync("pkill", ["-9", "-P", String(process.pid)]); process.kill(process.pid, "SIGKILL"); },   // with the database's own process
    rename = fs.renameSync, realMigrate = migrateFile.migrate;
  as(BAD);
  const server = () => { delete require.cache[require.resolve("./desktop/server.js")]; return require("./desktop/server.js"); };
  if (moment === "copying") fs.cpSync = (from, to) => { fs.mkdirSync(path.join(to, "d1"), { recursive: true }); fs.writeFileSync(path.join(to, "d1", "half.sqlite"), "half"); die(); };
  fs.renameSync = (from, to) => { rename(from, to); if ((moment === "first named" && /-first$/.test(to)) || (moment === "copied" && /before-update-[\d_-]+$/.test(to))) die(); };
  migrateFile.migrate = async (...a) => { if (moment !== "updating") die(); try { await realMigrate(...a); } catch (e) { /* as far as it got */ } die(); };
  server().startServer({ dataDir }).then(() => process.exit(1), (e) => { console.error(e); process.exit(1); });
  return;
}
const inGroup = (n) => process.argv[3] === String(n), copyFiles = fs.cpSync;
const logs = [];
const start = (dataDir) => server.startServer({ dataDir, log: (m) => logs.push(m) });
const why = async (dataDir) => { try { await (await start(dataDir)).stop(); return ""; } catch (e) { return String(e && e.message); } };
const copies = (dataDir) => { try { return fs.readdirSync(path.join(dataDir, "backups")).filter((n) => n.startsWith("before-update-")).sort(); } catch (e) { return []; } };
// Reads (or, with `run`, changes) the database of a state folder or a copy of one, straight from its file. Read in a copy:
// opening it there would write in it.
const database = (stateDir, sql, run) => {
  const look = path.join(tmp, "look"); fs.rmSync(look, { recursive: true, force: true });
  if (!run) fs.cpSync(path.join(stateDir, "d1"), path.join(look, "d1"), { recursive: true });
  const d1 = path.join(run ? stateDir : look, "d1"), file = fs.readdirSync(d1, { recursive: true }).map((f) => path.join(d1, String(f))).filter((f) => f.endsWith(".sqlite") && !/metadata/.test(f))[0];
  const db = new DatabaseSync(file);
  try { return run ? db.exec(sql) : db.prepare(sql).all(); } finally { db.close(); }
};
const tables = (stateDir) => database(stateDir, "SELECT name FROM sqlite_master WHERE name LIKE 'update_%'").map((r) => r.name).sort().join();
const shops = (stateDir) => database(stateDir, "SELECT name FROM orgs ORDER BY orgId").map((r) => r.name).join();
const addShop = (dataDir, id) => database(path.join(dataDir, "state"), `INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('${id}', '${id}', 'Shop ${id}', 't', 't')`, true);
const mark = (dataDir, name) => { fs.cpSync(path.join(dataDir, "state"), path.join(dataDir, "backups", name), { recursive: true }); };
const shift = (ms) => new Date(Date.now() + ms).toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
const tick = () => new Promise((r) => setTimeout(r, 1100));   // the copies are named by the second

(async () => {
  if (inGroup(1)) {
  console.log("=== A. An update that keeps failing ===");
  const shop = path.join(tmp, "shop"), state = path.join(shop, "state");
  as();
  ok("(a new program starts and makes no copy)", (await why(shop)) === "" && copies(shop).length === 0);
  addShop(shop, "a1");
  as(GOOD, BAD);
  const said = await why(shop), first = copies(shop);
  ok("a newer version whose second migration fails doesn't start, and says which", /failed at 0901_second\.sql/.test(said));
  ok("…the data was copied before it began, as it was", first.length === 1 && tables(path.join(shop, "backups", first[0])) === "" && shops(path.join(shop, "backups", first[0])) === "Shop a1" && tables(state) === "update_first");
  for (let i = 0; i < 3; i++) { await tick(); await why(shop); }
  ok("opened three more times, it fails each time and makes no more copies", copies(shop).join() === first.join());
  ok("…and the log says where the data from before is", logs.some((m) => m.includes(first[0]) && /isn't copied again/.test(m)));
  // Copies with later names, as a program from before this made at each try.
  for (const s of [5, 6, 7, 8]) mark(shop, "before-update-" + shift(s * 1000));
  as(GOOD, FIXED);
  ok("once a version with it mended goes through, the copy from before the first try is still there", (await why(shop)) === "" && tables(state) === "update_first,update_second" && copies(shop).includes(first[0]) && copies(shop).length === 3);
  ok("…and nothing is left waiting", !fs.existsSync(path.join(shop, "update-unfinished.json")));
  ok("…it still starts, copying nothing", (await why(shop)) === "" && copies(shop).length === 3);

  const third = { name: "0902_third.sql", sql: "CREATE TABLE update_third (x TEXT);" };
  const gone = path.join(tmp, "two"), goneState = path.join(gone, "state");
  as(); await why(gone); addShop(gone, "b1");
  as(BAD); await why(gone);
  const before = copies(gone);
  as(); await tick();
  ok("a first migration that fails leaves data the version before still opens", before.length === 1 && (await why(gone)) === "");
  addShop(gone, "b2"); await tick();
  as(BAD); await why(gone);
  const now = copies(gone);
  ok("…after working in it, the next try copies the data again, with the new work in it", now.length === 2 && now[0] === before[0] + "-first" && shops(path.join(gone, "backups", now[1])) === "Shop b1,Shop b2");
  await tick(); await why(gone);
  ok("…once", copies(gone).join() === now.join());
  fs.rmSync(path.join(gone, "backups", now[1]), { recursive: true }); await tick(); await why(gone);
  ok("that copy deleted by hand: another is made", copies(gone).length === 2 && copies(gone)[1] !== now[1]);
  // Another state folder put there by hand is other data.
  const had = copies(gone).length; fs.renameSync(goneState, goneState + ".mine"); fs.cpSync(goneState + ".mine", goneState, { recursive: true }); addShop(gone, "b3"); await tick(); await why(gone);
  ok("other data put in its place by hand is copied too", copies(gone).length === 2 && had === 2 && shops(path.join(gone, "backups", copies(gone).pop())).endsWith("Shop b3"));
  as(third); await tick();
  ok("a version that updates it cleanly carries on", (await why(gone)) === "" && tables(goneState) === "update_third" && copies(gone).length === 2);

  // A shop already stuck in the loop when it gets this version: the older program copied the data at every start.
  const stuck = path.join(tmp, "stuck");
  as(); await why(stuck); addShop(stuck, "c1");
  const past = new Date(Date.now() - 3600e3); fs.utimesSync(path.join(stuck, "desktop.json"), past, past);
  const old = [-7200e3, -1800e3, -1200e3, -600e3, -300e3].map((ms) => "before-update-" + shift(ms));
  old.forEach((n) => mark(stuck, n)); mark(stuck, "before-update-" + shift(9e8));   // (one named while the clock was wrong)
  as(BAD); await why(stuck);
  ok("a shop that was already stuck: the data is copied once more, as it is now", copies(stuck).length === 6 && shops(path.join(stuck, "backups", copies(stuck)[4])) === "Shop c1");
  await tick(); await why(stuck);
  ok("…and not again", copies(stuck).length === 6);
  as(FIXED); await why(stuck);
  ok("…once it goes through, the first copy since the last good start is kept", copies(stuck).length === 3 && copies(stuck).includes(old[1] + "-first") && !copies(stuck).includes(old[0]));

  // The same, with desktop.json as that program left it: its copies are told apart from any other, and only two stay.
  const loop = path.join(tmp, "loop"), older1 = "before-update-" + shift(-7200e3);
  as(); await why(loop); addShop(loop, "k1"); mark(loop, older1);
  await new Promise((r) => setTimeout(r, 6000));
  const tries = [-4e3, -3e3, -2e3, -1e3].map((ms) => "before-update-" + shift(ms)); tries.forEach((n) => mark(loop, n)); mark(loop, "my own copy"); mark(loop, "before-restore-" + shift(-3e3));
  as(BAD); await why(loop);
  ok("…when it is certain which copies are that update's: the first and the newest stay, and all that isn't one of them", copies(loop).length === 3 && copies(loop)[0] === older1 && copies(loop)[1] === tries[0] + "-first" && fs.readdirSync(path.join(loop, "backups")).length === 5);

  }
  if (inGroup(2)) {
  // desktop.json from an earlier day put back (Time Machine keeps its date), with a copy from an update after that day.
  const early = path.join(tmp, "early"), cfgFile = path.join(early, "desktop.json");
  as(); await why(early); addShop(early, "g1");
  const then = "before-update-" + shift(-20 * 864e5); mark(early, then); addShop(early, "g2");
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, "utf8")), lastMigration: "0001_a.sql" })); fs.utimesSync(cfgFile, new Date(Date.now() - 30 * 864e5), new Date(Date.now() - 30 * 864e5));
  as(GOOD, BAD); await why(early);
  ok("an earlier desktop.json put back: a copy from another update doesn't stand in, the data is copied as it is", copies(early).length === 2 && shops(path.join(early, "backups", copies(early)[1])) === "Shop g1,Shop g2");
  // …and with the very desktop.json of a failed try, after more work.
  const same = path.join(tmp, "same"), sameCfg = path.join(same, "desktop.json");
  as(); await why(same); addShop(same, "h1"); as(BAD); await why(same);
  const kept = fs.readFileSync(sameCfg), time = fs.statSync(sameCfg).mtime;
  as(); await tick(); await why(same); addShop(same, "h2"); fs.writeFileSync(sameCfg, kept); fs.utimesSync(sameCfg, time, time);
  as(BAD); await tick(); await why(same);
  ok("…nor does the copy from the last try, once the data has been used", copies(same).length === 2 && shops(path.join(same, "backups", copies(same)[1])) === "Shop h1,Shop h2");

  // The version before is used between the tries, over and over; as released, it deletes all but the newest three copies.
  const turns = path.join(tmp, "turns"), released = () => { for (const n of copies(turns).filter((x) => /_\d\d-\d\d-\d\d$/.test(x)).reverse().slice(3)) fs.rmSync(path.join(turns, "backups", n), { recursive: true }); };
  as(); await why(turns); addShop(turns, "i0"); as(BAD); await why(turns);
  for (let i = 1; i <= 4; i++) { as(); await tick(); await why(turns); released(); addShop(turns, "i" + i); as(BAD); await why(turns); }
  const heldNow = copies(turns).length;
  as(FIXED); await why(turns);
  const end = copies(turns).map((n) => shops(path.join(turns, "backups", n)));
  ok("a failing update with the version before used in between, four times: the first copy and the last are both there at the end", heldNow === 2 && end.length === 2 && end[0] === "Shop i0" && end[1] === "Shop i0,Shop i1,Shop i2,Shop i3,Shop i4" && !fs.existsSync(path.join(turns, "update-unfinished.json")));

  // The disk is full, or the program is closed, while the copy is being made.
  const cut = path.join(tmp, "cut");
  as(); await why(cut); addShop(cut, "d1");
  fs.mkdirSync(path.join(cut, "backups", "before-update-2026-01-01_00-00-00.partial"), { recursive: true });
  fs.writeFileSync(path.join(cut, "update-unfinished.json"), JSON.stringify({ copy: "before-update-2026-01-01_00-00-00", config: fs.statSync(path.join(cut, "desktop.json")).mtimeMs, state: fs.statSync(path.join(cut, "state")).ino }));
  as(BAD); await why(cut);
  ok("a copy that was cut off isn't taken for one: it is made again, whole, and the part of one goes", copies(cut).length === 1 && !/2026-01-01/.test(copies(cut)[0]) && shops(path.join(cut, "backups", copies(cut)[0])) === "Shop d1");

  }
  if (inGroup(3)) {
  // Killed (a power cut, Force Quit) at any moment of it, ten times over, the version before used now and then.
  const cutOff = path.join(tmp, "killed"), others = ["before-update-" + shift(-9e8)];
  as(); await why(cutOff); addShop(cutOff, "k0"); others.forEach((n) => mark(cutOff, n));
  const kill = (moment) => require("child_process").spawnSync(process.execPath, [__filename, "killed", cutOff, moment], { encoding: "utf8" }).signal === "SIGKILL";
  const ofIt = () => copies(cutOff).filter((n) => !others.includes(n) && !n.endsWith(".partial")), counts = []; let killed = true;
  const moments = ["copying", "updating", "first named", "copied", "starting", "updating", "copying", "copied", "updating", "starting", "copying", "updating"];
  for (const [i, moment] of moments.entries()) {
    killed = kill(moment) && killed; counts.push([moment, ofIt().length]); await tick();
    if (i % 4 === 2) { as(); await why(cutOff); addShop(cutOff, "k" + (i + 1)); await tick(); }
  }
  ok("killed at every moment of a failing update, twelve times: never more than its first copy and its newest (three for the moment between making one and deleting the last)", killed && counts.every(([m, n]) => n <= (m === "copied" ? 3 : 2)) && ofIt().length === 2);
  ok("…copies from other updates aren't touched", others.every((n) => copies(cutOff).includes(n)));
  const [one, last] = ofIt().map((n) => shops(path.join(cutOff, "backups", n)));
  ok("…the first has the data as it was, the newest as it is", one === "Shop k0" && last === "Shop k0,Shop k11,Shop k3,Shop k7");
  const back = path.join(tmp, "back"); fs.mkdirSync(back); fs.copyFileSync(path.join(cutOff, "desktop.json"), path.join(back, "desktop.json")); fs.cpSync(path.join(cutOff, "backups", ofIt()[0]), path.join(back, "state"), { recursive: true });
  as(); ok("…and that one opens", (await why(back)) === "" && shops(path.join(back, "state")) === "Shop k0");
  // No room for the next copy: the newest one there is stays.
  addShop(cutOff, "k9"); const had2 = ofIt(); await tick(); as(BAD);
  fs.cpSync = (from, to, o) => { if (/backups/.test(to)) { fs.mkdirSync(to, { recursive: true }); throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); } return copyFiles(from, to, o); };
  const noSpace = await why(cutOff); const noSpace2 = await why(cutOff); fs.cpSync = copyFiles;
  ok("a full disk while the next is made, twice: said so, and the first and the newest are still there", /the disk is full/.test(noSpace) && /the disk is full/.test(noSpace2) && ofIt().join() === had2.join());
  await why(cutOff);
  ok("…with room again, the new one takes the newest one's place", ofIt().length === 2 && ofIt()[0] === had2[0] && ofIt()[1] !== had2[1] && /Shop k9/.test(shops(path.join(cutOff, "backups", ofIt()[1]))));
  as(FIXED); ok("…and the update goes through", (await why(cutOff)) === "" && !fs.existsSync(path.join(cutOff, "update-unfinished.json")) && copies(cutOff).length === 3 && copies(cutOff).includes(had2[0]));

  }
  if (inGroup(2)) {
  // A full disk.
  const full = path.join(tmp, "full"), write = fs.writeFileSync;
  as(); await why(full); addShop(full, "j1"); as(GOOD);
  fs.writeFileSync = (f, ...r) => { if (typeof f === "number") throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); return write(f, ...r); };
  const noRoom = await why(full); fs.writeFileSync = write;
  ok("a full disk: said in plain words, nothing half-written is left and nothing is updated", /did not finish: the disk is full/.test(noRoom) && !fs.readdirSync(full).some((f) => /\.tmp$|unfinished/.test(f)) && tables(path.join(full, "state")) === "");
  ok("…and with room again it goes through", (await why(full)) === "" && copies(full).length === 1);

  // A later release adds a missing migration below the already recorded highest one.
  const gap = path.join(tmp, "gap"), gapState = path.join(gap, "state");
  as(FIXED); await why(gap); addShop(gap, "x1");
  as(GOOD, FIXED);
  const history = (dir) => database(dir, "SELECT name FROM d1_migrations WHERE name LIKE '09%' ORDER BY id").map(r => r.name).join();
  let blocked;
  try {
    fs.cpSync = (from, to, o) => {
      if (String(to).includes("before-update-")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      return copyFiles(from, to, o);
    };
    blocked = await why(gap);
  } finally { fs.cpSync = copyFiles; }
  ok("a missing earlier migration waits for a successful copy", /the disk is full/.test(blocked)
    && copies(gap).length === 0 && history(gapState) === FIXED.name && tables(gapState) === "");
  const updated = await why(gap), saved = copies(gap);
  ok("one backup with the pre-update history and shop, even when the highest migration has not changed",
    !updated && saved.length === 1 && history(path.join(gap, "backups", saved[0])) === FIXED.name
    && tables(path.join(gap, "backups", saved[0])) === "" && shops(path.join(gap, "backups", saved[0])) === "Shop x1");
  ok("the missing migration runs exactly once and the next start needs no copy",
    history(gapState) === [FIXED.name, GOOD.name].join() && tables(gapState) === "update_first"
    && (await why(gap)) === "" && copies(gap).join() === saved.join() && history(gapState) === [FIXED.name, GOOD.name].join());

  console.log("\n=== B. An older program and newer data ===");
  const newer = path.join(tmp, "newer");
  as(GOOD, FIXED); await why(newer); addShop(newer, "e1");
  const seen = () => JSON.stringify([database(path.join(newer, "state"), "SELECT name FROM sqlite_master ORDER BY name"), database(path.join(newer, "state"), "SELECT * FROM d1_migrations ORDER BY id"), shops(path.join(newer, "state")), fs.readFileSync(path.join(newer, "desktop.json"), "utf8"), copies(newer)]);
  const was = seen();
  as();
  let msg = await why(newer);
  ok("an older version doesn't open it, and says so in plain words", /opened by a newer version of OpenDecoDesk/.test(msg) && /Install the newest version/.test(msg) && /earlier backup/.test(msg));
  ok("…with nothing changed, however often it is tried", (await why(newer)) === msg && seen() === was);
  fs.writeFileSync(path.join(newer, "desktop.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(newer, "desktop.json"), "utf8")), lastMigration: undefined }));
  const count = copies(newer).length; await tick();
  ok("…also when desktop.json doesn't say how old the data is: refused before all of it is copied", (await why(newer)) === msg && copies(newer).length === count && !fs.existsSync(path.join(newer, "update-unfinished.json")));
  fs.writeFileSync(path.join(newer, "desktop.json"), JSON.parse(was)[3]);
  older();
  ok("…nor does one from longer ago", (await why(newer)) === msg && seen() === was);
  as(GOOD, FIXED);
  ok("the newer version opens it again", (await why(newer)) === "" && shops(path.join(newer, "state")) === "Shop e1");
  // An update that failed part-way has changed the data too.
  const part = path.join(tmp, "part");
  as(); await why(part); addShop(part, "f1"); as(GOOD, BAD); await why(part);
  as(); msg = await why(part);
  ok("data an update got part of the way through isn't opened by the version before it either", /newer version/.test(msg) && tables(path.join(part, "state")) === "update_first");
  // What the message says to do.
  fs.renameSync(path.join(part, "state"), path.join(part, "state kept")); fs.cpSync(path.join(part, "backups", copies(part)[0]), path.join(part, "state"), { recursive: true });
  ok("…and what the message says works: the copy from before the update, put in its place, opens", (await why(part)) === "" && shops(path.join(part, "state")) === "Shop f1");
  // Restoring one.
  const backup = server.copyState(newer, path.join(tmp, "usb", "newer"));
  const refusal = await server.restoreChecked(part, backup).then(() => "", (e) => e.message);
  ok("a backup from a newer version is refused before anything is moved", /made by a newer version/.test(refusal) && /your data is unchanged/.test(refusal) && shops(path.join(part, "state")) === "Shop f1" && !fs.existsSync(path.join(part, "state.restoring")) && !fs.existsSync(path.join(part, "restore-unfinished.json")));
  }
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(process.exitCode || 0); });
