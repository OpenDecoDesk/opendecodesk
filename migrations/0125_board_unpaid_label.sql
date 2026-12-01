-- The Orders board's payment column says "Unpaid", as the Orders list does (2026-11): the built-in views seeded by
-- 0124 named it "Not paid" ("Not paid, no work" on Payments to chase). A saved view's column still carrying that default
-- name is renamed; a name someone typed in is left as it is. The step's own label is code (functions/_lib/board.js).
-- REWRITES TEXT ONLY: the column's label inside board_views.definition; no table or column changes.
UPDATE board_views SET definition = replace(definition, '"key":"not-paid","label":"Not paid"', '"key":"not-paid","label":"Unpaid"')
  WHERE instr(definition, '"key":"not-paid","label":"Not paid"') > 0;
UPDATE board_views SET definition = replace(definition, '"key":"not-paid","label":"Not paid, no work"', '"key":"not-paid","label":"Unpaid, no work"')
  WHERE instr(definition, '"key":"not-paid","label":"Not paid, no work"') > 0;
