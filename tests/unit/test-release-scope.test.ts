import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error The protected Actions entry is plain JavaScript.
import { verifyRecoveryRange } from '../../scripts/release/test-release-trigger.mjs';

describe('Node01 first-parent release scope', () => {
  let root: string;
  let source: string;
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'fixture'); };
  const merge = () => { commit(); git('switch', '-q', 'test'); git('merge', '-q', '--no-ff', 'feature', '-m', 'reviewed'); return git('rev-parse','HEAD'); };
  const classify = (sha: string) => execFileSync('python3', ['-I', 'deploy/k8s/test-release-scope.py', source, sha], {encoding: 'utf8'}).trim();
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'release-scope-')); source = join(root, 'source'); mkdirSync(source);
    git('init', '-q', '-b', 'test'); git('config','user.name','test'); git('config','user.email','test@localhost');
    mkdirSync(join(source,'services/voiceprint'), {recursive: true}); mkdirSync(join(source,'src'));
    writeFileSync(join(source,'src/business.py'), 'business'); commit();
    git('switch', '-q', '-c', 'feature');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it('uses the existing Server lane for ordinary application changes', () => {
    writeFileSync(join(source,'src/next.ts'),'test'); expect(classify(merge())).toBe('server');
  });
  it('allows recovery after a reviewed merge and docs, then rejects an unplanned change behind a later docs commit', () => {
    mkdirSync(join(source, 'scripts/release'), { recursive: true });
    writeFileSync(join(source, 'scripts/release/plan.json'), '{}'); commit();
    writeFileSync(join(source, 'src/business.py'), 'included in the same reviewed PR'); merge();
    mkdirSync(join(source, 'docs'));
    writeFileSync(join(source, 'docs/status.md'), 'release notes'); commit();
    expect(() => verifyRecoveryRange(git('rev-parse', 'HEAD'), source)).not.toThrow();
    renameSync(join(source, 'src/business.py'), join(source, 'docs/retired.py')); commit();
    writeFileSync(join(source, 'docs/status.md'), 'updated release notes'); commit();
    expect(() => verifyRecoveryRange(git('rev-parse', 'HEAD'), source)).toThrow('TEST_RELEASE_PLAN_UPDATE_REQUIRED');
  });
  it('rejects a rename across the release boundary', () => {
    renameSync(join(source,'src/business.py'), join(source,'services/voiceprint/app.py'));
    expect(classify(merge())).toBe('mixed');
  });
  it('rejects an unmerged voiceprint commit even if the filenames are allowed', () => {
    writeFileSync(join(source,'services/voiceprint/app.py'),'test'); commit();
    expect(() => classify(git('rev-parse','HEAD'))).toThrow();
  });
  it('routes the verified merge to the protected voiceprint entry and emits one receipt', () => {
    writeFileSync(join(source,'services/voiceprint/app.py'),'test'); const sha = merge();
    git('remote','add','origin',source);
    const control = join(root,'control'), bin = join(root,'bin');
    mkdirSync(join(control,'voiceprint'),{recursive:true}); mkdirSync(bin);
    for (const file of ['verify-from-ecs.sh','release-progress.sh','test-release-scope.py']) cpSync(resolve('deploy/k8s',file),join(control,file));
    const writeExecutable = (file: string, script: string) => writeFileSync(file,'#!/bin/sh\n'+script+'\n',{mode:0o755});
    writeExecutable(join(control,'refresh-test-credentials.sh'), 'printf fresh > "$3"; echo TEST_ACK_CREDENTIAL_REFRESHED');
    writeExecutable(join(control,'voiceprint/release-from-node01.sh'), 'printf \'{"sha":"%s","status":"deployed"}\\n\' "$1"');
    writeExecutable(join(bin,'flock'),'exit 0');
    writeExecutable(join(bin,'curl'), 'printf \'{}\\n\'');
    writeExecutable(join(bin,'jq'), 'cat >/dev/null; exit 0');
    const state = join(root,'state');
    const output = execFileSync('bash',[join(control,'verify-from-ecs.sh'),sha,'--rollout'], { encoding:'utf8', env:{
      ...process.env, PATH:bin+':'+process.env.PATH, HUAHUO_TEST_SOURCE_CHECKOUT:source,
      HUAHUO_TEST_ACR_REPOSITORY:'huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/fixture/server',
      HUAHUO_TEST_ACK_CONTEXT:'test', HUAHUO_TEST_ACK_STATE_DIR:state,
    } });
    expect(JSON.parse(output)).toEqual({sha,status:'deployed'});
    expect(() => readFileSync(join(state,'last-release.json'))).toThrow();
  });
});
