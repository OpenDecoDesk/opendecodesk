// More from the repeat review of 2026-12-22:
//   - Global settings: a section that couldn't be read isn't shown as 0% tax (or a blank business) and then saved over what
//     there is. Real page (jsdom), invented answers.
//   - Import from PDF: a style number is shared by every colour of it, so Navy isn't received as Jet Black.
//   - What an order owes, in the Revenue report and the tax packet, is what its own page says; and the tax inside a cancelled
//     line's refund doesn't come off the rest of the order's profit. Real API.
process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { budgetShop } = require("./testlib/budget-shop.js");
let failed = 0, finished = false;
const ok = (label, cond, got) => { if (!cond) failed++; console.log(label + ": " + !!cond); if (!cond && got !== undefined) console.log("   got " + JSON.stringify(got)); };
const tick = (ms) => new Promise(r => setTimeout(r, ms || 40));
const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");

(async () => {
  console.log("=== Global settings with a section that couldn't be read ===");
  {
    let broken = [], sent = null;
    const saved = { getSalesTaxSettings: { salesTax: { ratePercent: 6, jurisdiction: "OH", taxMode: "exclusive", states: [{ state: "CO", ratePercent: 4 }] } }, getBusinessProfile: { business: { name: "Example Stitching" } },
      getLocaleSettings: { locale: { timeZone: "America/Denver", country: "US" }, effectiveTimeZone: "America/Denver", envTimeZone: "" }, getAccountingSettings: { accounting: { saleDate: "placed" } }, getEmailSettings: { emailSettings: { attachPdf: false } },
      getShipFromAddress: { shipFrom: { name: "Example Stitching", street1: "1 Main St", city: "Denver", state: "CO", zip: "80202", phone: "3035550100", email: "shop@example.com" } } };
    class L extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? src : "")); } }
    const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
      beforeParse(win) {
        win.CSS = win.CSS || { escape: (v) => String(v) };
        win.fetch = async (url, opts) => {
          const b = opts && opts.body ? JSON.parse(opts.body) : {}, j = (x, status) => ({ ok: !status, status: status || 200, json: async () => x, text: async () => JSON.stringify(x), headers: { get: () => null } });
          if (!b.action) return j({ status: "admin", business: {}, country: "US" });
          if (broken.includes(b.action)) { if (b.action === "getBusinessProfile") return j({ status: "error", message: "busy" }, 503); throw new TypeError("network"); }
          if (saved[b.action]) return j({ status: "ok", ...saved[b.action] });
          if (b.action === "getGlobalSettings") return j({ status: "ok", globalSettings: { enabledPayments: {} } });
          if (b.action === "getFeatures") return j({ status: "ok", list: [{ key: "shipping", label: "Shipping", description: "Carrier shipping." }], features: { shipping: true }, locked: [], shippoKey: true });
          if (b.action === "getRushSettings") return j({ status: "ok", rush: { rule: { mode: "fixed", amount: 15 }, taxable: false } });
          if (b.action === "saveGlobalSettingsAll") { sent = b.settings; return j({ status: "ok", settings: { ...b.settings, business: {} }, belowTarget: [] }); }
          return j({ status: "error", message: "n/a" });
        };
      } });
    const w = dom.window, d = w.document, $ = (id) => d.getElementById(id);
    await tick(150); await w.loadAdminScript(); w.eval('adminKey = "cookie"; adminMe = { id: 1, email: "owner@example.com", role: "admin" };');
    const open = async () => { sent = null; w.renderGlobalSettings($("app")); for (let i = 0; i < 40 && !$("gTaxRate"); i++) await tick(); await tick(60); };
    await open(); await w.submitGlobalSettings(); await tick(80);
    ok("everything read: no warning, and every section is sent as saved", !$("gUnread") && sent && sent.salesTax.ratePercent === 6 && sent.salesTax.states.length === 1 && sent.business.name === "Example Stitching" && sent.locale.timeZone === "America/Denver" &&
      sent.accounting.saleDate === "placed" && sent.shipFrom.street1 === "1 Main St", sent);
    broken = ["getSalesTaxSettings", "getBusinessProfile"]; await open();
    ok("sales tax and the business profile can't be read: the page says so at the top", /Couldn't load: Sales tax, Business profile\./.test(($("gUnread") || {}).textContent || "") && /leaves them as they are/.test($("gUnread").textContent), ($("gUnread") || {}).textContent);
    ok("…their boxes can't be typed in, the others can", $("gTaxRate").disabled && $("gTaxJurisdiction").disabled && $("gTaxMode").disabled && $("gTaxStateAdd").disabled && $("gBizName").disabled && !$("gLocaleTimeZone").disabled && !$("gShipStreet1").disabled);
    $("gRushAmount").value = "20"; await w.submitGlobalSettings(); await tick(80);
    ok("…and Save sends neither, but saves the rest", sent && !("salesTax" in sent) && !("business" in sent) && sent.rush.rule.amount === 20 && sent.locale.timeZone === "America/Denver" && sent.shipFrom.street1 === "1 Main St", sent);
    broken = Object.keys(saved); await open(); await w.submitGlobalSettings(); await tick(80);
    ok("none of the six can be read: none is sent", sent && !["salesTax", "shipFrom", "business", "locale", "accounting", "email"].some(k => k in sent) && !!sent.rush, sent);
    broken = []; $("gUnreadAgain").click(); for (let i = 0; i < 40 && ($("gUnread") || !$("gTaxRate")); i++) await tick();
    ok("Load again reads them", !$("gUnread") && $("gTaxRate").value === "6" && !$("gTaxRate").disabled);
  }

  console.log("\n=== Import from PDF: which blank a colour goes to ===");
  {
    const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
    const match = new Function(cut("const normalizeBlankKey_ =", "// For each parsed group") + cut("function matchBlanksForImport_(", "\n// Reads a picked PDF") + "\nreturn matchBlanksForImport_;")();
    const blank = (id, color, sku = "PC54", more = {}) => ({ id, name: (color ? color + " " : "") + "Core Cotton Tee", sku, color, sizes: color ? [{ color, size: "L" }] : [], ...more }), g = (color, sku = "PC54") => ({ sku, color, description: "Core Cotton Tee" });
    const at = (groups, blanks) => match(groups, blanks).map(x => x.blankId);
    const two = [blank(1, "Jet Black"), blank(2, "Navy")];
    ok("each colour of a style goes to its own blank", String(at([g("Navy"), g("Jet Black"), g("NAVY")], two)) === "2,1,2");
    ok("a colour the shop hasn't had is new, not the first one's", at([g("Red")], two)[0] === null && at([g("Red")], [blank(1, "Jet Black")])[0] === null);
    const many = blank(3, "", "PC54", { sizes: [{ color: "Navy", size: "L" }, { color: "Jet Black", size: "L" }], colors: [{ color: "Royal" }] });
    ok("one blank with all its colours still takes them, a new one too", String(at([g("Navy"), g("Royal"), g("Red")], [many])) === "3,3,3");
    ok("a colour's own blank wins over one that would have to be given it, and that over another colour's", at([g("Red")], [many, blank(5, "Red")])[0] === 5 && at([g("Red")], [blank(1, "Jet Black"), many])[0] === 3);
    ok("a blank with no colour, and an invoice line with none", at([g("Navy")], [blank(4, "")])[0] === 4 && at([g("")], [blank(1, "Jet Black")])[0] === 1 && match([g("")], two)[0].matchedBy !== "sku");
  }

  console.log("\n=== What an order owes, and what it earned, after money is given back ===");
  {
    const S = await budgetShop({ products: 2 }), { d1, db } = S, act = async (b) => { const r = await S.admin({ org: "club", ...b }, { warm: true }); if (r.status !== 200) throw new Error(b.action + " " + r.status + " " + r.body.message); return r.body; };
    d1._raw.exec(`INSERT OR REPLACE INTO global_settings (key, value) VALUES ('salesTax', '{"rateBps":800,"taxShipping":false,"jurisdiction":"OH","taxMode":"exclusive"}')`);
    await db.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Example tee", pricingMode: "flat", flatPrice: 60, visible: true, noDesignNeeded: true }); await db.publishShop(d1, "club", "test");
    const place = async (id, prices) => {
      const tax = (p) => Math.round(p * 8) / 100;
      await db.insertOrder(d1, { orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com", paymentMethod: "Check", placedAt: "2025-04-02T12:00:00.000Z", taxRateBps: 800, taxMode: "exclusive" },
        prices.map(p => ({ productId: "tee", name: "Example tee", type: "shirt", size: "L", qty: 1, unitPrice: p, taxable: true, taxRateBps: 800, tax: tax(p) })));
      d1._raw.exec(`UPDATE orders SET shippedAt = '2025-04-03T12:00:00.000Z' WHERE orderId = '${id}'`);
      return d1.q("SELECT id, lineTotalCents t, taxCents x FROM order_items WHERE orderId = ? ORDER BY id", id);
    };
    const pay = (orderId, amount, on, kind) => db.addOrderPayment(d1, orderId, amount, "", "", { method: "check", kind: kind || "payment", receivedAt: `2025-04-${on}T12:00:00.000Z` });
    const due = async (id) => (await act({ action: "getOrders" })).orders.find(o => o.orderId === id).balanceDue;
    const report = async () => (await act({ action: "getRevenueReport", dateFrom: "2025-04-01", dateTo: "2025-04-30" })).total.balance;
    const packet = async () => (await act({ action: "getTaxPacketExtras", dateFrom: "2025-01-01", dateTo: "2025-12-31" })).receivables;
    const [g1] = await place("G-1", [100]); await pay("G-1", 108, "04"); await pay("G-1", -20, "05", "refund");
    ok("(a $100 line with $8 tax)", g1.t === 10000 && g1.x === 800, g1);
    ok("$20 given back as goodwill on a paid order: nothing is owed anywhere", await due("G-1") === 0 && await report() === 0 && (await packet()).length === 0, [await due("G-1"), await report(), await packet()]);
    const [, c] = await place("C-1", [60, 40]); await pay("C-1", 108, "04"); await db.cancelLineItemWithReason(d1, c.id, "too small", "2025-04-06T12:00:00.000Z"); await db.setLineItemRefund(d1, c.id, 43.20, "2025-04-06T12:00:00.000Z"); await pay("C-1", -43.20, "06", "refund");
    const profit = (await act({ action: "getOrderProfit", orderId: "C-1" })).profit;
    ok("a line cancelled and refunded with its tax: the $60 line still earned $60", profit.revenueCents === 6000 && !JSON.stringify(profit).includes("not tied to a line"), profit);
    ok("…and nothing is owed", await due("C-1") === 0 && await report() === 0 && (await packet()).length === 0);
    d1._raw.exec(`INSERT INTO order_items (orderId, orgId, productId, name, type, size, qty, unitPriceCents, lineTotalCents, taxable, taxRateBps, taxCents) SELECT orderId, orgId, productId, name, type, size, 1, 4000, 4000, 1, 800, 320 FROM order_items WHERE id = ${c.id}`);
    const p = await packet();
    ok("a new $40 line in its place is owed in all three: $43.20", await due("C-1") === 43.2 && await report() === 43.2 && p.length === 1 && p[0].orderId === "C-1" && p[0].balance === 43.2, [await due("C-1"), await report(), p]);
  }
  finished = true;
})().catch((e) => { failed++; console.error(e); }).finally(() => { if (!finished) failed++; console.log(failed ? "\nFAILED " + failed : "\nall passed"); process.exit(failed ? 1 : 0); });
