import { createLinkProbe } from '../../../../dist/modules/external-links/transport.js';
import { parseSourceUrl } from '../../../../dist/modules/external-links/source.js';
import { localCandidate } from '../../../../dist/modules/external-links/candidate.js';

// Public sample only. No paid lookup, application credentials or business writes.
const target = parseSourceUrl('https://www.bilibili.com/video/BV1JA411L7ur?p=2');
const pages = createLinkProbe();
try {
  const url = localCandidate(target);
  if (pages.transport !== 'proxy' || !url || !url.startsWith('https://m.bilibili.com/')) throw Error('LINK_ROUTE_INVALID');
  const result = await pages.probe(target, url, AbortSignal.timeout(9000));
  if (result.status !== 'available' || result.itemId !== target.itemId) throw Error('LINK_PAGE_UNVERIFIED');
} finally {
  await pages.close();
}
