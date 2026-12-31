const assert=require("node:assert/strict");
const {createD1}=require("./testlib/d1-shim");
const {forecast,reserveBackup,daily}=require("./functions/_lib/hybridWindow.js");
const {snapshotLimit,surveyFiles,recoveryStep,recoveryPart,newRecovery}=require("./functions/_lib/hybridRecovery.js");
const {createHash}=require("node:crypto");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const GiB=1024**3;
async function simulate() {
  assert.equal(snapshotLimit({WORKERS_PLAN:" Paid "}),8*1024**2);
  assert.equal(snapshotLimit({HYBRID_MIGRATION_PLAN:" PAID "}),8*1024**2);
  assert.equal(snapshotLimit({HYBRID_MIGRATION_PLAN:"free",WORKERS_PLAN:"paid"}),2*1024**2);
  const survey=await surveyFiles({IMAGES:{list:async()=>({objects:[{size:5*GiB}]})}});
  assert.equal(survey.parts,27307);
  const state={},now=Date.parse("2026-12-31T23:15:00Z");
  assert.ok(reserveBackup(state,now));
  const plan=forecast(survey,state.backupUsage,now,new Date(now).toISOString());
  assert.ok(plan.disk>10*GiB && plan.requests>survey.parts && !plan.tooLong);
  for(let n=1;n<daily;n++) assert.ok(reserveBackup(state,now));
  assert.ok(!reserveBackup(state,now+1));
  const resumed=JSON.parse(JSON.stringify(state));
  assert.ok(reserveBackup(resumed,Date.parse("2027-01-01T00:00:00Z")));
  assert.equal(resumed.backupUsage.used,1);

  // Re-open the same persisted state on either side of the reset. Calling
  // refresh alone would loop on that timestamp without a server transition.
  for(const before of [true,false]) {
    const calls=[],timers=[];
    const draw=new Function("window","renderExchange_","setTimeout",
      fs.readFileSync("public/admin-guided.js","utf8")+";return renderHybridGuide_;")(
      {oddDesktop:{hybridWorkspace:()=>{}}},async()=>calls.push("refresh"),
      (fn,delay)=>{timers.push(delay); if(delay===150) fn();});
    const step={phase:"backup",backupResumeAt:Date.now()+(before?60000:-60000)};
    await draw({state:{paired:true},page:{isConnected:true},status:{},button:()=>{},
      node:()=>({style:{},setAttribute(){}}),
      ask:async op=>{calls.push(op);return {active:true,state:op==="guideStatus" ? step : {phase:"ready"}};}});
    assert.deepEqual(calls,before?["guideStatus"]:["guideStatus","guideNext","refresh"]);
    if(before) assert.ok(timers[0]>0);
  }
  assert.ok(forecast({...survey,parts:180000},state.backupUsage,now,new Date(now).toISOString()).tooLong);

  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  let size=5*1024**2;
  const prepare=DB.prepare;
  DB.prepare=sql=>{
    const stmt=prepare(sql);
    if(sql.startsWith("SELECT name,type,sql FROM sqlite_master")) {
      const all=stmt.all;
      stmt.all=async()=>{const result=await all();result.meta.size_after=size;return result;};
    }
    return stmt;
  };
  const env={DB,PROXY_ADMIN_PASSPHRASE:"local test"};
  const id=crypto.randomUUID(),password="test only";
  const grant={identity:{id,origin:"https://admin.example.org"},recovery:{...await newRecovery(env,id,password),survey,checked:true}};
  await DB.prepare("INSERT INTO exchange_links VALUES('guidedApproval','current',?,?)").bind(JSON.stringify(grant),Date.now()+3600000).run();
  await assert.rejects(recoveryStep(env,grant,"",{allowLarge:true}),/2 MiB/);
  assert.equal(DB.q("SELECT 1 FROM exchange_stage").length,0);
  size=1024**2;
  const cpuStart=process.cpuUsage(),started=performance.now(),heapBefore=process.memoryUsage().heapUsed;
  let packet=await recoveryStep(env,grant,"",{allowLarge:true});
  const cpu=process.cpuUsage(cpuStart);
  console.log("Local Node/sql.js only, simulated D1 metadata",{elapsedMs:performance.now()-started,
    cpuMs:(cpu.user+cpu.system)/1000,heapDelta:process.memoryUsage().heapUsed-heapBefore});
  const current=JSON.parse(DB.q("SELECT local FROM exchange_links WHERE kind='guidedApproval'")[0].local);
  // Transfer an actual multi-part replacement after the 5 GiB forecast.
  const bytes=Buffer.alloc(500000,29);
  let version=1;
  env.IMAGES={
    list:async()=>({objects:[{key:"logo",size:bytes.length,etag:String(version)}]}),
    get:async(_,opts)=>{
      assert.equal(opts.range.length,192*1024);
      const {offset,length}=opts.range;
      return {etag:String(version),arrayBuffer:async()=>bytes.subarray(offset,offset+length)};
    }
  };
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"odd-window-"));
  try {
    for(let i=0;i<10;i++) {
      const ack=createHash("sha256").update(packet.encrypted).digest("hex");
      fs.writeFileSync(path.join(dir,packet.index+"-"+ack+".odd"),packet.encrypted);
      if(!packet.part) break;
      const params={ack,cursor:packet.cursor};
      if(i===1) {version++;bytes.fill(67);}
      if(i===2) await recoveryPart(env,current,params); // lost response
      packet=await recoveryPart(env,current,params);
    }
    const {extract}=await import("./scripts/website-recovery.mjs");
    const out=path.join(dir,"verified");
    const restored=extract(dir,out,password);
    assert.equal(restored.files.length,1);
    assert.deepEqual(fs.readFileSync(path.join(out,restored.files[0].file)),bytes);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
simulate().then(()=>console.log("Recovery sizing, daily reset, fallback and replacement passed"))
  .catch(e=>{console.error(e);process.exitCode=1;});
