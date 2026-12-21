// A varied, invented order history for the speed tests (test580-586): three shops, every stage and payment state, and
// what the reports read. The same `seed` always gives the same data. Also the real db.js (loadDb, whose `edit` can put
// back how a query was written before, to compare answers) and a database that notes its statements (watch).
const fs = require("fs");
const path = require("path");
const { createD1 } = require("./d1-shim.js");
const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

function loadDb(names, edit = (s) => s) {
  return new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + edit(strip(read("functions/_lib/db.js"))) + "\nreturn { " + names.join(", ") + " };")();
}

// The real migrations; `before` stops ahead of one, for a database that hasn't had it.
async function migrated(before) {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(root, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006" && !(before && f >= before)).sort()) d1.execFile(read("migrations/" + f));
  return d1;
}

const DAY = 86400000, NOW = Date.parse("2026-12-15T18:00:00.000Z");
const SIZES = ["S", "M", "L", "XL"], COLORS = ["", "Navy", "Red"];

async function seedVaried(d1, { orders = 240, seed = 5, products = 24, days = 600 } = {}) {
  let s = seed;
  const r = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const n = (k) => Math.floor(r() * k), any = (list) => list[n(list.length)], yes = (p) => r() < p;
  const put = (table, row) => { const k = Object.keys(row); d1._raw.run(`INSERT INTO ${table} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`, Object.values(row).map(v => v === undefined ? null : v)); };
  const id = () => d1.q("SELECT last_insert_rowid() AS id")[0].id;
  const iso = (t) => new Date(t).toISOString();
  d1._raw.run("BEGIN");
  const shops = ["north", "harbor", "summit"];
  shops.forEach((o, i) => put("orgs", { orgId: o, subdomain: o, name: "Example " + o, createdAt: "t", updatedAt: "t", ready: 1,
    fundraiserJson: i === 0 ? JSON.stringify({ on: true, label: "Band trip", mode: "percent", percentBps: 1000 }) : "" }));
  for (let c = 1; c <= 12; c++) put("customers", { id: c, name: "Buyer " + c, company: c % 3 ? "" : "Example Co " + c, email: `buyer${c}@example.com`, createdAt: "t", updatedAt: "t", allowNet30: 1, termsDays: c % 4 ? null : 45 });
  // Blanks: 1-9 are used by products, 10-12 stand in for some of those, the rest are nobody's.
  for (let b = 1; b <= 30; b++) {
    put("blanks", { id: b, name: "Blank " + b, brand: "Brand " + b % 3, vendor: "Vendor " + b % 2, createdAt: "t", updatedAt: "t", archivedAt: b === 12 ? "2026-01-01" : null });
    for (const color of ["White", "Navy"]) for (const size of SIZES) put("blank_sizes", { blankId: b, color, size, purchasePriceCents: 300 + b, quantity: n(40) });
  }
  for (const [b, g] of [[10, 1], [10, 2], [11, 1], [12, 3]]) put("blank_stand_ins", { blankId: b, generalBlankId: g });
  for (const org of shops) for (let p = 0; p < products; p++) {
    put("products", { orgId: org, productId: "p" + p, type: p % 2 ? "cap" : "shirt", name: "Item " + p, createdAt: "t", updatedAt: "t", flatPriceCents: 2000,
      noBlankNeeded: p % 11 === 10 ? 1 : 0, decorationType: any(["", "embroidery", "dtf"]) });
    if (p % 7 === 6) continue;   // not linked to a blank
    for (const productColor of COLORS) for (const productSize of SIZES)
      if (!yes(0.05)) put("product_blank_links", { orgId: org, productId: "p" + p, productColor, productSize, blankId: 1 + (p + productColor.length) % 9, blankColor: productColor === "Navy" ? "Navy" : "White", blankSize: productSize });
  }
  for (let i = 0; i < orders; i++) {
    const orderId = "ORD-" + String(i).padStart(5, "0"), orgId = any(shops), at = NOW - r() * days * DAY, old = NOW - at > 40 * DAY;
    const step = (k) => iso(Math.min(NOW, at + k * DAY + n(20) * 3600000));
    const how = yes(0.05) ? "void" : old ? any(["done", "done", "done", "shipped", "picked", "open"]) : any(["open", "open", "blanksIn", "made", "shipped", "done"]);
    const shipped = how === "shipped" || (how === "done" && yes(0.6)), picked = how === "picked", done = how === "done";
    const net30 = yes(0.3) ? 1 : 0, giftOnly = yes(0.03), exclusive = yes(0.3), shipping = yes(0.4) ? 850 : 0, discount = yes(0.2) ? 500 : 0;
    const net30More = net30 ? { net30, poNumber: any(["", "PO-" + i]), poAcceptedAt: yes(0.6) ? iso(at) : null, termsDays: any([null, 15, 60]), invoicedAt: yes(0.7) ? step(1) : null } : {};
    put("orders", { orderId, orgId, customerId: yes(0.8) ? 1 + n(12) : null, customerName: "Buyer " + i % 40, contact: `buyer${i % 40}@example.com`, placedAt: iso(at),
      paymentMethod: any(["Card", "Check", ""]), shippingCostCents: shipping, discountCents: discount, taxMode: exclusive ? "exclusive" : "inclusive", isTest: yes(0.04) ? 1 : 0,
      voidedAt: how === "void" ? step(2) : null, dueDate: yes(0.5) ? iso(at + 14 * DAY).slice(0, 10) : null, taxExempt: yes(0.1) ? 1 : 0,
      shippingAddress: shipping ? JSON.stringify({ name: "Ship To", line1: "12 Sample Rd", city: "Springfield", state: any(["OH", "IN"]), zip: "45501" }) : null,
      rushRequested: yes(0.1) ? 1 : 0, blankReceivedAt: how === "open" ? null : step(3), blankOrderedAt: how === "open" ? null : step(2),
      manufacturedAt: ["made", "shipped", "picked", "done"].includes(how) ? step(5) : null, shippedAt: shipped ? step(7) : null, deliveredAt: picked ? step(8) : null,
      completedAt: done ? step(10) : null, ...net30More });
    const lines = giftOnly ? 1 : 1 + n(3);
    let owed = shipping - discount;
    for (let k = 0; k < lines; k++) {
      const productId = giftOnly ? "__giftcard__" : "p" + n(products), qty = 1 + n(5), cents = qty * 2000, tax = giftOnly ? 0 : Math.round(cents * 0.07), cancelled = yes(0.07);
      const color = any(COLORS), size = any(SIZES), made = how === "open" && yes(0.1) ? Math.min(qty, 1) : ["made", "shipped", "picked", "done"].includes(how) ? qty : 0;
      put("order_items", { orderId, orgId, productId, name: "Item", type: "shirt", size, qty, unitPriceCents: 2000, lineTotalCents: cents, taxCents: tax, taxRateBps: 700, taxable: 1,
        cancelDate: cancelled ? step(3) : null, refundCents: cancelled && yes(0.5) ? cents : 0, manufacturedQty: made, configJson: color ? JSON.stringify({ garmentColor: color }) : "",
        cogsCents: made && yes(0.8) ? qty * 310 : null, cogsSource: yes(0.2) ? "estimate" : "consumed", fundraiserCents: orgId === "north" ? qty * 200 : 0,
        ...(yes(0.06) ? { blankPickId: any([1, 10, 11, 20]), blankPickColor: "White", blankPickSize: size } : {}) });
      const itemId = id();
      if (!cancelled) owed += cents + (exclusive ? tax : 0);
      if (made && !giftOnly) {
        put("inventory_movements", { blankId: 1 + n(9), blankName: "Blank", color: "White", size, qtyDelta: -qty, unitCostCents: 310, kind: "consume", orderId, itemId, occurredAt: step(5), createdAt: step(5) });
        if (yes(0.2)) put("finished_goods_movements", { orgId, productId, size, qtyDelta: -qty, unitCostCents: 400, kind: "sell", orderId, itemId, occurredAt: step(5), createdAt: step(5) });
      }
    }
    const pay = (kind, amountCents, k) => put("order_payments", { orderId, kind, amountCents, receivedAt: step(k), method: any(["card", "check", "cash"]), voidedAt: yes(0.05) ? step(k) : null });
    const state = any(["paid", "paid", "paid", "part", "none", "refunded", "split"]);
    if (owed > 0 && state === "part") pay("payment", Math.ceil(owed / 3), 1);
    if (owed > 0 && state === "split") { pay("payment", owed - 100, 1); pay("payment", 100, 2); }
    if (owed > 0 && (state === "paid" || state === "refunded")) pay("payment", owed, 1);
    if (owed > 0 && state === "refunded") pay("refund", -Math.ceil(owed / 2), 9);
    if (yes(0.15)) put("estimates", { number: "Q-" + (1000 + i), orgId, customerId: 1 + n(12), status: "converted", orderId, createdAt: iso(at), updatedAt: iso(at) });
    if (yes(0.3)) put("estimates", { number: "Q-" + (900000 + i), orgId, customerId: 1 + n(12), status: "draft", createdAt: iso(at), updatedAt: iso(at) });
    for (let k = n(4); k >= 0; k--) put("audit_log", { createdAt: step(k), orgId: yes(0.1) ? null : orgId, orderId, action: any(["order.paid", "order.stage", "order.edited"]), detail: "{}" });
  }
  d1._raw.run("COMMIT");
  // The paid flags as the app keeps them.
  const lib = loadDb(["refreshPaidStatus"]);
  for (const o of d1.q("SELECT orderId FROM orders")) await lib.refreshPaidStatus(d1, o.orderId);
  return { shops, now: NOW };
}

// The database with every statement it runs noted in `log` ({ sql, params, rows }), a batch's too.
function watch(d1) {
  const log = [];
  const wrap = (st, sql, params) => ({ _sql: sql, _params: params,
    async all() { const x = await st.all(); log.push({ sql, params, rows: x.results.length }); return x; },
    async first(c) { const x = await st.first(c); log.push({ sql, params, rows: x == null ? 0 : 1 }); return x; },
    async run() { log.push({ sql, params, rows: 0 }); return st.run(); } });
  const db = { log, _raw: d1._raw,
    prepare: (sql) => Object.assign(wrap(d1.prepare(sql), sql, []), { bind: (...p) => wrap(d1.prepare(sql).bind(...p), sql, p) }),
    batch: (list) => { for (const x of list) log.push({ sql: x._sql, params: x._params, rows: 0 }); return d1.batch(list); } };
  return db;
}
// How SQLite reads a statement: EXPLAIN QUERY PLAN's lines.
const planOf = (d1, sql, params = []) => d1.q("EXPLAIN QUERY PLAN " + sql, ...params).map(x => x.detail);

module.exports = { loadDb, migrated, seedVaried, watch, planOf, read, strip, NOW, DAY };
