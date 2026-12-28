const assert=require("node:assert/strict");
const fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {exchange,transport,sealGiftRequest}=require("./functions/_lib/exchange.js");
const {addOrderPayment,exchangeSide,insertOrder}=require("./functions/_lib/db.js");
async function site(EDITION) {
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  const env={DB,EDITION};
  return {DB,env,run:q=>DB._raw.exec(q),one:q=>DB.q(q)[0],call:(op,args={})=>exchange(env,{op,...args},"Admin")};
}
const data=`
INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Test','t','t');
INSERT INTO products(orgId,productId,type,name,createdAt,updatedAt) VALUES('shop','tee','shirt','Shirt','t','t');
INSERT INTO customers(name,email,createdAt,updatedAt,allowNet30) VALUES('Test','sample@example.com','t','t',1);
INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,payOnDelivery,net30,customerId)
  VALUES('POD','shop','Customer','','2026-03-02',1500,1500,1,0,NULL),
        ('NET','shop','Customer','','2026-03-02',1500,1500,0,1,1);
UPDATE orders SET poNumber='ABC',poAcceptedAt='2026-03-02',invoicedAt='2026-03-05',termsDays=45 WHERE orderId='NET';
INSERT INTO order_items(orderId,orgId,productId,name,type,qty,unitPriceCents,lineTotalCents,fromStock)
 SELECT orderId,orgId,'tee','Tee','shirt',1,1500,1500,payOnDelivery FROM orders;
INSERT INTO gift_cards(code,last4,initialCents,balanceCents,createdAt) VALUES('ABCDEFGHJKLMNPQR','8901',1000,800,'2026-03-02');
INSERT INTO order_payments(orderId,amountCents,method,giftCardId,accountId,receivedAt)
  VALUES('NET',200,'other',1,NULL,'2026-03-03'),('NET',100,'cash',NULL,4,'2026-03-03');
INSERT INTO gift_card_ledger(cardId,kind,deltaCents,at) VALUES(1,'issue',1000,'2026-03-02');
INSERT INTO gift_card_ledger(cardId,kind,deltaCents,at,orderId,paymentId) VALUES(1,'redeem',-200,'2026-03-03','NET',1);
INSERT INTO ready_to_ship(orgId,productId,quantity,updatedAt,avgCostCents) VALUES('shop','tee',5,'2026-03-02',250);
INSERT INTO estimates(number,orgId,customerId,status,createdAt,updatedAt,token) VALUES('Q1','shop',1,'accepted','t','t','secret-quote');
INSERT INTO estimate_items(estimateId,kind,name,unitPriceCents,lineTotalCents) VALUES(1,'custom','Tee',100,100);
INSERT INTO design_verifications(token,orgId,orderId,customerEmail,sentAt) VALUES('secret-proof','shop','POD','sample@example.com','2026-03-02');`;
async function migrate(connected) {
  const w=await site("web"),d=await site("desktop");
  w.run(data);
  d.run("INSERT INTO gift_cards(code,last4,initialCents,balanceCents,createdAt) VALUES('LOCAL','0000',500,500,'t'); UPDATE accounts SET name='Till' WHERE id=4");
  w.run("UPDATE gift_cards SET sourceOrderId='SALE1'; UPDATE order_payments SET id=id+40; UPDATE gift_card_ledger SET paymentId=paymentId+40");
  // A test sale spent real stored value. Preserve that liability change and
  // the original quote without creating a desktop order or payment for it.
  w.run(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,isTest)
      VALUES('TEST-SALE','shop','Example','','2026-03-04',1);
    INSERT INTO order_payments(orderId,amountCents,method,giftCardId,receivedAt)
      VALUES('TEST-SALE',100,'other',1,'2026-03-04');
    INSERT INTO gift_card_ledger(cardId,kind,deltaCents,at,orderId,paymentId)
      VALUES(1,'redeem',-100,'2026-03-04','TEST-SALE',last_insert_rowid());
    UPDATE gift_cards SET initialCents=1100;
    UPDATE gift_card_ledger SET deltaCents=1100 WHERE kind='issue';
    UPDATE estimates SET orderId='TEST-SALE'`);
  const a=await w.call("assess");
  for(const key of ["deliveryOrders","termsOrders","openQuotes","pendingProofs","giftCards","outstandingCards","giftPayments"])
    assert.equal(a.counts[key],1,key);
  assert.equal(a.totals.liabilityCents,800);
  assert.equal(a.totals.outstandingCents,2700);
  const pairing=await d.call("pair",{confirm:true});
  const args={request:pairing.request,code:pairing.code,confirm:true,followUp:true,gifts:true,stock:true};
  await assert.rejects(w.call("stage",{...args,followUp:false}),/follow-up/);
  w.run("INSERT INTO checkout_sessions VALUES('POD','cs_test',1500,'2026-01-01','2099-01-01')");
  await assert.rejects(w.call("stage",args),/active card checkout/);
  w.run("UPDATE checkout_sessions SET expiresAt='2000-01-02'");
  w.run("INSERT INTO ready_to_ship(orgId,productId,quantity,updatedAt) VALUES('gone','x',2,'t')");
  const bad=await w.call("plan",args);
  const issues=(await d.call("preview",{file:bad.file,code:bad.code})).summary.conflicts;
  assert.ok(issues.includes("Review stock for gone / x"));
  assert.ok((await w.call("assess")).conflicts.includes("Review stock for gone / x"));
  await assert.rejects(w.call("stage",args),/Review stock for gone/);
  assert.equal(w.one("SELECT COUNT(*) n FROM exchange_stage").n,0);
  w.run("DELETE FROM ready_to_ship WHERE orgId='gone'");
  d.run("INSERT INTO customers(name,email,company,createdAt,updatedAt) VALUES('Different','sample@example.com','Other','t','t')");
  const plan=await w.call("plan",args);
  const preview={file:plan.file,code:plan.code};
  const readiness=(await d.call("preview",preview)).summary;
  assert.equal(readiness.planning,true);
  assert.ok(readiness.conflicts.some(c=>c.includes("Customer email conflict for source customer #1")));
  d.run("UPDATE customers SET name='Test'");
  assert.ok((await d.call("preview",preview)).summary.conflicts.some(c=>c.includes("Customer email conflict")));
  d.run("UPDATE customers SET company=''");
  assert.ok(!(await d.call("preview",preview)).summary.conflicts.some(c=>c.includes("Customer email conflict")));
  await assert.rejects(d.call("import",preview),/preview only/);
  assert.equal((await w.call("status")).paired,false);
  await w.call("stage",args);
  await w.call("cancelStage",{confirm:true});
  assert.equal((await w.call("status")).paired,false);
  const source=await w.call("stage",args);
  assert.ok(source.staged);
  assert.equal(await exchangeSide(w.DB),"");
  assert.throws(()=>w.run("UPDATE orders SET paid=1"),/migration in progress/);
  for(const sql of ["INSERT INTO customers(createdAt,updatedAt) VALUES('t','t')","UPDATE customers SET name='Changed'","DELETE FROM customers"])
    assert.throws(()=>w.run(sql),/migration in progress/);
  const first=await w.call("export",{after:0});
  await assert.rejects(w.call("cancelStage",{confirm:true}),/already been issued/);
  const file={file:first.file,code:source.code,confirm:first.summary.packageId};
  d.run("INSERT INTO closed_periods(month,closedAt) VALUES('2026-03','t')");
  const {summary}=await d.call("preview",file);
  assert.equal(summary.conflicts.length,2);
  await assert.rejects(d.call("import",file),/Closed periods/);
  d.run("DELETE FROM closed_periods");
  const start=await d.call("import",{...file,accounts:{"Cash on hand":4}});
  let after=start.cursor;
  const receipt=async()=>w.call("accept",{file:(await d.call("return",{after:0})).file});
  assert.ok((await receipt()).pending);
  if(connected) {
    await d.call("connect",{url:"https://admin.example.com",minutes:5});
    const original=global.fetch;
    try {
      global.fetch=async(_,opts)=>Response.json(await transport(w.env,JSON.parse(opts.body).file));
      for(let i=0;i<30;i++) if(!(await d.call("sync")).more) break;
    } finally {global.fetch=original}
  } else {
    for(let i=0;i<30;i++) {
      const b=await w.call("export",{after,size:1});
      assert.equal(b.file.envelope[0],5);
      const params={file:b.file,confirm:b.summary.packageId};
      if(!b.summary.more) {
        d.run("UPDATE gift_cards SET balanceCents=balanceCents+1 WHERE id=2");
        await assert.rejects(d.call("import",params),/liabilityCents/);
        assert.equal((await d.call("status")).cursor,after);
        assert.ok((await receipt()).pending);
        d.run("UPDATE gift_cards SET balanceCents=balanceCents-1 WHERE id=2");
      }
      const preview=await d.call("preview",params);
      const posted=await d.call("import",params);
      assert.ok((await d.call("import",params)).duplicate);
      after=posted.cursor;
      if(!b.summary.more) {
        assert.ok(preview.summary.reconciled);
        break;
      }
    }
    assert.equal(await exchangeSide(w.DB),"");
    await receipt();
    assert.ok((await receipt()).duplicate);
  }
  assert.equal(await exchangeSide(w.DB),"web");
  assert.equal(w.one("SELECT quantity FROM ready_to_ship").quantity,0);
  assert.equal(d.one("SELECT quantity FROM ready_to_ship").quantity,5);
  assert.equal(d.one("SELECT qtyDelta FROM finished_goods_movements").qtyDelta,5);
  assert.equal(d.one("SELECT fromStock FROM order_items WHERE orderId='POD'").fromStock,1);
  assert.equal(d.one("SELECT token FROM estimates").token,null);
  assert.equal(d.one("SELECT orderId FROM estimates").orderId,null);
  assert.equal(d.one("SELECT COUNT(*) n FROM orders WHERE orderId='TEST-SALE'").n,0);
  assert.equal(d.one("SELECT COUNT(*) n FROM order_payments WHERE orderId='TEST-SALE'").n,0);
  assert.deepEqual(d.one("SELECT paymentId,orderId,cardId FROM gift_card_ledger WHERE deltaCents=-100"),{paymentId:null,orderId:"",cardId:2});
  assert.equal(d.one("SELECT SUM(deltaCents) n FROM gift_card_ledger").n,800);
  assert.equal(d.one("SELECT name FROM estimate_items").name,"Tee");
  assert.notEqual(d.one("SELECT token FROM design_verifications").token,"secret-proof");
  assert.equal(d.one("SELECT status FROM design_verifications").status,"pending");
  assert.equal(d.one("SELECT giftCardId FROM order_payments WHERE method='other'").giftCardId,2);
  assert.equal(d.one("SELECT cardId FROM gift_card_ledger").cardId,2);
  assert.equal(d.one("SELECT paymentId FROM gift_card_ledger WHERE kind='redeem'").paymentId,d.one("SELECT id FROM order_payments WHERE method='other'").id);
  const net=d.one("SELECT * FROM orders WHERE orderId='NET'");
  assert.equal(net.termsDays,45);
  assert.equal(net.poNumber,"ABC");
  assert.equal(net.invoicedAt,"2026-03-05");
  assert.equal(d.one("SELECT payOnDelivery FROM orders WHERE orderId='POD'").payOnDelivery,1);
  await addOrderPayment(d.DB,"NET",12,"balance","",{method:"cash"});
  assert.equal(d.one("SELECT paid FROM orders WHERE orderId='NET'").paid,1);
  await receipt();
  assert.equal(w.one("SELECT paid FROM orders WHERE orderId='NET'").paid,1);
  const before=w.one("SELECT quantity FROM exchange_availability");
  assert.equal(before.quantity,4);
  const code="ABCDEFGHJKLMNPQR";
  const sealed=await sealGiftRequest(w.DB,"NEW",code);
  assert.ok(sealed && !sealed.includes(code));
  const order={orderId:"NEW",orgId:"shop",customerName:"Customer",contact:"",paymentMethod:"Pay later",
    placedAt:"2026-04-01T12:00:00Z",subtotal:5,total:5,shippingCost:0};
  await insertOrder(w.DB,order,[{productId:"tee",type:"shirt",name:"Tee",unitPrice:5,qty:1,lineTotal:5,size:""}],{exchangeGift:sealed});
  const transfer=async()=>{
    const batch=await w.call("export",{after:(await d.call("status")).cursor});
    return d.call("import",{file:batch.file,confirm:batch.summary.packageId});
  };
  await transfer();
  await assert.rejects(d.call("applyGift",{id:"gift/NEW"}),/Confirm/);
  const apply=()=>d.call("applyGift",{id:"gift/NEW",confirm:true});
  assert.equal((await apply()).takenCents,500);
  await assert.rejects(apply(),/still open/);
  assert.equal(d.one("SELECT balanceCents FROM gift_cards WHERE id=2").balanceCents,300);
  assert.equal(d.one("SELECT paid FROM orders WHERE orderId='NEW'").paid,1);
  await receipt();
  assert.equal(w.one("SELECT paid FROM orders WHERE orderId='NEW'").paid,1);
  assert.equal(w.one("SELECT quantity FROM exchange_availability").quantity,3);
  w.run("UPDATE orders SET paid=0 WHERE orderId='NEW'");
  await transfer();
  assert.equal(d.one("SELECT COUNT(*) n FROM order_payments WHERE orderId='NEW'").n,1);
  assert.equal(d.one("SELECT COUNT(*) n FROM exchange_requests WHERE reviewedAt IS NULL AND orderId='NEW'").n,0);
  if(connected) {
    const original=global.fetch;
    const sale=id=>w.run(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod,paid)
      VALUES('${id}','shop','Customer','','2026-04-01',500,500,'Card',1);
      INSERT INTO order_items(orderId,orgId,productId,name,type,qty,unitPriceCents,lineTotalCents)
      VALUES('${id}','shop','tee','Tee','shirt',1,500,500);
      INSERT INTO order_payments(orderId,amountCents,method,receivedAt,externalRef) VALUES('${id}',500,'card','2026-04-01','pi_${id}');`);
    global.fetch=async(_,opts)=>Response.json(await transport(w.env,JSON.parse(opts.body).file));
    w.run("SAVEPOINT live");
    d.run("SAVEPOINT live");
    try {
      await d.call("sync");
      d.run("SAVEPOINT backup");
      for(const id of ["R1","R2","R3"]) {
        sale(id);
        await d.call("sync");
        await d.call("sync");
      }
      d.run("ROLLBACK TO backup; RELEASE backup");
      await assert.rejects(d.call("sync"),/desktop history/);
      assert.ok(!(await d.call("status")).stockRecovery);
      await transfer();
      assert.equal(d.one("SELECT COUNT(*) n FROM orders WHERE orderId IN ('R1','R2','R3')").n,3);
      await assert.rejects(d.call("sync"),/stock history/);
      const revision=(await d.call("status")).stockRecovery;
      const pub=()=>w.one("SELECT revision FROM exchange_links WHERE kind='publication'").revision;
      assert.equal(revision,pub());
      assert.ok(d.one("SELECT revision FROM exchange_links WHERE kind='snapshot'").revision<revision);
      const confirm=()=>d.call("recoverStock",{confirm:true,revision});
      await assert.rejects(d.call("recoverStock",{revision}),/Confirm/);
      await assert.rejects(d.call("recoverStock",{confirm:true,revision:revision-1}),/Confirm/);
      w.run("SAVEPOINT pending");
      sale("PENDING");
      await assert.rejects(confirm(),/remaining web pages/);
      w.run("ROLLBACK TO pending; RELEASE pending");
      assert.equal(pub(),revision);
      await assert.rejects(d.call("sync"),/stock history/);
      await confirm();
      assert.equal(pub(),revision+1);
      assert.equal(d.one("SELECT revision FROM exchange_links WHERE kind='snapshot'").revision,pub());
      assert.equal(w.one("SELECT COALESCE(SUM(quantity),0) n FROM exchange_availability").n,0);
      assert.ok(!(await d.call("status")).historyWarning);
      await assert.rejects(confirm(),/Confirm/);
      sale("NEXT");
      await d.call("sync");
      assert.ok(d.one("SELECT 1 FROM orders WHERE orderId='NEXT'"));
    } finally {
      global.fetch=original;
      for(const s of [w,d]) s.run("ROLLBACK TO live; RELEASE live");
    }
  }
  // Two paid orders compete for the same three pieces. Only one can reserve two.
  for(const id of ["SALE1","SALE2"]) {
    w.run(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod,paid)
      VALUES('${id}','shop','Customer','','2026-04-01',1000,1000,'Card',1);
      INSERT INTO order_items(orderId,orgId,productId,name,type,qty,unitPriceCents,lineTotalCents)
      VALUES('${id}','shop','tee','Tee','shirt',2,500,1000);
      INSERT INTO order_payments(orderId,amountCents,method,receivedAt,externalRef) VALUES('${id}',1000,'card','2026-04-01','pi_${id}');`);
  }
  await transfer();
  assert.equal(d.one("SELECT SUM(fromStock) n FROM order_items WHERE orderId LIKE 'SALE%'").n,1);
  await receipt();
  assert.equal(w.one("SELECT quantity FROM exchange_availability").quantity,1);
  w.run("INSERT INTO order_payments(orderId,method,kind,amountCents,receivedAt,externalRef) VALUES('SALE1','card','refund',-100,'2026-04-02','re_processor')");
  await transfer();
  assert.equal(d.one("SELECT balanceCents FROM gift_cards WHERE id=2").balanceCents,200);
  w.run("UPDATE order_payments SET voidedAt='2026-04-03' WHERE externalRef='re_processor'");
  await transfer();
  assert.equal(d.one("SELECT balanceCents FROM gift_cards WHERE id=2").balanceCents,300);
  // Stock snapshots use their own counter, independent of the order feed.
  d.run("SAVEPOINT stock_copy");
  d.run("UPDATE ready_to_ship SET quantity=quantity+2");
  await receipt();
  const published=w.one("SELECT quantity FROM exchange_availability").quantity;
  d.run("ROLLBACK TO stock_copy; RELEASE stock_copy");
  d.run("UPDATE ready_to_ship SET quantity=quantity+4");
  await assert.rejects(receipt(),/stock history/);
  assert.equal(w.one("SELECT quantity FROM exchange_availability").quantity,published);
  return {w,d};
}
(async()=>{
  await migrate(false);
  await migrate(true);
  console.log("Staged offline and connected migration, reconciliation and receipt activation: true");
})().catch(e=>{console.error(e);process.exitCode=1});
