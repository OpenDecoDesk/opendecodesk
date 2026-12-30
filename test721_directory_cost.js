const assert=require("node:assert/strict");
const {Miniflare}=require("miniflare");
const {readFileSync}=require("node:fs");
const {splitSql}=require("./desktop/migrate");
const {listCustomers}=require("./functions/_lib/db.js");
(async()=>{
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["DB"]});
  try {
    const db=await mf.getD1Database("DB");
    const {metered}=await import("./perf/lib/hybrid-pilot.mjs");
    await db.batch(splitSql(readFileSync("schema.sql","utf8")).map(sql=>db.prepare(sql)));
    let first=1;
    for(const n of [10000,100000]){
      await db.prepare(`WITH RECURSIVE s(n) AS (VALUES(${first}) UNION ALL SELECT n+1 FROM s WHERE n<${n})
        INSERT INTO customers(name,company,email,phone,createdAt,updatedAt)
        SELECT CASE WHEN n<=80 THEN 'A' WHEN n=81 THEN 'Éva' ELSE printf('Buyer %06d',n) END,
        'Shop'||n,'name'||n||'@example.com','555'||n,'t','t' FROM s`).run();
      first=n+1;
      const usage={read:0,written:0,statements:0};
      const d=metered(db,usage);
      const p=await listCustomers(d,{directory:true});
      assert.equal(p.total,null);
      assert.equal(p.next.id,50);
      const page=await listCustomers(d,{directory:true,after:p.next,offset:50});
      assert.equal(page.customers[0].id,51);
      for(const searchField of ["name","company","email","phone"])
        assert.equal((await listCustomers(d,{directory:true,searchField,q:"missing"})).customers.length,0);
      assert.equal((await listCustomers(d,{directory:true,searchField:"name",q:"Év"})).customers[0].id,81);
      console.log(n,usage);
      assert.ok(!usage.incomplete && usage.read<2500 && !usage.written);
      assert.equal((await listCustomers(db,{directory:true,exact:true})).total,n);
    }
  }finally{await mf.dispose()}
})().catch(e=>{console.error(e);process.exitCode=1});
