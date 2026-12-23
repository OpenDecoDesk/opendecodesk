const fs = require("fs");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const { adminAs } = require("./testlib/roles");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");

// Reconcile when the bank and the books put the same money in different months: a check written in March that clears in
// April, a payment the bank shows on the 31st and the books have on the 1st. Checked against the one thing that can't be
// argued with, the statement itself: what a month's statement ends on is where the account started plus every line on
// it up to then.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const names = [...read("functions/api/orders.js").matchAll(/import\s*\{([^}]*)\}\s*from\s*["']\.\.\/_lib\/email\.js["']/g)].flatMap(m => m[1].replace(/\/\/.*$/gm, "").split(",").map(s => s.trim().split(/\s+as\s+/).pop()).filter(Boolean));
const A = new Function(strip(read("functions/_lib/hostConfig.js")) + "\n" + strip(read("functions/_lib/http.js")) + "\n" +
  "const requireAdmin = async () => null; const adminActor = () => 'test';\n" + adminAs() + "\n" +
  "const rateLimited = async () => ({ blocked: false }); const rateLimitResponse = () => null;\n" +
  "const verifyQuote = async () => ({ ok: false }); const canonicalItems = () => ''; const verifyTurnstile = async () => ({ ok: true });\n" +
  "const invalidateCatalogVersionCache = () => {}; const getCatalogData = async () => ({ subdomainMap: {}, orgs: {} }); const deliverOrderDownloads = async () => {};\n" +
  [...new Set(names)].map(n => `const ${n} = async () => true;`).join("\n") + "\n" + strip(read("functions/_lib/db.js")) + "\n" +
  "const ordersApi = (function(){\n" + strip(read("functions/api/orders.js")) + "\nreturn onRequestPost; })();\nreturn { ordersApi, getReconciliationData, matchStatementLine };")();
const MONTHS = ["2026-02", "2026-03", "2026-04", "2026-05"];
const addDays = (d, n) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const monthEnd = (m) => addDays(addDays(m + "-28", 4).slice(0, 7) + "-01", -1);

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('acme','acme','Example Club','t','t'); UPDATE accounts SET openingDate = '2026-02-01', openingBalanceCents = 100000 WHERE id = 1; INSERT INTO orders (orderId, orgId, customerName, contact, paymentMethod, placedAt) VALUES ('O1','acme','Pat','pat@example.com','Check','2026-02-01T00:00:00Z')");
  const q = (sql, ...b) => d1.q(sql, ...b);
  const cat = q("SELECT id FROM expense_categories ORDER BY id LIMIT 1")[0].id;
  const call = async (body) => {
    d1._raw.exec("DELETE FROM rate_limits");
    const res = await A.ordersApi({ env: { DB: d1 }, waitUntil: (p) => Promise.resolve(p).catch(() => {}),
      request: { url: ADMIN_ORIGIN + "/api/orders", json: async () => ({ key: "x", org: "acme", ...body }), headers: { get: () => null } } });
    return { ...JSON.parse(await res.text()), code_: res.status };
  };
  let seq = 0;
  const expense = (d, cents) => { d1._raw.run("INSERT INTO expenses (expenseDate, description, categoryId, amountCents, createdAt, updatedAt, accountId) VALUES (?, 'Supplies', ?, ?, 't', 't', 1)", [d, cat, cents]); return { key: "expense:" + q("SELECT MAX(id) i FROM expenses")[0].i, cents: -cents }; };
  const payment = (d, cents) => { d1._raw.run("INSERT INTO order_payments (orderId, amountCents, receivedAt, method, accountId, kind) VALUES ('O1', ?, ?, 'check', 1, 'payment')", [cents, d + "T15:00:00Z"]); return { key: "payment:" + q("SELECT MAX(id) i FROM order_payments")[0].i, cents }; };
  const line = (d, cents, ignored) => { d1._raw.run("INSERT INTO statement_lines (accountId, lineDate, description, amountCents, fingerprint, importBatch, importedAt, ignoredAt, ignoreReason) VALUES (1, ?, 'LINE', ?, ?, 'b', 't', ?, ?)", [d, cents, "f" + (++seq), ignored ? "t" : null, ignored ? "Personal" : ""]);
    return q("SELECT MAX(id) i FROM statement_lines")[0].i; };
  const bank = (m) => 100000 + q("SELECT COALESCE(SUM(amountCents), 0) c FROM statement_lines WHERE accountId = 1 AND lineDate <= ?", monthEnd(m))[0].c;
  const cents = (n) => Math.round(n * 100);
  const wipe = () => d1._raw.exec("DELETE FROM statement_matches; DELETE FROM statement_lines; DELETE FROM expenses; DELETE FROM order_payments; DELETE FROM reconciliations;");

  console.log("=== A line matched to an entry in another month ===");
  const late = expense("2026-04-20", 5000);   // typed with the wrong date, weeks after the bank had it
  const l1 = line("2026-03-05", -5000);
  let r = await call({ action: "matchStatementLine", lineId: l1, keys: [late.key] });
  let mar = await call({ action: "getReconciliation", accountId: 1, month: "2026-03" });
  ok("the line shows what it is matched to, not as broken", r.code_ === 200 && mar.lines[0].status === "matched" && mar.lines[0].matched[0].key === late.key);
  ok("March's expected balance is what the statement says, though the books have it in April", cents(mar.expectedStatementBalance) === bank("2026-03") && cents(mar.datedLater) === -5000);
  r = await call({ action: "reconcileMonth", accountId: 1, month: "2026-03", statementBalance: bank("2026-03") / 100 });
  ok("March can be marked reconciled", r.code_ === 200 && q("SELECT 1 FROM reconciliations WHERE month = '2026-03'").length === 1);
  wipe();
  const check = expense("2026-03-29", 7500);
  line("2026-03-10", 0 + 1200, true);
  const before = await call({ action: "getReconciliation", accountId: 1, month: "2026-03" });
  const l2 = line("2026-04-03", -7500);
  await call({ action: "matchStatementLine", lineId: l2, keys: [check.key] });
  mar = await call({ action: "getReconciliation", accountId: 1, month: "2026-03" });
  ok("a check written in March that clears in April is still waiting at the end of March, once it has cleared too", cents(mar.expectedStatementBalance) === bank("2026-03") && mar.expectedStatementBalance === before.expectedStatementBalance && cents(mar.uncleared) === -7500);
  ok("…listed with the day it cleared, and not offered for matching again", mar.unmatchedBook.length === 1 && mar.unmatchedBook[0].clearedOn === "2026-04-03" && mar.candidates.length === 0);
  const apr = await call({ action: "getReconciliation", accountId: 1, month: "2026-04" });
  ok("…and April's statement has it", cents(apr.expectedStatementBalance) === bank("2026-04") && apr.uncleared === 0);
  const l3 = line("2026-04-09", -300), gone = expense("2026-03-30", 300);
  await call({ action: "matchStatementLine", lineId: l3, keys: [gone.key] });
  d1._raw.run("UPDATE expenses SET deletedAt = 't' WHERE id = ?", [Number(gone.key.split(":")[1])]);
  ok("an entry deleted since still shows its line as broken", (await call({ action: "getReconciliation", accountId: 1, month: "2026-04" })).lines.find(l => l.id === l3).status === "broken");
  ok("…and the month can't be marked reconciled", (await call({ action: "reconcileMonth", accountId: 1, month: "2026-04", statementBalance: bank("2026-04") / 100 })).code_ >= 400);

  console.log("\n=== Made-up accounts ===");
  let seed = 11; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  let wrong = 0, broken = 0, months = 0, crossed = 0, notMarked = 0, first = "";
  for (let run = 0; run < 60; run++) {
    wipe();
    for (let i = 0; i < 24; i++) {
      const d = addDays("2026-02-01", rnd(118)), amount = 100 + rnd(20000), kind = rnd(10);
      if (kind === 0) { line(d, rnd(2) ? amount : -amount, true); continue; }      // a line that isn't the business's
      const moves = kind < 3 ? [payment(d, amount), payment(d, 100 + rnd(900))] : [rnd(2) ? expense(d, amount) : payment(d, amount)];
      if (kind === 9) continue;                                                      // never cleared
      const on = addDays(d, kind === 8 ? -rnd(40) : rnd(kind === 7 ? 45 : 5));       // before the books, long after, or days after
      if (on < "2026-02-01" || on > "2026-05-31") continue;
      if (on.slice(0, 7) !== d.slice(0, 7)) crossed++;
      await A.matchStatementLine(d1, line(on, moves.reduce((a, m) => a + m.cents, 0)), moves.map(m => m.key));
    }
    for (const m of MONTHS) {
      const x = await A.getReconciliationData(d1, 1, m); months++;
      if (cents(x.expectedStatementBalance) !== bank(m)) { wrong++; first = first || `run ${run} ${m}: expected ${x.expectedStatementBalance}, the statement says ${bank(m) / 100}`; }
      if (x.lines.some(l => l.status === "broken" || l.status === "unmatched")) broken++;
      if (run % 10 === 0 && (await call({ action: "reconcileMonth", accountId: 1, month: m, statementBalance: bank(m) / 100 })).code_ !== 200) notMarked++;
    }
  }
  ok(`${months} months with ${crossed} entries on another month's statement: the expected balance is always the statement's${first && " — " + first}`, months === 240 && crossed > 100 && wrong === 0);
  ok("…no line is called broken", broken === 0);
  ok("…and every month tried can be marked reconciled", notMarked === 0);
})().catch(e => { console.error(e); process.exit(1); });
