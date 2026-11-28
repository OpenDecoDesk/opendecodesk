// The Orders board (phase 12, migrations/0124): the words of its rules, and the checks on a view. A board is a view
// over each order's existing state — it stores nothing about an order. The server works out ONE step per order
// (db.js orderStep, next to homeOrderStage: it reuses workCleared, isPickupOrder_ and the design checks there, and
// db.js can't import this file) and a set of facts (db.js getBoardOrders). A view's columns are lists of steps,
// optionally narrowed by facts; columns are checked in order and the first that matches an order wins.
//
// The built-in views themselves are functions/_lib/boardViews.js (BOARD_DEFAULT_VIEWS). orders.js imports both files
// and passes what db.js needs (as capacity.js is used).
//
// No imports and only `export const` / `export function`: tests load this file as plain source.

// Every step an order can be at, in board order: design (proof and approval) comes BEFORE blanks (owner, 2026-11-28).
// The first three are closed orders: they load only when a view names them (completed), or with the board's
// "Show cancelled" filter (cancelled, voided), and only for the last few days (closedDays).
export const ORDER_STEPS = [
  "voided", "cancelled", "completed",
  "poNeeded", "poToCheck", "unpaid",
  "digitalOpen",
  "digitizing", "proofToSend", "proofOut", "proofChanges",
  "blanksToOrder", "blanksOrdered", "garmentsWaiting",
  "readyToRun", "inProduction", "made",
  "packedToShip", "packedForPickup", "readyForPickup",
  "shipped", "deliveredOpen",
];
export const CLOSED_STEPS = ["completed", "cancelled", "voided"];
export const STEP_LABELS = {
  voided: "Voided", cancelled: "Cancelled", completed: "Completed",
  poNeeded: "PO needed", poToCheck: "PO to check", unpaid: "Not paid",
  digitalOpen: "Digital, to close",
  digitizing: "Digitizing", proofToSend: "Proof to send", proofOut: "Proof out", proofChanges: "Changes requested",
  blanksToOrder: "Blanks to order", blanksOrdered: "Blanks ordered", garmentsWaiting: "Waiting on garments",
  readyToRun: "Ready to run", inProduction: "In production", made: "Made",
  packedToShip: "Packed to ship", packedForPickup: "Packed for pickup", readyForPickup: "Ready for pickup",
  shipped: "Shipped", deliveredOpen: "Delivered",
};
// The Home tile (db.js HOME_STAGES / homeOrderStage) each open step counts under; "" = shipped or delivered and only
// waiting to be closed (Home's "on the way" note). Closed steps aren't on Home (null). Design counts under "paid":
// it comes right after payment, before the blanks (owner, 2026-11-28). A test holds the two together:
// HOME_OF_STEP[orderStep(o)] === homeOrderStage(o) for every open order.
export const HOME_OF_STEP = {
  voided: null, cancelled: null, completed: null,
  poNeeded: "new", poToCheck: "new", unpaid: "new",
  digitalOpen: "ship",
  digitizing: "paid", proofToSend: "paid", proofOut: "paid", proofChanges: "paid",
  blanksToOrder: "paid", blanksOrdered: "blanks", garmentsWaiting: "blanks",
  readyToRun: "run", inProduction: "run", made: "qa",
  packedToShip: "ship", packedForPickup: "ship", readyForPickup: "ship",
  shipped: "", deliveredOpen: "",
};

// Facts: yes/no things the server works out per order (db.js getBoardOrders, the row's `facts`). A column's `where`
// names them: all of `all` must hold and none of `none`.
export const BOARD_FACTS = ["rush", "rushPayByPassed", "late", "dueSoon", "noDueDate", "balanceDue", "payOnDelivery", "net30",
  "labelCreated", "ownGarments", "designsMissing", "hasDigital", "imported", "fromQuote"];
export const BOARD_LANES = ["none", "shop", "due", "decoration", "rush", "payment", "customer"];
export const BOARD_CARD_FIELDS = ["id", "customer", "shop", "due", "rush", "qty", "decorations", "payment", "blockers", "aging", "total", "placed", "pills"];
export const BOARD_DEFAULT_CARD_FIELDS = ["id", "customer", "shop", "due", "rush", "qty", "decorations", "payment", "blockers"];
export const BOARD_SORTS = ["due", "placed", "aging", "customer"];
export const BOARD_PAYMENTS = ["paid", "onDelivery", "net30", "unpaid"];
// Days of closed orders a column shows (completed; cancelled and voided with "Show cancelled"): the default, and its range.
export const BOARD_CLOSED_DAYS = 14;
export const BOARD_LIMITS = { columns: 12, label: 40, name: 40, description: 200, wip: 999, agingDays: 60, closedDaysMin: 1, closedDaysMax: 90,
  json: 16384, orgIds: 200, decorations: 20, dueWithinDays: 365 };
// Open orders one board read gives at most (db.js getBoardOrders); `more: true` says some were left out.
export const BOARD_ORDERS_MAX = 1500;
// orders.js undoFulfillmentStage: a person may take back their OWN step within this many minutes — never Manufactured
// (its blanks and transfers were used up), never Blank shipped (no date to clear). Completed is Reopen.
export const BOARD_UNDO_MINUTES = 15;
export const UNDOABLE_STAGES = ["blankOrdered", "blankReceived", "digitizingComplete", "designApproved", "qaPacked", "readyForPickup", "shipped", "delivered"];

const COL_KEY_RE_ = /^[a-z0-9-]{1,30}$/;
const isObj_ = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const intIn_ = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

// A view as sent by the editor → a clean copy (only known keys, in a fixed shape) or { error } saying what's wrong, in
// plain words. `name` is the view's name; `def` its definition. Returns { name, definition }.
export function cleanBoardView(name, def) {
  const L = BOARD_LIMITS;
  const nm = String(name == null ? "" : name).trim();
  if (!nm) return { error: "Give the view a name." };
  if (nm.length > L.name) return { error: `The view's name can be at most ${L.name} characters.` };
  if (!isObj_(def)) return { error: "The view's columns are missing." };
  const cols = Array.isArray(def.columns) ? def.columns : null;
  if (!cols || !cols.length) return { error: "A view needs at least one column." };
  if (cols.length > L.columns) return { error: `A view can have at most ${L.columns} columns.` };
  const keys = new Set(), columns = [];
  for (const [i, c] of cols.entries()) {
    const n = i + 1;
    if (!isObj_(c)) return { error: `Column ${n} isn't in a form that can be saved.` };
    const key = String(c.key == null ? "" : c.key);
    if (!COL_KEY_RE_.test(key)) return { error: `Column ${n}'s key must be 1 to 30 lower-case letters, digits or dashes.` };
    if (keys.has(key)) return { error: `Two columns have the key "${key}".` };
    keys.add(key);
    const label = String(c.label == null ? "" : c.label).trim();
    if (!label) return { error: `Column ${n} needs a name.` };
    if (label.length > L.label) return { error: `Column "${label.slice(0, 20)}…" can have a name of at most ${L.label} characters.` };
    const steps = Array.isArray(c.steps) ? [...new Set(c.steps.map(String))] : [];
    if (!steps.length) return { error: `Column "${label}" needs at least one step.` };
    const badStep = steps.find(s => !ORDER_STEPS.includes(s));
    if (badStep) return { error: `Column "${label}" names a step that doesn't exist (${badStep.slice(0, 30)}).` };
    const col = { key, label, steps: ORDER_STEPS.filter(s => steps.includes(s)) };
    if (c.where != null) {
      if (!isObj_(c.where)) return { error: `Column "${label}"'s facts aren't in a form that can be saved.` };
      const where = {};
      for (const part of ["all", "none"]) {
        const list = c.where[part] == null ? [] : c.where[part];
        if (!Array.isArray(list)) return { error: `Column "${label}"'s facts aren't in a form that can be saved.` };
        const bad = list.find(f => !BOARD_FACTS.includes(String(f)));
        if (bad != null) return { error: `Column "${label}" names a fact that doesn't exist (${String(bad).slice(0, 30)}).` };
        where[part] = BOARD_FACTS.filter(f => list.map(String).includes(f));
      }
      if (where.all.some(f => where.none.includes(f))) return { error: `Column "${label}" asks for a fact to be both there and not there.` };
      if (where.all.length || where.none.length) col.where = where;
    }
    if (c.wip != null && c.wip !== "") {
      const w = Number(c.wip);
      if (!intIn_(w, 1, L.wip)) return { error: `Column "${label}"'s limit must be a whole number from 1 to ${L.wip}.` };
      col.wip = w;
    }
    if (c.agingDays != null && c.agingDays !== "") {
      const a = Number(c.agingDays);
      if (!intIn_(a, 1, L.agingDays)) return { error: `Column "${label}"'s days before a card turns amber must be from 1 to ${L.agingDays}.` };
      col.agingDays = a;
    }
    if (c.collapsed === true) col.collapsed = true;
    if (c.closedDays != null && c.closedDays !== "" && col.steps.some(s => CLOSED_STEPS.includes(s))) {
      const d = Number(c.closedDays);
      if (!intIn_(d, L.closedDaysMin, L.closedDaysMax)) return { error: `Column "${label}" can show closed orders for 1 to ${L.closedDaysMax} days.` };
      col.closedDays = d;
    }
    columns.push(col);
  }
  const out = { columns };
  const desc = String(def.description == null ? "" : def.description).trim();
  if (desc.length > L.description) return { error: `The view's description can be at most ${L.description} characters.` };
  if (desc) out.description = desc;
  const lanes = def.lanes == null || def.lanes === "" ? "none" : String(def.lanes);
  if (!BOARD_LANES.includes(lanes)) return { error: "Pick rows (lanes) from the list." };
  out.lanes = lanes;
  const sort = def.sortInColumn == null || def.sortInColumn === "" ? "due" : String(def.sortInColumn);
  if (!BOARD_SORTS.includes(sort)) return { error: "Pick how cards are sorted from the list." };
  out.sortInColumn = sort;
  if (def.cardFields != null && !Array.isArray(def.cardFields)) return { error: "The card's fields aren't in a form that can be saved." };
  const fields = Array.isArray(def.cardFields) ? def.cardFields.map(String) : BOARD_DEFAULT_CARD_FIELDS;
  const badField = fields.find(f => !BOARD_CARD_FIELDS.includes(f));
  if (badField) return { error: `The card names a field that doesn't exist (${badField.slice(0, 30)}).` };
  out.cardFields = BOARD_CARD_FIELDS.filter(f => fields.includes(f));
  const f = def.filters == null ? {} : def.filters;
  if (!isObj_(f)) return { error: "The view's filters aren't in a form that can be saved." };
  const strList = (v, max, re) => Array.isArray(v) && v.length <= max && v.every(x => typeof x === "string" && re.test(x)) ? [...new Set(v)] : null;
  const orgIds = f.orgIds == null ? [] : strList(f.orgIds, L.orgIds, /^[A-Za-z0-9_-]{1,64}$/);
  if (!orgIds) return { error: "The view's shops filter isn't in a form that can be saved." };
  const decorations = f.decorations == null ? [] : strList(f.decorations, L.decorations, /^[a-z0-9-]{1,30}$/);
  if (!decorations) return { error: "The view's decoration filter isn't in a form that can be saved." };
  const payment = f.payment == null ? [] : strList(f.payment, BOARD_PAYMENTS.length, /^\w{1,20}$/);
  if (!payment || payment.some(p => !BOARD_PAYMENTS.includes(p))) return { error: "The view's payment filter isn't in a form that can be saved." };
  let due = f.dueWithinDays == null || f.dueWithinDays === "" ? null : Number(f.dueWithinDays);
  if (due != null && !intIn_(due, 0, L.dueWithinDays)) return { error: `"Due within" must be from 0 to ${L.dueWithinDays} days.` };
  out.filters = { orgIds, decorations, rushOnly: f.rushOnly === true, dueWithinDays: due, payment: BOARD_PAYMENTS.filter(p => payment.includes(p)) };
  if (def.catchAll != null && def.catchAll !== false) {
    const lbl = String(isObj_(def.catchAll) && def.catchAll.label != null ? def.catchAll.label : "Other").trim();
    if (!lbl || lbl.length > L.label) return { error: `The "other orders" column needs a name of 1 to ${L.label} characters.` };
    out.catchAll = { label: lbl };
  }
  if (JSON.stringify(out).length > L.json) return { error: "That view is too big to save." };
  return { name: nm, definition: out };
}

// The column an order's card falls in on a view: the first column whose steps include the card's step and whose facts
// hold. "" = none (the board's footer counts it). `card` is a getBoardOrders row: { step, facts: { name: true|false } }.
export function boardColumnOf(def, card) {
  if (!def || !Array.isArray(def.columns) || !card) return "";
  const facts = isObj_(card.facts) ? card.facts : {};
  for (const c of def.columns) {
    if (!c || !Array.isArray(c.steps) || !c.steps.includes(card.step)) continue;
    const w = c.where || {};
    if ((w.all || []).every(f => !!facts[f]) && !(w.none || []).some(f => !!facts[f])) return c.key;
  }
  return "";
}

// Which closed orders a view needs, and for how many days: { completed, cancelled } in days (0 = none). Completed
// orders load when a column names "completed"; cancelled and voided only when asked for (the "Show cancelled"
// filter), for the longest window any closed column names (default BOARD_CLOSED_DAYS).
export function boardClosedWindow(def, { showCancelled = false } = {}) {
  let completed = 0, cancelled = 0;
  for (const c of (def && Array.isArray(def.columns) ? def.columns : [])) {
    const days = intIn_(c.closedDays, BOARD_LIMITS.closedDaysMin, BOARD_LIMITS.closedDaysMax) ? c.closedDays : BOARD_CLOSED_DAYS;
    if ((c.steps || []).includes("completed")) completed = Math.max(completed, days);
    if ((c.steps || []).some(s => s === "cancelled" || s === "voided")) cancelled = Math.max(cancelled, days);
  }
  if (showCancelled && !cancelled) cancelled = completed || BOARD_CLOSED_DAYS;
  if (!showCancelled) cancelled = 0;
  return { completed, cancelled };
}
