// Sales → Orders → Board (phase 12): moving cards, and each card's menu. Loaded after public/admin-board.js (admin.js
// BOARD_SCRIPTS_), it fills in window.__boardHooks and uses window.__board (the page's own api). It adds nothing to the
// server: a move runs the order's existing actions in the browser — setFulfillmentStage, markOrderPaid,
// setPayOnDelivery_, showOrderTerms_, acceptOrderPoRow_, sendDesignVerificationFor_, showGarmentCheckinFor_,
// completeOrdersAsk_ / completeOrders, showOrderDates_ — so the same windows, questions and server checks apply. The
// server stays the authority: whatever it refuses is shown as it says it.
//
// How a move goes:
//   1. Where the card may go: the card's order is read in full (getOrdersByIds, put into window._ordersCache, which
//      the handlers read). From there each hop below is tried on a copy of the order, up to 3 in a row, and the step
//      the copy reaches is put through the view's columns (__board.columnOf). A column a hop the role can't make, or a
//      step not ready yet, stands in the way of is dimmed with the reason; the others light up.
//   2. Read before acting: on the drop the card is read again (getBoardOrders by id). If its step or fingerprint
//      changed since it was drawn, nothing is done: "Changed by someone else — it's now in Made".
//   3. Each hop's handler runs in turn (its own window: a date, a vendor, tracking…). A hop that didn't change the
//      order (cancelled, or refused) stops there; the card is drawn where the server says it is.
//   4. A step the person set themselves can be taken back within 15 minutes (orders.js undoFulfillmentStage, never
//      Manufactured): an Undo toast for 10 seconds, then "Undo …" on the card's menu.
// Backward moves: Reopen (completed), Not pay on delivery, your own step within 15 minutes (undo), else Dates… for a
// role with Edit on order details. Never: Manufactured back, a payment back, into In production (that's the Run order).
//
// The menu (⋯, right-click, Shift+F10, long-press) is built from admin.js orderActionList_ — the same list the Orders
// list's Action cell is drawn from — so each item is a data-admin-action button the ADMIN_ACTIONS_ dispatcher runs,
// filtered with adminPermOk_ like the buttons. Its step items run through the moves here (pending, Undo).
(function () {
  "use strict";

  const MAX_HOPS = 3, HOLD_MS = 150, LONG_MS = 500, MOVE_PX = 6, UNDO_TOAST_MS = 10000, UNDO_MINUTES = 15;
  // Steps a person may take back with the Undo (orders.js undoFulfillmentStage allows these; shipped and ready for
  // pickup are left out: the customer was emailed).
  const UNDO_STAGES = ["blankOrdered", "blankReceived", "digitizingComplete", "designApproved", "qaPacked", "delivered"];
  // What a step's date stands for, and the dates that must be clear before it can be taken back (as the server's).
  const STAGE_WORDS = { blankOrdered: "Blank ordered", blankReceived: "Blank received", digitizingComplete: "Digitizing complete",
    designApproved: "Design approved", manufactured: "Made", qaPacked: "QA'd and packed", readyForPickup: "Ready for pickup",
    shipped: "Shipped", delivered: "Delivered", completed: "Completed", pod: "Pay on delivery" };
  const LATER = { blankOrdered: ["blankReceivedAt", "manufacturedAt"], blankReceived: ["manufacturedAt"], digitizingComplete: ["designApprovedAt", "manufacturedAt"],
    designApproved: ["manufacturedAt"], manufactured: ["qaPackedAt"], qaPacked: ["readyForPickupAt", "shippedAt", "deliveredAt"], readyForPickup: ["deliveredAt"],
    shipped: ["deliveredAt"], delivered: ["completedAt"] };
  // What holds an order at its step, for a column further on that no hop reaches. Where the server has words for the
  // same thing (db.js stagePrereqError), these are its words.
  const HELD_BY = {
    unpaid: "The order isn't paid yet", poNeeded: "It's waiting for a PO", poToCheck: "The PO hasn't been accepted yet",
    digitizing: "Digitizing isn't complete yet", proofToSend: "The design isn't approved yet", proofOut: "The design isn't approved yet",
    proofChanges: "The design isn't approved yet", blanksToOrder: "The blank hasn't been ordered yet", blanksOrdered: "Blanks haven't been received yet",
    garmentsWaiting: "The customer's garments haven't been checked in yet", readyToRun: "It isn't manufactured yet", inProduction: "It isn't manufactured yet",
    made: "It isn't QA'd and packed yet", packedToShip: "It hasn't shipped yet", packedForPickup: "It hasn't been picked up yet",
    readyForPickup: "It hasn't been picked up yet", shipped: "It isn't delivered yet", deliveredOpen: "It isn't completed yet",
  };
  const VERB = { markPaid: "record payments", podOn: "set orders to pay on delivery", podOff: "change pay on delivery", acceptPo: "accept POs",
    terms: "change Net 30 terms", sendProof: "send design proofs", checkIn: "check in garments", complete: "complete orders", reopen: "reopen orders",
    blankOrdered: "mark blanks ordered", blanksFromStock: "use blanks from stock", blankReceived: "mark blanks received",
    digitizingComplete: "mark digitizing complete", designApproved: "mark designs approved", manufactured: "mark orders made",
    qaPacked: "mark orders QA'd and packed", readyForPickup: "mark orders ready for pickup", shipped: "mark orders shipped",
    delivered: "mark orders delivered", dates: "change an order's dates" };
  const CLOSED = ["completed", "cancelled", "voided"];

  const B = () => (window.__board && typeof window.__board.showing === "function" ? window.__board : null);
  const keyOf = (orgId, orderId) => String(orgId || "") + "\u0001" + String(orderId || "");
  const now = () => new Date().toISOString();
  const lower1 = (s) => s && !/^[A-Z]{2}/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s;   // "QA'd" stays as it is
  const can = (need) => !need || adminPermOk_(need);
  const half = (stage) => (FULFILLMENT_LATE_.includes(stage) ? "orders.stepsLate" : "orders.stepsEarly") + ":edit";
  const orgOf = (orgId) => (adminOrgs || []).find(o => o.orgId === orgId) || { orgId, name: orgId };
  const modalCount = () => document.querySelectorAll(".admin-modal").length;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // ---- The order in full (what the handlers read) ---------------------------------------------------------------------
  // getOrdersByIds, merged into window._ordersCache[orgId] (the same object kept, so a window holding it sees the change).
  const fullCache = new Map();   // key → { fp, promise }
  function putInCache(orgId, o) {
    window._ordersCache = window._ordersCache || {};
    const list = Array.isArray(window._ordersCache[orgId]) ? window._ordersCache[orgId] : (window._ordersCache[orgId] = []);
    const old = list.find(x => x && x.orderId === o.orderId);
    if (old) { Object.keys(old).forEach(k => { if (!(k in o) && k.charAt(0) !== "_") delete old[k]; }); Object.assign(old, o); }
    else list.push(o);
    const kept = old || o;
    if (!kept._org) kept._org = orgOf(orgId);
    return kept;
  }
  function ensureFull(orgId, orderId, fp, force) {
    const k = keyOf(orgId, orderId), c = fullCache.get(k);
    if (!force && c && c.fp === fp) return c.promise;
    const p = (async () => {
      const d = await adminApi_({ action: "getOrdersByIds", org: orgId, orderIds: [String(orderId)] });
      const o = (d && Array.isArray(d.orders) ? d.orders : []).find(x => x && x.orderId === String(orderId));
      if (!o) throw new Error("Order " + orderId + " couldn't be read. Refresh the board.");
      // The shop's pay on delivery and Net 30 rules come with it: the menu's "Set to pay on delivery" and "Net 30…" read them.
      if (d.payOnDelivery && typeof d.payOnDelivery === "object") (window._ordersPod = window._ordersPod || {})[orgId] = d.payOnDelivery;
      if (d.net30 && typeof d.net30 === "object") (window._ordersNet30 = window._ordersNet30 || {})[orgId] = d.net30;
      return putInCache(orgId, o);
    })();
    fullCache.set(k, { fp, promise: p });
    p.catch(() => { const x = fullCache.get(k); if (x && x.promise === p) fullCache.delete(k); });
    return p;
  }
  // Someone else has the order open in Edit items (migrations/0127, the row's openBy): "Sam is editing this order. Move
  // it anyway?" — true to go on (no one editing, or the person said yes).
  async function okIfEditing(row) {
    const editing = (row && Array.isArray(row.openBy) ? row.openBy : []).find(p => p && p.mode === "editing" && typeof p.name === "string" && p.name.trim());
    return !editing || !!(await askConfirm_(editing.name.trim() + " is editing this order. Move it anyway?", { confirmLabel: "Move anyway" }));
  }
  // The card menu's "Mark as paid" (a data-admin-action button, the Orders list's own window): the same ask, read fresh.
  // A failed read doesn't stop it — the payment window still opens.
  async function askIfEditing(orgId, orderId) {
    if (!B()) return true;
    let fresh = null;
    try { fresh = await readRow(orgId, orderId); } catch (e) { return true; }
    return okIfEditing(fresh);
  }
  async function readRow(orgId, orderId) {
    const api = B();
    if (!api) return null;
    const rows = await api.fetch([[orgId, orderId]]);
    return rows.find(r => r.orderId === String(orderId) && r.orgId === String(orgId)) || null;
  }

  // ---- The order's step, worked out in the browser on a copy (db.js orderStep, the same order of checks) ------------
  function designPending(s) {
    if (s.manufacturedAt || s.shippedAt || s.deliveredAt) return "";
    const digitize = s.needsDigitizing === true && !s.digitizingCompleteAt;
    if (s.needsDesignApproval === true) return s.designApprovedAt ? "" : digitize ? "digitizing" : "approval";
    return digitize ? "digitizing" : "";
  }
  function stepOf(s) {
    if (s.voidedAt) return "voided";
    if (Array.isArray(s.items) && !s.items.some(it => !it.cancelDate)) return "cancelled";
    if (s.completedAt) return "completed";
    if (!workCleared_(s)) { const po = net30Status_(s); return po === "PO needed" ? "poNeeded" : po === "PO to check" ? "poToCheck" : "unpaid"; }
    if (s.digitalOnly) return "digitalOpen";
    if (s.shippedAt || s.deliveredAt) return s.deliveredAt ? "deliveredOpen" : "shipped";   // past every make step (db.js orderStep)
    const design = designPending(s);
    if (design === "digitizing") return "digitizing";
    if (design === "approval") return s.proofStatus === "revision" ? "proofChanges" : s.proofStatus === "pending" ? "proofOut" : "proofToSend";
    const blanks = s.needsBlanks !== false, garments = Number(s.ownWaiting) > 0;
    if (blanks && !s.blankOrderedAt) return "blanksToOrder";
    if (blanks && !s.blankReceivedAt) return garments && Number(s.blankWaiting) === 0 ? "garmentsWaiting" : "blanksOrdered";
    if (garments) return "garmentsWaiting";
    if (!s.manufacturedAt) return s.started ? "inProduction" : "readyToRun";
    if (!s.qaPackedAt) return "made";
    if (!s.shippedAt && !s.deliveredAt) return !s.pickup ? "packedToShip" : s.readyForPickupAt ? "readyForPickup" : "packedForPickup";
    if (!s.deliveredAt) return "shipped";
    return "deliveredOpen";
  }
  // A copy to try hops on: the full order, with what only the board's row knows (the proof, Run order work, pickup,
  // the garments still out, designs missing).
  function simOf(row, fo) {
    const s = Object.assign({}, fo, {
      orgId: row.orgId, proofStatus: String(row.verification || ""), started: row.step === "inProduction", pickup: !!row.pickup,
      ownWaiting: Number(row.ownWaiting) || 0, designsMissing: Number(row.designsMissing) || Number(fo.orderDesignsMissing) || 0,
    });
    delete s.poStatus;   // worked out again from the fields as they change
    s.blankWaiting = row.step === "garmentsWaiting" && !fo.blankReceivedAt ? 0 : 1;
    s.items = Array.isArray(fo.items) ? fo.items : [];
    return s;
  }
  function rowOf(row, s) {
    return Object.assign({}, row, { step: stepOf(s), paid: !!s.paid, payOnDelivery: !!s.payOnDelivery, net30: !!s.net30,
      facts: Object.assign({}, row.facts || {}, { payOnDelivery: !!s.payOnDelivery, net30: !!s.net30, balanceDue: !s.paid }) });
  }

  // ---- The hops: one existing action each ---------------------------------------------------------------------------
  // { id, label, need, ok(s) (offered at all), why(s) ("" or what stops it), apply(s), run(orgId, orderId, s), stage?,
  //   warn?(s) (said before it runs), undo?: the kind of Undo it gets }
  function waitingLine(s) {
    const it = (s.items || []).find(x => x && x.customerOwned && !x.ownReceivedAt && !x.cancelDate);
    return it ? String(it.sheetRow != null ? it.sheetRow : it.id) : "";
  }
  function stageLabel(stage, s) {
    if (stage === "manufactured") return s && s.allFromStock ? "Mark pulled from stock" : "Mark made";
    if (stage === "delivered") return s && s.pickup ? "Mark picked up" : "Mark delivered";
    if (stage === "qaPacked") return "Mark QA'd and packed";
    const d = FULFILLMENT_STAGES.find(x => x.stage === stage);
    return d ? d.label.replace(/…$/, "") : stage;
  }
  function stageHop(def) {
    const st = def.stage, field = FULFILLMENT_FIELD[st];
    return {
      id: st, stage: st, need: half(st), label: (s) => stageLabel(st, s),
      ok: (s) => (def.prereqMet ? def.prereqMet(s) : def.prereqCheck(s[def.prereqField])) && (!def.prereq2 || def.prereq2(s))
        && (st === "blanksFromStock" ? !s.blankOrderedAt : !s[field]),
      // The server's words (db.js stagePrereqError), so the board and a refused step say the same thing.
      why: (s) => (st === "digitizingComplete" || st === "designApproved") && Number(s.designsMissing) > 0
        ? Number(s.designsMissing) + " order design" + (Number(s.designsMissing) === 1 ? " hasn't" : "s haven't") + " been uploaded yet (Edit items → Files → Order design)" : "",
      apply: (s) => { if (st === "blanksFromStock") { s.blankOrderedAt = s.blankOrderedAt || now(); s.blankReceivedAt = now(); } else s[field] = now(); if (st === "manufactured") s.started = true; },
      warn: (s) => st === "manufactured" ? madeWarning_(false, !!s.allFromStock)
        : st === "designApproved" && s.needsDesignApproval === true && s.proofStatus !== "approved" ? "The customer hasn't approved the proof."
        : st === "shipped" ? "The customer is emailed that it shipped." : st === "readyForPickup" ? "The customer is emailed that it's ready." : "",
      // A 409 already_done (someone else set the same step between the read and this): "already" — no error, no Undo.
      run: async (orgId, orderId) => { let already = false; await setFulfillmentStage(orgId, orderId, st, { warned: true, onAlreadyDone: () => { already = true; } }); return already ? "already" : undefined; },
      undo: UNDO_STAGES.includes(st) ? st : "",
    };
  }
  function hops() {
    const list = [
      { id: "markPaid", need: "orders.payments:edit", label: () => "Mark as paid", ok: (s) => !workCleared_(s), why: () => "",
        apply: (s) => { s.paid = true; s.paidForWork = true; }, run: (g, i) => markOrderPaid(g, i), warn: () => "" },
      { id: "podOn", need: "orders.payOnDelivery:edit", label: () => "Set to pay on delivery",
        ok: (s) => { const r = podRule_(s.orgId); return !workCleared_(s) && !s.paid && !s.payOnDelivery && !s.digitalOnly && !s.completedAt && !s.net30 && r.allowed && !r.localSaleOnly; },
        why: () => "", apply: (s) => { s.payOnDelivery = true; }, run: (g, i) => setPayOnDelivery_(g, i, true), warn: () => "", undo: "pod" },
      { id: "acceptPo", need: "orders.terms:edit", label: () => "Accept the PO", ok: (s) => !s.voidedAt && net30Status_(s) === "PO to check", why: () => "",
        apply: (s) => { s.poAcceptedAt = now(); }, run: (g, i) => acceptOrderPoRow_(g, i), warn: () => "" },
      { id: "terms", need: "orders.terms:edit", label: (s) => s.net30 ? "Type the PO (Net 30…)" : "Put it on Net 30…",
        ok: (s) => !workCleared_(s) && !s.voidedAt && net30Status_(s) !== "PO to check" && (!!s.net30 || !!(((window._ordersNet30 || {})[s.orgId]) || {}).allowed),
        why: () => "", apply: (s) => { s.net30 = true; s.poNumber = String(s.poNumber || "").trim() || "PO"; s.poAcceptedAt = now(); }, run: (g, i) => showOrderTerms_(g, i), warn: () => "" },
      { id: "sendProof", need: "orders.details:edit", label: (s) => s.proofStatus === "revision" ? "Send a new design proof" : "Send the design proof",
        ok: (s) => adminFeatureOn_("designVerification") && s.needsDesignApproval === true && !s.designApprovedAt && !(Number(s.designsMissing) > 0) && s.proofStatus !== "pending" && designPending(s) === "approval",
        why: () => "", apply: (s) => { s.proofStatus = "pending"; }, run: (g, i) => sendDesignVerificationFor_(g, i), warn: () => "The customer is emailed the proof." },
      { id: "checkIn", need: "orders.stepsEarly:edit", label: () => "Check in the customer's garments", ok: (s) => ownGarmentsOn_() && Number(s.ownWaiting) > 0,
        why: (s) => waitingLine(s) ? "" : "Open the order to check in its garments",
        apply: (s) => { s.ownWaiting = Math.max(0, Number(s.ownWaiting) - 1); }, run: (g, i, s) => showGarmentCheckinFor_(g, i, waitingLine(s)), warn: () => "" },
      { id: "complete", need: "orders.stepsLate:edit", label: () => "Mark completed", ok: (s) => !s.completedAt && !s.voidedAt && (!!s.deliveredAt || !!s.digitalOnly),
        why: (s) => canCompleteOrder(s) ? "" : "A balance is still due", apply: (s) => { s.completedAt = now(); },
        run: (g, i) => completeOrdersAsk_(g, [i]), warn: () => "", undo: "completed" },
    ];
    FULFILLMENT_STAGES.filter(d => d.stage !== "blankShipped").forEach(d => list.push(stageHop(d)));
    return list;
  }
  const hopLabel = (h, s) => (typeof h.label === "function" ? h.label(s) : h.label);
  // Backward: one hop that takes a step back. kind: the step undone ("completed", "pod", or a stage).
  function backHops(s, orgId, orderId) {
    const out = [];
    const own = mine(orgId, orderId);
    if (s.completedAt && !s.voidedAt) out.push({ id: "reopen", need: "orders.stepsLate:edit", label: () => "Reopen it", apply: (x) => { x.completedAt = null; },
      why: () => "", run: async (g, i) => { if (await askConfirm_("Reopen order " + i + "?\n\nIt goes back on the board as delivered, to be completed again.", { confirmLabel: "Reopen" })) await completeOrders(g, [i], false); }, warn: () => "" });
    if (s.payOnDelivery && !s.paid && !s.completedAt) out.push({ id: "podOff", need: "orders.payOnDelivery:edit", label: () => "Take pay on delivery off",
      apply: (x) => { x.payOnDelivery = false; }, why: () => "", run: (g, i) => setPayOnDelivery_(g, i, false), warn: () => "" });
    if (s.paid && !s.completedAt) out.push({ id: "unpay", need: "", label: () => "", apply: (x) => { x.paid = false; x.paidForWork = false; }, why: () => "Void the payment in 💰 Payments", run: null, warn: () => "" });
    if (!s.completedAt) {
      Object.keys(LATER).forEach(stage => {
        const field = FULFILLMENT_FIELD[stage];
        if (!field || !s[field] || LATER[stage].some(f => s[f])) return;
        const base = { apply: (x) => { x[field] = null; if (stage === "blankReceived" || stage === "blankOrdered") x.blankReceivedAt = null; }, warn: () => "" };
        if (stage === "manufactured") { out.push(Object.assign(base, { id: "unmake", need: "", label: () => "", why: () => "Manufactured can't be taken back — the blanks were used.", run: null })); return; }
        const ownOne = own && own.kind === stage;
        if (ownOne) out.push(Object.assign(base, { id: "undo:" + stage, need: half(stage), label: () => "Take back " + lower1(STAGE_WORDS[stage]), why: () => "",
          run: (g, i) => undoCall(g, i, stage) }));
        else out.push(Object.assign(base, { id: "dates:" + stage, need: "orders.details:edit", label: () => "Change it in Dates… (clear " + lower1(STAGE_WORDS[stage]) + ")",
          why: () => adminCan_("orders.details", "edit") && adminPermOk_(half(stage)) ? ""
            : "Only your own step can be taken back, within " + UNDO_MINUTES + " minutes. Ask a manager to change it with Dates….",
          warn: () => stage === "shipped" ? "The customer was already emailed that it shipped." : "",
          run: (g, i) => { showToast("Clear the " + STAGE_WORDS[stage] + " date, then Save."); return showOrderDates_(g, i); } }));
      });
    }
    return out;
  }

  // ---- Where the card may go ------------------------------------------------------------------------------------------
  // → { [colKey]: { ok, why, chains: [[{ hop, s (after), step }]] } } for every column of the view.
  function targets(row, fo) {
    const api = B();
    const cols = api.columns();
    const from = api.columnOf(row);
    const s0 = simOf(row, fo);
    const found = {};
    const add = (colKey, chain, why) => {
      if (!colKey || colKey === from) return;
      const t = found[colKey] || (found[colKey] = { ok: false, why: "", chains: [], blocked: [] });
      if (why) t.blocked.push({ chain, why }); else t.chains.push(chain);
    };
    const all = hops();
    // Forward: every chain of up to MAX_HOPS hops that changes the step each time.
    const walk = (s, chain, seen, why) => {
      if (chain.length >= MAX_HOPS) return;
      for (const h of all) {
        if (!h.ok(s)) continue;
        const next = Object.assign({}, s); next.items = s.items;
        h.apply(next);
        const step = stepOf(next);
        if (seen.includes(step)) continue;
        const stop = why || h.why(s) || (!can(h.need) ? "Your role can't " + (VERB[h.id] || "do that") : "");
        const c = chain.concat([{ hop: h, s: next, before: s, step }]);
        add(api.columnOf(rowOf(row, next)), c, stop);
        walk(next, c, seen.concat([step]), stop);
      }
    };
    walk(s0, [], [stepOf(s0)], "");
    // Anything ahead reachable at all (a step back doesn't count: an order held at its step says what holds it).
    const reachable = Object.values(found).some(x => x.chains.length);
    // Backward: one hop.
    for (const h of backHops(s0, row.orgId, row.orderId)) {
      const next = Object.assign({}, s0); next.items = s0.items;
      h.apply(next);
      const step = stepOf(next);
      if (step === row.step) continue;
      const colKey = api.columnOf(rowOf(row, next));
      if (found[colKey] && found[colKey].chains.length) continue;
      add(colKey, [{ hop: h, s: next, before: s0, step }], h.why(s0) || (!can(h.need) ? "Your role can't " + (VERB[h.id.split(":")[0]] || "do that") : ""));
    }
    const ranks = Object.fromEntries(api.steps().map((s, i) => [s, i]));
    // A card drawn a while ago: the column its order is really in now (the full order is newer than the card).
    const nowStep = stepOf(s0), nowCol = nowStep !== row.step ? api.columnOf(rowOf(row, s0)) : "";
    const out = {};
    for (const c of cols) {
      if (c.key === from) { out[c.key] = { ok: false, here: true, why: "It's in this column", chains: [] }; continue; }
      const t = found[c.key];
      if (t && t.chains.length) {
        // The shortest chain for each first hop (a chooser when there are several: Mark as paid / Pay on delivery …).
        const best = new Map();
        t.chains.sort((a, b) => a.length - b.length).forEach(ch => { if (!best.has(ch[0].hop.id)) best.set(ch[0].hop.id, ch); });
        const chains = [...best.values()];
        const min = chains[0].length;
        out[c.key] = { ok: true, why: "", chains: chains.filter(ch => ch.length <= min + 1) };
        continue;
      }
      let why = t && t.blocked.length ? t.blocked.sort((a, b) => a.chain.length - b.chain.length)[0].why : "";
      if (!why) {
        const steps = c.steps || [];
        const forward = steps.some(st => ranks[st] > ranks[row.step]);
        if (nowCol && c.key === nowCol) why = "It's already there — refresh";
        else if (CLOSED.includes(row.step)) why = row.step === "completed" ? "Reopen it first" : "A cancelled or voided order stays where it is";
        else if (s0.pickup && steps.length && steps.every(st => st === "packedToShip" || st === "shipped")) why = "A pickup order isn't shipped: use Ready for pickup";
        else if (steps.length && steps.every(st => st === "cancelled" || st === "voided")) why = "Cancel or void it from its ⋯ menu";
        else if (steps.includes("inProduction") && (row.step === "readyToRun" || !steps.some(st => st !== "inProduction" && ranks[st] > ranks[row.step]))) why = "Start it on the Run order";
        else if (steps.includes("made") && ranks.made < ranks[row.step]) why = "Manufactured can't be taken back — the blanks were used.";
        else if (forward) why = reachable ? "That's more than " + MAX_HOPS + " steps away: move it a column or two at a time" : (HELD_BY[row.step] || "It can't go there yet");
        else why = "It can't go back there from " + api.stepLabel(row.step);
      }
      out[c.key] = { ok: false, why, chains: [] };
    }
    return out;
  }
  const chainText = (chain) => chain.map((n, i) => i ? lower1(hopLabel(n.hop, n.before)) : hopLabel(n.hop, n.before)).join(", then ");

  // ---- Running a move ---------------------------------------------------------------------------------------------------
  const running = new Set();
  // Waits until windows opened since `n` are closed (the handlers that open one and return at once).
  async function settled(n) {
    for (;;) {
      if (modalCount() <= n || !B() || !B().showing()) return;
      await sleep(250);
    }
  }
  function colLabel(colKey) { const c = (B() ? B().columns() : []).find(x => x.key === colKey); return c ? c.label : ""; }
  function placeOf(row) {
    const api = B(), k = api.columnOf(row);
    return k ? colLabel(k) : api.stepLabel(row.step) + " (not on this view)";
  }
  function chooseChain(orderId, label, chains) {
    return new Promise(resolve => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const { ov, close } = inventoryModal_("Move order " + escapeHtml(orderId) + " to " + escapeHtml(label),
        `<p class="cust-note" style="margin-top:0;">How?</p><div class="bd-choose">${chains.map((ch, i) => `<button type="button" class="admin-btn admin-btn-secondary" data-bd-pick="${i}">${escapeHtml(chainText(ch))}</button>`).join("")}</div>
         <div class="cust-dialog-actions"><button type="button" class="admin-btn admin-btn-secondary" data-bd-pick="-1">Cancel</button></div>`, 460, { onClose: () => finish(null) });
      ov.addEventListener("click", (e) => {
        const b = e.target.closest("[data-bd-pick]"); if (!b) return;
        const i = Number(b.dataset.bdPick);
        close(); finish(i >= 0 ? chains[i] : null);
      });
      const first = ov.querySelector("[data-bd-pick]"); if (first) first.focus();
    });
  }
  async function confirmChain(orderId, label, chain) {
    const warns = [...new Set(chain.map(n => n.hop.warn ? n.hop.warn(n.before) : "").filter(Boolean))];
    if (chain.length === 1 && !warns.length) return true;
    const danger = chain.some(n => n.hop.id === "manufactured");
    return askConfirm_(`Move order ${orderId} to ${label}?\n\n${chainText(chain)}.${chain.length > 1 ? " Each step asks for its details in turn." : ""}${warns.length ? "\n\n" + warns.join(" ") : ""}`,
      { confirmLabel: "Move", danger });
  }
  // A move: to a column (colKey), or one hop by itself (the menu's steps: opts.hopId).
  async function doMove(orgId, orderId, colKey, opts) {
    opts = opts || {};
    const api = B();
    if (!api) return;
    const k = keyOf(orgId, orderId);
    if (running.has(k)) return;
    running.add(k);
    const shown = api.order(orgId, orderId);
    let moved = false, lastUndo = "", target = colKey ? colLabel(colKey) : "";
    try {
      api.setPending(orgId, orderId, "Checking…");
      // Read before acting: the card as it is now, against the card as it was drawn.
      const fresh = await readRow(orgId, orderId);
      if (!fresh) { showToast("Order " + orderId + " isn't on the board any more.", true); return; }
      if (shown && !opts.menu && (fresh.fingerprint !== shown.fingerprint || fresh.step !== shown.step)) {
        const msg = "Changed by someone else — it's now in " + placeOf(fresh) + ".";
        showToast(msg, true); api.announce(msg); return;
      }
      // Someone else has the order open in Edit items (migrations/0127, the row's openBy): ask first.
      if (!(await okIfEditing(fresh))) return;
      const fo = await ensureFull(orgId, orderId, fresh.fingerprint, true);
      let chain;
      if (opts.hopId) {
        const s = simOf(fresh, fo);
        const h = hops().find(x => x.id === opts.hopId);
        // ("Set aside stock…" on an unpaid order is the same step, taken from the menu only: a card isn't dragged into it.)
        const setAside = h && h.id === "blanksFromStock" && !workCleared_(s) && !s.blankOrderedAt;
        if (!h || !(h.ok(s) || setAside)) { showToast("That step isn't open for order " + orderId + " any more.", true); return; }
        const why = h.why(s) || (!can(h.need) ? "Your role can't " + (VERB[h.id] || "do that") : "");
        if (why) { showToast(why, true); return; }
        const next = Object.assign({}, s); next.items = s.items; h.apply(next);
        chain = [{ hop: h, s: next, before: s, step: stepOf(next) }];
        target = placeOf(rowOf(fresh, next));
        if (h.warn && h.warn(s) && !(await confirmChain(orderId, target, chain))) return;
      } else {
        const t = targets(fresh, fo)[colKey];
        if (!t || !t.ok) { const why = (t && t.why) || "It can't go there."; showToast(why, true); api.announce(why); return; }
        chain = t.chains[0];
        if (t.chains.length > 1) { chain = await chooseChain(orderId, target, t.chains); if (!chain) return; }
        if (!(await confirmChain(orderId, target, chain))) return;
      }
      let before = fresh;
      for (let i = 0; i < chain.length; i++) {
        const n = chain[i];
        if (i) await ensureFull(orgId, orderId, before.fingerprint, true);
        const s = i ? simOf(before, await ensureFull(orgId, orderId, before.fingerprint)) : n.before;
        api.setPending(orgId, orderId, hopLabel(n.hop, s) + "…");
        const windows = modalCount();
        let res;
        try { res = await n.hop.run(orgId, orderId, s); }
        catch (e) { showToast("Couldn't do that: " + ((e && e.message) || "unknown error"), true); break; }
        if (res === "already") { const msg = "Already done by someone else — order " + orderId + " is drawn as it is now."; showToast(msg); api.announce(msg); break; }
        await settled(windows);
        const after = await readRow(orgId, orderId);
        if (!after || after.fingerprint === before.fingerprint) break;   // cancelled, or the server said no (its message is shown)
        moved = true;
        lastUndo = n.hop.undo || "";
        if (lastUndo) remember(orgId, orderId, lastUndo);
        before = after;
        if (after.step !== n.step) break;   // it went somewhere else than planned: stop and show where
      }
    } catch (e) {
      showToast("Couldn't move it: " + ((e && e.message) || "unknown error"), true);
    } finally {
      running.delete(k);
      if (B()) {
        api.setPending(orgId, orderId, null);
        try { await api.refresh([[orgId, orderId]]); } catch (e) { /* the next refresh draws it */ }
        const row = api.order(orgId, orderId);
        if (moved && row) {
          const where = placeOf(row);
          if (colKey && api.columnOf(row) !== colKey) showToast("Order " + orderId + " is now in " + where + ".");
          else api.announce("Moved order " + orderId + " to " + where + ".");
          if (lastUndo) undoToast("Order " + orderId + ": " + (lastUndo === "pod" ? "pay on delivery" : lower1(STAGE_WORDS[lastUndo] || lastUndo)) + ".", orgId, orderId);
        } else if (!moved) {
          const card = api.cardEl(orgId, orderId);
          if (card && opts.how === "keyboard") card.focus();
        }
      }
    }
  }

  // ---- Undo: your own step, within 15 minutes ------------------------------------------------------------------------
  const myMoves = new Map();   // key → { kind, at }
  function remember(orgId, orderId, kind) { myMoves.set(keyOf(orgId, orderId), { kind, at: Date.now() }); }
  function mine(orgId, orderId) {
    const m = myMoves.get(keyOf(orgId, orderId));
    if (m && Date.now() - m.at < UNDO_MINUTES * 60000) return m;
    if (m) myMoves.delete(keyOf(orgId, orderId));
    return null;
  }
  async function undoCall(orgId, orderId, stage) {
    await adminApi_({ action: "undoFulfillmentStage", orderId: String(orderId), stage, org: orgId });
    showToast("Took back " + lower1(STAGE_WORDS[stage] || stage) + " on order " + orderId + ".");
  }
  async function runUndo(orgId, orderId) {
    const api = B();
    const m = mine(orgId, orderId);
    if (!m) { showToast("It's been more than " + UNDO_MINUTES + " minutes. Ask a manager to change it with Dates….", true); return; }
    const k = keyOf(orgId, orderId);
    if (running.has(k)) return;
    running.add(k);
    try {
      if (api) api.setPending(orgId, orderId, "Taking it back…");
      if (m.kind === "completed") await completeOrders(orgId, [orderId], false);
      else if (m.kind === "pod") await setPayOnDelivery_(orgId, orderId, false);
      else await undoCall(orgId, orderId, m.kind);
      myMoves.delete(k);
    } catch (e) {
      showToast("Couldn't take it back: " + ((e && e.message) || "unknown error"), true);
    } finally {
      running.delete(k);
      if (B()) { B().setPending(orgId, orderId, null); try { await B().refresh([[orgId, orderId]]); } catch (e) { /* drawn later */ } }
    }
  }
  let undoTimer = null;
  function closeUndoToast() { clearTimeout(undoTimer); document.querySelectorAll(".bd-undo").forEach(el => el.remove()); }
  function undoToast(text, orgId, orderId) {
    closeUndoToast();
    const el = document.createElement("div");
    el.className = "bd-undo";
    el.setAttribute("role", "status");
    el.innerHTML = `<span>${escapeHtml(text)}</span><button type="button" class="admin-btn admin-btn-secondary" data-bd-undo>Undo</button><button type="button" class="bd-undo-x" aria-label="Close" title="Close">✕</button>`;
    document.body.appendChild(el);
    const arm = () => { clearTimeout(undoTimer); undoTimer = setTimeout(closeUndoToast, UNDO_TOAST_MS); };
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-bd-undo]")) { closeUndoToast(); runUndo(orgId, orderId); }
      else if (e.target.closest(".bd-undo-x")) closeUndoToast();
    });
    el.addEventListener("pointerenter", () => clearTimeout(undoTimer));
    el.addEventListener("pointerleave", arm);
    el.addEventListener("focusin", () => clearTimeout(undoTimer));
    el.addEventListener("focusout", arm);
    arm();
    const api = B();
    if (api) api.announce(text + " Undo is on the order's menu for " + UNDO_MINUTES + " minutes.");
  }

  // ---- Lighting up the columns ----------------------------------------------------------------------------------------
  // active: { orgId, orderId, from, targets (null while the order is read), over, how }
  let active = null;
  const PAINT = ["bd-drop-ok", "bd-drop-no", "bd-drop-wait", "bd-drop-from", "bd-drop-over"];
  function colEls(key) {
    const api = B();
    const heads = [...document.querySelectorAll("[data-board-col-head]")].filter(el => el.getAttribute("data-board-col-head") === key);
    return (api ? api.columnEls(key) : []).concat(heads);
  }
  function paint() {
    const api = B();
    if (!api || !active) return;
    for (const c of api.columns()) {
      const t = active.targets ? active.targets[c.key] : null;
      const cls = c.key === active.from ? "bd-drop-from" : !active.targets ? "bd-drop-wait" : t && t.ok ? "bd-drop-ok" : "bd-drop-no";
      for (const el of colEls(c.key)) {
        el.classList.remove(...PAINT);
        el.classList.add(cls);
        el.classList.toggle("bd-drop-over", c.key === active.over);
        if (!el.hasAttribute("data-bd-title0")) el.setAttribute("data-bd-title0", el.getAttribute("title") || "");
        if (cls === "bd-drop-no" && t && t.why) el.setAttribute("title", t.why);
        else if (cls === "bd-drop-ok") el.setAttribute("title", "Drop here: " + chainText(t.chains[0]));
      }
    }
    const card = api.cardEl(active.orgId, active.orderId);
    if (card) { card.classList.add("bd-grabbed"); card.setAttribute("aria-grabbed", "true"); }
  }
  function unpaint() {
    document.querySelectorAll(".bd-drop-ok, .bd-drop-no, .bd-drop-wait, .bd-drop-from, .bd-drop-over").forEach(el => el.classList.remove(...PAINT));
    document.querySelectorAll("[data-bd-title0]").forEach(el => { const t = el.getAttribute("data-bd-title0"); if (t) el.setAttribute("title", t); else el.removeAttribute("title"); el.removeAttribute("data-bd-title0"); });
    document.querySelectorAll(".bd-grabbed").forEach(el => { el.classList.remove("bd-grabbed"); el.removeAttribute("aria-grabbed"); });
  }
  // Starts lighting up for a card: the columns wait until its order is read, then each says yes or why not.
  function pickUp(card, how) {
    const api = B();
    const orgId = card.dataset.org, orderId = card.dataset.order;
    const row = api.order(orgId, orderId);
    if (!row) return null;
    const a = { orgId, orderId, row, from: api.columnOf(row), targets: null, over: null, how };
    active = a;
    paint();
    a.ready = ensureFull(orgId, orderId, row.fingerprint).then(fo => {
      if (active !== a) return a;
      try { a.targets = targets(row, fo); } catch (e) { a.targets = {}; console.error("Board moves:", e); }
      paint();
      if (a.onReady) a.onReady();
      return a;
    }, (e) => { if (active === a) { a.failed = (e && e.message) || "This order couldn't be read."; a.targets = {}; paint(); if (a.onReady) a.onReady(); } return a; });
    return a;
  }
  function putDown() { active = null; unpaint(); }

  // ---- Dragging with the pointer (mouse, pen; touch on a tablet with a short hold) --------------------------------------
  let drag = null, suppressClickUntil = 0;
  const lastCtx = { x: 0, y: 0, at: 0 };
  document.addEventListener("contextmenu", (e) => { lastCtx.x = e.clientX; lastCtx.y = e.clientY; lastCtx.at = Date.now(); }, true);
  function colAt(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    const cell = el.closest("[data-board-col]");
    if (cell) return cell.getAttribute("data-board-col");
    const head = el.closest("[data-board-col-head]");
    return head ? head.getAttribute("data-board-col-head") : null;
  }
  function onPointerDown(e, card) {
    const api = B();
    if (!api || drag || running.has(keyOf(card.dataset.org, card.dataset.order))) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const row = api.order(card.dataset.org, card.dataset.order);
    if (!row || CLOSED.includes(row.step) && row.step !== "completed") return;
    ensureFull(row.orgId, row.orderId, row.fingerprint).catch(() => { /* asked again on the drop */ });
    const touch = e.pointerType === "touch";
    // Text selected in the card (often a few letters left by the last drag's press) would be dragged by the browser
    // itself instead (its dragstart cancels the pointer): a press on the card lets go of it first.
    if (!touch) unselectIn(card);
    const phone = typeof adminIsMobile_ === "function" && adminIsMobile_();
    const d = drag = { card, id: e.pointerId, touch, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, armed: !touch, started: false, canDrag: !(touch && phone), ghost: null };
    if (touch) {
      d.holdTimer = setTimeout(() => { if (drag === d && !d.started) d.armed = true; }, HOLD_MS);
      d.longTimer = setTimeout(() => {
        if (drag !== d || d.started) return;
        endDrag(false);
        if (!document.querySelector(".bd-menu")) openMenu(card, null, { how: "longpress" });
      }, LONG_MS);
    }
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onCancel, true);
  }
  function unselectIn(el) {
    const sel = window.getSelection && window.getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed && sel.getRangeAt(0).intersectsNode(el)) sel.removeAllRanges();
  }
  function onMove(e) {
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    d.x = e.clientX; d.y = e.clientY;
    const dist = Math.hypot(d.x - d.x0, d.y - d.y0);
    if (!d.started) {
      if (dist < (d.touch ? 8 : MOVE_PX)) return;
      clearTimeout(d.longTimer);
      if (!d.armed || !d.canDrag) { endDrag(false); return; }   // a touch that moved at once is a scroll
      startDrag(d);
    }
    e.preventDefault();
    moveGhost(d);
    const board = document.getElementById("bdBoard");
    if (board) {
      const r = board.getBoundingClientRect();
      if (d.x < r.left + 40) board.scrollLeft -= 16; else if (d.x > r.right - 40) board.scrollLeft += 16;
    }
    if (d.y < 40) window.scrollBy(0, -14); else if (d.y > window.innerHeight - 40) window.scrollBy(0, 14);
    const over = colAt(d.x, d.y);
    if (active && over !== active.over) { active.over = over; paint(); }
    whyOnGhost(d);
  }
  function startDrag(d) {
    d.started = true;
    const r = d.card.getBoundingClientRect();
    d.dx = d.x0 - r.left; d.dy = d.y0 - r.top;
    const g = d.card.cloneNode(true);
    g.classList.add("bd-ghost");
    g.removeAttribute("tabindex"); g.removeAttribute("data-board-card"); g.setAttribute("aria-hidden", "true");
    g.style.width = r.width + "px";
    g.insertAdjacentHTML("beforeend", `<div class="bd-ghost-why"></div>`);
    document.body.appendChild(g);
    d.ghost = g;
    document.body.classList.add("bd-drag-on");
    const a = pickUp(d.card, "drag");
    if (a) a.onReady = () => whyOnGhost(d);
    moveGhost(d);
  }
  function moveGhost(d) { if (d.ghost) d.ghost.style.transform = `translate(${d.x - d.dx}px, ${d.y - d.dy}px) rotate(1.5deg)`; }
  function whyOnGhost(d) {
    const box = d.ghost && d.ghost.querySelector(".bd-ghost-why");
    if (!box || !active) return;
    const t = active.targets && active.over ? active.targets[active.over] : null;
    box.classList.toggle("bd-why-no", !!(t && !t.ok && !t.here));
    box.textContent = !active.over || (t && t.here) ? "" : !active.targets ? "Checking…" : t && t.ok ? "→ " + colLabel(active.over) : (t && t.why) || "";
  }
  function onUp(e) {
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    const was = d.started, over = was ? colAt(e.clientX, e.clientY) : null;
    const a = active;
    endDrag(was);
    if (!was || !a) return;
    suppressClickUntil = Date.now() + 400;
    if (!over || over === a.from) return;
    drop(a, over);
  }
  function onCancel(e) { if (drag && e.pointerId === drag.id) endDrag(drag.started); }
  function endDrag(started) {
    const d = drag;
    if (!d) return;
    clearTimeout(d.holdTimer); clearTimeout(d.longTimer);
    document.removeEventListener("pointermove", onMove, true);
    document.removeEventListener("pointerup", onUp, true);
    document.removeEventListener("pointercancel", onCancel, true);
    if (d.ghost) d.ghost.remove();
    if (started) unselectIn(d.card);   // what the press selected before the drag began
    document.body.classList.remove("bd-drag-on");
    drag = null;
    if (started) putDown();
  }
  // A held touch that moves drags the card instead of scrolling the page.
  document.addEventListener("touchmove", (e) => { if (drag && drag.touch && drag.canDrag && (drag.armed || drag.started)) e.preventDefault(); }, { passive: false });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && drag && drag.started) { e.preventDefault(); endDrag(true); B() && B().announce("Move cancelled."); } }, true);
  // A drop: the order's targets known → a column it can't go to says why at once; otherwise the move (which reads the
  // order again before anything is done).
  function drop(a, colKey) {
    const t = a.targets ? a.targets[colKey] : null;
    // Why it can't go there is information, not an error: a toast that fades (an error toast stays until closed and
    // could sit over the cards).
    if (t && !t.ok) { if (!t.here) { showToast(t.why || "It can't go there."); B().announce(t.why || "It can't go there."); } return; }
    doMove(a.orgId, a.orderId, colKey, { how: a.how });
  }

  // ---- Moving with the keyboard: Space picks up, Left / Right choose a column it can go to, Enter drops --------------
  let kb = null;
  function okCols(a) { const api = B(); return api.columns().filter(c => a.targets && a.targets[c.key] && a.targets[c.key].ok).map(c => c.key); }
  function startKb(card) {
    const api = B();
    const a = pickUp(card, "keyboard");
    if (!a) return;
    kb = a;
    api.announce("Picked up order " + a.orderId + ". Checking where it can go…");
    a.onReady = () => {
      if (kb !== a) return;
      if (a.failed) { api.announce(a.failed); cancelKb(true); return; }
      const list = okCols(a);
      if (!list.length) {
        api.announce("Order " + a.orderId + " can't be moved from here. " + (HELD_BY[a.row.step] ? HELD_BY[a.row.step] + ". " : "") + "Dropped.");
        cancelKb(true);
        return;
      }
      api.announce("Picked up order " + a.orderId + ". It can go to: " + list.map(colLabel).join(", ") + ". Use Left and Right to choose, Enter to drop, Escape to cancel.");
    };
  }
  function cancelKb(quiet) { if (!kb) return; kb = null; putDown(); if (!quiet && B()) B().announce("Move cancelled."); }
  function kbKey(e, card) {
    const api = B();
    const k = keyOf(card.dataset.org, card.dataset.order);
    if (kb && keyOf(kb.orgId, kb.orderId) !== k) cancelKb(true);
    if (!kb) {
      if (e.key === " " || e.key === "Spacebar") { if (!running.has(k)) startKb(card); return true; }
      return false;
    }
    if (e.key === "Escape") { cancelKb(); return true; }
    if (e.key === "Tab") { cancelKb(); return false; }
    if (!kb.targets) return ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Enter", " ", "Home", "End"].includes(e.key);
    const list = okCols(kb);
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
      if (!list.length) return true;
      const cols = api.columns().map(c => c.key);
      const cur = kb.over || kb.from;
      let next;
      if (e.key === "Home") next = list[0];
      else if (e.key === "End") next = list[list.length - 1];
      else if (e.key === "ArrowRight") next = list.find(x => cols.indexOf(x) > cols.indexOf(cur)) || list[list.length - 1];
      else next = [...list].reverse().find(x => cols.indexOf(x) < cols.indexOf(cur)) || list[0];
      kb.over = next;
      paint();
      const t = kb.targets[next];
      api.announce(colLabel(next) + ": " + chainText(t.chains[0]) + ".");
      const el = api.columnEls(next)[0];
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest", inline: "nearest" });
      return true;
    }
    if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
      const a = kb, to = kb.over;
      cancelKb(true);
      if (!to) { api.announce("No column chosen. Dropped where it was."); return true; }
      doMove(a.orgId, a.orderId, to, { how: "keyboard" });
      return true;
    }
    return ["ArrowUp", "ArrowDown"].includes(e.key);
  }

  // ---- The card's menu --------------------------------------------------------------------------------------------------
  // Groups in this order; each item: { label, act?, data?, why?, danger?, fn?, sub? }.
  const GROUPS = ["move", "steps", "payment", "shipping", "documents", "order", "closeOut", "danger"];
  let menuFns = [], menuFor = null, menuAt = 0;
  const kebab = (k) => k.replace(/[A-Z]/g, c => "-" + c.toLowerCase());
  function closeMenus(refocus) {
    document.querySelectorAll(".bd-menu").forEach(m => m.remove());
    document.removeEventListener("pointerdown", outsideMenu, true);
    // Opened from the Orders list (openListMenu): focus goes back to its ⋯ button; on the board, to the card.
    const back = !refocus || !menuFor ? null : menuFor.anchor ? (menuFor.anchor.isConnected ? menuFor.anchor : null) : B() ? B().cardEl(menuFor.orgId, menuFor.orderId) : null;
    menuFor = null;
    if (back && !modalCount()) back.focus({ preventScroll: true });
  }
  function outsideMenu(e) {
    if (menuFor && menuFor.anchor && menuFor.anchor.contains(e.target)) return;   // its own ⋯: the click closes it (openListMenu)
    if (!e.target.closest || !e.target.closest(".bd-menu")) closeMenus(false);
  }
  function itemHtml(it, orgId, orderId) {
    if (it.sep) return `<div class="bd-menu-sep" role="separator"></div>`;
    const cls = "bd-menu-item" + (it.danger ? " bd-menu-danger" : "");
    if (it.why && !it.act && !it.fn && !it.sub) {
      return `<button type="button" role="menuitem" tabindex="-1" class="${cls}" aria-disabled="true" data-bd-off title="${escapeHtml(it.why)}">${escapeHtml(it.label)}<span class="bd-menu-why">${escapeHtml(it.why)}</span></button>`;
    }
    if (it.sub) {
      const i = menuFns.push(it.sub) - 1;
      return `<button type="button" role="menuitem" tabindex="-1" class="${cls}" aria-haspopup="menu" aria-expanded="false" data-bd-sub="${i}">${escapeHtml(it.label)}<span class="bd-menu-sub-arrow" aria-hidden="true">▸</span></button>`;
    }
    if (it.fn) {
      const i = menuFns.push(it.fn) - 1;
      return `<button type="button" role="menuitem" tabindex="-1" class="${cls}" data-bd-fn="${i}">${escapeHtml(it.label)}</button>`;
    }
    const data = Object.entries(it.data || {}).map(([k, v]) => ` data-${kebab(k)}="${escapeHtml(String(v))}"`).join("");
    return `<button type="button" role="menuitem" tabindex="-1" class="${cls}" data-admin-action="${escapeHtml(it.act)}" data-org="${escapeHtml(orgId)}" data-order="${escapeHtml(orderId)}"${data}${it.title ? ` title="${escapeHtml(it.title)}"` : ""}>${escapeHtml(it.label)}</button>`;
  }
  function menuEl(items, orgId, orderId, label, sheet) {
    const m = document.createElement("div");
    m.className = "bd-menu" + (sheet ? " bd-menu-sheet" : "");
    m.setAttribute("role", "menu");
    m.setAttribute("aria-label", label);
    m.innerHTML = items.map(it => itemHtml(it, orgId, orderId)).join("");
    document.body.appendChild(m);
    m.addEventListener("click", (e) => menuClick(e, m));
    m.addEventListener("keydown", (e) => menuKey(e, m));
    return m;
  }
  function place(m, x, y, alignRight) {
    if (m.classList.contains("bd-menu-sheet")) return;
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, alignRight ? x - w : x)) + "px";
    m.style.top = Math.max(8, Math.min(window.innerHeight - h - 8, y)) + "px";
  }
  const btns = (m) => [...m.querySelectorAll(":scope > button")];
  function menuKey(e, m) {
    const list = btns(m), i = list.indexOf(document.activeElement);
    const go = (j) => { const b = list[(j + list.length) % list.length]; if (b) b.focus(); };
    if (e.key === "ArrowDown") { e.preventDefault(); go(i + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); go(i - 1); }
    else if (e.key === "Home") { e.preventDefault(); go(0); }
    else if (e.key === "End") { e.preventDefault(); go(list.length - 1); }
    else if (e.key === "ArrowRight" && document.activeElement && document.activeElement.hasAttribute("data-bd-sub")) { e.preventDefault(); openSub(document.activeElement, m); }
    else if ((e.key === "ArrowLeft" || e.key === "Escape") && m.dataset.parentIndex != null) { e.preventDefault(); closeSub(m); }
    else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeMenus(true); }
  }
  function closeSub(m) {
    const parent = m.bdParent;
    m.remove();
    if (parent && parent.isConnected) { parent.setAttribute("aria-expanded", "false"); parent.focus(); }
  }
  function openSub(btn, m) {
    document.querySelectorAll(".bd-menu").forEach(x => { if (x.bdParent && x !== m) x.remove(); });
    const items = menuFns[Number(btn.dataset.bdSub)] || [];
    const sheet = m.classList.contains("bd-menu-sheet");
    const all = sheet ? [{ label: "‹ Back", fn: "__back" }].concat(items) : items;
    const sub = menuEl(all, menuFor.orgId, menuFor.orderId, btn.textContent.replace("▸", "").trim(), sheet);
    sub.dataset.parentIndex = "1";
    sub.bdParent = btn;
    btn.setAttribute("aria-expanded", "true");
    const r = btn.getBoundingClientRect();
    if (!sheet) { place(sub, r.right - 4, r.top - 4, false); if (sub.getBoundingClientRect().left < r.right - 8) place(sub, r.left + 4, r.top - 4, true); }
    const first = btns(sub)[0]; if (first) first.focus();
  }
  function menuClick(e, m) {
    const b = e.target.closest("button");
    if (!b || !m.contains(b)) return;
    if (b.hasAttribute("data-bd-off")) { if (B()) B().announce(b.getAttribute("title") || ""); return; }
    if (b.hasAttribute("data-bd-sub")) { openSub(b, m); return; }
    if (b.hasAttribute("data-bd-fn")) {
      const fn = menuFns[Number(b.dataset.bdFn)];
      if (fn === "__back") { closeSub(m); return; }
      closeMenus(true);
      if (typeof fn === "function") fn();
      return;
    }
    // A data-admin-action item: the dispatcher (on the document, capture) already ran its handler.
    if (b.hasAttribute("data-admin-action")) closeMenus(true);
  }
  async function openMenu(card, anchor, ctx) {
    const api = B();
    if (!api || !card) return;
    const orgId = card.dataset.org, orderId = card.dataset.order;
    if (menuFor && menuFor.orgId === orgId && menuFor.orderId === orderId && Date.now() - menuAt < 700) return;   // long-press and contextmenu both
    closeMenus(false);
    if (kb) cancelKb(true);
    menuFns = []; menuFor = { orgId, orderId }; menuAt = Date.now();
    const sheet = typeof adminIsMobile_ === "function" && adminIsMobile_();
    const how = ctx && ctx.how;
    const pos = () => {
      if (how === "contextmenu" && Date.now() - lastCtx.at < 1500) return [lastCtx.x, lastCtx.y, false];
      const r = (anchor || card).getBoundingClientRect();
      return [r.right, r.bottom + 4, true];
    };
    const label = "Order " + orderId;
    let m = menuEl([{ label: "Loading…", why: " " }], orgId, orderId, label, sheet);
    place(m, ...pos());
    setTimeout(() => document.addEventListener("pointerdown", outsideMenu, true), 0);
    const row = api.order(orgId, orderId);
    let fo;
    try { fo = await ensureFull(orgId, orderId, row && row.fingerprint, !row); }
    catch (e) {
      if (!m.isConnected) return;
      closeMenus(false);
      showToast("Couldn't read the order: " + ((e && e.message) || "unknown error"), true);
      api.fallbackMenu(card, anchor || card.querySelector("[data-board-more]"));
      return;
    }
    if (!m.isConnected || !menuFor || menuFor.orderId !== orderId) return;
    const items = menuItems(orgId, orderId, row, fo);
    m.remove();
    menuFns = [];
    m = menuEl(items, orgId, orderId, label, sheet);
    place(m, ...pos());
    const first = btns(m).find(b => !b.hasAttribute("data-bd-off")) || btns(m)[0];
    if (first) first.focus();
  }
  // opts.list: the menu for the Orders list (openListMenu) — no Move to, Undo or Run order (the board's), no "Open in
  // Orders list" (it's there), and each step item runs the step as the list did (setOrderStage_), not a board move.
  function menuItems(orgId, orderId, row, fo, opts) {
    const api = B();
    const listMode = !!(opts && opts.list);
    const org = orgOf(orgId);
    let list = [];
    try { list = orderActionList_(org, fo, false); } catch (e) { console.error("Board menu:", e); list = []; }
    const groups = Object.fromEntries(GROUPS.map(g => [g, []]));
    const cancels = [], refunds = [], garments = [];
    const itemName = (id) => { const it = (fo.items || []).find(x => String(x.sheetRow != null ? x.sheetRow : x.id) === String(id)); return it ? it.name : ""; };
    for (const a of list) {
      if (!a || !a.act || (a.need && !adminPermOk_(a.need))) continue;
      if (a.act === "setOrderStage_") {
        const st = a.data.stage;
        groups.steps.push(!a.enabled ? { label: a.label, why: a.why || "Not yet" }
          : listMode ? { label: a.label, act: a.act, data: a.data, title: a.title }
          : { label: a.label, fn: () => doMove(orgId, orderId, null, { hopId: st, menu: true }) });
        continue;
      }
      if (a.act === "cancelLineItem") { cancels.push({ label: a.label, act: a.act, data: a.data, danger: true }); continue; }
      if (a.act === "setLineItemRefund") { refunds.push({ label: a.label, act: a.act, data: a.data, title: a.title }); continue; }
      const it = { label: a.label, act: a.act, data: a.data, title: a.title, danger: a.danger };
      if (!a.enabled) { it.why = a.why || "Not now"; delete it.act; }
      if (a.act === "showGarmentCheckinFor_" && a.data.item) it.label += " (" + itemName(a.data.item) + ")";
      if (a.act === "showPaymentsModal") {
        const sub = [{ label: "💰 Payments…", act: a.act, data: a.data }];
        if (adminCan_("orders.payments", "edit")) {
          if (!fo.voidedAt) sub.push({ label: "Record a payment…", act: a.act, data: { section: "payment" } }, { label: "Discount…", act: a.act, data: { section: "discount" } });
          if (!fo.voidedAt && adminFeatureOn_("discounts")) sub.push({ label: "Discount code…", act: a.act, data: { section: "code" } });
          if (!fo.voidedAt && adminFeatureOn_("giftCards")) sub.push({ label: "Gift card…", act: a.act, data: { section: "giftcard" } });
          sub.push({ label: "Refund…", act: a.act, data: { section: "refund" } });
          groups.payment.push({ label: "💰 Payments", sub });
        } else groups.payment.push(sub[0]);
        continue;
      }
      // Choose / Change garment (migrations/0134) is one submenu however many lines there are, as Cancel a line is.
      if (a.act === "chooseGarment_") { garments.push({ label: a.label.replace(/^(Choose|Change) garment: /, ""), act: a.act, data: a.data }); continue; }
      (groups[a.group] || groups.order).push(it);
    }
    // Move to ▸: the columns it can go to, then those it can't, each with why.
    if (row && !["cancelled", "voided"].includes(row.step)) {
      let t = {};
      try { t = targets(row, fo); } catch (e) { console.error("Board moves:", e); }
      const cols = api.columns();
      const yes = cols.filter(c => t[c.key] && t[c.key].ok).map(c => ({ label: c.label, fn: () => doMove(orgId, orderId, c.key, { how: "menu" }) }));
      const no = cols.filter(c => t[c.key] && !t[c.key].ok && !t[c.key].here).map(c => ({ label: c.label, why: t[c.key].why || "Not from here" }));
      groups.move.push({ label: "Move to", sub: yes.concat(yes.length && no.length ? [{ sep: true }] : [], no.length ? no : yes.length ? [] : [{ label: "Nowhere from here", why: HELD_BY[row.step] || " " }]) });
    }
    // Steps: the Run order for a card that's there, and taking back your own step.
    if (row && api && ["readyToRun", "inProduction"].includes(row.step) && api.canRunOrder()) groups.steps.push({ label: "Open in Run order", fn: () => api.openInRunOrder(orgId, orderId) });
    const own = listMode ? null : mine(orgId, orderId);
    if (own) groups.steps.unshift({ label: "Undo: " + (own.kind === "pod" ? "pay on delivery" : lower1(STAGE_WORDS[own.kind] || own.kind)), fn: () => runUndo(orgId, orderId) });
    if (!listMode) groups.order.unshift({ label: "Open in Orders list", fn: () => api.openOrder(orgId, orderId) });
    if (garments.length) groups.order.push({ label: "Choose garment", sub: garments });
    groups.order.push({ label: "Copy order #", fn: () => {
      try { navigator.clipboard.writeText(orderId).then(() => showToast("Copied " + orderId + "."), () => showToast("Couldn't copy.", true)); } catch (e) { showToast("Couldn't copy.", true); }
    } });
    if (refunds.length) groups.danger.unshift({ label: "Record a refund", sub: refunds });
    if (cancels.length) groups.danger.unshift({ label: "Cancel a line", sub: cancels, danger: true });
    const out = [];
    GROUPS.forEach(g => { if (!groups[g].length) return; if (out.length) out.push({ sep: true }); out.push(...groups[g]); });
    return out;
  }

  // The same menu for one row of the Orders list (admin.js openOrderMenu_, the row's ⋯ button): built from the order as the
  // list holds it (fo, already in full), opened under the button, and focus goes back to it when it closes.
  function openListMenu(anchor, orgId, orderId, fo) {
    if (!anchor || !fo) return;
    if (menuFor && menuFor.anchor === anchor) { closeMenus(true); return; }   // a second press on ⋯ closes it
    closeMenus(false);
    menuFns = []; menuFor = { orgId, orderId, anchor }; menuAt = Date.now();
    const sheet = typeof adminIsMobile_ === "function" && adminIsMobile_();
    const m = menuEl(menuItems(orgId, orderId, null, fo, { list: true }), orgId, orderId, "Order " + orderId, sheet);
    const r = anchor.getBoundingClientRect();
    place(m, r.right, r.bottom + 4, true);
    anchor.setAttribute("aria-expanded", "true");
    const off = () => anchor.setAttribute("aria-expanded", "false");
    new MutationObserver((_, obs) => { if (!m.isConnected) { off(); obs.disconnect(); } }).observe(document.body, { childList: true });
    setTimeout(() => document.addEventListener("pointerdown", outsideMenu, true), 0);
    const first = btns(m).find(b => !b.hasAttribute("data-bd-off")) || btns(m)[0];
    if (first) first.focus();
  }

  // ---- Hooks into the board page ---------------------------------------------------------------------------------------
  window.__boardHooks = Object.assign(window.__boardHooks || {}, {
    afterDraw() { if (active) paint(); },
    pointerdown(e, card) { onPointerDown(e, card); },
    cardClick(e) { if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); } },
    keydown(e, card) { return kbKey(e, card); },
    openMenu(card, anchor, ctx) { return openMenu(card, anchor, ctx); },
    // The board leaves its 90-second refresh while a card is held or a move runs.
    busy() { return !!(drag && drag.started) || !!kb || running.size > 0; },
  });
  // Leaving the board: nothing held, no menu.
  window.addEventListener("hashchange", () => { if (!B() || !B().showing()) { if (drag) endDrag(true); if (kb) cancelKb(true); closeMenus(false); closeUndoToast(); } });
  window.addEventListener("resize", () => closeMenus(false));
  // For the page's own use and tests: where a card may go, and moving it.
  window.__boardMoves = { targets: (row, fo) => targets(row, fo), stepOf, doMove, runUndo, ensureFull, openMenu, menuItems, openListMenu, askIfEditing };
})();
