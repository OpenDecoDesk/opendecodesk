const assert = require("node:assert/strict");
const {makeAuth,totpNow,ORIGIN}=require("./testlib/auth-harness");
const {devicePurpose}=require("./functions/_lib/hybridApprovalCommon.js");
const {exchange}=require("./functions/_lib/exchange.js");
const {handleRequest}=require("./src/worker.js");

(async()=>{
  global.caches={default:{match:async()=>undefined,put:async()=>{}}};
  const w=await makeAuth({realLimits:true}), d=await makeAuth();
  const email="owner@example.test", key="local owner account", secret="JBSWY3DPEHPK3PXP";
  const cookie=await w.firstAdmin("Owner",email,key);
  Object.assign(w.env,{EDITION:"web",ADMIN_SUBDOMAIN:"admin",HYBRID_DEVICE_2FA:"required"});
  const {request,code}=await exchange({...d.env,EDITION:"desktop"},{op:"pair",confirm:true},"Owner");
  const pair={op:"pair",request,code,confirm:true};
  const purpose=await devicePurpose(pair);
  const post=async(path,body,session=cookie)=>{
    const req=new Request(ORIGIN+"/api/"+path,{method:"POST",headers:{Origin:ORIGIN,Cookie:"__Host-odd_admin="+session,
      "Content-Type":"application/json","CF-Connecting-IP":"203.0.113.13"},body:JSON.stringify(body)});
    const res=await handleRequest(req,w.env,{waitUntil:p=>p.catch(()=>{})});
    return {status:res.status,body:await res.json()};
  };
  const ask=(fields,session)=>post("orders",{action:"hybridExchange",...fields},session);
  const verify=(totpCode)=>post("admin-session",{email,key,verify:true,confirmFor:purpose,totpCode});
  assert.equal((await ask({op:"status"})).body.device2fa,true);
  assert.equal((await verify()).status,403);
  for(const op of ["approvalGrant","approvalResume","approvalEmergency","approvalReplaceGrant","pair","plan","stage"])
    assert.equal((await ask({...pair,op})).status,403);
  w.d1.q("UPDATE users SET totpSecret=? WHERE email=?",secret,email);
  assert.equal((await verify()).body.status,"totp_required");
  const otp=totpNow(secret);
  const proof=(await verify(otp)).body.confirm;
  assert.ok(proof);
  assert.ok(!(await verify(otp)).body.confirm);
  assert.equal((await ask({...pair,op:"stage",deviceProof:proof})).status,403);
  assert.equal((await ask({...pair,code:"other",deviceProof:proof})).status,403);
  const other=(await w.signIn(email,key,totpNow(secret,1))).cookie;
  assert.ok(other);
  assert.equal((await ask({...pair,deviceProof:proof},other)).status,403);
  assert.equal((await ask({...pair,deviceProof:proof})).body.paired,true);
  assert.ok((await ask({op:"status"})).body.paired);
  let response;
  for(let i=0;i<14;i++) response=await verify("bad-code");
  assert.equal(response.status,429);
  console.log("Strict policy, ownership actions, replay, other sessions and rate limits passed");
})().catch(e=>{console.error(e);process.exitCode=1;});
