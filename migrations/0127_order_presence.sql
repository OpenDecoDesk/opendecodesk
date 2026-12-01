-- Who has an order open (phase 13, 2026-12): a board card says "Sam is editing" or "Sam is looking" while someone else
-- has that order's window open in the back office.
--   order_presence  one row per order and signed-in user: the mode (an Edit items window is 'editing'; the order
--                   details and dates windows are 'viewing') and when it was last sent. The window sends it on open,
--                   every 60 seconds while it stays open, and removes it on close (action touchOrderPresence). The
--                   board reads rows from the last 2 minutes; the hourly scheduled job deletes rows a day old.
-- ADDITIVE ONLY: one new table. Nothing is rewritten.
CREATE TABLE IF NOT EXISTS order_presence (
  orderId  TEXT NOT NULL,
  userId   INTEGER NOT NULL,
  userName TEXT NOT NULL,
  mode     TEXT NOT NULL CHECK (mode IN ('viewing', 'editing')),
  at       TEXT NOT NULL,
  PRIMARY KEY (orderId, userId)
);
CREATE INDEX IF NOT EXISTS idx_order_presence_at ON order_presence(at);
