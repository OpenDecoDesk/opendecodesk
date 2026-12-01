process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The shop's QR sheet (Shop settings → Print shop QR sheet, public/admin.js printShopQrSheet_): one letter-size page
// with a branded label's top half made bigger and no customer or order on it, plus the full web address and the
// business's email. The real admin.js and admin-qr.js in jsdom; the shop, the business and the people are invented.
//   1. Shop settings has the button, for a role that can only read the shop too (printing changes nothing).
//   2. The sheet: 8.5" × 11", the shop's name, "by" the business, "Scan to reorder", the web address, the email.
//   3. No customer, order or items on it — not even the order a label would carry.
//   4. Its QR code is drawn here (no other site asked) and holds the shop's web address.
//   5. No Support email: no email line. A name with markup is shown as text.
//   6. No web address yet, or pop-ups blocked: it says so and nothing is printed.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const SHOP = { orgId: "club", name: "Example Club", subdomain: "club404", ready: true, enabledPayments: {}, delivery: [] };

(async () => {
  const asked = [];
  class Loader extends ResourceLoader {
    fetch(url) { asked.push(String(url)); const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin(-qr)?\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script|Could not load link/.test(e.message)) console.error(e); });
  const fetched = [];
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.fetch = async (url) => { fetched.push(String(url)); return { ok: true, status: 200, json: async () => ({ status: "ok" }), text: async () => '{"status":"ok"}', headers: { get: () => null } }; };
    } });
  const w = dom.window, d = w.document;
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; siteInfo_ = { rootDomain: "example.com" };');
  w.eval("adminOrgs = " + JSON.stringify([SHOP]) + "; window._adminOrgRegistry = " + JSON.stringify([SHOP]) + ";");
  w.eval(roles.asRole("admin", { id: 1, name: "Pat" }));
  w.eval('applyBusiness_({ name: "Example Embroidery Co", supportEmail: "hello@example.com" });');

  // A pop-up that keeps what's written to it, and whether it was printed or closed.
  const pops = [];
  let blocked = false;
  w.open = () => {
    if (blocked) return null;
    const html = [];
    const pw = { html, printed: false, closed: false,
      document: { write: (s) => html.push(s), close: () => {}, readyState: "complete", images: [], fonts: { ready: Promise.resolve() } },
      addEventListener: () => {}, print() { pw.printed = true; }, close() { pw.closed = true; } };
    pops.push(pw);
    return pw;
  };
  const toasts = [];
  { const orig = w.showToast; w.showToast = (m, e) => { toasts.push(String(m)); return orig(m, e); }; }

  console.log("=== 1. Shop settings has the button ===");
  w.eval("renderOrgForm(document.getElementById('app') || document.body, " + JSON.stringify(SHOP) + ");");
  await waitFor(() => d.getElementById("orgPrintQrSheet"));
  const btn = d.getElementById("orgPrintQrSheet");
  ok("Shop settings → Reorder QR code: \"Print shop QR sheet…\"", !!btn && /Print shop QR sheet/.test(btn.textContent) && btn.dataset.org === "club" && btn.dataset.adminAction === "printShopQrSheet_");
  ok("…kept for a role that can only read the shop (it changes nothing)", btn.hasAttribute("data-perm-keep"));
  w.eval('adminPerms = Object.assign({}, adminPerms, { "catalog.shops": "read" });');
  w.adminLockForm_(btn.closest("[data-need-form]"));
  ok("…read only: the form's other buttons are hidden, this one isn't", !btn.hasAttribute("data-perm-off") && !!btn.closest("[data-need-form]").querySelector("button[data-perm-off]"));
  w.eval(roles.asRole("admin", { id: 1, name: "Pat" }));

  console.log("\n=== 2. The sheet ===");
  btn.click();
  await waitFor(() => pops.length && pops[0].printed);
  const pw = pops[0], html = pw.html.join("");
  const sheet = new JSDOM(html).window.document;
  const t = (sel) => { const el = sheet.querySelector(sel); return el ? el.textContent.replace(/\s+/g, " ").trim() : null; };
  ok("one page, letter size (8.5\" × 11\")", /@page\{size:8\.5in 11in;/.test(html) && sheet.querySelectorAll(".qs-page").length === 1 && /\.qs-page\{width:8\.5in;height:11in;/.test(html));
  ok("the shop's name", t(".qs-name") === "Example Club");
  ok("\"by\" the business, as on the label", t(".qs-by") === "by Example Embroidery Co");
  ok("\"Scan to reorder\", as on the label", t(".qs-scan") === "Scan to reorder");
  ok("the full web address", t(".qs-url") === "https://club404.example.com");
  ok("the business's email (Global settings → Support email)", t(".qs-email") === "hello@example.com");
  ok("bigger than the label: the name at 40pt (the label's is 13pt), the QR code 4.75\" (the label's 0.75\")", /\.qs-name\{[^}]*font-size:40pt/.test(html) && /\.qs-qr\{width:4\.75in;height:4\.75in;/.test(html));
  ok("it's printed, then the pop-up closes", pw.printed && pw.closed);

  console.log("\n=== 3. No customer or order ===");
  ok("no customer, order number or items", !sheet.querySelector(".bl-customer, .bl-orderid, .bl-items, .bl-header-row") && !/\border\b/i.test(sheet.body.textContent));

  console.log("\n=== 4. Its QR code ===");
  const svg = sheet.querySelector(".qs-qr svg");
  ok("drawn on the page (an SVG), named for the address it opens", !!svg && /QR code — https:\/\/club404\.example\.com/.test(svg.textContent));
  const same = w.eval('(() => { const q = qrcode(0, "M"); q.addData("https://club404.example.com", "Byte"); q.make(); return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true, alt: "QR code — https://club404.example.com" }); })()');
  const other = w.eval('(() => { const q = qrcode(0, "M"); q.addData("https://club405.example.com", "Byte"); q.make(); return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); })()');
  const pathOf = (s) => (String(s).match(/ d="([^"]+)"/) || [])[1];
  ok("…it holds the shop's web address (the same code as one made for it)", pathOf(svg.outerHTML) === pathOf(same) && pathOf(same) !== pathOf(other));
  ok("…and no other site was asked for it", ![...asked, ...fetched].some(u => /qrserver|create-qr/.test(u)) && !/qrserver/.test(html));

  console.log("\n=== 5. No Support email; a name with markup ===");
  w.eval('applyBusiness_({ name: "Example Embroidery Co", supportEmail: "" });');
  w.eval("window._adminOrgRegistry[0].name = " + JSON.stringify("Club <b>Bold</b>") + ";");
  await w.printShopQrSheet_("club");
  const s2 = new JSDOM(pops[1].html.join("")).window.document;
  ok("no Support email: no email line", !s2.querySelector(".qs-email"));
  ok("a name with markup is shown as text", s2.querySelector(".qs-name").textContent === "Club <b>Bold</b>" && !s2.querySelector(".qs-name b"));
  w.eval("window._adminOrgRegistry[0].name = 'Example Club';");

  console.log("\n=== 6. Nothing to print ===");
  w.eval('siteInfo_ = { rootDomain: "" };');
  toasts.length = 0;
  await w.printShopQrSheet_("club");
  ok("no web address yet: it says so, no pop-up", pops.length === 2 && /no web address yet/.test(toasts.join(" ")));
  w.eval('siteInfo_ = { rootDomain: "example.com" };');
  blocked = true; toasts.length = 0;
  await w.printShopQrSheet_("club");
  ok("pop-ups blocked: it says so", pops.length === 2 && /Allow pop-ups/.test(toasts.join(" ")));
  blocked = false;

  finished = true;
  process.exit(process.exitCode || 0);
})();
