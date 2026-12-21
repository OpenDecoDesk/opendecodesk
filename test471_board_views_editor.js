process.env.TZ = "America/Chicago";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { storefrontPage } = require("./testlib/storefront-page");
const { autoConfirm } = require("./testlib/confirm");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { ordersSource } = require("./testlib/orders-source");

// Orders → Board → ⚙ Views (phase 12): public/admin-board-views.js, the window where board views are made, changed and
// given to roles, and its way in from Users → Roles ("Board views…"). The real admin.js and the views window in jsdom,
// with fetch routed to the real functions/api/orders.js over sql.js (a database with migrations/0124, and one without).
// Invented shops, orders and people only; the business is on America/Chicago and every date is fixed.
//   1. Who gets the window: orders.boardViews Edit and up; the Roles screen's link; loading the script once.
//   2. The list and the counts: built-ins, whose default each is, the board's cards or one getBoardOrders.
//   3. A view's columns: add, remove, reorder, steps by phase, facts, limits, folded, the checks before a Save.
//   4. Rows, order in a column, card fields, starting filters; warnings; boardColumnFor.
//   5. Saving: new, copy, column keys, Undo changes, unsaved changes asked about, the server's refusals.
//   6. Reset to default and Delete (Full only).
//   7. The Roles part: who has a view, one default per role, custom roles' names.
//   8. Edit without Full: no Roles, Delete or Reset, and a new view goes to the maker's own role.
//   9. A database before migrations/0124: the shipped views show, and saving says the database needs its update.
//  10. The board's ⚙ Views opens it on the board's view with the board's cards.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };

// The built-in roles, and one custom role: "Shop lead", Back office's rights plus board views at Edit (not Full).
const LEAD = Object.assign(JSON.parse(JSON.stringify(roles.DEFAULT_ROLES.staff)), { key: "lead", name: "Shop lead", rank: 25, builtIn: false, locked: false });
LEAD.permissions.fns["orders.boardViews"] = "edit";
const ROLES = Object.assign({}, roles.DEFAULT_ROLES, { lead: LEAD });
const LEVELS = Object.fromEntries(Object.entries(ROLES).map(([k, r]) => [k, roles.effectivePermissions(r)]));
globalThis.__ROLES = ROLES; globalThis.__LEVELS = LEVELS;
const whoIs = `const { adminUser, adminLevel, adminCan } = (() => {
  const ROLES = globalThis.__ROLES, LEVELS = globalThis.__LEVELS;
  const rank = (l) => l === "full" ? 3 : l === "edit" ? 2 : l === "read" ? 1 : 0;
  const adminUser = () => { const k = globalThis.__role; const r = typeof k === "string" && ROLES[k] ? ROLES[k] : null;
    return r ? { id: 1, email: k + "@example.test", name: r.name, role: k, roleInfo: r, pending: null, bootstrap: false } : null; };
  const adminLevel = (request, fn) => { const u = adminUser(); if (!u) return "none"; return u.roleInfo.locked && u.roleInfo.key === "admin" ? "full" : (LEVELS[u.role][fn] || "none"); };
  const adminCan = (request, fn, level) => rank(adminLevel(request, fn)) >= rank(level || "read");
  return { adminUser, adminLevel, adminCan };
})();`;

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js")), dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\nreturn { insertOrder, createProduct };")();
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/permissions.js")) + "\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => { const u = adminUser(request); return u && roleAllows(u.roleInfo, need) ? null : jsonResponse({ status: 'error', message: 'Your role can\\'t do this.' }, 403); };\n" +
  "const adminActor = () => globalThis.__actor || 'pat@example.com';\n" + whoIs + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  boardSrc + "\n" + viewsSrc + "\n" + dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" +
  strip(ordersSource()) + "\nreturn onRequestPost;")();

async function makeDb(upTo) {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006" && (!upTo || f < upTo)).sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, enabledPayments) VALUES
    ('acme','acme','Example Club','2026-10-01T12:00:00.000Z','2026-10-01T12:00:00.000Z','{"card":true}'),
    ('district','district','Example School District','2026-10-01T12:00:00.000Z','2026-10-01T12:00:00.000Z','{"card":true}');`);
  d1._raw.run("INSERT INTO roles (key, name, rank, builtIn, locked, permissions, createdAt, updatedAt) VALUES ('lead', 'Shop lead', 25, 0, 0, ?, '2026-10-01T12:00:00.000Z', '2026-10-01T12:00:00.000Z')",
    [JSON.stringify(LEAD.permissions)]);
  for (const org of ["acme", "district"]) await lib.createProduct(d1, org, { productId: "cap", type: "cap", name: "Cap", pricingMode: "flat", flatPrice: 20, visible: true });
  // Placed at the day's edges in Chicago (23:59 and 00:01 local).
  const add = (id, org, placedAt, extra = {}) => lib.insertOrder(d1, Object.assign({ orderId: id, orgId: org, customerName: "Customer " + id, contact: "pat@example.com",
    placedAt, shippingAddress: { name: "Pat", line1: "1 Main St", city: "Town", state: "OH", zip: "44000" } }, extra),
    [{ productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 3, unitPrice: 20 }]);
  const done = (id, cols) => d1._raw.run(`UPDATE orders SET paid = 1, ${cols.map(c => c + " = ?").join(", ")} WHERE orderId = ?`, [...cols.map(() => "2026-11-20T15:00:00.000Z"), id]);
  await add("NEW1", "acme", "2026-11-02T05:59:00.000Z");
  await add("NEW2", "district", "2026-11-02T06:01:00.000Z");
  await add("RUSH1", "acme", "2026-11-10T05:59:00.000Z", { dueDate: "2026-12-05" });
  d1._raw.run("UPDATE orders SET rushRequested = 1 WHERE orderId = 'RUSH1'");
  await add("DES1", "acme", "2026-11-12T06:01:00.000Z"); done("DES1", ["paidAt"]);
  await add("RUN1", "acme", "2026-11-13T05:59:00.000Z"); done("RUN1", ["digitizingCompleteAt", "blankOrderedAt", "blankReceivedAt"]);
  d1._raw.run("UPDATE order_items SET blankOrderedAt = '2026-11-20T15:00:00.000Z', blankReceivedAt = '2026-11-20T15:00:00.000Z' WHERE orderId = 'RUN1'");
  await add("QA1", "district", "2026-11-14T06:01:00.000Z"); done("QA1", ["digitizingCompleteAt", "blankOrderedAt", "blankReceivedAt", "manufacturedAt"]);
  return d1;
}

(async () => {
  const dbNew = await makeDb(null), dbOld = await makeDb("0124");
  let db = dbNew;
  const call = async (body) => {
    const x = await api({ env: { DB: db, TIMEZONE: "America/Chicago" }, waitUntil: (p) => p,
      request: { url: "https://admin.example.com/api/orders", json: async () => Object.assign({ key: "x" }, body), headers: { get: () => null } } });
    const text = await x.text();
    return { status: x.status, body: JSON.parse(text) };
  };
  const asServer = async (role, body) => { const was = globalThis.__role; globalThis.__role = role; try { return await call(body); } finally { globalThis.__role = was; } };

  // ---- The page --------------------------------------------------------------------------------------------------
  let sent = [], hook = null, usersReply = null, failScript = false, scriptLoads = 0;
  class Loader extends ResourceLoader {
    fetch(url) {
      const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1];
      if (n === "admin-board-views.js") { scriptLoads++; if (failScript) return Promise.reject(new Error("offline")); }
      return Promise.resolve(Buffer.from(n && /^admin(-board(-moves|-views)?)?\.js$/.test(n) ? read("public/" + n) : ""));
    }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script|offline/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
        if (u.includes("/api/admin-users")) { sent.push(Object.assign({ to: "admin-users" }, b)); const r = usersReply ? usersReply(b) : { status: 200, body: { status: "ok", roles: [] } }; return reply(r.status, r.body); }
        if (!u.includes("/api/orders")) return reply(200, { status: "ok", prefs: {} });
        sent.push(b);
        if (hook) { const h = await hook(b); if (h) return reply(h.status, h.body); }
        const x = await call(b);
        return reply(x.status, x.body);
      };
    } });
  const w = dom.window, d = w.document;
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";');
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "acme", name: "Example Club" }, { orgId: "district", name: "Example School District" }]) + ";");
  w.eval("window._decorationTypes = ['embroidery', 'dtf'];");
  const as = (role) => {
    globalThis.__role = role;
    if (role === "lead") w.eval(`adminMe = ${JSON.stringify({ role: "lead", id: 9, name: "Pat" })}; adminPerms = ${JSON.stringify(LEVELS.lead)}; adminAreas = ${JSON.stringify(roles.PERMISSION_AREAS)};`);
    else w.eval(roles.asRole(role, { id: 1, name: "Pat" }));
  };
  // Every message the page shows, as [text, isError].
  const toasts = [];
  const realToast = w.showToast;
  w.showToast = (m, err) => { toasts.push([String(m), !!err]); return realToast(m, err); };
  const lastToast = () => toasts.length ? toasts[toasts.length - 1] : ["", false];
  const asked = [];
  let answer = true;
  autoConfirm(w, (m) => { asked.push(m); return typeof answer === "function" ? answer(m) : answer; });

  const ov = () => [...d.querySelectorAll(".admin-modal")].find(m => m.querySelector("[data-bv-root]")) || null;
  const root = () => { const o = ov(); return o ? o.querySelector("[data-bv-root]") : null; };
  const $ = (sel) => { const r = root(); return r ? r.querySelector(sel) : null; };
  const $$ = (sel) => { const r = root(); return r ? [...r.querySelectorAll(sel)] : []; };
  const closeAll = () => d.querySelectorAll(".admin-modal").forEach(m => m.remove());
  const type = async (el, v) => { el.value = v; el.dispatchEvent(new w.Event("input", { bubbles: true })); await pause(5); };
  const tick = async (el, on) => { el.checked = on; el.dispatchEvent(new w.Event("change", { bubbles: true })); await pause(5); };
  const choose = async (el, v) => { el.value = v; el.dispatchEvent(new w.Event("change", { bubbles: true })); await pause(5); };
  const press = async (el, ms = 120) => { el.click(); await pause(ms); };
  const btn = (a) => $(`[data-bv="${a}"]`);
  const colEls = () => $$("fieldset.bv-col");
  const colLabels = () => $$('[data-bv="label"]').map(i => i.value);
  const stepBox = (ci, step) => $(`[data-bv="step"][data-col="${ci}"][value="${step}"]`);
  const preview = () => text($("[data-bv-preview]"));
  const listNames = () => $$(".bv-item .bv-item-name").map(text);
  const selected = () => text($(".bv-item.on .bv-item-name")) || text($(".bv-item.on"));
  const views = async (role = "admin") => (await asServer(role, { action: "listBoardViews" })).body.views;
  const open = async (opts) => { closeAll(); const p = w.openBoardViewsEditor(opts); await p; await pause(60); return p; };
  const sentOf = (action) => sent.filter(b => b.action === action);

  console.log("=== 1. Who gets the window ===");
  ok("the views window's script isn't loaded until it's needed", typeof w.openBoardViewsEditor === "undefined");
  // Users → Roles: the role's "Board views…" link.
  if (!d.getElementById("adminPanel")) { const p = d.createElement("div"); p.id = "adminPanel"; d.body.appendChild(p); }
  const rolesData = { myRank: 100, myLevels: LEVELS.admin, areas: [], everywhere: [],
    roles: ["admin", "manager", "staff", "production"].map(k => Object.assign({}, ROLES[k], { canEdit: k !== "admin", userCount: 1, permissions: ROLES[k].permissions || { menus: {}, items: {}, fns: {} } })) };
  const drawRoles = (key) => { w.eval(`_rolesData = ${JSON.stringify(rolesData)}; roleSelect_(${JSON.stringify(key)}, true); renderRolesTab_();`); return d.querySelector('#adminPanel [data-admin-action="roleBoardViews_"]'); };
  as("admin");
  let link = drawRoles("production");
  ok("Users → Roles, Production: the Orders board line has a Board views… button for that role", !!link && link.dataset.key === "production" &&
    /which views this role sees, and which one it opens on/.test(text(d.querySelector("#adminPanel .role-board-views"))));
  ok("Users → Roles, Admin: no Board views… (Admin sees every view and can't be changed)", !drawRoles("admin"));
  w.eval("roleNew_()");
  ok("Users → Roles, a role not saved yet: no Board views…", !d.querySelector('#adminPanel [data-admin-action="roleBoardViews_"]'));
  w.eval('adminPerms["orders.boardViews"] = "read";');
  ok("Users → Roles for someone with board views at Read: no Board views…", !drawRoles("production"));
  as("admin");
  failScript = true;
  link = drawRoles("production");
  await press(link, 200);
  ok("Board views… when the window's script can't load: says so, and nothing opens", lastToast()[0] === "Couldn't load the board views." && lastToast()[1] && !ov());
  failScript = false;
  link = drawRoles("production");
  await press(link, 50);
  await waitFor(() => $('[data-bv="roleHas"]'));
  ok("…pressed again, the script is fetched again and the window opens", scriptLoads === 2 && typeof w.openBoardViewsEditor === "function" && !!ov());
  ok("from a role: it opens on that role's default view (Production)…", selected() === "Production");
  ok("…on its Roles part, with that role's row marked", $('[data-bv="tab"][data-tab="roles"]').getAttribute("aria-selected") === "true" &&
    text($("tr.bv-hl th")) === "Production" && $('tr.bv-hl [data-bv="roleDefault"]').checked);
  await w.ensureBoardViewsEditor_();
  ok("the script is loaded once: later openings use it as it is", scriptLoads === 2);
  for (const role of ["production", "staff"]) {
    as(role); closeAll(); toasts.length = 0;
    await w.openBoardViewsEditor({});
    ok(`${role === "staff" ? "Back office" : "Production"} (board views at Read): "Your role can't change board views.", no window, nothing asked of the server`,
      lastToast()[0] === "Your role can't change board views." && lastToast()[1] && !ov());
  }

  console.log("\n=== 2. The list of views and the counts ===");
  as("admin"); sent = [];
  await open({});
  const builtIns = (await views()).filter(v => v.builtIn);
  ok("Admin: every view in the list, in the shipped order (" + listNames().join(", ") + ")",
    listNames().join("|") === builtIns.slice().sort((a, b) => a.sortOrder - b.sortOrder).map(v => v.name).join("|") && listNames().length === 6);
  ok("each built-in is tagged built-in", $$(".bv-item").every(b => /built-in/.test(text(b.querySelector(".bv-tag")))));
  ok("All steps says it opens first for Admin and Manager", /Opens first for Admin, Manager/.test(text($$(".bv-item")[0])));
  ok("Production says it opens first for Production", $$(".bv-item").some(b => /^Production/.test(text(b)) && /Opens first for Production/.test(text(b))));
  ok("with no view asked for it opens on the first in the list", selected() === "All steps" && $(".bv-item.on").getAttribute("aria-selected") === "true");
  ok("Full: a View and a Roles part, on View", $$('[data-bv="tab"]').length === 2 && $('[data-bv="tab"][data-tab="view"]').getAttribute("aria-selected") === "true");
  ok("opened without the board's cards: one getBoardOrders for the counts (closed orders for 30 days)", sentOf("getBoardOrders").length === 1 && sentOf("getBoardOrders")[0].closedDays === 30);
  await waitFor(() => /now/.test(text($('[data-bv-count="not-paid"]'))));
  const byCol = {};
  for (const o of (await asServer("admin", { action: "getBoardOrders", viewId: "all-steps", closedDays: 30 })).body.orders) byCol[o.column] = (byCol[o.column] || 0) + 1;
  const counts = Object.fromEntries($$("[data-bv-count]").map(el => [el.dataset.bvCount, text(el)]));
  ok("each column's count matches the server's own column for each order (" + JSON.stringify(counts) + ")",
    Object.keys(counts).length > 0 && Object.entries(counts).every(([k, t]) => t === ((byCol[k] || 0) === 1 ? "1 order now" : (byCol[k] || 0) + " orders now")) && counts["not-paid"] === "3 orders now");
  ok("All steps holds every open order: \"Every open order is on this view.\"", /Every open order is on this view\./.test(preview()));
  await open({ viewId: "payments" });
  ok("opened on a view by its key (Payments)", /Payment/.test(selected()));
  const prodId = (await views()).find(v => v.key === "production").id;
  await open({ viewId: prodId });
  ok("opened on a view by its id (Production)", selected() === "Production");
  await waitFor(() => /aren't on this view|isn't on this view/.test(preview()));
  const offProd = (await asServer("admin", { action: "getBoardOrders", viewId: "production", closedDays: 30 })).body.notOnView;
  ok("a view that leaves out open orders says how many, as the board would (" + offProd + ")", offProd > 1 && preview().includes(offProd + " open orders aren't on this view right now."));
  sent = [];
  await open({ orders: [{ step: "unpaid", orgId: "acme" }, { step: "made", orgId: "acme" }, { step: "completed", orgId: "acme" }] });
  ok("with the board's cards: no getBoardOrders, the counts are those cards'", sentOf("getBoardOrders").length === 0 && text($('[data-bv-count="not-paid"]')) === "1 order now" &&
    text($('[data-bv-count="made"]')) === "1 order now" && text($('[data-bv-count="ready"]')) === "0 orders now");
  w.eval('adminPerms["orders.details"] = "none";'); sent = [];
  await open({});
  ok("someone who can't read order details: no getBoardOrders, \"Counts show once the orders have loaded.\"", sentOf("getBoardOrders").length === 0 && /Counts show once the orders have loaded\./.test(preview()));
  as("admin");
  hook = (b) => b.action === "getBoardOrders" ? { status: 500, body: { status: "error", message: "Busy" } } : null;
  await open({}); await pause(50);
  ok("getBoardOrders refused: no counts, the same note", /Counts show once the orders have loaded\./.test(preview()) && $$("[data-bv-count]").every(el => text(el) === ""));
  hook = (b) => b.action === "listBoardViews" ? { status: 500, body: { status: "error", message: "The server is busy. Try again." } } : null;
  await open({});
  ok("listBoardViews refused: the window says why instead of a list", text(root()) === "The server is busy. Try again." && !$(".bv-list"));
  hook = (b) => b.action === "listBoardViews" ? { status: 200, body: { status: "ok", views: [], roles: [] } } : null;
  await open({});
  ok("no views at all: \"No views yet. Press + New.\", Copy off", /No views yet\. Press \+ New\./.test(text(root())) && btn("copy").disabled);
  hook = null;

  console.log("\n=== 3. A view's columns ===");
  as("admin"); sent = [];
  await open({ viewId: "all-steps" });
  const start = colLabels();
  ok("All steps' columns, each with its name in a box (" + start.join(", ") + ")", start.length === (await views()).find(v => v.key === "all-steps").definition.columns.length && start[0] === "Unpaid");
  ok("the first column can't move left, the last can't move right", btn("up").disabled && $$('[data-bv="down"]').pop().disabled && !$$('[data-bv="up"]')[1].disabled);
  ok("the steps are grouped by phase, design before blanks", $$(".bv-col")[0].querySelectorAll(".bv-phase-name").length === 6 &&
    [...$$(".bv-col")[0].querySelectorAll(".bv-phase-name")].map(text).join(",") === "Payment,Design,Blanks,Production,Out the door,Closed");
  ok("a step of a feature that's off says so: Waiting on garments (switched off)", /Waiting on garments \(switched off\)/.test(text(stepBox(0, "garmentsWaiting").closest("label"))));
  w.eval("applyFeatures_({ ownGarments: true, designVerification: false })");
  await press(btn("undo"));
  ok("…and not once Customer's garments is on; Proof to send is switched off instead", !/switched off/.test(text(stepBox(0, "garmentsWaiting").closest("label"))) &&
    /Proof to send \(switched off\)/.test(text(stepBox(0, "proofToSend").closest("label"))));
  w.eval("applyFeatures_({})");
  await press(btn("undo"));
  ok("nothing changed yet: closing asks nothing", (() => { asked.length = 0; ov().querySelector("[data-modal-close]").click(); return !ov() && asked.length === 0; })());
  await open({ viewId: "all-steps" });
  await press(btn("add"));
  ok("+ Add column: a new last column \"New column\" with no steps, its name box focused", colLabels().length === start.length + 1 && colLabels().pop() === "New column" &&
    d.activeElement === $$('[data-bv="label"]').pop() && colEls().pop().querySelectorAll('[data-bv="step"]:checked').length === 0);
  ok("…a new column has no count until it's saved with a key", text($$("[data-bv-count]").pop()) === "0 orders now");
  ok("…and the preview stops a Save: “New column” has no steps ticked.", /“New column” has no steps ticked\./.test(preview()));
  const last = colLabels().length - 1;
  await tick(stepBox(last, "readyToRun"), true);
  await tick(stepBox(last, "unpaid"), true);
  ok("ticking steps keeps them in the board's order (Unpaid before Ready to run, though ticked after)", JSON.stringify($$(`[data-bv="step"][data-col="${last}"]:checked`).map(i => i.value)) === JSON.stringify(["unpaid", "readyToRun"]) &&
    preview().indexOf("gets no Unpaid orders") >= 0 && preview().indexOf("gets no Unpaid orders") < preview().indexOf("gets no Ready to run orders"));
  ok("a step an earlier column already takes: “New column” gets no Unpaid orders: “Unpaid” comes first.", /“New column” gets no Unpaid orders: “Unpaid” comes first\./.test(preview()) &&
    /“New column” gets no Ready to run orders: “Ready to run” comes first\./.test(preview()));
  await choose($('[data-bv="fact"][data-col="0"][data-fact="rush"]'), "none");
  ok("a fact chosen: its column's summary says Only some orders (1) at once, without a redraw", text($$(".bv-where")[0].querySelector("summary")) === "Only some orders (1)");
  ok("once Unpaid takes only some orders (not rush), the warning for Unpaid goes", !/gets no Unpaid orders/.test(preview()) && /gets no Ready to run orders/.test(preview()));
  await choose($('[data-bv="fact"][data-col="0"][data-fact="late"]'), "all");
  await press($(`[data-bv="up"][data-col="${last}"]`));
  await press($(`[data-bv="down"][data-col="${last - 1}"]`));
  ok("drawn again, Only some orders is open and counts Must be and Must not be: (2)", /Only some orders \(2\)/.test(text($$(".bv-where")[0].querySelector("summary"))) && $$(".bv-where")[0].open &&
    $('[data-bv="fact"][data-col="0"][data-fact="rush"]').value === "none" && $('[data-bv="fact"][data-col="0"][data-fact="late"]').value === "all" && !$$(".bv-where")[1].open);
  await choose($('[data-bv="fact"][data-col="0"][data-fact="late"]'), "none");
  await choose($('[data-bv="fact"][data-col="0"][data-fact="rush"]'), "");
  ok("…one back to Either: (1) again", text($$(".bv-where")[0].querySelector("summary")) === "Only some orders (1)");
  await choose($('[data-bv="fact"][data-col="0"][data-fact="late"]'), "");
  ok("back to Either on every fact: the column takes every order again", /gets no Unpaid orders/.test(preview()) && text($$(".bv-where")[0].querySelector("summary")) === "Only some orders");
  await tick(stepBox(last, "unpaid"), false);
  await tick(stepBox(last, "completed"), true);
  ok("ticking Completed adds “Closed orders for (days)”", !!$(`[data-bv="num"][data-prop="closedDays"][data-col="${last}"]`));
  await type($(`[data-bv="num"][data-prop="closedDays"][data-col="${last}"]`), "91");
  ok("closed orders for 91 days: “New column”: closed orders show for 1 to 90 days.", /closed orders show for 1 to 90 days\./.test(preview()));
  await tick(stepBox(last, "completed"), false);
  ok("unticking the last closed step takes the field away, and its days with it", !$(`[data-bv="num"][data-prop="closedDays"][data-col="${last}"]`) && !/closed orders show/.test(preview()));
  const wipBox = () => $(`[data-bv="num"][data-prop="wip"][data-col="${last}"]`), ageBox = () => $(`[data-bv="num"][data-prop="agingDays"][data-col="${last}"]`);
  for (const [v, bad] of [["0", true], ["1000", true], ["2.5", true], ["999", false], ["1", false]]) {
    await type(wipBox(), v);
    ok(`a limit of ${v}: ${bad ? "“New column”: the limit is a whole number from 1 to 999." : "fine"}`, /the limit is a whole number from 1 to 999\./.test(preview()) === bad);
  }
  for (const [v, bad] of [["61", true], ["0", true], ["60", false]]) {
    await type(ageBox(), v);
    ok(`amber after ${v} days: ${bad ? "days before a card turns amber is 1 to 60." : "fine"}`, /days before a card turns amber is 1 to 60\./.test(preview()) === bad);
  }
  await type(wipBox(), "");
  ok("an emptied box means no limit", !/the limit/.test(preview()) && wipBox().value === "");
  await tick($(`[data-bv="collapsed"][data-col="${last}"]`), true);
  await type($(`[data-bv="label"][data-col="${last}"]`), "   ");
  ok("a column with no name: Column " + (last + 1) + " needs a name.", new RegExp("Column " + (last + 1) + " needs a name\\.").test(preview()));
  await type($(`[data-bv="label"][data-col="${last}"]`), "x".repeat(41));
  ok("a name over 40: Column " + (last + 1) + ": the name can be 40 characters at most.", new RegExp("Column " + (last + 1) + ": the name can be 40 characters at most\\.").test(preview()));
  await type($(`[data-bv="label"][data-col="${last}"]`), "Rush jobs");
  toasts.length = 0;
  // Reorder: the new column up one, then down again.
  await press($(`[data-bv="up"][data-col="${last}"]`));
  ok("▲ moves a column left; the focus stays on its ▲", colLabels()[last - 1] === "Rush jobs" && d.activeElement === $(`[data-bv="up"][data-col="${last - 1}"]`));
  await press($(`[data-bv="down"][data-col="${last - 1}"]`));
  ok("▼ moves it right again, to the end: ▼ is off there, so the focus goes to its name", colLabels()[last] === "Rush jobs" && $(`[data-bv="down"][data-col="${last}"]`).disabled &&
    d.activeElement === $(`[data-bv="label"][data-col="${last}"]`));
  await press($(`[data-bv="up"][data-col="${last}"]`));
  await press($(`[data-bv="up"][data-col="${last - 1}"]`));
  await press($(`[data-bv="down"][data-col="${last - 2}"]`));
  ok("…moved right but not to the end, the focus stays on its ▼", colLabels()[last - 1] === "Rush jobs" && d.activeElement === $(`[data-bv="down"][data-col="${last - 1}"]`));
  await press($(`[data-bv="down"][data-col="${last - 1}"]`));
  ok("…its settings went with it (Ready to run ticked, limit empty, amber after 60, folded up)", stepBox(last, "readyToRun").checked && ageBox().value === "60" &&
    $(`[data-bv="collapsed"][data-col="${last}"]`).checked);
  sent = [];
  await press(btn("save"), 200);
  const allSteps = (await views()).find(v => v.key === "all-steps");
  const saved = allSteps.definition.columns.slice(-1)[0];
  ok("Save view: “View saved.”, and the server has the new column", lastToast()[0] === "View saved." && !lastToast()[1] && sentOf("saveBoardView").length === 1 && sentOf("saveBoardView")[0].viewId === allSteps.id &&
    saved.label === "Rush jobs" && JSON.stringify(saved.steps) === '["readyToRun"]' && saved.agingDays === 60 && saved.collapsed === true && saved.wip === undefined);
  ok("…a column added and named Rush jobs gets its key from its name on Save (rush-jobs); the others keep theirs", saved.key === "rush-jobs" && allSteps.definition.columns[0].key === "not-paid" &&
    allSteps.definition.columns.map(c => c.key).join() === sentOf("saveBoardView")[0].definition.columns.map(c => c.key).join());
  ok("…the window reads the views again and stays on the view", sentOf("listBoardViews").length === 1 && selected() === "All steps" && colLabels().pop() === "Rush jobs");
  // Remove: ✕ off with one column; removing a column takes it away.
  await press($(`[data-bv="remove"][data-col="${colLabels().length - 1}"]`));
  ok("✕ removes a column", colLabels().length === start.length && !colLabels().includes("Rush jobs"));
  while (colLabels().length > 1) await press($('[data-bv="remove"][data-col="0"]'), 10);
  ok("the last column left can't be removed", btn("remove").disabled);
  while (colLabels().length < 12) await press(btn("add"), 10);
  ok("12 columns at most: + Add column turns off", btn("add").disabled && colEls().length === 12);
  ok("new columns get keys of their own (column, column-2, …)", (() => { const ks = $$("[data-bv-count]").map(e => e.dataset.bvCount); return new Set(ks).size === 12 && ks.includes("column") && ks.includes("column-2"); })());
  answer = true;
  await press(btn("undo"));
  ok("Undo changes: back to the saved view, nothing asked", colLabels().length === start.length + 1 && colLabels().pop() === "Rush jobs");

  console.log("\n=== 4. Rows, cards and starting filters ===");
  ok("Rows: None, Shop, Due date, Decoration, Rush, Payment, Customer", $$('[data-bv="lanes"] option').map(text).join(",") === "None,Shop,Due date,Decoration,Rush,Payment,Customer");
  ok("Order in a column: Due date, Order date, Days in step, Customer", $$('[data-bv="sort"] option').map(text).join(",") === "Due date,Order date,Days in step,Customer");
  const moneyNote = $$('[data-bv="card"]').filter(i => /only for roles that see payments/.test(text(i.closest("label")))).map(i => i.value);
  ok("On each card: Payment and Total say they're only for roles that see payments", moneyNote.join(",") === "payment,total");
  ok("Decoration filter: the shop's decoration types (Embroidery, DTF transfer)", $$('[data-bv="filter"][data-list="decorations"]').map(i => text(i.closest("label"))).join(",") === "Embroidery,DTF transfer");
  ok("Shops filter: both shops by name", $$('[data-bv="filter"][data-list="orgIds"]').map(i => text(i.closest("label"))).join(",") === "Example Club,Example School District");
  await type(btn("name"), "Every step");
  await type(btn("description"), "The whole shop, start to finish");
  await choose(btn("lanes"), "shop");
  await choose(btn("sort"), "aging");
  await tick($('[data-bv="card"][value="total"]'), true);
  await tick($('[data-bv="card"][value="aging"]'), false);
  await tick(btn("rushOnly"), true);
  await type(btn("dueWithin"), "366");
  ok("due within 366 days: Due within is 0 to 365 days.", /Due within is 0 to 365 days\./.test(preview()));
  await type(btn("dueWithin"), "7");
  await tick($('[data-bv="filter"][data-list="payment"][value="unpaid"]'), true);
  await tick($('[data-bv="filter"][data-list="payment"][value="net30"]'), true);
  await tick($('[data-bv="filter"][data-list="payment"][value="net30"]'), false);
  await tick($('[data-bv="filter"][data-list="decorations"][value="dtf"]'), true);
  await tick($('[data-bv="filter"][data-list="orgIds"][value="district"]'), true);
  await press(btn("save"), 200);
  const v4 = (await views()).find(v => v.key === "all-steps"), def4 = v4.definition;
  ok("saved: the name and description", v4.name === "Every step" && def4.description === "The whole shop, start to finish");
  ok("saved: rows by shop, ordered by days in step", def4.lanes === "shop" && def4.sortInColumn === "aging");
  ok("saved: card fields in the window's order, Total on and Days in step off", def4.cardFields.includes("total") && !def4.cardFields.includes("aging") &&
    def4.cardFields.indexOf("total") > def4.cardFields.indexOf("blockers"));
  ok("saved: starts on rush only, due within 7 days, unpaid, DTF, Example School District", def4.filters.rushOnly === true && def4.filters.dueWithinDays === 7 &&
    JSON.stringify(def4.filters.payment) === '["unpaid"]' && JSON.stringify(def4.filters.decorations) === '["dtf"]' && JSON.stringify(def4.filters.orgIds) === '["district"]');
  await type(btn("dueWithin"), "");
  await tick(btn("rushOnly"), false);
  await press(btn("save"), 200);
  ok("an emptied Due within is any again; Rush only off", (await views()).find(v => v.key === "all-steps").definition.filters.dueWithinDays == null);
  // One decoration type or one shop: no filter to choose.
  w.eval("window._decorationTypes = ['embroidery']; adminOrgs = [{ orgId: 'acme', name: 'Example Club' }];");
  await open({ viewId: "all-steps" });
  ok("one decoration type and one shop: no Decoration or Shops filter", !$('[data-bv="filter"][data-list="decorations"]') && !$('[data-bv="filter"][data-list="orgIds"]'));
  w.eval("window._decorationTypes = ['embroidery', 'dtf']; adminOrgs = " + JSON.stringify([{ orgId: "acme", name: "Example Club" }, { orgId: "district", name: "Example School District" }]) + ";");
  // boardColumnFor: the rule the counts use, also handed to the board.
  const def = { filters: { orgIds: ["acme"], decorations: ["dtf"], rushOnly: false }, columns: [
    { key: "rush", steps: ["unpaid"], where: { all: ["rush"], none: ["late"] } }, { key: "all", steps: ["unpaid", "made"] }] };
  const col = (o) => w.boardColumnFor(def, o);
  ok("boardColumnFor: another shop's order is on no column", col({ step: "unpaid", orgId: "district", decorations: ["dtf"] }) === "");
  ok("boardColumnFor: an order without the view's decoration is on no column", col({ step: "unpaid", orgId: "acme", decorations: ["embroidery"] }) === "" && col({ step: "unpaid", orgId: "acme" }) === "");
  ok("boardColumnFor: the first column that matches wins (rush, not late → rush)", col({ step: "unpaid", orgId: "acme", decorations: ["dtf"], facts: ["rush"] }) === "rush");
  ok("boardColumnFor: facts as a list, as {fact: true}, or as the order's own fields", col({ step: "unpaid", orgId: "acme", decorations: ["dtf"], facts: { rush: true } }) === "rush" &&
    col({ step: "unpaid", orgId: "acme", decorations: ["dtf"], rush: true }) === "rush" && col({ step: "unpaid", orgId: "acme", decorations: ["dtf"], facts: { rush: true, late: true } }) === "all");
  ok("boardColumnFor: a step no column has → no column", col({ step: "shipped", orgId: "acme", decorations: ["dtf"] }) === "");
  ok("boardColumnFor: Rush only leaves out the rest", w.boardColumnFor({ filters: { rushOnly: true }, columns: [{ key: "a", steps: ["made"] }] }, { step: "made" }) === "" &&
    w.boardColumnFor({ filters: { rushOnly: true }, columns: [{ key: "a", steps: ["made"] }] }, { step: "made", facts: ["rush"] }) === "a" && w.boardColumnFor({}, { step: "made" }) === "");

  console.log("\n=== 5. New views, copies, unsaved changes and the server's refusals ===");
  await open({ viewId: "all-steps" });
  sent = [];
  await press(btn("new"));
  ok("+ New: a \"New view\" draft at the bottom of the list, its name chosen to type over", text($$(".bv-item").pop()) === "New view" && d.activeElement === btn("name") && btn("name").value === "New view");
  ok("…one column \"Column\" with nothing ticked, and \"Add view\" (no Undo changes)", colLabels().join() === "Column" && text(btn("save")) === "Add view" && btn("undo").hidden);
  ok("…with Customer's garments switched off and none ticked, still no warning listing them all (a switched-off step isn't counted)", !/on any column/.test(preview()));
  w.eval("applyFeatures_({ ownGarments: true })");
  await type(btn("name"), "New view");
  ok("…with every step's feature on and none ticked, no warning that would just list them all", !/on any column/.test(preview()) && /has no steps ticked/.test(preview()));
  w.eval("applyFeatures_({})");
  asked.length = 0;
  await press($('[data-bv="tab"][data-tab="roles"]'));
  ok("…its Roles part: \"Save the view first, then choose which roles have it.\" (nothing asked, nothing lost)", /Save the view first, then choose which roles have it\./.test(text(root())) &&
    asked.length === 0 && /New view/.test(text($$(".bv-item").pop())) && !/No views yet/.test(text(root())));
  await press($('[data-bv="tab"][data-tab="view"]'));
  ok("…back on View the draft is as it was", btn("name").value === "New view" && colLabels().join() === "Column");
  toasts.length = 0;
  await press(btn("save"));
  ok("Add view with nothing ticked: refused here — “Column” has no steps ticked.", lastToast()[0] === "“Column” has no steps ticked." && lastToast()[1] && sentOf("saveBoardView").length === 0);
  await type(btn("name"), "  ");
  await press(btn("save"));
  ok("…with no name: Give the view a name.", lastToast()[0] === "Give the view a name." && sentOf("saveBoardView").length === 0);
  await type(btn("name"), "y".repeat(41));
  ok("…a name over 40: The name can be 40 characters at most.", /The name can be 40 characters at most\./.test(preview()));
  await type(btn("name"), "Rush board");
  await tick(stepBox(0, "packedToShip"), true);
  ok("one step ticked: warns which open steps no column has: " + (preview().match(/\d+ steps aren't on any column \([^)]*\)/) || [""])[0],
    /17 steps aren't on any column \(Unpaid, PO needed, PO to check, Digitizing, …\) — those orders won't show on this view\./.test(preview()));
  ok("…Waiting on garments, switched off, isn't one of them (17 of the 18 open steps whose feature is on)", !/Waiting on garments/.test(preview()));
  await press(btn("add"));
  await type($('[data-bv="label"][data-col="1"]'), "Column");
  const others = ["unpaid", "poNeeded", "poToCheck", "digitizing", "proofToSend", "proofOut", "proofChanges", "blanksToOrder", "blanksOrdered",
    "readyToRun", "inProduction", "made", "packedForPickup", "readyForPickup", "shipped", "deliveredOpen"];
  for (const s of others) await tick(stepBox(1, s), true);
  ok("one step left out: \"1 step isn't on any column (Digital, not closed)\"", /1 step isn't on any column \(Digital, not closed\) — those orders won't show on this view\./.test(preview()));
  await tick(stepBox(1, "digitalOpen"), true);
  ok("every open step on a column: no such warning", !/on any column/.test(preview()));
  w.eval("applyFeatures_({ designVerification: false })");
  await press(btn("add"));
  for (const s of ["proofToSend", "proofOut"]) await tick(stepBox(2, s), true);
  await type($('[data-bv="label"][data-col="2"]'), "Proofs");
  ok("a column whose steps are all switched off: “Proofs” is hidden: its steps are switched off.", /“Proofs” is hidden: its steps are switched off\./.test(preview()));
  w.eval("applyFeatures_({})");
  await press($('[data-bv="remove"][data-col="2"]'));
  toasts.length = 0; sent = [];
  await press(btn("save"), 250);
  const rushBoard = (await views()).find(v => v.name === "Rush board");
  ok("Add view: “View added.”, a new view on the server (not built-in)", lastToast()[0] === "View added." && !!rushBoard && !rushBoard.builtIn && sentOf("saveBoardView").length === 1 && !("viewId" in sentOf("saveBoardView")[0]));
  ok("…two columns both named Column get keys of their own (column, column-2)", rushBoard.definition.columns.map(c => c.key).join(",") === "column,column-2");
  ok("…Admin's new view isn't given to any role (Admin sees every view)", rushBoard.roles.length === 0);
  ok("…the window moves to it, with Save view and Undo changes", selected() === "Rush board" && text(btn("save")) === "Save view" && !btn("undo").hidden);
  ok("…its Delete is there (Full, not built-in); no Reset to default", !!btn("delete") && !btn("reset"));
  // Copy.
  await press(btn("copy"));
  ok("Copy: \"Rush board copy\" with the same columns and no roles", btn("name").value === "Rush board copy" && colLabels().join() === "Column,Column" && stepBox(0, "packedToShip").checked);
  asked.length = 0;
  await press($('[data-bv="tab"][data-tab="roles"]'));
  ok("…an unsaved copy's Roles part says to save it first: nothing asked, the draft kept, never \"No views yet\"", asked.length === 0 &&
    /Save the view first, then choose which roles have it\./.test(text(root())) && !/No views yet/.test(text(root())) && /Rush board copy/.test(text($$(".bv-item").pop())));
  await press($('[data-bv="tab"][data-tab="view"]'));
  ok("…back on View the copy is as it was", btn("name").value === "Rush board copy" && colLabels().join() === "Column,Column");
  await press(btn("save"), 250);
  const copied = (await views()).find(v => v.name === "Rush board copy");
  ok("…saved as a view of its own with the same columns", !!copied && copied.id !== rushBoard.id && JSON.stringify(copied.definition.columns) === JSON.stringify(rushBoard.definition.columns));
  // + Add column: the new column's key comes from its name on Save; a renamed column keeps its key.
  await type($('[data-bv="label"][data-col="0"]'), "Packing");
  await press(btn("add"));
  await type($('[data-bv="label"][data-col="2"]'), "Rush jobs");
  await tick(stepBox(2, "made"), true);
  await press(btn("save"), 250);
  const copyKeys = ((await views()).find(v => v.name === "Rush board copy") || { definition: { columns: [] } }).definition.columns.map(c => c.key).join(",");
  ok("a column added and named Rush jobs is saved as rush-jobs; the renamed one keeps column (" + copyKeys + ")", copyKeys === "column,column-2,rush-jobs");
  // Unsaved changes.
  await type(btn("name"), "Changed name");
  answer = false; asked.length = 0;
  await press($$(".bv-item").find(b => text(b.querySelector(".bv-item-name")) === "Rush board"), 150);
  ok("picking another view with unsaved changes asks \"Discard changes?\"; Keep editing stays", asked.length === 1 && /^Discard changes\?/.test(asked[0]) &&
    /haven't been saved/.test(asked[0]) && btn("name").value === "Changed name");
  answer = true;
  await press($$(".bv-item").find(b => text(b.querySelector(".bv-item-name")) === "Rush board"), 150);
  ok("…Discard: on the picked view", selected() === "Rush board" && btn("name").value === "Rush board");
  asked.length = 0;
  await press($(".bv-item.on"));
  ok("picking the view already open does nothing", asked.length === 0 && selected() === "Rush board");
  await type(btn("name"), "Changed name");
  answer = false; asked.length = 0;
  await press(btn("new"));
  ok("+ New with unsaved changes asks; Keep editing stays", asked.length === 1 && btn("name").value === "Changed name");
  await press($('[data-bv="tab"][data-tab="roles"]'));
  ok("the Roles part with unsaved changes asks too; Keep editing stays on View", asked.length === 2 && $('[data-bv="tab"][data-tab="view"]').getAttribute("aria-selected") === "true");
  await press($('[data-bv="tab"][data-tab="view"]'));
  ok("pressing the part already shown does nothing", asked.length === 2);
  ov().querySelector("[data-modal-close]").click(); await pause(100);
  ok("✕ with unsaved changes asks; Keep editing keeps the window", asked.length === 3 && !!ov());
  ov().dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await pause(100);
  ok("Escape asks the same", asked.length === 4 && !!ov());
  answer = true;
  ov().querySelector("[data-modal-close]").click(); await pause(150);
  ok("…Discard closes it", !ov());
  // The server's refusals and a double press.
  await open({ viewId: rushBoard.id });
  await type(btn("description"), "z".repeat(201));
  toasts.length = 0;
  await press(btn("save"), 200);
  ok("a description the server won't take: its message, and the changes stay", lastToast()[0] === "Couldn't save the view: The view's description can be at most 200 characters." && lastToast()[1] &&
    btn("description").value.length === 201);
  await type(btn("description"), "");
  hook = (b) => b.action === "saveBoardView" ? Promise.reject(new Error("")) : null;
  await press(btn("save"), 150);
  ok("a save that fails with no message: “Couldn't save the view: unknown error”", lastToast()[0] === "Couldn't save the view: unknown error" && lastToast()[1]);
  hook = (b) => b.action === "saveBoardView" ? { status: 404, body: { status: "error", message: "That view isn't there any more." } } : null;
  await press(btn("save"), 150);
  ok("a view deleted elsewhere: “That view isn't there any more.”", lastToast()[0] === "Couldn't save the view: That view isn't there any more.");
  let release;
  hook = (b) => b.action === "saveBoardView" ? new Promise(r => { release = r; }).then(() => null) : null;
  sent = [];
  btn("save").click(); btn("save").click(); await pause(30);
  ov().querySelector("[data-modal-close]").click(); await pause(30);
  ok("while a save is on its way, a second Save does nothing and ✕ waits", sentOf("saveBoardView").length === 1 && !!ov());
  release(); await pause(200);
  hook = null;
  ok("…then it's saved once", lastToast()[0] === "View saved." && sentOf("saveBoardView").length === 1);
  // Views stored with problems the window can't make itself are still shown with the reason.
  hook = async (b) => {
    if (b.action !== "listBoardViews") return null;
    const x = await call(b);
    x.body.views = x.body.views.map(v => v.key !== "payments" ? v : Object.assign({}, v, { definition: JSON.stringify({ columns: [{ key: "a", label: "Odd", steps: ["unpaid"], where: { all: ["rush"], none: ["rush"] } }] }) }));
    x.body.views = x.body.views.map(v => v.key !== "coming-up" ? v : Object.assign({}, v, { definition: "not json" }));
    x.body.views = x.body.views.map(v => v.key !== "ship-pickup" ? v : Object.assign({}, v, { definition: { columns: Array.from({ length: 13 }, (_, i) => ({ key: "c" + i, label: "C" + i, steps: ["shipped"] })) } }));
    return x;
  };
  await open({ viewId: "payments" });
  ok("a column that both needs and excludes a fact: “Odd” can't both need and exclude rush.", /“Odd” can't both need and exclude rush\./.test(preview()));
  await open({ viewId: "coming-up" });
  ok("a definition that can't be read: no columns, Add at least one column.", colLabels().length === 0 && /Add at least one column\./.test(preview()));
  await open({ viewId: "ship-pickup" });
  ok("13 columns: A view can have 12 columns at most.", /A view can have 12 columns at most\./.test(preview()));
  hook = null;

  console.log("\n=== 6. Reset to default and Delete ===");
  await open({ viewId: "all-steps" });
  ok("a built-in: Reset to default, no Delete", !!btn("reset") && !btn("delete"));
  answer = false; asked.length = 0; sent = [];
  await press(btn("reset"));
  ok("Reset asks first, naming the view and that its roles stay; Back sends nothing", /^Put “Every step” back as it shipped\?/.test(asked[0]) && /Which roles have it stays the same\./.test(asked[0]) && sentOf("resetBoardView").length === 0);
  answer = true; toasts.length = 0;
  let changes = 0;
  await open({ viewId: "all-steps", onChange: (list) => { changes = list.length; } });
  await press(btn("reset"), 250);
  ok("…Reset: “Put back as it shipped.”, the shipped name and columns, still on it", lastToast()[0] === "Put back as it shipped." && selected() === "All steps" && !colLabels().includes("Rush jobs") &&
    (await views()).find(v => v.key === "all-steps").name === "All steps");
  ok("…and the board is told, with the new list", changes === (await views()).length);
  ok("…the roles it had stay (Admin and Manager open on it)", (await views()).find(v => v.key === "all-steps").roles.filter(r => r.isDefault).map(r => r.roleKey).sort().join(",") === "admin,manager");
  hook = (b) => b.action === "resetBoardView" ? Promise.reject(new Error("")) : null;
  await press(btn("reset"), 150);
  ok("a reset that fails with no message: “Couldn't do that: unknown error”", lastToast()[0] === "Couldn't do that: unknown error" && lastToast()[1]);
  hook = null;
  await open({ viewId: copied.id });
  answer = false; asked.length = 0;
  await press(btn("delete"));
  ok("Delete asks first: what happens to roles that have it, and that it can't be undone", /^Delete the view “Rush board copy”\?/.test(asked[0]) && /can't be undone/.test(asked[0]) && !!(await views()).find(v => v.id === copied.id));
  answer = true;
  hook = (b) => b.action === "deleteBoardView" ? { status: 409, body: { status: "error", message: "A built-in view can't be deleted. Reset it to put it back as it shipped." } } : null;
  await press(btn("delete"), 150);
  ok("a delete the server refuses: its message, and the view stays", lastToast()[0] === "Couldn't do that: A built-in view can't be deleted. Reset it to put it back as it shipped." && selected() === "Rush board copy");
  hook = null;
  await press(btn("delete"), 250);
  ok("…Delete: “View deleted.”, gone from the list and the server, on the first view", lastToast()[0] === "View deleted." && !listNames().includes("Rush board copy") &&
    !(await views()).find(v => v.id === copied.id) && selected() === "All steps");

  console.log("\n=== 7. The Roles part ===");
  await open({ viewId: rushBoard.id });
  await press($('[data-bv="tab"][data-tab="roles"]'));
  const rows = () => $$("table.bv-roles tbody tr").map(tr => text(tr.querySelector("th")));
  const serverRoles = (await asServer("admin", { action: "listBoardViews" })).body.roles.map(r => r.name);
  ok("every role, the custom one too, as the server lists them: " + rows().join(", "), rows().join(",") === serverRoles.join(",") && rows().includes("Shop lead") && rows().length === 5);
  ok("the note: a role with no views sees All steps; Admin sees every view", /A role with no views sees “All steps”\. Admin sees every view\./.test(text(root())));
  const row = (name) => $$("table.bv-roles tbody tr").find(tr => text(tr.querySelector("th")) === name);
  ok("a role whose default is another view says which: Back office — now: Back office", /now: Back office/.test(text(row("Back office"))) && !row("Back office").querySelector('[data-bv="roleHas"]').checked);
  await tick(row("Shop lead").querySelector('[data-bv="roleHas"]'), true);
  await tick(row("Back office").querySelector('[data-bv="roleDefault"]'), true);
  ok("ticking Opens first gives the role the view as well", row("Back office").querySelector('[data-bv="roleHas"]').checked && !/now:/.test(text(row("Back office"))));
  await tick(row("Production").querySelector('[data-bv="roleDefault"]'), true);
  await tick(row("Production").querySelector('[data-bv="roleDefault"]'), false);
  ok("unticking Opens first keeps the view for the role", row("Production").querySelector('[data-bv="roleHas"]').checked && !row("Production").querySelector('[data-bv="roleDefault"]').checked);
  await tick(row("Production").querySelector('[data-bv="roleHas"]'), false);
  await tick(row("Manager").querySelector('[data-bv="roleHas"]'), true);
  await tick(row("Manager").querySelector('[data-bv="roleHas"]'), true);
  await tick(row("Manager").querySelector('[data-bv="roleDefault"]'), true);
  await tick(row("Manager").querySelector('[data-bv="roleDefault"]'), false);
  await tick(row("Manager").querySelector('[data-bv="roleHas"]'), false);
  ok("unticking Has this view takes the role off", !row("Production").querySelector('[data-bv="roleHas"]').checked && !row("Manager").querySelector('[data-bv="roleHas"]').checked);
  sent = []; toasts.length = 0;
  await press(btn("saveRoles"), 250);
  ok("Save roles sends the whole list (Shop lead has it; Back office opens on it)", JSON.stringify(sentOf("setBoardViewRoles")[0].roles) ===
    JSON.stringify([{ roleKey: "lead", isDefault: false }, { roleKey: "staff", isDefault: true }]) && lastToast()[0] === "Roles saved.");
  const after = await views();
  ok("…one default per role: Back office's old default (Back office) no longer opens first for it",
    after.find(v => v.id === rushBoard.id).roles.some(r => r.roleKey === "staff" && r.isDefault) && !after.find(v => v.key === "back-office").roles.some(r => r.roleKey === "staff" && r.isDefault));
  ok("…the window stays on the Roles part, and the list says who it opens first for", $('[data-bv="tab"][data-tab="roles"]').getAttribute("aria-selected") === "true" &&
    /Opens first for Back office/.test(text($(".bv-item.on"))));
  ok("…Back office's board opens on it now", (await asServer("staff", { action: "listBoardViews" })).body.defaultViewId === rushBoard.id);
  hook = (b) => b.action === "setBoardViewRoles" ? { status: 400, body: { status: "error", message: "One of those roles doesn't exist." } } : null;
  await press(btn("saveRoles"), 150);
  ok("roles the server refuses: its message", lastToast()[0] === "Couldn't do that: One of those roles doesn't exist." && lastToast()[1]);
  hook = null;
  // Switching to Roles with unsaved changes, discarded: the saved view.
  await press($('[data-bv="tab"][data-tab="view"]'));
  await type(btn("name"), "Not kept");
  answer = true;
  await press($('[data-bv="tab"][data-tab="roles"]'));
  await press($('[data-bv="tab"][data-tab="view"]'));
  ok("Roles with unsaved changes, Discard: they're gone", btn("name").value === "Rush board");
  // Roles' names when the server sends none (an older server).
  const noRoles = async (b) => { if (b.action !== "listBoardViews") return null; const x = await call(b); delete x.body.roles; return x; };
  hook = noRoles;
  usersReply = () => ({ status: 200, body: { status: "ok", roles: [{ key: "admin", name: "Admin" }, { key: "lead", name: "Shop lead" }, { key: "production", name: "Production" }] } });
  sent = [];
  await open({ viewId: rushBoard.id });
  await press($('[data-bv="tab"][data-tab="roles"]'));
  ok("no roles from listBoardViews, but Users → Roles allowed: its roles and names (" + rows().join(", ") + ")", sent.some(b => b.to === "admin-users" && b.action === "listRoles") && rows().join(",") === "Admin,Shop lead,Production");
  usersReply = () => ({ status: 500, body: { status: "error", message: "Busy" } });
  await open({ viewId: rushBoard.id });
  await press($('[data-bv="tab"][data-tab="roles"]'));
  ok("…Users → Roles not answering: the built-in roles and the keys views name (" + rows().join(", ") + ")", rows().join(",") === "Admin,Manager,Back office,Production,lead");
  as("manager"); sent = [];
  await open({ viewId: rushBoard.id });
  await press($('[data-bv="tab"][data-tab="roles"]'));
  ok("Manager (Full, no Users): never asks Users → Roles; built-ins and the keys views name", !sent.some(b => b.to === "admin-users") && rows().join(",") === "Admin,Manager,Back office,Production,lead");
  hook = async (b) => { if (b.action !== "listBoardViews") return null; const x = await call(b); x.body.roles = [{ key: "production" }, { key: "lead", name: "Shop lead" }, { key: "odd" }]; return x; };
  await open({ viewId: rushBoard.id });
  await press($('[data-bv="tab"][data-tab="roles"]'));
  ok("roles sent without a name: the built-in's name, else the key", rows().join(",") === "Production,Shop lead,odd");
  hook = null; usersReply = null;
  await open({ roleKey: "lead" });
  ok("from a role with no default view (Shop lead): the first view, on its Roles part", selected() === "All steps" && $('[data-bv="tab"][data-tab="roles"]').getAttribute("aria-selected") === "true" &&
    text($("tr.bv-hl th")) === "Shop lead");

  console.log("\n=== 8. Board views at Edit, not Full (Shop lead) ===");
  as("lead"); sent = [];
  await open({});
  ok("only the views its role has (" + listNames().join(", ") + "), with nobody's default shown", listNames().join(",") === "Rush board" && !/Opens first/.test(text($(".bv-list"))));
  ok("no View / Roles parts, no Delete", $$('[data-bv="tab"]').length === 0 && !btn("delete") && !$("table.bv-roles"));
  await open({ roleKey: "lead" });
  ok("opened from a role, it still shows the view itself (no Roles part)", !$("table.bv-roles") && !!btn("name"));
  await press(btn("new"));
  await type(btn("name"), "Lead board");
  await tick(stepBox(0, "made"), true);
  await press(btn("save"), 250);
  ok("a new view saved by Shop lead goes to Shop lead (not its default)", lastToast()[0] === "View added." && listNames().includes("Lead board") &&
    (await views()).find(v => v.name === "Lead board").roles.map(r => r.roleKey + ":" + r.isDefault).join() === "lead:false");
  ok("…no Delete for it either", !btn("delete"));
  await asServer("admin", { action: "setBoardViewRoles", viewId: "coming-up", roles: [{ roleKey: "production", isDefault: false }, { roleKey: "lead", isDefault: false }] });
  await open({ viewId: "coming-up" });
  ok("a built-in it has (Coming up): Save view, but no Reset to default", selected() === "Coming up" && !!btn("save") && !btn("reset"));

  console.log("\n=== 9. A database before migrations/0124 ===");
  db = dbOld; as("admin"); sent = [];
  await open({});
  ok("the shipped views are listed", listNames().length === 6 && listNames()[0] === "All steps");
  await type(btn("name"), "Every step");
  toasts.length = 0;
  await press(btn("save"), 200);
  ok("saving says the database needs its latest update", lastToast()[0] === "Couldn't save the view: Board views can't be saved yet: the database needs its latest update (migrations/0124)." && lastToast()[1]);
  db = dbNew;

  console.log("\n=== 10. The board's ⚙ Views ===");
  as("admin"); closeAll();
  w.location.hash = "#orders/board"; await pause(5); await w.adminRoute();
  await waitFor(() => d.getElementById("bdViews") && d.querySelector("[data-board-card]"), 4000);
  sent = [];
  d.getElementById("bdViews").click();
  await waitFor(() => $(".bv-item.on"), 3000); await pause(80);
  ok("⚙ Views opens the window on the board's view (Admin's All steps)", selected() === "All steps");
  ok("…with the board's own cards for the counts: no getBoardOrders of its own", !sentOf("getBoardOrders").some(b => b.closedDays === 30) && /\d+ orders? now/.test(text($('[data-bv-count="not-paid"]'))));
  sent = [];
  await type(btn("name"), "All the steps");
  await press(btn("save"), 400);
  ok("…a save there: the board reads its views again and redraws", sentOf("listBoardViews").length >= 2 && /All the steps/.test(text(d.getElementById("bdView") || d.querySelector(".bd-head") || d.body)));

  finished = true;
  w.close();
  process.exit();
})().catch(e => { console.error(e); ok("the test ran without crashing", false); finished = true; process.exit(); });
