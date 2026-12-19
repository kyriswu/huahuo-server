import type { ReleasePlan } from './plan.js';

export const graphSemanticMaintenanceVersion = 66;

export function isGraphSemanticTestMaintenance(plan: ReleasePlan | undefined): boolean {
  return plan?.id === '20261219-graph-semantic-slots' && plan.rollout?.mode === 'maintenance'
    && !plan.rollout.pendingPrerequisites?.length && plan.database.migrations.length === 1
    && plan.database.migrations[0] === '0066_asset_graph_semantics.sql'
    && plan.database.preflightSql === 'scripts/release/changes/20261219-graph-semantic-slots/preflight-db.sql'
    && !plan.compatibility.database && plan.compatibility.api && !plan.compatibility.tasks && plan.compatibility.configuration;
}
