/**
 * Publishable and secret API keys (`sb_publishable_…`, `sb_secret_…`), shared
 * by the api (stores them) and the worker (writes them into the project's
 * gateway config).
 */
import { z } from 'zod';

export const API_KEY_TYPES = ['publishable', 'secret'] as const;
export type ApiKeyType = (typeof API_KEY_TYPES)[number];

/** Keys per project, both types together. */
export const MAX_API_KEYS = 20;

/** Every key we write into a gateway config matches this (the file is YAML). */
export const API_KEY_PATTERN = /^sb_(publishable|secret)_[A-Za-z0-9_-]+$/;

/** Studio's rules for a key name (CreateSecretAPIKeyDialog NAME_SCHEMA). */
export const ApiKeyNameSchema = z
  .string()
  .min(4, 'Name must be at least 4 characters')
  .max(64, "Name can't be more than 64 characters long")
  .regex(/^[a-z0-9_]+$/, 'Name can only contain lowercased letters, digits and underscore')
  .refine((v) => !/^[0-9]/.test(v), 'Name must not start with a digit')
  .refine(
    (v) => v !== 'anon' && v !== 'service_role',
    'Using "anon" or "service_role" for API key name is not possible',
  );

export const ApiKeyDescriptionSchema = z.string().max(256, "Description shouldn't be too long");

/** Payload of the API-keys apply job: no key material, the worker reads it from the database. */
export type ApiKeysApplyJobData = { ref: string };
