-- listCustomers counts live orders and finds the latest one for each customer on the page.
-- Put all three equality terms before the date so even a customer with no orders is one seek.
CREATE INDEX IF NOT EXISTS idx_orders_customer_history ON orders(customerId, isTest, voidedAt, placedAt DESC);
