const fs = require("fs");
const path = require("path");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const { ACTION_PERM } = require("./testlib/roles");
const { countD1, startWorker } = require("./testlib/query-count");
const { seedSession } = require("./testlib/platform-db");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { actionFiles } = require("./testlib/orders-source");

// The files orders.js's actions are moved to (functions/_lib/<area>Actions.js): none has an address of its own, each is
// in what the web version and the desktop version ship, and orders.js passes on exactly the actions each one answers,
// every one of them behind its own permission. Reads whatever such files there are, so the next one is held to it too.
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");
const names = (text) => [...text.matchAll(/"(\w+)"/g)].map((m) => m[1]);

(async () => {
  const files = actionFiles(), ordersJs = read("functions/api/orders.js");
  ok("there is at least one, the board views'", files.includes("functions/_lib/boardViewActions.js"));

  console.log("=== No address of its own ===");
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  const token = "sess_" + "a".repeat(48);
  await seedSession(d1, token, new Date(Date.now() + 3600e3).toISOString());
  const env = { DB: countD1(d1), SIGNING_SECRET: "a-signing-secret-for-tests-only", PROXY_ADMIN_PASSPHRASE: "a-passphrase-for-tests-only", ROOT_DOMAIN: "example.com" };
  const worker = await startWorker(), open = [];
  for (const file of files) {
    const name = path.basename(file, ".js"), dashed = name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    for (const at of [name, name + ".js", name.toLowerCase(), dashed, dashed.replace(/-actions$/, ""), "_lib/" + name, "_lib/" + name + ".js", "orders/" + name, "orders/" + dashed]) for (const method of ["GET", "POST"]) {
      const r = await worker.send(env, ADMIN_ORIGIN + "/api/" + at, { method, ...(method === "POST" ? { body: { action: "listBoardViews" } } : {}), headers: { Cookie: "__Host-odd_admin=" + token } });
      if (r.status !== 404) open.push(method + " /api/" + at + ": " + r.status);
    }
    const mod = await import("./" + file);
    ok(`${file}: the router has no route to it, and it has no onRequest… for one to call`, !Object.values(worker.mod.ROUTES).some((m) => Object.keys(mod).some((k) => k in m)) && !Object.keys(mod).some((k) => /^onRequest/.test(k)));
  }
  if (open.length) console.log("   " + open.join("\n   "));
  ok("asked for by any likely address, with an admin's session, each is Not found", open.length === 0);
  const r = await worker.send(env, ADMIN_ORIGIN + "/api/orders", { body: { action: "listBoardViews" }, headers: { Cookie: "__Host-odd_admin=" + token } });
  ok("(the same request to /api/orders is answered)", r.status === 200 && r.body.views.length === 6);
  ok("only public/ is served as files, and functions/ isn't in it", /\[assets\][^[]*directory = "\.?\/?public\/?"/.test(read("wrangler.toml")) && !fs.existsSync(path.join(__dirname, "public/functions")));

  console.log("\n=== In both versions ===");
  // Both start from src/worker.js and take in what it imports: wrangler bundles it, and the desktop program loads the
  // files from the copy of functions/ it ships.
  const reached = new Set(), walk = (file) => {
    if (reached.has(file)) return;
    reached.add(file);
    for (const m of read(file).matchAll(/^(?:import|export)\b[^;]*?["'](\.[^"']+)["'];/gm)) walk(path.posix.join(path.posix.dirname(file), m[1]));
  };
  walk("src/worker.js");
  ok("each is reached by the imports from src/worker.js (the web version's bundle)", files.every((f) => reached.has(f)) && reached.has("functions/_lib/db.js"));
  const extra = JSON.parse(read("desktop/package.json")).build.extraResources.find((x) => x.from === "../functions");
  ok("the desktop program ships all of functions/, with nothing left out, and loads any .js in it", extra && extra.to === "functions" && !extra.filter && /modulesRules: \[\{ type: "ESModule", include: \["\*\*\/\*\.js"\] \}\]/.test(read("desktop/server.js")));

  console.log("\n=== orders.js passes on what each file answers ===");
  for (const file of files) {
    const src = read(file), answers = [...src.matchAll(/^  if \(body\.action === "(\w+)"\) \{\n    const denied = await requireAdmin\(env, host, body\.key, request, "[^"]+", ACTION_PERM_\[body\.action\]\);\n    if \(denied\) return denied;/gm)].map((m) => m[1]);
    const all = [...new Set([...src.matchAll(/body\.action === "(\w+)"/g)].map((m) => m[1]))];
    ok(`${file}: every action asks for its permission before anything else (${all.length})`, all.length > 0 && answers.join() === all.join() && all.every((a) => Array.isArray(ACTION_PERM[a]) && ACTION_PERM[a].length > 0));
    const entry = /export async function (\w+)\(ctx\)/.exec(src)[1];
    const passed = names((new RegExp("if \\(\\[([^\\]]*)\\]\\.includes\\(body\\.action\\)\\) return " + entry + "\\(actionContext_\\(\\)\\);").exec(ordersJs) || ["", ""])[1]);
    ok("…orders.js hands it exactly those, and answers none of them itself", passed.slice().sort().join() === all.slice().sort().join() && !all.some((a) => ordersJs.includes(`body.action === "${a}"`)));
  }
})().catch((e) => { console.log(e && e.stack); ok("test602 ran to its end", false); });
