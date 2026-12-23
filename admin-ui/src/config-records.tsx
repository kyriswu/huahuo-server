import { Alert, Button, Drawer, Empty, Input, Modal, Popconfirm, Radio, Select, Skeleton, Switch, Tag } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { groupCount, sampleConfig, type RandomFields } from '../../src/modules/app-configs/random-fields';
import { isAppConfigKey } from '../../src/modules/app-configs/constraints';
import type { AppConfigItem, JsonValue } from '../../src/modules/app-configs/model';
import {
  modes,
  type ConfigRecord,
  type ConfigTemplate,
  type Definition,
  type TemplateField,
} from '../../src/modules/app-configs/template';
import { DynamicFields, editValues, FileAddresses, parseFields } from './config-fields';
import { failure, mutate, saveConfigRecords, type RowFiles, type SessionProps } from './config-api';
import { adminRequest } from './session';
import { CopyValue } from './ui';

export function configReadPath(item: AppConfigItem) {
  const prefix = item.accessScope === 'authenticated' ? '/api/v1/app-config/' : '/api/v1/public/app-config/';
  return prefix + item.key;
}

type Dialog = { session: SessionProps; close: () => void };
export function BindTemplate({
  session,
  templates,
  selected,
  legacy,
  close,
  saved,
}: Dialog & {
  templates: ConfigTemplate[];
  selected?: string;
  legacy?: AppConfigItem;
  saved: (key: string) => void;
}) {
  const [templateId, setId] = useState(selected);
  const [key, setKey] = useState(legacy?.key ?? '');
  const [label, setLabel] = useState(legacy?.label || legacy?.key || '');
  const [accessScope, access] = useState(legacy?.accessScope ?? 'public');
  const [error, report] = useState('');
  const [pending, busy] = useState(false);
  const choices = legacy
    ? templates.filter((t) => t.definition.mode === 'scalar' && (legacy.published || t.definition.publishable))
    : templates;
  async function create() {
    const template = choices.find((t) => t.id === templateId);
    if (!template || !label.trim() || !isAppConfigKey(key))
      return report('请选择模板并填写名称和有效配置键。配置键以字母开头，可含数字、下划线和短横线。');
    busy(true);
    try {
      await mutate(
        'app-configs/' + key + '/template',
        session,
        { templateId, templateRevision: template.revision, label, accessScope, expectedRevision: legacy?.revision },
        'POST'
      );
      saved(key);
    } catch (e) {
      report(failure(e, session));
    } finally {
      busy(false);
    }
  }
  return (
    <Modal
      title={legacy ? '为已有配置绑定模板' : '使用模板创建配置'}
      open
      onCancel={close}
      onOk={create}
      okText={legacy ? '绑定并管理数据' : '创建并录入'}
      okButtonProps={{ disabled: !templateId }}
      confirmLoading={pending}
    >
      <div className="grid gap-4 py-3">
        {error && <Alert type="error" title={error} />}
        {legacy && (
          <>
            <Alert
              showIcon
              type="info"
              title="绑定后保留原值和发布状态，无法更换模板。"
              description={
                choices.length
                  ? '请选择与当前值匹配的单值模板。对象或数组可以用 JSON 组件保留原结构。'
                  : `请先在「模板管理」中新建${legacy.published ? '' : '支持上下架的'}单值模板。`
              }
            />
            <div>
              当前值<pre className="config-json">{JSON.stringify(legacy.value, null, 2)}</pre>
            </div>
          </>
        )}
        <div className="config-field">
          选择模板
          <Select
            aria-label="选择模板"
            options={choices.map((t) => ({ value: t.id, label: t.name + ' · ' + modes[t.definition.mode] }))}
            value={templateId}
            onChange={setId}
            placeholder="请选择模板"
          />
        </div>
        <label className="config-field">
          配置名称
          <Input
            value={label}
            maxLength={120}
            placeholder="例如 首页轮播图"
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <label className="config-field">
          配置键
          <Input
            disabled={!!legacy}
            value={key}
            maxLength={64}
            placeholder="例如 homeBanner"
            onChange={(e) => setKey(e.target.value)}
          />
        </label>
        <div className="config-field">
          访问方式
          <Radio.Group
            disabled={!!legacy}
            value={accessScope}
            onChange={(e) => access(e.target.value)}
            options={[
              { label: '公开访问', value: 'public' },
              { label: '登录后访问', value: 'authenticated' },
            ]}
          />
        </div>
        {!legacy && (
          <span className="stacked-meta">
            创建后配置键与访问方式固定。
            {accessScope === 'public' ? '上架后，任何人均可读取配置。' : '仅登录用户可读取配置。'}
            已发布的图片和文件可凭链接免登录访问。
          </span>
        )}
      </div>
    </Modal>
  );
}

type Content = {
  rows: ConfigRecord[];
  revision: number;
  definition: Definition;
  templateRevision: number;
  published: boolean;
  value: JsonValue;
  randomFields: RandomFields | null;
  pendingRandomChanges: boolean;
};
function display(f: TemplateField, value: JsonValue | undefined) {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (f.groups) return f.groups.map(g => g.name + ' × ' + groupCount(g, value)).join('、');
  if (f.component === 'random') return '从 ' + f.options?.length + ' 项中随机抽取 ' + value + ' 项';
  if (f.component === 'select') return f.options?.find((o) => o.value === value)?.label ?? String(value);
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}
function RowEditor({
  row,
  definition,
  pending,
  progress,
  cancelUpload,
  save,
  close,
  error,
}: {
  row: ConfigRecord | null;
  definition: Definition;
  pending: boolean;
  progress: string;
  cancelUpload: () => void;
  save: (r: ConfigRecord, files: Map<string, File>) => void;
  close: () => void;
  error: string;
}) {
  const { fields, publishable } = definition;
  const [values, set] = useState(() => editValues(fields, row ?? undefined));
  const [enabled, toggle] = useState(row?.enabled ?? true);
  const [problem, report] = useState('');
  function submit() {
    try {
      const { data, files } = parseFields(fields, values, row ?? undefined);
      report('');
      save({ id: row?.id ?? crypto.randomUUID(), data, enabled }, files);
    } catch (e) {
      report((e as Error).message);
    }
  }
  return (
    <Drawer
      title={row ? '编辑数据' : '新增数据'}
      open
      size={500}
      onClose={() => !pending && close()}
      footer={
        <div className="flex justify-end gap-2">
          <Button disabled={pending && !progress} onClick={progress ? cancelUpload : close}>
            {progress ? '取消上传' : '取消'}
          </Button>
          <Button type="primary" loading={pending} onClick={submit}>
            {progress || '保存'}
          </Button>
        </div>
      }
    >
      <div className="grid gap-5" inert={pending}>
        <DynamicFields fields={fields} values={values} onChange={set} original={row ?? undefined} />
        {publishable && (
          <div className="inline-actions">
            上架状态
            <Switch checked={enabled} checkedChildren="上架" unCheckedChildren="下架" onChange={toggle} />
          </div>
        )}
        {(problem || error) && <Alert title={problem || error} type="error" showIcon />}
      </div>
    </Drawer>
  );
}

export function ConfigRecords({
  item,
  template,
  session,
  close,
}: Dialog & { item: AppConfigItem; template: ConfigTemplate }) {
  const [data, set] = useState<Content>();
  const [editor, edit] = useState<ConfigRecord | null>();
  const [error, report] = useState('');
  const [pending, busy] = useState(false);
  const [progress, setProgress] = useState('');
  const saving = useRef<AbortController | null>(null);
  const [json, show] = useState(false);
  const [preview, setPreview] = useState<JsonValue>();
  const [attempt, retry] = useState(0);
  const path = 'app-configs/' + item.key + '/records';
  const d = data?.definition ?? template.definition;
  const rows = data?.rows ?? [];
  const shown = d.fields.filter((f) => f.showInList);
  const randomFields = data?.randomFields;
  function previewResponse() {
    if (!data) return;
    setPreview(sampleConfig(data.value, randomFields ?? null));
    show(true);
  }
  const visibleCount = rows.filter((r) => r.enabled).length;
  const { onSessionExpired } = session;
  useEffect(() => {
    const abort = new AbortController();
    adminRequest<Content>(path, { signal: abort.signal })
      .then((v) => {
        if (!abort.signal.aborted) set(v);
      })
      .catch((e) => {
        if (!abort.signal.aborted) report(failure(e, session));
      });
    return () => {
      abort.abort();
      saving.current?.abort();
    };
  }, [path, attempt, onSessionExpired]);

  async function save(next: ConfigRecord[], files?: RowFiles) {
    if (!data || saving.current) return;
    const controller = new AbortController();
    saving.current = controller;
    busy(true);
    report('');
    try {
      const { revision, templateRevision } = data;
      const result = await saveConfigRecords<Content>(
        item.key, session, { revision, templateRevision }, next, files, setProgress, controller.signal
      );
      if (!controller.signal.aborted) {
        set(result);
        edit(undefined);
      }
    } catch (e) {
      if (!controller.signal.aborted) report(failure(e, session));
    } finally {
      saving.current = null;
      setProgress('');
      busy(false);
    }
  }
  function move(from: number, to: number) {
    if (from === to || !rows[from] || !rows[to]) return;
    const sorted = [...rows];
    sorted.splice(to, 0, ...sorted.splice(from, 1));
    void save(sorted);
  }
  return (
    <section className="operations-page">
      <header className="page-heading flex-wrap">
        <div className="inline-actions">
          <Button disabled={pending} type="text" onClick={close}>
            ← 配置管理
          </Button>
          <h1 className="page-title">{item.label}</h1>
        </div>
        <div className="inline-actions">
          <Button onClick={previewResponse} disabled={!data}>
            查看返回值
          </Button>
          {(d.mode === 'list' || !rows.length) && (
            <Button type="primary" disabled={pending || !data || rows.length >= 200} onClick={() => edit(null)}>
              ＋ 新增数据
            </Button>
          )}
        </div>
      </header>
      <div className="inline-actions">
        <Tag>{template.name}</Tag>
        <code>{item.key}</code>
        <span className="stacked-meta">
          {item.accessScope === 'public' ? '公开访问' : '登录后访问'} · {visibleCount} 条展示中
        </span>
      </div>
      {error && (
        <Alert
          title={error}
          type="error"
          action={
            <Button
              onClick={() => {
                report('');
                edit(undefined);
                retry(attempt + 1);
              }}
            >
              重新加载
            </Button>
          }
        />
      )}
      {data?.pendingRandomChanges && (
        <Alert type="warning" showIcon title="模板中的随机规则已变更，查看返回值仍展示当前发布版本。"
          description="请核对各组数量，再保存配置数据。新增分组和已失效的数量将使用模板默认值。" />
      )}
      {!data ? (
        <Skeleton active />
      ) : (
        <div className="surface overflow-hidden">
          <div className="surface-heading">
            <h2>配置数据</h2>
            {d.sortable && <span className="stacked-meta">拖动行或使用箭头排序</span>}
          </div>
          {!rows.length ? (
            <div className="p-6">
              <Empty description="暂无数据" image={Empty.PRESENTED_IMAGE_SIMPLE} />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="config-table">
                <thead>
                  <tr>
                    {d.sortable && <th>排序</th>}
                    {shown.map((f) => (
                      <th key={f.key}>{f.label}</th>
                    ))}
                    {d.publishable && <th>上架</th>}
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr
                      key={r.id}
                      draggable={!pending && d.sortable}
                      onDragStart={(e) => e.dataTransfer.setData('text/plain', r.id)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (d.sortable)
                          move(
                            rows.findIndex((v) => v.id === e.dataTransfer.getData('text/plain')),
                            i
                          );
                      }}
                    >
                      {d.sortable && (
                        <td>
                          <Button type="text" disabled={!i || pending} aria-label="上移" onClick={() => move(i, i - 1)}>
                            ↑
                          </Button>
                          <Button
                            type="text"
                            disabled={i === rows.length - 1 || pending}
                            aria-label="下移"
                            onClick={() => move(i, i + 1)}
                          >
                            ↓
                          </Button>
                        </td>
                      )}
                      {shown.map((f) => {
                        const v = r.data[f.key],
                          ossUrl = r.ossUrls?.[f.key],
                          src = r.previews?.[f.key] ?? v;
                        return (
                          <td key={f.key}>
                            {f.component === 'image' && typeof src === 'string' && src ? (
                              <img draggable={false} className="config-thumb" src={src} alt={f.label} />
                            ) : !ossUrl && (
                              <span className="line-clamp-2 wrap-anywhere">{display(f, v)}</span>
                            )}
                            {ossUrl && typeof v === 'string' && (
                              <FileAddresses address={v} ossUrl={ossUrl} published={r.enabled && !f.hidden} compact />
                            )}
                          </td>
                        );
                      })}
                      {d.publishable && (
                        <td>
                          <Switch
                            aria-label={'第 ' + (i + 1) + ' 条上架状态'}
                            disabled={pending}
                            checked={r.enabled}
                            onChange={(enabled) => save(rows.map((v) => (v.id === r.id ? { ...r, enabled } : v)))}
                          />
                        </td>
                      )}
                      <td>
                        <Button
                          type="link"
                          disabled={pending}
                          onClick={() => {
                            report('');
                            edit(r);
                          }}
                        >
                          编辑
                        </Button>
                        <Popconfirm title="删除这条数据？" onConfirm={() => save(rows.filter((v) => v.id !== r.id))}>
                          <Button type="text" danger disabled={pending}>
                            删除
                          </Button>
                        </Popconfirm>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {editor !== undefined && (
        <RowEditor
          row={editor}
          definition={d}
          pending={pending}
          progress={progress}
          cancelUpload={() => saving.current?.abort()}
          close={() => edit(undefined)}
          error={error}
          save={(record, files) => save(
            editor ? rows.map((r) => (r.id === record.id ? record : r)) : [...rows, record],
            { id: record.id, files }
          )}
        />
      )}
      <Modal open={json} title="App 数据预览" footer={null} onCancel={() => show(false)}>
        <div className="inline-actions my-3">
          GET <CopyValue value={configReadPath(item)} />
          {randomFields && <Button size="small" onClick={previewResponse}>重新抽取</Button>}
        </div>
        {data?.published ? (
          <pre className="config-json">{JSON.stringify({ [item.key]: preview }, null, 2)}</pre>
        ) : (
          <p>该配置尚未发布，按键读取将返回 404。</p>
        )}
        {item.accessScope === 'public' && (
          <p className="stacked-meta mt-3">全部公开配置可通过 GET /api/v1/public/app-config 读取。</p>
        )}
      </Modal>
    </section>
  );
}
