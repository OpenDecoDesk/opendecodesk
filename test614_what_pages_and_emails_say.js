// What pages and emails say (repeat review 2026-12-22): a design's thread colours are saved as numbers only (Run order
// prints them); the "payment received" page shows an order number, not any words a link carries; a voided order sends no
// "you owe" email; a cancelled item's email has no empty "Reason:"; the morning roll-up's subject always says something;
// and the reason typed for a cancelled item is known to go to the customer. Real API, the rest from the page's own code.
process.env.TZ = "UTC";
const fs = require("fs");
const { budgetShop } = require("./testlib/budget-shop.js");
let failed = 0, finished = false;
const ok = (label, cond, got) => { if (!cond) failed++; console.log(label + ": " + !!cond); if (!cond && got !== undefined) console.log("   got " + JSON.stringify(got)); };
const read = (f) => fs.readFileSync(__dirname + "/" + f, "utf8"), admin = read("public/admin.js"), shop = read("public/storefront.js");

(async () => {
  const S = await budgetShop({ products: 1 }), { d1, db, env } = S, mail = S.mail;
  const email = await import("./functions/_lib/email.js");
  const act = (b) => S.admin({ org: "club", ...b }, { warm: true });

  console.log("=== Thread colours ===");
  const design = await db.saveDesign(d1, "club", { name: "Example mark" }), designId = Number((design && design.id) || design);
  const bad = [{ needle: "<img src=x onerror=alert(1)>", threadId: 1 }, { needle: 1, threadId: "7" }, { needle: 2, threadId: "<b>x</b>", more: "<i>" }, { needle: 1.5, threadId: 1 }, { needle: 1000, threadId: 1 }, null, 5, { more: "y" }, " Black ", { brand: "Example", code: 1801, name: "Red", needles: "<i>" }];
  const want = '[{"needle":1,"threadId":7},{"needle":2,"threadId":null},"Black",{"brand":"Example","code":"1801","name":"Red"}]';
  let r = await act({ action: "saveDesignVersion", designId, machineFileKey: "designs/1/a.dst", machineFileName: "a.dst", threadColors: bad });
  const saved = () => d1.q("SELECT threadColorsJson t FROM design_versions ORDER BY id DESC LIMIT 1")[0].t;
  ok("a design's file: only whole needle numbers, thread ids and colours given by name are kept", r.status === 200 && saved() === want, [r.body, saved()]);
  await act({ action: "updateDesignVersionColors", versionId: r.body.id, threadColors: [{ needle: 3, threadId: 4 }] });
  ok("…its colours corrected later", saved() === '[{"needle":3,"threadId":4}]', saved());
  await act({ action: "updateDesignVersionColors", versionId: r.body.id, threadColors: bad });
  ok("…the same rule there", saved() === want, saved());
  const item = await db.insertOrder(d1, { orderId: "T-1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check" }, ["Example", "Example two"].map(name => ({ productId: "p0", name, type: "cap", size: "M", qty: 1, unitPrice: 20 }))).then(() => d1.q("SELECT id FROM order_items WHERE orderId = 'T-1' ORDER BY id"));
  await db.addOrderItemDesign(d1, item[0].id, { machineFileKey: "order-files/1/a.dst", threadColors: bad });
  ok("…and on one order's own design", d1.q("SELECT threadColorsJson t FROM order_item_designs")[0].t === want);
  ok("Run order prints the needle as a number", /\$\{Number\(tc\.needle\) \|\| ""\}\./.test(admin) && !/\$\{tc\.needle\}/.test(admin));

  console.log("\n=== The payment page ===");
  const rule = new Function("params", shop.match(/const returnOrderId = [^\n]+/)[0] + " return returnOrderId;"), of = (v) => rule(new URLSearchParams(v == null ? "" : { orderId: v }));
  ok("an order number is shown", of("ANCI-LS-82863FC81EB7") === "ANCI-LS-82863FC81EB7" && of("#1001") === "#1001");
  ok("…words, addresses with spaces and long text aren't", of("Call 555 0100 to finish paying") === null && of("<b>x</b>") === null && of("x".repeat(80)) === null && of(null) === null);

  console.log("\n=== Emails ===");
  mail.length = 0;
  r = await act({ action: "resendEmail", orderId: "T-1" });
  ok("an unpaid order's email can be sent again", r.status === 200 && r.body.resent === "received" && mail.length === 1, r.body);
  mail.length = 0;
  r = await act({ action: "cancelLineItem", sheetRow: item[0].id, reason: "" });
  const text = () => JSON.stringify(mail);
  ok("an item cancelled with no reason: the email has no empty Reason", r.status === 200 && mail.length === 1 && /have been cancelled/.test(text()) && !/Reason/.test(text()), [r.body, mail.length]);
  mail.length = 0;
  await email.sendCancellationEmail(env, { orderId: "T-1", customerName: "Pat Example", contact: "pat@example.com" }, [{ name: "Example two", size: "M" }], "Out of stock", false);
  ok("…with one, it does", /Out of stock/.test(text()) && /Reason/.test(text()));
  ok("the window for cancelling says the reason goes to the customer, unless this install sends no email", /reasonLabel: adminDesktopNoEmail_\(\) \? "Reason \(optional, e\.g\.[^"]*" : "Reason \(optional\): it goes in the email to the customer"/.test(admin));
  mail.length = 0; d1._raw.exec("UPDATE orders SET voidedAt = '2026-11-03T00:00:00Z' WHERE orderId = 'T-1'");
  r = await act({ action: "resendEmail", orderId: "T-1" });
  ok("a voided order: no email about it, and it says why", r.status === 409 && /voided/.test(r.body.message) && !mail.length, r.body);
  ok("…and no button for it", (admin.match(/adminDesktopNoEmail_\(\) \|\| o\.voidedAt \|\| !can\("orders\.invoices", "edit"\)/g) || []).length === 2);

  console.log("\n=== The roll-up's subject ===");
  const subject = async (kind) => { mail.length = 0; await email.sendDailyDigestEmail(env, { notices: [{ kind, orderId: "T-1", orgId: "club", summary: "x", createdAt: "2026-11-02T12:00:00Z" }], orgNames: { club: "Example Club" } }); return (text().match(/Daily roll-up — [^"\\]*/) || [""])[0]; };
  for (const [kind, says] of [["quote", "1 quote answer"], ["invoice", "1 invoice answer"], ["po", "1 PO"]]) { const s = await subject(kind); ok(`only a ${kind} notice: "${says}"`, s.includes(says), s); }
  finished = true;
})().catch((e) => { failed++; console.error(e); }).finally(() => { if (!finished) failed++; console.log(failed ? "\nFAILED " + failed : "\nall passed"); process.exit(failed ? 1 : 0); });
