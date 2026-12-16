process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The remembered shop and the menu bar's one Shop picker (public/admin.js: adminWorkingShop_, adminSetWorkingShop_,
// workingShopResolve_, adminLastShop_, navShopHtml_). The real admin.js in jsdom; the shops and the people are invented.
//   1. The pure rule: nothing remembered is the first shop (never All shops); a remembered shop or "all" is kept;
//      a shop that is gone, or "all" for someone who sees one shop, falls back.
//   2. First visit: the first shop, and the key is written so the next page load finds it.
//   3. A shop (or All shops) picked is kept in localStorage and survives a reload (the in-page copy dropped).
//   4. A remembered shop the signed-in person can't see falls back to the first shop and rewrites the key.
//   5. A pages that needs one concrete shop gets the working shop, or the last concrete one while "all" is picked.
//   6. An address that names a shop: orders/<id>, orders/all, designs/<id>, catalog/orgs/<id>/…; none for the board.
//   7. The picker: All shops + every shop for someone who sees several; none for one shop; none on a concrete-only page's All.
//   8. Changing the shop tells the page ("shopchange"); picking the same one again does not.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const pause = (ms) => new Promise(r => setTimeout(r, ms));
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const SHOPS = [
  { orgId: "club", name: "Example Club", subdomain: "club404", ready: true, enabledPayments: {} },
  { orgId: "team", name: "Sample Team", subdomain: "team7", ready: true, enabledPayments: {} },
  { orgId: "soon", name: "A Very Long Shop Name That Keeps Going And Going For A Narrow Screen", subdomain: "soon1", ready: false, enabledPayments: {} },
];
const KEY = "odd_working_shop";

(async () => {
  class Loader extends ResourceLoader {
    fetch(url) { const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script|Could not load link/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) { win.scrollTo = () => {}; win.fetch = async () => ({ ok: true, status: 200, json: async () => ({ status: "ok" }), text: async () => "{}", headers: { get: () => null } }); } });
  const w = dom.window, d = w.document;
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; siteInfo_ = { rootDomain: "example.com" };');
  w.eval(roles.asRole("admin", { id: 1, name: "Pat" }));
  const setShops = (list) => w.eval("adminOrgs = " + JSON.stringify(list) + ";");
  const reload = () => { w.eval("window._adminWorkingShop = undefined; window._adminLastShop = undefined;"); };   // the in-page copy goes; localStorage stays
  const ids = ["club", "team", "soon"];

  console.log("=== 1. The rule ===");
  ok("nothing remembered: the first shop, not All shops", w.workingShopResolve_("", ids) === "club");
  ok("a remembered shop is kept", w.workingShopResolve_("team", ids) === "team");
  ok("\"all\" is kept when the person picked it and sees several shops", w.workingShopResolve_("all", ids) === "all");
  ok("a shop that is gone falls back to the first", w.workingShopResolve_("old", ids) === "club");
  ok("\"all\" for someone who sees one shop is that shop", w.workingShopResolve_("all", ["team"]) === "team");
  ok("no shops: nothing", w.workingShopResolve_("club", []) === "");

  console.log("\n=== 2. First visit ===");
  w.localStorage.clear(); setShops(SHOPS); reload();
  ok("the first shop in the list", w.adminWorkingShop_() === "club");
  ok("…and it is never All shops by default", w.adminWorkingShop_() !== "all" && w.adminWorkingOrgFilter_() === "club");
  ok("…written to this browser, so the next load finds it", w.localStorage.getItem(KEY) === "club");

  console.log("\n=== 3. Remembered ===");
  ok("picking a shop returns it", w.adminSetWorkingShop_("team") === "team");
  ok("it is kept in this browser (one key)", w.localStorage.getItem(KEY) === "team");
  reload();
  ok("a reload (or a new tab) finds the same shop", w.adminWorkingShop_() === "team");
  w.adminSetWorkingShop_("all"); reload();
  ok("All shops, picked, is remembered too", w.adminWorkingShop_() === "all" && w.localStorage.getItem(KEY) === "all" && w.adminWorkingOrgFilter_() === "");
  ok("an id that is no shop is ignored", w.adminSetWorkingShop_("nope") === "all" && w.localStorage.getItem(KEY) === "all");

  console.log("\n=== 4. Not allowed or gone ===");
  w.localStorage.setItem(KEY, "team"); reload(); setShops([SHOPS[0]]);
  ok("a shop this person can't see: back to the first they can", w.adminWorkingShop_() === "club");
  ok("…and the key is rewritten", w.localStorage.getItem(KEY) === "club");
  w.localStorage.setItem(KEY, "all"); reload();
  ok("\"all\" with a single shop is that shop; no narrowing filter", w.adminWorkingShop_() === "club" && w.adminWorkingOrgFilter_() === "");
  setShops(SHOPS);

  console.log("\n=== 5. Pages that need one shop ===");
  w.adminSetWorkingShop_("team");
  ok("the working shop", w.adminLastShop_() === "team");
  w.adminSetWorkingShop_("all");
  ok("on All shops, the last single shop worked on", w.adminLastShop_() === "team");
  reload(); w.localStorage.setItem(KEY, "all");
  ok("…and after a reload on All shops, the first", w.adminLastShop_() === "club");
  w.adminNoteShop_("soon");
  ok("opening a shop's page makes it the working shop", w.adminWorkingShop_() === "soon" && w.localStorage.getItem(KEY) === "soon");
  w.adminNoteShop_("all");
  ok("noting \"all\" as a shop does nothing", w.adminWorkingShop_() === "soon");

  console.log("\n=== 6. Addresses ===");
  const at = (h) => w.adminAddressShop_(h);
  ok("orders/<shop>, designs/<shop>, graphics/<shop>, wizard/<shop>, setup/<shop>", at("orders/club") === "club" && at("designs/team/3") === "team" && at("graphics/club") === "club" && at("wizard/team/products") === "team" && at("setup/soon") === "soon");
  ok("catalog/orgs/<shop>/…", at("catalog/orgs/team/products") === "team" && at("catalog/orgs/club/edit") === "club");
  ok("orders/all is All shops", at("orders/all") === "all");
  ok("no shop: the board, a new shop, and every other page", at("orders/board") === null && at("wizard/new") === null && at("orders") === null && at("quotes") === null && at("catalog") === null && at("") === null);

  console.log("\n=== 7. The picker ===");
  const app = d.getElementById("app") || (() => { const a = d.createElement("div"); a.id = "app"; d.body.appendChild(a); return a; })();
  w.localStorage.setItem(KEY, "team"); reload();
  w.history.replaceState(null, "", "#quotes");
  w.renderAdminNav();
  const sels = () => Array.from(d.querySelectorAll("#adminNav select.admin-nav-shop-sel"));
  ok("the menu bar has the picker (once for the row, once for the phone's bar)", sels().length === 2 && !!d.querySelector("#adminNav .admin-nav-row .admin-nav-shop-sel") && !!d.querySelector("#adminNav .admin-nav-mobile .admin-nav-shop-sel"));
  const s0 = sels()[0];
  ok("All shops, then every shop", Array.from(s0.options).map(o => o.value).join() === "all,club,team,soon");
  ok("the working shop is the one shown", s0.value === "team");
  ok("a long name is kept whole (the page's CSS cuts it short)", Array.from(s0.options).some(o => /A Very Long Shop Name That Keeps Going/.test(o.textContent)));
  w.adminSetWorkingShop_("all"); w.renderAdminNav();
  ok("All shops shows as picked", sels()[0].value === "all" && !d.querySelector("#adminNav .admin-nav-shop.narrow"));
  w.adminSetWorkingShop_("club"); w.renderAdminNav();
  ok("one shop is marked as narrowing the view", !!d.querySelector("#adminNav .admin-nav-shop.narrow"));
  w.history.replaceState(null, "", "#designs/team"); w.renderAdminNav();
  ok("on a page that needs one shop (Designs) it shows that shop and has no All shops", sels()[0].value === "team" && !Array.from(sels()[0].options).some(o => o.value === "all"));
  w.history.replaceState(null, "", "#orders/team"); w.renderAdminNav();
  ok("on a shop's Orders it keeps All shops", Array.from(sels()[0].options).some(o => o.value === "all"));
  setShops([SHOPS[0]]); w.renderAdminNav();
  ok("someone who sees one shop gets no picker", sels().length === 0 && !d.querySelector("#adminNav .admin-nav-shop"));
  setShops(SHOPS); w.renderAdminNav();

  w.adminSetWorkingShop_("team");
  for (const home of ["#home", "#home/paid", ""]) {
    w.history.replaceState(null, "", home || "#"); w.renderAdminNav();
    ok(`on Home ("${home}") the picker reads All shops and can't be changed`, sels()[0].value === "all" && sels()[0].disabled && !d.querySelector("#adminNav .admin-nav-shop.narrow"));
  }
  ok("…and the remembered shop is kept", w.localStorage.getItem(KEY) === "team");
  w.history.replaceState(null, "", "#quotes"); w.renderAdminNav();
  ok("leaving Home, the picker shows the remembered shop again", sels()[0].value === "team" && !sels()[0].disabled);

  console.log("\n=== 8. The page is told ===");
  w.adminSetWorkingShop_("club");
  const heard = [];
  w.addEventListener("shopchange", (e) => heard.push(e.detail.was + ">" + e.detail.shop));
  w.adminSetWorkingShop_("team"); w.adminSetWorkingShop_("team"); w.adminSetWorkingShop_("all");
  ok("each change, once: club>team, team>all — the same shop again says nothing", heard.join() === "club>team,team>all");

  finished = true;
  process.exit(process.exitCode || 0);
})();
