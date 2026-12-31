-- New email addresses fall back to checking merged aliases, newest first.
-- Ordinary customer inserts have no entry in this index.
CREATE INDEX IF NOT EXISTS idx_customers_merged_email ON customers(email, id DESC, mergedIntoId) WHERE mergedIntoId IS NOT NULL;
