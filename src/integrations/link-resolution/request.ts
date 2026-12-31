import { LinkError } from '../../lib/link-extraction/index.js';
import type { RecordCall } from '../data-providers/catalog.js';
import { type ProviderClient, ProviderRequestError } from '../data-providers/request.js';

type ClientArgs=Parameters<ProviderClient['request']>;
type Reply=Awaited<ReturnType<ProviderClient['request']>>;

// Import metrics retain their existing semantics, separate from technical health.
export function linkRequest(client:ProviderClient,record?:RecordCall) {
  return async <T>(path:string,params:ClientArgs[1],options:ClientArgs[2],parse:(reply:Reply)=>T):Promise<T>=>{
    const started=performance.now();
    try {
      const result=parse(await client.request(path,params,options));
      record?.(path,'success',performance.now()-started);
      return result;
    } catch(error) {
      options.signal.throwIfAborted();
      if (!(error instanceof ProviderRequestError)) {
        record?.(path,error instanceof LinkError && error.code!=='LINK_PROVIDER_UNAVAILABLE' ? 'restricted':'failed',performance.now()-started);
      }
      if (error instanceof LinkError) throw error;
      throw new LinkError(error instanceof Error && error.name==='TimeoutError'?'LINK_EXTRACTION_TIMEOUT':'LINK_PROVIDER_UNAVAILABLE');
    }
  };
}
