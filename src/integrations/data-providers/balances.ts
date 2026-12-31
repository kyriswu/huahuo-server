import { readJsonResponse, readTextResponse, ServiceHttpClient } from '../http-client.js';
import type { ProviderId } from './catalog.js';

type Row = Record<string, unknown>;
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const maxBytes = 64 * 1024;
const threshold = 5n;
const usdToCny = 7n; // Same budget rate as the collection call ledger.

export interface Balance {
  low: boolean;
  display: string;
}

// Compare decimal amounts before presentation. A missing/malformed amount is never zero.
function balance(amount: unknown, currency: unknown): Balance {
  const raw = typeof amount === 'number' && Number.isFinite(amount)
    ? (Math.abs(amount) < 1e-6 ? amount.toFixed(12) : String(amount))
    : typeof amount === 'string' ? amount.trim() : '';
  const match = /^(-?)(\d{1,16})(?:\.(\d{1,12}))?$/.exec(raw);
  if (!match || (currency !== 'CNY' && currency !== 'USD')) throw new Error('INVALID_PROVIDER_BALANCE');
  const decimals = match[3] ?? '';
  const units = BigInt(match[1]! + match[2]! + decimals);
  const scale = 10n ** BigInt(decimals.length);
  const cny = units * (currency === 'USD' ? usdToCny : 1n);
  const format = (value: bigint) => {
    const positive = value < 0n ? -value : value;
    const fraction = (positive % scale).toString().padStart(decimals.length,'0').replace(/0+$/, '');
    return (value < 0n ? '-' : '') + String(positive / scale) + (fraction ? '.' + fraction : '');
  };
  const yuan = '¥' + format(cny);
  return { low: cny < threshold * scale, display: currency === 'USD' ? '$' + format(units) + '（约 ' + yuan + '）' : yuan };
}

function rpcReply(text: string, stream: boolean, id: number): Row {
  const frames = stream ? text.split(/\r?\n\r?\n/).map(frame => frame.split(/\r?\n/)
    .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')) : [text];
  for (const data of frames) {
    if (!data) continue;
    const body = row(JSON.parse(data));
    if (body.id !== id) continue;
    if (body.error || !body.result) break;
    return row(body.result);
  }
  throw new Error('INVALID_BALANCE_RPC');
}

// Only the account tool is called. A new MCP session is scoped to this one poll.
async function justOneBalance(http: ServiceHttpClient, token: string, signal: AbortSignal) {
  const headers = new Headers({Authorization:'Bearer '+token, Accept:'application/json, text/event-stream',
    'Content-Type':'application/json'});
  const rpc = (method: string, params: Row, id?: number) => http.request('https://mcp.justoneapi.com/mcp',{
    method:'POST',headers,signal,body:JSON.stringify({jsonrpc:'2.0',id,method,params}),
  },{timeoutMs:5000},async response=>{
    if (!response.ok) throw new Error('BALANCE_RPC_FAILED');
    const session = response.headers.get('mcp-session-id');
    if (session) headers.set('mcp-session-id',session);
    if (id === undefined) return {};
    const stream = response.headers.get('content-type')?.includes('text/event-stream') ?? false;
    return rpcReply(await readTextResponse(response,maxBytes),stream,id);
  });
  const info=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},
    clientInfo:{name:'huahuo-server',version:'1.0.0'}},1);
  if (typeof info.protocolVersion === 'string') headers.set('MCP-Protocol-Version',info.protocolVersion);
  await rpc('notifications/initialized',{});
  const result=await rpc('tools/call',{name:'get_account_balance',arguments:{}},2);
  if (result.isError) throw new Error('BALANCE_TOOL_FAILED');
  const text=Array.isArray(result.content) ? row(result.content[0]).text : undefined;
  const payload=row(result.structuredContent ?? (typeof text==='string' ? JSON.parse(text) : null));
  if (payload.code !== undefined && payload.code !== 0 && payload.code !== 200) throw new Error('BALANCE_TOOL_FAILED');
  const data=row(payload.data ?? payload);
  return balance(data.balance,data.currency);
}

export async function readProviderBalance(provider: ProviderId, token: string, fetchImpl: typeof fetch): Promise<Balance> {
  const http=new ServiceHttpClient({publicEndpoint:true,dependency:provider,fetchImpl});
  const signal=AbortSignal.timeout(8000);
  if (provider==='justone') return justOneBalance(http,token,signal);
  const url=provider==='tikhub' ? 'https://api.tikhub.io/api/v1/tikhub/user/get_user_info' : 'https://api.dataxapi.com/v1/account';
  return http.request(url,{signal,headers:{Authorization:'Bearer '+token}},{timeoutMs:5000},async response=>{
    if (!response.ok) throw new Error('BALANCE_HTTP_FAILED');
    const body=row(await readJsonResponse(response,maxBytes));
    if (provider==='tikhub' && body.code===200) {
      // Free credits cannot pay for every endpoint.
      return balance(row(body.user_data).balance,'USD');
    }
    if (provider==='dataxapi' && body.code==='ok') {
      const data=row(body.data);
      if (data.currency==='USD') return balance(data.balance,data.currency);
    }
    throw new Error('INVALID_BALANCE_RESPONSE');
  });
}
