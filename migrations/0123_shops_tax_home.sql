-- Shops, tax and the home office (phase 10, 2026-11).
--   orders              readyForPickupAt: the "Ready for pickup" stage of an order the customer collects (after
--                       QA/packed, before delivered/picked up); readyEmailAt: when the pickup email was last sent.
--   orgs                accessCodeHash: a shop that needs a code to see it (NULL = open to everyone; only a keyed hash
--                       of the code is kept, never the code); accessCodeSetAt changes whenever the code does and is
--                       part of the unlock cookie, so changing the code signs every visitor out; accessMessage is shown
--                       on the locked page ("Ask your coach for the code").
--   products            minQty: the fewest pieces of this product an online order may have, any sizes and colours
--                       together (NULL = no minimum). Staff sales are warned, not refused.
--   expense_categories  sharedHome: costs of the home the business shares (mortgage, rent, utilities, insurance…) when
--                       it is used less than 100% for the business. They are left out of the Shop rate's running costs
--                       and only their business share counts, in its home office line. One built-in category
--                       "Shared home costs" ('none' deduction type: the tax math is unchanged).
-- Settings (no schema): salesTax.states [{state, rateBps}]; emailSettings {readyForPickup, shipped}; shopRate gains
-- equipment, people and home.
-- ADDITIVE ONLY: columns with defaults (or NULL) and one category row. Nothing is rewritten.
ALTER TABLE orders ADD COLUMN readyForPickupAt TEXT;
ALTER TABLE orders ADD COLUMN readyEmailAt TEXT;
ALTER TABLE orgs ADD COLUMN accessCodeHash TEXT;
ALTER TABLE orgs ADD COLUMN accessCodeSetAt TEXT;
ALTER TABLE orgs ADD COLUMN accessMessage TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN minQty INTEGER CHECK (minQty IS NULL OR minQty BETWEEN 2 AND 1000);
ALTER TABLE expense_categories ADD COLUMN sharedHome INTEGER NOT NULL DEFAULT 0 CHECK (sharedHome IN (0, 1));
INSERT INTO expense_categories (name, deductionType, scheduleCLine, deductiblePct, createdAt, updatedAt, sharedHome)
  SELECT CASE WHEN EXISTS (SELECT 1 FROM expense_categories WHERE name = 'Shared home costs' COLLATE NOCASE)
              THEN 'Shared home costs (built in)' ELSE 'Shared home costs' END,
         'none', '', 100, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1
  WHERE NOT EXISTS (SELECT 1 FROM expense_categories WHERE sharedHome = 1);
