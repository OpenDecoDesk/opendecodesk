-- Indexes for reads that walked a whole table (2026-12).
--   idx_estimates_order    the quote an order was made from (db.js, quote links on the order screens); most quotes
--                          have no order, so only those that do are in it.
--   idx_audit_log_org_created  the Audit log for one shop, newest first (db.js getAuditLog). It takes the place of
--                          idx_audit_log_orgId, which it starts with, so each entry still writes as many indexes.
--   idx_orders_net30_paid  the Unpaid POs report and Home's count of them (db.js getUnpaidPoReport), without reading
--                          the Net 30 orders already paid. It takes the place of idx_orders_net30 the same way.
-- Only indexes change.
CREATE INDEX IF NOT EXISTS idx_estimates_order ON estimates(orderId) WHERE orderId IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_log_org_created ON audit_log(orgId, createdAt);
DROP INDEX IF EXISTS idx_audit_log_orgId;
CREATE INDEX IF NOT EXISTS idx_orders_net30_paid ON orders(net30, paid) WHERE net30 = 1;
DROP INDEX IF EXISTS idx_orders_net30;
