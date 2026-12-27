-- Keep the checkout choice stable on both copies when payment ends a hold.
DROP TRIGGER IF EXISTS exchange_collection;
CREATE TRIGGER IF NOT EXISTS exchange_collection AFTER INSERT ON orders
WHEN NEW.isTest=0 AND NEW.paymentMethod IN ('Venmo','Zelle','Check','Pay later','Net 30')
  AND EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_links(kind,remote,local,revision) VALUES('collection',NEW.orderId,NEW.orderId,0);
END;
DROP TRIGGER IF EXISTS trg_orders_paid_ends_net30_hold;
CREATE TRIGGER IF NOT EXISTS trg_orders_paid_ends_net30_hold
AFTER UPDATE OF paid ON orders
WHEN NEW.paid = 1 AND NEW.net30HeldAt IS NOT NULL
BEGIN
  UPDATE orders SET net30HeldAt = NULL, net30ConfirmHash = '', net30ConfirmSentAt = NULL,
    paymentMethod = CASE WHEN paymentMethod = 'Net 30' AND NOT EXISTS (
      SELECT 1 FROM exchange_links WHERE kind='collection' AND local=NEW.orderId
    ) THEN '' ELSE paymentMethod END
  WHERE orderId = NEW.orderId;
END;

-- Return terms decisions even when the balance remains unpaid.
DROP TRIGGER IF EXISTS exchange_collection_status;
CREATE TRIGGER IF NOT EXISTS exchange_collection_status AFTER UPDATE OF paid,paidAt,paidForWork,
  net30HeldAt,net30,poNumber,poTypedAt,poAcceptedAt,termsDays,invoicedAt ON orders
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='desktop' AND applying=0)
  AND EXISTS(SELECT 1 FROM exchange_links WHERE kind='collection' AND local=NEW.orderId)
BEGIN
  INSERT INTO exchange_feed(kind,ref) VALUES('status',NEW.orderId)
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;
