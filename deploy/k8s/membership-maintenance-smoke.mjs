import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const api = 'https://test-api.hzkeyouxiang.cn';
const admin = 'https://test-admin.hzkeyouxiang.cn';
const codes = '/admin/api/v1/redemption-codes';
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const require = condition => { if (!condition) throw Error('MEMBERSHIP_MAINTENANCE_SMOKE_FAILED'); };

export async function membershipSmoke(mode, env = process.env, send = fetch) {
  require(['preflight', 'verify'].includes(mode));
  const { SMOKE_ACCESS_TOKEN: token, SMOKE_USER_ID: user, SMOKE_ADMIN_SESSION: session, SMOKE_ADMIN_ID: administrator } = env;
  require(typeof token === 'string' && token.length <= 8192 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
    && typeof session === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(session) && uuid(user) && uuid(administrator));
  const apiHeaders = { authorization: `Bearer ${token}` };
  const adminHeaders = { cookie: `hh_admin_session=${session}`, origin: admin };
  async function request(base, path, headers, payload) {
    const response = await send(base + path, {
      headers: payload ? { ...headers, 'content-type': 'application/json' } : headers,
      method: payload ? 'POST' : 'GET', body: payload ? JSON.stringify(payload) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    require(response.status === 200 && response.body);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      require(bytes <= 65536);
      chunks.push(Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    require(body.success === true && body.data && typeof body.data === 'object');
    return body.data;
  }

  const me = await request(api, '/api/v1/me/status', apiHeaders);
  require(me.user?.userId === user);
  const operator = await request(admin, '/admin/api/v1/me', adminHeaders);
  require(operator.admin?.adminId === administrator && operator.admin?.role === 'superadmin'
    && typeof operator.csrfToken === 'string' && /^[A-Za-z0-9_-]{16,256}$/.test(operator.csrfToken));
  if (mode === 'preflight') return;

  const list = () => request(admin, `${codes}?page=1&pageSize=20`, adminHeaders);
  const before = await list();
  const issued = await request(admin, codes, { ...adminHeaders, 'x-csrf-token': operator.csrfToken,
    'x-idempotency-key': randomUUID() }, { count: 1, grantDays: 1 });
  const after = await list();
  require(issued.count === 1 && Array.isArray(before.items) && Array.isArray(after.items) && after.total === before.total + 1);
  const previous = new Set(before.items.map(item => item.redemptionCode));
  const newCodes = after.items.filter(item => !previous.has(item.redemptionCode));
  const code = newCodes[0];
  require(newCodes.length === 1 && code.redeemed === false && code.grantDays === 1 && /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/.test(code.redemptionCode));
  const receipt = await request(api, '/api/v1/membership/redemptions', apiHeaders, { redemptionCode: code.redemptionCode });
  const confirmed = await list();
  require(uuid(receipt.grantId) && receipt.levelCode === 'pro' && Date.parse(receipt.expiresAt) - Date.parse(receipt.startsAt) === 86400000
    && confirmed.items.some(item => item.redemptionCode === code.redemptionCode && item.redeemed === true));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await membershipSmoke(process.argv[2]);
    console.log('MEMBERSHIP_MAINTENANCE_SMOKE_PASSED');
  } catch {
    console.error('MEMBERSHIP_MAINTENANCE_SMOKE_FAILED');
    process.exitCode = 1;
  }
}
