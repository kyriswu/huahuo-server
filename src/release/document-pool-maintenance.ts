import type { ReleasePlan } from './plan.js';

export const documentPoolMaintenanceVersion = 58;

export function isDocumentPoolTestMaintenance(plan: ReleasePlan | undefined): boolean {
  return plan?.id === '20261216-document-single-pool' && plan.rollout?.mode === 'maintenance'
    && !plan.rollout.pendingPrerequisites?.length && plan.database.migrations.length === 1
    && plan.database.migrations[0] === '0058_document_ack_single_pool.sql'
    && plan.database.preflightSql === 'scripts/release/changes/20261216-document-single-pool/preflight-db.sql'
    && !plan.compatibility.database && plan.compatibility.api && !plan.compatibility.tasks && !plan.compatibility.configuration;
}
