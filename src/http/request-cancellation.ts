import type { FastifyReply } from 'fastify';

export async function withRequestCancellation<T>(reply: FastifyReply, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const response = reply.raw, controller = new AbortController();
  const onClose = () => { if (!response.writableFinished) controller.abort(); };
  if (response.destroyed) onClose();
  else response.once('close', onClose);
  try { return await run(controller.signal); }
  finally { response.removeListener('close', onClose); }
}
