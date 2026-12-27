// sql.js accepts larger compound SELECTs than the D1 engine used on both installations.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { Miniflare } = require("miniflare");
const { splitSql } = require("./desktop/migrate.js");
const { exchange } = require("./functions/_lib/exchange.js");

(async () => {
  const mf = new Miniflare({ modules:true, script:"export default {}", compatibilityDate:"2025-09-01",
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
    console.log("D1 migration checks, preview, staging, import and activation passed");
  } finally { await mf.dispose(); }
})().catch(e=>{console.error(e);process.exitCode=1});
