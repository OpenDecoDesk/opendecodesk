// Two isolated databases. Real SQL, browser-compatible WebCrypto and local artwork.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createD1 } = require("./testlib/d1-shim");
const { exchange, transport } = require("./functions/_lib/exchange.js");
const { desktopOwns } = require("./functions/_lib/exchangePolicy.js");
const { ACTION_PERM } = require("./functions/_lib/permissions.js");
const { exchangeSide, getAccountantExport, createOrg, createProduct, updateProduct, globalProductPreview, getProductsByOrg } = require("./functions/_lib/db.js");
const call = (env,op,body={}) => exchange(env,{op,...body},"Admin");
const sql = (env,s) => env.DB._raw.exec(s);
const one = (env,s) => env.DB.q(s)[0];
async function site(EDITION) {
  const DB = await createD1(), objects = new Map();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return { DB, EDITION, objects, DESIGNS:{
    async get(key) { const buf = objects.get(key); return buf && {size:buf.length,arrayBuffer:async()=>buf}; },
    async put(key,data) { objects.set(key,data); }
  }};
}
(async () => {
  const web = await site("web"), local = await site("desktop");
  assert.equal(await exchangeSide(web.DB),"");
  assert.equal((await call(web,"status")).paired,false);
  assert.equal(await exchangeSide(await createD1()),"");
  for (const action of ["editOrder","recordRefund","createLocalSale","setFulfillmentStage","getAccountantExport","closePeriod","buyGiftCard"])
    assert.ok(desktopOwns(action,ACTION_PERM[action]),action);
  for (const action of ["getBoardOrders","createProduct","publish","resendEmail","listOrgs"])
    assert.ok(!desktopOwns(action,ACTION_PERM[action]),action);
  const org = "INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Store','t','t');";
  sql(local,org+"INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('LOCAL','shop','Local','','2026-01-01')");
  sql(web,org+`
    INSERT INTO products(orgId,productId,type,name,createdAt,updatedAt) VALUES('shop','tee','shirt','Tee','t','t');
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,paid,paidForWork,totalCents,subtotalCents,paymentMethod)
      VALUES('A','shop','Sample','','2026-03-10T10:00:00Z',1,1,1000,1000,'Card');
    INSERT INTO order_items(orderId,orgId,productId,name,type,qty,unitPriceCents,lineTotalCents,taxCents)
      VALUES('A','shop','tee','Tee','shirt',1,1000,1000,50);
    INSERT INTO order_item_files(itemId,fileKey,fileName,fileExt,uploadedBy,createdAt)
      VALUES(1,'order-files/pending/sample.png','sample.png','png','customer','t');
    INSERT INTO order_payments(orderId,amountCents,receivedAt,externalRef,method,feeCents,accountId)
      VALUES('A',1000,'2026-03-11T00:00:00Z','pi_sample','card',39,5);
    INSERT INTO account_transfers(transferDate,fromAccountId,toAccountId,amountCents,externalRef,createdAt,updatedAt)
      VALUES('2026-03-12',5,1,961,'po_sample','t','t');`);
  await assert.rejects(call(local,"pair"),/confirm/);
  sql(local,`INSERT INTO products(orgId,productId,type,name,createdAt,updatedAt,globalSource,globalFamily)
    VALUES('shop','patch','shirt','Local patch','t','t','shop','desktop-family')`);
  sql(web,"UPDATE products SET globalSource='shop',globalFamily='web-family' WHERE productId='tee'");
  await createProduct(web.DB,"shop",{productId:"plain",name:"Plain",type:"shirt",pricingMode:"flat",flatPrice:10,visible:true});
  const desktop = await call(local,"pair",{confirm:true});
  const options = {request:desktop.request,code:desktop.code,confirm:true};
  await assert.rejects(call(web,"pair",{...options,code:"different"}),/compare/);
  const online = await call(web,"pair",options);
  assert.equal(await exchangeSide(web.DB),"web");
  await assert.rejects(call(local,"export"),/other installation/);
  await assert.rejects(call(web,"export",{after:0}),/attachment/);
  web.objects.set("order-files/pending/sample.png",new Uint8Array([1,2,3]));
  const batch = await call(web,"export",{after:0});
  const ask = {file:batch.file,code:online.code};
  const commit = {...ask,confirm:batch.summary.packageId};
  assert.ok(!JSON.stringify(batch.file).includes("pi_sample"));
  await assert.rejects(call(local,"preview",{...ask,code:"wrong"}),/pairing code/);
  const altered = structuredClone(ask);
  altered.file.envelope[5]="AAAA";
  await assert.rejects(call(local,"preview",altered),/signature/);
  const wrong = await site("desktop");
  await call(wrong,"pair",{confirm:true});
  await assert.rejects(call(wrong,"preview",ask),/Wrong desktop/);
  const preview = await call(local,"preview",ask);
  assert.equal(preview.summary.newOrders,1);
  assert.equal(preview.summary.newPayouts,1);
  assert.equal(preview.summary.totals.tax,50);
  assert.equal(preview.summary.totals.fees,39);
  assert.equal(one(local,"SELECT count(*) n FROM orders").n,1);
  assert.equal(local.objects.size,0);
  await assert.rejects(call(local,"import",ask),/Preview/);
  sql(local,"INSERT INTO closed_periods(month,closedAt) VALUES('2026-03','t')");
  await assert.rejects(call(local,"import",commit),/closed/);
  sql(local,"DELETE FROM closed_periods; CREATE TRIGGER simulate BEFORE INSERT ON exchange_receipts BEGIN SELECT RAISE(ABORT,'interrupted'); END;");
  await assert.rejects(call(local,"import",commit),/interrupted/);
  assert.equal(one(local,"SELECT count(*) n FROM orders").n,1);
  assert.equal(one(local,"SELECT applying FROM exchange_pair").applying,0);
  sql(local,"DROP TRIGGER simulate");
  const applied = await call(local,"import",commit);
  assert.ok((await call(local,"import",commit)).duplicate);
  assert.equal((await call(local,"status")).receipts.length,1);
  assert.equal(local.objects.size,1);
  assert.equal(one(local,"SELECT COUNT(*) n FROM orgs").n,2);
  const mappedShop = one(local,"SELECT local FROM exchange_links WHERE kind='shop' AND remote='shop'").local;
  assert.notEqual(mappedShop,"shop");
  assert.equal(one(local,"SELECT globalSource FROM products WHERE productId='tee'").globalSource,mappedShop);
  assert.equal(one(local,"SELECT globalFamily FROM products WHERE productId='tee'").globalFamily,"web-family");
  assert.equal(one(local,"SELECT COUNT(*) n FROM products WHERE productId='patch' AND globalFamily='desktop-family'").n,1);
  const get = async (org,id) => (await getProductsByOrg(local.DB,org)).find(p=>p.productId===id);
  assert.match((await globalProductPreview(local.DB,mappedShop,"plain",true,true)).error,/online shop/);
  await assert.rejects(updateProduct(local.DB,mappedShop,await get(mappedShop,"plain"),"share"),/online shop/);
  await createOrg(local.DB,{orgId:"other",subdomain:"other",name:"Other",ready:true});
  assert.equal(await get("other","tee"),undefined);
  assert.equal((await get("other","patch")).globalProduct,true);
  await updateProduct(local.DB,"shop",{...await get("shop","patch"),name:"Edited patch",pricingMode:"flat",flatPrice:12},"share");
  assert.equal((await get("other","patch")).name,"Edited patch");
  assert.equal(await get(mappedShop,"patch"),undefined);
  // A desktop shop can use the same ID as an unrelated web product.
  const tee={productId:"tee",name:"Desktop tee",type:"shirt",pricingMode:"flat",flatPrice:15,visible:true};
  await createProduct(local.DB,"shop",tee);
  const impact=await globalProductPreview(local.DB,"shop","tee",true,true);
  assert.deepEqual(impact.draft,["Other (other)","Store (shop)"]);
  assert.ok(!impact.confirmation.includes(mappedShop));
  await updateProduct(local.DB,"shop",tee,"share");
  assert.equal((await get("other","tee")).name,tee.name);
  assert.equal(one(local,"SELECT COUNT(*) n FROM order_payments").n,1);
  assert.equal(one(local,"SELECT amountCents FROM account_transfers").amountCents,961);
  for(const s of ["UPDATE orders SET totalCents=2 WHERE orderId='A'","DELETE FROM order_items","UPDATE order_payments SET amountCents=1",
    "DELETE FROM account_transfers","UPDATE products SET name='Other'","DELETE FROM orders WHERE orderId='A'"])
    assert.throws(()=>sql(local,s),/belongs/);
  sql(local,"UPDATE orders SET customerName='Changed' WHERE orderId='LOCAL'; UPDATE orders SET manufacturedAt='2026-03-14' WHERE orderId='A'");
  sql(web,`UPDATE order_payments SET feeCents=42;
    INSERT INTO order_payments(orderId,amountCents,receivedAt,externalRef,method,kind,accountId)
      VALUES('A',-200,'2026-03-15T00:00:00Z','re_sample','card','refund',5);
    UPDATE products SET name='Updated';`);
  const next = await call(web,"export",{after:applied.cursor,size:1});
  assert.ok(next.summary.more);
  const gap = await call(web,"export",{after:next.summary.through});
  await assert.rejects(call(local,"preview",gap),/position/);
  const apply = b=>call(local,"import",{file:b.file,confirm:b.summary.packageId});
  const adjust = await apply(next);
  assert.equal(adjust.summary.newPayments,1);
  assert.equal(adjust.summary.warnings.length,2);
  await apply(gap);
  assert.equal((await get(mappedShop,"tee")).name,"Updated");
  assert.equal((await get(mappedShop,"plain")).name,"Updated");
  assert.equal(await get("shop","plain"),undefined);
  assert.equal((await get("shop","tee")).name,tee.name);
  await updateProduct(local.DB,"shop",tee,"hide");
  assert.equal((await get("other","tee")).visible,false);
  assert.equal((await get(mappedShop,"tee")).globalProduct,true);
  assert.equal((await get(mappedShop,"tee")).visible,true);
  assert.equal(one(local,"SELECT manufacturedAt FROM orders WHERE orderId='A'").manufacturedAt,"2026-03-14");
  assert.equal(one(local,"SELECT customerName FROM orders WHERE orderId='LOCAL'").customerName,"Changed");
  assert.equal(one(local,"SELECT SUM(amountCents-feeCents) n FROM order_payments").n,758);
  const books = db => getAccountantExport(db,"2026-01-01T00:00:00Z","2026-12-31T23:59:59Z");
  const original = await books(web.DB), imported = await books(local.DB);
  assert.deepEqual(imported.summary,original.summary);
  assert.equal(imported.ledger.length,2);
  assert.equal(imported.transfers.length,1);
  await assert.rejects(call(web,"export",{after:gap.summary.through}),/No newer/);
  // Return files expose fulfillment only. Replaying an old delivery cannot
  // change newer tracking, send another notification or echo back as a sale.
  const first=await call(local,"return",{after:0});
  assert.equal(first.count,1);
  const ack=await call(web,"accept",first);
  assert.equal(one(web,"SELECT manufacturedAt FROM orders").manufacturedAt,"2026-03-14");
  sql(local,"UPDATE orders SET shippedAt='2026-03-18',trackingNumber='ABC' WHERE orderId='A'");
  const second=await call(local,"return",{after:ack.cursor});
  await assert.rejects(call(web,"accept",{file:{...second.file,data:"AA=="}}));
  await call(web,"accept",second);
  assert.ok((await call(web,"accept",first)).duplicate);
  assert.equal(one(web,"SELECT trackingNumber FROM orders").trackingNumber,"ABC");
  await assert.rejects(call(web,"export",{after:gap.summary.through}),/No newer/);
  await call(web,"request",{orderId:"A",message:"Check shipping address"});
  await assert.rejects(call(local,"connect",{url:"http://example.org",minutes:5}),/HTTPS/);
  await call(local,"connect",{url:"https://admin.example.org",minutes:15});
  const originalFetch=global.fetch;
  let drop=true, again;
  global.fetch=async(url,opts)=>{
    assert.equal(url,"https://admin.example.org/api/orders");
    assert.equal(opts.redirect,"manual");
    const payload=JSON.parse(opts.body);
    assert.equal(payload.op,"pull");
    const result=await transport(web,payload.file);
    if(drop) {drop=false; throw Error("connection lost");}
    return Response.json(result);
  };
  try {
    await assert.rejects(call(local,"sync"),/could not reach the web shop/);
    assert.equal((await call(local,"status")).cursor,gap.summary.through);
    again=await call(local,"sync");
    assert.equal(again.summary.requests,1);
    const state=await call(local,"status");
    assert.equal(state.requests[0].message,"Check shipping address");
    await call(local,"review",{id:state.requests[0].requestId});
    assert.equal((await call(local,"status")).requests.length,0);
    assert.equal((await call(local,"sync")).more,false);
    assert.equal((await call(web,"status")).acknowledged,state.cursor);
    sql(local,"UPDATE orders SET deliveredAt='2026-03-19' WHERE orderId='A'");
    await call(local,"sync");
    assert.equal(one(web,"SELECT deliveredAt FROM orders").deliveredAt,"2026-03-19");
    // A payout can fail days after it was included in the books.
    const {failStripePayout}=require("./functions/_lib/db.js");
    assert.equal(await failStripePayout(web.DB,{payoutId:"po_sample",amountCents:961,failedDate:"2026-03-20"}),"removed");
    const failed=await call(local,"sync");
    assert.match(failed.summary.warnings[0],/Failed payout/);
    assert.equal((await books(local.DB)).transfers.length,0);
    assert.deepEqual((await books(local.DB)).summary,(await books(web.DB)).summary);
    await call(web,"revoke",{confirm:true});
    await assert.rejects(call(local,"sync"),/disconnected/);
    await assert.rejects(call(web,"accept",first),/revoked/);
    await call(local,"connect",{minutes:0});
    await assert.rejects(call(local,"sync"),/Enable/);
  } finally {global.fetch=originalFetch;}
  console.log("Hybrid exchange, ownership, recovery and ledger reconciliation: true");
})().catch(e=>{console.error(e);process.exitCode=1;});
