// Communications → the list of problems waiting for the next roll-up (public/admin.js renderCommunications,
// commsClearIssues_). The roll-up clears the problems it reports; with no email set up it never sends, so the list
// would only grow: a Clear button empties it, after asking. Shown to a role with Communications at Edit (the
// owner, a manager), not to Back office (Communications at Read).
//
// The problems are put in the local database directly (wrangler d1 execute --local on the suite's own install):
// the app records them only when something outside fails (an email provider, a Stripe webhook, a crashed request).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test, expect, openAdmin, confirmDialog, toast, uniq } from "../fixtures.mjs";
import { CONFIG, STATE_DIR, REPO } from "../lib/install.mjs";

// This runs in a second process beside the server, on the same SQLite file, which SQLite answers with "database is
// locked" (SQLITE_BUSY) in whichever process meets the other's write — something real D1 (one database, one writer)
// never does. So this spec is in ALONE (playwright.config.mjs): no other spec's requests write meanwhile. What can
// still overlap is the tail of this spec's own pages' work on the server (a write finished after its answer); a
// locked database is tried again a few times for that, and nothing else is.
const sql = (command) => {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(path.join(REPO, "node_modules", ".bin", "wrangler"), ["d1", "execute", "DB", "--local", "--config", CONFIG, "--persist-to", STATE_DIR, "--command", command, "--json"],
      { cwd: REPO, encoding: "utf8", env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
    if (r.status === 0) return r.stdout;
    const out = (r.stdout || "") + (r.stderr || "");
    if (attempt >= 5 || !/SQLITE_BUSY/.test(out)) throw new Error("wrangler d1 execute failed: " + out);
    console.warn("[gap-comms-problems] the local database was locked; trying again (" + attempt + ")");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250 * attempt);
  }
};

test.describe.configure({ mode: "serial" });

test("the problems list: Clear asks first, then empties it; Back office sees no Clear", async ({ page, as }) => {
  const sample = uniq("Order received");
  const at = new Date().toISOString();
  sql(`INSERT INTO system_issues (kind, n, sample, at) VALUES ('email_failed', 1, '${sample}', '${at}'), ('webhook_failed', 1, 'evt_e2e', '${at}')`);

  await openAdmin(page, "comms");
  const box = page.locator("#commsIssues");
  await expect(box).toContainText("Emails that couldn't be sent at all");
  await expect(box).toContainText(sample);

  // Back office reads Communications but may not clear it.
  const staff = await as("staff");
  await openAdmin(staff, "comms");
  await expect(staff.locator("#commsIssues")).toContainText(sample);
  await expect(staff.locator("#commsClearIssuesBtn")).toBeHidden();

  // Asked first: Cancel leaves the list as it was.
  const clear = page.getByRole("button", { name: "Clear", exact: true });
  await clear.click();
  await page.getByRole("dialog").last().locator("#cmCancel").click();
  await expect(box).toContainText(sample);

  await clear.click();
  await confirmDialog(page, "Clear");
  await expect(toast(page)).toContainText(/Cleared \d+ problems?\./);
  await expect(page.locator("#commsBody")).not.toContainText(sample);

  // Cleared in the database too, and the clearing is in the audit log.
  expect(JSON.parse(sql(`SELECT COUNT(*) AS n FROM system_issues WHERE sample = '${sample}'`))[0].results[0].n).toBe(0);
  expect(JSON.parse(sql("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'system_issues.cleared'"))[0].results[0].n).toBeGreaterThan(0);
});

// Two things the roll-up now keeps instead of losing (functions/_lib/stripeFees.js, deliveryCheck.js): Stripe refusing
// the card-fee lookups (a revoked or restricted key) is a problem with its own label, and a carrier pickup is a queued
// notice, under "Needs attention" when the customer's shipped email couldn't be sent. Put in the database directly, as
// above: the test install has no Stripe key and no carrier tracking.
test("a card-fee refusal and carrier pickups show on Communications", async ({ page }) => {
  const sample = uniq("Stripe refused the secret key (401)");
  const fine = uniq("Cust - USPS 9400111 picked up"), failed = uniq("Cust - USPS 9400222 picked up");
  const at = new Date().toISOString();
  sql(`INSERT INTO system_issues (kind, n, sample, at) VALUES ('card_fees_failed', 1, '${sample}', '${at}')`);
  sql(`INSERT INTO owner_notices (kind, orderId, orgId, summary, detail, urgent, createdAt) VALUES
    ('picked_up', 'E2E-PU1', '', '${fine}', 'Marked shipped; the customer was emailed their tracking.', 0, '${at}'),
    ('picked_up', 'E2E-PU2', '', '${failed}', 'Marked shipped, but the shipped email could not be sent. Send them their tracking yourself.', 1, '${at}')`);
  try {
    await openAdmin(page, "comms");
    const body = page.locator("#commsBody");
    await expect(page.locator("#commsIssues")).toContainText("Card fees couldn't be read from Stripe");
    await expect(page.locator("#commsIssues")).toContainText(sample);

    await expect(body.getByRole("heading", { name: /Picked up by the carrier — \d+/ })).toBeVisible();
    const row = body.locator("tr", { hasText: fine });
    await expect(row).toContainText("Picked up");
    await expect(row).toContainText("E2E-PU1");

    const attention = body.locator("div", { has: page.getByRole("heading", { name: "⚠️ Needs attention" }) });
    await expect(attention).toContainText(failed);
    await expect(attention).toContainText("Send them their tracking yourself");
    await expect(attention).not.toContainText(fine);
  } finally {
    // Leave nothing behind for the next roll-up (or another spec's page).
    sql(`DELETE FROM system_issues WHERE sample = '${sample}'`);
    sql(`UPDATE owner_notices SET sentAt = '${at}' WHERE summary IN ('${fine}', '${failed}')`);
  }
});

// Communications → Email settings (renderCommunications, commsSettingsHtml_): the daily roll-up on or off, which news is
// emailed right away. Saved with the one Save button; a role that may only read Communications sees them but can't change them.
test("email settings: switching the roll-up off shows the warning and is saved; Back office can't change them", async ({ page, as }) => {
  await openAdmin(page, "comms");
  const rollUp = page.locator("#commsRollUp");
  await expect(rollUp).toBeChecked();
  await expect(page.locator("#commsLive-orders")).not.toBeChecked();   // nothing is emailed right away to start
  await rollUp.uncheck();
  await expect(page.locator("#commsOffWarn")).toBeVisible();
  await expect(page.locator("#commsQuiet")).toBeDisabled();
  await expect(page.locator("#commsSetMsg")).toHaveText("Unsaved changes");
  await page.locator("#commsLive-orders").check();
  await page.locator("#commsSaveBtn").click();
  await expect(toast(page)).toContainText(/saved/i);

  // Kept: opened again, the settings are as saved.
  await page.reload();
  await expect(page.locator("#commsRollUp")).not.toBeChecked();
  await expect(page.locator("#commsLive-orders")).toBeChecked();
  await expect(page.locator("#commsBody")).toContainText("Daily roll-ups are switched off");

  // Back office sees them, greyed out, with no Save.
  const staff = await as("staff");
  await openAdmin(staff, "comms");
  await expect(staff.locator("#commsRollUp")).toBeDisabled();
  await expect(staff.locator("#commsSaveBtn")).toBeHidden();

  // Put them back as they were.
  await page.locator("#commsRollUp").check();
  await page.locator("#commsLive-orders").uncheck();
  await page.locator("#commsSaveBtn").click();
  await expect(toast(page)).toContainText(/saved/i);
});
