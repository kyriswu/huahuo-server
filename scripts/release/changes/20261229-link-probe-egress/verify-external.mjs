import { once } from 'node:events';
import { createConnection } from 'node:net';
import { clusterProxy, createLinkProbe } from '../../../../dist/modules/external-links/transport.js';

// Verify cluster routing without requesting third-party content at release time.
const pages = createLinkProbe();
try {
  if (pages.transport !== 'proxy') throw new Error('LINK_PROXY_REQUIRED');
  const { hostname, port } = new URL(clusterProxy);
  const socket = createConnection({ host: hostname, port: Number(port) });
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(4000) });
  } finally {
    socket.destroy();
  }
} catch {
  process.exitCode = 1;
} finally {
  await pages.close();
}
