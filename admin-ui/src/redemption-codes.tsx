import { Alert, Button, Form, InputNumber, Pagination, Table } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { CopyValue, Pill } from './ui';
import { AdminApiError, adminRequest } from './session';

interface CodeItem {
  redemptionCode: string;
  grantDays: number;
  redeemed: boolean;
  createdAt: string;
}
interface CodeList { items: CodeItem[]; total: number }
interface GenerateFields { count: number; grantDays: number }
type Submission = GenerateFields & { key: string };

const path = 'redemption-codes';
const pageSize = 20;
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai',
});

function submissionKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function RedemptionCodesPage({ csrfToken, onSessionExpired }: { csrfToken: string; onSessionExpired: () => void }) {
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<CodeList>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const inFlight = useRef(false);
  const lastSubmission = useRef<Submission>(null);

  useEffect(() => {
    const controller = new AbortController();
    adminRequest<CodeList>(`${path}?page=${page}&pageSize=${pageSize}`, { signal: controller.signal }).then(list => {
      if (!controller.signal.aborted) setData(list);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else setLoadFailed(true);
    });
    return () => controller.abort();
  }, [page, refresh, onSessionExpired]);

  function load(nextPage: number) {
    setData(undefined);
    setLoadFailed(false);
    setPage(nextPage);
    setRefresh(value => value + 1);
  }

  async function generate(fields: GenerateFields) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const previous = lastSubmission.current;
      const key = previous?.count === fields.count && previous.grantDays === fields.grantDays ? previous.key : submissionKey();
      lastSubmission.current = { ...fields, key };
      const result = await adminRequest<{ count: number }>(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'X-Idempotency-Key': key },
        body: JSON.stringify(fields),
      });
      lastSubmission.current = null;
      setNotice(`已生成 ${result.count} 个兑换码。`);
      load(1);
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof AdminApiError && cause.status === 403) setError('当前会话无法生成兑换码，请重新登录后重试。');
      else if (cause instanceof AdminApiError && cause.status === 400) setError('生成数量或赠送天数超出允许范围，请调整后重试。');
      else if (cause instanceof AdminApiError && cause.status === 409) {
        lastSubmission.current = null;
        setError('请先刷新列表确认上次的生成结果，再提交新的生成请求。');
      } else setError('暂时无法确认生成结果，请用相同的数量和天数重试。');
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <section aria-labelledby="redemption-codes-title" className="operations-page">
      <header className="page-heading">
        <h1 id="redemption-codes-title" className="page-title">兑换码管理</h1>
      </header>
      <div className="surface">
        <header className="surface-heading"><h2 id="generate-codes-title">生成兑换码</h2></header>
        <div className="p-4">
          <Form<GenerateFields> aria-labelledby="generate-codes-title" layout="vertical"
            className="redemption-form" disabled={submitting} onFinish={generate}>
            <Form.Item name="count" label="生成数量"
              rules={[{ required: true, type: 'integer', min: 1, max: 10000, message: '请输入 1 到 10,000 之间的整数。' }]}>
              <InputNumber min={1} max={10000} placeholder="例如 10" className="w-full" />
            </Form.Item>
            <Form.Item name="grantDays" label="会员赠送天数"
              rules={[{ required: true, type: 'integer', min: 1, message: '请输入正整数天数。' }]}>
              <InputNumber min={1} placeholder="例如 7" className="w-full" />
            </Form.Item>
            <Form.Item label=" " colon={false}>
              <Button type="primary" htmlType="submit" aria-label="生成" aria-busy={submitting}
                autoInsertSpace={false} loading={submitting} disabled={!csrfToken}>生成</Button>
            </Form.Item>
          </Form>
          {error && <Alert className="mb-4" type="error" title={error} showIcon />}
          {notice && <Alert className="mb-4" type="success" title={notice} showIcon />}
        </div>
      </div>
      <div className="surface" aria-labelledby="code-list-title">
        <header className="surface-heading">
          <h2 id="code-list-title">兑换码列表</h2>
          <Button icon={<Icon name="refresh" size={16} />} onClick={() => load(page)}>刷新</Button>
        </header>
        {loadFailed ? <Alert className="m-4" type="error" showIcon title="暂时无法加载兑换码列表。"
          action={<Button onClick={() => load(page)}>重试</Button>} /> :
          <Table<CodeItem> className="admin-table" tableLayout="fixed" rowKey="redemptionCode" pagination={false} dataSource={data?.items} loading={!data}
            scroll={{ x: 480 }} locale={{ emptyText: data ? '暂无兑换码' : '正在加载兑换码…' }}
            columns={[
              { title: '兑换码', dataIndex: 'redemptionCode', width: '38%', render: (code: string) => <CopyValue value={code} /> },
              { title: '赠送天数', dataIndex: 'grantDays', render: (days: number) => `${days} 天` },
              { title: '状态', dataIndex: 'redeemed', render: (redeemed: boolean) => <Pill tone={redeemed ? 'success' : 'neutral'}>{redeemed ? '已核销' : '未核销'}</Pill> },
              { title: '生成时间（北京时间）', dataIndex: 'createdAt', render: (createdAt: string) => <time className="token-text" title={dateFormat.format(new Date(createdAt))} dateTime={createdAt}>{dateFormat.format(new Date(createdAt))}</time> },
            ]} />}
        {data && <div className="user-list-footer">
          <span aria-live="polite">共 {data.total} 个兑换码</span>
          {data.total > pageSize && <Pagination current={page} total={data.total} pageSize={pageSize} showSizeChanger={false} onChange={load} />}
        </div>}
      </div>
    </section>
  );
}
