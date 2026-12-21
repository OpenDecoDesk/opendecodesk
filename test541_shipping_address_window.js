// The shipping address window at checkout: Tab stays inside it, Escape closes it from anywhere, focus goes back where it
// was, and a missed or wrong box is named, marked and focused. Invented people and addresses only.
const { ok } = require("./testlib/check");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, VirtualConsole } = require("jsdom");
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function shop(country, accent = "#FFD700"){
  const catalog = { status: "ok", orgId: "league", country, catalog: { name: "League", eyebrow: "", accent, ready: true, desc: "", enabledPayments: [], salesTaxRate: 0, shippingEnabled: false, graphics: [],
    products: [{ id: "tee", type: "shirt", name: "Tee", sub: "", images: [], features: [], sizePricing: { M: 20 }, personalizationPrice: null, weightOz: 6 }] } };
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", url: "https://league.example.com/", pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(w){ w.fetch = async () => ({ ok: true, status: 200, json: async () => catalog, text: async () => JSON.stringify(catalog) }); } });
  await wait(150);
  dom.window.document.querySelector('[data-action="add"][data-pid="tee"]').click();
  return dom.window;
}
(async () => {
  const w = await shop("US"), d = w.document, $ = (id) => d.getElementById(id);
  const key = (k, shiftKey) => { const e = new w.KeyboardEvent("keydown", { key: k, shiftKey: !!shiftKey, bubbles: true, cancelable: true }); d.activeElement.dispatchEvent(e); return e.defaultPrevented; };
  const marked = () => [...d.querySelectorAll(".ship-addr-box [aria-invalid]")].map(e => e.id).join(",");

  console.log("=== Keyboard ===");
  $("placeOrderBtn").focus();
  let p = w.collectShippingAddress("");
  ok("opening it puts focus on the first box", d.activeElement === $("shipName"));
  ok("Shift+Tab from the first box goes to the last button", key("Tab", true) && d.activeElement === $("shipConfirmBtn"));
  ok("Tab from the last button goes to the first box", key("Tab") && d.activeElement === $("shipName"));
  ok("Tab in the middle is left to the browser", !key("Tab"));
  d.activeElement.blur();
  ok("Tab with focus outside the window brings it back in", key("Tab") && d.activeElement === $("shipName"));
  d.activeElement.blur(); key("Escape");
  ok("Escape closes it, even after a click on the backdrop took focus out", (await p) === null && !$("shipName"));
  ok("closing returns focus to Place order", d.activeElement === $("placeOrderBtn"));
  ok("once closed it no longer catches Tab", !key("Tab"));
  p = w.collectShippingAddress("");
  w.renderTicket(w.eval("currentOrg"), "league");
  $("shipCancelBtn").click(); await p;
  ok("the order panel redrawn meanwhile: focus goes to the button now in its place", d.activeElement === $("placeOrderBtn") && $("placeOrderBtn").isConnected);
  d.activeElement.blur();
  p = w.collectShippingAddress(""); $("shipCancelBtn").click(); await p;
  ok("nothing had focus (a tap on a phone): focus goes to Place order", d.activeElement === $("placeOrderBtn"));

  console.log("\n=== Missed and wrong boxes ===");
  p = w.collectShippingAddress("");
  ok("a light shop color gives the window dark button text", /--org-accent:#FFD700;--org-accent-ink:#232323/.test(d.querySelector(".ship-addr-overlay").getAttribute("style")));
  ok("the boxes that must be filled say so, and the apartment doesn't", ["shipName", "shipLine1", "shipCity", "shipState", "shipZip"].every(i => $(i).getAttribute("aria-required") === "true") && !$("shipLine2").hasAttribute("aria-required"));
  const put = (o) => { for (const k in o) $(k).value = o[k]; };
  put({ shipName: "Robin Vale", shipLine1: "12 Elm Lane", shipZip: "", shipCity: "", shipState: "OH" });
  $("shipConfirmBtn").click();
  ok("missed boxes are named", $("shipAddrError").textContent === "Please fill in: city, ZIP code.");
  ok("…marked, tied to the message, and the first has focus", marked() === "shipCity,shipZip" && $("shipCity").getAttribute("aria-describedby") === "shipAddrError" && d.activeElement === $("shipCity"));
  put({ shipCity: "Springfield", shipZip: "455" }); $("shipConfirmBtn").click();
  ok("a short ZIP: only the ZIP is marked now", marked() === "shipZip" && d.activeElement === $("shipZip") && !$("shipCity").hasAttribute("aria-describedby"));
  put({ shipState: "O1", shipZip: "45503" }); $("shipConfirmBtn").click();
  ok("a state that isn't two letters is marked", marked() === "shipState" && d.activeElement === $("shipState"));
  put({ shipState: "NY" }); $("shipConfirmBtn").click();
  ok("a state that doesn't match the ZIP marks both", marked() === "shipState,shipZip" && /45503 is in OH/.test($("shipAddrError").textContent));
  put({ shipState: "oh" }); $("shipConfirmBtn").click();
  const got = await p;
  ok("put right, the address is taken", got && got.state === "OH" && got.city === "Springfield" && !$("shipName"));

  const x = await shop("OTHER"), q = x.collectShippingAddress(""), xd = x.document;
  xd.getElementById("shipConfirmBtn").click();
  ok("outside the US the region isn't asked for, and it is a postal code", xd.getElementById("shipAddrError").textContent === "Please fill in: full name, address line 1, city, postal code." && !xd.getElementById("shipState").hasAttribute("aria-invalid") && !xd.getElementById("shipState").hasAttribute("aria-required"));
  ok("every address box tells the browser what to fill in", ["shipName:name", "shipLine1:address-line1", "shipLine2:address-line2", "shipCity:address-level2", "shipState:address-level1", "shipZip:postal-code"].every(s => { const [i, a] = s.split(":"); return xd.getElementById(i).getAttribute("autocomplete") === a; }));
  process.exit();
})();
