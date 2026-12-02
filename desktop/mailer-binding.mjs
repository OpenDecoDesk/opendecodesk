// The Worker's MAILER binding in the desktop program: a fetch() that sends each request on to the
// program's mail sender (env.SEND, a Miniflare service binding answered by Mailer#handle in
// desktop/mailer.js) with this start's binding key (env.BINDING_KEY, desktop/binding-key.js), which
// the sender asks for. Wired by desktop/server.js as a Miniflare "wrapped binding" of the "mailer"
// worker: this module's default export is called with that worker's environment, so the key is not
// among the app Worker's own bindings.

const KEY_HEADER = "X-Desktop-Binding-Key";

class MailerBinding {
  #send; #key;
  constructor(send, key) { this.#send = send; this.#key = key; }
  async fetch(input, init) {
    const req = new Request(input, init);
    const headers = new Headers(req.headers);
    if (this.#key) headers.set(KEY_HEADER, this.#key);
    return this.#send.fetch(new Request(req, { headers }));
  }
}

export default function (env) {
  return new MailerBinding(env.SEND, env.BINDING_KEY);
}
