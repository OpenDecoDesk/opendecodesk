// Settings → Timesheets (phase 9, migrations/0122). admin.js loads this file on demand, the first time #timesheets is
// opened (ensureTimeclockPage_). Staff clock in and out from the button in the menu bar (admin.js navClock_); while the
// Time clock feature is on, the Run order also records time on each job — from Start to Done on an embroidery run, from
// Start to Mark made on other decoration — against the person who pressed it (db.js startJobTime_ / stopJobTime_). This
// page is the manager's view of it: for a date range (this week by default) and one person or everyone, each person's
// shift time and job time per day, the labor it cost (only with costs.view: minutes × the person's hourly rate when the
// entry closed), and every entry, which can be corrected (start, end, note) or voided. CSV export of both.
//
// A classic script like admin.js and admin-receivables.js, so it uses admin.js's own helpers as they are (adminApi_,
// adminSetHash, adminTitle_, adminPageHead_, adminCan_, inventoryModal_, askConfirm_, adminMoney_, adminDate_,
// adminTime_, localToday_, addDays_, localDateTime_, localDateTimeToDate_, downloadCsv_, adminKey, _currentAdminHash)
// and storefront.js's (escapeHtml, showToast, siteFeatures). It adds one global, renderTimesheets(app).
//
// No data-admin-action here: the names those run are a fixed list at the top of admin.js. The page puts its listeners on
// its own root element, which goes away with the page; each window puts its own on itself.
(function () {
  "use strict";

  const FN = "time.manage";
  const KIND = { shift: "Shift", job: "Job" };
  const view = { from: "", to: "", userId: "" };

  const stillOn = (root) => _currentAdminHash === "timesheets" && !!root && root.isConnected;
  const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
  const mondayOf = (day) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || ""); if (!m) return day; const i = new Date(Date.UTC(+m[1], m[2] - 1, +m[3])).getUTCDay(); return addDays_(day, i === 0 ? -6 : 1 - i); };
  const fmtMin = (m) => { m = Math.max(0, Math.round(Number(m) || 0)); const h = Math.floor(m / 60), r = m % 60; return h + ":" + String(r).padStart(2, "0"); };
  const money = (c) => adminMoney_((Number(c) || 0) / 100);
  const minutesOf = (e) => { if (!e.endedAt) return null; const a = new Date(e.startedAt).getTime(), b = new Date(e.endedAt).getTime(); return isFinite(a) && isFinite(b) && b >= a ? Math.round((b - a) / 60000) : null; };
  const when = (v) => v ? adminDate_(v, { month: "short", day: "numeric" }) + " " + adminTime_(v) : "";
  const timeClockOn = () => typeof siteFeatures !== "undefined" && !!siteFeatures && siteFeatures.timeClock === true;

  async function renderPage(app) {
    adminSetHash("timesheets");
    document.title = adminTitle_("Timesheets");
    if (!isDay(view.from) || !isDay(view.to)) { view.from = mondayOf(localToday_()); view.to = addDays_(view.from, 6); }
    const canEdit = adminCan_(FN, "edit");
    const costs = adminCan_("costs.view", "read");
    app.innerHTML = `
      ${adminPageHead_("Timesheets")}
      <div class="admin-panel cust-page ts-page" id="tsPage" style="--org-accent:var(--accent);">
        ${timeClockOn() ? "" : `<div class="cust-note ts-off">The Time clock is switched off, so nobody can clock in and no job time is recorded. ${typeof adminCanOpen_ === "function" && adminCanOpen_("settings") ? `Turn it on under <a href="#settings">Global settings → Features</a>.` : "An admin can turn it on under Global settings → Features."} What was recorded before is below.</div>`}
        <form class="cust-bar" id="tsFilters" novalidate>
          <label class="cust-field"><span>From</span><input type="date" id="tsFrom" value="${escapeHtml(view.from)}" max="9999-12-31"></label>
          <label class="cust-field"><span>To</span><input type="date" id="tsTo" value="${escapeHtml(view.to)}" max="9999-12-31"></label>
          <label class="cust-field"><span>Person</span><select id="tsUser"><option value="">Everyone</option></select></label>
          <button type="button" class="admin-btn admin-btn-secondary" id="tsThisWeek" data-perm-keep>This week</button>
          <button type="button" class="admin-btn admin-btn-secondary" id="tsLastWeek" data-perm-keep>Last week</button>
          <button type="button" class="admin-btn admin-btn-secondary" id="tsCsv" data-perm-keep disabled>Download CSV</button>
        </form>
        <div class="gc-totals" id="tsTotals" aria-live="polite"></div>
        <h3 class="cust-h">By person and day</h3>
        <div id="tsSheet"><div class="cust-note">Loading…</div></div>
        <h3 class="cust-h">Entries</h3>
        <div id="tsEntries"><div class="cust-note">Loading…</div></div>
        <div class="cust-note">A shift is the time between Clock in and Clock out; clocking out also ends any job still running. A job left running over 12 hours, or a shift over 16 hours, is marked Check for a manager to correct. Job time is recorded from the Run order (Start to Done, Start to Mark made) and may overlap a shift. ${costs ? "Labor is job time × the person's hourly rate when the entry closed (Users → the person → Hourly rate); it is the labor in Profit per job." : ""}</div>
      </div>`;
    const root = document.getElementById("tsPage");
    const $ = (sel) => root.querySelector(sel);
    let sheet = [], entries = [], people = [], asked = 0;

    function drawPeople() {
      const sel = $("#tsUser");
      const list = people.slice();
      if (view.userId && !list.some(p => String(p.id) === String(view.userId))) list.push({ id: view.userId, name: "User " + view.userId });
      sel.innerHTML = `<option value="">Everyone</option>` + list.map(p => `<option value="${escapeHtml(String(p.id))}"${String(p.id) === String(view.userId) ? " selected" : ""}>${escapeHtml(p.name || p.email || "User " + p.id)}</option>`).join("");
    }
    const nameOf = (uid, given) => given || ((people.find(p => String(p.id) === String(uid)) || {}).name) || ("User " + uid);

    function draw() {
      const cell = (label, v, note) => `<div class="gc-total"><div class="gc-total-n">${v}</div><div class="gc-total-l">${escapeHtml(label)}</div>${note ? `<div class="gc-total-note">${escapeHtml(note)}</div>` : ""}</div>`;
      const shiftT = sheet.reduce((t, r) => t + (Number(r.shiftMinutes) || 0), 0), jobT = sheet.reduce((t, r) => t + (Number(r.jobMinutes) || 0), 0);
      const laborT = sheet.reduce((t, r) => t + (Number(r.laborCents) || 0), 0);
      const open = entries.filter(e => !e.endedAt && !e.voidedAt).length;
      $("#tsTotals").innerHTML = cell("Shift time", fmtMin(shiftT), "hours:minutes") + cell("Job time", fmtMin(jobT), "hours:minutes")
        + (costs ? cell("Labor", money(laborT), "") : "") + cell("Still running", String(open), open ? "Clocked in or a job not finished" : "");
      $("#tsCsv").disabled = !sheet.length && !entries.length;

      if (!sheet.length) $("#tsSheet").innerHTML = `<div class="cust-note">No time recorded in these dates.</div>`;
      else {
        const byUser = new Map();
        for (const r of sheet) { const k = String(r.userId); if (!byUser.has(k)) byUser.set(k, []); byUser.get(k).push(r); }
        $("#tsSheet").innerHTML = `<div class="admin-table-wrap"><table class="stack-mobile cust-table ts-sheet">
          <thead><tr><th>Person</th><th>Day</th><th class="cust-num">Shift</th><th class="cust-num">Jobs</th>${costs ? `<th class="cust-num">Labor</th>` : ""}</tr></thead>
          <tbody>${[...byUser.entries()].map(([uid, rows]) => rows.slice().sort((a, b) => String(a.day).localeCompare(String(b.day))).map((r, i) => `<tr>
              <td class="stack-title">${i ? "" : `<strong>${escapeHtml(nameOf(uid, r.userName || r.name))}</strong>`}</td>
              <td>${escapeHtml(adminDate_(r.day, { weekday: "short", month: "short", day: "numeric" }))}</td>
              <td class="cust-num">${fmtMin(r.shiftMinutes)}</td><td class="cust-num">${fmtMin(r.jobMinutes)}</td>
              ${costs ? `<td class="cust-num">${r.laborCents != null ? money(r.laborCents) : "—"}</td>` : ""}</tr>`).join("")
              + `<tr class="ts-sum"><td></td><td>Total</td><td class="cust-num">${fmtMin(rows.reduce((t, r) => t + (Number(r.shiftMinutes) || 0), 0))}</td>
                <td class="cust-num">${fmtMin(rows.reduce((t, r) => t + (Number(r.jobMinutes) || 0), 0))}</td>
                ${costs ? `<td class="cust-num">${money(rows.reduce((t, r) => t + (Number(r.laborCents) || 0), 0))}</td>` : ""}</tr>`).join("")}</tbody></table></div>`;
      }

      if (!entries.length) { $("#tsEntries").innerHTML = `<div class="cust-note">No entries in these dates.</div>`; return; }
      $("#tsEntries").innerHTML = `<div class="admin-table-wrap"><table class="stack-mobile cust-table ts-entries">
        <thead><tr><th>Person</th><th>Kind</th><th>Started</th><th>Ended</th><th class="cust-num">Time</th><th>Job</th>${costs ? `<th class="cust-num">Rate</th>` : ""}<th>Note</th>${canEdit ? "<th></th>" : ""}</tr></thead>
        <tbody>${entries.map((e, i) => { const m = minutesOf(e); return `<tr class="${e.voidedAt ? "cust-row-archived" : ""}">
          <td class="stack-title">${escapeHtml(nameOf(e.userId, e.userName || e.name))}</td>
          <td>${escapeHtml(KIND[e.kind] || e.kind || "")}${e.voidedAt ? ` <span class="cust-tag">Void</span>` : ""}${e.check && !e.voidedAt ? ` <span class="cust-tag ts-check" title="${escapeHtml(e.check)}">Check</span>${String(e.note || "").includes(e.check) ? "" : `<div class="cap-sub">${escapeHtml(e.check)}</div>`}` : ""}</td>
          <td>${escapeHtml(when(e.startedAt))}</td>
          <td>${e.endedAt ? escapeHtml(when(e.endedAt)) : e.voidedAt ? "—" : `<span class="cust-tag ts-running">Running</span>`}</td>
          <td class="cust-num">${m == null ? "—" : fmtMin(m)}</td>
          <td>${e.orderId ? `<span class="mono">${escapeHtml(e.orderId)}${e.itemId ? " / " + escapeHtml(String(e.itemId)) : ""}</span>` : "—"}</td>
          ${costs ? `<td class="cust-num">${e.rateCents != null ? money(e.rateCents) + "/h" : "—"}</td>` : ""}
          <td>${escapeHtml(e.note || "")}${e.editedBy ? `<div class="cap-sub">Changed by ${escapeHtml(e.editedBy)}</div>` : ""}</td>
          ${canEdit ? `<td class="ts-actions">${e.voidedAt ? "" : `<button type="button" class="admin-btn admin-btn-sm admin-btn-secondary" data-ts-edit="${i}" data-need="${FN}:edit">Edit</button>
            <button type="button" class="admin-btn admin-btn-sm admin-btn-danger" data-ts-void="${i}" data-need="${FN}:edit">Void</button>`}</td>` : ""}
        </tr>`; }).join("")}</tbody></table></div>`;
    }

    async function load() {
      const mine = ++asked;   // a slower, older answer must not replace a newer one
      const ask = { from: view.from, to: view.to };
      if (view.userId) ask.userId = Number(view.userId);
      $("#tsCsv").disabled = true;
      try {
        const [s, l] = await Promise.all([adminApi_({ action: "getTimesheet", ...ask }), adminApi_({ action: "listTimeEntries", ...ask })]);
        if (mine !== asked || !stillOn(root)) return;
        const so = s && typeof s === "object" ? (s.timesheet && typeof s.timesheet === "object" ? s.timesheet : s) : {};
        sheet = Array.isArray(so.rows) ? so.rows : Array.isArray(so.days) ? so.days : Array.isArray(so) ? so : [];
        entries = Array.isArray(l && l.entries) ? l.entries : Array.isArray(l) ? l : [];
        // The Person list: the people the server named, else everyone seen in an answer for everyone.
        // The Person list keeps everyone it knows and adds anyone new in an answer (timesheet.people, the entries).
        const seen = (Array.isArray(so.people) ? so.people : []).concat(sheet, entries);
        for (const r of seen) {
          const id = r.userId != null ? r.userId : r.id;
          if (id == null || people.some(x => String(x.id) === String(id))) continue;
          people.push({ id, name: r.userName || r.name || r.userEmail || "" });
        }
        drawPeople();
        draw();
      } catch (e) {
        if (mine !== asked || !stillOn(root)) return;
        sheet = []; entries = [];
        $("#tsTotals").innerHTML = "";
        $("#tsSheet").innerHTML = `<div class="cust-err" role="alert">${escapeHtml(e.message || "Couldn't load the timesheet.")}</div>`;
        $("#tsEntries").innerHTML = "";
      }
    }

    function editEntry(e) {
      const { ov, close } = inventoryModal_(`${escapeHtml(KIND[e.kind] || "Entry")} — ${escapeHtml(nameOf(e.userId, e.userName || e.name))}`, `
        <div class="sup-row">
          <label class="cust-field"><span>Started</span><input type="datetime-local" id="tsEStart" value="${escapeHtml(e.startedAt ? localDateTime_(e.startedAt) : "")}"></label>
          <label class="cust-field"><span>Ended${e.endedAt ? "" : " (blank: still running)"}</span><input type="datetime-local" id="tsEEnd" value="${escapeHtml(e.endedAt ? localDateTime_(e.endedAt) : "")}"></label>
        </div>
        <div class="cust-note">At most ${e.kind === "shift" ? "16" : "24"} hours. Times are on the business's clock.</div>
        <label class="cust-field cap-mt"><span>Note</span><input id="tsENote" maxlength="300" value="${escapeHtml(e.note || "")}" placeholder="e.g. Forgot to clock out"></label>
        <div class="cust-err" id="tsEErr" role="alert"></div>
        <div class="admin-actions"><button type="button" class="admin-btn" id="tsESave">Save</button>
          <button type="button" class="admin-btn admin-btn-secondary" id="tsECancel">Cancel</button></div>`, 520, { guard: true });
      const q = (x) => ov.querySelector(x);
      q("#tsECancel").addEventListener("click", close);
      q("#tsESave").addEventListener("click", async () => {
        const err = q("#tsEErr"); err.textContent = "";
        const start = localDateTimeToDate_(q("#tsEStart").value), endText = q("#tsEEnd").value, end = endText ? localDateTimeToDate_(endText) : null;
        if (isNaN(start)) { err.textContent = "Give the start date and time."; return; }
        if (end && isNaN(end)) { err.textContent = "The end is a date and time, or blank."; return; }
        if (end && end < start) { err.textContent = "The end can't be before the start."; return; }
        const maxH = e.kind === "shift" ? 16 : 24;
        if (end && (end - start) > maxH * 3600000) { err.textContent = `A ${e.kind === "shift" ? "shift" : "job entry"} is at most ${maxH} hours.`; return; }
        const btn = q("#tsESave"); btn.disabled = true;
        try {
          await adminApi_({ action: "saveTimeEntry", entry: { id: e.id, startedAt: start.toISOString(), endedAt: end ? end.toISOString() : null, note: q("#tsENote").value.trim() } });
          close(); showToast("Entry saved.");
          if (stillOn(root)) load();
        } catch (x) { err.textContent = x.message || "Couldn't save."; btn.disabled = false; }
      });
    }
    async function voidEntry(e, btn) {
      if (!(await askConfirm_(`Void this ${e.kind === "shift" ? "shift" : "job entry"}?\n\nIts time no longer counts${e.kind === "job" ? " toward the job's labor" : ""}. It stays on this page, marked void.`, { confirmLabel: "Void", danger: true }))) return;
      btn.disabled = true;
      try { await adminApi_({ action: "voidTimeEntry", id: e.id }); showToast("Voided."); if (stillOn(root)) load(); }
      catch (x) { showToast("Couldn't void it: " + (x.message || "unknown error"), true); if (btn.isConnected) btn.disabled = false; }
    }

    function exportCsv() {
      const name = (uid, given) => nameOf(uid, given);
      const hours = (m) => Number(((Number(m) || 0) / 60).toFixed(2));
      const dollars = (c) => Number(((Number(c) || 0) / 100).toFixed(2));
      const base = `timesheet-${view.from}-to-${view.to}`;
      if (sheet.length) downloadCsv_(base + ".csv", sheet.map(r => Object.assign({ person: name(r.userId, r.userName || r.name), day: r.day, shiftHours: hours(r.shiftMinutes), jobHours: hours(r.jobMinutes) },
        costs ? { labor: dollars(r.laborCents) } : {})),
        [["person", "Person"], ["day", "Day"], ["shiftHours", "Shift hours"], ["jobHours", "Job hours"]].concat(costs ? [["labor", "Labor"]] : []));
      if (entries.length) downloadCsv_(base + "-entries.csv", entries.map(e => Object.assign({ person: name(e.userId, e.userName || e.name), kind: KIND[e.kind] || e.kind,
        started: e.startedAt ? localDateTime_(e.startedAt).replace("T", " ") : "", ended: e.endedAt ? localDateTime_(e.endedAt).replace("T", " ") : "",
        minutes: minutesOf(e) == null ? "" : minutesOf(e), orderId: e.orderId || "", itemId: e.itemId || "", note: e.note || "", void: e.voidedAt ? "yes" : "" },
        costs ? { rate: e.rateCents != null ? dollars(e.rateCents) : "" } : {})),
        [["person", "Person"], ["kind", "Kind"], ["started", "Started"], ["ended", "Ended"], ["minutes", "Minutes"], ["orderId", "Order #"], ["itemId", "Line"], ["note", "Note"], ["void", "Void"]]
          .concat(costs ? [["rate", "Hourly rate"]] : []));
    }

    root.addEventListener("submit", (e) => { e.preventDefault(); load(); });
    root.addEventListener("change", (e) => {
      const id = e.target.id;
      if (id === "tsFrom" || id === "tsTo") {
        const v = e.target.value;
        if (!isDay(v)) return;
        if (id === "tsFrom") view.from = v; else view.to = v;
        if (view.to < view.from) { if (id === "tsFrom") { view.to = v; $("#tsTo").value = v; } else { view.from = v; $("#tsFrom").value = v; } }
        load();
      } else if (id === "tsUser") { view.userId = e.target.value; load(); }
    });
    root.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn || !root.contains(btn)) return;
      if (btn.id === "tsThisWeek" || btn.id === "tsLastWeek") {
        view.from = addDays_(mondayOf(localToday_()), btn.id === "tsLastWeek" ? -7 : 0); view.to = addDays_(view.from, 6);
        $("#tsFrom").value = view.from; $("#tsTo").value = view.to; load();
        return;
      }
      if (btn.id === "tsCsv") { exportCsv(); return; }
      if (btn.dataset.tsEdit != null) { const x = entries[Number(btn.dataset.tsEdit)]; if (x) editEntry(x); return; }
      if (btn.dataset.tsVoid != null) { const x = entries[Number(btn.dataset.tsVoid)]; if (x) voidEntry(x, btn); return; }
    });

    // The Person list starts from the users this role may list (a manager usually may), else from the answers.
    try {
      const res = await fetch("/api/admin-users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "list", key: adminKey }) });
      const d = await res.json();
      if (res.ok && d && Array.isArray(d.users)) people = d.users.map(u => ({ id: u.id, name: u.name || u.email }));
    } catch (e) { /* the answers fill it */ }
    if (!stillOn(root)) return;
    drawPeople();
    await load();
  }

  window.renderTimesheets = function renderTimesheets(app) { return renderPage(app); };
})();
