const assert=require("node:assert/strict");
const fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {exchange,feedPage}=require("./functions/_lib/exchange.js");
const {webReadiness}=require("./functions/_lib/hybridReadiness.js");
const {recoveryStep}=require("./functions/_lib/hybridRecovery.js");
const {checkCapacity}=require("./functions/_lib/hybridCapacity.js");

async function site(EDITION) {
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  const env={DB,EDITION};
  return {DB,env,run:q=>DB._raw.exec(q),one:q=>DB.q(q)[0],call:(op,args={})=>exchange(env,{op,...args},"Owner")};
}
const shop="INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Shop','t','t');";
const sales=(first,last)=>`
  WITH RECURSIVE s(n) AS (VALUES(${first}) UNION ALL SELECT n+1 FROM s WHERE n<${last})
  INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents)
    SELECT 'Sale'||n,'shop','Buyer','','2026-01-01',100,100 FROM s;
  INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
    SELECT orderId,'shop','Tee','shirt',1,100,100 FROM orders WHERE rowid>=${first};`;
async function args(d) {
  const {request,code}=await d.call("pair",{confirm:true});
  return {request,code,confirm:true,followUp:true};
}
async function guard() {
  const w=await site("web"), a=await args(await site("desktop"));
  w.run(shop+sales(1,2));
  // Cross the write threshold solely through non-order data in the gap
  // between the preflight and the actual pairing transaction.
  const batch=w.DB.batch.bind(w.DB);
  w.DB.batch=statements=>{
    w.run(`WITH RECURSIVE s(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM s WHERE n<10000)
      INSERT INTO products(orgId,productId,name,type,createdAt,updatedAt) SELECT 'shop','p'||n,'Tee','shirt','t','t' FROM s`);
    return batch(statements);
  };
  await assert.rejects(w.call("stage",a),/Free plan safety budget/);
  w.DB.batch=batch;
  const blocked=/Free plan safety budget/;
  for(const op of ["assess","plan","pair","stage"])
    await assert.rejects(w.call(op,{...a,HYBRID_MIGRATION_PLAN:"paid"}),blocked);
  await assert.rejects(webReadiness(w.env),blocked);
  await assert.rejects(recoveryStep(w.env,{identity:{origin:"https://admin.example.org"},recovery:{}}),blocked);
  for(const table of ["exchange_feed","exchange_pair","exchange_stage","exchange_links"])
    assert.equal(w.one("SELECT count(*) n FROM "+table).n,0);
  w.run(sales(3,3));
  assert.equal(w.one("SELECT COUNT(*) n FROM orders").n,3);
  await checkCapacity(w.DB,{WORKERS_PLAN:" Paid "});
  await checkCapacity(w.DB,{HYBRID_MIGRATION_PLAN:"Paid "});
  await assert.rejects(checkCapacity(w.DB,{WORKERS_PLAN:"paid",HYBRID_MIGRATION_PLAN:"free"}),blocked);
  w.env.WORKERS_PLAN=" Paid ";
  assert.equal((await webReadiness(w.env)).totals.orders,3);
  assert.ok((await w.call("stage",a)).staged);
  await w.call("cancelStage",{confirm:true});
  w.run("DELETE FROM products;"+sales(4,3000)+`
    INSERT INTO customers(id,name,createdAt,updatedAt) SELECT rowid,'Buyer','t','t' FROM orders;
    UPDATE orders SET customerId=rowid;
    INSERT INTO checkout_sessions SELECT orderId,'cs_'||orderId,100,'2026-01-01','2026-01-02' FROM orders;
    INSERT INTO order_payments(orderId,amountCents,method,receivedAt) SELECT orderId,100,'card','2026-01-01' FROM orders`);
  await checkCapacity(w.DB,{});
  delete w.env.WORKERS_PLAN;
  assert.ok((await w.call("stage",a)).staged);
  await w.call("cancelStage",{confirm:true});
  w.run(sales(3001,10001));
  await assert.rejects(checkCapacity(w.DB,{}),blocked);
}
async function resume() {
  const w=await site("web"),d=await site("desktop"),a=await args(d);
  w.run(shop+sales(1,130)+`
    UPDATE orders SET isTest=1 WHERE orderId='Sale4';
    INSERT INTO order_payments(orderId,amountCents,method,kind,receivedAt,externalRef)
      VALUES('Sale1',100,'card','payment','2026-01-01','pi_test'),
            ('Sale1',-25,'card','refund','2026-01-02','re_test')`);
  await w.call("plan",a);
  w.run(sales(131,131));
  const source=await w.call("stage",a);
  const packs=w.DB.q("SELECT seq,ref FROM exchange_feed WHERE kind='orderPack' ORDER BY seq");
  assert.deepEqual(packs.map(p=>JSON.parse(p.ref).length),[64,64,2]);
  const first=packs[0].seq-64;
  const expected=w.DB.q("SELECT orderId FROM orders WHERE isTest=0 ORDER BY rowid").map(o=>o.orderId);
  for(let i=0;i<expected.length;i++) {
    const page=await feedPage(w.DB,first+i,51);
    assert.deepEqual(page.filter(c=>c.kind==="order").map(c=>c.ref),expected.slice(i,i+51));
    assert.equal(page[0].seq,first+i+1);
  }
  assert.throws(()=>w.run(sales(132,132)),/migration in progress/);
  let after=0;
  for(let i=0;i<30;i++) {
    const size=[19,50,1,25][i%4];
    const page=await w.call("export",{after,size});
    const {file,summary}=await w.call("export",{after,size});
    assert.equal(summary.through,page.summary.through);
    const input={file,code:source.code,confirm:summary.packageId};
    const result=await d.call("import",input);
    assert.ok((await d.call("import",input)).duplicate);
    after=result.cursor;
    const accepted=await w.call("accept",{file:(await d.call("return",{after:0})).file});
    if(!summary.more) break;
    assert.ok(accepted.pending);
  }
  assert.equal((await w.call("status")).staged,false);
  assert.equal(w.one("SELECT 1 FROM exchange_feed WHERE kind='orderPack'"),undefined);
  assert.deepEqual(d.DB.q("SELECT orderId FROM orders ORDER BY orderId").map(o=>o.orderId),expected.sort());
  assert.equal(d.one("SELECT SUM(amountCents) cents FROM order_payments").cents,75);
  w.run(sales(132,132));
  assert.ok(w.one("SELECT 1 FROM exchange_feed WHERE kind='order' AND ref='Sale132' AND seq>"+after));
}
(async()=>{await guard(); await resume(); console.log("Capacity rollback, packed pages, retries and live handoff passed");})()
  .catch(e=>{console.error(e);process.exitCode=1;});
