import { Button, Select, Switch } from 'antd';
import { platformNames, type Platform } from '../../../src/modules/collection-config/plan';
import { collectionCandidates, defaultProviders, providerLabels, providerOptions, sameProviders, validProviders,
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
  const isDefault = sameProviders(defaults,providers);
  const candidates = collectionCandidates(platform,providers,available);
  const order = (ids:CollectionVendor[]) => ids.map(id=>providerLabels[id]).join(' → ') || '暂无可用供应商';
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
      <strong>自动切换供应商</strong>
      <Switch aria-label="自动切换供应商" checked={providers.autoSwitch===true}
        onChange={autoSwitch=>change({autoSwitch})}/>
      <Button size="small" type="link" disabled={isDefault} onClick={() => update(defaults)}>恢复默认供应商</Button>
    </div>
    <div className="collection-muted mb-3">
      仅影响{platformNames[platform]}采集。开启后，遇到可重试的故障，会依次尝试其他有凭据的供应商，可能增加调用费用。
      关闭后只使用下方指定的供应商，已指定的备用详情仍然生效。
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
          options={[{value:'', label:providers.autoSwitch?'不指定优先备用':'不启用'}, ...choices(options.detail.filter(id => id !== providers.detail))]} />
      </div>
      {options.media.length > 0 && <div>独立取流
        <Select<CollectionVendor | ''> aria-label="独立取流" disabled={(!canSkipMedia && options.media.length === 1)}
          value={providers.media ?? ''} onChange={media => change({media:media || null})}
          options={[{value:'', label:'不启用', disabled:!canSkipMedia}, ...choices(options.media)]} />
      </div>}
    </div>
    {providers.autoSwitch && <div className="collection-muted mt-3" aria-live="polite">
      <div>搜索顺序 · {order(candidates.search)}</div>
      <div>详情顺序 · {order(candidates.detail)}</div>
      {providers.media && <div>独立取流 · {order(candidates.media)}{candidates.media.includes('dataxapi') && '（DataXAPI 仅限已确认的单 P）'}</div>}
      <div>遇到暂时不可用的接口时，系统会调整尝试顺序。</div>
    </div>}
    <p className="collection-muted">搜索结果已有可用视频时跳过详情。{options.media.length ? '备用详情和独立取流' : '备用详情'}可能产生额外费用。</p>
    {options.media.length > 0 && <p className={providers.media ? 'collection-muted' : 'collection-provider-warning'}>
      {!providers.media ? '独立取流已关闭，不会自动切换到需要独立取流的详情供应商。缺少任一分 P 的音轨时，整篇作品无法完整入库。'
        : canSkipMedia ? '优先使用详情中的音轨，缺少分段音轨或下载失败时再独立取流。'
          : standalone.length ? '详情缺少音轨或下载失败时按分 P 取流。若要关闭，请将作品详情设为 '+standalone.map(id => providerLabels[id]).join(' 或 ')+'，并清除指定的备用详情。'
            : '当前详情组合需要独立取流。'}
    </p>}
  </section>;
}
