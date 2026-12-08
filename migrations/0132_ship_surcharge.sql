-- The shipping surcharge and the large order discount (Global settings → Pricing; the setting itself is in
-- global_settings 'pricing': shipSurchargeCents, largeOrderDiscount).
-- order_items.surchargeCents: the surcharge inside the line's price, for all its pieces (0 = none). Reports count it as
--   shipping, not as the product's income.
-- orders.largeOrderCents: the part of the order's discount (discountCents) that's the large order discount (0 = none).
-- estimate_items.surchargeCents: the same for a quote's product line, carried to the order it becomes.
ALTER TABLE order_items ADD COLUMN surchargeCents INTEGER NOT NULL DEFAULT 0 CHECK (surchargeCents >= 0);
ALTER TABLE orders ADD COLUMN largeOrderCents INTEGER NOT NULL DEFAULT 0 CHECK (largeOrderCents >= 0);
ALTER TABLE estimate_items ADD COLUMN surchargeCents INTEGER NOT NULL DEFAULT 0 CHECK (surchargeCents >= 0);
