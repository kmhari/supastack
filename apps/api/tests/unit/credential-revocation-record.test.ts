/**
 * Member removal writes a credential_revocations row carrying the org's id —
 * a 20-character ref, so the column is text (migration 0032), not uuid.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';

const h = vi.hoisted(() => ({
  inserted: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  remaining: [] as unknown[],
}));

vi.mock('@supastack/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@supastack/db')>();
  const rows = (v: unknown[]) => {
    const c: Record<string, unknown> = {
      from: () => c,
      where: () => c,
      orderBy: () => c,
      limit: async () => v,
    };
    return c;
  };
  let selects = 0;
  return {
    schema: real.schema,
    db: () => ({
      // first select: recent OAuth tokens (none); second: remaining memberships
      select: () => rows(selects++ % 2 === 0 ? [] : h.remaining),
      delete: () => ({ where: () => ({ returning: async () => [] }) }),
      update: () => ({
        set: () => ({ where: () => ({ returning: async () => [{ id: 't1' }] }) }),
      }),
      insert: (table: unknown) => ({
        values: async (values: Record<string, unknown>) => void h.inserted.push({ table, values }),
      }),
    }),
  };
});
vi.mock('ioredis', () => ({ Redis: class {} }));

const { schema } = await import('@supastack/db');
const { revokeCredentialsOnMemberRemoval } =
  await import('../../src/services/credential-revocation.js');

const ORG = 'abcdefghijklmnopqrst'; // org ids are 20-char refs, not uuids

beforeEach(() => {
  h.inserted = [];
  h.remaining = [];
});

describe('credential revocation record on member removal', () => {
  it('happy: writes the revocation row with the org ref as organizationId', async () => {
    const res = await revokeCredentialsOnMemberRemoval('u2', ORG, 'u1');
    const rec = h.inserted.find((r) => r.table === schema.credentialRevocations);
    expect(rec?.values).toMatchObject({
      userId: 'u2',
      organizationId: ORG,
      actorUserId: 'u1',
      reason: 'member_removed',
      patsRevoked: 1,
    });
    expect(res.hadRemainingOrgs).toBe(false);
  });

  it('happy: a user still in another org keeps PATs, and the row is still written', async () => {
    h.remaining = [{ organizationId: 'otherorgaaaaaaaaaaaa' }];
    const res = await revokeCredentialsOnMemberRemoval('u2', ORG, 'u1');
    const rec = h.inserted.find((r) => r.table === schema.credentialRevocations);
    expect(rec?.values).toMatchObject({ organizationId: ORG, patsRevoked: 0 });
    expect(res.hadRemainingOrgs).toBe(true);
  });

  it('the organization_id column is text, so a 20-char org ref fits', () => {
    const col = getTableConfig(schema.credentialRevocations).columns.find(
      (c) => c.name === 'organization_id',
    );
    expect(col?.getSQLType()).toBe('text');
  });
});
