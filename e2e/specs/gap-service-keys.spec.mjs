// Service keys set from the app (phase 11): Settings → Setup questions' key panels (public/admin-getstarted.js
// keyPanelHtml / saveKey / removeKey / askPassword / postKey), and the server's getServiceKeysStatus, saveServiceKey and
// removeServiceKey (functions/api/orders.js, functions/_lib/serviceKeys.js, the settings.global full item in
// functions/_lib/permissions.js).
//
// No outside service is ever called. The e2e install has no Cloudflare key (CF_API_TOKEN), so the real server refuses
// every key with "Connect your Cloudflare account first" before it calls anything, and a Cloudflare key that doesn't
// look like one is refused before Cloudflare is asked. Those refusals, the password asked again (a wrong one too) and
// the roles are checked against the real server. What the page does with a key that was checked and saved (and
// removed) is checked with the server's answers stood in for by page.route: those requests never leave the browser.
//
//   - The server: the status of every service (never a key, the mailbox key's value nowhere in the answer), the
//     refusals in order (unknown service, a wrong password, needs_cloudflare, a Cloudflare key that isn't one, File
//     storage and the mailbox key not removable), the audit (service and code, never the key or password), and the
//     roles (Manager reads but can't save or remove, Back office and Production nothing, a role at Edit but not Full).
//   - The page, real server: D0 "Connect your Cloudflare account" (its key panel, the token link, Open the full
//     settings), "Paste the key first.", the password window (Cancel sends nothing; a wrong password; the server's
//     refusal), and every other panel's "Connect Cloudflare to do this here" with its link to D0.
//   - The page, stood-in answers: each panel's state (mode, last 4, not working yet), Replace, Switch to live keys, a
//     publishable key refused on the page, what was sent (the key in serviceKey, the password, nothing in any draft),
//     the answer shown (account, mode, webhook made or reused, notes and what's left) and Ready after the state is read
//     again, the Turnstile and R2 and mailbox panels, the domain prompt, errors and an unreachable server, and Remove
//     (confirm, the password, the webhook removed, a refusal).
//   - Manager and a role at Edit: "Only an admin can set keys.", no box, no Remove, even with keys set.
// In ALONE: following the "Connect Cloudflare" link saves the setup questions' draft (the e2e seed has them skipped);
// the end puts them back to skipped.
import crypto from "node:crypto";
import fs from "node:fs";
import { request as playwrightRequest } from "@playwright/test";
import { test, expect, ADMIN, openAdmin, signInThroughPage, callApi, apiContext, freshIp, slug, user } from "../fixtures.mjs";
import { DEV_VARS } from "../lib/install.mjs";

const USERS = { path: "/api/admin-users" };
const SERVICES = ["stripe", "shippo", "resend", "turnstile", "r2", "mailboxKey", "cloudflare"];
const NEEDS_CF = "Connect your Cloudflare account first: the keys are saved on the site through it.";
const NEEDS_CF_REMOVE = "Connect your Cloudflare account first: keys are removed from the site through it.";
const NO_ROLE = "Your role can't do this. Ask an admin.";
const MANUAL = "Set it by hand with npm run setup, or in Cloudflare's dashboard under the Worker's Variables and Secrets. See docs/accounts-and-keys.md.";
// Obviously fake keys (never the real shapes): only stood-in answers ever see them.
const FAKE = "test-key-for-stub";

const strongPassword = () => "Desk-" + crypto.randomBytes(15).toString("base64url");
const client = (workerIndex) => playwrightRequest.newContext({ baseURL: ADMIN, extraHTTPHeaders: { Origin: ADMIN, "CF-Connecting-IP": freshIp(workerIndex) } });
const tryApi = (ctx, action, body = {}) => callApi(ctx, action, body, { allowError: true, withStatus: true });
const panel = (page, service) => page.locator(`.gs-key[data-service="${service}"]`);
const pwForm = (page) => page.locator("#gsPwForm");
const screenTitle = (page) => page.locator("#gsQ");

// A user of `roleKey` made through the owner's session, its first password replaced, signed in on a client of its own.
async function makeUser(api, roleKey, name, workerIndex) {
  const tag = slug("sk");
  const who = { email: tag + "@example.test", password: strongPassword() };
  const made = await api("create", { name: name + " " + tag.slice(-4), email: who.email, role: roleKey }, USERS);
  const ctx = await client(workerIndex);
  let res = await ctx.post("/api/admin-session", { data: { email: who.email, key: made.temporaryPassword } });
  expect((await res.json()).pending).toBe("password");
  res = await ctx.post("/api/admin-password", { data: { action: "change", current: made.temporaryPassword, next: who.password } });
  expect((await res.json()).status).toBe("ok");
  res = await ctx.post("/api/admin-session", { data: { email: who.email, key: who.password } });
  expect(res.status()).toBe(200);
  return { id: made.user.id, who, ctx };
}
async function dropUser(api, u) {
  if (!u) return;
  if (u.ctx) await u.ctx.dispose().catch(() => {});
  await api("setRole", { id: u.id, role: "production" }, { ...USERS, allowError: true });
  await api("setStatus", { id: u.id, status: "disabled" }, { ...USERS, allowError: true });
}
async function signedInPage(as, u) {
  const p = await as(null);
  await p.goto(ADMIN + "/#home");
  await signInThroughPage(p, u.who);
  await expect(p.getByRole("navigation", { name: "Admin" })).toBeVisible();
  return p;
}
// The setup questions back to skipped, as the e2e seed leaves them (following "Connect Cloudflare" saved a draft).
async function restoreSetupQuestions(api) {
  const st = (await api("getSetupWizard", {})).state;
  if (!st || !st.dismissedAt || (st.startedAt && !st.appliedAt && !st.dismissedAt)) await api("saveSetupWizard", { dismiss: true });
  const after = (await api("getSetupWizard", {})).state;
  expect(after && after.dismissedAt, "the setup questions are skipped again").toBeTruthy();
}

// The server's answers stood in for: getServiceKeysStatus from `keys()`, saveServiceKey / removeServiceKey from the
// handlers (a refusal when none), every other call to the real server. `sent` lists each request's body.
async function standIn(page, { keys, onSave, onRemove, ready }) {
  const sent = [];
  await page.route(ADMIN + "/api/orders", async (route) => {
    let body = {};
    try { body = JSON.parse(route.request().postData() || "{}"); } catch (e) { body = {}; }
    sent.push(body);
    if (body.action === "getServiceKeysStatus") {
      return route.fulfill({ json: { status: "ok", keys: { services: keys(), tokenLink: "https://dash.cloudflare.com/profile/api-tokens?stub=1" } } });
    }
    if (body.action === "getSetupWizard" && ready) {
      const res = await route.fetch();
      const data = await res.json();
      return route.fulfill({ response: res, json: { ...data, ready: { ...(data.ready || {}), ...ready() } } });
    }
    if (body.action === "saveServiceKey" || body.action === "removeServiceKey") {
      const h = body.action === "saveServiceKey" ? onSave : onRemove;
      if (h) {
        const r = await h(body);
        if (r === "abort") return route.abort("failed");
        return route.fulfill({ status: r.status || 200, json: r.json });
      }
      return route.fulfill({ status: 400, json: { status: "error", message: "No stand-in for " + body.action } });
    }
    return route.continue();
  });
  return sent;
}
const row = (o = {}) => ({ set: false, mode: "", last4: "", ready: false, needs: "", ...o });
const connected = (over = {}) => ({
  stripe: row(), shippo: row(), resend: row(), turnstile: row(), r2: row(), mailboxKey: row(),
  cloudflare: row({ set: true, last4: "abcd", ready: true }), ...over,
});
async function typePassword(page, pw, { remove = false } = {}) {
  await expect(pwForm(page)).toBeVisible();
  await expect(pwForm(page)).toContainText(`To ${remove ? "remove" : "save"} a key, type your own password again. You stay signed in either way.`);
  await expect(page.locator("#gsPw")).toBeFocused();
  await page.locator("#gsPw").fill(pw);
  await pwForm(page).getByRole("button", { name: remove ? "Remove the key" : "Save the key" }).click();
  await expect(pwForm(page)).toHaveCount(0);
}

test.afterAll(async () => {
  const ctx = await apiContext("owner");
  try {
    const st = (await callApi(ctx, "getSetupWizard", {})).state;
    if (!st || !st.dismissedAt) await callApi(ctx, "saveSetupWizard", { dismiss: true }, { allowError: true });
  } finally { await ctx.dispose(); }
});

// ---- The server ----------------------------------------------------------------------------------------------------
test("The server: each service's state without a key, and saveServiceKey / removeServiceKey refused in order without a Cloudflare key", async ({ api }, testInfo) => {
  test.setTimeout(90_000);
  const vars = fs.readFileSync(DEV_VARS, "utf8");
  const mailboxValue = (/VENDOR_CREDENTIALS_KEY\s*=\s*"?([^"\n]+)"?/.exec(vars) || [])[1];
  expect(mailboxValue, "the install has a mailbox key").toBeTruthy();

  const status = await api("getServiceKeysStatus", {});
  expect(Object.keys(status.keys.services).sort()).toEqual([...SERVICES].sort());
  for (const s of SERVICES) expect(Object.keys(status.keys.services[s]).sort(), s).toEqual(["last4", "mode", "needs", "ready", "set"]);
  // No Cloudflare key: every other service needs it first; the Cloudflare key itself needs nothing.
  for (const s of SERVICES) expect(status.keys.services[s].needs, s).toBe(s === "cloudflare" ? "" : "cloudflare");
  expect(status.keys.services.cloudflare).toEqual({ set: false, mode: "", last4: "", ready: false, needs: "" });
  expect(status.keys.services.stripe).toEqual({ set: false, mode: "", last4: "", ready: false, needs: "cloudflare" });
  // The mailbox key and file storage are there (the e2e install sets them): set and ready, with no last 4 for either.
  expect(status.keys.services.mailboxKey).toEqual({ set: true, mode: "", last4: "", ready: true, needs: "cloudflare" });
  expect(status.keys.services.r2).toEqual({ set: true, mode: "", last4: "", ready: true, needs: "cloudflare" });
  // The token link opens Cloudflare with the permissions filled in, the bot check's among them.
  expect(status.keys.tokenLink).toMatch(/^https:\/\/dash\.cloudflare\.com\/profile\/api-tokens\?permissionGroupKeys=/);
  expect(decodeURIComponent(status.keys.tokenLink)).toContain('"key":"challenge_widgets","type":"edit"');
  expect(JSON.stringify(status), "the mailbox key's value is never sent").not.toContain(mailboxValue);

  // An admin of this test's own (the password checks spend its own sign-in budget, not the owner's).
  let admin = null;
  try {
    admin = await makeUser(api, "admin", "Example Keys Admin", testInfo.workerIndex);
    const c = admin.ctx, pw = admin.who.password;
    const auditIds = async (a) => new Set((await api("getAuditLog", { filter: a, limit: 200 })).entries.map(e => e.id));
    const before = { failed: await auditIds("settings.service_key_failed"), saved: await auditIds("settings.service_key_saved"), removed: await auditIds("settings.service_key_removed") };

    // An unknown service is refused before the password is checked.
    let r = await tryApi(c, "saveServiceKey", { service: "paypal", password: "" });
    expect(r.status).toBe(400); expect(r.data).toMatchObject({ status: "error", message: "That service isn't recognized." });
    r = await tryApi(c, "removeServiceKey", { service: "", password: pw });
    expect(r.status).toBe(400); expect(r.data.message).toBe("That service isn't recognized.");
    // A wrong password: 401 wrong_password, and the session goes on.
    r = await tryApi(c, "saveServiceKey", { service: "stripe", serviceKey: FAKE, password: pw + "x" });
    expect(r.status).toBe(401);
    expect(r.data).toMatchObject({ status: "error", code: "wrong_password", message: "The current password isn't right." });
    r = await tryApi(c, "removeServiceKey", { service: "mailboxKey", password: "" });
    expect(r.status, "Remove asks the password before anything else").toBe(401);
    expect(r.data.code).toBe("wrong_password");
    expect((await tryApi(c, "getServiceKeysStatus")).status, "still signed in").toBe(200);

    // The right password: each service needs the Cloudflare key first (nothing is called).
    for (const s of ["stripe", "shippo", "resend", "turnstile", "r2", "mailboxKey"]) {
      r = await tryApi(c, "saveServiceKey", { service: s, serviceKey: s === "r2" || s === "mailboxKey" ? undefined : FAKE, password: pw });
      expect(r.status, s).toBe(400);
      expect(r.data, s).toMatchObject({ status: "error", code: "needs_cloudflare", message: NEEDS_CF });
    }
    // The Cloudflare key: none pasted, and one that isn't a key, are refused before Cloudflare is asked.
    r = await tryApi(c, "saveServiceKey", { service: "cloudflare", password: pw });
    expect(r.status).toBe(400); expect(r.data.message).toBe("Paste the key Cloudflare showed you.");
    r = await tryApi(c, "saveServiceKey", { service: "cloudflare", serviceKey: "not a key!", password: pw });
    expect(r.status).toBe(400);
    expect(r.data.message).toBe("That doesn't look like a Cloudflare key: it is one line of letters, numbers, - and _. Copy it again from Cloudflare's page.");
    // A key over 500 characters is refused as too long.
    r = await tryApi(c, "saveServiceKey", { service: "shippo", serviceKey: "x".repeat(501), password: pw });
    expect(r.status).toBe(400); expect(r.data).toMatchObject({ code: "wrong_kind", message: "That is too long to be a key. Copy it again." });

    // Remove: File storage and the mailbox key are never removed here; the others need the Cloudflare key.
    r = await tryApi(c, "removeServiceKey", { service: "mailboxKey", password: pw });
    expect(r.status).toBe(400);
    expect(r.data).toMatchObject({ code: "not_removable", message: "The mailbox key isn't removed here: without it the saved mailbox password and vendor logins can't be read." });
    r = await tryApi(c, "removeServiceKey", { service: "r2", password: pw });
    expect(r.status).toBe(400);
    expect(r.data).toMatchObject({ code: "not_removable", message: "File storage isn't removed here: it holds your pictures and files. Remove the buckets in Cloudflare (R2) if you mean to." });
    for (const s of ["stripe", "shippo", "resend", "turnstile", "cloudflare"]) {
      r = await tryApi(c, "removeServiceKey", { service: s, password: pw });
      expect(r.status, s).toBe(400);
      expect(r.data, s).toMatchObject({ code: "needs_cloudflare", message: NEEDS_CF_REMOVE });
    }

    // The audit: each failed save says the service and the code, never the key or the password; no save, no removal.
    const newer = async (a, seen) => (await api("getAuditLog", { filter: a, limit: 200 })).entries.filter(e => !seen.has(e.id) && e.action === a);
    const mine = await newer("settings.service_key_failed", before.failed);
    const details = mine.map(e => (typeof e.detail === "string" ? JSON.parse(e.detail) : e.detail));
    expect(details.map(d => d.service + ":" + d.code).sort()).toEqual(["cloudflare:refused", "cloudflare:refused", "mailboxKey:needs_cloudflare", "r2:needs_cloudflare",
      "resend:needs_cloudflare", "shippo:needs_cloudflare", "shippo:wrong_kind", "stripe:needs_cloudflare", "turnstile:needs_cloudflare"]);
    for (const d of details) expect(Object.keys(d).sort()).toEqual(["code", "service"]);
    const text = JSON.stringify(mine);
    expect(text).not.toContain(FAKE); expect(text).not.toContain("not a key!"); expect(text).not.toContain(pw);
    expect(await newer("settings.service_key_saved", before.saved), "nothing saved").toEqual([]);
    expect(await newer("settings.service_key_removed", before.removed), "nothing removed").toEqual([]);
  } finally {
    await dropUser(api, admin);
  }
});

test("The server: Manager reads the key status but can't save or remove; Back office and Production can't read it; a role at Edit can't either", async ({ api }, testInfo) => {
  const pw = (role) => user(role).password;
  for (const role of ["manager", "staff", "production"]) {
    const c = await apiContext(role, testInfo.workerIndex);
    try {
      const s = await tryApi(c, "getServiceKeysStatus");
      if (role === "manager") { expect(s.status).toBe(200); expect(s.data.keys.services.cloudflare.set).toBe(false); }
      else { expect(s.status, role).toBe(403); expect(s.data.message, role).toBe(NO_ROLE); }
      for (const a of ["saveServiceKey", "removeServiceKey"]) {
        const r = await tryApi(c, a, { service: "shippo", serviceKey: FAKE, password: pw(role) });
        expect(r.status, role + " " + a).toBe(403);
        expect(r.data.message, role + " " + a).toBe(NO_ROLE);
      }
    } finally { await c.dispose(); }
  }
  // A role with Global settings at Edit (not Full): reads, saves setup answers, but no keys.
  const role = (await api("saveRole", { name: "Keys Editor " + slug("r").slice(-6), rank: 20, permissions: { fns: { "home.counts": "read", "settings.global": "edit" } } }, USERS)).role;
  let ed = null;
  try {
    ed = await makeUser(api, role.key, "Example Editor", testInfo.workerIndex);
    expect((await tryApi(ed.ctx, "getServiceKeysStatus")).status).toBe(200);
    for (const a of ["saveServiceKey", "removeServiceKey"]) {
      const r = await tryApi(ed.ctx, a, { service: "stripe", serviceKey: FAKE, password: ed.who.password });
      expect(r.status, a).toBe(403); expect(r.data.message, a).toBe(NO_ROLE);
    }
  } finally {
    await dropUser(api, ed);
    await api("deleteRole", { roleKey: role.key }, { ...USERS, allowError: true });
  }
});

// ---- The page, against the real server ------------------------------------------------------------------------------
test("Connect your Cloudflare account: the key panel, the token link, the password asked again (Cancel, wrong, right) and the server's refusals; every other panel points to it", async ({ api, as }, testInfo) => {
  test.setTimeout(120_000);
  let admin = null;
  try {
    admin = await makeUser(api, "admin", "Example Keys Admin", testInfo.workerIndex);
    const p = await signedInPage(as, admin);
    const sent = [];
    p.on("request", (req) => { if (req.url() === ADMIN + "/api/orders" && req.method() === "POST") { try { sent.push(JSON.parse(req.postData() || "{}")); } catch (e) {} } });

    await openAdmin(p, "getstarted/d:cloudflare");
    await expect(screenTitle(p)).toHaveText("Connect your Cloudflare account");
    await expect(p.locator(".wiz-help")).toContainText("Your keys are kept on Cloudflare, with the app.");
    await expect(p.locator(".wiz-help a", { hasText: "Open the full settings" })).toHaveAttribute("href", "#settings/domain");
    await expect(p.locator(".wiz-step.wiz-current")).toContainText("Connect Cloudflare");
    const cf = panel(p, "cloudflare");
    await expect(cf).toHaveAttribute("aria-label", "Your Cloudflare key");
    await expect(cf.locator("h3")).toHaveText("Your Cloudflare key");
    await expect(cf.locator("[data-key-state]")).toHaveText("Not set.");
    await expect(cf).toContainText("This key can edit Workers and secrets, routes, DNS, R2 storage, Turnstile and D1 databases, and read domain details. Review the account and zones before granting access.");
    const box = cf.locator("[data-key-input]");
    await expect(box).toHaveAttribute("type", "password");
    await expect(box).toHaveAttribute("placeholder", "The key from Cloudflare");
    const link = cf.locator("#gsCfLink");
    await expect(link).toHaveText("Make the key on Cloudflare");
    await expect(link).toHaveAttribute("href", /^https:\/\/dash\.cloudflare\.com\/profile\/api-tokens\?permissionGroupKeys=.*challenge_widgets/);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(cf.locator("[data-key-remove]"), "nothing to remove").toHaveCount(0);
    const save = cf.getByRole("button", { name: "Check and save" });
    const msg = cf.locator("[data-key-msg]");

    // Nothing pasted: said on the panel, the box focused, nothing sent.
    await save.click();
    await expect(msg).toHaveText("Paste the key first.");
    await expect(box).toBeFocused();
    await expect(pwForm(p)).toHaveCount(0);
    // A key, then Cancel in the password window: nothing sent.
    await box.fill("not a key!");
    await save.click();
    await expect(pwForm(p)).toBeVisible();
    await p.locator("#gsPwCancel").click();
    await expect(pwForm(p)).toHaveCount(0);
    await p.waitForTimeout(300);
    expect(sent.filter(b => b.action === "saveServiceKey"), "Cancel sends nothing").toEqual([]);
    await expect(msg).toHaveText("");
    // A wrong password: said on the panel; the person stays signed in.
    await save.click();
    await typePassword(p, admin.who.password + "x");
    await expect(msg).toHaveText("That password isn't right. Try again.");
    await expect(box, "the key box is emptied either way").toHaveValue("");
    await expect(save).toBeEnabled();
    await expect(save).toHaveText("Check and save");
    await expect(p.getByRole("dialog", { name: "Sign in" })).toHaveCount(0);
    // The right password: the server's own refusal (no Cloudflare call for a key that isn't one).
    await box.fill("not a key!");
    await save.click();
    await typePassword(p, admin.who.password);
    await expect(msg).toHaveText("That doesn't look like a Cloudflare key: it is one line of letters, numbers, - and _. Copy it again from Cloudflare's page.");
    const posts = sent.filter(b => b.action === "saveServiceKey");
    expect(posts).toHaveLength(2);
    for (const b of posts) {
      expect(b).toMatchObject({ service: "cloudflare", serviceKey: "not a key!" });
      expect(b.key, "key stays the sign-in").not.toBe("not a key!");
    }
    expect(posts[1].password).toBe(admin.who.password);

    // Every other panel: "Connect Cloudflare to do this here", with the way by hand, no box and no Remove.
    const others = { "d:payments": ["stripe"], "d:email": ["resend", "mailboxKey"], "d:sitekeys": ["turnstile", "r2"] };
    for (const [step, services] of Object.entries(others)) {
      await openAdmin(p, "getstarted/" + step);
      for (const s of services) {
        const k = panel(p, s);
        await expect(k, step + " " + s).toContainText("Connect Cloudflare to do this here. Connect Cloudflare. Or: " + MANUAL);
        await expect(k.locator("[data-key-input], [data-key-save], [data-key-remove]"), s).toHaveCount(0);
        // The e2e install has the mailbox key and file storage (wrangler.e2e.toml), nothing else.
        await expect(k.locator("[data-key-state]"), s).toHaveText(s === "mailboxKey" || s === "r2" ? "Set." : "Not set.");
      }
    }
    await expect(screenTitle(p)).toHaveText("Spam protection and file storage");
    // Its link opens D0 (saving the draft on the way).
    await openAdmin(p, "getstarted/d:payments");
    await expect(panel(p, "stripe").locator("[data-key-state]")).toHaveText("Not set.");
    await panel(p, "stripe").getByRole("link", { name: "Connect Cloudflare" }).click();
    await expect(screenTitle(p)).toHaveText("Connect your Cloudflare account");
    await expect(p).toHaveURL(/#getstarted\/d:cloudflare$/);
    // No key ever went into the draft.
    for (const b of sent.filter(x => x.action === "saveSetupWizard")) expect(JSON.stringify(b)).not.toContain("not a key!");
  } finally {
    await dropUser(api, admin);
    await restoreSetupQuestions(api);
  }
});

// ---- The page, with the server's answers stood in for ---------------------------------------------------------------
test("A key checked and saved (stood-in answers): the state, Replace, Switch to live keys, what is sent, the answer shown and Ready after the state is read again", async ({ page, api }) => {
  test.setTimeout(90_000);
  let stripe = row({ set: true, mode: "test", last4: "4242", ready: false });
  const sent = await standIn(page, {
    keys: () => connected({ stripe, resend: row({ set: true, last4: "wxyz", ready: true }), r2: row({ set: true, ready: false }) }),
    onSave: async (b) => {
      if (b.service === "stripe") {
        stripe = row({ set: true, mode: "test", last4: "stub", ready: true });
        return { json: { status: "ok", message: "Saved. The site starts using it within a few seconds.",
          saved: { mode: "test", last4: "stub", account: "Example Club", webhook: "created", notes: ["These are test keys: no real money moves."], remaining: [] } } };
      }
      return { status: 400, json: { status: "error", message: "unexpected" } };
    },
  });
  await openAdmin(page, "getstarted/d:payments");
  await expect(screenTitle(page)).toHaveText("How do customers pay you?");
  // Connected: no D0 page in the list.
  await expect(page.locator('[data-gs-step="d:cloudflare"]')).toHaveCount(0);
  const k = panel(page, "stripe");
  await expect(k.locator("[data-key-state]")).toHaveText("Set. Test mode. Ends …4242. Not working yet.");
  await expect(k).toContainText("Paste your Stripe secret key. It starts sk_test_ or sk_live_.");
  const box = k.locator("[data-key-input]");
  await expect(box).toHaveAttribute("placeholder", "sk_live_… or sk_test_…");
  const replace = k.getByRole("button", { name: "Replace", exact: true });
  await expect(replace).toBeVisible();
  await expect(k.getByRole("button", { name: "Remove" })).toBeVisible();
  // Switch to live keys: the box asks for a live key and takes the focus.
  await expect(k).toContainText("You're using test keys: no real money moves.");
  await k.getByRole("button", { name: "Switch to live keys" }).click();
  await expect(box).toHaveAttribute("placeholder", "sk_live_…");
  await expect(box).toBeFocused();
  // A publishable key is refused on the page, before the password.
  await box.fill("pk_" + FAKE);
  await replace.click();
  await expect(k.locator("[data-key-msg]")).toHaveText("This is a publishable key. Paste the secret key that starts sk_.");
  await expect(pwForm(page)).toHaveCount(0);
  // A key: the password, then what the check found.
  await box.fill(FAKE);
  await replace.click();
  await typePassword(page, "the-owner-password-stand-in");
  const msg = k.locator("[data-key-msg]");
  await expect(msg).toHaveText(/^Saved\. The site starts using it within a few seconds\. Stripe account: Example Club\. Test mode\. Stripe's messages to this site are set up\./);
  await expect(msg.locator("li")).toHaveText(["These are test keys: no real money moves."]);
  await expect(msg).toHaveClass(/gs-ok/);
  const post = sent.filter(b => b.action === "saveServiceKey");
  expect(post).toHaveLength(1);
  expect(post[0]).toMatchObject({ action: "saveServiceKey", service: "stripe", serviceKey: FAKE, password: "the-owner-password-stand-in", key: "cookie" });
  expect(post[0].siteKey).toBeUndefined(); expect(post[0].from).toBeUndefined();
  await expect(box).toHaveValue("");
  // About 4 s later the state is read again and drawn: Ready.
  await expect(k.locator("[data-key-state]")).toHaveText("Set. Test mode. Ends …stub.", { timeout: 10_000 });
  await expect(panel(page, "stripe").locator("[data-key-msg]")).toContainText("Ready.");
  await expect(panel(page, "stripe").locator("[data-key-msg] li")).toHaveText(["These are test keys: no real money moves."]);
  expect(sent.filter(b => b.action === "getServiceKeysStatus").length, "read again after saving").toBeGreaterThanOrEqual(2);
  // The key went nowhere else.
  for (const b of sent.filter(x => x.action !== "saveServiceKey")) expect(JSON.stringify(b), b.action).not.toContain(FAKE);
  // A live key set: no "Switch to live keys".
  stripe = row({ set: true, mode: "live", last4: "9876", ready: true });
  await openAdmin(page, "getstarted/d:payments");
  await expect(panel(page, "stripe").locator("[data-key-state]")).toHaveText("Set. Live mode. Ends …9876.");
  await expect(panel(page, "stripe").getByRole("button", { name: "Switch to live keys" })).toHaveCount(0);
  // Not set yet: "Check and save", no Remove.
  stripe = row();
  await openAdmin(page, "getstarted/d:payments");
  await expect(panel(page, "stripe").locator("[data-key-state]")).toHaveText("Not set.");
  await expect(panel(page, "stripe").getByRole("button", { name: "Check and save" })).toBeVisible();
  await expect(panel(page, "stripe").locator("[data-key-remove]")).toHaveCount(0);
  // Stripe without the site's domain: the domain prompt, no box.
  stripe = row({ needs: "domain" });
  await openAdmin(page, "getstarted/d:payments");
  await expect(panel(page, "stripe")).toContainText("This needs your site's own domain first. Connect it in Global settings → Your domain, then come back.");
  await expect(panel(page, "stripe").getByRole("link", { name: "Global settings → Your domain" })).toHaveAttribute("href", "#settings");
  await expect(panel(page, "stripe").locator("[data-key-input]")).toHaveCount(0);
});

test("Resend, Shippo, the bot check, file storage and the mailbox key (stood-in answers): what each sends, the reused webhook, refusals, an unreachable server", async ({ page, api }) => {
  test.setTimeout(90_000);
  let mailbox = row();
  const answers = {
    resend: () => ({ json: { status: "ok", message: "Saved.", saved: { mode: "", last4: "", notes: [], remaining: ["The sending domain isn't verified on Resend yet."], fromVerified: false } } }),
    shippo: () => ({ status: 400, json: { status: "error", code: "refused", message: "Shippo says this key isn't valid. Copy it again from Shippo (API → Developer keys)." } }),
    turnstile: () => ({ json: { status: "ok", message: "Saved.", saved: { widget: "created", notes: [], remaining: [] } } }),
    r2: () => ({ json: { status: "ok", message: "Saved.", saved: { remaining: ["The buckets are ready, but this version of the site doesn't use them yet."] } } }),
    mailboxKey: () => { mailbox = row({ set: true, ready: true }); return { json: { status: "ok", message: "Saved.", saved: {} } }; },
    stripe: () => ({ json: { status: "ok", message: "Saved.", saved: { mode: "live", webhook: "reused" } } }),
  };
  let offline = false;
  const sent = await standIn(page, {
    keys: () => connected({ r2: row({ set: true, ready: false }), mailboxKey: mailbox }),
    onSave: async (b) => offline ? "abort" : answers[b.service](),
  });
  const saves = () => sent.filter(b => b.action === "saveServiceKey");

  // Email: Resend's key with the sender address; what's left to do listed.
  await openAdmin(page, "getstarted/d:email");
  const rs = panel(page, "resend");
  await expect(rs.locator("[data-key-state]")).toHaveText("Not set.");
  await rs.locator("[data-key-input]").fill(FAKE);
  await rs.locator("[data-key-from]").fill("orders@example.com");
  await rs.getByRole("button", { name: "Check and save" }).click();
  await typePassword(page, "pw-stand-in");
  await expect(rs.locator("[data-key-msg]")).toContainText("Saved.");
  await expect(rs.locator("[data-key-msg] li")).toHaveText(["The sending domain isn't verified on Resend yet."]);
  expect(saves().at(-1)).toMatchObject({ service: "resend", serviceKey: FAKE, from: "orders@example.com", password: "pw-stand-in" });
  // The mailbox key: one button, no key sent; once made, never replaced here.
  const mb = panel(page, "mailboxKey");
  await expect(mb.locator("[data-key-input]")).toHaveCount(0);
  await mb.getByRole("button", { name: "Make the key" }).click();
  await typePassword(page, "pw-stand-in");
  await expect(mb.locator("[data-key-msg]")).toContainText("Saved.");
  const mbPost = saves().at(-1);
  expect(mbPost.service).toBe("mailboxKey"); expect(mbPost.serviceKey).toBeUndefined();
  await expect(panel(page, "mailboxKey")).toContainText("The key is made. It is never replaced here: a new one would lock the saved mailbox password away.", { timeout: 10_000 });
  await expect(panel(page, "mailboxKey").locator("[data-key-save], [data-key-remove]")).toHaveCount(0);
  await expect(panel(page, "mailboxKey").locator("[data-key-msg]")).toContainText("Ready.");

  // The bot check: made for you (no key sent), or the two keys pasted (both needed).
  await openAdmin(page, "getstarted/d:sitekeys");
  const ts = panel(page, "turnstile");
  await ts.getByRole("button", { name: "Make it for me" }).click();
  await typePassword(page, "pw-stand-in");
  await expect(ts.locator("[data-key-msg]")).toContainText("Saved.");
  let tsPost = saves().at(-1);
  expect(tsPost.service).toBe("turnstile"); expect(tsPost.serviceKey).toBeUndefined(); expect(tsPost.siteKey).toBeUndefined();
  await openAdmin(page, "getstarted/d:sitekeys");
  const ts2 = panel(page, "turnstile");
  await ts2.getByText("Or paste the two keys").click();
  await ts2.getByRole("button", { name: "Save the two keys" }).click();
  await expect(ts2.locator("[data-key-msg]")).toHaveText("Paste the key first.");
  await ts2.getByLabel("Turnstile secret key").fill(FAKE + "-secret");
  await ts2.getByRole("button", { name: "Save the two keys" }).click();
  await expect(ts2.locator("[data-key-msg]")).toHaveText("Paste the site key too.");
  await expect(pwForm(page)).toHaveCount(0);
  await ts2.getByLabel("Turnstile site key").fill(FAKE + "-site");
  await ts2.getByRole("button", { name: "Save the two keys" }).click();
  await typePassword(page, "pw-stand-in");
  await expect(ts2.locator("[data-key-msg]")).toContainText("Saved.");
  tsPost = saves().at(-1);
  expect(tsPost).toMatchObject({ service: "turnstile", serviceKey: FAKE + "-secret", siteKey: FAKE + "-site" });
  // File storage, set but not working yet: "Check the storage again", no key, no Remove; what's left to do shown.
  const r2 = panel(page, "r2");
  await expect(r2.locator("[data-key-state]")).toHaveText("Set. Not working yet.");
  await expect(r2.locator("[data-key-remove]")).toHaveCount(0);
  await r2.getByRole("button", { name: "Check the storage again" }).click();
  await typePassword(page, "pw-stand-in");
  await expect(r2.locator("[data-key-msg] li")).toHaveText(["The buckets are ready, but this version of the site doesn't use them yet."]);
  const r2Post = saves().at(-1);
  expect(r2Post.service).toBe("r2"); expect(r2Post.serviceKey).toBeUndefined();

  // Shipping labels (D4, shown while the Shipping feature is on, as the install has it): the service's refusal on the panel.
  expect((await api("getFeatures", {})).features.shipping, "Shipping is on").toBe(true);
  await openAdmin(page, "getstarted/d:shipping");
  await expect(screenTitle(page)).toHaveText("Where do you ship from?");
  const sh = panel(page, "shippo");
  await expect(sh.locator("[data-key-input]")).toHaveAttribute("placeholder", "shippo_live_… or shippo_test_…");
  await sh.locator("[data-key-input]").fill(FAKE);
  await sh.getByRole("button", { name: "Check and save" }).click();
  await typePassword(page, "pw-stand-in");
  await expect(sh.locator("[data-key-msg]")).toHaveText("Shippo says this key isn't valid. Copy it again from Shippo (API → Developer keys).");
  await expect(sh.locator("[data-key-msg]")).toHaveClass("wiz-err");
  expect(saves().at(-1)).toMatchObject({ service: "shippo", serviceKey: FAKE });

  // Stripe: an endpoint already there is reused; then the server can't be reached.
  await openAdmin(page, "getstarted/d:payments");
  const st = panel(page, "stripe");
  await st.locator("[data-key-input]").fill(FAKE);
  await st.getByRole("button", { name: "Check and save" }).click();
  await typePassword(page, "pw-stand-in");
  await expect(st.locator("[data-key-msg]")).toHaveText("Saved. Live mode. Stripe's messages to this site were already set up.");
  await openAdmin(page, "getstarted/d:payments");
  offline = true;
  const st2 = panel(page, "stripe");
  await st2.locator("[data-key-input]").fill(FAKE);
  await st2.getByRole("button", { name: "Check and save" }).click();
  await typePassword(page, "pw-stand-in");
  await expect(st2.locator("[data-key-msg]")).toHaveText("Couldn't reach the server. Try again.");
  await expect(st2.getByRole("button", { name: "Check and save" })).toBeEnabled();
});

test("Remove (stood-in answers): asked first, then the password; the webhook removed with the key; a refusal said on the panel; none for storage and the mailbox key", async ({ page }) => {
  test.setTimeout(90_000);
  let stripe = row({ set: true, mode: "live", last4: "9876", ready: true });
  let refuse = false;
  const sent = await standIn(page, {
    keys: () => connected({ stripe, shippo: row({ set: true, mode: "test", last4: "efgh", ready: true }), turnstile: row({ set: true, last4: "site", ready: true }),
      r2: row({ set: true, ready: true }), mailboxKey: row({ set: true, ready: true }) }),
    onRemove: async (b) => {
      if (refuse) return { status: 400, json: { status: "error", code: "not_set", message: "There's no key saved on the site to remove. A key set in wrangler.toml is removed there." } };
      if (b.service === "stripe") stripe = row();
      return { json: { status: "ok", message: "Removed. The site stops using it within a few seconds.",
        removed: { service: b.service, names: ["STRIPE_SECRET_KEY"], webhook: "removed", notes: ["Not saved on the site, so left as it is: STRIPE_WEBHOOK_SECRET."] } } };
    },
  });
  const removes = () => sent.filter(b => b.action === "removeServiceKey");
  await openAdmin(page, "getstarted/d:payments");
  const k = panel(page, "stripe");
  const rm = k.getByRole("button", { name: "Remove" });
  // Asked first; No sends nothing.
  await rm.click();
  let dlg = page.getByRole("dialog").last();
  await expect(dlg).toContainText("Remove the key for Card payments (Stripe)?");
  await expect(dlg).toContainText("Card payments stop: the shop can't take cards until a key is saved again. Stripe's webhook for this site is removed too.");
  await dlg.getByRole("button", { name: "Cancel" }).click();
  await expect(pwForm(page)).toHaveCount(0);
  // Yes, then Cancel the password: nothing sent.
  await rm.click();
  await page.getByRole("dialog").last().locator("#cmOk").click();
  await expect(pwForm(page)).toBeVisible();
  await page.locator("#gsPwCancel").click();
  await page.waitForTimeout(300);
  expect(removes()).toEqual([]);
  // Yes and the password: removed, the webhook too, the note listed; the state read again.
  await rm.click();
  await page.getByRole("dialog").last().locator("#cmOk").click();
  await typePassword(page, "pw-stand-in", { remove: true });
  await expect(k.locator("[data-key-msg]")).toHaveText(/^Removed\. The site stops using it within a few seconds\. Stripe's webhook for this site is removed too\./);
  await expect(k.locator("[data-key-msg] li")).toHaveText(["Not saved on the site, so left as it is: STRIPE_WEBHOOK_SECRET."]);
  expect(removes()).toEqual([expect.objectContaining({ action: "removeServiceKey", service: "stripe", password: "pw-stand-in" })]);
  expect(removes()[0].serviceKey).toBeUndefined();
  await expect(panel(page, "stripe").locator("[data-key-state]")).toHaveText("Not set.", { timeout: 10_000 });
  await expect(panel(page, "stripe").locator("[data-key-remove]")).toHaveCount(0);
  await expect(panel(page, "stripe").locator("[data-key-msg]")).toContainText("Removed.");

  // Bot check: its own words; a refusal said on the panel, the button back.
  refuse = true;
  await openAdmin(page, "getstarted/d:sitekeys");
  const ts = panel(page, "turnstile");
  await expect(ts.getByRole("button", { name: "Make a new one" })).toBeVisible();
  await ts.getByRole("button", { name: "Remove" }).click();
  dlg = page.getByRole("dialog").last();
  await expect(dlg).toContainText("Remove the key for Bot check (Turnstile)?");
  await expect(dlg).toContainText("The bot check on your shop's checkout is switched off.");
  await dlg.locator("#cmOk").click();
  await typePassword(page, "pw-stand-in", { remove: true });
  await expect(ts.locator("[data-key-msg]")).toHaveText("There's no key saved on the site to remove. A key set in wrangler.toml is removed there.");
  await expect(ts.getByRole("button", { name: "Remove" })).toBeEnabled();
  expect(removes().at(-1).service).toBe("turnstile");
  // File storage and the mailbox key: set, and no Remove.
  await expect(panel(page, "r2").locator("[data-key-remove]")).toHaveCount(0);
  await expect(panel(page, "r2").locator("[data-key-state]")).toHaveText("Set.");
  await openAdmin(page, "getstarted/d:email");
  await expect(panel(page, "mailboxKey").locator("[data-key-state]")).toHaveText("Set.");
  await expect(panel(page, "mailboxKey").locator("[data-key-remove]")).toHaveCount(0);
});

// ---- Without Full ---------------------------------------------------------------------------------------------------
test("Manager and a role at Edit: the panels read only (no box, no Remove even with keys set); Manager sees the read-only note", async ({ api, as }, testInfo) => {
  test.setTimeout(120_000);
  const keys = () => connected({ stripe: row({ set: true, mode: "test", last4: "4242", ready: true }), resend: row({ set: true, last4: "wxyz", ready: true }),
    turnstile: row({ set: true, ready: true }), r2: row({ set: true, ready: true }), mailboxKey: row({ set: true, ready: true }) });
  const check = async (p, what) => {
    for (const [step, services] of Object.entries({ "d:payments": ["stripe"], "d:email": ["resend", "mailboxKey"], "d:sitekeys": ["turnstile", "r2"] })) {
      await openAdmin(p, "getstarted/" + step);
      for (const s of services) {
        const k = panel(p, s);
        await expect(k, what + " " + s).toContainText("Only an admin can set keys.");
        await expect(k.locator("[data-key-state]"), what + " " + s).toContainText("Set.");
        await expect(k.locator("[data-key-input], [data-key-save], [data-key-remove], [data-key-live]"), what + " " + s).toHaveCount(0);
      }
    }
  };
  // Manager: the real server's status first (read, needs Cloudflare): still only the note.
  const m = await as("manager");
  await openAdmin(m, "getstarted/d:payments");
  await expect(panel(m, "stripe")).toContainText("Only an admin can set keys.");
  await expect(panel(m, "stripe").locator("[data-key-state]")).toHaveText("Not set.");
  await expect(m.locator(".wiz-screen")).toContainText("You can look through the questions and the answers. Only someone who can change Global settings can save or apply them.");
  await standIn(m, { keys });
  await check(m, "manager");

  const role = (await api("saveRole", { name: "Keys Editor " + slug("r").slice(-6), rank: 20, permissions: { fns: { "home.counts": "read", "settings.global": "edit" } } }, USERS)).role;
  let ed = null;
  try {
    ed = await makeUser(api, role.key, "Example Editor", testInfo.workerIndex);
    const p = await signedInPage(as, ed);
    await standIn(p, { keys });
    await check(p, "edit");
    await expect(p.locator(".wiz-screen")).not.toContainText("You can look through the questions and the answers.");
  } finally {
    await dropUser(api, ed);
    await api("deleteRole", { roleKey: role.key }, { ...USERS, allowError: true });
  }
});
