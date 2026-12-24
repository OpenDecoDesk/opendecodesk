process.env.TZ = "UTC";
const fs = require("fs"), os = require("os"), path = require("path");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");
const check = require("./testlib/check");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got).slice(0, 700)); };

// What happens between two steps, or when one of them fails: an ignored bank line is never matched too, a payout matched
// to its orders doesn't count their card fees again, a refund that failed is told once, the downloads email is sent once
// and in the end, a late delivery with a number used twice, blanks that only look alike, a Start fresh that was cut off.
(async () => {
  const S = await budgetShop({ products: 8 }), { d1, db, env } = S;
  const act = async (b) => { const r = await S.admin(b, { warm: true }); return { status: r.status, body: r.body, trips: r.trips }; };
  const all = (sql, ...b) => d1.q(sql, ...b), q1 = (sql, ...b) => all(sql, ...b)[0], n = (sql, ...b) => Number(q1(sql, ...b).n), iso = (days) => new Date(Date.now() - days * 864e5).toISOString();
  // f runs right before the first statement that matches `re` (it may make that statement fail by answering "fail").
  let hook = null; const prepare = d1.prepare;
  d1.prepare = (sql) => { const st = prepare.call(d1, sql), wrap = (x) => { for (const k of ["run", "first", "all"]) { const o = x[k]; x[k] = async (...a) => {
    if (hook && hook.re.test(sql)) { const h = hook; if (!h.stays) hook = null; if (await h.f() === "fail") throw new Error("D1 busy"); } return o.apply(x, a); }; } return x; };
    const bind = st.bind; st.bind = (...v) => wrap(bind(...v)); return wrap(st); };
  let r;

  console.log("=== Numbers are bound as on Cloudflare ===");
  ok("5 is a REAL: a key made of it in SQL would be 'x:5.0'", q1("SELECT typeof(?) t, 'x:' || ? k", 5, 5).t === "real" && q1("SELECT 'x:' || ? k", 5).k === "x:5.0");

  console.log("\n=== Bank lines ===");
  const acct = q1("SELECT id FROM accounts WHERE type = 'checking'").id, cat = q1("SELECT id FROM expense_categories LIMIT 1").id;
  d1._raw.exec("UPDATE accounts SET openingDate = '2025-01-01'");
  const line = (day, cents, desc) => { d1._raw.run("INSERT INTO statement_lines (accountId, lineDate, description, amountCents, importedAt, importBatch, fingerprint) VALUES (?, ?, ?, ?, 'x', 'b', ?)", [acct, day, desc, cents, desc]); return n("SELECT MAX(id) n FROM statement_lines"); };
  const spend = async (date, amount) => { await act({ action: "saveExpense", expense: { date, description: "Thread", amount, categoryId: cat, accountId: acct } }); return n("SELECT MAX(id) n FROM expenses"); };
  const matches = (l) => n("SELECT COUNT(*) n FROM statement_matches WHERE lineId = ?", l), rec = async (month) => (await act({ action: "getReconciliation", accountId: acct, month })).body;
  const e1 = await spend("2025-05-04", 22), l1 = line("2025-05-05", -2200, "A"); let auto = null;
  hook = { re: /UPDATE statement_lines SET ignoredAt = \?/, f: async () => { auto = (await act({ action: "autoMatchStatement", accountId: acct, month: "2025-05" })).body.matched; } };
  r = await act({ action: "ignoreStatementLine", lineId: l1, reason: "Twice" });
  const m5 = await rec("2025-05");
  ok("ignored while Match automatically runs: ignored, not matched too", r.status === 200 && auto === 0 && matches(l1) === 0 && m5.lines[0].status === "ignored", { auto, m: matches(l1) });
  r = await act({ action: "matchStatementLine", lineId: l1, keys: ["expense:" + e1] });
  ok("an ignored line isn't matched by a page that doesn't know: it says why", r.status === 400 && /set to be ignored/.test(r.body.message) && matches(l1) === 0, r.body);
  await act({ action: "ignoreStatementLine", lineId: l1, reason: null }); r = await act({ action: "matchStatementLine", lineId: l1, keys: ["expense:" + e1] });
  ok("no longer ignored: it is matched", r.status === 200 && matches(l1) === 1, r.body);

  console.log("\n=== A label refunded as its charge is matched ===");
  const make = (id, at, price = 50, extra = {}) => db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: at }, [{ productId: "", name: "Line", type: "shirt", size: "L", qty: 1, unitPrice: price, taxable: false, ...extra }]);
  await make("LA", "2025-05-01T18:00:00.000Z"); await db.recordShippingLabel(d1, { orderId: "LA", shippoTransactionId: "ta", carrier: "USPS", service: "G", amount: 8.4, trackingNumber: "TT1", labelUrl: "" });
  const lab = q1("SELECT id FROM shipping_labels").id; d1._raw.exec(`UPDATE shipping_labels SET accountId = ${acct}, purchasedAt = '2025-05-06T18:00:00.000Z'`);
  for (const id of ["LB", "LV", "LT"]) { await make(id, "2025-05-01T18:00:00.000Z"); await db.setTrackingNumbers(d1, [id], "TT1"); }
  await db.voidOrder(d1, "LV", "x"); d1._raw.exec("UPDATE orders SET isTest = 1 WHERE orderId = 'LT'");
  const l2 = line("2025-05-07", -840, "SHIPPO"), batch = d1.batch;
  d1.batch = async (s) => { if (/UPDATE shipping_labels SET voidedAt = \?/.test(s[0]._sql)) { d1.batch = batch; await act({ action: "matchStatementLine", lineId: l2, keys: ["postage:" + lab] }); } return batch.call(d1, s); };
  r = await act({ action: "setLabelRefunded", org: "club", orderId: "LA", labelId: lab }); d1.batch = batch;
  ok("the label stays, and its line stays matched", !q1("SELECT voidedAt v FROM shipping_labels").v && matches(l2) === 1 && r.body.changed === false, r.body);
  await act({ action: "unmatchStatementLine", lineId: l2 }); r = await act({ action: "setLabelRefunded", org: "club", orderId: "LA", labelId: lab });
  ok("refunded: only the other live order with the number is named, no voided or test one", r.body.changed === true && JSON.stringify(r.body.alsoOn) === '["LB"]', r.body);

  console.log("\n=== Card fees in QuickBooks ===");
  const span = { dateFrom: "2025-06-01", dateTo: "2025-06-30" };
  const pay = (id, day, amt, method, fee, ref, kind) => db.addOrderPayment(d1, id, amt, "", ref, { method, feeCents: fee, receivedAt: day + "T18:00:00.000Z", ...(kind ? { kind } : {}) });
  const iif = async () => { const x = await act({ action: "getQuickBooksExport", ...span, format: "desktop", parts: ["sales", "payments", "expenses", "deposits"] }), by = {}; let cols = {};
    for (const row of x.body.files.map(f => f.text).join("\n").split(/\r?\n/)) { const f = row.split("\t"); if (f[0][0] === "!") cols[f[0].slice(1)] = f; else if (cols[f[0]] && f[0] !== "ENDTRNS") { const at = (c) => cols[f[0]].indexOf(c), a = f[at("ACCNT")]; by[a] = (by[a] || 0) + Math.round(Number(f[at("AMOUNT")]) * 100); } } return by; };
  for (const [id, day] of [["C1", "2025-06-02"], ["C2", "2025-06-03"]]) { await make(id, day + "T18:00:00.000Z"); await pay(id, day, 54, "card", 187, "pi_" + id.toLowerCase()); }
  ok("two card payments: their fees once", (await iif())["Merchant Fees"] === 374);
  const l3 = line("2025-06-06", 10800 - 374, "STRIPE"); r = await act({ action: "createFromStatementLine", lineId: l3, kind: "deposit", paymentIds: all("SELECT id FROM order_payments WHERE orderId IN ('C1', 'C2')").map(x => x.id) });
  let by = await iif(); ok("the payout matched to its orders: still once, and the bank gets what came", r.status === 200 && by["Merchant Fees"] === 374 && by["Business checking"] === 10426, [r.body.message, by]);
  await pay("C2", "2025-06-09", -54, "card", 0, "re_c2", "refund"); await db.voidOrder(d1, "C2", "x"); by = await iif(); ok("one order refunded and voided: its fee once", by["Merchant Fees"] === 374, by);
  await make("V1", "2025-06-10T18:00:00.000Z"); await pay("V1", "2025-06-10", 54, "venmo", 103, "v1"); const vid = n("SELECT MAX(id) n FROM order_payments"), l4 = line("2025-06-12", 5400 - 103, "VENMO");
  r = await act({ action: "createFromStatementLine", lineId: l4, kind: "deposit", paymentIds: [vid] }); by = await iif(); ok("Venmo's fee is with its cash-out, as before", r.status === 200 && by["Merchant Fees"] === 374 + 103, [r.body.message, by]);

  console.log("\n=== Refunds that fail ===");
  const net = globalThis.fetch, listed = {}; let listHook = null;
  globalThis.fetch = async (url, init) => { const u = String(url && url.url ? url.url : url), give = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o), headers: { get: () => null } });
    const m = /refunds\?limit=100&charge=ch_([^&]+)/.exec(u); if (m) { const data = JSON.parse(JSON.stringify(listed[m[1]] || [])); if (listHook) { const h = listHook; listHook = null; await h(); } return give({ data, has_more: false }); } return net(url, init); };
  const told = (id) => all("SELECT sample s FROM system_issues WHERE kind = 'refund_failed'").filter(x => x.s.includes("order " + id)).length, refundedAt = (id) => q1("SELECT refundedAt x FROM orders WHERE orderId = ?", id).x;
  const meta = (id) => ({ metadata: { orderId: id, orgId: "club" }, payment_intent: "pi_" + id }), paid = async (id) => { await make(id, iso(1), 40); await db.addOrderPayment(d1, id, 40, "Card", "pi_" + id, { method: "card", receivedAt: iso(1) }); };
  const refunded = (id) => S.stripeEvent("charge.refunded", { id: "ch_" + id, ...meta(id) }), failed = (id) => S.stripeEvent("refund.failed", { id: "re_" + id, status: "failed", amount: 4000, ...meta(id) });
  const list = (id, status) => { listed[id] = [{ id: "re_" + id, amount: 4000, status, created: Math.floor(Date.now() / 1000), ...meta(id) }]; };
  const out = (id) => all("SELECT voidedAt v FROM order_payments WHERE orderId = ? AND kind = 'refund'", id).every(x => x.v);
  await paid("RB"); list("RB", "succeeded"); listHook = () => failed("RB"); await refunded("RB"); ok("failed while it was being recorded: out of the books, told once", out("RB") && told("RB") === 1 && !refundedAt("RB"), told("RB"));
  await paid("RD"); list("RD", "succeeded"); hook = { re: /UPDATE orders SET refundedAt=\?/, f: () => failed("RD") }; await refunded("RD");
  ok("failed just before the order is marked refunded: it isn't marked", out("RD") && told("RD") === 1 && !refundedAt("RD"), refundedAt("RD"));
  ok("…and the customer isn't told of a refund", !S.mail.some(m => /refund/i.test(JSON.stringify(m)) && JSON.stringify(m).includes("RD")));
  await paid("RG"); list("RG", "succeeded"); await Promise.all([refunded("RG"), failed("RG")]); await failed("RG"); await refunded("RG"); ok("both events at once, and again: told once", told("RG") === 1 && out("RG"), told("RG"));
  await paid("RK"); const b2 = d1.batch; d1.batch = async (s) => { if (s.some(x => /system_issues/.test(x._sql))) { d1.batch = b2; throw new Error("D1 busy"); } return b2.call(d1, s); };
  r = await failed("RK"); const first = told("RK"); await failed("RK"); ok("the database busy as the owner is told: Stripe is asked to send it again, and then it is told", r.status === 500 && first === 0 && told("RK") === 1, [r.status, first, told("RK")]);
  await paid("RM"); list("RM", "succeeded"); await refunded("RM"); ok("a refund that went through is recorded, and the order marked", !out("RM") && !!refundedAt("RM") && told("RM") === 0);
  await paid("RO"); await db.addOrderPayment(d1, "RO", -40, "Stripe refund", "re_RO", { method: "card", kind: "refund" }); d1._raw.exec(`UPDATE order_payments SET voidedAt = '${iso(9)}', voidReason = 'Stripe refund failed' WHERE externalRef = 're_RO'`);
  listed.RO = [{ id: "re_RO2", amount: 4000, status: "succeeded", created: Math.floor(Date.now() / 1000), ...meta("RO") }, { id: "re_RO", amount: 4000, status: "failed", created: 1, ...meta("RO") }];
  await refunded("RO"); ok("refunded again after one that failed last week: that one isn't told again", told("RO") === 0 && !!refundedAt("RO") && all("SELECT 1 x FROM order_payments WHERE orderId = 'RO' AND voidedAt IS NULL").length === 2, told("RO"));
  globalThis.fetch = net;

  console.log("\n=== The downloads email ===");
  const dig = await import("./functions/_lib/digital.js"), sent = []; let mailUp = true, mailHook = null;
  globalThis.fetch = async (u, i) => { if (!String(u).startsWith("https://api.resend.com/")) return net(u, i); if (mailHook) { const h = mailHook; mailHook = null; await h(); } if (!mailUp) return { ok: false, status: 500, json: async () => ({}), text: async () => "no" };
    sent.push(i.body); return { ok: true, status: 200, json: async () => ({ id: "x" }), text: async () => "{}" }; };
  const mailEnv = { CF_EMAIL_API_TOKEN: "", CF_ACCOUNT_ID: "", RESEND_API_KEY: "re_example", EMAIL_FROM: "orders@example.com" }, renv = { ...env, DB: d1, ...mailEnv }; Object.assign(S.env, mailEnv);
  await db.createProduct(d1, "club", { productId: "dl", type: "other", name: "File", pricingMode: "flat", flatPrice: 12, visible: true, digital: true, digitalDelivery: { attach: true } });
  await db.addProductFile(d1, "club", "dl", { fileKey: "digital/dl.pdf", fileName: "design.pdf", fileExt: "pdf", bytes: 90 });
  const buy = async (id, isPaid = true, at = iso(0)) => { await make(id, at, 12, { productId: "dl", name: "File", type: "other", size: "", digital: true }); if (isPaid) await db.addOrderPayment(d1, id, 50, "", "", { method: "check" }); };
  const links = () => sent.map(b => (/t=([0-9a-f]{64})/.exec(b) || [])[1]).filter(Boolean), at = (id) => q1("SELECT downloadsEmailedAt a FROM orders WHERE orderId = ?", id).a;
  await buy("D1"); let again = null; mailHook = async () => { again = dig.deliverOrderDownloads(renv, "D1", { resend: true }); await new Promise(go => setTimeout(go, 50)); };
  await dig.deliverOrderDownloads(renv, "D1"); await again; const now = (await dig.downloadLink(renv, "D1", "club")).split("t=")[1];
  ok("Resend while the first is on its way: it waits, and its own link is the one that works", links().length === 2 && links()[1] === now && links()[0] !== now, links());
  sent.length = 0; await buy("D2"); hook = { re: /SET downloadsEmailedAt/, stays: true, f: () => "fail" }; for (let i = 0; i < 3; i++) await dig.deliverOrderDownloads(renv, "D2"); hook = null;
  ok("sent, but the order couldn't be marked: not sent again right away", links().length === 1 && !at("D2"), links().length);
  sent.length = 0; await buy("D3", false); mailUp = false;
  const event = () => S.stripeEvent("checkout.session.completed", { id: "cs_1", payment_status: "paid", amount_total: 1296, payment_intent: "pi_d3", metadata: { orderId: "D3", orgId: "club" } });
  await event(); const none = links().length; mailUp = true; await event(); for (let i = 0; i < 40 && !at("D3"); i++) await new Promise(go => setTimeout(go, 25));
  ok("the email service was down as it was paid: Stripe's next try sends it", none === 0 && links().length === 1 && !!at("D3"), [none, links().length]); await event(); await new Promise(go => setTimeout(go, 100)); ok("…once", links().length === 1);
  // Afterwards: the scheduled runs try the ones that never went, each a few times, longer apart each time.
  await db.createProduct(d1, "club", { productId: "nofile", type: "other", name: "No file", pricingMode: "flat", flatPrice: 12, visible: true, digital: true });
  await db.createProduct(d1, "club", { productId: "quiet", type: "other", name: "Quiet", pricingMode: "flat", flatPrice: 12, visible: true, digital: true, digitalDelivery: { email: false } }); await db.addProductFile(d1, "club", "quiet", { fileKey: "digital/q.pdf", fileName: "q.pdf", fileExt: "pdf", bytes: 90 });
  await db.createProduct(d1, "club", { productId: "poster", type: "other", name: "Poster", pricingMode: "flat", flatPrice: 12, visible: true });
  const paidOn = (id, days) => d1._raw.exec(`UPDATE orders SET paidAt = '${iso(days)}' WHERE orderId = '${id}'`), old = async (id, days, productId = "dl") => { await make(id, iso(days), 12, { productId, name: "File", type: "other", size: "", digital: productId !== "poster" }); await db.addOrderPayment(d1, id, 50, "", "", { method: "check" }); paidOn(id, days); };
  d1._raw.exec(`UPDATE orders SET downloadsEmailedAt = 'x'; UPDATE product_files SET createdAt = '${iso(90)}'`);
  await old("X-REFUND", 1); await db.addOrderPayment(d1, "X-REFUND", -50, "", "", { method: "cash", kind: "refund" }); await old("X-LOST", 1); d1._raw.exec("UPDATE orders SET disputeStatus = 'lost' WHERE orderId = 'X-LOST'"); await old("X-ETSY", 1); d1._raw.exec("UPDATE orders SET source = 'etsy' WHERE orderId = 'X-ETSY'");
  await old("X-NOFILE", 1, "nofile"); await old("X-QUIET", 1, "quiet"); await old("X-LONG", 30); await buy("X-UNPAID", false, iso(1)); await buy("X-NOW");
  d1._raw.exec("UPDATE orders SET paid = 1 WHERE orderId = 'X-REFUND'");
  await old("X-POSTER", 4, "poster"); d1._raw.exec("UPDATE products SET digital = 1 WHERE productId = 'poster'"); await db.addProductFile(d1, "club", "poster", { fileKey: "digital/p.pdf", fileName: "p.pdf", fileExt: "pdf", bytes: 90 });
  await old("BAD", 3); await old("GOOD", 2); await old("LATE", 1); d1._raw.exec(`UPDATE orders SET placedAt = '${iso(20)}' WHERE orderId = 'LATE'`);
  const send = globalThis.fetch, to = () => sent.map(b => (/Your downloads \S+ ([A-Z-]+)/.exec(b) || [])[1]).filter(Boolean).sort().join(); let clock = Date.now(), badTries = 0;
  globalThis.fetch = async (u, i) => { if (/BAD/.test((i && i.body) || "")) { badTries++; return { ok: false, status: 422, json: async () => ({}), text: async () => "no" }; } return send(u, i); };
  sent.length = 0; const quietly = async (f) => { const e = console.error; console.error = () => {}; try { return await f(); } finally { console.error = e; } }, missed = () => quietly(() => dig.sendMissedDownloads(renv, { now: new Date(clock) }));
  r = await missed(); ok("sent later: only orders still owed their files (not refunded, disputed, imported, unpaid, just paid, long ago, with no file, with no email wanted, or for a product that got its files since)", to() === "GOOD,LATE" && r.sent === 2 && r.tried === 3, [to(), r]);
  r = await missed(); ok("asked again right away: nothing is sent twice, and the one refused waits", r.tried === 0 && links().length === 2, r);
  for (let h = 0; h < 48; h++) { clock += 3600000; await missed(); } ok("the one refused is tried 5 times in all, then the owner is told, once", badTries === 5 && all("SELECT sample s FROM system_issues WHERE kind = 'downloads_email_failed'").map(x => x.s).join() === "Order BAD", badTries);
  globalThis.fetch = send;

  console.log("\n=== The scheduled runs, on the free plan ===");
  const W = await import("./src/worker.js"), DAY = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z"); d1._raw.exec("UPDATE orders SET downloadsEmailedAt = 'x'; DELETE FROM system_issues; DELETE FROM global_settings WHERE key = 'downloadsRetried'");
  for (const id of ["MA", "MB", "MC"]) await old(id, 1); let used = 0, most = 0, refused = 0;
  const count = (st) => ({ _sql: st._sql, _params: st._params, _st: st, bind: (...v) => count(st.bind(...v)), ...Object.fromEntries(["run", "first", "all"].map(k => [k, async (...a) => { if (++used > 50) { refused++; throw new Error("Too many API requests"); } return st[k](...a); }])) });
  const capped = { prepare: (q) => count(d1.prepare(q)), batch: async (l) => { if (++used > 50) { refused++; throw new Error("Too many API requests"); } return d1.batch(l.map(x => x._st || x)); } };
  const senv = { ...S.env, ...mailEnv, DB: capped, OWNER_EMAIL: "owner@example.com", SIGNING_SECRET: "test-secret-0123456789", TIMEZONE: "UTC", ROOT_DOMAIN: "shop.example" }; sent.length = 0; let campaigns = 0, housekeeping = null;
  await quietly(async () => { const log = console.log; console.log = () => {}; try { for (let h = 0; h < 24; h++) { used = 0; const x = await W.handleScheduled({ cron: "0 * * * *", scheduledTime: DAY + h * 3600000 }, senv); most = Math.max(most, used); if (x.campaigns) campaigns++; if (x.housekeeping) housekeeping = x.housekeeping; } } finally { console.log = log; } });
  const gone = links().length; ok("three missed emails go within the day, one to an hour, each once", gone === 3 && to() === "MA,MB,MC" && ["MA", "MB", "MC"].every(at), [gone, to()]);
  ok("no run goes past 50 queries, the daily clean-up does all it has to, and campaigns keep their hours", refused === 0 && most <= 50 && housekeeping && !Object.values(housekeeping).some(x => x && x.error) && campaigns >= 18, [most, refused, campaigns]);
  globalThis.fetch = net;

  console.log("\n=== The news box, when the database was busy ===");
  const o = S.order(0, { items: [S.line(3, 1)], contact: "cut@example.com", marketingOptIn: false, marketingLeft: true }), b3 = d1.batch, off = () => !!q1("SELECT 1 x FROM marketing_optouts WHERE email = 'cut@example.com'");
  d1.batch = async (s) => { if (s.some(x => /marketing_optouts/.test(x._sql))) throw new Error("D1 busy"); return b3.call(d1, s); }; d1._raw.exec("DELETE FROM rate_limits");
  const quiet = console.error; console.error = () => {}; r = await S.shop(o, { warm: true }); console.error = quiet; d1.batch = b3; const before = off();
  const r2 = await S.shop(o, { warm: true }); ok("the order goes through; sent again, the choice is saved", r.status === 200 && !before && r2.status === 200 && off(), [r.status, before, r2.status]);

  console.log("\n=== On its way ===");
  const deliver = (k, ago, ref) => d1._raw.run("INSERT INTO inventory_movements (blankId, color, size, qtyDelta, unitCostCents, kind, vendorRef, occurredAt, createdAt) VALUES (503, '', 'OSFA', ?, 300, 'purchase', ?, ?, ?)", [k, ref, iso(ago), iso(ago)]);
  const restock = (k, ago, ref) => d1._raw.run("INSERT INTO blank_restock_orders (vendor, reference, linesJson, createdAt) VALUES ('Example Blanks Co', ?, ?, ?)", [ref, JSON.stringify([{ blankId: 503, color: "", size: "OSFA", qty: k }]), iso(ago)]);
  const so = S.order(1, { items: [S.line(3, 40)] }); await S.shop(so, { warm: true }); d1._raw.exec("UPDATE order_items SET fromStock = 0"); await db.addOrderPayment(d1, so.orderId, 5000, "Cash", "", { method: "cash" });
  const coming = async (f) => { d1._raw.exec("DELETE FROM inventory_movements WHERE blankId = 503; DELETE FROM blank_restock_orders"); f(); const x = (await db.getBlanksToOrder(d1)).suppliers.flatMap(v => v.rows).find(y => y && Number(y.blankId) === 503); return x ? Number(x.restockOnOrder) || 0 : null; };
  ok("a number used again: what comes in is the newer order's", await coming(() => { restock(10, 50, "R1"); restock(10, 5, "R1"); deliver(10, 1, "R1"); }) === 0);
  ok("an older order's late delivery is its own, however its number is typed", await coming(() => { restock(10, 50, "PO-7"); restock(10, 5, "PO-8"); deliver(10, 1, " po-7 "); }) === 10);

  console.log("\n=== Blanks that look alike ===");
  const cb = async (x) => (await act({ action: "createBlank", sizes: [{ size: "M" }], ...x })).status, two = async (a, b) => [await cb(a), await cb(b)].join();
  ok("the same name from two suppliers, in two colors, in two categories, or with no name: all made", await two({ name: "Black tee", vendor: "Example Blanks Co" }, { name: "Black tee", vendor: "Sample Supply" }) === "200,200"
    && await two({ name: "Tee", sku: "G5", color: "Red" }, { name: "Tee", sku: "G5", color: "Blue" }) === "200,200" && await two({ name: "Cap", productType: "hat" }, { name: "Cap", productType: "shirt" }) === "200,200" && await two({ name: "", brand: "B" }, { name: "", brand: "B" }) === "200,200");
  ok("the same one twice, but for a capital and a space: the second is refused", await two({ name: "Heavy tee", sku: "G6" }, { name: "Heavy Tee ", sku: "g6" }) === "200,409");
  await db.setBlankArchived(d1, n("SELECT MAX(id) n FROM blanks"), true); ok("archived a moment ago: it can be made again", await cb({ name: "Heavy tee", sku: "G6" }) === 200);

  console.log("\n=== Copied by two at once ===");
  await db.createOrg(d1, { orgId: "two", subdomain: "two", name: "Two", ready: true }); const ps = (await db.getProductsByOrg(d1, "club", false)).filter(p => !p.digital).slice(0, 4).map(p => ({ fromProductId: p.productId, productId: p.productId, name: p.name, sub: "", type: p.type, visible: true }));
  const both = await Promise.all([1, 2].map(() => S.admin({ action: "copyProductsFromOrg", org: "two", fromOrg: "club", products: ps }, { warm: true })));
  ok("one copies them, the other is told in words", both.filter(x => x.status === 200).length === 1 && both.every(x => x.status === 200 || (x.status < 500 && !/UNIQUE|D1/.test(x.body.message))) && n("SELECT COUNT(*) n FROM products WHERE orgId = 'two'") === ps.length, both.map(x => [x.status, x.body.message]));

  console.log("\n=== The desktop program: Start fresh cut off, saved secrets ===");
  const server = require("./desktop/server.js"), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odd-658-")), put = (f, x) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, x); };
  let shut = null; const enc = (x) => "P:" + Buffer.from(x).toString("base64"), crypt = { protect: enc, unprotect: (x) => { if (shut && (shut === true || x === shut) || !String(x).startsWith("P:")) throw new Error("locked"); return Buffer.from(String(x).slice(2), "base64").toString(); } };
  const had = { PASSWORD_PEPPER: "a1".repeat(32), PROXY_ADMIN_PASSPHRASE: "b2".repeat(32), VENDOR_CREDENTIALS_KEY: "c3".repeat(32), SIGNING_SECRET: "d4".repeat(32), RECOVERY_KEY: "ABCDE", SHIPPO_API_KEY: "shippo_test_example", SMTP_PASSWORD: "example" };
  const BACKUP = "/backups/before-wipe-2026-12-24_10-00-00/d1/db.sqlite", folder = (name) => { const d = path.join(tmp, name); put(d + "/state/d1/db.sqlite", "data"); put(d + BACKUP, "kept"); put(d + "/desktop.json", JSON.stringify({ port: 1, smtp: { host: "mail.example.com", user: "u" }, secretsProtected: enc(JSON.stringify(had)) })); return d; };
  const cut = (d, opts, at) => { let c = 0; try { server.wipeData(d, { ...opts, ...crypt, rm: (...a) => { if (++c === at) throw new Error("power cut"); fs.rmSync(...a); } }); } catch (e) {} }, cfg = (d) => JSON.parse(fs.readFileSync(d + "/desktop.json", "utf8"));
  let d = folder("damaged"); cut(d, { keepPasswords: true }, 4); fs.writeFileSync(d + "/desktop.json", ""); for (const f of fs.readdirSync(d)) if (/^desktop.*(copy|bak|2)/i.test(f)) fs.rmSync(path.join(d, f)); server.finishWipe(d, crypt);
  ok("its settings file damaged by the power cut: the backup made first stays", fs.existsSync(d + BACKUP) && !fs.existsSync(d + "/state"));
  d = folder("unread"); cut(d, {}, 2); const note = d + "/wipe-unfinished.json", text = fs.readFileSync(note); fs.rmSync(note); fs.mkdirSync(note); let threw = false; try { server.finishWipe(d, crypt); } catch (e) { threw = true; }
  fs.rmdirSync(note); ok("its note can't be read: the program doesn't open, so nothing new is entered to be wiped later", threw);
  fs.writeFileSync(note, "{half"); server.finishWipe(d, crypt); ok("its note damaged: finished, and the backups made by Start fresh stay", !fs.existsSync(note) && fs.existsSync(d + BACKUP) && text.length > 0);
  const back = (dir) => { shut = null; const c = cfg(dir), secrets = JSON.parse(crypt.unprotect(c.secretsProtected)); return server.takeBackUnread_(c, secrets, { ...crypt, log: () => {} }).secrets; };
  const resetUnread = (name) => { const dir = folder(name), was = cfg(dir).secretsProtected; shut = true; server.resetSignIn(dir, crypt); shut = was; return dir; };
  d = resetUnread("plain"); let s = back(d); ok("sign-in reset while the keychain was locked: the Shippo key and mailbox password come back", s.SHIPPO_API_KEY === had.SHIPPO_API_KEY && s.SMTP_PASSWORD === had.SMTP_PASSWORD);
  d = resetUnread("removed"); server.setShippoKey(d, "shippo_test_new", crypt); server.setShippoKey(d, "", crypt); s = back(d); ok("…not the key that was removed since", !s.SHIPPO_API_KEY && s.SMTP_PASSWORD === had.SMTP_PASSWORD);
  d = resetUnread("mailbox"); server.setSmtp(d, null, "", crypt); s = back(d); ok("…nor the password of a mailbox turned off since", !s.SMTP_PASSWORD && s.SHIPPO_API_KEY === had.SHIPPO_API_KEY);
  d = resetUnread("fresh"); server.wipeData(d, { keepPasswords: true, ...crypt }); s = back(d); ok("…nor anything after Start fresh, but the backups made with them open here", !s.SHIPPO_API_KEY && !s.SMTP_PASSWORD && (s.EARLIER_SECRETS || []).some(x => x.PASSWORD_PEPPER === had.PASSWORD_PEPPER));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exit(1); });
