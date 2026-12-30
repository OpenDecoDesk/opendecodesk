const assert=require("node:assert/strict");
const fs=require("node:fs");
const {Miniflare}=require("miniflare");
const {splitSql}=require("./desktop/migrate");
const orders=require("./functions/_lib/db.js");
const {onRequestGet,onRequestPost}=require("./functions/api/verify.js");
(async()=>{
  const {metered}=await import("./perf/lib/hybrid-pilot.mjs");
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["WEB"]});
  try {
    const DB=await mf.getD1Database("WEB");
    await DB.batch(splitSql(fs.readFileSync("schema.sql","utf8")).map(s=>DB.prepare(s)));
    for(const id of ["shop","other"]) await DB.prepare("INSERT INTO orgs(orgId,name,subdomain,createdAt,updatedAt) VALUES(?,?,?,'t','t')").bind(id,id,id).run();
    await DB.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1006)
      INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod,completedAt,voidedAt,isTest)
      SELECT 'O'||n,CASE WHEN n=6 THEN 'other' ELSE 'shop' END,'Buyer','',
      CASE WHEN n=1 THEN '2026-03-01T00:00:00Z' ELSE '2026-01-01T00:00:00Z' END,1000,1000,'Card',
      CASE WHEN n>6 THEN '2026-01-02' END,CASE WHEN n=3 THEN '2026-01-03' END,n=4 FROM seq`).run();
    await DB.prepare(`INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents,cancelDate)
      SELECT orderId,orgId,'Tee','shirt',1,1000,1000,CASE WHEN orderId='O5' THEN '2026-01-02' END FROM orders`).run();
    const measure=async(label,fn)=>{
      const stats={read:0,written:0,statements:0};
      const result=await fn(metered(DB,stats));
      console.log(label,stats);
      if(label.startsWith("Orders")) assert.ok(stats.read<250,"should not read through completed history");
      return result;
    };
    const page=async(org,olderOpen)=> (await measure("Orders "+org,db=>orders.getOrdersPage(db,org,{from:"2026-03-01",to:"2026-03-31",olderOpen},{limit:1000,show:300}))).orders.map(o=>o.orderId).sort();
    const single=await page("shop",true),many=await page(["shop","other"],true);
    const sentAt=new Date().toISOString();
    const send=token=>measure("new proof",db=>orders.createDesignVerification(db,{token,orgId:"shop",orderId:"O2",customerEmail:"buyer@example.com",customerName:"Buyer",message:"Proof",imagesJson:"[]",sentAt}));
    const visit=(token,post=false)=>measure(post?"POST":"GET",db=>(post?onRequestPost:onRequestGet)({env:{DB:db},request:new Request("https://example.com/api/verify?token="+token,post?{method:"POST",body:JSON.stringify({token,action:"approved"})}:{})}));
    await send("first");
    await send("second");
    assert.equal((await visit("second")).status,200);
    assert.equal((await visit("second",true)).status,200);
    const approved=async()=>await DB.prepare("SELECT designApprovedAt FROM orders WHERE orderId='O2'").first("designApprovedAt");
    assert.ok(await approved());
    await send("third");
    assert.equal(await approved(),null);
    assert.equal((await visit("first")).status,410);
    assert.equal((await visit("first",true)).status,410);
    assert.equal(await orders.reserveVerificationUpload(DB,"first",3),false);
    assert.equal(await orders.respondToDesignVerification(DB,"first",{status:"approved",customerNote:"",customerImagesJson:"[]",respondedAt:sentAt}),false);
    assert.equal((await orders.setFulfillmentStage(DB,"O2","designApproved",{proofToken:"second"})).changed,false);
    assert.equal(await approved(),null);
    assert.equal(await orders.reserveVerificationUpload(DB,"third",3),true);
    assert.equal(await orders.approvePendingDesignVerifications(DB,"O2",sentAt),1);
    assert.equal((await orders.getDesignVerification(DB,"first")).status,"pending");
    const proofs=await orders.getLatestVerificationsByOrg(DB,"shop",{from:"2026-03-01",olderOpen:true});
    assert.deepEqual(proofs.map(p=>p.token),["third"]);
    const ui=fs.readFileSync("./public/admin.js","utf8");
    const context={window:{},localToday_:d=>d?"2026-03-01":"2026-03-31",localDayStartIso_:s=>s,localDayEndIso_:s=>s};
    require("node:vm").runInNewContext(ui.slice(ui.indexOf("function ordersDefaultDates_"),ui.indexOf(";",ui.indexOf("window._ordersFilter = window._ordersFilter || ordersDefaultDates_();",ui.indexOf("function ordersDefaultDates_")))+1)
      +ui.slice(ui.indexOf("function ordersDateFilter_"),ui.indexOf("function ordersFilterBar_")),context);
    const older={placedAt:"2026-01-01",items:[{}]};
    assert.equal(context.ordersDateFilter_([older,{...older,completedAt:"2026-01-02"},{...older,isTest:true},{...older,items:[{cancelDate:"2026-01-02"}]}]).length,1);
    context.window._ordersFilter.olderOpen=false;
    assert.equal(context.ordersDateFilter_([older]).length,0);
    assert.deepEqual(single,["O1","O2"]);
    assert.deepEqual(many,["O1","O2","O6"]);
    assert.deepEqual(await page("shop",false),["O1"]);
  } finally { await mf.dispose(); }
})().catch(e=>{ console.error(e);process.exitCode=1; });
