import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ServiceHttpClient } from '../../src/integrations/http-client.js';
import { ImageInterpretationAgent } from '../../src/modules/image-interpretations/agent.js';
import { ImageInterpretations } from '../../src/modules/image-interpretations/service.js';
import { DomainError } from '../../src/lib/domain-error.js';

const scope = { userId: randomUUID(), sessionId: randomUUID(), traceId: 'image-test' };
const resourceId = randomUUID();
const signal = () => new AbortController().signal;
const image = { resourceId, url: 'https://bucket.oss-cn-beijing.aliyuncs.com/image?signature=private',
  mimeType: 'image/png', sizeBytes: 1024 };
const prompt = '提取图中文字与信息';

function fixture() {
  const storage = { playback: vi.fn().mockResolvedValue(image) };
  const agent = { generate: vi.fn().mockResolvedValue('图片中有一张会议日程表。') };
  const readPrompt = vi.fn(() => prompt);
  return { service: new ImageInterpretations(storage, readPrompt, agent), storage, agent, readPrompt };
}

describe('single owned image interpretation', () => {
  it('uses the configured prompt and returns text without exposing the signed URL', async () => {
    const f = fixture();
    await expect(f.service.interpret(scope, resourceId, signal())).resolves.toEqual({
      resourceId, text: '图片中有一张会议日程表。',
    });
    expect(f.storage.playback).toHaveBeenCalledWith(scope, resourceId);
    expect(f.agent.generate).toHaveBeenCalledWith({ prompt, imageUrl: image.url,
      mimeType: 'image/png' }, scope, expect.any(AbortSignal));
  });

  it('never submits an inaccessible resource to the model', async () => {
    const f = fixture();
    f.storage.playback.mockRejectedValue(new DomainError(404, 'RESOURCE_NOT_FOUND'));
    await expect(f.service.interpret(scope, resourceId)).rejects.toMatchObject({ statusCode: 404 });
    expect(f.agent.generate).not.toHaveBeenCalled();
  });

  it.each([{ mimeType: 'application/pdf' }, { mimeType: 'image/svg+xml' }, { sizeBytes: 20 * 1024 * 1024 + 1 },
    { url:'https://bucket.oss-cn-beijing-internal.aliyuncs.com/image' }])(
    'rejects unsupported images before model execution: %j', async patch => {
      const f = fixture(); f.storage.playback.mockResolvedValue({ ...image, ...patch });
      await expect(f.service.interpret(scope, resourceId)).rejects.toBeInstanceOf(DomainError);
      expect(f.agent.generate).not.toHaveBeenCalled();
    });

  it('reads prompt changes for subsequent requests and honors cancellation', async () => {
    const f = fixture();
    await f.service.interpret(scope, resourceId);
    f.readPrompt.mockReturnValue('只提取文字');
    await f.service.interpret(scope, resourceId);
    expect(f.agent.generate.mock.calls[1]?.[0]).toMatchObject({ prompt: '只提取文字' });
    f.agent.generate.mockClear();
    const controller = new AbortController(); controller.abort();
    await expect(f.service.interpret(scope, resourceId, controller.signal)).rejects.toBeDefined();
    expect(f.agent.generate).not.toHaveBeenCalled();
  });
});

describe('image interpretation Agent transport', () => {
  const input = { prompt: '提取文字', imageUrl: image.url, mimeType: image.mimeType };
  function client(fetchImpl: typeof fetch) {
    return new ImageInterpretationAgent('http://agent.internal', new ServiceHttpClient({ fetchImpl }));
  }
  it('forwards trusted identity and one image with no redirects or retries', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ text: ' 日程表 ' }));
    await expect(client(request).generate(input, { ...scope, authMethod: 'cookie' }, signal())).resolves.toBe('日程表');
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0]!;
    expect(String(url)).toBe('http://agent.internal/internal/v1/image-interpretations');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(init!.body as string)).toEqual(input);
    expect(new Headers(init!.headers).get('x-huahuo-user-id')).toBe(scope.userId);
    expect(new Headers(init!.headers).get('x-huahuo-auth-method')).toBe('cookie');
  });
  it.each([{}, { text: ' ' }, { text: 'x'.repeat(10_001) }, { text: 'bad\u0000text' }, null])(
    'sanitizes invalid model responses (case %#)', async result => {
      await expect(client(vi.fn<typeof fetch>().mockResolvedValue(Response.json(result)))
        .generate(input, scope)).rejects.toMatchObject({ code: 'IMAGE_INTERPRETATION_RESPONSE_INVALID' });
    });
  it('maps upstream failure and missing configuration to recoverable errors', async () => {
    await expect(client(vi.fn<typeof fetch>().mockResolvedValue(new Response('private detail', { status: 502 })))
      .generate(input, scope)).rejects.toMatchObject({ statusCode: 502, code: 'IMAGE_INTERPRETATION_FAILED' });
    await expect(new ImageInterpretationAgent(undefined).generate(input, scope))
      .rejects.toMatchObject({ statusCode: 503 });
  });
});

it('stops after a failed batch and never submits the remaining tiles', async () => {
  const source = {
    dimensions: async () => ({width: 1080, height: 30000}),
    crop: ({y}: {y:number}) => image.url + '&y=' + y,
  };
  const f = fixture();
  f.storage.playback.mockResolvedValue({...image,source});
  f.agent.generate.mockRejectedValueOnce(new DomainError(502, 'IMAGE_INTERPRETATION_FAILED'));
  await expect(f.service.interpret(scope,resourceId)).rejects.toMatchObject({code:'IMAGE_INTERPRETATION_FAILED'});
  expect(f.agent.generate).toHaveBeenCalledTimes(3);
});

it('checks the signed crop URL before passing it to the Agent', async () => {
  const f = fixture();
  f.storage.playback.mockResolvedValue({...image, source:{
    dimensions: async () => ({width: 1080,height:12064}),
    crop: () => 'https://bucket.oss-cn-beijing-internal.aliyuncs.com/photo',
  }});
  await expect(f.service.interpret(scope,resourceId)).rejects.toMatchObject({code:'IMAGE_INTERPRETATION_PUBLIC_URL_UNAVAILABLE'});
  expect(f.agent.generate).not.toHaveBeenCalled();
});
