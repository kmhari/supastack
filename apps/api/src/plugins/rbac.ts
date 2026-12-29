import fp from 'fastify-plugin';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { can, errors, type Action, type Role } from '@supastack/shared';
import { db, schema } from '@supastack/db';
import { and, eq } from 'drizzle-orm';
import {
  holdsPermissions,
  orgInScope,
  projectInScope,
  requiredPermissions,
} from '../services/credential-scope.js';

/** Org of the project a limited credential was let through to, per request. */
const admittedProjectOrg = new WeakMap<FastifyRequest, string>();

export const rbacPlugin: FastifyPluginAsync = fp(async function rbacPlugin(app) {
  // The one place a limited credential (`req.user.scope`) is held to its limits.
  // Runs after the auth hook and before every handler. A route with no
  // permission mapping is closed to it, so a new route starts out closed.
  app.addHook('preHandler', async (req) => {
    const scope = req.user?.scope;
    if (!scope) return;
    const route = req.routeOptions.url ?? '';
    const groups = requiredPermissions(req.method, route);
    if (!groups) throw errors.forbidden('this token cannot be used on this route');
    if (!holdsPermissions(scope, groups)) {
      const needs = groups.map((g) => g.join(' + ')).join(' or ');
      throw errors.forbidden(`this token lacks the permission for this route (${needs})`);
    }
    // The project is the parameter after `/projects/`, whatever the route names it.
    const param = /^\/v\d\/projects\/:(\w+)/.exec(route)?.[1];
    const ref = param && (req.params as Record<string, string>)[param];
    if (!ref || (!scope.organizationIds && !scope.projectRefs)) return;
    const [row] = await db()
      .select({ orgId: schema.supabaseInstances.orgId })
      .from(schema.supabaseInstances)
      .where(eq(schema.supabaseInstances.ref, ref))
      .limit(1);
    // Same answer for "no such project" and "not one of this token's projects".
    if (!row || !projectInScope(scope, { ref, orgId: row.orgId })) {
      throw errors.notFound('Project not found');
    }
    admittedProjectOrg.set(req, row.orgId);
  });

  // Sync — uses the caller's transitional "primary" role (highest across their
  // orgs). Kept sync so existing call sites need no `await` (an un-awaited
  // async authorize would let a forbidden request through). Org-scoped checks
  // use `authorizeOrg` below.
  app.decorate('authorize', function authorize(req: FastifyRequest, action: Action): void {
    const user = app.requireAuth(req);
    if (!can(user.role, action)) {
      throw errors.forbidden(`role '${user.role}' is not allowed to '${action}'`);
    }
  });

  // Feature 084 — org-scoped authorization: resolve the caller's role IN `orgId`
  // and check the matrix. Throws if the caller isn't a member of that org.
  // Returns the resolved role for convenience.
  app.decorate(
    'authorizeOrg',
    async function authorizeOrg(req: FastifyRequest, action: Action, orgId: string): Promise<Role> {
      const user = app.requireAuth(req);
      if (admittedProjectOrg.get(req) !== orgId && !orgInScope(user.scope, orgId)) {
        throw errors.forbidden(`this token is not allowed in organization '${orgId}'`);
      }
      const rows = await db()
        .select({ role: schema.organizationMembers.role })
        .from(schema.organizationMembers)
        .where(
          and(
            eq(schema.organizationMembers.organizationId, orgId),
            eq(schema.organizationMembers.userId, user.id),
          ),
        )
        .limit(1);
      if (!rows[0]) {
        throw errors.forbidden(`not a member of organization '${orgId}'`);
      }
      const role = rows[0].role as Role;
      if (!can(role, action)) {
        throw errors.forbidden(`role '${role}' is not allowed to '${action}' in '${orgId}'`);
      }
      return role;
    },
  );

  // Installation-wide actions (admin console, backup store, TLS, pooler
  // reconciler, the installation audit log): the caller must be an owner or
  // administrator of the installation's own org — the one setup created. Owning
  // some other org does not count. Before setup has named that org, nobody passes.
  app.decorate(
    'authorizeInstallation',
    async function authorizeInstallation(req: FastifyRequest, action: Action): Promise<Role> {
      app.requireAuth(req);
      const [row] = await db()
        .select({ orgId: schema.setupState.installationOrgId })
        .from(schema.setupState)
        .where(eq(schema.setupState.id, 1))
        .limit(1);
      if (!row?.orgId) throw errors.forbidden('the installation has no administrators yet');
      const role = await app.authorizeOrg(req, action, row.orgId);
      if (role !== 'owner' && role !== 'administrator') {
        throw errors.forbidden(
          `'${action}' needs an owner or administrator of the installation's organization`,
        );
      }
      return role;
    },
  );
});

declare module 'fastify' {
  interface FastifyInstance {
    authorize(req: FastifyRequest, action: Action): void;
    authorizeOrg(req: FastifyRequest, action: Action, orgId: string): Promise<Role>;
    authorizeInstallation(req: FastifyRequest, action: Action): Promise<Role>;
  }
}
