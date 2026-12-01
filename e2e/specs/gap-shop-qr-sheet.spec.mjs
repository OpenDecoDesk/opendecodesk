// The shop's QR sheet (Shop settings → Print shop QR sheet…, public/admin.js printShopQrSheet_): one letter-size page
// with the shop's name, "by" the business, "Scan to reorder", a large QR code drawn on the page, the shop's full web
// address and the business's Support email — and no customer or order. The print pop-up is caught (window.open is
// replaced before the page loads) so what would be printed can be read; nothing is sent to a printer.
// The shop is made with the owner's API (a unique name); the sheet is printed through the page.
import { test, expect, openAdmin, uniq } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

test("Print shop QR sheet: the shop's name, a big QR code, its web address and the business's email on one letter page", async ({ page, api }) => {
  const shop = await makeShop(api, { prefix: "qrs", name: uniq("Example QR Club") });
  await page.addInitScript(() => {
    window.__qs = [];
    window.open = () => {
      const pop = { html: "", printed: false };
      window.__qs.push(pop);
      return { document: { write: (s) => { pop.html += s; }, close: () => {}, readyState: "complete", images: [], fonts: { ready: Promise.resolve() } },
        addEventListener: () => {}, print: () => { pop.printed = true; }, close: () => {} };
    };
  });
  await openAdmin(page, "catalog/orgs/" + shop.orgId + "/edit");
  await expect(page.getByRole("heading", { name: "Shop settings", level: 2 })).toBeVisible();
  const btn = page.getByRole("button", { name: "Print shop QR sheet…" });
  await expect(btn).toBeVisible();
  await btn.click();
  await expect.poll(() => page.evaluate(() => window.__qs.length && window.__qs[0].printed)).toBe(true);

  const got = await page.evaluate(() => {
    const doc = new DOMParser().parseFromString(window.__qs[0].html, "text/html");
    const t = (sel) => { const el = doc.querySelector(sel); return el ? el.textContent.replace(/\s+/g, " ").trim() : null; };
    return { pages: doc.querySelectorAll(".qs-page").length, letter: /@page\{size:8\.5in 11in;/.test(window.__qs[0].html),
      name: t(".qs-name"), by: t(".qs-by"), scan: t(".qs-scan"), url: t(".qs-url"), email: t(".qs-email"),
      qr: !!doc.querySelector(".qs-qr svg path"), body: doc.body.textContent, biz: bizName_(), support: business.supportEmail || "" };
  });
  expect(got.pages).toBe(1);
  expect(got.letter).toBe(true);
  expect(got.name).toBe(shop.name);
  expect(got.by).toBe("by " + got.biz);
  expect(got.scan).toBe("Scan to reorder");
  expect(got.url).toBe("https://" + shop.subdomain + ".localhost");
  expect(got.email).toBe(got.support ? got.support : null);
  expect(got.qr).toBe(true);
  expect(got.body).not.toMatch(/\border\b/i);
});
