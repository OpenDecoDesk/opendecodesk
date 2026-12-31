// Only non-secret health data leaves this module. Keep the time of a failed attempt
// separate from the verified checkpoint, including when the machine has slept.
const DAY = 86400000;
const iso = time => new Date(time).toISOString();
const decodeHealth = raw => { try { return JSON.parse(raw || "{}") || {}; } catch { return {}; } };

export async function hybridHealth(db, pair, now = Date.now()) {
  if (!pair || pair.revoked) return {};
  if (pair.side === "web") {
    if (pair.staged) return { lastProgress:pair.lastProgress, expectedReopen:pair.expectedReopen,
      warning: migrationWarning(pair,now) };
    let since = pair.lastSync || (await db.prepare("SELECT local FROM exchange_links WHERE kind='hybridHealth' AND remote='paired'").first())?.local;
    // Existing offline pairs can predate contact monitoring. Give them a full day
    // from the first observation, without inventing a successful exchange.
    if (!since) {
      since=iso(now);
      await db.prepare("INSERT OR IGNORE INTO exchange_links(kind,remote,local,revision) VALUES('hybridHealth','paired',?,0)").bind(since).run();
    }
    const stale = !!since && now - Date.parse(since) >= DAY;
    return { stale, lastContact: pair.lastSync || null,
      warning: stale ? "No recorded desktop contact for at least 24 hours. Open the paired desktop, check Website connection before fulfilling orders." : "" };
  }
  const row = await db.prepare(`SELECT
    (SELECT local FROM exchange_links WHERE kind='periodReview' AND remote='current' AND revision=(SELECT cursor FROM exchange_pair WHERE id=1)) periodReview,
    (SELECT local FROM exchange_links WHERE kind='hybridHealth' AND remote='restore') restoredAt,
    (SELECT local FROM exchange_links WHERE kind='hybridHealth' AND remote='automatic') automatic,
    (SELECT COUNT(*) FROM exchange_requests WHERE reviewedAt IS NULL) unresolved`).first();
  const last = decodeHealth(row?.automatic);
  const newer = !pair.lastSync || last.at >= pair.lastSync;
  const retrying=!!(newer && last.transient && last.failures<4);
  const error = newer && !retrying && last.error || "";
  const hold=row?.periodReview && JSON.parse(row.periodReview);
  const warning = row?.restoredAt ? "A backup was restored. Automatic sync is paused. Compare both installations and receipts before resuming." :
    pair.historyWarning || (hold && !hold.approvedBy ? "Sync stopped at "+hold.ref+" in closed period "+hold.month+". Review Website connection." : error);
  const due = newer && last.next || (pair.lastSync ? Date.parse(pair.lastSync) + pair.minutes * 60000 : now);
  return { warning, retrying, hold, restoredAt:row?.restoredAt || null, unresolved:row?.unresolved || 0,
    nextCheck: pair.minutes && !pair.historyWarning && !row?.restoredAt ? iso(due) : null,
    lastAttempt:last.at || null, active: pair.lease > now };
}

export async function clearRestoreReview(db, restoredAt) {
  const result = await db.prepare(`DELETE FROM exchange_links WHERE kind='hybridHealth' AND remote='restore' AND local=?
    AND NOT EXISTS(SELECT 1 FROM exchange_links WHERE kind='replacement' AND remote='pending' AND revision>?
      AND json_extract(local,'$.restoredAt')=?)`)
    .bind(String(restoredAt || ""),Date.now(),String(restoredAt || "")).run();
  if (!result.meta.changes) throw Object.assign(new Error("The restore changed or a device replacement is pending. Refresh and review the latest backup before continuing."),{exchange:true});
}

// This is called by the native timer via a private scheduled event, never a public HTTP route.
// exchange() also takes the database lease shared with a manual Sync now.
export async function automaticSync(env, exchange, force = false, clock = Date.now) {
  if (env.EDITION !== "desktop" || env.HYBRID_WORKSPACE) return;
  const db=env.DB;
  const p=await db.prepare(`SELECT minutes,lease,lastSync,
    (SELECT local FROM exchange_links WHERE kind='hybridHealth' AND remote='automatic') automatic
    FROM exchange_pair WHERE id=1 AND side='desktop' AND minutes>0 AND remoteUrl<>'' AND peer IS NOT NULL AND revoked=0
    AND NOT EXISTS (SELECT 1 FROM exchange_links WHERE (kind='syncWarning' AND remote='history') OR
      (kind='hybridHealth' AND remote='restore') OR (kind='periodReview' AND remote='current' AND json_extract(local,'$.approvedBy') IS NULL))`).first();
  if (!p || p.lease>clock()) return;
  const previous=decodeHealth(p.automatic);
  const due=(!p.lastSync || previous.at>=p.lastSync) && previous.next || Date.parse(p.lastSync) + p.minutes * 60000;
  if (!force && due>clock()) return;
  const last={at:iso(clock())};
  try {
    const result=await exchange(env,{op:"sync"},"Automatic sync");
    last.next=clock()+(result.more ? 3000 : p.minutes*60000);
    // A successful page can commit after the attempt began. Tie the next check to completion.
    last.at=iso(clock());
  } catch (error) {
    last.error=error.exchange ? String(error.message).slice(0,500) : "Automatic sync failed. Check the connection and the latest exchange receipt.";
    // A single network interruption is normally self-healing. Keep
    // validation failures visible immediately and avoid a tight retry loop.
    last.transient=/could not reach|took too long|HTTP (429|5\d\d)\b/i.test(last.error);
    last.failures=last.transient ? Math.min(8,1+(previous.transient && (!p.lastSync || previous.at>=p.lastSync) ? previous.failures||0 : 0)) : 0;
    last.next=clock()+(last.transient ? Math.min(900000,30000*2**(last.failures-1)) : 300000);
  }
  await db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision) VALUES('hybridHealth','automatic',?,0)
    ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local`).bind(JSON.stringify(last)).run();
}

export async function contactWarning(db, now=Date.now()) {
  const pair=await db.prepare("SELECT side,lastSync,revoked FROM exchange_pair WHERE id=1 AND side='web'").first();
  return (await hybridHealth(db,pair,now)).warning || "";
}

function migrationWarning(stage,now) {
  if(!stage.guided || !(now-Date.parse(stage.lastProgress)>=1800000)) return "";
  return "Migration has made no progress since "+stage.lastProgress+". Web sales remain paused. Open Settings → Website connection on the approved computer to resume or review cancellation."+
    (stage.expectedReopen ? " Expected reopening: "+stage.expectedReopen+"." : "");
}

// On the first hourly tick after 30 minutes without progress, then at most daily.
// Claim before sending so concurrent cron retries cannot send duplicate warnings.
export async function migrationAlert(env,now,send) {
  const db=env.DB;
  const stage=await db.prepare(`SELECT json_extract(material,'$.guided') guided,
    json_extract(material,'$.lastProgress') lastProgress,json_extract(material,'$.expectedReopen') expectedReopen
    FROM exchange_stage WHERE id=1`).first();
  if(!stage) return;
  const message=migrationWarning(stage,now);
  if(!message) return;
  const won=await db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
    SELECT 'hybridHealth','migrationAlert',?,? FROM exchange_stage WHERE id=1 AND json_extract(material,'$.lastProgress')=?
    ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=excluded.revision
    WHERE local<>excluded.local OR revision<=?`).bind(stage.lastProgress,now,stage.lastProgress,now-DAY).run();
  if(!won.meta.changes) return;
  let sent=false;
  try { sent=await send(env,{problemsOnly:true,hybridWarning:message}); }
  finally {
    if(!sent) await db.prepare("DELETE FROM exchange_links WHERE kind='hybridHealth' AND remote='migrationAlert' AND revision=?").bind(now).run();
  }
}
