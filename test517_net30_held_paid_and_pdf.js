const fs = require("fs");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { createD1 } = require("./testlib/d1-shim.js");

// A storefront order held for Net 30 (migrations/0128) — asked for at checkout, not confirmed yet (review, 2026-12-06):
//   - its invoice PDF said "Balance due" and how to pay, though the order emails say there's nothing to pay yet: now the
//     PDF says Net 30 is to be confirmed and nothing is to be paid yet, and lists no ways to pay;
//   - paid in full while held, it went on saying "awaiting confirmation", and confirming it then put a paid order on
//     Net 30: now paying ends the hold (migrations/0129's trigger, whichever way the payment came), an order already
//     paid while held is cleared by the migration, and a paid order can't be confirmed onto Net 30 (staff or link).
// Real SQL (sql.js), the real migrations, db.js, email.js and orders.js; the PDF read back with pdf.js. Invented data.
process.env.TZ = "UTC";
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const libs = strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/quoteToken.js")) + "\n" + strip(read("functions/_lib/boxSize.js")) + "\n";
const A = new Function(libs +
  "const requireAdmin = async () => null; const adminActor = () => 'owner@example.test'; " + require("./testlib/roles").adminAs() + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyTurnstile = async () => ({ ok: true }); const invalidateCatalogVersionCache = () => {};\n" +
  "const getCatalogData = async () => ({ subdomainMap: {}, orgs: {}, features: {} });\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/_lib/pdf.js")) + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/digital.js")) + "\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\n" +
  "return { ordersApi, insertOrder, getOrderById, addOrderPayment, orderPdf, buildOrderReceivedEmail, confirmNet30Hold, setLocaleSettings };")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };
let pdfjs = null;
const pdfText = async (bytes) => {
  if (!pdfjs) pdfjs = await import("./node_modules/pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) out.push((await (await doc.getPage(n)).getTextContent()).items.map(i => i.str).join(" "));
  return out.join("\n").replace(/\s+/g, " ");
};
const migrations = fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort();
const newDb = async (before) => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of migrations) if (!before || f < before) d1.execFile(read("migrations/" + f));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Example Club','t','t',1)");
  d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('business', ?)", JSON.stringify({ name: "Example Embroidery", venmo: "example-shop", mailingAddress: "1 Example St, Springfield" }));
  d1.q("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('enabledPayments', ?)", JSON.stringify({ check: true, venmo: true }));
  return d1;
};
const PLACED = "2026-11-20T17:00:00.000Z";
const held = async (d1, orderId, extra = {}) => {
  await A.insertOrder(d1, { orderId, orgId: "acme", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Net 30", placedAt: PLACED },
    [{ productId: "", name: "Club Mug", type: "other", size: "", qty: 2, unitPrice: 10 }]);
  d1._raw.run("UPDATE orders SET net30HeldAt = ?, net30ConfirmHash = 'ab', net30ConfirmSentAt = ?, poNumber = 'PO-7' WHERE orderId = ?", [PLACED, PLACED, orderId]);
  for (const [k, v] of Object.entries(extra)) d1._raw.run(`UPDATE orders SET ${k} = ? WHERE orderId = ?`, [v, orderId]);
  return orderId;
};
const holdOf = (d1, id) => d1.q("SELECT net30HeldAt, net30ConfirmHash, net30ConfirmSentAt, net30, paid, paymentMethod, poNumber FROM orders WHERE orderId = ?", id)[0];

(async () => {
  const d1 = await newDb();
  const E = { DB: d1, SIGNING_SECRET: "s".repeat(40) };

  console.log("=== The invoice PDF of a held order ===");
  await held(d1, "H1");
  let order = await A.getOrderById(d1, "H1");
  let text = await pdfText((await A.orderPdf(E, order, { kind: "invoice" })).bytes);
  ok("it says Net 30 is to be confirmed and there's nothing to pay yet, with why", /Net 30 to be confirmed — nothing to pay yet/.test(text) && /we confirm them before we start/.test(text));
  ok("…no \"Balance due\" and no ways to pay", !/Balance due/.test(text) && !/How to pay/.test(text) && !/Venmo/.test(text) && !/Ways to pay/.test(text));
  await A.insertOrder(d1, { orderId: "U1", orgId: "acme", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Venmo", placedAt: PLACED },
    [{ productId: "", name: "Club Mug", type: "other", size: "", qty: 2, unitPrice: 10 }]);
  text = await pdfText((await A.orderPdf(E, await A.getOrderById(d1, "U1"), { kind: "invoice" })).bytes);
  ok("(an ordinary unpaid order's invoice still shows the balance due and how to pay)", /Balance due/.test(text) && /How to pay/.test(text) && !/to be confirmed/.test(text));
  const msg = await A.buildOrderReceivedEmail(E, order);
  ok("the order-received email calls the attachment a copy of the order, not an invoice to pay", /A copy of your order is attached as a PDF/.test(msg.html) && !/Your invoice is attached/.test(msg.html));
  const att = (msg.attachments || [])[0];
  ok("…and the PDF it attaches lists nothing to pay", att && !/Balance due/.test(await pdfText(Buffer.from(att.contentBase64, "base64"))));

  console.log("\n=== Paid while held ===");
  await A.addOrderPayment(d1, "H1", 20, "Paid at the counter", "", { method: "cash" });
  let h = holdOf(d1, "H1");
  ok("paid in full: no longer held, any link gone, \"Net 30\" no longer the payment method; the PO typed stays",
    h.paid === 1 && h.net30HeldAt === null && h.net30ConfirmHash === "" && h.net30ConfirmSentAt === null && h.paymentMethod === "" && h.poNumber === "PO-7" && h.net30 === 0);
  order = await A.getOrderById(d1, "H1");
  ok("…read back: not waiting for confirmation", !order.net30HeldAt);
  await held(d1, "H2");
  await A.addOrderPayment(d1, "H2", 5, "A deposit", "", { method: "cash" });
  ok("a part payment leaves it held (Net 30 may still be confirmed for the rest)", !!holdOf(d1, "H2").net30HeldAt && holdOf(d1, "H2").paid === 0);

  console.log("\n=== Confirming a paid order onto Net 30 ===");
  const call = async (body) => {
    const res = await A.ordersApi({ env: E, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => ({ key: "x", org: "acme", ...body }), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  let r = await call({ action: "confirmNet30Hold", orderId: "H1" });
  ok("staff can't confirm it: it isn't held any more", r.status === 409 && holdOf(d1, "H1").net30 === 0);
  // A database before migrations/0129: the payment didn't end the hold.
  const old = await newDb("0129");
  const Eo = { DB: old, SIGNING_SECRET: "s".repeat(40) };
  await held(old, "P1"); await held(old, "P2");
  await A.addOrderPayment(old, "P1", 20, "Paid", "", { method: "cash" });
  ok("(before 0129: paid, and still held)", holdOf(old, "P1").paid === 1 && !!holdOf(old, "P1").net30HeldAt);
  const res = await A.ordersApi({ env: Eo, waitUntil: () => {}, request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => ({ key: "x", org: "acme", action: "confirmNet30Hold", orderId: "P1" }), headers: { get: () => null } } });
  const body = JSON.parse(await res.text());
  ok("staff confirming a paid, still-held order: refused, \"already paid in full\", not put on Net 30", res.status === 409 && /already paid in full/.test(body.message) && holdOf(old, "P1").net30 === 0);
  ok("…nor by the customer's link (the confirm itself refuses a paid order)", (await A.confirmNet30Hold(old, "P1", { hash: "ab" })).already === true && holdOf(old, "P1").net30 === 0);
  ok("…while an unpaid held order still confirms", (await A.confirmNet30Hold(old, "P2", { hash: "ab" })).ok === true && holdOf(old, "P2").net30 === 1);
  old.execFile(read("migrations/0129_paid_ends_net30_hold.sql"));
  ok("migrations/0129 clears the hold of an order already paid while held", holdOf(old, "P1").net30HeldAt === null && holdOf(old, "P1").paymentMethod === "");
  await held(old, "P3");
  old._raw.run("UPDATE orders SET paid = 1, paidAt = ? WHERE orderId = 'P3'", [PLACED]);
  ok("…and from then on any write that marks it paid ends the hold", holdOf(old, "P3").net30HeldAt === null);

  console.log("\n=== A new install, made from schema.sql (review, 2026-12-08) ===");
  {
    const trig = (db) => db.q("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_orders_paid_ends_net30_hold'").length === 1;
    const fresh = await createD1();
    fresh._raw.exec(read("schema.sql"));
    ok("schema.sql makes the trigger too", trig(fresh));
    fresh._raw.exec("DROP TRIGGER trg_orders_paid_ends_net30_hold");
    fresh._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Example Club','t','t',1)");
    await held(fresh, "S1");
    fresh._raw.run("UPDATE orders SET paid = 1 WHERE orderId = 'S1'");
    fresh.execFile(read("migrations/0133_net30_hold_trigger_again.sql"));
    ok("an install made from the old schema.sql gets it from 0133, and an order paid while held meanwhile is let go", trig(fresh) && holdOf(fresh, "S1").net30HeldAt === null);
    await held(fresh, "S2");
    fresh._raw.run("UPDATE orders SET paid = 1 WHERE orderId = 'S2'");
    ok("…and from then on paying ends the hold", holdOf(fresh, "S2").net30HeldAt === null && holdOf(fresh, "S2").paymentMethod === "");
    fresh.execFile(read("migrations/0133_net30_hold_trigger_again.sql"));
    ok("0133 on a database that has the trigger changes nothing", trig(fresh));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error(e); console.log("test517 ran to the end without crashing: false"); process.exitCode = 1; });
