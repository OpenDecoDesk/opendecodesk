process.env.TZ = "UTC";
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Get started (phase 11), the data side: the `setupWizard` global_settings key (db.js getSetupWizard, saveSetupWizard,
// buildSetupWizard, setupWizardInUse_, setupWizardFresh_) and its actions in orders.js.
//   saveSetupWizard: a draft, Skip (dismiss) and Start again (restart); the 100,000-character cap; the field names and
//     values that would mean a key or password (refused anywhere in the answers); top-level names it doesn't know;
//     the records-made map merged, never replaced; once applied, only where the page is and what was made may change.
//   Apply: saveGlobalSettingsAll's `setupWizard` section, written in the same batch as the settings (a refusal anywhere,
//     or a failed write, saves neither the settings nor appliedAt), its audit entry and the answer's short summary.
//   getSetupWizard: { state, fresh, inUse, ready } — ready is booleans only, never a key; inUse counts on a seeded
//     database, null on an older one; fresh only for a new install.
//   The optional "Setup questions" row of Setup status, and who may do what (Admin edits, Manager reads, Back office
//     and Production get nothing).
// The real db.js, setupStatus.js, permissions.js and orders.js on sql.js. Invented data only. No outside call is made
// (fetch throws). The clock and the business time zone (America/Chicago) are fixed; the first moment is 11:30 pm in
// Chicago on Nov 28, 2026, already Nov 29 in UTC.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

const RealDate = Date;
let NOW = RealDate.parse("2026-11-29T05:30:00.000Z");
class FixedDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(NOW); else super(...a); }
  static now() { return NOW; }
}
globalThis.Date = FixedDate;
const tick = (minutes) => { NOW += minutes * 60000; return new RealDate(NOW).toISOString(); };

global.fetch = async (url) => { throw new Error("unexpected outside call " + url); };
global.caches = { default: { async match() { return undefined; }, async put() {} } };
const emailSrc = strip(read("functions/_lib/email.js")).replace(/async function send_\(/, "async function send_unused_(") +
  "\nasync function send_(env, m) { return true; }\n";
globalThis.__role450 = "admin";
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/migrationList.js")) + "\n" + strip(read("functions/_lib/migrationCheck.js")) + "\n" + strip(read("functions/_lib/setupStatus.js")) + "\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + emailSrc + "\n" + strip(read("functions/_lib/quoteToken.js")) + "\n" +
  strip(read("functions/_lib/boxSize.js")) + "\n" + strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[globalThis.__role450] || null, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do that here.' }, 403);\n" +
  "const adminActor = () => globalThis.__role450 + '@example.com';\n" + roles.adminAs({ roleFrom: "globalThis.__role450" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const rateLimitCheck = async () => ({ blocked: false }); const rateLimitHit = async () => {};\n" +
  "const verifyTurnstile = async () => ({ ok: true });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost, NO_MONTH_ACTIONS, CATALOG_ADMIN_ACTIONS, GLOBAL_SETTINGS_SECTIONS_ }; })();\n" +
  "return { ordersApi, getSetupWizard, saveSetupWizard, buildSetupWizard, setupWizardInUse_, setupWizardFresh_, setupStatus, getLocaleSettings, getFeatures,\n" +
  "  ITEM_OF_FN, PERMISSION_AREAS, PERM_FUNCTIONS, ACTION_PERM };")();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
async function freshDb(upTo = "9999") {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) if (f < upTo) d1.execFile(read("migrations/" + f));
  return d1;
}
const ADMIN = "https://admin.example.com";   // the desktop edition's admin is localhost
const callOn = (env) => async (body, role = "admin") => {
  globalThis.__role450 = role;
  const pending = [];
  const res = await L.ordersApi.post({ env, waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})),
    request: { url: (env.EDITION === "desktop" ? "http://localhost:8787" : ADMIN) + "/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
  await Promise.all(pending);
  globalThis.__role450 = "admin";
  return { status: res.status, body: JSON.parse(await res.text()) };
};
const stored = (d1) => { const r = d1.q("SELECT value FROM global_settings WHERE key = 'setupWizard'")[0]; return r ? r.value : null; };
const audits = (d1, action) => d1.q("SELECT actor, detail FROM audit_log WHERE action = ? ORDER BY id", action).map(r => ({ actor: r.actor, detail: JSON.parse(r.detail || "null") }));
// Words a refusal must carry (the page shows the message as it is).
const refused = (r, re) => r.status === 400 && r.body.status === "error" && re.test(r.body.message);

const ANSWERS = { types: ["embroidery"], f: { storefront: true, shipping: "pickup", giftCards: "unsure" },
  d: { business: { name: "Example Club" }, machines: [{ cid: "m1", name: "Machine A", heads: 1, spm: 700 }] } };

(async () => {
  console.log("=== Nothing kept yet ===");
  {
    const d1 = await freshDb();
    ok("a new database has no setup answers (getSetupWizard is null)", (await L.getSetupWizard(d1)) === null && stored(d1) === null);
    d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('setupWizard', ?)", ["[1,2]"]);
    ok("a stored list isn't taken for the answers", (await L.getSetupWizard(d1)) === null);
    d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('setupWizard', ?)", ["\"words\""]);
    ok("nor is a stored string", (await L.getSetupWizard(d1)) === null);
    d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('setupWizard', ?)", ["{not json"]);
    ok("and a damaged value reads as nothing kept, not as an error", (await L.getSetupWizard(d1)) === null);
  }

  console.log("\n=== A draft: Back, Next and Save & exit ===");
  const d1 = await freshDb();
  const env = { DB: d1, TIMEZONE: "America/Chicago", ROOT_DOMAIN: "example.com" };
  const call = callOn(env);
  const t0 = new RealDate(NOW).toISOString();
  {
    let r = await call({ action: "saveSetupWizard", state: { v: 1, step: "types", preset: "home-embroidery", answers: ANSWERS, visited: ["types"], skipped: [] } });
    const s = r.body.state;
    ok("the first save is answered ok with the state as stored", r.status === 200 && r.body.status === "ok" && same(s, JSON.parse(stored(d1))));
    ok("it keeps the step, the preset, the answers and the steps seen and skipped", s.step === "types" && s.preset === "home-embroidery" && same(s.answers, ANSWERS) &&
      same(s.visited, ["types"]) && same(s.skipped, []));
    ok("the server notes who started it and when (the clock's moment, in UTC)", s.startedAt === t0 && s.startedBy === "admin@example.com" && s.updatedAt === t0 && s.v === 1);
    ok("nothing is applied or skipped yet, and no records were made", s.appliedAt === null && s.appliedBy === "" && s.appliedAnswers === null && s.dismissedAt === null &&
      s.dismissedBy === "" && same(s.created, {}));

    const t1 = tick(5);
    r = await call({ action: "saveSetupWizard", state: { step: "f:storefront", visited: ["types", "f:storefront"] } }, "admin");
    const s2 = r.body.state;
    ok("a later save changes only what it sends: the step and the steps seen", r.status === 200 && s2.step === "f:storefront" && same(s2.visited, ["types", "f:storefront"]) &&
      same(s2.answers, ANSWERS) && s2.preset === "home-embroidery");
    ok("…when and by whom it was started stay; updatedAt moves on", s2.startedAt === t0 && s2.startedBy === "admin@example.com" && s2.updatedAt === t1);

    r = await call({ action: "saveSetupWizard", state: { step: "f:shipping", startedAt: "2001-01-01T00:00:00Z", startedBy: "someone@example.com", appliedAt: "2001-01-01T00:00:00Z",
      appliedBy: "x", appliedAnswers: { a: 1 }, updatedAt: "2001", lastAppliedAt: "2001", dismissedAt: "2001", dismissedBy: "x" } });
    const s3 = r.body.state;
    ok("the server's own fields sent back by the page are ignored, not refused and not taken", r.status === 200 && s3.step === "f:shipping" && s3.startedAt === t0 &&
      s3.startedBy === "admin@example.com" && s3.appliedAt === null && s3.appliedAnswers === null && s3.dismissedAt === null && s3.updatedAt !== "2001" && !("lastAppliedAt" in s3));

    r = await call({ action: "saveSetupWizard", state: { preset: null, answers: null } });
    ok("a preset or the answers can be cleared with null", r.status === 200 && r.body.state.preset === null && r.body.state.answers === null);
    r = await call({ action: "saveSetupWizard", state: { preset: "home-embroidery", answers: ANSWERS } });
    ok("…and set again", r.status === 200 && same(r.body.state.answers, ANSWERS));
  }

  console.log("\n=== What a draft may not hold ===");
  {
    const before = stored(d1);
    const save = (state, extra = {}) => call(Object.assign({ action: "saveSetupWizard", state }, extra));
    ok("no state at all: Nothing to save", refused(await save(undefined), /^Nothing to save\.$/));
    ok("a list instead of a state: Nothing to save", refused(await save([1]), /^Nothing to save\.$/));
    ok("a string instead of a state: Nothing to save", refused(await save("types"), /^Nothing to save\.$/));
    ok("a top-level name it doesn't know is refused by name", refused(await save({ step: "types", colour: "red" }), /^"colour" isn't part of the setup answers\.$/));
    ok("…its name cut to 40 characters in the message", refused(await save({ ["z".repeat(60)]: 1 }), new RegExp('^"' + "z".repeat(40) + '" isn\'t')));
    ok("a step that isn't a string is refused", refused(await save({ step: 3 }), /isn't a step of the setup questions/));
    ok("a step longer than 80 characters is refused", refused(await save({ step: "s".repeat(81) }), /isn't a step of the setup questions/));
    ok("…80 characters is a step", (await save({ step: "s".repeat(80) })).status === 200);
    ok("a preset that isn't a string is refused", refused(await save({ preset: 5 }), /isn't one of the common setups/));
    ok("a preset longer than 60 characters is refused", refused(await save({ preset: "p".repeat(61) }), /isn't one of the common setups/));
    ok("…60 characters is a preset", (await save({ preset: "p".repeat(60) })).status === 200);
    ok("answers that are a list are refused", refused(await save({ answers: [1] }), /^Those aren't setup answers\.$/));
    ok("answers that are a string are refused", refused(await save({ answers: "yes" }), /^Those aren't setup answers\.$/));
    ok("steps seen that aren't a list are refused", refused(await save({ visited: "types" }), /^That isn't a list of steps\.$/));
    ok("steps skipped holding a number are refused", refused(await save({ skipped: ["d:email", 4] }), /^That isn't a list of steps\.$/));
    ok("a step name over 80 characters in a list is refused", refused(await save({ visited: ["x".repeat(81)] }), /^That isn't a list of steps\.$/));
    await save({ step: "f:shipping", preset: "home-embroidery", visited: ["types", "f:storefront"] });
    const kept = stored(d1);
    ok("none of the refusals changed what was kept", JSON.parse(kept).step === "f:shipping" && JSON.parse(before).answers !== undefined && same(JSON.parse(kept).answers, ANSWERS));
  }

  console.log("\n=== Keys and passwords are never kept in the answers ===");
  {
    const kept = stored(d1);
    const save = (answers) => call({ action: "saveSetupWizard", state: { answers } });
    const names = ["password", "newPassword", "smtpPasswd", "token", "Token", "key", "siteKey", "sitekey", "secret", "clientSecret", "webhookSecret", "apiKey", "apikey",
      "secretKey", "mailbox", "cfApiToken", "apitoken"];
    for (const n of names) {
      const r = await save({ d: { email: { [n]: "x" } } });
      ok(`a field named "${n}" deep in the answers is refused, naming it`, refused(r, new RegExp('^"' + n + '" can\'t be kept in the setup answers: keys and passwords are never saved here\\.$')));
    }
    ok("…in a list of records too", refused(await save({ d: { machines: [{ cid: "m1", password: "x" }] } }), /"password" can't be kept/));
    ok("…and at the top of the answers", refused(await save({ token: "x" }), /"token" can't be kept/));
    ok("a long field name is cut to 40 characters in the message", refused(await save({ ["password" + "q".repeat(60)]: 1 }), new RegExp('^"password' + "q".repeat(32) + '" can\'t')));
    for (const v of ["sk_test_x", "sk_live_x", "rk_live_x", "rk_test_x", "pk_test_x", "pk_live_x", "  whsec_x", "shippo_test_x", "shippo_live_x", "re_test_key_for_stub_only"]) {
      const r = await save({ d: { notes: { anything: v } } });
      ok(`a value that looks like a service key (${v.trim().slice(0, 9)}…) is refused, under any name`, refused(r, /^A service key can't be kept in the setup answers\. Keys are saved on the server, under Service keys\.$/));
    }
    ok("…in a list as well", refused(await save({ d: { list: ["fine", "whsec_x"] } }), /A service key can't be kept/));
    const fine = await save({ d: { business: { name: "Example Club", keyboard: "", monkey: "m", tokenCount: 2, notes: "Ask for the sk_ wording", short: "re_short" }, keys: ["key", "token"] } });
    ok("ordinary names and values are kept: keyboard, monkey, tokenCount, a short re_ word, the word key as a list item", fine.status === 200 &&
      fine.body.state.answers.d.business.monkey === "m" && fine.body.state.answers.d.business.tokenCount === 2 && same(fine.body.state.answers.d.keys, ["key", "token"]));
    ok("a name in a list item's place is not a field name (keys only of objects are checked)", fine.status === 200);
    ok("the stored text of the refused saves never held any key-looking value", !/whsec_x|sk_live_x|shippo_live_x|re_test_key_for_stub_only/.test(stored(d1)) && kept !== null);
    await save(ANSWERS);
    // Nested deeper than 12 levels: refused (the check would otherwise walk any depth).
    const nest = (n) => { let o = "leaf"; for (let i = 0; i < n; i++) o = { a: o }; return o; };
    ok("answers nested 11 deep are kept", (await save(nest(11))).status === 200);
    ok("answers nested 12 deep are refused as too deep", refused(await save(nest(12)), /^The setup answers are nested too deeply to save\.$/));
    await save(ANSWERS);
  }

  console.log("\n=== The size cap: 100,000 characters ===");
  {
    // The stored JSON with a padding field of n characters, worked out from one save (the clock doesn't move here).
    const pad = (n) => ({ answers: Object.assign({}, ANSWERS, { note: "y".repeat(n) }) });
    let r = await call({ action: "saveSetupWizard", state: pad(1000) });
    const base = stored(d1).length - 1000;
    r = await call({ action: "saveSetupWizard", state: pad(100000 - base) });
    ok("exactly 100,000 characters of JSON is kept", r.status === 200 && stored(d1).length === 100000);
    r = await call({ action: "saveSetupWizard", state: pad(100000 - base + 1) });
    ok("100,001 characters is refused: too large to save", refused(r, /^The setup answers are too large to save\.$/) && stored(d1).length === 100000);
    await call({ action: "saveSetupWizard", state: { answers: ANSWERS } });
    ok("…and the draft goes back to its normal size", stored(d1).length < 2000);
  }

  console.log("\n=== The records Apply made: merged, never replaced ===");
  {
    const save = (created) => call({ action: "saveSetupWizard", state: { created } });
    let r = await save({ m1: 4 });
    ok("a first record made is kept", r.status === 200 && same(r.body.state.created, { m1: 4 }));
    r = await save({ "cap:hours-1": "res-9", "sup.thread_2": 12 });
    ok("later ones are added to it, the earlier kept (a number or a text id)", same(r.body.state.created, { m1: 4, "cap:hours-1": "res-9", "sup.thread_2": 12 }));
    r = await save({ m1: 5 });
    ok("the same client id again takes the new server id", r.body.state.created.m1 === 5 && Object.keys(r.body.state.created).length === 3);
    r = await call({ action: "saveSetupWizard", state: { step: "review" } });
    ok("a save without the map leaves it as it was", same(r.body.state.created, { m1: 5, "cap:hours-1": "res-9", "sup.thread_2": 12 }));
    r = await save(null);
    ok("null leaves it too", r.status === 200 && Object.keys(r.body.state.created).length === 3);
    for (const [why, bad] of [["a list", [4]], ["a string", "m1"], ["a client id with a space", { "m 1": 4 }], ["a client id of 61 characters", { ["c".repeat(61)]: 4 }],
      ["an empty client id", { "": 4 }], ["a server id that is an object", { m2: { id: 4 } }], ["a server id of 81 characters", { m2: "i".repeat(81) }], ["a server id that is true", { m2: true }]]) {
      ok(`${why} is refused as not a valid list of records made`, refused(await save(bad), /^That isn't a valid list of records made\.$/));
    }
    ok("…a client id of 60 characters and a text id of 80 are fine", (await save({ ["c".repeat(60)]: "i".repeat(80) })).status === 200);
    ok("a server id that isn't a finite number is refused (straight to db.js)", await L.saveSetupWizard(d1, { created: { m3: Infinity } }).then(() => false, e => e.userFacing === true && /valid list of records made/.test(e.message)));
    const s = JSON.parse(stored(d1));
    delete s.created["c".repeat(60)];
    d1._raw.run("UPDATE global_settings SET value = ? WHERE key = 'setupWizard'", [JSON.stringify(s)]);
    d1._raw.run("UPDATE global_settings SET value = json_set(value, '$.created', json('[1]')) WHERE key = 'setupWizard'");
    r = await save({ m9: 1 });
    ok("a stored map that is somehow a list is started afresh, not merged into", r.status === 200 && same(r.body.state.created, { m9: 1 }));
    d1._raw.run("UPDATE global_settings SET value = json_set(value, '$.created', json(?)) WHERE key = 'setupWizard'", [JSON.stringify({ m1: 5, "cap:hours-1": "res-9" })]);
  }

  console.log("\n=== Skip — I'll set things up myself ===");
  {
    const d2 = await freshDb(), call2 = callOn({ DB: d2, TIMEZONE: "America/Chicago" });
    const t = new RealDate(NOW).toISOString();
    let r = await call2({ action: "saveSetupWizard", dismiss: true });
    ok("Skip with no answers is kept: dismissedAt and dismissedBy, and a started state around it", r.status === 200 && r.body.state.dismissedAt === t &&
      r.body.state.dismissedBy === "admin@example.com" && r.body.state.startedAt === t && same(r.body.state.created, {}) && r.body.state.appliedAt === null);
    r = await call2({ action: "saveSetupWizard", dismiss: "yes" });
    ok("only dismiss: true counts as Skip (anything else is a plain save of nothing)", refused(r, /^Nothing to save\.$/));
    r = await call2({ action: "saveSetupWizard", state: { step: "types" }, dismiss: true });
    ok("Skip can carry where the page was", r.status === 200 && r.body.state.step === "types" && r.body.state.dismissedAt);
    const d3 = await freshDb(), call3 = callOn({ DB: d3 });
    r = await call3({ action: "saveSetupWizard", restart: true });
    ok("Start again with nothing kept starts a fresh state (nothing applied before)", r.status === 200 && r.body.state.lastAppliedAt === null && r.body.state.startedAt &&
      same(r.body.state.created, {}) && r.body.state.dismissedAt === null);
  }

  console.log("\n=== Apply: the setupWizard section of Global settings → Save ===");
  {
    const before = stored(d1);
    const auditN = () => d1.q("SELECT count(*) AS n FROM audit_log")[0].n;
    const a0 = auditN();
    // A refusal in an earlier section: neither the settings nor appliedAt are saved.
    let r = await call({ action: "saveGlobalSettingsAll", settings: { locale: { timeZone: "Nowhere/Land", country: "US" }, setupWizard: { preset: "home-embroidery", answers: ANSWERS } } });
    ok("a refused section (an unknown time zone) refuses the whole save, naming its section", r.status === 400 && r.body.section === "Region");
    ok("…and appliedAt isn't on record: the answers are as they were", stored(d1) === before && JSON.parse(stored(d1)).appliedAt === null && auditN() === a0);
    // The setup answers refused: the settings in the same request aren't saved either.
    r = await call({ action: "saveGlobalSettingsAll", settings: { locale: { timeZone: "America/Denver", country: "US" }, setupWizard: { preset: "home-embroidery", answers: { d: { email: { password: "x" } } } } } });
    ok("answers holding a password are refused, under Setup questions", r.status === 400 && r.body.section === "Setup questions" && /"password" can't be kept/.test(r.body.message));
    ok("…and the Region in the same request isn't saved", (await L.getLocaleSettings(d1)).timeZone !== "America/Denver" && stored(d1) === before && auditN() === a0);
    for (const [why, sw, re] of [["a list", [1], /isn't a valid Setup questions section/], ["a string", "go", /isn't a valid Setup questions section/],
      ["answers that are a list", { answers: [1] }, /^Those aren't setup answers\.$/], ["a preset that is a number", { preset: 3 }, /isn't one of the common setups/],
      ["a preset of 61 characters", { preset: "p".repeat(61) }, /isn't one of the common setups/], ["a value like a Stripe key", { answers: { d: { x: "sk_live_x" } } }, /A service key can't be kept/],
      ["a preset like a key", { preset: "whsec_x" }, /A service key can't be kept/], ["answers too large", { answers: { note: "y".repeat(100001) } }, /too large to save/]]) {
      r = await call({ action: "saveGlobalSettingsAll", settings: { locale: { timeZone: "America/Denver", country: "US" }, setupWizard: sw } });
      ok(`Setup questions as ${why} are refused and nothing is saved`, r.status === 400 && re.test(r.body.message) && stored(d1) === before &&
        (await L.getLocaleSettings(d1)).timeZone !== "America/Denver" && auditN() === a0);
    }
    // The write itself failing part-way: nothing, appliedAt included.
    const realBatch = d1.batch.bind(d1), realError = console.error;
    d1.batch = (stmts) => realBatch([...stmts, d1.prepare("INSERT INTO no_such_table (x) VALUES (1)")]);
    console.error = () => {};
    r = await call({ action: "saveGlobalSettingsAll", settings: { locale: { timeZone: "America/Denver", country: "US" }, setupWizard: { preset: "home-embroidery", answers: ANSWERS } } });
    d1.batch = realBatch; console.error = realError;
    ok("a write that fails part-way saves neither the Region nor appliedAt", r.status === 503 && stored(d1) === before && (await L.getLocaleSettings(d1)).timeZone !== "America/Denver" && auditN() === a0);

    // The real Apply.
    const tA = tick(10);
    r = await call({ action: "saveGlobalSettingsAll", settings: { locale: { timeZone: "America/Chicago", country: "US" }, features: { giftCards: false }, setupWizard: { preset: "home-embroidery", answers: ANSWERS } } });
    const s = JSON.parse(stored(d1));
    ok("Apply saves the settings and the setup answers together", r.status === 200 && r.body.status === "ok" && (await L.getLocaleSettings(d1)).timeZone === "America/Chicago" &&
      (await L.getFeatures(d1)).giftCards === false && s.appliedAt === tA);
    ok("the sections it saved include Setup questions, by its label", same(r.body.sections, ["Region", "Features", "Setup questions"]));
    ok("the stored state records appliedAt, appliedBy and the answers as applied", s.appliedBy === "admin@example.com" && same(s.appliedAnswers, ANSWERS) && s.preset === "home-embroidery" && s.updatedAt === tA);
    ok("…and keeps the draft: started, step, records made", s.startedAt === t0 && s.startedBy === "admin@example.com" && s.created.m1 === 5 && same(s.answers, ANSWERS));
    ok("the answer carries only when, by whom and the preset — not the answers", same(r.body.settings.setupWizard, { appliedAt: tA, appliedBy: "admin@example.com", preset: "home-embroidery" }));
    const a = audits(d1, "settings.setup_wizard_applied");
    ok("one audit entry settings.setup_wizard_applied, with the preset and the sections changed by label (not itself)", a.length === 1 &&
      same(a[0].detail, { preset: "home-embroidery", sectionsChanged: ["Region", "Features"] }) && a[0].actor === "admin@example.com");
    ok("…the answers themselves aren't in the audit log", !/Machine A|Example Club/.test(JSON.stringify(a)));
  }

  console.log("\n=== Once applied ===");
  {
    const save = (state) => call({ action: "saveSetupWizard", state });
    const tooLate = /^These setup answers were already applied\. Start the questions again to change them\.$/;
    const before = stored(d1);
    ok("changing the answers is refused until the questions are started again", refused(await save({ answers: { types: ["dtf"] } }), tooLate) && stored(d1) === before);
    ok("changing the preset is refused", refused(await save({ preset: "contract" }), tooLate));
    ok("clearing the preset is refused", refused(await save({ preset: null }), tooLate));
    ok("clearing the answers is refused", refused(await save({ answers: null }), tooLate));
    let r = await save({ answers: JSON.parse(JSON.stringify(ANSWERS)), preset: "home-embroidery" });
    ok("the same answers and preset sent back are fine (nothing changes)", r.status === 200 && same(r.body.state.answers, ANSWERS));
    r = await save({ step: "done", visited: ["types", "review", "done"], skipped: ["d:email"], created: { s1: 33 } });
    ok("where the page is, the steps seen and skipped, and records made can still be saved", r.status === 200 && r.body.state.step === "done" &&
      same(r.body.state.skipped, ["d:email"]) && r.body.state.created.s1 === 33 && r.body.state.created.m1 === 5);
    ok("…appliedAt stays", r.body.state.appliedAt === JSON.parse(before).appliedAt);
    const tD = tick(1);
    r = await call({ action: "saveSetupWizard", dismiss: true });
    ok("Skip (the one-time card's No thanks) still works after Apply", r.status === 200 && r.body.state.dismissedAt === tD && r.body.state.appliedAt === JSON.parse(before).appliedAt);
    const afterSkip = stored(d1);
    r = await call({ action: "saveSetupWizard", state: { answers: { types: ["dtf"] }, preset: "contract" }, dismiss: true });
    ok("…but Skip carrying changed answers or a preset is refused like any save, and nothing is kept", refused(r, tooLate) && stored(d1) === afterSkip);
    r = await call({ action: "saveSetupWizard", state: { preset: "contract" }, dismiss: true });
    ok("…a changed preset alone with Skip is refused too", refused(r, tooLate) && JSON.parse(stored(d1)).preset === "home-embroidery");

    // Apply again without a restart (Global settings re-sends the section): the answers stay, appliedAnswers moves on.
    const tB = tick(1);
    const other = { types: ["dtf"], f: { storefront: false } };
    r = await call({ action: "saveGlobalSettingsAll", settings: { setupWizard: { answers: other } } });
    const s = JSON.parse(stored(d1));
    ok("a second Apply records the new appliedAt and appliedAnswers, keeping the draft's answers and the preset", r.status === 200 && s.appliedAt === tB && same(s.appliedAnswers, other) &&
      same(s.answers, ANSWERS) && s.preset === "home-embroidery");
    ok("…its audit entry has the kept preset and no other section changed", same(audits(d1, "settings.setup_wizard_applied")[1].detail, { preset: "home-embroidery", sectionsChanged: [] }));
    r = await call({ action: "saveGlobalSettingsAll", settings: { setupWizard: { preset: null } } });
    ok("Apply with no answers records appliedAnswers as null; a preset sent as null clears it", r.status === 200 && JSON.parse(stored(d1)).appliedAnswers === null &&
      r.body.settings.setupWizard.preset === null && JSON.parse(stored(d1)).preset === null);
  }

  console.log("\n=== Start again ===");
  {
    const last = JSON.parse(stored(d1)).appliedAt;
    const tR = tick(30);
    let r = await call({ action: "saveSetupWizard", restart: true });
    const s = r.body.state;
    ok("Start again keeps the records made (no duplicates on a re-run)", r.status === 200 && s.created.m1 === 5 && s.created.s1 === 33);
    ok("…keeps the last Apply as lastAppliedAt and clears appliedAt", s.lastAppliedAt === last && s.appliedAt === null && s.appliedBy === "" && s.appliedAnswers === null);
    ok("…starts over: new startedAt, no answers, preset or step, not skipped", s.startedAt === tR && s.startedBy === "admin@example.com" && !("answers" in s) && !("preset" in s) &&
      !("step" in s) && s.dismissedAt === null && s.dismissedBy === "");
    r = await call({ action: "saveSetupWizard", state: { answers: { types: ["dtf"] }, preset: "dtf-screenprint" } });
    ok("…and new answers can be saved again", r.status === 200 && same(r.body.state.answers, { types: ["dtf"] }) && r.body.state.lastAppliedAt === last);
    r = await call({ action: "saveSetupWizard", restart: true, state: { step: "types", answers: { types: ["screenprint"] } } });
    ok("a second restart before applying keeps the earlier lastAppliedAt, and takes the answers sent with it", r.status === 200 && r.body.state.lastAppliedAt === last &&
      r.body.state.step === "types" && same(r.body.state.answers, { types: ["screenprint"] }));
    ok("restart is only restart: true", refused(await call({ action: "saveSetupWizard", restart: 1 }), /^Nothing to save\.$/));
    const tC = tick(1);
    r = await call({ action: "saveGlobalSettingsAll", settings: { setupWizard: { preset: "dtf-screenprint", answers: { types: ["screenprint"] } } } });
    const s2 = JSON.parse(stored(d1));
    ok("Apply after a restart records the new appliedAt; the kept draft answers stay as they were", r.status === 200 && s2.appliedAt === tC && s2.preset === "dtf-screenprint" &&
      s2.lastAppliedAt === last && same(s2.answers, { types: ["screenprint"] }));
    const d4 = await freshDb(), call4 = callOn({ DB: d4 });
    r = await call4({ action: "saveGlobalSettingsAll", settings: { setupWizard: { preset: "craft-online", answers: { types: ["dtf"] } } } });
    const s4 = JSON.parse(stored(d4));
    ok("Apply with no draft kept starts the state then: started and applied now, the answers kept as the draft too", r.status === 200 && s4.startedAt === tC &&
      s4.appliedAt === tC && s4.startedBy === "admin@example.com" && same(s4.answers, { types: ["dtf"] }) && same(s4.created, {}) && s4.dismissedAt === null && s4.v === 1);
    r = await call4({ action: "saveGlobalSettingsAll", settings: { setupWizard: {} } });
    ok("an empty section is an Apply too (preset and answers kept)", r.status === 200 && JSON.parse(stored(d4)).preset === "craft-online" && JSON.parse(stored(d4)).appliedAnswers === null);
    const d5 = await freshDb(), call5 = callOn({ DB: d5 });
    r = await call5({ action: "saveGlobalSettingsAll", settings: { setupWizard: {} } });
    ok("…on a database with no draft its preset is null", r.status === 200 && JSON.parse(stored(d5)).preset === null && r.body.settings.setupWizard.preset === null &&
      audits(d5, "settings.setup_wizard_applied")[0].detail.preset === null);
  }

  console.log("\n=== buildSetupWizard on its own ===");
  {
    const d6 = await freshDb();
    const b = await L.buildSetupWizard(d6, { preset: "contract", answers: { types: ["embroidery"] } }, { by: "pat@example.com" });
    ok("it returns the value and one statement, and writes nothing by itself", b.stmts.length === 1 && b.value.appliedBy === "pat@example.com" && b.value.preset === "contract" && stored(d6) === null);
    await d6.batch(b.stmts);
    ok("the statement stores exactly the value", same(JSON.parse(stored(d6)), b.value));
    const b2 = await L.buildSetupWizard(d6, { answers: { types: ["dtf"] } });
    ok("with no `by` the name is empty; the preset comes from what was kept", b2.value.appliedBy === "" && b2.value.preset === "contract" && same(b2.value.answers, { types: ["embroidery"] }));
    const long = await L.buildSetupWizard(d6, {}, { by: "w".repeat(300) });
    ok("who applied is cut to 200 characters", long.value.appliedBy.length === 200);
    ok("no answers at all is refused", await L.buildSetupWizard(d6, null).then(() => false, e => e.userFacing && /Those aren't setup answers/.test(e.message)));
  }

  console.log("\n=== Counts for the review page's warnings (inUse) ===");
  {
    const d7 = await freshDb();
    const at = "2026-11-02T15:00:00.000Z";
    d7._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','${at}','${at}');
      INSERT INTO customers (id, name, email, createdAt, updatedAt) VALUES (1, 'Pat Example', 'pat@example.com', '${at}', '${at}');`);
    const empty = await L.setupWizardInUse_(d7);
    ok("an empty shop counts nothing (zeros, not nulls)", same(empty, { giftCards: { count: 0, balanceCents: 0 }, quotes: 0, discountCodes: 0, campaigns: 0, net30Unpaid: 0,
      digitalProducts: 0, productsByType: {}, ownGarmentOrders: 0, openTimeEntries: 0 }));
    // Gift cards: active with a balance count; spent, void ones don't.
    const gc = (code, init, bal, status = "active") => d7._raw.run("INSERT INTO gift_cards (code, last4, initialCents, balanceCents, status, createdAt) VALUES (?,?,?,?,?,?)", [code, code.slice(-4), init, bal, status, at]);
    gc("GC-0001", 5000, 3400); gc("GC-0002", 2500, 600); gc("GC-0003", 2500, 0); gc("GC-0004", 9000, 9000, "void");
    // Quotes: waiting for an answer (sent, changes asked); drafts and settled ones don't.
    const est = (n, status) => d7._raw.run("INSERT INTO estimates (number, orgId, customerId, status, createdAt, updatedAt) VALUES (?,?,?,?,?,?)", [n, "club", 1, status, at, at]);
    est("Q-1", "sent"); est("Q-2", "changes"); est("Q-3", "draft"); est("Q-4", "accepted"); est("Q-5", "cancelled"); est("Q-6", "sent");
    // Discount codes: on and not past their last day (dates far from today, so the machine's date never matters).
    const dc = (code, active, expiresOn) => d7._raw.run("INSERT INTO discount_codes (code, kind, percentBps, maxUses, expiresOn, active, createdAt) VALUES (?,?,?,?,?,?,?)", [code, "percent", 1000, 5, expiresOn, active, at]);
    dc("SAVE10", 1, null); dc("SPRING", 1, ""); dc("FUTURE", 1, "2099-12-31"); dc("OLD", 1, "2020-01-01"); dc("OFF", 0, "2099-12-31");
    // Campaigns: scheduled or sending.
    const cp = (status) => d7._raw.run("INSERT INTO email_campaigns (status, createdAt, updatedAt) VALUES (?,?,?)", [status, at, at]);
    cp("scheduled"); cp("sending"); cp("draft"); cp("sent"); cp("canceled");
    // Orders: Net 30 unpaid (not void), and open orders with a customer-owned line.
    const order = (id, { net30 = 0, paid = 0, voided = null, completed = null } = {}) => d7._raw.run(
      "INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, net30, paid, voidedAt, completedAt) VALUES (?,?,?,?,?,?,?,?,?)",
      [id, "club", "Pat Example", "pat@example.com", at, net30, paid, voided, completed]);
    order("O-1", { net30: 1 }); order("O-2", { net30: 1, paid: 1 }); order("O-3", { net30: 1, voided: at }); order("O-4", { net30: 1 });
    order("O-5"); order("O-6", { completed: at }); order("O-7", { voided: at });
    const line = (orderId, owned) => d7._raw.run("INSERT INTO order_items (orderId, orgId, name, type, customerOwned) VALUES (?,?,?,?,?)", [orderId, "club", "Club tee", "Tee", owned]);
    line("O-5", 1); line("O-5", 1); line("O-1", 1); line("O-4", 0); line("O-6", 1); line("O-7", 1);
    // Products: digital and shown; per decoration type.
    const prod = (id, type, digital, visible) => d7._raw.run("INSERT INTO products (productId, orgId, type, name, createdAt, updatedAt, decorationType, digital, visible) VALUES (?,?,?,?,?,?,?,?,?)",
      [id, "club", "Tee", "Item " + id, at, at, type, digital, visible]);
    prod("p1", "embroidery", 0, 1); prod("p2", "embroidery", 0, 0); prod("p3", "screenprint", 0, 1); prod("p4", "", 1, 1); prod("p5", "", 1, 0);
    // Time clock: open entries (not ended, not voided).
    let who = 0;
    const te = (ended, voided) => d7._raw.run("INSERT INTO time_entries (userId, kind, startedAt, endedAt, voidedAt) VALUES (?,?,?,?,?)", [++who, "shift", at, ended, voided]);
    te(null, null); te(null, null); te(at, null); te(null, at);
    const u = await L.setupWizardInUse_(d7);
    ok("gift cards: 2 still hold $40.00 (spent and void ones left out)", same(u.giftCards, { count: 2, balanceCents: 4000 }));
    ok("quotes waiting for an answer: 3 (sent, changes asked)", u.quotes === 3);
    ok("discount codes on and not past their last day: 3 (no date, an empty date, a date ahead)", u.discountCodes === 3);
    ok("campaigns scheduled or sending: 2", u.campaigns === 2);
    ok("Net 30 orders unpaid: 2 (paid and void ones left out)", u.net30Unpaid === 2);
    ok("digital products shown: 1", u.digitalProducts === 1);
    ok("products per decoration type, hidden ones included, none for no type", same(u.productsByType, { embroidery: 2, screenprint: 1 }));
    ok("open orders with the customer's own garments: 2 (counted once each; completed and void ones left out)", u.ownGarmentOrders === 2);
    ok("open time entries: 2", u.openTimeEntries === 2);
    const r = await callOn({ DB: d7 })({ action: "getSetupWizard" });
    ok("getSetupWizard answers the same counts", r.status === 200 && same(r.body.inUse, u));
    // A code's last day is the business's calendar day, not UTC's: at 11:30 pm in Chicago on Nov 28 (already Nov 29 in
    // UTC) a code ending Nov 28 still counts and one that ended Nov 27 doesn't.
    d7._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('locale', ?)", [JSON.stringify({ timeZone: "America/Chicago", country: "US" })]);
    dc("LASTDAY", 1, "2026-11-28"); dc("ENDED", 1, "2026-11-27");
    const keptNow = NOW; NOW = RealDate.parse("2026-11-29T05:30:00.000Z");
    ok("a code on its last day in the business's zone counts (UTC is already the next day)", (await L.setupWizardInUse_(d7)).discountCodes === 4);
    ok("…the business day can be passed in: on Nov 27 both count, on Nov 29 neither", (await L.setupWizardInUse_(d7, { today: "2026-11-27" })).discountCodes === 5 &&
      (await L.setupWizardInUse_(d7, { today: "2026-11-29" })).discountCodes === 3);
    const r2 = await callOn({ DB: d7, TIMEZONE: "America/Chicago" })({ action: "getSetupWizard" });
    ok("getSetupWizard counts by the business's day too", r2.status === 200 && r2.body.inUse.discountCodes === 4);
    NOW = keptNow;

    // Older databases: each count is null when its table or column isn't there yet; the rest still count.
    const d8 = await freshDb("0086");
    ok("a database from before digital products (0086) answers null for every count", same(await L.setupWizardInUse_(d8), { giftCards: null, quotes: null, discountCodes: null,
      campaigns: null, net30Unpaid: null, digitalProducts: null, productsByType: null, ownGarmentOrders: null, openTimeEntries: null }));
    const d9 = await freshDb("0118");
    const u9 = await L.setupWizardInUse_(d9);
    ok("one from before decoration types (0118) counts quotes, codes, campaigns and digital products; null for the rest", u9.quotes === 0 && u9.discountCodes === 0 &&
      u9.campaigns === 0 && u9.digitalProducts === 0 && u9.productsByType === null && u9.giftCards === null && u9.net30Unpaid === null && u9.ownGarmentOrders === null &&
      u9.openTimeEntries === null);
    const d10 = await freshDb("0122");
    const u10 = await L.setupWizardInUse_(d10);
    ok("one from before the shop floor (0122): only the time entries are null", u10.openTimeEntries === null && u10.net30Unpaid === 0 && u10.ownGarmentOrders === 0 &&
      same(u10.giftCards, { count: 0, balanceCents: 0 }) && same(u10.productsByType, {}));
    const r9 = await callOn({ DB: d9 })({ action: "getSetupWizard" });
    ok("getSetupWizard on an older database still answers, with its nulls", r9.status === 200 && r9.body.inUse.giftCards === null && r9.body.inUse.quotes === 0);
  }

  console.log("\n=== A new install (fresh) ===");
  {
    const d11 = await freshDb();
    const fresh = () => L.setupWizardFresh_(d11);
    ok("a new database is fresh: no Features saved, no setup answers, no order", (await fresh()) === true);
    let r = await callOn({ DB: d11 })({ action: "getSetupWizard" });
    ok("getSetupWizard says so, with no state", r.status === 200 && r.body.fresh === true && r.body.state === null);
    d11._raw.run("INSERT INTO global_settings (key, value) VALUES ('features', '{}')");
    ok("Features saved once: not fresh", (await fresh()) === false);
    d11._raw.run("DELETE FROM global_settings WHERE key = 'features'");
    await L.saveSetupWizard(d11, null, { dismiss: true, by: "pat@example.com" });
    ok("the questions skipped (or started): not fresh", (await fresh()) === false);
    r = await callOn({ DB: d11 })({ action: "getSetupWizard" });
    ok("…getSetupWizard answers fresh false with the kept state", r.body.fresh === false && r.body.state.dismissedBy === "pat@example.com");
    d11._raw.run("DELETE FROM global_settings WHERE key = 'setupWizard'");
    const at = "2026-11-02T15:00:00.000Z";
    d11._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','${at}','${at}');
      INSERT INTO orders (orderId, orgId, customerName, contact, placedAt) VALUES ('O-1','club','Pat Example','pat@example.com','${at}');`);
    ok("an order on record: not fresh", (await fresh()) === false);
    d11._raw.run("DELETE FROM orders");
    ok("the order gone again: fresh", (await fresh()) === true);
    const broken = { prepare: () => { throw new Error("no database"); } };
    ok("a database that can't be read counts as not fresh (no surprise redirect)", (await L.setupWizardFresh_(broken)) === false);
    const d12 = await freshDb("0006");
    d12._raw.exec("DROP TABLE orders");
    ok("…nor can one with no orders table", (await L.setupWizardFresh_(d12)) === false);
  }

  console.log("\n=== getSetupWizard: ready is booleans only, never a key ===");
  {
    const d13 = await freshDb();
    const SECRETS = { STRIPE_SECRET_KEY: "test-key-for-stub-stripe", STRIPE_WEBHOOK_SECRET: "test-key-for-stub-hook", SHIPPO_API_KEY: "test-key-for-stub-shippo",
      RESEND_API_KEY: "test-key-for-stub-resend", TURNSTILE_SITE_KEY: "test-key-for-stub-site", TURNSTILE_SECRET_KEY: "test-key-for-stub-turnstile",
      R2_PUBLIC_BASE: "https://files.example.com", CF_API_TOKEN: "test-key-for-stub-cf", CF_ACCOUNT_ID: "test-account-for-stub" };
    const envAll = Object.assign({ DB: d13, ROOT_DOMAIN: "example.com", IMAGES: {} }, SECRETS);
    let r = await callOn(envAll)({ action: "getSetupWizard" });
    ok("every service set: all ready, desktop false", r.status === 200 && same(r.body.ready, { stripe: true, shippo: true, email: true, turnstile: true, images: true, desktop: false, cloudflare: true }));
    ok("the answer has state, fresh, inUse, milestones and ready", same(Object.keys(r.body).sort(), ["fresh", "inUse", "milestones", "ready", "state", "status"]));
    ok("every ready value is a boolean", Object.values(r.body.ready).every(v => typeof v === "boolean"));
    const text = JSON.stringify(r.body);
    ok("no key, token, id or address from the environment is in the answer", Object.values(SECRETS).every(v => !text.includes(v)) && !text.includes("test-key-for-stub"));
    r = await callOn({ DB: d13, ROOT_DOMAIN: "example.com" })({ action: "getSetupWizard" });
    ok("nothing set: none ready", same(r.body.ready, { stripe: false, shippo: false, email: false, turnstile: false, images: false, desktop: false, cloudflare: false }));
    r = await callOn({ DB: d13, ROOT_DOMAIN: "example.com", STRIPE_SECRET_KEY: "test-key-for-stub", TURNSTILE_SITE_KEY: "test-key-for-stub", IMAGES: {},
      CF_API_TOKEN: "test-key-for-stub", CF_ACCOUNT_ID: "   " })({ action: "getSetupWizard" });
    ok("half set: Stripe without its webhook secret, Turnstile without its secret, images without a public address, Cloudflare with a blank account: none ready",
      same(r.body.ready, { stripe: false, shippo: false, email: false, turnstile: false, images: false, desktop: false, cloudflare: false }));
    r = await callOn({ DB: d13, ROOT_DOMAIN: "example.com", CF_ACCOUNT_ID: "test-account-for-stub" })({ action: "getSetupWizard" });
    ok("Cloudflare needs the key as well as the account", r.body.ready.cloudflare === false);
    r = await callOn({ DB: d13, EDITION: "desktop" })({ action: "getSetupWizard" });
    ok("the desktop edition says desktop: true", r.status === 200 && r.body.ready.desktop === true && r.body.ready.stripe === false);
  }

  console.log("\n=== The Setup questions row of Setup status ===");
  {
    const d14 = await freshDb();
    const call14 = callOn({ DB: d14, ROOT_DOMAIN: "example.com" });
    const row = async () => (await call14({ action: "getSetupStatus" })).body.items.find(i => i.key === "setupQuestions");
    let w = await row();
    ok("never started: an optional row, not ready, saying where to answer them", w && w.label === "Setup questions" && w.level === "optional" && w.ready === false &&
      w.note === "Not answered yet. Open Settings → Setup questions." && /turn on only what you use/.test(w.affects));
    await call14({ action: "saveSetupWizard", state: { step: "types" } });
    w = await row();
    ok("started: not ready, Started but not applied yet", w.ready === false && w.note === "Started but not applied yet. Finish them under Settings → Setup questions.");
    await call14({ action: "saveSetupWizard", dismiss: true });
    w = await row();
    ok("skipped: ready, Skipped and where to answer them later", w.ready === true && w.note === "Skipped. You can answer them any time under Settings → Setup questions.");
    await call14({ action: "saveGlobalSettingsAll", settings: { setupWizard: { preset: "contract", answers: { types: ["embroidery"] } } } });
    w = await row();
    ok("applied: ready, with no note", w.ready === true && w.note === "");
    await call14({ action: "saveSetupWizard", restart: true });
    w = await row();
    ok("started again after an Apply: still ready (applied before the restart)", w.ready === true && w.note === "");
    const summary = (await call14({ action: "getSetupStatus" })).body.items.filter(i => i.key === "setupQuestions");
    ok("there is one such row", summary.length === 1);
    const desk = (await callOn({ DB: d14, EDITION: "desktop" })({ action: "getSetupStatus" })).body.items.map(i => i.key);
    ok("the desktop edition's list has the row too", desk.includes("setupQuestions"));
    ok("setupStatus without the questions' state has no such row (callers that don't read it)", !L.setupStatus({ ROOT_DOMAIN: "example.com" }, {}).some(i => i.key === "setupQuestions") &&
      !L.setupStatus({ EDITION: "desktop" }, {}).some(i => i.key === "setupQuestions"));
    ok("with setupWizard null it is the never-started row", L.setupStatus({}, { setupWizard: null }).find(i => i.key === "setupQuestions").ready === false);
  }

  console.log("\n=== Who may do what ===");
  {
    const d15 = await freshDb();
    const call15 = callOn({ DB: d15, ROOT_DOMAIN: "example.com" });
    await call15({ action: "saveSetupWizard", state: { step: "types", answers: { types: ["embroidery"] } } });
    const kept = stored(d15);
    let r = await call15({ action: "getSetupWizard" }, "manager");
    ok("a Manager reads the setup questions (settings.global read)", r.status === 200 && r.body.state.step === "types");
    r = await call15({ action: "saveSetupWizard", state: { step: "f:storefront" } }, "manager");
    ok("…but can't save them (settings.global edit)", r.status === 403 && stored(d15) === kept);
    r = await call15({ action: "saveSetupWizard", dismiss: true }, "manager");
    ok("…nor skip them", r.status === 403 && stored(d15) === kept);
    r = await call15({ action: "saveGlobalSettingsAll", settings: { setupWizard: { preset: "contract" } } }, "manager");
    ok("…nor apply them", r.status === 403 && JSON.parse(stored(d15)).appliedAt === null);
    for (const [role, name] of [["staff", "Back office"], ["production", "Production"]]) {
      r = await call15({ action: "getSetupWizard" }, role);
      ok(`${name} can't read them`, r.status === 403 && r.body.status === "error" && !("state" in r.body));
      r = await call15({ action: "saveSetupWizard", state: { step: "x" } }, role);
      ok(`${name} can't save them`, r.status === 403 && stored(d15) === kept);
      r = await call15({ action: "saveGlobalSettingsAll", settings: { setupWizard: {} } }, role);
      ok(`${name} can't apply them`, r.status === 403 && JSON.parse(stored(d15)).appliedAt === null);
    }
    r = await call15({ action: "saveSetupWizard", state: { step: "f:storefront" } }, "admin");
    ok("an Admin saves them", r.status === 200 && r.body.state.step === "f:storefront");
    ok("the permissions: getSetupWizard is settings.global read, saveSetupWizard edit", same(L.ACTION_PERM.getSetupWizard, [["settings.global", "read"]]) &&
      same(L.ACTION_PERM.saveSetupWizard, [["settings.global", "edit"]]));
    ok("the built-in roles: Admin and Manager read, only Admin saves", roles.may("admin", "saveSetupWizard") && !roles.may("manager", "saveSetupWizard") &&
      roles.may("manager", "getSetupWizard") && !roles.may("staff", "getSetupWizard") && !roles.may("production", "getSetupWizard"));
    ok("Apply's section needs what saveSetupWizard needs", L.ordersApi.GLOBAL_SETTINGS_SECTIONS_.setupWizard.action === "saveSetupWizard" &&
      L.ordersApi.GLOBAL_SETTINGS_SECTIONS_.setupWizard.label === "Setup questions");
    ok("both actions are admin actions, and a draft save touches no month", L.ordersApi.CATALOG_ADMIN_ACTIONS.has("getSetupWizard") &&
      L.ordersApi.CATALOG_ADMIN_ACTIONS.has("saveSetupWizard") && L.ordersApi.NO_MONTH_ACTIONS.has("saveSetupWizard") && !L.ordersApi.NO_MONTH_ACTIONS.has("getSetupWizard"));
    ok("the Settings menu's Setup questions item follows Global settings: the function stays Global settings' own, listed once",
      L.ITEM_OF_FN["settings.global"] === "settings" && L.PERM_FUNCTIONS.filter(f => f === "settings.global").length === 1 &&
      L.PERMISSION_AREAS.find(m => m.key === "settings").items.some(i => i.hash === "getstarted" && i.label === "Setup questions" && i.follows === "settings"));
  }

  console.log("\n=== A database error isn't a refusal ===");
  {
    const d16 = await freshDb();
    const realPrepare = d16.prepare.bind(d16), realError = console.error;
    d16.prepare = (sql) => { if (/INSERT OR REPLACE INTO global_settings/.test(sql)) throw new Error("disk full"); return realPrepare(sql); };
    console.error = () => {};
    // The error goes on up (the Worker answers it as a server error), rather than being turned into a 400 message.
    const r = await callOn({ DB: d16 })({ action: "saveSetupWizard", state: { step: "types" } }).catch(e => ({ thrown: e }));
    console.error = realError; d16.prepare = realPrepare;
    ok("a failed write is not answered as the owner's mistake (no 400 with its message), and nothing is kept",
      (r.thrown ? /disk full/.test(r.thrown.message) : r.status >= 500) && stored(d16) === null);
  }

  finished = true;
})();
