// The key that proves a request to the program's own services (the file store, desktop/files.js, and
// the mail sender, desktop/mailer.js) came from the Worker.
//
// Miniflare answers a service binding written as a Node function through a small web server of its own
// on 127.0.0.1, on a port it picks. Anything else running on this computer — another program, or another
// person signed in to a shared shop computer — could find that port and send it requests: read, replace
// or delete receipts, designs and pictures, or send email from the owner's mailbox, with no sign-in. So
// each start of the program makes a new random key (`newBindingKey`), kept only in memory: never saved
// in desktop.json, never logged, never in a backup. The Worker's wrapped bindings (r2-files-binding.mjs,
// mailer-binding.mjs) add it to every request, from their own environments — the "files" and "mailer"
// workers' — so it isn't among the app Worker's own bindings either. `guard` answers 403 to any request
// without it, before the file store or the mail sender sees it.

const crypto = require("crypto");

const BINDING_KEY_HEADER = "X-Desktop-Binding-Key";

const newBindingKey = () => crypto.randomBytes(32).toString("hex");

// Compared as hashes, so the comparison takes the same time whatever was sent (timingSafeEqual needs
// two buffers of one length).
const digest_ = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest();
function keyMatches(sent, key) {
  if (typeof key !== "string" || key.length < 32 || typeof sent !== "string" || !sent) return false;
  return crypto.timingSafeEqual(digest_(sent), digest_(key));
}

// handler(request) → Response, answered only when the request carries the key.
function guard(key, handler) {
  if (typeof key !== "string" || key.length < 32) throw new Error("A binding key is needed.");
  return (request) => keyMatches(request.headers.get(BINDING_KEY_HEADER), key)
    ? handler(request)
    : new Response("Forbidden", { status: 403 });
}

module.exports = { BINDING_KEY_HEADER, newBindingKey, keyMatches, guard };
