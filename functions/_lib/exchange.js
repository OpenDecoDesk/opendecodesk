import {checkCapacity,capacityGuard} from "./hybridCapacity.js";
// One workspace, all shops, one currency (USD). This is an application-level
// transfer. Never import executable SQL, sessions or integration credentials.
import { stageReadinessGuard } from "./hybridReadiness.js";
import { comparisonPage,comparePage,practiceSource } from "./hybridCompare.js";
import { hybridHealth, clearRestoreReview } from "./hybridHealth.js";
import {periodHold,notePeriod,reviewPeriod,followUps} from "./hybridReview.js";
import { WEB_VERSION } from "./version.js";
import { requireHistory, outgoingHistory, verifyHistory, recordHistory } from "./exchangeHistory.js";
import { isDesktopEdition } from "./hostConfig.js";
import {assessment,sourceConflicts,guardStage,reconcile,beforeSales,afterSales,migrationPage,deferPracticeOrders,importMigration,importProofs,termsFields,stockFields} from "./exchangeMigration.js";
import {accountKey,methodType,methodLabel} from "./exchangeMigration.js";
import { soldGiftCard_, giftCardTakeBackStmts_, getTerms, reserveHybridStock, getFinishedSetAside, redeemGiftCard, isMonthClosed, orderMonth, orderAmounts, getMoneyDefaults, monthOf, termsZone_, paidRefreshStmt_ } from "./db.js";

// Older readers would silently discard the checkpoints. Keep the existing
// pairing keys and the independent gift-request format across this upgrade.
const VERSION = 5;
const manualMethods = new Set(["venmo","zelle","check","cash","other"]);
const encoder = new TextEncoder();
const bytes = s => encoder.encode(s);
const encode = data => {
  const view = new Uint8Array(data);
  // Encode complete triples so only the last chunk can have padding.
  const parts=[], chunk=3*4096;
  for (let i=0;i<view.length;i+=chunk)
    parts.push(btoa(String.fromCharCode(...view.subarray(i,i+chunk))));
  return parts.join("");
};
const decode = s => {
  const raw=atob(s), out=new Uint8Array(raw.length);
  for (let i=0;i<raw.length;i++) out[i]=raw.charCodeAt(i);
  return out;
};
const hex = async data => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
  b => b.toString(16).padStart(2, "0")).join("");
const fingerprint = async key => (await hex(decode(key))).slice(0, 24);
const sign = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const wrap = { name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1,0,1]), hash: "SHA-256" };
const load = (key, alg, use, secret = false) => crypto.subtle.importKey(secret ? "pkcs8" : "spki", decode(key), alg, false, [use]);
const check = (yes, message) => { if (!yes) throw Object.assign(new Error(message), { exchange: true }); };
const rows = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const now = () => new Date().toISOString();
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ATTACHMENT = 20 * 1024 * 1024; // design.js staff uploads
// Each page uses a fresh AES key. Reserve a distinct nonce for one large
// attachment. Its ID and digest are part of the signed, encrypted manifest.
function attachmentParams(iv,id) {
  const nonce=iv.slice();
  nonce[0]^=1;
  return {name:"AES-GCM",iv:nonce,additionalData:bytes("artwork/"+id)};
}
export async function pairOf(db) {
  const active=await db.prepare(`SELECT *,privateMaterial AS privateKey,publicMaterial AS publicKey,
    (SELECT local FROM exchange_links WHERE kind='syncWarning' AND remote='history') AS historyWarning,
    (SELECT revision FROM exchange_links WHERE kind='syncWarning' AND remote='history') AS stockRecovery
    FROM exchange_pair WHERE id=1`).first();
  if(active) return active;
  const stage=await db.prepare("SELECT material,exported FROM exchange_stage WHERE id=1").first();
  return stage ? {...JSON.parse(stage.material),exported:stage.exported,staged:true} : null;
}
// Race the grant against cancellation inside each web write, including the
// final transaction. Never let a stale request reactivate a retired migration.
const liveGrant=`EXISTS(SELECT 1 FROM exchange_links WHERE kind='guidedApproval' AND remote='current'
  AND json_extract(local,'$.identity.id')=? AND json_extract(local,'$.redeemed')=1 AND revision>?)`;
function grantGuard(db,id) {
  return db.prepare(`UPDATE exchange_stage SET exported=NULL WHERE id=1 AND NOT ${liveGrant}`).bind(id,Date.now());
}
export async function setupPair(db, desktop, body, guided=null, env=null) {
  check(body.confirm === true, "Back up both installations and confirm the ownership change.");
  const planning=!desktop && body.op==="plan";
  const stage=!desktop && (body.op==="stage" || planning);
  const request = body.request;
  const workspace = desktop ? crypto.randomUUID() : request?.workspace;
  if (!desktop) {
    check(request?.version === VERSION,"Update desktop and save a new pairing file for restore protection.");
    check(/^[0-9a-f-]{36}$/.test(workspace) &&
      body.code === await fingerprint(request.publicKey), "Check the desktop pairing file and compare its code on the desktop.");
    await load(request.publicKey, wrap, "encrypt");
    await checkCapacity(db,env,!stage);
    if(stage) {
      check(request.migration===4,"Update desktop and prepare a new migration file.");
      check(planning || body.followUp===true,"Confirm manual follow-up for open quotes and proofs.");
      if(!planning) {
        const conflicts=await sourceConflicts(db);
        check(!conflicts.length,"Migration cannot start. "+conflicts.join(". "));
      }
    } else {
      // Show one example per blocker across all shops. Never expose a gift card
      // code, payment reference, customer details or a list of every order.
      const blocked = await db.prepare(`SELECT
        (SELECT orderId FROM design_verifications WHERE status='pending' LIMIT 1) AS proof,
        (SELECT number FROM estimates WHERE status IN ('draft','sent','changes','accepted') LIMIT 1) AS quote,
        (SELECT id FROM gift_cards LIMIT 1) AS gift,
        (SELECT orgId || ' / ' || productId FROM ready_to_ship WHERE quantity>0 LIMIT 1) AS stock,
        (SELECT orderId FROM orders WHERE isTest=0 AND net30=1 LIMIT 1) AS termsOrder,
        (SELECT orderId FROM orders WHERE isTest=0 AND payOnDelivery=1 LIMIT 1) AS deliveryOrder,
        (SELECT p.orderId FROM order_payments p JOIN orders o ON p.orderId=o.orderId
         WHERE o.isTest=0 AND p.giftCardId IS NOT NULL LIMIT 1) AS giftOrder`).first();
      const reasons = [];
      if (blocked.proof != null) reasons.push("Finish pending design approvals including order " + blocked.proof + ".");
      if (blocked.quote != null) reasons.push("Convert or cancel open quotes including " + blocked.quote + ".");
      if (blocked.gift != null) reasons.push("Gift card history includes record #" + blocked.gift + ".");
      if (blocked.stock != null) reasons.push("Ready-to-ship stock remains for " + blocked.stock + ". Quick pairing requires made-to-order shops.");
      if (blocked.termsOrder != null) reasons.push("Net 30 history includes order " + blocked.termsOrder + ".");
      if (blocked.deliveryOrder != null) reasons.push("Payment on delivery history includes order " + blocked.deliveryOrder + ".");
      if (blocked.giftOrder != null) reasons.push("Gift card payment history includes order " + blocked.giftOrder + ".");
      check(!reasons.length, "Pairing stopped. " + reasons.join(" ") + " No changes were made. Keep your existing records. Choose staged migration below to transfer this history.");
    }
  }
  const keys = await crypto.subtle.generateKey(desktop ? wrap : sign, true, desktop ? ["encrypt","decrypt"] : ["sign","verify"]);
  const publicKey = encode(await crypto.subtle.exportKey("spki", keys.publicKey));
  const secret = encode(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  if(planning) {
    const migration=await migrationPage(db,k=>k==="manifest"?["1"]:[],"[]");
    // One-use signing key. This report has no channel or live pairing and
    // cannot be accepted as a ledger page.
    const file=await seal({workspace,publicKey,privateKey:secret,peer:request.publicKey},
      {planning:true,migration,files:[],payments:[],orders:[]});
    return {file,code:await fingerprint(publicKey)};
  }
  const channelKey=desktop ? null : encode(crypto.getRandomValues(new Uint8Array(32)));
  if (guided?.trial) return {workspace,side:"web",privateKey:secret,publicKey,peer:request.publicKey,
    channel:channelKey,cursor:0,acknowledged:0,stock:!!body.stock,gifts:!!body.gifts,staged:true,trial:true};
  const statements = stage ? [db.prepare("INSERT INTO exchange_stage(id,material,startedAt) VALUES(1,?,?)")
    .bind(JSON.stringify({...guided,workspace,side:"web",privateKey:secret,publicKey,peer:request.publicKey,channel:channelKey,
      cursor:0,acknowledged:0,stock:!!body.stock,gifts:!!body.gifts}),now())] : [db.prepare("INSERT INTO exchange_pair(id,side,workspace,privateMaterial,publicMaterial,peer,channel) VALUES(1,?,?,?,?,?,?)")
    .bind(desktop ? "desktop" : "web", workspace, secret, publicKey, desktop ? null : request.publicKey, channelKey)];
  if(!desktop) statements.unshift(...capacityGuard(db,env,!stage));
  if(stage) statements.push(guardStage(db));
  if(guided) statements.push(grantGuard(db,guided.guided),stageReadinessGuard(db,body.expected));
  if(!desktop) statements.push(db.prepare("INSERT OR IGNORE INTO exchange_links(kind,remote,local,revision) VALUES('hybridHealth','paired',?,0)").bind(now()));
  if (!desktop) statements.push(db.prepare(`INSERT INTO global_settings(key,value) VALUES('catalogVersion','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)`));
  // Freeze the set of manual entries at cutover. A later web write must never
  // appear as historical money. Keep processor orders and checkout sessions
  // under web payment control even when they also contain a manual payment.
  if (!desktop) statements.push(
    db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
      SELECT 'history',p.id,p.id,0 FROM order_payments p JOIN orders o ON o.orderId=p.orderId
      WHERE o.isTest=0 AND p.method<>'card' AND (p.giftCardId IS NULL OR ?=1)`).bind(stage?1:0),
    db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
      SELECT DISTINCT 'collection',p.orderId,p.orderId,0 FROM exchange_links h
      JOIN order_payments p ON p.id=h.remote WHERE h.kind='history'
        AND NOT EXISTS(SELECT 1 FROM order_payments c WHERE c.orderId=p.orderId AND c.method='card')
        AND NOT EXISTS(SELECT 1 FROM checkout_sessions s WHERE s.orderId=p.orderId)`));
  if(stage) statements.push(db.prepare(`INSERT OR IGNORE INTO exchange_links(kind,remote,local,revision)
    SELECT 'collection',o.orderId,o.orderId,0 FROM orders o WHERE o.isTest=0
    AND (o.payOnDelivery=1 OR o.net30=1 OR o.net30HeldAt IS NOT NULL OR o.paymentMethod IN ('Venmo','Zelle','Check','Pay later','Cash'))
    AND NOT EXISTS(SELECT 1 FROM order_payments p WHERE p.orderId=o.orderId AND p.method='card')
    AND NOT EXISTS(SELECT 1 FROM checkout_sessions c WHERE c.orderId=o.orderId AND (datetime(c.expiresAt) IS NULL OR datetime(c.expiresAt)>datetime('now')))`));
  // Seeding and activating the change triggers are a single transaction.
  if (!desktop) for (const select of [
    ...(stage?beforeSales:[]),
    "SELECT 'shop',orgId FROM orgs",
    "SELECT 'product',json_array(orgId,productId) FROM products",
    "SELECT 'artwork',CAST(fileId AS TEXT) FROM exchange_extra_files",
    stage ? seedOrderPacks(db) : "SELECT 'order',orderId FROM orders WHERE isTest=0",
    "SELECT 'payout',externalRef FROM account_transfers WHERE externalRef<>''",
    ...(stage?afterSales:[])
  ]) statements.push(typeof select==="string" ? db.prepare("INSERT INTO exchange_feed(kind,ref) " + select) : select);
  try { await db.batch(statements); }
  catch(error) {
    // Surface the same actionable explanation after a capacity race.
    if(!desktop && /NOT NULL constraint failed: exchange_links.local/.test(error.message))
      await checkCapacity(db,env,!stage);
    throw error;
  }
}

// Staged sales are frozen. Persist their exact IDs in groups of 64, reserving
// one sequence per order. The last sequence indexes the pack so an interrupted
// desktop can resume even mid-pack with a different page size. Live triggers
// and quick pairing continue to use individual mutable rows.
export function seedOrderPacks(db) {
  return db.prepare(`INSERT INTO exchange_feed(seq,kind,ref)
    SELECT (SELECT COALESCE(MAX(seq),0) FROM exchange_feed)+MAX(n),'orderPack',json_group_array(orderId)
    FROM (SELECT orderId,ROW_NUMBER() OVER (ORDER BY rowid) n FROM orders WHERE isTest=0)
    GROUP BY (n-1)/64`);
}
export async function feedPage(db,after,limit) {
  const page=await rows(db,"SELECT * FROM exchange_feed WHERE seq>? ORDER BY seq LIMIT ?",after,limit);
  if(page[0]?.kind!=="orderPack") return page;
  const result=[];
  for(const row of page) {
    if(row.kind!=="orderPack") {
      result.push(row);
      break;
    }
    const ids=JSON.parse(row.ref);
    let seq=row.seq-ids.length;
    for(const ref of ids) {
      if(++seq>after) result.push({seq,kind:"order",ref});
      if(result.length===limit) return result;
    }
  }
  return result;
}

async function seal(pair, data, attachment) {
  const raw = bytes(JSON.stringify(data));
  check(raw.length <= MAX_BYTES, "Package too large. Reduce records per file and try again.");
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({name:"AES-GCM",iv}, key, raw);
  const wrapped = await crypto.subtle.encrypt(wrap, await load(pair.peer, wrap, "encrypt"), await crypto.subtle.exportKey("raw",key));
  const envelope = [VERSION, pair.workspace, pair.publicKey, encode(wrapped), encode(iv), encode(encrypted)];
  const signature = await crypto.subtle.sign(sign, await load(pair.privateKey, sign, "sign", true), bytes(JSON.stringify(envelope)));
  const file={envelope,signature:encode(signature)};
  if (attachment) {
    const cipher=await crypto.subtle.encrypt(attachmentParams(iv,attachment.id),key,attachment.buf);
    file.artwork=encode(cipher);
  }
  return file;
}

async function open(pair, file, code) {
  const { envelope, signature } = file;
  const [version, workspace, signer, wrapped, iv, cipher] = envelope;
  check(version===VERSION,"Update both installations and export a new file for restore protection.");
  check(workspace===pair.workspace, "Wrong desktop for this exchange.");
  check(pair.peer ? signer === pair.peer : code === await fingerprint(signer), "Compare the web pairing code on the original site.");
  check(cipher.length <= MAX_BYTES * 1.34 && await crypto.subtle.verify(sign, await load(signer, sign, "verify"),
    decode(signature), bytes(JSON.stringify(envelope))), "The signature does not match. Export a new file.");
  const raw = await crypto.subtle.decrypt(wrap, await load(pair.privateKey, wrap, "decrypt", true), decode(wrapped));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  const data=JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(iv)}, key, decode(cipher))));
  const attachment=data.files.find(f=>f.binary);
  if (attachment) {
    check(typeof file.artwork==="string" && file.artwork.length<=4*Math.ceil((MAX_ATTACHMENT+16)/3),
      "Missing or oversized artwork. Export the package again.");
    attachment.content=new Uint8Array(await crypto.subtle.decrypt(attachmentParams(decode(iv),attachment.id),key,decode(file.artwork)));
  }
  return data;
}

// Explicit schema projections exclude local keys, access codes, vendor secrets and bank account IDs.
const shop = "orgId,name,createdAt,updatedAt";
const product = "orgId,productId,type,name,sub,weightOz,personalizationPriceCents,personalizationOptions,pricingMode,flatPriceCents,sizePricingCents,taxable,noDesignNeeded,noBlankNeeded,colorGroupsJson,createdAt,updatedAt,globalSource,globalFamily";
// A line cancellation can recalculate discounts, tax and the order total.
const recalculated = "subtotalCents,totalCents,discountCents,discountTaxCents,shippingDiscountCents";
const facts = "voidedAt,voidReason,paid,paidAt,paidForWork,refundedAt,disputeStatus";
const trialCollection = `(NOT EXISTS(SELECT 1 FROM order_payments p WHERE p.orderId=orders.orderId AND p.method='card')
  AND ((EXISTS(SELECT 1 FROM order_payments p WHERE p.orderId=orders.orderId AND p.method<>'card')
    AND NOT EXISTS(SELECT 1 FROM checkout_sessions c WHERE c.orderId=orders.orderId))
    OR ((payOnDelivery=1 OR net30=1 OR net30HeldAt IS NOT NULL OR paymentMethod IN ('Venmo','Zelle','Check','Pay later','Cash'))
      AND NOT EXISTS(SELECT 1 FROM checkout_sessions c WHERE c.orderId=orders.orderId AND (datetime(c.expiresAt) IS NULL OR datetime(c.expiresAt)>datetime('now')))))) AS desktopCollection`;
const collectionColumn = "EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=orders.orderId) AS desktopCollection";
const fixedOrder = "orderId,orgId,customerName,contact,paymentMethod,shippingCostCents,shippingAddress,placedAt,taxExempt,taxRateBps,taxMode,rushFeeCents,rushFeeTaxCents";
const order = fixedOrder + "," + recalculated + "," + facts;
const initial = "shippingMethod,totalWeightOz,deliveryDate,deliveryLabel,rushRequested,largeOrderCents,discountNote,rushFeeTaxable,dueDate,manufacturedAt,blankOrderedAt,blankReceivedAt,digitizingCompleteAt,designApprovedAt,qaPackedAt,shippedAt,deliveredAt,completedAt,readyForPickupAt,trackingNumber,shippingPaidCents";
const cancellation = "cancelDate,cancelReason,lateCancel";
const item = "orderId,orgId,productId,name,type,size,qty,unitPriceCents,personalized,persName,personalizationFeeCents,lineTotalCents,refundDate,refundCents,taxRateBps,taxCents,taxable,configJson,surchargeCents";
const itemInitial = "customerOwned,fundraiserCents,"+cancellation;
const payment = "orderId,amountCents,note,receivedAt,externalRef,method,reference,feeCents,kind,voidedAt,voidReason,shippingCents";
const files = "fileName,fileExt,uploadedBy,createdAt";
const fields = s => s.split(",");
const values = (s,r) => fields(s).map(k => r[k]);
const pick = (s,r) => Object.fromEntries(fields(s).map(k => [k,r[k]]));
const links = "SELECT value FROM json_each(?)";

export async function makePackage(env, pair, body) {
  const db = env.DB, after = body.after, size = body.size ?? 25;
  check(Number.isSafeInteger(after) && after >= 0 && Number.isInteger(size) && size >= 1 && size <= 50, "Check the desktop position and choose 1–50 records.");
  const changes = pair.trial ? pair.changes.slice(0,size+1) : await feedPage(db,after,size+1);
  if (!changes.length && after) await outgoingHistory(db,pair,after,after);
  check(changes.length, "No newer records at this position.");
  // Group consecutive artwork records within the same size budget. Keep
  // their dependent orders on the next page so staging commits first.
  const artworkOnly=changes[0].kind==="artwork";
  // Import dependent records only after their parent page commits. The
  // reconciliation marker always occupies its own final page.
  const boundary=changes.findIndex(c=>pair.staged ? c.kind!==changes[0].kind : (c.kind==="artwork")!==artworkOnly);
  const take=boundary<0 ? size : Math.min(size,boundary);
  const more=changes.length>take;
  if (more) changes.length=take;
  const through = changes.at(-1).seq;
  const refs = kind => changes.filter(c => c.kind === kind).map(c => c.ref);
  let ids = JSON.stringify(refs("order"));
  const data = { channel:pair.channel, packageId: crypto.randomUUID(), createdAt: now(), currency: "USD", after, through, more, changes };
  if(pair.trial || pair.guided) data.guided=pair.trial?"practice":"transfer";
  const byOrder = " WHERE orderId IN (" + links + ")";
  data.requests = await rows(db,"SELECT requestId,orderId,message,createdAt FROM exchange_requests WHERE requestId IN ("+links+")", JSON.stringify(refs("request")));
  const extended=pair.staged || !!await db.prepare("SELECT 1 FROM exchange_links WHERE kind='migration' AND remote='web'").first();
  data.orders = await rows(db, "SELECT " + termsFields + "," + (extended ? "customerId," : "") + order + "," + initial + "," + (pair.trial ? trialCollection : collectionColumn) + " FROM orders" + byOrder + " AND +isTest=0", ids);
  // Quick pairs also need the PO and pending hold.
  if (extended || data.orders.some(o => o.paymentMethod === "Net 30" && o.desktopCollection)) data.v4=true;
  else for (const o of data.orders) for (const field of fields(termsFields)) delete o[field];
  // Filter dependent rows through the exported non-test headers as well.
  ids = JSON.stringify(data.orders.map(o=>o.orderId));
  // Identify pre-existing invoiced orders without exporting the customer token.
  if(!pair.staged && data.orders.length) data.invoiced=(await rows(db,
    "SELECT orderId FROM order_invoices"+byOrder,ids)).map(row=>row.orderId);
  if(extended && !pair.staged) data.giftRequests=await rows(db,
    `SELECT remote AS orderId,local AS sealed FROM exchange_links WHERE kind='giftRequest' AND remote IN (${links})`,ids);
  if(pair.staged) {
    data.migration=await migrationPage(db,refs,ids);
    if(data.migration.audit) data.migration.options={stock:pair.stock,gifts:pair.gifts};
    const terms=await getTerms(db);
    for(const o of data.orders) if(o.net30 && !o.termsDays) o.termsDays=terms.defaultDays;
  }
  data.items = await rows(db, "SELECT id," + (extended?stockFields+",":"") + item + ","+itemInitial+",cogsCents,cogsSource,manufacturedQty,blankOrderedAt,blankReceivedAt FROM order_items" + byOrder + " ORDER BY id", ids);
  // Account IDs belong to one installation. Only the name and type travel.
  data.payments = await rows(db, `SELECT p.id,p.${fields(payment).join(",p.")},p.giftCardId,
    ${pair.trial?"p.method<>'card'":"h.remote IS NOT NULL"} AS historical,a.name AS accountName,a.type AS accountType
    FROM order_payments p LEFT JOIN exchange_links h ON h.kind='history' AND h.remote=CAST(p.id AS TEXT)
    LEFT JOIN accounts a ON ${pair.trial?"p.method<>'card'":"h.remote IS NOT NULL"} AND a.id=p.accountId
    WHERE p.orderId IN (${links}) ORDER BY p.id`,ids);
  for (const p of data.payments) {
    check(p.giftCardId==null || (extended && p.historical), "Gift card payment on order " + p.orderId + " cannot be transferred.");
    if(!extended) delete p.giftCardId;
  }
  data.payouts = await rows(db, `SELECT t.externalRef,t.transferDate,t.amountCents,t.deletedAt, a.type='stripe' AS outgoing FROM account_transfers t
    JOIN accounts a ON a.id=t.fromAccountId WHERE t.externalRef IN (${links})`, JSON.stringify(refs("payout")));
  const products = refs("product").map(s => JSON.parse(s));
  for (const i of data.items) if (i.productId) products.push([i.orgId,i.productId]);
  data.products = await rows(db, `SELECT ${product}${data.v4?",configurable":""} FROM products WHERE (orgId,productId) IN
    (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))`, JSON.stringify(products));
  data.shops = await rows(db, `SELECT ${shop} FROM orgs WHERE orgId IN (${links})`,
    JSON.stringify([...refs("shop"), ...products.map(p=>p[0]), ...data.products.map(p=>p.globalSource).filter(Boolean), ...data.orders.map(o=>o.orgId)]));
  if (artworkOnly) {
    data.files=await rows(db,`SELECT id,itemId,fileKey,${files},
      (SELECT orderId FROM order_items WHERE id=f.itemId) AS orderId
      FROM order_item_files f WHERE id IN (${links})`,JSON.stringify(refs("artwork")));
    check(data.files.length===changes.length,"A staged order attachment is unavailable. Restore the missing file before exporting.");
  } else {
    data.files=await rows(db,`SELECT id,itemId,fileKey,${files},
      ${pair.trial?"EXISTS(SELECT 1 FROM exchange_extra_files WHERE fileId=f.id)":"EXISTS(SELECT 1 FROM exchange_feed WHERE kind='artwork' AND ref=CAST(f.id AS TEXT))"} AS staged
      FROM order_item_files f WHERE itemId IN (SELECT id FROM order_items${byOrder})`,ids);
  }
  const positions=new Map(changes.map((c,i)=>[c.kind+"/"+c.ref,i]));
  const orderIds=new Map(data.items.map(i=>[i.id,i.orderId]));
  const position=f=>positions.get(artworkOnly ? "artwork/"+f.id : "order/"+orderIds.get(f.itemId));
  data.files.sort((a,b)=>position(a)-position(b));
  let attachment;
  let estimate=bytes(JSON.stringify(data)).length, total=0;
  if (estimate>MAX_BYTES-4096 && changes.length>1)
    return makePackage(env,pair,{after,size:Math.floor(changes.length/2)});
  for (const f of data.files) {
    if (f.staged) { delete f.fileKey; continue; }
    const obj = f.fileKey.startsWith("order-files/") && await env.DESIGNS?.get(f.fileKey);
    const cut=position(f);
    const orderId=artworkOnly ? f.orderId : orderIds.get(f.itemId);
    check(obj, "An order attachment is unavailable for order "+orderId+". Restore the missing file before exporting.");
    total+=obj.size;
    // Avoid base64 inside base64 for staff files over the storefront limit.
    // Keep the encrypted bytes alongside the manifest in the same package.
    const binary=obj.size>10*1024*1024;
    if (binary && cut===0 && changes.length>1) {
      await obj.body?.cancel();
      return makePackage(env,pair,{after,size:1});
    }
    estimate+=(binary ? 0 : Math.ceil(obj.size/3)*4)+128;
    if (cut>0 && (total>8*1024*1024 || estimate>MAX_BYTES-4096)) {
      await obj.body?.cancel();
      return makePackage(env,pair,{after,size:cut});
    }
    check(obj.size<=MAX_ATTACHMENT && estimate<=MAX_BYTES-4096,
      "Artwork on order "+orderId+" exceeds the transfer limit. Check the original attachment.");
    // Consume each body before opening another storage connection.
    const buf = await obj.arrayBuffer();
    f.hash = await hex(buf);
    if (pair.guided && pair.useCache) f.cached=true;
    else if (binary) {
      check(!attachment,"Only one large staff attachment can travel per page.");
      attachment={id:f.id,buf};
      f.binary=true;
    } else f.content=encode(buf);
    delete f.fileKey;
  }
  // If a selected row moved during the reads, do not issue a torn order.
  const again = pair.trial ? changes : pair.staged && changes[0].kind==="order"
    ? (await feedPage(db,after,changes.length)).filter((c,i)=>c.seq===changes[i].seq && c.ref===changes[i].ref && c.kind==="order")
    : await rows(db, "SELECT seq FROM exchange_feed WHERE seq>? AND seq<=? ORDER BY seq", after, through);
  check(again.length === changes.length, "Records changed during export. Try again.");
  data.history=pair.trial ? {start:pair.start,end:crypto.randomUUID(),seen:null,cursor:0,overlap:[]} : await outgoingHistory(db,pair,after,through);
  data.totals = totals(data);
  if(typeof env.pilotPhase==="function") env.pilotPhase(changes[0].kind,total);
  return { file: await seal(pair,data,attachment), summary: summary(data) };
}

function totals(d) {
  const t = { sales:0, tax:0, shipping:0, payments:0, refunds:0, disputes:0, fees:0, payouts:0 };
  for (const o of d.orders) if (!o.voidedAt) {
    const active=d.items.filter(i=>i.orderId===o.orderId && !i.cancelDate);
    const sum=k=>active.reduce((n,row)=>n+row[k],0);
    const amounts=orderAmounts({...o,itemsCents:sum("lineTotalCents"),itemsTaxCents:sum("taxCents"),
      shippingCents:o.shippingCostCents,rushCents:o.rushFeeCents,rushTaxCents:o.rushFeeTaxCents});
    t.sales += amounts.owedCents;
    t.shipping += amounts.shippingCents;
    t.tax += amounts.taxCents;
  }
  for (const p of d.payments) if (!p.voidedAt) {
    t[p.kind+"s"] += p.amountCents;
    t.fees += p.feeCents;
  }
  for (const p of d.payouts) if (!p.deletedAt) t.payouts += p.outgoing ? p.amountCents : -p.amountCents;
  return t;
}
function summary(d) {
  return { ...(d.guided==="practice"?{position:d.changes.at(-1).position}:{}), packageId:d.packageId, createdAt:d.createdAt, after:d.after, through:d.through, more:d.more,
    artworkOnly:d.changes[0].kind==="artwork", requests:d.requests.length, orders:d.orders.length, payments:d.payments.length, files:d.files.length, products:d.products.length,
    historicalPayments:d.payments.filter(p=>p.historical).length, shops:d.shops.length, totals:d.totals };
}

const linkSql = "INSERT INTO exchange_links(kind,remote,local,revision) VALUES(?,?,?,?)";
const placeholders = cols => fields(cols).map(()=>"?").join(",");
const assignments = cols => fields(cols).map(k=>k+"=?").join(",");
const same = (cols,a,b) => fields(cols).every(k=>a[k]===b[k]);

export async function receive(env, pair, body, actor, guided=null) {
  const db = env.DB, d = await open(pair,body.file,body.code);
  check((d.guided||null)===guided,"Use the approved migration workspace for this page.");
  check(body.op!=="sync" || body.expected===d.packageId,"Unexpected package.");
  if(d.planning) {
    check(body.op==="preview"&&!pair.peer,"This report is for preview only. Export the first migration file to begin.");
    const report={planning:true};
    await importMigration({db,m:d.migration,report,body,link:()=>{}});
    return {summary:report};
  }
  const report = summary(d);
  check(d.currency === "USD" && Number.isSafeInteger(d.through) && d.through>d.after &&
    d.changes.at(-1).seq === d.through && JSON.stringify(totals(d)) === JSON.stringify(d.totals) &&
    Object.values(d.totals).every(Number.isSafeInteger), "Invalid package totals or position.");
  if (d.through <= pair.cursor) {
    await verifyHistory(db,pair,d,body.op==="sync");
    return { duplicate:true, cursor:pair.cursor, summary:report };
  }
  check(d.after === pair.cursor, "Export again starting at desktop position " + pair.cursor + ". No records were applied.");
  await verifyHistory(db,pair,d);
  const statements = [recordHistory(db,d.through,d.history)], uploads = [], warnings = [];
  const add = (sql,...args) => statements.push(db.prepare(sql).bind(...args));
  const insert = (table,cols,r) => add(`INSERT INTO ${table}(${cols}) VALUES(${placeholders(cols)})`, ...values(cols,r));
  const link = (kind,remote,local) => add(linkSql,kind,String(remote),String(local),d.through);
  const mapped = async (kind,remote) => (await db.prepare("SELECT local FROM exchange_links WHERE kind=? AND remote=?").bind(kind,String(remote)).first())?.local;
  const tz = await termsZone_(db);
  // Check again inside the write transaction. A simultaneously closed period or
  // second importer fails a constraint, rolling back every row and the cursor.
  const closed = new Set((await rows(db,"SELECT month FROM closed_periods")).map(r=>r.month));
  const months = new Set();
  const active=pair.peer && !guided && !d.migration?.audit;
  const hold=active && await periodHold(db,pair.cursor);
  if(hold) {
    check(hold.approvedBy,"Review the closed period "+hold.month+" in Website connection before retrying.");
    report.periodReview=hold;
    add("DELETE FROM exchange_links WHERE kind='periodReview' AND remote='current' AND revision=?",pair.cursor);
  }
  let blocked;
  const period = (date,ref) => {
    const m = monthOf(date,tz);
    if(active && closed.has(m)) {
      if(!blocked || date<blocked.date) blocked={month:m,date,ref:ref||"Ledger entry",pending:d.changes.length,more:d.more};
      return;
    }
    check(/^\d{4}-\d{2}$/.test(m) && !closed.has(m), "Review the closed or invalid accounting period " + m + " before importing.");
    months.add(m);
  };
  add("UPDATE exchange_pair SET applying=CASE WHEN cursor=? AND workspace=? AND channel IS ? AND (peer IS NULL OR peer=?) THEN 1 ELSE -1 END WHERE id=1",
    d.after,pair.workspace,pair.channel,body.file.envelope[2]);
  if(d.migration) {
    report.phase=d.changes[0].kind;
    report.records=d.changes.length;
    const practice=guided==="practice",skipped=[];
    if(practice) {
      await deferPracticeOrders(d,mapped,skipped);
      if(body.automatic) practiceSource(d,add);
    }
    await importMigration({db,m:d.migration,add,insert,link,mapped,report,warnings,body,period,practice,skipped,guided});
    if(skipped.length) {
      // Record these in the same transaction as the receipt and cursor.
      const {page}=await db.prepare("SELECT COUNT(*)+1 page FROM exchange_links WHERE kind='guided' AND remote GLOB 'review-*'").first();
      link("guided","review-"+page,JSON.stringify({page,issues:skipped}));
    }
    if(d.migration.options) link("migration","options",JSON.stringify(d.migration.options));
  }
  const shops = new Map();
  for (const s of d.shops) {
    const prior = await mapped("shop",s.orgId);
    const id = prior || "web-" + (await hex(bytes(pair.workspace+"/"+s.orgId))).slice(0,14);
    shops.set(s.orgId,id);
    if (!prior) {
      insert("orgs",shop+",subdomain",{...s,orgId:id,subdomain:id});
      link("shop",s.orgId,id);
    } else add("UPDATE orgs SET name=?,updatedAt=? WHERE orgId=?",s.name,s.updatedAt,id);
  }
  const productCols=d.v4?product+",configurable":product;
  const mutable = fields(productCols).slice(2).join(",");
  for (const p of d.products) {
    const globalSource = p.globalSource ? shops.get(p.globalSource) : null;
    check(!p.globalSource || (globalSource && p.globalFamily), "Missing source shop for global product " + p.productId);
    add(`INSERT INTO products(${productCols}) VALUES(${placeholders(productCols)}) ON CONFLICT(orgId,productId) DO UPDATE SET ${fields(mutable).map(k=>k+"=excluded."+k).join(",")}`,
      ...values(productCols,{...p,orgId:shops.get(p.orgId),globalSource,globalFamily:p.globalFamily ?? null}));
  }
  const existing = new Map(), invoiceCorrections = new Set();
  report.newOrders = 0;
  report.newPayments = 0;
  report.newPayouts = 0;
  const historicalOrders = new Set(d.payments.filter(p=>p.historical).map(p=>p.orderId));
  // Pre-pairing terminal payments have no processor reference. A checkout alone has no ledger row.
  const cardReceipts = new Set(d.payments.filter(p => p.method === "card" && p.kind === "payment" &&
    p.amountCents > 0 && !p.voidedAt).map(p => p.orderId));
  const collections = new Set(), refreshCollections = new Set();
  for (const o of d.orders) {
    const local = shops.get(o.orgId);
    if (o.desktopCollection) {
      check((d.v4 && (o.net30 || o.payOnDelivery || o.net30HeldAt || o.paymentMethod==="Cash" || o.paymentMethod==="Net 30")) || historicalOrders.has(o.orderId) || ["Venmo","Zelle","Check","Pay later"].includes(o.paymentMethod), "Unexpected collection method on " + o.orderId);
      collections.add(o.orderId);
    }
    check(local && d.items.some(i=>i.orderId===o.orderId), "Missing shop or lines for " + o.orderId);
    const prior = await db.prepare("SELECT *, " + collectionColumn + " FROM orders WHERE orderId=?").bind(o.orderId).first();
    // Neither a returned desktop status nor an unconfirmed card checkout is a receipt.
    // Existing collection orders retain their desktop flags in the update path below.
    if (!d.migration && !historicalOrders.has(o.orderId) &&
        (o.desktopCollection || (o.paymentMethod === "Card" && !cardReceipts.has(o.orderId)))) {
      Object.assign(o,{paid:0,paidAt:null,paidForWork:0});
    }
    if (!prior) {
      period(o.placedAt,o.orderId);
      for (const date of [o.shippedAt,o.completedAt]) if (date) period(date,o.orderId);
      const customerId=d.migration && o.customerId && (o.net30||o.net30HeldAt) ? await mapped("customer",o.customerId) : null;
      check(customerId!==undefined,"The Net 30 customer for order "+o.orderId+" is missing. Review the customer and order before continuing.");
      insert("orders", order+","+initial+(d.v4 ? ","+termsFields+",customerId" : "")+",source",{...o,customerId,orgId:local,source:"web"});
      link("order",o.orderId,o.orderId);
      if (o.desktopCollection) link("collection",o.orderId,o.orderId);
      if (!d.migration && o.desktopCollection && historicalOrders.has(o.orderId) && !o.voidedAt) refreshCollections.add(o.orderId);
      report.newOrders++;
    } else {
      const conflict="Order conflict on " + o.orderId + ". Review the original sale.";
      check(await mapped("order",o.orderId) === o.orderId && prior.orgId===local,conflict);
      const cancelled=d.items.some(i=>i.orderId===o.orderId && i.cancelDate);
      // An invoice could change before both installations were updated.
      // Only accept reviewed corrections from a newly signed web export,
      // with identical customer, line identities and collection authority.
      const invoiced=!d.migration && !o.desktopCollection && !prior.desktopCollection &&
        Array.isArray(d.invoiced) && d.invoiced.includes(o.orderId);
      if(!same(fixedOrder,prior,{...o,orgId:local}) ||
          (!same(recalculated,o,prior) && !cancelled) ||
          (invoiced && prior.shippingMethod!==o.shippingMethod)) {
        const stable="orderId,customerName,contact,paymentMethod,placedAt,taxExempt,taxMode,rushFeeCents,subtotalCents";
        check(invoiced && same(stable,prior,o),conflict);
        check(body.op==="preview" || (body.op==="import" && body.reviewInvoice===d.packageId),
          "Invoice changed on "+o.orderId+". Pause sync and preview a fresh web package in Manual file exchange. Compare the invoice and confirm before resuming.");
        period(o.placedAt);
        for(const date of [prior.shippedAt,prior.completedAt]) if(date) period(date);
        invoiceCorrections.add(o.orderId);
        report.invoiceCorrections=[...invoiceCorrections];
        warnings.push("Review invoice "+o.orderId+" — "+(prior.shippingMethod||"no delivery method")+" → "+
          (o.shippingMethod||"no delivery method")+", total $"+(prior.totalCents/100).toFixed(2)+" → $"+(o.totalCents/100).toFixed(2)+
          (prior.shippingAddress!==o.shippingAddress?". Delivery address changed.":""));
        const cols="shippingCostCents,shippingAddress,shippingMethod,totalWeightOz,taxRateBps,rushFeeTaxCents,discountNote,"+recalculated;
        add("UPDATE orders SET "+assignments(cols)+" WHERE orderId=?",...values(cols,o),o.orderId);
      }
      if (!!o.desktopCollection !== !!prior.desktopCollection) {
        // Repair only a missing link on the same signed sale, never reassign an
        // existing ledger or let an older snapshot take collection back.
        check(o.desktopCollection && !prior.paid && !prior.paidAt && !prior.refundedAt &&
          !await db.prepare("SELECT 1 FROM order_payments WHERE orderId=? LIMIT 1").bind(o.orderId).first(),
          "Payment ownership conflict on " + o.orderId);
        link("collection",o.orderId,o.orderId);
        warnings.push("Restored desktop payment collection for " + o.orderId);
      }
      if (!invoiceCorrections.has(o.orderId) && !same(recalculated,o,prior)) {
        check(d.items.some(i=>i.orderId===o.orderId && i.cancelDate),"Order conflict on "+o.orderId+". Review the original sale.");
        period(o.placedAt,o.orderId);
        if (o.desktopCollection && !o.voidedAt) refreshCollections.add(o.orderId);
        const cols=recalculated+",largeOrderCents,discountNote";
        add("UPDATE orders SET "+assignments(cols)+" WHERE orderId=?",...values(cols,o),o.orderId);
      }
      if (prior.voidedAt!==o.voidedAt) {
        check(!prior.voidedAt && o.voidedAt,"Cannot undo a void on "+o.orderId);
        period(o.placedAt,o.orderId);
        period(o.voidedAt,o.orderId);
        warnings.push("Voided online — review work and inventory for "+o.orderId);
      }
      existing.set(o.orderId,o);
      // A web snapshot may predate a desktop payment or reversal. Never restore its receipt flags.
      const incoming = o.desktopCollection ? "voidedAt,voidReason" : facts;
      if (!same(incoming,o,prior)) add("UPDATE orders SET "+assignments(incoming)+" WHERE orderId=?",...values(incoming,o),o.orderId);
    }
  }
  if(d.migration) importProofs({m:d.migration,shops,insert,warnings});
  for (const i of d.items) {
    const row = {...i, orgId:shops.get(i.orgId)};
    if (existing.has(i.orderId)) {
      const prior = await db.prepare("SELECT * FROM order_items WHERE id=?").bind(await mapped("item",i.id) || -1).first();
      const correction=invoiceCorrections.has(i.orderId);
      check(prior && same(correction ? item.replace(",taxRateBps,taxCents","") : item,prior,row), "Line conflict on " + i.orderId + ". No import was made.");
      if(correction && !same("taxRateBps,taxCents",prior,row))
        add("UPDATE order_items SET taxRateBps=?,taxCents=? WHERE id=?",row.taxRateBps,row.taxCents,prior.id);
      if (prior.cancelDate!==i.cancelDate) {
        check(!prior.cancelDate && i.cancelDate, "Cannot undo a cancellation on "+i.orderId);
        period(existing.get(i.orderId).placedAt,i.orderId);
        period(i.cancelDate,i.orderId);
        if (collections.has(i.orderId) && !existing.get(i.orderId).voidedAt) refreshCollections.add(i.orderId);
        add("UPDATE order_items SET "+assignments(cancellation)+" WHERE id=?",...values(cancellation,i),prior.id);
        warnings.push("Line cancelled online — review work and inventory for "+i.orderId);
      }
    } else {
      insert("order_items",item+","+itemInitial+",cogsCents,cogsSource,manufacturedQty,blankOrderedAt,blankReceivedAt"+(d.migration ? ","+stockFields : ""),row);
      add("INSERT INTO exchange_links(kind,remote,local,revision) SELECT 'item',?,MAX(id),? FROM order_items",String(i.id),d.through);
    }
  }
  for (const f of d.files) {
    check(env.DESIGNS && /^[a-z0-9]{1,10}$/.test(f.fileExt) &&
      (report.artworkOnly ? d.changes.some(c=>c.kind==="artwork" && c.ref===String(f.id)) : d.items.some(i=>i.id===f.itemId)),
      "Missing or damaged artwork. Check the design storage and export again.");
    if (await mapped("file",f.id)) continue;
    let key;
    if (f.staged) {
      key=await mapped("artwork",f.id);
      const saved=key && (env.DESIGNS.head ? await env.DESIGNS.head(key) : await env.DESIGNS.get(key));
      check(saved,"Restore the earlier artwork transfer before importing this order.");
      add("DELETE FROM exchange_links WHERE kind='artwork' AND remote=?",String(f.id));
    } else {
      const cacheKey="guided-cache/"+f.hash;
      const cached=f.cached && guided==="transfer" && await env.DESIGNS.get(cacheKey);
      check(!f.cached || cached,"Refresh changed artwork.");
      const data=cached ? await cached.arrayBuffer() : f.binary ? f.content : decode(f.content);
      if (cached && await hex(data)!==f.hash) check(false,"Refresh changed artwork.");
      if (guided==="practice") uploads.push({key:cacheKey,data,name:f.fileName});
      check(await hex(data)===f.hash,"Damaged artwork. Export again.");
      key="order-files/hybrid/"+(await hex(bytes(f.id+"/"+f.hash))).slice(0,32)+"."+f.fileExt;
      uploads.push({key,data,name:f.fileName});
      if (report.artworkOnly) {
        link("artwork",f.id,key);
        continue;
      }
    }
    add(`INSERT INTO order_item_files(itemId,fileKey,${files}) VALUES((SELECT local FROM exchange_links WHERE kind='item' AND remote=?),?,${placeholders(files)})`,
      String(f.itemId),key,...values(files,f));
    link("file",f.id,String(f.id));
  }
  const needsStripe = d.payouts.length || d.payments.some(p=>p.method==="card");
  const stripe = needsStripe && await db.prepare("SELECT id FROM accounts WHERE type='stripe' AND active=1 ORDER BY id LIMIT 1").first();
  check(stripe || !needsStripe, "Activate a Stripe balance account before importing.");
  const accounts = historicalOrders.size ? await rows(db,"SELECT id,name,type FROM accounts WHERE active=1 ORDER BY id") : [];
  const defaults = new Map(), destinations = new Set(), verifyPayments = [];
  async function historyAccount(p) {
    let account;
    if (p.accountType) {
      const candidates = accounts.filter(a=>a.type===p.accountType);
      const assigned=d.v4 && await mapped("account",p.accountName);
      account = assigned ? candidates.find(a=>a.id===Number(assigned)) : candidates.find(a=>a.name.toLowerCase()===p.accountName.toLowerCase());
      if (!assigned && !account && candidates.length===1) {
        account = candidates[0];
        const warning = "Review account mapping from " + p.accountName + " to " + account.name + ".";
        if (!warnings.includes(warning)) warnings.push(warning);
      }
    } else {
      if (!defaults.has(p.method)) {
        const kind="methodAccount:"+p.method;
        const saved=await mapped(kind,p.method);
        const choices=accounts.filter(a=>a.type===methodType(p.method));
        const name=accountKey(p);
        const chosen=saved ?? (Object.hasOwn(body.accounts||{},name) ? body.accounts[name] : undefined);
        const selected=chosen==null && choices.length===1 ? choices[0] : choices.find(a=>a.id===Number(chosen));
        if(!saved && choices.length>1) {
          // Legacy and quick pairing have no manifest. Ask on the first page
          // that uses each method, then persist the choice with that receipt.
          const entries=d.payments.filter(x=>x.historical && x.method===p.method && !x.accountType && x.giftCardId==null);
          const amountCents=entries.reduce((sum,x)=>sum+(x.voidedAt?0:x.amountCents),0);
          const src={method:p.method,entries:entries.length,amountCents};
          (report.assignments??=[]).push({...src,name,label:methodLabel(src),choices,selected:selected?.id});
          if(!selected && body.op==="preview") {
            defaults.set(p.method,null);
            return null;
          }
        }
        if(!saved && selected) link(kind,p.method,selected.id);
        defaults.set(p.method,selected?.id);
      }
      if(defaults.get(p.method)===null && body.op==="preview") return null;
      account = accounts.find(a=>a.id===defaults.get(p.method));
      if (account) {
        const warning = "No source account for " + p.method + ". Review the receiving account " + account.name + ".";
        if (!warnings.includes(warning)) warnings.push(warning);
      }
    }
    check(account,"Order " + p.orderId + " needs an active desktop account for " +
      (p.accountName ? p.accountName + " (" + p.accountType + ")" : p.method) +
      ". Check active account names and types before retrying.");
    destinations.add(p.method + " → " + account.name);
    return account.id;
  }
  for (const p of d.payments) {
    check(Number.isSafeInteger(p.amountCents) && Number.isSafeInteger(p.feeCents) &&
      (p.historical ? manualMethods.has(p.method) : p.method==="card" && !collections.has(p.orderId)),
      "Unexpected online payment on order " + p.orderId + ". Review its payment history.");
    const id = await mapped("payment",p.id);
    if(p.giftCardId!=null) {
      check(d.v4 && p.historical && p.method==="other","Unexpected gift card payment.");
      p.giftCardId=await mapped("gift",p.giftCardId);
      check(p.giftCardId,"Missing gift card for order "+p.orderId);
      if(id && /^gcpay:/.test(p.externalRef)) {
        const parent=await mapped("payment",p.externalRef.split(":")[1]);
        check(parent,"Missing gift card refund parent.");
        p.externalRef=p.externalRef.replace(/^gcpay:\d+/,"gcpay:"+parent);
      }
    }
    const prior = id && await db.prepare("SELECT * FROM order_payments WHERE id=?").bind(id).first();
    // The historical snapshot is posted once. A later export must not undo
    // a desktop correction, void or reconciliation.
    if (prior && p.historical) {
      check(same("orderId,amountCents,method,externalRef,kind",prior,p), "Conflicting payment on "+p.orderId);
      continue;
    }
    verifyPayments.push(p);
    if (prior && same(payment,prior,p)) continue;
    period(p.receivedAt,p.orderId);
    if (prior) {
      period(prior.receivedAt,p.orderId);
      check(same("orderId,amountCents,method,externalRef,kind",prior,p), "Conflicting payment on "+p.orderId);
      // Late fees, corrected dates and failed refunds stay on the original processor row.
      const updates = "receivedAt,feeCents,voidedAt,voidReason,shippingCents,note,reference";
      add("UPDATE order_payments SET "+assignments(updates)+" WHERE id=?",...values(updates,p),id);
      warnings.push("Payment correction on " + p.orderId);
    } else {
      check(!id && (!p.externalRef || (p.giftCardId && /^gcpay:/.test(p.externalRef)) || !await db.prepare("SELECT 1 FROM order_payments WHERE externalRef=?").bind(p.externalRef).first()),
        "Payment already recorded outside this exchange on " + p.orderId);
      const accountId = p.giftCardId ? null : p.historical ? await historyAccount(p) : stripe.id;
      if(p.historical && !p.giftCardId) p.expectedAccount=accountId;
      const ref=p.giftCardId && /^gcpay:(\d+)(.*)$/.exec(p.externalRef);
      if(ref) {
        // Parent payment is inserted earlier in this same atomic batch.
        const cols=payment.replace(",externalRef","")+",accountId,giftCardId";
        add(`INSERT INTO order_payments(${cols},externalRef) VALUES(${placeholders(cols)},
          'gcpay:'||(SELECT local FROM exchange_links WHERE kind='payment' AND remote=?)||?)`,
          ...values(cols,{...p,accountId}),ref[1],ref[2]);
      } else insert("order_payments", payment+",accountId,giftCardId",{ ...p,accountId,giftCardId:p.giftCardId??null });
      add("INSERT INTO exchange_links(kind,remote,local,revision) SELECT 'payment',?,MAX(id),? FROM order_payments",String(p.id),d.through);
      report.newPayments++;
    }
    // Stripe may later refund the original sale of a migrated gift card.
    // Use the remaining desktop liability, which can differ from the web.
    if(d.v4 && !d.migration && p.method==="card" && p.kind!=="payment") {
      const card=await soldGiftCard_(db,p.orderId);
      if(card && !prior && !p.voidedAt) statements.push(...giftCardTakeBackStmts_(db,card,p.orderId,p.kind));
      if(card && prior && !prior.voidedAt && p.voidedAt) {
        add(`INSERT INTO gift_card_ledger(cardId,kind,deltaCents,orderId,paymentId,note,at,by)
          SELECT g.id,'adjust',-SUM(l.deltaCents),?,?,'Refund voided',?,''
          FROM gift_cards g JOIN gift_card_ledger l ON l.cardId=g.id
          WHERE g.id=? AND g.status='active' AND l.paymentId=? AND l.kind='adjust'
          GROUP BY g.id HAVING SUM(l.deltaCents)<0`,p.orderId,id,now(),card.id,id);
        add("UPDATE gift_cards SET balanceCents=balanceCents+(SELECT deltaCents FROM gift_card_ledger WHERE id=last_insert_rowid()) WHERE id=? AND changes()>0",card.id);
      }
    }
    if (p.kind!=="payment") warnings.push("Review " + p.kind + " on " + p.orderId + " before continuing production.");
  }
  for (const t of d.payouts) {
    const linked=await mapped("payout",t.externalRef);
    const prior=await db.prepare("SELECT * FROM account_transfers WHERE externalRef=?").bind(t.externalRef).first();
    check(!!linked===!!prior,"Review the existing transfer for "+t.externalRef);
    if (prior) {
      check(same("amountCents,transferDate",prior,t) && (prior.fromAccountId===stripe.id)===!!t.outgoing &&
        (!prior.deletedAt || t.deletedAt), "Conflicting payout "+t.externalRef);
      if (!t.deletedAt || prior.deletedAt) continue;
      period(t.transferDate,t.externalRef);
      const protectedSql=`SELECT 1 FROM statement_matches WHERE src IN ('transfer_in','transfer_out') AND srcId=?
        UNION ALL SELECT 1 FROM reconciliations WHERE accountId IN (?,?) AND month=?`;
      const args=[prior.id,prior.fromAccountId,prior.toAccountId,t.transferDate.slice(0,7)];
      check(!await db.prepare(protectedSql).bind(...args).first(),"Review reconciled payout "+t.externalRef+" before importing its failure.");
      add(`UPDATE exchange_pair SET applying=CASE WHEN EXISTS(${protectedSql}) THEN -1 ELSE 1 END WHERE id=1`,...args);
      add("UPDATE account_transfers SET deletedAt=?,updatedAt=? WHERE id=?",t.deletedAt,now(),prior.id);
      warnings.push("Failed payout removed — "+t.externalRef);
      continue;
    }
    if (t.deletedAt) continue;
    period(t.transferDate,t.externalRef);
    const bank = (await getMoneyDefaults(db)).payoutAccountId;
    check(bank!==stripe.id && !!await db.prepare("SELECT 1 FROM accounts WHERE id=? AND active=1").bind(bank).first(), "Choose an active payout account.");
    add("INSERT INTO account_transfers(transferDate,fromAccountId,toAccountId,amountCents,note,externalRef,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)",
      t.transferDate,t.outgoing?stripe.id:bank,t.outgoing?bank:stripe.id,t.amountCents,"Stripe payout",t.externalRef,now(),now());
    link("payout",t.externalRef,t.externalRef);
    report.newPayouts++;
  }
  for (const r of d.requests) {
    // A later payment can move the order to the next page. Keep its request visible.
    insert("exchange_requests","requestId,orderId,message,createdAt",r);
    warnings.push("Review request for " + r.orderId + " — " + r.message);
  }
  if(d.v4 && !d.migration) {
    const options=JSON.parse(await mapped("migration","options") || "{}");
    if(options.stock && d.items.length) {
      const lines=d.items.filter(i=>!i.cancelDate).map(i=>{
        const prod=d.products.find(p=>p.orgId===i.orgId && p.productId===i.productId);
        return {...i,orgId:shops.get(i.orgId),known:prod?.productId,pricingMode:prod?.pricingMode,
          configurable:prod?.configurable,fromStock:0,files:d.files.some(f=>f.itemId===i.id)};
      });
      statements.push(...await reserveHybridStock(db,lines));
    }
    for(const r of d.giftRequests || []) {
      check(options.gifts && collections.has(r.orderId),"Unexpected gift card request.");
      if(await mapped("giftRequest",r.orderId)) continue;
      link("giftRequest",r.orderId,r.sealed);
      insert("exchange_requests","requestId,orderId,message,createdAt",{requestId:"gift/"+r.orderId,
        orderId:r.orderId,message:"Review gift card request before collecting payment. Confirm the remaining balance with the customer.",createdAt:now()});
      warnings.push("Gift card review needed on "+r.orderId);
    }
  }
  if(blocked) {
    if(body.op==="sync" || body.confirm===d.packageId) await notePeriod(db,pair,blocked);
    check(false,"Sync stopped at "+blocked.ref+" in closed period "+blocked.month+". "+
      blocked.pending+" changes on this page are waiting. Review Website connection. No records were imported.");
  }
  if(active) add(`UPDATE exchange_pair SET applying=-1 WHERE EXISTS(
    SELECT 1 FROM exchange_links WHERE kind='periodReview' AND remote='current' AND revision=?)`,pair.cursor);
  report.accountMappings = [...destinations];
  report.warnings = warnings;
  if (body.op==="preview") return { summary:report };
  check(guided || body.op==="sync" || body.confirm === d.packageId, "Preview this package before importing.");
  // Deterministic object names make retries safe. No database row references a
  // missing upload, even if the process stops between file and database writes.
  for (const f of uploads) await env.DESIGNS.put(f.key,f.data,{customMetadata:{name:f.name}});
  // Verify actual ledger postings before committing the receipt.
  add(`UPDATE exchange_pair SET applying=CASE WHEN EXISTS(
    SELECT 1 FROM json_each(?) j LEFT JOIN exchange_links l ON l.kind='payment' AND l.remote=CAST(json_extract(j.value,'$.id') AS TEXT)
    LEFT JOIN order_payments p ON p.id=l.local WHERE p.id IS NULL OR p.orderId<>json_extract(j.value,'$.orderId')
    OR p.amountCents<>json_extract(j.value,'$.amountCents') OR p.feeCents<>json_extract(j.value,'$.feeCents')
    OR (json_extract(j.value,'$.expectedAccount') IS NOT NULL AND p.accountId IS NOT json_extract(j.value,'$.expectedAccount'))
    OR p.voidedAt IS NOT json_extract(j.value,'$.voidedAt')) THEN -1 ELSE 1 END WHERE id=1`,JSON.stringify(verifyPayments));
  add("INSERT INTO exchange_receipts(packageId,throughSeq,importedAt,actor,summary) VALUES(?,?,?,?,?)",d.packageId,d.through,now(),actor,JSON.stringify(report));
  add(`UPDATE exchange_pair SET applying=0, peer=?, channel=?, cursor=CASE WHEN EXISTS(SELECT 1 FROM closed_periods WHERE month IN (${links})) THEN -1 ELSE ? END WHERE id=1`,
    body.file.envelope[2],d.channel,JSON.stringify([...months]),d.through);
  // All line changes are visible here. Clear applying first so the status
  // trigger queues the new balance state, still in the same atomic batch.
  for (const id of refreshCollections) statements.push(await paidRefreshStmt_(db,id));
  await db.batch(statements);
  return { summary:report, cursor:d.through };
}

export async function exchange(env,body,actor) {
  const db = env.DB, desktop = isDesktopEdition(env);
  let pair = await pairOf(db);
  if(body.op==="assess") {
    if(!desktop) await checkCapacity(db,env);
    return assessment(db);
  }
  if(!pair && !desktop && body.op==="plan") return setupPair(db,false,body,null,env);
  if(!pair && !desktop && body.op==="inspectFiles") {
    const after=Number(body.after || 0);
    check(Number.isSafeInteger(after)&&after>=0,"Invalid attachment position.");
    const files=await rows(db,`SELECT f.id,f.fileKey,i.orderId FROM order_item_files f JOIN order_items i ON f.itemId=i.id
      JOIN orders o ON o.orderId=i.orderId WHERE o.isTest=0 AND f.id>? ORDER BY f.id LIMIT 26`,after);
    const issues=[];
    for(const f of files.slice(0,25)) {
      const obj=f.fileKey.startsWith("order-files/") && await env.DESIGNS?.head?.(f.fileKey);
      if(!obj||obj.size>MAX_ATTACHMENT) issues.push(f.orderId);
    }
    return {issues,more:files.length>25,after:files[24]?.id};
  }
  if (!pair && (body.op==="pair" || (!desktop && body.op==="stage"))) {
    await setupPair(db,desktop,body,null,env);
    pair = await pairOf(db);
  }
  const side = desktop ? "desktop":"web";
  check(!pair || pair.side===side,"This pairing belongs to another edition.");
  if (body.op==="status" || body.op==="pair" || body.op==="stage") {
    const deferred=desktop ? [] : (await rows(db,`SELECT local FROM exchange_links l
      WHERE kind='deferredStripe' AND NOT EXISTS(SELECT 1 FROM stripe_events WHERE eventId=l.remote)
      ORDER BY revision LIMIT 50`)).map(r=>JSON.parse(r.local));
    if (!pair) return { side, paired:false, ...(deferred.length?{deferred}:{}) };
    const migration=desktop && await db.prepare("SELECT COUNT(*) n,MAX(remote='verified') complete FROM exchange_links WHERE kind='migration'").first();
    const request = desktop ? { migration:4, version:VERSION,workspace:pair.workspace,publicKey:pair.publicKey } : undefined;
    const receipts = desktop ? await rows(db,"SELECT * FROM exchange_receipts ORDER BY throughSeq DESC LIMIT 10") : [];
    const requests=desktop ? await rows(db,"SELECT * FROM exchange_requests WHERE reviewedAt IS NULL ORDER BY createdAt LIMIT 50") : [];
    const {acknowledged,remoteUrl,minutes,lastSync,revoked}=pair;
    const pendingContacts=desktop && (await db.prepare("SELECT COUNT(*) n FROM exchange_links WHERE kind='customerFollowUp' AND json_extract(local,'$.disposition')='open'").first()).n;
    return { side, paired:true, deferred, pendingContacts, health:await hybridHealth(db,pair), guided:!!pair.guided, expectedReopen:pair.expectedReopen, historyWarning:pair.historyWarning, stockRecovery:pair.stockRecovery, migrating:!!migration?.n&&!migration.complete,verified:!!migration?.complete, staged:!!pair.staged, exported:!!pair.exported, acknowledged,remoteUrl,minutes,lastSync,revoked,requests,request, code:await fingerprint(pair.publicKey), pinned:!!pair.peer, cursor:pair.cursor, receipts };
  }
  check(pair,"Pair these installations first.");
  if(desktop && body.op==="reviewPeriod") return reviewPeriod(db,pair,body,actor);
  if(desktop && ["followUps","updateFollowUp"].includes(body.op)) return followUps(db,body,actor);
  if (desktop && body.op==="resumeAfterRestore") {
    check(body.confirm===true,"Review this restored workspace first.");
    await clearRestoreReview(db,body.restoredAt);
    return {};
  }
  if(pair.staged) {
    check(!pair.guided,"Use the approved desktop to resume or cancel this transfer.");
    if(body.op==="cancelStage" && body.confirm===true) {
      check(!pair.exported,"Files have already been issued. Resume migration or restore both backups together.");
      await db.batch([
        db.prepare("UPDATE exchange_stage SET exported=CASE WHEN exported=0 THEN 0 ELSE NULL END WHERE id=1"),
        db.prepare("DELETE FROM exchange_feed WHERE EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)"),
        db.prepare("DELETE FROM exchange_links WHERE EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)"),
        db.prepare("DELETE FROM exchange_stage WHERE id=1"),
        db.prepare("UPDATE global_settings SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='catalogVersion'")
      ]);
      return {cancelled:true};
    }
    check(["export","accept"].includes(body.op),"Finish the migration before using hybrid operations.");
  }
  if(desktop && body.op==="applyGift") {
    check(!pair.revoked && body.confirm===true,"Confirm the gift card request.");
    const req=await db.prepare(`SELECT r.orderId,l.local FROM exchange_requests r JOIN exchange_links l
      ON l.kind='giftRequest' AND l.remote=r.orderId JOIN orders o ON o.orderId=r.orderId
      JOIN exchange_links c ON c.kind='collection' AND c.local=o.orderId
      WHERE r.requestId=? AND r.requestId='gift/'||r.orderId AND r.reviewedAt IS NULL
      AND o.paymentMethod='Pay later' AND o.voidedAt IS NULL`).bind(body.id).first();
    check(req,"Check that this request is still open.");
    const {orderId}=req;
    const {code}=await channel(pair,"gift/"+orderId,JSON.parse(req.local),true);
    check(!await isMonthClosed(db,await orderMonth(db,orderId)) &&
      !await isMonthClosed(db,monthOf(now(),await termsZone_(db))),"Review the closed accounting period.");
    const result=await redeemGiftCard(db,{orderId,code,by:actor,amountCents:100000000,
      requestKey:"exchange/"+await hex(bytes(pair.workspace+"/"+orderId))});
    check(result.ok,result.reason || "Cannot redeem this card. Check the balance and contact the customer.");
    await db.prepare("UPDATE exchange_requests SET reviewedAt=? WHERE requestId=?").bind(now(),body.id).run();
    return {takenCents:result.takenCents};
  }
  if (desktop && body.op==="review") {
    await db.prepare("UPDATE exchange_requests SET reviewedAt=? WHERE requestId=?").bind(now(),body.id).run();
    return {};
  }
  if (!desktop && body.op==="request") {
    const id=crypto.randomUUID();
    check(typeof body.message==="string" && body.message.trim() && body.message.length<=500 &&
      await db.prepare("SELECT 1 FROM orders WHERE orderId=? AND isTest=0").bind(body.orderId).first(),"Enter an online order ID and a request up to 500 characters.");
    await db.batch([db.prepare("INSERT INTO exchange_requests(requestId,orderId,message,createdAt) VALUES(?,?,?,?)").bind(id,body.orderId,body.message.trim(),now()),
      db.prepare("INSERT INTO exchange_feed(kind,ref) VALUES('request',?)").bind(id)]);
    return {};
  }
  if (!desktop && body.op==="revoke" && body.confirm===true) {
    await db.prepare("UPDATE exchange_pair SET revoked=1 WHERE id=1").run();
    return {};
  }
  check(!pair.revoked,"Device revoked. Do not send more files to this desktop.");
  if (desktop && body.op==="connect") {
    check(pair.peer && [0,5,15,30,60].includes(body.minutes),"Finish the first manual import and choose a supported interval.");
    const url=body.minutes ? new URL(body.url) : null;
    check(!url || (url.protocol==="https:" && !url.username && !url.password && url.pathname==="/" && !url.search && !url.hash),
      "Use the HTTPS address of the web admin home page.");
    await db.prepare("UPDATE exchange_pair SET remoteUrl=COALESCE(?,remoteUrl),minutes=? WHERE id=1").bind(url?.origin || null,body.minutes).run();
    return {};
  }
  if(desktop && body.op==="compare") {
    check(pair.remoteUrl && pair.peer && !pair.revoked,"Configure a connection to compare these copies.");
    const position=body.position || {};
    const file=await channel(pair,"compare",{position,sent:Date.now()});
    const response=await fetch(pair.remoteUrl+"/api/orders",{method:"POST",redirect:"manual",
      signal:AbortSignal.timeout(60000),headers:{"content-type":"application/json",origin:pair.remoteUrl},
      body:JSON.stringify({action:"hybridExchange",op:"pull",compare:true,file})});
    check(response.ok,"Check the approved address and both versions before comparing.");
    const reply=await channel(pair,"comparison",(await response.json()).proof,true);
    check(reply.nonce===file.iv,"Unexpected comparison response.");
    return comparePage(db,reply.rows,position);
  }
  if(desktop && ["sync","recoverStock"].includes(body.op)) {
    check(!await db.prepare("SELECT 1 FROM exchange_links WHERE kind='hybridHealth' AND remote='restore'").first(),
      "Complete the restore review before syncing.");
  }
  if (desktop && body.op==="recoverStock") {
    check(body.confirm===true && pair.stockRecovery>0 && body.revision===pair.stockRecovery,
      "Confirm the inventory after checking the latest sync warning.");
    return sync(env,pair,actor,pair.stockRecovery);
  }
  if (desktop && body.op==="sync") return sync(env,pair,actor);
  if (desktop && body.op==="return") {
    const back=await returning(db,pair,body.after);
    return {file:await channel(pair,"return",back),through:back.through,more:back.more,count:back.updates.length};
  }
  if (!desktop && body.op==="accept") return acceptReturn(db,pair,await channel(pair,"return",body.file,true));
  if (!desktop && body.op==="export") {
    if(!pair.staged) {
      const cut=await db.prepare("SELECT revision FROM exchange_links WHERE kind='migration' AND remote='web'").first();
      check(!cut||body.after>=cut.revision,"Use the last reconciled desktop position. A completed migration cannot be replayed on another workspace.");
    }
    const result=await makePackage(env,pair,body);
    if(pair.staged) check(await db.prepare("UPDATE exchange_stage SET exported=1 WHERE id=1 AND json_extract(material,'$.channel')=? RETURNING id").bind(pair.channel).first(),
      "Migration changed. Refresh the page.");
    return result;
  }
  check(desktop && ["preview","import"].includes(body.op), "That operation belongs to the other installation.");
  return receive(env,pair,body,actor);
}

// The first signed import provisions a random channel key inside the sealed package.
// Bind each message to its purpose and workspace, including manual vs network use.
async function channel(pair, purpose, value, decrypt=false) {
  check(pair.channel && !pair.revoked, "This device is disconnected. Check the pairing on the web.");
  if (decrypt && !purpose.startsWith("gift/"))
    requireHistory(value?.version===VERSION,"Update both installations for restore protection and retry with a fresh file.");
  const key = await crypto.subtle.importKey("raw",decode(pair.channel),"AES-GCM",false,["encrypt","decrypt"]);
  const iv = decrypt ? decode(value.iv) : crypto.getRandomValues(new Uint8Array(12));
  const version=purpose.startsWith("gift/") ? 1 : VERSION;
  const alg = {name:"AES-GCM",iv,additionalData:bytes(JSON.stringify([version,pair.workspace,purpose]))};
  if (decrypt) return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(alg,key,decode(value.data))));
  return {version,iv:encode(iv),data:encode(await crypto.subtle.encrypt(alg,key,bytes(JSON.stringify(value))))};
}

// A checkout submits an instruction, never a web-side debit. Never expose
// the code, validity or balance in a public response or a receipt.
export async function sealGiftRequest(db,orderId,code) {
  const pair=await pairOf(db);
  if(pair?.side!=="web" || pair.revoked || pair.staged ||
    !await db.prepare("SELECT 1 FROM exchange_links WHERE kind='migration' AND remote='web' AND json_extract(local,'$.gifts')=1").first()) return null;
  // The insert checks this public key in the same transaction as the order.
  return JSON.stringify({...await channel(pair,"gift/"+orderId,{code}),recipient:pair.peer});
}

async function availability(db) {
  const mark=await db.prepare(`SELECT revision FROM exchange_links WHERE kind='migration'
    AND remote='options' AND json_extract(local,'$.stock')=1`).first();
  if(!mark) return;
  const held=await getFinishedSetAside(db);
  const levels=await rows(db,`SELECT x.remote AS shop,r.orgId,r.productId,r.size,r.variant,r.quantity
    FROM ready_to_ship r JOIN exchange_links x ON x.kind='shop' AND x.local=r.orgId WHERE r.quantity>0`);
  const snapshot=levels.map(r=>[r.shop,r.productId,r.size,r.variant,
    Math.max(0,r.quantity-(held[JSON.stringify([r.orgId,r.productId,r.size,r.variant])]?.n||0))]);
  const digest=await hex(bytes(JSON.stringify(snapshot)));
  // A retry resends the same revision. The web skips unchanged snapshots
  // without spending its daily write allowance on the entire stock list.
  const row=await db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision) VALUES('snapshot','stock',?,1)
    ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=revision+(local<>excluded.local) RETURNING revision`).bind(digest).first();
  return {revision:row.revision,digest,levels:snapshot};
}

const statusFields = "manufacturedAt,readyForPickupAt,shippedAt,deliveredAt,completedAt,trackingNumber";
async function returning(db,pair,after) {
  check(Number.isSafeInteger(after) && after>=0, "Enter the return position shown on the web.");
  const updates = await rows(db,`SELECT f.seq,o.orderId,${statusFields},CASE WHEN c.local IS NOT NULL THEN o.paid END AS collected,
    CASE WHEN c.local IS NOT NULL THEN o.paidAt END AS collectedAt,
    CASE WHEN c.local IS NOT NULL THEN o.paidForWork END AS workCovered,
    CASE WHEN c.local IS NOT NULL AND o.paymentMethod='Net 30' AND o.net30HeldAt IS NULL
      THEN json_object('net30',o.net30,'poNumber',o.poNumber,'poTypedAt',o.poTypedAt,
        'poAcceptedAt',o.poAcceptedAt,'termsDays',o.termsDays,'invoicedAt',o.invoicedAt) END AS termsDecision
    FROM exchange_feed f JOIN orders o ON o.orderId=f.ref
    LEFT JOIN exchange_links c ON c.kind='collection' AND c.local=o.orderId
    WHERE f.kind='status' AND f.seq>? ORDER BY f.seq LIMIT 26`,after);
  const more=updates.length>25;
  if (more) updates.pop();
  const migrating=await db.prepare("SELECT 1 FROM exchange_links WHERE kind='migration' AND remote='started'").first();
  const verified=await db.prepare("SELECT local FROM exchange_links WHERE kind='migration' AND remote='verified'").first();
  const pending=migrating&&!verified;
  const through=pending ? after : updates.at(-1)?.seq ?? after;
  const history=await outgoingHistory(db,pair,after,through);
  if(pending) return {after,through,history,updates:[],receipt:pair.cursor,sent:Date.now(),more:false};
  return {after,through,history,updates,more,receipt:pair.cursor,sent:Date.now(),
    verified:verified?.local,stock:verified ? await availability(db) : undefined};
}

async function acceptReturn(db,pair,data,connected=false) {
  const {after,through,updates,receipt} = data;
  check([after,through,receipt].every(n=>Number.isSafeInteger(n)&&n>=0) && through>=after &&
    updates.length<=25 && (updates.at(-1)?.seq ?? after)===through, "Invalid receipt.");
  if(pair.staged) {
    await verifyHistory(db,pair,data,connected);
    const end=await db.prepare("SELECT seq FROM exchange_feed WHERE kind='finish'").first();
    if(receipt!==end?.seq || !data.verified) {
      // Incremental transfer acknowledgements are safe to resume. They
      // cannot activate the web or consume any queued status changes.
      check(receipt<end?.seq,"A verified desktop receipt is required.");
      await db.prepare("UPDATE exchange_stage SET material=json_set(material,'$.acknowledged',MAX(json_extract(material,'$.acknowledged'),?)) WHERE id=1 AND json_extract(material,'$.channel')=?").bind(receipt,pair.channel).run();
      return {cursor:0,pending:true};
    }
    check(data.verified===JSON.stringify(await reconcile(db)),"Desktop and web totals differ. Keep both backups and review the migration.");
  }
  const stock=data.stock;
  const publication=!pair.staged && stock && await db.prepare(
    "SELECT revision,local FROM exchange_links WHERE kind='publication' AND remote='stock'").first();
  const publish=stock && Number.isSafeInteger(stock.revision) && (pair.staged ? pair.stock :
    publication && publication.revision<stock.revision);
  // A repeated status page can still carry a new stock publication.
  if (!pair.staged) await verifyHistory(db,pair,data,connected,!!publish);
  // Only offer a full stock replacement after both record histories agree.
  // A signed recovery is bound to the exact web revision the admin reviewed.
  if (data.recoverStock) {
    requireHistory(connected && publication && publication.revision===data.recoverStock &&
      stock.revision===publication.revision+1 && publish,
      "Web stock changed. Choose Sync now and check inventory again.");
    requireHistory(!await db.prepare("SELECT 1 FROM exchange_feed WHERE seq>? LIMIT 1").bind(receipt).first(),
      "Import the remaining web pages from the last desktop position, then choose Sync now before confirming inventory.");
  }
  if (publication && ((connected && stock.revision<publication.revision) ||
      (stock.revision===publication.revision && publication.local!=="stock" && stock.digest!==publication.local))) {
    throw Object.assign(new Error("Sync stopped. Desktop stock history differs from the web copy. Check for a backup restore and compare inventory."),
      {exchange:true,history:true,stockRecovery:publication.revision});
  }
  if (!publish && through<=pair.cursor && receipt<=pair.acknowledged) {
    if (connected && !pair.staged && (!pair.lastSync || Date.parse(pair.lastSync)<Date.now()-3600000))
      await db.prepare("UPDATE exchange_pair SET lastSync=? WHERE id=1 AND (lastSync IS NULL OR lastSync<?)").bind(now(),new Date(Date.now()-3600000).toISOString()).run();
    return {duplicate:true,cursor:pair.cursor};
  }

  const statements=[];
  if(pair.staged) {
    if(pair.guided) statements.push(grantGuard(db,pair.guided));
    statements.push(
      db.prepare("INSERT INTO exchange_pair(id,side,workspace,privateMaterial,publicMaterial,peer,channel) VALUES(1,'web',?,?,?,?,?)")
        .bind(pair.workspace,pair.privateKey,pair.publicKey,pair.peer,pair.channel),
      db.prepare("UPDATE exchange_pair SET cursor=CASE WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE json_extract(material,'$.channel')=?) THEN 0 ELSE -1 END").bind(pair.channel),
      db.prepare("DELETE FROM exchange_feed WHERE kind='orderPack'"),
      db.prepare("DELETE FROM exchange_stage"),
      db.prepare("DELETE FROM exchange_links WHERE kind IN ('guidedApproval','guidedNonce','guided')"),
      db.prepare(linkSql).bind("migration","web",JSON.stringify({stock:pair.stock,gifts:pair.gifts}),receipt),
      db.prepare("UPDATE ready_to_ship SET quantity=0 WHERE quantity<>0"),
      db.prepare("UPDATE global_settings SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='catalogVersion'")
    );
  }
  statements.push(db.prepare("UPDATE exchange_pair SET applying=CASE WHEN cursor=? AND revoked=0 AND channel=? THEN 1 ELSE -1 END WHERE id=1").bind(pair.cursor,pair.channel));
  if(through>pair.cursor) statements.push(recordHistory(db,through,data.history));
  if(pair.staged && pair.stock) statements.push(db.prepare(linkSql).bind("publication","stock","stock",0));
  if(data.recoverStock) {
    // Recheck inside the same transaction so concurrent sales or publications
    // invalidate the confirmation before any quantities can be replaced.
    statements.push(db.prepare(`UPDATE exchange_pair SET applying=-1 WHERE id=1 AND
      (EXISTS(SELECT 1 FROM exchange_feed WHERE seq>?) OR NOT EXISTS(
        SELECT 1 FROM exchange_links WHERE kind='publication' AND remote='stock' AND revision=?))`)
      .bind(receipt,data.recoverStock));
  }
  if(publish) {
    // Ignore out-of-order stock snapshots even when status paging overlaps.
    statements.push(
      db.prepare("DELETE FROM exchange_availability WHERE EXISTS(SELECT 1 FROM exchange_links WHERE kind='publication' AND remote='stock' AND revision<?)").bind(stock.revision),
      db.prepare(`INSERT INTO exchange_availability(orgId,productId,size,variant,quantity)
        SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]')
        FROM json_each(?) WHERE EXISTS(SELECT 1 FROM exchange_links WHERE kind='publication' AND remote='stock' AND revision<?)`)
        .bind(JSON.stringify(stock.levels),stock.revision),
      db.prepare("UPDATE exchange_links SET revision=?,local=? WHERE kind='publication' AND remote='stock' AND revision<?")
        .bind(stock.revision,stock.digest,stock.revision));
  }
  // Never call fulfillment actions here. Those also consume stock and send mail.
  if (through>pair.cursor) for (const u of updates) {
    if (u.seq<=pair.cursor) continue;
    check(await db.prepare("SELECT 1 FROM orders WHERE orderId=? AND isTest=0").bind(u.orderId).first(),
      "Unknown online order. Check the backup and pairing.");
    statements.push(db.prepare("UPDATE orders SET "+assignments(statusFields)+" WHERE orderId=?")
      .bind(...values(statusFields,u),u.orderId));
    // Only desktop can resolve a checkout hold. Older receipts omit this field.
    if (u.termsDecision && (u.collected===0 || u.collected===1)) {
      const decision=JSON.parse(u.termsDecision);
      const cols="net30,poNumber,poTypedAt,poAcceptedAt,termsDays,invoicedAt";
      statements.push(db.prepare(`UPDATE orders SET ${assignments(cols)},net30HeldAt=NULL,
        net30ConfirmHash='',net30ConfirmSentAt=NULL WHERE orderId=? AND paymentMethod='Net 30'
        AND voidedAt IS NULL AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=orders.orderId)`)
        .bind(...values(cols,decision),u.orderId));
    }
    // Never create a web payment or overwrite Stripe state.
    if (u.collected===0 || u.collected===1) statements.push(db.prepare(`UPDATE orders SET paid=?,paidAt=?,paidForWork=?
      WHERE orderId=? AND voidedAt IS NULL AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=orders.orderId)`)
      .bind(u.collected,u.collected ? u.collectedAt || null : null,u.workCovered===1 ? 1 : 0,u.orderId));
  }
  statements.push(db.prepare("UPDATE exchange_pair SET applying=0,cursor=MAX(cursor,?),acknowledged=MAX(acknowledged,?),lastSync=CASE WHEN lastSync IS NULL OR lastSync<? THEN ? ELSE lastSync END WHERE id=1")
    .bind(through,receipt,new Date(Date.now()-3600000).toISOString(),now()));
  await db.batch(statements);
  return {cursor:Math.max(pair.cursor,through),duplicate:through<=pair.cursor && receipt<=pair.acknowledged};
}

// No admin cookie on this route. Only a fresh, authenticated desktop request
// can fetch a sealed page or submit the narrow return projection.
export async function transport(env,file,compare=false) {
  const pair=await pairOf(env.DB);
  check(pair?.side==="web" && !isDesktopEdition(env),"Connect to the paired web installation.");
  if(compare) {
    check(!pair.staged,"Use the migration comparison before activation.");
    const data=await channel(pair,"compare",file,true);
    check(Math.abs(Date.now()-data.sent)<300000,"Check both clocks.");
    const rows=await comparisonPage(env.DB,false,data.position);
    check(await env.DB.prepare("SELECT 1 FROM exchange_pair WHERE channel=? AND revoked=0").bind(pair.channel).first(),"Device disconnected.");
    return {proof:await channel(pair,"comparison",{nonce:file.iv,rows})};
  }
  const data=await channel(pair,"pull",file,true);
  if(pair.guided) check(data.activate===pair.guided && pair.webVersion===WEB_VERSION && data.verified &&
    await env.DB.prepare("SELECT 1 WHERE "+liveGrant).bind(pair.guided,Date.now()).first(),
    "Check the web version and approval before activation.");
  const reply = payload => channel(pair,"reply",{...payload,nonce:file.iv,historyChecked:true});
  check(Math.abs(Date.now()-data.sent)<300000,"Check the clocks on both installations.");
  let applied;
  try {
    applied=await acceptReturn(env.DB,pair,data,true);
  } catch(e) {
    if(!e.exchange) throw e;
    return {proof:await reply({error:e.message,history:!!e.history,stockRecovery:e.stockRecovery})};
  }
  if(pair.staged && !applied.pending && typeof env.pilotPhase==="function") env.pilotPhase("activated",0);
  if(pair.staged && !applied.pending) return {proof:await reply({cursor:applied.cursor,id:""})};
  const next=await env.DB.prepare("SELECT 1 FROM exchange_feed WHERE seq>? LIMIT 1").bind(data.receipt).first();
  let page={};
  if (next) try {
    page=await makePackage(env,pair,{after:data.receipt,size:25});
    if(pair.staged) check(await dbMarkExport(env.DB,pair),"Migration cancelled before transfer.");
  } catch (e) {
    // Only the authenticated device can see order-specific export errors.
    const error=e.exchange ? e.message : "The web export failed. Check web storage and try again.";
    return {proof:await reply({cursor:applied.cursor,error})};
  }
  if(!pair.staged) check(await env.DB.prepare("SELECT 1 FROM exchange_pair WHERE channel=? AND revoked=0").bind(pair.channel).first(),"Device disconnected.");
  return {file:page.file,proof:await reply({cursor:applied.cursor,id:page.summary?.packageId || ""})};
}

export async function dbMarkExport(db,pair) {
  const args=[now(),pair.channel];
  if(pair.guided) args.push(pair.guided,Date.now());
  return db.prepare(`UPDATE exchange_stage SET exported=1,material=json_set(material,'$.lastProgress',?)
    WHERE id=1 AND json_extract(material,'$.channel')=? ${pair.guided?"AND "+liveGrant:""} RETURNING id`).bind(...args).first();
}
export async function sync(env,pair,actor,recoverStock=0,activate=null) {
  const db=env.DB;
  check(pair.remoteUrl && pair.minutes,"Enable automatic exchange first.");
  const lease=Date.now()+120000;
  const got=await db.prepare("UPDATE exchange_pair SET lease=? WHERE id=1 AND lease<? AND remoteUrl=? AND minutes>0 RETURNING id")
    .bind(lease,Date.now(),pair.remoteUrl).first();
  check(got,"Exchange already in progress or paused.");
  try {
    const back=await returning(db,pair,pair.acknowledged);
    if(activate) back.activate=activate;
    if (recoverStock) {
      check(back.stock && back.stock.revision<=recoverStock,"Inventory changed. Choose Sync now to check again.");
      back.recoverStock=recoverStock;
      back.stock.revision=recoverStock+1;
    }
    const file=await channel(pair,"pull",back);
    // workerd supports manual and follow. Never forward the exchange to a redirect target.
    const signal=AbortSignal.timeout(60000);
    let res;
    try {
      res=await fetch(pair.remoteUrl+"/api/orders",{method:"POST",redirect:"manual",signal,
        headers:{"content-type":"application/json",origin:pair.remoteUrl},body:JSON.stringify({action:"hybridExchange",op:"pull",file})});
    } catch (error) {
      if (error?.exchange) throw error;
      check(false,signal.aborted ? "The web shop took too long to respond. Try syncing again." :
        "Desktop could not reach the web shop. Check your connection and the web admin address.");
    }
    check(res.status<300 || res.status>=400,"The web admin address redirected. Enter the direct HTTPS admin address and save the schedule again.");
    check(res.ok,"The web shop returned HTTP "+res.status+". Check both installation versions, the web address, clock and device authorization.");
    let reply,proof;
    try { reply=await res.json(); }
    catch { check(false,"The web shop did not return exchange data. Check the admin address and any sign-in page in front of it."); }
    try { proof=await channel(pair,"reply",reply.proof,true); }
    catch { check(false,"Desktop could not verify the web reply. Check the paired web admin address and the latest receipt."); }
    check(proof.nonce===file.iv,"Invalid reply.");
    requireHistory(proof.historyChecked,"Update the web installation for restore protection before syncing.");
    if (proof.history) throw Object.assign(new Error(proof.error),{exchange:true,history:true,
      stockRecovery:Number.isSafeInteger(proof.stockRecovery) ? proof.stockRecovery : 0});
    check(!proof.error,proof.error);
    check(proof.cursor===back.through && !!proof.id===!!reply.file,"Invalid reply.");
    if (recoverStock) await db.prepare(`UPDATE exchange_links SET revision=?
      WHERE kind='snapshot' AND remote='stock' AND local=? AND revision<?`)
      .bind(back.stock.revision,back.stock.digest,back.stock.revision).run();
    const result=reply.file ? await receive(env,pair,{file:reply.file,op:"sync",expected:proof.id},actor) : {};
    check(await db.prepare("UPDATE exchange_pair SET acknowledged=MAX(acknowledged,?),lastSync=? WHERE id=1 AND channel=? RETURNING id").bind(proof.cursor,now(),pair.channel).first(),"Device disconnected.");
    if (pair.historyWarning) await db.prepare("DELETE FROM exchange_links WHERE kind='syncWarning' AND remote='history'").run();
    return {...result,more:!!(back.more || result.summary?.more || result.summary)};
  } catch (error) {
    if (error.history && (pair.historyWarning!==error.message || pair.stockRecovery!==(error.stockRecovery||0)))
      await db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision) VALUES('syncWarning','history',?,?)
        ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=excluded.revision`)
        .bind(error.message,error.stockRecovery||0).run();
    throw error;
  } finally {
    await db.prepare("UPDATE exchange_pair SET lease=0 WHERE lease=?").bind(lease).run();
  }
}
