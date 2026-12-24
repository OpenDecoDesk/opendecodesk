-- Who asked for marketing email (2026-12): the box at checkout and on a Local sale starts empty, so a tick is a yes. One row
-- per address (trimmed, lower case). Someone with a row here who leaves the box empty on a later order keeps getting email;
-- anyone else goes on marketing_optouts (migrations/0117), which always decides who is left out. Unticking the box,
-- unsubscribing or the owner turning it off removes the row.
CREATE TABLE IF NOT EXISTS marketing_yes (
  email TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('checkout', 'admin'))
);
