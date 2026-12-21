const fs = require("fs");
const { ok } = require("./testlib/check");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, ResourceLoader } = require("jsdom");

// When one request couldn't take everything (Cloudflare's Free plan allows 50 database queries in each), the admin page
// sends what is left itself (bulk cancel, Import orders), and the tracking checks say there is more to do. The real
// admin page in jsdom, with a pretend server.
const wait = async (cond, n = 300) => { for (let i = 0; i < n && !cond(); i++) await new Promise(r => setTimeout(r, 10)); return cond(); };
(async () => {
  const adminJs = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
  const sent = [];
  let answer = () => ({ status: "ok" });
  class L extends ResourceLoader { fetch(url, o) { return url.includes("/admin.js") ? Promise.resolve(Buffer.from(adminJs)) : url.includes("/vendor/") ? Promise.resolve(Buffer.from("")) : super.fetch(url, o); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) { win.fetch = async (url, init) => {
      if (!String(url).includes("/api/orders")) return { ok: false, status: 404, json: async () => ({ status: "error" }) };
      const b = JSON.parse(init.body); sent.push(b);
      return { ok: true, status: 200, json: async () => answer(b) }; }; } });
  const w = dom.window, d = w.document;
  await new Promise(r => setTimeout(r, 150));
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }]; window.toasts_ = []; showToast = (m) => toasts_.push(m); refreshComms_ = async () => {};');

  console.log("=== Orders sent in groups ===");
  // The pretend server does two at a time and names the rest.
  answer = (b) => ({ status: "ok", ...(b.sheetRows.length > 2 ? { left: b.sheetRows.slice(2) } : {}) });
  let r = await w.postOrdersInGroups_({ action: "bulkCancelLineItems" }, [], 0, "sheetRows", [[1, 2, 3, 4, 5], [6]]);
  ok("what is left goes next, before the next group, and each once", JSON.stringify(sent.map(b => b.sheetRows)) === "[[1,2,3,4,5],[3,4,5],[5],[6]]");
  ok("…and every line is counted as done once", r.done === 6 && r.error === "" && r.replies.length === 4);
  sent.length = 0;
  answer = (b) => ({ status: "ok", left: b.sheetRows });
  r = await w.postOrdersInGroups_({ action: "bulkCancelLineItems" }, [], 0, "sheetRows", [[1, 2]]);
  ok("a server that did none of them is not asked for ever", sent.length === 1);
  sent.length = 0;
  answer = (b) => sent.length === 1 ? { status: "ok", left: b.sheetRows.slice(1) } : { status: "error", message: "Busy" };
  r = await w.postOrdersInGroups_({ action: "bulkCancelLineItems" }, [], 0, "sheetRows", [[1, 2, 3]]);
  ok("stopped on the way: only what was done is counted", r.done === 1 && r.error === "Busy");

  console.log("\n=== Import orders ===");
  sent.length = 0;
  answer = (b) => { const n = b.dryRun ? b.rows.length : Math.min(1, b.rows.length), left = b.rows.length - n;
    return { status: "ok", dryRun: !!b.dryRun, created: n, updated: 0, skipped: 0, ...(left ? { left } : {}), results: b.rows.slice(0, n).map(x => ({ row: x.row, sku: x.order, name: "Al", action: "create", problems: [], notes: [], lines: [], total: "$1.00", orderId: "o" + x.order })) }; };
  const csv = "order,date,customer,email,sku,item,size,qty,price\n" + Array.from({ length: 12 }, (_, i) => `A${i},2026-12-01,Al Sample,al@example.com,p1,Thing,M,1,1`).join("\n");
  let finished = null;
  const words = [];
  w.showOrderCsvImportModal_("club", { name: "orders.csv", text: async () => csv }, (x) => { finished = x; });
  await wait(() => d.getElementById("csvImpGo") || [...d.querySelectorAll("button")].some(b => /^Import 12/.test(b.textContent)));
  const go = [...d.querySelectorAll("button")].find(b => /^Import 12/.test(b.textContent));
  new w.MutationObserver(() => words.push(go.textContent)).observe(go, { childList: true, characterData: true, subtree: true });
  sent.length = 0;
  go.click();
  await wait(() => finished);
  ok("one order a request here: twelve requests, each starting where the last one stopped", sent.length === 12 && sent.map(b => b.rows[0].order).join() === Array.from({ length: 12 }, (_, i) => "A" + i).join());
  ok("…told which orders were already sent, and where in the file it is", sent[11].seen.length === 11 && sent[11].rowOffset === 11);
  ok("…and all twelve are counted once", finished && finished.created === 12 && finished.results.length === 12 && new Set(finished.results.map(x => x.row)).size === 12);
  ok("the button counts what was really done", words.includes("Importing… 2 of 12") && words.includes("Importing… 12 of 12"));

  console.log("\n=== The tracking checks ===");
  const btn = () => d.createElement("button"), said = () => w.eval("toasts_.pop()");
  const MORE = /There are more to check: press it again to carry on\.$/;
  answer = () => ({ status: "ok", checked: 9, errors: 0, delivered: [], pickedUp: [], more: true });
  await w.checkDeliveriesNow(btn()); ok("Check deliveries says there is more", MORE.test(said()));
  await w.checkBlankShipmentsNow(btn()); ok("…so does Check now for blanks", MORE.test(said()));
  await w.ordersCheckTracking_(btn()); ok("…and the desktop's Check tracking", MORE.test(said()));
  answer = () => ({ status: "ok", checked: 9, errors: 0, delivered: [{}], pickedUp: [], more: true });
  await w.checkDeliveriesNow(btn()); ok("also when some were delivered", MORE.test(said()));
  await w.checkBlankShipmentsNow(btn()); ok("…and some blanks", MORE.test(said()));
  answer = () => ({ status: "ok", checked: 9, errors: 0, delivered: [], pickedUp: [] });
  await w.checkDeliveriesNow(btn()); ok("nothing more: it doesn't", !/more to check/.test(said()));
  w.close();
})().catch((e) => { console.error(e); process.exit(1); });
