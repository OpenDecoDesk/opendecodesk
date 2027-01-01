-- Income on the cash method (docs/tax-packet.md) reads the orders with a line cancelled in the period. Only cancelled
-- lines are in this index, so a short period no longer reads every line ever sold.
CREATE INDEX IF NOT EXISTS idx_items_cancelled_day ON order_items(cancelDate) WHERE cancelDate IS NOT NULL;
