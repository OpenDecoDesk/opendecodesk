const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const { ok } = require("./testlib/check");
const { parseSummary, commentBody, historyLine, HEADER } = require("./testlib/coverage/log.js");
const { AREAS } = require("./testlib/coverage/lines.js");

// What CI records after the suite: a pull request comment and a history line on a branch of its own. The summary
// comes from the tested code, so only checked numbers are taken from it.

const numbers = () => ({ areas: Object.fromEntries(AREAS.map((a, i) => [a, [80 + i, 100]])), fresh: { covered: 17, total: 20, min: 80 } });
const summary = parseSummary(JSON.stringify(numbers()));
const sha = "a".repeat(40);
const url = "https://github.com/example/project/actions/runs/1";
const body = commentBody(summary, sha, url);
ok("the comment gives the total, each area and the new lines", /Unit test coverage: 82\.5%/.test(body) && AREAS.every((a) => body.includes("| " + a + " |")) && /85\.0% \(17 of 20\), needs 80% — passes/.test(body) && body.includes(url));
ok("…says when new lines are too low", /\*\*too low\*\*/.test(commentBody(parseSummary(JSON.stringify(Object.assign(numbers(), { fresh: { covered: 1, total: 20, min: 80 } }))), sha, url)));
ok("…and when there are none", /no new code lines/.test(commentBody(parseSummary(JSON.stringify(Object.assign(numbers(), { fresh: { covered: 0, total: 0, min: 80 } }))), sha, url)));
const extra = Object.assign(numbers(), { note: "@someone look at this" });
extra.areas["@someone"] = [1, 1];
ok("text a summary carries never reaches the comment", !commentBody(parseSummary(JSON.stringify(extra)), sha, url).includes("someone"));
const refused = (change) => { const n = numbers(); change(n); try { parseSummary(JSON.stringify(n)); return false; } catch (e) { return true; } };
ok("a summary with anything but whole numbers where numbers go is refused", refused((n) => { n.areas[AREAS[0]] = ["@someone", 100]; }) && refused((n) => { n.areas[AREAS[1]] = [101, 100]; }) &&
  refused((n) => { delete n.areas[AREAS[2]]; }) && refused((n) => { n.fresh.min = "x"; }) && refused((n) => { n.fresh.covered = 1.5; }));
ok("the history line has a value for every column", historyLine(summary, sha, "2026-01-02T03:04:05Z").split(",").length === HEADER.split(",").length);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "odd-cov-log-test-"));
const git = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });
const script = path.join(__dirname, "testlib/coverage/log.js");
try {
  const file = path.join(root, "summary.json");
  fs.writeFileSync(file, JSON.stringify(numbers()));

  // The history, against a bare repository standing in for GitHub.
  const remote = path.join(root, "remote.git"), work = path.join(root, "work");
  git(root, "init", "-q", "--bare", remote);
  git(root, "init", "-q", work);
  fs.writeFileSync(path.join(work, "project.txt"), "the project\n");
  git(work, "add", "-A"); git(work, "commit", "-q", "-m", "start");
  git(work, "remote", "add", "origin", remote);
  git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  const record = (commit) => spawnSync(process.execPath, [script, "history"], { cwd: work, encoding: "utf8",
    env: Object.assign({}, process.env, { SUMMARY: file, HEAD_SHA: commit, RUN_DATE: "2026-01-02T03:04:05Z" }) });
  const saved = () => git(remote, "show", "coverage-log:coverage-history.csv").stdout.trim().split("\n");
  const one = record(sha);
  ok("the first record makes the coverage-log branch", one.status === 0 && saved().length === 2 && saved()[0] === HEADER);
  ok("…holding only the history, with none of the project's files or commits", git(remote, "ls-tree", "--name-only", "coverage-log").stdout.trim() === "coverage-history.csv" && git(remote, "rev-list", "--count", "coverage-log").stdout.trim() === "1");
  ok("the next merge adds a line", record("b".repeat(40)).status === 0 && saved().length === 3 && saved()[2].includes("b".repeat(40)));
  ok("…and a run of a commit already recorded adds none", record(sha).status === 0 && saved().length === 3);
  ok("main is left alone", git(remote, "rev-list", "--count", "main").stdout.trim() === "1");

  // The comment, against a stand-in `gh` that notes what it was asked.
  const bin = path.join(root, "bin"), calls = path.join(root, "calls.jsonl");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), "#!/usr/bin/env node\n" + [
    'const fs = require("fs"); const a = process.argv.slice(2);',
    'const input = a.includes("--input") ? fs.readFileSync(0, "utf8") : "";',
    "fs.appendFileSync(process.env.CALLS, JSON.stringify({ a, input }) + \"\\n\");",
    'if (a.some((x) => /\\/pulls$/.test(x))) console.log(JSON.stringify([{ number: 7, head: { sha: process.env.AT } }]));',
    'else if (a.includes("--paginate")) process.stdout.write(process.env.OLD || "");',
  ].join("\n") + "\n", { mode: 0o755 });
  const say = (extraEnv) => {
    fs.rmSync(calls, { force: true });
    const r = spawnSync(process.execPath, [script, "comment"], { cwd: work, encoding: "utf8", env: Object.assign({}, process.env,
      { PATH: bin + path.delimiter + process.env.PATH, CALLS: calls, SUMMARY: file, REPO: "example/project", HEAD_OWNER: "example", HEAD_BRANCH: "feature", HEAD_SHA: sha, RUN_URL: url, AT: sha }, extraEnv) });
    return { status: r.status, calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse) : [] };
  };
  const added = say({});
  ok("a pull request gets a comment", added.status === 0 && added.calls.some((c) => c.a.includes("POST") && c.a.includes("repos/example/project/issues/7/comments") && JSON.parse(c.input).body.includes("Unit test coverage")));
  const again = say({ OLD: "55\n" });
  ok("…which a later run rewrites instead of adding another", again.calls.some((c) => c.a.includes("PATCH") && c.a.includes("repos/example/project/issues/comments/55")) && !again.calls.some((c) => c.a.includes("POST")));
  ok("a run of a commit the pull request has moved past says nothing", say({ AT: "c".repeat(40) }).calls.length === 1);
} finally { fs.rmSync(root, { recursive: true, force: true }); }

const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const log = read(".github/workflows/coverage-log.yml"), suite = read(".github/workflows/test.yml");
ok("the log runs after the suite, by its name", log.includes("workflows: [" + suite.match(/^name: (.+)$/m)[1] + "]"));
ok("…never checks out the tested code", !/\bref:/.test(log) && !/npm (ci|install)/.test(log));
ok("…writes history only for this repository's own main", /event == 'push' && github\.event\.workflow_run\.head_branch == 'main' &&\n\s+github\.event\.workflow_run\.head_repository\.full_name == github\.repository/.test(log));
ok("…pins every action to a commit", [...log.matchAll(/uses: (\S+)/g)].every((m) => /@[0-9a-f]{40}$/.test(m[1])));
ok("the suite itself still can't write", /^permissions:\n  contents: read$/m.test(suite) && !/: write/.test(suite));
ok("…and saves the summary the log reads", /--summary coverage-summary\.json/.test(suite) && /name: coverage-summary/.test(suite));
