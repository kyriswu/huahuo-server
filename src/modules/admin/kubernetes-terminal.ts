import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import WebSocket from 'ws';
import type { KubernetesNamespace, KubernetesTerminalInput, KubernetesTerminalStart } from '../../contracts/admin-kubernetes.js';
import type { KubernetesTransport } from '../../integrations/funasr-compute/kubernetes.js';
import { DomainError } from '../identity/store.js';
import type { AdminScope } from './service.js';
import { adminKubernetesConnection } from './workload-pods.js';

const permittedNamespaces: KubernetesNamespace[] = ['ns-applications', 'ns-monitoring'];
const protocol = 'v5.channel.k8s.io';
const maxBuffered = 512 * 1024;
const handshakeTimeout = 8_000;
const attachTimeout = 15_000;
const maxDuration = 30 * 60_000;
const heartbeatInterval = 15_000;

type Owner = Pick<AdminScope, 'adminId' | 'sessionId'>;
type Connection = NonNullable<ReturnType<typeof adminKubernetesConnection>>;
type TerminalEvent = { type: 'output'; data: string } | { type: 'state'; state: 'connecting' | 'open' | 'closed' | 'failed'; reason?: string };
export type TerminalConnection = { input: (input: KubernetesTerminalInput) => void; close: () => void | Promise<void> };
export type TerminalEvents = { open: () => void; output: (bytes: Buffer) => void; finish: (reason: string, failed?: boolean) => void };
export type TerminalConnector = (events: TerminalEvents) => Promise<TerminalConnection>;

type Session = {
  id: string; owner: Owner; createdAt: number; connection?: TerminalConnection; connected: boolean;
  stream?: PassThrough; queue: string[]; buffered: number; ended: boolean;
  auditEnd: (reason: string) => void | Promise<void>; heartbeat?: ReturnType<typeof setInterval>;
};

export async function terminalNamespaces(environment: string, request?: KubernetesTransport): Promise<KubernetesNamespace[]> {
  if (environment !== 'test' || !request) return [];
  const allowed = await Promise.all(permittedNamespaces.map(async namespace => {
    try {
      const reviews = await Promise.all(['get', 'create'].map(verb => request({ method: 'POST',
        path: '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', body: {
          apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
          spec: { resourceAttributes: { namespace, verb, group: '', resource: 'pods', subresource: 'exec' } },
        },
      })));
      return reviews.every(review => (review as { status?: { allowed?: boolean } } | null)?.status?.allowed === true);
    } catch { return false; }
  }));
  return permittedNamespaces.filter((_, index) => allowed[index]);
}

export function terminalExecUrl(connection: Connection, target: KubernetesTerminalStart) {
  const url = new URL(`/api/v1/namespaces/${target.namespace}/pods/${encodeURIComponent(target.name)}/exec`, connection.apiUrl);
  url.protocol = 'wss:';
  url.search = new URLSearchParams({ container: target.container, command: target.shell,
    stdin: 'true', stdout: 'true', stderr: 'false', tty: 'true' }).toString();
  return url;
}

async function connectPodTerminal(connection: Connection, target: KubernetesTerminalStart, events: TerminalEvents): Promise<TerminalConnection> {
  const [ca, rawToken] = await Promise.all([readFile(connection.caFile), readFile(connection.tokenFile, 'utf8')]);
  const token = rawToken.trim();
  if (!/^[a-zA-Z0-9._~+/-]+=*$/u.test(token)) throw new Error('Invalid service account token');
  const socket = new WebSocket(terminalExecUrl(connection, target), protocol, {
    ca, headers: { authorization: `Bearer ${token}` }, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    handshakeTimeout, followRedirects: false, perMessageDeflate: false, maxPayload: maxBuffered,
  });
  socket.on('open', events.open);
  socket.on('message', (data, binary) => {
    if (!binary) { events.finish('invalid_protocol', true); return; }
    const frame = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (!frame.length) return;
    if (frame[0] === 1 || frame[0] === 2) events.output(frame.subarray(1));
    else if (frame[0] === 3) {
      try {
        const status = JSON.parse(frame.subarray(1).toString('utf8')) as { status?: string };
        events.finish(status.status === 'Success' ? 'exit' : 'shell_failed', status.status !== 'Success');
      } catch { events.finish('invalid_protocol', true); }
    }
  });
  socket.on('unexpected-response', (_, response) => {
    response.destroy();
    events.finish(response.statusCode === 403 ? 'permission_denied' : 'upgrade_failed', true);
  });
  socket.on('error', () => events.finish('connection_failed', true));
  socket.on('close', code => events.finish(code === 1000 ? 'exit' : 'connection_closed', code !== 1000));
  return {
    input: input => {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > maxBuffered) throw new Error('Terminal not connected');
      if (input.size) socket.send(Buffer.concat([Buffer.from([4]), Buffer.from(JSON.stringify({ Width: input.size.cols, Height: input.size.rows }))]));
      if (input.input) socket.send(Buffer.concat([Buffer.from([0]), Buffer.from(input.input)]));
    },
    close: () => socket.terminate(),
  };
}

export class KubernetesTerminals {
  private readonly sessions = new Map<string, Session>();
  private readonly auditWrites = new Set<Promise<void>>();
  private readonly connectionClosures = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setInterval>;
  private stopping = false;

  constructor(private readonly connection = adminKubernetesConnection()) {}

  startTimer() {
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const session of this.sessions.values()) {
        const age = now - session.createdAt;
        if (age >= maxDuration || (!session.stream && age >= attachTimeout)) this.finish(session, 'timeout');
        if (session.ended && !session.stream && age >= attachTimeout) this.sessions.delete(session.id);
      }
    }, 1000).unref();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    for (const session of this.sessions.values()) this.finish(session, 'admin_shutdown');
    this.sessions.clear();
    await Promise.allSettled([...this.auditWrites, ...this.connectionClosures]);
  }

  async start(owner: Owner, target: KubernetesTerminalStart, auditStart: (id: string) => Promise<void>, auditEnd: (id: string, reason: string) => void | Promise<void>) {
    const connection = this.connection;
    if (!connection) throw new DomainError(503, 'KUBERNETES_TERMINAL_UNAVAILABLE');
    return this.startConnection(owner, events => connectPodTerminal(connection, target, events), auditStart, auditEnd);
  }

  async startConnection(owner: Owner, connect: TerminalConnector, auditStart: (id: string) => Promise<void>, auditEnd: (id: string, reason: string) => void | Promise<void>) {
    if (this.stopping) throw new DomainError(503, 'KUBERNETES_TERMINAL_UNAVAILABLE');
    if (this.sessions.size >= 8 || [...this.sessions.values()].some(session => !session.ended && session.owner.adminId === owner.adminId)) {
      throw new DomainError(409, 'KUBERNETES_TERMINAL_BUSY');
    }
    const id = randomUUID();
    let audited = false;
    const session: Session = { id, owner, createdAt: Date.now(), queue: [], buffered: 0, ended: false, connected: false,
      auditEnd: reason => { if (audited) return auditEnd(id, reason); } };
    this.sessions.set(id, session);
    try {
      await auditStart(id);
      audited = true;
      if (session.ended || this.stopping) {
        if (session.ended) await auditEnd(id, 'start_cancelled');
        throw new Error('Terminal already closed');
      }
      this.emit(session, { type: 'state', state: 'connecting' });
      session.connection = await connect({
        open: () => {
          if (session.ended || session.connected) return;
          session.connected = true;
          this.emit(session, { type: 'state', state: 'open' });
        },
        output: bytes => this.emit(session, { type: 'output', data: bytes.toString('base64') }),
        finish: (reason, failed) => this.finish(session, reason, failed),
      });
      if (session.ended) this.closeConnection(session.connection);
      return { id };
    } catch (error) {
      this.finish(session, 'start_failed', true);
      this.sessions.delete(id);
      if (error instanceof DomainError) throw error;
      throw new DomainError(503, 'KUBERNETES_TERMINAL_UNAVAILABLE');
    }
  }

  private owned(id: string, owner: Owner) {
    const session = this.sessions.get(id);
    if (!session || session.owner.adminId !== owner.adminId || session.owner.sessionId !== owner.sessionId) {
      throw new DomainError(404, 'KUBERNETES_TERMINAL_NOT_FOUND');
    }
    return session;
  }

  attach(id: string, owner: Owner, reauthorize: () => Promise<void>) {
    const session = this.owned(id, owner);
    if (session.stream) throw new DomainError(409, 'KUBERNETES_TERMINAL_BUSY');
    const stream = new PassThrough({ highWaterMark: maxBuffered });
    session.stream = stream;
    stream.once('close', () => {
      this.finish(session, 'browser_disconnected');
      this.sessions.delete(id);
    });
    stream.write(': connected\n\n');
    for (const message of session.queue) stream.write(message);
    session.queue = [];
    session.buffered = 0;
    if (session.ended) stream.end();
    else session.heartbeat = setInterval(() => {
      void reauthorize().then(() => {
        if (!session.ended && !stream.write(': heartbeat\n\n')) this.finish(session, 'slow_consumer', true);
      }).catch(() => this.finish(session, 'authorization_expired', true));
    }, heartbeatInterval).unref();
    return stream;
  }

  input(id: string, owner: Owner, input: KubernetesTerminalInput) {
    const session = this.owned(id, owner);
    if (session.ended || !session.connected || !session.connection) throw new DomainError(409, 'KUBERNETES_TERMINAL_NOT_CONNECTED');
    try {
      if (input.input && Buffer.byteLength(input.input) > 32768) throw new Error('Terminal input limit');
      session.connection.input(input);
    } catch {
      this.finish(session, 'input_failed', true);
      throw new DomainError(409, 'KUBERNETES_TERMINAL_NOT_CONNECTED');
    }
  }

  close(id: string, owner: Owner) {
    const session = this.owned(id, owner);
    this.finish(session, 'user_closed');
    if (!session.stream) this.sessions.delete(id);
  }

  private emit(session: Session, event: TerminalEvent) {
    if (session.ended) return;
    const message = `data: ${JSON.stringify(event)}\n\n`;
    if (session.stream) {
      if (!session.stream.write(message)) this.finish(session, 'slow_consumer', true);
    } else {
      session.buffered += Buffer.byteLength(message);
      if (session.buffered > maxBuffered) this.finish(session, 'output_limit', true);
      else session.queue.push(message);
    }
  }

  private closeConnection(connection: TerminalConnection) {
    const closing = Promise.resolve().then(() => connection.close());
    this.connectionClosures.add(closing);
    void closing.finally(() => this.connectionClosures.delete(closing)).catch(() => undefined);
  }

  private finish(session: Session, reason: string, failed = false) {
    if (session.ended) return;
    session.ended = true;
    clearInterval(session.heartbeat);
    const message = `data: ${JSON.stringify({ type: 'state', state: failed ? 'failed' : 'closed', reason })}\n\n`;
    if (session.stream) session.stream.end(message);
    else session.queue.push(message);
    if (session.connection) this.closeConnection(session.connection);
    const audit = Promise.resolve(session.auditEnd(reason));
    this.auditWrites.add(audit);
    void audit.finally(() => this.auditWrites.delete(audit)).catch(() => undefined);
  }
}
