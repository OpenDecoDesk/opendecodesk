const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { selectVault } = require("./desktop/vault");
const { startServer, autoSignIn, setAutoSignIn, setSmtp, savedSmtpPassword } = require("./desktop/server");
const pass = async () => "a long local temporary passphrase";
let available = false, basic = false;
const storage = {
  isEncryptionAvailable: () => available,
  getSelectedStorageBackend: () => basic ? "basic_text" : "test",
  encryptString: str => Buffer.from("os:" + str),
  decryptString: bytes => {
    if (!bytes.toString().startsWith("os:")) throw Error("locked");
    return bytes.toString().slice(3);
  }
};
const root = fs.mkdtempSync(path.join(os.tmpdir(),"odd-vault-"));
const settings = () => ["desktop.json","desktop-copy.json"].map(n=>fs.readFileSync(path.join(root,n),"utf8"));
async function start(opts) {
  const s = await startServer({ dataDir:root, mailTransport:{ sendMail:async()=>assert.fail("Unexpected mail during vault migration") }, ...opts });
  await s.stop();
}
async function test() {
  assert.equal(await selectVault(root,storage,async()=>null),null);
  await assert.rejects(selectVault(root,storage,async()=>"short"),/16 characters/);
  // Legacy source checkout with a saved mailbox and automatic login.
  await start({});
  setAutoSignIn(root,{email:"me@example.org",password:"test-automatic"});
  setSmtp(root,{host:"mail.example.org",user:"me",from:"me@example.org",port:465,security:"tls"},"account-password");
  assert(settings().every(s=>s.includes("account-password")));
  const local = await selectVault(root,storage,pass);
  await start(local);
  assert.equal(autoSignIn(root,local),null);
  assert.throws(()=>setAutoSignIn(root,{email:"me@example.org",password:"ignored"},local),/keychain/);
  for (const s of settings()) {
    assert(!s.includes("test-automatic") && !s.includes("account-password"));
    assert.match(JSON.parse(s).secretsProtected,/^local-v1:/);
    assert(!local.unprotect(JSON.parse(s).secretsProtected).includes("test-automatic"));
  }
  const original=settings();
  await assert.rejects(selectVault(root,storage,async()=>"not-the-saved-passphrase"),/did not open/);
  assert.deepEqual(settings(),original);
  available=true; basic=true;
  assert((await selectVault(root,storage,pass)).noAutoSignIn);
  basic=false;
  const upgrade=await selectVault(root,storage,pass);
  assert(upgrade.migrateVault);
  await start(upgrade);
  const osVault=await selectVault(root,storage,async()=>assert.fail("password should no longer be needed"));
  assert.equal(savedSmtpPassword(root,osVault),"account-password");
  for (const s of settings()) {
    assert(!s.includes("account-password") && !s.includes("local-v1:"));
    assert(JSON.parse(osVault.unprotect(JSON.parse(s).secretsProtected)).SMTP_PASSWORD);
  }
  const before=settings();
  available=false;
  await assert.rejects(selectVault(root,storage,pass),/Unlock/);
  assert.throws(()=>osVault.protect("test"),/Unlock/);
  assert.deepEqual(settings(),before);
  fs.writeFileSync(path.join(root,"desktop-copy.json"),original[1]);
  await assert.rejects(selectVault(root,storage,async()=>assert.fail("must not unlock a stale fallback")),/Unlock/);
  assert.deepEqual(settings(),[before[0],original[1]]);
  console.log("Vault migration, local unlock, wrong passphrase, weak backend, lock and recovery passed");
}
test().catch(e=>{ console.error(e); process.exitCode=1; }).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
