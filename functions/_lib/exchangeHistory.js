// Feed rows are compacted and a restored database can reuse their sequence numbers.
// Keep one random identity per issued page boundary, including superseded boundaries.
// Retrying the same page reuses its identity. Only a committed import records receipt.
const key = seq => String(seq).padStart(16,"0");
const upgrade = "Update both installations for restore protection, then generate a fresh exchange file.";
export function requireHistory(ok,message) {
  if (!ok) throw Object.assign(new Error(message),{exchange:true,history:true});
}
function mismatch(side) {
  return "Sync stopped. The "+side+" history differs from the last confirmed exchange. Check for a backup restore. Keep both copies and compare receipts before resuming.";
}
async function token(db,kind,seq) {
  if (!seq) return null;
  return (await db.prepare("SELECT local FROM exchange_links WHERE kind=? AND remote=?")
    .bind(kind,key(seq)).first())?.local ?? null;
}

// On upgrade there is no saved identity for old positions. Reject a position
// beyond the local feed even then. The newest row survives feed compaction.
async function checkLegacyPosition(db,side,seq) {
  const last=await db.prepare("SELECT MAX(seq) AS seq FROM exchange_feed").first();
  requireHistory(seq<=(last.seq || 0),mismatch(side));
}

export async function outgoingHistory(db,pair,after,through) {
  const start=await token(db,"sentCheckpoint",after);
  if (after && !start) await checkLegacyPosition(db,pair.side,after);
  let end=start;
  if (through>after) {
    await db.prepare("INSERT OR IGNORE INTO exchange_links(kind,remote,local,revision) VALUES('sentCheckpoint',?,?,?)")
      .bind(key(through),crypto.randomUUID(),through).run();
    end=await token(db,"sentCheckpoint",through);
    requireHistory(end,mismatch(pair.side));
  }
  const seen=await token(db,"receivedCheckpoint",pair.cursor);
  // A lost reply can leave the desktop sending a larger overlapping page.
  // Include intermediate checkpoints even if status updates have since compacted.
  let overlap=[];
  if (pair.side==="desktop" && through>after) {
    overlap=(await db.prepare(`SELECT revision,local FROM exchange_links WHERE kind='sentCheckpoint'
      AND remote>? AND remote<? ORDER BY remote DESC LIMIT 50`).bind(key(after),key(through)).all()).results;
  }
  return {start,end,seen,cursor:pair.cursor,overlap};
}

export function recordHistory(db,seq,history) {
  return db.prepare("INSERT INTO exchange_links(kind,remote,local,revision) VALUES('receivedCheckpoint',?,?,?)")
    .bind(key(seq),history.end,seq);
}

// A v5 import always records receipt. A pre-upgrade receiver has no identity
// even if the sender subsequently regenerated that page with v5. Once a
// receipt exists the sender must prove it, including on idle exchanges.
export async function verifyHistory(db,pair,page,connected=false,publish=false) {
  const {history:h,after,through}=page;
  const web=pair.side==="web";
  const source=web?"desktop":"web";
  requireHistory(h && Number.isSafeInteger(h.cursor) && h.cursor>=0 &&
    (!web || h.cursor===page.receipt) && (through===after || typeof h.end==="string" && h.end.length===36),upgrade);
  const current=pair.cursor;
  if (web) requireHistory(after<=current,mismatch("web"));
  // Only treat a previously accepted offline boundary as a harmless replay.
  // Live pulls must prove continuity even if neither side has new rows.
  if (!connected && through<=current) {
    const received=await token(db,"receivedCheckpoint",through);
    if (!publish && through>after && (!web || page.receipt<=pair.acknowledged) &&
        (received===h.end || (!received && through===current))) return;
    if (through<current) {
      const position=web?"web return":"desktop";
      throw Object.assign(new Error("This file is out of date. Export again from the current "+position+" position "+current+"."),{exchange:true});
    }
  }
  requireHistory(through>=current && h.cursor>=pair.acknowledged,mismatch(source));
  requireHistory(h.seen===null || h.seen===await token(db,"sentCheckpoint",h.cursor),mismatch(pair.side));
  if (h.cursor && !h.seen) await checkLegacyPosition(db,pair.side,h.cursor);
  const expected=await token(db,"receivedCheckpoint",current);
  const proof=current===after ? h.start : current===through ? h.end :
    h.overlap.find(row=>row.revision===current)?.local ?? null;
  requireHistory(expected===null || expected===proof,mismatch(source));
}
