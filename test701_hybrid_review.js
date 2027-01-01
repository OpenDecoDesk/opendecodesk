const assert=require("node:assert/strict"),fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {exchange}=require("./functions/_lib/exchange.js");
const {webReadiness}=require("./functions/_lib/hybridReadiness.js");
async function site(EDITION) {
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return {DB,run:q=>DB._raw.exec(q),one:q=>DB.q(q)[0],call:(op,args={})=>exchange({DB,EDITION},{op,...args},"Owner")};
}
const shop="INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Shop','t','t');";
const sale=(id,date)=>`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents)
  VALUES('${id}','shop','Buyer','','${date}',500,500);
  INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
  VALUES('${id}','shop','Shirt','shirt',1,500,500);`;
async function archive(){
  const w=await site("web"),d=await site("desktop");
  w.run(shop+sale("A","2026-03-05"));
  assert.equal((await webReadiness({DB:w.DB})).archive,null);
  w.run(`INSERT INTO production_runs(orgId,orderId,itemId,startedAt,createdAt)
    VALUES('shop','A',1,'2026-03-01','2026-03-01');
    INSERT INTO expenses(expenseDate,description,categoryId,amountCents,receiptKey,accountId,createdAt,updatedAt)
    VALUES('2026-02-01','Thread',1,1500,'secret-file',1,'t','t');
    UPDATE accounts SET openingBalanceCents=2000 WHERE id=1;
    INSERT INTO customers(name,email,createdAt,updatedAt) VALUES('Buyer','buyer@example.org','t','t');
    INSERT INTO estimates(number,orgId,customerId,status,createdAt,updatedAt,token) VALUES('Q1','shop',1,'sent','t','t','secret-token');
    INSERT INTO design_verifications(token,orgId,orderId,customerEmail,sentAt) VALUES('secret-proof','shop','A','buyer@example.org','2026-03-02')`);
  const {archive}=await webReadiness({DB:w.DB});
  assert.equal(archive.counts.expenseCents,1500);
  assert.equal(archive.counts.receiptReferences,1);
  assert.equal(archive.counts.inProgress,1);
  assert.equal(archive.accounts[0].openingBalanceCents,2000);
  assert.equal(archive.accounts[0].lastReconciled,null);
  const {request,code}=await d.call("pair",{confirm:true});
  const online=await w.call("stage",{request,code,confirm:true,followUp:true});
  const {file,summary}=await w.call("export",{after:0});
  const input={file,code:online.code,confirm:summary.packageId};
  assert.deepEqual((await d.call("preview",input)).summary.archive,archive);
  assert.equal((await d.call("followUps")).tasks.length,0);
  await d.call("import",input);
  assert.ok((await d.call("import",input)).duplicate);
  const {tasks}=await d.call("followUps");
  assert.equal(tasks.length,2);
  assert.ok(!JSON.stringify({tasks,archive}).includes("secret"));
  const update={id:tasks[0].id,revision:0,owner:"Sam",due:"2027-01-01",disposition:"contacted"};
  await assert.rejects(d.call("updateFollowUp",{...update,due:"2027-02-30"}),/valid due/);
  await d.call("updateFollowUp",update);
  await assert.rejects(d.call("updateFollowUp",update),/changed/);
  assert.equal((await d.call("status")).pendingContacts,1);
}
async function replacements(){
  const w=await site("web"),d=await site("desktop");
  w.run(shop+sale("A","2026-03-01")+sale("B","2026-03-01")+`
    INSERT INTO design_verifications(token,orgId,orderId,customerEmail,sentAt,status) VALUES
    ('1','shop','A','old@example.org','2026-03-02','pending'),
    ('2','shop','A','new@example.org','2026-03-02','approved'),
    ('3','shop','B','old@example.org','2026-03-02','pending'),
    ('4','shop','B','current@example.org','2026-03-02','pending'),
    ('5','shop','B','early@example.org','2026-03-01','approved')`);
  w.run("UPDATE design_verifications SET customerName='Current' WHERE token='4'");
  const review=await webReadiness({DB:w.DB});
  assert.equal(review.counts.pendingProofs,1);
  assert.deepEqual(review.links,[{kind:"proof",id:"B",customer:"Current"}]);
  assert.equal(review.totals.proofs,5);
  const {request,code}=await d.call("pair",{confirm:true});
  const online=await w.call("stage",{request,code,confirm:true,followUp:true});
  const {file,summary}=await w.call("export",{after:0});
  const input={file,code:online.code,confirm:summary.packageId};
  let {cursor}=await d.call("import",input);
  const warnings=[];
  for(let page=0;page<10;page++) {
    const next=await w.call("export",{after:cursor,size:1});
    const params={file:next.file,confirm:next.summary.packageId};
    const result=await d.call("import",params);
    warnings.push(...result.summary.warnings);
    assert.ok((await d.call("import",params)).duplicate);
    cursor=result.cursor;
    if(!next.summary.more) break;
  }
  assert.equal(warnings.filter(w=>w.includes("pending proof")).length,1);
  assert.equal(d.one("SELECT COUNT(*) n FROM design_verifications").n,5);
  assert.deepEqual((await d.call("followUps")).tasks.map(t=>t.ref),["B"]);
  assert.deepEqual(d.DB.q("SELECT orderId FROM exchange_requests WHERE message LIKE '%pending proof%'"),[{orderId:"B"}]);
}
async function closed(){
  const w=await site("web"),d=await site("desktop");
  w.run(shop+sale("A","2026-02-01")+`INSERT INTO order_payments(orderId,method,amountCents,receivedAt,externalRef)
    VALUES('A','card',500,'2026-02-02','pi_1')`);
  const {request,code}=await d.call("pair",{confirm:true});
  const online=await w.call("pair",{request,code,confirm:true});
  const first=await w.call("export",{after:0});
  const {cursor}=await d.call("import",{file:first.file,code:online.code,confirm:first.summary.packageId});
  d.run("INSERT INTO closed_periods(month,closedAt) VALUES('2026-02','t')");
  w.run("UPDATE order_payments SET feeCents=50;"+sale("B","2026-04-02"));
  const second=await w.call("export",{after:cursor});
  const input={file:second.file,confirm:second.summary.packageId};
  await assert.rejects(d.call("import",input),/closed period/);
  const state=await d.call("status"),hold=state.health.hold;
  assert.equal(state.cursor,cursor);
  assert.equal(hold.ref,"A");
  assert.equal(hold.month,"2026-02");
  assert.equal(hold.pending,2);
  assert.ok(!d.one("SELECT 1 FROM orders WHERE orderId='B'"));
  const assign={id:hold.id,owner:"Bookkeeper"};
  await assert.rejects(d.call("reviewPeriod",{...assign,confirm:true}),/reopen/);
  await d.call("reviewPeriod",assign);
  d.run("DELETE FROM closed_periods");
  await assert.rejects(d.call("import",input),/Website connection/);
  const pending=(await d.call("status")).health.hold;
  await d.call("reviewPeriod",{id:pending.id,owner:pending.owner,confirm:true});
  const posted=await d.call("import",input);
  assert.equal(posted.summary.periodReview.approvedBy,"Owner");
  assert.ok((await d.call("import",input)).duplicate);
  assert.equal(d.one("SELECT COUNT(*) n FROM orders").n,2);
  assert.deepEqual(d.one("SELECT feeCents,receivedAt FROM order_payments"),{feeCents:50,receivedAt:"2026-02-02"});
  assert.ok(!(await d.call("status")).health.hold);
}
(async()=>{await archive();await replacements();await closed();console.log("Archive inventory, contact tasks and closed-period retry passed");})()
  .catch(e=>{console.error(e);process.exitCode=1;});
