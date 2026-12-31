import { dataXPaths, justOnePaths, justOneSearch, tikHubCollection as tik, tikHubPaths } from '../../integrations/data-providers/catalog.js';
import type { ProviderCallRates } from '../../contracts/provider-calls.js';

// Fixed per-request amounts, excluding discounts and trials. See the verification
// notes in docs/acceptance/data-providers.md. Unknown endpoints have no fallback.
const published=new Map<string,string>([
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

// Public prices for comparison only. This list cannot enable a new transport,
// select a vendor or create receipts for the separate asset-import module.
const dataXQuotes=[
  ['douyin','search','关键词搜索','/v1/douyin/videos/search','0.020'],
  ['douyin','detail','作品详情',dataXPaths.douyin,'0.002'],
  ['xiaohongshu','search','关键词搜索','/v1/xiaohongshu/notes/search','0.020'],
  ['xiaohongshu','detail','笔记详情',dataXPaths.xiaohongshu,'0.020'],
  ['xiaohongshu','detail','视频笔记详情',dataXPaths.noteVideo,'0.020'],
  ['bilibili','search','关键词搜索','/v1/bilibili/videos/search','0.002'],
  ['bilibili','detail','作品详情','/v1/bilibili/videos/get','0.002'],
  ['bilibili','media','视频和音频下载地址',dataXPaths.bilibili,'0.002'],
] as const;
export const comparisonRates:ProviderCallRates=dataXQuotes.map(([platform,capability,label,path,unitPrice])=>({
  platform,capability,label,path,unitPrice,provider:'dataxapi',method:'GET',currency:'USD',revision:0,
  priceBasis:'published',comparisonOnly:true,
}));
