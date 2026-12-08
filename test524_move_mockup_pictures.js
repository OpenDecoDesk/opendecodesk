const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { JSDOM, ResourceLoader } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");

// Product form, Mockups (2026-12): pictures saved under a location the product no longer uses (its location was changed
// from Front to Left chest) are offered to move to one it does use — "N pictures are saved under Front… Move them to
// [Left chest] Move pictures". Each keeps its graphic, color and picture; a cell that already has a picture keeps its
// own; nothing is written until Save. public/admin.js drawMockups. The real screens in jsdom against the real admin API
// and a real database. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + `\nreturn { createGraphic, createProduct, saveLocation, setProductGraphicImage, listProductGraphicImages };`)();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test';\n" + require("./testlib/roles").adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { league: 'league' }, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };

globalThis.__role = "admin";
(async () => {
  const roles = require("./testlib/roles");
  // Review 2026-12-08: the move is its own Edit-level action, so Back office (Edit on products, no delete) can save it.
  ok("Back office may move pictures but not delete them", roles.may("staff", "moveProductGraphicImages") && !roles.may("staff", "deleteProductGraphicImage"));
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('league','league','League','t','t',1);`);
  const call = async (body) => { const res = await api({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}), request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  const front = await lib.saveLocation(d1, { name: "Front", sortOrder: 1 });
  const chest = await lib.saveLocation(d1, { name: "Left chest", sortOrder: 2 });
  const crest = await lib.createGraphic(d1, "league", { name: "Crest", kind: "embroidery", imageUrl: "img/crest.png" });
  const star = await lib.createGraphic(d1, "league", { name: "Star", kind: "embroidery", imageUrl: "img/star.png" });
  const ribbon = await lib.createGraphic(d1, "league", { name: "Ribbon", kind: "embroidery", imageUrl: "img/ribbon.png" });   // not offered at Left chest
  // Offered at Left chest now; its pictures were made when it was offered at Front.
  await lib.createProduct(d1, "league", { productId: "polo", type: "shirt", name: "League polo", pricingMode: "flat", flatPrice: 25, visible: true, configurable: true,
    garmentColors: ["Navy", "Black"], reorderQr: "none", locations: [{ key: "loc" + chest, label: "Left chest", locationId: chest, graphicIds: [crest, star] }] });
  const pic = (locationId, graphicId, garmentColor, imageUrl) => lib.setProductGraphicImage(d1, { orgId: "league", productId: "polo", locationId, graphicId, garmentColor, imageUrl, placement: { xPct: 30, yPct: 20, wPct: 25 } });
  await pic(front, crest, "Navy", "img/front-crest-navy.png");
  await pic(front, crest, "Black", "img/front-crest-black.png");
  await pic(front, star, "Navy", "img/front-star-navy.png");
  await pic(front, ribbon, "Navy", "img/front-ribbon-navy.png");
  await pic(chest, star, "Navy", "img/chest-star-navy.png");   // already made at Left chest: kept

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
  const note = () => d.querySelector(".cfgMockMove");
  ok("pictures under a location the product doesn't use are named, with where to move them", !!note() && /4 pictures are saved under Front, which this product doesn't use now/.test(text(note())) &&
    [...note().querySelectorAll(".cfgMockMoveTo option")].map(o => o.textContent).join() === "Left chest");
  const cellImg = (gid, color) => { const b = d.querySelector(`.cfgMockBtn[data-gid="${gid}"][data-color="${color}"]`); const img = b && b.parentElement.querySelector("img"); return img ? img.getAttribute("src") : ""; };
  ok("…the Left chest cells are empty but the one already made there", !cellImg(crest, "Navy") && !cellImg(crest, "Black") && /chest-star-navy/.test(cellImg(star, "Navy")));
  const toasts = []; w.eval(`showToast = (m) => window.__toasts.push(String(m));`); w.__toasts = toasts;
  d.querySelector(".cfgMockMoveBtn").click();
  ok("…a picture whose graphic Left chest doesn't offer stays under Front, and the note says why", toasts.some(m => /1 left under Front: Left chest doesn't offer its graphic/.test(m)));
  ok("Move pictures fills the Left chest cells from the Front ones", /front-crest-navy/.test(cellImg(crest, "Navy")) && /front-crest-black/.test(cellImg(crest, "Black")));
  ok("…a cell that already had its own picture keeps it, and the note says two are left", /chest-star-navy/.test(cellImg(star, "Navy")) && /2 pictures are saved under Front/.test(text(note())));
  const rows = async () => (await lib.listProductGraphicImages(d1, "league", "polo")).map(m => `${m.locationId === front ? "F" : "C"}:${m.graphicId === crest ? "crest" : m.graphicId === star ? "star" : "ribbon"}:${m.garmentColor}`).sort().join(",");
  ok("nothing is written until Save", (await rows()) === "C:star:Navy,F:crest:Black,F:crest:Navy,F:ribbon:Navy,F:star:Navy");
  globalThis.__role = "staff";   // saved by Back office
  await w.submitProductForm("league", true);
  ok("Save moves them: the pictures are under Left chest, with their placement", (await rows()) === "C:crest:Black,C:crest:Navy,C:star:Navy,F:ribbon:Navy,F:star:Navy" &&
    (await lib.listProductGraphicImages(d1, "league", "polo")).some(m => m.locationId === chest && m.graphicId === crest && m.garmentColor === "Navy" && m.imageUrl === "img/front-crest-navy.png" && m.placement.wPct === 25));
  ok("no inline handlers in the note (the page runs no inline script)", !/\son[a-z]+=/i.test(d.getElementById("cfgMockups").innerHTML));
  console.log(`\n${fail ? "FAIL" : "ALL PASS"} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); console.log("test524 crashed: false"); process.exit(1); });
