import type { ReleasePlan } from './plan.js';

export const assetSourceMaintenanceVersion = 75;

export function isAssetSourceTestMaintenance(plan: ReleasePlan | undefined): boolean {
  return plan?.id === '20261221-asset-source-filter' && plan.rollout?.mode === 'maintenance'
    && !plan.rollout.pendingPrerequisites?.length && plan.database.migrations.length === 1
    && plan.database.migrations[0] === '0075_content_asset_source_recent.sql'
    && plan.database.preflightSql === 'scripts/release/changes/20261221-asset-source-filter/preflight-db.sql'
    && plan.database.verifySql === 'scripts/release/changes/20261221-asset-source-filter/verify-db.sql'
    && plan.compatibility.database && !plan.compatibility.api && !plan.compatibility.tasks && plan.compatibility.configuration;
}
