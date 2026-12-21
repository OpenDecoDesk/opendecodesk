// Orders → Board → ⚙ Views: the actions on the board's views (migrations/0124). /api/orders (functions/api/orders.js)
// answers them; they are here so that file needn't hold everything. This is no address of its own: src/worker.js
// lists those. CONTRIBUTING.md, "Moving actions out of orders.js", says how the next area is moved.
//
// `ctx` is what orders.js hands over (actionContext_): the request ({ env, request, host, body }) and its own helpers
// (requireAdmin, ACTION_PERM_, jsonResponse, can_, audit, auditStrict, adminActor, adminUser).
import { listBoardViews, getBoardView, saveBoardView, deleteBoardView, setBoardViewRoles, resetBoardView, listRoles } from "./db.js";
import { cleanBoardView } from "./board.js";
import { BOARD_DEFAULT_VIEWS } from "./boardViews.js";
import { DEFAULT_ROLES } from "./permissions.js";

// The caller's role, and whether it has every view: Admin and boardViews Full see (and assign) them all.
const boardRole_ = ({ request, adminUser }) => { const u = adminUser(request); return u && u.roleInfo ? String(u.roleInfo.key || "") : ""; };
const boardAllViews_ = ({ request, adminUser, can_ }) => {
  const u = adminUser(request);
  return !!(u && u.roleInfo && u.roleInfo.locked === true && u.roleInfo.key === "admin") || can_("orders.boardViews", "full");
};
// The views the caller has (the board's cards, getBoardOrders in orders.js, asks too).
export const boardViewsFor_ = (ctx) => listBoardViews(ctx.env.DB, { defaults: BOARD_DEFAULT_VIEWS, role: boardRole_(ctx), all: boardAllViews_(ctx) });

export async function boardViewAction_(ctx) {
  const { env, request, host, body, requireAdmin, ACTION_PERM_, jsonResponse, audit, auditStrict, adminActor } = ctx;

  // ---- listBoardViews — the board views the caller's role has ----
  // → { views: [{ id, key, name, builtIn, sortOrder, isDefault, definition, updatedAt, updatedBy }], defaultViewId, ready }.
  // Admin and boardViews Full get every view, each with its roles [{ roleKey, isDefault }], and `roles` [{ key, name }]
  // (every role, to assign them). A role given no view gets "All steps". ready: false before migrations/0124 (the
  // built-ins as they ship, which can't be changed yet).
  if (body.action === "listBoardViews") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const full = boardAllViews_(ctx);
    const got = await boardViewsFor_(ctx);
    const views = got.views.map(v => { if (full) return v; const { roles, ...rest } = v; return rest; });
    let roles;
    if (full) {
      let rows = [];
      try { rows = await listRoles(env.DB); } catch (e) { rows = []; }
      const byKey = new Map(Object.values(DEFAULT_ROLES).map(r => [r.key, { key: r.key, name: r.name, rank: r.rank }]));
      for (const r of rows || []) byKey.set(r.key, { key: r.key, name: r.name, rank: r.rank });
      roles = [...byKey.values()].sort((a, b) => b.rank - a.rank || String(a.name).localeCompare(String(b.name))).map(({ key, name }) => ({ key, name }));
    }
    return jsonResponse({ status: "ok", views, defaultViewId: got.defaultViewId, ready: got.ready, ...(full ? { roles } : {}) });
  }

  // ---- saveBoardView — change a view (a built-in's name and columns too) or make a new one ----
  // { viewId?, name, definition } → { view, viewId }. Checked by board.js cleanBoardView (steps and facts that exist,
  // 1–12 columns, …). A new view made by someone who can't assign views is given to their own role, so they can use it.
  if (body.action === "saveBoardView") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const clean = cleanBoardView(body.name, body.definition);
    if (clean.error) return jsonResponse({ status: "error", message: clean.error }, 400);
    let id = null;
    if (body.viewId != null && body.viewId !== "") {
      const v = await getBoardView(env.DB, body.viewId, { defaults: BOARD_DEFAULT_VIEWS });
      if (!v) return jsonResponse({ status: "error", message: "That view isn't there any more." }, 404);
      if (v.id == null) return jsonResponse({ status: "error", message: "Board views can't be saved yet: the database needs its latest update (migrations/0124)." }, 409);
      id = v.id;
    }
    const got = await saveBoardView(env.DB, { id, name: clean.name, definition: clean.definition, by: adminActor(request) });
    if (got.error) return jsonResponse({ status: "error", message: got.error }, got.status || 400);
    let view = got.view;
    if (!got.before && !boardAllViews_(ctx) && boardRole_(ctx)) {
      const r = await setBoardViewRoles(env.DB, view.id, [{ roleKey: boardRole_(ctx), isDefault: false }]);
      if (r.view) view = r.view;
    }
    audit({ orgId: null, orderId: null, action: "board.view_saved", detail: { viewId: view.id, key: view.key, name: view.name, created: !got.before,
      ...(got.before ? { before: { name: got.before.name, definition: got.before.definition } } : {}), definition: view.definition } });
    return jsonResponse({ status: "ok", view, viewId: view.id });
  }

  // ---- deleteBoardView — a view someone made (never a built-in) ----
  if (body.action === "deleteBoardView") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const v = await getBoardView(env.DB, body.viewId, { defaults: BOARD_DEFAULT_VIEWS });
    if (!v || v.id == null) return jsonResponse({ status: "error", message: v ? "Board views can't be changed yet: the database needs its latest update (migrations/0124)." : "That view isn't there any more." }, v ? 409 : 404);
    if (v.builtIn) return jsonResponse({ status: "error", message: "A built-in view can't be deleted. Reset it to put it back as it shipped." }, 409);
    // Audited first, with everything about it, so it can be made again.
    const auditErr = await auditStrict({ orgId: null, orderId: null, action: "board.view_deleted", detail: { viewId: v.id, name: v.name, definition: v.definition, roles: v.roles } });
    if (auditErr) return auditErr;
    const got = await deleteBoardView(env.DB, v.id);
    if (got.error) return jsonResponse({ status: "error", message: got.error }, got.status || 400);
    return jsonResponse({ status: "ok" });
  }

  // ---- setBoardViewRoles — which roles have a view, and whose default it is ----
  // { viewId, roles: [{ roleKey, isDefault }] } (the whole list). One default per role: a role made default here stops
  // being the default of its other view. → { view }.
  if (body.action === "setBoardViewRoles") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const list = body.roles;
    if (!Array.isArray(list) || list.length > 100) return jsonResponse({ status: "error", message: "Send the list of roles." }, 400);
    let known = [];
    try { known = (await listRoles(env.DB)).map(r => r.key); } catch (e) { known = []; }
    known = new Set([...known, ...Object.keys(DEFAULT_ROLES)]);
    const roles = [], seen = new Set();
    for (const r of list) {
      const k = r && typeof r.roleKey === "string" ? r.roleKey : "";
      if (!known.has(k)) return jsonResponse({ status: "error", message: "One of those roles doesn't exist." }, 400);
      if (seen.has(k)) return jsonResponse({ status: "error", message: "A role is listed twice." }, 400);
      seen.add(k);
      roles.push({ roleKey: k, isDefault: r.isDefault === true });
    }
    const v = await getBoardView(env.DB, body.viewId, { defaults: BOARD_DEFAULT_VIEWS });
    if (!v || v.id == null) return jsonResponse({ status: "error", message: v ? "Board views can't be changed yet: the database needs its latest update (migrations/0124)." : "That view isn't there any more." }, v ? 409 : 404);
    const got = await setBoardViewRoles(env.DB, v.id, roles);
    if (got.error) return jsonResponse({ status: "error", message: got.error }, got.status || 400);
    audit({ orgId: null, orderId: null, action: "board.view_roles_set", detail: { viewId: v.id, name: v.name, before: v.roles, after: roles } });
    return jsonResponse({ status: "ok", view: got.view });
  }

  // ---- resetBoardView — a built-in view's name and columns back as it shipped (its roles stay) ----
  if (body.action === "resetBoardView") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const v = await getBoardView(env.DB, body.viewId, { defaults: BOARD_DEFAULT_VIEWS });
    if (!v || v.id == null) return jsonResponse({ status: "error", message: v ? "Board views can't be changed yet: the database needs its latest update (migrations/0124)." : "That view isn't there any more." }, v ? 409 : 404);
    if (!v.builtIn) return jsonResponse({ status: "error", message: "Only a built-in view can be reset." }, 409);
    const auditErr = await auditStrict({ orgId: null, orderId: null, action: "board.view_reset", detail: { viewId: v.id, key: v.key, before: { name: v.name, definition: v.definition } } });
    if (auditErr) return auditErr;
    const got = await resetBoardView(env.DB, v.id, { defaults: BOARD_DEFAULT_VIEWS, by: adminActor(request) });
    if (got.error) return jsonResponse({ status: "error", message: got.error }, got.status || 400);
    return jsonResponse({ status: "ok", view: got.view });
  }
}
