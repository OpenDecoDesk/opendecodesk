const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const crypto = require("node:crypto");
const { processRelease } = require("./scripts/desktop-manifest.cjs");
const real = require("./desktop/update.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(),"odd-publisher-"));
const owner = crypto.generateKeyPairSync("ed25519"), other = crypto.generateKeyPairSync("ed25519");
const pem = pair => pair.publicKey.export({type:"spki",format:"pem"});
const version = "2026.12.22.01";
async function test() {
  for (const name of Object.values(real.ASSETS)) fs.writeFileSync(path.join(root,name),name);
  await processRelease("sign",version,root,owner.privateKey,[pem(owner)]);
  await processRelease("verify",version,root,null,[pem(other),pem(owner)]);
  await assert.rejects(processRelease("verify",version,root,null,[pem(other)]),/publisher/);
  await assert.rejects(processRelease("verify","2026.12.22.02",root,null,[pem(owner)]),/publisher/);
  // Exercise the production check with a distribution's keys pinned at build time.
  const source = fs.readFileSync("desktop/update.js","utf8").replace("Object.freeze([])",JSON.stringify([pem(owner)]));
  const mod = {exports:{}};
  new Function("module","require",source)(mod,require("node:module").createRequire(require.resolve("./desktop/update.js")));
  const name = real.ASSETS["win32 x64"];
  const asset = { name, size:name.length, digest:"sha256:"+crypto.createHash("sha256").update(name).digest("hex"),
    browser_download_url:real.DOWNLOAD_PREFIX+"desktop-v"+version+"/"+name };
  const check = data => mod.exports.check("2026.12.21.01",{platform:"win32",arch:"x64",
    fetch:async url=>url===real.LATEST_URL ? Response.json({tag_name:"desktop-v"+version,assets:[asset]}) : new Response(data)});
  const manifest = fs.readFileSync(path.join(root,real.MANIFEST));
  assert.equal((await check(manifest)).name,name);
  await assert.rejects(check("{}"),/Missing/);
  await assert.rejects(check("x".repeat(16385)),/size/);
  asset.size++;
  await assert.rejects(check(manifest),/publisher/);
  asset.browser_download_url = real.DOWNLOAD_PREFIX+"desktop-v2026.12.21.01/"+name;
  assert.equal(await check(manifest),null);
  fs.writeFileSync(path.join(root,name),"modified");
  await assert.rejects(processRelease("verify",version,root,null,[pem(owner)]),/publisher/);
  console.log("Offline publisher, rotation, signed metadata and online refusal passed");
}
test().catch(e=>{ console.error(e); process.exitCode=1; }).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
