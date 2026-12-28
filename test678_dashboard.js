const assert=require("node:assert/strict");
const fs=require("node:fs");
const { JSDOM }=require("jsdom");
const source=fs.readFileSync("public/admin.js","utf8");
const hooks=source.slice(source.indexOf("function scheduleHybrid_"),source.indexOf("// What their role may do"));
const dom=new JSDOM("<body><main></main></body>",{url:"http://localhost/#exchange"});
const {document}=dom.window;
const app=document.querySelector("main");
let checks=0,backups=0,calls=[],daily=false;
dom.window.oddDesktop={checkHybrid:()=>checks++,backupStatus:async()=>({lastBackupAt:"2026-05-05T12:00:00Z",daily:daily?{lastAt:null,failed:true}:null}),backUp:()=>backups++,
  dailyBackup:async enabled=>{daily=enabled;return {ok:true};}};
const render=new Function("window","document","renderExchange_",hooks+";return renderHybridHealth_")(dom.window,document,()=>{});
function node(tag,text,parent=app) {
  const el=document.createElement(tag);
  el.textContent=text;
  parent.appendChild(el);
  return el;
}
const buttons={};
function button(label,fn,box){buttons[label]=fn;node("button",label,box);}
const ask=(op,args)=>calls.push({op,...args});
(async()=>{
  const state={paired:true,pinned:true,side:"desktop",remoteUrl:"https://admin.example.org",minutes:5,health:{restoredAt:"2026-05-05T10:00:00Z",unresolved:3}};
  await render(state,node,button,ask,app);
  assert.match(app.textContent,/Unresolved requests — 3/);
  assert.match(app.textContent,/different volume/);
  await buttons["Set up daily backups…"]();
  assert(daily);
  await buttons["Back up now…"]();
  assert.equal(backups,1);
  await assert.rejects(buttons["Complete restore review"](),/Confirm/);
  app.querySelector("input").checked=true;
  await buttons["Complete restore review"]();
  assert.equal(calls[0].restoredAt,state.health.restoredAt);
  await buttons["Pause sync"]();
  assert.equal(calls[1].minutes,0);
  await render({...state,minutes:0},node,button,ask,app);
  assert.match(app.textContent,/Daily backup failed/);
  await buttons["Stop daily backups…"]();
  assert(!daily);
  await buttons["Resume sync every 5 minutes"]();
  assert.equal(calls[2].minutes,5);assert.equal(checks,3);
  app.replaceChildren();
  await render({paired:true,side:"web",health:{warning:"No recorded contact for 24 hours"}},node,button,ask,app);
  assert.match(app.querySelector("[role=alert]").textContent,/24 hours/);
  assert.match(app.textContent,/once an hour/);
  assert.equal(app.querySelector("button"),null);
  console.log("Dashboard review, schedule and contact checks passed.");
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>dom.window.close());
