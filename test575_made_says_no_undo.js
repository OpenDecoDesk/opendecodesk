process.env.TZ = "UTC";
// Marking something made can't be taken back, and every way of doing it says so before it is confirmed, in the board's
// words: the Orders list (one order, several), and Run order's cards (transfers, other printing, the last hooping of a
// piece, timed or not). The board, which has already said it, isn't asked twice. The real admin.js in jsdom; invented
// orders only.
const fs = require("fs");

const { JSDOM, ResourceLoader, VirtualConsole } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const wait = (ms) => new Promise(r => setTimeout(r, ms));
process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });

async function admin() {
  const sent = [];
  class Loader extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(/\/admin\.js(\?|$)/.test(url) ? read("public/admin.js") : "")); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Loader(), virtualConsole: new VirtualConsole(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.fetch = async (url, init) => {
        const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        sent.push(b);
        const body = { status: "ok", updated: 2, productId: b.newProductId };
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
      };
    } });
  const w = dom.window, d = w.document;
  await wait(150);
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"; adminOrgs = [{ orgId: "club", name: "Example Club" }, { orgId: "band", name: "Example Band" }];');
  w.applyFeatures_({});
  const dlg = () => [...d.querySelectorAll(".confirm-modal")].pop();
  return { w, d, sent, of: (a) => sent.filter(b => b.action === a), dlg,
    q: () => { const x = dlg(); return x ? x.dataset.message.replace(/\s+/g, " ") : ""; },
    press: async (id) => { dlg().querySelector(id).click(); await wait(40); } };
}

const WARN = "Marking it made uses up the blanks and transfers. It can't be taken back.";

(async () => {
  const p = await admin(), { w, d } = p;
  const red = () => p.dlg().querySelector("#cmOk").classList.contains("admin-btn-danger");
  w._ordersCache = { club: [{ orderId: "O1", items: [] }, { orderId: "O2", allFromStock: true, items: [] }] };

  console.log("=== The Orders list ===");
  w.setFulfillmentStage("club", "O1", "manufactured"); await wait(20);
  ok("one order: says it can't be taken back, with a red button and Cancel first", p.q() === "Mark order O1 as manufactured? " + WARN && red() && d.activeElement.id === "cmCancel");
  await p.press("#cmCancel");
  ok("Cancel sends nothing", p.of("setFulfillmentStage").length === 0);
  w.setFulfillmentStage("club", "O1", "manufactured"); await wait(20); await p.press("#cmOk");
  ok("yes marks it", p.of("setFulfillmentStage").length === 1 && p.of("setFulfillmentStage")[0].stage === "manufactured");
  w.setFulfillmentStage("club", "O2", "manufactured"); await wait(20);
  ok("an order filled from finished stock isn't said to use anything up", p.q() === "Mark order O2 as manufactured? It can't be taken back.");
  await p.press("#cmCancel");
  w.setFulfillmentStage("club", "O1", "qaPacked"); await wait(20);
  ok("a step that can be taken back has no warning", p.q() === "Mark order O1 as QA and packed?" && !red());
  await p.press("#cmCancel");
  w.setFulfillmentStage("club", "O1", "manufactured", { warned: true }); await wait(20);
  ok("the board has said it already: only the date is asked", p.q() === "Mark order O1 as manufactured?" && !red());
  await p.press("#cmCancel");
  ok("the board's own move uses the same words", /warned: true/.test(read("public/admin-board-moves.js")) && /madeWarning_\(false, !!s\.allFromStock\)/.test(read("public/admin-board-moves.js")));

  console.log("\n=== Several orders at once ===");
  const ticks = d.createElement("div");
  ticks.innerHTML = ["O1", "O2"].map(o => `<input type="checkbox" class="order-select" data-order="${o}" checked>`).join("");
  d.body.appendChild(ticks);
  w.bulkSetFulfillmentStage("club", "manufactured"); await wait(20);
  ok("says it for all of them", p.q() === "Mark 2 orders as manufactured? Marking them made uses up the blanks and transfers. They can't be taken back." && red());
  await p.press("#cmCancel");
  w.bulkSetFulfillmentStage("club", "delivered"); await wait(20);
  ok("…and not for another step", p.q() === "Mark 2 orders as delivered?" && !red());
  await p.press("#cmCancel");
  ok("nothing was sent", p.of("bulkSetFulfillmentStage").length === 0);
  ticks.remove();

  console.log("\n=== Run order: printed lines ===");
  const body = d.createElement("div"); d.body.appendChild(body);
  body.innerHTML = '<button class="rtMake" data-item="1" data-order="O1" data-org="club">Mark made</button>' +
    '<button class="roDecMake" id="m1" data-item="2" data-order="O1" data-org="club">Mark made</button><button class="roDecMake" id="m2" data-item="3" data-order="O1" data-org="club">Mark done</button>';
  w.wireRunCards_(body);
  body.querySelector(".rtMake").click(); await wait(20);
  ok("a transfer line", p.q() === "Mark this line made? " + WARN && red());
  await p.press("#cmCancel");
  body.querySelector("#m1").click(); await wait(20);
  ok("another printed line", p.q() === "Mark this line made? " + WARN && red());
  await p.press("#cmCancel");
  body.querySelector("#m2").click(); await wait(20);
  ok("one that still has embroidery to run", p.q() === "Mark this decoration done? The piece is made when its embroidery is finished too. It can't be taken back." && red());
  await p.press("#cmCancel");

  console.log("\n=== Run order: hoopings ===");
  const steps = [{ label: "Front" }, { label: "Back" }];
  w.eval("window._roCtx = { selected: {}, machines: [], hoopsById: {}, busyMachineIds: new Set(), cards: {} }");
  w._roCtx.cards = { a: { job: { orderId: "O1", itemId: 1, qty: 1, steps }, step: steps[0] }, b: { job: { orderId: "O1", itemId: 1, qty: 1, steps }, step: steps[1] } };
  const btns = (key, step) => `<button class="run-btn" data-pkey="${key}" data-step="${step}" data-piece="1" data-orgid="club" data-orderid="O1">Mark done</button>` +
    `<button class="run-complete-btn" data-pkey="${key}" data-step="${step}" data-piece="1" data-runid="7" data-orgid="club" data-orderid="O1">Mark done</button>`;
  body.innerHTML = btns("a", 1) + btns("b", 2);
  w.wireRunOrderHandlers_(body, []);
  const [first, last] = body.querySelectorAll(".run-btn"), [endFirst, endLast] = body.querySelectorAll(".run-complete-btn");
  first.click(); await wait(20);
  ok("the first of two hoopings makes nothing yet: no warning", p.q() === "Mark hooping 1 (Front) of O1 done?" && !red());
  await p.press("#cmCancel");
  last.click(); await wait(20);
  ok("the last one makes the piece: warned", p.q() === "Mark hooping 2 (Back) of O1 done? " + WARN && red());
  await p.press("#cmCancel");
  endFirst.click(); await wait(60);
  ok("finishing a timed run part way: no warning", !!d.querySelector("#rfDone") && !d.querySelector("#rfMade"));
  d.querySelector("#rfCancel").click(); await wait(20);
  endLast.click(); await wait(60);
  ok("finishing the last one: warned above the button", !!d.querySelector("#rfMade") && d.querySelector("#rfMade").textContent === WARN);
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("ran to the end", false); process.exit(1); });
