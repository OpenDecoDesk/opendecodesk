// Run the three primary actions through real browser scripts and Worker
// routes. Native restarts are modeled by swapping isolated D1 databases.
// No records or credentials leave the disposable workerd instance.
const {browser,closeBrowsers}=require("./testlib/connection-browser");
const assert=require("node:assert/strict");
const {Miniflare}=require("miniflare");
const {readFileSync}=require("node:fs");
const {splitSql}=require("./desktop/migrate");
const {seedSession}=require("./testlib/platform-db");
const {setUserPassword}=require("./functions/_lib/adminAuth.js");
const origin="https://test-admin.example.com";
const cookie="sess_"+"d".repeat(48), password="example for migration only";
const setup="this is an isolated test instance";
(async()=>{
  let isolated=false, reset=false;
  const costs=[];
  function record(response) {
    const stats=response.headers.get("x-test-cost");
    if(stats) costs.push(JSON.parse(stats));
    return response;
  }
  function total(){
    assert.ok(costs.length && costs.every(c=>!c.incomplete));
    const usage=costs.reduce((sum,c)=>({read:sum.read+c.read,written:sum.written+c.written}),{read:0,written:0});
    costs.length=0;
    return usage;
  }
  const mf=new Miniflare({modules:true,compatibilityDate:"2025-09-01",
    modulesRules:[{type:"ESModule",include:["**/*.js","**/*.mjs"]}],
    scriptPath:"connection-flow-worker.js",script:`import web from "./src/worker.js";
      import {metered} from "./perf/lib/hybrid-pilot.mjs";
      export default {async fetch(req,env,ctx){
        const desktop=new URL(req.url).hostname==="localhost";
        const DB=desktop ? (req.headers.has("reset")?env.FINAL:env.PRACTICE) : env.WEB;
        const cost={read:0,written:0,statements:0};
        const response=await web.fetch(req,{DB:desktop?DB:metered(DB,cost),EDITION:desktop?"desktop":"web",ROOT_DOMAIN:"example.com",
          ADMIN_SUBDOMAIN:"test-admin",PROXY_ADMIN_PASSPHRASE:env.KEY,SIGNING_SECRET:env.KEY,
          HYBRID_RECOVERY:desktop?env.RECOVERY:null,DESIGNS:desktop?env.LOCAL:env.WEB_FILES,
          HYBRID_WORKSPACE:desktop?req.headers.get("isolated"):null},ctx);
        if(desktop) return response;
        const copy=new Response(response.body,response);
        copy.headers.set("x-test-cost",JSON.stringify(cost));
        return copy;
      }}`,
    bindings:{KEY:setup},d1Databases:["WEB","PRACTICE","FINAL"],r2Buckets:["RECOVERY","WEB_FILES","LOCAL"],
    outboundService:async req=>{
      assert.ok([origin+"/api/orders","https://shop.example.com/api/orders"].includes(req.url));
      assert.ok(!req.headers.get("cookie"));
      return record(await mf.dispatchFetch(req.url,{method:"POST",headers:req.headers,body:await req.text()}));
    }});
  try {
    const backup={verified:true,at:new Date(Date.now()-10000).toISOString(),bytes:5500,coverage:"database+files"};
    const schema=splitSql(readFileSync("schema.sql","utf8"));
    async function init(name){
      const DB=await mf.getD1Database(name);
      await DB.batch(schema.map(sql=>DB.prepare(sql)));
      const user=await seedSession(DB,cookie,new Date(Date.now()+3600000).toISOString());
      if(name==="WEB") await setUserPassword({DB,PROXY_ADMIN_PASSPHRASE:setup,SIGNING_SECRET:setup},user,password);
      return DB;
    }
    const w=await init("WEB"), p=await init("PRACTICE"), d=await init("FINAL");
    await w.prepare("INSERT INTO orgs(orgId,name,subdomain,createdAt,updatedAt) VALUES('shop','Tee','shop','t','t')").run();
    await w.prepare("INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents) VALUES('A','shop','Buyer','','2026-12-01',100,100)").run();
    await w.prepare("INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('A','shop','Tee','shirt',1,100,100)").run();
    const volume=Number(process.env.ODD_GUIDED_ORDERS||1);
    const card=process.env.ODD_GUIDED_CARD==="1";
    if(volume>1) {
      assert.ok(Number.isSafeInteger(volume));
      const series="WITH RECURSIVE s(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM s WHERE n<"+volume+") ";
      await w.batch([
        series+"INSERT INTO customers(id,name,createdAt,updatedAt) SELECT n,'Buyer'||n,'t','t' FROM s WHERE n=1 OR "+Number(card),
        "UPDATE orders SET customerId=1,paid=1",
        series+"INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,customerId,paid) SELECT 'A'||n,'shop','Buyer','','2026-12-01',100,100,"+(card?"n":"1")+",1 FROM s WHERE n>1",
        "INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) SELECT orderId,'shop','Tee','shirt',1,100,100 FROM orders WHERE orderId<>'A'",
        "INSERT INTO order_payments(orderId,amountCents,method,receivedAt,externalRef,accountId) SELECT orderId,100,"+(card?"'card',placedAt,'pi_'||orderId,NULL":"'cash',placedAt,'',4")+" FROM orders",
        ...(card?["INSERT INTO checkout_sessions SELECT orderId,'cs_'||orderId,100,'2026-01-01','2026-01-02' FROM orders"]:[])
      ].map(sql=>w.prepare(sql)));
    }
    async function request(admin,op,fields={}) {
      const url=admin?origin:"http://localhost";
      const result=await mf.dispatchFetch(url+"/api/orders",{method:"POST",headers:{
        cookie:"__Host-odd_admin="+cookie,origin:url,"content-type":"application/json",
        ...(isolated?{isolated:JSON.stringify({active:true,backup})}:{}),...(reset?{reset:"yes"}:{})
      },body:JSON.stringify({action:"hybridExchange",op,...fields})});
      if(admin) record(result);
      const data=await result.json();
      assert.equal(result.status,200,op+" "+data.message);
      return data;
    }
    const bucket=await mf.getR2Bucket("WEB_FILES");
    await bucket.put("test-design",new Uint8Array([1,2,3]));
    async function copy(table,where="1"){
      for(const row of (await p.prepare("SELECT * FROM "+table+" WHERE "+where).all()).results)
        await d.prepare("INSERT OR REPLACE INTO "+table+"("+Object.keys(row)+") VALUES("+Object.keys(row).map(()=>"?")+")").bind(...Object.values(row)).run();
    }
    const desk=browser("http://localhost/#exchange",body=>request(false,body.op,body),async action=>{
      if(action==="prepare"){
        await copy("exchange_pair");
        await copy("exchange_links","kind='guidedApproval'");
        isolated=true;
      } else if(action==="reset"){
        await copy("exchange_links","kind='guided'");
        await d.prepare("UPDATE exchange_links SET local=json_set(local,'$.phase','ready') WHERE kind='guided'").run();
        reset=true;
      } else if(action==="promote") isolated=false;
      else throw Error("unexpected "+action);
      return {active:isolated};
    });
    await desk.render();
    desk.input("Website address").value="shop.example.com";
    await desk.click("Connect website");
    assert.ok(desk.opened.length,desk.app.textContent);
    const web=browser(desk.opened[0][0],body=>request(true,body.op,body));
    await web.render();
    web.input("Current web administrator password").value=password;
    await web.click("Approve connection");
    assert.match(web.app.textContent,/Computer approved/);
    // Wait for the approval poll and simulated reload, including slow CI hosts.
    for(let i=0;i<750 && !desk.reloads();i++){
      if(desk.pending.length) desk.pending.shift()();
      await new Promise(r=>setTimeout(r,20));
    }
    assert.ok(isolated,desk.app.textContent);
    await desk.render();
    assert.ok(desk.button("Finish connection"),desk.app.textContent);
    await desk.click("Finish connection");
    assert.ok(reset,desk.app.textContent);
    await desk.render();
    assert.ok(!isolated,desk.app.textContent);
    await desk.render();
    assert.ok(desk.button("Sync now"),desk.app.textContent);
    assert.equal((await request(true,"status")).staged,false);
    assert.equal((await d.prepare("SELECT COUNT(*) n FROM orders").first()).n,volume);
    assert.equal(desk.reloads(),3);
    assert.deepEqual(desk.calls.filter(c=>c.op==="guideFinish").map(c=>c.confirm),[true]);
    assert.equal(desk.calls.some(c=>JSON.stringify(c).includes(password)),false);
    const archive=await mf.getR2Bucket("RECOVERY");
    assert.ok((await archive.list()).objects.length>=3);
    const connected=await request(false,"status");
    assert.equal(connected.remoteUrl,origin);
    assert.equal(connected.minutes,5);
    const onboarding=total();
    await request(false,"sync");
    const idle=total();
    assert.ok(idle.read>0 && idle.read<500,"Idle sync should use a bounded read");
    await w.prepare("INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents) VALUES('B','shop','Buyer','','2026-12-02',100,100)").run();
    await w.prepare("INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('B','shop','Tee','shirt',1,100,100)").run();
    await request(false,"sync");
    const sale=total();
    assert.equal((await d.prepare("SELECT COUNT(*) n FROM orders").first()).n,volume+1);
    await request(false,"sync");
    assert.equal((await d.prepare("SELECT COUNT(*) n FROM orders").first()).n,volume+1);
    console.log("Local web D1 costs",JSON.stringify({onboarding,idle,sale}));
    console.log("3-button onboarding via DOM and worker with D1 and R2 passed");
  } finally { closeBrowsers(); await mf.dispose(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
