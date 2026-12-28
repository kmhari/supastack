-- The installation's own organization: the org first-time setup created. Its
-- owners and administrators run installation-wide settings (admin console,
-- backup store, TLS, pooler reconciler, the installation audit log).
-- Idempotent: safe to re-run any number of times.

ALTER TABLE setup_state
  ADD COLUMN IF NOT EXISTS installation_org_id text REFERENCES organizations(id) ON DELETE SET NULL;

-- Backfill on installs that finished setup before this column existed: the org
-- named by the setup.complete audit row, else the oldest org. Only fills an
-- empty value, so a re-run never moves it.
UPDATE setup_state s
SET installation_org_id = COALESCE(
  (SELECT a.target_id
     FROM audit_log a
     JOIN organizations o ON o.id = a.target_id
    WHERE a.action = 'setup.complete'
    ORDER BY a.created_at ASC
    LIMIT 1),
  (SELECT o.id FROM organizations o ORDER BY o.created_at ASC LIMIT 1)
)
WHERE s.id = 1
  AND s.installation_org_id IS NULL
  AND s.completed_at IS NOT NULL;

-- credential_revocations.organization_id held org ids as uuid, but org ids are
-- 20-character refs, so every insert failed. Store them as text.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'credential_revocations'
       AND column_name = 'organization_id'
       AND data_type = 'uuid'
  ) THEN
    ALTER TABLE credential_revocations
      ALTER COLUMN organization_id TYPE text USING organization_id::text;
  END IF;
END $$;
