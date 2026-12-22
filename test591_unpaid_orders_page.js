process.env.TZ = "UTC";
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { ok } = require("./testlib/check");
const { storefrontPage } = require("./testlib/storefront-page");
const { budgetShop } = require("./testlib/budget-shop.js");
const roles = require("./testlib/roles.js");

// The admin page for orders long unpaid: Home's flag, the list to tick, voiding them together, and "Set aside stock…" on
// an unpaid order. The page runs in jsdom against the real Worker and SQL; invented shop and people.
const DAY = 864e5, ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const adminJs = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (f) => { for (let i = 0; i < 400 && !f(); i++) await pause(10); return f(); };
(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  const place = (orderId, days, productId = "p1") => db.insertOrder(d1, { orderId, orgId: "club", customerName: "Pat <Example>", contact: "pat@example.com", paymentMethod: "Check", placedAt: ago(days) },
    [{ productId, name: "Example shirt", type: "shirt", size: "OSFA", qty: 2, unitPrice: 24, config: { garmentColor: "Navy", size: "OSFA", locations: [] } }], { fillFromStock: true });
  for (const [id, days] of [["OLD-1", 30], ["OLD-2", 20], ["OLD-3", 10], ["PART", 15], ["NEW", 1]]) await place(id, days);
  await db.addOrderPayment(d1, "PART", 5, "Cash", "", { method: "cash" });

  const sent = [];
  let verified = true, dropNext = false;
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  class Loader extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? adminJs : "")); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), url: "https://admin.example.com/#home/unpaid", pretendToBeVisual: true,
    beforeParse(win) {
      win.fetch = async (url, init) => {
        const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        sent.push({ url: String(url), ...b });
        if (String(url).includes("/api/admin-session")) return reply(200, verified ? { status: "ok", verified: true, confirm: await S.confirm(b.confirmFor) } : { status: "error", message: "Unauthorized" });
        if (dropNext && b.action === "bulkVoidOrders") { dropNext = false; throw new Error("offline"); }
        if (String(url).includes("/api/orders")) { const r = await S.admin(b, { warm: true }); return reply(r.status, r.body); }
        return reply(404, { status: "error", message: "not here" });
      };
    } });
  const w = dom.window, d = w.document;
  await pause(150);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }]; window.__toasts = []; showToast = (m, e) => { window.__toasts.push(m); };');
  const as = (role) => { d1._raw.exec(`UPDATE users SET role = '${role}'`); w.eval(roles.asRole(role, { id: 1, name: "Tester" })); };
  as("admin");
  const app = d.getElementById("app"), $ = (s) => d.querySelector(s), picks = () => [...d.querySelectorAll(".unpaid-pick")];
  const tick = (el, on = true) => { el.checked = on; el.dispatchEvent(new w.Event("change", { bubbles: true })); };
  const isVoid = (id) => !!d1.q("SELECT voidedAt FROM orders WHERE orderId = ?", id)[0].voidedAt;
  const open = async () => { await w.renderHomeStage(app, "unpaid"); await wait(() => !/Loading/.test($("#unpaidOldBody").textContent)); };
  const dialog = () => $(".confirm-modal");

  console.log("=== Home's flag ===");
  await w.renderHome(app);
  await wait(() => $("#homeUnpaidOld") && !$("#homeUnpaidOld").hidden);
  ok("Home says how many, with a link to the list", /4 orders have been unpaid for more than 7 days/.test($("#homeUnpaidOld").textContent) && $("#homeUnpaidOld a").getAttribute("href") === "#home/unpaid");

  console.log("\n=== The list ===");
  await open();
  const row = (id) => d.querySelector(`#unpaidOldBody tr[data-order="${id}"]`);
  ok("the four, oldest first, not the one placed yesterday", [...d.querySelectorAll("#unpaidOldBody tbody tr")].map(t => t.dataset.order).join() === "OLD-1,OLD-2,PART,OLD-3" && $("#unpaidOldCount").textContent === "(4)");
  ok("the one with money on it can't be ticked and says why", !row("PART").querySelector("input") && /payment on it/.test(row("PART").querySelector(".unpaid-why").textContent));
  ok("each box is named for its order; names are shown as text", /Select order OLD-1, Pat <Example>/.test(picks()[0].getAttribute("aria-label")) && !row("OLD-1").querySelector("example"));
  ok("what's owed is shown to someone who may see payments", /\$51\.84/.test(row("OLD-1").lastElementChild.textContent));
  const btn = () => $("#unpaidOldVoid");
  ok("nothing is ticked, and there is nothing to press yet", btn().disabled && picks().every(p => !p.checked));
  tick(picks()[0]);
  ok("one ticked: the button says so, and Select all shows some are", btn().textContent === "Void 1 order…" && !btn().disabled && $("#unpaidOldAll").indeterminate);
  tick($("#unpaidOldAll"));
  ok("Select all ticks every one that can be", picks().every(p => p.checked) && btn().textContent === "Void 3 orders…" && !$("#unpaidOldAll").indeterminate);
  tick(picks()[2], false);

  console.log("\n=== Voiding ===");
  btn().click();
  await wait(dialog);
  ok("one question: how many, and that it can't be undone", /Void these 2 orders\?/.test(dialog().textContent) && /2 unpaid orders will be marked void\. This can't be undone\./.test(dialog().textContent) && d.getElementById("cmOk").textContent === "Void 2 orders");
  d.getElementById("cmCancel").click();
  await wait(() => !dialog());
  await pause(20);
  ok("Cancel: nothing is sent, the ticks stay, and the focus is back on the button", !sent.some(s => s.action === "bulkVoidOrders") && picks().filter(p => p.checked).length === 2 && d.activeElement === btn());
  const go = async (yes = true) => {
    btn().click(); await wait(dialog); d.getElementById("cmOk").click();
    await wait(() => $(".admin-pass-overlay"));
    const o = $(".admin-pass-overlay");
    if (!yes) { o.querySelector(".admin-pass-cancel").click(); await pause(50); return; }
    o.querySelector('input[type="email"], .admin-email-input').value = "owner@myshop.com"; o.querySelector('input[type="password"]').value = "example password";
    (o.querySelector(".admin-pass-submit") || o.querySelector('button:not(.admin-pass-cancel)')).click();
    await wait(() => $("#unpaidOldNote") && $("#unpaidOldNote").textContent && !/Loading/.test($("#unpaidOldBody").textContent) && d.activeElement === $("#unpaidOldNote"));
  };
  await go(false);
  ok("the password not given: nothing is voided", !sent.some(s => s.action === "bulkVoidOrders") && !isVoid("OLD-1") && btn().textContent === "Void 2 orders…");
  // One of the two is paid meanwhile.
  await db.settleOrderBalance(d1, "OLD-2", "paid");
  await go();
  const asked = sent.filter(s => s.action === "bulkVoidOrders");
  ok("given: the two are sent once, with the reason and the proof for this step", asked.length === 1 && asked[0].orderIds.join() === "OLD-1,OLD-2" && asked[0].reason === "Never paid" && !!asked[0].confirm &&
    sent.some(s => s.confirmFor === "void-unpaid"));
  ok("the page says what was voided, and which was left out and why", isVoid("OLD-1") && !isVoid("OLD-2") && /^1 order voided\./.test($("#unpaidOldNote").textContent) && /OLD-2 was left out: /.test($("#unpaidOldNote").textContent));
  ok("…read out, with the focus on it and the list drawn again", $("#unpaidOldNote").getAttribute("role") === "status" && d.activeElement === $("#unpaidOldNote") && !row("OLD-1") && !row("OLD-2") && !!row("OLD-3"));
  tick(picks()[0]); dropNext = true;
  await go();
  ok("the server not reached: it says it stopped", /^0 orders voided\. It stopped before the end: Couldn't reach the server\./.test($("#unpaidOldNote").textContent) && !isVoid("OLD-3"));

  console.log("\n=== Who sees it ===");
  as("staff");
  await w.renderHomeStage(app, "unpaid");
  await pause(50);
  ok("a role that can't void an order isn't given the list", !$("#unpaidOldBody"));
  await w.renderHome(app);
  await wait(() => /open order/.test(($("#homeStagesNote") || {}).textContent || ""));
  ok("…nor the flag on Home", $("#homeStagesNote") && $("#homeUnpaidOld").hidden);
  as("admin");
  d1._raw.exec("UPDATE orders SET voidedAt = 't' WHERE orderId IN ('OLD-3','PART')");
  await open();
  ok("none left: the page says so", /No orders have been unpaid that long/.test($("#unpaidOldBody").textContent));

  console.log("\n=== Set aside stock… on an unpaid order ===");
  const org = { orgId: "club", name: "Example Club" };
  const actions = (o) => w.orderActionList_(org, o, false).filter(a => a && a.act === "setOrderStage_" && a.enabled).map(a => a.label);
  let o = await db.getOrderById(d1, "NEW");
  ok("offered on an unpaid order", actions(o).join() === "Set aside stock…");
  ok("…not on a test, void or made one, nor to a role without the early steps", !actions({ ...o, isTest: true }).length && !actions({ ...o, voidedAt: "t" }).length && !actions({ ...o, manufacturedAt: "t" }).length && (as("production"), !actions(o).length));
  as("admin");
  w.eval("window._ordersCache = { club: [" + JSON.stringify(o) + "] }; askWhen_ = async (t) => { window.__asked = t; return new Date().toISOString(); };");
  d1._raw.exec("UPDATE blank_sizes SET quantity = 50; DELETE FROM ready_to_ship");
  const took = await w.useBlanksFromStock_("club", "NEW");
  ok("it says what it does, then what was set aside", took === true && /isn't paid yet/.test(w.__asked) && /^Set aside: 2 × /.test(w.__toasts[w.__toasts.length - 1]));
  o = await db.getOrderById(d1, "NEW");
  ok("the order holds its blanks, isn't offered it again, and still counts as unpaid", !!o.blankReceivedAt && !actions(o).length && w.dashOrderStatus_(o) === "unpaid");
  w.eval("window._ordersCache = { club: [" + JSON.stringify(o) + "] };");
  ok("nothing more to set aside: it says so", (await w.useBlanksFromStock_("club", "NEW")) === false && /^Couldn't set stock aside: /.test(w.__toasts[w.__toasts.length - 1]));

  console.log("\n=== Release set-aside stock… ===");
  const release = (x) => w.orderActionList_(org, x, false).filter(a => a && a.act === "releaseSetAside_" && a.enabled).map(a => a.label).join();
  ok("offered while it holds stock set aside for it", release(o) === "Release set-aside stock…");
  ok("…not once it's paid or made, but on one refunded in full, nor to a role without the early steps", !release({ ...o, paid: true }) && !release({ ...o, manufacturedAt: "t" }) &&
    release({ ...o, paid: true, refundedInFull: true }) === "Release set-aside stock…" && (as("production"), w.adminCan_("orders.stepsEarly", "edit") === !!release(o)));
  as("admin");
  w.eval("window.__drawn = []; refreshOrderRows_ = async (g, ids) => { window.__drawn.push(ids.join()); };");
  let letGo = w.releaseSetAside_("club", "NEW");
  await wait(dialog); d.getElementById("cmCancel").click(); await letGo;
  ok("Cancel: it keeps the stock", !!(await db.getOrderById(d1, "NEW")).blankReceivedAt && !w.__drawn.length);
  letGo = w.releaseSetAside_("club", "NEW");
  await wait(dialog);
  const asksOk = /Release the stock set aside for order NEW\?/.test(dialog().textContent) && d.getElementById("cmOk").textContent === "Release stock";
  d.getElementById("cmOk").click(); await letGo;
  o = await db.getOrderById(d1, "NEW");
  ok("asked, then let go: it says what, and the row is drawn again", asksOk && !o.blankReceivedAt && /^Released: 2 × /.test(w.__toasts[w.__toasts.length - 1]) && w.__drawn.join() === "NEW");
  ok("the order can be set aside for again, and isn't offered Release", actions(o).join() === "Set aside stock…" && !release(o));
  await w.releaseSetAside_.call(null, "club", "NEW", (setTimeout(() => d.getElementById("cmOk").click(), 60), null));
  ok("nothing left to release: it says so", /^Couldn't release the stock: No stock is set aside/.test(w.__toasts[w.__toasts.length - 1]));
  dom.window.close();
})().catch(e => { console.error(e); ok("test591 ran to the end", false); });
