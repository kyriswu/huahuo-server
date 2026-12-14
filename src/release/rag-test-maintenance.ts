import type { ReleasePlan } from './plan.js';

export function isRagTestMaintenance(plan: ReleasePlan | undefined): boolean {
  return plan?.id === '20261214-rag-file-version-order' && plan.rollout?.mode === 'maintenance'
    && !plan.rollout.pendingPrerequisites?.length
    && plan.database.migrations.join(',') === '0046_kb_empty_plan_reason.sql,0047_rag_file_source_versions.sql'
    && plan.database.preflightSql === 'scripts/release/changes/20261214-rag-file-version-order/preflight-db.sql'
    && plan.compatibility.database === false && plan.compatibility.api && plan.compatibility.tasks
    && plan.compatibility.configuration;
}
