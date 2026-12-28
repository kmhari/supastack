import { db } from '@supastack/db';
import { sql } from 'drizzle-orm';

/**
 * Whether the operator has a verified second factor in the control-plane GoTrue
 * (`auth.mfa_factors`, GoTrue-owned: read only). Any verified factor counts,
 * the same rule auth-js uses to decide that a session must reach aal2.
 */
export async function hasVerifiedMfaFactor(userId: string): Promise<boolean> {
  const result = await db().execute(
    sql`SELECT 1 FROM auth.mfa_factors WHERE user_id = ${userId}::uuid AND status = 'verified' LIMIT 1`,
  );
  return result.rows.length > 0;
}
