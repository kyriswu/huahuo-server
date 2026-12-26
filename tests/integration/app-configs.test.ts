import { randomUUID } from 'node:crypto';
import OSS from 'ali-oss';
import { Redis } from 'ioredis';
import { releaseCachePrefix } from '../../src/lib/cache-namespace.js';
import { PgEvents } from '../../src/lib/pg-events.js';
import { HomeModules } from '../../src/modules/app-configs/home-modules.js';
import { AppConfigs } from '../../src/modules/app-configs/service.js';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { saveConfigRecords } from '../../admin-ui/src/config-api.js';
import { buildAdminServer } from '../../src/apps/admin.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const databaseUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!databaseUrl || !/^\/huahuo_test_[a-z0-9_]+$/.test(new URL(databaseUrl).pathname)) {
  throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: databaseUrl });
const pool = poolFor(migrator);
const adminId = randomUUID();
const origin = 'http://admin.test';
const appPath = '/api/v1/public/app-config',
  adminPath = '/admin/api/v1/app-configs';
const testKeys = new Set<string>();
const templateIds = new Set<string>();
let apiConfig: ReturnType<typeof loadTestConfig>;
let api: Awaited<ReturnType<typeof buildApiServer>>;
let admin: Awaited<ReturnType<typeof buildAdminServer>>;
let auth: Record<string, string>;

beforeAll(async () => {
  await migrate(migrator);
  const env = {
    ...process.env,
    ...testJwtEnv,
    LOG_LEVEL: 'silent',
    APP_TOKEN_SECRET: 'app-test-'.repeat(8),
    ADMIN_SESSION_SECRET: 'admin-test-'.repeat(8),
    APP_PUBLIC_BASE_URL: 'http://api.test',
    ADMIN_PUBLIC_BASE_URL: origin,
    STORAGE_DRIVER: 'aliyun-oss',
    STORAGE_ALIYUN_OSS_BUCKET: 'fixture-app-configs',
    STORAGE_ALIYUN_OSS_KEY_PREFIX: 'huahuo',
    STORAGE_ALIYUN_OSS_ENDPOINT: 'https://oss-cn-beijing.aliyuncs.com',
    ALIYUN_RAM_ACCESS_KEY_ID: 'fixture-id',
    ALIYUN_RAM_ACCESS_KEY_SECRET: 'fixture-secret',
  };
  apiConfig = loadTestConfig('api-server', { ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL });
  api = await buildApiServer({ config: apiConfig });
  admin = await buildAdminServer({
    config: loadTestConfig('admin', { ...env, DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL }),
  });
  const username = 'app-config-' + adminId,
    password = 'isolated-config-operator';
  await pool.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,'operator')", [
    adminId,
    username,
    await hashPassword(password),
  ]);
  const login = await admin.inject({
    method: 'POST',
    url: '/admin/api/v1/login',
    headers: { origin },
    payload: { username, password },
  });
  expect(login.statusCode, login.body).toBe(200);
  auth = {
    origin,
    cookie: String(login.headers['set-cookie']).split(';')[0]!,
    'x-csrf-token': login.json().data.csrfToken,
  };
}, 20_000);

afterAll(async () => {
  try {
    await Promise.all([api?.close(), admin?.close()]);
    await pool.query('DELETE FROM admin_sessions WHERE admin_id=$1', [adminId]);
    await pool.query('DELETE FROM admin_audit_events WHERE admin_id=$1', [adminId]);
    await pool.query('DELETE FROM admin_users WHERE id=$1', [adminId]);
  } finally {
    await pool.end();
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await pool.query('DELETE FROM app_config_items WHERE config_key = ANY($1::text[])', [[...testKeys]]);
  await pool.query('DELETE FROM app_configs WHERE key = ANY($1::text[])', [[...testKeys]]);
  await pool.query('DELETE FROM app_config_templates WHERE id = ANY($1::uuid[])', [[...templateIds]]);
  testKeys.clear();
  templateIds.clear();
});

it('removes the dedicated banner routes and their OpenAPI entry', async () => {
  const oldPath = '/api/v1/home/banners';
  const response = await api.inject(oldPath);
  expect(response.statusCode, response.body).toBe(404);
  expect(response.json().error.code).toBe('NOT_FOUND');
  expect(api.swagger().paths?.[oldPath]).toBeUndefined();
  expect(api.swagger().paths?.['/api/v1/app-config/{key}']?.get).toBeDefined();

  const path = '/admin/api/v1/home-banners';
  for (const method of ['GET', 'PUT', 'DELETE'] as const) {
    const url = method === 'GET' ? path : path + '/' + randomUUID();
    const result = await admin.inject({ method, url, headers: auth });
    expect(result.statusCode, result.body).toBe(404);
  }
});

async function scalarTemplate(component = 'json', publishable = true) {
  const response = await admin.inject({
    method: 'PUT',
    url: '/admin/api/v1/app-config-templates/t_' + randomUUID(),
    headers: auth,
    payload: {
      name: '单值',
      revision: 0,
      definition: {
        mode: 'scalar',
        sortable: false,
        publishable,
        fields: [{ key: 'content', label: '内容', component }],
      },
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  const id = response.json().data.id as string;
  templateIds.add(id);
  return id;
}

function bind(key: string, templateId: string, extra: object = {}, headers = auth) {
  testKeys.add(key);
  return admin.inject({
    method: 'POST',
    url: adminPath + '/' + encodeURIComponent(key) + '/template',
    headers,
    payload: { label: '仅后台可见的名称', accessScope: 'public', templateId, templateRevision: 1, ...extra },
  });
}

function saveValue(key: string, content: unknown, revision: number, headers = auth) {
  return admin.inject({
    method: 'PUT',
    url: adminPath + '/' + key + '/records',
    headers,
    payload: { revision, templateRevision: 1, rows: [{ id: randomUUID(), enabled: true, data: { content } }] },
  });
}

async function publish(key: string, templateId: string, value: unknown) {
  const response = await bind(key, templateId);
  expect(response.statusCode, response.body).toBe(200);
  return saveValue(key, value, response.json().data.revision);
}

function multipartFixture(key: string, filename: string) {
  const rowId = randomUUID();
  const url = adminPath + '/' + key + '/uploads';
  const begin = vi.spyOn(OSS.prototype, 'initMultipartUpload').mockResolvedValue({ uploadId: 'test-upload' });
  const part = vi.spyOn(OSS.prototype, 'uploadPart').mockResolvedValue({ etag: '"0123456789abcdef0123456789abcdef"' });
  const finish = vi.spyOn(OSS.prototype, 'completeMultipartUpload').mockResolvedValue({});
  const abort = vi.spyOn(OSS.prototype, 'abortMultipartUpload').mockResolvedValue({});
  const start = (size: number, extra = {}, headers = auth) => admin.inject({
    method: 'POST', url, headers,
    payload: { revision: 1, templateRevision: 1, rowId, fieldKey: 'content', filename, size, ...extra },
  });
  const send = (ticket: string, payload: Buffer, headers = auth) => admin.inject({
    method: 'PUT', url, headers: { ...headers, 'content-type': 'application/octet-stream', 'x-upload-ticket': ticket },
    payload,
  });
  const cancel = (ticket: string) => admin.inject({ method: 'DELETE', url, headers: auth, payload: { ticket } });
  const save = (uploadTicket: string, id = rowId) => admin.inject({
    method: 'PUT', url: adminPath + '/' + key + '/records', headers: auth,
    payload: { revision: 1, templateRevision: 1, rows: [{ id, enabled: true, data: { content: { uploadTicket } } }] },
  });
  return { begin, part, finish, abort, start, send, cancel, save };
}

it('saves exactly 200 MiB in bounded parts and rejects larger files before any OSS request', async () => {
  const key = 'largeDownload';
  const { start, send, save, begin, part, finish } = multipartFixture(key, 'large.mp4');
  const size = 200 * 1024 * 1024;
  expect((await bind(key, await scalarTemplate('file'))).statusCode).toBe(200);
  expect((await start(size + 1)).statusCode).toBe(413);
  expect((await start(0)).statusCode).toBe(400);
  expect((await start(size, {}, {})).statusCode).toBe(401);
  expect((await start(size, {}, { ...auth, 'x-csrf-token': 'invalid' })).statusCode).toBe(403);
  expect((await start(size, { templateRevision: 2 })).statusCode).toBe(409);
  const response = await start(size);
  expect(response.statusCode, response.body).toBe(200);
  const { partBytes, ticket } = response.json().data;
  expect(partBytes).toBe(4 * 1024 * 1024);
  const chunk = Buffer.alloc(partBytes);
  expect((await send(ticket, Buffer.alloc(1))).statusCode).toBe(400);
  expect((await send(ticket, Buffer.alloc(partBytes + 1))).statusCode).toBe(413);
  expect((await send(ticket + 'invalid', chunk)).statusCode).toBe(400);
  expect(begin).not.toHaveBeenCalled();
  let next = ticket;
  let sent = 0;
  for (let i = 1; i <= 50; i++) {
    chunk[0] = i;
    const result = await send(next, chunk);
    expect(result.statusCode, result.body).toBe(200);
    next = result.json().data.ticket;
    const call = part.mock.calls[0]!;
    expect(call[2]).toBe(i);
    expect((call[3] as Buffer)[0]).toBe(i);
    expect(call[4]).toBe(0);
    sent += Number(call[5]);
    part.mockClear();
    if (i === 1) expect((await save(next)).statusCode).toBe(400);
  }
  expect(sent).toBe(size);
  expect((await send(next, Buffer.alloc(1))).statusCode).toBe(400);
  expect((await save(next, randomUUID())).statusCode).toBe(400);
  expect((await api.inject(appPath + '/' + key)).statusCode).toBe(404);
  expect(finish).not.toHaveBeenCalled();
  const saved = await save(next);
  expect(saved.statusCode, saved.body).toBe(200);
  expect(finish).toHaveBeenCalledTimes(1);
  expect(finish.mock.calls[0]![2]).toHaveLength(50);
  const url = saved.json().data.value;
  expect(url).toMatch(/\.mp4$/);
  expect(saved.json().data.rows[0].ossUrls.content).toBe(
    'https://fixture-app-configs.oss-cn-beijing.aliyuncs.com/' + finish.mock.calls[0]![0]
  );
  expect((await api.inject(appPath + '/' + key)).json().data).toEqual({ [key]: url });
  expect((await api.inject(new URL(url).pathname)).statusCode).toBe(302);
  expect((await save(next)).statusCode).toBe(409);
}, 30_000);

it('checks the actual image header and full WebP size, aborts failed parts and keeps the previous revision', async () => {
  const key = 'largeImage';
  const { start, send, save, cancel, part, begin, finish, abort } = multipartFixture(key, '图标.webp');
  expect((await bind(key, await scalarTemplate('image'))).statusCode).toBe(200);
  const size = 6 * 1024 * 1024;
  const { ticket, partBytes } = (await start(size)).json().data;
  const first = Buffer.alloc(partBytes);
  first.write('RIFF');
  first.writeUInt32LE(partBytes - 8, 4);
  first.write('WEBPVP8X', 8);
  expect((await send(ticket, first)).statusCode).toBe(400);
  expect(begin).not.toHaveBeenCalled();
  first.writeUInt32LE(size - 8, 4);
  const next = async () => (await send(ticket, first)).json().data.ticket;
  const cancelled = await next();
  expect((await cancel(cancelled)).statusCode).toBe(200);
  expect(abort).toHaveBeenCalledTimes(1);
  expect(begin.mock.calls[0]![1]).toMatchObject({ mime: 'image/webp' });
  const last = Buffer.alloc(size - partBytes);
  const failed = await next();
  part.mockRejectedValueOnce(new Error('OSS failure'));
  expect((await send(failed, last)).statusCode).toBe(502);
  expect(abort).toHaveBeenCalledTimes(2);
  const complete = (await send(await next(), last)).json().data.ticket;
  finish.mockRejectedValueOnce(new Error('OSS failure'));
  expect((await save(complete)).statusCode).toBe(502);
  const read = await admin.inject({ url: adminPath + '/' + key + '/records', headers: auth });
  expect(read.json().data).toMatchObject({ revision: 1, published: false, rows: [] });
});

it('sends browser File slices, cleans up on cancellation, and can save the same file again', async () => {
  const key = 'browserUpload';
  const { abort, finish, part } = multipartFixture(key, 'guide.pdf');
  expect((await bind(key, await scalarTemplate('file'))).statusCode).toBe(200);
  // Connect the UI request helper to the authenticated admin app, without browser or cloud I/O.
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    const body = options.body;
    const response = await admin.inject({
      method: options.method as 'POST' | 'PUT' | 'DELETE', url,
      headers: { origin, cookie: auth.cookie, ...options.headers as Record<string, string> },
      payload: body instanceof Blob ? Buffer.from(await body.arrayBuffer()) : String(body),
    });
    return new Response(response.body, { status: response.statusCode });
  });
  try {
    const id = randomUUID();
    const file = new File([new Uint8Array(5 * 1024 * 1024), 'x'], 'guide.pdf');
    const session = { csrfToken: auth['x-csrf-token']!, onSessionExpired: vi.fn() };
    const controller = new AbortController();
    const save = (signal: AbortSignal, progress: (message: string) => void) => saveConfigRecords(
      key, session, { revision: 1, templateRevision: 1 }, [{ id, enabled: true, data: {} }],
      { id, files: new Map([['content', file]]) }, progress, signal
    );
    await expect(save(controller.signal, message => {
      if (message.endsWith('79%')) controller.abort();
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(abort).toHaveBeenCalledTimes(1);
    expect(finish).not.toHaveBeenCalled();
    part.mockClear();
    const progress = vi.fn();
    await expect(save(new AbortController().signal, progress)).resolves.toMatchObject({ revision: 2, published: true });
    expect(progress).toHaveBeenCalledWith(expect.stringContaining('100%'));
    expect(part.mock.calls.map(call => call[5])).toEqual([4 * 1024 * 1024, 1024 * 1024 + 1]);
    expect((part.mock.calls[1]![3] as Buffer).at(-1)).toBe('x'.charCodeAt(0));
    expect(finish).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps an explicit smaller field cap until a bound template raises it, up to 200 MiB', async () => {
  const key = 'customLimit';
  const url = '/admin/api/v1/app-config-templates/t_' + randomUUID();
  const update = (revision: number, maxSizeMB: number) => admin.inject({
    method: 'PUT', url, headers: auth, payload: {
      name: '附件', revision, definition: {
        mode: 'scalar', sortable: false, publishable: false,
        fields: [{ key: 'content', label: '附件', component: 'file', maxSizeMB, accept: ['pdf'] }],
      },
    },
  });
  const id = (await update(0, 5)).json().data.id;
  templateIds.add(id);
  expect((await bind(key, id)).statusCode).toBe(200);
  const { start } = multipartFixture(key, 'guide.pdf');
  expect((await start(5 * 1024 * 1024 + 1)).statusCode).toBe(413);
  expect((await start(100, { filename: 'file.exe' })).statusCode).toBe(400);
  expect((await update(1, 201)).statusCode).toBe(400);
  expect((await update(1, 200)).statusCode).toBe(200);
  expect((await update(2, 5)).statusCode).toBe(409);
  expect((await start(200 * 1024 * 1024, { templateRevision: 2 })).statusCode).toBe(200);
});

it('keeps authenticated image links stable while the config and unpublished previews stay protected', async () => {
  const key = 'signedImage';
  const templateId = await scalarTemplate('image');
  expect((await bind(key, templateId, { accessScope: 'authenticated' })).statusCode).toBe(200);
  const put = vi.spyOn(OSS.prototype, 'put').mockResolvedValue({});
  const file = { filename: '图片.jpg', fileBase64: Buffer.from('ffd8ffe00010', 'hex').toString('base64') };
  const result = await saveValue(key, file, 1);
  expect(result.statusCode, result.body).toBe(200);
  const first = 'https://fixture-app-configs.oss-cn-beijing.aliyuncs.com/' + put.mock.calls[0]![0];
  const url = adminPath + '/' + key + '/records';
  const read = await admin.inject({ url, headers: auth });
  for (const response of [result, read]) {
    const { rows, value } = response.json().data;
    expect(rows[0].ossUrls).toEqual({ content: first });
    expect(rows[0].data).toEqual({ content: expect.stringContaining('/public/app-config/files/' + key + '/') });
    expect(rows[0].previews).toEqual({});
    expect(value).toBe(rows[0].data.content);
    expect(new URL(value).search).toBe('');
  }
  const address = read.json().data.value;
  const path = new URL(address).pathname;
  const config = '/api/v1/app-config/' + key;
  expect((await admin.inject(url)).statusCode).toBe(401);
  expect((await api.inject(config)).statusCode).toBe(401);
  expect((await api.inject(appPath + '/' + key)).statusCode).toBe(404);
  expect((await api.inject(appPath + '?keys=' + key)).json().data).toEqual({});
  const userId = await insertFixtureUser(pool);
  try {
    const headers = fixtureScopeHeaders(await insertFixtureSession(pool, userId));
    const response = await api.inject({ url: config, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ [key]: address });
  } finally {
    await pool.query('DELETE FROM user_sessions WHERE user_id=$1', [userId]);
    await pool.query('DELETE FROM users WHERE id=$1', [userId]);
  }
  const redirect = await api.inject(path);
  expect(redirect.statusCode).toBe(302);
  expect(redirect.headers['cache-control']).toBe('no-store');
  const target = new URL(redirect.headers.location!);
  expect(target.origin + target.pathname).toBe(first);
  expect(target.searchParams.get('x-oss-expires')).toBe('300');
  expect(target.searchParams.has('x-oss-signature')).toBe(true);
  const { id, data } = read.json().data.rows[0];
  const toggle = (revision: number, enabled: boolean) => admin.inject({
    method: 'PUT', url, headers: auth, payload: { revision, rows: [{ id, data, enabled }] },
  });
  const hidden = await toggle(2, false);
  expect(hidden.statusCode).toBe(200);
  expect(hidden.json().data.value).toBeNull();
  expect(new URL(hidden.json().data.rows[0].previews.content).pathname).toBe(target.pathname);
  expect((await api.inject(path)).statusCode).toBe(404);
  expect((await toggle(3, true)).json().data.value).toBe(address);
  expect((await api.inject(path)).statusCode).toBe(302);
  const replaced = await saveValue(key, file, 4);
  expect(replaced.json().data.rows[0].ossUrls.content).not.toBe(first);
  expect((await api.inject(path)).statusCode).toBe(404);
  const stored = await pool.query('SELECT data FROM app_config_items WHERE config_key=$1', [key]);
  expect(stored.rows[0].data).toEqual(replaced.json().data.rows[0].data);
});

it('only serves files still visible in the published authenticated list after sorting, unlisting and deleting', async () => {
  const key = 'gatedFiles';
  const template = await admin.inject({
    method: 'PUT', headers: auth, url: '/admin/api/v1/app-config-templates/t_' + randomUUID(),
    payload: { name: '下载列表', revision: 0, definition: {
      mode: 'list', publishable: true, sortable: true, fields: [
        { key: 'title', label: '标题', component: 'input' },
        { key: 'download', label: '文件', component: 'file' },
        { key: 'internal', label: '内部图片', component: 'image', hidden: true },
      ],
    } },
  });
  expect(template.statusCode, template.body).toBe(200);
  const templateId = template.json().data.id;
  templateIds.add(templateId);
  expect((await bind(key, templateId, { accessScope: 'authenticated' })).statusCode).toBe(200);
  vi.spyOn(OSS.prototype, 'put').mockResolvedValue({});
  const url = adminPath + '/' + key;
  const save = (revision: number, rows: object[]) => admin.inject({
    method: 'PUT', headers: auth, url: url + '/records', payload: { revision, rows },
  });
  const uploaded = await save(1, [
    { id: randomUUID(), enabled: true, data: {
      title: '下载',
      download: { filename: 'guide.pdf', fileBase64: Buffer.from('document').toString('base64') },
      internal: { filename: 'note.jpg', fileBase64: Buffer.from('ffd8ffe00010', 'hex').toString('base64') },
    } },
    { id: randomUUID(), enabled: true, data: { title: '其他' } },
  ]);
  expect(uploaded.statusCode, uploaded.body).toBe(200);
  const { rows, value } = uploaded.json().data;
  const { id, data } = rows[0];
  const file = new URL(data.download);
  expect(file.search).toBe('');
  expect(value[0]).toEqual({ download: file.href, title: '下载' });
  expect((await api.inject(file.pathname)).statusCode).toBe(302);
  expect((await api.inject(new URL(data.internal).pathname)).statusCode).toBe(404);
  expect((await api.inject(file.pathname.replace(key, 'anotherKey'))).statusCode).toBe(404);
  const other = { id: rows[1].id, enabled: true, data: rows[1].data };
  const changed = { id, enabled: true, data: { ...data, title: '更新说明' } };
  const reordered = await save(2, [other, changed]);
  expect(reordered.json().data.value[1].download).toBe(file.href);
  expect((await api.inject(file.pathname)).statusCode).toBe(302);
  expect((await save(3, [other, { ...changed, enabled: false }])).json().data.value).toEqual([other.data]);
  expect((await api.inject(file.pathname)).statusCode).toBe(404);
  expect((await save(4, [other, changed])).statusCode).toBe(200);
  expect((await api.inject(file.pathname)).statusCode).toBe(302);
  expect((await admin.inject({ method: 'DELETE', url, headers: auth, payload: { expectedRevision: 5 } })).statusCode).toBe(200);
  expect((await api.inject(file.pathname)).statusCode).toBe(404);
});

it('uploads to a private bucket and redirects anonymously only to the file selected by the current config', async () => {
  const key = 'downloadGuide';
  const templateId = await scalarTemplate('file');
  expect((await bind(key, templateId)).statusCode).toBe(200);
  const put = vi
    .spyOn(OSS.prototype, 'put')
    .mockResolvedValue({} as Awaited<ReturnType<InstanceType<typeof OSS>['put']>>);
  const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const file = { filename: '使用说明.svg', fileBase64: bytes.toString('base64') };
  const submit = (upload: typeof file, headers = auth) => saveValue(key, upload, 1, headers);
  expect((await submit(file, {})).statusCode).toBe(401);
  expect((await submit(file, { ...auth, 'x-csrf-token': 'invalid' })).statusCode).toBe(403);
  expect((await submit({ ...file, fileBase64: '!!!' })).statusCode).toBe(400);
  expect(put).not.toHaveBeenCalled();

  const response = await submit(file);
  expect(response.statusCode, response.body).toBe(200);
  const object = expect.stringMatching(/^huahuo\/app-configs\/downloadGuide\/[a-f0-9-]+\.svg$/u);
  expect(put).toHaveBeenCalledExactlyOnceWith(
    object,
    bytes,
    expect.objectContaining({
      mime: 'application/octet-stream',
      headers: { 'Content-Disposition': "attachment; filename*=UTF-8''%E4%BD%BF%E7%94%A8%E8%AF%B4%E6%98%8E.svg" },
    })
  );
  const objectKey = String(put.mock.calls[0]![0]);
  const name = objectKey.split('/').at(-1)!;
  const route = appPath + '/files/' + key + '/' + name;
  const first = 'http://api.test' + route;
  expect(response.json().data).toMatchObject({ value: first, revision: 2 });
  expect(response.json().data.rows[0].ossUrls.content).toBe(
    'https://fixture-app-configs.oss-cn-beijing.aliyuncs.com/' + objectKey
  );
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: first });
  const redirect = await api.inject(route);
  expect(redirect.statusCode, redirect.body).toBe(302);
  expect(redirect.headers['cache-control']).toBe('no-store');
  const target = new URL(redirect.headers.location!);
  expect(target.origin).toBe('https://fixture-app-configs.oss-cn-beijing.aliyuncs.com');
  expect(target.pathname).toBe('/' + objectKey);
  expect(target.searchParams.get('x-oss-expires')).toBe('300');
  expect(target.searchParams.has('x-oss-signature')).toBe(true);
  expect((await api.inject(route.replace(key, 'otherKey'))).statusCode).toBe(404);
  expect((await api.inject(route.replace(name, randomUUID()))).statusCode).toBe(404);
  expect((await submit(file)).statusCode).toBe(409);
  expect(put).toHaveBeenCalledTimes(1);

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const replacement = { filename: 'guide.png', fileBase64: png };
  put.mockRejectedValueOnce(new Error('OSS_FAILURE'));
  expect((await saveValue(key, replacement, 2)).statusCode).toBe(502);
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: first });
  const replaced = await saveValue(key, replacement, 2);
  expect(replaced.statusCode, replaced.body).toBe(200);
  expect(put).toHaveBeenLastCalledWith(
    expect.stringMatching(/\.png$/u),
    Buffer.from(png, 'base64'),
    expect.objectContaining({
      mime: 'image/png',
      headers: { 'Content-Disposition': "inline; filename*=UTF-8''guide.png" },
    })
  );
  expect((await api.inject(route)).statusCode).toBe(404);
  const latestRoute = new URL(replaced.json().data.value).pathname;
  expect((await api.inject(latestRoute)).statusCode).toBe(302);
  const removed = await admin.inject({
    method: 'DELETE',
    url: adminPath + '/' + key,
    headers: auth,
    payload: { expectedRevision: 3 },
  });
  expect(removed.statusCode, removed.body).toBe(200);
  expect((await api.inject(latestRoute)).statusCode).toBe(404);
});

it('resolves file links in published JSON values regardless of field name, nesting, or saved origin', async () => {
  const key = 'firmwarePackage';
  const name = randomUUID() + '.bin';
  const route = `${appPath}/files/${key}/${name}`;
  const download = 'https://previous-api.test' + route;
  const manifest = { version: '1.2.3', packageFiles: [{ firmwareUrl: download }], update_content: 'Firmware update' };

  const templateId = await scalarTemplate();
  expect((await publish(key, templateId, manifest)).statusCode).toBe(200);
  expect((await api.inject(appPath)).json().data).toMatchObject({ [key]: manifest });
  const response = await api.inject(route);
  expect(response.statusCode, response.body).toBe(302);
  expect(new URL(response.headers.location!).pathname).toBe(`/huahuo/app-configs/${key}/${name}`);

  const otherKey = 'otherFirmwarePackage';
  expect((await publish(otherKey, templateId, { download })).statusCode).toBe(200);
  expect((await api.inject(route.replace(key, otherKey))).statusCode).toBe(404);
  expect((await saveValue(key, { notes: `Previous release: ${download}`, [download]: true }, 2)).statusCode).toBe(200);
  expect((await api.inject(route)).statusCode).toBe(404);
  await pool.query('UPDATE app_configs SET published=false, value=$2::jsonb WHERE key=$1', [
    key,
    JSON.stringify(manifest),
  ]);
  expect((await api.inject(route)).statusCode).toBe(404);
});

it('deletes a single config with CSRF, audit and revision checks, then permits safe key reuse', async () => {
  const key = 'removeMe',
    other = 'keepMe';
  const templateId = await scalarTemplate();
  expect((await publish(key, templateId, 'original')).statusCode).toBe(200);
  expect((await publish(other, templateId, null)).statusCode).toBe(200);
  const remove = (expectedRevision: number, headers: Record<string, string> = auth) =>
    admin.inject({
      method: 'DELETE',
      url: adminPath + '/' + key,
      headers,
      payload: { expectedRevision },
    });
  expect((await remove(2, {})).statusCode).toBe(401);
  expect((await remove(2, { ...auth, 'x-csrf-token': 'invalid' })).statusCode).toBe(403);
  expect((await remove(3)).statusCode).toBe(409);
  const results = await Promise.all([remove(2), remove(2)]);
  expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
  expect((await api.inject(appPath)).json().data).toEqual({ [other]: null });
  expect((await api.inject(appPath + '/' + key)).statusCode).toBe(404);
  expect((await admin.inject({ url: adminPath, headers: auth })).json().data.items).toEqual([
    expect.objectContaining({ key: other }),
  ]);
  expect(
    (await pool.query('SELECT label,value,published,deleted_at FROM app_configs WHERE key=$1', [key])).rows
  ).toEqual([{ label: null, value: null, published: false, deleted_at: expect.any(Date) }]);
  expect(
    (
      await pool.query(
        "SELECT reason FROM admin_audit_events WHERE action='app_config.delete' AND admin_id=$1 AND target_id=$2",
        [adminId, key]
      )
    ).rows
  ).toEqual([{ reason: '{"revision":3}' }]);
  const recreated = await publish(key, templateId, 'replacement');
  expect(recreated.statusCode, recreated.body).toBe(200);
  expect(recreated.json().data.revision).toBe(5);
  expect((await remove(2)).statusCode).toBe(409);
  expect((await saveValue(key, 'stale edit', 2)).statusCode).toBe(409);
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: 'replacement', [other]: null });
  expect((await api.inject(appPath + '/' + key)).json().data).toEqual({ [key]: 'replacement' });
});

it('creates arbitrary keys from the admin console and preserves every JSON value type in the anonymous App response', async () => {
  const empty = await api.inject(appPath);
  expect(empty.statusCode, empty.body).toBe(200);
  expect(empty.json().data).toEqual({});
  expect(empty.headers['cache-control']).toBe('private, max-age=60');
  const emptyAdmin = await admin.inject({ url: adminPath, headers: auth });
  expect(emptyAdmin.headers['cache-control']).toBe('no-store');
  expect(emptyAdmin.json().data).toEqual({ items: [] });

  const values = {
    Welcome_text: '欢迎来到花火',
    'feedback-enabled': false,
    retryCount: 0,
    currentOffer: null,
    emptyText: '',
    files: [],
    supportContact: { email: 'help@example.com', customNote: '仅工作日', hours: [9, 17] },
    supportedChannels: ['wechat', { name: 'email', enabled: true }, null],
  };
  const templateId = await scalarTemplate();
  for (const [key, value] of Object.entries(values)) {
    const reply = await publish(key, templateId, value);
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json().data).toMatchObject({ value, revision: 2, published: true });
  }
  const list = await admin.inject({ url: adminPath, headers: auth });
  expect(list.json().data.items).toHaveLength(Object.keys(values).length);
  const published = await api.inject(appPath);
  expect(published.statusCode).toBe(200);
  expect(published.json().data).toEqual(values);
  for (const [key, value] of Object.entries(values)) {
    const single = await api.inject(appPath + '/' + key);
    expect(single.statusCode, single.body).toBe(200);
    expect(single.json().data).toEqual({ [key]: value });
  }
  for (const key of ['unknownKey', 'welcome_text']) {
    const missing = await api.inject(appPath + '/' + key);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('APP_CONFIG_NOT_FOUND');
    expect(missing.headers['cache-control']).not.toBe('private, max-age=60');
  }
});

it('returns only requested published public keys and distinguishes null from a missing batch result', async () => {
  const templateId = await scalarTemplate();
  const icons = [{ image: 'https://example.com/icon.png' }];
  for (const [key, value] of Object.entries({ filter_icon_url: icons, enabled: false, offer: null, other: 1 })) {
    expect((await publish(key, templateId, value)).statusCode).toBe(200);
  }
  expect((await bind('draft', templateId)).statusCode).toBe(200);
  expect((await bind('privateKey', templateId, { accessScope: 'authenticated' })).statusCode).toBe(200);
  expect((await saveValue('privateKey', 'private', 1)).statusCode).toBe(200);
  expect((await publish('removed', templateId, 'old')).statusCode).toBe(200);
  const removed = await admin.inject({
    method: 'DELETE', url: adminPath + '/removed', headers: auth, payload: { expectedRevision: 2 },
  });
  expect(removed.statusCode).toBe(200);
  const unavailable = 'missing,Enabled,draft,privateKey,removed';
  const result = await api.inject(appPath + '?keys=filter_icon_url,enabled,offer,enabled,' + unavailable);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json().data).toEqual({ filter_icon_url: icons, enabled: false, offer: null });
  expect(result.headers['cache-control']).toBe('private, max-age=60');
  const none = await api.inject(appPath + '?keys=' + unavailable);
  expect(none.statusCode).toBe(200);
  expect(none.json().data).toEqual({});
  expect((await api.inject(appPath + '?keys=enabled&keys=offer')).json().data).toEqual({ enabled: false, offer: null });
  expect((await api.inject(appPath + '?keys=offer')).json().data).toEqual({ offer: null });
  expect((await api.inject(appPath + '/missing')).statusCode).toBe(404);
});

it('rejects conflicting creates and edits and audits only committed revisions', async () => {
  const key = 'updatedConfig';
  const templateId = await scalarTemplate();
  const create = await Promise.all([bind(key, templateId), bind(key, templateId)]);
  expect(create.map((reply) => reply.statusCode).sort()).toEqual([200, 409]);
  expect(create.find((reply) => reply.statusCode === 200)!.json().data.revision).toBe(1);
  expect((await api.inject(appPath)).json().data).toEqual({});
  const edits = await Promise.all([saveValue(key, 'first', 1), saveValue(key, ['second'], 1)]);
  expect(edits.map((reply) => reply.statusCode).sort()).toEqual([200, 409]);
  expect(edits.find((reply) => reply.statusCode === 409)!.json().error.code).toBe('APP_CONFIG_REVISION_CONFLICT');
  const winner = edits.find((reply) => reply.statusCode === 200)!.json().data;
  expect(winner.revision).toBe(2);
  expect((await admin.inject({ url: adminPath, headers: auth })).json().data).toMatchObject({
    items: [{ key, templateId, revision: 2, value: winner.value, published: true }],
  });
  expect((await api.inject(appPath)).json().data).toEqual({ [key]: winner.value });
  const events = await pool.query(
    'SELECT action FROM admin_audit_events WHERE admin_id=$1 AND target_id=$2 ORDER BY action',
    [adminId, key]
  );
  expect(events.rows.map((row) => row.action)).toEqual(['app_config.create', 'app_config.update']);
});

it('requires a valid admin session, CSRF token and origin to change a configuration', async () => {
  expect((await api.inject(adminPath)).statusCode).toBe(404);
  expect((await admin.inject(appPath)).statusCode).toBe(404);
  expect((await admin.inject(adminPath)).statusCode).toBe(401);
  const id = await scalarTemplate();
  expect((await bind('sample', id, {}, {})).statusCode).toBe(401);
  expect((await bind('sample', id, {}, { ...auth, 'x-csrf-token': '' })).statusCode).toBe(403);
  expect((await bind('sample', id, {}, { ...auth, origin: 'http://other.test' })).statusCode).toBe(403);
});

it('requires a current template, and neither former PUT endpoint can create or edit a config', async () => {
  const key = 'validKey';
  const id = await scalarTemplate();
  const put = vi
    .spyOn(OSS.prototype, 'put')
    .mockResolvedValue({} as Awaited<ReturnType<InstanceType<typeof OSS>['put']>>);
  for (const invalid of [
    '0startswithdigit',
    'key.with.dot',
    'bad key',
    'a'.repeat(65),
    '__proto__',
    'constructor',
    'prototype',
    'toString',
  ]) {
    expect((await bind(invalid, id)).statusCode, invalid).toBe(400);
  }
  for (const bad of [
    { templateId: undefined },
    { templateRevision: undefined },
    { templateRevision: 0 },
    { label: 'a'.repeat(121) },
    { label: ' ' },
    { accessScope: 'invalid' },
    { value: 1 },
  ]) {
    expect((await bind(key, id, bad)).statusCode).toBe(400);
  }
  expect((await bind(key, randomUUID())).statusCode).toBe(409);
  expect((await bind(key, id, { templateRevision: 2 })).statusCode).toBe(409);
  expect((await bind(key, id, { expectedRevision: 1 })).statusCode).toBe(409);
  expect((await saveValue(key, 'missing', 1)).statusCode).toBe(404);
  for (const expectedRevision of [0, 1]) {
    const url = adminPath + '/' + key;
    expect(
      (await admin.inject({ method: 'PUT', url, headers: auth, payload: { expectedRevision, value: 'direct' } }))
        .statusCode
    ).toBe(404);
    expect(
      (
        await admin.inject({
          method: 'PUT',
          url: url + '/file',
          headers: auth,
          payload: { expectedRevision, filename: 'test.txt', fileBase64: 'YQ==' },
        })
      ).statusCode
    ).toBe(404);
    if (expectedRevision === 0) {
      expect((await admin.inject({ url: adminPath, headers: auth })).json().data.items).toEqual([]);
      expect((await bind(key, id)).statusCode).toBe(200);
    }
  }
  expect(put).not.toHaveBeenCalled();
  expect((await saveValue(key, { nested: ['a\u0000b'] }, 1)).statusCode).toBe(400);
  expect((await api.inject(appPath)).json().data).toEqual({});
});

it('accepts the pre-template admin writes and public reads during the rolling upgrade', async () => {
  const key = 'legacyRolling';
  testKeys.add(key);
  const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
  const apiUrl = process.env.TEST_DATABASE_API_URL;
  if (!adminUrl || !apiUrl || [adminUrl, apiUrl].some(url => new URL(url).pathname !== new URL(databaseUrl!).pathname)) {
    throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
  }
  const previousAdmin = new pg.Pool({ connectionString: adminUrl });
  const previousApi = new pg.Pool({ connectionString: apiUrl });
  try {
    const columns = 'key, label, value, published, revision, updated_at';
    const inserted = await previousAdmin.query(
      `INSERT INTO app_configs (key, label, value, published) VALUES ($1,$2,$3::jsonb,true)
       ON CONFLICT (key) DO UPDATE SET label=EXCLUDED.label, value=EXCLUDED.value, published=true,
         deleted_at=NULL, revision=app_configs.revision+1, updated_at=now()
       WHERE app_configs.deleted_at IS NOT NULL RETURNING ${columns}`, [key, '旧版', 'false']
    );
    expect(inserted.rows[0]).toMatchObject({ key, value: false, revision: 1 });
    const metadata = await previousApi.query('SELECT random_fields FROM app_configs WHERE key=$1', [key]);
    expect(metadata.rows[0].random_fields).toBeNull();
    const updated = await previousAdmin.query(
      `UPDATE app_configs SET label=$2, value=$3::jsonb, published=true,
       revision=revision+1, updated_at=now() WHERE key=$1 AND revision=$4 AND deleted_at IS NULL RETURNING ${columns}`,
      [key, '旧版', '0', 1]
    );
    expect(updated.rows[0]).toMatchObject({ key, value: 0, revision: 2 });
    const legacy = await previousApi.query('SELECT key, value FROM app_configs WHERE published ORDER BY key');
    expect(legacy.rows).toContainEqual({ key, value: 0 });
    expect((await api.inject(appPath + '?keys=' + key)).json().data).toEqual({ [key]: 0 });
    expect((await bind(key, await scalarTemplate(), { expectedRevision: 2 })).statusCode).toBe(200);
    expect((await api.inject(appPath + '/' + key)).json().data).toEqual({ [key]: 0 });
  } finally {
    await Promise.all([previousAdmin.end(), previousApi.end()]);
  }
});

it('binds existing values once without changing their type, scope or publication state', async () => {
  const id = await scalarTemplate();
  const incompatible = await scalarTemplate('number');
  const alwaysOn = await scalarTemplate('json', false);
  for (const published of [true, false]) {
    const key = published ? 'legacyPublic' : 'legacyHidden';
    testKeys.add(key);
    const value = { entries: [false, 0, null, '旧值'] };
    await pool.query('INSERT INTO app_configs(key,value,published) VALUES($1,$2,$3)', [
      key,
      JSON.stringify(value),
      published,
    ]);
    const current = async () => (await api.inject(appPath)).json().data[key];
    expect(await current()).toEqual(published ? value : undefined);
    expect((await bind(key, id)).statusCode).toBe(409);
    expect((await bind(key, id, { expectedRevision: 2 })).statusCode).toBe(409);
    expect((await bind(key, id, { expectedRevision: 1, accessScope: 'authenticated' })).statusCode).toBe(409);
    expect((await bind(key, incompatible, { expectedRevision: 1 })).statusCode).toBe(400);
    if (!published) expect((await bind(key, alwaysOn, { expectedRevision: 1 })).statusCode).toBe(400);
    const result = await bind(key, id, { expectedRevision: 1 });
    expect(result.statusCode, result.body).toBe(200);
    expect((await bind(key, id, { expectedRevision: 2 })).statusCode).toBe(409);
    const records = (await admin.inject({ url: adminPath + '/' + key + '/records', headers: auth })).json().data;
    expect(records).toMatchObject({ revision: 2, published, rows: [{ enabled: published, data: { content: value } }] });
    expect(await current()).toEqual(published ? value : undefined);
    expect((await saveValue(key, 'public value', 2)).statusCode).toBe(200);
    expect(await current()).toBe('public value');
  }
});

it('binds an existing managed file without re-uploading it or changing its public URL', async () => {
  const key = 'legacyDownload';
  testKeys.add(key);
  const route = appPath + '/files/' + key + '/' + randomUUID() + '.pdf';
  const value = 'https://previous-api.test' + route;
  const put = vi.spyOn(OSS.prototype, 'put').mockResolvedValue({} as Awaited<ReturnType<InstanceType<typeof OSS>['put']>>);
  await pool.query('INSERT INTO app_configs(key,value,published) VALUES($1,$2,true)', [key, JSON.stringify(value)]);
  expect((await bind(key, await scalarTemplate('image'), { expectedRevision: 1 })).statusCode).toBe(400);
  expect((await bind(key, await scalarTemplate('file'), { expectedRevision: 1 })).statusCode).toBe(200);
  const read = await admin.inject({ url: adminPath + '/' + key + '/records', headers: auth });
  expect(read.json().data).toMatchObject({ revision: 2, rows: [{ enabled: true, data: { content: value } }] });
  expect((await api.inject(appPath + '/' + key)).json().data).toEqual({ [key]: value });
  expect((await api.inject(route)).statusCode).toBe(302);
  expect(put).not.toHaveBeenCalled();
});

it('limits table privileges to the API and admin roles and retains a foreign-key-free business schema', async () => {
  const permissions = await pool.query<{ role: string; privilege: string }>(`
    SELECT role, privilege FROM unnest(ARRAY['huahuo_admin','huahuo_api','huahuo_worker','huahuo_scheduler']) AS role
    CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS privilege
    WHERE has_table_privilege(role, 'public.app_configs', privilege) ORDER BY role, privilege`);
  expect(permissions.rows).toEqual([
    { role: 'huahuo_admin', privilege: 'INSERT' },
    { role: 'huahuo_admin', privilege: 'SELECT' },
    { role: 'huahuo_admin', privilege: 'UPDATE' },
    { role: 'huahuo_api', privilege: 'SELECT' },
  ]);
  const foreignKeys = await pool.query(
    "SELECT conname FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace"
  );
  expect(foreignKeys.rows).toEqual([]);
});

it.each(['ai_chat_tag', 'home_filter'])('stages grouped rules until republish and merges independent draws for %s', async key => {
  const url = '/admin/api/v1/app-config-templates/t_' + randomUUID();
  const field = { component: 'random', label: '推荐', required: true };
  const options = ['x', 'y'].map(value => ({ value, label: value }));
  const groups = [
    { id: 'learn', name: '学一步', values: ['a1', 'a2'], count: 1 },
    { id: 'start', name: '从我出发', values: ['b1', 'b2'], count: 1 },
    { id: 'example', name: '看示例', values: ['c1', 'c2'], count: 1 },
  ];
  const template = (revision: number, setting: object) => admin.inject({
    method: 'PUT', headers: auth, url,
    payload: { name: '提问', revision, definition: { mode: 'object', sortable: false, publishable: false, fields: [
      { ...field, key: 'audio', options }, { ...field, key: 'learn_one_step', ...setting },
    ] } },
  });
  const created = await template(0, { options });
  const id = created.json().data.id;
  templateIds.add(id);
  expect((await bind(key, id)).statusCode).toBe(200);
  const rowId = randomUUID();
  const path = adminPath + '/' + key + '/records';
  const save = (revision: number, templateRevision: number, value: unknown) => admin.inject({
    method: 'PUT', url: path, headers: auth, payload: { revision, templateRevision, rows: [
      { id: rowId, data: { audio: 1, learn_one_step: value }, enabled: true },
    ] },
  });
  expect((await save(1, 1, 1)).statusCode).toBe(200);
  expect((await template(1, { groups: [groups[0], groups[0]] })).statusCode).toBe(400);
  expect((await template(1, { groups })).statusCode).toBe(200);
  const read = async () => (await admin.inject({ url: path, headers: auth })).json().data;
  const pending = await read();
  expect(pending.pendingRandomChanges).toBe(true);
  expect(pending.value.learn_one_step).toHaveLength(1);
  expect(pending.rows[0].data.learn_one_step).toEqual({});
  expect((await api.inject(appPath + '/' + key)).json().data[key].learn_one_step).toHaveLength(1);
  expect((await save(2, 1, 1)).statusCode).toBe(409);
  for (const invalid of [1, { learn: 3 }, { start: 0 }, { invalid: 1 }])
    expect((await save(2, 2, invalid)).statusCode).toBe(400);
  expect((await save(2, 2, {})).statusCode).toBe(200);
  expect((await read()).pendingRandomChanges).toBe(false);
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  for (const suffix of ['', '/' + key, '?keys=' + key + ',absent']) {
    const res = await api.inject(appPath + suffix);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json().data[key]).toEqual({ audio: ['x'], learn_one_step: ['a1', 'b1', 'c1'] });
  }
  random.mockReturnValue(0.99);
  expect((await api.inject(appPath + '/' + key)).json().data[key].learn_one_step).toEqual(['a2', 'b2', 'c2']);
  random.mockRestore();
  expect((await save(3, 2, { learn: 2 })).statusCode).toBe(200);
  expect((await template(2, { groups: groups.toReversed() })).statusCode).toBe(200);
  expect((await read()).pendingRandomChanges).toBe(true);
  expect((await save(4, 3, { learn: 2 })).statusCode).toBe(200);
  const sample = (await api.inject(appPath + '/' + key)).json().data[key].learn_one_step;
  expect(sample.slice(0, 2)).toEqual([expect.stringMatching(/^c/), expect.stringMatching(/^b/)]);
  expect(sample.slice(2).sort()).toEqual(['a1', 'a2']);
  expect((await template(3, { groups: [{ ...groups[0], values: ['only'] }, groups[1]] })).statusCode).toBe(200);
  const shrunk = await read();
  expect(shrunk.pendingRandomChanges).toBe(true);
  expect(shrunk.rows[0].data.learn_one_step).toEqual({});
  expect(shrunk.value.learn_one_step).toHaveLength(4);
  expect((await save(5, 4, {})).json().data.value.learn_one_step).toEqual(['only', expect.stringMatching(/^b/)]);
});

it.each([
  ['randomPicks', 'randomList'],
  ['home_filter', 'homeBanner'],
])('publishes random arrays and redraws on each request for %s and %s', async (key, gated) => {
  const options = ['audio', 'link', 'image'].map(value => ({ label: value.toUpperCase(), value }));
  const field = { key: 'content', component: 'random', label: '推荐', options, required: true };
  const create = (mode: string) => admin.inject({
    method: 'PUT', url: '/admin/api/v1/app-config-templates/t_' + randomUUID(), headers: auth,
    payload: { name: '随机推荐', revision: 0, definition: {
      mode, publishable: true, sortable: false, fields: mode === 'scalar' ? [field] : [
        field, { ...field, key: 'internal', hidden: true, required: false },
      ],
    } },
  });
  const scalar = await create('scalar');
  expect(scalar.statusCode, scalar.body).toBe(200);
  const id = scalar.json().data.id;
  templateIds.add(id);
  expect((await bind(key, id)).statusCode).toBe(200);
  for (const value of [0, 1.5, 4, ['audio']]) {
    expect((await saveValue(key, value, 1)).statusCode).toBe(400);
  }
  const saved = await saveValue(key, 2, 1);
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json().data.rows[0].data).toEqual({ content: 2 });
  function checkPair(sample: string[]) {
    expect(sample).toHaveLength(2);
    expect(new Set(sample).size).toBe(2);
    expect(sample.every(v => options.some(o => o.value === v))).toBe(true);
  }
  checkPair(saved.json().data.value);
  const oldRead = await pool.query('SELECT value FROM app_configs WHERE key=$1', [key]);
  checkPair(oldRead.rows[0].value);
  expect((await publish('constantExample', await scalarTemplate(), false)).statusCode).toBe(200);
  for (const suffix of ['', '/' + key, '?keys=' + key, '?keys=' + key + ',constantExample']) {
    const response = await api.inject(appPath + suffix);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    checkPair(response.json().data[key]);
    if (!suffix || suffix.includes('constantExample')) expect(response.json().data.constantExample).toBe(false);
  }
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    expect((await api.inject(appPath + '/' + key)).json().data[key]).toEqual(['audio', 'link']);
    random.mockReturnValue(0.99);
    expect((await api.inject(appPath + '/' + key)).json().data[key]).toEqual(['image', 'audio']);
  } finally {
    random.mockRestore();
  }
  expect((await api.inject(appPath + '?keys=constantExample')).headers['cache-control']).toBe('private, max-age=60');
  const list = await create('list');
  const listId = list.json().data.id;
  templateIds.add(listId);
  expect((await bind(gated, listId, { accessScope: 'authenticated' })).statusCode).toBe(200);
  const rows = [1, 2, 3].map(content => ({ id: randomUUID(), data: { content, internal: 2 }, enabled: content !== 3 }));
  const result = await admin.inject({
    method: 'PUT', url: adminPath + '/' + gated + '/records', headers: auth, payload: { revision: 1, rows },
  });
  expect(result.statusCode, result.body).toBe(200);
  expect((await api.inject(appPath + '/' + gated)).statusCode).toBe(404);
  const url = '/api/v1/app-config/' + gated;
  expect((await api.inject(url)).statusCode).toBe(401);
  const userId = await insertFixtureUser(pool);
  try {
    const headers = fixtureScopeHeaders(await insertFixtureSession(pool, userId));
    const response = await api.inject({ url, headers });
    expect(response.statusCode, response.body).toBe(200);
    const items = response.json().data[gated];
    expect(items).toHaveLength(2);
    expect(Object.keys(items[0])).toEqual(['content']);
    expect(items[0].content).toHaveLength(1);
    checkPair(items[1].content);
    const draw = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      expect((await api.inject({ url, headers })).json().data[gated][0].content).toEqual(['audio']);
      draw.mockReturnValue(0.99);
      expect((await api.inject({ url, headers })).json().data[gated][0].content).toEqual(['image']);
    } finally {
      draw.mockRestore();
    }
  } finally {
    await pool.query('DELETE FROM user_sessions WHERE user_id=$1', [userId]);
    await pool.query('DELETE FROM users WHERE id=$1', [userId]);
  }
  const removed = await admin.inject({ method: 'DELETE', url: adminPath + '/' + key, headers: auth, payload: { expectedRevision: 2 } });
  expect(removed.statusCode).toBe(200);
  expect((await pool.query('SELECT random_fields FROM app_configs WHERE key=$1', [key])).rows[0].random_fields).toBeNull();
});

it('validates templates and atomically publishes only enabled, visible data in display order', async () => {
  const key = 'homeBanner',
    code = 'banner_' + randomUUID().slice(0, 8);
  testKeys.add(key);
  const url = '/admin/api/v1/app-config-templates/' + code;
  const base = adminPath + '/' + key;
  const definition = {
    mode: 'list',
    sortable: true,
    publishable: true,
    fields: [
      { key: 'title', label: '标题', component: 'input', required: true, maxLength: 20 },
      { key: 'image', label: '配图', component: 'image', required: true, allowExternalUrl: true },
      { key: 'note', label: '内部说明', component: 'textarea', hidden: true },
    ],
  };
  const input = { name: '轮播图', definition, revision: 0 };
  const saveTemplate = (payload: object) => admin.inject({ method: 'PUT', url, headers: auth, payload });
  expect(
    (
      await saveTemplate({
        ...input,
        definition: { ...definition, fields: [...definition.fields, definition.fields[0]] },
      })
    ).statusCode
  ).toBe(400);
  const created = await saveTemplate(input);
  expect(created.statusCode, created.body).toBe(200);
  const templateId = created.json().data.id;
  const create = (accessScope: string) =>
    admin.inject({
      method: 'POST',
      url: base + '/template',
      headers: auth,
      payload: { templateId, templateRevision: 1, label: '首页轮播图', accessScope },
    });
  expect((await create('public')).statusCode).toBe(200);
  const save = (revision: number, rows: object[]) =>
    admin.inject({ method: 'PUT', url: base + '/records', headers: auth, payload: { revision, rows } });
  const a = {
    id: randomUUID(),
    enabled: true,
    data: { title: '活动', image: 'https://example.org/a.jpg', note: '内部' },
  };
  const b = { id: randomUUID(), enabled: false, data: { title: '引导', image: 'https://example.org/b.jpg' } };
  const snapshot = async () => (await api.inject(appPath)).json().data[key];
  const publicPath = appPath + '/' + key;
  try {
    expect((await api.inject(publicPath)).statusCode).toBe(404);
    expect((await save(1, [{ ...a, data: { title: 123 } }])).statusCode).toBe(400);
    const first = await save(1, [a, b]);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data.rows[0]).toMatchObject({ ossUrls: {}, previews: {} });
    expect(await snapshot()).toEqual([{ title: '活动', image: a.data.image }]);
    expect((await api.inject(publicPath)).json().data).toEqual({ [key]: [{ title: '活动', image: a.data.image }] });
    expect((await save(1, [])).statusCode).toBe(409);

    expect((await save(2, [{ ...b, enabled: true }, a])).statusCode).toBe(200);
    expect(await snapshot()).toEqual([b.data, { title: '活动', image: a.data.image }]);
    expect((await api.inject(publicPath)).json().data).toEqual({ [key]: await snapshot() });
    expect((await admin.inject({ method: 'DELETE', url, headers: auth, payload: { revision: 1 } })).statusCode).toBe(
      409
    );
    expect(
      (await admin.inject({ method: 'DELETE', url: base, headers: auth, payload: { expectedRevision: 3 } })).statusCode
    ).toBe(200);
    expect((await create('authenticated')).statusCode).toBe(200);
    expect((await save(5, [a])).statusCode).toBe(200);
    expect(await snapshot()).toBeUndefined();
    const denied = await api.inject(publicPath);
    expect(denied.statusCode).toBe(404);
    expect(denied.json().error.code).toBe('APP_CONFIG_NOT_FOUND');
    expect(denied.json()).not.toHaveProperty('data');
    const privatePath = '/api/v1/app-config/' + key;
    expect((await api.inject(privatePath)).statusCode).toBe(401);
    const userId = await insertFixtureUser(pool);
    try {
      const headers = fixtureScopeHeaders(await insertFixtureSession(pool, userId));
      expect((await api.inject({ url: publicPath, headers })).statusCode).toBe(404);
      expect((await api.inject({ url: '/api/v1/home/banners', headers })).statusCode).toBe(404);
      const authenticated = await api.inject({ url: privatePath, headers });
      expect(authenticated.statusCode, authenticated.body).toBe(200);
      expect(authenticated.json().data).toEqual({ homeBanner: [{ title: a.data.title, image: a.data.image }] });
    } finally {
      await pool.query('DELETE FROM user_sessions WHERE user_id=$1', [userId]);
      await pool.query('DELETE FROM users WHERE id=$1', [userId]);
    }
    expect(
      (await admin.inject({ method: 'DELETE', url: base, headers: auth, payload: { expectedRevision: 6 } })).statusCode
    ).toBe(200);
    expect((await admin.inject({ method: 'DELETE', url, headers: auth, payload: { revision: 1 } })).statusCode).toBe(
      200
    );
  } finally {
    await pool.query('DELETE FROM app_config_items WHERE config_key=$1', [key]);
    await pool.query('DELETE FROM app_config_templates WHERE id=$1', [templateId]);
  }
});

it.each(['list', 'object'])(
  'extends a bound %s template without rewriting existing rows or public data',
  async (mode) => {
    const key = 'icons_' + randomUUID().slice(0, 8);
    const keys = [key, key + '_other'];
    keys.forEach((k) => testKeys.add(k));
    const templates = '/admin/api/v1/app-config-templates';
    const url = templates + '/' + key;
    const records = adminPath + '/' + key + '/records';
    const title = { key: 'title', component: 'input', label: '名称', required: true };
    const code = { key: 'code', component: 'input', label: '编码', required: true };
    const badge = { key: 'badge', component: 'input', label: '角标', defaultValue: '新' };
    const definition = { mode, publishable: true, sortable: mode === 'list' };
    const update = (revision: number, fields: object[]) =>
      admin.inject({
        method: 'PUT',
        url,
        headers: auth,
        payload: { name: '图标', revision, definition: { ...definition, fields } },
      });
    const list = async () => (await admin.inject({ url: templates, headers: auth })).json().data;
    const snapshot = async () => (await api.inject(appPath + '/' + key)).json().data[key];
    const saveRows = (revision: number, templateRevision: number, rows: object[]) =>
      admin.inject({
        method: 'PUT',
        url: records,
        headers: auth,
        payload: { revision, templateRevision, rows },
      });
    const created = await update(0, [title]);
    expect(created.statusCode, created.body).toBe(200);
    const templateId = created.json().data.id;
    try {
      for (const k of keys) {
        const binding = await admin.inject({
          method: 'POST',
          url: adminPath + '/' + k + '/template',
          headers: auth,
          payload: { label: k, templateId, templateRevision: 1, accessScope: 'public' },
        });
        expect(binding.statusCode, binding.body).toBe(200);
      }
      expect(await list()).toContainEqual(expect.objectContaining({ id: templateId, uses: 2, hasRecords: false }));
      expect((await update(1, [title, code])).statusCode).toBe(200);
      const row = { id: randomUUID(), enabled: false, data: { title: '首页', code: 'home' } };
      expect((await saveRows(1, 2, [{ ...row, data: { title: '首页' } }])).statusCode).toBe(400);
      expect((await saveRows(1, 2, [row])).statusCode).toBe(200);
      expect(await list()).toContainEqual(expect.objectContaining({ id: templateId, uses: 2, hasRecords: true }));
      const required = await update(2, [title, code, { ...badge, required: true }]);
      expect(required.statusCode).toBe(409);
      expect(required.json().error.code).toBe('APP_CONFIG_TEMPLATE_REQUIRED_FIELD');
      for (const fields of [
        [title],
        [code, title],
        [{ ...title, component: 'number' }, code],
        [{ ...title, key: 'other' }, code],
      ]) {
        expect((await update(2, fields)).statusCode).toBe(409);
      }
      const enabled = { ...row, enabled: true };
      expect((await saveRows(2, 2, [enabled])).statusCode).toBe(200);
      const before = await snapshot();
      expect(before).toEqual(mode === 'list' ? [row.data] : row.data);
      const extended = [{ ...title, label: '标题' }, code, badge];
      const added = await update(2, extended);
      expect(added.statusCode, added.body).toBe(200);
      expect(await snapshot()).toEqual(before);
      expect((await update(2, extended)).statusCode).toBe(409);
      const stale = await saveRows(3, 2, [enabled]);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe('APP_CONFIG_TEMPLATE_CHANGED');
      const read = (await admin.inject({ url: records, headers: auth })).json().data;
      expect(read).toMatchObject({
        templateRevision: 3,
        revision: 3,
        definition: { fields: extended },
        rows: [enabled],
      });
      expect(read.rows[0].data).not.toHaveProperty('badge');
      const second = (await admin.inject({ url: adminPath + '/' + keys[1] + '/records', headers: auth })).json().data;
      expect(second).toMatchObject({ templateRevision: 3, definition: { fields: extended }, rows: [] });
      const data = { ...row.data, badge: '热门' };
      expect((await saveRows(3, 3, [{ ...enabled, data }])).statusCode).toBe(200);
      expect(await snapshot()).toEqual(mode === 'list' ? [data] : data);
    } finally {
      await pool.query('DELETE FROM app_config_items WHERE config_key=ANY($1::text[])', [keys]);
      await pool.query('DELETE FROM app_configs WHERE key=ANY($1::text[])', [keys]);
      await pool.query('DELETE FROM app_config_templates WHERE id=$1', [templateId]);
    }
  }
);

it.each(['scalar', 'object'])('preserves typed %s data and validates nested upload references', async (mode) => {
  const key = 'demo_' + randomUUID().slice(0, 8);
  testKeys.add(key);
  const templatePath = '/admin/api/v1/app-config-templates/' + key;
  const fields: object[] = [{ key: 'flag', component: 'switch', label: '展示', required: true }];
  if (mode === 'object')
    fields.push({ key: 'file', component: 'file', label: '附件', required: true, accept: ['pdf'] });
  const template = await admin.inject({
    method: 'PUT',
    url: templatePath,
    headers: auth,
    payload: {
      name: '试用',
      revision: 0,
      definition: { mode, publishable: true, sortable: false, fields },
    },
  });
  expect(template.statusCode, template.body).toBe(200);
  const templateId = template.json().data.id;
  try {
    const create = await admin.inject({
      method: 'POST',
      headers: auth,
      url: adminPath + '/' + key + '/template',
      payload: { label: '示例', accessScope: 'public', templateId, templateRevision: 1 },
    });
    expect(create.statusCode, create.body).toBe(200);
    const id = randomUUID();
    const url = adminPath + '/' + key + '/records';
    const save = (revision: number, data: object, enabled = true) =>
      admin.inject({ method: 'PUT', headers: auth, url, payload: { revision, rows: [{ id, data, enabled }] } });
    const put = vi
      .spyOn(OSS.prototype, 'put')
      .mockResolvedValue({} as Awaited<ReturnType<InstanceType<typeof OSS>['put']>>);
    const file = { filename: 'file.pdf', fileBase64: Buffer.from('fixture').toString('base64') };
    expect((await save(1, { flag: 'false' })).statusCode).toBe(400);
    if (mode === 'object')
      expect((await save(1, { flag: false, file: { ...file, filename: 'file.exe' } })).statusCode).toBe(400);
    const first = await save(1, mode === 'object' ? { flag: false, file } : { flag: false });
    expect(first.statusCode, first.body).toBe(200);
    const data = first.json().data.rows[0].data;
    const read = async () => (await api.inject(appPath)).json().data[key];
    expect(await read()).toEqual(mode === 'object' ? { flag: false, file: expect.any(String) } : false);
    expect((await api.inject(appPath + '/' + key)).json().data).toEqual({ [key]: await read() });
    if (mode === 'object') expect((await api.inject(new URL(data.file).pathname)).statusCode).toBe(302);
    expect((await save(2, data, false)).statusCode).toBe(200);
    expect(await read()).toBeUndefined();
    expect((await api.inject(appPath + '/' + key)).statusCode).toBe(404);
    if (mode === 'object') expect((await api.inject(new URL(data.file).pathname)).statusCode).toBe(404);
    expect(put).toHaveBeenCalledTimes(mode === 'object' ? 1 : 0);
  } finally {
    await pool.query('DELETE FROM app_config_items WHERE config_key=$1', [key]);
    await pool.query('DELETE FROM app_configs WHERE key=$1', [key]);
    await pool.query('DELETE FROM app_config_templates WHERE id=$1', [templateId]);
  }
});

it('invalidates shared home modules after committed legacy writes and recovers after losing the listener', async () => {
  const key = 'homeBanner', name = 'home_listener_' + randomUUID();
  testKeys.add(key);
  const readPool = poolFor(apiConfig);
  const listenerPool = new pg.Pool({connectionString: apiConfig.databaseUrl, application_name: name, max: 1});
  const legacyAdmin = new pg.Pool({connectionString: process.env.TEST_DATABASE_ADMIN_URL});
  const redis = new Redis(apiConfig.redisCacheUrl);
  const events = new PgEvents(listenerPool, ['home_module_changes']);
  const modules = new HomeModules(readPool, apiConfig, redis, events);
  const configs = new AppConfigs(readPool, apiConfig, modules);
  const users: string[] = [];
  try {
    await redis.ping();
    await legacyAdmin.query(`INSERT INTO app_configs(key,value,published,access_scope)
      VALUES($1, '"first"', true, 'authenticated')`, [key]);
    await modules.listen();
    let changes = 0;
    await events.subscribe('home_module_changes', key, () => { changes++; });
    const query = vi.spyOn(readPool, 'query');
    const configReads = () => query.mock.calls.filter(([statement]) => String(statement).includes('FROM app_configs')).length;
    const scopes = [];
    for (let i = 0; i < 2; i++) {
      const userId = await insertFixtureUser(pool), sessionId = randomUUID();
      users.push(userId);
      await insertFixtureSession(pool, userId, sessionId);
      scopes.push({userId, sessionId, traceId: randomUUID()});
    }
    for (const scope of scopes) expect(await configs.templates.readAuthenticated(scope, key)).toEqual({[key]: 'first'});
    expect(configReads()).toBe(1);
    await expect(configs.publicByKey(key)).rejects.toMatchObject({code: 'APP_CONFIG_NOT_FOUND'});
    expect(configReads()).toBe(1);
    await pool.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [scopes[1]!.sessionId]);
    await expect(configs.templates.readAuthenticated(scopes[1]!, key)).rejects.toMatchObject({code:'AUTH_SESSION_EXPIRED'});

    const writer = await legacyAdmin.connect();
    try {
      await writer.query('BEGIN');
      await writer.query("UPDATE app_configs SET published=false WHERE key=$1", [key]);
      expect(await modules.read(key, 'authenticated')).toEqual({[key]: 'first'});
      await writer.query('ROLLBACK');
    } finally { writer.release(); }
    expect(changes).toBe(0);
    // Older writers may change the published document without bumping the application revision.
    await legacyAdmin.query(`UPDATE app_configs SET value='"second"' WHERE key=$1`, [key]);
    await vi.waitFor(() => expect(changes).toBeGreaterThan(0));
    expect(await modules.read(key, 'authenticated')).toEqual({[key]: 'second'});
    expect(configReads()).toBe(2);

    // Only terminate this test's own dedicated LISTEN session, as its unprivileged owner.
    const stopped = await readPool.query(`SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity
      WHERE datname=current_database() AND usename=current_user AND application_name=$1`, [name]);
    expect(stopped.rows).toEqual([{stopped:true}]);
    await vi.waitFor(() => expect(events.listening).toBe(false));
    await legacyAdmin.query("UPDATE app_configs SET access_scope='public' WHERE key=$1", [key]);
    await expect(modules.read(key, 'authenticated')).rejects.toMatchObject({code:'APP_CONFIG_NOT_FOUND'});
    await vi.waitFor(() => expect(events.listening).toBe(true), {timeout:6500});
    expect(await modules.read(key, 'public')).toEqual({[key]: 'second'});
    const beforeHit = configReads();
    expect(await modules.read(key, 'public')).toEqual({[key]: 'second'});
    expect(configReads()).toBe(beforeHit);
    const outage = vi.spyOn(redis, 'get').mockRejectedValue(new Error('cache offline'));
    expect(await modules.read(key, 'public')).toEqual({[key]: 'second'});
    expect(configReads()).toBe(beforeHit + 1);
    outage.mockRestore();
  } finally {
    await events.close();
    redis.disconnect();
    await Promise.all([listenerPool.end(), readPool.end(), legacyAdmin.end()]);
    await pool.query('DELETE FROM user_sessions WHERE user_id=ANY($1::uuid[])', [users]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [users]);
  }
}, 15_000);

it.each(['home_filter', 'agent_info'])('invalidates %s and the public catalog immediately after an admin save', async key => {
  const redisKey = releaseCachePrefix(apiConfig) + ':home-module:v2:' + key;
  const readers = poolFor(apiConfig), redis = new Redis(apiConfig.redisCacheUrl);
  const events = new PgEvents(readers, ['home_module_changes']);
  const modules = new HomeModules(readers, apiConfig, redis, events);
  try {
    // Keep the real listener connected but withhold delivery to this reader. This
    // models the interval after an admin response and before the API handles NOTIFY.
    await events.subscribe('home_module_changes', null, () => undefined);
    const first = await publish(key, await scalarTemplate(), 'before');
    expect(first.statusCode, first.body).toBe(200);
    expect(await modules.read(key, 'public')).toEqual({[key]: 'before'});
    const query = vi.spyOn(readers, 'query');
    expect((await modules.publicCatalog()).data[key]).toBe('before');
    expect((await modules.publicCatalog()).data[key]).toBe('before');
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('FROM app_configs'))).toHaveLength(1);
    query.mockRestore();
    const delayed = await redis.get(redisKey);
    expect(delayed).toEqual(expect.any(String));
    const saved = await saveValue(key, 'after', first.json().data.revision);
    expect(saved.statusCode, saved.body).toBe(200);
    await redis.set(redisKey, delayed!, 'EX', 86_400);
    expect(await modules.read(key, 'public')).toEqual({[key]: 'after'});
    expect((await modules.publicCatalog()).data[key]).toBe('after');
  } finally {
    await events.close();
    redis.disconnect();
    await readers.end();
  }
});
