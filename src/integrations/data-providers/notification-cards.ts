import type { AppConfig } from '../../config/config.js';
import { authMessageMaxBytes, type FeishuCard } from '../auth-messages.js';
import { endpointId, modules, operations, providerNames, sources, type ProviderId } from './catalog.js';
import type { HealthCause } from './health.js';

type Settings = Pick<AppConfig, 'appEnv' | 'providerMentionUserIds'>;
type Kind = 'abnormal' | 'recovered' | 'balance';
const titles = { abnormal: '接口异常', recovered: '接口恢复', balance: '余额不足' };
const reasons: Record<HealthCause, [string, string]> = {
  PAUSED: ['主动检查', '供应商已暂停接口 · `PAUSED`'],
  UNHEALTHY_ZERO: ['主动检查', '供应商报告接口异常 · `UNHEALTHY_ZERO`'],
  UNAVAILABLE: ['实际调用', '供应商已暂停该能力 · `capability_paused`'],
  FAILURES: ['实际调用', '5 分钟内 3 组不同请求发生技术失败'],
  SUCCESS: ['实际调用', '请求成功'],
  HEALTHY: ['主动检查', '供应商报告接口正常'],
};

const beijing = (at: number) => new Date(at + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
const markdown = (content: string) => ({tag: 'markdown', content});
const badge = (label: string) => "<text_tag color='neutral'>" + label + '</text_tag>';
const column = (elements: object[], weight = 1) => ({
  tag: 'column', width: 'weighted', weight, vertical_spacing: '4px', elements,
});
const row = (...columns: object[]) => ({tag: 'column_set', flex_mode: 'none', columns});
const details = (elements: object[]) => row({...column(elements), vertical_spacing: '8px'});
const metadata = (at: number, label: string, value: string) => row(
  column([markdown('**检测时间（北京时间）**'), markdown(beijing(at))], 3),
  column([markdown('**' + label + '**'), markdown(value)], 2),
);

function card(config: Settings, kind: Kind, providers: string, count: string, elements: object[]): FeishuCard {
  const color = kind === 'recovered' ? 'green' : 'orange';
  const title = '花火服务端 · ' + titles[kind];
  const heading = {...row(
    {...column([
      {...markdown("**<font color='" + color + "'>" + title + '</font>** ' + badge(config.appEnv)), text_size: 'heading'},
      {tag: 'div', text: {tag: 'plain_text', content: providers, text_color: color}},
    ]), vertical_align: 'center', padding: '12px 0px 12px 12px'},
    {tag: 'column', width: 'auto', vertical_align: 'center', padding: '12px', elements: [
      {...markdown("**<font color='" + color + "'>" + count + '</font>**'), text_size: 'heading-2', text_align: 'right'},
    ]},
  ), background_style: color + '-50'};
  if (kind !== 'recovered' && config.providerMentionUserIds?.length) {
    elements.push(markdown('**负责人**　' + config.providerMentionUserIds.map(id => '<at id=' + id + '></at>').join(' ')));
  }
  return {
    schema: '2.0',
    config: {update_multi: true, width_mode: 'default', summary: {content: [title, config.appEnv, providers, count].join(' · ')}},
    body: {padding: '0px', vertical_spacing: '0px', elements: [
      heading, row({...column(elements), padding: '12px', vertical_spacing: '8px'}),
    ]},
  };
}

export function lowBalanceCard(config: Settings, at: number, low: {provider: ProviderId; display: string}[]) {
  return card(config, 'balance', low.map(item => providerNames[item.provider]).join('、'), low.length + ' 家余额不足', [
    metadata(at, '告警阈值', '低于 5 元'),
    {tag: 'hr'},
    details(low.map(item => markdown('**' + providerNames[item.provider] + '**　' + item.display))),
    markdown('请及时充值，避免影响接口调用。'),
  ]);
}

export interface EndpointChange { id: string; cause: HealthCause; since: number }
type EndpointKind = Exclude<Kind, 'balance'>;

// A single physical request can be registered by several business modules.
const catalog = new Map<string, typeof operations>();
for (const op of operations) {
  const id = endpointId(op);
  catalog.set(id, [...(catalog.get(id) ?? []), op]);
}
function endpointCard(config: Settings, at: number, kind: EndpointKind, changes: EndpointChange[]) {
  const recovered = kind === 'recovered';
  const providers = new Set<string>();
  const affected = new Set<string>();
  const rows = changes.map(change => {
    const uses = catalog.get(change.id)!;
    const op = uses[0]!;
    const names = [...new Set(uses.map(use => modules[use.module]))];
    for (const name of names) affected.add(name);
    const provider = providerNames[op.provider];
    providers.add(provider);
    const reason = change.cause === 'UNAVAILABLE' && op.provider === 'justone'
      ? '接口不存在或已失效 · `300`' : reasons[change.cause][1];
    return {op, provider, names, change, reason};
  });
  const sharedReason = rows.every(item => item.reason === rows[0]!.reason) ? rows[0]!.reason : undefined;
  const checks = new Set(changes.map(item => reasons[item.cause][0]));
  const items = rows.map(({op, provider, names, change, reason}) => {
    const name = [providers.size > 1 ? provider : '', sources[op.source], op.label].filter(Boolean).join(' · ');
    const lines = [
      '**' + name + '**  ' + names.map(badge).join(' '),
      badge(op.method) + "  <font color='grey'>" + op.path + '</font>',
    ];
    if (!sharedReason) lines.push(reasons[change.cause][0] + ' · ' + reason);
    if (recovered) {
      const duration = Math.max(0, Math.floor((at - change.since) / 60_000));
      lines.push("<font color='grey'>首次发现 " + beijing(change.since) + '，持续 ' + duration + ' 分钟</font>');
    }
    return markdown(lines.join('\n'));
  });
  const elements: object[] = [
    metadata(at, '检测方式', [...checks].join('、')),
    {tag: 'hr'},
    details([
      markdown('**潜在影响模块**　' + [...affected].map(name => name === modules.import ? '链接解析（链接识别）' : name).join('、')),
      markdown(recovered ? '**恢复接口明细**' : '**异常接口明细**'),
      ...items,
    ]),
  ];
  if (sharedReason) elements.push({tag: 'hr'}, markdown((recovered ? '**恢复依据**　' : '**异常原因**　') + sharedReason));
  return card(config, kind, [...providers].join('、'), changes.length + (recovered ? ' 个恢复' : ' 个异常'), elements);
}

export function endpointCards(config: Settings, at: number, kind: EndpointKind, changes: EndpointChange[]):
  {card: FeishuCard; changes: EndpointChange[]}[] {
  if (!changes.length) return [];
  const card = endpointCard(config, at, kind, changes);
  if (changes.length > 1 && Buffer.byteLength(JSON.stringify({card})) > authMessageMaxBytes) {
    const middle = Math.ceil(changes.length / 2);
    return [...endpointCards(config, at, kind, changes.slice(0, middle)), ...endpointCards(config, at, kind, changes.slice(middle))];
  }
  return [{card, changes}];
}
