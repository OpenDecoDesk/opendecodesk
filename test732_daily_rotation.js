const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const native=require("./desktop/server.js");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"odd-daily-"));
const dataDir=path.join(root,"data"),target=path.join(root,"drive"),config=path.join(dataDir,"desktop.json");
(async()=>{
  let running;
  try {
    fs.mkdirSync(target);
    running=await native.startServer({dataDir});
    running.configureDailyBackup(target);
    assert.equal(running.backupStatus().daily.keep,0);
    running.configureDailyBackup(target,7);
    assert.equal(running.backupStatus().daily.keep,7);
    await running.stop(); running=null;
    const read=()=>JSON.parse(fs.readFileSync(config));
    async function backup(){
      const cfg=read();
      delete cfg.dailyBackup.lastAt;
      delete cfg.dailyBackup.attemptAt;
      fs.writeFileSync(config,JSON.stringify(cfg));
      let ticks=0;
      const timer=setInterval(()=>ticks++,10);
      try {assert(await native.runDailyBackup(dataDir,{background:true}));}
      finally {clearInterval(timer);}
      assert.ok(ticks,"event loop kept running");
      return path.join(target,read().dailyBackup.copies.at(-1).name);
    }
    const manual=path.join(target,"OpenDecoDesk daily backup 2024-01-01_00-00-00-aaaaaaaa");
    fs.mkdirSync(manual);
    const modified=await backup();
    fs.writeFileSync(path.join(modified,"my file"),"not part of backup");
    const expired=await backup();
    const newer=await backup();
    for(let i=0;i<5;i++) await backup();
    assert(fs.existsSync(expired));
    fs.renameSync(target,target+"-offline");
    await assert.rejects(backup());
    assert.equal(read().dailyBackup.failed,true);
    fs.renameSync(target+"-offline",target);
    assert(fs.existsSync(expired));
    fs.writeFileSync(path.join(newer,"changed"),"newer but no longer intact");
    await backup();
    assert(fs.existsSync(expired),"fewer than seven intact newer copies");
    assert(fs.existsSync(path.join(newer,"changed")));
    await backup();
    assert(!fs.existsSync(expired));
    assert(fs.existsSync(manual));
    assert(fs.existsSync(path.join(modified,"my file")));
    assert.equal(read().dailyBackup.copies.length,7);
    for (const copy of read().dailyBackup.copies) assert(fs.existsSync(path.join(target,copy.name)));
    console.log("Daily worker, opt-in retention, failure, unrelated and changed copies passed");
  } finally {
    if(running) await running.stop();
    fs.rmSync(root,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
