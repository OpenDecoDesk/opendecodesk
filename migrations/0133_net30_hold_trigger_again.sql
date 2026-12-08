-- The trigger of 0129 (paying a held Net 30 order in full ends the hold) once more, for databases made from schema.sql
-- before it was added there (review, 2026-12-08): a new install is made from schema.sql and counts 0129 as done, so it
-- never got the trigger. IF NOT EXISTS leaves a database that has it alone; the UPDATE ends the hold of orders paid
-- while held meanwhile. No table or column changes.
CREATE TRIGGER IF NOT EXISTS trg_orders_paid_ends_net30_hold
AFTER UPDATE OF paid ON orders
WHEN NEW.paid = 1 AND NEW.net30HeldAt IS NOT NULL
BEGIN
  UPDATE orders SET net30HeldAt = NULL, net30ConfirmHash = '', net30ConfirmSentAt = NULL,
    paymentMethod = CASE WHEN paymentMethod = 'Net 30' THEN '' ELSE paymentMethod END
  WHERE orderId = NEW.orderId;
END;
UPDATE orders SET net30HeldAt = NULL, net30ConfirmHash = '', net30ConfirmSentAt = NULL,
    paymentMethod = CASE WHEN paymentMethod = 'Net 30' THEN '' ELSE paymentMethod END
  WHERE net30HeldAt IS NOT NULL AND paid = 1;
