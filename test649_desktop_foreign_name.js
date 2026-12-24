// The desktop program answers its own window only. A web page can reach this computer under a name of its own (DNS that
// points at 127.0.0.1) and set any header it likes, so the real program is asked here under a foreign name, with every
// header its engine or a proxy reads an address from. Only the page's own files, which hold nothing of the shop's, are
// served that way; nothing that asks the program for data or an action gets an answer.
process.env.TZ = "UTC";
const fs = require("fs"), net = require("net"), os = require("os"), path = require("path");
const { ok } = require("./testlib/check");
const { startServer } = require("./desktop/server.js");

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odd-foreign-"));
  const s = await startServer({ dataDir: dir, port: 0, onOutput: () => {} });
  try {
    const own = "localhost:" + s.port, foreign = "pages.example.net:" + s.port;
    // Sent byte by byte: fetch() doesn't let a caller set Host.
    const ask = (first, headers, body = "") => new Promise((done) => {
      let got = "";
      const c = net.connect(s.port, "127.0.0.1", () => c.write([first, ...headers, ...(body ? ["Content-Type: application/json", "Content-Length: " + Buffer.byteLength(body)] : []), "Connection: close"].join("\r\n") + "\r\n\r\n" + body));
      // The program keeps the line open for a few seconds after it has answered: hang up once the answer is whole.
      c.on("data", (d) => { got += d; const cut = got.indexOf("\r\n\r\n"), long = /\r\ncontent-length: *(\d+)/i.exec(got.slice(0, cut));
        if (cut > 0 && (long ? got.length - cut - 4 >= Number(long[1]) : /\r\n0\r\n\r\n$/.test(got))) c.destroy(); }); c.on("error", () => done({ status: 0, body: "" }));
      const timer = setTimeout(() => c.destroy(), 10000);
      c.on("close", () => { clearTimeout(timer); done({ status: Number((/^HTTP\/1\.\d (\d+)/.exec(got) || [])[1]) || 0, body: got.split("\r\n\r\n").slice(1).join("\r\n\r\n") }); });
    });
    const API = "/api/admin-session", LOGIN = JSON.stringify({ action: "status" }), at = (p, v = "1.1") => `GET ${p} HTTP/${v}`;
    const said = `MF-Original-URL: http://${own}${API}`;

    let r = await ask(at(API), ["Host: " + own]);
    const answer = r.body;
    ok("under its own name the program answers", r.status > 0 && r.status !== 404 && /status/.test(answer));
    r = await ask(at(API), ["Host: 127.0.0.1:" + s.port]);
    ok("…and by its number", r.status > 0 && r.status !== 404 && /status/.test(r.body));

    const tries = {
      "a foreign name": [at(API), ["Host: " + foreign]],
      "…with a header that says the address was localhost": [at(API), ["Host: " + foreign, said]],
      "…with that header, asked of another page": [at("/"), ["Host: " + foreign, said]],
      "…and a header that picks which part answers": [at(API), ["Host: " + foreign, said, "MF-Route-Override: app"]],
      "…with a proxy's headers": [at(API), ["Host: " + foreign, "X-Forwarded-Host: " + own, "X-Original-URL: " + API, "Forwarded: host=" + own]],
      "…with the whole address on the first line": [at(`http://${own}${API}`), ["Host: " + foreign]],
      "…two names, the foreign one first": [at(API), ["Host: " + foreign, "Host: " + own]],
      "…two names, the foreign one last": [at(API), ["Host: " + own, "Host: " + foreign]],
      "a name that only starts like its own": [at(API), ["Host: localhost.example.net:" + s.port, said]],
      "a name that only ends like its own": [at(API), ["Host: x-localhost:" + s.port, said]],
      "an empty name": [at(API), ["Host:", said]],
      "the scheduled job": [at("/cdn-cgi/handler/scheduled"), ["Host: " + foreign, `MF-Original-URL: http://${own}/cdn-cgi/handler/scheduled`]],
    };
    for (const [what, [first, headers]] of Object.entries(tries)) {
      r = await ask(first, headers);
      ok(`${what}: refused (${r.status})`, r.status >= 400 && r.body !== answer);
    }
    for (const p of ["/api/admin-session", "/api/orders", "/api/upload-image"]) {
      r = await ask(`POST ${p} HTTP/1.1`, ["Host: " + foreign, `MF-Original-URL: http://${own}${p}`, "Origin: http://" + own], LOGIN);
      ok(`posting to ${p} under a foreign name: refused (${r.status})`, r.status >= 400 && r.status !== 401 && !/"status":"ok"/.test(r.body));
    }
    r = await ask(at(API), ["Host: " + own]);
    ok("the program still answers its own window afterwards", r.body === answer);
  } finally {
    await s.stop(); fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit();
})().catch(e => { console.error(e); process.exit(1); });
