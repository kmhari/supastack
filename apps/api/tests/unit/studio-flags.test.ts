import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { configCatConfig, STUDIO_FLAGS, studioFlagsRoutes } from '../../src/routes/studio-flags.js';

const URL = '/configcat/configuration-files/configcat-proxy/frontend-v2/config_v6.json';

async function buildApp() {
  const app = Fastify();
  await app.register(studioFlagsRoutes);
  return app;
}

describe('Studio flag config', () => {
  it('happy: serves every flag as a ConfigCat v6 setting, with no credentials', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `${URL}?sdk=ConfigCat-JS/a-9.5.1` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body.f).sort()).toEqual(Object.keys(STUDIO_FLAGS).sort());
    expect(body.f.etlEnableClickHousePrivateAlpha).toEqual({ t: 1, v: { s: 'all' } });
    expect(body.f.etlEnableSnowflakePrivateAlpha).toEqual({ t: 1, v: { s: '' } });
    expect(body.f.enablePasskeyAuth).toEqual({ t: 0, v: { b: false } });
    expect(body.f.enableTracesWaterfall).toEqual({ t: 0, v: { b: true } });
    expect(body.f.defaultToLineCharts).toEqual({ t: 0, v: { b: true } });
    await app.close();
  });

  it('happy: each value type maps to its ConfigCat setting type', () => {
    expect(configCatConfig({ a: true, b: 'all', c: 3, d: 0.5 }).f).toEqual({
      a: { t: 0, v: { b: true } },
      b: { t: 1, v: { s: 'all' } },
      c: { t: 2, v: { i: 3 } },
      d: { t: 3, v: { d: 0.5 } },
    });
  });

  it('sad: any other path under the proxy prefix is a 404, not a config', async () => {
    const app = await buildApp();
    const other = '/configcat/configuration-files/some-sdk-key/config_v6.json';
    expect((await app.inject({ method: 'GET', url: other })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: URL })).statusCode).toBe(404);
    await app.close();
  });
});
