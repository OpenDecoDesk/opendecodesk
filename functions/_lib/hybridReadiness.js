import {checkCapacity} from "./hybridCapacity.js";
// Only an authenticated web administrator can attest a web backup, or accept
// the one this site made and found in its own storage (siteBackup.js). Never
// send a bucket name, download link, database export or recovery key to desktop.
import { assessment } from "./exchangeMigration.js";
import { isDesktopEdition } from "./hostConfig.js";

const BACKUP_KEY = "hybridWebBackup";
export const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const fail = message => { throw Object.assign(new Error(message), { exchange: true }); };
function evidence(value) {
  const when = typeof value?.at === "string" ? Date.parse(value.at) : NaN;
  if (!Number.isFinite(when) || !Number.isSafeInteger(value.bytes) || value.bytes < 1 ||
      !["database", "database+files"].includes(value.coverage) || value.verified !== true) return null;
  return { at: new Date(when).toISOString(), bytes: value.bytes, coverage: value.coverage, verified: true };
}

function checkAge(backup, now, which) {
  if (!backup) return "Make and verify a " + which + " backup before pausing sales.";
  const age = now - Date.parse(backup.at);
  if (age < 0) return "The " + which + " backup is dated in the future. Check its time and time zone.";
  if (age > BACKUP_MAX_AGE_MS) return "Make a new " + which + " backup. The current one is more than 24 hours old.";
}

function validatedBackup(env, body) {
  if (isDesktopEdition(env)) fail("Confirm the web backup in the web admin.");
  const backup = evidence(body?.backup);
  const problem = checkAge(backup, Date.now(), "web");
  if (problem) fail(problem);
  return backup;
}

// Run in the same D1 batch as insertion of the exact grant, including its
// random credential. A losing confirmation must not update the winning backup.
export function backupForGrant(env,body,grant) {
  const backup=validatedBackup(env,body);
  return env.DB.prepare(`INSERT OR REPLACE INTO global_settings(key,value)
    SELECT ?,? WHERE EXISTS (SELECT 1 FROM exchange_links
      WHERE kind='guidedApproval' AND remote='current' AND local=?)`)
    .bind(BACKUP_KEY,JSON.stringify(backup),JSON.stringify(grant));
}

export async function saveBackupEvidence(env, body) {
  const backup=validatedBackup(env,body);
  await env.DB.prepare("INSERT OR REPLACE INTO global_settings(key,value) VALUES(?,?)")
    .bind(BACKUP_KEY, JSON.stringify(backup)).run();
  return { backup };
}

// Use the same account scope as the migration manifest. A new sale under an
// existing account is fine. A newly used account needs another owner review.
const sourceAccounts = `SELECT DISTINCT a.name,a.type FROM accounts a JOIN order_payments p ON p.accountId=a.id
      JOIN orders o USING(orderId) WHERE o.isTest=0 AND p.method<>'card' AND p.giftCardId IS NULL
      ORDER BY a.name COLLATE BINARY, a.type`;
const processorUsage = `SELECT EXISTS(SELECT 1 FROM order_payments JOIN orders USING(orderId) WHERE method='card' AND isTest=0) card,
      EXISTS(SELECT 1 FROM account_transfers WHERE externalRef<>'') payouts`;
// Existing quote/proof URLs stay on the website. Only display names and
// record references are needed to follow up, never the tokens themselves.
const affectedLinks = `SELECT 'quote' kind, e.number id, COALESCE(NULLIF(c.name,''),NULLIF(c.company,''),NULLIF(e.sentTo,''),c.email) customer
      FROM estimates e JOIN customers c ON c.id=e.customerId
      WHERE e.status IN ('draft','sent','changes','accepted') AND COALESCE(e.token,'')<>''
      UNION ALL SELECT 'proof', v.orderId, COALESCE(NULLIF(v.customerName,''),NULLIF(o.customerName,''),v.customerEmail)
      FROM design_verifications v JOIN orders o ON o.orderId=v.orderId
      WHERE v.status='pending' AND o.isTest=0 ORDER BY 1,2,3`;

export async function webReadiness(env) {
  if (isDesktopEdition(env)) fail("Run the web checks on the website.");
  const db = env.DB;
  await checkCapacity(db,env);
  const [report, record, affected, accounts, processor] = await Promise.all([
    assessment(db),
    db.prepare("SELECT value FROM global_settings WHERE key=?").bind(BACKUP_KEY).first(),
    db.prepare(affectedLinks).all(),
    db.prepare(sourceAccounts).all(),
    db.prepare(processorUsage).first(),
  ]);
  let backup = null;
  if (record) {
    try { backup = evidence(JSON.parse(record.value)); } catch { /* new evidence needed */ }
  }
  return { ...report, links: affected.results || [], accounts: accounts.results || [], processor, backup, at: new Date().toISOString() };
}

// The friendly check happens before generating the stage. Repeat the exact
// comparison inside its transaction to cover sales between validation and
// the pause. A mismatch trips the same NOT NULL guard as sourceConflicts.
const accountValues = r => JSON.stringify(r.accounts.map(a => [a.name, a.type]));
const linkValues = r => JSON.stringify(r.links.map(l => [l.kind, l.id, l.customer]));
function requireSnapshot(expected) {
  if (!Array.isArray(expected?.accounts) || !Array.isArray(expected?.links) ||
      ![0,1].includes(expected.processor?.card) || ![0,1].includes(expected.processor?.payouts) ||
      !evidence(expected.backup)) fail("Repeat the practice import to review accounts, affected links and backups.");
}
export function assertStageReadiness(expected, fresh) {
  requireSnapshot(expected);
  if (accountValues(expected) !== accountValues(fresh) || expected.processor.card !== fresh.processor.card ||
      expected.processor.payouts !== fresh.processor.payouts)
    fail("Web payment accounts changed. Repeat the practice import and review the account matches.");
  if (linkValues(expected) !== linkValues(fresh))
    fail("Quote or proof links changed. Repeat the practice import before pausing sales.");
  if (JSON.stringify(expected.backup) !== JSON.stringify(fresh.backup) || checkAge(fresh.backup, Date.now(), "web"))
    fail("The web backup changed or expired. Verify the current backup before pausing sales.");
}
export function stageReadinessGuard(db, expected) {
  requireSnapshot(expected);
  return db.prepare(`UPDATE exchange_stage SET exported=NULL WHERE id=1 AND (
    NOT EXISTS (SELECT 1 FROM global_settings WHERE key=? AND value=?
      AND json_extract(value,'$.at') BETWEEN strftime('%Y-%m-%dT%H:%M:%fZ','now','-24 hours') AND strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    OR (SELECT json_group_array(json_array(name,type)) FROM (${sourceAccounts}))<>?
    OR (SELECT json_group_array(json_array(kind,id,customer)) FROM (${affectedLinks}))<>?
    OR NOT EXISTS (SELECT 1 FROM (${processorUsage}) WHERE card=? AND payouts=?)
  )`).bind(BACKUP_KEY, JSON.stringify(expected.backup), accountValues(expected), linkValues(expected),
    expected.processor.card, expected.processor.payouts);
}

// The desktop server, not the browser, supplies the verified rollback point.
// Pass the measured duration of the practice run, including transfer time.
export async function desktopReadiness(env, input = {}) {
  if (!isDesktopEdition(env)) fail("Run the practice import on desktop.");
  const { web, elapsedMs, packages, bytes, clockSkewMs, versionMatch, accounts, recoveryPlan } = input;
  let workspace;
  try { workspace = JSON.parse(env.HYBRID_WORKSPACE || "null"); } catch { /* require a fresh workspace */ }
  const backup = workspace?.active ? evidence(workspace.backup) : null;
  const webBackup = evidence(web?.backup);
  const conflicts = [...(web?.conflicts || []), ...(input.conflicts || [])], warnings = [];
  const now = Date.now();
  if (!Number.isFinite(clockSkewMs) || Math.abs(clockSkewMs) > 120000)
    conflicts.push("Check the clocks on both installations. They must agree within two minutes.");
  if (versionMatch !== true) conflicts.push("Update the installations to compatible exchange versions.");
  const clock = Number.isFinite(clockSkewMs) ? clockSkewMs : 0;
  for (const message of [checkAge(backup, now, "desktop"), checkAge(webBackup, now + clock, "web")])
    if (message) conflicts.push(message);
  if (backup && backup.coverage !== "database+files") conflicts.push("Include desktop files in the recovery copy.");
  if (webBackup?.coverage === "database") {
    warnings.push("A database-only restore cannot recover pictures, receipts, artwork or digital downloads.");
    if (typeof recoveryPlan !== "string" || !recoveryPlan.trim()) conflicts.push("Describe how you will recover web files before pausing sales.");
  }
  const measured = Number.isFinite(elapsedMs) && elapsedMs > 0 && Number.isSafeInteger(packages) && packages > 0 &&
    Number.isSafeInteger(bytes) && bytes >= 0;
  if (!measured) conflicts.push("Finish the practice import to measure the transfer.");
  if (Array.isArray(web?.accounts) && accounts &&
      (web.accounts.length !== Object.keys(accounts).length || web.accounts.some(a => !Object.hasOwn(accounts, a.name))))
    conflicts.push("Web payment accounts changed. Repeat the practice import and review account matches.");
  const estimatedPauseMs = measured ? Math.ceil(elapsedMs) : null;
  if (estimatedPauseMs > 2 * 60 * 60 * 1000) warnings.push("The practice run took more than two hours. Allow extra time before pausing sales.");
  return { ready: !conflicts.length, conflicts: [...new Set(conflicts)], warnings, backup, webBackup,
    elapsedMs, estimatedPauseMs, bytes, packages, accounts, links: web?.links || [],
    expected: { accounts: web?.accounts, processor: web?.processor, links: web?.links, backup: webBackup } };
}
