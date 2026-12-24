process.env.TZ = "UTC";
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const check = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got)); };

// Updates and setup, the smaller things. One-click update: cancelled stays cancelled when a long export comes back after
// it; when GitHub's last answer is lost the copy's branch is asked, so it never says "nothing changed" about a commit that
// went in. The daily check keeps a newer version it knows of when only the short public feed answers. The file storage
// instructions, followed word for word, turn it on; and on Windows the installer runs this folder's wrangler itself.
// GitHub and Cloudflare: test519's stand-in. Invented data only.
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const t519 = read("test519_self_update.js");
const { fakeWorld, T0, OLD, NEW, TOKEN, COPY } = new Function("crypto", "Buffer", "Response", "URL", t519.slice(t519.indexOf("const T0 ="), t519.indexOf("(async () => {")) + "\nreturn { fakeWorld, T0, OLD, NEW, TOKEN, COPY };")(crypto, Buffer, Response, URL);

(async () => {
  const S = await import("./functions/_lib/selfUpdate.js"), U = await import("./functions/_lib/updateCheck.js");
  const world = async () => {
    const W = fakeWorld(), d1 = await createD1(); d1._raw.exec(read("schema.sql")); W.cf.r2On = true;
    const env = { DB: d1, CF_API_TOKEN: "cf-key", CF_ACCOUNT_ID: "acct-1", CF_WORKER_NAME: "opendecodesk", GITHUB_UPDATE_TOKEN: TOKEN }, t = { now: T0 };
    // As GitHub does: the same files make the same tree, and a commit says what it was made on.
    const inner = W.fetchImpl, same = (a, b) => a.size === b.size && [...a].every(([p, e]) => b.has(p) && b.get(p).sha === e.sha && b.get(p).mode === e.mode);
    W.hook = null;
    const f = async (url, init = {}) => {
      const p = new URL(url).pathname, method = (init.method || "GET").toUpperCase(), go = () => inner(url, init);
      if (W.hook) { const r = await W.hook({ url, p, method, go }); if (r) return r; }
      const r = await go();
      if (method === "GET" && /\/git\/commits\/\w+$/.test(p) && r.ok) { const b = await r.json(); return new Response(JSON.stringify({ ...b, parents: (W.commits.get(b.sha).parents || []).map(sha => ({ sha })) }), { status: 200 }); }
      if (method === "POST" && /\/git\/trees$/.test(p) && r.ok) { const b = await r.json(), mine = W.trees.get(b.sha), had = [...W.trees].find(([s, x]) => s !== b.sha && same(x, mine)); return new Response(JSON.stringify({ sha: had ? had[0] : b.sha }), { status: 201 }); }
      return r;
    };
    const io = (more = {}) => ({ fetch: f, now: t.now, version: OLD, exportWaitMs: 50, pollMs: 0, timeoutMs: 2000, ...more });
    await S.connectSelfUpdate(env, { token: TOKEN, repo: COPY }, io({ now: T0 - 3600000 }));
    d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('webUpdateCheck', ?)", JSON.stringify({ checkedAt: new Date(T0).toISOString(), ok: true, latest: { version: NEW, url: "" } }));
    let run = await S.startSelfUpdate(env, { by: 1 }, io());
    const step = async (more) => (run = await S.stepSelfUpdate(env, { id: run.id, ...more }, io()));
    const to = async (phase) => { for (let i = 0; i < 20 && run.phase !== phase && run.next; i++) { await step(); if (run.phase === "conflicts") await step({ replace: true }); } return run.phase === phase; };
    const stored = () => JSON.parse(d1.q("SELECT value FROM global_settings WHERE key = 'webUpdateRun'")[0].value);
    return { W, d1, env, t, io, step, to, stored, run: () => run };
  };

  console.log("=== Cancel during a long export ===");
  for (const [name, after] of [["within the step's own time", 60000], ["when the export takes minutes", 4 * 60000], ["after the step counted as left", 7 * 60000]]) {
    const A = await world(); ok("(at the export)", await A.to("export"), A.run());
    let let_go; const held = new Promise(r => { let_go = r; }); let there; const at = new Promise(r => { there = r; });
    A.W.hook = async ({ url, go }) => { if (!url.startsWith("https://export.example.test")) return null; there(); await held; return go(); };
    const going = A.step(); await at;
    const c = await S.cancelSelfUpdate(A.env, { now: T0 + after, version: OLD });
    ok(`cancelled ${name}: taken`, c.cancelRequested || c.phase === "cancelled", c);
    let_go(); const end = await going;
    ok("…and when the export comes back, it is cancelled still", end.phase === "cancelled" && A.stored().phase === "cancelled", [end.phase, A.stored().phase]);
    ok("…the copy is as it was", A.W.commits.get(A.W.repos[COPY].refs.main).message === "Initial commit");
  }
  { const A = await world(); await A.to("export"); let let_go; const held = new Promise(r => { let_go = r; }); let there; const at = new Promise(r => { there = r; });
    A.W.hook = async ({ url, go }) => { if (!url.startsWith("https://export.example.test")) return null; there(); await held; return go(); };
    const going = A.step(); await at; await S.cancelSelfUpdate(A.env, { now: T0 + 7 * 60000, version: OLD });
    const other = await S.startSelfUpdate(A.env, { by: 2 }, A.io({ now: T0 + 7 * 60000 })); let_go(); await going;
    ok("another update started meanwhile: the old one's step leaves it alone", A.stored().id === other.id && A.stored().phase === "backup", A.stored()); }

  console.log("\n=== The last answer is lost ===");
  const patch = (x) => x.method === "PATCH" && /\/git\/refs\/heads\/main$/.test(x.p), on = (A) => A.W.commits.get(A.W.repos[COPY].refs.main).message;
  let A = await world(); ok("(at the commit)", await A.to("commit"), A.run());
  A.W.hook = async (x) => { if (!patch(x)) return null; await x.go(); throw new TypeError("network lost"); };
  let r = await A.step(); ok("the commit went in, the answer didn't come: seen on the branch, and it goes on", r.phase === "deploying" && r.commit && r.commit.sha === A.W.repos[COPY].refs.main && /2026\.12\.08\.02/.test(on(A)), r);
  A = await world(); await A.to("commit"); A.W.hook = async (x) => { if (patch(x)) throw new TypeError("network lost"); return null; };
  r = await A.step(); ok("it never got there: says nothing changed, and that is so", r.phase === "failed" && /Nothing has changed/.test(r.error) && on(A) === "Initial commit", r);
  A = await world(); await A.to("commit"); let lost = false;
  A.W.hook = async (x) => { if (patch(x)) { await x.go(); lost = true; throw new TypeError("network lost"); } if (lost) throw new TypeError("network lost"); return null; };
  r = await A.step(); ok("GitHub can't be asked either: says it may have gone through, not that nothing changed", r.phase === "failed" && r.code === "commit_unknown" && /may have gone through/.test(r.error) && !/[Nn]othing/.test(r.error), r);
  A = await world(); await A.to("commit"); A.W.hook = async (x) => { if (!patch(x)) return null; await x.go(); return new Response("{}", { status: 502 }); };
  r = await A.step(); ok("GitHub says 502 though it took it: the same", r.phase === "deploying", r);
  // The step was cut off after the commit went in, before the run was saved: taken again, it finds its own commit.
  A = await world(); await A.to("commit"); const before = A.stored(); await A.step(); const sha = A.W.repos[COPY].refs.main;
  A.d1.q("UPDATE global_settings SET value = ? WHERE key = 'webUpdateRun'", JSON.stringify(before));
  r = await A.step(); ok("taken again after it had gone in: its own commit, not somebody else's change", r.phase === "deploying" && r.commit.sha === sha && A.W.repos[COPY].refs.main === sha, r);
  A = await world(); await A.to("commit"); A.W.hook = async (x) => { if (patch(x)) { const c = "c0mm1tother"; A.W.commits.set(c, { tree: A.W.commits.get(A.W.repos[COPY].refs.main).tree, parents: [A.W.repos[COPY].refs.main], message: "mine" }); A.W.repos[COPY].refs.main = c; A.W.hook = null; } return null; };
  r = await A.step(); ok("somebody else's change on the branch: nothing goes in, and it says so", r.phase === "failed" && r.code === "branch_moved" && on(A) === "mine", r);

  // Something is pushed on top right after ours went in, and the answer is lost: one commit, or several.
  for (const many of [false, true]) { A = await world(); await A.to("commit"); let ours = "";
    A.W.hook = async (x) => { if (/\/compare\//.test(x.p)) return new Response(JSON.stringify({ status: x.p.includes(ours + "...") ? "ahead" : "diverged" }), { status: 200 }); if (!patch(x)) return null; await x.go(); ours = A.W.repos[COPY].refs.main; let top = ours;
      for (const c of many ? ["0n0ne", "0ntw0"] : ["0n0ne"]) { A.W.commits.set(c, { tree: "tree" + c, parents: [top], message: "mine, on top" }); top = c; } A.W.repos[COPY].refs.main = top; throw new TypeError("network lost"); };
    r = await A.step(); ok(`${many ? "two commits" : "a commit"} pushed on top of it, the answer lost: the update is in all the same`, r.phase === "deploying" && r.commit.sha === ours && on(A) === "mine, on top", r); }
  A = await world(); await A.to("commit"); A.W.hook = async (x) => { if (x.method === "POST" && /git\/trees$/.test(x.p)) throw new TypeError("network lost"); return null; };
  r = await A.step(); ok("the network lost before anything was sent to the branch: it doesn't say it may have gone through", r.phase === "failed" && !/may have gone through/.test(r.error) && on(A) === "Initial commit", r);

  console.log("\n=== The daily check, when only the feed answers ===");
  const d1 = await createD1(); d1._raw.exec(read("schema.sql"));
  const entry = (tag) => `<entry><updated>2026-12-01T00:00:00Z</updated><link rel="alternate" type="text/html" href="https://github.com/OpenDecoDesk/opendecodesk/releases/tag/${tag}"/></entry>`;
  const ask = async (known, tags, api) => { d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('webUpdateCheck', ?)", JSON.stringify({ checkedAt: "2026-12-01T00:00:00Z", ok: true, latest: known }));
    const log = console.log; console.log = () => {}; const out = await U.runUpdateCheck({ DB: d1 }, { now: T0, version: OLD, fetchImpl: async (u) => /api\.github/.test(u) ? (api ? new Response(JSON.stringify(api), { status: 200 }) : new Response("{}", { status: 403 })) : new Response(`<feed>${tags.map(entry).join("")}</feed>`, { status: 200 }) }); console.log = log; return out; };
  const known = { version: NEW, url: "https://github.com/OpenDecoDesk/opendecodesk/releases/tag/web-v" + NEW };
  let u = await ask(known, ["desktop-v1.0.9", "desktop-v1.0.8"]); ok("the feed has only desktop releases: the web version known before stays", u.ok && u.latest && u.latest.version === NEW, u);
  u = await ask(known, ["web-v" + OLD]); ok("…only an older web release: the same", u.latest.version === NEW, u);
  u = await ask(known, ["web-v2026.12.09.01"]); ok("…a newer one: that", u.latest.version === "2026.12.09.01", u);
  u = await ask(null, ["desktop-v1.0.9"]); ok("nothing known and nothing in the feed: nothing", u.ok && u.latest === null, u);
  u = await ask(known, [], [{ tag_name: "web-v" + OLD, html_url: "" }]); ok("the full list answers and the newer one is gone from it (withdrawn): it is forgotten", u.latest.version === OLD, u);

  console.log("\n=== Turning file storage on, word for word ===");
  const toml = read("wrangler.toml"), lines = toml.split("\n"), marks = lines.map((l, i) => l.includes("npm run setup: file storage") ? i : -1).filter(i => i >= 0);
  ok("two lines name the place", marks.length === 2, marks);
  const done = lines.map((l, i) => i > marks[0] && i < marks[1] ? l.replace(/^# ?/, "") : l), live = done.filter(l => !/^\s*#/.test(l)).join("\n");
  const blocks = [...live.matchAll(/\[\[r2_buckets\]\]\nbinding = "(\w+)"\nbucket_name = "([\w-]+)"/g)].map(m => m[1] + "=" + m[2]);
  ok("every line between them without its \"# \": three whole blocks", blocks.join() === "IMAGES=opendecodesk-images,RECEIPTS=opendecodesk-receipts,DESIGNS=opendecodesk-designs", blocks);
  const said = read("functions/_lib/serviceKeys.js").match(/const R2_REMAINING_ = "(.*)";/)[1];
  for (const [where, text] of [["the app", said], ["docs/accounts-and-keys.md", read("docs/accounts-and-keys.md")], ["the by-hand guide", read("docs/setup.md").split("## The same steps by hand")[1]]])
    ok(`${where} says to do that, to every line`, /setup: file storage/.test(text) && /every\s+line\s+between\s+them/.test(text) && /binding/.test(text) && /Leave the two lines|leave the two lines/.test(text));

  console.log("\n=== The installer on Windows ===");
  const setup = await import("./scripts/setup.mjs"), was = Object.getOwnPropertyDescriptor(process, "platform");
  const version = require("./package.json").devDependencies ? (require("./package.json").devDependencies.wrangler || (require("./package.json").dependencies || {}).wrangler) : "";
  Object.defineProperty(process, "platform", { ...was, value: "win32" });
  const PATH = process.env.PATH; process.env.PATH = "";   // no npx to be found, as on Windows without a shell
  let w; try { w = setup.realExec("npx", ["wrangler", "--version"], { stream: false }); } finally { Object.defineProperty(process, "platform", was); process.env.PATH = PATH; }
  const has = fs.existsSync(path.join(__dirname, "node_modules/wrangler/bin/wrangler.js"));
  ok("wrangler is run by this Node, from this folder" + (has ? "" : " (not installed here: it says to run npm ci)"), has ? w.status === 0 && w.stdout.includes(version) : w.status === 127 && /npm ci/.test(w.stderr), w);
  console.log("\ntest654 finished: true"); process.exit(process.exitCode || 0);
})().catch(e => { console.log("test654 crashed:", false); console.error(e); process.exit(1); });
