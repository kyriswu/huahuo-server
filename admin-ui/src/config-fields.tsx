import { Button, Input, InputNumber, Select, Switch } from 'antd';
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { drawValues, groupCount } from '../../src/modules/app-configs/random-fields';
import { configFileLimit } from '../../src/modules/app-configs/file-limits';
import type { JsonValue } from '../../src/modules/app-configs/model';
import { fieldError, type ConfigRecord, type TemplateField } from '../../src/modules/app-configs/template';
import { CopyValue } from './ui';

type EditValue = JsonValue | File;
type EditValues = Record<string, EditValue>;
type FieldProps = {
  field: TemplateField;
  value?: EditValue;
  preview?: string;
  ossUrl?: string;
  published?: boolean;
  onChange: (value?: EditValue) => void;
};
export function fileField(f: TemplateField) {
  return f.component === 'image' || f.component === 'file';
}

export function FileAddresses({ address, ossUrl, published, compact = false }: {
  address: string;
  ossUrl: string;
  published: boolean;
  compact?: boolean;
}) {
  return (
    <div className={compact ? 'config-oss-compact' : 'config-oss-detail'}>
      {published ? (
        <>
          {!compact && <span className="stacked-meta">长期访问地址 · 持有链接即可免登录访问</span>}
          <CopyValue key={address} value={address} displayValue={compact ? '长期访问地址' : address} copyLabel="复制长期访问地址" />
        </>
      ) : (
        <span className="stacked-meta">未对外展示，长期地址不可用</span>
      )}
      {!compact && <span className="stacked-meta">OSS 原地址 · 私有文件，访问需要授权</span>}
      <CopyValue key={ossUrl} value={ossUrl} displayValue={compact ? 'OSS 原地址' : ossUrl} copyLabel="复制 OSS 原地址" />
    </div>
  );
}

function FileInput({ field, value, preview, ossUrl, published, onChange }: FieldProps) {
  const [error, setError] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const isImage = field.component === 'image';
  const limit = configFileLimit(field) / (1024 * 1024);
  const accept = field.accept?.length
    ? field.accept.map((e) => '.' + e).join(',')
    : isImage
      ? '.png,.jpg,.jpeg,.webp'
      : undefined;
  const pending = value instanceof File ? value : undefined;
  useEffect(() => {
    if (!pending || !isImage) return;
    const url = URL.createObjectURL(pending);
    setImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pending, isImage]);
  const src = pending ? imageUrl : value && (preview || String(value));
  function pick(file: File) {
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
    onChange(file);
  }
  return (
    <div className="grid min-w-0 gap-2">
      {isImage && src && <img className="max-h-40 max-w-full rounded-lg object-contain" src={src} alt={field.label} />}
      {!isImage && pending && <span className="wrap-anywhere">{pending.name}</span>}
      {ossUrl && typeof value === 'string' && (
        <FileAddresses address={value} ossUrl={ossUrl} published={!!published} />
      )}
      {pending && <span className="stacked-meta">上架后，持有长期地址的任何人均可免登录访问该文件。</span>}
      <div className="inline-actions">
        <label className="config-upload">
          {value ? '替换文件' : isImage ? '上传图片' : '上传文件'}
          <input
            type="file"
            aria-label={field.label}
            accept={accept}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) pick(f);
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
      {typeof value === 'string' && !ossUrl && !field.allowExternalUrl && (
        <div className="inline-actions min-w-0">
          <span className="stacked-meta">配置地址</span>
          <CopyValue value={value} copyLabel="复制配置地址" />
        </div>
      )}
      {field.allowExternalUrl && !pending && (
        <Input
          aria-label={field.label + '配置地址'}
          placeholder={ossUrl ? '或粘贴外部 HTTPS 地址替换已上传文件' : '或输入 HTTPS 地址'}
          value={!ossUrl && typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      )}
    </div>
  );
}

function GroupedRandomInput({ field, value, onChange }: FieldProps) {
  const [sample, setSample] = useState<string[]>([]);
  const groups = field.groups!;
  const overrides = value && typeof value === 'object' && !(value instanceof File) && !Array.isArray(value)
    ? value : undefined;
  function update(next?: Record<string, JsonValue>) {
    setSample([]);
    onChange(next);
  }
  return (
    <div className="grid gap-2">
      {!field.required && <div className="inline-actions">
        <Switch checked={!!overrides} aria-label={field.label + '启用分组抽取'}
          onChange={checked => update(checked ? {} : undefined)} />
        返回该字段
      </div>}
      {(overrides || field.required) && <>
        {groups.map(group => (
          <div key={group.id} className="config-random-group">
            <div className="inline-actions">
              <strong className="wrap-anywhere">{group.name}</strong>
              <span>从 {group.values.length} 项中抽取</span>
              <InputNumber
                aria-label={group.name + '抽取数量'}
                value={groupCount(group, overrides) || null}
                min={1} max={group.values.length} precision={0}
                onChange={v => {
                  const next = { ...overrides };
                  if (v === group.count) delete next[group.id];
                  else next[group.id] = v ?? 0;
                  update(next);
                }}
              />
              <span>项</span>
            </div>
            <details className="stacked-meta">
              <summary className="cursor-pointer">查看候选值</summary>
              {group.values.map(item => <div className="wrap-anywhere" key={item}>{item}</div>)}
            </details>
          </div>
        ))}
        <div className="inline-actions">
          <Button disabled={!!fieldError(field, overrides)}
            onClick={() => setSample(groups.flatMap(g => drawValues(g.values, groupCount(g, overrides))))}>
            试抽一次
          </Button>
          <Button type="text" onClick={() => update({})}>恢复模板数量</Button>
        </div>
        {!!sample.length && <code className="wrap-anywhere" aria-live="polite">{JSON.stringify(sample)}</code>}
        <small className="stacked-meta">每次请求按组独立抽取，再按上方顺序合并。试抽结果不会保存。</small>
      </>}
    </div>
  );
}

function RandomInput({ field, value, onChange }: FieldProps) {
  const [sample, setSample] = useState<string[]>([]);
  const options = field.options ?? [];
  const count = typeof value === 'number' ? value : null;
  return (
    <div className="grid gap-2">
      <div className="inline-actions">
        <span>从 {options.length} 项中随机抽取</span>
        <InputNumber
          aria-label={field.label + '抽取数量'}
          value={count}
          min={1}
          max={options.length}
          precision={0}
          onChange={(v) => {
            setSample([]);
            onChange(v ?? undefined);
          }}
        />
        <span>项</span>
        <Button
          disabled={!count || !!fieldError(field, count)}
          onClick={() => count && setSample(drawValues(options.map(o => o.value), count))}
        >
          试抽一次
        </Button>
      </div>
      <details className="stacked-meta">
        <summary className="cursor-pointer">查看候选值</summary>
        {options.map(o => <div className="wrap-anywhere" key={o.value}>{o.label} · {o.value}</div>)}
      </details>
      {sample.length > 0 && <code className="wrap-anywhere" aria-live="polite">{JSON.stringify(sample)}</code>}
      <small className="stacked-meta">只保存抽取数量。App 每次请求都会重新抽取，试抽结果不会保存。</small>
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
    case 'random':
      return f.groups ? <GroupedRandomInput {...props} /> : <RandomInput {...props} />;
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
  const values: EditValues = {};
  for (const field of fields) {
    const v = row ? row.data[field.key] : (field.groups ? {} : field.defaultValue ?? (field.component === 'switch' ? false : undefined));
    if (v !== undefined) values[field.key] = field.component === 'json' ? JSON.stringify(v, null, 2) : v;
  }
  return values;
}

export function parseFields(fields: TemplateField[], values: EditValues, original?: ConfigRecord) {
  const data: ConfigRecord['data'] = {};
  const files = new Map<string, File>();
  for (const field of fields) {
    const current = values[field.key];
    if (current instanceof File) {
      files.set(field.key, current);
      continue;
    }
    let value = current;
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
  return { data, files };
}

export function DynamicFields({
  fields,
  values,
  onChange,
  original,
}: {
  fields: TemplateField[];
  values: EditValues;
  onChange: Dispatch<SetStateAction<EditValues>>;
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
            published={!!original?.enabled && !f.hidden}
            preview={values[f.key] === original?.data[f.key] ? original?.previews?.[f.key] : undefined}
            ossUrl={values[f.key] === original?.data[f.key] ? original?.ossUrls?.[f.key] : undefined}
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
