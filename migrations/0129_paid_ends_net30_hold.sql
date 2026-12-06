-- A held Net 30 order that is paid is no longer held (review, 2026-12-06). An order that asked for Net 30 at checkout
-- is saved held (0128: net30HeldAt) until the customer's emailed link or staff confirm it. Paid in full before that —
-- by card, Mark as paid, a gift card — it went on saying "awaiting confirmation", and confirming it then put a paid
-- order on Net 30. Now paying it in full ends the hold, whichever way the payment came: the hold, any emailed link (it
-- stops working) and the "Net 30" payment method go; the PO the customer typed stays on the order as typed.
-- A TRIGGER, and one UPDATE for orders already paid while held. No table or column changes.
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
