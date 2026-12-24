// A shipping label starts from the box and weight the customer's quote used: the shop's own package sizes and the empty
// box's weight. Real requests through the Worker; Shippo is a stand-in that notes the parcel it was asked about.
process.env.TZ = "UTC";
const fs = require("fs");
const { ok } = require("./testlib/check");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");
const { JSDOM } = require("jsdom");
const ADDR = { name: "Pat Example", line1: "1 Main St", city: "Denver", state: "CO", zip: "80202" };
// Sizes no fallback has, so a fallback box can't pass for one of these.
const SIZES = [
  { key: "mailer", name: "Mailer", length: 10, width: 8, height: 1, packingCost: 0, boxWeightOz: 1.5, maxShirts: 2, maxCaps: 0, maxSweatshirts: 0, maxWeightOz: 20 },
  { key: "cube", name: "Cube", length: 11, width: 11, height: 7, packingCost: 1, boxWeightOz: 9, maxShirts: 8, maxCaps: 6, maxSweatshirts: 2, maxWeightOz: 100 },
];

(async () => {
  const S = await budgetShop({ products: 2 }), { d1, db } = S;
  const parcels = [], inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url.url || url), body = init && init.body ? JSON.parse(init.body) : {};
    if (u === "https://api.goshippo.com/shipments/") { parcels.push(body.parcels[0]);
      return Response.json({ rates: [{ amount: "8.40", provider: "USPS", servicelevel: { name: "Ground", token: "usps_ground" }, carrier_account: "0123456789abcdef0123456789abcdef", currency: "USD", estimated_days: 3 }] }); }
    if (u === "https://api.goshippo.com/transactions/") { parcels.push(body.shipment.parcels[0]); return Response.json({ object_id: "tx" + parcels.length, status: "SUCCESS", tracking_number: "1Z", label_url: "https://shippo.example/l.pdf", rate: { amount: "5.10", provider: "USPS" } }); }
    return inner(url, init);
  };
  const last = () => parcels[parcels.length - 1], shape = (p) => [p.length, p.width, p.height, p.weight].map(Number).join(" ");
  await db.setShipFromAddress(d1, { name: "Example Shop", street1: "1 Main St", city: "Springfield", state: "OH", zip: "45503", phone: "3035550100", email: "shop@example.com" });
  for (const [id, type, weightOz, more] of [["tee", "shirt", 6], ["cap", "cap", 4], ["mug", "mug", 12], ["file", "shirt", 5, { digital: true }]])
    await db.createProduct(d1, "club", { productId: id, type, name: "Example " + id, pricingMode: "flat", flatPrice: 10, visible: true, noDesignNeeded: true, weightOz, ...more });
  d1._raw.exec("UPDATE products SET digital = 1 WHERE productId = 'file'");
  await db.publishShop(d1, "club", "test");
  const place = (id, items, extra = {}) => db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z", shippingAddress: ADDR, ...extra },
    items.map(([p, q, type]) => ({ productId: p, name: "Example " + p, type: type || (p === "cap" ? "cap" : "shirt"), size: "OSFA", qty: q, unitPrice: 10 })));
  const quote = (items) => { d1._raw.exec("DELETE FROM rate_limits"); return S.shop({ zip: "80202", items: items.map(([productId, qty]) => ({ productId, qty })) }, { path: "/api/shipping" }); };
  const rates = (orderId, more) => S.admin({ action: "rates", org: "club", orderId, ...more }, { path: "/api/shippo-label" });
  const act = (b) => S.admin({ org: "club", ...b }, { warm: true });
  const lineId = (orderId, p) => d1.q("SELECT id FROM order_items WHERE orderId = ? AND productId = ?", orderId, p)[0].id;

  console.log("=== The shop's own sizes ===");
  await db.setBoxPresets(d1, SIZES);
  let n = 0;
  for (const [what, items, oz] of [["2 shirts", [["tee", 2]], 12], ["2 shirts and 3 caps", [["tee", 2], ["cap", 3]], 24], ["2 shirts and a download", [["tee", 2], ["file", 1]], 12]]) {
    const q = await quote(items), asked = shape(last()), id = "Q-" + (++n);
    await place(id, items, { totalWeightOz: oz });
    const r = await rates(id);
    ok(`${what}: the label asks about the parcel the customer was quoted for (${asked})`, q.status === 200 && r.status === 200 && parcels.length === n * 2 && shape(last()) === asked);
    ok("…and says what the weight is made of", r.body.weightOz === Number(last().weight) && r.body.contentsWeightOz === oz && r.body.contentsWeightOz + r.body.boxWeightOz === r.body.weightOz && r.body.noBoxFits === false);
    ok(`…in ${r.trips} queries, within the budget`, r.trips <= BUDGET);
  }
  let r = await S.admin({ action: "purchase", org: "club", orderId: "Q-1", carrierId: "0123456789abcdef0123456789abcdef", serviceToken: "usps_ground" }, { path: "/api/shippo-label" });
  ok("a label bought without changing anything is for the same box and weight", r.status === 200 && shape(last()) === "10 8 1 13.5");

  console.log("\n=== The order changed since it was placed ===");
  await place("C-1", [["tee", 2], ["cap", 3]], { totalWeightOz: 24 });
  await act({ action: "cancelLineItem", orderId: "C-1", sheetRow: lineId("C-1", "cap"), reason: "too many" });
  await rates("C-1"); ok("a cancelled line isn't in the box or the weight", shape(last()) === "10 8 1 13.5");
  await act({ action: "editOrder", orderId: "C-1", updates: [{ itemId: lineId("C-1", "tee"), productId: "tee", size: "OSFA", qty: 6, name: "x" }], additions: [] });
  await rates("C-1"); ok("2 shirts made 6: the bigger box, and the weight of 6", shape(last()) === "11 11 7 45");
  await place("C-2", [["tee", 2]]); await rates("C-2");
  ok("an order entered with no weight: the items' weight from the catalog", shape(last()) === "10 8 1 13.5");
  await place("C-3", [["gone", 2]], { totalWeightOz: 14 }); await rates("C-3");
  ok("a product no longer in the catalog: the weight saved with the order", shape(last()) === "10 8 1 15.5");
  await place("C-4", [["mug", 1, "mug"]], { totalWeightOz: 12 }); r = await rates("C-4");
  ok("items none of the shop's sizes fit: a 12 inch box to start from, and the answer says so", shape(last()) === "12 12 12 12" && r.body.noBoxFits === true);

  console.log("\n=== What staff chose ===");
  await place("S-1", [["tee", 2]], { totalWeightOz: 12 });
  const save = (id, more) => act({ action: "setShippingInfo", orderId: id, shippingAddress: ADDR, shippingCost: 0, shippingMethod: "", totalWeightOz: 30, ...more });
  await save("S-1", { parcelLength: 11, parcelWidth: 11, parcelHeight: 7 });
  await rates("S-1"); ok("the box and weight saved on the order are used, with that box's own weight", shape(last()) === "11 11 7 39");
  await save("S-1", { parcelLength: 20, parcelWidth: 5, parcelHeight: 5 });
  await rates("S-1"); ok("a box of another size: its measurements, and nothing made up for its weight", shape(last()) === "20 5 5 30");
  await save("S-1"); r = await rates("S-1"); ok("a weight saved without a box is kept too, and the catalog's is given beside it", shape(last()) === "10 8 1 31.5" && r.body.catalogWeightOz === 12);
  const six = (id) => act({ action: "editOrder", orderId: id, updates: [{ itemId: lineId(id, "tee"), productId: "tee", size: "OSFA", qty: 6, name: "x" }], additions: [] });
  await place("S-2", [["tee", 2]], { totalWeightOz: 12 }); await save("S-2", { totalWeightOz: 12, shippingAddress: { ...ADDR, line1: "2 Main St" } }); await six("S-2");
  await rates("S-2"); ok("only the address was fixed: the weight still follows the items", shape(last()) === "11 11 7 45");
  await save("S-2", { totalWeightOz: 33 }); await save("S-2", { totalWeightOz: 33, shippingAddress: { ...ADDR, line1: "3 Main St" } });
  await rates("S-2"); ok("…until someone types a weight, which then stays", shape(last()) === "11 11 7 42");
  await place("S-3", [["tee", 2]], { totalWeightOz: 12 }); await db.insertAuditLog(d1, { orgId: "club", orderId: "S-3", action: "order.shipping_set", actor: "admin", detail: { shippingCost: 0 } }); await six("S-3");
  await rates("S-3"); ok("saved before that was noted: the weight on file is kept, as it was", shape(last()) === "11 11 7 21");
  r = await rates("Q-2", { weightOz: 50, parcel: { length: 9, width: 9, height: 9 } });
  ok("a box and weight typed in the label window are taken as they are", shape(last()) === "9 9 9 50" && r.body.weightOz === 50);
  await rates("Q-2", { parcel: { length: 10, width: 8, height: 1 } });
  ok("only the box changed: the items and that box's weight", shape(last()) === "10 8 1 25.5");

  console.log("\n=== No sizes saved ===");
  d1._raw.exec("DELETE FROM global_settings WHERE key = 'boxPresets'");
  await quote([["tee", 2]]); const asked = shape(last()); await rates("Q-1");
  ok("the same built-in box as the quote", shape(last()) === asked);

  console.log("\n=== Shipping, quote to follow: the same box question as the quote ===");
  await db.setBoxPresets(d1, SIZES);
  // 9 heavy shirts by their blank's weight only (the product has none of its own): no size takes 162 oz.
  d1._raw.exec("UPDATE products SET weightOz = NULL WHERE productId = 'tee'; INSERT INTO blanks (id, name, vendor, createdAt, updatedAt) VALUES (77, 'Heavy tee', 'Sample Supply', 't', 't'); INSERT INTO blank_sizes (blankId, color, size, quantity, weightOz) VALUES (77, '', 'OSFA', 0, 18);");
  await db.setBlankLink(d1, "club", "tee", "", "OSFA", 77, "", "OSFA"); await db.publishShop(d1, "club", "test");
  const order = (id, items) => { d1._raw.exec("DELETE FROM rate_limits"); return S.shop({ orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Venmo", manualShipping: true, shippingAddress: ADDR,
    items: items.map(([productId, qty]) => ({ productId, size: "OSFA", qty })) }); };
  let q = await quote([["tee", 6]]);
  ok("6 shirts that weigh 18 oz each by their blank: no size takes them, the quote is to follow", q.body.manualShipping === true);
  r = await order("M-1", [["tee", 6]]); ok("…and the order is taken that way", r.status === 200);
  if (r.status !== 200) console.log("   " + JSON.stringify(r.body));

  console.log("\n=== The label window ===");
  const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
  const cut = (a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)));
  const dom = new JSDOM("<body></body>", { runScripts: "dangerously", url: "https://admin.example.com/" }), w = dom.window, d = w.document;
  const asks = [];
  w.answer = { status: "ok", rates: [{ provider: "USPS", service: "Ground", amount: 8.4, currency: "USD", carrierId: "c", serviceToken: "usps_ground" }], parcel: { length: "10", width: "8", height: "1" }, weightOz: 13.5, contentsWeightOz: 12, boxWeightOz: 1.5, noBoxFits: false };
  w.fetch = async (u, init) => { const b = JSON.parse(init.body); asks.push(b); return { ok: true, json: async () => b.action === "getBoxPresets" ? { status: "ok", presets: SIZES } : b.action === "rates" ? w.answer : { status: "error", message: "stopped here" } }; };
  w.eval(`var adminKey = "x", _boxPresetsCache = null; const escapeHtml = (s) => String(s == null ? "" : s), adminMoney_ = (n) => "$" + Number(n).toFixed(2), showToast = () => {}, adminSessionEnded_ = () => {}, overlayWindow_ = () => {};
    ${cut("const DEFAULT_BOX_PRESETS", "// Saves the package sizes; returns")}
    ${cut("function attrSel_(", "\n")}
    ${cut("async function shipOrder(", "\n}\n") + "\n}"}; window._ordersCache = { club: [{ orderId: "Q-1", parcelLength: 11, parcelWidth: 11, parcelHeight: 7 }] }; window.ship = shipOrder; window.warm = fetchBoxPresets;`);
  await w.warm();
  const open = async () => { const done = w.ship("club", "Q-1"); for (let i = 0; i < 50 && !d.querySelector("#labelWeight"); i++) await new Promise(res => setTimeout(res, 5)); return done; };
  open(); await new Promise(res => setTimeout(res, 60));
  const f = (id) => d.querySelector("#" + id), pick = (key) => { f("labelBox").value = key; f("labelBox").dispatchEvent(new w.Event("change")); };
  ok("it opens on the box the rates are for, with the items' and the box's weight", f("labelBox").value === "mailer" && f("labelWeight").value === "13.5" && /Items 12 oz \+ box 1\.5 oz/.test(f("shipRateForm").textContent));
  pick("cube"); ok("another box: the weight follows it", f("labelWeight").value === "21");
  pick("custom"); ok("a custom box: the items' weight", f("labelWeight").value === "12");
  f("labelWeight").value = "40"; f("labelWeight").dispatchEvent(new w.Event("input")); pick("mailer");
  ok("a weight someone typed stays when the box changes", f("labelWeight").value === "40");
  f("labelRefreshBtn").click(); await new Promise(res => setTimeout(res, 20));
  ok("…and is what the new rates are asked for", asks[asks.length - 1].weightOz === 40 && asks[asks.length - 1].parcel.length === "10");
  d.querySelector(".admin-pass-overlay").remove(); w.answer = { ...w.answer, noBoxFits: true, parcel: { length: "12", width: "12", height: "12" }, boxWeightOz: 0, weightOz: 12 };
  open(); await new Promise(res => setTimeout(res, 60));
  ok("nothing fits: the window says so", !!f("labelNoBox") && !f("labelOtherWeight"));
  d.querySelector(".admin-pass-overlay").remove(); w.answer = { ...w.answer, noBoxFits: false, catalogWeightOz: 45 };
  open(); await new Promise(res => setTimeout(res, 60));
  ok("a weight saved before the items changed: the window gives the catalog's too", /come to 45 oz/.test(f("labelOtherWeight").textContent) && !f("labelNoBox"));
  process.exit();
})().catch(e => { console.error(e); process.exit(1); });
