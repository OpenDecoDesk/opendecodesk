-- A stand-in can fill more than one general blank (e.g. a black dress shirt that serves two listings), so the pairs
-- move to their own table. One level only, as before: a general blank never stands in for another.
-- blanks.standsInForId (migrations/0134) is no longer read; what it held is copied here.
CREATE TABLE IF NOT EXISTS blank_stand_ins (
  blankId        INTEGER NOT NULL,
  generalBlankId INTEGER NOT NULL,
  PRIMARY KEY (blankId, generalBlankId)
);
INSERT OR IGNORE INTO blank_stand_ins (blankId, generalBlankId)
  SELECT id, standsInForId FROM blanks WHERE standsInForId IS NOT NULL;
