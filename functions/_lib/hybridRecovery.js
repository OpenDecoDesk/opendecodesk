import {checkCapacity} from "./hybridCapacity.js";
// A per-approval archive. The desktop receives only password-encrypted
// records, never the web password, Cloudflare credentials or raw web database.
// The web keeps a wrapped working key only until the archive is acknowledged.
import { encode, check, digest, raw, b64 } from "./hybridApprovalCommon.js";
import { makeSiteBackup, siteBackup } from "./siteBackup.js";
import { backupForGrant, BACKUP_MAX_AGE_MS } from "./hybridReadiness.js";

const buckets=["IMAGES","RECEIPTS","DESIGNS"];
const piece=48*1024;
const largePiece=192*1024;
export function snapshotLimit(env) {
  const plan=String(env.HYBRID_MIGRATION_PLAN||"").trim() || String(env.WORKERS_PLAN||"").trim();
  return (plan.toLowerCase()==="paid"?8:2)*1024*1024;
}
const reuseMs=4*60*60*1000;
const nonce=()=>crypto.getRandomValues(new Uint8Array(12));
function base64(bytes) {
  const a=new Uint8Array(bytes);
  if(typeof a.toBase64==="function") return a.toBase64();
  let s="";
  for(let i=0;i<a.length;i+=24576) s+=b64(a.subarray(i,i+24576));
  return s;
}
async function workingKey(env,id) {
  check(env.PROXY_ADMIN_PASSPHRASE,"Complete web administrator setup before connecting.");
  const bytes=await crypto.subtle.digest("SHA-256",encode(JSON.stringify(["odd-recovery-v1",id,env.PROXY_ADMIN_PASSPHRASE])));
  return crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["encrypt","decrypt"]);
}
export async function newRecovery(env,id,password) {
  const salt=crypto.getRandomValues(new Uint8Array(16)),iv=nonce();
  const material=await crypto.subtle.importKey("raw",encode(password),"PBKDF2",false,["deriveBits"]);
  const key=await crypto.subtle.deriveBits({name:"PBKDF2",salt,iterations:100000,hash:"SHA-256"},material,256);
  const wrapped=await crypto.subtle.encrypt({name:"AES-GCM",iv},await workingKey(env,id),key);
  return {salt:b64(salt),wrapped:b64(wrapped),iv:b64(iv),index:0,previous:"",bytes:0,bucket:0};
}
async function seal(env,id,state,record) {
  const keyBytes=await crypto.subtle.decrypt({name:"AES-GCM",iv:raw(state.iv)},await workingKey(env,id),raw(state.wrapped));
  const key=await crypto.subtle.importKey("raw",keyBytes,"AES-GCM",false,["encrypt"]);
  const iv=nonce();
  const header={version:1,id,index:state.index,salt:state.salt,previous:state.previous,iv:b64(iv)};
  const data=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:encode(JSON.stringify(header))},key,encode(JSON.stringify(record)));
  return JSON.stringify({header,data:base64(data)});
}

const large="Connect Cloudflare in website settings to back up a database this large.";
const schemaSql=`SELECT name,type,sql FROM sqlite_master WHERE sql IS NOT NULL
  AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY rowid`;
async function localSnapshot(env,problem=large) {
  const db=env.DB,limit=snapshotLimit(env);
  const remedy=problem+" The single-read backup is limited to "+limit/1048576+" MiB. Verify a private Cloudflare export in website settings and retry. Sales are still open.";
  // One transactional read for installations without Cloudflare credentials.
  // Bound memory before reading any customer data. A page-by-page table dump
  // would silently combine records from different points in time.
  const {results:schema,meta}=await db.prepare(schemaSql).all();
  check(Number.isFinite(meta?.size_after) && meta.size_after<=limit,remedy);
  const tables=schema.filter(r=>r.type==="table").map(r=>r.name);
  check(tables.includes("orders") && tables.every(n=>/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(n)),problem);
  const [schemaAgain,seq,...sets]=await db.batch([db.prepare(schemaSql),db.prepare("SELECT name,seq FROM sqlite_sequence"),
    ...tables.map(name=>{
      const filter=name==="exchange_links"?" WHERE kind NOT LIKE 'guided%'":name==="admin_sessions"?" WHERE 0":"";
      return db.prepare('SELECT * FROM "'+name+'"'+filter);
    })]);
  check(JSON.stringify(schemaAgain.results)===JSON.stringify(schema),"Website updated during backup. Retry.");
  const data={schema,sequence:seq.results,tables:tables.map((name,i)=>({name,rows:sets[i].results}))};
  check(encode(JSON.stringify(data)).length<=limit,remedy);
  return data;
}

async function confirmStorage(env,start=0,after=0) {
  const needs={
    DESIGNS:[...["order_item_files","customer_design_uploads","product_files","download_grants","brand_approvals"].map(t=>[t,"fileKey"]),
      ...["design_versions","order_item_designs"].flatMap(t=>[[t,"designFileKey"],[t,"machineFileKey"]])],
    RECEIPTS:["order_payments","shipping_labels","inventory_movements","expenses","other_income","owner_transactions","account_transfers","transfer_movements"].map(t=>[t,"receiptKey"])
  };
  check(!env.R2_PUBLIC_BASE || env.IMAGES,"Reconnect website image storage to protect your files.");
  // Seek through private file references only once. Keep the R2 checks and
  // database calls on each request well below the Worker subrequest budget.
  const checks=Object.entries(needs).flatMap(([name,refs])=>refs.map(([t,k])=>[name,t,k]));
  let budget=16;
  for(let i=start;i<checks.length;i++) {
    const [name,table,column]=checks[i];
    const skipTest=["order_item_files","order_item_designs"].includes(table)?
      ` AND NOT EXISTS(SELECT 1 FROM order_items i JOIN orders o ON o.orderId=i.orderId WHERE i.id=${table}.itemId AND o.isTest=1)`:
      ["order_payments","shipping_labels","download_grants"].includes(table)?
      ` AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.orderId=${table}.orderId AND o.isTest=1)`:"";
    const {results}=await env.DB.prepare(`SELECT rowid AS n,${column} AS k FROM ${table}
      WHERE rowid>? AND ${column}<>''${skipTest} ORDER BY rowid LIMIT ?`).bind(i===start?after:0,budget).all();
    if(!results.length) continue;
    const bucket=env[name];
    check(bucket,"Reconnect "+name.toLowerCase()+" storage in website settings to protect your files.");
    const heads=await Promise.all(results.map(r=>bucket.head(r.k)));
    const missing=heads.findIndex(h=>!h);
    if(missing!==-1) check(false,"Restore the missing file for "+table.replaceAll("_"," ")+" #"+results[missing].n+" before continuing.");
    budget-=results.length;
    if(!budget) return {start:i,after:results.at(-1).n};
  }
  return {checked:true};
}

async function filePage(env,state) {
  const chunk=state.largeParts ? largePiece : piece;
  let bucket=state.bucket;
  while(bucket<buckets.length) {
    const binding=buckets[bucket], store=env[binding];
    if(!store) {bucket++;continue;}
    const pos=bucket===state.bucket?state:{};
    const page=await store.list({limit:1,...(pos.cursor?{cursor:pos.cursor}:{})});
    const source=page.objects[0];
    // Authenticate the abandonment of a partial file before restarting it.
    // Recheck references in case a required file was deleted.
    if(pos.offset && (!source || source.key!==pos.key || source.etag!==pos.etag))
      return {record:{type:"discard",binding,key:pos.key},next:{bucket,cursor:pos.cursor||null,
        offset:0,key:null,etag:null,checked:false,start:0,after:0}};
    if(!source) {
      check(!page.truncated && !pos.offset,"A file changed while preparing the backup. Retry.");
      bucket++;continue;
    }
    const offset=pos.offset||0;
    const obj=await store.get(source.key,source.size>chunk?{range:{offset,length:chunk}}:{});
    check(obj && obj.etag===source.etag && (!offset || (pos.key===source.key && pos.etag===obj.etag)),
      "A website file changed during backup. Retry.");
    const bytes=await obj.arrayBuffer();
    check(bytes.byteLength===Math.min(chunk,source.size-offset),"A website file was incomplete. Retry.");
    const record={type:"file",binding,key:source.key,size:source.size,offset,customMetadata:obj.customMetadata,
      httpMetadata:obj.httpMetadata,content:base64(bytes)};
    const next=offset+bytes.byteLength<source.size?
      {bucket,cursor:pos.cursor,key:source.key,etag:obj.etag,offset:offset+bytes.byteLength}:
      {bucket:page.truncated?bucket:bucket+1,cursor:page.truncated?page.cursor:null,key:null,etag:null,offset:0};
    return {record,next};
  }
  return {record:{type:"complete",at:state.at,database:state.database,origin:state.origin},next:{finished:true}};
}

// Survey one listing page at a time. Count small files too, since every
// object takes at least one request regardless of its size.
export async function surveyFiles(env,prior={bucket:0,bytes:0,parts:0}) {
  let {bucket,bytes,parts,cursor,compact=parts}=prior;
  while(bucket<buckets.length) {
    const store=env[buckets[bucket]];
    if(store) {
      const page=await store.list({limit:1000,...(cursor?{cursor}:{})});
      for(const file of page.objects) {
        bytes+=file.size;
        compact+=Math.max(1,Math.ceil(file.size/largePiece));
        parts+=Math.max(1,Math.ceil(file.size/piece));
      }
      if(page.truncated) {
        check(page.cursor && page.cursor!==cursor,"Website storage listing interrupted. Retry.");
        return {bucket,bytes,parts,compact,cursor:page.cursor};
      }
    }
    bucket++;
    cursor=null;
  }
  // A five GiB archive would otherwise need over 100,000 requests.
  // Retain the original small parts for ordinary stores and old cursors.
  return parts>40000 ? {bytes,parts:compact,largeParts:true,done:true} : {bytes,parts,done:true};
}

// The website keeps just the database checkpoint. An opaque continuation
// bound to that checkpoint carries progress on the desktop. A replay can
// only repeat a read, never advance the saved grant or publish evidence.
async function resumePosition(env,grant,ack,cursor) {
  const s=grant.recovery, anchor=s?.pending?.hash;
  check(anchor && s.pending.next.database,"Refresh the website backup from the approved desktop.");
  if(!cursor) {
    check(ack===anchor,"Use the desktop that started this backup.");
    return {...s.pending.next,bucket:0,index:1,bytes:s.pending.bytes,previous:ack};
  }
  let pos;
  try {
    const key=await workingKey(env,grant.identity.id+"/position");
    const data=await crypto.subtle.decrypt({name:"AES-GCM",iv:raw(cursor.iv),additionalData:encode(anchor)},key,raw(cursor.data));
    pos=JSON.parse(new TextDecoder().decode(data));
  } catch { /* fail closed */ }
  check(pos && pos.previous===ack,"Check the website backup position and retry.");
  return pos;
}

async function protectPosition(env,grant,state) {
  const key=await workingKey(env,grant.identity.id+"/position"),iv=nonce();
  const data=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:encode(grant.recovery.pending.hash)},
    key,encode(JSON.stringify(state)));
  return {iv:b64(iv),data:b64(data)};
}

export async function recoveryPart(env,grant,{ack,cursor}) {
  const pos=await resumePosition(env,grant,ack,cursor);
  check(!pos.finished,"Confirm the completed archive.");
  // Recheck before advancing past a deleted file. Restoring a required
  // object and retrying must include its bytes in the finished archive.
  if(pos.checked===false) {
    Object.assign(pos,await confirmStorage(env,pos.start,pos.after));
    if(!pos.checked) return {ready:false,part:true,cursor:await protectPosition(env,grant,pos)};
  }
  const {record,next}=await filePage(env,pos);
  const id=grant.identity.id;
  const encrypted=await seal(env,id,{...grant.recovery,...pos},record);
  const previous=await digest(encode(encrypted));
  const state={...pos,...next,previous,index:pos.index+1,bytes:pos.bytes+encrypted.length};
  return {ready:false,index:pos.index,encrypted,cursor:await protectPosition(env,grant,state),part:!next.finished};
}

// Only called from the authenticated, scope-checked desktop transport. Advancing
// requires the digest of the last encrypted page read back from desktop storage.
export async function recoveryStep(env,grant,ack,{cursor,allowLarge}={}) {
  const db=env.DB,{id,origin}=grant.identity,hostname=new URL(origin).hostname;
  if(!grant.recovery) {
    const row=await db.prepare("SELECT value FROM global_settings WHERE key='hybridWebBackup'").first();
    const backup=JSON.parse(row?.value||"null");
    check(backup?.verified && Date.now()-Date.parse(backup.at)<=BACKUP_MAX_AGE_MS,"Verify a fresh website backup before continuing.");
    return {ready:true,backup};
  }
  const save=async(state,evidence)=>{
    const updated={...grant,recovery:state};
    const write=db.prepare(`UPDATE exchange_links SET local=? WHERE kind='guidedApproval' AND remote='current'
      AND local=? AND revision>? AND NOT EXISTS(SELECT 1 FROM exchange_stage) RETURNING remote`)
      .bind(JSON.stringify(updated),JSON.stringify(grant),Date.now());
    const [result]=await db.batch(evidence?[write,backupForGrant(env,{backup:evidence},updated)]:[write]);
    check(result.results.length,"Backup changed. Retry from the approved desktop.");
  };
  let s=grant.recovery;
  if(!s.done && !s.checked && !s.start && !s.after) await checkCapacity(db,env);
  // A failed run is terminal. Forget its handle before returning the safe
  // Cloudflare error so the next request can start a different run.
  async function cloudCopy(required) {
    let found=s.run?null:await siteBackup(env,hostname);
    if(found?.backup && Date.now()-Date.parse(found.backup.at)<reuseMs) return found;
    if(found && !found.canMake) {
      check(!required,"Reconnect Cloudflare to renew the website backup.");
      return found;
    }
    // A small site can still use the atomic desktop snapshot. Never
    // substitute one for a renewal of an already completed cloud archive.
    const fallback=async problem=>{
      if(!required) {
        try {
          const snapshot=await localSnapshot(env,problem);
          s={...s,run:null};
          return {snapshot};
        } catch(e) {
          if(s.run) await save({...s,run:null});
          throw e;
        }
      }
      if(s.run) await save({...s,run:null});
      check(false,problem);
    };
    if(found?.problem) return fallback(found.problem);
    let run;
    try { run=await makeSiteBackup(env,{hostname,id:s.run}); }
    catch(e) {
      if(e.code==="running") return null;
      if(e.userFacing) return fallback(e.message);
      if(s.run) await save({...s,run:null});
      throw e;
    }
    if(run.running) {
      await save({...s,run:run.id});
      return null;
    }
    if(!run.error) found=await siteBackup(env,hostname);
    if(run.error || !found?.backup || Date.now()-Date.parse(found.backup.at)>=reuseMs) {
      return fallback(run.error || found?.problem || "Couldn't verify the new website backup. Try again.");
    }
    return found;
  }
  const pending={ready:false,progress:"Backing up website"};
  if(s.done && !s.database && Date.now()-Date.parse(s.done.at)<BACKUP_MAX_AGE_MS)
    return {ready:true,backup:s.done,renewal:s.renewal};
  if(!s.done) {
    if(cursor && !s.finished) {
      const pos=await resumePosition(env,grant,ack,cursor);
      check(pos.finished,"Finish copying website files before continuing.");
      s={...s,...pos};
      delete s.pending;
    }
    if(s.pending && ack===s.pending.hash) {
      s={...s,...s.pending.next,index:s.index+1,previous:ack,bytes:s.bytes+s.pending.bytes};
      delete s.pending;
    }
    check((ack||"")===s.previous,"Use the desktop that started this backup.");
  }
  if(s.finished || s.done) {
    let renewal;
    if(s.database?.source==="cloudflare") {
      const found=s.run?null:await siteBackup(env,hostname,{at:s.at});
      if(!found?.backup || found.backup.bytes!==s.database.bytes || Date.now()-Date.parse(s.at)>=BACKUP_MAX_AGE_MS-3600000) {
        const copy=await cloudCopy(true);
        if(!copy) return pending;
        renewal=copy.backup;
        s={...s,database:{source:"cloudflare",...renewal},at:renewal.at};
      }
    } else check(!s.done && Date.now()-Date.parse(s.at)<BACKUP_MAX_AGE_MS,
      "The local snapshot expired. Cancel setup and reconnect to make a new copy.");
    const backup={at:s.at,bytes:s.bytes+(s.database.bytes||0),verified:true,coverage:"database+files"};
    const state=s.database.source==="cloudflare"?{done:backup,at:s.at,database:s.database,bytes:s.bytes,renewal}:{done:backup};
    await save(state,backup);
    return {ready:true,backup,renewal};
  }
  let packet;
  if(!s.checked) {
    s={...s,...await confirmStorage(env,s.start,s.after)};
    if(!s.checked) {
      await save(s);
      return {ready:false,progress:"Checking website files"};
    }
  }
  if(!s.database) {
    if(!s.survey?.done) {
      s={...s,survey:await surveyFiles(env,s.survey)};
      if(!s.survey.done || (s.survey.parts>=5000 && !allowLarge)) {
        await save(s);
        if(!s.survey.done) return {ready:false,progress:"Checking website file sizes"};
      }
    }
    if(s.survey.parts>=5000 && !allowLarge) return {ready:false,warning:s.survey};
    const found=await cloudCopy(false);
    if(!found) return pending;
    const database=found?.backup?{source:"cloudflare",...found.backup}:{source:"desktop"};
    const at=database.at||new Date().toISOString();
    packet={record:{type:"database",database,at,origin,snapshot:found?.backup?null:found.snapshot||await localSnapshot(env)},
      next:{database,at,origin,run:null,largeParts:!!s.survey.largeParts}};
  } else packet=await filePage(env,s);
  const encrypted=await seal(env,id,s,packet.record);
  const hash=await digest(encode(encrypted));
  await save({...s,pending:{hash,bytes:encrypted.length,next:packet.next}});
  return {ready:false,index:s.index,encrypted,part:packet.record.type==="database"};
}

export async function desktopRecovery(env,grant,call,remember,allowLarge) {
  const previous=grant.recoveryAck||"";
  const response=await call({ack:previous,...grant.recoveryPosition,allowLarge});
  if(response.warning) return {ready:false,warning:response.warning};
  if(response.ready) {
    if(response.renewal) {
      // Keep the original authenticated archive intact. This separate hint
      // identifies the newer export to verify in Cloudflare when restoring.
      const path=grant.identity.id+"/renewal.json";
      const {at,bytes}=response.renewal;
      const hint=JSON.stringify({at,bytes});
      await env.HYBRID_RECOVERY.put(path,encode(hint));
      const copy=await env.HYBRID_RECOVERY.get(path);
      check(copy && await digest(await copy.arrayBuffer())===await digest(encode(hint)),"Check the desktop backup disk and retry.");
    }
    return {ready:true,backup:response.backup};
  }
  if(!response.encrypted) {
    if(response.part && response.cursor) await remember(previous,{part:true,cursor:response.cursor});
    return {ready:false,progress:response.progress||"Backing up website"};
  }
  const bucket=env.HYBRID_RECOVERY;
  check(bucket,"Update the desktop app to save a website recovery copy.");
  const id=grant.identity.id;
  const hash=await digest(encode(response.encrypted));
  check(Number.isSafeInteger(response.index) && response.index>=0,"Unexpected website backup page.");
  const path=id+"/"+response.index+"-"+hash+".odd";
  await bucket.put(path,encode(response.encrypted));
  const copy=await bucket.get(path);
  check(copy && await digest(await copy.arrayBuffer())===hash,"Couldn't verify the website backup. Check the disk and retry.");
  await remember(hash,{part:response.part,cursor:response.cursor});
  return {ready:false,progress:"Verifying website backup"};
}
