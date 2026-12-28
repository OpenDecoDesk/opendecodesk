// Browser harness shared by the isolated UI and end-to-end worker tests.
// The test controls native lifecycle, retry timers and browser tabs.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {JSDOM}=require("jsdom");
const code=["approval","guided","exchange"].map(name=>fs.readFileSync("public/admin-"+name+".js","utf8")).join("\n");
const open=[];
function browser(url,api,native) {
  const dom=new JSDOM("<main></main>",{url});
  open.push(dom);
  const {window}=dom,{document}=window;
  const app=document.querySelector("main"), delays=[],toasts=[],calls=[],pending=[],opened=[];
  window.open=(...args)=>opened.push(args);
  window.confirm=()=>true;
  let reloads=0;
  if(native) window.oddDesktop={hybridWorkspace:native,computerName:async()=>"Counter"};
  const loc={href:url,host:window.location.host,reload:()=>reloads++};
  const render=new Function("window","document","location","history","adminApi_","showToast","setTimeout",
    code+"\nreturn renderExchange_;")(window,document,loc,window.history,async body=>{
      calls.push(body);
      return JSON.parse(JSON.stringify(await api(body)));
    },text=>toasts.push(text),(fn,ms)=>{delays.push(ms); if(ms===3500 || ms===20000 || ms===30000) pending.push(fn); else fn();});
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
  return {app,calls,window,delays,opened,pending,toasts,button,click,input,render:()=>render(app),reloads:()=>reloads};
}
module.exports={browser,closeBrowsers:()=>open.splice(0).forEach(dom=>dom.window.close())};
