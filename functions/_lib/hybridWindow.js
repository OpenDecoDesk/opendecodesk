// Count attempts on the approved computer, including retries and polls. This
// allowance is shared by this setup only. It cannot see other account traffic.
export const daily=45000;
const day=86400000;
export function reserveBackup(state,now=Date.now()) {
  const reset=(Math.floor(now/day)+1)*day;
  if(!state.backupUsage || reset>state.backupUsage.reset) state.backupUsage={reset,used:0};
  if(state.backupUsage.used>=daily) return false;
  state.backupUsage.used++;
  return true;
}
export function forecast(warning,usage,now=Date.now(),desktopAt) {
  const {parts,bytes}=warning;
  const remaining=Math.max(0,daily-usage.used);
  const requests=Math.ceil(parts*1.1)+10;
  // One second per round-trip until an actual duration is available.
  const wait=requests>remaining ? Math.max(0,usage.reset-now-remaining*1000)
    +Math.max(0,Math.ceil((requests-remaining)/daily)-1)*(day-daily*1000) : 0;
  const finish=now+wait+requests*1000;
  // File content and encrypted envelopes each use base64. Include per-part
  // filesystem overhead and room for the database and partial replacements.
  const disk=Math.ceil(bytes*2.2)+parts*8192+64*1024*1024;
  return {remaining,requests,finish,disk,reset:usage.reset,
    tooLong:finish>Date.parse(desktopAt)+day-3600000};
}
