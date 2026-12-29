// The lists on Settings → Website connection that can get long: each is in a box of its own that scrolls, and the
// buttons and the words that say what came of it are outside the box. (How it looks: e2e/specs/gap-connection-readable.)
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
const box=(r,label)=>{
  const found=[...r.app.querySelectorAll(".conn-scroll")].filter(b=>b.getAttribute("aria-label")===label);
  assert.equal(found.length,1,"one box for "+label+" on "+r.app.textContent.slice(0,300));
  assert.equal(found[0].getAttribute("role"),"region");
  assert.equal(found[0].tabIndex,0,label+" can be scrolled with the keyboard");
  assert.ok(!found[0].querySelector("button,input,select"),label+" hides no control");
  return found[0];
};
const lines=b=>[...b.querySelectorAll("p")].map(p=>p.textContent);

async function comparison() {
  const pages=[
    {issues:[{area:"Orders",ref:"A-1",missing:"desktop"},{area:"Orders",ref:"A-2",changes:[{field:"total",web:5,desktop:null},{field:"status",desktop:"paid"}]}],next:{area:"payments"}},
    {issues:[{area:"Payments",ref:"P-1",missing:"web"}],next:null},
    {issues:[],next:null}];
  const r=page(desk,{compare:()=>pages.shift(),approvalReplaceStatus:{}});
  await r.render();
  await r.click("Advanced");
  const list=box(r,"Comparison"), outcome=list.nextElementSibling, name="Compare records without making changes";
  assert.equal(outcome.getAttribute("role"),"status");
  assert.equal(outcome.textContent,"");
  let shown=0;
  outcome.scrollIntoView=how=>{ assert.equal(how.block,"nearest"); shown++; };
  // jsdom lays nothing out: each line is 40 high, and the box starts 100 down the page.
  Object.defineProperty(r.window.HTMLElement.prototype,"offsetTop",{configurable:true,get(){ return this===list?100:100+40*[...list.children].indexOf(this); }});

  await r.click(name);
  assert.deepEqual(lines(list),["Orders · A-1 — Missing on desktop","Orders · A-2 — total (web 5, desktop blank), status (web blank, desktop paid)"]);
  assert.equal(outcome.textContent,"2 differences on this page. Choose Compare again to continue with payments.");
  assert.equal(list.scrollTop,0);
  assert.deepEqual(r.calls.at(-1),{action:"hybridExchange",op:"compare",position:null});

  await r.click(name);
  assert.equal(r.calls.at(-1).position.area,"payments");
  assert.equal(list.children.length,3,"the next page is added to the list");
  assert.equal(list.scrollTop,80,"and the box moves to its first line");
  assert.equal(outcome.textContent,"1 difference on this page. Comparison complete. A match does not restore missing checkpoints.");

  await r.click(name);
  assert.equal(r.calls.at(-1).position,null);
  assert.equal(list.children.length,0,"a new comparison starts with an empty list");
  assert.equal(outcome.textContent,"No differences on this page. Comparison complete. A match does not restore missing checkpoints.");
  assert.equal(shown,3,"what came of it is brought into view each time");
}

async function connected() {
  const deferred=[{type:"refund",ref:"re_1",eventId:"evt_1"},{type:"payout",ref:"po_1"}];
  const web=page({...desk,side:"web",deferred},{approvalInfo:{}},origin+"/#exchange");
  await web.render();
  const events=box(web,"Stripe events to verify");
  assert.equal(events.parentElement.tagName,"DETAILS");
  assert.equal(events.parentElement.querySelector("summary").textContent,"Stripe events to verify (2)");
  assert.deepEqual(lines(events).slice(1),["refund · re_1 · evt_1","payout · po_1"]);

  const summary={through:12,shops:1,products:2,orders:3,payments:4,files:5,totals:{sales:1000},warnings:many};
  const r=page({...desk,receipts:[{importedAt:"today",actor:"Pat",throughSeq:12,summary:JSON.stringify(summary)}]});
  await r.render();
  await r.click("Sync history");
  const receipt=box(r,"Import through position 12");
  assert.equal(receipt.parentElement.querySelector("summary").textContent,"today · Pat · position 12");
  assert.deepEqual(lines(receipt).slice(-40),many);
}

async function problems() {
  const guide=state=>({active:true,state:{automatic:true,...state}});
  const native=async()=>({});
  let asked=0;
  const before=page(desk,{guideStatus:guide({phase:"ready",report:{ready:false,conflicts:many}}),guideReport:()=>{ asked++;return {}; }},undefined,native);
  await before.render();
  assert.match(before.app.textContent,/Before connecting/);
  assert.deepEqual(lines(box(before,"Before connecting")),many);
  await before.click("Try again");
  assert.equal(asked,1);

  const choose=page(desk,{guideStatus:guide({phase:"practice",conflicts:many,assignments:[{name:"Cash",choices:[{id:1,name:"Till"}]}]})},undefined,native);
  await choose.render();
  assert.deepEqual(lines(box(choose,"Your attention is needed")),many);
  assert.ok(choose.app.querySelector("select") && choose.button("Continue"),"the choice and its button stand under the box");
}

(async()=>{
  try { await comparison(); await connected(); await problems(); }
  finally { closeBrowsers(); }
  console.log("connection lists: ok");
})().catch(e=>{ console.error(e); process.exitCode=1; });
