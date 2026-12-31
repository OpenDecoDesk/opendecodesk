// Accessibility smoke test: every page in the admin's menu is reached with the keyboard alone (Tab to the
// menu, Enter opens a menu, Tab to the page, Enter), draws its own page, and logs no errors to the console;
// and a shop's page and its cart work from the keyboard without console errors. Each also checks the page's
// Content-Security-Policy refused nothing (no inline script left on it: fixtures.mjs watchCsp).
//
// axe-core is not used: it would be a new dependency, and this smoke test asks the cheaper questions first.
import { test, expect, openAdmin, waitIdle, shopUrl, apiContext, callApi } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

// The menu as public/admin.js draws it (phase 9: Home · Run order · Sales ▾ · Leads ▾ · Manage catalog, then
// ADMIN_NAV_GROUPS): [hash, menu label, page label in the menu, page title]. The title is "<business> — <page title>
// (Admin)"; a few pages name their shop after it. Leads → Email campaigns is left out: it shows only once email is set up.
const TOP = [["home", "Home", "Home"], ["runorder", "Run order", "Run order"], ["catalog", "Manage catalog", "Manage catalog"]];
const GROUPS = {
  Sales: [["orders", "Orders", "Orders — "], ["giftcards", "Gift cards", "Gift cards"], ["customers", "Customers", "Customers"]],
  Leads: [["quotes", "Quotes", "Quotes"], ["discounts", "Discount codes", "Discount codes"]],
  Catalog: [["setup", "Shop setup", "shop setup"], ["designs", "Designs", "Designs — "], ["graphics", "Graphics", "Graphics"],
    ["categories", "Product categories", "Product categories"], ["locations", "Decoration locations", "Decoration locations"],
    ["brandrules", "Brand rules", "Brand rules"], ["packages", "Package sizes", "Package sizes"]],
  Production: [["machines", "Machines", "Machines"], ["maintenance", "Machine maintenance", "Machine maintenance"], ["machinefiles", "Machine files", "Machine files"],
    ["hoops", "Hoops", "Hoops"], ["threads", "Threads", "Threads"], ["abortreasons", "Abort reasons", "Abort reasons"]],
  Inventory: [["inventory", "Blanks", "Blanks"], ["blankorder", "Blanks to order", "Blanks to order"], ["transfers", "Transfers", "Transfers"]],
  Finance: [["expenses", "Expenses", "Expenses"], ["money", "Accounts & money", "Accounts & money"], ["reconcile", "Reconcile", "Reconcile"],
    ["accountviewer", "Account viewer", "Account viewer"], ["shoprate", "Shop rate", "Shop rate"]],
  Reports: [["audit", "Audit log", "Audit log"], ["revenue", "Revenue report", "Revenue report"], ["salestax", "Sales tax report", "Sales tax report"],
    ["cogs", "Inventory & COGS", "Inventory & COGS"], ["runreport", "Run times", "Run times"], ["books", "Periods & export", "Periods & export"]],
  Settings: [["settings", "Global settings", "Global settings"], ["getstarted", "Setup questions", "Setup questions"], ["vendors", "Vendor integrations", "Vendor integrations"], ["comms", "Communications", "Communications"],
    ["orphans", "Orphaned images", "Orphaned images"], ["users", "Users", "Users"], ["security", "Two-step sign-in", "Two-step sign-in"], ["password", "Change password", "Change password"]],
};


// Run order and Machine files look for the optional send-agent: on this computer (http://127.0.0.1:8787/ping,
// which the browser reports as a CORS / ERR_FAILED error when no agent is running) and through the relay
// (/api/agent?op=status, 503 "isn't set up" when AGENT_TOKEN isn't set). With no agent installed these two are
// the expected answers, not faults of the page; nothing else is let through.
const AGENT_PAGES = new Set(["runorder", "machinefiles"]);
const agentNoise = (e) => /127\.0\.0\.1:8787\/ping/.test(e.text + " " + e.url) || (/status of 503/.test(e.text) && /\/api\/agent\?op=status/.test(e.url));

function collectErrors(page) {
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push({ text: m.text(), url: (m.location() || {}).url || "" }); });
  page.on("pageerror", (e) => errors.push({ text: "uncaught: " + e.message, url: "" }));
  return errors;
}

// Tabs forward until `target` has the focus; fails if it isn't reached within `max` presses.
async function tabTo(page, target, max = 40) {
  for (let i = 0; i < max; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return i;
    await page.keyboard.press("Tab");
  }
  await expect(target, "reached with Tab").toBeFocused({ timeout: 1 });
}

test.beforeAll(async ({ }, testInfo) => {
  // Shop setup, Designs and Graphics open a shop's page, so there must be one (and the known bug needs one).
  const ctx = await apiContext("owner", testInfo.workerIndex);
  const { orgs } = await callApi(ctx, "listOrgs");
  if (!orgs.length) await makeShop((a, b, o) => callApi(ctx, a, b, o), { prefix: "a11y" });
  await ctx.dispose();
});

test("a fresh admin page offers a keyboard shortcut past the menu", async ({ page }) => {
  await openAdmin(page, "home");
  const skip = page.getByRole("link", { name: "Skip to content" });
  await tabTo(page, skip, 5);
  await expect(skip).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#app")).toBeFocused();
  expect(new URL(page.url()).hash).toBe("#home");
});

test("from the top of the page, Tab reaches the admin menu, with a visible focus ring", async ({ page }) => {
  await openAdmin(page, "home");
  await page.locator("body").focus();
  await page.evaluate(() => { document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0); });
  const home = page.getByRole("navigation", { name: "Admin" }).getByRole("button", { name: "Home", exact: true }).first();
  const presses = await tabTo(page, home, 15);
  expect(presses).toBeGreaterThan(0);
  const ring = await home.evaluate((el) => { const s = getComputedStyle(el); return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== "none"; });
  expect(ring, "the focused menu button shows a focus ring").toBe(true);
});

// Catalog → Shop setup goes to #setup, which opens the shop last worked on (else the first) at #setup/<shop>, and the
// wizard moves that to #wizard/<shop> (public/admin.js adminRoute, renderShopWizard). beforeAll makes sure a shop
// exists, so it always ends there. Checking for #setup only passed when the check caught the address before the
// wizard moved it, and failed when the page was quicker (seen in a full parallel run).
const SHOP_SETUP_LANDS = /#wizard\/[^/]+$/;
const PAGES = [...TOP.map(([h, l, t]) => ({ hash: h, menu: null, label: l, title: t })),
  ...Object.entries(GROUPS).flatMap(([menu, items]) => items.map(([h, l, t]) => ({ hash: h, menu, label: l, title: t })))];

for (const p of PAGES) {
  test(`${p.menu ? p.menu + " → " : ""}${p.label}: reached by keyboard, draws its page, no console errors`, async ({ page, csp }) => {
    const errors = collectErrors(page);
    // Start somewhere else, so arriving is a change of page.
    const start = p.hash === "home" ? "users" : "home";
    await openAdmin(page, start);
    const nav = page.getByRole("navigation", { name: "Admin" });
    const startTitle = await page.title();
    await nav.getByRole("button", { name: "Home", exact: true }).first().focus();

    if (p.menu) {
      const menuBtn = nav.getByRole("button", { name: p.menu + " ▾" });
      await tabTo(page, menuBtn);
      await page.keyboard.press("Enter");
      const item = nav.locator(".admin-nav-row .admin-nav-group.open .admin-nav-menu").getByRole("button", { name: p.label, exact: true });
      await expect(item).toBeVisible();
      await tabTo(page, item);
    } else {
      await tabTo(page, nav.locator(".admin-nav-row").getByRole("button", { name: p.label, exact: true }));
    }
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(p.hash === "setup" ? SHOP_SETUP_LANDS : new RegExp("#" + p.hash + "(/|$)"));
    // The page drew itself: its own title, not the one before.
    await expect(page).not.toHaveTitle(startTitle, { timeout: 5000 });
    await expect(page).toHaveTitle(new RegExp("— (?:[^—]* )?" + p.title.replace(/[()&]/g, (c) => "\\" + c), "i"));
    await waitIdle(page, 600);
    // The menu closed behind it, and the page is still keyboard-reachable from the menu.
    await expect(nav.locator(".admin-nav-group.open")).toHaveCount(0);

    // Every field the page shows has a name a screen reader can say (a label, aria-label, or title).
    const unnamed = await page.evaluate((src) => new Function("root", "return (" + src + ")(root)")(document.getElementById("app")), UNNAMED_FIELDS.toString());
    expect(unnamed, "fields without a name").toEqual([]);

    const bad = errors.filter((e) => !(AGENT_PAGES.has(p.hash) && agentNoise(e)));
    expect(bad.map((e) => e.text + (e.url ? " @ " + e.url : "")), "console errors").toEqual([]);
    expect(csp, "what the Content-Security-Policy refused").toEqual([]);
  });
}

// On a phone (375px) the finance and report lists are one card per row (table.stack-mobile, each cell labelled by
// its column, so nothing scrolls sideways); every field in a table row has a name; message holders are announced;
// and the buttons are big enough for a thumb (40px). Accounts & money gets an account and a transfer first, so its
// tables have rows. Printable documents and the Orders table (its own phone cards) are not lists of this kind.
const PHONE_PAGES = ["money", "reconcile", "accountviewer", "shoprate", "expenses", "revenue", "salestax", "runreport", "audit",
  "vendors", "machinefiles", "books", "comms", "blankorder", "home", "packages", "cogs"];
// What the page shows a screen reader as a field's name: its <label>, aria-label / aria-labelledby, a title, or — for a
// search box only — its placeholder ("Search name, vendor…", which the specs find it by).
const UNNAMED_FIELDS = (root) => [...root.querySelectorAll("input, select, textarea")].filter((f) =>
  f.type !== "hidden" && f.offsetParent !== null && !(f.labels && f.labels.length) && !(f.getAttribute("aria-label") || "").trim() &&
  !f.getAttribute("aria-labelledby") && !(f.getAttribute("title") || "").trim() && !(f.type === "search" && (f.placeholder || "").trim()))
  .map((f) => f.outerHTML.slice(0, 120));

test.describe("on a phone", () => {
  test.beforeAll(async ({ }, testInfo) => {
    const ctx = await apiContext("owner", testInfo.workerIndex);
    const { accounts } = await callApi(ctx, "listAccounts");
    if (accounts.length < 2) await callApi(ctx, "saveAccount", { account: { name: "A11y savings", type: "checking", openingDate: "2026-01-01", openingBalance: 10, active: true } });
    // A shop with one very long word for a name: no page's list of shops may push the page sideways.
    await makeShop((method, payload) => callApi(ctx, method, payload), { prefix: "a11ylong", name: "Club" + "abcdefghij".repeat(6).slice(0, 56) });
    await ctx.dispose();
  });

  for (const hash of PHONE_PAGES) {
    test(`#${hash}: lists are cards, fields have names, errors are alerts, buttons are 40px`, async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await openAdmin(page, hash);
      await waitIdle(page, 600);
      const r = await page.evaluate((src) => {
        const unnamed = new Function("root", "return (" + src + ")(root)");
        const app = document.getElementById("app");
        const tables = [...app.querySelectorAll("table")].filter((t) => t.offsetParent !== null && !t.closest(".orders-table, .tax-packet, .label-sheet, [data-print]") && !t.classList.contains("orders-table"));
        const notStacked = tables.filter((t) => !t.classList.contains("stack-mobile") && t.scrollWidth > app.clientWidth + 2).map((t) => t.outerHTML.slice(0, 140));
        const unlabelled = tables.filter((t) => t.classList.contains("stack-mobile")).flatMap((t) => {
          const heads = [...t.querySelectorAll("thead th")].map((th) => th.textContent.trim());
          return [...t.querySelectorAll("tbody tr")].filter((tr) => ![...tr.children].some((c) => c.colSpan > 1))
            .flatMap((tr) => [...tr.children].filter((c, i) => heads[i] && c.tagName === "TD" && !c.hasAttribute("data-label")).map((c) => c.outerHTML.slice(0, 100)));
        });
        const fieldsInRows = unnamed(app);
        const errHolders = [...app.querySelectorAll('[id$="Err"]:not(input):not(select):not(textarea)')].filter((e) => e.getAttribute("role") !== "alert" && !e.getAttribute("aria-live")).map((e) => e.id);
        const small = [...app.querySelectorAll(".admin-btn, .admin-btn-sm, .admin-btn-danger")].filter((b) => b.offsetParent !== null && b.getBoundingClientRect().height < 39.5).map((b) => b.outerHTML.slice(0, 100));
        // What sticks out past the screen's right edge (the innermost such elements), if the page scrolls sideways.
        const sideways = document.scrollingElement.scrollWidth > window.innerWidth + 2
          ? [...document.body.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 2 && ![...e.children].some((c) => c.getBoundingClientRect().right > window.innerWidth + 2))
            .filter((e) => !e.closest("[style*='overflow-x:auto'], [style*='overflow:auto'], .admin-table-wrap, .sr-scroll")).slice(0, 5).map((e) => e.outerHTML.slice(0, 140))
          : [];
        if (document.scrollingElement.scrollWidth > window.innerWidth + 2 && !sideways.length) sideways.push("the page is " + document.scrollingElement.scrollWidth + "px wide");
        return { notStacked, unlabelled, fieldsInRows, errHolders, small, sideways };
      }, UNNAMED_FIELDS.toString());
      expect(r.notStacked, "tables wider than the phone that aren't stack-mobile").toEqual([]);
      expect(r.unlabelled, "card cells without their column's label").toEqual([]);
      expect(r.fieldsInRows, "fields without a name").toEqual([]);
      expect(r.errHolders, "error holders that aren't announced").toEqual([]);
      expect(r.small, "buttons under 40px tall on a phone").toEqual([]);
      expect(r.sideways, "what makes the page scroll sideways").toEqual([]);
    });
  }
});

test("a shop's page: no console errors, and the cart works from the keyboard", async ({ page, api, csp }) => {
  const errors = collectErrors(page);
  const shop = await makeShop(api, { prefix: "a11yshop", products: [{ name: "Sample Tee", price: 20 }, { name: "Sample Cap", price: 15, type: "cap", idPrefix: "cap" }] });
  await page.goto(shopUrl(shop.subdomain) + "/");
  await expect(page.getByRole("heading", { level: 1, name: shop.name })).toBeVisible();

  // Tab to the first product's Add to cart and press Enter.
  const add = page.getByRole("region", { name: "Shirts" }).getByRole("button", { name: "Add to cart" });
  await page.locator("body").focus();
  await tabTo(page, add, 30);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 2, name: "Your order (1 item)" })).toBeVisible();
  await expect(page.getByRole("status").last()).toContainText("Added Sample Tee to cart.");

  // One more, then one fewer, with Space and Enter.
  const more = page.getByRole("button", { name: "One more Sample Tee" });
  await more.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("heading", { level: 2, name: "Your order (2 items)" })).toBeVisible();
  await expect(page.locator("main")).toContainText(/Total\s*\$40\.00/);
  await page.getByRole("button", { name: "One fewer Sample Tee" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 2, name: "Your order (1 item)" })).toBeVisible();

  // Delivery with the arrow keys (a radio group).
  await page.getByRole("radio", { name: /^Local pickup/ }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("radio", { name: /^Local delivery/ })).toBeChecked();
  await expect(page.locator("main")).toContainText(/Total\s*\$25\.00/);

  // Remove it: the cart is empty again.
  await page.getByRole("button", { name: "Remove Sample Tee" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toContainText("Nothing added yet.");
  await expect(page.getByRole("button", { name: "Place order" })).toBeDisabled();
  await waitIdle(page);
  expect(errors.map((e) => e.text + (e.url ? " @ " + e.url : "")), "console errors").toEqual([]);
  expect(csp, "what the Content-Security-Policy refused").toEqual([]);
});
