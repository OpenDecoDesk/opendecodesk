// A press right after typing: the field's change is handled when it loses the focus, which is while the mouse button is
// still down. A window that redraws then (Edit items' rows, price and "Save & request payment") moves its buttons, and the
// browser gives the click to nothing (public/storefront.js, mousedown / mouseup). Real mouse and touch presses here, never
// Playwright's click() on a field already left: at desktop width and at 375 px.
import { test, expect, openAdmin, uniq, slug } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";

const PHONE = { width: 375, height: 740 }, DESKTOP = { width: 1280, height: 800 };
// Down and up at the control's middle, with no moving or waiting for it to settle in between, as a hand does.
async function press(page, loc) {
  await loc.scrollIntoViewIfNeeded();
  const b = await loc.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(60);
  const now = await loc.boundingBox();
  await page.mouse.up();
  return !now || Math.abs(now.y - b.y) > 2 || Math.abs(now.x - b.x) > 2;   // whether it moved under the pointer
}
async function editItems(page, shop, orderId) {
  await openAdmin(page, "home");
  await page.evaluate(async ({ org, id }) => {
    const d = await hoopApi_({ action: "getOrders", org });
    (window._ordersCache = window._ordersCache || {})[org] = d.orders;
    editOrder(org, id);
  }, { org: shop.orgId, id: orderId });
  const box = page.locator(".admin-pass-box", { hasText: "Edit items — " + orderId });
  await expect(box).toBeVisible();
  return box;
}
const orderOf = async (api, shop, id) => (await api("getOrders", { org: shop.orgId })).orders.find(o => o.orderId === id);

for (const [name, size] of [["desktop", DESKTOP], ["a phone's width", PHONE]]) {
  test(`Edit items at ${name}: a quantity typed and Save changes pressed straight away is saved, once`, async ({ page, api, as }) => {
    await page.setViewportSize(size);
    const shop = await makeShop(api, { prefix: "typed" }), customer = await as(null);
    const { orderId } = await placeOrder(customer, shop);
    let box = await editItems(page, shop, orderId);
    const sent = [];
    page.on("request", r => { if (/"action":"editOrder"/.test(r.postData() || "")) sent.push(JSON.parse(r.postData())); });
    await box.locator('[data-field="qty"]').fill("3");
    const moved = await press(page, box.locator("#editOrderSave"));
    expect(moved).toBe(true);   // the window did shift: this is the press that used to do nothing
    await expect(box).toHaveCount(0);
    await expect.poll(async () => (await orderOf(api, shop, orderId)).items[0].qty).toBe(3);
    expect(sent.length).toBe(1);
    expect(sent[0].requestPayment).toBe(false);   // Save, not the payment button that slid under the pointer

    // The other buttons and fields of the redrawn window.
    box = await editItems(page, shop, orderId);
    await box.locator("#editOrderAddRow").click();
    await box.locator('[data-field="qty"]').nth(0).fill("4");
    await press(page, box.locator('[data-field="qty"]').nth(1));
    await expect(box.locator('[data-field="qty"]').nth(1)).toBeFocused();   // into the next line's quantity
    await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("5");
    await press(page, box.locator('[data-edit-action="remove"]').nth(1));
    await expect(box.locator('[data-edit-action="unremove"]')).toHaveCount(1);
    await expect(box.locator('[data-field="qty"]')).toHaveCount(1);        // the line pressed, not the other one
    await expect(box.locator('[data-field="qty"]')).toHaveValue("4");
    await box.locator('[data-field="qty"]').fill("6");
    await press(page, box.locator("#editOrderCancel"));
    await expect(box).toHaveCount(0);
    expect(sent.length).toBe(1);
  });
}

test("Edit items on a touch screen: a quantity typed and Save changes tapped is saved", async ({ api, as, browser }) => {
  const shop = await makeShop(api, { prefix: "tapped" }), customer = await as(null);
  const { orderId } = await placeOrder(customer, shop);
  const page = await as("owner");
  const cdp = await page.context().newCDPSession(page);
  await page.setViewportSize(PHONE);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const box = await editItems(page, shop, orderId);
  await box.locator('[data-field="qty"]').fill("2");
  const save = box.locator("#editOrderSave"); await save.scrollIntoViewIfNeeded();
  const b = await save.boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 2;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(box).toHaveCount(0);
  await expect.poll(async () => (await orderOf(api, shop, orderId)).items[0].qty).toBe(2);
});

test("Sliding off a button before letting go still does nothing, and a question the change asks isn't answered for you", async ({ page, api, as }) => {
  await page.setViewportSize(DESKTOP);
  const shop = await makeShop(api, { prefix: "slid" }), customer = await as(null);
  const { orderId } = await placeOrder(customer, shop);
  const box = await editItems(page, shop, orderId);
  await box.locator('[data-field="qty"]').fill("3");
  const b = await box.locator("#editOrderSave").boundingBox();
  await page.mouse.move(b.x + 10, b.y + 10); await page.mouse.down(); await page.mouse.move(b.x + 10, b.y - 200, { steps: 4 }); await page.mouse.up();
  await page.waitForTimeout(200);
  await expect(box).toBeVisible();
  // A change that opens a window: the button behind it isn't pressed.
  await page.evaluate(() => {
    const q = document.querySelector('.admin-pass-box [data-field="qty"]');
    q.addEventListener("change", () => inventoryModal_("A question", "<p>Sure?</p>"), { once: true });
  });
  await box.locator('[data-field="qty"]').fill("7");
  await press(page, box.locator("#editOrderSave"));
  await page.waitForTimeout(200);
  await expect(page.getByRole("dialog", { name: "A question" })).toBeVisible();
  await expect(box).toBeVisible();
  expect((await orderOf(api, shop, orderId)).items[0].qty).toBe(1);
});

test("A quote's page: a quantity typed and Save pressed straight away saves it (the note above Save moves the button)", async ({ page, api }) => {
  await page.setViewportSize(DESKTOP);
  const shop = await makeShop(api, { prefix: "typedq" });
  const cust = await api("saveCustomer", { name: uniq("Pat Example"), email: slug("typed") + "@example.test" });
  const made = await api("createEstimate", { org: shop.orgId, customerId: cust.id, title: uniq("Patches"), expiresOn: "2099-12-31" });
  await api("saveEstimate", { id: made.id, items: [{ kind: "custom", name: "Embroidered patch", qty: 2, unitPrice: 10, taxable: true }] });
  await openAdmin(page, "quotes/" + made.id);
  const qty = page.locator("#qtLines input[data-qt-qty]");
  await qty.fill("6");
  expect(await press(page, page.locator("#qtSave"))).toBe(true);
  await expect.poll(async () => (await api("getEstimate", { id: made.id })).items[0].qty).toBe(6);
});
