import {checkCapacity} from "./hybridCapacity.js";
// Guided migration runs in a disposable desktop installation. The browser never
// receives a private key, grant secret, import package or financial export.
import {forecast,reserveBackup} from "./hybridWindow.js";
import {getGiftCardSettings} from "./db.js";
import {comparisonPage,comparePage,practiceConflicts} from "./hybridCompare.js";
import {pairOf, setupPair, makePackage, receive, exchange, sync, dbMarkExport} from "./exchange.js";
import {beforeSales,afterSales,reconcile,accountMatches} from "./exchangeMigration.js";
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
  "SELECT 'order',orderId FROM orders WHERE +isTest=0",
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
// An open checkout may last for minutes. Poll its primary key, then recheck
// the entire set before stage. Never scan order history on every timer tick.
async function activeCheckout(db,id) {
  const sql=`SELECT c.orderId FROM checkout_sessions c CROSS JOIN orders o USING(orderId)
    WHERE isTest=0 AND paid=0 AND voidedAt IS NULL AND datetime(expiresAt)>datetime('now')`;
  return typeof id==="string" ? db.prepare(sql+" AND c.orderId=?").bind(id).first()
    : db.prepare(sql+" LIMIT 1").first();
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
  if(op==="read") {
    if(f.checkoutOnly) {
      const checkout=await activeCheckout(db,f.orderId);
      return {waiting:!!checkout,orderId:checkout?.orderId};
    }
    const web=await webReadiness(env);
    if(web.counts.activeCheckouts) web.checkoutId=(await activeCheckout(db))?.orderId;
    web.defaults={stock:web.totals.pieces>0,
      gifts:web.counts.outstandingCards>0 || (await getGiftCardSettings(db)).sellOnline};
    return {web,version:WEB_VERSION};
  }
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
  if(op==="inspect") {
    check(practice || match(current,id),"Check the active migration before comparing the copies.");
    return {rows:await comparisonPage(db,false,f.position,true)};
  }
  if(op==="plan" && !current) {
    const trial=await setupPair(db,false,settings(id,f),{trial:true},env);
    await flag(db,"practice",{...trial,id:id.id}).run();
    return {started:true};
  }
  if(op==="stage") {
    if(!current) {
      if(f.automatic) {
        if(f.expired) return {refresh:true};
        const checkout=await activeCheckout(db);
        if(checkout) return {waiting:true,orderId:checkout.orderId};
      }
      const fresh=await webReadiness(env);
      if(f.automatic && fresh.counts.activeCheckouts) return {waiting:true};
      try { assertStageReadiness(f.expected,fresh); }
      catch(e) {
        // Never pause using an outdated list of customer links or accounts.
        // A fresh preflight will decide whether any owner input is needed.
        if(f.automatic && e.exchange) return {refresh:true};
        throw e;
      }
      check(f.confirm && fresh.backup && Date.now()-Date.parse(fresh.backup.at)<=BACKUP_MAX_AGE_MS &&
        (fresh.backup.coverage==="database+files" || f.recoveryPlan===true),"Verify backup coverage before cutover.");
      check(!fresh.counts.activeCheckouts && !fresh.conflicts.length,"Review active checkouts and web conflicts before pausing sales.");
      await setupPair(db,false,{...settings(id,f),expected:f.expected},{guided:id.id,webVersion:WEB_VERSION,
        lastProgress:iso(),expectedReopen:new Date(Date.now()+twoHours).toISOString()},env);
    }
    return {started:true,id:id.id};
  }
  check(op==="page","Unknown guided transfer request.");
  const {after,size}=f;
  check(Number.isSafeInteger(after) && after>=0 && Number.isInteger(size) && size>0 && size<=25,"Invalid transfer position.");
  let pair=current;
  if(f.trial) {
    if(!after) await checkCapacity(db,env);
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

function applyAccounts(s,assignments) {
  s.destinations=assignments.map(a=>({source:a.label||a.name,name:a.choices.find(c=>c.id===a.selected)?.name}));
  s.accounts=Object.fromEntries(assignments.map(a=>[a.name,a.selected]));
  s.assignments=[];
}

async function readiness(env,s,call) {
  const {web,version}=await call(env,"read",{});
  if(s.automatic) {
    const match=await accountMatches(env.DB,web,s.accounts,true);
    s.conflicts=match.conflicts;
    if(match.conflicts.length) s.assignments=match.assignments;
    else applyAccounts(s,match.assignments);
    s.stock=web.defaults?.stock===true;
    s.gifts=web.defaults?.gifts===true;
  }
  const result=await desktopReadiness(env,{web,accounts:s.accounts,recoveryPlan:s.recoveryPlan,
    bytes:s.bytes,packages:s.packages,elapsedMs:s.elapsedMs,clockSkewMs:Date.parse(web.at)-Date.now(),
    versionMatch:version===s.version,conflicts:web.counts.activeCheckouts?["Wait for active checkouts to finish."]:[]});
  if(s.automatic) {
    s.checkoutId=web.checkoutId;
    if(Date.now()-Date.parse(result.backup?.at)>BACKUP_MAX_AGE_MS)
      result.conflicts=["The desktop backup expired. Cancel setup and reconnect to make a new copy."];
  }
  return {...result,totals:web.totals,counts:{...web.counts,orders:web.totals.orders}};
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
      const params={file,code,accounts:s.accounts,automatic:s.automatic};
      if(!after) {
        const {summary}=await receive(env,pair,{...params,op:"preview"},actor,s.phase);
        if(summary.conflicts.length) {
          if(s.automatic && onlyCheckout(summary.conflicts)) return waitForCheckout(s);
          s.assignments=summary.assignments;
          s.conflicts=summary.conflicts;
          return;
        }
      }
      const {summary}=await receive(env,pair,{...params,op:"import"},actor,s.phase);
      if(summary.assignments) applyAccounts(s,summary.assignments);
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
    if(trial) s.totalDifferences=result.differences;
  } else if(trial) {
    const snapshot=JSON.parse(verified.local);
    s.totals=snapshot.totals;
    s.totalDifferences=snapshot.differences;
  } else s.totals=JSON.parse(verified.local);
  if(trial) {
    const {pages}=await db.prepare("SELECT COUNT(*) pages FROM exchange_links WHERE kind='guided' AND remote GLOB 'review-*'").first();
    s.reviewPages=pages;
  } else s.phase="checking";
  s.position={};
}

const onlyCheckout=conflicts=>conflicts.length>0 && conflicts.every(c=>/checkout/i.test(c));
const finishExpired=s=>!s.finishAt || Date.now()-s.finishAt>=180000;
const waitForCheckout=(s,id)=>{
  s.checkoutId=id||s.checkoutId;
  s.waitingForCheckout=true;
  s.progress="Waiting for checkout to finish…";
};
const pendingReview=s=>s.reviewed<s.reviewPages || (s.totalDifferences?.length && !s.confirmedTotals);
const freshRun=()=>({reviewPages:0,reviewed:0,totalDifferences:[],confirmedTotals:false,position:null,cursor:0,bytes:0,elapsedMs:0,packages:0,size:20,warnings:[],conflicts:[]});
export async function guidedDesktop(env,body,actor,call=guidedCall) {
  check(env.EDITION==="desktop","Open guided migration on desktop.");
  const db=env.DB, active=activeWorkspace(env), pair=await pairOf(db);
  const {op}=body;
  if(op==="guideConnect") {
    check(!active && !pair?.peer,"Use a standalone desktop for migration.");
    const old=pair && await desktopApproval(env,{op:"approvalStatus"});
    check(!old?.rollbackPending && !old?.approved && (!old?.redeemed || body.restart===true),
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
  if(op==="guideAbandon") {
    check(!active && !pair.peer && typeof body.id==="string","Only a pending connection can be cancelled.");
    const cancelled=await db.prepare(`DELETE FROM exchange_links WHERE kind='guidedApproval' AND remote='current'
      AND json_extract(local,'$.identity.id')=? AND COALESCE(json_extract(local,'$.redeemed'),0)=0
      AND EXISTS(SELECT 1 FROM exchange_pair WHERE peer IS NULL AND workspace=?) RETURNING remote`)
      .bind(body.id,pair.workspace).first();
    check(cancelled,"The connection changed. Check the current status.");
    return {cancelled:true};
  }
  if(op==="guideStatus") {
    const state=await saved(db);
    let review;
    if(active && state.phase==="rehearsed" && state.reviewed<state.reviewPages) {
      const row=await db.prepare("SELECT local FROM exchange_links WHERE kind='guided' AND remote=?")
        .bind("review-"+(state.reviewed+1)).first();
      check(row,"Practice comparison unavailable. Repeat practice before pausing.");
      review=JSON.parse(row.local);
    }
    const rollbackPending=!active && !pair.peer && !!await db.prepare(`SELECT 1 FROM exchange_links
      WHERE kind='guidedApproval' AND remote='current' AND json_extract(local,'$.rollbackPending')=1`).first();
    return {active,rollbackPending,review,state:active?state:{},approval:!active && !pair.peer ? await desktopApproval(env,{op:"approvalStatus"}) : null};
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
    let review;
    const save=()=>review?db.batch([review,flag(db,"state",s)]):flag(db,"state",s).run();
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
    if(s.automatic && ["rehearsed","ready"].includes(s.phase) && ["guideReport","guideNext","guideFinish"].includes(op)) {
      const age=Date.now()-Date.parse(s.report?.webBackup?.at);
      // A snapshot made on this desktop is newer than its own backup.
      // Only preemptively renew an older, reused website export.
      const reused=Date.parse(s.report?.backup?.at)-Date.parse(s.report?.webBackup?.at)>120000;
      if(s.renewingBackup || age>=BACKUP_MAX_AGE_MS-(reused?3600000:0)) {
        const copy=await call(env,"backup",{});
        s.finishApproved=false;
        s.waitingForCheckout=false;
        s.renewingBackup=!copy.ready;
        s.progress=copy.ready?"":"Renewing the website backup…";
        if(copy.ready) s.report=await readiness(env,s,call);
        await save();
        return {state:s};
      }
      if(s.finishApproved && finishExpired(s)) {
        s.finishApproved=false;
        s.waitingForCheckout=false;
        s.progress="";
        s.report=await readiness(env,s,call);
        await save();
        return {state:s};
      }
    }
    // A transient checkout may span several polls. Do not run the full
    // history assessment repeatedly while the buyer is still paying.
    if(s.automatic && ((s.waitingForCheckout && op==="guideNext") ||
        (op==="guideReport" && !s.finishApproved && onlyCheckout(s.report?.conflicts||[])))) {
      const poll=await call(env,"read",{checkoutOnly:true,orderId:s.checkoutId});
      if(poll.waiting) {
        if(s.checkoutId!==poll.orderId) {
          s.checkoutId=poll.orderId;
          await save();
        }
        return {state:s};
      }
      delete s.checkoutId;
      s.waitingForCheckout=false;
      s.progress="";
    }
    if(op==="guidePractice" && !s.phase) {
      const approval=await desktopApproval(env,{op:"approvalStatus"});
      check(approval.approved,"Approve this computer on the website first.");
      Object.assign(s,freshRun(),{desktopVersion,origin:approval.origin,automatic:body.automatic===true,
        finishApproved:false,accounts:{},recoveryPlan:""});
      if(s.automatic) {
        s.phase="backup";
        s.progress="Protecting your website…";
        await save();
        return {state:s};
      }
      const {version,web}=await call(env,"read",{});
      check(!web.conflicts.length,web.conflicts.join(". "));
      Object.assign(s,{version,phase:"practice",stock:!!body.stock,gifts:!!body.gifts,
        recoveryPlan:String(body.recoveryPlan||"").slice(0,1000)});
      await call(env,"plan",{version,stock:s.stock,gifts:s.gifts});
    } else if(op==="guideNext" && s.phase==="backup") {
      const now=Date.now(),at=JSON.parse(env.HYBRID_WORKSPACE||"{}").backup?.at;
      if(s.backupResumeAt>now) return {state:s};
      delete s.backupResumeAt;
      if(s.backupWarning) {
        if(body.continueBackup!==true) return {state:s};
        const plan=forecast(s.backupWarning,s.backupUsage||{used:0,reset:now},now,at);
        check(!plan.tooLong,"This copy may outlast desktop backup verification. Cancel and start with a fresh backup after the daily reset.");
        s.allowLarge=true;
        delete s.backupWarning;
      }
      check(!(now-Date.parse(at)>=BACKUP_MAX_AGE_MS),"Desktop backup expired. Cancel and reconnect to make a new copy.");
      if(!reserveBackup(s,now)) {
        s.backupResumeAt=s.backupUsage.reset;
        await save();
        return {state:s};
      }
      // Reserve the attempt before a possible timeout or crash.
      await save();
      const backup=await call(env,"backup",{allowLarge:s.allowLarge===true});
      if(backup.warning) s.backupWarning={...backup.warning,...forecast(backup.warning,s.backupUsage,now,at)};
      if(!backup.ready) {
        s.progress=backup.progress||"Protecting your website…";
      } else {
        const {version,web}=await call(env,"read",{});
        check(web.backup?.verified && web.backup.coverage==="database+files",
          "The website backup must include files. Check your backup storage and retry.");
        if(onlyCheckout(web.conflicts)) waitForCheckout(s,web.checkoutId);
        else {
          check(!web.conflicts.length,web.conflicts.join(". "));
          check(web.defaults,"Update the website before connecting.");
          Object.assign(s,{version,phase:"practice",progress:"",baseline:web.totals,
            stock:web.defaults.stock===true,gifts:web.defaults.gifts===true});
          await call(env,"plan",{version,stock:s.stock,gifts:s.gifts});
        }
      }
      await save();
      return {state:s};
    } else if(op==="guideFinish" && s.automatic && ["rehearsed","ready"].includes(s.phase)) {
      check(body.confirm===true && body.followUp===true,"Confirm the brief pause to finish connecting.");
      check(s.report?.ready && !s.conflicts.length && !pendingReview(s),"Resolve the connection issues before pausing.");
      // Authorize exactly the reviewed connection. The native switch copies
      // this intent to the clean workspace before any request can pause sales.
      s.finishAt=Date.now();
      s.finishApproved=true;
      await save();
      return {state:s};
    } else if(op==="guideReview" && s.phase==="rehearsed") {
      check(pendingReview(s) && body.confirm===true && body.page===(s.reviewed<s.reviewPages?s.reviewed+1:0),
        "Review the current practice differences before confirming.");
      s.confirmedTotals=true;
      if(body.page) s.reviewed++;
    } else if(s.automatic && op==="guideNext" && ["ready","rehearsed"].includes(s.phase) && s.conflicts.length) {
      if(body.accounts) s.accounts=body.accounts;
      s.report=await readiness(env,s,call);
      s.finishApproved=false;
    } else if(s.phase==="ready" && op===(s.automatic?"guideNext":"guideCutover")) {
      check(!pendingReview(s),"Confirm the practice differences before pausing.");
      check(s.automatic?s.finishApproved===true:body.confirm===true && body.followUp===true,"Review affected links and approve the pause.");
      const report=await readiness(env,s,call);
      if(s.automatic && onlyCheckout(report.conflicts)) {
        waitForCheckout(s);
        await save();
        return {state:s};
      }
      if(s.automatic && (s.conflicts.length || !report.ready ||
        JSON.stringify(s.report.expected.accounts)!==JSON.stringify(report.expected.accounts) ||
        JSON.stringify(s.report.expected.links)!==JSON.stringify(report.expected.links))) {
        s.finishApproved=false;
        s.report=report;
        await save();
        return {state:s};
      }
      check(report.ready,report.conflicts.join(" "));
      if(s.automatic) s.report=report;
      else assertStageReadiness(s.report.expected,report.expected);
      // Persist intent before the network call. Repeating a lost stage reply
      // resumes the same frozen set, including after restarting the app.
      s.phase="starting";
      await save();
    } else if(s.phase==="verified" && op===(s.automatic?"guideNext":"guideActivate")) {
      check(s.automatic?s.finishApproved===true:body.confirm===true,"Review the totals and confirm activation.");
      check(JSON.stringify(await reconcile(db,true))===JSON.stringify(s.totals),"Desktop totals changed. Keep the web paused and reconcile both copies.");
      const progress=await call(env,"progress",{version:s.version});
      check(progress.id===s.id,"Verify the approved website before activation.");
      s.phase="activating";
      await save();
    } else if(op==="guideReport" && !s.finishApproved && (s.phase==="rehearsed" || (s.automatic && s.phase==="ready"))) {
      if(!s.automatic) s.recoveryPlan=String(body.recoveryPlan||"").slice(0,1000);
      s.report=await readiness(env,s,call);
    } else check(op==="guideNext" && ["practice","starting","transfer","checking","activating"].includes(s.phase),"Refresh the wizard and check the current step.");
    if(s.phase==="starting") {
      const result=await call(env,"stage",{version:s.version,expected:s.report.expected,confirm:true,
        automatic:!!s.automatic,expired:finishExpired(s),stock:s.stock,gifts:s.gifts,recoveryPlan:!!s.recoveryPlan.trim()});
      if(result.waiting) {
        s.phase="ready";
        waitForCheckout(s,result.orderId);
        await save();
        return {state:s};
      }
      s.waitingForCheckout=false;
      s.progress="";
      if(result.refresh && s.automatic) {
        s.phase="ready";
        await save();
        return {state:s};
      }
      check(result.started && typeof result.id==="string","Check the approved website before continuing.");
      Object.assign(s,freshRun());
      s.id=result.id;
      s.phase="transfer";
      s.lastProgress=iso();
    } else if((s.phase==="practice" && !s.position) || s.phase==="transfer") {
      if(!pair.cursor && body.accounts && (!s.automatic || s.assignments?.length)) s.accounts=body.accounts;
      try { await step(env,s,pair,actor,call); }
      catch(e) {
        s.size=Math.max(1,Math.floor(s.size/2));
        await save();
        throw e;
      }
    } else if(s.phase==="checking" || s.phase==="practice") {
      const trial=s.phase==="practice",started=Date.now();
      const {rows}=await call(env,"inspect",{version:s.version,position:s.position,trial});
      const result=await comparePage(db,rows,s.position,true);
      if(trial) {
        s.bytes+=JSON.stringify(rows).length;
        s.elapsedMs+=Math.max(1,Date.now()-started);
        if(s.automatic) {
          const conflicts=await practiceConflicts(db,result.issues);
          if(conflicts.length) {
            s.conflicts=conflicts.slice(0,10).map(x=>"Check "+x.area+" "+x.ref+". The copy differs from the original record.");
            await save();
            return {state:s};
          }
          // Only count changes accepted against the signed practice pages.
          s.changedAreas=[...new Set([...(s.changedAreas||[]),...result.issues.map(i=>i.area)])];
        } else if(result.issues.length) {
          // Keep every difference on the disposable desktop, one bounded page
          // at a time. Save its index and comparison cursor in the same batch.
          const page=++s.reviewPages;
          review=flag(db,"review-"+page,{page,issues:result.issues});
        }
      }
      if(!trial && result.issues.length) {
        s.conflicts=result.issues.slice(0,20).map(x=>x.area+" "+x.ref+" — "+
          (x.missing?"missing on "+x.missing:x.changes.map(c=>c.field).join(", ")));
      } else {
        s.conflicts=[];
        if(!result.next && trial) {
          if(s.automatic) {
            // Equal starting and ending totals don't rule out intermediate
            // changes. The paused transfer still requires exact agreement.
            const fields={
              orders:["orders","salesCents","salesTaxCents","outstandingCents","proofs"],
              receipts:["entries","paymentsCents","adjustmentsCents","feesCents","outstandingCents"],
              cards:["liabilityCents","giftEntries"],stock:["pieces","stockCostCents"],transfers:["transfersCents"]
            };
            const explained=new Set(s.changedAreas.flatMap(area=>fields[area]||[]));
            if(s.reviewPages) explained.add("quotes");
            const unknown=s.totalDifferences.filter(c=>s.baseline[c.field]===c.web && !explained.has(c.field));
            if(unknown.length) {
              s.conflicts=["The copied totals differ from the website. Check "+unknown.map(c=>c.field).join(", ")+" before connecting."];
              await save();
              return {state:s};
            }
            // Deferred dependencies are validated by sourceConflicts and
            // must be complete on the fresh, strict transfer.
            s.reviewPages=0;
            s.totalDifferences=[];
          }
          s.report=await readiness(env,s,call);
          s.phase="rehearsed";
        } else if(!result.next) s.phase="verified";
        s.position=result.next;
      }
    } else if(s.phase==="activating") {
      await exchange(env,{op:"connect",url:s.origin,minutes:5},actor);
      await sync(env,await pairOf(db),actor,0,s.id);
      s.phase="activated";
      await db.batch([flag(db,"state",s),db.prepare("DELETE FROM exchange_links WHERE kind='guidedApproval'")]);
      return {state:s};
    }
    await save();
    return {state:s};
  } finally {
    await db.prepare("DELETE FROM exchange_links WHERE kind='guidedLock' AND local=?").bind(lock).run();
  }
}
