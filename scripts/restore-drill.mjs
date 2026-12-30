import {spawnSync} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";

// An operator records a successful isolated restore for one database. Never
// infer a successful drill from a fresh upload or a healthy inventory.
export function restoreDrill(env,db,now) {
  const raw=env.D1_RESTORE_DRILL || "";
  if(!raw.startsWith(db+"@")) return null;
  const day=raw.slice(db.length+1);
  if(!/^\d{4}-\d\d-\d\d$/.test(day)) return null;
  const at=Date.parse(day+"T00:00:00Z");
  return Number.isFinite(at) && new Date(at).toISOString().slice(0,10)===day && at<=now ? at : null;
}
export function requireDrill(env,db,now) {
  if(restoreDrill(env,db,now)===null)
    throw Error("Cleanup paused. Restore and check a sample order, receipt and design, then set D1_RESTORE_DRILL to "+db+"@YYYY-MM-DD.");
}

// Keep the low-level file writer available to existing integrations. The
// operator-facing job still takes a fresh backup if cleanup is ineligible.
export function scheduledBackup(env,db,run=spawnSync,now=Date.now(),warn=console.warn) {
  if(!/^[a-zA-Z0-9_-]+$/.test(db)) throw Error("Invalid database name");
  if(env.R2_FILE_RETENTION==="apply" && restoreDrill(env,db,now)===null) {
    warn("File retention switched to preview. Verify a sample restore and set D1_RESTORE_DRILL for this database.");
    env={...env,R2_FILE_RETENTION:"preview"};
  }
  const script=fileURLToPath(new URL("./d1-backup.sh",import.meta.url));
  const result=run("bash",[script,db],{env,stdio:"inherit"});
  if(result.error) throw result.error;
  return result.status ?? 1;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  process.exitCode=scheduledBackup(process.env,process.argv[2] || process.env.DATABASE || "opendecodesk-db");
