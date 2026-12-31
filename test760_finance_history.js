// Run from the base checkout with the absolute path to this script to compare.
const local=require('node:module').createRequire(process.cwd()+'/package.json');
const assert=require('node:assert/strict');
const {Miniflare}=local('miniflare');
const {splitSql}=local('./desktop/migrate');
const {previewExpenseRows,getDepositPayments}=local('./functions/_lib/db.js');
const fs=require('node:fs');
(async()=>{
  const {metered}=await import(require('node:url').pathToFileURL(process.cwd()+'/perf/lib/hybrid-pilot.mjs'));
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["DB"]});
  try {
    const db=await mf.getD1Database('DB');
    const schema=fs.readFileSync('schema.sql','utf8');
    const revised=schema.includes('idx_deposit_method_page');
    await db.batch(splitSql(schema).map(s=>db.prepare(s)));
    const run=sql=>db.prepare(sql).run();
    async function measure(name,fn) {
      const c={read:0,written:0,statements:0};
      const out=await fn(metered(db,c));
      assert.ok(!c.incomplete);
      console.log(name,JSON.stringify(c));
      return out;
    }
    const seq=n=>'WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM s WHERE i<'+n+') ';
    await run("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('s','s','Shop','t','t')");
    await run("INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('x','s','Example','','2026-01-01')");
    await run(seq(10000)+`INSERT INTO expenses(expenseDate,description,amountCents,categoryId,createdAt,updatedAt)
      SELECT date('1990-01-01','+'||i||' day'),'Example',i,(SELECT min(id) FROM expense_categories),'t','t' FROM s`);
    await run("UPDATE expenses SET deletedAt='t' WHERE amountCents=2");
    const rows=[1,2,3].map(i=>({date:'1990-01-0'+(i+1),description:'Example',amountCents:i===3?99:i}));
    const preview=await measure("expense preview",d=>previewExpenseRows(d,rows));
    assert.deepEqual(preview.map(r=>r.duplicate),[revised,false,false]);
    const insert=`INSERT INTO order_payments(orderId,method,amountCents,receivedAt,accountId)
      SELECT 'x', CASE i WHEN 1 THEN 'cash' WHEN 2 THEN 'check' WHEN 3 THEN 'venmo' WHEN 4 THEN 'zelle' ELSE 'card' END,100,'2026-01-01',4 FROM s`;
    await run(seq(1004)+insert);
    const page=await measure("first deposit page",d=>getDepositPayments(d,null,{}));
    if(revised){
      assert.equal(page.payments.length,64);
      assert.equal(new Set(page.payments.map(p=>p.method)).size,5);
      const seen=new Set(page.payments.map(p=>p.id));
      let before=page.more.card;
      while(before){
        const next=await getDepositPayments(db,null,{method:'card',before});
        for(const p of next.payments){assert.ok(!seen.has(p.id));seen.add(p.id)}
        before=next.more.card;
      }
      assert.equal(seen.size,1004);
      assert.equal((await getDepositPayments(db,[1,5])).length,2);
    } else assert.ok(page.length===300 && page.every(p=>p.method==='card'));
    await measure("record one payment",d=>d.prepare(seq(1)+insert).run());
    await measure("record one expense",d=>d.prepare("INSERT INTO expenses(expenseDate,description,amountCents,categoryId,createdAt,updatedAt) SELECT '2026-01-01','Sample',100,min(id),'t','t' FROM expense_categories").run());
  } finally {await mf.dispose()}
})().catch(e=>{console.error(e);process.exitCode=1});
