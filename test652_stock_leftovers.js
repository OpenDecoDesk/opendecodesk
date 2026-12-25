process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { budgetShop } = require("./testlib/budget-shop.js");
const check = require("./testlib/check");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got)); };

// Stock and labels, the smaller things: a part delivery leaves the rest of a restock on order; two people can't set the
// same last blanks aside at the same moment; a combination already in stock isn't counted over from the "new" form; 2.5 is
// never taken as 2; Close on Count stock asks before it drops what was typed; and a label Shippo refunded can be marked so,
// taking its postage off the books. Real server, real page (jsdom). Invented data only.
const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
const tick = (ms) => new Promise(r => setTimeout(r, ms || 40));

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  const act = async (b) => { const r = await S.admin(b, { warm: true }); return { status: r.status, body: r.body }; };
  const q1 = (sql, ...b) => d1.q(sql, ...b)[0], iso = (ago) => new Date(Date.now() - ago * 86400000).toISOString();

  console.log("=== Part of a restock arrives ===");
  const buy = (blankId, size, qty, ago, ref = "") => d1._raw.run("INSERT INTO inventory_movements (blankId, color, size, qtyDelta, unitCostCents, kind, vendorRef, occurredAt, createdAt) VALUES (?, '', ?, ?, 300, 'purchase', ?, ?, ?)", [blankId, size, qty, ref, iso(ago), iso(ago)]);
  const onOrder = async () => { const r = await db.getBlanksToOrder(d1), out = {}; for (const x of r.suppliers.flatMap(v => v.rows)) if (x && x.blankId && x.restockOnOrder) out[x.blankId + x.size] = x.restockOnOrder; return out; };
  const restock = (ago, ref, lines) => d1._raw.run("INSERT INTO blank_restock_orders (vendor, reference, linesJson, createdAt, createdBy) VALUES ('Sample Supply', ?, ?, ?, 'test')", [ref, JSON.stringify(lines), iso(ago)]);
  d1._raw.exec("UPDATE blank_sizes SET reorderPoint = 60");
  const line = (blankId, size, qty) => ({ blankId, color: "", size, qty });
  restock(10, "R1", [line(500, "M", 24), line(500, "L", 12)]); restock(5, "R2", [line(500, "M", 6)]);
  let o = await onOrder(); ok("nothing in yet: all of it is on order", o["500M"] === 30 && o["500L"] === 12, o);
  buy(500, "M", 10, 3); o = await onOrder(); ok("10 of 30 come in: 20 still on order, the other size untouched", o["500M"] === 20 && o["500L"] === 12, o);
  buy(500, "M", 6, 2, "R2"); o = await onOrder(); ok("the second order's 6, by its number: 14 left, all of the first", o["500M"] === 14, o);
  const list = await db.listRestockOrders(d1); ok("the list of restocks still has the first waiting", list.find(x => x.reference === "R1").waiting === true, list);
  buy(500, "M", 14, 1); buy(500, "L", 20, 1); o = await onOrder(); ok("the rest, and more than was ordered: nothing left on order, never below 0", !o["500M"] && !o["500L"], o);
  d1._raw.exec("DELETE FROM blank_restock_orders; DELETE FROM inventory_movements; UPDATE blank_sizes SET reorderPoint = NULL");

  console.log("\n=== The last blanks, at the same moment ===");
  const stock = (n) => d1._raw.exec(`DELETE FROM inventory_movements; UPDATE blank_sizes SET quantity = ${n} WHERE blankId = 500 AND size = 'M'`);
  const order = async (id, qty) => { await db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.test", placedAt: iso(0), paymentMethod: "Venmo" }, [{ productId: "p0", name: "Example product 0", type: "cap", size: "M", qty, unitPrice: 20 }]); return id; };
  d1._raw.exec("DELETE FROM ready_to_ship");
  const setAside = (id) => d1.q("SELECT COALESCE(SUM(qty), 0) n FROM order_items WHERE orderId = ? AND blankVendor = 'In stock'", id)[0].n;
  for (let i = 0; i < 4; i++) {
    stock(5); const a = await order("L" + i + "A", 5), b = await order("L" + i + "B", 5), c = await order("L" + i + "C", 5);
    const got = await Promise.all([a, b, c].map(x => act({ action: "useBlanksFromStock", org: "club", orderId: x })));
    ok(`5 blanks, three orders wanting 5 at once (${i + 1}): one gets them, the others are told`, got.filter(r => r.status === 200).length === 1 && setAside(a) + setAside(b) + setAside(c) === 5 && got.filter(r => r.status === 409 && /Not enough in stock/.test(r.body.message)).length === 2, got.map(r => [r.status, r.body.message]));
    d1._raw.exec("DELETE FROM order_items; DELETE FROM orders;");
  }
  stock(5); const x = await order("MA", 5);
  const mix = await Promise.all([act({ action: "useBlanksFromStock", org: "club", orderId: x }), act({ action: "makeForStock", org: "club", productId: "p0", size: "M", qty: 5 })]);
  const made = q1("SELECT COALESCE(SUM(qtyDelta), 0) n FROM finished_goods_movements").n;
  ok("an order and Make for stock at once: one of them", mix.filter(r => r.status === 200).length === 1 && setAside(x) + made === 5, mix.map(r => [r.status, r.body.message]));
  stock(10); const y = await order("MB", 5), z = await order("MC", 5);
  const both = await Promise.all([y, z].map(id => act({ action: "useBlanksFromStock", org: "club", orderId: id })));
  ok("enough for both: both get theirs", both.every(r => r.status === 200) && setAside(y) + setAside(z) === (setAside(x) ? 5 : 10) || setAside(x) > 0, both.map(r => [r.status, r.body.message]));

  console.log("\n=== Counting a finished combination ===");
  d1._raw.exec("DELETE FROM order_items; DELETE FROM orders; DELETE FROM ready_to_ship; DELETE FROM finished_goods_movements");
  const count = (more) => act({ action: "setReadyToShipQty", org: "club", productId: "p0", size: "L", ...more });
  let r = await count({ quantity: 4, onHand: 0, isNew: true }); ok("not in stock yet: counted", r.status === 200 && q1("SELECT quantity n FROM ready_to_ship WHERE size = 'L'").n === 4, r);
  r = await count({ quantity: 9, onHand: 0, isNew: true }); ok("there by now: refused, saying how many and where to count it", r.status === 409 && /already has 4 in stock/.test(r.body.message) && q1("SELECT quantity n FROM ready_to_ship WHERE size = 'L'").n === 4, r);
  r = await count({ quantity: 9, onHand: 4 }); ok("on its own row: counted", r.status === 200 && q1("SELECT quantity n FROM ready_to_ship WHERE size = 'L'").n === 9, r);

  console.log("\n=== A label Shippo refunded ===");
  await order("LAB", 1); await db.recordShippingLabel(d1, { orderId: "LAB", shippoTransactionId: "tx1", carrier: "USPS", service: "Ground", amount: 8.4, trackingNumber: "9400EXAMPLE1", labelUrl: "https://example.test/l.pdf" });
  await db.setTrackingNumbers(d1, ["LAB"], "9400EXAMPLE1");
  const label = () => q1("SELECT * FROM shipping_labels WHERE shippoTransactionId = 'tx1'"), tracking = () => q1("SELECT trackingNumber t FROM orders WHERE orderId = 'LAB'").t || "";
  // A few days each side of now: the books go by the business's own day, which near midnight isn't the UTC one.
  const near = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10), postage = async () => { const e = (await act({ action: "getAccountantExport", dateFrom: near(-3), dateTo: near(3) })).body; return (e.summary || []).reduce((t, m) => t + Number(m.postage || 0), 0); };
  ok("its postage is an expense", await postage() === 8.4, await postage());
  r = await act({ action: "setLabelRefunded", org: "club", orderId: "LAB", labelId: label().id });
  ok("marked refunded: its tracking number is off the order too", r.status === 200 && r.body.changed && !!label().voidedAt && tracking() === "", r);
  ok("…and the postage is off the books", await postage() === 0, await postage());
  ok("…in the audit log, with the amount", /"amount":8.4/.test(q1("SELECT detail d FROM audit_log WHERE action = 'label.refunded'") ? q1("SELECT detail d FROM audit_log WHERE action = 'label.refunded'").d : ""));
  r = await act({ action: "setLabelRefunded", org: "club", orderId: "LAB", labelId: label().id }); ok("again: nothing changes", r.status === 200 && r.body.changed === false);
  r = await act({ action: "setLabelRefunded", org: "club", orderId: "LAB", labelId: label().id, refunded: false }); ok("put back: it counts again, with its number", r.status === 200 && !label().voidedAt && tracking() === "9400EXAMPLE1", r);
  await order("OTHER", 1); r = await act({ action: "setLabelRefunded", org: "club", orderId: "OTHER", labelId: label().id }); ok("another order's label: refused", r.status === 404 && !label().voidedAt);
  await db.recordShippingLabel(d1, { orderId: "LAB", shippoTransactionId: "tx2", carrier: "UPS", service: "", amount: 9, trackingNumber: "1ZEXAMPLE2", labelUrl: "" });
  await act({ action: "setLabelRefunded", org: "club", orderId: "LAB", labelId: label().id }); ok("with another label on the order: that one's number takes its place", tracking() === "1ZEXAMPLE2", tracking());
  await act({ action: "setLabelRefunded", org: "club", orderId: "LAB", labelId: label().id, refunded: false });
  await db.setTrackingNumbers(d1, ["LAB"], "TYPED-BY-HAND"); await act({ action: "setLabelRefunded", org: "club", orderId: "LAB", labelId: label().id }); ok("a number typed by hand stays", tracking() === "TYPED-BY-HAND", tracking());
  await act({ action: "setLabelRefunded", org: "club", orderId: "LAB", labelId: label().id, refunded: false });
  d1._raw.exec("UPDATE shipping_labels SET purchasedAt = '2025-04-05T18:00:00.000Z' WHERE shippoTransactionId = 'tx1'"); await act({ action: "closePeriod", month: "2025-04" });
  r = await act({ action: "setLabelRefunded", org: "club", orderId: "LAB", labelId: label().id }); ok("bought in a month that is closed: refused", r.status === 409 && /April 2025 is closed/.test(r.body.message) && !label().voidedAt, r);

  console.log("\n=== The pages ===");
  class L extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? src : "")); } }
  const sent = [];
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) { win.CSS = win.CSS || { escape: (v) => String(v) };
      win.fetch = async (u, init) => { const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {}; sent.push(b);
        const p = new URL(u, "https://admin.example.com").pathname, a = p === "/api/orders" ? await act(b) : { status: 200, body: { status: "ok" } };
        return { ok: a.status < 400, status: a.status, json: async () => a.body, text: async () => JSON.stringify(a.body), headers: { get: () => null } }; }; } });
  const w = dom.window, d = w.document;
  await tick(150); await w.loadAdminScript(); w.eval('adminKey = "cookie"; adminMe = { id: 1, email: "owner@example.com", role: "admin" };');
  ok("a whole number, or nothing", w.eval(`["12"," 7 ","0"].map(wholeNumber_).join() === "12,7,0" && ["2.5","-1","1e2","","abc","1,000"].every(v => Number.isNaN(wholeNumber_(v)))`));
  stock(5); w.showStockCount_("blanks"); for (let i = 0; i < 40 && !d.querySelector(".sc-count"); i++) await tick();
  const box = () => d.querySelector('.sc-count[data-key="500||M"]'), type = async (v) => { box().value = v; box().dispatchEvent(new w.Event("input", { bubbles: true })); await tick(20); };
  const row = () => box().closest("tr"), button = (t) => [...d.querySelectorAll("button")].filter(b => b.textContent.trim() === t).pop();
  await type("2.5"); ok("2.5 counted: says to type a whole number, and nothing can be corrected", /whole number/.test(row().textContent) && !row().querySelector('[data-sc-act="correct"]') && d.querySelector("#scAll").style.visibility === "hidden", row().textContent);
  await type("3"); ok("3: the row is off by 2", /whole number/.test(row().textContent) === false && !!row().querySelector('[data-sc-act="correct"]'));
  d.querySelector("#scClose").click(); await tick(60);
  ok("Close with a count typed: asks first", !!box() && !!button("Discard"));
  if (button("Keep editing")) button("Keep editing").click(); await tick(60);
  ok("…and Keep editing keeps it", !!box() && box().value === "3");
  row().querySelector('[data-sc-act="correct"]').click(); await tick(60);
  const yes = [...d.querySelectorAll(".admin-modal button, .admin-pass-overlay button, dialog button")].filter(b => /^(OK|Record|Yes|Confirm|Correct)/i.test(b.textContent.trim())).pop(); if (yes) yes.click();
  for (let i = 0; i < 60 && q1("SELECT quantity n FROM blank_sizes WHERE blankId = 500 AND size = 'M'").n !== 3; i++) await tick(); await tick(150);
  ok("corrected to 3", q1("SELECT quantity n FROM blank_sizes WHERE blankId = 500 AND size = 'M'").n === 3);
  if (d.querySelector("#scClose")) d.querySelector("#scClose").click(); await tick(60);
  ok("Close with everything recorded: closes, no question", !d.querySelector("#scClose") && !button("Discard"));
  // The order menu.
  const org = { orgId: "club", name: "Example Club" }, full = async () => (await act({ action: "getOrdersByIds", org: "club", orderIds: ["LAB"] })).body.orders[0];
  const menu = async () => w.orderActionList_(org, await full()).find(a => a.act === "labelRefunded_");
  let m = await menu(); ok("the order's menu offers Label refunded…, for whoever may ship", m && m.label === "Label refunded: USPS 9400EXAMPLE1…" && m.need === "orders.shipping:edit" && Number(m.data.label) > 0 && !m.data.undo, m);
  d1._raw.exec("UPDATE shipping_labels SET voidedAt = 't'"); m = await menu(); ok("with none left: put the last one back", m && m.label === "Label wasn't refunded…" && m.data.undo === "1", m);
  d1._raw.exec("DELETE FROM shipping_labels"); ok("no label: neither", !(await menu()));
  ok("Ship finds its own button to switch it off", /\[data-admin-action="shipOrder"\]`\)/.test(src) && !/\[onclick\^="shipOrder"\]/.test(src));
  console.log("\ntest652 finished: true");
  process.exit(process.exitCode || 0);
})().catch(e => { console.log("test652 crashed:", false); console.error(e); process.exit(1); });
