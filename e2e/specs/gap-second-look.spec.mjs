// Screens where two things meet: an answer that comes after a newer one was asked for, a refusal that means the page is
// out of date, narrow phones, and an email's <style> block with the parts only Outlook reads.
import { test, expect, openAdmin, waitIdle, orderMenuItem } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";

const wait = (ms) => new Promise(go => setTimeout(go, ms));
const asked = (r) => { try { return JSON.parse(r.request().postData() || "{}"); } catch { return {}; } };

test("the answer to an earlier question never replaces the newer one's", async ({ page }) => {
  await openAdmin(page, "blankorder"); await waitIdle(page);
  await page.route("**/api/orders", async (r) => { const b = asked(r); if (b.action !== "getBlanksToOrder") return r.continue();
    const res = await r.fetch(); if (b.includeUnpaid) await wait(900);
    await r.fulfill({ response: res, json: { ...await res.json(), vendors: [{ vendor: b.includeUnpaid ? "With unpaid" : "Paid only" }] } }); });
  await page.locator("#btoUnpaid").check(); await page.locator("#btoUnpaid").uncheck();
  await expect(page.locator("#btoStartVendor option").last()).toHaveText("Paid only"); await page.waitForTimeout(1300);
  await expect(page.locator("#btoStartVendor option").last()).toHaveText("Paid only");
  await page.unroute("**/api/orders");

  // Reports and money pages: the first of two changes is answered last.
  const change = (id, v) => page.evaluate(([id, v]) => { const e = document.getElementById(id); if (e.tagName === "SELECT" && ![...e.options].some(o => o.value === v)) e.add(new Option(v, v)); e.value = v; e.dispatchEvent(new Event("change", { bubbles: true })); }, [id, v]);
  for (const [hash, action, id, first, then] of [["expenses", "listExpenses", "expYear", "2024", "2025"], ["money", "listMoney", "mnYear", "2024", "2025"], ["reconcile", "getReconciliation", "rcMonth", "2025-03", "2025-04"]]) {
    await page.evaluate(h => { location.hash = h; }, hash); await page.locator("#" + id).waitFor(); await waitIdle(page);
    const order = []; let n = 0;
    const slow = async (r) => { const b = asked(r); if (b.action !== action) return r.continue(); const k = ++n; const res = await r.fetch(); if (k === 1) await wait(1000); order.push(k); await r.fulfill({ response: res }); };
    await page.route("**/api/orders", slow);
    await change(id, first); await expect.poll(() => n).toBeGreaterThan(0); await change(id, then); await expect.poll(() => order.length, { message: hash }).toBeGreaterThan(1);
    const newest = await page.locator("#app").innerText(); await expect.poll(() => order.includes(1)).toBe(true); await page.waitForTimeout(150);
    expect(await page.locator("#app").innerText(), hash).toBe(newest);
    expect(await page.locator("#" + id).inputValue(), hash).toBe(then);
    await page.unroute("**/api/orders", slow);
  }
});

test("Users: the roles list that comes late doesn't take the place of the Users tab", async ({ page }) => {
  await openAdmin(page, "users"); await waitIdle(page); let first = true, came = false;
  await page.route("**/api/admin-users", async (r) => { if (asked(r).action === "listRoles" && first) { first = false; await wait(900); await r.continue(); came = true; } else await r.continue(); });
  await page.getByRole("tab", { name: "Roles" }).click(); await page.getByRole("tab", { name: "Users" }).click();
  await expect.poll(() => came).toBe(true); await page.waitForTimeout(300);
  await expect(page.getByRole("tab", { name: "Users" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#adminPanel")).not.toContainText("Loading"); await expect(page.locator("#adminPanel")).toContainText("@");
});

test("Settings: the owner sees what setup still needs", async ({ page }) => {
  await openAdmin(page, "settings"); await waitIdle(page);
  await expect(page.locator("#gSetupStatus")).toBeVisible();
});

test("Unpaid POs: the PO on screen is what's accepted, and a refusal brings the list up to date", async ({ page }) => {
  await openAdmin(page, "hoops"); let po = "PO-1", sent = null;
  await page.route("**/api/orders", async (r) => { const b = asked(r);
    if (b.action === "getUnpaidPoReport") return r.fulfill({ json: { status: "ok", asOf: "2026-12-24", rows: [{ orderId: "N1", orgId: "club", orgName: "Club", customerName: "Al", poNumber: po, poStatus: "PO to check", group: "tocheck", owedCents: 100, totalCents: 100, receivedCents: 0 }], groups: [], totals: {} } });
    if (b.action === "acceptOrderPo") { sent = b; po = "PO-2"; return r.fulfill({ status: 409, json: { status: "error", message: "The customer sent another PO since." } }); }
    return r.continue(); });
  await page.evaluate(() => { location.hash = "unpaidpos"; }); await expect(page.locator("#app")).toContainText("PO-1");
  await page.locator("[data-ar-accept]").first().click(); await page.getByRole("button", { name: "Accept PO", exact: true }).last().click();
  await expect.poll(() => sent && sent.seenPo).toBe("PO-1");
  await expect(page.locator("#app")).toContainText("PO-2");
});

test("narrow phones: Communications fits, and a refund's amount can be read", async ({ page, api, as }) => {
  for (const w of [320, 360]) {
    await page.setViewportSize({ width: w, height: 740 }); await openAdmin(page, "comms"); await waitIdle(page);
    const past = await page.evaluate(() => [...document.querySelectorAll("#app *")].filter(e => e.checkVisibility() && e.getBoundingClientRect().right > innerWidth + 1).slice(0, 4).map(e => e.tagName + "." + e.className));
    expect(past, w + " px").toEqual([]);
  }
  const shop = await makeShop(api, { prefix: "sec", products: [{ name: "Jacket", price: 1234.5 }] });
  await placeOrder(await as(null), shop, { items: [{ name: "Jacket", qty: 1 }] });
  await page.setViewportSize({ width: 375, height: 740 }); await openAdmin(page, "orders/" + shop.orgId); await waitIdle(page);
  await (await orderMenuItem(page, page, /^Edit items/)).click();
  const box = page.locator(".admin-pass-box", { has: page.locator("#editOrderRows") });
  await box.locator('[data-edit-action="remove"]').first().click();
  const fits = await box.locator('[data-field="_refundAmount"]').evaluate(e => { const c = getComputedStyle(e), g = document.createElement("canvas").getContext("2d"); g.font = c.font; return e.clientWidth - parseFloat(c.paddingLeft) - parseFloat(c.paddingRight) - g.measureText("1,234.50").width; });
  expect(fits).toBeGreaterThanOrEqual(0);
});

test("an email's <style> block: Outlook's own parts stay, and the strongest rule wins", async ({ page }) => {
  await openAdmin(page, "hoops");
  await page.evaluate(async () => { await ensureCampaignsPage_(); location.hash = "#campaigns/new"; _currentAdminHash = "campaigns/new"; await renderCampaigns(document.getElementById("app"), "new"); });
  await page.locator('.cmp-steps [data-step="design"]').click(); await page.locator('.cmp-seg [data-view="html"]').click();
  const use = async (html) => { await page.locator("#cmpHtml").fill(html); await page.locator("#cmpUseHtml").click(); const b = page.getByRole("dialog").getByRole("button", { name: "Use this HTML" }); await b.waitFor({ timeout: 1500 }).then(() => b.click(), () => {}); await page.waitForTimeout(200); return page.locator("#cmpHtml").inputValue(); };
  let out = await use('<style>.a{color:red}</style><!--[if mso]><table width="600"><tr><td><![endif]--><div class="a">Hi</div><!--[if mso]></td></tr></table><![endif]-->');
  expect(out).toContain('<!--[if mso]><table width="600"><tr><td><![endif]-->'); expect(out).toMatch(/<div[^>]*style="color: ?red/);
  out = await use("<html><head><style>.a{color:red}</style></head><body><![if !mso]><div class=\"a\">Not Outlook</div><![endif]><p>after</p></body></html>");
  const goes = await page.evaluate((html) => window.OddCampaignRender.render({ theme: "plain", design: { html }, vars: {}, footerHtml: "" }).html, out);
  expect(goes).toContain("Not Outlook"); expect(goes).toContain("after");
  out = await use('<style>.a{color:blue!important} @media screen{.a{margin:3px}}</style><p class="a" style="color:red!important">x</p>');
  const look = await page.evaluate((h) => { const d = document.createElement("div"); d.innerHTML = h; document.body.append(d); const c = getComputedStyle(d.querySelector("p")); const x = [c.color, c.marginTop]; d.remove(); return x; }, out);
  expect(look).toEqual(["rgb(255, 0, 0)", "3px"]);
  // Far too many rules: said right away, instead of a page that stands still.
  const big = "<style>" + Array.from({ length: 4000 }, (_, i) => `td{color:#${100000 + i}}`).join("") + "</style><table>" + "<tr><td>x</td></tr>".repeat(1500) + "</table>", t = Date.now();
  await page.locator("#cmpHtml").fill(big); await page.locator("#cmpUseHtml").click();
  await expect(page.getByText(/too many rules to put on its tags/)).toBeVisible(); expect(Date.now() - t).toBeLessThan(15000);
});
