// Production → Capacity calendar (phase 9, migrations/0122). admin.js loads this file on demand, the first time #capacity
// is opened (ensureCapacityPage_). The plan is worked out by the server on every visit (functions/_lib/capacity.js
// planCapacity, through the getCapacityPlan action) and never stored: every open order line is a job, its people time and
// machine time each rounded UP to whole chunks (10, 15 or 20 minutes, Global settings → Scheduling), and placed on the
// earliest free chunks of the people and machines set up here — by due date, then order date. This page shows one week of
// it: each person and machine by day (booked / available chunks), the jobs in plan order with late ones flagged, and the
// Availability panel where people and machines, their usual hours per weekday and one-day exceptions are set.
//
// A classic script like admin.js and admin-receivables.js, so it uses admin.js's own helpers as they are (adminApi_,
// adminSetHash, adminTitle_, adminPageHead_, adminCan_, adminCanOpen_, inventoryModal_, askConfirm_, adminDate_,
// localToday_, addDays_, decorationLabel_, decorationTypesOn_, openOrderFromDashboard_, adminKey,
// _currentAdminHash) and storefront.js's (escapeHtml, showToast). It adds one global, renderCapacity(app).
//
// No data-admin-action here: the names those run are a fixed list at the top of admin.js. The page puts its listeners on
// its own root element, which goes away with the page; each window puts its own on itself.
(function () {
  "use strict";

  const FN = "scheduling.plan";
  const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const COLS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];   // the grid runs Monday to Sunday
  const DAY_LABEL = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
  // What the page was showing, kept while the admin is open so coming back finds the same week.
  const view = { week: "", includeUnpaid: false, showAll: false };

  const stillOn = (root) => _currentAdminHash === "capacity" && !!root && root.isConnected;
  const plural = (n, one, many) => n + " " + (n === 1 ? one : (many || one + "s"));
  const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
  const weekdayOf = (day) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || ""); return m ? WEEKDAYS[new Date(Date.UTC(+m[1], m[2] - 1, +m[3])).getUTCDay()] : ""; };
  const mondayOf = (day) => { const i = WEEKDAYS.indexOf(weekdayOf(day)); return i < 0 ? day : addDays_(day, i === 0 ? -6 : 1 - i); };
  // Minutes as "1 h 30 min" / "45 min" / "0".
  const fmtMin = (m) => { m = Math.max(0, Math.round(Number(m) || 0)); if (!m) return "0"; const h = Math.floor(m / 60), r = m % 60; return h ? h + " h" + (r ? " " + r + " min" : "") : r + " min"; };
  // Minutes as hours for a box: 480 → "8", 450 → "7:30", 0 → "".
  const hoursText = (m) => { m = Math.max(0, Math.round(Number(m) || 0)); if (!m) return ""; const h = Math.floor(m / 60), r = m % 60; return r ? h + ":" + String(r).padStart(2, "0") : String(h); };
  // A box's hours as minutes: "8", "7.5", "7:30" (blank = 0); NaN for anything else or more than 24 hours.
  function hoursToMinutes(v) {
    const t = String(v == null ? "" : v).trim();
    if (!t) return 0;
    let m = /^(\d{1,2}):([0-5]\d)$/.exec(t);
    if (m) { const x = Number(m[1]) * 60 + Number(m[2]); return x <= 1440 ? x : NaN; }
    m = /^(\d{1,2}(?:\.\d{1,2})?)$/.exec(t);
    if (m) { const x = Math.round(Number(m[1]) * 60); return x <= 1440 ? x : NaN; }
    return NaN;
  }
  // The stored JSON lists (decorationTypes, weekJson) may come as text or as values.
  const parse = (v, fallback) => { if (v && typeof v === "object") return v; try { const x = JSON.parse(v); return x && typeof x === "object" ? x : fallback; } catch (e) { return fallback; } };
  const typesOf = (r) => { const t = parse(r && r.decorationTypes, []); return Array.isArray(t) ? t.map(String) : []; };
  const weekOf = (r) => { const w = parse(r && r.weekJson, {}); const out = {}; WEEKDAYS.forEach(k => { out[k] = Math.max(0, Math.round(Number(w[k]) || 0)); }); return out; };
  const typeLabel = (k) => (typeof decorationLabel_ === "function" && decorationLabel_(k)) || k || "";
  const dayHead = (day) => adminDate_(day, { month: "short", day: "numeric" });

  async function renderPage(app) {
    adminSetHash("capacity");
    document.title = adminTitle_("Capacity calendar");
    const today = localToday_();
    if (!isDay(view.week)) view.week = mondayOf(today);
    const canEdit = adminCan_(FN, "edit");
    app.innerHTML = `
      ${adminPageHead_("Capacity calendar")}
      <div class="admin-panel cust-page cap-page" id="capPage" style="--org-accent:var(--accent);">
        <div class="cust-bar cap-bar">
          <div class="cap-week" role="group" aria-label="Week">
            <button type="button" class="admin-btn admin-btn-secondary" data-cap-week="-7" aria-label="Previous week" data-perm-keep>&larr;</button>
            <strong class="cap-week-label" id="capWeekLabel"></strong>
            <button type="button" class="admin-btn admin-btn-secondary" data-cap-week="7" aria-label="Next week" data-perm-keep>&rarr;</button>
            <button type="button" class="admin-btn admin-btn-secondary" data-cap-week="0" data-perm-keep>This week</button>
          </div>
          <label class="checkbox-row cap-unpaid"><input type="checkbox" id="capUnpaid"${view.includeUnpaid ? " checked" : ""}> Include unpaid orders</label>
        </div>
        <div class="cust-note" id="capChunk"></div>
        <div class="cust-err" id="capWarnings" role="status"></div>
        <div id="capGrid"><div class="cust-note">Loading…</div></div>
        <h3 class="cust-h">Jobs in plan order</h3>
        <div id="capJobs"></div>
        <h3 class="cust-h">Availability</h3>
        <div class="cust-note">The people and machines the plan uses, and their usual hours each weekday. ${canEdit ? "Click a day in the calendar above to change that one day (a day off, a long shift)." : ""}
          A machine only takes jobs of the decoration types ticked for it; people take every job's handling time.</div>
        ${canEdit ? `<div class="admin-actions cap-add"><button type="button" class="admin-btn" data-cap-add="person" data-need="${FN}:edit">+ Add a person</button>
          <button type="button" class="admin-btn" data-cap-add="machine" data-need="${FN}:edit">+ Add a machine</button></div>` : ""}
        <div id="capResources"></div>
      </div>`;
    const root = document.getElementById("capPage");
    const $ = (sel) => root.querySelector(sel);
    let plan = null, resources = [], users = null, machines = null, asked = 0, askedRes = 0;

    const weekDays = () => COLS.map((_, i) => addDays_(view.week, i));
    const chunkOf = () => { const c = Number((plan && plan.settings && plan.settings.chunkMinutes) || (plan && plan.chunkMinutes)); return [10, 15, 20].includes(c) ? c : 15; };
    // An exception the server sent with the plan (resourceId + day), if any.
    const exceptionAt = (rid, day) => ((plan && plan.exceptions) || []).find(x => Number(x.resourceId) === Number(rid) && x.day === day) || null;

    function drawWeekLabel() {
      const end = addDays_(view.week, 6);
      $("#capWeekLabel").textContent = `${adminDate_(view.week, { month: "short", day: "numeric" })} – ${adminDate_(end, { month: "short", day: "numeric", year: "numeric" })}`;
    }

    function drawGrid() {
      const d = plan || {};
      const chunk = chunkOf();
      $("#capChunk").innerHTML = `1 chunk = ${chunk} min. Every job is rounded up to whole chunks — people time and machine time separately. Each cell is booked / available chunks for that day.`;
      const warn = Array.isArray(d.warnings) ? d.warnings.filter(Boolean) : [];
      $("#capWarnings").innerHTML = warn.length ? warn.map(w => `<div>${escapeHtml(String(w))}</div>`).join("") : "";
      const rs = Array.isArray(d.resources) ? d.resources.slice() : [];
      if (!rs.length) {
        $("#capGrid").innerHTML = `<div class="cust-note cap-empty">No people or machines are set up yet, so nothing can be planned. ${canEdit ? "Add them under Availability below, with their usual hours." : "A manager adds them under Availability."}</div>`;
        return;
      }
      rs.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "person" ? -1 : 1));
      const planned = new Set(Array.isArray(d.days) ? d.days : []);
      const days = weekDays();
      const today = localToday_();
      const cell = (r, day) => {
        const c = (r.byDay && r.byDay[day]) || null;
        const ex = exceptionAt(r.id, day);
        const click = canEdit ? ` data-cap-cell="${escapeHtml(String(r.id))}" data-day="${day}" title="Change this day's hours"` : "";
        if (!c || !planned.has(day)) return `<td class="cap-cell cap-cell-none"${canEdit ? click : ""}>·</td>`;
        const avail = Number(c.availableChunks) || 0, booked = Number(c.bookedChunks) || 0;
        const over = booked > avail;
        const pct = avail ? Math.min(100, Math.round(booked / avail * 100)) : (booked ? 100 : 0);
        return `<td class="cap-cell${day < today ? " cap-past" : ""}${over ? " cap-over" : ""}${!avail && !booked ? " cap-off" : ""}${ex ? " cap-ex" : ""}"${click}>
          <div class="cap-n">${!avail && !booked ? "off" : `${booked} / ${avail}`}</div>
          ${avail || booked ? `<div class="cap-bar-o" aria-hidden="true"><span class="cap-bar-i" style="width:${pct}%"></span></div>` : ""}
          ${ex ? `<div class="cap-ex-note">${escapeHtml(ex.note || "Changed")}</div>` : ""}</td>`;
      };
      $("#capGrid").innerHTML = `<div class="admin-table-wrap cap-grid-wrap"><table class="cust-table cap-grid">
        <thead><tr><th>Person / machine</th>${days.map((day, i) => `<th class="cap-dayh${day === today ? " cap-today" : ""}">${DAY_LABEL[COLS[i]]}<div class="cap-sub">${escapeHtml(dayHead(day))}</div></th>`).join("")}</tr></thead>
        <tbody>${rs.map(r => `<tr><td class="cap-rname"><strong>${escapeHtml(r.name || "")}</strong><div class="cap-sub">${r.kind === "machine" ? "Machine" : "Person"}</div></td>${days.map(day => cell(r, day)).join("")}</tr>`).join("")}</tbody>
      </table></div>
      <div class="cust-note">Red: booked past what is available that day. A job that doesn't fit is moved on to later days.</div>`;
    }

    function drawJobs() {
      const d = plan || {};
      const chunk = chunkOf();
      const jobs = Array.isArray(d.jobs) ? d.jobs : [];
      const days = new Set(weekDays());
      const inWeek = (j) => (j.plannedDays || []).some(x => days.has(x));
      const shown = view.showAll ? jobs : jobs.filter(j => inWeek(j) || j.unplaceable || j.late);
      const canOrders = typeof adminCanOpen_ !== "function" || adminCanOpen_("orders");
      const time = (chunks) => { const n = Number(chunks) || 0; return n ? `${plural(n, "chunk")}<div class="cap-sub">${fmtMin(n * chunk)}</div>` : "—"; };
      const planned = (j) => {
        const p = Array.isArray(j.plannedDays) ? j.plannedDays : [];
        if (!p.length) return "—";
        const first = p[0], last = p[p.length - 1];
        return escapeHtml(first === last ? dayHead(first) : dayHead(first) + " – " + dayHead(last));
      };
      const flags = (j) => [j.unplaceable ? `<span class="cust-tag cust-tag-warn">Can't place</span>` : "", j.late ? `<span class="cust-tag cust-tag-warn">LATE</span>` : "",
        j.rush ? `<span class="cust-tag cap-tag-rush">Rush</span>` : "", j.cleared === false ? `<span class="cust-tag">Unpaid</span>` : ""].filter(Boolean).join(" ");
      const head = `<div class="cust-h-row cap-jobs-head"><div class="cust-note" style="margin:0;">${view.showAll ? `All ${plural(jobs.length, "job")} in the plan.` : `${plural(shown.length, "job")} this week (with any late or unplaceable), of ${jobs.length} in the plan.`}</div>
        ${jobs.length ? `<button type="button" class="admin-btn admin-btn-secondary" id="capShowAll" data-perm-keep>${view.showAll ? "Only this week" : "Show every job"}</button>` : ""}</div>`;
      if (!jobs.length) { $("#capJobs").innerHTML = `<div class="cust-note">No open work to plan${view.includeUnpaid ? "" : " (unpaid orders are left out — tick Include unpaid orders to add them)"}.</div>`; return; }
      $("#capJobs").innerHTML = head + (shown.length ? `<div class="admin-table-wrap"><table class="stack-mobile cust-table cap-jobs">
        <thead><tr><th>Order</th><th>Customer</th><th>Product</th><th>Type</th><th class="cust-num">Qty</th><th class="cust-num">People</th><th class="cust-num">Machine</th><th>Planned</th><th>Due</th><th></th></tr></thead>
        <tbody>${shown.map(j => {
          const i = jobs.indexOf(j);
          return `<tr class="${j.late || j.unplaceable ? "cap-late" : ""}">
            <td class="stack-title">${canOrders && j.orderId ? `<button type="button" class="ar-linkbtn mono" data-cap-open="${i}" title="Open this order in its shop's orders">${escapeHtml(j.orderId)}</button>` : `<span class="mono">${escapeHtml(j.orderId || "")}</span>`}</td>
            <td>${escapeHtml(j.customerName || "—")}</td>
            <td>${escapeHtml([j.productName, j.size, j.garmentColor].filter(Boolean).join(" · "))}</td>
            <td>${escapeHtml(typeLabel(j.type))}</td>
            <td class="cust-num">${Number(j.qty) || 0}</td>
            <td class="cust-num">${time(j.peopleChunks)}</td>
            <td class="cust-num">${time(j.machineChunks)}</td>
            <td>${planned(j)}${j.finishDay ? `<div class="cap-sub">done ${escapeHtml(dayHead(j.finishDay))}</div>` : ""}</td>
            <td>${j.dueDate ? escapeHtml(adminDate_(j.dueDate)) : "—"}</td>
            <td>${flags(j)}${j.unplaceable && j.reason ? `<div class="cap-sub">${escapeHtml(j.reason)}</div>` : ""}</td>
          </tr>`; }).join("")}</tbody></table></div>` : `<div class="cust-note">Nothing is planned in this week.</div>`);
    }

    function drawResources() {
      const box = $("#capResources");
      const list = resources.filter(r => r.active !== 0 && r.active !== false).slice().sort((a, b) => (a.kind === b.kind ? (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) : a.kind === "person" ? -1 : 1));
      if (!list.length) { box.innerHTML = `<div class="cust-note">No people or machines yet.</div>`; return; }
      const linked = (r) => {
        if (r.kind === "person") { const u = (users || []).find(x => Number(x.id) === Number(r.userId)); return r.userId ? (u ? escapeHtml(u.name || u.email) : escapeHtml(r.userName || "User " + r.userId)) : "—"; }
        const m = (machines || []).find(x => Number(x.id) === Number(r.machineId));
        return r.machineId ? (m ? escapeHtml(m.name) : escapeHtml(r.machineName || "Machine " + r.machineId)) : "—";
      };
      box.innerHTML = `<div class="admin-table-wrap"><table class="stack-mobile cust-table cap-res">
        <thead><tr><th>Name</th><th>Kind</th><th>Linked to</th><th>Does</th>${COLS.map(k => `<th class="cust-num">${DAY_LABEL[k]}</th>`).join("")}${canEdit ? "<th></th>" : ""}</tr></thead>
        <tbody>${list.map(r => { const w = weekOf(r); const i = resources.indexOf(r); return `<tr>
          <td class="stack-title"><strong>${escapeHtml(r.name || "")}</strong></td>
          <td>${r.kind === "machine" ? "Machine" : "Person"}</td>
          <td>${linked(r)}</td>
          <td>${r.kind === "machine" ? (typesOf(r).map(t => escapeHtml(typeLabel(t))).join(", ") || `<span class="cust-tag cust-tag-warn">No types</span>`) : "Every job"}</td>
          ${COLS.map(k => `<td class="cust-num">${w[k] ? escapeHtml(hoursText(w[k])) + " h" : "—"}</td>`).join("")}
          ${canEdit ? `<td class="cap-actions"><button type="button" class="admin-btn admin-btn-sm" data-cap-edit="${i}" data-need="${FN}:edit">Edit</button>
            <button type="button" class="admin-btn admin-btn-sm admin-btn-danger" data-cap-remove="${i}" data-need="${FN}:edit">Remove</button></td>` : ""}
        </tr>`; }).join("")}</tbody></table></div>`;
    }

    async function loadPlan() {
      const mine = ++asked;   // a slower, older answer must not replace a newer one
      // The week shown is the window; the server places the jobs from today whatever the window (a later week still
      // shows what earlier weeks couldn't fit), and a past week shows its hours with nothing booked.
      try {
        const d = await adminApi_({ action: "getCapacityPlan", startDay: view.week, weeks: 1, includeUnpaid: !!view.includeUnpaid });
        if (mine !== asked || !stillOn(root)) return;
        const p = d && typeof d === "object" ? (d.plan && typeof d.plan === "object" ? Object.assign({}, d.plan) : Object.assign({}, d)) : {};
        if (!p.settings && d && d.settings) p.settings = d.settings;
        if (!p.exceptions && d && Array.isArray(d.exceptions)) p.exceptions = d.exceptions;
        plan = p;
        // The answer carries the people and machines with their hours too (resourceList): the Availability panel follows.
        if (Array.isArray(d && d.resourceList)) { resources = d.resourceList; askedRes++; drawResources(); }
        drawGrid(); drawJobs();
      } catch (e) {
        if (mine !== asked || !stillOn(root)) return;
        plan = null;
        $("#capGrid").innerHTML = `<div class="cust-err" role="alert">${escapeHtml(e.message || "Couldn't load the plan.")}</div>`;
        $("#capJobs").innerHTML = "";
      }
    }
    async function loadResources() {
      const mine = ++askedRes;
      try {
        const d = await adminApi_({ action: "listCapacityResources" });
        if (mine !== askedRes || !stillOn(root)) return;
        resources = Array.isArray(d && d.resources) ? d.resources : Array.isArray(d) ? d : [];
        if (d && Array.isArray(d.users)) users = d.users;
        if (d && Array.isArray(d.machines)) machines = d.machines;
        drawResources();
      } catch (e) {
        if (mine !== askedRes || !stillOn(root)) return;
        $("#capResources").innerHTML = `<div class="cust-err" role="alert">${escapeHtml(e.message || "Couldn't load the people and machines.")}</div>`;
      }
    }
    // Who can be linked: the users (when this role may list them) and the machines (when it may see them). Either may
    // be refused; the window then offers no link but keeps the one already there.
    async function loadLinks() {
      if (users === null) {
        users = [];
        try {
          const res = await fetch("/api/admin-users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "list", key: adminKey }) });
          const d = await res.json();
          if (res.ok && d && Array.isArray(d.users)) users = d.users.filter(u => u.status !== "disabled");
        } catch (e) { /* no list: no picker */ }
      }
      if (machines === null) {
        machines = [];
        try { const d = await adminApi_({ action: "listMachines" }); machines = Array.isArray(d && d.machines) ? d.machines : []; } catch (e) { /* none */ }
      }
    }

    async function editResource(r, kind) {
      await loadLinks();
      if (!stillOn(root)) return;
      const isNew = !r;
      kind = r ? r.kind : kind;
      const w = weekOf(r || { weekJson: { mon: 480, tue: 480, wed: 480, thu: 480, fri: 480 } });   // a new one: 8 hours Monday to Friday
      const types = new Set(r ? typesOf(r) : []);
      const typeKeys = [...new Set((typeof decorationTypesOn_ === "function" ? decorationTypesOn_() : []).concat([...types]))];
      const linkOpts = kind === "person"
        ? [`<option value="">Nobody (a worker without a sign-in)</option>`].concat((users || []).map(u => `<option value="${escapeHtml(String(u.id))}"${Number(r && r.userId) === Number(u.id) ? " selected" : ""}>${escapeHtml(u.name || u.email)}</option>`))
        : [`<option value="">None (a press or printer not on Machines)</option>`].concat((machines || []).map(m => `<option value="${escapeHtml(String(m.id))}"${Number(r && r.machineId) === Number(m.id) ? " selected" : ""}>${escapeHtml(m.name)}</option>`));
      const linkKnown = kind === "person" ? (users || []).length : (machines || []).length;
      const keepLink = r && (kind === "person" ? r.userId : r.machineId) && !linkKnown;
      const keptName = r ? (kind === "person" ? r.userName || "user " + r.userId : r.machineName || "machine " + r.machineId) : "";
      const title = (isNew ? (kind === "person" ? "Add a person" : "Add a machine") : "Edit " + escapeHtml(r.name || ""));
      const { ov, close } = inventoryModal_(title, `
        <div class="cust-field"><span>Name</span><input id="capRName" maxlength="80" value="${escapeHtml((r && r.name) || "")}" placeholder="${kind === "person" ? "e.g. Pat" : "e.g. Machine A"}"></div>
        ${linkKnown ? `<label class="cust-field cap-mt"><span>${kind === "person" ? "Signs in as (optional)" : "Machine on the Machines page (optional)"}</span><select id="capRLink">${linkOpts.join("")}</select></label>`
          : keepLink ? `<div class="cust-note">Linked to ${escapeHtml(keptName)} (kept).</div>` : ""}
        ${kind === "machine" ? `<fieldset class="cap-types"><legend>Decoration types it does</legend>
          ${typeKeys.length ? typeKeys.map(k => `<label class="checkbox-row"><input type="checkbox" class="capRType" value="${escapeHtml(k)}"${types.has(k) ? " checked" : ""}> ${escapeHtml(typeLabel(k))}</label>`).join("") : `<div class="cust-note">No decoration types are switched on.</div>`}
        </fieldset>` : ""}
        <div class="cap-mt"><strong>Usual hours</strong> <span class="cap-sub">— hours, or hours:minutes (8, 7.5, 7:30); blank is a day off</span></div>
        <div class="cap-hours">${COLS.map(k => `<label class="cust-field"><span>${DAY_LABEL[k]}</span><input class="capRHours" data-day="${k}" inputmode="decimal" value="${escapeHtml(hoursText(w[k]))}" maxlength="5"></label>`).join("")}</div>
        <div class="cust-err" id="capRErr" role="alert"></div>
        <div class="admin-actions"><button type="button" class="admin-btn" id="capRSave">${isNew ? "Add" : "Save"}</button>
          <button type="button" class="admin-btn admin-btn-secondary" id="capRCancel">Cancel</button></div>`, 560, { guard: true });
      const q = (s) => ov.querySelector(s);
      q("#capRCancel").addEventListener("click", close);
      q("#capRSave").addEventListener("click", async () => {
        const err = q("#capRErr");
        err.textContent = "";
        const name = q("#capRName").value.trim();
        if (!name) { err.textContent = "Give it a name."; return; }
        if (name.length > 80) { err.textContent = "The name is up to 80 characters."; return; }
        const weekJson = {};
        for (const box of ov.querySelectorAll(".capRHours")) {
          const m = hoursToMinutes(box.value);
          if (!Number.isFinite(m)) { err.textContent = `${DAY_LABEL[box.dataset.day]}: type hours like 8, 7.5 or 7:30 (at most 24).`; box.focus(); return; }
          weekJson[box.dataset.day] = m;
        }
        const v = { kind, name, weekJson };
        if (r && r.id != null) v.id = r.id;
        const link = q("#capRLink");
        if (kind === "person") v.userId = link ? (link.value ? Number(link.value) : null) : (r ? r.userId || null : null);
        else {
          v.machineId = link ? (link.value ? Number(link.value) : null) : (r ? r.machineId || null : null);
          v.decorationTypes = [...ov.querySelectorAll(".capRType:checked")].map(b => b.value);
          if (!v.decorationTypes.length) { err.textContent = "Tick the decoration types this machine does."; return; }
        }
        const btn = q("#capRSave"); btn.disabled = true;
        try {
          await adminApi_({ action: "saveCapacityResource", resource: v });
          close();
          showToast(isNew ? `${name} added.` : `${name} saved.`);
          if (stillOn(root)) { loadResources(); loadPlan(); }
        } catch (e) { err.textContent = e.message || "Couldn't save."; btn.disabled = false; }
      });
      q("#capRName").focus();
    }

    async function removeResource(r) {
      if (!r) return;
      if (!(await askConfirm_(`Remove ${r.name}?\n\nThe plan stops using ${r.kind === "machine" ? "this machine" : "this person"}. Nothing else changes.`, { confirmLabel: "Remove" }))) return;
      try {
        await adminApi_({ action: "deleteCapacityResource", id: r.id });
        showToast(`${r.name} removed.`);
        if (stillOn(root)) { loadResources(); loadPlan(); }
      } catch (e) { showToast("Couldn't remove it: " + (e.message || "unknown error"), true); }
    }

    function editDay(rid, day) {
      const r = resources.find(x => Number(x.id) === Number(rid)) || ((plan && plan.resources) || []).find(x => Number(x.id) === Number(rid));
      if (!r) return;
      const usual = weekOf(r)[weekdayOf(day)] || 0;
      const ex = exceptionAt(rid, day);
      const { ov, close } = inventoryModal_(`${escapeHtml(r.name || "")} — ${escapeHtml(adminDate_(day, { weekday: "long", month: "long", day: "numeric" }))}`, `
        <div class="cust-note">Usual hours that weekday: <strong>${usual ? escapeHtml(hoursText(usual)) + " h" : "a day off"}</strong>.${ex ? ` This day is changed to <strong>${ex.minutes ? escapeHtml(hoursText(ex.minutes)) + " h" : "a day off"}</strong>.` : ""}</div>
        <label class="cust-field cap-mt"><span>Hours that day (0 or blank for a day off)</span><input id="capDHours" inputmode="decimal" maxlength="5" value="${escapeHtml(hoursText(ex ? ex.minutes : usual))}"></label>
        <label class="cust-field cap-mt"><span>Note (optional)</span><input id="capDNote" maxlength="200" value="${escapeHtml((ex && ex.note) || "")}" placeholder="e.g. Holiday, Training"></label>
        <div class="cust-err" id="capDErr" role="alert"></div>
        <div class="admin-actions"><button type="button" class="admin-btn" id="capDSave">Save this day</button>
          <button type="button" class="admin-btn admin-btn-secondary" id="capDClear">Back to usual hours</button>
          <button type="button" class="admin-btn admin-btn-secondary" id="capDCancel">Cancel</button></div>`, 460, { guard: true });
      const q = (s) => ov.querySelector(s);
      const send = async (minutes, note, btn) => {
        btn.disabled = true;
        try {
          await adminApi_({ action: "setCapacityException", resourceId: Number(rid), day, minutes, note });
          close();
          showToast(minutes == null ? "Back to the usual hours." : "Day saved.");
          if (stillOn(root)) loadPlan();
        } catch (e) { q("#capDErr").textContent = e.message || "Couldn't save."; btn.disabled = false; }
      };
      q("#capDCancel").addEventListener("click", close);
      q("#capDClear").addEventListener("click", (e) => send(null, "", e.currentTarget));
      q("#capDSave").addEventListener("click", (e) => {
        const m = hoursToMinutes(q("#capDHours").value);
        if (!Number.isFinite(m)) { q("#capDErr").textContent = "Type hours like 8, 7.5 or 7:30 (at most 24)."; return; }
        send(m, q("#capDNote").value.trim().slice(0, 200), e.currentTarget);
      });
      q("#capDHours").focus();
    }

    root.addEventListener("change", (e) => {
      if (e.target.id === "capUnpaid") { view.includeUnpaid = e.target.checked; loadPlan(); }
    });
    root.addEventListener("click", (e) => {
      const cellEl = e.target.closest("[data-cap-cell]");
      if (cellEl && root.contains(cellEl) && canEdit) { editDay(cellEl.dataset.capCell, cellEl.dataset.day); return; }
      const btn = e.target.closest("button");
      if (!btn || !root.contains(btn)) return;
      if (btn.dataset.capWeek != null) {
        const n = Number(btn.dataset.capWeek);
        view.week = n ? addDays_(view.week, n) : mondayOf(localToday_());
        drawWeekLabel(); loadPlan();
        return;
      }
      if (btn.id === "capShowAll") { view.showAll = !view.showAll; drawJobs(); return; }
      if (btn.dataset.capOpen != null) {
        const j = ((plan && plan.jobs) || [])[Number(btn.dataset.capOpen)];
        if (j) openOrderFromDashboard_(j.orgId, j.orderId, j.placedAt);
        return;
      }
      if (btn.dataset.capAdd) { editResource(null, btn.dataset.capAdd); return; }
      if (btn.dataset.capEdit != null) { editResource(resources[Number(btn.dataset.capEdit)], null); return; }
      if (btn.dataset.capRemove != null) { removeResource(resources[Number(btn.dataset.capRemove)]); return; }
    });

    drawWeekLabel();
    await Promise.all([loadPlan(), loadResources()]);
  }

  window.renderCapacity = function renderCapacity(app) { return renderPage(app); };
})();
