import {describe,expect,it,vi} from 'vitest';
import {AuthMessages,validateAuthMessageUrl} from '../../src/integrations/auth-messages.js';
const key='k'.repeat(43);
const endpoint=`https://auth.hzkeyouxiang.cn/hooks/v1/huahuo-server/${key}/elon/messages`;
describe('Auth notification transport',()=>{
 it('sends a scoped text notification with an idempotency key and accepts the Auth receipt',async()=>{
  const request=vi.fn<typeof fetch>().mockResolvedValue(Response.json({deliveryId:'wh_fixture'}));
  await new AuthMessages(endpoint,request).send({text:'fixture'},'request-123');
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0]).toBe(endpoint);
  expect(request.mock.calls[0]?.[1]).toMatchObject({method:'POST',redirect:'error',headers:{'content-type':'application/json','Idempotency-Key':'request-123'},body:'{"text":"fixture"}'});
 });
 it('sends a scoped card and keeps the OTP receipt contract separate',async()=>{
  const request=vi.fn<typeof fetch>(async()=>Response.json({deliveryId:'om_card'}));
  const transport=new AuthMessages(endpoint,request);
  const card={schema:'2.0',config:{update_multi:true,width_mode:'default',summary:{content:'Alert'}},
   body:{padding:'0px',vertical_spacing:'0px',elements:[{tag:'markdown',content:'Alert'}]}} as const;
  await transport.send({card},'provider-health:fixture');
  expect(JSON.parse(String(request.mock.calls[0]![1]?.body))).toEqual({card});
  expect(new Headers(request.mock.calls[0]![1]?.headers).get('Idempotency-Key')).toBe('provider-health:fixture');
  await expect(transport.send({text:'OTP'},'request-otp')).rejects.toMatchObject({outcome:'unknown'});
  for(const elements of [[],[{tag:'markdown',content:'界'.repeat(7000)}]]){
   await expect(transport.send({card:{...card,body:{...card.body,elements}}},'card')).rejects.toMatchObject({outcome:'rejected'});
  }
  expect(request).toHaveBeenCalledTimes(2);
 });
 it('accepts the known internal Auth service and loopback development endpoints',()=>{
  for(const host of ['http://huahuo-auth:8080','http://huahuo-auth.ns-applications.svc.cluster.local:8080','http://127.0.0.1:4180']){
   const url=host+`/hooks/v1/huahuo-server/${key}/elon/messages`;expect(validateAuthMessageUrl(url)).toBe(url);
  }
 });
 it('rejects direct bot URLs, other projects, other channels and ambiguous URLs',()=>{
  for(const url of ['https://open.feishu.cn/open-apis/bot/v2/hook/fixture',endpoint.replace('huahuo-server','github-actions'),endpoint.replace('/elon/','/other/'),endpoint+'?token=x',endpoint+'#x',endpoint.replace('https:','http:'),endpoint.replace('auth.hzkeyouxiang.cn','untrusted.invalid'),endpoint.replace('https://','https://user:password@')]){
   expect(()=>validateAuthMessageUrl(url)).toThrow('INVALID_AUTH_MESSAGE_URL');
  }
 });
 it('fails without sending when input cannot be represented by the notification API',async()=>{
  const request=vi.fn<typeof fetch>();const transport=new AuthMessages(endpoint,request);
  await expect(transport.send({text:' '},'request')).rejects.toMatchObject({outcome:'rejected'});
  await expect(transport.send({text:'x'.repeat(12001)},'request')).rejects.toMatchObject({outcome:'rejected'});
  await expect(transport.send({text:'界'.repeat(6000)},'request')).rejects.toMatchObject({outcome:'rejected'});
  await expect(transport.send({text:'fixture'},'bad key')).rejects.toMatchObject({outcome:'rejected'});
  expect(request).not.toHaveBeenCalled();
 });
 it('treats timeout and unconfirmed delivery as unknown and does not retry',async()=>{
  for(const reply of [()=>Promise.reject(new Error('private URL and key')),()=>Promise.resolve(Response.json({error:{code:'DELIVERY_UNCONFIRMED'}},{status:409})),()=>Promise.resolve(Response.json({})),()=>Promise.resolve(Response.json({},{status:503}))]){
   const request=vi.fn<typeof fetch>().mockImplementation(reply);
   await expect(new AuthMessages(endpoint,request).send({text:'fixture'},'request')).rejects.toMatchObject({outcome:'unknown',message:'AUTH_MESSAGE_OUTCOME_UNKNOWN'});
   expect(request).toHaveBeenCalledOnce();
  }
 });
 it('reports rejected credentials without leaking provider details',async()=>{
  const request=vi.fn<typeof fetch>().mockResolvedValue(Response.json({error:{message:'secret link'}},{status:401}));
  await expect(new AuthMessages(endpoint,request).send({text:'fixture'},'request')).rejects.toMatchObject({outcome:'rejected',message:'AUTH_MESSAGE_REJECTED'});
 });
});

describe('notification credential diagnostics',()=>{
 it('masks the scoped endpoint in application errors',async()=>{
  const {createErrorSerializer}=await import('../../src/lib/error-log.js');
  const {config}=await import('../helpers.js');
  const cfg=config();cfg.smsAuth={messageUrl:endpoint,environment:'test'};
  const serialized=JSON.stringify(createErrorSerializer(cfg,{HUAHUO_MESSAGE_URL:endpoint})(new Error('request '+endpoint)));
  expect(serialized).not.toContain(key);expect(serialized).toContain('[REDACTED]');
 });
});
