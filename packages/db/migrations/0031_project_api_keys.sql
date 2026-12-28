-- Publishable and secret API keys of a project (Studio: Project Settings > API Keys).
-- Idempotent: safe to re-run any number of times.
--
-- The project's legacy anon/service_role keys are not rows here; they stay in
-- the instance's encrypted secrets.
--
-- A key is live once the project's gateway accepts it. `pending` marks a change
-- the worker's apply job has not finished: 'create' (not live yet, hidden from
-- reads) or 'delete' (still live, still listed). On success the job commits
-- (drops 'delete' rows, clears 'create'); on failure it undoes (drops 'create'
-- rows, clears 'delete').
CREATE TABLE IF NOT EXISTS project_api_keys (
  -- a uuid, kept as text so any id in a request path is a plain lookup
  id                   text PRIMARY KEY,
  instance_ref         text NOT NULL REFERENCES supabase_instances(ref) ON DELETE CASCADE,
  type                 text NOT NULL CHECK (type IN ('publishable', 'secret')),
  name                 text NOT NULL,
  description          text,
  -- master-key envelope of the full key
  encrypted_key        bytea NOT NULL,
  -- first 15 characters, what a masked secret key shows
  prefix               text NOT NULL,
  -- base64url sha256 of the full key
  hash                 text NOT NULL,
  -- {"role":"service_role"} for secret keys, NULL for publishable ones
  secret_jwt_template  jsonb,
  pending              text CHECK (pending IN ('create', 'delete')),
  -- when the pending change was stored; a write finding one older than 5 minutes drops it
  pending_since        timestamptz,
  inserted_at          timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_api_keys_ref ON project_api_keys (instance_ref);
