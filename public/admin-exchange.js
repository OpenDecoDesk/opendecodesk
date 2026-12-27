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
  function show(box,s) {
    box.replaceChildren();
    node("h2","Through position "+s.through,box);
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
    if(!state.paired) {
      node("h2",desktop?"1. Prepare the desktop":"2. Connect the online shops");
      node("p","Back up both installations first. Pairing changes who can edit records. There is no automatic undo. Use made-to-order shops with matching business time zones and no shared gift cards. Finish pending proofs and close quotes first. Customer proof and quote links will be disabled.");
      node("p","Stripe is optional. Card checkout needs both the Stripe key and webhook. New Pay later, check, Venmo and Zelle orders arrive unpaid. Verify funds and record payments on desktop. Venmo and Zelle do not confirm payments automatically. Existing manual payments import once. Do not enter them again.");
      const request=!desktop && field("Desktop pairing file","file");
      const code=!desktop && field("Code shown on the desktop","text");
      const confirm=field("I have backups and approve the ownership change.","checkbox");
      button(desktop?"Prepare pairing file":"Enable hybrid exchange",async()=>{
        if(!confirm.checked) throw new Error("Confirm the ownership change first.");
        await ask("pair",desktop?{confirm:true}:{confirm:true,request:await read(request),code:code.value.trim()});
        await renderExchange_(app);
        location.reload();
      });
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
        button("Import and record receipt",async()=>{
          const result=await ask("import",{...data,confirm:preview.summary.packageId});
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
        node("p","While a desktop administrator is signed in, send receipts, status and tracking and import all new pages automatically. Review warnings in receipts. Set minutes to 0 for offline use.");
        node("p","Last successful check — "+(state.lastSync || "Never"));
        const url=field("Web admin address","url",state.remoteUrl);
        const minutes=field("Minutes (0, 5, 15, 30 or 60)","number",state.minutes);
        button("Save schedule",async()=>{
          await ask("connect",{minutes:Number(minutes.value),url:url.value.trim()});
          scheduleHybrid_();
          await renderExchange_(app);
        });
        if(state.minutes) button("Sync now",async()=>{
          const r=await ask("sync");
          if(r.more) scheduleHybrid_(3000);
          await renderExchange_(app);
        });
      }
      for(const r of state.requests) {
        node("p","Order "+r.orderId+" — "+r.message);
        button("Mark reviewed",async()=>{ await ask("review",{id:r.requestId}); await renderExchange_(app); });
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
