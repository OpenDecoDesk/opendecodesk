// Records a finished test run's coverage, for .github/workflows/coverage-log.yml:
//   node testlib/coverage/log.js comment   one comment on the pull request, rewritten when it runs again
//   node testlib/coverage/log.js history   a line in coverage-history.csv on the coverage-log branch
//
// The summary comes from the run being recorded, which for a pull request ran that pull request's code. So only
// numbers are read from it, each checked; no text of its own ever reaches the comment or the file. Which pull
// request and commit this is comes from GitHub's event, never from the summary.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { AREAS } = require("./lines");

const MARK = "<!-- unit-test-coverage -->";
const BRANCH = "coverage-log";
const FILE = "coverage-history.csv";

function pair(p) {
  if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e8) || p[0] > p[1]) throw new Error("the coverage summary is not in the expected shape");
  return [p[0], p[1]];
}
function parseSummary(text) {
  const s = JSON.parse(text);
  const areas = AREAS.map((name) => pair(s.areas && s.areas[name]));
  const all = areas.reduce((sum, [c, t]) => [sum[0] + c, sum[1] + t], [0, 0]);
  let fresh = null;
  if (s.fresh) {
    const [covered, total] = pair([s.fresh.covered, s.fresh.total]);
    const min = Number(s.fresh.min);
    if (!(min >= 0 && min <= 100)) throw new Error("the coverage summary is not in the expected shape");
    fresh = { covered, total, min };
  }
  return { areas, all, fresh };
}

const percent = ([c, t]) => (t ? (100 * c) / t : 100).toFixed(1);

function commentBody(summary, sha, runUrl) {
  const f = summary.fresh;
  const verdict = !f || !f.total ? "no new code lines in the measured files"
    : percent([f.covered, f.total]) + "% (" + f.covered + " of " + f.total + "), needs " + f.min + "% — " + ((100 * f.covered) / f.total >= f.min ? "passes" : "**too low**");
  return [
    MARK,
    "### Unit test coverage: " + percent(summary.all) + "%",
    "**New and changed lines:** " + verdict,
    "",
    "| Area | Coverage | Lines run |",
    "|---|---:|---:|",
    ...AREAS.map((name, i) => "| " + name + " | " + percent(summary.areas[i]) + "% | " + summary.areas[i][0] + " of " + summary.areas[i][1] + " |"),
    "",
    "Commit " + sha.slice(0, 7) + " · [the run, with the lines not run](" + runUrl + ") · the browser tests aren't counted",
    "",
  ].join("\n");
}

const HEADER = ["date_utc", "commit", "all_percent", "lines_run", "lines", ...AREAS.map((a) => a.replace(/\s*\(.*\)$/, "").toLowerCase().replace(/ /g, "_") + "_percent")].join(",");
const historyLine = (summary, sha, date) => [date, sha, percent(summary.all), summary.all[0], summary.all[1], ...summary.areas.map(percent)].join(",");

function need(name, shape) {
  const v = process.env[name] || "";
  if (!shape.test(v)) throw new Error(name + " is missing or not in the expected shape");
  return v;
}
function run(command, args, options) {
  const r = spawnSync(command, args, Object.assign({ encoding: "utf8" }, options));
  if (r.status !== 0) throw new Error(command + " " + args.slice(0, 3).join(" ") + " failed: " + (r.stderr || r.error || r.stdout));
  return r.stdout;
}

function comment(summary) {
  const repo = need("REPO", /^[\w.-]+\/[\w.-]+$/);
  const owner = need("HEAD_OWNER", /^[\w.-]+$/);
  const branch = need("HEAD_BRANCH", /^[^\s]+$/);
  const sha = need("HEAD_SHA", /^[0-9a-f]{40}$/);
  const url = need("RUN_URL", /^https:\/\/github\.com\/[\w./-]+$/);
  const gh = (args, input) => run("gh", ["api", ...args], input === undefined ? {} : { input });
  // Only a pull request whose branch is still at this commit: an older run that finishes late says nothing.
  const pulls = JSON.parse(gh(["--method", "GET", "repos/" + repo + "/pulls", "-f", "state=open", "-f", "head=" + owner + ":" + branch]))
    .filter((p) => p.head && p.head.sha === sha);
  if (!pulls.length) { console.log("No open pull request is at this commit; nothing to comment on."); return; }
  const body = JSON.stringify({ body: commentBody(summary, sha, url) });
  for (const p of pulls) {
    const mine = gh(["--paginate", "repos/" + repo + "/issues/" + Number(p.number) + "/comments",
      "--jq", '.[] | select(.user.login == "github-actions[bot]" and (.body | startswith("' + MARK + '"))) | .id']).split("\n").filter(Boolean)[0];
    if (mine) gh(["--method", "PATCH", "repos/" + repo + "/issues/comments/" + Number(mine), "--input", "-"], body);
    else gh(["--method", "POST", "repos/" + repo + "/issues/" + Number(p.number) + "/comments", "--input", "-"], body);
    console.log((mine ? "Updated" : "Added") + " the coverage comment on pull request " + Number(p.number) + ".");
  }
}

// Run from a checkout whose "origin" may be pushed to.
function history(summary) {
  const sha = need("HEAD_SHA", /^[0-9a-f]{40}$/);
  const date = need("RUN_DATE", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const identity = ["-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com", "-c", "commit.gpgsign=false"];
  for (let attempt = 1; ; attempt++) {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "odd-coverage-log-")), "branch");
    const exists = run("git", ["ls-remote", "--heads", "origin", BRANCH]).trim() !== "";
    if (exists) run("git", ["fetch", "--quiet", "--depth", "1", "origin", BRANCH]);
    run("git", ["worktree", "add", "--quiet", "--detach", dir, exists ? "FETCH_HEAD" : "HEAD"]);
    try {
      const git = (...a) => run("git", [...identity, ...a], { cwd: dir, env: Object.assign({}, process.env, { TZ: "UTC" }) });
      // The first time: a branch of its own, with none of the project's files or history.
      if (!exists) { git("checkout", "--quiet", "--orphan", "coverage-log-new-" + process.pid + "-" + attempt); git("rm", "-rfq", "."); }
      const file = path.join(dir, FILE);
      const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/\n+$/, "") : HEADER;
      if (old.split("\n").some((l) => l.split(",")[1] === sha)) { console.log("This commit is already recorded."); return; }
      fs.writeFileSync(file, old + "\n" + historyLine(summary, sha, date) + "\n");
      git("add", FILE);
      git("commit", "--quiet", "-m", "Coverage " + percent(summary.all) + "% at " + sha.slice(0, 7));
      try { git("push", "--quiet", "origin", "HEAD:refs/heads/" + BRANCH); }
      catch (e) { if (attempt >= 3) throw e; continue; }   // someone else wrote first: start again from theirs
      console.log("Recorded " + percent(summary.all) + "% for " + sha.slice(0, 7) + " on the " + BRANCH + " branch.");
      return;
    } finally {
      spawnSync("git", ["worktree", "remove", "--force", dir]);
      if (!exists) spawnSync("git", ["branch", "-qD", "coverage-log-new-" + process.pid + "-" + attempt]);
    }
  }
}

if (require.main === module) {
  const mode = process.argv[2];
  if (mode !== "comment" && mode !== "history") { console.error("Say comment or history."); process.exit(1); }
  const summary = parseSummary(fs.readFileSync(need("SUMMARY", /./), "utf8"));
  (mode === "comment" ? comment : history)(summary);
}

module.exports = { parseSummary, commentBody, historyLine, HEADER };
