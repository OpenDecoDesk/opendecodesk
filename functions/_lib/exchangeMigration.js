// Version 4 cutover. Only allow-listed fields travel. Never import credentials,
// customer-facing proof / quote tokens, or SQL supplied by the other installation.
import {balanceReceivedSql_,monthOf,getTerms, termsZone_, getMoneyDefaults} from "./db.js";
import {archiveInventory,affectedLinks,addFollowUps,pendingProofs} from "./hybridReview.js";
const check=(ok,message)=>{ if(!ok) throw Object.assign(new Error(message),{exchange:true}); };
const rows=async(db,q,...args)=>(await db.prepare(q).bind(...args).all()).results;
const list="SELECT value FROM json_each(?)";
const linked=(kind,id)=>`EXISTS(SELECT 1 FROM exchange_links x WHERE x.kind='${kind}' AND x.local=CAST(${id} AS TEXT))`;
const customer="name,company,email,phone,addressJson,notes,taxExempt,taxExemptCertificate,taxExemptExpires,createdAt,updatedAt,archivedAt,allowNet30,termsDays";
const gift="code,last4,initialCents,balanceCents,recipientName,recipientEmail,buyerName,buyerEmail,message,sourceOrderId,status,note,createdAt,createdBy,voidedAt";
const quote="number,orgId,customerId,status,title,message,internalNote,expiresOn,sentAt,sentTo,sendCount,viewedAt,respondedAt,customerNote,acceptedAt,orderId,convertedAt,cancelledAt,taxMode,taxRateBps,createdAt,updatedAt,createdBy,discountCodes";
const line="estimateId,position,kind,productId,name,type,size,configJson,personalized,persName,feeKind,qty,unitPriceCents,listUnitCents,personalizationFeeCents,customPrice,taxable,lineTotalCents,customerOwned,surchargeCents";
const proof="orgId,orderId,customerEmail,customerName,message,imagesJson,status,customerNote,customerImagesJson,sentAt,respondedAt,uploadCount";
const stock="orgId,productId,size,quantity,updatedAt,avgCostCents,variant,variantLabel";
const ledger="cardId,kind,deltaCents,orderId,paymentId,note,at,by";
export const termsFields="payOnDelivery,net30,poNumber,poAcceptedAt,poAcceptedBy,poTypedAt,termsDays,invoicedAt,net30HeldAt";
export const stockFields="fromStock,stockVariant";

// Compare independent projections from the two databases, never just the totals
// in a file. On desktop exclude every pre-existing local sale and local card.
export async function reconcile(db,local=false) {
  return db.prepare(`WITH base AS MATERIALIZED (
      SELECT o.orderId,o.voidedAt,o.taxMode,o.discountCents,
        MAX(0,o.shippingCostCents-o.shippingDiscountCents) shipping,
        o.rushFeeCents rush,o.rushFeeTaxCents rushTax,
        COALESCE((SELECT SUM(lineTotalCents) FROM order_items WHERE orderId=o.orderId AND cancelDate IS NULL),0) goods,
        MAX(0,COALESCE((SELECT SUM(taxCents) FROM order_items WHERE orderId=o.orderId AND cancelDate IS NULL),0)-o.discountTaxCents) goodsTax
      FROM orders o WHERE isTest=0 ${local?"AND "+linked("order","o.orderId"):""}
    ), amounts AS (
      SELECT *,goodsTax+CASE WHEN goods<=0 OR rush<=0 THEN 0 WHEN taxMode='exclusive' THEN rushTax ELSE MIN(rush,rushTax) END tax FROM base
    ), sales AS (
      SELECT *,MAX(0,goods-discountCents+CASE WHEN goods>0 THEN shipping+rush ELSE 0 END+
        CASE WHEN taxMode='exclusive' THEN tax ELSE 0 END) totalCents FROM amounts
    ), saleTotals AS (
      SELECT COUNT(*) orders,
        COALESCE(SUM(totalCents) FILTER(WHERE voidedAt IS NULL),0) salesCents,
        COALESCE(SUM(tax) FILTER(WHERE voidedAt IS NULL),0) salesTaxCents,
        COALESCE(SUM(MAX(0,s.totalCents-${balanceReceivedSql_("s.orderId","s.taxMode")}))
          FILTER(WHERE s.voidedAt IS NULL),0) outstandingCents FROM sales s
    ), receiptTotals AS (
      SELECT COUNT(*) entries,
        COALESCE(SUM(p.amountCents) FILTER(WHERE p.amountCents>0 AND p.voidedAt IS NULL),0) paymentsCents,
        COALESCE(SUM(p.amountCents) FILTER(WHERE p.amountCents<0 AND p.voidedAt IS NULL),0) adjustmentsCents,
        COALESCE(SUM(p.feeCents) FILTER(WHERE p.voidedAt IS NULL),0) feesCents
      FROM order_payments p JOIN orders o USING(orderId) WHERE o.isTest=0 ${local?"AND "+linked("order","o.orderId"):""}
    ), inventory AS (
      SELECT COALESCE(SUM(quantity),0) pieces,COALESCE(SUM(quantity*avgCostCents),0) stockCostCents
      FROM ready_to_ship r WHERE quantity<>0 ${local?"AND "+linked("shop","r.orgId"):""}
    )
    SELECT orders,salesCents,salesTaxCents,
    (SELECT COALESCE(SUM(amountCents),0) FROM account_transfers t WHERE externalRef<>'' AND deletedAt IS NULL ${local?"AND "+linked("payout","t.externalRef"):""}) AS transfersCents,
    entries,paymentsCents,adjustmentsCents,feesCents,outstandingCents,
    (SELECT COALESCE(SUM(balanceCents),0) FROM gift_cards g WHERE status='active' ${local?"AND "+linked("gift","g.id"):""}) AS liabilityCents,
    (SELECT COUNT(*) FROM gift_card_ledger l WHERE 1 ${local?"AND "+linked("gift","l.cardId"):""}) AS giftEntries,
    pieces,stockCostCents,
    (SELECT COUNT(*) FROM estimates e WHERE 1 ${local?"AND "+linked("quote","e.id"):""}) AS quotes,
    (SELECT COUNT(*) FROM design_verifications v JOIN orders o USING(orderId)
      WHERE o.isTest=0 ${local?"AND "+linked("order","o.orderId"):""}) AS proofs
    FROM saleTotals CROSS JOIN receiptTotals CROSS JOIN inventory`).first();
}
// Reuse the same checks for analysis, the encrypted report and the write
// transaction. An invalid reference must never leave a shop locked for export.
export const customerScope=`SELECT customerId FROM estimates UNION SELECT customerId FROM orders
  WHERE isTest=0 AND (net30=1 OR net30HeldAt IS NOT NULL)`;
// D1 limits each compound SELECT to five terms. Group the six checks so both
// the readiness report and the atomic staging guard fit in one statement.
const sourceProblems=`
  SELECT problem FROM (
    SELECT 'Review stock for '||r.orgId||' / '||r.productId AS problem FROM ready_to_ship r
      LEFT JOIN orgs g ON g.orgId=r.orgId WHERE r.quantity<>0 AND (r.quantity<0 OR g.orgId IS NULL)
    UNION ALL SELECT 'Review missing dependencies on quote '||e.number FROM estimates e
      LEFT JOIN customers c ON c.id=e.customerId LEFT JOIN orgs g ON g.orgId=e.orgId
      LEFT JOIN orders o ON o.orderId=e.orderId
      WHERE c.id IS NULL OR g.orgId IS NULL OR (e.orderId IS NOT NULL AND o.orderId IS NULL)
    UNION ALL SELECT 'Review gift ledger record #'||l.id FROM gift_card_ledger l
      LEFT JOIN gift_cards g ON g.id=l.cardId LEFT JOIN order_payments p ON p.id=l.paymentId
      LEFT JOIN orders o ON o.orderId=p.orderId
      WHERE g.id IS NULL OR (l.paymentId IS NOT NULL AND o.orderId IS NULL)
  ) UNION ALL SELECT problem FROM (
    SELECT 'Review missing gift card on order '||p.orderId AS problem FROM order_payments p
      JOIN orders o USING(orderId) LEFT JOIN gift_cards g ON g.id=p.giftCardId
      WHERE o.isTest=0 AND p.giftCardId IS NOT NULL AND g.id IS NULL
    UNION ALL SELECT 'Review missing shop or lines for '||o.orderId FROM orders o
      LEFT JOIN orgs g ON g.orgId=o.orgId WHERE o.isTest=0 AND
        (g.orgId IS NULL OR NOT EXISTS(SELECT 1 FROM order_items i WHERE i.orderId=o.orderId))
    UNION ALL SELECT 'Wait for active card checkout on order '||s.orderId FROM checkout_sessions s
      JOIN orders o USING(orderId) WHERE o.paid=0 AND o.voidedAt IS NULL AND o.isTest=0 AND datetime(s.expiresAt)>datetime('now')
  )`;
export async function sourceConflicts(db) {
  return (await rows(db,sourceProblems+" LIMIT 25")).map(r=>r.problem);
}
export function guardStage(db) {
  // The NOT NULL constraint rolls back the pause if a concurrent edit
  // introduced a new conflict between validation and the write batch.
  return db.prepare(`UPDATE exchange_stage SET exported=NULL WHERE id=1 AND EXISTS(${sourceProblems})`);
}
export async function assessment(db) {
  const counts=await db.prepare(`SELECT
    (SELECT COUNT(*) FROM orgs) shops,(SELECT COUNT(*) FROM products) products,
    (SELECT COUNT(*) FROM orders WHERE isTest=0 AND payOnDelivery=1) deliveryOrders,
    (SELECT COUNT(*) FROM orders WHERE isTest=0 AND (net30=1 OR net30HeldAt IS NOT NULL)) termsOrders,
    (SELECT COUNT(*) FROM estimates WHERE status IN ('draft','sent','changes','accepted')) openQuotes,
    (SELECT COUNT(*) ${pendingProofs}) pendingProofs,
    (SELECT COUNT(*) FROM gift_cards) giftCards,
    (SELECT COUNT(*) FROM gift_cards WHERE status='active' AND balanceCents>0) outstandingCards,
    (SELECT COUNT(*) FROM order_payments p JOIN orders o USING(orderId) WHERE o.isTest=0 AND p.giftCardId IS NOT NULL) giftPayments,
    (SELECT COUNT(*) FROM order_item_files) attachments,
    (SELECT COUNT(*) FROM checkout_sessions JOIN orders USING(orderId) WHERE isTest=0 AND paid=0 AND voidedAt IS NULL AND datetime(expiresAt)>datetime('now')) activeCheckouts,
    (SELECT COUNT(*) FROM closed_periods) closedMonths`).first();
  return {counts,conflicts:await sourceConflicts(db),totals:await reconcile(db),zone:await termsZone_(db),terms:await getTerms(db)};
}

export const beforeSales=[
  "SELECT 'manifest','1'",
  `SELECT 'customer',id FROM customers WHERE id IN (${customerScope})`,
  "SELECT 'gift',id FROM gift_cards"
];
export const afterSales=[
  "SELECT 'stock',id FROM ready_to_ship WHERE quantity<>0",
  "SELECT 'quote',id FROM estimates",
  "SELECT 'ledger',id FROM gift_card_ledger",
  "SELECT 'finish','1'"
];

// Keep a missing source account distinct from a real account with a similar
// display name. Only group non-processor money, excluding stored value.
export const sourceAccounts=`SELECT a.name,a.type,NULL method,NULL entries,NULL amountCents
    FROM accounts a JOIN order_payments p ON p.accountId=a.id JOIN orders o USING(orderId)
    WHERE o.isTest=0 AND p.method<>'card' AND p.giftCardId IS NULL GROUP BY a.name,a.type
    UNION ALL SELECT NULL,NULL,p.method,COUNT(*),SUM(CASE WHEN p.voidedAt IS NULL THEN p.amountCents ELSE 0 END)
    FROM order_payments p JOIN orders o USING(orderId)
    WHERE o.isTest=0 AND p.accountId IS NULL AND p.method<>'card' AND p.giftCardId IS NULL
    GROUP BY p.method ORDER BY 1 COLLATE BINARY,2,3`;
export const accountKey=src=>src.method ? "\u0000method:"+src.method : src.name;
export const methodType=method=>method==="cash" || method==="venmo" ? method : "checking";
export const methodLabel=src=>"Unassigned "+src.method+" · "+src.entries+" entries · $"+(src.amountCents/100).toFixed(2);

export async function migrationPage(db,refs,ids) {
  const pick=(kind,table,cols)=>refs(kind).length ? rows(db,`SELECT id,${cols} FROM ${table} WHERE id IN (${list}) ORDER BY id`,JSON.stringify(refs(kind))) : [];
  const m={
    customers:await pick("customer","customers",customer),
    gifts:await pick("gift","gift_cards",gift),
    stock:await pick("stock","ready_to_ship",stock),
    quotes:await pick("quote","estimates",quote),
    lines:refs("quote").length ? await rows(db,`SELECT ${line} FROM estimate_items WHERE estimateId IN (${list}) ORDER BY id`,JSON.stringify(refs("quote"))) : [],
    ledger:await pick("ledger","gift_card_ledger",ledger),
    proofs:refs("order").length ? await rows(db,`SELECT ${proof} FROM design_verifications WHERE orderId IN (${list}) ORDER BY rowid`,ids) : []
  };
  // Test orders and their payments never travel. Retain the independent
  // quote and liability history, without dangling desktop IDs.
  if(m.quotes.length || m.ledger.length) {
    const testIds=new Set((await rows(db,`SELECT orderId FROM orders WHERE isTest=1 AND orderId IN (${list})`,
      JSON.stringify([...m.quotes,...m.ledger].map(r=>r.orderId)))).map(o=>o.orderId));
    const testPayments=new Set((await rows(db,`SELECT p.id FROM order_payments p JOIN orders o USING(orderId)
      WHERE o.isTest=1 AND p.id IN (${list})`,JSON.stringify(m.ledger.map(r=>r.paymentId)))).map(p=>p.id));
    for(const q of m.quotes) if(testIds.has(q.orderId)) {
      q.orderId=null;
      q.testLink=true;
    }
    for(const l of m.ledger) {
      if(testIds.has(l.orderId)) l.orderId="";
      if(testPayments.has(l.paymentId)) {
        l.paymentId=null;
        l.testLink=true;
      }
    }
  }
  if(refs("manifest").length) {
    m.audit=await assessment(db);
    m.audit.archive=await archiveInventory(db);
    m.audit.followUps=await rows(db,affectedLinks);
    const a=m.audit;
    a.customers=await rows(db,`SELECT id,name,company,email FROM customers WHERE email<>'' AND id IN (${customerScope})`);
    a.ids=(await rows(db,"SELECT orderId FROM orders WHERE isTest=0")).map(o=>o.orderId);
    a.external=(await rows(db,`SELECT p.externalRef FROM order_payments p JOIN orders o USING(orderId)
      WHERE o.isTest=0 AND p.externalRef<>'' AND p.externalRef NOT LIKE 'gcpay:%'`)).map(p=>p.externalRef);
    // A UTC timestamp near midnight can belong to the previous business month.
    const dates=await rows(db,`SELECT placedAt stamp FROM orders WHERE isTest=0
      UNION SELECT shippedAt FROM orders WHERE isTest=0 AND shippedAt IS NOT NULL
      UNION SELECT completedAt FROM orders WHERE isTest=0 AND completedAt IS NOT NULL
      UNION SELECT receivedAt FROM order_payments JOIN orders USING(orderId) WHERE isTest=0
      UNION SELECT at FROM gift_card_ledger`);
    const months=new Set(dates.map(r=>monthOf(r.stamp,a.zone)));
    for(const r of await rows(db,"SELECT DISTINCT substr(transferDate,1,7) m FROM account_transfers WHERE externalRef<>'' AND deletedAt IS NULL")) months.add(r.m);
    a.months=[...months];
    a.accounts=await rows(db,sourceAccounts);
    a.processor=await db.prepare(`SELECT EXISTS(SELECT 1 FROM order_payments JOIN orders USING(orderId) WHERE method='card' AND isTest=0) card,
      EXISTS(SELECT 1 FROM account_transfers WHERE externalRef<>'') payouts`).first();
    a.payoutRefs=(await rows(db,"SELECT externalRef FROM account_transfers WHERE externalRef<>''")).map(r=>r.externalRef);
    a.giftCodes=(await rows(db,"SELECT code FROM gift_cards")).map(r=>r.code);
    a.quotes=(await rows(db,"SELECT number FROM estimates")).map(r=>r.number);
  }
  if(refs("finish").length) m.finish=await reconcile(db);
  return m;
}

// An open shop can add dependent records after the practice copy has
// passed the customer or gift-card page. Defer the whole sale, including
// its lines and artwork, so the disposable ledger never has orphan rows.
export async function deferPracticeOrders(d,mapped,issues) {
  const skipped=new Map();
  for(const o of d.orders) {
    if((o.net30 || o.net30HeldAt) && o.customerId && !await mapped("customer",o.customerId))
      skipped.set(o.orderId,"Net 30 customer");
  }
  for(const p of d.payments) {
    if(p.giftCardId!=null && !await mapped("gift",p.giftCardId)) skipped.set(p.orderId,"gift card");
  }
  if(!skipped.size) return;
  for(const [ref,dependency] of skipped) issues.push({area:"orders",ref,dependency});
  const keep=r=>!skipped.has(r.orderId);
  const removed=new Set(d.items.filter(i=>!keep(i)).map(i=>i.id));
  d.files=d.files.filter(f=>!removed.has(f.itemId));
  d.orders=d.orders.filter(keep);
  d.items=d.items.filter(keep);
  d.payments=d.payments.filter(keep);
  d.migration.proofs=d.migration.proofs.filter(keep);
}

// Also recheck the source accounts before pausing. The first payment
// using a method can land while the website is still taking orders.
export async function accountMatches(db,a,accounts,guided) {
  const conflicts=[];
  const active=await rows(db,"SELECT id,name,type FROM accounts WHERE active=1 ORDER BY name");
  if((a.processor.card||a.processor.payouts)&&!active.some(r=>r.type==="stripe")) conflicts.push("Activate a Stripe balance account.");
  if(a.processor.payouts) {
    const bank=(await getMoneyDefaults(db)).payoutAccountId;
    if(!active.some(r=>r.id===bank&&r.type!=="stripe")) conflicts.push("Choose an active payout account.");
  }
  const assignments=[];
  for(const src of a.accounts) {
    const type=src.method ? methodType(src.method) : src.type;
    const name=accountKey(src),label=src.method ? methodLabel(src) : name;
    const choices=active.filter(v=>v.type===type);
    const exact=src.method ? [] : choices.filter(v=>v.name.toLowerCase()===name.toLowerCase());
    const chosen=Object.hasOwn(accounts||{},name)?accounts[name]:undefined;
    const selected=chosen ?? (exact.length===1 ? exact[0].id :
      (guided || src.method) && choices.length===1 ? choices[0].id : undefined);
    const dest=choices.find(v=>v.id===Number(selected));
    assignments.push({...src,name,label,type,choices,selected:dest?.id});
    if(!dest) conflicts.push("Choose an active "+type+" account for "+label+".");
  }
  const named=assignments.filter(v=>!v.method && v.selected);
  if(new Set(named.map(v=>v.selected)).size<named.length)
    conflicts.push("Choose separate destination accounts for separate web accounts.");
  return {assignments,conflicts};
}

export async function importMigration(ctx) {
  const {db,m,add,insert,link,mapped,report,warnings,body,period}=ctx;
  const a=m.audit;
  if(a) {
    report.archive=a.archive;
    if(add && !ctx.practice) addFollowUps(add,a.followUps);
    const conflicts=[...(a.conflicts || [])];
    const mismatches=await rows(db,`SELECT json_extract(j.value,'$.id') id FROM json_each(?) j
      JOIN customers c ON c.email=json_extract(j.value,'$.email') AND c.mergedIntoId IS NULL
      WHERE c.name<>json_extract(j.value,'$.name') OR c.company<>json_extract(j.value,'$.company')`,
      JSON.stringify(a.customers||[]));
    for(const c of mismatches) conflicts.push("Customer email conflict for source customer #"+c.id+". Review both profiles.");
    async function collision(sql,items,label) {
      const hits=await rows(db,sql,JSON.stringify(items));
      if(hits.length) conflicts.push(label+" ("+hits.length+"). Review "+hits.slice(0,5).map(r=>r.id).join(", ")+".");
    }
    await collision(`SELECT orderId id FROM orders WHERE orderId IN (${list})`,a.ids,"Overlapping orders");
    await collision(`SELECT externalRef id FROM order_payments WHERE externalRef IN (${list})`,a.external,"Overlapping payments");
    await collision(`SELECT month id FROM closed_periods WHERE month IN (${list})`,a.months,"Closed periods");
    await collision(`SELECT number id FROM estimates WHERE number IN (${list})`,a.quotes,"Overlapping quotes");
    await collision(`SELECT externalRef id FROM account_transfers WHERE externalRef IN (${list})`,a.payoutRefs,"Overlapping payouts");
    await collision(`SELECT id FROM gift_cards WHERE code IN (${list})`,a.giftCodes,"Overlapping gift cards");
    if(a.months.some(m=>!/^\d{4}-\d{2}$/.test(m))) conflicts.push("Review invalid accounting dates on the web.");
    if(a.zone!==await termsZone_(db)) conflicts.push("Match the web business time zone ("+a.zone+") on desktop.");
    if(a.counts.termsOrders && a.terms.startsAt!==(await getTerms(db)).startsAt)
      conflicts.push("Set desktop terms to start at "+a.terms.startsAt+" to preserve due dates.");
    const match=await accountMatches(db,a,body.accounts,ctx.guided);
    report.assignments=match.assignments;
    conflicts.push(...match.conflicts);
    for(const dest of match.assignments) if(dest.selected) link(dest.method?"methodAccount:"+dest.method:"account",dest.method||dest.name,dest.selected);
    report.conflicts=conflicts;
    report.reconciliation=a.totals;
    check(body.op==="preview"||!conflicts.length,conflicts.join(" "));
    link("migration","started",String(Date.now()));
  }
  function remember(kind,remote,table) {
    add(`INSERT INTO exchange_links(kind,remote,local,revision) SELECT ?,?,MAX(id),0 FROM ${table}`,kind,String(remote));
  }
  for(const c of m.customers) {
    const prior=c.email && await db.prepare("SELECT id,name,company FROM customers WHERE email=? AND mergedIntoId IS NULL").bind(c.email).first();
    if(prior) {
      check(prior.name===c.name && prior.company===c.company,"Customer email conflict for source customer #"+c.id+". Review both profiles.");
      warnings.push("Matched existing desktop customer #"+prior.id+". Local credit settings retained.");
      link("customer",c.id,prior.id);
    } else {
      insert("customers",customer,c);
      remember("customer",c.id,"customers");
    }
  }
  for(const g of m.gifts) {
    check(!await db.prepare("SELECT 1 FROM gift_cards WHERE code=? OR (sourceOrderId<>'' AND sourceOrderId=?)").bind(g.code,g.sourceOrderId).first(),
      "Gift card overlap at record #"+g.id+". Check both ledgers.");
    insert("gift_cards",gift,g);
    remember("gift",g.id,"gift_cards");
  }
  for(const r of m.stock) {
    const orgId=await mapped("shop",r.orgId);
    check(orgId&&r.quantity>0,"Review stock for "+r.orgId+" / "+r.productId);
    insert("ready_to_ship",stock,{...r,orgId});
    insert("finished_goods_movements","orgId,productId,size,variant,variantLabel,qtyDelta,unitCostCents,kind,note,occurredAt,createdAt",
      {...r,orgId,qtyDelta:r.quantity,unitCostCents:r.avgCostCents,kind:"opening",note:"Hybrid opening balance",occurredAt:r.updatedAt,createdAt:new Date().toISOString()});
  }
  for(const q of m.quotes) {
    const orgId=await mapped("shop",q.orgId),customerId=await mapped("customer",q.customerId);
    const dependency=!customerId?"customer":q.orderId && !await mapped("order",q.orderId)?"order":null;
    if(ctx.practice && orgId && dependency) {
      ctx.skipped.push({area:"quotes",ref:q.number,dependency});
      continue;
    }
    check(orgId&&!dependency,"Review missing dependencies on quote "+q.number);
    if(q.testLink) warnings.push("Quote "+q.number+" retained without its test order link.");
    insert("estimates",quote,{...q,orgId,customerId});
    remember("quote",q.id,"estimates");
    for(const l of m.lines.filter(l=>l.estimateId===q.id)) {
      const cols=line.split(",").slice(1);
      add(`INSERT INTO estimate_items(${line}) SELECT local,${cols.map(()=>"?")} FROM exchange_links WHERE kind='quote' AND remote=?`,
        ...cols.map(k=>l[k]),String(q.id));
    }
    if(["sent","changes","accepted"].includes(q.status)) warnings.push("Follow up on quote "+q.number+" directly. The old customer link is disabled.");
  }
  for(const r of m.ledger) {
    const cardId=await mapped("gift",r.cardId),paymentId=r.paymentId==null?null:await mapped("payment",r.paymentId);
    if(ctx.practice && (!cardId || (r.paymentId!=null && !paymentId))) {
      ctx.skipped.push({area:"gift card ledger",ref:r.id,dependency:cardId?"payment":"gift card"});
      continue;
    }
    check(cardId&&(r.paymentId==null||paymentId),"Review gift ledger record #"+r.id+" and its payment.");
    if(r.testLink) warnings.push("Gift ledger record #"+r.id+" retained without its test payment link.");
    period(r.at);
    insert("gift_card_ledger",ledger,{...r,cardId,paymentId});
  }
  if(m.finish) {
    const actual=await reconcile(db,true);
    const failed=Object.keys(m.finish).filter(k=>m.finish[k]!==actual[k]);
    if(ctx.practice) {
      report.differences=failed.map(field=>({field,web:m.finish[field],desktop:actual[field]}));
    } else check(!failed.length,"Reconciliation failed for "+failed.join(", ")+". Keep the web paused and review both backups.");
    report.reconciliation=actual;
    if(ctx.practice) report.practiced=true;
    else report.reconciled=true;
    link("migration",ctx.practice?"practiced":"verified",
      JSON.stringify(ctx.practice?{totals:actual,differences:report.differences}:actual));
  }
}
export function importProofs({m,shops,insert,warnings}) {
  // All proofs for an order travel together in source rowid order. Keep the
  // entire history and use the last row on a sentAt tie, as on the website.
  const latest=new Map();
  for(const p of m.proofs) {
    const previous=latest.get(p.orderId);
    if(!previous || p.sentAt>=previous.sentAt) latest.set(p.orderId,p);
  }
  for(const p of m.proofs) {
    insert("design_verifications",proof+",token",{...p,orgId:shops.get(p.orgId),token:crypto.randomUUID().replaceAll("-","")});
    if(p.status==="pending" && latest.get(p.orderId)===p) {
      const message="Follow up by email on pending proof for "+p.orderId+". The old link has been disabled.";
      warnings.push(message);
      insert("exchange_requests","requestId,orderId,message,createdAt",{requestId:crypto.randomUUID(),orderId:p.orderId,message,createdAt:new Date().toISOString()});
    }
  }
}
