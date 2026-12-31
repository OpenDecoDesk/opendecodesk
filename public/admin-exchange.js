// Loaded on demand, in the same admin workspace in both editions.
async function renderExchange_(app,view='home') {
  const page = document.createElement("section");
  // The card scrolls, not the page: it is never taller than the window, and whatever is opened in it, one part or
  // several, scrolls together under one bar (admin.css .conn-card). Nothing inside it scrolls by itself.
  page.className="conn-card";
  page.tabIndex=0;   // the arrow keys scroll it
  page.setAttribute("aria-labelledby","connTitle");
  // Going from one of its screens to the next: the keyboard goes on scrolling the card, unless the focus is elsewhere.
  const goesOn=app.firstElementChild?.classList.contains("conn-card") &&
    (!document.activeElement || document.activeElement===document.body || app.contains(document.activeElement));
  // The card sets its own text color: the page behind it is dark, and its text is cream.
  page.style.cssText = "max-width:650px;margin:24px auto;box-sizing:border-box;padding:clamp(16px,3vw,28px);background:white;color:var(--ink,#232323);border:1px solid var(--line,#ddd);border-radius:12px;line-height:1.5;overflow-wrap:anywhere";
  app.replaceChildren(page);
  if(goesOn) page.focus({preventScroll:true});
  let device2fa=false;
  const ask = async (op, fields={}) => {
    const body={action:"hybridExchange",op,...fields};
    if(device2fa && ["approvalGrant","approvalResume","approvalEmergency","approvalReplaceGrant","pair","plan","stage"].includes(op)) {
      const data=JSON.stringify([op,body.id,body.token,body.scope,body.code,body.request,body.stock,body.gifts]);
      const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(data));
      const confirmFor="device:"+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,"0")).join("");
      if(body.password) {
        const totpCode=await promptTOTPCode();
        if(!totpCode) throw new Error("Authorization cancelled.");
        const result=await adminSessionPost_({verify:true,confirmFor,key:body.password,email:adminMe.email,totpCode});
        if(!result?.confirm) throw new Error(result?.message || "Wait for a fresh two-step code and try again.");
        body.deviceProof=result.confirm;
      } else {
        body.deviceProof=await adminConfirmIdentity_("Verify this desktop request",confirmFor);
        if(typeof body.deviceProof!=="string") throw new Error("Verification required. Check your two-step settings.");
      }
    }
    return adminApi_(body);
  };
  function node(tag, text, parent=page) {
    const el=document.createElement(tag);
    if (text!=null) el.textContent=text;
    parent.appendChild(el);
    return el;
  }
  function field(label,type,value) {
    const el=node("input",null,node("label",label+" ",node("p")));
    el.type=type;
    el.style.maxWidth="100%";
    if(value!=null) el.value=value;
    return el;
  }
  const title=node("h1","Website connection");
  title.id="connTitle";
  const status=node("p","Checking this installation…");
  status.setAttribute("role","status");
  const message=node("p","");
  message.setAttribute("role","status");
  const error=node("div","");
  error.setAttribute("role","alert");
  error.tabIndex=-1;
  error.className="admin-error";
  error.style.cssText="padding:12px;background:#fff1f0;color:#8a2017;border-left:4px solid currentColor;scroll-margin:80px 0";
  error.hidden=true;
  function showError(after,e) {
    after.after(error);
    error.textContent=e?.message || "The request failed. Please try again.";
    error.hidden=false;
    error.focus({preventScroll:true});
    error.scrollIntoView?.({block:"nearest"});
  }
  function button(label,fn,parent=page) {
    const b=node("button",label,parent);
    b.type="button";
    b.className="admin-btn";
    b.style.cssText="margin:6px 8px 6px 0;min-height:40px";
    if(["Back to connection","Cancel","Manual file exchange","Open approval page","Connection settings","Sync history","Advanced","View details","Restore previous setup","Manage approval"].includes(label))
      b.classList.add("admin-btn-secondary");
    b.onclick=async()=>{
      message.textContent="";
      error.hidden=true;
      error.textContent="";
      b.disabled=true;
      try { await fn(); } catch(e) { showError(b,e); }
      finally { b.disabled=false; }
    };
    return b;
  }
  function compareRecords(op) {
    const report=node("div");
    // What came of it stands above the differences it is about, and is brought into view with them.
    const outcome=node("p","",report);
    outcome.setAttribute("role","status");
    outcome.style.scrollMargin="80px 0";   // clear of the menu, where the page scrolls
    let position=null;
    button("Compare records without making changes",async()=>{
      outcome.textContent="";
      if(position) report.append(outcome);   // under the ones already read
      else report.replaceChildren(outcome);
      const {issues,next}=await ask(op,{position});
      for(const item of issues){
        const detail=item.missing ? "Missing on "+item.missing :
          item.changes.map(c=>c.field+" (web "+(c.web??"blank")+", desktop "+(c.desktop??"blank")+")").join(", ");
        node("p",item.area+" · "+item.ref+" — "+detail,report);
      }
      position=next;
      outcome.textContent=(issues.length?issues.length+(issues.length===1?" difference":" differences"):"No differences")+" on this page. "+
        (next?"Choose Compare again to continue with "+next.area+".":"Comparison complete. A match does not restore missing checkpoints.");
      outcome.scrollIntoView?.({block:issues.length?"start":"nearest"});
    });
  }
  function save(name,data) {
    const url=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:"application/octet-stream"}));
    const a=document.createElement("a");
    a.href=url; a.download=name; a.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  async function read(input) {
    const file=input.files[0];
    if (!file || file.size>30*1024*1024) throw new Error("Choose an exchange file up to 30 MiB.");
    try { return JSON.parse(await file.text()); } catch (_) { throw new Error("Choose a valid OpenDecoDesk file."); }
  }
  function metrics(parent,values) {
    const table=node("table",null,parent);
    table.style.width="100%";
    for(const [key,value] of Object.entries(values)) {
      const row=node("tr",null,table);
      const label=key.replace(/Cents$/,"").replace(/[A-Z]/g,c=>" "+c.toLowerCase());
      node("td",label[0].toUpperCase()+label.slice(1),row);
      const money=key.endsWith("Cents");
      node("td",money?(value/100).toLocaleString("en-US",{style:"currency",currency:"USD"}):value,row).style.textAlign="right";
    }
  }
  function download(name,data) {
    const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
    const a=document.createElement("a");
    a.href=url;
    a.download=name;
    a.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  function archiveReport(archive,box=page) {
    if(!archive) return;
    const details=node("details",null,box);
    node("summary","What stays behind",details);
    const checklist=[
      "Keep the website archive and files for historical reference. Check a receipt before proceeding.",
      "Verify imported orders, payments, stock and refunds against the signed totals.",
      "Recreate unfinished production work on desktop. Check each order's existing milestones first.",
      "Reconcile each account against its statement. Include archived expenses and transfers when calculating opening balances. Do not enter imported payments twice."
    ];
    node("p","These records stay in the archive. Manage new work and entries on desktop.",details);
    metrics(details,archive.counts);
    for(const a of archive.accounts) node("p",a.name+" · opening $"+(a.openingBalanceCents/100).toFixed(2)+" on "+a.openingDate+
      " · "+(a.lastReconciled?"last reconciliation "+a.lastReconciled:"no reconciliation recorded"),details);
    for(const text of checklist) {
      const label=node("label",null,node("p",null,details));
      node("input",null,label).type="checkbox";
      node("span"," "+text,label);
    }
    button("Download archive inventory",()=>download("archive-inventory.json",{...archive,checklist}),details);
  }
  function show(box,s) {
    box.replaceChildren();
    archiveReport(s.archive,box);
    if(s.planning) {
      node("h2","Migration readiness report",box);
      metrics(box,s.reconciliation);
      for(const problem of s.conflicts) node("p",problem,box);
      if(!s.conflicts.length) node("p","No conflicts detected. Check accounts again when importing the first file.",box);
      return;
    }
    node("h2","Through position "+s.through,box);
    if(s.phase) node("p","Migration step — "+s.phase+" ("+s.records+")",box);
    if(s.reconciliation) {
      node("h3",s.reconciled?"Desktop totals match the web":"Web totals to reconcile",box);
      metrics(box,s.reconciliation);
      if(s.reconciled) node("p","Import this last file and send a return file to activate the web. Keep both backups.",box);
    }
    for(const problem of s.conflicts || []) node("p",problem,box);
    if(s.artworkOnly) node("p","This file stores artwork for upcoming orders. Continue with the next position to receive the order.",box);
    node("p",s.shops+" shops · "+s.products+" products · "+s.orders+" orders · "+s.payments+" payments and adjustments · "+s.files+" files",box);
    if(s.historicalPayments) node("p",s.historicalPayments+" historical non-card entries in this snapshot, including any refunds and voids. Check account assignments on desktop.",box);
    for(const mapping of s.accountMappings || []) node("p",mapping,box);
    if(s.newOrders!=null) node("p",s.newOrders+" new orders, "+s.newPayments+" new ledger entries and "+s.newPayouts+" new transfers.",box);
    node("p","Package totals in USD include previously imported records. Do not add totals across files.",box);
    const table=node("table",null,box);
    table.style.width="100%";
    for (const [name,cents] of Object.entries(s.totals)) {
      const row=node("tr",null,table);
      node("td",name[0].toUpperCase()+name.slice(1),row);
      node("td",(cents/100).toLocaleString("en-US",{style:"currency",currency:"USD"}),row).style.textAlign="right";
    }
    for (const warning of s.warnings || []) node("p",warning,box);
    if (s.more) node("strong","More records remain. Continue from position "+s.through+".",box);
  }
  try {
    const state=await ask("status"), desktop=state.side==="desktop";
    device2fa=!desktop && state.device2fa===true;
    if(!page.isConnected) return;
    const navigate=next=>renderExchange_(app,next);
    const openManual=()=>button("Manual file exchange",()=>navigate("manual"));
    const h=state.health || {};
    title.textContent=desktop?"Website connection":"Desktop connection";
    status.textContent="";
    const hasGuide=desktop && typeof renderHybridGuide_==="function";
    if(hasGuide && view==="home" && !state.revoked &&
        await renderHybridGuide_({node,button,field,ask,page,app,state,status,metrics,archiveReport,compareRecords,openManual})) return;
    if(!desktop && view==="home" && typeof renderHybridApproval_==="function" &&
       await renderHybridApproval_({node,button,ask,page,app,state})) return;
    if(state.guided) {
      status.textContent="Online ordering is paused. Finish connecting on the approved computer.";
      if(h.warning) node("p",h.warning).setAttribute("role","alert");
      return;
    }
    if(state.revoked) { status.textContent="This connection was revoked. Transfers are blocked."; return; }
    if(view!=="home") button("Back to connection",()=>navigate("home"));
    if(view==="manual") {
      title.textContent="Manual file exchange";
      status.textContent=!state.paired?"Standalone installation":desktop?"Last imported position "+state.cursor:"All shops included";
      renderManual(state,desktop);
      return;
    }
    if(!state.paired || state.staged || (desktop && !state.pinned)) {
      status.textContent=state.staged?"Online ordering is paused for file transfer.":
        state.paired?"Continue setup using files.":desktop?"Use the desktop app to connect automatically.":"Start from Website connection in the desktop app.";
      openManual();
      return;
    }
    if(desktop && view==="contacts") {
      title.textContent="Customer follow-up";
      const {tasks}=await ask("followUps");
      status.textContent="Contact customers directly. Previous approval links have expired.";
      button("Download contact list",()=>download("customer-follow-up.json",tasks));
      for(const task of tasks) {
        const box=node("details");
        node("summary",task.customer+" · "+task.kind+" "+task.ref+" · "+task.disposition+
          (task.owner?" · "+task.owner+" · "+task.due:""),box);
        const input=(name,value,type)=>{
          const el=node("input",null,node("label",name+" ",node("p",null,box)));
          el.type=type; el.value=value;
          return el;
        };
        const owner=input("Owner",task.owner,"text"),due=input("Due date",task.due,"date");
        const disposition=node("select",null,node("label","Disposition ",node("p",null,box)));
        for(const value of ["open","contacted","no contact needed"]) node("option",value,disposition).value=value;
        disposition.value=task.disposition;
        button("Save follow-up",async()=>{
          await ask("updateFollowUp",{id:task.id,revision:task.revision,owner:owner.value,due:due.value,disposition:disposition.value});
          await navigate("contacts");
        },box);
      }
      return;
    }
    if(view==="history") {
      title.textContent="Sync history";
      status.textContent=state.receipts?.length?"Latest imports":"No imports yet.";
      renderReceipts(state);
      return;
    }
    if(view==="settings") {
      title.textContent="Connection settings";
      node("p","Sync runs while this app is open, even when minimized.");
      renderSchedule(state);
      return;
    }
    if(view==="requests") {
      title.textContent=desktop?"Requests to review":"Request a change";
      if(desktop) renderRequests(state);
      else renderChange();
      return;
    }
    if(view==="advanced") {
      title.textContent="Advanced";
      openManual();
      if(desktop) button("Customer follow-up",()=>navigate("contacts"));
      if(desktop && typeof renderHybridApproval_==="function")
        await renderHybridApproval_({node,button,ask,page,app,state});
      if(typeof renderHybridHealth_==="function") await renderHybridHealth_(state,node,button,ask,app);
      if(desktop && state.remoteUrl) compareRecords("compare");
      if(!desktop) renderRevoke();
      return;
    }
    if(desktop && state.health?.hold) renderHold(state);
    if(state.migrating) {
      status.textContent="Finish importing orders before resuming normal work.";
      openManual();
      if(state.minutes) renderSync(state);
      button("Connection settings",()=>navigate("settings"));
      button("Sync history",()=>navigate("history"));
      return;
    }
    const when=stamp=>stamp && Number.isFinite(Date.parse(stamp))?new Date(stamp).toLocaleString():"No contact recorded";
    status.textContent=h.warning||state.historyWarning?"Needs attention":
      desktop && !state.remoteUrl?"Connected by file":h.retrying?"Reconnecting…":h.active?"Syncing…":"Connected";
    if(desktop && state.remoteUrl) {
      node("h2",state.remoteUrl.replace(/^https:\/\//,""));
      // A native sync must never replace an open form or interrupt recovery.
      if(!h.warning && !state.historyWarning) page.dataset.connectionSummary="true";
    }
    node("p",desktop?"Last sync · "+when(state.lastSync):"Last desktop contact · "+when(h.lastContact)+" (updated hourly)");
    if(desktop && state.remoteUrl) node("p",state.minutes?"Automatic sync every "+state.minutes+" minutes":"Automatic sync paused");
    if(!desktop) node("p","Manage production, inventory and accounting on the desktop.");
    if(h.warning && h.warning!==state.historyWarning) node("p",h.warning).setAttribute("role","alert");
    if(h.restoredAt) button("Review restored backup",()=>navigate("advanced"));
    if(state.historyWarning) renderRecovery(state);
    if(state.deferred?.length) {
      const events=node("details");
      node("summary","Stripe events to verify ("+state.deferred.length+")",events);
      node("p","Compare refunds and payouts with the desktop ledger. Resend missing events from Stripe.",events);
      for(const event of state.deferred) node("p",[event.type,event.ref,event.eventId].filter(Boolean).join(" · "),events);
    }
    if(desktop) {
      if(state.minutes && !h.restoredAt) renderSync(state);
      if(!state.remoteUrl) openManual();
      if(state.pendingContacts) button("Customer follow-up ("+state.pendingContacts+")",()=>navigate("contacts"));
      if(state.requests?.length) button("Review requests ("+state.requests.length+")",()=>navigate("requests"));
      button("Connection settings",()=>navigate("settings"));
      button("Sync history",()=>navigate("history"));
    } else button("Request a change",()=>navigate("requests"));
    button("Advanced",()=>navigate("advanced"));
  } catch(e) {
    status.textContent="Could not load the connection.";
    showError(status,e);
    button("Try again",()=>renderExchange_(app,view));
  }
  function renderRequests(state) {
    for(const r of state.requests) {
      node("p","Order "+r.orderId+" — "+r.message);
      if(r.requestId.startsWith("gift/")) {
        const approve=field("I checked the order and want to apply this gift card up to the balance due.","checkbox");
        button("Apply gift card",async()=>{
          if(!approve.checked) throw new Error("Confirm the gift card payment first.");
          const result=await ask("applyGift",{id:r.requestId,confirm:true});
          await renderExchange_(app);
          showToast("Applied "+(result.takenCents/100).toFixed(2)+" USD. Confirm the remaining balance with the customer.");
        });
      }
      button(r.requestId.startsWith("gift/")?"Dismiss without charging":"Mark reviewed",async()=>{ await ask("review",{id:r.requestId}); await renderExchange_(app); });
    }
  }
  function renderReceipts(state) {
    for(const receipt of state.receipts) {
      const detail=node("details");
      node("summary",receipt.importedAt+" · "+receipt.actor+" · position "+receipt.throughSeq,detail);
      show(node("div",null,detail),JSON.parse(receipt.summary));
    }
  }
  function renderChange() {
    node("p","This sends a note for desktop review. It never changes a sale or initiates a refund.");
    const order=field("Order ID","text"), note=field("Request","text");
    button("Send with next exchange",async()=>{
      await ask("request",{orderId:order.value.trim(),message:note.value});
      note.value=""; message.textContent="Queued for desktop review.";
    });
  }
  function renderRevoke() {
    const revoke=field("Permanently block this desktop and future exports","checkbox");
    button("Revoke device",async()=>{
      if(!revoke.checked) throw new Error("Confirm revocation first.");
      await ask("revoke",{confirm:true});
      await renderExchange_(app);
    });
  }
  function renderRecovery(state) {
    if(state.historyWarning) {
      node("strong",state.historyWarning).setAttribute("role","alert");
      if (state.stockRecovery>0 && state.minutes) {
        node("p","Automatic retries are paused. Import all missing web orders first. Compare desktop inventory with actual stock. This replaces shared web quantities with desktop availability.");
        const confirmStock=field("I checked inventory and want to replace the shared web quantities.","checkbox");
        button("Republish verified stock",async()=>{
          if(!confirmStock.checked) throw new Error("Confirm the inventory check first.");
          const r=await ask("recoverStock",{confirm:true,revision:state.stockRecovery});
          if(r.more) scheduleHybrid_(3000);
          await renderExchange_(app);
          showToast("Shared stock republished.");
        });
      } else node("p","Automatic retries are paused. Keep both backups. If only incoming orders are missing on desktop, export from its last imported position on the web and import the missing pages. If outgoing history was lost, recover the original database with its checkpoints. Retyping records cannot restore them. Choose Sync now to verify recovery.");
    }
  }
  function renderSchedule(state) {
    const url=field("Web admin address","url",state.remoteUrl);
    const minutes=node("select",null,node("label","Automatic sync ",node("p")));
    for(const n of [0,5,15,30,60]) node("option",n?"Every "+n+" minutes":"Paused",minutes).value=n;
    minutes.value=state.remoteUrl?state.minutes:5;
    button("Save schedule",async()=>{
      await ask("connect",{minutes:Number(minutes.value),url:url.value.trim()});
      scheduleHybrid_();
      await renderExchange_(app);
    });
  }
  function renderSync(state) {
    if(state.minutes) button("Sync now",async()=>{
      status.textContent="Syncing…";
      try {
        const r=await ask("sync");
        if(r.more) scheduleHybrid_(3000);
      } catch(e) {
        if(e.code!=="exchange_history") {
          status.textContent="Sync interrupted";
          throw e;
        }
      }
      if(typeof hybridBanner_==="function") void hybridBanner_();
      if(page.isConnected) await renderExchange_(app);
    });
  }
  function renderHold(state) {
      const hold=state.health.hold;
      const age=Math.max(0,Math.floor((Date.now()-Date.parse(hold.since))/60000));
      node("strong","Blocked at "+hold.ref+" · "+hold.month+" · waiting "+age+" min");
      node("p",hold.pending+" changes on this page"+(hold.more?", with more waiting":"")+". Last accepted position "+state.cursor+".");
      if(!hold.approvedBy) {
        const owner=field("Bookkeeper","text",hold.owner);
        button("Assign review",async()=>{
          await ask("reviewPeriod",{id:hold.id,owner:owner.value});
          await renderExchange_(app);
        });
        node("p","Check the adjustment, reconcile it against the statement and reopen the month before retrying. Verify the next receipt before closing it again.");
        button("Reviewed and reconciled — allow retry",async()=>{
          await ask("reviewPeriod",{id:hold.id,owner:owner.value,confirm:true});
          await renderExchange_(app);
        });
      } else node("p","Reviewed by "+hold.approvedBy+". Retry the exchange.");
  }
  function renderManual(state,desktop) {
    if(desktop && state.health?.hold) renderHold(state);
    if(state.migrating) {
      status.textContent="Migration in progress through position "+state.cursor+". Keep both installations idle until the final totals match.";
    }
    if(state.staged) {
      status.textContent="Migration paused web sales and edits. Transfer every file in order, then apply the verified desktop return to resume.";
      node("p","If interrupted, resume at the last desktop position. After export, recovery requires restoring both backups together.");
      if(!state.exported) button("Cancel before export",async()=>{
        await ask("cancelStage",{confirm:true});
        await renderExchange_(app,"manual");
      });
    }
    if(!state.paired) {
      const checks=node("details");
      node("summary","Check before transferring",checks);
      const analysis=node("div",null,checks);
      button("Analyze this installation",async()=>{
        const summary=await ask("assess");
        analysis.replaceChildren();
        node("h3","Business time zone — "+summary.zone,analysis);
        for(const problem of summary.conflicts || []) node("p",problem,analysis);
        metrics(analysis,summary.counts);
        node("h3","Financial and inventory totals",analysis);
        metrics(analysis,summary.totals);
        node("p","The desktop checks for overlapping orders, payment references, quotes, closed periods and account matches in the first file.",analysis);
      },checks);
      node("h2",desktop?"1. Prepare the desktop":"2. Connect the online shops");
      node("p","Back up both installations first. The website manages online sales. The desktop manages payments, production and accounting. Match business time zones.");
      node("p","Only confirmed card payments arrive paid. Verify other new payments on desktop. Existing payments import once.");
      const request=!desktop && field("Desktop pairing file","file");
      const code=!desktop && field("Code shown on the desktop","text");
      const confirm=field("I have backups and approve the ownership change.","checkbox");
      if(!desktop) node("p","Quick pairing activates immediately. Use it only for a new shop with no records to migrate. For an existing business, continue to staged migration below.");
      button(desktop?"Prepare pairing file":"Pair using file",async()=>{
        if(!confirm.checked) throw new Error("Confirm the ownership change first.");
        await ask("pair",desktop?{confirm:true}:{confirm:true,request:await read(request),code:code.value.trim()});
        await renderExchange_(app,"manual");
        // The web installation now has different permissions. Re-read them
        // before any other admin screen can offer desktop-only actions.
        if(!desktop) location.reload();
      });
      if(!desktop) {
        node("h2","Migrate an existing business");
        node("p","Use the pairing file and code above. Schedule downtime and wait for outstanding card checkouts. Staging pauses web sales and changes until desktop confirms the totals. Only cancel before exporting. For later rollback, restore both backups.");
        node("p","The first file checks both databases. Transfer the remaining pages by file or enable automatic exchange on desktop after importing that file.");
        button("Check order attachments",async()=>{
          let after=0, missing=[];
          do {
            const result=await ask("inspectFiles",{after});
            missing.push(...result.issues);
            after=result.more?result.after:0;
          } while(after);
          message.textContent=missing.length?"Review missing or oversized attachments for "+missing.join(", "):"Order attachments checked.";
        });
        button("Prepare readiness report for desktop",async()=>{
          if(!confirm.checked) throw new Error("Confirm backups and ownership first.");
          const report=await ask("plan",{request:await read(request),code:code.value.trim(),confirm:true});
          save("readiness.oddexchange",report.file);
          message.textContent="Preview this report on desktop with code "+report.code+". No sales were paused. Use the new web code after starting migration.";
        });
        const followUp=field("I will contact customers about open quotes and proofs by email. Existing links will stop working.","checkbox");
        const stock=field("Publish desktop stock availability. Desktop confirms reservations.","checkbox");
        const gifts=field("Accept gift card requests for desktop review on Pay later orders.","checkbox");
        button("Pause web sales and start migration",async()=>{
          if(!confirm.checked || !followUp.checked) throw new Error("Confirm backups, ownership and customer follow-up.");
          await ask("stage",{confirm:true,request:await read(request),code:code.value.trim(),stock:stock.checked,gifts:gifts.checked,followUp:true});
          await renderExchange_(app,"manual");
        });
      }
      return;
    }
    if (state.revoked) { node("p","This device has been revoked. Transfers are blocked."); return; }
    node("p",(desktop?"Desktop":"Web")+" pairing code");
    node("code",state.code).style.userSelect="all";
    if(desktop) {
      node("p","Take this public pairing file to Desktop connection → Manual file exchange on the web. Compare codes directly on the original devices.");
      button("Save desktop pairing file",()=>save("desktop.oddpair",state.request));
      node("h2","Import online orders");
      const input=field("Web package","file");
      const code=!state.pinned && field("Code shown on the web","text");
      const box=document.createElement("div");
      input.onchange=()=>box.replaceChildren();
      button("Preview import",async()=>{
        box.replaceChildren();
        const file=await read(input), data={file,code:code?code.value.trim():""};
        const preview=await ask("preview",data);
        if(preview.duplicate) { node("p","Already imported. Nothing changed.",box); return; }
        show(node("div",null,box),preview.summary);
        if(preview.summary.planning) return;
        const selections=[];
        for(const src of preview.summary.assignments || []) {
          const select=node("select",null,node("label",(src.label||src.name)+" → ",node("p",null,box)));
          node("option","Choose desktop account",select).value="";
          for(const dest of src.choices) node("option",dest.name,select).value=dest.id;
          select.value=src.selected || "";
          selections.push([src.name,select]);
        }
        button("Import and record receipt",async()=>{
          const accounts=Object.fromEntries(selections.map(([name,input])=>[name,Number(input.value)]));
          if(preview.summary.invoiceCorrections?.length) {
            if(!window.confirm("I compared the affected invoices, amounts and shipping addresses with the website. Apply these corrections to the desktop orders?")) return;
            data.reviewInvoice=preview.summary.packageId;
          }
          const result=await ask("import",{...data,accounts,confirm:preview.summary.packageId});
          await renderExchange_(app,"manual");
          showToast(result.duplicate?"Already imported.":"Imported through position "+result.cursor+". Reload before opening the new shops.");
        },box);
      });
      page.appendChild(box);
      if (state.pinned) {
        node("h2","Return receipts and fulfillment");
        const pos=field("Return position shown on the web","number",state.acknowledged);
        button("Save return file",async()=>{
          const r=await ask("return",{after:Number(pos.value)});
          save("return-"+r.through+".oddreturn",r.file);
          message.textContent=r.count+" status updates through "+r.through+(r.more?". More remain.":".");
        });
      }
    } else {
      node("h2","Export for desktop");
      node("p","Enter the position on the desktop receipt. Start at zero for the first file. A download does not confirm import.");
      const after=field("Desktop position","number",state.acknowledged), size=field("Records per file (1–50)","number",25);
      const box=document.createElement("div");
      button("Prepare export",async()=>{
        box.replaceChildren();
        const result=await ask("export",{after:Number(after.value),size:Number(size.value)});
        show(node("div",null,box),result.summary);
        button("Download encrypted file",()=>save("orders-"+result.summary.after+"-"+result.summary.through+".oddexchange",result.file),box);
      });
      page.appendChild(box);
      node("h2","Receive desktop updates");
      node("p","Return position "+state.cursor+" · Desktop confirmed through "+state.acknowledged);
      const input=field("Desktop return file","file");
      button("Apply receipt and status",async()=>{
        await ask("accept",{file:await read(input)});
        await renderExchange_(app,"manual");
      });
    }
  }
}

// Installed once with the on-demand script. Only the live, idle summary reacts, and never while a part of it is open.
if(typeof window!=="undefined") window.addEventListener("odd-sync-checked",()=>{
  const summary=document.querySelector('[data-connection-summary="true"]');
  if(summary && !summary.querySelector("button:disabled,details[open]")) void renderExchange_(summary.parentElement);
});
