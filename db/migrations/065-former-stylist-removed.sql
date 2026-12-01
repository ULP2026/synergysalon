-- 065: a former stylist was taken off the team here (2026-11-23), once per
-- database. That has run on every database she was in, and since 2026-12-02
-- nothing in the repository looks for her or names her (the salon's
-- instruction), so this file does nothing. It keeps its number for the
-- migration history; a database that ran it under its earlier name runs this
-- once more, harmlessly.
SELECT 1;
