-- Vendor shipping times and a shop's set delivery dates (2026-12).
-- vendors.leadDays: business days the vendor takes to get blanks to the shop. NULL = the Scheduling setting's default
-- vendor shipping time. The cart's soonest date uses the slowest vendor whose blanks must be bought.
ALTER TABLE vendors ADD COLUMN leadDays INTEGER CHECK (leadDays IS NULL OR leadDays BETWEEN 0 AND 60);
-- orgs.deliveryJson: '' = shipped (the soonest ship date). Otherwise {"mode":"dates", rules, extraDates, skipMonths,
-- label, minLead, handoff, allowShipping} — the group's set delivery dates (a meeting, say); capacity.js reads it.
ALTER TABLE orgs ADD COLUMN deliveryJson TEXT NOT NULL DEFAULT '';
-- orders.deliveryDate / deliveryLabel: the set date the customer picked in the cart ('' = shipped as usual). The order's
-- dueDate is set to the day it must be ready by, so the run queues and the planner put it first.
ALTER TABLE orders ADD COLUMN deliveryDate TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN deliveryLabel TEXT NOT NULL DEFAULT '';
