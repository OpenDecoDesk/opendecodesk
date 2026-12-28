// sql.js accepts larger compound SELECTs than the D1 engine used on both installations.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { Miniflare } = require("miniflare");
const { splitSql } = require("./desktop/migrate.js");
const { exchange } = require("./functions/_lib/exchange.js");

(async () => {
  // Run sync inside workerd. A Node fetch stub bypasses the desktop runtime's Request validation.
  const calls=[];
  let responseMode="ok";
  const mf = new Miniflare({ modules:true, compatibilityDate:"2025-09-01",
    modulesRules:[{type:"ESModule",include:["**/*.js"]}],
    scriptPath:"hybrid-d1-worker.js",
    script:`import {exchange} from "./functions/_lib/exchange.js";
      import web from "./src/worker.js";
      export default {async fetch(req,env,ctx) {
        if (new URL(req.url).pathname==="/api/orders") {
          return web.fetch(req,{DB:env.WEB,EDITION:"web",ROOT_DOMAIN:"example.com",ADMIN_SUBDOMAIN:"test-admin"},ctx);
        }
        try {
          const result=await exchange({DB:env.DESKTOP,EDITION:"desktop"},{op:"sync"},"Owner");
          return Response.json(result);
        } catch(e) { return Response.json({error:e.message},{status:400}); }
      }}`,
    outboundService:async req=>{
      calls.push(req.url);
      if(responseMode==="redirect") return Response.redirect("https://elsewhere.example/",302);
      if(responseMode==="html") return new Response("<html>Sign in</html>");
      if(responseMode==="403") return new Response("Forbidden",{status:403});
      if(responseMode==="invalid") return Response.json({proof:{}});
      return mf.dispatchFetch(req.url,{method:req.method,headers:req.headers,body:await req.text()});
    },
    d1Databases:["WEB","DESKTOP"] });
  try {
    const sql = splitSql(readFileSync("schema.sql","utf8"));
    const site = async name => {
      const DB = await mf.getD1Database(name);
      await DB.batch(sql.map(s => DB.prepare(s)));
      const env = {DB, EDITION:name.toLowerCase()};
      return {run:s=>DB.prepare(s).run(), call:(op,data={})=>exchange(env,{op,...data},"Owner")};
    };
    const web = await site("WEB"), desktop = await site("DESKTOP");
    const {request,code} = await desktop.call("pair",{confirm:true});
    const args = {request,code,confirm:true,followUp:true};
    await web.run("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Shop','t','t')");
    await web.run("INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,payOnDelivery) VALUES('POD','shop','Buyer','','2026-03-02',500,500,1)");
    await web.run("INSERT INTO ready_to_ship(orgId,productId,quantity,updatedAt) VALUES('gone','x',2,'t')");
    const {conflicts} = await web.call("assess");
    assert.ok(conflicts.some(s=>s.includes("Review stock")));
    assert.ok(conflicts.some(s=>s.includes("POD")));
    await assert.rejects(web.call("stage",args),/Migration cannot start/);
    assert.equal((await web.call("status")).paired,false);
    await web.run("DELETE FROM ready_to_ship");
    await web.run("INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('POD','shop','Tee','shirt',1,500,500)");
    assert.deepEqual((await web.call("assess")).conflicts,[]);
    const plan = await web.call("plan",args);
    assert.ok((await desktop.call("preview",plan)).summary.planning);
    const staged = await web.call("stage",args);
    assert.ok(staged.staged);
    let after = 0;
    for (let i=0;i<10;i++) {
      const page = await web.call("export",{after});
      const result = await desktop.call("import",{file:page.file,code:staged.code,confirm:page.summary.packageId});
      after = result.cursor;
      if (!result.summary.more) break;
    }
    assert.ok((await desktop.call("status")).verified);
    await web.call("accept",{file:(await desktop.call("return",{after:0})).file});
    assert.equal((await web.call("status")).staged,false);
    await web.run("INSERT INTO orders(orderId,orgId,customerName,contact,placedAt,totalCents,subtotalCents,paymentMethod) VALUES('NEW','shop','Buyer','','2026-03-03',500,500,'Pay later')");
    await web.run("INSERT INTO order_items(orderId,orgId,name,type,qty,unitPriceCents,lineTotalCents) VALUES('NEW','shop','Tee','shirt',1,500,500)");
    await desktop.call("connect",{url:"https://test-admin.example.com",minutes:5});
    const sync=async()=> (await mf.dispatchFetch("http://localhost/sync")).json();
    const before=await desktop.call("status");
    for(const [mode,expected] of [["redirect",/redirected/],["html",/exchange data/],["403",/HTTP 403/],["invalid",/verify the web reply/]]) {
      responseMode=mode;
      const prior=calls.length;
      assert.match((await sync()).error,expected);
      assert.deepEqual(calls.slice(prior),["https://test-admin.example.com/api/orders"]);
      const state=await desktop.call("status");
      assert.equal(state.cursor,before.cursor);
      assert.equal(state.lastSync,before.lastSync);
      assert.equal(state.minutes,5);
    }
    responseMode="ok";
    const synced=await sync();
    assert.equal(synced.error,undefined);
    assert.equal(synced.summary.newOrders,1);
    assert.equal((await sync()).more,false);
    const target=await mf.getD1Database("DESKTOP");
    const order=await target.prepare("SELECT orderId,paid,totalCents FROM orders WHERE orderId='NEW'").first();
    assert.deepEqual(order,{orderId:"NEW",paid:0,totalCents:500});
    const done=await desktop.call("status");
    assert.ok(done.lastSync && done.cursor>before.cursor);
    assert.equal(done.receipts.length,before.receipts.length+1);
    // Run the history check through the real HTTP handler, including an idle
    // response with the right counter but a different identity.
    const source=await mf.getD1Database("WEB");
    const sent="SELECT local FROM exchange_links WHERE kind='sentCheckpoint' AND revision=?";
    const receipt=await source.prepare(sent).bind(done.cursor).first();
    const change="UPDATE exchange_links SET local=? WHERE kind='sentCheckpoint' AND revision=?";
    await source.prepare(change).bind(crypto.randomUUID(),done.cursor).run();
    assert.match((await sync()).error,/web history.*restore/);
    const stopped=await desktop.call("status");
    assert.match(stopped.historyWarning,/web history/);
    assert.equal(stopped.lastSync,done.lastSync);
    assert.equal(stopped.cursor,done.cursor);
    await source.prepare(change).bind(receipt.local,done.cursor).run();
    assert.equal((await sync()).more,false);
    assert.ok(!(await desktop.call("status")).historyWarning);
    console.log("D1 migration, activation, restore detection and connected desktop sync passed");
  } finally { await mf.dispose(); }
})().catch(e=>{console.error(e);process.exitCode=1});
