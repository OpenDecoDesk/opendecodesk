// Checkout: the name and email boxes have labels that stay in sight and fill in from the browser; placeholders are
// readable; on a phone no box is under 16px (an iPhone zooms in on one that is). After ordering, the confirmation's
// heading comes into view and takes focus. Invented shop and people only.
const { ok } = require("./testlib/check");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, VirtualConsole } = require("jsdom");
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const html = storefrontPage({ adminCss: false });
const catalog = { status: "ok", orgId: "league", country: "US", catalog: { name: "League", eyebrow: "", accent: "#123456", ready: true, desc: "", enabledPayments: ["Zelle"], salesTaxRate: 0, shippingEnabled: false, graphics: [],
  giftCards: { sellOnline: true, amounts: [25, 50], min: 10, max: 500 }, discountCodes: true, rush: { fee: 5, type: "flat" },
  products: [{ id: "tee", type: "shirt", name: "Tee", sub: "", images: [], features: [], sizePricing: { M: 20 }, personalizationPrice: 5, weightOz: 6 }] } };
const css = html.slice(html.indexOf("<style>") + 7, html.indexOf("</style>")).replace(/\/\*[\s\S]*?\*\//g, "");

// The font size a box ends up with on a phone: every font-size rule that matches it, the phone ones included, by weight
// and then order (jsdom doesn't apply @media).
const rules = [];
{ let media = "", at = 0;
  for (const m of css.matchAll(/(@media[^{]*)\{|([^{}]+)\{([^{}]*)\}|\}/g)) {
    if (m[1]) media = m[1]; else if (!m[2]) media = "";
    else { const f = /(?:^|;|\s)font-size:\s*([\d.]+)px/.exec(m[3]) || (/(?:^|;|\s)font:\s*inherit/.test(m[3]) ? [0, "0"] : null);
      if (f && (!media || /max-width:760px/.test(media))) for (const sel of m[2].split(/,(?![^(]*\))/)) rules.push({ sel: sel.trim(), px: Number(f[1]), at: at++ }); }
  } }
const weight = (sel) => { const s = sel.replace(/:not\(|:has\(|\)/g, " "); return (s.match(/#[\w-]+/g) || []).length * 1e4 + (s.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+/g) || []).length * 100 + (s.match(/(^|[\s>+~])[a-z]+/g) || []).length; };
function phoneSize(el){
  if (el.style.fontSize) return parseFloat(el.style.fontSize);
  let best = null;
  for (const r of rules) { let hit = false; try { hit = el.matches(r.sel); } catch (_) {} if (hit && (!best || weight(r.sel) >= best.w)) best = { w: weight(r.sel), px: r.px }; }
  return best ? best.px : 13;
}
const boxes = (root) => [...root.querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]), select, textarea")];
const small = (root) => boxes(root).filter(e => phoneSize(e) < 16).map(e => e.id || e.className || e.dataset.gb);
const lum = (hex) => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

(async () => {
  const views = [];
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "https://league.example.com/", pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(w){
      w.fetch = async (u) => { const b = String(u).includes("/api/orders") ? { status: "ok", total: 20 } : catalog; return { ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) }; };
      w.scrollTo = () => {};
      w.Element.prototype.scrollIntoView = function(o){ views.push({ id: this.id, behavior: o && o.behavior }); };
    } });
  await wait(150);
  const w = dom.window, d = w.document, $ = (id) => d.getElementById(id);
  d.querySelector('[data-action="add"][data-pid="tee"]').click();

  console.log("=== Name and email ===");
  const label = (id) => { const l = $(id).labels[0]; return l && !l.classList.contains("sr-only") ? l.textContent.trim() : ""; };
  ok("both boxes have a label in sight", label("custName") === "Your name" && label("custContact") === "Email address");
  ok("both fill in from the browser", $("custName").autocomplete === "name" && $("custContact").autocomplete === "email" && $("custContact").type === "email");
  const varOf = (n) => new RegExp("--" + n + ":\\s*(#[0-9a-f]{6})", "i").exec(css)[1];
  const holder = (sel) => { const r = css.split(sel + "{")[1].split("}")[0], v = /color:var\(--([\w-]+)\)/.exec(r); return /opacity:1/.test(r) && v ? varOf(v[1]) : "#000000"; };
  ok("placeholders in the order panel reach 4.5:1 on its boxes", [".checkout-fields input::placeholder", ".shipping-zip-input::placeholder"].every(s => ratio(holder(s), "#0f1012") >= 4.5));
  ok("…and in the address window on its cream", ratio(holder(".ship-addr-fields input::placeholder"), varOf("card")) >= 4.5);
  $("custName").value = "Robin Vale"; $("custContact").value = "robin@example.com";
  w.renderTicket(w.eval("currentOrg"), "league");
  ok("what was typed is kept when the panel is redrawn", $("custName").value === "Robin Vale" && $("custContact").value === "robin@example.com");

  console.log("\n=== Box text on a phone ===");
  ok("the shop page: every box is 16px or more", boxes(d).length >= 5 && small(d).length === 0);
  w.collectShippingAddress("");
  ok("the address window", boxes(d.querySelector(".ship-addr-box")).length === 6 && small(d.querySelector(".ship-addr-box")).length === 0);
  $("shipCancelBtn").click();
  const probe = d.createElement("div"); $("app").appendChild(probe);
  probe.innerHTML = `<input type="search" class="sf-search"><div class="rush-date"><input type="date" id="r"></div><div class="dv"><textarea class="dv-field"></textarea><div class="dv-img-row"><input type="text" class="dv-field"></div></div>
    <div class="inv"><div class="inv-addon-row"><input type="text" id="i"></div></div><input type="text" class="shipping-zip-input discount-input">`;
  ok("the filter search, rush date, code, invoice and design approval boxes", boxes(probe).length === 6 && small(probe).length === 0);
  probe.remove();
  const shell = d.querySelector(".shell"); shell.classList.add("admin-wide");
  ok("the admin's screens keep their own sizes", phoneSize($("custName")) === 13);
  shell.classList.remove("admin-wide");
  w.renderGiftBuy_();
  ok("the gift card form", boxes($("app")).length === 6 && small($("app")).length === 0);
  w.render();

  console.log("\n=== Order confirmation ===");
  $("custName").value = "Robin Vale"; $("custContact").value = "robin@example.com"; $("custPaymentMethod").value = "Zelle";
  $("placeOrderBtn").focus(); views.length = 0; $("placeOrderBtn").click();
  await wait(150);
  const h = d.querySelector(".confirmation h2");
  ok("the confirmation's heading has focus, so it is read out", !!h && /Order received, Robin/.test(h.textContent) && d.activeElement === h);
  ok("…and is brought into view without a moving scroll", views.length === 1 && views[0].id === h.id && views[0].behavior !== "smooth");
  ok("the heading isn't a stop when tabbing through", h.getAttribute("tabindex") === "-1");
  const org = w.eval("currentOrg");
  ok("standalone checkout shows instructions without promising email", /Please pay using the details below/.test(h.parentElement.textContent) && !/email you/.test(h.parentElement.textContent));
  org.enabledPayments.push("Pay later");
  for (const paymentMethod of ["Venmo","Zelle","Check"])
    ok("hybrid confirmation explains manual verification for " + paymentMethod,
      /verifies payments manually/.test(w.confirmationPaymentBase_({paymentMethod})));
  ok("pay later confirms no payment was taken", /No payment was taken/.test(w.confirmationPaymentBase_({paymentMethod:"Pay later"})));
  process.exit();
})();
