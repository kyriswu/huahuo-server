import { Alert, Button, Empty, Form, Grid, Input, InputNumber, Modal, Select, Space, Table, type TableColumnsType } from 'antd';
import { useRef, useState } from 'react';
import { maxTagImportRows, type SystemTag, type planImport } from '../../../src/modules/system-tags/plan';
import type { TagWorkbook } from './workbook';
import type { ManualTag } from '../../../src/modules/system-tags/service';
import { Icon } from '../icons';
import { AdminApiError, adminRequest, useAdminRead } from '../session';
import { Pill } from '../ui';
import { downloadTemplate, parseFile } from './excel';
import './style.css';

type ListedTag = SystemTag & {available: boolean; path: string[]};
type TagNode = ListedTag & {children?: TagNode[]};
const levels = ['一级', '二级', '三级'];
function summary(counts: Counts) {
  return `一级 ${counts.categories} 个、二级 ${counts.topics} 个、三级 ${counts.subtopics} 个`;
}
type Preview = ReturnType<typeof planImport>['preview'] & {revision: string};
type Counts = Pick<Preview, 'categories' | 'topics' | 'subtopics' | 'skipped'>;
type Editor = {kind: 'add'; parentId?: string} | {kind: 'excel'};
type Props = {editable: boolean; csrfToken: string; onSessionExpired: () => void};
const path = 'system-tags';

function errorMessage(error: unknown) {
  if (error instanceof AdminApiError) {
    switch (error.code) {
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

function TagEditor({editor, parents, csrfToken, onSessionExpired, close, saved}: Omit<Props, 'editable'> & {
  editor: Editor; parents: ListedTag[]; close: () => void; saved: (counts: Counts) => void;
}) {
  const [form] = Form.useForm<ManualTag>();
  const excel = editor.kind === 'excel';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [file, setFile] = useState<File>();
  const [batch, setBatch] = useState<TagWorkbook & {preview: Preview}>();
  const input = useRef<HTMLInputElement>(null);
  const parentId = Form.useWatch('parentId', form);
  const depth = parents.find(tag => tag.id === parentId)?.path.length ?? 0;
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

  return <Modal open width={excel ? 900 : 500} title={excel ? '从 Excel 导入系统标签' : '手动添加标签'}
    onCancel={() => { if (!busy) close(); }} onOk={submit} confirmLoading={busy}
    closable={!busy} cancelButtonProps={{disabled: busy}} okButtonProps={{disabled: excel && (!count || !!preview?.errors)}}
    okText={excel ? (count ? `确认导入 ${count} 个标签` : '确认导入') : '保存标签'} cancelText="取消">
    {!excel ? <Form form={form} layout="vertical" disabled={busy} className="tag-form" requiredMark={false}
      initialValues={{parentId: editor.parentId ?? '', sortOrder: 0}}
      onFinish={values => void run(async () => saved(await post<Counts>('', {
        ...values, parentId: values.parentId || undefined, code: values.code?.trim() || undefined, sortOrder: values.sortOrder ?? 0,
      })))}>
      <Form.Item name="parentId" label="上级标签">
        <Select showSearch={{optionFilterProp: 'label'}} options={[
          {value: '', label: '无，创建一级标签'},
          ...parents.map(tag => ({value: tag.id, label: tag.path.join(' / ')})),
        ]} />
      </Form.Item>
      <Form.Item name="name" label={levels[depth] + '标签名称'} rules={[{required: true, whitespace: true, message: '请输入标签名称'}]}>
        <Input maxLength={80} placeholder={['如 科技数码','如 人工智能','如 大语言模型'][depth]} autoFocus />
      </Form.Item>
      <div className="tag-fields">
        <Form.Item name="code" label="标签编码（选填）" rules={[{
          pattern: /^(?!other$)[a-z][a-z0-9_-]{0,63}$/i, message: '请用字母开头，仅限字母、数字、_ 和 -，保留 other',
        }]}>
          <Input maxLength={64} placeholder="留空自动生成" />
        </Form.Item>
        <Form.Item name="sortOrder" label="同级排序"><InputNumber min={0} max={2147483647} precision={0} /></Form.Item>
      </div>
      <Form.Item name="description" label="说明（选填）"><Input.TextArea rows={3} maxLength={500} placeholder="简述这个标签涵盖的内容" /></Form.Item>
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
  const compact = !Grid.useBreakpoint().md;
  const result = useAdminRead<{items: ListedTag[]}>(path, revision, props.onSessionExpired);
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
  const columns: TableColumnsType<TagNode> = [
    {title: '标签名称', dataIndex: 'name', width: compact ? undefined : 240, render: (name, tag) => <>
      {tag.parentId ? <span className="tag-child">{name}</span> : <strong>{name}</strong>}
      {children.has(tag.id) && <small className="tag-n">{children.get(tag.id)?.length}</small>}
      {compact && <small className="tag-code">{tag.available ? '' : '已停用 · '}{tag.code}</small>}
    </>},
    {title: '标签编码', dataIndex: 'code', width: 180, responsive: ['md'], ellipsis: true, render: value => <code title={value}>{value}</code>},
    {title: '说明', dataIndex: 'description', responsive: ['md'], ellipsis: true, render: value => value || '—'},
    {title: '排序', dataIndex: 'sortOrder', width: 70, responsive: ['md']},
    {title: '状态', width: 90, responsive: ['md'], render: (_, tag) => <Pill tone={tag.available ? 'success' : 'neutral'}>{tag.available ? '启用' : '停用'}</Pill>},
  ];
  if (props.editable) columns.push({title: '操作', width: compact ? 96 : 114, render: (_, tag) => tag.path.length < 3 && tag.available &&
    <Button type="link" size="small" onClick={() => edit({kind: 'add', parentId: tag.id})}>添加{levels[tag.path.length]}</Button>});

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
        aria-label="搜索标签名称或编码" value={query} onChange={event => search(event.target.value)} />
        <Button type="text" icon={<Icon name="refresh" />} onClick={() => refresh(v => v + 1)}>刷新</Button></div>
      <Table key={revision + ':' + items.length + ':' + needle} rowKey="id" dataSource={nodes} columns={columns} loading={result.loading}
        scroll={compact ? undefined : {x: 860}} expandable={{defaultExpandAllRows: !!needle || items.length <= 100, indentSize: compact ? 12 : 20}}
        pagination={{defaultPageSize: 20, hideOnSinglePage: true, showSizeChanger: false}}
        locale={{emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={needle ? '没有匹配的标签' : '暂无系统标签'} />}} />
    </div>
    {editor && <TagEditor {...props} editor={editor} parents={parents} close={() => edit(undefined)}
      saved={data => {
        edit(undefined); search(''); refresh(v => v + 1);
        setNotice(`已新增${summary(data)}${data.skipped ? '，跳过 ' + data.skipped + ' 行' : ''}。`);
      }} />}
  </section>;
}
