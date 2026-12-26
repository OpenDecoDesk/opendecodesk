ALTER TABLE products ADD COLUMN globalSource TEXT;
ALTER TABLE products ADD COLUMN globalFamily TEXT;
CREATE INDEX IF NOT EXISTS idx_global_products ON products(productId, globalSource) WHERE globalSource IS NOT NULL;
