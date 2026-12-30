const {JSDOM}=require("jsdom");
const assert=require("node:assert/strict");
const source=require("node:fs").readFileSync("public/admin.js","utf8");
const ui=source.slice(source.indexOf("function rcDepositForm_"),source.indexOf("async function rcCreateModal_"));
const doc=new JSDOM('<main></main>').window.document;
const el=doc.querySelector('main');
const payment=(id,method)=>({id,method,orderId:"x"+id,amount:12,remaining:12,receivedAt:"2026-01-01",accountName:"Till"});
let calls=0;
const api=async body=>{
  if(++calls===1)return {payments:[payment(4,"cash"),payment(3,"card")],more:{card:{id:3,receivedAt:"2026-01-01"}}};
  assert.equal(body.before.id,3);
  if(calls===2)throw Error('Interrupted');
  return {payments:[payment(2,"card")]};
};
const form=new Function("document","mnApi_","adminDate_","adminMoney_","escapeHtml",ui+";return rcDepositForm_")(doc,api,String,String,String);
const tick=()=>new Promise(r=>setImmediate(r));
(async()=>{
  const view=form(el,{cats:[],line:{amount:10},accountId:4,onChange:()=>{}});
  await tick();
  el.querySelector('[data-pid="4"]').click();
  el.querySelector('[data-cov="4"]').value="7.30";
  el.querySelector("#vmPage button").click();await tick();
  assert.match(el.querySelector("#vmPage").textContent,/Retry/);
  el.querySelector("#vmPage button").click();await tick();
  assert.ok(el.querySelector('[data-pid="2"]'));
  assert.deepEqual(view.collect().allocations,[{paymentId:4,amount:7.3}]);
  assert.equal(el.querySelector("#vmPage").textContent,"");
  console.log("Deposit retry preserves the selected payment and partial amount.");
})().catch(e=>{console.error(e);process.exitCode=1});
