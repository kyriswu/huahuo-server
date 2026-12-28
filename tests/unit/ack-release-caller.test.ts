import { describe, expect, it } from 'vitest';
// @ts-expect-error The protected runner is plain JavaScript.
import { releaseAckImage, releaseFailureTitle } from '../../deploy/k8s/invoke-ack-release.mjs';

const sha = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;
const instanceId = 'i-2zeaydxol26pp3dxg1ak';
const commandId = 'c-testcommand';
const invokeId = 't-testinvoke';
const env = {
  TEST_ACK_BUILDER_INSTANCE_ID: instanceId,
  TEST_ACK_RELEASE_COMMAND_ID: commandId,
  TEST_RELEASE_SHA: sha,
  ALIBABA_CLOUD_ACCESS_KEY_ID: 'STS.test-only',
  ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'fixture',
  ALIBABA_CLOUD_SECURITY_TOKEN: 'fixture',
};

function cloudResponse(status: 'passed' | 'deployed' | 'awaiting-acceptance', extra = {}) {
  return {
    call: async (action: string) => action === 'InvokeCommand' ? { InvokeId: invokeId } : {
      Invocation: { InvocationResults: { InvocationResult: [{
        InstanceId: instanceId,
        CommandId: commandId,
        InvokeId: invokeId,
        InvocationStatus: 'Success',
        ExitCode: 0,
        Output: JSON.stringify({ version: 1, sha, status, digest, ...extra }),
      }] } },
    },
  };
}

describe('pinned Node01 requests', () => {
  const control = 'c'.repeat(40), run = '314';
  const githubEnv = { ...env, GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: run, GITHUB_SHA: control };
  it('binds the existing saved command and its receipt to the protected control and stable run', async () => {
    const cloud = cloudResponse('deployed', { controlSha: control, runId: run });
    const submitted: Record<string, unknown>[] = [];
    const call = async (action: string, body: Record<string, unknown>) => {
      if (action === 'InvokeCommand') submitted.push(body);
      return cloud.call(action);
    };
    await expect(releaseAckImage(githubEnv, { call })).resolves.toMatchObject({ sha, digest });
    await releaseAckImage({ ...githubEnv, GITHUB_RUN_ATTEMPT: '2' }, { call });
    expect(submitted).toHaveLength(2);
    expect(submitted[0]).toMatchObject({ Parameters: JSON.stringify({ sha: sha + '.' + run }), RepeatMode: 'Once' });
    expect(submitted[1]?.ClientToken).toEqual(submitted[0]?.ClientToken);
  });
  it.each([{}, { controlSha: 'd'.repeat(40), runId: run }, { controlSha: control, runId: '315' }])(
    'rejects a successful receipt without the requested control and run', async marker => {
      await expect(releaseAckImage(githubEnv, cloudResponse('deployed', marker))).rejects.toThrow('TEST_ACK_RESULT_MISMATCH');
    });
});

describe('ACK deployment result', () => {
  it('accepts the rollout receipt for the selected SHA and digest', async () => {
    await expect(releaseAckImage(env, cloudResponse('deployed'))).resolves.toEqual({ sha, digest });
    await expect(releaseAckImage(env, cloudResponse('deployed', { database: 'complete', deployments: 'complete', lastApplied: 30 })))
      .resolves.toMatchObject({ sha, digest, progress: { lastApplied: 30, database: 'complete' } });
  });

  it('rejects a verification-only receipt as evidence of deployment', async () => {
    await expect(releaseAckImage(env, cloudResponse('passed'))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
  });
  it('reads the same invocation again after a temporary result query failure', async () => {
    const actions: string[] = [];
    const cloud = cloudResponse('deployed');
    const call = async (action: string, body: { InvokeId?: string }) => {
      actions.push(action);
      if (action === 'DescribeInvocationResults') {
        expect(body.InvokeId).toBe(invokeId);
        if (actions.length === 2) throw Error('offline fixture');
      }
      return cloud.call(action);
    };
    await expect(releaseAckImage(env, { call, wait: async () => {} })).resolves.toEqual({ sha, digest });
    expect(actions).toEqual(['InvokeCommand', 'DescribeInvocationResults', 'DescribeInvocationResults']);
  });
  it('retains the accepted invocation ID after persistent read failure or timeout', async () => {
    for (const expires of [false, true]) {
      let time = 0, reads = 0, submissions = 0;
      const call = async (action: string) => {
        if (action === 'InvokeCommand') { submissions++; return { InvokeId: invokeId }; }
        reads++;
        throw Error('offline fixture');
      };
      await expect(releaseAckImage(env, { call, now: () => time, wait: async () => { time += expires ? 90 * 60_000 : 5000; } }))
        .rejects.toMatchObject({ message: expires ? 'TEST_ACK_TIMEOUT' : 'TEST_ACK_POLL_FAILED', invokeId });
      expect(submissions).toBe(1);
      expect(reads).toBe(expires ? 1 : 3);
    }
  });
  it('accepts bounded deployment metadata on Server and rejects invalid evidence', async () => {
    const deployment = { startedAt: 1796904312, finishedAt: 1796904440, services: ['admin', 'h5'] };
    await expect(releaseAckImage(env, cloudResponse('deployed', { deployment }))).resolves.toMatchObject({ deployment });
    const timings = { build: 10, preflight: 9, migration: 0, verification: 30, rollout: 20, post: 2 };
    await expect(releaseAckImage(env, cloudResponse('deployed', { deployment: { ...deployment, timings } })))
      .resolves.toMatchObject({ deployment: { ...deployment, timings } });
    for (const invalid of [{ ...timings, build: -1 }, { ...timings, post: 5101 }, { ...timings, extra: 'private' }, null]) {
      await expect(releaseAckImage(env, cloudResponse('deployed', { deployment: { ...deployment, timings: invalid } })))
        .rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    }
    for (const invalid of [{ ...deployment, services: ['admin', 'admin'] },
      { ...deployment, services: ['unknown'] }, { ...deployment, finishedAt: deployment.startedAt - 1 },
      { ...deployment, extra: 'private detail' }]) {
      await expect(releaseAckImage(env, cloudResponse('deployed', { deployment: invalid }))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    }
    await expect(releaseAckImage({ ...env, TEST_RELEASE_LANE: 'voiceprint' },
      cloudResponse('deployed', { deployment }))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    const isolated = { ...deployment, services: ['voiceprint'] };
    await expect(releaseAckImage({ ...env, TEST_RELEASE_LANE: 'voiceprint' },
      cloudResponse('deployed', { deployment: isolated }))).resolves.toMatchObject({ deployment: isolated });
    await expect(releaseAckImage(env, cloudResponse('deployed', { deployment: isolated }))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
  });
  it.each([30, 47])('requires a deployed receipt with the exact approved migration %i and rollout', async lastApplied => {
    const maintenance = { ...env, TEST_RELEASE_LANE: 'server', TEST_MAINTENANCE_RUN: '41',
      TEST_RELEASE_OPERATION: 'maintenance', TEST_MAINTENANCE_TARGET: String(lastApplied) };
    const progress = { database: 'complete', deployments: 'complete', lastApplied };
    await expect(releaseAckImage(maintenance, cloudResponse('deployed', progress))).resolves.toEqual({ sha, digest, progress });
    await expect(releaseAckImage(maintenance, cloudResponse('deployed'))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    await expect(releaseAckImage(maintenance, cloudResponse('deployed', { ...progress, lastApplied: lastApplied - 1 }))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    await expect(releaseAckImage({ ...maintenance, TEST_MAINTENANCE_TARGET: '' }, cloudResponse('deployed', progress)))
      .rejects.toThrow('TEST_ACK_MAINTENANCE_INVALID');
    await expect(releaseAckImage(maintenance, cloudResponse('awaiting-acceptance', progress))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    await expect(releaseAckImage({ ...maintenance, TEST_RELEASE_OPERATION: 'confirm-maintenance' }, cloudResponse('deployed')))
      .rejects.toThrow('TEST_ACK_MAINTENANCE_INVALID');
  });
  const failure = { version: 1, sha, status: 'failed', stage: 'authorization', digest };
  function failedInvocation(marker: object, lane = 'voiceprint', workflow = {}) {
    const call = async (action: string) => {
      if (action === 'InvokeCommand') return { InvokeId: invokeId };
      return { Invocation: { InvocationResults: { InvocationResult: [{ InstanceId: instanceId, CommandId: commandId, InvokeId: invokeId,
        InvocationStatus: 'Failed', ExitCode: 1, Output: JSON.stringify(marker) }] } } };
    };
    return releaseAckImage({ ...env, TEST_RELEASE_LANE: lane, ...workflow }, { call });
  }
  it('distinguishes a confirmed pre-write stop from unbound, drifted, or partial results', async () => {
    const control = 'c'.repeat(40), run = '314';
    const workflow = { GITHUB_ACTIONS: 'true', GITHUB_SHA: control, GITHUB_RUN_ID: run };
    const marker = { version: 1, sha, status: 'failed', stage: 'source', controlSha: control, runId: run };
    await expect(failedInvocation(marker, 'server', workflow)).rejects.toMatchObject({ beforeEnvironmentWrite: true });
    for (const receipt of [
      { version: 1, sha, status: 'failed', stage: 'source' },
      { ...marker, stage: 'baseline' },
      { ...marker, stage: 'verify', database: 'partial', deployments: 'not-started', lastApplied: 28, failedVersion: 29 },
    ]) {
      await expect(failedInvocation(receipt, 'server', workflow)).rejects.not.toHaveProperty('beforeEnvironmentWrite');
    }
  });
  it('reports only the verified voiceprint failure stage and digest', async () => {
    await expect(failedInvocation(failure)).rejects.toMatchObject({ message: 'TEST_ACK_VOICEPRINT_AUTHORIZATION', digest });
  });
  it.each([{ ...failure, sha: 'c'.repeat(40) }, { ...failure, detail: 'untrusted' },
    { ...failure, digest: 'untrusted' }, { ...failure, stage: 'untrusted' }])('rejects malformed voiceprint failure receipts', async marker => {
    await expect(failedInvocation(marker)).rejects.toThrow('TEST_ACK_REMOTE_FAILED');
  });
  it('keeps the ordinary Server failure code for the same marker', async () => {
    await expect(failedInvocation(failure, 'server')).rejects.toThrow('TEST_ACK_REMOTE_FAILED');
  });
  it('reports committed migrations and verifies the failure Job name', async () => {
    const receipt = { version: 1, sha, status: 'failed', stage: 'verify', check: 'migrate/migrate',
      reason: 'MIGRATION_JOB_FAILED', job: 'huahuo-migrate-abc', database: 'partial', deployments: 'not-started',
      lastApplied: 28, failedVersion: 29 };
    await expect(failedInvocation(receipt, 'server')).rejects.toMatchObject({
      message: 'TEST_ACK_SERVER_FAILED', progress: { database: 'partial', deployments: 'not-started', lastApplied: 28, failedVersion: 29 },
    });
    await expect(failedInvocation({ ...receipt, job: 'other-job' }, 'server')).rejects.toThrow('TEST_ACK_REMOTE_FAILED');
  });
  it('returns only bounded diagnostics for the paused queue maintenance', async () => {
    const queueBaseline = [{ role: 'worker', replicas: 0, oldImage: true }];
    const marker = { version: 1, sha, status: 'failed', stage: 'baseline', queueBaseline,
      previousQueueCode: 'TEST_QUEUE_RESET_FAILED' };
    await expect(failedInvocation(marker, 'server')).rejects.toMatchObject({
      message: 'TEST_ACK_SERVER_FAILED', queueBaseline, previousQueueCode: 'TEST_QUEUE_RESET_FAILED',
    });
    await expect(failedInvocation({ ...marker, queueBaseline: [{ role: 'worker', replicas: 0, oldImage: true, raw: 'fixture' }] }, 'server'))
      .rejects.toThrow('TEST_ACK_REMOTE_FAILED');
    await expect(failedInvocation({ ...marker, previousQueueCode: 'unexpected' }, 'server')).rejects.toThrow('TEST_ACK_REMOTE_FAILED');
  });
  it('reports why the Worker configuration Job did not start and hides untrusted details', async () => {
    const diagnostic = { stage: 'verify', check: 'worker/config', reason: 'INSUFFICIENT_CPU',
      job: 'huahuo-verify-worker-config-test' };
    const receipt = { version: 1, sha, status: 'failed', ...diagnostic };
    await expect(failedInvocation(receipt, 'server')).rejects.toMatchObject({
      message: 'TEST_ACK_SERVER_FAILED', diagnostic,
    });
    const error: unknown = await failedInvocation(receipt, 'server').catch((value: unknown) => value);
    expect(releaseFailureTitle(error)).toBe('Worker 配置验收失败（K8s 节点可调度 CPU 不足）');
    await expect(failedInvocation({ ...receipt, sha: 'c'.repeat(40) }, 'server')).rejects.toThrow('TEST_ACK_REMOTE_FAILED');
    await expect(failedInvocation({ ...receipt, reason: 'credentials=hidden' }, 'server')).rejects.toThrow('TEST_ACK_REMOTE_FAILED');
  });
  it.each([
    ['ASSET_OUTLINES_MISSING', 'Worker 使用的 Milvus 缺少 asset_outlines 集合'],
    ['ASSET_OUTLINES_UNAVAILABLE', 'Worker 无法访问 Milvus 的 asset_outlines 集合，请核对连接和权限'],
  ])('reports the Worker outline index preflight reason %s', async (reason, detail) => {
    const receipt = { version: 1, sha, status: 'failed', stage: 'verify', check: 'worker/config',
      reason, job: 'huahuo-verify-worker-config-test' };
    const error: unknown = await failedInvocation(receipt, 'server').catch((value: unknown) => value);
    expect(releaseFailureTitle(error)).toBe('Worker 配置验收失败（' + detail + '）');
  });

  it('accepts bounded current and previous reasons on a failed voiceprint build', async () => {
    await expect(failedInvocation({...failure,stage:'build',reason:'apt',previousBuildSha:sha,previousBuildReason:'python-base'})).rejects.toMatchObject({
      message:'TEST_ACK_VOICEPRINT_BUILD', buildReason:'apt', previousBuildSha:sha, previousBuildReason:'python-base',
    });
    for (const marker of [{...failure,reason:'apt'}, {...failure,stage:'build',reason:'untrusted'}, {...failure,previousBuildReason:'untrusted'},
      {...failure,previousBuildSha:sha}, {...failure,previousBuildSha:'untrusted',previousBuildReason:'pip'}]) {
      await expect(failedInvocation(marker)).rejects.toThrow('TEST_ACK_REMOTE_FAILED');
    }
  });
  it.each(['server', 'voiceprint'])('reports a shared credential failure before the %s lane starts', async lane => {
    const receipt = { version: 1, sha, status: 'failed', stage: 'credentials', reason: 'CREDENTIAL_TOKEN_ISSUE_FAILED' };
    const error: unknown = await failedInvocation(receipt, lane).catch((value: unknown) => value);
    expect(error).toMatchObject({ message: 'TEST_ACK_SERVER_FAILED', diagnostic: { stage: 'credentials', reason: 'CREDENTIAL_TOKEN_ISSUE_FAILED' } });
    expect(releaseFailureTitle(error)).toContain('令牌签发请求失败');
    await expect(failedInvocation({ ...receipt, reason: 'raw-secret' }, lane)).rejects.toThrow('TEST_ACK_REMOTE_FAILED');
  });
  it.each(['server', 'voiceprint'])('shows an invalid push destination before the %s lane starts', async lane => {
    const receipt = { version: 1, sha, status: 'failed', stage: 'registry' };
    const error: unknown = await failedInvocation(receipt, lane).catch((value: unknown) => value);
    expect(error).toMatchObject({ message: 'TEST_ACK_SERVER_FAILED', invokeId,
      progress: { database: 'not-started', deployments: 'not-started' } });
    expect(releaseFailureTitle(error)).toContain('北京 ACR 内网镜像仓库');
  });
  it('discloses a previous failure on a successful voiceprint retry only', async () => {
    const voiceprint={...env,TEST_RELEASE_LANE:'voiceprint'};
    const previous={previousBuildSha:'c'.repeat(40),previousBuildReason:'model'};
    await expect(releaseAckImage(voiceprint,cloudResponse('deployed',previous))).resolves.toEqual({sha,digest,...previous});
    await expect(releaseAckImage(env,cloudResponse('deployed',previous))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    await expect(releaseAckImage(voiceprint,cloudResponse('deployed',{reason:'model'}))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
  });
});

it('binds a production receipt to the exact host, command and main run without contacting ECS', async () => {
  const production = {
    GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: sha,
    GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_WORKFLOW_REF: 'kyriswu/huahuo-server/.github/workflows/main-release-readiness.yml@refs/heads/main',
    PRODUCTION_RELEASE_SHA: sha, PRODUCTION_ACK_INSTANCE_ID: 'i-productionfixture',
    PRODUCTION_ACK_COMMAND_ID: 'c-productionfixture',
    ALIBABA_CLOUD_ACCESS_KEY_ID: 'STS.fixture', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'fixture', ALIBABA_CLOUD_SECURITY_TOKEN: 'fixture',
  };
  const call = async (action: string, body: Record<string, unknown>) => {
    if (action === 'InvokeCommand') {
      expect(body).toMatchObject({ CommandId: production.PRODUCTION_ACK_COMMAND_ID,
        'InstanceId.1': production.PRODUCTION_ACK_INSTANCE_ID, Parameters: JSON.stringify({ sha: sha + '.17' }) });
      return { InvokeId: invokeId };
    }
    const output = { version: 1, sha, digest, status: 'deployed', controlSha: sha, runId: '17',
      deployment: { startedAt: 1700000000, finishedAt: 1700000012, services: ['web'] } };
    return { Invocation: { InvocationResults: { InvocationResult: [{
      InstanceId: production.PRODUCTION_ACK_INSTANCE_ID, CommandId: production.PRODUCTION_ACK_COMMAND_ID,
      InvokeId: invokeId, InvocationStatus: 'Success', ExitCode: 0, Output: JSON.stringify(output),
    }] } } };
  };
  await expect(releaseAckImage(production, { call })).resolves.toMatchObject({ sha, digest, deployment: { services: ['web'] } });
  await expect(releaseAckImage({ ...production, PRODUCTION_ACK_INSTANCE_ID: instanceId }, { call }))
    .rejects.toThrow('PRODUCTION_TARGET_NOT_VERIFIED');
});
