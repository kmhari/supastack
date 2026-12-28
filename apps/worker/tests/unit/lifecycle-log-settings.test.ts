import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const REF = 'abcdefghijklmnopqrst';
const h = vi.hoisted(() => ({
  row: null as null | { status: string; logDebugMode: 'all' | 'errors_only' },
  composeRestartService: vi.fn(),
  setVectorLogVolume: vi.fn(),
}));

vi.mock('@supastack/db', () => ({
  db: () => ({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => (h.row ? [h.row] : []) }) }),
    }),
  }),
  schema: { supabaseInstances: {} },
  releasePortsForInstance: vi.fn(),
}));
vi.mock('@supastack/docker-control', () => ({
  composeRestartService: h.composeRestartService,
  setVectorLogVolume: h.setVectorLogVolume,
}));
vi.mock('../../src/jobs/replication.js', () => ({ stopAllReplication: vi.fn() }));
vi.mock('../../src/jobs/backup-enqueue.js', () => ({ enqueueBackup: vi.fn() }));

let file: string;
let handleLifecycle: typeof import('../../src/jobs/lifecycle.js').handleLifecycle;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  const dir = await mkdtemp(path.join(tmpdir(), 'log-settings-'));
  process.env.INSTANCES_DIR = dir;
  file = path.join(dir, REF, 'volumes/logs/vector.yml');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'original');
  h.setVectorLogVolume.mockImplementation((content: string, mode: string) =>
    mode === 'errors_only' ? `${content}+filter` : content.replace('+filter', ''),
  );
  ({ handleLifecycle } = await import('../../src/jobs/lifecycle.js'));
});

describe('log-settings lifecycle job', () => {
  it('happy: a running project gets the new file and a vector restart, nothing else', async () => {
    h.row = { status: 'running', logDebugMode: 'errors_only' };
    await handleLifecycle('log-settings', { ref: REF });
    expect(await readFile(file, 'utf8')).toBe('original+filter');
    expect(h.composeRestartService).toHaveBeenCalledTimes(1);
    expect(h.composeRestartService.mock.calls[0]![1]).toBe('vector');
    expect(h.composeRestartService.mock.calls[0]![0].projectName).toBe(`supastack-${REF}`);
  });

  it('happy: a paused project gets the file and no restart', async () => {
    h.row = { status: 'paused', logDebugMode: 'errors_only' };
    await handleLifecycle('log-settings', { ref: REF });
    expect(await readFile(file, 'utf8')).toBe('original+filter');
    expect(h.composeRestartService).not.toHaveBeenCalled();
  });

  it('happy: a file that already matches is not rewritten and vector keeps running', async () => {
    h.row = { status: 'running', logDebugMode: 'all' };
    await handleLifecycle('log-settings', { ref: REF });
    expect(await readFile(file, 'utf8')).toBe('original');
    expect(h.composeRestartService).not.toHaveBeenCalled();
  });

  it('sad: a deleted project is a no-op', async () => {
    h.row = null;
    await handleLifecycle('log-settings', { ref: REF });
    expect(h.setVectorLogVolume).not.toHaveBeenCalled();
  });

  it('sad: a config the switch refuses fails the job and leaves the file and vector alone', async () => {
    h.row = { status: 'running', logDebugMode: 'errors_only' };
    h.setVectorLogVolume.mockImplementation(() => {
      throw new Error('anchor not found');
    });
    await expect(handleLifecycle('log-settings', { ref: REF })).rejects.toThrow(/anchor/);
    expect(await readFile(file, 'utf8')).toBe('original');
    expect(h.composeRestartService).not.toHaveBeenCalled();
  });
});
