process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const V = require("./testlib/varied-orders");
const { adminAs } = require("./testlib/roles");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, ResourceLoader } = require("jsdom");

// The Orders page loads in full only the orders it draws (`show: n`); every other order of the window comes as a
// summary (orders.js summariesOf_), and is asked for in full when it's drawn, exported or put on labels.
//   - what the page shows (counts, totals, breakdown, search, rows, export) is the same as when every order is loaded
//   - a role that isn't shown order money gets none in the summaries either
//   - the answer is much smaller, and the queries stay the same few however many orders there are
//   - an order that is only a summary is never among the loaded orders the page's windows read
// Real SQL (sql.js), db.js, orders.js and admin.js (jsdom); invented data.
const { read, strip } = V;
const api = new Function(
  strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test';\n" + adminAs({ roleFrom: "globalThis.__role" }) + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  strip(read("functions/api/orders.js")) + "\nreturn { post: onRequestPost };")();
const adminJs = read("public/admin.js");
const wait = async (fn, n = 600) => { for (let i = 0; i < n && !fn(); i++) await new Promise(x => setTimeout(x, 10)); return fn(); };

(async () => {
  const base = await V.migrated();
  await V.seedVaried(base, { orders: 800 });
  base._raw.exec("UPDATE orders SET orgId = 'north' WHERE orgId = 'harbor'");   // one big shop, one small
  const d1 = V.watch(base);
  const send = async (role, body) => {
    globalThis.__role = role;
    d1.log.length = 0;
    const res = await api.post({ env: { DB: d1 }, waitUntil: () => {}, request: { url: "https://admin.example.com/api/orders", json: async () => ({ key: "x", ...body }), headers: { get: () => null } } });
    const text = await res.text();
    return { status: res.status, size: text.length, queries: d1.log.length, body: JSON.parse(text) };
  };

  console.log("=== The server's answer ===");
  const whole = await send("admin", { action: "getOrders", org: "north", lean: true }), page = await send("admin", { action: "getOrders", org: "north", lean: true, show: 60 });
  const total = whole.body.orders.length, idAt = (r) => r.rest.rows.map(x => x[r.rest.fields.indexOf("orderId")]);
  ok("(a shop with a few hundred orders)", total > 400);
  ok("60 orders in full, every other one as a summary", page.body.orders.length === 60 && page.body.rest.rows.length === total - 60 &&
    new Set([...page.body.orders.map(o => o.orderId), ...idAt(page.body)]).size === total);
  ok("…well under half the size", page.size < whole.size * 0.45);
  ok("…within the Free plan's queries", page.queries <= 45 && whole.queries <= 45);
  const open = await send("admin", { action: "getOrders", org: "north", show: 60 });
  ok("without lean, `show` changes nothing (an older page gets every order)", open.body.orders.length === total && !("rest" in open.body));
  const fits = await send("admin", { action: "getOrders", org: "north", lean: true, show: 2000 });
  ok("a list that fits comes whole, completed and cancelled ones too, with no summaries", fits.body.orders.length === total && fits.body.rest.rows.length === 0);
  for (const show of [0, -1, 1.5, "60x", null]) ok("show: " + JSON.stringify(show) + " is as if it wasn't sent", !("rest" in (await send("admin", { action: "getOrders", org: "north", lean: true, show })).body));
  const all = await send("admin", { action: "getOrdersAllShops", lean: true, show: 60 }), allWhole = await send("admin", { action: "getOrdersAllShops", lean: true });
  ok("All shops: 60 in full over every shop, the others as summaries", all.body.shops.flatMap(s => s.orders).length === 60 && 60 + all.body.rest.rows.length === allWhole.body.shops.flatMap(s => s.orders).length && all.queries <= 45);
  ok("…each shop's proofs are the same", JSON.stringify(all.body.shops.map(s => s.verifications)) === JSON.stringify(allWhole.body.shops.map(s => s.verifications)));

  const prod = await send("production", { action: "getOrders", org: "north", lean: true, show: 60 }), prodAll = await send("production", { action: "getOrdersAllShops", lean: true, show: 60 });
  const MONEY = /"(balanceDue|lineTotal|tax|effectiveTotal|amountReceived|discountAmount|salesTax|rushFee|rushFeeTax)"/;
  ok("a role without order payments gets no money in the summaries", !MONEY.test(JSON.stringify([prod.body.rest, prodAll.body.rest])) && prod.body.rest.rows.length === total - 60);
  ok("(an admin does)", MONEY.test(JSON.stringify(page.body.rest)));

  const some = idAt(page.body).slice(0, 300);
  let r = await send("production", { action: "getOrdersByIds", org: "north", lean: true, orderIds: some });
  ok("300 summaries are filled in by one request, without money for that role", r.status === 200 && r.body.orders.length === 300 && r.queries <= 45 && !MONEY.test(JSON.stringify(r.body)));
  const south = allWhole.body.shops.find(s => s.orgId === "summit").orders[0].orderId;
  r = await send("admin", { action: "getOrdersByIds", org: "north", lean: true, orderIds: [some[0], south] });
  ok("another shop's order is left out", r.body.orders.length === 1);
  r = await send("admin", { action: "getOrdersByIds", allShops: true, lean: true, orderIds: [some[0], south] });
  ok("…but not for the All shops list", r.body.orders.length === 2);
  ok("301 is too many", (await send("admin", { action: "getOrdersByIds", org: "north", lean: true, orderIds: Array.from({ length: 301 }, (_, i) => "ORD-9" + i) })).status === 400);
  ok("without lean the limit is still 100, and a shop is needed", (await send("admin", { action: "getOrdersByIds", org: "north", orderIds: some.slice(0, 101) })).status === 400 &&
    (await send("admin", { action: "getOrdersByIds", allShops: true, orderIds: some.slice(0, 1) })).status === 404);

  console.log("\n=== The page: the same as with every order loaded ===");
  // Two pages on the same data; `old` never sends `show`, so it has every order in full.
  class L extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? adminJs : "")); } }
  const start = async (old) => {
    const sent = [], state = { fail: false };
    const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
      beforeParse(win) { win.fetch = async (u, init) => { const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {}; sent.push(b); if (old) delete b.show;
        if (state.fail && b.action === "getOrdersByIds") return { ok: false, status: 500, json: async () => ({ status: "error", message: "No luck" }), text: async () => "" };
        const x = await send("admin", b);
        return { ok: x.status < 400, status: x.status, json: async () => x.body, text: async () => JSON.stringify(x.body) }; }; } });
    const w = dom.window;
    w.CSS = { escape: (x) => String(x).replace(/[^a-zA-Z0-9_-]/g, "\\$&") };
    await new Promise(x => setTimeout(x, 100));
    await w.loadAdminScript();
    w.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "north", name: "Example north" }, { orgId: "harbor", name: "Example harbor" }, { orgId: "summit", name: "Example summit" }];');
    w._ordersFilter = { from: "", to: "" }; w._ordersFilterAuto_ = {};
    return { w, d: w.document, sent, state };
  };
  const a = await start(false), b = await start(true), both = [a, b];
  const text = (p, id) => ((p.d.getElementById(id) || {}).textContent || "").replace(/\s+/g, " ").trim();
  const shown = (p) => ({ summary: text(p, "ordSummaryBar") + text(p, "ordAllSummary"), breakdown: text(p, "ordBreakdownSection"), count: text(p, "ordQCount"),
    note: ((p.d.querySelector(".orders-cap-note") || {}).textContent || "").replace(/\s+/g, " "), rows: [...p.d.querySelectorAll("#adminPanel tbody tr[data-order]")].map(tr => tr.outerHTML).join("\n") });
  const drawn = (p) => new Set([...p.d.querySelectorAll("#adminPanel tbody tr[data-order]")].map(tr => tr.dataset.order)).size;
  const sameNow = (label, least) => { const x = shown(a), y = shown(b), off = Object.keys(x).filter(k => x[k] !== y[k]); if (off.length) console.log("  differs:", off.join(), "|", (() => { const p = x[off[0]].split("\n"), q = y[off[0]].split("\n"), i = p.findIndex((l, n) => l !== q[n]); return "at " + i + " of " + p.length + "/" + q.length + ": " + (p[i] || "").trim().slice(0, 200) + " | " + (q[i] || "").trim().slice(0, 200); })()); ok(label, !off.length && drawn(a) >= least); };
  const view = async (v) => { for (const p of both) { Object.assign(p.w._orderView, v); p.w._ordersRenderLimit = 300; await p.w.redrawOrdersView_(); } };
  const partial = () => Object.values(a.w._ordersCache).flat().some(o => o.summary);

  const north = { orgId: "north", name: "Example north" };
  for (const p of both) { p.w._orderView.includeCompleted = true; await p.w.renderAdminOrders(p.d.getElementById("app"), north); await wait(() => text(p, "ordSummaryBar")); }
  ok("(300 loaded in full, the others not)", a.w._ordersCache.north.length === 300 && a.w._ordersRest.north.length === total - 300 && b.w._ordersCache.north.length === total);
  sameNow("one shop, completed included", 300);
  await view({ includeCancelled: true });
  sameNow("…and cancelled", 300);
  await view({ q: "buyer 7" });
  sameNow("…a search by customer, matches far down the list too", 5);
  await view({ q: "item 3" });
  sameNow("…by item", 20);
  await view({ q: "" });
  for (const p of both) await p.w.ordersShowMore_();
  sameNow("…Show more", 301);
  ok("…no summary is ever among the loaded orders", !partial());
  for (const p of both) { p.w._ordersRenderLimit = 300; await p.w.renderAdminOrders(p.d.getElementById("app"), north); await wait(() => text(p, "ordSummaryBar")); p.w.document.execCommand = () => true; }
  a.sent.length = 0;
  for (const p of both) p.w.exportCsv("north");
  await wait(() => a.d.getElementById("exportBox").value);
  ok("the export loads the orders it's missing first, and is the same, line for line", a.d.getElementById("exportBox").value === b.d.getElementById("exportBox").value &&
    a.d.getElementById("exportBox").value.split("\n").length > total && a.sent.length === Math.ceil((total - 300) / 300) && a.sent.every(x => x.action === "getOrdersByIds"));
  a.sent.length = 0; a.w.exportCsv("north");
  ok("…a second export asks for nothing", !a.sent.length);

  await a.w.renderAdminOrders(a.d.getElementById("app"), north); await wait(() => text(a, "ordSummaryBar"));
  for (const f of ["renderPackingLabels", "renderBrandedLabels", "renderMailingLabels"]) {
    await a.w.renderAdminOrders(a.d.getElementById("app"), north); await b.w.renderAdminOrders(b.d.getElementById("app"), north);
    for (const p of both) p.w[f]("north");
    await wait(() => !a.d.getElementById("ordSummaryBar"));
    const html = (p) => p.d.getElementById("adminPanel").innerHTML;
    ok(f + ": every order's label, the same", !a.w._ordersRest.north.length && html(a) === html(b) && html(a).length > 2000);
  }

  console.log("\n=== When the rest can't be loaded ===");
  await a.w.renderAdminOrders(a.d.getElementById("app"), north); await wait(() => text(a, "ordSummaryBar"));
  a.state.fail = true;
  a.w.exportCsv("north");
  await wait(() => /Couldn't load the rest/.test(a.d.body.textContent));
  ok("the export says so and gives nothing, not part of the list", /Couldn't load the rest of the orders: No luck/.test(a.d.body.textContent) && !a.d.getElementById("exportBox").value);
  await a.w.ordersShowMore_();
  ok("Show more keeps the 300, the note still offering the rest", drawn(a) === 300 && /Showing the 300 most recent of/.test(shown(a).note));
  a.state.fail = false;
  await a.w.redrawOrdersView_();
  ok("…and works the next time", drawn(a) > 300);

  console.log("\n=== All shops ===");
  for (const p of both) { p.w._ordersRenderLimit = 300; Object.assign(p.w._orderView, { includeCompleted: true, includeCancelled: true, q: "" }); await p.w.renderOrdersPage(p.d.getElementById("app")); await wait(() => text(p, "ordAllSummary")); }
  sameNow("the same with every shop's orders", 300);
  a.sent.length = 0;
  for (const p of both) await p.w.ordersShowMore_();
  sameNow("…Show more", 301);
  await view({ q: "summit" });
  sameNow("…a search by the shop's name", 50);
  ok("…asked for across shops, at most 300 at a time", a.sent.length > 0 && a.sent.some(x => x.allShops === true) && a.sent.every(x => x.action === "getOrdersByIds" && x.orderIds.length <= 300) && !partial());

  console.log("\n=== A list loaded again while more was on its way ===");
  a.w._orderView.q = "";
  await a.w.renderAdminOrders(a.d.getElementById("app"), north); await wait(() => text(a, "ordSummaryBar"));
  const late = a.w.ordersLoadFull_(a.w._ordersRest.north.slice(0, 5));
  a.w._ordersCache.north = a.w._ordersCache.north.slice();
  const n = a.w._ordersCache.north.length; await late;
  ok("the late answer isn't mixed into the new list", a.w._ordersCache.north.length === n);
  const late2 = a.w.ordersLoadFull_(a.w._ordersRest.north.slice(0, 5));
  const fresh = a.w._ordersRest.north = a.w._ordersRest.north.slice(), left = fresh.length; await late2;
  ok("…nor taken out of it, when only its summaries have come so far", fresh.length === left);
  a.w.exportCsv("north");
  a.d.getElementById("adminPanel").replaceWith(Object.assign(a.d.createElement("div"), { id: "adminPanel" }));
  await wait(() => !a.w._ordersRest.north.length); await new Promise(x => setTimeout(x, 30));
  ok("an export whose orders come after the page was left is dropped", !a.d.getElementById("exportBox"));
  await a.w.renderAdminOrders(a.d.getElementById("app"), north); await wait(() => text(a, "ordSummaryBar"));
  const had = a.w._ordersCache.north.length;
  base._raw.exec(`UPDATE orders SET orgId = 'harbor' WHERE orderId = '${a.w._ordersRest.north[0].orderId}'`);
  const gone = a.w._ordersRest.north[0].orderId;
  await a.w.ordersLoadFull_(a.w._ordersRest.north.slice(0, 2));
  ok("an order that isn't the shop's any more leaves the list", !a.w.ordersAll_("north").some(o => o.orderId === gone) && a.w._ordersCache.north.length === had + 1);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
