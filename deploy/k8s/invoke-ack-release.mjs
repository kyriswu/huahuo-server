import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { $OpenApiUtil } from '@alicloud/openapi-core';
import { RetryOptions, RuntimeOptions } from '@darabonba/typescript';

const REGION = 'cn-beijing';
const TOTAL_TIMEOUT_MS = 87 * 60_000;
const POLL_INTERVAL_MS = 5_000;
const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const BUILD_REASONS = new Set(['apt', 'pip', 'python-base', 'model', 'acr-push', 'digest', 'other']);
const SERVER_STAGES = {
  setup: 'Node01 发布初始化失败',
  registry: '请核对 Node01 的北京 ACR 内网镜像仓库地址',
  source: 'Node01 未能确认待发布提交',
  credentials: 'Node01 更新测试 K8S 集群 发布凭据失败',
  baseline: '测试 K8S 集群 当前版本与发布基准核对失败',
  'gateway-preflight': '测试入口部署前健康检查失败',
  build: 'Server 镜像构建或推送失败',
  verify: '测试 K8S 集群 验收失败',
  'h5-preflight': 'H5 配置或部署预检失败',
  'h5-rollout': 'H5 容器更新失败',
  'h5-smoke': 'H5 域名健康检查失败',
  'web-preflight': 'Web 配置或部署预检失败',
  'web-rollout': 'Web 容器更新失败',
  'web-smoke': 'Web 域名健康检查失败',
  'gateway-smoke': '测试 API 部署后冒烟检查失败',
  'public-smoke': '测试环境公网入口检查失败',
  record: 'Node01 写入发布记录失败',
};
const CHECK_NAMES = { config: '配置验收', 'db-preflight': '数据库预检', 'maintenance-baseline': '维护恢复基准', migrate: '数据库迁移', 'db-verify': '数据库验收', external: '外部依赖检查', runtime: '运行时检查' };
const SERVER_REASONS = {
  CREDENTIAL_INPUT_INVALID: '发布凭据目录或目标参数无效',
  CREDENTIAL_BUSY: '其他操作正在刷新发布凭据',
  CREDENTIAL_WRITE_FAILED: '发布凭据文件更新失败',
  CREDENTIAL_METADATA_FAILED: '无法获取 Node01 实例角色的短期身份',
  CREDENTIAL_CLOUD_ACCESS_FAILED: '无法获取测试 K8S 集群 临时 kubeconfig',
  CREDENTIAL_CONFIG_INVALID: '测试 K8S 集群 临时 kubeconfig 校验失败',
  CREDENTIAL_TARGET_MISMATCH: '凭据所属账号、实例或集群端点不匹配',
  CREDENTIAL_TOKEN_ISSUE_FAILED: 'Server 发布令牌签发请求失败',
  CREDENTIAL_TOKEN_INVALID: '发布令牌无效或剩余时间不足',
  CREDENTIAL_VERIFY_FAILED: '新发布身份或读取权限校验失败',
  CREDENTIAL_REFRESH_FAILED: '发布凭据刷新未完成',
  INSUFFICIENT_CPU: 'K8s 节点可调度 CPU 不足',
  INSUFFICIENT_MEMORY: 'K8s 节点可调度内存不足',
  UNSCHEDULABLE: 'K8s 集群无法为验收 Pod 分配节点',
  IMAGE_PULL_FAILED: 'K8s 集群无法拉取候选镜像',
  CONTAINER_START_FAILED: 'K8s 集群无法创建验收容器',
  DEADLINE_EXCEEDED: '验收任务超时',
  DATABASE_NOT_INITIALIZED: '测试数据库未初始化',
  DATABASE_TARGET_INVALID: '测试数据库目标校验失败',
  INVALID_CONFIGURATION: '应用配置未通过校验',
  MIGRATIONS_PENDING: '测试数据库还有待执行的迁移',
  DATABASE_PREFLIGHT_FAILED: '本次数据库前置断言失败',
  MIGRATION_SCOPE_CHANGED: '待执行迁移与已审清单不一致',
  MIGRATION_JOB_FAILED: '迁移 Job 未完成已审清单',
  TEST_QUEUE_RESET_SCOPE_INVALID: '队列清理缺少已核验的 test Redis 地址或前缀',
  TEST_QUEUE_RESET_FAILED: '清理旧 test Redis 队列失败',
  MAINTENANCE_WRITERS_ACTIVE: '目标库仍存在客户端会话，写库前停止',
  RELEASE_BUDGET_EXHAUSTED: '剩余时间不足以继续安全发布',
  DEPENDENCY_NOT_READY: '运行依赖未就绪',
  EXTERNAL_CHECK_FAILED: '外部依赖未通过校验',
  ASSET_OUTLINES_MISSING: 'Worker 使用的 Milvus 缺少 asset_outlines 集合',
  ASSET_OUTLINES_UNAVAILABLE: 'Worker 无法访问 Milvus 的 asset_outlines 集合，请核对连接和权限',
  VERIFIER_FAILED: '验收任务失败，未返回更具体的原因',
  ROLLOUT_FAILED: '测试 K8S 集群 滚动更新失败',
};
const CALL_FAILURES = {
  TEST_ACK_SUBMISSION_UNKNOWN: '未能确认 Node01 是否收到发布命令',
  TEST_ACK_POLL_FAILED: 'Node01 已收到命令，发布结果待核实',
  TEST_ACK_TIMEOUT: '等待 Node01 发布结果超时',
  TEST_ACK_OUTPUT_INVALID: 'Node01 发布回执格式无效',
  TEST_ACK_CLOUD_RESPONSE_INVALID: '云助手返回的查询结果无效，请核对原执行记录',
  TEST_ACK_RESULT_MISMATCH: '云助手回执与本次执行不符',
  TEST_ACK_REMOTE_FAILED: 'Node01 发布失败，未返回具体原因',
  TEST_ACK_VOICEPRINT_BUILD: '声纹镜像构建失败',
  TEST_ACK_VOICEPRINT_AUTHORIZATION: '声纹发布授权校验失败',
  TEST_ACK_VOICEPRINT_PREFLIGHT: '声纹发布预检失败',
  TEST_ACK_VOICEPRINT_ROLLOUT: '声纹滚动更新失败',
};
const UNCONFIRMED_RESULT = new Set(['TEST_ACK_SUBMISSION_UNKNOWN', 'TEST_ACK_POLL_FAILED', 'TEST_ACK_TIMEOUT',
  'TEST_ACK_OUTPUT_INVALID', 'TEST_ACK_CLOUD_RESPONSE_INVALID', 'TEST_ACK_RESULT_MISMATCH']);
const { default: OpenApiClient } = createRequire(import.meta.url)('@alicloud/openapi-core');

class VerificationError extends Error {}
const fail = code => { throw new VerificationError(code); };

function readConfig(env) {
  const production = env.PRODUCTION_RELEASE_SHA !== undefined;
  const instanceId = production ? env.PRODUCTION_ACK_INSTANCE_ID : env.TEST_ACK_BUILDER_INSTANCE_ID;
  const commandId = production ? env.PRODUCTION_ACK_COMMAND_ID : env.TEST_ACK_RELEASE_COMMAND_ID;
  const sha = production ? env.PRODUCTION_RELEASE_SHA : env.TEST_RELEASE_SHA;
  let control;
  if (env.GITHUB_ACTIONS === 'true') {
    if (!SHA.test(env.GITHUB_SHA ?? '') || !/^[1-9][0-9]{0,15}$/.test(env.GITHUB_RUN_ID ?? '')) fail('TEST_ACK_TARGET_INVALID');
    control = { sha: env.GITHUB_SHA, run: env.GITHUB_RUN_ID };
  }
  if (production && (!control || sha !== control.sha || env.GITHUB_RUN_ATTEMPT !== '1'
    || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_run'
    || env.GITHUB_WORKFLOW_REF !== 'kyriswu/huahuo-server/.github/workflows/main-release-readiness.yml@refs/heads/main'
    || !/^i-[a-z0-9]{8,64}$/.test(instanceId ?? '') || instanceId === 'i-2zeaydxol26pp3dxg1ak'
    || commandId === 'c-bj074uq1agoe4g0' || env.TEST_RELEASE_SHA || env.TEST_RELEASE_OPERATION || env.TEST_MAINTENANCE_RUN)) {
    fail('PRODUCTION_TARGET_NOT_VERIFIED');
  }
  if ((!production && instanceId !== 'i-2zeaydxol26pp3dxg1ak') || !/^c-[A-Za-z0-9]{5,80}$/.test(commandId ?? '')) fail('TEST_ACK_TARGET_INVALID');
  if (!SHA.test(sha ?? '')) fail('TEST_ACK_SHA_INVALID');
  const approval = env.TEST_MAINTENANCE_RUN;
  if (approval && (env.TEST_RELEASE_LANE !== 'server' || !/^[1-9][0-9]{0,15}$/.test(approval))) fail('TEST_ACK_MAINTENANCE_INVALID');
  const operation = env.TEST_RELEASE_OPERATION;
  const maintenanceTarget = env.TEST_MAINTENANCE_TARGET;
  if ((operation && !['recover', 'maintenance'].includes(operation)) || Boolean(approval) !== (operation === 'maintenance')
    || (approval ? !/^[1-9][0-9]{0,3}$/.test(maintenanceTarget ?? '') : Boolean(maintenanceTarget))) {
    fail('TEST_ACK_MAINTENANCE_INVALID');
  }

  const accessKeyId = env.ALIBABA_CLOUD_ACCESS_KEY_ID;
  const accessKeySecret = env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
  const securityToken = env.ALIBABA_CLOUD_SECURITY_TOKEN;
  if (!/^STS\.[A-Za-z0-9._-]{1,240}$/.test(accessKeyId ?? '') || !/^[\x21-\x7e]+$/.test(accessKeySecret ?? '')
    || !/^[\x21-\x7e]+$/.test(securityToken ?? '')) fail('TEST_ACK_STS_REQUIRED');
  if (approval && control && approval !== control.run) fail('TEST_ACK_MAINTENANCE_INVALID');
  return { instanceId, commandId, sha, approval, control, production, maintenanceTarget: maintenanceTarget ? Number(maintenanceTarget) : undefined,
    accessKeyId, accessKeySecret, securityToken };
}

function createEcsClient({ accessKeyId, accessKeySecret, securityToken }) {
  const client = new OpenApiClient(new $OpenApiUtil.Config({
    accessKeyId, accessKeySecret, securityToken, type: 'sts', regionId: REGION,
    endpoint: 'ecs.cn-beijing.aliyuncs.com', protocol: 'HTTPS', retryOptions: new RetryOptions({ retryable: false }),
  }));
  return async (action, body, timeoutMs) => {
    const response = await client.callApi(new $OpenApiUtil.Params({
      action, version: '2014-05-26', protocol: 'HTTPS', pathname: '/', method: 'POST',
      authType: 'AK', style: 'RPC', reqBodyType: 'formData', bodyType: 'json',
    }), new $OpenApiUtil.OpenApiRequest({ body }), new RuntimeOptions({
      connectTimeout: Math.min(2_000, timeoutMs), readTimeout: timeoutMs,
      autoretry: false, maxAttempts: 1, ignoreSSL: false,
    }));
    if (response?.statusCode !== undefined && response.statusCode !== 200) fail('TEST_ACK_CLOUD_RESPONSE_INVALID');
    return response?.body;
  };
}

function readInvocation(response, { instanceId, commandId }, invokeId) {
  const invocation = response?.Invocation;
  const rows = invocation?.InvocationResults?.InvocationResult;
  if (!Array.isArray(rows) || rows.length > 1 || invocation.NextToken ||
    (invocation.TotalCount !== undefined && invocation.TotalCount > 1)) fail('TEST_ACK_CLOUD_RESPONSE_INVALID');
  if (rows.length === 0) return undefined;
  const item = rows[0];
  if (item?.InstanceId !== instanceId || item.CommandId !== commandId || item.InvokeId !== invokeId) fail('TEST_ACK_RESULT_MISMATCH');
  return item;
}

function readReleaseProgress({ database, deployments, lastApplied, failedVersion }, code) {
  if ((database !== undefined && !['not-started', 'not-written', 'started', 'partial', 'complete'].includes(database))
    || (deployments !== undefined && !['not-started', 'started', 'paused', 'restored', 'complete'].includes(deployments))
    || [lastApplied, failedVersion].some(value => value !== undefined && (!Number.isInteger(value) || value < 1 || value > 9999))
    || (lastApplied !== undefined && failedVersion !== undefined && lastApplied >= failedVersion)) fail(code);
  if (database === undefined && (lastApplied !== undefined || failedVersion !== undefined)) fail(code);
  if (database !== undefined || deployments !== undefined) return { database, deployments, lastApplied, failedVersion };
}

function readQueueDiagnostics(previousQueueCode, queueBaseline, errorCode) {
  const roles = ['api', 'admin', 'scheduler', 'worker', 'h5', 'web'];
  if (previousQueueCode !== undefined && !['TEST_QUEUE_RESET_SCOPE_INVALID', 'TEST_QUEUE_RESET_FAILED', 'MIGRATION_SQL_FAILED'].includes(previousQueueCode)) {
    fail(errorCode);
  }
  if (queueBaseline !== undefined && (!Array.isArray(queueBaseline) || queueBaseline.length > roles.length ||
      queueBaseline.some(item => !item || Object.keys(item).sort().join(',') !== 'oldImage,replicas,role' ||
        !roles.includes(item.role) || typeof item.oldImage !== 'boolean' ||
        !Number.isInteger(item.replicas) || item.replicas < 0 || item.replicas > 10000))) fail(errorCode);
  return { previousQueueCode, queueBaseline };
}

function readServerFailure(receipt, sha, boundToRun) {
  const { version, status, sha: revision, stage, check, reason, job, database, deployments, lastApplied, failedVersion,
    previousQueueCode, queueBaseline, ...rest } = receipt;
  if (version !== 1 || status !== 'failed' || revision !== sha || Object.keys(rest).length ||
      typeof stage !== 'string' || !Object.hasOwn(SERVER_STAGES, stage)) fail('TEST_ACK_REMOTE_FAILED');
  if (check !== undefined && (typeof check !== 'string' ||
      !/^(?:(api|worker|scheduler|admin|migrate)\/(config|db-preflight|db-verify|external|runtime)|migrate\/(migrate|maintenance-baseline))$/.test(check))) fail('TEST_ACK_REMOTE_FAILED');
  if (check !== undefined && stage !== 'verify') fail('TEST_ACK_REMOTE_FAILED');
  if (reason !== undefined && (typeof reason !== 'string' || !Object.hasOwn(SERVER_REASONS, reason))) fail('TEST_ACK_REMOTE_FAILED');
  if (reason !== undefined && stage !== (reason.startsWith('CREDENTIAL_') ? 'credentials' : 'verify')) {
    fail('TEST_ACK_REMOTE_FAILED');
  }
  const prefix = check === 'migrate/migrate' ? 'huahuo-migrate' : `huahuo-verify-${check?.replace('/', '-')}`;
  if (job !== undefined && (!check || typeof job !== 'string' ||
      !new RegExp(`^${prefix}-[a-z0-9]{1,15}$`).test(job))) fail('TEST_ACK_REMOTE_FAILED');
  const error = new VerificationError('TEST_ACK_SERVER_FAILED');
  Object.assign(error, readQueueDiagnostics(previousQueueCode, queueBaseline, 'TEST_ACK_REMOTE_FAILED'));
  error.diagnostic = { stage, ...(check && { check }), ...(reason && { reason }), ...(job && { job }) };
  error.progress = readReleaseProgress({ database, deployments, lastApplied, failedVersion }, 'TEST_ACK_REMOTE_FAILED')
    ?? (['setup', 'registry', 'source', 'credentials', 'baseline', 'gateway-preflight', 'build', 'h5-preflight', 'web-preflight'].includes(stage)
      ? { database: 'not-started', deployments: 'not-started' } : undefined);
  if (boundToRun && ['source', 'credentials', 'gateway-preflight', 'build', 'h5-preflight', 'web-preflight'].includes(stage)
    && error.progress?.database === 'not-started' && error.progress?.deployments === 'not-started') error.beforeEnvironmentWrite = true;
  throw error;
}

function readDeployment(deployment, lane, failureCode) {
  if (deployment === undefined) return;
  if (!deployment || typeof deployment !== 'object'
      || !['finishedAt,services,startedAt', 'finishedAt,services,startedAt,timings'].includes(Object.keys(deployment).sort().join(','))) fail(failureCode);
  const { startedAt, finishedAt, services, timings } = deployment;
  const allowed = lane === 'voiceprint' ? ['voiceprint'] : ['worker', 'scheduler', 'api-server', 'admin', 'h5', 'web'];
  if (![startedAt, finishedAt].every(time => Number.isInteger(time) && time >= 1_000_000_000 && time <= 9_999_999_999)
      || startedAt > finishedAt || !Array.isArray(services) || services.length === 0
      || new Set(services).size !== services.length
      || !services.every(service => allowed.includes(service))) fail(failureCode);
  if (Object.hasOwn(deployment, 'timings') && (lane === 'voiceprint' || !timings || typeof timings !== 'object'
      || Object.keys(timings).sort().join(',') !== 'build,migration,post,preflight,rollout,verification'
      || !Object.values(timings).every(value => Number.isSafeInteger(value) && value >= 0 && value <= 5100))) fail(failureCode);
  return { startedAt, finishedAt, services, ...(timings && { timings }) };
}

function readSuccess(item, sha, lane, maintenanceTarget, control) {
  const succeeded = item.InvocationStatus === 'Success' && item.ExitCode === 0 && !item.ErrorCode;
  const failureCode = succeeded ? 'TEST_ACK_OUTPUT_INVALID' : 'TEST_ACK_REMOTE_FAILED';
  if (!succeeded && !(item.InvocationStatus === 'Failed' && Number.isSafeInteger(item.ExitCode) && item.ExitCode !== 0)) {
    fail(failureCode);
  }
  if ((item.Dropped !== undefined && item.Dropped !== 0) || typeof item.Output !== 'string' || Buffer.byteLength(item.Output) > 4096) fail(failureCode);
  let parsed;
  try { parsed = JSON.parse(item.Output); } catch { fail(failureCode); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(failureCode);
  const boundToRun = control && parsed.controlSha === control.sha && parsed.runId === control.run;
  if (control && (succeeded || parsed.controlSha !== undefined || parsed.runId !== undefined)) {
    if (!boundToRun) fail('TEST_ACK_RESULT_MISMATCH');
    delete parsed.controlSha;
    delete parsed.runId;
  }
  if (!succeeded && (lane !== 'voiceprint' || ['setup', 'registry', 'source', 'credentials'].includes(parsed.stage))) {
    readServerFailure(parsed, sha, boundToRun);
  }
  const { reason, previousBuildSha, previousBuildReason, database, deployments, lastApplied, deployment, previousQueueCode, ...marker } = parsed;
  if (previousQueueCode !== undefined && (lane === 'voiceprint' || maintenanceTarget !== 52)) fail(failureCode);
  readQueueDiagnostics(previousQueueCode, undefined, failureCode);
  if ((previousBuildReason === undefined) !== (previousBuildSha === undefined) ||
    (previousBuildReason !== undefined && (lane !== 'voiceprint' || typeof previousBuildSha !== 'string' || !SHA.test(previousBuildSha) || !BUILD_REASONS.has(previousBuildReason))) ||
    (reason !== undefined && (succeeded || marker.stage !== 'build' || !BUILD_REASONS.has(reason)))) fail(failureCode);
  if (marker.version !== 1 || marker.sha !== sha) fail(failureCode);

  if (!succeeded) {
    if (Object.keys(marker).sort().join(',') !== 'digest,sha,stage,status,version' || marker.status !== 'failed' ||
      !['build', 'authorization', 'rollout', 'preflight'].includes(marker.stage) ||
      database !== undefined || deployments !== undefined || lastApplied !== undefined || deployment !== undefined ||
      !(marker.digest === null || (typeof marker.digest === 'string' && DIGEST.test(marker.digest)))) fail(failureCode);
    const error = new VerificationError('TEST_ACK_VOICEPRINT_' + marker.stage.toUpperCase());
    if (boundToRun && ['build', 'authorization', 'preflight'].includes(marker.stage)) error.beforeEnvironmentWrite = true;
    if (marker.digest) error.digest = marker.digest;
    if (reason) error.buildReason = reason;
    if (previousBuildReason) Object.assign(error, { previousBuildSha, previousBuildReason });
    throw error;
  }
  if (Object.keys(marker).sort().join(',') !== 'digest,sha,status,version' ||
    marker.status !== 'deployed' ||
    typeof marker.digest !== 'string' || !DIGEST.test(marker.digest)) fail(failureCode);
  const progress = readReleaseProgress({ database, deployments, lastApplied }, failureCode);
  if (progress && (lane === 'voiceprint' || deployments !== 'complete' || !['complete', 'not-started'].includes(database))) fail(failureCode);
  if (maintenanceTarget !== undefined && !(database === 'complete' && deployments === 'complete' && lastApplied === maintenanceTarget)) fail(failureCode);
  const verifiedDeployment = readDeployment(deployment, lane, failureCode);
  return { sha, digest: marker.digest, ...(progress && { progress }), ...(previousQueueCode && { previousQueueCode }),
    ...(verifiedDeployment && { deployment: verifiedDeployment }),
    ...(previousBuildReason ? { previousBuildSha, previousBuildReason } : {}) };
}

function formatReleaseProgress(progress, failed = false) {
  if (!progress) return failed ? '- 执行进度待核实，请核对 Node01 回执和目标状态。\n' : '';
  const database = { 'not-started': '迁移 Job 未启动', 'not-written': '迁移停止，本次没有提交 SQL',
    started: '迁移 Job 已尝试，需核对数据库账本', partial: '部分迁移已提交', complete: '迁移 Job 与运行账号授权同步完成' };
  const deployments = { 'not-started': '后端容器更新未开始', started: '后端容器更新已开始，需核对各角色镜像',
    paused: '后端容器已暂停，等待核对账本和恢复方案',
    restored: '核对旧结构和账本后已恢复旧版后端', complete: '后端容器更新已完成' };
  return (progress.database ? `- 数据库 ${database[progress.database]}。\n` : '')
    + (progress.lastApplied ? `- 本次最后确认提交的迁移 ${progress.lastApplied}。\n` : '')
    + (progress.failedVersion ? `- 停止在迁移 ${progress.failedVersion}。\n` : '')
    + (progress.deployments ? `- ${deployments[progress.deployments]}。\n` : '')
    + (failed && ['started', 'partial', 'complete'].includes(progress.database)
      ? '- 由测试环境负责人核对账本及当前镜像后决定继续步骤。\n' : '');
}

export function releaseFailureTitle(error) {
  if (error instanceof VerificationError && error.diagnostic) {
    const { stage, check, reason } = error.diagnostic;
    const [role, mode] = check?.split('/') ?? [];
    const label = role ? `${role === 'worker' ? 'Worker' : role} ${CHECK_NAMES[mode]}失败` : SERVER_STAGES[stage];
    if (reason === 'ROLLOUT_FAILED') return SERVER_REASONS[reason];
    return reason ? `${label}（${SERVER_REASONS[reason]}）` : label;
  }
  const label = error instanceof VerificationError && Object.hasOwn(CALL_FAILURES, error.message)
    ? CALL_FAILURES[error.message] : '测试 K8S 集群 发布失败';
  return error instanceof VerificationError && error.buildReason ? `${label}（${error.buildReason}）` : label;
}

export async function releaseAckImage(env = process.env, { call, now = () => performance.now(), wait = delay, onSubmitted } = {}) {
  const config = readConfig(env);
  call ??= createEcsClient(config);
  const deadline = now() + TOTAL_TIMEOUT_MS;
  const remaining = () => deadline - now();
  const request = async (action, body) => {
    if (remaining() <= 0) fail('TEST_ACK_TIMEOUT');
    const timeoutMs = Math.max(1, Math.min(10_000, Math.floor(remaining())));
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => call(action, { RegionId: REGION, ...body }, timeoutMs)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new VerificationError('TEST_ACK_TIMEOUT')), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  };

  let submitted;
  try {
    const run = config.control?.run ?? config.approval;
    submitted = await request('InvokeCommand', { CommandId: config.commandId, 'InstanceId.1': config.instanceId,
      Parameters: JSON.stringify({ sha: run ? `${config.sha}.${run}` : config.sha }),
      RepeatMode: 'Once', ClientToken: config.control ? `ack-${run}-${config.sha}` : randomUUID() });
  } catch { fail('TEST_ACK_SUBMISSION_UNKNOWN'); }
  const invokeId = submitted?.InvokeId;
  if (typeof invokeId !== 'string' || !/^t-[A-Za-z0-9]{5,80}$/.test(invokeId)) fail('TEST_ACK_SUBMISSION_UNKNOWN');
  onSubmitted?.(invokeId);

  let readFailures = 0;
  try {
    for (let attempt = 0; attempt < TOTAL_TIMEOUT_MS / POLL_INTERVAL_MS && remaining() > 0; attempt++) {
      let item;
      try {
        const response = await request('DescribeInvocationResults', { CommandId: config.commandId, InvokeId: invokeId,
          InstanceId: config.instanceId, ContentEncoding: 'PlainText', MaxResults: 1 });
        item = readInvocation(response, config, invokeId);
        readFailures = 0;
      } catch (error) {
        if (error instanceof VerificationError && error.message !== 'TEST_ACK_TIMEOUT') throw error;
        if (remaining() <= 0) break;
        if (++readFailures >= 3) fail('TEST_ACK_POLL_FAILED');
      }
      if (remaining() <= 0) break;
      if (item && !['Pending', 'Running', 'Stopping'].includes(item.InvocationStatus)) {
        const receipt = readSuccess(item, config.sha, config.production ? 'server' : env.TEST_RELEASE_LANE,
          config.maintenanceTarget, config.control);
        if (config.production && !receipt.deployment) fail('PRODUCTION_RECEIPT_INCOMPLETE');
        return receipt;
      }
      await wait(Math.min(POLL_INTERVAL_MS, remaining()));
    }
    fail('TEST_ACK_TIMEOUT');
  } catch (error) {
    if (error instanceof VerificationError) error.invokeId = invokeId;
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { sha, digest, previousBuildSha, previousBuildReason, progress, deployment, previousQueueCode } = await releaseAckImage(process.env,
      { onSubmitted: id => console.log('Node01 云助手调用', id) });
    if (previousBuildReason) console.log('Previous failed build:', previousBuildSha, previousBuildReason);
    if (previousQueueCode) console.log('Previous queue migration:', previousQueueCode);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `## ${process.env.PRODUCTION_RELEASE_SHA ? "正式" : "测试"} K8S 集群回执已核验\n\n- SHA \`${sha}\`\n- Image digest \`${digest}\`\n`
      + formatReleaseProgress(progress)
      + (deployment?.timings ? [
        '- 构建与推送 ' + deployment.timings.build + ' 秒',
        '- 候选配置与依赖预检 ' + deployment.timings.preflight + ' 秒',
        '- 迁移阶段 ' + deployment.timings.migration + ' 秒',
        '- 数据库与运行时验收 ' + deployment.timings.verification + ' 秒',
        '- 后端切换及镜像复核 ' + deployment.timings.rollout + ' 秒',
        '- 入口检查及按需 H5 切换 ' + deployment.timings.post + ' 秒',
      ].join('\n') + '\n' : '')
      + (process.env.TEST_RELEASE_OPERATION === 'maintenance' ? '- 维护部署已记录。业务可按需抽测，后续修复以该 SHA 为发布基准。\n' : '')
      + (previousBuildReason ? `- Previous failed build step for \`${previousBuildSha}\`: \`${previousBuildReason}\`\n` : ''));
    if (process.env.GITHUB_OUTPUT) {
      const published = deployment ? `deployment_details=${deployment.startedAt}:${deployment.finishedAt}:${deployment.services.join(',')}\n` : '';
      await appendFile(process.env.GITHUB_OUTPUT, `release_status=deployed\nimage_digest=${digest}\n${published}`);
    }
    console.log(JSON.stringify({ status: 'deployed', sha, digest }));
  } catch (error) {
    const known = error instanceof VerificationError ? error : {};
    const code = known.message ?? 'TEST_ACK_VERIFICATION_FAILED';
    const title = process.env.PRODUCTION_RELEASE_SHA ? '正式集群发布失败，请核对阶段和回执' : releaseFailureTitle(error);
    const { stage, check, reason, job } = known.diagnostic ?? {};
    const details = [stage, check, reason, job, known.invokeId].filter(Boolean);
    console.error(`::error::${[code, title, ...details].join(' / ')}`);
    if (known.digest) console.error('Validated image digest:', known.digest);
    if (known.buildReason) console.error('Failed build step:', known.buildReason);
    if (known.previousBuildReason) console.error('Previous failed build:', known.previousBuildSha, known.previousBuildReason);
    if (known.previousQueueCode) console.error('Previous queue migration:', known.previousQueueCode);
    if (known.queueBaseline) console.error('Queue maintenance baseline:', JSON.stringify(known.queueBaseline));
    process.exitCode = 1;
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
      `failure_title=${title}\nbefore_environment_write=${known.beforeEnvironmentWrite === true}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const diagnostic = [code, ...details].map(value => `\`${value}\``).join(' / ');
      const status = UNCONFIRMED_RESULT.has(code) ? '发布结果待核实，请先核对原命令执行记录'
        : known.progress?.lastApplied || ['started', 'complete'].includes(known.progress?.deployments)
        ? '发布未完成，请核对迁移和容器状态' : '发布停止';
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `## ${status}\n\n${title}\n\n- ${diagnostic}\n`
        + formatReleaseProgress(known.progress, true)
        + (known.buildReason ? `- Current failed build step: \`${known.buildReason}\`\n` : '')
        + (known.previousBuildReason ? `- Previous failed build step for \`${known.previousBuildSha}\`: \`${known.previousBuildReason}\`\n` : ''));
    }
  }
}
