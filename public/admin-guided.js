// Desktop-only. All signed pages stay between the two servers.
async function renderHybridGuide_({node,button,field,ask,page,app,state,status,metrics,compareRecords}) {
  const native=window.oddDesktop?.hybridWorkspace;
  if(!native) return false;
  const info=state.paired ? await ask("guideStatus") : {};
  if(state.pinned && !info.active) return false;
  const {active,approval:a,state:s={}}=info;
  const refresh=()=>renderExchange_(app);
  const change=async action=>{
    const result=await native(action);
    if(result?.error) throw new Error(result.error);
    window.hybridIsolated_=!!result?.active;
    location.reload();
  };
  const requireChecked=(box,message)=>{
    if(!box.checked) throw new Error(message);
  };
  node("h2","Move online shops to this desktop");
  status.textContent=active?"Isolated migration workspace. Regular work is paused on this computer.":"Guided setup";
  if(!active) {
    if(a?.expired && a.redeemed) {
      node("p","The migration approval expired. On the web, review the pause and renew the same computer’s permission. Then refresh to resume or send the rollback receipt.");
      button("Check renewed approval",refresh);
    }
    if(!a?.approved && !a?.url) {
      node("p","Use the web admin address to transfer directly. You’ll approve this computer in your browser. You can also exchange files offline below.");
      const url=field("Web admin address","url","https://");
      const device=field("Computer name","text","Shop desktop");
      const restart=a?.redeemed && field("I verified that the previous web installation has reopened and no rollback is pending.","checkbox");
      button("Connect to website",async()=>{
        if(restart) requireChecked(restart,"Check the previous migration before replacing its approval.");
        await ask("guideConnect",{url:url.value.trim(),device:device.value.trim(),restart:!!restart});
        await refresh();
      });
      return false;
    }
    node("p",a.device+" · "+a.origin);
    if(!a.approved) {
      node("p","Compare this code with the one in your browser before approving.");
      node("strong",a.code);
      node("p","Expires "+new Date(a.expires).toLocaleString());
      const link=node("a","Open web approval",node("p"));
      link.href=a.url;
      link.target="_blank";
      link.rel="noopener noreferrer";
      button("Check approval",async()=>{
        if(!(await ask("approvalPoll")).approved) throw new Error("Approval is still pending. Check the web admin page.");
        await refresh();
      });
      return false;
    }
    node("p","Approved. Finish other desktop work before continuing. We’ll verify a separate recovery copy in the backups folder and practice on a disposable copy. Web sales continue.");
    button("Back up and open practice workspace",()=>change("prepare"));
    const cancel=field("I am back on the original desktop and want to cancel the approved migration.","checkbox");
    button("Send rollback receipt and cancel",async()=>{
      requireChecked(cancel,"Confirm the original desktop has been restored.");
      await ask("guideCancel",{confirm:true});
      await refresh();
    });
    return true;
  }
  button("Refresh migration status",refresh);
  const progress=node("p");
  progress.setAttribute("role","status");
  function describe(r) {
    progress.textContent=(r.phase==="practice"?"Practice import":"Transfer")+" · "+r.packages+" batches · position "+r.cursor+" · "+(r.bytes/1048576).toFixed(2)+" MiB";
  }
  const run=async(op,params={})=>{
    let retries=0;
    while(page.isConnected) {
      let r;
      try { r=(await ask(op,params)).state; }
      catch(e) {
        if(retries>=3 || !/temporar|rate limit|too many requests|network|timeout|interrupted/i.test(e.message)) throw e;
        await new Promise(resolve=>setTimeout(resolve,2000*2**retries++));
        continue;
      }
      describe(r);
      if(r.phase==="checking" || (r.phase==="practice" && r.position)) progress.textContent="Comparing "+(r.position?.area||"orders")+" with the website…";
      if(!["practice","transfer","starting","checking"].includes(r.phase) || r.conflicts?.length) break;
      retries=0;
      op="guideNext";
      params={};
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    if(page.isConnected) await refresh();
  };
  if(!s.phase) {
    node("p","Sales stay open during practice. Check the source accounts and any customer links that need follow-up. Quitting pauses the transfer.");
    const stock=field("Share finished stock availability with online shops","checkbox");
    const gifts=field("Allow online gift card requests for desktop review","checkbox");
    const recovery=field("How will you restore artwork and other files if the web backup covers only the database?","text");
    button("Run practice import",()=>run("guidePractice",{stock:stock.checked,gifts:gifts.checked,recoveryPlan:recovery.value}));
  } else if(["practice","transfer","starting","checking"].includes(s.phase)) {
    describe(s);
    for(const issue of s.conflicts||[]) node("p",issue);
    const mapping=[];
    for(const a of s.assignments||[]) {
      const select=node("select",null,node("label",a.name+" → ",node("p")));
      node("option","Choose account",select).value="";
      for(const account of a.choices) node("option",account.name,select).value=account.id;
      select.value=a.selected || "";
      mapping.push([a.name,select]);
    }
    button("Resume from last receipt",()=>run("guideNext",mapping.length?{accounts:Object.fromEntries(mapping.map(([k,el])=>[k,Number(el.value)]))}:{}));
  } else if(["ready","rehearsed"].includes(s.phase)) {
    const r=s.report;
    node("h3","Practice results");
    node("p",r.packages+" batches · "+(r.bytes/1048576).toFixed(2)+" MiB · estimated pause "+Math.ceil(r.estimatedPauseMs/60000)+" min. Allow extra time for new sales and retries.");
    node("p","Practice time is an estimate. Hosted CPU, database reads and writes depend on your Cloudflare plan and normal traffic. Check a hosted pilot before pausing sales. No plan change is automatic.");
    node("p","Stock sharing "+(s.stock?"on":"off")+" · gift card requests "+(s.gifts?"on":"off"));
    for(const dest of s.destinations||[]) node("p",dest.source+" → "+dest.name);
    if(!s.destinations?.length) for(const [name,number] of Object.entries(s.accounts)) node("p",name+" → desktop account #"+number);
    for(const [label,b] of [["Desktop",r.backup],["Web",r.webBackup]]) node("p",label+" backup · "+(b?new Date(b.at).toLocaleString()+" · "+b.coverage+" · "+b.bytes+" bytes":"unverified"));
    for(const item of r.links) node("p","Follow up directly with "+item.customer+" about "+item.kind+" "+item.id+". The old link will stop working.");
    for(const warning of [...r.warnings,...r.conflicts,...s.warnings]) node("p",warning);
    metrics(page,r.totals);
    if(s.phase==="rehearsed") {
      const recovery=field("Recovery plan for web files","text",s.recoveryPlan);
      button("Recheck readiness",async()=>{await ask("guideReport",{recoveryPlan:recovery.value});await refresh();});
      if(info.review || (s.totalDifferences?.length && !s.confirmedTotals)) {
        const review=info.review;
        node("h3","Review practice differences"+(review?" · page "+review.page+" of "+s.reviewPages:""));
        node("p","Sales are still open. These differences may reflect new activity or a problem with the copy. Investigate unexpected changes before continuing. The paused transfer must match exactly.");
        const value=v=>v==null?"none":String(v);
        const show=c=>node("p",c.field+" — website "+value(c.web)+" · practice "+value(c.desktop));
        for(const difference of s.totalDifferences||[]) show(difference);
        for(const issue of review?.issues||[]) {
          node("strong",issue.area+" "+issue.ref);
          if(issue.dependency) node("p","Skipped during practice because the linked "+issue.dependency+" was missing from the copy. The paused transfer requires both records.");
          else if(issue.missing) node("p",issue.missing==="desktop"?"Only on the website":"Only in the practice copy");
          else issue.changes.forEach(show);
        }
        const confirm=field("I reviewed these practice differences and understand the transfer will check again.","checkbox");
        button("Confirm practice differences",async()=>{
          requireChecked(confirm,"Check the box after reviewing this page.");
          await ask("guideReview",{confirm:true,page:review?.page||0});
          await refresh();
        });
      } else if(r.ready) button("Discard practice records and prepare transfer",()=>change("reset"));
    } else {
      node("p","Target reopening is two hours after starting. Sales stay closed until totals match and activation succeeds. Keep both installations on the same builds.");
      const ok=field("I reviewed the accounts, backups and affected links and approve pausing web orders and edits.","checkbox");
      button("Pause web sales and transfer",()=>{
        requireChecked(ok,"Confirm the pause and follow-up plan.");
        return run("guideCutover",{confirm:true,followUp:true});
      });
    }
  } else if(s.phase==="verified") {
    node("h3","Transfer verified");
    metrics(page,s.totals);
    for(const warning of s.warnings) node("p",warning);
    const ok=field("I checked the final totals and approve reopening sales. Desktop will own production, inventory and the books.","checkbox");
    button("Activate and reopen sales",()=>{
      requireChecked(ok,"Review the totals and confirm activation.");
      return run("guideActivate",{confirm:true});
    });
  } else if(s.phase==="activating") {
    node("p","Activation was requested. Retry the receipt to confirm the website accepted it before using this copy.");
    button("Verify activation",()=>run("guideNext"));
    button("Check for emergency cancellation",async()=>{
      await ask("guideVerifyCancel");
      await refresh();
    });
  } else if(s.phase==="activated") {
    node("p","The website accepted the receipt. Make this copy your working desktop to start five-minute synchronization.");
    button("Finish migration",()=>change("promote"));
  }
  if(["transfer","checking","verified"].includes(s.phase)) {
    node("p","Compare by record if totals differ. Partial transfers will show missing records.");
    compareRecords("guideCompare");
  }
  if(!["activating","activated"].includes(s.phase)) {
    const discard=field("Discard this isolated copy and return to the original desktop.","checkbox");
    button("Discard migration workspace",async()=>{
      requireChecked(discard,"Confirm discarding the isolated copy.");
      await ask("guideDiscard",{confirm:true});
      await change("cancel");
    });
    node("p",["practice","rehearsed","ready"].includes(s.phase)?
      "Sales are still open. To repeat practice, return to the original desktop and create a fresh practice copy using the same approval.":
      "After returning to the original desktop, send the rollback receipt to reopen the website.");
  }
  return true;
}
