import { VERSION,MIGRATION,DURATION,rsa,encode,b64,raw,digest,tokenFor,check,expired,update,uuid,validTime,webOrigin,parseLink,webContext,post } from "./hybridApprovalCommon.js";
import { isDesktopEdition } from "./hostConfig.js";

// A verified restore keeps the workspace and both checkpoints. A replacement gets
// fresh keys in both directions. Never copy the retired channel into the new device.
const signing={name:"ECDSA",namedCurve:"P-256",hash:"SHA-256"};
const mismatch="The restored copy does not match the latest exchange. Compare receipts and restore a matching backup before replacing this computer.";
const gifts="Review pending gift card requests and sync them before replacing this computer.";
const stale="This request no longer matches the restored computer. Check the current pairing and the backup.";
const slot=(db,name)=>db.prepare("SELECT local FROM exchange_links WHERE kind='replacement' AND remote=?").bind(name).first();
const store=(db,name,r)=>db.prepare("INSERT OR REPLACE INTO exchange_links(kind,remote,local,revision) VALUES('replacement',?,?,?)")
  .bind(name,JSON.stringify(r),r.expires);
async function existing(db,side) {
  const pair=await db.prepare(`SELECT *,
    (SELECT local FROM exchange_links WHERE kind='hybridHealth' AND remote='restore') restoredAt,
    (SELECT local FROM exchange_links WHERE kind='syncWarning' AND remote='history') warning
    FROM exchange_pair WHERE side=? AND id=1`).bind(side).first();
  check(pair?.channel && pair.peer && !pair.warning && pair.lease<Date.now(),mismatch);
  return pair;
}
async function continuity(db,p) {
  const desktop=p.side==="desktop";
  // A missing checkpoint on an older installation cannot prove which copy was restored.
  const boundary=async(kind,n)=>n ? (await db.prepare("SELECT local FROM exchange_links WHERE kind=? AND remote=?")
    .bind(kind,String(n).padStart(16,"0")).first())?.local : null;
  const sent=await boundary("sentCheckpoint",p.acknowledged);
  const received=await boundary("receivedCheckpoint",p.cursor);
  check((!p.acknowledged || sent) && (!p.cursor || received),mismatch);
  if (desktop) check(!await db.prepare("SELECT 1 FROM exchange_requests WHERE requestId LIKE 'gift/%' AND reviewedAt IS NULL LIMIT 1").first(),gifts);
  const giftIds=(await db.prepare("SELECT remote FROM exchange_links WHERE kind='giftRequest' ORDER BY remote").all()).results;
  const stock=await db.prepare("SELECT local,revision FROM exchange_links WHERE kind=? AND remote='stock'")
    .bind(desktop ? "snapshot":"publication").first();
  const web=desktop ? [p.cursor,received] : [p.acknowledged,sent];
  const local=desktop ? [p.acknowledged,sent] : [p.cursor,received];
  return {history:await digest(encode(JSON.stringify([web,local,stock?.revision || 0,stock?.local || ""]))),
    gifts:await digest(encode(JSON.stringify(giftIds.map(r=>r.remote)))),count:giftIds.length};
}
// Authenticate a public replacement link with the existing channel, using its
// own purpose and an empty payload. No device secret is ever put into the URL.
async function prove(p,data,proof) {
  const key=await crypto.subtle.importKey("raw",raw(p.channel),"AES-GCM",false,["encrypt","decrypt"]);
  const iv=proof ? raw(proof.iv) : crypto.getRandomValues(new Uint8Array(12));
  const alg={name:"AES-GCM",iv,additionalData:encode(JSON.stringify(["odd-replace-v1",data]))};
  if(proof) return crypto.subtle.decrypt(alg,key,raw(proof.tag));
  return {iv:b64(iv),tag:b64(await crypto.subtle.encrypt(alg,key,new Uint8Array()))};
}
const linkView=r=>({url:r.origin+"/?oddReplace="+r.token+"#exchange",code:r.code,expires:r.expires,device:r.device});
const payload=r=>encode(JSON.stringify([r.id,r.origin,r.workspace,r.recipient,r.signer,r.wrapped,r.expires]));
const restoreSQL="EXISTS(SELECT 1 FROM exchange_links WHERE kind='hybridHealth' AND remote='restore' AND local=?)";

// Guard every prerequisite that can change during signing. A failed match rolls
// back the entire batch via the applying CHECK, including the sealed receipt.
function rotation(db,p,next,peer,channel,state,request) {
  const desktop=p.side==="desktop";
  const more=desktop ? " AND "+restoreSQL+" AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='replacement' AND remote='pending' AND local=?) AND NOT EXISTS(SELECT 1 FROM exchange_requests WHERE requestId LIKE 'gift/%' AND reviewedAt IS NULL)" : "";
  return db.prepare(`UPDATE exchange_pair SET applying=CASE WHEN channel=? AND workspace=? AND cursor=? AND acknowledged=?
    AND lease<? AND revoked=? AND (SELECT count(*) FROM exchange_links WHERE kind='giftRequest')=? AND
    NOT EXISTS(SELECT 1 FROM exchange_links WHERE kind='syncWarning' AND remote='history') ${more}
    THEN 0 ELSE -1 END, privateMaterial=?,publicMaterial=?,peer=?,channel=?,revoked=0,lastSync=NULL WHERE id=1`)
    .bind(p.channel,p.workspace,p.cursor,p.acknowledged,Date.now(),p.revoked,state.count,
      ...(desktop ? [p.restoredAt,request] : []),next.privateKey,next.publicKey,peer,channel);
}
export async function desktopReplacement(env,body) {
  const db=env.DB;
  check(isDesktopEdition(env) && !env.HYBRID_WORKSPACE,"Use the restored desktop to replace a computer.");
  const p=await existing(db,"desktop");
  check(p.restoredAt,"Restore and verify a backup before replacing a computer.");
  const pending=await slot(db,"pending");
  const r=pending && JSON.parse(pending.local);
  if(body.op==="approvalReplaceStatus") return r?.restoredAt===p.restoredAt ? linkView(r) : {};
  const state=await continuity(db,p);
  if(body.op==="approvalReplaceStart") {
    check(body.confirm===true,"Compare the restored orders, receipts and stock first.");
    check(!r || r.restoredAt!==p.restoredAt || r.expires<=Date.now(),"Use the existing replacement link.");
    // An administrator can approve just before the link expires. Never overwrite
    // the pending private key if its sealed web receipt is waiting for pickup.
    if (r && r.restoredAt===p.restoredAt) {
      const existingReceipt=await post(r.origin,{verb:"replacementReceipt",id:r.id});
      check(existingReceipt.pending===true,"The website approved the existing request. Choose Check replacement approval.");
    }
    const origin=webOrigin(body.url || p.remoteUrl);
    const hello=await post(origin,{verb:"hello"});
    check(hello.version===VERSION && hello.migration===MIGRATION,update);
    check(validTime(hello.clock),"Check the time on this computer.");
    const keys=await crypto.subtle.generateKey({...rsa,modulusLength:2048,publicExponent:new Uint8Array([1,0,1])},true,["encrypt","decrypt"]);
    const publicKey=b64(await crypto.subtle.exportKey("spki",keys.publicKey));
    const privateKey=b64(await crypto.subtle.exportKey("pkcs8",keys.privateKey));
    const data={version:VERSION,migration:MIGRATION,replace:true,id:crypto.randomUUID(),origin,workspace:p.workspace,
      device:String(body.device || "Replacement desktop").trim(),created:Date.now(),publicKey,...state};
    const token=tokenFor({...data,proof:await prove(p,data)});
    const {code,expires}=await parseLink(token,origin,true);
    const next={...data,token,code,expires,privateKey,restoredAt:p.restoredAt};
    // Two tabs must never show different links while keeping just one private key.
    check(await db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
      SELECT 'replacement','pending',?,? WHERE ${restoreSQL}
      ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=excluded.revision
      WHERE exchange_links.local=? RETURNING remote`).bind(JSON.stringify(next),expires,p.restoredAt,pending?.local || "").first(),stale);
    return linkView(next);
  }
  check(body.op==="approvalReplacePoll" && r && r.restoredAt===p.restoredAt && r.workspace===p.workspace,stale);
  check(r.history===state.history && r.gifts===state.gifts,mismatch);
  const {receipt}=await post(r.origin,{verb:"replacementReceipt",id:r.id});
  if(!receipt) { check(r.expires>Date.now(),expired); return {pending:true}; }
  check(receipt.id===r.id && receipt.origin===r.origin && receipt.workspace===r.workspace &&
    receipt.recipient===r.publicKey && receipt.expires>Date.now(),stale);
  const previous=await crypto.subtle.importKey("spki",raw(p.peer),signing,false,["verify"]);
  check(await crypto.subtle.verify(signing,previous,raw(receipt.signature),payload(receipt)),stale);
  const privateKey=await crypto.subtle.importKey("pkcs8",raw(r.privateKey),rsa,false,["decrypt"]);
  const channel=b64(await crypto.subtle.decrypt(rsa,privateKey,raw(receipt.wrapped)));
  await db.batch([
    rotation(db,p,r,receipt.signer,channel,state,pending.local),
    db.prepare("UPDATE exchange_pair SET remoteUrl=? WHERE id=1 AND minutes>0").bind(r.origin),
    db.prepare("DELETE FROM exchange_links WHERE kind='replacement' OR (kind='hybridHealth' AND remote IN ('restore','automatic'))")
  ]);
  return {replaced:true};
}

// The caller has checked admin role for inspection, and password again for grant.
export async function webReplacement(env,body,origin) {
  const db=env.DB,p=await existing(db,"web");
  const link=await parseLink(body.token,origin,true);
  const {proof,...data}=link.request;
  check(p.workspace===data.workspace && p.peer!==data.publicKey && proof,stale);
  try { await prove(p,data,proof); } catch { check(false,stale); }
  const state=await continuity(db,p);
  check(state.gifts===data.gifts,gifts);
  check(state.history===data.history,mismatch);
  const context=await webContext(db);
  if(body.op==="approvalReplaceInfo") return {proposal:{device:data.device,code:link.code,expires:link.expires,...context}};
  check(body.op==="approvalReplaceGrant" && body.confirm && body.code===link.code && body.scope===context.scope,stale);
  const keys=await crypto.subtle.generateKey(signing,true,["sign","verify"]);
  const next={publicKey:b64(await crypto.subtle.exportKey("spki",keys.publicKey)),privateKey:b64(await crypto.subtle.exportKey("pkcs8",keys.privateKey))};
  const secret=crypto.getRandomValues(new Uint8Array(32));
  const receipt={id:data.id,origin,workspace:p.workspace,recipient:data.publicKey,signer:next.publicKey,
    wrapped:b64(await crypto.subtle.encrypt(rsa,link.key,secret)),expires:Date.now()+DURATION};
  const previous=await crypto.subtle.importKey("pkcs8",raw(p.privateMaterial),signing,false,["sign"]);
  receipt.signature=b64(await crypto.subtle.sign(signing,previous,payload(receipt)));
  check(link.expires>Date.now(),expired);
  await db.batch([
    rotation(db,p,next,data.publicKey,b64(secret),state),
    store(db,"receipt",receipt),
    db.prepare("DELETE FROM exchange_links WHERE kind='guidedApproval'")
  ]);
  return {replaced:true};
}

// A lost response can be requested again. This is only the sealed receipt for
// the current replacement, never a second grant or a plaintext credential.
export async function replacementReceipt(env,m,origin) {
  check(uuid(m.id),stale);
  const row=await slot(env.DB,"receipt");
  if(!row) return {pending:true};
  const receipt=JSON.parse(row.local);
  if(receipt.id!==m.id) return {pending:true};
  check(receipt.origin===origin && receipt.expires>Date.now() && await env.DB.prepare(
    "SELECT 1 FROM exchange_pair WHERE id=1 AND side='web' AND revoked=0 AND peer=? AND publicMaterial=?")
    .bind(receipt.recipient,receipt.signer).first(),stale);
  return {receipt};
}
