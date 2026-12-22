process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const V = require("./testlib/varied-orders");
const { adminAs } = require("./testlib/roles");

// The Orders page asks for its list with `lean: true`: a field's usual value is sent once instead of on every row
// (orders.js leanOrders_) and the page puts it back (admin.js fullOrders_). What the page ends up with must be the
// full answer, field for field, for every role; the answer must be much smaller, and hold nothing the full one doesn't.
// Real SQL (sql.js), db.js and orders.js, and the real page functions; invented data.
const { read, strip } = V;
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test';\n" + adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost, leanOrders_ };")();
const adminJs = read("public/admin.js");
const fullSrc = adminJs.slice(adminJs.indexOf("function fullOrders_("), adminJs.indexOf("async function fetchOrders("));
const fullOrders_ = new Function(fullSrc + "\nreturn fullOrders_;")();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const again = (x) => JSON.parse(JSON.stringify(x));

(async () => {
  const d1 = await V.migrated();
  await V.seedVaried(d1, { orders: 260 });
  // An order without lines, a line with a name on it, and text a careless fill-in could trip over.
  d1._raw.exec(`DELETE FROM order_items WHERE orderId = 'ORD-00003';
    UPDATE order_items SET personalized = 1, persName = '0' WHERE id % 5 = 0;
    UPDATE orders SET customerName = '', contact = '__proto__' WHERE orderId = 'ORD-00007';`);
  const send = async (role, body) => {
    globalThis.__role = role;
    const res = await api.post({ env: { DB: d1 }, waitUntil: () => {}, request: { url: "https://admin.example.com/api/orders", json: async () => ({ key: "x", ...body }), headers: { get: () => null } } });
    const text = await res.text();
    return { status: res.status, size: text.length, body: JSON.parse(text) };
  };

  for (const role of ["admin", "staff", "production"]) {
    console.log("=== " + role + " ===");
    const full = await send(role, { action: "getOrders", org: "north" }), light = await send(role, { action: "getOrders", org: "north", lean: true });
    ok("one shop: both answer, with orders", full.status === 200 && light.status === 200 && full.body.orders.length > 40);
    ok("…without lean the answer is as it always was", !("lean" in full.body) && full.body.orders.every(o => o.items.every(i => i.orderId === o.orderId)));
    ok("…at most half the size", light.size < full.size / 2);
    ok("…the page's orders are the full ones, field for field", same(fullOrders_(light.body, light.body.orders), full.body.orders));
    const { orders: a, ...restA } = full.body, { orders: b, lean, ...restB } = light.body;
    ok("…and the rest of the answer is the same", same(restA, restB));
    const fields = (rows) => new Set(rows.flatMap(r => Object.keys(r)));
    const has = { order: fields(a), item: fields(a.flatMap(o => o.items)), payment: fields(a.flatMap(o => o.payments || [])) };
    ok("…it names no field the full answer doesn't have", ["order", "item", "payment"].every(k => [...lean[k].fields, ...Object.keys(lean[k].usual)].every(f => has[k].has(f))));

    const fullAll = await send(role, { action: "getOrdersAllShops" }), lightAll = await send(role, { action: "getOrdersAllShops", lean: true });
    const { lean: _, ...rest } = lightAll.body;
    ok("all shops: the same once whole again", fullAll.body.shops.length === 3 && same({ ...rest, shops: rest.shops.map(s => ({ ...s, orders: fullOrders_(lightAll.body, s.orders) })) }, fullAll.body));
    ok("…at most half the size too", lightAll.size < fullAll.size / 2);
  }
  globalThis.__role = "production";
  const prod = JSON.stringify((await send("production", { action: "getOrders", org: "north", lean: true })).body);
  ok("a role that isn't shown order money gets none in the lighter list either", !/"(balanceDue|lineTotal|unitPrice|payments|effectiveTotal|cogs)"/.test(prod));

  console.log("=== Odd rows ===");
  const round = (orders) => { const x = again(api.leanOrders_(orders)); return same(fullOrders_(x, x.orders), again(orders)); };
  ok("no orders", round([]));
  ok("one order", round([{ orderId: "A", note: null, items: [{ id: 1, sheetRow: 1, orderId: "A" }], payments: [] }]));
  const row = (i, more) => ({ orderId: "A" + i, note: "", tags: [], paid: false, items: [{ id: i, sheetRow: i, orderId: "A" + i, config: { a: 1 }, qty: 1 }], payments: [{ id: i, orderId: "A" + i, amount: 5 }], ...more });
  const odd = Array.from({ length: 90 }, (_, i) => row(i));
  odd[41] = row(41, { note: null, tags: ["x"], paid: 0 }); odd[43] = row(43, { note: "0", paid: "" });
  odd[47].items[0].orderId = "other"; odd[47].items[0].sheetRow = 9; odd[49].items[0].config = null; odd[51].items = []; odd[53].payments = [];
  ok("null, 0, empty text and false are told apart, and ids that differ are kept", round(odd));
  const gap = Array.from({ length: 90 }, (_, i) => row(i)); delete gap[44].paid; delete gap[44].items[0].qty;
  const back = again(api.leanOrders_(gap)), whole = fullOrders_(back, back.orders);
  ok("a field one row doesn't have isn't added to it", !("paid" in whole[44]) && !("qty" in whole[44].items[0]) && whole[45].paid === false && whole[45].items[0].qty === 1);
  const late = Array.from({ length: 40 }, (_, i) => i < 5 ? { orderId: "A" + i, b: 1, z: 1, items: [], payments: [] } : { orderId: "A" + i, b: 1, c: i, z: 1, items: [], payments: [] });
  ok("a field only later rows have keeps its place in them", round(late));
  whole[1].tags.push("changed"); whole[1].items[0].config.a = 2;
  ok("changing one order's list or object leaves the others alone", whole[2].tags.length === 0 && whole[2].items[0].config.a === 1);
  const plain = [{ orderId: "A", items: [], payments: [] }];
  ok("an answer that is already whole is used as it is", fullOrders_({ orders: plain }, plain) === plain);

  console.log("=== The page asks for it, and reads it, in both lists ===");
  const fetchSrc = adminJs.slice(adminJs.indexOf("async function fetchOrders("), adminJs.indexOf("/* ---------------- admin ----------------"));
  let asked = null;
  const win = {};
  const run = new Function("window", "fetch", "adminSessionEnded_", "clearAdminAuth", "SESSION_ENDED_", "let adminOrgs = [], adminKey = 'x';\n" + fullSrc + fetchSrc + "\nreturn fetchOrders;")(
    win, async (u, init) => { asked = JSON.parse(init.body); const r = await send("admin", asked); return { ok: true, status: 200, json: async () => r.body }; }, () => false, () => {}, "");
  const got = await run("north"), want = (await send("admin", { action: "getOrders", org: "north" })).body.orders;
  ok("one shop's list is asked for lighter and loaded whole", asked.lean === true && got.length === want.length && same(got, want.sort((a, b) => new Date(b.placedAt) - new Date(a.placedAt))));
  ok("so is the All shops list", /action:"getOrdersAllShops", lean:true/.test(adminJs) && /fullOrders_\(data, shop\.orders\)/.test(adminJs));
})().catch((e) => { console.error(e); process.exit(1); });
