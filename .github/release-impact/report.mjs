import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cruise } from 'dependency-cruiser';

const roles = ['api-server', 'admin', 'worker', 'scheduler', 'h5', 'web'];
const databaseRoles = roles.filter(role => !['h5', 'web'].includes(role));
const entrypoints = roles.map(role => `src/entrypoints/${role}.ts`);
const planPath = 'scripts/release/plan.json';
const sha = /^[a-f0-9]{40}$/;
const source = /^src\/.*\.[cm]?[jt]sx?$/;
const standaloneEntrypoint = /^src\/entrypoints\/(?!runtime\.ts$)[^/]+\.ts$/;
const maxBuffer = 32 * 1024 * 1024;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer });
const code = value => '<code>' + value.replace(/[&<>\r\n]/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '\r': '\\r', '\n': '\\n',
})[char]) + '</code>';
const list = paths => paths.slice(0, 10).map(code).join('、') + (paths.length > 10 ? ` 等 ${paths.length} 项` : '');

const taskPaths = /^src\/(?:entrypoints\/(?:worker(?:-audio)?|scheduler)\.ts$|modules\/(?:tasks\/|rag\/repository\.ts$|.*\/(?:[-\w]+-)?(?:jobs|publisher|queue|outbox|consumer)\.ts$))/;
const deploymentPaths = /^(?:\.env(?:\.|$)|(?:.*\/)?(?:docker-)?compose(?:[.-][^/]*)?\.ya?ml$|\.dockerignore$|Dockerfile(?:\.[^/]*)?$|deploy\/k8s\/(?:config\/|manifests\/))/;
const rules = [
  ['数据库迁移与权限', /^(?:migrations\/|infra\/postgres\/init\/|src\/db\/|deploy\/k8s\/(?:shared-runtime-grants\.sql|migrate-with-runtime-grants\.mjs|manifests\/migrate-job\.yaml)$|scripts\/release\/.*\.sql$)/,
    '核对旧库升级、存量数据、新旧读写者与运行账号权限。现有验证入口为 PostgreSQL 集成测试中的 migration-upgrade 和 release-gates。', databaseRoles],
  ['数据库读写', /^src\/.*\/(?:[-\w]+-)?repositor(?:y|ies)(?:\/|\.ts$)/,
    '核对事务、查询与存量数据兼容，关注共享表的读写者。'],
  ['队列与任务', taskPaths,
    '核对任务类型、旧载荷、Outbox 投递、幂等和重试。现有验证入口为 PostgreSQL/Redis 集成测试中的 tasks。', ['api-server', 'scheduler', 'worker']],
  ['HTTP 契约', /^(?:src\/(?:apps\/(?:api-server|admin|base)\.ts$|contracts\/|http\/|modules\/.*\/(?:[-\w]+-)?(?:routes?|schemas?|callbacks?)\.ts$)|(?:.*\/)?openapi(?:[-.][^/]*)?\.(?:json|ya?ml)$)/,
    '核对方法、路径、载荷、错误码和鉴权。现有验证入口为 tests/contract，发布前复核仓外调用方。'],
  ['运行配置', /^(?:resources\/runtime-configuration\/|src\/(?:config\/|modules\/runtime-settings\/|entrypoints\/runtime\.ts$))/,
    '核对默认值、必填值和角色注入。现有验证入口为 PostgreSQL/Redis 集成测试中的 runtime-configuration。'],
  ['部署配置', deploymentPaths,
    '核对镜像入口、环境变量、服务地址和权限。Server CI 校验 Compose 模板和 ACK 工作负载渲染。'],
  ['管理端页面', /^admin-ui\//, '核对后台 HTTP 契约和构建产物。', ['admin']],
  ['共享前端组件', /^shared-ui\//, '核对 H5 构建产物及 Web 嵌入行为。', ['h5']],
  ['页面与客户端调用', /^(?:h5-ui\/|src\/(?:apps|entrypoints)\/h5\.ts$)/,
    '核对 H5 构建产物。涉及页面请求时复核 API 路径和响应契约。', ['h5']],
  ['Web 页面与客户端调用', /^(?:web-ui\/|src\/(?:apps|entrypoints)\/web\.ts$)/, '核对 Web 构建产物、路由和 API 契约。', ['web']],
  ['外部服务与依赖', /^(?:pnpm-lock\.yaml$|package\.json$|services\/|src\/integrations\/|deploy\/k8s\/voiceprint\/)/,
    '核对服务间协议、权限和共享资源。现有验证入口为 tests/contract 和相关隔离集成用例。'],
];
const reviewOnly = /^(?:\.github\/(?:release-impact\/|pull_request_template\.md$|workflows\/release-smoke-check\.yml$)|docs\/|specs\/|tests\/|(?:.*\/)?(?:README|AGENTS|CHANGELOG|LICENSE)(?:\.[^/]*)?$)/;

function diff(base, head) {
  const fields = git('diff', '--name-status', '--no-renames', '-z', base, head, '--').split('\0');
  fields.pop();
  const changes = [];
  for (let i = 0; i < fields.length; i += 2) changes.push({ status: fields[i], path: fields[i + 1] });
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function hasBase(base, head) {
  return sha.test(base ?? '') && base !== '0'.repeat(40)
    && spawnSync('git', ['merge-base', '--is-ancestor', base, head], { stdio: 'ignore' }).status === 0;
}

function loadPlan(head) {
  const plan = JSON.parse(git('show', `${head}:${planPath}`));
  if (!sha.test(plan.baseRevision ?? '') || !Array.isArray(plan.services)
      || !plan.services.every(role => roles.includes(role))) throw Error('invalid release plan');
  return plan;
}

async function graph(root) {
  const { output, exitCode } = await cruise(['src'], {
    baseDir: root,
    doNotFollow: 'node_modules/',
    outputType: 'json',
    tsConfig: { fileName: join(root, 'tsconfig.json') },
    tsPreCompilationDeps: true,
  });
  const { modules } = JSON.parse(output);
  if (exitCode || !modules?.length) throw Error('dependency-cruiser graph unavailable');

  const files = new Set(modules.filter(module => source.test(module.source) && !module.couldNotResolve).map(module => module.source));
  const reverse = new Map();
  const forward = new Map();
  const unresolved = [];
  for (const { source: importer, dependencies } of modules) {
    if (!files.has(importer)) continue;
    for (const dep of dependencies ?? []) {
      if (dep.couldNotResolve && /^(?:\.|#)/.test(dep.module)) unresolved.push({ importer, module: dep.module });
      if (dep.couldNotResolve || !files.has(dep.resolved)) continue;
      if (!reverse.has(dep.resolved)) reverse.set(dep.resolved, new Set());
      reverse.get(dep.resolved).add(importer);
      if (!forward.has(importer)) forward.set(importer, new Set());
      forward.get(importer).add(dep.resolved);
    }
  }
  const runtimeFiles = reach(forward, [...files].filter(file => standaloneEntrypoint.test(file)));
  return { files, reverse, runtimeFiles, unresolved };
}

async function archivedGraph(base) {
  const root = mkdtempSync(join(tmpdir(), 'huahuo-release-impact-'));
  try {
    const archive = execFileSync('git', ['archive', base, 'src', 'tsconfig.json', 'package.json'], { maxBuffer });
    execFileSync('tar', ['-xf', '-', '-C', root], { input: archive, maxBuffer });
    return await graph(realpathSync(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function reach(edges, seeds, next = new Map()) {
  const queue = seeds.filter(file => !next.has(file));
  for (const file of queue) next.set(file, null);
  for (const file of queue) {
    for (const neighbor of edges.get(file) ?? []) {
      if (next.has(neighbor)) continue;
      next.set(neighbor, file);
      queue.push(neighbor);
    }
  }
  return next;
}

const graphs = new Map();
function graphFor(revision) {
  if (!graphs.has(revision)) {
    graphs.set(revision, archivedGraph(revision).catch(error => {
      console.warn(`Unable to analyze imports at ${revision}: ${error.message}`);
    }));
  }
  return graphs.get(revision);
}

function trace(graph, sources) {
  if (!graph) return new Map();
  const seeds = sources.filter(file => graph.files.has(file));
  const paths = reach(graph.reverse, seeds.filter(file => !entrypoints.includes(file)));
  // Prefer paths to changed implementations, then trace callers of changed entrypoints too.
  return reach(graph.reverse, seeds.filter(file => entrypoints.includes(file)), paths);
}

function rolePath(paths, entrypoint) {
  if (!paths.has(entrypoint)) return '';
  const path = [];
  for (let file = entrypoint; file; file = paths.get(file)) path.push(code(file));
  return path.join(' → ');
}

function deploymentRoles(files) {
  const mapped = new Set();
  for (const file of files) {
    const role = /^deploy\/k8s\/(?:manifests|config)\/(api|admin|scheduler|worker|h5|web)(?:[.-])/.exec(file)?.[1];
    if (role) mapped.add(role === 'api' ? 'api-server' : role);
    else {
      const shared = /\/(?:db-runtime\.env\.example|migrate\.env\.example|migrate-job\.yaml)$/.test(file) ? databaseRoles : roles;
      for (const sharedRole of shared) mapped.add(sharedRole);
    }
  }
  return [...mapped];
}

// Direct SQL and enqueue calls link processes even when their TypeScript imports do not.
function taskReferences(revision, files) {
  const matches = [];
  for (let i = 0; i < files.length; i += 128) {
    const result = spawnSync('git', ['--literal-pathspecs', 'grep', '-ilzw', '-e', 'enqueueIntent', '-e', 'task_inputs', '-e', 'task_outbox',
      revision, '--', ...files.slice(i, i + 128)], { encoding: 'utf8', maxBuffer });
    if (result.error || ![0, 1].includes(result.status)) {
      throw result.error ?? Error('Unable to find queue references at ' + revision + ': ' + result.stderr);
    }
    for (const path of result.stdout.split('\0')) {
      if (path) matches.push(path.slice(revision.length + 1));
    }
  }
  return matches;
}

async function describe({ title, base, head, changes, plan }) {
  const changed = changes.map(change => change.path);
  const sources = changed.filter(file => source.test(file));
  const before = changes.filter(change => change.status !== 'A' && source.test(change.path)).map(change => change.path);
  const after = changes.filter(change => change.status !== 'D' && source.test(change.path)).map(change => change.path);
  const removed = changes.filter(change => change.status === 'D' && source.test(change.path)).map(change => change.path);
  const currentGraph = after.length ? await graphFor(head) : undefined;
  const old = before.length ? await graphFor(base) : undefined;
  const current = trace(currentGraph, after);
  const previous = trace(old, before);
  const moduleNames = paths => [...new Set([...paths].map(path => /^src\/modules\/([^/]+)\//.exec(path)?.[1]).filter(Boolean))].sort();
  const direct = moduleNames(changed);
  const indirect = moduleNames([...current.keys(), ...previous.keys()]).filter(name => !direct.includes(name));

  const output = [
    `### ${title}`,
    '',
    `${code(base)} → ${code(head)}，共 ${changed.length} 个变更文件。`,
    '',
    `- **直接变更业务模块** ${direct.map(code).join('、') || '无'}`,
    `- **导入图发现的下游业务模块** ${indirect.map(code).join('、') || '无'}`,
    `- **后端源码变更** ${sources.length ? list(sources) : '无'}`,
    '',
    '**沿导入图可达的运行角色**',
    '',
  ];
  const reachable = new Set();
  for (const [i, role] of roles.entries()) {
    const now = rolePath(current, entrypoints[i]);
    const then = rolePath(previous, entrypoints[i]);
    if (now) output.push(`- ${code(role)} · ${now}`);
    if (then && (!now || (then !== now && then !== code(entrypoints[i])))) {
      output.push(`- ${code(role)}（旧版本依赖） · ${then}`);
    }
    if (now || then) reachable.add(role);
  }
  if (!reachable.size) output.push('- 导入图未找到直达角色的路径。');
  const standalone = [...new Set([...current.keys(), ...previous.keys()])]
    .filter(file => standaloneEntrypoint.test(file) && !entrypoints.includes(file)).sort();
  if (standalone.length) output.push(`- **受影响的独立运行入口** ${list(standalone)}。`);

  // A control branch can own a workload manifest without carrying that role's application source.
  const roleFiles = new Set([...changed, ...git('ls-tree', '-r', '--name-only', '-z', head, '--',
    'src/entrypoints', 'deploy/k8s/manifests').split('\0')]);
  const queueFiles = new Set([...taskReferences(head, after), ...taskReferences(base, before)]);
  const candidates = new Set(reachable);
  if (changed.some(file => /^(?:services\/voiceprint\/|deploy\/k8s\/voiceprint\/)/.test(file))) candidates.add('voiceprint');
  const classified = new Set();
  const risks = rules.flatMap(([label, pattern, review, affected = []]) => {
    const matches = changed.filter(file => pattern.test(file) || (pattern === taskPaths && queueFiles.has(file)));
    if (!matches.length) return [];
    const related = pattern === deploymentPaths ? deploymentRoles(matches) : affected;
    const listed = roles.filter((role, i) => related.includes(role) && (roleFiles.has(entrypoints[i])
      || roleFiles.has(`deploy/k8s/manifests/${role === 'api-server' ? 'api' : role}.yaml`)));
    for (const file of matches) classified.add(file);
    for (const role of listed) candidates.add(role);
    const roleNote = listed.length ? `复核角色 ${list(listed)}。 ` : '';
    return [`- **${label}** ${list(matches)}。 ${roleNote}${review}`];
  });
  if (removed.length) risks.push(`- **源码删除或改名** 复核基准版本的依赖 ${list(removed)}。`);
  if (plan) {
    const omitted = roles.filter(role => candidates.has(role) && !plan.services.includes(role));
    if (omitted.length) risks.push(`- **发布角色复核** 导入图或契约规则提示以下角色，清单未列 ${list(omitted)}。结合改动确认发布范围。`);
  }
  for (const [revision, graph, files] of [['候选', currentGraph, after], ['基准', old, before]]) {
    if (!files.length) continue;
    if (!graph) {
      risks.push(`- **影响待确认** ${revision}导入图不可用。`);
      continue;
    }
    const missing = files.filter(file => !graph.files.has(file));
    const unlinked = files.filter(file => graph.files.has(file) && !graph.runtimeFiles.has(file));
    if (missing.length) risks.push(`- **影响待确认 · ${revision}源码未入图** ${list(missing)}。`);
    if (unlinked.length) risks.push(`- **影响待确认 · ${revision}源码未关联运行入口** ${list(unlinked)}。复核动态注册和独立入口。`);
  }
  const unclassified = changed.filter(file => file !== planPath && !source.test(file) && !classified.has(file) && !reviewOnly.test(file));
  if (unclassified.length) risks.push(`- **影响待确认 · 文件未归类** ${list(unclassified)}。`);
  const unresolved = new Set();
  for (const graph of [currentGraph, old]) {
    for (const { importer, module } of graph?.unresolved ?? []) {
      if (graph.runtimeFiles.has(importer) || sources.includes(importer)) unresolved.add(`${importer} → ${module}`);
    }
  }
  if (unresolved.size) risks.push(`- **影响待确认 · 未解析的本地导入** ${list([...unresolved].sort())}。`);
  output.push('', '**风险复核**', '', ...(risks.length ? risks : ['- 此比较区间未命中已配置的风险规则。']), '');
  const affected = [...roles, 'voiceprint'].filter(role => candidates.has(role));
  const unknown = risks.some(risk => risk.startsWith('- **影响待确认'))
    || (!affected.length && changed.some(file => !reviewOnly.test(file)));
  const scope = affected.length ? affected.join(',') + (unknown ? ':partial' : '') : unknown ? 'unknown' : 'none';
  return { output, scope };
}

const head = process.argv[3] ?? git('rev-parse', 'HEAD').trim();
if (!sha.test(head)) throw Error('candidate must be a full commit SHA');
const base = process.argv[2] ?? process.env.IMPACT_BASE_SHA;
const branch = process.env.IMPACT_TARGET_BRANCH;
const ranges = [];
const output = [
  '## Server 变更影响报告',
  '',
  '本报告依据静态导入（含类型引用）和契约文件规则。验证入口指向现有检查，实际结果请查看 CI 对应任务。动态依赖及仓外调用方需结合变更复核。',
  '',
];
const validBase = hasBase(base, head);
if (validBase) {
  ranges.push({ title: '本次提交差异', base, head, changes: diff(base, head) });
} else {
  output.push('- **影响待确认** 提交比较基准缺失或不是候选的祖先，无法生成该范围。', '');
}

if ((branch === 'test' || branch === 'main') && (!validBase || ranges[0].changes.some(change => change.path === planPath))) {
  let plan;
  try {
    plan = loadPlan(head);
  } catch {
    output.push('- 无法读取候选提交的发布清单。', '');
  }
  if (plan && hasBase(plan.baseRevision, head)) {
    const title = '发布清单声明的累计差异';
    output.push('- 累计差异使用清单声明的 SHA，实际部署基准由现有发布流程核验。', '');
    if (plan.baseRevision === base && validBase) Object.assign(ranges[0], { title: '本次提交和发布清单差异（同基准）', plan });
    else ranges.push({ title, base: plan.baseRevision, head, changes: diff(plan.baseRevision, head), plan });
  } else if (plan) {
    output.push('- 发布清单声明的基准不可用或不是候选的祖先。', '');
  }
}

let affectedServices = 'unknown';
for (const [index, range] of ranges.entries()) {
  const result = await describe(range);
  output.push(...result.output);
  if (index === 0 && validBase) affectedServices = result.scope;
}
const report = output.join('\n') + '\n';
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
else process.stdout.write(report);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `affected_services=${affectedServices}\n`);
