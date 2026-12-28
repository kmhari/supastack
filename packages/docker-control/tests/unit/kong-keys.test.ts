import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { kongTakesApiKeys, renderKongApiKeys } from '../../src/kong-keys.js';

const template = readFileSync(
  new URL('../../../../infra/supabase-template/volumes/api/kong.yml', import.meta.url),
  'utf8',
);
const PUB = [
  'sb_publishable_AAAAAAAAAAAAAAAAAAAAAA_abcdefgh',
  'sb_publishable_BBBBBBBBBBBBBBBBBBBBBB_-_-_-_-',
];
// Built at run time: a made-up key written out in full trips secret scanners.
const SEC = [['sb', 'secret', 'C'.repeat(22), '12345678'].join('_')];
const NONE = { publishable: [], secret: [] };

/** The file with both sections emptied, to compare the rest byte for byte. */
const stripKeys = (s: string) => s.replace(/^\s*- key: sb_.*\n/gm, '');

describe('renderKongApiKeys', () => {
  it('empty: the template is unchanged', () => {
    expect(renderKongApiKeys(template, NONE)).toBe(template);
  });

  it('N keys: each one line under its own marker, indented like the marker', () => {
    const out = renderKongApiKeys(template, { publishable: PUB, secret: SEC });
    expect(out).toContain(
      `      ### extra-publishable-keys\n      - key: ${PUB[0]}\n      - key: ${PUB[1]}\n  - username: service_role`,
    );
    expect(out).toContain(`      ### extra-secret-keys\n      - key: ${SEC[0]}\n`);
  });

  it('leaves the rest of the file byte-identical', () => {
    const out = renderKongApiKeys(template, { publishable: PUB, secret: SEC });
    expect(stripKeys(out)).toBe(template);
  });

  it('is idempotent, and replaces a section whole (removals included)', () => {
    const once = renderKongApiKeys(template, { publishable: PUB, secret: SEC });
    expect(renderKongApiKeys(once, { publishable: PUB, secret: SEC })).toBe(once);
    const fewer = renderKongApiKeys(once, { publishable: [PUB[1]!], secret: [] });
    expect(fewer).not.toContain(PUB[0]);
    expect(fewer).not.toContain(SEC[0]);
    expect(fewer).toContain(PUB[1]);
    expect(renderKongApiKeys(fewer, NONE)).toBe(template);
  });

  it.each([
    ['a quote', 'sb_secret_abc"def'],
    ['a newline', 'sb_secret_abc\n  - username: x'],
    ['a space', 'sb_secret_abc def'],
    ['no sb_ prefix', 'secret_abc'],
    ['the other type', 'sb_publishable_abc'],
  ])('rejects a malformed key (%s) without echoing it', (_n, bad) => {
    let message = '';
    try {
      renderKongApiKeys(template, { publishable: [], secret: [bad] });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/secret key #1 is not a valid secret key/);
    expect(message).not.toContain(bad);
  });

  it('rejects a file with a missing or repeated marker', () => {
    const missing = template.replace('### extra-secret-keys', '');
    expect(() => renderKongApiKeys(missing, NONE)).toThrow(/found 0/);
    const twice = template.replace(
      '### extra-secret-keys',
      '### extra-secret-keys\n      ### extra-secret-keys',
    );
    expect(() => renderKongApiKeys(twice, NONE)).toThrow(/found 2/);
  });
});

describe('kongTakesApiKeys', () => {
  it('true for the template, false for a config without the markers', () => {
    expect(kongTakesApiKeys(template)).toBe(true);
    expect(kongTakesApiKeys(template.replace('### extra-publishable-keys', ''))).toBe(false);
    expect(kongTakesApiKeys('')).toBe(false);
  });
});
