import { Button, Select } from 'antd';
import { platformNames, type Platform } from '../../../src/modules/collection-config/plan';
import { defaultProviders, providerLabels, providerOptions, validProviders,
  type CollectionProviders, type CollectionVendor } from '../../../src/modules/data-providers/collection';

export interface CollectionSelection { platform:Platform; providers:CollectionProviders }

export function ProviderSelection({current, available, update}: {
  current: CollectionSelection; available:string[]; update: (providers: CollectionProviders) => void;
}) {
  const choices = (ids:CollectionVendor[]) => ids.map(value => ({
    value, label:providerLabels[value]+(available.includes(value)?'':'（无凭据）'), disabled:!available.includes(value),
  }));
  const {platform, providers} = current;
  const options = providerOptions(platform);
  const defaults = defaultProviders(platform);
  const isDefault = (Object.keys(defaults) as (keyof CollectionProviders)[]).every(key => providers[key] === defaults[key]);
  const canSkipMedia = validProviders(platform, {...providers, media:null});
  const standalone = options.detail.filter(detail => validProviders(platform, {...providers, detail, fallback:null, media:null}));
  function change(patch: Partial<CollectionProviders>) {
    const next = {...providers, ...patch};
    if (next.detail === next.fallback) next.fallback = providers.detail;
    // A detail provider that only returns a manifest requires an independent stream request.
    if (!validProviders(platform, {...next})) {
      next.media = options.media.find(media => validProviders(platform, {...next, media})) ?? null;
    }
    update(next);
  }
  return <section className="collection-providers" aria-label={platformNames[platform]+'采集供应商'}>
    <div className="collection-topics-heading">
      <span>搜索结果已有可用视频时跳过详情。{options.media.length ? '备用详情和独立取流' : '备用详情'}可能产生额外费用。</span>
      <Button size="small" type="link" disabled={isDefault} onClick={() => update(defaults)}>恢复默认供应商</Button>
    </div>
    <div className="collection-provider-fields">
      <div>关键词搜索
        <Select aria-label="关键词搜索" disabled={options.search.length < 2}
          value={providers.search} options={choices(options.search)} onChange={search => change({search})} />
      </div>
      <div>作品详情
        <Select aria-label="作品详情" disabled={options.detail.length < 2}
          value={providers.detail} options={choices(options.detail)} onChange={detail => change({detail})} />
      </div>
      <div>备用详情
        <Select<CollectionVendor | ''> aria-label="备用详情" disabled={options.detail.length < 2}
          value={providers.fallback ?? ''} onChange={fallback => change({fallback:fallback || null})}
          options={[{value:'', label:'不启用'}, ...choices(options.detail.filter(id => id !== providers.detail))]} />
      </div>
      {options.media.length > 0 && <div>独立取流
        <Select<CollectionVendor | ''> aria-label="独立取流" disabled={(!canSkipMedia && options.media.length === 1)}
          value={providers.media ?? ''} onChange={media => change({media:media || null})}
          options={[{value:'', label:'不启用', disabled:!canSkipMedia}, ...choices(options.media)]} />
      </div>}
    </div>
    {options.media.length > 0 && <p className={providers.media ? 'collection-muted' : 'collection-provider-warning'}>
      {!providers.media ? '已关闭独立取流。多分 P 视频缺少任一分段音轨时，整篇作品无法完整入库。'
        : canSkipMedia ? '优先使用详情中的音轨，缺少分段音轨或下载失败时再独立取流。'
          : standalone.length ? '详情缺少音轨或下载失败时按分 P 取流。若要关闭，请将作品详情设为 '+standalone.map(id => providerLabels[id]).join(' 或 ')+'，并停用备用详情。'
            : '当前详情组合需要独立取流。'}
    </p>}
  </section>;
}
