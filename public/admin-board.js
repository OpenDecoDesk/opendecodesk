// Sales → Orders → Board (phase 12, migrations/0124): the open orders as cards in columns, one column per group of steps.
// admin.js loads this file on demand, the first time #orders/board is opened (ensureBoardPage_), and calls
// renderOrdersBoard(app, viewKey). The board stores nothing of its own about an order: the server works out each order's
// one step (functions/_lib/board.js orderStep) and its facts, and a view's columns are lists of steps, optionally narrowed
// by facts. The first column that matches wins; an order no column takes is counted in the footer, never dropped quietly.
//
// What it asks the server for (functions/api/orders.js):
//   listBoardViews → { views: [{ id, key, name, builtIn, isDefault, definition: { columns, lanes, filters, cardFields,
//                      sortInColumn } }], defaultViewId? }       (definition may come as JSON text; the views the role has)
//   getBoardOrders { viewId?, ids?, completedDays, cancelledDays } → { orders: [row], more, asOf }
//     row: { orderId, orgId, orgName, customerName, placedAt, dueDate, step, stepAt, pieces, decorations: [type keys],
//            facts: { rush, rushPayByPassed, late, dueSoon, noDueDate, balanceDue, payOnDelivery, net30, labelCreated,
//                     ownGarments, designsMissing, hasDigital, imported, fromQuote }, paid, payOnDelivery, net30, poStatus,
//            poNumber, rushRequested, rushPayBy, rushFeePending, rushFee, blankEstDelivery, ownWaiting, ownLines,
//            designsMissing, verification, verificationSentAt, blockers?: [{ key, text }], fingerprint,
//            total / balanceDue only for a role with orders.payments read,
//            openBy: [{ name, mode: 'editing' | 'viewing' }] — who else has the order open (migrations/0127) }
//   Anything missing is read as "not known": a fact may also come as a field of the row itself, a total as cents.
// A server without these actions (or a view list that can't be read) still gets a board: the built-in "All steps" view
// below, the browser's copy of the server's default.
//
// A classic script like admin-capacity.js: it uses admin.js's helpers as they are (adminApi_, adminSetHash, adminTitle_,
// adminPageHead_, adminCan_, adminFeatureOn_, adminIsMobile_, adminDate_, adminDateTime_, adminMoney_, localToday_,
// addDays_, ordersViewToggle_, runTypeChip_, runTypeLabel_, rushPill_, paidLabel_, net30Status_, openOrderFromDashboard_, adminLastShop_, adminWorkingOrgFilter_,
// inventoryModal_, homeHasAccount_, adminOrgs, adminPrefs, adminKey, _currentAdminHash) and storefront.js's (escapeHtml,
// showToast). It adds renderOrdersBoard(app, viewKey) and window.__board, the hooks the moves and the menu
// (public/admin-board-moves.js) and the views editor use. No data-admin-action here: listeners sit on the page's root.
(function () {
  "use strict";

  const PAGE = "orders/board";
  const CARDS_FIRST = 50, CARDS_MORE = 40, POLL_MS = 90000, DUE_SOON_DAYS = 2;
  const CLOSED = ["completed", "cancelled", "voided"];
  // The steps in board order (design before blanks, owner 2026-11-28), with the words a person reads.
  const STEPS = [
    ["unpaid", "Unpaid"], ["poNeeded", "PO needed"], ["poToCheck", "PO to check"], ["digitalOpen", "Digital, to close"],
    ["digitizing", "Digitizing"], ["proofToSend", "Proof to send"], ["proofOut", "Proof out"], ["proofChanges", "Changes requested"],
    ["blanksToOrder", "Blanks to order"], ["blanksOrdered", "Blanks ordered"], ["garmentsWaiting", "Waiting on garments"],
    ["readyToRun", "Ready to run"], ["inProduction", "In production"], ["made", "Made"],
    ["packedToShip", "Packed to ship"], ["packedForPickup", "Packed for pickup"], ["readyForPickup", "Ready for pickup"],
    ["shipped", "Shipped"], ["deliveredOpen", "Delivered"], ["completed", "Completed"], ["cancelled", "Cancelled"], ["voided", "Voided"],
  ];
  const STEP_LABEL = Object.fromEntries(STEPS);
  // Each step's Home tile, as functions/_lib/board.js HOME_OF_STEP has it (for the tiles' "on the board" links).
  const HOME_OF_STEP = {
    poNeeded: "new", poToCheck: "new", unpaid: "new", digitalOpen: "ship",
    digitizing: "paid", proofToSend: "paid", proofOut: "paid", proofChanges: "paid", blanksToOrder: "paid",
    blanksOrdered: "blanks", garmentsWaiting: "blanks", readyToRun: "run", inProduction: "run", made: "qa",
    packedToShip: "ship", packedForPickup: "ship", readyForPickup: "ship",
  };
  const STEP_RANK = Object.fromEntries(STEPS.map((s, i) => [s[0], i]));
  const CARD_FIELDS = ["id", "customer", "shop", "due", "rush", "qty", "decorations", "payment", "blockers", "aging", "total", "placed", "pills"];
  const DEFAULT_FIELDS = ["id", "customer", "shop", "due", "rush", "qty", "decorations", "payment", "blockers"];
  // "All steps", as functions/_lib/board.js BOARD_DEFAULT_VIEWS ships it: used only when the server's list can't be read.
  const FALLBACK_VIEW = {
    id: "", key: "all-steps", name: "All steps", builtIn: true, local: true,
    definition: {
      lanes: "none", sortInColumn: "due", cardFields: DEFAULT_FIELDS,
      columns: [
        { key: "not-paid", label: "Unpaid", steps: ["unpaid", "poNeeded", "poToCheck"] },
        { key: "design", label: "Design", steps: ["digitizing", "proofToSend", "proofOut", "proofChanges"] },
        { key: "blanks-to-order", label: "Paid · blanks to order", steps: ["blanksToOrder"] },
        { key: "blanks-ordered", label: "Blanks ordered", steps: ["blanksOrdered", "garmentsWaiting"] },
        { key: "ready", label: "Ready to run", steps: ["readyToRun"], wip: 15 },
        { key: "in-production", label: "In production", steps: ["inProduction"], wip: 10 },
        { key: "made", label: "Made · to QA", steps: ["made"] },
        { key: "packed", label: "Packed", steps: ["packedToShip", "packedForPickup", "readyForPickup", "digitalOpen"] },
        { key: "shipped", label: "Shipped", steps: ["shipped"] },
        { key: "delivered", label: "Delivered · to close", steps: ["deliveredOpen"] },
        { key: "completed", label: "Completed (14 days)", steps: ["completed"], collapsed: true, closedDays: 14 },
      ],
    },
  };
  const CANCELLED_COL = { key: "__cancelled", label: "Cancelled or voided", steps: ["cancelled", "voided"], closedDays: 14, extra: true };
  const LANES = {
    none: "No lanes", shop: "Shop", due: "Due date", decoration: "Decoration", rush: "Rush", payment: "Payment", customer: "Customer",
  };
  const DUE_LANES = [["overdue", "Overdue"], ["today", "Today"], ["week", "This week"], ["later", "Later"], ["none", "No due date"]];
  const PAY_LANES = [["paid", "Paid"], ["pod", "On delivery"], ["net30", "Net 30"], ["unpaid", "Unpaid"]];
  const PAY_FILTERS = [["", "Any payment"]].concat(PAY_LANES);
  const DUE_FILTERS = [["", "Any due date"], ["0", "Due today or late"], ["2", "Due within 2 days"], ["7", "Due within a week"], ["14", "Due within 2 weeks"]];

  // Kept while the admin is open: the filters typed on this visit, per view, and how many cards each cell shows.
  const visit = { filters: {}, shown: {}, mobileCol: {} };
  const S = { root: null, views: [], view: null, cols: [], orders: [], asOf: "", more: false, page: 0, pageSize: 1500, loading: false, busy: 0,
    listErr: "", loadErr: "", retryPage: null, polling: false, timer: null, pending: new Map(), seq: 0, money: false, lastLoad: 0, snapshot: null };
  // The moves, the menu and the views editor fill in window.__boardHooks: afterDraw(root, api), openMenu(card, anchor, ctx),
  // keydown(event, card, api) (true: handled), pointerdown(event, card, api), cardClick(event, card, api), editViews(ctx).
  // Each is optional, and read when it is needed, so the script that sets them may load before or after this one.
  const hook = (name) => { const h = window.__boardHooks; return h && typeof h[name] === "function" ? h[name] : null; };
  // Order ids as the server takes them: plain ids, or [orgId, orderId] pairs.
  const idList = (ids) => [...new Set((Array.isArray(ids) ? ids : [ids]).map(x => Array.isArray(x) ? String(x[1]) : x == null ? "" : String(x)).filter(Boolean))];
  // A control on the page by one of its data- values (no CSS.escape needed).
  const byData = (attr, value) => S.root ? [...S.root.querySelectorAll("[" + attr + "]")].find(el => el.getAttribute(attr) === value) || null : null;

  const stillOn = () => !!S.root && S.root.isConnected && /^orders\/board(\/|$)/.test(String(_currentAdminHash || ""));
  const plural = (n, one, many) => n + " " + (n === 1 ? one : (many || one + "s"));
  const keyOf = (orgId, orderId) => String(orgId || "") + "\u0001" + String(orderId || "");
  const parse = (v, fallback) => { if (v && typeof v === "object") return v; try { const x = JSON.parse(v); return x && typeof x === "object" ? x : fallback; } catch (e) { return fallback; } };
  const num = (v) => (v == null || v === "" || isNaN(Number(v)) ? null : Number(v));
  // A fact of the order: the server's facts object first, else a field of the row with that name.
  function fact(o, name) {
    if (o && o.facts && typeof o.facts === "object" && name in o.facts) return !!o.facts[name] && o.facts[name] !== 0;
    const v = o ? o[name] : undefined;
    return typeof v === "number" ? v > 0 : !!v;
  }
  // Money on the board: a role with orders.payments read (owner, 2026-11-28 — the Orders list follows the same rule).
  const moneyOn = () => adminCan_("orders.payments", "read");
  const totalOf = (o) => { const d = num(o.total); if (d != null) return d; const c = num(o.totalCents); return c != null ? c / 100 : null; };
  const balanceOf = (o) => { const d = num(o.balanceDue); if (d != null) return d; const c = num(o.balanceDueCents); return c != null ? c / 100 : null; };
  const piecesOf = (o) => num(o.pieces != null ? o.pieces : o.qty != null ? o.qty : o.totalQty);
  const isClosed = (o) => CLOSED.includes(o.step);
  const orgName = (o) => o.orgName || ((adminOrgs || []).find(x => x.orgId === o.orgId) || {}).name || o.orgId || "";

  // ---- Views ---------------------------------------------------------------------------------------------------------
  function cleanColumn(c, i) {
    if (!c || typeof c !== "object") return null;
    const steps = (Array.isArray(c.steps) ? c.steps : []).map(String).filter(s => s in STEP_LABEL);
    const where = c.where && typeof c.where === "object" ? c.where : {};
    return {
      key: String(c.key || "col" + i), label: String(c.label || "Column " + (i + 1)), steps,
      where: { all: (Array.isArray(where.all) ? where.all : []).map(String), none: (Array.isArray(where.none) ? where.none : []).map(String) },
      wip: num(c.wip) && c.wip > 0 ? Number(c.wip) : null, collapsed: !!c.collapsed,
      agingDays: num(c.agingDays) && c.agingDays > 0 ? Number(c.agingDays) : 3,
      closedDays: num(c.closedDays) && c.closedDays > 0 ? Math.min(90, Number(c.closedDays)) : null,
      catchAll: !!c.catchAll, extra: !!c.extra,
    };
  }
  function cleanView(v) {
    if (!v || typeof v !== "object") return null;
    const d = Object.assign({}, parse(v.definition, {}));
    ["columns", "lanes", "filters", "cardFields", "sortInColumn", "catchAll"].forEach(k => { if (d[k] == null && v[k] != null) d[k] = v[k]; });
    const columns = (Array.isArray(d.columns) ? d.columns : []).map(cleanColumn).filter(Boolean);
    if (d.catchAll && typeof d.catchAll === "object") columns.push(cleanColumn({ key: "__other", label: d.catchAll.label || "Other", catchAll: true }, columns.length));
    const fields = (Array.isArray(d.cardFields) ? d.cardFields : DEFAULT_FIELDS).map(String).filter(f => CARD_FIELDS.includes(f));
    return {
      id: v.id == null ? "" : String(v.id), key: String(v.key || (v.id != null ? v.id : "")), name: String(v.name || "Board"),
      builtIn: !!v.builtIn, isDefault: !!v.isDefault, local: !!v.local,
      lanes: d.lanes in LANES ? d.lanes : "none", sort: ["due", "placed", "aging", "customer"].includes(d.sortInColumn) ? d.sortInColumn : "due",
      fields: new Set(fields.length ? fields : DEFAULT_FIELDS), filters: d.filters && typeof d.filters === "object" ? d.filters : {}, columns,
    };
  }
  async function loadViews() {
    S.listErr = "";
    let d = null;
    try { d = await adminApi_({ action: "listBoardViews" }); } catch (e) { S.listErr = e.message || "unknown error"; }
    const views = (d && Array.isArray(d.views) ? d.views : []).map(cleanView).filter(v => v && v.columns.length);
    if (d && d.defaultViewId != null) views.forEach(v => { v.isDefault = v.id === String(d.defaultViewId) || v.key === String(d.defaultViewId); });
    S.views = views.length ? views : [cleanView(FALLBACK_VIEW)];
  }
  // Which view: the address's, else the one this person used last, else their role's default, else the first.
  function pickView(want) {
    const find = (k) => k != null && k !== "" ? S.views.find(v => v.key === String(k) || v.id === String(k)) : null;
    return find(want) || find(prefs().viewId) || S.views.find(v => v.isDefault) || S.views[0];
  }

  // ---- The person's choices: the view last used and the collapsed columns and lanes, per view ------------------------
  // On the account (admin-users savePrefs { board }) when signed in with one, with this browser's copy as the fallback.
  const mem = {};
  function prefs() {
    const acct = typeof homeHasAccount_ === "function" && homeHasAccount_() && adminPrefs && adminPrefs.board && typeof adminPrefs.board === "object" ? adminPrefs.board : null;
    if (acct) return acct;
    try { return JSON.parse(localStorage.getItem("odd_board") || "null") || mem; } catch (e) { return mem; }
  }
  function savePrefs(patch) {
    const cur = prefs();
    const next = { viewId: cur.viewId != null ? cur.viewId : null, collapsed: Object.assign({}, cur.collapsed || {}), lanesCollapsed: Object.assign({}, cur.lanesCollapsed || {}) };
    if ("viewId" in patch) next.viewId = patch.viewId;
    if (patch.collapsed) Object.assign(next.collapsed, patch.collapsed);
    if (patch.lanesCollapsed) Object.assign(next.lanesCollapsed, patch.lanesCollapsed);
    // Only the 20 views used last are kept (the account's settings have a size limit).
    ["collapsed", "lanesCollapsed"].forEach(k => { const ks = Object.keys(next[k]); if (ks.length > 20) ks.slice(0, ks.length - 20).forEach(x => delete next[k][x]); });
    Object.assign(mem, next);
    try { localStorage.setItem("odd_board", JSON.stringify(next)); } catch (e) { /* a private window: this visit only */ }
    if (!(typeof homeHasAccount_ === "function" && homeHasAccount_())) return;
    adminPrefs = Object.assign({}, adminPrefs, { board: next });   // this visit follows at once; the save goes on behind
    fetch("/api/admin-users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "savePrefs", key: adminKey, prefs: { board: next } }) })
      .then(r => r.json().catch(() => null)).then(d => { if (d && d.status === "ok" && d.prefs && typeof d.prefs === "object" && d.prefs.board) adminPrefs = d.prefs; })
      .catch(() => { /* kept in this browser */ });
  }
  const viewPrefKey = () => (S.view && (S.view.key || S.view.id)) || "all-steps";
  function collapsedCols() {
    const saved = (prefs().collapsed || {})[viewPrefKey()];
    return new Set(Array.isArray(saved) ? saved : S.cols.filter(c => c.collapsed).map(c => c.key));
  }
  function collapsedLanes() { const saved = (prefs().lanesCollapsed || {})[viewPrefKey()]; return new Set(Array.isArray(saved) ? saved : []); }

  // ---- Filters (a view's defaults, changed for this visit) -----------------------------------------------------------
  function filters() {
    const k = viewPrefKey();
    if (!visit.filters[k]) {
      const d = (S.view && S.view.filters) || {};
      // orgIds: the view's shops when it names two or more (one is the Shop filter itself); "*" in the Shop filter is all.
      visit.filters[k] = { q: "", orgId: Array.isArray(d.orgIds) && d.orgIds.length === 1 ? String(d.orgIds[0]) : "",
        orgIds: Array.isArray(d.orgIds) && d.orgIds.length > 1 ? d.orgIds.map(String) : [],
        deco: Array.isArray(d.decorations) && d.decorations.length === 1 ? String(d.decorations[0]) : "", rushOnly: !!d.rushOnly,
        due: d.dueWithinDays != null && d.dueWithinDays !== "" ? String(d.dueWithinDays) : "",
        payment: Array.isArray(d.payment) && d.payment.length === 1 ? String(d.payment[0]) : "", showCancelled: false };
    }
    return visit.filters[k];
  }
  function payKind(o) {
    if (o.paid) return "paid";
    if (fact(o, "payOnDelivery")) return "pod";
    if (fact(o, "net30")) return "net30";
    return "unpaid";
  }
  function dueKind(o) {
    const due = String(o.dueDate || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return "none";
    const today = localToday_();
    if (due < today) return "overdue";
    if (due === today) return "today";
    return due <= addDays_(today, 6) ? "week" : "later";
  }
  function passes(o, f) {
    if (!f.showCancelled && (o.step === "cancelled" || o.step === "voided")) return false;
    // The menu bar's working shop narrows the board to that shop; on All shops the view's own shops (one or several) apply.
    const bar = adminWorkingOrgFilter_();
    if (bar) { if (o.orgId !== bar) return false; }
    else {
      if (f.orgId && f.orgId !== "*" && o.orgId !== f.orgId) return false;
      if (!f.orgId && f.orgIds && f.orgIds.length && !f.orgIds.includes(o.orgId)) return false;
    }
    if (f.deco && !(Array.isArray(o.decorations) && o.decorations.includes(f.deco))) return false;
    if (f.rushOnly && !(fact(o, "rush") || o.rushRequested)) return false;
    if (f.payment && payKind(o) !== f.payment) return false;
    if (f.due !== "") {
      const due = String(o.dueDate || "").slice(0, 10);
      if (!due || due > addDays_(localToday_(), Number(f.due) || 0)) return false;
    }
    const q = String(f.q || "").trim().toLowerCase();
    if (q) {
      const hay = [o.orderId, o.customerName, o.customerEmail, o.email, o.phone, o.company, orgName(o)].map(x => String(x || "").toLowerCase()).join(" \u0001 ");
      if (!q.split(/\s+/).every(w => hay.includes(w))) return false;
    }
    return true;
  }

  // ---- Columns ------------------------------------------------------------------------------------------------------
  // A step a switched-off feature can't reach (digitizing needs Production, proofs need Design verification, garments
  // need Customer-supplied garments). A column whose every step is off is left out — unless an order is in it anyway.
  function stepOn(step) {
    if (step === "digitizing") return adminFeatureOn_("production");
    if (step === "proofToSend" || step === "proofOut" || step === "proofChanges") return adminFeatureOn_("designVerification");
    if (step === "garmentsWaiting") return typeof ownGarmentsOn_ !== "function" || ownGarmentsOn_();
    if (step === "poNeeded" || step === "poToCheck") return S.orders.some(o => fact(o, "net30"));
    return true;
  }
  function resolveColumns() {
    const view = S.view;
    const f = filters();
    const cols = view.columns.filter(c => c.catchAll || !c.steps.length || c.steps.some(stepOn) || S.orders.some(o => c.steps.includes(o.step)));
    if (f.showCancelled && !cols.some(c => c.steps.includes("cancelled") || c.steps.includes("voided"))) cols.push(cleanColumn(CANCELLED_COL, cols.length));
    S.cols = cols;
  }
  function whereOk(c, o) { return c.where.all.every(k => fact(o, k)) && !c.where.none.some(k => fact(o, k)); }
  function columnOf(o) {
    for (const c of S.cols) if (!c.catchAll && c.steps.includes(o.step) && whereOk(c, o)) return c;
    const other = S.cols.find(c => c.catchAll);
    return other && !isClosed(o) ? other : null;
  }
  // How many days back closed orders are asked for: the longest window of a column that shows them (1–90 days).
  function closedDays() {
    const ds = S.cols.filter(c => c.steps.some(s => CLOSED.includes(s))).map(c => c.closedDays || 14);
    return ds.length ? Math.max.apply(null, ds) : 0;
  }

  // ---- Loading --------------------------------------------------------------------------------------------------------
  function cleanRow(o) {
    if (!o || typeof o !== "object" || o.orderId == null) return null;
    const r = Object.assign({}, o);
    r.orderId = String(o.orderId); r.orgId = String(o.orgId || "");
    if (!(r.step in STEP_LABEL)) r.step = String(o.step || "");
    if (!Array.isArray(r.decorations)) r.decorations = parse(r.decorations, []);
    if (!Array.isArray(r.decorations)) r.decorations = [];
    return r;
  }
  async function ask(ids, known, page) {
    // completedDays / cancelledDays: how far back closed orders come (db.js getBoardOrders; 0 = none). Cancelled and
    // voided ones only with Show cancelled ticked.
    const cd = closedDays(), showC = !!filters().showCancelled;
    const body = { action: "getBoardOrders", closedDays: cd, completedDays: S.cols.some(c => c.steps.includes("completed")) ? cd : 0,
      cancelledDays: showC ? (cd || 14) : 0, includeCancelled: showC };
    if (S.view && !S.view.local && S.view.id) body.viewId = /^\d+$/.test(S.view.id) ? Number(S.view.id) : S.view.id;
    if (ids) body.ids = ids;
    else {
      body.poll = true;
      const f = filters(), bar = adminWorkingOrgFilter_();
      const shops = bar ? [bar] : !f.orgId ? f.orgIds : f.orgId === "*" ? [] : [f.orgId];
      if (shops && shops.length) body.orgIds = shops;
      if (f.due !== "") body.dueThrough = addDays_(localToday_(), Number(f.due) || 0);
      if (page) body.openOffset = page * S.pageSize;
      if (known) { body.known = known; body.delta = true; }
    }
    const d = await adminApi_(body);
    if (known && d.unchanged) return { unchanged: true, asOf: d.asOf, openBy: d.openBy };
    // Each shop's pay on delivery and Net 30 rules, where admin.js's menu (orderActionList_) reads them.
    if (d && d.rules && typeof d.rules === "object") for (const [orgId, r] of Object.entries(d.rules)) {
      if (r && r.payOnDelivery) (window._ordersPod = window._ordersPod || {})[orgId] = r.payOnDelivery;
      if (r && r.net30) (window._ordersNet30 = window._ordersNet30 || {})[orgId] = r.net30;
    }
    return { delta: !!known && d.delta === true, gone: d.gone, inStock: d.inStock, openBy: d.openBy, rows: (Array.isArray(d.orders) ? d.orders : []).map(cleanRow).filter(Boolean), more: !!d.more, max: d.max, asOf: d.asOf || new Date().toISOString(), money: d.money, snapshot: d.snapshot };
  }
  function resetPaging() {
    S.page = 0;
    S.more = false;
    S.retryPage = null;
    S.loadErr = "";
  }
  // The cards that changed, into the ones on the board: each row replaces its card or is added, `gone` leave. The order of
  // S.orders is the server's (open ones as placed, then the closed), which settles cards that sort alike in a column.
  function applyChanges(a) {
    const gone = new Set((a.gone || []).map(String)), fresh = new Map(a.rows.map(r => [r.orderId, r]));
    const list = S.orders.filter(o => !gone.has(o.orderId)).map(o => { const r = fresh.get(o.orderId); fresh.delete(o.orderId); return r || o; });
    list.push(...fresh.values());
    const rank = (o) => isClosed(o) ? 1 : 0, at = (o) => String(o.placedAt || "");
    list.sort((x, y) => rank(x) - rank(y) || (rank(x) ? 0 : at(x).localeCompare(at(y))));
    if (Array.isArray(a.inStock)) {
      const has = new Set(a.inStock.map(String));
      for (const o of list) if (o.step === "blanksToOrder" && has.has(o.orderId)) o.blanksInStock = true; else delete o.blanksInStock;
    }
    S.orders = list;
    showOpenBy(a.openBy);
  }
  function showOpenBy(openBy) {
    if (openBy) for (const o of S.orders) o.openBy = openBy[o.orderId] || [];
  }
  function emptyOpenPage() {
    return S.page > 0 && !S.orders.some(o => !isClosed(o));
  }
  // Only automatic checks may reuse the current cards. A failed request clears the token.
  async function loadAll(checkOnly = false, page = S.page) {
    const my = ++S.seq;
    const known = checkOnly ? S.snapshot : null;
    S.snapshot = null;
    S.polling = checkOnly;
    S.loading = true; drawStatus();
    try {
      const a = await ask(null, known, page);
      if (my !== S.seq || !stillOn()) return;
      if (a.delta) applyChanges(a);
      else if (!a.unchanged) {
        S.orders = a.rows; S.more = a.more; S.page = page;
        if (Number.isSafeInteger(a.max) && a.max > 0) S.pageSize = a.max;
      }
      else showOpenBy(a.openBy);
      S.snapshot = a.unchanged ? known : a.snapshot;
      // More open orders than one page holds now: the next check reads the page as the server cuts it.
      if (a.delta && S.orders.filter(o => !isClosed(o)).length > S.pageSize) S.snapshot = null;
      S.reads = (S.reads || 0) + 1;
      S.asOf = a.asOf; S.lastLoad = Date.now();
      // An automatic refresh of the visible page cannot resolve a failed page change.
      if (!checkOnly || S.retryPage === page) { S.loadErr = ""; S.retryPage = null; }
      if (a.money === false) S.money = false;
    } catch (e) {
      if (my !== S.seq || !stillOn()) return;
      if (!checkOnly || S.retryPage == null) {
        S.loadErr = e.message || "unknown error";
        S.retryPage = page;
      }
    } finally { if (my === S.seq) S.loading = false; }
    draw();
  }
  // Some orders afresh (after an action): each row replaces the one on the board; an order the server no longer sends
  // leaves the board. orderIds: plain ids (every shop) or [orgId, orderId] pairs.
  async function refreshIds(ids) {
    const list = idList(ids);
    if (!list.length) return loadAll();
    S.busy++;
    try {
      let a, reads, tries = 0;
      // The whole board was read while these were on their way: they may be the older of the two, and the next check
      // wouldn't say so. Ask again; if it keeps happening, the next check reads every card.
      do { reads = S.reads; a = await ask(list); } while (stillOn() && reads !== S.reads && ++tries < 3);
      if (!stillOn()) return a.rows;
      if (reads !== S.reads) S.snapshot = null;
      const got = new Map(a.rows.map(r => [keyOf(r.orgId, r.orderId), r]));
      const asked = new Set(list);
      S.orders = S.orders.filter(o => !asked.has(o.orderId) || got.has(keyOf(o.orgId, o.orderId)));
      for (const r of a.rows) {
        const i = S.orders.findIndex(o => keyOf(o.orgId, o.orderId) === keyOf(r.orgId, r.orderId));
        if (i >= 0) S.orders[i] = r; else S.orders.push(r);
      }
      draw();
      return a.rows;
    } finally { S.busy--; }
  }

  // ---- Cards ----------------------------------------------------------------------------------------------------------
  function dueHtml(o) {
    const due = String(o.dueDate || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return "";
    const today = localToday_();
    const gone = ["shipped", "deliveredOpen", "completed", "cancelled", "voided"].includes(o.step);
    const late = o.facts && "late" in o.facts ? !!o.facts.late : (!gone && due < today);
    const soon = o.facts && "dueSoon" in o.facts ? !!o.facts.dueSoon : (!gone && !late && due <= addDays_(today, DUE_SOON_DAYS));
    const day = adminDate_(due, { month: "short", day: "numeric" });
    if (late) return `<span class="bd-due bd-due-late" title="Due ${escapeHtml(day)}, not shipped or delivered yet">LATE · ${escapeHtml(day)}</span>`;
    return `<span class="bd-due${soon ? " bd-due-soon" : ""}">Due ${escapeHtml(day)}</span>`;
  }
  function agingOf(o) {
    if (isClosed(o)) return null;
    const at = o.stepAt || o.placedAt;
    const t = at ? new Date(at).getTime() : NaN;
    return isNaN(t) ? null : Math.max(0, Math.floor((Date.now() - t) / 86400000));
  }
  // What the order is waiting on, from the server's list when it sends one, else worked out from its facts.
  function blockersOf(o) {
    if (Array.isArray(o.blockers)) return o.blockers.map(b => typeof b === "string" ? b : (b && b.text) || "").filter(Boolean);
    const out = [];
    const po = typeof net30Status_ === "function" ? net30Status_(o) : "";
    if (po === "PO needed" || po === "PO to check") out.push(po);
    const waiting = num(o.ownWaiting);
    if (waiting > 0) out.push(`Waiting on garments (${waiting}${num(o.ownLines) ? " of " + num(o.ownLines) : ""} line${(num(o.ownLines) || waiting) === 1 ? "" : "s"})`);
    else if (fact(o, "ownGarments") && o.step === "garmentsWaiting") out.push("Waiting on garments");
    const missing = num(o.designsMissing);
    if (missing > 0 || (missing == null && fact(o, "designsMissing"))) out.push(missing > 1 ? missing + " order designs not uploaded" : "Order design not uploaded");
    const proof = String(o.verification || "");
    if (o.step !== "proofOut" && o.step !== "proofChanges" && o.step !== "proofToSend" && !o.designApprovedAt) {
      if (proof === "revision") out.push("Changes requested");
      else if (proof === "pending") { const d = o.verificationSentAt ? Math.floor((Date.now() - new Date(o.verificationSentAt).getTime()) / 86400000) : null; out.push(d != null && d >= 0 ? `Proof out ${d}d` : "Proof out"); }
    }
    if (o.step === "proofOut" && o.verificationSentAt) { const d = Math.floor((Date.now() - new Date(o.verificationSentAt).getTime()) / 86400000); if (d >= 1) out.push(`Proof out ${d}d`); }
    if (o.step === "blanksToOrder" && o.blanksInStock) out.push("Blanks are in stock");
    if (o.step === "blanksOrdered" && o.blankEstDelivery) out.push("Blanks due " + adminDate_(String(o.blankEstDelivery).slice(0, 10), { month: "numeric", day: "numeric" }));
    if (fact(o, "labelCreated") && !["shipped", "deliveredOpen", "completed"].includes(o.step)) out.push("Label created, not shipped");
    const bal = balanceOf(o);
    if (S.money && bal > 0 && STEP_RANK[o.step] >= STEP_RANK.packedToShip && !isClosed(o)) out.push("Balance due " + adminMoney_(bal));
    if (fact(o, "rushPayByPassed")) out.push("Pay-by passed");
    return out;
  }
  function shipChip(o, col) {
    const kinds = ["packedToShip", "packedForPickup", "readyForPickup", "digitalOpen"];
    if (!kinds.includes(o.step) || col.steps.filter(s => kinds.includes(s)).length < 2) return "";
    const t = o.step === "packedToShip" ? ["ship", "Ship"] : o.step === "packedForPickup" ? ["pickup", "Pickup"] : o.step === "readyForPickup" ? ["pickup", "Pickup · ready"] : ["digital", "Digital"];
    return `<span class="bd-chip bd-chip-${t[0]}">${t[1]}</span>`;
  }
  function stepNote(o, col) {
    // A column of several steps says which one this card is at (Design: "Proof out"), except the Packed chips above.
    if (col.steps.length < 2 || shipChip(o, col)) return "";
    return `<span class="bd-step">${escapeHtml(STEP_LABEL[o.step] || o.step)}</span>`;
  }
  // Who else has the order open (migrations/0127, the row's openBy: editing first): "Sam is editing" or "Sam is
  // looking", and how many when more than one. Never the person looking at the board.
  function openByOf(o) {
    return (Array.isArray(o.openBy) ? o.openBy : []).filter(p => p && typeof p.name === "string" && p.name.trim())
      .map(p => ({ name: p.name.trim(), mode: p.mode === "editing" ? "editing" : "viewing" }));
  }
  function presenceText(p) { return p.name + (p.mode === "editing" ? " is editing" : " is looking"); }
  function presenceHtml(o) {
    const who = openByOf(o);
    if (!who.length) return "";
    const first = who[0], more = who.length > 1 ? ` <span class="bd-presence-count">+${who.length - 1}</span>` : "";
    return `<div class="bd-line"><span class="bd-presence bd-presence-${first.mode}" title="${escapeHtml(who.map(presenceText).join(" · "))}">${escapeHtml(presenceText(first))}${more}</span></div>`;
  }
  function cardHtml(o, col, showShop) {
    const f = S.view.fields;
    const k = keyOf(o.orgId, o.orderId);
    const pend = S.pending.get(k);
    const age = agingOf(o), n = col.agingDays || 3;
    const ageCls = age == null ? "" : age >= 2 * n ? " bd-age-red" : age >= n ? " bd-age-amber" : "";
    const blockers = f.has("blockers") ? blockersOf(o) : [];
    const pieces = piecesOf(o), total = totalOf(o);
    const pills = [];
    if (f.has("pills")) {
      if (fact(o, "imported")) pills.push("Imported");
      if (fact(o, "fromQuote")) pills.push("From quote");
      if (o.fundraiserId || fact(o, "fundraiser")) pills.push("Fundraiser");
    }
    const name = String(o.customerName || "").trim();
    const label = `Order ${o.orderId}${name ? ", " + name : ""}${o.dueDate ? ", due " + adminDate_(String(o.dueDate).slice(0, 10), { month: "short", day: "numeric" }) : ""}`;
    const line = (bits) => bits.filter(Boolean).length ? `<div class="bd-line">${bits.filter(Boolean).join(" ")}</div>` : "";
    return `<div class="bd-card${ageCls}${pend ? " bd-pending" : ""}" role="listitem" tabindex="-1" data-board-card data-org="${escapeHtml(o.orgId)}" data-order="${escapeHtml(o.orderId)}" data-step="${escapeHtml(o.step)}" data-placed="${escapeHtml(o.placedAt || "")}" aria-label="${escapeHtml(label)}"${pend ? ' aria-busy="true"' : ""}>
      <div class="bd-card-top">
        <span class="bd-card-id">${f.has("id") ? `<strong>${escapeHtml(o.orderId)}</strong>` : ""}${f.has("customer") && name ? ` <span class="bd-card-name">${escapeHtml(name)}</span>` : ""}</span>
        <button type="button" class="bd-more" data-board-more aria-haspopup="menu" aria-label="Actions for order ${escapeHtml(o.orderId)}" title="Actions">⋯</button>
      </div>
      ${f.has("shop") && showShop ? `<div class="bd-shop">${escapeHtml(orgName(o))}</div>` : ""}
      ${line([f.has("due") ? dueHtml(o) : "", f.has("rush") && typeof rushPill_ === "function" ? rushPill_(o) : "", stepNote(o, col), shipChip(o, col)])}
      ${line([f.has("qty") && pieces != null ? `<span class="bd-qty">${escapeHtml(plural(pieces, "piece"))}</span>` : "",
        f.has("decorations") ? (o.decorations || []).map(t => typeof runTypeChip_ === "function" ? runTypeChip_(t) : `<span class="ro-chip">${escapeHtml(t)}</span>`).join(" ") : ""])}
      ${line([f.has("payment") ? `<span class="bd-pay bd-pay-${payKind(o)}">${escapeHtml(typeof paidLabel_ === "function" ? paidLabel_(o) : payKind(o))}</span>` : "",
        f.has("total") && S.money && total != null ? `<span class="bd-total">${escapeHtml(adminMoney_(total))}</span>` : ""])}
      ${blockers.length ? `<ul class="bd-blockers">${blockers.slice(0, 2).map(b => `<li>${escapeHtml(b)}</li>`).join("")}${blockers.length > 2 ? `<li class="bd-blockers-more" title="${escapeHtml(blockers.slice(2).join(" · "))}">+${blockers.length - 2}</li>` : ""}</ul>` : ""}
      ${line([f.has("aging") && age != null ? `<span class="bd-aging">${age === 0 ? "Today" : age + "d"} in this step</span>` : "",
        f.has("placed") && o.placedAt ? `<span class="bd-placed">Placed ${escapeHtml(adminDate_(o.placedAt, { month: "short", day: "numeric" }))}</span>` : "",
        pills.map(p => `<span class="bd-pill">${escapeHtml(p)}</span>`).join(" ")])}
      ${presenceHtml(o)}
      ${pend ? `<div class="bd-pending-note" role="status"><span class="bd-spin" aria-hidden="true"></span> ${escapeHtml(typeof pend === "string" ? pend : "Saving…")}</div>` : ""}
    </div>`;
  }

  // ---- Sorting and lanes -------------------------------------------------------------------------------------------
  function sorter(kind) {
    const placed = (o) => String(o.placedAt || "");
    const due = (o) => /^\d{4}-\d{2}-\d{2}/.test(String(o.dueDate || "")) ? String(o.dueDate).slice(0, 10) : "9999-99-99";
    const rush = (o) => (fact(o, "rush") || o.rushRequested ? 0 : 1);
    if (kind === "placed") return (a, b) => placed(a).localeCompare(placed(b));
    if (kind === "aging") return (a, b) => (agingOf(b) || 0) - (agingOf(a) || 0) || placed(a).localeCompare(placed(b));
    if (kind === "customer") return (a, b) => String(a.customerName || "").localeCompare(String(b.customerName || ""), undefined, { sensitivity: "base" }) || placed(a).localeCompare(placed(b));
    return (a, b) => rush(a) - rush(b) || due(a).localeCompare(due(b)) || placed(a).localeCompare(placed(b));   // due: rush first
  }
  function lanesFor(list) {
    const kind = S.view.lanes;
    if (kind === "none") return [{ key: "all", label: "", of: () => true }];
    if (kind === "due") return DUE_LANES.map(([k, l]) => ({ key: k, label: l, of: (o) => dueKind(o) === k }));
    if (kind === "payment") return PAY_LANES.map(([k, l]) => ({ key: k, label: l, of: (o) => payKind(o) === k }));
    if (kind === "rush") return [{ key: "rush", label: "Rush", of: (o) => fact(o, "rush") || !!o.rushRequested }, { key: "normal", label: "Not rush", of: (o) => !(fact(o, "rush") || o.rushRequested) }];
    if (kind === "shop") {
      const ids = [...new Set(list.map(o => o.orgId))];
      return ids.map(id => ({ key: "s:" + id, label: orgName(list.find(o => o.orgId === id)), of: (o) => o.orgId === id })).sort((a, b) => a.label.localeCompare(b.label));
    }
    if (kind === "decoration") {
      const one = (o) => { const d = [...new Set(o.decorations || [])]; return d.length === 1 ? d[0] : d.length ? "mixed" : "none"; };
      const present = new Set(list.map(one));
      const order = (typeof RUN_TYPES_ !== "undefined" ? RUN_TYPES_.map(t => t[0]) : []).concat([...present].filter(k => k !== "mixed" && k !== "none").sort());
      const keys = [...new Set(order)].filter(k => present.has(k)).concat(["mixed", "none"].filter(k => present.has(k)));
      return keys.map(k => ({ key: "d:" + k, label: k === "mixed" ? "Mixed" : k === "none" ? "No decoration" : (typeof runTypeLabel_ === "function" ? runTypeLabel_(k) : k), of: (o) => one(o) === k }));
    }
    // customer: the 8 with the most cards, then everyone else.
    const counts = new Map();
    list.forEach(o => { const c = String(o.customerName || "").trim() || "—"; counts.set(c, (counts.get(c) || 0) + 1); });
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(e => e[0]);
    const lanes = top.map(c => ({ key: "c:" + c, label: c, of: (o) => (String(o.customerName || "").trim() || "—") === c }));
    if (counts.size > top.length) lanes.push({ key: "c:__other", label: "Everyone else", of: (o) => !top.includes(String(o.customerName || "").trim() || "—") });
    return lanes;
  }

  // ---- Drawing ------------------------------------------------------------------------------------------------------
  function pageHtml() {
    const canViews = adminCan_("orders.boardViews", "edit");
    return `
      ${adminPageHead_("Orders")}
      <div class="admin-panel bd-page" id="boardPage" style="--org-accent:var(--accent);">
        <div class="bd-bar">
          ${typeof ordersViewToggle_ === "function" ? ordersViewToggle_("board") : ""}
          <label class="bd-field">View<select id="bdView"></select></label>
          <label class="bd-field bd-search">Search<input type="search" id="bdSearch" placeholder="Order #, customer, email" autocomplete="off"></label>
          <div class="bd-bar-end">
            <span class="bd-updated" id="bdUpdated" aria-live="polite"></span>
            <button type="button" class="admin-btn admin-btn-secondary" id="bdRefresh" data-perm-keep>Refresh</button>
            ${canViews ? `<button type="button" class="admin-btn admin-btn-secondary" id="bdViews" data-need="orders.boardViews:edit" title="Make and change board views">⚙ Views</button>` : ""}
          </div>
        </div>
        <div class="bd-filters" id="bdFilters"></div>
        <div class="bd-status" id="bdStatus" role="status"></div>
        <div class="bd-chips" id="bdChips" role="tablist" aria-label="Columns"></div>
        <div class="bd-board" id="bdBoard"></div>
        <div class="bd-foot" id="bdFoot"></div>
        <div class="sr-only" id="bdLive" aria-live="assertive"></div>
      </div>`;
  }
  function drawViewSelect() {
    const sel = S.root.querySelector("#bdView");
    sel.innerHTML = S.views.map(v => `<option value="${escapeHtml(v.key || v.id)}"${v === S.view ? " selected" : ""}>${escapeHtml(v.name)}</option>`).join("");
    sel.closest("label").style.display = S.views.length > 1 ? "" : "none";
  }
  function drawFilters() {
    const f = filters();
    const shops = adminOrgs || [];
    const decos = typeof decorationTypesOn_ === "function" ? decorationTypesOn_() : [];
    const opt = (v, l, cur) => `<option value="${escapeHtml(v)}"${String(cur) === String(v) ? " selected" : ""}>${escapeHtml(l)}</option>`;
    S.root.querySelector("#bdFilters").innerHTML = `
      ${decos.length > 1 ? `<label class="bd-field">Decoration<select data-bd-filter="deco">${opt("", "All types", f.deco)}${decos.map(k => opt(k, typeof runTypeLabel_ === "function" ? runTypeLabel_(k) : k, f.deco)).join("")}</select></label>` : ""}
      <label class="bd-field">Due<select data-bd-filter="due">${DUE_FILTERS.map(([v, l]) => opt(v, l, f.due)).join("")}</select></label>
      <label class="bd-field">Payment<select data-bd-filter="payment">${PAY_FILTERS.map(([v, l]) => opt(v, l, f.payment)).join("")}</select></label>
      <label class="checkbox-row bd-check"><input type="checkbox" data-bd-filter="rushOnly"${f.rushOnly ? " checked" : ""}> Rush only</label>
      <label class="checkbox-row bd-check"><input type="checkbox" data-bd-filter="showCancelled"${f.showCancelled ? " checked" : ""}> Show cancelled</label>`;
    const q = S.root.querySelector("#bdSearch");
    if (q && q.value !== f.q && document.activeElement !== q) q.value = f.q;
  }
  function drawStatus() {
    if (!S.root) return;
    const st = S.root.querySelector("#bdStatus"), up = S.root.querySelector("#bdUpdated");
    const bits = [];
    if (S.loadErr) bits.push(`<div class="cust-err">Couldn't load the board: ${escapeHtml(S.loadErr)}. <button type="button" class="admin-btn admin-btn-secondary bd-retry" data-bd-retry data-perm-keep>Try again</button></div>`);
    if (S.listErr) bits.push(`<div class="cust-note">The saved views couldn't be loaded, so this is the built-in "All steps" view.</div>`);
    if (emptyOpenPage())
      bits.push('<div class="cust-note">No open orders remain on this page. Choose Previous to go back.</div>');
    if (S.more || S.page) bits.push(`<div class="cust-note bd-more-note">Open orders · Page ${S.page + 1}
      ${S.page ? '<button type="button" class="admin-btn admin-btn-secondary" data-bd-page="-1" data-perm-keep>Previous</button>' : ""}
      ${S.more ? '<button type="button" class="admin-btn admin-btn-secondary" data-bd-page="1" data-perm-keep>Next</button>' : ""}
      Shop and Due apply across pages. Other filters and search apply to this page. <a href="#orders">Orders list</a></div>`);
    st.innerHTML = bits.join("");
    for (const button of st.querySelectorAll("[data-bd-page]")) button.disabled = S.loading && !S.polling;
    up.textContent = S.loading ? "Loading…" : S.asOf ? "Updated " + adminDateTime_(S.asOf, { hour: "numeric", minute: "2-digit" }) : "";
  }

  function draw() {
    if (!stillOn() || !S.view) return;
    const root = S.root;
    S.money = moneyOn() && S.money !== false ? true : false;
    resolveColumns();
    drawStatus();
    const f = filters();
    const board = root.querySelector("#bdBoard");
    // Keep the place: scroll, and the card that had the keyboard.
    const sx = board.scrollLeft, focusEl = document.activeElement && document.activeElement.closest ? document.activeElement.closest("[data-board-card]") : null;
    const focusKey = focusEl && board.contains(focusEl) ? keyOf(focusEl.dataset.org, focusEl.dataset.order) : "";
    if (!S.orders.length && S.loading) { board.innerHTML = `<div class="cust-note">Loading…</div>`; return; }

    const shown = S.orders.filter(o => passes(o, f));
    const byCol = new Map(S.cols.map(c => [c.key, []]));
    const off = [];
    for (const o of shown) { const c = columnOf(o); if (c) byCol.get(c.key).push(o); else if (!isClosed(o)) off.push(o); }
    const sort = sorter(S.view.sort);
    byCol.forEach(list => list.sort(sort));
    S._byCol = byCol; S._off = off;
    const showShop = (adminOrgs || []).length > 1 && !f.orgId && !adminWorkingOrgFilter_() && S.view.lanes !== "shop";
    const collapsed = collapsedCols(), lanesShut = collapsedLanes();
    const mobile = typeof adminIsMobile_ === "function" && adminIsMobile_();
    const vk = viewPrefKey();
    if (mobile && !S.cols.some(c => c.key === visit.mobileCol[vk])) visit.mobileCol[vk] = (S.cols.find(c => (byCol.get(c.key) || []).length) || S.cols[0] || {}).key;
    const cols = mobile ? S.cols.filter(c => c.key === visit.mobileCol[vk]) : S.cols;
    const grid = mobile ? "minmax(0,1fr)" : cols.map(c => collapsed.has(c.key) ? "var(--bd-thin)" : "var(--bd-col)").join(" ");

    // Column heads: label, count (and the limit, amber when over it), the money in it for a role that sees money.
    const head = (c) => {
      const list = byCol.get(c.key) || [], n = list.length, shut = !mobile && collapsed.has(c.key);
      const over = c.wip && n > c.wip;
      const money = S.money ? list.reduce((s, o) => { const t = totalOf(o); return t == null ? s : s + t; }, 0) : null;
      const anyTotal = S.money && list.some(o => totalOf(o) != null);
      const aria = `${c.label}, ${plural(n, "order")}${c.wip ? (over ? ", over the limit of " + c.wip : ", limit " + c.wip) : ""}`;
      return `<div class="bd-col-head${over ? " bd-over" : ""}${shut ? " bd-shut" : ""}" data-board-col-head="${escapeHtml(c.key)}" title="${escapeHtml(aria + (over ? " — a warning only" : ""))}">
        <button type="button" class="bd-col-toggle" data-bd-collapse="${escapeHtml(c.key)}" aria-expanded="${shut ? "false" : "true"}" aria-label="${escapeHtml((shut ? "Show " : "Fold ") + c.label)}"${mobile ? " hidden" : ""}>${shut ? "▸" : "▾"}</button>
        <span class="bd-col-label">${escapeHtml(c.label)}</span>
        <span class="bd-count">${c.wip ? `${n} / ${c.wip}` : n}</span>
        ${anyTotal && !shut ? `<span class="bd-money">${escapeHtml(adminMoney_(money))}</span>` : ""}
      </div>`;
    };
    const lanes = lanesFor([].concat(...byCol.values()));   // the cards on this view (not the orders no column takes)
    const laneHtml = lanes.map(l => {
      const inLane = (c) => (byCol.get(c.key) || []).filter(l.of);
      const count = cols.reduce((s, c) => s + inLane(c).length, 0);
      if (l.key !== "all" && !count && S.view.lanes !== "due" && S.view.lanes !== "payment") return "";
      const shut = l.key !== "all" && lanesShut.has(l.key);
      const cells = cols.map(c => {
        const list = inLane(c), cellKey = vk + "|" + c.key + "|" + l.key;
        const thin = !mobile && collapsed.has(c.key);
        const lim = Math.max(CARDS_FIRST, visit.shown[cellKey] || 0);
        const body = thin ? (list.length ? `<span class="bd-thin-n" aria-hidden="true">${list.length}</span>` : "")
          : list.slice(0, lim).map(o => cardHtml(o, c, showShop)).join("") + (list.length > lim ? `<button type="button" class="admin-btn admin-btn-secondary bd-show-more" data-bd-more-cell="${escapeHtml(cellKey)}" data-perm-keep>Show ${Math.min(CARDS_MORE, list.length - lim)} more</button>` : "")
            + (!list.length ? `<div class="bd-empty" aria-hidden="true"></div>` : "");
        const aria = `${c.label}${l.label ? ", " + l.label : ""}, ${plural(list.length, "order")}${c.wip && (byCol.get(c.key) || []).length > c.wip ? ", over the limit of " + c.wip : ""}`;
        return `<div class="bd-cell${thin ? " bd-cell-thin" : ""}" role="list" data-board-col="${escapeHtml(c.key)}" data-lane="${escapeHtml(l.key)}" aria-label="${escapeHtml(aria)}">${body}</div>`;
      }).join("");
      const laneHead = l.key === "all" ? "" : mobile ? `<h3 class="bd-lane-title">${escapeHtml(l.label)} <span class="bd-count">${count}</span></h3>`
        : `<button type="button" class="bd-lane-head" data-bd-lane="${escapeHtml(l.key)}" aria-expanded="${shut ? "false" : "true"}">${shut ? "▸" : "▾"} ${escapeHtml(l.label)} <span class="bd-count">${count}</span></button>`;
      return `<section class="bd-lane" data-lane-key="${escapeHtml(l.key)}">${laneHead}${shut && !mobile ? "" : `<div class="bd-row" style="grid-template-columns:${grid};">${cells}</div>`}</section>`;
    }).join("");
    board.classList.toggle("bd-mobile", mobile);
    board.innerHTML = (mobile ? "" : `<div class="bd-heads" style="grid-template-columns:${grid};">${cols.map(head).join("")}</div>`) + laneHtml
      + (!shown.length && !S.loading && !S.loadErr && !emptyOpenPage() ? `<div class="cust-note bd-none">${S.orders.length ? "No orders match these filters." : "No open orders."}</div>` : "");

    // Phones: one column at a time, picked from chips that show each column's count.
    const chips = root.querySelector("#bdChips");
    chips.hidden = !mobile;
    chips.innerHTML = mobile ? S.cols.map(c => { const n = (byCol.get(c.key) || []).length, on = c.key === visit.mobileCol[vk];
      return `<button type="button" role="tab" class="bd-chip-tab${on ? " bd-chip-on" : ""}${c.wip && n > c.wip ? " bd-over" : ""}" aria-selected="${on}" data-bd-mcol="${escapeHtml(c.key)}" data-perm-keep>${escapeHtml(c.label)} <span class="bd-count">${c.wip ? n + " / " + c.wip : n}</span></button>`; }).join("") : "";
    if (mobile) { const head1 = cols[0] ? head(cols[0]) : ""; board.insertAdjacentHTML("afterbegin", head1.replace('class="bd-col-head', 'class="bd-col-head bd-col-head-one')); }

    // The footer: open orders no column of this view takes.
    const foot = root.querySelector("#bdFoot");
    foot.innerHTML = off.length ? `<button type="button" class="admin-btn admin-btn-secondary" id="bdOffView" data-perm-keep>${escapeHtml(plural(off.length, "open order"))} ${off.length === 1 ? "isn't" : "aren't"} on this view</button>` : "";

    board.scrollLeft = sx;
    // Roving focus: one card is in the Tab order (the one that had the keyboard, else the first).
    const cards = [...board.querySelectorAll("[data-board-card]")];
    const again = focusKey ? cards.find(el => keyOf(el.dataset.org, el.dataset.order) === focusKey) : null;
    (again || cards[0] || { setAttribute() {} }).setAttribute("tabindex", "0");
    if (again && focusEl !== again) again.focus({ preventScroll: true });
    const after = hook("afterDraw");
    if (after) { try { after(root, api); } catch (e) { /* the board stays drawn */ } }
  }

  // ---- Small menu (when the moves and menu script isn't there): open the order, Run order, copy the number ---------
  function openOrder(orgId, orderId) {
    const o = findOrder(orgId, orderId);
    openOrderFromDashboard_(orgId, orderId, (o && o.placedAt) || "");
  }
  function canRunOrder() { return adminCan_("run.queue", "read") && adminFeatureOn_("production"); }
  function openInRunOrder(orgId, orderId) {
    window._runOrderFocusOrder = String(orderId || "");   // the Run order may narrow itself to this order
    location.hash = "#runorder";
  }
  function fallbackMenu(card, anchor) {
    closeMenu();
    const orgId = card.dataset.org, orderId = card.dataset.order;
    const items = [["open", "Open in Orders list"]];
    if (canRunOrder() && ["readyToRun", "inProduction"].includes(card.dataset.step)) items.push(["run", "Open in Run order"]);
    items.push(["copy", "Copy order #"]);
    const m = document.createElement("div");
    m.className = "bd-menu"; m.setAttribute("role", "menu"); m.setAttribute("aria-label", "Order " + orderId);
    m.innerHTML = items.map(([k, l]) => `<button type="button" role="menuitem" class="bd-menu-item" data-bd-menu="${k}" tabindex="-1">${escapeHtml(l)}</button>`).join("");
    document.body.appendChild(m);
    const r = (anchor || card).getBoundingClientRect();
    m.style.top = Math.min(window.innerHeight - m.offsetHeight - 8, r.bottom + 4) + "px";
    m.style.left = Math.max(8, Math.min(window.innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth)) + "px";
    const btns = [...m.querySelectorAll("button")];
    btns[0].focus();
    const done = () => { closeMenu(); if (card.isConnected) card.focus(); };
    m.addEventListener("click", (e) => {
      const b = e.target.closest("[data-bd-menu]"); if (!b) return;
      const k = b.dataset.bdMenu; closeMenu();
      if (k === "open") openOrder(orgId, orderId);
      else if (k === "run") openInRunOrder(orgId, orderId);
      else if (k === "copy") { try { navigator.clipboard.writeText(orderId).then(() => showToast("Copied " + orderId + "."), () => showToast("Couldn't copy.", true)); } catch (er) { showToast("Couldn't copy.", true); } if (card.isConnected) card.focus(); }
    });
    m.addEventListener("keydown", (e) => {
      const i = btns.indexOf(document.activeElement);
      if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); done(); }
      else if (e.key === "ArrowDown") { e.preventDefault(); btns[(i + 1) % btns.length].focus(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
      else if (e.key === "Home") { e.preventDefault(); btns[0].focus(); }
      else if (e.key === "End") { e.preventDefault(); btns[btns.length - 1].focus(); }
    });
    setTimeout(() => document.addEventListener("pointerdown", outside, true), 0);
  }
  function outside(e) { const m = document.querySelector(".bd-menu"); if (m && !m.contains(e.target)) closeMenu(); }
  function closeMenu() { document.querySelectorAll(".bd-menu").forEach(m => m.remove()); document.removeEventListener("pointerdown", outside, true); }
  function openMenu(card, anchor, how) {
    if (!card) return;
    if (hook("openMenu")) return hook("openMenu")(card, anchor || card.querySelector("[data-board-more]"), { how: how || "button", order: findOrder(card.dataset.org, card.dataset.order), api });
    fallbackMenu(card, anchor || card.querySelector("[data-board-more]"));
  }

  function offViewModal() {
    const off = S._off || [];
    const rows = off.slice(0, 100).map(o => `<tr><td><button type="button" class="admin-btn admin-btn-secondary bd-off-open" data-org="${escapeHtml(o.orgId)}" data-order="${escapeHtml(o.orderId)}" data-perm-keep>${escapeHtml(o.orderId)}</button></td>
      <td>${escapeHtml(o.customerName || "")}</td><td>${escapeHtml(orgName(o))}</td><td>${escapeHtml(STEP_LABEL[o.step] || o.step || "")}</td></tr>`).join("");
    const { ov } = inventoryModal_(escapeHtml(plural(off.length, "open order")) + " not on this view",
      `<p class="cust-note" style="margin-top:0;">No column of "${escapeHtml(S.view.name)}" takes these orders' steps. They are on the Orders list${adminCan_("orders.boardViews", "edit") ? ", and a column for their step can be added under ⚙ Views" : ""}.</p>
       <div class="table-scroll"><table class="admin-table stack-mobile"><thead><tr><th>Order</th><th>Customer</th><th>Shop</th><th>Step</th></tr></thead><tbody>${rows}</tbody></table></div>
       ${off.length > 100 ? `<p class="cust-note">…and ${off.length - 100} more.</p>` : ""}`, 640);
    ov.addEventListener("click", (e) => { const b = e.target.closest(".bd-off-open"); if (!b) return; ov.remove(); openOrder(b.dataset.org, b.dataset.order); });
  }

  // ---- Listeners on the page's root ---------------------------------------------------------------------------------
  function wire(root) {
    root.addEventListener("change", (e) => {
      const t = e.target;
      if (t.id === "bdView") { switchView(t.value); return; }
      const k = t.dataset && t.dataset.bdFilter;
      if (!k) return;
      const f = filters();
      const before = f.showCancelled;
      f[k] = t.type === "checkbox" ? t.checked : t.value;
      if (k === "due" || (k === "showCancelled" && f.showCancelled !== before)) {
        resetPaging(); draw(); loadAll(); return;
      }
      draw();
    });
    let qTimer = null;
    root.addEventListener("input", (e) => {
      if (e.target.id !== "bdSearch") return;
      clearTimeout(qTimer);
      const v = e.target.value;
      qTimer = setTimeout(() => { filters().q = v; draw(); }, 200);
    });
    root.addEventListener("click", (e) => {
      const t = e.target;
      const paging = t.closest("[data-bd-page]");
      if (paging) {
        // A page change supersedes a background poll. S.seq discards its late response.
        if ((!S.loading || S.polling) && !S.busy && !S.pending.size && !heldByMoves()) loadAll(false, S.page + Number(paging.dataset.bdPage));
        return;
      }
      if (t.closest("[data-bd-retry]")) { loadAll(false, S.retryPage ?? S.page); return; }
      if (t.closest("#bdRefresh")) { loadAll(); return; }
      if (t.closest("#bdViews")) { editViews(); return; }
      if (t.closest("#bdOffView")) { offViewModal(); return; }
      const more = t.closest("[data-board-more]");
      if (more) { e.preventDefault(); openMenu(more.closest("[data-board-card]"), more, "button"); return; }
      const col = t.closest("[data-bd-collapse]");
      if (col) { toggleColumn(col.dataset.bdCollapse); return; }
      const lane = t.closest("[data-bd-lane]");
      if (lane) { toggleLane(lane.dataset.bdLane); return; }
      const mc = t.closest("[data-bd-mcol]");
      if (mc) { visit.mobileCol[viewPrefKey()] = mc.dataset.bdMcol; draw(); return; }
      const sm = t.closest("[data-bd-more-cell]");
      if (sm) { const k = sm.dataset.bdMoreCell; visit.shown[k] = Math.max(CARDS_FIRST, visit.shown[k] || 0) + CARDS_MORE; draw(); return; }
      // A thin (folded) column opens again when clicked.
      const thin = t.closest(".bd-cell-thin");
      if (thin && !thin.querySelector("[data-board-card]")) { toggleColumn(thin.dataset.boardCol); return; }
      const card = t.closest("[data-board-card]");
      if (card && !t.closest("a, button") && hook("cardClick")) hook("cardClick")(e, card, api);
    });
    root.addEventListener("dblclick", (e) => {
      const card = e.target.closest("[data-board-card]");
      if (card && !e.target.closest("a, button")) openOrder(card.dataset.org, card.dataset.order);
    });
    root.addEventListener("contextmenu", (e) => {
      const card = e.target.closest("[data-board-card]");
      if (!card || e.target.closest("a, input, select")) return;
      e.preventDefault();
      card.focus({ preventScroll: true });
      openMenu(card, null, "contextmenu");
    });
    root.addEventListener("keydown", (e) => {
      const card = e.target.closest && e.target.closest("[data-board-card]");
      if (!card || e.target !== card) return;
      if (hook("keydown") && hook("keydown")(e, card, api) === true) { e.preventDefault(); return; }
      if (e.key === "Enter") { e.preventDefault(); openOrder(card.dataset.org, card.dataset.order); return; }
      if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) { e.preventDefault(); openMenu(card, null, "keyboard"); return; }
      const nav = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0], Home: [0, -1e9], End: [0, 1e9] }[e.key];
      if (!nav) return;
      e.preventDefault();
      moveFocus(card, nav[0], nav[1]);
    });
    root.addEventListener("pointerdown", (e) => {
      const card = e.target.closest("[data-board-card]");
      if (card && !e.target.closest("a, button, input, select") && hook("pointerdown")) hook("pointerdown")(e, card, api);
    });
    // Phones: a swipe across the board moves to the next or previous column.
    let sx = null, sy = null;
    root.addEventListener("touchstart", (e) => { if (!e.target.closest("#bdBoard") || e.touches.length !== 1) { sx = null; return; } sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
    root.addEventListener("touchend", (e) => {
      if (sx == null || !(typeof adminIsMobile_ === "function" && adminIsMobile_())) return;
      const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
      sx = null;
      if (Math.abs(dx) < 60 || Math.abs(dy) > 40) return;
      const vk = viewPrefKey(), i = S.cols.findIndex(c => c.key === visit.mobileCol[vk]);
      const j = i + (dx < 0 ? 1 : -1);
      if (j >= 0 && j < S.cols.length) { visit.mobileCol[vk] = S.cols[j].key; draw(); }
    }, { passive: true });
  }
  // Arrow keys: up and down within a cell, left and right to the nearest card of the next column with cards (same lane).
  function moveFocus(card, dx, dy) {
    const cell = card.closest("[data-board-col]");
    if (!cell) return;
    const go = (el) => { if (!el) return; S.root.querySelectorAll('[data-board-card][tabindex="0"]').forEach(x => x.setAttribute("tabindex", "-1")); el.setAttribute("tabindex", "0"); el.focus(); if (el.scrollIntoView) el.scrollIntoView({ block: "nearest", inline: "nearest" }); };
    const inCell = [...cell.querySelectorAll("[data-board-card]")];
    const i = inCell.indexOf(card);
    if (dy) return go(inCell[Math.max(0, Math.min(inCell.length - 1, i + dy))]);
    const row = cell.parentElement, cells = [...row.querySelectorAll("[data-board-col]")];
    for (let j = cells.indexOf(cell) + dx; j >= 0 && j < cells.length; j += dx) {
      const there = [...cells[j].querySelectorAll("[data-board-card]")];
      if (there.length) return go(there[Math.min(i, there.length - 1)]);
    }
  }
  function toggleColumn(key) {
    const set = collapsedCols();
    if (set.has(key)) set.delete(key); else set.add(key);
    savePrefs({ collapsed: { [viewPrefKey()]: [...set] } });
    draw();
    const btn = byData("data-bd-collapse", key);
    if (btn) btn.focus();
  }
  function toggleLane(key) {
    const set = collapsedLanes();
    if (set.has(key)) set.delete(key); else set.add(key);
    savePrefs({ lanesCollapsed: { [viewPrefKey()]: [...set] } });
    draw();
    const btn = byData("data-bd-lane", key);
    if (btn) btn.focus();
  }
  function editViews() {
    if (hook("editViews")) return hook("editViews")({ views: S.views, view: S.view, orders: S.orders, api });
    if (typeof window.boardEditViews_ === "function") return window.boardEditViews_({ views: S.views, view: S.view, orders: S.orders, api });
    // The views window (public/admin-board-views.js, admin.js ensureBoardViewsEditor_): on this view, with the loaded
    // cards for its counts; after a save the views are read again and the board redrawn on the same view.
    if (typeof ensureBoardViewsEditor_ !== "function") { showToast("The views editor isn't available.", true); return; }
    const cur = S.view && !S.view.local ? (S.view.id ? (/^\d+$/.test(S.view.id) ? Number(S.view.id) : S.view.id) : S.view.key) : undefined;
    return ensureBoardViewsEditor_().then(() => window.openBoardViewsEditor({ orders: S.orders, viewId: cur, onChange: async () => {
      const keep = S.view ? (S.view.key || S.view.id) : "";
      // A view whose starting filters were changed starts from the new ones (this visit's choices on it are dropped).
      const was = new Map(S.views.map(v => [v.key || v.id || "all-steps", JSON.stringify(v.filters || {})]));
      await loadViews();
      S.views.forEach(v => { const k = v.key || v.id || "all-steps"; if (was.has(k) && was.get(k) !== JSON.stringify(v.filters || {})) delete visit.filters[k]; });
      if (!stillOn()) return;
      resetPaging(); S.view = pickView(keep);
      drawViewSelect(); drawFilters(); draw();
      await loadAll();
    } })).catch(e => showToast((e && e.message) || "Couldn't load the board views.", true));
  }
  function hashFor(view) { return PAGE + (view && !view.local && (view.key || view.id) && !view.isDefault ? "/" + encodeURIComponent(view.key || view.id) : ""); }
  async function switchView(want) {
    const v = S.views.find(x => x.key === want || x.id === want);
    if (!v || v === S.view) return;
    resetPaging(); S.view = v;
    savePrefs({ viewId: v.key || v.id });
    adminSetHash(hashFor(v));
    S.orders = []; S.asOf = "";
    drawFilters();
    draw();
    await loadAll();
  }

  // ---- Freshness: every 90 seconds while the page is on screen, and when it comes back into view ----------------------
  function startPoll() {
    stopPoll();
    S.timer = setInterval(() => {
      if (!stillOn()) { stopPoll(); return; }
      if (document.visibilityState === "visible" && !S.loading && !S.busy && !S.pending.size && !heldByMoves() && !document.querySelector(".admin-modal, .bd-menu")) loadAll(true);
    }, POLL_MS);
  }
  function stopPoll() { if (S.timer) clearInterval(S.timer); S.timer = null; }
  // A card held (dragged, or picked up with the keyboard) or a move on its way (admin-board-moves.js): no refresh under it.
  function heldByMoves() { try { return !!(hook("busy") && hook("busy")()); } catch (e) { return false; } }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && stillOn() && Date.now() - S.lastLoad > POLL_MS && !S.loading && !S.pending.size && !heldByMoves()) loadAll(true);
  });
  window.addEventListener("resize", (() => { let was = null, t = null; return () => { clearTimeout(t); t = setTimeout(() => { const m = typeof adminIsMobile_ === "function" && adminIsMobile_(); if (was !== null && m !== was && stillOn()) draw(); was = m; }, 150); }; })());

  // ---- What the moves, the menu and the views editor use --------------------------------------------------------------
  function findOrder(orgId, orderId) { return S.orders.find(o => o.orderId === String(orderId) && (!orgId || o.orgId === String(orgId))) || null; }
  const api = {
    showing: stillOn,
    view: () => S.view, views: () => S.views, columns: () => S.cols.slice(), orders: () => S.orders.slice(), money: () => S.money,
    order: findOrder, columnOf: (o) => { const c = o ? columnOf(o) : null; return c ? c.key : null; },
    stepLabel: (s) => STEP_LABEL[s] || s, steps: () => STEPS.map(s => s[0]),
    cardEl: (orgId, orderId) => S.root ? [...S.root.querySelectorAll("[data-board-card]")].find(el => el.dataset.order === String(orderId) && (!orgId || el.dataset.org === String(orgId))) || null : null,
    columnEls: (colKey) => S.root ? [...S.root.querySelectorAll("[data-board-col]")].filter(el => el.dataset.boardCol === colKey) : [],
    // Rows afresh from the server without drawing (the read before a move).
    fetch: async (ids) => (await ask(idList(ids))).rows,
    refresh: (ids) => (ids && (!Array.isArray(ids) || ids.length) ? refreshIds(ids) : loadAll()),
    redraw: draw,
    // Marks a card as being moved (dimmed, "Saving…"); text: what it says. null clears it.
    setPending: (orgId, orderId, text) => { const k = keyOf(orgId, orderId); if (text == null || text === false) S.pending.delete(k); else S.pending.set(k, text === true ? "Saving…" : String(text)); draw(); },
    announce: (text) => { const el = S.root && S.root.querySelector("#bdLive"); if (el) { el.textContent = ""; setTimeout(() => { el.textContent = String(text || ""); }, 30); } },
    focusHome: focusHomeColumn,
    openOrder, openInRunOrder, canRunOrder, openMenu: (card, anchor) => openMenu(card, anchor, "api"), fallbackMenu,
  };
  window.__board = api;
  // admin.js's order handlers redraw through this while the board is on screen (refreshOrderRows_ and friends).
  if (typeof window.boardRefreshOrders_ !== "function") window.boardRefreshOrders_ = (orgId, ids) => (stillOn() ? api.refresh(ids || []) : Promise.resolve());

  // ---- The page -------------------------------------------------------------------------------------------------------
  async function renderOrdersBoard(app, viewKey) {
    stopPoll(); closeMenu();
    S.root = null; S.pending.clear(); resetPaging();
    const want = viewKey ? String(viewKey) : "";
    adminSetHash(PAGE + (want ? "/" + encodeURIComponent(want) : ""));
    document.title = adminTitle_("Orders board");
    app.innerHTML = pageHtml();
    const root = S.root = app.querySelector("#boardPage");
    S.money = moneyOn();
    wire(root);
    root.querySelector("#bdBoard").innerHTML = `<div class="cust-note">Loading…</div>`;
    await loadViews();
    if (!stillOn() || S.root !== root) return;
    const v = pickView(want);
    if (S.view !== v) { S.view = v; S.orders = []; S.asOf = ""; }
    if (want && v.key !== want && v.id !== want) showToast("That board view isn't one of yours — showing " + v.name + ".", true);
    adminSetHash(want && (v.key === want || v.id === want) ? PAGE + "/" + encodeURIComponent(want) : hashFor(v));
    drawViewSelect();
    drawFilters();
    const home = String(window._boardFocusHome || "");
    window._boardFocusHome = "";
    draw();
    await loadAll();
    if (home && stillOn() && S.root === root) focusHomeColumn(home);
    startPoll();
  }
  // From a Home tile's "on the board" link: the first column of this view holding that tile's orders (HOME_OF_STEP),
  // brought into view and marked (on a phone, picked as the one column shown). None: the board as it is.
  function focusHomeColumn(home) {
    const c = S.cols.find(col => (col.steps || []).some(st => HOME_OF_STEP[st] === home));
    if (!c) return null;
    if (typeof adminIsMobile_ === "function" && adminIsMobile_()) { visit.mobileCol[viewPrefKey()] = c.key; draw(); }
    const head = [...S.root.querySelectorAll("[data-board-col-head]")].find(el => el.dataset.boardColHead === c.key)
      || [...S.root.querySelectorAll("[data-board-col]")].find(el => el.dataset.boardCol === c.key);
    if (head) {
      head.classList.add("bd-col-focus");
      if (head.scrollIntoView) { try { head.scrollIntoView({ block: "nearest", inline: "start" }); } catch (e) { /* jsdom */ } }
    }
    return c.key;
  }
  window.renderOrdersBoard = renderOrdersBoard;
})();
