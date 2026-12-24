process.env.TZ = "UTC";
const fs = require("fs"), path = require("path"), nodeCrypto = require("crypto");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { realModules } = require("./testlib/real-modules.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock.js");

// The roll-up's subject says what happened: "dispute filed" is a chargeback only. A customer who paid twice, paid a voided
// order or paid more than was owed is a card payment to look at, each in its own words, and it isn't counted again as an
// ordinary payment. Signed Stripe events through the real webhook, then the real roll-up. Invented people only.
const read = (f) => fs.readFileSync(path.join(__dirname, f), "utf8");
const WHSEC = "whsec_example";

(async () => {
  const M = await realModules();
  const H = await M.load("functions/api/stripe-webhook.js"), D = await M.load("functions/api/daily-digest.js"), L = await M.load("functions/_lib/db.js");
  const mail = [];
  globalThis.fetch = async (url, init) => captureMail(url, init, mail) ? MAIL_OK
    : /api\.stripe\.com/.test(String(url)) ? { ok: true, status: 200, json: async () => ({ latest_charge: { balance_transaction: { fee: 0 } }, data: [] }) } : (() => { throw new Error("unexpected call to " + url); })();
  const quiet = async (fn) => { const e = console.error, l = console.log; console.error = console.log = () => {}; try { return await fn(); } finally { console.error = e; console.log = l; } };
  let env, d1, ev = 0;
  const site = async () => {
    d1 = await createD1(); d1._raw.exec(read("schema.sql"));
    d1.q("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t')");
    env = { DB: d1, ...MAIL_ENV, OWNER_EMAIL: "owner@shop.example", EMAIL_FROM: "shop@shop.example", ROOT_DOMAIN: "shop.example", STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_SECRET_KEY: "sk_test_example" };
  };
  const event = async (type, object) => {
    const body = JSON.stringify({ id: "evt_" + (++ev), type, created: Math.floor(Date.now() / 1000), data: { object } }), t = Math.floor(Date.now() / 1000);
    const sig = nodeCrypto.createHmac("sha256", WHSEC).update(t + "." + body).digest("hex"), waits = [];
    const res = await quiet(() => H.onRequestPost({ env, waitUntil: (p) => waits.push(p), request: new Request("https://admin.shop.example/api/stripe-webhook", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body }) }));
    return res.status;
  };
  let n = 0;
  const order = async (price) => {
    const orderId = "CLUB-" + (++n);
    await L.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Lee", contact: "pat@example.com", paymentMethod: "Card", subtotal: price, shippingCost: 0, total: price, shippingMethod: "Pickup", placedAt: "2025-01-01T12:00:00Z" },
      [{ productId: "tee", name: "Tee", type: "standard", size: "M", qty: 1, unitPrice: price, personalized: false, persName: "", personalizationFee: 0, lineTotal: price, taxable: false }], {});
    return orderId;
  };
  let p = 0;
  const pay = (orderId, dollars) => event("checkout.session.completed", { id: "cs_" + (++p), payment_intent: "pi_" + p, payment_status: "paid", amount_total: dollars * 100, metadata: { orderId, orgId: "club" } });
  const dispute = (orderId, type = "charge.dispute.created", status = "warning_needs_response") => event(type, { id: "dp_" + orderId, status, reason: "fraudulent", amount: 4000, payment_intent: "pi_x", metadata: { orderId, orgId: "club" } });
  const rollUp = async (o) => { mail.length = 0; await quiet(() => D.runDailyDigest(env, "scheduled", o)); return mail[0] || { subject: "", body: "", htmlBody: "" }; };
  // What the subject says after its name, without the counts of problems and new orders.
  const says = (m) => m.subject.replace(/^[^—]*— /, "").split(", ").filter(x => !/problem|new order/.test(x)).join(", ");

  console.log("=== One of each ===");
  await site();
  let id = await order(40); await pay(id, 40); await pay(id, 40);
  let m = await rollUp();
  ok("paid twice: said so, not a dispute; the first payment is the one ordinary payment", says(m) === "⚠️ 1 payment on an order already paid, 1 payment" && !/dispute/i.test(m.subject + m.htmlBody + m.body));
  ok("…the table under Needs attention calls it a payment to check, and says why", /Needs attention[\s\S]*Payment to check[\s\S]*The order was already paid in full/.test(m.htmlBody) && /NEEDS ATTENTION\n.*Payment to check/.test(m.body));
  id = await order(40); d1.q("UPDATE orders SET voidedAt = '2025-02-01T00:00:00Z' WHERE orderId = ?", id); await pay(id, 40);
  m = await rollUp();
  ok("paid after it was voided", says(m) === "⚠️ 1 payment on a voided order" && !/dispute/i.test(m.subject + m.body));
  id = await order(40); await pay(id, 55);
  m = await rollUp();
  ok("paid more than was owed", says(m) === "⚠️ 1 payment of more than was owed" && !/dispute/i.test(m.subject + m.body));
  id = await order(40); await pay(id, 25);
  m = await rollUp();
  ok("paid less than was owed: an ordinary payment", says(m) === "1 payment");
  await quiet(() => L.addOwnerNotice(d1, { kind: "dispute", orderId: id, orgId: "club", urgent: true, summary: "DISPUTE FILED — $40.00", detail: "Reason: the order was already paid in full." }));
  m = await rollUp();
  ok("a real dispute is still a dispute, whatever its reason says", says(m) === "⚠️ 1 dispute filed" && !/Payment to check/.test(m.htmlBody));

  console.log("=== Together, and more than one ===");
  await site();
  for (let i = 0; i < 2; i++) { id = await order(40); await pay(id, 40); await pay(id, 40); }
  for (let i = 0; i < 2; i++) { id = await order(30); d1.q("UPDATE orders SET voidedAt = '2025-02-01T00:00:00Z' WHERE orderId = ?", id); await pay(id, 30); }
  for (const s of ["DISPUTE FILED — $40.00", "DISPUTE FILED — $9.00"]) await L.addOwnerNotice(d1, { kind: "dispute", orderId: id, orgId: "club", urgent: true, summary: s, detail: "Reason: fraudulent." });
  await L.addOwnerNotice(d1, { kind: "payment", orderId: id, orgId: "club", urgent: true, summary: "Card payment needs a look — $5.00", detail: "" });
  await L.addOwnerNotice(d1, { kind: "picked_up", orderId: id, orgId: "club", urgent: true, summary: "Picked up", detail: "" });
  await L.addOwnerNotice(d1, { kind: "design", orderId: id, orgId: "club", urgent: true, summary: "Look", detail: "" });
  await L.addOwnerNotice(d1, { kind: "dispute", orderId: id, orgId: "club", urgent: false, summary: "Dispute won — $40.00", detail: "" });
  m = await rollUp();
  ok("each kind has its own count; an old or unknown one is only “to look at”; the shipped email keeps its own words", says(m).startsWith("⚠️ 2 disputes filed, ⚠️ 2 payments on voided orders, ⚠️ 2 payments on orders already paid, ⚠️ 1 card payment to look at, ⚠️ 1 notice to look at, ⚠️ 1 shipped email not sent, 2 payments, 1 dispute update"));
  await site();
  d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('ownerEmailSettings', ?)", JSON.stringify({ rollUp: false }));
  id = await order(40); await pay(id, 40); await pay(id, 40);
  m = await rollUp();
  ok("roll-ups off: the problems email has the same true words", /^Problems to look at — /.test(m.subject) && says(m) === "⚠️ 1 payment on an order already paid" && !/dispute/i.test(m.subject + m.body));
})().catch((e) => { console.error(e); console.log("test639 crashed: false"); process.exit(1); });
