-- Run once on the existing database (fresh installs get this from schema.sql):
--   npx wrangler d1 execute mangadle --remote --file=migrations-2026-12-03-suggestion-limits.sql
ALTER TABLE suggestions ADD COLUMN player_id TEXT;
ALTER TABLE suggestions ADD COLUMN network TEXT;
ALTER TABLE suggestions ADD COLUMN day TEXT;
CREATE INDEX IF NOT EXISTS suggestions_by_title ON suggestions (anilist_id);
CREATE INDEX IF NOT EXISTS suggestions_by_day ON suggestions (day, player_id);
