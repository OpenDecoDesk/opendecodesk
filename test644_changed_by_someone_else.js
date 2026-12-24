// Two people editing the same order or product: the page sends the values it opened with (`seen`), and a save over
// someone else's change is refused, saying who and when, until the person chooses to save anyway. Your own saves in a
// row, a payment arriving and a page that sends no `seen` go through as before.
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { ok } = require("./testlib/check");
const { storefrontPage } = require("./testlib/storefront-page");
const { budgetShop, BUDGET } = require("./testlib/budget-shop.js");
const { seedSession } = require("./testlib/platform-db.js");
const { ADMIN_ORIGIN } = require("./testlib/hosts.js");
const { seedVaried, migrated } = require("./testlib/varied-orders.js");

const SESS = { dana: "sess_" + "d".repeat(48), robin: "sess_" + "e".repeat(48) };
(async () => {
  const S = await budgetShop({ products: 8 });
  S.d1._raw.exec("INSERT INTO locations (id, name, createdAt, updatedAt) VALUES (1, 'Left chest', 't', 't')");
  S.env.DESIGNS = { get: async () => null, head: async () => null, put: async () => ({}) };
  const later = new Date(Date.now() + 3600e3).toISOString();
  await seedSession(S.d1, SESS.dana, later, { email: "dana@example.com", name: "Dana Sample", role: "admin" });
  await seedSession(S.d1, SESS.robin, later, { email: "robin@example.com", name: "", role: "admin" });
  const as = (who) => (body) => S.worker.send(S.env, ADMIN_ORIGIN + "/api/orders", { body, headers: { Cookie: "__Host-odd_admin=" + SESS[who] } });
  const dana = as("dana"), robin = as("robin"), me = S.admin;
  let trips = 0;
  const mine = async (body) => { const r = await me(body); if (body.seen) trips = Math.max(trips, r.trips || 0); return r; };
  const load = async (id) => JSON.parse(JSON.stringify((await me({ action: "getOrdersByIds", org: "club", orderIds: [id] }, { warm: true })).body.orders[0]));
  const refused = (r) => r.status === 409 && r.body.code === "changed_since";
  const wait = () => new Promise(r => setTimeout(r, 30));   // the audit rows are written after the answer

  // Every order window: what I send, what Dana saves meanwhile, and what is on file afterwards.
  const [id] = await S.placed(1, 4);
  let o = await load(id);
  const address = (x) => ({ name: "Alex Sample", line1: "12 Sample Rd", line2: "", city: "Springfield", state: "oh", zip: "45501", ...x });
  const shipping = (x) => ({ action: "setShippingInfo", org: "club", orderId: id, shippingAddress: address(), totalWeightOz: 20, shippingCost: 8, shippingMethod: "USPS", parcelLength: 10, parcelWidth: 8, parcelHeight: 4, ...x });
  const windows = [
    ["Shipping information", shipping({ totalWeightOz: 30 }), shipping({ shippingAddress: address({ line1: "99 Other St" }) }), /address/, (x) => x.shippingAddress && x.shippingAddress.line1],
    ["the discount", { action: "setDiscount", orderId: id, amount: 3, note: "Mine" }, { action: "setDiscount", orderId: id, amount: 5, note: "Theirs" }, /discount/, (x) => x.discountAmount + x.discountNote],
    ["the rush fee", { action: "setRushFee", org: "club", orderId: id, requested: true, pending: false, amount: 11 }, { action: "setRushFee", org: "club", orderId: id, requested: true, pending: false, amount: 22 }, /rush/, (x) => x.rushFee],
    ["Net 30", { action: "setOrderTerms", org: "club", orderId: id, net30: true, termsDays: 30, poNumber: "PO-1" }, { action: "setOrderTerms", org: "club", orderId: id, net30: true, termsDays: 15, poNumber: "PO-2" }, /PO number/, (x) => x.poNumber],
    ["the due date", { action: "setOrderDates", org: "club", orderId: id, dates: {}, dueDate: "2031-05-05" }, { action: "setOrderDates", org: "club", orderId: id, dates: {}, dueDate: "2031-06-06" }, /due date/, (x) => x.dueDate],
    ["a customer's name", { action: "updateCustomerInfo", org: "club", orderIds: [id], customerName: "My Name" }, { action: "updateCustomerInfo", org: "club", orderIds: [id], customerName: "Their Name" }, /name/, (x) => x.customerName],
  ];
  for (const [what, a, b, words, read] of windows) {
    o = await load(id);
    const seen = a.orderIds ? { [id]: o } : o;
    const theirs = await dana(b); await wait();
    const r = await mine({ ...a, seen });
    ok(`${what}: a save over someone else's change is refused, and theirs stays`, theirs.status === 200 && refused(r) && String(read(await load(id))) !== String(read(o)));
    ok("…saying who changed it, when and what", r.body.by === "Dana Sample" && Date.now() - Date.parse(r.body.at) < 60000 && words.test((r.body.changed || []).join()) && /Dana Sample changed this order.*Nothing was saved/.test(r.body.message));
    const now = await load(id);
    const again = await mine({ ...a, seen: a.orderIds ? { [id]: now } : now });
    ok("…and goes through from the order as it is now", again.status === 200);
    await dana(b);
    ok("…or with no `seen`: saved anyway, and what an older page sends", (await mine(a)).status === 200);
    // The window opened again on what the save answered or on the list drawn from it.
    ok("…two saves of one's own in a row", (await mine({ ...a, seen: a.orderIds ? { [id]: await load(id) } : await load(id) })).status === 200);
  }

  // Only what the window writes counts.
  o = await load(id);
  await dana({ action: "setDiscount", orderId: id, amount: 1, note: "Small" });
  ok("a discount changed meanwhile doesn't stop the due date", (await mine({ action: "setOrderDates", org: "club", orderId: id, dates: {}, dueDate: "2031-07-07", seen: o })).status === 200);
  ok("…nor the customer's phone, when only their street was changed", await (async () => {
    const was = await load(id);
    await dana({ action: "updateCustomerInfo", org: "club", orderIds: [id], addressLine: "5 New St" });
    return (await mine({ action: "updateCustomerInfo", org: "club", orderIds: [id], phone: "555-0100", seen: { [id]: was } })).status === 200
      && refused(await mine({ action: "updateCustomerInfo", org: "club", orderIds: [id], addressLine: "6 My St", seen: { [id]: was } }));
  })());
  o = await load(id);
  const paid = await dana({ action: "addPayment", orderId: id, amount: 10, method: "cash", requestId: "pay-1" });
  ok("a payment arriving stops nothing", paid.status === 200 && (await mine(shipping({ seen: o }))).status === 200
    && (await mine({ action: "setDiscount", orderId: id, amount: 2, note: "", seen: o })).status === 200);
  o = await load(id); delete o.shippingCost; delete o.discountAmount;
  await dana({ ...shipping(), shippingCost: 12 });
  ok("a role that is sent no amounts isn't stopped by one it never saw", (await mine(shipping({ seen: o }))).status === 200);

  // The shipping already paid is refused only when it is typed over.
  o = await load(id);
  await dana({ action: "setShippingPaidAmount", org: "club", orderId: id, amount: 7 });
  const { shippingPaidAmount, ...without } = o;
  ok("shipping paid meanwhile: refused when this window sends another figure, not otherwise", refused(await mine(shipping({ seen: o }))) && (await mine(shipping({ seen: without }))).status === 200);

  // Edit items.
  const [e1] = await S.placed(1, 4);
  let e = await load(e1);
  const lines = e.items.map(i => i.sheetRow), edit = (x) => ({ action: "editOrder", org: "club", orderId: e1, removals: [], updates: [], additions: [], ...x });
  const one = (n) => { const i = e.items.find(x => x.sheetRow === lines[n]); return { itemId: i.sheetRow, productId: i.productId, size: i.size, personalized: i.personalized, persName: i.persName, ...(i.config ? { config: i.config } : {}) }; };
  const qty = (n, q) => ({ updates: [{ ...one(n), qty: q }] });
  ok("Edit items: a change of one's own", (await mine(edit({ ...qty(0, 3), seen: e }))).status === 200);
  e = await load(e1);
  ok("…and another right after it", (await mine(edit({ ...qty(0, 4), seen: e }))).status === 200);
  e = await load(e1);
  ok("…someone else changes a line", (await dana(edit(qty(1, 9)))).status === 200); await wait();
  let r = await mine(edit({ ...qty(1, 5), seen: e }));
  ok("…and mine over it is refused, naming them", refused(r) && r.body.by === "Dana Sample" && r.body.changed.join() === "items" && (await load(e1)).items.find(i => i.sheetRow === lines[1]).qty === 9);
  ok("…then saved anyway", (await mine(edit(qty(1, 5)))).status === 200 && (await load(e1)).items.find(i => i.sheetRow === lines[1]).qty === 5);
  e = await load(e1);
  await dana(edit({ removals: [{ itemId: lines[2] }] })); await wait();
  ok("a line someone took off: another change to it is asked about, and so is taking it off too", refused(await mine(edit({ ...qty(2, 7), seen: e }))) && refused(await mine(edit({ removals: [{ itemId: lines[2] }], seen: e }))));
  const total = (await load(e1)).effectiveTotal;
  r = await mine(edit({ removals: [{ itemId: lines[2] }] }));
  ok("…and taking it off again anyway changes nothing", r.status === 200 && (await load(e1)).effectiveTotal === total);
  r = await mine(edit(qty(2, 8)));
  ok("…and changing how many of it is refused, saying why", r.status === 409 && /already taken off/.test(r.body.message) && (await load(e1)).effectiveTotal === total);
  e = await load(e1);
  ok("adding a line stays possible, from the order as it is", (await mine(edit({ additions: [{ productId: "p3", size: "OSFA", qty: 1 }], seen: e }))).status === 200);

  // Bulk: one order of several.
  const two = await S.placed(2, 1), was = Object.fromEntries(await Promise.all(two.map(async i => [i, await load(i)])));
  await robin({ action: "updateCustomerInfo", org: "club", orderIds: [two[1]], contact: "other@example.com" }); await wait();
  r = await mine({ action: "updateCustomerInfo", org: "club", orderIds: two, contact: "bulk@example.com", seen: was });
  ok("several orders at once: one changed meanwhile stops them all, named, with the email of a person who has no name", refused(r) && r.body.message.includes(two[1]) && r.body.by === "robin@example.com" && (await load(two[0])).contact === "alex@example.com");
  o = await load(two[0]);
  await me({ action: "updateCustomerInfo", org: "club", orderIds: [two[0]], customerName: "Other Tab" }); await wait();
  ok("one's own other tab: \"You\"", (await mine({ action: "updateCustomerInfo", org: "club", orderIds: [two[0]], customerName: "This Tab", seen: { [two[0]]: o } })).body.by === "You");
  // An order's too: by what the entry says it changed, and changes made to several orders at once count.
  const by = async (id, body, seen) => { const x = await mine({ org: "club", orderId: id, ...body, seen }); return x.status + "|" + x.body.by; };
  const street = { action: "updateCustomerInfo", orderIds: [two[1]], addressLine: "7 My St" };
  let u = await load(two[1]);
  await dana({ action: "updateCustomerInfo", org: "club", orderIds: two, addressLine: "9 Dayton Rd" }); await wait();
  await robin({ action: "updateCustomerInfo", org: "club", orderIds: [two[1]], customerName: "Robin's Name" }); await wait();
  ok("an address changed on several orders at once, then a name on one: the address is theirs who changed it", await by(two[1], street, { [two[1]]: u }) === "409|Dana Sample");
  u = await load(id);
  await dana(shipping({ shippingAddress: address({ line1: "1 Toledo Ave" }), totalWeightOz: u.totalWeightOz })); await wait();
  await robin(shipping({ shippingAddress: address({ line1: "1 Toledo Ave" }), totalWeightOz: u.totalWeightOz + 1 })); await wait();
  ok("…the same of an address and a weight, each from its own save", await by(id, { ...shipping(), totalWeightOz: u.totalWeightOz + 1 }, u) === "409|Dana Sample");
  u = await load(two[0]);
  for (const orderId of two) await me({ action: "markPaidManual", org: "club", orderId, method: "cash" });
  await dana({ action: "bulkSetFulfillmentStage", org: "club", stage: "blankOrdered", orderIds: two, vendor: "Sample Supply" }); await wait();
  const stamped = await load(two[0]);
  ok("…and of a step marked on several orders", stamped.blankOrderedAt ? await by(two[0], { action: "setOrderDates", dates: { blankOrderedAt: new Date(Date.now() - 1000).toISOString() } }, u) === "409|Dana Sample" : false);
  S.d1._raw.exec("DELETE FROM audit_log");
  ok("nobody known: \"Someone else\"", /^Someone else changed/.test((await mine({ action: "updateCustomerInfo", org: "club", orderIds: [two[0]], customerName: "This Tab", seen: { [two[0]]: o } })).body.message));
  ok("something odd as `seen` is no reason to fail", (await Promise.all(["x", 5, [], { items: null }, { shippingAddress: "no" }].map(seen => mine({ action: "setOrderDates", org: "club", orderId: id, dates: {}, dueDate: "2031-08-08", seen })))).every(x => x.status === 200));

  // Products.
  const list = async () => JSON.parse(JSON.stringify((await me({ action: "listProducts", org: "club" }, { warm: true })).body.products));
  const save = (p, x) => ({ ...p, action: "updateProduct", org: "club", ...x });
  const all = await list();
  const own = [];
  for (const p of all) { const x = await mine(save(p, { seen: p })); own.push(x.status); }
  ok("a product of every kind, opened and saved: never stopped by itself", own.length === 8 && own.every(s => s === 200));
  let p = (await list())[3];
  r = await mine(save(p, { name: "First", seen: p }));
  ok("…and the form stays open on what was saved: a second Save goes through", r.status === 200 && r.body.product.name === "First" && (await mine(save(p, { name: "Second", seen: r.body.product }))).status === 200);
  p = (await list())[3];
  await dana(save(p, { flatPrice: 99 })); await wait();
  r = await mine(save(p, { name: "Mine", seen: p }));
  ok("someone else's price isn't put back by a stale form", refused(r) && r.body.by === "Dana Sample" && r.body.changed.join() === "prices" && /this product/.test(r.body.message) && (await list())[3].flatPrice === 99);
  ok("…unless told to", (await mine(save(p, { name: "Mine" }))).status === 200 && (await list())[3].flatPrice === p.flatPrice);
  // Who: whoever changed what is shown, not whoever saved something else after them. Nobody, when that isn't known.
  const nine = [], changedBy = async (seen) => { const x = await mine(save(seen, { name: "Mine", weightOz: 3, seen })); return [x.status, x.body.by, (x.body.changed || []).join()].join("|"); };
  p = (await list())[3];
  await dana(save(p, { flatPrice: 98 })); await wait();
  nine.push(await robin({ action: "saveBlankLinks", org: "club", productId: p.productId, set: [{ productColor: "", productSize: "OSFA", blankId: 504, blankColor: "", blankSize: "OSFA" }], remove: [] })); await wait();
  ok("someone else's new blank link since doesn't make them the one who changed the price", nine[0].status === 200 && await changedBy(p) === "409|Dana Sample|prices");
  nine.push(await robin(save((await list())[3], { sub: "Robin's words" }))); await wait();
  ok("…nor does their new description: two people's changes name nobody", await changedBy({ ...p, sub: (await list())[3].sub }) === "409|Dana Sample|prices" && await changedBy(p) === "409||short description,prices");
  nine.push(await robin(save((await list())[3], { features: Array.from({ length: 40 }, (_, i) => i + " " + "x".repeat(400)) }))); await wait();
  ok("…and nobody when the last entry was too long to keep what changed", S.d1.q("SELECT detail FROM audit_log ORDER BY id DESC LIMIT 1")[0].detail.includes('"truncated":true') && await changedBy({ ...p, sub: (await list())[3].sub, features: (await list())[3].features }) === "409||prices");
  await dana(save((await list())[3], { flatPrice: 97, features: ["Soft"] })); await wait();
  p = (await list())[2];
  await dana({ action: "setProductOrder", org: "club", productIds: (await list()).map(x => x.productId).reverse(), moved: p.productId });
  const place = (await list()).find(x => x.productId === p.productId).sortOrder;
  ok("moved in the list meanwhile: saved, and it stays where it was moved to", place !== p.sortOrder && (await mine(save(p, { name: "Still here", seen: p }))).status === 200 && (await list()).find(x => x.productId === p.productId).sortOrder === place);
  p = (await list())[1];
  ok("hidden meanwhile: refused, or the form would show it again", (await dana({ action: "setProductVisible", org: "club", productId: p.productId, visible: false })).status === 200 && refused(await mine(save(p, { seen: p }))));
  p = (await list())[0];
  S.d1._raw.exec(`INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (77, 'club', 'Example crest', 't', 't')`);
  ok("its designs changed meanwhile: refused", (await dana({ action: "setProductDesigns", org: "club", productId: p.productId, designs: [{ designId: 77, placement: "Front", isMain: true }] })).status === 200
    && refused(await mine(save(p, { seen: p, seenDesigns: [] }))) && (await mine(save(p, { seen: p, seenDesigns: [{ designId: 77, placement: "Front", isMain: true }] }))).status === 200);
  ok("these saves stay within the limit on queries", trips > 0 && trips <= BUDGET);

  // The windows themselves: the real page, answered by the real server.
  const adminJs = Buffer.from(fs.readFileSync(__dirname + "/public/admin.js"));
  class L extends ResourceLoader { fetch(url) { return Promise.resolve(url.includes("/admin.js") ? adminJs : Buffer.from("")); } }
  const w = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true, beforeParse(win) {
    win.CSS = win.CSS || { escape: (v) => String(v).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c) };
    win.Element.prototype.scrollIntoView = () => {};
    win.fetch = async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : {};
      const got = body.action ? await S.admin(body, { warm: true }) : { status: 200, body: { status: "admin", business: {}, country: "US" } };
      return { ok: got.status < 400, status: got.status, headers: { get: () => null }, json: async () => got.body, text: async () => JSON.stringify(got.body) };
    };
  } }).window, d = w.document;
  const tick = (ms = 20) => new Promise(done => setTimeout(done, ms)), until = async (f) => { for (let i = 0; i < 300 && !f(); i++) await tick(10); return f(); };
  await tick(150); await w.loadAdminScript();
  if (await until(() => d.getElementById("adminPassInput"))) d.querySelector(".admin-pass-overlay .admin-pass-cancel").click();
  await tick(60);
  w.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }];');
  const toasts = []; w.showToast = (m) => toasts.push(String(m));
  const [pid] = await S.placed(1, 4);
  const open = async (run) => { w._ordersCache = { club: [await load(pid)] }; run(); await tick(60); };
  const box = (css) => until(() => d.querySelector(css));
  const type = async (css, v) => { const el = await box(css); el.value = v; for (const t of ["input", "change"]) el.dispatchEvent(new w.Event(t, { bubbles: true })); };
  const asked = () => box("[data-changed]"), words = () => d.querySelector("[data-changed]").closest(".admin-modal").textContent;
  const pick = async (k) => { d.querySelector(`[data-changed="${k}"]`).click(); await tick(60); };
  const gone = (css) => until(() => !d.querySelector(css));
  const cases = [
    ["Edit items", () => w.editOrder("club", pid), '[data-field="qty"]', "6", "#editOrderSave", async (n) => { const i = (await load(pid)).items[0]; return edit({ orderId: pid, updates: [{ itemId: i.sheetRow, productId: i.productId, size: i.size, qty: 10 + n }] }); }, (x) => x.items[0].qty, 6],
    ["Shipping information", () => w.setShippingInfo("club", pid), "#shipLine1", "1 My St", "#shipSave", async (n) => shipping({ orderId: pid, shippingAddress: address({ line1: n + " Their St" }) }), (x) => (x.shippingAddress || {}).line1, "1 My St"],
    ["Edit customer info", () => w.bulkEditCustomerInfo("club", [pid]), "#ecName", "My Name", "#editCustForm", async (n) => ({ action: "updateCustomerInfo", org: "club", orderIds: [pid], customerName: "Their Name " + n }), (x) => x.customerName, "My Name"],
    ["Net 30", () => w.showOrderTerms_("club", pid), "#n30Po", "PO-MINE", "#n30Form", async (n) => ({ action: "setOrderTerms", org: "club", orderId: pid, net30: true, termsDays: 15, poNumber: "PO-THEIRS-" + n }), (x) => x.poNumber, "PO-MINE"],
    ["Rush", () => w.showRushFeeModal_("club", pid), "#rfAmount", "12", "#rfSave", async (n) => ({ action: "setRushFee", org: "club", orderId: pid, requested: true, pending: false, amount: 34 + n }), (x) => x.rushFee, 12],
    ["Dates", () => w.showOrderDates_("club", pid), ".od-due", "2032-01-01", "#odSave", async (n) => ({ action: "setOrderDates", org: "club", orderId: pid, dates: {}, dueDate: "2032-02-0" + n }), (x) => x.dueDate, "2032-01-01"],
    ["the discount", () => w.showPaymentsModal("club", pid), "#pmDiscountAmount", "4", "#pmSaveDiscount", async (n) => ({ action: "setDiscount", orderId: pid, amount: 6 + n, note: "Theirs" }), (x) => x.discountAmount, 4],
  ];
  await me(shipping({ orderId: pid }));
  await me({ action: "setOrderTerms", org: "club", orderId: pid, net30: true, termsDays: 15, poNumber: "PO-0" });
  await me({ action: "setRushFee", org: "club", orderId: pid, requested: true, pending: false, amount: 5 });
  const press = async (css) => { const el = await box(css); el.tagName === "FORM" ? el.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })) : el.click(); };
  for (const [what, show, field, value, button, change, read, saved] of cases) {
    await open(show); await box(field); const c = await dana(await change(1)); await wait();
    await type(field, value); await press(button);
    ok(`the ${what} window: someone else's change is told, with who`, c.status === 200 && await asked() && /Dana Sample changed it on/.test(words()) && /aren't saved yet/.test(words()));
    await pick("back");
    ok("…Back to my changes: what was typed is still there, nothing saved", !d.querySelector("[data-changed]") && (await box(field)).value === value && String(read(await load(pid))) !== String(saved));
    await press(button); await asked(); await pick("theirs");
    ok("…Load theirs: the window again, as it is now", String((await box(field)).value).replace(/\.00$/, "") === String(read(await load(pid))));
    await type(field, value); await press(button); await until(() => d.querySelector("[data-changed]") || !d.querySelector(field) || what === "the discount");
    await tick(150);
    ok("…from there it saves without asking again", !d.querySelector("[data-changed]") && String(read(await load(pid))) === String(saved));
    d.querySelectorAll(".admin-modal, .admin-pass-overlay").forEach(x => x.remove());
    await dana(await change(2)); await open(show); await box(field); await dana(await change(3)); await type(field, value); await press(button); await asked(); await pick("mine"); await tick(150);
    ok("…Save mine anyway: mine is on file", String(read(await load(pid))) === String(saved));
    d.querySelectorAll(".admin-modal, .admin-pass-overlay").forEach(x => x.remove());
  }
  // A role that isn't sent amounts: its own two saves in a row (what the page keeps after the first must not be a made-up $0).
  await open(() => {}); const row = w._ordersCache.club[0]; ["shippingCost", "shippingPaidAmount"].forEach(k => { delete row[k]; });
  for (const v of ["Unit 1", "Unit 2"]) { w.setShippingInfo("club", pid); await type("#shipLine2", v); await press("#shipSave"); await gone("#shipLine1"); await tick(150); }
  ok("a role that sees no amounts saves twice in a row without being asked", !d.querySelector("[data-changed]") && (await load(pid)).shippingAddress.line2 === "Unit 2" && row.shippingCost === undefined);
  // Shipping paid by the customer while the window was open is not put back.
  await me({ action: "setShippingPaidAmount", org: "club", orderId: pid, amount: 2 });
  await open(() => w.setShippingInfo("club", pid)); await box("#shipLine1");
  await dana({ action: "setShippingPaidAmount", org: "club", orderId: pid, amount: 8 });
  await type("#shipLine2", "Unit 4"); await press("#shipSave"); await gone("#shipLine1"); await tick(150);
  ok("shipping paid while the window was open stays as paid", (await load(pid)).shippingPaidAmount === 8 && (await load(pid)).shippingAddress.line2 === "Unit 4");

  // The product form, which stays on the page.
  const form = async () => { w._adminProductRegistry = { club: await list() }; const old = d.getElementById("prodFormName"); w.location.hash = "#catalog/orgs/club/products/p3/edit"; await until(() => d.getElementById("prodFormName") && d.getElementById("prodFormName") !== old); await tick(100); };
  await form();
  await dana(save((await list()).find(x => x.productId === "p3"), { name: "Theirs" })); await wait();
  await type("#prodFormName", "Mine"); w.submitProductForm("club", true);
  ok("the product form: told, with who", await asked() && /This product was changed/.test(words()) && /Dana Sample changed it on .*: name/.test(words()));
  await pick("back");
  ok("…Back to my changes keeps the form", d.getElementById("prodFormName").value === "Mine" && (await list()).find(x => x.productId === "p3").name === "Theirs");
  w.submitProductForm("club", true); await asked(); await pick("theirs"); await until(() => (d.getElementById("prodFormName") || {}).value === "Theirs");
  ok("…Load theirs draws it again", d.getElementById("prodFormName").value === "Theirs");
  await type("#prodFormName", "Mine two"); await w.submitProductForm("club", true);
  ok("…and saves from there", !d.querySelector("[data-changed]") && (await list()).find(x => x.productId === "p3").name === "Mine two");
  await form(); await dana(save((await list()).find(x => x.productId === "p3"), { name: "Theirs again" }));
  await type("#prodFormName", "Mine three"); w.submitProductForm("club", true); await asked(); await pick("mine"); await tick(200);
  ok("…Save mine anyway", (await list()).find(x => x.productId === "p3").name === "Mine three");
  w.close();

  // Orders of every kind, as the list sends them, against the same orders read by the server.
  const d1 = await migrated(); await seedVaried(d1, { orders: 120 });
  const db = await import("./functions/_lib/db.js");
  const ids = d1.q("SELECT orderId FROM orders").map(x => x.orderId), fields = ["items", "shippingAddress", "totalWeightOz", "shippingCost", "shippingMethod", "parcelLength", "customerName", "contact", "dueDate",
    "rushRequested", "rushFee", "rushFeePending", "rushPayBy", "discountAmount", "discountNote", "net30", "termsDays", "poNumber", "blankOrderedAt", "manufacturedAt", "shippedAt", "phone", "addressLine"];
  let clash = 0;
  for (let i = 0; i < ids.length; i += 60) for (const x of await db.getOrdersByIds(d1, ids.slice(i, i + 60))) if (await db.orderChangedSince(d1, await db.getOrderById(d1, x.orderId), JSON.parse(JSON.stringify(x)), fields)) clash++;
  ok("120 varied orders, untouched: none is taken for changed", ids.length === 120 && clash === 0);
})();
