// Guided approval fills in the website's own database backup: the one Update now saved, or one made from the page.
// Real SQL and the real approval code; Cloudflare is a stand-in. Invented data.
const assert = require("node:assert/strict"), fs = require("node:fs");
const { createD1 } = require("./testlib/d1-shim");
const { seedSession } = require("./testlib/platform-db");
const { requireAdmin, setUserPassword } = require("./functions/_lib/adminAuth.js");
const { exchange } = require("./functions/_lib/exchange.js");
const { webApproval, desktopApproval } = require("./functions/_lib/hybridApproval.js");
const { siteBackup, makeSiteBackup, SITE_BACKUP_RUN_KEY } = require("./functions/_lib/siteBackup.js");
const { SELF_UPDATE_RUN_KEY, BACKUP_BUCKET, STEP_LOCK_MS, LEFT_RUN_MS } = require("./functions/_lib/selfUpdate.js");
const origin = "https://admin.example.com", host = "admin.example.com", password = "local test for approval";
const cookie = "sess_" + "a".repeat(48), secret = "local approval test setup";
const HOUR = 3600000, API = "/client/v4/accounts/acct-1";

async function site(EDITION, extra) {
  const DB = await createD1();
  DB.execFile(fs.readFileSync("schema.sql", "utf8"));
  return { DB, EDITION, PROXY_ADMIN_PASSPHRASE: secret, SIGNING_SECRET: secret, ...extra };
}
// Cloudflare: the Worker's settings, D1 (checked against the site's own database), R2 and the export download.
function cloudflare(db) {
  const cf = { dbId: "db-1", r2On: true, bucket: false, files: new Map(), polls: 2, calls: [], exports: 0, listStatus: 200, sql: "CREATE TABLE t(x);" };
  const json = (status, body) => Response.json(body, { status });
  const ok = result => json(200, { success: true, errors: [], result });
  const no = (status, code, message) => json(status, { success: false, errors: [{ code, message }] });
  cf.fetch = async (url, init = {}) => {
    const u = new URL(url), method = init.method || "GET", p = u.pathname.replace(API, "");
    cf.calls.push(method + " " + p);
    if (cf.down) throw new TypeError("network");
    if (cf.stall) return new Response(new ReadableStream({}));   // headers, then nothing
    if (cf.refuse && cf.refuse.test(method + " " + p)) return no(403, 1, "opendecodesk-db db-1 refused by " + BACKUP_BUCKET);
    if (u.host === "export.example.test") return new Response(cf.sql);
    assert.equal(u.host, "api.cloudflare.com");
    assert.equal(init.headers.Authorization, "Bearer cf-key");
    if (p === "/workers/scripts/desk/settings") return ok({ bindings: [{ name: "DB", type: "d1", id: cf.dbId }] });
    if (p === "/d1/database/" + cf.dbId + "/query") { const { sql, params } = JSON.parse(init.body); return ok([{ success: true, results: cf.otherDb ? [] : db.q(sql, ...params) }]); }
    if (p.endsWith("/domains/managed")) return ok(cf.unknown ? {} : { enabled: !!cf.exposed });
    if (p.endsWith("/domains/custom")) return ok({ domains: cf.custom ? [{domain:"example.test"}] : [] });
    if (p === "/r2/buckets") {
      if (!cf.r2On) return no(403, 10042, "Please enable R2 through the Cloudflare Dashboard.");
      if (cf.bucket) return no(409, 10004, "The bucket you tried to create already exists.");
      cf.bucket = true; return ok({});
    }
    if (p.endsWith("/time_travel/bookmark")) return ok({ bookmark: "bm-1" });
    if (p.endsWith("/export")) {
      if (!JSON.parse(init.body).current_bookmark) cf.exports++;
      return cf.polls-- > 0 ? ok({ at_bookmark: "ex", status: "active" }) : ok({ status: "complete", result: { signed_url: "https://export.example.test/dump" } });
    }
    const files = `/r2/buckets/${BACKUP_BUCKET}/objects`;
    if (p === files) {
      if (cf.listStatus !== 200) return no(cf.listStatus, 1, "refused");
      return ok([...cf.files].filter(([k]) => k.startsWith(u.searchParams.get("prefix"))).map(([key, size]) => ({ key, size })));
    }
    if (method === "PUT" && p.startsWith(files + "/")) { cf.files.set(decodeURIComponent(p.slice(files.length + 1)), init.body.byteLength); return ok({}); }
    return no(404, 0, "no route " + p);
  };
  return cf;
}

async function run() {
  const w = await site("web", { CF_API_TOKEN: "cf-key", CF_ACCOUNT_ID: "acct-1", CF_WORKER_NAME: "desk" }), d = await site("desktop");
  const cf = cloudflare(w.DB);
  global.fetch = cf.fetch;
  const user = await seedSession(w.DB, cookie, new Date(Date.now() + HOUR).toISOString());
  await setUserPassword(w, user, password);
  const req = new Request(origin + "/api/orders", { method: "POST", headers: { Origin: origin, Cookie: "__Host-odd_admin=" + cookie, "CF-Connecting-IP": "203.0.113.9" } });
  assert.ok(!await requireAdmin(w, { kind: "admin" }, "", req, "denied", "admin"));
  w.DB._raw.exec("INSERT INTO orgs(orgId,subdomain,name,createdAt,updatedAt) VALUES('first','first','Sample shop','t','t')");
  const replies = [];
  const web = async (op, fields = {}) => { const r = await webApproval(w, { op, ...fields }, req); replies.push(r); return r; };
  const put = (key, value) => w.DB.q("INSERT OR REPLACE INTO global_settings(key,value) VALUES(?,?)", key, JSON.stringify(value));
  const get = key => { const r = w.DB.q("SELECT value FROM global_settings WHERE key=?", key)[0]; return r && JSON.parse(r.value); };
  const drop = key => w.DB.q("DELETE FROM global_settings WHERE key=?", key);
  await exchange(d, { op: "pair", confirm: true }, "Owner");
  // What desktopApproval's Start puts in the link (its own fetch, "hello", is answered here).
  global.fetch=async()=>Response.json({status:"ok",clock:Date.now(),version:5,migration:4});
  await assert.rejects(desktopApproval(d,{op:"approvalStart",url:origin}),/Update the website/);
  global.fetch=cf.fetch;
  const link = async () => {
    global.fetch = async () => Response.json({ status: "ok", clock: Date.now(), automaticSetup: 1, version: 5, migration: 4 });
    const p = await desktopApproval(d, { op: "approvalStart", url: origin, device: "Shop computer" });
    global.fetch = cf.fetch;
    return { token: new URL(p.url).searchParams.get("oddApproval"), code: p.code };
  };
  const updated = (over = {}, dbId = "db-1") => {
    const at = new Date(Date.now() - 2 * HOUR).toISOString(), key = `opendecodesk-db-${dbId}-20261228T115519Z-before-2026.12.28.01.sql`;
    const backup = { bucket: BACKUP_BUCKET, key, bytes: 1395895, at, ...over };
    put(SELF_UPDATE_RUN_KEY, { id: "u1", phase: "deploying", target: "2026.12.28.01", dbId, updatedAt: at, backup });
    cf.files.set(key, 1395895);
    return backup;
  };
  const look = (env = w) => siteBackup(env, host);

  // --- Finding it
  assert.deepEqual(await look({ ...w, CF_API_TOKEN: "" }), { backup: null, canMake: false, problem: null });
  assert.deepEqual(await look({ ...w, EDITION: "desktop" }), { backup: null, canMake: false, problem: null });
  assert.deepEqual(await look(), { backup: null, canMake: true, problem: null });
  assert.equal(cf.calls.length, 0, "nothing recorded: Cloudflare isn't asked");
  const b = updated();
  assert.deepEqual(await look(), { backup: { at: b.at, bytes: 1395895 }, canMake: true, problem: null });
  assert.equal(cf.calls.length, 5);
  for (const flag of ["exposed","custom","unknown"]) {
    cf[flag]=true;
    const found=await look();
    assert.equal(found.backup,null);
    assert.match(found.problem,/R2 permissions/);
    cf[flag]=false;
  }
  assert.equal(w.DB.q("SELECT 1 FROM global_settings WHERE key LIKE 'webBackupCheck%'").length, 0, "the mark is taken away again");
  cf.otherDb = true;   // the Worker name points at the site this database was copied from
  assert.match((await look()).problem, /different database/);
  cf.otherDb = false; cf.stall = true;
  const asked = Date.now();
  assert.match((await siteBackup(w, host, { timeoutMs: 200 })).problem, /Couldn't check/);
  assert.ok(Date.now() - asked < 2000, "a stalled answer doesn't hold the page");
  cf.stall = false;
  assert.equal((await Promise.all([look(), look(), look()])).filter(x => x.backup).length, 3, "pages opened together don't upset each other");
  for (const bad of [{ at: new Date(Date.now() - 24 * HOUR - 1000).toISOString() }, { at: new Date(Date.now() + HOUR).toISOString() }, { at: "soon" }, { bytes: 0 }, { bytes: "9" }, { bytes: 1395894 },
    { bucket: "somewhere-else" }, { key: "opendecodesk-db-db-1-never-saved.sql" }, { key: "opendecodesk-db-db-2-x.sql" }]) {
    updated(bad);
    assert.equal((await look()).backup, null, JSON.stringify(bad));
  }
  updated({}, "db-9");
  assert.equal((await look()).backup, null, "a copied database's record is about the first site's database");
  updated();
  for (const [name, change] of [["refused", { listStatus: 403 }], ["unreachable", { down: true }]]) {
    Object.assign(cf, change);
    const r = await look();
    assert.ok(!r.backup && r.canMake && /Couldn't check/.test(r.problem), name);
    Object.assign(cf, { listStatus: 200, down: false });
  }

  // --- Approving with it
  let l = await link(), info = await web("approvalInfo", { token: l.token });
  assert.deepEqual(info.recovery, { backup: { at: get(SELF_UPDATE_RUN_KEY).backup.at, bytes: 1395895 }, canMake: true, problem: null });
  assert.equal((await web("approvalInfo")).recovery, undefined, "only looked up for an approval link");
  const args = { ...l, scope: info.proposal.scope, confirm: true, password };
  await assert.rejects(web("approvalGrant", { ...args, siteBackup: info.recovery.backup.at, password: "wrong" }), /password/);
  for (const wrong of ["", null, true, "2026-01-01T00:00:00.000Z"]) await assert.rejects(web("approvalGrant", { ...args, siteBackup: wrong }), /no longer available/);
  cf.down = true;
  await assert.rejects(web("approvalGrant", { ...args, siteBackup: info.recovery.backup.at }), /Couldn't check.*enter a backup yourself/);
  cf.down = false;
  assert.equal(get("hybridWebBackup"), undefined);
  // Details sent beside it are ignored: they come from the site's own record.
  await web("approvalGrant", { ...args, siteBackup: info.recovery.backup.at, backup: { at: new Date().toISOString(), bytes: 5, coverage: "database+files", verified: true } });
  assert.deepEqual(get("hybridWebBackup"), { at: info.recovery.backup.at, bytes: 1395895, coverage: "database", verified: true });
  info = await web("approvalInfo", { token: l.token });
  assert.ok(info.active && info.recovery === null);
  await web("approvalRevoke", { id: info.id, confirm: true, password });

  // --- Back up now
  drop(SELF_UPDATE_RUN_KEY); cf.files.clear(); cf.calls.length = 0;
  await assert.rejects(web("approvalBackup"), /approval page/);
  await assert.rejects(webApproval({ ...w, CF_API_TOKEN: "" }, { op: "approvalBackup", confirm: true }, req), /Connect your Cloudflare/);
  await assert.rejects(webApproval(w, { op: "approvalBackup", confirm: true }, new Request(origin)), /administrator account/);
  const step = id => web("approvalBackup", { id, confirm: true }).then(r => r.run);
  let r = await step();
  assert.ok(r.started && r.running);
  const id = r.id;
  assert.deepEqual(await step(), { id, running: true, error: null }, "pressed again: the same backup");
  assert.equal(cf.calls.length, 0);
  assert.ok((await step(id)).running);
  assert.equal(get(SITE_BACKUP_RUN_KEY).phase, "export");
  const [one, two] = await Promise.all([step(id), step(id)]);
  assert.ok([one, two].some(x => x.busy) && [one, two].some(x => !x.running && !x.error), "two pages: one works, the other waits");
  assert.equal(cf.exports, 1);
  const file = [...cf.files.keys()][0];
  assert.match(file, /^opendecodesk-db-db-1-\d{8}T\d{6}Z-before-hybrid\.sql$/);
  const before = cf.calls.length;
  assert.ok(!(await step(id)).running);
  assert.equal(cf.calls.length, before, "finished: nothing more is done");
  l = await link(); info = await web("approvalInfo", { token: l.token });
  assert.equal(info.recovery.backup.bytes, cf.sql.length);
  assert.ok(Date.now() - Date.parse(info.recovery.backup.at) < 60000);
  const older = updated();   // an older one from Update now doesn't win, but a page that showed it may still use it
  assert.equal((await look()).backup.bytes, cf.sql.length);
  assert.equal((await siteBackup(w, host, { at: older.at })).backup.bytes, 1395895);
  await assert.rejects(step("another"), /Another backup/);

  // --- What stops it. The last good backup stays usable each time.
  const start = async () => (await step()).id;
  const fails = async (why, change, undo) => {
    Object.assign(cf, change);
    const x = await step(await start());
    Object.assign(cf, undo);
    assert.ok(!x.running && why.test(x.error), x.error);
    assert.doesNotMatch(x.error, /Update now|GitHub|new update|opendecodesk-db|db-1/);
    assert.equal((await look()).backup.bytes, cf.sql.length);
  };
  for(const flag of ["exposed","custom","unknown"]) {
    await fails(/R2 permissions/, {[flag]:true}, {[flag]:false});
    const id=await start(); await step(id);
    cf[flag]=true; cf.polls=0;
    const puts=cf.calls.filter(c=>c.startsWith("PUT")).length;
    assert.match((await step(id)).error,/R2 permissions/);
    assert.equal(cf.calls.filter(c=>c.startsWith("PUT")).length,puts);
    cf[flag]=false;
  }
  await fails(/R2/, { r2On: false }, { r2On: true });
  await fails(/different database/, { otherDb: true }, { otherDb: false });
  await fails(/didn't answer in time/, { down: true }, { down: false });
  for (const [refuse, why] of [[/settings$/, /Worker's settings/], [/query$/, /D1 permission/], [/bookmark$/, /D1 permission/], [/^POST .r2/, /R2 permission/]])
    await fails(why, { refuse }, { refuse: null });
  for (const [refuse, why] of [[/export$/, /D1 permission/], [/^PUT/, /R2 permission/]]) {
    const n = await start(); await step(n); cf.refuse = refuse; cf.polls = 0;
    const x = await step(n); cf.refuse = null;
    assert.match(x.error, why); assert.doesNotMatch(x.error, /opendecodesk-db|db-1/);
  }
  // A step abandoned by a restart is taken again after its lock; one left for long is ended.
  let slow = await start(), kept = get(SITE_BACKUP_RUN_KEY), t = Date.now();
  put(SITE_BACKUP_RUN_KEY, { ...kept, busyUntil: new Date(t + STEP_LOCK_MS).toISOString() });
  assert.ok((await step(slow)).busy);
  assert.ok((await makeSiteBackup(w, { id: slow, hostname: host }, { now: t + STEP_LOCK_MS + 1 })).running);
  put(SITE_BACKUP_RUN_KEY, kept);
  assert.match((await makeSiteBackup(w, { id: slow, hostname: host }, { now: t + LEFT_RUN_MS + 60000 })).error, /stopped part-way/);
  // Update now is at its own backup: wait for it. Once that one is left behind, go on.
  const at = ms => new Date(Date.now() - ms).toISOString();
  put(SELF_UPDATE_RUN_KEY, { id: "u2", phase: "export", updatedAt: at(0) });
  await assert.rejects(step(), /Update now is backing up/);
  put(SELF_UPDATE_RUN_KEY, { id: "u2", phase: "export", updatedAt: at(HOUR) });
  assert.ok((await step()).running);
  assert.equal(get(SELF_UPDATE_RUN_KEY).phase, "export", "the update's own run is never touched");

  // Approval without form metadata starts the existing site backup automatically
  // when needed. Only the encrypted archive descriptor leaves the server.
  drop(SITE_BACKUP_RUN_KEY);drop(SELF_UPDATE_RUN_KEY);
  const {recoveryStep}=require("./functions/_lib/hybridRecovery.js");
  for(const fresh of [true,false]) {
    const oldCount=cf.exports;
    const request=await link();
    const legacy=JSON.parse(Buffer.from(request.token,"base64url"));
    delete legacy.automaticSetup;
    await assert.rejects(web("approvalInfo",{token:Buffer.from(JSON.stringify(legacy)).toString("base64url")}),/Update the desktop/);
    const {proposal}=await web("approvalInfo",{token:request.token});
    await web("approvalGrant",{...request,scope:proposal.scope,confirm:true,password});
    assert.equal(get("hybridWebBackup"),undefined);
    const current=()=>JSON.parse(w.DB.q("SELECT local FROM exchange_links WHERE kind='guidedApproval'")[0].local);
    let response,ack="";
    if(fresh) {
      updated({at:at(23*HOUR)});
      assert.ok(!(await recoveryStep(w,current(),ack)).ready);
      assert.ok(current().recovery.run);
      cf.down=true;
      await assert.rejects(recoveryStep(w,current(),ack),/didn't answer/);
      cf.down=false;
      assert.ok(!current().recovery.run);
    }
    for(let i=0;i<12;i++) {
      response=await recoveryStep(w,current(),ack);
      if(response.ready) break;
      if(response.encrypted) {
        assert.doesNotMatch(response.encrypted,/db-1|cf-key|customer|export\.example/);
        ack=require("node:crypto").createHash("sha256").update(response.encrypted).digest("hex");
      }
    }
    assert.ok(response.ready);
    assert.equal(response.backup.coverage,"database+files");
    assert.equal(cf.exports,oldCount+Number(fresh));
    assert.deepEqual(response.backup,get("hybridWebBackup"));
    assert.deepEqual(current().recovery.done,response.backup);
    assert.ok(!current().recovery.wrapped);
    if(!fresh) {
      // Model the 48-hour approval granted at redemption.
      w.DB.q("UPDATE exchange_links SET revision=? WHERE kind='guidedApproval'",Date.now()+48*HOUR);
      const before=Date.now;
      const now=before()+25*HOUR;
      Date.now=()=>now;
      try {
        for(let i=0;i<12;i++) {
          response=await recoveryStep(w,current(),ack);
          assert.ok(!response.encrypted,"files already verified");
          if(response.ready) break;
        }
        assert.ok(response.ready && response.renewal);
        assert.equal(response.backup.at,new Date(now).toISOString());
        assert.equal(cf.exports,oldCount+1);
        assert.deepEqual(response.backup,get("hybridWebBackup"));
      } finally {Date.now=before;}
    }
    await web("approvalRevoke",{id:current().identity.id,confirm:true,password});
  }

  // D1 reports the database size on reads. The SQL shim needs that metadata.
  const prepare=w.DB.prepare;
  w.DB.prepare=sql=>{
    const stmt=prepare(sql);
    if(sql.startsWith("SELECT name,type,sql FROM sqlite_master")) {
      const all=stmt.all;
      stmt.all=async()=>{const r=await all();r.meta.size_after=1048576;return r;};
    }
    return stmt;
  };
  for(const failure of [{r2On:false},{refuse:/bookmark$/},{refuse:/export$/}]) {
    drop(SITE_BACKUP_RUN_KEY);drop(SELF_UPDATE_RUN_KEY);
    Object.assign(cf,{r2On:true,refuse:null},failure);
    const request=await link();
    const {proposal}=await web("approvalInfo",{token:request.token});
    await web("approvalGrant",{...request,scope:proposal.scope,confirm:true,password});
    const current=()=>JSON.parse(w.DB.q("SELECT local FROM exchange_links WHERE kind='guidedApproval'")[0].local);
    const big={...w,IMAGES:{list:async()=>({objects:[{size:1024**3}]})}};
    const warning=await recoveryStep(big,current(),"");
    assert.equal(warning.warning.parts,21846);
    assert.ok(!current().recovery.run);
    let reply;
    for(let i=0;i<10;i++) {
      reply=await recoveryStep(w,current(),"",{allowLarge:true});
      if(reply.encrypted) break;
    }
    assert.ok(reply.encrypted && !current().recovery.run);
    assert.equal(current().recovery.pending.next.database.source,"desktop");
    const {recoveryPart}=require("./functions/_lib/hybridRecovery.js");
    const digest=data=>require("node:crypto").createHash("sha256").update(data).digest("hex");
    const ack=digest(reply.encrypted);
    // The worker integration tests don't contribute to Node coverage. Drive
    // both sides here too, with an interrupted disk write and a changing file.
    const {desktopRecovery}=require("./functions/_lib/hybridRecovery.js");
    const parts=new Map(),reads=[];
    const desktop={identity:current().identity};
    let etag="first",diskOK=false;
    const local={HYBRID_RECOVERY:{
      put:async(path,bytes)=>parts.set(path,bytes),
      get:async path=>new Response(diskOK?parts.get(path):"corrupt")
    }};
    const site={...w,IMAGES:{
      list:async()=>({objects:etag?[{key:"logo",size:70000,etag}]:[]}),
      get:async(key,{range})=>{
        assert.equal(key,"logo");
        reads.push([etag,range.offset]);
        return {etag,arrayBuffer:async()=>new Uint8Array(Math.min(70000-range.offset,range.length)).buffer};
      }
    }};
    const next=()=>desktopRecovery(local,desktop,params=>params.part?
      recoveryPart(site,current(),params):reply,(hash,position)=>{
        desktop.recoveryAck=hash;
        desktop.recoveryPosition=position;
      });
    await assert.rejects(next(),/verify the website backup/);
    assert.ok(!desktop.recoveryAck);
    diskOK=true;
    await next();
    assert.equal(desktop.recoveryAck,ack);
    await next(); // first part
    etag="replacement";
    await next(); // discard first
    await next(); // restart replacement at offset zero
    etag=null;
    await next(); // discard deleted replacement
    assert.deepEqual(reads,[["first",0],["replacement",0]]);
    assert.equal(parts.size,5);
    const finished=await recoveryPart(site,current(),{ack:desktop.recoveryAck,...desktop.recoveryPosition});
    assert.equal(finished.index,5);
    assert.equal(finished.part,false);
    const end=digest(finished.encrypted);
    const bad={...finished.cursor,data:"bad"};
    await assert.rejects(recoveryStep(w,current(),end,{cursor:bad}),/position/);
    await assert.rejects(recoveryStep(w,current(),ack,{cursor:finished.cursor}),/position/);
    assert.ok(!get("hybridWebBackup"));
    assert.ok((await recoveryStep(w,current(),end,{cursor:finished.cursor})).ready);
    await web("approvalRevoke",{id:current().identity.id,confirm:true,password});
  }
  // The audit log has one line for a backup, not one a step.
  const route = fs.readFileSync("functions/api/orders.js", "utf8");
  assert.match(route, /body\.op==="approvalBackup" \? result\.run\.started :\s*body\.op==="approvalPoll" \? result\.approved :\s*!\[/);

  assert.doesNotMatch(JSON.stringify(replies), /opendecodesk-db|db-1|cf-key|acct-1|bm-1|export\.example/, "no file, database, account or key reaches the page");
  console.log("The site's own backup: found, checked, made, refused and approved with. Passed.");
}
run().catch(e => { console.error(e); process.exitCode = 1; });
