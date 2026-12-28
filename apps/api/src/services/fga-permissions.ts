import type { Role } from '@supastack/shared';

/**
 * Every permission id Studio can check: `permissions.FgaPermissions` from
 * @supabase/shared-types@0.1.102, the version the Studio fork pins.
 *
 * Studio's check is `permissions.includes(id)` — there is no wildcard, unlike
 * the v1 `actions: ['%']` — so an id missing here reads as "not permitted" and
 * its screen hides or its query never runs.
 * shortcut: a copied list; `scripts/studio-sync/verify-patches.mjs` fails when
 * the fork pins another version — re-copy it then.
 */
export const FGA_PERMISSION_IDS: readonly string[] = [
  'organizations_read',
  'organizations_create',
  'projects_read',
  'snippets_read',
  'organization_admin_read',
  'organization_admin_write',
  'audit_logs_read',
  'billing_read',
  'billing_write',
  'organization_config_read',
  'organization_config_write',
  'members_read',
  'members_write',
  'organization_projects_read',
  'organization_projects_create',
  'platform_webhooks_organization_read',
  'platform_webhooks_organization_write',
  'project_admin_read',
  'project_admin_write',
  'action_runs_read',
  'action_runs_write',
  'advisors_read',
  'analytics_config_read',
  'analytics_config_write',
  'analytics_logs_read',
  'analytics_usage_read',
  'api_gateway_keys_read',
  'api_gateway_keys_secret_read',
  'api_gateway_keys_write',
  'auth_config_read',
  'auth_config_write',
  'auth_hooks_read',
  'auth_hooks_write',
  'auth_signing_keys_read',
  'auth_signing_keys_write',
  'auth_users_read',
  'auth_users_write',
  'backups_read',
  'backups_write',
  'branching_development_create',
  'branching_development_delete',
  'branching_development_read',
  'branching_development_write',
  'branching_production_create',
  'branching_production_delete',
  'branching_production_read',
  'branching_production_write',
  'custom_domain_read',
  'custom_domain_write',
  'data_api_config_read',
  'data_api_config_secret_read',
  'data_api_config_write',
  'database_read',
  'database_write',
  'database_config_read',
  'database_config_write',
  'database_jit_read',
  'database_jit_write',
  'database_network_bans_read',
  'database_network_bans_write',
  'database_network_restrictions_read',
  'database_network_restrictions_write',
  'database_migrations_read',
  'database_migrations_write',
  'database_pooling_config_read',
  'database_pooling_config_write',
  'database_readonly_config_read',
  'database_readonly_config_write',
  'database_ssl_config_read',
  'database_ssl_config_write',
  'database_webhooks_config_read',
  'database_webhooks_config_write',
  'edge_functions_read',
  'edge_functions_write',
  'edge_functions_secrets_read',
  'edge_functions_secrets_write',
  'infra_add_ons_read',
  'infra_add_ons_write',
  'infra_disk_config_read',
  'infra_disk_config_write',
  'project_operations_write',
  'infra_read_replicas_read',
  'infra_read_replicas_write',
  'project_snippets_read',
  'project_snippets_write',
  'realtime_config_read',
  'realtime_config_write',
  'storage_read',
  'storage_write',
  'storage_config_read',
  'storage_config_write',
  'vanity_subdomain_read',
  'vanity_subdomain_write',
  'platform_webhooks_projects_read',
  'platform_webhooks_projects_write',
  'workers_read',
  'workers_write',
  'project_notebooks_read',
  'project_notebooks_write',
  'environment_variables_read',
  'environment_variables_write',
  'environment_secrets_read',
  'environment_secrets_write',
];

/** Our role names → the ones `UserPermissionsResponse` allows. */
export const FGA_ROLE = {
  owner: 'owner',
  administrator: 'administrator',
  developer: 'developer',
  read_only: 'readonly',
} as const satisfies Record<Role, string>;

/**
 * The ids a member with `role` gets. These only gate Studio's UI; the server
 * RBAC matrix (`can()` in @supastack/shared) stays authoritative.
 */
export function fgaPermissionsForRole(role: Role): readonly string[] {
  const served = FGA_PERMISSION_IDS.filter((id) => !NOT_SERVED.has(id));
  if (role === 'owner' || role === 'administrator') return served;
  if (role === 'developer') return served.filter((id) => !ORG_ADMIN_WRITES.has(id));
  // read_only: reads (secrets included — rbac.ts grants it reveal-credentials
  // and instance.secrets.read) plus creating an org of its own; `audit.read`
  // starts at developer.
  return served.filter(
    (id) => id === 'organizations_create' || (id.endsWith('_read') && id !== 'audit_logs_read'),
  );
}

/**
 * Write ids whose endpoints we do not serve, withheld from every role so
 * Studio disables the control instead of letting it call a 501. Each id gates
 * only the operations listed (packages/api-types/types/fga-requirements.ts
 * upstream), so nothing that works is switched off.
 *
 * api_gateway_keys_write: the four API-key writes (POST …/api-keys, PATCH and
 * DELETE …/api-keys/{id}, PUT …/api-keys/legacy). A project has its two
 * legacy keys and no others, so the API Keys page stays read-only.
 */
const NOT_SERVED = new Set(['api_gateway_keys_write']);

/** Org-level writes rbac.ts keeps for administrator and owner (ADMIN_EXTRA). */
const ORG_ADMIN_WRITES = new Set([
  'organization_admin_write',
  'organization_config_write',
  'members_write',
  'billing_write',
  'platform_webhooks_organization_write',
]);
