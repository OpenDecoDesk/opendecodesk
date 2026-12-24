// Numbers someone saved are checked when they are saved, and drawn as text by the admin's pages: a request made by hand
// can send markup where the page's own form sends a number, and a database may hold one from before the check.
// Real requests through the Worker, and the real admin page on its answers. Everything is invented.
process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm.js");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");

const mark = (n) => `1"><b class="planted" data-at="${n}">x</b>`;

(async () => {
  const S = await budgetShop({ products: 1 }), { d1, db } = S;
  const admin = (b) => S.admin({ org: "club", ...b }, { warm: true });
  const tee = { productId: "tee", type: "shirt", name: "Example tee", pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true };
  const row = (id = "tee") => d1.q("SELECT sortOrder, weightOz, locationsJson FROM products WHERE orgId='club' AND productId=?", id)[0];

  console.log("=== Saving a product ===");
  let r = await admin({ action: "createProduct", ...tee, sortOrder: 20, weightOz: 6.5 });
  ok("a product's order and weight save", r.body.status === "ok" && row().sortOrder === 20 && row().weightOz === 6.5);
  for (const [what, bad] of [["order", { sortOrder: mark("s") }], ["weight", { weightOz: mark("w") }], ["order (a list)", { sortOrder: [1] }], ["weight (below 0)", { weightOz: -1 }], ["order (not finite)", { sortOrder: "1e999" }]]) {
    r = await admin({ action: "updateProduct", ...tee, sortOrder: 20, weightOz: 6.5, ...bad });
    ok(`updateProduct refuses a ${what} that isn't one, and says why`, r.status === 400 && /order|weight/i.test(r.body.message) && row().sortOrder === 20 && row().weightOz === 6.5);
    r = await admin({ action: "createProduct", ...tee, productId: "tee-2", ...bad });
    ok(`…and so does createProduct (${what})`, r.status === 400 && !row("tee-2"));
  }
  r = await admin({ action: "updateProduct", ...tee, sortOrder: "30", weightOz: "" });
  ok("numbers sent as text are saved as numbers, an empty weight as none", r.body.status === "ok" && row().sortOrder === 30 && row().weightOz === null);
  const loc = (await db.listLocations(d1))[0] || { id: await db.saveLocation(d1, { name: "Front" }), name: "Front" };
  const place = (locationId) => [{ key: "loc" + loc.id, label: loc.name, locationId, graphicIds: [] }];
  r = await admin({ action: "updateProduct", ...tee, sortOrder: 30, configurable: true, garmentColors: ["Navy"], locations: place(mark("l")) });
  ok("a decoration location's number that isn't one is refused", r.status === 400 && !/planted/.test(row().locationsJson || ""));
  r = await admin({ action: "updateProduct", ...tee, sortOrder: 30, configurable: true, garmentColors: ["Navy"], locations: place(String(loc.id)) });
  ok("…and one sent as text is saved as a number", r.body.status === "ok" && JSON.parse(row().locationsJson)[0].locationId === loc.id);
  r = await admin({ action: "updateProduct", ...tee, sortOrder: 30, configurable: true, garmentColors: ["Navy"], locations: place(null) });
  ok("…and none stays none (a place typed in before the Locations list)", r.body.status === "ok" && JSON.parse(row().locationsJson)[0].locationId === null);

  console.log("\n=== Saving the package sizes ===");
  const box = { key: "mailer", name: "Mailer", length: 10, width: 8, height: 1, packingCost: 0.5, boxWeightOz: 1.5, maxShirts: 2, maxCaps: null, maxSweatshirts: 0, maxWeightOz: 20 };
  r = await admin({ action: "setBoxPresets", presets: [box] });
  ok("a list of sizes saves as it was sent", r.body.status === "ok" && JSON.stringify(await db.getBoxPresets(d1)) === JSON.stringify([box]));
  for (const [what, bad] of [["a length that isn't a number", { length: mark("p") }], ["a height of 0", { height: 0 }], ["no name", { name: " " }], ["a packing cost below 0", { packingCost: -1 }], ["a limit that isn't a number", { maxCaps: mark("m") }], ["a list for a width", { width: [8] }]]) {
    r = await admin({ action: "setBoxPresets", presets: [box, { ...box, key: "b", ...bad }] });
    ok(`${what} is refused, and nothing is saved`, r.status === 400 && !!r.body.message && (await db.getBoxPresets(d1)).length === 1);
  }
  r = await admin({ action: "setBoxPresets", presets: [{ ...box, length: "11", extra: mark("x") }, null] });
  ok("a size that isn't one is refused", r.status === 400);
  r = await admin({ action: "setBoxPresets", presets: [{ ...box, length: "11", extra: mark("x") }] });
  ok("a number sent as text is saved as one, and only a size's own fields are kept", r.body.status === "ok" && (await db.getBoxPresets(d1))[0].length === 11 && !/planted/.test(JSON.stringify(await db.getBoxPresets(d1))));

  console.log("\n=== The admin's pages, with such values already in the database ===");
  const planted = [{ ...box, key: "p1", name: "Planted", length: mark("box-l"), width: mark("box-w"), height: mark("box-h") }, box];
  d1._raw.run("INSERT OR REPLACE INTO global_settings (key, value) VALUES ('boxPresets', ?)", [JSON.stringify(planted)]);
  r = await admin({ action: "saveGraphic", graphic: { name: "Mark", kind: "transfer", imageUrl: "https://images.example.com/m.png", visible: true, inkColors: [], allowedLocations: [], allowedGarmentColors: [] } });
  const gid = Number(r.body.id);
  d1._raw.run("UPDATE products SET sortOrder=?, weightOz=?, configurable=1, garmentColorsJson='[\"Navy\"]', locationsJson=? WHERE productId='tee'",
    [mark("sort"), mark("weight"), JSON.stringify([{ key: "loc9", label: "Front", locationId: mark("loc"), graphicIds: [gid] }])]);
  class L extends ResourceLoader { fetch(url, o) { const m = /\/(admin[\w-]*\.js)/.exec(url); return Promise.resolve(m ? fs.readFileSync(__dirname + "/public/" + m[1]) : Buffer.from("")); } }
  const wait = async (fn, n = 400) => { for (let i = 0; i < n && !fn(); i++) await new Promise(res => setTimeout(res, 10)); return fn(); };
  const asked = [];
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: ADMIN_ORIGIN + "/#catalog", pretendToBeVisual: true, beforeParse(win) {
    autoConfirm(win, () => true); win.CSS = { escape: (x) => String(x).replace(/[^\w-]/g, "\\$&") }; win.open = () => null; win.scrollTo = () => {}; win.Element.prototype.scrollIntoView = () => {};
    win.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes("/api/orders") || u.includes("/api/shippo-label")) { const b = JSON.parse(init.body); asked.push(b.action); const x = await S.admin(b, { warm: true, path: u.includes("shippo") ? "/api/shippo-label" : "/api/orders" }); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
      return { ok: true, status: 200, json: async () => ({ status: "admin", site: { rootDomain: "example.com" } }) };
    }; } });
  const outside = globalThis.fetch;   // the carrier's rates, with the id a real answer has
  globalThis.fetch = async (url, init) => String(url).startsWith("https://api.goshippo.com/") ? new Response(JSON.stringify({ rates: [{ object_id: "rate_example", amount: "8.40", provider: "USPS", servicelevel: { name: "Ground", token: "usps_ground" }, carrier_account: "c", currency: "USD", estimated_days: 3 }] }), { status: 200 }) : outside(url, init);
  const w = dom.window, d = w.document, found = () => [...d.querySelectorAll(".planted")].map(e => e.dataset.at).join(", ");
  await new Promise(res => setTimeout(res, 150));
  await w.loadAdminScript();
  w.eval('adminKey = "x";');
  const app = d.getElementById("app");

  await w.renderEditProductForm(app, "club", "tee");
  await wait(() => d.querySelector(".cfgMockBtn"));
  ok("the product's form opens, with its mockups", !!d.getElementById("prodFormSortOrder") && !!d.querySelector(".cfgLoc") && !!d.querySelector(".cfgMockBtn"));
  ok(`…and nothing saved in it became part of the page (${found() || "none"})`, !found());

  const names = (sel) => [...d.querySelectorAll(sel + " option")].map(o => o.textContent).join("|");
  await w.fetchBoxPresets();
  d1._raw.exec("UPDATE rate_limits SET count = 0");
  await db.insertOrder(d1, { orderId: "P-1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00.000Z", subtotal: 10, total: 10,
    shippingAddress: { name: "Pat Example", line1: "1 Main St", city: "Denver", state: "CO", zip: "80202" } }, [{ productId: "tee", name: "Example tee", type: "shirt", size: "OSFA", qty: 1, unitPrice: 10 }]);
  await db.setShipFromAddress(d1, { name: "Example Shop", street1: "1 Main St", city: "Springfield", state: "OH", zip: "45503", phone: "3035550100", email: "shop@example.com" });
  w.eval(`window._ordersCache = { club: [{ orderId: "P-1", orgId: "club", customerName: "Pat Example", items: [], shippingAddress: { line1: "1 Main St", city: "Denver", state: "CO", zip: "80202" } }] };`);
  w.showToast = (m) => { if (process.env.SHOW) console.log("   toast: " + m); };
  w.shipOrder("club", "P-1"); await wait(() => d.querySelector("#labelBox"));
  ok("the label window lists the package sizes", /Planted — 1"><b class="planted"/.test(names("#labelBox")));
  d.querySelector("#labelBox").value = "p1"; d.querySelector("#labelBox").dispatchEvent(new w.Event("change", { bubbles: true }));
  ok(`…as text, in its preview too (${found() || "none"})`, !found());
  d.querySelectorAll(".admin-pass-overlay").forEach(x => x.remove());
  w.showShippingModal(w._ordersCache.club[0]); await wait(() => d.querySelector("#shipBox"), 60);
  ok(`Edit shipping's list too (${found() || "none"})`, !!d.querySelector("#shipBox") && !found());
  d.querySelectorAll(".admin-pass-overlay").forEach(x => x.remove());

  // Color price groups say what the server answered, a color's name in it: Suggest groups, answered with one that is markup.
  const real = w.hoopApi_;
  w.hoopApi_ = async (b) => b.action === "suggestColorGroups" ? { standard: { colors: ["Navy"], costs: {} }, groups: [{ label: "A", colors: ["Navy"], costs: {}, sizePricing: {}, flatPrice: 12 }], unpriced: [mark("note")] } : real(b);
  await wait(() => d.querySelector("#cgSuggest"), 100);
  ok("the product's color price groups are on the form", !!d.querySelector("#cgSuggest"));
  if (d.querySelector("#cgSuggest")) { d.querySelector("#cgSuggest").click(); await wait(() => /Suggested/.test((d.querySelector("#cgNote") || {}).textContent || ""), 100); }
  ok(`…and what Suggest groups says is text (${found() || "none"})`, /No blank price for: 1"><b/.test((d.querySelector("#cgNote") || {}).textContent || "") && !found());
  w.hoopApi_ = real;

  // The New shop setup's answers are kept as they were sent.
  const blank = await db.createBlank(d1, { name: "Sample Tee", brand: "Sample Co", sku: "ST1", productType: "shirt", colors: [{ color: "Navy", images: [], sizes: [{ size: "S", quantity: 0, purchasePrice: 3, vendorPrice: 3 }] }] });
  const prod = { blankId: Number(blank.id || blank), colors: ["Navy"], sizes: ["S"], decoration: "dtf", done: ["colors", "decoration", "designs", "pricing", "mockups"], personalizationPrice: mark("pers"), weightOz: mark("wz-weight"), name: "Tee",
    designMode: "fixed", fixed: { transferLocationId: mark("wl"), transferGraphicId: mark("wg") }, options: { locations: [{ locationId: mark("wo"), graphicIds: [mark("wog")] }] },
    pricing: { method: "manual", manual: { S: mark("manual") }, rounding: "none", amount: mark("amt"), pct: mark("pct"), mapAdd: mark("map") } };
  for (const step of ["p0:colors", "p0:decoration", "p0:designs", "p0:pricing", "p0:mockups", "p0:details"]) {
    r = await admin({ action: "saveShopWizard", state: { step, answers: {}, products: [JSON.parse(JSON.stringify(prod))], blankIds: [prod.blankId] } });
    app.innerHTML = ""; await w.renderShopWizard(app, "club"); await wait(() => d.querySelector(".wiz-body") && !/Loading/.test(d.querySelector(".wiz-body").textContent), 100);
    if (process.env.SHOW) console.log("   " + step + ": " + (d.querySelector(".wiz-body") || app).textContent.replace(/\s+/g, " ").slice(0, 160));
    ok(`New shop setup, ${step}: its answers are drawn as text (${found() || "none"})`, !!d.querySelector(".wiz-body") && !found());
  }
  // Every answer it keeps, one at a time and all together, on every screen: the shop's own first, then a product's.
  const words = (at) => ({ decoration: mark(at + ".decoration"), type: mark(at + ".type"), name: mark(at + ".name"), sub: mark(at + ".sub"), productId: mark(at + ".id"), designMode: mark(at + ".mode"), category: mark(at + ".cat") });
  const states = {
    "the shop's decoration": { answers: { decoration: mark("deco") }, products: [prod] },
    "every answer about the shop": { answers: { decoration: mark("deco"), colors: mark("colors"), type: mark("type"), orderBy: mark("by"), delivery: [mark("delivery")], payments: [mark("pay")] }, products: [prod], done: [mark("done")] },
    "a product's decoration": { answers: {}, products: [{ ...prod, decoration: mark("p-deco") }] },
    "a product's words": { answers: {}, products: [{ ...prod, ...words("p") }] },
    "a product's lists": { answers: {}, products: [{ ...prod, colors: [mark("c0")], sizes: [mark("s0")], done: [mark("d0")], options: { locations: [{ locationId: loc.id, graphicIds: [mark("g0")] }] }, designMode: "options" }] },
    "a product's prices": { answers: {}, products: [{ ...prod, pricing: { ...prod.pricing, method: mark("method"), rounding: mark("rounding"), mapUnit: mark("unit"), rule: mark("rule") } }] },
    "a price over cost": { answers: {}, products: [{ ...prod, pricing: { ...prod.pricing, method: "over" } }] },
    "a price from MAP": { answers: {}, products: [{ ...prod, pricing: { ...prod.pricing, method: "map" } }] },
  };
  for (const [what, st] of Object.entries(states)) {
    const drawn = [], bad = [];
    r = await admin({ action: "saveShopWizard", state: { ...JSON.parse(JSON.stringify(st)), step: "p0:colors", blankIds: [prod.blankId] } });
    if (r.body.status !== "ok") bad.push("not saved");
    app.innerHTML = ""; await w.renderShopWizard(app, "club");
    const steps = w.eval("wizStepList_(_wiz.state).map(s => s.id)");
    for (const id of steps) {
      r = await admin({ action: "saveShopWizard", state: { ...JSON.parse(JSON.stringify(st)), step: id, blankIds: [prod.blankId] } });
      app.innerHTML = ""; await w.renderShopWizard(app, "club"); await new Promise(res => setTimeout(res, 20));
      if (d.querySelector(".wiz-body")) drawn.push(id); if (found()) bad.push(id + ": " + found());
    }
    ok(`${what}: text on all ${steps.length} screens (${bad.join("; ") || "none"})`, !bad.length && drawn.length === steps.length && steps.length > 6);
  }
  // Its mockups, for a product that is saved: which place and which graphic, as they were sent.
  r = await admin({ action: "saveShopWizard", state: { step: "p0:mockups", answers: {}, blankIds: [prod.blankId], products: [{ ...JSON.parse(JSON.stringify(prod)), saved: true, productId: "tee", fixed: { transferLocationId: loc.id, transferGraphicId: gid } }] } });
  app.innerHTML = ""; await w.renderShopWizard(app, "club"); await wait(() => d.querySelector("[data-mock]"), 100);
  ok(`…and a saved product's mockups open for the place and graphic picked (${found() || "none"})`, !!d.querySelector("[data-mock]") && d.querySelector("[data-mock]").dataset.mock === loc.id + "|" + gid && !found());
  process.exit();
})().catch(e => { console.error(e); process.exit(1); });
