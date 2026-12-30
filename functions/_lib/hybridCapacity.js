// Conservative admission policy, not a reading of the account's remaining quota.
// Count at most one over each table's allowance. Include test/void rows since
// filtering them still costs reads. Only the operator can opt into Paid.
const weights = [
  // table, read allowance per row across repeated preparation, write allowance
  // including indexes, manual collection links, quick feed and checkpoints.
  ["orders",200,6], ["order_payments",60,4], ["order_items",60,0],
  ...["order_item_files","orgs","products","estimates","gift_cards",
    "gift_card_ledger","ready_to_ship","account_transfers","design_verifications",
    "checkout_sessions","customers","estimate_items"].map(table=>[table,60,6])
];
const reads=3000000, writes=60000;
const columns=weights.slice(1).map(([table,r,w])=>{
  const limit=1+Math.floor(Math.min(reads/r,writes/w));
  return "(SELECT COUNT(*) FROM (SELECT 1 FROM "+table+" LIMIT "+limit+")) AS "+table;
});
const sum=index=>weights.map(row=>row[0]+"*"+row[index]).join("+");
// Stop on order volume alone before touching any of the related tables.
const orderLimit=Math.floor(writes/weights[0][2]);
const over=`SELECT 1 FROM (SELECT COUNT(*) AS orders FROM
    (SELECT 1 FROM orders LIMIT ${orderLimit+1}))
  WHERE CASE WHEN orders>${orderLimit} THEN 1 ELSE
    (SELECT (${sum(1)})>${reads} OR (${sum(2)})>${writes} FROM (SELECT ${columns.join(",")}))
  END`;
export async function checkCapacity(db,env) {
  if(env?.HYBRID_MIGRATION_PLAN==="paid") return;
  if(await db.prepare(over).first()) throw Object.assign(new Error(
    "This migration exceeds the Free plan safety budget. Keep taking orders online. Before retrying, check Workers Paid capacity and set HYBRID_MIGRATION_PLAN to paid on the website. Keep all history."
  ),{exchange:true});
}
// First statement in the same transaction as the pause or quick pairing.
// A concurrent sale crossing the limit must roll back the entire batch.
export function capacityGuard(db,env) {
  return env?.HYBRID_MIGRATION_PLAN==="paid" ? [] : [
    db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
      SELECT 'capacity','guard',NULL,0 WHERE EXISTS(${over})`)
  ];
}
