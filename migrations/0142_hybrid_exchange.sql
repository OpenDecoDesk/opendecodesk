-- Hybrid exchange. Standalone installations have no pairing row.
CREATE TABLE IF NOT EXISTS exchange_pair (
  id INTEGER PRIMARY KEY CHECK(id=1),
  side TEXT NOT NULL CHECK(side IN ('web','desktop')),
  workspace TEXT NOT NULL,
  privateMaterial TEXT NOT NULL,
  publicMaterial TEXT NOT NULL,
  peer TEXT,
  channel TEXT,
  remoteUrl TEXT NOT NULL DEFAULT '',
  minutes INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  lastSync TEXT,
  lease INTEGER NOT NULL DEFAULT 0,
  cursor INTEGER NOT NULL DEFAULT 0 CHECK(cursor >= 0),
  applying INTEGER NOT NULL DEFAULT 0 CHECK(applying IN (0,1))
);
-- A compact feed of current records, independent of transient board changes.
-- Revisions move forward even when the same order is updated twice.
CREATE TABLE IF NOT EXISTS exchange_feed (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  UNIQUE(kind,ref)
);
CREATE TABLE IF NOT EXISTS exchange_receipts (
  packageId TEXT PRIMARY KEY,
  throughSeq INTEGER NOT NULL UNIQUE,
  importedAt TEXT NOT NULL,
  actor TEXT NOT NULL,
  summary TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS exchange_links (
  kind TEXT NOT NULL,
  remote TEXT NOT NULL,
  local TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY(kind,remote),
  UNIQUE(kind,local)
);
CREATE TRIGGER IF NOT EXISTS exchange_orders_insert AFTER INSERT ON orders
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web') AND NEW.isTest=0
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('order',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_orders_update AFTER UPDATE ON orders
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web' AND applying=0) AND NEW.isTest=0
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('order',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_order_payments_insert AFTER INSERT ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('order',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_order_payments_update AFTER UPDATE ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('order',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_order_items_insert AFTER INSERT ON order_items
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('order',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_order_items_update AFTER UPDATE ON order_items
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('order',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_order_item_files_insert AFTER INSERT ON order_item_files
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('order',(SELECT orderId FROM order_items WHERE id=NEW.itemId))
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_order_item_files_update AFTER UPDATE ON order_item_files
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('order',(SELECT orderId FROM order_items WHERE id=NEW.itemId))
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_account_transfers_insert AFTER INSERT ON account_transfers
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web') AND NEW.externalRef<>''
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('payout',NEW.externalRef)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_account_transfers_update AFTER UPDATE ON account_transfers
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web') AND NEW.externalRef<>''
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('payout',NEW.externalRef)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_products_insert AFTER INSERT ON products
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('product',json_array(NEW.orgId,NEW.productId))
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_products_update AFTER UPDATE ON products
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('product',json_array(NEW.orgId,NEW.productId))
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_orgs_insert AFTER INSERT ON orgs
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('shop',NEW.orgId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
CREATE TRIGGER IF NOT EXISTS exchange_orgs_update AFTER UPDATE ON orgs
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('shop',NEW.orgId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;

-- Local operations can advance production, but never rewrite source facts.
-- Only the atomic import batch can raise applying. A failed batch rolls it back.
CREATE TRIGGER IF NOT EXISTS exchange_lock_orders_update BEFORE UPDATE ON orders
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId) AND (NEW.orderId IS NOT OLD.orderId OR NEW.orgId IS NOT OLD.orgId OR NEW.customerName IS NOT OLD.customerName OR NEW.contact IS NOT OLD.contact OR NEW.placedAt IS NOT OLD.placedAt OR NEW.paymentMethod IS NOT OLD.paymentMethod OR NEW.paid IS NOT OLD.paid OR NEW.paidAt IS NOT OLD.paidAt OR NEW.paidForWork IS NOT OLD.paidForWork OR NEW.refundedAt IS NOT OLD.refundedAt OR NEW.disputeStatus IS NOT OLD.disputeStatus OR NEW.subtotalCents IS NOT OLD.subtotalCents OR NEW.totalCents IS NOT OLD.totalCents OR NEW.shippingCostCents IS NOT OLD.shippingCostCents OR NEW.shippingDiscountCents IS NOT OLD.shippingDiscountCents OR NEW.shippingAddress IS NOT OLD.shippingAddress OR NEW.discountCents IS NOT OLD.discountCents OR NEW.discountTaxCents IS NOT OLD.discountTaxCents OR NEW.taxMode IS NOT OLD.taxMode OR NEW.taxExempt IS NOT OLD.taxExempt OR NEW.taxRateBps IS NOT OLD.taxRateBps OR NEW.rushFeeCents IS NOT OLD.rushFeeCents OR NEW.rushFeeTaxCents IS NOT OLD.rushFeeTaxCents OR NEW.voidedAt IS NOT OLD.voidedAt OR NEW.isTest IS NOT OLD.isTest)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_orders_delete BEFORE DELETE ON orders
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_items_update BEFORE UPDATE ON order_items
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId) AND (NEW.orderId IS NOT OLD.orderId OR NEW.orgId IS NOT OLD.orgId OR NEW.productId IS NOT OLD.productId OR NEW.name IS NOT OLD.name OR NEW.type IS NOT OLD.type OR NEW.size IS NOT OLD.size OR NEW.qty IS NOT OLD.qty OR NEW.unitPriceCents IS NOT OLD.unitPriceCents OR NEW.personalized IS NOT OLD.personalized OR NEW.persName IS NOT OLD.persName OR NEW.personalizationFeeCents IS NOT OLD.personalizationFeeCents OR NEW.lineTotalCents IS NOT OLD.lineTotalCents OR NEW.cancelDate IS NOT OLD.cancelDate OR NEW.refundDate IS NOT OLD.refundDate OR NEW.refundCents IS NOT OLD.refundCents OR NEW.taxRateBps IS NOT OLD.taxRateBps OR NEW.taxCents IS NOT OLD.taxCents OR NEW.taxable IS NOT OLD.taxable OR NEW.configJson IS NOT OLD.configJson OR NEW.surchargeCents IS NOT OLD.surchargeCents)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_items_delete BEFORE DELETE ON order_items
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_items_insert BEFORE INSERT ON order_items
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=NEW.orderId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_payments_update BEFORE UPDATE ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId) AND (NEW.orderId IS NOT OLD.orderId OR NEW.amountCents IS NOT OLD.amountCents OR NEW.receivedAt IS NOT OLD.receivedAt OR NEW.externalRef IS NOT OLD.externalRef OR NEW.method IS NOT OLD.method OR NEW.feeCents IS NOT OLD.feeCents OR NEW.kind IS NOT OLD.kind OR NEW.voidedAt IS NOT OLD.voidedAt OR NEW.shippingCents IS NOT OLD.shippingCents)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_payments_delete BEFORE DELETE ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=OLD.orderId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_order_payments_insert BEFORE INSERT ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=NEW.orderId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_account_transfers_update BEFORE UPDATE ON account_transfers
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='payout' AND local=OLD.externalRef) AND (NEW.externalRef IS NOT OLD.externalRef OR NEW.transferDate IS NOT OLD.transferDate OR NEW.amountCents IS NOT OLD.amountCents OR NEW.deletedAt IS NOT OLD.deletedAt OR NEW.fromAccountId IS NOT OLD.fromAccountId OR NEW.toAccountId IS NOT OLD.toAccountId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_account_transfers_delete BEFORE DELETE ON account_transfers
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='payout' AND local=OLD.externalRef)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_orgs_update BEFORE UPDATE ON orgs
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='shop' AND local=OLD.orgId) AND (NEW.orgId IS NOT OLD.orgId OR NEW.subdomain IS NOT OLD.subdomain OR NEW.name IS NOT OLD.name)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_orgs_delete BEFORE DELETE ON orgs
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='shop' AND local=OLD.orgId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_products_update BEFORE UPDATE ON products
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='shop' AND local=OLD.orgId) AND (NEW.orgId IS NOT OLD.orgId OR NEW.productId IS NOT OLD.productId OR NEW.type IS NOT OLD.type OR NEW.name IS NOT OLD.name OR NEW.pricingMode IS NOT OLD.pricingMode OR NEW.flatPriceCents IS NOT OLD.flatPriceCents OR NEW.sizePricingCents IS NOT OLD.sizePricingCents OR NEW.personalizationPriceCents IS NOT OLD.personalizationPriceCents OR NEW.taxable IS NOT OLD.taxable OR NEW.noBlankNeeded IS NOT OLD.noBlankNeeded OR NEW.noDesignNeeded IS NOT OLD.noDesignNeeded)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_products_delete BEFORE DELETE ON products
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='shop' AND local=OLD.orgId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_lock_products_insert BEFORE INSERT ON products
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='shop' AND local=NEW.orgId)
BEGIN
  SELECT RAISE(ABORT,'This record belongs to the online shop.');
END;

CREATE TABLE IF NOT EXISTS exchange_requests (
  requestId TEXT PRIMARY KEY,
  orderId TEXT NOT NULL,
  message TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  reviewedAt TEXT
);
CREATE TRIGGER IF NOT EXISTS exchange_status AFTER UPDATE OF manufacturedAt,readyForPickupAt,shippedAt,deliveredAt,completedAt,trackingNumber ON orders
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='order' AND local=NEW.orderId)
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('status',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
