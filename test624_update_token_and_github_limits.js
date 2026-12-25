// Update now (functions/_lib/selfUpdate.js, and its box in public/admin.js):
//   A. Right after connecting, the part of the site that answers may not have the new token yet (Cloudflare restarts it
//      with the secret within seconds). The page said the token was no longer on the site.
//   B. GitHub asking for a wait (403 or 429, the hourly limit or a "secondary" one) was taken for a bad token, and ended
//      the update, which then began again from nothing. Now it waits and goes on from where it was.
//   C. The page meanwhile.
// GitHub and Cloudflare are test519's stand-in, with the limits put in front of it. Invented names.
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { makeAuth } = require("./testlib/auth-harness");
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const t519 = read("test519_self_update.js");
const { fakeWorld, TOKEN, COPY, OLD, NEW, blobSha } = new Function("crypto", "Buffer", "Response", t519.slice(t519.indexOf("const OLD ="), t519.indexOf("(async () => {")) + "\nreturn { fakeWorld, TOKEN, COPY, OLD, NEW, blobSha };")(crypto, Buffer, Response);
const SECOND = 1000, MIN = 60 * SECOND;
const answer = (status, message, headers = {}) => new Response(JSON.stringify({ message }), { status, headers: { "Content-Type": "application/json", ...headers } });

(async () => {
  const S = await import("./functions/_lib/selfUpdate.js");
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  const cfEnv = { CF_API_TOKEN: "cf-key", CF_ACCOUNT_ID: "acct-1", CF_WORKER_NAME: "opendecodesk" };
  const T = Date.now();
  let W, limit;                                  // limit(method, path) → an answer in GitHub's place, or nothing
  const world = () => { W = fakeWorld(); W.cf.r2On = true; limit = null; d1.q("DELETE FROM global_settings WHERE key IN ('webUpdateRun', 'webUpdateCopy')"); };
  const fetchImpl = async (url, init = {}) => { const u = new URL(url), a = u.host === "api.github.com" && limit ? limit((init.method || "GET").toUpperCase(), u.pathname) : null; if (a) { W.calls.push({ host: u.host, method: "limited", path: u.pathname }); return a; } return W.fetchImpl(url, init); };
  const io = (ms = 0) => ({ fetch: fetchImpl, now: T + ms, version: OLD, exportWaitMs: 0, pollMs: 0, hostname: "admin.example.com" });
  const fails = async (p) => { try { await p; return null; } catch (e) { return e; } };
  const env = (token) => Object.assign({ DB: d1 }, cfEnv, token ? { GITHUB_UPDATE_TOKEN: token } : {});
  const stored = () => JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'webUpdateRun'")[0].value);
  const newer = () => d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('webUpdateCheck', ?)", JSON.stringify({ checkedAt: new Date(T).toISOString(), ok: true, latest: { version: NEW, url: "" } }));
  newer();

  console.log("=== A. Right after connecting ===");
  world();
  const connected = () => S.connectSelfUpdate(env(), { token: TOKEN, repo: COPY, hostname: "admin.example.com" }, io());
  await connected();
  let st = await S.selfUpdateStatus(env(), io(2 * SECOND));
  ok("two seconds later, on a part of the site without the token yet: connected, and Update now is offered", st.tokenSet === true && !st.blocker && st.copy.repo === COPY && st.available === NEW);
  let run = await S.startSelfUpdate(env(), { by: 1 }, io(3 * SECOND));
  let before = W.calls.length, e = await fails(S.stepSelfUpdate(env(), { id: run.id }, io(4 * SECOND)));
  ok("…pressed at once, a step asks the page to wait a moment, and the update isn't ended", !!e && e.code === "busy" && stored().phase === "backup" && !stored().busyUntil && W.calls.length === before);
  e = await fails(S.stepSelfUpdate(env("github_pat_" + "o".repeat(30) + "old9"), { id: run.id }, io(5 * SECOND)));
  ok("…the token from before a new one was connected isn't used either", !!e && e.code === "busy" && W.calls.length === before);
  run = await S.stepSelfUpdate(env(TOKEN), { id: run.id }, io(8 * SECOND));
  ok("…and with the token there it goes on", run.phase === "export");
  st = await S.selfUpdateStatus(env(), io(6 * MIN));
  ok("a token that still isn't there minutes later is gone, and the page says so", st.tokenSet === false && st.blocker !== "");
  ok("…also when the time it was connected is missing, or far ahead", await (async () => {
    for (const at of [null, new Date(T + 60 * MIN).toISOString()]) { d1.q("UPDATE global_settings SET value = ? WHERE key = 'webUpdateCopy'", JSON.stringify({ repo: COPY, branch: "main", connectedAt: at, last4: "ab12" })); if ((await S.selfUpdateStatus(env(), io())).tokenSet) return false; }
    return true; })());
  ok("a copy connected long ago with its token there is as before", (await S.selfUpdateStatus(env(TOKEN), io(9e9))).tokenSet === true);

  console.log("\n=== B. GitHub asks for a wait ===");
  const reset = (min) => ({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor((Date.now() + min * MIN) / 1000)) });
  const HOURLY = "API rate limit exceeded for user ID 1.", SECONDARY = "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.";
  const kinds = [["the hourly limit, 403", () => answer(403, HOURLY, reset(20)), 20 * MIN], ["the hourly limit, 429", () => answer(429, HOURLY, reset(20)), 20 * MIN],
    ["a secondary limit, 403 with retry-after", () => answer(403, SECONDARY, { "retry-after": "90", "x-ratelimit-remaining": "4000" }), 90 * SECOND], ["a secondary limit, 429 with retry-after", () => answer(429, SECONDARY, { "retry-after": "90" }), 90 * SECOND],
    ["a secondary limit, 403 and only its message", () => answer(403, SECONDARY), MIN], ["429 and nothing else", () => new Response("", { status: 429 }), MIN],
    ["used up, and a reset that has passed", () => answer(403, HOURLY, reset(-5)), 5 * SECOND], ["a wait of days", () => answer(429, HOURLY, { "retry-after": "999999" }), 65 * MIN]];
  const near = (ms, want) => Math.abs(ms - want) < 20 * SECOND;
  for (const [what, a, wait] of kinds) {
    world();
    const at = []; for (const where of ["/user/repos", "/repos/" + COPY, "/repos/" + COPY + "/contents/functions/_lib/version.js"]) { limit = (m, p) => (p === where ? a() : null); at.push(await fails(S.connectSelfUpdate(env(), { token: TOKEN, repo: where === "/user/repos" ? "" : COPY }, io()))); }
    ok(`connecting, ${what}: said to be GitHub's limit, not the token, whichever call meets it`, at.every((x) => x && x.userFacing && x.code === "github_limit" && /limiting/.test(x.message) && /doesn't mean anything is wrong with the token/.test(x.message) && !/new one|any repository|look like a copy/.test(x.message)) && !W.cf.secrets.GITHUB_UPDATE_TOKEN);
    limit = null; await connected(); run = await S.startSelfUpdate(env(TOKEN), {}, io());
    limit = a; run = await S.stepSelfUpdate(env(TOKEN), { id: run.id }, io());
    ok("…during an update: it waits as long as it was asked to, and isn't ended", run.phase === "backup" && run.next && !run.error && !!run.waitUntil && near(Date.parse(run.waitUntil) - T, wait));
  }
  const LOGINS = "Maximum number of login attempts exceeded. Please try again later.";
  const refused = [["refused for a while after too many wrong tokens", () => answer(403, LOGINS), "github_token"], ["…with a time to wait given", () => answer(429, LOGINS, { "retry-after": "60" }), "github_token"], ["a bad token", () => answer(401, "Bad credentials", { "x-ratelimit-remaining": "0" }), "github_token"], ["a token without the right", () => answer(403, "Resource not accessible by personal access token", { "x-ratelimit-remaining": "4990" }), "github_permission"],
    ["…on the last request of the hour", () => answer(403, "Resource not accessible by personal access token", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }), "github_permission"], ["not found", () => answer(404, "Not Found"), "github_permission"], ["GitHub down", () => answer(502, "Bad gateway"), "github_error"]];
  for (const [what, a, code] of refused) {
    world(); await connected(); run = await S.startSelfUpdate(env(TOKEN), {}, io()); limit = a;
    run = await S.stepSelfUpdate(env(TOKEN), { id: run.id }, io());
    limit = (m, p) => (p === "/repos/" + COPY + "/contents/functions/_lib/version.js" ? a() : null); e = await fails(connected());
    ok(`${what} is still what it was: the update ends and says why`, run.phase === "failed" && run.code === code && !run.waitUntil && !!e && e.code === (what === "not found" ? "not_a_copy" : code));
  }

  world(); limit = () => answer(403, LOGINS); e = await fails(connected());
  ok("too many wrong tokens: the token isn't said to be fine, and what to do is", /may have expired or been deleted/.test(e.message) && /in a few minutes/.test(e.message) && !/doesn't mean/.test(e.message));

  // A whole update, with a limit met once in every place GitHub is asked, and then again and again while copying.
  world();
  const release = {}; for (let i = 0; i < 40; i++) release["part" + i + ".js"] = "part " + i;
  const up = W.repos["OpenDecoDesk/opendecodesk"].refs["web-v" + NEW], tree = W.trees.get(W.commits.get(up).tree);
  for (const [p, c] of Object.entries(release)) { const b = Buffer.from(c), s = blobSha(b); W.blobs.set(s, b); tree.set(p, { mode: "100644", sha: s }); }
  await connected(); run = await S.startSelfUpdate(env(TOKEN), {}, io());
  const blobsMade = () => W.calls.filter((c) => c.method === "POST" && /\/git\/blobs$/.test(c.path)).length;
  let clock = 0, waits = 0, lost = false, copied = 0, posts = 0; const met = new Set();
  limit = (m, p) => { const place = m + " " + p.replace(/blobs\/\w+$/, "blobs/x").replace(/commits\/\w+$/, "commits/x"); if (m === "POST" && /blobs$/.test(p) && ++posts % 7 === 0) return answer(403, SECONDARY, { "retry-after": "60" }); if (met.has(place)) return null; met.add(place); return answer(met.size % 2 ? 403 : 429, HOURLY, { "retry-after": "1200" }); };
  for (let i = 0; i < 200 && (run.next || run.phase === "conflicts"); i++) {
    run = await S.stepSelfUpdate(env(TOKEN), { id: run.id, replace: run.phase === "conflicts" }, io(clock));
    if (run.copied < copied) lost = true; copied = Math.max(copied, run.copied || 0);
    if (run.waitUntil) {
      waits++;
      const n = W.calls.length, early = await S.stepSelfUpdate(env(TOKEN), { id: run.id }, io(clock + 30 * SECOND));
      if (W.calls.length !== n || early.waitUntil !== run.waitUntil) lost = true;     // before its time: nothing is asked of GitHub
      clock = Date.parse(run.waitUntil) - T + SECOND;
    } else clock += SECOND;
  }
  ok("an update that meets a limit at every kind of request, and over and over while it copies, still ends in the one commit", run.phase === "deploying" && waits >= 12 && W.commits.get(W.repos[COPY].refs.main).parents.length === 1 && Object.entries(release).every(([p, c]) => W.copyFiles().get(p).toString() === c));
  ok("…with nothing done twice: files already copied stay copied, and no call to GitHub before the time", !lost && blobsMade() === run.files - 1);   // one file of them is only removed
  ok("…and the backup and restore point named in the commit aren't old, though it took hours, and there were two at most", clock > 3 * 60 * MIN && T + clock - Date.parse(run.backup.at) < 90 * MIN && W.cf.objects.size <= 2 && W.commits.get(W.repos[COPY].refs.main).message.includes(run.backup.key) && W.cf.objects.has(run.backup.bucket + "/" + run.backup.key));

  // Held up just before the commit.
  const toCommit = async () => { world(); await connected(); run = await S.startSelfUpdate(env(TOKEN), {}, io()); for (let i = 0; i < 60 && run.phase !== "commit"; i++) run = await S.stepSelfUpdate(env(TOKEN), { id: run.id, replace: run.phase === "conflicts" }, io()); };
  const held = async (min) => { limit = (m, p) => (m === "POST" && /git\/trees$/.test(p) ? answer(403, HOURLY, { "retry-after": String(min * 60) }) : null); run = await S.stepSelfUpdate(env(TOKEN), { id: run.id }, io()); limit = null; };
  const again = (min) => S.stepSelfUpdate(env(TOKEN), { id: run.id }, io(min * MIN));
  await toCommit(); let made = blobsMade(), old = run.backup.key; await held(65); run = await again(66);
  ok("held up for the longest single wait: it commits, with the backup it has", run.phase === "deploying" && run.backup.key === old && W.cf.objects.size === 1);
  // Two such waits, one after the other.
  const heldLong = async () => { await toCommit(); made = blobsMade(); old = run.backup.key; await held(65); limit = () => answer(403, HOURLY, { "retry-after": "3600" }); run = await again(66); limit = null; W.cf.exportPolls = 0; };
  await heldLong(); const main0 = W.repos[COPY].refs.main; run = await again(127);
  ok("…for more: nothing is committed on the old backup, a new one is made first", run.phase === "backup" && run.next && !run.backup && !run.bookmark && W.repos[COPY].refs.main === main0);
  const went = []; for (let i = 0; i < 20 && run.next; i++) { went.push(run.phase); run = await again(127 + i / 60); }
  ok("…then the commit, with no file copied again and no question asked again", [...new Set(went)].join() === "backup,export,commit" && run.phase === "deploying" && run.backup.key !== old && W.cf.objects.size === 2 && blobsMade() === made && W.commits.get(W.repos[COPY].refs.main).message.includes(run.backup.key));
  await heldLong(); await again(127); run = await S.cancelSelfUpdate(env(TOKEN), io(128 * MIN));
  ok("…or it is cancelled meanwhile, with nothing changed", run.phase === "cancelled");
  await heldLong(); W.repos[COPY].refs.main = (() => { const c = W.commits.get(W.repos[COPY].refs.main), s = "c0mm1tother"; W.commits.set(s, { tree: c.tree, parents: [W.repos[COPY].refs.main], message: "mine" }); return s; })();
  for (let i = 0; i < 20 && run.next; i++) run = await again(127 + i / 60);
  ok("…and a change pushed to the copy meanwhile still stops it", run.phase === "failed" && run.code === "branch_moved" && W.repos[COPY].refs.main === "c0mm1tother");

  // A whole day of limits, met at each step in turn: with a short wait, an hour's, or the longest.
  const places = { "the first check": [/compare/, 1], "the plan": [/git\/ref\/heads/, 1], "copying": [/git\/blobs$/, 1], "the commit": [/git\/trees$/, 2] };
  for (const [what, [place, most]] of Object.entries(places)) for (const wait of [60, 3600, 99999]) {
    world(); await connected(); run = await S.startSelfUpdate(env(TOKEN), {}, io());
    limit = (m, p) => (place.test(p) && (what !== "the commit" || m === "POST") ? answer(429, SECONDARY, { "retry-after": String(wait) }) : null);
    const main = W.repos[COPY].refs.main; let at = 0;
    while ((run.next || run.phase === "conflicts") && at < 24 * 60 * MIN) { W.cf.exportPolls = 2; run = await S.stepSelfUpdate(env(TOKEN), { id: run.id, replace: run.phase === "conflicts" }, io(at)); at = run.waitUntil ? Date.parse(run.waitUntil) - T + SECOND : at + SECOND; }
    ok(`a day of limits at ${what}, ${wait} seconds at a time: ${most === 1 ? "one backup at most" : "two backups at most"}, and it ends saying why, with nothing changed`, run.phase === "failed" && run.code === "github_limit_long" && /GitHub has been limiting/.test(run.error) && /Nothing in your copy has changed/.test(run.error) && /later/.test(run.error) && !run.waitUntil && W.cf.objects.size <= most && W.repos[COPY].refs.main === main && at < 14 * 60 * MIN);
  }
  limit = null; run = await S.startSelfUpdate(env(TOKEN), {}, io(25 * 60 * MIN));
  ok("…and it can be started again after", run.phase === "backup" && run.next);

  const waiting = async () => { world(); await connected(); run = await S.startSelfUpdate(env(TOKEN), {}, io()); limit = () => answer(403, HOURLY, { "retry-after": "3000" }); return (run = await S.stepSelfUpdate(env(TOKEN), { id: run.id }, io())); };
  await waiting(); limit = null;
  ok("a wait of 50 minutes isn't an update that was left; a quarter of an hour after it, it is", S.runView(stored(), OLD, T + 49 * MIN).next && S.runView(stored(), OLD, T + 60 * MIN).next && S.runView(stored(), OLD, T + 60 * MIN).waitUntil === null && S.runView(stored(), OLD, T + 66 * MIN).phase === "cancelled");
  e = await fails(S.startSelfUpdate(env(TOKEN), {}, io(20 * MIN)));
  ok("…another can't be started beside it", !!e && /running|busy/.test(e.code));
  run = await S.cancelSelfUpdate(env(TOKEN), io(21 * MIN));
  ok("…it can be cancelled, and then another started", run.phase === "cancelled" && run.waitUntil === null && (await S.startSelfUpdate(env(TOKEN), {}, io(22 * MIN))).phase === "backup");

  // Through the real request handler.
  const A = await makeAuth({ webVersion: OLD });
  const admin = await A.firstAdmin("Alex Admin", "alex@example.com");
  Object.assign(A.env, cfEnv);
  A.d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('webUpdateCheck', ?)", JSON.stringify({ checkedAt: new Date().toISOString(), ok: true, latest: { version: NEW, url: "" } }));
  world(); const realFetch = globalThis.fetch; globalThis.fetch = fetchImpl;
  try {
    const password = "correct horse battery";
    limit = () => answer(403, SECONDARY);
    let g = await A.orders({ action: "connectSelfUpdate", token: TOKEN, repo: COPY, password }, admin);
    ok("the request says it is GitHub's limit", g.status === 400 && g.body.code === "github_limit" && /Try again in a minute/.test(g.body.message));
    limit = null; g = await A.orders({ action: "connectSelfUpdate", token: TOKEN, repo: COPY, password }, admin);
    ok("connected: the answer itself says the token is set, though this part of the site was started without it", g.status === 200 && g.body.selfUpdate.tokenSet === true && !g.body.selfUpdate.blocker);
    g = await A.orders({ action: "startSelfUpdate", password }, admin); const id = g.body.selfUpdate.run.id;
    g = await A.orders({ action: "stepSelfUpdate", id }, admin);
    ok("…Update now at once: the step answers 409, which the page takes as \"try again\"", g.status === 409 && g.body.code === "busy");
    A.env.GITHUB_UPDATE_TOKEN = TOKEN; limit = () => answer(429, HOURLY, reset(10));
    g = await A.orders({ action: "stepSelfUpdate", id }, admin);
    ok("a limit during a step: the page is told until when, and no failure goes in the audit log", g.status === 200 && Date.parse(g.body.selfUpdate.run.waitUntil) > Date.now() + 9 * MIN && A.audit("settings.self_update_failed").length === 0);
  } finally { globalThis.fetch = realFetch; }

  console.log("\n=== C. The page ===");
  const { JSDOM } = require("jsdom");
  const js = read("public/admin.js"), part = js.slice(js.indexOf("// One-click update (functions/_lib/selfUpdate.js"), js.indexOf("function updatesSettingsHtml_"));
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const page = (answers) => {
    const dom = new JSDOM('<div id="selfUpdateBox"></div>'), doc = dom.window.document, sent = [], seen = [];
    const fetchStub = async (url, init) => { const b = JSON.parse(init.body); sent.push(b.action); seen.push(doc.getElementById("selfUpdateBox").textContent); const a = answers(b.action, sent.length); if (!a) throw new Error("no network"); return { ok: !a.status, status: a.status || 200, json: async () => a.body || { status: "ok", selfUpdate: a } }; };
    const make = new Function("window", "document", "fetch", "adminDesktop_", "escapeHtml", "inventoryModal_", "adminSessionEnded_", "sessionStorage", "adminTime_", "let adminKey = 'cookie';\n" + part + "\nreturn { draw: selfUpdateDraw_, drive: selfUpdateDrive_ };");
    return { doc, sent, seen, text: () => doc.getElementById("selfUpdateBox").textContent, ...make(dom.window, doc, fetchStub, () => false, esc, null, () => {}, { getItem: () => null, removeItem: () => {} }, (iso, o) => new Intl.DateTimeFormat("en-US", { timeZone: "Pacific/Auckland", ...o }).format(new Date(iso))) };
  };
  const until = "2030-01-01T02:05:00.000Z";   // 3:05 PM at the business
  const at = (phase, extra = {}) => ({ blocker: "", copy: { repo: COPY, branch: "main", last4: "ab12" }, tokenSet: true, available: NEW, bucket: "b", tokenLink: "https://github.com/x", run: { id: "r1", from: OLD, target: NEW, phase, next: ["backup", "copy", "commit"].includes(phase), files: 40, copied: 16, conflicts: [], conflictCount: 0, waitUntil: null, ...extra } });
  let P = page(() => at("commit"));
  P.draw(at("commit", { waitUntil: until, cloudflareWait: true }));
  ok("a temporary database check failure names Cloudflare without blaming GitHub or the token",
    /Cloudflare couldn't verify/.test(P.text()) && /progress is saved/.test(P.text()) &&
    !/GitHub is limiting|wrong with the token/.test(P.text()) && P.doc.getElementById("suKeepGoing"));
  P = page(() => at("copy")); P.draw(at("copy", { waitUntil: until }));
  ok("a run that waits, found when the page opens: until when, that nothing is lost, Keep going and Cancel", /GitHub is limiting/.test(P.text()) && /until about 3:05/.test(P.text()) && /nothing done so far is lost/.test(P.text()) && /Press Keep going/.test(P.text()) && P.doc.getElementById("suKeepGoing") && P.doc.getElementById("suCancel") && !/undefined|Invalid Date/.test(P.text()));
  let k = 0;
  P = page((a) => (a === "getSelfUpdate" ? (++k === 1 ? at("copy", { waitUntil: until }) : k === 2 ? null : at("copy")) : P.sent.filter((x) => x === "stepSelfUpdate").length === 1 ? at("copy", { waitUntil: until }) : at("failed", { error: "end" })));
  await P.drive(at("copy"), { pauseMs: 0, pollMs: 0 });
  ok("driving it: it waits, asking only whether the time has come (a lost connection doesn't end it), then takes the step again", P.sent.join() === "stepSelfUpdate,getSelfUpdate,getSelfUpdate,getSelfUpdate,stepSelfUpdate");
  ok("…saying that it goes on by itself, with Cancel and without Keep going", /goes on by itself then, while this page is open/.test(P.seen[1]) && /Cancel the update/.test(P.seen[1]) && !/Keep going/.test(P.seen[1]) && !/GitHub is limiting/.test(P.seen[4]));
  P = page(() => at("cancelled")); await P.drive(at("copy", { waitUntil: until }), { pauseMs: 0, pollMs: 0 });
  ok("cancelled meanwhile: it stops there", P.sent.join() === "getSelfUpdate" && !/GitHub is limiting/.test(P.text()));
  P = page(() => ({ status: 403, body: { status: "error", message: "no" } })); await P.drive(at("copy", { waitUntil: until }), { pauseMs: 0, pollMs: 0 });
  ok("no longer allowed: it stops asking", P.sent.length === 1);
  P = page(() => null); const driving = P.drive(at("copy", { waitUntil: until }), { pauseMs: 0, pollMs: 5 }); await new Promise((r) => setTimeout(r, 30)); P.doc.getElementById("selfUpdateBox").remove(); await driving; const n = P.sent.length; await new Promise((r) => setTimeout(r, 30));
  ok("the page left: it stops asking", P.sent.length === n);
})().catch((e) => { console.error(e); process.exitCode = 1; });
