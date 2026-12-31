-- Support date + amount matching from old CSV statements and method-specific deposit pages.
CREATE INDEX IF NOT EXISTS idx_expenses_candidate ON expenses(expenseDate,amountCents) WHERE deletedAt IS NULL;
CREATE INDEX IF NOT EXISTS idx_deposit_method_page ON order_payments(method,receivedAt DESC,id DESC) WHERE depositOpen=1 AND kind='payment' AND voidedAt IS NULL AND accountId IS NOT NULL;
