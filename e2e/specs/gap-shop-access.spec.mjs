// A shop's access code (migrations/0123 — public/admin.js orgAccessSectionHtml_ / wireOrgAccess_ / readOrgAccess_,
// orders.js createOrg / updateOrg / unlockShop and the public gate, db.js shopAccessDenied, catalog.js's locked answer,
// public/storefront.js renderShopLocked_ and shopRelockIf_). What's checked:
//
// - The shop form's "Access code" section: off and hidden at first; ticking it shows the code box; Save refuses an
//   empty code and one under 4 characters (nothing saved); a code and a locked-page message are saved, live at once
//   without Publish; the server says a code is set and when, never the code or its hash; the audit log names it.
//   Opened again, the form says "A code is set (changed <date at the business>)" with Replace and Remove.
// - A fresh visitor sees only the locked page: the shop's name, the message, the code box. The catalog answer is
//   {status:"locked"} with no products and private, no-store; the server refuses an order and a code check (403).
// - An empty code, then a wrong code, are refused in the alert line; the right code, typed in another case with extra
//   spaces, opens the shop in place and leaves an HttpOnly cookie; a reload stays open. An order goes through.
// - Replace: a new code locks the same browser out again (a fresh load shows the locked page) and an order in
//   progress, on Place order, brings the access-code page back ("Your access … has ended"); the old code is refused,
//   the new one opens the shop with the cart kept and the order goes through.
// - Remove: the shop is open to everyone again, the audit log names it.
// - Back office and Production can't set a code (the server's 403, nothing changed); a Manager can.
// - Ten wrong codes from one address in 15 minutes: the next try, even the right code, says to wait (429); another
//   visitor's right code still opens the shop. Without a message the locked page has its own line.
//
// The business time zone is set to America/Chicago while this runs (the form's "changed" date is at the business) and
// put back at the end. Every shop is this spec's own; its codes are removed at the end.
import { test, expect, openAdmin, shopUrl, uniq, apiContext, callApi } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

const ZONE = "America/Chicago";
const saved = {};
const shops = [];

// ---- helpers ---------------------------------------------------------------------------------------------
const editShop = async (page, shop) => {
  await openAdmin(page, "catalog/orgs/" + shop.orgId + "/edit");
  await expect(page.getByRole("heading", { name: "Shop settings", level: 2 })).toBeVisible();
};
const save = async (page) => {
  await page.getByRole("button", { name: "Save changes" }).click();
};
const savedOk = async (page) => {
  await save(page);
  await expect(page).toHaveURL(/#catalog$/);
};
const accessTick = (page) => page.getByLabel("Require an access code to see this shop");
const codeBox = (page) => page.locator("#orgFormAccessCode");
const messageBox = (page) => page.getByLabel("Message on the locked page (optional)");
const orgOf = async (api, orgId) => (await api("listOrgsAdmin")).orgs.find(o => o.orgId === orgId);
const auditEntry = async (api, action, orgId) => {
  let hit = null;
  await expect.poll(async () => {
    const { entries } = await api("getAuditLog", { filter: action, limit: 200 });
    hit = (entries || []).find(e => e.action === action && e.orgId === orgId) || null;
    return !!hit;
  }, { timeout: 10_000 }).toBe(true);
  return hit;
};
// The business day a moment falls on, as the admin's adminDate_ writes it ("Nov 28").
const shortDay = (iso) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: ZONE }).format(new Date(iso));

// The storefront's locked page.
const lockedTitle = (page) => page.getByRole("heading", { level: 2, name: "This shop needs an access code" });
const lockedCode = (page) => page.getByRole("textbox", { name: "Access code" });
const lockedOpen = (page) => page.getByRole("button", { name: "Open the shop" });
const lockedError = (page) => page.locator("#shopLockedError");
const addToCart = async (page, name) => {
  const card = page.locator("main").getByRole("heading", { level: 3, name, exact: true }).locator("xpath=ancestor::*[.//button[normalize-space()='Add to cart']][1]");
  await card.getByRole("button", { name: "Add to cart" }).click();
};
const fillCheckout = async (page, who) => {
  await page.getByLabel("Your name").fill(who.name);
  await page.getByLabel("Email address").fill(who.email);
  await page.getByLabel("Payment method").selectOption({ label: "Check" });
};
const orderReceived = (page) => page.getByRole("heading", { level: 2, name: /^Order received/ });
// A request from the visitor's page itself (its cookies, its address): status and JSON.
const fromPage = (page, body) => page.evaluate(async (b) => {
  const res = await fetch("/api/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  let data = null; try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}, body);

// ---- settings: Chicago while this runs, put back after; this spec's shops open again ------------------------
test.beforeAll(async ({}, testInfo) => {
  const ctx = await apiContext("owner", testInfo.workerIndex);
  const api = (a, b, o) => callApi(ctx, a, b, o);
  saved.locale = (await api("getLocaleSettings")).locale;
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: saved.locale.country } });
  await ctx.dispose();
});
test.afterAll(async ({}, testInfo) => {
  const ctx = await apiContext("owner", testInfo.workerIndex);
  const api = (a, b, o) => callApi(ctx, a, b, { allowError: true, ...(o || {}) });
  for (const orgId of shops) {
    const org = await orgOf(api, orgId).catch(() => null);
    if (org && org.accessCodeSet) {
      await api("updateOrg", { orgId, subdomain: org.subdomain, name: org.name, eyebrow: org.eyebrow || "", accent: org.accent || "#2563eb",
        desc: org.desc || "", ready: !!org.ready, enabledPayments: org.enabledPayments, accessCode: null, accessMessage: "" });
    }
  }
  if (saved.locale) await api("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } });
  await ctx.dispose();
});

// ---- The whole flow ----------------------------------------------------------------------------------------
test("Access code: set on the shop form, a visitor sees only the locked page, wrong then right code, an order; a new code locks the same browser (and an order in progress) again; removed, the shop is open", async ({ page, api, as }) => {
  const tee = uniq("Access Tee");
  const shop = await makeShop(api, { prefix: "shopaccess", name: uniq("Example Club"), products: [{ name: tee, price: 21 }] });
  shops.push(shop.orgId);
  const MESSAGE = "Ask your coach for the code.";

  // -- The form: the section starts off, the tick shows the code box, Save refuses an empty or short code. --
  await editShop(page, shop);
  await expect(page.getByRole("heading", { level: 3, name: "Access code" })).toBeVisible();
  await expect(accessTick(page)).not.toBeChecked();
  await expect(page.locator("#orgFormAccessBox")).toBeHidden();
  await expect(page.locator("#orgFormAccessState")).toHaveCount(0);
  await accessTick(page).check();
  await expect(page.locator("#orgFormAccessBox")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Access code", exact: true })).toBeVisible();
  await expect(codeBox(page)).toBeFocused();
  await expect(page.locator("#orgFormAccessCodeNote")).toHaveText("Not case-sensitive. It isn't shown again after you save, so keep a note of it.");
  await save(page);
  await expect(page.locator("#orgFormError")).toHaveText("Type the access code, or untick “Require an access code”.");
  await codeBox(page).fill("abc");
  await save(page);
  await expect(page.locator("#orgFormError")).toHaveText("The access code needs 4 to 64 characters.");
  await expect(page).toHaveURL(/\/edit$/);
  expect((await orgOf(api, shop.orgId)).accessCodeSet).toBe(false);
  // Unticking hides the box; ticking again brings it back with what was typed.
  await accessTick(page).uncheck();
  await expect(page.locator("#orgFormAccessBox")).toBeHidden();
  await accessTick(page).check();
  await codeBox(page).fill("Tigers 2026");
  await messageBox(page).fill(MESSAGE);
  await savedOk(page);

  // Saved, live at once (no Publish): the server says a code is set and when — never the code or its hash.
  const org1 = await orgOf(api, shop.orgId);
  expect(org1.accessCodeSet).toBe(true);
  expect(org1.accessMessage).toBe(MESSAGE);
  expect(Date.parse(org1.accessCodeSetAt)).toBeGreaterThan(Date.now() - 5 * 60_000);
  const raw1 = JSON.stringify(await api("listOrgsAdmin"));
  expect(raw1).not.toContain("accessCodeHash");
  expect(raw1.toLowerCase()).not.toContain("tigers 2026");
  const setEntry = await auditEntry(api, "shop.access_code_set", shop.orgId);
  expect(JSON.stringify(setEntry).toLowerCase()).not.toContain("tigers");

  // Opened again: "A code is set (changed <day>)", the code box hidden behind Replace, the message kept.
  await editShop(page, shop);
  await expect(accessTick(page)).toBeChecked();
  await expect(page.locator("#orgFormAccessState")).toContainText(`A code is set (changed ${shortDay(org1.accessCodeSetAt)}).`);
  await expect(page.locator("#orgFormAccessCodeRow")).toBeHidden();
  await expect(messageBox(page)).toHaveValue(MESSAGE);
  await expect(codeBox(page)).toHaveValue("");

  // -- A fresh visitor: only the locked page. --
  const visitor = await as(null);
  await visitor.goto(shopUrl(shop.subdomain) + "/");
  await expect(visitor.getByRole("heading", { level: 1, name: shop.name })).toBeVisible();
  await expect(lockedTitle(visitor)).toBeVisible();
  await expect(visitor.locator("#shopLocked")).toContainText(MESSAGE);
  await expect(visitor.locator("#shopLockedAgain")).toHaveCount(0);
  await expect(lockedCode(visitor)).toBeFocused();
  await expect(visitor.getByRole("button", { name: "Add to cart" })).toHaveCount(0);
  await expect(visitor.locator("body")).not.toContainText(tee);
  await expect(visitor).toHaveTitle(shop.name + " — Access code");
  // The catalog answer itself: locked, nothing about the products, never cached.
  const cat = await visitor.request.get(shopUrl(shop.subdomain) + "/api/catalog");
  expect(cat.status()).toBe(200);
  expect(cat.headers()["cache-control"]).toBe("private, no-store");
  const catBody = await cat.json();
  expect(catBody.status).toBe("locked");
  expect(catBody.org).toMatchObject({ orgId: shop.orgId, name: shop.name, accessMessage: MESSAGE });
  expect(catBody.catalog).toBeUndefined();
  expect(JSON.stringify(catBody)).not.toContain(tee);
  // The server refuses this visitor's order and a code check.
  const refusedOrder = await fromPage(visitor, { orgId: shop.orgId, customerName: "Pat Example", email: "pat@example.com", items: [{ productId: shop.products[0].productId, qty: 1 }] });
  expect(refusedOrder).toEqual({ status: 403, data: { status: "locked", message: "This shop needs its access code." } });
  const refusedCode = await fromPage(visitor, { action: "checkDiscountCode", orgId: shop.orgId, code: "SHIPFREE" });
  expect(refusedCode.status).toBe(403);
  expect(refusedCode.data.status).toBe("locked");

  // Nothing typed, then a wrong code: the alert line says so and the box is ready again.
  await lockedOpen(visitor).click();
  await expect(lockedError(visitor)).toHaveText("Type the access code.");
  await expect(lockedError(visitor)).toHaveAttribute("role", "alert");
  await lockedCode(visitor).fill("wrong-code");
  await lockedCode(visitor).press("Enter");
  await expect(lockedError(visitor)).toHaveText("That code isn't right.");
  await expect(lockedCode(visitor)).toHaveAttribute("aria-invalid", "true");
  await expect(lockedCode(visitor)).toBeFocused();
  await expect(lockedOpen(visitor)).toBeEnabled();
  expect((await visitor.context().cookies()).filter(c => c.name.startsWith("odd_shop_"))).toEqual([]);
  // The right code, in another case with extra spaces: the shop opens in place.
  await lockedCode(visitor).fill("  TIGERS   2026 ");
  await lockedOpen(visitor).click();
  await expect(visitor.locator("main").getByRole("heading", { level: 3, name: tee, exact: true })).toBeVisible();
  await expect(lockedTitle(visitor)).toHaveCount(0);
  await expect(visitor.getByRole("heading", { level: 1, name: shop.name })).toBeFocused();
  const cookie = (await visitor.context().cookies()).find(c => c.name === "odd_shop_" + shop.orgId);
  expect(cookie).toBeTruthy();
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.sameSite).toBe("Lax");
  expect(cookie.value).not.toMatch(/tigers/i);
  // A reload stays open; the catalog is still private.
  await visitor.reload();
  await expect(visitor.locator("main").getByRole("heading", { level: 3, name: tee, exact: true })).toBeVisible();
  const cat2 = await visitor.request.get(shopUrl(shop.subdomain) + "/api/catalog");
  expect(cat2.headers()["cache-control"]).toBe("private, no-store");
  expect((await cat2.json()).status).toBe("ok");

  // -- An order goes through. --
  await addToCart(visitor, tee);
  await fillCheckout(visitor, { name: "Pat Example", email: "pat@example.com" });
  await visitor.getByRole("button", { name: "Place order" }).click();
  await expect(orderReceived(visitor)).toBeVisible();

  // -- An order in progress, then the owner replaces the code. --
  await visitor.goto(shopUrl(shop.subdomain) + "/");
  await addToCart(visitor, tee);
  await fillCheckout(visitor, { name: "Pat Example", email: "pat@example.com" });

  await page.locator("#orgFormAccessState").getByRole("button", { name: "Replace" }).click();
  await expect(page.locator("#orgFormAccessState").getByRole("button", { name: "Replace" })).toBeDisabled();
  await expect(page.getByRole("textbox", { name: "New access code" })).toBeVisible();
  await expect(codeBox(page)).toBeFocused();
  await codeBox(page).fill("Lions 2027");
  await savedOk(page);
  const org2 = await orgOf(api, shop.orgId);
  expect(org2.accessCodeSet).toBe(true);
  expect(org2.accessCodeSetAt > org1.accessCodeSetAt).toBe(true);
  expect(org2.accessMessage).toBe(MESSAGE);

  // The same browser, loading the shop afresh: locked again (no "has ended" line on a plain load).
  const again = await visitor.context().newPage();
  await again.goto(shopUrl(shop.subdomain) + "/");
  await expect(lockedTitle(again)).toBeVisible();
  await expect(again.locator("#shopLockedAgain")).toHaveCount(0);
  await again.close();
  // The order in progress: Place order brings the access-code page back, with the cart kept.
  await visitor.getByRole("button", { name: "Place order" }).click();
  await expect(lockedTitle(visitor)).toBeVisible();
  await expect(visitor.locator("#shopLockedAgain")).toHaveText("Your access to this shop has ended — the code may have changed. Type it again to carry on; your cart is kept.");
  await expect(visitor.locator("#shopLocked")).toContainText(MESSAGE);
  await expect(orderReceived(visitor)).toHaveCount(0);
  // The old code no longer opens it; the new one does, cart and all.
  await lockedCode(visitor).fill("Tigers 2026");
  await lockedOpen(visitor).click();
  await expect(lockedError(visitor)).toHaveText("That code isn't right.");
  await lockedCode(visitor).fill("lions 2027");
  await lockedOpen(visitor).click();
  await expect(visitor.locator("main").getByRole("heading", { level: 3, name: tee, exact: true })).toBeVisible();
  await expect(visitor.locator("main")).toContainText("$21.00");
  await fillCheckout(visitor, { name: "Pat Example", email: "pat@example.com" });
  await visitor.getByRole("button", { name: "Place order" }).click();
  await expect(orderReceived(visitor)).toBeVisible();
  const line = await visitor.locator(".confirmation .order-number").textContent();
  expect(line).toMatch(/\$21\.00/);

  // -- Remove: the shop is open to everyone. --
  await editShop(page, shop);
  await page.locator("#orgFormAccessState").getByRole("button", { name: "Remove" }).click();
  await expect(accessTick(page)).not.toBeChecked();
  await expect(accessTick(page)).toBeFocused();
  await expect(page.locator("#orgFormAccessBox")).toBeHidden();
  await savedOk(page);
  const org3 = await orgOf(api, shop.orgId);
  expect(org3.accessCodeSet).toBe(false);
  expect(org3.accessCodeSetAt).toBe("");
  await auditEntry(api, "shop.access_code_removed", shop.orgId);
  const stranger = await as(null);
  await stranger.goto(shopUrl(shop.subdomain) + "/");
  await expect(stranger.locator("main").getByRole("heading", { level: 3, name: tee, exact: true })).toBeVisible();
  await expect(lockedTitle(stranger)).toHaveCount(0);
  const cat3 = await stranger.request.get(shopUrl(shop.subdomain) + "/api/catalog");
  expect((await cat3.json()).status).toBe("ok");
  // A fresh unlock of an open shop just answers ok (there's nothing to open), with no cookie.
  expect(await fromPage(stranger, { action: "unlockShop", orgId: shop.orgId, code: "anything" })).toEqual({ status: 200, data: { status: "ok", ok: true } });
  expect((await stranger.context().cookies()).filter(c => c.name.startsWith("odd_shop_"))).toEqual([]);
  // Opened again, the form starts with the section off.
  await editShop(page, shop);
  await expect(accessTick(page)).not.toBeChecked();
  await expect(page.locator("#orgFormAccessState")).toHaveCount(0);
});

// ---- Who may set a code ----------------------------------------------------------------------------------------
test("Access code by role: Back office and Production are refused by the server (nothing changes, the shop stays open); a Manager can set and remove one", async ({ api, as }, testInfo) => {
  const shop = await makeShop(api, { prefix: "shopaccrole", name: uniq("Example School District") });
  shops.push(shop.orgId);
  const org = await orgOf(api, shop.orgId);
  const body = { orgId: shop.orgId, subdomain: org.subdomain, name: org.name, eyebrow: org.eyebrow || "", accent: org.accent || "#2563eb",
    desc: org.desc || "", ready: true, enabledPayments: org.enabledPayments, accessCode: "Back Office 1" };

  // Back office: no Shop settings in the page, and the server refuses the save.
  const staffPage = await as("staff");
  await openAdmin(staffPage, "catalog/orgs/" + shop.orgId + "/products");
  await expect(staffPage.getByRole("navigation", { name: "Shop" }).getByRole("link", { name: "Shop settings" })).toHaveCount(0);
  for (const role of ["staff", "production"]) {
    const ctx = await apiContext(role, testInfo.workerIndex);
    const r = await callApi(ctx, "updateOrg", body, { allowError: true, withStatus: true });
    expect(r.status, role + " sets a code").toBe(403);
    await ctx.dispose();
  }
  const after = await orgOf(api, shop.orgId);
  expect(after.accessCodeSet).toBe(false);
  const visitor = await as(null);
  await visitor.goto(shopUrl(shop.subdomain) + "/");
  await expect(visitor.locator("main").getByRole("heading", { level: 3, name: shop.products[0].name, exact: true })).toBeVisible();

  // A Manager may.
  const mgr = await apiContext("manager", testInfo.workerIndex);
  await callApi(mgr, "updateOrg", { ...body, accessCode: "Manager 22" });
  expect((await orgOf(api, shop.orgId)).accessCodeSet).toBe(true);
  // Too short is refused by the server too.
  const short = await callApi(mgr, "updateOrg", { ...body, accessCode: " ab  " }, { allowError: true, withStatus: true });
  expect(short.status).toBe(400);
  expect(short.data.message).toBe("The access code needs 4 to 64 characters.");
  await callApi(mgr, "updateOrg", { ...body, accessCode: null });
  expect((await orgOf(api, shop.orgId)).accessCodeSet).toBe(false);
  await mgr.dispose();
});

// ---- Too many wrong codes ----------------------------------------------------------------------------------------
test("Access code: ten wrong codes from one address, then the shop page says to wait, even for the right code; another visitor isn't held up", async ({ api, as }) => {
  const shop = await makeShop(api, { prefix: "shopacclimit", name: uniq("Example Club") });
  shops.push(shop.orgId);
  const org = await orgOf(api, shop.orgId);
  await api("updateOrg", { orgId: shop.orgId, subdomain: org.subdomain, name: org.name, eyebrow: org.eyebrow || "", accent: org.accent || "#2563eb",
    desc: org.desc || "", ready: true, enabledPayments: org.enabledPayments, accessCode: "Open Sesame", accessMessage: "" });

  const visitor = await as(null);
  await visitor.goto(shopUrl(shop.subdomain) + "/");
  await expect(lockedTitle(visitor)).toBeVisible();
  // No message set: the page's own line.
  await expect(visitor.locator("#shopLocked")).toContainText("Type the code you were given to see the shop.");
  for (let i = 1; i <= 10; i++) {
    await lockedCode(visitor).fill("wrong " + i);
    await lockedCode(visitor).press("Enter");
    await expect(lockedError(visitor)).toHaveText("That code isn't right.");
  }
  await lockedCode(visitor).fill("open sesame");
  await lockedOpen(visitor).click();
  await expect(lockedError(visitor)).toHaveText("Too many requests — try again shortly.");
  await expect(lockedTitle(visitor)).toBeVisible();
  expect((await visitor.context().cookies()).filter(c => c.name.startsWith("odd_shop_"))).toEqual([]);
  // Someone else (another address) types the right code and is in.
  const other = await as(null);
  await other.goto(shopUrl(shop.subdomain) + "/");
  await lockedCode(other).fill("Open Sesame");
  await lockedOpen(other).click();
  await expect(other.locator("main").getByRole("heading", { level: 3, name: shop.products[0].name, exact: true })).toBeVisible();
});
