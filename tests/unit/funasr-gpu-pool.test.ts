import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { AcsFunAsrPool } from '../../src/modules/funasr/gpu-pool.js';
import { needsExtraGpu } from '../../src/modules/funasr/gpu-schedule.js';

const now = Date.parse('2026-12-13T00:00:00Z');

describe('ACS pool decisions', () => {
  const jobs = (count: number, seconds: number | null, age = 20) => Array.from({ length: count }, (_, i) => ({
    task_id: String(i), created_at: new Date(now - age * 1000), gpu_enqueued_at: new Date(now - age * 1000), gpu_audio_seconds: seconds,
  }));

  it('uses hot slots first and adds capacity only when it substantially helps queued work', () => {
    expect(needsExtraGpu(jobs(6, 150), [0, 0], false, now)).toBe(false);
    expect(needsExtraGpu(jobs(1, 36), [400, 0], false, now)).toBe(false);
    expect(needsExtraGpu(jobs(1, 36, 14), [400, 400], false, now)).toBe(false);
    expect(needsExtraGpu(jobs(1, 36), [400, 400], false, now)).toBe(true);
    expect(needsExtraGpu(jobs(1, null), [400, 400], false, now)).toBe(true);
    expect(needsExtraGpu(jobs(12, 1800), [0, 0], false, now)).toBe(true);
    expect(needsExtraGpu([], [400, 400], false, now)).toBe(false);
    expect(needsExtraGpu(jobs(1, 1800, 120), [30, 30], true, now)).toBe(true);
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
    }, { maxPods: 1, idleMs: 10_000, waitMs: 600_000, taskTimeoutMs: 1_800_000, ackFallback: false }, undefined, cache);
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
