const fs = require("fs");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");

// The Edit items window and Communications, drawn by the real admin.js for a role without Payments Read (the server then
// sends no order amounts, test552) next to one with it: no $0.00, NaN or empty column. Invented people and shops only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 300) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

(async () => {
  const none = Object.fromEntries(roles.PERM_FUNCTIONS.map(k => [k, "none"]));
  const seller = roles.effectivePermissions({ key: "seller", name: "Seller", rank: 20, builtIn: false, locked: false, permissions: { menus: {}, items: {}, costsApart: true, fns: { ...none, "orders.details": "edit", "settings.comms": "read" } } });
  const LEVELS = { staff: roles.effectivePermissions(roles.DEFAULT_ROLES.staff), seller };
  let role = "staff", sent = [];
  const pays = () => role === "staff";
  const comms = () => ({ status: "ok", ownerEmail: null, lastSentAt: "2026-03-10T11:00:00Z", firstRun: false, security: null, issues: [], moreOrders: 0, lastRun: null, priceReminder: null, awaitingBlanks: [], inTransit: [], awaitingPickup: [], maintenanceDue: [], rushToSet: [], recurringRecorded: [], notices: [],
    orders: ["O-1", "O-2"].map(orderId => ({ orderId, orgId: "club", orgName: "Example Club", placedAt: "2026-03-10T15:00:00Z", customerName: "Pat Example", contact: "", paymentMethod: "Cash", paid: false, rushRequested: false, ...(pays() ? { total: 40, rushFee: 0 } : {}), items: [{ name: "Cap", size: "", qty: 2 }] })) });
  class Loader extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(/\/admin\.js(\?|$)/.test(String(url)) ? read("public/admin.js") : "")); } }
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const products = [{ productId: "cap", name: "Cap", type: "cap", pricingMode: "flat", flatPrice: 20, personalizationPrice: null, visible: true }];
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.fetch = async (url, init) => {
        const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        sent.push(b);
        const body = b.action === "getPendingCommunications" ? comms() : b.action === "listProducts" ? { status: "ok", products }
          : b.action === "editOrder" ? { status: "ok", orderId: "O-1", addedIds: [], ...(pays() ? { subtotal: 20, total: 20, priceDiff: -20 } : {}) } : { status: "ok", prefs: {} };
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
      };
    } });
  const w = dom.window, d = w.document, toasts = [];
  await pause(150);
  await w.loadAdminScript();
  w.showToast = (m) => toasts.push(String(m)); w.refreshOrderRows_ = () => {};
  w.eval('adminKey = "cookie"; setAdminTimeZone_("UTC"); adminOrgs = [{ orgId: "club", name: "Example Club" }];');
  const as = (r) => { role = r; w.eval(`adminMe = ${JSON.stringify({ role: r, id: 1, name: "Tester" })}; adminPerms = ${JSON.stringify(LEVELS[r])}; adminAreas = ${JSON.stringify(roles.PERMISSION_AREAS)};`); };
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";

  for (const r of ["staff", "seller"]) {
    as(r);
    console.log(`=== ${r}: Edit items ===`);
    const money = pays() ? { unitPrice: 20, personalizationFee: 0, lineTotal: 40 } : {};
    w._ordersCache = { club: [{ orderId: "O-1", orgId: "club", customerName: "Pat Example", shippingCost: 0, ...(pays() ? { total: 40 } : { owes: true }),
      items: [{ sheetRow: 11, productId: "cap", name: "Cap", type: "cap", size: "OSFA", qty: 2, personalized: false, persName: "", cancelDate: "", ...money }] }] };
    const done = w.editOrder("club", "O-1");
    await wait(() => d.getElementById("editOrderRows"));
    const box = d.getElementById("editOrderRows").closest(".admin-pass-box"), heads = [...box.querySelectorAll("thead th")].map(text);
    d.getElementById("editOrderAddRow").click();
    const rowsOk = [...box.querySelectorAll("#editOrderRows tr")].every(tr => tr.children.length === heads.length);
    ok(`${r}: a cell under every heading, on the line and an added one`, rowsOk && box.querySelectorAll("#editOrderRows tr").length === 2);
    if (pays()) ok("staff: Price, Original total and New total", heads.includes("Price") && /Original total: \$40\.00/.test(text(box)) && text(d.getElementById("editOrderNewTotal")) === "$60.00" && /\$20\.00 additional charge/.test(text(d.getElementById("editOrderDiff"))));
    else ok("seller: no Price, no totals, no amount or NaN anywhere", !heads.includes("Price") && !d.getElementById("editOrderNewTotal") && !/\$|NaN|undefined|[Tt]otal/.test([...box.children].flatMap(el => [...el.querySelectorAll("*"), el]).filter(el => !el.children.length && el.id !== "editOrderPay").map(text).join(" ")));   // (Save & request payment is hidden)
    ok(`${r}: Save & request payment ${pays() ? "is offered" : "isn't"}`, (d.getElementById("editOrderPay").style.display !== "none") === pays());
    [...box.querySelectorAll('[data-edit-action="remove"]')].pop().click();   // the added line again
    const qty = box.querySelector('[data-field="qty"]'); qty.value = "1"; qty.dispatchEvent(new w.Event("change", { bubbles: true }));
    sent = []; toasts.length = 0;
    d.getElementById("editOrderSave").click(); await done;
    const e = sent.find(b => b.action === "editOrder");
    ok(`${r}: the change is sent and the message ${pays() ? "says what the total dropped by" : "is only that it was saved"}`, !!e && e.updates.length === 1 && e.updates[0].qty === 1 && e.additions.length === 0 &&
      toasts[0] === (pays() ? "Order updated. Total decreased by $20.00." : "Order updated."));

    console.log(`=== ${r}: Communications ===`);
    await w.renderCommunications(d.getElementById("app"));
    await wait(() => /New orders/.test(text(d.getElementById("commsBody"))));
    const body = d.getElementById("commsBody"), h = [...body.querySelectorAll("h2")].map(text).find(t => /^New orders/.test(t));
    const table = [...body.querySelectorAll("table")].find(t => /O-1/.test(t.textContent)), cols = [...table.querySelectorAll("th")].map(text);
    ok(`${r}: New orders ${pays() ? "with what they come to" : "with how many"}`, h === (pays() ? "New orders — 2, $80.00" : "New orders — 2"));
    ok(`${r}: ${pays() ? "a Total column" : "no Total column, and no amount or NaN on the page"}; a cell under every heading`, cols.includes("Total") === pays() && [...table.querySelectorAll("tbody tr")].every(tr => tr.children.length === cols.length) &&
      (pays() ? /\$40\.00/.test(text(table)) : !/\$\d|NaN|undefined/.test(text(body))));
  }
  dom.window.close();
})();
