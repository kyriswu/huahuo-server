import { Alert, Button, InputNumber, Modal, Table } from 'antd';
import { useState } from 'react';
import type { CapacityBoundary } from '../../src/modules/runtime-settings/capacity.js';
import type { CapacitySetting, SettingDefinition } from '../../src/modules/runtime-settings/registry.js';

type CapacityField = SettingDefinition & { category: 'tasks' | 'rag'; capacity: CapacitySetting };
type Values = Record<string, unknown>;
interface Props {
  data: { revision: number; values: Values; definitions: SettingDefinition[]; capacityBoundaries?: CapacityBoundary[] };
  editable: boolean;
  save(category: CapacityField['category'], values: Values): Promise<void>;
  navigate(destination: 'nodes' | 'deployment'): void;
  errorText(error: unknown): string;
}

function isCapacity(field: SettingDefinition): field is CapacityField {
  return Boolean(field.capacity && field.type === 'number' && (field.category === 'tasks' || field.category === 'rag'));
}

const number = (value: number) => value.toLocaleString('zh-CN');

export function ConcurrencyControls({ data, editable, save, navigate, errorText }: Props) {
  const [editing, setEditing] = useState<CapacityField>();
  const [value, setValue] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const fields = data.definitions.filter(isCapacity);
  const ordered = [...fields.filter(field => field.category === 'tasks'), ...fields.filter(field => field.category === 'rag')];
  function edit(field: CapacityField) {
    const current = data.values[field.key];
    setValue(typeof current === 'number' ? current : null);
    setError(undefined);
    setSaved(undefined);
    setEditing(field);
  }
  const valid = editing && (value === null ? editing.default === null
    : Number.isSafeInteger(value) && value >= editing.min! && value <= editing.max!);
  const changed = editing && value !== (data.values[editing.key] ?? null);
  async function submit() {
    if (!editable || !editing || !valid || !changed || saving) return;
    setSaving(true);
    setError(undefined);
    try {
      await save(editing.category, { [editing.key]: value });
      setSaved(editing.label + '已保存');
      setEditing(undefined);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  return <>
    <section className="surface min-w-0" aria-label="运行时并发">
      <div className="surface-heading configuration-heading">
        <h2>运行时并发</h2>
        <span className="configuration-meta">配置版本 {data.revision}</span>
      </div>
      <div className="configuration-body">
        {saved && <Alert className="mb-3" type="success" showIcon title={saved} />}
        <Table<CapacityField> rowKey="key" pagination={false} size="small" scroll={{ x: 820 }} dataSource={ordered}
          columns={[
            { title: '项目', width: 174, render: (_, field) => <><span className="font-medium">{field.label}</span><div className="configuration-meta">{field.capacity.scope}</div></> },
            { title: '已保存目标', width: 175, render: (_, field) => {
              const current = data.values[field.key];
              return typeof current === 'number'
                ? <span className="tabular-nums">{number(current)} {field.capacity.unit}</span>
                : <><span>继承部署配置</span><div className="configuration-meta">{field.capacity.environmentKey}{field.capacity.environmentDefault !== undefined && <><br />代码默认 {number(field.capacity.environmentDefault)} {field.capacity.unit}</>}</div></>;
            } },
            { title: '可调范围', width: 95, render: (_, field) => <span className="tabular-nums">{number(field.min!)}–{number(field.max!)}</span> },
            { title: '约束与生效方式', render: (_, field) => <><div>{field.description}</div><div className="configuration-meta">{field.effect}</div></> },
            ...(editable ? [{ title: '操作', width: 78, render: (_: unknown, field: CapacityField) => <Button size="small" onClick={() => edit(field)}>调整</Button> }] : []),
          ]} />
        <p className="configuration-help mt-3">队列额度按 Worker 副本分别计算，共享额度按整个环境计算。调整后可在 Grafana 查看实际在途数量、积压、等待时间及依赖服务容量。</p>
      </div>
    </section>
    <section className="surface min-w-0" aria-label="部署容量与系统限额">
      <div className="surface-heading configuration-heading"><h2>部署容量与系统限额</h2></div>
      <div className="configuration-body">
        <Table<CapacityBoundary> rowKey="id" pagination={false} size="small" scroll={{ x: 820 }} dataSource={data.capacityBoundaries ?? []}
          columns={[
            { title: '项目', width: 174, render: (_, item) => <><span className="font-medium">{item.label}</span><div className="configuration-meta">{item.scope}</div></> },
            { title: '限额 / 部署参考', width: 200, dataIndex: 'value' },
            { title: '配置来源', width: 185, dataIndex: 'source', render: (source: string) => <span className="configuration-field-hint">{source}</span> },
            { title: '约束与调整方式', render: (_, item) => <><span>{item.effect}</span>{item.destination && <div><Button type="link" size="small" className="px-0" onClick={() => navigate(item.destination!)}>{item.destination === 'nodes' ? '处理节点' : '部署配置'}</Button></div>}</> },
          ]} />
      </div>
    </section>
    <Modal open={Boolean(editing)} title={editing?.label} onOk={submit} okText="保存" cancelText="取消"
      confirmLoading={saving} okButtonProps={{ disabled: !valid || !changed || !editable }}
      cancelButtonProps={{ disabled: saving }} maskClosable={!saving} onCancel={() => { if (!saving) setEditing(undefined); }}>
      {editing && <div className="grid gap-3">
        {error && <Alert type="error" showIcon title={error} />}
        <div className="configuration-help">{editing.description}</div>
        <label htmlFor="runtime-concurrency-value">目标值（{editing.capacity.unit}）</label>
        <InputNumber<number> id="runtime-concurrency-value" min={editing.min} max={editing.max} precision={0} value={value}
          disabled={saving || !editable} onChange={setValue} className="w-full"
          placeholder={editing.default === null ? '继承部署配置' : undefined} />
        {editing.default === null && <Button disabled={value === null || saving || !editable} onClick={() => setValue(null)}>恢复部署配置</Button>}
        <div className="configuration-help">{editing.effect}</div>
      </div>}
    </Modal>
  </>;
}
