// Phase 9 on the pages, end to end in a real browser: the job ticket, scanning on the Run order, the new menu and the
// leftovers.
//   - Print job ticket on an order's row (public/admin-jobticket.js, loaded the first time), printed from a hidden frame
//     holding only the ticket (never the page, which is left as it is): the ticket's header
//     (shop, order, customer, placed and due in the business's zone, the order's barcode) and each line (product, sizes,
//     decorations with design name, stitches and threads or ink, the line's barcode "<orderId>/<itemId>", the four boxes),
//     no money, and the frame gone after printing. Print job tickets on the bulk bar for ticked orders (a downloads-only
//     one left out), several per page (no forced break, none split) and one per page, the choice remembered. The barcodes are decoded here as Code 128 (set B, checksum, stop).
//   - The Run order: the Scan box (Enter and the Scan button), "/" to reach it, a scanner's fast keystrokes anywhere on the
//     page (a slow typist's are not a scan), an order id or "<orderId>/<itemId>" (that line's card marked), any case,
//     Show all, an unknown or malformed scan, an order with nothing on the Run order opened on Orders; Open order and
//     Print job ticket on the cards.
//   - Dates… on an unpaid order (and none for Production, whose setOrderDates the server refuses).
//   - The menu for Admin and Production: Home · Run order · Sales ▾ · Leads ▾ · Manage catalog, the dropdowns' items in
//     order, the phone sheet at 375 px in the same order; Discount codes with no tabs; Email campaigns as its own page and
//     the old #discounts/campaigns… links sent there; Leads → Email campaigns on the first render after sign-in when the
//     campaigns page could open (email answered ready), and not without email, with the switch off, or for Production.
//   - The shop form's per-shop Net 30 tick (only with Global Net 30 on; unticked and ticked again, the shop's other
//     payment keys kept).
//   - Transfers in the Inventory menu straight after sign-in with DTF off while some transfer is still in stock.
// It changes install-wide settings (the business time zone, the decoration types, Global Net 30, the Email campaigns
// switch), so it runs alone (ALONE in e2e/playwright.config.mjs) and puts every one back at the end.
import { test, expect, ADMIN, openAdmin, leaveAdmin, waitIdle, toast, callApi, apiContext, slug, uniq, openOrderMenu, orderMenu, orderMenuItem, orderAction } from "../fixtures.mjs";
import { makeShop, placeOrder } from "../lib/data.mjs";
import { stubFramePrint, printFrame, framePrints, frameAfterprint } from "../lib/print-frame.mjs";

test.describe.configure({ mode: "serial" });
// The browser is in Tokyo; the business is in Chicago. Every date the pages show must be the business's.
test.use({ timezoneId: "Asia/Tokyo", locale: "en-US" });

const ZONE = "America/Chicago";
const NO_ROLE = "Your role can't do this. Ask an admin.";
const saved = {};                       // install-wide settings as found
const S = {};                           // what the tests share

const nav = (page) => page.getByRole("navigation", { name: "Admin" });
const rowButtons = (page) => nav(page).locator(".admin-nav-row button[data-h]").evaluateAll(els => els.map(e => e.dataset.h));
const dropLabels = (page) => nav(page).locator(".admin-nav-row > .admin-nav-group > .admin-nav-drop").evaluateAll(els => els.map(e => e.textContent.trim()));
const groupItems = (page, label) => nav(page).locator(".admin-nav-row > .admin-nav-group").filter({ has: page.locator(":scope > .admin-nav-drop", { hasText: new RegExp("^" + label + "$") }) })
  .locator(".admin-nav-menu button[data-h]").evaluateAll(els => els.map(e => e.dataset.h));
const dropBtn = (page, label) => nav(page).locator(".admin-nav-row > .admin-nav-group > .admin-nav-drop", { hasText: new RegExp("^" + label + "$") });
const tryApi = (ctx, action, body) => callApi(ctx, action, body, { allowError: true, withStatus: true });
const orderRow = (page, orderId) => page.locator(`tr[data-order="${orderId}"]`).first();
const actionCell = (page, orderId) => orderRow(page, orderId).locator("td[data-action-td]");
// The business's day of a stored time, as the admin writes it ("3/1/2026").
const bizDay = (iso) => new Intl.DateTimeFormat("en-US", { timeZone: ZONE, year: "numeric", month: "numeric", day: "numeric" }).format(new Date(iso));

// The Orders page of a shop, its From date moved back to `from`.
async function ordersPage(page, shop, from) {
  await openAdmin(page, "orders/" + shop.orgId);
  await expect(page.getByRole("combobox", { name: "Shop" })).toHaveValue(shop.orgId);
  if (from) {
    const box = page.getByRole("textbox", { name: "From" });
    await box.fill(from);
    await box.dispatchEvent("change");
    await waitIdle(page);
  }
}

// print() is the browser's print window: here the print frame's only counts (e2e/lib/print-frame.mjs), so the frame
// stays to be read until the test says the printing ended (afterprint, from the frame).
const stubPrint = stubFramePrint;
// Nothing focused: keys go to the page itself (as after clicking on an empty part of it).
const offBoxes = (page) => page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
// The pages of the menu the first time it is drawn on a page load (before anything could open a dropdown).
async function watchFirstNav(page) {
  await page.addInitScript(() => {
    window.__firstNav = null;
    const mo = new MutationObserver(() => {
      const row = document.querySelector("#adminNav .admin-nav-row");
      if (row && window.__firstNav === null) { window.__firstNav = [...row.querySelectorAll("button[data-h]")].map(b => b.dataset.h); mo.disconnect(); }
    });
    document.addEventListener("DOMContentLoaded", () => mo.observe(document.body, { childList: true, subtree: true }));
  });
}
const firstNav = (page) => page.evaluate(() => window.__firstNav);
const printed = (page) => page.evaluate(() => window.__prints.length);
// The print frame's body: what goes to paper, and nothing else.
const frameBody = (page) => page.frameLocator("iframe.print-frame").locator("body");

// ---- Code 128, decoded from the SVG's bars ----------------------------------------------------------------------
// The standard symbol table (bar, space, bar, space, bar, space widths; the stop has a seventh, its last bar).
const C128 = ["212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213", "221312", "231212",
  "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132", "221231", "213212", "223112", "312131", "311222",
  "321122", "321221", "312212", "322112", "322211", "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113",
  "132311", "211313", "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331", "231131",
  "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111", "314111", "221411", "431111", "111224",
  "111422", "121124", "121421", "141122", "141221", "112214", "112412", "122114", "122411", "142112", "142211", "241211", "221114",
  "413111", "241112", "134111", "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141", "114131", "311141", "411131",
  "211412", "211214", "211232", "2331112"];
// The text an SVG barcode holds, checked as a scanner would: start B, the checksum, the stop and the quiet zones.
async function decodeBarcode(svg) {
  const d = await svg.evaluate((el) => ({
    width: Number(el.getAttribute("width")),
    bars: [...el.querySelectorAll("g rect")].map(r => [Number(r.getAttribute("x")), Number(r.getAttribute("width"))]),
    label: el.getAttribute("aria-label"), text: (el.querySelector("text") || {}).textContent,
  }));
  const mw = d.bars[0][0] / 10;                                        // the first bar starts after 10 modules of quiet zone
  const m = (v) => { const n = v / mw; expect(Math.abs(n - Math.round(n)), "bars sit on whole modules").toBeLessThan(1e-6); return Math.round(n); };
  let widths = "", at = 10;
  for (const [x, w] of d.bars) {
    if (m(x) > at) widths += String(m(x) - at);                        // the space before this bar
    widths += String(m(w));
    at = m(x) + m(w);
  }
  expect(m(d.width) - at, "10 modules of quiet zone after the stop").toBe(10);
  const vals = [];
  for (let i = 0; i < widths.length - 7; i += 6) vals.push(C128.indexOf(widths.slice(i, i + 6)));
  expect(widths.slice(-7), "the stop symbol").toBe(C128[106]);
  expect(vals[0], "start B").toBe(104);
  const data = vals.slice(1, -1), check = vals[vals.length - 1];
  expect(data.every(v => v >= 0 && v <= 94), "every symbol is a set B character").toBe(true);
  expect(check, "the mod-103 checksum").toBe((104 + data.reduce((a, v, i) => a + v * (i + 1), 0)) % 103);
  const text = String.fromCharCode(...data.map(v => v + 32));
  expect(d.label).toBe("Barcode " + text);
  expect(d.text).toBe(text);
  return text;
}

// ---- Data and settings --------------------------------------------------------------------------------------------
test.beforeAll(async ({ api }) => {
  saved.locale = (await api("getLocaleSettings")).locale;
  saved.deco = await api("getDecorationSettings");
  saved.payments = ((await api("getGlobalSettings")).globalSettings || {}).enabledPayments || {};
  saved.features = (await api("getFeatures")).features;
  await api("updateLocaleSettings", { locale: { timeZone: ZONE, country: saved.locale.country } });
});

// Whatever the tests did, the install goes back to what it was.
test.afterAll(async () => {
  const ctx = await apiContext("owner");
  const api = (a, b) => callApi(ctx, a, b);
  try {
    if (saved.locale) await api("updateLocaleSettings", { locale: { timeZone: saved.locale.timeZone || "", country: saved.locale.country } }).catch(() => {});
    if (saved.deco) await api("updateDecorationSettings", { types: saved.deco.types, pricing: saved.deco.pricing }).catch(() => {});
    if (saved.payments) await api("saveGlobalSettingsAll", { settings: { payments: { ...saved.payments, net30: saved.payments.net30 === true } } }).catch(() => {});
    if (saved.features) await api("updateFeatures", { features: { emailCampaigns: saved.features.emailCampaigns !== false } }).catch(() => {});
    if (S.transferId) await api("writeOffTransfers", { transferId: S.transferId, qty: 6, note: "Left from the job ticket spec" }).catch(() => {});
  } finally { await ctx.dispose(); }
});

test("the data: a shop with an embroidered tee (its design's stitches and threads) and a DTF tee, a paid order and an unpaid one", async ({ api, as }) => {
  test.setTimeout(120_000);
  S.shop = await makeShop(api, { prefix: "jtk", name: uniq("Example Club"), products: [],
    payments: { card: false, venmo: true, zelle: true, check: true, cash: true, other: true, giftCard: true }, publish: false });
  const org = S.shop.orgId;
  // The design: its newest version's stitch count and thread colours are what the ticket prints.
  S.designName = uniq("Club Crest");
  S.designId = (await api("saveDesign", { org, design: { name: S.designName } })).id;
  await api("saveDesignVersion", { designId: S.designId, machineFileKey: "e2e/" + slug("crest") + ".dst", machineFileName: "club-crest.dst", machineFileExt: "dst",
    threadColors: [{ brand: "Madeira", code: "1801", name: "Red" }, "Black"], stitchCount: 12345 });
  S.embName = uniq("Crest Polo");
  S.embId = slug("emb").slice(0, 30);
  await api("createProduct", { org, productId: S.embId, type: "shirt", name: S.embName, pricingMode: "flat", flatPrice: 30, visible: true, images: [], noBlankNeeded: true });
  await api("setProductDesign", { org, productId: S.embId, designId: S.designId });
  // The DTF tee: a transfer graphic at a location.
  S.locName = uniq("Left chest");
  const locationId = (await api("saveLocation", { location: { name: S.locName } })).id;
  S.graphicName = uniq("Club Stripe");
  const graphicId = (await api("saveGraphic", { org, graphic: { name: S.graphicName, kind: "transfer", inkColors: ["White"], visible: true } })).id;
  S.dtfName = uniq("Transfer Tee");
  S.dtfId = slug("dtf").slice(0, 30);
  await api("createProduct", { org, productId: S.dtfId, type: "shirt", name: S.dtfName, pricingMode: "flat", flatPrice: 21, visible: true, images: [],
    noBlankNeeded: true, noDesignNeeded: true, fixedTransfers: [{ locationId, graphicId, ink: "White" }] });
  await api("publish", { org });

  const tag = uniq("x").split(" ")[1];
  S.paidCustomer = "Pat Paid " + tag;
  S.otherCustomer = "Robin Other " + tag;
  S.unpaidCustomer = "Uma Unpaid " + tag;
  const place = async (customer, items) => (await placeOrder(await as(null), S.shop, { customer, email: slug("pat") + "@example.com", items })).orderId;
  S.paid = await place(S.paidCustomer, [{ name: S.embName, qty: 2 }, { name: S.dtfName, qty: 1 }]);
  S.other = await place(S.otherCustomer, [{ name: S.dtfName, qty: 1 }]);
  S.unpaid = await place(S.unpaidCustomer, [{ name: S.dtfName, qty: 1 }]);
  for (const orderId of [S.paid, S.other]) await api("markPaidManual", { org, orderId, requestId: slug("pay") });
  // Fixed dates: placed at 22:30 on March 1 in Chicago (March 2 in UTC and in Tokyo), due December 15.
  S.placedAt = "2026-03-02T04:30:00.000Z";
  // Its design approved and digitized the next day, so its embroidery is on the Run order beside its DTF line.
  await api("setOrderDates", { org, orderId: S.paid, dates: { placedAt: S.placedAt, digitizingCompleteAt: "2026-03-03T14:00:00.000Z", designApprovedAt: "2026-03-03T15:00:00.000Z" }, dueDate: "2026-12-15" });
  await api("setOrderDueDate", { orderId: S.other, dueDate: "2026-12-20" });

  const t = (await api("getJobTicket", { orderId: S.paid, org })).ticket;
  S.emb = t.lines.find(l => l.productId === S.embId);
  S.dtf = t.lines.find(l => l.productId === S.dtfId);
  expect(t).toMatchObject({ orderId: S.paid, orgId: org, shopName: S.shop.name, barcode: S.paid, customerName: S.paidCustomer, placedAt: S.placedAt, dueDate: "2026-12-15", rush: false, pieces: 3 });
  expect(S.emb).toMatchObject({ barcode: S.paid + "/" + S.emb.itemId, qty: 2, decorations: [] });
  expect(S.emb.productDesigns).toEqual([{ name: S.designName, stitchCount: 12345, threadColors: [{ brand: "Madeira", code: "1801", name: "Red" }, "Black"], stabilizer: expect.any(String), placement: "Main" }]);
  expect(S.dtf).toMatchObject({ barcode: S.paid + "/" + S.dtf.itemId, qty: 1 });
  // No money on a ticket.
  expect(JSON.stringify(t)).not.toMatch(/price|cents|total|cost/i);
});

test("Print job ticket on an order's row: the header, each line with its decorations and barcode, the four boxes, no money; gone after printing", async ({ page, api }) => {
  await stubPrint(page);
  await ordersPage(page, S.shop, "2026-02-01");
  const cell = actionCell(page, S.paid);
  // Dates… and Print job ticket are on the order's ⋯ menu.
  await expect(await orderMenuItem(page, cell, "Dates…")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(orderMenu(page)).toHaveCount(0);
  expect(await page.evaluate(() => typeof window.showJobTicket_)).toBe("undefined");   // loaded the first time a ticket is printed
  // The ticket's script can't be loaded (offline): it says so, nothing prints, and the next click tries again.
  await page.route("**/admin-jobticket.js", (route) => route.abort());
  await orderAction(page, cell, "Print job ticket");
  await expect(toast(page)).toContainText("Couldn't load the job ticket");
  expect(await printed(page)).toBe(0);
  await page.unroute("**/admin-jobticket.js");
  const asked = page.waitForRequest(r => r.url().endsWith("/api/orders") && (r.postDataJSON() || {}).action === "getJobTicket");
  await orderAction(page, cell, "Print job ticket");
  expect((await asked).postDataJSON()).toMatchObject({ action: "getJobTicket", orderId: S.paid, org: S.shop.orgId });
  await expect(printFrame(page)).toHaveCount(1);
  await expect.poll(() => printed(page)).toBe(1);
  // What was printed: the frame, holding only the ticket with admin.css loaded; never the page, which isn't changed.
  const p0 = (await framePrints(page))[0];
  expect(p0.title).toBe("Job ticket — order " + S.paid);
  expect(p0.bodyClass).toBe("print-doc jt-print");
  expect(p0.children).toEqual(["article.jt-ticket"]);
  expect(p0.links.map(h => new URL(h).pathname)).toEqual(["/admin.css"]);
  expect(p0.sheets.length).toBe(1);
  expect(p0.sheets[0]).toBeGreaterThan(0);   // the stylesheet had loaded when it printed
  expect(p0.inline).toBe(0);
  expect(p0.pageClass).not.toMatch(/print/);
  expect(p0.pageHasPrintout).toBe(false);
  expect(await page.evaluate(() => window.__pagePrinted)).toBe(0);
  await expect(page.locator("body")).not.toHaveClass(/print/);
  await expect(page.locator("#jtPrint, .jt-ticket")).toHaveCount(0);
  // The frame is hidden on the page: no size, no border, out of the tab order and away from screen readers.
  const fr = printFrame(page);
  await expect(fr).toHaveAttribute("aria-hidden", "true");
  await expect(fr).toHaveAttribute("tabindex", "-1");
  await expect(fr).toHaveAttribute("title", "Print");
  expect(await fr.evaluate(f => { const c = getComputedStyle(f); return [c.position, f.offsetWidth, f.offsetHeight, c.borderTopWidth]; })).toEqual(["fixed", 0, 0, "0px"]);
  // On paper the ticket shows in the frame, styled by admin.css (the frame has no size on the page, so this reads the
  // styles rather than what is on screen), and the page around the button is untouched (no print rules needed).
  await page.emulateMedia({ media: "print" });
  const block = frameBody(page);
  expect(await block.evaluate(b => [b.className, getComputedStyle(b).display, getComputedStyle(b.querySelector("article.jt-ticket")).display,
    getComputedStyle(b.querySelector(".jt-head")).display, getComputedStyle(b.querySelector(".jt-ticket")).breakAfter])).toEqual(["print-doc jt-print", "block", "block", "flex", "auto"]);
  await expect(page.locator("#app")).toBeVisible();

  const ticket = block.locator("article.jt-ticket");
  await expect(ticket).toHaveCount(1);
  await expect(ticket.locator(".jt-shop")).toHaveText(S.shop.name);
  await expect(ticket.locator(".jt-title")).toHaveText("Job ticket — order " + S.paid);
  await expect(ticket.locator(".jt-rush")).toHaveCount(0);
  const fact = (name) => ticket.locator(".jt-facts tr", { has: page.locator("th", { hasText: new RegExp("^" + name + "$") }) }).locator("td");
  await expect(fact("Customer")).toHaveText(S.paidCustomer);
  await expect(fact("Placed")).toHaveText("3/1/2026");               // Chicago's day, not Tokyo's or UTC's March 2
  expect(bizDay(S.placedAt)).toBe("3/1/2026");
  await expect(fact("Due")).toHaveText("12/15/2026");
  await expect(ticket.locator(".jt-facts th")).toHaveText(["Customer", "Placed", "Due"]);   // no Notes row without notes
  expect(await decodeBarcode(ticket.locator(".jt-head .jt-code svg.jt-barcode"))).toBe(S.paid);

  const lines = ticket.locator("section.jt-line");
  await expect(lines).toHaveCount(2);
  const embLine = lines.filter({ hasText: S.embName }), dtfLine = lines.filter({ hasText: S.dtfName });
  await expect(embLine.locator(".jt-line-title")).toHaveText(/^\d\. /);
  await expect(embLine.locator(".jt-line-title")).toContainText(S.embName);
  // The title is "name · size · color", leaving out the parts that are empty (phase 13).
  const reEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await expect(embLine.locator(".jt-line-title")).toHaveText(new RegExp("^\\d\\. " + reEsc([S.embName, S.emb.size, S.emb.color || S.emb.garmentColor].filter(Boolean).join(" · ")) + "$"));
  // Sizes: the one size with its quantity, and the total.
  await expect(embLine.locator(".jt-sizes th")).toHaveText([S.emb.size || "One size", "Total"]);
  await expect(embLine.locator(".jt-sizes td")).toHaveText(["2", "2"]);
  // The product's own design: placement, name, stitches, numbered threads.
  const embRow = embLine.locator(".jt-decos tbody tr");
  await expect(embRow).toHaveCount(1);
  await expect(embRow.locator("td")).toHaveText(["Main", "", S.designName, "12,345", "1. Madeira 1801 Red2. Black"]);
  await expect(embLine.locator(".jt-decos thead th")).toHaveText(["Location", "Type", "Design", "Stitches", "Thread / ink"]);
  expect(await decodeBarcode(embLine.locator(".jt-code svg.jt-barcode"))).toBe(S.paid + "/" + S.emb.itemId);
  await expect(embLine.locator(".jt-check")).toHaveText(["Blanks", "Decorated", "QA", "Packed"]);
  await expect(embLine.locator(".jt-flag")).toHaveCount(0);           // not the customer's own garments

  await expect(dtfLine.locator(".jt-sizes td")).toHaveText(["1", "1"]);
  expect(await decodeBarcode(dtfLine.locator(".jt-code svg.jt-barcode"))).toBe(S.paid + "/" + S.dtf.itemId);
  const dtfDecos = S.dtf.decorations.length + S.dtf.productDesigns.length + S.dtf.lineDesigns.length;
  if (dtfDecos) await expect(dtfLine.locator(".jt-decos tbody tr")).toHaveCount(dtfDecos);
  else await expect(dtfLine.locator(".jt-muted")).toHaveText("No decoration listed.");
  for (const d of S.dtf.decorations) {
    const tr = dtfLine.locator(".jt-decos tbody tr", { hasText: d.location });
    await expect(tr.locator("td").nth(2)).toHaveText(d.graphic || "—");
    await expect(tr.locator("td").nth(4)).toHaveText(d.ink || (d.inkColors || []).join(", "));
  }
  // No money anywhere on it.
  await expect(block).not.toContainText("$");

  // The page's own afterprint doesn't touch the frame; the frame's (the printing ended) takes it away.
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await expect(printFrame(page)).toHaveCount(1);
  await frameAfterprint(page);
  await expect(printFrame(page)).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveClass(/print/);
  await expect(page.locator("#app")).toBeVisible();
  await page.emulateMedia({ media: "screen" });

  // What the ticket prints for a rush order with notes, a customer's own garments with a name on it, a size run and a
  // line with nothing listed, and an order with nothing left to make (the server's answer, changed on its way).
  let shape = "full";
  await page.route("**/api/orders", async (route) => {
    if ((route.request().postDataJSON() || {}).action !== "getJobTicket") return route.fallback();
    const res = await route.fetch();
    const json = await res.json();
    const t = json.ticket;
    if (shape === "full") Object.assign(t, { rush: true, notes: "Fold & bag <each>", dueDate: "",
      lines: [{ ...t.lines[0], customerOwned: true, persName: "Pat", sizes: [{ size: "S", qty: 1 }, { size: "M", qty: 2 }], decorations: [], productDesigns: [], lineDesigns: [] }] });
    else t.lines = [];
    return route.fulfill({ response: res, json });
  });
  await orderAction(page, actionCell(page, S.paid), "Print job ticket");
  await expect(block.locator(".jt-rush")).toHaveText("RUSH");
  await expect(ticket.locator(".jt-facts th")).toHaveText(["Customer", "Placed", "Due"]);   // orders keep no notes: none shown
  await expect(fact("Due")).toHaveText("—");
  const one = block.locator("section.jt-line");
  await expect(one).toHaveCount(1);
  await expect(one.locator(".jt-flag")).toHaveText("Customer's own garments — check them in and handle with care.");
  await expect(one).toContainText("Personalization: Pat");
  await expect(one.locator(".jt-sizes th")).toHaveText(["S", "M", "Total"]);
  await expect(one.locator(".jt-line-title")).not.toHaveText(/ · (S|M)( · |$)/);   // a size run stays in its table, not the title
  await expect(one.locator(".jt-sizes td")).toHaveText(["1", "2", "3"]);
  await expect(one.locator(".jt-muted")).toHaveText("No decoration listed.");
  await expect.poll(() => printed(page)).toBe(2);
  await frameAfterprint(page);
  await expect(printFrame(page)).toHaveCount(0);
  shape = "empty";
  await orderAction(page, actionCell(page, S.paid), "Print job ticket");
  await expect(block.locator(".jt-ticket > .jt-muted")).toHaveText("Nothing left to make on this order.");
  await expect.poll(() => printed(page)).toBe(3);
  await frameAfterprint(page);
  await expect(printFrame(page)).toHaveCount(0);
  await page.unroute("**/api/orders");
  expect(await printed(page)).toBe(3);
  // The encoder refuses what a Code 128 set B barcode can't hold.
  expect(await page.evaluate(() => ["", "x".repeat(81), "café"].map(t => { try { window.code128Svg(t); return "drawn"; } catch (e) { return e.message; } })))
    .toEqual(["A barcode needs some text.", "That's too long for a barcode (80 characters at most).", "A barcode can only hold plain letters, numbers and punctuation."]);
  expect(await page.evaluate(() => window.code128Values_("A1"))).toEqual([104, 33, 17, (104 + 33 + 17 * 2) % 103, 106]);

  // A ticket that can't be read says so, and nothing prints.
  await page.route("**/api/orders", (route) => (route.request().postDataJSON() || {}).action === "getJobTicket"
    ? route.fulfill({ status: 404, json: { status: "error", message: "That order wasn't found." } }) : route.fallback());
  await orderAction(page, actionCell(page, S.paid), "Print job ticket");
  await expect(toast(page)).toContainText("That order wasn't found.");
  await expect(printFrame(page)).toHaveCount(0);
  expect(await printed(page)).toBe(3);
  expect(await page.evaluate(() => window.__pagePrinted)).toBe(0);
  await page.unroute("**/api/orders");

  // The server: the wrong shop or a bad id is refused, and Production may read a ticket.
  let r = await tryApi(await apiContext("owner"), "getJobTicket", { orderId: S.paid, org: "no-such-shop" });
  expect(r).toMatchObject({ status: 404, data: { status: "error", message: "That order wasn't found." } });
  r = await tryApi(await apiContext("owner"), "getJobTicket", { orderId: "bad id!", org: S.shop.orgId });
  expect(r).toMatchObject({ status: 400, data: { status: "error", message: "That isn't an order number." } });
  r = await tryApi(await apiContext("production"), "getJobTicket", { orderId: S.paid, org: S.shop.orgId });
  expect(r.status).toBe(200);
  expect(r.data.ticket.orderId).toBe(S.paid);
});

test("Print job tickets on the Orders page: three ticked (one downloads only), several per page, then one per page", async ({ page }) => {
  await stubPrint(page);
  // The unpaid order shown as downloads only (the server's list, changed on its way): nothing to make, so left out.
  await page.route("**/api/orders", async (route) => {
    if ((route.request().postDataJSON() || {}).action !== "getOrders") return route.fallback();
    const res = await route.fetch();
    const json = await res.json();
    for (const o of json.orders || []) if (o.orderId === S.unpaid) o.digitalOnly = true;
    return route.fulfill({ response: res, json });
  });
  const asked = [];
  page.on("request", (r) => { if (r.url().endsWith("/api/orders") && (r.postDataJSON() || {}).action === "getJobTicket") asked.push(r.postDataJSON().orderId); });
  await ordersPage(page, S.shop, "2026-02-01");
  const btn = page.locator("#bulkTicketsBtn");
  await expect(page.locator("#bulkBar")).toBeHidden();
  for (const id of [S.paid, S.other, S.unpaid]) await orderRow(page, id).locator(".order-select").check();
  await expect(page.locator("#bulkBar")).toBeVisible();
  await expect(btn).toHaveText("Print job tickets (2)");
  await expect(btn).toBeEnabled();
  await btn.click();
  const dlg = page.getByRole("dialog", { name: "Print job tickets — 2 orders" });
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText("1 order has nothing to make and is left out.");
  await expect(dlg.getByRole("radio", { name: "One ticket per page" })).toBeChecked();   // the first time
  await dlg.getByRole("radio", { name: /Several per page/ }).check();
  await dlg.getByRole("button", { name: "Print" }).click();
  await expect(dlg).toHaveCount(0);
  await expect.poll(() => printed(page)).toBe(1);
  expect(asked.sort()).toEqual([S.paid, S.other].sort());
  // One frame with both tickets, barcodes and all, several to a page.
  const [p0] = await framePrints(page);
  expect(p0.title).toBe("Job tickets — 2 orders");
  expect(p0.bodyClass).toBe("print-doc jt-print jt-compact");
  expect(p0.children).toEqual(["article.jt-ticket", "article.jt-ticket"]);
  expect(p0.pageHasPrintout).toBe(false);
  const tickets = frameBody(page).locator("article.jt-ticket");
  await expect(tickets.locator(".jt-title")).toHaveText([new RegExp("order " + S.paid + "|order " + S.other), new RegExp("order " + S.paid + "|order " + S.other)]);
  const codes = await frameBody(page).locator(".jt-head .jt-code svg.jt-barcode").count();
  expect(codes).toBe(2);
  expect([await decodeBarcode(tickets.nth(0).locator(".jt-head .jt-code svg.jt-barcode")), await decodeBarcode(tickets.nth(1).locator(".jt-head .jt-code svg.jt-barcode"))].sort()).toEqual([S.paid, S.other].sort());
  // On paper: no page break forced between them, and neither split across two pages.
  await page.emulateMedia({ media: "print" });
  const breaks = () => frameBody(page).evaluate(b => [...b.querySelectorAll("article.jt-ticket")].map(a => { const c = getComputedStyle(a); return [c.breakAfter, c.breakInside]; }));
  expect(await breaks()).toEqual([["auto", "avoid"], ["auto", "avoid"]]);
  await page.emulateMedia({ media: "screen" });
  await frameAfterprint(page);
  await expect(printFrame(page)).toHaveCount(0);

  // Again: Several per page is picked already; One ticket per page this time puts a page break after each but the last.
  await btn.click();
  await expect(dlg.getByRole("radio", { name: /Several per page/ })).toBeChecked();
  await dlg.getByRole("radio", { name: "One ticket per page" }).check();
  await dlg.getByRole("button", { name: "Print" }).click();
  await expect.poll(() => printed(page)).toBe(2);
  const p1 = (await framePrints(page))[1];
  expect(p1.bodyClass).toBe("print-doc jt-print");
  expect(p1.children).toEqual(["article.jt-ticket", "article.jt-ticket"]);
  await page.emulateMedia({ media: "print" });
  expect((await breaks()).map(x => x[0])).toEqual(["page", "auto"]);
  await page.emulateMedia({ media: "screen" });
  await frameAfterprint(page);
  await expect(printFrame(page)).toHaveCount(0);
  expect(await page.evaluate(() => window.__pagePrinted)).toBe(0);
  // Only the downloads-only order ticked: nothing to print, the button off.
  for (const id of [S.paid, S.other]) await orderRow(page, id).locator(".order-select").uncheck();
  await expect(btn).toHaveText("Print job tickets (0)");
  await expect(btn).toBeDisabled();
  await expect(btn).toHaveAttribute("title", "None of the ticked orders has anything to make (downloads only, or voided)");
  await page.unroute("**/api/orders");
});

test("Dates… on an unpaid order: the window opens and saves its due date; Production has no Dates… and the server refuses it", async ({ page, api, as }) => {
  await ordersPage(page, S.shop);
  const cell = actionCell(page, S.unpaid);
  await expect(cell.locator(".oa-primary")).toHaveText("Mark as paid");
  // Dates… and Print job ticket on its ⋯ menu.
  const dates = await orderMenuItem(page, cell, "Dates…");
  await expect(dates).toHaveAttribute("data-admin-action", "showOrderDates_");
  await expect(orderMenu(page).getByRole("menuitem", { name: "Print job ticket", exact: true })).toBeVisible();
  await dates.click();
  const dlg = page.getByRole("dialog", { name: "Dates — " + S.unpaid });
  await expect(dlg).toBeVisible();
  await dlg.locator(".od-due").fill("2026-12-24");
  const sent = page.waitForRequest(r => r.url().endsWith("/api/orders") && (r.postDataJSON() || {}).action === "setOrderDates");
  await dlg.getByRole("button", { name: "Save" }).click();
  expect((await sent).postDataJSON()).toMatchObject({ org: S.shop.orgId, orderId: S.unpaid, dates: {}, dueDate: "2026-12-24" });
  await expect(toast(page)).toContainText("Dates saved for " + S.unpaid + ".");
  const o = (await api("getOrders", { org: S.shop.orgId })).orders.find(x => x.orderId === S.unpaid);
  expect(o).toMatchObject({ dueDate: "2026-12-24", paid: false });

  // Production reads orders: Print job ticket, but no Dates…; the server refuses its setOrderDates.
  const pp = await as("production");
  await ordersPage(pp, S.shop);
  const pc = actionCell(pp, S.unpaid);
  const pm = await openOrderMenu(pp, pc);
  await expect(pm.getByRole("menuitem", { name: "Print job ticket", exact: true })).toBeVisible();
  await expect(pm.getByRole("menuitem", { name: "Dates…", exact: true })).toHaveCount(0);
  await pp.keyboard.press("Escape");
  const r = await tryApi(await apiContext("production"), "setOrderDates", { org: S.shop.orgId, orderId: S.unpaid, dates: {}, dueDate: "2026-12-31" });
  expect(r).toMatchObject({ status: 403, data: { status: "error", message: NO_ROLE } });
  expect((await api("getOrders", { org: S.shop.orgId })).orders.find(x => x.orderId === S.unpaid).dueDate).toBe("2026-12-24");
});

test("Run order: scan an order id and an order/line id in the Scan box, Show all, '/' and a scanner's fast keys, any case, unknown ones", async ({ page }) => {
  await stubPrint(page);
  await openAdmin(page, "runorder");
  const mine = page.locator(`[data-ro-order="${S.paid}"]`), other = page.locator(`[data-ro-order="${S.other}"]`);
  await expect(mine.first()).toBeVisible();
  await expect(other.first()).toBeVisible();
  const box = page.locator("#roScan");
  await expect(box).toHaveAttribute("placeholder", "Scan a job ticket");
  const bar = page.locator(".ro-scan-bar");
  await expect(bar).toHaveCount(0);

  // The order id, typed and Enter: only that order's cards, all of them marked.
  await box.fill(S.paid);
  await box.press("Enter");
  await expect(bar).toHaveText("Showing order " + S.paid + " · Show all");
  await expect(other).toHaveCount(0);
  const total = await mine.count();
  expect(total).toBeGreaterThanOrEqual(2);
  await expect(page.locator(".ro-scan-hit")).toHaveCount(total);
  await expect(page.locator("#roBody .ro-card:not([data-ro-order]), #roBody .run-job-card:not([data-ro-order])")).toHaveCount(0);
  await expect(box).toHaveValue("");

  // Show all: every card again, none marked.
  await page.locator("#roScanAll").click();
  await expect(bar).toHaveCount(0);
  await expect(other.first()).toBeVisible();
  await expect(page.locator(".ro-scan-hit")).toHaveCount(0);

  // "<orderId>/<itemId>" with the Scan button: only that line's card is marked.
  await page.locator("#roScan").fill(S.paid + "/" + S.dtf.itemId);
  await page.getByRole("button", { name: "Scan", exact: true }).click();
  await expect(bar).toContainText("Showing order " + S.paid);
  await expect(page.locator(".ro-scan-hit")).toHaveCount(await page.locator(`[data-ro-order="${S.paid}"][data-ro-item="${S.dtf.itemId}"]`).count());
  await expect(page.locator(`.ro-scan-hit[data-ro-item="${S.dtf.itemId}"]`).first()).toBeVisible();
  await expect(page.locator(`.ro-scan-hit:not([data-ro-item="${S.dtf.itemId}"])`)).toHaveCount(0);
  // The Scan button with an empty box only puts the cursor there.
  await page.locator("#roScanAll").click();
  await page.getByRole("button", { name: "Scan", exact: true }).click();
  await expect(page.locator("#roScan")).toBeFocused();
  await expect(bar).toHaveCount(0);

  // A type button leaves the scanned order.
  await page.locator("#roScan").fill(S.paid);
  await page.locator("#roScan").press("Enter");
  await expect(bar).toBeVisible();
  await page.locator(".ro-filter", { hasText: "All" }).first().click();
  await expect(bar).toHaveCount(0);

  // "/" typed on the page goes to the Scan box.
  await offBoxes(page);
  await page.keyboard.press("/");
  await expect(page.locator("#roScan")).toBeFocused();
  await expect(page.locator("#roScan")).toHaveValue("");

  // A scanner: the line's barcode typed fast anywhere on the page (its "/" is part of it), then Enter.
  await offBoxes(page);
  await page.keyboard.type(S.paid + "/" + S.emb.itemId, { delay: 0 });
  await page.keyboard.press("Enter");
  await expect(bar).toContainText("Showing order " + S.paid);
  await expect(page.locator(`.ro-scan-hit:not([data-ro-item="${S.emb.itemId}"])`)).toHaveCount(0);
  await expect(page.locator("#roScan")).not.toBeFocused();
  await page.locator("#roScanAll").click();

  // Someone typing slowly isn't a scanner: nothing happens.
  await offBoxes(page);
  await page.keyboard.type(S.other.slice(0, 4), { delay: 120 });
  await page.waitForTimeout(120);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await expect(bar).toHaveCount(0);
  // …nor a fast burst with Ctrl held.
  await page.keyboard.type(S.other, { delay: 0 });
  await page.keyboard.press("Control+Enter");
  await page.waitForTimeout(300);
  await expect(bar).toHaveCount(0);

  // Any case: a scanner that shifted the letters still finds the order.
  await page.locator("#roScan").fill(S.other.toLowerCase());
  await page.locator("#roScan").press("Enter");
  await expect(bar).toHaveText("Showing order " + S.other + " · Show all");
  await expect(mine).toHaveCount(0);
  await page.locator("#roScanAll").click();

  // Unknown, and not an order number at all.
  await page.locator("#roScan").fill("ZZ-NOPE-404");
  await page.locator("#roScan").press("Enter");
  await expect(toast(page)).toContainText("No order ZZ-NOPE-404");
  await page.locator("#roScan").fill("not an order!");
  await page.locator("#roScan").press("Enter");
  await expect(toast(page)).toContainText("No order not an order!");
  await expect(bar).toHaveCount(0);
  await expect(page).toHaveURL(/#runorder$/);

  // An order with nothing on the Run order (not paid): found in its shop and opened on Orders.
  const found = page.waitForResponse(r => r.url().endsWith("/api/orders") && (r.request().postDataJSON() || {}).action === "findOrder");
  await page.locator("#roScan").fill(S.unpaid.toLowerCase());
  await page.locator("#roScan").press("Enter");
  expect(await (await found).json()).toMatchObject({ status: "ok", orderId: S.unpaid, orgId: S.shop.orgId });
  await expect(toast(page)).toContainText("Order " + S.unpaid + " has nothing on the Run order — opening it on Orders.");
  await expect(page).toHaveURL(new RegExp("#orders/" + S.shop.orgId + "$"));
  await expect(orderRow(page, S.unpaid)).toBeVisible();

  // The server: findOrder without an order number is refused.
  const r = await tryApi(await apiContext("owner"), "findOrder", { orderId: "" });
  expect(r).toMatchObject({ status: 400, data: { status: "error", message: "That isn't an order number." } });
  const nf = await tryApi(await apiContext("production"), "findOrder", { orderId: "ZZ-NOPE-404/3" });
  expect(nf).toMatchObject({ status: 404, data: { status: "error", message: "No order ZZ-NOPE-404." } });
});

test("Run order cards: Open order goes to the order's row on Orders; Print job ticket prints it; Production has both", async ({ page, as }) => {
  await stubPrint(page);
  await openAdmin(page, "runorder");
  const card = page.locator(`[data-ro-order="${S.other}"]`).first();
  await expect(card).toBeVisible();
  const links = card.locator(".ro-links");
  await expect(links.locator(".ro-open-order")).toHaveText("Open order " + S.other);
  await expect(links.locator(".ro-ticket-btn")).toHaveText("Print job ticket");

  await links.locator(".ro-ticket-btn").click();
  await expect(frameBody(page).locator(".jt-title")).toHaveText("Job ticket — order " + S.other);
  await expect.poll(() => printed(page)).toBe(1);
  await expect(frameBody(page).locator(".jt-facts tr", { hasText: "Due" }).locator("td")).toHaveText("12/20/2026");
  expect((await framePrints(page))[0].pageHasPrintout).toBe(false);
  await frameAfterprint(page);
  await expect(printFrame(page)).toHaveCount(0);

  await links.locator(".ro-open-order").click();
  await expect(page).toHaveURL(new RegExp("#orders/" + S.shop.orgId + "$"));
  await expect(orderRow(page, S.other)).toBeVisible();

  // The paid order placed in March: Open order widens the Orders list back to its day.
  await openAdmin(page, "runorder");
  await page.locator(`[data-ro-order="${S.paid}"] .ro-open-order`).first().click();
  await expect(orderRow(page, S.paid)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "From" })).toHaveValue("2026-03-01");

  // The embroidery card has them too.
  await openAdmin(page, "runorder");
  const emb = page.locator(`.run-job-card[data-ro-order="${S.paid}"]`).first();
  await expect(emb.locator(".ro-open-order")).toHaveText("Open order " + S.paid);
  await expect(emb.locator(".ro-ticket-btn")).toBeVisible();

  const pp = await as("production");
  await openAdmin(pp, "runorder");
  const pcard = pp.locator(`[data-ro-order="${S.other}"]`).first();
  await expect(pcard.locator(".ro-open-order")).toBeVisible();
  await expect(pcard.locator(".ro-ticket-btn")).toBeVisible();
});

test("the menu for Admin: Home · Run order · Sales ▾ · Leads ▾ · Manage catalog, the dropdowns, and the phone sheet in the same order", async ({ page }) => {
  await openAdmin(page, "home");
  const row = await rowButtons(page);
  expect(row.slice(0, 2)).toEqual(["home", "runorder"]);
  expect(row.slice(2, 7)).toEqual(["orders", "giftcards", "customers", "quotes", "discounts"]);
  expect(row[7]).toBe("catalog");
  expect(row).not.toContain("campaigns");                   // email isn't set up on this install
  expect((await dropLabels(page)).slice(0, 2)).toEqual(["Sales", "Leads"]);
  expect(await groupItems(page, "Sales")).toEqual(["orders", "giftcards", "customers"]);
  expect(await groupItems(page, "Leads")).toEqual(["quotes", "discounts"]);

  // A dropdown opens on click and shows its pages; choosing one goes there.
  const ordersBtn = nav(page).locator('.admin-nav-row button[data-h="orders"]');
  await expect(ordersBtn).toBeHidden();
  await dropBtn(page, "Sales").click();
  await expect(ordersBtn).toBeVisible();
  await expect(nav(page).locator('.admin-nav-row button[data-h="customers"]')).toBeVisible();
  await dropBtn(page, "Leads").click();                     // one open at a time
  await expect(ordersBtn).toBeHidden();
  await nav(page).locator('.admin-nav-row button[data-h="discounts"]').click();
  await expect(page).toHaveURL(/#discounts$/);
  await expect(dropBtn(page, "Leads")).toHaveClass(/\bactive\b/);

  // The phone: one Menu button, its sheet in the row's order.
  await page.setViewportSize({ width: 375, height: 812 });
  await openAdmin(page, "home");
  await expect(nav(page).locator(".admin-nav-row")).toBeHidden();
  const menu = nav(page).getByRole("button", { name: "Menu" });
  await expect(menu).toBeVisible();
  await menu.click();
  const sheet = nav(page).locator(".admin-nav-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.locator(".admin-nav-sheet-top button")).toHaveText(["Home", "Run order"]);
  const labels = await sheet.locator(".admin-nav-sheet-group > .admin-nav-label").allTextContents();
  expect(labels.slice(0, 2)).toEqual(["Sales", "Leads"]);
  const sheetPages = await sheet.locator("button[data-h]").evaluateAll(els => els.map(e => e.dataset.h));
  expect(sheetPages).toEqual(row);                          // the same pages as the row, in the same order
  expect(await sheet.locator(".admin-nav-sheet-catalog button").allTextContents()).toEqual(["Manage catalog"]);
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(375);
  await sheet.locator('button[data-h="runorder"]').click();
  await expect(page).toHaveURL(/#runorder$/);
  await expect(nav(page).locator(".admin-nav-current")).toHaveText("Run order");
});

test("the menu for Production: Run order right after Home, Sales with what it may open, no Leads; the phone sheet the same", async ({ as }) => {
  const pp = await as("production");
  await openAdmin(pp, "runorder");
  const row = await rowButtons(pp);
  expect(row.slice(0, 2)).toEqual(["home", "runorder"]);
  const sales = await groupItems(pp, "Sales");
  expect(sales).toEqual(["orders", "customers"]);
  expect(row.slice(2, 4)).toEqual(sales);
  expect(await dropLabels(pp)).not.toContain("Leads");
  for (const h of ["giftcards", "quotes", "discounts", "campaigns"]) expect(row).not.toContain(h);
  await pp.setViewportSize({ width: 375, height: 812 });
  await openAdmin(pp, "runorder");
  await nav(pp).getByRole("button", { name: "Menu" }).click();
  const sheet = nav(pp).locator(".admin-nav-sheet");
  await expect(sheet.locator(".admin-nav-sheet-top button")).toHaveText(["Home", "Run order"]);
  expect((await sheet.locator(".admin-nav-sheet-group > .admin-nav-label").allTextContents())[0]).toBe("Sales");
  expect(await sheet.locator("button[data-h]").evaluateAll(els => els.map(e => e.dataset.h))).toEqual(row);
});

test("Discount codes is its own page with no tabs; without email the old #discounts/campaigns link and #campaigns land on it", async ({ page }) => {
  await openAdmin(page, "discounts");
  await expect(page).toHaveTitle(/Discount codes/);
  await expect(page.locator("h1.org-name")).toHaveText("Discount codes");
  await expect(page.locator(".dc-tabs, .dc-tab")).toHaveCount(0);
  await expect(page.locator("#dcPage")).toBeVisible();
  for (const hash of ["discounts/campaigns", "discounts/campaigns/new", "campaigns"]) {
    await openAdmin(page, hash);
    await expect(page).toHaveURL(/#discounts$/);
    await expect(page.locator("h1.org-name")).toHaveText("Discount codes");
  }
});

test("with email ready: Leads → Email campaigns on the first render after sign-in, its own page, and the old links sent there", async ({ page, as, api }) => {
  // This install can't send email; the server's answer to "can it?" is made a yes here (everything else is real).
  const statusAsks = [];
  const emailReady = async (p, asks) => p.route("**/api/orders", (route) => {
    if ((route.request().postDataJSON() || {}).action !== "getCampaignStatus") return route.fallback();
    asks.push(1);
    return route.fulfill({ json: { status: "ok", emailReady: true, desktop: false } });
  });
  await emailReady(page, statusAsks);
  await watchFirstNav(page);
  await openAdmin(page, "home");
  // No dropdown opened: the item is already there, asked once before the menu was first drawn.
  const item = nav(page).locator('.admin-nav-row button[data-h="campaigns"]');
  await expect(item).toBeAttached();
  await expect(item).toBeHidden();
  expect(statusAsks).toHaveLength(1);
  expect(await firstNav(page)).toContain("campaigns");
  expect(await groupItems(page, "Leads")).toEqual(["quotes", "discounts", "campaigns"]);
  await dropBtn(page, "Leads").click();
  await expect(item).toHaveText("Email campaigns");
  await item.click();
  await expect(page).toHaveURL(/#campaigns$/);
  await expect(page).toHaveTitle(/Email campaigns/);
  await expect(page.locator("h1.org-name")).toHaveText("Email campaigns");
  await expect(page.locator("#cmpList")).toBeVisible();
  await expect(page.locator("#cmpBody")).not.toContainText("Loading…");
  await expect(page.locator(".dc-tabs, .dc-tab")).toHaveCount(0);
  expect(statusAsks).toHaveLength(1);                       // once per page load
  // The phone sheet lists it too.
  await page.setViewportSize({ width: 375, height: 812 });
  await nav(page).getByRole("button", { name: "Menu" }).click();
  await expect(nav(page).locator('.admin-nav-sheet button[data-h="campaigns"]')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });

  // The old addresses land on the same page, the address put right.
  await openAdmin(page, "discounts/campaigns");
  await expect(page).toHaveURL(/#campaigns$/);
  await expect(page.locator("h1.org-name")).toHaveText("Email campaigns");
  // A new campaign's editor (its draft saves itself at once and takes its number; it's deleted again here).
  await openAdmin(page, "discounts/campaigns/new");
  await expect(page).toHaveURL(/#campaigns\/(new|\d+)$/);
  await expect(page).toHaveTitle(/New email campaign/);
  await waitIdle(page, 800);
  const draft = /#campaigns\/(\d+)$/.exec(page.url());
  if (draft) await api("deleteCampaign", { id: Number(draft[1]) });
  const missing = await tryApi(await apiContext("owner"), "getCampaign", { id: 987654321 });
  await openAdmin(page, "discounts/campaigns/987654321");
  await expect(page).toHaveURL(/#campaigns\/987654321$/);
  await expect(page.locator(".cust-err")).toHaveText(missing.data.message);
  await expect(page.locator(".admin-hero")).toContainText("Email campaigns");
  // Its script can't be loaded (offline): the page says so.
  await page.route("**/admin-campaigns.js", (route) => route.abort());
  await openAdmin(page, "campaigns");
  await expect(page.locator("h1.org-name")).toHaveText("Email campaigns");
  await expect(page.locator(".admin-empty")).toHaveText("Couldn't load the Email campaigns page. Check your connection and reload the page.");
  await page.unroute("**/admin-campaigns.js");
  // Discount codes keeps its page, with no tabs.
  await openAdmin(page, "discounts");
  await expect(page.locator("h1.org-name")).toHaveText("Discount codes");
  await expect(page.locator(".dc-tabs, .dc-tab")).toHaveCount(0);

  // Production may not see campaigns: no Leads, and the question isn't even asked.
  const pp = await as("production");
  const prodAsks = [];
  await emailReady(pp, prodAsks);
  await openAdmin(pp, "home");
  expect(await rowButtons(pp)).not.toContain("campaigns");
  expect(prodAsks).toHaveLength(0);

  // The Email campaigns switch off: not in the menu (nor asked), and #campaigns is Discount codes.
  await api("updateFeatures", { features: { emailCampaigns: false } });
  try {
    const offAsks = [];
    const p2 = await as("owner");
    await emailReady(p2, offAsks);
    await openAdmin(p2, "home");
    expect(await groupItems(p2, "Leads")).toEqual(["quotes", "discounts"]);
    await openAdmin(p2, "campaigns");
    await expect(p2).toHaveURL(/#discounts$/);
    expect(offAsks).toHaveLength(0);
  } finally { await api("updateFeatures", { features: { emailCampaigns: saved.features.emailCampaigns !== false } }); }
});

test("without email: no Email campaigns in Leads at sign-in nor after the dropdown asks again", async ({ page }) => {
  const asks = [];
  page.on("request", (r) => { if (r.url().endsWith("/api/orders") && (r.postDataJSON() || {}).action === "getCampaignStatus") asks.push(r); });
  await openAdmin(page, "home");
  expect(asks.length).toBe(1);
  expect(await groupItems(page, "Leads")).toEqual(["quotes", "discounts"]);
  await dropBtn(page, "Leads").click();
  await waitIdle(page);
  expect(await groupItems(page, "Leads")).toEqual(["quotes", "discounts"]);
  expect(asks.length).toBe(1);                               // a no is remembered for the page load
});

test("the shop form's Net 30 tick: only with Global Net 30 on; unticked keeps the shop off Net 30, ticked again lets it back, other keys kept", async ({ page, api }) => {
  const orgOf = async () => (await api("listOrgsAdmin")).orgs.find(o => o.orgId === S.shop.orgId);
  const editShop = async () => {
    await openAdmin(page, "catalog/orgs/" + S.shop.orgId + "/edit");
    await expect(page.getByRole("heading", { name: "Shop settings", level: 2 })).toBeVisible();
  };
  const tick = page.getByRole("checkbox", { name: "Net 30 (with a PO)" });
  const saveShop = async () => {
    const sent = page.waitForRequest(r => r.url().endsWith("/api/orders") && (r.postDataJSON() || {}).action === "updateOrg");
    await page.getByRole("button", { name: "Save changes" }).click();
    const body = (await sent).postDataJSON();
    await waitIdle(page);
    return body;
  };
  await api("saveGlobalSettingsAll", { settings: { payments: { ...saved.payments, net30: false } } });
  expect((await api("listOrgsAdmin")).globalNet30).toBe(false);
  await editShop();
  await expect(page.getByRole("checkbox", { name: "Check" })).toBeVisible();
  await expect(tick).toHaveCount(0);
  let body = await saveShop();
  expect(body.enabledPayments).not.toHaveProperty("net30");
  expect((await orgOf()).enabledPayments).toMatchObject({ giftCard: true });      // a key the form doesn't send is kept

  await api("saveGlobalSettingsAll", { settings: { payments: { ...saved.payments, net30: true } } });
  expect((await api("listOrgsAdmin")).globalNet30).toBe(true);
  expect((await api("getOrders", { org: S.shop.orgId })).net30.allowed).toBe(true);
  await editShop();
  await expect(tick).toBeChecked();                          // never set for this shop: on
  await tick.uncheck();
  body = await saveShop();
  expect(body.enabledPayments).toMatchObject({ net30: false });
  expect((await orgOf()).enabledPayments).toMatchObject({ net30: false, giftCard: true, check: true });
  expect((await api("getOrders", { org: S.shop.orgId })).net30.allowed).toBe(false);
  await editShop();
  await expect(tick).not.toBeChecked();
  await tick.check();
  body = await saveShop();
  expect(body.enabledPayments).toMatchObject({ net30: true });
  expect((await orgOf()).enabledPayments).toMatchObject({ net30: true, giftCard: true });
  expect((await api("getOrders", { org: S.shop.orgId })).net30.allowed).toBe(true);

  // A server that doesn't say (listOrgsAdmin without globalNet30): the tick shows once an Orders list said this shop's
  // orders may go on Net 30, and not before.
  await page.route("**/api/orders", async (route) => {
    if ((route.request().postDataJSON() || {}).action !== "listOrgsAdmin") return route.fallback();
    const res = await route.fetch();
    const json = await res.json();
    delete json.globalNet30;
    return route.fulfill({ response: res, json });
  });
  await editShop();
  await expect(page.getByRole("checkbox", { name: "Check" })).toBeVisible();
  await expect(tick).toHaveCount(0);
  await openAdmin(page, "orders/" + S.shop.orgId);
  await expect(orderRow(page, S.unpaid)).toBeVisible();
  await page.evaluate((h) => { location.hash = h; }, "catalog/orgs/" + S.shop.orgId + "/edit");
  await expect(page.getByRole("heading", { name: "Shop settings", level: 2 })).toBeVisible();
  await expect(tick).toBeChecked();
  await page.unroute("**/api/orders");
  await api("saveGlobalSettingsAll", { settings: { payments: { ...saved.payments, net30: saved.payments.net30 === true } } });
});

test("straight after sign-in with DTF off: Transfers is in Inventory while a transfer has stock, and not when none is left", async ({ page, api }) => {
  S.transferId = (await api("saveTransfer", { transfer: { name: uniq("Example Crest Transfer") } })).id;
  await api("receiveTransferSheet", { rows: [{ transferId: S.transferId, count: 6, pctOfSheet: 100 }], total: 12, receivedAt: new Date().toISOString().slice(0, 10), vendor: "", vendorRef: "", paidPersonally: true });
  const transfers = nav(page).locator('.admin-nav-row button[data-h="transfers"]');
  // DTF on: Transfers is there as always.
  await openAdmin(page, "home");
  await expect(transfers).toBeAttached();

  await api("updateDecorationSettings", { types: saved.deco.types.filter(t => t !== "dtf").length ? saved.deco.types.filter(t => t !== "dtf") : ["embroidery"], pricing: saved.deco.pricing });
  expect((await api("getDecorationSettings")).transferStockLeft).toBe(true);
  // Signed in again (a fresh page load), no dropdown opened: the menu already has Transfers, in Inventory.
  await watchFirstNav(page);
  const asked = [];
  page.on("request", (r) => { if (r.url().endsWith("/api/orders") && (r.postDataJSON() || {}).action === "getDecorationSettings") asked.push(r); });
  await openAdmin(page, "home");
  await expect(transfers).toBeAttached();
  await expect(transfers).toBeHidden();
  expect(await firstNav(page)).toContain("transfers");
  expect(asked.length).toBeGreaterThanOrEqual(1);
  const inventory = nav(page).locator(".admin-nav-row > .admin-nav-group", { has: page.locator('button[data-h="transfers"]') }).locator(":scope > .admin-nav-drop");
  await expect(inventory).toHaveText("Inventory");
  await inventory.click();
  await transfers.click();
  await expect(page).toHaveURL(/#transfers/);

  // No transfer left in stock (the server's answer): no Transfers with DTF off.
  await page.route("**/api/orders", async (route) => {
    if ((route.request().postDataJSON() || {}).action !== "getDecorationSettings") return route.fallback();
    const res = await route.fetch();
    const json = await res.json();
    return route.fulfill({ response: res, json: { ...json, transferStockLeft: false } });
  });
  await openAdmin(page, "home");
  expect(await firstNav(page)).not.toContain("transfers");
  await expect(nav(page).locator('.admin-nav-row button[data-h="blanks"], .admin-nav-row button[data-h="inventory"]').first()).toBeAttached();
  await expect(transfers).toHaveCount(0);
  await page.unroute("**/api/orders");
  await api("updateDecorationSettings", { types: saved.deco.types, pricing: saved.deco.pricing });
});
