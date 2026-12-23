import { Button, Input, InputNumber, Popconfirm, Radio } from 'antd';
import { useState } from 'react';
import { drawValues } from '../../src/modules/app-configs/random-fields';
import type { RandomGroup, TemplateField } from '../../src/modules/app-configs/template';

function newGroup(name: string, values: string[] = [], count = 1): RandomGroup {
  return { id: 'g_' + crypto.randomUUID(), name, count, values };
}

type Props = { field: TemplateField; change: (patch: Partial<TemplateField>) => void };

export function RandomSettings({ field, change }: Props) {
  const { groups, options, defaultValue } = field;
  const [sample, setSample] = useState<string[]>([]);
  const [draft, setDraft] = useState<Partial<TemplateField>>();
  function switchMode(grouped: boolean) {
    setSample([]);
    setDraft({ groups, options, defaultValue });
    if (draft) return change(draft);
    if (grouped) {
      const first = newGroup('第 1 组', options?.map(o => o.value), Number(defaultValue ?? 1));
      change({ groups: [first], options: undefined, defaultValue: undefined });
    } else {
      const values = [...new Set(groups?.flatMap(g => g.values))];
      change({ groups: undefined, options: values.map(value => ({ label: value, value })), defaultValue: 1 });
    }
  }
  function update(next: RandomGroup[]) {
    setSample([]);
    change({ groups: next });
  }
  function move(index: number, to: number) {
    const next = [...groups!];
    next.splice(to, 0, ...next.splice(index, 1));
    update(next);
  }
  return (
    <div className="config-field">
      抽取模式
      <Radio.Group
        optionType="button"
        value={groups ? 'grouped' : 'single'}
        options={[{ label: '普通随机', value: 'single' }, { label: '分组随机', value: 'grouped' }]}
        onChange={e => switchMode(e.target.value === 'grouped')}
      />
      {groups && <>
        <small className="stacked-meta">
          每组独立抽取，按下方顺序合并成一个数组。组内不重复，组间可重复。分组名称仅后台可见。
        </small>
        {groups.map((group, i) => {
          const patch = (changes: Partial<RandomGroup>) =>
            update(groups.map(g => g.id === group.id ? { ...g, ...changes } : g));
          return (
            <section className="config-random-group" key={group.id}>
              <div className="inline-actions">
                <strong>分组 {i + 1}</strong>
                <Button size="small" disabled={!i} onClick={() => move(i, i - 1)}>上移</Button>
                <Button size="small" disabled={i === groups.length - 1} onClick={() => move(i, i + 1)}>下移</Button>
                <Popconfirm title="删除分组及其候选值？" onConfirm={() => update(groups.filter(g => g !== group))}>
                  <Button size="small" danger disabled={groups.length === 1}>删除分组</Button>
                </Popconfirm>
              </div>
              <div className="config-columns">
                <label className="config-field">
                  分组名称
                  <Input value={group.name} maxLength={120} onChange={e => patch({ name: e.target.value })} />
                </label>
                <label className="config-field">
                  默认抽取数量
                  <InputNumber precision={0} min={1} max={group.values.length || 1}
                    value={group.count || null} onChange={v => patch({ count: v ?? 0 })} />
                </label>
              </div>
              <label className="config-field">
                候选值 · 每行一项
                <Input.TextArea
                  autoSize={{ minRows: 3, maxRows: 8 }}
                  placeholder="输入候选值，支持粘贴多行"
                  value={group.values.join('\n')}
                  onChange={e => patch({ values: e.target.value.split('\n') })}
                  onBlur={() => {
                    if (group.values.some(v => !v || v !== v.trim()))
                      patch({ values: group.values.map(v => v.trim()).filter(Boolean) });
                  }}
                />
              </label>
              <small className="stacked-meta">共 {group.values.filter(v => v.trim()).length} 项，每组最多 100 项</small>
            </section>
          );
        })}
        <Button type="dashed" disabled={groups.length >= 100}
          onClick={() => update([...groups, newGroup('第 ' + (groups.length + 1) + ' 组')])}>
          ＋ 添加分组
        </Button>
        <div className="inline-actions">
          <Button disabled={groups.some(g => !g.count || g.count > g.values.length || g.values.every(v => !v.trim())
            || new Set(g.values).size !== g.values.length)}
            onClick={() => setSample(groups.flatMap(g => drawValues(g.values, g.count)))}>
            试抽一次
          </Button>
          <small className="stacked-meta">按默认数量共抽取 {groups.reduce((n, g) => n + g.count, 0)} 项</small>
        </div>
        {sample.length > 0 && <code className="wrap-anywhere" aria-live="polite">{JSON.stringify(sample)}</code>}
      </>}
    </div>
  );
}
