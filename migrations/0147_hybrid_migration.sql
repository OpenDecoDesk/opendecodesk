-- Hold the source still while the desktop checks and imports the cutover.
-- There is no live web pairing until an authenticated final receipt arrives.
CREATE TABLE IF NOT EXISTS exchange_stage (
  id INTEGER PRIMARY KEY CHECK(id=1),
  material TEXT NOT NULL,
  startedAt TEXT NOT NULL,
  exported INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS exchange_availability (
  orgId TEXT NOT NULL,
  productId TEXT NOT NULL,
  size TEXT NOT NULL,
  variant TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity>=0),
  PRIMARY KEY(orgId,productId,size,variant)
);
CREATE TRIGGER IF NOT EXISTS exchange_pause_orders_insert BEFORE INSERT ON orders
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_orders_update BEFORE UPDATE ON orders
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_orders_delete BEFORE DELETE ON orders
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_items_insert BEFORE INSERT ON order_items
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_items_update BEFORE UPDATE ON order_items
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_items_delete BEFORE DELETE ON order_items
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_item_files_insert BEFORE INSERT ON order_item_files
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_item_files_update BEFORE UPDATE ON order_item_files
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_item_files_delete BEFORE DELETE ON order_item_files
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_payments_insert BEFORE INSERT ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_payments_update BEFORE UPDATE ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_order_payments_delete BEFORE DELETE ON order_payments
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_account_transfers_insert BEFORE INSERT ON account_transfers
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_account_transfers_update BEFORE UPDATE ON account_transfers
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_account_transfers_delete BEFORE DELETE ON account_transfers
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_accounts_insert BEFORE INSERT ON accounts
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_accounts_update BEFORE UPDATE ON accounts
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_accounts_delete BEFORE DELETE ON accounts
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_customers_insert BEFORE INSERT ON customers
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_customers_update BEFORE UPDATE ON customers
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_customers_delete BEFORE DELETE ON customers
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_estimates_insert BEFORE INSERT ON estimates
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_estimates_update BEFORE UPDATE ON estimates
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_estimates_delete BEFORE DELETE ON estimates
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_estimate_items_insert BEFORE INSERT ON estimate_items
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_estimate_items_update BEFORE UPDATE ON estimate_items
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_estimate_items_delete BEFORE DELETE ON estimate_items
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_design_verifications_insert BEFORE INSERT ON design_verifications
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_design_verifications_update BEFORE UPDATE ON design_verifications
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_design_verifications_delete BEFORE DELETE ON design_verifications
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_ready_to_ship_insert BEFORE INSERT ON ready_to_ship
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_ready_to_ship_update BEFORE UPDATE ON ready_to_ship
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_ready_to_ship_delete BEFORE DELETE ON ready_to_ship
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_gift_cards_insert BEFORE INSERT ON gift_cards
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_gift_cards_update BEFORE UPDATE ON gift_cards
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_gift_cards_delete BEFORE DELETE ON gift_cards
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_gift_card_ledger_insert BEFORE INSERT ON gift_card_ledger
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_gift_card_ledger_update BEFORE UPDATE ON gift_card_ledger
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_gift_card_ledger_delete BEFORE DELETE ON gift_card_ledger
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_orgs_insert BEFORE INSERT ON orgs
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_orgs_update BEFORE UPDATE ON orgs
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_orgs_delete BEFORE DELETE ON orgs
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_products_insert BEFORE INSERT ON products
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_products_update BEFORE UPDATE ON products
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_products_delete BEFORE DELETE ON products
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_checkout_sessions_insert BEFORE INSERT ON checkout_sessions
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_checkout_sessions_update BEFORE UPDATE ON checkout_sessions
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
CREATE TRIGGER IF NOT EXISTS exchange_pause_checkout_sessions_delete BEFORE DELETE ON checkout_sessions
WHEN EXISTS(SELECT 1 FROM exchange_stage WHERE id=1)
BEGIN
  SELECT RAISE(ABORT,'Hybrid migration in progress. Retry after activation.');
END;
