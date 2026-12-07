-- The background a graphic's picture is shown on in the shop page's design filter (2026-12): 'light' or 'dark', or ''
-- to let the page work it out from the picture. Set by the owner on the graphic, for a picture the page gets wrong
-- (a white design that reads as light, say). Display only.
ALTER TABLE graphics ADD COLUMN showOn TEXT NOT NULL DEFAULT '' CHECK (showOn IN ('', 'light', 'dark'));
