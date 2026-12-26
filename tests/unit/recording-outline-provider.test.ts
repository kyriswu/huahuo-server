import { describe, expect, it, vi } from 'vitest';
import { AiTemplateAgentClient } from '../../src/modules/ai-templates/agent-client.js';
import { AgentOutlineProvider } from '../../src/modules/funasr/outline-provider.js';

describe('background outline Agent transport', () => {
  const input = {prompt:'总结',text:'原文'};
  const scope = {userId:'user',sessionId:'session',traceId:'trace',authMethod:'cookie' as const};
  const run = (fetchImpl: typeof fetch) => new AgentOutlineProvider(new AiTemplateAgentClient('http://agent.internal',fetchImpl))
    .generate('run-7',input,new AbortController().signal,scope);

  it('uses the shared internal endpoint with the verified task identity', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({text:'提要'}));
    await expect(run(request)).resolves.toBe('提要');
    const [url,options] = request.mock.calls[0]!;
    expect(String(url)).toBe('http://agent.internal/internal/v1/ai-template-runs');
    expect(options).toMatchObject({method:'POST',redirect:'error'});
    const headers = new Headers(options!.headers);
    expect(Object.fromEntries(headers)).toMatchObject({'x-huahuo-user-id':'user','x-huahuo-session-id':'session',
      'x-huahuo-auth-method':'cookie','x-idempotency-key':'run-7'});
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    expect(JSON.parse(String(options!.body))).toEqual({...input,stream:false});
  });

  it.each([[403,'RECORDING_OUTLINE_PROVIDER_REJECTED'],[502,'RECORDING_OUTLINE_OUTCOME_UNKNOWN'],
    [200,'RECORDING_OUTLINE_OUTCOME_UNKNOWN']] as const)('classifies status %i and unusable responses',async(status,code)=>{
    await expect(run(vi.fn().mockResolvedValue(Response.json({}, {status})))).rejects.toMatchObject({code});
  });
});
