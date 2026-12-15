-- Stand-in blanks: a real garment that can fill a general one ("Black dress shirt"), and the garment picked for an
-- order line.
-- blanks.standsInForId: the general blank this one stands in for (NULL = none). One level only: a general blank
--   never stands in for another.
-- order_items.blankPickId / blankPickColor / blankPickSize: the garment picked for the line (NULL = none: the line
--   uses its product's blank link). The pick wins over the link for stock, cost and history.
ALTER TABLE blanks ADD COLUMN standsInForId INTEGER;
ALTER TABLE order_items ADD COLUMN blankPickId INTEGER;
ALTER TABLE order_items ADD COLUMN blankPickColor TEXT NOT NULL DEFAULT '';
ALTER TABLE order_items ADD COLUMN blankPickSize TEXT NOT NULL DEFAULT '';
