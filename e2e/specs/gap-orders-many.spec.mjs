// A shop with more orders than its list draws (300). The page loads in full only those it draws; the others come as
// summaries, so the counts, totals and search cover every order, and the rest are asked for when they're drawn or
// exported. Runs on its own (playwright.config.mjs ALONE): it adds 320 orders to the install.
import { test, expect, openAdmin } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

const MANY = 320;

test("320 orders: totals and search cover them all, Show more and the export load the rest", async ({ page, api }) => {
  test.setTimeout(180000);
  const shop = await makeShop(api, { prefix: "many", products: [{ name: "Sample Tee", price: 20 }] });
  const day = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const no = (i) => "MANY-" + String(i).padStart(4, "0");
  const orders = Array.from({ length: MANY }, (_, i) => ({ order: no(i), row: i + 2, lines: [{ order: no(i), date: day, customer: i === 7 ? "Zelda Example" : "Casey Customer",
    email: "casey@example.test", item: "Sample Tee", qty: "1", price: "20", size: "", paid: "yes" }] }));
  // One request imports one or a few orders (the Free plan's query limit) and says how many it left: four lots side by side.
  await Promise.all([0, 1, 2, 3].map(async (lot) => {
    let left = orders.filter((_, i) => i % 4 === lot);
    while (left.length) {
      const r = await api("importOrders", { org: shop.orgId, rows: left.slice(0, 20) });
      const done = new Set(r.results.filter(x => x.orderId).map(x => x.orderNo));
      expect(done.size, JSON.stringify(r.results[0])).toBeGreaterThan(0);
      left = left.filter(x => !done.has(x.order));
    }
  }));

  const sent = [];
  page.on("request", (q) => { if (q.url().endsWith("/api/orders") && q.method() === "POST") sent.push(q.postDataJSON()); });
  const filled = () => sent.filter(b => b.action === "getOrdersByIds");
  const answer = page.waitForResponse(r => r.url().endsWith("/api/orders") && r.request().postDataJSON().action === "getOrders");
  await openAdmin(page, "orders/" + shop.orgId);
  const body = await (await answer).json();
  expect(body.orders.length).toBe(300);
  expect(body.rest.rows.length).toBe(MANY - 300);

  const bar = page.locator("#ordSummaryBar"), rows = page.locator("#adminPanel tbody tr[data-order]"), note = page.locator(".orders-cap-note");
  await expect(bar).toContainText("320 orders");
  await expect(bar).toContainText("$6,400.00 active total");
  await expect(rows).toHaveCount(300);
  await expect(note).toContainText("Showing the 300 most recent of 320 matching orders");
  expect(filled()).toHaveLength(0);

  // The export has every order, the 20 not loaded yet too.
  await page.getByRole("button", { name: "Copy as spreadsheet text" }).click();
  await expect.poll(async () => (await page.locator("#exportBox").inputValue()).trim().split("\n").length).toBe(MANY + 1);
  expect(filled().map(b => b.orderIds.length)).toEqual([MANY - 300]);

  // Loaded afresh: a search finds an order wherever it is in the list, and Show more draws the rest.
  await page.reload();
  await expect(rows).toHaveCount(300);
  await page.getByRole("searchbox", { name: "Search" }).fill("zelda");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Zelda Example");
  await expect(page.locator("#ordQCount")).toHaveText("1 of 320 shown");
  await page.getByRole("searchbox", { name: "Search" }).fill("");
  await expect(rows).toHaveCount(300);
  await note.getByRole("button", { name: /^Show \d+ more$/ }).click();
  await expect(rows).toHaveCount(MANY);
  await expect(note).toHaveCount(0);
  await expect(bar).toContainText("320 orders");
});
