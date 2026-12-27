// One workspace, all shops, one currency (USD). This is an application-level
// transfer. Never import executable SQL, sessions or integration credentials.
import { isDesktopEdition } from "./hostConfig.js";
import { orderAmounts, accountIdForMethod, getMoneyDefaults, monthOf, termsZone_, paidRefreshStmt_ } from "./db.js";

const VERSION = 1;
// Require newer readers only for pages containing newer ledger features.
// Pairing files, earlier pages and the return channel stay compatible.
const COLLECTION_VERSION = 2;
const HISTORY_VERSION = 3;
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
const pairOf = db => db.prepare("SELECT *,privateMaterial AS privateKey,publicMaterial AS publicKey FROM exchange_pair WHERE id=1").first();

async function setupPair(db, desktop, body) {
  check(body.confirm === true, "Back up both installations and confirm the ownership change.");
  const request = body.request;
  const workspace = desktop ? crypto.randomUUID() : request?.workspace;
  if (!desktop) {
    check(request?.version === VERSION && /^[0-9a-f-]{36}$/.test(workspace) &&
      body.code === await fingerprint(request.publicKey), "Check the desktop pairing file and compare its code on the desktop.");
    await load(request.publicKey, wrap, "encrypt");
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
    if (blocked.stock != null) reasons.push("Ready-to-ship stock remains for " + blocked.stock + ". Hybrid requires made-to-order shops.");
    if (blocked.termsOrder != null) reasons.push("Net 30 history includes order " + blocked.termsOrder + ".");
    if (blocked.deliveryOrder != null) reasons.push("Payment on delivery history includes order " + blocked.deliveryOrder + ".");
    if (blocked.giftOrder != null) reasons.push("Gift card payment history includes order " + blocked.giftOrder + ".");
    check(!reasons.length, "Pairing stopped. " + reasons.join(" ") + " No changes were made. Keep your existing records.");
  }
  const keys = await crypto.subtle.generateKey(desktop ? wrap : sign, true, desktop ? ["encrypt","decrypt"] : ["sign","verify"]);
  const publicKey = encode(await crypto.subtle.exportKey("spki", keys.publicKey));
  const secret = encode(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  const statements = [db.prepare("INSERT INTO exchange_pair(id,side,workspace,privateMaterial,publicMaterial,peer,channel) VALUES(1,?,?,?,?,?,?)")
    .bind(desktop ? "desktop" : "web", workspace, secret, publicKey, desktop ? null : request.publicKey, desktop ? null : encode(crypto.getRandomValues(new Uint8Array(32))))];
  if (!desktop) statements.push(db.prepare(`INSERT INTO global_settings(key,value) VALUES('catalogVersion','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)`));
  // Freeze the set of manual entries at cutover. A later web write must never
  // appear as historical money. Keep processor orders and checkout sessions
  // under web payment control even when they also contain a manual payment.
  if (!desktop) statements.push(
    db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
      SELECT 'history',p.id,p.id,0 FROM order_payments p JOIN orders o ON o.orderId=p.orderId
      WHERE o.isTest=0 AND p.method<>'card' AND p.giftCardId IS NULL`),
    db.prepare(`INSERT INTO exchange_links(kind,remote,local,revision)
      SELECT DISTINCT 'collection',p.orderId,p.orderId,0 FROM exchange_links h
      JOIN order_payments p ON p.id=h.remote WHERE h.kind='history'
        AND NOT EXISTS(SELECT 1 FROM order_payments c WHERE c.orderId=p.orderId AND c.method='card')
        AND NOT EXISTS(SELECT 1 FROM checkout_sessions s WHERE s.orderId=p.orderId)`));
  // Seeding and activating the change triggers are a single transaction.
  if (!desktop) for (const select of [
    "SELECT 'shop',orgId FROM orgs",
    "SELECT 'product',json_array(orgId,productId) FROM products",
    "SELECT 'artwork',CAST(fileId AS TEXT) FROM exchange_extra_files",
    "SELECT 'order',orderId FROM orders WHERE isTest=0",
    "SELECT 'payout',externalRef FROM account_transfers WHERE externalRef<>''"
  ]) statements.push(db.prepare("INSERT INTO exchange_feed(kind,ref) " + select));
  await db.batch(statements);
}

async function seal(pair, data, attachment) {
  const raw = bytes(JSON.stringify(data));
  check(raw.length <= MAX_BYTES, "Package too large. Reduce records per file and try again.");
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({name:"AES-GCM",iv}, key, raw);
  const wrapped = await crypto.subtle.encrypt(wrap, await load(pair.peer, wrap, "encrypt"), await crypto.subtle.exportKey("raw",key));
  const version = data.payments.some(p=>p.historical) ? HISTORY_VERSION :
    data.orders.some(o=>o.desktopCollection) ? COLLECTION_VERSION : VERSION;
  const envelope = [version, pair.workspace, pair.publicKey, encode(wrapped), encode(iv), encode(encrypted)];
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
  check([VERSION,COLLECTION_VERSION,HISTORY_VERSION].includes(version) && workspace === pair.workspace, "Wrong desktop or incompatible exchange version.");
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

async function makePackage(env, pair, body) {
  const db = env.DB, after = body.after, size = body.size ?? 25;
  check(Number.isSafeInteger(after) && after >= 0 && Number.isInteger(size) && size >= 1 && size <= 50, "Check the desktop position and choose 1–50 records.");
  const changes = await rows(db, "SELECT * FROM exchange_feed WHERE seq>? ORDER BY seq LIMIT ?", after, size + 1);
  check(changes.length, "No newer records at this position.");
  // Group consecutive artwork records within the same size budget. Keep
  // their dependent orders on the next page so staging commits first.
  const artworkOnly=changes[0].kind==="artwork";
  const boundary=changes.findIndex(c=>(c.kind==="artwork")!==artworkOnly);
  const take=boundary<0 ? size : Math.min(size,boundary);
  const more=changes.length>take;
  if (more) changes.length=take;
  const through = changes.at(-1).seq;
  const refs = kind => changes.filter(c => c.kind === kind).map(c => c.ref);
  let ids = JSON.stringify(refs("order"));
  const data = { channel:pair.channel, packageId: crypto.randomUUID(), createdAt: now(), currency: "USD", after, through, more, changes };
  const byOrder = " WHERE orderId IN (" + links + ")";
  data.requests = await rows(db,"SELECT requestId,orderId,message,createdAt FROM exchange_requests WHERE requestId IN ("+links+")", JSON.stringify(refs("request")));
  data.orders = await rows(db, "SELECT " + order + "," + initial + "," + collectionColumn + " FROM orders" + byOrder + " AND isTest=0", ids);
  // Filter dependent rows through the exported non-test headers as well.
  ids = JSON.stringify(data.orders.map(o=>o.orderId));
  data.items = await rows(db, "SELECT id," + item + ","+itemInitial+",cogsCents,cogsSource,manufacturedQty,blankOrderedAt,blankReceivedAt FROM order_items" + byOrder + " ORDER BY id", ids);
  // Account IDs belong to one installation. Only the name and type travel.
  data.payments = await rows(db, `SELECT p.id,p.${fields(payment).join(",p.")},p.giftCardId,
    h.remote IS NOT NULL AS historical,a.name AS accountName,a.type AS accountType
    FROM order_payments p LEFT JOIN exchange_links h ON h.kind='history' AND h.remote=CAST(p.id AS TEXT)
    LEFT JOIN accounts a ON h.remote IS NOT NULL AND a.id=p.accountId
    WHERE p.orderId IN (${links}) ORDER BY p.id`,ids);
  for (const p of data.payments) {
    check(p.giftCardId==null, "Gift card payment on order " + p.orderId + " cannot be transferred.");
    delete p.giftCardId;
  }
  data.payouts = await rows(db, `SELECT t.externalRef,t.transferDate,t.amountCents,t.deletedAt, a.type='stripe' AS outgoing FROM account_transfers t
    JOIN accounts a ON a.id=t.fromAccountId WHERE t.externalRef IN (${links})`, JSON.stringify(refs("payout")));
  const products = refs("product").map(s => JSON.parse(s));
  for (const i of data.items) if (i.productId) products.push([i.orgId,i.productId]);
  data.products = await rows(db, `SELECT ${product} FROM products WHERE (orgId,productId) IN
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
      EXISTS(SELECT 1 FROM exchange_feed WHERE kind='artwork' AND ref=CAST(f.id AS TEXT)) AS staged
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
    if (binary) {
      check(!attachment,"Only one large staff attachment can travel per page.");
      attachment={id:f.id,buf};
      f.binary=true;
    } else f.content=encode(buf);
    delete f.fileKey;
  }
  // If a selected row moved during the reads, do not issue a torn order.
  const again = await rows(db, "SELECT seq FROM exchange_feed WHERE seq>? AND seq<=? ORDER BY seq", after, through);
  check(again.length === changes.length, "Records changed during export. Try again.");
  data.totals = totals(data);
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
  return { packageId:d.packageId, createdAt:d.createdAt, after:d.after, through:d.through, more:d.more,
    artworkOnly:d.changes[0].kind==="artwork", requests:d.requests.length, orders:d.orders.length, payments:d.payments.length, files:d.files.length, products:d.products.length,
    historicalPayments:d.payments.filter(p=>p.historical).length, shops:d.shops.length, totals:d.totals };
}

const linkSql = "INSERT INTO exchange_links(kind,remote,local,revision) VALUES(?,?,?,?)";
const placeholders = cols => fields(cols).map(()=>"?").join(",");
const assignments = cols => fields(cols).map(k=>k+"=?").join(",");
const same = (cols,a,b) => fields(cols).every(k=>a[k]===b[k]);

async function receive(env, pair, body, actor) {
  const db = env.DB, d = await open(pair,body.file,body.code);
  check(body.op!=="sync" || body.expected===d.packageId,"Unexpected package.");
  const report = summary(d);
  check(d.currency === "USD" && Number.isSafeInteger(d.through) && d.through>d.after &&
    d.changes.at(-1).seq === d.through && JSON.stringify(totals(d)) === JSON.stringify(d.totals) &&
    Object.values(d.totals).every(Number.isSafeInteger), "Invalid package totals or position.");
  if (d.through <= pair.cursor) return { duplicate:true, cursor:pair.cursor, summary:report };
  check(d.after === pair.cursor, "Export again starting at desktop position " + pair.cursor + ". No records were applied.");
  const statements = [], uploads = [], warnings = [];
  const add = (sql,...args) => statements.push(db.prepare(sql).bind(...args));
  const insert = (table,cols,r) => add(`INSERT INTO ${table}(${cols}) VALUES(${placeholders(cols)})`, ...values(cols,r));
  const link = (kind,remote,local) => add(linkSql,kind,String(remote),String(local),d.through);
  const mapped = async (kind,remote) => (await db.prepare("SELECT local FROM exchange_links WHERE kind=? AND remote=?").bind(kind,String(remote)).first())?.local;
  const tz = await termsZone_(db);
  // Check again inside the write transaction. A simultaneously closed period or
  // second importer fails a constraint, rolling back every row and the cursor.
  const closed = new Set((await rows(db,"SELECT month FROM closed_periods")).map(r=>r.month));
  const months = new Set();
  const period = date => {
    const m = monthOf(date,tz);
    check(/^\d{4}-\d{2}$/.test(m) && !closed.has(m), "Review the closed or invalid accounting period " + m + " before importing.");
    months.add(m);
  };
  add("UPDATE exchange_pair SET applying=CASE WHEN cursor=? AND (peer IS NULL OR peer=?) THEN 1 ELSE -1 END WHERE id=1",
    d.after,body.file.envelope[2]);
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
  const mutable = fields(product).slice(2).join(",");
  for (const p of d.products) {
    const globalSource = p.globalSource ? shops.get(p.globalSource) : null;
    check(!p.globalSource || (globalSource && p.globalFamily), "Missing source shop for global product " + p.productId);
    add(`INSERT INTO products(${product}) VALUES(${placeholders(product)}) ON CONFLICT(orgId,productId) DO UPDATE SET ${fields(mutable).map(k=>k+"=excluded."+k).join(",")}`,
      ...values(product,{...p,orgId:shops.get(p.orgId),globalSource,globalFamily:p.globalFamily ?? null}));
  }
  const existing = new Map();
  report.newOrders = 0;
  report.newPayments = 0;
  report.newPayouts = 0;
  const historicalOrders = new Set(d.payments.filter(p=>p.historical).map(p=>p.orderId));
  const collections = new Set(), refreshCollections = new Set();
  for (const o of d.orders) {
    const local = shops.get(o.orgId);
    if (o.desktopCollection) {
      check(historicalOrders.has(o.orderId) || ["Venmo","Zelle","Check","Pay later"].includes(o.paymentMethod), "Unexpected collection method on " + o.orderId);
      collections.add(o.orderId);
    }
    check(local && d.items.some(i=>i.orderId===o.orderId), "Missing shop or lines for " + o.orderId);
    const prior = await db.prepare("SELECT *, " + collectionColumn + " FROM orders WHERE orderId=?").bind(o.orderId).first();
    if (!prior) {
      period(o.placedAt);
      for (const date of [o.shippedAt,o.completedAt]) if (date) period(date);
      insert("orders", order+","+initial+",source",{...o,orgId:local,source:"web"});
      link("order",o.orderId,o.orderId);
      if (o.desktopCollection) link("collection",o.orderId,o.orderId);
      if (o.desktopCollection && historicalOrders.has(o.orderId) && !o.voidedAt) refreshCollections.add(o.orderId);
      report.newOrders++;
    } else {
      check(await mapped("order",o.orderId) === o.orderId && prior.orgId===local &&
        same(fixedOrder,prior,{...o,orgId:local}), "Order conflict on " + o.orderId + ". Review the original sale.");
      if (!!o.desktopCollection !== !!prior.desktopCollection) {
        // Repair only a missing link on the same signed sale, never reassign an
        // existing ledger or let an older snapshot take collection back.
        check(o.desktopCollection && !prior.paid && !prior.paidAt && !prior.refundedAt &&
          !await db.prepare("SELECT 1 FROM order_payments WHERE orderId=? LIMIT 1").bind(o.orderId).first(),
          "Payment ownership conflict on " + o.orderId);
        link("collection",o.orderId,o.orderId);
        warnings.push("Restored desktop payment collection for " + o.orderId);
      }
      if (!same(recalculated,o,prior)) {
        check(d.items.some(i=>i.orderId===o.orderId && i.cancelDate),"Order conflict on "+o.orderId+". Review the original sale.");
        period(o.placedAt);
        if (o.desktopCollection && !o.voidedAt) refreshCollections.add(o.orderId);
        const cols=recalculated+",largeOrderCents,discountNote";
        add("UPDATE orders SET "+assignments(cols)+" WHERE orderId=?",...values(cols,o),o.orderId);
      }
      if (prior.voidedAt!==o.voidedAt) {
        check(!prior.voidedAt && o.voidedAt,"Cannot undo a void on "+o.orderId);
        period(o.placedAt);
        period(o.voidedAt);
        warnings.push("Voided online — review work and inventory for "+o.orderId);
      }
      existing.set(o.orderId,o);
      // A web snapshot may predate a desktop payment or reversal. Never restore its receipt flags.
      const incoming = o.desktopCollection ? "voidedAt,voidReason" : facts;
      if (!same(incoming,o,prior)) add("UPDATE orders SET "+assignments(incoming)+" WHERE orderId=?",...values(incoming,o),o.orderId);
    }
  }
  for (const i of d.items) {
    const row = {...i, orgId:shops.get(i.orgId)};
    if (existing.has(i.orderId)) {
      const prior = await db.prepare("SELECT * FROM order_items WHERE id=?").bind(await mapped("item",i.id) || -1).first();
      check(prior && same(item,prior,row), "Line conflict on " + i.orderId + ". No import was made.");
      if (prior.cancelDate!==i.cancelDate) {
        check(!prior.cancelDate && i.cancelDate, "Cannot undo a cancellation on "+i.orderId);
        period(existing.get(i.orderId).placedAt);
        period(i.cancelDate);
        if (collections.has(i.orderId) && !existing.get(i.orderId).voidedAt) refreshCollections.add(i.orderId);
        add("UPDATE order_items SET "+assignments(cancellation)+" WHERE id=?",...values(cancellation,i),prior.id);
        warnings.push("Line cancelled online — review work and inventory for "+i.orderId);
      }
    } else {
      insert("order_items",item+","+itemInitial+",cogsCents,cogsSource,manufacturedQty,blankOrderedAt,blankReceivedAt",row);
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
      const data=f.binary ? f.content : decode(f.content);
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
      account = candidates.find(a=>a.name.toLowerCase()===p.accountName.toLowerCase());
      if (!account && candidates.length===1) {
        account = candidates[0];
        const warning = "Review account mapping from " + p.accountName + " to " + account.name + ".";
        if (!warnings.includes(warning)) warnings.push(warning);
      }
    } else {
      if (!defaults.has(p.method)) defaults.set(p.method,await accountIdForMethod(db,p.method));
      account = accounts.find(a=>a.id===defaults.get(p.method));
      if (account) {
        const warning = "No source account for " + p.method + ". Review the default account " + account.name + ".";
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
    const prior = id && await db.prepare("SELECT * FROM order_payments WHERE id=?").bind(id).first();
    // The historical snapshot is posted once. A later export must not undo
    // a desktop correction, void or reconciliation.
    if (prior && p.historical) {
      check(same("orderId,amountCents,method,externalRef,kind",prior,p), "Conflicting payment on "+p.orderId);
      continue;
    }
    verifyPayments.push(p);
    if (prior && same(payment,prior,p)) continue;
    period(p.receivedAt);
    if (prior) {
      period(prior.receivedAt);
      check(same("orderId,amountCents,method,externalRef,kind",prior,p), "Conflicting payment on "+p.orderId);
      // Late fees, corrected dates and failed refunds stay on the original processor row.
      const updates = "receivedAt,feeCents,voidedAt,voidReason,shippingCents,note,reference";
      add("UPDATE order_payments SET "+assignments(updates)+" WHERE id=?",...values(updates,p),id);
      warnings.push("Payment correction on " + p.orderId);
    } else {
      check(!id && (!p.externalRef || !await db.prepare("SELECT 1 FROM order_payments WHERE externalRef=?").bind(p.externalRef).first()),
        "Payment already recorded outside this exchange on " + p.orderId);
      const accountId = p.historical ? await historyAccount(p) : stripe.id;
      insert("order_payments", payment+",accountId",{ ...p,accountId });
      add("INSERT INTO exchange_links(kind,remote,local,revision) SELECT 'payment',?,MAX(id),? FROM order_payments",String(p.id),d.through);
      report.newPayments++;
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
      period(t.transferDate);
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
    period(t.transferDate);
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
  report.accountMappings = [...destinations];
  report.warnings = warnings;
  if (body.op==="preview") return { summary:report };
  check(body.op==="sync" || body.confirm === d.packageId, "Preview this package before importing.");
  // Deterministic object names make retries safe. No database row references a
  // missing upload, even if the process stops between file and database writes.
  for (const f of uploads) await env.DESIGNS.put(f.key,f.data,{customMetadata:{name:f.name}});
  // Verify actual ledger postings before committing the receipt.
  add(`UPDATE exchange_pair SET applying=CASE WHEN EXISTS(
    SELECT 1 FROM json_each(?) j LEFT JOIN exchange_links l ON l.kind='payment' AND l.remote=CAST(json_extract(j.value,'$.id') AS TEXT)
    LEFT JOIN order_payments p ON p.id=l.local WHERE p.id IS NULL OR p.orderId<>json_extract(j.value,'$.orderId')
    OR p.amountCents<>json_extract(j.value,'$.amountCents') OR p.feeCents<>json_extract(j.value,'$.feeCents')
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
  if (!pair && body.op==="pair") {
    await setupPair(db,desktop,body);
    pair = await pairOf(db);
  }
  const side = desktop ? "desktop":"web";
  check(!pair || pair.side===side,"This pairing belongs to another edition.");
  if (body.op==="status" || body.op==="pair") {
    if (!pair) return { side, paired:false };
    const request = desktop ? { version:VERSION,workspace:pair.workspace,publicKey:pair.publicKey } : undefined;
    const receipts = desktop ? await rows(db,"SELECT * FROM exchange_receipts ORDER BY throughSeq DESC LIMIT 10") : [];
    const requests=desktop ? await rows(db,"SELECT * FROM exchange_requests WHERE reviewedAt IS NULL ORDER BY createdAt LIMIT 50") : [];
    const {acknowledged,remoteUrl,minutes,lastSync,revoked}=pair;
    return { side, paired:true, acknowledged,remoteUrl,minutes,lastSync,revoked,requests,request, code:await fingerprint(pair.publicKey), pinned:!!pair.peer, cursor:pair.cursor, receipts };
  }
  check(pair,"Pair these installations first.");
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
    await db.prepare("UPDATE exchange_pair SET remoteUrl=?,minutes=? WHERE id=1").bind(url?.origin || "",body.minutes).run();
    return {};
  }
  if (desktop && body.op==="sync") return sync(env,pair,actor);
  if (desktop && body.op==="return") {
    const back=await returning(db,pair,body.after);
    return {file:await channel(pair,"return",back),through:back.through,more:back.more,count:back.updates.length};
  }
  if (!desktop && body.op==="accept") return acceptReturn(db,pair,await channel(pair,"return",body.file,true));
  if (!desktop && body.op==="export") return makePackage(env,pair,body);
  check(desktop && ["preview","import"].includes(body.op), "That operation belongs to the other installation.");
  return receive(env,pair,body,actor);
}

// The first signed import provisions a random channel key inside the sealed package.
// Bind each message to its purpose and workspace, including manual vs network use.
async function channel(pair, purpose, value, decrypt=false) {
  check(pair.channel && !pair.revoked, "This device is disconnected. Check the pairing on the web.");
  const key = await crypto.subtle.importKey("raw",decode(pair.channel),"AES-GCM",false,["encrypt","decrypt"]);
  const iv = decrypt ? decode(value.iv) : crypto.getRandomValues(new Uint8Array(12));
  const alg = {name:"AES-GCM",iv,additionalData:bytes(JSON.stringify([VERSION,pair.workspace,purpose]))};
  if (decrypt) return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(alg,key,decode(value.data))));
  return {iv:encode(iv),data:encode(await crypto.subtle.encrypt(alg,key,bytes(JSON.stringify(value))))};
}

const statusFields = "manufacturedAt,readyForPickupAt,shippedAt,deliveredAt,completedAt,trackingNumber";
async function returning(db,pair,after) {
  check(Number.isSafeInteger(after) && after>=0, "Enter the return position shown on the web.");
  const updates = await rows(db,`SELECT f.seq,o.orderId,${statusFields},CASE WHEN c.local IS NOT NULL THEN o.paid END AS collected,
    CASE WHEN c.local IS NOT NULL THEN o.paidAt END AS collectedAt,
    CASE WHEN c.local IS NOT NULL THEN o.paidForWork END AS workCovered
    FROM exchange_feed f JOIN orders o ON o.orderId=f.ref
    LEFT JOIN exchange_links c ON c.kind='collection' AND c.local=o.orderId
    WHERE f.kind='status' AND f.seq>? ORDER BY f.seq LIMIT 26`,after);
  const more=updates.length>25;
  if (more) updates.pop();
  return {after,through:updates.at(-1)?.seq ?? after,updates,more,receipt:pair.cursor,sent:Date.now()};
}

async function acceptReturn(db,pair,data) {
  const {after,through,updates,receipt} = data;
  check([after,through,receipt].every(n=>Number.isSafeInteger(n)&&n>=0) && through>=after &&
    updates.length<=25 && (updates.at(-1)?.seq ?? after)===through, "Invalid receipt.");
  check(after<=pair.cursor,"Export again from web return position "+pair.cursor+".");
  if (through<=pair.cursor && receipt<=pair.acknowledged) return {duplicate:true,cursor:pair.cursor};

  const statements=[db.prepare("UPDATE exchange_pair SET applying=CASE WHEN cursor=? AND revoked=0 THEN 1 ELSE -1 END WHERE id=1").bind(pair.cursor)];
  // Never call fulfillment actions here. Those also consume stock and send mail.
  if (through>pair.cursor) for (const u of updates) {
    if (u.seq<=pair.cursor) continue;
    check(await db.prepare("SELECT 1 FROM orders WHERE orderId=? AND isTest=0").bind(u.orderId).first(),
      "Unknown online order. Check the backup and pairing.");
    statements.push(db.prepare("UPDATE orders SET "+assignments(statusFields)+" WHERE orderId=?")
      .bind(...values(statusFields,u),u.orderId));
    // Return a receipt status only. Never create a web payment or overwrite Stripe state.
    if (u.collected===0 || u.collected===1) statements.push(db.prepare(`UPDATE orders SET paid=?,paidAt=?,paidForWork=?
      WHERE orderId=? AND voidedAt IS NULL AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=orders.orderId)`)
      .bind(u.collected,u.collected ? u.collectedAt || null : null,u.workCovered===1 ? 1 : 0,u.orderId));
  }
  statements.push(db.prepare("UPDATE exchange_pair SET applying=0,cursor=MAX(cursor,?),acknowledged=MAX(acknowledged,?),lastSync=? WHERE id=1")
    .bind(through,receipt,now()));
  await db.batch(statements);
  return {cursor:Math.max(pair.cursor,through)};
}

// No admin cookie on this route. Only a fresh, authenticated desktop request
// can fetch a sealed page or submit the narrow return projection.
export async function transport(env,file) {
  const pair=await pairOf(env.DB);
  check(pair?.side==="web" && !isDesktopEdition(env),"Connect to the paired web installation.");
  const data=await channel(pair,"pull",file,true);
  check(Math.abs(Date.now()-data.sent)<300000,"Check the clocks on both installations.");
  const applied=await acceptReturn(env.DB,pair,data);
  const next=await env.DB.prepare("SELECT 1 FROM exchange_feed WHERE seq>? LIMIT 1").bind(data.receipt).first();
  let page={};
  if (next) try {
    page=await makePackage(env,pair,{after:data.receipt,size:25});
  } catch (e) {
    // Only the authenticated device can see order-specific export errors.
    const error=e.exchange ? e.message : "The web export failed. Check web storage and try again.";
    return {proof:await channel(pair,"reply",{nonce:file.iv,cursor:applied.cursor,error})};
  }
  return {file:page.file,proof:await channel(pair,"reply",{nonce:file.iv,cursor:applied.cursor,id:page.summary?.packageId || ""})};
}

async function sync(env,pair,actor) {
  const db=env.DB;
  check(pair.remoteUrl && pair.minutes,"Enable automatic exchange first.");
  const lease=Date.now()+120000;
  const got=await db.prepare("UPDATE exchange_pair SET lease=? WHERE id=1 AND lease<? AND remoteUrl=? AND minutes>0 RETURNING id")
    .bind(lease,Date.now(),pair.remoteUrl).first();
  check(got,"Exchange already in progress or paused.");
  try {
    const back=await returning(db,pair,pair.acknowledged);
    const file=await channel(pair,"pull",back);
    const res=await fetch(pair.remoteUrl+"/api/orders",{method:"POST",redirect:"error",signal:AbortSignal.timeout(60000),
      headers:{"content-type":"application/json",origin:pair.remoteUrl},body:JSON.stringify({action:"hybridExchange",op:"pull",file})});
    check(res.ok,"Check the web address, clock and device authorization. Manual exchange remains available.");
    const reply=await res.json();
    const proof=await channel(pair,"reply",reply.proof,true);
    check(proof.nonce===file.iv && proof.cursor>=back.through && !!proof.id===!!reply.file,"Invalid reply.");
    check(!proof.error,proof.error);
    const result=reply.file ? await receive(env,pair,{file:reply.file,op:"sync",expected:proof.id},actor) : {};
    await db.prepare("UPDATE exchange_pair SET acknowledged=MAX(acknowledged,?),lastSync=? WHERE id=1").bind(proof.cursor,now()).run();
    return {...result,more:!!(back.more || result.summary?.more || result.summary)};
  } finally {
    await db.prepare("UPDATE exchange_pair SET lease=0 WHERE lease=?").bind(lease).run();
  }
}
