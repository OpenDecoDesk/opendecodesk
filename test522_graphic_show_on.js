const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");

// A graphic's picture background on the shop page's design filter (migrations/0130, 2026-12): "light" or "dark" when
// the owner picks one for a picture the page gets wrong, "" to let the page work it out. functions/api/orders.js
// saveGraphic checks and saves it (only when sent, so a caller that doesn't know it can't clear it); db.js
// parseGraphic_ reads it, and the shop's configurable-product graphics carry it. public/admin.js showGraphicFormModal_
// has the menu. Real db.js / orders.js on sql.js; the admin form in jsdom. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js")), hostSrc = strip(read("functions/_lib/hostConfig.js")), httpSrc = strip(read("functions/_lib/http.js"));
const lib = new Function(dbSrc + `\nreturn { createGraphic, getGraphic, listGraphics, createProduct, getProductsByOrg };`)();
const api = new Function(hostSrc + "\n" + httpSrc + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  read("functions/_lib/permissions.js").replace(/export (async function|function|const)/g, "$1") + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const r = (request.headers.get('x-role') || 'admin'); return roleAllows(DEFAULT_ROLES[r] || null, need === 'staff' ? '*' : need) ? null : new Response(JSON.stringify({ status: 'error', code: 'forbidden' }), { status: 403 }); };\n" +
  "const adminActor = () => 'test'; const adminUser = () => null;\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Club','t','t',1);`);
  const call = async (body, { role = "admin" } = {}) => { const res = await api({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: (h) => h.toLowerCase() === "x-role" ? role : null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  const g = async (id) => lib.getGraphic(d1, id);

  console.log("\n=== The column ===");
  ok("a new graphic has none (the page works it out)", (await g(await lib.createGraphic(d1, "club", { name: "Plain", kind: "transfer" }))).showOn === "");
  let threw = false; try { d1._raw.exec("UPDATE graphics SET showOn='blue'"); } catch (e) { threw = true; }
  ok("the database takes only light, dark or nothing", threw);
  ok("schema.sql has it, as the migration adds it", /showOn\s+TEXT NOT NULL DEFAULT '' CHECK \(showOn IN \('', 'light', 'dark'\)\)/.test(read("schema.sql")));

  console.log("\n=== Saving it ===");
  let r = await call({ action: "saveGraphic", org: "club", graphic: { name: "Ghost Star", kind: "transfer", imageUrl: "/uploads/star.png", showOn: "dark" } });
  const id = r.body.id;
  ok("a new graphic saved with Dark keeps it", r.status === 200 && (await g(id)).showOn === "dark");
  r = await call({ action: "saveGraphic", org: "club", graphic: { id, name: "Ghost Star", kind: "transfer", imageUrl: "/uploads/star.png" } });
  ok("a save that doesn't send it leaves it as it was", r.status === 200 && (await g(id)).showOn === "dark");
  r = await call({ action: "saveGraphic", org: "club", graphic: { id, name: "Ghost Star", kind: "transfer", showOn: "light" } });
  ok("Light", (await g(id)).showOn === "light");
  r = await call({ action: "saveGraphic", org: "club", graphic: { id, name: "Ghost Star", kind: "transfer", showOn: "" } });
  ok("Auto clears it", (await g(id)).showOn === "");
  r = await call({ action: "saveGraphic", org: "club", graphic: { id, name: "Ghost Star", kind: "transfer", showOn: "light" } });
  r = await call({ action: "saveGraphic", org: "club", graphic: { id, name: "Ghost Star", kind: "transfer", showOn: null } });
  ok("…so does null", r.status === 200 && (await g(id)).showOn === "");
  for (const bad of ["blue", 1, true, ["dark"]]) {
    r = await call({ action: "saveGraphic", org: "club", graphic: { id, name: "Ghost Star", kind: "transfer", showOn: bad } });
    ok("refused: " + JSON.stringify(bad), r.status === 400 && /Auto, Light or Dark/.test(r.body.message));
  }
  ok("listGraphics carries it", (await lib.listGraphics(d1, "club")).find(x => x.id === id).showOn === "");
  d1._raw.exec(`UPDATE graphics SET showOn='dark' WHERE id=${id}`);
  ok("…and reads a stored value", (await lib.listGraphics(d1, "club")).find(x => x.id === id).showOn === "dark");

  console.log("\n=== The admin form ===");
  {
    const src = read("public/admin.js");
    ok("the graphic form has the menu: Auto, Light, Dark", /id="gfShowOn"/.test(src) && /\["", "Auto \(worked out from the picture\)"\], \["light", "Light"\], \["dark", "Dark"\]/.test(src));
    ok("…and saves its value", /showOn: ov\.querySelector\("#gfShowOn"\)\.value/.test(src));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
