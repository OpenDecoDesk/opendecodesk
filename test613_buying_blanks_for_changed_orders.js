// Buying blanks for orders that change (repeat review 2026-12-22): an edited line buys only the difference, pieces freed by
// an edit stay with the supplier order they are on, an order marked made with new pieces to make is open again, the same
// stock never covers two lines, and an order nobody heard back about never reads as refused. Also: a shipping payment link
// asks only for what is owed, and a label Shippo gave no clear answer about isn't bought twice without asking. Real API.
process.env.TZ = "UTC";
const fs = require("fs");
const { budgetShop } = require("./testlib/budget-shop.js");
let failed = 0, finished = false;
const ok = (label, cond, got) => { if (!cond) failed++; console.log(label + ": " + !!cond); if (!cond && got !== undefined) console.log("   got " + JSON.stringify(got)); };
const env_ = (b) => `<?xml version="1.0"?><S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body>${b}</S:Body></S:Envelope>`;
const PART = `<ProductPart><partId>1001</partId><ColorArray><Color><colorName>Navy</colorName></Color></ColorArray><ApparelSize><labelSize>OSFA</labelSize></ApparelSize></ProductPart>`;
const TAKEN = () => new Response(env_("<SendPOResponse><transactionId>TX</transactionId></SendPOResponse>")), NOTHING = () => new Response("", { status: 504 });
const SAYS = (text, code = 999) => () => new Response(env_(`<SendPOResponse><ServiceMessageArray><ServiceMessage><code>${code}</code><description>${text}</description><severity>Error</severity></ServiceMessage></ServiceMessageArray></SendPOResponse>`));
const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
const screenRow = new Function(src.slice(src.indexOf("const blankRestockKey_"), src.indexOf("// A Blanks to order row's restock, under")) + "return blanksToOrderRow_;")();
const supplier = { answer: TAKEN, during: null }, shippo = { answer: null, bought: 0 };

(async () => {
  const S = await budgetShop({ products: 2 }), { d1, db } = S;
  S.env.VENDOR_CREDENTIALS_KEY = "an-invented-key-for-this-test-0123456789"; S.env.SHIPPO_API_KEY = "shippo_test_invented"; S.env.STRIPE_SECRET_KEY = "sk_test_invented";
  const inner = globalThis.fetch, paid = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url.url || url), body = String((init && init.body) || "");
    if (/checkout\/sessions$/.test(u)) paid.push(Number(new URLSearchParams(body).get("line_items[0][price_data][unit_amount]")));
    if (u.startsWith("https://api.goshippo.com/transactions")) { shippo.bought++; return shippo.answer(); }
    if (!u.startsWith("https://supplier.example/")) return inner(url, init);
    if (/GetProductRequest/.test(body)) return new Response(env_(`<GetProductResponse><Product><productId>C-1</productId><productName>x</productName><ProductPartArray>${PART}</ProductPartArray></Product></GetProductResponse>`));
    if (/SendPORequest/.test(body)) { if (supplier.during) await supplier.during(); return supplier.answer(); }
    return new Response("", { status: 404 });
  };
  d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('shipFrom', '{"name":"Example Shop","street1":"1 Main St","city":"Springfield","state":"OH","zip":"45503","phone":"3035550100","email":"shop@example.com"}');
    INSERT INTO blanks (id, name, vendor, sku, createdAt, updatedAt) VALUES (1, 'Plain cap', 'Sample Supply', 'C-1', 't', 't'), (2, 'Plain tote', 'Sample Supply', 'C-2', 't', 't');
    INSERT INTO blank_sizes (blankId, color, size, quantity, vendorPriceCents) VALUES (1, 'Navy', 'OSFA', 0, 400), (2, 'Natural', 'OSFA', 0, 300);`);
  for (const [id, blank, color] of [["cap", 1, "Navy"], ["tote", 2, "Natural"]]) {
    await db.createProduct(d1, "club", { productId: id, type: "cap", name: "Example " + id, pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true });
    await db.setBlankLink(d1, "club", id, "", "OSFA", blank, color, "OSFA");
  }
  await db.publishShop(d1, "club", "test");
  await db.setFeatures(d1, { ownGarments: true });
  const act = (b) => S.admin({ org: "club", ...b }, { warm: true });
  const place = async (id, items, extra = {}) => {
    await db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z", ...extra },
      items.map(([p, q]) => ({ productId: p, name: "Example " + p, type: "cap", size: "OSFA", qty: q, unitPrice: 10 })), { fillFromStock: true });
    if (!extra.unpaid) await db.settleOrderBalance(d1, id, "paid");
    return d1.q("SELECT id FROM order_items WHERE orderId = ? ORDER BY id", id).map(r => r.id);
  };
  const row = async (blankId = 1) => (await db.getBlanksToOrder(d1, { includeUnpaid: true })).suppliers.flatMap(s => s.rows).find(r => r.blankId === blankId);
  const toBuy = async (blankId = 1) => { const r = await row(blankId); return r ? screenRow(r, true).toOrder : 0; };   // what the screen says
  const line = (id) => d1.q("SELECT qty, manufacturedQty made, blankOrderedAt o, blankReceivedAt r, blankVendorOrderId po, blankPickId pick FROM order_items WHERE id = ?", id)[0];
  const edit = (orderId, updates, additions = []) => act({ action: "editOrder", orderId, updates: updates.map(([itemId, productId, qty, more]) => ({ itemId, productId, size: "OSFA", qty, name: "x", ...more })), additions: additions.map(([productId, qty]) => ({ productId, size: "OSFA", qty })) });
  const step = (orderId, ...stages) => stages.reduce((p, s) => p.then(() => db.setFulfillmentStage(d1, orderId, s, {})), Promise.resolve());
  const wipe = () => d1._raw.exec("DELETE FROM order_payments; DELETE FROM order_items; DELETE FROM orders; DELETE FROM supplier_orders; DELETE FROM blank_restock_orders; DELETE FROM inventory_movements; UPDATE blank_sizes SET quantity = 0;");
  const conn = (await act({ action: "saveVendorConnection", companyCode: "SAMPLE", name: "Sample Supply", endpoints: { product: "https://supplier.example/p", ppc: "https://supplier.example/c", po: "https://supplier.example/o" }, credentials: { id: "a", password: "b" } })).body;
  await act({ action: "linkVendorConnectionBlanks", id: conn.id, blankIds: [1] });
  let n = 0;
  const buy = (qty, itemIds) => act({ action: "placeSupplierOrder", connectionId: conn.id, lines: [{ blankId: 1, color: "Navy", size: "OSFA", qty }], itemIds, poNumber: "PO-" + (++n) });
  const po = () => d1.q("SELECT * FROM supplier_orders ORDER BY id DESC LIMIT 1")[0];

  console.log("=== The line that wasn't bought is cancelled ===");
  for (const [how, off] of [["cancelled", (o, id) => act({ action: "cancelLineItem", orderId: o, sheetRow: id, reason: "too many" })], ["cancelled in bulk", (o, id) => act({ action: "bulkCancelLineItems", sheetRows: [id], reason: "too many" })]]) {
    wipe(); const [bought, not] = await place("R-1", [["cap", 2], ["cap", 4]]); await buy(2, [bought, not]);
    const order = () => d1.q("SELECT blankOrderedAt o, blankReceivedAt r, manufacturedAt m FROM orders WHERE orderId = 'R-1'")[0], receive = () => act({ action: "setFulfillmentStage", orderId: "R-1", stage: "blankReceived", items: [{ orderId: "R-1", itemId: bought }] });
    ok(`2 of 6 bought: the order waits for the rest`, !!line(bought).o && !line(not).o && !order().o && (await receive()).status === 409);
    const c = await off("R-1", not);
    ok(`…the other 4 ${how}: its blanks are ordered`, c.status === 200 && !!order().o && !order().r, [c.body, order()]);
    const g = await receive(); ok("…and can be marked received, then made", g.status === 200 && !!order().r && (await act({ action: "setFulfillmentStage", orderId: "R-1", stage: "manufactured" })).status === 200 && !!order().m, g.body);
  }
  wipe(); { const [here, not] = await place("R-2", [["cap", 2], ["cap", 4]]); d1._raw.exec(`UPDATE order_items SET blankOrderedAt = 't1', blankReceivedAt = 't2' WHERE id = ${here}`);
    await act({ action: "cancelLineItem", orderId: "R-2", sheetRow: not, reason: "too many" }); const o = d1.q("SELECT blankOrderedAt o, blankReceivedAt r FROM orders WHERE orderId = 'R-2'")[0];
    ok("the other line's blanks were in already: the order's are in", o.o === "t1" && o.r === "t2", o);
    await act({ action: "cancelLineItem", orderId: "R-2", sheetRow: here, reason: "too many" }); ok("…every line cancelled: nothing else changes", d1.q("SELECT blankOrderedAt o FROM orders WHERE orderId = 'R-2'")[0].o === "t1"); }
  wipe(); n = 0;

  console.log("=== A line changed while its blanks are on order ===");
  let [a] = await place("A-1", [["cap", 3]]), r = await buy(3, [a]);
  ok("3 caps ordered for a line of 3", r.status === 200 && r.body.marked === 1 && line(a).po === "PO-1", r.body);
  await edit("A-1", [[a, "cap", 5]]);
  ok("raised to 5: 2 more to buy, not 5", await toBuy() === 2 && !line(a).o, await row());
  r = await act({ action: "cancelSupplierOrder", id: po().id });
  ok("that supplier order cancelled: nothing is on its way, all 5 are to buy", r.status === 200 && await toBuy() === 5, await row());
  wipe(); [a] = await place("A-2", [["cap", 10]]); await buy(10, [a]);
  await edit("A-2", [[a, "cap", 8]]); ok("lowered from 10 to 8: still on order", !!line(a).o && await toBuy() === 0);
  await edit("A-2", [[a, "cap", 10]]); ok("…and back to 10: nothing to buy, 10 are coming", await toBuy() === 0 && (await row()).restockOnOrder === 10, await row());
  await edit("A-2", [[a, "tote", 10]]); await edit("A-2", [[a, "cap", 10]]);
  ok("another garment and back: the same", await toBuy() === 0, await row());
  wipe(); [a] = await place("A-3", [["cap", 3]]); await step("A-3", "blankOrdered", "blankReceived");
  await edit("A-3", [[a, "cap", 5]]);
  ok("3 marked received but never counted into stock, raised to 5: 2 to buy", await toBuy() === 2, await row());
  wipe(); [a] = await place("A-4", [["cap", 3]]); await buy(3, [a]);
  await Promise.all([edit("A-4", [[a, "cap", 5]]), edit("A-4", [[a, "cap", 5]])]);
  ok("two people raise it at once: the 3 count once", (await row()).restockOnOrder === 3 && await toBuy() === 2, await row());

  console.log("\n=== Changing the garment ===");
  wipe(); [a] = await place("G-1", [["cap", 3]]); await step("G-1", "blankOrdered", "blankReceived");
  r = await act({ action: "setLineBlank", orderId: "G-1", itemId: a, blankId: 2, color: "Natural", size: "OSFA" });
  ok("caps in, then totes chosen for the line: totes are to buy, and the answer says so", r.status === 200 && !line(a).r && await toBuy(2) === 3 && r.body.blanksAgain.length === 1, r.body);
  await edit("G-1", [[a, "tote", 3]]);
  ok("the product changed: the garment chosen for the old one goes", line(a).pick === null);
  wipe(); [a] = await place("G-2", [["cap", 3]]); await step("G-2", "blankOrdered", "blankReceived");
  r = await edit("G-2", [[a, "cap", 3, { customerOwned: true }]]);
  if (r.status === 200) { await edit("G-2", [[a, "cap", 3, { customerOwned: false }]]); ok("the customer's own garment, and then not: its blanks aren't in any more", !line(a).r, line(a)); }
  else ok("the customer's own garment can be switched on for this test", false, r.body);

  console.log("\n=== An order already marked made ===");
  wipe(); [a] = await place("M-1", [["cap", 3]]); await step("M-1", "blankOrdered", "blankReceived", "manufactured", "qaPacked");
  r = await edit("M-1", [[a, "cap", 50]], [["tote", 10]]);
  const o = () => d1.q("SELECT manufacturedAt m, qaPackedAt q FROM orders WHERE orderId = 'M-1'")[0];
  ok("raised from 3 to 50 and 10 totes added: it isn't made any more, and says so", r.body.reopened === true && !o().m && !o().q, r.body);
  ok("…its 3 stay made; 47 caps and 10 totes are to buy", line(a).made === 3 && await toBuy(1) === 47 && await toBuy(2) === 10, [line(a), await row()]);
  wipe(); [a] = await place("M-1", [["cap", 3]]); await step("M-1", "blankOrdered", "blankReceived", "manufactured");
  r = await edit("M-1", [[a, "cap", 2]]);
  ok("a lower quantity leaves it made", r.body.reopened === false && !!o().m && line(a).made >= 2, r.body);

  console.log("\n=== The same pieces never cover two lines ===");
  wipe(); d1._raw.exec("UPDATE blank_sizes SET quantity = 2 WHERE blankId = 1");
  const [b1] = await place("S-1", [["cap", 3]]), [b2] = await place("S-2", [["cap", 3]]);
  r = await buy(1, [b1]); ok("2 on the shelf, 1 bought: the first line of 3 is covered", r.body.marked === 1 && await toBuy() === 3, await row());
  r = await buy(1, [b2]); ok("…1 more bought: the second line isn't (the 2 are taken)", r.body.marked === 0 && await toBuy() === 2, [r.body, await row()]);
  wipe(); [a] = await place("S-3", [["cap", 10]]); await buy(9, [a]); r = await buy(1, [a]);
  ok("a line of 10 bought as 9 and then 1: covered by the second", r.body.marked === 1, await row());
  [a] = await place("S-4", [["cap", 10]]); ok("…and the next line of 10 needs all 10", await toBuy() === 10, await row());

  console.log("\n=== No clear answer ===");
  wipe(); [a] = await place("U-1", [["cap", 3]]); supplier.answer = NOTHING; await buy(3, [a]);
  ok("a 504: not known", po().status === "unknown");
  supplier.answer = SAYS("Purchase order number already submitted"); r = await act({ action: "placeSupplierOrder", retryId: po().id });
  ok("sent again, and the supplier says it has it: still not known, never refused", po().status === "unknown" && r.body.code === "unknown", r.body);
  supplier.answer = SAYS("Authentication Credentials failed", 105); await act({ action: "placeSupplierOrder", retryId: po().id });
  ok("…nor when the second try is plainly refused", po().status === "unknown");
  await edit("U-1", [[a, "cap", 5]]);
  r = await act({ action: "confirmSupplierOrder", id: po().id });
  ok("\"It went through\", with the line raised to 5 since: placed, the line stays on the list, 2 to buy", r.status === 200 && po().status === "placed" && r.body.marked === 0 && await toBuy() === 2, [r.body, await row()]);
  r = await act({ action: "confirmSupplierOrder", id: po().id }); ok("…only once", r.status === 409);
  wipe(); [a] = await place("U-2", [["cap", 3]]); supplier.answer = TAKEN; supplier.during = async () => { supplier.during = null; await edit("U-2", [[a, "cap", 8]]); };
  r = await buy(3, [a]); ok("a line raised while the supplier was answering isn't marked ordered: 5 to buy", r.body.marked === 0 && !line(a).o && await toBuy() === 5, await row());
  d1._raw.exec("UPDATE supplier_orders SET status = 'sending', createdAt = '2026-11-02T12:00:00Z', lastShipmentCheckAt = NULL");
  ok("an order cut off while it was being sent reads as not known", (await db.listSupplierOrders(d1)).every(x => x.status === "unknown"));
  ok("…and can be sent again, once at a time", await db.claimSupplierOrderRetry(d1, po().id) && !(await db.claimSupplierOrderRetry(d1, po().id)));

  console.log("\n=== A shipping payment link ===");
  wipe(); const link = (orderId, more) => act({ action: "createShippingPaymentLink", orderId, ...more });
  await place("L-1", [["cap", 2]], { shippingCost: 8.25 }); r = await link("L-1");
  ok("paid in full, shipping included: nothing is asked", r.status === 400 && !paid.length, r.body);
  await place("L-2", [["cap", 2]], { shippingCost: 8.25, unpaid: true }); let had = await db.getOrderById(d1, "L-2");
  await db.addOrderPayment(d1, "L-2", had.balanceDue - 5, "", "", { method: "check" }); r = await link("L-2");
  ok("$5 of it still owed: $5 is asked, not $8.25", r.status === 200 && paid.pop() === 500, r.body);
  await place("L-3", [["cap", 2]], { shippingCost: 8.25, unpaid: true }); r = await link("L-3");
  ok("nothing paid yet: the shipping only", r.status === 200 && paid.pop() === 825, r.body);
  d1._raw.exec("UPDATE orders SET voidedAt = '2026-11-03T00:00:00Z' WHERE orderId = 'L-3'"); r = await link("L-3");
  ok("a voided order: none", r.status === 409 && !paid.length);

  console.log("\n=== A label Shippo gave no clear answer about ===");
  await place("P-1", [["cap", 2]], { shippingCost: 8.25, shippingAddress: { name: "Pat Example", line1: "1 Main St", city: "Denver", state: "CO", zip: "80202" } });
  const label = async (more) => S.admin({ action: "purchase", org: "club", orderId: "P-1", carrierId: "0123456789abcdef0123456789abcdef", serviceToken: "usps_priority", parcel: { length: 9, width: 6, height: 2, weightOz: 8 }, weightOz: 8, ...more }, { warm: true, path: "/api/shippo-label" });
  shippo.answer = () => new Response("<html>Gateway time-out</html>", { status: 504 }); r = await label();
  ok("a 504: the answer says a label may have been bought", r.status === 502 && r.body.code === "label_unclear" && shippo.bought === 1, r);
  r = await label(); ok("the next try asks first and buys nothing", r.status === 409 && r.body.code === "label_unclear" && r.body.asked === true && shippo.bought === 1, r);
  shippo.answer = () => Response.json({ object_id: "tx1", status: "SUCCESS", tracking_number: "1Z", label_url: "https://shippo.example/l.pdf", rate: { amount: "5.10", provider: "USPS", servicelevel: { name: "Priority" } } });
  r = await label({ replaceExisting: true }); ok("told to go on, it buys one", r.status === 200 && shippo.bought === 2, r);
  r = await label(); ok("…and then the order has a label", r.status === 409 && r.body.code === "label_exists", r);
  await place("P-2", [["cap", 2]], { shippingCost: 8.25, shippingAddress: { name: "Pat Example", line1: "1 Main St", city: "Denver", state: "CO", zip: "80202" } });
  const label2 = (more) => label({ orderId: "P-2", ...more }), asks = async () => { const n = shippo.bought, x = await label2(); return x.status === 409 && x.body.code === "label_unclear" && x.body.asked === true && shippo.bought === n; };
  shippo.answer = () => Response.json({ detail: "Internal error" }, { status: 500 }); r = await label2();
  ok("an error page in JSON is no clear answer either", r.status === 502 && r.body.code === "label_unclear" && await asks(), r);
  shippo.answer = () => { throw new Error("cut off"); }; r = await label2({ replaceExisting: true }); ok("nor is a connection that breaks", r.body.code === "label_unclear" && await asks(), r);
  shippo.answer = () => Response.json({ status: "ERROR", messages: [{ text: "The address isn't deliverable" }] }); r = await label2({ replaceExisting: true });
  ok("Shippo says it sold none: the next try goes straight through", r.status === 502 && /isn't deliverable/.test(r.body.message) && !(await asks()), r);
  shippo.answer = () => Response.json({ carrier_account: ["Unknown carrier account"] }, { status: 400 }); r = await label2(); ok("…and the same for a request it turned down", r.status === 502 && !(await asks()), r);
  shippo.answer = () => { d1._raw.exec("ALTER TABLE shipping_labels RENAME TO labels_away"); return Response.json({ object_id: "tx2", status: "SUCCESS", tracking_number: "1Z2", label_url: "https://shippo.example/2.pdf", rate: { amount: "5.10", provider: "USPS" } }); };
  r = await label2(); d1._raw.exec("ALTER TABLE labels_away RENAME TO shipping_labels");
  ok("bought but not recorded: it says so, and the next try asks", r.status === 200 && /couldn't be recorded/.test(r.body.warning || "") && await asks(), r);

  console.log("\n=== Pieces on the shelf that belong to an order waiting for the rest ===");
  const shelf = async (qty) => act({ action: "receiveBlanks", blankId: 1, lines: [{ color: "Navy", size: "OSFA", qty, unitCost: 4 }], requestId: "shelf-" + (++n) + "-request" });
  const fromStock = (orderId) => act({ action: "useBlanksFromStock", orderId });
  supplier.answer = TAKEN; wipe(); await shelf(6); [a] = await place("N-1", [["cap", 10]]); await new Promise(x => setTimeout(x, 5)); await buy(4, [a]);
  const [zb2] = await place("N-2", [["cap", 6]]);
  ok("(6 on the shelf, 10 needed, 4 bought: all 10 are ordered)", !!line(a).o && JSON.parse(po().linesJson)[0].restockQty === -6);
  r = await fromStock("N-2"); ok("another order can't take those 6, and stays on Blanks to order for all it needs", r.status !== 200 && !line(zb2).o && await toBuy() === 6 && !(await db.markBlanksInStock(d1, [{ orderId: "N-2" }], () => true))[0].blanksInStock, r);
  await new Promise(x => setTimeout(x, 5)); await shelf(4);
  r = await fromStock("N-2"); ok("nor once the 4 are in, before anybody marks the first order's blanks received", r.status !== 200 && await toBuy() === 6, r);
  await step("N-1", "blankReceived"); ok("marked received: the 10 are set aside for it, counted once", !!line(a).r && await toBuy() === 6 && (await row()).reserved === 10, await row());
  await shelf(6); r = await fromStock("N-2"); ok("with 6 more in, the second order gets its own", r.status === 200 && !!line(zb2).r, r);
  wipe(); await shelf(6); [a] = await place("N-3", [["cap", 10]]); await new Promise(x => setTimeout(x, 5)); await buy(4, [a]);
  await act({ action: "cancelLineItem", org: "club", sheetRow: a, orderId: "N-3", reason: "changed their mind" });
  await place("N-4", [["cap", 10]]); ok("cancelled: its 6 on the shelf and the 4 coming are free again, so 10 for another order need none", await toBuy() === 0 && (await row()).restockOnOrder === 4, await row());
  wipe(); [a] = await place("N-5", [["cap", 5]]); await db.markItemsBlankOrdered(d1, [a], { vendor: "Sample Supply", vendorOrderId: "PHONE-1" });
  await db.voidOrder(d1, "N-5", "test"); await place("N-6", [["cap", 5]]);
  ok("an order voided with 5 on order (by phone): they are on their way, not bought again", await toBuy() === 0 && (await db.listRestockOrders(d1)).length === 1 && /PHONE-1, was for N-5 \(voided\)/.test((await db.listRestockOrders(d1))[0].reference));
  await db.voidOrder(d1, "N-5", "again"); ok("…once, however often it is voided", (await db.listRestockOrders(d1)).length === 1);

  console.log("\n=== A list that is out of date ===");
  wipe(); let sent = 0; supplier.answer = () => { sent++; return TAKEN(); };
  [a] = await place("O-1", [["cap", 3]]); const [zc2] = await place("O-2", [["cap", 2]]);
  await buy(5, [a, zc2]); r = await buy(5, [a, zc2]);
  ok("a second person orders the same lines: nothing is sent, and it names the order that has them", r.status === 409 && r.body.code === "stale" && sent === 1 && /O-1 \(ordered, PO PO-\d+\); O-2/.test(r.body.message) && d1.q("SELECT id FROM supplier_orders").length === 1, r);
  const [zc3] = await place("O-3", [["cap", 2]]); await act({ action: "cancelLineItem", org: "club", sheetRow: zc3, orderId: "O-3", reason: "no" }); r = await buy(2, [zc3]);
  ok("the same for a line cancelled since", r.status === 409 && /O-3 \(cancelled\)/.test(r.body.message) && sent === 1, r);
  r = await buy(4, []); ok("an order for stock alone still goes", r.status === 200 && sent === 2, r);
  const [zc4] = await place("O-4", [["cap", 1]]); let twin;
  supplier.answer = TAKEN; supplier.during = async () => { supplier.during = null; twin = await buy(1, [zc4]); }; r = await buy(1, [zc4]);
  ok("two people at the same moment: one order goes, the other is told", r.status === 200 && twin.status === 409 && twin.body.code === "stale" && d1.q("SELECT id FROM supplier_orders WHERE itemIdsJson = ?", JSON.stringify([zc4])).length === 1, twin);
  const [zc5] = await place("O-5", [["cap", 1]]); supplier.answer = SAYS("No such part"); r = await buy(1, [zc5]); const refused = po(); supplier.answer = TAKEN; await buy(1, [zc5]);
  r = await act({ action: "placeSupplierOrder", retryId: refused.id }); ok("Send again on a refused order whose lines were bought since: not sent", r.status === 409 && r.body.code === "stale" && d1.q("SELECT status FROM supplier_orders WHERE id = ?", refused.id)[0].status === refused.status, r);
  finished = true;
})().catch((e) => { failed++; console.error(e); }).finally(() => { if (!finished) failed++; console.log(failed ? "\nFAILED " + failed : "\nall passed"); process.exit(failed ? 1 : 0); });
