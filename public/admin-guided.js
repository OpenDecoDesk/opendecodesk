// Desktop only. The saved server phase is the authority after every restart
// or lost reply. The renderer never remembers an approval or a cutover.
async function renderHybridGuide_({node,button,field,ask,page,app,state,status,metrics,archiveReport,compareRecords,openManual}) {
  const native=window.oddDesktop?.hybridWorkspace;
  if(!native) return false;
  const info=state.paired ? await ask("guideStatus") : {};
  if(state.pinned && !info.active) return false;
  const {active,approval:a,state:s={}}=info;
  const refresh=()=>renderExchange_(app);
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const transient=e=>/temporar|rate limit|too many requests|network|timeout|timed out|interrupted|reply|reach|fetch|offline|connection lost|try again shortly/i.test(e.message);
  const panel=node("div");
  let stopping=false;
  const change=async action=>{
    if(!page.isConnected) return;
    const result=await native(action);
    if(result?.error) throw new Error(result.error);
    window.hybridIsolated_=!!result?.active;
    location.reload();
  };
  function progress(text) {
    status.textContent=text;
    const bar=node("progress",null,panel);
    bar.style.width="100%";
    bar.setAttribute("aria-label",text);
  }
  // Never discard a copy when the website might already have accepted it.
  function restore(phase) {
    if(!active || ["activating","activated","discarding"].includes(phase)) return;
    const paused=["starting","checking","transfer","verified","ready"].includes(phase);
    button(paused?"Restore previous setup":"Cancel",async()=>{
      if(!window.confirm(paused?"Stop connecting and restore the previous setup? Sales reopen after both copies confirm cancellation.":"Cancel setup and return to the original desktop?")) return;
      stopping=true;
      try {
        const {state:current}=await ask("guideDiscard",{confirm:true});
        if(current.phase==="discarding") await change("cancel");
      } catch(e) {
        stopping=false;
        throw e;
      }
    },panel);
  }
  function problem(e,phase) {
    if(!page.isConnected) return;
    panel.replaceChildren();
    status.textContent="Connection interrupted";
    const alert=node("p",e.message || "Check your internet connection and try again.",panel);
    alert.setAttribute("role","alert");
    if(["starting","checking","transfer","verified"].includes(phase))
      node("p","Check the website before taking orders. Online ordering may still be paused.",panel);
    button("Try again",refresh,panel);
    if(!active && a?.approved && !info.rollbackPending) {
      button("Cancel connection",async()=>{
        await ask("guideCancel",{confirm:true});
        await refresh();
      },panel);
    }
    if(phase==="activating") {
      node("p","We’ll check whether the website reopened before making any changes.",panel);
      button("Check for cancellation",async()=>{
        await ask("guideVerifyCancel");
        await refresh();
      },panel);
    } else restore(phase);
    if(["transfer","checking","verified"].includes(phase)) compareRecords("guideCompare");
  }
  async function resume(op,params={}) {
    let retries=0,current=s,polls=0;
    while(page.isConnected && !stopping) {
      try {
        if(op==="prepare") return await change("prepare");
        if(op==="rollback") {
          await ask("guideCancel",{confirm:true});
          if(page.isConnected) await refresh();
          return;
        }
        if(op==="poll") {
          if(Date.now()>=a.expires) return problem(Error("The approval link expired. Try again to start a new connection."));
          const approval=await ask("approvalPoll");
          if(!page.isConnected || stopping) return;
          if(!approval.approved) {
            retries=0;
            await wait(++polls<=16?3500:15000);
            continue;
          }
          return await refresh();
        }
        if(op) current=(await ask(op,params)).state;
        if(!page.isConnected || stopping) return;
        if(current.phase==="discarding") return await change("cancel");
        if(current.phase==="activated") return await change("promote");
        // The saved timestamp is cleared by the first guideNext after reset.
        // Refreshing on a past timestamp would never send that request.
        if(current.backupWarning || current.backupResumeAt>Date.now()) return await refresh();
        if(current.renewingBackup || current.waitingForCheckout) {
          panel.replaceChildren();
          progress(current.renewingBackup?current.progress:
            current.checkoutId?"Waiting for checkout on order "+current.checkoutId+"…":"Waiting for checkout to finish…");
          restore("practice");
          op="guideNext"; params={}; retries=0;
          await wait(current.renewingBackup?1000:20000);
          continue;
        }
        if(current.phase==="rehearsed" && current.finishApproved) return await change("reset");
        if(current.conflicts?.length || current.phase==="rehearsed" ||
          (!current.finishApproved && ["ready","verified"].includes(current.phase))) return await refresh();
        const labels={
          backup:"Backing up the website…",practice:"Preparing your orders…",ready:"Checking the website…",
          starting:"Pausing online ordering…",transfer:"Transferring your records…",
          checking:"Verifying your records…",verified:"Records verified…",activating:"Reopening online ordering…"
        };
        if(!labels[current.phase]) throw Error("Check that both installations are up to date.");
        status.textContent=current.progress || (current.phase==="practice" && current.position?"Checking your records…":labels[current.phase]);
        retries=0;
        op="guideNext"; params={};
        await wait(150);
      } catch(e) {
        const locked=/already in progress|migration step is still running/i.test(e.message);
        if(locked && retries<12) {
          status.textContent="Waiting for the previous step…";
          retries++;
          await wait(20000);
          continue;
        }
        if(!transient(e) || retries>=3) return problem(e,current.phase);
        status.textContent="Reconnecting…";
        await wait(2000*2**retries++);
        if(!page.isConnected || stopping) return;
        // A failed request may already have committed. Read back its result
        // before sending any further command, including activation.
        if(active) {
          try {
            const saved=(await ask("guideStatus")).state;
            if(saved.phase && (saved.phase!==current.phase || saved.finishApproved!==current.finishApproved ||
              saved.cursor!==current.cursor)) return await refresh();
          } catch { /* retry the same operation under its server-side guard */ }
        }
      }
    }
  }
  if(!active) {
    if(info.rollbackPending || a?.rollbackPending) {
      progress("Restoring the previous setup…");
      await resume("rollback");
      return true;
    }
    if(a?.expired && a.redeemed) {
      status.textContent="Permission expired. Check your website before restarting.";
      button("Try again",refresh);
      button("Restart connection",async()=>{
        if(!window.confirm("Is the website open for orders with no transfer in progress?")) return;
        const proposal=await ask("guideConnect",{url:a.origin,device:a.device,restart:true});
        if(proposal.url?.startsWith("https://")) window.open(proposal.url,"_blank","noopener,noreferrer");
        await refresh();
      });
      return true;
    }
    if(!a?.approved && !a?.url) {
      status.textContent="Take orders online. Manage production, payments and accounting on this computer.";
      let address="";
      try { address=window.localStorage.getItem("websiteAddress")||""; } catch {}
      const url=field("Website address","url",address);
      url.placeholder="https://yourshop.example.com";
      url.autocomplete="url";
      url.style.width="100%";
      const connect=button("Connect website",async()=>{
        const value=url.value.trim();
        if(!value) throw Error("Enter the website address.");
        const requested=/^https?:\/\//i.test(value)?value:"https://"+value;
        let address;
        try { address=new URL(requested); } catch { throw Error("Check the website address."); }
        if(address.username || address.password) throw Error("Enter the website address without a username or password.");
        const {url:resolved}=await ask("guideResolve",{url:address.origin});
        const device=await window.oddDesktop.computerName?.() || "Desktop";
        if(!page.isConnected) return;
        const proposal=await ask("guideConnect",{url:resolved,device});
        try { window.localStorage.setItem("websiteAddress",new URL(resolved).origin); } catch {}
        if(!page.isConnected) return;
        // Electron routes this HTTPS link to the default browser, never to
        // the privileged local window. A visible link remains as a fallback.
        try {
          if(proposal.url?.startsWith("https://")) window.open(proposal.url,"_blank","noopener,noreferrer");
        } catch { /* display the fallback link */ }
        await refresh();
      });
      url.onkeydown=e=>{ if(e.key==="Enter") connect.click(); };
      openManual();
      return true;
    }
    if(!a.approved) {
      status.textContent="Approve this computer in your browser. Check that the codes match.";
      node("p",a.device+" · "+a.origin);
      node("strong",a.code).style.cssText="font-size:1.5em;letter-spacing:.08em";
      const link=node("a","Open approval page",node("p"));
      link.href=a.url;
      link.target="_blank";
      link.rel="noopener noreferrer";
      button("Cancel",async()=>{
        stopping=true;
        try { await ask("guideAbandon",{id:a.id}); await refresh(); }
        catch(e) { stopping=false; throw e; }
      });
      void resume("poll");
      return true;
    }
    progress("Backing up this computer…");
    await resume("prepare");
    return true;
  }
  const phase=s.phase;
  if(!phase) {
    progress("Checking backups…");
    restore("practice");
    await resume("guidePractice",{automatic:true});
  } else if(phase==="cancelled") {
    status.textContent="The website cancelled this connection.";
    restore(phase);
  } else if(s.backupResumeAt>Date.now()) {
    status.textContent="Backup waiting for the daily reset";
    node("p","Sales remain open. Leave this screen open to resume at "+new Date(s.backupResumeAt).toLocaleString()+".",panel);
    setTimeout(()=>{if(page.isConnected && !stopping) refresh().catch(e=>problem(e,phase));},s.backupResumeAt-Date.now()+250);
    restore("practice");
  } else if(s.backupWarning) {
    const {bytes,parts}=s.backupWarning;
    status.textContent="Large website backup";
    node("p",Math.ceil(bytes/1048576)+" MB of files need about "+parts.toLocaleString()+
      " website requests. Check Cloudflare’s daily allowance first. Reaching it can interrupt orders.",panel);
    const plan=s.backupWarning;
    if(plan.disk) {
      node("p","Allow "+(plan.disk/1073741824).toFixed(1)+" GiB of disk space. Estimated finish "+new Date(plan.finish).toLocaleString()+" at one second per request.",panel);
      node("p",plan.remaining.toLocaleString()+" setup requests left today. The counter resets at "+new Date(plan.reset).toLocaleTimeString()+".",panel);
      if(plan.tooLong) {
        node("p","This may outlast the backup window. Cancel and reconnect after the daily reset. Sales remain open.",panel);
        restore("practice");
        return true;
      }
    }
    button("Continue backup",async()=>{
      if(plan.disk) {
        const disk=await native("space");
        if(!Number.isFinite(disk?.available) || disk.available<plan.disk)
          throw Error(disk?.error || "Free space on the desktop data drive and retry. Sales remain open.");
      }
      panel.replaceChildren();
      progress("Backing up the website…");
      restore("practice");
      await resume("guideNext",{continueBackup:true});
    },panel);
    button("Decide later",()=>{
      status.textContent="Backup on hold. Sales remain open. Return to this screen to continue.";
    },panel);
    restore("practice");
  } else if(s.renewingBackup || s.waitingForCheckout) {
    await resume();
  } else if(s.conflicts?.length) {
    status.textContent="Your attention is needed";
    for(const issue of s.conflicts) node("p",issue,panel);
    const mapping=[];
    const selected=Object.create(null);
    for(const a of s.assignments||[]) {
      if(!a.choices.length) continue;
      if(a.selected && !s.conflicts.some(c=>/separate destination/i.test(c))) { selected[a.name]=a.selected; continue; }
      const select=node("select",null,node("label","Where should we record "+(a.label||a.name)+"? ",node("p",null,panel)));
      node("option","Choose account",select).value="";
      for(const account of a.choices) node("option",account.name,select).value=account.id;
      mapping.push([a.name,select]);
    }
    if(mapping.length) button("Continue",async()=>{
      if(mapping.some(([,el])=>!el.value)) throw Error("Choose the receiving account.");
      const accounts=Object.fromEntries(mapping.map(([k,el])=>[k,Number(el.value)]));
      await resume("guideNext",{accounts:{...selected,...accounts}});
    },panel);
    else button("Try again",()=>resume("guideNext"),panel);
    restore(phase);
  } else if(["ready","rehearsed"].includes(phase) && !s.finishApproved) {
    const r=s.report;
    if(!r.ready) {
      status.textContent="Before connecting";
      for(const item of r.conflicts) node("p",item,panel);
      const recheck=async()=>{await ask("guideReport",{recoveryPlan:s.recoveryPlan});await refresh();};
      if(r.conflicts.length && r.conflicts.every(c=>/checkout/i.test(c))) {
        if(s.checkoutId) node("p","Order "+s.checkoutId,panel);
        setTimeout(()=>{ if(page.isConnected && !stopping) recheck().catch(e=>problem(e,phase)); },30000);
      } else button("Try again",recheck,panel);
      restore(phase);
      return true;
    }
    status.textContent="Ready to connect";
    const count=(n,label)=>n==null?"":n.toLocaleString()+" "+label+(n===1?"":"s");
    node("h2",[count(r.counts?.shops,"shop"),count(r.counts?.orders??r.totals?.orders??s.totals?.orders,"order")].filter(Boolean).join(" · "));
    const minutes=Math.max(1,Math.ceil(r.estimatedPauseMs/60000));
    node("p","Backups and records checked. This computer will manage production, inventory and payments.");
    node("p","Online ordering will pause for about "+count(minutes,"minute")+" and reopen after verification.");
    archiveReport?.(r.archive,panel);
    if(r.links?.length) node("strong",count(r.links.length,"quote or proof link")+" will expire. Contact those customers directly.");
    const details=node("details");
    node("summary","View details",details);
    for(const item of r.links||[]) node("p",item.customer+" · "+item.kind+" "+item.id,details);
    for(const b of [r.backup,r.webBackup]) if(b) node("p",(b===r.backup?"Desktop":"Website")+" backup · "+new Date(b.at).toLocaleString(),details);
    node("p","Stock sharing "+(s.stock?"on":"off")+" · gift card requests "+(s.gifts?"on":"off"),details);
    for(const dest of s.destinations||[]) node("p",dest.source+" → "+dest.name,dest.source.startsWith("Unassigned ")?panel:details);
    for(const warning of [...(r.warnings||[]),...(s.warnings||[])]) node("p",warning,details);
    metrics(details,r.totals||s.totals||{});
    if(!s.automatic && phase==="rehearsed") {
      // A workspace from an older release cannot receive automatic consent.
      status.textContent="This setup started in an older version. Cancel and reconnect to run the new checks.";
    } else {
      button("Finish connection",async()=>{
        panel.replaceChildren();
        progress("Checking the website…");
        await resume(s.automatic?"guideFinish":"guideCutover",{confirm:true,followUp:true});
      },panel);
    }
    restore(phase);
    page.appendChild(panel);
  } else if(phase==="verified" && !s.finishApproved) {
    status.textContent="Records verified. Online ordering is paused.";
    button("Finish connection",()=>resume("guideActivate",{confirm:true}),panel);
    restore(phase);
  } else {
    progress(s.progress || "Connecting your website…");
    if(["backup","practice"].includes(phase)) restore(phase);
    await resume();
  }
  return true;
}
