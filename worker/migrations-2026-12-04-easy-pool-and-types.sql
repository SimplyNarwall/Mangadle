-- Run once if you already ran migrations-2026-12-03-battle-royale.sql (fresh installs get this from schema.sql):
--   npx wrangler d1 execute mangadle --remote --file=migrations-2026-12-04-easy-pool-and-types.sql
-- Then re-upload so every entry gets its rank:  python3 scripts/dev.py bank --upload
ALTER TABLE bank ADD COLUMN rank INTEGER;
ALTER TABLE bank ADD COLUMN origin TEXT;
UPDATE bank SET origin = json_extract(data, '$.revealed.origin');
DROP INDEX IF EXISTS bank_by_pool;
CREATE INDEX IF NOT EXISTS bank_by_pool ON bank (pool, origin);
