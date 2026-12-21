// Loads the server's files as the real modules they are, with their real imports, so a test needn't know which files
// they are made of: code that moves to a file of its own is found the way the Worker finds it.
//
//   const { realModules } = require("./testlib/real-modules");
//   const { signedInAs } = require("./testlib/roles");
//   const M = await realModules({ replace: {
//     "functions/_lib/adminAuth.js": signedInAs("staff"),                          // who is signed in
//     "functions/_lib/email.js": { sendInvoiceEmail: async () => true },           // a call to the outside
//   } });
//   const { onRequestPost } = await M.load("functions/api/orders.js");
//   const { insertOrder } = await M.load("functions/_lib/db.js");                  // the same db.js that orders.js uses
//
// - Each realModules() starts with nothing remembered (every module-level cache is empty), as a new Worker does. What
//   one of them loads is shared by its own files only.
// - `replace` gives other files your version of the names you list; every other name stays the real one. A name the
//   file doesn't export is refused, so a renamed function can't leave a test replacing nothing. Calls INSIDE the
//   replaced file still reach its own functions: replace what the code under test imports.
// - Leave a file out of `replace` and it is the real one: the real sign-in needs a session (testlib/platform-db.js
//   seedSession), and outside calls go through globalThis.fetch, which a test can set as usual.
// - For a whole request through the router, use testlib/query-count.js startWorker().
const path = require("path");
const { pathToFileURL } = require("url");
const { registerHooks } = require("module");

const ROOT = path.join(__dirname, "..");
const SCHEME = "odd-replaced:";
const sets = new Map();   // number -> { replace: Map(file URL -> the test's names) }
let made = 0, hooked = false;

// Every file a set loads carries ?real=<its number>, so each set has copies of its own. A replaced file is a small
// module that passes on everything the real one exports except the names the test gave (a name exported here wins over
// the same one from `export *`); the real one is loaded behind it as ?real=<number>&own.
function hook() {
  if (hooked) return;
  hooked = true;
  globalThis[Symbol.for("odd.realModules")] = (n, file) => sets.get(n).replace.get(file);
  registerHooks({
    resolve(specifier, context, next) {
      const from = /[?&]real=(\d+)/.exec(context.parentURL || "");
      if (!from || (context.parentURL || "").startsWith(SCHEME)) return next(specifier, context);
      const r = next(specifier, context);
      if (!r.url.startsWith("file:") || r.url.includes("node_modules") || r.url.includes("?")) return r;
      return at(r, Number(from[1]));
    },
    load(url, context, next) {
      // The files are ES modules with a .js name; saying so saves Node a guess (and its warning).
      if (!url.startsWith(SCHEME)) return next(url, /[?&]real=\d+/.test(url) ? { ...context, format: "module" } : context);
      const n = Number(/[?&]real=(\d+)/.exec(url)[1]), file = url.slice(SCHEME.length, url.indexOf("?"));
      const own = JSON.stringify(file + "?real=" + n + "&own");
      const source = `export * from ${own};\nconst mine = globalThis[Symbol.for("odd.realModules")](${n}, ${JSON.stringify(file)});\n` +
        Object.keys(sets.get(n).replace.get(file)).map((name) => `export const ${name} = mine.${name};`).join("\n");
      return { format: "module", source, shortCircuit: true };
    },
  });
}
const at = (r, n) => sets.get(n).replace.has(r.url) ? { url: SCHEME + r.url + "?real=" + n, format: "module", shortCircuit: true } : { ...r, url: r.url + "?real=" + n };

async function realModules({ replace = {} } = {}) {
  hook();
  // Node has no Cache API: one that keeps nothing, as on a workers.dev address.
  if (!globalThis.caches) globalThis.caches = { default: { async match() { return undefined; }, async put() {}, async delete() { return false; } } };
  const n = ++made, urlOf = (file) => pathToFileURL(path.join(ROOT, file)).href;
  const set = { replace: new Map() };
  sets.set(n, set);
  for (const [file, names] of Object.entries(replace)) set.replace.set(urlOf(file), names);
  for (const [file, names] of Object.entries(replace)) {
    const real = await import(urlOf(file) + "?real=" + n + "&own");
    const unknown = Object.keys(names).filter((name) => !(name in real));
    if (unknown.length) throw new Error(`${file} has no ${unknown.join(", ")} to replace`);
  }
  return { load: (file) => import(set.replace.has(urlOf(file)) ? SCHEME + urlOf(file) + "?real=" + n : urlOf(file) + "?real=" + n) };
}

module.exports = { realModules };
