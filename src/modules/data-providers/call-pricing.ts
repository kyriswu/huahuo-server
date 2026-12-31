import { dataXPrices, justOnePaths, justOneSearch, tikHubCollection as tik, tikHubPaths } from '../../integrations/data-providers/catalog.js';
import type { ProviderCallRates } from '../../contracts/provider-calls.js';
import type { CollectionVendor } from './collection.js';

export const collectionCurrencies:Record<CollectionVendor,'USD'|'CNY'>={
  justone:'CNY',tikhub:'USD',dataxapi:'USD',
};

// Fixed per-request amounts, excluding discounts and trials. See the verification
// notes in docs/acceptance/data-providers.md. Unknown endpoints have no fallback.
const published=new Map<string,string>([
  ...dataXPrices,
  [tik.douyinSearch,'0.010'],[tik.douyinDetail,'0.001'],
  [tik.noteSearch,'0.010'],[tik.noteDetail,'0.010'],[tik.noteVideoDetail,'0.010'],
  [tik.biliSearch,'0.001'],[tik.biliDetail,'0.001'],[tik.biliSinglePlay,'0.001'],[tikHubPaths.bilibiliPlay,'0.001'],
]);
const observed=new Map<string,string>([
  [justOneSearch.douyin,'0.10'],['/api/'+justOnePaths.douyin,'0.10'],
  [justOneSearch.xiaohongshu,'0.15'],['/api/'+justOnePaths.xiaohongshu,'0.15'],['/api/'+justOnePaths.noteVideo,'0.15'],
  ['/api/'+justOnePaths.bilibili,'0.10'],
]);

export function collectionPrice(path:string) {
  const usd=published.get(path);
  if (usd) return {unitPrice:usd,priceBasis:'published'} as const;
  const cny=observed.get(path);
  if (cny) return {unitPrice:cny,priceBasis:'observed'} as const;
  // Earlier account price in h5-ui/src/costs/pricing.js (jbSearch).
  // The recent successful requests were all zero-debit, not proof of a free rate.
  if (path===justOneSearch.bilibili) return {unitPrice:'0.10',priceBasis:'reference'} as const;
  return {unitPrice:null,priceBasis:null};
}

// Bilibili detail does not supply a complete directory and is not a collection endpoint.
export const comparisonRates:ProviderCallRates=[{
  platform:'bilibili',capability:'detail',label:'作品详情',path:'/v1/bilibili/videos/get',unitPrice:'0.002',
  provider:'dataxapi',method:'GET',currency:'USD',revision:0,
  priceBasis:'published',comparisonOnly:true,
}];
