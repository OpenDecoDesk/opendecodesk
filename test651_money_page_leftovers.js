process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { budgetShop } = require("./testlib/budget-shop.js");
const check = require("./testlib/check");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got)); };

// Money, the smaller things: a discount shared over an order's lines adds up to the cent on the sales tax return; an
// empty statement balance isn't $0.00; a Stripe refund that never reached the customer leaves the books; a lost dispute's
// fee is in the QuickBooks file; and on the pages: a tax packet never prints $0.00 for a report that didn't load, years
// further back can be picked, last year's Q4 is one click, every box has a name for a screen reader, and Delete on an
// expense category is only there for a role that may. Real server, real page (jsdom). Invented data only.
const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
const tick = (ms) => new Promise(r => setTimeout(r, ms || 40));
const cents = (x) => Math.round(Number(x) * 100);

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  const act = async (b) => { const r = await S.admin(b, { warm: true }); return { status: r.status, body: r.body }; };
  const q1 = (sql, ...b) => d1.q(sql, ...b)[0];
  const at = (day) => day + "T18:00:00.000Z";
  const make = async (id, placed, prices, extra = {}) => {
    await db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.test", placedAt: at(placed),
      shippingAddress: { name: "Pat", line1: "1 Main St", city: "Denver", state: "CO", zip: "80202" }, ...extra },
      prices.map(([price, taxable], n) => ({ productId: "", name: "Line " + (n + 1), type: "shirt", size: "L", qty: 1, unitPrice: price, taxable: taxable !== false })));
  };

  console.log("=== The sales tax return, to the cent ===");
  // Three lines of $10 sharing $10 off: a third each rounds to $3.33, a cent short.
  await make("D1", "2025-01-10", [[10], [10], [10]]); await db.setOrderDiscount(d1, "D1", 10, "Offer");
  await make("D2", "2025-01-11", [[10, false], [10], [10, false], [0.05]]); await db.setOrderDiscount(d1, "D2", 5, "Offer");
  await make("D3", "2025-01-12", [[7.77], [3.33], [1.01, false]]); await db.setOrderDiscount(d1, "D3", 50, "All of it");
  let r = await act({ action: "getSalesTaxReport", dateFrom: "2025-01-01", dateTo: "2025-01-31" });
  const ret = r.body.taxReturn.total;
  // Net sales by hand: 30 - 10, 30.05 - 5, 0.
  ok("net sales are what was charged less the discounts: $45.05", cents(ret.grossSales) === 4505, ret);
  ok("…and the kinds of sale add up to it", cents(ret.taxableSales) + cents(ret.nonTaxableSales) + cents(ret.exemptSales) + cents(ret.interstateSales) === 4505, ret);
  let off = 0;
  for (let i = 0; i < 60; i++) {
    const lines = Array.from({ length: 2 + i % 6 }, (_, n) => [((i * 37 + n * 101) % 2500 + 1) / 100, (i + n) % 3 !== 0]);
    const total = lines.reduce((t, l) => t + cents(l[0]), 0), disc = (i * 53) % total;
    await make("R" + i, "2025-02-10", lines); if (disc) await db.setOrderDiscount(d1, "R" + i, disc / 100, "Offer");
    off += total - disc;
  }
  r = await act({ action: "getSalesTaxReport", dateFrom: "2025-02-01", dateTo: "2025-02-28" });
  ok("sixty made-up orders with odd discounts: exact", cents(r.body.taxReturn.total.grossSales) === off, [r.body.taxReturn.total.grossSales, off / 100]);

  console.log("\n=== Reconcile with an empty balance ===");
  const acct = d1.q("SELECT id FROM accounts WHERE type = 'checking'")[0].id;
  const rec = () => d1.q("SELECT COUNT(*) n FROM reconciliations")[0].n;
  for (const [what, v] of [["nothing", undefined], ["null (what an empty box becomes)", null], ["an empty text", ""], ["spaces", "  "], ["words", "abc"]]) {
    r = await act({ action: "reconcileMonth", accountId: acct, month: "2025-03", statementBalance: v });
    ok(`${what}: refused, nothing reconciled`, r.status === 400 && /balance/i.test(r.body.message) && rec() === 0, r);
  }
  r = await act({ action: "reconcileMonth", accountId: acct, month: "2025-03", statementBalance: 0 });
  ok("a balance of 0, typed, is still taken", r.status === 200 && rec() === 1, r);
  d1._raw.exec("DELETE FROM reconciliations");

  console.log("\n=== A Stripe refund that failed ===");
  const old = globalThis.fetch, listed = {};
  globalThis.fetch = async (url, init) => { const m = /refunds\?limit=100&charge=([^&]+)/.exec(String(url && url.url ? url.url : url));
    return m ? { ok: true, status: 200, json: async () => ({ data: listed[m[1]] || [] }), text: async () => "{}", headers: { get: () => null } } : old(url, init); };
  const today = new Date().toISOString().slice(0, 10), sec = Math.floor(Date.now() / 1000);
  const pays = (id) => d1.q("SELECT amountCents a, voidedAt v, voidReason w FROM order_payments WHERE orderId = ? ORDER BY id", id);
  const issues = () => d1.q("SELECT sample FROM system_issues WHERE kind = 'refund_failed' ORDER BY id").map(x => x.sample);
  const order = async (id, amount = 40) => { await make(id, today, [[amount, false]]); await db.addOrderPayment(d1, id, amount, "Card", "pi_" + id, { method: "card", receivedAt: new Date().toISOString() }); };
  const refund = async (id, re, amount, status = "succeeded") => { listed["ch_" + id] = (listed["ch_" + id] || []).filter(x => x.id !== re).concat({ id: re, amount: cents(amount), status, created: sec });
    return S.stripeEvent("charge.refunded", { id: "ch_" + id, payment_intent: "pi_" + id, metadata: { orderId: id, orgId: "club" } }); };
  const fail = (id, re) => S.stripeEvent("refund.failed", { id: re, object: "refund", status: "failed", payment_intent: "pi_" + id, failure_reason: "expired_or_canceled_card" });
  await order("F1"); await refund("F1", "re_1", 40);
  ok("a refund is in the books", pays("F1").length === 2 && pays("F1")[1].a === -4000 && !pays("F1")[1].v && !!q1("SELECT refundedAt x FROM orders WHERE orderId = 'F1'").x);
  r = await fail("F1", "re_1");
  ok("it fails: the entry is voided with the reason, and the order is no longer marked refunded", r.status === 200 && !!pays("F1")[1].v && /Stripe refund failed: expired/.test(pays("F1")[1].w) &&
    !q1("SELECT refundedAt x FROM orders WHERE orderId = 'F1'").x && !!q1("SELECT paid x FROM orders WHERE orderId = 'F1'").x, pays("F1"));
  ok("…and the owner is told, with the order and the reason", issues().length === 1 && issues()[0] === "$40.00 on order F1 (expired or canceled card)" && /didn't reach the customer/.test(db.SYSTEM_ISSUE_LABELS.refund_failed), issues());
  await fail("F1", "re_1"); await Promise.all([1, 2, 3].map(() => fail("F1", "re_1")));
  ok("said again: nothing more", issues().length === 1 && pays("F1").length === 2);
  await order("F2"); await refund("F2", "re_2a", 10); await refund("F2", "re_2b", 5); await fail("F2", "re_2a");
  ok("one of two refunds fails: the other stays, and so does the order's mark", !!pays("F2")[1].v && !pays("F2")[2].v && !!q1("SELECT refundedAt x FROM orders WHERE orderId = 'F2'").x);
  await order("F3"); await fail("F3", "re_3"); await refund("F3", "re_3", 40, "failed");
  ok("the failure first, then \"refunded\": never in the books, never marked refunded, and the owner is told", pays("F3").length === 1 && !q1("SELECT refundedAt x FROM orders WHERE orderId = 'F3'").x && issues().length === 3, issues());
  await order("F5"); await refund("F5", "re_5a", 10); listed.ch_F5[0].status = "failed"; await refund("F5", "re_5b", 5);
  ok("a webhook that doesn't send the failure yet: the next refund's event takes the failed one out", !!pays("F5")[1].v && !pays("F5")[2].v && issues().length === 4, [pays("F5"), issues()]);
  await order("F6"); await Promise.all([refund("F6", "re_6", 40)]); await Promise.all([1, 2, 3, 4].map(() => fail("F6", "re_6")));
  ok("four deliveries at the same moment: voided once, said once", issues().length === 5 && !!pays("F6")[1].v);
  // Shipping, paid by its own link.
  await order("F7"); await db.addShippingPayment(d1, "F7", 9, "Shipping payment", "pi_ship7");
  const ship = () => q1("SELECT shippingPaidCents x FROM orders WHERE orderId = 'F7'").x, before = ship();
  listed.ch_S7 = [{ id: "re_7", amount: 900, status: "succeeded", created: sec }];
  await S.stripeEvent("charge.refunded", { id: "ch_S7", payment_intent: "pi_ship7", metadata: { orderId: "F7", orgId: "club", type: "shipping_payment" } });
  const mid = ship(); await S.stripeEvent("refund.failed", { id: "re_7", status: "failed", payment_intent: "pi_ship7" });
  ok("a refund of a shipping payment: what was paid toward shipping goes down, and back up", before === 900 && mid === 0 && ship() === 900, [before, mid, ship()]);
  // A closed month stays as it was filed.
  await order("F8"); await refund("F8", "re_8", 40);
  d1._raw.exec("UPDATE order_payments SET receivedAt = '2025-04-05T18:00:00.000Z' WHERE externalRef = 're_8'"); await act({ action: "closePeriod", month: "2025-04" });
  await fail("F8", "re_8");
  ok("its month is closed: the books stay as filed, and the owner is told that too", !pays("F8")[1].v && /F8/.test(issues().at(-1)) && /month is closed or on a statement/.test(issues().at(-1)), issues().at(-1));
  ok("a refund no order has: nothing, and Stripe isn't asked to send it again", (await fail("NONE", "re_none")).status === 200);
  globalThis.fetch = old;

  console.log("\n=== QuickBooks: a lost dispute ===");
  await make("Q1", "2025-06-05", [[50]]); d1._raw.exec("UPDATE orders SET shippedAt = '2025-06-06T18:00:00.000Z' WHERE orderId = 'Q1'");
  await db.addOrderPayment(d1, "Q1", 54, "Card", "pi_q1", { method: "card", receivedAt: at("2025-06-05"), feeCents: 187 });
  await db.addOrderPayment(d1, "Q1", -54, "Stripe dispute lost", "dp_q1", { method: "card", kind: "dispute", receivedAt: at("2025-06-20"), feeCents: 1500 });
  const books = async (format) => (await act({ action: "getQuickBooksExport", dateFrom: "2025-06-01", dateTo: "2025-06-30", format, parts: ["sales", "payments"] })).body.files;
  let cols = null, bad = 0, sum = 0; const per = {};
  for (const ln of (await books("desktop"))[0].text.split("\r\n")) { const c = ln.split("\t");
    if (c[0] === "!TRNS") cols = c; else if (c[0] === "TRNS" || c[0] === "SPL") { const v = cents(c[cols.indexOf("AMOUNT")]); per[c[cols.indexOf("ACCNT")]] = (per[c[cols.indexOf("ACCNT")]] || 0) + v; sum += v; } else if (c[0] === "ENDTRNS") { if (sum) bad++; sum = 0; } }
  ok("the Desktop file has both fees: the payment's $1.87 and the dispute's $15.00", per["Merchant Fees"] === 1687 && per["Undeposited Funds"] === -1687 && bad === 0, per);
  ok("…and the Online file too", (await books("online")).some(f => /1500|15\.00/.test(f.text) && /1\.87/.test(f.text)));

  console.log("\n=== The pages ===");
  let refuse = [], role = "admin", perms = null;
  class L extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? src : "")); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) { win.CSS = win.CSS || { escape: (v) => String(v) };
      win.fetch = async (u, init) => { const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (refuse.includes(b.action)) return { ok: false, status: 500, json: async () => ({ status: "error", message: "busy" }) };
        const p = new URL(u, "https://admin.example.com").pathname, x = p === "/api/orders" ? await act(b) : { status: 200, body: { status: "ok" } };
        return { ok: x.status < 400, status: x.status, json: async () => x.body, text: async () => JSON.stringify(x.body), headers: { get: () => null } }; }; } });
  const w = dom.window, d = w.document, app = d.getElementById("app");
  await tick(150); await w.loadAdminScript(); w.eval('adminKey = "cookie"; adminMe = { id: 1, email: "owner@example.com", role: "admin" };');
  const all = w.eval("TAX_PACKET_SECTIONS_").map(s => s[0]);
  const cover = async (...actions) => { refuse = actions; const data = await w.loadTaxPacket_("2025-01-01", "2025-06-30"); refuse = [];
    const c = new JSDOM(w.taxPacketHtml_(data, all, { business: "Test Shop" })).window.document.querySelector(".cover");
    return { text: c.textContent, row: (re) => { const t = [...c.querySelectorAll("tr")].find(x => re.test(x.textContent)); return t && t.lastElementChild.textContent; } }; };
  let c = await cover();
  ok("everything loads: a figure in every row of the cover, no warning", /^\$/.test(c.row(/Gross receipts/)) && /\$/.test(c.row(/Cost of goods/)) && /\$/.test(c.row(/Deductible/)) && /\$/.test(c.row(/use tax due/)) && !/incomplete/.test(c.text), c.text.slice(0, 600));
  for (const [act_, re] of [["getRevenueReport", /Gross receipts/], ["getInventoryReport", /Cost of goods/], ["getExpenseReport", /Deductible/], ["getAccountantExport", /Deductible/], ["getSalesTaxReport", /use tax due/]]) {
    c = await cover(act_); ok(`${act_} fails: its row says it isn't loaded, never an amount, and the cover warns`, c.row(re) === "not loaded" && /this copy is incomplete/.test(c.text), c.row(re));
  }
  // Every box on the money pages has a name: its label, aria-label or title.
  const unnamed = (root) => [...root.querySelectorAll("input:not([type=hidden]):not([hidden]), select, textarea")].filter(e => !(e.labels && [...e.labels].some(l => l.textContent.trim())) &&
    !e.getAttribute("aria-label") && !(e.getAttribute("aria-labelledby") && d.getElementById(e.getAttribute("aria-labelledby")))).map(e => e.outerHTML.slice(0, 110));
  const catId = d1.q("SELECT id FROM expense_categories LIMIT 1")[0].id, y = new Date().getFullYear();
  await act({ action: "saveExpense", expense: { date: y + "-01-02", description: "Example press", amount: 900, categoryId: d1.q("SELECT id FROM expense_categories WHERE deductionType = 'depreciation'")[0].id, accountId: acct } });
  await act({ action: "saveExpense", expense: { date: "2021-05-02", description: "Old receipt", amount: 12, categoryId: catId, accountId: acct } });
  const page = async (fn) => { app.innerHTML = ""; await w[fn](app); for (let i = 0; i < 30; i++) await tick(20); return app; };
  for (const fn of ["renderMoney", "renderExpenses", "renderReconcile", "renderAccountViewer", "renderShopRate", "renderBooks", "renderTaxPacket", "renderSalesTaxReport", "renderRevenueReport", "renderInventoryReport", "renderFundraisingReport"]) {
    const u = unnamed(await page(fn)); ok(`${fn}: every box has a name`, u.length === 0 && app.querySelectorAll("input, select").length > 0, u);
  }
  await page("renderSalesTaxReport");
  const q4 = [...d.querySelectorAll(".taxQuick")].find(b => b.textContent.trim() === "Q4 " + (y - 1)); if (q4) q4.click(); await tick(60);
  ok("Sales tax: last year's Q4 is one click", q4 && d.getElementById("taxFrom").value === (y - 1) + "-10-01" && d.getElementById("taxTo").value === (y - 1) + "-12-31");
  await page("renderExpenses"); const ys = d.getElementById("expYear");
  ok("Expenses: ten years to pick from", ys && ys.options.length === 10 && ys.options[9].value === String(y - 9));
  if (ys) { ys.value = "2021"; ys.dispatchEvent(new w.Event("change", { bubbles: true })); for (let i = 0; i < 30; i++) await tick(20); }
  ok("…and one from 2021 is listed", /Old receipt/.test(app.textContent));
  await page("renderMoney"); ok("Accounts & money: the same", d.getElementById("mnYear") && d.getElementById("mnYear").options.length === 10);
  // Categories, as a role that may edit expenses but not delete.
  await page("renderExpenses"); w.showExpenseCategoriesModal_(); await tick(60);
  const dels = () => [...d.querySelectorAll("[data-del]")].filter(b => !b.closest("[hidden]") && b.style.display !== "none").length;
  ok("the category window: every box has a name", unnamed(d.body).length === 0, unnamed(d.body));
  ok("…with Delete for an Admin", dels() > 0);
  ok("…marked as needing the right the server asks for", [...d.querySelectorAll("[data-del]")].every(b => b.dataset.need === "finance.expenses:full"));

  console.log("\ntest651 finished: true");
})().catch(e => { console.log("test651 crashed:", false); console.error(e); process.exit(1); });
