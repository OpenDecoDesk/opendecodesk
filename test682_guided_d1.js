// Real worker HTTP seam, including loopback authentication and signed requests
// leaving workerd. A separate desktop database models the stopped-server reset.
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
  const mf=new Miniflare({modules:true,compatibilityDate:"2025-09-01",
    modulesRules:[{type:"ESModule",include:["**/*.js"]}],
    scriptPath:"guided-worker.js",script:`import web from "./src/worker.js";
      export default {fetch(req,env,ctx){
        const desktop=new URL(req.url).hostname==="localhost";
        const DB=desktop ? (req.headers.has("reset")?env.FINAL:env.PRACTICE) : env.WEB;
        return web.fetch(req,{DB,EDITION:desktop?"desktop":"web",ROOT_DOMAIN:"example.com",
          ADMIN_SUBDOMAIN:"test-admin",PROXY_ADMIN_PASSPHRASE:env.KEY,SIGNING_SECRET:env.KEY,
          HYBRID_RECOVERY:desktop?env.RECOVERY:null,DESIGNS:desktop?env.LOCAL:env.WEB_FILES,
          HYBRID_WORKSPACE:desktop?req.headers.get("isolated"):null},ctx);
      }}`,
    bindings:{KEY:setup},d1Databases:["WEB","PRACTICE","FINAL"],r2Buckets:["RECOVERY","WEB_FILES","LOCAL"],
    outboundService:async req=>{
      assert.ok([origin+"/api/orders","https://shop.example.com/api/orders"].includes(req.url));
      assert.ok(!req.headers.get("cookie"));
      return mf.dispatchFetch(req.url,{method:"POST",headers:req.headers,body:await req.text()});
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
    async function request(admin,op,fields={}) {
      const url=admin?origin:"http://localhost";
      const result=await mf.dispatchFetch(url+"/api/orders",{method:"POST",headers:{
        cookie:"__Host-odd_admin="+cookie,origin:url,"content-type":"application/json",
        ...(isolated?{isolated:JSON.stringify({active:true,backup})}:{}),...(reset?{reset:"yes"}:{})
      },body:JSON.stringify({action:"hybridExchange",op,...fields})});
      const data=await result.json();
      assert.equal(result.status,200,op+" "+data.message);
      return data;
    }
    const desktop=(op,args)=>request(false,op,args);
    const bucket=await mf.getR2Bucket("WEB_FILES");
    await bucket.put("test-design",new Uint8Array([1,2,3]));
    const resolved=await desktop("guideResolve",{url:"https://shop.example.com/cart?private=discard"});
    assert.equal(resolved.url,origin);
    const start=await desktop("guideConnect",{url:resolved.url,device:"Test device"});
    const token=new URL(start.url).searchParams.get("oddApproval");
    const {proposal}=await request(true,"approvalInfo",{token});
    await request(true,"approvalGrant",{token,scope:proposal.scope,password,code:start.code,confirm:true});
    assert.ok((await desktop("approvalPoll")).approved);
    async function copy(table,where="1"){
      for(const row of (await p.prepare("SELECT * FROM "+table+" WHERE "+where).all()).results)
        await d.prepare("INSERT OR REPLACE INTO "+table+"("+Object.keys(row)+") VALUES("+Object.keys(row).map(()=>"?")+")").bind(...Object.values(row)).run();
    }
    await copy("exchange_pair");
    await copy("exchange_links","kind='guidedApproval'");
    isolated=true;
    const advance=async(op,fields,phase)=>{
      let {state}=await desktop(op,fields);
      for(let i=0;i<40 && state.phase!==phase;i++) {
        assert.deepEqual(state.conflicts,[]);
        state=(await desktop("guideNext")).state;
      }
      assert.equal(state.phase,phase);
      return state;
    };
    const practice=await advance("guidePractice",{automatic:true},"rehearsed");
    assert.ok(practice.report.ready);
    assert.equal(practice.report.webBackup.coverage,"database+files");
    const archive=await mf.getR2Bucket("RECOVERY");
    assert.ok((await archive.list()).objects.length>=3);
    assert.ok(!(await request(true,"status")).staged);
    await desktop("guideFinish",{confirm:true,followUp:true});
    await copy("exchange_links","kind='guided'");
    await d.prepare("UPDATE exchange_links SET local=json_set(local,'$.phase','ready') WHERE kind='guided'").run();
    reset=true;
    await advance("guideNext",{},"verified");
    assert.ok((await request(true,"status")).staged);
    const done=await desktop("guideNext");
    assert.equal(done.state.phase,"activated");
    assert.equal((await request(true,"status")).staged,false);
    assert.equal((await d.prepare("SELECT COUNT(*) n FROM orders").first()).n,1);
    console.log("Guided browser approval, rehearsal, cutover and activation on D1: true");
  } finally { await mf.dispose(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
