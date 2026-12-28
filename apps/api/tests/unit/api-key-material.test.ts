import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { API_KEY_PATTERN } from '@supastack/shared';
import { apiKeyChecksumMatches, generateApiKey } from '../../src/services/api-key-material.js';

const REF = 'abcdefghijklmnopqrst';

describe('generateApiKey', () => {
  it.each(['publishable', 'secret'] as const)('%s: sb_<type>_ + 22 + _ + 8 checksum', (type) => {
    const { key, prefix, hash } = generateApiKey(REF, type);
    expect(key).toMatch(new RegExp(`^sb_${type}_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{8}$`));
    expect(key).toMatch(API_KEY_PATTERN);
    const body = key.slice(0, -9);
    const sum = createHash('sha256').update(`${REF}|${body}`).digest('base64url').slice(0, 8);
    expect(key.endsWith(`_${sum}`)).toBe(true);
    expect(prefix).toBe(key.slice(0, 15));
    expect(hash).toBe(createHash('sha256').update(key).digest('base64url'));
  });

  it('is random each time', () => {
    expect(generateApiKey(REF, 'secret').key).not.toBe(generateApiKey(REF, 'secret').key);
  });
});

describe('apiKeyChecksumMatches', () => {
  it('true for its own project', () => {
    expect(apiKeyChecksumMatches(REF, generateApiKey(REF, 'publishable').key)).toBe(true);
  });

  it('false for another project, a changed character, or a malformed key', () => {
    const { key } = generateApiKey(REF, 'secret');
    expect(apiKeyChecksumMatches('zzzzzzzzzzzzzzzzzzzz', key)).toBe(false);
    const flipped = key.slice(0, 12) + (key[12] === 'A' ? 'B' : 'A') + key.slice(13);
    expect(apiKeyChecksumMatches(REF, flipped)).toBe(false);
    expect(apiKeyChecksumMatches(REF, 'sb_secret_short_abcdefgh')).toBe(false);
  });
});
