// Read-only diagnostics. Compare the projections used for transfer; never
// ship the ledger, gift codes, customer details or executable queries.
const limit=50;
const linked=(kind,key)=>`EXISTS(SELECT 1 FROM exchange_links x WHERE x.kind='${kind}' AND x.local=CAST(${key} AS TEXT))`;
// Unary + keeps SQLite from scanning the isTest index and sorting every page.
// CROSS JOIN keeps the numeric payment cursor on the outer side of the join.
const queries=local=>({
  orders:`SELECT o.orderId AS ref, o.totalCents AS total, o.voidedAt AS voided,
    o.paid, o.trackingNumber AS tracking, o.manufacturedAt AS production,
    o.shippedAt AS shipped, o.readyForPickupAt AS pickup, o.deliveredAt AS delivered,o.completedAt AS completed,
    (SELECT SUM(lineTotalCents) FROM order_items i WHERE i.orderId=o.orderId AND cancelDate IS NULL) AS items,
    (SELECT SUM(taxCents) FROM order_items i WHERE i.orderId=o.orderId AND cancelDate IS NULL) AS tax,
    (SELECT SUM(amountCents) FROM order_payments p WHERE p.orderId=o.orderId AND voidedAt IS NULL
      ${local?"AND "+linked("payment","p.id"):""}) AS payments,
    (SELECT SUM(feeCents) FROM order_payments p WHERE p.orderId=o.orderId AND voidedAt IS NULL
      ${local?"AND "+linked("payment","p.id"):""}) AS fees
    FROM orders o WHERE +o.isTest=0 ${local?"AND "+linked("order","o.orderId"):""}`,
  receipts:`SELECT ${local?"CAST(x.remote AS INTEGER)":"p.id"} AS ref,p.orderId,p.amountCents AS amount,
    p.feeCents AS fees,p.receivedAt AS received,p.voidedAt AS voided,p.method,p.kind,
    CASE WHEN p.giftCardId IS NOT NULL OR p.method='card' THEN NULL ELSE ${local?"a.remote":"a.name"} END AS account
    FROM order_payments p CROSS JOIN orders o ON p.orderId=o.orderId
    ${local?`JOIN exchange_links x ON x.kind='payment' AND x.local=CAST(p.id AS TEXT)
      LEFT JOIN exchange_links a ON a.kind='account' AND a.local=CAST(p.accountId AS TEXT)`:
      "LEFT JOIN accounts a ON a.id=p.accountId"}
    WHERE o.isTest=0`,
  transfers:`SELECT externalRef AS ref, amountCents AS amount,deletedAt AS deleted FROM account_transfers
    WHERE externalRef<>'' AND deletedAt IS NULL ${local?"AND "+linked("payout","externalRef"):""}`,
  cards:`SELECT ${local?"CAST(x.remote AS INTEGER)":"g.id"} AS ref, g.status, g.balanceCents AS balance
    FROM gift_cards g ${local?"JOIN exchange_links x ON x.kind='gift' AND x.local=CAST(g.id AS TEXT)":""}`,
  stock:`SELECT json_array(${local?"x.remote":"r.orgId"},productId,size,variant) AS ref,quantity,avgCostCents AS cost
    FROM ready_to_ship r ${local?"JOIN exchange_links x ON x.kind='shop' AND x.local=r.orgId":""} WHERE quantity<>0`
});
export async function comparisonPage(db,local,position={},migration=false) {
  const {area="orders"}=position;
  const numeric=area==="receipts" || area==="cards";
  const {after=numeric?0:""}=position;
  const all=queries(local);
  if(!Object.hasOwn(all,area) || (numeric ? !Number.isSafeInteger(after) : typeof after!=="string" || after.length>4096) ||
    (!migration && !["orders","transfers"].includes(area)))
    throw Object.assign(new Error("Invalid comparison position."),{exchange:true});
  const rows=await db.prepare(`SELECT * FROM (${all[area]}) WHERE ref>? ORDER BY ref LIMIT ?`).bind(after,limit+1).all();
  return rows.results;
}
export async function comparePage(db,remote,position={},migration=false) {
  const {area="orders"}=position;
  const local=await comparisonPage(db,true,position,migration);
  // Both sides use SQLite BINARY ordering. Use the same UTF-8 ordering here
  // to choose the common end of the two pages, even for non-ASCII keys.
  const order=s=>typeof s==="number"?s:Array.from(new TextEncoder().encode(s),n=>String.fromCharCode(n)).join("");
  const ends=[remote,local].filter(rows=>rows.length>limit).map(rows=>rows[limit-1].ref);
  const next=ends.sort((a,b)=>order(a)<order(b)?-1:1)[0];
  const index=rows=>new Map(rows.filter(row=>!next||order(row.ref)<=order(next)).map(r=>[r.ref,r]));
  const w=index(remote),d=index(local),issues=[];
  for(const ref of new Set([...w.keys(),...d.keys()])) {
    const a=w.get(ref),b=d.get(ref);
    if(!a || !b) issues.push({area,ref,missing:a?"desktop":"web"});
    else {
      const changes=Object.keys(a).filter(k=>a[k]!==b[k] &&
        // An unassigned source payment intentionally uses the desktop default.
        !(area==="receipts" && k==="account" && a.account===null)).map(k=>({field:k,web:a[k],desktop:b[k]}));
      if(changes.length) issues.push({area,ref,changes});
    }
  }
  const areas=migration?Object.keys(queries(true)):["orders","transfers"];
  const following=areas[areas.indexOf(area)+1];
  return {issues,next:next?{area,after:next}:following?{area:following}:null};
}

// Practice is a moving target. Keep a projection of the signed source page in
// the disposable desktop transaction, never in web storage or the final copy.
// This distinguishes a subsequent web edit from an incorrect desktop import.
export function practiceSource(d,add) {
  const records=[];
  const remember=(area,row)=>records.push({area,...row});
  const sum=(rows,key)=>rows.length?rows.reduce((n,r)=>n+r[key],0):null;
  for(const o of d.orders) {
    const items=d.items.filter(i=>i.orderId===o.orderId && i.cancelDate==null);
    const receipts=d.payments.filter(p=>p.orderId===o.orderId && p.voidedAt==null);
    remember("orders",{ref:o.orderId,total:o.totalCents,voided:o.voidedAt,paid:o.paid,tracking:o.trackingNumber,
      production:o.manufacturedAt,shipped:o.shippedAt,pickup:o.readyForPickupAt,delivered:o.deliveredAt,
      completed:o.completedAt,items:sum(items,"lineTotalCents"),tax:sum(items,"taxCents"),
      payments:sum(receipts,"amountCents"),fees:sum(receipts,"feeCents")});
  }
  for(const p of d.payments) remember("receipts",{ref:p.id,orderId:p.orderId,amount:p.amountCents,
    fees:p.feeCents,received:p.receivedAt,voided:p.voidedAt,method:p.method,kind:p.kind,
    account:p.giftCardId!=null || p.method==="card"?null:p.accountName});
  for(const t of d.payouts) if(t.deletedAt==null)
    remember("transfers",{ref:t.externalRef,amount:t.amountCents,deleted:null});
  for(const g of d.migration.gifts) remember("cards",{ref:g.id,status:g.status,balance:g.balanceCents});
  for(const r of d.migration.stock)
    remember("stock",{ref:JSON.stringify([r.orgId,r.productId,r.size,r.variant]),quantity:r.quantity,cost:r.avgCostCents});
  if(records.length) add(`INSERT INTO exchange_links(kind,remote,local,revision)
    SELECT 'practiceSource',json_array(json_extract(value,'$.area'),json_extract(value,'$.ref')),value,0
    FROM json_each(?)`,JSON.stringify(records));
}

// Compare only differences against the source projection. New web records
// will be copied from scratch in the paused transfer. A desktop value that
// doesn't match its original signed page must never be dismissed as activity.
export async function practiceConflicts(db,issues) {
  if(!issues.length) return [];
  const key=i=>JSON.stringify([i.area,i.ref]);
  const {results}=await db.prepare(`SELECT remote,local FROM exchange_links WHERE kind='practiceSource'
    AND remote IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(issues.map(key))).all();
  const original=new Map(results.map(r=>[r.remote,JSON.parse(r.local)]));
  return issues.filter(issue=>{
    const row=original.get(key(issue));
    if(issue.missing==="desktop") return !!row;
    if(issue.missing==="web") return !row || !["stock","transfers"].includes(issue.area);
    return !row || issue.changes.some(c=>row[c.field]!==c.desktop &&
      !(issue.area==="receipts" && c.field==="account" && row.account===null));
  });
}
