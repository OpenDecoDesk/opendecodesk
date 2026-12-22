const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { createD1 } = require("./testlib/d1-shim.js");
const { asRole } = require("./testlib/roles");
const { JSDOM, ResourceLoader } = require("jsdom");

// Finding things in a long list (2026-11, usability review):
//   - Orders, a shop's Products, Manage catalog's shops, Users, Expenses, Abort reasons, Vendors, Transfers and
//     Threads each have a Search box (the Customers
//     page's markup: label "Search", type=search, aria-describedby naming the count line) that filters what's already
//     loaded, with "N of M shown" and "Nothing matches." when nothing is left — no request while typing
//   - Orders: the search works with the include boxes and Show more, and counts follow it (both one shop and All shops)
//   - Manage catalog draws its shops in lots of 50 with "Show more"; what came after the table (⚠ markers, publish
//     state) is on the rows drawn later too
//   - a record's name is a button that opens the same editor as its row's Edit button (which stays), on Manage
//     catalog, Products, Users, Expenses, Hoops, Locations, Categories, Graphics and Machines; plain text for a role
//     that may not edit
// Real SQL (sql.js) + real db.js, orders.js and admin.js (jsdom); Users answers are made up here. Invented data only.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + "\nreturn { insertOrder, createProduct };")();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/setupStatus.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'owner@test';\n" + require("./testlib/roles").adminAs() + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const copyVendorImage = async () => ({ ok: false });\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const sendOrderReceivedEmail = async () => false, sendPaymentConfirmedEmail = async () => false, sendCancellationEmail = async () => false, sendDesignVerificationEmail = async () => false, sendShippingPaymentEmail = async () => false, sendShippedEmail = async () => false, sendInvoiceEmail = async () => false;\n" +
  "const ensureOrgDomain = async () => ({}), getOrgDomainStatus = async () => ({ configured: false });\n" +
  dbSrc + "\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost;")();
let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log(label + ": " + !!cond); };
const hoursAgo = (n) => new Date(Date.now() - n * 3600000).toISOString();
const wait = async (fn, n = 400) => { for (let i = 0; i < n && !fn(); i++) await new Promise(x => setTimeout(x, 10)); return fn(); };
const pause = (ms) => new Promise(x => setTimeout(x, ms));

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  // 120 shops (s000…s119) and two with orders: acme (330 orders, one a hat order for Dana) and rec (5).
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t'), ('rec','rec','Rec League','t','t');`);
  for (let i = 0; i < 120; i++) d1._raw.run("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES (?, ?, ?, 't', 't')", ["s" + String(i).padStart(3, "0"), "sub" + i, (i === 77 ? "Harbor Rowing" : "Team " + i)]);
  for (let i = 0; i < 330; i++) await lib.insertOrder(d1, { orderId: "A" + String(i).padStart(3, "0"), orgId: "acme", customerName: i === 7 ? "Dana Fielding" : "Customer " + i,
    contact: i === 9 ? "zed@example.org" : "a" + i + "@example.com", placedAt: hoursAgo(1 + i * 0.2) },
    [{ productId: i === 12 ? "hat" : "cap", name: i === 12 ? "Bucket hat" : "Cap", type: "cap", size: "OSFA", qty: 1, unitPrice: 20 }]);
  for (let i = 0; i < 5; i++) await lib.insertOrder(d1, { orderId: "R" + String(i).padStart(3, "0"), orgId: "rec", customerName: "Member " + i, contact: "r" + i + "@example.com",
    placedAt: hoursAgo(2 + i) }, [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 1, unitPrice: 20 }]);
  d1._raw.run("UPDATE orders SET paid = 1, deliveredAt = ?, completedAt = ? WHERE orderId = 'A007'", [hoursAgo(1), hoursAgo(1)]);
  for (const [pid, name] of [["tee", "Classic tee"], ["hood", "Zip hoodie"], ["beanie", "Knit beanie"]])
    await lib.createProduct(d1, "acme", { productId: pid, type: pid === "beanie" ? "hat" : "shirt", name, pricingMode: "flat", flatPrice: 20, visible: true, images: [] });
  const call = async (body) => {
    const res = await api({ env: { DB: d1 }, waitUntil: () => {}, request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
  // Two expenses this year, from two vendors in the vendor list.
  for (const v of ["Thread Barn", "Hardware Co"]) d1._raw.run("INSERT INTO vendors (name, createdAt, updatedAt) VALUES (?, 't', 't')", [v]);
  const cats = (await call({ action: "listExpenseCategories" })).body.categories || [];
  const cat = cats.find(c => c.deductionType === "deductible") || cats[0];
  const today = new Date().toISOString().slice(0, 10);
  for (const [desc, vendor, amount] of [["Thread restock", "Thread Barn", 42.5], ["Shop vacuum", "Hardware Co", 129]]) {
    const r = await call({ action: "saveExpense", expense: { accountId: 2, date: today, description: desc, vendor, categoryId: cat && cat.id, amount } });
    if (r.status !== 200) console.log("saving an expense:", JSON.stringify(r.body));
  }

  // Users: /api/admin-users, answered here.
  const users = [{ id: 1, name: "Olive Owner", email: "olive@example.com", role: "admin", status: "active", passwordUsable: true },
    { id: 2, name: "Sam Stitcher", email: "sam@example.com", role: "production", status: "active", passwordUsable: true },
    { id: 3, name: "Pat Packer", email: "pat@example.com", role: "staff", status: "disabled", passwordUsable: true }];
  const roles = { roles: [{ key: "admin", name: "Admin", rank: 40 }, { key: "manager", name: "Manager", rank: 30 }, { key: "staff", name: "Back office", rank: 20 }, { key: "production", name: "Production", rank: 10 }], myRank: 40, myRole: "admin" };

  const adminJs = read("public/admin.js");
  const sent = [];
  class L extends ResourceLoader { fetch(url, o) { if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return super.fetch(url, o); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) { win.fetch = async (u, init) => { const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {}; sent.push(b);
      if (String(u).includes("/api/admin-users")) { const body = b.action === "listRoles" ? Object.assign({ status: "ok" }, roles) : { status: "ok", users, me: 1 };
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }; }
      const x = await call(b);
      return { ok: x.status < 400, status: x.status, json: async () => x.body, text: async () => JSON.stringify(x.body) }; }; } });
  const w = dom.window, d = w.document;
  w.CSS = { escape: (x) => String(x).replace(/[^a-zA-Z0-9_-]/g, "\\$&") };
  w.scrollTo = () => {}; w.HTMLElement.prototype.scrollIntoView = function () {};
  await pause(150);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "acme", name: "Example Club" }, { orgId: "rec", name: "Rec League" }];');
  const app = d.getElementById("app");
  const type = async (id, text) => { const el = d.getElementById(id); el.value = text; el.dispatchEvent(new w.Event("input", { bubbles: true })); await pause(w.eval("LIST_SEARCH_WAIT_MS_") + 60); };
  const countOf = (id) => (d.getElementById(id + "Count") || {}).textContent || "";
  const shownRows = (sel) => [...d.querySelectorAll(sel)].filter(tr => !tr.hidden);
  // The Customers page's markup, on every search box.
  const sameMarkup = (id) => { const el = d.getElementById(id), lab = el && el.closest("label");
    return !!el && el.type === "search" && !!lab && lab.classList.contains("cust-field") && lab.classList.contains("cust-search") && lab.querySelector("span").textContent === "Search" &&
      el.getAttribute("aria-describedby") === id + "Count" && d.getElementById(id + "Count").getAttribute("role") === "status"; };

  console.log("=== Orders, one shop: the search filters what's loaded ===");
  const drawn = () => new Set([...d.querySelectorAll("#adminPanel tbody tr[data-order]")].map(tr => tr.dataset.order));
  const summary = () => d.getElementById("ordSummaryBar").textContent.replace(/\s+/g, " ").trim();
  await w.renderAdminOrders(app, { orgId: "acme", name: "Example Club" });
  await wait(() => d.getElementById("ordSummaryBar"));
  ok("the filter bar has the Search box, the Customers page's markup", sameMarkup("ordQ"));
  ok("(329 open orders match, 300 drawn; the count line says how many there are)", drawn().size === 300 && /^329 orders/.test(summary()) && countOf("ordQ") === "329 orders");
  sent.length = 0;
  await type("ordQ", "dana");
  ok("a customer's name: Dana's order is completed, so with the include box off nothing matches", /Nothing matches/.test(d.getElementById("adminPanel").textContent) && countOf("ordQ") === "0 of 329 shown");
  ok("…without asking the server", !sent.length);   // it searches the summaries too: only drawing a match asks for it
  d.getElementById("ordIncludeCompleted").click();
  await wait(() => drawn().size === 1);
  ok("…Include completed shows it, still under the search; the count follows", [...drawn()].join() === "A007" && countOf("ordQ") === "1 of 330 shown" && /^1 order\b/.test(summary()));
  d.getElementById("ordIncludeCompleted").click();
  await wait(() => drawn().size !== 1);
  await type("ordQ", "A012");
  ok("an order number", [...drawn()].join() === "A012");
  await type("ordQ", "zed@example");
  ok("an email", [...drawn()].join() === "A009" && countOf("ordQ") === "1 of 329 shown");
  await type("ordQ", "bucket hat");
  ok("an item's name (every word must match)", [...drawn()].join() === "A012");
  await type("ordQ", "customer 2");
  ok("many matches: the summary and count follow the search, every order drawn has both words", drawn().size > 1 && [...d.querySelectorAll("#adminPanel tbody tr[data-order]")].every(tr => /Customer/.test(tr.textContent)) &&
    new RegExp("^" + drawn().size + " orders").test(summary()) && countOf("ordQ") === drawn().size + " of 329 shown" && !d.querySelector(".orders-cap-note"));
  await type("ordQ", "example.com");
  ok("a search matching more than 300 still draws 300, with Show more", drawn().size === 300 && /of 328 matching/.test((d.querySelector(".orders-cap-note") || {}).textContent || "") && countOf("ordQ") === "328 of 329 shown");
  sent.length = 0;
  await w.ordersShowMore_();
  ok("…Show more draws the rest of the matches, asking for no more than those", drawn().size === 328 && sent.length <= 1 && sent.every(b => b.action === "getOrdersByIds" && b.orderIds.length <= 28));
  ok("the typed search stays in the box through the redraws", d.getElementById("ordQ").value === "example.com");
  await type("ordQ", "");
  ok("clearing it: all 329 again, the first 300 drawn", drawn().size === 300 && /^329 orders/.test(summary()) && countOf("ordQ") === "329 orders");

  console.log("\n=== Orders, All shops: the same search, and the draw cap ===");
  await w.renderOrdersPage(app);
  await wait(() => d.querySelector("#adminPanel tbody tr[data-order]"));
  ok("All shops draws the newest 300 of 334, with Show more", drawn().size === 300 && /of 334 matching/.test((d.querySelector(".orders-cap-note") || {}).textContent || ""));
  await type("ordQ", "member");
  ok("a search across shops: Rec League's 5 members", drawn().size === 5 && [...drawn()].every(id => /^R/.test(id)) && countOf("ordQ") === "5 of 334 shown");
  await type("ordQ", "rec league");
  ok("…the shop's name matches too", drawn().size === 5);
  await type("ordQ", "nobody-here");
  ok("…and nothing: Nothing matches.", /Nothing matches/.test(d.getElementById("adminPanel").textContent) && drawn().size === 0);
  await type("ordQ", "zed");
  ok("opening an order from Home clears a search that would hide it", (w.openOrderFromDashboard_("acme", "A030", hoursAgo(7)), w._orderView.q === "" && d.getElementById("ordQ").value === ""));
  await wait(() => d.querySelector('tr[data-order="A030"]'));

  console.log("\n=== Manage catalog: search, and the first 50 shops with Show more ===");
  await w.renderAdminOrgList(app);
  await wait(() => d.querySelector("#orgListBody tr"));
  const orgRows = () => [...d.querySelectorAll("#orgListBody tr[data-org-row]")];
  ok("the Search box, the Customers page's markup", sameMarkup("orgQ"));
  ok("122 shops: the first 50 drawn, with Show 50 more", orgRows().length === 50 && /Show 50 more/.test(d.getElementById("orgListMore").textContent) && countOf("orgQ") === "122 shops");
  // The ⚠ markers and publish state come after the table: wait for them.
  await wait(() => d.querySelector("#orgListBody [data-publish-state] .pub-state"));
  d.getElementById("orgListMoreBtn").click();
  await wait(() => orgRows().length === 100);
  ok("Show more: 100 drawn, then Show 22 more", orgRows().length === 100 && /Show 22 more/.test(d.getElementById("orgListMore").textContent));
  ok("…the rows drawn later get the publish state too", !!d.querySelector('#orgListBody tr:nth-child(90) [data-publish-state] .pub-state'));
  d.getElementById("orgListMoreBtn").click();
  await wait(() => orgRows().length === 122);
  ok("…and all 122, no more button", orgRows().length === 122 && !d.getElementById("orgListMoreBtn"));
  // Back from a shop's Edit page: that shop's row is drawn even when it's past the first lot.
  w.eval('adminOrgs = Array.from({ length: 122 }, (_, i) => ({ orgId: "s" + i, name: "Shop " + i }));');
  w.adminSetWorkingShop_("s119");   // the menu bar's shop (set by opening its Edit page)
  await w.renderAdminOrgList(app);
  await wait(() => d.querySelector("#orgListBody tr"));
  ok("the shop last worked on is drawn too, in its place after the first 50", orgRows().length === 51 && orgRows()[50].dataset.orgRow === "s119" &&
    /Show 50 more/.test(d.getElementById("orgListMore").textContent));
  w.adminSetWorkingShop_("s0");
  await w.renderAdminOrgList(app);
  await wait(() => d.querySelector("#orgListBody tr"));
  await wait(() => d.querySelector("#orgListBody [data-publish-state] .pub-state"));
  for (let i = 0; i < 2; i++) { d.getElementById("orgListMoreBtn").click(); await pause(50); }
  await wait(() => orgRows().length === 122);
  sent.length = 0;
  await type("orgQ", "harbor");
  ok("a shop's name: one row, 1 of 122 shown, no request", orgRows().length === 1 && orgRows()[0].dataset.orgRow === "s077" && countOf("orgQ") === "1 of 122 shown" && !sent.length);
  await type("orgQ", "sub12");
  ok("its address too (sub12, sub120…)", orgRows().length >= 1 && orgRows().every(tr => /sub12/.test(tr.textContent)));
  await type("orgQ", "zzz");
  ok("nothing: the table goes, Nothing matches. shows", orgRows().length === 0 && !d.getElementById("orgQEmpty").hidden && d.getElementById("orgListWrap").hidden);
  await type("orgQ", "");
  ok("cleared: back to the first 50", orgRows().length === 50 && d.getElementById("orgQEmpty").hidden);
  const nameBtn = d.querySelector('#orgListBody tr[data-org-row="acme"] .list-name-link');
  ok("the shop's name is a button opening the same editor as Edit", !!nameBtn && nameBtn.tagName === "BUTTON" && nameBtn.dataset.adminAction === "goShopEdit_" && nameBtn.dataset.org === "acme" &&
    !!d.querySelector('#orgListBody tr[data-org-row="acme"] .stack-actions button[data-admin-action="goShopEdit_"]'));
  nameBtn.click();
  ok("…clicking it opens the shop's Edit page", /#catalog\/orgs\/acme\/edit$/.test(w.location.hash));

  console.log("\n=== A shop's Products ===");
  await w.renderProductList(app, "acme");
  await wait(() => d.querySelector("tr[data-product-row]"));
  ok("the Search box, the Customers page's markup", sameMarkup("prodQ"));
  const prodShown = () => shownRows("tr[data-product-row]").map(tr => tr.dataset.productRow);
  ok("(3 products)", prodShown().length === 3 && countOf("prodQ") === "3 products");
  await type("prodQ", "hood");
  ok("a name: one shown, the other section hidden", prodShown().join() === "hood" && countOf("prodQ") === "1 of 3 shown" &&
    d.querySelector('.prod-cat-section[data-category="hat"]').hidden && !d.querySelector('.prod-cat-section[data-category="shirt"]').hidden);
  await type("prodQ", "beanie");
  ok("an ID", prodShown().join() === "beanie");
  await type("prodQ", "nope");
  ok("nothing: Nothing matches.", prodShown().length === 0 && !d.getElementById("prodQEmpty").hidden);
  await w.renderProductListTable("acme", w._adminProductRegistry.acme);
  ok("a redraw (a move, Hide / Show) keeps the search", d.getElementById("prodQ").value === "nope" && prodShown().length === 0);
  await type("prodQ", "");
  const pName = d.querySelector('tr[data-product-row="tee"] .list-name-link');
  ok("the product's name is a button opening its editor, like Edit", !!pName && pName.dataset.adminAction === "goProductEdit_" && pName.dataset.product === "tee" && pName.textContent === "Classic tee");
  pName.click();
  ok("…clicking it opens the product's edit page", /#catalog\/orgs\/acme\/products\/tee\/edit$/.test(w.location.hash));

  console.log("\n=== Users ===");
  await w.renderUsers(app);
  await wait(() => d.querySelector("#usersTable tr[data-user]"));
  ok("the Search box, the Customers page's markup", sameMarkup("usersQ"));
  const userShown = () => shownRows("#usersTable tr[data-user]").map(tr => tr.dataset.user);
  await type("usersQ", "sam@");
  ok("an email", userShown().join() === "2" && countOf("usersQ") === "1 of 3 shown");
  await type("usersQ", "back office");
  ok("a role's name", userShown().join() === "3");
  await type("usersQ", "disabled");
  ok("the status", userShown().join() === "3");
  await type("usersQ", "nobody");
  ok("nothing: Nothing matches.", userShown().length === 0 && !d.getElementById("usersQEmpty").hidden);
  await type("usersQ", "");
  const uName = d.querySelector('#usersTable tr[data-user="2"] .list-name-link');
  ok("a user's name is a button opening the same form as Edit", !!uName && uName.dataset.adminAction === "usersEdit_" && uName.dataset.uid === "2");
  uName.click();
  ok("…clicking it fills the form with them", d.getElementById("userName").value === "Sam Stitcher" && /Edit Sam Stitcher/.test(d.getElementById("userFormTitle").textContent));

  console.log("\n=== Expenses ===");
  w.eval("adminFeatureOn_ = () => true;");
  await w.renderExpenses(app);
  await wait(() => d.querySelector("tr[data-expense-row]"));
  ok("the Search box, the Customers page's markup", sameMarkup("expQ"));
  const expShown = () => shownRows("tr[data-expense-row]").map(tr => tr.textContent);
  ok("(2 expenses this year)", expShown().length === 2 && countOf("expQ") === "2 expenses");
  await type("expQ", "hardware");
  ok("a vendor", expShown().length === 1 && /Shop vacuum/.test(expShown()[0]) && countOf("expQ") === "1 of 2 shown");
  await type("expQ", "42.50");
  ok("an amount", expShown().length === 1 && /Thread restock/.test(expShown()[0]));
  await type("expQ", "nothing like it");
  ok("nothing: Nothing matches.", expShown().length === 0 && !d.getElementById("expQEmpty").hidden);
  await type("expQ", "");
  const eName = [...d.querySelectorAll("tr[data-expense-row] .list-name-link")].find(b => b.textContent === "Shop vacuum");
  ok("an expense's description is a button opening it in the form, like Edit", !!eName && eName.dataset.adminAction === "expEdit_");
  eName.click();
  ok("…clicking it fills the form", d.getElementById("expDesc").value === "Shop vacuum" && d.getElementById("expFormTitle").textContent === "Edit expense");

  console.log("\n=== Abort reasons ===");
  await call({ action: "saveAbortReason", reason: { label: "Bobbin ran out", sortOrder: 50 } });
  const reasonCount = ((await call({ action: "listAbortReasons" })).body.reasons || []).length;
  await w.renderAbortReasons(app);
  await wait(() => d.querySelector("#arBody tr[data-reason-row]"));
  ok("the Search box, the Customers page's markup", sameMarkup("abrQ"));
  const reasonShown = () => shownRows("#arBody tr[data-reason-row]").map(tr => tr.textContent);
  ok("(every reason listed, counted)", reasonShown().length === reasonCount && countOf("abrQ") === reasonCount + " reasons");
  sent.length = 0;
  await type("abrQ", "bobbin");
  ok("a reason's label: one shown, N of M shown, no request", reasonShown().length === 1 && /Bobbin ran out/.test(reasonShown()[0]) && countOf("abrQ") === "1 of " + reasonCount + " shown" && !sent.length);
  await type("abrQ", "nothing like it");
  ok("nothing: the table goes, Nothing matches. shows", reasonShown().length === 0 && !d.getElementById("abrQEmpty").hidden && d.querySelector("#arBody table").hidden);
  await type("abrQ", "");
  ok("cleared: all of them again", reasonShown().length === reasonCount && d.getElementById("abrQEmpty").hidden && !d.querySelector("#arBody table").hidden);

  console.log("\n=== Vendors ===");
  const vbox = d.createElement("div"); d.body.appendChild(vbox);
  await w.mountVendorManager_(vbox);
  await wait(() => vbox.querySelector("tr[data-vendor-row]"));
  ok("the Search box, the Customers page's markup", sameMarkup("vdQ"));
  const vendorShown = () => shownRows("tr[data-vendor-row]").map(tr => tr.textContent);
  const vendorCount = vbox.querySelectorAll("tr[data-vendor-row]").length;
  ok("(the vendors listed, counted)", vendorCount >= 2 && countOf("vdQ") === vendorCount + " vendors");
  await type("vdQ", "barn");
  ok("a vendor's name", vendorShown().length === 1 && /Thread Barn/.test(vendorShown()[0]) && countOf("vdQ") === "1 of " + vendorCount + " shown");
  await type("vdQ", "nothing like it");
  ok("nothing: Nothing matches.", vendorShown().length === 0 && !d.getElementById("vdQEmpty").hidden);
  await type("vdQ", "");
  ok("cleared: all of them again", vendorShown().length === vendorCount && d.getElementById("vdQEmpty").hidden);
  vbox.remove();

  console.log("\n=== Transfers ===");
  for (const [name, description] of [["Left chest logo", "Club crest, 3 in"], ["Back number", "Team numbers"], ["Sleeve hit", ""]])
    await call({ action: "saveTransfer", transfer: { name, description } });
  await w.renderTransfers(app);
  await wait(() => d.querySelector("#trBody tr[data-transfer-row]"));
  ok("the Search box, the Customers page's markup", sameMarkup("trQ"));
  const trShown = () => shownRows("#trBody tr[data-transfer-row]").map(tr => tr.textContent);
  ok("(3 transfers)", trShown().length === 3 && countOf("trQ") === "3 transfers");
  await type("trQ", "back");
  ok("a name", trShown().length === 1 && /Back number/.test(trShown()[0]) && countOf("trQ") === "1 of 3 shown");
  await type("trQ", "crest");
  ok("a description", trShown().length === 1 && /Left chest logo/.test(trShown()[0]));
  await type("trQ", "nothing like it");
  ok("nothing: the table goes, Nothing matches. shows", trShown().length === 0 && !d.getElementById("trQEmpty").hidden && d.querySelector("#trBody table").hidden);
  await type("trQ", "");
  ok("cleared: all 3 again", trShown().length === 3 && d.getElementById("trQEmpty").hidden);

  console.log("\n=== Threads ===");
  for (const [brand, code, name] of [["Madeira", "1801", "Snow White"], ["Madeira", "1800", "Black"], ["Isacord", "0015", "White"]])
    await call({ action: "saveThread", thread: { brand, code, name, type: "Polyneon", weight: "40", colorHex: "ffffff" } });
  await w.renderThreadCatalog(app);
  await wait(() => d.querySelector("#thrBody tbody tr"));
  ok("the Search box, the Customers page's markup", sameMarkup("thrQ"));
  const thrShown = () => [...d.querySelectorAll("#thrBody tbody tr")].map(tr => tr.textContent);
  ok("(3 threads)", thrShown().length === 3 && countOf("thrQ") === "3 threads");
  sent.length = 0;
  await type("thrQ", "madeira black");
  ok("a brand and a name (every word must match), no request", thrShown().length === 1 && /1800/.test(thrShown()[0]) && countOf("thrQ") === "1 of 3 shown" && !sent.length);
  await type("thrQ", "0015");
  ok("a code", thrShown().length === 1 && /White/.test(thrShown()[0]));
  await type("thrQ", "nothing like it");
  ok("nothing: Nothing matches.", thrShown().length === 0 && !d.getElementById("thrQEmpty").hidden);
  await type("thrQ", "");
  ok("cleared: all 3 again", thrShown().length === 3 && d.getElementById("thrQEmpty").hidden && countOf("thrQ") === "3 threads");

  console.log("\n=== Catalog lists: the name opens the editor too ===");
  const btn = w.listNameBtnHtml_("Big hoop", 'data-hid="4" data-admin-action="hoopEdit_"', "production.hoops:edit", "Edit this hoop");
  ok("listNameBtnHtml_: a button carrying Edit's attributes", /^<button type="button" class="list-name-link" data-hid="4" data-admin-action="hoopEdit_" title="Edit this hoop">Big hoop<\/button>$/.test(btn));
  w.eval(asRole("production"));
  ok("…plain text for a role that may not edit (so the name never disappears with the Edit button)", w.listNameBtnHtml_("Big hoop", "", "catalog.graphics:edit") === "Big hoop");
  w.eval(asRole(null));
  // [list, the name's call, its Edit button as drawn]
  for (const [what, name, edit] of [
    ["hoops", 'listNameBtnHtml_(escapeHtml(h.name), `data-hid="${h.id}" data-admin-action="hoopEdit_"`, "production.hoops:edit"', 'data-hid="${h.id}" data-need="production.hoops:edit" data-admin-action="hoopEdit_">Edit</button>'],
    ["locations", 'listNameBtnHtml_(escapeHtml(l.name), `data-loc-edit="${l.id}"`, "catalog.locations:edit"', 'data-loc-edit="${l.id}" data-need="catalog.locations:edit">Edit</button>'],
    ["categories", 'listNameBtnHtml_(escapeHtml(c.name), `data-pc-edit="${escapeHtml(c.key)}"`, "catalog.categories:edit"', 'data-pc-edit="${escapeHtml(c.key)}" data-need="catalog.categories:edit">Edit</button>'],
    ["graphics", 'listNameBtnHtml_(escapeHtml(g.name), `data-gid="${g.id}" data-admin-action="graphicEdit_"`, "catalog.graphics:edit"', 'data-gid="${g.id}" data-need="catalog.graphics:edit" data-admin-action="graphicEdit_">Edit</button>'],
    ["machines", 'listNameBtnHtml_(escapeHtml(m.name), `data-mid="${m.id}" data-admin-action="machineEdit_"`, "production.machines:edit"', 'data-mid="${m.id}" data-need="production.machines:edit" data-admin-action="machineEdit_">Edit</button>']])
    ok(what + ": the name is a button with the Edit button's record, action and permission, and Edit stays", adminJs.includes(name) && adminJs.includes(edit));
  // Locations, live: the name opens the same window as Edit.
  const box = d.createElement("div"); d.body.appendChild(box);
  await w.mountLocationManager_(box);
  await wait(() => box.querySelector("[data-loc-edit]"));
  const lName = box.querySelector(".list-name-link[data-loc-edit]");
  ok("Locations: the name is a button with Edit's data-loc-edit", !!lName && lName.dataset.locEdit === box.querySelector(".admin-btn[data-loc-edit]").dataset.locEdit);
  lName.click();
  await wait(() => d.querySelector(".inv-modal, [role=dialog]"));
  ok("…clicking it opens the location's window", !!d.querySelector(".inv-modal, [role=dialog]"));

  if (failed) { console.log("\n" + failed + " check(s) failed"); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error(e); console.log("test476 crashed: false"); process.exit(1); });
