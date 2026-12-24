// Miniflare runs a small web server of its own on 127.0.0.1, beside the one the program's window uses. It answers
// the Worker's service bindings there (the file store, the mail sender: binding-key.js), and also has addresses meant
// for developers. The program needs none of those, so the server is made to answer the service bindings only, which
// ask for a key of their own.
//
// Miniflare has no setting for this, so http.createServer is wrapped while it starts, and put back after. If a later
// Miniflare no longer makes its server that way, the program refuses to start rather than run unguarded.
const http = require("http");
const childProcess = require("child_process");
const { BINDING_KEY_HEADER, keyMatches } = require("./binding-key.js");

const SERVICE_HEADER = "mf-custom-fetch-service", NODE_SERVICE_HEADER = "mf-custom-node-service";

// `key`: this start's binding key (binding-key.js). A request without it is refused here, before Miniflare sees it.
function answerServicesOnly(server, key) {
  const emit = server.emit;
  server.emit = function (event, req, res) {
    if (event === "request" || event === "checkContinue" || event === "checkExpectation") {
      const h = (req && req.headers) || {};
      if (h[SERVICE_HEADER] && h[NODE_SERVICE_HEADER] === undefined && keyMatches(h[BINDING_KEY_HEADER.toLowerCase()], key)) return emit.apply(this, arguments);
      // The Worker asks for /core/error when it failed on something unforeseen: a plain answer, not a page of source code.
      const failed = String(req.url || "").split("?")[0] === "/core/error" && !h["mf-original-url"];
      req.resume();
      res.writeHead(failed ? 500 : 403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(failed ? "Something went wrong. The log (Help → Open the log) says more." : "Forbidden");
      return true;
    }
    if (event === "upgrade" || event === "connect") { if (res && res.destroy) res.destroy(); return true; }   // (req, socket)
    return emit.apply(this, arguments);
  };
  return server;
}

// new Miniflare(options), started and guarded. Throws what Miniflare throws (a port that is taken, say), nothing left running.
// `onChild(child, command)`: told of each program it starts, as it starts (leftover-server.js).
async function startGuarded(Miniflare, options, key, onChild) {
  const createServer = http.createServer, spawn = childProcess.spawn;
  let guarded = 0, mf = null;
  http.createServer = function () { guarded++; return answerServicesOnly(createServer.apply(this, arguments), key); };
  if (onChild) childProcess.spawn = function (command) { const child = spawn.apply(this, arguments); onChild(child, command); return child; };
  try {
    mf = new Miniflare(options);
    await mf.ready;
    if (!guarded) throw new Error("OpenDecoDesk's local server couldn't be closed to other programs on this computer, so it wasn't started.");
    return mf;
  } catch (e) {
    if (mf) { try { await mf.dispose(); } catch (_) { /* it never started */ } }
    throw e;
  } finally { http.createServer = createServer; childProcess.spawn = spawn; }
}

module.exports = { startGuarded, answerServicesOnly };
