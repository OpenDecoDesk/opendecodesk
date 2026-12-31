// Browser consent is a one-time, short-lived grant to a particular desktop pairing key.
// The public approval link has no credential. Only the desktop can unwrap the web-generated
// migration secret. Normal exchange uses its own channel and survives expiration of this grant.
import { desktopReplacement, webReplacement, replacementReceipt } from "./hybridReplacement.js";
import { VERSION,MIGRATION,CLOCK,DURATION,rsa,encode,b64,raw,tokenFor,check,expired,update,unavailable,uuid,validTime,webOrigin,parseLink,webContext,post,verifyOwner } from "./hybridApprovalCommon.js";
import { adminUser } from "./adminAuth.js";
import { isDesktopEdition } from "./hostConfig.js";
import { desktopRecovery, newRecovery, recoveryPart, recoveryStep } from "./hybridRecovery.js";
import { backupForGrant } from "./hybridReadiness.js";
import { siteBackup, makeSiteBackup } from "./siteBackup.js";

const allowed = new Set(["backup","read","plan","inspect","art","stage","page","finish","cancel","progress"]);
async function current(db) {
  const row = await db.prepare("SELECT local FROM exchange_links WHERE kind='guidedApproval' AND remote='current'").first();
  return row ? JSON.parse(row.local) : null;
}
const live = r => r && !r.revoked && r.expires>Date.now();
const activePair = db => db.prepare("SELECT workspace,peer,revoked FROM exchange_pair WHERE id=1").first();
const record = (db,r) => db.prepare("INSERT OR REPLACE INTO exchange_links(kind,remote,local,revision) VALUES('guidedApproval','current',?,?)").bind(JSON.stringify(r),r.expires);
const cas = (db,old,r) => db.prepare("UPDATE exchange_links SET local=?,revision=? WHERE kind='guidedApproval' AND remote='current' AND local=? RETURNING remote")
  .bind(JSON.stringify(r),r.expires,JSON.stringify(old)).first();
export async function expireApproval(env,id) {
  const db=env.DB;
  const grant=await current(db);
  const source=grant?.identity.id===id && grant.secret ? grant : await rollbackRecord(db,id);
  const statements=[];
  // Precompute a single confirmation while the secret still exists. No credential
  // survives emergency revocation. The receipt stays unavailable while a staged
  // transfer or live pairing remains, even if cleanup failed after revocation.
  if (source?.redeemed) {
    const proof=b64(await crypto.subtle.sign("HMAC",await hmac(raw(source.secret),"sign"),cancelledMessage(source.identity)));
    statements.push(db.prepare(`INSERT OR IGNORE INTO exchange_links(kind,remote,local,revision)
      SELECT 'guidedEmergency',?,?,0 WHERE EXISTS(SELECT 1 FROM exchange_stage
        WHERE id=1 AND json_extract(material,'$.guided')=?)
        AND NOT EXISTS(SELECT 1 FROM exchange_pair)`).bind(id,proof,id));
  }
  await db.batch([
    ...statements,
    db.prepare(`UPDATE exchange_links SET revision=0,
      local=json_object('identity',json_extract(local,'$.identity'),'revoked',json('true'),'expires',0)
      WHERE kind='guidedApproval' AND remote='current' AND json_extract(local,'$.identity.id')=?`).bind(id),
    db.prepare("DELETE FROM exchange_links WHERE kind='guidedRollback' AND remote=?").bind(id)
  ]);
}
async function rollbackRecord(db,id) {
  const row=await db.prepare("SELECT local FROM exchange_links WHERE kind='guidedRollback' AND remote=? AND revision>?")
    .bind(id,Date.now()).first();
  return row && JSON.parse(row.local);
}
// Before cleaning up a stage, retire the broad permission atomically. Only an
// authenticated retry of the same rollback receipt may use this short-lived record.
export async function retireForRollback(env,id) {
  const db=env.DB, old=await current(db);
  if (await rollbackRecord(db,id)) return;
  check(!isDesktopEdition(env) && live(old) && old.redeemed && old.identity.id===id,expired);
  const retry={identity:old.identity,secret:old.secret,expires:old.expires,redeemed:true};
  const retired={identity:old.identity,revoked:true,expires:0};
  const [,changed]=await db.batch([
    db.prepare(`INSERT OR IGNORE INTO exchange_links(kind,remote,local,revision)
      SELECT 'guidedRollback',?,?,? WHERE EXISTS(SELECT 1 FROM exchange_links
      WHERE kind='guidedApproval' AND remote='current' AND local=? AND revision>?)`)
      .bind(id,JSON.stringify(retry),old.expires,JSON.stringify(old),Date.now()),
    db.prepare(`UPDATE exchange_links SET local=?,revision=0 WHERE kind='guidedApproval' AND remote='current'
      AND local=? AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='guidedRollback' AND remote=?) RETURNING remote`)
      .bind(JSON.stringify(retired),JSON.stringify(old),id)
  ]);
  check(changed.results?.length===1 || await rollbackRecord(db,id),expired);
}
// Called only after requireAdmin. Check the password again using the same rate budgets as key setup.
async function setupLink(token,origin) {
  const link=await parseLink(token,origin);
  check(link.request.automaticSetup===1,"Update the desktop app and start a new connection.");
  return link;
}
export async function webApproval(env,body,request,emergency) {
  const db=env.DB, me=adminUser(request);
  check(!isDesktopEdition(env) && me?.role==="admin" && me.id && !me.bootstrap && !me.pending,"Sign in with your web administrator account.");
  const origin=webOrigin(new URL(request.url).origin), hostname=new URL(origin).hostname;
  if (body.op==="approvalReplaceInfo") return webReplacement(env,body,origin);
  const old=await current(db);
  const paired=await activePair(db);
  const stage=await db.prepare("SELECT material FROM exchange_stage WHERE id=1").first();
  const staged=stage && JSON.parse(stage.material);
  const sameStage = i => !staged || (staged.workspace===i.workspace && staged.peer===i.publicKey && staged.guided===i.id);
  const resumable=!!(staged && old?.redeemed && !old.revoked && old.expires<=Date.now() && sameStage(old.identity) && old.identity.origin===origin);
  if (body.op==="approvalInfo") {
    if (paired) return {active:false};
    const info = {active:!!live(old),staged:!!stage,resumable};
    if (old && sameStage(old.identity) && (stage || live(old))) Object.assign(info,{id:old.identity.id,device:old.identity.device,expires:old.expires,redeemed:!!old.redeemed});
    if (!body.token || staged) return info;
    const link=await setupLink(body.token,origin);
    check(sameStage(link.identity),"This migration belongs to another desktop.");
    const proposal={device:link.identity.device,code:link.code,expires:link.expires,...await webContext(db)};
    return {...info,proposal,recovery:live(old) ? null : await siteBackup(env,hostname)};
  }
  // Saves a copy in the site's own Cloudflare account. It grants nothing, so it doesn't ask for the password.
  if (body.op==="approvalBackup") {
    check(body.confirm===true && !paired && !staged,"Back up from the approval page before migration starts.");
    try { return {run:await makeSiteBackup(env,{id:body.id,hostname})}; }
    catch(e) { check(!e?.userFacing,e?.message); throw e; }
  }
  check(["approvalGrant","approvalRevoke","approvalEmergency","approvalReplaceGrant","approvalResume"].includes(body.op) && body.confirm===true,"Confirm your choice before continuing.");
  await verifyOwner(db,env,request,me,body);
  if (body.op==="approvalReplaceGrant") return webReplacement(env,body,origin);
  check(!paired,"This site is already paired. Use the paired device controls.");
  if (body.op!=="approvalGrant") {
    check(old && old.identity.id===body.id && sameStage(old.identity),"The approval changed. Reload before continuing.");
    if(body.op==="approvalResume") {
      check(resumable && body.reviewed===true,"Review the paused migration. Only the original desktop can resume an expired approval.");
      check(old.identity.scope===(await webContext(db)).scope,"The business or shops changed. Review recovery before continuing.");
      const renewed={...old,expires:Date.now()+DURATION};
      check(await db.prepare(`UPDATE exchange_links SET local=?,revision=?
        WHERE kind='guidedApproval' AND remote='current' AND local=?
          AND EXISTS(SELECT 1 FROM exchange_stage WHERE id=1 AND json_extract(material,'$.guided')=?)
          AND NOT EXISTS(SELECT 1 FROM exchange_pair) RETURNING remote`)
        .bind(JSON.stringify(renewed),renewed.expires,JSON.stringify(old),old.identity.id).first(),expired);
      return {approved:true,expires:renewed.expires};
    }
    if (body.op==="approvalEmergency") {
      check(stage && body.reviewed===true && typeof emergency==="function","Review duplicate records before emergency recovery.");
      await expireApproval(env,body.id);
      return await emergency(old.identity);
    }
    await expireApproval(env,body.id);
    return {revoked:true};
  }
  const link=await setupLink(body.token,origin);
  check(!live(old),"Revoke the existing approval before approving another desktop.");
  check(body.code===link.code && !staged,"The desktop and the approval code must match. Resolve any active migration first.");
  check(body.scope===(await webContext(db)).scope,"The business or shops changed. Review the approval again.");
  const secret=crypto.getRandomValues(new Uint8Array(32));
  const r={identity:{...link.identity,scope:body.scope},expires:link.expires,secret:b64(secret),wrapped:b64(await crypto.subtle.encrypt(rsa,link.key,secret)),redeemed:false};
  check(!await db.prepare("SELECT 1 FROM exchange_links WHERE kind='guidedUsed' AND remote=?").bind(link.identity.id).first(),expired);
  // The site's own backup: the page says which one it showed, and the details come from here.
  let proof=body;
  if (body.siteBackup!==undefined) {
    const {backup,problem}=await siteBackup(env,hostname,{at:body.siteBackup});
    check(backup,problem ? problem+" Try again, or enter a backup yourself." : "That web backup is no longer available. Open the approval link again to review the current one.");
    r.cloudBackup=backup;
    proof={backup:{...backup,coverage:"database",verified:true}};
  }
  if (body.backup===undefined && body.siteBackup===undefined)
    r.recovery=await newRecovery(env,r.identity.id,body.password);
  const evidence=r.recovery ? db.prepare(`DELETE FROM global_settings WHERE key='hybridWebBackup' AND EXISTS(
    SELECT 1 FROM exchange_links WHERE kind='guidedApproval' AND remote='current' AND local=?)`).bind(JSON.stringify(r))
    : backupForGrant(env,proof,r);
  check(live(r),expired);
  // The tombstone survives revocation. Only one concurrent grant can take the current slot.
  const [grant]=await db.batch([
    db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
      SELECT 'guidedApproval','current',?,? WHERE NOT EXISTS(SELECT 1 FROM exchange_pair)
      AND NOT EXISTS(SELECT 1 FROM exchange_stage)
      AND NOT EXISTS(SELECT 1 FROM exchange_links WHERE kind='guidedUsed' AND remote=?)
      ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=excluded.revision
      WHERE exchange_links.revision<=? RETURNING remote`).bind(JSON.stringify(r),r.expires,r.identity.id,Date.now()),
    db.prepare(`INSERT OR IGNORE INTO exchange_links(kind,remote,local,revision)
      SELECT 'guidedUsed',?,?,? WHERE EXISTS(SELECT 1 FROM exchange_links WHERE kind='guidedApproval' AND local=?)`)
      .bind(r.identity.id,r.identity.id,r.expires,JSON.stringify(r)),
    evidence,
    db.prepare("DELETE FROM exchange_links WHERE kind='guidedUsed' AND revision<?").bind(Date.now()-CLOCK),
    db.prepare("DELETE FROM exchange_links WHERE kind='guidedRollback' AND revision<=?").bind(Date.now())
  ]);
  check(grant.results?.length===1,"This link was already used or another desktop was approved. Refresh this page.");
  return {approved:true,expires:r.expires};
}

const signed = (m,origin) => encode(JSON.stringify(["odd-guided-v1",origin,m.id,m.verb,m.nonce,m.time,m.fields]));
const hmac = (key,use) => crypto.subtle.importKey("raw",key,{name:"HMAC",hash:"SHA-256"},false,[use]);
const cancelledMessage = i => encode(JSON.stringify(["odd-cancelled-v1",i.id,i.origin,i.workspace,i.publicKey]));

// The public endpoint never accepts an admin session in place of a device signature.
// Credentials, nonces and requests are purpose-bound and separate from daily exchange.
export async function approvalTransport(env,m,origin,dispatch) {
  check(!isDesktopEdition(env) && webOrigin(origin)===origin,unavailable);
  if (m.verb==="replacementReceipt") return replacementReceipt(env,m,origin);
  if (m.verb==="hello") return {clock:Date.now(),automaticSetup:1,version:VERSION,migration:MIGRATION};
  check(uuid(m.id),expired);
  if (m.verb==="cancelStatus") {
    const receipt=await env.DB.prepare(`SELECT local FROM exchange_links WHERE kind='guidedEmergency' AND remote=?
      AND NOT EXISTS(SELECT 1 FROM exchange_stage WHERE json_extract(material,'$.guided')=?)
      AND NOT EXISTS(SELECT 1 FROM exchange_pair)`).bind(m.id,m.id).first();
    return {proof:receipt?.local || null};
  }
  const db=env.DB, retry=m.verb==="cancel" && await rollbackRecord(db,m.id);
  const r=retry || await current(db);
  if (m.verb==="poll" && (!r || r.identity.id!==m.id)) return {pending:true};
  check(live(r) && r.identity.id===m.id && r.identity.origin===origin && (retry || !(await activePair(db))),
    r?.redeemed && !r.revoked && r.expires<=Date.now() ? "Approval expired. On the website open Settings → Website connection to review the transfer. If sales are paused, resume on the approved computer or review cancellation there." : expired);
  if (m.verb==="poll") return {wrapped:r.wrapped,redeemed:r.redeemed,expires:r.expires};
  check(validTime(m.time) && uuid(m.nonce) && typeof m.mac==="string" && m.mac.length===44 &&
    (m.verb==="redeem" || m.verb==="confirm" || allowed.has(m.verb)), "Check the desktop clock, exchange version and approval.");
  let good=false;
  try { good=await crypto.subtle.verify("HMAC",await hmac(raw(r.secret),"verify"),raw(m.mac),signed(m,origin)); } catch { /* malformed */ }
  check(good,"This request did not come from the approved desktop.");
  if (m.verb==="redeem") {
    const active={...r,redeemed:true,expires:Date.now()+DURATION};
    check(!r.redeemed && live(r) && await cas(db,r,active),expired);
    return {approved:true,expires:active.expires};
  }
  check(r.redeemed && live(r),expired);
  // Signed, time-limited, read-only file pages require no nonce writes.
  // The database checkpoint and final receipt still consume a nonce.
  if(m.verb==="backup" && m.fields?.part===true) return recoveryPart(env,r,m.fields);
  // A fresh nonce on every request lets the original desktop backup cancel an interrupted move.
  // Retire only nonces whose signed timestamps are outside the accepted clock window.
  // Prefix the primary key with expiry to avoid scanning a busy migration on every page.
  const orderTime=n=>String(n).padStart(16,"0");
  const [used]=await db.batch([
    db.prepare(`INSERT OR IGNORE INTO exchange_links(kind,remote,local,revision)
      SELECT 'guidedNonce',?,?,? WHERE EXISTS(SELECT 1 FROM exchange_links WHERE kind=? AND remote=? AND local=? AND revision>?)
      AND (?=1 OR NOT EXISTS(SELECT 1 FROM exchange_pair)) RETURNING remote`)
      .bind(orderTime(m.time+CLOCK)+"/"+m.nonce,m.nonce,m.time+CLOCK,retry?"guidedRollback":"guidedApproval",
        retry?m.id:"current",JSON.stringify(r),Date.now(),retry?1:0),
    db.prepare("DELETE FROM exchange_links WHERE kind='guidedNonce' AND remote<?").bind(orderTime(Date.now()-CLOCK))
  ]);
  check(used.results?.length===1,"Request expired or already used. Retry from the desktop.");
  if (retry) {
    check(m.fields?.rollback===r.identity.workspace,"Restore the original desktop before cancelling.");
    // An interrupted cleanup can be retried. Never act on a later migration.
    const pending=await db.prepare("SELECT 1 FROM exchange_stage WHERE id=1 AND json_extract(material,'$.guided')=?").bind(m.id).first();
    if(!pending) return {cancelled:true};
  }
  if (m.verb==="confirm") return {approved:true,expires:r.expires};
  if (["read","plan","stage"].includes(m.verb) || (m.verb==="page" && m.fields?.trial)) check(r.identity.scope===(await webContext(db)).scope,
    "The business or shops changed. Review a new approval before pausing sales.");
  // A bucket can be exposed between approval and the pause. Reconfirm the
  // exact cloud receipt before relying on it, without locking out a resume.
  const cloud=r.cloudBackup || (r.recovery?.database?.source==="cloudflare" && r.recovery.database);
  if(cloud && (m.verb==="stage" || (r.cloudBackup && m.verb==="backup")) &&
     !await db.prepare("SELECT 1 FROM exchange_stage WHERE id=1").first()) {
    const found=await siteBackup(env,new URL(origin).hostname,{at:cloud.at});
    check(found.backup?.bytes===cloud.bytes,found.problem || "Verify a fresh private website backup before continuing.");
  }
  if(m.verb==="backup") return recoveryStep(env,r,m.fields?.ack,m.fields);
  if(r.recovery && !r.recovery.done && ["plan","stage","page"].includes(m.verb))
    check(false,"Finish the website backup before moving records.");
  return await dispatch(m.verb,m.fields,r.identity);
}

async function device(env) {
  check(isDesktopEdition(env),"Open this step in the desktop program.");
  const d=await env.DB.prepare("SELECT * FROM exchange_pair WHERE id=1 AND side='desktop' AND revoked=0").first();
  check(d,"Prepare this desktop for pairing first.");
  return d;
}
async function deviceKey(d,r,use) {
  check(r.wrapped &&
    r.identity.workspace===d.workspace && r.identity.publicKey===d.publicMaterial,expired);
  try {
    const privateKey=await crypto.subtle.importKey("pkcs8",raw(d.privateMaterial),rsa,false,["decrypt"]);
    return await hmac(await crypto.subtle.decrypt(rsa,privateKey,raw(r.wrapped)),use);
  } catch { check(false,"Use the original approved desktop to continue."); }
}
async function send(d,r,verb,fields={}) {
  check(live(r) || (verb==="confirm" && r.redeemed && !r.revoked),expired);
  const {origin,id}=r.identity;
  const key=await deviceKey(d,r,"sign");
  const m={id,verb,time:Date.now(),nonce:crypto.randomUUID(),fields};
  m.mac=b64(await crypto.subtle.sign("HMAC",key,signed(m,origin)));
  return post(origin,m);
}
async function refreshGrant(db,d,r) {
  // Ask only for the expiry already granted by a reauthenticated web owner.
  // An expired grant cannot sign any migration operation until this succeeds.
  const ack=await send(d,r,"confirm");
  check(ack.approved && Number.isSafeInteger(ack.expires) && ack.expires>Date.now() && ack.expires<=Date.now()+DURATION+CLOCK,expired);
  const renewed={...r,expires:ack.expires};
  check(await cas(db,r,renewed),"The approval changed. Retry from this computer.");
  return renewed;
}
export async function guidedCall(env,op,fields={}) {
  check(allowed.has(op) || op==="cancelStatus","Unknown migration step.");
  const d=await device(env), r=await current(env.DB);
  check(r?.redeemed,expired);
  if(op==="cancelStatus") {
    const key=await deviceKey(d,r,"verify");
    const {proof}=await post(r.identity.origin,{id:r.identity.id,verb:"cancelStatus"});
    if(typeof proof!=="string" || proof.length!==44) return {cancelled:false};
    let valid=false;
    try { valid=await crypto.subtle.verify("HMAC",key,raw(proof),cancelledMessage(r.identity)); } catch { /* unconfirmed */ }
    return {cancelled:valid};
  }
  const grant=live(r)?r:await refreshGrant(env.DB,d,r);
  if(op==="backup") return desktopRecovery(env,grant,params=>send(d,grant,op,params),async (hash,recoveryPosition)=>{
    check(await cas(env.DB,grant,{...grant,recoveryAck:hash,recoveryPosition}),"Desktop backup changed. Retry.");
  },fields.allowLarge);
  return send(d,grant,op,fields);
}
function view(r) {
  if (!live(r)) {
    if (!r?.redeemed || r.revoked) return {approved:false};
    const {origin,id,device}=r.identity;
    return {approved:false,expired:true,rollbackPending:!!r.rollbackPending,redeemed:true,origin,id,device,expires:r.expires};
  }
  const {origin,device,id}=r.identity;
  return {approved:!!r.redeemed,rollbackPending:!!r.rollbackPending,origin,device,id,expires:r.expires,clockSkewMs:r.clockSkewMs,versionMatch:true,
    ...(r.redeemed ? {} : {url:origin+"/?oddApproval="+r.token+"#exchange",code:r.code})};
}
export async function desktopApproval(env,body) {
  if (body.op.startsWith("approvalReplace")) return desktopReplacement(env,body);
  const d=await device(env), db=env.DB, old=await current(db);
  const same=old && old.identity.workspace===d.workspace && old.identity.publicKey===d.publicMaterial;
  if (body.op==="approvalStatus") {
    // The original desktop copy may have been restored after a 48-hour pause.
    // Recover a renewed rollback permission before offering another migration.
    if (same && old.redeemed && !live(old)) {
      try { return view(await refreshGrant(db,d,old)); } catch { /* still expired or offline */ }
    }
    return view(same ? old : null);
  }
  if (body.op==="approvalStart") {
    const origin=webOrigin(body.url);
    const hello=await post(origin,{verb:"hello"});
    check(hello.automaticSetup===1,"Update the website before connecting this desktop.");
    check(hello.version===VERSION && hello.migration===MIGRATION,update);
    check(validTime(hello.clock),"The web and desktop clocks differ by more than two minutes. Correct the time on this computer.");
    const created=Date.now(), token=tokenFor({origin,automaticSetup:1,id:crypto.randomUUID(),created,device:String(body.device || "Desktop").trim(),
      migration:MIGRATION,version:VERSION,workspace:d.workspace,publicKey:d.publicMaterial});
    const {identity,expires,code}=await parseLink(token,origin);
    const r={identity,expires,code,token,clockSkewMs:hello.clock-created};
    await record(db,r).run();
    return view(r);
  }
  check(body.op==="approvalPoll" && same && live(old),expired);
  const {origin,id}=old.identity;
  const poll=await post(origin,{verb:"poll",id});
  if (poll.pending) {
    check(!old.redeemed,expired);
    return view(old);
  }
  check(typeof poll.wrapped==="string" && poll.wrapped.length===344 && (!old.wrapped || old.wrapped===poll.wrapped),expired);
  const next={...old,wrapped:poll.wrapped};
  // A lost redemption response is recovered by an authenticated status check. The
  // original approval is never redeemed twice, even if two windows poll at once.
  const ack=await send(d,next,poll.redeemed ? "confirm" : "redeem");
  const expires=poll.redeemed ? poll.expires : ack.expires;
  check(Number.isSafeInteger(expires) && expires>Date.now() && expires<=Date.now()+DURATION+CLOCK,expired);
  next.expires=expires;
  next.redeemed=true;
  delete next.token;
  check(await cas(db,old,next),"The approval changed. Refresh the page.");
  return view(next);
}
