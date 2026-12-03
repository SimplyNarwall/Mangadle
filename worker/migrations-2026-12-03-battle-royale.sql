-- Run once on the existing database (fresh installs get this from schema.sql):
--   npx wrangler d1 execute mangadle --remote --file=migrations-2026-12-03-battle-royale.sql
CREATE TABLE IF NOT EXISTS bank (
  anilist_id INTEGER PRIMARY KEY,
  pool TEXT NOT NULL,
  data TEXT NOT NULL,
  banked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bank_by_pool ON bank (pool);
