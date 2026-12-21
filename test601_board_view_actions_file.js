const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const { countD1, startWorker } = require("./testlib/query-count");
const { seedSession } = require("./testlib/platform-db");
const { shopOrigin, ADMIN_ORIGIN } = require("./testlib/hosts.js");

// The actions on the board's views (⚙ Views), answered from functions/_lib/boardViewActions.js instead of orders.js.
// Through the real Worker, with the real sign-in: what each built-in role, someone not signed in and a request from a
// shop's address get — status, words, database queries and audit entries, all as they were in orders.js — and that
// nothing changes for anyone refused. (test466 has the views' own rules.) Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
Math.random = () => 0.5;   // the rate limiter now and then deletes old rows, one query more: never here

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t')");
  await (await import("./functions/_lib/db.js")).publishShop(d1, "club", "test");
  const env = { DB: countD1(d1), SIGNING_SECRET: "a-signing-secret-for-tests-only", PROXY_ADMIN_PASSPHRASE: "a-passphrase-for-tests-only", ROOT_DOMAIN: "example.com" };
  const TOKENS = Object.fromEntries(["admin", "manager", "staff", "production"].map((r, i) => [r, "sess_" + String(i + 1).repeat(48)]));
  for (const [role, token] of Object.entries(TOKENS)) await seedSession(d1, token, new Date(Date.now() + 3600e3).toISOString(), { email: role + "@example.test", name: "Example " + role, role });
  // One request, as a new isolate serves it. who: a role, or "nobody".
  const ask = async (who, body, origin = ADMIN_ORIGIN) => {
    d1._raw.exec("DELETE FROM rate_limits");
    return (await startWorker()).send(env, origin + "/api/orders", { body, headers: TOKENS[who] ? { Cookie: "__Host-odd_admin=" + TOKENS[who] } : {} });
  };
  const definition = { columns: [{ key: "a", label: "Made", steps: ["made"] }] };
  const views = () => JSON.stringify([d1.q("SELECT id, key, name, definition FROM board_views ORDER BY id"), d1.q("SELECT viewId, role, isDefault FROM board_view_roles ORDER BY viewId, role")]);
  const audits = () => d1.q("SELECT action, actor FROM audit_log ORDER BY id").map((a) => a.action + " by " + a.actor);
  const PROD = d1.q("SELECT id FROM board_views WHERE key = 'production'")[0].id;
  const requests = (id) => [
    { action: "saveBoardView", viewId: id, name: "Example two", definition },
    { action: "setBoardViewRoles", viewId: id, roles: [{ roleKey: "production", isDefault: false }] },
    { action: "resetBoardView", viewId: PROD },
    { action: "deleteBoardView", viewId: id },
  ];

  console.log("=== Refused: the same words for each action, and nothing changed ===");
  const start = views(), none = audits().length;
  const REFUSED = [["nobody", 401, "Unauthorized"], ["staff", 403, "Your role can't do this. Ask an admin."], ["production", 403, "Your role can't do this. Ask an admin."]];
  for (const [who, status, message] of REFUSED) {
    const got = [];
    for (const body of requests(PROD)) got.push(await ask(who, body));
    ok(`${who}: save, give to roles, reset and delete each answer ${status} "${message}"`, got.every((r) => r.status === status && r.body.status === "error" && r.body.message === message && r.body.code === (status === 403 ? "forbidden" : undefined)));
  }
  let r = await ask("nobody", { action: "listBoardViews" });
  ok("nobody signed in: no list of views either", r.status === 401 && r.body.message === "Unauthorized" && !r.body.views);
  const bad = [];
  for (const body of [{ action: "saveBoardView", name: "" }, { action: "setBoardViewRoles", roles: "x" }, { action: "resetBoardView", viewId: 9999 }, { action: "deleteBoardView" }]) bad.push((await ask("staff", body)).status);
  ok("a refused role isn't told what was wrong with the request: the permission comes first", same(bad, [403, 403, 403, 403]));
  const shop = [];
  for (const body of [{ action: "listBoardViews" }, ...requests(PROD)]) shop.push(await ask("admin", body, shopOrigin("nowhere")), await ask("admin", body, shopOrigin("club")));
  ok("from a shop's address they are refused even with an admin's session, and an address that isn't a shop has nothing", shop.every((x, i) => i % 2
    ? x.status === 403 && x.body.message === "Admin access is only available from the admin subdomain." : x.status === 404 && x.body.message === "This web address isn't a shop here."));
  ok("…and none of those requests changed a view or wrote to the audit log", views() === start && audits().length === none);

  console.log("\n=== Allowed: the same answers, queries and audit entries ===");
  for (const who of ["admin", "manager"]) {
    const n = audits().length;
    r = await ask(who, { action: "listBoardViews" });
    ok(`${who}: the list has every view with its roles, and the roles to give them to (${r.trips} queries)`, r.status === 200 && same(Object.keys(r.body), ["status", "views", "defaultViewId", "ready", "roles"]) &&
      r.body.views.length === 6 && r.body.views.every((v) => Array.isArray(v.roles)) && r.body.roles[0].key === "admin" && r.trips === 7);
    r = await ask(who, { action: "saveBoardView", name: "Example", definition });
    const id = r.body.viewId;
    ok(`${who}: a new view is saved, given to no role (${r.trips} queries)`, r.status === 200 && same(Object.keys(r.body), ["status", "view", "viewId"]) && r.body.view.name === "Example" && same(r.body.view.roles, []) && r.trips === 11);
    const got = [];
    for (const body of requests(id)) got.push(await ask(who, body));
    ok(`${who}: saved again, given to Production, a built-in reset, and deleted (${got.map((x) => x.trips).join(", ")} queries)`, got.every((x) => x.status === 200 && x.body.status === "ok") &&
      got[0].body.view.name === "Example two" && same(got[1].body.view.roles, [{ roleKey: "production", isDefault: false }]) && got[2].body.view.key === "production" && same(got[3].body, { status: "ok" }) &&
      same(got.map((x) => x.trips), [12, 13, 12, 11]));
    ok(`${who}: each change is in the audit log once, under their name`, same(audits().slice(n), ["board.view_saved", "board.view_saved", "board.view_roles_set", "board.view_reset", "board.view_deleted"].map((a) => `${a} by ${who}@example.test`)));
  }
  for (const [who, keys] of [["staff", ["payments", "back-office"]], ["production", ["production", "coming-up", "ship-pickup"]]]) {
    r = await ask(who, { action: "listBoardViews" });
    ok(`${who}: only their role's views, with no roles named (${r.trips} queries)`, r.status === 200 && same(r.body.views.map((v) => v.key), keys) && r.body.views.every((v) => !("roles" in v)) && !("roles" in r.body) && r.trips === 6);
    ok(`${who}: the board's cards open on a view of theirs and on no other`, (await ask(who, { action: "getBoardOrders", viewId: keys[0] })).status === 200 && (await ask(who, { action: "getBoardOrders", viewId: "all-steps" })).status === 404);
  }

  console.log("\n=== The audit log can't be written ===");
  const id = (await ask("admin", { action: "saveBoardView", name: "Example kept", definition })).body.viewId, kept = views();
  d1._raw.exec("CREATE TRIGGER audit_off BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const quiet = console.error; console.error = () => {};
  const stopped = [await ask("admin", { action: "deleteBoardView", viewId: id }), await ask("admin", { action: "resetBoardView", viewId: PROD })];
  console.error = quiet;
  ok("delete and reset are refused (503), saying nothing was changed, and nothing was", stopped.every((x) => x.status === 503 && x.body.message === "The audit log couldn't be written, so nothing was changed. Try again.") && views() === kept);
})().catch((e) => { console.log(e && e.stack); ok("test601 ran to its end", false); });
