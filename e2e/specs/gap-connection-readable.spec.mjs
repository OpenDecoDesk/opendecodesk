// Every word on Settings → Website connection can be read: at least 4.5:1 (3:1 when large) against what is behind it,
// measured in the browser (lib/contrast.mjs). The page is a white card on the dark page, and once had no text color of its
// own, so its words were cream on white. The connection's warning, under the menu, stands on the dark page instead.
// The answers about the connection are made here (nothing is paired, and the server isn't asked), so the desktop program's
// screens and the ones in the middle of a move can be opened too. window.oddDesktop stands in for the desktop program.
import { test, expect, openAdmin, ADMIN } from "../fixtures.mjs";
import { faintText } from "../lib/contrast.mjs";

// Playwright hides every scroll bar in a headless browser; one test here is about them.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const NOW = new Date().toISOString(), LATER = Date.now() + 3600_000, SITE = "https://shop.example.test";
const web = { side: "web", health: {} }, desk = { side: "desktop", health: {}, minutes: 0 };
const summary = { through: 12, after: 0, shops: 1, products: 2, orders: 3, payments: 4, files: 5, totals: { salesCents: 1000 }, warnings: ["Check the totals."], more: true };
const approval = { id: "a1", device: "Front counter", origin: SITE, code: "ABCD-1234", url: SITE + "/#exchange", expires: LATER };
const report = { ready: true, conflicts: [], counts: { shops: 1, orders: 3 }, estimatedPauseMs: 60000, links: [{ customer: "Casey Customer", kind: "quote", id: "Q1" }],
  backup: { at: NOW }, webBackup: { at: NOW }, warnings: ["A warning to read."], totals: { salesCents: 1000 } };
const during = (state) => ({ state: { ...desk, paired: true }, guide: { active: true, approval, state: { automatic: true, ...state } } });
const paired = { ...desk, paired: true, pinned: true, remoteUrl: SITE, minutes: 5, code: "ABCD-1234", cursor: 12, acknowledged: 3, lastSync: NOW,
  receipts: [{ importedAt: NOW, actor: "Pat", throughSeq: 12, summary: JSON.stringify(summary) }], requests: [{ orderId: "A-1", message: "Please check", requestId: "r1" }, { orderId: "A-2", message: "Card", requestId: "gift/1" }] };
const webPaired = { ...web, paired: true, code: "ABCD-1234", cursor: 3, acknowledged: 12, health: { lastContact: NOW }, deferred: [{ type: "refund", ref: "re_1", eventId: "evt_1" }] };
const proposal = { device: "Front counter", code: "ABCD-1234", business: "Example Club", shops: [{ name: "Example Club", orgId: "club" }], expires: LATER, scope: "s" };

// name, the made-up answers, the view, and words that say the screen is there.
const SCREENS = [
  ["desktop: connect", { state: desk }, "home", "Website address"],
  ["desktop: waiting for approval", { state: { ...desk, paired: true }, guide: { approval } }, "home", "Open approval page"],
  ["desktop: backing up", during({}), "home", "Checking backups"],
  ["desktop: a large backup", during({ phase: "backup", backupWarning: { bytes: 5e8, parts: 9000 } }), "home", "Large website backup"],
  ["desktop: a choice to make", during({ phase: "practice", conflicts: ["Choose an account."], assignments: [{ name: "Cash", choices: [{ id: 1, name: "Till" }] }] }), "home", "Your attention is needed"],
  ["desktop: before connecting", during({ phase: "ready", report: { ready: false, conflicts: ["Close the month."] } }), "home", "Before connecting"],
  ["desktop: ready to connect", during({ phase: "ready", report, destinations: [{ source: "Cash", name: "Till" }] }), "home", "Ready to connect"],
  ["desktop: records verified", during({ phase: "verified" }), "home", "Records verified"],
  ["desktop: interrupted", { ...during({ phase: "transfer", finishApproved: true }), next: "Something went wrong." }, "home", "Connection interrupted"],
  ["desktop: cancelled by the website", during({ phase: "cancelled" }), "home", "The website cancelled this connection."],
  ["desktop: files", { state: desk }, "manual", "Prepare the desktop"],
  ["desktop: connected", { state: paired }, "home", "Sync history"],
  ["desktop: needs attention", { state: { ...paired, historyWarning: "Sync stopped.", stockRecovery: 2, health: { warning: "Sync stopped.", restoredAt: NOW } } }, "home", "Republish verified stock"],
  ["desktop: settings", { state: paired }, "settings", "Save schedule"],
  ["desktop: history", { state: paired }, "history", "Latest imports"],
  ["desktop: requests", { state: paired }, "requests", "Apply gift card"],
  ["desktop: advanced", { state: paired }, "advanced", "Exchange status"],
  ["desktop: advanced, after a restore", { state: { ...paired, health: { restoredAt: NOW } } }, "advanced", "Replace the previous computer"],
  ["desktop: connected, files", { state: paired }, "manual", "Import online orders"],
  ["web: not connected", { state: web }, "home", "Start from Website connection in the desktop app."],
  ["web: files", { state: web }, "manual", "Migrate an existing business"],
  ["web: approve", { state: web, info: { proposal } }, "home", "Approve connection"],
  ["web: an approval in use", { state: web, info: { id: "a1", device: "Front counter", active: true, expires: LATER } }, "home", "Desktop authorization"],
  ["web: interrupted", { state: { ...web, paired: true, staged: true, guided: true }, info: { id: "a1", device: "Front counter", resumable: true } }, "home", "Interrupted migration"],
  ["web: paused", { state: { ...web, paired: true, staged: true, guided: true, health: { warning: "The desktop has been quiet." } } }, "home", "Online ordering is paused"],
  ["web: revoked", { state: { ...web, paired: true, revoked: true } }, "home", "This connection was revoked"],
  ["web: connected", { state: webPaired }, "home", "Request a change"],
  ["web: request a change", { state: webPaired }, "requests", "Send with next exchange"],
  ["web: advanced", { state: webPaired }, "advanced", "Revoke device"],
  ["web: connected, files", { state: webPaired }, "manual", "Export for desktop"],
  ["web: the answer failed", { fail: "Could not read the connection." }, "home", "Could not load the connection."],
];

// Answers the page's questions about the connection from `now.is`; everything else goes to the server.
const answers = async (page, now, side) => {
  await page.route("**/api/orders", async (route) => {
    const body = route.request().postDataJSON() || {}, s = now.is;
    if (body.action === "listOrgs" && side) {
      const res = await route.fetch();
      return route.fulfill({ response: res, json: { ...(await res.json()), splitSide: side } });
    }
    if (body.action !== "hybridExchange") return route.fallback();
    const no = (message) => route.fulfill({ json: { status: "error", message } });
    if (s.fail) return no(s.fail);
    if (body.op === "guideNext" && s.next) return no(s.next);
    if (["guideNext", "guidePractice", "approvalPoll"].includes(body.op)) return;   // still working: never answered
    const data = { status: s.state, guideStatus: s.guide || {}, approvalInfo: s.info || {}, approvalReplaceStatus: {}, ...s.also }[body.op];
    return data ? route.fulfill({ json: { status: "ok", ...data } }) : no("Not answered in this test: " + body.op);
  });
};

for (const width of [1280, 375]) {
  test(`Website connection at ${width} px: every screen can be read`, async ({ page }) => {
    const now = { is: { state: web } };
    await answers(page, now);
    await page.setViewportSize({ width, height: 800 });
    await openAdmin(page, "exchange");
    const card = page.locator("#app > section");
    await expect(card).toContainText("Start from Website connection in the desktop app.");
    await page.evaluate(() => {
      window.oddDesktop = { hybridWorkspace: async () => ({}), computerName: async () => "Front counter", backUp() {}, checkHybrid() {},
        backupStatus: async () => ({ daily: { lastAt: "", failed: true } }), dailyBackup: async () => ({}) };
    });
    for (const [name, is, view, words] of SCREENS) {
      now.is = is;
      await page.evaluate((v) => { void window.renderExchange_(document.getElementById("app"), v); }, view);
      await expect.soft(card, name).toContainText(words, { timeout: 5_000 });
      await page.evaluate(() => document.querySelectorAll("#app details").forEach(d => { d.open = true; }));
      expect.soft(await faintText(page, "#app"), name).toEqual([]);
    }
  });
}

// The card scrolls and the page doesn't, whatever is opened in it: one part, the last one, or all of them.
for (const [width, height] of [[1280, 900], [375, 700]]) {
  test(`Website connection at ${width} px: the card scrolls, never the page`, async ({ page }) => {
    test.slow();   // a dozen screens
    const many = Array.from({ length: 60 }, (_, i) => i + 1), long = many.map(i => "Line " + i), now = { is: { state: web } };
    await answers(page, now);
    await page.setViewportSize({ width, height });
    await openAdmin(page, "exchange");
    await page.evaluate(() => { window.oddDesktop = { hybridWorkspace: async () => ({}) }; });
    const card = page.locator("#app > section.conn-card");
    const press = (name) => card.getByRole("button", { name }).click();
    const show = async (is, view, words) => {
      now.is = is;
      await page.evaluate((v) => { void window.renderExchange_(document.getElementById("app"), v); }, view);
      await expect(card).toContainText(words);
    };
    const size = () => page.evaluate(() => {
      const c = document.querySelector("#app > section"), r = c.getBoundingClientRect(), doc = document.scrollingElement;
      return { page: doc.scrollHeight - window.innerHeight, moved: window.scrollY, inside: r.top >= 0 && r.bottom <= window.innerHeight, bar: c.offsetWidth - c.clientWidth - 2,
        hidden: c.scrollHeight - c.clientHeight, left: Math.round(c.scrollHeight - c.clientHeight - c.scrollTop), sideways: c.scrollWidth - c.clientWidth,
        within: [...c.querySelectorAll("*")].filter(e => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1).length };
    });
    // `last` is what stands at the very end of the card.
    const scrolls = async (what, last) => {
      const at = await size();
      expect(at, what).toMatchObject({ page: 0, moved: 0, inside: true, bar: 12, sideways: 0, within: 0 });
      expect(at.hidden, what + ": more than fits").toBeGreaterThan(100);
      await card.hover();
      await page.mouse.wheel(0, 40000);
      await expect.poll(async () => (await size()).left, what + ": to its end").toBeLessThan(2);
      await expect(last, what).toBeInViewport({ ratio: 0.9 });
      expect(await size(), what + ": at its end").toMatchObject({ page: 0, moved: 0, inside: true });
    };
    const open = (text) => card.locator("summary", { hasText: text }).click();
    const button = (name) => card.getByRole("button", { name });

    // Three imports: only the last one open, then all of them.
    const receipt = (n) => ({ ...paired.receipts[0], throughSeq: n, summary: JSON.stringify({ ...summary, warnings: [...long, "End of " + n] }) });
    const history = { state: { ...paired, receipts: [receipt(31), receipt(32), receipt(33)] } };
    await show(history, "history", "Latest imports");
    expect(await size(), "nothing open: no bar, no scrolling").toMatchObject({ page: 0, inside: true, bar: 0, hidden: 0 });
    await open("position 33");
    await scrolls("the last import open", card.getByText("End of 33"));
    await show(history, "history", "Latest imports");
    for (const n of [31, 32, 33]) await open("position " + n);
    await scrolls("three imports open", card.getByText("End of 33"));
    for (const n of [31, 32]) { await card.getByText("End of " + n).scrollIntoViewIfNeeded(); await expect(card.getByText("End of " + n)).toBeInViewport(); }
    // The keyboard too.
    await card.focus();
    await page.keyboard.press("Home");
    await expect.poll(() => card.evaluate(c => c.scrollTop)).toBe(0);
    await page.keyboard.press("End");
    await expect.poll(async () => (await size()).left).toBeLessThan(2);

    await show(during({ phase: "ready", report: { ...report, links: many.map(i => ({ customer: "Customer " + i, kind: "quote", id: "Q" + i })) } }), "home", "Ready to connect");
    await open("View details");
    await scrolls("View details", button("Restore previous setup"));
    await show(during({ phase: "practice", conflicts: long }), "home", "Your attention is needed");
    await scrolls("a choice to make", button("Cancel"));
    await show(during({ phase: "ready", report: { ready: false, conflicts: long } }), "home", "Before connecting");
    await scrolls("before connecting", button("Restore previous setup"));
    await show({ state: { ...webPaired, deferred: many.map(i => ({ type: "refund", ref: "re_" + i })) } }, "home", "Stripe events to verify");
    await open("Stripe events to verify");
    await scrolls("Stripe events", button("Advanced"));
    await show({ state: web, info: { proposal: { ...proposal, shops: many.map(i => ({ name: "Club " + i, orgId: "club" + i })) } } }, "home", "60 online shops");
    await open("60 online shops");
    await scrolls("online shops", button("Cancel"));
    await show({ state: desk, also: { assess: { zone: "UTC", conflicts: long, counts: { orders: 3 }, totals: { salesCents: 1000 } } } }, "manual", "Check before transferring");
    await open("Check before transferring");
    await press("Analyze this installation");
    await expect(card).toContainText("Line 60");
    await scrolls("the analysis", button("Prepare pairing file"));
    await show({ state: { ...paired, pinned: false }, also: { preview: { summary: { ...summary, warnings: long, packageId: "p1" } } } }, "manual", "Import online orders");
    await card.getByLabel("Web package").setInputFiles({ name: "orders.oddexchange", mimeType: "application/json", buffer: Buffer.from("{}") });
    await press("Preview import");
    await expect(card).toContainText("Line 60");
    await scrolls("an import's preview", button("Import and record receipt"));
    await show({ state: webPaired, also: { export: { summary: { ...summary, warnings: long }, file: {} } } }, "manual", "Export for desktop");
    await press("Prepare export");
    await expect(card).toContainText("Line 60");
    await scrolls("an export", button("Apply receipt and status"));

    // The comparison adds to its list: what came of it stands over the new ones, and both are brought into view.
    const compare = (from, next) => ({ compare: { issues: many.map(i => ({ area: "orders", ref: "R" + (from + i), missing: "desktop" })), next } });
    await show({ state: paired, also: compare(0, { area: "payments" }) }, "advanced", "Exchange status");
    await press("Compare records");
    const outcome = page.getByText("on this page.");
    await expect(outcome).toHaveText("60 differences on this page. Choose Compare again to continue with payments.");
    await expect(outcome).toBeInViewport();
    await expect(card.getByText("· R1 —")).toBeInViewport();
    now.is.also = compare(100, null);
    await press("Compare records");
    await expect(outcome).toHaveText("60 differences on this page. Comparison complete. A match does not restore missing checkpoints.");
    await expect(outcome).toBeInViewport();
    await expect(card.getByText("· R101 —")).toBeInViewport();
    await scrolls("the comparison", button("Compare records"));
  });
}

// Everything that can stand between the menu and the card at once, on a small phone and a low window: the wheel turned
// over the card reaches its end, and the bars keep their width.
for (const [width, height, held] of [[1280, 800, true], [375, 700, true], [375, 553, false], [700, 300, false]]) {
  test(`Website connection under the notice bars, ${width} by ${height}: the wheel reaches everything`, async ({ page }) => {
    const long = Array.from({ length: 60 }, (_, i) => "Line " + (i + 1));
    const now = { is: { state: { ...paired, health: { warning: "The website hasn't been in touch for 24 hours." }, receipts: [{ ...paired.receipts[0], summary: JSON.stringify({ ...summary, warnings: long }) }] } } };
    await answers(page, now, "web");
    await page.setViewportSize({ width, height });
    await openAdmin(page, "exchange");
    await expect(page.locator("#hybridStatus")).toBeVisible();
    await page.evaluate(() => { (0, eval)('adminWebUpdate = { version: "2099.1.1" }; adminWebUpdateBanner_()'); });
    const card = page.locator("#app > section.conn-card"), bar = page.locator("#webUpdateNote");
    await expect(bar).toBeVisible();
    expect(await bar.evaluate(b => Math.round(Math.min(1180, b.parentElement.clientWidth - parseFloat(getComputedStyle(b.parentElement).paddingLeft) * 2) - b.offsetWidth)), "the bar's width").toBe(0);
    expect(await page.evaluate(() => getComputedStyle(document.body).minHeight), "the window's height, not a phone's toolbar-less one").toBe(height < 480 ? height + "px" : "0px");
    await card.getByRole("button", { name: "Sync history" }).click();
    await expect(card).toBeFocused();
    await card.locator("summary").click();
    expect(await card.evaluate(c => c.clientHeight)).toBeGreaterThan(240);
    if (held) expect(await page.evaluate(() => document.scrollingElement.scrollHeight - window.innerHeight)).toBe(0);
    const at = await card.evaluate(c => { const r = c.getBoundingClientRect(); return { x: r.left + 40, y: (r.top + Math.min(r.bottom, window.innerHeight)) / 2 }; });
    await page.mouse.move(at.x, at.y);
    for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 40000); await page.waitForTimeout(700); }   // a turn that follows at once belongs to the one before
    await expect(card.getByText("Line 60")).toBeInViewport({ ratio: 0.9 });
    expect(await card.evaluate(c => Math.round(c.getBoundingClientRect().bottom - window.innerHeight)), "the card's end").toBeLessThanOrEqual(0);
  });
}

// The page is held to the window for this screen only, and never on paper.
test("other pages still scroll, and the whole card prints", async ({ page }) => {
  const long = Array.from({ length: 60 }, (_, i) => "Line " + (i + 1));
  await answers(page, { is: { state: { ...paired, receipts: [{ ...paired.receipts[0], summary: JSON.stringify({ ...summary, warnings: long }) }] } } });
  await openAdmin(page, "exchange");
  const card = page.locator("#app > section.conn-card"), hidden = () => card.evaluate(c => c.scrollHeight - c.clientHeight);
  await card.getByRole("button", { name: "Sync history" }).click();
  await card.locator("summary").click();
  expect(await hidden()).toBeGreaterThan(100);
  await page.emulateMedia({ media: "print" });
  expect(await hidden()).toBe(0);
  await page.emulateMedia({ media: "screen" });
  await page.evaluate(() => { location.hash = "#settings"; });
  await expect(card).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).display)).toBe("block");
});

test("the connection's warning under the menu, and its state on the menu, can be read", async ({ page }) => {
  await answers(page, { is: { state: { ...webPaired, health: { warning: "The desktop hasn't been in touch for 24 hours." } } } }, "web");
  await openAdmin(page, "home");
  const note = page.locator("#hybridStatus");
  await expect(note).toContainText("hasn't been in touch");
  await expect(page.locator(".website-status")).toHaveText("Sync needs attention");
  expect(await faintText(page, "#hybridStatus, .website-status")).toEqual([]);
  // On paper too: the page prints white.
  await page.emulateMedia({ media: "print" });
  await expect(note).toBeVisible();
  expect(await faintText(page, "#hybridStatus")).toEqual([]);
});

// The other words that stand straight on the dark page: what the admin says while it loads, or when it can't.
test("the admin's Loading and can't-load messages can be read", async ({ page }) => {
  let letGo; const held = new Promise(r => { letGo = r; });
  await page.route("**/admin.js*", async (route) => { await held; await route.abort(); });
  await page.goto(ADMIN + "/#home", { waitUntil: "domcontentloaded" });
  await expect(page.locator("#app > .admin-summary")).toHaveText("Loading…");
  expect(await faintText(page, "#app")).toEqual([]);
  letGo();
  await expect(page.locator("#app > .admin-empty")).toContainText("Couldn't load the admin panel.");
  expect(await faintText(page, "#app")).toEqual([]);
});

test("Get started's Loading and can't-load messages can be read", async ({ page }) => {
  let letGo; const held = new Promise(r => { letGo = r; });
  await page.route("**/api/orders", async (route) => {
    if ((route.request().postDataJSON() || {}).action !== "getSetupWizard") return route.fallback();
    await held;
    return route.fulfill({ json: { status: "error", message: "Could not read the answers." } });
  });
  await page.goto(ADMIN + "/#getstarted", { waitUntil: "domcontentloaded" });
  await expect(page.locator("#gsRoot > .admin-summary")).toHaveText("Loading…");
  expect(await faintText(page, "#gsRoot")).toEqual([]);
  letGo();
  await expect(page.locator("#gsRoot > .admin-empty")).toHaveText("Could not read the answers.");
  expect(await faintText(page, "#gsRoot")).toEqual([]);
});
