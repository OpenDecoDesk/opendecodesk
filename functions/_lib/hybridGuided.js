// Guided migration runs in a disposable desktop installation. The browser never
// receives a private key, grant secret, import package or financial export.
import {comparisonPage,comparePage} from "./hybridCompare.js";
import {pairOf, setupPair, makePackage, receive, exchange, sync, dbMarkExport} from "./exchange.js";
import {beforeSales,afterSales,reconcile} from "./exchangeMigration.js";
import {desktopReadiness,webReadiness,BACKUP_MAX_AGE_MS,assertStageReadiness} from "./hybridReadiness.js";
import {WEB_VERSION} from "./version.js";
import {desktopApproval, guidedCall, expireApproval, retireForRollback} from "./hybridApproval.js";

function check(ok,message) {
  if (!ok) throw Object.assign(new Error(message),{exchange:true});
}
const iso=()=>new Date().toISOString();
const twoHours=7200000;
const stateSql="SELECT local,revision FROM exchange_links WHERE kind='guided' AND remote='state'";
const saved=async db=>JSON.parse((await db.prepare(stateSql).first())?.local || "{}");
const flag=(db,key,value)=>db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
  VALUES('guided',?,?,0) ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=revision+1`)
  .bind(key,JSON.stringify(value));
const activeWorkspace=env=>JSON.parse(env.HYBRID_WORKSPACE || "null")?.active===true;

// The practice feed is read-only. Don't create a stage, freeze sales, or
// mark a real shipment while sales continue. The finish page recomputes totals.
const trialFeed=[...beforeSales,"SELECT 'shop',orgId FROM orgs",
  "SELECT 'product',json_array(orgId,productId) FROM products",
  "SELECT 'artwork',CAST(fileId AS TEXT) FROM exchange_extra_files",
  "SELECT 'order',orderId FROM orders WHERE isTest=0",
  "SELECT 'payout',externalRef FROM account_transfers WHERE externalRef<>''",...afterSales];
// D1 limits the number of compound SELECT terms. Walk one source table
// at a time, resuming from the last committed row instead of rescanning
// all prior orders for every practice page.
async function trialChanges(db,after,size,position) {
  const first=position?.group ?? 0, last=position?.row ?? 0;
  check(Number.isSafeInteger(first) && first>=0 && first<trialFeed.length && Number.isSafeInteger(last),
    "Invalid practice page.");
  for(let group=first;group<trialFeed.length;group++) {
    const select=trialFeed[group];
    const key=select.includes("exchange_extra_files")?"fileId":select.includes(" FROM ")?"rowid":"1";
    const sql=select.replace("SELECT ","SELECT "+key+" AS n,");
    const result=await db.prepare(`WITH feed(n,kind,ref) AS (${sql})
      SELECT n,kind,CAST(ref AS TEXT) ref FROM feed WHERE n>? ORDER BY n LIMIT ?`)
      .bind(group===first?last:0,size+1).all();
    if(!result.results.length) continue;
    const page=result.results.map(({n,kind,ref},i)=>({kind,ref,seq:after+i+1,position:{group,row:n}}));
    if(page.length<=size && group<trialFeed.length-1) page.push({kind:"next"});
    return page;
  }
  check(false,"The practice source changed. Start a fresh rehearsal.");
}
const match=(pair,id)=>pair?.staged && pair.guided===id.id && pair.workspace===id.workspace && pair.peer===id.publicKey;
const settings=(id,f)=>({request:id,code:id.code,op:"stage",confirm:true,followUp:true,stock:f.stock===true,gifts:f.gifts===true});

// Called only after the web admin has recently authenticated or after a
// rollback message authenticated by the approved, restored desktop.
export async function cancelGuided(env,id,rollback=false) {
  // Once retired, the grant cannot start another stage or issue another
  // file. Read the stage after retirement so a racing pause is also undone.
  if(rollback) await retireForRollback(env,id.id);
  else await expireApproval(env,id.id);
  const db=env.DB, pair=await pairOf(db);
  await db.prepare("DELETE FROM exchange_links WHERE kind='guided' AND remote='practice' AND json_extract(local,'$.id')=?").bind(id.id).run();
  check(!pair || match(pair,id),"This migration is no longer pending for that desktop.");
  if(pair) {
    // If activation or another cancellation won, this fails before any deletes.
    await db.batch([
      db.prepare(`INSERT INTO exchange_stage(id,material,startedAt)
        SELECT 1,NULL,NULL WHERE NOT EXISTS(SELECT 1 FROM exchange_stage
        WHERE id=1 AND json_extract(material,'$.channel')=?)`).bind(pair.channel),
      db.prepare("DELETE FROM exchange_feed"),
      db.prepare("DELETE FROM exchange_links WHERE kind IN ('history','collection','sentCheckpoint','receivedCheckpoint','hybridHealth','guided')"),
      db.prepare("DELETE FROM exchange_stage"),
      db.prepare("UPDATE global_settings SET value=CAST(value AS INTEGER)+1 WHERE key='catalogVersion'")
    ]);
  }
  return {cancelled:true};
}

export async function guidedWeb(env,op,f,id) {
  const db=env.DB, current=await pairOf(db);
  check(!current || match(current,id),"Another migration or pairing is already active.");
  if(op==="cancel") {
    check(f.rollback===id.workspace,"Restore the original desktop before cancelling.");
    return cancelGuided(env,id,true);
  }
  if(op==="read") return {web:await webReadiness(env),version:WEB_VERSION};
  check(f.version===WEB_VERSION,"The web version changed. Stop and repeat the practice import.");
  if(op==="progress") {
    check(match(current,id) && current.webVersion===WEB_VERSION,"Check the approved migration and installation versions.");
    return {id:id.id};
  }
  let practice;
  if(f.trial && (op==="inspect" || op==="page")) {
    check(!current,"The web is already paused.");
    const row=await db.prepare("SELECT local FROM exchange_links WHERE kind='guided' AND remote='practice'").first();
    practice=JSON.parse(row?.local || "{}");
    check(practice.id===id.id && practice.workspace===id.workspace && practice.peer===id.publicKey,
      "Repeat the practice import with this approval.");
  }
  if(op==="inspect" && practice) {
    const rows=await comparisonPage(db,false,f.position,true);
    // A new sale may arrive after the order page has already been copied.
    // Only excuse gaps backed by a new source key, never an arbitrary mismatch.
    const area=f.position?.area||"orders";
    let additions=[],payments=[];
    if(area==="orders" && rows.length) {
      const keys=JSON.stringify(rows.map(r=>r.ref));
      const changes=await db.prepare(`SELECT o.orderId ref,o.rowid>? added,
        EXISTS(SELECT 1 FROM order_payments p WHERE p.orderId=o.orderId AND p.id>?) paid
        FROM orders o WHERE o.orderId IN (SELECT value FROM json_each(?))`)
        .bind(practice.bounds.sale,practice.bounds.payment,keys).all();
      additions=changes.results.filter(r=>r.added).map(r=>r.ref);
      payments=changes.results.filter(r=>r.paid).map(r=>r.ref);
    }
    if(area==="receipts") additions=rows.filter(r=>r.ref>practice.bounds.payment).map(r=>r.ref);
    return {rows,additions,payments};
  }
  if(op==="inspect") {
    check(match(current,id),"Check the active migration before comparing the copies.");
    return {rows:await comparisonPage(db,false,f.position,true)};
  }
  if(op==="plan" && !current) {
    const trial=await setupPair(db,false,settings(id,f),{trial:true});
    const bounds=await db.prepare(`SELECT COALESCE(MAX(rowid),0) sale,
      (SELECT COALESCE(MAX(id),0) FROM order_payments) payment FROM orders`).first();
    await flag(db,"practice",{...trial,id:id.id,bounds}).run();
    return {started:true};
  }
  if(op==="stage") {
    if(!current) {
      const fresh=await webReadiness(env);
      assertStageReadiness(f.expected,fresh);
      check(f.confirm && fresh.backup && Date.now()-Date.parse(fresh.backup.at)<=BACKUP_MAX_AGE_MS &&
        (fresh.backup.coverage==="database+files" || f.recoveryPlan===true),"Verify backup coverage before cutover.");
      check(!fresh.counts.activeCheckouts && !fresh.conflicts.length,"Review active checkouts and web conflicts before pausing sales.");
      await setupPair(db,false,{...settings(id,f),expected:f.expected},{guided:id.id,webVersion:WEB_VERSION,
        lastProgress:iso(),expectedReopen:new Date(Date.now()+twoHours).toISOString()});
    }
    return {started:true,id:id.id};
  }
  check(op==="page","Unknown guided transfer request.");
  const {after,size}=f;
  check(Number.isSafeInteger(after) && after>=0 && Number.isInteger(size) && size>0 && size<=25,"Invalid transfer position.");
  let pair=current;
  if(f.trial) {
    pair=practice;
    pair.changes=await trialChanges(db,after,size,f.position);
    pair.start=f.start;
  } else {
    check(match(current,id) && current.webVersion===WEB_VERSION,"Check the pending transfer and web version.");
    pair.useCache=!!f.useCache;
  }
  const result=await makePackage(env,pair,{after,size});
  // A cancelled transfer must never leak its first page, even during a race.
  if(current) check(await dbMarkExport(db,pair),"Migration cancelled before transfer.");
  return {file:result.file,code:await webCode(pair.publicKey),version:WEB_VERSION};
}

async function webCode(key) {
  const digest=await crypto.subtle.digest("SHA-256",Uint8Array.from(atob(key),c=>c.charCodeAt(0)));
  return Array.from(new Uint8Array(digest).slice(0,12),x=>x.toString(16).padStart(2,"0")).join("");
}

async function readiness(env,s,call) {
  const {web,version}=await call(env,"read",{});
  const result=await desktopReadiness(env,{web,accounts:s.accounts,recoveryPlan:s.recoveryPlan,
    bytes:s.bytes,packages:s.packages,elapsedMs:s.elapsedMs,clockSkewMs:Date.parse(web.at)-Date.now(),
    versionMatch:version===s.version,conflicts:web.counts.activeCheckouts?["Wait for active checkouts to finish."]:[]});
  return {...result,totals:web.totals};
}

async function step(env,s,pair,actor,call) {
  const db=env.DB, trial=s.phase==="practice";
  const verified=await db.prepare("SELECT local FROM exchange_links WHERE kind='migration' AND remote=?").bind(trial?"practiced":"verified").first();
  if(!verified) {
    const after=pair.cursor;
    const start=after && trial ? (await db.prepare("SELECT local FROM exchange_links WHERE kind='receivedCheckpoint' AND revision=?").bind(after).first())?.local : null;
    const previous=after && trial && await db.prepare("SELECT summary FROM exchange_receipts WHERE throughSeq=?").bind(after).first();
    const args={version:s.version,trial,start,after,size:s.size||20,useCache:!trial,
      position:previous ? JSON.parse(previous.summary).position : null};
    const started=Date.now();
    const apply=async()=>{
      const {file,code,version}=await call(env,"page",args);
      check(version===s.version,"Web version changed during the transfer.");
      const params={file,code,accounts:s.accounts};
      if(!after) {
        const {summary}=await receive(env,pair,{...params,op:"preview"},actor,s.phase);
        if(summary.conflicts.length) {
          s.assignments=summary.assignments;
          s.conflicts=summary.conflicts;
          return;
        }
      }
      const {summary}=await receive(env,pair,{...params,op:"import"},actor,s.phase);
      if(summary.assignments) {
        s.destinations=summary.assignments.map(a=>({source:a.name,name:a.choices.find(c=>c.id===a.selected)?.name}));
        s.accounts=Object.fromEntries(summary.assignments.map(a=>[a.name,a.selected]));
        s.assignments=[];
      }
      s.bytes+=JSON.stringify(file).length;
      s.packages++;
      s.elapsedMs+=Math.max(1,Date.now()-started);
      s.cursor=summary.through;
      s.lastProgress=iso();
      s.size=Math.min(25,args.size+1);
      s.conflicts=[];
      s.warnings=[...new Set([...(s.warnings||[]),...(summary.warnings||[])])].slice(-50);
      return summary;
    };
    let result;
    try { result=await apply(); }
    catch(e) {
      if (e.message!=="Refresh changed artwork.") throw e;
      args.useCache=false;
      result=await apply();
    }
    if(!(trial?result?.practiced:result?.reconciled)) return;
    s.totals=result.reconciliation;
  } else s.totals=JSON.parse(verified.local);
  if(!trial) s.phase="checking";
  s.position={};
}

const freshRun=()=>({position:null,cursor:0,bytes:0,elapsedMs:0,packages:0,size:20,warnings:[],conflicts:[]});
export async function guidedDesktop(env,body,actor,call=guidedCall) {
  check(env.EDITION==="desktop","Open guided migration on desktop.");
  const db=env.DB, active=activeWorkspace(env), pair=await pairOf(db);
  const {op}=body;
  if(op==="guideConnect") {
    check(!active && !pair?.peer,"Use a standalone desktop for migration.");
    const old=pair && await desktopApproval(env,{op:"approvalStatus"});
    check(!old?.approved && (!old?.redeemed || body.restart===true),
      "Resolve the previous approval and check that web sales are open before starting over.");
    const prepared=!pair && await exchange(env,{op:"pair",confirm:true},actor);
    try { return await desktopApproval(env,{...body,op:"approvalStart"}); }
    catch(e) {
      if(prepared) await db.prepare(`DELETE FROM exchange_pair WHERE peer IS NULL AND workspace=?
        AND NOT EXISTS(SELECT 1 FROM exchange_links WHERE kind='guidedApproval')`).bind(prepared.request.workspace).run();
      throw e;
    }
  }
  check(pair?.side==="desktop","Prepare the desktop first.");
  if(op==="guideStatus") {
    const state=await saved(db);
    return {active,state:active?state:{},approval:!active && !pair.peer ? await desktopApproval(env,{op:"approvalStatus"}) : null};
  }
  if(op==="guideCancel") {
    check(!active && !pair.peer && body.confirm===true,"Restore the original desktop before sending a rollback receipt.");
    let result;
    try { result=await call(env,"cancel",{rollback:pair.workspace}); }
    catch(e) {
      result=await call(env,"cancelStatus",{}).catch(()=>null);
      if(!result?.cancelled) throw e;
    }
    check(result.cancelled,"Check cancellation on the website.");
    await db.batch([db.prepare("DELETE FROM exchange_links WHERE kind='guidedApproval'"),
      db.prepare("DELETE FROM exchange_pair WHERE peer IS NULL AND workspace=?").bind(pair.workspace)]);
    return {cancelled:true};
  }
  check(active,"Create the isolated recovery copy first.");
  if(op==="guideCompare") {
    const s=await saved(db);
    check(["transfer","checking","verified"].includes(s.phase),"Wait for the transfer before comparing.");
    const position=body.position||{};
    const result=await call(env,"inspect",{version:s.version,position});
    return comparePage(db,result.rows,position,true);
  }
  // Serialize tabs. A terminated process leaves a bounded lease, never an
  // instruction to advance the cursor or reopen the website.
  const lock=crypto.randomUUID();
  check(await db.prepare(`INSERT INTO exchange_links VALUES('guidedLock','step',?,?)
    ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=excluded.revision
    WHERE revision<? RETURNING local`).bind(lock,Date.now()+240000,Date.now()).first(),
    "A migration step is still running. Wait for it to finish before retrying.");
  try {
    const s=await saved(db);
    const save=()=>flag(db,"state",s).run();
    if(op==="guideVerifyCancel") {
      check(s.phase==="activating" && (await call(env,"cancelStatus",{})).cancelled===true,
        "Cancellation is not confirmed. Keep the isolated copy and verify activation.");
      s.phase="cancelled";
      await save();
      return {state:s};
    }
    if(op==="guideDiscard") {
      check(body.confirm===true && !["activating","activated"].includes(s.phase),"Check the activation receipt before discarding this workspace.");
      s.phase="discarding";
      await save();
      return {state:s};
    }
    const desktopVersion=env.DESKTOP_VERSION||"dev";
    check(!s.desktopVersion || s.desktopVersion===desktopVersion,"The desktop version changed. Stop and verify both copies before continuing.");
    if(op==="guidePractice" && !s.phase) {
      const approval=await desktopApproval(env,{op:"approvalStatus"});
      check(approval.approved,"Approve this computer on the website first.");
      const {version,web}=await call(env,"read",{});
      check(!web.conflicts.length,web.conflicts.join(". "));
      Object.assign(s,freshRun(),{version,desktopVersion,phase:"practice",origin:approval.origin,
        stock:!!body.stock,gifts:!!body.gifts,recoveryPlan:String(body.recoveryPlan||"").slice(0,1000),accounts:{}});
      await call(env,"plan",{version,stock:s.stock,gifts:s.gifts});
    } else if(op==="guideCutover" && s.phase==="ready") {
      check(body.confirm===true && body.followUp===true,"Review affected links and approve the pause.");
      const report=await readiness(env,s,call);
      check(report.ready,report.conflicts.join(" "));
      assertStageReadiness(s.report.expected,report.expected);
      // Persist intent before the network call. Repeating a lost stage reply
      // resumes the same frozen set, including after restarting the app.
      Object.assign(s,freshRun(),{phase:"starting"});
      await save();
    } else if(op==="guideActivate" && s.phase==="verified") {
      check(body.confirm===true,"Review the totals and confirm activation.");
      check(JSON.stringify(await reconcile(db,true))===JSON.stringify(s.totals),"Desktop totals changed. Keep the web paused and reconcile both copies.");
      const progress=await call(env,"progress",{version:s.version});
      check(progress.id===s.id,"Verify the approved website before activation.");
      s.phase="activating";
      await save();
    } else if(op==="guideReport" && s.phase==="rehearsed") {
      s.recoveryPlan=String(body.recoveryPlan||"").slice(0,1000);
      s.report=await readiness(env,s,call);
    } else check(op==="guideNext" && ["practice","starting","transfer","checking","activating"].includes(s.phase),"Refresh the wizard and check the current step.");
    if(s.phase==="starting") {
      const result=await call(env,"stage",{version:s.version,expected:s.report.expected,confirm:true,stock:s.stock,gifts:s.gifts,recoveryPlan:!!s.recoveryPlan.trim()});
      s.id=result.id;
      s.phase="transfer";
      s.lastProgress=iso();
    } else if((s.phase==="practice" && !s.position) || s.phase==="transfer") {
      if(!pair.cursor && body.accounts) s.accounts=body.accounts;
      try { await step(env,s,pair,actor,call); }
      catch(e) {
        s.size=Math.max(1,Math.floor(s.size/2));
        await save();
        throw e;
      }
    } else if(s.phase==="checking" || s.phase==="practice") {
      const trial=s.phase==="practice",started=Date.now();
      const {rows,additions=[],payments=[]}=await call(env,"inspect",{version:s.version,position:s.position,trial});
      const result=await comparePage(db,rows,s.position,true);
      if(trial) {
        s.bytes+=JSON.stringify(rows).length;
        s.elapsedMs+=Math.max(1,Date.now()-started);
        result.issues=result.issues.filter(issue=>{
          const added=issue.missing==="desktop" && additions.includes(issue.ref);
          const paid=payments.includes(issue.ref) && issue.changes?.every(c=>["paid","payments","fees"].includes(c.field));
          if(!added && !paid) return true;
          const warning="New activity during practice — "+issue.area+" "+issue.ref+". The paused transfer will check it again.";
          if(!s.warnings.includes(warning) && s.warnings.length<50) s.warnings.push(warning);
          return false;
        });
      }
      if(result.issues.length) {
        s.conflicts=result.issues.slice(0,20).map(x=>x.area+" "+x.ref+" — "+
          (x.missing?"missing on "+x.missing:x.changes.map(c=>c.field).join(", ")));
      } else {
        s.conflicts=[];
        if(!result.next && trial) {
          s.report=await readiness(env,s,call);
          s.phase="rehearsed";
        } else if(!result.next) s.phase="verified";
        s.position=result.next;
      }
    } else if(s.phase==="activating") {
      await exchange(env,{op:"connect",url:s.origin,minutes:5},actor);
      await sync(env,await pairOf(db),actor,0,s.id);
      s.phase="activated";
      await db.prepare("DELETE FROM exchange_links WHERE kind='guidedApproval'").run();
    }
    await save();
    return {state:s};
  } finally {
    await db.prepare("DELETE FROM exchange_links WHERE kind='guidedLock' AND local=?").bind(lock).run();
  }
}
