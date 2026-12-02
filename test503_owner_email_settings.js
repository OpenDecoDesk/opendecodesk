// Communications → Email settings (emails to the owner): the daily roll-up on or off, the "nothing new" email, a recurring
// expense alone, right-away emails and which kinds of news the roll-up lists — and the recurring expenses listed once,
// the morning after. Real SQL (sql.js), the real migrations, db.js, email.js, deliveryCheck.js, daily-digest.js,
// orders.js and permissions.js; invented data.
const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { MAIL_ENV, MAIL_OK, captureMail } = require("./testlib/mail-mock");

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const dbSrc = strip(read("functions/_lib/db.js"));
const lib = new Function(dbSrc + "\nreturn { insertOrder, recordSystemIssue, addOwnerNotice, getOwnerEmailSettings, buildOwnerEmailSettings, setOwnerEmailSettings, ownerNoticeKey, saveRecurringExpense, getRecurringExpensesForDigest, localToday };")();
const mail = new Function(dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\nreturn { sendStripePaymentNotification, sendDisputeNotification, sendEstimateResponseNotification, sendOwnerNewOrderEmail, sendPaymentProblemNotification };")();
const digest = new Function(strip(read("functions/_lib/http.js")) + "\n" +
  "function timingSafeEqual(a, b){ return typeof a === 'string' && a === b; }\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const checkSupplierShipments = async () => ({ checked: 0, errors: [] });\n" +
  dbSrc + "\n" + strip(read("functions/_lib/email.js")) + "\n" + strip(read("functions/_lib/deliveryCheck.js")) + "\n" + strip(read("functions/api/daily-digest.js")) +
  "\nreturn { runDailyDigest };")();
const api = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" + strip(read("functions/_lib/catalogValidation.js")) + "\n" +
  strip(read("functions/_lib/permissions.js")) + "\n" +
  "const __as = { role: null };\n" +
  "const requireAdmin = async (env, host, key, request, msg, need) => roleAllows(__as.role, need) ? null : new Response(JSON.stringify({ status: 'error', code: 'forbidden', message: 'Your role can\\'t do this.' }), { status: 403 });\n" +
  "const adminActor = () => 'pat@example.test';\n" +
  "const adminUser = () => __as.role ? { id: 7, role: __as.role.key, roleInfo: __as.role } : null;\n" +
  "const adminCan = (request, fn, level) => !!__as.role && permRank(effectiveLevel(__as.role, fn)) >= permRank(level || 'read');\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} });\n" +
  "const checkShippedDeliveries = async () => ({ inTransit: [], delivered: [], pickedUp: [], awaitingPickup: [] });\n" +
  dbSrc + "\n" + strip(read("functions/api/orders.js")) +
  "\nreturn { post: onRequestPost, as: __as, DEFAULT_ROLES, ACTION_PERM };")();

let pass = 0, fail = 0;
const ok = (d, c) => { console.log(d + ":", !!c); c ? pass++ : fail++; };
const newDb = async () => {
  const d = await createD1();
  d._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d.execFile(read("migrations/" + f));
  d._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t')");
  require("./testlib/vendors.js").seedVendors(d);
  return d;
};
const order = (d, orderId, extra) => lib.insertOrder(d, { orderId, orgId: "acme", customerName: "Cust " + orderId, contact: orderId.toLowerCase() + "@example.test",
  paymentMethod: "Venmo", placedAt: new Date().toISOString(), ...(extra || {}) }, [{ productId: "", name: "Polo", type: "shirt", size: "L", qty: 1, unitPrice: 20 }]);
const dayAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

(async () => {
  const emails = [];
  let mailOk = true;
  global.fetch = async (url, init) => { if (captureMail(url, init, emails)) return mailOk ? MAIL_OK : { ok: false, status: 500, text: async () => "boom", json: async () => ({}) }; return { ok: true, json: async () => ({}) }; };
  const env = (d) => ({ DB: d, ROOT_DOMAIN: "example.test", CRON_SECRET: "k", ...MAIL_ENV });
  const run = async (d, trigger = "scheduled") => { emails.length = 0; const r = await digest.runDailyDigest(env(d), trigger); return { status: r.status, body: JSON.parse(await r.text()) }; };
  const unsent = (d) => d.q("SELECT COUNT(*) AS n FROM owner_notices WHERE sentAt IS NULL")[0].n;
  const save = (d, s) => lib.setOwnerEmailSettings(d, s);

  console.log("=== The settings: defaults and checks ===");
  let d1 = await newDb();
  let o = await lib.getOwnerEmailSettings(d1);
  ok("by default: roll-up on, a quiet email, a lone expense counts, nothing right away, everything in the roll-up",
    o.rollUp && o.sendQuiet && o.expenseAlone && Object.values(o.live).every(v => v === false) && Object.values(o.inRollUp).every(v => v === true));
  ok("every kind of news has a roll-up tick, and eight have a right-away tick", Object.keys(o.live).length === 8 && Object.keys(o.inRollUp).length === 19);
  o = await save(d1, { rollUp: false, live: { orders: true }, inRollUp: { priceCheck: false, disputes: false } });
  ok("saved: roll-up off, new orders right away, price check out of the roll-up", o.rollUp === false && o.live.orders === true && o.inRollUp.priceCheck === false && o.sendQuiet === true);
  ok("disputes and payment problems stay in the roll-up whatever is sent", o.inRollUp.disputes === true);
  let err = null; try { await save(d1, { sendQuiet: "yes" }); } catch (e) { err = e; }
  ok("something that isn't on or off is refused, and nothing changes", err && err.userFacing && (await lib.getOwnerEmailSettings(d1)).sendQuiet === true);
  err = null; try { await save(d1, { live: { carrierPigeons: true } }); } catch (e) { err = e; }
  ok("a setting that doesn't exist is refused", err && err.userFacing && /isn't an email setting/.test(err.message));
  ok("what is left out keeps what is saved", (await lib.getOwnerEmailSettings(d1)).rollUp === false && (await lib.getOwnerEmailSettings(d1)).live.orders === true);
  ok("a card payment that needs a look files with disputes, a quote with quote", lib.ownerNoticeKey({ kind: "payment", urgent: true }) === "disputes" && lib.ownerNoticeKey({ kind: "payment" }) === "payments" && lib.ownerNoticeKey({ kind: "quote" }) === "quote");

  console.log("\n=== The action: Communications at Edit, audited ===");
  d1 = await newDb();
  const call = async (b, role) => {
    api.as.role = role ? api.DEFAULT_ROLES[role] : null;
    const full = Object.assign({ key: "x" }, b);
    const req = { url: "https://admin.example.test/api/orders", json: async () => full, clone: () => ({ json: async () => full }), headers: { get: () => null } };
    const r = await api.post({ env: { DB: d1, ROOT_DOMAIN: "example.test" }, waitUntil: (p) => Promise.resolve(p).catch(() => {}), request: req });
    return { status: r.status, body: JSON.parse(await r.text()) };
  };
  ok("it is Communications at Edit", JSON.stringify(api.ACTION_PERM.updateOwnerEmailSettings) === JSON.stringify([["settings.comms", "edit"]]));
  let r = await call({ action: "updateOwnerEmailSettings", settings: { rollUp: false } }, "staff");
  ok("Back office is refused, nothing changes", r.status === 403 && (await lib.getOwnerEmailSettings(d1)).rollUp === true);
  r = await call({ action: "updateOwnerEmailSettings", settings: { rollUp: false, live: { payments: true } } }, "manager");
  ok("Manager saves them", r.status === 200 && r.body.ownerEmail.rollUp === false && (await lib.getOwnerEmailSettings(d1)).live.payments === true);
  const au = d1.q("SELECT actor, detail FROM audit_log WHERE action = 'settings.owner_email_set'");
  ok("…and it is audited with what changed", au.length === 1 && au[0].actor === "pat@example.test" && JSON.parse(au[0].detail).rollUp.to === false && JSON.parse(au[0].detail)["live.payments"].to === true);
  r = await call({ action: "updateOwnerEmailSettings", settings: { sendQuiet: 5 } }, "admin");
  ok("a bad value answers 400 and saves nothing", r.status === 400 && (await lib.getOwnerEmailSettings(d1)).sendQuiet === true);
  await lib.addOwnerNotice(d1, { kind: "quote", orderId: "Q1", orgId: "acme", summary: "Pat accepted" });
  r = await call({ action: "getPendingCommunications" }, "manager");
  ok("Communications gets the settings and each notice's setting key", r.status === 200 && r.body.ownerEmail.live.payments === true && r.body.notices[0].ownerKey === "quote");

  console.log("\n=== Roll-ups off: only problems are emailed, the day is closed ===");
  d1 = await newDb();
  await order(d1, "N1"); await lib.addOwnerNotice(d1, { kind: "payment", orderId: "N1", orgId: "acme", summary: "Paid $20" });
  await save(d1, { rollUp: false });
  let x = await run(d1);
  ok("a quiet morning: no email at all (not even the quiet one), run says why", x.status === 200 && emails.length === 0 && x.body.sent === false && x.body.reason === "roll-ups off");
  ok("the order and the notice are handled: turning roll-ups back on sends no backlog", unsent(d1) === 0);
  await save(d1, { rollUp: true });
  x = await run(d1);
  ok("…the next roll-up has nothing new (only the short email)", x.body.sent === false && x.body.heartbeat === "sent" && emails.length === 1 && /nothing new/.test(emails[0].subject));
  await save(d1, { rollUp: false });
  await order(d1, "N2"); await lib.recordSystemIssue(d1, "email_failed", "Shipped");
  x = await run(d1);
  ok("with a problem: one email, named for problems, carrying the problem and not the order", x.body.sent === true && x.body.problemsOnly === true && emails.length === 1 &&
    /^Problems to look at/.test(emails[0].subject) && /couldn't be sent/.test(emails[0].body) && !/N2/.test(emails[0].body));
  ok("…and the problem is cleared, once", d1.q("SELECT COUNT(*) AS n FROM system_issues")[0].n === 0);
  for (let i = 0; i < 5; i++) d1._raw.run("INSERT INTO failed_admin_logins (reason, ip, n, at) VALUES ('passphrase', '10.0.0.1', 1, ?)", [new Date().toISOString()]);
  x = await run(d1);
  ok("5 failed sign-ins are a problem too", x.body.sent === true && /failed admin sign-in/.test(emails[0].subject) && /^Problems to look at/.test(emails[0].subject));
  await lib.addOwnerNotice(d1, { kind: "dispute", orderId: "N1", orgId: "acme", urgent: true, summary: "DISPUTE FILED" });
  x = await run(d1);
  ok("a dispute that needs attention is a problem", x.body.sent === true && /dispute/.test(emails[0].subject));
  await lib.recordSystemIssue(d1, "email_failed", "Order received");
  mailOk = false; x = await run(d1); mailOk = true;
  ok("if the problems email can't be sent the run fails and nothing is cleared (tried again next run)", x.status === 502 && d1.q("SELECT COUNT(*) AS n FROM system_issues")[0].n >= 1);

  console.log("\n=== The nothing-new email ===");
  d1 = await newDb(); await save(d1, { sendQuiet: false });
  x = await run(d1);
  ok("switched off: a quiet scheduled morning sends nothing and says so", x.status === 200 && emails.length === 0 && x.body.reason === "nothing new" && x.body.heartbeat === "");
  await save(d1, { sendQuiet: true });
  x = await run(d1);
  ok("on: it sends the short one", emails.length === 1 && /nothing new/.test(emails[0].subject) && x.body.heartbeat === "sent");

  console.log("\n=== Recurring expenses: once, the morning after ===");
  d1 = await newDb();
  const today = await lib.localToday({ DB: d1 });
  await lib.saveRecurringExpense(d1, 0, { description: "Internet", categoryId: 3, amount: 65, vendor: "Verizon", accountId: 2, businessUsePct: 100, frequency: "monthly", startDate: today });
  await run(d1);   // records today's, which is listed tomorrow
  ok("recorded today, so not news yet", d1.q("SELECT COUNT(*) AS n FROM expenses WHERE recurringId IS NOT NULL")[0].n === 1 && emails.every(e => !/Internet/.test(e.body)));
  const yday = dayAgo(1), twoAgo = dayAgo(2).slice(0, 10);
  const asYesterday = () => { d1._raw.run("UPDATE expenses SET createdAt = ? WHERE recurringId IS NOT NULL", [yday]); d1._raw.run("UPDATE global_settings SET value = json_set(value, '$.recurringThrough', ?) WHERE key = 'dailyDigest'", [twoAgo]); };
  asYesterday(); await save(d1, { expenseAlone: true });
  x = await run(d1);
  ok("the morning after, with nothing else new and the option on: a roll-up goes out with it", x.body.sent === true && emails.length === 1 && /1 recurring expense recorded/.test(emails[0].subject) && /Internet/.test(emails[0].body));
  x = await run(d1);
  ok("the next quiet morning: not listed again", x.body.sent === false && emails.length === 1 && !/Internet/.test(emails[0].body) && !/Internet/.test(emails[0].htmlBody));
  await run(d1); await run(d1);
  ok("…nor the morning after that", emails.every(e => !/Internet/.test(e.body)));
  asYesterday(); await save(d1, { expenseAlone: false });
  x = await run(d1);
  ok("option off: it is not a reason to send — only the short email, and it doesn't list the expense", x.body.sent === false && x.body.heartbeat === "sent" && !/Internet/.test(emails[0].body));
  x = await run(d1);
  ok("…and it was handled: it doesn't come back with the next roll-up", !/Internet/.test((emails[0] || { body: "" }).body));
  asYesterday(); await save(d1, { expenseAlone: false });
  await order(d1, "R1");
  x = await run(d1);
  ok("option off, but another reason to send: listed in that roll-up", x.body.sent === true && /Internet/.test(emails[0].body));
  asYesterday(); await save(d1, { inRollUp: { recurring: false }, expenseAlone: true });
  x = await run(d1);
  ok("not in the roll-up at all: not listed, not news", x.body.sent === false && emails.every(e => !/Internet/.test(e.body)));
  const comm = await lib.getRecurringExpensesForDigest({ DB: d1 }, twoAgo);
  ok("Communications' list is the same query: yesterday's, through yesterday", comm.list.length === 1 && comm.through === dayAgo(1).slice(0, 10));
  const none = await lib.getRecurringExpensesForDigest({ DB: d1 }, comm.through);
  ok("with yesterday already listed there is nothing, and the day doesn't move back", none.list.length === 0 && none.through === comm.through);

  console.log("\n=== What the roll-up lists ===");
  d1 = await newDb();
  await order(d1, "O1");
  await lib.addOwnerNotice(d1, { kind: "payment", orderId: "O1", orgId: "acme", summary: "Stripe payment $20" });
  await lib.addOwnerNotice(d1, { kind: "quote", orderId: "Q1", orgId: "acme", summary: "Quote accepted" });
  await save(d1, { inRollUp: { orders: false, payments: false } });
  x = await run(d1);
  ok("with orders and payments out, a quote still sends the roll-up, without them", x.body.sent === true && /Quote accepted/.test(emails[0].body) && !/O1/.test(emails[0].body) && !/Stripe payment/.test(emails[0].body));
  ok("…and the ones left out are handled (nothing waiting)", unsent(d1) === 0);
  await order(d1, "O2");
  x = await run(d1);
  ok("an order alone, not in the roll-up, is not news (quiet email only)", x.body.sent === false && x.body.heartbeat === "sent");
  await save(d1, { inRollUp: { orders: true, payments: true } });
  await lib.addOwnerNotice(d1, { kind: "payment", orderId: "O2", orgId: "acme", urgent: true, summary: "Card payment needs a look" });
  await save(d1, { inRollUp: { payments: false } });
  x = await run(d1);
  ok("a notice that needs attention is listed whatever its tick says", x.body.sent === true && /Card payment needs a look/.test(emails[0].body));

  console.log("\n=== Right away ===");
  d1 = await newDb();
  const E = env(d1); emails.length = 0;
  await mail.sendStripePaymentNotification(E, "O1", "acme", 20);
  ok("off by default: queued for the roll-up, nothing sent now", emails.length === 0 && unsent(d1) === 1);
  await save(d1, { live: { payments: true } }); emails.length = 0;
  await mail.sendStripePaymentNotification(E, "O2", "acme", 30);
  ok("right away on (and in the roll-up): one email now, and still queued for the roll-up", emails.length === 1 && /Payment confirmed/.test(emails[0].subject) && unsent(d1) === 2);
  await save(d1, { live: { payments: true }, inRollUp: { payments: false } });
  emails.length = 0;
  await mail.sendStripePaymentNotification(E, "O3", "acme", 40);
  ok("right away on, not in the roll-up: emailed and marked handled", emails.length === 1 && unsent(d1) === 2 && d1.q("SELECT sentAt FROM owner_notices WHERE orderId = 'O3'")[0].sentAt);
  emails.length = 0; mailOk = false;
  await mail.sendStripePaymentNotification(E, "O4", "acme", 50);
  mailOk = true;
  ok("the send fails: the notice stays queued whatever the roll-up setting says, and the failure is recorded", unsent(d1) === 3 && d1.q("SELECT COUNT(*) AS n FROM system_issues WHERE kind = 'email_failed'")[0].n >= 1);
  await save(d1, { live: { disputes: true } }); emails.length = 0;
  await mail.sendDisputeNotification(E, "O5", "acme", "warning_needs_response", "fraudulent", 25);
  ok("disputes right away: emailed now and still in the roll-up", emails.length === 1 && /DISPUTE FILED/.test(emails[0].subject) && d1.q("SELECT sentAt FROM owner_notices WHERE orderId = 'O5'")[0].sentAt === null);
  await save(d1, { live: { quote: true } }); emails.length = 0;
  await mail.sendEstimateResponseNotification(E, { estimate: { orgId: "acme", number: "Q-1", customerName: "Pat" }, accepted: true, orderId: "O9" });
  ok("a quote answer right away: one email, from the quote's own message", emails.length === 1 && /Quote accepted/.test(emails[0].subject));

  console.log("\n=== A new order, right away ===");
  d1 = await newDb(); const E2 = env(d1); emails.length = 0;
  await order(d1, "A1");
  const saved = (await lib.getOwnerEmailSettings(d1));
  let sent = await mail.sendOwnerNewOrderEmail(E2, { orderId: "A1", orgId: "acme", customerName: "Cust A1", contact: "a1@example.test", paymentMethod: "Venmo", total: 20, items: [{ qty: 1, name: "Polo", size: "L" }], placedAt: new Date().toISOString() });
  ok("off by default: nothing sent", saved.live.orders === false && sent === false && emails.length === 0);
  await save(d1, { live: { orders: true } });
  sent = await mail.sendOwnerNewOrderEmail(E2, { orderId: "A1", orgId: "acme", customerName: "Cust A1", contact: "a1@example.test", paymentMethod: "Venmo", total: 20, items: [{ qty: 1, name: "Polo", size: "L" }], placedAt: new Date().toISOString() });
  ok("on: one email with the order, shop, customer and items", sent === true && emails.length === 1 && /^New order A1/.test(emails[0].subject) && /Example Club/.test(emails[0].body) && /Cust A1/.test(emails[0].body) && /1× Polo \(L\)/.test(emails[0].body));
  emails.length = 0;
  sent = await mail.sendOwnerNewOrderEmail(E2, { orderId: "T1", orgId: "acme", isTest: true, total: 5, items: [] });
  ok("never for a test order", sent === false && emails.length === 0);
  const orders = read("functions/api/orders.js");
  ok("checkout sends it after the customer's own email, in its own try", /sendOwnerNewOrderEmail\(env, saved/.test(orders) && orders.indexOf("sendOwnerNewOrderEmail(env, saved") > orders.indexOf('"receivedEmailAt"'));

  console.log("\n=== The page ===");
  const admin = read("public/admin.js");
  ok("Communications draws the settings and saves them with updateOwnerEmailSettings", /function commsSettingsHtml_\(/.test(admin) && /action: "updateOwnerEmailSettings"/.test(admin));
  ok("the customer-email ticks moved: Global settings no longer has them, Communications does",
    !/id="gEmailAttachPdf"/.test(admin) && /custBox\("commsPdf"/.test(admin) && /custBox\("commsPickup"/.test(admin) && /custBox\("commsShipped"/.test(admin));
  ok("Global settings points to Communications", /<a href="#comms">Communications<\/a>/.test(admin));
  ok("the handlers are registered (no inline script)", /commsSaveSettings_\(\)\{ commsSaveSettings_\(this\); \}/.test(admin) && /commsSettingsChanged_\(\)\{ commsSettingsChanged_\(\); \}/.test(admin));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("crashed:", e); console.log("the test ran to the end: false"); process.exit(1); });
