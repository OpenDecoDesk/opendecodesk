-- At most one board snapshot per installation. The first relevant write removes its token.
-- Further changes (including bulk edits) cost no token writes until a board is read again.
-- Presence is read live. Blanks and shop names already have list_cache_versions.
CREATE TABLE IF NOT EXISTS board_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS board_orders_ins AFTER INSERT ON orders
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_orders_upd AFTER UPDATE ON orders
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_orders_del AFTER DELETE ON orders
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_items_ins AFTER INSERT ON order_items
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_items_upd AFTER UPDATE ON order_items
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_items_del AFTER DELETE ON order_items
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_payments_ins AFTER INSERT ON order_payments
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_payments_upd AFTER UPDATE OF orderId, amountCents, kind, voidedAt ON order_payments
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_payments_del AFTER DELETE ON order_payments
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_products_ins AFTER INSERT ON products
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_products_upd AFTER UPDATE ON products
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_products_del AFTER DELETE ON products
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_item_designs_ins AFTER INSERT ON order_item_designs
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_item_designs_upd AFTER UPDATE ON order_item_designs
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_order_item_designs_del AFTER DELETE ON order_item_designs
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_design_verifications_ins AFTER INSERT ON design_verifications
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_design_verifications_upd AFTER UPDATE ON design_verifications
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_design_verifications_del AFTER DELETE ON design_verifications
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_shipping_labels_ins AFTER INSERT ON shipping_labels
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_shipping_labels_upd AFTER UPDATE ON shipping_labels
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_shipping_labels_del AFTER DELETE ON shipping_labels
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_estimates_ins AFTER INSERT ON estimates
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_estimates_upd AFTER UPDATE ON estimates
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_estimates_del AFTER DELETE ON estimates
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_blank_links_ins AFTER INSERT ON product_blank_links
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_blank_links_upd AFTER UPDATE ON product_blank_links
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_product_blank_links_del AFTER DELETE ON product_blank_links
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_blank_stand_ins_ins AFTER INSERT ON blank_stand_ins
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_blank_stand_ins_upd AFTER UPDATE ON blank_stand_ins
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_blank_stand_ins_del AFTER DELETE ON blank_stand_ins
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_global_settings_ins AFTER INSERT ON global_settings
WHEN NEW.key IN ('features','terms','enabledPayments','locale')
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_global_settings_upd AFTER UPDATE ON global_settings
WHEN OLD.key IN ('features','terms','enabledPayments','locale') OR NEW.key IN ('features','terms','enabledPayments','locale')
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS board_global_settings_del AFTER DELETE ON global_settings
WHEN OLD.key IN ('features','terms','enabledPayments','locale')
BEGIN DELETE FROM board_snapshot WHERE id = 1; END;
