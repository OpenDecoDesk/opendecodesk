// Roll back one installation at a time, then reuse a sequence with different data.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {createD1} = require("./testlib/d1-shim");
const {exchange,transport} = require("./functions/_lib/exchange.js");
async function site(EDITION) {
  const DB=await createD1();
  DB.execFile(fs.readFileSync("schema.sql","utf8"));
  return {DB,EDITION,sql:s=>DB._raw.exec(s),one:s=>DB.q(s)[0],
    call:(op,data={})=>exchange({DB,EDITION},{op,...data},"Owner")};
}
const order=id=>`INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod)
  VALUES('${id}','shop','Buyer','','2026-03-03',500,500,'Pay later');
  INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents)
  VALUES('${id}','shop','Tee','shirt',1,500,500);`;
const track=id=>`UPDATE orders SET trackingNumber='${id}' WHERE orderId='A'`;
const restore=/restore|histories/i;
async function setup() {
  const w=await site("web"),d=await site("desktop");
  w.sql("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Shop','t','t');"+order('A'));
  const pair=await d.call("pair",{confirm:true});
  const online=await w.call("pair",{confirm:true,request:pair.request,code:pair.code});
  const page=await w.call("export",{after:0});
  await d.call("import",{file:page.file,code:online.code,confirm:page.summary.packageId});
  await d.call("connect",{url:"https://admin.example.org",minutes:5});
  global.fetch=async(_,opts)=>Response.json(await transport(w,JSON.parse(opts.body).file));
  await d.call("sync");
  return {w,d};
}
const state=s=>s.one("SELECT cursor,acknowledged,lastSync,lease FROM exchange_pair");
async function rollback(side,count) {
  const {w,d}=await setup();
  const src=side==="desktop"?d:w;
  const change=side==="desktop"?track:order;
  src.sql("SAVEPOINT snapshot");
  src.sql(change("B"));
  await d.call("sync");
  await d.call("sync");
  src.sql("ROLLBACK TO snapshot; RELEASE snapshot");
  for(let i=0;i<count;i++) src.sql(change("C"+i));
  const before=[state(w),state(d)];
  for(let i=0;i<3;i++) {
    await assert.rejects(d.call("sync"),restore);
    assert.deepEqual([state(w),state(d)],before);
  }
  assert.match((await d.call("status")).historyWarning,new RegExp(side,"i"));
  if(side==="desktop") assert.equal(w.one("SELECT trackingNumber FROM orders").trackingNumber,"B");
  else assert.equal(d.one("SELECT count(*) n FROM orders").n,2);
}
async function offline() {
  const {w,d}=await setup();
  const start=state(d).cursor;
  const apply=page=>d.call("import",{file:page.file,confirm:page.summary.packageId});
  w.sql("SAVEPOINT web");
  w.sql(order("B"));
  const original=await w.call("export",{after:start});
  const old=structuredClone(original);
  old.file.envelope[0]=4;
  await assert.rejects(apply(old),/Update both/);
  await apply(original);
  const position=state(d).cursor;
  w.sql("ROLLBACK TO web; RELEASE web");
  w.sql(order("C"));
  const fork=await w.call("export",{after:start});
  assert.equal(fork.summary.through,position);
  await assert.rejects(apply(fork),restore);
  w.sql(order("D"));
  const later=await w.call("export",{after:position});
  await assert.rejects(d.call("preview",{file:later.file}),restore);
  await assert.rejects(apply(later),restore);
  assert.equal(state(d).cursor,position);
  assert.equal(d.one("SELECT count(*) n FROM orders").n,2);

  const {w:web,d:desk}=await setup();
  desk.sql("SAVEPOINT desk");
  desk.sql(track("first"));
  const file=await desk.call("return",{after:0});
  const oldReturn=structuredClone(file);
  delete oldReturn.file.version;
  await assert.rejects(web.call("accept",oldReturn),/Update both/);
  await web.call("accept",file);
  assert.ok((await web.call("accept",file)).duplicate);
  desk.sql("ROLLBACK TO desk; RELEASE desk");
  desk.sql(track("second"));
  await assert.rejects(web.call("accept",await desk.call("return",{after:0})),restore);
  desk.sql(track("third"));
  await assert.rejects(web.call("accept",await desk.call("return",{after:file.through})),restore);
  assert.equal(web.one("SELECT trackingNumber FROM orders").trackingNumber,"first");
}

async function retry() {
  const {d,w}=await setup();
  const forward=global.fetch;
  d.sql(track("lost"));
  global.fetch=async(...args)=>{ await forward(...args); throw Error("lost response"); };
  await assert.rejects(d.call("sync"),/could not reach/);
  global.fetch=forward;
  assert.ok(!(await d.call("status")).historyWarning);
  d.sql(track("newer"));
  await d.call("sync");
  assert.equal(w.one("SELECT trackingNumber FROM orders").trackingNumber,"newer");
  const count=()=>w.one("SELECT COUNT(*) n FROM exchange_links").n;
  const before=count();
  await d.call("sync");
  assert.equal(count(),before);
  // Simulate the last positions of a pair created before checkpoints existed.
  for(const s of [w,d]) s.sql("DELETE FROM exchange_links WHERE kind IN ('sentCheckpoint','receivedCheckpoint')");
  await d.call("sync");
  d.sql(track("upgraded"));
  w.sql(order("upgrade"));
  await d.call("sync");
  await d.call("sync");
  assert.equal(w.one("SELECT trackingNumber FROM orders").trackingNumber,"upgraded");
  assert.equal(d.one("SELECT count(*) n FROM orders").n,2);
}
async function receiverRestore() {
  for(const side of ["desktop","web"]) {
    const {d,w}=await setup();
    const target=side==="desktop"?d:w;
    target.sql("SAVEPOINT receiver");
    if(target===d) w.sql(order("new"));
    else d.sql(track("sent"));
    await d.call("sync");
    await d.call("sync");
    target.sql("ROLLBACK TO receiver; RELEASE receiver");
    await assert.rejects(d.call("sync"),restore);
    assert.match((await d.call("status")).historyWarning,new RegExp(side,"i"));
  }
}

(async()=>{
  const saved=global.fetch;
  try {
    await offline();
    await retry();
    await receiverRestore();
    for(const side of ["desktop","web"]) for(const n of [0,1,3]) await rollback(side,n);
  } finally { global.fetch=saved; }
  console.log("Restored desktop and web histories stop before skipping records: true");
})().catch(e=>{console.error(e);process.exitCode=1});
