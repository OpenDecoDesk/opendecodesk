-- Optional local pickup, charged once per vendor order. NULL disables it.
ALTER TABLE vendors ADD COLUMN pickupLabel TEXT NOT NULL DEFAULT '';
ALTER TABLE vendors ADD COLUMN pickupPriceCents INTEGER CHECK (pickupPriceCents IS NULL OR pickupPriceCents >= 0);
