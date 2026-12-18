import type { ReleasePlan } from './plan.js';

export const sharedFileMaintenanceVersion = 65;

export function isSharedFileTestMaintenance(plan: ReleasePlan | undefined): boolean {
  return plan?.id === '20261219-shared-file-documents' && plan.rollout?.mode === 'maintenance'
    && !plan.rollout.pendingPrerequisites?.length && plan.database.migrations.length === 1
    && plan.database.migrations[0] === '0065_shared_file_documents.sql'
    && plan.database.preflightSql === 'scripts/release/changes/20261219-shared-file-documents/preflight-db.sql'
    && !plan.compatibility.database && !plan.compatibility.api && !plan.compatibility.tasks && plan.compatibility.configuration;
}
