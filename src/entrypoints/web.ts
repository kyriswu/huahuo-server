import { buildWebServer } from '../apps/web.js';

const rawPort = process.env.PORT ?? '3003';
if (!/^[1-9]\d{0,4}$/.test(rawPort) || Number(rawPort) > 65535) throw new Error('INVALID_WEB_PORT');
const app = await buildWebServer();
const stop = async () => {
  try { await app.close(); }
  catch { process.exitCode = 1; }
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  await app.listen({host: process.env.HOST ?? '127.0.0.1', port: Number(rawPort)});
} catch (error) {
  await app.close();
  throw error;
}
