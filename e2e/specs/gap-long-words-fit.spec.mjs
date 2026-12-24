// One very long word (a product, a personalization, a web address, a shop's name) on every page a customer sees: at 375 px
// and at desktop width the page never scrolls sideways, nothing leaves the screen, its card or its column, and quantities
// and prices stay whole. Measured from the drawn text (lib/fits.mjs), and its contrast too, with light and dark
// shop colours. The first product has more photos than fit in a row.
import { test, expect, shopUrl, slug, openAdmin } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";
import { doesNotFit } from "../lib/fits.mjs";
import { faintText } from "../lib/contrast.mjs";

const long = (s, n = 70) => (s + "Extraordinarilylongunbrokenword".repeat(9)).slice(0, n);

for (const accent of ["#2563eb", "#ffd400", "#0b1026"]) {
  test(`every customer page with one long word in every name, shop colour ${accent}`, async ({ page, api, as }) => {
    const shop = await makeShop(api, { prefix: "long", name: long("Club", 60), products: [
      { name: long("Tee"), price: 1234.56, extra: { images: Array.from({ length: 9 }, (_, i) => `images/photo-${i}.jpg`), sub: long("Sub", 120), features: [long("Feature", 90)], personalizationPrice: 5, qtyBreaks: [{ minQty: 12, off: 2 }] } },
      { name: "Plain embroidered cap", price: 15, type: "cap", idPrefix: "cap" }] });
    await api("updateOrg", { org: shop.orgId, orgId: shop.orgId, subdomain: shop.subdomain, name: shop.name, ready: true, accent, desc: long("About", 200), enabledPayments: { venmo: true, check: true },
      taxExempt: true, taxExemptCertificate: "E2E-EXEMPT-1", deliveryOptions: [{ type: "pickup" }, { type: "custom", label: long("Delivery", 50), fee: 5 }] });
    await api("publish", { org: shop.orgId });
    const c = await as(null);
    const fits = async (what) => {
      for (const width of [375, 1280]) {
        await c.setViewportSize({ width, height: 740 });
        await expect.poll(() => doesNotFit(c), what + " at " + width).toEqual([]);
        expect(await faintText(c, ".shell"), what + " at " + width).toEqual([]);
      }
      await c.setViewportSize({ width: 375, height: 740 });
    };
    // A price or a quantity is on one line, whatever is beside it.
    const whole = async (css) => { for (const el of await c.locator(css).all()) expect((await el.evaluate(e => { const r = document.createRange(); r.selectNodeContents(e.firstChild); return r.getClientRects().length; }))).toBe(1); };

    // Real pictures: one that is missing shrinks, and nine then fit anywhere.
    await c.route("**/photo-*", r => r.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#888"/></svg>' }));
    await c.goto(shopUrl(shop.subdomain) + "/");
    await expect(c.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(c.locator(".product-images img")).toHaveCount(9);
    await c.locator(".product-images").first().scrollIntoViewIfNeeded();
    await expect.poll(() => c.evaluate(() => [...document.querySelectorAll(".product-images img")].some(i => i.naturalWidth === 300))).toBe(true);
    await fits("the shop page");
    await c.locator(".personalize-row input[type=checkbox]").first().check();
    await c.locator("input[id^=pers-name-]").first().fill(long("Name", 60));
    for (const b of await c.locator(".add-btn").all()) await b.click();
    await expect(c.locator(".cart-line")).toHaveCount(2);
    await expect(c.locator(".add-btn", { hasText: "Added" })).toHaveCount(0);
    await c.getByRole("radio", { name: /^Delivery/ }).check();
    await fits("the cart");
    await whole(".cart-line .l-price");
    await c.getByLabel("Your name").fill(long("Casey", 60));
    await c.getByLabel("Email address").fill(long("casey", 50) + "@example.test");
    await c.getByLabel("Payment method").selectOption({ label: "Check" });
    await c.getByRole("button", { name: "Place order" }).click();
    await expect(c.getByRole("heading", { name: /^Order received/ })).toBeVisible();
    await expect(c.locator(".conf-items")).toContainText("Personalization");
    await fits("the confirmation");
    await whole(".conf-items .row > span:last-child");

    const pat = await api("saveCustomer", { name: long("Pat", 60), email: slug("long") + "@example.test" });
    const made = await api("createEstimate", { org: shop.orgId, customerId: pat.id, title: long("Title", 80), message: long("https://example.test/", 200), expiresOn: "2099-12-31" });
    await api("saveEstimate", { id: made.id, items: [
      { kind: "product", productId: shop.products[0].productId, size: "OSFA", qty: 24, personalized: true, persName: long("Name", 60) },
      { kind: "custom", name: long("Custom", 120), qty: 1234, unitPrice: 12.5, taxable: true }, { kind: "fee", feeKind: "setup", name: long("Fee", 100), amount: 1250 }] });
    const quote = await api("sendEstimate", { id: made.id, email: "pat@example.test" });
    await c.goto(shopUrl(shop.subdomain) + "/?estimate=" + /estimate=([0-9a-f]+)/.exec(quote.link)[1]);
    await expect(c.locator(".inv-items").first()).toContainText("Custom");
    await fits("the quote");
    await whole(".inv-items td.num, .inv-totals td.num");

    const order = (await api("getOrders", { org: shop.orgId })).orders[0];
    const invoice = await api("sendInvoice", { orderId: order.orderId, org: shop.orgId, allowDelivery: true, message: long("Note", 150), email: "pat@example.test" });
    await c.goto(shopUrl(shop.subdomain) + "/?invoice=" + /invoice=([0-9a-f]+)/.exec(invoice.url)[1]);
    await expect(c.locator(".inv-items")).toContainText("Tee");
    await fits("the invoice");
    await whole(".inv-items td.num, .inv-totals td.num");

    await c.route("**/api/verify*", r => r.fulfill({ json: { status: "ok", orderId: long("ORD", 40), orgName: shop.name, message: long("Look", 200), orgAccent: accent, verificationStatus: "revision", customerNote: long("Please", 200), imageUrls: [] } }));
    await c.goto(shopUrl(shop.subdomain) + "/?verify=abc");
    await expect(c.locator(".dv")).toBeVisible();
    await fits("the design approval");

    // Staff's own page of that quote doesn't grow either.
    await page.setViewportSize({ width: 375, height: 740 });
    await openAdmin(page, "quotes/" + made.id);
    expect(await page.evaluate(() => document.scrollingElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
}

test("a quote with large amounts on a phone: names aren't cut inside a word", async ({ api, as }) => {
  const shop = await makeShop(api, { prefix: "narrow", products: [{ name: "Embroidered Crewneck Sweatshirt", price: 1234.56, extra: { personalizationPrice: 5, qtyBreaks: [{ minQty: 12, off: 2 }] } }] });
  const pat = await api("saveCustomer", { name: "Pat Customer", email: slug("narrow") + "@example.test" });
  const made = await api("createEstimate", { org: shop.orgId, customerId: pat.id, title: "Spring order", expiresOn: "2099-12-31" });
  await api("saveEstimate", { id: made.id, items: [{ kind: "product", productId: shop.products[0].productId, size: "OSFA", qty: 240, personalized: true, persName: "Christopher" },
    { kind: "custom", name: "Embroidered Banner with Lettering", qty: 1234, unitPrice: 12.5, taxable: true }, { kind: "fee", feeKind: "setup", name: "Artwork preparation", amount: 1250 }] });
  const quote = await api("sendEstimate", { id: made.id, email: "pat@example.test" }), c = await as(null);
  await c.goto(shopUrl(shop.subdomain) + "/?estimate=" + /estimate=([0-9a-f]+)/.exec(quote.link)[1]);
  await expect(c.locator(".inv-items").first()).toContainText("Banner");
  // Every phone width, and once more with wider letters: a phone's own font can take more room than this computer's.
  for (const [width, wider] of [320, 360, 375, 390, 412, 430, 480].flatMap(w => [[w, ""], [w, " with wider letters"]])) {
    await c.setViewportSize({ width, height: 740 });
    await c.evaluate((on) => { document.body.style.letterSpacing = on ? "0.4px" : ""; }, !!wider);
    await expect.poll(() => doesNotFit(c), "at " + width + wider).toEqual([]);
    expect.soft(await c.evaluate(() => {
      const cut = [], walk = document.createTreeWalker(document.querySelector(".inv"), NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) for (const m of n.nodeValue.matchAll(/[A-Za-z]{2,15}/g)) {
        const r = document.createRange(); r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
        if (new Set([...r.getClientRects()].filter(x => x.width > 1).map(x => Math.round(x.top))).size > 1) cut.push(m[0]);
      }
      return cut;
    }), "words cut in two at " + width + wider).toEqual([]);
  }
});

test("long choices in the shop page's lists don't push its columns: every width", async ({ api, as }) => {
  const words = (s) => s + " with a long description that goes on for a good while", longest = (s) => (s + " in the longest name there can be").slice(0, 40);
  const shop = await makeShop(api, { prefix: "lists", products: [
    { name: "Sized Tee", price: 20, extra: { pricingMode: "sized", sizePricing: { [longest("Adult S")]: 20, [longest("Adult M")]: 22 }, personalizationPrice: 5, personalizationOptions: [words("Closure one"), words("Closure two")] } },
    { name: "Colored Cap", price: 15, type: "cap", idPrefix: "cap", extra: { configurable: true, garmentColors: [longest("Navy"), longest("Red")] } }] });
  const c = await as(null);
  // Net 30's label is the longest of the ways to pay; whether a shop takes it is a setting other tests change too.
  await c.route("**/api/catalog*", async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, body: (await res.text()).replace(/"net30Offered":(false|null)/g, '"net30Offered":true') });
  });
  await c.goto(shopUrl(shop.subdomain) + "/");
  await expect(c.getByLabel("Payment method")).toContainText("Net 30 (approved accounts");
  await c.locator(".personalize-row input[type=checkbox]").first().check();
  for (const width of [320, 375, 500, 760, 800, 1024, 1280]) {
    await c.setViewportSize({ width, height: 740 });
    await expect.poll(() => doesNotFit(c), "at " + width).toEqual([]);
    // Side by side, the products keep the wider part.
    const [products, order] = await c.evaluate(() => [".catalog", ".ticket"].map(s => document.querySelector(s).getBoundingClientRect().width));
    expect.soft(products / order, "products beside the order at " + width).toBeCloseTo(width > 760 ? 1.5 : 1, 1);
  }
});
