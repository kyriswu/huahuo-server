import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const businessRoles = [{ key: 'operator', name: '普通管理员' }, { key: 'superadmin', name: '超级管理员' }] as const;
export type BusinessRole = typeof businessRoles[number]['key'];
export interface FeishuSubject { openId: string; tenantKey: string }

function knownRole(key: unknown): key is BusinessRole {
  return businessRoles.some(role => role.key === key);
}

export function catalogAuthorized(config: FeishuLoginConfig, client: string, headers: Headers) {
  if (headers.get('x-auth-client') !== client || headers.get('x-auth-environment') !== config.environment) return false;
  const expected = 'Bearer ' + createHmac('sha256', config.token).update('huahuo-auth/role-catalog/v1').digest('base64url');
  const actual = Buffer.from(headers.get('authorization') ?? '');
  return actual.length === expected.length && timingSafeEqual(actual, Buffer.from(expected));
}

export interface FeishuIdentity {
  openId: string;
  name: string;
  tenantKey: string;
  roleKey: BusinessRole;
  method: 'oauth';
  environment: string;
}

export interface FeishuLoginConfig {
  service: string;
  publicOrigin: string;
  appOrigin: string;
  token: string;
  environment: string;
}

const opaque = /^[A-Za-z0-9_-]{43}$/;

function configuredOrigin(value: string | undefined, internal = false, development = false) {
  const u = new URL(value || 'invalid:');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  const cluster = /^huahuo-auth(?:\.[a-z0-9-]+\.svc(?:\.cluster\.local)?)?$/.test(u.hostname);
  if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && (local || (internal && cluster) || development)))
    || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw new Error('Invalid Feishu login origin');
  return u.origin;
}

export function feishuLoginConfig(env: Record<string, string | undefined>, appOrigin?: string): FeishuLoginConfig | undefined {
  const values = [env.HUAHUO_AUTH_URL, env.HUAHUO_AUTH_PUBLIC_ORIGIN, env.HUAHUO_AUTH_CLIENT_SECRET, env.HUAHUO_AUTH_ENVIRONMENT];
  if (values.every(v => !v)) return;
  const token = env.HUAHUO_AUTH_CLIENT_SECRET || '', environment = env.HUAHUO_AUTH_ENVIRONMENT || '';
  if (token.length < 32 || !/^[A-Za-z0-9_-]{1,128}$/.test(environment)) throw new Error('Invalid Feishu login client configuration');
  return { service: configuredOrigin(env.HUAHUO_AUTH_URL, true), publicOrigin: configuredOrigin(env.HUAHUO_AUTH_PUBLIC_ORIGIN),
    appOrigin: configuredOrigin(appOrigin, false, environment === 'development'), token, environment };
}

export class FeishuLoginError extends Error {
  constructor(readonly status: number) { super('Feishu login could not be completed'); }
}

async function post(config: FeishuLoginConfig, client: string, path: string, body: object) {
  try {
    const response = await fetch(config.service + '/v1/' + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.token,
        'X-Auth-Client': client, 'X-Auth-Environment': config.environment }, body: JSON.stringify(body),
    });
    if (!response.ok) {
      if (response.status === 403 && (path === 'access' || path === 'redeem')) throw new FeishuLoginError(403);
      if (response.status === 401 && path === 'redeem') throw new FeishuLoginError(401);
      throw new FeishuLoginError(response.status === 429 ? 429 : 503);
    }
    return await response.json();
  } catch (e) {
    if (e instanceof FeishuLoginError) throw e;
    throw new FeishuLoginError(503);
  }
}

export async function currentBusinessRole(config: FeishuLoginConfig, client: string, subject: FeishuSubject): Promise<BusinessRole> {
  const result = await post(config, client, 'access', { tenantKey: subject.tenantKey, openId: subject.openId });
  if (result?.environment !== config.environment) throw new FeishuLoginError(503);
  if (!knownRole(result.roleKey)) throw new FeishuLoginError(403);
  return result.roleKey;
}

function cookieName(client: string) { return 'hh_feishu_' + client.replaceAll('-', '_'); }
export function flowCookie(config: FeishuLoginConfig, client: string, path: string, verifier = '') {
  return `${cookieName(client)}=${verifier}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${verifier ? 600 : 0}${config.appOrigin.startsWith('https:') ? '; Secure' : ''}`;
}

export async function startFeishuLogin(config: FeishuLoginConfig, client: string, callbackPath: string) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const body: { challenge: string; callback?: string } = { challenge };
  if (config.environment === 'development') body.callback = config.appOrigin + callbackPath;
  const result = await post(config, client, 'flows', body);
  if (typeof result?.flow !== 'string' || !opaque.test(result.flow)) throw new FeishuLoginError(503);
  return { location: config.publicOrigin + '/login?flow=' + result.flow, cookie: flowCookie(config, client, callbackPath, verifier) };
}

export async function redeemFeishuLogin(config: FeishuLoginConfig, client: string, cookies: string, ticket: unknown): Promise<FeishuIdentity> {
  const prefix = cookieName(client) + '=';
  const entries = cookies.split(';').map(c => c.trim()).filter(c => c.startsWith(prefix));
  const verifier = entries[0]?.slice(prefix.length) ?? '';
  if (entries.length !== 1 || !opaque.test(verifier) || typeof ticket !== 'string' || !opaque.test(ticket)) throw new FeishuLoginError(401);
  const i = await post(config, client, 'redeem', { verifier, ticket });
  if (typeof i?.openId !== 'string' || !/^ou_[A-Za-z0-9_-]{1,120}$/.test(i.openId) || typeof i.tenantKey !== 'string'
    || !/^[A-Za-z0-9_-]{1,128}$/.test(i.tenantKey) || typeof i.name !== 'string' || !i.name.trim() || [...i.name].length > 256
    || /\p{Cc}/u.test(i.name) || i.method !== 'oauth' || i.environment !== config.environment) throw new FeishuLoginError(503);
  if (!knownRole(i.roleKey)) throw new FeishuLoginError(403);
  return { roleKey: i.roleKey, openId: i.openId, tenantKey: i.tenantKey, name: i.name, method: i.method, environment: i.environment };
}
