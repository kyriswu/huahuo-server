import { readJsonResponse, ServiceHttpClient } from '../http-client.js';
import { registeredEndpoints, type ProviderId } from './catalog.js';
import { officialLevels, type Official, type OfficialLevel, type ProviderHealth } from './health.js';

type Row=Record<string,unknown>;
const object=(raw:unknown):Row=>raw && typeof raw==='object' && !Array.isArray(raw)?raw as Row:{};
type Read=(url:URL)=>Promise<Row>;
type Check=(endpoints:Map<string,string>,read:Read,health:ProviderHealth)=>Promise<void>;

function timestamp(raw:unknown) {
  if (raw==null) return Date.now();
  const value=typeof raw==='string' && /^\d+$/u.test(raw) ? Number(raw) : raw;
  const at=typeof value==='number' ? (value<1e12?value*1000:value) : Date.parse(String(value));
  return Number.isFinite(at) && at<=Date.now()+60_000 ? at : 0;
}

// Read public monitoring data only. No customer URL, credential or billable API.
const checkers:Partial<Record<ProviderId,Check>>={
  async justone(endpoints,read,health) {
    await Promise.all([...endpoints].map(async ([id,path])=>{
      const url=new URL('https://api.justoneapi.com/status/api-health/detail');
      url.searchParams.set('api',path);
      const body=await read(url);
      const data=object(body.data);
      const level=String(data.level).toUpperCase() as OfficialLevel;
      const valid=body.code===0 && data.api===path;
      await health.publish(id,{
        level:!valid?'ERROR':officialLevels.includes(level)?level:'UNKNOWN',
        at:valid?timestamp(data.lastCheckedAt):Date.now(),
      });
    }));
  },
  async dataxapi(endpoints,read,health) {
    const body=await read(new URL('https://api.dataxapi.com/v1/catalog/status'));
    const live=object(object(body.data).live);
    const statuses=object(live.status);
    const at=timestamp(live.as_of);
    await Promise.all([...endpoints].map(([id,path])=>{
      const value=statuses[path.replace(/^\/v1\//u,'').replaceAll('/','.')];
      const level=body.code!=='ok'?'ERROR':value==='available'?'HEALTHY':
        value==='paused'?'PAUSED':value==='degraded'?'DEGRADED':'UNKNOWN';
      return health.publish(id,{level,at});
    }));
  },
};

export async function checkOfficial(health:ProviderHealth,fetchImpl:typeof fetch):Promise<Official> {
  const http=new ServiceHttpClient({publicEndpoint:true,fetchImpl});
  const read:Read=url=>http.request(url,{}, {timeoutMs:5000},async response=>
    response.ok?object(await readJsonResponse(response,512*1024)):{}).catch(()=>({}));
  const queries=Object.entries(checkers).map(([provider,check])=>{
    const paths=new Map<string,string>();
    for (const [id,op] of registeredEndpoints) if (op.provider===provider) paths.set(id,op.path);
    return paths.size?check(paths,read,health):undefined;
  });
  // This node-level check never sets individual API states.
  const [platform]=await Promise.all([read(new URL('https://api.tikhub.io/api/v1/health/deep')),...queries]);
  return {level:platform.status==='ok'?'HEALTHY':platform.status==='degraded'?'DEGRADED':'ERROR',at:Date.now()};
}
