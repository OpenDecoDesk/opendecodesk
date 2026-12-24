// On a phone (375 px): no words under 12 px and nothing to tap under 24 px, Edit items fits its window, and the floating cart
// bar is out of the way once the cart is on the screen. A read-only role can look at the settings but not type in them, and
// a request that never gets through says so in words.
import { test, expect, openAdmin, shopUrl, waitIdle, orderMenuItem } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";

const PHONE = { width: 375, height: 740 };
const tooSmall = (page, css) => page.evaluate((sel) => {
  const out = new Set();
  for (const root of document.querySelectorAll(sel)) {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) { const e = t.parentElement;
      if (!t.nodeValue.trim() || !e || e.closest("svg") || /^(SCRIPT|STYLE|OPTION|NOSCRIPT)$/.test(e.tagName) || !e.checkVisibility()) continue;
      const px = parseFloat(getComputedStyle(e).fontSize); if (px < 12) out.add(px + "px words: " + t.nodeValue.trim().slice(0, 30)); }
    for (const e of root.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, summary")) {
      if (!e.checkVisibility() || (e.tagName === "A" && getComputedStyle(e).display === "inline")) continue;
      const b = e.getBoundingClientRect(); if (b.width && (b.width < 23.5 || b.height < 23.5)) out.add(`${Math.round(b.width)}x${Math.round(b.height)} ${e.tagName} ${(e.textContent || e.getAttribute("aria-label") || e.type || "").trim().slice(0, 30)}`); }
  }
  return [...out];
}, css);

for (const [i, pages] of [["home", "orders", "orders/board", "settings"], ["money", "comms", "users", "audit", "packages", "expenses"]].entries())
  test(`Phone sizes in the admin, part ${i + 1}`, async ({ page, api, as }) => {
    const shop = await makeShop(api, { prefix: "phn" }); await placeOrder(await as(null), shop);
    await page.setViewportSize(PHONE);
    for (const h of pages) {
      await openAdmin(page, h === "orders" ? "orders/" + shop.orgId : h); await waitIdle(page);
      await expect.poll(() => tooSmall(page, "#app"), h).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), h + " fits across").toBeLessThanOrEqual(0);
    }
  });

test("Edit items on a phone: one card per line, nothing past the window's edge", async ({ page, api, as }) => {
  const shop = await makeShop(api, { prefix: "phe" }); await placeOrder(await as(null), shop);
  await page.setViewportSize(PHONE); await openAdmin(page, "orders/" + shop.orgId);
  await (await orderMenuItem(page, page, /^Edit items/)).click();
  const box = page.locator(".admin-pass-box", { has: page.locator("#editOrderRows") });
  await expect(box.locator("#editOrderRows tr")).toHaveCount(1);
  await expect(box.locator('#editOrderRows [data-label="Qty"] input')).toBeVisible();
  expect(await box.evaluate(b => { const r = b.getBoundingClientRect(); return [...b.querySelectorAll("*")].filter(e => e.checkVisibility() && e.getBoundingClientRect().right > r.right + 1).map(e => e.tagName + "#" + e.id); })).toEqual([]);
  expect(await box.evaluate(b => b.scrollWidth - b.clientWidth)).toBeLessThanOrEqual(0);
  // Nothing has been paid: a lower total is less to pay, not money back.
  await box.locator('[data-edit-action="remove"]').click();
  await expect(box.locator("#editOrderDiff")).toHaveText(/^\$20\.00 less/);
  await expect(box.locator("#editOrderDiff")).not.toContainText("credit due");
});

test("The cart bar leads to the cart, and is gone once the cart is on the screen", async ({ api, as }) => {
  const shop = await makeShop(api, { prefix: "phc", products: [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ name: "Tee " + n })) }).catch(() => makeShop(api, { prefix: "phc" }));
  const page = await as(null); await page.setViewportSize({ width: 375, height: 420 });
  await page.goto(shopUrl(shop.subdomain)); await waitIdle(page);
  await page.getByRole("button", { name: /add to cart/i }).first().click();
  await page.evaluate(() => scrollTo(0, 0));
  const bar = page.locator("#cartBar"); await expect(bar).toBeVisible(); await expect(bar).toContainText("View cart (1)");
  await bar.click(); await expect(bar).toBeHidden();
  const place = page.locator("#ticketPanel").getByRole("button", { name: /place order/i }); await place.scrollIntoViewIfNeeded();
  await expect(bar).toBeHidden();
  await page.evaluate(() => scrollTo(0, 0)); await expect(bar).toBeVisible();
});

test("The read-only role can look at settings, not type in them", async ({ as }) => {
  const page = await as("viewer");
  for (const [h, first] of [["settings", "#gBizName"], ["money", "tr[data-acc] input"], ["packages", ".pkg-name"]]) {
    await openAdmin(page, h); await expect(page.locator(first).first()).toBeVisible(); await expect(page.locator(first).first()).toBeDisabled();
    await expect(page.locator("#app").getByRole("button", { name: /^(Save|Save global settings|Discard changes)$/ })).toHaveCount(0);
  }
  await openAdmin(page, "settings"); await expect(page.locator("#gReadOnly")).toContainText("Your role can't change them");
  expect(await page.locator("#adminPanel :is(input:not([type=hidden]), select, textarea):enabled").count()).toBe(0);
});

test("Offline: the page says so in words", async ({ page, context }) => {
  await openAdmin(page, "customers"); await waitIdle(page);
  await context.setOffline(true);
  const said = await page.evaluate(() => adminApi_({ action: "listCustomers" }).then(() => "answered", e => e.message));
  await context.setOffline(false);
  expect(said).toBe("You're offline. Check your internet connection, then try again.");
});

test("Dates on a phone: each date under its name; closing a window puts the focus back on the order", async ({ page, api, as }) => {
  const shop = await makeShop(api, { prefix: "phd" }); await placeOrder(await as(null), shop);
  await page.setViewportSize(PHONE); await openAdmin(page, "orders/" + shop.orgId);
  for (const [item, inside] of [[/^Dates/, ".od-dates"], [/^Edit items/, "#editOrderRows"], [/^Void/, null]]) {
    await (await orderMenuItem(page, page, item)).click();
    const box = page.locator(".admin-modal > div, .admin-pass-box").last(); await expect(box).toBeVisible(); if (inside) await expect(box.locator(inside)).toBeVisible();
    expect(await box.evaluate(b => b.scrollWidth - b.clientWidth), item + " fits across").toBeLessThanOrEqual(0);
    if (inside === ".od-dates") {
      const rows = await box.locator(".od-dates tr").evaluateAll(trs => trs.map(tr => { const [a, b] = [...tr.cells].map(c => c.getBoundingClientRect()); return b.top >= a.bottom - 1; }));
      expect(rows.length).toBeGreaterThan(3); expect(rows.every(Boolean)).toBe(true);
    }
    await page.keyboard.press("Escape"); await expect(page.locator(".admin-modal, .admin-pass-box")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => { const e = document.activeElement; return !!(e && e !== document.body && e.closest("[data-order]")); }), item + ": focus").toBe(true);
  }
});

test("A long name without spaces breaks in the cart; its price stays on the screen", async ({ api, as }) => {
  const shop = await makeShop(api, { prefix: "phl", products: [{ name: "Example" + "Longname".repeat(8), price: 20 }] });
  const page = await as(null); await page.setViewportSize(PHONE); await page.goto(shopUrl(shop.subdomain)); await waitIdle(page);
  await page.getByRole("button", { name: /add to cart/i }).first().click();
  const price = page.locator(".cart-line .l-price").first(); await price.scrollIntoViewIfNeeded(); await expect(price).toBeVisible();
  expect(await price.evaluate(e => { const r = e.getBoundingClientRect(); return r.right <= innerWidth && r.width > 20 && e.closest(".cart-line").scrollWidth <= e.closest(".cart-line").clientWidth + 1; })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});
