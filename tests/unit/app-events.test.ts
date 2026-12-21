import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { PassThrough } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { Registry } from '@prometheus-io/client';
import { createBackgroundReadGate } from '../../src/http/background-reads.js';
import type { PgEvents } from '../../src/lib/pg-events.js';
import { registerAppEvents } from '../../src/modules/app-events/routes.js';

it('keeps two of five connection-pool slots available for ordinary requests', async () => {
  const gate = createBackgroundReadGate(5);
  const releases = await Promise.all(['one','two','three'].map(key=>gate.acquire(key)));
  let entered = false;
  const fourth = gate.acquire('four').then(release=>{ entered=true; return release; });
  await nextTurn();
  expect(entered).toBe(false);
  releases[0]!();
  const releaseFourth = await fourth;
  expect(entered).toBe(true);
  releases.slice(1).forEach(release=>release());
  releaseFourth();
});

it('bounds a stalled reader, keeps its sibling live, and tears down on listener loss', async () => {
  const callbacks = new Map<string,(payload: string) => void>();
  const bus = {
    listening: true,
    subscribe: async (channel: string, _key: null, fn: (payload: string) => void) => callbacks.set(channel,fn),
  } as unknown as PgEvents;
  const userId = randomUUID();
  const tx = Object.assign(new EventEmitter(), {
    query: async () => ({rows:[{access_hash:'test',ttl:120}]}),
    release: vi.fn(),
  });
  const pool = {connect: async () => tx} as unknown as pg.Pool;
  let handle!: (request: FastifyRequest,reply: FastifyReply) => Promise<void>;
  const record = vi.fn();
  const app = {
    lifecycle: {phase:'serving',onDrain:vi.fn()},
    addHook: vi.fn(),
    get: (_path: string,_options: unknown,handler: typeof handle) => { handle = handler; },
    metrics: {recordStream:record,registry:new Registry()},
  } as unknown as FastifyInstance;
  registerAppEvents(app,pool,bus,createBackgroundReadGate(5),10000);

  async function connect(read: boolean) {
    const raw = Object.assign(new EventEmitter(),{destroy:vi.fn()});
    const request = {id:randomUUID(),headers:{
      'x-huahuo-user-id':userId,'x-huahuo-session-id':randomUUID(),'x-huahuo-access-jti':randomUUID(),'x-huahuo-auth-method':'bearer',
    }} as unknown as FastifyRequest;
    const seen: string[] = [];
    const reply = {
      raw,
      header(){ return this; },
      type(){ return this; },
      send(body: PassThrough) {
        if (read) body.on('data', chunk => seen.push(String(chunk)));
      },
    } as unknown as FastifyReply;
    await handle(request,reply);
    return {raw,seen};
  }
  const slow = await connect(false);
  const normal = await connect(true);
  expect(tx.release).toHaveBeenCalledTimes(2);
  const publish = () => callbacks.get('app_events')!(userId+':assets.changed');
  for (let i=0; i<1000; i++) publish();
  await nextTurn();
  // Events invalidate the same data. A burst before the reader runs needs only one frame.
  expect(normal.seen).toEqual(['event: ready\ndata: {"v":1}\n\n','event: assets.changed\ndata: {"v":1}\n\n']);
  for (let i=0; i<1000; i++) {
    publish();
    await nextTurn();
  }
  expect(slow.raw.destroy).toHaveBeenCalledTimes(1);
  expect(normal.raw.destroy).not.toHaveBeenCalled();
  expect(normal.seen).toHaveLength(1002);
  publish();
  bus.onDisconnect!();
  await nextTurn();
  expect(normal.seen).toHaveLength(1002);
  expect(record.mock.calls.map(args=>args[1])).toEqual(['backpressure','error']);
});

it('bounds the pending SSE handshakes and releases admission after the session transaction', async () => {
  let releaseFirst!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const tx = Object.assign(new EventEmitter(), {
    query: async () => ({ rows: [{ access_hash: 'fixture', ttl: 120 }] }),
    release: vi.fn(),
  });
  let checkouts = 0;
  const pool = {
    options: { max: 2 },
    connect: async () => {
      if (++checkouts === 1) await first;
      return tx;
    },
  } as unknown as pg.Pool;
  const bus = { listening: true, subscribe: async () => () => {} } as unknown as PgEvents;
  let handle!: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  const app = {
    lifecycle: { phase: 'serving', onDrain: vi.fn() },
    addHook: vi.fn(),
    get: (_path: string, _options: unknown, handler: typeof handle) => { handle = handler; },
    metrics: { recordStream: vi.fn(), registry:new Registry() },
  } as unknown as FastifyInstance;
  registerAppEvents(app, pool, bus, createBackgroundReadGate(2), 10000);
  const connections = Array.from({ length: 12 }, () => {
    const raw = Object.assign(new EventEmitter(), { destroyed: false, destroy: vi.fn() });
    const headers: Record<string, string> = {};
    const reply = {
      raw,
      header(key: string, value: string) { headers[key] = value; return this; },
      type() { return this; },
      send(body: PassThrough) { body.resume(); },
    } as unknown as FastifyReply;
    const request = {
      id: randomUUID(),
      headers: { 'x-huahuo-user-id': randomUUID(), 'x-huahuo-session-id': randomUUID(), 'x-huahuo-access-jti':randomUUID(), 'x-huahuo-auth-method': 'bearer' },
    } as unknown as FastifyRequest;
    return { raw, headers, work: handle(request, reply).then(() => null, error => error) };
  });
  try {
    const overflow = await Promise.all(connections.slice(9).map(connection => connection.work));
    expect(overflow).toHaveLength(3);
    expect(overflow.every(error => error?.statusCode === 503 && error?.code === 'APP_EVENTS_UNAVAILABLE')).toBe(true);
    expect(connections.slice(9).every(connection => Number(connection.headers['Retry-After']) >= 5)).toBe(true);
    expect(checkouts).toBe(1);
    connections[1]!.raw.destroyed = true;
    connections[1]!.raw.emit('close');
    releaseFirst();
    expect(await Promise.all(connections.slice(0, 9).map(connection => connection.work))).toEqual(Array(9).fill(null));
    expect(checkouts).toBe(8);
    expect(tx.release).toHaveBeenCalledTimes(8);
  } finally {
    releaseFirst();
    for (const connection of connections) connection.raw.emit('close');
  }
});
