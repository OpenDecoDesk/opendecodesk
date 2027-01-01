const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const server = require("./desktop/server.js");
const { newRecoveryKey } = require("./desktop/recovery.js");
async function test(root) {
  const a = path.join(root,"a"), b = path.join(root,"b"), dest = path.join(root,"backup");
  const write = (base,name,text) => {
    fs.mkdirSync(path.dirname(path.join(base,name)),{recursive:true});
    fs.writeFileSync(path.join(base,name),text);
  };
  const secrets = { PASSWORD_PEPPER:"aa", SIGNING_SECRET:"bb", PROXY_ADMIN_PASSPHRASE:"cc",
    VENDOR_CREDENTIALS_KEY:"dd", RECOVERY_KEY:newRecoveryKey() };
  write(a,"desktop.json",JSON.stringify({secrets}));
  write(a,"state/d1/test.sqlite","private ledger");
  write(a,"state/files/artwork.png","private artwork");
  write(a,"state/files/receipt.pdf","private receipt");
  write(b,"state/d1/test.sqlite","unchanged");
  const check = async () => "";
  await assert.rejects(server.copyState(a,path.join(a,"state","bad"),{portable:true}),/outside/);
  await server.copyState(a,dest,{portable:true});
  for (const name of fs.readdirSync(dest)) {
    assert.doesNotMatch(name,/receipt|artwork|sqlite/);
    const data = fs.readFileSync(path.join(dest,name));
    assert(!data.includes("private"));
    assert(!data.includes(secrets.RECOVERY_KEY));
  }
  assert.equal(server.recoveryNeeded(b,dest),"key");
  assert.equal(server.recoveryNeeded(a,dest),"same");
  const opened = server.openWithKey(dest,secrets.RECOVERY_KEY);
  const restore = (recoveryKey) => server.restoreChecked(b,dest,{check,recoveryKey});
  await assert.rejects(restore(),/key/);
  await assert.rejects(restore(newRecoveryKey()),/key/);
  for (const [object, problem] of [["1.bin",/artwork.png/],["2.bin",/receipt.pdf/],["recovery.json",/inventory/]]) {
    const file = path.join(dest,object), original = fs.readFileSync(file);
    if (object === "2.bin") fs.unlinkSync(file);
    else if (object === "1.bin") {
      const bytes = Buffer.from(original);
      bytes[0] ^= 1;
      fs.writeFileSync(file,bytes);
    } else {
      const header = JSON.parse(original);
      header.index = "broken";
      fs.writeFileSync(file,JSON.stringify(header));
    }
    await assert.rejects(restore(opened.key),problem);
    assert.equal(fs.readFileSync(path.join(b,"state/d1/test.sqlite"),"utf8"),"unchanged");
    assert(!fs.existsSync(path.join(b,"state.restoring")));
    fs.writeFileSync(file,original);
  }
  const indexFile=path.join(dest,"recovery.json"), indexBytes=fs.readFileSync(indexFile);
  fs.writeFileSync(indexFile,"{");
  await assert.rejects(restore(opened.key),/Keep this folder intact/);
  fs.unlinkSync(indexFile);
  await assert.rejects(restore(opened.key),/Keep this folder intact/);
  fs.writeFileSync(indexFile,indexBytes);
  const put = await restore(opened.key);
  server.adoptSecrets(b,opened,put.aside);
  assert.equal(server.recoveryNeeded(b,dest),"same");
  assert.equal(fs.readFileSync(path.join(b,"state/d1/test.sqlite"),"utf8"),"private ledger");
  assert.equal(fs.readFileSync(path.join(b,"state/files/artwork.png"),"utf8"),"private artwork");
  assert.equal(fs.readFileSync(path.join(b,"state/files/receipt.pdf"),"utf8"),"private receipt");
  server.noteRestored(b);
  // A separate installation was restored here after the original key was rotated.
  // Returning to the earlier data must use its remembered new key.
  const replacement=newRecoveryKey();
  const other={...secrets, PASSWORD_PEPPER:"other", RECOVERY_KEY:newRecoveryKey(),
    EARLIER_SECRETS:[{...secrets,RECOVERY_KEY:replacement,shown:true}]};
  write(b,"desktop.json",JSON.stringify({secrets:other}));
  assert.equal(server.recoveryKey(b,{},opened.secrets).restore,"remembered");
  const again=await restore(opened.key);
  server.adoptSecrets(b,opened,again.aside);
  server.noteRestored(b);
  assert.deepEqual(server.recoveryKey(b),{key:replacement,shown:true});
  assert(server.openWithKey(again.aside,other.RECOVERY_KEY).secrets);
  console.log("Encrypted portable restore and refusal before replacement passed");
}
const root = fs.mkdtempSync(path.join(os.tmpdir(),"odd-portable-"));
test(root).catch(e=>{console.error(e); process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
