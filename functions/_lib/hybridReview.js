// Only counts and account opening details belong in the archive inventory.
// Never carry receipt keys, public URLs or original approval tokens.
const receiptSources=["expenses","order_payments","owner_transactions","account_transfers",
  "other_income","shipping_labels","inventory_movements","transfer_movements"];
export async function archiveInventory(db) {
  const counts=await db.prepare(`SELECT
    (SELECT COUNT(*) FROM production_runs) productionRuns,
    (SELECT COUNT(*) FROM production_runs WHERE status='running') inProgress,
    (SELECT COUNT(*) FROM expenses WHERE deletedAt IS NULL) expenses,
    (SELECT COALESCE(SUM(amountCents),0) FROM expenses WHERE deletedAt IS NULL) expenseCents,
    (SELECT COUNT(*) FROM other_income) otherIncome,
    (SELECT COUNT(*) FROM owner_transactions) ownerTransactions,
    (SELECT COUNT(*) FROM account_transfers WHERE externalRef='') manualTransfers,
    (SELECT COUNT(*) FROM reconciliations) reconciliations,
    (SELECT COUNT(*) FROM closed_periods) closedPeriods,
    (SELECT COUNT(*) FROM inventory_movements) blankMovements,
    (SELECT COUNT(*) FROM transfer_movements) transferMovements,
    (SELECT COUNT(*) FROM shipping_labels) shippingLabels,
    ${receiptSources.map(t=>"(SELECT COUNT(*) FROM "+t+" WHERE receiptKey<>'')").join("+")} receiptReferences`).first();
  const accounts=(await db.prepare(`SELECT a.name,a.type,a.openingDate,a.openingBalanceCents,
      (SELECT MAX(month) FROM reconciliations r WHERE r.accountId=a.id) lastReconciled
    FROM accounts a WHERE a.openingBalanceCents<>0 OR EXISTS(SELECT 1 FROM reconciliations WHERE accountId=a.id)
      OR a.id IN (SELECT accountId FROM expenses WHERE deletedAt IS NULL)
    ORDER BY a.id`).all()).results;
  return accounts.length || Object.values(counts).some(Boolean) ? {counts,accounts} : null;
}

const check=(ok,message)=>{if(!ok) throw Object.assign(new Error(message),{exchange:true});};
const taskKind="customerFollowUp";
export function addFollowUps(add,links) {
  if(!links?.length) return;
  // Keep manifest positions stable. The receipt and all tasks commit together.
  add(`INSERT INTO exchange_links(kind,remote,local,revision)
    SELECT 'customerFollowUp',CAST(j.key AS TEXT),json_object('id',j.key,'kind',json_extract(j.value,'$.kind'),
      'ref',json_extract(j.value,'$.id'),'customer',json_extract(j.value,'$.customer'),
      'owner','','due','','disposition','open'),0 FROM json_each(?) j`,JSON.stringify(links));
}
const ownerOf=body=>{
  const owner=typeof body.owner==="string" && body.owner.trim();
  check(owner && owner.length<=100,"Enter the responsible person's name.");
  return owner;
};
export async function followUps(db,body,actor) {
  if(body.op==="updateFollowUp") {
    const owner=ownerOf(body),due=body.due,disposition=body.disposition;
    check(typeof due==="string" && /^\d{4}-\d{2}-\d{2}$/.test(due) && Number.isFinite(Date.parse(due))
      && new Date(due).toISOString().slice(0,10)===due,"Choose a valid due date.");
    check(["open","contacted","no contact needed"].includes(disposition),"Choose a disposition.");
    const changed=await db.prepare(`UPDATE exchange_links SET local=json_set(local,'$.owner',?,'$.due',?,
        '$.disposition',?,'$.updatedBy',?,'$.updatedAt',?),revision=revision+1
      WHERE kind=? AND remote=? AND revision=? RETURNING remote`)
      .bind(owner,due,disposition,actor,new Date().toISOString(),taskKind,String(body.id),body.revision).first();
    check(changed,"The task changed. Refresh before saving.");
    return {};
  }
  const rows=(await db.prepare("SELECT local,revision FROM exchange_links WHERE kind=? ORDER BY CAST(remote AS INTEGER)")
    .bind(taskKind).all()).results;
  return {tasks:rows.map(r=>({...JSON.parse(r.local),revision:r.revision}))};
}

export async function periodHold(db,cursor) {
  const row=await db.prepare("SELECT local FROM exchange_links WHERE kind='periodReview' AND remote='current' AND revision=?")
    .bind(cursor).first();
  return row ? JSON.parse(row.local) : null;
}
export async function notePeriod(db,pair,detail) {
  const hold={...detail,id:crypto.randomUUID(),since:new Date().toISOString(),owner:""};
  await db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
    SELECT 'periodReview','current',?,? WHERE EXISTS(SELECT 1 FROM exchange_pair WHERE cursor=? AND workspace=?)
    ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=excluded.revision
    WHERE exchange_links.revision<>excluded.revision OR json_extract(exchange_links.local,'$.approvedBy') IS NOT NULL`)
    .bind(JSON.stringify(hold),pair.cursor,pair.cursor,pair.workspace).run();
}
export async function reviewPeriod(db,pair,body,actor) {
  const hold=await periodHold(db,pair.cursor);
  check(hold && hold.id===body.id && !hold.approvedBy,"Refresh the blocked transfer.");
  const next={...hold,owner:ownerOf(body),id:crypto.randomUUID()};
  if(body.confirm===true) {
    check(!await db.prepare("SELECT 1 FROM closed_periods WHERE month=?").bind(hold.month).first(),
      "Have the bookkeeper review and reopen the closed month first.");
    next.approvedBy=actor;
    next.approvedAt=new Date().toISOString();
  }
  check(await db.prepare(`UPDATE exchange_links SET local=? WHERE kind='periodReview' AND remote='current'
    AND revision=? AND json_extract(local,'$.id')=? RETURNING remote`)
    .bind(JSON.stringify(next),pair.cursor,hold.id).first(),"Refresh the blocked transfer.");
  return {};
}
// Match the Orders page. A replacement supersedes an earlier proof even
// when the earlier link still has pending status.
export const pendingProofs = `FROM design_verifications v JOIN orders o ON o.orderId=v.orderId
      WHERE v.status='pending' AND o.isTest=0 AND v.rowid=(
        SELECT newer.rowid FROM design_verifications newer WHERE newer.orderId=v.orderId
        ORDER BY newer.sentAt DESC,newer.rowid DESC LIMIT 1)`;
export const affectedLinks = `SELECT 'quote' kind, e.number id, COALESCE(NULLIF(c.name,''),NULLIF(c.company,''),NULLIF(e.sentTo,''),c.email) customer
      FROM estimates e JOIN customers c ON c.id=e.customerId
      WHERE e.status IN ('draft','sent','changes','accepted') AND COALESCE(e.token,'')<>''
      UNION ALL SELECT 'proof', v.orderId, COALESCE(NULLIF(v.customerName,''),NULLIF(o.customerName,''),v.customerEmail)
      ${pendingProofs} ORDER BY 1,2,3`;
