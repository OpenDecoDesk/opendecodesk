// Inventory → Supplies (phase 9, migrations/0122). admin.js loads this file on demand, the first time #supplies is opened
// (ensureSuppliesPage_). Backing, bobbins, needles, thread, ink, film, powder and anything else the shop uses up, counted
// as stock with a reorder level: received at a cost (the average cost per unit follows, db.js receiveSupply), counted
// (the difference is recorded), adjusted with a reason, and taken out when a piece is made by the rules in "How supplies
// are used" (db.js supplyUseFor_ inside makeItemPieces_ — making a piece is never blocked by stock running out; it may go
// below zero). Every change is a movement in the supply's history, and a movement can be voided (its quantity put back).
// Costs (average cost, a receipt's cost) are shown only to a role with costs.view; the server strips them otherwise.
//
// A classic script like admin.js and admin-receivables.js, so it uses admin.js's own helpers as they are (adminApi_,
// adminSetHash, adminTitle_, adminPageHead_, adminCan_, inventoryModal_, askConfirm_, voidRefusedNotice_, adminMoney_, adminDateTime_,
// decorationLabel_, decorationTypesOn_, _currentAdminHash) and storefront.js's (escapeHtml, showToast). It adds one
// global, renderSupplies(app).
//
// No data-admin-action here: the names those run are a fixed list at the top of admin.js. The page puts its listeners on
// its own root element, which goes away with the page; each window puts its own on itself.
(function () {
  "use strict";

  const FN = "supplies.stock";
  const KINDS = [["backing", "Backing"], ["bobbin", "Bobbins"], ["needle", "Needles"], ["thread", "Thread"], ["ink", "Ink"], ["film", "Film"], ["powder", "Powder"], ["other", "Other"]];
  const MOVE = { purchase: "Received", consume: "Used", adjust: "Adjusted", count: "Counted" };
  const HISTORY_PAGE = 50;
  const view = { inactive: false };

  const stillOn = (root) => _currentAdminHash === "supplies" && !!root && root.isConnected;
  const kindLabel = (k) => (KINDS.find(x => x[0] === k) || [k, k || "Other"])[1];
  const typeLabel = (k) => (typeof decorationLabel_ === "function" && decorationLabel_(k)) || k || "";
  // Quantities may be fractions (yards, ounces): up to 3 decimals, no trailing zeros.
  const qty = (v) => { const n = Number(v) || 0; return String(Math.round(n * 1000) / 1000).replace(/^-/, "−"); };
  const money = (c) => adminMoney_((Number(c) || 0) / 100);
  // Dollars typed → whole cents, without a float multiply: 0 or more, at most two decimals. NaN for anything else.
  const toCents = (v) => { const m = /^\$?(\d+)(?:\.(\d{1,2}))?$/.exec(String(v == null ? "" : v).trim()); return m ? Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0") || 0) : NaN; };
  const toQty = (v) => { const t = String(v == null ? "" : v).trim(); return /^-?\d+(\.\d{1,3})?$/.test(t) ? Number(t) : NaN; };
  const isLow = (s) => s.low === true || (s.reorderLevel != null && s.reorderLevel !== "" && Number(s.quantity) <= Number(s.reorderLevel));

  async function renderPage(app) {
    adminSetHash("supplies");
    document.title = adminTitle_("Supplies");
    const canEdit = adminCan_(FN, "edit");
    const costs = adminCan_("costs.view", "read");
    app.innerHTML = `
      ${adminPageHead_("Supplies")}
      <div class="admin-panel cust-page sup-page" id="supPage" style="--org-accent:var(--accent);">
        <div class="cust-bar">
          ${canEdit ? `<button type="button" class="admin-btn" id="supNew" data-need="${FN}:edit">+ New supply</button>` : ""}
          <label class="checkbox-row"><input type="checkbox" id="supInactive"${view.inactive ? " checked" : ""}> Show ones no longer used</label>
        </div>
        <div class="gc-totals" id="supTotals" aria-live="polite"></div>
        <div id="supBody"><div class="cust-note">Loading…</div></div>
        <h3 class="cust-h">How supplies are used</h3>
        <div class="cust-note">What one piece uses when it is made. A rule for a product wins over a rule for its decoration type for the same supply; “Any” type counts for every piece.
          For embroidery, “per 1,000 stitches” adds use by the design's stitch count (thread, bobbins). Making a piece is never held up by stock: it can go below zero until supplies are received or counted.</div>
        <div id="supUsage"><div class="cust-note">Loading…</div></div>
      </div>`;
    const root = document.getElementById("supPage");
    const $ = (sel) => root.querySelector(sel);
    // usageLoaded: the rules have been read. Until then (or when they couldn't be) the supplies' answer doesn't draw the
    // rules panel: "No rules yet" over rules that exist, saved, would replace them all.
    let supplies = [], usage = [], products = null, asked = 0, askedUsage = 0, usageDirty = false, usageLoaded = false;

    function draw() {
      const list = supplies.filter(s => view.inactive || (s.active !== 0 && s.active !== false));
      const low = list.filter(s => (s.active !== 0 && s.active !== false) && isLow(s));
      const cell = (label, v, note, warn) => `<div class="gc-total${warn ? " ar-total-warn" : ""}"><div class="gc-total-n">${v}</div><div class="gc-total-l">${escapeHtml(label)}</div>${note ? `<div class="gc-total-note">${escapeHtml(note)}</div>` : ""}</div>`;
      const value = list.filter(s => s.active !== 0 && s.active !== false).reduce((t, s) => t + Math.max(0, Number(s.quantity) || 0) * (Number(s.avgCostCents) || 0), 0);
      $("#supTotals").innerHTML = cell("Supplies", String(list.length), "") + cell("Running low", String(low.length), low.length ? low.slice(0, 3).map(s => s.name).join(", ") + (low.length > 3 ? "…" : "") : "None at or below its reorder level", low.length > 0)
        + (costs ? cell("Stock value", money(Math.round(value)), "At average cost") : "");
      if (!list.length) {
        $("#supBody").innerHTML = `<div class="cust-note sup-empty">No supplies yet. ${canEdit ? "Add the backing, bobbins, needles, thread or ink you want to keep count of with <strong>New supply</strong>." : ""}</div>`;
        return;
      }
      $("#supBody").innerHTML = `<div class="admin-table-wrap"><table class="stack-mobile cust-table sup-table">
        <thead><tr><th>Supply</th><th>Kind</th><th class="cust-num">In stock</th><th class="cust-num">Reorder at</th>${costs ? `<th class="cust-num">Avg cost</th>` : ""}<th></th></tr></thead>
        <tbody>${list.map(s => { const i = supplies.indexOf(s); const off = s.active === 0 || s.active === false; return `<tr class="${off ? "cust-row-archived" : ""}">
          <td class="stack-title"><strong>${escapeHtml(s.name || "")}</strong>${!off && isLow(s) ? ` <span class="cust-tag cust-tag-warn">Low</span>` : ""}${off ? ` <span class="cust-tag">Not used</span>` : ""}${s.note ? `<div class="cap-sub">${escapeHtml(s.note)}</div>` : ""}</td>
          <td>${escapeHtml(kindLabel(s.kind))}</td>
          <td class="cust-num${Number(s.quantity) < 0 ? " sr-negn" : ""}">${escapeHtml(qty(s.quantity))} ${escapeHtml(s.unit || "each")}</td>
          <td class="cust-num">${s.reorderLevel == null || s.reorderLevel === "" ? "—" : escapeHtml(qty(s.reorderLevel))}</td>
          ${costs ? `<td class="cust-num">${s.avgCostCents != null ? money(s.avgCostCents) + `<div class="cap-sub">per ${escapeHtml(s.unit || "each")}</div>` : "—"}</td>` : ""}
          <td class="sup-actions">
            ${canEdit && !off ? `<button type="button" class="admin-btn admin-btn-sm" data-sup="receive" data-i="${i}" data-need="${FN}:edit">Receive</button>
            <button type="button" class="admin-btn admin-btn-sm admin-btn-secondary" data-sup="count" data-i="${i}" data-need="${FN}:edit">Count</button>
            <button type="button" class="admin-btn admin-btn-sm admin-btn-secondary" data-sup="adjust" data-i="${i}" data-need="${FN}:edit">Adjust</button>` : ""}
            <button type="button" class="admin-btn admin-btn-sm admin-btn-secondary" data-sup="history" data-i="${i}" data-perm-keep>History</button>
            ${canEdit ? `<button type="button" class="admin-btn admin-btn-sm admin-btn-secondary" data-sup="edit" data-i="${i}" data-need="${FN}:edit">Edit</button>` : ""}
          </td></tr>`; }).join("")}</tbody></table></div>`;
    }

    // ---- How supplies are used ----------------------------------------------------------------------------------
    function drawUsage() {
      const box = $("#supUsage");
      const active = supplies.filter(s => s.active !== 0 && s.active !== false);
      const types = [...new Set((typeof decorationTypesOn_ === "function" ? decorationTypesOn_() : []).concat(usage.map(u => u.decorationType).filter(Boolean)))];
      const supplyOpts = (sel) => supplies.filter(s => (s.active !== 0 && s.active !== false) || Number(s.id) === Number(sel))
        .map(s => `<option value="${escapeHtml(String(s.id))}"${Number(s.id) === Number(sel) ? " selected" : ""}>${escapeHtml(s.name)} (${escapeHtml(s.unit || "each")})</option>`).join("");
      const typeOpts = (sel) => `<option value="">Any type</option>` + types.map(k => `<option value="${escapeHtml(k)}"${k === sel ? " selected" : ""}>${escapeHtml(typeLabel(k))}</option>`).join("");
      const productCell = (u, i) => Array.isArray(products)
        ? `<select class="supU" data-f="productId" data-i="${i}"${canEdit ? "" : " disabled"}><option value="">Any product</option>${products.map(p => `<option value="${escapeHtml(String(p.id))}"${String(p.id) === String(u.productId || "") ? " selected" : ""}>${escapeHtml(p.name || p.id)}</option>`).join("")}${u.productId && !products.some(p => String(p.id) === String(u.productId)) ? `<option value="${escapeHtml(String(u.productId))}" selected>${escapeHtml(String(u.productId))}</option>` : ""}</select>`
        : `<input class="supU" data-f="productId" data-i="${i}" value="${escapeHtml(String(u.productId || ""))}" placeholder="Any product" maxlength="64"${canEdit ? "" : " disabled"}>`;
      if (!active.length && !usage.length) { box.innerHTML = `<div class="cust-note">Add a supply first; then say here how much of it a piece uses.</div>`; return; }
      box.innerHTML = `${usage.length ? `<div class="admin-table-wrap"><table class="stack-mobile cust-table sup-usage">
        <thead><tr><th>Supply</th><th>Decoration type</th><th>Product</th><th class="cust-num">Per piece</th><th class="cust-num">Per 1,000 stitches</th>${canEdit ? "<th></th>" : ""}</tr></thead>
        <tbody>${usage.map((u, i) => `<tr>
          <td><select class="supU" data-f="supplyId" data-i="${i}"${canEdit ? "" : " disabled"}>${supplyOpts(u.supplyId)}</select></td>
          <td><select class="supU" data-f="decorationType" data-i="${i}"${canEdit ? "" : " disabled"}>${typeOpts(u.decorationType || "")}</select></td>
          <td>${productCell(u, i)}</td>
          <td class="cust-num"><input class="supU sup-num" data-f="perPiece" data-i="${i}" inputmode="decimal" value="${escapeHtml(qty(u.perPiece))}"${canEdit ? "" : " disabled"}></td>
          <td class="cust-num"><input class="supU sup-num" data-f="per1000Stitches" data-i="${i}" inputmode="decimal" value="${escapeHtml(qty(u.per1000Stitches))}"${canEdit && (!u.decorationType || u.decorationType === "embroidery") ? "" : " disabled"} title="Embroidery only"></td>
          ${canEdit ? `<td><button type="button" class="admin-btn admin-btn-sm admin-btn-danger" data-sup-urm="${i}" data-need="${FN}:edit" aria-label="Remove this rule">Remove</button></td>` : ""}
        </tr>`).join("")}</tbody></table></div>` : `<div class="cust-note">No rules yet: making a piece uses no supplies.</div>`}
        ${canEdit ? `<div class="admin-actions"><button type="button" class="admin-btn admin-btn-secondary" id="supUAdd" data-need="${FN}:edit"${active.length ? "" : " disabled"}>+ Add a rule</button>
          <button type="button" class="admin-btn" id="supUSave" data-need="${FN}:edit"${usageDirty ? "" : " disabled"}>Save rules</button>
          <span class="cust-err" id="supUErr" role="alert"></span></div>` : ""}`;
    }
    function readUsage() {
      for (const el of root.querySelectorAll(".supU")) {
        const u = usage[Number(el.dataset.i)];
        if (u) u[el.dataset.f] = el.value;
      }
    }
    async function saveUsage(btn) {
      readUsage();
      const err = $("#supUErr");
      err.textContent = "";
      const rows = [];
      for (const [i, u] of usage.entries()) {
        const perPiece = u.perPiece === "" ? 0 : toQty(u.perPiece), per1000 = u.per1000Stitches === "" ? 0 : toQty(u.per1000Stitches);
        if (!(perPiece >= 0) || !(per1000 >= 0)) { err.textContent = `Rule ${i + 1}: amounts are numbers of 0 or more (up to 3 decimals).`; return; }
        if (!perPiece && !per1000) { err.textContent = `Rule ${i + 1}: give an amount per piece or per 1,000 stitches (or remove the rule).`; return; }
        if (!u.supplyId) { err.textContent = `Rule ${i + 1}: choose a supply.`; return; }
        rows.push({ supplyId: Number(u.supplyId), decorationType: u.decorationType || "", productId: String(u.productId || "").trim(),
          perPiece, per1000Stitches: (!u.decorationType || u.decorationType === "embroidery") ? per1000 : 0 });
      }
      btn.disabled = true;
      try {
        await adminApi_({ action: "saveSupplyUsage", rows });
        usageDirty = false;
        showToast("Rules saved. Pieces made from now on use them.");
        if (stillOn(root)) loadUsage();
      } catch (e) { err.textContent = e.message || "Couldn't save the rules."; btn.disabled = false; }
    }

    // ---- Windows ------------------------------------------------------------------------------------------------
    function editSupply(s) {
      const isNew = !s;
      const f = s || { name: "", kind: "other", unit: "each", reorderLevel: null, note: "", active: 1 };
      const { ov, close } = inventoryModal_(isNew ? "New supply" : "Edit " + escapeHtml(f.name), `
        <label class="cust-field"><span>Name</span><input id="supFName" maxlength="120" value="${escapeHtml(f.name || "")}" placeholder="e.g. Cut-away backing 3 oz"></label>
        <div class="sup-row">
          <label class="cust-field"><span>Kind</span><select id="supFKind">${KINDS.map(([k, l]) => `<option value="${k}"${f.kind === k ? " selected" : ""}>${escapeHtml(l)}</option>`).join("")}</select></label>
          <label class="cust-field"><span>Unit</span><input id="supFUnit" maxlength="20" value="${escapeHtml(f.unit || "each")}" list="supUnits"><datalist id="supUnits">${["each", "yard", "sheet", "oz", "cone", "roll", "box", "lb"].map(u => `<option value="${u}">`).join("")}</datalist></label>
          <label class="cust-field"><span>Reorder at (optional)</span><input id="supFReorder" inputmode="decimal" value="${f.reorderLevel == null ? "" : escapeHtml(qty(f.reorderLevel))}"></label>
        </div>
        ${isNew ? `<div class="cust-note">Start it at zero, then <strong>Receive</strong> or <strong>Count</strong> what you have.</div>` : ""}
        <label class="cust-field"><span>Note (optional)</span><input id="supFNote" maxlength="300" value="${escapeHtml(f.note || "")}"></label>
        ${isNew ? "" : `<label class="checkbox-row"><input type="checkbox" id="supFActive"${f.active === 0 || f.active === false ? "" : " checked"}> In use (untick to hide it; its history stays)</label>`}
        <div class="cust-err" id="supFErr" role="alert"></div>
        <div class="admin-actions"><button type="button" class="admin-btn" id="supFSave">${isNew ? "Add supply" : "Save"}</button>
          <button type="button" class="admin-btn admin-btn-secondary" id="supFCancel">Cancel</button></div>`, 560, { guard: true });
      const q = (x) => ov.querySelector(x);
      q("#supFCancel").addEventListener("click", close);
      q("#supFSave").addEventListener("click", async () => {
        const err = q("#supFErr"); err.textContent = "";
        const name = q("#supFName").value.trim(), unit = q("#supFUnit").value.trim() || "each", rl = q("#supFReorder").value.trim();
        if (!name) { err.textContent = "Give the supply a name."; return; }
        const reorderLevel = rl === "" ? null : toQty(rl);
        if (rl !== "" && !(reorderLevel >= 0)) { err.textContent = "Reorder at is a number of 0 or more, or blank."; return; }
        const v = { name, kind: q("#supFKind").value, unit, reorderLevel, note: q("#supFNote").value.trim() };
        if (!isNew) { v.id = s.id; v.active = q("#supFActive").checked ? 1 : 0; }
        const btn = q("#supFSave"); btn.disabled = true;
        try { await adminApi_({ action: "saveSupply", supply: v }); close(); showToast(isNew ? `${name} added.` : `${name} saved.`); if (stillOn(root)) load(); }
        catch (e) { err.textContent = e.message || "Couldn't save."; btn.disabled = false; }
      });
      q("#supFName").focus();
    }

    // Receive / Count / Adjust: one small window each, all sending the supply's id.
    function moveWindow(kind, s) {
      const unit = escapeHtml(s.unit || "each");
      const body = {
        receive: `<label class="cust-field"><span>Quantity received (${unit})</span><input id="supMQty" inputmode="decimal"></label>
          ${costs ? `<label class="cust-field cap-mt"><span>Total cost ($)</span><input id="supMCost" inputmode="decimal" placeholder="e.g. 42.50"></label>
          <div class="cust-note">The average cost per ${unit} becomes (what is in stock × its average + this cost) ÷ the new quantity. Left blank, it comes in at the current average.</div>` : `<div class="cust-note">Its cost is added by someone who sees costs.</div>`}`,
        count: `<div class="cust-note">In stock now: <strong><span id="supMNow">${escapeHtml(qty(s.quantity))}</span> ${unit}</strong>. Type what you counted; the difference is recorded.</div>
          <label class="cust-field"><span>Counted (${unit})</span><input id="supMQty" inputmode="decimal"></label>`,
        adjust: `<div class="cust-note">In stock now: <strong>${escapeHtml(qty(s.quantity))} ${unit}</strong>. Add with a plain number, take away with a minus (−3).</div>
          <label class="cust-field"><span>Change (${unit})</span><input id="supMQty" inputmode="decimal" placeholder="e.g. -3"></label>`,
      }[kind];
      const title = { receive: "Receive", count: "Count", adjust: "Adjust" }[kind] + " — " + escapeHtml(s.name);
      const { ov, close } = inventoryModal_(title, `${body}
        <label class="cust-field cap-mt"><span>Note${kind === "adjust" ? " (why)" : " (optional)"}</span><input id="supMNote" maxlength="300" placeholder="${kind === "adjust" ? "e.g. Damaged roll" : ""}"></label>
        <div class="cust-err" id="supMErr" role="alert"></div>
        <div class="admin-actions"><button type="button" class="admin-btn" id="supMSave">${{ receive: "Receive", count: "Save count", adjust: "Adjust" }[kind]}</button>
          <button type="button" class="admin-btn admin-btn-secondary" id="supMCancel">Cancel</button></div>`, 460, { guard: true, canClose: () => !busy() });
      const q = (x) => ov.querySelector(x);
      // The stock changed after a count was typed: it has to be typed again (the same number too) before it is saved.
      let again = false;
      q("#supMQty").addEventListener("input", () => { again = false; });
      let saving = false;   // it doesn't close on a save: whether it worked is said here
      const busy = () => { if (saving) q("#supMErr").textContent = "Still saving. Try again when it is done."; return saving; };
      q("#supMCancel").addEventListener("click", () => { if (!busy()) close(); });
      q("#supMSave").addEventListener("click", async () => {
        const err = q("#supMErr"); err.textContent = "";
        const n = toQty(q("#supMQty").value), note = q("#supMNote").value.trim();
        const ask = { supplyId: s.id, note };
        if (kind === "receive") {
          if (!(n > 0)) { err.textContent = "The quantity received is more than 0."; return; }
          ask.action = "receiveSupply"; ask.qty = n;
          // A blank total cost sends none (the server receives it at the current average, as for a role without costs); a typed 0 is free.
          if (costs) { const c = q("#supMCost").value.trim(); if (c !== "") { const cents = toCents(c); if (!(cents >= 0)) { err.textContent = "The total cost is dollars and cents, like 42.50."; return; } ask.totalCostCents = cents; } }
        } else if (kind === "count") {
          if (!(n >= 0)) { err.textContent = "What you counted is 0 or more."; return; }
          if (again) { err.textContent = `The stock changed after you typed ${qty(n)}: there are ${qty(s.quantity)} now. Count again and type the number, then choose Save count.`; q("#supMQty").focus(); return; }
          ask.action = "countSupply"; ask.counted = n; ask.onHand = s.quantity;
        } else {
          if (!Number.isFinite(n) || !n) { err.textContent = "Type the change, like 5 or -3."; return; }
          if (!note) { err.textContent = "Say why in the note."; return; }
          ask.action = "adjustSupply"; ask.qty = n;
        }
        const btn = q("#supMSave"), typed = q("#supMQty").value; btn.disabled = true;
        // While it is saved: a count can be typed again (the newest one stays, below); what adds to the stock can't.
        const lock = [q("#supMNote"), q("#supMCost"), kind === "count" ? null : q("#supMQty")].filter(Boolean);
        lock.forEach(x => { x.readOnly = true; }); saving = true;
        // The answer's stock goes on the row at once: a second count, before the list is back, is typed against it.
        try {
          const d = kind === "count" ? await adminApi_(ask)
            : await recordOnce_({ receive: "Receive", adjust: "Adjust" }[kind], [ask.action, s.id, ask.qty], ask);
          if (d && d.supply) Object.assign(s, d.supply);
          const v = q("#supMQty").value;
          if (kind === "count" && v !== typed && toQty(v) !== n) {
            q("#supMNow").textContent = qty(s.quantity);
            again = Number(s.quantity) !== n && v.trim() !== "";
            err.textContent = `${qty(n)} was saved.${Number(s.quantity) !== n ? ` The stock changed again since: there are ${qty(s.quantity)} now.` : ""}${again ? ` Count again: the ${v.trim()} typed before that can't be saved.` : v.trim() ? ` The ${v.trim()} typed after that isn't saved yet: choose Save count to save it.` : ""}`;
            btn.disabled = false; if (stillOn(root)) load();
            return;
          }
          close(); showToast(d && d.already ? d.said : { receive: "Received.", count: "Count saved.", adjust: "Adjusted." }[kind], !!(d && d.already)); if (stillOn(root)) load(); }
        catch (e) {
          err.textContent = e.message || "Couldn't save."; btn.disabled = false;
          if (kind !== "count" && maybeSaved_(e) && stillOn(root)) load();   // it may have been recorded: the list behind shows it
          // Counted against a number that isn't the stock any more: the list behind takes the new one.
          if (kind === "count" && /changed while you were counting/.test(err.textContent)) { err.textContent += " Close this window and choose Count once more."; if (stillOn(root)) load(); }
        }
        finally { saving = false; lock.forEach(x => { x.readOnly = false; }); }
      });
      q("#supMQty").focus();
    }

    function historyWindow(s) {
      let rows = [], next = null, mine = 0;
      const { ov } = inventoryModal_("History — " + escapeHtml(s.name), `<div id="supHBody"><div class="cust-note">Loading…</div></div>`, 720);
      const q = (x) => ov.querySelector(x);
      const draw = () => {
        if (!rows.length) { q("#supHBody").innerHTML = `<div class="cust-note">Nothing has moved yet.</div>`; return; }
        q("#supHBody").innerHTML = `<div class="admin-table-wrap"><table class="stack-mobile cust-table sup-hist">
          <thead><tr><th>When</th><th>What</th><th class="cust-num">Qty</th>${costs ? `<th class="cust-num">Unit cost</th>` : ""}<th>Order</th><th>Note</th><th>By</th>${canEdit ? "<th></th>" : ""}</tr></thead>
          <tbody>${rows.map((m, i) => `<tr class="${m.voidedAt ? "cust-row-archived" : ""}">
            <td>${escapeHtml(adminDateTime_(m.at, { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }))}</td>
            <td>${escapeHtml(MOVE[m.kind] || m.kind || "")}${m.voidedAt ? ` <span class="cust-tag">${m.finishedMovementId ? "Given back" : "Void"}</span>` : ""}</td>
            <td class="cust-num${Number(m.qty) < 0 ? " sr-negn" : ""}">${Number(m.qty) > 0 ? "+" : ""}${escapeHtml(qty(m.qty))}</td>
            ${costs ? `<td class="cust-num">${m.unitCostCents ? money(m.unitCostCents) : "—"}</td>` : ""}
            <td>${m.orderId ? `<span class="mono">${escapeHtml(m.orderId)}</span>` : m.finishedMovementId ? "Made for stock" : "—"}</td>
            <td>${escapeHtml(m.note || "")}</td>
            <td>${escapeHtml(m.by || "")}</td>
            ${canEdit ? `<td>${m.voidedAt ? "" : `<button type="button" class="admin-btn admin-btn-sm admin-btn-danger" data-sup-void="${i}" data-need="${FN}:edit">Void</button>`}</td>` : ""}
          </tr>`).join("")}</tbody></table></div>
          ${next != null ? `<div class="admin-actions"><button type="button" class="admin-btn admin-btn-secondary" id="supHMore">Older</button></div>` : ""}`;
      };
      const fetchPage = async (before) => {
        const ask = ++mine;
        try {
          const d = await adminApi_({ action: "listSupplyMovements", supplyId: s.id, limit: HISTORY_PAGE, ...(before ? { before } : {}) });
          if (ask !== mine || !ov.isConnected) return;
          const got = Array.isArray(d && d.movements) ? d.movements : Array.isArray(d) ? d : [];
          rows = before ? rows.concat(got) : got;
          // The server's cursor for the next (older) page; an older server without one: a full page may have more.
          next = d && d.next !== undefined ? d.next : (got.length >= HISTORY_PAGE && got.length ? got[got.length - 1].id : null);
          draw();
        } catch (e) { if (ask === mine && ov.isConnected) q("#supHBody").innerHTML = `<div class="cust-err" role="alert">${escapeHtml(e.message || "Couldn't load the history.")}</div>`; }
      };
      ov.addEventListener("click", async (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        if (b.id === "supHMore") { if (next != null) fetchPage(next); return; }
        if (b.dataset.supVoid != null) {
          const m = rows[Number(b.dataset.supVoid)];
          if (!m) return;
          if (!(await askConfirm_(`Void this movement?\n\n${MOVE[m.kind] || "It"} ${qty(m.qty)} ${s.unit || "each"} is undone: the quantity goes back as it was. It stays in the history, marked void.`, { confirmLabel: "Void", danger: true }))) return;
          b.disabled = true;
          try {
            await adminApi_({ action: "voidSupplyMovement", id: m.id });
            showToast("Voided."); fetchPage(); if (stillOn(root)) load(); }
          catch (err) { if (err.code === "alreadyUsed") voidRefusedNotice_(err.message); else showToast("Couldn't void it: " + (err.message || "unknown error"), true); if (b.isConnected) b.disabled = false; }
        }
      });
      fetchPage();
    }

    // ---- Loading ------------------------------------------------------------------------------------------------
    async function load() {
      const mine = ++asked;   // a slower, older answer must not replace a newer one
      try {
        const d = await adminApi_({ action: "listSupplies", includeInactive: true });
        if (mine !== asked || !stillOn(root)) return;
        supplies = Array.isArray(d && d.supplies) ? d.supplies : Array.isArray(d) ? d : [];
        draw();
        if (!usageDirty && usageLoaded) drawUsage();
      } catch (e) {
        if (mine !== asked || !stillOn(root)) return;
        $("#supTotals").innerHTML = "";
        $("#supBody").innerHTML = `<div class="cust-err" role="alert">${escapeHtml(e.message || "Couldn't load the supplies.")}</div>`;
      }
    }
    async function loadUsage() {
      const mine = ++askedUsage;
      try {
        const d = await adminApi_({ action: "listSupplyUsage" });
        if (mine !== askedUsage || !stillOn(root)) return;
        const rows = Array.isArray(d && d.usage) ? d.usage : Array.isArray(d && d.rows) ? d.rows : Array.isArray(d) ? d : [];
        usage = rows.map(u => ({ supplyId: u.supplyId, decorationType: u.decorationType || "", productId: u.productId || "", perPiece: Number(u.perPiece) || 0, per1000Stitches: Number(u.per1000Stitches) || 0 }));
        if (d && Array.isArray(d.products)) products = d.products;
        usageDirty = false; usageLoaded = true;
        drawUsage();
      } catch (e) {
        if (mine !== askedUsage || !stillOn(root)) return;
        $("#supUsage").innerHTML = `<div class="cust-err" role="alert">${escapeHtml(e.message || "Couldn't load the rules.")}</div>`;
      }
    }

    root.addEventListener("change", (e) => {
      if (e.target.id === "supInactive") { view.inactive = e.target.checked; draw(); return; }
      if (e.target.classList.contains("supU")) {
        readUsage(); usageDirty = true;
        if (e.target.dataset.f === "decorationType") drawUsage();
        const s = $("#supUSave"); if (s) s.disabled = false;
      }
    });
    root.addEventListener("input", (e) => {
      if (e.target.classList.contains("supU")) { usageDirty = true; const s = $("#supUSave"); if (s) s.disabled = false; }
    });
    root.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn || !root.contains(btn)) return;
      if (btn.id === "supNew") { editSupply(null); return; }
      if (btn.id === "supUAdd") {
        readUsage();
        const first = supplies.find(s => s.active !== 0 && s.active !== false);
        usage.push({ supplyId: first ? first.id : "", decorationType: "", productId: "", perPiece: 1, per1000Stitches: 0 });
        usageDirty = true; drawUsage();
        return;
      }
      if (btn.id === "supUSave") { saveUsage(btn); return; }
      if (btn.dataset.supUrm != null) { readUsage(); usage.splice(Number(btn.dataset.supUrm), 1); usageDirty = true; drawUsage(); return; }
      const s = supplies[Number(btn.dataset.i)];
      if (!s) return;
      const what = btn.dataset.sup;
      if (what === "edit") editSupply(s);
      else if (what === "history") historyWindow(s);
      else if (what === "receive" || what === "count" || what === "adjust") moveWindow(what, s);
    });

    await Promise.all([load(), loadUsage()]);
  }

  window.renderSupplies = function renderSupplies(app) { return renderPage(app); };
})();
