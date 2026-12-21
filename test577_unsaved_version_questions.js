process.env.TZ = "UTC";
// Leaving a product with unsaved changes through its Versions box: each button of the question says what it does, and the
// question is asked once. Also: the install guide and README say what Update now does. The real admin.js in jsdom.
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
  const labels = () => p.dlg().querySelector("#cmOk").textContent + " / " + p.dlg().querySelector("#cmCancel").textContent;
  const product = { productId: "tee", name: "Tee", versionLabel: "Short sleeve" };
  w.eval("adminRoute = () => {}; renderEditProductForm = async () => {}");
  const start = async () => { w._prodFormDirty = false; w.location.hash = "#catalog/orgs/club/products/tee/edit"; await wait(20);
    w.eval('_currentAdminHash = "catalog/orgs/club/products/tee/edit"'); w._adminProductRegistry = { club: [product] }; w._prodFormDirty = true; };

  console.log("=== Adding a version ===");
  await start();
  w.showAddVersionModal_("club", "tee"); await wait(20);
  ok("says the changes aren't kept, and how to keep them", /^Add a version without saving\?/.test(p.q()) && /To keep them, go back and press Save changes first/.test(p.q()) && !/Press OK/.test(p.q()));
  ok("each button says what it does", labels() === "Continue without saving / Go back");
  await p.press("#cmCancel");
  ok("Go back: nothing opened, still unsaved", !d.getElementById("avSave") && w._prodFormDirty === true);
  w.showAddVersionModal_("club", "tee"); await wait(20); await p.press("#cmOk");
  ok("Continue opens the form; until it's added the page still has its changes", !!d.getElementById("avSave") && w._prodFormDirty === true);
  d.getElementById("avSave").click(); await wait(80);
  ok("added: opens the new version without asking again", p.of("createProductVersion").length === 1 && !p.dlg() && w.location.hash === "#catalog/orgs/club/products/tee-ls/edit");

  console.log("\n=== Opening the other version ===");
  await start();
  w.versionGoTo_("club", "tee-ls"); await wait(20);
  ok("Leave or Stay", /^Leave without saving\?/.test(p.q()) && labels() === "Leave / Stay");
  await p.press("#cmCancel");
  ok("Stay stays", w.location.hash === "#catalog/orgs/club/products/tee/edit" && w._prodFormDirty === true);
  w.versionGoTo_("club", "tee-ls"); await wait(20); await p.press("#cmOk"); await wait(40);
  ok("Leave leaves, asked once", w.location.hash === "#catalog/orgs/club/products/tee-ls/edit" && !p.dlg());

  console.log("\n=== Separating the versions ===");
  await start();
  w.separateVersion_("club", "tee"); await wait(20);
  ok("says unsaved changes are lost", /Unsaved changes on this page are lost\.$/.test(p.q()));
  await p.press("#cmCancel");
  w._prodFormDirty = false; w.separateVersion_("club", "tee"); await wait(20);
  ok("…only when there are some", !/Unsaved/.test(p.q()));
  await p.press("#cmCancel");

  console.log("\n=== What the guides say about updating ===");
  const guide = read("docs/install-one-click.md"), box = guide.slice(guide.indexOf("> **Status"), guide.indexOf("The command-line installer")), readme = read("README.md");
  ok("the status box names Update now, and nothing says updating isn't built", /\*\*Update now\*\*/.test(box) && !/Not built yet/.test(box) && !/updates aren't built/.test(readme) && /\*\*Update now\*\*/.test(readme));
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("ran to the end", false); process.exit(1); });
