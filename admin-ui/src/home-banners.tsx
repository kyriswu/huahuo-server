import { Alert, Button, Drawer, Empty, Form, Input, InputNumber, Modal, Select, Skeleton, Switch, Tag } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { BannerInput, BannerRow } from '../../src/modules/home-banners/model';
import { bannerImageHeight, bannerImageWidth, maxBannerImageBytes } from '../../src/modules/home-banners/image-limits';
import { readBannerTarget, writeBannerTarget, type BannerTargetType } from './home-banner-target';
import { AdminApiError, adminRequest } from './session';

const path = 'home-banners';
const imageSize = `${bannerImageWidth} × ${bannerImageHeight} 像素`;
const targetTypes = {
  scheme: { label: 'App 内页面', placeholder: 'huahuoai://dubai' },
  h5: { label: 'H5 网页', placeholder: 'https://' },
  external: { label: '跳转到外部', placeholder: 'huahuoai://webview?url=https://www.baidu.com&outside=1' },
} satisfies Record<BannerTargetType, { label: string; placeholder: string }>;
const targetOptions = Object.entries(targetTypes).map(([value, { label }]) => ({ value, label }));
const errorMessages: Record<string, string> = {
  HOME_BANNER_IMAGE_URL_INVALID: '请输入有效的 HTTPS 图片地址。',
  HOME_BANNER_TARGET_INVALID: '请检查跳转地址。App 内页面使用 huahuoai://，网页使用 HTTPS。',
  HOME_BANNER_REVISION_CONFLICT: '这张轮播图已被修改，请重新加载后再编辑。',
  HOME_BANNER_IMAGE_FORMAT_INVALID: '请选择 JPEG、PNG 或 WebP 图片。',
  HOME_BANNER_IMAGE_DIMENSIONS_INVALID: `图片尺寸必须为 ${imageSize}。`,
  HOME_BANNER_IMAGE_TOO_LARGE: '图片超过 5 MB，请重新选择。',
  HOME_BANNER_IMAGE_UPLOAD_FAILED: '图片上传到 OSS 失败，本次修改尚未保存。请重试。',
  HOME_BANNER_OSS_UNAVAILABLE: '后台尚未配置可用的 OSS 图片存储。可以先使用 HTTPS 图片地址。',
};
type Notice = { type: 'error' | 'success'; text: string };
type BannerFormValues = Omit<BannerInput, 'revision' | 'type' | 'url'> & {
  type: BannerTargetType;
  addresses: Partial<Record<BannerTargetType, string>>;
  imageFiles?: File[];
};

function initialFormValues(item: BannerRow): BannerFormValues {
  const { type, url } = readBannerTarget(item);
  const addresses = type === 'scheme' ? { scheme: url } : { h5: url, external: url };
  return { ...item, type, addresses };
}

function validateImageDimensions(src: string) {
  return new Promise<void>((resolve, reject) => {
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    const timer = window.setTimeout(() => {
      image.removeAttribute('src');
      reject(new Error('读取图片超时，请检查图片后重试。'));
    }, 15000);
    image.onerror = () => {
      window.clearTimeout(timer);
      reject(new Error('无法读取图片，请检查图片文件或地址。'));
    };
    image.onload = () => {
      window.clearTimeout(timer);
      if (image.naturalWidth === bannerImageWidth && image.naturalHeight === bannerImageHeight) resolve();
      else reject(new Error(`当前图片为 ${image.naturalWidth} × ${image.naturalHeight} 像素，要求为 ${imageSize}。`));
    };
    image.src = src;
  });
}

function validateImageAddress(address: string) {
  let source: URL;
  try { source = new URL(address); } catch { throw new Error(errorMessages.HOME_BANNER_IMAGE_URL_INVALID); }
  if (source.protocol !== 'https:' || source.username || source.password) throw new Error(errorMessages.HOME_BANNER_IMAGE_URL_INVALID);
  return validateImageDimensions(source.href);
}

async function validateImageFiles(_: unknown, files?: File[]) {
  if (!files?.length) return;
  if (files.length > 1) throw new Error('请每次选择一张图片。');
  const file = files[0]!;
  if (!file.size || file.size > maxBannerImageBytes) throw new Error('请选择非空且不超过 5 MB 的图片。');
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const signature = String.fromCharCode(...header);
  let mime: string;
  if (signature.startsWith('\x89PNG\r\n\x1a\n')) mime = 'image/png';
  else if (signature.startsWith('\xff\xd8\xff')) mime = 'image/jpeg';
  else if (signature.startsWith('RIFF') && signature.slice(8) === 'WEBP') mime = 'image/webp';
  else throw new Error(errorMessages.HOME_BANNER_IMAGE_FORMAT_INVALID);
  await validateImageDimensions(`data:${mime};base64,${await readImage(file)}`);
}

interface ImagePickerProps {
  id?: string;
  value?: File[];
  onChange?: (files: File[]) => void;
  disabled: boolean;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}

function ImagePicker({ value, onChange, disabled, ...inputProps }: ImagePickerProps) {
  const [dragging, setDragging] = useState(false);
  return <>
    <label className={`relative flex min-h-20 items-center justify-center rounded-lg border border-dashed px-3 py-4 text-center focus-within:outline-2 focus-within:outline-console-accent ${dragging ? 'border-console-accent bg-console-accent-soft' : 'border-console-muted'}`}
      onDragOver={event => {
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
        setDragging(!disabled);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        if (!disabled && event.dataTransfer.files.length) onChange?.(Array.from(event.dataTransfer.files));
      }}>
      <span aria-hidden="true">{dragging ? '松开以选择图片' : '将图片拖到这里，或点击选择'}</span>
      <input {...inputProps} type="file" accept="image/jpeg,image/png,image/webp" disabled={disabled}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
        onChange={event => {
          if (event.target.files?.length) onChange?.(Array.from(event.target.files));
          event.target.value = '';
        }} />
    </label>
    {!!value?.length && <div className="mt-1 flex items-center gap-2">
      <span className="min-w-0 break-all">{value.map(file => file.name).join('、')}</span>
      <Button type="link" disabled={disabled} onClick={() => onChange?.([])}>取消选图</Button>
    </div>}
  </>;
}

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
    reader.onerror = () => reject(new Error('无法读取图片，请重新选图。'));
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

function BannerTimingPreview({ items }: { items?: BannerRow[] }) {
  const [playback, setPlayback] = useState<{ banners: BannerRow[]; seconds: number }>();
  const [index, setIndex] = useState(0);
  const enabled = items?.filter(item => item.enabled) ?? [];
  const current = playback?.banners[index];

  useEffect(() => {
    if (!playback || playback.banners.length < 2) return;
    const timer = window.setInterval(() => {
      setIndex(previous => (previous + 1) % playback.banners.length);
    }, playback.seconds * 1000);
    return () => window.clearInterval(timer);
  }, [playback]);

  return <>
    <form className="grid gap-2 rounded-xl border border-console-line bg-white px-4 py-3"
      onSubmit={event => {
        event.preventDefault();
        if (!enabled.length) return;
        const seconds = Number(new FormData(event.currentTarget).get('seconds'));
        setIndex(0);
        setPlayback({ banners: enabled, seconds });
      }}>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="banner-preview-seconds" className="font-medium">每张图停留时间</label>
        <input id="banner-preview-seconds" name="seconds" type="number" required min={1} max={2147483} step={1} defaultValue={3}
          aria-describedby="banner-preview-note" className="w-20 rounded-md border border-console-line px-2 py-1" />
        <span>秒</span>
        <Button htmlType="submit" disabled={!enabled.length}>预览轮播</Button>
      </div>
      <p id="banner-preview-note" className="text-sm text-console-muted">
        仅用于本页预览，刷新后恢复为 3 秒。{items && !enabled.length && '上架图片后即可预览。'}
        {enabled.length === 1 && '再上架一张图片即可预览切换效果。'}
      </p>
    </form>
    <Modal title="轮播预览" open={!!playback} footer={null} onCancel={() => setPlayback(undefined)}>
      {playback && current && <figure>
        <img src={current.previewUrl ?? current.img_url} alt={current.title} referrerPolicy="no-referrer"
          className="aspect-35/13 w-full rounded-lg bg-slate-50 object-contain" />
        <figcaption className="mt-2 flex items-baseline justify-between gap-3 text-sm">
          <span className="wrap-anywhere">{current.title}</span>
          <span className="shrink-0 text-console-muted">{index + 1} / {playback.banners.length}</span>
        </figcaption>
      </figure>}
    </Modal>
  </>;
}

export function HomeBannersPage({ csrfToken, onSessionExpired }: { csrfToken: string; onSessionExpired: () => void }) {
  const [items, setItems] = useState<BannerRow[]>();
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<BannerRow>();
  const [deleting, setDeleting] = useState<BannerRow>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [loadFailed, setLoadFailed] = useState(false);
  const editorGeneration = useRef(0);
  const openGeneration = editorGeneration.current;
  useEffect(() => () => { editorGeneration.current += 1; }, []);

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
    const last = items?.at(-1)?.sortOrder ?? 0;
    setEditing(item ?? {
      id: newBannerId(), revision: 0, title: '', img_url: '', type: 'scheme', url: '',
      sortOrder: Math.min(last + 10, 2147483647), enabled: false,
    });
  }

  function closeEditor() {
    editorGeneration.current += 1;
    setEditing(undefined);
  }

  async function save(id: string, input: BannerInput, file?: File) {
    setSaving(true);
    setNotice(undefined);
    try {
      const { img_url, ...fields } = input;
      if (!file && editing && img_url !== editing.img_url) {
        try { await validateImageAddress(img_url); }
        catch (error) {
          setNotice({ type: 'error', text: error instanceof Error ? error.message : '无法读取图片。' });
          return;
        }
      }
      const image = file ? { imageBase64: await readImage(file) } : { img_url };
      await adminRequest<BannerRow>(`${path}/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ ...fields, ...image }),
      });
      closeEditor();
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
    if (saving) return;
    setSaving(true);
    setNotice(undefined);
    try {
      await adminRequest(`${path}/${item.id}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ revision: item.revision }),
      });
      setNotice({ type: 'success', text: `已删除「${item.title}」。` });
      reload();
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      else if (error instanceof AdminApiError && error.code === 'HOME_BANNER_NOT_FOUND') {
        setNotice({ type: 'error', text: `「${item.title}」已被删除，正在重新加载列表。` });
        reload();
      } else if (error instanceof AdminApiError && error.code === 'HOME_BANNER_REVISION_CONFLICT') {
        setNotice({ type: 'error', text: `「${item.title}」已被修改，请核对最新内容后再删除。` });
        reload();
      } else {
        setNotice({ type: 'error', text: '暂时无法确认删除结果，请重新加载列表后再试。' });
      }
    } finally {
      setSaving(false);
      setDeleting(undefined);
    }
  }

  return <section className="grid min-w-0 gap-4">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-xl font-semibold">首页轮播图</h1>
        <p className="mt-1 text-sm text-console-muted">图片尺寸为 <strong>{imageSize}</strong>。</p>
      </div>
      <div className="flex gap-2">
        <Button disabled={saving} onClick={() => { setNotice(undefined); reload(); }}>重新加载</Button>
        <Button type="primary" disabled={!items || saving} onClick={() => edit()}>新增轮播图</Button>
      </div>
    </header>
    <BannerTimingPreview items={items} />
    {notice && !editing && <Alert type={notice.type} title={notice.text} showIcon />}
    <div className="rounded-xl border border-console-line bg-white">
      {loadFailed ? <div className="p-5"><Alert type="error" title="无法加载轮播图，请重新加载。" showIcon /></div>
        : !items ? <div className="p-5"><Skeleton active /></div>
        : items.length === 0 ? <div className="p-8"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无轮播图" /></div>
        : <ul className="divide-y divide-console-line">{items.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-4 p-4">
          <BannerThumbnail key={item.previewUrl ?? item.img_url} src={item.previewUrl ?? item.img_url} title={item.title} />
          <div className="grid min-w-0 flex-1 gap-1.5">
            <div className="flex flex-wrap items-center gap-2"><strong className="wrap-anywhere">{item.title}</strong>
              <Tag color={item.enabled ? 'green' : 'default'}>{item.enabled ? '已上架' : '已下架'}</Tag>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-sm text-console-muted">
              <span>排序 {item.sortOrder}</span><span>{targetTypes[readBannerTarget(item).type].label}</span>
            </div>
          </div>
          <div className="flex flex-wrap gap-2"><Button disabled={saving} onClick={() => edit(item)}>编辑</Button>
            <Button color="default" variant={item.enabled ? 'filled' : 'solid'} disabled={saving} onClick={() => toggle(item)}>{item.enabled ? '下架' : '上架'}</Button>
            <Button danger disabled={saving} onClick={() => setDeleting(item)}>删除</Button>
          </div>
        </li>)}</ul>}
    </div>
    <Modal title="删除轮播图" open={!!deleting} okText="确认删除" cancelText="取消"
      okButtonProps={{ danger: true }} cancelButtonProps={{ disabled: saving, autoFocus: true }} confirmLoading={saving}
      closable={!saving} keyboard={!saving} mask={{ closable: !saving }}
      onOk={() => { if (deleting) void remove(deleting); }} onCancel={() => { if (!saving) setDeleting(undefined); }}>
      <p className="wrap-anywhere">确定删除「{deleting?.title}」吗？</p>
    </Modal>
    <Drawer title={editing?.revision ? '编辑轮播图' : '新增轮播图'} open={!!editing} onClose={() => { if (!saving) closeEditor(); }}>
      {editing && <Form<BannerFormValues> key={editing.id} layout="vertical" initialValues={initialFormValues(editing)} disabled={saving}
        onFinish={({ imageFiles, type, addresses, ...values }) => {
          if (editorGeneration.current !== openGeneration) return;
          try {
            const target = writeBannerTarget(type, addresses[type] ?? '', editing);
            void save(editing.id, { ...values, ...target, revision: editing.revision }, imageFiles?.[0]);
          } catch (error) {
            setNotice({ type: 'error', text: error instanceof Error ? error.message : '请检查跳转地址。' });
          }
        }}>
        {notice && <div className="mb-4"><Alert type={notice.type} title={notice.text} showIcon /></div>}
        <Form.Item name="title" label="标题" rules={[{ required: true, whitespace: true, message: '请输入标题' }]}>
          <Input maxLength={120} />
        </Form.Item>
        <Form.Item name="imageFiles" label="本地图片" rules={[{ validator: validateImageFiles }]}
          extra={<><strong>{imageSize}</strong>，JPEG、PNG 或 WebP，最大 5 MB。点击保存后上传。</>}>
          <ImagePicker disabled={saving} />
        </Form.Item>
        <Form.Item noStyle shouldUpdate={(previous, next) => previous.imageFiles !== next.imageFiles}>
          {({ getFieldValue }) => {
            const hasFile = !!getFieldValue('imageFiles')?.length;
            return <Form.Item name="img_url" label="图片地址" dependencies={['imageFiles']}
              rules={hasFile ? [] : [{ required: true, pattern: /^https:\/\//, message: '请选择本地图片或输入 HTTPS 图片地址。' }]}>
              <Input disabled={saving || hasFile} maxLength={4096} placeholder="也可填写现有 HTTPS 图片地址" />
            </Form.Item>;
          }}
        </Form.Item>
        <Form.Item name="type" label="跳转类型"><Select options={targetOptions} /></Form.Item>
        <Form.Item noStyle shouldUpdate={(previous, next) => previous.type !== next.type}>
          {({ getFieldValue }) => {
            const type: BannerTargetType = getFieldValue('type');
            return <Form.Item key={type} name={['addresses', type]} label="跳转地址" validateTrigger="onBlur" validateFirst
              extra={type === 'external' ? '粘贴 HTTPS 网址即可，保存时会自动生成跳转地址。' : undefined}
              rules={[{ required: true, whitespace: true, message: '请输入跳转地址。' }, {
                validator: async (_, address: string) => { writeBannerTarget(type, address, editing); },
              }]}>
              <Input maxLength={4096} placeholder={targetTypes[type].placeholder} />
            </Form.Item>;
          }}
        </Form.Item>
        <Form.Item name="sortOrder" label="排序值" extra="数值越小越靠前。" rules={[{ required: true, message: '请输入排序值' }]}>
          <InputNumber min={0} max={2147483647} precision={0} />
        </Form.Item>
        <Form.Item name="enabled" label="上架状态" valuePropName="checked"><Switch checkedChildren="上架" unCheckedChildren="下架" /></Form.Item>
        <Button htmlType="submit" type="primary" loading={saving}>保存</Button>
      </Form>}
    </Drawer>
  </section>;
}
