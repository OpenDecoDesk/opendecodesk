// Real D1 and R2 with the encrypted archive crossing the approved transport.
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {Miniflare}=require("miniflare");
const {splitSql}=require("./desktop/migrate");
const {seedSession}=require("./testlib/platform-db");
const {setUserPassword}=require("./functions/_lib/adminAuth.js");
const origin="https://test-admin.example.com",setup="test only private installer secret",password="web password at approval";
const cookie="sess_"+"c".repeat(48);
(async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"odd-archive-"));
  let lose=true,loseFinal=true,losePart=true,parts=0,writes=0;
  const mf=new Miniflare({modules:true,compatibilityDate:"2025-09-01",
    modulesRules:[{type:"ESModule",include:["**/*.js","**/*.mjs"]}],
    scriptPath:"recovery-test-worker.js",script:`import web from "./src/worker.js";
      import {metered} from "./perf/lib/hybrid-pilot.mjs";
      import {guidedCall} from "./functions/_lib/hybridApproval.js";
      export default {async fetch(req,env,ctx){
        const desktop=new URL(req.url).hostname==="localhost";
        const cost={read:0,written:0,statements:0};
        const site={...env,DB:desktop?env.LOCAL:metered(env.WEB,cost),EDITION:desktop?"desktop":"web",ROOT_DOMAIN:"example.com",
          ADMIN_SUBDOMAIN:"test-admin",PROXY_ADMIN_PASSPHRASE:env.KEY,SIGNING_SECRET:env.KEY};
        if(desktop && new URL(req.url).pathname==="/test") {
          try { return Response.json(await guidedCall(site,"backup")); }
          catch(e) { return Response.json({error:e.message}); }
        }
        const res=await web.fetch(req,site,ctx);
        const copy=new Response(res.body,res);
        copy.headers.set("x-test-cost",JSON.stringify(cost));
        return copy;
      }}`,
    bindings:{KEY:setup},d1Databases:["WEB","LOCAL"],r2Buckets:["HYBRID_RECOVERY","IMAGES","DESIGNS","RECEIPTS"],
    outboundService:async req=>{
      assert.equal(req.url,origin+"/api/orders");
      const body=await req.text();
      assert.ok(!body.includes(password));
      const result=await mf.dispatchFetch(req.url,{method:"POST",headers:req.headers,body});
      if(JSON.parse(body).fields?.part) {
        const cost=JSON.parse(result.headers.get("x-test-cost"));
        assert.ok(!cost.incomplete);
        writes+=cost.written;
        parts++;
        if(losePart) {
          losePart=false;await result.arrayBuffer();
          return Response.json({status:"error",message:"lost part"},{status:503});
        }
      }
      if(lose && JSON.parse(body).verb==="backup") {
        lose=false;await result.arrayBuffer();
        return Response.json({status:"error",message:"lost reply"},{status:503});
      }
      if(loseFinal && JSON.parse(body).verb==="backup" && (await result.clone().json()).ready) {
        loseFinal=false;await result.arrayBuffer();
        return Response.json({status:"error",message:"lost final answer"},{status:503});
      }
      return result;
    }});
  try {
    const schema=splitSql(fs.readFileSync("schema.sql","utf8"));
    for(const name of ["WEB","LOCAL"]) {
      const DB=await mf.getD1Database(name);
      await DB.batch(schema.map(sql=>DB.prepare(sql)));
      const user=await seedSession(DB,cookie,new Date(Date.now()+3600000).toISOString());
      if(name==="WEB") await setUserPassword({DB,PROXY_ADMIN_PASSPHRASE:setup,SIGNING_SECRET:setup},user,password);
    }
    const db=await mf.getD1Database("WEB");
    await db.prepare("INSERT INTO orgs(orgId,name,subdomain,createdAt,updatedAt) VALUES('shop','Tee','shop','t','t')").run();
    await db.prepare("INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents) VALUES('A','shop','Private customer','','2026-12-01',100,100)").run();
    await db.prepare("INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('A','shop','Tee','shirt',1,100,100)").run();
    await db.prepare("INSERT INTO order_item_files(itemId,fileKey,fileName,fileExt,createdAt) VALUES(1,'order-files/example','art.png','png','t')").run();
    await db.prepare("INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,isTest) VALUES('test','shop','Demo','','2026-12-01',1)").run();
    await db.prepare("INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('test','shop','Demo','shirt',1,100,100)").run();
    await db.prepare("INSERT INTO order_item_files(itemId,fileKey,fileName,fileExt,createdAt) VALUES(2,'missing-demo','art.png','png','t')").run();
    const original=Buffer.alloc(1100000,42);

    await (await mf.getR2Bucket("IMAGES")).put("logo.png",Buffer.from("test logo"));
    await (await mf.getR2Bucket("RECEIPTS")).put("private/one",Buffer.from("shop receipt"));
    async function request(url,op,fields={}) {
      const result=await mf.dispatchFetch(url+"/api/orders",{method:"POST",headers:{
        cookie:"__Host-odd_admin="+cookie,origin:url,"content-type":"application/json"
      },body:JSON.stringify({action:"hybridExchange",op,...fields})});
      const data=await result.json();
      assert.equal(result.status,200,op+" "+data.message);
      return data;
    }
    const start=await request("http://localhost","guideConnect",{url:origin,device:"Test device"});
    const token=new URL(start.url).searchParams.get("oddApproval");
    const {proposal}=await request(origin,"approvalInfo",{token});
    await request(origin,"approvalGrant",{token,scope:proposal.scope,password,code:start.code,confirm:true});
    assert.ok((await request("http://localhost","approvalPoll")).approved);
    const step=async()=> (await mf.dispatchFetch("http://localhost/test")).json();
    assert.match((await step()).error,/lost reply/);
    assert.match((await step()).error,/missing file/);
    await (await mf.getR2Bucket("DESIGNS")).put("order-files/example",original,{customMetadata:{name:"customer art"}});
    const evidence=()=>db.prepare("SELECT value FROM global_settings WHERE key='hybridWebBackup'").first();
    assert.equal(await evidence(),null);
    const images=await mf.getR2Bucket("IMAGES"),designs=await mf.getR2Bucket("DESIGNS");
    await images.put("deleted.png",original);
    await designs.put("order-files/example",Buffer.alloc(original.length,7));
    const archive=await mf.getR2Bucket("HYBRID_RECOVERY");
    const progress=()=>db.prepare("SELECT kind,remote,local,revision FROM exchange_links WHERE kind IN ('guidedApproval','guidedNonce') ORDER BY kind,remote").all();
    let result,deleted=false,replaced=false,checkpoint,readOnly=0;
    for(let i=0;i<60;i++){
      result=await step();
      if(result.error==="lost part") continue;
      if(result.error==="lost final answer") {
        assert.ok(await evidence());
        continue;
      }
      assert.ok(!result.error,result.error);
      assert.ok(!result.encrypted);
      const count=(await archive.list()).objects.length;
      if(count===1) checkpoint=(await progress()).results;
      if(count>1 && !result.ready) {
        assert.deepEqual((await progress()).results,checkpoint,"file reads must leave the website checkpoint and nonce table unchanged");
        readOnly++;
      }
      if(count===2 && !deleted) {
        await images.delete("deleted.png");
        deleted=true;
      }
      if(count===6 && !replaced) {
        await designs.put("order-files/example",original,{customMetadata:{name:"customer art"}});
        replaced=true;
      }
      if(result.ready) break;
      assert.equal(await evidence(),null);
    }
    assert.ok(result.ready && !loseFinal);
    assert.deepEqual(await step(),result);
    assert.equal(result.backup.coverage,"database+files");
    assert.deepEqual(JSON.parse((await evidence()).value),result.backup);
    assert.ok(readOnly>20 && parts>20 && !losePart);
    assert.equal(writes,0);
    console.log("File requests",parts,"D1 rows written",writes);
    const list=(await archive.list()).objects;
    assert.ok(deleted && replaced);
    assert.equal(list.length,8+Math.ceil(original.length/(48*1024)));
    for(const obj of list) {
      const content=await (await archive.get(obj.key)).text();
      assert.doesNotMatch(content,/Private customer|shop receipt|web password|customer art/);
      fs.writeFileSync(path.join(tmp,path.basename(obj.key)),content);
    }
    const {extract}=await import("./scripts/website-recovery.mjs");
    const output=path.join(tmp,"restored");
    assert.throws(()=>extract(tmp,output,"wrong password"));
    assert.ok(!fs.existsSync(output));
    const report=extract(tmp,output,password);
    assert.equal(report.database.source,"desktop");
    assert.equal(report.files.length,3);
    const art=report.files.find(f=>f.binding==="DESIGNS");
    assert.equal(art.customMetadata.name,"customer art");
    assert.deepEqual(fs.readFileSync(path.join(output,art.file)),original);
    const restored=await require("./testlib/d1-shim").createD1();
    restored.execFile(fs.readFileSync(path.join(output,"database.sql"),"utf8"));
    assert.equal(restored.q("SELECT customerName FROM orders")[0].customerName,"Private customer");
    assert.equal(restored.q("SELECT * FROM admin_sessions").length,0);
    assert.equal(restored.q("SELECT * FROM exchange_links WHERE kind LIKE 'guided%'").length,0);
    assert.deepEqual(restored.q("PRAGMA foreign_key_check"),[]);
    assert.deepEqual(restored.q("PRAGMA integrity_check"),[{integrity_check:"ok"}]);
    fs.appendFileSync(path.join(tmp,path.basename(list[2].key)),"x");
    assert.throws(()=>extract(tmp,path.join(tmp,"corrupt"),password),/damaged/);
    assert.ok(!fs.existsSync(path.join(tmp,"corrupt")));
    console.log("Automatic website recovery with isolated D1 and R2: true");
  } finally {await mf.dispose();fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
