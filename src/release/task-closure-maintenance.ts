import type { ReleasePlan } from './plan.js';

export const taskClosureMaintenanceVersion = 70;

export function isTaskClosureTestMaintenance(plan: ReleasePlan | undefined): boolean {
  return plan?.id === '20261220-task-closure' && plan.rollout?.mode === 'maintenance'
    && !plan.rollout.pendingPrerequisites?.length && plan.database.migrations.length === 1
    && plan.database.migrations[0] === '0070_task_outbox_open_order.sql'
    && plan.database.preflightSql === 'scripts/release/changes/20261220-task-closure/preflight-db.sql'
    && plan.compatibility.database && plan.compatibility.api && !plan.compatibility.tasks && plan.compatibility.configuration;
}
