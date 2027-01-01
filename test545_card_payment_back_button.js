// Coming back from Stripe without paying, by the browser's Back button instead of Stripe's Cancel link: the shop shows
// the same "payment wasn't finished" notice, on a fresh load and when the browser brings the page back from memory. Not
// once the order is paid or cancelled, not at another shop, not after Close, and a new cart is never lost.
// Also what the page after a card payment says when the shop can't email. Invented shop and orders only.
const { JSDOM, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const html = storefrontPage();
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const products = [{ id: "cap", type: "cap", name: "Cap", sub: "", images: [], features: [], flatPrice: 16, personalizationPrice: null }];
const catalogFor = (extra) => ({ status: "ok", orgId: "o1", catalog: { name: "Maple Club", eyebrow: "", accent: "#123456", ready: true, desc: "", designImages: {},
  enabledPayments: ["Card", "Check"], salesTaxRate: 0, graphics: [], products,
  giftCards: { sellOnline: true, amounts: [25, 50], min: 10, max: 200 } }, ...extra });
const pend = { orderId: "O1-AAA", token: "tok-1", total: 16, emailOn: true };
const line = { productId: "cap", name: "Cap", size: "OSFA", qty: 2, unitPrice: 16, lineTotal: 32 };
const PAID = { status: 409, body: { status: "error", message: "This order is already paid.", done: true } };

// `check`: the answer to the page's question about the remembered order (a function may wait or throw).
async function shop({ url = "https://maple.example.com/", seed = {}, check, pay, order = {}, catalog = catalogFor() } = {}) {
  const calls = [], srv = { check, pay, catalog };
  const dom = new JSDOM(html, { runScripts: "dangerously", url, pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      for (const [k, v] of Object.entries(seed)) win.sessionStorage.setItem(k, JSON.stringify(v));
      win.scrollTo = () => {};
      win.fetch = async (u, opts) => {
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        calls.push({ url: String(u), body });
        let a = { status: 200, body: {} };
        if (String(u).startsWith("/api/catalog")) a.body = srv.catalog;
        else if (String(u).startsWith("/api/orders")) a.body = body.action === "unlockShop" ? { status: "ok", ok: true } : { status: "ok", orderId: body.orderId || "O1-GC-1", checkoutToken: "tok-new", ...order };
        else if (String(u).startsWith("/api/checkout")) {
          const f = body.checkOnly ? srv.check : srv.pay;
          a = (typeof f === "function" ? await f() : f) || { status: 200, body: body.checkOnly ? { status: "ok", unpaid: true } : { status: "ok", url: "https://checkout.stripe.test/s" } };
        }
        return { ok: a.status < 400, status: a.status, json: async () => a.body, text: async () => JSON.stringify(a.body) };
      };
    } });
  await wait(120);
  const w = dom.window, d = w.document;
  return { w, d, calls, srv, bar: () => d.getElementById("unpaidBar"), kept: () => JSON.parse(w.sessionStorage.getItem("pendingCard:o1") || "null"),
    checks: () => calls.filter(c => c.body && c.body.checkOnly).length,
    back: async (persisted = true) => { const e = new w.Event("pageshow"); Object.defineProperty(e, "persisted", { value: persisted }); w.dispatchEvent(e); await wait(40); } };
}
async function buyCap(p) {
  p.d.querySelector('[data-action="add"][data-pid="cap"]').click();
  p.d.getElementById("custName").value = "Pat Example";
  p.d.getElementById("custContact").value = "pat@example.com";
  p.d.getElementById("custPaymentMethod").value = "Card";
  p.d.getElementById("placeOrderBtn").click();
  await wait(80);
}

(async () => {
  console.log("=== Back loads the shop again ===");
  let p = await shop({ seed: { "pendingCard:o1": pend } });
  ok("the notice names the order and offers to pay it", !!p.bar() && p.bar().textContent.includes("O1-AAA") && /Pay \$16\.00 by card/.test(p.bar().textContent) && p.bar().getAttribute("role") === "alert");
  ok("retry instructions work without a receipt even with email enabled", !/order email/.test(p.bar().textContent) && /give this order number/.test(p.bar().textContent));
  const asked = p.calls.find(c => c.body && c.body.checkOnly).body;
  ok("…after asking the server about that order with its own proof", asked.orderId === "O1-AAA" && asked.checkoutToken === "tok-1" && asked.orgId === "o1");
  p.d.querySelector('[data-action="dismiss-unpaid"]').click();
  await p.back();
  ok("Close removes it and it stays away", !p.bar() && !p.kept() && p.checks() === 1);
  p = await shop({ seed: { "pendingCard:o1": pend, "cart:o1": [line] } });
  ok("a new cart is kept beside the notice", !!p.bar() && p.w.eval("cart").length === 1 && p.w.eval("cart")[0].qty === 2);
  p = await shop();
  ok("nothing remembered: no notice, and the server isn't asked", !p.bar() && p.checks() === 0);
  p = await shop({ seed: { "pendingCard:other": pend } });
  ok("another shop's order isn't shown here", !p.bar() && p.checks() === 0);

  console.log("\n=== Paid, cancelled, or no clear answer ===");
  p = await shop({ seed: { "pendingCard:o1": pend }, check: PAID });
  ok("a paid or cancelled order shows no notice and is forgotten", !p.bar() && !p.kept() && p.checks() === 1);
  p = await shop({ seed: { "pendingCard:o1": pend }, check: { status: 403, body: { status: "error", message: "no longer valid" } } });
  ok("nor does one whose proof has run out", !p.bar() && !p.kept() && p.checks() === 1);
  p = await shop({ seed: { "pendingCard:o1": pend }, check: () => { throw new TypeError("Failed to fetch"); } });
  ok("no answer from the server: the notice is shown, so nobody orders twice", !!p.bar() && !!p.kept());
  p = await shop({ url: "https://maple.example.com/?stripe=cancel&orderId=O1-AAA&org=o1", seed: { "pendingCard:o1": pend }, check: PAID });
  ok("Stripe's Cancel link for an order paid meanwhile: the notice goes", !p.bar() && !p.kept() && p.checks() === 1);
  p = await shop({ url: "https://maple.example.com/?stripe=cancel&orderId=O1-AAA&org=o1", seed: { "pendingCard:o1": pend } });
  ok("…and one still unpaid shows a single notice", p.d.querySelectorAll(".unpaid-bar").length === 1);
  p = await shop({ url: "https://maple.example.com/?stripe=cancel&orderId=O1-BBB&org=o1", seed: { "pendingCard:o1": pend } });
  ok("a Cancel for a different order keeps that order's notice", p.d.querySelectorAll(".unpaid-bar").length === 1 && p.bar().textContent.includes("O1-BBB"));
  let answer; p = await shop({ seed: { "pendingCard:o1": pend }, check: () => new Promise(r => { answer = r; }) });
  p.w.sessionStorage.removeItem("pendingCard:o1"); answer(null); await wait(30);
  ok("an order forgotten while the server was asked isn't shown", !p.bar() && p.checks() === 1);
  p = await shop({ seed: { "pendingCard:o1": pend }, pay: PAID });
  p.d.querySelector('[data-action="retry-card"]').click(); await wait(30);
  ok("Pay by card on an order that turns out paid takes the notice away", !p.bar() && !p.kept());

  console.log("\n=== Back shows the page from the browser's memory ===");
  p = await shop({ order: { emailOn: false } });
  await buyCap(p);
  ok("on the way to Stripe the order is remembered, with whether the shop can email", !!p.kept() && p.kept().token === "tok-new" && p.kept().emailOn === false);
  ok("…and the page is left on its busy button", p.d.getElementById("placeOrderBtn").disabled && !p.bar());
  await p.back(false);
  ok("an ordinary page load event changes nothing", !p.bar());
  await p.back();
  ok("Back: the notice is there and the sent cart isn't", !!p.bar() && p.bar().textContent.includes(p.kept().orderId) && p.w.eval("cart").length === 0 && !p.d.querySelector(".cart-line"));
  ok("…with no word of an order email the shop can't send", !/order email/.test(p.bar().textContent) && /give this order number/.test(p.bar().textContent));
  p.d.querySelector('[data-action="add"][data-pid="cap"]').click();
  ok("…a new order can be started", p.w.eval("cart").length === 1 && !p.d.getElementById("placeOrderBtn").disabled);
  await p.back();
  ok("…and is kept when the page comes back again, with one notice", p.w.eval("cart").length === 1 && p.d.querySelectorAll(".unpaid-bar").length === 1);
  p.d.querySelector('[data-action="retry-card"]').click(); await wait(30);
  p.w.sessionStorage.setItem("cart:o1", JSON.stringify([line]));   // changed on a later page of this tab
  p.srv.check = PAID;
  await p.back();
  ok("paid after all, then Back: no notice, and the tab's latest cart", !p.bar() && !p.kept() && p.w.eval("cart").length === 1 && p.w.eval("cart")[0].qty === 2);
  p = await shop(); await buyCap(p);
  p.w.sessionStorage.removeItem("pendingCard:o1");   // the thank-you page forgot it
  await p.back();
  ok("back past the thank-you page: an ordinary shop, no notice", !p.bar() && !p.d.querySelector(".cart-line") && p.checks() === 0);

  console.log("\n=== A payment page that wouldn't open, and gift cards ===");
  p = await shop({ pay: { status: 500, body: { status: "error", message: "no" } } }); await buyCap(p);
  ok("the order is placed but not remembered as sent to Stripe", !!p.bar() && !p.kept());
  p.srv.pay = null;
  p.d.querySelector('[data-action="retry-card"]').click(); await wait(30);
  ok("trying again remembers it before leaving", !!p.kept() && p.kept().token === "tok-new");
  p = await shop();
  p.d.querySelector('button[data-action="giftbuy-open"]').click();
  p.w.eval('Object.assign(gb_, { amount: 25, recipientName: "Sam Example", recipientEmail: "sam@example.com", buyerName: "Pat Example", buyerEmail: "pat@example.com" })');
  p.d.getElementById("gbSubmit").click(); await wait(60);
  await p.back();
  ok("Back from paying for a gift card shows the notice, and the form isn't stuck", !!p.bar() && p.w.eval("gb_.busy") === false);

  console.log("\n=== A shop with an access code ===");
  p = await shop({ seed: { "pendingCard:o1": pend }, catalog: { status: "locked", orgId: "o1", name: "Maple Club" } });
  const wasLocked = !!p.d.getElementById("shopLocked") && !p.bar();
  p.srv.catalog = catalogFor();
  if (wasLocked) { p.d.getElementById("shopLockedCode").value = "blue"; p.d.getElementById("shopLockedForm").dispatchEvent(new p.w.Event("submit", { bubbles: true, cancelable: true })); await wait(80); }
  ok("the notice waits for the code, then shows with the shop", wasLocked && !!p.bar());

  console.log("\n=== The page after a card payment ===");
  const success = (seed, extra) => shop({ url: "https://maple.example.com/?stripe=success&orderId=O1-AAA&org=o1", seed, catalog: catalogFor(extra) });
  const text = (q) => q.d.querySelector(".confirmation").textContent;
  p = await success({ "pendingCard:o1": pend, "cart:o1": [line] });
  ok("email capability does not guarantee receipt delivery", /save your order number/.test(text(p)) && /Contact the shop and give your order number/.test(text(p)) && !/email/i.test(text(p)));
  p.d.querySelector('[data-action="go-org"]').click(); await wait(30);
  ok("…the order is forgotten, and a cart started since is still there", !p.kept() && !p.bar() && p.w.eval("cart").length === 1);
  p = await success({ "pendingCard:o1": { ...pend, emailOn: false } });
  ok("a shop that can't email promises none: save the order number", !/email you|Reply to your order email/.test(text(p)) && /doesn't send order emails, so please save your order number/.test(text(p)) && /Contact the shop and give your order number/.test(text(p)) && /O1-AAA/.test(text(p)));
  p = await success({}, { business: { supportEmail: "help@maple.example.com" } });
  ok("not known (another tab): no promise either, and the shop's address to write to", !/email you|Reply to your order email/.test(text(p)) && /save your order number/.test(text(p)) && !!p.d.querySelector('.confirmation a[href="mailto:help@maple.example.com"]'));
  const gift = { orderId: "O1-AAA", recipientName: "Sam Example", recipientEmail: "sam@example.com" };
  p = await success({ "pendingCard:o1": { ...pend, emailOn: false }, "giftCardBuy:o1": gift });
  ok("a gift card the shop can't email: how to get it instead", !/emailing it/.test(text(p)) && /can't email it\. Save your order number and contact the shop to get the gift card/.test(text(p)));
  p = await success({ "pendingCard:o1": pend, "giftCardBuy:o1": gift });
  ok("a paid gift card names the recipient and keeps the order number without promising a receipt",
    /Sam Example is paid for/.test(text(p)) && /sam@example\.com/.test(text(p)) && /Save your order number/.test(text(p))
    && /O1-AAA/.test(text(p)) && !/Stripe emails|receipt|emailing it/i.test(text(p)));
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("ran to the end", false); process.exit(1); });
