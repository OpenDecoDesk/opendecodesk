// Actual D1 counters, with a disposable R2 stand-in. The allowance is shared
// by repeated calls and resets at midnight UTC.
const {Miniflare}=require("miniflare");
const {readFileSync}=require("node:fs");
const {splitSql}=require("./desktop/migrate.js");
const assert=require("node:assert/strict");
const {scanOrphanImages,deleteOrphanImages}=require("./functions/_lib/orphanImages.js");
(async()=>{
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response()}}",d1Databases:["WEB"]});
  try {
    const {metered}=await import("./perf/lib/hybrid-pilot.mjs");
    const db=await mf.getD1Database("WEB");
    await db.batch(splitSql(readFileSync("schema.sql","utf8")).map(sql=>db.prepare(sql)));
    await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12000)
      INSERT INTO global_settings(key,value) SELECT 'k'||i,'uploads/shop/'||i||'.jpg' FROM n`).run();
    const candidate="uploads/shop/reused.jpg",stray="uploads/shop/stray.jpg";
    const deleted=[];
    const env={IMAGE_CLEANUP_DAILY_WRITES:"9000",IMAGES:{
      list:async()=>({objects:[candidate,stray,"uploads/shop/12000.jpg"].map(key=>({key,uploaded:new Date(0)}))}),
      delete:async keys=>deleted.push(...keys)
    }};
    let now=Date.parse("2026-12-31T23:55Z"),scanId="",step;
    const today={read:0,written:0,statements:0},next={read:0,written:0,statements:0};
    const used=async()=>JSON.parse((await db.prepare("SELECT value FROM global_settings WHERE key=?")
      .bind("imageCleanupAllowance:"+new Date(now).getUTCDay()).first()).value).used;
    const run=async(cost,recheck=false)=>{
      for(let i=0;i<25;i++) {
        const before=cost.statements;
        step=await scanOrphanImages(env,metered(db,cost),{now,scanId,recheck:i===0 && recheck});
        assert.ok(cost.statements-before<=25);
        scanId=step.scanId;
        if(step.done) return;
      }
      assert.fail("Scan did not finish");
    };
    await assert.rejects(run(today),error=>{
      scanId=error.scanId||scanId;
      return error.userFacing && /reserve writes/.test(error.message);
    });
    assert.ok(scanId);
    assert.ok(today.written<=await used() && await used()<=9000 && !today.incomplete);
    assert.ok(!deleted.length);
    const keys=(await db.prepare("SELECT COUNT(*) n FROM orphan_scan_keys WHERE scanId=?").bind(scanId).first()).n;
    assert.ok(keys>0 && keys<12000);
    now+=6*60000;
    await run(next);
    assert.deepEqual(step.orphans.map(o=>o.key),[candidate,stray]);
    await db.prepare("INSERT INTO global_settings VALUES('newPicture',?)").bind(candidate).run();
    await assert.rejects(deleteOrphanImages(env,db,[candidate],{now,scanId}),/out of date/);
    await run(next,true);
    const result=await deleteOrphanImages(env,metered(db,next),[candidate,stray],{now,scanId});
    assert.deepEqual(result.deleted,[stray]);
    assert.deepEqual(deleted,[stray]);
    assert.equal(result.kept[0].key,candidate);
    assert.ok(next.written<=await used() && await used()<=9000 && !next.incomplete);
    console.log("D1 cleanup writes across reset",{today,next});
    const prior = scanId, sweep = {read:0,written:0,statements:0};
    now += 86400000;
    env.IMAGE_CLEANUP_DAILY_WRITES="40000";
    let resume="";
    for(let i=0;i<15;i++) {
      const page=await scanOrphanImages(env,metered(db,sweep),{now,scanId:resume,replaces:prior});
      resume=page.scanId;
      if(page.table>0 || page.done) break;
    }
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM orphan_scan_keys WHERE scanId=?").bind(prior).first()).n,0);
    assert.ok(sweep.written<=await used() && !sweep.incomplete);
  } finally {await mf.dispose();}
})().catch(e=>{console.error(e);process.exitCode=1;});
