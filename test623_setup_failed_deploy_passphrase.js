// `npm run setup` when the deploy fails after Cloudflare has the secrets (the hostname can't be attached, say): the admin
// passphrase it made is live, the next run finds it set, and it used to be shown nowhere. The real installer
// (scripts/setup.mjs) runs here with wrangler stood in for, and a real SQL database.
const fs = require("fs"), os = require("os"), path = require("path");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const UUID = "11111111-2222-4333-8444-555555555555", PHRASE = /([a-z2-9]{4}-){5}[a-z2-9]{4}/;

(async () => {
  const S = await import("./scripts/setup.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-setup-deploy-"));
  const MIGRATIONS = fs.readdirSync(path.join(__dirname, "migrations")).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  // failDeploy: "before" anything is sent, or "after" the code and its secrets are there. list(n): what `secret list` answers.
  const cloud = async (over) => {
    const st = Object.assign({ dbs: [], buckets: [], stored: null, failDeploy: "", list: null, lists: 0, db: await createD1() }, over);
    st.exec = (file, args) => {
      const w = args.slice(1), is = (...words) => words.every((x, i) => w[i] === x), yes = (stdout) => ({ status: 0, stdout: stdout || "", stderr: "" }), no = (stderr) => ({ status: 1, stdout: "", stderr });
      if (is("--version")) return yes("4.0.0");
      if (is("whoami")) return yes("You are logged in");
      if (is("d1", "list")) return yes(JSON.stringify(st.dbs));
      if (is("d1", "create")) { st.dbs.push({ uuid: UUID, name: w[2] }); return yes(UUID); }
      if (is("r2", "bucket", "list")) return yes(st.buckets.map((b) => "name:  " + b + "\n").join("\n"));
      if (is("r2", "bucket", "create")) { st.buckets.push(w[3]); return yes(); }
      if (is("d1", "migrations")) return yes("No migrations to apply!");
      if (is("d1", "time-travel")) return yes(JSON.stringify({ bookmark: "00000001-00000002-00000003-0123456789abcdef0123456789abcdef" }));
      if (is("d1", "execute")) {
        const f = w.indexOf("--file"), c = w.indexOf("--command");
        try {
          if (f >= 0) { st.db._raw.exec(fs.readFileSync(w[f + 1], "utf8")); return yes(); }
          if (w.includes("--json")) return yes(JSON.stringify([{ results: st.db.q(w[c + 1]), success: true }]));
          st.db._raw.exec(w[c + 1]); return yes();
        } catch (e) { return no("D1_ERROR: " + e.message); }
      }
      if (is("secret", "list")) {
        const said = st.list && st.list(++st.lists);
        if (said) return said;
        return st.stored ? yes(JSON.stringify(Object.keys(st.stored).map((name) => ({ name, type: "secret_text" })))) : no('X [ERROR] Worker "opendecodesk" not found.\n\nIf this is a new Worker, run `wrangler deploy` first to create it.');
      }
      if (is("deploy")) {
        const i = w.indexOf("--secrets-file"), sent = i >= 0 ? JSON.parse(fs.readFileSync(w[i + 1], "utf8")) : {};
        if (st.failDeploy !== "before") st.stored = Object.assign({}, st.stored, sent);
        return st.failDeploy ? { status: 1, stdout: "", stderr: "" } : yes("Deployed");   // its own words went to the screen
      }
      return no("the stand-in doesn't know: " + w.join(" "));
    };
    return st;
  };
  const ANSWERS = { rootDomain: "myshop.example.test", businessName: "Thread & Needle", ownerEmail: "owner@example.test", timeZone: "Europe/London" };
  let n = 0;
  const go = async (st, config, { flags = {}, answers = {} } = {}) => {
    const lines = [], io = { ask: async (id) => ({ ...ANSWERS, ...answers })[id] || "", print: (s) => lines.push(String(s)) };
    let error = null, result = null;
    try { result = await S.setup({ io, run: S.createRunner({ exec: st.exec, print: io.print }), files: S.realFiles, configPath: config, flags }); } catch (e) { error = e; }
    const text = lines.join("\n");
    return { error, result, text, all: text + "\n" + (error ? error.message : ""), phrase: (PHRASE.exec((/Admin passphrase:\s+(\S+)/.exec(text) || [])[1] || "") || [""])[0] };
  };
  const config = () => { const p = path.join(tmp, "w" + (++n) + ".toml"); fs.writeFileSync(p, read("wrangler.toml")); return p; };
  try {
    console.log("=== The deploy fails after the secrets arrived ===");
    let st = await cloud({ failDeploy: "after" }), file = config(), x = await go(st, file);
    ok("the first deploy fails with the secrets stored: the passphrase that is now live is shown", !!x.error && /The deploy failed/.test(x.error.message) && x.phrase !== "" && x.phrase === st.stored.PROXY_ADMIN_PASSPHRASE && /Shown ONCE/.test(x.text));
    ok("…it says the secrets were stored, and names the way to a new passphrase", /the new secrets were stored/.test(x.error.message) && !/not stored/.test(x.error.message) && /npm run setup -- --new-passphrase/.test(x.error.message));
    ok("…no other secret is shown", ["SIGNING_SECRET", "CRON_SECRET", "PASSWORD_PEPPER"].every((k) => st.stored[k] && !x.all.includes(st.stored[k])));
    st.failDeploy = ""; const live = { ...st.stored };
    let y = await go(st, file);
    ok("run again, it deploys, keeps every secret, shows no passphrase, and says how to get one that was never seen", y.result && y.result.deployed && JSON.stringify(st.stored) === JSON.stringify(live) && y.phrase === "" && /lost it, or never saw it\? `npm run setup -- --new-passphrase`/.test(y.text));
    y = await go(st, file, { flags: { newPassphrase: true } });
    ok("…which works", y.phrase !== "" && y.phrase === st.stored.PROXY_ADMIN_PASSPHRASE && y.phrase !== live.PROXY_ADMIN_PASSPHRASE);

    st = await cloud({ failDeploy: "after" });
    x = await go(st, config(), { answers: { agent: "y" } });
    ok("a send-agent token made in the same run is shown too", x.text.includes("Send-agent token:   " + st.stored.AGENT_TOKEN) && x.phrase === st.stored.PROXY_ADMIN_PASSPHRASE);

    console.log("\n=== It fails before, or nobody can tell ===");
    st = await cloud({ failDeploy: "before" }); file = config(); x = await go(st, file);
    ok("the Worker was never made: it says the secrets were not stored, and shows no passphrase that nothing has", /the secrets were not stored/.test(x.error.message) && !PHRASE.test(x.all));
    st.failDeploy = ""; y = await go(st, file);
    ok("…and the next run makes one and shows it", y.phrase !== "" && y.phrase === st.stored.PROXY_ADMIN_PASSPHRASE);
    for (const [what, said] of [["fails", { status: 1, stdout: "", stderr: "X [ERROR] fetch failed" }], ["isn't a list", { status: 0, stdout: "something else", stderr: "" }]]) {
      st = await cloud({ failDeploy: "after", list: () => (st.stored ? said : null) }); x = await go(st, config());   // the list after the deploy, not the ones before
      ok(`wrangler's list of secrets ${what} afterwards: the passphrase is shown, as one that may be in use`, x.phrase !== "" && x.phrase === st.stored.PROXY_ADMIN_PASSPHRASE && /may have been stored/.test(x.error.message) && /--new-passphrase/.test(x.error.message));
    }

    console.log("\n=== A site that is already running ===");
    st = await cloud({}); file = config(); await go(st, file); const old = st.stored.PROXY_ADMIN_PASSPHRASE;
    for (const when of ["before", "after"]) {
      st.failDeploy = when; x = await go(st, file, { flags: { newPassphrase: true } });
      ok(`--new-passphrase, the deploy failing ${when} the secrets are sent: the new one is shown, and what to do if it isn't the one in use`, x.phrase !== "" && x.phrase !== old && (when === "before" ? st.stored.PROXY_ADMIN_PASSPHRASE === old : st.stored.PROXY_ADMIN_PASSPHRASE === x.phrase) &&
        /may have been stored/.test(x.error.message) && /the one before it still is/.test(x.error.message));
    }
    st.failDeploy = "after"; x = await go(st, file);
    ok("nothing new to store: no passphrase is shown and nothing is said of the secrets", !!x.error && !PHRASE.test(x.all) && !/secrets (were|may)/.test(x.error.message));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
