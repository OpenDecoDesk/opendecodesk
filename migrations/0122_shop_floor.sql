-- The shop floor (phase 9, 2026-11): scheduling and capacity, the shop's ship-date estimate, supplies stock and staff time.
--   machines            stitchesPerMinute (NULL = the Scheduling setting's default) and heads (a multi-head machine
--                       sews that many pieces at once) — for working out machine time.
--   orgs                showShipEstimate: the shop's cart shows the soonest predicted ship date (with the note that a
--                       firmer date follows once the order is accepted). Only when the scheduling feature is on.
--   users               hourlyRateCents: the person's pay per hour; a job time entry keeps the rate it closed at.
--   capacity_resources  the people and machines that work: usual minutes per weekday (weekJson), and for a machine the
--                       decoration types it does. Deleting one sets active = 0.
--   capacity_exceptions one day's minutes for a resource replacing the usual (a day off = 0).
--   supplies            counted supplies (backing, bobbins, needles, thread, ink…), quantity and average cost per unit.
--   supply_usage        how much of a supply one piece uses: for a decoration type ('' = any) or one product (wins).
--   supply_movements    every change to a supply's quantity (purchase, consume when a piece is made, adjust, count).
--   time_entries        clock-in shifts and time on a job (from the Run order's Start / Mark made).
-- Settings (no schema): capacity { chunkMinutes, typeMinutes, defaultPeopleMinutes, defaultStitchesPerMinute,
-- blankLeadDays, shipDays, planWeeks }; features.scheduling and features.supplies (on unless saved off),
-- features.timeClock (off unless ticked). The capacity plan is worked out on every read, never stored.
-- ADDITIVE ONLY: columns, tables and indexes.
ALTER TABLE machines ADD COLUMN stitchesPerMinute INTEGER CHECK (stitchesPerMinute IS NULL OR stitchesPerMinute BETWEEN 50 AND 3000);
ALTER TABLE machines ADD COLUMN heads INTEGER NOT NULL DEFAULT 1 CHECK (heads BETWEEN 1 AND 50);
ALTER TABLE orgs ADD COLUMN showShipEstimate INTEGER NOT NULL DEFAULT 0 CHECK (showShipEstimate IN (0, 1));
ALTER TABLE users ADD COLUMN hourlyRateCents INTEGER CHECK (hourlyRateCents IS NULL OR hourlyRateCents BETWEEN 0 AND 100000);

CREATE TABLE IF NOT EXISTS capacity_resources (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL CHECK (kind IN ('person', 'machine')),
  name          TEXT NOT NULL,
  userId        INTEGER,
  machineId     INTEGER,
  decorationTypes TEXT NOT NULL DEFAULT '[]',
  weekJson      TEXT NOT NULL DEFAULT '{}',
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  sortOrder     INTEGER NOT NULL DEFAULT 0,
  createdAt     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS capacity_exceptions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  resourceId  INTEGER NOT NULL,
  day         TEXT NOT NULL,
  minutes     INTEGER NOT NULL CHECK (minutes BETWEEN 0 AND 1440),
  note        TEXT NOT NULL DEFAULT '',
  UNIQUE (resourceId, day)
);
CREATE TABLE IF NOT EXISTS supplies (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('backing', 'bobbin', 'needle', 'thread', 'ink', 'film', 'powder', 'other')),
  unit          TEXT NOT NULL DEFAULT 'each',
  quantity      REAL NOT NULL DEFAULT 0,
  reorderLevel  REAL,
  avgCostCents  INTEGER NOT NULL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  note          TEXT NOT NULL DEFAULT '',
  createdAt     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS supply_usage (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  supplyId       INTEGER NOT NULL,
  decorationType TEXT NOT NULL DEFAULT '',
  productId      TEXT NOT NULL DEFAULT '',
  perPiece       REAL NOT NULL DEFAULT 0 CHECK (perPiece >= 0),
  per1000Stitches REAL NOT NULL DEFAULT 0 CHECK (per1000Stitches >= 0)
);
CREATE TABLE IF NOT EXISTS supply_movements (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  supplyId      INTEGER NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('purchase', 'consume', 'adjust', 'count')),
  qty           REAL NOT NULL,
  unitCostCents INTEGER NOT NULL DEFAULT 0,
  orderId       TEXT, itemId INTEGER,
  note          TEXT NOT NULL DEFAULT '',
  at            TEXT NOT NULL,
  by            TEXT NOT NULL DEFAULT '',
  voidedAt      TEXT
);
CREATE INDEX IF NOT EXISTS idx_supply_movements_supply ON supply_movements(supplyId);
CREATE INDEX IF NOT EXISTS idx_supply_movements_order ON supply_movements(orderId) WHERE orderId IS NOT NULL;
CREATE TABLE IF NOT EXISTS time_entries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  userId      INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('shift', 'job')),
  startedAt   TEXT NOT NULL,
  endedAt     TEXT,
  orderId     TEXT, itemId INTEGER, runId INTEGER,
  rateCents   INTEGER,
  note        TEXT NOT NULL DEFAULT '',
  editedBy    TEXT NOT NULL DEFAULT '',
  voidedAt    TEXT
);
CREATE INDEX IF NOT EXISTS idx_time_entries_user ON time_entries(userId, startedAt);
CREATE INDEX IF NOT EXISTS idx_time_entries_order ON time_entries(orderId) WHERE orderId IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_time_entries_open_shift ON time_entries(userId) WHERE kind = 'shift' AND endedAt IS NULL AND voidedAt IS NULL;
