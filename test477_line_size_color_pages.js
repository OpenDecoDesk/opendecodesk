process.env.TZ = "UTC";
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const roles = require("./testlib/roles");
const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");

// Phase 13, sizes and colors on lines — the pages, in jsdom with the server's answers given by the test. Every place a
// line is named on the shop floor reads "Name · Size · Color", leaving out the parts that are empty:
//   Production → Capacity calendar (public/admin-capacity.js): the Product cell of "Jobs in plan order"
//   Run order (public/admin.js renderRunOrder): an embroidery card, a DTF card and another type's (screen print) card,
//     and the title of the "Upload order design…" window an embroidery card opens
//   the printed job ticket (public/admin-jobticket.js): each line's title; a line split into several sizes keeps them in
//     its sizes table and leaves the size out of its title
// Names are shown as text. Invented shops, people and products only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const wait = async (cond, n = 500) => { for (let i = 0; i < n && !cond(); i++) await pause(10); return !!cond(); };
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const TODAY = "2026-12-02";
const WEEK = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"];
const CAP_JOBS = [
  { orderId: "CLUB-1", orgId: "club", customerName: "Pat Example", productName: "Club <Tee>", size: "M", garmentColor: "Navy", type: "embroidery", qty: 12, peopleChunks: 3, machineChunks: 5, plannedDays: ["2026-12-01"], finishDay: "2026-12-01", dueDate: "2026-12-04", cleared: true },
  { orderId: "CLUB-2", orgId: "club", customerName: "Pat Example", productName: "Club Cap", size: "", garmentColor: "Red", type: "dtf", qty: 1, peopleChunks: 1, machineChunks: 1, plannedDays: ["2026-12-02"], finishDay: "2026-12-02", cleared: true },
  { orderId: "CLUB-3", orgId: "club", customerName: "Pat Example", productName: "Club Bag", size: "OS", garmentColor: "", type: "screenprint", qty: 2, peopleChunks: 1, machineChunks: 0, plannedDays: ["2026-12-03"], finishDay: "2026-12-03", cleared: true },
  { orderId: "CLUB-4", orgId: "club", customerName: "Pat Example", productName: "Club Mug", type: "sublimation", qty: 1, peopleChunks: 1, machineChunks: 0, plannedDays: ["2026-12-03"], finishDay: "2026-12-03", cleared: true },
];
const blank = { id: 1, name: "Tee 5000", brand: "Example", color: "Navy", productType: "shirt", size: "M" };
const embJob = (orderId, extra) => Object.assign({ itemId: orderId === "E1" ? 11 : 12, orderId, orgId: "club", orgName: "Example Club", customerName: "Zed Example", qty: 1, manufacturedQty: 0, remaining: 1,
  productId: "cap", itemName: "Cap", itemSize: "OSFA", garmentColor: "Navy", activeItemCount: 1, placedAt: "2026-11-20T12:00:00Z", dueDate: "", noBlankNeeded: false,
  blank: { id: 2, name: "Cap 112", brand: "Example", color: "Navy", productType: "cap", size: "OSFA" }, design: null, transfers: [], transfersApplied: false,
  steps: [{ stepNo: 1, label: "Cap front", kind: "design", designId: 1, designName: "Club Logo", stabilizer: "cutaway", hoopIds: [], hoopNames: ["Cap Frame"], threadColors: [], machineFileKey: "", machineFileName: "" }],
  pieces: [] }, extra || {});
const RUN_QUEUE = {
  status: "ok", types: ["embroidery", "dtf", "screenprint"],
  embroidery: [embJob("E1"),
    embJob("E2", { itemName: "Visor", itemSize: "", garmentColor: "White", steps: [{ stepNo: 1, label: "Front", kind: "itemDesign", itemDesignLocation: "front", blocked: "Waiting for this order's design", hoopIds: [], hoopNames: [], threadColors: [] }] })],
  transfers: { ready: [{ itemId: 21, orderId: "T1", orgId: "club", orgName: "Example Club", customerName: "Bob Example", qty: 2, itemName: "Tee", itemSize: "M", garmentColor: "Navy", blank,
    blankReceived: true, transferReceived: true, transfers: [], placedAt: "2026-11-21T12:00:00Z", dueDate: "" }], waiting: [] },
  other: { ready: [{ type: "screenprint", itemId: 31, orderId: "S1", orgId: "club", orgName: "Example Club", customerName: "Dan Example", qty: 2, itemName: "Tee", itemSize: "", garmentColor: "",
    blank, blankReceived: true, started: false, hasEmbroidery: false, embroideryDone: false, locations: [], placedAt: "2026-11-22T12:00:00Z", dueDate: "" }], waiting: [] },
  counts: { embroidery: 2, dtf: 1, screenprint: 1 }, paidUnrun: [], waitingOnBlanks: [], needleSizes: [],
};

(async () => {
  const adminJs = read("public/admin.js");
  const pages = { "admin-capacity.js": read("public/admin-capacity.js"), "admin-jobticket.js": read("public/admin-jobticket.js") };
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  const answers = {
    getCapacityPlan: () => ({ status: "ok", today: TODAY, startDay: WEEK[0], weeks: 1, includeUnpaid: true, days: WEEK, chunkMinutes: 15, settings: { chunkMinutes: 15 },
      resources: [], exceptions: [], warnings: [], jobs: JSON.parse(JSON.stringify(CAP_JOBS)) }),
    listCapacityResources: () => ({ status: "ok", resources: [] }),
    getRunQueue: () => JSON.parse(JSON.stringify(RUN_QUEUE)),
    listMachines: () => ({ status: "ok", machines: [] }), listHoops: () => ({ status: "ok", hoops: [] }), listThreads: () => ({ status: "ok", threads: [] }),
    listActiveRuns: () => ({ status: "ok", activeRuns: [] }), listAbortReasons: () => ({ status: "ok", reasons: [] }),
  };
  class Loader extends ResourceLoader {
    fetch(url) {
      const name = (String(url).match(/\/([\w-]+\.js)(\?|$)/) || [])[1];
      if (pages[name]) return Promise.resolve(Buffer.from(pages[name]));
      if (name === "admin.js") return Promise.resolve(Buffer.from(adminJs));
      return Promise.resolve(Buffer.from(""));
    }
  }
  const vc = new VirtualConsole();
  vc.sendTo(console, { omitJSDOMErrors: true });
  vc.on("jsdomError", (e) => { if (!/Not implemented|Could not load script/.test(e.message)) console.error(e); });
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: vc, url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.CSS = win.CSS || { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
      win.scrollTo = () => {};
      win.fetch = async (url, init) => {
        const u = String(url), b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (u.includes("/api/admin-users")) return reply(200, { status: "ok", users: [], roles: [], me: 1 });
        if (!u.includes("/api/orders")) return reply(404, { status: "error", message: "not here" });
        return reply(200, answers[b.action] ? answers[b.action](b) : { status: "ok" });
      };
    } });
  const w = dom.window, d = w.document;
  await pause(150);
  await w.loadAdminScript();
  w.showToast = () => {};
  w.eval('adminKey = "cookie"; setAdminTimeZone_("UTC");');
  w.eval(`localToday_ = function (off) { const t = "${TODAY}"; return off ? addDays_(t, off) : t; };`);
  w.eval("adminOrgs = " + JSON.stringify([{ orgId: "club", name: "Example Club" }]) + ";");
  w.eval(roles.asRole("admin", { id: 1, name: "Tester", email: "tester@example.test" }));
  w.applyFeatures_({ timeClock: true });
  const q = (s) => d.querySelector(s), qa = (s) => [...d.querySelectorAll(s)];
  const app = d.getElementById("app");
  const text = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : "";

  console.log("=== Capacity calendar: Jobs in plan order ===");
  w.location.hash = "#capacity";
  await wait(() => qa("#capJobs tbody tr").length > 0);
  if (!q("#capShowAll") || !/Only this week/.test(text(q("#capShowAll")))) { if (q("#capShowAll")) q("#capShowAll").click(); await pause(30); }
  const productCell = (orderId) => { const row = qa("#capJobs tbody tr").find(r => text(r.querySelector("td")) === orderId); return row ? row.querySelectorAll("td")[2] : null; };
  ok("a job with a size and a color: “Club <Tee> · M · Navy”, as text", text(productCell("CLUB-1")) === "Club <Tee> · M · Navy" && !productCell("CLUB-1").querySelector("tee"));
  ok("no size: “Club Cap · Red”", text(productCell("CLUB-2")) === "Club Cap · Red");
  ok("no color: “Club Bag · OS”", text(productCell("CLUB-3")) === "Club Bag · OS");
  ok("neither (an answer without the fields): just the name, no stray dots", text(productCell("CLUB-4")) === "Club Mug");

  console.log("\n=== Run order cards ===");
  w.location.hash = "#home"; await pause(30);
  w.runPrefSet_("type", "all");
  await w.renderRunOrder(app);
  await wait(() => !!q(".run-job-card[data-ro-order='E1']"));
  const embLine = (id) => { const card = q(`.run-job-card[data-ro-order='${id}']`); return card ? [...card.querySelectorAll("div")].map(text).find(t => /^Example Club · Zed Example/.test(t)) || "" : ""; };
  ok("an embroidery card names its line “Cap · OSFA · Navy”", /Zed Example · Cap · OSFA · Navy$/.test(embLine("E1")));
  ok("…and one with no size “Visor · White”", /Zed Example · Visor · White$/.test(embLine("E2")));
  ok("…the old “Cap (OSFA)” form is gone", !/\(OSFA\)/.test(text(q("#roBody"))));
  const dtf = q(".ro-card-dtf[data-ro-order='T1']"), sp = q("[data-ro-order='S1'][data-type='screenprint']") || qa(".ro-card").find(c => c.dataset.roOrder === "S1");
  ok("a DTF card: “Tee · M · Navy · Blank: Tee 5000 / Navy”", !!dtf && /Tee · M · Navy · Blank: Tee 5000 \/ Navy/.test(text(dtf)) && !/Tee \(M\)/.test(text(dtf)));
  ok("a screen print card with no size or color: just “Tee · Blank: …”", !!sp && /Dan Example · Qty 2 .*Tee · Blank: Tee 5000 \/ Navy/.test(text(sp)) && !/Tee · ·/.test(text(sp)));
  let uploadTitle = null;
  w.showDesignVersionUploadModal_ = (v, done, opts) => { uploadTitle = opts && opts.title; };
  const up = q(".run-job-card[data-ro-order='E2'] .run-upload-item-design-btn");
  if (up) up.click();
  ok("the Upload order design window's title: “Order design — E2 · Visor · White · Front”", uploadTitle === "Order design — E2 · Visor · White · Front");

  console.log("\n=== Job ticket ===");
  await w.ensureJobTicketUi_();
  const holder = d.createElement("div");
  holder.innerHTML = w.jobTicketHtml_({ orderId: "CLUB-9", shopName: "Example Club", customerName: "Pat Example", lines: [
    { itemId: 1, productName: "Club <Tee>", size: "L", garmentColor: "Heather Grey", qty: 3 },
    { itemId: 2, productName: "Club Cap", garmentColor: "Navy", qty: 1 },
    { itemId: 3, productName: "Club Bag", size: "OS", qty: 1 },
    { itemId: 4, productName: "Club Hoodie", garmentColor: "Black", sizes: [{ size: "S", qty: 2 }, { size: "M", qty: 3 }] },
    { itemId: 5, productName: "Plain Mug" }] });
  const titles = [...holder.querySelectorAll(".jt-line-title")].map(text);
  ok("each line's title is name · size · color", titles[0] === "1. Club <Tee> · L · Heather Grey" && !holder.querySelector(".jt-line-title tee"));
  ok("…leaving out an empty size or color", titles[1] === "2. Club Cap · Navy" && titles[2] === "3. Club Bag · OS");
  ok("…a line split into several sizes keeps them in its table, not its title", titles[3] === "4. Club Hoodie · Black");
  ok("…and a line with neither is just its name", titles[4] === "5. Plain Mug");
  ok("the old “— color” form is gone", !titles.some(t => / — /.test(t)));
  finished = true;
  w.close();
})();
