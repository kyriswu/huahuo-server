import { Type, type Static } from '@sinclair/typebox';
import { Strict } from '../modules/identity/schemas.js';

const day=Type.String({format:'date',pattern:'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$'});
const text=Type.String();
const nullableText=Type.Union([text,Type.Null()]);
const number=Type.Integer();
const optionalNumber=Type.Union([number,Type.Null()]);
const optionalEnum=(values:string[])=>Type.Optional(Type.String({enum:values}));
const providerPath=Type.String({maxLength:180,pattern:'^/(api|v1)/[a-z0-9_/-]+$'});
export const ProviderCallQuery=Type.Object({
  from:day,to:day,
  module:optionalEnum(['collection']),
  platform:optionalEnum(['douyin','bilibili','xiaohongshu']),
  provider:optionalEnum(['tikhub','justone','dataxapi']),
  capability:optionalEnum(['search','detail','media']),
  outcome:optionalEnum(['pending','success','failed','restricted','cancelled']),
  charge:optionalEnum(['estimated','free','unknown','unpriced']),
  reason:optionalEnum(['regular','retry','refresh','fallback']),
  path:Type.Optional(providerPath),
  topic:Type.Optional(Type.String({maxLength:80})),
  before:Type.Optional(Type.String({pattern:'^[1-9][0-9]{0,18}$'})),
  limit:Type.Optional(Type.Integer({minimum:1,maximum:500})),
  view:optionalEnum(['summary','details']),
},Strict);
export type ProviderCallQuery=Static<typeof ProviderCallQuery>;

const endpoint={provider:text,platform:text,method:text,path:text,label:text,capability:text,currency:text};
export const ProviderCallRates=Type.Array(Type.Object({...endpoint,unitPrice:nullableText,revision:number,
  priceBasis:nullableText,comparisonOnly:Type.Boolean()}));
export type ProviderCallRates=Static<typeof ProviderCallRates>;
export const RateChange=Type.Object({
  path:providerPath,
  unitPrice:Type.String({pattern:'^(0|[1-9][0-9]{0,5})([.][0-9]{1,6})?$'}),
  revision:Type.Integer({minimum:0,maximum:2147483646}),
},Strict);
export type RateChange=Static<typeof RateChange>;

const totals={calls:number,billable:number,unknown:number,unpriced:number,estimatedCny:nullableText};
const group=Type.Object({...endpoint,...totals,priceBasis:nullableText,multiplePrices:Type.Boolean(),unitPrice:nullableText,estimated:nullableText});
const detail=Type.Object({...endpoint,id:text,startedAt:text,module:text,topicName:nullableText,articleId:nullableText,
  page:optionalNumber,reason:text,outcome:text,httpStatus:optionalNumber,vendorCode:optionalNumber,
  elapsedMs:optionalNumber,charge:text,priceBasis:nullableText,unitPrice:nullableText,estimated:nullableText,cnyRate:text,estimatedCny:nullableText});
export const ProviderCallReport=Type.Object({
  totals:Type.Optional(Type.Object(totals)),groups:Type.Optional(Type.Array(group)),
  items:Type.Array(detail),next:nullableText,
});
export type ProviderCallReport=Static<typeof ProviderCallReport>;
