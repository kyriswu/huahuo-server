import { Alert, Button, Drawer, Input, InputNumber, Popconfirm, Select, Skeleton, Switch, Tooltip } from 'antd';
import { useEffect, useId, useState, type ReactNode } from 'react';

import type { AiTemplateCatalog } from '../../src/modules/ai-templates/catalog.js';
import type { Catalog, SceneKey } from '../../src/modules/ai-templates/model.js';
import { imageInterpretationPromptKey } from '../../src/modules/image-interpretations/prompt.js';
import { PromptEditor } from './prompt-editor';
import { SceneVariables } from './scene-variables';
import { TabStrip } from './navigation';
import { Pill, SaveBar } from './ui';
import { systemPromptVariables, type TemplateConstant } from '../../src/modules/ai-templates/prompt-variables.js';
import { AdminApiError, adminRequest } from './session';
import './ai-templates.css';

type Item = Catalog['items'][number];
type SceneView = Awaited<ReturnType<AiTemplateCatalog['get']>>;
type TemplateScene = SceneKey | 'image_interpretation';
type PromptSettings = { revision: number; values: Record<string, unknown> };
const promptKey = imageInterpretationPromptKey;
const scenes = [
  { key: 'content_asset_outline', label: '资产纲要' },
  { key: 'content_asset_insight', label: '深度洞察' },
  { key: 'basic_positioning', label: '基础定位' },
  { key: 'editor_polish', label: '编辑器润色' },
  { key: 'image_interpretation', label: '图片解读' },
] as const;
const fallbackMessages: Record<string, string> = {
  AI_TEMPLATE_DRAFT_CONFLICT: '其他人已更新草稿。请先复制需要保留的内容，再重新加载。',
  AI_TEMPLATE_PROMPT_REQUIRED: '请为每个可用模板填写提示词。',
  AI_TEMPLATE_PARENT_INVALID: '请为子模板选择已有分组。',
  AI_TEMPLATE_TEXT_INVALID: '文案或提示词含有无效字符，请检查复制的内容。',
  AI_TEMPLATE_CONSTANTS_INVALID: '请检查常量名：不能重复或与系统变量重名，内容不能循环引用，嵌套最多 8 层。',
  BAD_REQUEST: '请检查标题、提示词、常量和展示数量。',
};

const partitionItems = (items: Item[], parentKey: string | null) => items.filter(item =>
  item.kind === 'group' ? parentKey === null : item.parentKey === parentKey);

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return <div className="template-field"><label htmlFor={id}>{label}</label>{children(id)}</div>;
}

function CatalogPreview({ catalog }: { catalog: Catalog }) {
  const [parentKey, setParentKey] = useState<string | null>(null);
  const group = catalog.items.find(item => item.kind === 'group' && item.itemKey === parentKey);
  const items = partitionItems(catalog.items, parentKey).filter(item => item.enabled
    && (item.kind === 'template' || partitionItems(catalog.items, item.itemKey).some(child => child.enabled)));
  const limit = group?.kind === 'group' ? group.displayLimit : catalog.displayLimit;
  return (
    <div className="template-preview">
      {parentKey && <Button size="small" className="justify-self-start" onClick={() => setParentKey(null)}>返回一级目录</Button>}
      <div className="template-preview-heading">
        <h2>{group?.title ?? catalog.title}</h2>
        <p>首屏 {Math.min(items.length, limit)} 项 · 共 {items.length} 项</p>
      </div>
      {items.length ? <ul className="template-preview-list">
        {items.slice(0, limit).map(item => {
          const content = <>
            <span className="block font-medium wrap-anywhere">{item.icon ? `${item.icon} ` : ''}{item.title}</span>
            {item.description && <span className="mt-1 block text-xs text-console-muted wrap-anywhere">{item.description}</span>}
          </>;
          return <li key={item.itemKey}>
            {item.kind === 'group'
              ? <button type="button" className="template-preview-group" onClick={() => setParentKey(item.itemKey)}><span>{content}</span><span className="template-chevron" aria-hidden="true" /></button>
              : <div className="template-preview-item">{content}</div>}
          </li>;
        })}
      </ul> : <p className="template-empty">这个目录还没有可展示的模板</p>}
    </div>
  );
}

export function AiTemplatesPage({ canEditPrompt, csrfToken, onSessionExpired, onDirtyChange }: {
  canEditPrompt: boolean;
  csrfToken: string;
  onSessionExpired: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [scene, setScene] = useState<TemplateScene>('content_asset_outline');
  const [promptSettings, setPromptSettings] = useState<PromptSettings>();
  const [prompt, setPrompt] = useState('');
  const [view, setView] = useState<SceneView>();
  const [constants, setConstants] = useState<TemplateConstant[]>([]);
  const [catalog, setCatalog] = useState<Catalog>();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [panel, setPanel] = useState<'preview' | 'history'>();
  const [loadCount, setLoadCount] = useState(0);
  const [pending, setPending] = useState<'draft' | 'publish' | 'restore' | 'prompt' | 'constants'>();
  const [notice, setNotice] = useState<{ type: 'error' | 'success'; text: string }>();
  const image = scene === 'image_interpretation';
  const dirty = image ? !!promptSettings && prompt !== promptSettings.values[promptKey] : !!catalog && catalog !== view?.draft;
  const constantsDirty = !!view && constants !== view.constants;
  const hasUnsavedChanges = dirty || constantsDirty;
  const path = `ai-template-scenes/${scene}`;
  const singleTemplate = scene === 'content_asset_insight' || scene === 'basic_positioning';

  useEffect(() => {
    onDirtyChange(hasUnsavedChanges);
    return () => onDirtyChange(false);
  }, [hasUnsavedChanges, onDirtyChange]);

  useEffect(() => {
    const controller = new AbortController();
    async function fetchScene() {
      if (image) {
        const settings = await adminRequest<PromptSettings>('configuration', { signal: controller.signal });
        if (controller.signal.aborted) return;
        const savedPrompt = settings.values[promptKey];
        if (typeof savedPrompt !== 'string') throw new Error('Image interpretation prompt is missing');
        setPromptSettings(settings);
        setPrompt(savedPrompt);
        return;
      }
      const next = await adminRequest<SceneView>(path, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setView(next);
      setCatalog(next.draft);
      setConstants(next.constants);
      setSelectedKey(null);
    }
    void fetchScene().catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      setNotice({ type: 'error', text: image ? '暂时无法加载图片解读提示词。' : '暂时无法加载模板配置。' });
    });
    return () => controller.abort();
  }, [image, path, loadCount, onSessionExpired]);

  function load(next: TemplateScene) {
    setView(undefined);
    setPromptSettings(undefined);
    setCatalog(undefined);
    setNotice(undefined);
    if (next === scene) setLoadCount(value => value + 1);
    else setScene(next);
  }

  function changeScene(next: TemplateScene) {
    if (next === scene) return;
    if (hasUnsavedChanges && !window.confirm('有未保存的修改。切换场景并放弃这些修改？')) return;
    load(next);
    window.scrollTo(0, 0);
  }

  async function save(action: 'draft' | 'publish' | 'restore', version?: number) {
    if (!view || !catalog || pending) return;
    setPending(action);
    setNotice(undefined);
    try {
      const next = await adminRequest<SceneView>(`${path}/${action}`, {
        method: action === 'draft' ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({
          draftRevision: view.draftRevision,
          ...(action === 'restore' ? { version } : { catalog }),
        }),
      });
      setView(next);
      setCatalog(next.draft);
      setConstants(current => current === view.constants ? next.constants : current);
      if (action === 'restore') {
        setSelectedKey(null);
        setPanel(undefined);
      }
      setNotice({ type: 'success', text: action === 'draft' ? '草稿已保存。' : `版本 ${next.publishedRevision} 已发布。` });
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      const message = error instanceof AdminApiError ? fallbackMessages[error.code ?? ''] : undefined;
      setNotice({ type: 'error', text: message ?? '保存失败，请稍后重试。' });
    } finally {
      setPending(undefined);
    }
  }

  async function saveConstants() {
    if (!view || !constantsDirty || pending) return;
    setPending('constants');
    setNotice(undefined);
    try {
      const result = await adminRequest<{ constants: TemplateConstant[] }>(`${path}/constants`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ constants }),
      });
      setConstants(result.constants);
      setView(current => current ? { ...current, constants: result.constants } : current);
      setNotice({ type: 'success', text: '变量已保存，对后续调用生效。' });
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      const message = error instanceof AdminApiError ? fallbackMessages[error.code ?? ''] : undefined;
      setNotice({ type: 'error', text: message ?? '保存变量失败，请重试。' });
    } finally {
      setPending(undefined);
    }
  }

  async function savePrompt() {
    if (!canEditPrompt || !promptSettings || !dirty || !prompt.trim() || pending) return;
    setPending('prompt');
    setNotice(undefined);
    try {
      const settings = await adminRequest<PromptSettings>('configuration/features', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ revision: promptSettings.revision, values: { [promptKey]: prompt } }),
      });
      setPromptSettings(settings);
      setPrompt(String(settings.values[promptKey]));
      setNotice({ type: 'success', text: '提示词已保存，对后续图片解读生效。' });
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      const message = error instanceof AdminApiError && error.status === 409
        ? '配置已被更新。请先复制需要保留的修改，再重新加载。'
        : '保存提示词失败，请重试。';
      setNotice({ type: 'error', text: message });
    } finally {
      setPending(undefined);
    }
  }

  const variables = scene === 'image_interpretation' ? []
    : [...systemPromptVariables[scene], ...constants.map(item => item.name).filter(Boolean)];
  const selected = singleTemplate ? catalog?.items[0] : catalog?.items.find(item => item.itemKey === selectedKey);

  function updateItem(item: Item) {
    setCatalog(current => current && ({ ...current, items: current.items.map(previous => previous.itemKey === item.itemKey ? item : previous) }));
  }

  function addItem(kind: Item['kind']) {
    if (!catalog || catalog.items.length >= 50) return;
    const itemKey = 'item_' + Array.from(crypto.getRandomValues(new Uint32Array(2)), value => value.toString(36)).join('_');
    const shared = { itemKey, title: kind === 'group' ? '新分组' : '新模板', description: '', icon: '', enabled: true };
    const parentKey = selected?.kind === 'group' ? selected.itemKey : selected?.parentKey ?? null;
    const item: Item = kind === 'group'
      ? { ...shared, kind, displayLimit: 5 }
      : { ...shared, kind, parentKey, prompt: '' };
    setCatalog({ ...catalog, items: [...catalog.items, item] });
    setSelectedKey(itemKey);
  }

  const siblings = catalog && selected
    ? partitionItems(catalog.items, selected.kind === 'template' ? selected.parentKey : null) : [];
  const selectedIndex = siblings.findIndex(item => item.itemKey === selectedKey);

  function moveItem(step: -1 | 1) {
    const other = siblings[selectedIndex + step];
    if (!catalog || !selected || !other) return;
    const items = catalog.items.map(item =>
      item.itemKey === other.itemKey ? selected : item.itemKey === selected.itemKey ? other : item);
    setCatalog({ ...catalog, items });
  }

  function removeItem() {
    if (!catalog || !selected) return;
    const items = catalog.items.filter(item => item.itemKey !== selected.itemKey).map(item =>
      item.kind === 'template' && item.parentKey === selected.itemKey ? { ...item, parentKey: null } : item);
    setCatalog({ ...catalog, items });
    setSelectedKey(null);
  }

  function directoryRow(item: Item) {
    return (
      <button type="button" className="template-directory-row" disabled={!!pending}
        aria-pressed={selectedKey === item.itemKey} onClick={() => setSelectedKey(item.itemKey)}>
        <span className="template-row-label">{item.title || '未命名'}</span>
        {item.kind === 'group' && <span className="template-row-meta">分组</span>}
        {!item.enabled && <Pill>下架</Pill>}
      </button>
    );
  }

  return (
    <section className="templates-page" aria-labelledby="ai-templates-title">
      <TabStrip items={scenes} value={scene}
        disabled={!!pending} label="应用场景" controls="template-workspace" onChange={changeScene} />
      <header className="page-heading">
        <div>
          <h1 className="page-title" id="ai-templates-title">AI 模板配置</h1>
          <p className="page-description">管理不同 AI 场景的系统提示词。正文或图片作为用户消息单独传入。</p>
        </div>
        {!image && <div className="template-actions" role="group" aria-label="模板操作">
          {!singleTemplate && <Button disabled={!catalog || !!pending} onClick={() => setPanel('preview')}>预览</Button>}
          <Button disabled={!view || !!pending} onClick={() => setPanel('history')}>发布记录</Button>
        </div>}
      </header>

      {notice && <Alert type={notice.type} title={notice.text} showIcon action={notice.type === 'error'
        ? <Button size="small" onClick={() => { if ((!dirty && !constantsDirty) || window.confirm('重新加载并放弃未保存的修改？')) load(scene); }}>重新加载</Button>
        : undefined} />}

      <div id="template-workspace" className="template-workspace" role="tabpanel" aria-label={scenes.find(option => option.key === scene)?.label}>
        {(view || image) && <div className="surface template-toolbar">
          {image && <Pill>内部</Pill>}
          {view && <div className="template-revision">
            <Pill tone="success">已发布 <span className="tabular-nums">v{view.publishedRevision}</span></Pill>
            {dirty && <span role="status"><Pill tone="warning">有未保存的修改</Pill></span>}
            {!dirty && view.hasUnpublishedDraft && <span role="status"><Pill tone="warning">草稿待发布</Pill></span>}
          </div>}
        </div>}

        {!(image ? promptSettings : catalog) && !notice && <div className="template-loading" role="status" aria-label="正在加载模板配置"><Skeleton active paragraph={{ rows: 6 }} /></div>}
        {image && promptSettings && <section className="surface template-form-panel" aria-label="图片解读提示词">
          <div className="template-editor-fields">
            <p className="template-scene-help">
              {canEditPrompt ? '保存后对后续调用生效。' : '修改需要超级管理员权限。'}
            </p>
            <Field label="图片解读系统提示词">
              {id => <Input.TextArea id={id} rows={8} maxLength={10_000} showCount
                value={prompt} readOnly={!canEditPrompt || !!pending} onChange={event => setPrompt(event.target.value)} />}
            </Field>
            <div className="grid min-w-0 gap-2">
              <p className="template-scene-help">服务端内部调用，每次一张图。</p>
              <pre className="overflow-x-auto rounded-md bg-console-canvas px-3 py-2 text-xs"><code>{
                'const images = createImageInterpretations(storageService);\n'
                + 'const { text } = await images.interpret(scope, resourceId);'
              }</code></pre>
            </div>
          </div>
        </section>}
        {catalog && <div className={singleTemplate ? undefined : 'template-layout'}>
          {!singleTemplate && <section className="surface template-directory" aria-labelledby="template-directory-title">
            <div className="template-directory-heading">
              <h2 id="template-directory-title">模板目录</h2>
              <span className="template-count" title="最多可添加 50 个目录项">{catalog.items.length} / 50</span>
            </div>
            <div className="template-directory-actions" role="group" aria-label="添加目录项">
              <Button size="small" disabled={!!pending || catalog.items.length >= 50} onClick={() => addItem('group')}>新建分组</Button>
              <Button size="small" disabled={!!pending || catalog.items.length >= 50} onClick={() => addItem('template')}>新建模板</Button>
            </div>
            <div className="template-directory-items">
              <button type="button" className="template-directory-row template-scene-settings" disabled={!!pending}
                aria-pressed={selectedKey === null} onClick={() => setSelectedKey(null)}>场景设置</button>
              {catalog.items.length > 0
                ? <ul className="template-tree">
                  {partitionItems(catalog.items, null).map(item => (
                    <li key={item.itemKey}>
                      {directoryRow(item)}
                      {item.kind === 'group' && <ul className="template-tree-children">
                        {partitionItems(catalog.items, item.itemKey).map(child => <li key={child.itemKey}>{directoryRow(child)}</li>)}
                      </ul>}
                    </li>
                  ))}
                </ul>
                : <p className="template-directory-empty">新建分组或模板后，目录项会显示在这里。</p>}
            </div>
          </section>}

          <section className="surface template-form-panel" aria-labelledby="template-editor-title">
            <header className="template-form-heading">
              <h2 id="template-editor-title">{selected ? selected.title || '未命名' : '场景设置'}</h2>
              {selected && !singleTemplate && <div className="template-item-actions" role="group" aria-label="目录项操作">
                <Button size="small" disabled={!!pending || selectedIndex < 1} onClick={() => moveItem(-1)}>上移</Button>
                <Button size="small" disabled={!!pending || selectedIndex >= siblings.length - 1} onClick={() => moveItem(1)}>下移</Button>
                <Popconfirm title={selected.kind === 'group' ? '移除分组并将子模板移到一级目录？' : '从草稿移除这个模板？'}
                  okText="移除" cancelText="取消" onConfirm={removeItem}>
                  <Button size="small" danger disabled={!!pending}>移除</Button>
                </Popconfirm>
              </div>}
            </header>
            <fieldset disabled={!!pending} className="template-editor-fields">
              {scene === 'basic_positioning' ? <p className="template-scene-help">整份问答以 JSON 发送给模型。请依次使用四个二级标题「你的基础资料」「建议的目标受众」「可以持续讲什么」「第一条，可以这样讲」，每节需要正文，不加总标题或其他栏目。第一条选题首行写标题，次行写开场。新版本只用于新提交的分析。</p> : singleTemplate ? <p className="template-scene-help">用户在资产详情发起生成时使用此提示词。每份资产最多成功生成一次。发布新版本不会更新已有洞察。提示词只支持下方系统变量，请要求模型直接输出 Markdown 正文。</p> : <div className="template-fields">
                <Field label="展示标题">
                  {id => <Input id={id} maxLength={64} value={selected?.title ?? catalog.title}
                    onChange={change => selected ? updateItem({ ...selected, title: change.target.value }) : setCatalog({ ...catalog, title: change.target.value })} />}
                </Field>
                {selected?.kind === 'template' ? <Field label="上级分组">
                  {id => <Select id={id} value={selected.parentKey ?? ''} disabled={!!pending}
                    options={[{ value: '', label: '一级目录' }, ...catalog.items.flatMap(item => item.kind === 'group' ? [{ value: item.itemKey, label: item.title }] : [])]}
                    onChange={parentKey => updateItem({ ...selected, parentKey: parentKey || null })} />}
                </Field> : <Field label="首屏展示数量">
                  {id => <InputNumber id={id} min={1} max={50} precision={0}
                    value={selected?.displayLimit ?? catalog.displayLimit} onChange={displayLimit => {
                      if (displayLimit === null) return;
                      if (selected) updateItem({ ...selected, displayLimit });
                      else setCatalog({ ...catalog, displayLimit });
                    }} />}
                </Field>}
                {selected && <>
                  <Field label="副标题">
                    {id => <Input id={id} maxLength={160} value={selected.description}
                      onChange={change => updateItem({ ...selected, description: change.target.value })} />}
                  </Field>
                  <Field label="图标">
                    {id => <Input id={id} maxLength={24} value={selected.icon}
                      onChange={change => updateItem({ ...selected, icon: change.target.value })} />}
                  </Field>
                </>}
              </div>}
              {selected && <div className="template-availability">
                <label htmlFor="template-enabled">{singleTemplate ? '启用生成' : '上架'}</label>
                <Switch id="template-enabled" checked={selected.enabled} disabled={!!pending} onChange={enabled => updateItem({ ...selected, enabled })} />
              </div>}
              {selected?.kind === 'template' && <div className="template-prompt-section">
                <PromptEditor key={selected.itemKey} maxLength={10_000} value={selected.prompt} variables={variables} disabled={!!pending}
                  onChange={prompt => updateItem({ ...selected, prompt })}
                  labelAside={singleTemplate ? null : <Tooltip title="接口返回由 App 每次调用选择。默认一次性返回 JSON，支持 SSE 流式返回。"
                    trigger={['hover', 'focus', 'click']}>
                    <button type="button" aria-label="JSON / SSE 返回方式说明" className="template-response-format">JSON / SSE</button>
                  </Tooltip>} />
              </div>}
              {!selected && !singleTemplate && scene !== 'image_interpretation' && <SceneVariables
                constants={constants} dirty={constantsDirty} saving={pending === 'constants'} onSave={() => void saveConstants()} systemVariables={systemPromptVariables[scene]} disabled={!!pending}
                onChange={setConstants} />}
            </fieldset>
            {!selected && <p className="template-scene-help">选中目录项可编辑展示文案和提示词。</p>}
          </section>
        </div>}

        {!image && !singleTemplate && <details className="surface template-instructions">
          <summary>变量用法与 API 传参</summary>
          <div>
            <p>在提示词中写入 <code>{'{{语气}}'}</code> 或 <code>{'{{目标.读者}}'}</code>。同名变量会用相同颜色标记。</p>
            <p>公共内容可在“场景设置”中配置为命名常量。<code>{'{{currentTime}}'}</code> 由服务端自动提供当前 UTC 时间，无需 API 传参。</p>
            <p><code>POST /api/v1/ai-template-runs</code> 的请求体可添加顶层 <code>variables</code>。字段名自定，值为字符串。</p>
            <pre>{'{ "variables": { "语气": "简洁", "目标.读者": "项目组" } }'}</pre>
            <p>变量按名称逐字匹配，区分大小写。系统变量优先于场景常量，场景常量优先于 API 传参。缺值的占位符会移除，多余字段会忽略。</p>
          </div>
        </details>}
      </div>

      {image ? (canEditPrompt && <SaveBar meta={promptSettings && <>配置版本 {promptSettings.revision}</>}>
        <Button type="primary" disabled={!dirty || !prompt.trim() || !!pending}
          loading={pending === 'prompt'} onClick={() => void savePrompt()}>保存提示词</Button>
      </SaveBar>) : (
        <SaveBar meta={view && <>已发布 v{view.publishedRevision}</>}>
          <Button disabled={!dirty || !!pending} loading={pending === 'draft'} onClick={() => void save('draft')}>保存草稿</Button>
          <Button type="primary" disabled={!catalog || !!pending || (!dirty && !view?.hasUnpublishedDraft)}
            loading={pending === 'publish'} onClick={() => void save('publish')}>保存并发布</Button>
        </SaveBar>
      )}

      <Drawer title={panel === 'preview' ? 'App 目录预览' : '发布记录'} open={!!panel} size="min(480px, 100vw)" onClose={() => setPanel(undefined)}>
        {panel === 'preview' && catalog && <CatalogPreview catalog={catalog} />}
        {panel === 'history' && view && (view.history.length
          ? <ol className="template-history">
            {view.history.map(version => <li key={version.version}>
              <div className="template-history-details">
                <p>版本 {version.version} {version.version === view.publishedRevision && <Pill tone="success">当前发布</Pill>}</p>
                <div><time dateTime={version.publishedAt}>{new Date(version.publishedAt).toLocaleString('zh-CN')}</time>
                  {version.restoredFrom && ' · 恢复自版本 ' + version.restoredFrom}</div>
              </div>
              {version.version !== view.publishedRevision && <Popconfirm title="将此版本重新发布并替换草稿？"
                okText="回滚并发布" cancelText="取消" onConfirm={() => save('restore', version.version)}>
                <Button size="small" disabled={!!pending}>回滚</Button>
              </Popconfirm>}
            </li>)}
          </ol>
          : <p className="template-empty">此场景还没有发布记录</p>)}
      </Drawer>
    </section>
  );
}
