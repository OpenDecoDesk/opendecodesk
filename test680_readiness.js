const assert = require("node:assert/strict");
const { createD1 } = require("./testlib/d1-shim");
const { saveBackupEvidence, webReadiness, desktopReadiness, BACKUP_MAX_AGE_MS, assertStageReadiness, stageReadinessGuard } = require("./functions/_lib/hybridReadiness.js");

async function check() {
  const DB = await createD1();
  DB.execFile(require("node:fs").readFileSync("schema.sql", "utf8"));
  const web = { DB, EDITION: "web" };
  const desktop = { EDITION: "desktop" };
  const backup = { at: new Date(Date.now() - 30000).toISOString(), bytes: 1234, coverage: "database", verified: true };
  const expired = new Date(Date.now() - BACKUP_MAX_AGE_MS - 10000).toISOString();
  const future = new Date(Date.now() + 50000).toISOString();
  assert.equal((await webReadiness(web)).backup, null);
  await assert.rejects(saveBackupEvidence(desktop, { backup }));
  for (const invalid of [{ bytes: 0 }, { verified: false }, { coverage: "files" }, { at: expired }, { at: future }, { at: "never" }]) {
    await assert.rejects(saveBackupEvidence(web, { backup: { ...backup, ...invalid } }));
  }
  assert.deepEqual(await saveBackupEvidence(web, { backup: { ...backup, url: "private" } }), { backup });
  DB._raw.exec(`
    INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('shop','shop','Demo','t','t');
    INSERT INTO customers(name,email,createdAt,updatedAt) VALUES('Jo','jo@example.test','t','t');
    INSERT INTO orders(orderId,orgId,customerName,contact,placedAt) VALUES('1','shop','Mo','','2026-04-12');
    INSERT INTO products(orgId,productId,type,name,createdAt,updatedAt) VALUES('shop','tee','shirt','Shirt','t','t');
    INSERT INTO order_items(orderId,orgId,productId,name,type,qty,unitPriceCents,lineTotalCents)
      VALUES('1','shop','tee','Tee','shirt',1,500,500);
    INSERT INTO estimates(number,orgId,customerId,status,createdAt,updatedAt,token)
      VALUES('A','shop',1,'sent','t','t','private-url'),('B','shop',1,'converted','t','t','expired-url');
    INSERT INTO design_verifications(token,orgId,orderId,customerEmail,sentAt)
      VALUES('private-proof','shop','1','mo@example.test','2026-04-12');
  `);
  const report = await webReadiness(web);
  assert.deepEqual(report.links, [{kind:"proof", id:"1", customer:"Mo"}, {kind:"quote", id:"A", customer:"Jo"}]);
  assert.ok(!JSON.stringify(report).includes("private"));
  assert.deepEqual(report.backup, backup);
  const input = { web: report, packages: 4, elapsedMs: 123, bytes: 4321, recoveryPlan: "Recover from separate storage.", clockSkewMs: 0, versionMatch: true };
  const local = { ...backup, coverage: "database+files" };
  assert.equal((await desktopReadiness(desktop, { ...input, backup: local })).ready, false);
  desktop.HYBRID_WORKSPACE = JSON.stringify({ active: true, backup: local });
  const result = await desktopReadiness(desktop, input);
  assert.deepEqual(result.conflicts, []);
  assert.ok(result.ready && result.warnings.length && result.estimatedPauseMs === 123);
  for (const invalid of [{versionMatch:false}, {clockSkewMs:360000}, {packages:0}, {bytes:-1}, {elapsedMs:0},
    {conflicts:["Review a matching customer."]}, {recoveryPlan:" "}, {web:{backup:{...backup,at:expired}}}]) {
    assert.equal((await desktopReadiness(desktop, {...input,...invalid})).ready, false);
  }
  assert.equal((await desktopReadiness(desktop, {...input,web:{...report,backup:local}, recoveryPlan:""})).ready, true);
  const pause = expected => DB.batch([
    DB.prepare("INSERT INTO exchange_stage(id,material,startedAt) VALUES(1,'{}','t')"),
    stageReadinessGuard(DB, expected),
  ]);
  const rolledBack = async expected => {
    await assert.rejects(pause(expected), /NOT NULL/);
    assert.equal(await DB.prepare("SELECT id FROM exchange_stage").first(), null);
  };
  assertStageReadiness(result.expected, report);
  await pause(result.expected);
  DB._raw.exec("DELETE FROM exchange_stage");
  DB._raw.exec("UPDATE design_verifications SET customerName='Changed'");
  assert.throws(() => assertStageReadiness(result.expected, { ...report, links: [] }), /links changed/);
  await rolledBack(result.expected);
  DB._raw.exec("UPDATE design_verifications SET customerName=''");
  DB._raw.exec("INSERT INTO order_payments(orderId,amountCents,method,accountId,receivedAt) VALUES('1',100,'cash',4,'2026-04-12')");
  const changed = await webReadiness(web);
  assert.throws(() => assertStageReadiness(result.expected, changed), /accounts changed/);
  await rolledBack(result.expected);
  const chosen = await desktopReadiness(desktop, { ...input, web:changed, accounts:{"Cash on hand":4} });
  assert.equal(chosen.ready, true);
  await pause(chosen.expected);
  DB._raw.exec("DELETE FROM exchange_stage; UPDATE accounts SET name='Till' WHERE id=4");
  await rolledBack(chosen.expected);
  DB._raw.exec("UPDATE accounts SET name='Cash on hand' WHERE id=4");
  await saveBackupEvidence(web, { backup:local });
  await rolledBack(chosen.expected);
  await assert.rejects(Promise.resolve().then(() => pause(null)), /Repeat/);
  desktop.HYBRID_WORKSPACE = JSON.stringify({ active: true, backup: { ...local, at: expired } });
  assert.equal((await desktopReadiness(desktop, input)).ready, false);
  console.log("Readiness gates, recovery plans and affected customers: true");
}
check().catch(error => { console.error(error); process.exitCode = 1; });
