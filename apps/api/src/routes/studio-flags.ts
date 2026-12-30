/**
 * Studio feature flags.
 *
 * Studio reads its feature flags from ConfigCat. With no ConfigCat client the
 * flag store is empty and `useFlag()` answers false for everything, which is
 * how every flag-gated screen stays dark on a self-hosted install. Studio also
 * accepts a ConfigCat *proxy* URL (packages/common/configcat.ts), and the SDK
 * then fetches one static file from it:
 *
 *   GET {proxy}/configuration-files/configcat-proxy/frontend-v2/config_v6.json
 *
 * The platform Studio image is built with that proxy URL pointing here, so
 * this route is the whole flag service: STUDIO_FLAGS below is what Studio sees.
 * A flag that is not listed still reads as false.
 *
 * Public on purpose: the SDK sends no credentials, and the values are the
 * same for every visitor.
 */
import type { FastifyPluginAsync } from 'fastify';

type FlagValue = boolean | string | number;

/**
 * Every flag upstream Studio reads (fork 4f6f6e81ae), all off. Once the flag store
 * is non-empty Studio logs a console error per unknown key, so list a flag here
 * even when it stays off. Regenerate after a Studio sync: grep the fork for
 * `useFlag(` and `getStringArrayFlag(`.
 */
const OFF_FLAGS = [
  'ConfigDrift',
  'McpElicitURLMode',
  'adminStudioLink',
  'aikidoDashboardIntegrationEnabled',
  'allowDataBranching',
  'analyticsBucketsTableCreation',
  'appearanceSpotColor',
  'auditLogsLogDrain',
  'authOverviewPage',
  'clockSkewBanner',
  'collationUpgradeUxOrgs',
  'compute',
  'customDomainsDisabledDueToQuota',
  'dashboardPreferences',
  'databaseLogsConfiguration',
  'defaultRegionRestrictedPool',
  'devToolbarDefaultOn',
  'disableAssistantPrompts',
  'disableLegacyJwtSecretRotation',
  'disableOrioleProjectCreation',
  'disableProjectCreationAndUpdate',
  'disableProjectRestarts',
  'disableProjectTransfer',
  'disableProjectUpgrade',
  'dopplerDashboardIntegrationEnabled',
  'edgeFunctionsRequestMetrics',
  'enableAccountPassword',
  'enableAccountRecoveryInterstitial',
  'enableAccountSecuritySuggestion',
  'enableDashboardRestoreFailedRecovery',
  'enablePasskeyAuth',
  'enableScopedOAuthConsent',
  'enableScopedOAuthManage',
  'enableScopedOAuthPublish',
  'enableV3DiskModification',
  'explorer',
  'freeTierGeneralRegionEnrollment',
  'freeTierGeneralRegionSelection',
  'grafanaDashboardIntegrationEnabled',
  'healthAdvisorInHomepage',
  'improvedUserSearch',
  'issuesInbox',
  'jitDbAccess',
  'logsSavedViews',
  'newHomepageUsageDeltas',
  'newProjectInternalOnlyConfiguration',
  'observabilityOverview',
  'ongoingIncident',
  'orgsAllowedToUseV3AdvancedDeployment',
  'previewMarketplaceListingsEnabled',
  'privateApps',
  'privatelinkReadReplica',
  'projectCreationRestrictedRegions',
  'projectNeedsSecuring',
  'resendDashboardIntegrationEnabled',
  'showApiKeysLastUsed',
  'showDiskIOBurstBalanceChart',
  'showMemoryCommitmentChart',
  'showMultigresLogs',
  'showNoticeBanner',
  'showPostgresUpgradeLogs',
  'simplifiedSupportForm',
  'sqlEditorLogsSource',
  'sqlEditorManualSaveForced',
  'storageVersioningPrivateAlpha',
  'supportAssistantFollowUp',
  'syslogLogDrain',
  'textConfirmationModalClickToCopy',
] as const;

/**
 * Turn a flag on only when the api serves what the screen behind it calls.
 * The Pipelines flags take a comma-separated list of organization slugs, or
 * `all`; empty means nobody.
 */
export const STUDIO_FLAGS: Readonly<Record<string, FlagValue>> = {
  ...Object.fromEntries(OFF_FLAGS.map((key) => [key, false])),
  // read with a string default; `none` is Studio's own "empty list" value
  warehouse: 'none',
  // display only: no api call behind them
  defaultToLineCharts: true,
  showMemoryCommitmentRiskZones: true,
  // offers the wizard under Feature previews; it calls the same replication routes
  pipelineCreationWizard: true,
  // GoTrue serves it (GOTRUE_MFA_RECOVERY_CODES_* in infra/docker-compose.yml)
  enableAuthRecoveryCodes: true,
  // served by routes/platform-webhooks.ts; users still opt in under Feature previews
  platformWebhooks: true,
  // served by routes/v2-advisors.ts
  healthAdvisor: true,
  // scoped access tokens: /platform/profile/scoped-access-tokens, held to their
  // limits by plugins/rbac.ts; the form's endpoint list comes from routes/permission-specs.ts
  scopedPAT: true,
  // served by routes/platform-telemetry.ts; users still opt in to the Trace tab under
  // Feature previews. otelUnifiedLogs is Studio's default, stated because the tab needs it.
  enableTracesWaterfall: true,
  otelUnifiedLogs: true,
  // the per-service log pages, Logs Explorer and reports send ClickHouse SQL to the
  // same logs.all.otel route instead of BigQuery SQL to Logflare
  otelLegacyLogs: true,
  otelReports: true,
  // served by routes/platform-log-settings.ts; users still opt in under Feature previews
  enableLogVolumeControls: true,
  // served by routes/platform-replication.ts
  etlEnableBigQueryPrivateAlpha: 'all',
  etlEnableClickHousePrivateAlpha: 'all',
  // off until their settings are mapped onto the replicator's and tried
  etlEnableDucklakePrivateAlpha: '',
  etlEnableSnowflakePrivateAlpha: '',
};

/** ConfigCat config JSON v6: setting type 0 boolean, 1 string, 2 integer, 3 double. */
export function configCatConfig(flags: Readonly<Record<string, FlagValue>>) {
  const setting = (value: FlagValue) => {
    if (typeof value === 'boolean') return { t: 0, v: { b: value } };
    if (typeof value === 'string') return { t: 1, v: { s: value } };
    return Number.isInteger(value) ? { t: 2, v: { i: value } } : { t: 3, v: { d: value } };
  };
  return {
    // r: 0 = never redirect the SDK to another ConfigCat data centre
    p: { r: 0 },
    f: Object.fromEntries(Object.entries(flags).map(([key, value]) => [key, setting(value)])),
  };
}

export const studioFlagsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/configcat/configuration-files/configcat-proxy/frontend-v2/config_v6.json',
    async (_req, reply) => reply.send(configCatConfig(STUDIO_FLAGS)),
  );
};
