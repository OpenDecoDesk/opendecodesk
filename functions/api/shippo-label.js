/**
 * Shippo shipping label management.
 * =============================================================
 * Route: POST /api/shippo-label (admin-subdomain only)
 *
 * Three actions:
 *   action:"reprint"  — the label PDF link for a label that was already bought (no
 *                       purchase). Uses OUR record of the order's label and, if we
 *                       never stored the link, asks Shippo for it and saves it.
 *   action:"rates"    — fetch live Shippo rates for an order's address/weight.
 *                       Returns rates[] including carrier_account + servicelevel_token
 *                       so the purchase action can reference them directly.
 *   action:"purchase" — purchase a label from Shippo and return the PDF URL +
 *                       tracking number. The admin's UI then calls /api/orders
 *                       (action:"recordTracking") to persist the tracking number.
 *                       An order that already has a label is refused (409,
 *                       code "label_exists") unless replaceExisting:true says
 *                       the admin confirmed buying another.
 *
 * Rates and purchase read the order's shipping address and weight from D1
 * server-side — they never trust the browser to supply an address, which would
 * allow a tampered request to generate a real label to an arbitrary destination.
 *
 * The sender ("ship from") address is admin-editable business info, not a
 * secret — it lives in D1 (Global Settings screen, getShipFromAddress/
 * setShipFromAddress in db.js), not as a Cloudflare env var. Only the actual
 * credential below is a real secret.
 *
 * ---- REQUIRED SECRET (see docs/configuration.md) ----
 * SHIPPO_API_KEY — Shippo Dashboard → API → "Shippo API Token".
 *                  Use shippo_test_... while testing.
 *
 * ---- PARCEL ----
 * A label starts from what the customer's quote (shipping.js) works out: the shop's own package sizes, and the items'
 * weight plus the empty box's. A box or weight saved on the order (Shipping information) comes first, and the label
 * window can change both.
 */

import { classifyHost }  from "../_lib/hostConfig.js";
import { getCatalogData, invalidateCatalogVersionCache } from "../_lib/catalogCache.js";
import { requireAdmin }  from "../_lib/adminAuth.js";
import { jsonResponse, featureOffResponse, fetchWithTimeout }  from "../_lib/http.js";
import { getOrderForShipping, recordShippingLabel, getShipFromAddress, getOrderLabel, setShippingLabelUrl, getCategoryPackMap, getBoxPresets, getProductsByIds, productShipWeightOz, claimLabelPurchase, releaseLabelPurchase, noteLabelUnclear, labelUnclearAt, clearLabelUnclear, noteShippoAnswer, bumpCatalogVersion, shippoKeyTail } from "../_lib/db.js";
import { selectBox, boxWeightFor } from "../_lib/boxSize.js";

// Fallback box used when selectBox() returns null (order doesn't match a
// standard configuration) — admin is purchasing the label manually and can
// verify dimensions; we still attempt a rate quote rather than refusing.
const FALLBACK_PARCEL = { length: "12", width: "12", height: "12" };
const DEFAULT_WEIGHT_OZ = 8; // one item's weight when its product has none, as in shipping.js

// What goes in the box: `items` as selectBox reads them (each at the weight the customer's quote gives it, so the same
// box is picked) and `weightOz`, all of them at the weight of the size ordered. Downloads aren't in a parcel.
async function labelContents_(env, order){
  let products = [];
  try{ products = await getProductsByIds(env.DB, order.orgId, order.items.map(it => it.productId)); }
  catch(e){ console.error("label: the products' weights couldn't be read:", e); }
  const byId = new Map(products.map(p => [String(p.productId), p]));
  const lines = order.items.map(it => ({ it, p: byId.get(String(it.productId)) })).filter(l => !(l.p && l.p.digital));
  const itemsOz = lines.reduce((sum, { it, p }) => sum + (productShipWeightOz(p, it.size) || DEFAULT_WEIGHT_OZ) * it.qty, 0);
  const saved = Number(order.totalWeightOz) > 0 ? Number(order.totalWeightOz) : 0;
  // The weight saved with the order is from the day it was placed: lines cancelled or added since change it. One a person
  // typed stays, and so does one for products the catalog no longer has.
  const keep = saved && (order.shippingSet || !lines.length || lines.some(l => !l.p));
  return {
    items: lines.map(({ it, p }) => ({ type: it.type, qty: it.qty, weightOz: (p && p.shipWeightOz) || 0 })),
    weightOz: keep ? saved : (itemsOz || DEFAULT_WEIGHT_OZ),
    catalogOz: itemsOz,
  };
}
const labelOz_ = (n) => Math.round(n * 100) / 100;

// Build the full address_from object from the D1-stored ship-from settings.
function addressFrom(shipFrom){
  return {
    name:    shipFrom.name    || "Shop",
    street1: shipFrom.street1 || "",
    city:    shipFrom.city    || "",
    state:   shipFrom.state   || "",
    zip:     String(shipFrom.zip || ""),
    country: "US",
    email:   shipFrom.email   || "",
    ...(shipFrom.phone ? { phone: shipFrom.phone } : {})
  };
}

export async function onRequestPost(context){
  const { request, env } = context;

  if(!env.SHIPPO_API_KEY){
    return jsonResponse({status:"error", message:"Shipping not configured — SHIPPO_API_KEY missing."}, 500);
  }
  if(!env.DB){
    return jsonResponse({status:"error", message:"Server misconfigured — DB binding not set."}, 500);
  }

  let body;
  try{ body = await request.json(); }
  catch(e){ return jsonResponse({status:"error", message:"The request couldn't be read."}, 400); }

  let catalogData;
  try{ catalogData = await getCatalogData(env, { waitUntil: context.waitUntil?.bind(context) }); }
  catch(e){ return jsonResponse({status:"error", message:"Catalog temporarily unavailable."}, 503); }

  const host = classifyHost(new URL(request.url).hostname, catalogData.subdomainMap, env);

  // Shipping labels (functions/_lib/permissions.js orders.shipping).
  const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", [["orders.shipping", "edit"]]);
  if(denied) return denied;
  // Global settings → Features → Shipping switched off: no labels (buying or reprinting).
  if((catalogData.features || {}).shipping === false) return featureOffResponse("shipping", "Shipping");

  const { action, org, orderId } = body;
  if(!org || !orderId) return jsonResponse({status:"error", message:"Pick a shop and an order."}, 400);

  // ---- Reprint: re-open the PDF of a label that's already bought (never buys anything) ----
  if(action === "reprint"){
    const isHttps = (u) => /^https:\/\//i.test(String(u || ""));
    let label;
    try{ label = await getOrderLabel(env.DB, orderId); }
    catch(err){ console.error("getOrderLabel D1 error:", err); return jsonResponse({status:"error", message:"The label couldn't be loaded."}, 500); }
    if(!label) return jsonResponse({status:"error", message:"No label on record for this order."}, 404);
    let url = isHttps(label.labelUrl) ? label.labelUrl : "";
    if(!url){
      // The transaction id comes from OUR record of the order, never from the browser.
      try{
        const res = await fetchWithTimeout("https://api.goshippo.com/transactions/" + encodeURIComponent(label.shippoTransactionId), {
          headers: { "Authorization": "ShippoToken " + env.SHIPPO_API_KEY }
        });
        const t = await res.json();
        url = t && isHttps(t.label_url) ? t.label_url : "";
      }catch(err){
        console.error("Shippo transaction lookup error:", err);
        return jsonResponse({status:"error", message:"Shippo couldn't be reached."}, 502);
      }
      if(!url) return jsonResponse({status:"error", message:"Shippo has no label link for this transaction — check the Shippo dashboard."}, 502);
      try{ await setShippingLabelUrl(env.DB, label.id, url); }
      catch(err){ console.error("Could not save the label link for", orderId, err); } // still hand it back
    }
    return jsonResponse({status:"ok", labelUrl: url, trackingNumber: label.trackingNumber || ""});
  }

  // Rates and labels are built for US addresses (ZIP, 2-letter state, country "US"). Outside the US
  // (Global settings → Region → country) they're refused rather than sent to the carrier half-right.
  if(["GB", "OTHER"].includes(((catalogData.locale || {}).country))){
    return jsonResponse({status:"error", message:"Carrier rates and shipping labels are only available when the country in Global settings → Region is US. Enter the shipping method, cost and tracking number by hand."}, 400);
  }

  const shipFrom = await getShipFromAddress(env.DB, env);
  if (!shipFrom.name && catalogData.business && catalogData.business.name) shipFrom.name = catalogData.business.name;   // the label\'s sender name defaults to the business name

  // ---- Fetch order shipping data from D1 (never trust client-supplied address) ----
  let orderData;
  try{
    orderData = await getOrderForShipping(env.DB, orderId);
  }catch(err){
    console.error("getOrderForShipping D1 error:", err);
    return jsonResponse({status:"error", message:"The order couldn't be loaded."}, 500);
  }
  if(!orderData){
    return jsonResponse({status:"error", message:"That order wasn't found."}, 404);
  }
  if(orderData.voidedAt) return jsonResponse({status:"error", message:"This order is voided, so no label can be bought for it."}, 409);

  let addr;
  try{
    addr = typeof orderData.shippingAddress === "string"
      ? JSON.parse(orderData.shippingAddress)
      : orderData.shippingAddress;
  }catch(e){
    return jsonResponse({status:"error", message:"Order has no valid shipping address."}, 400);
  }
  if(!addr){
    return jsonResponse({status:"error", message:"Order has no shipping address."}, 400);
  }
  const customerName = orderData.customerName || "";

  const addrTo = {
    name:    addr.name || customerName,
    street1: addr.line1 || "",
    ...(addr.line2 ? { street2: addr.line2 } : {}),
    city:    addr.city  || "",
    state:   addr.state || "",
    zip:     String(addr.zip || ""),
    country: "US"
  };

  // Parcel priority: explicit request override > saved order dims > selectBox > fallback.
  const parcelIn = body.parcel;
  const parcelOverride = (parcelIn &&
    parseFloat(parcelIn.length) > 0 &&
    parseFloat(parcelIn.width)  > 0 &&
    parseFloat(parcelIn.height) > 0)
    ? { length: String(parseFloat(parcelIn.length)), width: String(parseFloat(parcelIn.width)), height: String(parseFloat(parcelIn.height)) }
    : null;

  const savedParcel = (orderData.parcelLength > 0 && orderData.parcelWidth > 0 && orderData.parcelHeight > 0)
    ? { length: String(orderData.parcelLength), width: String(orderData.parcelWidth), height: String(orderData.parcelHeight) }
    : null;

  // The shop's package sizes and which limit each category counts against (migrations/0056), as the customer's quote reads
  // them; the box chooser falls back to its own sizes and to the type's wording when they can't be read.
  const [presets, packAs, contents] = await Promise.all([getBoxPresets(env.DB).catch(() => null), getCategoryPackMap(env.DB).catch(() => null), labelContents_(env, orderData)]);
  const boxResult = parcelOverride ? { box: parcelOverride, boxWeightOz: boxWeightFor(parcelOverride, presets) }
    : savedParcel     ? { box: savedParcel, boxWeightOz: boxWeightFor(savedParcel, presets) }
    : selectBox(contents.items, presets, packAs);

  const parcel = (boxResult && boxResult.box) ? boxResult.box : FALLBACK_PARCEL;
  // The parcel's weight: the items and the empty box. A weight sent with the request is the whole parcel's, as typed.
  const boxWeightOz = Number(boxResult && boxResult.boxWeightOz) || 0;
  const weightOz = parseFloat(body.weightOz) > 0 ? parseFloat(body.weightOz) : labelOz_(contents.weightOz + boxWeightOz);

  // ---- Rates ----
  if(action === "rates"){
    let shipment, answered = 0;
    try{
      const res = await fetchWithTimeout("https://api.goshippo.com/shipments/", {
        method: "POST",
        headers: {
          "Authorization": "ShippoToken " + env.SHIPPO_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          address_from: addressFrom(shipFrom),
          address_to:   addrTo,
          parcels: [{
            length: parcel.length,
            width:  parcel.width,
            height: parcel.height,
            distance_unit: "in",
            weight: String(weightOz),
            mass_unit: "oz"
          }],
          async: false
        })
      });
      answered = Number(res.status) || 0;
      shipment = await res.json().catch((e) => { if(answered === 401) return null; throw e; });
    }catch(err){
      console.error("Shippo rates error:", err);
      return jsonResponse({status:"error", message:"Shippo couldn't be reached."}, 502);
    }
    // As in shipping.js: a key Shippo turns down takes Shipping off the shop pages, and one that works puts it back.
    const refused = answered === 401;
    try{ if(await noteShippoAnswer(env.DB, answered, shippoKeyTail(env), refused)){ await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } }
    catch(e){ console.error("Shippo's answer couldn't be noted:", e); }
    if(refused) return jsonResponse({status:"error", message:"Shippo refused the saved key. Put in a new one (Global settings → Features → Shipping)."}, 502);

    if(!shipment || !Array.isArray(shipment.rates)){
      console.error("Shippo unexpected response:", JSON.stringify(shipment).slice(0, 500));
      return jsonResponse({status:"error", message:"No rates returned from Shippo."}, 502);
    }

    const rates = shipment.rates
      .filter(r => r.amount && parseFloat(r.amount) > 0 && r.carrier_account && r.servicelevel && r.servicelevel.token)
      .sort((a, b) => parseFloat(a.amount) - parseFloat(b.amount))
      .slice(0, 5)
      .map(r => ({
        carrierId:     r.carrier_account,
        serviceToken:  r.servicelevel.token,
        provider:      r.provider || "",
        service:       r.servicelevel.name || "",
        amount:        parseFloat(r.amount),
        currency:      r.currency || "USD",
        estimatedDays: typeof r.estimated_days === "number" ? r.estimated_days : null
      }));

    const from = addressFrom(shipFrom);
    return jsonResponse({
      status: "ok",
      rates,
      weightOz,
      contentsWeightOz: labelOz_(contents.weightOz), boxWeightOz,   // what weightOz starts from, for the label window
      catalogWeightOz: labelOz_(contents.catalogOz),   // the items as they are now: a weight saved earlier can differ
      noBoxFits: !boxResult,
      fromAddress: { name: from.name, street1: from.street1, city: from.city, state: from.state, zip: from.zip },
      toAddress: { name: addrTo.name, line1: addrTo.street1, line2: addrTo.street2 || "", city: addrTo.city, state: addrTo.state, zip: addrTo.zip },
      parcel: { length: parcel.length, width: parcel.width, height: parcel.height, unit: "in" },
    });
  }

  // ---- Purchase ----
  if(action === "purchase"){
    // USPS rejects a sender missing any of these ("address_from.<field> must
    // not be empty"). Fail clearly up front with everything that's missing,
    // rather than a confusing 502 from Shippo (or worse, only catching one
    // field at a time as each in turn trips a real customer's label purchase).
    const missing = ["street1", "city", "state", "zip", "phone"].filter(f => !shipFrom[f]);
    if(missing.length){
      return jsonResponse({status:"error", message:`Shipping not configured — set the ship-from ${missing.join(", ")} under Global Settings. (Rate quotes still work without it.)`}, 500);
    }
    const { carrierId, serviceToken } = body;
    if(!carrierId || !serviceToken){
      return jsonResponse({status:"error", message:"Pick a carrier and a service."}, 400);
    }
    // Validate format — carrier_account is a UUID, serviceToken is alphanumeric+underscore
    if(!/^[0-9a-f]{32}$/i.test(carrierId) && !/^[0-9a-zA-Z\-]{10,50}$/.test(carrierId)){
      return jsonResponse({status:"error", message:"That carrier isn't valid."}, 400);
    }
    if(!/^[a-z0-9_]{3,50}$/.test(serviceToken)){
      return jsonResponse({status:"error", message:"That service isn't valid."}, 400);
    }

    // One purchase at a time for this order (db.js claimLabelPurchase): two requests at the same moment would
    // both pass the existing-label check below and both pay for postage.
    let claimed;
    try{ claimed = await claimLabelPurchase(env.DB, orderId); }
    catch(err){
      console.error("claimLabelPurchase D1 error:", err);
      return jsonResponse({status:"error", message:"Checking for an existing label didn't work. Try again."}, 500);
    }
    if(!claimed){
      return jsonResponse({status:"error", code:"label_in_progress",
        message:"A label is already being bought for this order. Wait a moment, then check its tracking before trying again."}, 409);
    }
    try{
    // A label already bought for this order (a retry after a lost answer, a second tab, another admin) isn't
    // bought — and paid for — again unless the admin confirms they want another one (replaceExisting).
    if(body.replaceExisting !== true){
      let existing, unclear;
      try{ existing = await getOrderLabel(env.DB, orderId); unclear = existing ? "" : await labelUnclearAt(env.DB, orderId); }
      catch(err){
        console.error("getOrderLabel D1 error:", err);
        return jsonResponse({status:"error", message:"Checking for an existing label didn't work. Try again."}, 500);
      }
      if(existing){
        return jsonResponse({status:"error", code:"label_exists",
          message:"This order already has a label" + (existing.trackingNumber ? " (tracking " + existing.trackingNumber + ")" : "") + ".",
          trackingNumber: existing.trackingNumber || "", carrier: existing.carrier || "", labelCost: (Number(existing.amountCents) || 0) / 100}, 409);
      }
      if(unclear) return jsonResponse({status:"error", code:"label_unclear", asked:true,
        message:"The last try to buy a label for this order got no clear answer, so Shippo may have sold one. Look for it in the Shippo dashboard first."}, 409);
    }
    // From here on Shippo can have sold the label, whatever becomes of its answer or of this request: noted first, so the
    // next try asks, and taken back once Shippo says it sold none, or the label is recorded.
    const noneSold_ = () => clearLabelUnclear(env.DB, orderId).catch(e => console.error("clearLabelUnclear:", e));
    try { await noteLabelUnclear(env.DB, orderId); }
    catch(e){
      console.error("noteLabelUnclear:", e);
      return jsonResponse({status:"error", message:"The site couldn't note that a label is being bought, so none was bought. Try again in a moment."}, 503);
    }

    let http = 200;
    let txn;
    try{
      // Buying the label: plain fetch, no time limit. Cut off after Shippo had bought it, the label would be paid
      // for and never recorded here (claimLabelPurchase above keeps a second click from buying another).
      const res = await fetch("https://api.goshippo.com/transactions/", {
        method: "POST",
        headers: {
          "Authorization": "ShippoToken " + env.SHIPPO_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          shipment: {
            address_from: addressFrom(shipFrom),
            address_to:   addrTo,
            parcels: [{
              length: parcel.length,
              width:  parcel.width,
              height: parcel.height,
              distance_unit: "in",
              weight: String(weightOz),
              mass_unit: "oz"
            }]
          },
          carrier_account:    carrierId,
          servicelevel_token: serviceToken,
          async: false
        })
      });
      http = Number(res.status) || 200;
      txn = await res.json();
    }catch(err){
      console.error("Shippo purchase error:", err);
      return jsonResponse({status:"error", code:"label_unclear", message:"Shippo gave no clear answer, so the label may have been bought. Look in the Shippo dashboard before trying again."}, 502);
    }

    // Shippo reports a transaction's outcome in `status` ("SUCCESS", "ERROR",
    // "QUEUED", "WAITING"…) — not in `object_status`, which current API
    // versions don't send. Testing only `object_status` would report EVERY
    // purchase, including successful ones, as a failure: the label bought and
    // charged at Shippo but nothing recorded here, no tracking saved, the
    // label never opened. `object_status` stays as an older-API fallback.
    const txnStatus = txn && (txn.status || txn.object_status);
    if(!txn || txnStatus !== "SUCCESS"){
      // Shippo can return several messages (e.g. one per address field that
      // failed validation) — join them all rather than showing just the
      // first, so the admin sees the whole picture in one toast.
      const msgs = (txn && Array.isArray(txn.messages) ? txn.messages : []).map(m => m && m.text).filter(Boolean);
      const msg = msgs.length ? msgs.join(" · ")
        : txnStatus ? `Shippo returned status ${txnStatus} — check the Shippo dashboard.`
        : "Label purchase failed — check Shippo dashboard.";
      // Log the messages separately, in full, before the (capped) full object —
      // a short cap alone would cut the log off before it ever reached the
      // messages field of a longer transaction.
      console.error("Shippo transaction failed:", http, msg, "| full response:", JSON.stringify(txn).slice(0, 2000));
      // Sold none: Shippo says so, or it turned the request down (a 4xx; not 408, a time-out).
      if(txnStatus === "ERROR" || (!txnStatus && http >= 400 && http < 500 && http !== 408)) await noneSold_();
      else if(!txnStatus) return jsonResponse({status:"error", code:"label_unclear", message:"Shippo gave no clear answer, so the label may have been bought. Look in the Shippo dashboard before trying again."}, 502);
      return jsonResponse({status:"error", message: msg}, 502);
    }

    // Record the postage as an expense (shipping_labels). Depending on the
    // account's Shippo API version, `txn.rate` is either the rate's id or the
    // whole rate object embedded — use the embedded one, else look the id up
    // for its price. (Treating an embedded object as an id would look up
    // "/rates/[object Object]" and record every label at $0.) A failure
    // here never undoes the purchase — the label is already bought.
    let rate = null;
    try{
      if(txn.rate && typeof txn.rate === "object"){
        rate = txn.rate;
      }else if(txn.rate){
        const rr = await fetchWithTimeout("https://api.goshippo.com/rates/" + encodeURIComponent(txn.rate), {
          headers: { "Authorization": "ShippoToken " + env.SHIPPO_API_KEY }
        });
        rate = await rr.json();
      }
    }catch(err){ console.error("Shippo rate lookup failed for", txn.rate, err); }
    const amount = rate && rate.amount ? parseFloat(rate.amount) : 0;
    if(!amount) console.error("Label cost unknown for Shippo transaction", txn.object_id, "— recorded as $0");
    // The embedded rate names its service `servicelevel_name`; a looked-up one nests it as `servicelevel.name`.
    const carrier = (rate && rate.provider) || txn.provider || "";
    const service = (rate && ((rate.servicelevel && rate.servicelevel.name) || rate.servicelevel_name)) || (txn.servicelevel && txn.servicelevel.name) || "";
    let warning = "";
    try{
      await recordShippingLabel(env.DB, {
        orderId, shippoTransactionId: txn.object_id || ("unknown-" + Date.now()),
        carrier, service, amount, trackingNumber: txn.tracking_number || "", labelUrl: txn.label_url || "",
      });
      await noneSold_();   // recorded: the label itself says so from now on
    }catch(err){
      console.error("Could not record shipping label for", orderId, err);
      // Say so out loud — the label is already bought and charged, so the admin needs to know it isn't in the books.
      warning = `The label was bought ($${amount.toFixed(2)}, tracking ${txn.tracking_number || "n/a"}) but couldn't be recorded on the site — note these details.`;
    }

    return jsonResponse({
      status: "ok",
      labelUrl:       txn.label_url,
      trackingNumber: txn.tracking_number,
      carrier,
      service,
      labelCost:      amount,
      ...(warning ? { warning } : {})
    });
    } finally {
      await releaseLabelPurchase(env.DB, orderId);
    }
  }

  return jsonResponse({status:"error", message:"That action isn't recognized. Use 'rates' or 'purchase'."}, 400);
}

export async function onRequestGet(){
  return jsonResponse({status:"error", message:"Use POST."}, 405);
}
