// Settings → Setup questions run again on an install that is already set up (phase 11, public/admin-getstarted.js and
// its model, admin.js's getstarted route, drawGetStartedBox_ and the Settings menu item; db.js saveSetupWizard /
// buildSetupWizard; orders.js getSetupWizard and saveGlobalSettingsAll's `setupWizard` section).
//
// - A re-run reads every answer from the live settings, not from the answers applied last time.
// - Turning Quotes off: the review lists that one change and the quotes warning, Apply sends only Features (and the
//   setupWizard section), the Quotes menu item goes at once, and the quotes are still there when Quotes is on again.
// - Applying with nothing changed says so and still records the apply.
// - Save & exit part-way: Home and Global settings say which step, and Continue picks up there with the answers kept.
// - A phone (375 px): the step list is a drop-down, one question per screen, the bar sticks to the bottom.
//
// It changes the Features of the whole install (through the questions and Global settings) and the `setupWizard`
// key, so it runs alone (ALONE in e2e/playwright.config.mjs). Every test puts the features back and writes the
// `setupWizard` key back exactly as it found it (the suite's seed marks the questions skipped).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test, expect, openAdmin, navTo, toast, waitIdle, slug, uniq } from "../fixtures.mjs";
import { makeShop } from "../lib/data.mjs";
import { CONFIG, STATE_DIR, REPO } from "../lib/install.mjs";

test.describe.configure({ mode: "serial" });

// ---- the local database, read and written directly (as gap-comms-problems does) ----
const sql = (command) => {
  const r = spawnSync(path.join(REPO, "node_modules", ".bin", "wrangler"), ["d1", "execute", "DB", "--local", "--config", CONFIG, "--persist-to", STATE_DIR, "--command", command, "--json"],
    { cwd: REPO, encoding: "utf8", env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
  if (r.status !== 0) throw new Error("wrangler d1 execute failed: " + (r.stdout || "") + (r.stderr || ""));
  const out = JSON.parse(r.stdout);
  return (Array.isArray(out) ? out[0] : out).results || [];
};
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const readWizardRaw = () => { const rows = sql("SELECT value FROM global_settings WHERE key = 'setupWizard'"); return rows.length ? rows[0].value : null; };
const writeWizardRaw = (raw) => sql(raw == null ? "DELETE FROM global_settings WHERE key = 'setupWizard'"
  : "INSERT OR REPLACE INTO global_settings (key, value) VALUES ('setupWizard', " + q(raw) + ")");

// ---- live settings, as the answers should read them ----
const OFF_UNLESS_ON = ["ownGarments", "timeClock"];
async function liveAnswers(api) {
  const [{ features }, glob, rush] = await Promise.all([api("getFeatures"), api("getGlobalSettings"), api("getRushSettings")]);
  const f = features || {}, p = (glob.globalSettings || {}).enabledPayments || {};
  const on = (k) => OFF_UNLESS_ON.includes(k) ? f[k] === true : f[k] !== false;
  return {
    features: f,
    radio: (id) => {
      if (id === "shipping") return on("shipping") ? "carriers" : "pickup";
      if (id === "net30") return p.net30 === true ? "yes" : "no";
      if (id === "onDelivery") return p.onDelivery !== true ? "no" : p.onDeliveryLocalOnly === true ? "local" : "any";
      if (id === "rush") return ((rush.rush || {}).rule || {}).mode && rush.rush.rule.mode !== "off" ? "yes" : "no";
      return on(id) ? "yes" : "no";
    },
  };
}
// The features put back as they were (only what differs, through the same request Global settings → Features sends).
async function restoreFeatures(api, before) {
  const now = (await api("getFeatures")).features || {};
  const back = {};
  for (const [k, v] of Object.entries(before)) if (typeof v === "boolean" && now[k] !== v) back[k] = v;
  if (Object.keys(back).length) await api("updateFeatures", { features: back });
  const after = (await api("getFeatures")).features || {};
  for (const [k, v] of Object.entries(before)) if (typeof v === "boolean") expect(after[k], "feature " + k + " put back").toBe(v);
}

// ---- the page ----
const nav = (page) => page.getByRole("navigation", { name: "Admin" });
const quotesNavBtn = (page) => nav(page).locator('.admin-nav-row button[data-h="quotes"]');
const root = (page) => page.locator("#gsRoot");
const heading = (page) => page.locator("#gsQ");
const stepLine = (page) => page.locator("#gsStepLine");
const nextBtn = (page) => page.locator("#gsNext");
const screenId = (page) => root(page).locator(".wiz-screen").getAttribute("data-screen");
const radio = (page, qid, value) => page.locator(`input[name="gsQ-${qid}"][value="${value}"]`);
const railBtn = (page, id) => page.locator(`.wiz-rail-list [data-gs-step="${id}"]`);
const OFF_NOTE = "Turning this off hides it. Nothing is deleted. Turn it back on any time and everything is still there.";
const QUOTES_SCREEN = "f:quotes,discounts,giftCards";
const settled = async (page) => { await expect(root(page).locator(".wiz-screen")).toBeVisible(); await waitIdle(page, 150); };
// Save & continue, and wait for the next screen.
async function saveContinue(page) {
  const was = await screenId(page);
  await nextBtn(page).click();
  await expect.poll(() => screenId(page)).not.toBe(was);
  await settled(page);
}
// Each question on the screen shows the live setting's answer.
async function expectPrefilled(page, live) {
  const ids = await root(page).locator("fieldset[data-q]").evaluateAll(els => els.map(e => e.dataset.q));
  expect(ids.length, "a question screen").toBeGreaterThan(0);
  for (const id of ids) await expect(radio(page, id, live.radio(id)), id + " read from the live settings").toBeChecked();
  return ids;
}
const wizardState = async (api) => (await api("getSetupWizard")).state;
// The review: { open sections' labels with a change, changed rows }.
async function reviewRead(page) {
  await expect(page.locator("#gsReview .admin-summary")).toHaveCount(0);
  return page.locator("#gsReview").evaluate(box => ({
    changed: [...box.querySelectorAll("details[data-section]")].filter(d => !/— no change$/.test(d.querySelector("summary").textContent.trim())).map(d => d.dataset.section),
    unchanged: [...box.querySelectorAll("details[data-section]")].filter(d => /— no change$/.test(d.querySelector("summary").textContent.trim())).map(d => d.dataset.section),
    rows: [...box.querySelectorAll("details[data-section] tbody tr:not(.gs-same)")].map(tr => [...tr.cells].map(c => c.textContent.trim())),
  }));
}
async function makeSentQuote(api) {
  const shop = await makeShop(api, { prefix: "gsr", products: [{ name: "Sample Tee", price: 20 }] });
  const cust = await api("saveCustomer", { name: uniq("Pat Example"), email: slug("gsr") + "@example.test" });
  const title = uniq("Example Club jackets");
  const made = await api("createEstimate", { org: shop.orgId, customerId: cust.id, title, expiresOn: "2099-12-31" });
  await api("saveEstimate", { id: made.id, items: [{ kind: "custom", name: "Embroidered patch", qty: 2, unitPrice: 10, taxable: true }] });
  await api("sendEstimate", { id: made.id, email: "pat@example.com" });
  return { id: made.id, title };
}

// ---- 1. Re-run: Quotes off, then on again, then nothing to change ----------------------------------------------
test("re-run from Settings: answers from the live settings; Quotes off shows only that change and the quotes warning; Apply hides Quotes and keeps the quotes; a second re-run reads Quotes back on and applies nothing", async ({ page, api }) => {
  test.setTimeout(180_000);
  const rawBefore = readWizardRaw();
  const featuresBefore = (await api("getFeatures")).features;
  expect(featuresBefore.quotes, "Quotes starts on").not.toBe(false);
  const quote = await makeSentQuote(api);
  const waiting = (await api("getSetupWizard")).inUse.quotes;
  expect(waiting, "at least this test's sent quote is waiting").toBeGreaterThanOrEqual(1);
  try {
    // From Global settings: "Run the setup questions again" (the seed marked the questions skipped: no one-time card).
    await openAdmin(page, "settings");
    await expect(page.locator("#gsSettingsBox #gsNewCard")).toHaveCount(0);
    await expect(page.locator("#gsSettingsBox .gs-banner")).toHaveCount(0);
    await page.locator("#gsRunAgain").click();
    await expect(page).toHaveURL(/#getstarted$/);
    await settled(page);
    // The page's name (the admin pages keep their h1 for screen readers and the title; the menu shows where you are).
    await expect(page.locator(".admin-hero h1")).toHaveText("Set up OpenDecoDesk for your shop");
    await expect(page).toHaveTitle(/Setup questions/);
    await expect(heading(page)).toHaveText("What do you make?");
    await expect(stepLine(page)).toHaveText("Step 1 of 4");
    // A re-run (the questions were skipped before): no "Skip — I'll set things up myself", no Back; Save & exit is there.
    await expect(page.locator("#gsSkipAll")).toHaveCount(0);
    await expect(page.locator("#gsBack")).toHaveCount(0);
    await expect(page.locator("#gsExit")).toHaveText("Save & exit");
    await expect(nextBtn(page)).toHaveText("Save & continue");
    // The decoration types ticked are the live ones.
    const types = (await api("getDecorationSettings")).types;
    const ticked = await page.locator('input[name="gsType"]:checked').evaluateAll(els => els.map(e => e.value));
    expect(ticked.sort()).toEqual([...types].sort());
    // Nothing saved by just opening it: the key is still the seed's.
    expect(readWizardRaw()).toBe(rawBefore);

    // Step 2, screen by screen: each answer is the live setting. On the Quotes screen, Quotes → No.
    const live = await liveAnswers(api);
    await saveContinue(page);
    const seen = [];
    let n = 0;
    while ((await screenId(page)).startsWith("f:") && n++ < 12) {
      const id = await screenId(page);
      seen.push(...await expectPrefilled(page, live));
      await expect(stepLine(page)).toHaveText(/^Step 2 of 4 · Question \d+ of \d+$/);
      if (id === QUOTES_SCREEN) {
        const fs = root(page).locator('fieldset[data-q="quotes"]');
        await expect(fs.locator("legend")).toHaveText("Do you send price quotes that customers accept online?");
        await expect(fs.locator(".gs-changes")).toHaveText("What changes: The Quotes page and Leads → Quotes.");
        await expect(fs.locator("[data-off-note]")).toBeHidden();
        await fs.getByText("No", { exact: true }).click();
        await expect(fs.locator("[data-off-note]")).toBeVisible();
        await expect(fs.locator("[data-off-note]")).toHaveText(OFF_NOTE);
      }
      await saveContinue(page);
    }
    expect(seen).toEqual(expect.arrayContaining(["quotes", "discounts", "giftCards"]));
    // The first save of a re-run starts a new draft (restart): the seed's skip is gone, the answers saved.
    let st = await wizardState(api);
    expect(st).toMatchObject({ appliedAt: null, dismissedAt: null, lastAppliedAt: null });
    expect(st.answers.f.quotes).toBe(false);
    expect(st.startedAt).toBeTruthy();
    // A choice question keeps its choice: "No" to paying on pickup is "no", never false (which read as "turn it on").
    expect(st.answers.f.onDelivery).toBe(live.radio("onDelivery"));
    expect(st.answers.f.shipping).toBe(live.radio("shipping"));

    // "What you'll use": Quotes is in the Turned off list.
    expect(await screenId(page)).toBe("summary");
    await expect(heading(page)).toHaveText("Here's what you'll use");
    const lists = page.locator(".wiz-screen ul.gs-sum");
    await expect(lists.nth(1)).toContainText("Quotes");
    await expect(lists.nth(0)).not.toContainText("Quotes");

    // Straight to the review from the steps list.
    await railBtn(page, "review").click();
    await expect(heading(page)).toHaveText("Review and apply");
    await expect(page).toHaveURL(/#getstarted\/review$/);
    const rv = await reviewRead(page);
    expect(rv.changed, "only Features changes").toEqual(["features"]);
    expect(rv.rows, "one row: Quotes On → Off").toEqual([["Quotes", "On", "Off (turns off)"]]);
    expect(rv.unchanged.length, "the other sections are listed as no change").toBeGreaterThan(0);
    await expect(page.locator('#gsReview details[data-section="features"]')).toHaveAttribute("open", "");
    await expect(page.locator('#gsReview details[data-section="business"]')).not.toHaveAttribute("open", "");
    const good = page.locator("#gsReview .wiz-note");
    await expect(good).toContainText("Good to know:");
    // One "turning this off" warning (each ends with the nothing-is-deleted note): the quotes one, with its count. (The
    // other notes are the install's own setup advice — a missing Venmo username and the like — and aren't changes.)
    const offWarnings = good.locator("li", { hasText: OFF_NOTE });
    await expect(offWarnings).toHaveCount(1);
    const word = waiting === 1 ? "1 quote is" : waiting + " quotes are";
    await expect(offWarnings).toContainText(word + " waiting for an answer. Their links will say quotes aren't available. " + OFF_NOTE);
    // Its "Fix this" opens the screen holding the question (on a computer, grouped with two others).
    await expect(offWarnings.getByRole("link", { name: "Fix this (Quotes, Discount codes, Gift cards)" })).toHaveAttribute("href", "#getstarted/" + QUOTES_SCREEN);
    await expect(page.locator("#gsReview")).not.toContainText("Fix these first");
    await expect(page.locator("#gsReview")).not.toContainText("Nothing to change.");
    await expect(page.locator("#gsReview")).not.toContainText("Settings changed since you started");

    // "Fix this" goes back to the Quotes screen with the No kept; then back to the review.
    await offWarnings.getByRole("link", { name: /^Fix this/ }).click();
    await expect.poll(() => screenId(page)).toBe(QUOTES_SCREEN);
    await expect(radio(page, "quotes", "no")).toBeChecked();
    await railBtn(page, "review").click();
    await expect(heading(page)).toHaveText("Review and apply");
    await reviewRead(page);

    // Apply: one saveGlobalSettingsAll with Features { quotes: false } and the setupWizard section, nothing else.
    const sent = page.waitForRequest(r => r.url().endsWith("/api/orders") && /"action":"saveGlobalSettingsAll"/.test(r.postData() || ""));
    await page.getByRole("button", { name: "Apply these settings" }).click();
    const body = JSON.parse((await sent).postData());
    expect(Object.keys(body.settings).sort()).toEqual(["features", "setupWizard"]);
    expect(body.settings.features).toEqual({ quotes: false });
    expect(body.settings.setupWizard.preset).toBeNull();
    expect(body.settings.setupWizard.answers.f.quotes).toBe(false);
    await expect(heading(page)).toHaveText("You're set up");
    await expect(page).toHaveURL(/#getstarted\/done$/);
    await expect(root(page)).toContainText("Your settings are saved and already live.");
    await expect(root(page)).toContainText("Changed: Features.");
    await expect(page.locator("#gsExit")).toHaveCount(0);
    await expect(page.locator("#gsBack")).toHaveCount(0);
    await expect(root(page).getByRole("link", { name: "Go to Home" })).toBeVisible();
    await expect(page.locator("#gsStillToDo .admin-summary")).toHaveCount(0);
    // The menu follows at once: no Quotes.
    await expect(quotesNavBtn(page)).toHaveCount(0);
    expect((await api("getFeatures")).features.quotes).toBe(false);
    st = await wizardState(api);
    expect(st.appliedAt).toBeTruthy();
    expect(st.appliedAnswers.f.quotes).toBe(false);
    expect(st.preset).toBeNull();
    expect(st.step).toBe("done");
    const firstApplied = st.appliedAt;
    const audit = (await api("getAuditLog", { filter: "settings.setup_wizard_applied", limit: 5 })).entries;
    const det = (e) => typeof e.detail === "string" ? JSON.parse(e.detail) : e.detail;
    expect(det(audit[0])).toEqual({ preset: null, sectionsChanged: ["Features"] });

    // The Quotes page is off; the quote is still there, still sent.
    await openAdmin(page, "quotes");
    await expect(page.locator("#featureOffPanel")).toContainText("Quotes is turned off.");
    await expect(quotesNavBtn(page)).toHaveCount(0);
    expect(sql("SELECT status, title FROM estimates WHERE id = " + Number(quote.id))).toEqual([{ status: "sent", title: quote.title }]);

    // Quotes on again, on Global settings (a live change made outside the questions): the quote shows again.
    await openAdmin(page, "settings");
    const box = page.locator("#gFeatRow-quotes .gFeature");
    await expect(box).not.toBeChecked();
    await box.check();
    await page.getByRole("button", { name: "Save global settings" }).click();
    await expect(toast(page)).toContainText("Global settings saved.");
    await expect(quotesNavBtn(page)).toHaveCount(1);
    await openAdmin(page, "quotes/" + quote.id);
    await expect(page.locator("#qtTitle")).toHaveValue(quote.title);
    await expect(page.locator("#qtPage h2.cust-name .qt-st")).toHaveText("Sent");

    // A second re-run, from the Settings menu: Quotes reads Yes (live), not the No applied last time.
    await openAdmin(page, "home");
    await navTo(page, "Settings", "Setup questions");
    await expect(page).toHaveURL(/#getstarted$/);
    await settled(page);
    await railBtn(page, QUOTES_SCREEN).click();
    await expect.poll(() => screenId(page)).toBe(QUOTES_SCREEN);
    await expect(radio(page, "quotes", "yes")).toBeChecked();
    await expectPrefilled(page, await liveAnswers(api));
    // The jump saved a new draft; the last apply is kept as lastAppliedAt.
    st = await wizardState(api);
    expect(st).toMatchObject({ appliedAt: null, lastAppliedAt: firstApplied });
    expect(st.answers.f.quotes).toBe(true);
    // Nothing to change: every section says so, and Apply sends only the setupWizard section.
    await railBtn(page, "review").click();
    const rv2 = await reviewRead(page);
    expect(rv2.changed).toEqual([]);
    expect(rv2.rows).toEqual([]);
    await expect(page.locator("#gsReview .wiz-ok")).toHaveText("Nothing to change.");
    await expect(page.locator("#gsReview li", { hasText: OFF_NOTE })).toHaveCount(0);
    const sent2 = page.waitForRequest(r => r.url().endsWith("/api/orders") && /"action":"saveGlobalSettingsAll"/.test(r.postData() || ""));
    await page.getByRole("button", { name: "Apply these settings" }).click();
    expect(Object.keys(JSON.parse((await sent2).postData()).settings)).toEqual(["setupWizard"]);
    await expect(heading(page)).toHaveText("You're set up");
    await expect(root(page)).toContainText("Nothing needed changing.");
    await expect(quotesNavBtn(page)).toHaveCount(1);
    st = await wizardState(api);
    expect(st.appliedAt).toBeTruthy();
    expect(st.appliedAt).not.toBe(firstApplied);
    expect(st.lastAppliedAt).toBe(firstApplied);
    expect(st.appliedAnswers.f.quotes).toBe(true);
    const audit2 = (await api("getAuditLog", { filter: "settings.setup_wizard_applied", limit: 5 })).entries;
    expect(det(audit2[0])).toEqual({ preset: null, sectionsChanged: [] });
    expect((await api("getFeatures")).features.quotes).toBe(true);
  } finally {
    await restoreFeatures(api, featuresBefore);
    writeWizardRaw(rawBefore);
  }
});

// ---- 2. Save & exit part-way, and resume ------------------------------------------------------------------------
test("Save & exit part-way: the banner on Home and Global settings names the step, Continue opens that screen with the answers kept; the summary counts as step 2, a details page as step 3", async ({ page, api, as }) => {
  test.setTimeout(150_000);
  const rawBefore = readWizardRaw();
  const featuresBefore = (await api("getFeatures")).features;
  try {
    // Home with the questions skipped: no banner.
    await openAdmin(page, "home");
    await expect(page.locator("#gsHomeBox .gs-banner")).toHaveCount(0);
    await navTo(page, "Settings", "Setup questions");
    await settled(page);
    // To the Quotes screen through the steps list; Discount codes → No; then on to the next screen and Save & exit.
    await railBtn(page, QUOTES_SCREEN).click();
    await expect.poll(() => screenId(page)).toBe(QUOTES_SCREEN);
    const was = (await liveAnswers(api)).radio("discounts");
    const to = was === "yes" ? "no" : "yes";
    await radio(page, "discounts", to).check();
    await saveContinue(page);
    const stopAt = await screenId(page);
    expect(stopAt).toMatch(/^f:/);
    await page.locator("#gsExit").click();
    await expect(toast(page)).toContainText("Saved. Settings → Setup questions picks up here.");
    await expect(page).toHaveURL(/#home$/);
    const banner = page.locator("#gsHomeBox .gs-banner");
    await expect(banner).toContainText("Finish the setup questions. You're on step 2 of 4.");
    await expect(banner).toHaveAttribute("role", "status");
    let st = await wizardState(api);
    expect(st).toMatchObject({ step: stopAt, appliedAt: null, dismissedAt: null });
    expect(st.answers.f.discounts).toBe(to === "yes");
    expect(st.visited).toEqual(expect.arrayContaining(["types", QUOTES_SCREEN, stopAt]));
    // Nothing was applied.
    expect((await api("getFeatures")).features.discounts).toBe(featuresBefore.discounts);

    // Another browser of the same admin: Global settings shows the banner and Run again; Continue opens the saved screen.
    const p2 = await as("owner");
    await openAdmin(p2, "settings");
    await expect(p2.locator("#gsSettingsBox .gs-banner")).toContainText("You're on step 2 of 4.");
    await expect(p2.locator("#gsSettingsBox #gsNewCard")).toHaveCount(0);
    await expect(p2.locator("#gsRunAgain")).toBeVisible();
    await openAdmin(p2, "home");
    await p2.locator("#gsHomeBox").getByRole("link", { name: "Continue" }).click();
    await expect.poll(() => screenId(p2)).toBe(stopAt);
    await expect(p2).toHaveURL(new RegExp("#getstarted/" + stopAt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$"));
    // A resumed draft: the rail marks the screens seen; Back is the Quotes screen with the answer kept.
    await expect(p2.locator(`.wiz-rail-list [data-gs-step="${QUOTES_SCREEN}"]`)).toContainText("(seen)");
    await expect(p2.locator(`.wiz-rail-list [data-gs-step="${stopAt}"]`)).toHaveAttribute("aria-current", "step");
    await p2.locator("#gsBack").click();
    await expect.poll(() => screenId(p2)).toBe(QUOTES_SCREEN);
    await expect(p2.locator(`input[name="gsQ-discounts"][value="${to}"]`)).toBeChecked();

    // Stop on "What you'll use": still step 2 (the summary is part of How you work).
    await p2.locator('.wiz-rail-list [data-gs-step="summary"]').click();
    await expect.poll(() => screenId(p2)).toBe("summary");
    await expect(p2.locator("#gsStepLine")).toHaveText("Step 2 of 4");
    await p2.locator("#gsExit").click();
    await expect(p2).toHaveURL(/#home$/);
    await expect(p2.locator("#gsHomeBox .gs-banner")).toContainText("You're on step 2 of 4.");
    expect((await wizardState(api)).step).toBe("summary");

    // Stop on the sales tax page (D3): step 3.
    await p2.locator("#gsHomeBox").getByRole("link", { name: "Continue" }).click();
    await expect.poll(() => screenId(p2)).toBe("summary");
    await p2.locator('.wiz-rail-list [data-gs-step="d:salesTax"]').click();
    await expect.poll(() => screenId(p2)).toBe("d:salesTax");
    await expect(p2.locator("#gsQ")).toHaveText("Do you collect sales tax?");
    await expect(p2.locator("#gsStepLine")).toHaveText("Step 3 of 4");
    await p2.locator("#gsExit").click();
    await expect(p2.locator("#gsHomeBox .gs-banner")).toContainText("You're on step 3 of 4.");
    // The first browser, opened again: the same.
    await openAdmin(page, "home");
    await page.evaluate(() => { try { _getStartedInfo = null; } catch (e) {} });
    await openAdmin(page, "settings");
    await expect(page.locator("#gsSettingsBox .gs-banner")).toContainText("You're on step 3 of 4.");
    await page.locator("#gsSettingsBox").getByRole("link", { name: "Continue" }).click();
    await expect.poll(() => screenId(page)).toBe("d:salesTax");
    // The changed answer is still the draft's, and the review shows only it.
    await railBtn(page, "review").click();
    await expect(heading(page)).toHaveText("Review and apply");
    const rv = await reviewRead(page);
    expect(rv.changed).toEqual(["features"]);
    expect(rv.rows).toEqual([["Discount codes", was === "yes" ? "On" : "Off", (to === "yes" ? "On (turns on)" : "Off (turns off)")]]);
    expect((await api("getFeatures")).features.discounts, "never applied").toBe(featuresBefore.discounts);
  } finally {
    await restoreFeatures(api, featuresBefore);
    writeWizardRaw(rawBefore);
  }
});

// ---- 3. A phone ------------------------------------------------------------------------------------------------
test("phone width (375 px): the steps are a drop-down, one question per screen, the bottom bar sticks with 44 px buttons and nothing scrolls sideways; wider again, the questions group", async ({ page, api }) => {
  test.setTimeout(120_000);
  const rawBefore = readWizardRaw();
  const featuresBefore = (await api("getFeatures")).features;
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await openAdmin(page, "getstarted");
    await settled(page);
    const pick = page.locator(".wiz-rail-pick");
    await expect(pick).toBeVisible();
    await expect(page.locator(".wiz-rail-list")).toBeHidden();
    await expect(heading(page)).toHaveText("What do you make?");
    const opts = await pick.locator("option").evaluateAll(els => els.map(o => ({ v: o.value, t: o.textContent })));
    const qScreens = opts.filter(o => o.v.startsWith("f:"));
    expect(qScreens.length, "one question per screen").toBeGreaterThan(5);
    for (const o of qScreens) expect(o.v).not.toContain(",");
    expect(opts[0].t).toBe("1 of " + opts.length + ": What you make");
    await expect(pick).toHaveValue("types");
    const live = await liveAnswers(api);

    // Step 1 → the first question, alone on its screen.
    await saveContinue(page);
    expect(await screenId(page)).toBe(qScreens[0].v);
    await expect(stepLine(page)).toHaveText("Step 2 of 4 · Question 1 of " + qScreens.length);
    await expect(root(page).locator("fieldset[data-q]")).toHaveCount(1);
    const firstQ = qScreens[0].v.slice(2);
    await expect(heading(page)).toHaveText(await page.evaluate((id) => window.__getStarted.QUESTIONS.find(x => x.id === id).q, firstQ));
    await expect(radio(page, firstQ, live.radio(firstQ))).toBeChecked();
    await expect(pick).toHaveValue(qScreens[0].v);
    // The bar: sticky at the bottom, its buttons at least 44 px tall; no sideways scroll.
    const bar = await page.locator(".gs-screen-nav").evaluate(el => ({ pos: getComputedStyle(el).position, bottom: getComputedStyle(el).bottom,
      heights: [...el.querySelectorAll(".admin-btn")].map(b => b.getBoundingClientRect().height) }));
    expect(bar.pos).toBe("sticky");
    expect(bar.bottom).toBe("0px");
    for (const h of bar.heights) expect(h).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

    // Save & continue → question 2.
    await saveContinue(page);
    expect(await screenId(page)).toBe(qScreens[1].v);
    await expect(stepLine(page)).toHaveText("Step 2 of 4 · Question 2 of " + qScreens.length);
    await expect(root(page).locator("fieldset[data-q]")).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    // Back, then the drop-down jumps.
    await page.locator("#gsBack").click();
    await expect.poll(() => screenId(page)).toBe(qScreens[0].v);
    await pick.selectOption("summary");
    await expect.poll(() => screenId(page)).toBe("summary");
    await expect(heading(page)).toHaveText("Here's what you'll use");
    expect((await wizardState(api)).step).toBe("summary");

    // Wider than a phone: the screens group two or three questions, the list is back on the left.
    await pick.selectOption(qScreens[0].v);
    await expect.poll(() => screenId(page)).toBe(qScreens[0].v);
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect.poll(() => screenId(page)).toMatch(/^f:.*,/);
    await expect(page.locator(".wiz-rail-list")).toBeVisible();
    await expect(page.locator(".wiz-rail-pick")).toBeHidden();
    expect(await root(page).locator("fieldset[data-q]").count()).toBeGreaterThan(1);
    await expect(heading(page)).toHaveText("How you work");
    expect((await api("getFeatures")).features).toEqual(featuresBefore);
  } finally {
    await restoreFeatures(api, featuresBefore);
    writeWizardRaw(rawBefore);
  }
});
