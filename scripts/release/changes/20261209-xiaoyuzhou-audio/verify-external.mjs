import assert from 'node:assert/strict';
import { XiaoyuzhouAdapter } from '../../../../dist/integrations/xiaoyuzhou.js';

const shareUrl = 'https://www.xiaoyuzhoufm.com/episode/69f0d90f740bacea8777122d';
const signal = AbortSignal.timeout(15_000);
const { nodes } = await new XiaoyuzhouAdapter().resolve('xiaoyuzhou', shareUrl, signal);
const [audio] = nodes;
assert(nodes.length === 1 && audio.kind === 'media' && audio.format === 'audio');
assert.equal(new URL(audio.url).hostname, 'media.xyzcdn.net');
const response = await fetch(audio.url, { method: 'HEAD', credentials: 'omit', redirect: 'error', signal });
assert(response.ok && /^audio\//iu.test(response.headers.get('content-type') ?? ''));
