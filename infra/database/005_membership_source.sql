-- Memberships come from two places: GitHub (replaced on every login) and an
-- admin grant (pnpm grant-membership), which a login must not remove.
-- Additive and safe to re-run on an existing database:
--   docker exec -i infra-db-1 sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < infra/database/005_membership_source.sql
ALTER TABLE memberships
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'github'
  CHECK (source IN ('github', 'manual'));
