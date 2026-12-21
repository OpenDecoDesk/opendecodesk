process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The admin page for a role that isn't shown order money (orders.payments), next to one that is: the customer page, the
// order's invoice and receipt buttons, the design approval's link, and the Local sale window's Override price, invoice
// box and Reorder. The real admin.js and admin-customers.js, with fetch answered by the real orders.js held to the same
// role. (What the server sends and refuses is test550's.) Invented people and shops only.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

const none = Object.fromEntries(roles.PERM_FUNCTIONS.map(k => [k, "none"]));
const custom = (key, fns) => ({ key, name: key, rank: 20, builtIn: false, locked: false, permissions: { menus: {}, items: {}, costsApart: true, fns: { ...none, ...fns } } });
const sells = { "orders.details": "edit", "orders.stepsLate": "edit", "customers.records": "read", "orders.invoices": "edit" };
const ALL = { ...roles.DEFAULT_ROLES, seller: custom("seller", sells), clerk: custom("clerk", { ...sells, "orders.payments": "read" }) };
const LEVELS = Object.fromEntries(Object.entries(ALL).map(([k, r]) => [k, roles.effectivePermissions(r)]));

const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + "\nreturn { insertOrder, createProduct, getOrderById };")();
const api = new Function(["hostConfig", "http", "permissions", "catalogValidation"].map(f => strip(read("functions/_lib/" + f + ".js"))).join("\n") + `
  const ROLES551 = ${JSON.stringify(ALL)};
  const adminUser = () => ({ id: 1, email: "someone@example.test", role: globalThis.__role551, roleInfo: ROLES551[globalThis.__role551] });
  const adminCan = (request, fn, level) => permRank(effectiveLevel(adminUser().roleInfo, fn)) >= permRank(level || "read");
  const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(adminUser().roleInfo, need) ? null : jsonResponse({ status: "error", message: "Your role can't do this." }, 403);
  const adminActor = () => "someone@example.test";
  const rateLimited = async () => ({ blocked: false }), rateLimitResponse = () => null, invalidateCatalogVersionCache = () => {}, getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });
` + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t');`);
  await lib.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  const add = (id, day) => lib.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: day + "T15:00:00.000Z" },
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, unitPrice: 15 }, { productId: "__custom__", name: "Banner", type: "custom", size: "OSFA", qty: 1, unitPrice: 30 }]);
  await add("OWED-1", "2026-03-10"); await add("PAID-1", "2026-03-11"); await add("VOID-1", "2026-03-12");
  d1._raw.exec(`INSERT INTO order_payments (orderId, amountCents, method, kind, receivedAt, note) VALUES ('PAID-1', 6000, 'cash', 'payment', '2026-03-11T16:00:00Z', '');
    UPDATE orders SET paid = 1 WHERE orderId = 'PAID-1'; UPDATE orders SET voidedAt = '2026-03-13T15:00:00Z' WHERE orderId = 'VOID-1';`);
  const pat = d1.q("SELECT customerId c FROM orders WHERE orderId = 'OWED-1'")[0].c;
  const call = async (body) => {
    const res = await api({ env: { DB: d1, ROOT_DOMAIN: "example.com" }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: "https://admin.example.com/api/orders", json: async () => ({ key: "x", ...body }), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };

  const sent = [], toasts = [];
  class Loader extends ResourceLoader {
    fetch(url) { const n = (String(url).match(/\/(admin(?:-customers)?\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.fetch = async (url, init) => {
        const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (!String(url).includes("/api/orders")) return reply(200, { status: "ok", prefs: {} });
        sent.push(b);
        const x = await call(b);
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  await pause(150);
  await w.loadAdminScript();
  w.showToast = (m, bad) => toasts.push({ m: String(m), bad: !!bad });
  w.eval('adminKey = "cookie"; setAdminTimeZone_("UTC"); adminOrgs = [{ orgId: "club", name: "Example Club" }];');
  w.refreshOrderRows_ = () => {};
  const as = (role) => { globalThis.__role551 = role;
    w.eval(`adminMe = ${JSON.stringify({ role, id: 1, name: "Tester" })}; adminPerms = ${JSON.stringify(LEVELS[role])}; adminAreas = ${JSON.stringify(roles.PERMISSION_AREAS)};`); };
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";

  console.log("=== The customer page ===");
  for (const [role, pays] of [["staff", true], ["clerk", true], ["production", false], ["seller", false]]) {
    as(role);
    w.location.hash = "#customers"; await wait(() => d.querySelector("#custQ"));
    w.location.hash = "#customers/" + pat; await wait(() => d.querySelector("#custForm"));
    const page = d.getElementById("custPage"), heads = [...page.querySelectorAll("table.cust-table thead th")].slice(0, pays ? 7 : 4).map(text), rows = [...page.querySelectorAll("table.cust-table tbody tr")];
    const tiles = [...page.querySelectorAll(".cust-total")].map(text);
    ok(`${role}: three orders listed, voided one marked`, rows.length === 3 && /Voided/.test(text(rows[0])));
    ok(`${role}: every row has a cell under each heading`, rows.every(r => r.children.length === heads.length));
    if (pays) ok(`${role}: totals, and Total, Paid and Balance columns`, same(tiles, ["2Orders", "$120.00Spent", "$60.00Balance due"]) && same(heads, ["Order", "Shop", "Placed", "Total", "Paid", "Balance", "Status"]) && /not counted in the totals\./.test(text(page)));
    else {
      ok(`${role}: the number of orders only, and no money columns`, same(tiles, ["2Orders"]) && same(heads, ["Order", "Shop", "Placed", "Status"]));
      ok(`${role}: no amount, NaN or undefined anywhere, and the note speaks of the number of orders`, !/\$|NaN|undefined/.test(text(page)) && /not counted in the number of orders\./.test(text(page)));
    }
  }

  console.log("\n=== Invoice and receipt buttons ===");
  const DOCS = ["showSendInvoiceModal", "downloadOrderPdf_", "saveInvoicePdf_", "resendEmail"];
  const org = { orgId: "club", name: "Example Club", subdomain: "club" };
  const acts = async (role, id, more) => { as(role);
    const o = (await call({ action: "getOrdersByIds", org: "club", orderIds: [id] })).body.orders[0];
    return w.orderActionList_(org, { ...o, ...more }, false).filter(Boolean); };
  const docsOf = async (role, id, more) => (await acts(role, id, more)).map(a => a.act).filter(a => DOCS.includes(a)).sort();
  const INVOICED = { invoice: { sentAt: "2026-03-10T16:00:00Z", viewedAt: "" } };
  for (const role of ["admin", "manager", "staff", "clerk"]) {
    ok(`${role}: Send invoice, the PDF and Resend email on an order that's owed`, same(await docsOf(role, "OWED-1"), ["downloadOrderPdf_", "resendEmail", "showSendInvoiceModal"]));
    ok(`${role}: the receipt PDF and Resend email on a paid one`, same(await docsOf(role, "PAID-1"), ["downloadOrderPdf_", "resendEmail"]));
  }
  for (const role of ["production", "seller"]) {
    ok(`${role}: none of them, owed or paid`, same(await docsOf(role, "OWED-1"), []) && same(await docsOf(role, "PAID-1"), []));
    ok(`${role}: …but still when the invoice was sent`, (await acts(role, "OWED-1", INVOICED)).some(a => /Invoice sent 3\/10/.test(a.html)));
  }
  ok("the pickup email, which is no invoice, is still the seller's to send again", (await acts("seller", "PAID-1", { readyForPickupAt: "2026-03-12T15:00:00Z" })).some(a => a.act === "resendPickupEmail_"));
  w.oddDesktop = { saveInvoicePdf: async () => ({ ok: true }) };
  w.eval('siteEdition = "desktop";');
  ok("the desktop program: Save invoice PDF for Back office, not for Production or the seller",
    (await docsOf("staff", "PAID-1")).includes("saveInvoicePdf_") && same(await docsOf("production", "PAID-1"), []) && same(await docsOf("seller", "PAID-1"), []));
  w.eval('siteEdition = "";');

  console.log("\n=== The design approval's link ===");
  const cell = (v) => { const t = d.createElement("table"); t.innerHTML = "<tr>" + w.changeRequestCell({ orderId: "OWED-1", orgId: "club", status: "revision", respondedAt: "2026-03-13T15:00:00Z", customerNote: "Make it <b>blue</b>", ...v }, 1, org) + "</tr>"; return t; };
  ok("with the token: the date links to the customer's page", /\?verify=abc123$/.test(cell({ token: "abc123" }).querySelector("a").getAttribute("href")));
  ok("without it: the date and what the customer wrote, as text, and no link", !cell({}).querySelector("a, b") && /3\/13/.test(text(cell({}))) && /Make it <b>blue<\/b>$/.test(text(cell({}))));
  ok("…or the date alone when they wrote nothing", /3\/13(\/\d+)?$/.test(text(cell({ customerNote: "" }))));

  console.log("\n=== The Local sale window ===");
  const form = () => d.getElementById("localSaleForm"), f = (sel) => form().querySelector(sel);
  const shown = (el) => { for (let e = el; e && e !== d.body; e = e.parentElement) if (e.style.display === "none") return false; return !!el; };
  const pick = (v) => { f("#lsProduct").value = v; f("#lsProduct").dispatchEvent(new w.Event("change", { bubbles: true })); };
  const openWindow = async (role, opts) => { as(role); w.createLocalSale("club", opts); await wait(form); };
  const close = async () => { f(".admin-pass-cancel").click(); await wait(() => !form()); await pause(20); };
  for (const [role, price, invoice] of [["admin", true, true], ["staff", true, true], ["clerk", false, true], ["seller", false, false]]) {
    await openWindow(role); pick("cap");
    ok(`${role}: Override price ${price ? "shows" : "is hidden"} on a product; Email the customer an invoice ${invoice ? "shows" : "is hidden"}`, shown(f("#lsOverridePrice")) === price && shown(f("#lsInvoice")) === invoice);
    ok(`${role}: …and the price of the cap is there`, /\$20\.00/.test(text(f("#lsPricePreview"))));
    await close();
  }
  await openWindow("seller"); pick("cap");
  f("#lsPayment").value = "Cash"; sent.length = 0;
  form().dispatchEvent(new w.Event("submit", { cancelable: true }));
  await wait(() => !form());
  const made = d1.q("SELECT orderId FROM orders ORDER BY rowid DESC LIMIT 1")[0].orderId;
  ok("the seller records a sale at the shop's price", sent.some(b => b.action === "createLocalSale") && !/^(OWED|PAID|VOID)/.test(made) && (await lib.getOrderById(d1, made)).items[0].unitPrice === 20);

  await openWindow("clerk", { reorder: "OWED-1" });
  ok("a reorder for the clerk says which price changed, and fills in the custom item's", /1 changed since the original order: Cap \(was \$15\.00, now \$20\.00\)/.test(text(f("#lsReorderNote"))) && [...form().querySelectorAll('[data-f="customUnitPrice"]')][1].value === "30.00");
  await close();
  await openWindow("seller", { reorder: "OWED-1" });
  ok("…for the seller: today's prices, with nothing said about the old ones", text(f("#lsReorderNote")) === "Reordered from OWED-1. Prices are today's.");
  ok("…and the custom item's price is left empty to type, not $0", [...form().querySelectorAll('[data-f="customUnitPrice"]')][1].value === "" && [...form().querySelectorAll('[data-f="customDesc"]')][1].value === "Banner");
  f("#lsPayment").value = "Cash"; sent.length = 0;
  form().dispatchEvent(new w.Event("submit", { cancelable: true }));
  await pause(50);
  ok("…so it can't be recorded without one", !!form() && /Enter a valid price per unit/.test(text(f("#lsErr"))) && !sent.some(b => b.action === "createLocalSale"));
  await close();
  dom.window.close();
})();
