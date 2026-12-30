/**
 * Limits a credential was issued with. A credential that carries a scope can do
 * less than its user: only the listed permissions, and only in the listed
 * organizations and projects. No scope = everything the user may do.
 *
 * The rbac plugin holds every request to these limits in one hook; the route
 * handlers keep their own role checks, so a scope can only take power away.
 */
import { fgaRequirements } from './fga-requirements.js';

export interface CredentialScope {
  /** Permission ids (`FGA_PERMISSION_IDS`) the credential holds. */
  permissions: readonly string[];
  /** Organizations it may act in. Both lists absent = any org or project of its user. */
  organizationIds?: readonly string[];
  /** Projects it may act on, on top of every project of `organizationIds`. */
  projectRefs?: readonly string[];
}

/** The scope stored on an `api_tokens` row; undefined for a classic token. */
export function scopeFromRow(row: {
  permissions: string[] | null;
  organizationIds: string[] | null;
  projectRefs: string[] | null;
}): CredentialScope | undefined {
  if (!row.permissions) return undefined;
  return {
    permissions: row.permissions,
    ...(row.organizationIds ? { organizationIds: row.organizationIds } : {}),
    ...(row.projectRefs ? { projectRefs: row.projectRefs } : {}),
  };
}

/** A caller needs every id of at least one group. */
type Groups = readonly (readonly string[])[];

// ':ref' (our routes) and '{ref}' (upstream's keys) name the same parameter.
const routeKey = (method: string, url: string): string =>
  `${method === 'HEAD' ? 'GET' : method} ${url.replace(/:[A-Za-z_]+|\{[^}]+\}/g, '{}')}`;

// A limited credential is for the Management API (`/v1`, `/v2`) only, as on
// Supabase Cloud: `/platform` and `/api/v1` are the dashboard's own surfaces,
// so their entries are left out and those routes read as "not mapped".
// shortcut: fga-requirements.ts is a copy of upstream's generated file;
// `scripts/studio-sync/verify-patches.mjs` fails when the fork's differs — re-copy it then.
const REQUIRED = new Map<string, Groups>(
  Object.entries(fgaRequirements as Record<string, Groups>)
    .filter(([key]) => / \/v[12]\//.test(key))
    .map(([key, groups]) => {
      const [method, url] = key.split(' ') as [string, string];
      return [routeKey(method, url), groups];
    }),
);

/** Permission groups a route needs, by its registered pattern. Undefined = not mapped. */
export function requiredPermissions(method: string, routeUrl: string): Groups | undefined {
  return REQUIRED.get(routeKey(method, routeUrl));
}

export function holdsPermissions(scope: CredentialScope, groups: Groups): boolean {
  return groups.some((group) => group.every((id) => scope.permissions.includes(id)));
}

const unlimited = (scope: CredentialScope): boolean => !scope.organizationIds && !scope.projectRefs;

/** May the credential act on the organization itself (not just one of its projects)? */
export function orgInScope(scope: CredentialScope | undefined, orgId: string): boolean {
  return !scope || unlimited(scope) || (scope.organizationIds?.includes(orgId) ?? false);
}

export function projectInScope(
  scope: CredentialScope | undefined,
  project: { ref: string; orgId: string },
): boolean {
  return orgInScope(scope, project.orgId) || (scope?.projectRefs?.includes(project.ref) ?? false);
}
