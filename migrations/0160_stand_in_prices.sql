-- A general blank can keep its prices and weights up with the garments that stand in for it (blank_stand_ins, migrations/0135).
-- blanks.pricesFromStandIns: 1 = no size's price, MAP or weight is kept below a stand-in's for the same color and size
--   (functions/_lib/db.js raiseGeneralPrices_). 0 = its prices are only what is entered on it, as before.
-- The index finds a general blank's stand-ins (the table's own key starts with the stand-in).
-- ADDITIVE ONLY: nothing changes on any blank until the box is ticked.
ALTER TABLE blanks ADD COLUMN pricesFromStandIns INTEGER NOT NULL DEFAULT 0 CHECK (pricesFromStandIns IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_blank_stand_ins_general ON blank_stand_ins(generalBlankId);
