// The order optimizer on Blanks to order: which stand-ins (migrations/0134) fill the open orders for the lowest landed
// price — the vendors' prices plus each vendor's shipping (its flat rate, or nothing once its free shipping is reached).
//   * every combination's total is what Blanks to order itself comes to once those garments are picked, stock on hand,
//     restock, blanks with no stand-ins and a garment that fills two blanks included;
//   * garments that can't be used are left out and say why; an unknown shipping charge is never called the lowest;
//   * a garment already picked stays unless asked; each size can have its own; too many combinations are capped, and said;
//   * the window, and no prices without the role. The vendor form says Flat-rate.
// Real db.js + orders.js on sql.js with every migration; the admin page in jsdom. Invented shops, garments, vendors.
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { JSDOM, ResourceLoader } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
// A role that can look at Blanks to order but not at costs (every built-in role that opens it can change it).
const looks = { ...roles.DEFAULT_ROLES.staff, key: "looks", name: "Looks", permissions: { menus: {}, items: {}, fns: { "inventory.blankorder": "read" }, costsApart: true } };
roles.DEFAULT_ROLES.looks = looks;
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/^import "[^"\n]+";\n/gm, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + "\nreturn { createBlank, updateBlank, createProduct, setBlankLink, insertOrder, getOrderById, setLineBlank, listVendors };")();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/promostandards.js")) + "\n" + strip(read("functions/_lib/vendorCredentials.js")) + "\n" + strip(read("functions/_lib/vendorLog.js")) + "\n" + strip(read("functions/_lib/supplierOrders.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + `\nDEFAULT_ROLES.looks = ${JSON.stringify(looks)};\n` +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(DEFAULT_ROLES[request.headers.get('x-role') || 'admin'] || null, need === 'staff' ? '*' : need) ? null : new Response(JSON.stringify({ status: 'error' }), { status: 403 });\n" +
  "const adminActor = () => 'owner@test'; " + roles.adminAs({ roleFrom: "request.headers.get('x-role') || 'admin'" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null; const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
const wait = async (fn, n = 300) => { for (let i = 0; i < n && !fn(); i++) await new Promise(r => setTimeout(r, 10)); return fn(); };

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1);");
  const call = async (body, role = "admin") => { const res = await api({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => ({ key: "x", ...body }), headers: { get: (h) => h.toLowerCase() === "x-role" ? role : null } } });
    return { status: res.status, body: JSON.parse(await res.text()) }; };
  const vendor = (v) => call({ action: "saveVendor", vendor: { forBlanks: true, ...v } });
  await vendor({ name: "Alpha Supply", over: "100", pickup: { label: "", price: "12" } });
  await vendor({ name: "Beta Blanks", noFreeShipping: true, pickup: { label: "Ground", price: "8" } });
  ok("a flat rate with no name is called Flat rate", (await lib.listVendors(d1)).find(v => v.name === "Alpha Supply").pickup.label === "Flat rate");
  const blank = async (name, vendorName, color, sizes, standsInForIds) => (await lib.createBlank(d1, { name, vendor: vendorName, color, productType: "shirt", ...(standsInForIds ? { standsInForIds } : {}) },
    sizes.map(([size, vendorPrice, quantity = 0, reorderPoint]) => ({ size, vendorPrice, quantity, ...(reorderPoint ? { reorderPoint } : {}) })))).id;
  const dress = await blank("Dress shirt", "Alpha Supply", "Black", [["M", 10], ["L", 10, 1]]);
  const polo = await blank("Polo", "Alpha Supply", "Navy", [["M", 11]]);
  const plain = await blank("Plain tee", "Alpha Supply", "White", [["M", 5]]);
  const maker = await blank("Maker shirt", "Beta Blanks", "Black", [["M", 9], ["L", 9]], [dress]);
  const both = await blank("Either shirt", "Beta Blanks", "Black", [["M", 9.25, 3, 2], ["L", 9.5]], [dress, polo]);
  await blank("No maker", "", "Black", [["M", 4], ["L", 4]], [dress]);
  await blank("Small only", "Beta Blanks", "Black", [["M", 1]], [dress]);
  for (const [id, b, color, sizes] of [["dress", dress, "Black", ["M", "L"]], ["polo", polo, "Navy", ["M"]], ["plain", plain, "White", ["M"]]]) {
    await lib.createProduct(d1, "club", { productId: id, type: "shirt", name: id, pricingMode: "sized", sizePricing: Object.fromEntries(sizes.map(z => [z, 30])), visible: true, noDesignNeeded: true });
    for (const z of sizes) await lib.setBlankLink(d1, "club", id, "", z, b, color, z);
  }
  const line = (productId, size, qty) => ({ productId, name: productId, type: "shirt", size, qty, unitPrice: 30, lineTotal: 30 * qty });
  await lib.insertOrder(d1, { orderId: "A-1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: "2026-05-01T12:00:00.000Z", paid: true }, [line("dress", "M", 3), line("dress", "L", 2), line("plain", "M", 4)]);
  await lib.insertOrder(d1, { orderId: "A-2", orgId: "club", customerName: "Sam Example", contact: "sam@example.com", placedAt: "2026-05-02T12:00:00.000Z", paid: true }, [line("polo", "M", 4)]);
  d1._raw.exec("UPDATE orders SET paid = 1");
  const itemId = Object.fromEntries((await Promise.all(["A-1", "A-2"].map(o => lib.getOrderById(d1, o)))).flatMap(o => o.items.map(i => [i.productId + i.size, [o.orderId, i.id]])));
  const report = async (role) => (await call({ action: "getBlanksToOrder" }, role)).body;

  // The admin page.
  const adminJs = read("public/admin.js");
  class L extends ResourceLoader { fetch(url, o) { return url.includes("/admin.js") ? Promise.resolve(Buffer.from(adminJs)) : super.fetch(url, o); } }
  let down = false;
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: ADMIN_ORIGIN + "/#inventory", pretendToBeVisual: true,
    beforeParse(win) { win.CSS = win.CSS || { escape: String }; win.fetch = async (url, init) => {
      if (String(url).includes("/api/orders")) { if (down) throw new Error("offline"); const x = await call(JSON.parse(init.body)); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
      return { ok: true, status: 200, json: async () => ({ status: "admin" }) }; }; } });
  const w = dom.window, d = w.document;
  await new Promise(r => setTimeout(r, 150));
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; adminMe = { role: "admin", name: "A", email: "a@x" };');
  const O = { useStock: true, includeRestock: true, edits: {}, shipping: {} };
  const name = (r, c) => r.units.map((u, i) => u.options[c.pick[i]].name).join(" + ");

  console.log("=== Every combination is what the page comes to once picked ===");
  const base = await report();
  // The page's own total: its rows at the vendors' prices, and each vendor's shipping.
  const pageTotal = (rep, o) => w.blanksToOrderTotals_(rep, o.useStock, o.includeRestock, o.edits).suppliers.filter(s => s.rows.length)
    .reduce((t, s) => t + s.orderCents + w.pickupFeeCents_(s.pickup, s.freeShipping, s.orderCents, s.qty), 0);
  for (const o of [O, { ...O, bySize: true }, { ...O, useStock: false }, { ...O, includeRestock: false }]) {
    const r = w.optimizeStandIns_(base, o), off = [];
    for (const c of r.combos) {
      const picks = r.units.flatMap((u, i) => u.lines.map((l, j) => [l.general, u.options[c.pick[i]].keys[j]]));
      const set = async (undo) => { for (const [general, key] of picks) {
        const [g, , z] = general.split("\u0001"), [b, color, size] = key.split("\u0001");
        await lib.setLineBlank(d1, ...itemId[(Number(g) === dress ? "dress" : "polo") + z], undo ? null : { blankId: Number(b), color, size });
      } };
      await set(false);
      const real = pageTotal(await report(), o);
      if (real !== c.total) off.push(`${name(r, c)}: said ${c.total}, page ${real}`);
      await set(true);
    }
    const label = (o.bySize ? "size by size" : "one garment a blank") + (o.useStock ? "" : ", stock not used") + (o.includeRestock ? "" : ", no restock");
    ok(`${label}: all ${r.combos.length} totals match${off.length ? " (" + off.join("; ") + ")" : ""}`, r.combos.length === r.possible && r.combos.length >= 6 && !off.length);
    ok("…cheapest first, and one of them is the list as it is now", r.combos.every((c, i) => !i || c.total >= r.combos[i - 1].total) && r.now && r.now.total === pageTotal(base, o));
  }
  let r = w.optimizeStandIns_(base, O);
  ok("a garment with no vendor and one that lacks a size are left out, and say why", /has no vendor/.test(r.leftOut.find(x => x.name === "No maker").why) && /doesn't come in Black L/.test(r.leftOut.find(x => x.name === "Small only").why));
  const sized = w.optimizeStandIns_(base, { ...O, bySize: true });
  ok("…size by size, the one that lacks L is used for M", sized.combos.some(c => /Small only/.test(name(sized, c))));

  console.log("\n=== Shipping decides ===");
  const synth = (general, other, ship) => { const k = (b) => `${b}\u0001Black\u0001M`, row = (blankId, blank, vendor, price) => ({ blankId, blank, vendor, color: "Black", size: "M", needed: blankId === 1 ? 10 : 0, reserved: 0, onHand: 0, price, vendorPrice: null });
    const a = row(1, "General", "Alpha", general), b = row(2, "Other", "Beta", other);
    return { suppliers: [{ vendor: "Alpha", rows: [a], ...ship.Alpha }], standInChoices: { stock: { [k(1)]: a, [k(2)]: b }, shipping: ship, lines: [{ general: k(1), now: k(1), qty: 10, orders: ["X"], fills: [{ blankId: 1, key: k(1) }, { blankId: 2, name: "Other", key: k(2) }] }] } }; };
  r = w.optimizeStandIns_(synth(10, 9.5, { Alpha: { freeShipping: { overCents: 10000, minQty: null } }, Beta: { freeShipping: null, pickup: { price: 9.99 } } }), O);
  ok("a dearer garment that ships free beats a cheaper one that doesn't", name(r, r.combos[0]) === "General" && r.combos[0].total === 10000 && r.combos[1].total === 10499);
  r = w.optimizeStandIns_(synth(10, 5, { Alpha: { freeShipping: { overCents: 10000, minQty: null } }, Beta: { freeShipping: { overCents: 20000, minQty: null } } }), O);
  ok("a shipping charge nobody has given isn't taken for free: that option comes after the known ones", name(r, r.combos[0]) === "General" && r.combos[1].unknown.join() === "Beta" && r.combos[1].total === 5000);
  r = w.optimizeStandIns_(synth(10, 5, { Alpha: { freeShipping: { overCents: 10000 } }, Beta: {} }), { ...O, shipping: { Beta: 1000 } });
  ok("…until one is typed", name(r, r.combos[0]) === "Other" && r.combos[0].total === 6000);

  console.log("\n=== What can't be changed, bought or told apart ===");
  const one = synth(10, 5, { Alpha: { pickup: { price: 5 } }, Beta: { pickup: { price: 5 } } }), other = one.standInChoices.stock["2\u0001Black\u0001M"];
  Object.assign(other, { vendor: "", price: 0, onHand: 10, reorderPoint: 10 });
  r = w.optimizeStandIns_(one, O);
  ok("a garment in stock whose restock has no vendor or price isn't called the lowest", name(r, r.combos[0]) === "General" && r.combos[1].short === 10 && r.combos[1].total === 0);
  ok("…without restock it costs nothing and is", name(w.optimizeStandIns_(one, { ...O, includeRestock: false }), { pick: [1] }) === "Other" && w.optimizeStandIns_(one, { ...O, includeRestock: false }).combos[0].total === 0);
  const twins = synth(10, 5, { Alpha: {}, Beta: {} }); twins.standInChoices.lines[0].fills[1].name = "General";
  ok("two garments with one name are told apart by vendor", w.optimizeStandIns_(twins, O).units[0].options.map(x => x.name).join() === "General (Alpha),General (Beta)");
  const odd = synth(10, 5, { Alpha: { pickup: { price: 5 } } });
  odd.standInChoices.stock["2\u0001Black\u0001M"].vendor = "constructor";
  ok("a vendor with an odd name has no shipping charge either", w.optimizeStandIns_(odd, O).combos.find(c => c.pick[0] === 1).unknown.join() === "constructor");

  console.log("\n=== Too many combinations ===");
  const big = { suppliers: [], standInChoices: { stock: {}, shipping: { A: { freeShipping: { overCents: 50000 }, pickup: { price: 15 } }, B: { pickup: { price: 9 } }, C: { freeShipping: { overCents: 20000 }, pickup: { price: 20 } } }, lines: [] } };
  for (let u = 0; u < 9; u++) { const fills = [0, 1, 2, 3].map(x => { const id = u * 10 + x + 1, key = `${id}\u0001\u0001M`; big.standInChoices.stock[key] = { blankId: id, blank: "G" + id, vendor: "ABC"[(u + x) % 3], color: "", size: "M", needed: x ? 0 : 6, reserved: 0, onHand: 0, price: 5 + (u * 7 + x * 5) % 11 / 2, vendorPrice: null }; return { blankId: id, name: "G" + id, key }; });
    big.standInChoices.lines.push({ general: fills[0].key, now: fills[0].key, qty: 6, orders: ["X"], fills }); }
  const t0 = Date.now(); r = w.optimizeStandIns_(big, O);
  ok(`262,144 combinations: 5,000 are priced, in ${Date.now() - t0} ms, and it says how many there are`, r.possible === 262144 && r.combos.length === 5000 && Date.now() - t0 < 15000);
  // The true lowest: per set of vendors used, goods are independent, so a plain table over (cents at A, cents at C) finds it.
  let at = new Map([["0,0,0,0", 0]]);
  r.units.forEach((u) => { const next = new Map(); for (const k of at.keys()) { const [a, b, c] = k.split(",").map(Number); for (const x of u.options) { const row = big.standInChoices.stock[x.keys[0]], n = Math.round(row.price * 100) * 6, v = { A: 0, B: 0, C: 0 }; v[row.vendor] = n; next.set([a + v.A, b + v.B, c + v.C].join(), 1); } } at = next; });
  const low = Math.min(...[...at.keys()].map(k => { const [a, b, c] = k.split(",").map(Number); return a + b + c + (a && a < 50000 ? 1500 : 0) + (b ? 900 : 0) + (c && c < 20000 ? 2000 : 0); }));
  ok(`…and here the lowest one is among them (${r.combos[0].total} of ${low})`, r.combos[0].total === low);

  console.log("\n=== Garments already picked ===");
  await lib.setLineBlank(d1, ...itemId.dressM, { blankId: maker, color: "Black", size: "M" });
  const picked = await report();
  r = w.optimizeStandIns_(picked, O);
  ok("a picked line stays as picked", r.pickedPieces === 3 && r.units[0].qty === 2 && r.now.total === pageTotal(picked, O));
  r = w.optimizeStandIns_(picked, { ...O, repick: true });
  ok("…unless asked: then it's open again, and what is picked now is one of the combinations", r.pickedPieces === 0 && r.units[0].qty === 5 && r.now.total === pageTotal(picked, O) && /As picked now/.test(name(r, r.now)));
  await lib.setLineBlank(d1, ...itemId.dressM, null);

  d1._raw.exec(`UPDATE order_items SET manufacturedQty = 1 WHERE id = ${itemId.dressL[1]}`);
  const begun = await report();
  r = w.optimizeStandIns_(begun, O);
  ok("a line with a piece made keeps its garment", r.startedPieces === 1 && r.units[0].qty === 3 && r.now.total === pageTotal(begun, O));
  d1._raw.exec("UPDATE order_items SET manufacturedQty = 0");

  console.log("\n=== The window ===");
  const app = d.getElementById("app");
  await w.renderBlanksToOrder(app);
  d.getElementById("btoOptimize").click();
  r = w.optimizeStandIns_(base, O);
  const top = [...d.querySelectorAll(".oo-top")], all = [...d.querySelectorAll(".oo-all")], usd = (c) => "$" + (c / 100).toFixed(2);
  ok("several options, the lowest first, each with what it costs over it", top.length === 5 && /Lowest/.test(top[0].textContent) && top[0].textContent.includes(usd(r.combos[0].total)) && top[1].textContent.includes("+" + usd(r.combos[1].total - r.combos[0].total)));
  ok("every combination considered is listed", all.length === r.combos.length && all.every((tr, i) => tr.textContent.includes(usd(r.combos[i].total))) && d.getElementById("ooLeft").textContent.includes("No maker"));
  const beta = d.querySelector('.oo-ship[data-vendor="Beta Blanks"]');
  ok("a vendor's flat rate is filled in", beta.value === "8.00");
  beta.value = "500"; beta.dispatchEvent(new w.Event("change"));
  ok("…a dearer one typed there changes the answer, in the same box", d.querySelector('.oo-ship[data-vendor="Beta Blanks"]') === beta && !/Beta Blanks/.test(d.querySelector(".oo-top").textContent));
  d.getElementById("ooSize").click();
  ok("size by size lists more", d.querySelectorAll(".oo-all").length > all.length);
  const open = async (rep) => { d.querySelectorAll(".admin-modal").forEach(m => m.querySelector("[data-modal-close]").click()); w.showOrderOptimizer_(rep, { ...O, restockEdits: {} }); return (d.getElementById("ooUnsure") || {}).textContent || ""; };
  ok("an option that would be lower but for a shipping charge nobody has given is pointed out", /1 combination could be lower still: shipping isn't known for Beta/.test(await open(synth(10, 5, { Alpha: { freeShipping: { overCents: 10000 } }, Beta: {} }))) &&
    await open(synth(10, 11, { Alpha: { freeShipping: { overCents: 10000 } }, Beta: {} })) === "");
  await w.renderBlanksToOrder(app);
  d.getElementById("btoOptimize").click();
  ok("a shipping charge typed before isn't kept for the next time", d.querySelector('.oo-ship[data-vendor="Beta Blanks"]').value === "8.00");
  d.querySelectorAll(".admin-modal").forEach(m => m.querySelector("[data-modal-close]").click());
  down = true; d.getElementById("btoRefresh").click(); await new Promise(res => setTimeout(res, 50)); d.getElementById("btoOptimize").click(); down = false;
  ok("a list that couldn't be loaded isn't compared from the last one", !d.querySelector(".oo-top"));
  ok("nothing was changed", d1.q("SELECT COUNT(*) AS n FROM order_items WHERE blankPickId IS NOT NULL")[0].n === 0);

  console.log("\n=== Roles, and the vendor form ===");
  const blind = JSON.stringify((await report("looks")).standInChoices);
  ok("no price or flat rate is sent to a role without costs", /Maker shirt/.test(blind) && !/"(price|vendorPrice|pickup)"/.test(blind) && /"price"/.test(JSON.stringify(base.standInChoices)));
  w.eval('adminPerms = { "inventory.blankorder": "read" };');
  await w.renderBlanksToOrder(app);
  ok("…nor is the button there", !d.getElementById("btoOptimize"));
  w.eval("adminPerms = null;");
  w.showVendorFormModal_(null, () => {});
  const box = d.getElementById("vfmPickup").closest("fieldset").textContent;
  ok("the vendor form says Flat-rate, with no pickup", /Flat-rate/.test(box) && !/pickup/i.test(box));
  const names = [...d.getElementById("vfmPickup").closest("form, .modal-overlay, body").querySelectorAll("label")].map(l => l.textContent.trim().replace(/\s+/g, " "));
  ok("only one field in the vendor form is called Name", names.filter(n => n === "Name").length === 1);
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); console.log("test802 crashed: false"); process.exit(1); });
