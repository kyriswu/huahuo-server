import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { AcsFunAsrPool } from '../../src/modules/funasr/gpu-pool.js';
import { asrWorkSeconds, needsExtraCompute, tianlaiFallbacks } from '../../src/modules/funasr/gpu-schedule.js';
import { FunAsrNodePoolStore } from '../../src/modules/funasr/node-pool-store.js';

const now = Date.parse('2026-12-13T00:00:00Z');

describe('ACS pool decisions', () => {
  const jobs = (count: number, seconds: number | null, age = 20) => Array.from({ length: count }, (_, i) => ({
    task_id: String(i), created_at: new Date(now - age * 1000), gpu_enqueued_at: new Date(now - age * 1000), gpu_audio_seconds: seconds, gpu_recovered_at: null,
  }));

  it('reserves a conservative lifetime estimate for long recordings on the slower GPU tier', () => {
    expect(asrWorkSeconds(600, 'cuda:0')).toBe(45);
    expect(asrWorkSeconds(21_600, 'cuda:0')).toBe(2165);
    expect(asrWorkSeconds(21_600, 'cpu')).toBe(2705);
  });

  it('uses hot slots first and adds capacity only when it substantially helps queued work', () => {
    const gpu = (...seconds: number[]) => seconds.map(availableIn => ({ device: 'cuda:0' as const, availableIn }));
    expect(needsExtraCompute(jobs(6, 150), gpu(0, 0), false, now)).toBe(false);
    expect(needsExtraCompute(jobs(1, 36), gpu(400, 0), false, now)).toBe(false);
    expect(needsExtraCompute(jobs(1, 36, 14), gpu(400, 400), false, now)).toBe(false);
    expect(needsExtraCompute(jobs(1, 36), gpu(400, 400), false, now)).toBe(true);
    expect(needsExtraCompute(jobs(1, null), gpu(400, 400), false, now)).toBe(true);
    expect(needsExtraCompute(jobs(12, 1800), gpu(0, 0), false, now)).toBe(true);
    expect(needsExtraCompute([], gpu(400, 400), false, now)).toBe(false);
    expect(needsExtraCompute(jobs(1, 1800, 120), gpu(30, 30), true, now)).toBe(true);
    expect(needsExtraCompute(jobs(1, 36), [...gpu(400), { device: 'cpu', availableIn: 0 }], false, now)).toBe(false);
    // A free CPU will take a job immediately, even if a GPU could finish it sooner later.
    expect(needsExtraCompute(jobs(1, 7200), [...gpu(450), { device: 'cpu', availableIn: 0 }], false, now)).toBe(false);
    expect(needsExtraCompute(jobs(1, 7200), [...gpu(450), { device: 'cpu', availableIn: 120 }], false, now)).toBe(true);
  });

  const card = (model: string, cpu = 6) => ({ model, zone: 'cn-beijing-i', driver: 'test',
    resources: { cpu, memoryGiB: cpu * 4 }, inference: { workers: 2, cpuThreads: cpu / 2, nanoBatchSize: 16 } });
  const inventory = (...candidates: ReturnType<typeof card>[]) => ({ candidates, lifetimeSeconds: 3600, startupTimeoutSeconds: 600 });
  const slot = (availableIn: number, candidate = card('A10')) => ({ availableIn, candidate, device: 'cuda:0' as const });

  it('compares the entire unassigned batch with one measured A10 startup, including idle time', () => {
    const a10 = { ...card('A10'), qos: 'best-effort' as const };
    const pool = inventory(a10);
    const assets = (count: number, seconds: number) => jobs(count, seconds).map(job => ({ ...job, fresh_asset: true }));
    expect(tianlaiFallbacks(assets(1, 600), [], now, 30_000, pool).size).toBe(0);
    expect(tianlaiFallbacks(assets(1, 600), [], now, 60_000, pool).size).toBe(1);
    expect(tianlaiFallbacks(assets(3, 240), [], now, 30_000, pool).size).toBe(0);
    expect(tianlaiFallbacks(assets(1, 240), [], now, 30_000, pool).size).toBe(1);
    expect(tianlaiFallbacks(assets(1, 60), [], now, 30_000, pool)).toEqual(new Set(['0']));
    expect(tianlaiFallbacks(assets(1, 60), [slot(5)], now, 30_000, pool).size).toBe(0);
    expect(tianlaiFallbacks(assets(1, 60), [slot(30)], now, 30_000, pool).size).toBe(0);
    expect(tianlaiFallbacks(assets(1, 60), [slot(30)], now + 5_000, 30_000, pool)).toEqual(new Set(['0']));
    expect(tianlaiFallbacks(assets(3, 60), [slot(22)], now, 30_000, pool)).toEqual(new Set(['2']));
    expect(tianlaiFallbacks(assets(11, 60), [], now, 30_000, pool).size).toBe(11);
    expect(tianlaiFallbacks(assets(1, 600), [slot(210)], now, 30_000, pool).size).toBe(0);
    expect(tianlaiFallbacks(assets(1, 3600), [slot(320)], now, 30_000, pool).size).toBe(0);
    expect(tianlaiFallbacks(assets(1, 3600), [], now + 400_000, 30_000, pool).size).toBe(1);
    expect(tianlaiFallbacks(jobs(1, 60), [], now, 30_000, pool).size).toBe(0);
  });

  it('divides measured throughput between lanes and keeps the conservative guard for other configurations', () => {
    expect(asrWorkSeconds(300, 'cuda:0', card('A10'))).toBeCloseTo(5 + 600 / 65.0804);
    expect(asrWorkSeconds(21600, 'cuda:0', card('L20'))).toBeCloseTo(5 + 43200 / 85.4278);
    expect(asrWorkSeconds(21600, 'cuda:0', card('T4', 8))).toBeCloseTo(5 + 43200 / 24.0074);
    expect(asrWorkSeconds(21600, 'cuda:0', card('G59'))).toBe(2165);
    expect(asrWorkSeconds(21600, 'cuda:0', card('L20', 8))).toBe(2165);
  });

  it('accounts for candidate startup, two real lanes, expiring pods and a small burst', () => {
    const slow = inventory(card('T4', 8));
    const mixed = inventory(card('T4', 8), card('L20'), card('A10'));
    expect(needsExtraCompute(jobs(1, 300), [slot(160)], false, now, slow)).toBe(false);
    expect(needsExtraCompute(jobs(1, 300), [slot(160)], false, now, mixed)).toBe(true);
    expect(needsExtraCompute(jobs(1, 300), [slot(160)], false, now, inventory(card('A10')))).toBe(true);
    expect(needsExtraCompute(jobs(2, 300), [slot(120)], false, now, mixed)).toBe(true);
    expect(needsExtraCompute(jobs(1, 300), [slot(120)], false, now, mixed)).toBe(false);
    expect(needsExtraCompute(jobs(8, 300), [slot(5), slot(5)], false, now, mixed)).toBe(false);
    expect(needsExtraCompute(jobs(1, 7200), [slot(10, card('T4', 8))], false, now, mixed)).toBe(false);
    expect(needsExtraCompute(jobs(1, 7200), [{ ...slot(10), expiresIn: 400 }], false, now, mixed)).toBe(true);
    expect(needsExtraCompute(jobs(1, 7200), [{ ...slot(10), expiresIn: 400 }], false, now,
      { ...mixed, lifetimeSeconds: 700 })).toBe(false);
  });

  it('respects world CPU reservations without adding world work to ACS demand', async () => {
    let personal = false, world = 1;
    const assignment = vi.fn(), allocation = vi.fn();
    const connect = async () => ({
      async query(statement: string | { text: string }) {
        const sql = typeof statement === 'string' ? statement : statement.text;
        if (sql.includes('pg_try_advisory')) return { rows: [{ acquired: true }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
        if (personal && sql.includes('SELECT t.id AS task_id') &&
            (!sql.includes('AND j.gpu_enqueued_at') || sql.includes('AND j.gpu_audio_seconds<='))) {
          return { rows: jobs(1, 30) };
        }
        if (sql.includes('FROM public.funasr_ack_node_pools')) {
          return { rows: [{ readyAt: new Date(), maxConcurrency: 2, desiredOperation: null, removal: [] }] };
        }
        if (sql.includes('FROM public.world_ingest_items')) return { rows: [{ active: world, queued: 0 }] };
        if (sql.includes('FOR UPDATE OF t,j')) assignment();
        if (sql.includes('INSERT INTO funasr_allocations')) allocation();
        if (sql.includes('AS cooling')) return { rows: [{ active: false, count: 0, starting: false, cooling: false }] };
        return { rows: [], rowCount: 0 };
      },
      on: vi.fn(), off: vi.fn(), release: vi.fn(),
    });
    const database = { connect } as unknown as pg.Pool;
    const settings = { provider: 'ack-cpu' as const, baseUrl: 'http://funasr.test', startupTimeoutMs: 60_000,
      regionId: 'test', clusterId: 'cluster', nodePoolId: 'pool', submissionConcurrency: 1 };
    const store = new FunAsrNodePoolStore(database, settings, true, 600_000, true);
    const pool = new AcsFunAsrPool(database, { start: vi.fn(), status: vi.fn(), release: vi.fn() },
      { maxPods: 1, idleMs: 10_000, waitMs: 600_000, taskTimeoutMs: 1_800_000, ack: { store, settings } });
    expect(await pool.collect()).toBe('standby');
    personal = true;
    pool.wake();
    expect(await pool.collect()).toBe('active');
    expect(assignment).not.toHaveBeenCalled();
    expect(allocation).not.toHaveBeenCalled();
    world = 0;
    await pool.collect();
    expect(assignment).toHaveBeenCalledOnce();
  });

  it.each(['ready', 'busy', 'starting'])('uses Tianlai only for unassigned jobs when the GPU is %s', async state => {
    const assigned: string[] = [];
    const url = 'http://funasr.test';
    const job = { task_id: 'asset', gpu_audio_seconds: 180, fresh_asset: true, gpu_recovered_at: null,
      created_at: new Date(), gpu_enqueued_at: new Date() };
    const connect = async () => ({
      async query(statement: string | { text: string }, values?: string[]) {
        const sql = typeof statement === 'string' ? statement : statement.text;
        if (sql.includes('pg_try_advisory')) return { rows: [{ acquired: true }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
        if (sql.includes('SELECT id,state,gpu_url')) return { rows: [{ id: 'allocation', state: 'active', gpu_url: url,
          gpu_slots: 1, gpu_ready_at: new Date(), gpu_expires_at: null, gpu_best_effort: true, compute_device: 'cuda:0' }] };
        if (sql.includes('SELECT t.id AS task_id')) return { rows: sql.includes('j.gpu_enqueued_at<=') ||
          sql.includes('j.gpu_audio_seconds>') ? [] : [job] };
        if (sql.includes('SELECT allocation_id,gpu_audio_seconds')) return { rows: state === 'busy' ? [
          { allocation_id: 'allocation', gpu_audio_seconds: 7200, gpu_accepted_at: new Date() },
        ] : [] };
        if (sql.includes('FOR UPDATE OF t,j')) return { rowCount: 1 };
        if (sql.includes('SET allocation_id=$2,base_url=$3')) assigned.push(values![2]!);
        return { rows: [], rowCount: 1 };
      },
      on: vi.fn(), off: vi.fn(), release: vi.fn(),
    });
    const pool = new AcsFunAsrPool({ connect } as unknown as pg.Pool, {
      start: vi.fn(), release: vi.fn(), status: async () => state === 'starting' ? { state: 'starting' }
        : { state: 'ready', baseUrl: url, slots: 1, bestEffort: true, device: 'cuda:0' },
    }, { maxPods: 1, idleMs: 10_000, waitMs: 600_000, taskTimeoutMs: 1_800_000, tianlai: true });
    await pool.collect();
    expect(assigned).toEqual([state === 'ready' ? url : 'https://asr.tencentcloudapi.com']);
  });

  it('leaves standby when a different Worker wakes the shared pool and keeps observing live capacity', async () => {
    let token: string | null = null;
    let live = false;
    const connect = vi.fn(async () => ({
      async query(statement: string | { text: string }) {
        const sql = typeof statement === 'string' ? statement : statement.text;
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
        if (sql.includes('SELECT id,state,gpu_url') && live) return { rows: [{ id: 'allocation', state: 'active', gpu_url: 'http://example.test', gpu_ready_at: null }] };
        return { rows: [] };
      },
      on: vi.fn(), off: vi.fn(), release: vi.fn(),
    }));
    const status = vi.fn(async () => ({state: 'starting' as const}));
    const pool = new AcsFunAsrPool({ connect } as unknown as pg.Pool, { start: vi.fn(), status, release: vi.fn() },
      { maxPods: 1, idleMs: 10_000, waitMs: 600_000, taskTimeoutMs: 1_800_000 }, undefined,
      { readGpuDemand: async () => token, publishGpuDemand: async () => undefined });
    expect(await pool.collect()).toBe('standby');
    await pool.collect(); // Observe the initial token before another Worker signals demand.
    token = 'other-worker';
    live = true;
    expect(await pool.collect()).toBe('active');
    expect(await pool.collect()).toBe('active');
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('uses a Redis hint for early wake and still scans PostgreSQL if the hint is lost', async () => {
    let clock = now;
    const time = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const connect = vi.fn(async () => ({
      async query(statement: string | { text: string }) {
        const sql = typeof statement === 'string' ? statement : statement.text;
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
        return { rows: [] };
      },
      on: vi.fn(), off: vi.fn(), release: vi.fn(),
    }));
    let token: string | null | undefined = null;
    const cache = { readGpuDemand: vi.fn(async () => token), publishGpuDemand: vi.fn(async () => undefined) };
    const pool = new AcsFunAsrPool({ connect } as unknown as pg.Pool, {
      start: vi.fn(), status: vi.fn(), release: vi.fn(),
    }, { maxPods: 1, idleMs: 10_000, waitMs: 600_000, taskTimeoutMs: 1_800_000 }, undefined, cache);
    try {
      await pool.collect();
      await pool.collect();
      await pool.collect();
      const beforeHint = connect.mock.calls.length;
      await pool.collect();
      expect(connect).toHaveBeenCalledTimes(beforeHint);
      token = 'new-postgres-work';
      await pool.collect();
      expect(connect).toHaveBeenCalledTimes(beforeHint + 1);
      token = undefined;
      clock += 59_999;
      await pool.collect();
      expect(connect).toHaveBeenCalledTimes(beforeHint + 1);
      clock += 1;
      await pool.collect();
      expect(connect).toHaveBeenCalledTimes(beforeHint + 2);
      pool.wake();
      await pool.collect();
      expect(connect).toHaveBeenCalledTimes(beforeHint + 3);
    } finally {
      time.mockRestore();
    }
  });
});
