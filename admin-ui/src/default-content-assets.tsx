import { Alert, Button, Collapse, Empty, Form, Input, Modal, Select, Space, Spin, Switch, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { assetKinds, type AssetKind } from '../../src/contracts/asset-kind';
import { defaultAssetMarkdownMaxChars, defaultAssetMediaMaxBytes, type DefaultAssetInput, type DefaultAssetTemplate } from '../../src/modules/default-content-assets/model';
import { mutate, type SessionProps } from './config-api';
import { Icon } from './icons';
import { AdminApiError, useAdminRead } from './session';

const path = 'default-content-assets';
const kindLabels: Record<AssetKind, string> = { file: '文档', creative: '自由创作', audio: '音频', image: '图片', link: '链接' };
const kindOptions = assetKinds.map(value => ({ value, label: kindLabels[value] }));

function formFailure(error: unknown, session: SessionProps) {
  if (error instanceof AdminApiError) {
    if (error.status === 401) session.onSessionExpired();
    if (error.status === 409) return '此配置已被修改，请刷新页面后重新编辑。';
    if (error.code === 'DEFAULT_ASSET_INLINE_IMAGE_UNSUPPORTED') return '正文中的内嵌图片暂不支持，请将图片单独配置为图片资产。';
    if (error.code === 'DEFAULT_ASSET_MEDIA_REQUIRED') return '请选择原始文件。';
    if (error.code === 'DEFAULT_ASSET_MEDIA_INVALID') return '文件格式或大小不符合要求。';
    if (error.code === 'DEFAULT_ASSET_URL_INVALID') return '请输入有效的 HTTP 或 HTTPS 链接。';
    if (error.code === 'DEFAULT_ASSET_CONTENT_INVALID') return '请填写标题和正文。';
    if (error.status === 413) return '文件过大，请选择较小的文件。';
  }
  return '操作失败，请重试。';
}

function mediaBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function TemplateEditor({ template, session, onClose, onSaved }: {
  template?: DefaultAssetTemplate; session: SessionProps; onClose: () => void; onSaved: () => void;
}) {
  const [form] = Form.useForm<DefaultAssetInput>();
  const kind = Form.useWatch('assetKind', form) ?? template?.assetKind ?? 'file';
  const [file, setFile] = useState<File>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const needsMedia = kind === 'image' || kind === 'audio';
  const existing = kind === template?.assetKind ? template.media : null;
  const initial: DefaultAssetInput = {
    title: template?.title ?? '', assetKind: template?.assetKind ?? 'file', contentMarkdown: template?.contentMarkdown ?? '',
    sourceUrl: template?.sourceUrl ?? undefined, enabled: template?.enabled ?? true,
  };

  async function save(values: DefaultAssetInput) {
    setError(undefined);
    if (needsMedia && !file && !existing) { setError('请选择原始文件。'); return; }
    if (file && needsMedia && file.size > defaultAssetMediaMaxBytes) { setError('原始文件大小不能超过 8 MB。'); return; }
    setSaving(true);
    try {
      const data: DefaultAssetInput = {
        title: values.title, assetKind: values.assetKind, contentMarkdown: values.contentMarkdown ?? '', enabled: values.enabled,
        ...(values.assetKind === 'link' && { sourceUrl: values.sourceUrl }),
      };
      if (needsMedia && file) data.media = { fileName: file.name, mimeType: file.type, base64: await mediaBase64(file) };
      await mutate(template ? `${path}/${template.id}` : path, session,
        template ? { ...data, versionId: template.versionId } : data, template ? 'PUT' : 'POST');
      onSaved();
    } catch (cause) {
      setError(formFailure(cause, session));
    } finally { setSaving(false); }
  }

  return (
    <Modal title={template ? '编辑默认资产' : '新增默认资产'} open width={720} onCancel={onClose}
      maskClosable={!saving} closable={!saving} cancelButtonProps={{ disabled: saving }} confirmLoading={saving}
      okText="保存" cancelText="取消" onOk={() => form.submit()}>
      {error && <Alert type="error" showIcon title={error} className="mb-3" />}
      <Form form={form} layout="vertical" initialValues={initial} onFinish={save} disabled={saving}>
        <Form.Item name="title" label="资产标题" rules={[{ required: true, whitespace: true, message: '请输入资产标题' }]}>
          <Input maxLength={240} />
        </Form.Item>
        <Form.Item name="assetKind" label="资产类型" rules={[{ required: true }]}>
          <Select options={kindOptions} onChange={() => { setFile(undefined); setError(undefined); }} />
        </Form.Item>
        {kind === 'link' && <Form.Item name="sourceUrl" label="原文链接" rules={[{ required: true, message: '请输入链接' }]}>
          <Input placeholder="https://" maxLength={2048} />
        </Form.Item>}
        <Form.Item name="contentMarkdown" label={kind === 'file' || kind === 'creative' ? 'Markdown 正文' : '正文（可选）'}
          rules={kind === 'file' || kind === 'creative' ? [{ required: true, whitespace: true, message: '请输入正文' }] : []}
          extra={kind === 'file' ? '保存时将正文生成独立的 Markdown 文档原件。' : undefined}>
          <Input.TextArea rows={10} maxLength={defaultAssetMarkdownMaxChars} />
        </Form.Item>
        {needsMedia && <Form.Item label="原始文件" required={!existing} extra="图片支持 PNG、JPEG、WebP，音频支持常用音频格式，最大 8 MB。">
          <Space direction="vertical" size="small">
            <input key={kind} type="file" aria-label="选择原始文件" disabled={saving} accept={kind === 'image' ? 'image/png,image/jpeg,image/webp' : 'audio/*'}
              onChange={event => { setFile(event.target.files?.[0]); setError(undefined); }} />
            {!file && existing && <Typography.Text type="secondary">当前文件 · {existing.fileName}</Typography.Text>}
          </Space>
        </Form.Item>}
        <Form.Item name="enabled" label="启用" valuePropName="checked">
          <Switch />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function VersionHistory({ template, session, onClose }: { template: DefaultAssetTemplate; session: SessionProps; onClose: () => void }) {
  const read = useAdminRead<{ items: DefaultAssetTemplate[] }>(`${path}/${template.id}/versions`, 0, session.onSessionExpired);
  return <Modal title="历史版本" open width={720} onCancel={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    <Typography.Paragraph type="secondary">每个内容 ID 对应一次保存的快照。历史内容保留供已经注册的用户读取。</Typography.Paragraph>
    {read.error && <Alert type="error" showIcon title={read.error} />}
    {read.loading && <Spin />}
    {read.data && <Collapse items={read.data.items.map(version => ({
      key:version.versionId,
      label: <Space><span>{version.title}</span><Tag>{kindLabels[version.assetKind]}</Tag>{version.versionId === template.versionId && <Tag color="success">当前</Tag>}</Space>,
      children: <Space direction="vertical" style={{ width: '100%' }}>
        <Typography.Text copyable>{version.versionId}</Typography.Text>
        <Typography.Text type="secondary">{new Date(version.updatedAt).toLocaleString()} · {version.enabled ? '已启用' : '已停用'}</Typography.Text>
        {version.sourceUrl && <Typography.Text copyable>{version.sourceUrl}</Typography.Text>}
        {version.media && <Typography.Text>原始文件 · {version.media.fileName}</Typography.Text>}
        <Input.TextArea readOnly value={version.contentMarkdown} rows={8} />
      </Space>,
    }))} />}
  </Modal>;
}

export function DefaultContentAssetsPage(session: SessionProps) {
  const [revision, setRevision] = useState(0);
  const read = useAdminRead<{ items: DefaultAssetTemplate[] }>(path, revision, session.onSessionExpired, true);
  const [editing, setEditing] = useState<{ template?: DefaultAssetTemplate }>();
  const [history, setHistory] = useState<DefaultAssetTemplate>();
  const refresh = () => setRevision(value => value + 1);

  return <section className="operations-page">
    <header className="page-heading">
      <div>
        <h1 className="page-title">新用户默认资产</h1>
        <Typography.Text type="secondary">新账号首次登录引用当前已启用内容，实际编辑后进入普通资产处理流程。</Typography.Text>
      </div>
      <Space>
        <Button onClick={refresh} disabled={read.loading}>刷新</Button>
        <Button type="primary" icon={<Icon name="plus" />} onClick={() => setEditing({})}>新增资产</Button>
      </Space>
    </header>
    {read.error && <Alert type="error" showIcon title={read.error} />}
    <Table<DefaultAssetTemplate> rowKey="id" loading={read.loading} dataSource={read.data?.items ?? []} pagination={false}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无默认资产" /> }}
      columns={[
        { title: '资产标题', dataIndex: 'title', render: title => <Typography.Text strong>{title}</Typography.Text> },
        { title: '类型', dataIndex: 'assetKind', render: (kind: AssetKind) => <Tag>{kindLabels[kind]}</Tag> },
        { title: '状态', dataIndex: 'enabled', render: (enabled: boolean) => <Tag color={enabled ? 'success' : 'default'}>{enabled ? '已启用' : '已停用'}</Tag> },
        { title: '更新时间', dataIndex: 'updatedAt', render: (date: string) => new Date(date).toLocaleString() },
        { title: '操作', key: 'actions', render: (_, template) => <Space>
          <Button type="link" onClick={() => setEditing({ template })}>编辑</Button>
          <Button type="link" onClick={() => setHistory(template)}>历史版本</Button>
        </Space> },
      ]}
    />
    {history && <VersionHistory template={history} session={session} onClose={() => setHistory(undefined)} />}
    {editing && <TemplateEditor template={editing.template} session={session} onClose={() => setEditing(undefined)}
      onSaved={() => { setEditing(undefined); refresh(); }} />}
  </section>;
}
