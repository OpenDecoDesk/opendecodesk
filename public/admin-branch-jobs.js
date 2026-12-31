// Deliberately separate from order details, capacity and the editable board.
window.renderBranchJobs = async function renderBranchJobs(app) {
  adminSetHash("branchjobs");
  document.title = adminTitle_("Branch jobs");
  app.innerHTML = adminPageHead_("Branch jobs") +
    '<section id="branchJobs" class="admin-panel panel-wide" aria-live="polite">Loading…</section>';
  const root = app.querySelector("#branchJobs");
  let turn = 0;
  const current = id => root.isConnected && turn === id;
  const fail = e => {
    root.textContent = e.message || "Couldn't read the branch list.";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "admin-btn";
    retry.textContent = "Refresh";
    retry.onclick = () => load();
    root.append(" ",retry);
  };
  async function load(orgId, after) {
    const id = ++turn;
    try {
      const data = await adminApi_({action:"getBranchJobs",orgId,after});
      if (!current(id)) return;
      const chosen = data.branches.find(b=>b.orgId===data.orgId);
      if (!chosen) {
        root.textContent = "No shops assigned. Ask an administrator to add your branch.";
        return;
      }
      const admin = Array.isArray(data.staff);
      root.innerHTML = `
        <label>Branch and shop
          <select id="branchShop">${data.branches.map(b=>`<option value="${escapeHtml(b.orgId)}" ${b===chosen?"selected":""}>${escapeHtml([b.label,b.name].filter(Boolean).join(" · "))}</option>`).join("")}</select>
        </label>
        <button type="button" class="admin-btn" id="branchRefresh">Refresh</button>
        <p class="cust-note">Open jobs for planning only. Check production clearance before starting work. Stock stays shared.</p>
        ${admin?`<details><summary>Assign staff for this shop</summary>
          <p>Use a dedicated role with only Branch jobs read access. Other permissions still apply across shops.</p>
          <form>
            <label>Location <input name="branch" maxlength="80" value="${escapeHtml(chosen.label)}"></label>
            <fieldset><legend>Allowed staff</legend>
              ${data.staff.map(u=>`<label style="display:block"><input type="checkbox" name="members" value="${u.id}" ${chosen.users.includes(u.id)?"checked":""}> ${escapeHtml(u.name)} · ${escapeHtml(u.email)}</label>`).join("")}
            </fieldset>
            <button type="submit" class="admin-btn">Save assignment</button>
          </form></details>`:""}
        ${data.jobs.length?`<table class="stack-mobile" style="width:100%;text-align:left">
          <thead><tr><th>Order</th><th>SKU</th><th>Size</th><th>Quantity</th><th>Made</th><th>Due</th></tr></thead>
          <tbody>${data.jobs.map(j=>`<tr>${[j.orderId,j.productId,j.size,j.qty,j.manufacturedQty,j.dueDate].map(x=>`<td>${escapeHtml(String(x??"—"))}</td>`).join("")}</tr>`).join("")}</tbody>
          </table>`:"<p>No open jobs.</p>"}
        ${data.more?'<button type="button" id="branchMore" class="admin-btn">Next 100</button>':""}`;
      root.querySelector("#branchShop").onchange = e=>load(e.target.value);
      root.querySelector("#branchRefresh").onclick = ()=>load(chosen.orgId);
      if (data.more) root.querySelector("#branchMore").onclick = ()=>load(chosen.orgId,data.jobs.at(-1).id);
      if (admin) root.querySelector("form").onsubmit = async event => {
        event.preventDefault();
        const form = event.currentTarget, input = new FormData(form);
        form.querySelector("button").disabled = true;
        try {
          await adminApi_({action:"saveBranchScope",orgId:chosen.orgId,version:chosen.version,createdAt:chosen.createdAt,
            label:input.get("branch"),users:input.getAll("members").map(Number)});
          if (current(id)) { showToast("Branch assignment saved."); await load(chosen.orgId); }
        } catch(e) { if (current(id)) fail(e); }
      };
    } catch(e) { if (current(id)) fail(e); }
  }
  await load();
};
