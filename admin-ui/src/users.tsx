import { Alert, Button, Empty, Input, Pagination, Select, Skeleton } from 'antd';
import { useEffect, useState, type FormEvent } from 'react';
import { Icon } from './icons';
import { AdminApiError, adminRequest } from './session';
import './users.css';

type UserStatus = 'active' | 'suspended' | 'deleted';
interface User {
  userId: string;
  displayName: string;
  phoneMasked: string | null;
  recorderSns?: string[];
  status: UserStatus;
  createdAt: string;
}
interface UserList { items: User[]; total: number; page: number; pageSize: number }
interface Filters { search: string; status: UserStatus | ''; page: number; pageSize: number }

const initialFilters: Filters = { search: '', status: '', page: 1, pageSize: 20 };
const statuses = {
  active: '正常',
  suspended: '已停用',
  deleted: '已注销',
};
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function Status({ status }: { status: UserStatus }) {
  return <span className="user-status" data-status={status}>{statuses[status]}</span>;
}

export function UserManagement({ onSessionExpired, onUserCount }: {
  onSessionExpired?: () => void;
  onUserCount?: (count: number) => void;
}) {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<Filters['status']>('');
  const [filters, setFilters] = useState(initialFilters);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<UserList>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [copyFeedback, setCopyFeedback] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ page: String(filters.page), pageSize: String(filters.pageSize) });
    if (filters.search) query.set('search', filters.search);
    if (filters.status) query.set('status', filters.status);
    setLoading(true);
    setData(undefined);
    setError(undefined);
    adminRequest<UserList>(`users?${query}`, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (result.items.length === 0 && result.total > 0 && filters.page > 1) {
        setFilters(current => ({ ...current, page: Math.ceil(result.total / current.pageSize) }));
        return;
      }
      if (!filters.search && !filters.status) onUserCount?.(result.total);
      setData(result);
      setLoading(false);
    }, cause => {
      if (controller.signal.aborted) return;
      setLoading(false);
      if (cause instanceof AdminApiError && cause.status === 401) {
        setError('登录已过期，请重新登录。');
        onSessionExpired?.();
      } else if (cause instanceof AdminApiError && cause.status === 403) {
        setError('当前管理员账号没有查看用户的权限。');
      } else {
        setError('用户列表加载失败，请重试。');
      }
    });
    return () => controller.abort();
  }, [filters, attempt, onSessionExpired, onUserCount]);

  function query(event: FormEvent) {
    event.preventDefault();
    setFilters(current => ({ ...current, search: search.trim(), status, page: 1 }));
  }

  function reset() {
    setSearch('');
    setStatus('');
    setFilters(initialFilters);
    setAttempt(current => current + 1);
  }

  async function copyId(userId: string) {
    try {
      await navigator.clipboard.writeText(userId);
      setCopyFeedback(`已复制用户 ID：${userId}`);
    } catch {
      setCopyFeedback('复制失败，请选中用户 ID 后手动复制。');
    }
  }

  function userIdentity(user: User) {
    const initial = Array.from(user.displayName.trim())[0]?.toUpperCase();
    return (
      <div className="user-identity">
        <span className="user-initial" aria-hidden="true">{initial || <Icon name="users" />}</span>
        <div className="user-identity-details">
          <div className="user-name" title={user.displayName}>{user.displayName}</div>
          <div className="user-reference">
            <code className="select-all" title={user.userId}>{user.userId}</code>
            <button type="button" aria-label={`复制 ${user.displayName} 的用户 ID`} title="复制用户 ID"
              onClick={() => void copyId(user.userId)} className="user-copy">
              <Icon name="copy" size={16} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  const filtered = Boolean(filters.search || filters.status);

  return (
    <section aria-labelledby="users-title" className="users-page">
      <div className="page-heading">
        <div>
          <h1 id="users-title" className="page-title">用户管理</h1>
          <p className="page-description">查看用户的账号状态、绑定手机号、录音卡 SN 和注册时间</p>
        </div>
        <Button className="icon-action" aria-label="刷新" icon={<Icon name="refresh" />} onClick={() => setAttempt(current => current + 1)} disabled={loading}><span className="visually-hidden-mobile">刷新</span></Button>
      </div>

      <form role="search" aria-label="查询用户" onSubmit={query} className="surface user-filters">
        <div className="user-filter">
          <label htmlFor="user-search">昵称或用户 ID</label>
          <Input id="user-search" value={search} onChange={event => setSearch(event.target.value)}
            prefix={<span className="user-search-icon"><Icon name="search" size={16} /></span>}
            placeholder="输入昵称或完整用户 ID" maxLength={120} autoComplete="off" allowClear />
        </div>
        <div className="user-filter">
          <label htmlFor="user-status">账号状态</label>
          <Select id="user-status" value={status} onChange={setStatus} options={[
            { value: '', label: '全部状态' },
            ...Object.entries(statuses).map(([value, label]) => ({ value, label })),
          ]} />
        </div>
        <div className="user-filter-actions">
          <Button type="primary" htmlType="submit" loading={loading}>查询</Button>
          <Button htmlType="button" onClick={reset}>重置</Button>
        </div>
      </form>

      <div className="surface user-list">
        <div className="user-results-heading">
          <h2 id="user-list-title">用户列表</h2>
          <p aria-live="polite">
            {data ? <>共 <strong>{data.total}</strong> 位用户{filtered && '符合条件'}</> : loading ? '正在加载用户列表…' : null}
          </p>
        </div>

        <div aria-busy={loading}>
          {loading && (
            <div role="status" aria-label="正在加载用户列表" className="user-list-loading">
              <Skeleton active title={false} paragraph={{ rows: 5 }} />
            </div>
          )}
          {error && (
            <div className="user-list-error">
              <Alert type="error" showIcon title={error}
                action={<Button size="small" onClick={() => setAttempt(current => current + 1)}>重试</Button>} />
            </div>
          )}
          {data?.items.length === 0 && (
            <div className="user-list-empty">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={filtered ? '没有找到符合条件的用户，请调整查询条件。' : '暂无用户，用户完成首次登录后会显示在这里。'} />
              {filtered && <Button onClick={reset}>清除筛选</Button>}
            </div>
          )}
          {data && data.items.length > 0 && <div className="user-table-scroll" tabIndex={0} role="region" aria-labelledby="user-list-title">
            <table className="user-table" aria-labelledby="user-list-title">
              <colgroup>
                <col className="user-col-identity" />
                <col className="user-col-phone" />
                <col className="user-col-recorder" />
                <col className="user-col-status" />
                <col />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">用户 / 用户 ID</th>
                  <th scope="col">手机号</th>
                  <th scope="col">录音卡 SN</th>
                  <th scope="col">账号状态</th>
                  <th scope="col">注册时间 <span>（北京时间）</span></th>
                </tr>
              </thead>
              <tbody>
                {data.items.map(user => (
                  <tr key={user.userId}>
                    <td>{userIdentity(user)}</td>
                    <td className="user-number">{user.phoneMasked ?? <span className="text-console-muted">未绑定</span>}</td>
                    <td className="user-recorder-sns">
                      {!user.recorderSns ? <span className="text-console-muted">—</span> : user.recorderSns.length > 0
                        ? user.recorderSns.map(sn => <code className="select-all" key={sn}>{sn}</code>)
                        : <span className="text-console-muted">未绑定</span>}
                    </td>
                    <td><Status status={user.status} /></td>
                    <td className="user-number"><time dateTime={user.createdAt}>{dateFormat.format(new Date(user.createdAt))}</time></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </div>

        {data && data.total > 0 && (
          <div className="user-list-footer">
            <span>共 {data.total} 位用户 · 每页 {data.pageSize} 条</span>
            <Pagination size="small" current={data.page} pageSize={data.pageSize} total={data.total}
              showSizeChanger={false} disabled={loading} onChange={page => setFilters(current => ({ ...current, page }))} />
          </div>
        )}
      </div>

      <p role="status" className={copyFeedback ? 'user-copy-feedback' : 'sr-only'}>{copyFeedback}</p>
    </section>
  );
}
