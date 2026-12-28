/**
 * Organization entitlements, as Studio reads them from
 * GET /platform/organizations/:slug/entitlements.
 *
 * Supastack has no billing, so every organization is on the highest plan and
 * holds every entitlement upstream defines. An entitlement is the PLAN's
 * permission to use a feature; whether supastack implements the feature is a
 * separate question, answered by the project's own config (for example
 * storage `features.vectorBuckets.enabled`).
 *
 * Keys are upstream's `ListEntitlementsResponse` feature keys (platform.d.ts).
 * Studio looks one up with `entitlements.find((e) => e.feature.key === key)`,
 * so a key missing here reads as "no access".
 */
const BOOLEAN_KEYS = [
  'instances.read_replicas',
  'instances.disk_modifications',
  'instances.high_availability',
  'instances.orioledb',
  'replication.etl',
  'storage.max_file_size.configurable',
  'storage.image_transformations',
  'storage.vector_buckets',
  'storage.iceberg_catalog',
  'storage.purge_cache',
  'security.questionnaire',
  'security.soc2_report',
  'security.iso27001_certificate',
  'security.private_link',
  'security.enforce_mfa',
  'custom_domain',
  'vanity_subdomain',
  'ipv4',
  'log_drains',
  'audit_log_drains',
  'branching_persistent',
  'auth.mfa_phone',
  'auth.mfa_web_authn',
  'auth.mfa_enhanced_security',
  'auth.platform.sso',
  'auth.custom_jwt_template',
  'auth.saml_2',
  'auth.user_sessions',
  'auth.leaked_password_protection',
  'auth.advanced_auth_settings',
  'auth.performance_settings',
  'auth.password_hibp',
  'backup.restore_to_new_project',
  'backup.schedule',
  // no 'project_scoped_roles': roles are org-wide here, so Studio hides the project picker
  'security.member_roles',
  'project_pausing',
  'project_cloning',
  'project_restore_after_expiry',
  'assistant.advance_model',
  'integrations.github_connections',
  'dedicated_pooler',
  'api.members.invitations',
  'api.members.roles',
] as const;

// A numeric entitlement is a ceiling. `unlimited` lifts it; the three day
// counts are real windows Studio turns into date ranges.
const NUMERIC_KEYS = [
  'storage.max_file_size',
  'security.audit_logs_days',
  'log.retention_days',
  'branching_limit',
  'auth.custom_oauth.max_providers',
  'backup.retention_days',
  'function.max_count',
  'function.size_limit_mb',
  'realtime.max_concurrent_users',
  'realtime.max_events_per_second',
  'realtime.max_joins_per_second',
  'realtime.max_channels_per_client',
  'realtime.max_bytes_per_second',
  'realtime.max_presence_events_per_second',
  'realtime.max_payload_size_in_kb',
  'integrations.github_push_webhooks_limit',
] as const;
const DAY_WINDOWS: Record<string, number> = {
  'security.audit_logs_days': 90,
  'log.retention_days': 90,
  'backup.retention_days': 30,
};

// A set entitlement names the allowed members.
const SET_VALUES: Record<string, readonly string[]> = {
  'instances.compute_update_available_sizes': ['micro', 'small', 'medium', 'large', 'xlarge'],
  // no point-in-time recovery variants: supastack does not offer PITR
  'pitr.available_variants': [],
  'auth.hooks': [
    'HOOK_SEND_SMS',
    'HOOK_SEND_EMAIL',
    'HOOK_CUSTOM_ACCESS_TOKEN',
    'HOOK_MFA_VERIFICATION_ATTEMPT',
    'HOOK_PASSWORD_VERIFICATION_ATTEMPT',
    'HOOK_BEFORE_USER_CREATED',
  ],
  'observability.dashboard_advanced_metrics': ['auth', 'database', 'edge_functions', 'realtime'],
};

const entitlement = (key: string, type: 'boolean' | 'numeric' | 'set', config: object) => ({
  feature: { key, type },
  hasAccess: true,
  type,
  config,
});

export const ALL_ENTITLEMENTS = [
  ...BOOLEAN_KEYS.map((key) => entitlement(key, 'boolean', { enabled: true })),
  ...NUMERIC_KEYS.map((key) =>
    entitlement(key, 'numeric', {
      enabled: true,
      unlimited: !(key in DAY_WINDOWS),
      value: DAY_WINDOWS[key] ?? 0,
      unit: key in DAY_WINDOWS ? 'days' : '',
    }),
  ),
  ...Object.entries(SET_VALUES).map(([key, set]) =>
    entitlement(key, 'set', { enabled: true, set }),
  ),
];
