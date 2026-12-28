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
async function run() {
  await approvalScreens();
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
