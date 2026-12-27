-- Only newly placed non-card hybrid sales have a desktop ledger.
-- Do not infer ownership from a historical payment preference or an unpaid card checkout.
CREATE TRIGGER IF NOT EXISTS exchange_collection AFTER INSERT ON orders
WHEN NEW.isTest=0 AND NEW.paymentMethod IN ('Venmo','Zelle','Check','Pay later')
  AND EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_links(kind,remote,local,revision) VALUES('collection',NEW.orderId,NEW.orderId,0);
END;

CREATE TRIGGER IF NOT EXISTS exchange_collection_status AFTER UPDATE OF paid,paidAt,paidForWork ON orders
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=NEW.orderId)
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('status',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;

DROP TRIGGER IF EXISTS exchange_lock_orders_update;
CREATE TRIGGER IF NOT EXISTS exchange_lock_orders_update BEFORE UPDATE ON orders
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId) AND (NEW.orderId IS NOT OLD.orderId OR NEW.orgId IS NOT OLD.orgId OR NEW.customerName IS NOT OLD.customerName OR NEW.contact IS NOT OLD.contact OR NEW.placedAt IS NOT OLD.placedAt OR NEW.paymentMethod IS NOT OLD.paymentMethod OR (NOT EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=OLD.orderId) AND (NEW.paid IS NOT OLD.paid OR NEW.paidAt IS NOT OLD.paidAt OR NEW.paidForWork IS NOT OLD.paidForWork OR NEW.refundedAt IS NOT OLD.refundedAt)) OR NEW.disputeStatus IS NOT OLD.disputeStatus OR NEW.subtotalCents IS NOT OLD.subtotalCents OR NEW.totalCents IS NOT OLD.totalCents OR NEW.shippingCostCents IS NOT OLD.shippingCostCents OR NEW.shippingDiscountCents IS NOT OLD.shippingDiscountCents OR NEW.shippingAddress IS NOT OLD.shippingAddress OR NEW.discountCents IS NOT OLD.discountCents OR NEW.discountTaxCents IS NOT OLD.discountTaxCents OR NEW.taxMode IS NOT OLD.taxMode OR NEW.taxExempt IS NOT OLD.taxExempt OR NEW.taxRateBps IS NOT OLD.taxRateBps OR NEW.rushFeeCents IS NOT OLD.rushFeeCents OR NEW.rushFeeTaxCents IS NOT OLD.rushFeeTaxCents OR NEW.voidedAt IS NOT OLD.voidedAt OR NEW.isTest IS NOT OLD.isTest)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;

DROP TRIGGER IF EXISTS exchange_lock_order_payments_insert;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_payments_insert BEFORE INSERT ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=NEW.orderId)
  AND NOT EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=NEW.orderId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;

DROP TRIGGER IF EXISTS exchange_lock_order_payments_update;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_payments_update BEFORE UPDATE ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId) AND (NEW.orderId IS NOT OLD.orderId OR (NOT EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=OLD.orderId) AND (NEW.amountCents IS NOT OLD.amountCents OR NEW.receivedAt IS NOT OLD.receivedAt OR NEW.externalRef IS NOT OLD.externalRef OR NEW.method IS NOT OLD.method OR NEW.feeCents IS NOT OLD.feeCents OR NEW.kind IS NOT OLD.kind OR NEW.voidedAt IS NOT OLD.voidedAt OR NEW.shippingCents IS NOT OLD.shippingCents)))
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;

DROP TRIGGER IF EXISTS exchange_lock_order_payments_delete;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_payments_delete BEFORE DELETE ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId)
  AND NOT EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=OLD.orderId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
