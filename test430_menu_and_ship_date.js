// A far-east zone (UTC+14): a ship day read as a local date would show the next day here. The ship day must not move.
process.env.TZ = "Pacific/Kiritimati";
const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// Phase 9's new menu and the shop cart's soonest ship date, run in the real pages (jsdom):
//   the admin menu (public/admin.js renderAdminNav, ADMIN_NAV_TOP_GROUPS, adminNavTopGroups_, navCampaignsMayShow_,
//     navCampaignsOn_, navAskCampaigns_, navRedrawKeepOpen_, navSignInLoads_, toggleNavDropdown): the top row Home ·
//     Run order · Sales ▾ · Leads ▾ · Manage catalog, then the menus, for every built-in role and custom roles; the
//     Sales and Leads dropdowns following the role and the feature switches, left out when empty; Email campaigns in
//     Leads only once its page could open (asked once, when a dropdown or the phone sheet is first opened, or at
//     sign-in); the dropdowns' buttons, opening and closing; the phone sheet following the row;
//   the Discount codes page's title and no tabs; Email campaigns as its own page (#campaigns, /new, /<id>), the old
//     #discounts/campaigns… addresses put right, its gating, a script that won't load, its heading and crumbs;
//   the Leads permission area (functions/_lib/permissions.js) and the Roles screen showing it;
//   the storefront's ship-date line (public/storefront.js shipEstimateHtml_, runShipEstimate_, askShipEstimate_):
//     only with catalog.shipEstimate, a pause after the last change, one request at a time, older answers dropped,
//     "Working out a ship date…", nothing on a failure, never for downloads only or a gift card, the note, and never
//     in the way of placing the order.
// The server is a stand-in that answers what each page asks. Invented shops, people and dates only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 600) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

async function adminPart() {
  // ================================================================================================================
  // The admin page
  // ================================================================================================================
  const adminJs = read("public/admin.js"), campaignsJs = read("public/admin-campaigns.js"), renderJs = read("public/campaign-render.js");
  const sent = [], pageErrors = [], scriptLoads = [], drawnCampaigns = [];
  const srv = { ready: true, fail: false, gate: null, me: null, scriptFail: false, scriptGate: null };
  let inflight = 0;
  class Loader extends ResourceLoader {
    fetch(url) {
      if (/\/admin\.js(\?|$)/.test(url)) return Promise.resolve(Buffer.from(adminJs));
      if (/\/campaign-render\.js(\?|$)/.test(url)) { scriptLoads.push("campaign-render.js"); return srv.scriptFail ? Promise.reject(new Error("offline")) : Promise.resolve(Buffer.from(renderJs)); }
      if (/\/admin-campaigns\.js(\?|$)/.test(url)) { scriptLoads.push("admin-campaigns.js"); return Promise.resolve(srv.scriptGate).then(() => Buffer.from(campaignsJs)); }
      return Promise.resolve(Buffer.from(""));
    }
  }
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script: "https:\/\/admin\.example\.com\/campaign-render\.js/.test(e.message)) pageErrors.push(e.message); });
  const shops = [{ orgId: "club", name: "Example Club" }, { orgId: "school", name: "Example School District" }];
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.scrollTo = () => {};
      // renderCampaigns, watched: what it was called with is kept; "new" (the editor) is not drawn here.
      let real = null;
      const spy = function (app, sub) { drawnCampaigns.push(sub); if (sub === "new") return Promise.resolve(); return real.apply(this, arguments); };
      Object.defineProperty(win, "renderCampaigns", { configurable: true, get: () => (real ? spy : undefined), set: (v) => { real = v; } });
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        sent.push(Object.assign({ url: u.replace(/\?.*$/, "") }, b));
        inflight++;
        try {
          if (u.includes("/api/admin-users")) {
            if (b.action === "me" && srv.me) return reply(200, { status: "ok", user: { id: 4, role: srv.me, name: "Pat Example", email: "pat@example.com" },
              permissions: roles.effectivePermissions(roles.DEFAULT_ROLES[srv.me]), areas: roles.PERMISSION_AREAS, timeZone: "America/Chicago" });
            return reply(200, { status: "ok" });
          }
          if (!u.includes("/api/orders")) return reply(404, { status: "error", message: "Not here." });
          if (b.action === "getCampaignStatus") {
            if (srv.gate) await srv.gate;
            if (srv.fail) return reply(500, { status: "error", message: "The server had trouble." });
            return reply(200, { status: "ok", emailReady: srv.ready });
          }
          if (b.action === "listOrgs") return reply(200, { status: "ok", orgs: shops });
          if (b.action === "listDiscountCodes") return reply(200, { status: "ok", codes: [], total: 0 });
          if (b.action === "listCampaigns") return reply(200, { status: "ok", campaigns: [] });
          if (b.action === "getCampaign") return reply(404, { status: "error", message: "That campaign isn't here." });
          return reply(200, { status: "ok" });
        } finally { inflight--; }
      };
    } });
  const w = dom.window, d = w.document;
  await pause(150);
  await w.loadAdminScript();
  w.showToast = () => {};
  w.eval('adminKey = "cookie"; setAdminTimeZone_("America/Chicago"); window._transferStockLeft = false;');
  w.eval("adminOrgs = " + JSON.stringify(shops) + ";");
  w.applyFeatures_({});
  const app = d.getElementById("app");
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const idle = async () => { for (let calm = 0, i = 0; calm < 4 && i < 600; i++) { await pause(10); calm = inflight === 0 ? calm + 1 : 0; } };
  const hashNow = () => w.location.hash.replace(/^#\/?/, "");
  const asks = () => sent.filter(b => b.action === "getCampaignStatus").length;
  const levelsOf = (role) => roles.effectivePermissions(roles.DEFAULT_ROLES[role]);
  const asRole = (role) => w.eval(roles.asRole(role, { name: "Pat Example", email: "pat@example.com" }));
  const asCustom = (perms) => w.eval(`adminMe = { role: "custom", roleName: "Front desk" }; adminPerms = ${JSON.stringify(perms)}; adminAreas = ${JSON.stringify(roles.PERMISSION_AREAS)};`);
  const nothing = Object.fromEntries(Object.keys(levelsOf("admin")).map(f => [f, "none"]));
  const only = (fns) => Object.assign({}, nothing, fns);
  // Forget what the page knows about Email campaigns (as on a fresh page load).
  const freshCampaigns = () => w.eval("_campaignsStatus = null; window._campaignsReady = undefined; window._campaignsNavAsked = false;");
  const draw = () => w.renderAdminNav();
  // The row as it reads: page buttons by name, dropdowns as "Name ▾".
  const rowSeq = () => [...(q("#adminNav .admin-nav-row") || { children: [] }).children].filter(el => !el.classList.contains("admin-nav-shop")).map(el => el.classList.contains("admin-nav-group")
    ? text(el.querySelector(":scope > .admin-nav-drop")) + " ▾" : text(el)).filter(Boolean);
  const drop = (label) => qa("#adminNav .admin-nav-row > .admin-nav-group").find(g => text(g.querySelector(":scope > .admin-nav-drop")) === label) || null;
  const dropItems = (label) => { const g = drop(label); return g ? [...g.querySelectorAll(".admin-nav-menu > button")].map(b => text(b)) : null; };
  const rowHashes = () => qa("#adminNav .admin-nav-row button[data-h]").map(b => b.dataset.h);
  const sheetHashes = () => qa("#adminNav .admin-nav-sheet button[data-h]").map(b => b.dataset.h);
  const sheetGroups = () => qa("#adminNav .admin-nav-sheet > .admin-nav-sheet-group").map(g => text(g.querySelector(".admin-nav-label")) || "(" + [...g.querySelectorAll("button")].map(b => text(b)).join(", ") + ")");
  const sheetTop = () => qa("#adminNav .admin-nav-sheet-top > button").map(b => text(b));
  const sheetGroupItems = (label) => { const g = qa("#adminNav .admin-nav-sheet-group").find(x => text(x.querySelector(".admin-nav-label")) === label); return g ? [...g.querySelectorAll("button")].map(b => text(b)) : null; };
  const openGroups = () => qa("#adminNav .admin-nav-group.open").map(g => g.classList.contains("admin-nav-mobile") ? "phone sheet" : text(g.querySelector(":scope > .admin-nav-drop")));
  const MENUS = ["Catalog ▾", "Production ▾", "Inventory ▾", "Finance ▾", "Reports ▾", "Settings ▾"];

  // ==============================================================================================================
  console.log("=== The Leads permission area (functions/_lib/permissions.js) ===");
  // ==============================================================================================================
  {
    const leads = roles.PERMISSION_AREAS.find(m => m.key === "discounts");
    ok("the discounts area is labelled Leads, with one item for both pages: Discount codes and email campaigns",
      leads.label === "Leads" && leads.items.length === 1 && leads.items[0].hash === "discounts" && leads.items[0].label === "Discount codes and email campaigns");
    ok("…its two functions keep their keys: Discount codes (discounts.codes) and Email campaigns (discounts.campaigns)",
      same(leads.items[0].fns, [["discounts.codes", "Discount codes"], ["discounts.campaigns", "Email campaigns"]]));
    ok("no area, item or function is called Marketing any more", !JSON.stringify(roles.PERMISSION_AREAS).includes("Marketing"));
    ok("the Email campaigns feature says where its page is: Leads → Email campaigns", /\(Leads → Email campaigns\)/.test(read("functions/_lib/db.js")));
    // The Roles screen (Settings → Users → Roles) draws the areas the server sends.
    d.body.insertAdjacentHTML("beforeend", '<div id="rolesHost"><div id="adminPanel"></div></div>');
    asRole("admin");
    const staffRole = roles.DEFAULT_ROLES.staff;
    w.eval(`_rolesData = ${JSON.stringify({ roles: [{ key: "staff", name: "Back office", rank: 20, builtIn: true, locked: false, canEdit: true, userCount: 1, permissions: { menus: {}, items: {}, fns: roles.effectivePermissions(staffRole) } }],
      areas: roles.PERMISSION_AREAS, everywhere: [], myRank: 100, myLevels: levelsOf("admin") })}; roleSelect_("staff", true); renderRolesTab_();`);
    const panel = d.getElementById("adminPanel");
    const menuBox = panel.querySelector('input[data-menu="discounts"]');
    const menuEl = menuBox && menuBox.closest(".perm-menu");
    ok("the Roles screen shows the menu as “Leads”", !!menuBox && text(menuBox.closest("label")) === "Leads");
    ok("…its item as “Discount codes and email campaigns”, and the two functions by name", !!menuEl && text(menuEl.querySelector('input[data-item="discounts"]').closest("label")) === "Discount codes and email campaigns" &&
      same([...menuEl.querySelectorAll(".perm-fn-label")].map(text), ["Discount codes", "Email campaigns"]));
    ok("…and Back office's levels there: Discount codes Read, Email campaigns none",
      menuEl.querySelector('input[name="perm-discounts.codes"][value="read"]').checked && menuEl.querySelector('input[name="perm-discounts.campaigns"][value="none"]').checked);
    ok("nothing on the Roles screen says Marketing", !/Marketing/.test(panel.textContent));
    d.getElementById("rolesHost").remove();
  }

  // ==============================================================================================================
  console.log("\n=== The top row for each built-in role ===");
  // ==============================================================================================================
  freshCampaigns();
  w.eval("window._campaignsReady = true;");   // email is set up: Email campaigns can show (the asking is below)
  asRole("admin"); draw();
  ok("Admin: Home · Run order · Sales ▾ · Leads ▾ · Manage catalog, then Catalog, Production, Inventory, Finance, Reports and Settings",
    same(rowSeq(), ["Home", "Run order", "Sales ▾", "Leads ▾", "Manage catalog"].concat(MENUS)));
  ok("…Sales: Orders, Gift cards, Customers", same(dropItems("Sales"), ["Orders", "Gift cards", "Customers"]));
  ok("…Leads: Quotes, Discount codes, Email campaigns", same(dropItems("Leads"), ["Quotes", "Discount codes", "Email campaigns"]));
  ok("…each going to its own page", same(rowHashes().slice(0, 9), ["home", "runorder", "orders", "giftcards", "customers", "quotes", "discounts", "campaigns", "catalog"]));
  ok("no “Marketing” anywhere in the menu, and no Orders, Customers, Quotes or Gift cards button outside the dropdowns",
    !/Marketing/.test(text(q("#adminNav"))) && qa("#adminNav .admin-nav-row > button[data-h]").map(b => b.dataset.h).join(",") === "home,runorder,catalog");
  asRole("manager"); draw();
  ok("Manager: the same row, and the same Sales and Leads", same(rowSeq(), ["Home", "Run order", "Sales ▾", "Leads ▾", "Manage catalog"].concat(MENUS)) &&
    same(dropItems("Sales"), ["Orders", "Gift cards", "Customers"]) && same(dropItems("Leads"), ["Quotes", "Discount codes", "Email campaigns"]));
  asRole("staff"); draw();
  { const row = rowSeq();
    ok("Back office: Home · Run order · Sales ▾ · Leads ▾ first (" + row.join(", ") + ")", same(row.slice(0, 4), ["Home", "Run order", "Sales ▾", "Leads ▾"]));
    ok("…Sales: Orders, Gift cards, Customers", same(dropItems("Sales"), ["Orders", "Gift cards", "Customers"]));
    ok("…Leads: Quotes and Discount codes, without Email campaigns (discounts.campaigns none) though email is set up",
      levelsOf("staff")["discounts.campaigns"] === "none" && same(dropItems("Leads"), ["Quotes", "Discount codes"]));
    ok("…Manage catalog only as its role allows, after Leads", row.includes("Manage catalog") === w.adminCanOpen_("catalog") && (!row.includes("Manage catalog") || row.indexOf("Manage catalog") === 4)); }
  asRole("production"); draw();
  { const row = rowSeq();
    ok("Production: Home · Run order · Sales ▾ and no Leads (" + row.join(", ") + ")", same(row.slice(0, 3), ["Home", "Run order", "Sales ▾"]) && !row.includes("Leads ▾") && !drop("Leads"));
    ok("…Sales has Orders and Customers only (no Gift cards for it)", levelsOf("production")["giftcards.cards"] === "none" && same(dropItems("Sales"), ["Orders", "Customers"]));
    ok("…then its own menus, Production among them", row.includes("Production ▾") && row.indexOf("Production ▾") > row.indexOf("Sales ▾")); }

  console.log("\n=== Custom roles ===");
  asCustom(only({ "orders.details": "read", "quotes.estimates": "read" })); draw();
  ok("a front desk with Orders and Quotes only: Sales ▾ (Orders) · Leads ▾ (Quotes), no Home or Run order",
    same(rowSeq().slice(0, 2), ["Sales ▾", "Leads ▾"]) && same(dropItems("Sales"), ["Orders"]) && same(dropItems("Leads"), ["Quotes"]) && !rowHashes().includes("home") && !rowHashes().includes("runorder"));
  asCustom(only({ "run.queue": "read", "discounts.codes": "read", "discounts.campaigns": "read" })); draw();
  ok("Run order and Leads only: Run order first, then Leads ▾ (Discount codes, Email campaigns), and no Sales at all",
    same(rowSeq().slice(0, 2), ["Run order", "Leads ▾"]) && !drop("Sales") && same(dropItems("Leads"), ["Discount codes", "Email campaigns"]));
  asCustom(only({ "home.counts": "read", "transfer.queue": "read", "giftcards.cards": "read" })); draw();
  ok("the transfer queue alone is enough for Run order, right after Home; Sales has Gift cards only; no Leads",
    same(rowSeq().slice(0, 3), ["Home", "Run order", "Sales ▾"]) && same(dropItems("Sales"), ["Gift cards"]) && !drop("Leads"));
  asCustom(only({ "home.counts": "read", "discounts.campaigns": "full" })); draw();
  ok("Email campaigns without Discount codes can't open (its page follows Discount codes): no Leads", !drop("Leads") && w.adminCanOpen_("campaigns") === false && same(rowSeq(), ["Home"].concat(rowSeq().slice(1))) && rowSeq()[0] === "Home" && !rowHashes().includes("campaigns"));
  asCustom(only({ "home.counts": "read", "catalog.products": "read" })); draw();
  ok("Home and Manage catalog only: Home · Manage catalog, no dropdowns between them", same(rowSeq().slice(0, 2), ["Home", "Manage catalog"]) && !drop("Sales") && !drop("Leads"));

  console.log("\n=== The feature switches ===");
  asRole("admin");
  w.applyFeatures_({ giftCards: false }); draw();
  ok("Gift cards off: Sales is Orders, Customers", same(dropItems("Sales"), ["Orders", "Customers"]));
  w.applyFeatures_({ quotes: false }); draw();
  ok("Quotes off: Leads is Discount codes, Email campaigns", same(dropItems("Leads"), ["Discount codes", "Email campaigns"]));
  w.applyFeatures_({ emailCampaigns: false }); draw();
  ok("Email campaigns off: Leads is Quotes, Discount codes, though email is set up", same(dropItems("Leads"), ["Quotes", "Discount codes"]));
  w.applyFeatures_({ discounts: false }); draw();
  ok("Discount codes off: Email campaigns goes with it (its page is gated as the Discount codes page)", same(dropItems("Leads"), ["Quotes"]) && w.adminCanOpen_("campaigns") === false);
  w.applyFeatures_({ quotes: false, discounts: false }); draw();
  ok("Quotes and Discount codes off: no Leads dropdown at all, Manage catalog straight after Sales", !drop("Leads") && same(rowSeq().slice(0, 4), ["Home", "Run order", "Sales ▾", "Manage catalog"]));
  w.applyFeatures_({ production: false }); draw();
  ok("Production off: no Run order, Sales straight after Home", same(rowSeq().slice(0, 2), ["Home", "Sales ▾"]) && !rowHashes().includes("runorder"));
  w.applyFeatures_({}); draw();
  ok("all on again: the full row is back", same(rowSeq(), ["Home", "Run order", "Sales ▾", "Leads ▾", "Manage catalog"].concat(MENUS)));

  // ==============================================================================================================
  console.log("\n=== The dropdowns' buttons, opening and closing ===");
  // ==============================================================================================================
  {
    const salesBtn = drop("Sales").querySelector(":scope > .admin-nav-drop"), leadsBtn = drop("Leads").querySelector(":scope > .admin-nav-drop");
    ok("Sales and Leads are buttons (type button, reached with Tab) that open their dropdown (toggleNavDropdown), like the other menus",
      [salesBtn, leadsBtn].every(b => b.tagName === "BUTTON" && b.type === "button" && b.tabIndex === 0 && !b.disabled && b.dataset.adminAction === "toggleNavDropdown" && b.classList.contains("admin-nav-btn")));
    ok("…their names are just “Sales” and “Leads” (the ▾ is drawn by the stylesheet, .admin-nav-drop::after)",
      salesBtn.textContent === "Sales" && leadsBtn.textContent === "Leads" && /\.admin-nav-drop::after\{content:" \\25be"/.test(read("public/admin.css")));
    ok("…each page in them a button straight after it, in the order Tab reaches them (navGo)",
      [...drop("Leads").querySelectorAll(".admin-nav-menu > button")].every(b => b.type === "button" && b.dataset.adminAction === "navGo" && b.tabIndex === 0) &&
      salesBtn.nextElementSibling.classList.contains("admin-nav-menu"));
    ok("nothing is open to start with", same(openGroups(), []));
    salesBtn.click();
    ok("a click on Sales opens it", same(openGroups(), ["Sales"]));
    w.document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    ok("Escape closes it again", same(openGroups(), []));
    salesBtn.click();
    ok("…and a click opens it once more", same(openGroups(), ["Sales"]));
    leadsBtn.click();
    ok("a click on Leads opens Leads and closes Sales", same(openGroups(), ["Leads"]));
    leadsBtn.click();
    ok("a second click on Leads closes it", same(openGroups(), []));
    salesBtn.click(); d.body.click();
    ok("a click anywhere else closes it", same(openGroups(), []));
    leadsBtn.click();
    drop("Leads").querySelector('button[data-h="discounts"]').click();
    await wait(() => !!d.getElementById("dcPage")); await idle();
    ok("choosing Discount codes closes the dropdown and opens #discounts", hashNow() === "discounts" && !!d.getElementById("dcPage") && same(openGroups(), []));
    ok("…Leads is lit (it holds the page open) and so is Discount codes in it; Sales is not",
      drop("Leads").querySelector(":scope > .admin-nav-drop").classList.contains("active") && drop("Leads").querySelector('[data-h="discounts"]').classList.contains("active") &&
      !drop("Sales").querySelector(":scope > .admin-nav-drop").classList.contains("active"));
    ok("…and the phone bar names the page: Discount codes", text(q("#adminNav .admin-nav-current")) === "Discount codes");
    const lit = (raw) => { w.history.replaceState(null, "", "#" + raw); draw(); return { sales: drop("Sales").querySelector(":scope > .admin-nav-drop").classList.contains("active"), leads: drop("Leads").querySelector(":scope > .admin-nav-drop").classList.contains("active"), current: text(q("#adminNav .admin-nav-current")) }; };
    ok("at #campaigns/12, Leads is lit and the phone bar says Email campaigns", same(lit("campaigns/12"), { sales: false, leads: true, current: "Email campaigns" }));
    ok("at #giftcards/3, Sales is lit and the phone bar says Gift cards", same(lit("giftcards/3"), { sales: true, leads: false, current: "Gift cards" }));
    ok("at #customers/9, Sales is lit: Customers", same(lit("customers/9"), { sales: true, leads: false, current: "Customers" }));
    ok("at #orders/club, Sales is lit: Orders", same(lit("orders/club"), { sales: true, leads: false, current: "Orders" }));
    ok("at #quotes, Leads is lit: Quotes", same(lit("quotes"), { sales: false, leads: true, current: "Quotes" }));
    ok("at #runorder neither is lit, and the phone bar says Run order", same(lit("runorder"), { sales: false, leads: false, current: "Run order" }));
    w.history.replaceState(null, "", "#discounts"); draw();
  }

  // ==============================================================================================================
  console.log("\n=== The phone sheet follows the row ===");
  // ==============================================================================================================
  for (const [role, label] of [["admin", "Admin"], ["manager", "Manager"], ["staff", "Back office"], ["production", "Production"]]) {
    asRole(role); draw();
    ok(label + ": the sheet lists the row's pages in the row's order", sheetHashes().length > 0 && same(sheetHashes(), rowHashes()));
  }
  asRole("admin"); draw();
  ok("Admin's sheet: Home and Run order at the top, then Sales, Leads, Manage catalog on its own, then the menus",
    same(sheetTop(), ["Home", "Run order"]) && same(sheetGroups(), ["Sales", "Leads", "(Manage catalog)", "Catalog", "Production", "Inventory", "Finance", "Reports", "Settings"]));
  ok("…its Sales and Leads groups match the dropdowns", same(sheetGroupItems("Sales"), dropItems("Sales")) && same(sheetGroupItems("Leads"), dropItems("Leads")));
  asCustom(only({ "orders.details": "read", "quotes.estimates": "read" })); draw();
  ok("a role with no Home, Run order or Manage catalog: an empty top, Sales and Leads, and no catalog group",
    same(sheetTop(), []) && same(sheetGroups().slice(0, 2), ["Sales", "Leads"]) && !q("#adminNav .admin-nav-sheet-catalog") && same(sheetHashes(), rowHashes()));
  asRole("production"); draw();
  ok("Production's sheet has no Leads group", sheetGroupItems("Leads") === null && same(sheetGroupItems("Sales"), ["Orders", "Customers"]));
  asRole("admin"); draw();
  { const menuBtn = q("#adminNav .admin-nav-menu-btn");
    ok("the sheet opens from “☰ Menu” (toggleNavDropdown) and closes again", menuBtn.dataset.adminAction === "toggleNavDropdown" && menuBtn.getAttribute("aria-label") === "Menu" &&
      (menuBtn.click(), same(openGroups(), ["phone sheet"])) && (menuBtn.click(), same(openGroups(), [])));
    ok("the stylesheet swaps the row for the sheet on a phone", /#adminNav \.admin-nav-row\{display:none;\}/.test(read("public/admin.css")) && /\.admin-nav-mobile\{display:flex;/.test(read("public/admin.css"))); }

  // ==============================================================================================================
  console.log("\n=== Email campaigns in Leads: asked once, when it could open ===");
  // ==============================================================================================================
  freshCampaigns(); sent.length = 0;
  asRole("admin"); srv.ready = true; draw();
  ok("before anyone asks, Leads has no Email campaigns, and drawing the menu asks the server nothing", same(dropItems("Leads"), ["Quotes", "Discount codes"]) && asks() === 0);
  { let release; srv.gate = new Promise(r => { release = r; });
    drop("Leads").querySelector(":scope > .admin-nav-drop").click();
    await pause(30);
    ok("opening Leads asks once (getCampaignStatus)", asks() === 1);
    drop("Leads").querySelector(":scope > .admin-nav-drop").click(); drop("Sales").querySelector(":scope > .admin-nav-drop").click();
    await pause(30);
    ok("…closing it and opening Sales while the answer is on its way asks nothing more", asks() === 1 && same(openGroups(), ["Sales"]));
    srv.gate = null; release();
    await wait(() => (dropItems("Leads") || []).includes("Email campaigns")); await idle();
    ok("a yes: Email campaigns appears last in Leads, and in the phone sheet's Leads", same(dropItems("Leads"), ["Quotes", "Discount codes", "Email campaigns"]) && same(sheetGroupItems("Leads"), dropItems("Leads")));
    ok("…the menu is drawn again with the dropdown that was open (Sales) still open", same(openGroups(), ["Sales"]));
    drop("Leads").querySelector(":scope > .admin-nav-drop").click(); await idle();
    ok("…and opening a dropdown again asks nothing more", asks() === 1); }
  freshCampaigns(); sent.length = 0; draw();
  q("#adminNav .admin-nav-menu-btn").click();
  await wait(() => (sheetGroupItems("Leads") || []).includes("Email campaigns")); await idle();
  ok("opening the phone sheet asks too; the yes redraws it with the sheet still open and Email campaigns in it", asks() === 1 && same(openGroups(), ["phone sheet"]) && same(sheetGroupItems("Leads"), ["Quotes", "Discount codes", "Email campaigns"]));
  d.body.click();
  freshCampaigns(); sent.length = 0; srv.ready = false; draw();
  drop("Sales").querySelector(":scope > .admin-nav-drop").click(); await idle();
  ok("email not set up (emailReady false): asked once, Email campaigns stays out", asks() === 1 && same(dropItems("Leads"), ["Quotes", "Discount codes"]) && w.eval("window._campaignsReady") === false);
  drop("Sales").querySelector(":scope > .admin-nav-drop").click(); drop("Leads").querySelector(":scope > .admin-nav-drop").click(); await idle();
  ok("…and is not asked again when another dropdown opens", asks() === 1);
  d.body.click();
  freshCampaigns(); sent.length = 0; srv.ready = true; srv.fail = true; draw();
  drop("Leads").querySelector(":scope > .admin-nav-drop").click(); await idle();
  ok("the question fails: no Email campaigns, nothing said, and the menu doesn't keep asking", asks() === 1 && same(dropItems("Leads"), ["Quotes", "Discount codes"]) && (drop("Leads").querySelector(":scope > .admin-nav-drop").click(), drop("Leads").querySelector(":scope > .admin-nav-drop").click(), true));
  await idle();
  ok("…(still one question after more clicks)", asks() === 1);
  d.body.click();
  srv.fail = false;
  w.history.replaceState(null, "", "#discounts"); w.adminRoute();
  await wait(() => (dropItems("Leads") || []).includes("Email campaigns")); await idle();
  ok("opening Discount codes asks again after a failure; the yes puts Email campaigns in Leads", asks() === 2 && same(dropItems("Leads"), ["Quotes", "Discount codes", "Email campaigns"]));
  freshCampaigns(); sent.length = 0;
  for (const [what, setup] of [
    ["Back office (no discounts.campaigns)", () => asRole("staff")],
    ["Production (no Discount codes)", () => asRole("production")],
    ["Admin with the Email campaigns switch off", () => { asRole("admin"); w.applyFeatures_({ emailCampaigns: false }); }],
    ["Admin with Discount codes switched off", () => { asRole("admin"); w.applyFeatures_({ discounts: false }); }],
    ["a role with Email campaigns but not Discount codes", () => asCustom(only({ "home.counts": "read", "orders.details": "read", "discounts.campaigns": "full" }))],
  ]) {
    setup(); draw();
    const firstDrop = q("#adminNav .admin-nav-row > .admin-nav-group > .admin-nav-drop");
    firstDrop.click(); q("#adminNav .admin-nav-menu-btn").click(); await idle();
    ok(what + ": opening the menus asks nothing", asks() === 0 && w.navCampaignsMayShow_() === false);
    d.body.click(); w.applyFeatures_({});
  }
  asRole("staff"); w.eval("window._campaignsReady = true;"); draw();
  ok("Back office never gets Email campaigns, even once it's known email is set up", same(dropItems("Leads"), ["Quotes", "Discount codes"]) && w.navCampaignsOn_() === false);
  asRole("admin"); w.eval("window._campaignsReady = true;"); w.applyFeatures_({ emailCampaigns: false }); draw();
  ok("…nor does an admin with the switch off", same(dropItems("Leads"), ["Quotes", "Discount codes"]) && w.navCampaignsOn_() === false);
  w.applyFeatures_({});

  // ==============================================================================================================
  console.log("\n=== Right at sign-in (navSignInLoads_) ===");
  // ==============================================================================================================
  {
    const signIn = async (role, held) => {
      freshCampaigns(); sent.length = 0;
      w.eval("adminOrgs = null; adminMe = null; adminPerms = null; adminAreas = null; adminKey = 'cookie'; _adminJustSignedIn = false;");
      w.history.replaceState(null, "", "#discounts");
      srv.me = role;
      w.renderAdminNav();
      let release = null;
      if (held) srv.gate = new Promise(r => { release = r; });
      const done = w.loadAdminOrgList();
      return { done, release };
    };
    srv.ready = true;
    const s = await signIn("admin", true);
    await wait(() => asks() === 1);
    ok("an admin signing in: the Email campaigns question goes before the menu is drawn (no menu while it waits)", asks() === 1 && !q("#adminNav"));
    srv.gate = null; s.release(); await s.done;
    await wait(() => !!d.getElementById("dcPage")); await idle();
    ok("…the first menu already has Email campaigns in Leads", same(dropItems("Leads"), ["Quotes", "Discount codes", "Email campaigns"]));
    ok("…and it was asked once, after who is signed in was known", asks() === 1 && sent.findIndex(b => b.action === "me") < sent.findIndex(b => b.action === "getCampaignStatus"));
    const t = await signIn("staff", false); await t.done; await idle();
    ok("Back office signing in: nothing asked about Email campaigns, and its menu is drawn", asks() === 0 && !!q("#adminNav") && same(dropItems("Leads"), ["Quotes", "Discount codes"]));
    srv.fail = true;
    const f = await signIn("admin", false); await f.done; await idle();
    ok("the question failing at sign-in still draws the menu, without Email campaigns (Discount codes, opened next, asks once more for itself)", asks() === 2 && !!q("#adminNav") && same(dropItems("Leads"), ["Quotes", "Discount codes"]));
    srv.fail = false; srv.me = null;
    asRole("admin");
  }

  // ==============================================================================================================
  console.log("\n=== The Discount codes page ===");
  // ==============================================================================================================
  freshCampaigns(); srv.ready = true;
  w.history.replaceState(null, "", "#discounts"); w.adminRoute();
  await wait(() => !!d.getElementById("dcPage") && !/Loading…/.test(d.getElementById("dcBody").textContent)); await idle();
  ok("#discounts: heading and browser tab say “Discount codes”", text(q("#app h1")) === "Discount codes" && / — Discount codes \(Admin\)$/.test(d.title));
  ok("…with no tabs (Email campaigns is its own page) and no “Marketing”", !q(".dc-tabs") && !q(".dc-tab") && !q("#dcTabCampaigns") && !/Marketing/.test(text(app)) && !/Email campaigns/.test(text(q("#app .org-hero"))));
  ok("…and the old tab styles are gone from the stylesheet", !/\.dc-tabs?\b/.test(read("public/admin.css")));

  // ==============================================================================================================
  console.log("\n=== Email campaigns, its own page (#campaigns) ===");
  // ==============================================================================================================
  const goTo = async (hash, until) => { w.location.hash = hash; const r = await wait(until); await idle(); return r; };
  const toNeutral = async () => { if (hashNow() !== "discounts") await goTo("#discounts", () => !!d.getElementById("dcPage")); };
  // A failing script first (nothing loaded yet).
  srv.scriptFail = true; scriptLoads.length = 0;
  await goTo("#campaigns", () => /Couldn't load the Email campaigns page/.test(text(app)));
  ok("its script won't load: “Couldn't load the Email campaigns page. Check your connection and reload the page.”", text(q("#app .admin-empty")) === "Couldn't load the Email campaigns page. Check your connection and reload the page.");
  ok("…under the Email campaigns heading and title, at #campaigns", text(q("#app h1")) === "Email campaigns" && / — Email campaigns \(Admin\)$/.test(d.title) && hashNow() === "campaigns");
  srv.scriptFail = false;
  await toNeutral();
  scriptLoads.length = 0; drawnCampaigns.length = 0;
  await goTo("#campaigns", () => !!d.getElementById("cmpList") && /No campaigns yet/.test(text(d.getElementById("cmpBody"))));
  ok("tried again it loads (campaign-render.js, then admin-campaigns.js) and draws the list", same(scriptLoads, ["campaign-render.js", "admin-campaigns.js"]) && same(drawnCampaigns, [null]));
  ok("…headed “Email campaigns” with no crumbs to a Marketing page, the browser tab too", text(q("#app h1")) === "Email campaigns" && / — Email campaigns \(Admin\)$/.test(d.title) && !/Marketing/.test(text(q("#app .admin-hero"))) && !q("#app .admin-hero a[href]"));
  ok("…“No campaigns yet. Start one with “+ New campaign”.”, and Leads → Email campaigns lit", text(d.getElementById("cmpBody")) === "No campaigns yet. Start one with “+ New campaign”." &&
    drop("Leads").querySelector('[data-h="campaigns"]').classList.contains("active"));
  await toNeutral(); drawnCampaigns.length = 0; scriptLoads.length = 0;
  await goTo("#campaigns/new", () => drawnCampaigns.length === 1); await idle();
  ok("#campaigns/new opens a new campaign (renderCampaigns with “new”), the scripts not asked for again", same(drawnCampaigns, ["new"]) && scriptLoads.length === 0);
  await toNeutral(); drawnCampaigns.length = 0;
  await goTo("#campaigns/12", () => /That campaign isn't here/.test(text(app)));
  ok("#campaigns/12 opens campaign 12 (renderCampaigns with 12)", same(drawnCampaigns, [12]) && hashNow() === "campaigns/12");
  { const crumbs = qa("#app .admin-hero a[href]").map(a => text(a) + " → " + a.getAttribute("href"));
    ok("…one that can't be found: the server's sentence under the Email campaigns heading, its crumbs Email campaigns › Campaign",
      text(q("#app .cust-err")) === "That campaign isn't here." && text(q("#app h1")) === "Email campaigns" && crumbs.length === 1 && /^Email campaigns → #\/?campaigns$/.test(crumbs[0]) && /Email campaigns\s*›?\s*Campaign/.test(text(q("#app .admin-hero")))); }
  await toNeutral(); drawnCampaigns.length = 0;
  await goTo("#campaigns/abc", () => drawnCampaigns.length === 1 && !!d.getElementById("cmpList")); await idle();
  ok("#campaigns/abc (not a number) is the list", same(drawnCampaigns, [null]));

  console.log("\n=== Old #discounts/campaigns… addresses ===");
  for (const [old, now, sub] of [["discounts/campaigns", "campaigns", null], ["discounts/campaigns/12", "campaigns/12", 12], ["discounts/campaigns/new", "campaigns/new", "new"]]) {
    await toNeutral(); drawnCampaigns.length = 0;
    const len = w.history.length;
    await goTo("#" + old, () => drawnCampaigns.length === 1); await idle();
    ok("#" + old + " lands on #" + now + ", in place (no extra step in the history)", hashNow() === now && same(drawnCampaigns, [sub]) && w.history.length === len + 1);
  }
  w.history.back(); await pause(40); await idle();
  ok("…Back from there goes to the page before it (Discount codes), not to the old address", hashNow() === "discounts");
  await toNeutral(); drawnCampaigns.length = 0;
  { const real = w.history.replaceState;
    w.history.replaceState = () => { throw new Error("not allowed here"); };
    await goTo("#discounts/campaigns/12", () => drawnCampaigns.length >= 1); await idle();
    w.history.replaceState = real;
    ok("a browser that won't replace the address still lands on #campaigns/12", hashNow() === "campaigns/12" && drawnCampaigns.includes(12) && !drawnCampaigns.some(s => s !== 12)); }
  await toNeutral(); drawnCampaigns.length = 0;
  await goTo("#discounts/campaignsx", () => !!d.getElementById("dcPage") || !!d.getElementById("roleOffPanel") || hashNow() !== "discounts/campaignsx"); await idle();
  ok("#discounts/campaignsx is no old campaigns address: it is not turned into one", !/^campaigns/.test(hashNow()) && drawnCampaigns.length === 0);

  console.log("\n=== Who gets the Email campaigns page ===");
  await toNeutral(); freshCampaigns(); srv.ready = false; drawnCampaigns.length = 0;
  await goTo("#campaigns", () => hashNow() === "discounts" && !!d.getElementById("dcPage"));
  ok("email not set up: #campaigns shows Discount codes instead (at #discounts)", hashNow() === "discounts" && text(q("#app h1")) === "Discount codes" && drawnCampaigns.length === 0);
  freshCampaigns(); srv.ready = true;
  asRole("staff");
  w.history.replaceState(null, "", "#nowhere");
  sent.length = 0;
  await goTo("#campaigns", () => hashNow() === "discounts" && !!d.getElementById("dcPage"));
  ok("Back office (Discount codes Read, Email campaigns none): Discount codes, and the server isn't asked", text(q("#app h1")) === "Discount codes" && drawnCampaigns.length === 0 && asks() === 0);
  asRole("production");
  await goTo("#campaigns/12", () => !!d.getElementById("roleOffPanel"));
  ok("Production: “Not available to you” at #campaigns/12", /Not available to you\./.test(text(app)) && drawnCampaigns.length === 0);
  asRole("admin"); w.applyFeatures_({ emailCampaigns: false });
  w.history.replaceState(null, "", "#nowhere");
  await goTo("#campaigns", () => hashNow() === "discounts" && !!d.getElementById("dcPage"));
  ok("the Email campaigns switch off: Discount codes", text(q("#app h1")) === "Discount codes" && drawnCampaigns.length === 0);
  w.applyFeatures_({ discounts: false });
  await goTo("#campaigns", () => !!d.getElementById("featureOffPanel"));
  ok("Discount codes switched off: #campaigns says “Discount codes is turned off”", /Discount codes is turned off/.test(text(app)) && d.getElementById("featureOffPanel").dataset.feature === "discounts" && drawnCampaigns.length === 0);
  w.applyFeatures_({});
  w.history.replaceState(null, "", "#nowhere");
  await goTo("#discounts", () => !!d.getElementById("dcPage"));
  { let release; srv.scriptGate = new Promise(r => { release = r; });
    w.eval("_campaignsPagePromise = null; window.OddCampaignRender = undefined;");
    Object.defineProperty(w, "renderCampaigns", { configurable: true, value: undefined, writable: true });
    // Watched again from scratch: the script defines it once it has loaded.
    let real = null;
    Object.defineProperty(w, "renderCampaigns", { configurable: true, get: () => (real ? function (a, s) { drawnCampaigns.push(s); return real.apply(this, arguments); } : undefined), set: (v) => { real = v; } });
    drawnCampaigns.length = 0;
    w.location.hash = "#campaigns";
    await wait(() => scriptLoads.filter(s => s === "admin-campaigns.js").length >= 1); await pause(30);
    w.location.hash = "#discounts";
    await wait(() => !!d.getElementById("dcPage"));
    srv.scriptGate = null; release(); await pause(60); await idle();
    ok("the address moved on while the script loaded: the campaigns list isn't drawn over the page now open", drawnCampaigns.length === 0 && hashNow() === "discounts" && !!d.getElementById("dcPage")); }

  ok("the admin page threw nothing along the way", pageErrors.length === 0) || console.log(pageErrors.join("\n"));
  dom.window.close();
}

async function storefrontPart() {
  // ================================================================================================================
  // The shop's cart: the soonest ship date
  // ================================================================================================================
  const NOTE = "This is an estimate — you'll get a firmer date once we accept your order.";
  const products = [
    { id: "tee", type: "shirt", name: "Club tee", sub: "", images: [], features: [], sizePricing: { M: 20, XL: 22 }, personalizationPrice: null },
    { id: "cap", type: "cap", name: "Club cap", sub: "", images: [], features: [], flatPrice: 16, personalizationPrice: null },
    { id: "polo", type: "shirt", name: "Club polo", sub: "", images: [], features: [], configurable: true, garmentColors: ["Navy", "Red"], sizePricing: { M: 30 }, personalizationPrice: null,
      locations: [{ key: "front", label: "Front", locationId: 1, graphicIds: [1] }] },
    { id: "pattern", type: "digital", name: "Stitch pattern", sub: "", images: [], features: [], flatPrice: 5, digital: true, personalizationPrice: null },
  ];
  const catalogOf = (extra, top) => Object.assign({ status: "ok", orgId: "o1", catalog: Object.assign({ name: "Example Club", eyebrow: "", accent: "#123456", ready: true, desc: "",
    designImages: { shirt: "", cap: "", detail: "" }, enabledPayments: ["Check"], salesTaxRate: 0,
    graphics: [{ id: 1, name: "Club logo", kind: "embroidery", imageUrl: "", thumbUrl: "", addOnCents: 0, inkColors: ["Gold"], allowedLocations: [], allowedGarmentColors: [] }],
    products }, extra) }, top || {});
  async function shop(cat, seed) {
    const calls = [], est = { queue: [], errors: [] };
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => { if (!/Not implemented/.test(e.message)) est.errors.push(e.message); });
    const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: "https://club.example.com/", pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win) {
        for (const [k, v] of Object.entries(seed || {})) win.sessionStorage.setItem(k, JSON.stringify(v));
        win.fetch = async (u, opts) => {
          const body = opts && opts.body ? JSON.parse(opts.body) : null;
          calls.push({ url: String(u), body });
          if (String(u).startsWith("/api/catalog")) return reply(200, cat);
          if (String(u).startsWith("/api/orders") && body && body.action === "estimateShipDate") {
            const s = est.queue.shift() || { body: { ok: true, shipDay: "2026-12-08", note: NOTE } };
            if (s.gate) await s.gate;
            if (s.throws) throw new Error(s.throws);
            if (s.badJson) return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); }, text: async () => "<html>" };
            return reply(s.status || 200, s.body);
          }
          // The large order discount (migrations/0132): what the test sets, else nothing off.
          if (String(u).startsWith("/api/orders") && body && body.action === "largeOrderDiscount") return reply(200, est.large || { status: "ok", ok: true, cents: 0 });
          if (String(u).startsWith("/api/orders")) return reply(200, { status: "ok", checkoutToken: "tok-1" });
          return reply(200, {});
        };
        win.alert = (m) => { est.errors.push("alert: " + m); };
        win.scrollTo = () => {};
      } });
    const w = dom.window;
    await pause(150);
    return { dom, w, d: w.document, calls, est };
  }
  const estCalls = (calls) => calls.filter(c => c.body && c.body.action === "estimateShipDate");
  const lineOf = (d) => d.getElementById("shipEstimate");
  const lineText = (d) => { const el = lineOf(d); return el ? el.textContent.replace(/\s+/g, " ").trim() : null; };
  const add = (d, pid) => d.querySelector(`[data-action="add"][data-pid="${pid}"]`).click();
  const plus = (d, i) => d.querySelectorAll('.cart-line [data-action="qty"][data-d="1"]')[i || 0].click();
  const held = () => { let release; const gate = new Promise(r => { release = r; }); return { gate, release }; };

  console.log("\n=== The ship date only when the shop shows it ===");
  {
    const { dom, d, calls } = await shop(catalogOf({}));
    add(d, "cap"); await pause(900);
    ok("catalog.shipEstimate not sent (an older server): no line and nothing asked", !lineOf(d) && estCalls(calls).length === 0 && !/Soonest ship date|Working out/.test(d.getElementById("app").textContent));
    dom.window.close();
  }
  {
    const { dom, d, calls } = await shop(catalogOf({ shipEstimate: false }));
    add(d, "cap"); await pause(900);
    ok("catalog.shipEstimate false: no line and nothing asked", !lineOf(d) && estCalls(calls).length === 0);
    dom.window.close();
  }
  {
    const { dom, d, calls } = await shop(catalogOf({ shipEstimate: "yes" }));
    add(d, "cap"); await pause(900);
    ok("catalog.shipEstimate anything but true: no line", !lineOf(d) && estCalls(calls).length === 0);
    dom.window.close();
  }
  {
    const { dom, d, calls } = await shop(catalogOf({ shipEstimate: true }, { preview: true }));
    const cartNow = dom.window.eval("cart.push({ productId: 'cap', name: 'Club cap', qty: 1, unitPrice: 16, lineTotal: 16 }); renderTicket(currentOrg, currentOrgId); cart.length");
    await pause(900);
    ok("a preview of unpublished changes: no line and nothing asked", cartNow === 1 && !lineOf(d) && estCalls(calls).length === 0);
    dom.window.close();
  }

  console.log("\n=== Asking, after a pause ===");
  const { dom, w, d, calls, est } = await shop(catalogOf({ shipEstimate: true }));
  ok("an empty cart has no line and asks nothing", !lineOf(d) && (await pause(700), estCalls(calls).length === 0));
  add(d, "cap");
  ok("adding a cap shows “Working out a ship date…” at once", lineText(d) === "Working out a ship date…" && !!lineOf(d).querySelector(".ship-estimate-wait"));
  ok("…in a polite status line under the items, before delivery", lineOf(d).getAttribute("role") === "status" && lineOf(d).getAttribute("aria-live") === "polite" &&
    !!(d.querySelector("#ticketPanel .cart-line").compareDocumentPosition(lineOf(d)) & w.Node.DOCUMENT_POSITION_FOLLOWING) &&
    !/Delivery|pickup/i.test([...d.querySelectorAll("#ticketPanel *")].slice(0, [...d.querySelectorAll("#ticketPanel *")].indexOf(lineOf(d))).map(e => e.childNodes.length && e.children.length === 0 ? e.textContent : "").join(" ")));
  await pause(350);
  ok("…and waits: nothing asked 350 ms later", estCalls(calls).length === 0);
  await wait(() => estCalls(calls).length === 1);
  await pause(20);
  ok("about 600 ms after the change it asks once: estimateShipDate with the shop and the cart's lines (productId, qty, size)",
    estCalls(calls).length === 1 && same(estCalls(calls)[0].body, { action: "estimateShipDate", orgId: "o1", items: [{ productId: "cap", qty: 1, size: "OSFA" }] }) && estCalls(calls)[0].url === "/api/orders");
  await wait(() => /Soonest/.test(lineText(d) || ""));
  ok("the answer: “Soonest ship date: Tue, Dec 8”, the date in bold", lineText(d).startsWith("Soonest ship date: Tue, Dec 8") && lineOf(d).querySelector("b").textContent === "Tue, Dec 8");
  ok("…the day as the server named it, in any time zone (here UTC+14)", process.env.TZ === "Pacific/Kiritimati" && new Date("2026-12-08T12:00:00Z").getDate() === 9 && !/Dec 9/.test(lineText(d)));
  ok("…with the owner's note under it: “" + NOTE + "”", lineOf(d).querySelector(".ship-estimate-note").textContent === NOTE && lineText(d) === "Soonest ship date: Tue, Dec 8 " + NOTE);
  w.eval("renderTicket(currentOrg, currentOrgId)"); await pause(800);
  ok("the cart drawn again without a change keeps the date and asks nothing", lineText(d).startsWith("Soonest ship date: Tue, Dec 8") && estCalls(calls).length === 1);

  console.log("\n=== Quick changes, one request at a time, older answers dropped ===");
  plus(d); await pause(150); plus(d); await pause(150); plus(d);
  ok("three quick + clicks: “Working out a ship date…” again", lineText(d) === "Working out a ship date…");
  await wait(() => estCalls(calls).length === 2); await pause(700);
  ok("…one question after the last of them, for 4 caps", estCalls(calls).length === 2 && same(estCalls(calls)[1].body.items, [{ productId: "cap", qty: 4, size: "OSFA" }]));
  await wait(() => /Soonest/.test(lineText(d) || ""));
  { const h = held();
    est.queue.push({ gate: h.gate, body: { ok: true, shipDay: "2026-12-08" } });
    plus(d);
    await wait(() => estCalls(calls).length === 3);
    plus(d);
    await pause(900);
    ok("a change while a question is out: no second question until the first is back", estCalls(calls).length === 3 && lineText(d) === "Working out a ship date…");
    const h2 = held();
    est.queue.push({ gate: h2.gate, body: { ok: true, shipDay: "2026-12-15" } });
    h.release();
    await wait(() => estCalls(calls).length === 4); await pause(50);
    ok("the first answer (for 5 caps) is dropped: the line still says it's working it out", lineText(d) === "Working out a ship date…");
    ok("…and the next question goes as soon as it's back, for 6 caps", same(estCalls(calls)[3].body.items, [{ productId: "cap", qty: 6, size: "OSFA" }]));
    h2.release();
    await wait(() => /Soonest/.test(lineText(d) || ""));
    ok("…its answer is the one shown: Tue, Dec 15", lineText(d).startsWith("Soonest ship date: Tue, Dec 15") && !/Dec 8/.test(lineText(d))); }
  { const h = held();
    est.queue.push({ gate: h.gate, body: { ok: true, shipDay: "2026-12-22" } });
    plus(d);
    await wait(() => estCalls(calls).length === 5);
    w.eval("currentOrg = Object.assign({}, currentOrg);");   // the shop's page drawn afresh while it was asked
    h.release(); await pause(100);
    ok("an answer that comes back for a page drawn afresh is dropped", lineText(d) === "Working out a ship date…" && estCalls(calls).length === 5);
    w.eval("renderTicket(currentOrg, currentOrgId)"); await pause(100);
    ok("…(the line keeps waiting for its own question)", lineText(d) === "Working out a ship date…"); }
  plus(d);
  await wait(() => /Soonest/.test(lineText(d) || ""));
  ok("the next change asks again and shows its answer", estCalls(calls).length === 6 && /Tue, Dec 8/.test(lineText(d)));
  { const h = held();
    est.queue.push({ gate: h.gate, body: { ok: true, shipDay: "2026-12-29" } });
    plus(d);
    await wait(() => estCalls(calls).length === 7);
    d.querySelector(".remove-x").click();
    ok("emptying the cart while a question is out takes the line away", !lineOf(d) && w.eval("cart.length") === 0);
    h.release(); await pause(100);
    ok("…and the late answer doesn't bring it back", !lineOf(d) && !/Dec 29/.test(d.getElementById("app").textContent)); }
  add(d, "cap"); await pause(200);
  d.querySelector(".remove-x").click(); await pause(900);
  ok("a cap added and taken off again within the pause: nothing asked", estCalls(calls).length === 7 && !lineOf(d));
  add(d, "cap"); await pause(100);
  w.eval("cart[0].qty = 3;");   // changed without the cart being drawn again (its own redraw would ask)
  await pause(900);
  ok("a cart changed under a waiting question (not drawn again): that question isn't sent", estCalls(calls).length === 7);
  w.eval("renderTicket(currentOrg, currentOrgId)");
  await wait(() => estCalls(calls).length === 8); await wait(() => /Soonest/.test(lineText(d) || ""));
  ok("…once drawn, the cart as it is now is asked about", same(estCalls(calls)[7].body.items, [{ productId: "cap", qty: 3, size: "OSFA" }]));
  w.eval("currentOrg = Object.assign({}, currentOrg, { shipEstimate: false }); cart[0].qty = 2; renderTicket(currentOrg, currentOrgId);");
  await pause(900);
  ok("the shop stops showing it (catalog.shipEstimate false): the line goes and nothing is asked", !lineOf(d) && estCalls(calls).length === 8);
  w.eval("currentOrg = Object.assign({}, currentOrg, { shipEstimate: true }); renderTicket(currentOrg, currentOrgId);");
  await wait(() => estCalls(calls).length === 9); await wait(() => /Soonest/.test(lineText(d) || ""));
  ok("…and back on, it asks again", same(estCalls(calls)[8].body.items, [{ productId: "cap", qty: 2, size: "OSFA" }]));

  console.log("\n=== Nothing shown when there is no answer ===");
  const failCases = [
    ["the server says ok:false", { body: { ok: false } }],
    ["the server fails (500)", { status: 500, body: { status: "error", message: "The server had trouble." } }],
    ["the request fails (offline)", { throws: "Failed to fetch" }],
    ["the answer isn't JSON", { badJson: true }],
    ["ok:true with no day", { body: { ok: true } }],
    ["ok:true with a day that isn't a date (“soon”)", { body: { ok: true, shipDay: "soon" } }],
    ["ok:true with a day that doesn't exist (2026-13-45)", { body: { ok: true, shipDay: "2026-13-45" } }],
    ["ok:false even with a day", { body: { ok: false, shipDay: "2026-12-08" } }],
    ["a 500 even with a day in it", { status: 500, body: { ok: true, shipDay: "2026-12-08" } }],
  ];
  for (const [what, ans] of failCases) {
    const before = estCalls(calls).length;
    est.queue.push(ans);
    plus(d);
    await wait(() => estCalls(calls).length === before + 1); await pause(60);
    ok(what + ": the line is empty, no error shown", !!lineOf(d) && lineOf(d).innerHTML === "" && lineText(d) === "" && !/error|trouble|couldn't/i.test(d.getElementById("ticketPanel").textContent));
  }
  ok("an empty line takes no room (the stylesheet hides .ship-estimate:empty)", /\.ship-estimate:empty\{display:none;\}/.test(read("public/index.html")));
  ok("no pop-up and no page error along the way", est.errors.length === 0);
  { const before = estCalls(calls).length;
    plus(d);
    await wait(() => estCalls(calls).length === before + 1); await wait(() => /Soonest/.test(lineText(d) || ""));
    ok("the next change after a failure asks again and shows the date", /Tue, Dec 8/.test(lineText(d))); }

  console.log("\n=== Which lines it asks about ===");
  w.eval("cart.length = 0; renderTicket(currentOrg, currentOrgId);");
  d.querySelector('[data-action="add"][data-pid="polo"]').click();
  await wait(() => estCalls(calls).length > 0 && estCalls(calls)[estCalls(calls).length - 1].body.items[0].productId === "polo");
  { const it = estCalls(calls)[estCalls(calls).length - 1].body.items[0];
    ok("a configured polo is asked about with its choices (config)", it.qty === 1 && !!it.config && typeof it.config === "object" && same(it.config, w.eval("cart[0].config"))); }
  await wait(() => /Soonest/.test(lineText(d) || ""));
  { const before = estCalls(calls).length;
    w.eval("cart.push({ productId: 'pattern', name: 'Stitch pattern', qty: 1, unitPrice: 5, lineTotal: 5 }); renderTicket(currentOrg, currentOrgId);");
    await pause(900);
    ok("adding a download changes nothing to make: no new question, the date stays", estCalls(calls).length === before && /Soonest/.test(lineText(d))); }
  { const before = estCalls(calls).length;
    w.eval("cart.push({ productId: 'cap', name: 'Club cap', qty: 0, unitPrice: 16, lineTotal: 0 }); renderTicket(currentOrg, currentOrgId);");
    await pause(900);
    ok("a line of none is left out too", estCalls(calls).length === before);
    w.eval("cart.pop(); renderTicket(currentOrg, currentOrgId);"); }
  w.eval("cart.splice(0, 1); renderTicket(currentOrg, currentOrgId);");
  { const before = estCalls(calls).length; await pause(900);
    ok("a cart of the download only: no line and nothing asked", w.eval("cart.length") === 1 && w.eval("cart[0].productId") === "pattern" && !lineOf(d) && estCalls(calls).length === before); }
  dom.window.close();
  {
    const s = await shop(catalogOf({ shipEstimate: true }), { "cart:o1": [{ productId: "pattern", name: "Stitch pattern", qty: 2, unitPrice: 5, lineTotal: 10 }] });
    await pause(900);
    ok("a cart of downloads brought back on a new visit: no line and nothing asked", s.w.eval("cart.length") === 1 && !lineOf(s.d) && estCalls(s.calls).length === 0);
    s.d.getElementById("size-tee").value = "M"; add(s.d, "tee");
    await wait(() => estCalls(s.calls).length === 1);
    ok("…a tee added: only the tee is asked about (M, the selected size, as one piece)", same(estCalls(s.calls)[0].body.items, [{ productId: "tee", qty: 1, size: "M" }]));
    s.dom.window.close();
  }
  {
    const s = await shop(catalogOf({ shipEstimate: true, enabledPayments: ["Card", "Check"], giftCards: { sellOnline: true, amounts: [25, 50], min: 10, max: 200 } }));
    const btn = s.d.querySelector('[data-action="giftbuy-open"]');
    ok("(the shop sells gift cards online)", !!btn);
    btn.click(); await pause(900);
    ok("buying a gift card (bought on its own, never in the cart): no ship date and nothing asked", !!s.d.querySelector(".giftbuy") && !lineOf(s.d) && !/Soonest ship date|Working out/.test(s.d.getElementById("app").textContent) && estCalls(s.calls).length === 0);
    s.dom.window.close();
  }

  console.log("\n=== Never in the way of placing the order ===");
  {
    const s = await shop(catalogOf({ shipEstimate: true }));
    const h = held();
    s.est.queue.push({ gate: h.gate, body: { ok: true, shipDay: "2026-12-08" } });
    add(s.d, "cap");
    await wait(() => estCalls(s.calls).length === 1);
    s.d.getElementById("custName").value = "Pat Example";
    s.d.getElementById("custContact").value = "pat@example.com";
    s.d.getElementById("custPaymentMethod").value = "Check";
    s.d.getElementById("placeOrderBtn").click();
    await wait(() => !!s.d.querySelector(".confirmation"));
    const order = s.calls.find(c => c.url.startsWith("/api/orders") && c.body && c.body.action !== "estimateShipDate");
    ok("an order placed while the date is still being worked out goes through", !!order && !!s.d.querySelector(".confirmation"));
    ok("…without anything about the ship date in it", !/ship(Day|Estimate)|estimate/i.test(JSON.stringify(order.body)));
    ok("…and the confirmation doesn't show the estimate (the firmer date comes later)", !/Soonest ship date|Working out a ship date/.test(s.d.querySelector(".confirmation").textContent));
    h.release(); await pause(100);
    ok("…the late answer changes nothing and breaks nothing", !!s.d.querySelector(".confirmation") && !lineOf(s.d) && s.est.errors.length === 0);
    s.dom.window.close();
  }
  {
    const s = await shop(catalogOf({ shipEstimate: true }));
    s.est.queue.push({ throws: "Failed to fetch" });
    add(s.d, "cap");
    await wait(() => estCalls(s.calls).length === 1); await pause(50);
    s.d.getElementById("custName").value = "Pat Example";
    s.d.getElementById("custContact").value = "pat@example.com";
    s.d.getElementById("custPaymentMethod").value = "Check";
    s.d.getElementById("placeOrderBtn").click();
    await wait(() => !!s.d.querySelector(".confirmation"));
    ok("an order placed after the date couldn't be worked out goes through too", !!s.d.querySelector(".confirmation") && s.est.errors.length === 0);
    s.dom.window.close();
  }
  ok("the line is only in the cart: the order confirmation's source never draws it", (read("public/storefront.js").match(/shipEstimateHtml_\(/g) || []).length === 2);

  console.log("\n=== A shop with set delivery dates (migrations/0131) ===");
  const DEL = { day: "2027-01-04", orderBy: "2026-12-21", nextDay: "2027-02-01", label: "meeting", movedForCapacity: false };
  const placeOrder = async (s) => {
    s.d.getElementById("custName").value = "Pat Example";
    s.d.getElementById("custContact").value = "pat@example.com";
    s.d.getElementById("custPaymentMethod").value = "Check";
    s.d.getElementById("placeOrderBtn").click();
    await wait(() => !!s.d.querySelector(".confirmation"));
    return s.calls.find(c => c.url.startsWith("/api/orders") && c.body && c.body.action !== "estimateShipDate");
  };
  {
    const s = await shop(catalogOf({ shipEstimate: true, deliveryDates: true }));
    s.est.queue.push({ gate: new Promise(() => {}) });
    add(s.d, "cap");
    ok("while asking, the line speaks of a delivery date", lineText(s.d) === "Working out a delivery date…");
    s.dom.window.close();
  }
  {
    const s = await shop(catalogOf({ shipEstimate: true, deliveryDates: true }));
    s.est.queue.push({ body: { ok: true, note: NOTE, delivery: DEL } });
    add(s.d, "cap");
    await wait(() => /At the/.test(lineText(s.d) || ""));
    ok("the delivery date: “At the meeting: Mon, Jan 4”, the date in bold", lineText(s.d).startsWith("At the meeting: Mon, Jan 4") && lineOf(s.d).querySelector("b").textContent === "Mon, Jan 4");
    ok("…when to order by, and where a later order goes", /Order by Mon, Dec 21 to have it at this meeting\. Orders after that arrive at the Mon, Feb 1 meeting\./.test(lineText(s.d)));
    ok("…with the estimate note, and no ship date or choice", lineText(s.d).endsWith(NOTE) && !/Soonest ship date/.test(lineText(s.d)) && !lineOf(s.d).querySelector("input"));
    ok("…and the cart's Delivery says so", !!s.d.querySelector(".shipping-meeting") && /At the meeting, Mon, Jan 4 — no shipping to pay/.test(s.d.querySelector(".shipping-meeting").textContent));
    const order = await placeOrder(s);
    ok("the order asks for that delivery date", !!order && order.body.deliveryDate === "2027-01-04");
    ok("…brought to the meeting: no shipping, no address, no delivery option, said as the meeting", !!order && order.body.shippingCost === 0 &&
      order.body.shippingAddress === null && order.body.deliveryOptionId === null && order.body.shippingQuoteToken === null && order.body.shippingMethod === "At the meeting");
    s.dom.window.close();
  }
  {
    const s = await shop(catalogOf({ shipEstimate: true, deliveryDates: true, deliveryDatesOnly: true }));
    s.est.queue.push({ body: { ok: false } });
    add(s.d, "cap");
    await pause(900);
    const order = await placeOrder(s);
    ok("a shop that only delivers on its dates, with no date for this cart: no order is sent, and the shopper is told why",
      !order && /No delivery date is open for this order/.test(s.d.body.textContent));
    s.dom.window.close();
  }
  {
    const s = await shop(catalogOf({ shipEstimate: true, deliveryDates: true }));
    s.est.queue.push({ body: { ok: true, note: NOTE, delivery: { ...DEL, day: "2027-02-01", orderBy: "2027-01-18", nextDay: "2027-03-01", movedForCapacity: true } } });
    add(s.d, "cap");
    await wait(() => /At the/.test(lineText(s.d) || ""));
    ok("a schedule too full for an earlier date says so instead of the order-by day",
      lineText(s.d).startsWith("At the meeting: Mon, Feb 1") && /too full for an earlier meeting, so this order will be ready for this one/.test(lineText(s.d)) && !/Order by/.test(lineText(s.d)));
    s.dom.window.close();
  }
  {
    const s = await shop(catalogOf({ shipEstimate: true, deliveryDates: true }));
    s.est.queue.push({ body: { ok: true, note: NOTE, shipDay: "2026-12-18", delivery: { ...DEL, orderBy: "" } } });
    add(s.d, "cap");
    await wait(() => /At the/.test(lineText(s.d) || ""));
    const radios = [...lineOf(s.d).querySelectorAll('input[name="shipEstChoice"]')];
    ok("customers who may choose shipping see both, the delivery date picked first", radios.length === 2 && radios[0].value === "delivery" && radios[0].checked &&
      /Shipped — soonest ship date: Fri, Dec 18/.test(lineText(s.d)));
    ok("…with no order-by sentence when the shop sets no minimum", !/Order by/.test(lineText(s.d)));
    radios[1].click();
    radios[1].dispatchEvent(new s.w.Event("change", { bubbles: true }));
    s.w.eval("renderTicket(currentOrg, currentOrgId)"); await pause(50);
    ok("the pick survives the cart being drawn again", lineOf(s.d).querySelector('input[value="ship"]').checked);
    const order = await placeOrder(s);
    ok("shipping picked: the order asks for no delivery date", !!order && !("deliveryDate" in order.body));
    s.dom.window.close();
  }
  console.log("\n=== The large order discount (migrations/0132) ===");
  {
    const largeCalls = (calls) => calls.filter(c => c.body && c.body.action === "largeOrderDiscount");
    const large = (d) => d.querySelector(".ticket-large-order-line");
    let s = await shop(catalogOf({}));
    add(s.d, "cap"); await pause(900);
    ok("a shop without the flag: nothing asked, no line", largeCalls(s.calls).length === 0 && !large(s.d));
    s.dom.window.close();
    s = await shop(catalogOf({ largeOrder: true }));
    s.est.large = { status: "ok", ok: true, cents: 0 };
    s.d.getElementById("size-tee").value = "M"; add(s.d, "tee"); await pause(900);
    ok("with the flag: the cart is asked about once it settles, with each line's size", largeCalls(s.calls).length === 1 &&
      same(largeCalls(s.calls)[0].body, { action: "largeOrderDiscount", orgId: "o1", items: [{ productId: "tee", qty: 1, size: "M" }] }));
    ok("…nothing off: no line", !large(s.d));
    s.est.large = { status: "ok", ok: true, cents: 300 };
    plus(s.d); await pause(900);
    ok("the cart changed: asked again, and $3.00 off shows as Large order discount", largeCalls(s.calls).length === 2 && !!large(s.d) &&
      /Large order discount\s*−\$3\.00/.test(large(s.d).textContent.replace(/\s+/g, " ")));
    ok("…and comes off the total ($40.00 of tees, $37.00 to pay)", /\$37\.00/.test(s.d.querySelector(".t-amount").textContent));
    s.est.large = { status: "ok", ok: true, cents: 0 };
    plus(s.d); await pause(900);
    ok("the next cart gets nothing off: the line goes", largeCalls(s.calls).length === 3 && !large(s.d) && /\$60\.00/.test(s.d.querySelector(".t-amount").textContent));
    s.dom.window.close();
  }

  for (const [what, del] of [["a delivery day that isn't a date", { ...DEL, day: "soon" }], ["no delivery and no ship day", null]]) {
    const s = await shop(catalogOf({ shipEstimate: true, deliveryDates: true }));
    s.est.queue.push({ body: { ok: true, note: NOTE, ...(del ? { delivery: del } : {}) } });
    add(s.d, "cap");
    await wait(() => estCalls(s.calls).length === 1); await pause(80);
    ok(`${what}: nothing shown`, lineText(s.d) === "");
    s.dom.window.close();
  }
}

(async () => {
  await adminPart();
  await storefrontPart();
  finished = true;
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); console.log("the test crashed: false"); process.exit(1); });
