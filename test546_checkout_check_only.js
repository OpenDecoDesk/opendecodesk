// /api/checkout with checkOnly: whether an order is still to be paid, for whoever could pay it and nobody else, without
// opening a card page. A paid or cancelled order's refusal says `done`, so the shop page drops its unpaid notice.
// Real SQL (sql.js) + the real db.js, http.js, checkout.js. Invented shop and orders only.
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { orderTokenFor } = require("./testlib/order-token");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const checkout = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const getCatalogData = async () => ({ subdomainMap: { shop: 'shop', other: 'other' }, orgs: {} });\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/api/checkout.js")) + "\nreturn onRequestPost;")();

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('shop','shop','Shop','t','t',1);`);
  const add = (id, paid, voided) => d1._raw.exec(`INSERT INTO orders (orderId, orgId, customerName, contact, paymentMethod, placedAt, paid, voidedAt) VALUES ('${id}','shop','Pat','pat@example.com','Card','2026-01-01T00:00:00Z',${paid},${voided});
    INSERT INTO order_items (orderId, orgId, type, productId, name, qty, unitPriceCents, lineTotalCents) VALUES ('${id}','shop','shirt','tee','Tee',1,2000,2000);`);
  add("SHOP-1", 0, "NULL"); add("SHOP-2", 1, "NULL"); add("SHOP-3", 0, "'2026-01-02T00:00:00Z'");
  const env = { DB: d1, SIGNING_SECRET: "s".repeat(40), STRIPE_SECRET_KEY: "sk_test_x" };
  let stripe = 0, stripeSession = null;
  global.fetch = async (url, init) => { stripe++; return { ok: true, status: 200, json: async () => stripeSession || ({ id: "cs_1", status: "open", url: "https://checkout.stripe.test/s" }) }; };
  const ask = async (orderId, extra = {}, host = "shop") => {
    const body = { orderId, orgId: host, checkoutToken: await orderTokenFor(env, orderId), checkOnly: true, ...extra };
    const res = await checkout({ env, waitUntil: () => {}, request: { url: "https://" + host + ".example.com/api/checkout", json: async () => body, headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  let r = await ask("SHOP-1");
  ok("an unpaid order: still to pay, and nothing else about it", r.status === 200 && JSON.stringify(r.body) === '{"status":"ok","unpaid":true}');
  r = await ask("SHOP-2");
  ok("a paid one says it's done", r.status === 409 && r.body.done === true && /already paid/.test(r.body.message));
  r = await ask("SHOP-3");
  ok("so does a cancelled one", r.status === 409 && r.body.done === true && /cancelled/.test(r.body.message));
  r = await ask("SHOP-2", { checkoutToken: "nope" });
  ok("without the order's own proof there is no answer about it", r.status === 403 && !("done" in r.body) && !("unpaid" in r.body));
  r = await ask("SHOP-1", {}, "other");
  ok("nor from another shop's address", r.status === 403 && !("unpaid" in r.body));
  ok("asking never opens a card page", stripe === 0 && d1._raw.exec("SELECT count(*) FROM checkout_sessions")[0].values[0][0] === 0);
  r = await ask("SHOP-1", { checkOnly: undefined });
  ok("paying it still does", r.status === 200 && r.body.url === "https://checkout.stripe.test/s" && stripe > 0);
  stripeSession = { id: "cs_1", status: "complete", payment_status: "paid" };
  r = await ask("SHOP-1", { checkOnly: undefined });
  ok("a card page just paid says it's done too", r.status === 409 && r.body.done === true);
})().catch(e => { console.error(e); ok("ran to the end", false); });
