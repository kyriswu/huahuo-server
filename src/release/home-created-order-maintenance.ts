import type { ReleasePlan } from './plan.js';

export const homeCreatedOrderMaintenanceVersion = 73;

export function isHomeCreatedOrderTestMaintenance(plan: ReleasePlan | undefined): boolean {
  return plan?.id === '20261221-home-created-order' && plan.rollout?.mode === 'maintenance'
    && !plan.rollout.pendingPrerequisites?.length && plan.database.migrations.length === 1
    && plan.database.migrations[0] === '0073_content_asset_kind_recent.sql'
    && plan.database.preflightSql === 'scripts/release/changes/20261221-home-created-order/preflight-db.sql'
    && plan.compatibility.database && !plan.compatibility.api && !plan.compatibility.tasks && plan.compatibility.configuration;
}
