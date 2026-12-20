import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { AcsFunAsrPool } from '../../src/modules/funasr/gpu-pool.js';
import { asrWorkSeconds, needsExtraCompute } from '../../src/modules/funasr/gpu-schedule.js';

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
    expect(needsExtraCompute(jobs(1, 7200), [...gpu(450), { device: 'cpu', availableIn: 0 }], false, now)).toBe(true);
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
