// Orders → Board → ⚙ Views (phase 12, migrations/0124): the window where board views are made and changed, and where
// they are given to roles. admin.js loads this file the first time it is needed (ensureBoardViewsEditor_): from the
// board's header and from Users → Roles ("Board views…" on a role). It adds one global, openBoardViewsEditor(opts).
//
// A view is a name and a list of columns; each column is a list of order steps (functions/_lib/board.js orderStep)
// and, optionally, facts its orders must have or not have. The first column an order matches wins. Built-in views
// (functions/_lib/boardViews.js BOARD_DEFAULT_VIEWS) can be changed and put back ("Reset to default"), never deleted.
//
//   orders.boardViews edit   change views, make new ones (saveBoardView)
//   orders.boardViews full   also delete them, put a built-in back, and choose which roles have each and whose
//                            default it is (deleteBoardView, resetBoardView, setBoardViewRoles)
//
// opts: { orders }  the board's loaded cards ({ step, facts, orgId, decorations }), for the counts; without them the
//                   window asks getBoardOrders once
//       { viewId }   the view to open on (an id or a built-in key)
//       { roleKey }  opened from a role on Users → Roles: starts on the Roles part of that role's default view
//       { onChange } called after anything is saved, with the new list of views
//
// A classic script like admin.js, so it uses admin.js's own helpers (adminApi_, adminCan_, inventoryModal_,
// askConfirm_, adminFeatureOn_, decorationTypesOn_, decorationLabel_, adminOrgs) and storefront.js's (escapeHtml,
// showToast). No data-admin-action here: the window puts its own listeners on itself.
(function () {
  "use strict";

  // The steps, by phase, in the board's order (design before blanks, the owner's answer of 2026-11-28). `feature`:
  // the switch the step needs (a step of a switched-off feature never happens).
  const STEPS = [
    ["Payment", [["unpaid", "Unpaid"], ["poNeeded", "PO needed"], ["poToCheck", "PO to check"]]],
    ["Design", [["digitizing", "Digitizing", "production"], ["proofToSend", "Proof to send", "designVerification"],
      ["proofOut", "Proof out", "designVerification"], ["proofChanges", "Changes requested", "designVerification"]]],
    ["Blanks", [["blanksToOrder", "Blanks to order"], ["blanksOrdered", "Blanks ordered"], ["garmentsWaiting", "Waiting on garments", "ownGarments"]]],
    ["Production", [["readyToRun", "Ready to run"], ["inProduction", "In production"], ["made", "Made"]]],
    ["Out the door", [["packedToShip", "Packed to ship"], ["packedForPickup", "Packed for pickup"], ["readyForPickup", "Ready for pickup"],
      ["shipped", "Shipped"], ["deliveredOpen", "Delivered, not closed"], ["digitalOpen", "Digital, not closed", "digital"]]],
    ["Closed", [["completed", "Completed"], ["cancelled", "Cancelled"], ["voided", "Voided"]]],
  ];
  const STEP = {};
  STEPS.forEach(([phase, list]) => list.forEach(([key, label, feature]) => { STEP[key] = { label, phase, feature: feature || "" }; }));
  const CLOSED = ["completed", "cancelled", "voided"];
  const FACTS = [["rush", "Rush"], ["rushPayByPassed", "Rush pay-by passed"], ["late", "Late"], ["dueSoon", "Due within 2 days"],
    ["noDueDate", "No due date"], ["balanceDue", "Balance due"], ["payOnDelivery", "Pay on delivery"], ["net30", "Net 30"],
    ["labelCreated", "Label made, not shipped"], ["ownGarments", "Customer's garments"], ["designsMissing", "Order design missing"],
    ["hasDigital", "Has downloads"], ["imported", "Imported"], ["fromQuote", "From a quote"]];
  const LANES = [["none", "None"], ["shop", "Shop"], ["due", "Due date"], ["decoration", "Decoration"], ["rush", "Rush"],
    ["payment", "Payment"], ["customer", "Customer"]];
  const SORTS = [["due", "Due date"], ["placed", "Order date"], ["aging", "Days in step"], ["customer", "Customer"]];
  const CARD_FIELDS = [["id", "Order #"], ["customer", "Customer"], ["shop", "Shop"], ["due", "Due date"], ["rush", "Rush"],
    ["qty", "Pieces"], ["decorations", "Decoration"], ["payment", "Payment", true], ["blockers", "What it's waiting on"],
    ["total", "Total", true], ["aging", "Days in step"], ["placed", "Order date"], ["pills", "Imported / quote / fundraiser"]];
  const PAYMENTS = [["paid", "Paid"], ["onDelivery", "Pay on delivery"], ["net30", "Net 30"], ["unpaid", "Unpaid"]];
  const ROLE_NAMES = { admin: "Admin", manager: "Manager", staff: "Back office", production: "Production" };
  const MAX_COLUMNS = 12;

  const esc = (s) => escapeHtml(String(s == null ? "" : s));
  const copy = (x) => JSON.parse(JSON.stringify(x));
  const plural = (n, one, many) => n + " " + (n === 1 ? one : (many || one + "s"));
  const parseDef = (d) => { if (d && typeof d === "object") return d; try { const x = JSON.parse(d); return x && typeof x === "object" ? x : {}; } catch (e) { return {}; } };
  const stepLabel = (k) => (STEP[k] && STEP[k].label) || k;
  const featureOff = (f) => !!f && (f === "ownGarments"
    ? !(typeof siteFeatures !== "undefined" && siteFeatures && siteFeatures.ownGarments === true)
    : !adminFeatureOn_(f));
  const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "column";

  // An order's fact: the card may carry facts as a list, as {fact: true}, or as its own fields.
  function factOn(o, f) {
    if (Array.isArray(o.facts)) return o.facts.includes(f);
    if (o.facts && typeof o.facts === "object") return !!o.facts[f];
    return !!o[f];
  }
  // The column an order lands in on a view (its key), or "" when none: the view's shop / decoration / rush filters,
  // then the first column whose steps have the order's step and whose `where` holds. The board can use it too.
  // Whether the view's shop / decoration / rush filters let the order in at all.
  function filtersHold(def, o) {
    const f = def.filters || {};
    if (Array.isArray(f.orgIds) && f.orgIds.length && !f.orgIds.includes(o.orgId)) return false;
    if (Array.isArray(f.decorations) && f.decorations.length && !(o.decorations || []).some(d => f.decorations.includes(d))) return false;
    if (f.rushOnly && !factOn(o, "rush")) return false;
    return true;
  }
  function columnFor(def, o) {
    if (!filtersHold(def, o)) return "";
    for (const c of def.columns || []) {
      if (!(c.steps || []).includes(o.step)) continue;
      const w = c.where || {};
      if ((w.all || []).every(x => factOn(o, x)) && !(w.none || []).some(x => factOn(o, x))) return c.key;
    }
    return "";
  }
  window.boardColumnFor = columnFor;

  // Problems that stop a Save ("" when none), checked again by the server.
  function draftError(d) {
    const name = String(d.name || "").trim();
    if (!name) return "Give the view a name.";
    if (name.length > 40) return "The name can be 40 characters at most.";
    const cols = d.def.columns || [];
    if (!cols.length) return "Add at least one column.";
    if (cols.length > MAX_COLUMNS) return "A view can have " + MAX_COLUMNS + " columns at most.";
    for (let i = 0; i < cols.length; i++) {
      const c = cols[i], n = "Column " + (i + 1);
      if (!String(c.label || "").trim()) return n + " needs a name.";
      if (String(c.label).trim().length > 40) return n + ": the name can be 40 characters at most.";
      if (!(c.steps || []).length) return "“" + c.label + "” has no steps ticked.";
      if (c.wip != null && !(Number.isInteger(c.wip) && c.wip >= 1 && c.wip <= 999)) return "“" + c.label + "”: the limit is a whole number from 1 to 999.";
      if (c.agingDays != null && !(Number.isInteger(c.agingDays) && c.agingDays >= 1 && c.agingDays <= 60)) return "“" + c.label + "”: days before a card turns amber is 1 to 60.";
      if (c.closedDays != null && !(Number.isInteger(c.closedDays) && c.closedDays >= 1 && c.closedDays <= 90)) return "“" + c.label + "”: closed orders show for 1 to 90 days.";
      const both = (c.where && (c.where.all || []).filter(x => (c.where.none || []).includes(x))) || [];
      if (both.length) return "“" + c.label + "” can't both need and exclude " + FACTS.find(f => f[0] === both[0])[1].toLowerCase() + ".";
    }
    const dw = d.def.filters && d.def.filters.dueWithinDays;
    if (dw != null && !(Number.isInteger(dw) && dw >= 0 && dw <= 365)) return "Due within is 0 to 365 days.";
    return "";
  }
  // Things worth knowing that don't stop a Save.
  function draftWarnings(d) {
    const out = [], cols = d.def.columns || [];
    const on = new Set(cols.flatMap(c => c.steps || []));
    // Open steps whose feature is on (a switched-off step never happens, so it's never missing).
    const open = Object.keys(STEP).filter(k => !CLOSED.includes(k) && !featureOff(STEP[k].feature));
    const missing = open.filter(k => !on.has(k));
    if (missing.length && missing.length < open.length)
      out.push(plural(missing.length, "step isn't", "steps aren't") + " on any column (" + missing.slice(0, 4).map(stepLabel).join(", ") + (missing.length > 4 ? ", …" : "") + ") — those orders won't show on this view.");
    cols.forEach(c => {
      const steps = c.steps || [];
      if (steps.length && steps.every(s => featureOff((STEP[s] || {}).feature))) out.push("“" + c.label + "” is hidden: its steps are switched off.");
    });
    // A step an earlier column takes with no "only some orders" never reaches a later column.
    const narrowed = (c) => !!(c.where && ((c.where.all || []).length || (c.where.none || []).length));
    cols.forEach((c, i) => (c.steps || []).forEach(s => {
      const e = cols.slice(0, i).find(x => !narrowed(x) && (x.steps || []).includes(s));
      if (e) out.push("“" + c.label + "” gets no " + stepLabel(s) + " orders: “" + e.label + "” comes first.");
    }));
    return out;
  }

  // ---- The window ---------------------------------------------------------------------------------------------
  async function openBoardViewsEditor(opts) {
    opts = opts || {};
    const canEdit = adminCan_("orders.boardViews", "edit"), canFull = adminCan_("orders.boardViews", "full");
    if (!canEdit) { showToast("Your role can't change board views.", true); return; }
    const st = { views: [], roleList: [], sel: null, draft: null, dirty: false, tab: "view", orders: Array.isArray(opts.orders) ? opts.orders : null, busy: false };

    // ✕ and Escape: unsaved changes ask first (asked here, since the window's own guard can't tell a saved change).
    let asking = false;
    const canClose = () => {
      if (st.busy || asking) return false;
      if (!st.dirty) return true;
      asking = true;
      leaveOk().then(ok => { asking = false; if (ok && ov.isConnected) close(); });
      return false;
    };
    const { ov, close } = inventoryModal_("Board views", `<div data-bv-root><div class="admin-empty">Loading…</div></div>`, 1000, { canClose });
    const root = ov.querySelector("[data-bv-root]");

    // first: the window's opening load, the only one that follows opts.viewId / opts.roleKey.
    async function load(keepId, first) {
      const d = await adminApi_({ action: "listBoardViews" });
      st.views = (d.views || []).map(v => Object.assign({}, v, { definition: parseDef(v.definition) }))
        .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || String(a.name).localeCompare(String(b.name)));
      st.roleList = Array.isArray(d.roles) && d.roles.length ? d.roles.map(r => ({ key: r.key, name: r.name || ROLE_NAMES[r.key] || r.key })) : st.roleList;
      if (!st.roleList.length) {
        const keys = new Set(Object.keys(ROLE_NAMES));
        st.views.forEach(v => (v.roles || []).forEach(r => keys.add(r.roleKey)));
        st.roleList = [...keys].map(k => ({ key: k, name: ROLE_NAMES[k] || k }));
        // Someone who can see Users → Roles gets the custom roles' names from there.
        if (canFull && adminCan_("settings.users") && typeof usersCall_ === "function") {
          try { const r = await usersCall_({ action: "listRoles" }); if (r && Array.isArray(r.roles)) st.roleList = r.roles.map(x => ({ key: x.key, name: x.name })); } catch (e) { /* keep the built-ins */ }
        }
      }
      const want = keepId != null ? keepId : first ? opts.viewId : null;
      const byRole = first && opts.roleKey ? st.views.find(v => (v.roles || []).some(r => r.roleKey === opts.roleKey && r.isDefault)) : null;
      // (Views people made have no key: a null `want` must not match them.)
      const v = (want != null && st.views.find(v => v.id === want || v.key === want)) || byRole || st.views[0];
      pick(v ? v.id : null, true);
      if (first && opts.roleKey && canFull) st.tab = "roles";
      else if (!st.draft || st.draft.id == null) st.tab = "view";
    }
    function pick(id, quiet) {
      const v = st.views.find(x => x.id === id);
      st.sel = v ? v.id : null;
      st.draft = v ? { id: v.id, key: v.key, builtIn: !!v.builtIn, name: v.name, def: normalize(copy(v.definition)), roles: copy(v.roles || []) } : null;
      st.dirty = false;
      if (!quiet) draw();
    }
    function normalize(def) {
      def.columns = Array.isArray(def.columns) ? def.columns : [];
      def.columns.forEach(c => { c.steps = Array.isArray(c.steps) ? c.steps : []; if (c.where) { c.where.all = c.where.all || []; c.where.none = c.where.none || []; } });
      def.filters = Object.assign({ orgIds: [], decorations: [], rushOnly: false, dueWithinDays: null, payment: [] }, def.filters || {});
      def.cardFields = Array.isArray(def.cardFields) ? def.cardFields : CARD_FIELDS.filter(f => !f[2]).map(f => f[0]);
      def.lanes = def.lanes || "none";
      def.sortInColumn = def.sortInColumn || "due";
      return def;
    }
    async function leaveOk() {
      if (!st.dirty) return true;
      return askConfirm_("Discard changes?\n\nThis view's changes haven't been saved.", { confirmLabel: "Discard", cancelLabel: "Keep editing", danger: true });
    }

    // The counts: the board's cards when it handed them over, else one getBoardOrders.
    async function ensureOrders() {
      if (st.orders || !adminCan_("orders.details")) return;
      try { const d = await adminApi_({ action: "getBoardOrders", closedDays: 30 }); st.orders = Array.isArray(d.orders) ? d.orders : []; }
      catch (e) { st.orders = null; }
      if (ov.isConnected) drawPreview();
    }

    // ---- Drawing --------------------------------------------------------------------------------------------
    function listHtml() {
      const defaultFor = (v) => (v.roles || []).filter(r => r.isDefault).map(r => (st.roleList.find(x => x.key === r.roleKey) || {}).name || ROLE_NAMES[r.roleKey] || r.roleKey);
      return `<div class="bv-list" role="listbox" aria-label="Views">${st.views.map(v => {
          const on = v.id === st.sel, df = defaultFor(v);
          return `<button type="button" role="option" aria-selected="${on}" class="bv-item${on ? " on" : ""}" data-bv="pick" data-id="${esc(v.id)}">
            <span class="bv-item-name">${esc(v.name)}</span>${v.builtIn ? `<span class="bv-tag">built-in</span>` : ""}
            ${df.length ? `<span class="bv-sub">Opens first for ${esc(df.join(", "))}</span>` : ""}</button>`; }).join("")}
          ${st.draft && st.draft.id == null ? `<button type="button" class="bv-item on" aria-selected="true">${esc(st.draft.name || "New view")}</button>` : ""}
        </div>
        <div class="bv-list-btns">
          <button type="button" class="admin-btn admin-btn-secondary" data-bv="new">+ New</button>
          <button type="button" class="admin-btn admin-btn-secondary" data-bv="copy" ${st.draft ? "" : "disabled"}>Copy</button>
          ${canFull && st.draft && st.draft.id != null && !st.draft.builtIn ? `<button type="button" class="admin-btn admin-btn-danger" data-bv="delete">Delete</button>` : ""}
        </div>`;
    }
    function stepBoxes(ci, c) {
      return STEPS.map(([phase, list]) => `<div class="bv-phase"><span class="bv-phase-name">${esc(phase)}</span>${list.map(([k, label, f]) => {
        const off = featureOff(f);
        return `<label class="bv-chk${off ? " off" : ""}"><input type="checkbox" data-bv="step" data-col="${ci}" value="${k}" ${c.steps.includes(k) ? "checked" : ""} /> ${esc(label)}${off ? " <span class=\"bv-muted\">(switched off)</span>" : ""}</label>`;
      }).join("")}</div>`).join("");
    }
    const whereSummary = (n) => "Only some orders" + (n ? " (" + n + ")" : "");
    function whereRow(ci, c) {
      const w = c.where || { all: [], none: [] };
      const n = w.all.length + w.none.length;
      return `<details class="bv-where"${n ? " open" : ""}><summary>${whereSummary(n)}</summary>
        <div class="bv-facts">${FACTS.map(([k, label]) => {
          const v = w.all.includes(k) ? "all" : w.none.includes(k) ? "none" : "";
          return `<label class="bv-fact">${esc(label)}<select data-bv="fact" data-col="${ci}" data-fact="${k}" aria-label="${esc(c.label + ": " + label)}">
            <option value="" ${v ? "" : "selected"}>Either</option><option value="all" ${v === "all" ? "selected" : ""}>Must be</option><option value="none" ${v === "none" ? "selected" : ""}>Must not be</option></select></label>`;
        }).join("")}</div></details>`;
    }
    function columnHtml(c, ci, n) {
      const closed = c.steps.some(s => CLOSED.includes(s));
      return `<fieldset class="bv-col" data-col="${ci}">
        <legend class="sr-only">Column ${ci + 1}</legend>
        <div class="bv-col-head">
          <label class="bv-field">Column ${ci + 1}<input type="text" maxlength="40" value="${esc(c.label)}" data-bv="label" data-col="${ci}" /></label>
          <span class="bv-col-btns">
            <button type="button" class="admin-btn admin-btn-secondary" data-bv="up" data-col="${ci}" ${ci ? "" : "disabled"} aria-label="Move ${esc(c.label)} left">▲</button>
            <button type="button" class="admin-btn admin-btn-secondary" data-bv="down" data-col="${ci}" ${ci < n - 1 ? "" : "disabled"} aria-label="Move ${esc(c.label)} right">▼</button>
            <button type="button" class="admin-btn admin-btn-secondary" data-bv="remove" data-col="${ci}" ${n > 1 ? "" : "disabled"} aria-label="Remove ${esc(c.label)}">✕</button>
          </span>
          <span class="bv-count" data-bv-count="${esc(c.key)}"></span>
        </div>
        <div class="bv-steps">${stepBoxes(ci, c)}</div>
        ${whereRow(ci, c)}
        <div class="bv-col-opts">
          <label class="bv-field">Limit<input type="number" min="1" max="999" step="1" value="${c.wip == null ? "" : c.wip}" placeholder="none" data-bv="num" data-prop="wip" data-col="${ci}" /></label>
          <label class="bv-field">Amber after (days)<input type="number" min="1" max="60" step="1" value="${c.agingDays == null ? "" : c.agingDays}" placeholder="3" data-bv="num" data-prop="agingDays" data-col="${ci}" /></label>
          ${closed ? `<label class="bv-field">Closed orders for (days)<input type="number" min="1" max="90" step="1" value="${c.closedDays == null ? "" : c.closedDays}" placeholder="14" data-bv="num" data-prop="closedDays" data-col="${ci}" /></label>` : ""}
          <label class="bv-chk"><input type="checkbox" data-bv="collapsed" data-col="${ci}" ${c.collapsed ? "checked" : ""} /> Folded up at first</label>
        </div>
      </fieldset>`;
    }
    function viewTabHtml() {
      const d = st.draft, def = d.def, f = def.filters;
      const orgs = Array.isArray(typeof adminOrgs !== "undefined" ? adminOrgs : null) ? adminOrgs : [];
      const decos = typeof decorationTypesOn_ === "function" ? decorationTypesOn_() : [];
      return `
        <div class="bv-row">
          <label class="bv-field bv-grow">Name<input type="text" maxlength="40" value="${esc(d.name)}" data-bv="name" /></label>
          <label class="bv-field bv-grow">Description<input type="text" maxlength="120" value="${esc(def.description || "")}" data-bv="description" /></label>
        </div>
        <div class="bv-row">
          <label class="bv-field">Rows<select data-bv="lanes">${LANES.map(([k, l]) => `<option value="${k}" ${def.lanes === k ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
          <label class="bv-field">Order in a column<select data-bv="sort">${SORTS.map(([k, l]) => `<option value="${k}" ${def.sortInColumn === k ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
        </div>
        <h4 class="bv-h">Columns <span class="bv-muted">— an order goes in the first column that matches it</span></h4>
        <div class="bv-cols">${def.columns.map((c, i) => columnHtml(c, i, def.columns.length)).join("")}</div>
        <button type="button" class="admin-btn admin-btn-secondary" data-bv="add" ${def.columns.length >= MAX_COLUMNS ? "disabled" : ""}>+ Add column</button>
        <h4 class="bv-h">On each card</h4>
        <div class="bv-wrap">${CARD_FIELDS.map(([k, l, money]) => `<label class="bv-chk"><input type="checkbox" data-bv="card" value="${k}" ${def.cardFields.includes(k) ? "checked" : ""} /> ${esc(l)}${money ? ` <span class="bv-muted">(only for roles that see payments)</span>` : ""}</label>`).join("")}</div>
        <h4 class="bv-h">Starts filtered to</h4>
        <div class="bv-wrap">
          <label class="bv-chk"><input type="checkbox" data-bv="rushOnly" ${f.rushOnly ? "checked" : ""} /> Rush only</label>
          <label class="bv-field">Due within (days)<input type="number" min="0" max="365" step="1" value="${f.dueWithinDays == null ? "" : f.dueWithinDays}" placeholder="any" data-bv="dueWithin" /></label>
        </div>
        <div class="bv-wrap"><span class="bv-muted">Payment:</span>${PAYMENTS.map(([k, l]) => `<label class="bv-chk"><input type="checkbox" data-bv="filter" data-list="payment" value="${k}" ${f.payment.includes(k) ? "checked" : ""} /> ${esc(l)}</label>`).join("")}</div>
        ${decos.length > 1 ? `<div class="bv-wrap"><span class="bv-muted">Decoration:</span>${decos.map(k => `<label class="bv-chk"><input type="checkbox" data-bv="filter" data-list="decorations" value="${esc(k)}" ${f.decorations.includes(k) ? "checked" : ""} /> ${esc(decorationLabel_(k) || k)}</label>`).join("")}</div>` : ""}
        ${orgs.length > 1 ? `<div class="bv-wrap"><span class="bv-muted">Shops:</span>${orgs.map(o => `<label class="bv-chk"><input type="checkbox" data-bv="filter" data-list="orgIds" value="${esc(o.orgId)}" ${f.orgIds.includes(o.orgId) ? "checked" : ""} /> ${esc(o.name || o.orgId)}</label>`).join("")}</div>` : ""}
        <div class="bv-muted">Nothing ticked means all. People can change the filters on the board; this is where they start.</div>`;
    }
    function rolesTabHtml() {
      const d = st.draft;
      if (d.id == null) return `<div class="admin-note">Save the view first, then choose which roles have it.</div>`;
      const has = (k) => d.roles.find(r => r.roleKey === k);
      const defaultNow = (k) => { const v = st.views.find(v => v.id !== d.id && (v.roles || []).some(r => r.roleKey === k && r.isDefault)); return v ? v.name : ""; };
      return `<div class="admin-note">A role sees the views it has, and opens the board on its default. A role with no views sees “All steps”. Admin sees every view.</div>
        <table class="admin-table bv-roles"><thead><tr><th scope="col">Role</th><th scope="col">Has this view</th><th scope="col">Opens first</th></tr></thead><tbody>
        ${st.roleList.map(r => { const h = has(r.key), dn = defaultNow(r.key);
          return `<tr${opts.roleKey === r.key ? ` class="bv-hl"` : ""}><th scope="row">${esc(r.name)}</th>
            <td><input type="checkbox" data-bv="roleHas" value="${esc(r.key)}" ${h ? "checked" : ""} aria-label="${esc(r.name)} has this view" /></td>
            <td><input type="checkbox" data-bv="roleDefault" value="${esc(r.key)}" ${h && h.isDefault ? "checked" : ""} aria-label="${esc(r.name)} opens on this view" />
              ${dn && !(h && h.isDefault) ? `<span class="bv-muted">now: ${esc(dn)}</span>` : ""}</td></tr>`; }).join("")}
        </tbody></table>
        <div class="admin-actions"><button type="button" class="admin-btn" data-bv="saveRoles">Save roles</button></div>`;
    }
    function draw() {
      if (!ov.isConnected) return;
      const scroll = root.querySelector(".bv-main") ? root.querySelector(".bv-main").scrollTop : 0;
      const d = st.draft;
      root.innerHTML = `<div class="bv-wrapper">
        <div class="bv-side">${listHtml()}</div>
        <div class="bv-main">${!d ? `<div class="admin-empty">No views yet. Press + New.</div>` : `
          ${canFull ? `<div class="bv-tabs" role="tablist">
            <button type="button" role="tab" class="admin-btn${st.tab === "view" ? "" : " admin-btn-secondary"}" aria-selected="${st.tab === "view"}" data-bv="tab" data-tab="view">View</button>
            <button type="button" role="tab" class="admin-btn${st.tab === "roles" ? "" : " admin-btn-secondary"}" aria-selected="${st.tab === "roles"}" data-bv="tab" data-tab="roles">Roles</button></div>` : ""}
          ${st.tab === "roles" && canFull ? rolesTabHtml() : viewTabHtml() + `
            <div class="bv-preview" aria-live="polite" data-bv-preview></div>
            <div class="admin-actions bv-actions">
              <button type="button" class="admin-btn" data-bv="save">${d.id == null ? "Add view" : "Save view"}</button>
              <button type="button" class="admin-btn admin-btn-secondary" data-bv="undo" ${d.id == null ? "hidden" : ""}>Undo changes</button>
              ${canFull && d.builtIn ? `<button type="button" class="admin-btn admin-btn-secondary" data-bv="reset">Reset to default</button>` : ""}
            </div>`}`}
        </div></div>`;
      const main = root.querySelector(".bv-main"); if (main) main.scrollTop = scroll;
      drawPreview();
    }
    function drawPreview() {
      const box = root.querySelector("[data-bv-preview]"), d = st.draft;
      if (!box || !d) return;
      const warns = draftWarnings(d), err = draftError(d);
      let counts = "";
      root.querySelectorAll("[data-bv-count]").forEach(el => { el.textContent = ""; });
      if (st.orders) {
        const per = {}; let off = 0;
        st.orders.forEach(o => { const k = columnFor(d.def, o); if (k) per[k] = (per[k] || 0) + 1; else if (!CLOSED.includes(o.step) && filtersHold(d.def, o)) off++; });
        root.querySelectorAll("[data-bv-count]").forEach(el => { el.textContent = plural(per[el.dataset.bvCount] || 0, "order") + " now"; });
        counts = off ? `<div class="bv-warn">${plural(off, "open order isn't", "open orders aren't")} on this view right now.</div>` : `<div class="bv-ok">Every open order is on this view.</div>`;
      } else counts = `<div class="bv-muted">Counts show once the orders have loaded.</div>`;
      box.innerHTML = (err ? `<div class="bv-err">${esc(err)}</div>` : "") + warns.map(w => `<div class="bv-warn">${esc(w)}</div>`).join("") + counts;
    }

    // ---- Changes ------------------------------------------------------------------------------------------
    const col = (el) => st.draft.def.columns[Number(el.dataset.col)];
    function changed(redraw) { st.dirty = true; if (redraw) draw(); else drawPreview(); }
    function newColumnKey(label, used) {
      used = used || new Set(st.draft.def.columns.map(c => c.key));
      let k = slug(label), i = 2;
      while (used.has(k)) k = slug(label).slice(0, 26) + "-" + i++;
      return k;
    }
    root.addEventListener("input", (e) => {
      const t = e.target, a = t.dataset.bv, d = st.draft;
      if (!a || !d) return;
      if (a === "name") { d.name = t.value; changed(); }
      else if (a === "description") { d.def.description = t.value; changed(); }
      else if (a === "label") { col(t).label = t.value; changed(); }
      else if (a === "num") { const v = t.value.trim(); if (v === "") delete col(t)[t.dataset.prop]; else col(t)[t.dataset.prop] = Number(v); changed(); }
      else if (a === "dueWithin") { const v = t.value.trim(); d.def.filters.dueWithinDays = v === "" ? null : Number(v); changed(); }
    });
    root.addEventListener("change", (e) => {
      const t = e.target, a = t.dataset.bv, d = st.draft;
      if (!a || !d) return;
      if (a === "step") {
        const c = col(t), had = c.steps.some(s => CLOSED.includes(s));
        c.steps = c.steps.filter(s => s !== t.value);
        if (t.checked) { c.steps.push(t.value); c.steps.sort((x, y) => Object.keys(STEP).indexOf(x) - Object.keys(STEP).indexOf(y)); }
        const has = c.steps.some(s => CLOSED.includes(s));
        if (!has) delete c.closedDays;
        changed(had !== has);
      } else if (a === "fact") {
        const c = col(t), f = t.dataset.fact;
        c.where = c.where || { all: [], none: [] };
        c.where.all = c.where.all.filter(x => x !== f); c.where.none = c.where.none.filter(x => x !== f);
        if (t.value === "all" || t.value === "none") c.where[t.value].push(f);
        const n = c.where.all.length + c.where.none.length;
        if (!n) delete c.where;
        // The column's "Only some orders (n)" follows at once (redrawn in place: the select keeps the focus).
        const sum = t.closest(".bv-where") && t.closest(".bv-where").querySelector("summary");
        if (sum) sum.textContent = whereSummary(n);
        changed();
      } else if (a === "collapsed") { if (t.checked) col(t).collapsed = true; else delete col(t).collapsed; changed(); }
      else if (a === "lanes") { d.def.lanes = t.value; changed(); }
      else if (a === "sort") { d.def.sortInColumn = t.value; changed(); }
      else if (a === "card") { const set = new Set(d.def.cardFields); if (t.checked) set.add(t.value); else set.delete(t.value); d.def.cardFields = CARD_FIELDS.map(f => f[0]).filter(k => set.has(k)); changed(); }
      else if (a === "rushOnly") { d.def.filters.rushOnly = t.checked; changed(); }
      else if (a === "filter") { const L = t.dataset.list, list = d.def.filters[L].filter(x => x !== t.value); if (t.checked) list.push(t.value); d.def.filters[L] = list; changed(); }
      else if (a === "roleHas") {
        if (t.checked) { if (!d.roles.some(r => r.roleKey === t.value)) d.roles.push({ roleKey: t.value, isDefault: false }); }
        else d.roles = d.roles.filter(r => r.roleKey !== t.value);
        draw();
      } else if (a === "roleDefault") {
        const r = d.roles.find(x => x.roleKey === t.value);
        if (t.checked) { if (r) r.isDefault = true; else d.roles.push({ roleKey: t.value, isDefault: true }); }
        else if (r) r.isDefault = false;
        draw();
      }
    });
    root.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-bv]");
      if (!b || b.tagName === "INPUT" || b.tagName === "SELECT" || b.disabled || st.busy) return;
      const a = b.dataset.bv, d = st.draft;
      if (a === "pick") { const id = st.views.find(v => String(v.id) === b.dataset.id); if (id && id.id !== st.sel && await leaveOk()) { st.tab = "view"; pick(id.id); } }
      else if (a === "tab") {
        if (b.dataset.tab === st.tab) return;
        // A saved view's Roles part is of the view as saved; a new one's only says to save it first (nothing to discard).
        if (b.dataset.tab === "roles" && d && d.id != null) { if (!await leaveOk()) return; pick(st.sel, true); }
        st.tab = b.dataset.tab; draw();
      }
      else if (a === "new" || a === "copy") {
        if (!await leaveOk()) return;
        const base = a === "copy" && d ? d : null;
        st.draft = base ? { id: null, key: null, builtIn: false, name: (base.name + " copy").slice(0, 40), def: copy(base.def), roles: [] }
          : { id: null, key: null, builtIn: false, name: "New view", def: normalize({ columns: [{ key: "column", label: "Column", steps: [], _new: true }] }), roles: [] };
        st.sel = null; st.tab = "view"; st.dirty = true; draw();
        const n = root.querySelector('[data-bv="name"]'); if (n) { n.focus(); n.select(); }
      }
      else if (a === "add") { const c = { key: newColumnKey("column"), label: "New column", steps: [], _new: true }; d.def.columns.push(c); changed(true);
        const inp = root.querySelector(`[data-bv="label"][data-col="${d.def.columns.length - 1}"]`); if (inp) { inp.focus(); inp.select(); } }
      else if (a === "up" || a === "down") {
        const i = Number(b.dataset.col), j = a === "up" ? i - 1 : i + 1, cols = d.def.columns;
        if (j < 0 || j >= cols.length) return;
        [cols[i], cols[j]] = [cols[j], cols[i]]; changed(true);
        const again = root.querySelector(`[data-bv="${a}"][data-col="${j}"]:not(:disabled)`) || root.querySelector(`[data-bv="label"][data-col="${j}"]`); if (again) again.focus();
      }
      else if (a === "remove") { d.def.columns.splice(Number(b.dataset.col), 1); changed(true); }
      else if (a === "undo") { pick(st.sel); }
      else if (a === "save") await save();
      else if (a === "saveRoles") await saveRoles();
      else if (a === "reset") {
        if (!await askConfirm_("Put “" + d.name + "” back as it shipped?\n\nIts columns, cards and filters go back to the default. Which roles have it stays the same.", { confirmLabel: "Reset", danger: true })) return;
        await run(() => adminApi_({ action: "resetBoardView", viewId: d.id }), "Put back as it shipped.", d.id);
      }
      else if (a === "delete") {
        if (!await askConfirm_("Delete the view “" + d.name + "”?\n\nRoles that have it lose it; anyone on it goes to their role's default. This can't be undone.", { confirmLabel: "Delete", danger: true })) return;
        await run(() => adminApi_({ action: "deleteBoardView", viewId: d.id }), "View deleted.", null);
      }
    });

    async function run(call, msg, keepId) {
      st.busy = true;
      let done = false;
      // The message comes once the window is ready again: said before the reload, ✕ pressed on seeing it did nothing.
      try { await call(); done = true; st.dirty = false; await load(keepId); draw(); if (opts.onChange) opts.onChange(st.views); st.busy = false; showToast(msg); }
      catch (e) { showToast((done ? msg + " The window couldn't reload: " : "Couldn't do that: ") + ((e && e.message) || "unknown error"), true); }
      finally { st.busy = false; }
    }
    async function save() {
      const d = st.draft, err = draftError(d);
      if (err) { showToast(err, true); drawPreview(); return; }
      // New columns (+ Add column, a new view's first) get a key from their name, unlike any other column's; columns that
      // had one keep it (people's folded columns are kept by key). The draft keeps its own until the save is through.
      const def = copy(d.def);
      const kept = new Set(def.columns.filter(c => !c._new && c.key).map(c => c.key)), keys = new Set();
      def.columns.forEach(c => {
        c.label = String(c.label).trim();
        if (c._new || !c.key || keys.has(c.key)) c.key = newColumnKey(c.label, new Set([...kept, ...keys]));
        delete c._new;
        keys.add(c.key);
      });
      const body = { action: "saveBoardView", name: d.name.trim(), definition: def };
      if (d.id != null) body.viewId = d.id;
      st.busy = true;
      let said = "";
      try {
        const r = await adminApi_(body);
        const id = (r.view && r.view.id) != null ? r.view.id : (r.viewId != null ? r.viewId : d.id);
        st.dirty = false; said = d.id == null ? "View added." : "View saved.";
        await load(id); draw(); if (opts.onChange) opts.onChange(st.views);
        st.busy = false; showToast(said);
      } catch (e) { showToast((said ? said + " The window couldn't reload: " : "Couldn't save the view: ") + ((e && e.message) || "unknown error"), true); }
      finally { st.busy = false; }
    }
    async function saveRoles() {
      const d = st.draft;
      // A default is also a view the role has.
      const roles = d.roles.map(r => ({ roleKey: r.roleKey, isDefault: !!r.isDefault }));
      await run(() => adminApi_({ action: "setBoardViewRoles", viewId: d.id, roles }), "Roles saved.", d.id);
    }

    try { await load(null, true); draw(); ensureOrders(); }
    catch (e) { root.innerHTML = `<div class="admin-empty">${esc(e.message || "Couldn't load the views.")}</div>`; }
    return { close };
  }

  window.openBoardViewsEditor = openBoardViewsEditor;
})();
