// Get started (phase 11) on a brand-new install: the first sign-in lands on the setup questions, the Home embroidery
// shop preset is walked through every screen and applied (one all-or-nothing save, then the machine and the starter
// supplies), the menu, Global settings and Setup status follow it, and Make your first shop opens Shop setup offering
// embroidery only. Then, on another fresh state, "Skip — I'll set things up myself" goes to Global settings and the
// questions never open by themselves again.
//
// A new install is one with no feature switches saved, no orders and the questions never opened. The suite's shared
// install can't be that: other specs saved features and placed orders, and its seed marks the questions skipped. So
// this spec builds an install of its own, exactly as the suite builds its main one (e2e/lib/install.mjs buildDatabase,
// seed included), clears the seeded `setupWizard`, and starts it on a free port of its own. Nothing of the shared
// install is read or changed. The private install is stopped and deleted at the end. No outside address is ever
// reached: every browser context here refuses anything that isn't this computer, and the spec checks none was tried.
// In ALONE (playwright.config.mjs): it runs a second local server, so it runs by itself.
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { test, expect, freshIp, watchCsp, signInThroughPage, toast } from "../fixtures.mjs";
import { REPO, CONFIG, DEV_VARS } from "../lib/install.mjs";

test.describe.configure({ mode: "serial" });

const WRANGLER = path.join(REPO, "node_modules", ".bin", "wrangler");
const OWNER = { name: "Pat Example", email: "pat@example.com", password: "E2e-" + crypto.randomBytes(15).toString("base64url") };
const BIZ = "Example Embroidery";
const SHOP = "Example Club";
const OFF_NOTE = "Turning this off hides it. Nothing is deleted. Turn it back on any time and everything is still there.";
const own = { port: 0, dir: "", pid: 0, admin: "" };   // the private install
const outside = [];                                    // outside addresses a page tried (must stay empty)

// ---- The private install ---------------------------------------------------------------------------------------
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once("error", reject);
  srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});
const sql = (command) => {
  const r = spawnSync(WRANGLER, ["d1", "execute", "DB", "--local", "--config", CONFIG, "--persist-to", own.dir, "--command", command, "--json"],
    { cwd: REPO, encoding: "utf8", env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
  if (r.status !== 0) throw new Error("wrangler d1 execute failed: " + (r.stdout || "") + (r.stderr || ""));
  return JSON.parse(r.stdout)[0].results;
};
const passphrase = () => /PROXY_ADMIN_PASSPHRASE="([^"]+)"/.exec(fs.readFileSync(DEV_VARS, "utf8"))[1];
async function waitUp(ms = 90_000) {
  const end = Date.now() + ms;
  let last = "";
  while (Date.now() < end) {
    try { const r = await fetch("http://127.0.0.1:" + own.port + "/api/catalog", { headers: { Host: "admin.localhost:" + own.port } }); if (r.status < 500) return; last = "status " + r.status; }
    catch (e) { last = e.message; }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error("the private install did not answer on port " + own.port + " (" + last + ")");
}
function stopOwn() {
  if (own.pid) {
    try { process.kill(-own.pid, "SIGTERM"); } catch (e) { try { process.kill(own.pid, "SIGTERM"); } catch (e2) {} }
    const end = Date.now() + 10_000;
    while (Date.now() < end) { try { process.kill(-own.pid, 0); } catch (e) { break; } spawnSync("sleep", ["0.2"]); }
    try { process.kill(-own.pid, "SIGKILL"); } catch (e) {}
    own.pid = 0;
  }
  if (own.dir) fs.rmSync(own.dir, { recursive: true, force: true });
}

test.beforeAll(async () => {
  test.setTimeout(240_000);
  own.port = await freePort();
  own.dir = path.join(os.tmpdir(), "opendecodesk-e2e-getstarted-" + own.port);
  own.admin = "http://admin.localhost:" + own.port;
  // Built exactly as the suite builds its own install (schema, every migration recorded, the seed's skipped questions).
  const built = spawnSync(process.execPath, ["--input-type=module", "-e",
    "import(" + JSON.stringify(pathToFileURL(path.join(REPO, "e2e", "lib", "install.mjs")).href) + ").then(m => m.buildDatabase())"],
  { cwd: REPO, encoding: "utf8", env: { ...process.env, E2E_STATE_DIR: own.dir, E2E_PORT: String(own.port) }, maxBuffer: 64 << 20 });
  if (built.status !== 0) throw new Error("building the private install failed:\n" + built.stdout + built.stderr);
  const log = fs.openSync(path.join(own.dir, "wrangler-dev.log"), "a");
  const child = spawn(WRANGLER, ["dev", "--config", CONFIG, "--persist-to", own.dir, "--port", String(own.port), "--ip", "127.0.0.1",
    "--local", "--show-interactive-dev-session=false", "--log-level", "warn"], {
    cwd: REPO, detached: true, stdio: ["ignore", log, log], env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
  child.unref();
  own.pid = child.pid;
  await waitUp();
});
test.afterAll(() => {
  stopOwn();
  expect(outside, "outside addresses the pages tried to reach").toEqual([]);
});

// ---- Browsers on the private install ----------------------------------------------------------------------------
// A context of its own (signed out, or from a saved signed-in state), from an address of its own; the security policy
// is watched as for every other page, and anything not on this computer is refused and noted.
const opened = [];
async function browse(browser, testInfo, storageState) {
  const context = await browser.newContext({ storageState, extraHTTPHeaders: { "CF-Connecting-IP": freshIp(testInfo.workerIndex) } });
  await context.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === "localhost" || u.hostname.endsWith(".localhost") || u.hostname === "127.0.0.1") return route.continue();
    outside.push(u.href);
    return route.abort();
  });
  const refused = await watchCsp(context);
  const page = await context.newPage();
  opened.push({ context, refused });
  return page;
}
test.afterEach(async () => {
  const all = opened.splice(0);
  for (const c of all) await c.context.close();
  expect(all.flatMap(c => c.refused), "what the Content-Security-Policy refused").toEqual([]);
});
// The server's answer, as this page's signed-in browser asks for it.
async function ask(page, action, body = {}) {
  const res = await page.request.post(own.admin + "/api/orders", { data: { action, ...body }, headers: { Origin: own.admin } });
  const data = await res.json();
  return { status: res.status(), data };
}
async function signIn(page) {
  await page.goto(own.admin + "/");
  await signInThroughPage(page, OWNER);
  await expect(page.getByRole("navigation", { name: "Admin" })).toBeVisible();
}
const idle = async (page, ms = 300) => { await page.waitForLoadState("networkidle").catch(() => {}); await page.waitForTimeout(ms); };

// ---- Get started's own controls ----------------------------------------------------------------------------------
const heading = (page) => page.locator("#gsQ");
async function next(page, title) {
  await page.locator("#gsNext").click();
  await expect(heading(page)).toHaveText(title);
  await expect(page.locator("#gsErr")).toBeEmpty();
}
const stepLine = (page) => page.locator("#gsStepLine");
const radio = (page, q, value) => page.locator(`input[name="gsQ-${q}"][value="${value}"]`);

// ===================================================================================================================
test("a fresh install: the seeded answer is cleared, Finish setting up, and the first sign-in lands on Get started", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  // The seed recorded the questions as skipped (as on the shared install); a fresh install has none of it.
  const seeded = sql("SELECT value FROM global_settings WHERE key = 'setupWizard'");
  expect(seeded.length).toBe(1);
  expect(JSON.parse(seeded[0].value)).toMatchObject({ dismissedBy: "e2e seed" });
  sql("DELETE FROM global_settings WHERE key = 'setupWizard'");
  expect(sql("SELECT key FROM global_settings WHERE key IN ('setupWizard', 'features')")).toEqual([]);
  expect(sql("SELECT count(*) AS n FROM orders")[0].n).toBe(0);

  const page = await browse(browser, testInfo);
  await page.goto(own.admin + "/");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await dialog.getByLabel("Password").fill(passphrase());
  await dialog.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByRole("heading", { name: "Finish setting up", level: 2 })).toBeVisible();
  await page.getByLabel("Your name").fill(OWNER.name);
  await page.getByLabel("Email (you sign in with it)").fill(OWNER.email);
  await page.getByLabel("Password (at least 12 characters)").fill(OWNER.password);
  await page.getByLabel("Password again").fill(OWNER.password);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(toast(page)).toContainText("Saved. Sign in with your email and new password.");

  // The first sign-in: straight to the setup questions, not to Global settings.
  await signInThroughPage(page, OWNER);
  await expect(page).toHaveURL(/#getstarted$/);
  await expect(page.locator(".admin-hero h1")).toHaveText("Set up OpenDecoDesk for your shop");   // the page's title (the admin hides the hero)
  await expect(heading(page)).toHaveText("What do you make?");
  await expect(stepLine(page)).toHaveText("Step 1 of 4");
  await expect(page).toHaveTitle(/Setup questions/);
  // A fresh run can be skipped from its first screen; there is no Back yet.
  await expect(page.locator("#gsSkipAll")).toHaveText("Skip — I'll set things up myself");
  await expect(page.locator("#gsBack")).toHaveCount(0);
  await expect(page.locator("#gsExit")).toHaveText("Save & exit");
  // The server says the same: new, never started.
  const info = await ask(page, "getSetupWizard");
  expect(info.status).toBe(200);
  expect(info.data).toMatchObject({ status: "ok", fresh: true, state: null });
  expect(info.data.ready).toMatchObject({ stripe: false, shippo: false, cloudflare: false, desktop: false });
  await page.context().storageState({ path: path.join(own.dir, "owner.json") });
});

test("the Home embroidery shop preset, walked through every screen and applied; Make your first shop offers embroidery only", async ({ browser }, testInfo) => {
  test.setTimeout(240_000);
  const page = await browse(browser, testInfo, path.join(own.dir, "owner.json"));
  const sent = [];
  page.on("request", (r) => { if (r.url().endsWith("/api/orders") && r.method() === "POST") { try { sent.push(JSON.parse(r.postData() || "{}")); } catch (e) {} } });
  await page.goto(own.admin + "/#getstarted");
  await expect(heading(page)).toHaveText("What do you make?");
  const rail = page.getByRole("complementary", { name: "Setup questions" });

  // ---- Step 1: what you make. A new install starts with the server's two types ticked.
  const type = (k) => page.locator(`input[name="gsType"][value="${k}"]`);
  await expect(type("embroidery")).toBeChecked();
  await expect(type("dtf")).toBeChecked();
  for (const k of ["screenprint", "vinyl", "dtg", "sublimation"]) await expect(type(k)).not.toBeChecked();
  // At least one type: none ticked is refused, and nothing moves.
  await type("embroidery").uncheck();
  await type("dtf").uncheck();
  // No type ticked: only the setup that fits any work (Contract decorator) is left to start from.
  await expect(page.locator('input[name="gsPreset"]')).toHaveCount(2);
  await expect(page.locator('input[name="gsPreset"][value="contract"]')).toHaveCount(1);
  await page.locator("#gsNext").click();
  await expect(page.locator("#gsErr")).toHaveText("Tick at least one decoration type.");
  await expect(heading(page)).toHaveText("What do you make?");
  // Embroidery only: the common setups that fit it.
  await type("embroidery").check();
  const presets = page.locator('input[name="gsPreset"]');
  await expect(presets).toHaveCount(4);   // the list follows the ticks at once
  expect(await presets.evaluateAll(els => els.map(e => e.value))).toEqual(["", "home-embroidery", "school-stores", "contract"]);
  await expect(page.locator(".gs-presets")).toContainText("One person, embroidery, orders online and at pickup.");
  await expect(presets.first()).toBeChecked();   // "No, I'll answer each question"
  await page.locator(".gs-presets label", { hasText: "Home embroidery shop" }).click();
  await next(page, "How you work");
  await expect(page).toHaveURL(/#getstarted\/f:storefront,digital$/);
  await expect(stepLine(page)).toHaveText("Step 2 of 4 · Question 1 of 17");
  await expect(rail.locator('[data-gs-step="types"]')).toHaveClass(/wiz-done/);
  // The draft is saved on every move: started, the preset and the types, not applied.
  let st = (await ask(page, "getSetupWizard")).data.state;
  expect(st).toMatchObject({ preset: "home-embroidery", step: "f:storefront,digital", appliedAt: null, dismissedAt: null, startedBy: OWNER.email });
  expect(st.answers.types).toEqual(["embroidery"]);

  // ---- Step 2: the preset's answers, screen by screen.
  const expectAnswers = async (answers) => { for (const [q, v] of Object.entries(answers)) await expect(radio(page, q, v), q).toBeChecked(); };
  await expectAnswers({ storefront: "yes", digital: "no" });
  await expect(page.locator('fieldset[data-q="storefront"]')).toContainText("What changes:");
  // Digital is on today and the answer turns it off: the off note says nothing is deleted.
  await expect(page.locator('[data-off-note="digital"]')).toBeVisible();
  await expect(page.locator('[data-off-note="digital"]')).toHaveText(OFF_NOTE);
  await next(page, "How you work");
  await expect(stepLine(page)).toHaveText("Step 2 of 4 · Question 3 of 17");
  await expectAnswers({ shipping: "pickup", onDelivery: "local" });
  await expect(page.locator('fieldset[data-q="shipping"]')).toContainText("Labels need a Shippo key. You can add it on a later page. Until then, offer pickup.");
  await expect(page.locator('[data-off-note="shipping"]')).toBeVisible();
  // The note follows the choice: carriers hides it, pickup shows it again.
  await radio(page, "shipping", "carriers").check();
  await expect(page.locator('[data-off-note="shipping"]')).toBeHidden();
  await radio(page, "shipping", "pickup").check();
  await expect(page.locator('[data-off-note="shipping"]')).toBeVisible();
  await next(page, "How you work");
  await expectAnswers({ production: "yes", designVerification: "yes" });
  await expect(page.locator('fieldset[data-q="production"]')).toContainText("The Run order covers every decoration type, not just embroidery.");
  await expect(page.locator('[data-off-note="production"]')).toBeHidden();
  await next(page, "How you work");
  await expectAnswers({ quotes: "yes", discounts: "yes", giftCards: "no" });
  await expect(page.locator('[data-off-note="giftCards"]')).toBeVisible();
  await radio(page, "giftCards", "yes").check();
  await expect(page.locator('[data-off-note="giftCards"]')).toBeHidden();
  await radio(page, "giftCards", "no").check();
  await next(page, "How you work");
  await expectAnswers({ emailCampaigns: "no", net30: "no" });
  await next(page, "How you work");
  // Customer garments are off today (no off note for something that isn't on); the preset turns them on.
  await expectAnswers({ ownGarments: "yes", rush: "no" });
  await expect(page.locator('[data-off-note="ownGarments"]')).toHaveCount(0);
  // One question alone on its screen: the question is the heading.
  await next(page, "Do you want to keep your books here (expenses, accounts, reconciling, closing months)?");
  await expectAnswers({ bookkeeping: "yes" });
  await expect(radio(page, "bookkeeping", "no").locator("..")).toContainText("No, my bookkeeper uses something else");
  await next(page, "How you work");
  await expect(stepLine(page)).toHaveText("Step 2 of 4 · Question 15 of 17");
  await expectAnswers({ scheduling: "no", supplies: "yes", timeClock: "no" });

  // ---- The end of Step 2: what you'll use.
  await next(page, "Here's what you'll use");
  await expect(stepLine(page)).toHaveText("Step 2 of 4");
  const main = page.locator(".wiz-body");
  await expect(main).toContainText("What you make: Embroidery");
  const onList = await page.locator(".gs-sum").first().locator("li").allInnerTexts();
  const offList = await page.locator(".gs-sum").nth(1).locator("li").allInnerTexts();
  const names = (list) => list.map(t => t.replace(/^[✓○]\s*/, "").replace(/\s*\((on|off)\)$/, "").trim());
  expect(names(onList)).toEqual(["Online shop", "Run order and production", "Bookkeeping", "Design approval", "Quotes", "Discount codes",
    "Customer-supplied garments", "Supplies stock"]);
  expect(names(offList)).toEqual(["Carrier shipping", "Digital products", "Gift cards", "Email campaigns", "Scheduling and capacity", "Time clock",
    "Net 30 terms", "Rush fee"]);

  // ---- Step 3: the detail pages, in order (no Shipping, Hours or Time clock page: those are off).
  await next(page, "Connect your Cloudflare account");
  await expect(stepLine(page)).toHaveText("Step 3 of 4");
  const cf = page.locator('.gs-key[data-service="cloudflare"]');
  await expect(cf.locator("[data-key-state]")).toHaveText("Not set.");
  await expect(cf.locator("#gsCfLink")).toHaveAttribute("href", /^https:\/\/dash\.cloudflare\.com\//);
  // Skipped: marked so on the rail ("–", read out as skipped).
  await page.locator("#gsSkip").click();
  await expect(heading(page)).toHaveText("Where is your business, and what's it called?");
  await expect(rail.locator('[data-gs-step="d:cloudflare"]')).toHaveClass(/wiz-warn/);
  await expect(rail.locator('[data-gs-step="d:cloudflare"]')).toContainText("(skipped)");
  await expect(page.locator(".wiz-help a", { hasText: "Open the full settings" })).toHaveAttribute("href", "#settings/business");

  // D1: the business and its time zone, each checked before moving on.
  await page.locator("#gsBizName").fill(BIZ);
  await page.locator("#gsBizSupport").fill("not-an-email");
  await page.locator("#gsNext").click();
  await expect(page.locator("#gsErr")).toHaveText("That doesn't look like an email address: the contact email.");
  await page.locator("#gsBizSupport").fill(OWNER.email);
  await page.locator("#gsBizOwner").fill("owner@example.com");
  await page.locator("#gsTz").fill("Mars/Olympus");
  await page.locator("#gsNext").click();
  await expect(page.locator("#gsErr")).toHaveText("That isn't a time zone this site knows. Use a name like America/Chicago.");
  await page.locator("#gsTz").fill("America/Chicago");
  await expect(page.locator("#gsCountry")).toHaveValue("US");
  await next(page, "How do customers pay you?");

  // D2: no Stripe key yet, so the preset leaves Card off; the key panel asks for Cloudflare first.
  const pay = (k) => page.locator(`input[name="gsPay"][value="${k}"]`);
  await expect(pay("card")).not.toBeChecked();
  for (const k of ["venmo", "zelle", "check"]) await expect(pay(k)).toBeChecked();
  await expect(pay("card").locator("..")).toContainText("Needs a Stripe key. You can add it below.");
  await expect(page.locator('.gs-key[data-service="stripe"]')).toContainText("Connect Cloudflare to do this here.");
  await expect(page.locator('.gs-key[data-service="stripe"] [data-key-input]')).toHaveCount(0);
  await page.locator("#gsBizVenmo").fill("bad name!");
  await page.locator("#gsNext").click();
  await expect(page.locator("#gsErr")).toHaveText("A Venmo username has only letters, numbers, - and _.");
  await page.locator("#gsBizVenmo").fill("@example-embroidery");
  await page.locator("#gsBizZelle").fill(OWNER.email);
  await page.locator("#gsBizMail").fill("1 Example Street, Springfield, IL 62701");
  await next(page, "Do you collect sales tax?");

  // D3: a new install collects none; Illinois at 6.25%.
  await expect(page.locator('input[name="gsTaxCollect"][value="no"]')).toBeChecked();
  await expect(page.locator("#gsTaxFields")).toBeHidden();
  await page.locator('input[name="gsTaxCollect"][value="yes"]').check();
  await expect(page.locator("#gsTaxFields")).toBeVisible();
  await page.locator("#gsTaxRate").fill("6.25");
  await expect(page.locator("#gsTaxState")).toHaveAttribute("maxlength", "2");   // a US home state: two letters at most
  await page.locator("#gsTaxState").fill("I");
  await page.locator("#gsNext").click();
  await expect(page.locator("#gsErr")).toHaveText("The home state is its 2-letter code, like OH.");
  await page.locator("#gsTaxState").fill("IL");
  await next(page, "How do your emails go out?");

  // D5: no way to send yet; the "shipped" email is no use to a pickup shop.
  await expect(main).toContainText("No way to send email is set up yet.");
  await expect(page.locator('.gs-key[data-service="resend"]')).toContainText("Connect Cloudflare to do this here.");
  await expect(page.locator('.gs-key[data-service="mailboxKey"]')).toBeVisible();
  await page.locator('input[name="gsEmail"][value="shipped"]').uncheck();
  await next(page, "Spam protection and file storage");
  await expect(page.locator('.gs-key[data-service="turnstile"]')).toContainText("Connect Cloudflare to do this here.");
  await expect(page.locator('.gs-key[data-service="r2"]')).toContainText("Connect Cloudflare to do this here.");

  // D6: embroidery prices, stitch pricing ticked by the preset.
  await next(page, "How do you price embroidery?");
  await expect(rail.locator('[data-gs-step="d:pricing:embroidery"]')).toContainText("Prices: Embroidery");
  await expect(page.locator('input[name="gsPriceBool"][value="stitchPricing"]')).toBeChecked();
  await page.locator("#gsPrice-centsPer1000").fill("1.50");
  await page.locator("#gsPrice-minStitches").fill("-5");
  await page.locator("#gsNext").click();
  await expect(page.locator("#gsErr")).toHaveText("Minimum stitches billed: a whole number.");
  await page.locator("#gsPrice-minStitches").fill("3000");
  await page.locator("#gsPrice-minCents").fill("5");
  await next(page, "Your embroidery machines");

  // D7: no machines yet; the preset's Machine A, checked before moving on.
  await expect(main).toContainText("You have no machines yet.");
  const mrow = page.locator("[data-mrow]");
  await expect(mrow).toHaveCount(1);
  await expect(mrow.locator('[data-m="name"]')).toHaveValue("Machine A");
  await expect(mrow.locator('[data-m="spm"]')).toHaveValue("700");
  await mrow.locator('[data-m="heads"]').fill("51");
  await page.locator("#gsNext").click();
  await expect(page.locator("#gsErr")).toHaveText("Machine A: heads is a whole number from 1 to 50.");
  await mrow.locator('[data-m="heads"]').fill("1");
  await next(page, "Which supplies do you want to count?");

  // D9: the embroidery starters, the preset's four ticked; Needles left out.
  const sup = (id) => page.locator(`input[name="gsSupply"][value="${id}"]`);
  expect(await page.locator('input[name="gsSupply"]').evaluateAll(els => els.map(e => e.value))).toEqual(["backing", "bobbins", "needles", "thread"]);
  for (const id of ["backing", "bobbins", "needles", "thread"]) await expect(sup(id)).toBeChecked();
  await sup("needles").uncheck();
  await next(page, "When does a sale count in your books?");
  await expect(page.locator('input[name="gsSaleDate"][value="shipped"]')).toBeChecked();
  await next(page, "Your fees and targets");
  await expect(page.locator("#gsFeePct")).toHaveValue("2.9");
  await page.locator("#gsFeePct").fill("25");
  await page.locator("#gsNext").click();
  await expect(page.locator("#gsErr")).toHaveText("The card fee is a percent from 0 to 20.");
  await page.locator("#gsFeePct").fill("2.9");
  await page.locator("#gsFeeSupplies").fill("0.25");
  await next(page, "A few more choices");

  // D13: only the parts for what is on: discount codes and the customer garments' waiver line.
  const legends = await page.locator(".wiz-body fieldset legend").allInnerTexts();
  expect(legends).toEqual(["Discount codes", "Customer garments"]);
  await expect(page.locator('input[name="gsDiscMultiple"]')).not.toBeChecked();
  await page.locator("#gsWaiver").fill("Example Embroidery is not responsible for garments left over 30 days.");
  await next(page, "Your team");
  await expect(page.locator("#gsSkip")).toHaveCount(0);   // nothing to skip on this page
  await expect(page.getByRole("link", { name: "Open the Users page" })).toHaveAttribute("href", "#users");
  await next(page, "Your first shop");
  await expect(main).toContainText("After you apply, press Make your first shop to open Shop setup.");
  await expect(page.locator("#gsSkip")).toHaveCount(0);

  // ---- Step 4: was → will be, with nothing saved yet.
  await next(page, "Review and apply");
  await expect(stepLine(page)).toHaveText("Step 4 of 4");
  const review = page.locator("#gsReview");
  await expect(review.locator("#gsApply")).toBeEnabled();
  expect((await ask(page, "getSetupWizard")).data.state.appliedAt).toBeNull();
  const row = (section, label) => review.locator(`details[data-section="${section}"] tr`, { has: page.locator("td:first-child", { hasText: label }) }).first();
  const expectRow = async (section, label, was, willBe) => {
    const cells = await row(section, label).locator("td").allInnerTexts();
    expect(cells, section + " · " + label).toEqual([cells[0], was, willBe]);
  };
  await expectRow("decoration", "Decoration types", "Embroidery, DTF transfers", "Embroidery");
  await expectRow("decoration", "Prices · Embroidery · Price by stitch count", "Off", "On (turns on)");
  await expectRow("decoration", "Prices · Embroidery · Price per 1,000 stitches", "$0.00", "$1.50");
  await expectRow("decoration", "Prices · Embroidery · Minimum price per piece", "$0.00", "$5.00");
  for (const f of ["Carrier shipping", "Digital products", "Gift cards", "Email campaigns", "Scheduling and capacity"]) await expectRow("features", f, "On", "Off (turns off)");
  await expectRow("features", "Customer-supplied garments", "Off", "On (turns on)");
  await expectRow("features", "Online shop", "On", "On");
  await expect(row("features", "Online shop")).toHaveClass("gs-same");
  await expectRow("payments", "Card", "On", "Off (turns off)");
  await expectRow("payments", "Pay on pickup or delivery", "Off", "On (turns on)");
  await expectRow("payments", "Pay on pickup only on a local sale", "Off", "On (turns on)");
  await expectRow("payments", "Gift card at checkout", "On", "Off (turns off)");
  await expectRow("business", "Business name", "(none)", BIZ);
  await expectRow("business", "Venmo username", "(none)", "example-embroidery");
  await expectRow("locale", "Time zone", "(none)", "America/Chicago");
  await expectRow("salesTax", "Tax rate (%)", "0", "6.25");
  await expectRow("salesTax", "Home state", "(none)", "IL");
  await expectRow("email", "\"Shipped\" email", "On", "Off (turns off)");
  await expectRow("pricing", "Shop supplies per piece ($)", "0", "0.25");
  await expect(review.locator('details[data-section="accounting"] summary')).toHaveText("Bookkeeping — no change");
  await expect(review.locator('details[data-section="discountRules"] summary')).toHaveText("Discount codes — no change");
  await expect(review.locator("details", { hasText: "Will be added" }).locator("li")).toHaveText(["Machine: Machine A", "Supply: Backing", "Supply: Bobbins", "Supply: Thread"]);

  // ---- Apply: one save of every changed section with the setup answers, then the machine and supplies one by one.
  sent.length = 0;
  await review.locator("#gsApply").click();
  await expect(heading(page)).toHaveText("You're set up");
  await expect(stepLine(page)).toHaveText("Done");
  await expect(page).toHaveURL(/#getstarted\/done$/);
  const saves = sent.filter(b => b.action === "saveGlobalSettingsAll");
  expect(saves).toHaveLength(1);
  const s = saves[0].settings;
  expect(Object.keys(s).sort()).toEqual(["business", "decoration", "email", "features", "locale", "payments", "pricing", "salesTax", "setupWizard"]);
  expect(s.features).toEqual({ shipping: false, digital: false, giftCards: false, emailCampaigns: false, ownGarments: true, scheduling: false,
    ownGarmentsWaiver: "Example Embroidery is not responsible for garments left over 30 days." });
  expect(s.setupWizard.preset).toBe("home-embroidery");
  expect(s.setupWizard.answers.types).toEqual(["embroidery"]);
  expect(s.decoration.types).toEqual(["embroidery"]);
  expect(s.decoration.pricing.embroidery).toMatchObject({ stitchPricing: true, centsPer1000: 150, minStitches: 3000, minCents: 500 });
  expect(sent.filter(b => b.action === "saveMachine").map(b => b.machine.name)).toEqual(["Machine A"]);
  expect(sent.filter(b => b.action === "saveSupply").map(b => b.supply.name)).toEqual(["Backing", "Bobbins", "Thread"]);
  expect(sent.some(b => b.action === "saveServiceKey")).toBe(false);
  // Done: what changed, what was added, and what is still to do.
  await expect(main).toContainText("Your settings are saved and already live.");
  await expect(main).toContainText("Changed: Decoration types, Features, Payment methods, Business profile, Region, Sales tax, Email, Pricing.");
  await expect(main).toContainText("Added: Machine A, Backing, Bobbins, Thread.");
  await expect(page.locator("#gsStillToDo")).toContainText("Still to do");
  await expect(page.locator("#gsRetry")).toHaveCount(0);
  await expect(page.locator("#gsNext")).toHaveCount(0);
  await expect(page.locator("#gsExit")).toHaveCount(0);

  // The server: applied, by whom, with what was made noted so a retry or re-run never makes it twice.
  st = (await ask(page, "getSetupWizard")).data;
  expect(st.fresh).toBe(false);
  expect(st.state).toMatchObject({ preset: "home-embroidery", appliedBy: OWNER.email, dismissedAt: null });
  expect(st.state.appliedAt).toBeTruthy();
  expect(st.state.appliedAnswers.types).toEqual(["embroidery"]);
  expect(Object.keys(st.state.created).sort()).toEqual(["m1", "s:backing", "s:bobbins", "s:thread"]);
  expect((await ask(page, "listMachines")).data.machines.map(m => m.name)).toEqual(["Machine A"]);
  expect((await ask(page, "listSupplies", { includeInactive: true })).data.supplies.map(x => x.name).sort()).toEqual(["Backing", "Bobbins", "Thread"]);
  const audit = (await ask(page, "getAuditLog", { filter: "settings.setup_wizard_applied" })).data.entries;
  expect(audit).toHaveLength(1);
  const detail = typeof audit[0].detail === "string" ? JSON.parse(audit[0].detail) : audit[0].detail;
  expect(detail).toMatchObject({ preset: "home-embroidery" });
  expect(detail.sectionsChanged).toEqual(["Region", "Features", "Payment methods", "Sales tax", "Business profile", "Email", "Pricing", "Decoration types"]);

  // ---- Make your first shop: Shop setup, offering only what the answers turned on.
  await expect(page.getByRole("link", { name: "Add your team" })).toHaveAttribute("href", "#users");
  await expect(page.getByRole("link", { name: "Go to Home" })).toHaveAttribute("href", "#home");
  await page.getByRole("link", { name: "Make your first shop" }).click();
  await expect(page).toHaveURL(/#wizard\/new$/);
  await expect(page.locator(".wiz-screen h2.wiz-q")).toHaveText("What's the shop called?");
  await page.getByPlaceholder("e.g. Northside Rowing Club").fill(SHOP);
  await page.locator("#wizNext").click();
  await expect(page.locator(".wiz-screen h2.wiz-q")).toHaveText("How will you decorate for this shop?");
  const deco = page.locator('input[name="wizDeco"]');
  expect(await deco.evaluateAll(els => els.map(e => e.value))).toEqual(["embroidery"]);
  await expect(deco).toBeChecked();
  await expect(page.locator("#wizDecoFromSetup")).toContainText("Picked up from your setup answers");
  await expect(page.locator("#wizDecoFromSetup a")).toHaveAttribute("href", "#getstarted");
  await page.locator("#wizNext").click();
  await expect(page.locator(".wiz-screen h2.wiz-q")).toHaveText("How do customers get their order?");
  // Carrier shipping is off: no Shipping choice.
  await expect(page.locator('input[name="wizDel"]')).toHaveCount(2);
  await expect(page.locator('input[name="wizDel"][value="shipping"]')).toHaveCount(0);
  await page.locator("#wizNext").click();
  await expect(page.locator(".wiz-screen h2.wiz-q")).toHaveText("How can customers pay?");
  // Card is off for every shop: named, not offered.
  expect(await page.locator('input[name="wizPay"]').evaluateAll(els => els.map(e => e.value))).toEqual(["venmo", "zelle", "check"]);
  await expect(page.locator("#wizPayOff")).toHaveText("Card is turned off for every shop. You can turn it on in Settings → Global settings → Payment methods.");
});

test("the menu, Global settings and Setup status follow the applied answers", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const page = await browse(browser, testInfo, path.join(own.dir, "owner.json"));
  await page.goto(own.admin + "/#home");
  const nav = page.getByRole("navigation", { name: "Admin" });
  await expect(nav).toBeVisible();
  await idle(page);
  // Home: applied, so no "Finish the setup questions" banner.
  await expect(page.locator("#gsHomeBox .gs-banner")).toHaveCount(0);
  // The menu (the button row and the phone sheet): pages of what is off are left out, the rest are there.
  const pages = (h) => nav.locator(`[data-h="${h}"]`);
  for (const h of ["machines", "threads", "hoops", "runorder", "supplies", "quotes", "discounts", "expenses", "getstarted", "setup"]) expect(await pages(h).count(), h).toBeGreaterThan(0);
  for (const h of ["capacity", "transfers", "runtransfer", "giftcards", "giftliability", "timesheets", "packages", "campaigns"]) await expect(pages(h), h).toHaveCount(0);
  // Settings → Setup questions, straight after Global settings.
  const settings = await page.evaluate(() => {
    const g = [...document.querySelectorAll("#adminNav .admin-nav-group")].find(x => { const d = x.querySelector(":scope > .admin-nav-drop"); return d && d.textContent.trim() === "Settings"; });
    return g ? [...g.querySelectorAll(".admin-nav-menu button")].map(b => b.textContent.trim()) : [];
  });
  expect(settings.indexOf("Setup questions")).toBe(settings.indexOf("Global settings") + 1);
  expect(settings.indexOf("Global settings")).toBeGreaterThanOrEqual(0);
  // A page of a switched-off feature says so.
  await page.goto(own.admin + "/#giftcards");
  await expect(page.locator("#featureOffPanel")).toHaveAttribute("data-feature", "giftCards");

  // Global settings: each answer, in its own section.
  await page.goto(own.admin + "/#settings");
  await expect(page.locator("#gBizName")).toHaveValue(BIZ);
  await idle(page);
  await expect(page.locator("#gBizSupportEmail")).toHaveValue(OWNER.email);
  await expect(page.locator("#gBizVenmo")).toHaveValue("example-embroidery");
  await expect(page.locator("#gLocaleTimeZone")).toHaveValue("America/Chicago");
  const feat = (k) => page.locator(`#gFeatRow-${k} input[data-feature="${k}"]`);
  for (const k of ["storefront", "production", "bookkeeping", "designVerification", "quotes", "discounts", "ownGarments", "supplies"]) await expect(feat(k), k).toBeChecked();
  for (const k of ["shipping", "digital", "giftCards", "emailCampaigns", "scheduling", "timeClock"]) await expect(feat(k), k).not.toBeChecked();
  await expect(page.locator("#gFeatRow-production")).toContainText("Run order and production");
  await expect(page.locator('#gDecoration .gDecoType[data-feature="embroidery"]')).toBeChecked();
  await expect(page.locator('#gDecoration .gDecoType[data-feature="dtf"]')).not.toBeChecked();
  await expect(page.locator("#gPayCard")).not.toBeChecked();
  for (const id of ["gPayVenmo", "gPayZelle", "gPayCheck", "gPayOnDelivery", "gPayOnDeliveryLocal"]) await expect(page.locator("#" + id), id).toBeChecked();
  await expect(page.locator("#gPayNet30")).not.toBeChecked();
  await expect(page.locator("#gPayGiftCard")).toHaveCount(0);   // gift cards are off
  // Setup status: the questions are answered.
  const sq = page.locator('#gSetupStatus .setup-row[data-key="setupQuestions"]');
  await expect(sq).toHaveAttribute("data-ready", "1");
  await expect(sq).toContainText("Setup questions");
  await expect(sq).toContainText("Ready");
  await expect(sq.locator("strong")).toHaveCount(1);   // the label only: no note once applied
  // No banner, no one-time card; the button to run them again.
  await expect(page.locator("#gsSettingsBox .gs-banner")).toHaveCount(0);
  await expect(page.locator("#gsNewCard")).toHaveCount(0);
  await expect(page.locator("#gsRunAgain")).toHaveText("Run the setup questions again");
  await expect(page.locator("#gsRunAgain")).toHaveAttribute("href", "#getstarted");
  const status = (await ask(page, "getSetupStatus")).data.items.find(i => i.key === "setupQuestions");
  expect(status).toMatchObject({ ready: true, level: "optional", label: "Setup questions" });
});

test("Skip on another fresh state goes to Global settings, and the questions never open by themselves again", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  // Fresh again: no feature switches saved and no setup answers (and still no orders).
  sql("DELETE FROM global_settings WHERE key IN ('setupWizard', 'features')");
  expect(sql("SELECT count(*) AS n FROM orders")[0].n).toBe(0);

  const page = await browse(browser, testInfo);
  await signIn(page);
  await expect(page).toHaveURL(/#getstarted$/);
  await expect(heading(page)).toHaveText("What do you make?");
  expect((await ask(page, "getSetupWizard")).data).toMatchObject({ fresh: true, state: null });
  await page.locator("#gsSkipAll").click();
  await expect(page).toHaveURL(/#settings$/);
  await expect(page.locator("#gs-business")).toBeVisible();
  await idle(page);
  // Recorded as skipped by the owner; nothing else saved (no feature switches, nothing applied).
  const info = (await ask(page, "getSetupWizard")).data;
  expect(info.fresh).toBe(false);
  expect(info.state).toMatchObject({ dismissedBy: OWNER.email, appliedAt: null });
  expect(info.state.dismissedAt).toBeTruthy();
  expect(sql("SELECT key FROM global_settings WHERE key = 'features'")).toEqual([]);
  const sq = page.locator('#gSetupStatus .setup-row[data-key="setupQuestions"]');
  await expect(sq).toHaveAttribute("data-ready", "1");
  await expect(sq).toContainText("Skipped. You can answer them any time under Settings → Setup questions.");
  await expect(page.locator("#gsNewCard")).toHaveCount(0);
  await expect(page.locator("#gsRunAgain")).toBeVisible();

  // Signing in again: Global settings (setup status has things to do), never the questions.
  const again = await browse(browser, testInfo);
  await signIn(again);
  await idle(again, 800);
  await expect(again).toHaveURL(/#settings$/);
  await expect(again.locator("#gsQ")).toHaveCount(0);
  // Home stays Home, with no banner to finish them.
  await again.goto(own.admin + "/#home");
  await idle(again);
  await expect(again).toHaveURL(/#home$/);
  await expect(again.locator("#gsHomeBox .gs-banner")).toHaveCount(0);
  // Opened by hand from the menu they are a re-run: no Skip any more.
  await again.goto(own.admin + "/#getstarted");
  await expect(heading(again)).toHaveText("What do you make?");
  await expect(again.locator("#gsSkipAll")).toHaveCount(0);
  expect((await ask(again, "getSetupWizard")).data.state.dismissedAt).toBe(info.state.dismissedAt);
});
