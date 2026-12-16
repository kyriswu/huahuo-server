import { Button, Input, InputNumber, Select, Switch } from 'antd';
import { useState, type Dispatch, type SetStateAction } from 'react';
import type { JsonValue } from '../../src/modules/app-configs/model';
import { fieldError, type ConfigRecord, type TemplateField } from '../../src/modules/app-configs/template';

type FieldProps = {
  field: TemplateField;
  value?: JsonValue;
  preview?: string;
  onChange: (value?: JsonValue) => void;
};
export function fileField(f: TemplateField) {
  return f.component === 'image' || f.component === 'file';
}

function FileInput({ field, value, preview, onChange }: FieldProps) {
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const isImage = field.component === 'image';
  const limit = field.maxSizeMB ?? 5;
  const accept = field.accept?.length
    ? field.accept.map((e) => '.' + e).join(',')
    : isImage
      ? '.png,.jpg,.jpeg,.webp'
      : undefined;
  const pending = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  const ext = String(pending?.filename).split('.').pop()?.toLowerCase();
  const mime = ext === 'jpg' || ext === 'jpeg' ? 'jpeg' : ext;
  const src = pending ? 'data:image/' + mime + ';base64,' + pending.fileBase64 : value && (preview || String(value));
  async function pick(file: File) {
    setError('');
    if (!file.size || file.size > limit * 1024 * 1024) return setError('请选择不超过 ' + limit + ' MB 的非空文件');
    const ext = file.name
      .split('.')
      .at(-1)
      ?.toLowerCase()
      .replace(/^jpeg$/, 'jpg');
    if (
      !ext ||
      (field.accept?.length && !field.accept.includes(ext)) ||
      (isImage && !['jpg', 'png', 'webp'].includes(ext))
    ) {
      return setError('不支持此文件格式');
    }
    setLoading(true);
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      onChange({ filename: file.name, fileBase64: url.slice(url.indexOf(',') + 1) });
    } catch {
      setError('读取文件失败');
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="grid gap-2">
      {isImage && src && <img className="max-h-40 max-w-full rounded-lg object-contain" src={src} alt={field.label} />}
      {!isImage && value && <span className="wrap-anywhere">{pending ? String(pending.filename) : String(value)}</span>}
      <div className="inline-actions">
        <label className="config-upload">
          {loading ? '读取中…' : value ? '替换文件' : isImage ? '上传图片' : '上传文件'}
          <input
            type="file"
            aria-label={field.label}
            accept={accept}
            disabled={loading}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void pick(f);
            }}
          />
        </label>
        {value && (
          <Button type="link" onClick={() => onChange()}>
            移除
          </Button>
        )}
        <span className="stacked-meta">
          {accept?.replaceAll('.', '').replaceAll(',', ' / ')} 最大 {limit} MB
        </span>
      </div>
      {error && (
        <span role="alert" className="text-red-700">
          {error}
        </span>
      )}
      {field.allowExternalUrl && !pending && (
        <Input
          placeholder="或输入 HTTPS 地址"
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      )}
    </div>
  );
}

export function FieldControl(props: FieldProps) {
  const { field: f, value, onChange } = props;
  const attributes = { 'aria-label': f.label, placeholder: f.placeholder || '请输入' + f.label };
  const str = typeof value === 'string' ? value : '';
  switch (f.component) {
    case 'file':
    case 'image':
      return <FileInput {...props} />;
    case 'number':
      return (
        <InputNumber
          {...attributes}
          style={{ width: '100%' }}
          min={f.min}
          max={f.max}
          precision={f.precision}
          value={typeof value === 'number' ? value : null}
          onChange={(v) => onChange(v ?? undefined)}
        />
      );
    case 'switch':
      return <Switch aria-label={f.label} checked={value === true} onChange={onChange} />;
    case 'select':
    case 'multiSelect':
      return (
        <Select
          {...attributes}
          allowClear
          style={{ width: '100%' }}
          options={f.options}
          mode={f.component === 'multiSelect' ? 'multiple' : undefined}
          value={value as string | string[] | undefined}
          onChange={(v) => onChange(v)}
        />
      );
    case 'datetime':
    case 'color':
      return (
        <Input
          {...attributes}
          type={f.component === 'color' ? 'color' : 'datetime-local'}
          value={str}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      );
    case 'textarea':
    case 'json':
      return (
        <Input.TextArea
          {...attributes}
          rows={4}
          value={str}
          maxLength={f.maxLength}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    default:
      return <Input {...attributes} value={str} maxLength={f.maxLength} onChange={(e) => onChange(e.target.value)} />;
  }
}

export function editValues(fields: TemplateField[], row?: ConfigRecord) {
  const values: ConfigRecord['data'] = {};
  for (const field of fields) {
    const v = row ? row.data[field.key] : (field.defaultValue ?? (field.component === 'switch' ? false : undefined));
    if (v !== undefined) values[field.key] = field.component === 'json' ? JSON.stringify(v, null, 2) : v;
  }
  return values;
}

export function parseFields(fields: TemplateField[], values: ConfigRecord['data'], original?: ConfigRecord) {
  const data: ConfigRecord['data'] = {};
  for (const field of fields) {
    let value = values[field.key];
    if (field.component === 'json' && typeof value === 'string') {
      try {
        value = value.trim() ? JSON.parse(value) : undefined;
      } catch {
        throw new Error('「' + field.label + '」需要有效的 JSON');
      }
    }
    if (!(fileField(field) && value && (typeof value === 'object' || value === original?.data[field.key]))) {
      const message = fieldError(field, value);
      if (message) throw new Error(message);
    }
    if (value !== undefined) data[field.key] = value;
  }
  return data;
}

export function DynamicFields({
  fields,
  values,
  onChange,
  original,
}: {
  fields: TemplateField[];
  values: ConfigRecord['data'];
  onChange: Dispatch<SetStateAction<ConfigRecord['data']>>;
  original?: ConfigRecord;
}) {
  return (
    <div className="grid gap-4">
      {fields.map((f, index) => (
        <div key={index} className="config-field">
          <span>
            {f.label || '未命名字段'}
            {f.required && <b className="text-red-600"> *</b>}
          </span>
          <FieldControl
            field={f}
            value={values[f.key]}
            preview={values[f.key] === original?.data[f.key] ? original?.previews?.[f.key] : undefined}
            onChange={(v) =>
              onChange((previous) => {
                const next = { ...previous };
                if (v === undefined) delete next[f.key];
                else next[f.key] = v;
                return next;
              })
            }
          />
          {f.help && <small className="stacked-meta">{f.help}</small>}
        </div>
      ))}
    </div>
  );
}
