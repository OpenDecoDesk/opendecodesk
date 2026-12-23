// Blanks, whatever order things happen in: orders placed, changed, cancelled and voided while supplier orders are placed (for
// all, some or more of what the list says), received and put on the shelf. At the end everything Blanks to order says is
// bought and received, and then
//   - there are enough blanks for every order (none was given to two of them),
//   - no more were bought than what was asked for (none was bought twice), and
//   - every order's blanks can be marked in.
// The sequences are made up from a number, so a failure can be run again: node test617_blanks_add_up.js <number> 1
// Real API and database, an invented supplier.
process.env.TZ = "UTC";
const fs = require("fs");
const { budgetShop } = require("./testlib/budget-shop.js");
const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
const screenRow = new Function(src.slice(src.indexOf("const blankRestockKey_"), src.indexOf("// A Blanks to order row's restock, under")) + "return blanksToOrderRow_;")();
const soap = (x) => `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${x}</s:Body></s:Envelope>`;
const first = Number(process.argv[2]) || 57, count = Number(process.argv[3]) || 40;   // 57, 61 and 93 each found a fault once

(async () => {
  const S = await budgetShop({ products: 2 }), { d1, db } = S, inner = globalThis.fetch;
  S.env.VENDOR_CREDENTIALS_KEY = "an-invented-key-for-this-test-0123456789";
  globalThis.fetch = async (url, init) => {
    if (!String(url.url || url).startsWith("https://supplier.example/")) return inner(url, init);
    const body = String((init && init.body) || "");
    if (/GetProductRequest/.test(body)) return new Response(soap("<GetProductResponse><Product><productId>C-1</productId><productName>x</productName><ProductPartArray><ProductPart><partId>P-1</partId><ColorArray><Color><colorName>Navy</colorName></Color></ColorArray><ApparelSize><labelSize>OSFA</labelSize></ApparelSize></ProductPart></ProductPartArray></Product></GetProductResponse>"));
    if (/SendPORequest/.test(body)) return new Response(soap("<SendPOResponse><transactionId>TX</transactionId></SendPOResponse>"));
    return new Response("", { status: 404 });
  };
  d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('shipFrom', '{"name":"Example Shop","street1":"1 Main St","city":"Springfield","state":"OH","zip":"45503","phone":"3035550100","email":"shop@example.com"}');
    INSERT INTO blanks (id, name, vendor, sku, createdAt, updatedAt) VALUES (1, 'Plain cap', 'Sample Supply', 'C-1', 't', 't');
    INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (1, 'Navy', 'OSFA', 0, 400);`);
  await db.createProduct(d1, "club", { productId: "cap", type: "cap", name: "Example cap", pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true });
  await db.setBlankLink(d1, "club", "cap", "", "OSFA", 1, "Navy", "OSFA"); await db.publishShop(d1, "club", "test");
  const act = async (b) => { const r = await S.admin({ org: "club", ...b }, { warm: true }); if (r.status !== 200 && !b.may) throw new Error(b.action + ": " + r.status + " " + r.body.message); return r; };
  const conn = (await act({ action: "saveVendorConnection", companyCode: "SAMPLE", name: "Sample Supply", endpoints: { product: "https://supplier.example/p", ppc: "https://supplier.example/c", po: "https://supplier.example/o" }, credentials: { id: "a", password: "b" } })).body;
  await act({ action: "linkVendorConnectionBlanks", id: conn.id, blankIds: [1] });
  const tick = () => new Promise(r => setTimeout(r, 2));   // a purchase counts for the supplier orders placed before it, by its time
  const bad = []; let steps = 0, bought = 0;

  for (let seed = first; seed < first + count; seed++) {
    let x = seed * 2654435761 >>> 0; const rnd = (k) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % k; };
    d1._raw.exec("DELETE FROM order_payments; DELETE FROM order_items; DELETE FROM orders; DELETE FROM supplier_orders; DELETE FROM blank_restock_orders; DELETE FROM inventory_movements; DELETE FROM rate_limits; UPDATE blank_sizes SET quantity = 0");
    const log = [], got = []; let orders = 0, spare = 0, no = 0;   // spare: pieces nobody needs any more, or bought beyond what was asked for
    const active = () => d1.q("SELECT i.id, i.orderId, i.qty, i.blankOrderedAt o, i.blankReceivedAt r FROM order_items i JOIN orders d ON d.orderId = i.orderId WHERE COALESCE(i.cancelDate, '') = '' AND d.voidedAt IS NULL ORDER BY i.id");
    const waiting = () => active().filter(l => !l.o && !l.r), onHand = () => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = 1")[0].q;
    const coming = () => d1.q("SELECT id, linesJson FROM supplier_orders WHERE status = 'placed' AND cancelledAt IS NULL").filter(p => !got.includes(p.id));
    const toBuy = async () => { const r = (await db.getBlanksToOrder(d1, { includeUnpaid: true })).suppliers.flatMap(s => s.rows).find(y => y.blankId === 1); return r ? screenRow(r, true).toOrder : 0; };   // what the screen says
    const purchase = async (qty) => { await tick(); await act({ action: "receiveBlanks", blankId: 1, lines: [{ color: "Navy", size: "OSFA", qty, unitCost: 4 }], requestId: `sequence-${seed}-${++no}-request` }); await tick(); };
    const buy = async (how) => {
      const need = await toBuy(), ids = waiting().map(l => l.id); if (!need || !ids.length) return false;
      const qty = how === "less" ? Math.max(1, need - 1 - rnd(3)) : how === "more" ? need + 1 + rnd(3) : need; spare += Math.max(0, qty - need); bought++;
      await tick(); await act({ action: "placeSupplierOrder", connectionId: conn.id, lines: [{ blankId: 1, color: "Navy", size: "OSFA", qty }], itemIds: ids, poNumber: `PO-${seed}-${++no}` }); await tick();
      log.push(`${qty} bought of the ${need} asked for`); return true;
    };
    const markIn = async () => {
      let did = false; const due = active().filter(l => l.o && !l.r);
      for (const orderId of new Set(due.map(l => l.orderId))) { const r = await act({ action: "setFulfillmentStage", may: true, orderId, stage: "blankReceived", items: due.filter(l => l.orderId === orderId).map(l => ({ orderId, itemId: l.id })) }); did = did || r.status === 200; }
      return did;
    };
    const receive = async () => {
      const list = coming(); if (!list.length) return false;
      const qty = list.reduce((s, p) => s + JSON.parse(p.linesJson).reduce((t, l) => t + Number(l.qty), 0), 0); got.push(...list.map(p => p.id));
      await purchase(qty); await markIn(); log.push(`${qty} received`); return true;
    };
    const fromStock = async () => { let did = false; for (const orderId of new Set(waiting().map(l => l.orderId))) if ((await act({ action: "useBlanksFromStock", may: true, orderId })).status === 200) { did = true; log.push("blanks from stock for " + orderId); } return did; };
    try {
      for (let t = 0; t < 14; t++, steps++) {
        const a = active(), l = a[rnd(a.length || 1)], k = rnd(11);
        if (!a.length || (k <= 1 && orders < 5)) {
          const orderId = `Q${seed}-${++orders}`, items = rnd(3) ? [1 + rnd(5)] : [1 + rnd(4), 1 + rnd(4)];
          await db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" }, items.map(qty => ({ productId: "cap", name: "Example cap", type: "cap", size: "OSFA", qty, unitPrice: 10 })), { fillFromStock: true });
          await db.settleOrderBalance(d1, orderId, "paid"); log.push(`${orderId} placed: ${items.join(" + ")}`);
        } else if (k <= 4) {
          const qty = 1 + rnd(7); if (qty === l.qty) continue;
          await act({ action: "editOrder", orderId: l.orderId, updates: [{ itemId: l.id, productId: "cap", size: "OSFA", qty, name: "x" }], additions: [] }); spare += Math.max(0, l.qty - qty); log.push(`${l.orderId}: ${l.qty} changed to ${qty}`);
        } else if (k <= 6) await buy(["all", "all", "less", "more"][rnd(4)]);
        else if (k === 7) {
          const alone = a.filter(y => y.orderId === l.orderId).length === 1; spare += l.qty;
          if (alone) { await db.voidOrder(d1, l.orderId, "x", "test"); log.push(l.orderId + " voided"); }
          else if (rnd(2)) { await act({ action: "cancelLineItem", orderId: l.orderId, sheetRow: l.id, reason: "x" }); log.push(`${l.orderId}: its ${l.qty} cancelled`); }
          else { const more = rnd(2) ? [{ productId: "cap", size: "OSFA", qty: 1 + rnd(4) }] : []; await act({ action: "editOrder", orderId: l.orderId, updates: [], additions: more, removals: [{ itemId: l.id, reason: "x" }] }); log.push(`${l.orderId}: its ${l.qty} taken off${more.length ? ", " + more[0].qty + " added" : ""}`); }
        } else if (k === 8) await receive();
        else if (k === 9) await fromStock();
        else if (!coming().length) { const qty = 1 + rnd(3); spare += qty; await purchase(qty); log.push(qty + " put on the shelf"); }
      }
      for (let i = 0; i < 8; i++) { const did = [await buy("all"), await receive(), await fromStock(), await markIn()]; if (!did.some(Boolean)) break; }
      const need = active().reduce((s, l) => s + l.qty, 0), have = onHand(), left = active().filter(l => !l.r).length, asks = await toBuy();
      const why = have < need ? "not enough blanks" : have - need > spare ? "blanks bought twice" : left || asks ? "an order's blanks can't be marked in" : "";
      if (why) bad.push([seed, why, { have, need, spare, left, asks }, log]);
    } catch (e) { bad.push([seed, String(e.message), {}, log]); }
  }
  console.log(`${count} made-up sequences (${steps} steps, ${bought} supplier orders): enough blanks for every order, none bought twice, all marked in: ${!bad.length}`);
  for (const [seed, why, n, log] of bad.sort((a, b) => a[3].length - b[3].length).slice(0, 2)) console.log(`   ${seed}: ${why} ${JSON.stringify(n)}\n      ${log.join("\n      ")}`);
  if (count >= 30) console.log("they bought, and did things: " + (bought >= count && steps > count * 8));
  process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error(e); console.log("ran to the end: false"); process.exit(1); });
