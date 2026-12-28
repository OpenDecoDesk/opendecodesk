// Count actual local D1 rows, including the lookahead on every comparison page.
const assert=require("node:assert/strict");
const {Miniflare}=require("miniflare");
const {readFileSync}=require("node:fs");
const {splitSql}=require("./desktop/migrate");
const {comparisonPage}=require("./functions/_lib/hybridCompare.js");
(async()=>{
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["WEB"]});
  try {
    const db=await mf.getD1Database("WEB");
    await db.batch(splitSql(readFileSync("schema.sql","utf8")).map(sql=>db.prepare(sql)));
    await db.prepare("INSERT INTO orgs(orgId,name,subdomain,createdAt,updatedAt) VALUES('shop','Shop','shop','t','t')").run();
    let reads=0;
    const meter={prepare:sql=>({bind:(...args)=>({async all(){
      const r=await db.prepare(sql).bind(...args).all();
      reads+=r.meta.rows_read;
      return r;
    }})})};
    const samples=[];
    for(const count of [1000,2000,4000]){
      const start=samples.at(-1)?.count||0;
      await db.batch([
        `WITH RECURSIVE seq(i) AS (SELECT ${start+1} UNION ALL SELECT i+1 FROM seq WHERE i<${count})
          INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents)
          SELECT 'O'||i,'shop','Buyer','','t',500,500 FROM seq`,
        `INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
          SELECT orderId,'shop','Tee','shirt',1,500,500 FROM orders WHERE rowid>${start}`,
        `INSERT INTO order_payments(orderId,amountCents,method,receivedAt)
          SELECT orderId,500,'cash','t' FROM orders WHERE rowid>${start}`
      ].map(sql=>db.prepare(sql)));
      const sample={count};
      for(const area of ["orders","receipts"]){
        reads=0;
        const seen=new Set();
        let after;
        for(let page=0;page<=count/50;page++){
          const rows=await comparisonPage(meter,false,{area,after},true);
          for(const r of rows.slice(0,50)) seen.add(r.ref);
          if(rows.length<=50) break;
          after=rows[49].ref;
        }
        assert.equal(seen.size,count);
        sample[area]=reads;
      }
      console.log(sample);
      samples.push(sample);
    }
    for(const area of ["orders","receipts"]) for(let i=1;i<samples.length;i++)
      assert.ok(samples[i][area]>0 && samples[i][area]<2.3*samples[i-1][area],area+" reads should grow linearly");
  } finally {await mf.dispose();}
})().catch(e=>{console.error(e);process.exitCode=1;});
