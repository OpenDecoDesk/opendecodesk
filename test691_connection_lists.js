// The lists on Settings → Website connection that can get long. The card they are in is what scrolls, so every list, and
// every part that opens, is in that one card, in the order it is read. (How it looks: e2e/specs/gap-connection-readable.)
const assert=require("node:assert/strict");
const {browser,closeBrowsers}=require("./testlib/connection-browser");
const origin="https://admin.example.com";
const many=Array.from({length:40},(_,i)=>"Line "+(i+1));
const desk={side:"desktop",paired:true,pinned:true,remoteUrl:origin,cursor:12,receipts:[],requests:[],health:{}};
const page=(state,answers={},url="http://localhost/#exchange",native)=>browser(url,async body=>{
  if(body.op==="status") return state;
  const answer=answers[body.op];
  if(answer===undefined) throw Error("Not answered in this test: "+body.op);
  return typeof answer==="function"?answer(body):answer;
},native);
const card=r=>{
  const c=r.app.firstElementChild;
  assert.equal(r.app.children.length,1);
  assert.equal(c.tagName,"SECTION");
  assert.equal(c.className,"conn-card");
  assert.equal(c.getAttribute("aria-labelledby"),c.querySelector("h1").id);
  assert.equal(c.tabIndex,0,"the keyboard can scroll it");
  assert.equal(c.querySelectorAll("[tabindex='0']").length,0,"nothing in it scrolls by itself");
  return c;
};
const opens=(r,text)=>[...card(r).querySelectorAll("details")].find(d=>d.querySelector("summary").textContent===text);
const lines=b=>[...b.querySelectorAll("p")].map(p=>p.textContent);

async function comparison() {
  const pages=[
    {issues:[{area:"Orders",ref:"A-1",missing:"desktop"},{area:"Orders",ref:"A-2",changes:[{field:"total",web:5,desktop:null},{field:"status",desktop:"paid"}]}],next:{area:"payments"}},
    {issues:[{area:"Payments",ref:"P-1",missing:"web"}],next:null},
    {issues:[],next:null}];
  const r=page(desk,{compare:()=>pages.shift(),approvalReplaceStatus:{}});
  await r.render();
  await r.click("Advanced");
  const name="Compare records without making changes";
  const outcome=r.button(name).previousElementSibling.querySelector("[role=status]"), list=outcome.parentElement;
  assert.ok(card(r).contains(list));
  assert.equal(outcome.textContent,"");
  const shown=[];
  outcome.scrollIntoView=how=>shown.push(how.block);

  await r.click(name);
  assert.deepEqual(lines(list),["2 differences on this page. Choose Compare again to continue with payments.",
    "Orders · A-1 — Missing on desktop","Orders · A-2 — total (web 5, desktop blank), status (web blank, desktop paid)"]);
  assert.deepEqual(r.calls.at(-1),{action:"hybridExchange",op:"compare",position:null});

  await r.click(name);
  assert.equal(r.calls.at(-1).position.area,"payments");
  assert.deepEqual(lines(list).slice(2),["1 difference on this page. Comparison complete. A match does not restore missing checkpoints.",
    "Payments · P-1 — Missing on web"],"the next page goes under the first, what came of it over its lines");
  assert.equal(list.children.length,4);

  await r.click(name);
  assert.equal(r.calls.at(-1).position,null);
  assert.deepEqual(lines(list),["No differences on this page. Comparison complete. A match does not restore missing checkpoints."],"a new comparison starts over");
  assert.deepEqual(shown,["start","start","nearest"],"what came of it is brought into view each time");
}

async function connected() {
  const deferred=[{type:"refund",ref:"re_1",eventId:"evt_1"},{type:"payout",ref:"po_1"}];
  const web=page({...desk,side:"web",deferred},{approvalInfo:{}},origin+"/#exchange");
  await web.render();
  const events=opens(web,"Stripe events to verify (2)");
  assert.deepEqual(lines(events).slice(1),["refund · re_1 · evt_1","payout · po_1"]);

  const summary={through:12,shops:1,products:2,orders:3,payments:4,files:5,totals:{sales:1000},warnings:many};
  const r=page({...desk,receipts:[{importedAt:"today",actor:"Pat",throughSeq:12,summary:JSON.stringify(summary)}]});
  await r.render();
  assert.notEqual(r.window.document.activeElement,card(r),"opening the page leaves the focus alone");
  await r.click("Sync history");
  assert.equal(r.window.document.activeElement,card(r),"on to its next screen: the keyboard scrolls the card");
  const receipt=opens(r,"today · Pat · position 12");
  assert.deepEqual(lines(receipt).slice(-40),many);
}

// A sync that ran by itself shows its news on the first screen, but doesn't close what is being read.
async function synced() {
  const r=page({...desk,deferred:[{type:"refund",ref:"re_1"}]});
  await r.render();
  const first=card(r), field=r.window.document.body.appendChild(r.window.document.createElement("input"));
  opens(r,"Stripe events to verify (1)").open=true;
  r.window.dispatchEvent(new r.window.Event("odd-sync-checked"));
  assert.equal(card(r),first);
  opens(r,"Stripe events to verify (1)").open=false;
  field.focus();
  r.window.dispatchEvent(new r.window.Event("odd-sync-checked"));
  assert.notEqual(card(r),first);
  assert.equal(r.window.document.activeElement,field,"the focus stays where it is being used");
}

async function problems() {
  const guide=state=>({active:true,state:{automatic:true,...state}});
  const native=async()=>({});
  let asked=0;
  const before=page(desk,{guideStatus:guide({phase:"ready",report:{ready:false,conflicts:many}}),guideReport:()=>{ asked++;return {}; }},undefined,native);
  await before.render();
  assert.match(before.app.textContent,/Before connecting/);
  assert.deepEqual(lines(card(before)).filter(t=>/^Line/.test(t)),many);
  await before.click("Try again");
  assert.equal(asked,1);

  const choose=page(desk,{guideStatus:guide({phase:"practice",conflicts:many,assignments:[{name:"Cash",choices:[{id:1,name:"Till"}]}]})},undefined,native);
  await choose.render();
  assert.deepEqual(lines(card(choose)).filter(t=>/^Line/.test(t)),many);
  assert.ok(choose.app.querySelector("select") && choose.button("Continue"),"the choice and its button are there too");
}

(async()=>{
  try { await comparison(); await connected(); await synced(); await problems(); }
  finally { closeBrowsers(); }
  console.log("connection lists: ok");
})().catch(e=>{ console.error(e); process.exitCode=1; });
