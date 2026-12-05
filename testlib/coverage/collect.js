// Preloaded into every test process by `npm run coverage` (node --require). Most tests load product source by
// pasting it into new Function, which has no file name, so the usual coverage tools never see it. This asks V8 for
// block coverage of every script, then finds each script's lines in the product files: by the file's own path when
// the script has one, otherwise by matching the text. At exit it writes the lines that ran. It prints nothing:
// a test passes or fails by what it prints.
const inspector = require("inspector");
const fs = require("fs");
const path = require("path");
const { fileURLToPath } = require("url");
const { sourceFiles } = require("./lines");

const ROOT = process.env.ODD_COVERAGE_ROOT;
const OUT = process.env.ODD_COVERAGE_OUT;

if (ROOT && OUT) {
  const session = new inspector.Session();
  session.connect();
  // A session on its own thread answers before post() returns, which is what lets this work in an exit handler.
  const post = (method, params) => {
    let error, result;
    session.post(method, params, (e, r) => { error = e; result = r; });
    if (error) throw error;
    return result;
  };
  post("Profiler.enable");
  post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  post("Debugger.enable");
  post("Debugger.setSkipAllPauses", { skip: true });

  // A test may take "export " off the front of a line before loading it.
  const norm = (line) => line.trim().replace(/^export (default )?/, "");

  const collect = () => {
    const lines = new Map();     // file -> its lines, normalised
    const runs = new Map();      // three lines in a row -> [file, first line], or null when more than one place has them
    for (const file of sourceFiles(ROOT)) {
      const l = fs.readFileSync(path.join(ROOT, file), "utf8").split("\n").map(norm);
      lines.set(file, l);
      for (let i = 0; i + 2 < l.length; i++) {
        const key = l[i] + "\n" + l[i + 1] + "\n" + l[i + 2];
        if (key.length >= 45) runs.set(key, runs.has(key) ? null : [file, i]);   // shorter runs ("}", "});") say nothing
      }
    }

    const hit = new Map();
    for (const script of post("Profiler.takePreciseCoverage").result) {
      if (script.url.startsWith("node:") || script.url.includes("node_modules") || script.url.includes("testlib/coverage/")) continue;
      let own = "";
      try { own = script.url ? path.relative(ROOT, script.url.startsWith("file:") ? fileURLToPath(script.url) : script.url).split(path.sep).join("/") : ""; } catch (e) { own = ""; }
      let source;
      try { source = post("Debugger.getScriptSource", { scriptId: script.scriptId }).scriptSource; } catch (e) { continue; }
      if (!source) continue;
      const raw = source.split("\n");
      const match = new Array(raw.length);   // script line -> [file, line]
      if (lines.has(own)) {
        for (let i = 0; i < raw.length; i++) match[i] = [own, i];
      } else {
        const s = raw.map(norm);
        for (let i = 0; i + 2 < s.length; i++) {
          if (match[i] && match[i + 1] && match[i + 2]) continue;
          const found = runs.get(s[i] + "\n" + s[i + 1] + "\n" + s[i + 2]);
          if (!found) continue;
          const [file, j] = found, l = lines.get(file);
          for (let k = 0; k < 3; k++) match[i + k] = [file, j + k];
          // Grow the match both ways, stopping at lines already placed (or this would take the square of the length).
          for (let a = i - 1, b = j - 1; a >= 0 && b >= 0 && !match[a] && s[a] === l[b]; a--, b--) match[a] = [file, b];
          for (let a = i + 3, b = j + 3; a < s.length && b < l.length && !match[a] && s[a] === l[b]; a++, b++) match[a] = [file, b];
        }
      }
      if (!match.some(Boolean)) continue;
      // V8's ranges nest: paint the outer ones first, so each character ends with its innermost range's answer.
      const ran = new Uint8Array(source.length);
      const ranges = script.functions.flatMap((f) => f.ranges).sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
      for (const r of ranges) ran.fill(r.count > 0 ? 1 : 0, r.startOffset, r.endOffset);
      let offset = 0;
      for (let i = 0; i < raw.length; i++) {
        const m = match[i];
        if (m) {
          const first = raw[i].search(/\S/);
          if (first >= 0 && ran[offset + first]) {
            if (!hit.has(m[0])) hit.set(m[0], new Set());
            hit.get(m[0]).add(m[1]);
          }
        }
        offset += raw[i].length + 1;
      }
    }
    const out = {};
    for (const [file, set] of hit) out[file] = [...set];
    return out;
  };

  const name = process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  process.on("exit", () => {
    try {
      fs.writeFileSync(path.join(OUT, name + ".json"), JSON.stringify(collect()));
    } catch (e) {
      try { fs.writeFileSync(path.join(OUT, name + ".error"), String((e && e.stack) || e)); } catch (x) { /* the folder is gone: a test's own child that outlived it */ }
    }
  });
}
