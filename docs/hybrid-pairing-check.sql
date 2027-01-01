-- Read-only. Run on the web installation's D1 database before pairing.
-- Each row identifies a quick pairing restriction across all shops. Staged migration can transfer these records. No rows means these checks passed.
SELECT 'Gift card history' AS blocker, COUNT(*) AS records, 'Record #' || MIN(id) AS example
FROM gift_cards HAVING COUNT(*) > 0
UNION ALL
SELECT 'Ready-to-ship stock', COUNT(*), MIN(orgId || ' / ' || productId)
FROM ready_to_ship WHERE quantity > 0 HAVING COUNT(*) > 0
UNION ALL
SELECT 'Net 30', COUNT(*), MIN(orderId)
FROM orders WHERE isTest = 0 AND net30 = 1 HAVING COUNT(*) > 0
UNION ALL
SELECT 'Payment on delivery', COUNT(*), MIN(orderId)
FROM orders WHERE isTest = 0 AND payOnDelivery = 1 HAVING COUNT(*) > 0
UNION ALL
SELECT 'Gift card payment', COUNT(*), MIN(p.orderId)
FROM order_payments p JOIN orders o ON o.orderId = p.orderId
WHERE o.isTest = 0 AND p.giftCardId IS NOT NULL HAVING COUNT(*) > 0
UNION ALL
SELECT 'Pending design approval', COUNT(*), NULL
FROM design_verifications v JOIN orders o ON o.orderId = v.orderId
WHERE v.status = 'pending' AND o.isTest = 0 AND v.rowid = (
  SELECT newer.rowid FROM design_verifications newer WHERE newer.orderId = v.orderId
  ORDER BY newer.sentAt DESC, newer.rowid DESC LIMIT 1)
HAVING COUNT(*) > 0
UNION ALL
SELECT 'Open quote', COUNT(*), NULL FROM estimates
WHERE status IN ('draft','sent','changes','accepted') HAVING COUNT(*) > 0;
