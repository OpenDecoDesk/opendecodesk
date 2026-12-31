const { ok } = require("./testlib/check");
const { budgetShop, MAX_CART, BUDGET } = require("./testlib/budget-shop.js");

// Placing an online order on Cloudflare's Free plan: the whole request, with the emails and records written after the
// answer, stays well under the 50 queries Cloudflare allows, whatever is in the cart. Each is measured as a new isolate
// serves it, the most it can cost (testlib/query-count.js).
(async () => {
  const S = await budgetShop(), { d1, db } = S;
  const within = (what, r, most = BUDGET) => ok(`${what}: ${r.trips} queries (at most ${most})`, r.status === 200 && r.body.status !== "error" && r.trips <= most);

  console.log("=== A plain order ===");
  const by = {};
  for (const n of [1, 10, MAX_CART]) { const o = S.order(n); by[n] = await S.shop(o); within(`${n} line${n > 1 ? "s" : ""}`, by[n], 30);
    ok("…every line is on the order", S.lines(o.orderId).length === n); }
  // Which reads happen to be asked for together can move the count by one or two.
  ok("the count doesn't grow with the lines", Math.abs(by[MAX_CART].trips - by[1].trips) <= 2 && Math.abs(by[10].trips - by[1].trips) <= 2);
  const again = S.order(MAX_CART);
  await S.shop(again);
  within("the same order sent twice", await S.shop(again), 20);
  ok("…is still one order", d1.q("SELECT count(*) n FROM orders WHERE orderId = ?", again.orderId)[0].n === 1);

  console.log("\n=== With everything the shop offers ===");
  const codes = [];
  for (let i = 0; i < 5; i++) { const code = "SAVE" + i + "X"; await db.saveDiscountCode(d1, { code, kind: i < 4 ? "amount" : "shipping", amount: 1, maxUses: 1000, label: "x", note: "" }); codes.push(code); }
  const cards = [];
  for (let i = 0; i < 12; i++) { const c = await db.issueGiftCard(d1, { amountCents: 1000 + i, recipientName: "Sam", by: "test" }); cards.push({ code: c.code || c.card.code }); }
  d1._raw.exec("INSERT INTO customers (name, email, phone, addressJson, createdAt, updatedAt, allowNet30) VALUES ('Lee Sample', 'net@example.com', '', '', '2026-01-01', '2026-01-01', 1)");
  await d1.prepare("UPDATE orgs SET deliveryJson = ? WHERE orgId = 'club'").bind(JSON.stringify({ mode: "dates", rules: [{ kind: "weekly", weekday: "tue" }], label: "meeting", allowShipping: true })).run();
  await db.setOwnerEmailSettings(d1, { live: { orders: true } });
  await db.publishShop(d1, "club", "test");
  const est = await S.shop({ action: "estimateShipDate", orgId: "club", items: S.cart(MAX_CART) });
  within("the delivery dates offered", est, 25);
  const deliveryDate = est.body.delivery && est.body.delivery.day, neededBy = new Date(Date.now() + 40 * 864e5).toISOString().slice(0, 10);
  ok("(a delivery date is offered)", !!deliveryDate);
  within("five discount codes", await S.shop(S.order(MAX_CART, { discountCodes: codes })));
  const paid = S.order(MAX_CART, { giftCards: cards.splice(0, 3) });
  const byCard = await S.shop(paid);
  within("three gift cards", byCard);
  ok("…all three are used", byCard.body.giftCards.length === 3 && byCard.body.giftCards.every(c => c.ok && c.taken >= 10));
  const gift = await db.issueGiftCard(d1, { amountCents: 200000, recipientName: "Sam", by: "test" });
  const whole = S.order(MAX_CART, { giftCards: [{ code: gift.code || gift.card.code }] });
  d1._raw.exec("UPDATE ready_to_ship SET quantity = quantity + 40");
  within("one gift card that pays for all of it", await S.shop(whole));
  ok("…it's paid, and its lines in stock are taken from it", d1.q("SELECT paid FROM orders WHERE orderId = ?", whole.orderId)[0].paid === 1 && d1.q("SELECT count(*) n FROM order_items WHERE fromStock = 1 AND orderId = ?", whole.orderId)[0].n > 0);
  within("a card payment", await S.shop(S.order(MAX_CART, { paymentMethod: "Card" })));
  const all = (n) => S.order(n, { deliveryDate, neededBy, rush: true, discountCodes: codes, giftCards: cards.splice(0, 3), marketingOptIn: true, contact: "net@example.com", paymentMethod: "Net 30", poNumber: "PO-" + n });
  const full = all(MAX_CART);
  let done;
  // Exercise the worst case deterministically, including every expiry sweep.
  const random = Math.random;
  try { Math.random = () => 0; done = await S.shop(full); }
  finally { Math.random = random; }
  ok("the largest order exercised expiry cleanup", done.log.some(sql => sql.includes("DELETE FROM rate_limits")));
  within("all of it at once, on Net 30, from the largest cart", done);
  const row = d1.q("SELECT * FROM orders WHERE orderId = ?", full.orderId)[0];
  ok("…and all of it was done", !!row && !!row.net30HeldAt && row.deliveryDate === deliveryDate && row.rushFeeCents > 0 && row.discountCents > 0 && done.body.giftCards.every(c => c.ok) &&
    d1.q("SELECT count(*) n FROM discount_code_uses WHERE orderId = ?", full.orderId)[0].n === 5);
  within("…and with one line", await S.shop(all(1)));
})().catch((e) => { console.error(e); process.exit(1); });
