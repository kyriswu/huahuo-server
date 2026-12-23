import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { $OpenApiUtil } from '@alicloud/openapi-core';
import { RetryOptions, RuntimeOptions } from '@darabonba/typescript';
import WebSocket from 'ws';
import type { KubernetesTerminalInput } from '../../contracts/admin-kubernetes.js';
import { DomainError } from '../identity/store.js';
import type { TerminalConnection, TerminalConnector, TerminalEvents } from './kubernetes-terminal.js';

// The target and OS identity match the explicitly approved test deployment host.
export const node01 = { name: 'Node01', regionId: 'cn-beijing', instanceId: 'i-2zeaydxol26pp3dxg1ak', username: 'ecs-assist-user' } as const;
const roleName = 'huahuo-admin-test-node01-terminal';
const providerName = 'ack-rrsa-c9a2fc630daa742ee85b5d0e2e7bbbaac';
const tokenPath = '/var/run/secrets/ack.alibabacloud.com/rrsa-tokens/token';
const maxFrame = 128 * 1024;
const require = createRequire(import.meta.url);
const { default: OpenApiClient } = require('@alicloud/openapi-core') as typeof import('@alicloud/openapi-core');
const { default: Credential, Config } = require('@alicloud/credentials') as typeof import('@alicloud/credentials');

type RoleIdentity = { roleArn: string; providerArn: string; tokenFile: string };
type SessionAction = 'StartTerminalSession' | 'EndTerminalSession';
type SessionRpc = (action: SessionAction, parameters: Record<string, string>) => Promise<unknown>;

export function node01RoleIdentity(environment: string, env: NodeJS.ProcessEnv = process.env, fileExists = existsSync): RoleIdentity | undefined {
  if (environment !== 'test' || env.ADMIN_NODE01_TERMINAL_ENABLED !== 'true') return;
  const roleArn = env.ALIBABA_CLOUD_ROLE_ARN ?? '';
  const account = /^acs:ram::(\d{10,20}):role\//u.exec(roleArn)?.[1];
  const providerArn = env.ALIBABA_CLOUD_OIDC_PROVIDER_ARN;
  if (!account || roleArn !== `acs:ram::${account}:role/${roleName}` || providerArn !== `acs:ram::${account}:oidc-provider/${providerName}`
    || env.ALIBABA_CLOUD_OIDC_TOKEN_FILE !== tokenPath || !fileExists(tokenPath)) return;
  return { roleArn, providerArn, tokenFile: tokenPath };
}

function createSessionRpc(identity: RoleIdentity): SessionRpc {
  const credentials = new Credential(new Config({ type: 'oidc_role_arn', roleArn: identity.roleArn, oidcProviderArn: identity.providerArn,
    oidcTokenFilePath: identity.tokenFile, roleSessionName: 'huahuo-admin-node01', roleSessionExpiration: 900,
    stsEndpoint: 'sts.cn-beijing.aliyuncs.com', connectTimeout: 2000, timeout: 6000 }));
  const client = new OpenApiClient(new $OpenApiUtil.Config({ credential: credentials, regionId: node01.regionId,
    endpoint: `ecs.${node01.regionId}.aliyuncs.com`, protocol: 'HTTPS', retryOptions: new RetryOptions({ retryable: false }) }));
  return async (action, parameters) => {
    try {
      const response = await client.callApi(new $OpenApiUtil.Params({ action, version: '2014-05-26', protocol: 'HTTPS',
        pathname: '/', method: 'POST', authType: 'AK', style: 'RPC', reqBodyType: 'formData', bodyType: 'json' }),
      new $OpenApiUtil.OpenApiRequest({ body: { RegionId: node01.regionId, ...parameters } }),
      new RuntimeOptions({ connectTimeout: 2000, readTimeout: 8000, autoretry: false, maxAttempts: 1, ignoreSSL: false }));
      return response.body;
    } catch (error) {
      if (action === 'EndTerminalSession' && typeof error === 'object' && error !== null && 'code' in error && error.code === 'InvalidSessionId.NotFound') return {};
      if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 403) {
        throw new DomainError(403, 'NODE01_TERMINAL_PERMISSION_DENIED');
      }
      throw new DomainError(503, 'NODE01_TERMINAL_UNAVAILABLE');
    }
  };
}

export const node01StartParameters = () => ({ 'InstanceId.1': node01.instanceId, Username: node01.username, ClientToken: randomUUID() });
const sessionIdPattern = /^s-[A-Za-z0-9-]{1,120}$/u;
export function node01SessionUrl(payload: unknown): { id: string; url: URL } {
  const body = payload as { SessionId?: unknown; WebSocketUrl?: unknown; SecurityToken?: unknown } | null;
  const id = body?.SessionId;
  const url = typeof body?.WebSocketUrl === 'string' && body.WebSocketUrl.length <= 4096 ? URL.parse(body.WebSocketUrl) : null;
  if (typeof id !== 'string' || !sessionIdPattern.test(id) || !url || url.protocol !== 'wss:' || url.hostname !== `${node01.regionId}.axt.aliyuncs.com`
    || (url.port && url.port !== '443') || url.username || url.password || url.hash || url.pathname !== '/session'
    || url.searchParams.getAll('sessionId').length !== 1 || url.searchParams.get('sessionId') !== id
    || url.searchParams.getAll('token').length !== 1 || !url.searchParams.get('token')
    || (body?.SecurityToken !== undefined && body.SecurityToken !== url.searchParams.get('token'))) {
    throw new DomainError(503, 'NODE01_TERMINAL_UNAVAILABLE');
  }
  return { id, url };
}

// Cloud Assistant Session Manager wire protocol, v1.02. See the provider's AxtMessage reference.
export const axtMessageType = { input: 0, output: 1, resize: 2, status: 5, sync: 6 } as const;
export type AxtFrame = { type: number; channel: string; inputSeq: number; outputSeq: number; payload: Buffer };
export function encodeAxtFrame(frame: AxtFrame) {
  const channel = Buffer.from(frame.channel, 'utf8');
  if (channel.length > 255 || frame.payload.length > 65535) throw new Error('Invalid terminal frame');
  const bytes = Buffer.alloc(30 + channel.length + frame.payload.length);
  bytes.writeUInt32LE(frame.type, 0);
  bytes.write('1.02', 4, 4, 'ascii');
  bytes.writeUInt8(channel.length, 8);
  channel.copy(bytes, 9);
  let offset = 10 + channel.length;
  bytes.writeBigUInt64LE(BigInt(Date.now()), offset); offset += 8;
  bytes.writeUInt32LE(frame.inputSeq, offset); offset += 4;
  bytes.writeUInt32LE(frame.outputSeq, offset); offset += 4;
  bytes.writeUInt16LE(frame.payload.length, offset); offset += 4;
  frame.payload.copy(bytes, offset);
  return bytes;
}
export function decodeAxtFrame(bytes: Buffer): AxtFrame {
  if (bytes.length < 30 || bytes.length > maxFrame || !/^1\.\d{2}$/u.test(bytes.toString('ascii', 4, 8))) throw new Error('Invalid terminal frame');
  const channelLength = bytes.readUInt8(8);
  if (9 + channelLength >= bytes.length) throw new Error('Invalid terminal channel');
  const channel = bytes.toString('utf8', 9, 9 + channelLength);
  const instanceLength = bytes.readUInt8(9 + channelLength);
  const offset = 10 + channelLength + instanceLength + 8;
  if (offset + 12 > bytes.length || (channel && !/^[\x21-\x7e]+$/u.test(channel))) throw new Error('Invalid terminal header');
  const payloadLength = bytes.readUInt16LE(offset + 8);
  if (bytes[offset + 10] !== 0 || offset + 12 + payloadLength !== bytes.length) throw new Error('Invalid terminal payload');
  return { type: bytes.readUInt32LE(0), channel, inputSeq: bytes.readUInt32LE(offset), outputSeq: bytes.readUInt32LE(offset + 4), payload: bytes.subarray(offset + 12) };
}

export function connectAxtShell(socket: WebSocket, events: TerminalEvents, endCloudSession: () => Promise<void>): TerminalConnection {
  let channel = '', inputSeq = 0, outputSeq: number | undefined;
  let opened = false, ended = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const opening = setTimeout(() => events.finish('connection_failed', true), 12_000).unref();
  const send = (type: number, payload = Buffer.alloc(0)) => {
    if (!channel || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > maxFrame) throw new Error('Terminal not connected');
    if (type === axtMessageType.input || type === axtMessageType.resize) inputSeq++;
    socket.send(encodeAxtFrame({ type, channel, inputSeq, outputSeq: outputSeq ?? 0, payload }));
  };
  const open = () => {
    if (opened || ended) return;
    opened = true;
    clearTimeout(opening);
    heartbeat = setInterval(() => {
      try { send(axtMessageType.input); } catch { events.finish('connection_failed', true); }
    }, 45_000).unref();
    events.open();
  };
  socket.on('message', (data, binary) => {
    if (ended) return;
    try {
      if (!binary) throw new Error('Unexpected terminal frame');
      const message = decodeAxtFrame(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
      if (channel && message.channel && message.channel !== channel) throw new Error('Wrong terminal channel');
      if (message.channel) channel = message.channel;
      if (message.type === axtMessageType.output) {
        if (!channel || (outputSeq === undefined && message.outputSeq > 1)) throw new Error('Missing initial terminal output');
        if (outputSeq !== undefined && message.outputSeq <= outputSeq) return;
        if (outputSeq !== undefined && message.outputSeq !== outputSeq + 1) throw new Error('Terminal output sequence gap');
        outputSeq = message.outputSeq;
        open();
        events.output(message.payload);
      } else if (message.type === axtMessageType.status) {
        if (!message.payload.length) throw new Error('Missing terminal status');
        const status = message.payload[0];
        if (status === 3) {
          if (!channel) throw new Error('Missing terminal channel');
          open();
        }
        else if (status === 5 || status === 6) events.finish('exit');
        else if (status === 2 || status === 8) events.finish('connection_failed', true);
      } else if (message.type === axtMessageType.sync) {
        // Do not replay Shell commands after a loss or reconnect. Require a new session instead.
        if (message.inputSeq !== inputSeq) throw new Error('Terminal input sequence mismatch');
        send(axtMessageType.sync);
      }
    } catch { events.finish('invalid_protocol', true); }
  });
  socket.on('unexpected-response', (_, response) => {
    response.destroy(); events.finish(response.statusCode === 403 ? 'permission_denied' : 'upgrade_failed', true);
  });
  socket.on('error', () => events.finish('connection_failed', true));
  socket.on('close', code => events.finish(code === 1000 ? 'exit' : 'connection_closed', code !== 1000));
  return {
    input: ({ input, size }: KubernetesTerminalInput) => {
      if (!opened || ended) throw new Error('Terminal not connected');
      if (size) {
        const payload = Buffer.alloc(4);
        payload.writeUInt16LE(size.rows, 0); payload.writeUInt16LE(size.cols, 2);
        send(axtMessageType.resize, payload);
      }
      if (input) {
        const payload = Buffer.from(input, 'utf8');
        for (let offset = 0; offset < payload.length; offset += 1024) send(axtMessageType.input, payload.subarray(offset, offset + 1024));
      }
    },
    close: async () => {
      if (ended) return;
      ended = true;
      clearTimeout(opening); clearInterval(heartbeat);
      socket.terminate();
      await endCloudSession();
    },
  };
}

export function node01Connector(environment: string, onRemoteCloseError: () => void = () => {}): TerminalConnector | undefined {
  const identity = node01RoleIdentity(environment);
  if (!identity) return;
  return createNode01SessionConnector(createSessionRpc(identity), onRemoteCloseError);
}

export function createNode01SessionConnector(rpc: SessionRpc, onRemoteCloseError: () => void,
  openSocket = (url: URL) => new WebSocket(url, { rejectUnauthorized: true, minVersion: 'TLSv1.2', handshakeTimeout: 8000,
    followRedirects: false, perMessageDeflate: false, maxPayload: maxFrame })): TerminalConnector {
  return async events => {
    const payload = await rpc('StartTerminalSession', node01StartParameters());
    const candidateId = (payload as { SessionId?: unknown } | null)?.SessionId;
    const end = async () => {
      if (typeof candidateId === 'string' && sessionIdPattern.test(candidateId)) {
        try { await rpc('EndTerminalSession', { SessionId: candidateId }); }
        catch { onRemoteCloseError(); }
      }
    };
    try {
      const { url } = node01SessionUrl(payload);
      const socket = openSocket(url);
      return connectAxtShell(socket, events, end);
    } catch {
      await end();
      throw new DomainError(503, 'NODE01_TERMINAL_UNAVAILABLE');
    }
  };
}
