// Compare the compact paths with the existing detail paths on varied shops.
const assert=require("node:assert/strict");
const V=require("./testlib/varied-orders");
const db=require("./functions/_lib/db.js");
(async()=>{
  const d=await V.migrated();
  await V.seedVaried(d,{orders:450});
  const checkStages=async()=>{
    const open=await db.getOpenOrderStages(d), dashboard=await db.getDashboard(d,{today:"2026-12-29",blocks:["orders"]});
    assert.equal(dashboard.open,open.length);
    for(const [stage,n] of Object.entries(dashboard.stages)) assert.equal(n,open.filter(o=>o.stage===stage).length,stage);
    assert.equal(dashboard.onTheWay,open.filter(o=>!o.stage).length);
    assert.equal(dashboard.poNeeded,open.filter(o=>o.poStatus==="PO needed").length);
    assert.equal(dashboard.poToCheck,open.filter(o=>o.poStatus==="PO to check").length);
  };
  await checkStages();
  d._raw.exec("UPDATE orders SET paid=0,paidForWork=0,net30=1,poNumber=CASE WHEN rowid%2 THEN 'P1' ELSE '' END,poAcceptedAt=NULL");
  await checkStages();
  d._raw.exec("UPDATE orders SET poAcceptedAt='2026-12-29' WHERE poNumber<>''");
  await checkStages();
  d._raw.exec("UPDATE order_items SET cancelDate='2026-12-29' WHERE id%3=0");
  await checkStages();
  const shops=["north","harbor","summit"];
  const page=await db.getOrdersPage(d,shops,{}, {limit:500,show:5,completed:true,cancelled:true});
  const full=new Map((await db.getOrdersByOrg(d,shops)).map(o=>[o.orderId,o]));
  assert.ok(page.rest.length>300);
  for(const o of page.rest){
    const detail=full.get(o.orderId);
    for(const [key,v] of Object.entries(o)){
      if(key==="items"){
        assert.equal(v.length,detail.items.length);
        v.forEach((it,i)=>{for(const k in it)assert.deepEqual(it[k],detail.items[i][k],o.orderId+" "+k)});
      }else assert.deepEqual(v,detail[key],o.orderId+" "+key);
    }
  }
  console.log("Home and Orders agree with the detailed records");
})().catch(e=>{console.error(e);process.exitCode=1});
