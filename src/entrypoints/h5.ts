import { buildH5Server } from '../apps/h5.js';
import { loadH5Config } from '../config/h5.js';

const config = loadH5Config();
const app = await buildH5Server();
let closing = false;
const stop = () => {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(124), 25_000);
  void app.close().then(() => { clearTimeout(deadline); }, () => { process.exitCode = 1; clearTimeout(deadline); });
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
try { await app.listen({ host: config.host, port: config.port }); }
catch (error) { await app.close(); throw error; }
