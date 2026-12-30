-- Scoped access tokens: what a token may do, and where.
--   permissions       NULL = a classic token (everything its user may do)
--   organization_ids  organizations it may act in
--   project_refs      projects it may act on, on top of those organizations
-- Both lists NULL on a scoped token = any org or project of its user.
-- Idempotent: safe to re-run any number of times.

ALTER TABLE api_tokens
  ADD COLUMN IF NOT EXISTS permissions text[],
  ADD COLUMN IF NOT EXISTS organization_ids text[],
  ADD COLUMN IF NOT EXISTS project_refs text[];
