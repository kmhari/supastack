import { Queue, Worker, type QueueOptions, type WorkerOptions } from 'bullmq';
import { Redis } from 'ioredis';
import {
  logger,
  QUEUES,
  type ReplicationJobData,
  type SigningKeysApplyJobData,
  type ApiKeysApplyJobData,
} from '@supastack/shared';
import { handleApiKeysApply } from './jobs/api-keys-apply.js';
import { handleCaddyReload } from './jobs/caddy-reload.js';
import { handleProvision } from './jobs/provision.js';
import { handleLifecycle, type LifecycleAction } from './jobs/lifecycle.js';
import { handleBackup } from './jobs/backup.js';
import { handleBackupSchedulerTick } from './jobs/backup-scheduler.js';
import { handleHealthReconciler } from './jobs/health-reconciler.js';
import { handlePgEdgeCertIssue } from './jobs/pg-edge-cert-issue.js';
import { handlePoolerReconciler, type PoolerReconcilerJob } from './jobs/pooler-reconciler.js';
import { handleVaultEnable, type VaultEnableJobData } from './jobs/vault-enable-job.js';
import { handleCleanupOauthCodes } from './jobs/cleanup-oauth-codes.js';
import { handleCleanupOauthRefresh } from './jobs/cleanup-oauth-refresh.js';
import { handleRestore, handleRestoreGc } from './jobs/restore.js';
import { handleObserver } from './jobs/observer.js';
import { handleReplication } from './jobs/replication.js';
import { handleWebhookDeliveryTick } from './jobs/webhook-delivery.js';
import { handleSigningKeysApply } from './jobs/signing-keys-apply.js';

const REDIS_URL = process.env.REDIS_URL!;

function ioredisConnection(): Redis {
  return new Redis(REDIS_URL, { maxRetriesPerRequest: null });
}

function queueOpts(): QueueOptions {
  return { connection: ioredisConnection() };
}
function workerOpts(): WorkerOptions {
  return { connection: ioredisConnection(), concurrency: 1 };
}

// Queue names are the single source of truth in @supastack/shared (QUEUES).
// Re-exported so the worker's other modules can keep importing from './queues.js'.
export { QUEUES };

export interface Queues {
  provision: Queue;
  lifecycle: Queue;
  backup: Queue;
  backupScheduler: Queue;
  caddyReload: Queue;
  healthReconciler: Queue;
  pgEdgeCertIssue: Queue;
  poolerReconciler: Queue;
  vaultEnable: Queue;
  cleanupOauthCodes: Queue;
  cleanupOauthRefresh: Queue;
  restore: Queue;
  restoreGc: Queue;
  observer: Queue;
  webhookDelivery: Queue;
}

export function connectQueues(): Queues {
  return {
    provision: new Queue(QUEUES.provision, queueOpts()),
    lifecycle: new Queue(QUEUES.lifecycle, queueOpts()),
    backup: new Queue(QUEUES.backup, queueOpts()),
    backupScheduler: new Queue(QUEUES.backupScheduler, queueOpts()),
    caddyReload: new Queue(QUEUES.caddyReload, queueOpts()),
    healthReconciler: new Queue(QUEUES.healthReconciler, queueOpts()),
    pgEdgeCertIssue: new Queue(QUEUES.pgEdgeCertIssue, queueOpts()),
    poolerReconciler: new Queue(QUEUES.poolerReconciler, queueOpts()),
    vaultEnable: new Queue(QUEUES.vaultEnable, queueOpts()),
    cleanupOauthCodes: new Queue(QUEUES.cleanupOauthCodes, queueOpts()),
    cleanupOauthRefresh: new Queue(QUEUES.cleanupOauthRefresh, queueOpts()),
    restore: new Queue(QUEUES.restore, queueOpts()),
    restoreGc: new Queue(QUEUES.restoreGc, queueOpts()),
    observer: new Queue(QUEUES.observer, queueOpts()),
    webhookDelivery: new Queue(QUEUES.webhookDelivery, queueOpts()),
  };
}

export interface WorkersHandle {
  workers: Worker[];
}

/**
 * Start all BullMQ workers. Phase 2 only wires up the caddy-reload job —
 * provision/lifecycle/backup workers land in Phase 3/5.
 */
export function startWorkers(): WorkersHandle {
  const workers: Worker[] = [
    new Worker(QUEUES.caddyReload, async () => handleCaddyReload(), workerOpts()),
    new Worker(
      QUEUES.provision,
      async (job) => handleProvision(job.data as { ref: string }),
      workerOpts(),
    ),
    new Worker(
      QUEUES.lifecycle,
      async (job) => {
        const action = job.name as LifecycleAction;
        await handleLifecycle(
          action,
          job.data as { ref: string; supabaseVersion?: string; backupFirst?: boolean },
        );
      },
      workerOpts(),
    ),
    new Worker(
      QUEUES.backup,
      async (job) => handleBackup(job.data as { ref: string; kind: 'manual' | 'auto' }),
      workerOpts(),
    ),
    new Worker(QUEUES.backupScheduler, async () => handleBackupSchedulerTick(), workerOpts()),
    new Worker(QUEUES.healthReconciler, async () => handleHealthReconciler(), workerOpts()),
    new Worker(
      QUEUES.pgEdgeCertIssue,
      async (job) => handlePgEdgeCertIssue(job.data as { ref: string }),
      { ...workerOpts(), concurrency: 2 },
    ),
    new Worker(
      QUEUES.poolerReconciler,
      async (job) => handlePoolerReconciler(job.data as PoolerReconcilerJob),
      workerOpts(),
    ),
    new Worker(
      QUEUES.vaultEnable,
      async (job) => handleVaultEnable(job.data as VaultEnableJobData),
      { ...workerOpts(), concurrency: 5 },
    ),
    new Worker(QUEUES.cleanupOauthCodes, async () => handleCleanupOauthCodes(), workerOpts()),
    new Worker(QUEUES.cleanupOauthRefresh, async () => handleCleanupOauthRefresh(), workerOpts()),
    new Worker(
      QUEUES.restore,
      async (job) => handleRestore(job.data as { restore_job_id: string }),
      workerOpts(),
    ),
    new Worker(
      QUEUES.restoreGc,
      async (job) => handleRestoreGc(job.data as { restore_job_id: string }),
      workerOpts(),
    ),
    new Worker(QUEUES.observer, async () => handleObserver(), workerOpts()),
    // one at a time: a stop must not overtake the start queued before it
    new Worker(
      QUEUES.replication,
      async (job) => handleReplication(job.data as ReplicationJobData),
      workerOpts(),
    ),
    new Worker(QUEUES.webhookDelivery, async () => handleWebhookDeliveryTick(), workerOpts()),
    new Worker(
      QUEUES.signingKeysApply,
      async (job) => handleSigningKeysApply(job.data as SigningKeysApplyJobData),
      workerOpts(),
    ),
    new Worker(
      QUEUES.apiKeysApply,
      async (job) => handleApiKeysApply(job.data as ApiKeysApplyJobData),
      workerOpts(),
    ),
  ];
  for (const w of workers) {
    w.on('failed', (job, err) => {
      logger.error({ job: job?.id, queue: w.name, err }, 'job failed');
    });
    w.on('error', (err) => {
      logger.error({ queue: w.name, err }, 'worker error');
    });
  }
  return { workers };
}

export async function stopWorkers(handle: WorkersHandle): Promise<void> {
  await Promise.all(handle.workers.map((w) => w.close()));
}
