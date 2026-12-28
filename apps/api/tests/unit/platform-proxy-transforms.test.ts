import { describe, expect, it } from 'vitest';
import {
  backfillBucketName,
  injectAnalyticsProject,
  normalizeDeleteObjectsBody,
  normalizeObjectListBody,
  rewriteAnalyticsPath,
  rewriteBucketUpdateMethod,
  reshapeStorageActionResponse,
  rewriteStoragePath,
  storageObjectAction,
  suppressAnalyticsErrorToEmpty,
} from '../../src/routes/platform-proxy.js';

// ─── rewriteBucketUpdateMethod (feature 114 — Studio PATCH → storage-api PUT) ──

describe('rewriteBucketUpdateMethod', () => {
  it('rewrites PATCH on an individual bucket (buckets/:id) to PUT', () => {
    expect(rewriteBucketUpdateMethod('buckets/test', 'PATCH')).toBe('PUT');
    expect(rewriteBucketUpdateMethod('buckets/my-bucket', 'PATCH')).toBe('PUT');
  });
  it('leaves non-PATCH methods unchanged', () => {
    expect(rewriteBucketUpdateMethod('buckets/test', 'GET')).toBe('GET');
    expect(rewriteBucketUpdateMethod('buckets/test', 'DELETE')).toBe('DELETE');
  });
  it('does NOT rewrite the bucket-list path or object sub-paths', () => {
    expect(rewriteBucketUpdateMethod('buckets', 'PATCH')).toBe('PATCH');
    expect(rewriteBucketUpdateMethod('buckets/test/objects/list', 'PATCH')).toBe('PATCH');
    expect(rewriteBucketUpdateMethod('buckets/test/empty', 'PATCH')).toBe('PATCH');
  });
});

// ─── rewriteStoragePath ───────────────────────────────────────────────────────

describe('rewriteStoragePath', () => {
  it('rewrites list path: buckets/:b/objects/list → object/list/:b', () => {
    expect(rewriteStoragePath('buckets/test/objects/list')).toBe('object/list/test');
    expect(rewriteStoragePath('buckets/my-bucket/objects/list')).toBe('object/list/my-bucket');
  });

  it('rewrites object path: buckets/:b/objects/:key → object/:b/:key', () => {
    expect(rewriteStoragePath('buckets/test/objects/file.jpg')).toBe('object/test/file.jpg');
    expect(rewriteStoragePath('buckets/test/objects/dir/sub/img.png')).toBe(
      'object/test/dir/sub/img.png',
    );
  });

  it('rewrites upload root: buckets/:b/objects → object/:b', () => {
    expect(rewriteStoragePath('buckets/test/objects')).toBe('object/test');
  });

  it('rewrites bucket CRUD: buckets → bucket', () => {
    expect(rewriteStoragePath('buckets')).toBe('bucket');
    expect(rewriteStoragePath('buckets/test')).toBe('bucket/test');
  });

  it('does NOT match list if suffix has more segments after list', () => {
    // buckets/b/objects/list/extra is not a list call — falls to object match
    const result = rewriteStoragePath('buckets/b/objects/list/extra');
    expect(result).toBe('object/b/list/extra');
  });

  it('rewrites the cursor list: buckets/:b/objects/list-v2 → object/list-v2/:b', () => {
    expect(rewriteStoragePath('buckets/test/objects/list-v2')).toBe('object/list-v2/test');
  });
});

// ─── storageObjectAction (sign / sign-multi / copy / move) ────────────────────

describe('storageObjectAction', () => {
  it('sign: object path moves from the body into the URL, encoded per segment', () => {
    expect(
      storageObjectAction('buckets/b/objects/sign', { path: 'dir/a b#.txt', expiresIn: 60 }),
    ).toEqual({ path: 'object/sign/b/dir/a%20b%23.txt', body: { expiresIn: 60 } });
  });

  it('sign: forwards a transform, drops the download options from the request', () => {
    const out = storageObjectAction('buckets/b/objects/sign', {
      path: 'a.png',
      expiresIn: 60,
      options: { download: true, transform: { width: 10 } },
    });
    expect(out?.body).toEqual({ expiresIn: 60, transform: { width: 10 } });
  });

  it('sign-multi: Studio sends the list as `path`, storage-api reads `paths`', () => {
    expect(
      storageObjectAction('buckets/b/objects/sign-multi', { path: ['a', 'd/b'], expiresIn: 5 }),
    ).toEqual({ path: 'object/sign/b', body: { expiresIn: 5, paths: ['a', 'd/b'] } });
  });

  it('copy and move: bucket moves from the URL into the body', () => {
    for (const action of ['copy', 'move']) {
      expect(storageObjectAction(`buckets/b/objects/${action}`, { from: 'a', to: 'c' })).toEqual({
        path: `object/${action}`,
        body: { bucketId: 'b', sourceKey: 'a', destinationKey: 'c' },
      });
    }
  });

  it('sad: anything else is not an action (uploads, lists, a file named like one in a folder)', () => {
    for (const suffix of [
      'buckets/b/objects',
      'buckets/b/objects/list',
      'buckets/b/objects/list-v2',
      'buckets/b/objects/dir/sign',
      'buckets/b/objects/move/x',
      'buckets/b',
    ])
      expect(storageObjectAction(suffix, { path: 'a' }), suffix).toBeNull();
  });

  it('sad: a missing or non-object body never throws and never invents an object name', () => {
    expect(storageObjectAction('buckets/b/objects/sign', null)).toEqual({
      path: 'object/sign/b/',
      body: { expiresIn: undefined },
    });
    expect(storageObjectAction('buckets/b/objects/move', ['x'])?.body).toEqual({
      bucketId: 'b',
      sourceKey: undefined,
      destinationKey: undefined,
    });
  });
});

describe('reshapeStorageActionResponse', () => {
  const base = 'https://ref.example.test/storage/v1';

  it('sign: adds an absolute signedUrl and keeps what storage-api sent', () => {
    expect(
      reshapeStorageActionResponse('buckets/b/objects/sign', { path: 'a' }, base, {
        signedURL: '/object/sign/b/a?token=t',
      }),
    ).toEqual({
      signedURL: '/object/sign/b/a?token=t',
      signedUrl: `${base}/object/sign/b/a?token=t`,
    });
  });

  it('sign: a download request names the file on the URL', () => {
    const out = reshapeStorageActionResponse(
      'buckets/b/objects/sign',
      { options: { download: true, downloadName: 'my file.txt' } },
      base,
      { signedURL: '/object/sign/b/a?token=t' },
    ) as { signedUrl: string };
    expect(out.signedUrl).toBe(`${base}/object/sign/b/a?token=t&download=my%20file.txt`);
  });

  it('sign-multi: each item gets its URL; a failed item is left as it came', () => {
    expect(
      reshapeStorageActionResponse('buckets/b/objects/sign-multi', {}, base, [
        { path: 'a', error: null, signedURL: '/object/sign/b/a?token=t' },
        { path: 'gone', error: 'Either the object does not exist', signedURL: null },
      ]),
    ).toEqual([
      {
        path: 'a',
        error: null,
        signedURL: '/object/sign/b/a?token=t',
        signedUrl: `${base}/object/sign/b/a?token=t`,
      },
      { path: 'gone', error: 'Either the object does not exist', signedURL: null },
    ]);
  });

  it('copy: adds path from Key; move is untouched', () => {
    expect(
      reshapeStorageActionResponse('buckets/b/objects/copy', {}, base, { Key: 'b/c', Id: '1' }),
    ).toEqual({ Key: 'b/c', Id: '1', path: 'b/c' });
    const moved = { message: 'Successfully moved' };
    expect(reshapeStorageActionResponse('buckets/b/objects/move', {}, base, moved)).toBe(moved);
  });

  it('sad: an unexpected answer shape is passed through, not rewritten', () => {
    for (const json of [null, 'text', { message: 'no url here' }, [1, null]])
      expect(reshapeStorageActionResponse('buckets/b/objects/sign', {}, base, json)).toEqual(json);
    expect(reshapeStorageActionResponse('buckets/b/objects/sign-multi', {}, base, {})).toEqual({});
  });
});

// ─── rewriteAnalyticsPath (Logflare run-by-name route + idempotency) ──────────

describe('rewriteAnalyticsPath', () => {
  it('inserts query/ for endpoints/<name> (Studio shape)', () => {
    expect(rewriteAnalyticsPath('endpoints/logs.all')).toBe('endpoints/query/logs.all');
    expect(rewriteAnalyticsPath('endpoints/usage.api-requests-count')).toBe(
      'endpoints/query/usage.api-requests-count',
    );
  });

  it('is idempotent: endpoints/query/<name> stays single query/', () => {
    expect(rewriteAnalyticsPath('endpoints/query/logs.all')).toBe('endpoints/query/logs.all');
  });

  it('leaves non-endpoints/ analytics suffixes unchanged', () => {
    expect(rewriteAnalyticsPath('log-drains')).toBe('log-drains');
    expect(rewriteAnalyticsPath('')).toBe('');
  });
});

// ─── injectAnalyticsProject (self-hosted @project binding) ────────────────────

describe('injectAnalyticsProject', () => {
  it('appends project=default to an endpoint query with an existing querystring', () => {
    expect(injectAnalyticsProject('endpoints/query/logs.all', '?sql=SELECT%201')).toBe(
      '?sql=SELECT%201&project=default',
    );
  });

  it('adds project=default as the only param when there is no querystring', () => {
    expect(injectAnalyticsProject('endpoints/query/logs.all', '')).toBe('?project=default');
  });

  it('respects an explicit project (idempotent)', () => {
    expect(injectAnalyticsProject('endpoints/query/logs.all', '?project=myref&sql=x')).toBe(
      '?project=myref&sql=x',
    );
  });

  it('does NOT inject for non-endpoints/ analytics paths', () => {
    expect(injectAnalyticsProject('log-drains', '?token=abc')).toBe('?token=abc');
    expect(injectAnalyticsProject('log-drains', '')).toBe('');
  });
});

// ─── suppressAnalyticsErrorToEmpty (Cloud-only metric fallback) ───────────────

describe('suppressAnalyticsErrorToEmpty', () => {
  it('suppresses Cloud-only metric endpoints (degrade error → empty)', () => {
    for (const name of [
      'usage.api-counts',
      'usage.api-requests-count',
      'service-health',
      'auth.metrics',
      'functions.req-stats',
      'functions.combined-stats',
      'functions.resource-usage',
    ]) {
      expect(suppressAnalyticsErrorToEmpty(`endpoints/query/${name}`)).toBe(true);
    }
  });

  it('does NOT suppress the real log-query endpoints (errors surface)', () => {
    expect(suppressAnalyticsErrorToEmpty('endpoints/query/logs.all')).toBe(false);
    expect(suppressAnalyticsErrorToEmpty('endpoints/query/logs.all.otel')).toBe(false);
  });

  it('does NOT suppress non-endpoint analytics paths', () => {
    expect(suppressAnalyticsErrorToEmpty('log-drains')).toBe(false);
    expect(suppressAnalyticsErrorToEmpty('')).toBe(false);
  });
});

// ─── normalizeObjectListBody ──────────────────────────────────────────────────

describe('normalizeObjectListBody', () => {
  const listSuffix = 'buckets/test/objects/list';

  it('normalizes Studio IS_PLATFORM list body to storage-api shape', () => {
    const req = {
      method: 'POST',
      params: { '*': listSuffix },
      body: {
        path: 'my-folder/',
        options: {
          limit: 50,
          offset: 10,
          search: 'img',
          sortBy: { column: 'size', order: 'desc' },
        },
      },
    };
    normalizeObjectListBody(req);
    expect(req.body).toEqual({
      prefix: 'my-folder/',
      limit: 50,
      offset: 10,
      search: 'img',
      sortBy: { column: 'size', order: 'desc' },
    });
  });

  it('fills defaults when options are absent', () => {
    const req = {
      method: 'POST',
      params: { '*': listSuffix },
      body: { path: '' },
    };
    normalizeObjectListBody(req);
    expect(req.body).toEqual({
      prefix: '',
      limit: 100,
      offset: 0,
      search: '',
      sortBy: { column: 'name', order: 'asc' },
    });
  });

  it('leaves body untouched when already in prefix form', () => {
    const original = { prefix: 'dir/', limit: 20, offset: 0, search: '' };
    const req = { method: 'POST', params: { '*': listSuffix }, body: { ...original } };
    normalizeObjectListBody(req);
    expect(req.body).toEqual(original);
  });

  it('no-ops for non-POST methods', () => {
    const req = {
      method: 'GET',
      params: { '*': listSuffix },
      body: { path: 'folder/' },
    };
    normalizeObjectListBody(req);
    expect(req.body).toEqual({ path: 'folder/' });
  });

  it('no-ops for non-list suffixes', () => {
    const req = {
      method: 'POST',
      params: { '*': 'buckets/test/objects/file.jpg' },
      body: { anything: true },
    };
    normalizeObjectListBody(req);
    expect(req.body).toEqual({ anything: true });
  });

  it('no-ops when body is null', () => {
    const req = { method: 'POST', params: { '*': listSuffix }, body: null };
    normalizeObjectListBody(req);
    expect(req.body).toBeNull();
  });
});

// ─── normalizeDeleteObjectsBody ──────────────────────────────────────────────

describe('normalizeDeleteObjectsBody', () => {
  const deleteSuffix = 'buckets/test/objects';

  it('translates paths → prefixes (platform→storage-api shape)', () => {
    const req = {
      method: 'DELETE',
      params: { '*': deleteSuffix },
      body: { paths: ['/.emptyFolderPlaceholder', 'file.jpg'] },
    };
    normalizeDeleteObjectsBody(req);
    expect(req.body).toEqual({ prefixes: ['/.emptyFolderPlaceholder', 'file.jpg'] });
  });

  it('leaves body untouched when already using prefixes', () => {
    const original = { prefixes: ['file.jpg'] };
    const req = { method: 'DELETE', params: { '*': deleteSuffix }, body: { ...original } };
    normalizeDeleteObjectsBody(req);
    expect(req.body).toEqual(original);
  });

  it('no-ops for non-DELETE methods', () => {
    const req = { method: 'POST', params: { '*': deleteSuffix }, body: { paths: ['a'] } };
    normalizeDeleteObjectsBody(req);
    expect(req.body).toEqual({ paths: ['a'] });
  });

  it('no-ops for paths with trailing file (single object delete)', () => {
    const req = {
      method: 'DELETE',
      params: { '*': 'buckets/test/objects/file.jpg' },
      body: { paths: ['a'] },
    };
    normalizeDeleteObjectsBody(req);
    expect(req.body).toEqual({ paths: ['a'] });
  });

  it('no-ops when body is null', () => {
    const req = { method: 'DELETE', params: { '*': deleteSuffix }, body: null };
    normalizeDeleteObjectsBody(req);
    expect(req.body).toBeNull();
  });
});

// ─── backfillBucketName ───────────────────────────────────────────────────────

describe('backfillBucketName', () => {
  it('sets name from id when name is absent (Studio create-bucket shape)', () => {
    const req = {
      method: 'POST',
      params: { '*': 'buckets' },
      body: { id: 'my-bucket', type: 'STANDARD', public: true },
    };
    backfillBucketName(req);
    expect((req.body as Record<string, unknown>).name).toBe('my-bucket');
  });

  it('does not override an explicit name', () => {
    const req = {
      method: 'POST',
      params: { '*': 'buckets' },
      body: { id: 'an-id', name: 'explicit', public: false },
    };
    backfillBucketName(req);
    expect((req.body as Record<string, unknown>).name).toBe('explicit');
  });

  it('does not backfill on non-POST methods', () => {
    const req = {
      method: 'GET',
      params: { '*': 'buckets' },
      body: { id: 'x' },
    };
    backfillBucketName(req);
    expect((req.body as Record<string, unknown>).name).toBeUndefined();
  });

  it('does not backfill on non-bucket-root paths', () => {
    const req = {
      method: 'POST',
      params: { '*': 'buckets/test/objects' },
      body: { id: 'x' },
    };
    backfillBucketName(req);
    expect((req.body as Record<string, unknown>).name).toBeUndefined();
  });

  it('sets name from id when name is null', () => {
    const req = {
      method: 'POST',
      params: { '*': 'buckets' },
      body: { id: 'my-bucket', name: null },
    };
    backfillBucketName(req);
    expect((req.body as Record<string, unknown>).name).toBe('my-bucket');
  });
});
