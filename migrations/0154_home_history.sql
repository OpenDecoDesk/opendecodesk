-- Home only retains aggregate totals from months before the current one.
-- One marker covers the business-month boundary, in UTC. A change that can
-- affect that history removes it. A reader takes its token BEFORE computing,
-- so even a concurrent edit cannot resurrect old history. The ordinary hourly
-- response cache and explicit Refresh keep their existing behaviour.
CREATE TABLE IF NOT EXISTS home_history_marker (
  id INTEGER PRIMARY KEY CHECK (id = 1), cutoff TEXT NOT NULL, token TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS home_history_orders_insert
BEFORE INSERT ON orders
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    (NEW.placedAt < cutoff OR COALESCE(NEW.shippedAt,NEW.deliveredAt,NEW.completedAt) < cutoff)
    OR EXISTS (SELECT 1 FROM order_payments p WHERE p.orderId=NEW.orderId AND p.receivedAt < cutoff)
    OR (NEW.externalOrderId IS NOT NULL AND EXISTS (SELECT 1 FROM orders o
      WHERE o.orgId=NEW.orgId AND o.source=NEW.source AND o.externalOrderId=NEW.externalOrderId AND o.externalOrderId IS NOT NULL))
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff)));
END;
CREATE TRIGGER IF NOT EXISTS home_history_orders_update
AFTER UPDATE ON orders
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    (OLD.placedAt < cutoff OR COALESCE(OLD.shippedAt,OLD.deliveredAt,OLD.completedAt) < cutoff)
    OR EXISTS (SELECT 1 FROM order_payments p WHERE p.orderId=OLD.orderId AND p.receivedAt < cutoff)
    OR (NEW.placedAt < cutoff OR COALESCE(NEW.shippedAt,NEW.deliveredAt,NEW.completedAt) < cutoff)
    OR EXISTS (SELECT 1 FROM order_payments p WHERE p.orderId=NEW.orderId AND p.receivedAt < cutoff));
END;
CREATE TRIGGER IF NOT EXISTS home_history_orders_delete
AFTER DELETE ON orders
BEGIN
  DELETE FROM home_history_marker WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS home_history_order_items_insert
BEFORE INSERT ON order_items
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR EXISTS (SELECT 1 FROM order_payments p WHERE p.orderId=NEW.orderId AND p.receivedAt < cutoff)
    OR EXISTS (SELECT 1 FROM order_items r WHERE r.id=NEW.id));
END;
CREATE TRIGGER IF NOT EXISTS home_history_order_items_update
AFTER UPDATE ON order_items
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    EXISTS (SELECT 1 FROM orders o WHERE o.orderId=OLD.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR EXISTS (SELECT 1 FROM order_payments p WHERE p.orderId=OLD.orderId AND p.receivedAt < cutoff)
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR EXISTS (SELECT 1 FROM order_payments p WHERE p.orderId=NEW.orderId AND p.receivedAt < cutoff));
END;
CREATE TRIGGER IF NOT EXISTS home_history_order_items_delete
AFTER DELETE ON order_items
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    EXISTS (SELECT 1 FROM orders o WHERE o.orderId=OLD.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR EXISTS (SELECT 1 FROM order_payments p WHERE p.orderId=OLD.orderId AND p.receivedAt < cutoff));
END;
CREATE TRIGGER IF NOT EXISTS home_history_order_payments_insert
BEFORE INSERT ON order_payments
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    NEW.receivedAt < cutoff
    OR (NEW.requestKey IS NOT NULL AND EXISTS (SELECT 1 FROM order_payments r WHERE r.requestKey=NEW.requestKey AND r.requestKey IS NOT NULL))
    OR (NEW.externalRef <> '' AND EXISTS (SELECT 1 FROM order_payments r WHERE r.externalRef=NEW.externalRef AND r.externalRef <> ''))
    OR EXISTS (SELECT 1 FROM order_payments r WHERE r.id=NEW.id));
END;
CREATE TRIGGER IF NOT EXISTS home_history_order_payments_update
AFTER UPDATE ON order_payments
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    OLD.receivedAt < cutoff
    OR NEW.receivedAt < cutoff);
END;
CREATE TRIGGER IF NOT EXISTS home_history_order_payments_delete
AFTER DELETE ON order_payments
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    OLD.receivedAt < cutoff);
END;
CREATE TRIGGER IF NOT EXISTS home_history_inventory_movements_insert
BEFORE INSERT ON inventory_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    NEW.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR (NEW.requestKey IS NOT NULL AND EXISTS (SELECT 1 FROM inventory_movements r WHERE r.requestKey=NEW.requestKey AND r.requestKey IS NOT NULL))
    OR EXISTS (SELECT 1 FROM inventory_movements r WHERE r.id=NEW.id));
END;
CREATE TRIGGER IF NOT EXISTS home_history_inventory_movements_update
AFTER UPDATE ON inventory_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    OLD.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=OLD.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR NEW.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff)));
END;
CREATE TRIGGER IF NOT EXISTS home_history_inventory_movements_delete
AFTER DELETE ON inventory_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    OLD.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=OLD.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff)));
END;
CREATE TRIGGER IF NOT EXISTS home_history_finished_goods_movements_insert
BEFORE INSERT ON finished_goods_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    NEW.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR EXISTS (SELECT 1 FROM finished_goods_movements r WHERE r.id=NEW.id));
END;
CREATE TRIGGER IF NOT EXISTS home_history_finished_goods_movements_update
AFTER UPDATE ON finished_goods_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    OLD.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=OLD.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR NEW.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff)));
END;
CREATE TRIGGER IF NOT EXISTS home_history_finished_goods_movements_delete
AFTER DELETE ON finished_goods_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    OLD.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=OLD.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff)));
END;
CREATE TRIGGER IF NOT EXISTS home_history_transfer_movements_insert
BEFORE INSERT ON transfer_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    NEW.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR (NEW.requestKey IS NOT NULL AND EXISTS (SELECT 1 FROM transfer_movements r WHERE r.requestKey=NEW.requestKey AND r.requestKey IS NOT NULL))
    OR EXISTS (SELECT 1 FROM transfer_movements r WHERE r.id=NEW.id));
END;
CREATE TRIGGER IF NOT EXISTS home_history_transfer_movements_update
AFTER UPDATE ON transfer_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    OLD.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=OLD.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff))
    OR NEW.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=NEW.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff)));
END;
CREATE TRIGGER IF NOT EXISTS home_history_transfer_movements_delete
AFTER DELETE ON transfer_movements
BEGIN
  DELETE FROM home_history_marker WHERE id=1 AND (
    OLD.occurredAt < cutoff
    OR EXISTS (SELECT 1 FROM orders o WHERE o.orderId=OLD.orderId AND (o.placedAt < cutoff OR COALESCE(o.shippedAt,o.deliveredAt,o.completedAt) < cutoff)));
END;

-- A made line missing its cost only counts if its product needs a blank.
CREATE TRIGGER IF NOT EXISTS home_history_products_insert
AFTER INSERT ON products
BEGIN
  DELETE FROM home_history_marker WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS home_history_products_update
AFTER UPDATE OF noBlankNeeded,orgId,productId ON products
WHEN OLD.orgId IS NOT NEW.orgId OR OLD.productId IS NOT NEW.productId OR OLD.noBlankNeeded IS NOT NEW.noBlankNeeded
BEGIN
  DELETE FROM home_history_marker WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS home_history_products_delete
AFTER DELETE ON products
BEGIN
  DELETE FROM home_history_marker WHERE id=1;
END;
