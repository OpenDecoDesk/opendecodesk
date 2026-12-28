const assert=require("node:assert/strict");
const {addressHint,resolveWebsite}=require("./functions/_lib/websiteAddress.js");
const {classifyHost}=require("./functions/_lib/hostConfig.js");
const env={ROOT_DOMAIN:"example.org",ADMIN_SUBDOMAIN:"test1-admin"};
const calls=[];
async function probe(url,options){
  calls.push(url);
  assert.equal(options.credentials,"omit");
  assert.equal(options.redirect,"manual");
  assert.deepEqual(JSON.parse(options.body),{action:"hybridExchange",op:"websiteAddress"});
  const host=classifyHost(new URL(url).hostname,{team:"1"},env);
  const hint=addressHint(env,host);
  return hint?Response.json({status:"ok",...hint}):new Response(null,{status:404});
}
(async()=>{
  const admin="https://test1-admin.example.org";
  for(const site of [admin,"https://team.example.org/cart?session=private","https://www.example.org","https://example.org/"]){
    assert.deepEqual(await resolveWebsite(site,probe),{url:admin});
  }
  await assert.rejects(resolveWebsite(admin,async()=>Response.json({status:"error"},{status:400})),/update the website/);
  assert.equal(calls.length,7);
  assert.ok(calls.every(c=>c.endsWith("/api/orders")));
  assert.equal(addressHint({EDITION:"desktop"},{kind:"admin"}),null);
  for(const invalid of ["http://example.org","https://localhost","https://127.0.0.1","https://name:secret@example.org","https://example.org:444","garbage"])
    await assert.rejects(resolveWebsite(invalid,probe));
  assert.equal(calls.length,7);
  await assert.rejects(resolveWebsite("https://missing.example.org",probe));
  await assert.rejects(resolveWebsite(admin,async()=>Response.redirect("https://elsewhere.example.org")));
  await assert.rejects(resolveWebsite(admin,async()=>Response.json({status:"ok",kind:"root",label:"evil.test/"})));
  console.log("Website and shop discovery, private hosts, credentials and redirects: true");
})().catch(e=>{console.error(e);process.exitCode=1;});
