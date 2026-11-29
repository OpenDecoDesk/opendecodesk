process.env.TZ = "UTC";
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// The Orders board's steps (phase 12): the real board.js, boardViews.js and db.js on sql.js, and the board's moves
// (public/admin-board-moves.js) in jsdom with the admin.js pieces it reads. Invented shops, orders and people only.
//   1. orderStep: ONE step per order for every real state — not paid, PO needed / to check, pay on delivery, design and
//      proof steps BEFORE blanks, blanks to order / ordered, the customer's garments, ready to run, in production, made,
//      packed to ship or for pickup, Ready for pickup, shipped, delivered, digital, completed, cancelled and voided.
//   2. Home agrees: board.js HOME_OF_STEP[orderStep(o)] === homeOrderStage(o) for every open order; design counts
//      under Paid whatever the blanks; Home's counts (getOpenOrderStages, getDashboard) from the same database.
//   3. The facts of a card, on the business's own day (America/Chicago, the clock fixed late in the evening).
//   4. Column rules (boardColumnOf): first match wins, facts that must hold and must not, nothing matched, junk in.
//   5. The board's reasons a card can't go to a column (the moves' targets), and its step worked out in the browser
//      the same way as the server's.
// The clock is fixed: Nov 21, 2026 05:30 UTC = Nov 20, 11:30 pm in Chicago, so "today" differs between the zones.

const ROOT = __dirname;
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

const RealDate = Date;
const NOW = RealDate.parse("2026-11-21T05:30:00.000Z");
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
const ago = (days) => new RealDate(NOW - days * 864e5).toISOString();

process.on("unhandledRejection", (e) => { console.error(e); ok("nothing in the test was left to fail unseen", false); });
let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });

const boardSrc = strip(read("functions/_lib/board.js")), viewsSrc = strip(read("functions/_lib/boardViews.js"));
const L = new Function(boardSrc + "\n" + viewsSrc + "\n" + strip(read("functions/_lib/db.js")) + `
return { ORDER_STEPS, CLOSED_STEPS, STEP_LABELS, HOME_OF_STEP, BOARD_FACTS, boardColumnOf, BOARD_DEFAULT_VIEWS, cleanBoardView,
  orderStep, homeOrderStage, designPending_, boardFacts_, isPickupOrder_, HOME_STAGES, insertOrder, createProduct, getBoardOrders,
  getOpenOrderStages, getDashboard, setFeatures, setLocaleSettings };`)();

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- 1 and 2: orderStep and Home, on orders as the server reads them --------------------------------------------------
const PAID = { paid: true, paidForWork: true, activeLines: 1, needsBlanks: true };
const DIG = { digitizingCompleteAt: "2026-11-02T15:00:00Z" };
const BLANKS = { blankOrderedAt: "2026-11-03T15:00:00Z", blankReceivedAt: "2026-11-04T15:00:00Z" };
const MADE = { ...PAID, ...DIG, ...BLANKS, manufacturedAt: "2026-11-05T15:00:00Z" };
const PACKED = { ...MADE, qaPackedAt: "2026-11-06T15:00:00Z" };
const ADDR = { shippingAddress: { name: "Pat", line1: "1 Example Way", city: "Springfield", state: "IL", zip: "62701" }, shippingMethod: "USPS Ground" };
// [what the order is, the order, its step, its Home tile (null = closed, not on Home)]
const CASES = [
  ["an order nobody has paid is Not paid", { activeLines: 1, needsBlanks: true }, "unpaid", "new"],
  ["a Net 30 order with no PO yet is PO needed", { activeLines: 1, net30: true }, "poNeeded", "new"],
  ["a Net 30 order whose PO is only spaces is PO needed", { activeLines: 1, net30: true, poNumber: "   " }, "poNeeded", "new"],
  ["a Net 30 order whose PO the customer typed is PO to check", { activeLines: 1, net30: true, poNumber: "1001" }, "poToCheck", "new"],
  ["a Net 30 order with its PO accepted goes on to the work", { activeLines: 1, net30: true, poNumber: "1001", poAcceptedAt: "2026-11-02T15:00:00Z" }, "blanksToOrder", "paid"],
  ["a Net 30 order is checked before an unpaid one: its PO status shows, not Not paid", { activeLines: 1, net30: true, payOnDelivery: false }, "poNeeded", "new"],
  ["pay on delivery goes on to the work unpaid", { activeLines: 1, payOnDelivery: true }, "blanksToOrder", "paid"],
  ["paid for everything but a rush fee goes on to the work", { activeLines: 1, paidForWork: true }, "blanksToOrder", "paid"],
  ["paid, no design work, no blanks ordered: Blanks to order", { ...PAID }, "blanksToOrder", "paid"],
  ["still to digitize comes before the blanks: Digitizing", { ...PAID, needsDigitizing: true }, "digitizing", "paid"],
  ["still to digitize with its blanks already in is still Digitizing (design before blanks)", { ...PAID, ...BLANKS, needsDigitizing: true }, "digitizing", "paid"],
  ["approval needed and digitizing not done is Digitizing first", { ...PAID, needsDigitizing: true, needsDesignApproval: true }, "digitizing", "paid"],
  ["approval needed, digitized, no proof sent: Proof to send", { ...PAID, ...DIG, needsDigitizing: true, needsDesignApproval: true }, "proofToSend", "paid"],
  ["approval needed, the proof out with the customer: Proof out", { ...PAID, ...DIG, needsDigitizing: true, needsDesignApproval: true, proofStatus: "pending" }, "proofOut", "paid"],
  ["approval needed, the customer asked for changes: Changes requested", { ...PAID, ...DIG, needsDigitizing: true, needsDesignApproval: true, proofStatus: "revision" }, "proofChanges", "paid"],
  ["approval needed with the blanks in is still a proof step (design before blanks)", { ...PAID, ...BLANKS, ...DIG, needsDesignApproval: true, proofStatus: "pending" }, "proofOut", "paid"],
  ["an approved proof not yet marked approved is still Proof to send", { ...PAID, needsDesignApproval: true, proofStatus: "approved" }, "proofToSend", "paid"],
  ["the design approved: the approval is enough even with digitizing not marked", { ...PAID, needsDigitizing: true, needsDesignApproval: true, designApprovedAt: "2026-11-02T15:00:00Z" }, "blanksToOrder", "paid"],
  ["approval not needed and digitized: Blanks to order", { ...PAID, ...DIG, needsDigitizing: true, needsDesignApproval: false }, "blanksToOrder", "paid"],
  ["only true counts as needing design work (a 1 from an old reader does not)", { ...PAID, needsDigitizing: 1, needsDesignApproval: 1 }, "blanksToOrder", "paid"],
  ["blanks ordered, not received: Blanks ordered", { ...PAID, blankOrderedAt: "2026-11-03T15:00:00Z", blankWaiting: 1 }, "blanksOrdered", "blanks"],
  ["blanks ordered with the customer's garments out too, a blank still out: Blanks ordered", { ...PAID, blankOrderedAt: "2026-11-03T15:00:00Z", blankWaiting: 1, ownGarments: { lines: 1, waiting: 1 } }, "blanksOrdered", "blanks"],
  ["every blank in and only the customer's garments out: Waiting on garments", { ...PAID, blankOrderedAt: "2026-11-03T15:00:00Z", blankWaiting: 0, ownGarments: { lines: 1, waiting: 1 } }, "garmentsWaiting", "blanks"],
  ["the blanks in but the customer's garments not checked in: Waiting on garments", { ...PAID, ...BLANKS, ownGarments: { lines: 1, waiting: 2 } }, "garmentsWaiting", "blanks"],
  ["only the customer's own garments (no blank), not checked in: Waiting on garments", { ...PAID, needsBlanks: false, ownGarments: { lines: 1, waiting: 1 } }, "garmentsWaiting", "blanks"],
  ["the customer's garments all checked in: Ready to run", { ...PAID, ...BLANKS, ownGarments: { lines: 1, waiting: 0 } }, "readyToRun", "run"],
  ["blanks in, nothing started: Ready to run", { ...PAID, ...BLANKS }, "readyToRun", "run"],
  ["nothing uses a blank: straight to Ready to run", { ...PAID, needsBlanks: false }, "readyToRun", "run"],
  ["a piece started, made or a transfer applied on the Run order: In production", { ...PAID, ...BLANKS, started: true }, "inProduction", "run"],
  ["made, not QA'd and packed: Made", { ...MADE }, "made", "qa"],
  ["design work is ignored once it's made", { ...MADE, needsDigitizing: true, needsDesignApproval: true, digitizingCompleteAt: "" }, "made", "qa"],
  ["packed with a ship-to address: Packed to ship", { ...PACKED, ...ADDR }, "packedToShip", "ship"],
  ["packed, no address and no method: Packed for pickup", { ...PACKED, shippingAddress: null, shippingMethod: "" }, "packedForPickup", "ship"],
  ["packed for pickup by the shop's own pickup option", { ...PACKED, shippingAddress: "null", shippingMethod: "Pick up at practice" }, "packedForPickup", "ship"],
  ["no address but a carrier's method is not a pickup", { ...PACKED, shippingAddress: null, shippingMethod: "UPS Pickup" }, "packedToShip", "ship"],
  ["no address but a tracking number is not a pickup", { ...PACKED, shippingAddress: null, trackingNumber: "1Z999" }, "packedToShip", "ship"],
  ["no address but a live label is not a pickup", { ...PACKED, shippingAddress: null, labels: [{ voidedAt: null }] }, "packedToShip", "ship"],
  ["a voided label leaves it a pickup", { ...PACKED, shippingAddress: null, labels: [{ voidedAt: "2026-11-06T16:00:00Z" }] }, "packedForPickup", "ship"],
  ["a row's own pickup answer wins over the address", { ...PACKED, ...ADDR, pickup: true }, "packedForPickup", "ship"],
  ["a row that says not a pickup ships even with no address", { ...PACKED, shippingAddress: null, pickup: false }, "packedToShip", "ship"],
  ["a pickup the customer was told is ready: Ready for pickup", { ...PACKED, pickup: true, readyForPickupAt: "2026-11-07T15:00:00Z" }, "readyForPickup", "ship"],
  ["Ready for pickup on an order that ships means nothing: Packed to ship", { ...PACKED, pickup: false, readyForPickupAt: "2026-11-07T15:00:00Z" }, "packedToShip", "ship"],
  ["shipped, not delivered: Shipped (on the way, not a Home tile)", { ...PACKED, ...ADDR, shippedAt: "2026-11-07T15:00:00Z" }, "shipped", ""],
  ["delivered (or picked up), not completed: Delivered", { ...PACKED, pickup: true, deliveredAt: "2026-11-08T15:00:00Z" }, "deliveredOpen", ""],
  ["delivered without a shipped date: Delivered", { ...PACKED, ...ADDR, deliveredAt: "2026-11-08T15:00:00Z" }, "deliveredOpen", ""],
  // Imported from a store as already fulfilled: paid and shipped, with no make step recorded (ORDE-SHOPIFY-1001 on test
  // was shown as Ready to run, and an Etsy one as Blanks to order, though the Run order rightly left them out).
  ["imported as shipped, no blank needed and no make step: Shipped, not Ready to run", { ...PAID, ...ADDR, needsBlanks: false, shippedAt: "2026-11-05T19:00:00Z" }, "shipped", ""],
  ["imported as shipped, blanks needed but none ordered: Shipped, not Blanks to order", { ...PAID, ...ADDR, shippedAt: "2026-11-04T19:00:00Z" }, "shipped", ""],
  ["imported as shipped with a design still to digitize: Shipped", { ...PAID, ...ADDR, needsDigitizing: true, shippedAt: "2026-11-04T19:00:00Z" }, "shipped", ""],
  ["imported as delivered with nothing made: Delivered", { ...PAID, needsBlanks: false, deliveredAt: "2026-11-06T19:00:00Z" }, "deliveredOpen", ""],
  ["downloads only, paid: Digital, to close", { ...PAID, digitalOnly: true, needsDigitizing: true }, "digitalOpen", "ship"],
  ["downloads only, not paid: Not paid", { activeLines: 1, digitalOnly: true }, "unpaid", "new"],
  ["completed: Completed", { ...PACKED, deliveredAt: "2026-11-08T15:00:00Z", completedAt: "2026-11-09T15:00:00Z" }, "completed", null],
  ["completed and unpaid is still Completed (closed first)", { activeLines: 1, completedAt: "2026-11-09T15:00:00Z" }, "completed", null],
  ["every line cancelled: Cancelled", { ...PAID, activeLines: 0 }, "cancelled", null],
  ["every line cancelled on a parsed order (activeItems): Cancelled", { paid: true, needsBlanks: true, activeItems: 0 }, "cancelled", null],
  ["every line cancelled wins over completed", { ...PAID, activeLines: 0, completedAt: "2026-11-09T15:00:00Z" }, "cancelled", null],
  ["voided: Voided, before anything else", { ...PAID, activeLines: 0, completedAt: "2026-11-09T15:00:00Z", voidedAt: "2026-11-10T15:00:00Z" }, "voided", null],
];

function part1() {
  for (const [name, o, step, home] of CASES) {
    const got = L.orderStep(o);
    ok("orderStep: " + name, got === step);
    if (home !== null) ok("  Home agrees (" + L.STEP_LABELS[step] + " counts under " + (home || "on the way") + ")",
      L.HOME_OF_STEP[got] === home && L.homeOrderStage(o) === home);
    else ok("  a closed step has no Home tile", L.HOME_OF_STEP[got] === null && L.CLOSED_STEPS.includes(got));
  }
  ok("orderStep: no order has no step", L.orderStep(null) === "" && L.orderStep(undefined) === "");
  ok("orderStep: an order read without its lines counted is not taken for cancelled", L.orderStep({ paid: true }) === "blanksToOrder");
  const hit = new Set(CASES.map(c => c[2]));
  ok("every step of the board is reached by some real order above", L.ORDER_STEPS.every(s => hit.has(s)) && hit.size === L.ORDER_STEPS.length);
  ok("every step has a label and a Home tile entry, and nothing else does",
    L.ORDER_STEPS.every(s => typeof L.STEP_LABELS[s] === "string" && L.STEP_LABELS[s] && s in L.HOME_OF_STEP) &&
    Object.keys(L.STEP_LABELS).length === L.ORDER_STEPS.length && Object.keys(L.HOME_OF_STEP).length === L.ORDER_STEPS.length);
  ok("every Home tile an open step counts under is one of Home's tiles (or on the way)",
    L.ORDER_STEPS.filter(s => !L.CLOSED_STEPS.includes(s)).every(s => L.HOME_STAGES.includes(L.HOME_OF_STEP[s]) || L.HOME_OF_STEP[s] === ""));
  ok("the closed steps come first in board order, then payment, then design before blanks",
    eq(L.ORDER_STEPS.slice(0, 3), ["voided", "cancelled", "completed"]) &&
    L.ORDER_STEPS.indexOf("proofChanges") < L.ORDER_STEPS.indexOf("blanksToOrder") &&
    L.ORDER_STEPS.indexOf("unpaid") < L.ORDER_STEPS.indexOf("digitizing") &&
    L.ORDER_STEPS.indexOf("packedForPickup") < L.ORDER_STEPS.indexOf("readyForPickup") && L.ORDER_STEPS.indexOf("readyForPickup") < L.ORDER_STEPS.indexOf("shipped"));
  ok("Home's tiles follow the steps in order: new, paid (design and blanks to order), blanks, run, qa, ship (digital, to close, counts under ship)",
    eq([...new Set(L.ORDER_STEPS.filter(s => s !== "digitalOpen").map(s => L.HOME_OF_STEP[s]).filter(Boolean))], ["new", "paid", "blanks", "run", "qa", "ship"]) &&
    L.HOME_OF_STEP.digitalOpen === "ship");

  // designPending_ on its own.
  ok("design: digitizing still to do", L.designPending_({ needsDigitizing: true }) === "digitizing");
  ok("design: approval still to give once digitized", L.designPending_({ needsDigitizing: true, digitizingCompleteAt: "x", needsDesignApproval: true }) === "approval");
  ok("design: approval needed without digitizing is approval", L.designPending_({ needsDesignApproval: true }) === "approval");
  ok("design: nothing once approved, even with digitizing not marked", L.designPending_({ needsDigitizing: true, needsDesignApproval: true, designApprovedAt: "x" }) === "");
  ok("design: nothing once made, shipped or delivered", ["manufacturedAt", "shippedAt", "deliveredAt"].every(k => L.designPending_({ needsDigitizing: true, [k]: "x" }) === ""));
  ok("design: nothing for no order or an order read without the design fields", L.designPending_(null) === "" && L.designPending_({}) === "");
}

// ---- 3: the facts --------------------------------------------------------------------------------------------------------
function part3() {
  const T = "2026-11-20";
  const f = (o) => L.boardFacts_(o, T);
  const all = f({});
  ok("facts: every fact of the board is worked out, and only those", eq(Object.keys(all).sort(), L.BOARD_FACTS.slice().sort()));
  ok("facts: an order with nothing set has no due date and a balance due, nothing else",
    all.noDueDate && all.balanceDue && L.BOARD_FACTS.filter(k => k !== "noDueDate" && k !== "balanceDue").every(k => all[k] === false));
  ok("facts: due yesterday and not out the door is late, not due soon", f({ dueDate: "2026-11-19" }).late && !f({ dueDate: "2026-11-19" }).dueSoon);
  ok("facts: due today is due soon, not late", !f({ dueDate: T }).late && f({ dueDate: T }).dueSoon);
  ok("facts: due in two days is due soon", f({ dueDate: "2026-11-22" }).dueSoon);
  ok("facts: due in three days is neither", !f({ dueDate: "2026-11-23" }).dueSoon && !f({ dueDate: "2026-11-23" }).late);
  ok("facts: a due date with a time is read by its day", f({ dueDate: "2026-11-19T23:00:00Z" }).late);
  ok("facts: shipped or delivered is never late or due soon", ["shippedAt", "deliveredAt"].every(k => !f({ dueDate: "2026-11-01", [k]: "x" }).late && !f({ dueDate: T, [k]: "x" }).dueSoon));
  ok("facts: completed or voided is never late or due soon", ["completedAt", "voidedAt"].every(k => !f({ dueDate: "2026-11-01", [k]: "x" }).late && !f({ dueDate: T, [k]: "x" }).dueSoon));
  ok("facts: a due date means it has one", !f({ dueDate: T }).noDueDate);
  ok("facts: rush asked for", f({ rushRequested: true }).rush && !f({}).rush);
  ok("facts: a rush whose pay-by day has passed unpaid", f({ rushRequested: true, rushPayBy: "2026-11-19" }).rushPayByPassed);
  ok("facts: …not on the pay-by day itself", !f({ rushRequested: true, rushPayBy: T + "T23:00:00Z" }).rushPayByPassed);
  ok("facts: …not once paid, and not without a rush or a pay-by day",
    !f({ rushRequested: true, rushPayBy: "2026-11-19", paid: true }).rushPayByPassed && !f({ rushPayBy: "2026-11-19" }).rushPayByPassed && !f({ rushRequested: true }).rushPayByPassed);
  ok("facts: paid means no balance due", !f({ paid: true }).balanceDue);
  ok("facts: pay on delivery and Net 30 as the order says", f({ payOnDelivery: 1 }).payOnDelivery && f({ net30: 1 }).net30 && !f({ net30: 0 }).net30);
  ok("facts: a live label not yet shipped", f({ liveLabels: 1 }).labelCreated && !f({ liveLabels: 1, shippedAt: "x" }).labelCreated && !f({ liveLabels: 0 }).labelCreated);
  ok("facts: the customer's own garments on any line, checked in or not", f({ ownGarments: { lines: 1, waiting: 0 } }).ownGarments && !f({ ownGarments: { lines: 0, waiting: 0 } }).ownGarments);
  ok("facts: order designs still to upload", f({ designsMissing: 2 }).designsMissing && !f({ designsMissing: 0 }).designsMissing);
  ok("facts: a digital line", f({ digitalLines: 1 }).hasDigital && !f({ digitalLines: 0 }).hasDigital);
  ok("facts: imported (it has a source) and made from a quote", f({ source: "import" }).imported && !f({ source: "" }).imported && f({ fromQuote: true }).fromQuote);
}

// ---- 4: column rules -------------------------------------------------------------------------------------------------------
function part4() {
  const def = { columns: [
    { key: "rush-run", label: "Rush to run", steps: ["readyToRun", "inProduction"], where: { all: ["rush"], none: [] } },
    { key: "run", label: "To run", steps: ["readyToRun"], where: { all: [], none: ["late"] } },
    { key: "late-run", label: "Late", steps: ["readyToRun"] },
    { key: "pod", label: "Pay on delivery, not late", steps: ["made"], where: { all: ["payOnDelivery", "balanceDue"], none: ["late", "net30"] } },
    { key: "bare", label: "No facts", steps: ["made"] },
  ] };
  const card = (step, facts = {}) => ({ step, facts });
  ok("columns: the first column whose step and facts match wins", L.boardColumnOf(def, card("readyToRun", { rush: true, late: true })) === "rush-run");
  ok("columns: a fact that must be there and isn't moves it on to the next", L.boardColumnOf(def, card("readyToRun", {})) === "run");
  ok("columns: a fact that must not be there and is moves it on", L.boardColumnOf(def, card("readyToRun", { late: true })) === "late-run");
  ok("columns: every fact of `all` must hold", L.boardColumnOf(def, card("made", { payOnDelivery: true })) === "bare" &&
    L.boardColumnOf(def, card("made", { payOnDelivery: true, balanceDue: true })) === "pod");
  ok("columns: any fact of `none` keeps it out", L.boardColumnOf(def, card("made", { payOnDelivery: true, balanceDue: true, net30: true })) === "bare");
  ok("columns: a step no column has is on no column (the board's footer counts it)", L.boardColumnOf(def, card("shipped", { rush: true })) === "");
  ok("columns: a card without facts is read as having none", L.boardColumnOf(def, { step: "inProduction" }) === "" && L.boardColumnOf(def, { step: "readyToRun", facts: "rush" }) === "run");
  ok("columns: no view, no columns or no card is no column",
    L.boardColumnOf(null, card("made")) === "" && L.boardColumnOf({}, card("made")) === "" && L.boardColumnOf({ columns: "x" }, card("made")) === "" && L.boardColumnOf(def, null) === "");
  ok("columns: a broken column is passed over", L.boardColumnOf({ columns: [null, { key: "x" }, { key: "ok", steps: ["made"] }] }, card("made")) === "ok");
  ok("columns: a fact given as a truthy value counts", L.boardColumnOf(def, card("readyToRun", { rush: 1 })) === "rush-run");
  const saved = L.cleanBoardView("Example view", def);
  ok("columns: a view as saved (cleanBoardView) places cards the same way",
    !saved.error && [["readyToRun", { rush: true }], ["readyToRun", { late: true }], ["made", { payOnDelivery: true, balanceDue: true }], ["shipped", {}]]
      .every(([s, fc]) => L.boardColumnOf(saved.definition, card(s, fc)) === L.boardColumnOf(def, card(s, fc))));

  // The built-in views: every open step has a column on All steps; Payments to chase by its facts.
  const v = (k) => L.BOARD_DEFAULT_VIEWS.find(x => x.key === k).definition;
  const allSteps = v("all-steps");
  ok("All steps: every step but cancelled and voided has a column", L.ORDER_STEPS.filter(s => s !== "cancelled" && s !== "voided").every(s => L.boardColumnOf(allSteps, card(s)) !== "") &&
    L.boardColumnOf(allSteps, card("cancelled")) === "" && L.boardColumnOf(allSteps, card("voided")) === "");
  ok("All steps: the design steps share the Design column, before Blanks to order",
    ["digitizing", "proofToSend", "proofOut", "proofChanges"].every(s => L.boardColumnOf(allSteps, card(s)) === "design") &&
    allSteps.columns.findIndex(c => c.key === "design") < allSteps.columns.findIndex(c => c.key === "blanks-to-order"));
  ok("All steps: one Packed column for ship, pickup, Ready for pickup and digital",
    ["packedToShip", "packedForPickup", "readyForPickup", "digitalOpen"].every(s => L.boardColumnOf(allSteps, card(s)) === "packed"));
  const pay = v("payments");
  ok("Payments to chase: a pay on delivery order at work is in its column", L.boardColumnOf(pay, card("made", { payOnDelivery: true })) === "pay-on-delivery");
  ok("Payments to chase: paid work is on no column", L.boardColumnOf(pay, card("made", {})) === "");
  ok("Payments to chase: delivered with a balance is Delivered, balance due — unless it's Net 30",
    L.boardColumnOf(pay, card("deliveredOpen", { balanceDue: true })) === "balance-due" && L.boardColumnOf(pay, card("deliveredOpen", { balanceDue: true, net30: true })) === "net30-owed");
  ok("Payments to chase: delivered and paid is on no column", L.boardColumnOf(pay, card("deliveredOpen", {})) === "");
}

// ---- 2 again: the same orders from a real database -----------------------------------------------------------------------
async function part2db() {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  const t = "2026-11-01T15:00:00.000Z";
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','${t}','${t}');
    INSERT INTO designs (id, orgId, name, createdAt, updatedAt) VALUES (1, 'club', 'Club logo', '${t}', '${t}');`);
  await L.setLocaleSettings(d1, { timeZone: "America/Chicago", country: "US" });
  await L.setFeatures(d1, { ownGarments: true });
  const prod = (productId, extra = {}) => L.createProduct(d1, "club", Object.assign({ productId, type: "shirt", name: "Example " + productId, pricingMode: "flat", flatPrice: 20, visible: true }, extra));
  await prod("cap"); await prod("tee"); await prod("name"); await prod("nb", { noBlankNeeded: true }); await prod("dl", { digital: true });
  d1._raw.exec("UPDATE products SET designId = 1 WHERE productId IN ('cap', 'name', 'nb')");
  const line = (productId, extra = {}) => Object.assign({ productId, name: "Example " + productId, type: "shirt", size: "M", qty: 2, unitPrice: 20 }, extra);
  const ADDRESS = { name: "Pat", line1: "1 Example Way", city: "Springfield", state: "IL", zip: "62701" };
  let n = 0;
  const add = async (id, lines, extra = {}) => {
    n++;
    await L.insertOrder(d1, Object.assign({ orderId: id, orgId: "club", customerName: "Pat Example", contact: "pat@example.com",
      placedAt: ago(40 - n / 10), shippingAddress: ADDRESS, shippingMethod: "USPS Ground" }, extra), lines);
  };
  const set = (id, sql, binds = []) => d1._raw.run(`UPDATE orders SET ${sql} WHERE orderId = ?`, [...binds, id]);
  const setLines = (id, sql, binds = []) => d1._raw.run(`UPDATE order_items SET ${sql} WHERE orderId = ?`, [...binds, id]);
  const T1 = ago(10), T2 = ago(9), T3 = ago(8), T4 = ago(7), T5 = ago(6), T6 = ago(5);
  const paid = (id) => set(id, "paid = 1, paidAt = ?", [T1]);
  const blanksIn = (id) => { set(id, "blankOrderedAt = ?, blankReceivedAt = ?", [T2, T3]); setLines(id, "blankOrderedAt = ?, blankReceivedAt = ?", [T2, T3]); };
  const proof = (id, status, at) => d1._raw.run("INSERT INTO design_verifications (token, orgId, orderId, customerEmail, status, sentAt) VALUES (?, 'club', ?, 'pat@example.com', ?, ?)",
    ["tok-" + id + "-" + at, id, status, at]);

  // [order id, its step, how it was made]
  const want = [];
  const mk = async (id, step, lines, extra, then) => { await add(id, lines, extra); if (then) await then(id); want.push([id, step]); };
  await mk("U1", "unpaid", [line("cap")]);
  await mk("N1", "poNeeded", [line("cap")], {}, (id) => set(id, "net30 = 1"));
  await mk("N2", "poToCheck", [line("cap")], {}, (id) => set(id, "net30 = 1, poNumber = '1001', poTypedAt = ?", [T1]));
  await mk("N3", "blanksToOrder", [line("cap")], {}, (id) => set(id, "net30 = 1, poNumber = '1002', poAcceptedAt = ?", [T1]));
  await mk("POD1", "blanksToOrder", [line("cap")], {}, (id) => set(id, "payOnDelivery = 1"));
  await mk("PFW1", "blanksToOrder", [line("cap")], {}, (id) => set(id, "paidForWork = 1"));
  await mk("DZ1", "digitizing", [line("tee")], {}, paid);
  await mk("DZ2", "digitizing", [line("tee")], {}, (id) => { paid(id); blanksIn(id); });
  await mk("PR1", "proofToSend", [line("name", { personalized: true, persName: "Pat" })], {}, (id) => { paid(id); set(id, "digitizingCompleteAt = ?", [T2]); });
  await mk("PR2", "proofOut", [line("name", { personalized: true, persName: "Pat" })], {}, (id) => { paid(id); set(id, "digitizingCompleteAt = ?", [T2]); proof(id, "pending", T3); });
  await mk("PR3", "proofChanges", [line("name", { personalized: true, persName: "Pat" })], {}, (id) => { paid(id); set(id, "digitizingCompleteAt = ?", [T2]); proof(id, "pending", T3); proof(id, "revision", T4); });
  await mk("PR4", "proofOut", [line("name", { personalized: true, persName: "Pat" })], {}, (id) => { paid(id); set(id, "digitizingCompleteAt = ?", [T2]); blanksIn(id); proof(id, "revision", T3); proof(id, "pending", T4); });
  await mk("PR5", "blanksToOrder", [line("name", { personalized: true, persName: "Pat" })], {}, (id) => { paid(id); set(id, "designApprovedAt = ?", [T2]); });
  await mk("BL1", "blanksToOrder", [line("cap")], { dueDate: "2026-11-20" }, paid);
  await mk("BL2", "blanksOrdered", [line("cap")], { dueDate: "2026-11-19" }, (id) => { paid(id); set(id, "blankOrderedAt = ?", [T2]); setLines(id, "blankOrderedAt = ?", [T2]); });
  await mk("BL3", "readyToRun", [line("cap")], { dueDate: "2026-11-22" }, (id) => { paid(id); blanksIn(id); });
  await mk("NB1", "readyToRun", [line("nb")], { dueDate: "2026-11-23" }, paid);
  await mk("OG1", "garmentsWaiting", [line("cap", { customerOwned: true })], {}, paid);
  await mk("OG2", "readyToRun", [line("cap", { customerOwned: true })], {}, (id) => { paid(id); setLines(id, "ownReceivedAt = ?", [T2]); });
  await mk("OG3", "garmentsWaiting", [line("cap"), line("cap", { customerOwned: true })], {}, (id) => {
    paid(id); set(id, "blankOrderedAt = ?", [T2]); d1._raw.run("UPDATE order_items SET blankOrderedAt = ?, blankReceivedAt = ? WHERE orderId = ? AND COALESCE(customerOwned, 0) = 0", [T2, T3, id]); });
  await mk("OG4", "blanksOrdered", [line("cap"), line("cap", { customerOwned: true })], {}, (id) => {
    paid(id); set(id, "blankOrderedAt = ?", [T2]); d1._raw.run("UPDATE order_items SET blankOrderedAt = ? WHERE orderId = ? AND COALESCE(customerOwned, 0) = 0", [T2, id]); });
  for (const [id, col, val] of [["IP1", "manufacturedQty", 1], ["IP2", "decStartedAt", T4], ["IP3", "transfersAppliedAt", T4], ["IP4", "decMadeAt", T4]])
    await mk(id, "inProduction", [line("cap")], {}, (x) => { paid(x); blanksIn(x); setLines(x, col + " = ?", [val]); });
  await mk("IP5", "readyToRun", [line("cap")], {}, (id) => { paid(id); blanksIn(id); setLines(id, "manufacturedQty = 0"); });
  const made = (id) => { paid(id); blanksIn(id); set(id, "manufacturedAt = ?", [T4]); };
  const packed = (id) => { made(id); set(id, "qaPackedAt = ?", [T5]); };
  await mk("MD1", "made", [line("cap")], {}, made);
  await mk("MD2", "made", [line("tee")], {}, made);   // never digitized, made anyway (before the switch): no design step after
  await mk("PK1", "packedToShip", [line("cap")], {}, packed);
  await mk("PK2", "packedForPickup", [line("cap")], { shippingAddress: null, shippingMethod: "" }, packed);
  await mk("PK3", "readyForPickup", [line("cap")], { shippingAddress: null, shippingMethod: "" }, (id) => { packed(id); set(id, "readyForPickupAt = ?", [T6]); });
  await mk("PK4", "packedToShip", [line("cap")], { shippingAddress: null, shippingMethod: "UPS Ground" }, packed);
  await mk("PK5", "packedForPickup", [line("cap")], { shippingAddress: null, shippingMethod: "Pick up at practice" }, packed);
  await mk("PK6", "packedToShip", [line("cap")], { shippingAddress: null, shippingMethod: "" }, (id) => { packed(id); set(id, "trackingNumber = '9400100000000000000000'"); });
  await mk("SH1", "shipped", [line("cap")], {}, (id) => { packed(id); set(id, "shippedAt = ?", [T6]); });
  await mk("DV1", "deliveredOpen", [line("cap")], { shippingAddress: null, shippingMethod: "" }, (id) => { packed(id); set(id, "readyForPickupAt = ?, deliveredAt = ?", [T6, ago(1)]); });
  await mk("DG1", "digitalOpen", [line("dl")], {}, paid);
  await mk("DG2", "unpaid", [line("dl")]);
  await mk("CP1", "completed", [line("cap")], {}, (id) => { packed(id); set(id, "deliveredAt = ?, completedAt = ?", [ago(4), ago(3)]); });
  await mk("CX1", "cancelled", [line("cap")], {}, (id) => setLines(id, "cancelDate = ?", [ago(2)]));
  await mk("VD1", "voided", [line("cap")], {}, (id) => set(id, "voidedAt = ?", [ago(2)]));
  // Never on the board: a test order, and closed ones outside the days asked for.
  await add("TST1", [line("cap")]); set("TST1", "isTest = 1");
  await add("CP2", [line("cap")]); packed("CP2"); set("CP2", "deliveredAt = ?, completedAt = ?", [ago(30), ago(20)]);
  await add("CX2", [line("cap")]); setLines("CX2", "cancelDate = ?", [ago(20)]);

  const got = await L.getBoardOrders(d1, { completedDays: 14, cancelledDays: 14 });
  const by = Object.fromEntries(got.orders.map(o => [o.orderId, o]));
  for (const [id, step] of want) ok(`getBoardOrders: order ${id} is at ${L.STEP_LABELS[step]}`, by[id] && by[id].step === step);
  ok("getBoardOrders: a test order and closed orders older than the days asked for aren't there", !by.TST1 && !by.CP2 && !by.CX2 && got.more === false);
  ok("getBoardOrders: the database's orders reach every step of the board", L.ORDER_STEPS.every(s => got.orders.some(o => o.step === s)));
  ok("getBoardOrders: the proof's latest status is on the card", by.PR3.verification === "revision" && by.PR4.verification === "pending" && by.PR1.verification === "");
  ok("getBoardOrders: pickup is worked out from the order", by.PK2.pickup === true && by.PK5.pickup === true && by.PK1.pickup === false && by.PK4.pickup === false && by.PK6.pickup === false && by.DG1.pickup === false);
  ok("getBoardOrders: the customer's garments on the card (lines, still out)", by.OG3.ownLines === 1 && by.OG3.ownWaiting === 1 && by.OG2.ownWaiting === 0);
  ok("getBoardOrders: a Net 30 order's PO status on the card", by.N1.poStatus === "PO needed" && by.N2.poStatus === "PO to check" && by.N3.poStatus === "accepted" && by.U1.poStatus === "");
  ok("getBoardOrders: designs missing for a typed-in name not yet uploaded", by.PR1.designsMissing === 1 && by.BL1.designsMissing === 0);
  const plain = await L.getBoardOrders(d1, {});
  ok("getBoardOrders: no closed orders unless asked for", !plain.orders.some(o => L.CLOSED_STEPS.includes(o.step)));

  // The facts on the business's day: 11:30 pm in Chicago is still Nov 20 there (Nov 21 in UTC).
  ok("facts on the board: due today in Chicago is due soon, not late (it's still the 20th there)", by.BL1.facts.dueSoon === true && by.BL1.facts.late === false);
  ok("facts on the board: due yesterday is late", by.BL2.facts.late === true && by.BL2.facts.dueSoon === false);
  ok("facts on the board: due in two days is due soon, in three is neither", by.BL3.facts.dueSoon === true && by.NB1.facts.dueSoon === false && by.NB1.facts.late === false);
  ok("facts on the board: pay on delivery, Net 30, balance due and the garments", by.POD1.facts.payOnDelivery && by.N3.facts.net30 && by.U1.facts.balanceDue && !by.BL1.facts.balanceDue && by.OG2.facts.ownGarments && !by.BL1.facts.ownGarments);
  ok("facts on the board: digital lines and missing designs", by.DG1.facts.hasDigital && !by.BL1.facts.hasDigital && by.PR1.facts.designsMissing && !by.BL1.facts.designsMissing);
  const utc = await L.getBoardOrders(d1, { today: "2026-11-21" });
  ok("facts on the board: the day given wins (on the 21st the order due the 20th is late)", utc.orders.find(o => o.orderId === "BL1").facts.late === true);

  // Home: the same database, its own reader.
  const stages = await L.getOpenOrderStages(d1);
  const home = Object.fromEntries(stages.map(s => [s.orderId, s.stage]));
  const open = got.orders.filter(o => !L.CLOSED_STEPS.includes(o.step));
  ok("Home reads the same open orders as the board", eq(Object.keys(home).sort(), open.map(o => o.orderId).sort()));
  for (const o of open) ok(`Home agrees on order ${o.orderId}: ${L.STEP_LABELS[o.step]} counts under ${L.HOME_OF_STEP[o.step] || "on the way"}`, home[o.orderId] === L.HOME_OF_STEP[o.step]);
  ok("Home: an order still to digitize with its blanks in counts under Paid, not Run", home.DZ2 === "paid" && home.PR4 === "paid");
  ok("Home: the Net 30 orders still new say why", stages.find(s => s.orderId === "N1").poStatus === "PO needed" && stages.find(s => s.orderId === "N2").poStatus === "PO to check" &&
    !("poStatus" in stages.find(s => s.orderId === "N3")) && !("poStatus" in stages.find(s => s.orderId === "U1")));
  const tally = Object.fromEntries(L.HOME_STAGES.map(k => [k, 0]));
  let onTheWay = 0;
  for (const o of open) { const h = L.HOME_OF_STEP[o.step]; if (h) tally[h]++; else onTheWay++; }
  const dash = await L.getDashboard(d1, { today: "2026-11-20", fresh: true, blocks: ["orders"] });
  ok("Home's counts: each tile counts the board's orders whose step it holds", eq(dash.stages, tally));
  ok("Home's counts: the open total and those on the way", dash.open === open.length && dash.onTheWay === onTheWay && onTheWay === 2);
  ok("Home's counts: POs to check and needed", dash.poToCheck === 1 && dash.poNeeded === 1);
  // Paid: five with blanks to order (N3, POD1, PFW1, PR5, BL1), two to digitize (DZ1, DZ2), four at a proof (PR1–PR4).
  ok("Home's counts: the design steps add to Paid (eleven: five blanks to order, two to digitize, four at a proof)", dash.stages.paid === 11 &&
    tally.paid === open.filter(o => ["digitizing", "proofToSend", "proofOut", "proofChanges", "blanksToOrder"].includes(o.step)).length);
}

// Before migrations/0123 (no Ready for pickup): the board says the database needs its update; Home still counts.
async function partOld() {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter(f => /^\d{4}_/.test(f) && f >= "0006" && f < "0123").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('club','club','Example Club','t','t');`);
  await L.createProduct(d1, "club", { productId: "tee", type: "shirt", name: "Example tee", pricingMode: "flat", flatPrice: 20, visible: true });
  await L.insertOrder(d1, { orderId: "OLD1", orgId: "club", customerName: "Pat Example", contact: "pat@example.com", placedAt: ago(3),
    shippingAddress: { name: "Pat", line1: "1 Example Way", city: "Springfield", state: "IL", zip: "62701" } },
    [{ productId: "tee", name: "Example tee", type: "shirt", size: "M", qty: 1, unitPrice: 20 }]);
  d1._raw.run("UPDATE orders SET paid = 1, blankOrderedAt = ?, blankReceivedAt = ? WHERE orderId = 'OLD1'", [ago(2), ago(1)]);
  const r = await L.getBoardOrders(d1, {});
  ok("before the database's update: the board says it needs it, in words", r.notReady === true && /needs the database's latest updates/.test(r.error || ""));
  const s = await L.getOpenOrderStages(d1);
  ok("before the database's update: Home still counts design before blanks (to digitize, blanks in: Paid)", s.length === 1 && s[0].stage === "paid");
}

// ---- 5: the browser's step and the reasons a card can't move --------------------------------------------------------------
function liftFn(src, name) {
  const at = src.search(new RegExp("^function " + name.replace(/\$/g, "\\$") + "\\(", "m"));
  if (at < 0) throw new Error("not found in admin.js: " + name);
  let i = src.indexOf("{", at), depth = 0;
  for (; i < src.length; i++) { const c = src[i]; if (c === "{") depth++; else if (c === "}" && --depth === 0) break; }
  return src.slice(at, i + 1);
}
function liftConst(src, name) {
  const at = src.search(new RegExp("^const " + name + " = ", "m"));
  if (at < 0) throw new Error("not found in admin.js: " + name);
  const first = src.slice(at, src.indexOf("\n", at));
  const end = /\[\s*$/.test(first) ? src.indexOf("\n];", at) + 3 : src.indexOf(";\n", at) + 1;
  return src.slice(at, end);
}
function part5() {
  const admin = read("public/admin.js");
  const dom = new JSDOM("<!doctype html><body></body>", { runScripts: "outside-only", url: "https://admin.example.com/" });
  const w = dom.window;
  const glue = [
    boardSrc,
    liftFn(admin, "workCleared_"), liftFn(admin, "net30Status_"), liftFn(admin, "canCompleteOrder"), liftFn(admin, "podRule_"),
    liftConst(admin, "FULFILLMENT_STAGES"), liftConst(admin, "FULFILLMENT_LATE_"), liftConst(admin, "FULFILLMENT_FIELD"),
    // The rest of admin.js the moves read, as the signed-in role has it (globalThis.__perms: { fn: level }).
    "var adminOrgs = [{ orgId: 'club', name: 'Example Club' }]; var siteFeatures = { ownGarments: false };",
    "function ownGarmentsOn_(){ return !!siteFeatures.ownGarments; } function adminFeatureOn_(){ return true; }",
    "const RANK_ = { none: 0, read: 1, edit: 2, full: 3 };",
    "function adminCan_(fn, lvl){ return (RANK_[(window.__perms || {})[fn]] || 0) >= RANK_[lvl || 'read']; }",
    "function adminPermOk_(need){ if (!need) return true; const [fn, lvl] = String(need).split(':'); return adminCan_(fn, lvl); }",
    "function showToast(){} async function askConfirm_(){ return false; } async function adminApi_(){ throw new Error('no server here'); }",
    read("public/admin-board-moves.js"),
    "window.__lib = { boardColumnOf, ORDER_STEPS, STEP_LABELS };",
  ].join("\n");
  w.eval(glue);
  const M = w.__boardMoves, lib = w.__lib;
  ok("the moves load and give their step and targets", M && typeof M.stepOf === "function" && typeof M.targets === "function");

  // The browser's step (on the full order as getOrdersByIds gives it) is the server's for every order above.
  const toBrowser = (o) => {
    const b = Object.assign({}, o);
    const active = o.activeLines != null ? o.activeLines : o.activeItems;
    b.items = active != null && Number(active) === 0 ? [{ cancelDate: "2026-11-02" }] : [{}];
    b.ownWaiting = o.ownGarments ? o.ownGarments.waiting : 0;
    b.pickup = o.pickup != null ? !!o.pickup : L.isPickupOrder_(o);
    return b;
  };
  const differ = CASES.filter(([, o]) => M.stepOf(toBrowser(o)) !== L.orderStep(o)).map(c => c[0]);
  ok("the board's step worked out in the browser is the server's for every order above", differ.length === 0);

  // A view: All steps, plus a column of cancelled and voided orders.
  const def = JSON.parse(JSON.stringify(L.BOARD_DEFAULT_VIEWS.find(v => v.key === "all-steps").definition));
  def.columns.push({ key: "gone", label: "Cancelled", steps: ["cancelled", "voided"] });
  w.__board = { showing: () => true, columns: () => def.columns, columnOf: (r) => lib.boardColumnOf(def, r) || null,
    steps: () => lib.ORDER_STEPS.slice(), stepLabel: (s) => lib.STEP_LABELS[s] || s };
  const FULL = { "orders.payments": "full", "orders.payOnDelivery": "full", "orders.terms": "full", "orders.details": "full", "orders.stepsEarly": "full", "orders.stepsLate": "full" };
  const PRODUCTION = { "orders.details": "read", "orders.stepsEarly": "edit", "orders.stepsLate": "edit" };
  const at = (o, perms = FULL, extra = {}) => {
    w.__perms = perms;
    const fo = Object.assign({ orgId: "club", orderId: "X1", items: [{ id: 1 }] }, o);
    const step = M.stepOf(fo);
    const row = Object.assign({ orgId: "club", orderId: "X1", step, facts: {}, verification: fo.proofStatus || "", pickup: !!fo.pickup,
      ownWaiting: fo.ownWaiting || 0, designsMissing: 0 }, extra);
    return M.targets(row, fo);
  };
  const DONE = { needsDigitizing: false, needsDesignApproval: false };
  const B_PAID = { paid: true, needsBlanks: true, ...DONE };
  const B_READY = { ...B_PAID, blankOrderedAt: "2026-11-03T15:00:00Z", blankReceivedAt: "2026-11-04T15:00:00Z" };
  const B_MADE = { ...B_READY, manufacturedAt: "2026-11-05T15:00:00Z" };
  const B_PACKED = { ...B_MADE, qaPackedAt: "2026-11-06T15:00:00Z" };

  let t = at(B_READY);
  ok("why not: its own column — \"It's in this column\"", t.ready && t.ready.here === true && t.ready.why === "It's in this column");
  ok("why not: Ready to run into In production — \"Start it on the Run order\"", t["in-production"].ok === false && t["in-production"].why === "Start it on the Run order");
  ok("why not: an open order into a cancelled column — \"Cancel or void it from its ⋯ menu\"", t.gone.why === "Cancel or void it from its ⋯ menu");
  ok("a column one step on lights up (Ready to run → Made by Mark made)", t.made.ok === true && t.made.why === "");
  t = at(B_PAID);
  ok("why not: more than three steps on — \"That's more than 3 steps away: move it a column or two at a time\"",
    t.shipped.ok === false && t.shipped.why === "That's more than 3 steps away: move it a column or two at a time" && t.made.ok === true);
  ok("why not: a paid order back to Not paid — \"Void the payment in 💰 Payments\"", t["not-paid"].why === "Void the payment in 💰 Payments");
  t = at(B_MADE);
  ok("why not: Made back to Ready to run — \"Manufactured can't be taken back — the blanks were used.\"", t.ready.why === "Manufactured can't be taken back — the blanks were used.");
  ok("why not: further back with nothing to undo — \"It can't go back there from Made\"", t["blanks-to-order"].why === "It can't go back there from Made");
  t = at({ ...B_PACKED, shippedAt: "2026-11-07T15:00:00Z" });
  ok("why not: a shipped order back to Made, with no step to undo on the way — \"Manufactured can't be taken back — the blanks were used.\"",
    t.made.ok === false && t.made.why === "Manufactured can't be taken back — the blanks were used.");
  ok("why not: a shipped order back before Made — \"It can't go back there from Shipped\"", t.ready.why === "It can't go back there from Shipped");
  ok("…while back one step to Packed is offered (Dates…, for a role that may change them)", t.packed.ok === true);
  t = at(B_PACKED, FULL);
  ok("a role that may change dates can take a packed order back to Made (by Dates…)", t.made.ok === true);
  t = at(B_PACKED, PRODUCTION);
  ok("why not: someone else's step, for a role without dates — \"Only your own step can be taken back, within 15 minutes. Ask a manager to change it with Dates….\"",
    t.made.ok === false && t.made.why === "Only your own step can be taken back, within 15 minutes. Ask a manager to change it with Dates….");
  t = at({ needsBlanks: true, ...DONE }, PRODUCTION);
  ok("why not: a step the role can't make — \"Your role can't record payments\"", t["blanks-to-order"].ok === false && t["blanks-to-order"].why === "Your role can't record payments");
  t = at({ needsBlanks: true, ...DONE }, FULL);
  ok("…and the same column lights up for a role that records payments", t["blanks-to-order"].ok === true);
  t = at({ ...B_PAID, needsDigitizing: true }, FULL, { designsMissing: 1 });
  ok("why not: an order design not uploaded — \"1 order design hasn't been uploaded yet (Edit items → Files → Order design)\"",
    t["blanks-to-order"].why === "1 order design hasn't been uploaded yet (Edit items → Files → Order design)");
  t = at({ ...B_PAID, needsDigitizing: true }, FULL, { designsMissing: 2 });
  ok("why not: two not uploaded — \"2 order designs haven't been uploaded yet (Edit items → Files → Order design)\"", t["blanks-to-order"].why === "2 order designs haven't been uploaded yet (Edit items → Files → Order design)");
  t = at({ ...B_PACKED, paid: false, payOnDelivery: true, deliveredAt: "2026-11-08T15:00:00Z" });
  ok("why not: delivered with money owed to Completed — \"A balance is still due\"", t.completed.ok === false && t.completed.why === "A balance is still due");
  t = at({ ...B_PACKED, deliveredAt: "2026-11-08T15:00:00Z" });
  ok("…and a paid delivered order can be completed", t.completed.ok === true);
  t = at({ ...B_READY, needsBlanks: false, ownWaiting: 1 });
  ok("why not: nothing reaches past garments still out — \"The customer's garments haven't been checked in yet\"",
    t.made.ok === false && t.made.why === "The customer's garments haven't been checked in yet");
  w.eval("siteFeatures.ownGarments = true;");
  t = at({ ...B_READY, needsBlanks: false, ownWaiting: 1 });
  ok("why not: garments with no line to check in from here — \"Open the order to check in its garments\"", t.ready.ok === false && t.ready.why === "Open the order to check in its garments");
  t = at({ ...B_READY, needsBlanks: false, ownWaiting: 1, items: [{ id: 7, sheetRow: 2, customerOwned: true }] });
  ok("…and with the waiting line known it lights up", t.ready.ok === true);
  w.eval("siteFeatures.ownGarments = false;");
  t = at({ ...B_PACKED, deliveredAt: "2026-11-08T15:00:00Z", completedAt: "2026-11-09T15:00:00Z" });
  ok("why not: a completed order anywhere but back to Delivered — \"Reopen it first\"", t.made.why === "Reopen it first" && t.delivered.ok === true);
  t = at({ ...B_PAID, voidedAt: "2026-11-09T15:00:00Z" });
  ok("why not: a voided order — \"A cancelled or voided order stays where it is\"", t.made.why === "A cancelled or voided order stays where it is" && t["not-paid"].ok === false);
  t = at({ ...B_PAID, items: [{ id: 1, cancelDate: "2026-11-09" }] });
  ok("why not: a cancelled order — the same words", t.ready.why === "A cancelled or voided order stays where it is");
}

(async () => {
  part1();
  part3();
  part4();
  await part2db();
  await partOld();
  part5();
  finished = true;
})();
