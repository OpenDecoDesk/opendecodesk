// A shop picks any accent color. Wherever the shop page writes text in it, or on top of it, the text must reach
// 4.5:1: storefront.js works out a shade for the light panels, one for the dark page and order panel, and a text color
// for fills (orgAccentVars), and index.html uses those. A color that already reads well is left as it is.
const { ok } = require("./testlib/check");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, VirtualConsole } = require("jsdom");
const html = storefrontPage({ adminCss: false });
const wait = (ms) => new Promise(r => setTimeout(r, ms));

// The contrast, worked out here on its own (WCAG 2), not with the page's functions.
const lum = (hex) => { let h = hex.slice(1); if (h.length === 3) h = [...h].map(c => c + c).join("");
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const LIGHT = ["#ffffff", "#F6F3EC"], DARK = ["#1B1D22", "#151619"];

function open(accent, url, answer){
  const catalog = { status: "ok", orgId: "league", country: "US", catalog: { name: "League", eyebrow: "Spring", accent, ready: true, desc: "", enabledPayments: [], salesTaxRate: 0, shippingEnabled: false, graphics: [],
    products: [{ id: "tee", type: "shirt", name: "Tee", sub: "", images: [], features: [], sizePricing: { M: 20 }, personalizationPrice: null, weightOz: 6 }] } };
  return new JSDOM(html, { runScripts: "dangerously", url: url || "https://league.example.com/", pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(w){ w.fetch = async (u) => { const b = (answer && answer(String(u))) || catalog; return { ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) }; }; w.scrollTo = () => {}; } });
}
const varsOf = (el) => Object.fromEntries((el.getAttribute("style") || "").split(";").filter(Boolean).map(p => { const i = p.indexOf(":"); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
const readable = (v) => ratio(v["--org-accent-ink"], v["--org-accent"]) >= 4.5 && LIGHT.every(bg => ratio(v["--org-accent-text"], bg) >= 4.5) && DARK.every(bg => ratio(v["--org-accent-on-dark"], bg) >= 4.5);

(async () => {
  console.log("=== The shades ===");
  const dom = open("#000080"); await wait(150);
  const w = dom.window, vars = (a) => { const el = w.document.createElement("i"); el.setAttribute("style", w.orgAccentVars(a)); return varsOf(el); };
  for (const [name, a] of [["navy", "#000080"], ["maroon", "#800000"], ["black", "#000"], ["gold", "#FFD700"], ["white", "#fff"], ["orange", "#F6921E"], ["mid gray", "#7a7a7a"], ["mid red", "#e8302a"], ["the site's green", "#1E7A4C"]])
    ok(`${name}: text on cream and white, on the dark panel and on a filled button all reach 4.5:1`, readable(vars(a)) && vars(a)["--org-accent"] === a);
  let bad = 0; const step = [0, 51, 102, 119, 136, 153, 204, 255];
  for (const r of step) for (const g of step) for (const b of step) if (!readable(vars("#" + [r, g, b].map(x => x.toString(16).padStart(2, "0")).join("")))) bad++;
  ok("…and so do 512 colors from every part of the range", bad === 0);
  ok("navy is left alone on cream, where it already reads, and lightened on the dark panel", vars("#000080")["--org-accent-text"] === "#000080" && vars("#000080")["--org-accent-on-dark"] !== "#000080");
  ok("gold is left alone on the dark panel and darkened on cream", vars("#FFD700")["--org-accent-on-dark"] === "#FFD700" && vars("#FFD700")["--org-accent-text"] !== "#FFD700");
  ok("a lightened navy is still a blue", /^#(..)\1ff$|^#(..)\2..$/.test(vars("#000080")["--org-accent-on-dark"]) && parseInt(vars("#000080")["--org-accent-on-dark"].slice(5), 16) > parseInt(vars("#000080")["--org-accent-on-dark"].slice(1, 3), 16));

  console.log("\n=== Other ways a color can be saved ===");
  ok("a color name and rgb() are worked out like the same #hex", vars("navy")["--org-accent-on-dark"] === vars("#000080")["--org-accent-on-dark"] && vars("rgb(255, 215, 0)")["--org-accent-text"] === vars("#ffd700")["--org-accent-text"]);
  ok("a see-through color is taken as it looks on white", vars("rgba(0,0,0,0.5)")["--org-accent"] === "#808080" && readable(vars("rgba(0,0,0,0.5)")));
  ok("no color, or something that isn't one, gives the site's green", ["", null, undefined, "nosuchcolor", "#12", "red;}body{display:none", "\"><b>"].every(a => vars(a)["--org-accent"] === "#1E7A4C" && readable(vars(a))));
  ok("working a color out leaves nothing on the page", !w.document.querySelector("body > span"));

  console.log("\n=== Where the page uses them ===");
  const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>")).replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ sel: m[1].trim(), body: m[2] }));
  const drawings = [".org-hero .stitch", ".not-ready .stitch", ".confirmation .stitch", ".gift-tile"];   // a dotted line and a picture, no text
  const raw = rules.filter(r => /(^|[;\s])color:\s*var\(--(org|inv)-accent[,)]/.test(r.body) && !drawings.includes(r.sel)).map(r => r.sel);
  ok("no style writes text in the shop's color as it was picked", raw.length === 0);
  if (raw.length) console.log("  " + raw.join(", "));
  const fills = rules.filter(r => /background:\s*var\(--(org|inv|dv)-accent[,)]/.test(r.body));
  ok("every style that fills with the shop's color uses the text color made for it", fills.length >= 10 && fills.every(r => /(^|[;\s])color:\s*var\(--(org|inv|dv)-accent-ink/.test(r.body)));
  const rule = (sel) => (rules.find(r => r.sel === sel) || { body: "" }).body;
  ok("the total and ship date (dark panel) use the shade for dark", [".ticket-total .t-amount", ".ship-estimate b", ".gift-buy-btn"].every(s => /color:var\(--org-accent-on-dark/.test(rule(s))));
  ok("prices and order numbers (cream) use the shade for light", [".product-price", ".order-number", ".confirmation-back", ".sf-clear", ".cat-nav-link"].every(s => /color:var\(--org-accent-text/.test(rule(s))));
  ok("a badge or button in a fixed dark color keeps white text whatever the shop's color", [".deadline-banner.urgent .deadline-badge", ".deadline-banner.closed .deadline-badge", ".add-btn.added"].every(s => /color:\s*#fff/.test(rule(s))));
  ok("the shop page carries the shades on its header and on the order panel", [".org-hero", ".layout"].every(s => { const v = varsOf(w.document.querySelector(s)); return v["--org-accent"] === "#000080" && readable(v); }));

  console.log("\n=== The invoice and design approval pages ===");
  const inv = { status: "ok", invoice: { orderId: "LEAG-1001", orgId: "league", orgName: "League", orgAccent: "#FFD700", paid: false, items: [{ productId: "tee", name: "Tee", size: "M", qty: 1, unitPrice: 20, lineTotal: 20 }],
    subtotal: 20, total: 20, balance: 20, payments: [], delivery: { options: [], quotable: false, chosen: true, locked: true } } };
  const idom = open("#FFD700", "https://league.example.com/?invoice=" + "a".repeat(32), (u) => u.startsWith("/api/invoice") ? inv : null); await wait(200);
  const iv = varsOf(idom.window.document.querySelector(".inv"));
  ok("a gold shop's invoice heading reads on white, and its buttons stay gold", ratio(iv["--inv-accent-text"], "#ffffff") >= 4.5 && iv["--inv-accent"] === "#FFD700" && /--inv-accent-text/.test(rule(".inv h1")));
  const ver = { status: "ok", orderId: "LEAG-1001", orgName: "League", orgAccent: "gold", verificationStatus: "pending", message: "Hello", imageUrls: [] };
  const vdom = open("gold", "https://league.example.com/?verify=" + "b".repeat(32), (u) => u.includes("/api/verify") ? ver : null); await wait(200);
  const dv = varsOf(vdom.window.document.querySelector(".dv"));
  ok("the approval page of a shop whose color is a name (gold) has readable buttons and name", ratio(dv["--dv-accent-ink"], dv["--dv-accent"]) >= 4.5 && ratio(dv["--dv-accent-text"], "#ffffff") >= 4.5);
  process.exit();
})();
