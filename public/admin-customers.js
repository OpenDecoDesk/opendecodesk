// The Customers page (admin.js loads this file on demand, the first time #customers is opened:
// ensureCustomersPage_). A customer is a record orders link to (migrations/0108): the list with a search, and one
// customer's details, tax exemption, totals, orders and quotes, with archive and merge.
//
// A classic script like admin.js, so it uses admin.js's own helpers as they are (adminApi_, adminSetHash,
// adminPageHead_, inventoryModal_, confirmModal_, askConfirm_, adminCan_, adminMoney_, adminDate_, openOrderFromDashboard_) and
// storefront.js's (escapeHtml, showToast). It adds one global, renderCustomers(app, id).
//
// No data-admin-action here: the names those run are a fixed list at the top of admin.js. Each screen instead puts
// one listener on its own root element (the way the decoration-locations list does), which goes away with the screen.
(function () {
  "use strict";

  const CUST_FN = "customers.records";
  const PAGE_SIZE = 50;
  const SEARCH_WAIT_MS = 250;      // typing pauses this long before a search is sent
  const MKT_SOURCE = { checkout: "unticked at checkout", unsubscribe: "the unsubscribe link", reply: "asked by reply", admin: "set here" };
  const ORDERS_SHOWN_MAX = 500;    // getCustomer sends at most this many orders
  // What the list was showing, kept while the admin is open so coming back from a customer returns to the same search.
  const listView = { q: "", includeArchived: false, offset: 0, cursors: [], searchField: null };

  // What to call a customer on screen: a record may have only a company, or only an email.
  function custLabel(c) { return (c && (c.name || c.company || c.email)) || "Customer " + (c && c.id != null ? c.id : ""); }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : (many || one + "s")); }
  const looksLikeEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  // Quotes (public/admin-quotes.js, migrations/0109) on a customer's page: shown only where admin.js can open the
  // Quotes page, the feature is on and the role may see quotes.
  const QUOTES_FN = "quotes.estimates";
  const QUOTES_SHOWN_MAX = 50;
  const QUOTE_STATUS = { draft: "Draft", sent: "Sent", changes: "Changes asked", accepted: "Accepted", converted: "Converted", cancelled: "Cancelled" };
  const quotesOn_ = () => typeof ensureQuotesPage_ === "function" && adminFeatureOn_("quotes") && adminCan_(QUOTES_FN, "read");
  // A screen that finished loading after the admin moved on must not draw over the page they went to.
  const stillOn = (hash, root) => _currentAdminHash === hash && (!root || root.isConnected);

  // ---- The list: #customers ---------------------------------------------------------------------------------
  async function renderList(app) {
    const hash = "customers";
    adminSetHash(hash);
    document.title = adminTitle_("Customers");
    app.innerHTML = `
      ${adminPageHead_("Customers")}
      <div class="admin-panel cust-page" id="custPage" style="--org-accent:var(--accent);">
        <div class="cust-bar">
          <label class="cust-field cust-search"><span>Search</span>
            <input type="search" id="custQ" autocomplete="off" maxlength="200" placeholder="Name, company, email or phone" value="${escapeHtml(listView.q)}"></label>
          <label class="cust-field">Match
            <select id="custMatch">
              <option value="">Contains anywhere (slower)</option>
              <option value="name">Display name starts with</option>
              <option value="company">Company starts with</option>
              <option value="email">Email starts with</option>
              <option value="phone">Phone starts with</option>
            </select>
          </label>
          <label class="cust-check"><input type="checkbox" id="custShowArchived" ${listView.includeArchived ? "checked" : ""}> Show archived</label>
          <button type="button" class="admin-btn" id="custNew" data-need="${CUST_FN}:edit">+ New customer</button>
        </div>
        <div class="cust-count" id="custCount" role="status" aria-live="polite"></div>
        <div id="custBody"><div class="cust-note">Loading…</div></div>
        <div class="cust-pager" id="custPager"></div>
      </div>`;
    const root = document.getElementById("custPage");
    const body = root.querySelector("#custBody"), count = root.querySelector("#custCount"), pager = root.querySelector("#custPager");
    const match = root.querySelector("#custMatch");
    match.value = listView.searchField || "";
    let asked = 0, timer = null, next = null;

    // The Net 30 terms' default days (Global settings → Net 30 terms), sent with the list: the "Net N" of a customer
    // allowed Net 30 with no days of their own.
    let defaultDays = 30;
    function draw(customers, total) {
      if (!customers.length) {
        count.textContent = "";
        pager.innerHTML = "";
        body.innerHTML = `<div class="cust-note">${listView.q ? "No customer matches that search." : "No customers yet. A customer is added when an order comes in with an email address, or with “+ New customer”."}</div>`;
        return;
      }
      const from = listView.offset + 1, to = listView.offset + customers.length;
      count.textContent = total === null ? `Showing ${from}–${to}` : total > customers.length ? `Showing ${from}–${to} of ${plural(total, "customer")}` : plural(total, "customer");
      body.innerHTML = `<div class="admin-table-wrap"><table class="stack-mobile cust-table">
        <thead><tr><th>Name</th><th>Company</th><th>Email</th><th>Phone</th><th class="cust-num">Orders</th><th>Last order</th></tr></thead>
        <tbody>${customers.map(c => `<tr class="cust-row${c.archived ? " cust-row-archived" : ""}" data-cust-id="${escapeHtml(c.id)}">
          <td class="stack-title"><a class="cust-link" href="#customers/${encodeURIComponent(c.id)}">${escapeHtml(custLabel(c))}</a>${c.taxExempt ? (c.taxExemptExpires && c.taxExemptExpires < localToday_() ? ` <span class="cust-tag cust-tag-warn">Exemption expired</span>` : ` <span class="cust-tag cust-tag-exempt">Exempt</span>`) : ""}${c.allowNet30 ? ` <span class="cust-tag cust-tag-net30">Net ${Number(c.termsDays) > 0 ? Number(c.termsDays) : defaultDays}</span>` : ""}${c.archived ? ` <span class="cust-tag">Archived</span>` : ""}</td>
          <td>${escapeHtml(c.company || "")}</td>
          <td>${escapeHtml(c.email || "")}</td>
          <td>${escapeHtml(c.phone || "")}</td>
          <td class="cust-num">${Number(c.orderCount) || 0}</td>
          <td>${escapeHtml(c.lastOrderAt ? adminDate_(c.lastOrderAt) : "")}</td>
        </tr>`).join("")}</tbody></table></div>`;
      pager.innerHTML = total === null || total > PAGE_SIZE || listView.offset > 0 ? `
        <button type="button" class="admin-btn admin-btn-secondary" data-cust-page="prev" ${listView.offset > 0 ? "" : "disabled"}>‹ Previous</button>
        <button type="button" class="admin-btn admin-btn-secondary" data-cust-page="next" ${total === null || to < total ? "" : "disabled"}>Next ›</button>
        ${total === null ? '<button type="button" class="admin-btn admin-btn-secondary" id="custExact">Count all matches</button>' : ""}` : "";
    }

    // A cursor belongs to exactly one filter and ordering. Do not let a
    // click on the previous page race the new request (or its debounce).
    function lockPager() {
      for (const control of pager.querySelectorAll("button")) control.disabled = true;
    }
    async function load(exact = false) {
      lockPager();
      if (!listView.offset) listView.cursors = [];
      const mine = ++asked;   // a slower, older answer must not replace a newer one
      try {
        const d = await adminApi_({ action: "listCustomers", directory: true, after: listView.offset ? listView.cursors[listView.offset] : null, exact, searchField: match.value, q: listView.q, includeArchived: listView.includeArchived, limit: PAGE_SIZE, offset: listView.offset });
        if (mine !== asked || !stillOn(hash, root)) return;
        const customers = d.customers || [], total = d.total === null ? null : Number(d.total) || 0;
        next = d.next;
        if (listView.searchField === null && !listView.q && !listView.offset) {
          listView.searchField = total === null ? "name" : "";
          match.value = listView.searchField;
        }
        defaultDays = Number.isInteger(Number(d.defaultDays)) && Number(d.defaultDays) >= 1 ? Number(d.defaultDays) : 30;
        // The page being asked for is gone (the last customer on it was archived or merged): back to the first.
        if ((!customers.length || (total !== null && total <= listView.offset)) && listView.offset > 0) { listView.offset = 0; return load(); }
        draw(customers, total);
      } catch (e) {
        if (mine !== asked || !stillOn(hash, root)) return;
        count.textContent = ""; pager.innerHTML = "";
        body.innerHTML = `<div class="cust-err" role="alert">${escapeHtml(e.message)}</div>`;
      }
    }

    root.addEventListener("input", (e) => {
      if (e.target.id !== "custQ") return;
      clearTimeout(timer);
      asked++;
      lockPager();
      timer = setTimeout(() => { listView.q = e.target.value.trim(); listView.offset = 0; load(); }, SEARCH_WAIT_MS);
    });
    root.addEventListener("change", (e) => {
      if (e.target.id === "custMatch") {
        listView.searchField = match.value; listView.offset = 0; load(); return;
      }
      if (e.target.id !== "custShowArchived") return;
      listView.includeArchived = e.target.checked; listView.offset = 0; load();
    });
    root.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (btn && btn.id === "custNew") { showNewCustomer(); return; }
      if (btn && btn.id === "custExact") { load(true); return; }
      if (btn && btn.dataset.custPage) {
        if (btn.dataset.custPage === "next") listView.cursors[listView.offset + PAGE_SIZE] = next;
        listView.offset = Math.max(0, listView.offset + (btn.dataset.custPage === "next" ? PAGE_SIZE : -PAGE_SIZE));
        load();
        return;
      }
      // Anywhere on a row opens the customer; the name is a real link, for the keyboard and "open in a new tab".
      const row = e.target.closest("tr[data-cust-id]");
      if (row && !e.target.closest("a, button, input")) location.hash = "#customers/" + encodeURIComponent(row.dataset.custId);
    });
    await load();
  }

  // "+ New customer": the few fields that say who it is; the rest (address, notes, exemption) is on the customer's page,
  // which opens once it is saved.
  function showNewCustomer() {
    const { ov, close } = inventoryModal_("New customer", `
      <form id="custNewForm" class="cust-form" novalidate>
        <div class="cust-grid">
          <label class="cust-field"><span>Name</span><input type="text" id="custNewName" maxlength="200" autocomplete="off"></label>
          <label class="cust-field"><span>Company</span><input type="text" id="custNewCompany" maxlength="200" autocomplete="off"></label>
          <label class="cust-field"><span>Email</span><input type="email" id="custNewEmail" maxlength="200" autocomplete="off" placeholder="pat@example.com"></label>
          <label class="cust-field"><span>Phone</span><input type="tel" id="custNewPhone" maxlength="50" autocomplete="off"></label>
        </div>
        <div class="cust-err" id="custNewErr" role="alert"></div>
        <div class="cust-dialog-actions">
          <button type="button" class="admin-btn admin-btn-secondary" id="custNewCancel">Cancel</button>
          <button type="submit" class="admin-btn" id="custNewSave">Create customer</button>
        </div>
      </form>`, 480, { guard: true });
    const val = (id) => ov.querySelector("#" + id).value.trim();
    const err = ov.querySelector("#custNewErr"), save = ov.querySelector("#custNewSave");
    // Cancel asks before throwing away what was typed, as ✕ and Escape do.
    ov.querySelector("#custNewCancel").onclick = () => ov.querySelector("[data-modal-close]").click();
    ov.querySelector("#custNewForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = val("custNewName"), company = val("custNewCompany"), email = val("custNewEmail");
      if (!name && !company) { err.textContent = "Enter a name or a company."; ov.querySelector("#custNewName").focus(); return; }
      if (email && !looksLikeEmail(email)) { err.textContent = "That email address doesn't look right."; ov.querySelector("#custNewEmail").focus(); return; }
      save.disabled = true; err.textContent = "";
      try {
        const d = await adminApi_({ action: "saveCustomer", name, company, email, phone: val("custNewPhone"), address: null, notes: "",
          taxExempt: false, taxExemptCertificate: "", taxExemptExpires: "" });
        close();
        showToast("Customer created.");
        location.hash = "#customers/" + encodeURIComponent(d.id);
      } catch (ex) { err.textContent = ex.message; save.disabled = false; }
    });
  }

  // ---- One customer: #customers/<id> -------------------------------------------------------------------------
  function backLink() { return `<a class="backlink" href="#customers">‹ Customers</a>`; }

  // known: { quotes } — what the page already showed of the customer's quotes (null: none shown), when it is drawn again
  // after a change to the customer itself (a save, archive), which leaves its quotes as they were — so only the
  // customer is asked for again.
  async function renderOne(app, id, known) {
    let hash = "customers/" + id;
    adminSetHash(hash);
    document.title = adminTitle_("Customer");
    const crumbs = (label) => ({ crumbs: [{ label: "Customers", hash: "customers" }, { label }], srOnly: true });   // the page shows its own name and ‹ back link
    app.innerHTML = `${adminPageHead_("Customer", crumbs("Customer"))}
      <div class="admin-panel cust-page" id="custPage" style="--org-accent:var(--accent);">${backLink()}<div class="cust-note">Loading…</div></div>`;
    const loading = document.getElementById("custPage");
    let d;
    try { d = await adminApi_({ action: "getCustomer", id }); }
    catch (e) {
      if (!stillOn(hash, loading)) return;
      document.getElementById("custPage").innerHTML = `${backLink()}<div class="cust-err" role="alert">${escapeHtml(e.message)}</div>`;
      return;
    }
    if (!stillOn(hash, loading) || !d || !d.customer) return;
    const showQuotes = quotesOn_();
    let quotes = showQuotes && known ? known.quotes : null;
    const c = d.customer, orders = d.orders || [], totals = d.totals || {};
    // Marketing email (migrations/0117): shown with the Email campaigns feature on and an email to keep it for.
    const mkt = c.email && d.marketing && typeof featureOn_ === "function" && featureOn_("emailCampaigns") ? d.marketing : null;
    // A customer that was merged away answers as the one it was merged into: the address follows.
    if (Number(c.id) !== id) { hash = "customers/" + c.id; adminSetHash(hash); }
    document.title = adminTitle_(custLabel(c));

    const canFull = adminCan_(CUST_FN, "full");
    // A role that isn't shown money gets the customer without it (the server leaves the fields out).
    const showMoney = totals.totalSpent != null || totals.balanceDue != null || orders.some(o => o.total != null);
    // Reorder (migrations/0120): a new Local sale filled from a past order, for the customer of this page. Not on an archived
    // customer (as New sale) and not for a role that can't record a sale; the sale window checks again.
    const canReorder = !c.archived && typeof adminReorderOrder_ === "function" && typeof adminCan_ === "function" && adminCan_("orders.details", "edit");
    const linkOrders = typeof openOrderFromDashboard_ === "function" && (typeof adminCanOpen_ !== "function" || adminCanOpen_("orders"));
    const a = c.address || {};
    const expired = !!(c.taxExempt && c.taxExemptExpires && c.taxExemptExpires < localToday_());
    // Net 30 terms (migrations/0121): shown once the server sends them with the customer (an older one leaves them out,
    // and is then never sent them).
    const termsKnown = c.allowNet30 !== undefined && c.allowNet30 !== null;
    const defaultDays = Number.isInteger(Number(d.defaultDays)) && Number(d.defaultDays) >= 1 ? Number(d.defaultDays) : 30;   // Global settings → Net 30 terms
    const shopName = (orgId) => { const o = (adminOrgs || []).find(x => x.orgId === orgId); return (o && o.name) || orgId || ""; };
    const field = (label, fid, value, attrs) => `<label class="cust-field"><span>${label}</span><input id="${fid}" value="${escapeHtml(value == null ? "" : value)}" ${attrs || 'type="text"'}></label>`;

    const quoteRows = () => quotes.length ? `<div class="admin-table-wrap"><table class="stack-mobile cust-table cust-quotes">
          <thead><tr><th>Quote</th><th>Title</th><th>Shop</th><th>Status</th><th class="cust-num">Total</th><th>Updated</th></tr></thead>
          <tbody>${quotes.map(q => `<tr class="${q.status === "cancelled" ? "cust-row-archived" : ""}">
            <td class="stack-title"><a class="cust-link" href="#quotes/${encodeURIComponent(q.id)}">${escapeHtml(q.number || "Quote " + q.id)}</a></td>
            <td>${escapeHtml(q.title || "")}</td>
            <td>${escapeHtml(shopName(q.orgId))}</td>
            <td><span class="cust-tag qt-st-${escapeHtml(QUOTE_STATUS[q.status] ? q.status : "draft")}">${escapeHtml(q.status === "sent" ? (q.emailAccepted === false ? "Email not sent" : q.emailAccepted ? "Email submitted" : "Link created") : QUOTE_STATUS[q.status] || "Draft")}</span>${q.orderId ? " " + escapeHtml("Order " + q.orderId) : ""}</td>
            <td class="cust-num">${adminMoneyOr_(q.total)}</td>
            <td>${escapeHtml(q.updatedAt ? adminDate_(q.updatedAt) : "")}</td>
          </tr>`).join("")}</tbody></table></div>
          ${quotes.length >= QUOTES_SHOWN_MAX ? `<div class="cust-note">The ${QUOTES_SHOWN_MAX} most recent quotes are listed; the Quotes page has them all.</div>` : ""}`
          : `<div class="cust-note">No quotes yet.</div>`;

    app.innerHTML = `${adminPageHead_(custLabel(c), crumbs(custLabel(c)))}
      <div class="admin-panel cust-page" id="custPage" style="--org-accent:var(--accent);">
        ${backLink()}
        <div class="cust-head">
          <div>
            <h2 class="cust-name">${escapeHtml(custLabel(c))}</h2>
            <div class="cust-sub">${c.name && c.company ? escapeHtml(c.company) + " · " : ""}Customer since ${escapeHtml(adminDate_(c.createdAt))}
              ${c.archived ? ` <span class="cust-tag">Archived</span>` : ""}
              ${c.taxExempt ? ` <span class="cust-tag ${expired ? "cust-tag-warn" : "cust-tag-exempt"}">${expired ? "Exemption expired" : "Tax exempt"}</span>` : ""}
              ${termsKnown && c.allowNet30 ? ` <span class="cust-tag cust-tag-net30">Net ${Number(c.termsDays) > 0 ? Number(c.termsDays) : defaultDays}</span>` : ""}</div>
          </div>
          <div class="cust-actions">
            ${c.archived ? "" : `<button type="button" class="admin-btn" id="custNewSale" data-need="orders.details:edit">New sale for this customer</button>`}
            <button type="button" class="admin-btn admin-btn-secondary" id="custArchive" data-need="${CUST_FN}:edit">${c.archived ? "Restore" : "Archive"}</button>
            <button type="button" class="admin-btn admin-btn-secondary" id="custMerge" data-need="${CUST_FN}:full">Merge into another customer…</button>
          </div>
        </div>

        <div class="cust-totals">
          <div class="cust-total"><b>${Number(totals.orderCount) || 0}</b><span>Orders</span></div>
          ${totals.totalSpent != null ? `<div class="cust-total"><b>${adminMoney_(totals.totalSpent)}</b><span>Spent</span></div>` : ""}
          ${totals.balanceDue != null ? `<div class="cust-total${Number(totals.balanceDue) > 0 ? " cust-total-due" : ""}"><b>${adminMoney_(totals.balanceDue)}</b><span>Balance due</span></div>` : ""}
        </div>

        ${mkt ? `<div class="cust-note cust-mkt" id="custMkt">Shop news and discounts: <b>${mkt.optedOut ? "unsubscribed" : "subscribed"}</b>${mkt.optedOut && MKT_SOURCE[mkt.source] ? " (" + MKT_SOURCE[mkt.source] + (mkt.at ? ", " + escapeHtml(adminDate_(mkt.at)) : "") + ")" : ""}
          <button type="button" class="admin-btn admin-btn-secondary" id="custMktBtn" data-need="${CUST_FN}:edit" style="margin-left:8px;">${mkt.optedOut ? "Subscribe again" : "Stop marketing email"}</button>
          <span class="dc-hint" style="display:block;margin-top:4px;">Use “Stop marketing email” when a customer replies asking to stop. Order emails always go.</span></div>` : ""}

        <form id="custForm" class="cust-form" data-need-form="${CUST_FN}:edit" novalidate>
          <h3 class="cust-h">Details</h3>
          <div class="cust-grid">
            ${field("Name", "custName", c.name, 'type="text" maxlength="200" autocomplete="off"')}
            ${field("Company", "custCompany", c.company, 'type="text" maxlength="200" autocomplete="off"')}
            ${field("Email", "custEmail", c.email, 'type="email" maxlength="200" autocomplete="off"')}
            ${field("Phone", "custPhone", c.phone, 'type="tel" maxlength="50" autocomplete="off"')}
          </div>
          <div class="cust-grid">
            ${field("Address", "custLine1", a.line1, 'type="text" maxlength="300" autocomplete="off"')}
            ${field("Address line 2", "custLine2", a.line2, 'type="text" maxlength="300" autocomplete="off"')}
          </div>
          <div class="cust-grid cust-grid-3">
            ${field("City", "custCity", a.city, 'type="text" maxlength="100" autocomplete="off"')}
            ${field("State", "custState", a.state, 'type="text" maxlength="50" autocomplete="off"')}
            ${field("ZIP", "custZip", a.zip, 'type="text" maxlength="20" autocomplete="off"')}
          </div>
          <label class="cust-field"><span>Notes</span><textarea id="custNotes" rows="3" maxlength="2000">${escapeHtml(c.notes || "")}</textarea></label>

          <fieldset class="cust-exempt" data-need-form="${CUST_FN}:full">
            <legend>Tax exemption</legend>
            <label class="cust-check"><input type="checkbox" id="custExempt" ${c.taxExempt ? "checked" : ""}> Tax exempt: this customer's orders are not charged sales tax</label>
            <div class="cust-grid">
              ${field("Certificate number", "custCert", c.taxExemptCertificate, 'type="text" maxlength="200" autocomplete="off"')}
              ${field("Expires (blank = never)", "custExpires", c.taxExemptExpires, 'type="date"')}
            </div>
            <div class="cust-note">${canFull ? "Applies to orders placed from now on, until the day it expires. Orders already placed keep the tax they were charged."
              : "Only a role with full access to Customers can change a tax exemption."}</div>
          </fieldset>

          ${termsKnown ? `<fieldset class="cust-terms" data-need-form="${CUST_FN}:full">
            <legend>Net 30 terms</legend>
            <label class="cust-check"><input type="checkbox" id="custNet30" ${c.allowNet30 ? "checked" : ""}> Allow Net 30: this customer can choose to pay by invoice at checkout</label>
            <div class="cust-grid">
              ${field("Terms (days)", "custTermsDays", c.termsDays == null ? "" : c.termsDays, 'type="number" min="1" max="365" step="1" placeholder="Default"')}
            </div>
            <div class="cust-note">${canFull ? "Checkout offers Net 30 to this customer's email once it's allowed here and switched on under Global settings → Payment methods. Terms: how many days they have to pay (Net 45 = 45); blank is the default. Their days are used on new Net 30 orders, including ones staff set."
              : "Only a role with full access to Customers can change Net 30 terms."}</div>
          </fieldset>` : ""}

          <div class="cust-err" id="custErr" role="alert"></div>
          <div class="cust-form-actions"><button type="submit" class="admin-btn" id="custSave">Save</button></div>
        </form>

        <h3 class="cust-h">Orders</h3>
        ${orders.length ? `<div class="admin-table-wrap"><table class="stack-mobile cust-table">
          <thead><tr><th>Order</th><th>Shop</th><th>Placed</th>${showMoney ? `<th class="cust-num">Total</th><th class="cust-num">Paid</th><th class="cust-num">Balance</th>` : ""}<th>Status</th></tr></thead>
          <tbody>${orders.map((o, i) => `<tr class="${o.voided ? "cust-row-archived" : ""}">
            <td class="stack-title">${linkOrders
              ? `<a class="cust-link" href="#orders/${encodeURIComponent(o.orgId)}" data-cust-order="${i}">${escapeHtml(o.orderId)}</a>`
              : escapeHtml(o.orderId)}</td>
            <td>${escapeHtml(shopName(o.orgId))}</td>
            <td>${escapeHtml(adminDate_(o.placedAt))}</td>
            ${showMoney ? `<td class="cust-num">${adminMoneyOr_(o.total)}</td><td class="cust-num">${adminMoneyOr_(o.paidAmount)}</td><td class="cust-num">${adminMoneyOr_(o.balanceDue)}</td>` : ""}
            <td>${[o.voided ? `<span class="cust-tag cust-tag-warn">Voided</span>` : "", o.isTest ? `<span class="cust-tag">Test</span>` : "", o.completed ? `<span class="cust-tag">Completed</span>` : "",
              canReorder && !o.voided ? `<button type="button" class="admin-btn admin-btn-secondary admin-btn-sm" data-cust-reorder="${i}" data-need="orders.details:edit" title="Start a new Local sale with this order's items">Reorder</button>` : ""].join(" ")}</td>
          </tr>`).join("")}</tbody></table></div>
          ${orders.length >= ORDERS_SHOWN_MAX ? `<div class="cust-note">The ${ORDERS_SHOWN_MAX} most recent orders are listed. The ${showMoney ? "totals above count" : "number above counts"} every order.</div>` : ""}
          ${orders.some(o => o.voided || o.isTest) ? `<div class="cust-note">Voided and test orders are listed but not counted in the ${showMoney ? "totals" : "number of orders"}.</div>` : ""}`
          : `<div class="cust-note">No orders yet.</div>`}
        ${!showQuotes ? "" : `<div class="cust-h-row"><h3 class="cust-h">Quotes</h3>
          ${c.archived ? "" : `<button type="button" class="admin-btn admin-btn-secondary" id="custNewQuote" data-need="${QUOTES_FN}:edit">New quote for this customer</button>`}</div>
        <div id="custQuotes" aria-live="polite">${quotes ? quoteRows() : "Loading quotes…"}</div>`}
      </div>`;

    const root = document.getElementById("custPage");
    const section = root.querySelector("#custQuotes");
    async function loadQuotes() {
      if (!stillOn(hash, root) || !quotesOn_()) return;
      section.textContent = "Loading quotes…";
      try {
        const result = await adminApi_({ action: "listEstimates", customerId: Number(c.id), limit: QUOTES_SHOWN_MAX, offset: 0 });
        if (!stillOn(hash, root) || !quotesOn_()) return;
        quotes = result.estimates || [];
        section.innerHTML = quoteRows();
      } catch (e) {
        if (!stillOn(hash, root) || !quotesOn_()) return;
        section.innerHTML = '<div role="alert" class="cust-err">Couldn’t load quotes. <button type="button" id="custRetryQuotes">Retry</button></div>';
        section.querySelector("button").addEventListener("click", loadQuotes);
      }
    }
    if (section && !quotes) loadQuotes();
    const reload = () => { if (stillOn(hash, root)) renderOne(app, Number(c.id), { quotes }); };
    const val = (fid) => root.querySelector("#" + fid).value.trim();
    const mktBtn = root.querySelector("#custMktBtn");
    if (mktBtn) mktBtn.addEventListener("click", async () => {
      mktBtn.disabled = true;
      try { await adminApi_({ action: "setMarketingOptOut", email: c.email, optedOut: !mkt.optedOut }); showToast(mkt.optedOut ? "Subscribed again." : "Marketing email stopped for this customer."); reload(); }
      catch (e) { showToast("Couldn't change the marketing email setting: " + e.message, true); mktBtn.disabled = false; }
    });

    root.querySelector("#custForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = root.querySelector("#custErr"), save = root.querySelector("#custSave");
      const name = val("custName"), company = val("custCompany"), email = val("custEmail");
      if (!name && !company) { err.textContent = "Enter a name or a company."; root.querySelector("#custName").focus(); return; }
      if (email && !looksLikeEmail(email)) { err.textContent = "That email address doesn't look right."; root.querySelector("#custEmail").focus(); return; }
      // The parts of the stored address this form has no field for (a recipient name, a country) are kept as they are.
      const typed = { line1: val("custLine1"), line2: val("custLine2"), city: val("custCity"), state: val("custState"), zip: val("custZip") };
      const address = Object.values(typed).some(Boolean) ? Object.assign({}, c.address || {}, typed) : null;
      // A role that can't change the exemption sends back what is stored, so its save is never read as a change to it.
      const exemption = canFull
        ? { taxExempt: root.querySelector("#custExempt").checked, taxExemptCertificate: val("custCert"), taxExemptExpires: val("custExpires") }
        : { taxExempt: !!c.taxExempt, taxExemptCertificate: c.taxExemptCertificate || "", taxExemptExpires: c.taxExemptExpires || "" };
      // Net 30 terms (migrations/0121), the same way: sent when the server showed them, as stored for a role that can't change them.
      let terms = {};
      if (termsKnown) {
        if (canFull) {
          const box = root.querySelector("#custTermsDays"), raw = val("custTermsDays"), days = raw === "" ? null : Number(raw);
          // A number box gives "" for what isn't a number (badInput): refused, not saved as the default.
          if ((box.validity && box.validity.badInput) || (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 365))) { err.textContent = "Terms: a whole number of days from 1 to 365, or blank for the default."; root.querySelector("#custTermsDays").focus(); return; }
          terms = { allowNet30: root.querySelector("#custNet30").checked, termsDays: days };
        } else terms = { allowNet30: !!c.allowNet30, termsDays: c.termsDays == null ? null : Number(c.termsDays) };
      }
      save.disabled = true; err.textContent = "";
      try {
        await adminApi_(Object.assign({ action: "saveCustomer", id: c.id, name, company, email, phone: val("custPhone"), address, notes: val("custNotes") }, exemption, terms));
        showToast("Customer saved.");
        reload();
      } catch (ex) { err.textContent = ex.message; save.disabled = false; }
    });

    root.addEventListener("click", async (e) => {
      const orderLink = e.target.closest("a[data-cust-order]");
      if (orderLink) {
        // Opened the way Home opens an order: its shop's Orders list, widened to the day it was placed, scrolled to
        // the row. A completed or voided order is hidden there until its "Include …" box is ticked, so tick it.
        const o = orders[Number(orderLink.dataset.custOrder)];
        if (!o) return;
        e.preventDefault();
        if (window._orderView) { if (o.completed) window._orderView.includeCompleted = true; if (o.voided) window._orderView.includeCancelled = true; }
        openOrderFromDashboard_(o.orgId, o.orderId, o.placedAt);
        return;
      }
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.dataset.custReorder != null) {
        const o = orders[Number(btn.dataset.custReorder)];
        if (o && typeof adminReorderOrder_ === "function") adminReorderOrder_(o.orgId, o.orderId, c);
        return;
      }
      if (btn.id === "custNewSale") {
        if (typeof adminNewSaleForCustomer_ === "function") adminNewSaleForCustomer_(c);
        return;
      }
      if (btn.id === "custNewQuote") {
        // The Quotes page's own New quote window, with this customer picked; it opens the quote once it is made.
        try { await ensureQuotesPage_(); }
        catch (ex) { showToast(ex.message + ". Check your connection and try again.", true); return; }
        if (stillOn(hash) && typeof renderQuotes === "function" && renderQuotes.newForCustomer) renderQuotes.newForCustomer(c);
        return;
      }
      if (btn.id === "custArchive") {
        // Archiving can be undone (Restore, right here), so — like archiving a blank — it asks nothing.
        try {
          await adminApi_({ action: "setCustomerArchived", id: c.id, archived: !c.archived });
          showToast(c.archived ? "Customer restored." : "Customer archived.");
          reload();
        } catch (ex) { showToast((c.archived ? "Couldn't restore the customer: " : "Couldn't archive the customer: ") + ex.message, true); }
        return;
      }
      if (btn.id === "custMerge") showMerge(c, orders.length);
    });
  }

  // "Merge into another customer…": find the customer to keep, then one question that says what moves — the shared
  // question window (confirmModal_), on top of the search. The merge can't be taken back, so nothing is sent until
  // that question is answered; "Choose another" (or ✕ / Escape on the question) goes back to the search.
  function showMerge(from, orderCount) {
    const { ov, close } = inventoryModal_("Merge into another customer", `
      <div id="custMergePick">
        <div class="cust-note" id="custMergeIntro"></div>
        <label class="cust-field"><span>Search customers</span>
          <input type="search" id="custMergeQ" autocomplete="off" maxlength="200" placeholder="Name, company, email or phone"></label>
        <div class="cust-pick-list" id="custMergeList" role="group" aria-label="Matching customers"></div>
        <div class="cust-count" id="custMergeStatus" role="status" aria-live="polite"></div>
      </div>`, 520);
    const q = ov.querySelector("#custMergeQ"), list = ov.querySelector("#custMergeList"), status = ov.querySelector("#custMergeStatus");
    const fromName = custLabel(from);
    ov.querySelector("#custMergeIntro").textContent = `Find the customer to keep. ${fromName}'s orders move to it, and ${fromName} is archived.`;
    let found = [], asked = 0, timer = null, asking = false;

    async function search() {
      const mine = ++asked, text = q.value.trim();
      if (!text) { found = []; list.innerHTML = ""; status.textContent = ""; return; }
      try {
        const d = await adminApi_({ action: "listCustomers", directory: true, q: text, includeArchived: false, limit: 9, offset: 0 });
        if (mine !== asked || !ov.isConnected) return;
        found = (d.customers || []).filter(c => Number(c.id) !== Number(from.id)).slice(0, 8);
        list.innerHTML = found.map((c, i) => `<button type="button" class="cust-pick" data-cust-pick="${i}">
          <b>${escapeHtml(custLabel(c))}</b>
          <span>${escapeHtml([c.name ? c.company : "", c.name || c.company ? c.email : "", c.phone, plural(Number(c.orderCount) || 0, "order")].filter(Boolean).join(" · "))}</span></button>`).join("");
        status.textContent = found.length ? plural(found.length, "customer") + " found" : "No other customer matches that search.";
      } catch (ex) {
        if (mine !== asked || !ov.isConnected) return;
        found = []; list.innerHTML = ""; status.textContent = ex.message;
      }
    }
    q.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(search, SEARCH_WAIT_MS); });

    list.addEventListener("click", async (e) => {
      const b = e.target.closest("button[data-cust-pick]");
      const into = b ? found[Number(b.dataset.custPick)] : null;
      if (!into || asking) return;
      const intoName = custLabel(into) + (into.email ? " (" + into.email + ")" : "");
      const moving = orderCount >= ORDERS_SHOWN_MAX ? ORDERS_SHOWN_MAX + " or more orders" : plural(orderCount, "order");
      const title = `Merge ${fromName} into ${intoName}?`;
      const text = `${moving} will move to ${custLabel(into)}. ${fromName} is then archived and can't be used again. ` +
        `This can't be undone.\n\nA tax exemption is not carried over: if ${fromName} is exempt, set the exemption on ${custLabel(into)} yourself.`;
      let merged = null;
      asking = true;
      // Focus starts on the safe answer (danger), so Enter never merges by accident. A refusal is said in the
      // question, which stays open to try again.
      const a = await confirmModal_({ title, text, message: title + "\n\n" + text, confirmLabel: "Merge", cancelLabel: "Choose another", danger: true,
        submit: async () => {
          try { merged = await adminApi_({ action: "mergeCustomers", fromId: from.id, intoId: into.id }); return ""; }
          catch (ex) { return ex.message || "Something went wrong."; }
        } });
      asking = false;
      if (!a.ok) { if (ov.isConnected) try { q.focus(); } catch (ex) {} return; }
      close();
      showToast(`Merged. ${plural(Number(merged && merged.moved) || 0, "order")} moved.`);
      location.hash = "#customers/" + encodeURIComponent(into.id);
    });
  }

  // The one name admin.js calls (its route for #customers and #customers/<id>, after ensureCustomersPage_).
  window.renderCustomers = function renderCustomers(app, id) {
    if (id == null || id === "") return renderList(app);
    const n = Number(id);
    // An address that isn't a customer's number names nothing: the list, rather than a request the server refuses.
    if (!Number.isInteger(n) || n <= 0) return renderList(app);
    return renderOne(app, n);
  };
})();
