// Run from the base checkout with the absolute path to this script to compare.
const local=require('node:module').createRequire(process.cwd()+'/package.json');
const assert=require('node:assert/strict');
const {Miniflare}=local('miniflare');
const {splitSql}=local('./desktop/migrate');
const {markEstimateSent,recordQuoteEmail,getEmailMailbox}=local('./functions/_lib/db.js');
const fs=require('node:fs');
(async()=>{
  const {metered}=await import(require('node:url').pathToFileURL(process.cwd()+'/perf/lib/hybrid-pilot.mjs'));
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["DB"]});
  try {
    const db=await mf.getD1Database('DB');
    const schema=fs.readFileSync('schema.sql','utf8');
    const revised=schema.includes('emailAccepted');
    await db.batch(splitSql(schema).map(s=>db.prepare(s)));
    const run=sql=>db.prepare(sql).run();
    async function measure(name,fn) {
      const c={read:0,written:0,statements:0};
      const out=await fn(metered(db,c));
      assert.ok(!c.incomplete);
      console.log(name,JSON.stringify(c));
      return out;
    }
    await run("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('s','s','Shop','t','t')");
    await run("INSERT INTO customers(name,createdAt,updatedAt) VALUES('Example','t','t')");
    await run("INSERT INTO estimates(number,orgId,customerId,createdAt,updatedAt) VALUES('Q-1','s',1,'t','t')");
    await run("INSERT INTO estimate_items(estimateId,kind,name) VALUES(1,'custom','Hat')");
    const send=d=>markEstimateSent(d,1,{sentTo:'x@example.org',taxMode:'inclusive',taxRateBps:0});
    const first=await measure('link and outcome',async d=>{
      const attempt=await send(d);
      assert.ok(attempt.ok);
      if(revised) await recordQuoteEmail(d,1,attempt,false);
      return attempt;
    });
    await measure('additional email readiness',async d=>{if(revised) await getEmailMailbox(d)});
    if(revised){
      const outcome=async()=> (await db.prepare('SELECT emailAccepted FROM estimates WHERE id=1').first()).emailAccepted;
      assert.equal(await outcome(),0);
      const next=await send(db);
      assert.equal(await outcome(),null);
      await recordQuoteEmail(db,1,next,true);
      await recordQuoteEmail(db,1,first,false);
      assert.equal(await outcome(),1);
    }
  } finally {await mf.dispose()}
})().catch(e=>{console.error(e);process.exitCode=1});
