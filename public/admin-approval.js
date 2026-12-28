// Browser-only approval for a one-time migration. The desktop link is public material.
// Clear it from the address bar as soon as the authenticated administrator opens it.
async function renderHybridApproval_({node,button,ask,page,app,state}) {
  const url=new URL(location.href);
  const replace=url.searchParams.get("oddReplace");
  const token=replace || url.searchParams.get("oddApproval");
  if (token) {
    url.searchParams.delete("oddApproval");
    url.searchParams.delete("oddReplace");
    history.replaceState(history.state,"",url.href);
  }
  const desktop=state.side==="desktop";
  if (desktop ? !state.pinned || !state.health?.restoredAt : state.paired && !state.staged && !replace) return;
  const box=node("section",null,page);
  box.style.cssText="border:1px solid var(--line,#bbb);border-radius:12px;padding:16px;margin:16px 0";
  function input(label,type,parent=box) {
    const l=node("label",null,node("p",null,parent));
    if(type!=="checkbox") node("span",label+" ",l);
    const el=node("input",null,l);
    el.type=type;
    el.style.maxWidth="100%";
    if(type==="checkbox") node("span"," "+label,l);
    if(type==="password") el.autocomplete="current-password";
    return el;
  }
  function passwordFrom(field) {
    const password=field.value;
    field.value="";
    if (!password) throw new Error("Enter your current web administrator password.");
    return password;
  }
  let info;
  try {
    if (desktop) {
      const pending=await ask("approvalReplaceStatus");
      node("h2","Replace the previous computer",box);
      node("p","Use this only after restoring a backup on a different computer. For a restore on the same computer, use the review controls below.",box);
      if (pending.url) {
        node("p",pending.device+" · Compare this code with the website before approval.",box);
        node("strong",pending.code,box);
        if (pending.expires>Date.now()) {
          node("p","Approve before "+new Date(pending.expires).toLocaleString()+".",box);
          const link=node("a","Review replacement in the web admin",node("p",null,box));
          link.href=pending.url;
          link.target="_blank";
          link.rel="noopener noreferrer";
        }
        button("Check replacement approval",async()=>{
          const r=await ask("approvalReplacePoll");
          if (!r.replaced) throw new Error("The website has not approved this computer yet.");
          await renderExchange_(app);
          showToast("Replacement complete. Make a fresh backup on this computer.");
        },box);
        if (pending.expires>Date.now()) return;
        node("p","This link expired. If you already approved it, check approval before starting another request.",box);
      }
      const address=input("Web admin address","url");
      address.value=state.remoteUrl || "https://";
      const device=input("Replacement computer name","text");
      device.maxLength=64;
      const ready=input("I checked restored orders, receipts and stock and stopped using the old computer.","checkbox");
      button("Request replacement",async()=>{
        if(!ready.checked || !device.value.trim()) throw new Error("Name the computer and confirm the restored records first.");
        await ask("approvalReplaceStart",{url:address.value.trim(),device:device.value.trim(),confirm:true});
        await renderExchange_(app);
      },box);
      return;
    }
    info=await ask(replace?"approvalReplaceInfo":"approvalInfo",token ? {token} : {});
  }
  catch (e) {
    const alert=node("p",e.message || "Could not check desktop approval. Refresh to retry.",box);
    alert.setAttribute("role","alert");
    return;
  }
  if (!info.id && !info.proposal) { box.remove(); return; }
  if (info.id) {
    node("h2",info.active ? "Desktop authorization" : "Interrupted migration",box);
    node("p",info.device+" · "+(info.active ? (info.redeemed ? "Connected until " : "Waiting for desktop until ")+new Date(info.expires).toLocaleString() : "No active permission"),box);
    if (info.resumable) {
      node("p","The 48-hour permission expired. Sales stay paused until you finish or cancel. Review both installation histories before granting the same computer another 48 hours. To cancel normally, resume permission and use the original desktop to roll back.",box);
      const reviewed=input("I checked the last transfer and recognize this computer.","checkbox");
      const pw=input("Web administrator password","password");
      button("Resume permission for 48 hours",async()=>{
        if (!reviewed.checked) throw new Error("Review the transfer before resuming.");
        await ask("approvalResume",{id:info.id,password:passwordFrom(pw),reviewed:true,confirm:true});
        await renderExchange_(app);
        showToast("Permission renewed. Retry the interrupted step on the approved desktop.");
      },box);
    }
    if (info.active) {
      node("p","Revoking stops future migration requests. It does not reopen a paused shop or erase imported files.",box);
      const pw=input("Web administrator password","password");
      button("Revoke desktop authorization",async()=>{
        await ask("approvalRevoke",{id:info.id,password:passwordFrom(pw),confirm:true});
        await renderExchange_(app);
      },box);
    }
    if (state.staged) {
      const lost=node("details",null,box);
      node("summary","Desktop unavailable? Review emergency recovery",lost);
      node("p","First try resuming or cancelling on the original desktop. Emergency recovery revokes its permission and can reopen sales. An offline copy may still hold customer data. Keep it disconnected and check orders, payments and stock for duplicates before continuing.",lost);
      const reviewed=input("I checked for duplicates and accept responsibility for the offline copy.","checkbox",lost);
      const pw=input("Web administrator password","password",lost);
      button("Revoke device and cancel migration",async()=>{
        if (!reviewed.checked) throw new Error("Review possible duplicate records before cancelling.");
        await ask("approvalEmergency",{id:info.id,password:passwordFrom(pw),reviewed:true,confirm:true});
        await renderExchange_(app);
      },lost);
    }
  }
  const p=info.proposal;
  if (!p) return;
  if (info.active) {
    node("p","An approval already exists. Return to that desktop, or revoke its permission before opening another approval link.",box);
    return;
  }
  node("h2",replace?"Replace the paired computer":"Authorize this desktop",box);
  node("p","Only continue if you started this migration. Compare the device and code with your desktop.",box);
  node("strong",p.device+" · "+p.code,box);
  node("p",p.business+" · "+location.host,box);
  node("p",replace ? "This permanently retires the old pairing and its exchange files for all shops. It cannot erase copies saved on the old computer. Keep the restored computer available to finish replacement." :
    "All shops are included. Approval allows this desktop to read records, pause sales and transfer the business. Permission ends after activation or 48 hours after connection.",box);
  const shops=node("ul",null,box);
  for(const shop of p.shops) node("li",shop.name+" ("+shop.orgId+")",shops);
  if (!p.shops.length) node("p","This website has no shops yet.",box);
  node("p","Open the connection on desktop before "+new Date(p.expires).toLocaleString()+".",box);
  const matches=input("The codes match and I recognize this desktop and all shops.","checkbox");
  if (replace) {
    const pw=input("Current web administrator password","password");
    button("Replace computer and retire old pairing",async()=>{
      if (!matches.checked) throw new Error("Check the codes and device before replacing the computer.");
      await ask("approvalReplaceGrant",{token,code:p.code,scope:p.scope,password:passwordFrom(pw),confirm:true});
      box.replaceChildren();
      node("p","Old pairing retired. On the replacement desktop, choose Check replacement approval within 48 hours. Make a fresh backup once it connects.",box).setAttribute("role","status");
    },box);
    return;
  }
  const recovery=node("div",null,box);
  const wait=ms=>new Promise(done=>setTimeout(done,ms));
  let backupFields;
  function typedBackup(found) {
    recovery.replaceChildren();
    node("h3","Confirm your web recovery copy",recovery);
    node("p","Use a backup you verified in the last 24 hours. Only these details are shared. Keep the backup itself on the web side.",recovery);
    if (!found?.canMake) node("p","To have this site make and fill in its own backup, connect Cloudflare in Settings → Setup questions.",recovery);
    const at=input("Backup date and time (local)","datetime-local",recovery);
    const bytes=input("Backup size in bytes","number",recovery);
    bytes.min="1"; bytes.step="1";
    const files=input("Includes pictures, receipts, artwork and digital downloads.","checkbox",recovery);
    node("p","If you only backed up the database, you will need a separate plan for restoring files.",recovery);
    const verified=input("I verified the web backup.","checkbox",recovery);
    if (found?.canMake) button("Use this site's backup instead",()=>siteBackup(found),recovery);
    backupFields=()=>{
      const when=Date.parse(at.value), size=Number(bytes.value);
      if (!verified.checked || !Number.isFinite(when) || !Number.isSafeInteger(size) || size<1)
        throw new Error("Enter the backup date, time and size, and confirm verification.");
      return {backup:{at:new Date(when).toISOString(),bytes:size,coverage:files.checked?"database+files":"database",verified:true}};
    };
  }
  function siteBackup(found) {
    recovery.replaceChildren();
    node("h3","Web backup",recovery);
    const b=found.backup;
    if (b) {
      const size=b.bytes<1048576 ? Math.ceil(b.bytes/1024)+" KB" : (b.bytes/1048576).toFixed(1)+" MB";
      node("strong",new Date(b.at).toLocaleString()+" · "+size,recovery);
      node("p","This site made this database backup, and the whole file is in your Cloudflare storage. It hasn't been test-restored.",recovery);
      node("p","Pictures, receipts, artwork and digital downloads aren't in it. The desktop will ask how you would restore those files.",recovery);
      node("p","It counts until "+new Date(Date.parse(b.at)+86400000).toLocaleString()+". If you won't pause sales by then, make a new one now.",recovery);
    } else {
      node("p",found.problem || "This site has no backup from the last 24 hours.",recovery);
      if (found.problem) button("Check again",async()=>{ idle(); siteBackup(await look()); },recovery);
    }
    node("p","A new backup saves a copy of the database in your Cloudflare storage, usually in under a minute. The shop stays open but can be slower meanwhile.",recovery);
    const progress=node("p","",recovery);
    progress.setAttribute("role","status");
    let working=false;
    const idle=()=>{ if (working) throw new Error("Wait for the backup to finish."); };
    button(b?"Make a new backup":"Back up now",async()=>{
      working=true;
      try {
        progress.textContent="Backing up the database. Keep this page open.";
        await makeBackup();
        const again=await look();
        siteBackup(again);
        if (again.backup) showToast("Backup saved.");
      } finally { working=false; progress.textContent=""; }
    },recovery);
    button("Enter a backup yourself",()=>{
      idle();
      typedBackup(found);
    },recovery);
    backupFields=()=>{
      idle();
      if (!b) throw new Error("Back up the web database first.");
      return {siteBackup:b.at};
    };
  }
  // Ask for the site's backup again. The backup itself is saved by now, so a lost reply never means making another.
  async function look() {
    let problem;
    for (let i=0; i<3; i++) {
      if (i) await wait(2000);
      try {
        const found=(await ask("approvalInfo",{token})).recovery;
        if (found?.backup) return found;
        problem=found?.problem;
      } catch(e) {
        if (p.expires<=Date.now()) throw new Error("This approval link expired. Start a new approval on the desktop. A finished backup will be filled in.");
        problem=e.message;
      }
    }
    return {backup:null,canMake:true,problem:problem || "This site couldn't find a finished backup in its storage."};
  }
  // One step a request. A big database takes several, and it can be slow to answer while it exports.
  async function makeBackup() {
    let id, missed=0;
    for (const until=Date.now()+30*60000; Date.now()<until && box.isConnected;) {
      let run;
      try { ({run}=await ask("approvalBackup",{id,confirm:true})); missed=0; }
      catch(e) {
        if (!id || ++missed>5) throw e;
        await wait(3000);
        continue;
      }
      if (run.error) throw new Error(run.error);
      if (!run.running) return;
      id=run.id;
      await wait(run.busy ? 3000 : 500);
    }
    throw new Error("The backup is taking too long. Try again.");
  }
  if (info.recovery?.canMake) siteBackup(info.recovery); else typedBackup(info.recovery);
  const password=input("Current web administrator password","password");
  button("Approve this desktop once",async()=>{
    if (!matches.checked) throw new Error("Check the codes and device before approving.");
    const fields=backupFields();
    await ask("approvalGrant",{token,code:p.code,scope:p.scope,password:passwordFrom(password),confirm:true,...fields});
    box.replaceChildren();
    node("h2","Desktop approved",box);
    node("p","Return to the desktop and continue before "+new Date(p.expires).toLocaleString()+".",box).setAttribute("role","status");
    button("Manage approval",()=>renderExchange_(app),box);
  },box);
}
