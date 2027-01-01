-- One key per change for the other forms that add to stock or take from it (a supply's Receive and Adjust, Make for
-- stock), as migrations/0107 did for received blanks and transfers: pressing the button again after the answer was lost
-- can't record it twice. Write-offs of blanks and transfers use 0107's columns.
--   supply_movements.requestKey          "<action>:<the page's key>:<supply>:<how many>"
--   finished_goods_movements.requestKey  the same for a "Made for stock" entry, which its blanks, transfers and supplies follow
-- NULL for every existing row, and for requests without a key (older pages, scripts).
-- ADDITIVE ONLY: apply before deploying the code that uses it (`npm run deploy` does both).
ALTER TABLE supply_movements ADD COLUMN requestKey TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_supply_movements_request_key ON supply_movements(requestKey) WHERE requestKey IS NOT NULL;
ALTER TABLE finished_goods_movements ADD COLUMN requestKey TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_fgm_request_key ON finished_goods_movements(requestKey) WHERE requestKey IS NOT NULL;
