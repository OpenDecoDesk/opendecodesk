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

// A long list scrolls in its own box, its bar in view, and what is under it stays on the screen.
test("long lists scroll in a box of their own, not the whole page", async ({ page }) => {
  test.slow();   // ten screens, each with a pause between two turns of the wheel
  const many = Array.from({ length: 60 }, (_, i) => i + 1), long = many.map(i => "Line " + i), now = { is: { state: web } };
  await answers(page, now);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openAdmin(page, "exchange");
  await page.evaluate(() => {
    window.oddDesktop = { hybridWorkspace: async () => ({}) };
    document.getElementById("app").style.paddingBottom = "900px";   // so the page itself could scroll, on every screen
  });
  const press = (name) => page.getByRole("button", { name }).click();
  const show = async (is, view, steps) => {
    now.is = is;
    await page.evaluate((v) => { window.scrollTo(0, 0); void window.renderExchange_(document.getElementById("app"), v); }, view);
    await steps();
  };
  const scrolls = async (label) => {
    const box = page.getByRole("region", { name: label });
    await expect(box).toBeVisible();
    const size = await box.evaluate(b => ({ hidden: b.scrollHeight - b.clientHeight, bar: b.offsetWidth - b.clientWidth, sideways: b.scrollWidth - b.clientWidth }));
    expect(size.hidden, label + ": more than fits").toBeGreaterThan(100);
    expect(size.bar, label + ": its scroll bar shows").toBe(12);
    expect(size.sideways, label + ": nothing cut off at the side").toBe(0);
    await box.hover();
    const at = await page.evaluate(() => ({ y: window.scrollY, left: document.documentElement.scrollHeight - window.innerHeight - window.scrollY }));
    expect(at.left, label + ": the page could scroll").toBeGreaterThan(300);
    await page.mouse.wheel(0, 20000);
    await expect.poll(() => box.evaluate(b => Math.round(b.scrollHeight - b.clientHeight - b.scrollTop)), label + ": to its end").toBeLessThan(2);
    await page.waitForTimeout(700);   // a wheel turned again at once still belongs to the first turn
    await page.mouse.wheel(0, 600);   // past the end: the page stays where it is
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => window.scrollY), label + ": the page").toBe(at.y);
  };
  const open = (text) => () => page.locator("#app summary", { hasText: text }).click();

  await show(during({ phase: "ready", report: { ...report, links: many.map(i => ({ customer: "Customer " + i, kind: "quote", id: "Q" + i })) } }), "home", open("View details"));
  await expect(page.getByRole("button", { name: "Finish connection" })).toBeInViewport();
  await scrolls("Connection details");
  await show(during({ phase: "practice", conflicts: long }), "home", async () => {});
  await expect(page.getByRole("button", { name: "Try again" })).toBeInViewport();
  await scrolls("Your attention is needed");
  await show(during({ phase: "ready", report: { ready: false, conflicts: long } }), "home", async () => {});
  await expect(page.getByRole("button", { name: "Try again" })).toBeInViewport();
  await scrolls("Before connecting");
  await show({ state: { ...webPaired, deferred: many.map(i => ({ type: "refund", ref: "re_" + i })) } }, "home", open("Stripe events to verify"));
  await scrolls("Stripe events to verify");
  await show({ state: { ...paired, receipts: [{ ...paired.receipts[0], summary: JSON.stringify({ ...summary, warnings: long }) }] } }, "history", open("position 12"));
  await scrolls("Import through position 12");
  await show({ state: web, info: { proposal: { ...proposal, shops: many.map(i => ({ name: "Club " + i, orgId: "club" + i })) } } }, "home", open("60 online shops"));
  await scrolls("Online shops");
  await show({ state: desk, also: { assess: { zone: "UTC", conflicts: long, counts: { orders: 3 }, totals: { salesCents: 1000 } } } }, "manual",
    async () => { await open("Check before transferring")(); await press("Analyze this installation"); });
  await scrolls("Analysis");
  await show({ state: { ...paired, pinned: false }, also: { preview: { summary: { ...summary, warnings: long, packageId: "p1" } } } }, "manual", async () => {
    await page.getByLabel("Web package").setInputFiles({ name: "orders.oddexchange", mimeType: "application/json", buffer: Buffer.from("{}") });
    await press("Preview import");
  });
  await scrolls("Import preview");
  await expect(page.getByRole("region", { name: "Import preview" }).getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Import and record receipt" })).toBeVisible();
  await show({ state: webPaired, also: { export: { summary: { ...summary, warnings: long }, file: {} } } }, "manual", () => press("Prepare export"));
  await scrolls("Export summary");
  await expect(page.getByRole("button", { name: "Download encrypted file" })).toBeVisible();

  // The comparison adds to its list: what came of it stands under the box, and the box moves to the new ones.
  const compare = (from, next) => ({ compare: { issues: many.map(i => ({ area: "orders", ref: "R" + (from + i), missing: "desktop" })), next } });
  await show({ state: paired, also: compare(0, { area: "payments" }) }, "advanced", () => press("Compare records"));
  const outcome = page.getByText("on this page.");
  await expect(outcome).toHaveText("60 differences on this page. Choose Compare again to continue with payments.");
  await expect(outcome).toBeInViewport();
  now.is.also = compare(100, null);
  await press("Compare records");
  await expect(outcome).toHaveText("60 differences on this page. Comparison complete. A match does not restore missing checkpoints.");
  const seen = () => page.getByRole("region", { name: "Comparison" }).evaluate(b => { const t = b.getBoundingClientRect(); return [...b.children].find(p => p.getBoundingClientRect().top >= t.top - 1).textContent; });
  expect(await seen()).toContain("R101 ");
  await scrolls("Comparison");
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
