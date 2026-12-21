// How many D1 queries one request costs. Cloudflare's Free plan stops a Worker at 50 of them per request (paid: 1,000), and
// work handed to waitUntil() counts toward the same request. A db.batch() counts as one, however many statements it holds
// (https://developers.cloudflare.com/d1/platform/limits/). CONTRIBUTING.md has the budget the tests hold requests to.
//
//   const { countD1, startWorker } = require("./testlib/query-count");
//   const db = countD1(await createD1());            // the same database, counting
//   const worker = await startWorker();              // the real src/worker.js as a new isolate starts it: nothing remembered
//   const r = await worker.send(env, "https://shop.example.com/api/orders", { body: {…}, headers: {…} });
//   r.status, r.body                                 // the answer
//   r.trips                                          // queries as Cloudflare counts them: what the budget is on
//   r.statements                                     // every statement, each one in a batch too (for information)
//   r.log                                            // "trip number: statement", in order, for finding what to trim
//
// The router, the handler and everything it left to waitUntil() are all counted before send() answers.
const path = require("path");
const { pathToFileURL } = require("url");
const { registerHooks } = require("module");

const ROOT = path.join(__dirname, "..");

function countD1(d1) {
  const seen = { statements: 0, trips: 0, log: [] };
  const note = (sql) => { seen.statements++; seen.log.push(seen.trips + ": " + String(sql).replace(/\s+/g, " ").trim()); };
  const counted = (st) => ({
    _sql: st._sql, _params: st._params,
    async first(...a) { seen.trips++; note(st._sql); return st.first(...a); },
    async all(...a) { seen.trips++; note(st._sql); return st.all(...a); },
    async run(...a) { seen.trips++; note(st._sql); return st.run(...a); },
  });
  return {
    ...d1,
    prepare(sql) { const st = d1.prepare(sql); return Object.assign(counted(st), { bind: (...params) => counted(st.bind(...params)) }); },
    async batch(stmts) { seen.trips++; for (const s of stmts) note(s._sql); return d1.batch(stmts); },
    counts: seen,
    resetCounts() { seen.statements = 0; seen.trips = 0; seen.log = []; },
  };
}

// Each start loads the Worker's files again (a ?isolate=n on every one), so its module-level caches are empty, as in a
// new isolate: the most a request can cost.
let started = 0, hooked = false;
function hook() {
  if (hooked) return;
  hooked = true;
  registerHooks({
    resolve(specifier, context, next) {
      const r = next(specifier, context);
      const from = /\?isolate=(\d+)$/.exec(context.parentURL || "");
      return from && r.url.startsWith("file:") && !r.url.includes("node_modules") && !r.url.includes("?") ? { ...r, url: r.url + "?isolate=" + from[1] } : r;
    },
  });
}

async function startWorker() {
  hook();
  // The Cache API keeps nothing here, as on a workers.dev address.
  if (!globalThis.caches) globalThis.caches = { default: { async match() { return undefined; }, async put() {}, async delete() { return false; } } };
  const mod = await import(pathToFileURL(path.join(ROOT, "src/worker.js")).href + "?isolate=" + (++started));
  async function send(env, url, { method, body, headers = {} } = {}) {
    env.DB.resetCounts();
    const waits = [];
    const ctx = { waitUntil: (p) => { waits.push(Promise.resolve(p).catch((e) => console.error("waitUntil:", e))); }, passThroughOnException() {} };
    const isText = typeof body === "string";
    const request = new Request(url, { method: method || (body === undefined ? "GET" : "POST"),
      headers: { "CF-Connecting-IP": "203.0.113.9", Origin: new URL(url).origin, ...(body === undefined || isText ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: isText ? body : JSON.stringify(body) }) });
    const res = await mod.handleRequest(request, env, ctx);
    const text = await res.text();
    const answered = env.DB.counts.statements;
    for (let i = 0; i < waits.length; i++) await waits[i];   // one may add another
    let parsed; try { parsed = JSON.parse(text); } catch (e) { parsed = text; }
    const c = env.DB.counts;
    return { status: res.status, body: parsed, headers: res.headers, statements: c.statements, trips: c.trips, answered, log: c.log.slice() };
  }
  return { send, mod };
}

module.exports = { countD1, startWorker };
