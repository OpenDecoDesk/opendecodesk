process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");

// Home's flag for orders still unpaid a week after they were placed, the list behind it, and voiding them together
// (orders.js getStaleUnpaidOrders / bulkVoidOrders): which orders count, which are left out and why, and that it does
// what voiding one does. The real Worker, sign-in and SQL; Stripe is a stand-in. Invented shop and people.
const DAY = 864e5, ago = (days) => new Date(Date.now() - days * DAY).toISOString();
(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  const place = (orderId, days, qty = 1) => db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: ago(days) },
    [{ productId: "p1", name: "Example shirt", type: "shirt", size: "OSFA", qty, unitPrice: 24 }]);
  const set = (id, cols) => d1._raw.exec(`UPDATE orders SET ${cols} WHERE orderId = '${id}'`);
  const list = () => S.admin({ action: "getStaleUnpaidOrders" });
  const proof = () => S.confirm("void-unpaid");
  const voidThem = async (orderIds, more = {}) => S.admin({ action: "bulkVoidOrders", orderIds, reason: "Never paid", confirm: await proof(), ...more });
  const isVoid = (id) => !!d1.q("SELECT voidedAt FROM orders WHERE orderId = ?", id)[0].voidedAt;
  const as = (role) => d1._raw.exec(`UPDATE users SET role = '${role}'`);

  console.log("=== Which orders are flagged ===");
  await place("OLD-1", 30); await place("OLD-2", 8); await place("EDGE-IN", 7.01); await place("EDGE-OUT", 6.99);
  await place("PAID", 30); set("PAID", "paid = 1");
  await place("WORK", 30); set("WORK", "paidForWork = 1");
  await place("POD", 30); set("POD", "payOnDelivery = 1");
  await place("N30", 30); set("N30", "net30 = 1, poNumber = 'PO-1', poAcceptedAt = 't'");
  await place("N30-NOPO", 30); set("N30-NOPO", "net30 = 1");
  await place("HELD-OLD", 30); set("HELD-OLD", `net30HeldAt = '${ago(30)}', net30ConfirmSentAt = '${ago(20)}'`);
  await place("HELD-NEW", 30); set("HELD-NEW", `net30HeldAt = '${ago(30)}', net30ConfirmSentAt = '${ago(2)}'`);
  await place("VOID", 30); set("VOID", "voidedAt = 't'");
  await place("TEST", 30); set("TEST", "isTest = 1");
  await place("DONE", 30); set("DONE", "completedAt = 't'");
  await place("CANCELLED", 30); d1._raw.exec("UPDATE order_items SET cancelDate = 't' WHERE orderId = 'CANCELLED'");
  await place("PART", 20); await db.addOrderPayment(d1, "PART", 5, "Cash", "", { method: "cash" });
  let r = await list();
  ok("unpaid for more than 7 days, oldest first; not paid, pay on delivery, Net 30, void, test, completed or cancelled ones",
    r.status === 200 && r.body.orders.map(o => o.orderId).join() === "OLD-1,HELD-OLD,PART,OLD-2,EDGE-IN" && r.body.count === 5 && r.body.days === 7 && r.body.more === false);
  ok("one waiting for its Net 30 to be confirmed counts only once the last link sent is itself over a week old", r.body.orders.some(o => o.orderId === "HELD-OLD") && !r.body.orders.some(o => o.orderId === "HELD-NEW"));
  ok("each has its shop's name, and says why it can't be voided with the rest when it can't", r.body.orders.every(o => o.orgName === "Example Club") &&
    r.body.orders.filter(o => o.cantVoid).map(o => o.orderId).join() === "PART" && /payment on it/.test(r.body.orders.find(o => o.orderId === "PART").cantVoid));
  const home = () => S.admin({ action: "getDashboard", today: new Date().toISOString().slice(0, 10), blocks: ["orders"] });
  r = await home();
  ok("Home carries the count", r.status === 200 && r.body.unpaidOld.count === 5 && r.body.unpaidOld.days === 7);

  console.log("\n=== Voiding them together ===");
  r = await S.admin({ action: "bulkVoidOrders", orderIds: ["OLD-1"], reason: "x" });
  ok("asks for the password first", r.status === 403 && r.body.code === "confirm_needed" && !isVoid("OLD-1"));
  r = await S.admin({ action: "bulkVoidOrders", orderIds: ["OLD-1"], confirm: await S.confirm("void:OLD-1") });
  ok("…and one order's proof isn't one for the lot", r.status === 403 && !isVoid("OLD-1"));
  d1._raw.exec(`INSERT INTO discount_codes (id, code, kind, amountCents, maxUses, createdAt) VALUES (900, 'EXAMPLE', 'amount', 100, 5, 't')`);
  d1._raw.exec("INSERT INTO discount_code_uses (codeId, orderId, usedAt) VALUES (900, 'OLD-1', 't')");
  d1._raw.exec("INSERT INTO download_grants (orderId, itemId, fileKey, createdAt) SELECT orderId, id, 'k', 't' FROM order_items WHERE orderId = 'OLD-1'");
  const mails = S.mail.length;
  r = await voidThem(["OLD-1", "OLD-2", "PART", "PAID", "EDGE-OUT", "VOID", "POD", "NOT-THERE"]);
  const why = Object.fromEntries(r.body.skipped.map(s => [s.orderId, s.reason]));
  ok("the old unpaid ones are voided", r.status === 200 && r.body.voided.join() === "OLD-1,OLD-2" && isVoid("OLD-1") && isVoid("OLD-2") && r.body.left.length === 0);
  ok("one with money on it is left alone, with why", /payment on it/.test(why.PART) && !isVoid("PART"));
  ok("…so are a paid one, a newer one, a pay on delivery one, one already void and one that isn't there", !isVoid("PAID") && !isVoid("EDGE-OUT") && !isVoid("POD") &&
    /isn't on the list/.test(why["EDGE-OUT"]) && /isn't on the list/.test(why.POD) && /already voided/.test(why.VOID) && /wasn't found/.test(why["NOT-THERE"]));
  const log = d1.q("SELECT orderId, orgId, detail, actor FROM audit_log WHERE action = 'order.voided' ORDER BY id");
  ok("each has its own audit entry with the order as it was, the reason and who", log.map(l => l.orderId).join() === "OLD-1,OLD-2" && log.every(l => l.orgId === "club" && l.actor) &&
    JSON.parse(log[0].detail).reason === "Never paid" && JSON.parse(log[0].detail).total > 0 && JSON.parse(log[0].detail).items.length === 1);
  ok("the discount code is given back, the download link stops working, and nobody is emailed", !!d1.q("SELECT releasedAt FROM discount_code_uses WHERE orderId = 'OLD-1'")[0].releasedAt &&
    !!d1.q("SELECT revokedAt FROM download_grants WHERE orderId = 'OLD-1'")[0].revokedAt && S.mail.length === mails);
  r = await voidThem(["OLD-1"]);
  ok("the same again voids and records nothing more", r.body.voided.length === 0 && d1.q("SELECT count(*) n FROM audit_log WHERE action = 'order.voided'")[0].n === 2);
  ok("Home's count follows at once", (await home()).body.unpaidOld.count === 3);

  console.log("\n=== Left out: money, gift cards, made pieces, closed months ===");
  await place("GIFT", 20); await place("GAVE-BACK", 20); await place("MADE", 20); await place("SHUT", 40); await place("OK-1", 20);
  const card = await db.issueGiftCard(d1, { amountCents: 500, kind: "promo", reason: "test" });
  await db.redeemGiftCard(d1, { cardId: card.id, orderId: "GIFT", requestKey: "gift-key-1" });
  await db.addOrderPayment(d1, "GAVE-BACK", 5, "Cash", "", { method: "cash" });
  await db.addOrderPayment(d1, "GAVE-BACK", -5, "Refund", "", { method: "cash", kind: "refund" });
  d1._raw.exec("UPDATE order_items SET manufacturedQty = 1 WHERE orderId = 'MADE'");
  set("SHUT", "placedAt = '2026-01-15T18:00:00.000Z'"); d1._raw.exec("INSERT INTO closed_periods (month, closedAt) VALUES ('2026-01', 't')");
  r = await voidThem(["GIFT", "GAVE-BACK", "MADE", "SHUT", "OK-1"]);
  const kept = Object.fromEntries(r.body.skipped.map(s => [s.orderId, s.reason]));
  ok("gift card money, money since given back, a piece made, and a closed month each keep an order out", r.body.voided.join() === "OK-1" && /payment/.test(kept.GIFT) && /payment/.test(kept["GAVE-BACK"]) &&
    /made/.test(kept.MADE) && /month is closed/.test(kept.SHUT) && ["GIFT", "GAVE-BACK", "MADE", "SHUT"].every(id => !isVoid(id)));
  ok("…and the gift card still has nothing back on it", d1.q("SELECT count(*) n FROM order_payments WHERE orderId = 'GIFT' AND voidedAt IS NULL")[0].n === 1);
  await place("LATE-PAY", 20);
  await db.addOrderPayment(d1, "LATE-PAY", 24, "Stripe", "pi_late", { method: "card" });
  ok("an order paid between the look and the void isn't voided (the write checks again itself)", (await db.voidStaleUnpaidOrders(d1, [{ orderId: "LATE-PAY", orgId: "club", detail: {} }], { reason: "x" })).length === 0 && !isVoid("LATE-PAY") &&
    d1.q("SELECT count(*) n FROM audit_log WHERE action = 'order.voided' AND orderId = 'LATE-PAY'")[0].n === 0);

  console.log("\n=== Card pages still open ===");
  const pages = {}, asked = [], base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const m = /checkout\/sessions\/([^/]+)(\/expire)?$/.exec(String(url));
    if (!m) return base(url, init);
    asked.push(m[1] + (m[2] || ""));
    if (m[2] && pages[m[1]] === "open") pages[m[1]] = "expired";
    return { ok: true, status: 200, json: async () => ({ id: m[1], status: pages[m[1]], url: "https://checkout.stripe.test/x" }) };
  };
  const page = (orderId, status) => { pages["cs_" + orderId] = status;
    d1._raw.exec(`INSERT INTO checkout_sessions (orderId, sessionId, createdAt, expiresAt) VALUES ('${orderId}', 'cs_${orderId}', 't', '${new Date(Date.now() + 36e5).toISOString()}')`); };
  await place("CARD-OPEN", 20); page("CARD-OPEN", "open");
  await place("CARD-PAID", 20); page("CARD-PAID", "complete");
  r = await voidThem(["CARD-OPEN", "CARD-PAID"]);
  ok("an open card page is closed before its order is voided", r.body.voided.join() === "CARD-OPEN" && pages["cs_CARD-OPEN"] === "expired" && asked.includes("cs_CARD-OPEN/expire"));
  ok("…and an order just paid on its page isn't voided", !isVoid("CARD-PAID") && /just paid/.test(r.body.skipped[0].reason));

  console.log("\n=== Many at once ===");
  const many = Array.from({ length: 20 }, (_, i) => "MANY-" + i);
  for (const id of many) { await place(id, 15); page(id, "open"); }
  let left = many, trips = 0, calls = 0, rounds = 0; const done = [];
  while (left.length && rounds < 10) {
    asked.length = 0;
    r = await voidThem(left);
    done.push(...r.body.voided); left = r.body.left; trips = Math.max(trips, r.trips); calls = Math.max(calls, asked.length); rounds++;
  }
  ok(`20 orders, each with a card page open, in ${rounds} requests: at most ${trips} queries and ${calls} calls to Stripe in one`, done.length === 20 && many.every(isVoid) && trips <= BUDGET && calls <= 24 && trips + calls < 50);
  ok("more than 20 in one request are refused", (await voidThem(Array.from({ length: 21 }, (_, i) => "X-" + i))).status === 400);
  ok("…and so is none", (await voidThem([])).status === 400);

  console.log("\n=== Who may ===");
  await place("ROLE", 20);
  for (const role of ["staff", "production"]) {
    as(role);
    const [l, v, h] = [await list(), await voidThem(["ROLE"]), await home()];
    ok(`${role}: no list, no void and no count on Home, as for voiding one`, l.status === 403 && v.status === 403 && !("unpaidOld" in h.body) && !isVoid("ROLE"));
  }
  as("manager");
  ok("Manager, who may void one, has them", (await list()).status === 200 && (await home()).body.unpaidOld.count > 0 && (await voidThem(["ROLE"])).body.voided.join() === "ROLE");
})().catch(e => { console.error(e); ok("test589 ran to the end", false); });
