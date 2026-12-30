const assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const {createD1}=require("./testlib/d1-shim");
const {accountantPage_}=require("./functions/api/orders.js");
const {getAccountantExport}=require("./functions/_lib/db.js");
const fixture=async()=>{
  const db=await createD1();
  db.execFile(require("node:fs").readFileSync("schema.sql","utf8"));
  db._raw.exec("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Shop','t','t')");
  return db;
};
const from="2026-01-01T00:00:00.000Z",to="2026-12-31T23:59:59.999Z";
const body={dateFrom:"2026-01-01",dateTo:"2026-12-31"};
function add(db,start,n) {
  db._raw.exec(`WITH RECURSIVE seq(i) AS (VALUES(${start}) UNION ALL SELECT i+1 FROM seq WHERE i<${n})
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,taxMode,isTest)
      SELECT printf('O%06d',i),'shop','Buyer','',strftime('%Y-%m-%dT%H:%M:%fZ','2026-01-01','+'||(i/3)||' minutes'),
        CASE WHEN i%2 THEN 'inclusive' ELSE 'exclusive' END,i%13=0 FROM seq;
    INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents,taxCents)
      SELECT orderId,'shop','Tee','shirt',1,100,100,5 FROM orders WHERE rowid>=${start};
    INSERT INTO order_payments(orderId,amountCents,method,receivedAt,kind)
      SELECT orderId,CASE WHEN rowid%10=0 THEN -25 ELSE 100 END,'card',placedAt,
        CASE WHEN rowid%10=0 THEN 'refund' ELSE 'payment' END FROM orders WHERE rowid>=${start};`);
}
async function run(db,dataset,n,interrupt) {
  const hash=createHash("sha256");
  let cursor,count=0,total=0;
  do {
    const read=()=>accountantPage_(db,{...body,dataset,cursor},from,to);
    const page=await read();
    if(interrupt && count===500) {
      // A late insertion cannot enter this export, even on a retried page.
      add(db,n+1,n+1);
      assert.deepEqual(await read(),page);
    }
    if (count===50000) assert.deepEqual(await read(),page); // replay an interrupted response
    assert(page[dataset].length<=500);
    hash.update(JSON.stringify(page[dataset]));
    for(const row of page[dataset]) {
      assert.equal(row.orderId,"O"+String(++count).padStart(6,"0"));
      total+=Math.round(100*(dataset==="sales"?row.net:row.amount));
    }
    cursor=page.next;
  } while(cursor);
  assert.equal(count,n);
  return {count,total,digest:hash.digest("hex")};
}
(async()=>{
  const small=await fixture();
  add(small,1,12);
  const baseline=await getAccountantExport(small,from,to);
  for(const dataset of ["sales","ledger"]) {
    assert.deepEqual((await accountantPage_(small,{...body,dataset},from,to))[dataset],baseline[dataset]);
  }
  add(small,13,1501);
  await run(small,"sales",1501,true);
  await run(small,"ledger",1502,true);
  const {next}=await accountantPage_(small,{...body,dataset:"sales"},from,to);
  small._raw.exec("INSERT INTO closed_periods(month,closedAt) VALUES('2026-01','t')");
  await assert.rejects(accountantPage_(small,{...body,dataset:"sales",cursor:next},from,to),/changed/);
  if (process.env.ODD_LARGE_EXPORT) {
    const db=await fixture();
    add(db,1,100000);
    for (const kind of ["sales","ledger"]) {
      const first=await run(db,kind,100000,false);
      assert.deepEqual(await run(db,kind,100000,false),first);
      assert.equal(first.total,kind==="sales"?9750000:8750000);
      console.log(kind,first);
    }
  }
  console.log("Bounded export, retries, late arrivals and period checks passed");
})().catch(e=>{console.error(e);process.exitCode=1;});
