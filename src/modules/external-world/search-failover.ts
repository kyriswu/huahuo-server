import { Type, type Static } from '@sinclair/typebox';

// The cursor, page and offset belong to one supplier. The work IDs, counters
// and original configuration revision belong to the entire scheduled scan.
const vendorId = Type.String({pattern:'^[A-Za-z0-9_-]{1,64}$'});
export const searchProgress = Type.Object({
  vendor:vendorId,
  pages_before:Type.Integer({minimum:0,maximum:200}),
  items_before:Type.Integer({minimum:0,maximum:20_000}),
  failed:Type.Array(vendorId,{maxItems:3,uniqueItems:true}),
  deferred:Type.Array(Type.Object({
    vendor:vendorId,until:Type.Integer({minimum:1,maximum:8_640_000_000_000_000}),
  },{additionalProperties:false}),{maxItems:3}),
},{additionalProperties:false});
type Progress = Static<typeof searchProgress>;

export function selectSearchVendor(vendors:string[], progress:Progress|undefined, now:number,
  cooling:ReadonlyMap<string,number>) {
  const available = vendors.filter(id=>!progress?.failed.includes(id));
  const preferred = progress?.vendor;
  if (preferred && available.includes(preferred)) {
    available.splice(available.indexOf(preferred),1);
    available.unshift(preferred);
  }
  // Give an untried vendor its turn even when a short probe lock expires
  // before the next scheduler tick. Revisit deferred vendors by due time.
  const waits = new Map(progress?.deferred.map(d=>[d.vendor,d.until]));
  const ordered = available.map(vendor=>({
    vendor, until:Math.max(waits.get(vendor)??0,cooling.get(vendor)??0),
  })).sort((a,b)=>a.until-b.until);
  const first=ordered[0];
  if (!first) return {retryAt:now+60_000};
  return first.until>now ? {retryAt:first.until} : {vendor:first.vendor};
}

type Position = {
  pages_done:number;
  items_seen:number;
  cursor?:string;
  next_page:number;
  stagnant_pages:number;
  search?:Progress;
};

export function useSearchVendor<T extends Position>(scan:T,vendor:string):Omit<T,keyof Position> & Position & {search:Progress} {
  const previous = scan.search;
  const changed = previous?.vendor!==vendor;
  const search:Progress = {
    vendor, pages_before:changed?scan.pages_done:previous.pages_before,
    items_before:changed?scan.items_seen:previous.items_before,
    failed:previous?.failed ?? [],
    deferred:previous?.deferred.filter(d=>d.vendor!==vendor) ?? [],
  };
  return {...scan,search,...(changed && {cursor:undefined,next_page:1,stagnant_pages:0})};
}

// All candidates may have been skipped without an upstream call. Restore the
// original position so its cursor survives a failed attempt to find a substitute.
export function deferSearchVendor<T extends Position & {requests:number}>(
  prior:T, vendor:string, now:number, waitMs:number,
) {
  const base = prior.search ?? useSearchVendor(prior,vendor).search;
  const until=now+Math.min(86_400_000,Math.max(1_000,Math.ceil(waitMs)));
  const deferred=[...base.deferred.filter(d=>d.vendor!==vendor),{vendor,until}];
  return {...prior,requests:prior.requests-1,search:{...base,deferred}};
}
