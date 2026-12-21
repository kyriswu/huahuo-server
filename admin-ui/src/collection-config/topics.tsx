import { Button, Checkbox, Empty, Grid, Input, InputNumber, Modal, Select, Space, Table, type TableColumnsType } from 'antd';
import { useState } from 'react';
import { maxCount, type PlatformPlan, type Topic } from '../../../src/modules/collection-config/plan';
import { Icon } from '../icons';
import { Pill } from '../ui';

interface Props {
  platform: PlatformPlan;
  topics: Topic[];
  editable: boolean;
  update: (next: Partial<PlatformPlan>) => void;
}

type Batch = 'set' | 'inherit' | 'remove';

export function TopicSelection({platform, topics, editable, update}: Props) {
  const compact = !Grid.useBreakpoint().sm;
  const [query, search] = useState('');
  const [category, setCategory] = useState<string>();
  const [parent, setParent] = useState<string>();
  const [filter, setFilter] = useState('all');
  const [batch, setBatch] = useState<Batch>();
  const [amount, setAmount] = useState<number | null>(null);
  const selected = new Map(platform.topics.map(t => [t.tagId, t.count]));
  const needle = query.trim().toLowerCase();
  const categories = [...new Set(topics.map(t => t.path[0]!))];
  const parents = [...new Set(topics.filter(t => !category || t.path[0] === category).map(t => t.path[1]!))];
  const filtered = topics.filter(t => (!category || t.path[0] === category) && (!parent || t.path[1] === parent)
    && t.path.some(name => name.toLowerCase().includes(needle))
    && (filter === 'all' || (filter === 'selected' && selected.has(t.id)) ||
      (filter === 'custom' && selected.get(t.id) != null) || (filter === 'paused' && !t.available && selected.has(t.id))));
  const active = filtered.filter(t => t.available);
  const included = filtered.filter(t => selected.has(t.id));
  const adjustable = included.filter(t => t.available);
  const batchCount = batch === 'remove' ? included.length : adjustable.length;
  function apply(ids: string[], value: number | null | 'add' | 'remove') {
    const next = new Map(selected);
    for (const id of ids) {
      if (value === 'remove') next.delete(id);
      else if (value === 'add') {
        if (!next.has(id)) next.set(id, null);
      } else next.set(id, value);
    }
    update({topics: [...next].map(([tagId, count]) => ({tagId, count}))});
  }
  function confirm() {
    if (batch === 'remove') apply(included.map(t => t.id), 'remove');
    else apply(adjustable.map(t => t.id), batch === 'set' ? amount : null);
    setBatch(undefined);
  }
  const bulkLabel = batch === 'remove' ? '取消选择' : batch === 'inherit' ? '恢复平台默认' : '批量设置数量';
  const source = (t: Topic) => !t.available ? <Pill tone="warning">标签停用</Pill>
    : !selected.has(t.id) ? <span className="collection-muted">未选择</span>
    : selected.get(t.id) == null ? <span className="collection-muted">平台默认</span> : <Space size={4}><Pill tone="success">自定义</Pill>
      {editable && <Button type="link" size="small" onClick={() => apply([t.id], null)}>恢复</Button>}</Space>;
  const columns: TableColumnsType<Topic> = [
    {title: <Checkbox aria-label="全选筛选结果" disabled={!editable || !active.length}
      indeterminate={adjustable.length > 0 && adjustable.length < active.length}
      checked={!!active.length && adjustable.length === active.length}
      onChange={event => event.target.checked ? apply(active.map(t=>t.id),'add') : setBatch('remove')} />,
    width: 48, align: 'center', render: (_,t) => <Checkbox aria-label={'选择' + t.path.join('/')}
      disabled={!editable || (!t.available && !selected.has(t.id))} checked={selected.has(t.id)}
      onChange={event => apply([t.id], event.target.checked ? 'add' : 'remove')} />},
    {title: '三级主题', render: (_, t) => <div className="collection-topic">
      <strong>{t.path[2]}</strong><small>{t.path[0]} / {t.path[1]}</small>
      {compact && source(t)}
    </div>},
    {title: '每轮数量', width: compact ? 110 : 130, render: (_, t) => {
      const count = selected.get(t.id);
      if (count === undefined) return <span className="collection-muted">—</span>;
      if (!editable || !t.available) return (count ?? platform.defaultCount) + ' 条';
      return <InputNumber aria-label={t.path.join('/') + '每轮数量'} min={1} max={maxCount} precision={0}
        placeholder={String(platform.defaultCount)} value={count} onChange={value => apply([t.id], value)} />;
    }},
    {title: '数量来源', width: 142, responsive:['sm'], render: (_, t) => source(t)},
  ];
  return <>
    <div className="collection-filters">
      <Input allowClear prefix={<Icon name="search" />} placeholder="搜索三级主题或上级标签" aria-label="搜索主题"
        value={query} onChange={e => search(e.target.value)} />
      <Select allowClear placeholder="全部一级" aria-label="一级分类" value={category}
        onChange={value => {setCategory(value); setParent(undefined);}} options={categories.map(value => ({value,label:value}))} />
      <Select allowClear showSearch placeholder="全部二级" aria-label="二级分类" value={parent}
        onChange={setParent} options={parents.map(value => ({value,label:value}))} />
      <Select aria-label="主题范围" value={filter} onChange={setFilter} options={[
        {value:'all',label:'全部主题'}, {value:'selected',label:'已选择'}, {value:'custom',label:'自定义数量'}, {value:'paused',label:'已选且停用'},
      ]} />
    </div>
    <div className="collection-batch">
      <span>筛选出 <b>{filtered.length}</b> 个主题，已选 <b>{included.length}</b> 个</span>
      {editable && <Space size={6} wrap>
        <Button size="small" disabled={active.length === adjustable.length} onClick={() => apply(active.map(t=>t.id), 'add')}>全选筛选结果</Button>
        <Button size="small" disabled={!adjustable.length} onClick={() => {setAmount(platform.defaultCount); setBatch('set');}}>批量设置数量</Button>
        <Button size="small" disabled={!adjustable.some(t=>selected.get(t.id) != null)} onClick={() => setBatch('inherit')}>恢复平台默认</Button>
        <Button size="small" disabled={!included.length} onClick={() => setBatch('remove')}>取消选择</Button>
      </Space>}
    </div>
    <Table rowKey="id" size="small" columns={columns} dataSource={filtered}
      key={JSON.stringify([needle,category,parent,filter])}
      pagination={{defaultPageSize: 20, hideOnSinglePage:true, showSizeChanger:false, showLessItems:true}}
      locale={{emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={topics.length ? '没有符合条件的主题' : '请先在系统标签中添加三级主题'} />}} />
    {batch && <Modal open title={bulkLabel} onCancel={() => setBatch(undefined)} cancelText="取消" okText="确认"
      onOk={confirm} okButtonProps={{disabled: batch === 'set' && amount === null}}>
      <p className="collection-confirm">本次操作影响当前平台筛选结果中已选的 {batchCount} 个主题，包含其他分页。
        {batch === 'remove' ? '取消选择会清除这些主题的自定义数量。' : '已停用的主题保持原配置。'}</p>
      {batch === 'set' && <Space>每个主题每轮<InputNumber aria-label="批量数量" min={1} max={maxCount}
        precision={0} value={amount} onChange={setAmount} />条</Space>}
    </Modal>}
  </>;
}
