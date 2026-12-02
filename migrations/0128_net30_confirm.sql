-- Net 30 at checkout waits for confirmation (2026-12). Typing an email at the storefront proves nothing about who typed
-- it, so a storefront order that asks for Net 30 is no longer put on terms as it is placed. It is saved held instead:
--   orders  net30HeldAt        when the order asked for Net 30 at checkout and was held (NULL = not held). A held order
--                              is NOT on Net 30 (net30 stays 0): it waits like any unpaid order until it is confirmed —
--                              by the customer's emailed link or by staff (orders.terms) — and only then is put on terms.
--           net30ConfirmHash   SHA-256 (hex) of the one-time confirm link's secret ('' = no link sent, or used). The
--                              secret itself is never stored.
--           net30ConfirmSentAt when that link was emailed (it stops working NET30_CONFIRM_TTL_DAYS later).
-- ADDITIVE ONLY: columns and one index. Nothing is rewritten.
ALTER TABLE orders ADD COLUMN net30HeldAt TEXT;
ALTER TABLE orders ADD COLUMN net30ConfirmHash TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN net30ConfirmSentAt TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_net30_held ON orders(net30HeldAt) WHERE net30HeldAt IS NOT NULL;
