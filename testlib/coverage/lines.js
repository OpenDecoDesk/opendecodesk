// What coverage is measured over: which files are product source, and which of their lines are code.
const fs = require("fs");
const path = require("path");

const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "icons", "licenses"]);
// [folder, whether its subfolders count]
const FOLDERS = [["functions", true], ["src", true], ["public", false], ["desktop", false], ["scripts", true]];

function sourceFiles(root) {
  const out = [];
  const walk = (dir, deep) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const p = dir + "/" + e.name;
      if (e.isDirectory()) { if (deep && !SKIP_DIRS.has(e.name)) walk(p, deep); }
      else if (/\.(js|mjs)$/.test(e.name)) out.push(p);
    }
  };
  for (const [dir, deep] of FOLDERS) walk(dir, deep);
  return out;
}

// The line numbers (from 0) that hold code: not blank, not a comment, and not an import or re-export, which the
// tests strip out before they load a file.
function codeLines(text) {
  const out = new Set();
  let comment = false, imports = false;
  text.split("\n").forEach((line, i) => {
    const t = line.trim();
    if (comment) { if (t.includes("*/")) comment = false; return; }
    if (imports) { if (/from\s*["']/.test(t)) imports = false; return; }
    if (!t || t.startsWith("//")) return;
    if (t.startsWith("/*")) { if (!t.includes("*/")) comment = true; return; }
    if (/^import[\s{*]/.test(t) || /^export\s*(\{|\*)/.test(t)) { if (!/["']\s*;?\s*(\/\/.*)?$/.test(t)) imports = true; return; }
    out.add(i);
  });
  return out;
}

const AREAS = ["Server (functions/)", "Worker entry (src/)", "Admin pages (public/admin*)", "Storefront and other pages", "Desktop app (desktop/)", "Scripts (scripts/)"];
const areaOf = (file) => AREAS[file.startsWith("functions/") ? 0 : file.startsWith("src/") ? 1 : file.startsWith("public/admin") ? 2 : file.startsWith("public/") ? 3 : file.startsWith("desktop/") ? 4 : 5];

module.exports = { sourceFiles, codeLines, AREAS, areaOf };
