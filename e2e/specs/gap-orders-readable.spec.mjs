// The words on the Orders page can be read: every piece of text has at least 4.5:1 (3:1 when large) against what is behind
// it, measured in the browser (lib/contrast.mjs), at desktop width and at 375 px. The filters (Search, From, To, the count)
// stand on the dark page and had the colours of the light panels.
import { test, expect, openAdmin } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";
import { faintText } from "../lib/contrast.mjs";

for (const width of [1280, 375]) {
  test(`Orders at ${width} px: the filters, the list and a search that finds nothing can all be read`, async ({ page, api, as }) => {
    const shop = await makeShop(api, { prefix: "read" }), customer = await as(null);
    await placeOrder(customer, shop);
    await page.setViewportSize({ width, height: 800 });
    for (const hash of ["orders/" + shop.orgId, "orders", "orders/board"]) {
      await openAdmin(page, hash);
      await expect.poll(() => faintText(page, "#app > :not(.admin-hero)"), hash).toEqual([]);
    }
    await openAdmin(page, "orders/" + shop.orgId);
    const bar = page.locator(".orders-filter-bar");
    for (const t of ["Search", "From", "To", "Include completed"]) await expect(bar.getByText(t, { exact: true }).first()).toBeVisible();
    await expect(page.locator("#ordQCount")).toHaveText("1 order");
    await page.locator("#ordQ").fill("nobody has this name");
    await expect(page.locator("#ordQCount")).not.toHaveText("1 order");
    await expect.poll(() => faintText(page, "#app > :not(.admin-hero)")).toEqual([]);
  });
}
