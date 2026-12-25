import { describe, expect, it } from 'vitest';
import {
  STUDIO_AUTH_CONFIG_DEFAULTS,
  UPSTREAM_AUTH_CONFIG_DEFAULTS,
} from '../../src/services/upstream-auth-config-defaults.js';

describe('UPSTREAM_AUTH_CONFIG_DEFAULTS', () => {
  it('happy: fills upstream-required keys, non-nullable ones with a real value', () => {
    expect(Object.keys(UPSTREAM_AUTH_CONFIG_DEFAULTS)).toHaveLength(230);
    expect(UPSTREAM_AUTH_CONFIG_DEFAULTS.api_max_request_duration).toBeNull();
    expect(UPSTREAM_AUTH_CONFIG_DEFAULTS.passkey_enabled).toBe(false);
    expect(UPSTREAM_AUTH_CONFIG_DEFAULTS.sms_otp_length).toBe(6);
  });

  it('happy: Studio gets one "edited" flag per mail subject and template', () => {
    const subjects = STUDIO_AUTH_CONFIG_DEFAULTS.MAILER_SUBJECTS_CUSTOM_CONTENTS as object;
    const templates = STUDIO_AUTH_CONFIG_DEFAULTS.MAILER_TEMPLATES_CUSTOM_CONTENTS as object;
    expect(Object.keys(subjects)).toHaveLength(13);
    expect(templates).toHaveProperty('MAILER_TEMPLATES_INVITE_CONTENT', false);
  });

  it('sad: never shadows a field supastack manages when spread under the stored config', () => {
    const stored = { jwt_exp: 3600, site_url: 'https://app.test', disable_signup: true };
    const merged = { ...UPSTREAM_AUTH_CONFIG_DEFAULTS, ...stored };
    expect(merged).toMatchObject(stored);
    for (const key of Object.keys(stored))
      expect(UPSTREAM_AUTH_CONFIG_DEFAULTS).not.toHaveProperty(key);
  });
});
