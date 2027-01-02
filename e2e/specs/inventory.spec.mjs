// Inventory: blanks (new, stock, receive an order, write off, count, history, reorder point → Blanks to order),
// transfer sheets (new, receive, count), and a shop product's finished (ready-to-ship) stock.
// Everything is made with unique names, and each check looks only at this file's own rows: other specs share
// the install and its inventory.
import { test, expect, openAdmin, toast, uniq, waitIdle } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";

test.describe.configure({ mode: "serial" });

const BLANK = uniq("Sample Tee Blank");
const TRANSFER = uniq("Example Club Crest Transfer");

// The blank's row in the Blanks list (its name is unique to this run).
const blankRow = (page) => page.getByRole("row", { name: new RegExp(BLANK) });
// A size's row in the New/Edit blank window (the sizes are listed in size order, not as typed).
const sizeRow = (dlg, size) => dlg.locator(`tr:has([data-sf=size][value="${size}"])`);
// The Blanks list narrowed to this file's blank by its search box.
async function openBlanks(page) {
  await openAdmin(page, "inventory");
  await page.getByRole("searchbox", { name: /Search name, vendor/ }).fill(BLANK);
  await expect(blankRow(page)).toBeVisible();
}

test("a new blank is created with a color, sizes, vendor price and opening stock", async ({ page }) => {
  await openAdmin(page, "inventory");
  await page.getByRole("button", { name: "+ New blank" }).click();
  const dlg = page.getByRole("dialog", { name: "New blank" });
  await dlg.locator("#blkName").fill(BLANK);
  await dlg.getByLabel("Brand").fill("Test Blank Co");
  await dlg.getByRole("textbox", { name: "Color" }).fill("Navy");
  // Two sizes: M with 3 in stock, L with none.
  await dlg.locator("[data-size-add]").click();
  await dlg.locator("[data-size-add]").click();
  const sizes = dlg.locator("[data-sf=size]"), prices = dlg.locator("[data-sf=vendorPrice]"), qty = dlg.locator("[data-sf=quantity]");
  await sizes.nth(0).fill("M"); await prices.nth(0).fill("4.50"); await qty.nth(0).fill("3");
  await sizes.nth(1).fill("L"); await prices.nth(1).fill("4.50");
  await dlg.getByRole("button", { name: "Create blank" }).click();
  await expect(dlg).toHaveCount(0);
  await page.getByRole("searchbox", { name: /Search name, vendor/ }).fill(BLANK);
  const row = blankRow(page);
  await expect(row).toContainText("Navy");
  await expect(row).toContainText("M: 3 · $4.50");
  await expect(row).toContainText("L: 0 · $4.50");
  await expect(row).toContainText("3 units · $13.50 value");
});

test("editing a blank's stock records an adjustment in its history", async ({ page }) => {
  await openBlanks(page);
  await blankRow(page).getByRole("button", { name: "Edit" }).click();
  const dlg = page.getByRole("dialog", { name: "Edit blank" });
  await sizeRow(dlg, "M").locator("[data-sf=quantity]").fill("5");
  await dlg.getByRole("button", { name: "Save changes" }).click();
  await expect(dlg).toHaveCount(0);
  await expect(blankRow(page)).toContainText("M: 5");
  await blankRow(page).getByRole("button", { name: "History" }).click();
  const hist = page.getByRole("dialog", { name: "Stock history — " + BLANK });
  await expect(hist.getByRole("row", { name: /Navy · M Adjusted \+3 .*Initial stock/ })).toBeVisible();
  await expect(hist.getByRole("row", { name: /Navy · M Adjusted \+2/ })).toBeVisible();
  await hist.getByRole("button", { name: "Close" }).click();
});

test("Receive order adds a vendor order to stock at its landed cost", async ({ page }) => {
  await openBlanks(page);
  await page.getByRole("button", { name: "Receive order" }).click();
  const dlg = page.getByRole("dialog", { name: "Receive a blank order" });
  await dlg.getByRole("combobox", { name: "Blank" }).selectOption({ label: BLANK });
  const mLine = dlg.locator("tr:has(.rcc-qty[data-size='M'])");
  await mLine.locator(".rcc-qty").fill("4");
  await mLine.locator(".rcc-cost").fill("20");
  await dlg.getByRole("textbox", { name: "Invoice / order #" }).fill("INV-E2E-1");
  await dlg.getByRole("button", { name: "Record order" }).click();
  await expect(toast(page)).toContainText("Order recorded — $20.00.");
  await expect(dlg).toHaveCount(0);
  // 5 at $4.50 + 4 at $5.00 = $42.50 for 9: an average cost of $4.72 each.
  await expect(blankRow(page)).toContainText("M: 9 · $4.50 (avg $4.72)");
  await expect(blankRow(page)).toContainText("9 units");
  await blankRow(page).getByRole("button", { name: "History" }).click();
  const hist = page.getByRole("dialog", { name: "Stock history — " + BLANK });
  await expect(hist.getByRole("row", { name: /Navy · M Received \+4 \$5\.00/ })).toBeVisible();
  await hist.getByRole("button", { name: "Close" }).click();
});

test("writing off a damaged blank takes it out of stock", async ({ page }) => {
  await openBlanks(page);
  await blankRow(page).getByRole("button", { name: "More for " + BLANK }).click();
  await page.getByRole("menuitem", { name: "Write off…" }).click();
  const dlg = page.getByRole("dialog", { name: "Write off stock — " + BLANK });
  await expect(dlg.locator("#woSize")).toContainText("Navy — M — on hand 9");
  await dlg.locator("#woQty").fill("1");
  await dlg.getByRole("button", { name: "Write off" }).click();
  await expect(toast(page)).toContainText("Written off.");
  await expect(blankRow(page)).toContainText("M: 8");
});

test("Count stock settles a difference with a correction", async ({ page }) => {
  await openBlanks(page);
  await page.getByRole("button", { name: "Count stock…" }).click();
  const dlg = page.getByRole("dialog", { name: "Count stock — blanks" });
  await dlg.getByRole("searchbox", { name: "Search" }).fill(BLANK);
  const row = dlg.getByRole("row", { name: /^Navy · M 8/ });
  await expect(row).toBeVisible();
  await row.getByRole("spinbutton", { name: "Counted" }).fill("6");
  await expect(row).toContainText("−2");
  await row.getByRole("button", { name: "Correct count" }).click();
  const ask = page.getByRole("dialog", { name: /Record a correction of −2/ });
  await ask.locator("#cmOk").click();
  await expect(toast(page)).toContainText("1 count corrected.");
  await expect(dlg.getByRole("row", { name: /^Navy · M 6 6 0/ })).toBeVisible();
  await dlg.getByRole("button", { name: "Close" }).last().click();
  await expect(blankRow(page)).toContainText("M: 6");
});

test("Blanks and Count stock open on what was in stock in the year, and list the rest when asked, with the keyboard alone", async ({ page }) => {
  await openBlanks(page);
  // L never had any. Editing the blank from a list without L still has it, and saving keeps it.
  const only = page.getByRole("checkbox", { name: /^Only items in stock at some point in 20\d\d$/ });
  await expect(only).toBeChecked();
  await expect(blankRow(page)).toContainText("M: 6");
  await expect(blankRow(page)).not.toContainText("L: 0");
  await expect(page.getByRole("status").filter({ hasText: "This isn't everything" })).toBeVisible();
  await only.focus();
  await page.keyboard.press("Space");
  await expect(blankRow(page)).toContainText("L: 0");
  await page.keyboard.press("Space");
  await expect(blankRow(page)).not.toContainText("L: 0");
  await expect(only).toBeFocused();
  await blankRow(page).getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: /Edit blank/ });
  await expect(sizeRow(edit, "L")).toBeVisible();
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(edit).toHaveCount(0);
  await expect(blankRow(page)).toContainText("L: 0");   // just changed: listed whole
  // The count window opens on what was in stock at some point in the year: L never was. A count typed is there before,
  // during and after the list changes, and nothing is recorded.
  await page.getByRole("button", { name: "Count stock…" }).click();
  const dlg = page.getByRole("dialog", { name: "Count stock — blanks" });
  await dlg.getByRole("searchbox", { name: "Search" }).fill(BLANK);
  const m = dlg.getByRole("row", { name: /^Navy · M 6/ }), l = dlg.getByRole("row", { name: /^Navy · L 0/ });
  const only2 = dlg.getByRole("checkbox", { name: /^Only items in stock at some point in 20\d\d$/ });
  await expect(only2).toBeChecked();
  await expect(m).toBeVisible();
  await expect(l).toHaveCount(0);
  await expect(dlg.getByRole("status").filter({ hasText: "This isn't every size" })).toBeVisible();
  await m.getByRole("spinbutton", { name: "Counted" }).fill("0");
  // The other year in the list, and back: picked in the box beside it.
  const year = dlg.getByRole("combobox", { name: "Year" }), first = await year.inputValue();
  for (const i of [0, 1]) { await year.selectOption({ index: i }); await expect(dlg.getByRole("status").filter({ hasText: `in ${await year.inputValue()} is listed` })).toBeVisible(); }
  await year.selectOption(first);
  await expect(m.getByRole("spinbutton", { name: "Counted" })).toHaveValue("0");
  // A search for the size that isn't listed offers the rest.
  await dlg.getByRole("searchbox", { name: "Search" }).fill("navy l " + BLANK);
  await dlg.getByRole("button", { name: "Search all sizes" }).click();
  await expect(l).toBeVisible();
  await only2.focus();
  await page.keyboard.press("Space");
  await expect(l).toHaveCount(0);
  await dlg.getByRole("searchbox", { name: "Search" }).fill(BLANK);
  const show = dlg.getByRole("button", { name: "Show all sizes" });
  await show.focus();
  await page.keyboard.press("Enter");
  await expect(l).toBeVisible();
  await expect(m.getByRole("spinbutton", { name: "Counted" })).toHaveValue("0");
  await expect(only2).toBeFocused();
  await m.getByRole("spinbutton", { name: "Counted" }).fill("6");
  await dlg.getByRole("button", { name: "Close" }).last().click();
  await page.getByRole("dialog", { name: /Discard/ }).getByRole("button", { name: /Discard/ }).click();
  await expect(dlg).toHaveCount(0);
  await expect(blankRow(page)).toContainText("M: 6");
  await page.getByRole("button", { name: "Show all blanks" }).click();
  await expect(blankRow(page)).toContainText("L: 0");
});

test("a count typed again while the first is still being saved is kept, key by key, and saved next", async ({ page }) => {
  await openBlanks(page);
  await page.getByRole("button", { name: "Count stock…" }).click();
  const dlg = page.getByRole("dialog", { name: "Count stock — blanks" });
  await dlg.getByRole("searchbox", { name: "Search" }).fill(BLANK);
  const row = dlg.getByRole("row", { name: /^Navy · M / }), box = row.getByRole("spinbutton", { name: "Counted" });
  // Each correction is recorded at once, and its answer held until go().
  const held = [];
  await page.route("**/api/orders", async (route) => {
    if (!/"countBlankStock"/.test(route.request().postData() || "")) return route.fallback();
    const response = await route.fetch();
    await new Promise((go) => held.push(go));
    await route.fulfill({ response });
  });
  const correct = async () => { await row.getByRole("button", { name: "Correct count" }).click(); await page.getByRole("dialog", { name: /Record a correction/ }).locator("#cmOk").click(); };
  await box.fill("4");
  await correct();
  await expect(row).toContainText("Saving 4…");
  await expect.poll(() => held.length).toBe(1);
  // 12, typed one key at a time with the answer coming in between: the second key lands after the first.
  await box.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("1");
  await expect(row).toContainText("The 1 typed after that isn't saved yet.");
  held[0]();
  await expect(row).toContainText("4 was saved.");
  await expect(box).toBeFocused();
  await page.keyboard.press("2");
  await expect(box).toHaveValue("12");
  await expect(row).toContainText("The 12 typed after that isn't saved yet.");
  await expect(row).toContainText("+8");
  // The next one: emptied while it is saved, so the list comes back to an empty box. The window doesn't close on it either.
  await correct();
  await expect.poll(() => held.length).toBe(2);
  await box.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Escape");
  await expect(dlg.getByRole("alert")).toContainText("Still saving");
  held[1]();
  await expect(dlg.getByRole("row", { name: /^Navy · M 12 / })).toBeVisible();
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("");
  await page.keyboard.type("6");
  await expect(row).toContainText("−6");
  await correct();
  await expect.poll(() => held.length).toBe(3);
  held[2]();
  await expect(dlg.getByRole("row", { name: /^Navy · M 6 6 0/ })).toBeVisible();
  await dlg.getByRole("button", { name: "Close" }).last().click();
  await expect(dlg).toHaveCount(0);
  await expect(blankRow(page)).toContainText("M: 6");
});

test("a reorder point below stock puts a restock on Blanks to order", async ({ page }) => {
  await openBlanks(page);
  await blankRow(page).getByRole("button", { name: "Edit" }).click();
  const dlg = page.getByRole("dialog", { name: "Edit blank" });
  // Keep at least 4 of size L, which has none.
  await sizeRow(dlg, "L").getByRole("spinbutton", { name: "Keep at least" }).fill("4");
  await dlg.getByRole("button", { name: "Save changes" }).click();
  await expect(dlg).toHaveCount(0);
  await openAdmin(page, "blankorder");
  await expect(page.getByRole("checkbox", { name: "Include restock (reorder points)" })).toBeChecked();
  // Its line: the restock that tops size L back up to 4 (an editable count).
  const line = page.locator("tr", { hasText: BLANK }).filter({ has: page.locator(".bto-restock") });
  await expect(line).toHaveCount(1);
  await expect(line.locator(".bto-rs-qty")).toHaveValue("4");
});

test("a transfer sheet is received into stock and counted", async ({ page }) => {
  await openAdmin(page, "transfers");
  await page.getByRole("button", { name: "+ New transfer" }).click();
  const nd = page.getByRole("dialog", { name: "New transfer" });
  await nd.getByLabel("Name").fill(TRANSFER);
  await nd.getByRole("button", { name: "Create" }).click();
  await expect(toast(page)).toContainText("Created.");
  const row = page.getByRole("row", { name: new RegExp("^" + TRANSFER) });
  await expect(row).toContainText(TRANSFER + " 0 $0.00");

  // One sheet: 10 transfers of it, the whole sheet, $25.
  await page.getByRole("button", { name: "Receive sheet" }).click();
  const rd = page.getByRole("dialog", { name: "Receive a transfer sheet" });
  await rd.locator("#trTotal").fill("25");
  await rd.locator(".trRow .trItem").first().selectOption({ label: TRANSFER });
  await rd.locator(".trRow .trCount").first().fill("10");
  await rd.locator(".trRow .trPct").first().fill("100");
  await rd.getByRole("button", { name: "Receive" }).click();
  await expect(toast(page)).toContainText("Sheet received.");
  await expect(row).toContainText(TRANSFER + " 10 $2.50");

  await page.getByRole("button", { name: "Count stock…" }).click();
  const cd = page.getByRole("dialog", { name: "Count stock — transfers" });
  await cd.getByRole("searchbox", { name: "Search" }).fill(TRANSFER);
  const crow = cd.getByRole("row", { name: new RegExp("^" + TRANSFER) });
  await crow.getByRole("spinbutton", { name: "Counted" }).fill("8");
  await crow.getByRole("button", { name: "Correct count" }).click();
  await page.getByRole("dialog", { name: /Record a correction of −2/ }).locator("#cmOk").click();
  await expect(toast(page)).toContainText("1 count corrected.");
  await cd.getByRole("button", { name: "Close" }).last().click();
  await expect(cd).toHaveCount(0);   // its table has a row by the same name
  await expect(row).toContainText(TRANSFER + " 8 $2.50");
});

// Saving an edited sheet is refused when the transfer's stock changed while the server was working it out (a line
// finished on Run order at that moment): nothing is saved, the window says so and stays open, and saving again works.
// The race itself can't be timed from a browser, so the first save's answer is the server's refusal, served here
// (test347 makes the real one); the second goes to the server.
test("an edited sheet refused because stock changed says so, and saving again saves it", async ({ page, api }) => {
  const name = uniq("Example Club Sleeve Transfer");
  const transferId = (await api("saveTransfer", { transfer: { name } })).id;
  await api("receiveTransferSheet", { rows: [{ transferId, count: 10, pctOfSheet: 100 }], total: 25, receivedAt: new Date().toLocaleDateString("en-CA"),
    vendor: "", vendorRef: "", paidPersonally: true });
  await openAdmin(page, "transfers");
  const row = page.getByRole("row", { name: new RegExp("^" + name) });
  await expect(row).toContainText(name + " 10 $2.50");
  await row.getByRole("button", { name: "History" }).click();
  await page.getByRole("dialog", { name: "History — " + name }).getByRole("button", { name: "Open sheet" }).click();
  const ed = page.getByRole("dialog", { name: "Edit transfer sheet" });
  await ed.locator(".trRow .trCount").first().fill("8");   // 8 on the sheet, not 10: $3.125 each
  await ed.getByRole("button", { name: "Preview changes" }).click();
  await expect(ed.getByRole("button", { name: "Save changes" })).toBeVisible();

  let refused = 0;
  await page.route("**/api/orders", async (route) => {
    const body = route.request().postDataJSON() || {};
    if (body.action === "editTransferSheet" && !body.preview && !refused++) {
      return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Stock changed while you were editing; try again." }) });
    }
    return route.continue();
  });
  await ed.getByRole("button", { name: "Save changes" }).click();
  await expect(ed).toContainText("Stock changed while you were editing; try again.");
  await expect(ed.getByRole("button", { name: "Save changes" })).toBeEnabled();
  expect((await api("getTransferMovements", { transferId })).movements.filter(m => m.kind === "purchase" && !m.voidedAt).map(m => m.qtyDelta)).toEqual([10]);

  await ed.getByRole("button", { name: "Save changes" }).click();
  await expect(toast(page)).toContainText("Sheet saved.");
  await expect(ed).toBeHidden();
  await page.unroute("**/api/orders");
  await expect(row).toContainText(name + " 8 $3.13");
});

test("a product's finished stock (ready to ship) takes a count", async ({ page, api }) => {
  const shop = await makeShop(api, { prefix: "invstock", products: [{ name: "Sample Stock Tee", price: 22 }] });
  await openAdmin(page, "catalog/orgs/" + shop.orgId + "/products");
  await page.getByTitle("Finished stock: pieces already decorated for this shop").first().click();
  const dlg = page.getByRole("dialog", { name: "Finished stock — Sample Stock Tee" });
  const count = dlg.getByRole("spinbutton", { name: /^Counted on hand/ });
  await expect(count).toHaveValue("0");
  await count.fill("3");
  await dlg.getByRole("button", { name: "Correct count" }).click();
  await page.getByRole("dialog", { name: /Correct the count to 3\?/ }).locator("#cmOk").click();
  await expect(toast(page)).toContainText("Count corrected.");
  await expect(dlg.getByRole("spinbutton", { name: /^Counted on hand/ })).toHaveValue("3");
  await expect(dlg.locator("#fsHistory")).toContainText("+3");
  await dlg.getByRole("button", { name: "Done" }).click();
});

test("a read-only user sees the blanks but none of the buttons that change them", async ({ as }) => {
  const viewer = await as("viewer");
  await openAdmin(viewer, "inventory");
  await viewer.getByRole("searchbox", { name: /Search name, vendor/ }).fill(BLANK);
  await expect(viewer.getByRole("row", { name: new RegExp(BLANK) })).toContainText("M: 6");
  for (const name of ["+ New blank", "Receive order", "Count stock…"]) await expect(viewer.getByRole("button", { name })).toBeHidden();

  const staff = await as("staff");
  await openAdmin(staff, "inventory");
  await expect(staff.getByRole("button", { name: "+ New blank" })).toBeVisible();
  await expect(staff.getByRole("button", { name: "Receive order" })).toBeVisible();
});
