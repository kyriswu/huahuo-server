import { Button } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { BackgroundInput, TagDisplay } from '../../../src/modules/system-tags/contracts';

const sizes = ['small', 'large', 'icon'] as const;
type Size = typeof sizes[number];
export type Selection = Partial<Record<Size, File | null>>;
const options = {icon: {label:'标签图标',limit:0.25}, small: {label: '小背景图', limit: 2}, large: {label: '大背景图', limit: 5}};

export class InvalidBackground extends Error {}

function dataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function imagePayload(selection: Selection) {
  const result: BackgroundInput = {};
  for (const size of sizes) {
    const file = selection[size];
    if (file === undefined) continue;
    if (!file) {
      result[size] = null;
      continue;
    }
    try {
      const data = await dataUrl(file);
      const probe = new Image();
      probe.src = data;
      await probe.decode();
      result[size] = {filename: file.name, fileBase64: data.split(',')[1]!};
    } catch {
      throw new InvalidBackground(options[size].label + '无法读取，请重新选择有效图片。');
    }
  }
  return Object.keys(result).length ? result : undefined;
}

function Picker({size, file, existing, change, busy}: {
  size: Size; file?: File | null; existing?: string | null; change: (file?: File | null) => void; busy: boolean;
}) {
  const {label, limit} = options[size];
  const limitText = size==='icon' ? '256 KB' : limit+' MB';
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const src = file ? preview : file === null ? null : existing;
  function choose(next?: File | null) {
    if (next && (!/\.(jpe?g|png|webp)$/i.test(next.name) || !next.size)) {
      return setError('请选择有效的 JPG、PNG 或 WebP 图片');
    }
    if (next && next.size > limit * 1024 ** 2) return setError('图片不能超过 ' + limitText);
    setError('');
    change(next);
  }
  return <div className="tag-image-picker">
    <div><strong>{label}</strong><small>最多 {limitText}</small></div>
    <input hidden type="file" aria-label={label} ref={input} accept=".jpg,.jpeg,.png,.webp" disabled={busy}
      onChange={event => {
        const selected = event.target.files?.[0];
        event.target.value = '';
        if (selected) choose(selected);
      }} />
    <button type="button" className="tag-image-preview" data-kind={size} aria-label={'选择' + label} disabled={busy}
      onClick={() => input.current?.click()}>
      {src ? <img src={src} alt={label + '预览'} onError={() => setError('图片预览失败，请检查文件或重新选择')} />
        : file === null ? '保存后移除' : '＋ 选择图片'}
    </button>
    <div className="tag-image-actions">
      {src && <Button size="small" type="link" onClick={() => input.current?.click()}>替换</Button>}
      {src && <Button size="small" type="link" danger onClick={() => choose(existing ? null : undefined)}>移除</Button>}
      {existing && file !== undefined && <Button size="small" type="link" onClick={() => choose()}>恢复原图</Button>}
    </div>
    {error && <small role="alert" className="tag-error">{error}</small>}
  </div>;
}

export function BackgroundPicker({existing, value, onChange, busy}: {
  existing?: TagDisplay; value: Selection; onChange: (value: Selection) => void; busy: boolean;
}) {
  return <>
    <div className="tag-images">
      {sizes.map(size => <Picker key={size} size={size} existing={size==='icon' ? existing?.icon : existing?.background[size]} file={value[size]}
        busy={busy} change={file => onChange({...value, [size]: file})} />)}
    </div>
    <small className="tag-image-hint">图片均选填，支持 JPG、PNG、WebP。保存标签后生效。</small>
  </>;
}
