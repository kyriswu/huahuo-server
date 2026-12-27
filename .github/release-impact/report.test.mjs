import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const report = fileURLToPath(new URL('./report.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'huahuo-impact-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  function write(path, contents = '') {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  function commit() {
    git('add', '-A');
    git('-c', 'user.name=Impact test', '-c', 'user.email=ci@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q');
  write('package.json', '{"type":"module"}');
  write('tsconfig.json', '{"compilerOptions":{"module":"NodeNext"}}');
  for (const role of ['api-server', 'admin', 'worker', 'scheduler', 'h5']) {
    write(`src/entrypoints/${role}.ts`, 'export {};');
  }
  function run(base, branch = '', output = '') {
    const env = { ...process.env, GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: output, IMPACT_TARGET_BRANCH: branch };
    return execFileSync(process.execPath, [report, base], { cwd, env, encoding: 'utf8' });
  }
  return { cwd, write, commit, run };
}

test('emits bounded service impact for the current comparison without reusing the release plan', t => {
  const { cwd, write, commit, run } = fixture(t);
  const deployed = commit();
  write('scripts/release/plan.json',JSON.stringify({baseRevision:deployed,services:['api-server']}));
  const base = commit();
  write('admin-ui/App.tsx','export {};');
  const application = commit();
  const output = join(cwd,'.git','impact.out');
  const scope = revision => {
    writeFileSync(output,'');
    run(revision,'test',output);
    return readFileSync(output,'utf8');
  };
  assert.equal(scope(base),'affected_services=admin\n');
  assert.equal(scope('0'.repeat(40)),'affected_services=unknown\n');
  write('docs/release.md','Docs only.');
  const docs = commit();
  assert.equal(scope(application),'affected_services=none\n');
  write('services/voiceprint/Dockerfile','FROM scratch');
  commit();
  assert.equal(scope(docs),'affected_services=voiceprint\n');
});

test('reports cross-process contracts and runtime files outside the import graph', t => {
  const { write, commit, run } = fixture(t);
  const base = commit();
  write('src/modules/media/video-transcription-jobs.ts', 'export const kind = "transcribe";');
  write('src/entrypoints/api-server.ts', 'import "../modules/media/video-transcription-jobs.js";');
  write('src/modules/profile/user-schema.ts', 'export const version = 1;');
  write('deploy/k8s/shared-runtime-grants.sql', 'SELECT 1;');
  write('deploy/k8s/manifests/worker.yaml', 'kind: Deployment');
  write('h5-ui/src/App.tsx', 'export const Page = 1;');
  write('services/voiceprint/Dockerfile', 'FROM scratch');
  write('infra/postgres/init/010-roles.sh', 'echo grants');
  write('resources/runtime-configuration/16c-32g.json', '{}');
  commit();

  const output = run(base);
  assert.match(output, /队列与任务.*video-transcription-jobs\.ts/);
  assert.match(output, /队列与任务.*<code>scheduler<\/code>/);
  assert.match(output, /队列与任务.*<code>worker<\/code>/);
  assert.match(output, /HTTP 契约.*user-schema\.ts/);
  assert.match(output, /数据库迁移与权限.*shared-runtime-grants\.sql/);
  assert.match(output, /部署配置.*manifests\/worker\.yaml/);
  assert.match(output, /页面与客户端调用.*h5-ui\/src\/App\.tsx/);
  assert.match(output, /外部服务与依赖.*services\/voiceprint\/Dockerfile/);
  assert.match(output, /数据库迁移与权限.*infra\/postgres\/init\/010-roles\.sh/);
  assert.match(output, /运行配置.*resources\/runtime-configuration/);
  assert.match(output, /发布前复核仓外调用方/);
});

test('finds previous callers and marks individually unclassified paths for review', t => {
  const { cwd, write, commit, run } = fixture(t);
  write('src/modules/demo/handler.ts', 'export const value = 1;');
  write('src/entrypoints/admin.ts', 'import "../modules/demo/handler.js";');
  write('src/modules/old/deleted.ts', 'export const value = 1;');
  write('src/entrypoints/worker.ts', 'import "../modules/old/deleted.js";');
  const base = commit();
  write('src/modules/demo/handler.ts', 'export const value = 2;');
  write('src/entrypoints/admin.ts', 'export {};');
  rmSync(join(cwd, 'src/modules/old/deleted.ts'));
  write('src/entrypoints/worker.ts', 'export {};');
  write('src/tools/unmapped.ts', 'export const value = 3;');
  write('unknown-runtime-assets/check.py');
  commit();

  const output = run(base);
  assert.match(output, /<code>admin<\/code>（旧版本依赖）.*<code>src\/modules\/demo\/handler\.ts<\/code>/);
  assert.match(output, /<code>worker<\/code>（旧版本依赖）.*<code>src\/modules\/old\/deleted\.ts<\/code>/);
  assert.match(output, /影响待确认 · 候选源码未关联运行入口.*src\/modules\/demo\/handler\.ts/);
  assert.doesNotMatch(output, /候选源码未关联运行入口.*deleted\.ts/);
  assert.match(output, /影响待确认.*src\/tools\/unmapped\.ts/);
  assert.match(output, /影响待确认.*unknown-runtime-assets\/check\.py/);
});

test('marks a missing comparison base for review', t => {
  const { commit, run } = fixture(t);
  commit();
  assert.match(run('0'.repeat(40)), /影响待确认.*基准/);
});

test('checks release plan omissions even when the changes have no import graph', t => {
  const { write, commit, run } = fixture(t);
  const base = commit();
  write('scripts/release/plan.json', JSON.stringify({ baseRevision: base, services: ['api-server'] }));
  write('deploy/k8s/manifests/worker.yaml', 'kind: Deployment');
  commit();

  const output = run(base, 'test');
  assert.match(output, /发布角色复核.*清单未列 <code>worker<\/code>。/);
});

test('finds task writers in ordinary files and flags unresolved local imports', t => {
  const { write, commit, run } = fixture(t);
  write('src/modules/demo/service.ts', 'export const sql = "INSERT INTO task_inputs VALUES (1)";');
  write('src/entrypoints/api-server.ts', 'import "../modules/demo/service.js";');
  const base = commit();
  write('src/modules/demo/service.ts', 'import "./missing.js";');
  write('src/modules/demo/submit.ts', 'export function submit() { return enqueueIntent(tx, id); }');
  commit();

  const output = run(base);
  assert.match(output, /队列与任务.*<code>src\/modules\/demo\/service\.ts<\/code>/);
  assert.match(output, /队列与任务.*<code>src\/modules\/demo\/submit\.ts<\/code>/);
  assert.match(output, /影响待确认 · 未解析的本地导入.*\.\/missing\.js/);
});

test('keeps a manifest-only workload in scope, including a removed manifest', t => {
  const { cwd, write, commit, run } = fixture(t);
  rmSync(join(cwd, 'src/entrypoints/h5.ts'));
  write('deploy/k8s/manifests/h5.yaml', 'kind: Deployment');
  const base = commit();
  rmSync(join(cwd, 'deploy/k8s/manifests/h5.yaml'));
  write('scripts/release/plan.json', JSON.stringify({ baseRevision: base, services: ['api-server'] }));
  commit();

  const output = run(base, 'test');
  assert.match(output, /部署配置.*h5\.yaml.*复核角色 <code>h5<\/code>。/);
  assert.match(output, /发布角色复核.*清单未列 <code>h5<\/code>。/);
});

test('finds a durable queue write split over lines with a qualified table name', t => {
  const { write, commit, run } = fixture(t);
  const base = commit();
  write('src/modules/example/service.ts', 'export const sql = `INSERT INTO\n  public."task_outbox" VALUES (1)`;');
  write('src/modules/example/unrelated.ts', 'export const query = "INSERT INTO task_outbox_archive VALUES (1)";');
  commit();
  const output = run(base);
  assert.match(output, /队列与任务.*<code>src\/modules\/example\/service\.ts<\/code>/);
  assert.doesNotMatch(output, /队列与任务.*unrelated\.ts/);
});

test('traces callers when only an entrypoint has changed', t => {
  const { write, commit, run } = fixture(t);
  write('src/entrypoints/worker-audio.ts', 'import "./worker.js";');
  const base = commit();
  write('src/entrypoints/worker.ts', 'export const version = 2;');
  commit();
  assert.match(run(base), /受影响的独立运行入口.*worker-audio\.ts/);
});

test('keeps a static H5 page change within the H5 release plan', t => {
  const { write, commit, run } = fixture(t);
  const base = commit();
  write('h5-ui/index.html', '<p>Privacy policy</p>');
  write('h5-ui/src/style.css', 'body { color: black; }');
  write('shared-ui/asset-graph/remote.js', 'export const graph = {};');
  write('scripts/release/plan.json', JSON.stringify({ baseRevision: base, services: ['h5'] }));
  commit();
  const output = run(base, 'test');
  assert.match(output, /页面与客户端调用.*复核角色 <code>h5<\/code>。/);
  assert.match(output, /共享前端组件.*复核角色 <code>h5<\/code>。/);
  assert.doesNotMatch(output, /发布角色复核|文件未归类/);
});
