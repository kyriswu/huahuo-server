import { Alert, Button, Empty, Popconfirm, Skeleton, Tabs, Tag } from 'antd';
import { useEffect, useState } from 'react';
import type { AppConfigItem } from '../../src/modules/app-configs/model';
import { AdminApiError, adminRequest } from './session';
import { TemplateEditor, TemplateWarning } from './config-templates';
import { failure, mutate, type SessionProps } from './config-api';
import { BindTemplate, ConfigRecords, configReadPath } from './config-records';
import { modes, type ConfigTemplate } from '../../src/modules/app-configs/template';
import './config-templates.css';
import { Icon } from './icons';
import { CopyValue, Pill } from './ui';

const path = 'app-configs';
export function AppConfigsPage({ csrfToken, onSessionExpired }: SessionProps) {
  const session = { csrfToken, onSessionExpired };
  const [templates, setTemplates] = useState<ConfigTemplate[]>([]);
  const [tab, select] = useState('configs');
  const [designer, design] = useState<Partial<ConfigTemplate>>();
  const [binding, bind] = useState<{ selected?: string; legacy?: AppConfigItem }>();
  const [active, manage] = useState<string>();
  const [items, setItems] = useState<AppConfigItem[]>();
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [deleteError, setDeleteError] = useState<string>();
  const [deleting, setDeleting] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      adminRequest<{ items: AppConfigItem[] }>(path, { signal: controller.signal }),
      adminRequest<ConfigTemplate[]>('app-config-templates', { signal: controller.signal }),
    ])
      .then(([data, definitions]) => {
        if (!controller.signal.aborted) setTemplates(definitions);
        if (!controller.signal.aborted) setItems(data.items);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
        else setLoadFailed(true);
      });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function reload() {
    setItems(undefined);
    setNotice(undefined);
    setDeleteError(undefined);
    setLoadFailed(false);
    setAttempt((current) => current + 1);
  }

  async function remove(item: AppConfigItem) {
    setDeleting(item.key);
    setNotice(undefined);
    setDeleteError(undefined);
    try {
      await adminRequest(`${path}/${encodeURIComponent(item.key)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ expectedRevision: item.revision }),
      });
      reload();
      setNotice(`已删除「${item.label || item.key}」。`);
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof AdminApiError && cause.status === 409)
        setDeleteError('此项已被修改或删除，请重新加载列表。');
      else setDeleteError('暂时无法删除配置，请重试。');
    } finally {
      setDeleting(undefined);
    }
  }

  const current = items?.find((i) => i.key === active);
  const template = templates.find((t) => t.id === current?.templateId);
  if (current && template)
    return (
      <ConfigRecords
        item={current}
        template={template}
        session={session}
        close={() => {
          manage(undefined);
          reload();
        }}
      />
    );
  return (
    <section className="operations-page">
      <header className="page-heading">
        <h1 className="page-title">App 内容配置</h1>
        {tab === 'templates' ? (
          <Button type="primary" onClick={() => design({})} icon={<Icon name="plus" />}>
            新建模板
          </Button>
        ) : (
          <Button
            type="primary"
            disabled={!items || !!deleting}
            icon={<Icon name="plus" />}
            onClick={() => {
              if (templates.length) bind({});
              else {
                select('templates');
                design({});
              }
            }}
          >
            新增配置
          </Button>
        )}
      </header>
      <Tabs
        activeKey={tab}
        onChange={select}
        items={[
          { key: 'configs', label: '配置管理' },
          { key: 'templates', label: '模板管理' },
        ]}
      />
      {tab === 'templates' && <TemplateWarning />}
      {designer && (
        <TemplateEditor
          session={session}
          source={designer}
          close={() => design(undefined)}
          saved={() => {
            design(undefined);
            reload();
            setNotice(designer.uses ? '模板已保存，关联配置的表单已更新。' : '模板已保存，可使用该模板创建配置。');
          }}
        />
      )}
      {binding !== undefined && (
        <BindTemplate
          templates={templates}
          selected={binding.selected}
          legacy={binding.legacy}
          session={session}
          close={() => bind(undefined)}
          saved={(key) => {
            bind(undefined);
            select('configs');
            manage(key);
            reload();
          }}
        />
      )}
      {notice && <Alert type="success" title={notice} showIcon />}
      {deleteError && <Alert type="error" title={deleteError} showIcon />}
      <div className="surface">
        <div className="surface-toolbar">
          <Button icon={<Icon name="refresh" size={16} />} disabled={!!deleting} onClick={reload}>
            重新加载
          </Button>
        </div>
        {loadFailed ? (
          <div className="p-4">
            <Alert type="error" showIcon title="暂时无法读取配置，请重新加载。" />
          </div>
        ) : !items ? (
          <div className="p-4">
            <Skeleton active />
          </div>
        ) : tab === 'templates' ? (
          !templates.length ? (
            <div className="p-6">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无模板，请先新建模板，再创建配置。" />
            </div>
          ) : (
            <ul className="stacked-list">
              {templates.map((t) => (
                <li key={t.id} className="stacked-row">
                  <div className="stacked-copy">
                    <div className="inline-actions">
                      <strong>{t.name}</strong>
                      <Tag>{modes[t.definition.mode]}</Tag>
                    </div>
                    <span className="stacked-meta">
                      {t.code} · {t.definition.fields.length} 个字段 · {t.uses} 个配置
                    </span>
                  </div>
                  <div className="inline-actions">
                    <Button type="primary" onClick={() => bind({ selected: t.id })}>
                      使用模板
                    </Button>
                    <Button onClick={() => design(t)}>编辑</Button>
                    <Button onClick={() => design({ name: t.name + ' 副本', definition: t.definition })}>复制</Button>
                    <Popconfirm
                      title="删除模板？"
                      disabled={!!t.uses}
                      onConfirm={async () => {
                        try {
                          await mutate('app-config-templates/' + t.code, session, { revision: t.revision }, 'DELETE');
                          reload();
                        } catch (e) {
                          setDeleteError(failure(e, session));
                        }
                      }}
                    >
                      <Button disabled={!!t.uses} danger>
                        删除
                      </Button>
                    </Popconfirm>
                  </div>
                </li>
              ))}
            </ul>
          )
        ) : items.length === 0 ? (
          <div className="p-6">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                templates.length ? '暂无配置，请点击「新增配置」选择模板。' : '暂无模板，请先在「模板管理」中新建模板。'
              }
            />
          </div>
        ) : (
          <ul className="stacked-list">
            {items.map((item) => (
              <li key={item.key} className="stacked-row">
                <div className="stacked-copy">
                  <div className="inline-actions">
                    {item.label && <strong className="wrap-anywhere">{item.label}</strong>}
                    {item.templateId ? (
                      <Tag>{templates.find((t) => t.id === item.templateId)?.name}</Tag>
                    ) : (
                      <Tag color="orange">待绑定模板</Tag>
                    )}
                    <span className="stacked-meta">
                      {item.accessScope === 'authenticated' ? '登录后访问' : '公开访问'}
                    </span>
                    {!item.published && <Pill>未发布</Pill>}
                  </div>
                  <div className="inline-actions">
                    <CopyValue value={item.key} />
                    <span className="stacked-meta">GET</span>
                    <CopyValue value={configReadPath(item)} />
                  </div>
                </div>
                <div className="inline-actions">
                  <Button
                    disabled={!!deleting}
                    type="primary"
                    onClick={() => (item.templateId ? manage(item.key) : bind({ legacy: item }))}
                  >
                    {item.templateId ? '管理数据' : '绑定模板'}
                  </Button>
                  <Popconfirm
                    title={`删除「${item.label || item.key}」？`}
                    description="删除后，App 将不再读取此配置。"
                    okText="删除"
                    cancelText="取消"
                    onConfirm={() => remove(item)}
                  >
                    <Button
                      danger
                      disabled={!!deleting}
                      loading={deleting === item.key}
                      aria-label={`删除 ${item.label || item.key}`}
                    >
                      删除
                    </Button>
                  </Popconfirm>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
