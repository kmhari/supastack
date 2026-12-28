import { createHash, randomBytes } from 'node:crypto';
import type { ApiKeyType } from '@supastack/shared';

const b64sha256 = (s: string) => createHash('sha256').update(s).digest('base64url');

/**
 * A new publishable/secret key in upstream's format: `sb_<type>_` + 22
 * base64url characters + `_` + the first 8 base64url characters of
 * sha256(`<ref>|sb_<type>_<random>`).
 */
export function generateApiKey(
  ref: string,
  type: ApiKeyType,
): { key: string; prefix: string; hash: string } {
  const body = `sb_${type}_${randomBytes(16).toString('base64url')}`;
  const key = `${body}_${b64sha256(`${ref}|${body}`).slice(0, 8)}`;
  // what a masked secret key shows, as Studio expects (first 15 characters)
  return { key, prefix: key.slice(0, 15), hash: b64sha256(key) };
}

/** Whether `key` carries a valid checksum for `ref`. */
export function apiKeyChecksumMatches(ref: string, key: string): boolean {
  const m = /^(sb_(?:publishable|secret)_[A-Za-z0-9_-]{22})_([A-Za-z0-9_-]{8})$/.exec(key);
  return m !== null && b64sha256(`${ref}|${m[1]}`).slice(0, 8) === m[2];
}
