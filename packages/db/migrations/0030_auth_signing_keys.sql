-- JWT signing keys of a project (Studio: Project Settings > JWT Keys).
-- Idempotent: safe to re-run any number of times.
--
-- A project with no rows here has one key, its original HS256 secret, answered
-- from the instance's encrypted secrets as before. The first write stores that
-- secret's row ("legacy": id = the project ref, no private material — the
-- material stays the project's jwtSecret) and the new state next to it.
--
-- status is what the project's services were last given. A change that gives
-- them different keys is stored in pending_status (and a new key with status
-- NULL) until the worker's apply job succeeds, then committed; on failure it is
-- dropped. So status never claims a key the services never got.
CREATE TABLE IF NOT EXISTS auth_signing_keys (
  id                     text PRIMARY KEY,
  instance_ref           text NOT NULL REFERENCES supabase_instances(ref) ON DELETE CASCADE,
  algorithm              text NOT NULL CHECK (algorithm IN ('EdDSA', 'ES256', 'RS256', 'HS256')),
  status                 text CHECK (status IN ('standby', 'in_use', 'previously_used', 'revoked')),
  pending_status         text CHECK (pending_status IN ('standby', 'in_use', 'previously_used', 'revoked')),
  -- when the pending change was stored; a write finding one older than 10 minutes drops it
  pending_since          timestamptz,
  -- NULL for HS256 keys (a shared secret has no public half)
  public_jwk             jsonb,
  -- master-key envelope of the private JWK; NULL for the legacy key
  encrypted_private_jwk  bytea,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_signing_keys_ref ON auth_signing_keys (instance_ref);
