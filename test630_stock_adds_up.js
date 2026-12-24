// Stock and its value, whatever order things happen in: receipts at different costs, some dated back, orders made before
// their blanks were received, unmade, cancelled, voided, shipped without being marked made and caught up later, counts,
// write-offs, transfer sheets corrected, voids of receipts and their undoing, merges, and blanks and transfers deleted.
// After every step the stock on file is what its history says, inventory is quantity times cost, no line has taken more
// blanks or transfers than it has pieces, an order's cost changed only by something done to the order itself (or a sheet
// corrected), and what doesn't add up is what the inventory report says (testlib/stock-books.js).
// The sequences are made up from a number, so a failure can be run again: node test630_stock_adds_up.js <number> 1
process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");
const first = Number(process.argv[2]) || 1, count = Number(process.argv[3]) || 25;

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 2 }), { d1, db } = S;
  const { wrong, hidden } = require("./testlib/stock-books")(S);
  d1._raw.exec("DELETE FROM ready_to_ship; UPDATE products SET reorderQr = '', configurable = 0, garmentColorsJson = '[]', locationsJson = '[]'");
  const bad = [], did = {}; let steps = 0, below = 0, kept = 0;
  for (let seed = first; seed < first + count; seed++) {
    let x = seed * 2654435761 >>> 0; const rnd = (k) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % k; }, pick = (l) => l[rnd(l.length)];
    d1._raw.exec("DELETE FROM product_blank_links; DELETE FROM order_items; DELETE FROM orders; DELETE FROM inventory_movements; DELETE FROM transfer_movements; DELETE FROM finished_goods_movements; DELETE FROM ready_to_ship");
    for (const t of d1.q("SELECT id FROM blanks")) d1._raw.exec(`DELETE FROM blank_sizes WHERE blankId = ${t.id}; DELETE FROM blank_colors WHERE blankId = ${t.id}`);
    d1._raw.exec("UPDATE transfers SET quantity = 0, purchasePriceCents = 0");
    const log = [], live = [], sheets = []; let no = 0, usedVoid = false;
    const at = () => new Date().toISOString(), began = Date.now();
    const back = () => rnd(4) ? at() : new Date(began - rnd(4 * 86400000)).toISOString();   // a receipt or sheet dated before what is on file
    const newBlank = async () => { const id = (await db.createBlank(d1, { name: `Cap ${seed}-${++no}`, productType: "cap", colors: [{ color: "Navy", images: [], sizes: [{ size: "OSFA", purchasePrice: 0, quantity: 0 }] }] })).id; live.push(id); return id; };
    await newBlank(); await newBlank();
    sheets.push(await db.createTransfer(d1, { name: `Sheet ${seed}` }));
    const refusedFor = async (f) => { try { const r = await f(); return r && r.error ? r.error : ""; } catch (e) { if (!e.userFacing && !e.sheetError && !/^This transfer/.test(e.message)) throw e; return e.message; } };
    const mv = (table, where) => { const l = d1.q(`SELECT id FROM ${table} WHERE ${where} ORDER BY id`); return l.length ? pick(l).id : 0; };
    const onHand = (id) => (d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ?", id)[0] || { q: 0 }).q;
    const orders = (where) => d1.q(`SELECT orderId FROM orders WHERE ${where} ORDER BY orderId`).map(o => o.orderId);
    const hand = "kind IN ('purchase', 'adjust', 'writeoff')";
    const steps_ = {
      receive: async () => db.receiveBlanks(d1, { blankId: pick(live), lines: [{ color: "Navy", size: "OSFA", qty: 1 + rnd(9), unitCost: rnd(9) ? (100 + rnd(3000)) / 100 : 0 }], receivedAt: back() }),
      sheet: async () => db.receiveTransferSheet(d1, { rows: [{ transferId: pick(sheets), count: 1 + rnd(9), pctOfSheet: 100 }], totalCents: rnd(4) ? rnd(9000) : 0, receivedAt: back(), receiptGroup: `g${seed}-${++no}` }),
      order: async () => {
        const orderId = `R-${seed}-${++no}`;
        await db.setBlankLink(d1, "club", "p1", "", "OSFA", pick(live), "Navy", "OSFA");
        await db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: at() }, [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 1 + rnd(4), unitPrice: 10,
          config: rnd(2) ? { garmentColor: "", locations: [{ location: "front", label: "Front", kind: "transfer", graphicName: "x", transferId: pick(sheets) }] } : undefined }]);
        if (rnd(3)) await db.setFulfillmentStage(d1, orderId, "manufactured", { at: at() });
      },
      // Shipped without being marked made: nothing came out of stock, until it's caught up or marked made.
      shipOnly: async () => { await steps_.order(); const l = orders("manufacturedAt IS NULL AND voidedAt IS NULL"); if (l.length) await db.setFulfillmentStage(d1, pick(l), "shipped", { at: at() }); },
      catchUp: async () => { const p = await db.planBlankCatchUp(d1), l = p.lines.filter(() => rnd(3)); if (l.length) { await db.applyBlankCatchUp(d1, l.map(x => x.itemId)); did.caughtUp = (did.caughtUp || 0) + 1; } },
      catchUpSheets: async () => { const p = await db.planTransferCatchUp(d1); if (p.lines.length) { await db.applyTransferCatchUp(d1, p); did.caughtUpSheets = (did.caughtUpSheets || 0) + 1; } },
      editSheet: async () => {
        const id = mv("transfer_movements", "kind = 'purchase' AND voidedAt IS NULL"); if (!id) return;
        const s = await db.getTransferSheet(d1, id), n = 1 + rnd(12);
        await db.editTransferSheet(d1, id, { rows: s.rows.map(r => ({ transferId: rnd(4) ? r.transferId : pick(sheets), count: n, pctOfSheet: r.pctOfSheet })), totalCents: rnd(3) ? s.totalCents : rnd(9000), writeoffPct: 0, personalPct: 0,
          date: rnd(2) ? s.date : back(), vendor: "", vendorRef: "", accountId: null, paidPersonally: false }, { newReceiptGroup: `e${seed}-${++no}` });
      },
      make: async () => { const l = orders("voidedAt IS NULL"); if (l.length) await db.setFulfillmentStage(d1, pick(l), "manufactured", { at: rnd(3) ? at() : back() }); },
      redate: async () => { const l = orders("manufacturedAt IS NOT NULL AND voidedAt IS NULL"); if (l.length) await db.setOrderDates(d1, pick(l), { manufacturedAt: back() }); },
      ship: async () => { const l = orders("voidedAt IS NULL"); if (l.length) await db.setFulfillmentStage(d1, pick(l), "shipped", { at: at() }); },
      voidOrder: async () => { const l = orders("1"); if (l.length) await db.voidOrder(d1, pick(l), "x"); },
      cancel: async () => { const l = d1.q("SELECT id FROM order_items ORDER BY id"); if (l.length) await db.cancelLineItemWithReason(d1, pick(l).id, "x"); },
      stock: async () => { await db.setBlankLink(d1, "club", "p1", "", "OSFA", pick(live), "Navy", "OSFA"); await db.makeForStock(d1, { orgId: "club", productId: "p1", size: "", qty: 1 + rnd(3), occurredAt: rnd(3) ? at() : back() }); },
      unmake: async () => { const id = mv("finished_goods_movements", "kind = 'make'"); if (id) await db.voidFinishedGoodsMovement(d1, id, "x"); },
      count: async () => { const id = pick(live), q = onHand(id); await db.setBlankCount(d1, { blankId: id, color: "Navy", size: "OSFA", counted: rnd(12), onHand: rnd(5) ? q : q + 1 }); },
      writeOff: async () => { const id = pick(live), q = onHand(id); if (q > 0) await db.writeOffBlanks(d1, { blankId: id, color: "Navy", size: "OSFA", qty: 1 + rnd(q), note: "x", reason: "lost", occurredAt: rnd(3) ? at() : back() }); },
      writeOffSheet: async () => db.writeOffTransfers(d1, { transferId: pick(sheets), qty: 1 + rnd(5), note: "x", reason: "lost", occurredAt: rnd(3) ? at() : back() }),
      countSheet: async () => { const id = pick(sheets), q = d1.q("SELECT quantity q FROM transfers WHERE id = ?", id)[0].q; await db.setTransferCount(d1, { transferId: id, counted: rnd(12), onHand: q }); },
      void: async () => { const id = mv("inventory_movements", hand); if (id) await db.voidInventoryMovement(d1, id, "x"); },
      restore: async () => { const id = mv("inventory_movements", hand + " AND voidedAt IS NOT NULL"); if (id) await db.restoreInventoryMovement(d1, id); },
      voidSheet: async () => { const id = mv("transfer_movements", hand + (rnd(3) ? "" : " OR (kind = 'consume' AND itemId IS NOT NULL)")); if (id) { usedVoid = d1.q("SELECT kind FROM transfer_movements WHERE id = ?", id)[0].kind === "consume"; await db.voidTransferMovement(d1, id, "x"); } },
      // The blank form saved with nothing changed in it, or with a count typed.
      form: async () => {
        const id = pick(live), b = (await db.getAllBlanks(d1)).find(x => x.id === id), was = onHand(id), typed = rnd(2) ? null : rnd(12);
        await db.updateBlank(d1, id, { name: b.name, productType: "cap", colors: b.colors.map(c => ({ color: c.color, images: [], sizes: c.sizes.map(z => ({ size: z.size, quantity: typed ?? z.quantity, baseQuantity: z.quantity })) })) });
        if (onHand(id) !== (typed ?? was)) bad.push(`${seed}: the form saved ${typed === null ? "untouched" : "with " + typed} moved ${was} to ${onHand(id)}`);
      },
      restoreSheet: async () => { const id = mv("transfer_movements", hand + " AND voidedAt IS NOT NULL"); if (id) await db.restoreTransferMovement(d1, id); },
      merge: async () => { if (live.length > 2) { const [s] = live.splice(rnd(live.length), 1); await db.mergeBlanks(d1, { targetId: live[0], sourceIds: [s] }); } else await newBlank(); },
      delete: async () => { const id = pick(live); await db.deleteBlank(d1, id); live.splice(live.indexOf(id), 1); if (live.length < 2) await newBlank(); },
      deleteSheet: async () => { const id = pick(sheets); await db.deleteTransfer(d1, id); sheets.splice(sheets.indexOf(id), 1); if (!sheets.length) sheets.push(await db.createTransfer(d1, { name: `Sheet ${seed}-${++no}` })); },
    };
    const names = Object.keys(steps_);
    // What every order line and every use of stock cost.
    const costs = () => JSON.stringify([d1.q("SELECT id, cogsCents, cogsSource FROM order_items ORDER BY id"), ...["inventory_movements", "transfer_movements"].map(t => d1.q(`SELECT id, unitCostCents, qtyDelta FROM ${t} WHERE kind = 'consume' AND itemId IS NOT NULL ORDER BY id`))]);
    const ownDoing = ["order", "shipOnly", "make", "ship", "catchUp", "catchUpSheets", "voidOrder", "cancel", "editSheet"];
    for (let i = 0; i < 30; i++) {
      const stocks = () => new Map(d1.q("SELECT 'b' || blankId AS k, quantity q FROM blank_sizes UNION ALL SELECT 't' || id, quantity FROM transfers").map(r => [r.k, r.q])), was = stocks(), cost = costs(); usedVoid = false;
      const name = i < 3 ? (seed % 3 ? ["receive", "sheet", "order"] : ["order", "shipOnly", "receive"])[i] : pick(names), no_ = await refusedFor(steps_[name]);
      await new Promise(r => setTimeout(r, 2));
      steps++; did[name + (no_ ? " refused" : "")] = (did[name + (no_ ? " refused" : "")] || 0) + 1;
      log.push(name + (no_ ? ` (refused: ${no_.slice(0, 60)})` : ""));
      // Only making pieces, and folding blanks into one, may take stock (further) below zero.
      if (!["order", "make", "ship", "shipOnly", "catchUp", "catchUpSheets", "stock", "merge"].includes(name)) for (const [k, q] of stocks()) if (q < 0 && q < (was.get(k) ?? 0)) bad.push(`${seed}: ${name} took ${k} from ${was.get(k)} to ${q} after ${log.join(", ")}`);
      const low = d1.q("SELECT COUNT(*) n FROM (SELECT 1 FROM blank_sizes WHERE quantity < 0 UNION ALL SELECT 1 FROM transfers WHERE quantity < 0)")[0].n; if (low) below++;
      if (!ownDoing.includes(name) && !usedVoid) { kept++; if (costs() !== cost) bad.push(`${seed}: ${name} changed what an order cost, after ${log.join(", ")}`); }
      const w = [...await wrong({ averages: false }), ...await hidden(),
        ...d1.q(`SELECT i.id, i.qty, -SUM(m.qtyDelta) n FROM order_items i JOIN inventory_movements m ON m.itemId = i.id AND m.kind = 'consume' AND m.voidedAt IS NULL GROUP BY i.id HAVING n > i.qty`).map(l => `line ${l.id} of ${l.qty} took ${l.n} blanks`),
        ...d1.q(`SELECT i.id, i.qty, -SUM(m.qtyDelta) n FROM order_items i JOIN transfer_movements m ON m.itemId = i.id AND m.kind = 'consume' AND m.voidedAt IS NULL GROUP BY i.id HAVING n > i.qty`).map(l => `line ${l.id} of ${l.qty} took ${l.n} transfers`)];
      if (w.length) { bad.push(`${seed}: ${w.join("; ")} after ${log.join(", ")}`); break; }
    }
  }
  bad.slice(0, 5).forEach(b => console.log(b));
  console.log(JSON.stringify(did));
  ok(`${count} made-up sequences (${steps} steps): stock on file is what its history says, worth quantity times cost, and the report says what doesn't add up, after every step`, !bad.length);
  ok(`receipts, counts, voids, write-offs and merges (${kept} steps) left every order's cost alone`, kept > 0);
  ok(`stock was below zero after ${below} of those steps`, below > 0 || count < 20);
  ok("they deleted, voided, undid and were refused along the way", ["delete", "delete refused", "void", "void refused", "restore", "voidOrder", "deleteSheet refused", "voidSheet", "voidSheet refused", "unmake", "editSheet", "editSheet refused", "caughtUp", "caughtUpSheets", "form"].every(k => did[k] > 0) || count < 20);
  ended = true; process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
