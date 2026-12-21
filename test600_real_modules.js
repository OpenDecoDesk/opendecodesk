const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");
const { signedInAs, DEFAULT_ROLES } = require("./testlib/roles");
const { seedSession } = require("./testlib/platform-db");
const { realModules } = require("./testlib/real-modules");
const { ordersSource, ordersFiles, actionFiles } = require("./testlib/orders-source");

// testlib/real-modules.js, which loads the server's files as real modules with their real imports: what a test replaces
// reaches every file that imports it and nothing else, each load remembers nothing of the last, and a name that isn't
// there is refused. testlib/roles.js signedInAs answers as the real sign-in check does. And testlib/orders-source.js,
// for the older tests that paste the text of /api/orders: it finds the files actions have moved to. Invented data only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const AUTH = "functions/_lib/adminAuth.js", ORDERS = "functions/api/orders.js", DB = "functions/_lib/db.js";

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t')");
  const env = { DB: d1, ROOT_DOMAIN: "example.com", PROXY_ADMIN_PASSPHRASE: "a-passphrase-for-tests-only" };
  const ask = async (post, body, { headers = {}, host = "admin.example.com" } = {}) => {
    const waits = [];
    const res = await post({ env, waitUntil: (p) => waits.push(p), request: new Request("https://" + host + "/api/orders", { method: "POST", body: JSON.stringify(body), headers }) });
    await Promise.all(waits);
    return { status: res.status, body: await res.json() };
  };

  console.log("=== What a test replaces, and what stays real ===");
  let role = "admin";
  const M = await realModules({ replace: { [AUTH]: signedInAs(() => role) } });
  const orders = await M.load(ORDERS);
  let r = await ask(orders.onRequestPost, { action: "listOrgs" });
  ok("the real /api/orders answers, signed in by the replaced sign-in", r.status === 200 && JSON.stringify(r.body).includes("Example Club"));
  role = null;
  r = await ask(orders.onRequestPost, { action: "listOrgs" });
  ok("…which is asked on every request: with nobody signed in it is refused", r.status === 401);
  const auth = await M.load(AUTH), realAuth = await (await realModules()).load(AUTH);
  ok("the names the test didn't list are the file's own", Object.keys(realAuth).every((k) => k in auth) && auth.adminActor !== realAuth.adminActor &&
    String(auth.signActionConfirm) === String(realAuth.signActionConfirm) && auth.adminActor() === "unknown");

  const plain = await realModules();
  r = await ask((await plain.load(ORDERS)).onRequestPost, { action: "listOrgs" });
  ok("nothing replaced: the real sign-in refuses a request with no session", r.status === 401 && r.body.message === "Unauthorized");
  const token = "sess_" + "e".repeat(48);
  await seedSession(d1, token, new Date(Date.now() + 3600e3).toISOString());
  r = await ask((await plain.load(ORDERS)).onRequestPost, { action: "listOrgs" }, { headers: { Cookie: "__Host-odd_admin=" + token, Origin: "https://admin.example.com" } });
  ok("…and lets a real session in", r.status === 200);

  // http.js is imported by many files; its replacement reaches email.js, which the test doesn't name.
  const sent = [];
  const E = await realModules({ replace: { "functions/_lib/http.js": { fetchWithTimeout: async (url) => { sent.push(String(url)); return new Response("{}"); } } } });
  const http = await E.load("functions/_lib/http.js"), email = await E.load("functions/_lib/email.js");
  await http.fetchWithTimeout("https://example.test/direct");
  await email.sendTestEmail({ DB: d1, ROOT_DOMAIN: "example.com", RESEND_API_KEY: "re_example", EMAIL_FROM: "orders@example.com" }, "pat@example.test").catch(() => null);
  ok("a replaced call to the outside is reached from the file that makes it (email.js), so nothing is sent", sent[0] === "https://example.test/direct" && sent.length === 2 && new URL(sent[1]).hostname === "api.resend.com");

  let refused = "";
  try { await realModules({ replace: { [AUTH]: { requireAdmin: async () => null, noSuchName: () => 1 } } }); } catch (e) { refused = e.message; }
  ok("a name the file doesn't export is refused by name, so a rename can't leave a test replacing nothing", refused === AUTH + " has no noSuchName to replace");

  console.log("\n=== Each load starts with nothing remembered ===");
  const A = await realModules(), B = await realModules();
  const dbA = await A.load(DB), dbB = await B.load(DB);
  ok("asked twice, one set gives the same file; another set its own copy", dbA === await A.load(DB) && dbA !== dbB && dbA.getOrgById !== dbB.getOrgById);
  const catA = await A.load("functions/_lib/catalogCache.js");
  const before = Object.keys((await catA.getCatalogData(env)).subdomainMap);
  await dbA.createOrg(d1, { orgId: "bolt", subdomain: "bolt", name: "Example Team", ready: true });
  await dbA.publishShop(d1, "bolt", "test");
  const catB = await B.load("functions/_lib/catalogCache.js");
  ok("what one set keeps in memory (the catalog) another doesn't have", !before.includes("bolt") &&
    !Object.keys((await catA.getCatalogData(env)).subdomainMap).includes("bolt") && Object.keys((await catB.getCatalogData(env)).subdomainMap).includes("bolt"));

  console.log("\n=== signedInAs refuses as the real check does ===");
  const people = { admin: "1", manager: "2", staff: "3", production: "4" };
  for (const [key, c] of Object.entries(people)) await seedSession(d1, "sess_" + c.repeat(48), new Date(Date.now() + 3600e3).toISOString(), { email: key + "@example.test", name: "Example " + key, role: key });
  const NEEDS = ["*", [["orders.details", "read"]], [["orders.boardViews", "edit"]], [["orders.payments", "full"]], [["costs.view", "read"]], [["settings.global", "full"]]];
  const wrong = [];
  for (const [key, c] of Object.entries(people)) for (const need of NEEDS) for (const kind of ["admin", "locked"]) {
    const request = new Request("https://admin.example.com/api/orders", { method: "POST", headers: { Cookie: "__Host-odd_admin=sess_" + c.repeat(48), Origin: "https://admin.example.com" } });
    const fake = signedInAs(key), say = async (x) => x ? x.status + " " + await x.text() : "allowed";
    const real = await say(await realAuth.requireAdmin(env, { kind }, "", request, "Only on the admin address.", need)), mine = await say(await fake.requireAdmin(env, { kind }, "", request, "Only on the admin address.", need));
    const can = (a) => kind !== "admin" || !Array.isArray(need) || real !== "allowed" || a.adminCan(request, ...need[0]);
    if (real !== mine || can(realAuth) !== can(fake)) wrong.push(`${key} ${JSON.stringify(need)} ${kind}: ${real} / ${mine}`);
  }
  if (wrong.length) console.log("   " + wrong.join("\n   "));
  ok("for each built-in role, each need and each address, the same answer in the same words", wrong.length === 0);
  const own = signedInAs({ key: "planner", name: "Example Planner", rank: 30, builtIn: false, locked: false, permissions: { menus: {}, items: {}, fns: { "orders.details": "read" }, costsApart: true } }, { actor: () => "lee@example.test" });
  ok("a role of the owner's own, and the name the audit log gets", own.adminCan(null, "orders.details", "read") && !own.adminCan(null, "orders.details", "edit") && own.adminActor() === "lee@example.test" && own.adminUser().role === "planner");
  ok("a role nobody has is nobody", signedInAs("constructor").adminUser() === null && signedInAs("constructor").adminLevel(null, "orders.details") === "none" && !!DEFAULT_ROLES.admin);

  console.log("\n=== The text of /api/orders, for the tests that paste it ===");
  const imported = [...read(ORDERS).matchAll(/from "\.\.\/_lib\/(\w+)\.js"/g)].map((m) => m[1]).filter((n) => /Actions$/.test(n));
  const inFolder = fs.readdirSync(__dirname + "/functions/_lib").filter((f) => /Actions\.js$/.test(f)).map((f) => "functions/_lib/" + f);
  ok("every file of moved actions in functions/_lib is found, and imported by orders.js", actionFiles().length > 0 && actionFiles().slice().sort().join() === inFolder.sort().join() && imported.length === inFolder.length);
  ok("orders.js comes last, after the files it uses", ordersFiles().slice(-1)[0] === ORDERS && ordersFiles().length === actionFiles().length + 1);
  ok("the text is all of them, whole", ordersFiles().every((f) => ordersSource().includes(read(f))));
})().catch((e) => { console.log(e && e.stack); ok("test600 ran to its end", false); });
