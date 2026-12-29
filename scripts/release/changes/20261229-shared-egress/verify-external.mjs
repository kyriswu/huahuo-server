import { once } from 'node:events';
import { createConnection } from 'node:net';
import { loadEgress } from '../../../../dist/config/egress.js';
import { createLinkProbe } from '../../../../dist/modules/external-links/transport.js';

const { proxy } = loadEgress(process.env);
const pages = createLinkProbe();
try {
  if (!proxy || pages.transport !== 'proxy') throw Error('LINK_PROXY_REQUIRED');
  const { hostname, port } = new URL(proxy);
  const socket = createConnection({ host: hostname, port: Number(port || 80) });
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(4000) });
  } finally {
    socket.destroy();
  }
} finally {
  await pages.close();
}
