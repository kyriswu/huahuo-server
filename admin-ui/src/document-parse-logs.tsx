import { Alert, Button, Descriptions, Drawer, Form, Input, Select, Space, Table, type TableProps } from 'antd';
import { useEffect, useState } from 'react';
import type { DocumentParseLog, DocumentParseLogList, DocumentParseLogQuery } from '../../src/contracts/document-parse-logs';
import { AdminApiError, adminRequest } from './session';
import { CopyValue, Pill } from './ui';

const states = {
  queued: { label: '排队中', tone: 'neutral' },
  processing: { label: '处理中', tone: 'warning' },
  cancelling: { label: '取消中', tone: 'warning' },
  succeeded: { label: '完成', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'neutral' },
} as const;
const reasons: Record<string, string> = {
  DOCUMENT_PARSER_QUEUE_TIMEOUT: '等待解析超时，可请用户重试。',
  DOCUMENT_PARSER_STARTUP_TIMEOUT: '解析服务启动超时，可请用户重试。',
  DOCUMENT_EXTRACTION_TIMEOUT: '文档处理超时，可请用户重试。',
  DOCUMENT_EXTRACTION_SOURCE_CHANGED: '原文件已被替换或移除，请重新上传。',
  DOCUMENT_SOURCE_RESOURCE_UNAVAILABLE: '暂时无法读取原文件，可请用户重试。',
};
const format = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false,
});

export function DocumentParseLogs({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [form] = Form.useForm<DocumentParseLogQuery>();
  const [query, setQuery] = useState<DocumentParseLogQuery>({});
  const [data, setData] = useState<DocumentParseLog[]>([]);
  const [selected, setSelected] = useState<DocumentParseLog>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const params = new URLSearchParams();
    if (query.userId) params.set('userId', query.userId);
    if (query.state) params.set('state', query.state);
    if (query.period) params.set('period', query.period);
    const controller = new AbortController();
    void adminRequest<DocumentParseLogList>('document-parser/logs?' + params, {
      signal: controller.signal,
    }).then(result => {
      if (!controller.signal.aborted) setData(result.items);
    }).catch(problem => {
      if (controller.signal.aborted) return;
      if (problem instanceof AdminApiError && problem.status === 401) onSessionExpired();
      else setError('暂时无法读取解析记录，请重试。');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [query, onSessionExpired]);

  const columns: TableProps<DocumentParseLog>['columns'] = [
    { title: '文件名', dataIndex: 'fileName', ellipsis: true, render: value => value || '—' },
    { title: '用户 ID', dataIndex: 'userId', width: 124, render: (value: string) =>
      <CopyValue value={value} displayValue={`${value.slice(0, 4)}…${value.slice(-4)}`} /> },
    { title: '提交时间', dataIndex: 'createdAt', width: 160, render: (value: string) => <time dateTime={value}>{format.format(new Date(value))}</time> },
    { title: '状态', width: 88, key: 'state', render: (_, row) => <Pill tone={states[row.state].tone}>{states[row.state].label}</Pill> },
    { title: '失败原因', width: 224, key: 'reason', render: (_, row) =>
      row.state === 'failed' ? (row.errorCode && reasons[row.errorCode]) || '解析失败，可请用户重试。' : '—' },
    { title: '', width: 72, key: 'detail', render: (_, row) => <Button type="link" onClick={() => setSelected(row)}>详情</Button> },
  ];

  function search(filters: DocumentParseLogQuery) {
    setData([]);
    setSelected(undefined);
    setError(undefined);
    setLoading(true);
    setQuery({ ...filters, userId: filters.userId?.trim() || undefined });
  }

  return <section className="asr-log-page" aria-labelledby="document-parse-logs-title">
    <header className="page-heading"><h1 className="page-title" id="document-parse-logs-title">文档解析</h1></header>
    <Form form={form} layout="vertical" className="asr-log-filters" onFinish={search}>
      <Form.Item name="userId" label="用户 ID" rules={[
        { transform: (value: string) => value?.trim(), pattern: /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i, message: '请输入完整的用户 ID。' },
      ]}><Input allowClear placeholder="全部用户" /></Form.Item>
      <Form.Item name="state" label="状态"><Select allowClear placeholder="全部" options={
        Object.entries(states).map(([value, { label }]) => ({ value, label }))
      } /></Form.Item>
      <Form.Item name="period" label="提交时间"><Select allowClear placeholder="不限" options={[
        { value: 'day', label: '最近 24 小时' }, { value: 'week', label: '最近 7 天' }, { value: 'month', label: '最近 30 天' },
      ]} /></Form.Item>
      <Space>
        <Button type="primary" htmlType="submit" loading={loading}>查询</Button>
        <Button onClick={() => { form.resetFields(); search({}); }}>清空</Button>
      </Space>
    </Form>
    {error && <Alert type="error" showIcon title={error} />}
    {!error && <Table rowKey="taskId" size="small" columns={columns} dataSource={data}
      loading={loading} pagination={false} scroll={{ x: 860 }} locale={{ emptyText: '暂无文档解析记录' }} />}
    {selected && <Drawer title="解析详情" open onClose={() => setSelected(undefined)} size="min(640px, 100vw)">
      <Descriptions className="log-detail-fields" column={1} items={[
        { label: '用户 ID', children: <CopyValue value={selected.userId} /> },
        { label: '任务 ID', children: <CopyValue value={selected.taskId} /> },
        { label: '错误码', children: selected.errorCode ? <CopyValue value={selected.errorCode} /> : '—' },
      ]} />
    </Drawer>}
  </section>;
}
