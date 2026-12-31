const assert=require("node:assert/strict"),fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {exchange}=require("./functions/_lib/exchange.js");
const {accountMatches,accountKey}=require("./functions/_lib/exchangeMigration.js");
const {webReadiness}=require("./functions/_lib/hybridReadiness.js");
async function site(EDITION) {
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return {DB,run:q=>DB._raw.exec(q),call:(op,args={})=>exchange({DB,EDITION},{op,...args},"Owner")};
}
async function test(staged) {
  const w=await site("web"),d=await site("desktop");
  w.run(`INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Shop','t','t');
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents)
      VALUES('A','shop','Buyer','','2026-01-01',1000,1000);
    INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
      VALUES('A','shop','Tee','shirt',1,1000,1000);
    INSERT INTO order_payments(orderId,method,accountId,amountCents,kind,receivedAt) VALUES
      ('A','cash',4,200,'payment','2026-01-01'),('A','cash',NULL,500,'payment','2026-01-01'),
      ('A','cash',NULL,-50,'refund','2026-01-02'),('A','check',NULL,350,'payment','2026-01-02');`);
  d.run(`INSERT INTO accounts(id,type,name,createdAt,updatedAt) VALUES
    (6,'cash','Till two','t','t'),(7,'checking','Checking two','t','t')`);
  const cash=accountKey({method:"cash"}),check=accountKey({method:"check"});
  const accounts={[cash]:6,[check]:7,"Cash on hand":4};
  const web=await webReadiness({DB:w.DB});
  const practice=await accountMatches(d.DB,web,{},true);
  assert.equal(practice.conflicts.length,2);
  const missing=practice.assignments.find(a=>a.name===cash);
  assert.equal(missing.amountCents,450);
  assert.equal(missing.entries,2);
  assert.equal(missing.selected,undefined);
  assert.equal((await accountMatches(d.DB,web,accounts,true)).conflicts.length,0);
  const {request,code}=await d.call("pair",{confirm:true});
  const online=await w.call(staged?"stage":"pair",{request,code,confirm:true,followUp:true});
  let after=0;
  do {
    const {file,summary}=await w.call("export",{after});
    const input={file,code:online.code,confirm:summary.packageId};
    const preview=await d.call("preview",input);
    if(!after) {
      assert.equal(preview.summary.assignments.filter(a=>!a.selected).length,2);
      await assert.rejects(d.call("import",input),/cash/);
      assert.equal((await d.call("status")).cursor,0);
    }
    const posted=await d.call("import",{...input,accounts:after?{}:accounts});
    assert.ok((await d.call("import",{...input,accounts:{}})).duplicate);
    after=posted.cursor;
    if(!summary.more) break;
  } while(true);
  assert.deepEqual(d.DB.q("SELECT accountId,SUM(amountCents) n FROM order_payments GROUP BY accountId ORDER BY accountId"),
    [{accountId:4,n:200},{accountId:6,n:450},{accountId:7,n:350}]);
  const receipt=JSON.parse(d.DB.q("SELECT summary FROM exchange_receipts ORDER BY throughSeq LIMIT 1")[0].summary);
  assert.equal(receipt.assignments.find(a=>a.name===cash).selected,6);
}
(async()=>{await test(true);await test(false);console.log("Unassigned payment mapping and retry passed");})()
 .catch(e=>{console.error(e);process.exitCode=1;});
