// Same driver before and after: pass the other checkout as an optional argument.
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const { Miniflare }=require("miniflare");
const root=path.resolve(process.argv[2]||__dirname),load=p=>fs.readFileSync(path.join(root,p),"utf8");
const {splitSql}=require(path.join(root,"desktop/migrate"));
const {listCampaigns}=require(path.join(root,"functions/_lib/campaigns.js"));
const api=require(path.join(root,"functions/_lib/db.js"));
const {catalogDriftForLines_,p8Products_}=new Function(load("functions/_lib/db.js")
  .replace(/export (async function|function|const)/g,"$1")+"\nreturn {catalogDriftForLines_,p8Products_}")();
(async()=>{
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["DB"]});
  try {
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
    await run(seq(200)+"INSERT INTO email_campaigns(name,createdAt,updatedAt) SELECT 'Campaign '||i,'t','t' FROM s");
    await run("INSERT INTO email_campaign_recipients(campaignId,email) SELECT id,'test@example.com' FROM email_campaigns");
    for(const limit of [99,100,200]){
      let max=0;
      const list=await measure("Campaigns "+limit, d=>listCampaigns({prepare(sql){
        const st=d.prepare(sql);
        return {...st,bind(...args){max=Math.max(max,args.length);return st.bind(...args)}};
      }},{limit})).catch(e=>{
        if(!process.argv[2] || !/too many SQL variables/i.test(e.message)) throw e;
        console.log("Campaigns",limit,"rejected at",max,"bindings");
      });
      if(!list) continue;
      console.log("Max bindings",max);
      if(!process.argv[2]) assert.ok(max<=2);
      assert.equal(list.campaigns.length,limit);
      assert.ok(list.campaigns.every(c=>c.counts.queued===1 && c.counts.total===1));
    }
    await run(seq(25)+"INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) SELECT 's'||i,'s'||i,'Shop','t','t' FROM s");
    await run("INSERT INTO products(orgId,productId,name,type,createdAt,updatedAt,pricingMode,flatPriceCents) SELECT orgId,'p1','Shirt','shirt','t','t','flat',1000 FROM orgs");
    await run(seq(2000)+"INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,paid,completedAt) SELECT 'd'||i,'s'||(1+i%25),'Test','','2026-01-01T11:00:00.000Z',1,'2026-01-02' FROM s");
    await run("INSERT INTO order_items(orderId,orgId,productId,name,type,qty,size,lineTotalCents,taxCents) SELECT orderId,orgId,'p1','Shirt','shirt',1,'M',1000,50 FROM orders");
    await run("INSERT INTO production_runs(orgId,orderId,itemId,startedAt,finishedAt,status,createdAt) SELECT orgId,orderId,id,'2024-01-01T00:00:00Z','2024-01-01T00:02:00Z','done','t' FROM order_items");
    const prices=await measure("Pricing, 25 shops 2000 runs",d=>api.analyzePricing(d),50000);
    assert.equal(prices.products.length,25);
    assert.ok(prices.products.every(p=>p.avgRunMinutes===2 && p.avgRunPieces===80));
    await run(seq(399)+"INSERT INTO products(orgId,productId,name,type,createdAt,updatedAt,pricingMode,flatPriceCents) SELECT orgId,'p'||(i+1),'Shirt','shirt','t','t','flat',1000 FROM orgs CROSS JOIN s");
    await run("UPDATE products SET configurable=1,locationsJson='[{\"graphicIds\":[1]}]' WHERE productId='p1'");
    const lines=Array.from({length:25},(_,n)=>({qty:1,orgId:"s"+(n+1),orderId:"d"+n,productId:"p1"}));
    const issues=await measure("Order drift 25 of 10k",d=>catalogDriftForLines_(d,lines),200);
    assert.equal(issues.size,25);
    const products=await measure("Profit products 25 of 10k",d=>p8Products_(d,lines.concat(lines)),200);
    assert.equal(products.size,25);
    await run(seq(30000)+"INSERT INTO audit_log(createdAt,action) SELECT datetime('2025-01-01','+'||i||' seconds'),'sample.act'||(i%10) FROM s");
    assert.equal((await measure("Audit action 30k",d=>api.getAuditLog(d,{action:"Act3"}),200)).length,20);
    await run("INSERT INTO order_payments(orderId,amountCents,receivedAt) SELECT orderId,1000,CASE WHEN rowid<=10 THEN '2026-12-01T12:00:00.000Z' ELSE '2026-01-01T12:00:00.000Z' END FROM orders");
    await measure("Monthly cash flow 10 of 2000 payments",d=>api.getMoneyInOutByMonth(d,{yearFrom:"2026-12-01",to:"2026-12-31"}),500);
    await run("UPDATE orders SET discountCents=100,discountTaxCents=5,shippingCostCents=200,shippingDiscountCents=50,rushFeeCents=100,rushFeeTaxCents=10,taxMode=CASE WHEN rowid%2 THEN 'exclusive' ELSE 'inclusive' END");
    const money=await measure("Year totals 2000 sales",d=>api.getDashboardMoney(d,{yearFrom:"2026-01-01",monthFrom:"2026-12-01",to:"2026-12-31",basis:"placed"}));
    const sales=await api.getRevenueData(db,"2026-01-01","2026-12-31",{basis:"placed"});
    assert.equal(money.year.orders,2000);
    assert.equal(money.year.productRevenue,sales.reduce((n,r)=>n+r.netSalesCents,0)/100);
    assert.equal(money.year.revenue,sales.reduce((n,r)=>n+r.netSalesCents+r.shippingCents+r.rushNetCents,0)/100);
    await run("UPDATE orders SET completedAt=NULL,paid=0");
    const orgIds=Array.from({length:25},(_,i)=>"s"+(i+1));
    const page=await measure("Orders 2000, show 60",d=>api.getOrdersPage(d,orgIds,{}, {limit:2000,show:60}));
    assert.equal(page.orders.length,60);
    assert.equal(page.rest.length,1940);
    console.log("Internal summaries bytes",Buffer.byteLength(JSON.stringify(page.rest)));
    const ask=d=>api.getDashboard(d,{today:"2026-12-31",blocks:["orders"]});
    const cold=await measure("Home 2000 unpaid",ask,20000);
    assert.equal(cold.stages.new,2000);
    assert.equal((await measure("Home repeat",ask,20)).cached,true);
    await measure("Mark one paid",d=>d.prepare("UPDATE orders SET paid=1 WHERE orderId='d1'").run());
    const next=await measure("Home after payment",ask);
    console.log("Unpaid after payment",next.stages.new);
    if(!process.argv[2]) assert.equal(next.stages.new,1999);
  } finally {await mf.dispose()}
})().catch(e=>{console.error(e);process.exitCode=1});
