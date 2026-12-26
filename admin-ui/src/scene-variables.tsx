import { Button, Input, Popconfirm } from 'antd';
import { useId } from 'react';

import type { TemplateConstant } from '../../src/modules/ai-templates/prompt-variables.js';

export function SceneVariables({ constants, systemVariables, disabled, dirty, saving, onSave, onChange }: {
  constants: TemplateConstant[];
  systemVariables: readonly string[];
  disabled: boolean;
  dirty: boolean;
  saving: boolean;
  onSave: () => void;
  onChange: (constants: TemplateConstant[]) => void;
}) {
  const id = useId();
  const update = (index: number, item: TemplateConstant) => onChange(constants.map((current, i) => i === index ? item : current));
  return <section className="template-scene-variables" aria-labelledby={`${id}-title`}>
    <div className="template-constants-heading">
      <h3 id={`${id}-title`}>模板变量</h3>
      <div className="flex flex-wrap gap-2">
        <Button size="small" disabled={disabled || constants.length >= 50}
          onClick={() => onChange([...constants, { name: '', value: '' }])}>添加常量</Button>
        <Button size="small" type="primary" disabled={disabled || !dirty} loading={saving} onClick={onSave}>保存变量</Button>
      </div>
    </div>
    <p className="template-scene-help">本场景下的模板可通过 <code>{'{{常量名}}'}</code> 引用公共内容。保存后对后续调用生效。</p>
    {constants.length === 0 && <p className="template-scene-help">尚未添加常量。可将多个模板共用的编辑规则放在这里。</p>}
    {constants.map((item, index) => <div className="template-constant" key={index} role="group" aria-label={`常量 ${index + 1}`}>
      <div className="template-constant-name">
        <label htmlFor={`${id}-name-${index}`}>常量名</label>
        <Input id={`${id}-name-${index}`} maxLength={64} value={item.name} disabled={disabled}
          placeholder="例如：润色输出规则" onChange={event => update(index, { ...item, name: event.target.value })} />
        <Popconfirm title="删除此常量？请同步修改引用它的模板。" okText="删除" cancelText="取消"
          onConfirm={() => onChange(constants.filter((_, i) => i !== index))}>
          <Button size="small" danger disabled={disabled} aria-label={`删除常量 ${item.name || index + 1}`}>删除</Button>
        </Popconfirm>
      </div>
      <label htmlFor={`${id}-value-${index}`}>常量内容</label>
      <Input.TextArea id={`${id}-value-${index}`} rows={5} maxLength={10_000} showCount value={item.value} disabled={disabled}
        placeholder="填写多个模板共用的内容，可引用系统变量或其他常量。"
        onChange={event => update(index, { ...item, value: event.target.value })} />
      <p className="template-scene-help">引用方式：<code>{'{{' + (item.name || '常量名') + '}}'}</code></p>
    </div>)}
    <p className="template-scene-help">常量名不可重复、包含空格或花括号，也不能与系统变量重名。</p>
    <div className="template-system-variables">
      <h4>系统变量</h4>
      <dl>{systemVariables.map(name => <div key={name}>
        <dt><code>{'{{' + name + '}}'}</code></dt>
        <dd>{name === 'currentTime' ? '调用时的服务端时间（UTC，ISO 8601 格式），自动获取，无需配置。'
          : name === 'templateTitle' ? '当前模板的展示标题。' : '当前资产的标题。'}</dd>
      </div>)}</dl>
    </div>
  </section>;
}
