// Exercise the browser grant and desktop requests against separate SQLite installations.
const assert=require("node:assert/strict"), fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {seedSession}=require("./testlib/platform-db");
const {requireAdmin,setUserPassword}=require("./functions/_lib/adminAuth.js");
const {exchange}=require("./functions/_lib/exchange.js");
const {webApproval,desktopApproval,guidedCall,approvalTransport}=require("./functions/_lib/hybridApproval.js");
const origin="https://admin.example.com", password="local test for approval";
const cookie="sess_"+"a".repeat(48), setup="local approval test setup";
async function site(EDITION){
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return {DB,EDITION,PROXY_ADMIN_PASSPHRASE:setup,SIGNING_SECRET:setup};
}
async function admin(w) {
  const user=await seedSession(w.DB,cookie,new Date(Date.now()+3600000).toISOString());
  await setUserPassword(w,user,password);
  const req=new Request(origin+"/api/orders",{method:"POST",headers:{Origin:origin,Cookie:"__Host-odd_admin="+cookie,"CF-Connecting-IP":"203.0.113.9"}});
  const denied=await requireAdmin(w,{kind:"admin"},"",req,"denied","admin");
  assert.ok(!denied,denied && await denied.text());
  return req;
}
const {guidedDesktop,guidedWeb}=require("./functions/_lib/hybridGuided.js");
const {transport}=require("./functions/_lib/exchange.js");
const sale=id=>`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod)
 VALUES('${id}','shop','Buyer','','2026-03-03',500,500,'Pay later');
 INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
 VALUES('${id}','shop','Tee','shirt',1,500,500);`;
function files(){
  const data=new Map();
  return {data,put:async(k,v)=>data.set(k,v),get:async k=>data.has(k)?{size:data.get(k).byteLength,arrayBuffer:async()=>data.get(k)}:null};
}
const {onRequestPost}=require("./functions/api/stripe-webhook.js");
const {createHmac}=require("node:crypto");
const delivery=async(w,type,object)=>{
  const t=Math.floor(Date.now()/1000);
  const payload=JSON.stringify({id:"evt_"+object.id,type,created:t,data:{object}});
  const secret="whsec_local";
  const sig=createHmac("sha256",secret).update(t+"."+payload).digest("hex");
  return onRequestPost({env:{...w,STRIPE_WEBHOOK_SECRET:secret,STRIPE_SECRET_KEY:"sk_test_sample"},
    request:new Request(origin+"/api/stripe-webhook",{method:"POST",body:payload,headers:{"stripe-signature":"t="+t+",v1="+sig}})});
};
async function run(cancel,automatic=false) {
  const w=await site("web"),d=await site("desktop"),req=await admin(w);
  w.DESIGNS=files();
  d.DESIGNS=files();
  const web=q=>w.DB._raw.exec(q), desk=q=>d.DB._raw.exec(q);
  const one=(s,sql)=>s.DB.q(sql)[0];
  web("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Sample shop','t','t');"+sale("A")+
    "INSERT INTO order_item_files(itemId,fileKey,fileName,fileExt,createdAt) VALUES(1,'order-files/1','tee.png','png','t')");
  web("UPDATE orders SET paymentMethod='Card',paid=1 WHERE orderId='A'; INSERT INTO order_payments(orderId,amountCents,method,receivedAt,externalRef) VALUES('A',500,'card','2026-03-03','pi_A')");
  web(sale("CASH")+`UPDATE orders SET paid=1 WHERE orderId='CASH';
    INSERT INTO order_payments(orderId,amountCents,method,receivedAt,accountId) VALUES
    ('CASH',250,'cash','2026-03-03',4),('CASH',250,'cash','2026-03-03',NULL)`);
  web(`INSERT INTO account_transfers(transferDate,fromAccountId,toAccountId,amountCents,externalRef,createdAt,updatedAt)
    SELECT '2026-03-02',id,1,200,'po_prior','t','t' FROM accounts WHERE type='stripe'`);
  web(`INSERT INTO products(orgId,productId,type,name,createdAt,updatedAt) VALUES('shop','tee','shirt','Shirt','t','t');
    INSERT INTO ready_to_ship(orgId,productId,quantity,updatedAt,avgCostCents) VALUES('shop','tee',5,'2026-03-02',250)`);
  const refund=()=>delivery(w,"charge.refunded",{id:"ch_A",payment_intent:"pi_A",metadata:{orderId:"A",orgId:"shop"}});
  const payout=()=>delivery(w,"payout.paid",{id:"po_A",amount:350});
  await w.DESIGNS.put("order-files/1",new Uint8Array([1,2,3]));
  let drop="",calls=0;
  global.fetch=async(url,opts)=>{
    if(String(url).startsWith("https://api.stripe.com/v1/refunds?"))
      return Response.json({data:[{id:"re_A",amount:150,status:"succeeded",created:Math.floor(Date.now()/1000)}]});
    const body=JSON.parse(opts.body);
    const result=body.op==="pull" ? await transport(w,body.file,body.compare) :
      await approvalTransport(w,body,origin,(op,f,id)=>guidedWeb(w,op,f,id));
    if(body.verb==="page") calls++;
    if(drop && (body.verb||body.op)===drop){drop="";throw Error("reply lost");}
    return Response.json({status:"ok",...result});
  };
  // Exercise polling and crash recovery with a deterministic two-step backup.
  let backupCalls=0;
  const transportStep=(env,op,args)=>op==="backup"?{ready:++backupCalls>1}:guidedCall(env,op,args);
  const call=(op,fields={})=>guidedDesktop(d,{op,...fields},"Owner",transportStep);
  await assert.rejects(call("guideConnect",{url:"http://localhost"}),/HTTPS/);
  assert.ok(!one(d,"SELECT 1 FROM exchange_pair"));
  if(automatic) {
    const first=await call("guideConnect",{url:origin});
    await assert.rejects(call("guideAbandon",{id:"wrong"}),/changed/);
    await call("guideAbandon",{id:first.id});
    assert.ok(!(await call("guideStatus")).approval.url);
    desk(`UPDATE accounts SET name='Drawer' WHERE id=4;
      UPDATE accounts SET name='Venmo one' WHERE id=3;
      INSERT INTO accounts(name,type,createdAt,updatedAt) VALUES('Venmo two','venmo','t','t')`);
  }
  const p=await call("guideConnect",{url:origin,device:"Office"});
  const token=new URL(p.url).searchParams.get("oddApproval");
  const {proposal}=await webApproval(w,{op:"approvalInfo",token},req);
  const backup={at:new Date(Date.now()-1000).toISOString(),bytes:1000,coverage:"database+files",verified:true};
  await webApproval(w,{op:"approvalGrant",token,code:p.code,scope:proposal.scope,confirm:true,password,backup},req);
  assert.ok((await desktopApproval(d,{op:"approvalPoll"})).approved);
  await assert.rejects(call("guidePractice"),/isolated/);
  await assert.rejects(call("guideAbandon",{id:p.id}),/changed/);
  d.HYBRID_WORKSPACE=JSON.stringify({active:true,backup});
  desk("SAVEPOINT original");
  async function advance(op,args,phase) {
    let s=(await call(op,args)).state;
    for(let i=0;i<30 && s.phase!==phase;i++) {
      assert.deepEqual(s.conflicts,[]);
      s=(await call("guideNext")).state;
    }
    assert.equal(s.phase,phase);
    return s;
  }
  if(automatic) web(sale("NET"));
  let state=(await call("guidePractice",automatic?{automatic}:{stock:true})).state;
  if(automatic) {
    assert.equal(state.phase,"backup");
    assert.equal((await call("guideNext")).state.phase,"backup");
    web("SAVEPOINT pay; UPDATE orders SET paid=0 WHERE orderId='A'; INSERT INTO checkout_sessions(orderId,sessionId,createdAt,expiresAt) VALUES('A','active','now',datetime('now','+1 hour'))");
    assert.ok((await call("guideNext")).state.waitingForCheckout);
    assert.equal((await call("guideNext")).state.checkoutId,"A");
    web("ROLLBACK TO pay; RELEASE pay");
  }
  // Customers and gift cards have been paged out, but the website is open.
  for(let i=0;i<20 && !one(d,"SELECT 1 FROM products");i++) state=(await call("guideNext")).state;
  assert.ok(one(d,"SELECT 1 FROM products"));
  assert.ok(!one(d,"SELECT 1 FROM orders"));
  if(automatic) web("UPDATE ready_to_ship SET quantity=4");
  web((automatic?"":sale("NET"))+`INSERT INTO customers(name,email,createdAt,updatedAt,allowNet30)
    VALUES('Buyer','first@example.com','t','t',1);
    UPDATE orders SET net30=1,customerId=1,paymentMethod='Net 30',poNumber='ABC',
      poAcceptedAt='2026-03-03',invoicedAt='2026-03-03',termsDays=30 WHERE orderId='NET';
    INSERT INTO estimates(number,orgId,customerId,status,createdAt,updatedAt,token)
      VALUES('Q9','shop',1,'accepted','t','t','sample-quote');
    INSERT INTO estimate_items(estimateId,kind,name,qty,unitPriceCents,lineTotalCents) VALUES(1,'custom','Tee',1,100,100);
    INSERT INTO gift_cards(code,last4,initialCents,balanceCents,createdAt)
      VALUES('ABCDEFGHJKLMNPQR','NPQR',1000,1000,'2026-03-03');
    INSERT INTO gift_card_ledger(cardId,kind,deltaCents,at) VALUES(1,'issue',1000,'2026-03-03')`);
  for(let i=0;i<30 && !one(d,"SELECT 1 FROM orders WHERE orderId='A'");i++)
    state=(await call("guideNext")).state;
  assert.equal(state.phase,"practice");
  assert.ok(!state.position);
  assert.equal(one(d,"SELECT accountId FROM order_payments WHERE id=3").accountId,4);
  for(let i=0;i<10 && !one(d,"SELECT 1 FROM ready_to_ship");i++) state=(await call("guideNext")).state;
  assert.equal(one(d,"SELECT quantity FROM ready_to_ship").quantity,automatic?4:5);
  assert.ok(!state.position);
  web(sale("B")+`UPDATE orders SET paymentMethod='Card',paid=1 WHERE orderId='B';
    UPDATE order_items SET productId='tee',fromStock=1 WHERE orderId='B';
    UPDATE ready_to_ship SET quantity=4;
    UPDATE orders SET trackingNumber='in transit',deliveredAt='2026-03-05' WHERE orderId='A';
    INSERT INTO order_payments(orderId,amountCents,method,receivedAt,externalRef)
    VALUES('B',500,'card','2026-03-04','pi_B')`);
  if(automatic) web(`UPDATE ready_to_ship SET quantity=5; UPDATE orders SET paymentMethod='Venmo' WHERE orderId='B';
    UPDATE order_payments SET method='venmo',externalRef='',accountId=3 WHERE orderId='B'`);
  for(let i=0;i<30 && !state.position;i++) state=(await call("guideNext")).state;
  assert.equal(state.phase,"practice");
  assert.ok(state.position);
  assert.ok(!one(d,"SELECT 1 FROM exchange_links WHERE kind='migration' AND remote='verified'"));
  if(automatic) {
    desk("SAVEPOINT mismatch; UPDATE orders SET trackingNumber='desktop change' WHERE orderId='A'");
    assert.match((await call("guideNext")).state.conflicts[0],/orders A/);
    await assert.rejects(call("guideFinish",{confirm:true,followUp:true}),/current step/);
    desk("ROLLBACK TO mismatch; RELEASE mismatch");
  }
  let trial=await advance("guideNext",{},"rehearsed");
  if(automatic) {
    assert.ok(trial.conflicts.some(c=>c.includes("Venmo")));
    assert.equal(trial.assignments.find(a=>a.name==="Venmo").choices.length,2);
    await assert.rejects(call("guideFinish",{confirm:true,followUp:true}),/Resolve/);
    trial=(await call("guideNext",{accounts:{"Cash on hand":4,Venmo:3}})).state;
    assert.deepEqual(trial.conflicts,[]);
    assert.equal(trial.accounts.Venmo,3);
  }
  assert.ok(trial.warnings.some(w=>w.includes("No source account for cash")));
  if(automatic) {
    assert.ok(trial.stock && trial.gifts);
    assert.equal(trial.reviewPages,0);
    assert.equal(trial.accounts["Cash on hand"],4);
    assert.equal(trial.report.counts.orders,4);
    assert.equal(trial.report.counts.shops,1);
    desk("UPDATE exchange_links SET local=json_set(local,'$.report.webBackup.at','2025-01-01T00:00:00Z') WHERE kind='guided' AND remote='state'");
    const renewCalls=backupCalls;
    const renewed=(await call("guideFinish",{confirm:true,followUp:true})).state;
    assert.equal(backupCalls,renewCalls+1);
    assert.ok(!renewed.finishApproved && renewed.report.ready);
    await assert.rejects(call("guideFinish",{confirm:true}),/Confirm/);
    assert.ok(!(await call("guideStatus")).state.finishApproved);
    trial=(await call("guideFinish",{confirm:true,followUp:true})).state;
    assert.ok((await call("guideStatus")).state.finishApproved);
  } else {
    assert.equal(trial.reviewPages,7);
    assert.ok(!one(d,"SELECT 1 FROM order_items WHERE orderId='NET'"));
    assert.ok(!one(d,"SELECT 1 FROM estimate_items"));
    assert.ok(!one(d,"SELECT 1 FROM gift_card_ledger"));
    // A totals-only discrepancy also requires explicit acknowledgment.
    desk("SAVEPOINT totals; UPDATE exchange_links SET local=json_set(local,'$.reviewPages',0) WHERE kind='guided' AND remote='state'");
    await assert.rejects(call("guideReview",{page:0}),/current practice/);
    assert.ok((await call("guideReview",{page:0,confirm:true})).state.confirmedTotals);
    await assert.rejects(call("guideReview",{page:0,confirm:true}),/current practice/);
    desk("ROLLBACK TO totals; RELEASE totals");
    for(const key of ["orders","entries","pieces","stockCostCents"])
      assert.ok(trial.totalDifferences.some(c=>c.field===key),key);
    await assert.rejects(call("guideReview",{page:2,confirm:true}),/current practice/);
    await assert.rejects(call("guideReview",{page:1}),/current practice/);
    const issues=[];
    for(let page=1;page<=trial.reviewPages;page++) {
      const current=(await call("guideStatus")).review;
      assert.equal(current.page,page);
      issues.push(...current.issues);
      trial=(await call("guideReview",{page,confirm:true})).state;
      await assert.rejects(call("guideReview",{page,confirm:true}),/current practice/);
    }
    assert.deepEqual(issues.filter(i=>i.dependency).map(i=>[i.ref,i.dependency]),
      [["NET","Net 30 customer"],["Q9","customer"],[1,"gift card"]]);
    assert.deepEqual(issues.find(i=>i.ref==="A").changes.map(c=>c.field),["tracking","delivered"]);
    assert.ok(issues.some(i=>i.ref==="B" && i.missing==="desktop"));
    assert.ok(issues.some(i=>i.area==="receipts" && i.ref===4));
    assert.deepEqual(issues.find(i=>i.area==="stock").changes,[{field:"quantity",web:4,desktop:5}]);
  }
  assert.equal((await call("guideStatus")).review,undefined);
  assert.ok(trial.report.ready);
  assert.equal(trial.totals.orders,2);
  assert.ok(!one(w,"SELECT 1 FROM exchange_stage"));
  assert.ok(!one(w,"SELECT 1 FROM exchange_feed"));

  await w.DESIGNS.put("order-files/1",new Uint8Array([4,5,6]));
  // Native workspace reset is independently exercised by test680_workspace.
  desk("ROLLBACK TO original");
  await d.DB.prepare("INSERT INTO exchange_links VALUES('guided','state',?,1)").bind(JSON.stringify({...trial,phase:"ready"})).run();
  if(automatic) {
    desk("SAVEPOINT unconfirmed; UPDATE exchange_links SET local=json_set(local,'$.finishApproved',0) WHERE kind='guided' AND remote='state'");
    await assert.rejects(call("guideNext"),/approve/);
    desk("ROLLBACK TO unconfirmed; RELEASE unconfirmed");
    web("SAVEPOINT checkout; INSERT INTO checkout_sessions(orderId,sessionId,createdAt,expiresAt) VALUES('NET','waiting','now',datetime('now','+1 hour'))");
    assert.ok((await call("guideNext")).state.waitingForCheckout);
    assert.equal((await call("guideNext")).state.checkoutId,"NET");
    assert.ok(!one(w,"SELECT 1 FROM exchange_stage"));
    desk("SAVEPOINT late; UPDATE exchange_links SET local=json_set(local,'$.finishAt',1) WHERE kind='guided' AND remote='state'");
    const late=(await call("guideNext")).state;
    assert.ok(!late.finishApproved && !late.waitingForCheckout && !late.report.ready);
    assert.ok(!one(w,"SELECT 1 FROM exchange_stage"));
    desk("ROLLBACK TO late; RELEASE late");
    web("ROLLBACK TO checkout; RELEASE checkout");
    web("UPDATE estimates SET status='cancelled' WHERE number='Q9'");
    const changed=(await call("guideNext")).state;
    assert.ok(!changed.finishApproved && changed.phase==="ready");
    assert.ok(!one(w,"SELECT 1 FROM exchange_stage"));
    await call("guideFinish",{confirm:true,followUp:true});
  } else await assert.rejects(call("guideCutover"),/approve/);
  drop="stage";
  await assert.rejects(automatic?call("guideNext"):call("guideCutover",{confirm:true,followUp:true}));
  assert.equal(one(w,"SELECT exported FROM exchange_stage").exported,0);
  await call("guideNext");
  if(cancel!=="before"){
    drop="page";
    await assert.rejects(call("guideNext"));
    assert.equal(one(w,"SELECT exported FROM exchange_stage").exported,1);
    assert.equal(one(d,"SELECT cursor FROM exchange_pair").cursor,0);
    await call("guideNext");
    assert.ok(one(d,"SELECT cursor FROM exchange_pair").cursor>0);
  }
  if(cancel) {
    await assert.rejects(call("guideCancel",{confirm:true}),/original/);
    await call("guideDiscard",{confirm:true});
    desk("ROLLBACK TO original; RELEASE original");
    delete d.HYBRID_WORKSPACE;
    drop="cancel";
    await assert.rejects(call("guideCancel",{confirm:true}));
    await call("guideCancel",{confirm:true});
    assert.ok(!one(w,"SELECT 1 FROM exchange_stage"));
    assert.ok(!one(w,"SELECT 1 FROM exchange_feed"));
    assert.ok(!one(d,"SELECT 1 FROM orders"));
    web(sale("reopened"));
    return;
  }
  for(const send of [refund,payout]) assert.equal((await send()).status,503);
  assert.equal((await exchange(w,{op:"status"})).deferred.length,2);
  assert.equal(one(w,"SELECT COUNT(*) n FROM stripe_events").n,0);
  // Missing links are still fatal once paused, with a useful order number.
  for(let i=0;i<20 && !one(d,"SELECT 1 FROM products");i++) await call("guideNext");
  desk("SAVEPOINT broken; DELETE FROM exchange_links WHERE kind='customer'");
  await assert.rejects(call("guideNext"),/Net 30 customer for order NET is missing/);
  assert.ok(!one(d,"SELECT 1 FROM orders WHERE orderId='NET'"));
  desk("ROLLBACK TO broken; RELEASE broken");
  // Two equal and opposite changes leave aggregate totals intact. Require
  // the keyed review to catch both before activation can be requested.
  await advance("guideNext",{},"checking");
  desk("SAVEPOINT altered; UPDATE exchange_pair SET applying=1; UPDATE orders SET totalCents=totalCents+CASE orderId WHEN 'A' THEN 1 ELSE -1 END WHERE orderId IN ('A','B'); UPDATE exchange_pair SET applying=0");
  const stopped=await call("guideNext");
  assert.equal(stopped.state.conflicts.length,2);
  assert.ok(stopped.state.conflicts.some(c=>c.includes("orders A")));
  assert.ok(stopped.state.conflicts.some(c=>c.includes("orders B")));
  await assert.rejects(call("guideActivate",{confirm:true}),/current step/);
  desk("ROLLBACK TO altered; RELEASE altered");
  const report=await advance("guideNext",{},"verified");
  assert.equal(report.totals.orders,4);
  if(automatic) assert.equal(one(d,"SELECT accountId FROM order_payments WHERE orderId='B'").accountId,3);
  assert.ok(one(d,"SELECT 1 FROM orders JOIN customers ON customers.id=orders.customerId WHERE orderId='NET' AND net30=1"));
  assert.ok(one(d,"SELECT 1 FROM estimates e JOIN estimate_items i ON i.estimateId=e.id WHERE e.number='Q9'"));
  assert.ok(one(d,"SELECT 1 FROM gift_card_ledger l JOIN gift_cards c ON c.id=l.cardId WHERE l.kind='issue' AND c.balanceCents=1000"));
  desk("SAVEPOINT drift; UPDATE orders SET trackingNumber='other' WHERE orderId='A'");
  const diff=await call("guideCompare",{position:{area:"orders"}});
  assert.equal(diff.issues[0].ref,"A");
  assert.equal(diff.issues[0].changes[0].field,"tracking");
  desk("ROLLBACK TO drift; RELEASE drift");
  assert.ok(calls>5);
  const key=one(d,"SELECT fileKey FROM order_item_files").fileKey;
  assert.deepEqual([...d.DESIGNS.data.get(key)],[4,5,6]);
  await assert.rejects(call("guideActivate"),automatic?/current step/:/confirm/);
  drop="pull";
  await assert.rejects(automatic?call("guideNext"):call("guideActivate",{confirm:true}),/could not reach/);
  await assert.rejects(call("guideDiscard",{confirm:true}),/activation/);
  assert.ok(!one(w,"SELECT 1 FROM exchange_stage"));
  web(sale("C"));
  assert.equal((await call("guideNext")).state.phase,"activated");
  assert.equal(one(d,"SELECT COUNT(*) n FROM orders").n,5);
  assert.ok(!one(w,"SELECT 1 FROM exchange_links WHERE kind='guidedApproval'"));
  assert.equal(one(d,"SELECT minutes FROM exchange_pair").minutes,5);
  delete d.HYBRID_WORKSPACE;
  for(const send of [refund,payout]){
    assert.equal((await send()).status,200);
    assert.equal((await (await send()).json()).duplicate,true);
  }
  assert.equal((await exchange(w,{op:"status"})).deferred.length,0);
  await exchange(d,{op:"sync"},"Owner");
  await exchange(d,{op:"sync"},"Owner");
  const comparison=await exchange(d,{op:"compare"},"Owner");
  assert.deepEqual(comparison.issues,[]);
  web("SAVEPOINT many");
  for(let i=0;i<102;i++) web(sale("missing"+String(i).padStart(3,"0")));
  let position={},missing=[];
  for(let i=0;i<6 && position;i++){
    const result=await exchange(d,{op:"compare",position},"Owner");
    missing.push(...result.issues);
    position=result.next;
  }
  assert.equal(position,null);
  assert.ok(missing.every(row=>row.missing==="desktop"));
  assert.equal(new Set(missing.map(row=>row.ref)).size,102);
  assert.equal(missing.length,102);
  web("ROLLBACK TO many; RELEASE many");
  for(const side of [w,d]) {
    assert.deepEqual(one(side,"SELECT COUNT(*) n,SUM(amountCents) amount FROM order_payments WHERE externalRef='re_A'"),{n:1,amount:-150});
    assert.deepEqual(one(side,"SELECT COUNT(*) n,SUM(amountCents) amount FROM account_transfers WHERE externalRef='po_A'"),{n:1,amount:350});
  }
}
(async()=>{
  const orig=global.fetch;
  try { for(const cancel of [false,"before","after"]) await run(cancel); await run(false,true); }
  finally { global.fetch=orig; }
  console.log("Guided practice, live sales, artwork, resume, rollback and lost activation: true");
})().catch(e=>{ console.error(e);process.exitCode=1; });
