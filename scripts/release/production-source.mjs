import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { githubReader, readReleaseEventContext, REPOSITORY } from './release-events.mjs';
import { prepareMainRelease } from './main-release-readiness.mjs';
import { readTestReleaseReadiness } from './test-release-trigger.mjs';

export function verifyProductionTarget(env, claims) {
  if (!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '') || env.GITHUB_RUN_ATTEMPT !== '1' || env.GITHUB_SHA !== env.PRODUCTION_RELEASE_SHA
      || !/^i-[a-z0-9]{8,64}$/.test(env.PRODUCTION_ACK_INSTANCE_ID ?? '')
      || env.PRODUCTION_ACK_INSTANCE_ID === 'i-2zeaydxol26pp3dxg1ak'
      || !/^c-[A-Za-z0-9]{5,80}$/.test(env.PRODUCTION_ACK_COMMAND_ID ?? '')
      || env.PRODUCTION_ACK_COMMAND_ID === 'c-bj074uq1agoe4g0'
      || env.PRODUCTION_ACK_ROLE_ARN !== 'acs:ram::1472289886746775:role/huahuo-server-production-ack-release') {
    throw new Error('PRODUCTION_TARGET_NOT_VERIFIED');
  }
  if (claims?.iss !== 'https://token.actions.githubusercontent.com' || claims.aud !== 'sts.aliyuncs.com'
      || claims.sub !== 'repo:kyriswu@5120703/huahuo-server@1415659399:environment:production'
      || claims.repository !== REPOSITORY || claims.ref !== 'refs/heads/main' || claims.event_name !== 'workflow_run'
      || claims.sha !== env.GITHUB_SHA || claims.run_id !== env.GITHUB_RUN_ID || claims.run_attempt !== '1'
      || claims.workflow_ref !== REPOSITORY + '/.github/workflows/main-release-readiness.yml@refs/heads/main') {
    throw new Error('PRODUCTION_OIDC_NOT_VERIFIED');
  }
}

export async function verifyProductionSource(context, plan, read) {
  const result = await prepareMainRelease(context, plan, read);
  if (result.status !== 'prepared') throw new Error('PRODUCTION_MAIN_MOVED');
  if (plan.smoke !== 'authenticated') throw new Error('PRODUCTION_AUTHENTICATED_SMOKE_REQUIRED');
  const readiness = await readTestReleaseReadiness(result.sha, read);
  if (!readiness.automaticReleaseReady || readiness.mode === 'legacy') throw new Error('PRODUCTION_PLAN_BLOCKED');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== env.GITHUB_SHA) {
      throw new Error('PRODUCTION_CHECKOUT_INVALID');
    }
    const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    url.searchParams.set('audience', 'sts.aliyuncs.com');
    const response = await fetch(url, { headers: { authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
      signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw new Error('PRODUCTION_OIDC_NOT_VERIFIED');
    const { value } = await response.json();
    verifyProductionTarget(env, JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString()));
    const plan = JSON.parse(await readFile('scripts/release/plan.json', 'utf8'));
    await verifyProductionSource(await readReleaseEventContext(), plan, githubReader(env.GH_TOKEN));
  } catch (error) {
    const code = /^(?:PRODUCTION_[A-Z_]+|MAIN_RELEASE_PREPARATION_FAILED|RELEASE_CI_EVENT_NOT_VERIFIED)$/.test(error?.message)
      ? error.message : 'PRODUCTION_PRECHECK_FAILED';
    console.error('::error::' + code);
    process.exitCode = 1;
  }
}
