import { Alert, Button, Checkbox, Drawer, Input, InputNumber, Modal, Popconfirm, Radio, Select } from 'antd';
import { useState } from 'react';
import { maxConfigFileMB } from '../../src/modules/app-configs/file-limits';
import { isAppConfigKey } from '../../src/modules/app-configs/constraints';
import {
  definitionError,
  modes,
  widgets,
  type ConfigTemplate,
  type Definition,
  type TemplateField,
  type Widget,
} from '../../src/modules/app-configs/template';
import { RandomSettings } from './config-random-groups';
import { DynamicFields, editValues, FieldControl, fileField } from './config-fields';
import { failure, mutate, type SessionProps } from './config-api';

const emptyField = (): TemplateField => ({ label: '', key: '', component: 'input', showInList: true });
const options = (map: Record<string, string>) => Object.entries(map).map(([value, label]) => ({ value, label }));

function FieldSettings({
  field: f,
  change,
  locked,
  optionalOnly,
  minFileMB,
  wasGrouped,
}: {
  field: TemplateField;
  change: (patch: Partial<TemplateField>) => void;
  locked: boolean;
  optionalOnly: boolean;
  minFileMB: number;
  wasGrouped: boolean;
}) {
  const choice = ['select', 'multiSelect', 'random'].includes(f.component);
  const optionsLocked = locked && !wasGrouped;
  return (
    <div className="config-settings">
      <div className="config-columns">
        <label className="config-field">
          字段名称
          <Input
            maxLength={120}
            value={f.label}
            placeholder="例如 轮播图片"
            onChange={(e) => change({ label: e.target.value })}
          />
        </label>
        <label className="config-field">
          字段标识
          <Input
            disabled={locked}
            maxLength={64}
            value={f.key}
            placeholder="例如 img_url"
            onChange={(e) => change({ key: e.target.value })}
          />
        </label>
      </div>
      <div className="config-field">
        表单组件
        <Select
          aria-label="表单组件"
          disabled={locked}
          value={f.component}
          options={options(widgets)}
          onChange={(component: Widget) =>
            change({
              component,
              defaultValue: component === 'random' ? 1 : undefined,
              options: undefined,
              groups: undefined,
              accept: undefined,
              maxLength: undefined,
              allowExternalUrl: undefined,
              precision: undefined,
              min: undefined,
              max: undefined,
              protocol: undefined,
              maxSizeMB: undefined,
            })
          }
        />
      </div>
      <div className="inline-actions">
        <Checkbox
          disabled={locked || optionalOnly}
          checked={!!f.required}
          onChange={(e) => change({ required: e.target.checked })}
        >
          必填
        </Checkbox>
        <Checkbox checked={!!f.showInList} onChange={(e) => change({ showInList: e.target.checked })}>
          列表展示
        </Checkbox>
        <Checkbox disabled={locked} checked={!f.hidden} onChange={(e) => change({ hidden: !e.target.checked })}>
          返回给 App
        </Checkbox>
      </div>
      {optionalOnly && <small className="stacked-meta">已有数据缺少这个字段，新增字段只能设为选填。</small>}
      {f.component === 'random' && <>
        <RandomSettings field={f} change={change} />
        {locked && <small className="stacked-meta">
          调整分组或切换模式后，请在配置管理中核对抽取数量并保存数据，App 才会使用新规则。
        </small>}
      </>}
      {choice && !f.groups && (
        <div className="config-field">
          {f.component === 'random' ? '候选名称与返回值' : '选项名称与对应值'}
          {f.component === 'random' && (
            <small className="stacked-meta">每次请求从候选值中不重复抽取，App 收到字符串数组。名称仅用于后台展示。</small>
          )}
          {f.options?.map((o, i) => (
            <div key={i} className="flex gap-2">
              {(['label', 'value'] as const).map((k) => (
                <Input
                  key={k}
                  disabled={optionsLocked && k === 'value'}
                  placeholder={k === 'label' ? '名称' : '选项值'}
                  value={o[k]}
                  onChange={(e) =>
                    change({ options: f.options?.map((v, j) => (i === j ? { ...v, [k]: e.target.value } : v)) })
                  }
                />
              ))}
              <Button
                danger
                disabled={optionsLocked}
                onClick={() => change({ options: f.options?.filter((_, j) => i !== j) })}
              >
                移除
              </Button>
            </div>
          ))}
          <Button
            disabled={optionsLocked || (f.options?.length ?? 0) >= 100}
            onClick={() => change({ options: [...(f.options ?? []), { label: '', value: '' }] })}
          >
            {f.component === 'random' ? '添加候选值' : '添加选项'}
          </Button>
        </div>
      )}
      {f.component === 'number' && (
        <div className="inline-actions">
          {(['min', 'max', 'precision'] as const).map((key, i) => (
            <label key={key} className="config-field">
              {['最小值', '最大值', '小数位数'][i]}
              <InputNumber disabled={locked} value={f[key]} onChange={(v) => change({ [key]: v ?? undefined })} />
            </label>
          ))}
        </div>
      )}
      {['input', 'textarea', 'multiSelect'].includes(f.component) && (
        <label className="config-field">
          {f.component === 'multiSelect' ? '最多选择数量' : '最大长度'}
          <InputNumber
            min={1}
            precision={0}
            disabled={locked}
            value={f.maxLength}
            onChange={(v) => change({ maxLength: v ?? undefined })}
          />
        </label>
      )}
      {f.component === 'url' && (
        <div className="config-field">
          链接类型
          <Select
            disabled={locked}
            value={f.protocol ?? 'auto'}
            options={options({ auto: 'HTTPS 或 App 内跳转', https: '仅 HTTPS', huahuoai: '仅 huahuoai://' })}
            onChange={(protocol) => change({ protocol })}
          />
        </div>
      )}
      {fileField(f) ? (
        <>
          <div className="config-field">
            允许的扩展名
            <Select
              mode={f.component === 'image' ? 'multiple' : 'tags'}
              disabled={locked}
              tokenSeparators={[',', ' ']}
              placeholder={f.component === 'image' ? 'JPG、PNG、WebP' : '例如 pdf，回车确认'}
              value={f.accept}
              options={(f.component === 'image' ? ['jpg', 'png', 'webp'] : ['pdf', 'docx', 'mp4']).map((value) => ({
                value,
                label: value,
              }))}
              onChange={(items: string[]) => change({ accept: items.map((v) => v.toLowerCase().replace(/^\./, '')) })}
            />
          </div>
          <div className="inline-actions">
            <span>上限（MB）</span>
            <InputNumber
              aria-label="上限（MB）"
              disabled={minFileMB === maxConfigFileMB}
              min={minFileMB}
              max={maxConfigFileMB}
              precision={0}
              value={f.maxSizeMB ?? maxConfigFileMB}
              onChange={(n) => change({ maxSizeMB: n ?? maxConfigFileMB })}
            />
            {locked && <small className="stacked-meta">已使用的字段只能调高上限，最高 {maxConfigFileMB} MB</small>}
            <Checkbox
              disabled={locked}
              checked={!!f.allowExternalUrl}
              onChange={(e) => change({ allowExternalUrl: e.target.checked })}
            >
              允许 HTTPS 地址
            </Checkbox>
          </div>
        </>
      ) : f.groups ? null : f.component === 'random' ? (
        <label className="config-field">
          默认抽取数量
          <InputNumber
            min={1}
            max={f.options?.length || 1}
            precision={0}
            value={typeof f.defaultValue === 'number' ? f.defaultValue : null}
            onChange={(v) => change({ defaultValue: v ?? undefined })}
          />
        </label>
      ) : (
        <>
          <label className="config-field">
            输入提示
            <Input value={f.placeholder} onChange={(e) => change({ placeholder: e.target.value })} />
          </label>
          {f.component !== 'json' && (
            <div className="config-field">
              默认值
              <FieldControl
                field={{ ...f, label: '默认值' }}
                value={f.defaultValue}
                onChange={(defaultValue) => {
                  if (!(defaultValue instanceof File)) change({ defaultValue });
                }}
              />
            </div>
          )}
        </>
      )}
      <label className="config-field">
        帮助说明
        <Input value={f.help} onChange={(e) => change({ help: e.target.value })} />
      </label>
    </div>
  );
}

function Preview({ fields }: { fields: TemplateField[] }) {
  const [data, setData] = useState(() => editValues(fields));
  return <DynamicFields fields={fields} values={data} onChange={setData} />;
}

export function TemplateWarning({ description }: { description?: string }) {
  return (
    <Alert
      type="warning"
      showIcon
      title={
        <span>
          新建或修改模板前，请确认模板用途、字段含义及对关联配置的影响。
          <strong>如不确定，请勿擅自操作，先与开发人员确认。</strong>
        </span>
      }
      description={description}
    />
  );
}

export function TemplateEditor({
  source,
  session,
  close,
  saved,
}: {
  source: Partial<ConfigTemplate>;
  session: SessionProps;
  close: () => void;
  saved: () => void;
}) {
  const [name, setName] = useState(source.name ?? '');
  const [code, setCode] = useState(source.code ?? '');
  const [d, set] = useState<Definition>(
    source.definition ?? { mode: 'object', sortable: false, publishable: false, fields: [emptyField()] }
  );
  const [active, select] = useState(0);
  const [error, report] = useState('');
  const [pending, busy] = useState(false);
  const [preview, show] = useState(false);
  const locked = !!source.uses;
  const lockedCount = locked ? source.definition!.fields.length : 0;
  function move(i: number, j: number) {
    if (i < lockedCount || j < lockedCount || !d.fields[i] || !d.fields[j] || i === j) return;
    const fields = [...d.fields];
    fields.splice(j, 0, ...fields.splice(i, 1));
    set({ ...d, fields });
    select(j);
  }
  function validate() {
    const message = definitionError(d);
    report(message ?? '');
    return !message;
  }
  async function submit() {
    if (!name.trim() || !isAppConfigKey(code))
      return report('请填写模板名称和有效标识，标识以英文字母开头，可含数字、下划线和短横线。');
    if (!validate()) return;
    busy(true);
    try {
      await mutate('app-config-templates/' + code, session, { name, definition: d, revision: source.revision ?? 0 });
      saved();
    } catch (e) {
      report(failure(e, session));
    } finally {
      busy(false);
    }
  }
  return (
    <Drawer
      open
      size={880}
      title={source.id ? '编辑模板' : '新建模板'}
      onClose={close}
      maskClosable={!pending}
      extra={
        <div className="inline-actions">
          <Button onClick={() => validate() && show(true)}>预览表单</Button>
          <Button type="primary" loading={pending} onClick={submit}>
            保存模板
          </Button>
        </div>
      }
    >
      <div className="grid gap-4">
        {error && <Alert type="error" title={error} />}
        <TemplateWarning
          description={
            !locked
              ? undefined
              : d.mode === 'scalar'
                ? '单值模板仅支持一个字段，可修改文案、默认值和列表展示。'
                : `该模板已用于 ${source.uses} 个配置。可追加${source.hasRecords ? '选填' : ''}字段，保存后所有关联配置都可使用。已有数据保持不变。`
          }
        />
        <div className="config-columns">
          <label className="config-field">
            模板名称
            <Input
              maxLength={120}
              value={name}
              placeholder="例如 轮播图模板"
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="config-field">
            模板标识
            <Input
              disabled={!!source.id}
              maxLength={64}
              value={code}
              placeholder="例如 banner"
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
        </div>
        <div className="inline-actions">
          <Radio.Group
            disabled={locked}
            optionType="button"
            value={d.mode}
            options={options(modes)}
            onChange={(e) => set({ ...d, mode: e.target.value, sortable: e.target.value === 'list' })}
          />
          {d.mode === 'list' && (
            <Checkbox
              disabled={locked}
              checked={d.sortable}
              onChange={(e) => set({ ...d, sortable: e.target.checked })}
            >
              拖拽排序
            </Checkbox>
          )}
          <Checkbox
            disabled={locked}
            checked={d.publishable}
            onChange={(e) => set({ ...d, publishable: e.target.checked })}
          >
            支持上下架
          </Checkbox>
        </div>
        <div className="config-designer">
          <div className="flex flex-col gap-2">
            {d.mode !== 'scalar' && (
              <Button
                type="dashed"
                disabled={pending || d.fields.length >= 40}
                onClick={() => {
                  select(d.fields.length);
                  set({ ...d, fields: [...d.fields, emptyField()] });
                }}
              >
                {d.fields.length >= 40 ? '已达到 40 个字段上限' : '＋ 添加字段'}
              </Button>
            )}
            {d.fields.map((f, i) => (
              <div
                className={'config-selector ' + (active === i ? 'selected' : '')}
                key={i}
                draggable={i >= lockedCount}
                onDragStart={(e) => e.dataTransfer.setData('text/plain', String(i))}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const j = Number(e.dataTransfer.getData('text/plain'));
                  move(j, i);
                }}
              >
                <button type="button" onClick={() => select(i)}>
                  <strong>{f.label || '新字段'}</strong>
                  <small>
                    {f.groups ? '分组随机' : widgets[f.component]} · {f.key || '设置标识'}
                  </small>
                </button>
                {i >= lockedCount && (
                  <div className="inline-actions">
                    <Button
                      size="small"
                      type="text"
                      aria-label="上移字段"
                      disabled={i === lockedCount}
                      onClick={() => move(i, i - 1)}
                    >
                      ↑
                    </Button>
                    <Button
                      size="small"
                      type="text"
                      aria-label="下移字段"
                      disabled={i === d.fields.length - 1}
                      onClick={() => move(i, i + 1)}
                    >
                      ↓
                    </Button>
                    <Popconfirm
                      title="移除此字段？"
                      onConfirm={() => {
                        set({ ...d, fields: d.fields.filter((_, j) => j !== i) });
                        select(Math.min(i, d.fields.length - 2));
                      }}
                    >
                      <Button size="small" type="text" danger disabled={d.fields.length === 1}>
                        移除
                      </Button>
                    </Popconfirm>
                  </div>
                )}
              </div>
            ))}
          </div>
          <FieldSettings
            key={active}
            locked={active < lockedCount}
            wasGrouped={!!source.definition?.fields[active]?.groups}
            minFileMB={active < lockedCount ? (source.definition!.fields[active]!.maxSizeMB ?? maxConfigFileMB) : 1}
            optionalOnly={active >= lockedCount && !!source.hasRecords}
            field={d.fields[active]!}
            change={(patch) => set({ ...d, fields: d.fields.map((f, i) => (i === active ? { ...f, ...patch } : f)) })}
          />
        </div>
      </div>
      <Modal open={preview} destroyOnHidden title="表单预览" footer={null} onCancel={() => show(false)}>
        <Preview fields={d.fields} />
      </Modal>
    </Drawer>
  );
}
