import { Alert, Button, Checkbox, Dropdown, Empty, Form, Grid, Input, InputNumber, Modal, Select, Space, Table, type TableColumnsType } from 'antd';
import { useRef, useState } from 'react';
import { maxTagImportRows, type SystemTag, type planImport } from '../../../src/modules/system-tags/plan';
import type { TagWorkbook } from './workbook';
import type { ManualTag, TagDisplay } from '../../../src/modules/system-tags/contracts';
import { BackgroundPicker, imagePayload, InvalidBackground, type Selection } from './backgrounds';
import { Icon } from '../icons';
import { AdminApiError, adminRequest, useAdminRead } from '../session';
import { Pill } from '../ui';
import { downloadTemplate, parseFile } from './excel';
import './style.css';

type ListedTag = SystemTag & {display: TagDisplay; available: boolean; path: string[]};
type TagNode = ListedTag & {children?: TagNode[]};
const levels = ['一级', '二级', '三级'];
function summary(counts: Counts) {
  return `一级 ${counts.categories} 个、二级 ${counts.topics} 个、三级 ${counts.subtopics} 个`;
}
type Preview = ReturnType<typeof planImport>['preview'] & {revision: string};
type Counts = Pick<Preview, 'categories' | 'topics' | 'subtopics' | 'skipped'>;
type Action = 'edit' | 'toggle' | 'delete';
type Editor = {kind: 'add'; parentId?: string} | {kind: 'excel'} |
  {kind: Action; tag: ListedTag; revision: string; descendants: number; parentPaused: boolean};
type Props = {editable: boolean; csrfToken: string; onSessionExpired: () => void};
const path = 'system-tags';

function errorMessage(error: unknown) {
  if (error instanceof InvalidBackground) return error.message;
  if (error instanceof AdminApiError) {
    switch (error.code) {
      case 'SYSTEM_TAG_STALE':
      case 'SYSTEM_TAG_NOT_FOUND': return '标签库已变化，请关闭弹窗并刷新列表后重试。';
      case 'SYSTEM_TAG_HAS_CHILDREN': return '请先处理该标签下的子标签。';
      case 'SYSTEM_TAG_IN_USE': return '该标签仍被采集配置、资讯或用户关注引用，可改为停用。';
      case 'SYSTEM_TAG_STORAGE_UNAVAILABLE': return '图片存储暂不可用，标签未保存，请稍后重试。';
      case 'SYSTEM_TAG_IMAGE_INVALID': return '请检查图片格式和扩展名，支持 JPG、PNG 和 WebP。';
      case 'SYSTEM_TAG_IMAGE_TOO_LARGE': return '小背景图不能超过 2 MB，大背景图不能超过 5 MB。';
      case 'SYSTEM_TAG_PREVIEW_STALE': return '标签库已变化，请重新预览文件。';
      case 'SYSTEM_TAG_CONFLICT': return '标签名称或编码冲突，请检查同级名称和编码。';
      case 'SYSTEM_TAG_PARENT_INVALID': return '上级不存在、已停用或已经是三级，请刷新后重试。';
      case 'SYSTEM_TAG_IMPORT_INVALID': return '存在未解决的错误，请修正后重新选择文件。';
    }
    if (error.status === 403) return '当前会话无法写入，请检查权限或重新登录。';
    if (error.status === 413) return '数据过大，请拆分文件。';
    if (error.status === 400) return '请检查名称、编码、排序和说明。';
  }
  return '请求未完成，请刷新列表确认结果后再试。';
}

const fontPalette = [
  ['墨黑','#1F2329'],['深灰','#646A73'],['白色','#FFFFFF'],['红色','#DC2626'],
  ['粉色','#DB2777'],['橙色','#EA580C'],['琥珀','#B45309'],['绿色','#15803D'],
  ['青色','#0F766E'],['蓝色','#2563EB'],['靛蓝','#4F46E5'],['紫色','#9333EA'],
] as const;

function TagEditor({editor, parents, csrfToken, onSessionExpired, close, saved}: Omit<Props, 'editable'> & {
  editor: Editor; parents: ListedTag[]; close: () => void; saved: (result: Counts | string) => void;
}) {
  const [form] = Form.useForm<ManualTag>();
  const excel = editor.kind === 'excel';
  const tag = 'tag' in editor ? editor.tag : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selection, select] = useState<Selection>({});
  const [file, setFile] = useState<File>();
  const [batch, setBatch] = useState<TagWorkbook & {preview: Preview}>();
  const input = useRef<HTMLInputElement>(null);
  const fontColor = Form.useWatch('fontColor',form);
  const parentId = Form.useWatch('parentId', form);
  const depth = tag ? tag.path.length - 1 : parents.find(tag => tag.id === parentId)?.path.length ?? 0;
  const preview = batch?.preview;
  const count = preview ? preview.categories + preview.topics + preview.subtopics : 0;

  const post = <T,>(suffix: string, body: unknown) => adminRequest<T>(path + suffix, {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken}, body: JSON.stringify(body),
  });
  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await work(); }
    catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) onSessionExpired();
      else {
        if (cause instanceof AdminApiError && cause.status === 409 && excel) setBatch(undefined);
        setError(errorMessage(cause));
      }
    } finally { setBusy(false); }
  }
  function read(selected: File) {
    setBatch(undefined);
    setFile(selected);
    void run(async () => {
      let parsed: TagWorkbook;
      try { parsed = await parseFile(selected); }
      catch (cause) { setError((cause as Error).message); return; }
      setBatch({...parsed, preview: await post<Preview>('/import/preview', {rows: parsed.rows})});
    });
  }
  function submit() {
    if (!excel) return form.submit();
    if (!batch || batch.preview.errors || !count) return;
    void run(async () => saved(await post<Counts>('/import', {rows: batch.rows, revision: batch.preview.revision})));
  }

  async function change(values?: ManualTag) {
    if (!('tag' in editor)) return;
    const {tag, revision, kind} = editor;
    const enabled = kind === 'toggle' ? !tag.enabled : tag.enabled;
    await adminRequest(path + '/' + tag.id, {
      method: kind === 'delete' ? 'DELETE' : 'PUT',
      headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken},
      body: JSON.stringify(kind === 'delete' ? {revision} : {
        revision, enabled, name: values?.name ?? tag.name, description: values ? values.description ?? '' : tag.description ?? '',
        sortOrder: values ? values.sortOrder ?? 0 : tag.sortOrder, background: values?.background, featured:values?.featured, fontColor:values?.fontColor,
      }),
    });
    const verb = kind === 'delete' ? '删除' : kind === 'edit' ? '更新' : enabled ? '启用' : '停用';
    saved('已' + verb + '「' + (values?.name ?? tag.name) + '」。');
  }
  if (editor.kind === 'toggle' || editor.kind === 'delete') {
    const remove = editor.kind === 'delete';
    const verb = remove ? '删除' : editor.tag.enabled ? '停用' : '启用';
    return <Modal open title={verb + '标签'} okText={'确认' + verb} cancelText="取消" confirmLoading={busy}
      okButtonProps={{danger: remove || editor.tag.enabled}} onCancel={() => { if (!busy) close(); }} onOk={() => void run(() => change())}>
      <p className="tag-path">{editor.tag.path.join(' / ')}</p>
      <p>{remove ? '删除后无法恢复。有子标签或仍被采集配置、资讯、用户关注引用的标签无法删除。'
        : editor.tag.enabled ? '该标签' + (editor.descendants ? '及其下的 ' + editor.descendants + ' 个标签' : '') + '将暂停使用。保留采集配置和下级各自的启停设置。'
        : editor.parentPaused ? '上级处于停用状态。启用本级后，仍需先启用上级才能使用。'
        : '已保存的采集选择将恢复生效。单独停用的下级标签仍保持停用。'}</p>
      {error && <Alert showIcon type="error" title={error} />}
    </Modal>;
  }
  return <Modal open width={excel ? 900 : 560} title={excel ? '从 Excel 导入系统标签' : tag ? '编辑标签' : '手动添加标签'}
    onCancel={() => { if (!busy) close(); }} onOk={submit} confirmLoading={busy}
    closable={!busy} cancelButtonProps={{disabled: busy}} okButtonProps={{disabled: excel && (!count || !!preview?.errors)}}
    okText={excel ? (count ? `确认导入 ${count} 个标签` : '确认导入') : '保存标签'} cancelText="取消">
    {!excel ? <Form form={form} layout="vertical" disabled={busy} className="tag-form" requiredMark={false}
      initialValues={tag ? {name:tag.name, description:tag.description ?? '', sortOrder:tag.sortOrder, code:tag.code,featured:tag.display.featured ?? false,fontColor:tag.display.fontColor ?? undefined}
        : {featured:false, parentId: editor.kind === 'add' ? editor.parentId ?? '' : '', sortOrder: 0}}
      onFinish={values => void run(async () => {
        const background = await imagePayload(selection);
        const fontColor = values.fontColor || null;
        if (tag) return change({...values, fontColor, background});
        saved(await post<Counts>('', {
          ...values, fontColor, background, parentId: values.parentId || undefined, code: values.code?.trim() || undefined, sortOrder: values.sortOrder ?? 0,
        }));
      })}>
      {tag ? <p className="tag-path">{tag.path.join(' / ')}</p> : <Form.Item name="parentId" label="上级标签">
        <Select showSearch={{optionFilterProp: 'label'}} options={[
          {value: '', label: '无，创建一级标签'},
          ...parents.map(tag => ({value: tag.id, label: tag.path.join(' / ')})),
        ]} />
      </Form.Item>}
      <Form.Item name="name" label={levels[depth] + '标签名称'} rules={[{required: true, whitespace: true, message: '请输入标签名称'}]}>
        <Input maxLength={80} placeholder={['如 科技数码','如 人工智能','如 大语言模型'][depth]} autoFocus />
      </Form.Item>
      <div className="tag-fields">
        <Form.Item name="code" label={tag ? '标签编码（不可修改）' : '标签编码（选填）'} rules={[{
          pattern: /^(?!other$)[a-z][a-z0-9_-]{0,63}$/i, message: '请用字母开头，仅限字母、数字、_ 和 -，保留 other',
        }]}>
          <Input maxLength={64} readOnly={!!tag} placeholder="留空自动生成" />
        </Form.Item>
        <Form.Item name="sortOrder" label="同级排序"><InputNumber min={0} max={2147483647} precision={0} /></Form.Item>
      </div>
      <Form.Item name="description" label="说明（选填）"><Input.TextArea rows={3} maxLength={500} placeholder="简述这个标签涵盖的内容" /></Form.Item>
      <Form.Item name="featured" valuePropName="checked">
        <Checkbox>设为精选</Checkbox>
      </Form.Item>
      <Form.Item label="字体颜色（选填）">
        <div className="tag-palette" role="group" aria-label="预设字体颜色">
          {fontPalette.map(([label,hex]) => <button key={hex} type="button" disabled={busy}
            aria-label={label+' '+hex} title={label+' '+hex} aria-pressed={fontColor?.toUpperCase()===hex}
            style={{backgroundColor:hex}} onClick={()=>form.setFieldValue('fontColor',hex)} />)}
        </div>
        <Space wrap>
          <input type="color" aria-label="选择字体颜色" disabled={busy}
            value={fontColor && /^#[0-9a-f]{6}$/i.test(fontColor) ? fontColor : '#000000'}
            onChange={event=>form.setFieldValue('fontColor',event.target.value.toUpperCase())} />
          <Form.Item name="fontColor" noStyle rules={[{pattern:/^#[0-9a-f]{6}$/i,message:'请输入六位十六进制颜色，例如 #FF6600'}]}>
            <Input aria-label="字体颜色值" placeholder="默认颜色" maxLength={7} style={{width:130}} />
          </Form.Item>
          <Button type="link" onClick={()=>form.setFieldValue('fontColor','')}>恢复默认</Button>
        </Space>
      </Form.Item>
      <BackgroundPicker existing={tag?.display} value={selection} onChange={select} busy={busy} />
    </Form> : <div className="tag-import">
      <p>可直接选择飞书导出的《外部世界_三级标签》或使用后台模板。每行填写完整路径，缺少的上级会自动创建，已有标签保留原配置。</p>
      <div className="tag-drop">
        <input type="file" accept=".xlsx" ref={input} hidden aria-label="选择 Excel 文件" onChange={event => {
          const selected = event.target.files?.[0];
          event.target.value = '';
          if (selected) read(selected);
        }} />
        <Space wrap>
          <Button disabled={busy} onClick={() => input.current?.click()}>{file ? '重新选择文件' : '选择 Excel 文件'}</Button>
          <Button type="link" disabled={busy} onClick={() => void run(async () => {
            try { await downloadTemplate(); } catch (cause) { setError((cause as Error).message); }
          })}>下载模板</Button>
          {!!file && !batch && !busy && <Button type="link" onClick={() => read(file)}>重新预览</Button>}
        </Space>
        <small>{file?.name || `支持 .xlsx，最大 1 MB，单次最多 ${maxTagImportRows} 行。`}</small>
        {batch && <small>已读取「{batch.sheetName}」{batch.rows.length} 行{batch.layout === 'catalog' && '，仅导入标签路径，按原表顺序排列'}</small>}
      </div>
      {preview && <>
        <Alert type={preview.errors ? 'error' : count ? 'info' : 'warning'} showIcon
          title={`新增 ${summary(preview)}，跳过 ${preview.skipped} 行，错误 ${preview.errors} 行`}
          description={preview.errors ? '请修正错误行后重新选择文件。本次不会写入任何标签。' : !count ? '所有标签已存在，无需导入。' : undefined} />
        {!!preview.implicit.length && <details>
          <summary style={{cursor: 'pointer'}}>查看自动补建的 {preview.implicit.length} 个上级标签</summary>
          <div className="tag-implicit">{preview.implicit.join('、')}</div>
        </details>}
        <Table rowKey="row" size="small" dataSource={preview.lines} scroll={{x: 700, y: 275}}
          pagination={{pageSize: 30, hideOnSinglePage: true, showSizeChanger: false, size: 'small', showLessItems: true}} columns={[
            {title: '行号', dataIndex: 'row', width: 62},
            {title: '一级标签', dataIndex: 'category', width: '18%'},
            {title: '二级标签', dataIndex: 'topic', width: '18%', render: value => value || '—'},
            {title: '三级标签', dataIndex: 'subtopic', width: '18%', render: value => value || '—'},
            {title: '预览结果', render: (_, line) => <span className={`tag-${line.status}`}>{line.message}</span>,
              filters: [{text: '仅错误', value: 'error'}, {text: '仅跳过', value: 'skip'}, {text: '仅新增', value: 'add'}],
              onFilter: (value, line) => line.status === value},
          ]} />
      </>}
    </div>}
    {error && <Alert showIcon type="error" title={error} />}
  </Modal>;
}

export function SystemTagsPage(props: Props) {
  const [revision, refresh] = useState(0);
  const [query, search] = useState('');
  const [notice, setNotice] = useState('');
  const [editor, edit] = useState<Editor>();
  const [expanded, expand] = useState<readonly React.Key[]>();
  const compact = !Grid.useBreakpoint().md;
  const result = useAdminRead<{items: ListedTag[]; revision: string}>(path, revision, props.onSessionExpired, true);
  const items = result.data?.items ?? [];
  const children = new Map<string | null, ListedTag[]>();
  const totals = [0, 0, 0];
  for (const tag of items) {
    const siblings = children.get(tag.parentId) ?? [];
    siblings.push(tag);
    children.set(tag.parentId, siblings);
    totals[tag.path.length - 1]!++;
  }
  const roots = children.get(null) ?? [];
  const parents = roots.flatMap(tag => [tag, ...children.get(tag.id) ?? []]).filter(tag => tag.available);
  const needle = query.trim().toLowerCase();
  function branch(tag: ListedTag, showAll: boolean): TagNode[] {
    const match = showAll || tag.name.toLowerCase().includes(needle) || tag.code.toLowerCase().includes(needle);
    const nested = (children.get(tag.id) ?? []).flatMap(child => branch(child, match));
    return match || nested.length ? [{...tag, children: nested.length ? nested : undefined}] : [];
  }
  const nodes = roots.flatMap(tag => branch(tag, !needle));
  function descendants(id: string): number {
    return (children.get(id) ?? []).reduce((sum, child) => sum + 1 + descendants(child.id), 0);
  }
  function actions(tag: TagNode) {
    const start = (kind: Action) => edit({kind, tag, revision: result.data!.revision, descendants: descendants(tag.id),
      parentPaused: !!tag.parentId && !items.find(t => t.id === tag.parentId)?.available});
    const add = () => edit({kind: 'add', parentId: tag.id});
    const canAdd = tag.path.length < 3 && tag.available;
    const toggle = tag.enabled ? '停用' : '启用';
    const next = '添加' + levels[tag.path.length];
    if (compact) return <Dropdown trigger={['click']} menu={{items: [
      {key:'edit',label:'编辑',onClick:() => start('edit')},
      ...(canAdd ? [{key:'add',label:next,onClick:add}] : []),
      {key:'toggle',label:toggle,onClick:() => start('toggle')},
      {key:'delete',label:'删除',danger:true,disabled:children.has(tag.id),onClick:() => start('delete')},
    ]}}><Button size="small">操作 ▾</Button></Dropdown>;
    return <div className="tag-actions">
      <Button type="link" size="small" onClick={() => start('edit')}>编辑</Button>
      {canAdd && <Button type="link" size="small" onClick={add}>{next}</Button>}
      <Button type="link" size="small" onClick={() => start('toggle')}>{toggle}</Button>
      <Button type="link" size="small" danger disabled={children.has(tag.id)}
        title={children.has(tag.id) ? '请先处理子标签' : undefined} onClick={() => start('delete')}>删除</Button>
    </div>;
  }
  const state = (tag: ListedTag) => tag.available ? '启用' : tag.enabled ? '上级停用' : '停用';
  const columns: TableColumnsType<TagNode> = [
    {title: '标签名称', dataIndex: 'name', width: compact ? undefined : 240, render: (name, tag) => <>
      {tag.display?.icon && <img className="tag-thumbnail" src={tag.display.icon} loading="lazy" alt="标签图标" />}
      {tag.display?.fontColor && <span className="tag-color-dot" title={tag.display.fontColor} style={{backgroundColor:tag.display.fontColor}} />}
      {tag.display?.background.small && <img className="tag-thumbnail" src={tag.display.background.small} loading="lazy" alt="" />}
      {tag.parentId ? <span className="tag-child">{name}</span> : <strong>{name}</strong>}
      {tag.display?.featured && <small className="tag-featured">精选</small>}
      {children.has(tag.id) && <small className="tag-n">{children.get(tag.id)?.length}</small>}
      {compact && <small className="tag-code">{tag.available ? '' : state(tag) + ' · '}{tag.code}</small>}
    </>},
    {title: '标签编码', dataIndex: 'code', width: 180, responsive: ['md'], ellipsis: true, render: value => <code title={value}>{value}</code>},
    {title: '说明', dataIndex: 'description', responsive: ['md'], ellipsis: true, render: value => value || '—'},
    {title: '排序', dataIndex: 'sortOrder', width: 70, responsive: ['md']},
    {title: '状态', width: 116, responsive: ['md'], render: (_, tag) => <Pill tone={tag.available ? 'success' : 'neutral'}>{state(tag)}</Pill>},
  ];
  if (props.editable) columns.push({title: '操作', width: compact ? 86 : 250, render: (_, tag) => actions(tag)});

  return <section className="operations-page system-tags">
    <header className="page-heading">
      <div><h1 className="page-title">系统标签</h1>
        <p className="page-description">{result.data && `一级 ${totals[0]} · 二级 ${totals[1]} · 三级 ${totals[2]}`}{!props.editable && ' · 只读'}</p>
      </div>
      {props.editable && <Space wrap>
        <Button disabled={!result.data} onClick={() => edit({kind: 'excel'})}>导入 Excel</Button>
        <Button disabled={!result.data} type="primary" icon={<Icon name="plus" />} onClick={() => edit({kind: 'add'})}>手动添加</Button>
      </Space>}
    </header>
    {notice && <Alert type="success" showIcon title={notice} closable onClose={() => setNotice('')} />}
    {result.error && <Alert type="error" title={result.error} action={<Button onClick={() => refresh(v => v + 1)}>重试</Button>} />}
    <div className="surface">
      <div className="surface-heading"><Input allowClear prefix={<Icon name="search" />} placeholder="搜索标签名称或编码"
        aria-label="搜索标签名称或编码" value={query} onChange={event => { search(event.target.value); expand(undefined); }} />
        <Button type="text" icon={<Icon name="refresh" />} onClick={() => refresh(v => v + 1)}>刷新</Button></div>
      <Table rowKey="id" dataSource={nodes} columns={columns} loading={result.loading}
        scroll={compact ? undefined : {x: 965}} expandable={{expandedRowKeys: expanded ?? (needle || items.length <= 100
          ? items.filter(t => children.has(t.id)).map(t => t.id) : []), onExpandedRowsChange: expand, indentSize: compact ? 12 : 20}}
        pagination={{defaultPageSize: 20, hideOnSinglePage: true, showSizeChanger: false}}
        locale={{emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={needle ? '没有匹配的标签' : '暂无系统标签'} />}} />
    </div>
    {editor && <TagEditor {...props} editor={editor} parents={parents} close={() => edit(undefined)}
      saved={data => {
        edit(undefined); refresh(v => v + 1);
        if (typeof data === 'string') { setNotice(data); return; }
        search(''); expand(undefined);
        setNotice(`已新增${summary(data)}${data.skipped ? '，跳过 ' + data.skipped + ' 行' : ''}。`);
      }} />}
  </section>;
}
