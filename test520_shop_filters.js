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
    imageUrl: "/uploads/crest.png", thumbUrl: "/uploads/crest-thumb.png", showOn: "dark" });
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
    type: "dtf", design: "g" + gCrest, showOn: "dark", imageUrl: "/uploads/crest.png", thumbUrl: "/uploads/crest-thumb.png" }]));
  ok("…with the background the owner picked for its picture (migrations/0130)", P("printed").decorations[0].showOn === "dark");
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
  const status = () => text(d.getElementById("sfStatus"));
  const card = (pid) => d.querySelector(`#catalogArea [data-pid="${pid}"]`).closest(".product");
  const ddBtn = (f, doc = d) => doc.querySelector(`#sfRows [data-action="sf-open"][data-v="${f}"]`);
  const panel = (f, doc = d) => doc.getElementById("sfPanel-" + f);
  // Opens a dropdown (if it isn't open) and returns its panel.
  const dd = (f, doc = d) => { if (!panel(f, doc)) ddBtn(f, doc).click(); return panel(f, doc); };
  // An option's text in a list: "Navy2" (its name and count).
  const opts = (f, doc = d) => [...dd(f, doc).querySelectorAll(".sf-opt")].filter(l => !l.hidden).map(l => text(l).replace(/\s/g, "")).join("|");
  const tick = (f, k, doc = d) => { const box = [...dd(f, doc).querySelectorAll(f === "avail" ? "input[data-sf-avail]" : "input[data-sf-pick]")].find(i => (f === "avail" ? i.dataset.sfAvail : i.value) === k); box.click(); return box; };
  const chips = () => [...d.querySelectorAll(".sf-chip")].map(c => text(c).replace("×", "").trim()).join("|");
  const clearAll = () => { const c = d.querySelector('#sfStatus [data-action="sf-clear"]'); if (c) c.click(); };

  console.log("\n=== The bar ===");
  ok("a shop of 5 items gets the filter bar in place of the \"jump to category\" row", !!d.getElementById("shopFilter") && !d.querySelector(".cat-nav"));
  ok("it starts folded: the bar hidden, the status line showing", d.getElementById("sfRows").hidden && d.getElementById("sfToggle").getAttribute("aria-expanded") === "false" &&
    d.getElementById("shopFilter").classList.contains("sf-closed") && status() === "Showing 5 of 5 items");
  d.getElementById("sfToggle").click();
  ok("Filters opens it", !d.getElementById("sfRows").hidden && d.getElementById("sfToggle").getAttribute("aria-expanded") === "true");
  ok("one dropdown each for type, availability, size, color, brand, decoration and designs, all closed",
    [...d.querySelectorAll('#sfRows [data-action="sf-open"]')].map(b => b.dataset.v).join() === "type,avail,size,color,brand,deco,design" && !d.querySelector("#sfRows .sf-panel"));
  dd("type");
  ok("opening Type: its checklist, each category with a count, the button marked open", opts("type") === "Shirts2|Sweatshirts1|Caps1|Bags1" &&
    ddBtn("type").getAttribute("aria-expanded") === "true" && panel("type").getAttribute("role") === "dialog");
  ok("…the first box has focus", d.activeElement === panel("type").querySelector("input"));
  dd("size");
  ok("opening another closes the first; sizes in size order (one-size items count in each), in a grid", !panel("type") && opts("size") === "S4|M5|L5|XL3" && !!panel("size").querySelector(".sf-grid"));
  d.querySelector(".product").click();
  ok("a click elsewhere on the page closes it", !panel("size"));
  dd("size"); panel("size").querySelector("input").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  ok("Escape closes it and puts focus back on its button", !panel("size") && d.activeElement === ddBtn("size"));
  dd("size"); panel("size").querySelector('[data-action="sf-close"]').click();
  ok("so does Done", !panel("size") && d.activeElement === ddBtn("size"));
  ok("status: everything shown, nothing picked", status() === "Showing 5 of 5 items" && shown() === "cap,hood,polo,tee,tote");

  console.log("\n=== Several picks in a list: any of them; lists combine: all of them ===");
  tick("type", "shirt");
  ok("Shirts: the two shirts; the other sections hidden", shown() === "polo,tee" && d.getElementById("cat-cap").hidden && !d.getElementById("cat-shirt").hidden);
  ok("…the list stays open, the box keeps focus, the button says what's picked", !!panel("type") && d.activeElement.value === "shirt" &&
    text(ddBtn("type")) === "Type: Shirts ▾" && ddBtn("type").classList.contains("sf-set"));
  tick("type", "cap");
  ok("…and Caps: either", shown() === "cap,polo,tee" && text(ddBtn("type")) === "Type: Shirts +1 ▾" && chips() === "Shirts|Caps");
  ok("the availability counts follow", opts("avail") === "All3|Instock2|Madetoorder1");
  tick("avail", "stock");
  ok("In stock (one choice): finished pieces (tee, cap)", shown() === "cap,tee" && chips() === "Shirts|Caps|In stock");
  dd("type"); panel("type").querySelector('[data-action="sf-fclear"]').click();
  ok("a list's Clear drops its picks only", shown() === "cap,hood,tee" && chips() === "In stock");
  ok("…and blanks ready to decorate count (hoodie)", shown().includes("hood"));
  tick("avail", "mto");
  ok("Made to order: the rest", shown() === "polo,tote");
  tick("avail", "all");

  console.log("\n=== Size makes \"in stock\" mean in that size ===");
  tick("avail", "stock"); tick("size", "L");
  ok("Size L + In stock: the hoodie (L on hand) and the cap (one size); not the tee (only M on hand)", shown() === "cap,hood");
  ok("…the hoodie says so", text(card("hood").querySelector(".sf-note")) === "In stock in L");
  ok("…and its own size menu is set to L", d.getElementById("size-hood").value === "L");
  tick("size", "M");
  ok("L or M + In stock: the tee too (M on hand); with two sizes, no note and no size preset", shown() === "cap,hood,tee" && !d.querySelector(".sf-note"));
  tick("size", "M"); tick("avail", "mto");
  ok("Size L + Made to order: the tee and polo in L, and the one-size tote", shown() === "polo,tee,tote");
  ok("…the tee says which sizes are on hand", text(card("tee").querySelector(".sf-note")) === "Made to order in L · in stock in M");
  tick("avail", "all"); tick("size", "L"); tick("size", "XL");
  ok("Size XL: only items that come in it, plus one-size items", shown() === "cap,hood,tote");
  clearAll();
  ok("Clear all: the notes and chips go", shown() === "cap,hood,polo,tee,tote" && !d.querySelector(".sf-note") && !chips());

  console.log("\n=== Color, brand and decoration ===");
  ok("color: each color once, whatever its case, by name", opts("color") === "Black1|HeatherGrey1|Navy2");
  tick("color", "navy");
  ok("Navy: the tee and the hoodie (\"navy\" is the same color)", shown() === "hood,tee" && chips() === "Navy");
  ok("brand: each blank brand, with counts that follow the color pick; one with none is greyed", opts("brand") === "AcmeWear2|Bolt0" &&
    panel("brand").querySelectorAll(".sf-opt.sf-zero").length === 1);
  tick("brand", "bolt");
  ok("Navy + Bolt: nothing — the message with its Clear button", shown() === "" && !d.getElementById("sfEmpty").hidden);
  d.querySelector('#sfEmpty [data-action="sf-clear"]').click();
  ok("Clear all filters: everything back, no chips", shown() === "cap,hood,polo,tee,tote" && d.getElementById("sfEmpty").hidden && !d.querySelector(".sf-chip"));

  console.log("\n=== \"In stock\" lists only colors on hand ===");
  tick("avail", "stock");
  ok("with In stock, Color lists the colors with something on hand only (no Heather Grey)", opts("color") === "Black1|Navy2");
  ok("…and Brand likewise", opts("brand") === "AcmeWear2");
  tick("avail", "all"); tick("color", "heathergrey"); tick("avail", "stock");
  ok("a ticked color with nothing on hand is let go when In stock is picked", chips() === "In stock" && shown() === "cap,hood,tee");
  clearAll();
  {
    // A product with choices keeps its finished pieces and blanks by color.
    const p = { configurable: true, stock: { M: 4 }, stockVariants: { [JSON.stringify(["Navy", []])]: { M: 1 }, [JSON.stringify(["Red", [["1", 3, ""]]])]: { S: 0 } }, blankStock: { Red: { L: 2 } } };
    const sizes = (c) => [...w.sfStockSizes_(p, c ? new Set([c]) : null)].sort().join();
    ok("a product with choices: in stock in Navy is its Navy pieces only", sizes("navy") === "M");
    ok("…in Red, its Red blanks (a Red combination at 0 doesn't count)", sizes("red") === "L");
    ok("…in Black, nothing — another color's stock doesn't count", sizes("black") === "");
    ok("…with no color picked, all of it", sizes("") === "L,M");
    ok("a plain product's stock (under \"\") stands for its one color", [...w.sfStockSizes_({ blankStock: { "": { S: 1 } } }, new Set(["navy"]))].join() === "S");
  }

  console.log("\n=== Decoration and designs ===");
  ok("decoration: the types the shop's items are made with, in the usual order", opts("deco") === "Embroidered1|Printed(DTF)3");
  dd("design");
  const tiles = [...panel("design").querySelectorAll(".sf-design")];
  ok("Designs: a tile per design on the shop's items, by name", tiles.map(t => text(t.querySelector("label"))).join("|") === "<b>Fox</b>|Crest|Oar Logo");
  ok("…the name is escaped", !panel("design").querySelector(".sf-design b") && /&lt;b&gt;Fox/.test(panel("design").innerHTML));
  ok("a graphic shows its small picture, linked to the full one for the picture viewer",
    tiles[1].querySelector("a.zoom-link").getAttribute("href") === "/uploads/crest.png" && tiles[1].querySelector("img").getAttribute("src") === "/uploads/crest-thumb.png");
  ok("a design with no picture gets a lettered tile", !tiles[2].querySelector("a") && text(tiles[2].querySelector(".sf-noimg")) === "OL");
  panel("design").querySelector('input[data-sf-design="g1"]').click();
  ok("ticking Crest: the items with it; the panel stays open", shown() === "cap,tee" && panel("design").querySelector('input[data-sf-design="g1"]').checked);
  panel("design").querySelector('input[data-sf-design="g2"]').click();
  ok("…and Fox too: items with either", shown() === "cap,hood,tee" && text(ddBtn("design")) === "Designs: Crest +1 ▾");
  tick("deco", "embroidery");
  ok("Embroidered: the polo; a ticked printed design is let go", shown() === "polo" && chips() === "Embroidered");
  dd("design");
  ok("…the designs listed are the embroidered ones only", [...panel("design").querySelectorAll(".sf-design input")].map(i => i.dataset.sfDesign).join() === "d5");
  d.querySelector('.sf-chip [data-v="deco:embroidery"]').click();
  dd("design");
  ok("removing the Decoration chip lists every design again, Crest unticked", panel("design").querySelectorAll(".sf-design").length === 3 && !panel("design").querySelector('input[data-sf-design="g1"]').checked && shown() === "cap,hood,polo,tee,tote");

  console.log("\n=== A long list gets a search box ===");
  {
    const many = products.concat(Array.from({ length: 12 }, (_, i) => ({ ...base, id: "x" + i, type: "bag", name: "Bag " + i, flatPrice: 10, colors: ["Shade " + String.fromCharCode(65 + i)] })));
    const big = await open(shopAnswer(many));
    big.d.getElementById("sfToggle").click();
    const p = dd("color", big.d), q = p.querySelector(".sf-search");
    ok("over 10 colors: a search box, with focus", !!q && big.d.activeElement === q && !dd("brand", big.d).querySelector(".sf-search"));
    dd("color", big.d); const q2 = panel("color", big.d).querySelector(".sf-search");
    q2.value = "shade b"; q2.dispatchEvent(new big.w.Event("input", { bubbles: true }));
    ok("typing narrows the list as you go", opts("color", big.d) === "ShadeB1");
    tick("color", "shadeb", big.d);
    ok("ticking one keeps the search", panel("color", big.d).querySelector(".sf-search").value === "shade b" && opts("color", big.d) === "ShadeB1");
  }

  console.log("\n=== A design picture shows up on its background ===");
  {
    const fake = (rgb, share, rgb2) => { const px = new Uint8ClampedArray(48 * 48 * 4), n = 48 * 48;
      for (let i = 0; i < n; i++) { const on = i < n * share; px.set(on ? [...(rgb2 && i % 2 ? rgb2 : rgb), 255] : [0, 0, 0, 0], i * 4); } return px; };
    ok("a white design on a see-through picture goes on dark", w.sfPickBg_(fake([255, 255, 255], 0.4)) === "dark");
    ok("a black one stays on light", w.sfPickBg_(fake([20, 20, 20], 0.4)) === "light");
    ok("gold and white goes on dark (most of it shows there)", w.sfPickBg_(fake([200, 160, 40], 0.4, [255, 255, 255])) === "dark");
    ok("navy and white, half and half: the half-light, half-dark tile", w.sfPickBg_(fake([20, 30, 90], 0.4, [255, 255, 255])) === "split");
    ok("an opaque picture (its own background) keeps the light tile", w.sfPickBg_(fake([255, 255, 255], 1)) === "light");
    // The page reads the FULL picture (a thumbnail is a JPEG, with no see-through parts); one in the image store goes
    // through the same-site proxy.
    const made = [];
    w.Image = function(){ made.push(this); };
    w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: fake([255, 255, 255], 0.4) }) });
    const many = products.map(p => p.id === "tee" ? { ...p, decorations: [{ ...crest, imageUrl: "https://img.example.com/uploads/crest.png", thumbUrl: "https://img.example.com/uploads/crest-thumb.jpg" }] } : p);
    const pic = await open(shopAnswer(many));
    pic.w.Image = function(){ made.push(this); };
    pic.w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: fake([255, 255, 255], 0.4) }) });
    pic.d.getElementById("sfToggle").click(); dd("design", pic.d);
    const fullSrcs = made.map(m => m.src);
    ok("the full pictures are read, an image-store one through the proxy", fullSrcs.includes("/api/image-proxy?src=" + encodeURIComponent("https://img.example.com/uploads/crest.png")) &&
      fullSrcs.includes("/uploads/fox.png") && !fullSrcs.some(s => /thumb/.test(s)));
    made.find(m => /fox/.test(m.src)).onload();
    const fox1 = () => panel("design", pic.d).querySelector('a[data-sf-design="g2"]');
    ok("once read, the tile gets its background (and the viewer is told)", fox1().classList.contains("sf-bg-dark") && fox1().dataset.lbBg === "dark");
    made.find(m => /crest/.test(m.src)).onerror();
    ok("a picture that can't be read gets the half-light, half-dark background", panel("design", pic.d).querySelector('a[data-sf-design="g1"]').classList.contains("sf-bg-split"));
    const before = made.length;
    pic.d.querySelector('#sfRows [data-action="sf-close"]').click(); dd("design", pic.d);
    ok("…worked out once: kept through a redraw, not read again", made.length === before && fox1().classList.contains("sf-bg-dark"));
    fox1().click();
    const v = pic.d.querySelector(".lb-overlay");
    ok("the viewer shows it on the same dark background", /43, 48, 56|#2b3038/.test(v.querySelector(".lb-img").style.background));
    v.querySelector(".lb-close").click();
    // The owner's pick for a graphic wins, and nothing is read for it.
    const owned = products.map(p => p.id === "hood" ? { ...p, decorations: [{ ...fox, showOn: "light" }] } : p);
    const own = await open(shopAnswer(owned));
    const n0 = made.length;
    own.w.Image = function(){ made.push(this); };
    own.d.getElementById("sfToggle").click(); dd("design", own.d);
    const fox2 = panel("design", own.d).querySelector('a[data-sf-design="g2"]');
    ok("a graphic the owner set to Light shows on light at once, without reading it", fox2.classList.contains("sf-bg-light") && fox2.dataset.lbBg === "light" &&
      !made.slice(n0).some(m => /fox/.test(m.src)));
  }

  console.log("\n=== The picture viewer ===");
  dd("design");
  panel("design").querySelector('a.zoom-link[data-sf-design="g1"]').click();
  const lb = d.querySelector(".lb-overlay");
  ok("clicking a design picture opens the standard viewer, walking only the design pictures", !!lb && text(lb.querySelector(".lb-count")) === "2 / 2");
  ok("…the dropdown stays open behind it", !!panel("design"));
  const box = lb.querySelector('.lb-extra input[data-sf-design="g1"]');
  ok("…with the same checkbox in its caption", !!box && !box.checked && /Show items with this design/.test(text(lb.querySelector(".lb-extra"))));
  box.click();
  ok("ticking it there picks the design in the bar", shown() === "cap,tee" && panel("design").querySelector('input[data-sf-design="g1"]').checked);
  lb.querySelector(".lb-prev").click();
  ok("…the next picture's box shows that design's state", !lb.querySelector('.lb-extra input[data-sf-design="g2"]').checked);
  lb.querySelector(".lb-close").click();
  ok("a product's own pictures open the viewer without the box", (() => { const v = w.openImageViewer_([Object.assign(d.createElement("a"), { href: "/uploads/x.png" })], 0); const none = !v.ov.querySelector(".lb-extra input"); v.close(); return none; })());

  console.log("\n=== Folding the bar away ===");
  d.getElementById("sfToggle").click();
  ok("the bar hides; the status line, its chips and count stay", d.getElementById("sfRows").hidden && d.getElementById("sfToggle").getAttribute("aria-expanded") === "false" &&
    status().startsWith("Showing 2 of 5 items") && !!d.querySelector(".sf-chip"));

  console.log("\n=== Picks last for the visit ===");
  d.getElementById("sfToggle").click(); tick("size", "M"); tick("size", "L"); d.getElementById("sfToggle").click();
  const saved = w.sessionStorage.getItem("sf:club");
  ok("kept for this shop", JSON.parse(saved).designs.join() === "g1" && JSON.parse(saved).pick.size.join() === "M,L" && JSON.parse(saved).open === false);
  {
    const again = await open(shopAnswer(products), { "sf:club": saved });
    const s2 = [...again.d.querySelectorAll("#catalogArea .product")].filter(c => !c.hidden).length;
    ok("reopening the page: same picks, still folded", s2 === 2 && again.d.getElementById("sfRows").hidden && /Size M.*Size L/.test(text(again.d.getElementById("sfStatus"))));
    const stale = await open(shopAnswer(products), { "sf:club": JSON.stringify({ v: 2, pick: { type: ["nope"], size: ["9XL"] }, designs: ["g99"], avail: "x" }) });
    ok("picks that no longer exist are dropped", [...stale.d.querySelectorAll("#catalogArea .product")].filter(c => !c.hidden).length === 5);
    const old = await open(shopAnswer(products), { "sf:club": JSON.stringify({ type: "shirt", avail: "all", size: "all", color: "navy", brand: "all", deco: "all", designs: [], open: false }) });
    ok("a pick saved by the old bar (one value per row) is read as a list of one", [...old.d.querySelectorAll("#catalogArea .product")].filter(c => !c.hidden).map(c => c.querySelector("[data-pid]").dataset.pid).join() === "tee");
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

  console.log("\n=== Versions with a category of their own ===");
  {
    // Short / long sleeve versions share one card, in the first version's section; the long-sleeve versions are also in
    // Long Sleeve Polo Shirts, with a long-sleeve polo of their own.
    const v = (id, type, group, label) => ({ ...base, id, type, name: "Polo " + group, versionGroup: group, versionLabel: label, sizePricing: { M: 30, L: 30 } });
    const list = [v("p1", "polo", "a", "Short sleeve"), v("p1-ls", "lspolo", "a", "Long sleeve"), v("p2", "polo", "b", "Short sleeve"), v("p2-ls", "lspolo", "b", "Long sleeve"),
      { ...base, id: "ls", type: "lspolo", name: "Long Sleeve Polo", sizePricing: { M: 30, L: 30 } }, { ...base, id: "t", type: "shirt", name: "Tee", sizePricing: { M: 20 } }];
    const cats = [{ key: "polo", label: "Polo Shirts" }, { key: "lspolo", label: "Long Sleeve Polo Shirts" }, { key: "shirt", label: "Shirts" }];
    const pg = await open({ ...answer, catalog: { ...answer.catalog, products: list, categories: cats } });
    const D = pg.d, cardOf = (g) => D.querySelector(`#catalogArea .product[data-vgroup="${g}"]`);
    ok("each pair is one card, in the Polo Shirts section", D.querySelectorAll("#catalogArea .product").length === 4 &&
      cardOf("a").closest(".cat-section").id === "cat-polo" && cardOf("b").closest(".cat-section").id === "cat-polo" && cardOf("a").dataset.vactive === "p1");
    D.getElementById("sfToggle").click();
    ok("Type counts a card under each of its versions' categories", opts("type", D) === "PoloShirts2|LongSleevePoloShirts3|Shirts1");
    tick("type", "lspolo", D);
    const vis = () => [...D.querySelectorAll("#catalogArea .product")].filter(c => !c.hidden);
    ok("Long Sleeve Polo Shirts: the long-sleeve polo and both pairs (3 of 4)", vis().length === 3 && /Showing 3 of 4 items/.test(text(D.getElementById("sfStatus"))));
    ok("…each pair's card switched to its long-sleeve version", cardOf("a").dataset.vactive === "p1-ls" && cardOf("b").dataset.vactive === "p2-ls");
    D.querySelector('.version-toggle button[data-vgroup="a"][data-vpid="p1"]').click();
    ok("the customer can still switch a card back to short sleeve: it stays", cardOf("a").dataset.vactive === "p1" && !cardOf("a").hidden);
    tick("type", "lspolo", D); tick("type", "polo", D);
    ok("Polo Shirts: just the two pair cards", vis().length === 2 && !!cardOf("a") && !cardOf("a").hidden && !cardOf("b").hidden);
    ok("…a card on its long-sleeve version goes back to the short sleeve", cardOf("b").dataset.vactive === "p2");
  }

  console.log("\n=== The filter's version switch keeps the name and the graphics picked ===");
  {
    // Review 2026-12-08: the switch kept color, size and quantity but dropped the name to embroider and the graphics.
    const gs = [{ id: 901, name: "Wave", kind: "embroidery", inkColors: ["White", "Gold"] }, { id: 902, name: "Anchor", kind: "embroidery", inkColors: ["White"] }];
    const cv = (id, type, label) => ({ ...base, id, type, name: "Club Polo", versionGroup: "c", versionLabel: label, configurable: true, garmentColors: ["Navy", "Black"],
      sizePricing: { M: 30, L: 30 }, personalizationPrice: 5, locations: [{ key: "chest", label: "Left chest", graphicIds: [901, 902] }] });
    const list = [cv("c1", "polo", "Short sleeve"), cv("c1-ls", "lspolo", "Long sleeve"),
      { ...base, id: "t2", type: "shirt", name: "Tee", sizePricing: { M: 20 } }, { ...base, id: "t3", type: "shirt", name: "Tee two", sizePricing: { M: 20 } }];
    const cats = [{ key: "polo", label: "Polo Shirts" }, { key: "lspolo", label: "Long Sleeve Polo Shirts" }, { key: "shirt", label: "Shirts" }];
    const pg = await open({ ...answer, catalog: { ...answer.catalog, products: list, categories: cats, graphics: gs } });
    const D = pg.d, cardC = () => D.querySelector('#catalogArea .product[data-vgroup="c"]');
    const sel = D.getElementById("loc-c1-chest");
    ok("(a configurable pair with a graphic list)", !!sel && [...sel.options].some(o => o.value === "902"));
    sel.value = "901"; sel.dispatchEvent(new pg.w.Event("change", { bubbles: true }));
    const ink = D.getElementById("ink-c1-chest"); ink.value = "Gold"; ink.dispatchEvent(new pg.w.Event("change", { bubbles: true }));
    const pers = D.getElementById("pers-c1"); pers.click();
    D.getElementById("pers-name-c1").value = "Sam";
    D.querySelector('#gcolorwrap-c1 .cfg-swatch[data-color="Black"]').click();
    D.getElementById("sfToggle").click(); tick("type", "lspolo", D);
    ok("the filter switches the card to its long-sleeve version", cardC().dataset.vactive === "c1-ls");
    const v = (id) => (D.getElementById(id) || {}).value;
    ok("…with the graphic and its ink still picked", v("loc-c1-ls-chest") === "901" && v("ink-c1-ls-chest") === "Gold");
    ok("…the name to embroider kept, its box showing", D.getElementById("pers-c1-ls").checked && v("pers-name-c1-ls") === "Sam" && D.getElementById("pers-name-c1-ls").style.display === "block");
    ok("…and the color", v("gcolor-c1-ls") === "Black");
    ok("…the price counts the name", /\$35\.00/.test(text(D.getElementById("price-c1-ls"))));
  }

  console.log("\n=== Page rules ===");
  d.getElementById("sfToggle").click(); dd("color");
  ok("no inline handlers in the bar or an open list (the page runs no inline script)", !/\son[a-z]+=/i.test(d.getElementById("shopFilter").outerHTML));
  process.exit(0);
})().catch(e => { console.error(e); console.log("test520 crashed:", false); process.exit(1); });
