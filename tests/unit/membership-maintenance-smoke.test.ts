import { describe, expect, it } from 'vitest';
// @ts-expect-error The standalone host script has no TypeScript declarations.
import { membershipSmoke } from '../../deploy/k8s/membership-maintenance-smoke.mjs';

describe('dedicated membership maintenance smoke', () => {
  const user = '11111111-1111-4111-8111-111111111111';
  const admin = '22222222-2222-4222-8222-222222222222';
  const env = { SMOKE_ACCESS_TOKEN: 'fixture.access.token', SMOKE_USER_ID: user, SMOKE_ADMIN_ID: admin,
    SMOKE_ADMIN_SESSION: 'fixture_session_token_only_0123456789' };
  it.each(['preflight', 'verify'] as const)('checks the restricted accounts and runs the expected %s requests', async mode => {
    const code = '7K4MR9X3P6QT';
    const replies = [
      { user: { userId: user } }, { admin: { adminId: admin, role: 'superadmin' }, csrfToken: 'fixture_csrf_token' },
      { items: [], total: 0 }, { count: 1 }, { items: [{ redemptionCode: code, grantDays: 1, redeemed: false }], total: 1 },
      { grantId: user, levelCode: 'pro', startsAt: '2026-12-10T00:00:00Z', expiresAt: '2026-12-11T00:00:00Z' },
      { items: [{ redemptionCode: code, redeemed: true }], total: 1 },
    ];
    const writes: object[] = [];
    await expect(membershipSmoke(mode, env, async (url: string, options: RequestInit) => {
      const target = new URL(url);
      expect(target.origin).toBe('https://test-api.hzkeyouxiang.cn');
      if (target.pathname.startsWith('/admin/')) {
        expect(new Headers(options.headers).get('origin')).toBe(target.origin);
      }
      expect(options.redirect).toBe('error');
      if (options.method === 'POST') writes.push(JSON.parse(String(options.body)));
      return Response.json({ success: true, data: replies.shift() });
    })).resolves.toBeUndefined();
    expect(writes).toEqual(mode === 'preflight' ? [] : [{ count: 1, grantDays: 1 }, { redemptionCode: code }]);
  });
});
