// npm run coverage                     run every unit test, print line coverage, and check the new lines
// npm run coverage -- --collect NAME   run the tests (TEST_SHARD applies) and save what ran in coverage-data/NAME.json
// npm run coverage -- --check          report and check what is saved in coverage-data/, without running tests
// --base REF   what "new" is measured from (default: where this branch left origin/main)
// --min N      the share of new code lines that must run (default 80)
// --summary F  also write the numbers to F (what CI records, testlib/coverage/log.js)
// --root DIR   the project to measure (default: this one)
//
// Only the unit tests count; the browser tests (npm run e2e) do not.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { sourceFiles, codeLines, AREAS, areaOf } = require("./lines");

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const ROOT = path.resolve(option("--root", path.join(__dirname, "..", "..")));
const DATA = path.join(ROOT, "coverage-data");
const MIN = Number(option("--min", "80"));
const BASE = option("--base", "");
const stop = (message) => { console.error("coverage: " + message); process.exit(1); };
if (!(MIN >= 0 && MIN <= 100)) stop("--min must be a number from 0 to 100.");

function merge(into, hits) {
  for (const file of Object.keys(hits)) {
    if (!into.has(file)) into.set(file, new Set());
    for (const i of hits[file]) into.get(file).add(i);
  }
  return into;
}

// Runs run-tests.sh with the collector loaded into every node process it starts. Returns what ran, and the runner's
// exit code.
function runTests() {
  const out = fs.mkdtempSync(path.join(require("os").tmpdir(), "odd-coverage-"));
  const preload = '--require "' + path.join(__dirname, "collect.js").split(path.sep).join("/") + '"';
  const before = (process.env.NODE_OPTIONS || "").replace(/--require "[^"]*coverage\/collect\.js"/g, "").trim();
  const run = spawnSync("bash", ["run-tests.sh"], {
    cwd: ROOT, stdio: "inherit",
    env: Object.assign({}, process.env, { NODE_OPTIONS: (before + " " + preload).trim(), ODD_COVERAGE_ROOT: ROOT, ODD_COVERAGE_OUT: out }),
  });
  const hits = new Map();
  const names = fs.readdirSync(out);
  const errors = names.filter((n) => n.endsWith(".error"));
  if (errors.length) stop(errors.length + " test process(es) couldn't save their coverage:\n" + fs.readFileSync(path.join(out, errors[0]), "utf8"));
  for (const n of names) if (n.endsWith(".json")) merge(hits, JSON.parse(fs.readFileSync(path.join(out, n), "utf8")));
  fs.rmSync(out, { recursive: true, force: true });
  if (!hits.size) stop("the tests ran no product source, so there is nothing to measure.");
  return { hits, status: run.status === 0 ? 0 : 1 };
}

function save(name, hits) {
  fs.mkdirSync(DATA, { recursive: true });
  const o = {};
  for (const [file, set] of hits) o[file] = [...set].sort((a, b) => a - b);
  fs.writeFileSync(path.join(DATA, name + ".json"), JSON.stringify(o));
}

function load() {
  let names = [];
  try { names = fs.readdirSync(DATA).filter((n) => n.endsWith(".json")); } catch (e) { /* none yet */ }
  if (!names.length) stop("nothing saved in coverage-data/. Run npm run coverage first.");
  const hits = new Map();
  for (const n of names) merge(hits, JSON.parse(fs.readFileSync(path.join(DATA, n), "utf8")));
  return hits;
}

const share = (covered, total) => (total ? (100 * covered) / total : 100);
const percent = (covered, total) => share(covered, total).toFixed(1) + "%";
function report(hits) {
  const areas = new Map(AREAS.map((name) => [name, [0, 0]])), files = [];
  let covered = 0, total = 0;
  for (const file of sourceFiles(ROOT)) {
    const code = codeLines(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const ran = [...code].filter((i) => hits.get(file) && hits.get(file).has(i)).length;
    const a = areas.get(areaOf(file));
    areas.set(areaOf(file), [a[0] + ran, a[1] + code.size]);
    files.push({ file, missing: code.size - ran, ran, total: code.size });
    covered += ran; total += code.size;
  }
  console.log("\nLine coverage from the unit tests");
  for (const [name, [c, t]] of areas) console.log("  " + name.padEnd(30) + percent(c, t).padStart(7) + "   " + c + " of " + t);
  console.log("  " + "All".padEnd(30) + percent(covered, total).padStart(7) + "   " + covered + " of " + total);
  console.log("\nMost lines not run");
  for (const f of files.sort((a, b) => b.missing - a.missing).slice(0, 10).filter((f) => f.missing)) {
    console.log("  " + String(f.missing).padStart(6) + "   " + percent(f.ran, f.total).padStart(7) + "   " + f.file);
  }
  return Object.fromEntries(areas);
}

function git(...a) {
  const r = spawnSync("git", ["-c", "core.quotepath=false", ...a], { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

// file -> the numbers (from 0) of the lines that are new or changed since the base, uncommitted work included.
function newLines(base) {
  const from = (git("merge-base", base, "HEAD") || "").trim();
  if (!from) return null;
  const diff = git("diff", "--unified=0", "--no-color", "--no-ext-diff", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", from);
  const untracked = git("ls-files", "--others", "--exclude-standard");
  if (diff === null || untracked === null) return null;
  const added = new Map();
  let file = "";
  for (const line of diff.split("\n")) {
    const name = /^\+\+\+ (?:b\/(.*?)|\/dev\/null)\t?$/.exec(line);
    if (name) { file = name[1] || ""; continue; }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || !file) continue;
    if (!added.has(file)) added.set(file, new Set());
    for (let i = 0, n = hunk[2] === undefined ? 1 : Number(hunk[2]); i < n; i++) added.get(file).add(Number(hunk[1]) - 1 + i);
  }
  for (const f of untracked.split("\n").filter(Boolean)) {
    try { added.set(f, new Set(fs.readFileSync(path.join(ROOT, f), "utf8").split("\n").map((l, i) => i))); } catch (e) { /* gone, or a folder */ }
  }
  return added;
}

const ranges = (numbers) => {
  const out = [];
  for (const n of numbers) { const last = out[out.length - 1]; if (last && n === last[1] + 1) last[1] = n; else out.push([n, n]); }
  return out.map(([a, b]) => (a === b ? String(a) : a + "-" + b)).join(", ");
};

// Whether enough of the new code lines ran, and how many did.
function check(hits, base) {
  const added = newLines(base);
  if (!added) stop("can't compare with " + base + ". Fetch it, or name another with --base.");
  const measured = new Set(sourceFiles(ROOT));
  let covered = 0, total = 0;
  const missed = [];
  for (const [file, numbers] of added) {
    if (!measured.has(file)) continue;
    const code = codeLines(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const fresh = [...numbers].filter((i) => code.has(i)).sort((a, b) => a - b);
    const not = fresh.filter((i) => !(hits.get(file) && hits.get(file).has(i)));
    total += fresh.length; covered += fresh.length - not.length;
    if (not.length) missed.push("  " + file + ": " + ranges(not.map((i) => i + 1)));
  }
  console.log("\nNew and changed lines since " + base);
  if (!total) { console.log("  no new code lines in the measured files — passes"); return { pass: true, covered, total }; }
  const pass = share(covered, total) >= MIN;
  console.log("  " + percent(covered, total) + " run by the unit tests (" + covered + " of " + total + "); at least " + MIN + "% needed — " + (pass ? "passes" : "TOO LOW"));
  if (missed.length) console.log("Not run:\n" + missed.join("\n"));
  return { pass, covered, total };
}

const defaultBase = () => (git("rev-parse", "--verify", "--quiet", "origin/main") ? "origin/main" : "");

if (args.includes("--collect")) {
  const name = option("--collect", "");
  if (!/^[A-Za-z0-9._-]+$/.test(name)) stop("--collect needs a name for what it saves (letters, digits, . _ -).");
  const { hits, status } = runTests();
  save(name, hits);
  process.exitCode = status;
} else {
  let hits, status = 0;
  if (args.includes("--check")) hits = load();
  else {
    ({ hits, status } = runTests());
    fs.rmSync(DATA, { recursive: true, force: true });
    save("local", hits);
  }
  const areas = report(hits);
  const base = BASE || defaultBase();
  let fresh = null;
  if (base) { fresh = check(hits, base); if (!fresh.pass) status = 1; }
  else if (args.includes("--check")) stop("no origin/main here: say what to compare with, using --base.");
  else console.log("\nNo origin/main here, so new lines weren't checked (--base names another).");
  const summary = option("--summary", "");
  if (summary) fs.writeFileSync(summary, JSON.stringify({ areas, fresh: fresh && { covered: fresh.covered, total: fresh.total, min: MIN } }) + "\n");
  if (!args.includes("--check") && status) console.log("\ncoverage: failed (a test failed above, or too few new lines ran).");
  process.exitCode = status;
}
