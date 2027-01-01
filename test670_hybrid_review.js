// Regression cases for paired web and desktop installations. Real SQL and crypto.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {createD1}=require("./testlib/d1-shim");
const {budgetShop}=require("./testlib/budget-shop");
const {exchange,transport}=require("./functions/_lib/exchange.js");
const {desktopOwns}=require("./functions/_lib/exchangePolicy.js");
const {ACTION_PERM}=require("./functions/_lib/permissions.js");
const {voidOrder, getPublicCatalogMeta}=require("./functions/_lib/db.js");
const {runDailyDigest}=require("./functions/api/daily-digest.js");
async function site(EDITION) {
  const DB=await createD1(), files=new Map();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  const env={DB,EDITION,DESIGNS:{
    async get(key){ const data=files.get(key); return data && {size:data.length,arrayBuffer:async()=>data}; },
    async put(key,data){files.set(key,data);}
  }};
  return {env,files,sql:s=>DB._raw.exec(s),one:s=>DB.q(s)[0],call:(op,args={})=>exchange(env,{op,...args},"Owner")};
}
(async()=>{
  for (const a of ["voidOrder","bulkVoidOrders","getStaleUnpaidOrders","cancelLineItem","bulkCancelLineItems","priceDecoration","getDiscountRules"])
    assert.equal(desktopOwns(a,ACTION_PERM[a]),false,a);
  for (const a of ["editOrder","createEstimate","sendDesignVerification","recordRefund"])
    assert.equal(desktopOwns(a,ACTION_PERM[a]),true,a);
  const local=await site("desktop"), web=await site("web");
  const desktop=await local.call("pair",{confirm:true});
  const pair=()=>web.call("pair",{...desktop,confirm:true});
  web.sql(`INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('club','club','Store','t','t');
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('A','club','Alex','','2026-04-01');
    INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('A','club','Tee','shirt',1,500,500);
    INSERT INTO design_verifications(token,orderId,orgId,customerEmail,sentAt) VALUES('proof','A','club','a@example.org','t');`);
  await assert.rejects(pair(),/pending design approvals including order A/);
  web.sql(`INSERT INTO design_verifications(token,orderId,orgId,customerEmail,sentAt,status) VALUES('replacement','A','club','a@example.org','t','approved');
    INSERT INTO customers(createdAt,updatedAt) VALUES('t','t');
    INSERT INTO estimates(number,orgId,customerId,status,createdAt,updatedAt) VALUES('Q','club',1,'sent','t','t');`);
  await assert.rejects(pair(),/open quotes including Q/);
  assert.equal((await web.call("status")).paired,false);
  web.sql("UPDATE estimates SET status='cancelled'");
  const online=await pair();
  assert.equal((await getPublicCatalogMeta(web.env.DB)).hybridWeb,true);
  const first=await web.call("export",{after:0});
  await local.call("import",{file:first.file,code:online.code,confirm:first.summary.packageId});
  local.sql("UPDATE orders SET totalWeightOz=41,shippingMethod='Parcel',deliveryLabel='Pickup',rushRequested=1,largeOrderCents=50");
  await local.call("connect",{url:"https://admin.example.org",minutes:5});
  const oldFetch=global.fetch, sync=()=>local.call("sync");
  global.fetch=async(_,opts)=>Response.json(await transport(web.env,JSON.parse(opts.body).file));
  try {
    web.sql("UPDATE orders SET paid=1,paidForWork=1");
    await sync();
    assert.deepEqual(local.one("SELECT paid,totalWeightOz,shippingMethod,deliveryLabel,largeOrderCents FROM orders"),
      {paid:1,totalWeightOz:41,shippingMethod:"Parcel",deliveryLabel:"Pickup",largeOrderCents:50});
    await voidOrder(web.env.DB,"A","Abandoned checkout");
    await sync();
    assert.equal(local.one("SELECT voidReason FROM orders").voidReason,"Abandoned checkout");
    for(const n of [1,2,3,4]) {
      web.sql(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('B${n}','club','Alex','','2026-04-01');
        INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('B${n}','club','Tee','shirt',1,500,500);
        INSERT INTO order_item_files(itemId,fileKey,fileName,fileExt,uploadedBy,createdAt)
          VALUES(${n+1},'order-files/sample${n}.png','sample.png','png','customer','t');`);
      web.files.set("order-files/sample"+n+".png",new Uint8Array((n===4?10:3)*1024*1024));
    }
    assert.equal((await sync()).summary.newOrders,2);
    assert.equal((await sync()).summary.newOrders,1);
    const key="order-files/sample4.png", big=web.files.get(key);
    web.files.delete(key);
    await assert.rejects(sync(),/attachment is unavailable/);
    web.files.set(key,big);
    assert.equal((await sync()).summary.newOrders,1);
    assert.equal((await sync()).more,false);
    assert.equal(local.files.size,4);
    assert.ok([...local.files.values()].some(b=>b.length===big.length));
    // A two-line order must be complete before staff can act on it. Exercise
    // a missing page, replay, and resuming on the other transport.
    async function multiple(id,sizes,automatic) {
      web.sql(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('${id}','club','Alex','','2026-04-02')`);
      for (const [i,mb] of sizes.entries()) {
        const path="order-files/"+id+i+".png";
        web.sql(`INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('${id}','club','Tee','shirt',1,500,500);
          INSERT INTO order_item_files(itemId,fileKey,fileName,fileExt,uploadedBy,createdAt)
          VALUES((SELECT MAX(id) FROM order_items),'${path}','${id}${i}.png','png','customer','t');`);
        web.files.set(path,new Uint8Array(mb*1024*1024).fill(i+1));
      }
      if (id==="MULTI6") {
        // A site already paired under 0142 has only the order in its feed.
        web.sql("DELETE FROM exchange_feed WHERE kind='artwork'; DROP VIEW exchange_extra_files");
        web.env.DB.execFile(fs.readFileSync("migrations/0143_exchange_artwork.sql","utf8"));
      }
      const after=(await local.call("status")).cursor;
      const stage=await web.call("export",{after,size:1});
      assert.equal(stage.summary.artworkOnly,true);
      assert.equal(stage.summary.more,true);
      const final=await web.call("export",{after:stage.summary.through,size:1});
      await assert.rejects(local.call("preview",final),/position/);
      const importFile=x=>local.call("import",{file:x.file,confirm:x.summary.packageId});
      if(automatic) await sync(); else await importFile(stage);
      assert.ok((await importFile(stage)).duplicate);
      assert.equal(local.one(`SELECT COUNT(*) n FROM orders WHERE orderId='${id}'`).n,0);
      if(automatic) await importFile(final); else await sync();
      assert.ok((await importFile(final)).duplicate);
      const keys=local.env.DB.q(`SELECT f.fileKey FROM order_item_files f JOIN order_items i ON i.id=f.itemId WHERE i.orderId='${id}' ORDER BY i.id`);
      assert.deepEqual(keys.map(k=>local.files.get(k.fileKey).length),sizes.map(n=>n*1024*1024));
      assert.deepEqual(keys.map(k=>local.files.get(k.fileKey)[0]),[1,2]);
      assert.equal(local.one("SELECT COUNT(*) n FROM exchange_links WHERE kind='artwork'").n,0);
    }
    await multiple("MULTI6",[6,6],false);
    await multiple("MULTI10",[7,10],true);
    web.sql("INSERT INTO order_payments(orderId,amountCents,receivedAt,externalRef,method,feeCents,accountId) VALUES('MULTI6',1000,'2026-04-03','pi_later','card',30,5)");
    assert.equal((await sync()).summary.newPayments,1);
    assert.equal((await sync()).more,false);
  } finally {global.fetch=oldFetch;}
  // Before pairing, staff could attach files up to 20 MiB. Include a
  // standalone file, an extra file beside customer artwork, and small pairs.
  let source=await site("web"), target=await site("desktop");
  source.sql("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('s','s','Shop','t','t')");
  function artwork(id,sizes) {
    source.sql(`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('${id}','s','Sam','','2026-05-02')`);
    sizes.forEach((size,i)=>{
      const path="order-files/"+id+i+".png";
      source.sql(`INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('${id}','s','Tee','shirt',1,500,500);
        INSERT INTO order_item_files(itemId,fileKey,fileName,fileExt,uploadedBy,createdAt)
        VALUES((SELECT MAX(id) FROM order_items),'${path}','${id}${i}.png','png','${size===10?"customer":"admin"}','t')`);
      source.files.set(path,new Uint8Array(size*1024*1024).fill(i+1));
    });
  }
  for(let i=0;i<20;i++) artwork("SMALL"+i,[1/64,1/64]);
  const enroll=async (src,dst)=>{
    const req=await dst.call("pair",{confirm:true});
    return src.call("pair",{...req,confirm:true});
  };
  let identity=await enroll(source,target);
  let pos=0, pages=0;
  async function page(size=25) {
    const x=await source.call("export",{after:pos,size});
    const args={file:x.file,code:identity.code,confirm:x.summary.packageId};
    if (x.file.artwork) {
      assert.ok(JSON.stringify(x.file).length<=30*1024*1024);
      await assert.rejects(target.call("import",{...args,file:{...x.file,artwork:x.file.artwork.slice(4)}}));
      assert.equal((await target.call("status")).cursor,pos);
    }
    pos=(await target.call("import",args)).cursor;
    pages++;
    return x.summary;
  }
  assert.equal((await page()).shops,1);
  assert.equal((await page()).files,20);
  assert.equal((await page()).orders,20);
  assert.equal(target.one("SELECT COUNT(*) n FROM orders").n,20);
  assert.equal(target.files.size,40);
  console.log("20 two-file orders transferred in "+pages+" pages");
  source=await site("web");
  target=await site("desktop");
  source.sql("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('s','s','Shop','t','t')");
  artwork("STAFF20",[20]);
  artwork("MIXED",[10,13]);
  artwork("STAFF13",[13]);
  identity=await enroll(source,target);
  pos=0;
  assert.equal((await page()).shops,1);
  const path="order-files/MIXED1.png", valid=source.files.get(path);
  source.files.set(path,{length:21*1024*1024});
  await assert.rejects(source.call("export",{after:pos}),/order MIXED exceeds/);
  source.files.set(path,valid);
  assert.equal((await page()).artworkOnly,true);
  assert.equal((await page(1)).orders,1);
  assert.equal((await page()).orders,1);
  assert.equal((await page()).more,false);
  assert.deepEqual([...target.files.values()].filter(f=>f.length>1024*1024).map(f=>f.length/1024/1024).sort((a,b)=>a-b),[10,13,13,20]);
  const shop=await budgetShop({products:4});
  shop.d1._raw.exec("DELETE FROM ready_to_ship");
  const ask=(op,data)=>shop.admin({action:"hybridExchange",op,...data});
  const receiver=await site("desktop"), request=await receiver.call("pair",{confirm:true});
  const paired=await ask("pair",{...request,confirm:true});
  assert.equal(paired.status,200);
  const order=shop.order(1,{paymentMethod:"Card",items:[shop.line(0)]});
  assert.equal((await shop.shop(order)).status,200);
  const transfer=async after=>{
    const {body}=await ask("export",{after});
    return receiver.call("import",{file:body.file,code:paired.body.code,confirm:body.summary.packageId});
  };
  const before=await transfer(0);
  const sheetRow=shop.d1.q("SELECT id FROM order_items")[0].id;
  const cancel=await shop.admin({action:"cancelLineItem",sheetRow,org:"club",reason:"Customer request"});
  assert.equal(cancel.status,200,cancel.body.message);
  const result=await transfer(before.cursor);
  assert.match(result.summary.warnings[0],/cancelled online/);
  assert.equal(receiver.one("SELECT discountTaxCents FROM orders").discountTaxCents,shop.d1.q("SELECT discountTaxCents FROM orders")[0].discountTaxCents);
  assert.equal(receiver.one("SELECT cancelReason FROM order_items").cancelReason,"Customer request");
  const {recordSystemIssue}=await import("./functions/_lib/db.js");
  await recordSystemIssue(shop.env.DB,"test","Review web mail failure");
  const sent=shop.mail.length;
  const response=await runDailyDigest(shop.env,"scheduled");
  const summary=await response.json();
  assert.equal(summary.sent,true,JSON.stringify(summary));
  assert.equal(summary.orders,1);
  assert.ok(shop.mail.length>sent);
  assert.match(JSON.stringify(shop.mail.slice(sent)),/Review web mail failure/);
  console.log("Paired cutover, artwork paging, local edits, cancellation, void and web notices: true");
})().catch(e=>{console.error(String(e).slice(0,400),e.stack?.split("\n").filter(l=>l.includes("test670")));process.exitCode=1;});
