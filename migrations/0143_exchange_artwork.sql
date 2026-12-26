-- The first file travels with its order. Each additional attachment has
-- its own earlier position, even when several lines belong to one order.
CREATE VIEW IF NOT EXISTS exchange_extra_files AS
SELECT f.id AS fileId, i.orderId AS orderId
FROM order_item_files f JOIN order_items i ON i.id=f.itemId
JOIN orders o ON o.orderId=i.orderId
WHERE o.isTest=0 AND EXISTS (
  SELECT 1 FROM order_items earlier JOIN order_item_files g ON g.itemId=earlier.id
  WHERE earlier.orderId=i.orderId AND g.id<f.id
);

DROP TRIGGER IF EXISTS exchange_order_item_files_insert;
CREATE TRIGGER exchange_order_item_files_insert AFTER INSERT ON order_item_files
WHEN EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
BEGIN
  INSERT INTO exchange_feed(kind,ref)
    SELECT 'artwork',CAST(fileId AS TEXT) FROM exchange_extra_files WHERE fileId=NEW.id;
  INSERT INTO exchange_feed(kind,ref) VALUES('order',(SELECT orderId FROM order_items WHERE id=NEW.itemId))
    ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
END;

-- An already paired website may have a blocked page. Move only affected
-- orders behind their files. Never rewrite an issued sequence number.
INSERT OR IGNORE INTO exchange_feed(kind,ref)
  SELECT 'artwork',CAST(fileId AS TEXT) FROM exchange_extra_files
  WHERE EXISTS(SELECT 1 FROM exchange_pair WHERE side='web');
INSERT INTO exchange_feed(kind,ref)
  SELECT DISTINCT 'order',orderId FROM exchange_extra_files
  WHERE EXISTS(SELECT 1 FROM exchange_pair WHERE side='web')
  ON CONFLICT(kind,ref) DO UPDATE SET seq=excluded.seq;
