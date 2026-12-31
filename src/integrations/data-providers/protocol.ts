import type { ProviderId } from './catalog.js';
import type { TechnicalOutcome } from './health.js';
import { ServiceHttpError } from '../http-client.js';

interface Protocol {
  origin:string;
  authorize(url:URL,headers:Headers,token:string):void;
  classify(status:number,code:unknown):TechnicalOutcome;
}

const bearer:Protocol['authorize']=(_url,headers,token)=>headers.set('Authorization','Bearer '+token);
const transient=(status:number)=>[500,502,503,504].includes(status);
const ok=(status:number)=>status>=200 && status<300;

// Only transport and the provider's own top-level envelope count. Nested platform
// flags, empty results and missing media are deliberately outside this contract.
export const protocols:Record<ProviderId,Protocol>={
  justone:{
    origin:'https://api.justoneapi.com',
    authorize(url,_headers,token) { url.searchParams.set('token',token); },
    classify(status,code) {
      if (status>=400 && status<500) return 'IGNORE';
      if (ok(status) && code===0) return 'SUCCESS';
      // JustOneAPI 300 means this endpoint/version is unavailable, not a missing work.
      if (ok(status) && code===300) return 'UNAVAILABLE';
      if (code===500 || code===503 || code===301) return 'FAILURE';
      if (code===100 || code===101 || code===202 || code===302 || code===303 ||
          code===400 || code===404 || code===600 || code===601 || code===602) return 'IGNORE';
      return transient(status)?'FAILURE':'IGNORE';
    },
  },
  tikhub:{
    origin:'https://api.tikhub.io', authorize:bearer,
    classify(status,code) {
      if (status>=400 && status<500) return 'IGNORE';
      if (ok(status) && code===200) return 'SUCCESS';
      return transient(status) || (ok(status) && typeof code==='number' && transient(code))?'FAILURE':'IGNORE';
    },
  },
  dataxapi:{
    origin:'https://api.dataxapi.com', authorize:bearer,
    classify(status,code) {
      if (status>=400 && status<500) return 'IGNORE';
      if (ok(status) && code==='ok') return 'SUCCESS';
      if (status===503 && code==='capability_paused') return 'UNAVAILABLE';
      if (typeof code==='string') {
        return ['internal_error','upstream_failed','upstream_busy','overloaded','timeout'].includes(code)?'FAILURE':'IGNORE';
      }
      return transient(status)?'FAILURE':'IGNORE';
    },
  },
};

export function transportOutcome(error:unknown):TechnicalOutcome {
  if (!(error instanceof Error)) return 'IGNORE';
  if (error instanceof ServiceHttpError) return error.code==='HTTP_RESPONSE_TOO_LARGE'?'IGNORE':'FAILURE';
  if (error.name==='TimeoutError') return 'FAILURE';
  const code=(value:unknown)=>value && typeof value==='object' && 'code' in value ? value.code : undefined;
  return ['ETIMEDOUT','ECONNRESET','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET'].includes(String(code(error.cause)??code(error)))?'FAILURE':'IGNORE';
}
