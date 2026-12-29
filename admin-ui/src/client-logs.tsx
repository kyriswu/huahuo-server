import { Alert, Button, Form, Input, Space, Table, type TableProps } from 'antd';
import { useState } from 'react';
import type { ClientLogItem, ClientLogPage, ClientLogQuery } from '../../src/contracts/client-logs';
import { CopyValue } from './ui';
import { useAdminRead } from './session';

type Filters = Pick<ClientLogQuery, 'userId' | 'from' | 'to'>;
type Cursor = { before: string; beforeId: string };
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false,
});

const columns: TableProps<ClientLogItem>['columns'] = [
  { title: '用户 ID', dataIndex: 'userId', render: (id: string) => <CopyValue value={id} /> },
  { title: '手机号', dataIndex: 'phoneMasked', width: 132,
    render: (phone: string | null) => phone
      ? <span className="user-number">{phone}</span>
      : <span className="text-console-muted">未绑定</span> },
  { title: '日志日期（设备当地）', dataIndex: 'logDate' },
  { title: '上传时间（北京时间）', dataIndex: 'uploadedAt',
    render: (value: string) => <time dateTime={value}>{dateTime.format(new Date(value))}</time> },
  { title: '文件大小', dataIndex: 'sizeBytes', render: (bytes: number) =>
    bytes < 1024 ? bytes + ' B' : bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 / 1024).toFixed(1) + ' MiB' },
];

export function ClientLogs({ onSessionExpired, onAnalyze }: {
  onSessionExpired: () => void; onAnalyze?: (log: ClientLogItem) => void;
}) {
  const displayColumns: TableProps<ClientLogItem>['columns'] = [...columns!, {
    title: '操作', key: 'actions', render: (_, log) => <Space size="small">
      <a href={`/admin/api/v1/client-logs/${log.logId}/download`} download>下载原包</a>
      {onAnalyze && <Button type="link" size="small" onClick={() => onAnalyze(log)}>分析</Button>}
    </Space>,
  }];
  const [form] = Form.useForm<Filters>();
  const [filters, setFilters] = useState<Filters>({});
  const [cursors, setCursors] = useState<Cursor[]>([]);
  const [revision, setRevision] = useState(0);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...filters, ...cursors.at(-1) })) {
    if (value) params.set(key, value.trim());
  }
  const path = 'client-logs?' + params;
  const result = useAdminRead<ClientLogPage>(path, revision, onSessionExpired);
  const current = result.path === path ? result.data : undefined;
  function search(values: Filters) {
    setFilters(values);
    setCursors([]);
    setRevision(value => value + 1);
  }
  return <section className="asr-log-page" aria-labelledby="client-log-title">
    <header className="page-heading"><h1 id="client-log-title" className="page-title">用户日志</h1></header>
    <Form form={form} layout="vertical" className="asr-log-filters" onFinish={search}>
      <Form.Item name="userId" label="用户 ID" rules={[{ transform: value => value?.trim(),
        pattern: /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i, message: '请输入完整的用户 ID。' }]}>
        <Input allowClear placeholder="全部用户" />
      </Form.Item>
      <Form.Item name="from" label="日志开始日期"><Input type="date" /></Form.Item>
      <Form.Item name="to" label="日志结束日期" dependencies={['from']} rules={[({ getFieldValue }) => ({
        validator(_, to) {
          const from = getFieldValue('from');
          return from && to && from > to ? Promise.reject(new Error('结束日期应晚于或等于开始日期。')) : Promise.resolve();
        },
      })]}><Input type="date" /></Form.Item>
      <Space><Button type="primary" htmlType="submit">查询</Button>
        <Button onClick={() => { form.resetFields(); search({}); }}>清空</Button></Space>
    </Form>
    {result.error && <Alert type="error" showIcon title={result.error} />}
    <Table rowKey="logId" size="small" columns={displayColumns} dataSource={current?.items ?? []}
      loading={result.loading || result.path !== path} pagination={false} scroll={{ x: 962 }}
      locale={{ emptyText: '没有找到日志包' }} />
    <Space>
      <Button disabled={!cursors.length} onClick={() => setCursors(cursors.slice(0, -1))}>上一页</Button>
      <span>第 {cursors.length + 1} 页</span>
      <Button disabled={!current?.hasMore} onClick={() => {
        const last = current?.items.at(-1);
        if (last) setCursors([...cursors, { before: last.uploadedAt, beforeId: last.logId }]);
      }}>下一页</Button>
    </Space>
  </section>;
}
