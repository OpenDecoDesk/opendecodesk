const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { JSDOM, ResourceLoader } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");

// Product form, Graphics offered at each location (2026-12): a design ticked at a location its graphic doesn't allow
// (Graphics screen → Locations) is never offered on the shop there (storefront cfgOptionsForLocation_), so the row says
// so and names where the graphic may go. public/admin.js renderProductConfigEditor drawLocWarn_. The real screens in
// jsdom against the real admin API and a real database. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + `\nreturn { createGraphic, createProduct, saveLocation, setProductGraphicImage, listProductGraphicImages };`)();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test';\n" + require("./testlib/roles").adminAs() + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { league: 'league' }, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('league','league','League','t','t',1);`);
  const call = async (body) => { const res = await api({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}), request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  const front = await lib.saveLocation(d1, { name: "Front", sortOrder: 1 });
  const chest = await lib.saveLocation(d1, { name: "Left chest", sortOrder: 2 });
  const back = await lib.saveLocation(d1, { name: "Back", sortOrder: 3 });
  const crest = await lib.createGraphic(d1, "league", { name: "Crest", kind: "embroidery", imageUrl: "img/crest.png", allowedLocations: ["loc" + front] });
  const star = await lib.createGraphic(d1, "league", { name: "Star", kind: "embroidery", imageUrl: "img/star.png" });
  const wing = await lib.createGraphic(d1, "league", { name: "Wing", kind: "embroidery", imageUrl: "img/wing.png", allowedLocations: ["loc" + chest, "loc" + back] });
  await lib.createProduct(d1, "league", { productId: "polo", type: "shirt", name: "League polo", pricingMode: "flat", flatPrice: 25, visible: true, configurable: true,
    garmentColors: ["Navy"], reorderQr: "none", locations: [{ key: "loc" + chest, label: "Left chest", locationId: chest, graphicIds: [crest, star, wing] }] });

  const html = storefrontPage(), adminJs = read("public/admin.js");
  class L extends ResourceLoader { fetch(url, o){ if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return super.fetch(url, o); } }
  const dom = new JSDOM(html, { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win){ win.CSS = win.CSS || { escape: (v) => String(v) }; autoConfirm(win, () => true); win.fetch = async (url, init) => {
      if (String(url).includes("/api/orders")) { const x = await call(JSON.parse(init.body)); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
      return { ok: true, status: 200, json: async () => ({ status: "admin" }) }; }; } });
  const w = dom.window, d = w.document;
  await new Promise(res => setTimeout(res, 150));
  await w.loadAdminScript();
  w.eval(`adminKey = "cookie";`);
  const until = async (fn) => { for (let i = 0; i < 400 && !fn(); i++) await new Promise(res => setTimeout(res, 10)); return !!fn(); };
  const text = (el) => (el ? el.textContent : "").replace(/\s+/g, " ").trim();
  const app = d.getElementById("app");
  await w.renderEditProductForm(app, "league", "polo");
  await until(() => d.querySelector("#cfgMockups table"));
  await until(() => d.querySelector(".cfgLoc"));
  const row = () => d.querySelector(".cfgLoc"), warn = () => row().querySelector(".cfgLocWarn");
  ok("a design not allowed at the row's location is named, with where it may go", !warn().hidden && /Not shown on the shop here/.test(text(warn())) && /Crest is only allowed at Front/.test(text(warn())));
  ok("…designs allowed there (or anywhere) aren't named", !/Star|Wing/.test(text(warn())));
  const chk = (gid) => row().querySelector(`.cfgLocGraphic[value="${gid}"]`);
  chk(crest).checked = false; chk(crest).dispatchEvent(new w.Event("change", { bubbles: true }));
  ok("unticking it clears the warning", warn().hidden && text(warn()) === "");
  const pick = row().querySelector(".cfgLocPick"); pick.value = String(front); pick.dispatchEvent(new w.Event("change", { bubbles: true }));
  ok("moving the row to Front names Wing, allowed at Left chest and Back", !warn().hidden && /Wing is only allowed at Left chest, Back/.test(text(warn())) && !/Crest/.test(text(warn())));
  chk(crest).checked = true; chk(crest).dispatchEvent(new w.Event("change", { bubbles: true }));
  ok("…and ticking Crest there adds no warning for it", !/Crest/.test(text(warn())));
  ok("no inline handlers in the warning (the page runs no inline script)", !/\son[a-z]+=/i.test(d.getElementById("cfgLocs").innerHTML));
  console.log(`\n${fail ? "FAIL" : "ALL PASS"} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); console.log("test525 crashed: false"); process.exit(1); });
