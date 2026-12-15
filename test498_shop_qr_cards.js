process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The shop QR cards (Manage catalog → Print shop QR cards…, public/admin.js showShopQrCards_ / printShopQrCards_):
// business-card-sized cards, ten to a letter sheet, for the live shops the person picks and how many of each. The real
// admin.js and admin-qr.js in jsdom; the shops, the business and the people are invented.
//   1. The Manage catalog page has the button; Shop settings no longer does.
//   2. The prompt lists only the live shops, each with a count; the total and sheets follow the counts; Print waits for
//      a card; too many is refused; a half or a negative count isn't a card.
//   3. The sheets: letter size, two across and five down, cards 3.5" × 2", the shops mixed in the order listed.
//   4. Each card: the shop's name, "by" the business, "Scan to order from our custom website", a QR code, the full web address, the email —
//      and a faint dotted line along every card's edge. No customer or order.
//   5. Each shop's QR code holds its own web address, drawn on the page (no other site asked).
//   6. No Support email: no email line. A name with markup is shown as text.
//   7. No live shop, no web address yet, or pop-ups blocked: it says so and nothing is printed.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await pause(15); } return !!f(); };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const SHOPS = [
  { orgId: "club", name: "Example Club", subdomain: "club404", ready: true, enabledPayments: {} },
  { orgId: "team", name: "Sample Team", subdomain: "team7", ready: true, enabledPayments: {} },
  { orgId: "soon", name: "Coming Soon Shop", subdomain: "soon1", ready: false, enabledPayments: {} },
];

(async () => {
  const asked = [], fetched = [];
  class Loader extends ResourceLoader {
    fetch(url) { asked.push(String(url)); const n = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1]; return Promise.resolve(Buffer.from(n && /^admin(-qr)?\.js$/.test(n) ? read("public/" + n) : "")); }
  }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script|Could not load link/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {}; win.scrollBy = () => {};
      win.fetch = async (url) => { fetched.push(String(url)); return { ok: true, status: 200, json: async () => ({ status: "ok" }), text: async () => '{"status":"ok"}', headers: { get: () => null } }; };
    } });
  const w = dom.window, d = w.document;
  await pause(100);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; siteInfo_ = { rootDomain: "example.com" };');
  w.eval("adminOrgs = " + JSON.stringify(SHOPS) + "; window._adminOrgRegistry = " + JSON.stringify(SHOPS) + ";");
  w.eval(roles.asRole("admin", { id: 1, name: "Pat" }));
  w.eval('applyBusiness_({ name: "Example Embroidery Co", supportEmail: "hello@example.com" });');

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
  const modal = () => d.querySelector(".admin-modal");
  const txt = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  const setCount = (orgId, v) => { const i = modal().querySelector(`input[data-org="${orgId}"]`); i.value = v; i.dispatchEvent(new w.Event("input", { bubbles: true })); };

  console.log("=== 1. Where the button is ===");
  const panel = d.createElement("div"); panel.id = "adminPanel"; d.body.appendChild(panel);
  w.renderAdminOrgListTable(SHOPS);
  const btn = d.getElementById("catalogQrCardsBtn");
  ok("Manage catalog: \"Print shop QR cards…\" beside the other shop buttons", !!btn && /Print shop QR cards/.test(btn.textContent) && btn.dataset.adminAction === "printShopQrCards_" && !!btn.closest(".admin-actions"));
  panel.innerHTML = "";
  w.eval("renderOrgForm(document.getElementById('adminPanel'), " + JSON.stringify(SHOPS[0]) + ");");
  await pause(50);
  ok("Shop settings no longer has a QR sheet button", !d.getElementById("orgPrintQrSheet") && !/Print shop QR/.test(panel.textContent));
  panel.innerHTML = "";
  w.renderAdminOrgListTable(SHOPS);

  console.log("\n=== 2. The prompt ===");
  d.getElementById("catalogQrCardsBtn").click();
  await waitFor(() => modal());
  const rows = Array.from(modal().querySelectorAll("input[data-org]"));
  ok("only the live shops are listed (not the one coming soon)", rows.map(i => i.dataset.org).join() === "club,team" && !/Coming Soon Shop/.test(txt(modal())));
  ok("…each with its name and address, and a count starting at 0", /Example Club/.test(txt(modal())) && /club404\.example\.com/.test(txt(modal())) && rows.every(i => i.value === "0" && i.type === "number"));
  ok("nothing chosen: \"No cards chosen.\" and Print waits", txt(modal().querySelector("#sqcTotal")) === "No cards chosen." && modal().querySelector("#sqcPrint").disabled);
  setCount("club", "3"); setCount("team", "9");
  ok("3 + 9: \"12 cards · 2 sheets\", Print ready", txt(modal().querySelector("#sqcTotal")) === "12 cards · 2 sheets" && !modal().querySelector("#sqcPrint").disabled);
  setCount("club", "1"); setCount("team", "0");
  ok("one card: singular, one sheet", txt(modal().querySelector("#sqcTotal")) === "1 card · 1 sheet");
  setCount("club", "-4"); setCount("team", "2.7");
  ok("a negative count is none and a half is rounded down", txt(modal().querySelector("#sqcTotal")) === "2 cards · 1 sheet");
  setCount("club", "100"); setCount("team", "100");
  ok("a shop's count stops at 100; 200 cards is fine", txt(modal().querySelector("#sqcTotal")) === "200 cards · 20 sheets");
  setCount("club", "9999");
  ok("the most for one shop is 100", txt(modal().querySelector("#sqcTotal")) === "200 cards · 20 sheets");
  modal().querySelector("#sqcCancel").click();
  // Four live shops at 100 each is 400 cards: past the 300 a go allows, so Print waits and says why.
  w.eval("window._adminOrgRegistry.push({ orgId: 'a3', name: 'Third Shop', subdomain: 'a3', ready: true }, { orgId: 'a4', name: 'Fourth Shop', subdomain: 'a4', ready: true });");
  d.getElementById("catalogQrCardsBtn").click();
  await waitFor(() => modal());
  for (const id of ["club", "team", "a3", "a4"]) setCount(id, "100");
  ok("400 cards: refused with the limit, Print waits", /more than 300 cards \(30 sheets\)/.test(modal().querySelector("#sqcErr").textContent) && modal().querySelector("#sqcPrint").disabled);
  setCount("a4", "0");
  ok("…300 is allowed: 30 sheets", txt(modal().querySelector("#sqcTotal")) === "300 cards · 30 sheets" && !modal().querySelector("#sqcPrint").disabled && modal().querySelector("#sqcErr").textContent === "");
  modal().querySelector("#sqcCancel").click();
  w.eval("window._adminOrgRegistry.length = 3;");
  ok("Cancel closes it, nothing printed", !modal() && pops.length === 0);

  console.log("\n=== 3. The sheets ===");
  d.getElementById("catalogQrCardsBtn").click();
  await waitFor(() => modal());
  setCount("club", "3"); setCount("team", "9");
  modal().querySelector("#sqcPrint").click();
  await waitFor(() => pops.length && pops[0].printed);
  const pw = pops[0], html = pw.html.join("");
  const doc = new JSDOM(html).window.document;
  const t = (el, sel) => { const e = el.querySelector(sel); return e ? e.textContent.replace(/\s+/g, " ").trim() : null; };
  const sheets = Array.from(doc.querySelectorAll(".qs")), cards = Array.from(doc.querySelectorAll(".qc"));
  ok("the prompt closed and the pop-up printed, then closed", !modal() && pw.printed && pw.closed);
  ok("12 cards on 2 sheets: ten, then two", sheets.length === 2 && sheets[0].querySelectorAll(".qc").length === 10 && sheets[1].querySelectorAll(".qc").length === 2 && cards.length === 12);
  ok("letter size (8.5\" × 11\"), margins that fit two 3.5\" cards across and five 2\" down", /@page\{size:8\.5in 11in;/.test(html) && /\.qs\{width:8\.5in;height:11in;padding:0\.5in 0\.75in;/.test(html) && /grid-template-columns:repeat\(2,3\.5in\);grid-auto-rows:2in/.test(html));
  ok("business-card size: each card 3.5\" × 2\"", /\.qc\{[^}]*width:3\.5in;height:2in;/.test(html));
  ok("the shops mixed in the order listed: Example Club ×3, then Sample Team ×9", cards.slice(0, 3).every(c => t(c, ".qc-name") === "Example Club") && cards.slice(3).every(c => t(c, ".qc-name") === "Sample Team"));
  ok("a sheet can hold two shops: the first has both", new Set(Array.from(sheets[0].querySelectorAll(".qc-name")).map(e => e.textContent)).size === 2);
  ok("the shop coming soon is on none", !/Coming Soon/.test(html));

  console.log("\n=== 4. Each card ===");
  const c0 = cards[0], c3 = cards[3];
  ok("the shop's name", t(c0, ".qc-name") === "Example Club");
  ok("\"by\" the business, as on the label", t(c0, ".qc-by") === "by Example Embroidery Co");
  ok("\"Scan to order from our custom website\" on the card", t(c0, ".qc-scan") === "Scan to order from our custom website");
  ok("the full web address", t(c0, ".qc-url") === "https://club404.example.com" && t(c3, ".qc-url") === "https://team7.example.com");
  ok("the business's email (Global settings → Support email)", t(c0, ".qc-email") === "hello@example.com");
  ok("bigger than the label's: the QR code 1.1\" (the label's is 0.75\")", /\.qc-qr\{[^}]*width:1\.1in;height:1\.1in;/.test(html) && !!c0.querySelector(".qc-qr svg"));
  ok("a faint dotted cut line along every card's edge", /\.qc\{[^}]*border-right:1px dotted #b8b8b8;border-bottom:1px dotted #b8b8b8;/.test(html) && /\.qc:nth-child\(odd\)\{border-left:1px dotted/.test(html) && /\.qc:nth-child\(-n\+2\)\{border-top:1px dotted/.test(html));
  ok("no customer, order number or items", !doc.querySelector(".bl-customer, .bl-orderid, .bl-items") && !/\border\b/i.test(doc.body.textContent.split("Scan to order from our custom website").join("")));

  console.log("\n=== 5. Each shop's QR code ===");
  const pathOf = (s) => (String(s).match(/ d="([^"]+)"/) || [])[1];
  const make = (u) => w.eval(`(() => { const q = qrcode(0, "M"); q.addData(${JSON.stringify(u)}, "Byte"); q.make(); return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); })()`);
  ok("Example Club's code holds https://club404.example.com", pathOf(c0.querySelector(".qc-qr svg").outerHTML) === pathOf(make("https://club404.example.com")));
  ok("Sample Team's holds its own, a different code", pathOf(c3.querySelector(".qc-qr svg").outerHTML) === pathOf(make("https://team7.example.com")) && pathOf(c3.querySelector(".qc-qr svg").outerHTML) !== pathOf(c0.querySelector(".qc-qr svg").outerHTML));
  ok("drawn on the page: no other site asked", ![...asked, ...fetched].some(u => /qrserver|create-qr/.test(u)) && !/qrserver/.test(html));

  console.log("\n=== 6. No Support email; a name with markup ===");
  w.eval('applyBusiness_({ name: "Example Embroidery Co", supportEmail: "" });');
  w.eval("window._adminOrgRegistry[0].name = " + JSON.stringify("Club <b>Bold</b>") + ";");
  await w.printShopQrCards_([{ orgId: "club", n: 1 }]);
  const d2 = new JSDOM(pops[1].html.join("")).window.document;
  ok("no Support email: no email line", !d2.querySelector(".qc-email"));
  ok("a name with markup is shown as text", d2.querySelector(".qc-name").textContent === "Club <b>Bold</b>" && !d2.querySelector(".qc-name b"));
  ok("a single card is one sheet with one card", d2.querySelectorAll(".qs").length === 1 && d2.querySelectorAll(".qc").length === 1);
  w.eval("window._adminOrgRegistry[0].name = 'Example Club';");

  console.log("\n=== 7. Nothing to print ===");
  w.eval("window._adminOrgRegistry.forEach(o => { o.ready = false; });");
  d.getElementById("catalogQrCardsBtn").click();
  await waitFor(() => modal());
  ok("no live shop: it says so, no counts, nothing to print", /No shop is live yet/.test(txt(modal())) && !modal().querySelector("input") && !modal().querySelector("#sqcPrint"));
  modal().querySelector("#sqcCancel").click();
  w.eval("window._adminOrgRegistry.forEach(o => { o.ready = true; });");
  w.eval('siteInfo_ = { rootDomain: "" };');
  toasts.length = 0;
  await w.printShopQrCards_([{ orgId: "club", n: 2 }]);
  ok("no web address yet: it says so, no pop-up", pops.length === 2 && /no web address yet/.test(toasts.join(" ")));
  w.eval('siteInfo_ = { rootDomain: "example.com" };');
  blocked = true; toasts.length = 0;
  await w.printShopQrCards_([{ orgId: "club", n: 2 }]);
  ok("pop-ups blocked: it says so", pops.length === 2 && /Allow pop-ups/.test(toasts.join(" ")));
  blocked = false;

  finished = true;
  process.exit(process.exitCode || 0);
})();
