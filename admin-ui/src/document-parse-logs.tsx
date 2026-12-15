import { Alert, Button, Descriptions, Drawer, Form, Input, Table, type TableProps } from 'antd';
import { useEffect, useState } from 'react';
import type { DocumentParseLog, DocumentParseLogList } from '../../src/contracts/document-parse-logs';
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
  const [query, setQuery] = useState<{ userId: string }>();
  const [data, setData] = useState<DocumentParseLog[]>([]);
  const [selected, setSelected] = useState<DocumentParseLog>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    void adminRequest<DocumentParseLogList>('document-parser/logs?' + new URLSearchParams(query), {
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
    { title: '提交时间', dataIndex: 'createdAt', width: 160, render: (value: string) => <time dateTime={value}>{format.format(new Date(value))}</time> },
    { title: '状态', width: 88, key: 'state', render: (_, row) => <Pill tone={states[row.state].tone}>{states[row.state].label}</Pill> },
    { title: '失败原因', width: 224, key: 'reason', render: (_, row) =>
      row.state === 'failed' ? (row.errorCode && reasons[row.errorCode]) || '解析失败，可请用户重试。' : '—' },
    { title: '', width: 72, key: 'detail', render: (_, row) => <Button type="link" onClick={() => setSelected(row)}>详情</Button> },
  ];

  function search({ userId }: { userId: string }) {
    setData([]);
    setSelected(undefined);
    setError(undefined);
    setLoading(true);
    setQuery({ userId: userId.trim() });
  }

  return <section className="asr-log-page" aria-labelledby="document-parse-logs-title">
    <header className="page-heading"><h1 className="page-title" id="document-parse-logs-title">文档解析</h1></header>
    <Form layout="vertical" className="asr-log-filters" onFinish={search}>
      <Form.Item name="userId" label="用户 ID" rules={[
        { required: true, message: '请输入用户 ID。' },
        { transform: (value: string) => value?.trim(), pattern: /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i, message: '请输入完整的用户 ID。' },
      ]}><Input allowClear placeholder="完整的用户 ID" /></Form.Item>
      <Button type="primary" htmlType="submit" loading={loading}>查询</Button>
    </Form>
    {error && <Alert type="error" showIcon title={error} />}
    {query && !error && <Table rowKey="taskId" size="small" columns={columns} dataSource={data}
      loading={loading} pagination={false} scroll={{ x: 760 }} locale={{ emptyText: '暂无文档解析记录' }} />}
    {selected && <Drawer title="解析详情" open onClose={() => setSelected(undefined)}>
      <Descriptions column={1} items={[
        { label: '任务 ID', children: <CopyValue value={selected.taskId} /> },
        { label: '错误码', children: selected.errorCode ? <CopyValue value={selected.errorCode} /> : '—' },
      ]} />
    </Drawer>}
  </section>;
}
