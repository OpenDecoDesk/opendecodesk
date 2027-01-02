process.env.TZ = "UTC";
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");

// Inventory → Blanks to order → "Supplies running low" (phase 13), with the real orders.js / db.js on sql.js and the
// real admin.js in jsdom behind fetch:
//   the server: getBlanksToOrder adds `suppliesLow` — the active supplies at or under their reorder level — only while
//   Supplies stock is on and only to a role that can read Supplies; avgCostCents only with costs.view (Back office has
//   Edit on Blanks to order, so its blank prices come, but not what supplies cost);
//   the page: the section after the unlinked lines box, each supply's name, kind, on hand with its unit, reorder at and
//   how much to buy (reorder level − on hand, never below 0), a link to #supplies; no section when nothing is low,
//   the feature is off or the role can't see Supplies.
// Invented supplies only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
globalThis.__f488 = {};
globalThis.__role488 = "admin";
globalThis.__levels488 = null;   // a custom role's levels (fn → level), in place of the built-in role's
// Who is signed in: a built-in role, or (with __levels488) a custom role with just those levels.
const auth = roles.adminAs({ roleFrom: "globalThis.__role488" }).replace("const { adminUser, adminLevel, adminCan } =", "const __builtIn488 =") + `
const adminUser = (request) => __builtIn488.adminUser(request);
const adminLevel = (request, fn) => globalThis.__levels488 ? (globalThis.__levels488[fn] || "none") : __builtIn488.adminLevel(request, fn);
const adminCan = (request, fn, level) => { const rank = (l) => l === "full" ? 3 : l === "edit" ? 2 : l === "read" ? 1 : 0; return rank(adminLevel(request, fn)) >= rank(level || "read"); };`;
const L = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  "const requireAdmin = async () => null;\n" +
  "const adminActor = () => 'owner@example.test';\n" + auth + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  strip(read("functions/_lib/capacity.js")) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: { club: 'club' }, orgs: {}, features: globalThis.__f488 });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false;\n" +
  "const sendInvoiceEmail = async () => false, sendEstimateEmail = async () => false, sendGiftCardEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  "const setMarketingChoice = async () => ({});\n" +
  strip(read("functions/_lib/db.js")) + "\n" + strip(read("functions/_lib/quickbooks.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost };")();
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 500) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const call = async (body) => {
    const waits = [];
    const res = await L.post({ env: { DB: d1, DESIGNS: {} }, waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})),
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    await Promise.all(waits);
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  const T0 = "2026-11-01T12:00:00.000Z";
  // Invented supplies: two low (one under, one exactly at its level), one fine, one with no level, one low but put away.
  d1._raw.exec(`INSERT INTO supplies (id, name, kind, unit, quantity, reorderLevel, avgCostCents, active, note, createdAt) VALUES
    (1,'Cutaway backing 3 oz','backing','yard',12.5,40,85,1,'','${T0}'),
    (2,'Prewound bobbins','bobbin','each',100,100,12,1,'','${T0}'),
    (3,'Size 75/11 needles','needle','each',500,50,30,1,'','${T0}'),
    (4,'White thread cone','thread','cone',2,NULL,450,1,'','${T0}'),
    (5,'Old film roll','film','sheet',0,10,99,0,'','${T0}'),
    (6,'Black <ink>','ink','oz',-3,5,200,1,'','${T0}');`);

  // ==============================================================================================================
  console.log("=== The server: suppliesLow on getBlanksToOrder ===");
  // ==============================================================================================================
  const get = async () => (await call({ action: "getBlanksToOrder" })).body;
  let b = await get();
  ok("an admin gets the report as before", b.status === "ok" && Array.isArray(b.suppliers));
  ok("…and suppliesLow: the active supplies at or under their reorder level, by name (inactive, fine and no-level ones left out)",
    Array.isArray(b.suppliesLow) && b.suppliesLow.map(s => s.id).join(",") === "6,1,2");
  const cut = (b.suppliesLow || []).find(s => s.id === 1) || {};
  ok("each with its name, kind, unit, quantity and reorder level",
    cut.name === "Cutaway backing 3 oz" && cut.kind === "backing" && cut.unit === "yard" && cut.quantity === 12.5 && cut.reorderLevel === 40 && cut.low === true);
  ok("an admin (costs.view) gets what they cost", cut.avgCostCents === 85);

  globalThis.__role488 = "staff";
  b = await get();
  const staffCut = (b.suppliesLow || []).find(s => s.id === 1) || null;
  ok("Back office (Supplies at Edit) gets the low supplies too", !!staffCut && b.suppliesLow.length === 3);
  ok("…without avgCostCents (no costs.view), though its Edit on Blanks to order still brings the blank prices",
    staffCut && !("avgCostCents" in staffCut) && b.suppliesLow.every(s => !("avgCostCents" in s)));

  globalThis.__role488 = "admin";
  globalThis.__levels488 = Object.assign({}, roles.effectivePermissions(roles.DEFAULT_ROLES.manager), { "supplies.stock": "none" });
  b = await get();
  ok("a role that can't see Supplies gets the report without suppliesLow", b.status === "ok" && Array.isArray(b.suppliers) && !("suppliesLow" in b));
  globalThis.__levels488 = { "inventory.blankorder": "read", "supplies.stock": "read" };
  b = await get();
  ok("Supplies at Read is enough (no costs: no avgCostCents)", Array.isArray(b.suppliesLow) && b.suppliesLow.length === 3 && b.suppliesLow.every(s => !("avgCostCents" in s)));
  globalThis.__levels488 = null;

  globalThis.__f488 = { supplies: false };
  b = await get();
  ok("Supplies stock switched off: no suppliesLow, even for an admin", b.status === "ok" && !("suppliesLow" in b));
  globalThis.__f488 = {};

  // ==============================================================================================================
  console.log("\n=== The page: Supplies running low ===");
  // ==============================================================================================================
  const adminJs = read("public/admin.js");
  class Loader extends ResourceLoader {
    fetch(url) { return Promise.resolve(Buffer.from(/\/admin\.js(\?|$)/.test(String(url)) ? adminJs : "")); }
  }
  const vc = new VirtualConsole();
  vc.sendTo(console, { omitJSDOMErrors: true });
  vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.fetch = async (url, init) => {
        const u = String(url), body = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (!u.includes("/api/orders")) return reply(200, { status: "ok" });
        if (win.__choices488 && body.action === "getLineBlankChoices") return reply(200, { status: "ok", ...win.__choices488 });
        if (win.__report488 && body.action === "getBlanksToOrder") return reply(200, { status: "ok", ...win.__report488 });
        const x = await call(body);
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  await pause(150);
  await w.loadAdminScript();
  w.showToast = () => {};
  w.eval('adminKey = "cookie";');
  const app = d.getElementById("app");
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const signIn = (role) => { globalThis.__role488 = role; w.eval(roles.asRole(role, { id: 1, name: "Tester", email: "tester@example.test" })); };
  const open = async () => { app.innerHTML = ""; await w.renderBlanksToOrder(app); await wait(() => !/Loading/.test(text(d.getElementById("btoBody")))); };
  const section = () => d.getElementById("btoSuppliesLow");
  const rowsOf = () => [...(section() ? section().querySelectorAll("tbody tr") : [])].map(tr => [...tr.querySelectorAll("td")].map(td => text(td)));

  signIn("admin");
  await open();
  ok("an admin sees “Supplies running low”", !!section() && /Supplies running low/.test(text(section())));
  ok("its columns: Supply, Kind, On hand, Reorder at, To buy",
    section() && [...section().querySelectorAll("thead th")].map(t => text(t)).join("|") === "Supply|Kind|On hand|Reorder at|To buy");
  const r = rowsOf();
  ok("one row per low supply, in the server's order", r.length === 3 && r.map(x => x[0]).join("|") === "Black <ink>|Cutaway backing 3 oz|Prewound bobbins");
  ok("Cutaway backing: Backing, 12.5 yard on hand, reorder at 40 yard, buy 27.5 yard", r[1] && r[1].join("|") === "Cutaway backing 3 oz|Backing|12.5 yard|40 yard|27.5 yard");
  ok("Prewound bobbins exactly at the level: 100 each on hand, reorder at 100 each, buy 0 each (never below zero)", r[2] && r[2].join("|") === "Prewound bobbins|Bobbins|100 each|100 each|0 each");
  ok("a count below zero shows as minus and the buy tops it back to the level (−3 oz → buy 8 oz)", r[0] && r[0].join("|") === "Black <ink>|Ink|−3 oz|5 oz|8 oz");
  ok("a supply's name is shown as text, never as markup", section() && !section().querySelector("ink") && /Black &lt;ink&gt;/.test(section().innerHTML));
  const link = section() && section().querySelector('a[href="#supplies"]');
  ok("a link to the Supplies page", !!link && /Supplies/.test(text(link)));
  ok("no cost is shown in it", section() && !/\$/.test(text(section())));
  const unlinkedOrEmpty = d.querySelector("#btoUnlinked") || d.querySelector("#btoBody .admin-empty");
  ok("it comes after the order lines (and the unlinked lines box)",
    !!unlinkedOrEmpty && !!section() && (unlinkedOrEmpty.compareDocumentPosition(section()) & w.Node.DOCUMENT_POSITION_FOLLOWING) !== 0);

  // The unlinked lines box, then the section: a custom line on an open, paid order is unlinked.
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','${T0}','${T0}',1);
    INSERT INTO orders (orderId, orgId, customerName, contact, placedAt, paid) VALUES ('O-1','club','Example Club','pat@example.com','${T0}',1);
    INSERT INTO order_items (id, orderId, orgId, productId, name, type, size, qty, lineTotalCents, configJson) VALUES (1,'O-1','club','','Custom tee','Item','M',2,2000,'{}');`);
  await open();
  const box = d.getElementById("btoUnlinked");
  ok("with an unlinked lines box, the section sits right after it",
    !!box && !!section() && (box.compareDocumentPosition(section()) & w.Node.DOCUMENT_POSITION_FOLLOWING) !== 0);

  signIn("staff");
  await open();
  ok("Back office sees the section too", !!section() && rowsOf().length === 3);

  signIn("production");
  globalThis.__levels488 = Object.assign({}, roles.effectivePermissions(roles.DEFAULT_ROLES.manager), { "supplies.stock": "none" });
  w.eval(`adminPerms = ${JSON.stringify(globalThis.__levels488)};`);
  await open();
  ok("a role that can't see Supplies: no section", !section() && !/Supplies running low/.test(text(app)));
  globalThis.__levels488 = null;

  signIn("admin");
  globalThis.__f488 = { supplies: false };
  await open();
  ok("Supplies stock off: no section", !section() && !/Supplies running low/.test(text(app)));
  globalThis.__f488 = {};

  d1._raw.exec("UPDATE supplies SET quantity = 1000 WHERE active = 1");
  await open();
  ok("nothing low: no section", !section() && !/Supplies running low/.test(text(app)));

  console.log("\n=== A stand-in free for a blank that stock already covers ===");
  const bto = { key: "1|Black|M", blankId: 1, blank: "Black dress shirt", brand: "", sku: "", color: "Black", size: "M", needed: 1, onHand: 5, reserved: 0, price: 8, standIns: [{ blankId: 2, name: "Example maker shirt", free: 3 }] };
  w.__report488 = { suppliers: [{ vendor: "Example Supply", vendorId: 1, rows: [bto] }], vendors: [], unlinked: [], suppliesLow: [], restockOrders: [] };
  await open();
  const coveredRow = () => d.querySelector("#btoBody tr.bto-covered");
  ok("with “Use stock on hand first” the covered row is still listed, with its stand-in", !!coveredRow() && /3 free in Example maker shirt/.test(text(coveredRow())) && /0 ?covered by stock/.test(text(coveredRow())));
  ok("…nothing of it is ordered: 0 pieces, and no Copy list", /0 suppliers · 0 pieces/.test(text(d.getElementById("btoGrand"))) && !d.querySelector("#btoBody .bto-copy"));
  const t = w.blanksToOrderTotals_({ suppliers: [{ vendor: "Example Supply", rows: [Object.assign({}, bto, { standIns: [] })] }] }, true);
  ok("a covered row with no stand-in is still left out", t.suppliers.length === 0);
  w.__report488 = null;

  console.log("\n=== Choose garment: stock is said only for the color and size chosen ===");
  w.__choices488 = { name: "Dress Shirt", size: "M", qty: 2, general: { blankId: 1, name: "Black dress shirt", color: "Black", size: "M" }, current: null,
    choices: [{ blankId: 2, name: "Example maker shirt", standIn: true, match: 0, sizes: [{ color: "Black", size: "M", free: 0 }, { color: "Black", size: "L", free: 6 }] },
      { blankId: 3, name: "Other shirt", standIn: false, match: -1, sizes: [{ color: "White", size: "XS", free: 4 }] }] };
  await w.showChooseGarment_("club", "O-1", "1");
  await wait(() => !!d.getElementById("cgBlank"));
  const pickIn = (id, v) => { const el = d.getElementById(id); el.value = v; el.dispatchEvent(new w.Event("change")); };
  const note = () => text(d.getElementById("cgNote")), optionsOf = (id) => [...d.getElementById(id).querySelectorAll("option")].map(o => text(o)).join("|");
  ok("no count on the Garment list, and none before a garment is picked", !/free/.test(optionsOf("cgBlank")) && note() === "");
  pickIn("cgBlank", "2");
  ok("the line's own color and size is chosen for them: that combination's count, including 0", /Only 0 free in stock/.test(note()) && !/free/.test(optionsOf("cgSize")));
  pickIn("cgSize", "1");
  ok("another size: its own count", note() === "6 free in stock.");
  pickIn("cgBlank", "3");
  ok("a garment without the line's size: nothing chosen, no count", d.getElementById("cgSize").value === "" && note() === "");
  d.getElementById("cgSave").click();
  ok("…and saving asks for a color and size", text(d.getElementById("cgErr")) === "Pick a color and size.");
  w.__choices488 = null;

  finished = true;
})();
