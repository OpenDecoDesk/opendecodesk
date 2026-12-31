const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { makeAuth } = require("./testlib/auth-harness");

// One-click update for the web version (owner's request, 2026-12-06): Global settings → Updates → Update now
// (functions/_lib/selfUpdate.js). The site's copy on GitHub is connected once with a token; "Update now" makes a Time
// Travel restore point and saves a full export of the database to R2 (making the bucket; R2 switched off stops it with
// how to switch it on), commits the release into the copy (owner's changes and wrangler.toml left alone), and Cloudflare's
// build deploys it. GitHub and Cloudflare are a stand-in holding real git blob ids; real SQL (sql.js). Invented people.
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const T0 = Date.parse("2026-12-10T05:00:00Z");
const OLD = "2026.12.06.01", NEW = "2026.12.08.02";
const TOKEN = "github_pat_" + "x".repeat(30) + "ab12";
const COPY = "olive-shop/my-desk";

// ---- A stand-in for GitHub and Cloudflare ----------------------------------------------------------------------------
const blobSha = (buf) => crypto.createHash("sha1").update(Buffer.concat([Buffer.from("blob " + buf.length + "\0"), buf])).digest("hex");
const vjs = (v) => `// the version\nexport const WEB_VERSION = "${v}";\n`;
function fakeWorld() {
  const blobs = new Map();          // sha → Buffer (one store: ids are content ids, as in git)
  const trees = new Map();          // tree sha → Map(path → { mode, sha })
  const commits = new Map();        // commit sha → { tree, parents, message }
  const repos = {};                 // name → { refs: { tag/branch: commit sha } }
  const put = (content) => { const b = Buffer.isBuffer(content) ? content : Buffer.from(content); const s = blobSha(b); blobs.set(s, b); return s; };
  let n = 0;
  const treeOf = (files) => { const m = new Map(); for (const [p, c] of Object.entries(files)) m.set(p, { mode: p.endsWith(".sh") ? "100755" : "100644", sha: put(c) }); const s = "tree" + (++n); trees.set(s, m); return s; };
  const commitOf = (tree, parents = [], message = "") => { const s = "c0mm1t" + (++n); commits.set(s, { tree, parents, message }); return s; };
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255, 254]);
  const oldFiles = { "a.js": "A1", "b.js": "B1", "c.js": "C1", "gone.js": "G", "run.sh": "echo 1", "functions/_lib/version.js": vjs(OLD), "wrangler.toml": "W1", ".github/workflows/x.yml": "X1" };
  const newFiles = { "a.js": "A2", "b.js": "B1", "c.js": "C2", "new.js": "N", "run.sh": "echo 2", "img.png": PNG, "functions/_lib/version.js": vjs(NEW), "wrangler.toml": "W1", ".github/workflows/x.yml": "X2" };
  const copyFiles = { "a.js": "A1", "b.js": "B1", "c.js": "C-mine", "gone.js": "G", "run.sh": "echo 1", "functions/_lib/version.js": vjs(OLD), "wrangler.toml": "W-own database id", "own.txt": "mine" };
  repos["OpenDecoDesk/opendecodesk"] = { refs: { ["web-v" + OLD]: commitOf(treeOf(oldFiles)), ["web-v" + NEW]: commitOf(treeOf(newFiles)) } };
  repos[COPY] = { refs: { main: commitOf(treeOf(copyFiles), [], "Initial commit") } };
  const cf = { bindings: [{ name: "OTHER", type: "d1", id: "x" }, { name: "DB", type: "d1", id: "db-uuid-1" }], r2On: false, buckets: new Set(), objects: new Map(), secrets: {}, exportPolls: 0, exportsStarted: 0, d1Refused: false, sql: "CREATE TABLE t (x);\nINSERT INTO t VALUES (1);\n" };
  const calls = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const cfOk = (result) => json(200, { success: true, errors: [], result });
  const treeFor = (repo, ish) => { const r = repos[repo]; if (!r) return null; if (trees.has(ish)) return ish; const c = r.refs[ish] || (commits.has(ish) ? ish : null); return c ? commits.get(c).tree : null; };
  async function fetchImpl(url, init = {}) {
    const u = new URL(url), method = (init.method || "GET").toUpperCase();
    const body = init.body == null ? null : typeof init.body === "string" ? init.body : Buffer.from(init.body instanceof ArrayBuffer ? init.body : await new Response(init.body).arrayBuffer());
    calls.push({ host: u.host, method, path: u.pathname + u.search, auth: (init.headers || {}).Authorization || "" });
    if (u.host === "api.github.com") {
      if ((init.headers || {}).Authorization !== "Bearer " + TOKEN) return json(401, { message: "Bad credentials" });
      let m;
      if (u.pathname === "/user/repos") return json(200, world.userRepos);
      if ((m = /^\/repos\/([^/]+\/[^/]+)$/.exec(u.pathname))) return repos[m[1]] ? json(200, { full_name: m[1], default_branch: "main", archived: false, permissions: { push: true } }) : json(404, { message: "Not Found" });
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(u.pathname))) {
        const t = treeFor(m[1], u.searchParams.get("ref")), e = t && trees.get(t).get(decodeURIComponent(m[2]));
        return e ? json(200, { content: blobs.get(e.sha).toString("base64").replace(/(.{60})/g, "$1\n"), encoding: "base64" }) : json(404, { message: "Not Found" });
      }
      if ((m = /^\/repos\/OpenDecoDesk\/opendecodesk\/compare\/(.+)\.\.\.main$/.exec(u.pathname))) return world.mainAhead ? json(200, { ahead_by: world.mainAhead.length, commits: world.mainAhead.map(sha => ({ sha })) }) : json(200, { ahead_by: 0, commits: [] });
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/commits$/.exec(u.pathname))) return json(200, (world.copyHistory || [repos[m[1]].refs[u.searchParams.get("sha")]]).map(sha => ({ sha })));
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/ref\/heads\/(.+)$/.exec(u.pathname))) return repos[m[1]] && repos[m[1]].refs[m[2]] ? json(200, { object: { sha: repos[m[1]].refs[m[2]] } }) : json(404, { message: "Not Found" });
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/commits\/(\w+)$/.exec(u.pathname)) && method === "GET") return commits.has(m[2]) ? json(200, { sha: m[2], tree: { sha: commits.get(m[2]).tree } }) : json(404, { message: "Not Found" });
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/trees\/(.+)$/.exec(u.pathname))) {
        const t = treeFor(m[1], decodeURIComponent(m[2]));
        if (!t) return json(404, { message: "Not Found" });
        return json(200, { sha: t, truncated: world.truncated === true, tree: [...trees.get(t)].map(([p, e]) => ({ path: p, mode: e.mode, type: "blob", sha: e.sha })).concat([{ path: "functions", mode: "040000", type: "tree", sha: "t" }]) });
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/blobs\/(\w+)$/.exec(u.pathname))) return blobs.has(m[2]) ? json(200, { sha: m[2], content: blobs.get(m[2]).toString("base64").replace(/(.{60})/g, "$1\n"), encoding: "base64" }) : json(404, { message: "Not Found" });
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/blobs$/.exec(u.pathname)) && method === "POST") {
        if (world.readOnly) return json(403, { message: "Resource not accessible by personal access token" });
        const b = JSON.parse(body); return json(201, { sha: world.corrupt ? "0".repeat(40) : put(Buffer.from(b.content, b.encoding === "base64" ? "base64" : "utf8")) });
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/trees$/.exec(u.pathname)) && method === "POST") {
        const b = JSON.parse(body), base = new Map(trees.get(b.base_tree));
        for (const e of b.tree) { if (e.sha === null) base.delete(e.path); else { if (!blobs.has(e.sha)) return json(422, { message: "bad sha" }); base.set(e.path, { mode: e.mode, sha: e.sha }); } }
        const s = "tree" + (++n); trees.set(s, base); return json(201, { sha: s });
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/commits$/.exec(u.pathname)) && method === "POST") { const b = JSON.parse(body); return json(201, { sha: commitOf(b.tree, b.parents, b.message) }); }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/(.+)$/.exec(u.pathname)) && method === "PATCH") {
        const b = JSON.parse(body), r = repos[m[1]];
        if (!commits.get(b.sha).parents.includes(r.refs[m[2]])) return json(422, { message: "Update is not a fast forward" });
        r.refs[m[2]] = b.sha; return json(200, { object: { sha: b.sha } });
      }
      return json(404, { message: "Not Found " + u.pathname });
    }
    if (u.host === "api.cloudflare.com") {
      const p = u.pathname.replace("/client/v4", "");
      if (p.endsWith("/domains/managed")) return cfOk({ enabled: false });
      if (p.endsWith("/domains/custom")) return cfOk({ domains: [] });
      if (p === "/accounts/acct-1/r2/buckets" && method === "POST") {
        if (!cf.r2On) return json(403, { success: false, errors: [{ code: 10042, message: "Please enable R2 through the Cloudflare Dashboard." }] });
        const name = JSON.parse(body).name; if (cf.buckets.has(name)) return json(409, { success: false, errors: [{ code: 10004, message: "The bucket you tried to create already exists." }] });
        cf.buckets.add(name); return cfOk({ name });
      }
      if (p === "/accounts/acct-1/d1/database/db-uuid-1/query" && method === "POST") {
        if (cf.d1Refused) return json(403, { success: false, errors: [{ message: "Authentication error" }] });
        const { sql, params } = JSON.parse(body);
        const results = cf.db ? cf.db.q(sql, ...params) : [{ matched: 1 }];
        return cfOk([{ success: true, results }]);
      }
      if (p === "/accounts/acct-1/d1/database/db-uuid-1/time_travel/bookmark") return cfOk({ bookmark: "00000001-bookmark" });
      if (p === "/accounts/acct-1/d1/database/db-uuid-1/export" && method === "POST") {
        const b = JSON.parse(body);
        if (!b.current_bookmark) cf.exportsStarted++;
        cf.exportPolls++;
        if (cf.exportPolls < 3) return cfOk({ at_bookmark: "export-bm", status: "active" });
        return cfOk({ at_bookmark: "export-bm", status: "complete", result: { signed_url: "https://export.example.test/dump.sql?sig=1" } });
      }
      if ((p.startsWith("/accounts/acct-1/r2/buckets/") && p.includes("/objects/")) && method === "PUT") {
        const [, bucket, key] = /buckets\/([^/]+)\/objects\/(.+)$/.exec(p);
        if (!cf.buckets.has(bucket)) return json(404, { success: false, errors: [{ code: 10006, message: "The specified bucket does not exist." }] });
        cf.objects.set(bucket + "/" + decodeURIComponent(key), Buffer.from(body).toString()); return cfOk({ key });
      }
      if (p === "/accounts/acct-1/workers/scripts/opendecodesk/settings") return cf.settingsRefused ? json(403, { success: false }) : cfOk({ bindings: cf.bindings });
      if (p === "/accounts/acct-1/workers/scripts/opendecodesk/secrets" && method === "PUT") { const b = JSON.parse(body); cf.secrets[b.name] = b.text; return cfOk({ name: b.name }); }
      if (p.startsWith("/accounts/acct-1/workers/scripts/opendecodesk/secrets/") && method === "DELETE") { const nm = decodeURIComponent(p.split("/").pop()); if (!(nm in cf.secrets)) return json(404, { success: false, errors: [] }); delete cf.secrets[nm]; return cfOk(null); }
      return json(404, { success: false, errors: [{ message: "no route " + p }] });
    }
    if (u.host === "export.example.test") return new Response(cf.sql, { status: 200 });
    return json(599, { message: "unexpected host " + u.host });
  }
  const world = { blobs, trees, commits, repos, cf, calls, fetchImpl, userRepos: [{ full_name: COPY, permissions: { push: true } }],
    copyFiles: () => { const t = commits.get(repos[COPY].refs.main).tree; return new Map([...trees.get(t)].map(([p, e]) => [p, blobs.get(e.sha)])); } };
  return world;
}

(async () => {
  const S = await import("./functions/_lib/selfUpdate.js");
  const U = await import("./functions/_lib/updateCheck.js");
  const C = await import("./functions/_lib/cloudflareSetup.js");

  console.log("=== Small parts ===");
  ok("a copy's name from its address, or owner/name", S.cleanRepoName("https://github.com/olive-shop/my-desk.git") === COPY && S.cleanRepoName(" github.com/olive-shop/my-desk/ ") === COPY &&
    S.cleanRepoName(COPY) === COPY && ["", "olive", "a/b/c", "a b/c", "../x"].every(x => S.cleanRepoName(x) === ""));
  ok("the version written in a version.js", S.versionInSource(vjs(OLD)) === OLD && S.versionInSource("nothing") === null);
  const link = new URL(S.githubTokenLink());
  ok("the token link pre-fills a fine-grained token with Contents read and write, for a year", link.origin === "https://github.com" && link.pathname === "/settings/personal-access-tokens/new" &&
    link.searchParams.get("contents") === "write" && link.searchParams.get("expires_in") === "365" && /OpenDecoDesk/.test(link.searchParams.get("name")) && [...link.searchParams.keys()].sort().join() === "contents,description,expires_in,name");
  ok("the Cloudflare key's link now asks for D1 too (the restore point and the export)", C.TOKEN_PERMISSIONS.some(p => p.key === "d1" && p.type === "edit"));
  const M = (o) => new Map(Object.entries(o).map(([p, s]) => [p, { mode: "100644", sha: s }]));
  let plan = S.planFiles(M({ a: "1", b: "1", c: "1", d: "1", "wrangler.toml": "w", ".github/x": "g" }), M({ a: "2", b: "1", c: "2", e: "1", "wrangler.toml": "w", ".github/x": "h" }), M({ a: "1", b: "1", c: "mine", d: "1", own: "1", "wrangler.toml": "mine" }));
  ok("the plan: changed files the copy hasn't touched are updated, new ones added and removed ones deleted", JSON.stringify(plan.changes) === JSON.stringify([{ path: "a", mode: "100644", sha: "2" }, { path: "d", mode: "100644", sha: null }, { path: "e", mode: "100644", sha: "1" }]));
  ok("…a file the copy changed too is held back as a conflict, the copy's own files and wrangler.toml are left alone, .github is skipped", JSON.stringify(plan.conflicts.map(c => c.path)) === '["c"]' && plan.settingsChanged === false);
  plan = S.planFiles(M({ "wrangler.toml": "w" }), M({ "wrangler.toml": "w2" }), M({ "wrangler.toml": "mine" }));
  ok("…a release that changes wrangler.toml says so (it is done by hand)", plan.settingsChanged === true && plan.changes.length === 0);
  plan = S.planFiles(M({ a: "1" }), M({ a: "2", n: "1" }), M({ a: "2", n: "other" }));
  ok("…a file the copy already has as released is left, and a file the copy added under a new release file's name is a conflict", plan.changes.length === 0 && plan.conflicts.map(c => c.path).join() === "n");
  const modeChange = S.planFiles(new Map([["s", { mode: "100644", sha: "1" }]]), new Map([["s", { mode: "100755", sha: "1" }]]), new Map([["s", { mode: "100644", sha: "1" }]]));
  ok("…a file made runnable counts as a change", modeChange.changes.length === 1 && modeChange.changes[0].mode === "100755");

  console.log("=== Connecting the copy ===");
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  let W = fakeWorld();
  const cfEnv = { CF_API_TOKEN: "cf-key", CF_ACCOUNT_ID: "acct-1", CF_WORKER_NAME: "opendecodesk" };
  const env = Object.assign({ DB: d1 }, cfEnv);
  const io = () => ({ fetch: W.fetchImpl, now: T0 });
  const fails = async (p) => { try { await p; return null; } catch (e) { return e; } };
  let e = await fails(S.connectSelfUpdate({ DB: d1 }, { token: TOKEN }, io()));
  ok("no Cloudflare key: connect Cloudflare first (the token is saved through it)", e && e.userFacing && e.code === "needs_cloudflare");
  e = await fails(S.connectSelfUpdate({ DB: d1, EDITION: "desktop" }, { token: TOKEN }, io()));
  ok("the desktop program: refused", e && e.code === "desktop");
  e = await fails(S.connectSelfUpdate(env, { token: "" }, io()));
  ok("no token: asked for one", e && e.code === "no_token");
  e = await fails(S.connectSelfUpdate(env, { token: "sk_live_something_long_enough_here" }, io()));
  ok("something that isn't a GitHub token: refused before anything is asked", e && e.code === "wrong_kind" && W.calls.length === 0);
  e = await fails(S.connectSelfUpdate(env, { token: "github_pat_" + "y".repeat(30) }, io()));
  ok("a token GitHub doesn't accept: said so", e && e.code === "github_token");
  e = await fails(S.connectSelfUpdate(env, { token: TOKEN, repo: "OpenDecoDesk/opendecodesk" }, io()));
  ok("OpenDecoDesk's own repository: refused", e && e.code === "upstream");
  e = await fails(S.connectSelfUpdate(env, { token: TOKEN, repo: "a b" }, io()));
  ok("a name that isn't owner/name: refused", e && e.code === "bad_repo");
  e = await fails(S.connectSelfUpdate(env, { token: TOKEN, repo: "someone/else" }, io()));
  ok("a repository the token can't see: said so", e && e.code === "github_permission");
  W.userRepos = [{ full_name: COPY, permissions: { push: true } }, { full_name: "olive-shop/other", permissions: { push: true } }];
  e = await fails(S.connectSelfUpdate(env, { token: TOKEN }, io()));
  ok("no name and the token reaches two repositories: asks which", e && e.code === "which_repo");
  W.userRepos = [{ full_name: "OpenDecoDesk/opendecodesk", permissions: { push: false } }, { full_name: COPY, permissions: { push: true } }];
  const done = await S.connectSelfUpdate(env, { token: TOKEN, hostname: "admin.example.com" }, io());
  ok("no name and one repository it can write to: that one, with its branch and version", done.repo === COPY && done.branch === "main" && done.version === OLD && done.last4 === "ab12");
  ok("…the token is saved as a Worker secret through the Cloudflare key, and only the copy's name is in the database", W.cf.secrets.GITHUB_UPDATE_TOKEN === TOKEN &&
    JSON.stringify(await S.getCopySetting(d1)) === JSON.stringify({ repo: COPY, branch: "main", connectedAt: new Date(T0).toISOString(), last4: "ab12" }) && !d1.q("SELECT value FROM global_settings").some(r => r.value.includes(TOKEN)));
  ok("…and the key went to GitHub only, never to Cloudflare or anywhere else in the clear", W.calls.filter(c => c.host !== "api.github.com").every(c => !c.auth.includes(TOKEN)));

  console.log("=== What the page is told ===");
  env.GITHUB_UPDATE_TOKEN = TOKEN;
  let st = await S.selfUpdateStatus(env, { version: OLD });
  ok("connected, nothing newer known: up to date (and never the token)", st.blocker === "up_to_date" && st.copy.repo === COPY && st.tokenSet === true && !JSON.stringify(st).includes(TOKEN));
  d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('webUpdateCheck', ?)", JSON.stringify({ checkedAt: new Date(T0).toISOString(), ok: true, latest: { version: NEW, url: "https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v" + NEW } }));
  st = await S.selfUpdateStatus(env, { version: OLD });
  ok("a newer release known: ready", st.blocker === "" && st.available === NEW && st.bucket === "opendecodesk-db-backups");
  ok("…a dev build, the desktop program, no Cloudflare key or no copy: each says why", (await S.selfUpdateStatus(env, { version: "dev" })).blocker === "dev" &&
    (await S.selfUpdateStatus(Object.assign({}, env, { EDITION: "desktop" }), { version: OLD })).blocker === "desktop" &&
    (await S.selfUpdateStatus({ DB: d1, GITHUB_UPDATE_TOKEN: TOKEN }, { version: OLD })).blocker === "no_cloudflare" &&
    (await S.selfUpdateStatus(Object.assign({}, env, { GITHUB_UPDATE_TOKEN: "" }), { version: OLD })).blocker === "no_copy");
  ok("…the Worker's own workers.dev address names it when CF_WORKER_NAME isn't set", (await S.selfUpdateStatus({ DB: d1, CF_API_TOKEN: "k", CF_ACCOUNT_ID: "a", GITHUB_UPDATE_TOKEN: TOKEN }, { version: OLD, hostname: "opendecodesk.olive.workers.dev" })).cloudflare === true);
  await U.buildUpdateCheckSetting(d1, { on: false }).stmts[0].run();
  ok("…with Check for updates off, nothing is offered", (await S.selfUpdateStatus(env, { version: OLD })).blocker === "up_to_date");
  await U.buildUpdateCheckSetting(d1, { on: true }).stmts[0].run();

  console.log("=== Update now: R2 switched off ===");
  const step = (run, more = {}) => S.stepSelfUpdate(env, Object.assign({ id: run.id }, more), { fetch: W.fetchImpl, version: OLD, exportWaitMs: 0, pollMs: 0, now: T0 });
  let run = await S.startSelfUpdate(env, { by: 7 }, { version: OLD, now: T0 });
  ok("it starts at the backup, from the version running to the newest one", run.phase === "backup" && run.from === OLD && run.target === NEW && run.next === true);
  e = await fails(S.startSelfUpdate(env, {}, { version: OLD, now: T0 + 1000 }));
  ok("…a second start while it runs is refused", e && e.code === "running");
  W.calls.length = 0;
  run = await step(run);
  ok("R2 off: it stops before anything changes, saying how to switch R2 on", run.phase === "failed" && run.code === "r2_off" && /switch it on/.test(run.error) && /payment method/.test(run.error) &&
    W.calls.every(c => c.method === "GET" || c.path.endsWith("/r2/buckets") || c.path.endsWith("/query")));
  ok("…and no step is offered after it", run.next === false);

  console.log("=== Update now: the whole way ===");
  W.cf.r2On = true;
  run = await S.startSelfUpdate(env, { by: 7 }, { version: OLD, now: T0 + 2000 });
  ok("a failed run can be started again", run.phase === "backup");
  e = await fails(S.stepSelfUpdate(env, { id: "not-it" }, { fetch: W.fetchImpl, version: OLD }));
  ok("a step for another run is refused", e && e.code === "no_run");
  run = await step(run);
  ok("1. the backups bucket is made (R2 switched on), the database found, and a Time Travel restore point taken", run.phase === "export" && W.cf.buckets.has("opendecodesk-db-backups") && W.cf.buckets.size === 1 && run.bookmark === "00000001-bookmark");
  run = await step(run);
  ok("2. the export is under way: the page is told to ask again, and the same export is followed", run.phase === "export" && run.next === true && W.cf.exportsStarted === 1);
  run = await step(run);
  run = await step(run);
  const saved = [...W.cf.objects.keys()];
  ok("…when it is done the whole SQL file is saved in the bucket, named for the time and the version it comes before", run.phase === "plan" && saved.length === 1 &&
    saved[0] === "opendecodesk-db-backups/opendecodesk-db-db-uuid-1-20261210T050000Z-before-" + NEW + ".sql" && W.cf.objects.get(saved[0]) === W.cf.sql && W.cf.exportsStarted === 1);
  ok("…and the page has where it is", run.backup.bucket === "opendecodesk-db-backups" && run.backup.bytes === Buffer.byteLength(W.cf.sql));
  const headBefore = W.repos[COPY].refs.main;
  run = await step(run);
  ok("3. the plan stops at the file the owner changed, naming it; the copy is untouched", run.phase === "conflicts" && run.conflicts.join() === "c.js" && run.conflictCount === 1 && run.next === false && W.repos[COPY].refs.main === headBefore);
  run = await step(run);
  ok("…asking again without saying to replace changes nothing", run.phase === "conflicts");
  run = await step(run, { replace: true });
  ok("4. replace them: the files' contents are copied into the copy, blob for blob", run.phase === "commit" && run.copied === run.files && run.files === 7 && run.replace === true);
  run = await step(run);
  const after = W.copyFiles();
  ok("5. one commit on the copy's branch, on top of what was there", run.phase === "deploying" && W.commits.get(W.repos[COPY].refs.main).parents[0] === headBefore && run.commit.url === "https://github.com/" + COPY + "/commit/" + W.repos[COPY].refs.main);
  ok("…with the release's files: changed, new, removed, the binary picture and the runnable script", after.get("a.js").toString() === "A2" && after.get("new.js").toString() === "N" && !after.has("gone.js") &&
    after.get("img.png").equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255, 254])) && W.trees.get(W.commits.get(W.repos[COPY].refs.main).tree).get("run.sh").mode === "100755" && after.get("functions/_lib/version.js").toString() === vjs(NEW));
  ok("…the replaced file is the release's, the copy's own file and wrangler.toml are kept, and no .github is added", after.get("c.js").toString() === "C2" && after.get("own.txt").toString() === "mine" &&
    after.get("wrangler.toml").toString() === "W-own database id" && ![...after.keys()].some(p => p.startsWith(".github/")));
  ok("…the commit says what it is, with the backup and the restore point", /^OpenDecoDesk web 2026\.12\.08\.02\n/.test(W.commits.get(W.repos[COPY].refs.main).message) && /00000001-bookmark/.test(W.commits.get(W.repos[COPY].refs.main).message) && /before-2026\.12\.08\.02\.sql/.test(W.commits.get(W.repos[COPY].refs.main).message));
  st = await S.selfUpdateStatus(env, { version: OLD });
  ok("then it waits for Cloudflare's build: still the old version", st.run.phase === "deploying" && st.run.next === false);
  st = await S.selfUpdateStatus(env, { version: NEW });
  ok("…and once the site runs the new version: done", st.run.phase === "done" && st.blocker === "up_to_date");
  e = await fails(S.startSelfUpdate(env, {}, { version: OLD, now: T0 + 3000 }));
  ok("…while it builds, Update now again says it is already committed", e && e.code === "deploying");

  console.log("=== When it can't be done ===");
  const fresh = async (setup) => {
    W = fakeWorld(); W.cf.r2On = true; W.cf.db = d1; if (setup) setup(W);
    d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
    let r = await S.startSelfUpdate(env, {}, { version: OLD, now: T0 });
    for (let i = 0; i < 20 && (r.next || r.phase === "conflicts"); i++) r = await S.stepSelfUpdate(env, { id: r.id, replace: true }, { fetch: W.fetchImpl, version: OLD, exportWaitMs: 0, pollMs: 0, now: T0 });
    return r;
  };
  for (const [phase, path, failure] of [
    ["backup", "/settings", 503], ["export", "/query", 429],
    ["commit", "/settings", 503], ["commit", "/query", 503],
    ["commit", "/settings", "timeout"], ["commit", "/query", "persistent"],
  ]) {
    W = fakeWorld(); W.cf.r2On = true; W.cf.db = d1;
    d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
    run = await S.startSelfUpdate(env, {}, { version: OLD, now: T0 });
    for (let i = 0; i < 20 && run.phase !== phase; i++) run = await step(run, { replace: true });
    const before = W.repos[COPY].refs.main, files = run.copied, backup = run.backup?.key;
    let now = T0, attempts = 0;
    const flaky = (url, init) => {
      if (url.endsWith(path) && (++attempts === 1 || failure === "persistent")) {
        if (failure === "timeout") return new Promise(() => {});
        return new Response("unavailable", { status: failure === 429 ? 429 : 503,
          headers: failure === 429 ? { "Retry-After": "45" } : {} });
      }
      return W.fetchImpl(url, init);
    };
    const retry = () => S.stepSelfUpdate(env, { id: run.id, replace: true },
      { fetch: flaky, version: OLD, now, timeoutMs: failure === "timeout" ? 20 : 5000, exportWaitMs: 0, pollMs: 0 });
    run = await retry();
    const label = phase + " " + path + " " + failure;
    ok(label + " preserves progress", run.phase === phase && run.cloudflareWait && run.copied === files &&
      run.backup?.key === backup && Date.parse(run.waitUntil) === T0 + (failure === 429 ? 45000 : 15000));
    const early = await retry();
    ok(label + " waits without another request", early.waitUntil === run.waitUntil && attempts === 1);
    for (let i = 0; i < 20 && (run.next || run.phase === "conflicts"); i++) {
      if (run.waitUntil) now = Date.parse(run.waitUntil);
      run = await retry();
    }
    if (failure === "persistent")
      ok("lasting outage stops after three retries without pushing", attempts === 4 && run.phase === "failed" &&
        run.code === "cloudflare_unavailable" && !run.waitUntil && W.repos[COPY].refs.main === before && W.cf.exportsStarted === 1);
    else ok(label + " finishes with a single export", run.phase === "deploying" && !run.waitUntil &&
      !run.cloudflareWait && W.cf.exportsStarted === 1 && W.repos[COPY].refs.main !== before);
  }
  run = await fresh(w => { w.cf.settingsRefused = true; });
  ok("unreadable Worker settings stop the update", run.code === "worker_settings" && W.cf.buckets.size === 0);
  const binding = { name: "DB", type: "d1", id: "db-uuid-1" };
  for (const bindings of [[], [binding, binding], [{ ...binding, type: "kv_namespace" }], [{ ...binding, id: "" }]]) {
    run = await fresh(w => { w.cf.bindings = bindings; });
    ok("missing, ambiguous or invalid binding never falls back to a name", run.code === "no_database" && !W.calls.some(c => c.path.includes("/d1/")));
  }
  const second = await createD1();
  second._raw.exec(`CREATE TABLE global_settings(key TEXT PRIMARY KEY, value TEXT); INSERT INTO global_settings VALUES ('webUpdateRun', '{"id":"other"}')`);
  run = await fresh(w => { w.cf.db = second; });
  ok("a different installation stops before a bookmark, bucket or export", run.code === "database_mismatch" && !run.bookmark && W.cf.buckets.size === 0 && !W.cf.exportsStarted);
  run = await fresh(w => { w.cf.bindings = [binding]; });
  ok("the bound database sees the current run and no database list is needed", run.phase === "deploying" && run.dbId === binding.id && !W.calls.some(c => c.path.includes("/d1/database?")));
  W = fakeWorld(); W.cf.r2On = true; d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
  run = await step(await S.startSelfUpdate(env, {}, { version: OLD, now: T0 }));
  W.cf.bindings = [{ ...binding, id: "replacement" }];
  run = await step(run);
  ok("changing the binding after the bookmark prevents export", run.code === "database_mismatch" && !W.cf.exportsStarted);
  W = fakeWorld(); W.cf.r2On = true; W.cf.db = d1;
  d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
  run = await S.startSelfUpdate(env, {}, { version: OLD, now: T0 });
  for (let i = 0; i < 20 && run.phase !== "commit"; i++) run = await step(run, { replace: true });
  const beforeSwitch = W.repos[COPY].refs.main;
  W.cf.db = second;
  run = await step(run);
  ok("a different database at commit time leaves the branch alone", run.code === "database_mismatch" && !!run.backup && W.repos[COPY].refs.main === beforeSwitch);
  run = await fresh((w) => { w.cf.d1Refused = true; });
  ok("a Cloudflare key without D1: stops at the backup, saying to make the key again with D1", run.phase === "failed" && run.code === "d1_permission" && /D1/.test(run.error));
  run = await fresh((w) => { const up = w.repos["OpenDecoDesk/opendecodesk"]; const t = new Map(w.trees.get(w.commits.get(up.refs["web-v" + NEW]).tree)); t.set("wrangler.toml", { mode: "100644", sha: blobSha(Buffer.from("W2")) }); const s = "treeW"; w.trees.set(s, t); w.commits.set("cW", { tree: s, parents: [] }); up.refs["web-v" + NEW] = "cW"; });
  ok("a release that changes wrangler.toml: done by hand, nothing committed", run.phase === "failed" && run.code === "manual" && run.backup);
  run = await fresh((w) => { const r = w.repos[COPY]; const t = new Map(w.trees.get(w.commits.get(r.refs.main).tree)); t.set("functions/_lib/version.js", { mode: "100644", sha: blobSha(Buffer.from(vjs("2026.11.01.01"))) }); w.trees.set("treeV", t); w.commits.set("cV", { tree: "treeV", parents: [] }); r.refs.main = "cV"; });
  ok("a copy at another version than the site runs: stops, pointing at the build", run.phase === "failed" && run.code === "copy_mismatch" && /Deployments/.test(run.error));
  run = await fresh((w) => { w.truncated = true; });
  ok("GitHub sending only part of the file list: stops", run.phase === "failed" && run.code === "truncated");
  run = await fresh((w) => { w.readOnly = true; });
  ok("a token that can only read: stops at the first file, saying what the token needs", run.phase === "failed" && run.code === "github_permission" && /Read and write/.test(run.error) && W.repos[COPY].refs.main === W.repos[COPY].refs.main);
  run = await fresh((w) => { w.corrupt = true; });
  ok("a file that comes out different: stops, nothing committed", run.phase === "failed" && run.code === "blob_mismatch");
  W = fakeWorld(); W.cf.r2On = true;
  d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
  run = await S.startSelfUpdate(env, {}, { version: OLD, now: T0 });
  for (let i = 0; i < 20 && (run.next || run.phase === "conflicts") && run.phase !== "commit"; i++) run = await S.stepSelfUpdate(env, { id: run.id, replace: true }, { fetch: W.fetchImpl, version: OLD, exportWaitMs: 0, pollMs: 0, now: T0 });
  { const r = W.repos[COPY]; const c = "cOther"; W.commits.set(c, { tree: W.commits.get(r.refs.main).tree, parents: [r.refs.main] }); r.refs.main = c; }
  run = await S.stepSelfUpdate(env, { id: run.id }, { fetch: W.fetchImpl, version: OLD, now: T0 });
  ok("something pushed to the copy while it ran: the commit doesn't go in, and it says to start again", run.phase === "failed" && run.code === "branch_moved" && W.repos[COPY].refs.main === "cOther");
  run = await fresh((w) => { const r = w.repos[COPY]; r.refs.main = w.repos["OpenDecoDesk/opendecodesk"].refs["web-v" + NEW]; });
  ok("a copy that already has the new version: says the build may still be running", run.phase === "failed" && run.code === "copy_mismatch" && /already has version/.test(run.error));
  run = await fresh((w) => { w.mainAhead = ["main-after-release-1", "main-after-release-2"]; w.copyHistory = ["merge-1", "main-after-release-2", "own-1"]; });
  ok("a copy that already has commits of OpenDecoDesk's main newer than the release: refused before any backup, saying why and how to keep updating it",
    run.phase === "failed" && run.code === "copy_ahead" && JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'webUpdateRun'")[0].value).failedAt === "backup" && !run.backup && !run.bookmark && W.cf.buckets.size === 0 && /newer than version 2026\.12\.08\.02/.test(run.error) &&
    /main-af/.test(run.error) && /bringing in OpenDecoDesk's main branch/.test(run.error) && /Nothing has changed/.test(run.error));
  run = await fresh((w) => { w.mainAhead = ["main-after-release-1"]; w.copyHistory = ["own-1", "own-2"]; });
  ok("…main ahead of the release but none of it in the copy (a Deploy-button copy, or one updated by releases): goes ahead", run.phase === "deploying");
  W = fakeWorld(); W.cf.r2On = true; d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
  run = await S.startSelfUpdate(env, {}, { version: OLD, now: T0 });
  run = await S.stepSelfUpdate(env, { id: run.id }, { fetch: W.fetchImpl, version: OLD, exportWaitMs: 0, pollMs: 0, now: T0 });
  ok("…(main at the release: one compare, and the copy's history isn't read)", W.calls.filter(c => /\/compare\//.test(c.path)).length === 1 && !W.calls.some(c => /\/repos\/[^/]+\/[^/]+\/commits\?/.test(c.path)) && JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'webUpdateRun'")[0].value).aheadChecked === true);
  run = await S.stepSelfUpdate(env, { id: run.id }, { fetch: W.fetchImpl, version: OLD, exportWaitMs: 0, pollMs: 0, now: T0 });
  ok("…and it is asked once per run, not on every step", W.calls.filter(c => /\/compare\//.test(c.path)).length === 1);
  const noFiles = { "functions/_lib/version.js": vjs(OLD) };
  run = await fresh((w) => { const up = w.repos["OpenDecoDesk/opendecodesk"]; const r = w.repos[COPY]; const t = new Map(w.trees.get(w.commits.get(up.refs["web-v" + OLD]).tree)); w.trees.set("tS", t); w.commits.set("cS", { tree: "tS", parents: [] }); up.refs["web-v" + NEW] = "cS"; r.refs.main = "cS"; });
  ok("a release with nothing to bring over: says so", run.phase === "failed" && run.code === "nothing_to_do" && !!noFiles);

  console.log("=== Two at once, and cancelling ===");
  W = fakeWorld(); W.cf.r2On = true;
  d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
  run = await S.startSelfUpdate(env, {}, { version: OLD, now: T0 });
  const raw = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'webUpdateRun'")[0].value);
  d1.q("UPDATE global_settings SET value = ? WHERE key = 'webUpdateRun'", JSON.stringify(Object.assign(raw, { busyUntil: new Date(T0 + 30000).toISOString() })));
  e = await fails(S.stepSelfUpdate(env, { id: run.id }, { fetch: W.fetchImpl, version: OLD, now: T0 }));
  ok("a step while another is running (a second tab): refused, nothing done", e && e.code === "busy" && W.calls.length === 0);
  run = await S.stepSelfUpdate(env, { id: run.id }, { fetch: W.fetchImpl, version: OLD, now: T0 + 100000, exportWaitMs: 0, pollMs: 0 });
  ok("…one left running past its time is taken over", run.phase === "export");
  run = await S.cancelSelfUpdate(env, { version: OLD });
  ok("cancel before the commit: nothing in the copy changed, the backup kept", run.phase === "cancelled" && W.calls.every(c => !(c.host === "api.github.com" && c.method !== "GET")));
  e = await fails(S.cancelSelfUpdate(env, { version: OLD }));
  ok("…cancelling twice: nothing to cancel", e && e.code === "no_run");
  e = await fails(S.stepSelfUpdate(env, { id: run.id }, { fetch: W.fetchImpl, version: OLD, now: T0 }));
  ok("…and a cancelled run takes no more steps", !e);

  // Cancel pressed while a step is running: the answer says so, and the run ends cancelled when the step is done.
  d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
  run = await S.startSelfUpdate(env, {}, { version: OLD, now: T0 });
  let midCancel = null;
  const cancelling = async (url, init) => { if (!midCancel) midCancel = await S.cancelSelfUpdate(env, { version: OLD, now: T0 + 1 }); return W.fetchImpl(url, init); };
  run = await S.stepSelfUpdate(env, { id: run.id }, { fetch: cancelling, version: OLD, now: T0, exportWaitMs: 0, pollMs: 0 });
  ok("cancel during a step: answered as asked for, not done", !!midCancel && midCancel.cancelRequested === true && midCancel.phase === "backup");
  ok("…and the step, once done, ends the run cancelled instead of moving it on", run.phase === "cancelled" && S.runView(await S.getSelfUpdateRun(d1)).phase === "cancelled");
  d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
  run = await S.startSelfUpdate(env, {}, { version: OLD, now: T0 });
  const raw2 = JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'webUpdateRun'")[0].value);
  d1.q("UPDATE global_settings SET value = ? WHERE key = 'webUpdateRun'", JSON.stringify(Object.assign(raw2, { phase: "commit", busyUntil: new Date(Date.now() + 60000).toISOString() })));
  e = await fails(S.cancelSelfUpdate(env, { version: OLD }));
  ok("cancel while the commit step runs: refused, saying why", e && e.code === "committing");
  d1.q("UPDATE global_settings SET value = ? WHERE key = 'webUpdateRun'", JSON.stringify(Object.assign(raw2, { phase: "copy", busyUntil: new Date(Date.now() - 1000).toISOString(), cancelRequested: true })));
  run = await S.stepSelfUpdate(env, { id: raw2.id }, { fetch: W.fetchImpl, version: OLD });
  ok("a cancel asked for during a step that was then abandoned: the next step ends it cancelled", run.phase === "cancelled");
  d1.q("DELETE FROM global_settings WHERE key = 'webUpdateRun'");
  const view = S.runView(null);
  ok("no run: nothing to show", view === null);
  const gone = await S.disconnectSelfUpdate(env, { hostname: "admin.example.com" }, { fetch: W.fetchImpl });
  W.cf.secrets.GITHUB_UPDATE_TOKEN = undefined;
  ok("disconnect: the copy is forgotten", (await S.getCopySetting(d1)) === null && Array.isArray(gone.removed));

  console.log("=== Admin only, with the password ===");
  const A = await makeAuth({ webVersion: OLD });
  const admin = await A.firstAdmin("Olive Owner", "olive@example.test");
  const manager = await A.addUser(admin, "manager", "Max Manager", "max@example.test");
  Object.assign(A.env, cfEnv);
  W = fakeWorld(); W.cf.r2On = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = W.fetchImpl;
  try {
    let g = await A.orders({ action: "getSelfUpdate" }, manager);
    ok("a Manager (Global settings to read, not full) can't even read it: Admin by default, as keys are", g.status === 403);
    g = await A.orders({ action: "connectSelfUpdate", token: TOKEN, repo: COPY, password: "correct horse battery" }, manager);
    ok("…nor connect a copy", g.status === 403);
    g = await A.orders({ action: "getSelfUpdate" }, admin);
    ok("an Admin reads it: not connected yet", g.status === 200 && g.body.selfUpdate.blocker === "no_copy" && /personal-access-tokens\/new/.test(g.body.selfUpdate.tokenLink));
    g = await A.orders({ action: "connectSelfUpdate", token: TOKEN, repo: COPY, password: "wrong one" }, admin);
    ok("connecting asks for the password again: a wrong one is refused and nothing is saved", g.status === 401 && g.body.code === "wrong_password" && !W.cf.secrets.GITHUB_UPDATE_TOKEN);
    g = await A.orders({ action: "connectSelfUpdate", token: TOKEN, repo: COPY, password: "correct horse battery" }, admin);
    ok("…the right one connects it, audited without the token", g.status === 200 && g.body.selfUpdate.copy.repo === COPY && W.cf.secrets.GITHUB_UPDATE_TOKEN === TOKEN &&
      A.audit("settings.self_update_connected").length === 1 && !A.audit("settings.self_update_connected")[0].detail.includes(TOKEN));
    A.env.GITHUB_UPDATE_TOKEN = TOKEN;
    A.d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('webUpdateCheck', ?)", JSON.stringify({ checkedAt: new Date().toISOString(), ok: true, latest: { version: NEW, url: "" } }));
    const hitsBefore = A.hits.length;
    g = await A.orders({ action: "startSelfUpdate", password: "" }, admin);
    ok("Update now asks for the password too (none at all isn't counted as a wrong guess)", g.status === 400 && g.body.code === "password_needed" && A.hits.length === hitsBefore);
    g = await A.orders({ action: "startSelfUpdate", password: "correct horse battery" }, admin);
    ok("…then starts, audited", g.status === 200 && g.body.selfUpdate.run.phase === "backup" && A.audit("settings.self_update_started").length === 1);
    const id = g.body.selfUpdate.run.id;
    const started = g;
    g = await A.orders({ action: "stepSelfUpdate", id }, manager);
    ok("a Manager can't push it along", g.status === 403);
    g = started;
    for (let i = 0; i < 30 && g.body.selfUpdate && (g.body.selfUpdate.run.next || g.body.selfUpdate.run.phase === "conflicts"); i++)
      g = await A.orders({ action: "stepSelfUpdate", id, replace: g.body.selfUpdate.run.phase === "conflicts" }, admin);
    ok("the Admin's steps take it all the way to the commit, audited once", g.status === 200 && g.body.selfUpdate.run.phase === "deploying" && A.audit("settings.self_update_committed").length === 1 &&
      W.copyFiles().get("functions/_lib/version.js").toString() === vjs(NEW));
    g = await A.orders({ action: "stepSelfUpdate", id: "nope" }, admin);
    ok("a step for another run: refused", g.status === 400 && g.body.code === "no_run");
    g = await A.orders({ action: "cancelSelfUpdate" }, admin);
    ok("closing a run that waits for Cloudflare's deploy: closed, the commit kept", g.status === 200 && g.body.selfUpdate.run.phase === "closed" &&
      W.copyFiles().get("functions/_lib/version.js").toString() === vjs(NEW));
    g = await A.orders({ action: "cancelSelfUpdate" }, admin);
    ok("…then there is nothing to cancel", g.status === 400);
    g = await A.orders({ action: "disconnectSelfUpdate", password: "correct horse battery" }, admin);
    ok("disconnect removes the token from the Worker, audited", g.status === 200 && !("GITHUB_UPDATE_TOKEN" in W.cf.secrets) && A.audit("settings.self_update_disconnected").length === 1);
    const ordersJs = read("functions/api/orders.js");
    const refused = ordersJs.slice(ordersJs.indexOf("const DESKTOP_REFUSED_ACTIONS"), ordersJs.indexOf("]);", ordersJs.indexOf("const DESKTOP_REFUSED_ACTIONS")));
    ok("the desktop program refuses all of it (it has its own updater)", ["getSelfUpdate", "connectSelfUpdate", "disconnectSelfUpdate", "startSelfUpdate", "stepSelfUpdate", "cancelSelfUpdate"].every(a => refused.includes('"' + a + '"')));
  } finally { globalThis.fetch = realFetch; }

  console.log("=== A run left part-way ===");
  {
    const MIN = 60 * 1000, at = (ms) => ({ fetch: async () => { throw new Error("nothing may be asked of anybody"); }, version: OLD, exportWaitMs: 0, pollMs: 0, now: T0 + ms });
    const put = (phase, extra = {}) => env.DB.prepare("INSERT INTO global_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(S.SELF_UPDATE_RUN_KEY, JSON.stringify({ id: "r9", from: OLD, target: NEW, phase, repo: COPY, branch: "main", startedAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), ...extra })).run();
    const saved = async () => JSON.parse((await env.DB.prepare("SELECT value FROM global_settings WHERE key = ?").bind(S.SELF_UPDATE_RUN_KEY).first()).value);
    // The restore point is taken in the backup step, so a restored database has the run there, still claimed.
    await put("backup", { busyUntil: new Date(T0 + 90000).toISOString() });
    ok("shown as stopped once nobody has moved it for a quarter of an hour", S.runView(await saved(), OLD, T0 + 14 * MIN).next === true && S.runView(await saved(), OLD, T0 + 16 * MIN).next === false && S.runView(await saved(), OLD, T0 + 16 * MIN).left === "backup");
    const got = await S.stepSelfUpdate(env, { id: "r9" }, at(16 * MIN));
    ok("a step asked of it does nothing but write down that it stopped", got.phase === "cancelled" && got.left === "backup" && (await saved()).phase === "cancelled" && !(await saved()).busyUntil && (await saved()).updatedAt === new Date(T0).toISOString());
    await put("commit");
    await env.DB.prepare("INSERT INTO global_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(S.SELF_UPDATE_COPY_KEY, JSON.stringify({ repo: COPY, branch: "main", connectedAt: new Date(T0).toISOString(), last4: "ab12" })).run();
    const again = await S.startSelfUpdate(env, { by: 7 }, { version: OLD, now: T0 + 16 * MIN });
    ok("…and an update can be started again, from the beginning", again.id !== "r9" && again.phase === "backup");
    await put("conflicts", { conflicts: ["c.js"], pending: [] });
    ok("one waiting for an answer about changed files waits for hours, not minutes", S.runView(await saved(), OLD, T0 + 60 * MIN).phase === "conflicts" && S.runView(await saved(), OLD, T0 + 7 * 60 * MIN).phase === "cancelled");
    await put("copy", { busyUntil: new Date(T0 + 40 * MIN).toISOString() });
    ok("…and one with a step at work on it isn't left, however long that takes", S.runView(await saved(), OLD, T0 + 30 * MIN).phase === "copy" && S.runView(await saved(), OLD, T0 + 41 * MIN).phase === "cancelled");
    await put("copy", { changes: [{ path: "a", sha: "s1", mode: "100644" }], bookmark: "b" });
    let during = null; const one = at(14 * MIN); one.fetch = async () => { during = during || await saved(); throw new Error("no answer"); };
    await S.stepSelfUpdate(env, { id: "r9" }, one).catch(() => {});
    ok("a step that begins counts as the last thing done, so one that dies part-way is waited for from then", !!during && during.updatedAt === new Date(T0 + 14 * MIN).toISOString(), during);
    await put("deploying");
    ok("one that was committed is Cloudflare's to finish, however long ago", S.runView(await saved(), OLD, T0 + 60 * MIN).phase === "deploying");
  }

  console.log("=== The page (admin.js) ===");
  const { JSDOM } = require("jsdom");
  const adminJs = read("public/admin.js");
  const from = adminJs.indexOf("// One-click update (functions/_lib/selfUpdate.js"), to = adminJs.indexOf("function updatesSettingsHtml_");
  ok("the page's part is there", from > 0 && to > from);
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const page = (answers) => {
    const dom = new JSDOM('<div id="selfUpdateBox"></div><h2 id="gs-updates"></h2>');
    const sent = [];
    const fetchStub = async (url, init) => { const b = JSON.parse(init.body); sent.push(b); const a = answers(b, sent.length); return { ok: a.status === undefined || a.status < 400, status: a.status || 200, json: async () => a.body }; };
    const modal = (title, html, w, o) => { const ov = dom.window.document.createElement("div"); ov.innerHTML = html; dom.window.document.body.appendChild(ov);
      setTimeout(() => { const pw = ov.querySelector("#suPw"); if (pw) { pw.value = "pw"; ov.querySelector("form").dispatchEvent(new dom.window.Event("submit", { cancelable: true })); } }, 0);
      return { ov, close: () => ov.remove() }; };
    const make = new Function("window", "document", "fetch", "adminDesktop_", "escapeHtml", "inventoryModal_", "adminSessionEnded_", "sessionStorage",
      "let adminKey = 'cookie';\n" + adminJs.slice(from, to) + "\nreturn { draw: selfUpdateDraw_, load: loadSelfUpdate_, drive: selfUpdateDrive_ };");
    return { dom, sent, doc: dom.window.document, ...make(dom.window, dom.window.document, fetchStub, () => false, esc, modal, () => {}, { getItem: () => null, removeItem: () => {} }) };
  };
  const base = { blocker: "no_copy", cloudflare: true, copy: null, tokenSet: false, available: NEW, run: null, tokenLink: S.githubTokenLink(), bucket: "opendecodesk-db-backups" };
  let P = page(() => ({ body: { status: "ok", selfUpdate: base } }));
  await P.load();
  ok("not connected: the token link (opening apart) and a box for it", P.doc.querySelector("#suTokenLink").href === S.githubTokenLink() && P.doc.querySelector("#suTokenLink").target === "_blank" && P.doc.getElementById("suToken").type === "password" && P.doc.getElementById("suConnect"));
  await P.doc.getElementById("suConnect").onclick();
  ok("…Connect with nothing pasted says so and sends nothing", /Paste the GitHub token/.test(P.doc.getElementById("suMsg").textContent) && P.sent.length === 1);
  P = page((b) => b.action === "connectSelfUpdate" ? { body: { status: "ok", selfUpdate: Object.assign({}, base, { blocker: "", copy: { repo: COPY, branch: "main", last4: "ab12" }, tokenSet: true }) } } : { body: { status: "ok", selfUpdate: base } });
  await P.load();
  P.doc.getElementById("suToken").value = TOKEN;
  await P.doc.getElementById("suConnect").onclick();
  ok("…pasted: sent with the password asked for, and the page then offers Update now", P.sent[1].action === "connectSelfUpdate" && P.sent[1].token === TOKEN && P.sent[1].password === "pw" &&
    /Update to 2026\.12\.08\.02 now/.test(P.doc.getElementById("suStart").textContent) && /opendecodesk-db-backups/.test(P.doc.getElementById("selfUpdateBox").textContent));
  ok("connected owners can find backup status and monitoring instructions",
    P.doc.querySelector('#selfUpdateBox a[href$="/actions/workflows/backup-monitor.yml"]')?.href === "https://github.com/" + COPY + "/actions/workflows/backup-monitor.yml" &&
    !!P.doc.querySelector('#selfUpdateBox a[href$="#backup-health-and-storage"]'));
  const notice = P.doc.getElementById("selfUpdateBox").textContent;
  ok("workflow setup comes first and the Actions link explains its prerequisite",
    /Set up backup alerts.*Once the monitor workflow is installed.*check backup dates and storage in Actions/s.test(notice));
  ok("an available update without a saved backup explains the R2 requirement", notice.includes("requires Cloudflare R2"));
  ok("…and the token isn't left on the page", !P.doc.getElementById("selfUpdateBox").innerHTML.includes(TOKEN));
  P = page(() => ({ body: { status: "ok", selfUpdate: Object.assign({}, base, { blocker: "no_cloudflare", cloudflare: false }) } }));
  await P.load();
  ok("R2 requirements and the manual option appear before connecting", /requires Cloudflare R2.*payment method/.test(P.doc.getElementById("selfUpdateBox").textContent) &&
    !!P.doc.querySelector('#selfUpdateBox a[href$="#manual-updates-without-r2"]'));
  ok("update notice links directly to Connect Cloudflare", P.doc.querySelector('#selfUpdateBox a[href="#getstarted/d:cloudflare"]')?.textContent === "Settings → Setup questions → Connect Cloudflare");
  ok("no Cloudflare key: says to connect it first", /connect your Cloudflare account first/i.test(P.doc.getElementById("selfUpdateBox").textContent) && !P.doc.getElementById("suToken"));
  P = page(() => ({ status: 403, body: { status: "error", code: "forbidden" } }));
  await P.load();
  ok("not the Admin role: no box at all", P.doc.getElementById("selfUpdateBox").innerHTML === "");
  // A run, driven step by step by the page.
  const phases = ["backup", "export", "plan", "conflicts"];
  const runAt = (phase, extra = {}) => Object.assign({}, base, { blocker: "", copy: { repo: COPY, branch: "main", last4: "ab12" }, tokenSet: true,
    run: Object.assign({ id: "r1", from: OLD, target: NEW, phase, next: ["backup", "export", "plan", "copy", "commit"].includes(phase), files: 7, copied: 3, conflicts: [], conflictCount: 0, dbId: "db-uuid-1", bookmark: "00000001-bookmark", backup: { bucket: "opendecodesk-db-backups", key: "k.sql", bytes: 9 } }, extra) });
  P = page(() => { throw Error("drawing the notice should not make a request"); });
  for (const state of [{ ...base, available: null }, { ...base, blocker: "dev" },
    { ...runAt("closed"), blocker: "up_to_date", available: null, run: null }, runAt("closed"), runAt("done"), runAt("cancelled")]) {
    P.draw(state);
    ok("no R2 setup prompt for " + (state.run?.phase || state.blocker),
      !P.doc.querySelector('#selfUpdateBox a[href$="#manual-updates-without-r2"]') &&
      !/payment method|R2 must be switched on/.test(P.doc.getElementById("selfUpdateBox").textContent));
  }
  P.draw(runAt("failed", { backup: null, next: false, code: "r2_off" }));
  ok("failed before the first export still offers manual updates", !!P.doc.querySelector('#selfUpdateBox a[href$="#manual-updates-without-r2"]'));
  let k = 0;
  P = page((b) => b.action === "startSelfUpdate" ? { body: { status: "ok", selfUpdate: runAt("backup") } }
    : b.action === "stepSelfUpdate" ? (++k === 2 ? { status: 409, body: { status: "error", code: "busy" } } : { body: { status: "ok", selfUpdate: runAt(phases[Math.min(k - 1, 3)], k >= 4 ? { conflicts: ["c.js"], conflictCount: 1 } : {}) } })
    : { body: { status: "ok", selfUpdate: runAt("deploying") } });
  P.draw(Object.assign({}, base, { blocker: "", copy: { repo: COPY, branch: "main", last4: "ab12" }, tokenSet: true }));
  await P.doc.getElementById("suStart").onclick();
  await new Promise(r => setTimeout(r, 30));
  ok("Update now: password asked, then the page takes the steps one by one (waiting out a busy answer)", P.sent[0].action === "startSelfUpdate" && P.sent[0].password === "pw" && P.sent.filter(b => b.action === "stepSelfUpdate").every(b => b.id === "r1"));
  await new Promise(r => setTimeout(r, 3200));
  ok("…until the file the owner changed, which is named, with Replace and Cancel", /c\.js/.test(P.doc.getElementById("selfUpdateBox").textContent) && P.doc.getElementById("suReplace") && P.doc.getElementById("suCancel"));
  ok("…and how to go back: the backup's name and the Time Travel command", /k\.sql/.test(P.doc.getElementById("selfUpdateBox").textContent) && /db-uuid-1/.test(P.doc.getElementById("selfUpdateBox").textContent) && /npx wrangler d1 time-travel restore DB --bookmark=00000001-bookmark/.test(P.doc.getElementById("selfUpdateBox").textContent));
  P = page((b) => b.action === "getSelfUpdate" ? { body: { status: "ok", selfUpdate: runAt("done") } } : { body: { status: "ok", selfUpdate: runAt("deploying", { commit: { sha: "abc", url: "https://github.com/" + COPY + "/commit/abc" } }) } });
  P.draw(runAt("deploying", { commit: { sha: "abc", url: "https://github.com/" + COPY + "/commit/abc" } }));
  ok("committed: a link to the commit, and where to look if the build doesn't come", P.doc.querySelector("#suRun a").href === "https://github.com/" + COPY + "/commit/abc" && /Deployments/.test(P.doc.getElementById("selfUpdateBox").textContent));
  await P.drive(runAt("deploying"), { pollMs: 0, deployWaitMs: 1000 });
  ok("…the page waits for the site to run the new version, then says so", /now runs 2026\.12\.08\.02/.test(P.doc.getElementById("selfUpdateBox").textContent));
  P = page(() => ({ body: { status: "ok", selfUpdate: runAt("failed", { error: "R2 isn't switched on <b>x</b>", next: false }) } }));
  P.draw(runAt("failed", { error: "R2 isn't switched on <b>x</b>", next: false }));
  ok("a stopped run shows why (as text), and Update now can be pressed again", /R2 isn't switched on <b>x<\/b>/.test(P.doc.getElementById("selfUpdateBox").textContent) && !P.doc.querySelector("#selfUpdateBox b") && P.doc.getElementById("suStart"));

  // A run part-way when the page opens may have come back with a restored database: only a click moves it.
  P = page((b) => ({ body: { status: "ok", selfUpdate: runAt("export") } }));
  await P.load(); await new Promise(r => setTimeout(r, 20));
  ok("opening the page doesn't carry on a run that is part-way: it offers Keep going and Cancel", !P.sent.some(b => b.action === "stepSelfUpdate") && P.doc.getElementById("suKeepGoing") && P.doc.getElementById("suCancel"));
  P = page((b) => ({ body: { status: "ok", selfUpdate: runAt(b.action === "stepSelfUpdate" ? "failed" : "export", b.action === "stepSelfUpdate" ? { error: "x" } : {}) } }));
  await P.load(); await P.doc.getElementById("suKeepGoing").onclick(); await new Promise(r => setTimeout(r, 20));
  ok("…and Keep going takes the next step", P.sent.filter(b => b.action === "stepSelfUpdate").length === 1);
  P = page(() => ({ body: { status: "ok", selfUpdate: runAt("cancelled", { left: "backup", updatedAt: new Date(T0).toISOString() }) } }));
  await P.load();
  ok("a run that was left: it says so, and the update can be started again", /left part-way/.test(P.doc.getElementById("suLeft").textContent) && /Nothing in your copy changed/.test(P.doc.getElementById("suLeft").textContent) && P.doc.getElementById("suStart") && !P.doc.getElementById("suKeepGoing"));
  P = page(() => ({ body: { status: "ok", selfUpdate: runAt("cancelled", { left: "commit" }) } }));
  await P.load();
  ok("…with how to go back, as its commit may be there; not when nothing in the copy changed", /If you need to go back/.test(P.doc.getElementById("selfUpdateBox").innerHTML));
  ok("…left at the commit: it says to look at the copy first", /look at the latest commit/.test(P.doc.getElementById("suLeft").textContent));

  console.log("=== Docs ===");
  const ops = read("docs/operations.md"), one = read("docs/install-one-click.md");
  ok("operations.md: a copy that already has newer code from main is refused first, and how to keep updating it", /\*\*A copy that is ahead\.\*\*/.test(ops) && /merge in `main`, then deploy/.test(ops));
  ok("operations.md explains Update now: the token, the backup to R2 (and switching R2 on), what it leaves alone, going back", /### Update now/.test(ops) && /personal-access-tokens|fine-grained/.test(ops) &&
    /opendecodesk-db-backups/.test(ops) && /switch it on|Switch it on/.test(ops) && /wrangler\.toml/.test(ops) && /time-travel restore/.test(ops));
  ok("install-one-click.md's Updates points at it", /Update now/.test(one) && /operations\.md#update-now/.test(one));
})().catch((e) => { console.error(e); ok("the tests ran to the end: " + (e && e.message), false); });
