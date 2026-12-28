/** Log volume control: what a project's vector forwards to its analytics. */
export const LOG_DEBUG_MODES = ['all', 'errors_only'] as const;
export type LogDebugMode = (typeof LOG_DEBUG_MODES)[number];
