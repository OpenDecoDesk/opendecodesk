const assert=require("node:assert/strict");
const fs=require("node:fs");
const {gzipSync}=require("node:zlib");
const {JSDOM}=require("jsdom");
const {createD1}=require("./testlib/d1-shim");
const {setupMilestones}=require("./functions/_lib/setupStatus.js");

(async()=>{
  const {run}=await import("./scripts/backup-monitor.mjs");
  const stamp="2027-01-10T030000Z", now=Date.parse("2027-01-10T12:00:00Z");
  const {scheduledBackup}=await import("./scripts/restore-drill.mjs");
  for(const [drill,expected] of [["","preview"],["shop@2027-01-12","preview"],["other@2026-11-20","preview"],["shop@2027-01-09","apply"]]) {
    let actual;
    const rc=scheduledBackup({D1_RESTORE_DRILL:drill,R2_FILE_RETENTION:"apply"},"shop",(bin,args,opts)=>{
      assert.equal(bin,"bash");
      assert.equal(args[1],"shop");
      actual=opts.env.R2_FILE_RETENTION;
      return {status:0};
    },now,()=>{});
    assert.equal(rc,0);
    assert.equal(actual,expected);
  }
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  const items=[{key:"database",ready:true}];
  const missing=await setupMilestones({DB},items,now);
  assert.deepEqual(missing.map(i=>i.ready),[true,false,false]);
  assert.match(missing[2].details.join(" "),/enable both schedules/);
  assert.equal(await setupMilestones({DB,EDITION:"desktop"},items,now),null);
  DB.execFile(`INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt,ready) VALUES('a','a','Shop','t','t',1);
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,isTest) VALUES('one','a','Name','','2027-01-10',1);`);
  // A closed shop's newer order must not obscure the open shop's test.
  DB.execFile(`INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt,ready) VALUES('b','b','Closed','t','t',0);
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,isTest) VALUES('two','b','Name','','2027-01-10T02:00:00Z',1);`);
  assert.equal((await setupMilestones({DB},items,now))[1].ready,true);
  DB.execFile("UPDATE orders SET source='csv' WHERE orderId='one'");
  assert.equal((await setupMilestones({DB},items,now))[1].ready,false);
  DB.execFile("UPDATE orders SET source='' WHERE orderId='one'");
  let receipt, missingFiles=false, publicStatus=false;
  const send=async(url,init)=>{
    const {pathname,searchParams}=new URL(url);
    const reply=result=>Response.json({success:true,result,result_info:{is_truncated:false}});
    if(pathname.endsWith("domains/managed")) return reply({enabled:publicStatus && pathname.includes("/monitor/")});
    if(pathname.endsWith("domains/custom")) return reply({domains:[]});
    if(pathname.endsWith("objects")) {
      const keys=["shop/daily/"+stamp+".sql.gz"];
      if(!missingFiles) keys.push("shop/files/snapshots/"+stamp+".json.gz");
      return reply(keys.filter(k=>k.startsWith(searchParams.get("prefix"))).map(key=>({key,size:5})));
    }
    if(pathname.endsWith("json.gz"))
      return new Response(gzipSync(JSON.stringify({stamp,db:"shop",sources:["photos"],entries:[]})));
    assert.ok(pathname.endsWith("monitor/objects/website-backup-health.json"));
    assert.equal(init.method,"PUT");
    receipt=JSON.parse(Buffer.from(init.body).toString());
    return reply({});
  };
  const env={CLOUDFLARE_ACCOUNT_ID:"test",CLOUDFLARE_API_TOKEN:"secret",DATABASE:"shop",BACKUP_BUCKET:"archive",
    R2_BACKUP_BUCKETS:"photos",D1_HEALTH_BUCKET:"monitor",D1_RESTORE_DRILL:"shop@2027-01-09"};
  const check=over=>run({...env,...over},send,now,()=>{});
  const site={DB,BACKUP_HEALTH:{get:async()=>({size:120,json:async()=>receipt})}};
  await check();
  assert.doesNotMatch(JSON.stringify(receipt),/secret|photos|archive|shop/);
  const ready=await setupMilestones(site,items,now);
  assert.deepEqual(ready.map(i=>i.ready),[true,true,true]);
  assert.equal((await setupMilestones({...site,STRIPE_SECRET_KEY:"hidden"},items,now))[1].ready,false);
  const late=await setupMilestones(site,items,now+31*3600000);
  assert.equal(late[2].ready,false);
  assert.match(late[2].details.join(" "),/stopped reporting/);
  await check({D1_RESTORE_DRILL:""});
  assert.equal((await setupMilestones(site,items,now))[2].ready,false);
  await check({R2_BACKUP_BUCKETS:""});
  assert.match((await setupMilestones(site,items,now))[2].details.join(" "),/Configure file backups/);
  missingFiles=true;
  await assert.rejects(check(),/matching file/);
  const failed=await setupMilestones(site,items,now);
  assert.match(failed[2].details.join(" "),/latest file copy/);
  assert.equal(failed[2].ready,false);
  publicStatus=true; missingFiles=false;
  await assert.rejects(check(),/r2.dev/);
  await assert.rejects(check({D1_HEALTH_BUCKET:"archive"}),/separate/);
  const dom=new JSDOM("<div id='home'></div>");
  const source=fs.readFileSync("public/admin.js","utf8");
  const draw=new Function("document","adminCan_","getStartedInfo_",source.slice(source.indexOf("async function drawGetStartedBox_"),source.indexOf("function renderPickerOrgButtons"))+";return drawGetStartedBox_;")(
    dom.window.document,()=>true,async()=>({milestones:failed}));
  await draw("home","home");
  const home=dom.window.document.querySelector("#home");
  assert.match(home.textContent,/Preview ✓.*Ready to sell ✓.*Recoverable · Check/);
  assert.match(home.textContent,/Independent check/);
  assert.match(home.textContent,/latest file copy/);
  console.log("Private backup heartbeat, missing evidence, checkout and Home indicators passed");
})().catch(e=>{console.error(e);process.exitCode=1;});

{
  const read=require("node:fs").readFileSync;
  const backup=read(".github/workflows/d1-backup.yml","utf8");
  const monitor=read(".github/workflows/backup-monitor.yml","utf8");
  for(const workflow of [backup,monitor]) require("node:assert/strict").match(workflow,/vars\.D1_RESTORE_DRILL/);
  require("node:assert/strict").match(backup,/run: node scripts\/restore-drill\.mjs/);
  require("node:assert/strict").match(monitor,/vars\.D1_HEALTH_BUCKET/);
}
