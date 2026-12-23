// The books' screens keep what was typed and do each thing once, on a slow connection too:
//
// - Accounts & money: a double click on Add records one entry; saving one account row leaves the other rows' and the
//   other forms' typing where it was; an empty opening balance is refused, not saved as 0.
// - Reconcile: Create… and Match… stay open, with everything typed, until the server has said yes, and say why when it
//   says no; a line matched to an entry dated in another month doesn't stop the month from being reconciled.
// - Expenses: the statement import lists every row of the file it can't read, and Business use of 0 or nothing is refused.
// - Email campaigns: an email written as HTML is shown in a frame of its own, so its scripts, forms, styles and
//   redirects can't touch the admin page.
//
// It makes its own accounts and dates its entries in March 2020, which no other spec uses; it closes only that month
// and reopens it.
import { test, expect, toast, uniq, slug, apiContext, callApi, waitIdle, openAdmin } from "../fixtures.mjs";
import { freshAdmin } from "../lib/money.mjs";

test.describe.configure({ mode: "serial" });

const MONTH = "2020-03";
const reopen = async (api) => { const { periods } = await api("listClosedPeriods"); if (periods.some((p) => p.month === MONTH)) await api("reopenPeriod", { month: MONTH }); };
test.afterAll(async () => {
  const ctx = await apiContext("owner");
  try { await reopen((a, b) => callApi(ctx, a, b)); } finally { await ctx.dispose(); }
});
async function makeAccount(api, name, openingBalance = 0) {
  const { accounts } = await api("saveAccount", { account: { name, type: "checking", openingBalance, openingDate: "2020-01-01" } });
  return accounts.find((x) => x.name === name).id;
}
// Holds every answer to `action` back for a moment, and counts how often it was asked.
async function slow(page, action, ms = 700) {
  const asked = [];
  await page.route("**/api/orders", async (route) => {
    if (((route.request().postDataJSON && route.request().postDataJSON()) || {}).action !== action) return route.fallback();
    asked.push(route.request().postDataJSON());
    await new Promise((r) => setTimeout(r, ms));
    return route.fallback();
  });
  return asked;
}
async function openReconcile(page, accountName) {
  await freshAdmin(page, "reconcile");
  await page.locator("#rcAccount").selectOption({ label: accountName });
  await expect(page.locator("#rcBody")).toContainText("Import statement CSV — " + accountName);
  await waitIdle(page);
  await page.locator("#rcMonth").fill(MONTH);
  await expect(page.locator("#rcBody")).toContainText(new RegExp("ending balance \\(" + MONTH));
  await waitIdle(page);
}
const row = (page, id) => page.locator(`#mnBody tr[data-acc="${id}"]`);

test("Accounts & money: a double click records one entry, and saving one thing keeps what is typed in the others", async ({ page, api }) => {
  const one = uniq("Test Till"), two = uniq("Test Vault");
  const oneId = await makeAccount(api, one, 10), twoId = await makeAccount(api, two, 20);
  await freshAdmin(page, "money");
  await expect(row(page, oneId)).toBeVisible();

  // Typed in five places; then an income entry is added with a double click on a slow connection.
  const note = "Repair for a neighbor " + slug("inc");
  await row(page, oneId).locator('[data-f="openingBalance"]').fill("111.25");
  await row(page, twoId).locator('[data-f="openingBalance"]').fill("222.5");
  await row(page, "new").locator('[data-f="name"]').fill("Half typed account");
  const owner = page.locator('.mn-form[data-kind="owner"]'), income = page.locator('.mn-form[data-kind="income"]');
  await owner.locator('[data-f="amount"]').fill("75");
  await income.locator('[data-f="description"]').fill(note);
  await income.locator('[data-f="amount"]').fill("12.34");
  const asked = await slow(page, "saveMoneyEntry");
  await income.getByRole("button", { name: "Add" }).dblclick();
  await expect(toast(page)).toContainText("Saved.");
  await waitIdle(page);
  expect(asked).toHaveLength(1);
  const y = new Date().getFullYear();
  const { income: list } = await api("listMoney", { dateFrom: `${y}-01-01`, dateTo: `${y}-12-31` });
  expect(list.filter((x) => x.description === note)).toHaveLength(1);
  await expect(income.locator('[data-f="amount"]')).toHaveValue("");             // the one saved starts empty again
  await expect(row(page, oneId).locator('[data-f="openingBalance"]')).toHaveValue("111.25");
  await expect(row(page, twoId).locator('[data-f="openingBalance"]')).toHaveValue("222.5");
  await expect(row(page, "new").locator('[data-f="name"]')).toHaveValue("Half typed account");
  await expect(owner.locator('[data-f="amount"]')).toHaveValue("75");

  // One row saved: the other row's balance is still there to save, and then saves.
  await row(page, oneId).getByRole("button", { name: "Save" }).click();
  await expect(toast(page)).toContainText("Account saved.");
  await waitIdle(page);
  await expect(row(page, twoId).locator('[data-f="openingBalance"]')).toHaveValue("222.5");
  await row(page, twoId).getByRole("button", { name: "Save" }).click();
  await waitIdle(page);
  await expect.poll(async () => (await api("listAccounts")).accounts.find((a) => a.id === twoId).openingBalance).toBe(222.5);
  expect((await api("listAccounts")).accounts.find((a) => a.id === oneId).openingBalance).toBe(111.25);

  // Emptied, an opening balance is asked for; the button can be pressed again.
  await row(page, oneId).locator('[data-f="openingBalance"]').fill("");
  await row(page, oneId).getByRole("button", { name: "Save" }).click();
  await expect(page.locator("#mnErr")).toContainText("Enter the opening balance");
  await expect(row(page, oneId).getByRole("button", { name: "Save" })).toBeEnabled();
  expect((await api("listAccounts")).accounts.find((a) => a.id === oneId).openingBalance).toBe(111.25);
});

test("Reconcile: Create and Match stay open until the server says yes, and a month matched across months can be reconciled", async ({ page, api }) => {
  const name = uniq("Test Bank"), id = await makeAccount(api, name, 100), tag = slug("ln");
  const fee = "BANK FEE " + tag, late = "THREAD ORDER " + tag;
  await api("importStatement", { accountId: id, lines: [{ date: MONTH + "-05", description: fee, amount: -12 }, { date: MONTH + "-09", description: late, amount: -30 }] });
  const { categories } = await api("listExpenseCategories");
  // In the books on April 6, on the bank's statement in March; and one that doesn't fit any line.
  for (const [d, amount, what] of [["2020-04-06", 30, "Thread"], [MONTH + "-08", 7, "Needles"]])
    await api("saveExpense", { expense: { date: d, description: what + " " + tag, categoryId: categories[0].id, amount, accountId: id } });
  await openReconcile(page, name);
  const line = (d) => page.locator("#rcBody tr", { hasText: d });

  // Create…, with no category, then refused because the month is closed: everything typed is still there each time.
  await api("closePeriod", { month: MONTH });
  await line(fee).getByRole("button", { name: "Create…" }).click();
  const dlg = page.getByRole("dialog", { name: "Record this statement line" });
  await dlg.getByLabel("It's a").selectOption("expense");
  // The description has the window's width: a bank's own wording is long. It still does after another kind hid it.
  const wide = async () => (await dlg.locator("#rccDesc").boundingBox()).width / (await dlg.locator("#rccExtra").boundingBox()).width;
  expect(await wide()).toBeGreaterThan(0.95);
  await dlg.getByLabel("It's a").selectOption("blanks");
  await expect(dlg.locator("#rccDesc")).toBeHidden();
  await dlg.getByLabel("It's a").selectOption("expense");
  expect(await wide()).toBeGreaterThan(0.95);
  await dlg.locator("#rccDesc").fill("Monthly fee, typed by hand");
  await dlg.getByRole("button", { name: "Create & match" }).click();
  await expect(dlg.getByRole("alert")).toHaveText("Choose a category.");
  await dlg.getByLabel("Category").selectOption(String(categories[0].id));
  const asked = await slow(page, "createFromStatementLine");
  await dlg.getByRole("button", { name: "Create & match" }).dblclick();
  await expect(dlg.getByRole("alert")).toContainText("March 2020 is closed");
  await expect(dlg.locator("#rccDesc")).toHaveValue("Monthly fee, typed by hand");
  await expect(dlg.getByLabel("Category")).toHaveValue(String(categories[0].id));
  expect(asked).toHaveLength(1);
  await api("reopenPeriod", { month: MONTH });
  await dlg.getByRole("button", { name: "Create & match" }).click();
  await expect(dlg).toBeHidden();
  await waitIdle(page);
  await expect(page.locator("#rcBody")).toContainText("On the statement, not in the books — 1");

  // Match…: nothing ticked, then entries that don't add up, then the right one, dated in April.
  await line(late).getByRole("button", { name: "Match…" }).click();
  const m = page.getByRole("dialog", { name: "Match statement line" });
  await m.getByRole("button", { name: "Match", exact: true }).click();
  await expect(m.getByRole("alert")).toHaveText("Tick at least one entry.");
  await m.getByRole("checkbox", { name: /Needles/ }).check();
  await m.getByRole("button", { name: "Match", exact: true }).click();
  await expect(m.getByRole("alert")).not.toHaveText("");
  await expect(m.getByRole("alert")).not.toHaveText("Tick at least one entry.");
  await expect(m.getByRole("checkbox", { name: /Needles/ })).toBeChecked();
  await m.getByRole("checkbox", { name: /Needles/ }).uncheck();
  await m.getByRole("checkbox", { name: /Thread/ }).check();
  await m.getByRole("button", { name: "Match", exact: true }).click();
  await expect(m).toBeHidden();
  await waitIdle(page);
  const rec = await api("getReconciliation", { accountId: id, month: MONTH });
  expect(rec.expectedStatementBalance).toBe(58);            // 100 − 12 − 30: what the bank's statement ends on
  expect(rec.lines.map((l) => l.status)).toEqual(["matched", "matched"]);
  await api("reconcileMonth", { accountId: id, month: MONTH, statementBalance: 58 });
});

test("Expenses: the import names every row it can't read, and Business use of 0 is refused", async ({ page, api }) => {
  await freshAdmin(page, "expenses");
  await waitIdle(page);
  const tag = slug("exp");
  await page.locator("#expDesc").fill("Phone " + tag);
  await page.locator("#expAmount").fill("40");
  const { categories } = await api("listExpenseCategories");
  await page.locator("#expCat").selectOption(String(categories[0].id));
  for (const bad of ["0", "", "12.5", "101"]) {
    await page.locator("#expBiz").fill(bad);
    await page.locator("#expSave").click();
    await expect(page.locator("#expFormErr"), "business use " + (bad || "empty")).toContainText("Business use is a whole number from 1 to 100.");
  }
  const has = async () => (await api("listExpenses", { dateFrom: "2020-01-01", dateTo: "2099-12-31" })).expenses.filter((e) => e.description === "Phone " + tag);
  expect(await has()).toHaveLength(0);
  await page.locator("#expBiz").fill("60");
  await page.locator("#expSave").click();
  await expect.poll(async () => (await has()).map((e) => e.businessUsePct)).toEqual([60]);

  await page.locator("#expImportBtn").click();
  const csv = ["Date,Description,Amount", `${MONTH}-02,GOOD ONE ${tag},10.00`, "02/30/2020,NO SUCH DAY,5.00", "soon,NOT A DATE,6.00", `${MONTH}-03,NOT A NUMBER,abc`, `${MONTH}-04,NO AMOUNT,`, `${MONTH}-05,GOOD TWO ${tag},11.00`, ""].join("\r\n");
  await page.locator("#eiFile").setInputFiles({ name: "card.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  const left = page.locator("#eiLeft");
  await expect(left).toContainText("3 rows can't be read: the date or the amount");
  await expect(left).toContainText("1 row with no amount, or $0");
  for (const t of ["02/30/2020 · NO SUCH DAY · 5.00", "soon · NOT A DATE · 6.00", MONTH + "-03 · NOT A NUMBER · abc", MONTH + "-04 · NO AMOUNT"]) await expect(left).toContainText(t);
  await expect(page.locator("#eiReviewBtn")).toHaveText("Review 2 expenses");
});

test("Email campaigns: an email written as HTML can't act on the admin page", async ({ page, csp }) => {
  // What someone with campaign rights could write to get past the cleaning (campaign-render.js cleanRaw): a redirect, a
  // style for the whole page, a script, and a fake sign-in laid over everything.
  const html = `<h1>Spring sale</h1><sc onx=''ript>window.top.__hacked=1</sc onx=''ript><img/src="x"/onerror="window.top.__hacked=2">
    <st onx=''yle>.admin-panel{display:none!important}</st onx=''yle>
    <div id="fake" style="position:fixed;inset:0;z-index:999999;background:#fff"><b>Your session ended</b> <a id="fakeLink" href="https://example.com/y" target="_top">Sign in again</a></div>
    <m onx=''eta http-equiv="refresh" content="1;url=https://example.com/stolen">`;
  const campaign = (status) => ({ id: 7, name: "Spring sale", subject: "Spring sale", preheader: "", theme: "classic", status, design: { html }, audience: { kind: "all" }, discount: { mode: "none" },
    counts: { total: 1, sent: 1, queued: 0, sending: 0, failed: 0, skipped: 0 }, scheduledAt: "", startedAt: status === "sent" ? "2026-01-02T00:00:00Z" : "", canSend: true });
  let status = "sent";
  await page.route("**/api/orders", (route) => {
    const a = (route.request().postDataJSON() || {}).action;
    if (a === "getCampaignStatus") return route.fulfill({ json: { status: "ok", emailReady: true, desktop: false } });
    if (a === "getCampaign") return route.fulfill({ json: { status: "ok", campaign: campaign(status) } });
    return route.fallback();
  });
  const away = [];
  page.on("request", (r) => { if (/example\.com/.test(r.url())) away.push(r.url()); });
  const safe = async (where) => {
    const frame = page.locator(where + " iframe.cmp-frame");
    await expect(frame).toBeVisible();
    expect(await frame.getAttribute("sandbox")).toBe("");
    const inside = page.frameLocator(where + " iframe.cmp-frame");
    await expect(inside.locator("h1")).toHaveText("Spring sale");                          // it is still shown as it will look
    await inside.locator("#fakeLink").click();
    await page.waitForTimeout(1800);                                                       // longer than its redirect waits
    expect(await page.evaluate(() => window.__hacked)).toBeUndefined();
    expect(new URL(page.url()).hash).toMatch(/^#campaigns\/7/);
    await expect(page.locator(".admin-panel.cmp-page")).toBeVisible();                     // its styles stay in its frame
    expect(await page.evaluate(() => !document.querySelector("#fake"))).toBe(true);        // and so does what it lays over the page
    await expect(page.locator(".admin-topnav, nav").first()).toBeVisible();
    expect(away).toEqual([]);
  };
  await openAdmin(page, "home");
  await page.evaluate(() => { location.hash = "campaigns/7"; });
  await safe("#cmpPreview");
  status = "draft";
  await page.evaluate(() => { location.hash = "campaigns"; });
  await page.evaluate(() => { location.hash = "campaigns/7"; });
  await expect(page.locator("#cmpEd")).toBeVisible();
  await page.locator('#cmpEd [data-step="design"]').click();
  await safe("#cmpCanvas");
  // The browser refused the email's redirect because its frame is sandboxed, and nothing of the page's own was refused.
  expect(csp.filter((x) => /Refused to execute the redirect .* document is sandboxed/.test(x))).toHaveLength(2);
  expect(csp.filter((x) => !/redirect|script-src|sandboxed|inline/i.test(x))).toEqual([]);
  csp.length = 0;
});
