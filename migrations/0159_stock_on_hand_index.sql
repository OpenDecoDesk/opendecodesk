-- The blank sizes that aren't at 0, without reading every size on file: the Count stock window opens on the sizes that were
-- in stock at some point in a year (db.js getBlankStockCount), and a vendor's catalog has far more sizes than are stocked.
-- Small: it holds only those sizes, and is written only when a size starts or stops being at 0.
-- The second one is the same for sizes with a reorder point: what is below it is looked up each time the Blanks screen opens.
-- ADDITIVE ONLY: both screens work without them, by reading every size.
CREATE INDEX IF NOT EXISTS idx_blank_sizes_in_stock ON blank_sizes(blankId, color, size) WHERE quantity <> 0;
CREATE INDEX IF NOT EXISTS idx_blank_sizes_reorder ON blank_sizes(blankId, color, size) WHERE reorderPoint IS NOT NULL;
