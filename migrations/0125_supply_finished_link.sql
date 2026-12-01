-- Supplies used by Made for stock (phase 13, 2026-12): making pieces for stock (db.js makeForStock) now takes their
-- supplies out by the usage rules while the Supplies feature is on, like making an order's pieces does.
--   supply_movements.finishedMovementId   the finished_goods_movements 'make' entry a consume movement was for (NULL for
--                                         every other movement). Voiding that entry (voidFinishedGoodsMovement) voids these
--                                         movements and gives their quantity back to the supply.
-- ADDITIVE ONLY: one nullable column and its index. Nothing is rewritten.
ALTER TABLE supply_movements ADD COLUMN finishedMovementId INTEGER;
CREATE INDEX IF NOT EXISTS idx_supply_movements_finished ON supply_movements(finishedMovementId) WHERE finishedMovementId IS NOT NULL;
