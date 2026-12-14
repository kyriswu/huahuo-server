import { Alert, Button, Drawer, Empty, Form, Input, InputNumber, Popconfirm, Select, Skeleton, Switch } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { BannerInput, BannerRow } from '../../src/modules/home-banners/model';
import { maxBannerImageBytes } from '../../src/modules/home-banners/image-limits';
import { AdminApiError, adminRequest } from './session';
import { Icon } from './icons';
import { Pill } from './ui';

const path = 'home-banners';
const errorMessages: Record<string, string> = {
  HOME_BANNER_IMAGE_URL_INVALID: '请输入有效的 HTTPS 图片地址。',
  HOME_BANNER_TARGET_INVALID: '请检查跳转地址。App 内页面使用 huahuoai://，网页使用 HTTPS。',
  HOME_BANNER_REVISION_CONFLICT: '这张轮播图已被修改，请重新加载后再编辑。',
  HOME_BANNER_IMAGE_FORMAT_INVALID: '请选择 JPEG、PNG 或 WebP 图片。',
  HOME_BANNER_IMAGE_TOO_LARGE: '图片超过 5 MB，请重新选择。',
  HOME_BANNER_IMAGE_UPLOAD_FAILED: '图片上传到 OSS 失败，本次修改尚未保存。请重试。',
  HOME_BANNER_OSS_UNAVAILABLE: '后台尚未配置可用的 OSS 图片存储。可以先使用 HTTPS 图片地址。',
};
type Notice = { type: 'error' | 'success'; text: string };

function newBannerId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // LAN HTTP exposes getRandomValues but not randomUUID. Set the UUID v4 version and variant.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function readImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('IMAGE_READ_FAILED'));
    reader.onload = () => {
      const data = String(reader.result);
      resolve(data.slice(data.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

function BannerThumbnail({ src, title }: { src: string; title: string }) {
  const [failed, setFailed] = useState(false);
  const frame = 'flex h-20 w-36 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-console-line bg-slate-50';
  if (failed) return <span className={frame + ' text-xs text-console-muted'}>图片加载失败</span>;
  return <a className={frame} href={src} target="_blank" rel="noreferrer" aria-label={`查看「${title}」原图（在新标签页打开）`}>
    <img src={src} alt={title} className="h-full w-full object-contain" loading="lazy"
      referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  </a>;
}

export function HomeBannersPage({ csrfToken, onSessionExpired }: { csrfToken: string; onSessionExpired: () => void }) {
  const [items, setItems] = useState<BannerRow[]>();
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<BannerRow>();
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const busy = saving || !!deleting;
  const [notice, setNotice] = useState<Notice>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [imageFile, setImageFile] = useState<File>();
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    adminRequest<{ items: BannerRow[] }>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setItems(data.items);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      setLoadFailed(true);
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function reload() {
    setItems(undefined);
    setLoadFailed(false);
    setAttempt(value => value + 1);
  }

  function edit(item?: BannerRow) {
    setNotice(undefined);
    setImageFile(undefined);
    const last = items?.at(-1)?.sortOrder ?? 0;
    setEditing(item ?? {
      id: newBannerId(), revision: 0, title: '', img_url: '', type: 'scheme', url: '',
      sortOrder: Math.min(last + 10, 2147483647), enabled: false,
    });
  }

  async function save(id: string, input: BannerInput, file?: File) {
    setSaving(true);
    setNotice(undefined);
    try {
      const { img_url, ...fields } = input;
      const image = file ? { imageBase64: await readImage(file) } : { img_url };
      await adminRequest<BannerRow>(`${path}/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ ...fields, ...image }),
      });
      setEditing(undefined);
      setNotice({ type: 'success', text: input.enabled ? '已保存，首页列表已更新。' : '已保存为下架状态。' });
      reload();
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      const message = error instanceof AdminApiError && errorMessages[error.code ?? ''];
      setNotice({ type: 'error', text: message || '保存失败，请检查字段或重新加载。' });
    } finally {
      setSaving(false);
    }
  }

  function toggle({ id, revision, enabled, img_url, sortOrder, type, url, title }: BannerRow) {
    void save(id, { revision, enabled: !enabled, img_url, sortOrder, type, url, title });
  }

  async function remove(item: BannerRow) {
    setDeleting(item.id);
    setNotice(undefined);
    try {
      await adminRequest(`${path}/${item.id}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ expectedRevision: item.revision }),
      });
      setItems(current => current?.filter(row => row.id !== item.id));
      setNotice({ type: 'success', text: `已删除「${item.title}」。` });
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      const text = error instanceof AdminApiError && error.status === 409
        ? '这张轮播图已被修改或删除，请重新加载列表。'
        : '删除失败，请重试。';
      setNotice({ type: 'error', text });
    } finally {
      setDeleting(undefined);
    }
  }

  return <section className="operations-page">
    <header className="page-heading">
      <h1 className="page-title">首页轮播图</h1>
      <Button type="primary" className="icon-action desktop-text-action" icon={<Icon name="plus" />}
        aria-label="新增轮播图" disabled={!items || busy} onClick={() => edit()}>
        <span className="visually-hidden-mobile">新增轮播图</span>
      </Button>
    </header>
    {notice && !editing && <Alert type={notice.type} title={notice.text} showIcon />}
    <div className="surface">
      <div className="surface-toolbar"><Button icon={<Icon name="refresh" size={16} />} disabled={busy}
        onClick={() => { setNotice(undefined); reload(); }}>重新加载</Button></div>
      {loadFailed ? <div className="p-4"><Alert type="error" title="无法加载轮播图，请重新加载。" showIcon /></div>
        : !items ? <div className="p-4"><Skeleton active /></div>
        : items.length === 0 ? <div className="p-6"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无轮播图" /></div>
        : <ul className="stacked-list">{items.map(item => <li key={item.id} className="stacked-row">
          <BannerThumbnail key={item.previewUrl ?? item.img_url} src={item.previewUrl ?? item.img_url} title={item.title} />
          <div className="stacked-copy">
            <div className="flex flex-wrap items-center gap-2"><strong className="wrap-anywhere">{item.title}</strong>
              <Pill tone={item.enabled ? 'success' : 'neutral'}>{item.enabled ? '已上架' : '已下架'}</Pill>
            </div>
            <div className="stacked-meta inline-actions">
              <span>排序 {item.sortOrder}</span><span>{item.type === 'scheme' ? 'App 内页面' : 'H5 网页'}</span>
            </div>
          </div>
          <div className="inline-actions">
            <Button disabled={busy} onClick={() => edit(item)}>编辑</Button>
            <Button disabled={busy} onClick={() => toggle(item)}>{item.enabled ? '下架' : '上架'}</Button>
            <Popconfirm title={`删除「${item.title}」？`} description="删除后，此轮播图将从后台列表和 App 首页移除。"
              okText="删除" cancelText="取消" onConfirm={() => remove(item)}>
              <Button danger disabled={busy} loading={deleting === item.id} aria-label={`删除 ${item.title}`}>删除</Button>
            </Popconfirm>
          </div>
        </li>)}</ul>}
    </div>
    <Drawer className="admin-editor" title={editing?.revision ? '编辑轮播图' : '新增轮播图'} open={!!editing} onClose={() => { if (!saving) setEditing(undefined); }}>
      {editing && <Form key={editing.id} layout="vertical" initialValues={editing} disabled={saving}
        onFinish={(values: Omit<BannerInput, 'revision'>) => void save(editing.id, { ...values, revision: editing.revision }, imageFile)}>
        {notice && <div className="mb-4"><Alert type={notice.type} title={notice.text} showIcon /></div>}
        <Form.Item name="title" label="标题" rules={[{ required: true, whitespace: true, message: '请输入标题' }]}>
          <Input maxLength={120} />
        </Form.Item>
        <Form.Item label="本地图片" htmlFor="banner-file" extra="JPEG、PNG 或 WebP，最大 5 MB。保存时上传到 OSS。">
          <input id="banner-file" type="file" ref={fileInput} accept="image/jpeg,image/png,image/webp" disabled={saving}
            onChange={event => {
              const file = event.target.files?.[0];
              if (file && (file.size === 0 || file.size > maxBannerImageBytes)) {
                event.target.value = '';
                setImageFile(undefined);
                setNotice({ type: 'error', text: '请选择非空且不超过 5 MB 的图片。' });
                return;
              }
              setNotice(undefined);
              setImageFile(file);
            }} />
          {imageFile && <Button type="link" onClick={() => {
            if (fileInput.current) fileInput.current.value = '';
            setImageFile(undefined);
          }}>取消选图</Button>}
        </Form.Item>
        <Form.Item name="img_url" label="图片地址" rules={imageFile ? [] : [{ required: true, pattern: /^https:\/\//, message: '请选择本地图片或输入 HTTPS 图片地址' }]}>
          <Input disabled={saving || !!imageFile} maxLength={4096} placeholder="也可填写现有 HTTPS 图片地址" />
        </Form.Item>
        <Form.Item name="type" label="跳转类型"><Select options={[{ value: 'scheme', label: 'App 内页面' }, { value: 'h5', label: 'H5 网页' }]} /></Form.Item>
        <Form.Item name="url" label="跳转地址" rules={[{ required: true, whitespace: true, message: '请输入跳转地址' }]}>
          <Input maxLength={4096} placeholder="huahuoai://dubai 或 https://" />
        </Form.Item>
        <Form.Item name="sortOrder" label="排序值" extra="数值越小越靠前。" rules={[{ required: true, message: '请输入排序值' }]}>
          <InputNumber min={0} max={2147483647} precision={0} />
        </Form.Item>
        <Form.Item name="enabled" label="上架状态" valuePropName="checked"><Switch checkedChildren="上架" unCheckedChildren="下架" /></Form.Item>
        <div className="editor-actions"><Button htmlType="submit" type="primary" loading={saving}>保存</Button></div>
      </Form>}
    </Drawer>
  </section>;
}
