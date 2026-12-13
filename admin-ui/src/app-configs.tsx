import { Alert, Button, Drawer, Empty, Form, Input, Popconfirm, Radio, Skeleton } from 'antd';
import { useEffect, useState } from 'react';
import { isAppConfigKey } from '../../src/modules/app-configs/constraints';
import { maxConfigFileBytes } from '../../src/modules/app-configs/file-limits';
import type { AppConfigItem } from '../../src/modules/app-configs/model';
import { AdminApiError, adminRequest } from './session';
import { Icon } from './icons';
import { CopyValue, Pill } from './ui';

const path = 'app-configs';
type SessionProps = { csrfToken: string; onSessionExpired: () => void };
type Fields = { key: string; label?: string; format: 'text' | 'json' | 'file'; content?: string };

function readFileAsBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const data = String(reader.result);
      resolve(data.slice(data.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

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
  const format = Form.useWatch('format', form);
  const [file, setFile] = useState<File>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const initial: Fields = {
    key: item?.key ?? '', label: item?.label ?? '',
    format: item && typeof item.value !== 'string' ? 'json' : 'text',
    content: item ? formatValue(item.value, true) : '',
  };

  async function save({ key, label, format, content = '' }: Fields) {
    if (format === 'file' && !file) {
      setError('请选择要上传的文件。');
      return;
    }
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
      const upload = format === 'file' && file;
      const input = upload ? { filename: upload.name, fileBase64: await readFileAsBase64(upload) } : { value };
      const saved = await adminRequest<AppConfigItem>(`${path}/${encodeURIComponent(key)}${upload ? '/file' : ''}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ ...input, ...(name ? { label: name } : {}), expectedRevision: item?.revision ?? 0 }),
      });
      onSaved(saved);
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof AdminApiError && cause.status === 409) setConflict(true);
      else if (cause instanceof AdminApiError && cause.status === 413) {
        setError(format === 'file' ? '请选择不超过 5 MB 的文件。' : '配置值超过允许的大小，请缩短后再保存。');
      }
      else if (cause instanceof AdminApiError && cause.code === 'APP_CONFIG_OSS_UNAVAILABLE') setError('文件上传需要配置可用的 OSS 和外部访问地址。');
      else if (cause instanceof AdminApiError && cause.code === 'APP_CONFIG_FILE_UPLOAD_FAILED') setError('OSS 上传失败，配置未保存。请重试。');
      else if (cause instanceof AdminApiError && cause.status === 400) setError('配置未通过校验，请检查配置键、显示名称和值。');
      else setError('暂时无法保存配置，请重试。');
    } finally {
      setSaving(false);
    }
  }

  return <Drawer className="admin-editor" title={item ? '编辑配置' : '新增配置'} open onClose={() => { if (!saving) onClose(); }}>
    <Form<Fields> form={form} layout="vertical" initialValues={initial} disabled={saving} onFinish={save}
      onValuesChange={changed => {
        setError(undefined);
        if (changed.format !== undefined) setFile(undefined);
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
        <Radio.Group optionType="button" options={[
          { label: '文本', value: 'text' }, { label: 'JSON', value: 'json' }, { label: '文件', value: 'file' },
        ]} />
      </Form.Item>
      {format === 'file' ? <Form.Item label="选择文件" htmlFor="app-config-file" extra="最大 5 MB。保存后，任何获得链接的人都可以访问文件。">
        <input id="app-config-file" type="file" disabled={saving} onChange={event => {
          const selected = event.currentTarget.files?.[0];
          if (selected && (!selected.size || selected.size > maxConfigFileBytes)) {
            event.currentTarget.value = '';
            setFile(undefined);
            setError('请选择非空且不超过 5 MB 的文件。');
            return;
          }
          setFile(selected);
          setError(undefined);
        }} />
      </Form.Item> : <Form.Item name="content" label="配置值" extra="保存后，登录前也可通过 App 接口读取此值。">
        <Input.TextArea autoSize={{ minRows: 4, maxRows: 14 }} />
      </Form.Item>}
      {error && <Alert className="mb-4" type="error" title={error} showIcon />}
      {conflict && <Alert className="mb-4" type="warning" showIcon
        title={item ? '此项已被修改或删除。请加载最新列表。' : '此配置键已被其他管理员新增。请更换配置键，或加载最新列表后编辑。'}
        action={<Button onClick={onReload}>加载最新列表</Button>} />}
      <div className="editor-actions">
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
  const [deleteError, setDeleteError] = useState<string>();
  const [deleting, setDeleting] = useState<string>();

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
    setDeleteError(undefined);
    setLoadFailed(false);
    setAttempt(current => current + 1);
  }

  function edit(item: AppConfigItem | null) {
    setNotice(undefined);
    setDeleteError(undefined);
    setEditing(item);
  }

  function saved(item: AppConfigItem) {
    setItems(current => [...(current ?? []).filter(row => row.key !== item.key), item].sort((a, b) => a.key.localeCompare(b.key)));
    setNotice(`已保存「${item.label || item.key}」。`);
    setEditing(undefined);
  }

  async function remove(item: AppConfigItem) {
    setDeleting(item.key);
    setNotice(undefined);
    setDeleteError(undefined);
    try {
      await adminRequest(`${path}/${encodeURIComponent(item.key)}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ expectedRevision: item.revision }),
      });
      setItems(current => current?.filter(row => row.key !== item.key));
      setNotice(`已删除「${item.label || item.key}」。`);
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof AdminApiError && cause.status === 409) setDeleteError('此项已被修改或删除，请重新加载列表。');
      else setDeleteError('暂时无法删除配置，请重试。');
    } finally {
      setDeleting(undefined);
    }
  }

  return <section className="operations-page">
    <header className="page-heading">
      <h1 className="page-title">App 展示配置</h1>
      <Button type="primary" className="icon-action desktop-text-action" icon={<Icon name="plus" />}
        aria-label="新增配置" disabled={!items || !!deleting} onClick={() => edit(null)}>
        <span className="visually-hidden-mobile">新增配置</span>
      </Button>
    </header>
    {notice && <Alert type="success" title={notice} showIcon />}
    {deleteError && <Alert type="error" title={deleteError} showIcon />}
    <div className="surface">
      <div className="surface-toolbar"><Button icon={<Icon name="refresh" size={16} />} disabled={!!deleting} onClick={reload}>重新加载</Button></div>
      {loadFailed ? <div className="p-4"><Alert type="error" showIcon title="暂时无法读取配置，请重新加载。" /></div>
        : !items ? <div className="p-4"><Skeleton active /></div>
        : items.length === 0 ? <div className="p-6"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无配置" /></div>
        : <ul className="stacked-list">{items.map(item => <li key={item.key} className="stacked-row">
            <div className="stacked-copy">
              {(item.label || !item.published) && <div className="inline-actions">
                {item.label && <strong className="wrap-anywhere">{item.label}</strong>}
                {!item.published && <Pill>未公开</Pill>}
              </div>}
              <CopyValue value={item.key} />
              {typeof item.value === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(item.value)
                ? <CopyValue value={item.value} />
                : <span className="line-clamp-2 whitespace-pre-wrap stacked-meta wrap-anywhere">{formatValue(item.value) || '""'}</span>}
            </div>
            <div className="inline-actions">
              <Button disabled={!!deleting} aria-label={`编辑 ${item.label || item.key}`} onClick={() => edit(item)}>编辑</Button>
              <Popconfirm title={`删除「${item.label || item.key}」？`} description="删除后，App 将不再读取此配置。"
                okText="删除" cancelText="取消" onConfirm={() => remove(item)}>
                <Button danger disabled={!!deleting} loading={deleting === item.key} aria-label={`删除 ${item.label || item.key}`}>删除</Button>
              </Popconfirm>
            </div>
          </li>)}</ul>}
    </div>
    {items && editing !== undefined && <ConfigEditor item={editing} items={items} csrfToken={csrfToken}
      onSessionExpired={onSessionExpired} onClose={() => setEditing(undefined)} onSaved={saved} onReload={reload} />}
  </section>;
}
