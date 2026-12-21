const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// Edit items writes its lines together (db.js saveOrderItems, orders.js takeOffLines_). What an edit leaves behind is
// the same as line by line, also when it stops: a refund another one beat to the money, or a database without a column.
(async () => {
  const S = await budgetShop(), { d1, db } = S;
  const edit = (body, opts) => S.admin({ org: "club", action: "editOrder", ...body }, opts);
  const rows = (orderId) => d1.q("SELECT * FROM order_items WHERE orderId = ? ORDER BY id", orderId);
  const audits = (orderId) => d1.q("SELECT action, detail FROM audit_log WHERE orderId = ? AND action IN ('payment.refunded', 'order.edited') ORDER BY id", orderId).map(a => ({ action: a.action, ...JSON.parse(a.detail) }));
  const paidOrder = async () => { const [id] = await S.placed(1, 4); await S.admin({ org: "club", action: "markPaidManual", orderId: id, method: "venmo" }); return id; };
  const took = (l, refundAmount, refundMethod = "venmo") => ({ itemId: l.id, reason: "Changed mind", refundAmount, refundMethod });

  console.log("=== Refunds that all go in ===");
  let id = await paidOrder(), l = rows(id);
  let r = await edit({ orderId: id, removals: [took(l[0], 5), took(l[1], 7, "cash"), took(l[2], 0)] });
  ok("three lines off, two paid back", r.status === 200 && rows(id).filter(x => x.cancelDate).length === 3 && rows(id).map(x => x.refundCents || 0).join() === "500,700,0,0");
  ok("each refund is in Payments, by how it was paid", d1.q("SELECT amountCents, method, requestKey FROM order_payments WHERE kind = 'refund' AND orderId = ? ORDER BY id", id).map(p => p.amountCents + p.method + p.requestKey).join() ===
    `-500venmolineRefund:${l[0].id},-700cashlineRefund:${l[1].id}`);
  ok("…and on the audit log, then the edit", audits(id).map(a => a.action + (a.amount || "")).sort().join() === "order.edited,payment.refunded5,payment.refunded7");
  r = await edit({ orderId: id, removals: [took(l[0], 5)] });
  ok("the same line sent again is not paid back twice", r.status === 200 && d1.q("SELECT count(*) n FROM order_payments WHERE kind = 'refund' AND orderId = ?", id)[0].n === 2);

  console.log("\n=== The paid flag ===");
  // Once nothing is owed the flag keeps what it was, so taking the lines off in turn matters: an order that holds part
  // of its money is paid when what is left on it costs no more than that, and stays so when the last line goes.
  const partPaid = async (amount) => { const [o] = await S.placed(1, 3); await S.admin({ org: "club", action: "addPayment", orderId: o, amount, method: "cash", requestId: "part" + o }); return o; };
  const flag = (o) => d1.q("SELECT paid, paidForWork, paidAt IS NOT NULL AS dated FROM orders WHERE orderId = ?", o).map(x => [x.paid, x.paidForWork, x.dated].join())[0];
  const most = await partPaid(60), little = await partPaid(1);
  ok("neither order is paid yet", flag(most) === "0,0,0" && flag(little) === "0,0,0");
  await edit({ orderId: most, removals: rows(most).map(x => ({ itemId: x.id })) });
  await edit({ orderId: little, removals: rows(little).map(x => ({ itemId: x.id })) });
  ok("Edit items, every line off: paid on the way when it held enough for the last line", flag(most) === "1,1,1");
  ok("…and not when it didn't", flag(little) === "0,0,0");
  const most2 = await partPaid(60), little2 = await partPaid(1);
  await S.admin({ org: "club", action: "bulkCancelLineItems", sheetRows: rows(most2).concat(rows(little2)).map(x => x.id), reason: "Changed mind" });
  ok("the same for lines cancelled together", flag(most2) === "1,1,1" && flag(little2) === "0,0,0");

  console.log("\n=== Another refund takes the money first ===");
  id = await paidOrder(); l = rows(id);
  const kept = d1.q("SELECT sum(amountCents) n FROM order_payments WHERE orderId = ?", id)[0].n;
  // Just before this edit's first refund is written, all but $6 of the money goes back some other way.
  const calm = S.env.DB;
  let raced = false;
  const race = (sql) => { if (raced || !/INSERT OR IGNORE INTO order_payments/.test(sql)) return; raced = true;
    d1.q("INSERT INTO order_payments (orderId, amountCents, note, receivedAt, method, kind) VALUES (?, ?, 'other', '2026-12-01T00:00:00Z', 'cash', 'refund')", id, 600 - kept); };
  S.env.DB = { ...calm, prepare: (sql) => { race(sql); return calm.prepare(sql); } };
  r = await edit({ orderId: id, removals: [took(l[0], 5), took(l[1], 7), took(l[2], 1)], updates: [{ itemId: l[3].id, productId: l[3].productId, size: l[3].size, qty: 9 }] }, { warm: true });
  S.env.DB = calm;
  const after = rows(id);
  ok("the edit is refused, saying to reload", raced && r.status === 409 && /Another refund was recorded first/.test(r.body.message));
  ok("the first line is off and paid back, the second off with no refund, the third and fourth as they were",
    after.map(x => (x.cancelDate ? "off" : "on") + (x.refundCents || 0) + "x" + x.qty).join() === "off500x2,off0x2,on0x2,on0x2");
  ok("only the refund that went in is in Payments", d1.q("SELECT count(*) n FROM order_payments WHERE requestKey LIKE 'lineRefund:%' AND orderId = ?", id)[0].n === 1);
  const said = audits(id), stopped = said.find(a => a.action === "order.edited");
  ok("the audit log has that refund, and an edit that stopped and why", said.length === 2 && said.find(a => a.action === "payment.refunded").amount === 5 && stopped.incomplete === true && /The refund for .+ wasn't recorded\./.test(stopped.error));
  ok("the order's total follows its lines", d1.q("SELECT subtotalCents FROM orders WHERE orderId = ?", id)[0].subtotalCents === after.filter(x => !x.cancelDate).reduce((n, x) => n + x.lineTotalCents, 0));

  console.log("\n=== Lines changed and added together ===");
  id = await paidOrder(); l = rows(id);
  const item = (f) => ({ productId: "p0", name: "Example product 0", type: "cap", size: "M", qty: 1, unitPrice: 20, ...f });
  const added = await db.saveOrderItems(d1, id, "club", { updates: [[l[0].id, item({ qty: 3, surchargeCents: 300 })], [999999, item()]], additions: [item({ size: "L", surchargeCents: 50 }), item({ productId: "__custom__", name: "Banner", taxable: false, unitPrice: 30 })] });
  const by = (n) => d1.q("SELECT * FROM order_items WHERE id = ?", n)[0];
  ok("ids of the lines added, in order", added.length === 2 && by(added[0]).size === "L" && by(added[1]).name === "Banner");
  ok("amounts, tax and surcharge are each line's own", by(l[0].id).lineTotalCents === 6000 && by(l[0].id).taxCents === 480 && by(l[0].id).surchargeCents === 300 && by(added[0]).taxCents === 160 && by(added[1]).taxCents === 0 && by(added[1]).taxable === 0);
  ok("a line that is gone is left out, and nothing to do is nothing done", (await db.saveOrderItems(d1, id, "club", { updates: [[999999, item()]] })).length === 0 && (await db.saveOrderItems(d1, id, "club")).length === 0);
  const old = { ...d1, prepare: (sql) => { if (/surchargeCents/.test(sql) && !/ 0 AS surchargeCents/.test(sql)) return failing("D1_ERROR: no such column: surchargeCents"); return d1.prepare(sql); }, batch: async (list) => { for (const s of list) if (s.fails) throw new Error(s.fails); return d1.batch(list); } };
  function failing(why) { const st = { fails: why, bind: () => st }; for (const k of ["first", "all", "run"]) st[k] = async () => { throw new Error(why); }; return st; }
  const plain = await db.saveOrderItems(old, id, "club", { additions: [item({ surchargeCents: 50 })] });
  ok("a database that keeps no surcharge yet takes the line without one", plain.length === 1 && by(plain[0]).lineTotalCents === 2000 && by(plain[0]).surchargeCents === 0);
  let threw = "";
  try { await db.saveOrderItems({ ...d1, batch: async () => { throw new Error("D1_ERROR: network"); } }, id, "club", { additions: [item()] }); } catch (e) { threw = e.message; }
  ok("any other failure is passed on, and adds nothing", threw === "D1_ERROR: network" && rows(id).length === 7);
})().catch((e) => { console.error(e); process.exit(1); });
