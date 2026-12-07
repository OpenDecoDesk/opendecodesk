const fs = require("fs");
const { JSDOM, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { shopOrigin } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");

// The shop page's filter bar (public/storefront.js sfSetup_ / sfDraw_, 2026-12): type, availability, size, color, brand,
// decoration and design. Starts folded. Design pictures sit on a background they show up on (sfContrast_).
//   functions/_lib/db.js attachBlankFacets_ — a plain product's colors (its linked blank colors) and its blanks' brands.
//   functions/_lib/db.js attachDecorations_ + functions/api/catalog.js — each decoration names its design: "g<id>" a
//     graphic, with its picture; "d<id>" an embroidery design, with none.
//   public/storefront.js — the bar replaces the "jump to category" row (a shop under 4 products keeps the row); the
//     filters combine; "In stock" means in the picked size when a size is picked; one-size items stay through a size
//     pick; designs are ticked with checkboxes, several at once (any of them); a design picture opens the standard
//     picture viewer, whose caption carries the same checkbox; chips, Clear all, the empty message; the bar folds away
//     but its status line stays; picks last for the visit. The catalog answer is the REAL catalog.js on the REAL db.js
//     on sql.js; the page's products are a stub only where a case needs stock the test db doesn't hold. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
global.fetch = async (url) => { throw new Error("unexpected fetch " + url); };
const L = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  strip(read("functions/_lib/catalogCache.js")) + "\n" + strip(read("functions/api/catalog.js")) +
  "\nreturn { catalogGet: onRequestGet, createProduct, createGraphic, createTransfer, publishShop, _resetCatalogCacheState };")();

const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 300) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const text = (el) => String(el ? el.textContent : "").replace(/\s+/g, " ").trim();

(async () => {
  const store = new Map();
  global.caches = { default: {
    async match(key) { const hit = store.get(typeof key === "string" ? key : key.url); return hit ? hit.clone() : undefined; },
    async put(key, response) { store.set(typeof key === "string" ? key : key.url, response); },
  } };
  L._resetCatalogCacheState();
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`DELETE FROM locations; INSERT INTO locations (id, name, createdAt, updatedAt) VALUES (1, 'Front', 't', 't');
    INSERT INTO orgs (orgId, subdomain, name, accent, createdAt, updatedAt, ready) VALUES ('club', 'club', 'Example Club', '#123456', 't', 't', 1);
    INSERT INTO designs (orgId, name, createdAt, updatedAt) VALUES ('club', 'Oar Logo', 't', 't');`);
  const designId = d1.q("SELECT id FROM designs WHERE orgId='club'")[0].id;
  const sheet = await L.createTransfer(d1, { name: "Sheet" });
  const gCrest = await L.createGraphic(d1, "club", { name: "Crest", kind: "transfer", transferId: sheet, tier: "small", inkColors: ["White"], decoration: "dtf",
    imageUrl: "/uploads/crest.png", thumbUrl: "/uploads/crest-thumb.png" });
  const prod = (productId, extra) => L.createProduct(d1, "club", { productId, type: "shirt", name: "Item " + productId, pricingMode: "flat", flatPrice: 20,
    visible: true, noDesignNeeded: true, reorderQr: "none", ...extra });
  await prod("printed", { name: "Printed Tee" });
  d1._raw.exec(`UPDATE products SET fixedTransfersJson='[{"locationId":1,"graphicId":${gCrest},"ink":"White"}]' WHERE productId='printed'`);
  await prod("stitched", { name: "Stitched Polo", noDesignNeeded: false });
  d1._raw.exec(`INSERT INTO product_designs (orgId, productId, designId, placement, sortOrder, createdAt) VALUES ('club', 'stitched', ${designId}, 'Left chest', 0, 't');`);
  // Blank links: the printed tee is made in two colors of one brand's blank (testing blanks are left out).
  d1._raw.exec(`INSERT INTO blanks (id, name, brand, createdAt, updatedAt) VALUES (70, 'Tee blank', 'Acme Wear', 't', 't'), (71, 'Test blank', 'Testing Co', 't', 't');
    UPDATE blanks SET forTesting = 1 WHERE id = 71;
    INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES
      ('club', 'printed', '', '', 70, 'Navy', ''), ('club', 'stitched', '', '', 71, 'Red', '');`);
  await L.publishShop(d1, "club");
  const res = await L.catalogGet({ request: { url: shopOrigin("club") + "/api/catalog", headers: { get: () => null } }, env: { DB: d1 } });
  const answer = JSON.parse(await res.text());
  const P = (id) => answer.catalog.products.find(p => p.id === id);

  console.log("\n=== The catalog names each decoration's design ===");
  ok("a graphic: its id as \"g<id>\" and its picture", JSON.stringify(P("printed").decorations) === JSON.stringify([{ kind: "Printed (DTF)", name: "Crest", location: "Front",
    type: "dtf", design: "g" + gCrest, imageUrl: "/uploads/crest.png", thumbUrl: "/uploads/crest-thumb.png" }]));
  ok("a plain product's colors and brands come from its blank links", JSON.stringify(P("printed").colors) === '["Navy"]' && JSON.stringify(P("printed").brands) === '["Acme Wear"]');
  ok("…a blank kept for testing adds neither", !P("stitched").colors && !P("stitched").brands);
  ok("an embroidery design: \"d<id>\", no picture", JSON.stringify(P("stitched").decorations) === JSON.stringify([{ kind: "Embroidered", name: "Oar Logo", location: "Left chest",
    type: "embroidery", design: "d" + designId }]));

  // The shop page with a stub product list (stock the test db doesn't hold): 2 shirts, a sweatshirt, a cap, a bag.
  const crest = { kind: "Printed (DTF)", name: "Crest", location: "Front", type: "dtf", design: "g1", imageUrl: "/uploads/crest.png", thumbUrl: "/uploads/crest-thumb.png" };
  const fox = { kind: "Printed (DTF)", name: "<b>Fox</b>", location: "Front", type: "dtf", design: "g2", imageUrl: "/uploads/fox.png", thumbUrl: "/uploads/fox-thumb.png" };
  const oar = { kind: "Embroidered", name: "Oar Logo", location: "Left chest", type: "embroidery", design: "d5" };
  const base = { sub: "", images: [], features: [], personalizationPrice: null };
  const products = [
    { ...base, id: "tee", type: "shirt", name: "Crest Tee", sizePricing: { S: 20, M: 20, L: 20 }, stock: { M: 2 }, decorations: [crest], colors: ["Navy"], brands: ["Acme Wear"] },
    { ...base, id: "polo", type: "shirt", name: "Oar Polo", sizePricing: { S: 30, M: 30, L: 30 }, decorations: [oar], colors: ["Heather Grey"], brands: ["Bolt"] },
    { ...base, id: "hood", type: "sweatshirt", name: "Fox Hoodie", sizePricing: { M: 40, L: 40, XL: 42 }, blankStock: { "": { L: 3 } }, decorations: [fox], colors: ["navy"], brands: ["Acme Wear"] },
    { ...base, id: "cap", type: "cap", name: "Crest Cap", flatPrice: 22, stock: { "": 1 }, decorations: [crest], colors: ["Black"] },
    { ...base, id: "tote", type: "bag", name: "Plain Tote", flatPrice: 15 },
  ];
  const categories = [{ key: "shirt", label: "Shirts" }, { key: "sweatshirt", label: "Sweatshirts" }, { key: "cap", label: "Caps" }, { key: "bag", label: "Bags" }];
  const shopAnswer = (list) => ({ ...answer, catalog: { ...answer.catalog, products: list, categories: categories.filter(c => list.some(p => p.type === c.key)) } });

  const open = async (catalogAnswer, session) => {
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load/.test(String(e && e.message))) console.error(e); });
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("club") + "/", pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        win.scrollTo = () => {}; win.alert = () => {};
        if (session) for (const [k, v] of Object.entries(session)) win.sessionStorage.setItem(k, v);
        win.fetch = async (u) => {
          const body = String(u).startsWith("/api/catalog") ? catalogAnswer : {};
          return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
        };
      } });
    const w = dom.window, d = w.document;
    await wait(() => !!d.getElementById("catalogArea"));
    return { w, d };
  };
  const { w, d } = await open(shopAnswer(products));
  const shown = () => [...d.querySelectorAll("#catalogArea .product")].filter(c => !c.hidden).map(c => c.querySelector("[data-pid]").dataset.pid).sort().join(",");
  const pill = (action, v) => [...d.querySelectorAll(`#sfRows [data-action="${action}"]`)].find(b => b.dataset.v === v);
  const status = () => text(d.getElementById("sfStatus"));
  const card = (pid) => d.querySelector(`#catalogArea [data-pid="${pid}"]`).closest(".product");

  console.log("\n=== The bar ===");
  ok("a shop of 5 items gets the filter bar in place of the \"jump to category\" row", !!d.getElementById("shopFilter") && !d.querySelector(".cat-nav"));
  ok("it starts folded: the rows hidden, the status line showing", d.getElementById("sfRows").hidden && d.getElementById("sfToggle").getAttribute("aria-expanded") === "false" &&
    d.getElementById("shopFilter").classList.contains("sf-closed") && status() === "Showing 5 of 5 items");
  d.getElementById("sfToggle").click();
  ok("Filters opens it", !d.getElementById("sfRows").hidden && d.getElementById("sfToggle").getAttribute("aria-expanded") === "true");
  ok("rows for type, availability, size, color, brand, decoration and design", ["sfLt", "sfLa", "sfLs", "sfLc", "sfLb", "sfLk", "sfLd"].every(id => !!d.getElementById(id)));
  ok("type: All and each category, with counts", text(d.querySelector('[aria-labelledby="sfLt"]')) === "All5Shirts2Sweatshirts1Caps1Bags1");
  ok("size: every size the shop's items come in, in size order", [...d.querySelectorAll('#sfRows [data-action="sf-size"]')].map(b => b.dataset.v).join(",") === "all,S,M,L,XL");
  ok("status: everything shown, nothing picked", status() === "Showing 5 of 5 items" && shown() === "cap,hood,polo,tee,tote");

  console.log("\n=== Type and availability ===");
  pill("sf-type", "shirt").click();
  ok("Shirts: the two shirts; the other sections hidden", shown() === "polo,tee" && d.getElementById("cat-cap").hidden && !d.getElementById("cat-shirt").hidden);
  ok("…the pill is pressed, a chip names it, and the availability counts follow", pill("sf-type", "shirt").getAttribute("aria-pressed") === "true" &&
    /Shirts×/.test(status().replace(/\s/g, "")) && text(pill("sf-avail", "stock")) === "In stock1");
  pill("sf-type", "all").click(); pill("sf-avail", "stock").click();
  ok("In stock: finished pieces (tee, cap) and blanks ready to decorate (hoodie)", shown() === "cap,hood,tee");
  pill("sf-avail", "mto").click();
  ok("Made to order: the rest", shown() === "polo,tote");

  console.log("\n=== Size makes \"in stock\" mean in that size ===");
  pill("sf-avail", "stock").click(); pill("sf-size", "L").click();
  ok("Size L + In stock: the hoodie (L on hand) and the cap (one size); not the tee (only M on hand)", shown() === "cap,hood");
  ok("…the hoodie says so", text(card("hood").querySelector(".sf-note")) === "In stock in L");
  ok("…and its own size menu is set to L", d.getElementById("size-hood").value === "L");
  pill("sf-avail", "mto").click();
  ok("Size L + Made to order: the tee and polo in L, and the one-size tote", shown() === "polo,tee,tote");
  ok("…the tee says which sizes are on hand", text(card("tee").querySelector(".sf-note")) === "Made to order in L · in stock in M");
  pill("sf-avail", "all").click(); pill("sf-size", "XL").click();
  ok("Size XL: only items that come in it, plus one-size items", shown() === "cap,hood,tote");
  pill("sf-size", "all").click();
  ok("Size All: the notes go", shown() === "cap,hood,polo,tee,tote" && !d.querySelector(".sf-note"));

  console.log("\n=== Designs: pictures with checkboxes, several at once ===");
  const tiles = [...d.querySelectorAll("#sfRows .sf-design")];
  ok("a tile per design on the shop's items, by name", tiles.map(t => text(t.querySelector("label"))).join("|") === "<b>Fox</b>|Crest|Oar Logo");
  ok("…the name is escaped", !d.querySelector("#sfRows .sf-design b") && /&lt;b&gt;Fox/.test(d.getElementById("sfRows").innerHTML));
  ok("a graphic shows its small picture, linked to the full one for the picture viewer",
    tiles[1].querySelector("a.zoom-link").getAttribute("href") === "/uploads/crest.png" && tiles[1].querySelector("img").getAttribute("src") === "/uploads/crest-thumb.png");
  ok("a design with no picture gets a lettered tile", !tiles[2].querySelector("a") && text(tiles[2].querySelector(".sf-noimg")) === "OL");
  d.querySelector('#sfRows input[data-sf-design="g1"]').click();
  ok("ticking Crest: the items with it", shown() === "cap,tee" && d.querySelector('#sfRows input[data-sf-design="g1"]').checked);
  d.querySelector('#sfRows input[data-sf-design="g2"]').click();
  ok("…and Fox too: items with either", shown() === "cap,hood,tee");
  pill("sf-type", "shirt").click();
  ok("…combined with a type", shown() === "tee");
  pill("sf-type", "bag").click();
  ok("nothing matches: the message with its Clear button", shown() === "" && !d.getElementById("sfEmpty").hidden);
  d.querySelector('#sfEmpty [data-action="sf-clear"]').click();
  ok("Clear all filters: everything back, no chips", shown() === "cap,hood,polo,tee,tote" && d.getElementById("sfEmpty").hidden && !d.querySelector(".sf-chip"));

  console.log("\n=== Chips ===");
  pill("sf-size", "M").click(); d.querySelector('#sfRows input[data-sf-design="d5"]').click();
  ok("a chip per pick", [...d.querySelectorAll(".sf-chip")].map(c => text(c).replace("×", "").trim()).join("|") === "Size M|Oar Logo");
  d.querySelector('.sf-chip [data-v="size"]').click();
  ok("removing a chip drops that pick only", shown() === "polo" && d.querySelectorAll(".sf-chip").length === 1);
  d.querySelector('[data-action="sf-clear"]').click();

  console.log("\n=== Color, brand and decoration ===");
  ok("color: each color once, whatever its case, by name", text(d.querySelector('[aria-labelledby="sfLc"]')) === "All5Black1Heather Grey1Navy2");
  pill("sf-color", "navy").click();
  ok("Navy: the tee and the hoodie (\"navy\" is the same color)", shown() === "hood,tee" && /Navy×/.test(status().replace(/\s/g, "")));
  ok("brand: each blank brand, with counts that follow the color pick", text(d.querySelector('[aria-labelledby="sfLb"]')) === "All2Acme Wear2Bolt0");
  pill("sf-color", "all").click(); pill("sf-brand", "bolt").click();
  ok("Brand Bolt: the polo", shown() === "polo");
  pill("sf-brand", "all").click();
  ok("decoration: the types the shop's items are made with, in the usual order", text(d.querySelector('[aria-labelledby="sfLk"]')) === "All5Embroidered1Printed (DTF)3");
  d.querySelector('#sfRows input[data-sf-design="g1"]').click();
  pill("sf-deco", "embroidery").click();
  ok("Embroidered: the polo; the designs listed are the embroidered ones only", shown() === "polo" &&
    [...d.querySelectorAll("#sfRows .sf-design input")].map(i => i.dataset.sfDesign).join() === "d5");
  ok("…and a ticked printed design is let go (no chip for it)", [...d.querySelectorAll(".sf-chip")].map(c => text(c).replace("×", "").trim()).join("|") === "Embroidered");
  d.querySelector('.sf-chip [data-v="deco"]').click();
  ok("removing the Decoration chip lists every design again, Crest unticked", d.querySelectorAll("#sfRows .sf-design").length === 3 && shown() === "cap,hood,polo,tee,tote" &&
    !d.querySelector('#sfRows input[data-sf-design="g1"]').checked);

  console.log("\n=== A design picture shows up on its background ===");
  {
    const fake = (rgb, alphaShare) => { const px = new Uint8ClampedArray(24 * 24 * 4);
      for (let i = 0; i < px.length; i += 4) { const on = (i / 4) < 576 * alphaShare; px.set(on ? [...rgb, 255] : [0, 0, 0, 0], i); } return px; };
    let next = null;
    w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: next }) });
    const img = (k) => d.querySelector(`#sfRows img[data-sf-contrast="${k}"]`);
    next = fake([255, 255, 255], 0.4);
    w.sfContrast_(img("g1"));
    ok("a white design on a see-through picture goes on dark", img("g1").closest("a").classList.contains("sf-bg-dark") && img("g1").closest("a").dataset.lbBg === "dark");
    next = fake([20, 20, 20], 0.4);
    w.sfContrast_(img("g2"));
    ok("a dark design stays on light", img("g2").closest("a").classList.contains("sf-bg-light"));
    pill("sf-size", "M").click(); pill("sf-size", "all").click();
    ok("…kept through a redraw", img("g1").closest("a").classList.contains("sf-bg-dark"));
    w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData() { throw new Error("tainted"); } });
    w.sfContrast_(img("g2"));
    ok("a design worked out once isn't read again", img("g2").closest("a").classList.contains("sf-bg-light"));
    img("g1").closest("a").click();
    const v = d.querySelector(".lb-overlay");
    ok("the viewer shows it on the same dark background", /43, 48, 56|#2b3038/.test(v.querySelector(".lb-img").style.background));
    v.querySelector(".lb-close").click();
  }

  console.log("\n=== The picture viewer ===");
  d.querySelector('#sfRows a.zoom-link[data-sf-design="g1"]').click();
  const lb = d.querySelector(".lb-overlay");
  ok("clicking a design picture opens the standard viewer, walking only the design pictures", !!lb && text(lb.querySelector(".lb-count")) === "2 / 2");
  const box = lb.querySelector('.lb-extra input[data-sf-design="g1"]');
  ok("…with the same checkbox in its caption", !!box && !box.checked && /Show items with this design/.test(text(lb.querySelector(".lb-extra"))));
  box.click();
  ok("ticking it there picks the design in the bar", shown() === "cap,tee" && d.querySelector('#sfRows input[data-sf-design="g1"]').checked);
  lb.querySelector(".lb-prev").click();
  ok("…the next picture's box shows that design's state", !lb.querySelector('.lb-extra input[data-sf-design="g2"]').checked);
  lb.querySelector(".lb-close").click();
  ok("a product's own pictures open the viewer without the box", (() => { const v = w.openImageViewer_([Object.assign(d.createElement("a"), { href: "/uploads/x.png" })], 0); const none = !v.ov.querySelector(".lb-extra input"); v.close(); return none; })());

  console.log("\n=== Folding the bar away ===");
  d.getElementById("sfToggle").click();
  ok("the rows hide; the status line, its chips and count stay", d.getElementById("sfRows").hidden && d.getElementById("sfToggle").getAttribute("aria-expanded") === "false" &&
    status().startsWith("Showing 2 of 5 items") && !!d.querySelector(".sf-chip"));

  console.log("\n=== Picks last for the visit ===");
  const saved = w.sessionStorage.getItem("sf:club");
  ok("kept for this shop", JSON.parse(saved).designs.join() === "g1" && JSON.parse(saved).open === false);
  {
    const again = await open(shopAnswer(products), { "sf:club": saved });
    const s2 = [...again.d.querySelectorAll("#catalogArea .product")].filter(c => !c.hidden).length;
    ok("reopening the page: same picks, still folded", s2 === 2 && again.d.getElementById("sfRows").hidden);
    const stale = await open(shopAnswer(products), { "sf:club": JSON.stringify({ type: "nope", size: "9XL", designs: ["g99"], avail: "x" }) });
    ok("picks that no longer exist are dropped", [...stale.d.querySelectorAll("#catalogArea .product")].filter(c => !c.hidden).length === 5);
  }

  {
    const fresh = await open(shopAnswer(products));
    fresh.w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData() { throw new Error("tainted"); } });
    const im = fresh.d.querySelector('#sfRows img[data-sf-contrast="g2"]');
    fresh.w.sfContrast_(im);
    ok("a picture that can't be read (another site's) gets the half-light, half-dark background", im.closest("a").classList.contains("sf-bg-split"));
  }

  console.log("\n=== Small shops keep the old row ===");
  {
    const small = await open(shopAnswer(products.slice(1, 4)));
    ok("under 4 items: no filter bar, the jump row as before", !small.d.getElementById("shopFilter") && !!small.d.querySelector(".cat-nav"));
  }
  {
    const same = products.map(p => ({ ...p, type: "shirt", sizePricing: { M: 20 }, flatPrice: undefined, decorations: [crest], stock: null, blankStock: null, colors: ["Navy"], brands: undefined }));
    const flat = await open(shopAnswer(same));
    ok("nothing to choose between (one type, size, color, design, all made to order): no bar", !flat.d.getElementById("shopFilter"));
  }

  console.log("\n=== Page rules ===");
  ok("no inline handlers in the bar (the page runs no inline script)", !/\son[a-z]+=/i.test(d.getElementById("shopFilter").outerHTML));
  process.exit(0);
})().catch(e => { console.error(e); console.log("test520 crashed:", false); process.exit(1); });
