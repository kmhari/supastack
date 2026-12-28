/**
 * The publishable/secret API keys in a project's gateway config
 * (`volumes/api/kong.yml`). Each key is one `- key: sb_…` credential line
 * directly under its marker (`### extra-publishable-keys` in the anon
 * consumer, `### extra-secret-keys` in service_role). Both sections are
 * rewritten whole from the stored keys, so writing the same keys twice gives
 * the same file. Nothing outside the two sections changes.
 */
import { API_KEY_PATTERN } from '@supastack/shared';

export const KONG_KEY_MARKERS = {
  publishable: '### extra-publishable-keys',
  secret: '### extra-secret-keys',
} as const;

export interface KongApiKeys {
  publishable: readonly string[];
  secret: readonly string[];
}

/** Whether a gateway config has the markers this module writes under. */
export function kongTakesApiKeys(kongYml: string): boolean {
  return Object.values(KONG_KEY_MARKERS).every(
    (m) => markerLines(kongYml.split('\n'), m).length === 1,
  );
}

function markerLines(lines: string[], marker: string): number[] {
  return lines.flatMap((l, i) => (l.trim() === marker ? [i] : []));
}

/**
 * `kongYml` with both sections set to `keys`. Throws, without echoing a key,
 * when a marker is missing or repeated, or a key is not `sb_<type>_…` of the
 * section's type.
 */
export function renderKongApiKeys(kongYml: string, keys: KongApiKeys): string {
  let lines = kongYml.split('\n');
  for (const type of ['publishable', 'secret'] as const) {
    keys[type].forEach((key, i) => {
      if (!API_KEY_PATTERN.test(key) || !key.startsWith(`sb_${type}_`)) {
        throw new Error(`kong api keys: ${type} key #${i + 1} is not a valid ${type} key`);
      }
    });
    const found = markerLines(lines, KONG_KEY_MARKERS[type]);
    if (found.length !== 1) {
      throw new Error(
        `kong api keys: expected one "${KONG_KEY_MARKERS[type]}" line, found ${found.length}`,
      );
    }
    const at = found[0]!;
    const indent = lines[at]!.slice(0, lines[at]!.indexOf('#'));
    let end = at + 1;
    while (end < lines.length && /^\s*- key: sb_/.test(lines[end]!)) end++;
    lines = [
      ...lines.slice(0, at + 1),
      ...keys[type].map((k) => `${indent}- key: ${k}`),
      ...lines.slice(end),
    ];
  }
  return lines.join('\n');
}
