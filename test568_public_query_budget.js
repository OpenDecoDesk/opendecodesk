const { ok } = require("./testlib/check");
const { budgetShop, MAX_CART, BUDGET } = require("./testlib/budget-shop.js");

// The rest of what a customer or Stripe asks the site for, on Cloudflare's Free plan: the shop page, shipping, codes,
// the card page, the invoice page, downloads and Stripe's webhooks (testlib/query-count.js).
(async () => {
  const S = await budgetShop(), { d1, db } = S;
  const within = (what, r, most = BUDGET) => { ok(`${what}: ${r.trips} queries (at most ${most})`, r.status === 200 && r.body.status !== "error" && r.trips <= most);
    if (r.status !== 200 || r.trips > most) console.log("  " + r.status + " " + JSON.stringify(r.body).slice(0, 300)); return r; };
  const get = (path) => S.shop(undefined, { path });
  const charged = () => Number(S.stripe.filter(x => x.body["line_items[0][price_data][unit_amount]"]).pop().body["line_items[0][price_data][unit_amount]"]);
  const paidFor = (orderId, amount_total) => S.stripeEvent("checkout.session.completed", { id: "cs_" + orderId, payment_status: "paid", amount_total, payment_intent: "pi_" + orderId, metadata: { orderId, orgId: "club" } });

  console.log("=== Before an order ===");
  within("the shop's catalog", await get("/api/catalog"));
  within("shipping rates", await S.shop({ orgId: "club", zip: "80202", items: S.cart(MAX_CART) }, { path: "/api/shipping" }));
  within("the large order discount", await S.shop({ action: "largeOrderDiscount", orgId: "club", items: S.cart(MAX_CART) }));
  await db.saveDiscountCode(d1, { code: "SAVEONE", kind: "amount", amount: 1, maxUses: 10, label: "x", note: "" });
  within("a discount code checked", await S.shop({ action: "checkDiscountCode", orgId: "club", code: "SAVEONE", email: "alex@example.com", items: S.cart(MAX_CART) }));

  console.log("\n=== Paying ===");
  const card = S.order(MAX_CART, { paymentMethod: "Card" }), placed = await S.shop(card);
  ok("(unpaid, it holds no stock)", !(d1.q("SELECT count(*) n FROM order_items WHERE fromStock = 1 AND orderId = ?", card.orderId)[0].n > 0));
  within("the card page", await S.shop({ orderId: card.orderId, orgId: "club", checkoutToken: placed.body.checkoutToken }, { path: "/api/checkout" }));
  within("Stripe says it's paid", await paidFor(card.orderId, charged()));
  const row = () => d1.q("SELECT paid FROM orders WHERE orderId = ?", card.orderId)[0];
  ok("…and the order is", row().paid === 1);
  ok("…and its lines in stock are taken from it, in the same request", d1.q("SELECT count(*) n FROM order_items WHERE fromStock = 1 AND orderId = ?", card.orderId)[0].n > 0);
  const o = S.order(MAX_CART);
  await S.shop(o); await S.admin({ org: "club", action: "sendInvoice", orderId: o.orderId });
  const token = d1.q("SELECT token FROM order_invoices WHERE orderId = ?", o.orderId)[0].token;
  within("the invoice page", await get("/api/invoice?token=" + token));
  within("paying from it", await S.shop({ orderId: o.orderId, orgId: "club", invoiceToken: token }, { path: "/api/checkout" }));

  console.log("\n=== A gift card, bought ===");
  await db.setGiftCardSettings(d1, { on: true, sellOnline: true, amounts: [2500], minCents: 1000, maxCents: 50000 });
  const g = within("bought", await S.shop({ action: "buyGiftCard", orgId: "club", amountCents: 2500, recipientName: "Sam", recipientEmail: "sam@example.com", buyerName: "Al", buyerEmail: "al@example.com", requestId: "reqabcdefg1" }));
  within("paid: the card is made and emailed", await paidFor(g.body.orderId, 2500));
  ok("…once", d1.q("SELECT count(*) n FROM gift_cards")[0].n === 1);

  console.log("\n=== Twenty downloads ===");
  for (let i = 0; i < MAX_CART; i++) {
    await db.createProduct(d1, "club", { productId: "dig" + i, name: "File " + i, type: "cap", visible: true, noDesignNeeded: true, pricingMode: "flat", flatPrice: 5, digital: true });
    d1._raw.exec(`INSERT INTO product_files (orgId, productId, fileKey, fileName, bytes, createdAt) VALUES ('club', 'dig${i}', 'files/${i}.zip', 'f${i}.zip', 10, '2026-01-01T00:00:00Z')`);
  }
  await db.publishShop(d1, "club", "test");
  const files = { ...S.order(1, { paymentMethod: "Card" }), items: Array.from({ length: MAX_CART }, (_, i) => ({ productId: "dig" + i, size: "OSFA", qty: 1 })) };
  const ordered = within("ordered", await S.shop(files));
  await S.shop({ orderId: files.orderId, orgId: "club", checkoutToken: ordered.body.checkoutToken }, { path: "/api/checkout" });
  within("paid: the links are made and emailed", await paidFor(files.orderId, charged()));
  const link = S.mail.map(m => /api\/download\?[^"\\ <]+/.exec(JSON.stringify(m))).filter(Boolean).pop();
  within("the download page", await get("/" + link[0].replace(/&amp;/g, "&")));
  ok("…every file can be downloaded", d1.q("SELECT count(*) n FROM download_grants WHERE orderId = ?", files.orderId)[0].n === MAX_CART);
})().catch((e) => { console.error(e); process.exit(1); });
