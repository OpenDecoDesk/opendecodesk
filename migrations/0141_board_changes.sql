-- Migration 0140's triggers threw away every card after any order change. These note which order changed.
-- Code from before this migration finds no board_snapshot and reads every card, as it did before 0140.
DROP TRIGGER IF EXISTS board_orders_ins;
DROP TRIGGER IF EXISTS board_orders_upd;
DROP TRIGGER IF EXISTS board_orders_del;
DROP TRIGGER IF EXISTS board_order_items_ins;
DROP TRIGGER IF EXISTS board_order_items_upd;
DROP TRIGGER IF EXISTS board_order_items_del;
DROP TRIGGER IF EXISTS board_order_payments_ins;
DROP TRIGGER IF EXISTS board_order_payments_upd;
DROP TRIGGER IF EXISTS board_order_payments_del;
DROP TRIGGER IF EXISTS board_products_ins;
DROP TRIGGER IF EXISTS board_products_upd;
DROP TRIGGER IF EXISTS board_products_del;
DROP TRIGGER IF EXISTS board_order_item_designs_ins;
DROP TRIGGER IF EXISTS board_order_item_designs_upd;
DROP TRIGGER IF EXISTS board_order_item_designs_del;
DROP TRIGGER IF EXISTS board_design_verifications_ins;
DROP TRIGGER IF EXISTS board_design_verifications_upd;
DROP TRIGGER IF EXISTS board_design_verifications_del;
DROP TRIGGER IF EXISTS board_shipping_labels_ins;
DROP TRIGGER IF EXISTS board_shipping_labels_upd;
DROP TRIGGER IF EXISTS board_shipping_labels_del;
DROP TRIGGER IF EXISTS board_estimates_ins;
DROP TRIGGER IF EXISTS board_estimates_upd;
DROP TRIGGER IF EXISTS board_estimates_del;
DROP TRIGGER IF EXISTS board_product_blank_links_ins;
DROP TRIGGER IF EXISTS board_product_blank_links_upd;
DROP TRIGGER IF EXISTS board_product_blank_links_del;
DROP TRIGGER IF EXISTS board_blank_stand_ins_ins;
DROP TRIGGER IF EXISTS board_blank_stand_ins_upd;
DROP TRIGGER IF EXISTS board_blank_stand_ins_del;
DROP TRIGGER IF EXISTS board_global_settings_ins;
DROP TRIGGER IF EXISTS board_global_settings_upd;
DROP TRIGGER IF EXISTS board_global_settings_del;
DROP TABLE IF EXISTS board_snapshot;

-- The orders whose cards may have changed, so an open board reads those instead of every card.
-- board_state: one row while a board is in use. `token` stands for everything that can change any card (products
-- and their designs, blank links, stand-ins and four settings): a change to one of those deletes the row, and every board reads in full.
-- `gen` goes up when a board read finds changes. Triggers note each changed order once per gen, so an order written
-- many times between two reads costs one row, and nothing is noted until a board has asked. `floor` is the oldest gen
-- still kept; `mark` is the gen at the last clean-up, and `markAt` when that was (db.js dropOldBoardChanges_).
CREATE TABLE IF NOT EXISTS board_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  gen INTEGER NOT NULL,
  floor INTEGER NOT NULL,
  mark INTEGER NOT NULL,
  markAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS board_changes (
  gen INTEGER NOT NULL,
  orderId TEXT NOT NULL,
  PRIMARY KEY (gen, orderId)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS board_orders_ins AFTER INSERT ON orders
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_orders_upd AFTER UPDATE ON orders
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND OLD.orderId IS NOT NEW.orderId AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_orders_del AFTER DELETE ON orders
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_items_ins AFTER INSERT ON order_items
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_items_upd AFTER UPDATE ON order_items
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND OLD.orderId IS NOT NEW.orderId AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_items_del AFTER DELETE ON order_items
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_payments_ins AFTER INSERT ON order_payments
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_payments_upd AFTER UPDATE OF orderId, amountCents, kind, voidedAt ON order_payments
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND OLD.orderId IS NOT NEW.orderId AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_payments_del AFTER DELETE ON order_payments
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_design_verifications_ins AFTER INSERT ON design_verifications
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_design_verifications_upd AFTER UPDATE ON design_verifications
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND OLD.orderId IS NOT NEW.orderId AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_design_verifications_del AFTER DELETE ON design_verifications
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_shipping_labels_ins AFTER INSERT ON shipping_labels
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_shipping_labels_upd AFTER UPDATE ON shipping_labels
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND OLD.orderId IS NOT NEW.orderId AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_shipping_labels_del AFTER DELETE ON shipping_labels
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_item_designs_ins AFTER INSERT ON order_item_designs
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, i.orderId FROM board_state s JOIN order_items i ON i.id = NEW.itemId
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = i.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_item_designs_upd AFTER UPDATE ON order_item_designs
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, i.orderId FROM board_state s JOIN order_items i ON i.id = NEW.itemId
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = i.orderId);
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, i.orderId FROM board_state s JOIN order_items i ON i.id = OLD.itemId
  WHERE s.id = 1 AND OLD.itemId IS NOT NEW.itemId AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = i.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_order_item_designs_del AFTER DELETE ON order_item_designs
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, i.orderId FROM board_state s JOIN order_items i ON i.id = OLD.itemId
  WHERE s.id = 1 AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = i.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_estimates_ins AFTER INSERT ON estimates
WHEN NEW.orderId IS NOT NULL
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NEW.orderId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_estimates_upd AFTER UPDATE OF orderId ON estimates
WHEN OLD.orderId IS NOT NEW.orderId
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, NEW.orderId FROM board_state s
  WHERE s.id = 1 AND NEW.orderId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = NEW.orderId);
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND OLD.orderId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_estimates_del AFTER DELETE ON estimates
WHEN OLD.orderId IS NOT NULL
BEGIN
  INSERT INTO board_changes(gen, orderId) SELECT s.gen, OLD.orderId FROM board_state s
  WHERE s.id = 1 AND OLD.orderId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM board_changes c WHERE c.gen = s.gen AND c.orderId = OLD.orderId);
END;
CREATE TRIGGER IF NOT EXISTS board_products_ins AFTER INSERT ON products
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_products_upd AFTER UPDATE ON products
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_products_del AFTER DELETE ON products
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_designs_ins AFTER INSERT ON product_designs
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_designs_upd AFTER UPDATE ON product_designs
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_designs_del AFTER DELETE ON product_designs
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_blank_links_ins AFTER INSERT ON product_blank_links
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_blank_links_upd AFTER UPDATE ON product_blank_links
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_blank_links_del AFTER DELETE ON product_blank_links
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_blank_stand_ins_ins AFTER INSERT ON blank_stand_ins
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_blank_stand_ins_upd AFTER UPDATE ON blank_stand_ins
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_blank_stand_ins_del AFTER DELETE ON blank_stand_ins
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_global_settings_ins AFTER INSERT ON global_settings
WHEN NEW.key IN ('features','terms','enabledPayments','locale')
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_global_settings_upd AFTER UPDATE ON global_settings
WHEN OLD.key IN ('features','terms','enabledPayments','locale') OR NEW.key IN ('features','terms','enabledPayments','locale')
BEGIN DELETE FROM board_state WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_global_settings_del AFTER DELETE ON global_settings
WHEN OLD.key IN ('features','terms','enabledPayments','locale')
BEGIN DELETE FROM board_state WHERE id = 1; END;
