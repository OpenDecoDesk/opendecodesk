process.env.TZ = "UTC";
const fs = require("fs"), os = require("os"), path = require("path");
const { JSDOM, ResourceLoader } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { budgetShop } = require("./testlib/budget-shop.js");
const { asRole } = require("./testlib/roles");
const check = require("./testlib/check");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got).slice(0, 600)); };

// The fee Stripe kept of a voided order, and its postage, are in the reports and both QuickBooks files. A supplier's web
// page isn't an answer. An entry keeps the account it had, switched off since. The desktop program finishes a Start fresh
// that was cut off, takes back secrets it couldn't read when sign-in was reset, and never deletes its newest copy on a
// clock set back. On the pages: a button's work once, focus back where it was, a long history says it is cut, stock
// below zero stays as shown, and a role that only reads shops isn't walked through their setup. Invented data only.
const tick = (ms) => new Promise(r => setTimeout(r, ms || 30)), cents = (x) => Math.round(Number(x) * 100);

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  const act = async (b) => { const r = await S.admin(b, { warm: true }); return { status: r.status, body: r.body }; };
  const q1 = (sql, ...b) => d1.q(sql, ...b)[0], n = (sql, ...b) => Number(q1(sql, ...b).n);
  let r;

  console.log("=== A voided order's fee and postage ===");
  const at = "2025-06-05T18:00:00.000Z", span = { dateFrom: "2025-06-01", dateTo: "2025-06-30" };
  await db.insertOrder(d1, { orderId: "V1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: at }, [{ productId: "", name: "Line", type: "shirt", size: "L", qty: 1, unitPrice: 50 }]);
  await db.addOrderPayment(d1, "V1", 54, "Card", "pi_v1", { method: "card", receivedAt: at, feeCents: 187 }); await db.addOrderPayment(d1, "V1", -54, "Refund", "re_v1", { method: "card", kind: "refund", receivedAt: at });
  await db.recordShippingLabel(d1, { orderId: "V1", shippoTransactionId: "tx1", carrier: "USPS", service: "G", amount: 8.4, trackingNumber: "T1", labelUrl: "" }); d1._raw.exec(`UPDATE shipping_labels SET purchasedAt = '${at}'`);
  await db.voidOrder(d1, "V1", "x");
  r = (await act({ action: "getAccountantExport", ...span })).body; ok("the accountant's monthly figures have the $1.87", r.summary.reduce((t, m) => t + cents(m.stripeFees || 0), 0) === 187, r.summary);
  r = await db.getMoneyInOutByMonth(d1, { yearFrom: "2025-06-01", to: "2025-06-30" }).catch(e => String(e)); ok("…and money in and out", JSON.stringify(r).includes("1.87") || JSON.stringify(r).includes("187"), r);
  const files = async (format) => (await act({ action: "getQuickBooksExport", ...span, format, parts: ["sales", "payments", "expenses"] })).body.files.map(f => f.text).join("\n");
  let t = await files("desktop"); ok("QuickBooks Desktop: the fee as an entry of its own, and the postage", /FEE\d+\t/.test(t) && /1\.87/.test(t) && /-1\.87/.test(t) && /8\.40/.test(t), t.slice(0, 500));
  ok("…and nothing of the sale", !/\t-?54\.00/.test(t) && !/\t-?50\.00/.test(t));
  t = await files("online"); ok("QuickBooks Online: both too", /voided order V1/.test(t) && /1\.87/.test(t) && /8\.40/.test(t), t.slice(0, 500));
  d1._raw.exec("UPDATE orders SET isTest = 1 WHERE orderId = 'V1'"); t = await files("desktop"); ok("a test order's: neither", !/1\.87/.test(t) && !/8\.40/.test(t));

  console.log("\n=== A supplier down for maintenance ===");
  const ps = await import("./functions/_lib/promostandards.js"), answer = (text, status = 200) => async () => ({ ok: status < 400, status, text: async () => text });
  const said = async (service, text, status) => { try { await ps.soapCall_("https://supplier.example/x", service, "GetX", "getX", [["id", "1", true]], answer(text, status)); return null; } catch (e) { return e; } };
  for (const [what, text, re] of [["a web page", "<!DOCTYPE html><html><body>Down for maintenance</body></html>", /sent a web page instead/], ["nothing", "  ", /sent nothing instead/]]) for (const service of ["product", "po"]) {
    const e = await said(service, text); ok(`${what} for ${service === "po" ? "an order" : "a product"}: said so, and not taken as a no`, !!e && re.test(e.message) && !e.refused && !e.notSent, e && e.message); }
  ok("a real answer passes", await said("product", '<?xml version="1.0"?><s:Envelope xmlns:s="x"><s:Body><GetXResponse><a>1</a></GetXResponse></s:Body></s:Envelope>') === null);

  console.log("\n=== An account switched off since ===");
  const [acct, second] = d1.q("SELECT id FROM accounts WHERE type IN ('checking','stripe','venmo','cash','credit_card') ORDER BY id LIMIT 2").map(x => x.id), cat = q1("SELECT id FROM expense_categories LIMIT 1").id;
  const expense = { date: "2025-03-01", description: "Thread", amount: 10, categoryId: cat, accountId: acct }, income = { date: "2025-03-01", description: "Interest", amount: 3, type: "interest", accountId: acct };
  await act({ action: "saveExpense", expense }); const e1 = n("SELECT MAX(id) n FROM expenses"); r = await act({ action: "saveMoneyEntry", kind: "income", entry: income }); const i1 = n("SELECT MAX(id) n FROM other_income");
  const col = d1.q("PRAGMA table_info(accounts)").map(c => c.name).find(c => /^(active|archivedAt|isActive|inactiveAt|enabled)$/.test(c));
  d1._raw.exec(`UPDATE accounts SET ${col} = ${/At$/.test(col) ? "'x'" : 0} WHERE id = ${acct}`);
  r = await act({ action: "saveExpense", expense: { ...expense, id: e1, description: "Thread, white" } }); ok("an expense paid from it can still be corrected", r.status === 200 && q1("SELECT description d FROM expenses WHERE id = ?", e1).d === "Thread, white", r.body);
  r = await act({ action: "saveMoneyEntry", kind: "income", entry: { ...income, id: i1, description: "Interest, March" } }); ok("…and income paid into it", i1 > 0 && r.status === 200, r.body);
  r = await act({ action: "saveExpense", expense }); ok("a new one can't be put on it", r.status === 400, r.body);

  console.log("\n=== The desktop program ===");
  const server = require("./desktop/server.js"), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t656-")); let locked = false;
  const crypt = { protect: (s) => "P:" + Buffer.from(s).toString("base64"), unprotect: (s) => { if (locked || !String(s).startsWith("P:")) throw new Error("locked"); return Buffer.from(String(s).slice(2), "base64").toString(); } };
  const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); }, had = { PASSWORD_PEPPER: "a1".repeat(32), PROXY_ADMIN_PASSPHRASE: "b2".repeat(32), VENDOR_CREDENTIALS_KEY: "c3".repeat(32), SIGNING_SECRET: "d4".repeat(32), SHIPPO_API_KEY: "shippo_live_key" };
  const folder = (name) => { const d = path.join(tmp, name); put(path.join(d, "state/d1/db.sqlite"), "data"); put(path.join(d, "state/files/a.png"), "a picture"); put(path.join(d, "backups/before-update-2026-11-01_00-00-00/d1/db.sqlite"), "copy"); put(path.join(d, "desktop.json"), JSON.stringify({ port: 47830, secretsProtected: crypt.protect(JSON.stringify(had)) })); return d; };
  const cfg = (d) => JSON.parse(fs.readFileSync(path.join(d, "desktop.json"), "utf8")), kept = (d) => JSON.parse(crypt.unprotect(cfg(d).secretsProtected)), note = (d) => fs.existsSync(path.join(d, "wipe-unfinished.json"));
  for (const keepPasswords of [false, true]) {
    const d = folder("wipe" + keepPasswords); let calls = 0;
    try { server.wipeData(d, { keepPasswords, ...crypt, rm: (...a) => { if (++calls === 2) throw new Error("power cut"); fs.rmSync(...a); } }); } catch (e) {}
    ok(`Start fresh${keepPasswords ? ", passwords kept," : ""} cut off: noted`, calls >= 2 && note(d), calls);
    server.finishWipe(d, crypt);
    ok("…and finished at the next start", !note(d) && !fs.existsSync(path.join(d, "state")) && !fs.existsSync(path.join(d, "backups/before-update-2026-11-01_00-00-00")) && (!keepPasswords || kept(d).EARLIER_SECRETS[0].PASSWORD_PEPPER === had.PASSWORD_PEPPER));
    put(path.join(d, "state/new"), "new work"); ok("…once: new work stays", server.finishWipe(d, crypt) === false && fs.existsSync(path.join(d, "state/new")));
  }
  const reset = folder("reset"); locked = true; server.resetSignIn(reset, { protect: crypt.protect, unprotect: crypt.unprotect }); locked = false;
  ok("sign-in reset while the keychain was locked: the old secrets are kept, still encrypted", (cfg(reset).secretsUnread || []).length === 1);
  const fresh = cfg(reset).secretsProtected ? kept(reset) : {}; locked = true; const no = server.takeBackUnread_(cfg(reset), fresh, { ...crypt, log: () => {} }); locked = false;
  ok("still locked: kept for later", !no.took);
  const yes = server.takeBackUnread_(cfg(reset), { ...fresh, PASSWORD_PEPPER: "e5".repeat(32) }, { ...crypt, log: () => {} });
  ok("open again: the Shippo key is back, the new passwords' pepper stays, the old set opens old backups", yes.took && yes.secrets.SHIPPO_API_KEY === "shippo_live_key" && yes.secrets.PASSWORD_PEPPER === "e5".repeat(32) && yes.secrets.EARLIER_SECRETS.some(s => s.PASSWORD_PEPPER === had.PASSWORD_PEPPER) && !yes.cfg.secretsUnread);
  ok("a clock set back: the new copy is still the newest", server.stampAfter_(["before-update-2099-01-01_00-00-00-first", "before-update-2026-01-01_00-00-00"]) === "2099-01-01_00-00-01" && /^20\d\d-/.test(server.stampAfter_([])));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log("\n=== The pages ===");
  const src = fs.readFileSync(path.join(__dirname, "public/admin.js"), "utf8");
  class L extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? src : "")); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) { win.CSS = win.CSS || { escape: (v) => String(v) }; win.Element.prototype.getClientRects = function () { return this.isConnected ? [1] : []; };
      win.fetch = async (u, init) => { const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {}, p = new URL(u, "https://admin.example.com").pathname, x = p === "/api/orders" ? await act(b) : { status: 200, body: { status: "ok" } };
        return { ok: x.status < 400, status: x.status, json: async () => x.body, text: async () => JSON.stringify(x.body), headers: { get: () => null } }; }; } });
  const w = dom.window, d = w.document; await tick(150); await w.loadAdminScript(); w.eval('adminKey = "cookie"; adminMe = { id: 1, email: "owner@example.com", role: "admin" };');
  w.eval("window.__n = 0; window.__go = null; window.__f = oneAtATime_(async () => { __n++; await new Promise(r => { __go = r; }); if (__n === 2) throw new Error('no'); });");
  const p1 = w.__f(); w.__f(); w.__f(); ok("three presses while the first is being answered: done once", w.__n === 1); w.__go(); await p1;
  const p2 = w.__f().catch(() => "refused"); w.__go(); ok("…then it works again, and after a failure too", await p2 === "refused" && w.__n === 2); const p3 = w.__f(); ok("(it does)", w.__n === 3); w.__go(); await p3;
  ok("a history of 500 says that older ones aren't shown; 499 doesn't", /newest 500/.test(w.eval("historyCut_(Array(500).fill(1))")) && w.eval("historyCut_(Array(499).fill(1))") === "" && (src.match(/\$\{historyCut_\(/g) || []).length === 3);
  const app = d.getElementById("app"), rowOf = () => `<button data-order="O1" data-admin-action="openOrderMenu_" class="more">⋯</button><button data-order="O1" data-admin-action="orderDates_" class="dates">Dates</button>`;
  app.innerHTML = rowOf(); app.querySelector(".dates").focus(); app.querySelector(".dates").click = undefined;
  app.querySelector(".dates").focus(); let win = w.eval('inventoryModal_("Dates", "<button>x</button>")'); app.innerHTML = rowOf(); win.close(); await tick();
  ok("the row was drawn again while its window was open: closing puts the focus on the same button of it", d.activeElement === app.querySelector(".dates"), d.activeElement.outerHTML.slice(0, 120));
  app.innerHTML = rowOf(); await tick(); ok("…and it follows when the row is drawn once more", d.activeElement === app.querySelector(".dates"), d.activeElement.outerHTML.slice(0, 120));
  app.innerHTML = `<button data-order="O2" data-admin-action="openOrderMenu_" class="more">⋯</button><button id="else">Else</button>`; d.getElementById("else").focus(); win = w.eval('inventoryModal_("Other", "x")'); win.close(); await tick(); ok("a window opened by any other button gives the focus back to it", d.activeElement.id === "else");
  w.eval(asRole("admin") + ' adminPerms["catalog.shops"] = "read";');
  for (const h of ["#setup/club", "#catalog/new-org"]) { app.innerHTML = ""; w.location.hash = h; await tick(20); await w.eval("adminRoute()"); await tick(60); ok(`${h} for a role that only reads shops: says it can't be opened`, !app.querySelector("input, select, textarea") && !/Step 1 of/.test(app.textContent) && app.textContent.trim().length > 20, app.textContent.replace(/\s+/g, " ").slice(0, 200)); }
  const html = fs.readFileSync(path.join(__dirname, "public/index.html"), "utf8"); ok("the Dates window stacks on a phone, and long names break", /class="od-dates"/.test(src) && /max-width:520px\)\{ \.od-dates/.test(html) && /\.cart-line \.l-desc\{min-width:0; overflow-wrap:anywhere/.test(html));
  console.log("\ntest656 finished: true");
  process.exit(process.exitCode || 0);
})().catch(e => { console.log("test656 crashed:", false); console.error(e); process.exit(1); });
