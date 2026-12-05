const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const { ok } = require("./testlib/check");

// `npm run coverage` and the merge check on new lines, run on a small project of its own: source pasted into
// new Function (as these tests do) and source loaded by require are both counted, and a change whose new lines
// the tests don't run is refused.
delete process.env.TEST_SHARD;   // this file runs the runner on a folder of its own

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odd-cov-test-"));
const write = (p, text) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); };
const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" });
const coverage = (...a) => spawnSync(process.execPath, [path.join(__dirname, "testlib/coverage/cli.js"), "--root", dir, ...a], { encoding: "utf8" });
const fn = (name) => [
  "export function " + name + "(quantity) {",
  "  const priceForOne" + name + " = 12;",
  "  const priceForAll" + name + " = priceForOne" + name + " * quantity;",
  "  return priceForAll" + name + ";",
  "}",
  "",
].join("\n");

try {
  fs.copyFileSync(path.join(__dirname, "run-tests.sh"), path.join(dir, "run-tests.sh"));
  write(".gitignore", "coverage-data/\n");
  write("functions/prices.js", fn("Shirts"));
  write("scripts/tool.js", "const toolAnswerForTheTest = 40 + 2;\nmodule.exports = { toolAnswerForTheTest };\n");
  write("test1_prices.js", [
    'const fs = require("fs");',
    'const src = fs.readFileSync(__dirname + "/functions/prices.js", "utf8").replace(/export function/g, "function");',
    'const M = new Function(src + "\\nreturn { Shirts };")();',
    'console.log("two shirts:", M.Shirts(2) === 24);',
    'console.log("the tool loads:", require("./scripts/tool.js").toolAnswerForTheTest === 42);',
    "",
  ].join("\n"));
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "start");
  const start = git("rev-parse", "HEAD").stdout.trim();

  const first = coverage("--base", start);
  ok("with nothing new, the run passes and reports coverage", first.status === 0 && /no new code lines/.test(first.stdout));
  ok("…counting pasted source and required source alike", /Server \(functions\/\)\s+100\.0%/.test(first.stdout) && /Scripts \(scripts\/\)\s+100\.0%/.test(first.stdout));

  write("functions/prices.js", fn("Shirts") + fn("Hats"));
  git("commit", "-q", "-a", "-m", "hats, untested");
  const untested = coverage("--base", start);
  ok("new lines no test runs fail it", untested.status === 1 && /TOO LOW/.test(untested.stdout));
  ok("…naming the file and the lines", /functions\/prices\.js: [\d, -]+/.test(untested.stdout));
  ok("…and a lower --min lets them through", coverage("--check", "--base", start, "--min", "0").status === 0);

  fs.appendFileSync(path.join(dir, "test1_prices.js"),
    'console.log("three hats:", new Function(src + "\\nreturn Hats;")()(3) === 36);\n');
  const tested = coverage("--base", start);
  ok("once a test runs them it passes", tested.status === 0 && /100\.0% run by the unit tests/.test(tested.stdout));
  coverage("--check", "--base", start, "--summary", path.join(dir, "summary.json"));
  const summary = require("./testlib/coverage/log.js").parseSummary(fs.readFileSync(path.join(dir, "summary.json"), "utf8"));
  ok("…and the numbers it saves are what the coverage log reads", summary.all[0] === summary.all[1] && summary.all[1] > 0 && summary.fresh.total === summary.fresh.covered && summary.fresh.min === 80);

  write("functions/more.js", fn("Mugs"));
  ok("a new file not yet committed counts as new lines", coverage("--check", "--base", start).status === 1);
  fs.rmSync(path.join(dir, "functions/more.js"));

  write("test2_fails.js", 'console.log("it works:", false);\n');
  ok("a failing test fails the coverage run too", coverage("--base", start).status === 1);
  ok("…and a saving run (a CI part) as well", coverage("--collect", "part-1").status === 1 && fs.existsSync(path.join(dir, "coverage-data/part-1.json")));
  ok("a base that isn't there is an error, not a pass", coverage("--check", "--base", "no-such-ref").status === 1);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

// CI measures the pull request in the four test parts and gates it in one job.
const workflow = fs.readFileSync(path.join(__dirname, ".github/workflows/test.yml"), "utf8");
ok("the test parts save coverage", /run: npm run coverage -- --collect part-\$\{\{ matrix\.part \}\}/.test(workflow));
ok("…and a coverage job checks a pull request's new lines against 80%", /npm run coverage -- --check --base HEAD\^1 --min 80/.test(workflow));
ok("…failing, not skipping, when a test part failed", /TEST_RESULT: \$\{\{ needs\.test\.result \}\}/.test(workflow) && /if: \$\{\{ !cancelled\(\) \}\}/.test(workflow));
