-- Keep the page order identical to keepOpenOrdersSql_. Completed orders need no entries.
CREATE INDEX IF NOT EXISTS idx_board_open_priority ON orders(
  COALESCE((paid=1 OR paidForWork=1 OR payOnDelivery=1 OR (net30=1 AND TRIM(poNumber)<>'' AND poAcceptedAt IS NOT NULL)),0) DESC,
  CASE WHEN COALESCE((paid=1 OR paidForWork=1 OR payOnDelivery=1 OR (net30=1 AND TRIM(poNumber)<>'' AND poAcceptedAt IS NOT NULL)),0) THEN placedAt END,
  placedAt DESC,orderId
) WHERE completedAt IS NULL AND voidedAt IS NULL AND isTest=0;
CREATE INDEX IF NOT EXISTS idx_discount_scope ON discount_codes(orgId,expiresOn,maxUses) WHERE active=1;
INSERT OR IGNORE INTO list_cache_versions(name,version) VALUES ('discountAvailability',1);
CREATE TRIGGER IF NOT EXISTS discount_availability_edit AFTER UPDATE ON discount_codes
BEGIN UPDATE list_cache_versions SET version=version+1 WHERE name='discountAvailability'; END;
CREATE TRIGGER IF NOT EXISTS discount_availability_release AFTER UPDATE ON discount_code_uses
BEGIN UPDATE list_cache_versions SET version=version+1 WHERE name='discountAvailability'; END;
CREATE TRIGGER IF NOT EXISTS discount_availability_delete AFTER DELETE ON discount_code_uses
BEGIN UPDATE list_cache_versions SET version=version+1 WHERE name='discountAvailability'; END;
