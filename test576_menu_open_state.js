process.env.TZ = "UTC";
// The admin's menu tells screen readers what it shows: each dropdown button (and the phone's Menu) says whether it is
// open and which list it opens, however it closes, and the current page's button is marked. The real admin.js in jsdom.
const fs = require("fs");

const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const wait = (ms) => new Promise(r => setTimeout(r, ms));
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

async function admin() {
  const sent = [];
  class Loader extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(/\/admin\.js(\?|$)/.test(url) ? read("public/admin.js") : "")); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: new VirtualConsole(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.fetch = async (url, init) => {
        const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        sent.push(b);
        const body = { status: "ok", updated: 2, productId: b.newProductId };
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
      };
    } });
  const w = dom.window, d = w.document;
  await wait(150);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }, { orgId: "band", name: "Example Band" }];');
  w.applyFeatures_({});
  const dlg = () => [...d.querySelectorAll(".confirm-modal")].pop();
  return { w, d, sent, of: (a) => sent.filter(b => b.action === a), dlg,
    q: () => { const x = dlg(); return x ? x.dataset.message.replace(/\s+/g, " ") : ""; },
    press: async (id) => { dlg().querySelector(id).click(); await wait(40); } };
}

(async () => {
  const p = await admin(), { w, d } = p;
  w.eval('adminSetHash("customers")');
  w.renderAdminNav();
  const drops = () => [...d.querySelectorAll("#adminNav .admin-nav-group > button")];
  const open = () => drops().filter(b => b.getAttribute("aria-expanded") === "true");
  const right = () => drops().every(b => b.getAttribute("aria-expanded") === String(b.parentNode.classList.contains("open")));
  const drop = (t) => drops().find(b => b.textContent.trim() === t);

  console.log("=== Open and closed ===");
  ok("every dropdown starts closed and says so", drops().length >= 4 && open().length === 0 && right());
  const lists = drops().map(b => d.getElementById(b.getAttribute("aria-controls")));
  ok("each names its own list", lists.every((l, i) => l && l.parentNode === drops()[i].parentNode && l.classList.contains("admin-nav-menu")) && new Set(lists).size === lists.length);
  drop("Sales").click();
  ok("opened: says so", open().length === 1 && open()[0] === drop("Sales") && right());
  drop("Leads").click();
  ok("opening another closes the first", open().length === 1 && open()[0] === drop("Leads") && right());
  drop("Leads").click();
  ok("pressed again: closed", open().length === 0 && right());
  drop("Sales").click(); drop("Sales").focus();
  d.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  ok("Escape: closed, with the focus on its button", open().length === 0 && right() && d.activeElement === drop("Sales"));
  drop("Sales").click(); d.getElementById("app").click();
  ok("a click elsewhere: closed", open().length === 0 && right());
  drop("Sales").click(); w.navRedrawKeepOpen_();
  ok("redrawn while open: still open, and says so", open().length === 1 && open()[0] === drop("Sales") && right());
  const menu = d.querySelector(".admin-nav-menu-btn");
  menu.click();
  ok("the phone's Menu says it too", open().length === 1 && open()[0] === menu && right() && menu.getAttribute("aria-controls") === "adminNavSheet");
  w.closeNavDropdowns();
  ok("closed when a page is chosen", menu.getAttribute("aria-expanded") === "false" && right());

  console.log("\n=== The current page ===");
  const here = () => [...d.querySelectorAll('#adminNav [aria-current="page"]')].map(b => b.dataset.h).join();
  ok("marked in the row and in the phone's list, and nothing else is", here() === "customers,customers");
  w.eval('adminSetHash("runorder")'); w.renderAdminNav();
  ok("a page with its own button in the row", here() === "runorder,runorder");
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("ran to the end", false); process.exit(1); });
