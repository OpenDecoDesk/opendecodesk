// Loaded on demand, in the same admin workspace in both editions.
async function renderExchange_(app) {
  const page = document.createElement("section");
  page.style.cssText = "max-width:760px;margin:24px auto;padding:16px;line-height:1.55;overflow-wrap:anywhere";
  app.replaceChildren(page);
  const ask = (op, fields={}) => adminApi_({action:"hybridExchange",op,...fields});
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
  const title=node("h1","Hybrid exchange");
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
    b.onclick=async()=>{
      message.textContent="";
      error.hidden=true;
      error.textContent="";
      b.disabled=true;
      try { await fn(); } catch(e) { showError(b,e); }
      finally { b.disabled=false; }
    };
  }
  function compareRecords(op) {
    const report=node("div");
    report.setAttribute("aria-live","polite");
    let position=null;
    button("Compare records without making changes",async()=>{
      if(!position) report.replaceChildren();
      const {issues,next}=await ask(op,{position});
      for(const item of issues){
        const detail=item.missing ? "Missing on "+item.missing :
          item.changes.map(c=>c.field+" (web "+(c.web??"blank")+", desktop "+(c.desktop??"blank")+")").join(", ");
        node("p",item.area+" · "+item.ref+" — "+detail,report);
      }
      if(!issues.length) node("p","No differences on this page.",report);
      position=next;
      node("p",next?"Choose Compare again to continue with "+next.area+".":"Comparison complete. A match does not restore missing checkpoints.",report);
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
  function show(box,s) {
    box.replaceChildren();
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
    title.textContent+=" · "+(desktop?"Desktop":"Web");
    status.textContent=state.paired ? "Hybrid enabled. "+(desktop?"Last imported position "+state.cursor+".":"All online shops are included.") : "Standalone installation";
    node("p","The web owns storefronts, online order details and card transactions. Desktop owns local sales, production, inventory and the books. Optional returns share paid status for desktop collections, production status and tracking with the web.");
    if(state.deferred?.length) {
      node("h2","Stripe deliveries awaiting confirmation");
      node("p","After reopening, compare refunds and payouts in Stripe with the desktop ledger. Resend missing events from Stripe. Each event disappears here after processing. Up to 50 are shown.");
      for(const event of state.deferred) node("p",[event.type,event.ref,event.eventId].filter(Boolean).join(" · "));
    }
    if(typeof renderHybridApproval_==="function")
      await renderHybridApproval_({node,button,ask,page,app,state});
    if(desktop && typeof renderHybridGuide_==="function" &&
        await renderHybridGuide_({node,button,field,ask,page,app,state,status,metrics,compareRecords})) return;
    if(state.paired && typeof renderHybridHealth_==="function") await renderHybridHealth_(state,node,button,ask,app);
    if(desktop && state.remoteUrl && !state.revoked && (state.health?.restoredAt || state.historyWarning)) {
      node("p","Review linked orders, payment totals and transfers against the website. Keep independent backups to check for records missing on both sides.");
      compareRecords("compare");
    }
    if(state.guided) {
      status.textContent="Web orders and edits are paused. Resume or cancel on the approved desktop. Target reopening "+new Date(state.expectedReopen).toLocaleString()+".";
      return;
    }
    if(state.migrating) {
      status.textContent="Migration in progress through position "+state.cursor+". Keep both installations idle until the final totals match.";
    }
    if(state.staged) {
      status.textContent="Migration paused web sales and edits. Transfer every file in order, then apply the verified desktop return to resume.";
      node("p","If interrupted, resume at the last desktop position. After export, recovery requires restoring both backups together.");
      if(!state.exported) button("Cancel before export",async()=>{
        await ask("cancelStage",{confirm:true});
        await renderExchange_(app);
      });
    }
    if(!state.paired) {
      node("h2","Check migration readiness");
      const analysis=node("div");
      button("Analyze this installation",async()=>{
        const summary=await ask("assess");
        analysis.replaceChildren();
        node("h3","Business time zone — "+summary.zone,analysis);
        for(const problem of summary.conflicts || []) node("p",problem,analysis);
        metrics(analysis,summary.counts);
        node("h3","Financial and inventory totals",analysis);
        metrics(analysis,summary.totals);
        node("p","The desktop checks for overlapping orders, payment references, quotes, closed periods and account matches in the first file.",analysis);
      });
      node("h2",desktop?"1. Prepare the desktop":"2. Connect the online shops");
      node("p","Back up both installations first. Pairing changes who can edit records. There is no automatic undo. Match business time zones. Use staged migration for existing orders, gift cards, stock, quotes or design approvals. Customer proof and quote links will be disabled.");
      node("p","Stripe is optional. Card checkout needs both the Stripe key and webhook. New Pay later, check, Venmo and Zelle orders arrive unpaid. Verify funds and record payments on desktop. Venmo and Zelle do not confirm payments automatically. Existing manual payments import once. Do not enter them again.");
      const request=!desktop && field("Desktop pairing file","file");
      const code=!desktop && field("Code shown on the desktop","text");
      const confirm=field("I have backups and approve the ownership change.","checkbox");
      if(!desktop) node("p","Quick pairing activates immediately. Use it only for a new shop with no records to migrate. For an existing business, continue to staged migration below.");
      button(desktop?"Prepare pairing file":"Enable hybrid exchange",async()=>{
        if(!confirm.checked) throw new Error("Confirm the ownership change first.");
        await ask("pair",desktop?{confirm:true}:{confirm:true,request:await read(request),code:code.value.trim()});
        await renderExchange_(app);
        location.reload();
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
          await renderExchange_(app);
        });
      }
      return;
    }
    if (state.revoked) { node("p","This device has been revoked. Transfers are blocked."); return; }
    node("p",(desktop?"Desktop":"Web")+" pairing code");
    node("code",state.code).style.userSelect="all";
    if(desktop) {
      node("p","Take this public pairing file to Settings → Hybrid exchange on the web. Compare codes directly on the original devices.");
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
        show(box,preview.summary);
        if(preview.summary.planning) return;
        const selections=[];
        for(const src of preview.summary.assignments || []) {
          const select=node("select",null,node("label",src.name+" → ",node("p",null,box)));
          node("option","Choose desktop account",select).value="";
          for(const dest of src.choices) node("option",dest.name,select).value=dest.id;
          select.value=src.selected || "";
          selections.push([src.name,select]);
        }
        button("Import and record receipt",async()=>{
          const accounts=Object.fromEntries(selections.map(([name,input])=>[name,Number(input.value)]));
          const result=await ask("import",{...data,accounts,confirm:preview.summary.packageId});
          await renderExchange_(app);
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
        node("h2","Automatic exchange");
        node("p","Checks run while the desktop app is open, even when minimized. Quitting stops checks. Choose 0 to pause.");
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
        const url=field("Web admin address","url",state.remoteUrl);
        const minutes=field("Minutes (0, 5, 15, 30 or 60)","number",state.minutes);
        button("Save schedule",async()=>{
          await ask("connect",{minutes:Number(minutes.value),url:url.value.trim()});
          scheduleHybrid_();
          await renderExchange_(app);
        });
        if(state.minutes) button("Sync now",async()=>{
          let r;
          try { r=await ask("sync"); }
          catch(e) {
            if(e.code!=="exchange_history") throw e;
            await renderExchange_(app);
            return;
          }
          if(r.more) scheduleHybrid_(3000);
          await renderExchange_(app);
        });
      }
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
      node("h2","Latest receipts");
      for(const receipt of state.receipts) {
        const detail=node("details");
        node("summary",receipt.importedAt+" · "+receipt.actor+" · position "+receipt.throughSeq,detail);
        show(detail,JSON.parse(receipt.summary));
      }
    } else {
      node("h2","Export for desktop");
      node("p","Enter the position on the desktop receipt. Start at zero for the first file. A download does not confirm import.");
      const after=field("Desktop position","number",state.acknowledged), size=field("Records per file (1–50)","number",25);
      const box=document.createElement("div");
      button("Prepare export",async()=>{
        box.replaceChildren();
        const result=await ask("export",{after:Number(after.value),size:Number(size.value)});
        show(box,result.summary);
        button("Download encrypted file",()=>save("orders-"+result.summary.after+"-"+result.summary.through+".oddexchange",result.file),box);
      });
      page.appendChild(box);
      node("h2","Receive desktop updates");
      node("p","Return position "+state.cursor+" · Desktop confirmed through "+state.acknowledged);
      const input=field("Desktop return file","file");
      button("Apply receipt and status",async()=>{
        await ask("accept",{file:await read(input)});
        await renderExchange_(app);
      });
      if(state.staged) return;
      node("h2","Request a change");
      node("p","This sends a note for desktop review. It never changes a sale or initiates a refund.");
      const order=field("Order ID","text"), note=field("Request","text");
      button("Send with next exchange",async()=>{
        await ask("request",{orderId:order.value.trim(),message:note.value});
        note.value=""; message.textContent="Queued for desktop review.";
      });
      const revoke=field("Permanently block this desktop and future exports","checkbox");
      button("Revoke device",async()=>{
        if(!revoke.checked) throw new Error("Confirm revocation first.");
        await ask("revoke",{confirm:true});
        await renderExchange_(app);
      });
    }
  } catch(e) { status.textContent="Could not load hybrid exchange."; showError(status,e); }
}
