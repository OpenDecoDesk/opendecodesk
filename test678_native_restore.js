// A coordinated restore can leave the histories identical. The native restore itself must gate unattended sync.
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const native=require("./desktop/server.js");
const {exchange}=require("./functions/_lib/exchange.js");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"odd-hybrid-health-"));
const dataDir=path.join(root,"data");
(async()=>{
  let running;
  try {
    running=await native.startServer({dataDir});
    const db=await running.mf.getD1Database("DB");
    await exchange({DB:db,EDITION:"desktop"},{op:"pair",confirm:true},"Owner");
    await db.prepare("UPDATE exchange_pair SET minutes=5,remoteUrl='https://admin.example.invalid',peer='paired',lease=9999999999999 WHERE id=1").run();
    const target=path.join(root,"other");
    fs.mkdirSync(target);
    assert.equal(running.dailyBackupDue(),false);
    assert.throws(()=>running.configureDailyBackup(dataDir),/outside/);
    running.configureDailyBackup(target);
    assert.equal(running.dailyBackupDue(),true);
    await running.stop(); running=null;
    const portable=require("./desktop/portable.js");
    const verify=portable.unpack;
    const config=path.join(dataDir,"desktop.json");
    const original=fs.readFileSync(config);
    const before=fs.readdirSync(target);
    try {
      portable.unpack=async()=>{throw Error("verification failed");};
      await assert.rejects(native.runDailyBackup(dataDir),/verification failed/);
      assert.deepEqual(fs.readdirSync(target),before);
      assert.equal(JSON.parse(fs.readFileSync(config)).dailyBackup.failed,true);
    } finally {
      portable.unpack=verify;
      fs.writeFileSync(config,original);
    }
    assert(await native.runDailyBackup(dataDir));
    assert.equal(await native.runDailyBackup(dataDir),false);
    const copies=fs.readdirSync(target).filter(n=>n.startsWith("OpenDecoDesk daily backup "));
    assert.equal(copies.length,1);
    const copy=path.join(target,copies[0]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(copy,"recovery.json"))).portable,1);
    const main=fs.readFileSync(path.join(__dirname,"desktop/main.js"),"utf8");
    const prompt=main.slice(main.indexOf('ipcMain.handle("odd:daily-backup"'),main.indexOf('ipcMain.handle("odd:computer-name"'));
    assert.match(prompt,/daily backups encrypt.*internal rollback copies.*recovery key separately/i);
    const plan=JSON.parse(fs.readFileSync(path.join(dataDir,"desktop.json"),"utf8")).dailyBackup;
    assert.equal(native.dailyBackupDue(plan,Date.parse(plan.lastAt)+86399999),false);
    assert.equal(native.dailyBackupDue(plan,Date.parse(plan.lastAt)+86400000),true);
    running=await native.startServer({dataDir});
    assert.equal(running.backupStatus().daily.lastAt,plan.lastAt);
    running.configureDailyBackup(null);
    assert.equal(running.dailyBackupDue(),false);
    assert(fs.existsSync(copy));
    running.configureDailyBackup(target);
    await running.stop(); running=null;
    fs.renameSync(target,target+"-away");
    await assert.rejects(native.runDailyBackup(dataDir));
    assert(!fs.existsSync(target));
    assert.equal(await native.runDailyBackup(dataDir),false);
    fs.renameSync(target+"-away",target);
    await native.restoreChecked(dataDir,copy);
    native.noteRestored(dataDir);
    running=await native.startServer({dataDir});
    assert.equal(running.backupStatus().daily,null);
    const restored=await running.mf.getD1Database("DB");
    const status=()=>exchange({DB:restored,EDITION:"desktop"},{op:"status"},"Owner");
    const initial=await status();
    assert(initial.health.restoredAt && !initial.health.nextCheck && !initial.health.active);
    await running.runHybrid(true);
    const after=await status();
    assert.equal(after.health.lastAttempt,null);
    assert.equal(after.health.restoredAt,initial.health.restoredAt);
    assert.equal(after.lastSync,null);
    // Now restore the same daily copy after a key rotation. Only the old key
    // can open that copy, but a new backup must use the replacement key.
    await running.stop(); running=null;
    const old=native.recoveryKey(dataDir).key;
    native.changeRecoveryKey(dataDir);
    const current=native.recoveryKey(dataDir);
    assert(!current.shown && current.key!==old);
    assert.equal(native.recoveryNeeded(dataDir,copy),"key");
    const opened=native.openWithKey(copy,old);
    assert.equal(native.recoveryKey(dataDir,{},opened.secrets).restore,"current");
    const put=await native.restoreChecked(dataDir,copy,{recoveryKey:opened.key});
    native.adoptSecrets(dataDir,opened,put.aside);
    native.noteRestored(dataDir);
    running=await native.startServer({dataDir});
    await running.stop(); running=null;
    assert.deepEqual(native.recoveryKey(dataDir),current);
    const fresh=path.join(target,"after-rotation");
    await native.copyState(dataDir,fresh,{portable:true});
    assert(native.openWithKey(copy,old).secrets);
    assert(native.openWithKey(fresh,old).message);
    assert(native.openWithKey(fresh,current.key).secrets);
    console.log("The retired key opens only the earlier backup after restore and restart.");
    console.log("Native restore pauses the paired desktop before the first scheduled check.");
  } finally {
    if(running) await running.stop();
    fs.rmSync(root,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
