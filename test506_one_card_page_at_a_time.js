const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// Two requests for one order's card page at the same moment (db.js createCheckoutSession): one makes it, the other
// waits and gets the same page, so there are never two open pages to pay. Real db.js on real SQL; Stripe is a
// stand-in that is slow to answer. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(strip(read("functions/_lib/db.js")) + "\nreturn { createCheckoutSession, getCheckoutSession };")();
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const pages = [];
let failNext = false;
global.fetch = async (url, init) => {
  const m = /checkout\/sessions\/?([^/]*)/.exec(String(url));
  await pause(60);
  if (init && init.method === "POST" && !m[1]) {
    if (failNext) { failNext = false; throw new Error("Stripe is down (test)"); }
    const body = new URLSearchParams(init.body);
    const page = { id: "cs_" + (pages.length + 1), url: "https://checkout.stripe.test/" + (pages.length + 1), status: "open",
      amount_total: Number(body.get("line_items[0][price_data][unit_amount]")), success_url: body.get("success_url") };
    pages.push(page);
    return { json: async () => page };
  }
  return { json: async () => pages.find(p => p.id === m[1]) };
};

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  d1._raw.exec("PRAGMA foreign_keys = OFF");
  const env = { DB: d1, STRIPE_SECRET_KEY: "sk_test_example" };
  const ask = (orderId = "WEB-1") => L.createCheckoutSession(env, { orderId, orgId: "acme", amountCents: 2000, successUrl: "https://acme.example.test/?ok=1", cancelUrl: "https://acme.example.test/" });
  const locks = () => d1.q("SELECT count(*) n FROM rate_limits WHERE key LIKE 'lock:checkout:%'")[0].n;

  const [a, b, c] = await Promise.all([ask(), ask(), ask()]);
  ok("three requests at once make one page", pages.length === 1);
  ok("…and all three get it", a.url === pages[0].url && b.url === pages[0].url && c.url === pages[0].url);
  ok("the lock is given back", locks() === 0);
  const [x, y] = await Promise.all([ask("WEB-2"), ask("WEB-3")]);
  ok("two different orders don't wait on each other's page", pages.length === 3 && x.url !== y.url);
  failNext = true;
  const real = console.error; console.error = () => {};
  const f = await ask("WEB-4");
  console.error = real;
  ok("a request that fails gives the lock back", f.error === "stripe" && locks() === 0);
  ok("…so the next one makes the page", !!(await ask("WEB-4")).url);
  d1.q("INSERT INTO rate_limits (key, count, expiresAt) VALUES ('lock:checkout:WEB-5', 1, 1)");
  ok("a lock left by a request that died lapses", !!(await ask("WEB-5")).url);
})().catch(e => { console.error(e); console.log("test506 ran to the end without crashing: false"); process.exitCode = 1; });
