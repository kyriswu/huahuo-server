import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const refresh = fileURLToPath(new URL('../../deploy/k8s/refresh-test-credentials.sh', import.meta.url));
const endpoint = 'https://nlb-l54zc5eubobvslm0cu.cn-beijing.nlb.aliyuncsslb.com:6443';
const cluster = 'c9a2fc630daa742ee85b5d0e2e7bbbaac';
const token = 'fixture.new.signature';
const fakeCli = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
const binary = require('node:path').basename(process.argv[1]);
let action;
let value;
if (binary === 'curl') {
  const url = args.at(-1);
  action = url.endsWith('/api/token') ? 'metadata-token' : url.endsWith('/instance-id') ? 'instance'
    : url.endsWith('/security-credentials/') ? 'role' : 'metadata-credentials';
  fs.appendFileSync(env.FIXTURE_CALLS, action + '\n');
  if (env.FIXTURE_FAILURE === 'metadata') { console.error('fixture-private-key'); process.exit(1); }
  if (action === 'metadata-token') console.log('metadata-session');
  else if (action === 'instance') console.log(env.FIXTURE_FAILURE === 'instance' ? 'i-other' : 'i-2zeaydxol26pp3dxg1ak');
  else if (action === 'role') console.log('existing-node-role');
  else console.log(JSON.stringify({ Code: 'Success', AccessKeyId: 'STS.fixture', AccessKeySecret: 'fixture-cloud-secret',
    SecurityToken: 'fixture-sts-token', Expiration: new Date(Date.now()+3600000).toISOString().replace(/\.\d{3}Z$/, 'Z') }));
  process.exit(0);
} else if (binary === 'aliyun' && args[0] === 'sts') {
  action = 'account'; value = { AccountId: env.FIXTURE_FAILURE === 'account' ? 'other' : '1472289886746775' };
} else if (binary === 'aliyun') {
  action = 'cloud';
  assert.equal(env.ALIBABA_CLOUD_IGNORE_PROFILE, 'TRUE');
  assert.equal(env.ALIBABA_CLOUD_CLI_PLUGIN_AUTO_INSTALL, 'false');
  assert.deepEqual(args, ['cs','DescribeClusterUserKubeconfig','--region','cn-beijing',
    '--ClusterId','c9a2fc630daa742ee85b5d0e2e7bbbaac','--PrivateIpAddress','true',
    '--TemporaryDurationMinutes','15','--retry-count','0','--yes']);
  const user = { 'client-certificate-data': 'Y2VydA==', 'client-key-data': 'fixture-private-key' };
  if (env.FIXTURE_FAILURE === 'exec') user.exec = { command: 'untrusted-command' };
  value = { expiration: new Date(Date.now()+900000).toISOString().replace(/\.\d{3}Z$/, 'Z'), config: JSON.stringify({
    apiVersion: 'v1', kind: 'Config', 'current-context': 'issuer',
    clusters: [{ name: 'ack', cluster: { server: env.FIXTURE_FAILURE === 'endpoint' ? 'https://other.invalid' : env.FIXTURE_ENDPOINT,
      'certificate-authority-data': 'Y2E=' } }],
    contexts: [{ name: 'issuer', context: { cluster: 'ack', user: 'issuer' } }], users: [{ name: 'issuer', user }],
  }) };
  if (env.FIXTURE_FAILURE === 'cloud-expiry') value.expiration = '2000-01-01T00:00:00Z';
  if (['proxy', 'insecure'].includes(env.FIXTURE_FAILURE)) {
    const config = JSON.parse(value.config);
    if (env.FIXTURE_FAILURE === 'proxy') config.clusters[0].cluster['proxy-url'] = 'http://other.invalid';
    else config.clusters[0].cluster['insecure-skip-tls-verify'] = true;
    value.config = JSON.stringify(config);
  }
} else {
  const config = JSON.parse(fs.readFileSync(args[args.indexOf('--kubeconfig') + 1], 'utf8'));
  if (args.includes('config')) { action = 'config'; value = config; }
  else if (args.includes('create')) {
    action = 'issue';
    assert(args.includes('--raw=/api/v1/namespaces/ns-applications/serviceaccounts/huahuo-server-test-release/token'));
    assert.deepEqual(JSON.parse(fs.readFileSync(0, 'utf8')), {
      apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec: { expirationSeconds: 7200 },
    });
    const expiry = env.FIXTURE_FAILURE === 'expiry' ? 1000 : env.FIXTURE_FAILURE === 'short-budget' ? 3600000 : 7200000;
    value = { status: { token: 'fixture.new.signature', expirationTimestamp: new Date(Date.now()+expiry).toISOString().replace(/\.\d{3}Z$/, 'Z') } };
    if (env.FIXTURE_FAILURE === 'token') value.status.token = 'invalid-token';
  } else {
    assert.deepEqual(config.users, [{ name: 'huahuo-server-test-release', user: { token: 'fixture.new.signature' } }]);
    assert.equal(config['current-context'], 'huahuo-server-test');
    if (args.includes('whoami')) {
      action = 'whoami';
      value = { status: { userInfo: { username: env.FIXTURE_FAILURE === 'identity' ? 'other-user' : 'system:serviceaccount:ns-applications:huahuo-server-test-release' } } };
    } else {
      action = 'get'; assert(args.includes('deployment/huahuo-api')); value = 'yes';
    }
  }
}
fs.appendFileSync(env.FIXTURE_CALLS, action + '\n');
if (action === env.FIXTURE_FAILURE && action !== 'account') { console.error('fixture-private-key fixture-cloud-secret'); process.exit(1); }
console.log(action === 'get' ? value : JSON.stringify(value));
`;

function runRefresh(failure = '', missing = false) {
  const root = mkdtempSync(join(tmpdir(), 'server-credentials-'));
  try {
    const directory = join(root, 'run');
    mkdirSync(directory, { mode: 0o700 });
    const destination = join(directory, 'test-kubeconfig');
    const original = join(root, 'original');
    writeFileSync(original, 'expired-kubeconfig', { mode: 0o600 });
    if (failure === 'symlink') symlinkSync(original, destination);
    else if (!missing) writeFileSync(destination, 'expired-kubeconfig', { mode: 0o600 });
    const calls = join(root, 'calls');
    writeFileSync(calls, '');
    for (const binary of ['aliyun', 'kubectl', 'curl']) writeFileSync(join(root, binary), `#!${process.execPath}\n${fakeCli}`, { mode: 0o700 });
    writeFileSync(join(root, 'timeout'), '#!/bin/bash\nshift\nshift\nexec "$@"\n', { mode: 0o700 });
    writeFileSync(join(root, 'flock'), '#!/bin/bash\n[[ "$FIXTURE_FAILURE" != busy ]]\n', { mode: 0o700 });
    const result = spawnSync('bash', [refresh, 'cn-beijing', cluster, destination], {
      encoding: 'utf8', timeout: 10000,
      env: { PATH: `${root}:${process.env.PATH}`, ALIBABA_CLOUD_ACCESS_KEY_ID: 'inherited-id-must-be-ignored',
        ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'inherited-secret', ALIBABA_CLOUD_SECURITY_TOKEN: 'inherited-token',
        FIXTURE_FAILURE: failure, FIXTURE_ENDPOINT: endpoint, FIXTURE_CALLS: calls },
    });
    const content = readFileSync(destination, 'utf8');
    return { result, content, calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
      files: readdirSync(directory), mode: statSync(destination).mode & 0o777, original: readFileSync(original, 'utf8') };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

it.each([false, true])('refreshes an expired or absent kubeconfig without using its credentials (missing %s)', missing => {
  const { result, content, calls, files, mode } = runRefresh('', missing);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(content).users).toEqual([{ name: 'huahuo-server-test-release', user: { token } }]);
  expect(content).not.toContain('client-key-data');
  expect(calls).toEqual(['metadata-token', 'instance', 'role', 'metadata-credentials', 'account', 'cloud', 'config', 'issue', 'whoami', 'get']);
  expect(files).toEqual(['test-kubeconfig']);
  expect(mode).toBe(0o600);
});

it.each([
  ['cloud','CLOUD_ACCESS_FAILED'], ['config','CONFIG_INVALID'], ['endpoint','TARGET_MISMATCH'],
  ['exec','CONFIG_INVALID'], ['issue','TOKEN_ISSUE_FAILED'], ['expiry','TOKEN_INVALID'],
  ['identity','VERIFY_FAILED'], ['get','VERIFY_FAILED'],
  ['proxy','CONFIG_INVALID'], ['insecure','CONFIG_INVALID'], ['cloud-expiry','CONFIG_INVALID'],
  ['token','TOKEN_INVALID'], ['busy','BUSY'],
  ['metadata','METADATA_FAILED'], ['instance','TARGET_MISMATCH'], ['account','TARGET_MISMATCH'],
  ['short-budget','TOKEN_INVALID'],
])('preserves the old kubeconfig and removes temporary credentials on %s failure', (failure, code) => {
  const { result, content, files, calls } = runRefresh(failure);
  expect(result.status).toBe(1);
  expect(result.stderr.trim()).toBe(`TEST_ACK_CREDENTIAL_${code}`);
  expect(result.stdout + result.stderr).not.toContain('fixture-private-key');
  expect(result.stdout + result.stderr).not.toContain('fixture-cloud-secret');
  expect(content).toBe('expired-kubeconfig');
  expect(files).toEqual(['test-kubeconfig']);
  if (['endpoint', 'exec', 'config', 'cloud'].includes(failure)) expect(calls).not.toContain('issue');
});

it('refuses a symlink destination before requesting credentials', () => {
  const { result, calls, original } = runRefresh('symlink');
  expect(result.status).toBe(1);
  expect(calls).toEqual([]);
  expect(original).toBe('expired-kubeconfig');
});
