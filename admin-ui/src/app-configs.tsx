import { Alert, Button, Drawer, Empty, Form, Input, Radio, Skeleton, Tag } from 'antd';
import { useEffect, useState } from 'react';
import { isAppConfigKey } from '../../src/modules/app-configs/constraints';
import type { AppConfigItem } from '../../src/modules/app-configs/model';
import { AdminApiError, adminRequest } from './session';

const path = 'app-configs';
type SessionProps = { csrfToken: string; onSessionExpired: () => void };
type Fields = { key: string; label?: string; format: 'text' | 'json'; content?: string };

function formatValue(value: AppConfigItem['value'], pretty = false): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, pretty ? 2 : undefined);
}

function ConfigEditor({ item, items, csrfToken, onClose, onSaved, onReload, onSessionExpired }: SessionProps & {
  item: AppConfigItem | null;
  items: AppConfigItem[];
  onClose: () => void;
  onSaved: (saved: AppConfigItem) => void;
  onReload: () => void;
}) {
  const [form] = Form.useForm<Fields>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const initial: Fields = {
    key: item?.key ?? '', label: item?.label ?? '',
    format: item && typeof item.value !== 'string' ? 'json' : 'text',
    content: item ? formatValue(item.value, true) : '',
  };

  async function save({ key, label, format, content = '' }: Fields) {
    let value: AppConfigItem['value'] = content;
    if (format === 'json') {
      try {
        value = JSON.parse(content, (_key, parsed: unknown) => {
          if (typeof parsed === 'number' && !Number.isFinite(parsed)) throw new Error('NUMBER_OUT_OF_RANGE');
          return parsed;
        });
      } catch {
        form.setFields([{ name: 'content', errors: ['请输入有效的 JSON，并使用有限数值。'] }]);
        return;
      }
    }
    const name = label?.trim();
    setSaving(true);
    setError(undefined);
    try {
      const saved = await adminRequest<AppConfigItem>(`${path}/${encodeURIComponent(key)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ value, ...(name ? { label: name } : {}), expectedRevision: item?.revision ?? 0 }),
      });
      onSaved(saved);
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof AdminApiError && cause.status === 409) setConflict(true);
      else if (cause instanceof AdminApiError && cause.status === 413) setError('配置值超过允许的大小，请缩短后再保存。');
      else if (cause instanceof AdminApiError && cause.status === 400) setError('配置未通过校验，请检查配置键、显示名称和值。');
      else setError('暂时无法保存配置，请重试。');
    } finally {
      setSaving(false);
    }
  }

  return <Drawer title={item ? '编辑配置' : '新增配置'} open onClose={() => { if (!saving) onClose(); }}>
    <Form<Fields> form={form} layout="vertical" initialValues={initial} disabled={saving} onFinish={save}
      onValuesChange={changed => {
        setError(undefined);
        if (!item && changed.key !== undefined) setConflict(false);
      }}>
      <Form.Item name="label" label="显示名称（选填）">
        <Input maxLength={120} />
      </Form.Item>
      <Form.Item name="key" label="配置键" extra={item ? undefined : '以英文字母开头，可使用字母、数字、下划线和短横线，最多 64 位。保存后固定。'}
        rules={[{ required: true, message: '请填写配置键。' }, { validator: async (_, key?: string) => {
          if (!key) return;
          if (!isAppConfigKey(key)) throw new Error('请填写有效的配置键，避开 JavaScript 对象的保留名称。');
          if (!item && items.some(row => row.key === key)) throw new Error('此配置键已存在，请换一个键或编辑原有配置。');
        } }]}>
        <Input maxLength={64} disabled={!!item || saving} spellCheck={false} autoCapitalize="none" />
      </Form.Item>
      <Form.Item name="format" label="值格式">
        <Radio.Group optionType="button" options={[{ label: '文本', value: 'text' }, { label: 'JSON', value: 'json' }]} />
      </Form.Item>
      <Form.Item name="content" label="配置值" extra="保存后，登录前也可通过 App 接口读取此值。">
        <Input.TextArea autoSize={{ minRows: 4, maxRows: 14 }} />
      </Form.Item>
      {error && <Alert className="mb-4" type="error" title={error} showIcon />}
      {conflict && <Alert className="mb-4" type="warning" showIcon
        title={item ? '其他管理员已更新此项。请复制要保留的修改，再加载最新列表。' : '此配置键已被其他管理员新增。请更换配置键，或加载最新列表后编辑。'}
        action={<Button onClick={onReload}>加载最新列表</Button>} />}
      <div className="flex gap-2">
        <Button type="primary" htmlType="submit" loading={saving} disabled={conflict}>{item?.published === false ? '保存并公开' : '保存'}</Button>
        <Button disabled={saving} onClick={onClose}>取消</Button>
      </div>
    </Form>
  </Drawer>;
}

export function AppConfigsPage({ csrfToken, onSessionExpired }: SessionProps) {
  const [items, setItems] = useState<AppConfigItem[]>();
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState<AppConfigItem | null>();
  const [notice, setNotice] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    adminRequest<{ items: AppConfigItem[] }>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setItems(data.items);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else setLoadFailed(true);
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function reload() {
    setEditing(undefined);
    setItems(undefined);
    setNotice(undefined);
    setLoadFailed(false);
    setAttempt(current => current + 1);
  }

  function edit(item: AppConfigItem | null) {
    setNotice(undefined);
    setEditing(item);
  }

  function saved(item: AppConfigItem) {
    setItems(current => [...(current ?? []).filter(row => row.key !== item.key), item].sort((a, b) => a.key.localeCompare(b.key)));
    setNotice(`已保存「${item.label || item.key}」。`);
    setEditing(undefined);
  }

  return <section className="grid min-w-0 gap-4">
    <header className="page-heading">
      <h1 className="page-title">App 展示配置</h1>
      <div className="flex gap-2">
        <Button onClick={reload}>重新加载</Button>
        <Button type="primary" disabled={!items} onClick={() => edit(null)}>新增配置</Button>
      </div>
    </header>
    {notice && <Alert type="success" title={notice} showIcon />}
    <div className="surface">
      {loadFailed ? <div className="p-5"><Alert type="error" showIcon title="暂时无法读取配置，请重新加载。" /></div>
        : !items ? <div className="p-5"><Skeleton active /></div>
        : items.length === 0 ? <div className="p-8"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无配置" /></div>
        : <ul className="divide-y divide-console-line">{items.map(item => <li key={item.key} className="flex items-center justify-between gap-4 p-4">
            <div className="grid min-w-0 gap-1">
              <div className="flex flex-wrap items-baseline gap-x-3">
                <strong className="wrap-anywhere">{item.label || item.key}</strong>
                {item.label && <code className="text-xs text-console-muted wrap-anywhere">{item.key}</code>}
                {!item.published && <Tag>未公开</Tag>}
              </div>
              <span className="line-clamp-2 whitespace-pre-wrap text-sm text-console-muted wrap-anywhere">{formatValue(item.value) || '""'}</span>
            </div>
            <Button aria-label={`编辑 ${item.label || item.key}`} onClick={() => edit(item)}>编辑</Button>
          </li>)}</ul>}
    </div>
    {items && editing !== undefined && <ConfigEditor item={editing} items={items} csrfToken={csrfToken}
      onSessionExpired={onSessionExpired} onClose={() => setEditing(undefined)} onSaved={saved} onReload={reload} />}
  </section>;
}
