// The shop QR cards (Manage catalog → Print shop QR cards…, public/admin.js showShopQrCards_ / printShopQrCards_):
// the prompt lists the live shops only, each with a count of cards; Print opens business-card-sized cards (3.5" × 2")
// ten to a letter sheet, the shops mixed in the order listed, each with the shop's name, "by" the business,
// "Scan to order from our custom website", a QR code, the shop's full web address and the business's Support email, and a faint dotted line
// along its edge. The print pop-up is caught (window.open is replaced before the page loads) so what would be
// printed can be read; nothing is sent to a printer.
// The shops are made with the owner's API (unique names); the cards are printed through the page.
import { test, expect, openAdmin, uniq } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

test("Print shop QR cards: pick live shops and how many of each, and get business-card QR cards ten to a letter sheet with cut lines", async ({ page, api }) => {
  const a = await makeShop(api, { prefix: "qca", name: uniq("Example Card Club") });
  const b = await makeShop(api, { prefix: "qcb", name: uniq("Sample Card Team") });
  const off = await makeShop(api, { prefix: "qcc", name: uniq("Soon Card Shop"), ready: false });
  await page.addInitScript(() => {
    window.__qs = [];
    window.open = () => {
      const pop = { html: "", printed: false };
      window.__qs.push(pop);
      return { document: { write: (s) => { pop.html += s; }, close: () => {}, readyState: "complete", images: [], fonts: { ready: Promise.resolve() } },
        addEventListener: () => {}, print: () => { pop.printed = true; }, close: () => {} };
    };
  });
  await openAdmin(page, "catalog");
  await page.getByRole("button", { name: "Print shop QR cards…" }).click();
  const dlg = page.getByRole("dialog").last();
  await expect(dlg).toContainText("Print shop QR cards");
  // Only live shops: the two open ones are there, the one coming soon isn't.
  const count = (shop) => dlg.locator("tr", { hasText: shop.name }).locator("input");
  await expect(count(a)).toBeVisible();
  await expect(count(b)).toBeVisible();
  await expect(dlg.locator("tr", { hasText: off.name })).toHaveCount(0);
  const print = dlg.getByRole("button", { name: "Print", exact: true });
  await expect(print).toBeDisabled();
  await count(a).fill("3");
  await count(b).fill("9");
  await expect(dlg.locator("#sqcTotal")).toHaveText(/^12 cards · 2 sheets$/);
  await expect(print).toBeEnabled();
  await print.click();
  await expect.poll(() => page.evaluate(() => window.__qs.length && window.__qs[0].printed)).toBe(true);

  const got = await page.evaluate(() => {
    const html = window.__qs[0].html, doc = new DOMParser().parseFromString(html, "text/html");
    const t = (el, sel) => { const e = el.querySelector(sel); return e ? e.textContent.replace(/\s+/g, " ").trim() : null; };
    const cards = [...doc.querySelectorAll(".qc")];
    return { sheets: [...doc.querySelectorAll(".qs")].map(s => s.querySelectorAll(".qc").length), letter: /@page\{size:8\.5in 11in;/.test(html),
      cardSize: /\.qc\{[^}]*width:3\.5in;height:2in;/.test(html), dotted: /border-right:1px dotted/.test(html) && /border-bottom:1px dotted/.test(html),
      names: cards.map(c => t(c, ".qc-name")), by: cards.map(c => t(c, ".qc-by")), scan: cards.map(c => t(c, ".qc-scan")), urls: cards.map(c => t(c, ".qc-url")),
      emails: cards.map(c => t(c, ".qc-email")), qr: cards.every(c => !!c.querySelector(".qc-qr svg path")), body: doc.body.textContent,
      biz: bizName_(), support: business.supportEmail || "" };
  });
  expect(got.sheets).toEqual([10, 2]);
  expect(got.letter).toBe(true);
  expect(got.cardSize).toBe(true);
  expect(got.dotted).toBe(true);
  expect(got.names).toEqual([...Array(3).fill(a.name), ...Array(9).fill(b.name)]);
  expect(got.by.every(x => x === "by " + got.biz)).toBe(true);
  expect(got.scan.every(x => x === "Scan to order from our custom website")).toBe(true);
  expect(got.urls).toEqual([...Array(3).fill("https://" + a.subdomain + ".localhost"), ...Array(9).fill("https://" + b.subdomain + ".localhost")]);
  expect(got.emails.every(x => x === (got.support || null))).toBe(true);
  expect(got.qr).toBe(true);
  expect(got.body).not.toContain(off.name);
  expect(got.body.split("Scan to order from our custom website").join("")).not.toMatch(/\border\b/i);
});
