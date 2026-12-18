import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import type { RecorderBinding } from '../../src/modules/recorder-bindings/service.js';
import { recordingSourceId } from '../../src/modules/recorder-sync/source.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_MIGRATION_URL });
const root = poolFor(migrator);
const secret = 'recorder-bindings-integration'.repeat(2);
const listPath = '/api/v1/recorder-bindings';
let api: Awaited<ReturnType<typeof buildApiServer>>;

async function account(existingUserId?: string) {
  const userId = existingUserId ?? await insertFixtureUser(root);
  const sessionId = randomUUID();
  const token = await insertFixtureSession(root, userId, sessionId, 'phone-' + sessionId);
  return { userId, sessionId, headers: fixtureScopeHeaders(token) };
}
type Account = Awaited<ReturnType<typeof account>>;
const writeHeaders = (user: Account, key: string = randomUUID()) => ({ ...user.headers, 'x-idempotency-key': key });
const bind = (user: Account, payload: object, key?: string) =>
  api.inject({ method: 'POST', url: listPath, headers: writeHeaders(user, key), payload });
const firstClaim = (deviceId: string, bindingCode = '000381') => ({ deviceId, transferMode: 'manual', bindingCode });

beforeAll(async () => {
  await migrate(migrator);
  const config = loadTestConfig('api-server', {
    ...process.env, ...testJwtEnv, LOG_LEVEL: 'silent', APP_TOKEN_SECRET: secret,
    APP_PUBLIC_BASE_URL: 'http://api.test', DATABASE_URL: process.env.TEST_DATABASE_API_URL,
  });
  api = await buildApiServer({ config });
});
afterAll(async () => { try { await api?.close(); } finally { await root.end(); } });

describe('recorder binding routes against isolated PostgreSQL', () => {
  it('keeps binding mutation timestamps ordered if the database wall clock moves backwards', async () => {
    const user = await account(), deviceId = randomUUID();
    const created = await bind(user, firstClaim(deviceId));
    expect(created.statusCode).toBe(200);
    const bindingId = created.json().data.bindingId as string;
    const {rows:[before]} = await root.query<{bound_at:Date;updated_at:Date}>(`
      UPDATE recorder_bindings SET bound_at=statement_timestamp()+interval '1 minute',
        updated_at=statement_timestamp()+interval '1 minute'
      WHERE binding_id=$1 RETURNING bound_at,updated_at`,[bindingId]);
    const url=listPath+'/'+bindingId;
    const changed=await api.inject({method:'PATCH',url,headers:writeHeaders(user),payload:{displayName:'clock fixture'}});
    expect(changed.statusCode).toBe(200);
    expect.soft(new Date(changed.json().data.updatedAt).getTime()).toBeGreaterThanOrEqual(before!.updated_at.getTime());
    const ended=await api.inject({method:'DELETE',url,headers:writeHeaders(user)});
    expect(ended.statusCode).toBe(200);
    const {rows:[after]}=await root.query<{bound_at:Date;updated_at:Date;unbound_at:Date}>(
      'SELECT bound_at,updated_at,unbound_at FROM recorder_bindings WHERE binding_id=$1',[bindingId]);
    expect(after!.bound_at).toEqual(before!.bound_at);
    expect(after!.unbound_at.getTime()).toBeGreaterThanOrEqual(before!.updated_at.getTime());
    expect(after!.updated_at).toEqual(after!.unbound_at);
  });

  it('requires login, transfer preference and a Bluetooth code for a new binding', async () => {
    const user = await account(), deviceId = randomUUID();
    expect((await api.inject(listPath)).statusCode).toBe(401);
    expect((await bind(user, { deviceId })).json().error.code).toBe('RECORDER_TRANSFER_MODE_REQUIRED');
    expect((await bind(user, { deviceId, transferMode: 'manual' })).json().error.code).toBe('RECORDER_BINDING_CODE_REQUIRED');
    expect((await bind(user, { ...firstClaim(deviceId), proof: 'obsolete' })).json().error.code).toBe('BAD_REQUEST');
    for (const code of ['卡'.repeat(86), 'A\u0000B']) {
      expect((await bind(user, firstClaim(deviceId, code))).json().error.code).toBe('RECORDER_BINDING_CODE_INVALID');
    }
    expect((await bind(user, firstClaim('卡'.repeat(43)))).json().error.code).toBe('RECORDER_DEVICE_ID_INVALID');
    expect((await api.inject({ url: listPath, headers: user.headers })).json().data.items).toEqual([]);
  });

  it('reads historical bindings and lets the owner supply the missing code on reconnection', async () => {
    const owner = await account(), deviceId = randomUUID(), id = randomUUID();
    await root.query(`INSERT INTO recorder_bindings(binding_id,user_id,device_id,model_code,transfer_mode)
      VALUES ($1,$2,$3,'existing-model','manual')`, [id,owner.userId,deviceId]);
    expect((await bind(owner, { deviceId })).json().data).toMatchObject({ bindingId: id, bindingCode: null, modelCode: 'existing-model' });
    const updated = await bind(owner, { deviceId, bindingCode: '0001' });
    expect(updated.json().data).toMatchObject({ bindingId: id, bindingCode: '0001', modelCode: 'existing-model' });
  });

  it('reports only whether the SN is currently bound to any account', async () => {
    const owner = await account(), other = await account();
    const deviceId = randomUUID(), status = listPath + '/status';
    const url = status + '?deviceId=' + deviceId;
    const lookup = (user: Account) => api.inject({ url, headers: user.headers });
    expect((await api.inject(url)).statusCode).toBe(401);
    expect((await api.inject({ url: status, headers: owner.headers })).json().error.code).toBe('BAD_REQUEST');
    const invalid = await api.inject({ url: status, query: { deviceId: '卡'.repeat(43) }, headers: owner.headers });
    expect(invalid.json().error.code).toBe('RECORDER_DEVICE_ID_INVALID');

    expect((await lookup(owner)).json().data).toEqual({ isBound: false });
    const binding = await bind(owner, firstClaim(deviceId));
    expect(binding.statusCode).toBe(200);
    for (const user of [owner, other]) {
      const response = await lookup(user);
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json().data).toEqual({ isBound: true });
    }

    const unbound = await api.inject({ method: 'DELETE', url: listPath + '/' + binding.json().data.bindingId,
      headers: writeHeaders(owner) });
    expect(unbound.statusCode).toBe(200);
    expect((await lookup(other)).json().data).toEqual({ isBound: false });
    expect((await bind(other, firstClaim(deviceId))).statusCode).toBe(200);
    expect((await lookup(owner)).json().data).toEqual({ isBound: true });
  });

  it('lists and updates account-owned cards across phones, then transfers ownership in a new binding period', async () => {
    const owner = await account(), secondPhone = await account(owner.userId), other = await account();
    const deviceId = randomUUID(), extraDevice = randomUUID(), bindKey = randomUUID();
    const first = await bind(owner, firstClaim(deviceId), bindKey);
    expect(first.statusCode).toBe(200);
    const binding = first.json().data as RecorderBinding;
    expect(binding).toMatchObject({ deviceId, bindingCode: '000381', modelCode: null, displayName: null,
      transferMode: 'manual', generationMode: 'auto', transcriptionLanguage: 'auto' });
    expect((await bind(secondPhone, firstClaim(deviceId), bindKey)).json().data).toEqual(binding);
    expect((await bind(secondPhone, { deviceId })).json().data).toEqual(binding);
    expect((await bind(owner, firstClaim(extraDevice))).statusCode).toBe(200);
    const contested = await bind(other, firstClaim(deviceId, 'other-code'));
    expect(contested.statusCode).toBe(409);
    expect(contested.json().error.code).toBe('RECORDER_ALREADY_BOUND');
    expect((await api.inject({ url: listPath, headers: owner.headers })).json().data.items).toHaveLength(2);
    const filtered = listPath + '?deviceId=' + deviceId;
    expect((await api.inject({ url: filtered, headers: secondPhone.headers })).json().data.items).toEqual([binding]);
    expect((await api.inject({ url: filtered, headers: other.headers })).json().data.items).toEqual([]);

    const detailPath = listPath + '/' + binding.bindingId;
    const removedDetail = await api.inject({ url: detailPath, headers: owner.headers });
    expect(removedDetail.statusCode).toBe(404);
    expect(removedDetail.json().error.code).toBe('NOT_FOUND');
    const patch = { displayName: '会议用卡', generationMode: 'manual', transferMode: 'auto', transcriptionLanguage: 'auto' };
    const change = (user: Account, key: string) =>
      api.inject({ method: 'PATCH', url: detailPath, headers: writeHeaders(user, key), payload: patch });
    const end = (user: Account, key: string) => api.inject({ method: 'DELETE', url: detailPath, headers: writeHeaders(user, key) });
    expect((await change(other, randomUUID())).statusCode).toBe(404);
    expect((await end(other, randomUUID())).statusCode).toBe(404);
    const changeKey = randomUUID();
    expect((await change(secondPhone, changeKey)).json().data).toMatchObject(patch);
    const refreshed = await api.inject({ url: filtered, headers: owner.headers });
    expect(refreshed.json().data.items).toEqual([{ ...binding, ...patch, updatedAt: expect.any(String) }]);
    const refreshKey = randomUUID();
    const refresh = { deviceId, bindingCode: '000997' };
    expect((await bind(secondPhone, refresh, refreshKey)).json().data).toMatchObject({bindingId: binding.bindingId, bindingCode: '000997', ...patch});
    expect((await bind(owner, { deviceId })).json().data.bindingCode).toBe('000997');
    expect((await bind(owner, firstClaim(deviceId), bindKey)).json().data.bindingCode).toBe('000997');
    expect((await bind(owner, { ...refresh, bindingCode: 'other' }, refreshKey)).json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    const endKey = randomUUID();
    const ended = await end(owner, endKey);
    expect(ended.statusCode).toBe(200);
    expect((await change(secondPhone, changeKey)).statusCode).toBe(404);
    expect((await api.inject({ url: filtered, headers: owner.headers })).json().data.items).toEqual([]);

    expect((await bind(other, { deviceId, transferMode: 'auto' })).json().error.code).toBe('RECORDER_BINDING_CODE_REQUIRED');
    const next = await bind(other, firstClaim(deviceId, 'new-code'));
    expect(next.statusCode).toBe(200);
    const newBinding = next.json().data as RecorderBinding;
    expect(newBinding.bindingId).not.toBe(binding.bindingId);
    expect(newBinding).toMatchObject({ displayName: null, bindingCode: 'new-code' });
    expect((await end(owner, endKey)).json().data).toEqual(ended.json().data);
    expect((await api.inject({ url: filtered, headers: other.headers })).json().data.items).toEqual([newBinding]);
    const history = await root.query('SELECT binding_id,user_id,unbound_at FROM recorder_bindings WHERE device_id=$1', [deviceId]);
    expect(history.rows).toHaveLength(2);
    expect(history.rows).toEqual(expect.arrayContaining([{ binding_id:binding.bindingId,user_id:owner.userId,unbound_at:expect.any(Date) }, { binding_id:newBinding.bindingId,user_id:other.userId,unbound_at:null }]));
  });

  it('serializes first claims from different accounts for the same SN', async () => {
    const deviceId = randomUUID(), users = await Promise.all([account(), account()]);
    const results = await Promise.all(users.map(user => bind(user, firstClaim(deviceId))));
    expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
    expect((await root.query('SELECT binding_id FROM recorder_bindings WHERE device_id=$1 AND unbound_at IS NULL', [deviceId])).rowCount).toBe(1);
  });

  it('returns every archived recording for the active owner and card, including tombstones without resources', async () => {
    const owner = await account(), nextOwner = await account();
    const deviceId = '00卡+/&.' + randomUUID(), otherDevice = deviceId + '.B';
    const binding = await bind(owner, firstClaim(deviceId));
    const bindingId: string = binding.json().data.bindingId;
    const path = '/api/v1/recorder-recordings';
    const url = path + '?deviceId=' + encodeURIComponent(deviceId);
    const read = (user: Account, path = url) => api.inject({url: path, headers: user.headers});
    expect((await api.inject(url)).statusCode).toBe(401);
    expect((await read(nextOwner)).statusCode).toBe(404);
    expect((await read(owner)).json().data).toEqual({items: []});
    expect((await read(owner, path)).statusCode).toBe(400);
    expect((await read(owner, path + '?bindingId=' + bindingId)).statusCode).toBe(400);
    const oldPath = listPath + '/' + bindingId + '/recordings';
    expect((await read(owner, oldPath)).statusCode).toBe(404);
    const oldArchive = await api.inject({method: 'POST', url: oldPath, headers: writeHeaders(owner),
      payload: {uploadId: randomUUID(), recordingKey: 'previous-client'}});
    expect(oldArchive.statusCode).toBe(404);
    const retired = await api.inject({method: 'POST', url: oldPath + '/sync-status',
      headers: owner.headers, payload: {recordingKeys: ['previous-client']}});
    expect(retired.statusCode).toBe(404);
    expect(retired.json().error.code).toBe('NOT_FOUND');

    const insertRecordings = (user: Account, sn: string, keys: string[]) => root.query<{source_id: string; content_asset_id: string; etag: string}>(`
      INSERT INTO content_assets (content_asset_id, title, source_kind, source_id, state,
        content_asset_revision_id, etag, user_id, asset_kind)
      SELECT gen_random_uuid(), 'offline.m4a', 'recorder_card', source_id,
        CASE WHEN seq % 2 = 0 THEN 'deleted' ELSE 'active' END,
        gen_random_uuid(), format('"fixture-%s"', seq), $1, 'audio'
      FROM unnest($2::text[]) WITH ORDINALITY AS recordings(source_id, seq)
      RETURNING source_id, content_asset_id, etag`,
    [user.userId, keys.map(key => recordingSourceId(sn, key))]);
    const clockExamples = new Map<string, string | null>([
      ['20261120180334', '2026-11-20 18:03:34'],
      ['20000229000000', '2000-02-29 00:00:00'],
      ['00010101000000', '0001-01-01 00:00:00'],
      ['99991231235959', '9999-12-31 23:59:59'],
      ['00000101000000', null],
      ['19000229120000', null],
      ['20260431120000', null],
      ['20261301000000', null],
      ['20261120240000', null],
      ['20261120186000', null],
      ['20261120180360', null],
      ['20261120180334.m4a', null],
      ['20261120180334\n', null],
      ['２０２６１１２０１８０３３４', null],
    ]);
    const legacyKeys = Array.from({length: 113 - clockExamples.size}, (_, i) => ' 甲/乙._' + i + ' ');
    const keys = [...clockExamples.keys(), ...legacyKeys];
    const inserted = await insertRecordings(owner, deviceId, keys);
    const assetsBySource = new Map(inserted.rows.map(row => [row.source_id, row]));
    await insertRecordings(owner, otherDevice, ['another-card']);
    // A stale cross-account original reference must not reveal the other user's file size.
    const foreignResourceId = randomUUID();
    const foreignLink = await root.query(`WITH foreign_resource AS (
      INSERT INTO resources (resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status)
      VALUES ($1,$2,'foreign.m4a','audio/mp4',817,$1,'fixture','local','ready') RETURNING resource_id
    )
    INSERT INTO content_asset_resource_refs (content_asset_id,resource_id,usage,ref_order)
    SELECT a.content_asset_id,r.resource_id,'original',0 FROM content_assets a CROSS JOIN foreign_resource r
    WHERE a.user_id=$3 AND a.source_kind='recorder_card' AND a.source_id=$4`,
    [foreignResourceId, nextOwner.userId, owner.userId, recordingSourceId(deviceId, '20261120180334')]);
    expect(foreignLink.rowCount).toBe(1);
    const response = await read(owner);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const expected = keys.map((recordingKey, index) => {
      const asset = assetsBySource.get(recordingSourceId(deviceId, recordingKey))!;
      return {
        recordingKey, recordedAt: clockExamples.get(recordingKey) ?? null, durationMs: null, sizeBytes: null,
        status: index % 2 === 0 ? 'synced' : 'deleted', contentAssetId: asset.content_asset_id, etag: asset.etag,
      };
    });
    expect(response.json().data).toEqual({items: expect.arrayContaining(expected)});
    expect(response.json().data.items).toHaveLength(keys.length);
    expect((await read(owner, url + '&limit=1')).statusCode).toBe(400);

    expect((await api.inject({method: 'DELETE', url: listPath + '/' + bindingId,
      headers: writeHeaders(owner)})).statusCode).toBe(200);
    expect((await read(owner)).statusCode).toBe(404);
    expect((await bind(nextOwner, firstClaim(deviceId))).statusCode).toBe(200);
    expect((await read(nextOwner)).json().data).toEqual({items: []});
    expect((await read(owner)).statusCode).toBe(404);
  });
});
