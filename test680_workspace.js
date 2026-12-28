// The real desktop database and file store in a disposable data directory.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const server = require("./desktop/server.js");
const { changeWorkspace, withWorkspace, status, recoverWorkspace } = require("./desktop/hybrid-workspace.js");

async function check() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odd-hybrid-test-"));
  const query = "SELECT local FROM exchange_links WHERE kind='guided' AND remote='state'";
  const stage = (db, phase) => db.prepare("INSERT OR REPLACE INTO exchange_links VALUES('guided','state',?,3)")
    .bind(JSON.stringify({ phase, sample: "carry" })).run();
  const testRecord = db => db.prepare("SELECT value FROM global_settings WHERE key='practiceOnly'").first();
  const put = db => db.prepare("INSERT INTO global_settings(key,value) VALUES('practiceOnly','yes')").run();
  try {
    const live = await server.startServer({ dataDir: dir });
    await live.stop();
    const current = db => server.withDatabase_(path.join(dir, "state"), db);
    await assert.rejects(changeWorkspace(dir, "prepare"), /approval/);
    await current(async DB => {
      const identity = { workspace: "workspace", publicKey: "public" };
      await DB.prepare("INSERT INTO exchange_pair(id,side,workspace,privateMaterial,publicMaterial) VALUES(1,'desktop',?,'sample',?)").bind(identity.workspace,identity.publicKey).run();
      await DB.prepare("INSERT INTO exchange_links VALUES('guidedApproval','current',?,1)")
        .bind(JSON.stringify({ identity, redeemed: true, expires: Date.now()+3600000 })).run();
    });
    const first = await changeWorkspace(dir, "prepare");
    assert.equal(first.backup.verified, true);
    assert.equal(first.backup.coverage, "database+files");
    assert.ok(first.backup.bytes > 0);
    const dest = path.join(dir, "backups", "before-hybrid-" + first.id);
    assert.equal(server.recoveryNeeded(dir, dest), "same");
    assert.ok(server.openWithKey(dest, server.recoveryKey(dir).key).secrets);
    await assert.rejects(changeWorkspace(dir, "prepare"), /Finish or cancel/);
    await assert.rejects(server.restoreChecked(dir, dest), /Finish or cancel/);
    assert.throws(() => server.wipeData(dir), /Finish or cancel/);
    const restarted = await server.startServer({ dataDir: dir });
    assert.equal(restarted.hybridActive, true);
    assert.equal(await restarted.resumeConnection(), true);
    const temporary = await restarted.mf.getD1Database("DB");
    await temporary.prepare("INSERT INTO exchange_links VALUES('guidedLock','step','previous worker',9999999999999)").run();
    await temporary.prepare("UPDATE exchange_pair SET lease=9999999999999").run();
    await restarted.stop();
    assert.deepEqual(status(dir), first);
    const cache = "guided-cache/artwork.dst";
    await withWorkspace(dir, first.id, async ({ DB, DESIGNS }) => {
      await stage(DB, "rehearsed");
      await put(DB);
      await DESIGNS.put(cache, Buffer.from("stitched"), { customMetadata: { filename: "sample.dst" } });
      await DESIGNS.put("order-files/sample", Buffer.from("practice only"));
    });
    const again = await server.startServer({ dataDir: dir });
    const reopened = await again.mf.getD1Database("DB");
    assert.equal(await reopened.prepare("SELECT 1 FROM exchange_links WHERE kind='guidedLock'").first(), null);
    assert.equal((await reopened.prepare("SELECT lease FROM exchange_pair").first()).lease, 0);
    await again.stop();
    await assert.rejects(changeWorkspace(dir, "promote"), /migration has changed/);
    await withWorkspace(dir, first.id, ({ DB }) => DB.prepare(
      "UPDATE exchange_links SET local=json_set(local,'$.automatic',1) WHERE kind='guided' AND remote='state'").run());
    await assert.rejects(changeWorkspace(dir,"reset"), /Confirm Finish connection/);
    await withWorkspace(dir, first.id, ({ DB }) => DB.prepare(
      "UPDATE exchange_links SET local=json_set(local,'$.automatic',0,'$.reviewPages',2,'$.reviewed',1) WHERE kind='guided' AND remote='state'").run());
    await assert.rejects(changeWorkspace(dir, "reset"), /confirm all practice differences/);
    await withWorkspace(dir, first.id, ({ DB }) => stage(DB, "rehearsed"));
    const seal = path.join(dest, "recovery.json");
    fs.renameSync(seal, seal + ".moved");
    await assert.rejects(changeWorkspace(dir, "reset"), /could not be verified/);
    fs.renameSync(seal + ".moved", seal);
    await changeWorkspace(dir, "reset");
    const afterReset = await server.startServer({ dataDir: dir });
    assert.equal(afterReset.hybridActive, true);
    await afterReset.stop();
    await withWorkspace(dir, first.id, async ({ DB, DESIGNS }) => {
      assert.equal(await testRecord(DB), null);
      assert.deepEqual(JSON.parse((await DB.prepare(query).first()).local), { phase: "ready", sample: "carry" });
      const saved = await DESIGNS.get(cache);
      assert.equal(saved.customMetadata.filename, "sample.dst");
      assert.equal(saved.body.toString(), "stitched");
      assert.equal(await DESIGNS.get("order-files/sample"), null);
      await stage(DB, "activating");
    });
    await assert.rejects(changeWorkspace(dir, "cancel"), /migration has changed/);
    await withWorkspace(dir, first.id, async ({ DB }) => stage(DB, "discarding"));
    // Cut off the second rename. Startup completes the decision before opening any DB.
    const rename = fs.renameSync;
    try {
      fs.renameSync = (from, to) => {
        if (path.basename(from) === "original") throw Error("power cut");
        return rename(from, to);
      };
      await assert.rejects(changeWorkspace(dir, "cancel"), /power cut/);
    } finally { fs.renameSync = rename; }
    let busy = 0;
    try {
      fs.renameSync = (from, to) => {
        if (path.basename(from) === "original" && busy++ < 2)
          throw Object.assign(Error("scanner"), { code: "EBUSY" });
        return rename(from, to);
      };
      assert.equal(recoverWorkspace(dir).active, false);
      assert.equal(busy, 3);
    } finally { fs.renameSync = rename; }
    assert.equal(fs.existsSync(path.join(dir, "state/files/designs", cache)), false);
    assert.equal(await current(DB => DB.prepare(query).first()), null);
    const rollback = await current(DB=>DB.prepare("SELECT local FROM exchange_links WHERE kind='guidedApproval'").first());
    assert.equal(JSON.parse(rollback.local).rollbackPending,1);
    await current(DB=>DB.prepare("UPDATE exchange_links SET local=json_remove(local,'$.rollbackPending') WHERE kind='guidedApproval'").run());
    const second = await changeWorkspace(dir, "prepare");
    await assert.rejects(withWorkspace(dir, first.id, () => {}), /no longer current/);
    await withWorkspace(dir, second.id, async ({ DB, DESIGNS }) => {
      await put(DB);
      await DESIGNS.put(cache, Buffer.from("cached"));
      await DESIGNS.put("order-files/hybrid/real.dst", Buffer.from("final"));
      await stage(DB, "activated");
    });
    await assert.rejects(changeWorkspace(dir, "cancel"), /migration has changed/);
    assert.equal((await changeWorkspace(dir, "promote")).active, false);
    const after = path.join(dir, "backups", "after-hybrid-" + second.id);
    assert.ok(server.openWithKey(after, server.recoveryKey(dir).key).secrets);
    assert.ok(fs.existsSync(path.join(after, "files/designs/order-files/hybrid/real.dst")));
    assert.ok(!fs.existsSync(path.join(after,"files/designs",cache)));
    const promoted = await server.startServer({ dataDir: dir });
    assert.equal(promoted.hybridActive, false);
    await promoted.stop();
    assert.equal((await current(testRecord)).value, "yes");
    assert.equal(fs.existsSync(path.join(dir, "state/files/designs", cache)), false);
    assert.equal(fs.existsSync(path.join(dir, "state/files/.meta/designs", cache + ".json")), false);
    assert.equal(fs.readFileSync(path.join(dir, "state/files/designs/order-files/hybrid/real.dst"), "utf8"), "final");
    assert.ok(fs.existsSync(path.join(dest, "recovery.json")));
    // The verified backup remains loadable, including after promotion.
    await server.restoreChecked(dir, dest);
    assert.equal(await current(testRecord), null);
    console.log("Desktop rehearsal, restart, reset, interrupted cancellation and promotion: true");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
