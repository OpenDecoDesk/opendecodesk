// What the server tells a customer: a link given as a supporting picture reaches the shop as text, an order sent again is
// told whether the shop can email, and the download page only says to reply to an email a shop can have sent.
// The real API files on the real db.js (sql.js). Invented shops, people and addresses only.
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { shopOrigin } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const src = (...f) => f.map(x => strip(read("functions/" + x))).join("\n");
const base = src("_lib/hostConfig.js", "_lib/http.js", "_lib/db.js", "_lib/email.js", "_lib/digital.js");
const LIMIT = "\nconst rateLimited = async () => ({ blocked: false }), rateLimitResponse = () => null;\n";
const lib = new Function(base + "\nreturn { createProduct, addProductFile, downloadLink, listDownloadGrants, settleOrderBalance };")();
const download = new Function(base + LIMIT + src("api/download.js") + "\nreturn onRequestGet;")();
const orders = new Function(base + LIMIT + src("_lib/catalogValidation.js", "_lib/quoteToken.js") +
  "\nconst verifyTurnstile = async () => ({ ok: true }), getCatalogData = async () => ({ subdomainMap: { acme: 'acme' }, orgs: {} });\n" +
  "const requireAdmin = async () => null, adminActor = () => 'test', invalidateCatalogVersionCache = () => {}, ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({});\n" +
  src("api/orders.js") + "\nreturn onRequestPost;")();
const verify = new Function("notices", base + "\n" + src("_lib/verifyLinks.js", "api/verify.js").replace("sendDesignVerificationResponseNotification(env, {", "notices.push({") + "\nreturn onRequestPost;");
global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('acme','acme','Acme Tees','t','t',1);`);
  await lib.createProduct(d1, "acme", { productId: "rose", type: "other", name: "Rose design", pricingMode: "flat", flatPrice: 12, visible: true, digital: true });
  await lib.addProductFile(d1, "acme", "rose", { fileKey: "digital/acme/rose/" + "a".repeat(32) + ".dst", fileName: "rose.dst", fileExt: "dst", bytes: 12 });
  const noMail = { DB: d1, DESIGNS: { get: async () => null }, SIGNING_SECRET: "a-test-signing-secret-of-good-length" };
  const mail = { ...noMail, EMAIL: { send: async () => ({}) } };

  const place = async (env, orderId) => { const res = await orders({ env, waitUntil: (p) => Promise.resolve(p).catch(() => {}), request: { url: shopOrigin("acme") + "/api/orders", headers: { get: () => null },
    json: async () => ({ orderId, orgId: "acme", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Venmo", items: [{ productId: "rose", qty: 1 }] }) } }); return JSON.parse(await res.text()); };
  await place(noMail, "A-1");

  console.log("=== A link as a supporting picture ===");
  const notices = [], respond = verify(notices);
  const own = "https://img.example.com/verify/abc1.png", out = "https://pictures.example.net/my logo.png";
  const answer = async (token, body) => {
    d1._raw.exec(`INSERT INTO design_verifications (token, orgId, orderId, customerEmail, customerName, message, imagesJson, status, sentAt) VALUES ('${token}','acme','A-1','pat@example.com','Pat Example','Hello','[]','pending','${new Date().toISOString()}')`);
    const res = await respond({ env: { DB: d1, R2_PUBLIC_BASE: "https://img.example.com" }, request: { json: async () => ({ token, ...body }) } });
    return { status: res.status, row: d1.q("SELECT customerNote n, customerImagesJson i FROM design_verifications WHERE token = ?", token)[0], notice: notices[notices.length - 1] };
  };
  let a = await answer("t1", { action: "revision", note: "Make it bigger.", imageUrls: [own, out] });
  ok("the uploaded picture is a picture; the link is text at the end of the note", a.status === 200 && a.row.i === JSON.stringify([own]) && a.row.n === "Make it bigger.\nLink: " + out);
  ok("…and the shop's notice has the same", a.notice.note === a.row.n && a.notice.imageUrls.join() === own);
  a = await answer("t2", { action: "revision", note: "Smaller.", imageUrls: [own, 7, " "] });
  ok("only uploads: the note is as typed", a.row.n === "Smaller." && a.row.i === JSON.stringify([own]));
  a = await answer("t3", { action: "revision", note: "x".repeat(3000), imageUrls: ["https://a.example.net/" + "y".repeat(900)] });
  ok("a long note doesn't push the link out, and both have a limit", a.row.n.startsWith("x".repeat(2000) + "\nLink: https://a.example.net/") && a.row.n.length === 2000 + "\nLink: ".length + 500);

  console.log("\n=== The same order sent again ===");
  let one = await place(noMail, "D-1"), two = await place(noMail, "D-1");
  ok("a shop that can't email: both answers say so", one.emailOn === false && two.duplicate === true && two.emailOn === false);
  one = await place(mail, "D-2"); two = await place(mail, "D-2");
  ok("a shop that can: both say so", one.emailOn === true && two.duplicate === true && two.emailOn === true);

  console.log("\n=== The download page ===");
  const link = await lib.downloadLink(noMail, "D-1", "acme");
  const get = async (env, url) => (await download({ env, request: { url, method: "GET", headers: { get: () => null } } })).text();
  const REPLY = /reply to your order email|emailed to you/i;
  let t = await get(noMail, link);
  ok("not paid, no email: keep the link", /Keep this link: it works once Acme Tees records your payment/.test(t) && !REPLY.test(t));
  ok("not paid, with email: it's emailed", /emailed to you then/.test(await get(mail, link)));
  d1._raw.exec("UPDATE orders SET paid = 1");
  t = await get(noMail, link);
  ok("the list, no email: contact the shop with the order number", /If a link runs out, contact the shop with your order number and Acme Tees can send a new one/.test(t) && !REPLY.test(t));
  ok("the list, with email: reply to it", /If a link runs out, reply to your order email and Acme Tees/.test(await get(mail, link)));
  d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('business', '{"supportEmail":"help@acme.example.com"}')`);
  ok("with a support address, that", /If a link runs out, email help@acme\.example\.com with your order number/.test(await get(noMail, link)));
  const file = link + "&f=" + (await lib.listDownloadGrants(d1, "D-1"))[0].id;
  t = await get(noMail, file);
  ok("a missing file", /This file is missing/.test(t) && /Email help@acme\.example\.com with your order number and Acme Tees will sort it out/.test(t));
  d1._raw.exec("UPDATE download_grants SET maxDownloads = 1, downloads = 1");
  ok("downloads used up", /All downloads used/.test(t = await get(noMail, file)) && /Email help@acme/.test(t) && !REPLY.test(t));
  d1._raw.exec("UPDATE orders SET voidedAt = '2026-01-01' WHERE orderId = 'D-1'");
  ok("a cancelled order", /was cancelled/.test(t = await get(noMail, link)) && /For help, email help@acme/.test(t) && /For help, reply to your order email/.test(await get(mail, link)));
  ok("a wrong link names no email", !/reply|email/i.test((await get(noMail, link.replace(/t=.{4}/, "t=0000"))).replace(/<style>[\s\S]*<\/style>/, "")));
  d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('features', '{"digital":false}')`);
  ok("downloads switched off", /aren't available right now/.test(t = await get(noMail, link)) && /Email help@acme/.test(t));
})().catch(e => { console.error(e); ok("ran to the end", false); });
