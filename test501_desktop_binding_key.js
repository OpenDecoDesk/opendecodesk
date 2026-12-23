// The desktop program's own services — the file store (desktop/files.js: receipts, designs, pictures) and
// the mail sender (desktop/mailer.js: the owner's mailbox) — answer only the Worker. Miniflare answers a
// service binding written as a Node function through a web server of its own on 127.0.0.1, which any
// program on the computer could reach; so each start makes a key (desktop/binding-key.js), the Worker's
// wrapped bindings (r2-files-binding.mjs, mailer-binding.mjs) add it, and anything without it gets 403.
//   A. binding-key.js: the key and the guard.
//   B. The wrapped bindings add the key, and still work.
//   C. The real program, started on a scratch folder: the Worker's buckets and mailbox still work, and a
//      request sent straight to Miniflare's own server, as another program could, is refused.
//   D. The key is kept out of desktop.json, the log and the app Worker's own bindings.
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");
const { BINDING_KEY_HEADER, newBindingKey, keyMatches, guard } = require("./desktop/binding-key.js");
const { FileStore } = require("./desktop/files.js");
const ok = (d, c) => console.log(d + ":", !!c);
const read = (p) => fs.readFileSync(path.join(__dirname, p), "utf8");

// The ports this process listens on (Miniflare's own server is one of them; the Worker's is workerd's).
function listeningPorts() {
  const tries = [
    () => execFileSync("lsof", ["-nP", "-a", "-p", String(process.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" })
      .split("\n").filter(l => l.startsWith("n")).map(l => Number(l.split(":").pop())),
    () => execFileSync("ss", ["-ltnpH"], { encoding: "utf8" }).split("\n").filter(l => l.includes("pid=" + process.pid + ","))
      .map(l => Number((l.trim().split(/\s+/)[3] || "").split(":").pop())),
  ];
  for (const t of tries) {
    try { const ports = t().filter(n => Number.isInteger(n) && n > 0); if (ports.length) return [...new Set(ports)]; } catch (e) { /* not on this system */ }
  }
  return [];
}
// A raw request to 127.0.0.1:port, as any other program on the computer could send.
function raw(port, { method = "GET", pathName = "/", headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathName, headers }, (res) => {
      const chunks = []; res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", () => resolve({ status: 0, body: "" }));
    req.setTimeout(5000, () => { req.destroy(); });
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  console.log("=== A. desktop/binding-key.js ===");
  const key = newBindingKey();
  ok("a new key each time: 32 random bytes", /^[0-9a-f]{64}$/.test(key) && key !== newBindingKey());
  ok("the key matches itself, and nothing else", keyMatches(key, key) && !keyMatches(key.slice(0, 63) + "x", key) && !keyMatches("", key) && !keyMatches(null, key) && !keyMatches(key, ""));
  let seen = 0;
  const handler = guard(key, () => { seen++; return new Response("ok"); });
  const at = (headers) => new Request("http://files/images?key=a.png", { headers });
  ok("without the key: 403, and the service never sees it", (await handler(at({}))).status === 403 && seen === 0);
  ok("with a wrong key: 403", (await handler(at({ [BINDING_KEY_HEADER]: newBindingKey() }))).status === 403 && seen === 0);
  ok("with the key: answered", (await handler(at({ [BINDING_KEY_HEADER]: key }))).status === 200 && seen === 1);
  let threw = null; try { guard("", () => null); } catch (e) { threw = e; }
  ok("a guard can't be made without a key", !!threw);
  ok("the comparison takes the same time whatever is sent (timingSafeEqual)", read("desktop/binding-key.js").includes("crypto.timingSafeEqual("));

  console.log("\n=== B. The wrapped bindings add the key ===");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odd-bindkey-"));
  const store = new FileStore(path.join(root, "files"));
  const guarded = guard(key, (r) => store.handle(r));
  const STORE = { fetch: (url, init) => guarded(new Request(url, init)) };
  const { default: wrapFiles } = await import("./desktop/r2-files-binding.mjs");
  const IMAGES = wrapFiles({ STORE, BUCKET: "images", BINDING_KEY: key });
  await IMAGES.put("uploads/shop/k.png", new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: "image/png" } });
  const back = await IMAGES.get("uploads/shop/k.png");
  ok("a bucket with the key: put, get, head, list and delete all work", back && (await back.arrayBuffer()).byteLength === 3 && (await IMAGES.head("uploads/shop/k.png")).size === 3 &&
    (await IMAGES.list({ prefix: "uploads/" })).objects.length === 1 && (await IMAGES.delete("uploads/shop/k.png"), (await IMAGES.head("uploads/shop/k.png")) === null));
  const keyless = wrapFiles({ STORE, BUCKET: "images" });
  let refused = null; try { await keyless.put("uploads/shop/x.png", new Uint8Array([1])); } catch (e) { refused = e; }
  ok("a bucket without it is refused (403), and nothing is written", refused && /403/.test(refused.message) && !fs.existsSync(path.join(root, "files", "images", "uploads", "shop", "x.png")));
  ok("the key isn't a property of the bucket the Worker holds", !JSON.stringify(Object.entries(IMAGES)).includes(key) && !JSON.stringify(IMAGES.store).includes(key));
  const { default: wrapMailer } = await import("./desktop/mailer-binding.mjs");
  const sent = [];
  const SEND = { fetch: guard(key, async (r) => { sent.push(await r.json()); return Response.json({ ok: true }); }) };
  const MAILER = wrapMailer({ SEND, BINDING_KEY: key });
  const res = await MAILER.fetch("https://mailer.desktop.invalid/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: "c@d.co", subject: "Hi" }) });
  ok("MAILER.fetch, as email.js calls it, reaches the sender with the key", res.status === 200 && sent.length === 1 && sent[0].subject === "Hi");
  ok("…and the key isn't a property of the binding", !JSON.stringify(Object.entries(MAILER)).includes(key));
  ok("without the key, the sender refuses", (await wrapMailer({ SEND }).fetch("https://mailer.desktop.invalid/send", { method: "POST", body: "{}" })).status === 403 && sent.length === 1);
  ok("email.js still calls env.MAILER.fetch (the wrapped binding's one method)", read("functions/_lib/email.js").includes('env.MAILER.fetch("https://mailer.desktop.invalid/send"'));

  console.log("\n=== C. The real program ===");
  const server = require("./desktop/server.js");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  // Email set up (as Global settings → Email saves it), with the mail server stood in for.
  server.resetSignIn(dataDir);
  server.setSmtp(dataDir, { host: "smtp.example.com", port: 587, security: "starttls", from: "shop@example.com" }, "mailbox password");
  const mails = [];
  const logLines = [];
  const before = listeningPorts();
  const s = await server.startServer({ dataDir, log: (m) => logLines.push(String(m)), onOutput: (t) => logLines.push(String(t)),
    mailTransport: { sendMail: async (m) => { mails.push(m); return { response: "250 queued" }; } } });
  try {
    const env = await s.mf.getBindings("app");
    await env.RECEIPTS.put("receipts/2026/r1.pdf", new Uint8Array([37, 80, 68, 70]), { httpMetadata: { contentType: "application/pdf" } });
    const got = await env.RECEIPTS.get("receipts/2026/r1.pdf");
    ok("the Worker's buckets still work (a receipt saved and read back)", got && new Uint8Array(await got.arrayBuffer()).length === 4 &&
      fs.existsSync(path.join(dataDir, "state", "files", "receipts", "receipts", "2026", "r1.pdf")));
    const mres = await env.MAILER.fetch("https://mailer.desktop.invalid/send", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: "customer@example.com", fromName: "Stitch Co", subject: "Your order", text: "Thanks" }) });
    ok("the Worker's MAILER still sends (through the program's mailbox)", mres.status === 200 && (await mres.json()).ok === true && mails.length === 1 && mails[0].subject === "Your order");
    ok("the key isn't among the app Worker's own bindings", !Object.values(env).some(v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v) && !Object.values(JSON.parse(fs.readFileSync(path.join(dataDir, "desktop.json"), "utf8")).secrets || {}).includes(v)) &&
      !("BINDING_KEY" in env));

    // Another program on this computer: find Miniflare's own server and ask it, as Miniflare's
    // own route does, for the file store (worker 1, STORE) and the mail sender (worker 2, SEND).
    const ports = listeningPorts().filter(p => p !== s.port && !before.includes(p));
    ok("Miniflare's own server was found among this program's ports", ports.length > 0);
    const listing = [], sending = [], deleting = [];
    for (const p of ports) {
      listing.push(await raw(p, { pathName: "/images?list=1", headers: { "MF-Custom-Fetch-Service": "1/#STORE", "MF-Original-URL": "http://files/receipts?list=1" } }));
      listing.push(await raw(p, { pathName: "/receipts?key=receipts/2026/r1.pdf", headers: { "MF-Custom-Fetch-Service": "1/#STORE", "MF-Original-URL": "http://files/receipts?key=receipts/2026/r1.pdf" } }));
      deleting.push(await raw(p, { method: "DELETE", pathName: "/receipts?key=receipts/2026/r1.pdf", headers: { "MF-Custom-Fetch-Service": "1/#STORE", "MF-Original-URL": "http://files/receipts?key=receipts/2026/r1.pdf" } }));
      sending.push(await raw(p, { method: "POST", pathName: "/send", body: JSON.stringify({ to: "victim@example.com", subject: "Not from the shop", text: "x" }),
        headers: { "Content-Type": "application/json", "MF-Custom-Fetch-Service": "2/#SEND", "MF-Original-URL": "https://mailer.desktop.invalid/send" } }));
      sending.push(await raw(p, { method: "POST", pathName: "/send", body: JSON.stringify({ to: "victim@example.com", subject: "Not from the shop", text: "x" }),
        headers: { "Content-Type": "application/json", "MF-Custom-Fetch-Service": "2/#SEND", "MF-Original-URL": "https://mailer.desktop.invalid/send", [BINDING_KEY_HEADER]: newBindingKey() } }));
    }
    ok("…asked for the files, it refuses (403) and lists or sends nothing", listing.some(r => r.status === 403) && listing.every(r => r.status !== 200 && !r.body.includes("r1.pdf") && !r.body.includes("%PDF")));
    ok("…asked to delete a receipt, it refuses and the receipt is still there", deleting.some(r => r.status === 403) && deleting.every(r => r.status !== 204) &&
      fs.existsSync(path.join(dataDir, "state", "files", "receipts", "receipts", "2026", "r1.pdf")));
    ok("…asked to send email, with no key or a guessed one, it refuses and nothing is sent", sending.some(r => r.status === 403) && sending.every(r => r.status !== 200) && mails.length === 1);
    // Miniflare's own addresses for developers (loopback-guard.js), asked plainly and through its headers.
    const planted = path.join(root, "planted"), climb = "../".repeat(12) + planted.slice(1), dev = [];
    for (const p of ports) {
      dev.push(await raw(p, { method: "POST", pathName: "/core/store-temp-file?extension=bat&prefix=" + encodeURIComponent(climb), body: "echo planted" }));
      dev.push(await raw(p, { method: "POST", pathName: "/x", body: "echo planted", headers: { "MF-Original-URL": "http://localhost/core/store-temp-file?extension=bat&prefix=" + encodeURIComponent(climb) } }));
      dev.push(await raw(p, { method: "POST", pathName: "/x", body: "echo planted", headers: { "MF-Custom-Node-Service": "x", "MF-Custom-Fetch-Service": "1/#STORE" } }));
      for (const at of ["/browser/launch", "/browser/sessionIds", "/core/dev-registry", "/core/public-url", "/core/do-storage/x"]) dev.push(await raw(p, { pathName: at }));
      const err = await raw(p, { method: "POST", pathName: "/core/error", body: JSON.stringify({ message: "x", stack: "Error: x\n    at f (" + __filename + ":1:1)" }) });
      ok("…asked to explain an error, it says only that something went wrong", err.status === 500 && /Something went wrong/.test(err.body) && !err.body.includes("const fs"));
    }
    ok("…asked for anything meant for developers, it refuses (403), and writes no file", dev.length > 0 && dev.every(r => r.status === 403) && !fs.existsSync(planted));
    const upgrade = await raw(ports[0], { pathName: "/cdn-cgi/mf/reload", headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" } });
    ok("…and it opens no socket", upgrade.status === 0);
    ok("Node's own http is as it was", !/guarded/.test(String(http.createServer)));
    ok("the Worker's bucket still works after all that", !!(await env.RECEIPTS.head("receipts/2026/r1.pdf")));
  } finally {
    await s.stop();
  }

  console.log("\n=== D. The key is kept in memory only ===");
  const saved = fs.readFileSync(path.join(dataDir, "desktop.json"), "utf8");
  const src = read("desktop/server.js");
  ok("desktop.json holds no binding key", !/BINDING_KEY|bindingKey/i.test(saved));
  ok("it is made fresh at each start, not loaded or saved", /const bindingKey = newBindingKey\(\);/.test(src) && !/saveConfig\([^)]*bindingKey/.test(src) && !/log\([^)]*bindingKey/.test(src));
  ok("it goes only to the \"files\" and \"mailer\" workers, never into the app Worker's bindings", (src.match(/BINDING_KEY: bindingKey/g) || []).length === 2 &&
    !/bindings: \{ EDITION[^\n]*bindingKey/.test(src) && !/serviceBindings: \{ MAILER/.test(src));
  ok("both of the program's services answer only through the guard", /STORE: guard\(bindingKey,/.test(src) && /SEND: guard\(bindingKey,/.test(src));
  ok("the log holds no key", !logLines.some(l => /[0-9a-f]{64}/.test(l) && !Object.values(JSON.parse(saved).secrets || {}).some(v => l.includes(v))));
  ok("the program carries the new files", ["binding-key.js", "loopback-guard.js", "recovery.js", "recovery-preload.js", "mailer-binding.mjs", "r2-files-binding.mjs"].every(f => JSON.parse(read("desktop/package.json")).build.files.includes(f)));
  fs.rmSync(root, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
