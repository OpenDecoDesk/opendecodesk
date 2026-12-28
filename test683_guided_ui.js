// Run the three real exchange scripts with a browser DOM. Worker, SQLite and
// native rollback behavior are exercised separately; this test controls the
// timing of every reply, including a lost response after the server committed.
const assert=require("node:assert/strict");
const {browser,closeBrowsers}=require("./testlib/connection-browser");
const origin="https://admin.example.com";
const consent={url:origin+"/?oddApproval=public-request#exchange",code:"1234-abcd-9876",device:"Counter",origin,expires:Date.now()+600000};
const proposal={...consent,scope:"all",business:"Example Shop",shops:[{name:"Children <local>",orgId:"one"}]};
const backup={at:new Date().toISOString(),coverage:"database+files",bytes:1024,verified:true};
const totals={orders:5,balanceCents:2345};
const report={backup,webBackup:backup,packages:2,bytes:2048000,estimatedPauseMs:88000,totals,warnings:[],conflicts:[],
  ready:true,links:[{customer:"Taylor",kind:"proof",id:"P-23"}]};
const basic={paired:true,cursor:0,receipts:[],requests:[],health:{}};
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
  await desk.click("Advanced");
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
// Polling is asynchronous so the browser window remains responsive. Advance
// only the pending poll, then allow its requests to resolve.
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function webApproval(recovery) {
  const w=browser(consent.url,async body=>{
    if(body.op==="status") return {side:"web",paired:false};
    if(body.op==="approvalInfo") return {proposal,recovery};
    if(body.op==="approvalGrant") return {approved:true};
    throw Error("Unexpected "+body.op);
  });
  await w.render();
  assert.equal(w.window.location.search,"");
  assert.ok(w.app.textContent.includes(consent.code));
  assert.ok(w.app.textContent.includes("Children <local>"));
  assert.equal(w.app.querySelector("local"),null);
  assert.equal(w.app.querySelectorAll("input").length,1);
  assert.doesNotMatch(w.app.textContent,/Backup size|Backup date|Back up now|file exchange/i);
  await w.click("Approve connection");
  assert.equal(w.calls.at(-1).op,"approvalInfo","a password is required");
  const password=w.input("Current web administrator password");
  password.value="browser-only";
  await w.click("Approve connection");
  assert.equal(password.value,"");
  const grant=w.calls.at(-1);
  assert.deepEqual(grant,{action:"hybridExchange",op:"approvalGrant",token:"public-request",
    password:"browser-only",code:consent.code,scope:"all",confirm:true});
  assert.match(w.app.textContent,/Computer approved/);
}
async function setup(ambiguous) {
  const transitions=[];
  let active=false,paired=false,approval,state={},approved=false,drop=true,waiting=true,done=false;
  const desktop=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"desktop",paired,pinned:done,minutes:done?5:0,remoteUrl:done?origin:""};
    if(body.op==="guideStatus") return {active,approval,state};
    if(body.op==="guideResolve") {
      assert.equal(body.url,"https://shop.example.com");
      return {url:origin};
    }
    if(body.op==="guideConnect") {
      assert.equal(body.device,"Counter"); assert.equal(body.url,origin);
      paired=true;
      approval={...consent};
      return approval;
    }
    if(body.op==="approvalPoll") { approval.approved=approved;return approval; }
    if(body.op==="guidePractice") {
      assert.equal(body.automatic,true);
      assert.ok(!("stock" in body) && !("gifts" in body));
      state={phase:"backup",automatic:true,conflicts:[],warnings:[]};
    } else if(body.op==="guideNext" && state.phase==="backup") {
      if(drop) { drop=false; throw Error("Network timeout"); }
      state.phase="practice";
    } else if(body.op==="guideNext" && state.phase==="practice") {
      if(ambiguous && !body.accounts) Object.assign(state,{conflicts:["Choose a matching account."],assignments:[
        {name:"Bank",choices:[{id:7,name:"Bank"}],selected:7},
        {name:"Till",choices:[{id:4,name:"Cash"},{id:5,name:"Drawer"}]}]});
      else {
        if(ambiguous) assert.deepEqual(body.accounts,{Till:4,Bank:7});
        Object.assign(state,{phase:"rehearsed",report,conflicts:[]});
      }
    } else if(body.op==="guideFinish") {
      assert.ok(body.confirm && body.followUp);
      state.finishApproved=true;
    } else if(body.op==="guideNext" && state.phase==="ready") {
      if(waiting) {waiting=false;state.waitingForCheckout=true;}
      else {state.waitingForCheckout=false;state.phase="transfer";}
    } else if(body.op==="guideNext" && state.phase==="transfer") state.phase="verified";
    else if(body.op==="guideNext" && state.phase==="verified") { state.phase="activating"; throw Error("The activation reply was lost."); }
    else if(body.op==="guideNext" && state.phase==="activating") state.phase="activated";
    else throw Error("Unexpected "+body.op);
    return {state};
  },async op=>{
    transitions.push(op);
    active=["prepare","reset"].includes(op);
    if(op==="reset") {
      assert.ok(state.finishApproved);
      state.phase="ready";
    }
    if(op==="promote") {
      assert.equal(state.phase,"activated");
      done=true;
    }
    return {active};
  });
  const d=desktop;
  await d.render();
  assert.ok(!d.button("Prepare pairing file"));
  assert.equal(d.app.querySelectorAll("input").length,1);
  assert.equal(d.app.querySelectorAll("button").length,2);
  await d.click("Manual file exchange");
  assert.ok(d.button("Prepare pairing file"));
  assert.ok(!d.button("Connect website"));
  await d.click("Back to connection");
  d.input("Website address").value="https://owner:private@shop.example.com";
  await d.click("Connect website");
  assert.doesNotMatch(JSON.stringify(d.calls),/owner:private/);
  assert.equal(d.window.localStorage.length,0);
  d.input("Website address").value="shop.example.com/products?private=secret";
  await d.click("Connect website");
  await tick();
  assert.equal(d.opened[0][0],consent.url);
  assert.equal(d.window.localStorage.getItem("websiteAddress"),origin);
  const link=d.app.querySelector("a");
  assert.equal(link.href,consent.url);
  assert.equal(link.target,"_blank"); assert.match(link.rel,/noopener/);
  assert.ok(d.app.textContent.includes(consent.code));
  assert.ok(!d.button("Check approval"));
  await webApproval(ambiguous?{canMake:false}:{canMake:true,backup});
  approved=true;
  d.pending.shift()();
  await tick();
  assert.doesNotMatch(JSON.stringify(d.calls),/browser-only/);
  assert.deepEqual(transitions,["prepare"]);
  await d.render();
  assert.ok(d.delays.includes(2000));
  if(ambiguous) {
    assert.equal(d.app.querySelectorAll("select").length,1);
    d.app.querySelector("select").value="4";
    await d.click("Continue");
  }
  assert.match(d.app.textContent,/Taylor.*P-23/);
  assert.match(d.app.textContent,/about 2 minutes/);
  assert.ok(!d.calls.some(c=>c.op==="guideFinish"));
  assert.ok(!d.app.querySelector("input"));
  await d.click("Finish connection");
  assert.deepEqual(transitions,["prepare","reset"]);
  const finishing=d.render();
  await tick();
  assert.ok(d.delays.includes(20000));
  d.pending.shift()();
  await finishing;
  assert.equal(d.calls.filter(c=>c.op==="guideFinish").length,1);
  assert.deepEqual(transitions,["prepare","reset","promote"]);
  assert.equal(d.reloads(),3);
  await d.render();
  assert.match(d.app.textContent,/every 5 minutes/);
  assert.ok(d.button("Sync now") && d.button("Sync history"));
  assert.ok(!d.button("Manual file exchange"));
  await d.click("Advanced");
  assert.ok(d.button("Manual file exchange"));
  assert.ok(!d.button("Prepare pairing file"));
}
async function rollback() {
  let active=true,paired=true,state={phase:"transfer",conflicts:["Check order 4."]};
  const d=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"desktop",paired};
    if(body.op==="guideStatus") return {active,state,rollbackPending:!active};
    if(body.op==="guideDiscard") {
      assert.equal(body.confirm,true);
      state={phase:"discarding"};
      return {state};
    }
    if(body.op==="guideCancel") {paired=false;return {cancelled:true};}
    throw Error(body.op);
  },async op=>{ assert.equal(op,"cancel");active=false;return {active:false}; });
  await d.render();
  await d.click("Restore previous setup");
  assert.equal(d.reloads(),1);
  await d.render();
  assert.ok(d.button("Connect website"));
  assert.equal(d.calls.filter(c=>c.op==="guideCancel").length,1);
}
async function idleAndRecovery() {
  let retrying=true,syncs=0;
  const d=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,pinned:true,side:"desktop",minutes:5,remoteUrl:origin,health:{retrying}};
    if(body.op==="guideStatus") return {active:false};
    if(body.op==="sync") {syncs++;retrying=false;return {};}
    throw Error(body.op);
  },async()=>{throw Error("unexpected native action");});
  await d.render();
  assert.match(d.app.textContent,/Reconnecting…/);
  retrying=false;
  const refresh=()=>d.window.dispatchEvent(new d.window.Event("odd-sync-checked"));
  refresh();
  await tick();
  assert.match(d.app.textContent,/Connected/);
  await d.click("Sync now");
  assert.equal(syncs,1);
  assert.match(d.app.textContent,/Connected/);
  await d.click("Connection settings");
  d.app.querySelector("select").value="30";
  refresh();
  await tick();
  assert.equal(d.app.querySelector("select").value,"30");
  const blocked=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"desktop"};
    if(body.op==="guideStatus") return {active:true,state:{phase:"activating",automatic:true,finishApproved:true}};
    if(body.op==="guideNext") throw Error("Network timeout");
    throw Error(body.op);
  },async()=>{throw Error("unexpected native action");});
  await blocked.render();
  assert.deepEqual(blocked.delays.filter(ms=>ms>=1000),[2000,4000,8000]);
  assert.equal(blocked.calls.filter(c=>c.op==="guideNext").length,4);
  assert.ok(blocked.button("Try again"));
  assert.ok(blocked.button("Check for cancellation"));
  assert.ok(!blocked.button("Cancel") && !blocked.button("Restore previous setup"));
  const large=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"desktop"};
    if(body.op==="guideStatus") return {active:true,state:{phase:"backup",automatic:true,backupWarning:{bytes:1024**3,parts:21846}}};
    if(body.op==="guideNext") {assert.ok(body.continueBackup);throw Error("Test stopped");}
    throw Error(body.op);
  },async()=>{throw Error("unexpected native action");});
  await large.render();
  assert.match(large.app.textContent,/1024 MB.*interrupt orders/);
  assert.ok(large.button("Cancel") && !large.calls.some(c=>c.op==="guideNext"));
  await large.click("Continue backup");
  assert.ok(large.calls.at(-1).continueBackup);
  let cancelled=false;
  const waiting=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"desktop"};
    if(body.op==="guideStatus") return {active:true,state:{phase:"ready",automatic:true,
      finishApproved:true,waitingForCheckout:true,checkoutId:"OPEN-123"}};
    if(body.op==="guideDiscard") return {state:{phase:"discarding"}};
    throw Error(body.op);
  },async action=>{assert.equal(action,"cancel");cancelled=true;return {};});
  const rendered=waiting.render();
  await tick();
  assert.match(waiting.app.textContent,/OPEN-123/);
  await waiting.click("Cancel");
  waiting.pending.shift()();
  await rendered;
  assert.ok(cancelled && !waiting.calls.some(c=>c.op==="guideNext"));
  let abandoned=false;
  const pending=browser("http://localhost/#exchange",async body=>{
    if(body.op==="status") return {...basic,side:"desktop"};
    if(body.op==="guideStatus") return {active:false,approval:abandoned?null:{...consent,id:"first"}};
    if(body.op==="approvalPoll") return {approved:false};
    if(body.op==="guideAbandon") {assert.equal(body.id,"first");abandoned=true;return {};}
    throw Error(body.op);
  },async()=>{throw Error("unexpected native action");});
  await pending.render();
  await tick();
  await pending.click("Cancel");
  pending.pending.shift()();
  await tick();
  assert.ok(abandoned && pending.button("Connect website"));
  assert.equal(pending.calls.filter(c=>c.op==="approvalPoll").length,1);
}
async function run() {
  await approvalScreens();
  await setup(false);
  await setup(true);
  await rollback();
  await idleAndRecovery();
  const localWeb=browser(origin+"/#exchange",async body=>{
    if(body.op==="status") return {side:"web",paired:false};
    throw Error("Sign in with your web administrator account.");
  });
  await localWeb.render();
  await localWeb.click("Manual file exchange");
  assert.ok(localWeb.button("Prepare readiness report for desktop"));
  assert.equal(localWeb.calls.filter(c=>c.op==="approvalInfo").length,1);
  const offline=browser("http://localhost/#exchange",async()=>({side:"desktop",paired:false}));
  await offline.render();
  await offline.click("Manual file exchange");
  assert.ok(offline.button("Prepare pairing file"));
  assert.ok(!offline.button("Connect website"));
  console.log("Website connection, approval, automatic preparation, exclusions, account choice, restart and rollback passed.");
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(closeBrowsers);
