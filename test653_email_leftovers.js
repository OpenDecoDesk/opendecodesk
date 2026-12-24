process.env.TZ = "UTC";
const { budgetShop } = require("./testlib/budget-shop.js");
const check = require("./testlib/check");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got)); };

// Emails, the smaller things: a pay-on-delivery customer isn't told the work waits for the money; every campaign theme's
// button can be read; the downloads email goes out once when two requests ask at the same moment; a business name with a
// comma is a name, not two addresses; and a gift card's number isn't copied to the receipts inbox. Invented data only.
const lum = (h) => { const n = parseInt(h.slice(1), 16), f = (v) => { v /= 255; return v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92; }; return 0.2126 * f(n >> 16) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255); };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db, mail, env } = S;
  const E = await import("./functions/_lib/email.js");

  console.log("=== Order received ===");
  const base = { orderId: "P1", orgId: "club", customerName: "Pat Example", contact: "pat@example.test", placedAt: new Date().toISOString(), paymentMethod: "Check" };
  const make = async (id, extra = {}) => { await db.insertOrder(d1, { ...base, orderId: id, ...extra }, [{ productId: "", name: "Example shirt", type: "shirt", size: "L", qty: 1, unitPrice: 20 }]); return db.getOrderById(d1, id); };
  const both = (m) => [m.html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "), m.text];
  let m = both(await E.buildOrderReceivedEmail(env, await make("P1")));
  ok("the usual order: we start once it's paid, in both parts of the email", m.every(t => /will start on it once it's paid\./.test(t)), m);
  await make("P2"); d1._raw.exec("UPDATE orders SET payOnDelivery = 1 WHERE orderId = 'P2'");
  const pod = await db.getOrderById(d1, "P2"); m = both(await E.buildOrderReceivedEmail(env, pod));
  ok("pay on delivery: we start on it, and they pay when it comes", pod.payOnDelivery && m.every(t => /will start on it\. You pay when (it's delivered|you pick it up)\./.test(t) && !/once it's paid/.test(t)), m);
  m = both(await E.buildOrderReceivedEmail(env, { ...pod, pickup: true })); ok("…picked up: when they pick it up", m.every(t => /You pay when you pick it up\./.test(t)), m);
  m = both(await E.buildOrderReceivedEmail(env, { ...(await db.getOrderById(d1, "P1")), net30HeldAt: "2026-01-01T00:00:00Z" })); ok("Net 30 waiting for its confirmation: not told that work waits for payment", m.every(t => /we received your order\./.test(t) && !/once it's paid/.test(t)), m);
  const rush = { rushRequested: true, rushPayBy: "2030-01-05", dueDate: "2030-01-10" };
  m = both(await E.buildOrderReceivedEmail(env, { ...pod, ...rush })); ok("…a rush one isn't told to pay by a date to keep it", m.every(t => !/must receive full payment/.test(t)));
  m = both(await E.buildOrderReceivedEmail(env, { ...(await db.getOrderById(d1, "P1")), ...rush })); ok("…any other rush order still is", m.every(t => /must receive full payment/.test(t)));
  d1._raw.exec("UPDATE orders SET payOnDelivery = 0 WHERE orderId = 'P2'"); await db.addOrderPayment(d1, "P2", 100, "", "", { method: "check" });
  m = both(await E.buildOrderReceivedEmail(env, await db.getOrderById(d1, "P2"))); ok("paid already: thanks for the payment", m.every(t => /your order and your payment\./.test(t) && !/will start/.test(t)), m);

  console.log("\n=== Campaign themes ===");
  const R = await import("./public/campaign-render.js"), render = globalThis.OddCampaignRender || R;
  const themes = render.THEMES; ok("the themes are readable here", themes && Object.keys(themes).length >= 10);
  for (const [k, t] of Object.entries(themes || {})) if (contrast(t.accent, t.accentText) < 4.5 || contrast(t.bg, t.fg) < 4.5) ok(`${k}: its button and banner can be read (4.5:1)`, false, [contrast(t.accent, t.accentText), contrast(t.bg, t.fg)]);
  ok("every theme's button and banner text is at least 4.5:1", Object.values(themes || {}).every(t => contrast(t.accent, t.accentText) >= 4.5 && contrast(t.bg, t.fg) >= 4.5));

  console.log("\n=== The sender's name, with Resend ===");
  const D = globalThis.fetch, sent = []; let refuse = false;
  globalThis.fetch = async (u, init) => { if (String(u).startsWith("https://api.resend.com/")) { if (refuse) return { ok: false, status: 500, json: async () => ({ message: "busy" }), text: async () => "{}" }; sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ id: "re_x" }), text: async () => "{}" }; } return D(u, init); };
  const renv = { ...env, CF_EMAIL_API_TOKEN: "", CF_ACCOUNT_ID: "", RESEND_API_KEY: "re_example", EMAIL_FROM: "orders@example.com", EMAIL_BCC: "receipts@example.com" };
  const from = async (name) => { await db.setBusinessProfile(d1, { name, email: "shop@example.com" }); if (db.clearBusinessCache) db.clearBusinessCache(); sent.length = 0; await E.sendOrderReceivedEmail(renv, await db.getOrderById(d1, "P1")); return sent[0] && sent[0].from; };
  let f = await from("Smith, Jones & Co."); ok("a comma: the name is in quotes", f === '"Smith, Jones & Co." <orders@example.com>', f);
  f = await from("Example Embroidery"); ok("a plain name: as it was", f === "Example Embroidery <orders@example.com>", f);
  f = await from('Bad "Name" <x@y.test>\\'); ok("quotes, brackets and a backslash can't break out of it", f === '"Bad Name x@y.test" <orders@example.com>', f);
  ok("an ordinary email is copied to the receipts inbox", sent[0].bcc && sent[0].bcc[0] === "receipts@example.com", sent[0]);

  console.log("\n=== Gift cards ===");
  sent.length = 0; await E.sendGiftCardEmail(renv, { card: { initial: 25, recipientName: "Sam Example", recipientEmail: "sam@example.test" }, code: "ABCDEFGHJKMNPQRS", business: "Example Embroidery" });
  ok("the card's email has the whole number, and no copy is sent", sent.length === 1 && /ABCD-EFGH-JKMN-PQRS/.test(sent[0].text) && !sent[0].bcc && sent[0].to.join() === "sam@example.test", sent[0]);

  console.log("\n=== The downloads email, asked for twice at once ===");
  const dig = await import("./functions/_lib/digital.js");
  await db.createProduct(d1, "club", { productId: "dl", type: "other", name: "Example design file", pricingMode: "flat", flatPrice: 12, visible: true, digital: true, digitalDelivery: { attach: false } });
  await db.addProductFile(d1, "club", "dl", { fileKey: "digital/dl.pdf", fileName: "design.pdf", fileExt: "pdf", bytes: 100 }).catch(e => console.log(e.message));
  const buy = async (id) => { await db.insertOrder(d1, { ...base, orderId: id }, [{ productId: "dl", name: "Example design file", type: "other", size: "", qty: 1, unitPrice: 12, digital: true }]); await db.addOrderPayment(d1, id, 50, "", "", { method: "check" }); };
  await buy("D1"); sent.length = 0;
  let got = await Promise.all([1, 2, 3, 4].map(() => dig.deliverOrderDownloads(renv, "D1")));
  ok("four at once: one email", sent.length === 1 && got.filter(x => x.status === "emailed").length === 1 && got.filter(x => x.status === "granted").length === 3, [sent.length, got.map(x => x.status)]);
  got = await dig.deliverOrderDownloads(renv, "D1"); ok("again later: none", got.status === "granted" && sent.length === 1);
  got = await dig.deliverOrderDownloads(renv, "D1", { resend: true }); ok("Resend: another one", got.status === "emailed" && sent.length === 2);
  await buy("D2"); refuse = true; const err = console.error; console.error = () => {}; got = await dig.deliverOrderDownloads(renv, "D2"); console.error = err; refuse = false;
  const first = got.status; sent.length = 0; got = await dig.deliverOrderDownloads(renv, "D2");
  ok("an email that couldn't be sent is sent the next time", first === "notEmailed" && got.status === "emailed" && sent.length === 1, [first, got.status]);
  globalThis.fetch = D;
  console.log("\ntest653 finished: true"); process.exit(process.exitCode || 0);
})().catch(e => { console.log("test653 crashed:", false); console.error(e); process.exit(1); });
