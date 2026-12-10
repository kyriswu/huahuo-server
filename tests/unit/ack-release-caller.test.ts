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

describe('ACK deployment result', () => {
  it('accepts the rollout receipt for the selected SHA and digest', async () => {
    await expect(releaseAckImage(env, cloudResponse('deployed'))).resolves.toEqual({ sha, digest });
    await expect(releaseAckImage(env, cloudResponse('deployed', { database: 'complete', deployments: 'complete', lastApplied: 30 })))
      .resolves.toMatchObject({ sha, digest, progress: { lastApplied: 30, database: 'complete' } });
  });

  it('rejects a verification-only receipt as evidence of deployment', async () => {
    await expect(releaseAckImage(env, cloudResponse('passed'))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
  });
  it('accepts bounded deployment metadata on Server and rejects invalid evidence', async () => {
    const deployment = { startedAt: 1796904312, finishedAt: 1796904440, services: ['admin', 'h5'] };
    await expect(releaseAckImage(env, cloudResponse('deployed', { deployment }))).resolves.toMatchObject({ deployment });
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
  it('requires a pending receipt with completed migrations until the owner confirms', async () => {
    const maintenance = { ...env, TEST_RELEASE_LANE: 'server', TEST_MAINTENANCE_RUN: '41', TEST_RELEASE_OPERATION: 'maintenance' };
    const pending = cloudResponse('awaiting-acceptance', { database: 'complete', deployments: 'complete', lastApplied: 30 });
    await expect(releaseAckImage(maintenance, pending)).resolves.toMatchObject({ sha, digest, awaitingAcceptance: true });
    await expect(releaseAckImage(maintenance, cloudResponse('deployed'))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    await expect(releaseAckImage(maintenance, cloudResponse('awaiting-acceptance'))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    await expect(releaseAckImage(env, pending)).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');

    const confirmation = { ...maintenance, TEST_RELEASE_OPERATION: 'confirm-maintenance', TEST_MAINTENANCE_RUN: '42' };
    await expect(releaseAckImage(confirmation, pending)).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    await expect(releaseAckImage(confirmation, cloudResponse('deployed'))).resolves.toEqual({ sha, digest });
  });
  const failure = { version: 1, sha, status: 'failed', stage: 'authorization', digest };
  function failedInvocation(marker: object, lane = 'voiceprint') {
    const call = async (action: string) => {
      if (action === 'InvokeCommand') return { InvokeId: invokeId };
      return { Invocation: { InvocationResults: { InvocationResult: [{ InstanceId: instanceId, CommandId: commandId, InvokeId: invokeId,
        InvocationStatus: 'Failed', ExitCode: 1, Output: JSON.stringify(marker) }] } } };
    };
    return releaseAckImage({ ...env, TEST_RELEASE_LANE: lane }, { call });
  }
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
  it('discloses a previous failure on a successful voiceprint retry only', async () => {
    const voiceprint={...env,TEST_RELEASE_LANE:'voiceprint'};
    const previous={previousBuildSha:'c'.repeat(40),previousBuildReason:'model'};
    await expect(releaseAckImage(voiceprint,cloudResponse('deployed',previous))).resolves.toEqual({sha,digest,...previous});
    await expect(releaseAckImage(env,cloudResponse('deployed',previous))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
    await expect(releaseAckImage(voiceprint,cloudResponse('deployed',{reason:'model'}))).rejects.toThrow('TEST_ACK_OUTPUT_INVALID');
  });
});
