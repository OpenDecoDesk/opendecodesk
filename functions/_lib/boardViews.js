// The Orders board's built-in views (phase 12, migrations/0124_board_views.sql). A view is a list of columns, each a
// list of order steps (board.js orderStep) and, optionally, facts every order in it must have (`where.all`) or not
// have (`where.none`). Columns are checked in order and the first that matches an order wins. The migration seeds
// these same definitions (and their role assignments) into board_views / board_view_roles; listBoardViews falls back
// to them when the table isn't there yet, and resetBoardView puts a built-in back to them.
//
// The step order follows the owner's answers (2026-11-28): design (proof and approval) comes BEFORE blanks. "All
// steps" has ONE "Packed" column (the card shows a Ship or Pickup chip) that also holds Ready for pickup (phase 10)
// and digital orders; the Back office view keeps ship and pickup apart. Completed orders show for 14 days in a
// collapsed column; cancelled and voided orders are never a column here (the board's "Show cancelled" filter).
//
// Built-in role keys: admin, manager, staff (Back office), production (permissions.js DEFAULT_ROLES).
//
// No imports and only `export const` / `export function`: tests load this file as plain source.

const OPEN_WORK_STEPS_ = ["digitizing", "proofToSend", "proofOut", "proofChanges", "blanksToOrder", "blanksOrdered",
  "garmentsWaiting", "readyToRun", "inProduction", "made", "packedToShip", "packedForPickup", "readyForPickup", "shipped"];

const ALL_CARD_FIELDS_ = ["id", "customer", "shop", "due", "rush", "qty", "decorations", "payment", "blockers"];
const NO_FILTERS_ = () => ({ orgIds: [], decorations: [], rushOnly: false, dueWithinDays: null, payment: [] });

// key: the built-in's stable name (board_views.key). roles: which built-in roles have it, and whose default it is
// (one default per role). definition: what board_views.definition stores.
export const BOARD_DEFAULT_VIEWS = [
  { key: "all-steps", name: "All steps", sortOrder: 10,
    roles: [{ roleKey: "admin", isDefault: true }, { roleKey: "manager", isDefault: true }],
    definition: {
      description: "Every open order, one column per step.",
      lanes: "none", sortInColumn: "due", filters: NO_FILTERS_(),
      cardFields: ALL_CARD_FIELDS_.slice(),
      columns: [
        { key: "not-paid", label: "Not paid", steps: ["unpaid", "poNeeded", "poToCheck"] },
        { key: "design", label: "Design", steps: ["digitizing", "proofToSend", "proofOut", "proofChanges"] },
        { key: "blanks-to-order", label: "Blanks to order", steps: ["blanksToOrder"] },
        { key: "blanks-ordered", label: "Blanks ordered", steps: ["blanksOrdered", "garmentsWaiting"] },
        { key: "ready", label: "Ready to run", steps: ["readyToRun"], wip: 15 },
        { key: "in-production", label: "In production", steps: ["inProduction"], wip: 10 },
        { key: "made", label: "Made · to QA", steps: ["made"] },
        { key: "packed", label: "Packed", steps: ["packedToShip", "packedForPickup", "readyForPickup", "digitalOpen"] },
        { key: "shipped", label: "Shipped", steps: ["shipped"] },
        { key: "delivered", label: "Delivered · to close", steps: ["deliveredOpen"] },
        { key: "completed", label: "Completed (14 days)", steps: ["completed"], collapsed: true, closedDays: 14 },
      ] } },

  { key: "payments", name: "Payments to chase", sortOrder: 20,
    roles: [{ roleKey: "admin", isDefault: false }, { roleKey: "manager", isDefault: false }, { roleKey: "staff", isDefault: false }],
    definition: {
      description: "Orders waiting on money: unpaid, POs, pay on delivery and balances still due.",
      lanes: "none", sortInColumn: "placed", filters: NO_FILTERS_(),
      cardFields: ALL_CARD_FIELDS_.concat(["total", "aging"]),
      columns: [
        { key: "not-paid", label: "Not paid, no work", steps: ["unpaid"] },
        { key: "po-needed", label: "PO needed", steps: ["poNeeded"] },
        { key: "po-to-check", label: "PO to check", steps: ["poToCheck"] },
        { key: "pay-on-delivery", label: "Working, pay on delivery", steps: OPEN_WORK_STEPS_.slice(), where: { all: ["payOnDelivery"], none: [] } },
        { key: "balance-due", label: "Delivered, balance due", steps: ["deliveredOpen"], where: { all: ["balanceDue"], none: ["net30"] } },
        { key: "net30-owed", label: "Net 30 delivered, owed", steps: ["deliveredOpen", "completed"], where: { all: ["net30", "balanceDue"], none: [] }, closedDays: 30 },
      ] } },

  { key: "back-office", name: "Back office", sortOrder: 30,
    roles: [{ roleKey: "staff", isDefault: true }],
    definition: {
      description: "Payments, proofs, blanks and getting orders out the door.",
      lanes: "none", sortInColumn: "due", filters: NO_FILTERS_(),
      cardFields: ALL_CARD_FIELDS_.concat(["total"]),
      columns: [
        { key: "not-paid", label: "Not paid", steps: ["unpaid"] },
        { key: "po", label: "PO to check", steps: ["poToCheck", "poNeeded"] },
        { key: "proofs", label: "Proofs", steps: ["digitizing", "proofToSend", "proofOut", "proofChanges"] },
        { key: "order-blanks", label: "Paid · order blanks", steps: ["blanksToOrder"] },
        { key: "blanks-ordered", label: "Blanks ordered", steps: ["blanksOrdered"] },
        { key: "garments", label: "Garments to check in", steps: ["garmentsWaiting"] },
        { key: "in-the-shop", label: "In the shop", steps: ["readyToRun", "inProduction", "made"] },
        { key: "to-ship", label: "Ready to ship", steps: ["packedToShip", "digitalOpen"] },
        { key: "pickup", label: "Ready for pickup", steps: ["packedForPickup", "readyForPickup"] },
        { key: "to-close", label: "Shipped · to close", steps: ["shipped", "deliveredOpen"] },
        { key: "completed", label: "Completed (7 days)", steps: ["completed"], collapsed: true, closedDays: 7 },
      ] } },

  { key: "production", name: "Production", sortOrder: 40,
    roles: [{ roleKey: "production", isDefault: true }],
    definition: {
      description: "What's ready to run, running, made and packed, by due date.",
      lanes: "due", sortInColumn: "due", filters: NO_FILTERS_(),
      cardFields: ["id", "customer", "shop", "due", "rush", "qty", "decorations", "blockers", "aging"],
      columns: [
        { key: "ready", label: "Ready to run", steps: ["readyToRun"], wip: 15 },
        { key: "in-production", label: "In production", steps: ["inProduction"], wip: 10 },
        { key: "made", label: "Made", steps: ["made"] },
        { key: "packed", label: "QA'd and packed", steps: ["packedToShip", "packedForPickup", "readyForPickup"] },
      ] } },

  { key: "coming-up", name: "Coming up", sortOrder: 50,
    roles: [{ roleKey: "production", isDefault: false }],
    definition: {
      description: "A look ahead at orders not ready to run yet.",
      lanes: "none", sortInColumn: "due", filters: NO_FILTERS_(),
      cardFields: ["id", "customer", "shop", "due", "rush", "qty", "decorations", "blockers"],
      columns: [
        { key: "design", label: "Design", steps: ["digitizing", "proofToSend", "proofOut", "proofChanges"], collapsed: true },
        { key: "blanks-to-order", label: "Blanks to order", steps: ["blanksToOrder"], collapsed: true },
        { key: "blanks-ordered", label: "Blanks ordered", steps: ["blanksOrdered"], collapsed: true },
        { key: "garments", label: "Garments to check in", steps: ["garmentsWaiting"], collapsed: true },
      ] } },

  { key: "ship-pickup", name: "Ship & pick up", sortOrder: 60,
    roles: [{ roleKey: "production", isDefault: false }],
    definition: {
      description: "Packed orders on their way out: shipping, pickup and delivery.",
      lanes: "none", sortInColumn: "due", filters: NO_FILTERS_(),
      cardFields: ["id", "customer", "shop", "due", "rush", "qty", "blockers"],
      columns: [
        { key: "to-ship", label: "Ready to ship", steps: ["packedToShip"] },
        { key: "packed-pickup", label: "Packed for pickup", steps: ["packedForPickup"] },
        { key: "pickup", label: "Ready for pickup", steps: ["readyForPickup"] },
        { key: "shipped", label: "Shipped", steps: ["shipped"] },
        { key: "delivered", label: "Delivered", steps: ["deliveredOpen"] },
      ] } },
];

// A built-in's shipped definition (a fresh copy, safe to change), or null for an unknown key.
export function boardDefaultView(key) {
  const v = BOARD_DEFAULT_VIEWS.find(x => x.key === key);
  return v ? JSON.parse(JSON.stringify(v)) : null;
}

// The SQL that seeds the built-ins (migrations/0124 holds its output; a test checks the two match). INSERT OR IGNORE
// by key, so running it again changes nothing and an edited built-in keeps its edits.
export function boardViewsSeedSql() {
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
  const out = [];
  for (const v of BOARD_DEFAULT_VIEWS)
    out.push(`INSERT OR IGNORE INTO board_views (key, name, definition, builtIn, sortOrder, createdAt, updatedAt, updatedBy) VALUES\n  (${q(v.key)}, ${q(v.name)}, ${q(JSON.stringify(v.definition))}, 1, ${v.sortOrder}, ${now}, ${now}, '');`);
  for (const v of BOARD_DEFAULT_VIEWS)
    for (const r of v.roles)
      out.push(`INSERT OR IGNORE INTO board_view_roles (viewId, role, isDefault) SELECT id, ${q(r.roleKey)}, ${r.isDefault ? 1 : 0} FROM board_views WHERE key = ${q(v.key)};`);
  return out.join("\n") + "\n";
}
