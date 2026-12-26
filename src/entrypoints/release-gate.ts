import { isAutomaticReleaseReady, readDatabasePreflight, readReleasePlan } from '../release/plan.js';
import { isDocumentPoolTestMaintenance } from '../release/document-pool-maintenance.js';
import { isRagTestMaintenance } from '../release/rag-test-maintenance.js';
import { isGraphSemanticTestMaintenance } from '../release/graph-semantic-maintenance.js';
import { isSharedFileTestMaintenance } from '../release/shared-file-maintenance.js';
import { isTaskClosureTestMaintenance } from '../release/task-closure-maintenance.js';
import { isAssetSourceTestMaintenance } from '../release/asset-source-maintenance.js';
import { isHomeCreatedOrderTestMaintenance } from '../release/home-created-order-maintenance.js';
import { isTestQueueMaintenance } from '../release/queue-maintenance.js';
import { reviewReleaseConfiguration, checkReleaseConfigurationAssertions, checkReleaseExternal, checkReleaseHistory, checkReleaseRuntime, runDatabaseAssertions, verifyReleaseDatabase } from '../release/gates.js';
import type { Role } from '../config/config.js';

const mode = process.argv[2];
try {
  if (process.argv.length !== 3 || !['config', 'db-preflight', 'maintenance-baseline', 'db-verify', 'runtime', 'external'].includes(mode ?? '')) throw new Error('RELEASE_GATE_INVALID');
  const role = process.env.SERVICE_ROLE as Role;
  if (!['api-server', 'admin', 'worker', 'scheduler', 'migrate'].includes(role)) throw new Error('RELEASE_ROLE_INVALID');
  const plan = await readReleasePlan();
  // These modes only inspect a candidate. The deployment controller must still
  // enforce compatibility before any migration or replacement of running roles.
  const config = reviewReleaseConfiguration(plan, role);
  let result: unknown = {};
  if (mode === 'config') {
    const { checkCount } = await checkReleaseConfigurationAssertions(plan, role);
    result = { checkCount };
  } else if (mode === 'db-preflight') {
    if (role !== 'migrate') throw new Error('RELEASE_MIGRATOR_REQUIRED');
    result = await checkReleaseHistory(config, plan);
  } else if (mode === 'maintenance-baseline') {
    const membership = plan.id === '20261210-independent-membership-redemption' && plan.rollout?.mode === 'maintenance';
    const hasPlanBaseline = isRagTestMaintenance(plan) || isTestQueueMaintenance(plan) || isDocumentPoolTestMaintenance(plan)
      || isSharedFileTestMaintenance(plan) || isGraphSemanticTestMaintenance(plan) || isTaskClosureTestMaintenance(plan)
      || isHomeCreatedOrderTestMaintenance(plan) || isAssetSourceTestMaintenance(plan);
    if (role !== 'migrate' || config.appEnv !== 'test' || (!membership && !hasPlanBaseline)) throw new Error('RELEASE_MAINTENANCE_NOT_VERIFIED');
    result = await checkReleaseHistory(config, plan, undefined, false);
    const baseline = hasPlanBaseline ? await readDatabasePreflight(plan) : `SELECT 'membership_baseline' AS check_name, to_regclass('public.member') IS NOT NULL
      AND to_regclass('public.recorder_redemption_codes') IS NOT NULL
      AND to_regclass('public.membership_grants') IS NULL AND to_regclass('public.redemption_codes') IS NULL AS ok`;
    if (!baseline) throw new Error('RELEASE_MAINTENANCE_NOT_VERIFIED');
    await runDatabaseAssertions(config, baseline);
  } else if (mode === 'db-verify') result = await verifyReleaseDatabase(config, plan);
  else if (mode === 'runtime') result = await checkReleaseRuntime(config);
  else if (mode === 'external') {
    if (role !== 'api-server') throw new Error('RELEASE_API_ROLE_REQUIRED');
    result = await checkReleaseExternal(plan);
  }
  console.log(JSON.stringify({ status: 'passed', stage: mode, role,
    automaticReleaseReady: isAutomaticReleaseReady(plan), result }));
} catch (error) {
  const code = error instanceof Error && /^(?:RELEASE_|MIGRATION_|DATABASE_|INVALID_CONFIG:)[A-Z0-9_:]+$/.test(error.message) ? error.message : 'RELEASE_GATE_FAILED';
  console.error(JSON.stringify({ status: 'failed', code })); process.exitCode = 1;
}
