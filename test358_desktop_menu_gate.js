const fs = require("fs");
const os = require("os");
const path = require("path");
const { createD1 } = require("./testlib/d1-shim.js");
const { readSources, migrate } = require("./desktop/migrate.js");

// The desktop program's Help → Locked out? Reset sign-in… and File → Restore a backup… (second review, 2026-11-25).
// Either one in effect hands the program to whoever uses it: Reset sign-in voids every password and the window then
// sets up the Admin account again; a restored backup brings back the passwords of its day. Both only asked "are you
// sure?", so anyone at a shared computer — Production staff, say — could make themselves Admin in two clicks, and
// nothing anywhere said so. Now (owner's design, 2026-12-01; Back up and Open the data folder too, test500):
//   - with "No login required" on (single-user) they just run;
//   - with logins on they need an Admin signed in in the window, asked of the server as Global settings already
//     does: nobody signed in, an ended session, anyone else, or no clear answer is refused, pointing to Start fresh;
//   - no Touch ID: the Admin's own sign-in (two-step included) replaces it;
//   - the next start writes each in the audit log (actor "desktop") and as a problem in the roll-up.
// The decisions are desktop/menu-gate.js (no Electron needed); the record is desktop/server.js on a real database.

let failed = 0, passed = 0;
const ok = (label, cond) => { cond ? passed++ : failed++; console.log(label + ": " + !!cond); };
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");

(async () => {
  const gate = require("./desktop/menu-gate.js");
  const server = require("./desktop/server.js");

  console.log("=== Who may use them ===");
  const me = (role, extra = {}) => ({ status: 200, body: Object.assign({ status: "ok", user: { id: 1, name: "Someone", role } }, extra) });
  const signInFirst = (d) => d.ok === false && d.message === "Sign in as an Admin first." && /Start fresh/.test(d.detail);
  ok("logins on, nobody signed in in the window (no session cookie): refused, pointing to Start fresh", signInFirst(gate.menuGateDecision(null)));
  ok("…and a session that has ended (the server says 401): refused the same", signInFirst(gate.menuGateDecision({ status: 401, body: { status: "error" } })));
  ok("an Admin signed in: allowed", gate.menuGateDecision(me("admin")).ok === true);
  ok("…even one with a step still to finish", gate.menuGateDecision(me("admin", { pending: "2fa" })).ok === true);
  const refused = ["manager", "staff", "production", "a-custom-role"].map((r) => gate.menuGateDecision(me(r)));
  ok("a Manager, Back office, Production or a custom role signed in: refused", refused.every((d) => d.ok === false));
  ok("…saying an Admin must be signed in, and pointing to Start fresh", refused.every((d) => d.message === "An Admin must be signed in to do this." && /sign in as an Admin/.test(d.detail) && /Start fresh/.test(d.detail)));
  ok("the server couldn't be asked: refused (never taken as nobody signed in)", gate.menuGateDecision({ error: true }).ok === false && /Couldn't check who is signed in/.test(gate.menuGateDecision({ error: true }).message));
  ok("…nor an answer that isn't a clear yes or no", [{ status: 500, body: {} }, { status: 403, body: { status: "error" } }, { status: 200, body: { status: "error" } }, { status: 200, body: { status: "ok" } }]
    .every((a) => gate.menuGateDecision(a).ok === false));

  ok("No login required on (single-user): allowed whoever, or nobody, is signed in", [null, { error: true }, { status: 401, body: {} }, me("staff"), me("admin")]
    .every((a) => gate.menuGateDecision(a, { singleUser: true }).ok === true));
  ok("there is no Touch ID step any more", !("confirmWithTouchId" in gate));

  console.log("\n=== The menu items use them ===");
  const main = read("desktop/main.js");
  const fn = (name) => main.slice(main.indexOf("async function " + name + "("), main.indexOf("\n}\n", main.indexOf("async function " + name + "(")));
  const reset = fn("resetSignInMenu"), restore = fn("restore");
  for (const [label, name] of [["Back up…", "backUp"], ["Restore a backup…", "restore"], ["Reset sign-in…", "resetSignInMenu"], ["Open the data folder", "openDataFolder"]]) {
    ok(label + " asks who may use it first, before anything else", new RegExp("^async function " + name + "\\(\\) \\{\\n  if \\(!\\(await menuActionMayRun\\(\\)\\)\\) return;").test(fn(name)));
  }
  ok("Recovery key… asks too: with a backup, it opens everything", /async function recoveryKeyMenu\(\) \{ if \(await menuActionMayRun\(\)\) await showRecoveryKey\(\); \}/.test(main) && /\{ label: "Recovery key…", click: recoveryKeyMenu \}/.test(main));
  ok("the menu's Open the data folder goes through it", /\{ label: "Open the data folder", click: openDataFolder \}/.test(main));
  ok("Reset sign-in changes nothing before its own question", reset.indexOf("ok.response !== 0") > 0 && reset.indexOf("ok.response !== 0") < reset.indexOf("resetSignIn(dataDir"));
  ok("Restore notes the restore for the next start", restore.indexOf("restoreChecked(dataDir") > 0 && restore.indexOf("restoreChecked(dataDir") < restore.indexOf("noteRestored(dataDir, crypt())"));
  ok("no Touch ID anywhere in the program", !/TouchID|confirmWithTouchId|systemPreferences/.test(main));
  ok("who is signed in is asked of the server, as Global settings asks (a failure refuses), unless No login required is on",
    /const d = menuGateDecision\(answer, \{ singleUser \}\);/.test(main) && /const singleUser = await noLoginStillGood_\(\);/.test(main) &&
    /answer = await askWhoIsSignedIn\(\);/.test(main) && /catch \(err\) \{[^}]*answer = \{ error: true \};/.test(main) &&
    /const answer = await askWhoIsSignedIn\(\);/.test(fn("signedInMayEditSettings")));
  ok("the installed program carries menu-gate.js", JSON.parse(read("desktop/package.json")).build.files.includes("menu-gate.js"));

  console.log("\n=== Written down at the next start ===");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-menu-gate-"));
  try {
    const cfgOf = () => JSON.parse(fs.readFileSync(path.join(tmp, "desktop.json"), "utf8"));
    fs.writeFileSync(path.join(tmp, "desktop.json"), JSON.stringify({ port: 47832, secrets: { SIGNING_SECRET: "s", PROXY_ADMIN_PASSPHRASE: "p", VENDOR_CREDENTIALS_KEY: "v", PASSWORD_PEPPER: "pp" } }));
    server.resetSignIn(tmp);
    ok("Reset sign-in keeps the time it was done for the next start", !isNaN(Date.parse(cfgOf().signInResetAt)) && cfgOf().secrets.PROXY_ADMIN_PASSPHRASE !== "p");
    server.noteRestored(tmp);
    ok("so does a restore", !isNaN(Date.parse(cfgOf().restoredAt)) && cfgOf().secrets.PASSWORD_PEPPER === "pp");
    const db = await createD1();
    await migrate(db, readSources(__dirname));
    const written = await server.recordDesktopEvents(db, cfgOf());
    const audit = db.q("SELECT action, actor, detail FROM audit_log ORDER BY id");
    ok("the next start writes both in the audit log, as done from the desktop", written.join() === "signInResetAt,restoredAt" &&
      audit.map((a) => a.action).join() === "security.desktop_signin_reset,security.desktop_restore" && audit.every((a) => a.actor === "desktop") &&
      JSON.parse(audit[0].detail).at === cfgOf().signInResetAt);
    const issues = db.q("SELECT kind, sample FROM system_issues ORDER BY id");
    ok("…and as problems for the owner's roll-up", issues.length === 2 && issues.every((i) => i.kind === "desktop_menu") &&
      /^Sign-in was reset in the desktop program at /.test(issues[0].sample) && /^A backup was restored from the desktop program's menu at /.test(issues[1].sample));
    const { SYSTEM_ISSUE_LABELS } = await import("./functions/_lib/db.js");
    ok("…which the roll-up and Communications name in plain words", /desktop program's menu/.test(SYSTEM_ISSUE_LABELS.desktop_menu || ""));
    ok("with nothing new since the last start, nothing is written", (await server.recordDesktopEvents(db, { port: 1 })).length === 0 && db.q("SELECT count(*) n FROM audit_log")[0].n === 2);
    const broken = { prepare: db.prepare.bind(db), batch: async () => { throw new Error("database locked"); } };
    const logged = [];
    const none = await server.recordDesktopEvents(broken, cfgOf(), (m) => logged.push(m));
    ok("a write that fails is logged and writes nothing, so the start keeps the marks and tries again next time", none.length === 0 &&
      /Couldn't write the reset or restore in the audit log/.test(logged.join()) && db.q("SELECT count(*) n FROM audit_log")[0].n === 2);
    const src = read("desktop/server.js");
    const start = src.slice(src.indexOf("async function startServer("), src.indexOf("pruneUpdateCopies(dataDir, { log });"));
    ok("startServer writes them after updating the database, and forgets only those written",
      /result = await migrate\(db, src, \{ beforeChange \}\);\n    await holdCampaigns\(db, cfg, log\);\n    written = await recordDesktopEvents\(db, cfg, log\);[\s\S]*for \(const k of written\) delete cfg\[k\];\n  saveConfig\(dataDir, cfg, secrets, \{ protect \}\);/.test(start));
    fs.writeFileSync(path.join(tmp, "desktop.json"), JSON.stringify({ port: 47832, secretsProtected: "not readable here" }));
    fs.rmSync(path.join(tmp, "desktop-copy.json"));   // the second copy, which could be read, would be used (test622)
    const before = fs.readFileSync(path.join(tmp, "desktop.json"), "utf8");
    server.noteRestored(tmp);
    const after = JSON.parse(fs.readFileSync(path.join(tmp, "desktop.json"), "utf8"));
    ok("a restore note never saves over secrets it couldn't read (it keeps them as they were, and still marks the restore)",
      after.secretsProtected === JSON.parse(before).secretsProtected && after.port === 47832 && after.restored === true && !("secrets" in after));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  ok("the Audit log screen names the two entries", /"security\.desktop_signin_reset": "Sign-in reset in the desktop program"/.test(read("public/admin.js")) &&
    /"security\.desktop_restore":\s+"Backup restored in the desktop program"/.test(read("public/admin.js")));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error(e); console.log("test358 ran to the end without crashing: false"); process.exitCode = 1; });
