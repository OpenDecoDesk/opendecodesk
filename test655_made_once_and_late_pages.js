process.env.TZ = "UTC";
const fs = require("fs"), os = require("os"), path = require("path");
const { spawn } = require("child_process");
const { JSDOM, ResourceLoader } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");
const check = require("./testlib/check");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got).slice(0, 600)); };

// Two requests at the same moment make a thing once: an entry for a bank line, a supplier's new blanks. Accept PO accepts
// the PO that was shown, not one typed since. The accountant's monthly figures count the transfer sheets, and add up. A
// product's price change is saved in one piece and stays inside the queries a request may make. The products file says
// which prices are below MAP. A page that finishes loading late stays off the page opened meanwhile. And the desktop
// program's own server, left running when the program is stopped by force, is stopped by the next start. Invented data only.
const tick = (ms) => new Promise(r => setTimeout(r, ms || 40));
const cents = (x) => Math.round(Number(x) * 100);

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  const act = async (b) => { const r = await S.admin(b, { warm: true }); return { status: r.status, body: r.body, trips: r.trips }; };
  const n = (sql, ...b) => Number(d1.q(sql, ...b)[0].n);

  console.log("=== Create on a bank line, twice at once ===");
  const acct = d1.q("SELECT id FROM accounts WHERE type = 'checking'")[0].id, cat = d1.q("SELECT id FROM expense_categories LIMIT 1")[0].id;
  let r = await act({ action: "importStatement", accountId: acct, lines: [["2026-03-02", "BANK FEE", -12], ["2026-03-03", "INTEREST", 3], ["2026-03-04", "TO SAVINGS", -50]].map(([date, description, amount]) => ({ date, description, amount })), mapping: null });
  ok("(three lines are in)", r.status === 200 && n("SELECT COUNT(*) n FROM statement_lines") === 3, r.body);
  const line = (d) => d1.q("SELECT id FROM statement_lines WHERE description = ?", d)[0].id;
  const other = d1.q("SELECT id FROM accounts WHERE id <> ? LIMIT 1", acct)[0].id;
  for (const [what, body, table] of [["an expense", { lineId: line("BANK FEE"), kind: "expense", categoryId: cat }, "expenses"], ["income", { lineId: line("INTEREST"), kind: "income", incomeType: "interest" }, "other_income"],
    ["a transfer", { lineId: line("TO SAVINGS"), kind: "transfer", otherAccountId: other }, "account_transfers"]]) {
    const was = n(`SELECT COUNT(*) n FROM ${table}`), two = await Promise.all([1, 2].map(() => act({ action: "createFromStatementLine", ...body })));
    ok(`${what}: one is made`, n(`SELECT COUNT(*) n FROM ${table}`) === was + 1 && n("SELECT COUNT(*) n FROM statement_matches WHERE lineId = ?", body.lineId) === 1, two.map(x => [x.status, x.body.message]));
    const no = two.find(x => x.status !== 200);
    ok("…and the other is told, in words", two.filter(x => x.status === 200).length === 1 && /already matched|being recorded right now/.test(no && no.body.message), no);
  }
  r = await act({ action: "createFromStatementLine", lineId: line("BANK FEE"), kind: "expense", categoryId: 999999 });
  ok("nothing is left held", n("SELECT COUNT(*) n FROM global_settings WHERE key LIKE 'working:%'") === 0);
  await act({ action: "unmatchStatementLine", lineId: line("BANK FEE") });
  await act({ action: "createFromStatementLine", lineId: line("BANK FEE"), kind: "expense", categoryId: 999999 });
  r = await act({ action: "createFromStatementLine", lineId: line("BANK FEE"), kind: "expense", categoryId: cat });
  ok("a refused try doesn't stop the next one", r.status === 200, r.body);
  d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('working:statementLine:${line("INTEREST")}', '${new Date(Date.now() - 5 * 60000).toISOString()} x')`);
  await act({ action: "unmatchStatementLine", lineId: line("INTEREST") });
  r = await act({ action: "createFromStatementLine", lineId: line("INTEREST"), kind: "income", incomeType: "interest" });
  ok("…nor one cut off five minutes ago", r.status === 200, r.body);

  console.log("\n=== The same supplier file, twice at once ===");
  const product = { vendor: "Example Blanks Co", style: "EX100", brand: "Example", name: "Example tee", category: "Shirts", description: "", colors: [{ color: "Black" }, { color: "Navy" }], prices: { black: { S: 4, M: 4 }, navy: { S: 5, M: 5 } } };
  const plan = (await act({ action: "previewVendorBlanks", products: [product] })).body.plans[0];
  ok("(the file reads as a new blank)", plan && plan.action === "create" && plan.colors.length === 2, plan);
  const sel = (colors) => ({ action: "applyVendorBlanks", products: [product], selections: [{ key: plan.key, colors, prices: true }], source: "Example file" });
  let two = await Promise.all([act(sel(["Black", "Navy"])), act(sel(["Black", "Navy"]))]);
  ok("one blank is made", n("SELECT COUNT(*) n FROM blanks WHERE sku = 'EX100'") === 1 && two.every(x => x.status === 200), two.map(x => [x.status, x.body.message]));
  ok("…with each colour and size once", n("SELECT COUNT(*) n FROM blank_sizes WHERE blankId = (SELECT id FROM blanks WHERE sku = 'EX100')") === 4);
  const rows = [{ style: "CSV1", brand: "Example", name: "From a sheet", supplier: "Example Blanks Co", category: "Shirts", cost_M: "4.00" }];
  two = await Promise.all([1, 2].map(() => act({ action: "importBlanks", rows })));
  ok("a blanks file likewise: one new, one updated", n("SELECT COUNT(*) n FROM blanks WHERE sku = 'CSV1'") === 1 && two.map(x => x.body.created).sort().join() === "0,1", two.map(x => [x.status, x.body.created, x.body.updated, x.body.message]));
  ok("nothing is left held", n("SELECT COUNT(*) n FROM global_settings WHERE key LIKE 'working:%'") === 0);

  console.log("\n=== Accept PO, the one shown ===");
  const [id] = await S.placed(1, 1); const po = (v) => d1._raw.exec(`UPDATE orders SET net30 = 1, termsDays = 30, poNumber = '${v}', poTypedAt = '2026-03-01T00:00:00.000Z', poAcceptedAt = NULL, poAcceptedBy = '' WHERE orderId = '${id}'`);
  const accepted = () => d1.q("SELECT poNumber, poAcceptedAt FROM orders WHERE orderId = ?", id)[0];
  po("PO-1"); po("PO-2");
  r = await act({ action: "acceptOrderPo", orderId: id, org: "club", seenPo: "PO-1" });
  ok("changed since: not accepted, and the new number is named", r.status === 409 && /"PO-2"/.test(r.body.message) && !accepted().poAcceptedAt && n("SELECT COUNT(*) n FROM audit_log WHERE action = 'order.po_accepted'") === 0, r.body);
  r = await act({ action: "acceptOrderPo", orderId: id, org: "club", seenPo: " PO-2 " });
  ok("the one shown: accepted", r.status === 200 && !!accepted().poAcceptedAt, r.body);
  po("PO-3");
  const late = await db.acceptOrderPo({ prepare: (sql) => { if (/^UPDATE orders SET poAcceptedAt/.test(sql)) po("PO-4"); return d1.prepare(sql); }, batch: (x) => d1.batch(x) }, id, "me", undefined, "PO-3");
  ok("changed between reading and writing: not accepted either", !accepted().poAcceptedAt && /"PO-4"/.test(late.error || ""), late);
  po("PO-5"); r = await act({ action: "acceptOrderPo", orderId: id, org: "club" });
  ok("a page from before the update still works", r.status === 200 && !!accepted().poAcceptedAt);

  console.log("\n=== Transfer sheets in the monthly figures ===");
  {
    const day = "2025-05-", mv = (kind, qty, cost, d, reason = "") => d1._raw.exec(`INSERT INTO transfer_movements (transferId, transferName, qtyDelta, unitCostCents, kind, reason, occurredAt, createdAt) VALUES (1, 'Sheet', ${qty}, ${cost}, '${kind}', '${reason}', '${day + d}T18:00:00.000Z', 'x')`);
    d1._raw.exec("DELETE FROM transfer_movements; DELETE FROM inventory_movements; DELETE FROM finished_goods_movements;");
    mv("purchase", 100, 50, "02"); mv("writeoff", -4, 50, "05"); mv("adjust", 6, 50, "06"); mv("consume", -10, 50, "07", "finished");
    d1._raw.exec(`INSERT INTO finished_goods_movements (orgId, productId, size, qtyDelta, unitCostCents, kind, occurredAt, createdAt) VALUES ('club', 'p0', 'M', 10, 50, 'make', '${day}07T18:00:00.000Z', 'x')`);
    await db.insertOrder(d1, { orderId: "TS1", orgId: "club", customerName: "Pat Example", contact: "pat@example.test", placedAt: day + "10T18:00:00.000Z" }, [{ productId: "", name: "Tee", type: "shirt", size: "L", qty: 8, unitPrice: 10 }]);
    d1._raw.exec(`UPDATE orders SET manufacturedAt = '${day}10T18:00:00.000Z', shippedAt = '${day}10T18:00:00.000Z', completedAt = '${day}10T18:00:00.000Z' WHERE orderId = 'TS1';
      INSERT INTO transfer_movements (transferId, transferName, qtyDelta, unitCostCents, kind, orderId, itemId, occurredAt, createdAt) VALUES (1, 'Sheet', -8, 50, 'consume', 'TS1', (SELECT id FROM order_items WHERE orderId = 'TS1'), '${day}10T18:00:00.000Z', 'x')`);
    r = await act({ action: "getAccountantExport", dateFrom: "2025-05-01", dateTo: "2025-05-31" });
    const m = r.body.summary.find(x => x.month === "2025-05") || {};
    ok("bought, used, written off and pressed onto stock, each by itself", cents(m.transferPurchases) === 5000 && cents(m.cogsTransfers) === 400 && cents(m.writeoffsTransfers) === 200 && cents(m.transfersToFinishedStock) === 500, m);
    ok("…and in the totals", cents(m.cogs) === 400 && cents(m.writeoffs) === 200 && cents(m.inventoryCorrections) === 300, m);
    const g = (k) => r.body.inventoryGroups.reduce((t, x) => t + cents(x[k]), 0);
    ok("beginning + bought + corrections - used - written off = ending", g("beginning") + cents(m.purchases) + cents(m.transferPurchases) + cents(m.inventoryCorrections) - cents(m.cogs) - cents(m.writeoffs) === g("ending"), [g("beginning"), g("ending")]);
    const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8"), cols = src.slice(src.indexOf('summary: [["month","Month"]'), src.indexOf("sales: [[\"date\""));
    ok("every monthly figure has a column in the file", Object.keys(m).every(k => cols.includes(`["${k}",`)), Object.keys(m).filter(k => !cols.includes(`["${k}",`)));
  }

  console.log("\n=== A price change ===");
  const p = (await act({ action: "listProducts", org: "club" })).body.products.find(x => x.productId === "p3"), seen = JSON.parse(JSON.stringify(p));
  r = await S.admin({ ...p, action: "updateProduct", org: "club", flatPrice: p.flatPrice + 1, seen, saveId: "s".repeat(24), seenDesigns: [] });
  ok(`with everything on the form: ${r.trips} queries, inside ${BUDGET}`, r.status === 200 && r.trips <= BUDGET, r.body);
  const stored = () => d1.q("SELECT name, flatPriceCents, minQty FROM products WHERE orgId = 'club' AND productId = 'p3'")[0], before = stored();
  let err = null;
  try { await db.updateProduct({ prepare: (sql) => d1.prepare(/^UPDATE products SET\s+type=/.test(sql) ? "UPDATE no_such_table SET a = 1 WHERE 1 = ?" : sql), batch: (x) => d1.batch(x) }, "club", { ...p, name: "Half", minQty: 7 }); } catch (e) { err = e; }
  ok("a save that fails part-way changes nothing", !!err && JSON.stringify(stored()) === JSON.stringify(before), stored());
  d1._raw.exec("ALTER TABLE products DROP COLUMN minQty");
  await db.updateProduct(d1, "club", { ...p, name: "Older database", minQty: 7 });
  ok("a database without one of the columns: the rest is saved", d1.q("SELECT name FROM products WHERE orgId = 'club' AND productId = 'p3'")[0].name === "Older database");

  console.log("\n=== The pages ===");
  class L extends ResourceLoader { fetch(url, o) { return /\/admin[\w-]*\.js|\/campaign-render\.js/.test(url) ? Promise.resolve(fs.readFileSync(__dirname + "/public/" + new URL(url).pathname.slice(1))) : super.fetch(url, o); } }
  const asked = {}, hold = {}, sent = [];
  const reply = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o), headers: { get: () => null } });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true, beforeParse(w) {
    w.scrollTo = () => {}; w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, addEventListener() {} }));
    w.fetch = async (u, o) => { const b = o && o.body ? JSON.parse(o.body) : {}; sent.push(b); asked[b.action] = (asked[b.action] || 0) + 1;
      if (hold[b.action]) await hold[b.action].until; return reply((hold[b.action] && hold[b.action].answer) || { status: "ok" }); } } });
  const w = dom.window; await tick(150); await w.loadAdminScript();
  w.eval('adminKey = "cookie"; adminMe = { id: 1, email: "owner@example.com", role: "admin" }; window._adminOrgRegistry = [{ orgId: "club", name: "Example Club" }];');
  const app = w.document.getElementById("app");
  const later = (action, answer) => { let go; hold[action] = { answer, until: new Promise(res => { go = res; }) }; return go; };
  const leaves = async (what, action, answer, open) => {
    const go = later(action, answer), done = w.eval(open).catch(e => e); await tick(60);
    const waited = !!asked[action]; w.eval('adminSetHash("hoops"); document.getElementById("app").innerHTML = "<div id=adminPanel><p id=next>The next page</p></div>";'); go(); const e = await done; await tick(60); delete hold[action];
    ok(what, waited && !!app.querySelector("#next") && w.location.hash === "#hoops" && !(e instanceof w.Error), [waited, w.location.hash, app.innerHTML.slice(0, 120), String(e && e.message)]);
    app.innerHTML = ""; asked[action] = 0;
  };
  const prod = { productId: "tee", orgId: "club", name: "Tee", type: "shirt", pricingMode: "flat", flatPrice: 10, sizePricing: {}, images: [], features: [], designs: [], locations: [], garmentColors: [], personalizationOptions: [], fixedTransfers: [], mockupGraphics: [], colorGroups: [], qtyBreaks: [] };
  await leaves("a product's form that loads late stays off the page opened meanwhile", "listProducts", { status: "ok", products: [prod] }, 'window._adminProductRegistry = {}; renderEditProductForm(document.getElementById("app"), "club", "tee")');
  await leaves("…and a shop's form", "listOrgsAdmin", { status: "ok", orgs: [{ orgId: "club", name: "Example Club", subdomain: "club" }] }, 'window._adminOrgRegistry = []; renderEditOrgForm(document.getElementById("app"), "club")');
  await leaves("…and a shop's setup", "getShopWizard", { status: "ok", state: null }, 'renderShopWizard(document.getElementById("app"), "club")');
  await w.eval("ensureCampaignsPage_()");
  await leaves("…and a campaign", "getCampaign", { status: "ok", campaign: { id: 3, name: "News", subject: "News", status: "draft", theme: "plain", design: { blocks: [] }, audience: { orgIds: [], last: { mode: "any" }, orders: { mode: "any" } }, discount: { mode: "none" }, counts: {} } },
    'adminSetHash("campaigns/3"); renderCampaigns(document.getElementById("app"), 3)');

  const page = (fn, more = "") => `${fn}(document.getElementById("app")${more})`, shopOrders = { status: "ok", orders: [], shops: [{ orgId: "club", name: "Example Club", orders: [] }], rest: [] };
  await leaves("…and the shops list", "listOrgsAdmin", { status: "ok", orgs: [{ orgId: "club", name: "Example Club", subdomain: "club" }] }, page("renderAdminOrgList"));
  await leaves("…and Global settings", "getGlobalSettings", { status: "ok", globalSettings: { enabledPayments: {} } }, page("renderGlobalSettings"));
  await leaves("…and the Orders page, every shop", "getOrdersAllShops", shopOrders, page("renderOrdersPage"));
  await leaves("…or one", "getOrders", shopOrders, 'Promise.resolve(renderAdminOrders(document.getElementById("app"), { orgId: "club", name: "Example Club" }))');
  await leaves("…and two-step sign-in", "status", { status: "ok", enabled: false }, page("render2FASetup"));
  await leaves("…and the Users page", "list", { status: "ok", users: [], roles: [] }, page("renderUsers"));

  hold.importProducts = { until: null }; sent.length = 0;
  const file = { name: "p.csv", size: 60, text: async () => "sku,name,price\nA1,First,5\nA2,Second,6\n" };
  hold.importProducts.answer = { status: "ok", results: [{ row: 2, sku: "A1", name: "First", action: "create", problems: [], notes: [] }, { row: 3, sku: "A2", name: "Second", action: "create", problems: [], notes: [] }], created: 2, updated: 0, skipped: 0, linked: 0, belowMap: [{ productId: "a2", name: "Second", problems: ["$6 is below $8"] }] };
  w._f = file; w.eval('showProductCsvImportModal_("club", window._f)'); await tick(200);
  const goBtn = [...w.document.querySelectorAll("button")].find(b => /^Import \d/.test(b.textContent)); if (goBtn) goBtn.click(); await tick(200);
  ok("the products file says which prices are below MAP", /1 priced below a blank's MAP/.test(w.document.body.textContent) && /Second/.test(w.document.body.textContent), [!!goBtn, sent.map(x => x.action)]);

  w._ordersCache = { club: [{ orderId: "N1", orgId: "club", poNumber: "PO-9", items: [] }] }; sent.length = 0;
  w.eval("askConfirm_ = async () => true"); await w.eval('acceptOrderPoRow_("club", "N1")');
  ok("Accept PO sends the number it showed", (sent.find(x => x.action === "acceptOrderPo") || {}).seenPo === "PO-9", sent);
  w.close();

  console.log("\n=== The desktop program, stopped by force ===");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odd-forced-")), alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  const run = spawn(process.execPath, ["desktop/server.js", dir], { cwd: __dirname, stdio: ["ignore", "pipe", "ignore"] });
  const up = await Promise.race([new Promise(res => { let t = ""; run.stdout.on("data", d => { t += d; if (/Open http/.test(t)) res(true); }); }), tick(60000)]);
  ok("(it started)", up);
  const children = (pid) => {
    // Only split the two numeric fields. The executable path can contain spaces.
    const rows = require("child_process").execFileSync("ps", ["-Aww", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
    return rows.split("\n").map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
      .filter(row => row && Number(row[2]) === pid && path.basename(row[3]) === "workerd")
      .map(row => Number(row[1]));
  };
  const [left] = children(run.pid);
  run.kill("SIGKILL"); await tick(1000);
  ok("(stopped by force, its server goes on running)", !!left && alive(left), left);
  const desktop = require("./desktop/server.js"), said = [];
  const again = await desktop.startServer({ dataDir: dir, port: 8791, log: (t) => said.push(t) });
  ok("the next start stops it, and says so in the log", !alive(left) && said.some(t => /stopped by force/.test(t)), said);
  const noteOf = path.join(dir, "server-running.json"), note = JSON.parse(fs.readFileSync(noteOf, "utf8"));
  const tool = require("./desktop/leftover-server.js");
  fs.writeFileSync(noteOf, JSON.stringify({ ...note, owner: process.ppid })); await tool.stopLeftover(dir);
  ok("one whose program is still running is left alone", alive(note.pid) && fs.existsSync(noteOf));
  await again.stop();
  ok("closed properly: nothing is written down", !fs.existsSync(noteOf));
  const by = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  fs.writeFileSync(noteOf, JSON.stringify({ pid: by.pid, owner: 999999, exe: note.exe })); await tool.stopLeftover(dir);
  ok("the number has gone to another program: it isn't touched", alive(by.pid) && !fs.existsSync(noteOf));
  fs.writeFileSync(noteOf, JSON.stringify({ pid: by.pid, owner: 999999, exe: process.execPath })); await tool.stopLeftover(dir);
  ok("…nor is anything that isn't its server", alive(by.pid)); by.kill("SIGKILL");
  if (left && alive(left)) process.kill(left, "SIGKILL");
  fs.rmSync(dir, { recursive: true, force: true });
  check.done && check.done(); process.exit(process.exitCode || 0);
})().catch(e => { console.log("the test ran to the end: false"); console.error(e); process.exit(1); });
