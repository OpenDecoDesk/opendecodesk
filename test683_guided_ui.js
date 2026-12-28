// Run the three real exchange scripts with a browser DOM. Worker, SQLite and
// native rollback behavior are exercised separately; this test controls the
// timing of every reply, including a lost response after the server committed.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {JSDOM}=require("jsdom");
const code=["approval","guided","exchange"].map(name=>fs.readFileSync("public/admin-"+name+".js","utf8")).join("\n");
const origin="https://admin.example.com";
const consent={url:origin+"/?oddApproval=public-request#exchange",code:"1234-abcd-9876",device:"Counter",origin,expires:Date.now()+600000};
const proposal={...consent,scope:"all",business:"Example Shop",shops:[{name:"Children <local>",orgId:"one"}]};
const backup={at:new Date().toISOString(),coverage:"database+files",bytes:1024,verified:true};
const totals={orders:5,balanceCents:2345};
const report={backup,webBackup:backup,packages:2,bytes:2048000,estimatedPauseMs:88000,totals,warnings:[],conflicts:[],
  ready:true,links:[{customer:"Taylor",kind:"proof",id:"P-23"}]};
const basic={paired:true,cursor:0,receipts:[],requests:[],health:{}};
const open=[];
function browser(url,api,native) {
  const dom=new JSDOM("<main></main>",{url});
  open.push(dom);
  const {window}=dom,{document}=window;
  const app=document.querySelector("main"), delays=[],toasts=[],calls=[];
  let reloads=0;
  if(native) window.oddDesktop={hybridWorkspace:native};
  const loc={href:url,host:window.location.host,reload:()=>reloads++};
  const render=new Function("window","document","location","history","adminApi_","showToast","setTimeout",
    code+"\nreturn renderExchange_;")(window,document,loc,window.history,async body=>{
      calls.push(body);
      return api(body);
    },text=>toasts.push(text),(fn,ms)=>{delays.push(ms);fn();});
  const button=label=>[...app.querySelectorAll("button")].find(b=>b.textContent===label);
  const click=async label=>{
    const b=button(label);
    assert.ok(b,"Missing button "+label+" on "+app.textContent.slice(0,350));
    assert.ok(!b.disabled);
    await b.onclick();
  };
  function input(label) {
    const field=[...app.querySelectorAll("label")].find(l=>l.textContent.includes(label))?.querySelector("input");
    assert.ok(field,"Missing input "+label);
    return field;
  }
  return {app,calls,window,delays,toasts,button,click,input,render:()=>render(app),reloads:()=>reloads};
}
async function approvalScreens() {
  const r=browser(origin+"/?oddReplace=public-key#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"web"};
    if(body.op==="approvalReplaceInfo") return {proposal};
    if(body.op==="approvalReplaceGrant") return {replaced:true};
    throw Error(body.op);
  });
  await r.render();
  assert.equal(r.window.location.search,"");
  assert.ok(r.app.textContent.includes(consent.code));
  r.input("codes match").checked=true;
  r.input("Current web administrator").value="browser-only";
  await r.click("Replace computer and retire old pairing");
  assert.equal(r.calls.at(-1).op,"approvalReplaceGrant");
  assert.match(r.app.textContent,/Old pairing retired/);
  let pending,complete=false;
  const desk=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"desktop",pinned:true,health:complete?{}:{restoredAt:"today"}};
    if(body.op==="approvalReplaceStatus") return pending || {};
    if(body.op==="approvalReplaceStart") { pending={...consent,url:origin+"/?oddReplace=public-key#exchange"};return pending; }
    if(body.op==="approvalReplacePoll") { complete=true;return {replaced:true}; }
    throw Error(body.op);
  });
  await desk.render();
  await desk.click("Request replacement");
  assert.ok(!pending);
  desk.input("I checked restored").checked=true;
  desk.input("Replacement computer").value="Counter";
  desk.input("Web admin address").value=origin;
  await desk.click("Request replacement");
  assert.equal(desk.app.querySelector("a").href,pending.url);
  await desk.click("Check replacement approval");
  assert.ok(complete && !desk.button("Request replacement"));
  let renewed=false;
  const paused=browser(origin+"/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"web",guided:true,staged:true};
    if(body.op==="approvalInfo") return {id:"approval",device:"Counter",resumable:!renewed,active:renewed,redeemed:true,expires:1};
    if(body.op==="approvalResume") { renewed=true;return {approved:true}; }
    throw Error(body.op);
  });
  await paused.render();
  await paused.click("Resume permission for 48 hours");
  assert.ok(!renewed);
  paused.input("I checked the last").checked=true;
  paused.input("Web administrator password").value="browser-only";
  await paused.click("Resume permission for 48 hours");
  assert.ok(renewed && !paused.button("Resume permission for 48 hours"));
  assert.ok(paused.button("Revoke desktop authorization"));
}
// The website fills in its own backup, or makes one, instead of asking for its date and size.
async function siteBackups() {
  const at=new Date(Date.now()-3600000).toISOString(), newer=new Date().toISOString();
  let recovery={backup:{at,bytes:1395895},canMake:true,problem:null}, steps=[], linkGone=false;
  const open=async()=>{
    const r=browser(consent.url,async body=>{
      if(body.op==="status") return {side:"web",paired:false};
      if(body.op==="approvalInfo") {
        assert.equal(body.token,"public-request");
        if(linkGone && r.calls.filter(c=>c.op==="approvalInfo").length>1) { proposal.expires=0; throw Error("This approval expired."); }
        return {proposal,recovery};
      }
      if(body.op==="approvalBackup") {
        assert.equal(body.confirm,true);
        const next=steps.shift();
        if(next instanceof Error) throw next;
        const {after,...run}=next;
        after?.();
        return {run};
      }
      if(body.op==="approvalGrant") return {approved:true};
      throw Error("Unexpected "+body.op);
    });
    await r.render();
    return r;
  };
  const approve=async r=>{
    r.input("codes match").checked=true;
    r.input("Current web administrator password").value="browser-only";
    await r.click("Approve this desktop once");
    return r.calls.at(-1);
  };
  let r=await open();
  assert.match(r.app.textContent,/1\.3 MB/);
  assert.match(r.app.textContent,/hasn't been test-restored/);
  assert.doesNotMatch(r.app.textContent,/Backup size/);
  let grant=await approve(r);
  assert.equal(grant.op,"approvalGrant"); assert.equal(grant.siteBackup,at); assert.ok(!("backup" in grant));
  assert.match(r.app.textContent,/Desktop approved/);
  // Details can still be typed, and the site's own chosen again.
  r=await open();
  await r.click("Enter a backup yourself");
  assert.equal((await approve(r)).op,"approvalInfo","nothing typed: not sent");
  await r.click("Use this site's backup instead");
  assert.equal((await approve(r)).siteBackup,at);
  // None yet: made from here, through a dropped reply and a step another page is on.
  recovery={backup:null,canMake:true,problem:null};
  r=await open();
  assert.match(r.app.textContent,/no backup from the last 24 hours/);
  assert.equal((await approve(r)).op,"approvalInfo");
  assert.match(r.app.textContent,/Back up the web database first/);
  steps=[{id:"b1",running:true},Error("network"),{id:"b1",running:true,busy:true},{id:"b1",running:true},
    {id:"b1",running:false,after:()=>{recovery={backup:{at:newer,bytes:2048},canMake:true,problem:null};}}];
  await r.click("Back up now");
  assert.deepEqual(r.calls.filter(c=>c.op==="approvalBackup").map(c=>c.id),[undefined,"b1","b1","b1","b1"]);
  assert.match(r.app.textContent,/2 KB/);
  assert.equal((await approve(r)).siteBackup,newer);
  // A failure is shown, and the page can try again. A failed new backup leaves the one it had.
  recovery={backup:{at,bytes:1395895},canMake:true,problem:null};
  r=await open();
  steps=[{id:"b2",running:true},{id:"b2",running:false,error:"R2 is off."}];
  await r.click("Make a new backup");
  assert.match(r.app.textContent,/R2 is off/);
  assert.equal((await approve(r)).siteBackup,at);
  // The backup is made but can't be confirmed at first: checking again doesn't make another.
  recovery={backup:null,canMake:true,problem:null};
  r=await open();
  steps=[{id:"b4",running:false,after:()=>{recovery={backup:null,canMake:true,problem:"Couldn't check."};}}];
  await r.click("Back up now");
  assert.match(r.app.textContent,/Couldn't check\./);
  recovery={backup:{at:newer,bytes:2048},canMake:true,problem:null};
  await r.click("Check again");
  assert.equal(r.calls.filter(c=>c.op==="approvalBackup").length,1);
  assert.equal((await approve(r)).siteBackup,newer);
  recovery={backup:{at,bytes:1395895},canMake:true,problem:null};
  // The ten-minute link ran out during a long backup.
  r=await open();
  steps=[{id:"b3",running:false}]; linkGone=true;
  await r.click("Make a new backup");
  assert.match(r.app.textContent,/link expired.*finished backup will be filled in/);
  proposal.expires=consent.expires; linkGone=false;
  // Without Cloudflare the details are typed, and the page says how to have them filled in.
  recovery={backup:null,canMake:false,problem:null};
  r=await open();
  assert.match(r.app.textContent,/connect Cloudflare/);
  assert.ok(r.input("Backup size") && !r.button("Back up now") && !r.button("Use this site's backup instead"));
}
async function run() {
  await approvalScreens();
  await siteBackups();
  const transitions=[];
  let active=false,paired=false,approval,state={},webApproved=false,drop=true;
  const desktop=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"desktop",paired};
    if(body.op==="guideStatus") return {active,approval,state,review:state.reviewPages && !state.reviewed?
      {page:1,issues:[{area:"quotes",ref:"Q9",dependency:"customer"},{area:"orders",ref:"P1",changes:[{field:"tracking",web:"posted",desktop:null}]}]}:undefined};
    if(body.op==="guideConnect") { paired=true;approval={...consent}; return {}; }
    if(body.op==="approvalPoll") { approval.approved=webApproved; return approval; }
    if(body.op==="guidePractice") {
      state={phase:"practice",cursor:1,bytes:1200,packages:1,stock:body.stock,gifts:body.gifts,conflicts:[],warnings:[],accounts:{}};
    } else if(body.op==="guideNext" && state.phase==="practice") {
      if(drop) { drop=false;throw Error("Network timeout"); }
      if(!body.accounts) Object.assign(state,{conflicts:["Choose a matching account."],assignments:[{name:"Till",choices:[{id:4,name:"Cash"}]}]});
      else Object.assign(state,{phase:"rehearsed",reviewPages:1,totalDifferences:[{field:"pieces",web:4,desktop:5}],accounts:body.accounts,report,conflicts:[]});
    } else if(body.op==="guideReview") {
      assert.ok(body.confirm && body.page===1);
      Object.assign(state,{reviewed:1,confirmedTotals:true});
    } else if(body.op==="guideCutover") state.phase="transfer";
    else if(body.op==="guideNext" && state.phase==="transfer") Object.assign(state,{phase:"verified",totals});
    else if(body.op==="guideActivate") { state.phase="activating"; throw Error("The activation receipt was lost. Reload."); }
    else if(body.op==="guideNext" && state.phase==="activating") state.phase="activated";
    else if(body.op==="guideDiscard") state.phase="discarding";
    else throw Error("Unexpected "+body.op);
    return {state};
  },async op=>{
    transitions.push(op);
    active=["prepare","reset"].includes(op);
    if(op==="reset") state.phase="ready";
    if(op==="cancel") state={};
    return {active};
  });
  const web=browser(consent.url,async body=>{
    if(body.op==="status") return {side:"web",paired:false};
    if(body.op==="approvalInfo") return {proposal};
    if(body.op==="approvalGrant") { webApproved=true;return {approved:true}; }
    throw Error("Unexpected "+body.op);
  });
  const d=desktop,w=web;
  await d.render();
  assert.ok(d.button("Prepare pairing file"),"Offline pairing still available");
  d.input("Web admin address").value=origin;
  d.input("Computer name").value="Counter";
  await d.click("Connect to website");
  assert.ok(d.button("Save desktop pairing file"));
  const link=d.app.querySelector("a");
  assert.equal(link.href,consent.url);
  assert.equal(link.target,"_blank"); assert.match(link.rel,/noopener/);
  assert.ok(d.app.textContent.includes(consent.code));
  await d.click("Check approval");
  assert.match(d.app.textContent,/still pending/);
  await w.render();
  assert.equal(w.window.location.search,"");
  assert.ok(w.app.textContent.includes(consent.code));
  assert.ok(w.app.textContent.includes("Children <local>"));
  assert.equal(w.app.querySelector("local"),null);
  await w.click("Approve this desktop once");
  assert.equal(webApproved,false);
  w.input("codes match").checked=true;
  w.input("Backup date").value="2026-05-04T11:25";
  w.input("Backup size").value="1024";
  w.input("Includes pictures").checked=true;
  w.input("verified the web backup").checked=true;
  const password=w.input("Current web administrator password");
  password.value="browser-only";
  await w.click("Approve this desktop once");
  assert.equal(password.value,"");
  const grant=w.calls.at(-1);
  assert.equal(grant.code,consent.code);assert.equal(grant.scope,"all");
  assert.equal(grant.backup.coverage,"database+files");
  assert.equal(grant.backup.bytes,1024);
  assert.match(w.app.textContent,/Desktop approved/);
  await d.click("Check approval");
  assert.doesNotMatch(JSON.stringify(d.calls),/browser-only/);
  await d.click("Send rollback receipt and cancel");
  assert.match(d.app.textContent,/Confirm the original/);
  await d.click("Back up and open practice workspace");
  await d.render();
  await d.click("Discard migration workspace");
  assert.match(d.app.textContent,/Confirm discarding/);
  d.input("Discard this isolated").checked=true;
  await d.click("Discard migration workspace");
  await d.render();
  await d.click("Back up and open practice workspace");
  await d.render();
  d.input("Share finished").checked=true;
  await d.click("Run practice import");
  assert.ok(d.delays.includes(2000),"A transient reply is retried with backoff");
  assert.match(d.app.textContent,/Choose a matching/);
  d.app.querySelector("select").value="4";
  await d.click("Resume from last receipt");
  assert.match(d.app.textContent,/Till → desktop account #4/);
  assert.match(d.app.textContent,/Taylor.*P-23/);
  assert.match(d.app.textContent,/estimated pause 2 min/);
  assert.match(d.app.textContent,/Stock sharing on/);
  assert.ok(!d.button("Pause web sales and transfer"));
  assert.ok(!d.button("Discard practice records and prepare transfer"));
  assert.match(d.app.textContent,/linked customer was missing/);
  assert.match(d.app.textContent,/tracking — website posted · practice none/);
  assert.match(d.app.textContent,/pieces — website 4 · practice 5/);
  await d.click("Confirm practice differences");
  assert.ok(!d.calls.some(c=>c.op==="guideReview"));
  d.input("I reviewed these practice differences").checked=true;
  await d.click("Confirm practice differences");
  await d.click("Discard practice records and prepare transfer");
  await d.render();
  await d.click("Pause web sales and transfer");
  assert.match(d.app.textContent,/Confirm the pause/);
  assert.ok(!d.calls.some(c=>c.op==="guideCutover"));
  d.input("I reviewed the accounts").checked=true;
  await d.click("Pause web sales and transfer");
  assert.match(d.app.textContent,/Transfer verified/);
  assert.match(d.app.textContent,/\$23\.45/);
  await d.click("Activate and reopen sales");
  assert.ok(!d.calls.some(c=>c.op==="guideActivate"));
  d.input("I checked the final totals").checked=true;
  await d.click("Activate and reopen sales");
  assert.match(d.app.textContent,/receipt was lost/);
  await d.render();
  assert.ok(!d.button("Discard migration workspace"));
  await d.click("Verify activation");
  assert.equal(d.calls.filter(c=>c.op==="guideActivate").length,1);
  assert.ok(!d.button("Discard migration workspace"));
  await d.click("Finish migration");
  assert.deepEqual(transitions,["prepare","cancel","prepare","reset","promote"]);
  assert.equal(d.reloads(),5);
  const offline=browser("http://localhost/#exchange",async()=>({side:"desktop",paired:false}));
  await offline.render();
  assert.ok(offline.button("Prepare pairing file"));
  assert.ok(!offline.button("Connect to website"));
  console.log("Browser approval, offline exchange, native practice and rollback, confirmations and lost activation reply passed.");
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>open.forEach(dom=>dom.window.close()));
