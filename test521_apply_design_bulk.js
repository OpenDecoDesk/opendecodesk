const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { JSDOM, ResourceLoader } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");

// Products → Apply a design (2026-12): tick products on a shop's Products list, then put one design on all of them —
// a printed transfer or an embroidered graphic (pictures) at a location, or an embroidery design at a placement.
// Added to what each has, or in place of that kind. functions/api/orders.js applyDesignToProducts checks each product
// the way its own form does (checkFixedTransfers_ / checkMockupGraphics_ / setProductDesigns), so one that can't take
// it is skipped with the reason. public/admin.js prodPickWire_ / showApplyDesign_. Real db.js / orders.js on sql.js;
// the admin window in jsdom. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js")), hostSrc = strip(read("functions/_lib/hostConfig.js")), httpSrc = strip(read("functions/_lib/http.js"));
const lib = new Function(dbSrc + `\nreturn { createGraphic, createProduct, saveLocation, saveDesign, setProductDesigns, listProductDesigns, getProductsByOrg, updateFeatures: typeof updateFeatures === "function" ? updateFeatures : null };`)();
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
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Club','t','t',1), ('other','other','Other','t','t',1);`);
  const call = async (body, { role = "admin" } = {}) => { const res = await api({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: (h) => h.toLowerCase() === "x-role" ? role : null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  const prod = async (id) => (await lib.getProductsByOrg(d1, "club", false)).find(p => p.productId === id);

  const front = await lib.saveLocation(d1, { name: "Front", sortOrder: 1 });
  const back = await lib.saveLocation(d1, { name: "Back", sortOrder: 2 });
  const crest = await lib.createGraphic(d1, "club", { name: "Crest", kind: "transfer", inkColors: ["White", "Gold"], imageUrl: "/uploads/crest.png" });
  const fox = await lib.createGraphic(d1, "club", { name: "Fox", kind: "transfer", imageUrl: "/uploads/fox.png" });
  const stitchG = await lib.createGraphic(d1, "club", { name: "Stitched Oar", kind: "embroidery", imageUrl: "/uploads/oar.png" });
  const theirs = await lib.createGraphic(d1, "other", { name: "Theirs", kind: "transfer", imageUrl: "/uploads/theirs.png" });
  await lib.saveDesign(d1, "club", { name: "Club logo" });
  await lib.saveDesign(d1, "club", { name: "Star badge" });
  const did = (name) => Number(d1.q(`SELECT id FROM designs WHERE orgId='club' AND name='${name}'`)[0].id);
  const mk = (productId, name, extra) => lib.createProduct(d1, "club", Object.assign({ productId, type: "shirt", name, pricingMode: "flat", flatPrice: 20, visible: true }, extra));
  await mk("tee", "Tee"); await mk("polo", "Polo"); await mk("hood", "Hoodie"); await mk("cap", "Cap", { type: "cap" });
  d1._raw.exec(`UPDATE products SET fixedTransfersJson='[{"locationId":${back},"graphicId":${fox},"ink":""}]' WHERE productId='polo'`);
  await lib.setProductDesigns(d1, "club", "cap", [{ designId: did("Star badge"), placement: "Front", isMain: true }]);

  console.log("\n=== A printed transfer onto several products ===");
  let r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee", "polo"], kind: "transfer", id: crest, locationId: front, ink: "Gold" });
  ok("applied to both", r.status === 200 && r.body.applied.join() === "tee,polo" && !r.body.skipped.length);
  ok("…the tee prints it at the front in gold", JSON.stringify((await prod("tee")).fixedTransfers) === JSON.stringify([{ locationId: front, graphicId: crest, ink: "Gold" }]));
  ok("…the polo keeps its fox on the back and adds the crest", (await prod("polo")).fixedTransfers.map(f => f.graphicId).join() === [fox, crest].join());
  await new Promise(res => setTimeout(res, 30));   // the audit rows are written after the answer (waitUntil)
  ok("each change is in the audit log as a product update, marked as done in bulk", d1.q("SELECT detail FROM audit_log WHERE action='product.updated'").filter(x => /"bulk":true/.test(x.detail) && /fixedTransfers/.test(x.detail)).length === 2);
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee", "hood"], kind: "transfer", id: crest, locationId: front });
  ok("a product that already has it at that spot is left as it is", r.body.unchanged.join() === "tee" && r.body.applied.join() === "hood");
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["polo"], kind: "transfer", id: crest, locationId: back, replace: true });
  ok("Replace: the polo's printed transfers become just this one", JSON.stringify((await prod("polo")).fixedTransfers) === JSON.stringify([{ locationId: back, graphicId: crest, ink: "" }]));

  console.log("\n=== The form's own rules still apply ===");
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee"], kind: "transfer", id: crest, locationId: back, ink: "Purple" });
  ok("an ink the graphic doesn't offer: skipped with the reason", r.status === 200 && r.body.skipped.length === 1 && /isn't an ink/.test(r.body.skipped[0].why) && (await prod("tee")).fixedTransfers.length === 1);
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee"], kind: "transfer", id: stitchG, locationId: back });
  ok("an embroidery graphic isn't a printed transfer", /is embroidery/.test(r.body.skipped[0].why));
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee"], kind: "transfer", id: theirs, locationId: back });
  ok("another shop's graphic is refused", r.body.skipped.length === 1 && !r.body.applied.length);
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee", "nope"], kind: "transfer", id: fox, locationId: 999 });
  ok("no such location, no such product: both skipped, nothing written", r.body.skipped.length === 2 && (await prod("tee")).fixedTransfers.length === 1);
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: [], kind: "transfer", id: fox, locationId: front });
  ok("no products picked: refused", r.status === 400);
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee"], kind: "sticker", id: fox });
  ok("an unknown kind: refused", r.status === 400);
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee"], kind: "transfer", id: fox, locationId: front }, { role: "worker" });
  ok("a role without Edit on products can't", r.status === 403);

  console.log("\n=== An embroidered graphic (pictures) and an embroidery design ===");
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee", "cap"], kind: "embroideryGraphic", id: stitchG, locationId: front });
  ok("the embroidered graphic goes on both, for their pictures", r.body.applied.length === 2 && JSON.stringify((await prod("cap")).mockupGraphics) === JSON.stringify([{ locationId: front, graphicId: stitchG }]));
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["tee", "cap"], kind: "design", id: did("Club logo"), placement: "Left chest" });
  ok("the embroidery design is added to each", r.status === 200 && r.body.applied.length === 2);
  const capDesigns = await lib.listProductDesigns(d1, "club", "cap"), teeDesigns = await lib.listProductDesigns(d1, "club", "tee");
  ok("…after the cap's own design, which stays the main one", capDesigns.map(x => x.placement + (x.isMain ? "*" : "")).join() === "Front*,Left chest");
  ok("…and as the main design of a product that had none", teeDesigns.length === 1 && teeDesigns[0].isMain && teeDesigns[0].placement === "Left chest");
  r = await call({ action: "applyDesignToProducts", org: "club", productIds: ["cap"], kind: "design", id: did("Club logo"), placement: "Back", replace: true });
  ok("Replace: the cap's designs become just this one, as main", (await lib.listProductDesigns(d1, "club", "cap")).map(x => x.placement + (x.isMain ? "*" : "")).join() === "Back*");

  console.log("\n=== The Products list ===");
  const adminJs = read("public/admin.js");
  const sent = [];
  class L extends ResourceLoader { fetch(url, o){ if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return super.fetch(url, o); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win){ win.CSS = win.CSS || { escape: (v) => String(v) }; autoConfirm(win, () => true); win.fetch = async (url, init) => {
      if (String(url).includes("/api/orders")) { const b = JSON.parse(init.body); sent.push(b); const x = await call(b); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
      return { ok: true, status: 200, json: async () => ({ status: "admin" }) }; }; } });
  const w = dom.window, d = w.document;
  await new Promise(res => setTimeout(res, 150));
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";');
  const until = async (fn) => { for (let i = 0; i < 300 && !fn(); i++) await new Promise(res => setTimeout(res, 10)); return !!fn(); };
  await w.renderProductList(d.getElementById("app"), "club");
  await until(() => d.querySelector("input.prod-pick"));
  const bar = () => d.getElementById("prodBulkBar");
  const pick = (id, on) => { const cb = d.querySelector(`input.prod-pick[data-product="${id}"]`); cb.checked = on; cb.dispatchEvent(new w.Event("change", { bubbles: true })); };
  ok("each product has a Pick box, labelled with its name", d.querySelectorAll("input.prod-pick").length === 4 && d.querySelector('input.prod-pick[data-product="tee"]').getAttribute("aria-label") === "Pick Tee");
  ok("nothing picked: no bar", bar().hidden);
  pick("tee", true); pick("hood", true);
  ok("picking shows the bar with the count", !bar().hidden && /2 products picked/.test(d.getElementById("prodBulkCount").textContent));
  const all = d.querySelector('input.prod-pick-all[data-category="shirt"]');
  ok("…the section's Pick-all box is part-ticked", all.indeterminate && !all.checked);
  all.checked = true; all.dispatchEvent(new w.Event("change", { bubbles: true }));
  ok("Pick all ticks every product in the section", /3 products picked/.test(d.getElementById("prodBulkCount").textContent) && d.querySelector('input.prod-pick[data-product="polo"]').checked);
  all.checked = false; all.dispatchEvent(new w.Event("change", { bubbles: true }));
  pick("tee", true); pick("hood", true);
  d.getElementById("prodApplyDesignBtn").click();
  await until(() => d.querySelector('input[name="adPick"]'));
  const choices = [...d.querySelectorAll('input[name="adPick"]')].map(x => x.value);
  ok("the window offers the shop's graphics and embroidery designs (not another shop's)", choices.includes("transfer:" + crest) && choices.includes("embroideryGraphic:" + stitchG) &&
    choices.includes("design:" + did("Club logo")) && !choices.includes("transfer:" + theirs));
  ok("each graphic shows its picture on a half-light, half-dark background", /linear-gradient/.test(d.querySelector('.ad-choice img').parentElement.getAttribute("style")));
  const apply = d.getElementById("adApply");
  ok("nothing picked: Apply is off", apply.disabled && /Apply to 2 products/.test(apply.textContent));
  const choose = (v) => { const x = d.querySelector(`input[name="adPick"][value="${v}"]`); x.checked = true; x.dispatchEvent(new w.Event("change", { bubbles: true })); };
  choose("transfer:" + fox);
  ok("a printed transfer asks for a location; Apply waits for it", !!d.getElementById("adLoc") && apply.disabled);
  d.getElementById("adLoc").value = String(back); d.getElementById("adLoc").dispatchEvent(new w.Event("change", { bubbles: true }));
  ok("…then Apply is on", !apply.disabled);
  const find = d.getElementById("adFind"); find.value = "oar"; find.dispatchEvent(new w.Event("input", { bubbles: true }));
  ok("the find box narrows the designs by name", [...d.querySelectorAll(".ad-choice")].filter(l => !l.hidden).map(l => l.dataset.name).join() === "stitched oar");
  find.value = ""; find.dispatchEvent(new w.Event("input", { bubbles: true }));
  apply.click();
  await until(() => !d.querySelector(".admin-modal"));
  const call1 = sent.find(b => b.action === "applyDesignToProducts");
  ok("Apply sends the picked products, the design and where", !!call1 && call1.productIds.join() === "tee,hood" && call1.kind === "transfer" && call1.id === fox && call1.locationId === back && call1.replace === false);
  ok("…the products have it and the window closed", (await prod("tee")).fixedTransfers.some(f => f.graphicId === fox && f.locationId === back) &&
    (await prod("hood")).fixedTransfers.some(f => f.graphicId === fox) && !d.querySelector(".admin-modal"));
  await until(() => d.querySelector('input.prod-pick[data-product="tee"]'));
  ok("the picks stay after the list is redrawn", d.querySelector('input.prod-pick[data-product="tee"]').checked && !bar().hidden);
  // A product that can't take it (deleted since the list was drawn) is listed with the reason, and the window stays open.
  d1._raw.exec("DELETE FROM products WHERE productId='hood'");
  d.getElementById("prodApplyDesignBtn").click();
  await until(() => d.querySelector('input[name="adPick"]'));
  choose("transfer:" + crest);
  d.getElementById("adLoc").value = String(back); d.getElementById("adLoc").dispatchEvent(new w.Event("change", { bubbles: true }));
  d.getElementById("adInk").value = "White";
  d.getElementById("adApply").click();
  await until(() => /Skipped/.test((d.getElementById("adMsg") || {}).textContent || ""));
  const msg = (d.getElementById("adMsg") || {}).textContent || "";
  ok("what was done and what was skipped, with the reason; the window stays open", /Crest applied to 1 product/.test(msg) && /Skipped 1/.test(msg) && /Hoodie — That product wasn't found/.test(msg) &&
    d.getElementById("adApply").hidden && d.getElementById("adCancel").textContent === "Done");
  d.getElementById("adCancel").click();
  await until(() => !d.querySelector(".admin-modal"));
  ok("Done closes it without asking", !d.querySelector(".admin-modal"));
  d.getElementById("prodPickClear").click();
  ok("Clear unticks everything and hides the bar", bar().hidden && !d.querySelector("input.prod-pick:checked"));
  ok("no inline handlers on the list (the page runs no inline script)", !/\son[a-z]+=/i.test(d.getElementById("adminPanel").innerHTML));

  console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); console.log("test521 crashed:", false); process.exit(1); });
