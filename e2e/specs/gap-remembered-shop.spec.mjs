// The remembered shop and the menu bar's one Shop picker (public/admin.js adminWorkingShop_, adminSetWorkingShop_, navShopHtml_,
// navShopPick_; the old Shop dropdowns of Orders, the board, Quotes, Unpaid POs, Sales reports, Discount codes and the
// catalog bar are gone). What's checked, in a real browser:
//
// - First visit on a browser (nothing remembered): the picker shows the first shop in the list, never All shops, and
//   writes it to this browser (localStorage odd_working_shop).
// - Pick a shop on Orders: the address follows (#orders/<shop>); Manage catalog and Reports (Quotes, Unpaid POs) show the
//   same shop; a reload and a fresh tab (same browser) still do. Those pages have no Shop dropdown of their own.
// - Pick All shops: #orders/all, and that is remembered too (another page and a reload keep All shops).
// - A link to another shop (#orders/<shop>, #catalog/orgs/<shop>/products) opens it and it becomes the working shop.
// - A page that needs one shop (a shop's Products) shows that shop and has no All shops choice; All shops on the Orders
//   page, then Designs, opens the last single shop and does not forget All shops.
// - Someone who sees one shop gets no picker.
import { test, expect, openAdmin, uniq } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

const KEY = "odd_working_shop";
const pick = (page) => page.locator("#adminNav .admin-nav-row .admin-nav-shop-sel");
const stored = (page) => page.evaluate((k) => localStorage.getItem(k), KEY);
const forget = (page) => page.evaluate((k) => localStorage.removeItem(k), KEY);

test.describe.configure({ mode: "serial" });

test("remembered shop: first visit, pick, pages, reload, new tab, All shops, links, one shop", async ({ page, context, api }) => {
  const a = await makeShop(api, { prefix: "rsa", name: uniq("Example Remember Club"), products: [{ name: "Sample Tee", price: 20 }] });
  const b = await makeShop(api, { prefix: "rsb", name: uniq("Sample Remember Team"), products: [{ name: "Sample Cap", price: 15 }] });
  const { orgs } = await api("listOrgs");
  const first = orgs[0].orgId;

  // First visit on this browser: nothing remembered → the first shop in the list, not All shops.
  await openAdmin(page, "quotes");
  await forget(page);
  await page.reload();
  await expect(pick(page)).toBeVisible();
  await expect(pick(page)).toHaveValue(first);
  expect(await stored(page)).toBe(first);
  await expect(page.locator("#qtShop")).toHaveCount(0);   // Quotes' own Shop filter is gone

  // Pick shop B on Orders: the address follows.
  await openAdmin(page, "orders");
  await expect(page.locator("#ordFilterOrg")).toHaveCount(0);   // …and so is the Orders filter's
  await pick(page).selectOption(b.orgId);
  await expect(page).toHaveURL(new RegExp("#orders/" + b.orgId + "$"));
  expect(await stored(page)).toBe(b.orgId);

  // Manage catalog, Quotes and Unpaid POs: still B.
  await openAdmin(page, "catalog");
  await expect(pick(page)).toHaveValue(b.orgId);
  await openAdmin(page, "unpaidpos");
  await expect(pick(page)).toHaveValue(b.orgId);
  await expect(page.locator("#arOrg")).toHaveCount(0);
  await openAdmin(page, "salesby");
  await expect(pick(page)).toHaveValue(b.orgId);
  await expect(page.locator(".sr-org")).toHaveCount(0);

  // A reload, and a fresh tab in the same browser: still B.
  await page.reload();
  await expect(pick(page)).toHaveValue(b.orgId);
  const tab = await context.newPage();
  await openAdmin(tab, "quotes");
  await expect(pick(tab)).toHaveValue(b.orgId);
  await openAdmin(tab, "orders");
  await expect(tab).toHaveURL(new RegExp("#orders/" + b.orgId + "$"));   // a shop-less address follows the working shop
  await tab.close();

  // All shops is a choice, remembered too.
  await openAdmin(page, "orders");
  await pick(page).selectOption("all");
  await expect(page).toHaveURL(/#orders\/all$/);
  expect(await stored(page)).toBe("all");
  await openAdmin(page, "quotes");
  await expect(pick(page)).toHaveValue("all");
  await page.reload();
  await expect(pick(page)).toHaveValue("all");

  // A page that needs one shop: the last single shop (B), and no All shops choice there.
  await openAdmin(page, "orders/" + b.orgId);
  await pick(page).selectOption("all");
  await expect(page).toHaveURL(/#orders\/all$/);
  await page.evaluate(() => { location.hash = "#designs"; });   // the menu's Designs, no shop in the address
  await expect(page).toHaveURL(new RegExp("#designs/" + b.orgId + "$"));
  await expect(pick(page)).toHaveValue(b.orgId);
  await expect(pick(page).locator("option[value=all]")).toHaveCount(0);
  expect(await stored(page)).toBe("all");   // looking at one shop's Designs didn't forget All shops

  // A link to another shop's page opens it and it becomes the working shop.
  await openAdmin(page, "catalog/orgs/" + a.orgId + "/products");
  await expect(pick(page)).toHaveValue(a.orgId);
  expect(await stored(page)).toBe(a.orgId);
  await pick(page).selectOption(b.orgId);   // picking in the bar re-opens the same page for that shop
  await expect(page).toHaveURL(new RegExp("#catalog/orgs/" + b.orgId + "/products$"));
  await openAdmin(page, "orders/" + a.orgId);
  await expect(pick(page)).toHaveValue(a.orgId);
});

test("remembered shop: someone who sees one shop gets no picker", async ({ page, api }) => {
  const { orgs } = await api("listOrgs");
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    let body = null; try { body = req.postDataJSON(); } catch (e) {}
    if (body && body.action === "listOrgs") {
      const res = await route.fetch();
      const data = await res.json();
      data.orgs = (data.orgs || []).slice(0, 1);
      await route.fulfill({ response: res, json: data });
    } else await route.continue();
  });
  await openAdmin(page, "quotes");
  await expect(page.locator("#adminNav")).toBeVisible();
  await expect(page.locator("#adminNav .admin-nav-shop")).toHaveCount(0);
  expect(orgs.length).toBeGreaterThan(1);
});
