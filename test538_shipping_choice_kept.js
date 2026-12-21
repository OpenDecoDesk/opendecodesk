// A carrier rate the customer chose stays chosen when the cart or the ZIP changes: the same service at its new price.
// When it can't (not offered any more, or no rates came), nothing is chosen until they choose — the order never
// becomes a free local pickup by itself. Invented shop and people only.
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, VirtualConsole } = require("jsdom");
const { ok } = require("./testlib/check");
const html = storefrontPage();
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const catalog = { status: "ok", orgId: "league", country: "US", catalog: { name: "League", eyebrow: "", accent: "#123456", ready: true, desc: "", designImages: { shirt: "", cap: "", detail: "" },
  enabledPayments: ["Venmo"], salesTaxRate: 0, shippingEnabled: true, deliveryOptions: [{ id: "pickup", type: "pickup", label: "Local pickup", fee: 0 }, { id: "shipping", type: "shipping", label: "Shipping", fee: null }], graphics: [],
  products: [{ id: "tee", type: "shirt", name: "Tee", sub: "", images: [], features: [], sizePricing: { M: 20 }, personalizationPrice: null, weightOz: 6 }] } };

(async () => {
  const sent = [], S = {};
  const rate = (service, amount) => ({ provider: "USPS", service, amount, quoteToken: service + "-" + amount });
  const answer = (rates, manualShipping = false) => { S.ship = async () => ({ ok: true, status: 200, json: async () => ({ status: "ok", manualShipping, rates }) }); };
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "https://league.example.com/", pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(win) { win.alert = () => {}; win.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes("/api/shipping")) return S.ship();
      if (u.includes("/api/orders")) { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ status: "ok" }) }; }
      return { ok: true, status: 200, json: async () => catalog, text: async () => JSON.stringify(catalog) }; }; } });
  await wait(200);
  const w = dom.window, d = w.document;
  const choices = () => [...d.querySelectorAll('input[name="shippingChoice"]')];
  const chosen = () => { const c = choices().find(x => x.checked); return c ? c.closest("label").textContent.replace(/\s+/g, " ").trim() : ""; };
  const pick = (text) => { const c = choices().find(x => x.closest("label").textContent.includes(text)); c.checked = true; c.dispatchEvent(new w.Event("change", { bubbles: true })); };
  const total = () => d.querySelector(".t-amount").textContent.replace(/\s+/g, "");
  const kind = () => w.eval("currentDelivery_(currentOrg).kind");
  const zip = (v) => { const i = d.getElementById("shippingZipInput"); i.value = v; i.dispatchEvent(new w.Event("input", { bubbles: true })); };
  const rates = () => w.eval("fetchShippingQuote()");
  const errors = () => [...d.querySelectorAll(".toast-error")].map(t => t.textContent).join("|");
  const place = async () => { d.getElementById("custName").value = "Robin Vale"; d.getElementById("custContact").value = "robin@example.com";
    const p = d.getElementById("custPaymentMethod"); if (p) p.value = "Venmo"; d.querySelector('[data-action="place-order"]').click(); await wait(30); };

  console.log("=== The cart changes ===");
  d.querySelector('[data-action="add"][data-pid="tee"]').click();
  answer([rate("Ground", 8), rate("Priority", 12)]);
  w.eval('shippingZip = "45503"'); await rates();
  ok("rates arriving choose nothing by themselves: pickup, as before", /Local pickup/.test(chosen()) && total() === "$20.00");
  pick("Ground");
  answer([rate("Priority", 15), rate("Ground", 9.5)]);
  d.querySelector('.cart-line [data-action="qty"][data-d="1"]').click();
  await wait(1200);   // the page's own wait before it asks again
  ok("one more piece: USPS Ground is still chosen, at its new price", /USPS Ground/.test(chosen()) && total() === "$49.50");
  ok("…with the new signed quote, and no error shown", w.eval("shippingQuote.quoteToken") === "Ground-9.5" && errors() === "");

  console.log("\n=== The service isn't offered any more ===");
  answer([rate("Priority", 15)]);
  await rates();
  ok("nothing is chosen (not the free pickup), and the customer is told", chosen() === "" && kind() === "none" && /isn't available for this cart now/.test(errors()));
  await place();
  ok("Place order says to choose delivery again and sends nothing", /choose delivery again/.test(d.getElementById("checkoutMsg").textContent) && !d.getElementById("shipLine1") && sent.length === 0);
  answer([rate("Ground", 10), rate("Priority", 15)]);
  await rates();
  ok("when the service is offered again it is chosen again", /USPS Ground/.test(chosen()) && total() === "$50.00");

  console.log("\n=== The ZIP is typed again ===");
  zip("4550");
  ok("half a ZIP: no rate, and still not pickup", kind() === "none");
  zip("45504"); await rates();
  ok("the new ZIP's rate for the same service is chosen", /USPS Ground/.test(chosen()));

  console.log("\n=== No rates, and a custom quote ===");
  S.ship = async () => { throw new Error("offline (test)"); };
  await rates();
  ok("the shipping service can't be reached: nothing chosen, not pickup", kind() === "none");
  S.ship = async () => ({ ok: false, status: 502, json: async () => ({ status: "error", message: "down (test)" }) });
  await rates();
  ok("…nor when it answers with an error", kind() === "none");
  answer([], true); await rates();
  ok("an order too big for a rate is shipped, quote to follow", kind() === "manual");
  answer([rate("Ground", 8)]); await rates();
  ok("small enough again: the customer chooses a rate, it doesn't become pickup", kind() === "none");

  console.log("\n=== Choosing pickup is respected ===");
  pick("Local pickup");
  ok("pickup can be chosen", /Local pickup/.test(chosen()) && total() === "$40.00");
  await rates();
  ok("…and new rates don't change it", /Local pickup/.test(chosen()));

  console.log("\n=== The price changes while the address is being typed ===");
  pick("Ground");
  await place();
  const $ = (id) => d.getElementById(id);
  ok("the address box is open", !!$("shipLine1"));
  answer([rate("Ground", 11)]); await rates();
  $("shipLine1").value = "12 Elm Lane"; $("shipCity").value = "Springfield"; $("shipState").value = "OH"; $("shipZip").value = "45504";
  $("shipConfirmBtn").click(); await wait(50);
  ok("the order isn't sent at a price the customer hasn't seen", sent.filter(b => b.orderId).length === 0 && /shipping for your order just changed/.test($("checkoutMsg").textContent));
  await place(); $("shipConfirmBtn").click(); await wait(300);
  const order = sent.find(b => b.orderId);
  ok("pressing Place order again sends it, shipped at the new rate", !!order && order.shippingQuoteToken === "Ground-11" && order.shippingAddress.line1 === "12 Elm Lane" && order.deliveryOptionId === null);
  dom.window.close();
})();
