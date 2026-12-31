-- Directory sort and prefix searches. Keep both live-only and all-record
-- orderings so long runs of archived contacts never delay the live page.
CREATE INDEX IF NOT EXISTS idx_customer_live_name ON customers((CASE WHEN name <> '' THEN name ELSE company END ) COLLATE NOCASE,id) WHERE mergedIntoId IS NULL AND archivedAt IS NULL;
CREATE INDEX IF NOT EXISTS idx_customer_all_name ON customers((CASE WHEN name <> '' THEN name ELSE company END ) COLLATE NOCASE,id) WHERE mergedIntoId IS NULL;
CREATE INDEX IF NOT EXISTS idx_customer_company_prefix ON customers(company COLLATE NOCASE,id) WHERE mergedIntoId IS NULL;
CREATE INDEX IF NOT EXISTS idx_customer_email_prefix ON customers(email COLLATE NOCASE,id) WHERE mergedIntoId IS NULL;
CREATE INDEX IF NOT EXISTS idx_customer_phone_prefix ON customers(phone COLLATE NOCASE,id) WHERE mergedIntoId IS NULL;
