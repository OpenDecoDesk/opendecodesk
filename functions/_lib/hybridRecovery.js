// A per-approval archive. The desktop receives only password-encrypted
// records, never the web password, Cloudflare credentials or raw web database.
// The web keeps a wrapped working key only until the archive is acknowledged.
import { encode, check, digest, raw, b64 } from "./hybridApprovalCommon.js";
import { makeSiteBackup, siteBackup } from "./siteBackup.js";
import { backupForGrant, BACKUP_MAX_AGE_MS } from "./hybridReadiness.js";

const buckets=["IMAGES","RECEIPTS","DESIGNS"];
const piece=1024*1024;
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
async function localSnapshot(db) {
  // One transactional read for installations without Cloudflare credentials.
  // Bound memory before reading any customer data. A page-by-page table dump
  // would silently combine records from different points in time.
  const {results:schema,meta}=await db.prepare(schemaSql).all();
  check(Number.isFinite(meta?.size_after) && meta.size_after<=8*piece,large);
  const tables=schema.filter(r=>r.type==="table").map(r=>r.name);
  check(tables.includes("orders") && tables.every(n=>/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(n)),large);
  const [schemaAgain,seq,...sets]=await db.batch([db.prepare(schemaSql),db.prepare("SELECT name,seq FROM sqlite_sequence"),
    ...tables.map(name=>{
      const filter=name==="exchange_links"?" WHERE kind NOT LIKE 'guided%'":name==="admin_sessions"?" WHERE 0":"";
      return db.prepare('SELECT * FROM "'+name+'"'+filter);
    })]);
  check(JSON.stringify(schemaAgain.results)===JSON.stringify(schema),"Website updated during backup. Retry.");
  const data={schema,sequence:seq.results,tables:tables.map((name,i)=>({name,rows:sets[i].results}))};
  check(encode(JSON.stringify(data)).length<=8*piece,large);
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
    const {results}=await env.DB.prepare(`SELECT rowid AS n,${column} AS k FROM ${table}
      WHERE rowid>? AND ${column}<>'' ORDER BY rowid LIMIT ?`).bind(i===start?after:0,budget).all();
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
  let bucket=state.bucket;
  while(bucket<buckets.length) {
    const binding=buckets[bucket], store=env[binding];
    if(!store) {bucket++;continue;}
    const pos=bucket===state.bucket?state:{};
    const page=await store.list({limit:1,...(pos.cursor?{cursor:pos.cursor}:{})});
    const source=page.objects[0];
    if(!source) {
      check(!page.truncated && !pos.offset,"A file changed while preparing the backup. Retry.");
      bucket++;continue;
    }
    const offset=pos.offset||0;
    const obj=await store.get(source.key,source.size>piece?{range:{offset,length:piece}}:{});
    check(obj && obj.etag===source.etag && (!offset || (pos.key===source.key && pos.etag===obj.etag)),
      "A website file changed during backup. Retry.");
    const bytes=await obj.arrayBuffer();
    check(bytes.byteLength===Math.min(piece,source.size-offset),"A website file was incomplete. Retry.");
    const record={type:"file",binding,key:source.key,size:source.size,offset,customMetadata:obj.customMetadata,
      httpMetadata:obj.httpMetadata,content:base64(bytes)};
    const next=offset+bytes.byteLength<source.size?
      {bucket,cursor:pos.cursor,key:source.key,etag:obj.etag,offset:offset+bytes.byteLength}:
      {bucket:page.truncated?bucket:bucket+1,cursor:page.truncated?page.cursor:null,key:null,etag:null,offset:0};
    return {record,next};
  }
  return {record:{type:"complete",at:state.at,database:state.database,origin:state.origin},next:{finished:true}};
}

// Only called from the authenticated, scope-checked desktop transport. Advancing
// requires the digest of the last encrypted page read back from desktop storage.
export async function recoveryStep(env,grant,ack) {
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
  if(s.done) return {ready:true,backup:s.done};
  if(s.pending && ack===s.pending.hash) {
    s={...s,...s.pending.next,index:s.index+1,previous:ack,bytes:s.bytes+s.pending.bytes};
    delete s.pending;
  }
  check((ack||"")===s.previous,"Use the desktop that started this backup.");
  if(s.finished) {
    if(s.database.source==="cloudflare") {
      const found=await siteBackup(env,hostname,{at:s.at});
      check(found.backup?.bytes===s.database.bytes,"The website backup changed. Verify it before connecting.");
    }
    const backup={at:s.at,bytes:s.bytes+(s.database.bytes||0),verified:true,coverage:"database+files"};
    await save({done:backup},backup);
    return {ready:true,backup};
  }
  let packet;
  if(!s.database) {
    if(!s.checked) {
      s={...s,...await confirmStorage(env,s.start,s.after)};
      if(!s.checked) {
        await save(s);
        return {ready:false,progress:"Checking website files"};
      }
    }
    let found;
    if(!s.run) found=await siteBackup(env,hostname);
    if(!found?.backup && (s.run || found.canMake) && !found?.problem) {
      let run;
      try { run=await makeSiteBackup(env,{hostname,id:s.run}); }
      catch(e) {
        if(e.code==="running") return {ready:false,progress:"Waiting for website backup"};
        if(!e.userFacing) throw e;
      }
      if(run?.running) {
        await save({...s,run:run.id});
        return {ready:false,progress:"Backing up website"};
      }
      if(run && !run.error) found=await siteBackup(env,hostname);
    }
    const database=found?.backup?{source:"cloudflare",...found.backup}:{source:"desktop"};
    const at=database.at||new Date().toISOString();
    packet={record:{type:"database",database,at,origin,snapshot:found?.backup?null:await localSnapshot(db)},
      next:{database,at,origin}};
  } else packet=await filePage(env,s);
  const encrypted=await seal(env,id,s,packet.record);
  const hash=await digest(encode(encrypted));
  await save({...s,pending:{hash,bytes:encrypted.length,next:packet.next}});
  return {ready:false,index:s.index,encrypted};
}

export async function desktopRecovery(env,grant,call,remember) {
  const previous=grant.recoveryAck||"";
  const response=await call({ack:previous});
  if(response.ready) return {ready:true,backup:response.backup};
  if(!response.encrypted) return {ready:false,progress:"Backing up website"};
  const bucket=env.HYBRID_RECOVERY;
  check(bucket,"Update the desktop app to save a website recovery copy.");
  const id=grant.identity.id;
  const hash=await digest(encode(response.encrypted));
  check(Number.isSafeInteger(response.index) && response.index>=0,"Unexpected website backup page.");
  const path=id+"/"+response.index+"-"+hash+".odd";
  await bucket.put(path,encode(response.encrypted));
  const copy=await bucket.get(path);
  check(copy && await digest(await copy.arrayBuffer())===hash,"Couldn't verify the website backup. Check the disk and retry.");
  await remember(hash);
  return {ready:false,progress:"Verifying website backup"};
}
