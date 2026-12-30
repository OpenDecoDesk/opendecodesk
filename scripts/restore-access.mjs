// SQL only. Run while the destination is isolated, before any public traffic.
// Restore history and attribution, never the authority of an old login or grant.
import { pathToFileURL } from "node:url";

const current = new Set(["admin_sessions","users","global_settings","exchange_pair","exchange_links"]);
export function quarantine(tables=current) {
  const sql=[];
  if(tables.has("admin_sessions")) sql.push("DELETE FROM admin_sessions;");
  if(tables.has("global_settings")) {
    if(tables.has("users")) sql.push(`INSERT OR REPLACE INTO global_settings(key,value)
      SELECT 'restoreAccessHold','review:' || COALESCE((SELECT value FROM global_settings WHERE key='adminSecretMark'),'')
      WHERE EXISTS(SELECT 1 FROM users);`);
    sql.push(`DELETE FROM global_settings WHERE key IN
      ('adminPassword','totpSecret','totpLastCounter','hybridWebBackup','webBackupRun','webUpdateRun');`);
  }
  if(tables.has("users")) sql.push(`UPDATE users SET status='disabled',password=NULL,mustChangePassword=1,
    totpSecret=NULL,totpLastCounter=NULL,recoveryCodes=NULL;`);
  if(tables.has("exchange_pair")) sql.push("UPDATE exchange_pair SET revoked=1,lease=0,applying=0 WHERE side='web';");
  if(tables.has("exchange_links")) sql.push(`DELETE FROM exchange_links WHERE kind IN
    ('guidedApproval','guidedRollback','guidedEmergency','guidedLock','guided','replacement');`);
  return "\n"+sql.join("\n")+"\n";
}

export function authorize(id) {
  if(!/^[1-9][0-9]*$/.test(String(id)) || !Number.isSafeInteger(Number(id))) throw Error("Choose one reviewed administrator ID.");
  // A pending transfer needs a consistent pre-pause restore. Never unlock
  // by dropping a stage or resetting one side's position.
  return `UPDATE users SET status='active' WHERE id=${id} AND role='admin'
    AND EXISTS(SELECT 1 FROM global_settings WHERE key='restoreAccessHold' AND value LIKE 'review:%')
    AND NOT EXISTS(SELECT 1 FROM exchange_stage);
  UPDATE global_settings SET value='approved:' || substr(value,8)
    WHERE key='restoreAccessHold' AND value LIKE 'review:%' AND NOT EXISTS(SELECT 1 FROM exchange_stage)
    AND EXISTS(SELECT 1 FROM users WHERE id=${id} AND role='admin' AND status='active')
    AND (SELECT COUNT(*) FROM users WHERE status='active')=1;`;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [command,id]=process.argv.slice(2);
  if(command==="--quarantine") console.log(quarantine());
  else if(command==="--authorize-admin") console.log(authorize(id));
  else throw Error("Use --quarantine or --authorize-admin ID. Review the generated SQL before applying it.");
}
