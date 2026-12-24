process.env.TZ = "UTC";
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");
const check = require("./testlib/check");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got).slice(0, 600)); };

// Work cut off part-way, or asked for twice at once. The downloads email is sent by the next try when the first one was
// stopped. The news box left empty is never a yes. A refund that failed before it was recorded is told, and one that
// failed while it was being recorded comes out again. A label's charge that is on a matched or signed-off statement stays.
// Bank lines are matched, ignored and recorded one at a time. Many products are copied, or given a design, in the queries
// one request may make, all or none. A late delivery is its own order's. The accountant's figures add up across months.
const cents = (x) => Math.round(Number(x) * 100);

(async () => {
  const S = await budgetShop({ products: 24 }), { d1, db, env } = S;
  const act = async (b) => { const r = await S.admin(b, { warm: true }); return { status: r.status, body: r.body, trips: r.trips }; };
  const q1 = (sql, ...b) => d1.q(sql, ...b)[0], n = (sql, ...b) => Number(q1(sql, ...b).n), iso = (days) => new Date(Date.now() - days * 864e5).toISOString();
  const make = (id, at, price = 50, extra = {}) => db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: at },
    [{ productId: "", name: "Line", type: "shirt", size: "L", qty: 1, unitPrice: price, taxable: false, ...extra }]);
  let r;

  console.log("=== The downloads email, stopped part-way ===");
  const dig = await import("./functions/_lib/digital.js"), net = globalThis.fetch, sent = [];
  globalThis.fetch = async (u, i) => { if (String(u).startsWith("https://api.resend.com/")) { sent.push(JSON.parse(i.body)); return { ok: true, status: 200, json: async () => ({ id: "x" }), text: async () => "{}" }; } return net(u, i); };
  const renv = { ...env, DB: d1, CF_EMAIL_API_TOKEN: "", CF_ACCOUNT_ID: "", RESEND_API_KEY: "re_example", EMAIL_FROM: "orders@example.com" };
  await db.createProduct(d1, "club", { productId: "dl", type: "other", name: "File", pricingMode: "flat", flatPrice: 12, visible: true, digital: true, digitalDelivery: { attach: true } });
  await db.addProductFile(d1, "club", "dl", { fileKey: "digital/dl.pdf", fileName: "design.pdf", fileExt: "pdf", bytes: 90 });
  await make("DL1", iso(0), 12, { productId: "dl", name: "File", type: "other", size: "", digital: true }); await db.addOrderPayment(d1, "DL1", 50, "", "", { method: "check" });
  const emailed = () => q1("SELECT downloadsEmailedAt a FROM orders WHERE orderId = 'DL1'").a;
  await Promise.race([dig.deliverOrderDownloads({ ...renv, DESIGNS: { get: () => new Promise(() => {}) } }, "DL1"), new Promise(go => setTimeout(go, 200))]);
  ok("stopped while it reads the file: nothing sent, and the order doesn't say it was", sent.length === 0 && !emailed(), emailed());
  d1._raw.exec(`UPDATE global_settings SET value = '${iso(0.01)} x' WHERE key = 'working:downloads:DL1'`);
  r = await dig.deliverOrderDownloads(renv, "DL1"); ok("the next try, minutes later, sends it", r.status === "emailed" && sent.length === 1 && !!emailed(), r);
  r = await Promise.all([1, 2, 3].map(() => dig.deliverOrderDownloads(renv, "DL1"))); ok("…once", sent.length === 1);

  console.log("\n=== The news box ===");
  const C = await import("./functions/_lib/campaigns.js"), out = (e) => (q1("SELECT source s FROM marketing_optouts WHERE email = ?", e) || {}).s || "";
  const order = async (contact, extra) => { d1._raw.exec("DELETE FROM rate_limits"); const o = S.order(0, { items: [S.line(3, 1)], contact, ...extra }), x = await S.shop(o, { warm: true }); if (x.status !== 200) throw new Error(JSON.stringify(x.body)); return o.orderId; };
  const left = { marketingOptIn: false, marketingLeft: true };
  await order("early@example.com"); await order("early@example.com", left);
  ok("an earlier order that never asked is no yes: left empty now, no email", out("early@example.com") === "checkout");
  await order("yes@example.com", { marketingOptIn: true }); await order("Yes@Example.com ".trim(), left);
  ok("a yes stands when the box is left alone later", !out("yes@example.com"));
  await order("yes@example.com", { marketingOptIn: false }); await order("yes@example.com", left);
  ok("…until it is unticked", out("yes@example.com") === "checkout");
  await C.setMarketingChoice(d1, "gone@example.com", false, "unsubscribe"); await order("gone@example.com", { marketingOptIn: true });
  ok("a tick never undoes an unsubscribe, nor counts as a yes", out("gone@example.com") === "unsubscribe" && n("SELECT COUNT(*) n FROM marketing_yes WHERE email = 'gone@example.com'") === 0);
  await C.setMarketingChoice(d1, "gone@example.com", true, "admin"); await order("gone@example.com", left);
  ok("the owner put them back: they stay", !out("gone@example.com"));
  d1._raw.exec("ALTER TABLE marketing_yes RENAME TO marketing_yes_later");
  await C.setMarketingChoice(d1, "old@example.com", false, "checkout", undefined, { leftOn: "x" }); ok("a database an update behind: left empty is a no", out("old@example.com") === "checkout");
  await C.setMarketingChoice(d1, "old@example.com", true, "checkout"); ok("…and a tick a yes", !out("old@example.com"));
  d1._raw.exec("ALTER TABLE marketing_yes_later RENAME TO marketing_yes");

  console.log("\n=== Refunds that fail ===");
  const old = globalThis.fetch, listed = {}; let hook = null;
  globalThis.fetch = async (url, init) => {
    const u = String(url && url.url ? url.url : url), give = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o), headers: { get: () => null } });
    const m = /refunds\?limit=100&charge=ch_([^&]+)/.exec(u), p = /payment_intents\/pi_([A-Z0-9]+)$/.exec(u);
    if (m) { const data = JSON.parse(JSON.stringify(listed[m[1]] || [])); if (hook) await hook(); return give({ data, has_more: false }); }
    return p ? give({ id: "pi_" + p[1], metadata: { orderId: p[1], orgId: "club" } }) : old(url, init);
  };
  const sec = Math.floor(Date.now() / 1000), pays = (id) => d1.q("SELECT amountCents a, voidedAt v FROM order_payments WHERE orderId = ? ORDER BY id", id), told = (id) => d1.q("SELECT sample s FROM system_issues WHERE kind = 'refund_failed'").filter(x => x.s.includes("order " + id)).length;
  const paid = async (id) => { await make(id, iso(1), 40); await db.addOrderPayment(d1, id, 40, "Card", "pi_" + id, { method: "card", receivedAt: iso(1) }); };
  const refunded = (id) => S.stripeEvent("charge.refunded", { id: "ch_" + id, payment_intent: "pi_" + id, metadata: { orderId: id, orgId: "club" } });
  const failed = (id) => S.stripeEvent("refund.failed", { id: "re_" + id, status: "failed", amount: 4000, payment_intent: "pi_" + id, failure_reason: "expired_or_canceled_card" });
  await paid("RA"); r = await failed("RA");
  ok("failed before it was ever recorded: the owner is told, the books are as they were", r.status === 200 && told("RA") === 1 && pays("RA").length === 1, r.body);
  listed.RA = [{ id: "re_RA", amount: 4000, status: "failed", created: sec }]; await refunded("RA"); await failed("RA"); ok("…once", told("RA") === 1 && pays("RA").length === 1);
  await paid("RB"); listed.RB = [{ id: "re_RB", amount: 4000, status: "succeeded", created: sec }]; hook = async () => { hook = null; await failed("RB"); };
  await refunded("RB");
  ok("failed while it was being recorded: it comes out again, and the order isn't marked refunded", pays("RB").length === 2 && !!pays("RB")[1].v && !q1("SELECT refundedAt x FROM orders WHERE orderId = 'RB'").x, pays("RB"));
  ok("…and the customer isn't told of a refund", !S.mail.some(m => /refund/i.test(JSON.stringify(m)) && JSON.stringify(m).includes("RB")));
  await paid("RC"); listed.RC = [{ id: "re_RC", amount: 4000, status: "succeeded", created: sec }]; await refunded("RC"); ok("one that didn't fail is recorded as ever", pays("RC").length === 2 && !pays("RC")[1].v && told("RC") === 0);
  globalThis.fetch = old;

  console.log("\n=== A label's refund, and the statement it is on ===");
  const acct = q1("SELECT id FROM accounts WHERE type = 'checking'").id, cat = q1("SELECT id FROM expense_categories LIMIT 1").id;
  d1._raw.exec(`UPDATE accounts SET openingDate = '2025-01-01' WHERE id = ${acct}`);
  const label = async (id, tx, no) => { await make(id, "2025-03-01T18:00:00.000Z"); await db.recordShippingLabel(d1, { orderId: id, shippoTransactionId: tx, carrier: "USPS", service: "G", amount: 8.4, trackingNumber: no, labelUrl: "", accountId: acct });
    d1._raw.exec(`UPDATE shipping_labels SET purchasedAt = '2025-03-05T18:00:00.000Z', accountId = ${acct} WHERE shippoTransactionId = '${tx}'`); await db.setTrackingNumbers(d1, [id], no); return q1("SELECT id FROM shipping_labels WHERE shippoTransactionId = ?", tx).id; };
  const L1 = await label("LB1", "tx1", "TRACK1"), refund = (id, labelId, x = {}) => act({ action: "setLabelRefunded", org: "club", orderId: id, labelId, ...x }), good = (id) => !q1("SELECT voidedAt v FROM shipping_labels WHERE id = ?", id).v;
  await act({ action: "importStatement", accountId: acct, lines: [{ date: "2025-03-06", description: "SHIPPO", amount: -8.4 }] });
  const ln = q1("SELECT id FROM statement_lines WHERE description = 'SHIPPO'").id;
  if (!n("SELECT COUNT(*) n FROM statement_matches WHERE lineId = ?", ln)) await act({ action: "matchStatementLine", lineId: ln, keys: ["postage:" + L1] });
  const logs = () => n("SELECT COUNT(*) n FROM audit_log WHERE action LIKE 'label.%'");
  r = await refund("LB1", L1); ok("matched to a bank line: refused, saying what to do", r.status === 409 && /Create…/.test(r.body.message) && good(L1) && logs() === 0, r.body);
  await act({ action: "unmatchStatementLine", lineId: ln }); d1._raw.exec(`INSERT INTO reconciliations (accountId, month, statementEndingBalanceCents, bookBalanceCents, reconciledAt) VALUES (${acct}, '2025-03', 0, 0, 'x')`);
  r = await refund("LB1", L1); ok("in a reconciled month: refused", r.status === 409 && good(L1), r.body);
  d1._raw.exec("DELETE FROM reconciliations"); await make("LB2", "2025-03-02T18:00:00.000Z"); await db.setTrackingNumbers(d1, ["LB2"], "TRACK1");
  r = await refund("LB1", L1); ok("neither: done, and the other order with that number is named", r.status === 200 && !good(L1) && (r.body.alsoOn || []).join() === "LB2", r.body);
  r = await refund("LB1", L1); ok("again: nothing changes, nothing named", r.status === 200 && r.body.changed === false && !(r.body.alsoOn || []).length, r.body);

  console.log("\n=== Bank lines, one at a time ===");
  const line = (day, amount, desc) => { d1._raw.run("INSERT INTO statement_lines (accountId, lineDate, description, amountCents, importedAt, importBatch, fingerprint) VALUES (?,?,?,?,?,?,?)", [acct, day, desc, amount, "x", "b", desc]); return n("SELECT MAX(id) n FROM statement_lines"); };
  const spend = async (day, amount) => { await act({ action: "saveExpense", expense: { date: day, description: "E", amount, categoryId: cat, accountId: acct } }); return n("SELECT MAX(id) n FROM expenses"); };
  const e1 = await spend("2025-04-01", 10), a = line("2025-04-02", -1000, "A"), b = line("2025-04-03", -1000, "B");
  let two = await Promise.all([a, b].map(l => act({ action: "matchStatementLine", lineId: l, keys: ["expense:" + e1] })));
  ok("one expense, two lines at once: one has it, the other is told in words", n("SELECT COUNT(*) n FROM statement_matches WHERE src = 'expense' AND srcId = ?", e1) === 1 && two.every(x => x.status < 500) && two.filter(x => x.status === 200).length === 1, two.map(x => [x.status, x.body.message]));
  const both = async (day, desc, other) => { const l = line(day, -2200, desc), was = n("SELECT COUNT(*) n FROM expenses"); const x = await Promise.all([act({ action: "createFromStatementLine", lineId: l, kind: "expense", categoryId: cat, description: desc }), act(other(l))]);
    return { l, made: n("SELECT COUNT(*) n FROM expenses") - was, matches: n("SELECT COUNT(*) n FROM statement_matches WHERE lineId = ?", l), ignored: !!q1("SELECT ignoredAt x FROM statement_lines WHERE id = ?", l).x, st: x.map(y => [y.status, y.body.message]) }; };
  r = await both("2025-05-04", "C", (l) => ({ action: "ignoreStatementLine", lineId: l, reason: "twice" }));
  ok("recorded and ignored at once: never both", r.st.every(x => x[0] < 500) && (r.ignored ? r.matches === 0 : r.matches === 1 && r.made === 1), r);
  await spend("2025-06-04", 22); r = await both("2025-06-04", "D", () => ({ action: "autoMatchStatement", accountId: acct, month: "2025-06" }));
  ok("recorded and matched on its own at once: the line has one match", r.matches === 1 && r.st.every(x => x[0] < 500), r);
  d1._raw.exec(`INSERT INTO global_settings (key, value) VALUES ('working:statementLine:${line("2025-07-04", -3300, "H")}', '${iso(0)} x')`); await spend("2025-07-04", 33); const held = n("SELECT MAX(id) n FROM statement_lines");
  await act({ action: "autoMatchStatement", accountId: acct, month: "2025-07" }); ok("a line someone is working on is left alone", n("SELECT COUNT(*) n FROM statement_matches WHERE lineId = ?", held) === 0);
  d1._raw.exec("DELETE FROM global_settings WHERE key LIKE 'working:%'"); r = await act({ action: "autoMatchStatement", accountId: acct, month: "2025-07" });
  ok("…and matched once they are done", n("SELECT COUNT(*) n FROM statement_matches WHERE lineId = ?", held) === 1 && r.status === 200, r.body);
  ok("nothing is left held", n("SELECT COUNT(*) n FROM global_settings WHERE key LIKE 'working:%'") === 0);

  console.log("\n=== Many products in one request ===");
  await db.createOrg(d1, { orgId: "two", subdomain: "two", name: "Two", ready: true });
  const list = (await act({ action: "listProducts", org: "club" })).body.products.filter(p => p.productId !== "dl"), copyRow = (p) => ({ fromProductId: p.productId, productId: p.productId, name: p.name, sub: p.sub || "", type: p.type, visible: true });
  r = await S.admin({ action: "copyProductsFromOrg", org: "two", fromOrg: "club", copyImages: true, products: list.map(copyRow) });
  ok(`${list.length} products copied to another shop: inside the budget (${r.trips})`, r.status === 200 && r.body.copied.length === list.length && r.trips <= BUDGET, [r.status, r.trips, r.body.message]);
  const links = (org) => n("SELECT COUNT(*) n FROM product_blank_links WHERE orgId = ?", org);
  ok("…with their sizes, prices, breaks and blanks", links("two") === links("club") && ["sizePricingCents", "flatPriceCents", "qtyBreaksJson", "garmentColorsJson", "customDesign", "personalizationPriceCents", "weightOz"].every(c =>
    JSON.stringify(d1.q(`SELECT productId, ${c} FROM products WHERE orgId = 'two' ORDER BY productId`)) === JSON.stringify(d1.q(`SELECT productId, ${c} FROM products WHERE orgId = 'club' AND productId <> 'dl' ORDER BY productId`))));
  ok("…and an entry in the log for each", n("SELECT COUNT(*) n FROM audit_log WHERE action = 'product.copied'") === list.length);
  await db.createOrg(d1, { orgId: "three", subdomain: "three", name: "Three", ready: true });
  d1._raw.exec("CREATE TRIGGER stop_it BEFORE INSERT ON products WHEN NEW.orgId = 'three' AND NEW.productId = 'p9' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const hush = console.error; console.error = () => {}; r = await act({ action: "copyProductsFromOrg", org: "three", fromOrg: "club", products: list.map(copyRow) }); console.error = hush;
  ok("one can't be written: none is", r.status >= 400 && n("SELECT COUNT(*) n FROM products WHERE orgId = 'three'") === 0 && links("three") === 0, [r.status, n("SELECT COUNT(*) n FROM products WHERE orgId = 'three'")]);
  d1._raw.exec("DROP TRIGGER stop_it");
  const ids = list.map(p => p.productId), now = iso(0), cols = d1.q("PRAGMA table_info(designs)").filter(c => c.notnull && c.dflt_value == null && !c.pk).map(c => c.name);
  const design = (org, name) => { const v = { orgId: org, name, createdAt: now, updatedAt: now }; const ks = [...new Set(["orgId", "name", ...cols])]; d1._raw.run(`INSERT INTO designs (${ks.join()}) VALUES (${ks.map(() => "?").join()})`, ks.map(k => v[k] != null ? v[k] : 0)); return n("SELECT MAX(id) n FROM designs"); };
  const D1 = design("club", "Crest"), D2 = design("two", "Other"); await db.setFeatures(d1, { ...(await db.getFeatures(d1)), production: true });
  r = await S.admin({ action: "applyDesignToProducts", org: "club", productIds: ids, kind: "design", id: D1, placement: "Left chest" });
  ok(`a design put on ${ids.length} products: inside the budget (${r.trips})`, r.status === 200 && r.body.applied.length === ids.length && r.trips <= BUDGET && n("SELECT COUNT(*) n FROM product_designs WHERE designId = ?", D1) === ids.length && n("SELECT COUNT(*) n FROM products WHERE designId = ?", D1) === ids.length, [r.status, r.trips, r.body]);
  r = await act({ action: "applyDesignToProducts", org: "club", productIds: ids, kind: "design", id: D1, placement: "Left chest" }); ok("again: unchanged", r.body.unchanged.length === ids.length && !r.body.applied.length);
  r = await act({ action: "applyDesignToProducts", org: "club", productIds: ids, kind: "design", id: D2, placement: "Back" }); ok("another shop's design: refused, nothing changed", r.status === 400 && n("SELECT COUNT(*) n FROM product_designs WHERE orgId = 'club'") === ids.length, r.body);
  const loc = q1("SELECT id FROM locations LIMIT 1") || { id: Number(await db.saveLocation(d1, { name: "Front", notes: "", sortOrder: 1 })) }, g = q1("SELECT id FROM graphics WHERE name = 'Mark 1'").id;
  r = await S.admin({ action: "applyDesignToProducts", org: "club", productIds: ids, kind: "transfer", id: g, locationId: loc.id });
  const has = n("SELECT COUNT(*) n FROM products WHERE orgId = 'club' AND fixedTransfersJson LIKE ?", `%"graphicId":${g}%`);
  ok(`a printed transfer likewise (${r.trips})`, r.status === 200 && r.trips <= BUDGET && r.body.applied.length + r.body.unchanged.length === ids.length && has === ids.length, [r.status, r.trips, r.body]);
  const fits = ids.filter((_, i) => i % 4 === 1);
  r = await S.admin({ action: "applyDesignToProducts", org: "club", productIds: ids, kind: "transfer", asOption: true, id: g, locationId: loc.id });
  ok(`…and as a choice, on those that offer choices (${r.trips})`, r.status === 200 && r.trips <= BUDGET && r.body.applied.length + r.body.unchanged.length === fits.length, [r.status, r.trips, r.body]);
  two = await Promise.all([1, 2].map(() => act({ action: "createBlank", name: "Example heavy tee", brand: "Example", sku: "EX900", sizes: [{ size: "M" }] })));
  ok("the same new blank from two people at once: one, and the other is told", n("SELECT COUNT(*) n FROM blanks WHERE sku = 'EX900'") === 1 && two.map(x => x.status).sort().join() === "200,409", two.map(x => [x.status, x.body.message]));

  console.log("\n=== A late delivery is its own order's ===");
  const buy = (q, ago, ref) => d1._raw.run("INSERT INTO inventory_movements (blankId, color, size, qtyDelta, unitCostCents, kind, vendorRef, occurredAt, createdAt) VALUES (503, '', 'OSFA', ?, 300, 'purchase', ?, ?, ?)", [q, ref, iso(ago), iso(ago)]);
  const restock = (q, ago, ref) => d1._raw.run("INSERT INTO blank_restock_orders (vendor, reference, linesJson, createdAt) VALUES ('Example Blanks Co', ?, ?, ?)", [ref, JSON.stringify([{ blankId: 503, color: "", size: "OSFA", qty: q }]), iso(ago)]);
  const o = S.order(0, { items: [S.line(3, 40)] }); d1._raw.exec("DELETE FROM rate_limits"); await S.shop(o, { warm: true }); d1._raw.exec("UPDATE order_items SET fromStock = 0"); await db.addOrderPayment(d1, o.orderId, 5000, "Cash", "", { method: "cash" });
  const coming = async () => { const x = (await db.getBlanksToOrder(d1)).suppliers.flatMap(v => v.rows).find(y => y && Number(y.blankId) === 503); return x ? Number(x.restockOnOrder) || 0 : null; };
  const reset = () => d1._raw.exec("DELETE FROM inventory_movements WHERE blankId = 503; DELETE FROM blank_restock_orders; UPDATE blank_sizes SET quantity = 0");
  reset(); restock(10, 50, "R1"); restock(10, 5, "R2"); buy(10, 1, "R1"); ok("R1, 50 days old, arrives: R2's 10 are still on their way", await coming() === 10, await coming());
  reset(); restock(10, 50, "R1"); restock(10, 5, "R2"); buy(4, 1, "R2"); ok("4 of R2 arrive: 6", await coming() === 6, await coming());
  reset(); restock(10, 50, "R1"); ok("R1 alone is no longer waited for", await coming() === 0, await coming());

  console.log("\n=== The accountant's figures, month by month ===");
  d1._raw.exec("DELETE FROM transfer_movements; DELETE FROM inventory_movements; DELETE FROM finished_goods_movements"); await db.setSaleDateBasis?.(d1, "shipped"); 
  const mv = (kind, q, day, id) => d1._raw.run("INSERT INTO transfer_movements (transferId, transferName, qtyDelta, unitCostCents, kind, orderId, itemId, occurredAt, createdAt) VALUES (1, 'S', ?, 50, ?, ?, ?, ?, 'x')", [q, kind, id || null, id ? q1("SELECT id FROM order_items WHERE orderId = ?", id).id : null, day + "T18:00:00.000Z"]);
  mv("purchase", 100, "2025-08-02"); await make("BK", "2025-08-10T18:00:00.000Z"); d1._raw.exec("UPDATE orders SET manufacturedAt = '2025-08-10T18:00:00.000Z', shippedAt = '2025-09-10T18:00:00.000Z', completedAt = '2025-09-10T18:00:00.000Z' WHERE orderId = 'BK'"); mv("consume", -8, "2025-08-10", "BK");
  for (const [from, to] of [["2025-08-01", "2025-08-31"], ["2025-09-01", "2025-09-30"], ["2025-08-01", "2025-09-30"]]) {
    const x = (await act({ action: "getAccountantExport", dateFrom: from, dateTo: to })).body, sum = (k) => x.summary.reduce((t, m) => t + cents(m[k] || 0), 0), g2 = (k) => x.inventoryGroups.reduce((t, y) => t + cents(y[k]), 0);
    ok(`${from.slice(5, 7)} to ${to.slice(5, 7)}: beginning + bought − cost of goods = ending`, g2("beginning") + sum("transferPurchases") + sum("purchases") + sum("inventoryCorrections") - sum("cogs") - sum("writeoffs") === g2("ending"), [g2("beginning"), sum("transferPurchases"), sum("cogs"), g2("ending"), x.inventoryGroups]);
  }
  console.log("\ntest657 finished: true");
  process.exit(process.exitCode || 0);
})().catch(e => { console.log("test657 crashed:", false); console.error(e); process.exit(1); });
