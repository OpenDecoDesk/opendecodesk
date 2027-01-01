// Schedule C line numbers by tax year (functions/_lib/db.js scheduleCLineFor, docs/tax-packet.md). The IRS moved "Other
// expenses" from line 27a to 27b on the 2025 form (27a became the energy efficient commercial buildings deduction) and
// "Interest, other" from 16b to 16c on the 2026 form (16b became vehicle loan interest). A saved category keeps what it
// was set to; every report shows the line on the form of the expense's own year. Invented data, real db.js and orders.js.
require("./testlib/steady-clock.js").startAt("2027-01-15T15:00:01Z");
const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { realModules } = require("./testlib/real-modules");
const { signedInAs } = require("./testlib/roles");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, ResourceLoader } = require("jsdom");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");

(async () => {
  const M = await realModules({ replace: { "functions/_lib/adminAuth.js": signedInAs("admin") } });
  const { onRequestPost } = await M.load("functions/api/orders.js");
  const L = await M.load("functions/_lib/db.js");
  const d1 = await createD1();
  d1._raw.exec(read("schema.sql"));
  const call = async (body) => {
    const res = await onRequestPost({ env: { DB: d1 }, waitUntil: (p) => p.catch(() => {}),
      request: new Request("https://admin.example.com/api/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: "x", ...body }) }) });
    return { status: res.status, body: await res.json() };
  };
  const line = (key, year) => L.scheduleCLineFor(key, year).line;

  console.log("=== The IRS forms, year by year ===");
  ok("other expenses: 27a on the 2018 to 2024 forms", [2018, 2019, 2020, 2021, 2022, 2023, 2024].every(y => line("27a", y) === "27a"));
  ok("other expenses: 27b on the 2025 and 2026 forms", [2025, 2026].every(y => line("27a", y) === "27b"));
  ok("other interest: 16b up to the 2025 form, 16c on the 2026 form", line("16b", 2024) === "16b" && line("16b", 2025) === "16b" && line("16b", 2026) === "16c");
  ok("vehicle loan interest: with other interest on 16b up to 2025, its own line 16b in 2026", line("16v", 2025) === "16b" && L.scheduleCLineFor("16v", 2025).label === "Interest — other" &&
    line("16v", 2026) === "16b" && L.scheduleCLineFor("16v", 2026).label === "Interest — vehicle loan");
  ok("a year after the latest form known goes by that form", line("27a", 2031) === "27b" && line("16b", 2031) === "16c");
  ok("no other line moved", Object.keys(L.SCHEDULE_C_LINES).filter(k => !["27a", "16b", "16v"].includes(k)).every(k => [2018, 2023, 2024, 2025, 2026].every(y => line(k, y) === k)));
  ok("a category with no line has none", line("", 2026) === "" && line("nonsense", 2026) === "");

  console.log("=== A shop's saved categories, as they were before this ===");
  const stored = d1.q("SELECT id, name, scheduleCLine FROM expense_categories ORDER BY id");
  const soft = stored.find(c => c.name === "Software & subscriptions").id, bank = stored.find(c => c.name === "Bank & other fees").id;
  d1._raw.exec(`INSERT INTO expense_categories (id, name, deductionType, scheduleCLine, deductiblePct, createdAt, updatedAt) VALUES
    (900, 'Loan interest', 'deductible', '16b', 100, 't', 't'), (901, 'Odds and ends', 'deductible', '', 100, 't', 't');`);
  const spend = (date, categoryId, amount, description) => call({ action: "saveExpense", expense: { accountId: 2, date, description, categoryId, amount } });
  for (const [y, n] of [[2024, 1], [2025, 2], [2026, 3]]) {
    await spend(y + "-12-31", soft, 100 * n, "Design program " + y);
    await spend(y + "-01-01", bank, 10 * n, "Bank fee " + y);
    await spend(y + "-06-01", 900, n, "Interest " + y);
    await spend(y + "-06-02", 901, 7 * n, "Odd " + y);
  }
  const report = async (from, to) => (await call({ action: "getExpenseReport", dateFrom: from, dateTo: to })).body;
  const row = (rep, n) => rep.summary.byLine.filter(l => l.line === n);
  for (const [y, n, other, interest] of [[2024, 1, "27a", "16b"], [2025, 2, "27b", "16b"], [2026, 3, "27b", "16c"]]) {
    const rep = await report(y + "-01-01", y + "-12-31"), o = row(rep, other);
    ok(`${y}: software, bank fees and the category with no line are on ${other}, other expenses, $${117 * n}`, o.length === 1 && o[0].label === "Other expenses" && o[0].amount === 117 * n && o[0].deductible === 117 * n);
    ok(`${y}: interest is on ${interest}`, row(rep, interest).length === 1 && row(rep, interest)[0].label === "Interest — other" && row(rep, interest)[0].amount === n);
    ok(`${y}: nothing is on the other 27 line`, row(rep, other === "27a" ? "27b" : "27a").length === 0);
    ok(`${y}: the table by category and each expense show the same line`, rep.summary.byCategory.find(c => c.categoryId === soft).scheduleCLine === other && rep.expenses.find(e => e.categoryId === bank).scheduleCLine === other);
    ok(`${y}: the total is what was spent`, rep.summary.totals.amount === 118 * n && rep.summary.byLine.reduce((a, l) => a + l.amount, 0) === 118 * n);
  }
  const both = await report("2024-01-01", "2026-12-31");
  ok("a range over several years: each year's amount is on its own form's line, and says which years", row(both, "27a").length === 1 && row(both, "27a")[0].amount === 117 && row(both, "27a")[0].label === "Other expenses (2024)" &&
    row(both, "27b")[0].amount === 117 * 5 && row(both, "27b")[0].label === "Other expenses (2025–2026)");
  ok("…with the same total", both.summary.totals.amount === 118 * 6 && both.summary.byLine.reduce((a, l) => a + l.amount, 0) === 118 * 6);
  ok("…and a category names both lines", both.summary.byCategory.find(c => c.categoryId === soft).scheduleCLine === "27a / 27b");
  ok("the lines are in the form's order (16c before 27b, and 30 last)", (await (async () => {
    d1._raw.exec("INSERT INTO expense_categories (id, name, deductionType, scheduleCLine, deductiblePct, createdAt, updatedAt) VALUES (902, 'Home', 'deductible', '30', 100, 't', 't'), (903, 'Ads', 'deductible', '8', 100, 't', 't')");
    await spend("2026-03-01", 902, 1, "Home"); await spend("2026-03-01", 903, 1, "Ad");
    return (await report("2026-01-01", "2026-12-31")).summary.byLine.map(l => l.line).join();
  })()) === "8,16c,27b,30");

  console.log("=== The category list ===");
  let r = await call({ action: "listExpenseCategories" });
  const choice = (label) => r.body.scheduleCChoices.find(c => c.label === label);
  ok("other expenses is offered as 27b", choice("Other expenses").line === "27b" && r.body.scheduleCForm === 2026);
  ok("the 2026 form's two kinds of interest are 16b (vehicle loan) and 16c (other)", choice("Interest — vehicle loan").line === "16b" && choice("Interest — other").line === "16c");
  ok("nothing is offered on 27a: that deduction is worked out on Form 7205", !r.body.scheduleCChoices.some(c => c.line === "27a"));
  const mine = r.body.categories.find(c => c.id === soft);
  ok("a saved category is still set to other expenses", choice("Other expenses").key === mine.scheduleCLine);
  r = await call({ action: "saveExpenseCategory", category: { ...mine, name: "Software" } });
  ok("saving it again with a new name keeps its line", r.status === 200 && d1.q("SELECT scheduleCLine AS l FROM expense_categories WHERE id = ?", soft)[0].l === stored.find(c => c.id === soft).scheduleCLine);
  r = await call({ action: "saveExpenseCategory", category: { name: "Permits", deductionType: "deductible", scheduleCLine: "27b", deductiblePct: 100 } });
  ok("27b is taken as other expenses", r.status === 200 && r.body.categories.find(c => c.name === "Permits").scheduleCLine === choice_(r, "Other expenses"));
  r = await call({ action: "saveExpenseCategory", category: { name: "Nope", deductionType: "deductible", scheduleCLine: "99", deductiblePct: 100 } });
  ok("a line that isn't on the form is refused", r.status === 400);
  function choice_(res, label) { return L.scheduleCChoices(2026).find(c => c.label === label).key; }

  console.log("=== The accountant export and the packet ===");
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('shop','shop','Example Shop','t','t');`);
  await L.insertOrder(d1, { orderId: "P1", orgId: "shop", customerName: "Ann", contact: "a@example.com", placedAt: "2024-12-30T12:00:00Z" }, [{ productId: "__custom__", name: "Tee", type: "shirt", qty: 1, unitPrice: 20 }]);
  for (const [n, at, c] of [[1, "2024-12-31T12:00:00.000Z", 500], [2, "2025-01-02T12:00:00.000Z", 700]])
    d1.q("INSERT INTO shipping_labels (orderId, shippoTransactionId, carrier, service, amountCents, purchasedAt) VALUES ('P1', ?, 'USPS', 'Ground', ?, ?)", "tx" + n, c, at);
  r = await call({ action: "getAccountantExport", dateFrom: "2024-01-01", dateTo: "2026-12-31" });
  ok("the expenses file has each row's own line", r.body.expenses.find(x => x.description === "Design program 2024").scheduleCLine === "27a" && r.body.expenses.find(x => x.description === "Design program 2026").scheduleCLine === "27b" &&
    r.body.expenses.find(x => x.description === "Interest 2026").scheduleCLine === "16c" && r.body.expenses.find(x => x.description === "Odd 2026").scheduleCLine === "");
  ok("postage is proposed on each year's own line", JSON.stringify(r.body.postageLines) === JSON.stringify([{ line: "27a", label: "Other expenses (2024)", amount: 5 }, { line: "27b", label: "Other expenses (2025)", amount: 7 }]));

  const adminJs = read("public/admin.js");
  class RL extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? adminJs : "")); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new RL(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(w) { w.fetch = async (u, init) => {
      if (String(u).includes("/api/orders")) { const x = await call(init && typeof init.body === "string" ? JSON.parse(init.body) : {}); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }
      return { ok: true, status: 200, json: async () => ({ status: "ok" }) };
    }; } });
  const w = dom.window;
  await new Promise(res => setTimeout(res, 150));
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"');
  const packet = async (y) => { const data = await w.loadTaxPacket_(y + "-01-01", y + "-12-31"); return new JSDOM(w.taxPacketHtml_(data, ["expenses", "owner"], { business: "Example Shop" })).window.document; };
  const cells = (doc, re) => [...doc.querySelectorAll("tr")].filter(t => re.test(t.textContent)).map(t => t.firstElementChild.textContent);
  const p24 = await packet(2024), p25 = await packet(2025), p26 = await packet(2026);
  ok("the 2024 packet: other expenses and postage on 27a, nothing on 27b", cells(p24, /Other expenses/).join() === "27a,27a" && ![...p24.querySelectorAll("td")].some(t => t.textContent === "27b"));
  ok("the 2025 packet: both on 27b, nothing on 27a", cells(p25, /Other expenses/).join() === "27b,27b" && ![...p25.querySelectorAll("td")].some(t => t.textContent === "27a"));
  ok("the 2026 packet: other expenses on 27b and other interest on 16c", cells(p26, /Other expenses/).join() === "27b" && cells(p26, /Interest — other/).join() === "16c");
  const later = w.taxPacketHtml_({ ...(await w.loadTaxPacket_("2026-01-01", "2026-12-31")), dateTo: "2028-12-31" }, ["expenses"], {});
  ok("a year whose form isn't known yet: the packet says to check the numbers", /knows the forms up to 2026; check the numbers against the 2028 form/.test(later) && !/knows the forms/.test(p26.body.textContent));
  const app = w.document.getElementById("app");
  await w.renderExpenses(app);
  await new Promise(res => setTimeout(res, 200));
  w.showExpenseCategoriesModal_();
  const sel = w.document.querySelector(`[data-cat-row="${soft}"] [data-f="scheduleCLine"]`);
  ok("the category window shows 27b · Other expenses, chosen, for a category saved before this", sel && sel.selectedOptions[0].textContent === "27b · Other expenses");
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("test795 ran to the end", false); process.exit(1); });
