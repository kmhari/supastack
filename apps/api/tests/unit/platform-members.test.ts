import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { can, type Action, type Role } from '@supastack/shared';

vi.mock('drizzle-orm', () => ({
  and: () => ({}),
  desc: () => ({}),
  eq: () => ({}),
  isNull: () => ({}),
}));

let queryRows: unknown[] = [];
const deletedInvites: string[] = [];
// every row passed to db().insert().values() — invitations and audit rows
const inserted: Array<Record<string, unknown>> = [];
const updates: unknown[] = [];
// webhook events the code under test emitted: [type, target]
const webhookEvents = vi.hoisted(() => [] as unknown[][]);
vi.mock('@supastack/db', () => ({
  emitWebhookEvent: (...args: unknown[]) => webhookEvents.push(args.slice(1)),
  db: () => ({
    select: () => ({
      from: () => ({
        innerJoin: () => ({ where: async () => queryRows }),
        // awaitable directly, or via `.limit()`
        where: () => Object.assign(Promise.resolve(queryRows), { limit: async () => queryRows }),
      }),
    }),
    // `.values()` is both awaitable (plain inserts) and chainable into
    // `.returning()` (the invite path needs the row id to roll back by hand).
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { returning: async () => [{ id: 'inv1' }] };
      },
    }),
    update: () => ({ set: (v: unknown) => ({ where: async () => void updates.push(v) }) }),
    delete: () => ({ where: async () => deletedInvites.push('inv1') }),
  }),
  schema: {
    organizations: {},
    organizationMembers: {},
    supabaseInstances: {},
    organizationInvitations: {},
    users: {},
    auditLog: {},
  },
}));

vi.mock('@supastack/crypto', () => ({
  decryptJson: () => ({}),
  loadMasterKey: () => Buffer.alloc(32),
  generateRef: () => 'abcdefghijklmnopqrst',
}));

// Accounts are created through GoTrue's admin invite; the route must call it
// for every invitee, because with open signup removed this is the only way an
// invitee can ever authenticate to accept.
const invitedEmails: string[] = [];
let mockInviteError: { statusCode?: number } | null = null;
vi.mock('../../src/services/gotrue-admin.js', () => ({
  inviteGotrueUser: async ({ email }: { email: string }) => {
    if (mockInviteError) throw Object.assign(new Error('invite failed'), mockInviteError);
    invitedEmails.push(email);
    return { id: 'g1', email };
  },
  sendRecoveryEmail: async () => undefined,
  updateGotrueUser: async () => ({ id: 'g1', email: 'x@y.z' }),
}));

let mockMemberRole: string | null = 'owner';
let mockOwnerCount = 1;
vi.mock('../../src/services/org-membership.js', () => ({
  memberRole: async () => mockMemberRole,
  ownerCount: async () => mockOwnerCount,
  newInviteToken: () => ({
    raw: 'tok',
    sha256: Buffer.alloc(32),
    expiresAt: new Date(Date.now() + 3.6e6),
  }),
  hashInviteToken: () => Buffer.alloc(32),
}));

const { platformMiscRoutes } = await import('../../src/routes/platform-misc.js');

/**
 * callerRole: the caller's role in this org (null = not a member, e.g. the
 * owner of another org). authed=false: no credential at all.
 */
async function buildApp(callerRole: Role | null = 'owner', authed = true) {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.message }),
  );
  const requireAuth = () => {
    if (!authed) throw Object.assign(new Error('unauthenticated'), { statusCode: 401 });
    return { id: 'u1', email: 'op@x.dev', role: 'owner' as const };
  };
  app.decorate('requireAuth', requireAuth);
  app.decorate('authorizeOrg', async (_req: unknown, action: Action) => {
    requireAuth();
    if (!callerRole || !can(callerRole, action)) {
      throw Object.assign(new Error('forbidden'), { statusCode: 403 });
    }
    return callerRole;
  });
  await app.register(platformMiscRoutes);
  return app as FastifyInstance;
}

const SLUG = 'abcdefghijklmnopqrst';

describe('Org roles + members + invitations (feature 084 US4)', () => {
  it('roles: returns the four numeric-id role objects', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/platform/organizations/${SLUG}/roles` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.org_scoped_roles.map((r: { id: number }) => r.id)).toEqual([1, 2, 3, 4]);
    expect(body.org_scoped_roles[0].name).toBe('Owner');
    expect(body.project_scoped_roles).toEqual([]);
    await app.close();
  });

  it('members: maps role → role_ids', async () => {
    queryRows = [{ gotrueId: 'm1', role: 'developer', email: 'dev@x.dev' }];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/platform/organizations/${SLUG}/members` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body[0].gotrue_id).toBe('m1');
    expect(body[0].role_ids).toEqual([3]);
    await app.close();
  });

  it('invite: emails[] + role_id → {succeeded, failed}', async () => {
    process.env.GOTRUE_SMTP_HOST = 'smtp.test';
    invitedEmails.length = 0;
    mockInviteError = null;
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/platform/organizations/${SLUG}/members/invitations`,
      payload: { emails: ['dev@x.dev'], role_id: 3 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().succeeded).toEqual(['dev@x.dev']);
    // Without this the invitee has no account and can never accept.
    expect(invitedEmails).toEqual(['dev@x.dev']);
    await app.close();
  });

  it('invite: an already-registered invitee (GoTrue 422) still succeeds', async () => {
    process.env.GOTRUE_SMTP_HOST = 'smtp.test';
    deletedInvites.length = 0;
    mockInviteError = { statusCode: 422 };
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/platform/organizations/${SLUG}/members/invitations`,
      payload: { emails: ['existing@x.dev'], role_id: 3 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().succeeded).toEqual(['existing@x.dev']);
    // They already have credentials, so the invite stands — nothing rolled back.
    expect(deletedInvites).toEqual([]);
    mockInviteError = null;
    await app.close();
  });

  it('sad: GoTrue send failure reports failed AND rolls the invite row back', async () => {
    process.env.GOTRUE_SMTP_HOST = 'smtp.test';
    deletedInvites.length = 0;
    mockInviteError = { statusCode: 500 };
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/platform/organizations/${SLUG}/members/invitations`,
      payload: { emails: ['dev@x.dev'], role_id: 3 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().succeeded).toEqual([]);
    expect(res.json().failed[0].email).toBe('dev@x.dev');
    // Otherwise a pending invite lingers that the operator was told had failed.
    expect(deletedInvites).toEqual(['inv1']);
    mockInviteError = null;
    await app.close();
  });

  it('invite: invalid role_id → 400', async () => {
    process.env.GOTRUE_SMTP_HOST = 'smtp.test';
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/platform/organizations/${SLUG}/members/invitations`,
      payload: { emails: ['x@y.z'], role_id: 99 },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('sad: invite when SMTP is not configured → 409 (US6)', async () => {
    delete process.env.GOTRUE_SMTP_HOST;
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/platform/organizations/${SLUG}/members/invitations`,
      payload: { emails: ['dev@x.dev'], role_id: 3 },
    });
    expect(res.statusCode).toBe(409);
    await app.close();
  });

  it('sad: demoting the last owner → 409', async () => {
    mockMemberRole = 'owner';
    mockOwnerCount = 1;
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/platform/organizations/${SLUG}/members/m1`,
      payload: { role_id: 4 },
    });
    expect(res.statusCode).toBe(409);
    await app.close();
  });

  it('sad: removing the last owner → 409', async () => {
    mockMemberRole = 'owner';
    mockOwnerCount = 1;
    const app = await buildApp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/platform/organizations/${SLUG}/members/m1`,
    });
    expect(res.statusCode).toBe(409);
    await app.close();
  });

  it('happy: removing a non-owner member → 204', async () => {
    mockMemberRole = 'developer';
    mockOwnerCount = 1;
    const app = await buildApp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/platform/organizations/${SLUG}/members/m1`,
    });
    expect(res.statusCode).toBe(204);
    expect(webhookEvents.at(-1)).toEqual(['v1.organization.member.removed', { orgId: SLUG }]);
    await app.close();
  });
});

// Mirrors Studio's getAssignableRoleIds / canManageRole: only an owner grants the
// owner role or changes/removes an owner.
describe('member management: only an owner manages the owner role', () => {
  const OWNER_ID = 1;
  const ADMIN_ID = 2;
  const DEV_ID = 3;
  const patchRole = (roleId: number) => ({
    method: 'PATCH' as const,
    url: `/platform/organizations/${SLUG}/members/m1`,
    payload: { role_id: roleId },
  });
  const putRole = (roleId: number) => ({
    method: 'PUT' as const,
    url: `/platform/organizations/${SLUG}/members/m1/roles/${roleId}`,
    payload: {},
  });
  const invite = (roleId: number, extra: Record<string, unknown> = {}) => ({
    method: 'POST' as const,
    url: `/platform/organizations/${SLUG}/members/invitations`,
    payload: { emails: ['new@x.dev'], role_id: roleId, ...extra },
  });
  const remove = {
    method: 'DELETE' as const,
    url: `/platform/organizations/${SLUG}/members/m1`,
  };

  it('sad: an administrator cannot make anyone an owner (PATCH, PUT, invite) → 403', async () => {
    process.env.GOTRUE_SMTP_HOST = 'smtp.test';
    mockMemberRole = 'developer';
    updates.length = 0;
    inserted.length = 0;
    const app = await buildApp('administrator');
    for (const req of [patchRole(OWNER_ID), putRole(OWNER_ID), invite(OWNER_ID)]) {
      expect((await app.inject(req)).statusCode).toBe(403);
    }
    expect(updates).toEqual([]);
    expect(inserted).toEqual([]);
    await app.close();
  });

  it('sad: an administrator cannot change or remove a member who is an owner → 403', async () => {
    mockMemberRole = 'owner';
    mockOwnerCount = 2;
    updates.length = 0;
    const app = await buildApp('administrator');
    for (const req of [patchRole(DEV_ID), putRole(DEV_ID), remove]) {
      expect((await app.inject(req)).statusCode).toBe(403);
    }
    expect(updates).toEqual([]);
    await app.close();
  });

  it('sad: an administrator cannot cancel an invitation for the owner role → 403', async () => {
    queryRows = [{ role: 'owner' }];
    deletedInvites.length = 0;
    const app = await buildApp('administrator');
    const res = await app.inject({
      method: 'DELETE',
      url: `/platform/organizations/${SLUG}/members/invitations/inv1`,
    });
    expect(res.statusCode).toBe(403);
    expect(deletedInvites).toEqual([]);
    queryRows = [];
    await app.close();
  });

  it('happy: an administrator manages non-owner roles, and each change writes an audit row', async () => {
    process.env.GOTRUE_SMTP_HOST = 'smtp.test';
    mockInviteError = null;
    mockMemberRole = 'developer';
    inserted.length = 0;
    const app = await buildApp('administrator');
    expect((await app.inject(patchRole(ADMIN_ID))).statusCode).toBe(200);
    expect((await app.inject(putRole(DEV_ID))).statusCode).toBe(200);
    expect((await app.inject(invite(DEV_ID))).statusCode).toBe(200);
    expect((await app.inject(remove)).statusCode).toBe(204);
    const audit = inserted.filter((r) => r.targetKind === 'org');
    expect(audit.map((r) => r.action)).toEqual([
      'member.update-role',
      'member.update-role',
      'member.invite',
      'member.remove',
    ]);
    expect(audit.every((r) => r.targetId === SLUG && r.actorUserId === 'u1')).toBe(true);
    expect(audit[0]!.payload).toEqual({ member: 'm1', from: 'developer', to: 'administrator' });
    await app.close();
  });

  it('happy: an owner can grant the owner role and demote another owner', async () => {
    process.env.GOTRUE_SMTP_HOST = 'smtp.test';
    mockMemberRole = 'owner';
    mockOwnerCount = 2;
    const app = await buildApp('owner');
    expect((await app.inject(patchRole(DEV_ID))).statusCode).toBe(200);
    mockMemberRole = 'developer';
    expect((await app.inject(putRole(OWNER_ID))).statusCode).toBe(200);
    expect((await app.inject(invite(OWNER_ID))).statusCode).toBe(200);
    await app.close();
  });

  it('sad: a developer cannot change roles at all → 403', async () => {
    mockMemberRole = 'read_only';
    const app = await buildApp('developer');
    expect((await app.inject(patchRole(DEV_ID))).statusCode).toBe(403);
    expect((await app.inject(remove)).statusCode).toBe(403);
    await app.close();
  });

  it('sad: a member of another org (even its owner) → 403 on every member write', async () => {
    mockMemberRole = 'developer';
    const app = await buildApp(null);
    for (const req of [patchRole(DEV_ID), putRole(DEV_ID), invite(DEV_ID), remove]) {
      expect((await app.inject(req)).statusCode).toBe(403);
    }
    await app.close();
  });

  it('sad: unauthenticated → 401', async () => {
    const app = await buildApp('owner', false);
    expect((await app.inject(patchRole(DEV_ID))).statusCode).toBe(401);
    expect((await app.inject(remove)).statusCode).toBe(401);
    await app.close();
  });
});

describe('project-scoped roles are not stored, so they are refused', () => {
  const scoped = { role_scoped_projects: ['projaaaaaaaaaaaaaaaa'] };

  it('sad: invite / PATCH / PUT with role_scoped_projects → 400 with a plain message', async () => {
    process.env.GOTRUE_SMTP_HOST = 'smtp.test';
    mockMemberRole = 'developer';
    updates.length = 0;
    inserted.length = 0;
    const app = await buildApp('owner');
    for (const req of [
      {
        method: 'POST' as const,
        url: `/platform/organizations/${SLUG}/members/invitations`,
        payload: { emails: ['a@x.dev'], role_id: 3, ...scoped },
      },
      {
        method: 'PATCH' as const,
        url: `/platform/organizations/${SLUG}/members/m1`,
        payload: { role_id: 3, ...scoped },
      },
      {
        method: 'PUT' as const,
        url: `/platform/organizations/${SLUG}/members/m1/roles/3`,
        payload: { name: 'Developer', ...scoped },
      },
    ]) {
      const res = await app.inject(req);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/project-scoped roles are not supported/);
    }
    expect(updates).toEqual([]);
    expect(inserted).toEqual([]);
    await app.close();
  });

  it('happy: an empty role_scoped_projects list is accepted', async () => {
    mockMemberRole = 'developer';
    const app = await buildApp('owner');
    const res = await app.inject({
      method: 'PATCH',
      url: `/platform/organizations/${SLUG}/members/m1`,
      payload: { role_id: 3, role_scoped_projects: [] },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('the entitlements no longer offer project-scoped roles (Studio hides the picker)', async () => {
    const { ALL_ENTITLEMENTS } = await import('../../src/services/entitlements.js');
    const keys = ALL_ENTITLEMENTS.map((e) => e.feature.key);
    expect(keys).not.toContain('project_scoped_roles');
    expect(keys).toContain('security.member_roles');
  });
});
