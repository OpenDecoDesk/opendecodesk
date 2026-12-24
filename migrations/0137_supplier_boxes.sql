-- What a supplier said about each box of an order placed with it, whether it said the whole order shipped, and what staff did
-- with each box on each order (2026-12). Which lines are shipped and which orders show a box follow from it (db.js settleBoxes_,
-- where the JSON is described). Orders from before have none: what is on file for their boxes counts as staff's word.
ALTER TABLE supplier_orders ADD COLUMN boxesJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(boxesJson));
-- A supplier order's shipments are looked up by its number each time.
CREATE INDEX IF NOT EXISTS idx_blank_shipments_po ON blank_shipments(supplierPoNumber) WHERE supplierPoNumber <> '';
