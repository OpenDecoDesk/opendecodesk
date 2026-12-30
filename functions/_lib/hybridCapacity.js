import {customerScope} from "./exchangeMigration.js";

// Explicit migration policy wins, otherwise inherit the website plan.
function paid(env) {
  const plan=String(env?.HYBRID_MIGRATION_PLAN||"").trim() || String(env?.WORKERS_PLAN||"").trim();
  return plan.toLowerCase()==="paid";
}
// Conservative admission policy, not a reading of the account's remaining quota.
// Count at most one over each table's allowance. Include test/void rows since
// filtering them still costs reads. Only the operator can opt into Paid.
const weights = [
  // table, read allowance per row across repeated preparation, write allowance
  // including indexes, manual collection links, quick feed and checkpoints.
  // Local guided manual runs used ~485 reads/order at 400 and 1,600.
  // Allow 550 for one order, line and payment. Budget checkpoints and
  // packed rows here, then add quick feed and manual links separately.
  ["orders",400,2], ["order_payments",75,0], ["order_items",75,0],
  ["customers",60,0], ["checkout_sessions",60,0],
  ...["order_item_files","orgs","products","estimates","gift_cards",
    "gift_card_ledger","ready_to_ship","account_transfers","design_verifications",
    "estimate_items"].map(table=>[table,60,6])
];
const reads=3000000, writes=60000;
const columns=weights.slice(1).map(([table,r,w])=>{
  const limit=1+Math.floor(Math.min(reads/r,writes/w));
  return "(SELECT COUNT(*) FROM (SELECT 1 FROM "+table+" LIMIT "+limit+")) AS "+table;
});
const sum=index=>weights.map(row=>row[0]+"*"+row[index]).join("+");
// Stop on order volume alone before touching any of the related tables.
const orderLimit=Math.floor(reads/weights[0][1]);
// Only count scoped customers and manual links after the bounded counts
// rule out large tables. A manual payment can create two indexed links.
const over=quick=>`SELECT 1 FROM (SELECT COUNT(*) AS orders FROM
    (SELECT 1 FROM orders LIMIT ${orderLimit+1}))
  WHERE CASE WHEN orders>${orderLimit} THEN 1 ELSE
    (SELECT CASE WHEN (${sum(1)})>${reads} OR (${sum(2)})>${writes} THEN 1 ELSE
       (${sum(2)}) + ${quick?"2*orders":"2*(SELECT COUNT(*) FROM customers WHERE id IN ("+customerScope+"))"}
       + 6*(SELECT COUNT(*) FROM order_payments WHERE method<>'card')
       + 3*(SELECT COUNT(*) FROM orders WHERE payOnDelivery=1 OR net30=1 OR net30HeldAt IS NOT NULL
         OR paymentMethod IN ('Venmo','Zelle','Check','Pay later','Cash')) > ${writes}
     END FROM (SELECT ${columns.join(",")}))
  END`;
export async function checkCapacity(db,env,quick=false) {
  if(paid(env)) return;
  if(await db.prepare(over(quick)).first()) throw Object.assign(new Error(
    "This migration exceeds the Free plan safety budget. Keep taking orders online. Before retrying, check Workers Paid capacity and set WORKERS_PLAN to paid on the website. Keep all history."
  ),{exchange:true});
}
// First statement in the same transaction as the pause or quick pairing.
// A concurrent sale crossing the limit must roll back the entire batch.
export function capacityGuard(db,env,quick=false) {
  return paid(env) ? [] : [
    db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
      SELECT 'capacity','guard',NULL,0 WHERE EXISTS(${over(quick)})`)
  ];
}
