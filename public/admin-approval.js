// Browser-only approval for a one-time migration. The desktop link is public material.
// Clear it from the address bar as soon as the authenticated administrator opens it.
async function renderHybridApproval_({node,button,ask,page,app,state,scrollBox}) {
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
  box.style.cssText="margin:12px 0";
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
      if(typeof window.oddDesktop?.computerName==="function") device.value=await window.oddDesktop.computerName();
      const ready=input("I checked restored orders, receipts and stock and stopped using the old computer.","checkbox");
      button("Request replacement",async()=>{
        if(!ready.checked || !device.value.trim()) throw new Error("Name the computer and confirm the restored records first.");
        await ask("approvalReplaceStart",{url:address.value.trim(),device:device.value.trim(),confirm:true});
        await renderExchange_(app,"advanced");
      },box);
      return;
    }
    info=await ask(replace?"approvalReplaceInfo":"approvalInfo",token ? {token} : {});
  }
  catch (e) {
    const alert=node("p",e.message || "Could not check desktop approval. Refresh to retry.",box);
    alert.setAttribute("role","alert");
    // File exchange works on installations without browser approval.
    return !!token || !!state.guided;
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
      const manage=node("details",null,box);
      node("summary","Manage access",manage);
      node("p","Revoking blocks further transfers. A paused shop stays paused. The desktop keeps any downloaded files.",manage);
      const pw=input("Web administrator password","password",manage);
      button("Revoke desktop authorization",async()=>{
        await ask("approvalRevoke",{id:info.id,password:passwordFrom(pw),confirm:true});
        await renderExchange_(app);
      },manage);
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
  if (!p) return !!info.active && !state.staged;
  if (info.active) {
    node("p","An approval already exists. Return to that desktop, or revoke its permission before opening another approval link.",box);
    return true;
  }
  if(replace) node("h2","Replace the paired computer",box);
  else page.querySelector("h1").textContent="Connect this computer?";
  node("p","Approve only if the code matches your desktop.",box);
  node("strong",p.device+" · "+p.code,box);
  node("p",p.business+" · "+location.host,box);
  node("p",replace ? "This permanently retires the old pairing and its exchange files for all shops. It cannot erase copies saved on the old computer. Keep the restored computer available to finish replacement." :
    "This computer can read records, pause orders and transfer all shops.",box);
  const list=node("details",null,box);
  node("summary",p.shops.length+" online "+(p.shops.length===1?"shop":"shops"),list);
  const shops=node("ul",null,scrollBox("Online shops",list));
  for(const shop of p.shops) node("li",shop.name+" ("+shop.orgId+")",shops);
  if (!p.shops.length) node("p","This website has no shops yet.",box);
  node("p","Approve by "+new Date(p.expires).toLocaleTimeString()+". Setup access ends after connection or 48 hours.",list);
  if (replace) {
    const matches=input("The codes match and I recognize this desktop and all shops.","checkbox");
    const pw=input("Current web administrator password","password");
    button("Replace computer and retire old pairing",async()=>{
      if (!matches.checked) throw new Error("Check the codes and device before replacing the computer.");
      await ask("approvalReplaceGrant",{token,code:p.code,scope:p.scope,password:passwordFrom(pw),confirm:true});
      box.replaceChildren();
      node("p","Old pairing retired. On the replacement desktop, choose Check replacement approval within 48 hours. Make a fresh backup once it connects.",box).setAttribute("role","status");
    },box);
    return true;
  }
  node("p","Keep your web password to recover automatic backups.",box);
  const password=input("Current web administrator password","password");
  button("Approve connection",async()=>{
    await ask("approvalGrant",{token,code:p.code,scope:p.scope,password:passwordFrom(password),confirm:true});
    box.replaceChildren();
    page.querySelector("h1").textContent="Computer approved";
    node("p","Return to the desktop. Your website stays open during preparation.",box).setAttribute("role","status");
    button("Manage approval",()=>renderExchange_(app),box);
  },box);
  button("Cancel",()=>renderExchange_(app),box);
  return true;
}
