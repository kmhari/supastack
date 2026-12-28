/**
 * Replication pipelines in the control-plane database, and the queue that
 * hands container work to the worker. The api never starts a container.
 */
import { randomBytes } from 'node:crypto';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '@supastack/db';
import { decryptJson, encryptJson, loadMasterKey } from '@supastack/crypto';
import { QUEUES, REPLICATION_SECRET_FIELDS, type ReplicationJobData } from '@supastack/shared';

type Json = Record<string, unknown>;
export type Destination = typeof schema.replicationDestinations.$inferSelect;
export type Pipeline = typeof schema.replicationPipelines.$inferSelect;

let _queue: Queue | null = null;
export async function enqueueReplication(data: ReplicationJobData): Promise<void> {
  if (!_queue) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('REDIS_URL not set');
    _queue = new Queue(QUEUES.replication, {
      connection: new Redis(url, { maxRetriesPerRequest: null }),
    });
  }
  await _queue.add(data.action, data, { removeOnComplete: 50, removeOnFail: 50 });
}

/**
 * Split `{ <type>: {...} }` into the part that is stored in the clear and the
 * secret fields. Returns null for anything but exactly one known type.
 */
export function splitDestinationConfig(
  input: unknown,
): { type: string; config: Json; secrets: Json } | null {
  if (!input || typeof input !== 'object') return null;
  const keys = Object.keys(input);
  const type = keys[0];
  const secretFields = type ? REPLICATION_SECRET_FIELDS[type] : undefined;
  const body = type ? (input as Json)[type] : undefined;
  if (keys.length !== 1 || !type || !secretFields || !body || typeof body !== 'object') return null;
  const config: Json = {};
  const secrets: Json = {};
  for (const [key, value] of Object.entries(body)) {
    if (secretFields.includes(key)) {
      // Studio sends nothing for a secret the user left unchanged
      if (value !== undefined && value !== null && value !== '') secrets[key] = value;
    } else config[key] = value;
  }
  return { type, config: { [type]: config }, secrets: { [type]: secrets } };
}

const encryptSecrets = (secrets: Json) => encryptJson(secrets, loadMasterKey());

export async function instanceOrg(ref: string): Promise<string | null> {
  const [row] = await db()
    .select({ orgId: schema.supabaseInstances.orgId })
    .from(schema.supabaseInstances)
    .where(eq(schema.supabaseInstances.ref, ref))
    .limit(1);
  return row?.orgId ?? null;
}

export async function getSource(ref: string) {
  const [row] = await db()
    .select()
    .from(schema.replicationSources)
    .where(eq(schema.replicationSources.instanceRef, ref))
    .limit(1);
  return row ?? null;
}

export async function enableSource(ref: string) {
  await db().insert(schema.replicationSources).values({ instanceRef: ref }).onConflictDoNothing();
  return (await getSource(ref))!;
}

export async function disableSource(ref: string): Promise<void> {
  await db()
    .delete(schema.replicationSources)
    .where(eq(schema.replicationSources.instanceRef, ref));
}

export function listDestinations(ref: string): Promise<Destination[]> {
  return db()
    .select()
    .from(schema.replicationDestinations)
    .where(eq(schema.replicationDestinations.instanceRef, ref));
}

export function listPipelines(ref: string): Promise<Pipeline[]> {
  return db()
    .select()
    .from(schema.replicationPipelines)
    .where(eq(schema.replicationPipelines.instanceRef, ref));
}

/** Scoped to the project: an id from another project reads as not found. */
export async function getPipeline(ref: string, id: string): Promise<Pipeline | null> {
  const [row] = await db()
    .select()
    .from(schema.replicationPipelines)
    .where(
      and(eq(schema.replicationPipelines.id, id), eq(schema.replicationPipelines.instanceRef, ref)),
    )
    .limit(1);
  return row ?? null;
}

export async function getDestination(ref: string, id: number): Promise<Destination | null> {
  const [row] = await db()
    .select()
    .from(schema.replicationDestinations)
    .where(
      and(
        eq(schema.replicationDestinations.id, id),
        eq(schema.replicationDestinations.instanceRef, ref),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function createDestinationPipeline(input: {
  ref: string;
  name: string;
  destination: { config: Json; secrets: Json };
  pipelineConfig: Json;
}): Promise<{ destinationId: number; pipelineId: string }> {
  return db().transaction(async (tx) => {
    const [destination] = await tx
      .insert(schema.replicationDestinations)
      .values({
        instanceRef: input.ref,
        name: input.name,
        config: input.destination.config,
        encryptedSecrets: encryptSecrets(input.destination.secrets),
      })
      .returning({ id: schema.replicationDestinations.id });
    // hex: lowercase letters and digits only, as the slot name requires
    const pipelineId = randomBytes(6).toString('hex');
    await tx.insert(schema.replicationPipelines).values({
      id: pipelineId,
      instanceRef: input.ref,
      destinationId: destination!.id,
      config: input.pipelineConfig,
    });
    return { destinationId: destination!.id, pipelineId };
  });
}

export async function updateDestinationPipeline(input: {
  destination: Destination;
  pipelineId: string;
  name: string;
  next: { type: string; config: Json; secrets: Json };
  pipelineConfig: Json;
}): Promise<void> {
  const { destination, next } = input;
  // a secret that was not sent again keeps its stored value
  const stored = destination.encryptedSecrets
    ? decryptJson<Json>(destination.encryptedSecrets, loadMasterKey())
    : {};
  const secrets = {
    [next.type]: {
      ...(stored[next.type] as Json | undefined),
      ...(next.secrets[next.type] as Json),
    },
  };
  const now = new Date();
  await db().transaction(async (tx) => {
    await tx
      .update(schema.replicationDestinations)
      .set({
        name: input.name,
        config: next.config,
        encryptedSecrets: encryptSecrets(secrets),
        updatedAt: now,
      })
      .where(eq(schema.replicationDestinations.id, destination.id));
    await tx
      .update(schema.replicationPipelines)
      .set({ config: input.pipelineConfig, updatedAt: now })
      .where(eq(schema.replicationPipelines.id, input.pipelineId));
  });
}

export async function setDesiredState(id: string, desiredState: 'started' | 'stopped') {
  await db()
    .update(schema.replicationPipelines)
    .set({ desiredState, lastError: null, updatedAt: new Date() })
    .where(eq(schema.replicationPipelines.id, id));
}

/** Deletes the pipeline, and its destination when no other pipeline uses it. */
export async function deletePipeline(pipeline: Pipeline): Promise<{ destinationDeleted: boolean }> {
  return db().transaction(async (tx) => {
    await tx
      .delete(schema.replicationPipelines)
      .where(eq(schema.replicationPipelines.id, pipeline.id));
    const others = await tx
      .select({ id: schema.replicationPipelines.id })
      .from(schema.replicationPipelines)
      .where(eq(schema.replicationPipelines.destinationId, pipeline.destinationId))
      .limit(1);
    if (others.length > 0) return { destinationDeleted: false };
    await tx
      .delete(schema.replicationDestinations)
      .where(eq(schema.replicationDestinations.id, pipeline.destinationId));
    return { destinationDeleted: true };
  });
}

export async function audit(actorUserId: string, action: string, ref: string, payload: Json) {
  await db()
    .insert(schema.auditLog)
    .values({ actorUserId, action, targetKind: 'instance', targetId: ref, payload });
}
