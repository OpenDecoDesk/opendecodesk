const { JSDOM, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { shopOrigin } = require("./testlib/hosts.js");
const { ok } = require("./testlib/check");

// The cart's gift card box (public/storefront.js giftSectionHtml_, 2026-12): the number box and Check show as soon as
// something is in the cart — no "Have a gift card?" link to click first. Check asks the server (checkGiftCard), Apply
// puts the card on (the box stays for another, headed "Another gift card?", with focus back in it), × takes it off.
// The shop page in jsdom with a stub catalog and a stub checkGiftCard answer. Invented data only.
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 300) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
const text = (el) => String(el ? el.textContent : "").replace(/\s+/g, " ").trim();

(async () => {
  const base = { sub: "", images: [], features: [], personalizationPrice: null };
  const catalog = { status: "ok", orgId: "club", business: { name: "Example Business" }, features: { giftCards: true }, decorationTypes: [],
    catalog: { name: "Example Club", ready: true, accent: "#123456", desc: "", eyebrow: "", designImages: {}, shippingEnabled: false, deliveryOptions: [],
      categories: [{ key: "shirt", label: "Shirts" }], graphics: {}, enabledPayments: ["Card", "Venmo"], giftCardPay: true,
      giftCards: { sellOnline: false, amounts: [], min: 5, max: 500 },
      products: [{ ...base, id: "tee", type: "shirt", name: "Club Tee", flatPrice: 36, pricingMode: "flat" }] } };
  const checks = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load/.test(String(e && e.message))) console.error(e); });
  const dom = new JSDOM(storefrontPage({ adminCss: false }), { runScripts: "dangerously", url: shopOrigin("club") + "/", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(win) {
      win.scrollTo = () => {}; win.alert = () => {};
      win.fetch = async (u, init) => {
        let body = {};
        if (String(u).startsWith("/api/catalog")) body = catalog;
        else if (String(u).startsWith("/api/orders")) {
          const b = JSON.parse(init.body); checks.push(b);
          body = b.code === "AAAABBBBCCCC1234" ? { status: "ok", ok: true, last4: "1234", balance: 10 } : { status: "ok", ok: false, reason: "That gift card number isn't right." };
        }
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
      };
    } });
  const w = dom.window, d = w.document;
  await wait(() => d.querySelector('[data-action="add"][data-pid="tee"]'));
  const input = () => d.getElementById("giftCardInput");
  ok("an empty cart has no gift card box", !input() && !d.querySelector(".gift-section"));
  d.querySelector('[data-action="add"][data-pid="tee"]').click();
  await wait(() => input());
  ok("something in the cart: the number box and Check show at once, under a \"Gift card\" heading", !!input() && !!d.querySelector('[data-action="gift-check"]') &&
    text(d.querySelector(".gift-section .shipping-section-label")) === "Gift card");
  ok("…with no link to click first", !d.querySelector('[data-action="gift-open"]') && !/Have a gift card/.test(d.getElementById("ticketPanel").textContent));
  const type = (v) => { input().value = v; input().dispatchEvent(new w.Event("input", { bubbles: true })); };
  type("AAAA-BBBB-CCCC-1234");
  d.querySelector('[data-action="gift-check"]').click();
  await wait(() => d.querySelector('[data-action="gift-apply"]'));
  d.getElementById("custName").value = "Demo";
  d.getElementById("custContact").value = "buyer@example.com";
  await w.placeOrder("club");
  ok("a checked card blocks checkout until applied or cleared", /apply your gift card/i.test(text(d.getElementById("checkoutMsg"))) && d.activeElement === input());
  ok("Check asks the server about the number, then offers Apply", checks.length === 1 && checks[0].action === "checkGiftCard" && checks[0].code === "AAAABBBBCCCC1234" &&
    /has \$10\.00 on it/.test(text(d.getElementById("giftMsg"))));
  d.querySelector('[data-action="gift-apply"]').click();
  await wait(() => d.querySelector(".gift-section .discount-chip"));
  ok("Apply puts the card on; $26.00 is still to pay", /Gift card ••1234 — \$10\.00 on it/.test(text(d.querySelector(".gift-section .discount-chip"))) &&
    /\$26\.00/.test(text(d.querySelector(".ticket-topay-line"))));
  ok("…the box stays for another card, headed \"Another gift card?\", with focus in it", !!input() && input().value === "" &&
    text(d.querySelector(".gift-section .shipping-section-label")) === "Another gift card?" && d.activeElement === input());
  ok("…and a payment method is still asked for the rest", !!d.getElementById("custPaymentMethod"));
  d.querySelector('[data-action="gift-remove"]').click();
  await wait(() => !d.querySelector(".gift-section .discount-chip"));
  ok("× takes the card off; the heading is \"Gift card\" again and focus is back in the box", !d.querySelector(".ticket-topay-line") &&
    text(d.querySelector(".gift-section .shipping-section-label")) === "Gift card" && d.activeElement === input());
  ok("no inline handlers in the cart (the page runs no inline script)", !/\son[a-z]+=/i.test(d.getElementById("ticketPanel").innerHTML));
  process.exit(0);
})().catch(e => { console.error(e); console.log("test523 crashed:", false); process.exit(1); });
