#!/usr/bin/env node
// The web version's release number (functions/_lib/version.js): YYYY.MM.DD.NN, the UTC date and that day's build,
// as the desktop program's (desktop/version.js), tagged web-v<version>.
//
//   npm run web:version              stamp the next version into functions/_lib/version.js: today's UTC date and the
//                                    build after the day's highest web-v<date>.NN tag on origin (01 for the first).
//                                    Done in the pull request that writes WEB_RELEASE_NOTES.md, before releasing.
//   … | node scripts/web-version.mjs check
//                                    the Web release workflow's check (.github/workflows/web-release.yml): the tags
//                                    on stdin (`git ls-remote --tags --refs origin`); the stamped version must be a
//                                    real one, not tagged yet, newer than every web release, and named in
//                                    WEB_RELEASE_NOTES.md. Prints version=<it>; exits 1 with the reason otherwise.
//
// Why the version is committed rather than stamped by the workflow: main only takes changes through a pull request
// (the "Protect main" ruleset), so a workflow can't write it there, and a version written only into the tagged
// commit would never reach a copy made with the Deploy button, which copies main.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const TAG_PREFIX = "web-v";
export const VERSION_FILE = "functions/_lib/version.js";
export const NOTES_FILE = "WEB_RELEASE_NOTES.md";
const VERSION_RE = /^(\d{4})\.(\d{2})\.(\d{2})\.(\d{2})$/;
const LINE_RE = /^export const WEB_VERSION = "([^"]*)";$/m;

// A real YYYY.MM.DD.NN (month 1–12, day 1–31, build 1–99)?
export function isWebVersion(v) {
  const m = VERSION_RE.exec(String(v || ""));
  return !!m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31 && +m[4] >= 1;
}
// Tag names from `git ls-remote --tags --refs` lines, or plain names, one a line.
export function tagNames(text) {
  return String(text || "").split("\n").map(l => l.trim().split(/\s+/).pop() || "").map(t => t.replace(/^refs\/tags\//, "")).filter(Boolean);
}
const webVersions = (tags) => (tags || []).map(t => String(t).trim()).filter(t => t.startsWith(TAG_PREFIX)).map(t => t.slice(TAG_PREFIX.length)).filter(isWebVersion);

// The next release: today's UTC date and the build after the day's highest web-v<date>.NN (01 when there is none).
export function nextWebVersion(tags, now = new Date()) {
  const day = now.toISOString().slice(0, 10).replace(/-/g, ".");
  const builds = webVersions(tags).filter(v => v.slice(0, 10) === day).map(v => Number(v.slice(11)));
  const next = Math.max(0, ...builds) + 1;
  if (next > 99) throw new Error("There have been 99 web releases today already.");
  return day + "." + String(next).padStart(2, "0");
}
// The version written in version.js's source ("dev" when it isn't a release), and the source with another one in.
export function readStampedVersion(source) { const m = LINE_RE.exec(String(source || "")); return m ? m[1] : null; }
export function stampSource(source, version) {
  if (!isWebVersion(version)) throw new Error(`"${version}" isn't a version like 2026.12.06.01.`);
  if (readStampedVersion(source) == null) throw new Error(VERSION_FILE + " has no WEB_VERSION line to stamp.");
  return String(source).replace(LINE_RE, `export const WEB_VERSION = "${version}";`);
}
// The workflow's check: "" when `version` may be released, else why not.
export function releaseProblem(version, tags, notes) {
  if (!isWebVersion(version)) return `${VERSION_FILE} says "${version}", not a release version. Run npm run web:version in the pull request that writes ${NOTES_FILE}, merge it, then release.`;
  const have = webVersions(tags);
  if (have.includes(version)) return `${TAG_PREFIX}${version} is already released. Stamp the next version (npm run web:version) in a pull request first.`;
  const newer = have.find(v => v > version);   // YYYY.MM.DD.NN sorts as text
  if (newer) return `${TAG_PREFIX}${newer} is newer than ${version}. Stamp the next version (npm run web:version) in a pull request first.`;
  if (!String(notes || "").includes(version)) return `${NOTES_FILE} doesn't name ${version}: write this release's notes under a heading with its version.`;
  return "";
}

function main(argv, root, { stdin = () => fs.readFileSync(0, "utf8"), lsRemote = () => execFileSync("git", ["ls-remote", "--tags", "--refs", "origin"], { cwd: root, encoding: "utf8" }), now = new Date(), log = console.log } = {}) {
  const file = path.join(root, VERSION_FILE);
  const source = fs.readFileSync(file, "utf8");
  if (argv[0] === "check") {
    const version = readStampedVersion(source);
    const notesFile = path.join(root, NOTES_FILE);
    const problem = releaseProblem(version, tagNames(stdin()), fs.existsSync(notesFile) ? fs.readFileSync(notesFile, "utf8") : "");
    if (problem) { log("::error::" + problem); return 1; }
    log("version=" + version);
    return 0;
  }
  if (argv[0] === "stamp" || !argv[0]) {
    const version = nextWebVersion(tagNames(lsRemote()), now);
    fs.writeFileSync(file, stampSource(source, version));
    log(`${VERSION_FILE}: ${version}. Put "${version}" in ${NOTES_FILE}'s heading, open the pull request, and once it is merged run Actions → Web release on main with "Publish a release" ticked.`);
    return 0;
  }
  log("Use: node scripts/web-version.mjs [stamp | check]");
  return 2;
}
export { main };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2), path.join(path.dirname(fileURLToPath(import.meta.url)), "..")); }
  catch (e) { console.error(e.message || e); process.exitCode = 1; }
}
