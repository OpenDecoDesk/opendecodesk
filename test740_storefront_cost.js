// Run this same driver against another checkout with a path argument.
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const {Miniflare}=require("miniflare");
const root=path.resolve(process.argv[2]||__dirname),load=p=>fs.readFileSync(path.join(root,p),"utf8");
const {splitSql}=require(path.join(root,"desktop/migrate"));
const dbLib=require(path.join(root,"functions/_lib/db.js"));
const strip=s=>s.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g,"").replace(/export (async function|function|const)/g,"$1");
const orders=new Function(["hostConfig","http","catalogValidation","db"].map(n=>strip(load("functions/_lib/"+n+".js"))).join("\n")+`
  const requireAdmin=async()=>null,adminActor=()=>"test",adminUser=()=>null,rateLimited=async()=>({blocked:false}),
    getCatalogData=async()=>({subdomainMap:{north:'north'},orgs:{}});
  return (function(){\n`+strip(load("functions/_lib/capacity.js"))+"\n"+strip(load("functions/api/orders.js"))+"\nreturn onRequestPost; })();")();
const src=load("functions/api/catalog.js");
const box=new Function(src.slice(src.indexOf("const DISCOUNT_BOX_SQL_"),src.indexOf("\n",src.indexOf("function discountBoxSince_")))+
  '\nreturn typeof discountBox_==="function"?discountBox_:(db,shop,now)=>db.prepare(DISCOUNT_BOX_SQL_).bind(shop,discountBoxSince_(now)).first();')();
(async()=>{
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["DB"]});
  try{
    const db=await mf.getD1Database("DB");
    const {metered}=await import("./perf/lib/hybrid-pilot.mjs");
    await db.batch(splitSql(load("schema.sql")).map(q=>db.prepare(q)));
    const run=q=>db.prepare(q).run();
    const seq=n=>"WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM s WHERE i<"+n+") ";
    const measure=async(name,f,limit)=>{
      const cost={read:0,written:0,statements:0};
      const result=await f(metered(db,cost));
      console.log(name,cost);
      assert.ok(!cost.incomplete);
      if(!process.argv[2] && limit) assert.ok(cost.read<limit,name);
      return result;
    };
    await run("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt,ready,showShipEstimate) VALUES('north','north','Shop','t','t',1,1)");
    await run(seq(59)+"INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) SELECT 's'||i,'s'||i,'Shop','t','t' FROM s");
    await run("INSERT INTO blanks(name,createdAt,updatedAt) VALUES('Blank','t','t')");
    await run("INSERT INTO blank_sizes(blankId,size,quantity) VALUES(1,'M',100)");
    await run(seq(200)+"INSERT INTO products(orgId,productId,name,type,createdAt,updatedAt,visible,pricingMode,flatPriceCents,decorationType,runMinutes) SELECT orgId,'p'||i,'Shirt','shirt','t','t',1,'flat',100,'screenprint',1 FROM s CROSS JOIN orgs");
    await run("INSERT INTO product_blank_links(orgId,productId,blankId,productSize,blankSize) SELECT orgId,productId,1,'M','M' FROM products");
    const stock=await measure("Stock check, 60 shops sharing 12,000 links",d=>dbLib.getBlankReadyByOrg(d,"north"),5000);
    assert.equal(Object.keys(stock).length,200);
    await run(seq(5000)+"INSERT INTO discount_codes(code,kind,amountCents,maxUses,createdAt) SELECT 'D'||i,'amount',100,1,'t' FROM s");
    await run("INSERT INTO discount_code_uses(codeId,orderId,usedAt) SELECT id,'u'||id,'t' FROM discount_codes");
    for(const state of ["cold","warm"])assert.ok(!await measure("Spent codes "+state,d=>box(d,"north",new Date()),state==="warm"?15:null));
    await measure("Release a claim",d=>d.prepare("UPDATE discount_code_uses SET releasedAt='t' WHERE id=1").run());
    assert.ok(await box(db,"north",new Date()));
    await run("INSERT INTO global_settings(key,value) VALUES('features','{\"scheduling\":true}')");
    await run(`INSERT INTO capacity_resources(kind,name,weekJson,createdAt) VALUES('person','Pat','{"mon":480,"tue":480,"wed":480,"thu":480,"fri":480}','t')`);
    await run(seq(1000)+"INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,paid) SELECT 'o'||i,'north','Example','','2026-01-01',1 FROM s");
    await run("INSERT INTO order_items(orderId,orgId,productId,name,type,qty,size) SELECT orderId,orgId,'p1','Shirt','shirt',1,'M' FROM orders");
    for(const qty of [1,2]){
      const result=await measure("Cart quantity "+qty,d=>orders({env:{DB:d,SIGNING_SECRET:"s",TIMEZONE:"UTC"},waitUntil:()=>{},
        request:{url:require('./testlib/hosts').shopOrigin('north')+'/api/orders',json:async()=>({action:"estimateShipDate",items:[{productId:"p2",qty,size:"M"}]}),headers:{get:()=>null}}}),qty===2?8000:null);
      const data=await result.json(); assert.ok(data.ok, JSON.stringify(data));
    }
    await run("UPDATE orders SET paid=0");
    await run(seq(19000)+"INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) SELECT 'z'||i,'north','Buyer','',datetime('2025-01-01','+'||i||' minutes') FROM s");
    await run("INSERT INTO order_items(orderId,orgId,productId,name,type,qty,size) SELECT orderId,orgId,'p1','Shirt','shirt',1,'M' FROM orders WHERE orderId LIKE 'z%'");
    const board=await measure("Board with 20,000 unpaid",d=>dbLib.getBoardOrders(d,{money:true}),400000);
    assert.ok(board.more && board.orders.length===1500);
    await measure("Mark paid",d=>d.prepare("UPDATE orders SET paid=1 WHERE orderId='z1'").run());
  }finally{await mf.dispose()}
})().catch(e=>{console.error(e);process.exitCode=1});
