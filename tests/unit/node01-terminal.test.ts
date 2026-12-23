import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import {
  axtMessageType, createNode01SessionConnector, decodeAxtFrame, encodeAxtFrame,
  node01, node01RoleIdentity, node01SessionUrl, node01StartParameters,
} from '../../src/modules/admin/node01-terminal.js';

const configuration = {
  ADMIN_NODE01_TERMINAL_ENABLED: 'true',
  ALIBABA_CLOUD_ROLE_ARN: 'acs:ram::1234567890123456:role/huahuo-admin-test-node01-terminal',
  ALIBABA_CLOUD_OIDC_PROVIDER_ARN: 'acs:ram::1234567890123456:oidc-provider/ack-rrsa-c9a2fc630daa742ee85b5d0e2e7bbbaac',
  ALIBABA_CLOUD_OIDC_TOKEN_FILE: '/var/run/secrets/ack.alibabacloud.com/rrsa-tokens/token',
};
const cloudSession = { SessionId: 's-fixture', SecurityToken: 'test-only', WebSocketUrl: 'wss://cn-beijing.axt.aliyuncs.com/session?sessionId=s-fixture&token=test-only' };

describe('Node01 cloud assistant terminal preparation', () => {
  it('requires the explicit test-only flag and the exact dedicated workload identity', () => {
    const exists = () => true;
    expect(node01RoleIdentity('test', configuration, exists)).toEqual({ roleArn: configuration.ALIBABA_CLOUD_ROLE_ARN,
      providerArn: configuration.ALIBABA_CLOUD_OIDC_PROVIDER_ARN, tokenFile: configuration.ALIBABA_CLOUD_OIDC_TOKEN_FILE });
    expect(node01RoleIdentity('production', configuration, exists)).toBeUndefined();
    expect(node01RoleIdentity('test', { ...configuration, ADMIN_NODE01_TERMINAL_ENABLED: 'false' }, exists)).toBeUndefined();
    expect(node01RoleIdentity('test', { ...configuration, ALIBABA_CLOUD_ROLE_ARN: 'acs:ram::1234567890123456:role/other' }, exists)).toBeUndefined();
    expect(node01RoleIdentity('test', configuration, () => false)).toBeUndefined();
    expect(node01RoleIdentity('test', { ...configuration, ALIBABA_CLOUD_OIDC_PROVIDER_ARN: configuration.ALIBABA_CLOUD_OIDC_PROVIDER_ARN.replace('1234567890123456', '1111111111111111') }, exists)).toBeUndefined();
  });

  it('fixes the instance and username and rejects unexpected session endpoints', () => {
    expect(node01StartParameters()).toEqual({ 'InstanceId.1': node01.instanceId, Username: 'ecs-assist-user', ClientToken: expect.any(String) });
    expect(node01SessionUrl(cloudSession).id).toBe('s-fixture');
    for (const url of [cloudSession.WebSocketUrl.replace('cn-beijing.axt.aliyuncs.com', 'untrusted.example'),
      cloudSession.WebSocketUrl.replace('wss:', 'ws:'), cloudSession.WebSocketUrl.replace('s-fixture', 's-other'),
      cloudSession.WebSocketUrl + '&token=other', cloudSession.WebSocketUrl.replace('test-only', 'other')]) {
      expect(() => node01SessionUrl({ ...cloudSession, WebSocketUrl: url })).toThrow();
    }
  });

  it('encodes and validates the fixed binary header and payload length from the AXT protocol', () => {
    const frame = encodeAxtFrame({ type: axtMessageType.input, channel: 'abc', inputSeq: 4, outputSeq: 2, payload: Buffer.from('ping') });
    expect(frame.subarray(0, 13).toString('hex')).toBe('00000000312e30320361626300');
    expect(frame.readUInt32LE(21)).toBe(4);
    expect(frame.readUInt32LE(25)).toBe(2);
    expect(frame.readUInt16LE(29)).toBe(4);
    expect(decodeAxtFrame(frame)).toEqual({ type: 0, channel: 'abc', inputSeq: 4, outputSeq: 2, payload: Buffer.from('ping') });
    expect(() => decodeAxtFrame(frame.subarray(0, frame.length - 1))).toThrow();
  });

  it('streams Cloud Assistant output, resize and stdin over a real loopback WebSocket and permanently closes the issued session', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('LOOPBACK_REQUIRED');
    const received: ReturnType<typeof decodeAxtFrame>[] = [];
    server.on('connection', socket => {
      socket.on('message', data => received.push(decodeAxtFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))));
      socket.send(encodeAxtFrame({ type: axtMessageType.status, channel: 'fixture', inputSeq: 0, outputSeq: 0, payload: Buffer.from([3]) }));
      socket.send(encodeAxtFrame({ type: axtMessageType.output, channel: 'fixture', inputSeq: 0, outputSeq: 1, payload: Buffer.from('ecs-assist-user $ ') }));
    });
    const rpc = vi.fn(async (action: string) => action === 'StartTerminalSession' ? cloudSession : {});
    const onRemoteCloseError = vi.fn();
    const events = { open: vi.fn(), output: vi.fn(), finish: vi.fn() };
    const connector = createNode01SessionConnector(rpc, onRemoteCloseError, url => {
      expect(url.toString()).toBe(cloudSession.WebSocketUrl);
      return new WebSocket(`ws://127.0.0.1:${address.port}`);
    });
    const connection = await connector(events);
    try {
      await vi.waitFor(() => expect(events.output).toHaveBeenCalledWith(Buffer.from('ecs-assist-user $ ')));
      expect(events.open).toHaveBeenCalledOnce();
      connection.input({ size: { cols: 80, rows: 24 }, input: 'whoami\r' });
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received[0]).toMatchObject({ type: axtMessageType.resize, inputSeq: 1, outputSeq: 1, payload: Buffer.from([24, 0, 80, 0]) });
      expect(received[1]).toMatchObject({ type: axtMessageType.input, inputSeq: 2, outputSeq: 1, payload: Buffer.from('whoami\r') });
    } finally {
      await connection.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect(rpc.mock.calls).toEqual([['StartTerminalSession', { 'InstanceId.1': node01.instanceId, Username: node01.username, ClientToken: expect.any(String) }],
      ['EndTerminalSession', { SessionId: 's-fixture' }]]);
    expect(onRemoteCloseError).not.toHaveBeenCalled();
  });
});
