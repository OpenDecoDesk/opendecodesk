const assert=require("node:assert/strict");
const {makeAuth}=require("./testlib/auth-harness");
(async()=>{
  const A=await makeAuth(), owner=await A.firstAdmin();
  const role=await A.users({action:"saveRole",name:"Branch only",rank:10,permissions:{fns:{"production.branchJobs":"read"}}},owner);
  assert.equal(role.status,200,JSON.stringify(role.body));
  const north=await A.addUser(owner,role.body.role.key,"North","north@example.test");
  const south=await A.addUser(owner,role.body.role.key,"South","south@example.test");
  const call=(cookie,fields={})=>A.orders({action:"getBranchJobs",...fields},cookie);
  A.d1._raw.exec(`
    INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('north','north','N','t','t'),('south','south','S','t','t');
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('A','north','private','phone','t'),('B','south','private','phone','t');
    INSERT INTO order_items(orderId,orgId,productId,name,type,qty,unitPriceCents,lineTotalCents)
      SELECT orderId,orgId,'SKU','Tee','shirt',1,100,100 FROM orders;`);
  const admin=await call(owner);
  assert.equal(admin.status,200,JSON.stringify(admin.body));
  const save=(orgId,user,version="")=>({action:"saveBranchScope",orgId,label:orgId.toUpperCase(),version,createdAt:admin.body.branches.find(b=>b.orgId===orgId).createdAt,
    users:user?[admin.body.staff.find(s=>s.name===user).id]:[]});
  assert.deepEqual((await call(north)).body.branches,[]);
  for (const [k,person] of [["north","North"],["south","South"]]) {
    const result=await call(owner,save(k,person));
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal((await call(owner,save(k,person))).status,409);
  }
  const stale=save("south","North",(await call(owner)).body.branches.find(b=>b.orgId==="south").version);
  A.d1._raw.exec("UPDATE orgs SET createdAt='new' WHERE orgId='south'");
  assert.equal((await call(owner,stale)).status,409);
  assert.equal((await call(south,{orgId:"south"})).status,403);
  A.d1._raw.exec("UPDATE orgs SET createdAt='t' WHERE orgId='south'");
  const work=(await call(north)).body;
  assert.deepEqual(work.jobs.map(j=>j.orderId),["A"]);
  assert.deepEqual((await call(south)).body.jobs.map(j=>j.orderId),["B"]);
  assert.equal(work.staff,undefined);
  assert.doesNotMatch(JSON.stringify(work),/private|phone|south|price|cost|email|users/i);
  assert.equal((await call(north,{orgId:"south"})).status,403);
  assert.equal((await call(north,save("south","North"))).status,403);
  for(const action of ["getBoardOrders","getCapacityPlan","getOrdersAllShops","getJobTicket","getOrderProfit"])
    assert.equal((await call(north,{action})).status,403,action);
  const {JSDOM}=require("jsdom");
  const dom=new JSDOM("<main></main>",{runScripts:"outside-only"});
  const w=dom.window;
  Object.assign(w,{adminSetHash:()=>{},adminTitle_:s=>s,adminPageHead_:()=>"",showToast:()=>{},
    escapeHtml:s=>s.replaceAll("<","&lt;").replaceAll('"',"&quot;"),
    adminApi_:async body=>(await call(north,body)).body});
  w.eval(require("node:fs").readFileSync("public/admin-branch-jobs.js","utf8"));
  const app=w.document.querySelector("main");
  await w.renderBranchJobs(app);
  assert.equal(app.querySelectorAll("option").length,1);
  assert.equal(app.querySelector("form"),null);
  assert.match(app.textContent,/SKU/);
  assert.doesNotMatch(app.textContent,/SOUTH|phone|private/);
  w.adminApi_=async body=>(await call(owner,body)).body;
  await w.renderBranchJobs(app);
  assert.equal(app.querySelectorAll("option").length,2);
  assert.equal(app.querySelectorAll("input:checked").length,1);
  w.close();
  // Apply the remaining-quantity filter before the 100-line page limit.
  A.d1._raw.exec(`UPDATE order_items SET manufacturedQty=qty WHERE orderId='A';
    INSERT INTO order_items(orderId,orgId,productId,name,type,qty,manufacturedQty,unitPriceCents,lineTotalCents)
    VALUES('A','north','PART','Tee','shirt',2,1,100,200);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100)
    INSERT INTO order_items(orderId,orgId,productId,name,type,qty,unitPriceCents,lineTotalCents)
    SELECT 'A','north','OPEN'||i,'Tee','shirt',1,100,100 FROM n`);
  const first=(await call(north)).body;
  assert.equal(first.more,true);
  assert.equal(first.jobs.length,100);
  assert.equal(first.jobs[0].productId,"PART");
  assert.ok(first.jobs.every(j=>j.orderId==="A" && j.manufacturedQty<j.qty));
  const after=first.jobs.at(-1).id;
  const last=(await call(north,{after})).body;
  assert.deepEqual(last.jobs.map(j=>j.productId),["OPEN100"]);
  assert.equal(last.more,false);
  assert.equal((await call(south,{orgId:"north",after})).status,403);
  A.d1._raw.exec("UPDATE order_items SET manufacturedQty=qty WHERE orderId='A'");
  assert.deepEqual((await call(north)).body.jobs,[]);
  const ver=(await call(owner)).body.branches.find(b=>b.orgId==="north").version;
  assert.equal((await call(owner,save("north",null,ver))).status,200);
  assert.equal((await call(north,{orgId:"north"})).status,403);
  console.log("Branch scoping, permissions, concurrent changes and removal passed");
})().catch(e=>{console.error(e);process.exitCode=1;});
