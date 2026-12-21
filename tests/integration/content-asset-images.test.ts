import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTestConfig as loadConfig } from '../sms-fixture.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { StorageService } from '../../src/modules/storage/service.js';
import { ResourceClaims } from '../../src/modules/storage/resource-claims.js';
import type { StoragePort } from '../../src/modules/storage/port.js';
import { MockOssStorageAdapter, mockOssUploadConfig } from '../support/oss-upload.js';
import { contentAssetImageViews } from '../../src/modules/content-assets/content-asset-image-view.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { buildBase } from '../../src/apps/base.js';
import { RagImageLinks } from '../../src/modules/rag/image-links.js';
import { ragImageKey, type RagImageRequest } from '../../src/modules/rag/query-service.js';
import { RagIngestionRepository } from '../../src/modules/rag/repository.js';
import { registerRagRoutes } from '../../src/modules/rag/routes.js';
import { TextIngestionService } from '../../src/modules/text-ingestion/service.js';
import { registerTextIngestionRoutes } from '../../src/modules/text-ingestion/routes.js';
import { TextIngestionSourceType } from '../../src/modules/text-ingestion/types.js';
import { insertFixtureUser, insertFixtureSession, testJwtEnv } from './jwt-fixture.js';
import { fixtureScopeHeaders } from './jwt-fixture.js';
import { unseal } from '../../src/lib/crypto.js';
import { DOCUMENT_ASSET_MANIFEST_MAX_BYTES } from '../../src/config/document-extraction.js';
import { inputImages } from '../../src/lib/markdown-images.js';
import { transaction } from '../../src/modules/identity/store.js';
import { WorkspaceService } from '../../src/modules/workspaces/service.js';

const url = process.env.TEST_DATABASE_MIGRATION_URL;
if (!url || !/^huahuo_test_/u.test(new URL(url).pathname.slice(1))) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const directory = await mkdtemp(join(tmpdir(), 'content-asset-images-'));
const config = mockOssUploadConfig(loadConfig('api-server', { ...process.env, ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: process.env.TEST_DATABASE_API_URL,
  APP_TOKEN_SECRET: 'content-asset-image-test-'.repeat(5), APP_PUBLIC_BASE_URL: 'https://content-assets.test', ALLOW_MOCK_PROVIDERS: 'true', RAG_PROVIDER_MODE: 'mock',
  RAG_RERANK_PROVIDER: 'disabled', RAG_SOURCE_ALLOWED_HOSTS: 'fixture.test', STORAGE_DRIVER: 'local', STORAGE_LOCAL_ROOT: directory }));
config.kb.contentAssetEnabled=true;
const root = poolFor(loadConfig('migrate', { DATABASE_URL: url })), pool = poolFor(config);
const adapter = new MockOssStorageAdapter(directory), storage = new StorageService(pool, config, adapter);
const claims = new ResourceClaims(config, storage.uploads), contentAssets = new ContentAssetService(pool, config.appTokenSecret!, config, undefined, claims);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYa0AAAAASUVORK5CYII=', 'base64');
async function fixture(withWorkspace = true) {
  const userId = await insertFixtureUser(root), sessionId = randomUUID(), workspaceId = randomUUID();
  const bearer = await insertFixtureSession(root, userId, sessionId);
  if (withWorkspace) await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'Images',true,$3)", [workspaceId, userId, randomUUID()]);
  return { scope: { userId, sessionId, traceId: randomUUID() }, workspaceId, bearer };
}
async function image(f: Awaited<ReturnType<typeof fixture>>, workspaceId: string | null = f.workspaceId, mimeType = 'image/png') {
  const bytes = mimeType === 'image/png' ? png : Buffer.from('plain document');
  const upload = await storage.createUpload(f.scope, { fileName: mimeType === 'image/png' ? '图.png' : 'test.txt', mimeType, sizeBytes: BigInt(bytes.length), ...(workspaceId ? { workspaceId } : {}) },randomUUID());
  await adapter.uploadPart(upload.uploadUrl, bytes);
  await storage.complete(f.scope, upload.uploadId, randomUUID()); return upload.resourceId;
}
const sha = (content: string) => createHash('sha256').update(content).digest('hex');
const counts = async (id: string, userId: string) => (await root.query(`SELECT
  (SELECT count(*)::int FROM content_asset_parts WHERE content_asset_id=$1) revisions,
  (SELECT count(*)::int FROM content_jobs WHERE content_asset_id=$1) tags,
  (SELECT count(*)::int FROM kb_content_asset_hybrid_builds WHERE source_id=$1) builds,
  (SELECT next_cursor FROM account_content_state WHERE user_id=$2) cursor`, [id, userId])).rows[0];
beforeAll(async () => {await migrate(loadConfig('migrate', { DATABASE_URL: url }));await root.query(`UPDATE runtime_configuration SET "values"="values"||'{"features.contentAssetIndexing":true}'::jsonb,revision=revision+1`);});
afterAll(async () => { await root.query(`UPDATE runtime_configuration SET "values"="values"-'features.contentAssetIndexing',revision=revision+1`);await storage.close();await Promise.all([pool.end(), root.end()]); await rm(directory, { recursive: true, force: true }); });

describe('canonical ContentAsset images with real isolated PostgreSQL and mocked OSS', () => {
  it.each([false,true])('rejects new images in both editors and keeps the original gallery when clearing the body (legacy=%s)', async legacy => {
    const f=await fixture(), first=await image(f), second=await image(f), inserted=await image(f);
    const created=await contentAssets.createContentAsset(f.scope,{
      sourceKind:'home_upload',assetKind:'image',title:'相册',parts:{raw:`![第一张](asset://${first})\n\n![第二张](asset://${second})`},
    },randomUUID());
    const id=created.contentAssetId;
    expect(created.parts.raw!.contentMarkdown).toContain(first);
    if (legacy) {
      const old=`<KBIMAGE uuid="${first}" alt="第一张" />\n\n说明一\n\n<KBIMAGE uuid="${second}" alt="第二张" />\n\n说明二`;
      await root.query("UPDATE content_asset_parts SET content_markdown=$2,content_sha256=$3,revision=2 WHERE content_asset_id=$1 AND part='raw'",[id,old,sha(old)]);
      await root.query("DELETE FROM content_asset_resource_refs WHERE content_asset_id=$1 AND usage='original'",[id]);
      expect((await contentAssets.contentAssetPart(f.scope,id,'raw')).contentMarkdown).toBe(old);
    }
    const api=await buildApiServer({config});
    const headers=fixtureScopeHeaders(f.bearer), path='/api/v1/content-assets/'+id;
    const read=async()=>{
      const response=await api.inject({url:path,headers});
      expect(response.statusCode,response.body).toBe(200);
      const data=response.json().data;
      expect(data.content.resources).toMatchObject([first,second].map(resourceId=>({resourceId,usage:'original',url:expect.any(String)})));
      expect(data.contentStatus).toBe('ready');
      return data;
    };
    try {
      const body=(await read()).content.text as string;
      const part=(await api.inject({url:path+'/parts/raw',headers})).json().data;
      for (const text of [body,part.contentMarkdown]) {
        expect(text).toMatch(/!\[第一张\].*\n\n(?:说明一\n\n)?!\[第二张\]/u);
      }
      for (const [part, resourceId] of [['raw',inserted], ['outline',inserted], ['outline',first]] as const) {
        const rejected=await api.inject({method:'PATCH',url:path,
          payload:{parts:{[part]:`文字\n\n![插图](asset://${resourceId})`}},
          headers:{...headers,'if-match':created.etag,'x-idempotency-key':randomUUID()}});
        expect(rejected.statusCode,rejected.body).toBe(400);
        expect(rejected.json().error.code).toBe('CONTENT_ASSET_IMAGE_ADD_NOT_ALLOWED');
      }
      expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1',[inserted])).rowCount).toBe(0);
      const keep=body.split('\n\n')[0]!;
      const patch=(raw:string,etag:string)=>api.inject({method:'PATCH',url:path,payload:{parts:{raw}},
        headers:{...headers,'if-match':etag,'x-idempotency-key':randomUUID()}});
      expect((await patch(keep+'\n\n'+keep,created.etag)).statusCode).toBe(400);
      const partial=await patch(keep+'\n\n改过的文字',created.etag);
      expect(partial.statusCode,partial.body).toBe(200);
      const after=await read();
      expect(after.content.text).toContain('![第一张]');
      expect(after.content.text).not.toContain('![第二张]');
      // The old signed Markdown still carries the deleted node's fingerprint.
      const stale=await patch(body,after.etag);
      expect(stale.statusCode,stale.body).toBe(409);
      expect(stale.json().error.code).toBe('IMAGE_ORIGIN_NOT_FOUND');
      const reinsert=await patch(`![第二张](asset://${second})`,after.etag);
      expect(reinsert.statusCode,reinsert.body).toBe(400);
      expect(reinsert.json().error.code).toBe('CONTENT_ASSET_IMAGE_ADD_NOT_ALLOWED');
      const raw='编辑后的文字';
      const save=await patch(raw,after.etag);
      expect(save.statusCode,save.body).toBe(200);
      const detail=await read();
      expect(detail.content.text).toBe(raw);
      expect(detail.resourceRefs.map((r:{usage:string})=>r.usage)).toEqual(['original','original']);
      const list=await api.inject({url:'/api/v1/content-assets',headers});
      expect(list.json().data.items[0]).toMatchObject({imageCount:'2',thumbnails:[expect.anything(),expect.anything()]});
      const clear=await api.inject({method:'PATCH',url:path,payload:{parts:{raw:''},resourceRefs:[]},
        headers:{...headers,'if-match':detail.etag,'x-idempotency-key':randomUUID()}});
      expect(clear.statusCode,clear.body).toBe(200);
      expect((await read()).content.text).toBeNull();
      const refs=await root.query("SELECT resource_id,usage FROM content_asset_resource_refs WHERE content_asset_id=$1 ORDER BY ref_order",[id]);
      expect(refs.rows).toEqual([first,second].map(resource_id=>({resource_id,usage:'original'})));
      expect((await root.query("SELECT 1 FROM resources WHERE resource_id=ANY($1::uuid[]) AND status='ready' AND reference_count=1",[[first,second]])).rowCount).toBe(2);
      expect((await root.query("SELECT 1 FROM content_jobs WHERE content_asset_id=$1 AND provider='image-interpretation'",[id])).rowCount).toBe(1);
    } finally {await api.close();}
  });
  it('normalizes owned playback URLs before hashing/idempotency and derives references without a client list', async () => {
    const f = await fixture(false), id = await image(f, null), key = randomUUID();
    const temporary = (await storage.playback(f.scope, id)).url;
    const markdown = `😀 标题\r\n![图](<${temporary}> "说明")\r\n`;
    const contentAsset = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: '图文', parts: { raw: markdown } }, key);
    const canonical = `😀 标题\r\n<KBIMAGE uuid="${id}" alt="图" title="说明" />\r\n`;
    expect(contentAsset.parts.raw).toMatchObject({ contentMarkdown: canonical, contentSha256: sha(canonical) });
    expect(contentAsset.resourceRefs).toMatchObject([{ resourceId: id, usage: 'inline-image', anchor: 'raw' }]);
    const replay = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: '图文', parts: { raw: markdown.replace(temporary, temporary.replace(/x-oss-date=[^&#>\s)]+/u, 'x-oss-date=20000101T000000Z')) } }, key);
    expect(replay.contentAssetId).toBe(contentAsset.contentAssetId);
    const before = await counts(contentAsset.contentAssetId, f.scope.userId);
    const same = await contentAssets.updateContentAsset(f.scope, contentAsset.contentAssetId, { parts: { raw: markdown } }, contentAsset.etag, randomUUID());
    expect(same.etag).toBe(contentAsset.etag); expect(await counts(contentAsset.contentAssetId, f.scope.userId)).toEqual(before);
    const html = `😀 标题\r\n<img src="${temporary.replaceAll('&', '&amp;')}" alt="图" title="说明">\r\n`;
    const sameHtml = await contentAssets.updateContentAsset(f.scope, contentAsset.contentAssetId, { parts: { raw: html } }, contentAsset.etag, randomUUID());
    expect(sameHtml.etag).toBe(contentAsset.etag); expect(await counts(contentAsset.contentAssetId, f.scope.userId)).toEqual(before);
  });
  it('resolves configured OSS object paths through owned records rather than guessing filename UUIDs', async () => {
    const f = await fixture(), id = await image(f);
    const ossConfig = { ...config, storageAliyunOss: { endpoint: 'https://oss-cn-beijing-internal.aliyuncs.com', publicEndpoint: 'https://oss-cn-beijing.aliyuncs.com', region: 'cn-beijing', bucket: 'fixture-assets', keyPrefix: 'private/dev', accessKeyId: 'fixture', accessKeySecret: 'fixture', secure: true, timeoutMs: 1000, maxBytes: 1000 } };
    const service = new ContentAssetService(pool, config.appTokenSecret!, ossConfig, undefined, claims);
    const contentAsset = await service.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'OSS', parts: { raw: `<img src="https://fixture-assets.oss-cn-beijing.aliyuncs.com/private/dev/${id}?Expires=0&amp;Signature=old">` } }, randomUUID());
    expect(contentAsset.parts.raw!.contentMarkdown).toBe(`<KBIMAGE uuid="${id}" alt="" />`);
    await expect(service.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'bad', parts: { raw: `![x](https://fixture-assets.oss-cn-beijing.aliyuncs.com/wrong/${id})` } }, randomUUID())).rejects.toMatchObject({ code: 'IMAGE_URL_INVALID' });
    await expect(service.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'unknown object', parts: { raw: '![x](https://fixture-assets.oss-cn-beijing.aliyuncs.com/private/dev/not-a-resource.png)' } }, randomUUID())).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    const privateUrl = `![内网](https://fixture-assets.oss-cn-beijing-internal.aliyuncs.com/private/dev/${id})`;
    expect((await service.createContentAsset(f.scope, { sourceKind: 'home_upload', title: '内部对象', parts: { raw: privateUrl } }, randomUUID())).parts.raw!.contentMarkdown).toContain(`uuid="${id}"`);
    await expect(service.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'removed proxy', parts: { raw: `![x](https://content-assets.test/api/v1/media/resources/${id}/object)` } }, randomUUID())).rejects.toMatchObject({ code: 'IMAGE_UPLOAD_REQUIRED' });
    const external = `![外链](https://other.test/${id}?Signature=external)`;
    await expect(service.createContentAsset(f.scope, { sourceKind: 'home_upload', title: '外链', parts: { raw: external } }, randomUUID())).rejects.toMatchObject({ code: 'IMAGE_UPLOAD_REQUIRED' });
  });
  it('rejects foreign, missing and non-image files while allowing reuse across the owning user workspaces', async () => {
    const a = await fixture(), b = await fixture(), foreign = await image(b), document = await image(a, a.workspaceId, 'text/plain');
    const otherWorkspace = randomUUID();
    await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'Other',false,$3)", [otherWorkspace, a.scope.userId, randomUUID()]);
    const other = await image(a, otherWorkspace);
    for (const id of [foreign, randomUUID()]) await expect(contentAssets.createContentAsset(a.scope, { sourceKind: 'home_upload', title: 'bad', parts: { raw: `![x](asset://${id})` } }, randomUUID())).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    await expect(contentAssets.createContentAsset(a.scope, { sourceKind: 'home_upload', title: 'bad', parts: { raw: `![x](asset://${document})` } }, randomUUID())).rejects.toMatchObject({ code: 'IMAGE_RESOURCE_NOT_IMAGE' });
    for (const target of ['data:image/png;base64,AA', 'file:///private/image.png', 'asset://not-a-uuid']) await expect(contentAssets.createContentAsset(a.scope, { sourceKind: 'home_upload', title: 'bad', parts: { raw: `![x](${target})` } }, randomUUID())).rejects.toMatchObject({ statusCode: 400 });
    expect((await root.query('SELECT count(*)::int n FROM content_assets WHERE user_id=$1', [a.scope.userId])).rows[0].n).toBe(0);
    const shared=await contentAssets.createContentAsset(a.scope,{sourceKind:'home_upload',title:'shared',parts:{raw:`![shared](asset://${other})`}},randomUUID());
    expect(shared.resourceRefs.map(ref=>ref.resourceId)).toContain(other);
  });
  it('rejects image identities from another bucket or storage driver before writing a contentAsset', async () => {
    const f = await fixture(), wrongBucket = await image(f), wrongDriver = await image(f);
    const bucketUrl = (await storage.playback(f.scope, wrongBucket)).url, driverUrl = (await storage.playback(f.scope, wrongDriver)).url;
    await transaction(pool, tx => claims.ensure(tx, f.scope, f.workspaceId, [wrongBucket, wrongDriver]));
    await root.query("UPDATE resources SET storage_bucket='another-fixture-bucket' WHERE resource_id=$1", [wrongBucket]);
    await root.query("UPDATE resources SET storage_driver='local' WHERE resource_id=$1", [wrongDriver]);
    for (const target of [`asset://${wrongBucket}`, bucketUrl, `asset://${wrongDriver}`, driverUrl]) {
      await expect(contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'bad storage', parts: { raw: `![图](<${target}>)` } }, randomUUID())).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    }
    expect((await root.query('SELECT count(*)::int n FROM content_assets WHERE user_id=$1', [f.scope.userId])).rows[0].n).toBe(0);
  });
  it('requires configured OSS for images while preserving the plain-text fast path', async () => {
    const f = await fixture(), id = await image(f), local = new ContentAssetService(pool, config.appTokenSecret!, { ...config, storageDriver: 'local', storageAliyunOss: undefined });
    await expect(local.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'image', parts: { raw: `![图](asset://${id})` } }, randomUUID())).rejects.toMatchObject({ statusCode: 503, code: 'DIRECT_READ_NOT_CONFIGURED' });
    const contentAsset = await local.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'plain', parts: { raw: '普通正文' } }, randomUUID());
    expect(contentAsset.parts.raw!.contentMarkdown).toBe('普通正文');
  });
  it('preserves canonical KBIMAGE OCR and code examples while deriving only genuine image references', async () => {
    const f = await fixture(), id = await image(f), foreign = randomUUID();
    const block = `<KBIMAGE uuid="${id}" page="2" role="chart"><![CDATA[OCR ![fake](asset://${foreign}) <img src="https://other.test/fake.png">]]></KBIMAGE>`;
    const examples = `\n\n\`\`\`xml\n<KBIMAGE uuid="${foreign}" />\n![fake](asset://${foreign})\n\`\`\`\n\n<!-- <KBIMAGE uuid="${foreign}" /> -->`;
    const canonical = block + examples;
    const contentAsset = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'Canonical', parts: { raw: canonical } }, randomUUID());
    expect(contentAsset.parts.raw!.contentMarkdown).toBe(canonical); expect(contentAsset.parts.raw!.contentSha256).toBe(sha(canonical));
    expect(contentAsset.resourceRefs.map(ref => ref.resourceId)).toEqual([id]);
    const viewed = (await contentAssetImageViews(storage, f.scope, [contentAsset]))[0]!;
    expect(viewed.parts.raw!.contentMarkdown).toContain('x-oss-signature=');
    expect(viewed.parts.raw!.contentMarkdown).not.toContain(`OCR ![fake](asset://${foreign})`);
    expect(viewed.parts.raw!.contentMarkdown).toContain(examples);
    expect(viewed.parts.raw).not.toHaveProperty('displayMarkdown');
    const before = await counts(contentAsset.contentAssetId, f.scope.userId);
    await expect(contentAssets.updateContentAsset(f.scope, contentAsset.contentAssetId, { title: 'must rollback', parts: { raw: `<KBIMAGE uuid="${foreign}" />` } }, contentAsset.etag, randomUUID())).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    expect((await contentAssets.getContentAsset(f.scope, contentAsset.contentAssetId)).title).toBe('Canonical');
    expect(await counts(contentAsset.contentAssetId, f.scope.userId)).toEqual(before);
  });
  it('converts a reference image occurrence without changing its shared link definition', async () => {
    const f = await fixture(), id = await image(f);
    const content = `![图][same]\n[下载][same]\n\n[same]: <asset://${id}> "说明"`;
    const expected = content.replace('![图][same]', `<KBIMAGE uuid="${id}" alt="图" title="说明" />`);
    const contentAsset = await contentAssets.importContentAsset(f.scope, { sourceKind: 'home_upload', title: 'Reference', mimeType: 'text/markdown', content }, randomUUID());
    expect(contentAsset.contentAsset.parts.raw!.contentMarkdown).toBe(expected);
    expect(contentAsset.contentAsset.parts.raw!.contentSha256).toBe(sha(expected));
    expect(contentAsset.contentAsset.resourceRefs.map(ref => ref.resourceId)).toEqual([id]);
  });
  it('removes image-only URL definitions before hashing and idempotency', async () => {
    const f = await fixture(), id = await image(f), key = randomUUID();
    const temporary = (await storage.playback(f.scope, id)).url;
    const content = `![图][image]\n\n[image]: <${temporary}> "说明"\n`;
    const expected = `<KBIMAGE uuid="${id}" alt="图" title="说明" />\n\n\n`;
    const first = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'Reference', parts: { raw: content } }, key);
    const replay = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'Reference', parts: { raw: content.replace(/x-oss-signature=[^&#>\s)]+/u, 'x-oss-signature=refreshed') } }, key);
    expect(replay.contentAssetId).toBe(first.contentAssetId);
    expect(first.parts.raw).toMatchObject({ contentMarkdown: expected, contentSha256: sha(expected) });
  });
  it('rejects canonical expansion beyond each entry limit before creating or revising content', async () => {
    const f = await fixture(), id = await image(f), imageText = `![](asset://${id})`;
    const limitContent = (limit: number) => 'a'.repeat(limit - imageText.length) + imageText;
    await expect(contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'Too large', parts: { raw: '正文', outline: limitContent(200000) } }, randomUUID())).rejects.toMatchObject({ code: 'CONTENT_ASSET_CONTENT_TOO_LARGE' });
    expect((await root.query('SELECT count(*)::int n FROM content_assets WHERE user_id=$1', [f.scope.userId])).rows[0].n).toBe(0);
    const contentAsset = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: 'Before', parts: { raw: '正文' } }, randomUUID());
    const before = await counts(contentAsset.contentAssetId, f.scope.userId);
    await expect(contentAssets.updateContentAsset(f.scope, contentAsset.contentAssetId, { title: 'Must roll back', parts: { raw: limitContent(500000) } }, contentAsset.etag, randomUUID())).rejects.toMatchObject({ code: 'CONTENT_ASSET_CONTENT_TOO_LARGE' });
    expect((await contentAssets.getContentAsset(f.scope, contentAsset.contentAssetId)).title).toBe('Before');
    expect(await counts(contentAsset.contentAssetId, f.scope.userId)).toEqual(before);
  });
  it('allows removing existing images but rejects replacements, duplicates and moves across parts', async () => {
    const f = await fixture(), first = await image(f), next = await image(f);
    const a=`![图](asset://${first})`, b=`![另一张](asset://${next})`;
    const contentAsset = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: '历史', parts: { raw: a, outline: b } }, randomUUID());
    const invalidEdits: Record<string,string>[] = [{raw:b}, {raw:a+'\n'+a}, {raw:'',outline:a}, {outline:b+'\n'+b}];
    for (const parts of invalidEdits) {
      await expect(contentAssets.updateContentAsset(f.scope,contentAsset.contentAssetId,{parts},contentAsset.etag,randomUUID()))
        .rejects.toMatchObject({code:'CONTENT_ASSET_IMAGE_ADD_NOT_ALLOWED'});
    }
    const edited = await contentAssets.updateContentAsset(f.scope, contentAsset.contentAssetId, { parts: { raw: '删除当前图', outline: b } }, contentAsset.etag, randomUUID());
    expect(edited.parts.outline!.partRevisionId).toBe(contentAsset.parts.outline!.partRevisionId);
    expect(edited.resourceRefs.map(ref => ref.resourceId)).toEqual([next]);
    const pins = (await root.query('SELECT ref_kind,ref_id_external FROM resource_refs WHERE resource_id=$1', [first])).rows;
    expect(pins).toEqual([]);
    expect((await contentAssets.contentAssetPart(f.scope, contentAsset.contentAssetId, 'outline')).contentMarkdown).toContain(next);
    expect((await storage.remove(f.scope, f.workspaceId, first, randomUUID())).status).toBe('delete_pending');
    const empty = await contentAssets.updateContentAsset(f.scope, contentAsset.contentAssetId, { parts: { outline: '删除当前图' } }, edited.etag, randomUUID());
    expect(empty.resourceRefs).toEqual([]);
    expect((await root.query('SELECT count(*)::int n FROM content_asset_parts WHERE content_asset_id=$1', [contentAsset.contentAssetId])).rows[0].n).toBe(3);
  });
  it('allows an existing external link image but rejects changing the target or adding it to the outline', async () => {
    const f=await fixture(), photo='![图](https://example.invalid/photo.jpg)';
    const asset=await contentAssets.createContentAsset(f.scope,{sourceKind:'home_upload',assetKind:'link',title:'链接',parts:{raw:photo}},randomUUID());
    const saved=await contentAssets.updateContentAsset(f.scope,asset.contentAssetId,{parts:{raw:'说明\n\n'+photo}},asset.etag,randomUUID());
    for (const [part,markdown] of [['raw',photo.replace('photo','new')],['outline',photo]] as const) {
      await expect(contentAssets.updateContentAsset(f.scope,asset.contentAssetId,{parts:{[part]:markdown}},saved.etag,randomUUID()))
        .rejects.toMatchObject({code:'CONTENT_ASSET_IMAGE_ADD_NOT_ALLOWED'});
    }
  });
  it('applies declared attachment changes atomically with ownership checks', async () => {
    const f = await fixture(), attachment = await image(f, f.workspaceId, 'text/plain'), foreign = await image(await fixture());
    const contentAsset = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: '附件', parts: { raw: '正文' }, resourceRefs: [{ resourceId: attachment, usage: 'original' }] }, randomUUID());
    await expect(contentAssets.updateContentAsset(f.scope, contentAsset.contentAssetId, { title: '不能写入', resourceRefs: [{ resourceId: foreign, usage: 'original' }] }, contentAsset.etag, randomUUID())).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    expect((await contentAssets.getContentAsset(f.scope, contentAsset.contentAssetId)).title).toBe('附件');
    const cleared = await contentAssets.updateContentAsset(f.scope, contentAsset.contentAssetId, { resourceRefs: [] }, contentAsset.etag, randomUUID());
    expect(cleared.resourceRefs).toEqual([]);
    expect((await storage.remove(f.scope, f.workspaceId, attachment, randomUUID())).status).toBe('delete_pending');
  });
  it('allows a title update to finish while an image update waits for that same contentAsset, without reversing account/resource locks', async () => {
    const f=await fixture(), existing=await image(f), added=await image(f);
    const contentAsset=await contentAssets.createContentAsset(f.scope,{sourceKind:'home_upload',title:'Before',parts:{raw:`![existing](asset://${existing})`}},randomUUID());
    let titleLocked=false,imageWaiting=false,resumeTitle!:()=>void;
    const gate=new Promise<void>(resolve=>{resumeTitle=resolve;}),titleQueries:string[]=[];
    const titleClient=await pool.connect(),imageClient=await pool.connect();
    const locksContentAsset=(sql:string)=>sql.startsWith('SELECT asset.* FROM content_assets asset')&&sql.endsWith('FOR UPDATE OF asset');
    function observedPool(client:pg.PoolClient,afterQuery:(sql:string)=>Promise<void>,beforeQuery?:(sql:string)=>void):pg.Pool {
      const proxy=new Proxy(client,{get(target,property){
        if(property==='query')return async (sql:string,params?:unknown[])=>{beforeQuery?.(sql);const result=await target.query(sql,params);await afterQuery(sql);return result;};
        const value=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
      }});
      return {connect:async()=>proxy} as unknown as pg.Pool;
    }
    const titleService=new ContentAssetService(observedPool(titleClient,async sql=>{titleQueries.push(sql);if(locksContentAsset(sql)){titleLocked=true;await gate;}}),config.appTokenSecret!,config,undefined,claims);
    const imageService=new ContentAssetService(observedPool(imageClient,async()=>{},sql=>{if(locksContentAsset(sql))imageWaiting=true;}),config.appTokenSecret!,config,undefined,claims);
    let titleWrite:Promise<unknown>|undefined,imageWrite:Promise<unknown>|undefined;
    try {
      titleWrite=titleService.updateContentAsset(f.scope,contentAsset.contentAssetId,{title:'After'},contentAsset.etag,randomUUID());
      void titleWrite.catch(()=>{});
      await vi.waitFor(()=>expect(titleLocked).toBe(true),{timeout:2000});
      imageWrite=imageService.updateContentAsset(f.scope,contentAsset.contentAssetId,{parts:{raw:`![existing](asset://${existing})\n![new](asset://${added})`}},contentAsset.etag,randomUUID());
      void imageWrite.catch(()=>{});
      // Observe the second transaction after it owns the account and resources,
      // immediately before it blocks on the contentAsset owned by the title transaction.
      await vi.waitFor(()=>expect(imageWaiting).toBe(true),{timeout:2000});
      resumeTitle();
      const results=await Promise.allSettled([titleWrite,imageWrite]);
      expect(results[0]).toMatchObject({status:'fulfilled',value:{title:'After'}});
      expect(results[1]).toMatchObject({status:'rejected',reason:{code:'CONTENT_ASSET_REVISION_MISMATCH'}});
      expect(titleQueries.some(sql=>sql.includes('FROM users')&&sql.includes('FOR UPDATE'))).toBe(false);
      expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1',[added])).rowCount).toBe(0);
      expect((await storage.uploads.get(added))?.status).toBe('completed');
    } finally {resumeTitle();await Promise.allSettled([titleWrite,imageWrite].filter(value=>value!==undefined));if(!titleWrite)titleClient.release();if(!imageWrite)imageClient.release();}
  });
  it('claims avatars in the profile transaction and removes the previous owner reference on replacement and clearing', async () => {
    const f=await fixture(),first=await image(f),second=await image(f),workspaces=new WorkspaceService(pool,config.appTokenSecret!,claims);
    await workspaces.updateProfile(f.scope,{displayName:'Avatar',avatarResourceId:first},randomUUID());
    await workspaces.updateProfile(f.scope,{displayName:'Avatar',avatarResourceId:second},randomUUID());
    expect((await root.query("SELECT resource_id FROM resource_refs WHERE user_id=$1 AND ref_kind='avatar'",[f.scope.userId])).rows).toEqual([{resource_id:second}]);
    await workspaces.updateProfile(f.scope,{displayName:'Avatar',avatarResourceId:null},randomUUID());
    expect((await root.query("SELECT 1 FROM resource_refs WHERE user_id=$1 AND ref_kind='avatar'",[f.scope.userId])).rowCount).toBe(0);
  });
  it('normalizes UUID case before avatar validation and reference counting',async()=>{
    const f=await fixture(),document=await image(f,f.workspaceId,'text/plain'),picture=await image(f),workspaces=new WorkspaceService(pool,config.appTokenSecret!,claims);
    await expect(workspaces.updateProfile(f.scope,{displayName:'Avatar',avatarResourceId:document.toUpperCase()},randomUUID())).rejects.toMatchObject({code:'AVATAR_RESOURCE_NOT_IMAGE'});
    expect((await root.query('SELECT resource_id FROM resources WHERE resource_id=$1',[document])).rows).toEqual([]);
    await workspaces.updateProfile(f.scope,{displayName:'Avatar',avatarResourceId:picture.toUpperCase()},randomUUID());
    await workspaces.updateProfile(f.scope,{displayName:'Avatar',avatarResourceId:picture},randomUUID());
    await workspaces.updateProfile(f.scope,{displayName:'Avatar',avatarResourceId:picture.toUpperCase()},randomUUID());
    expect((await root.query('SELECT reference_count FROM resources WHERE resource_id=$1',[picture])).rows[0].reference_count).toBe('1');
    expect((await root.query("SELECT resource_id FROM resource_refs WHERE user_id=$1 AND ref_kind='avatar'",[f.scope.userId])).rows).toEqual([{resource_id:picture}]);
  });
  it('returns the first two available ordered homepage thumbnails and signs only owned image and icon resources', async () => {
    const owner = await fixture(), other = await fixture();
    const first = await image(owner), second = await image(owner), third = await image(owner);
    const outlineImage = await image(owner), foreign = await image(other);
    await contentAssets.createContentAsset(other.scope, {
      sourceKind: 'home_upload', title: 'Foreign', assetKind: 'image', parts: { raw: `![foreign](asset://${foreign})` },
    }, randomUUID());
    const gallery = await contentAssets.createContentAsset(owner.scope, {
      sourceKind: 'home_upload', title: 'Gallery', assetKind: 'image',
      parts: { raw: `![second](asset://${second})\n![third](asset://${third})`, outline: `![outline](asset://${outlineImage})` },
      resourceRefs: [{ resourceId: first, usage: 'original' }],
    }, randomUUID());
    // An older inconsistent relationship must not expose another user's signed URL or image count.
    await root.query(`INSERT INTO content_asset_resource_refs(content_asset_id,resource_id,ref_order,usage)
      VALUES($1,$2,10,'original')`, [gallery.contentAssetId, foreign]);
    await contentAssets.createContentAsset(owner.scope, {
      sourceKind: 'home_upload', title: 'Empty', assetKind: 'image', parts: { raw: '' },
    }, randomUUID());
    for (const assetKind of ['link', 'file'] as const) {
      await contentAssets.createContentAsset(owner.scope, {
        sourceKind: 'home_upload', title: assetKind, assetKind, parts: { raw: '正文' },
        resourceRefs: (assetKind === 'link' ? [second, third] : [second]).map(resourceId => ({ resourceId, usage: 'icon' })),
      }, randomUUID());
    }
    const api = await buildApiServer({ config });
    try {
      const list = await api.inject({ url: '/api/v1/content-assets', headers: fixtureScopeHeaders(owner.bearer) });
      expect(list.statusCode, list.body).toBe(200);
      const items = list.json().data.items;
      expect(items).toHaveLength(4);
      const galleryItem = items.find((item: { title: string }) => item.title === 'Gallery');
      expect(galleryItem.imageCount).toBe('3');
      const signedObjectId = (value: string) => {
        const url = new URL(value);
        expect(url.protocol).toBe('https:');
        expect(url.searchParams.has('x-oss-signature')).toBe(true);
        return url.pathname.split('/').at(-1);
      };
      expect(galleryItem.thumbnails.map((item: { url: string }) => {
        expect(new URL(item.url).searchParams.get('x-oss-process')).toContain('resize');
        return signedObjectId(item.url);
      })).toEqual([first, second]);
      expect(items.find((item: { title: string }) => item.title === 'Empty')).toMatchObject({ imageCount: '0', thumbnails: [] });
      for (const kind of ['link', 'file']) {
        const item = items.find((row: { assetKind: string }) => row.assetKind === kind);
        expect(signedObjectId(item.iconUrl)).toBe(second);
        expect(item.subtitle).toBeNull();
      }
      const linkItem = items.find((item: { assetKind: string }) => item.assetKind === 'link');
      const linkDetail = () => api.inject({ url: '/api/v1/content-assets/' + linkItem.contentAssetId, headers: fixtureScopeHeaders(owner.bearer) });
      const linked = await linkDetail();
      expect(linked.statusCode, linked.body).toBe(200);
      expect(signedObjectId(linked.json().data.iconUrl)).toBe(second);
      expect(linked.json().data).not.toHaveProperty('subtitle');
      await root.query("UPDATE resources SET storage_bucket='retired-bucket' WHERE resource_id=$1", [second]);
      expect(signedObjectId((await linkDetail()).json().data.iconUrl)).toBe(third);
      const refreshed = await api.inject({ url: '/api/v1/content-assets', headers: fixtureScopeHeaders(owner.bearer) });
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      const refreshedItems = refreshed.json().data.items;
      expect(refreshedItems).toHaveLength(4);
      const refreshedGallery = refreshedItems.find((item: { title: string }) => item.title === 'Gallery');
      expect(refreshedGallery.imageCount).toBe('3');
      expect(refreshedGallery.thumbnails.map((item: { url: string }) => signedObjectId(item.url))).toEqual([first, third]);
      const refreshedLink = refreshedItems.find((item: { assetKind: string }) => item.assetKind === 'link');
      expect(signedObjectId(refreshedLink.iconUrl)).toBe(third);
      expect(refreshedItems.find((item: { assetKind: string }) => item.assetKind === 'file')).toMatchObject({ iconUrl: null, subtitle: null });
    } finally { await api.close(); }
  });
  it('links the original audio attachment separately from the transcript and plays it by resource ID', async () => {
    const owner = await fixture(false), other = await fixture(false);
    const bytes = Buffer.from('original audio fixture');
    const fileName = 'recording.m4a', mimeType = 'audio/mp4';
    const upload = await storage.createUpload(owner.scope, { fileName, mimeType, sizeBytes: BigInt(bytes.length) }, randomUUID());
    await adapter.uploadPart(upload.uploadUrl, bytes, upload.headers);
    const completed = await storage.complete(owner.scope, upload.uploadId, randomUUID());
    const { resourceId } = completed.resource;
    const api = await buildApiServer({ config });
    const headers = fixtureScopeHeaders(owner.bearer);
    const attachment = { resourceId, usage: 'original', mimeType, order: 0 };
    try {
      const response = await api.inject({
        method: 'POST', url: '/api/v1/content-assets',
        headers: { ...headers, 'idempotency-key': randomUUID() },
        payload: {
          title: '会议录音', assetKind: 'audio', sourceKind: 'home_upload', parts: { raw: '' },
          resourceRefs: [{ resourceId, usage: 'original' }],
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const created = response.json().data;
      expect(created.resourceRefs).toMatchObject([attachment]);
      expect(created.parts.raw.contentMarkdown).toBe('');
      await root.query(`UPDATE resources SET meta='{"durationMs":83500}' WHERE resource_id=$1`, [resourceId]);
      const list = await api.inject({ url: '/api/v1/content-assets', headers });
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().data.items).toMatchObject([{
        contentAssetId: created.contentAssetId, originalResourceId: resourceId, durationMs: '83500', tags: [], wordCount: '0',
      }]);
      expect((await root.query(
        'SELECT resource_id, usage, ref_order FROM content_asset_resource_refs WHERE content_asset_id=$1',
        [created.contentAssetId],
      )).rows).toEqual([{ resource_id: resourceId, usage: 'original', ref_order: 0 }]);

      const path = `/api/v1/content-assets/${created.contentAssetId}`;
      const draft = await api.inject({ method: 'GET', url: path, headers });
      expect(draft.statusCode, draft.body).toBe(200);
      expect(draft.json().data).toMatchObject({ assetKind: 'audio', contentStatus: 'draft', durationMs: '83500', resourceRefs: [attachment] });

      const transcript = '会议转写';
      const saved = await api.inject({
        method: 'PATCH', url: path, headers: { ...headers, 'if-match': created.etag, 'idempotency-key': randomUUID() },
        payload: { parts: { raw: transcript } },
      });
      expect(saved.statusCode, saved.body).toBe(200);
      const ready = await api.inject({ method: 'GET', url: path, headers });
      expect(ready.statusCode, ready.body).toBe(200);
      const detail = ready.json().data;
      expect(detail).toMatchObject({
        contentStatus: 'ready', durationMs: '83500', rawPartRevisionId: expect.any(String), resourceRefs: [attachment],
        content: { text: transcript, format: 'markdown', resources: [
          { resourceId, mimeType, usage: 'original', url: expect.any(String), expiresAt: expect.any(String) },
        ] },
      });
      expect(new URL(detail.content.resources[0].url).searchParams.has('x-oss-signature')).toBe(true);

      const playbackPath = `/api/v1/media/resources/${resourceId}/playback`;
      const playback = await api.inject({ method: 'GET', url: playbackPath, headers });
      expect(playback.statusCode, playback.body).toBe(200);
      expect(playback.json().data).toMatchObject({ resourceId, fileName, mimeType, sizeBytes: bytes.length });
      expect(new URL(playback.json().data.url).searchParams.has('x-oss-signature')).toBe(true);
      const denied = await api.inject({ method: 'GET', url: playbackPath, headers: fixtureScopeHeaders(other.bearer) });
      expect(denied.statusCode).toBe(404);

      const extra = await storage.createUpload(owner.scope, { fileName: 'outline.m4a', mimeType, sizeBytes: BigInt(bytes.length) }, randomUUID());
      await adapter.uploadPart(extra.uploadUrl, bytes, extra.headers);
      await storage.complete(owner.scope, extra.uploadId, randomUUID());
      const mixed = await contentAssets.createContentAsset(owner.scope, {
        sourceKind: 'home_upload', title: '多份原音', assetKind: 'audio', parts: { raw: '正文' },
        resourceRefs: [
          { resourceId: extra.resourceId, usage: 'original', anchor: 'outline' },
          { resourceId, usage: 'original', anchor: 'raw' },
          { resourceId: extra.resourceId, usage: 'original' },
        ],
      }, randomUUID());
      const refreshed = await api.inject({ url: '/api/v1/content-assets', headers });
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      expect(refreshed.json().data.items).toContainEqual(expect.objectContaining({
        contentAssetId: mixed.contentAssetId, originalResourceId: resourceId, durationMs: '83500',
      }));
      const mixedDetail = await api.inject({ url: `/api/v1/content-assets/${mixed.contentAssetId}`, headers });
      expect(mixedDetail.statusCode, mixedDetail.body).toBe(200);
      expect(mixedDetail.json().data.durationMs).toBe('83500');
      expect(mixedDetail.json().data.content).not.toHaveProperty('transcription');
    } finally { await api.close(); }
  });
  it('renders fresh URLs outside stored receipts and never reads image bytes to create a view', async () => {
    const f = await fixture(), id = await image(f), original = `![图](asset://${id})`, api = await buildApiServer({ config });
    try {
      const response = await api.inject({ method: 'POST', url: `/api/v1/content-assets`, headers: { ...fixtureScopeHeaders(f.bearer), 'idempotency-key': randomUUID() }, payload: { sourceKind: 'home_upload', title: '编辑视图', parts: { raw: original } } });
      expect(response.statusCode, response.body).toBe(200);
      const contentAsset = response.json().data;
      expect(contentAsset.parts.raw.contentMarkdown).toMatch(/^!\[图\]\(<https:/u); expect(contentAsset.parts.raw.contentSha256).toBe(sha(contentAsset.parts.raw.contentMarkdown));
      expect(contentAsset.parts.raw.contentMarkdown).toContain('x-oss-signature='); expect(contentAsset.parts.raw.contentMarkdown).not.toContain('<KBIMAGE');
      expect(contentAsset.parts.raw).not.toHaveProperty('displayMarkdown'); expect(contentAsset.parts.raw).not.toHaveProperty('imageLinks'); expect(response.headers['cache-control']).toBe('no-store');
      const receipts = await root.query('SELECT response_cipher FROM api_idempotency WHERE scope=$1', [f.scope.userId]);
      expect(receipts.rows).toHaveLength(1);
      expect(JSON.stringify(unseal(receipts.rows[0].response_cipher, config.appTokenSecret!))).not.toContain('x-oss-signature=');
      const noReads = vi.spyOn(adapter, 'read');
      await contentAssetImageViews(storage, f.scope, [await contentAssets.getContentAsset(f.scope, contentAsset.contentAssetId)]);
      expect(noReads).not.toHaveBeenCalled(); noReads.mockRestore();
    } finally { await api.close(); }
  });
  it('accepts an expired download URL on an editable Markdown round-trip and retains OCR through edits and retries', async () => {
    const f = await fixture(), id = await image(f), added = await image(f);
    const tag = `<KBIMAGE uuid="${id}" page="9" alt="原图" role="chart"><![CDATA[原始 OCR <文字>]]></KBIMAGE>`;
    const canonical = `正文\r\n${tag}\r\n末尾`, contentAsset = await contentAssets.createContentAsset(f.scope, { sourceKind: 'home_upload', title: '往返', parts: { raw: canonical } }, randomUUID());
    const api = await buildApiServer({ config }), path = `/api/v1/content-assets/${contentAsset.contentAssetId}`;
    const headers = fixtureScopeHeaders(f.bearer);
    try {
      const response = await api.inject({ method: 'GET', url: path, headers });
      expect(response.statusCode, response.body).toBe(200);
      const detail = response.json().data;
      const raw = (await api.inject({url:path+'/parts/raw',headers})).json().data;
      const view = detail.content.text as string, originalUrl = inputImages(view)[0]!.url;
      expect(detail.rawPartRevisionId).toBe(raw.partRevisionId);
      expect(raw.contentSha256).toBe(sha(raw.contentMarkdown));
      expect(detail.content).toEqual({ text: view, format: 'markdown', resources: [] });
      const expiredUrl = new URL(originalUrl);
      expect(expiredUrl.hostname).toBe('fixture-assets.oss-cn-beijing.aliyuncs.com');
      expiredUrl.searchParams.set('x-oss-date', '20000101T000000Z');
      const expired = view.replace(originalUrl, expiredUrl.href);
      // The save operation resolves the owned object key without fetching/verifying the expired OSS URL.
      const download = await api.inject({ method: 'GET', url: `/api/v1/media/resources/${id}/object` });
      expect(download.statusCode).toBe(404);
      const before = await counts(contentAsset.contentAssetId, f.scope.userId);
      const unchanged = await api.inject({ method: 'PATCH', url: path, headers: { ...headers, 'if-match': contentAsset.etag, 'idempotency-key': randomUUID() }, payload: { parts: { raw: expired } } });
      expect(unchanged.statusCode, unchanged.body).toBe(200); expect(unchanged.json().data.etag).toBe(contentAsset.etag);
      expect(await counts(contentAsset.contentAssetId, f.scope.userId)).toEqual(before);
      expect((await contentAssets.getContentAsset(f.scope, contentAsset.contentAssetId)).parts.raw!.contentMarkdown).toBe(canonical);
      const edited = expired.replace('正文', '客户端编辑').replace('![原图]', '![新说明]');
      const key = randomUUID(), request = { method: 'PATCH' as const, url: path, headers: { ...headers, 'if-match': contentAsset.etag, 'idempotency-key': key }, payload: { parts: { raw: edited } } };
      const addedImage = `![新增](<${(await storage.playback(f.scope, added)).url}>)`;
      for (const parts of [{raw:edited+'\n'+addedImage},{raw:edited,outline:addedImage}]) {
        const rejected = await api.inject({...request,headers:{...request.headers,'idempotency-key':randomUUID()},payload:{parts}});
        expect(rejected.statusCode,rejected.body).toBe(400);
        expect(rejected.json().error.code).toBe('CONTENT_ASSET_IMAGE_ADD_NOT_ALLOWED');
      }
      expect(await counts(contentAsset.contentAssetId,f.scope.userId)).toEqual(before);
      const saved = await api.inject(request);
      expect(saved.statusCode, saved.body).toBe(200); expect(saved.json().data.etag).not.toBe(contentAsset.etag);
      const stored = await contentAssets.getContentAsset(f.scope, contentAsset.contentAssetId);
      expect(stored.parts.raw!.contentMarkdown).toBe(canonical.replace('正文', '客户端编辑').replace('alt="原图"', 'alt="新说明"'));
      expect(stored.parts.raw!.contentSha256).toBe(sha(stored.parts.raw!.contentMarkdown));
      expect(saved.json().data.parts.raw.contentMarkdown).not.toContain('原始 OCR');
      const replay = await api.inject(request);
      expect(replay.statusCode, replay.body).toBe(200); expect(replay.json().data.etag).toBe(stored.etag);
      const stale = await api.inject({ ...request, headers: { ...request.headers, 'idempotency-key': randomUUID() } });
      expect(stale.statusCode, stale.body).toBe(412);
    } finally { await api.close(); }
  });
  it('signs only selected owned file receipts and strips the OSS root prefix exactly once', async () => {
    const f = await fixture(), other = await fixture(), id = randomUUID(), unused = randomUUID();
    const sectionContent = `# 第一节 😀\n\n<KBIMAGE uuid="${id}" alt="拓扑图" />\n`;
    const canonical = sectionContent + `\n# 第二节\n\n<KBIMAGE uuid="${unused}" alt="第二章插图" />\n`;
    const revision = sha(canonical);
    const created = await new RagIngestionRepository(pool,config).create(f.scope, { ossUrl: 'https://fixture.test/a.md', fileName: 'a.md', mimeType: 'text/markdown' });
    const canonicalKey = `extractions/${created.documentVersionId}/${revision}.md`;
    const section = {sectionId:'section-body',kind:'body',title:'第一节',level:0,anchor:'body',headingPath:[],children:[],
      sourceStart:0,sourceEnd:sectionContent.length,byteStart:0,byteEnd:Buffer.byteLength(sectionContent)};
    await root.query(`UPDATE rag_ingestion_versions SET status='SUCCEEDED',content_hash=$2,canonical_content_uri=$3,toc_status='ready',toc=$4::jsonb
      WHERE id=$1`, [created.documentVersionId, revision, canonicalKey, JSON.stringify([section])]);
    for (const assetId of [id, unused]) await root.query(`INSERT INTO rag_document_assets(id,version_id,object_key,sha256,mime_type,byte_size,asset_type,source_asset_key,asset_ref,source_path,upload_status,metadata)
      VALUES($1::uuid,$2,$3,$4,'image/png',1,'image',$1::text,$1::text,$3,'ready',$5::jsonb)`, [assetId, created.documentVersionId, `private/dev/images/${assetId}.png`, sha(assetId), JSON.stringify({ bucket: 'fixture-assets' })]);
    const signUrl = vi.fn(async (key: string) => `https://signed.test/${key}`);
    const read = vi.fn<StoragePort['read']>(async () => { throw new Error('ORIGINAL_IMAGE_READ'); });
    const port = { signUrl, read } as unknown as StoragePort;
    const ossConfig = { ...config, storageDriver: 'aliyun-oss' as const, storageAliyunOss: { endpoint: 'https://oss-cn-beijing.aliyuncs.com', region: 'cn-beijing', bucket: 'fixture-assets', keyPrefix: 'private/dev', accessKeyId: 'fixture', accessKeySecret: 'fixture', secure: true, timeoutMs: 1000, maxBytes: 1000 } };
    const sourceStorage = new StorageService(pool, ossConfig, port);
    const resolver = new RagImageLinks(pool, ossConfig, sourceStorage);
    const request: RagImageRequest = { sourceType: 'file', sourceId: created.documentVersionId, workspaceId: f.workspaceId, sourceRevision: revision, resourceId: id };
    expect((await resolver.resolve(f.scope, [request, request])).get(ragImageKey(request))?.url).toContain(`images/${id}.png`);
    expect(signUrl).toHaveBeenCalledExactlyOnceWith(`images/${id}.png`, 900); expect(read).not.toHaveBeenCalled();
    expect((await resolver.resolve(other.scope, [request])).size).toBe(0);
    expect((await resolver.resolve(f.scope, [{ ...request, workspaceId: other.workspaceId }])).size).toBe(0);
    expect(signUrl).toHaveBeenCalledTimes(1);
    signUrl.mockRejectedValueOnce(new Error('PREVIEW_SIGNING_UNAVAILABLE'));
    expect((await resolver.resolve(f.scope, [request])).size).toBe(0); expect(read).not.toHaveBeenCalled();
    signUrl.mockClear();
    read.mockResolvedValueOnce(Readable.from([sectionContent]));
    const api=await buildBase({config:ossConfig});
    registerRagRoutes(api,new RagIngestionRepository(pool,ossConfig,undefined,resolver),port);
    const url=`/api/v1/rag/ingestions/${created.jobId}/sections/section-body`;
    try {
      const response = await api.inject({url,headers:fixtureScopeHeaders(f.bearer)});
      expect(response.statusCode,response.body).toBe(200);
      expect(response.json().data).toMatchObject({content:sectionContent,sourceStart:0,sourceEnd:sectionContent.length,
        displayMarkdown:expect.stringContaining(`<img src="https://signed.test/images/${id}.png"`)});
      expect(read).toHaveBeenCalledExactlyOnceWith(canonicalKey,{start:0,end:Buffer.byteLength(sectionContent)-1});
      expect(signUrl).toHaveBeenCalledExactlyOnceWith(`images/${id}.png`,900);
    } finally { await api.close(); await sourceStorage.close(); }
  });
  it('reads one bounded text parse manifest and signs only its selected, context-matching receipt', async () => {
    const f = await fixture(), foreign = await fixture(), id = randomUUID(), unused = randomUUID();
    const canonical = `text canonical\n\n<KBIMAGE uuid="${id}" alt="文档原图" />\n`;
    const revision = sha(canonical);
    const job = await new TextIngestionService(pool, config).create(f.scope, { source_type: TextIngestionSourceType.FILE_UPLOAD, origin_resource_uri: 'https://fixture.test/file.pdf' }, randomUUID());
    const task = (await root.query('SELECT t.id,t.input_id FROM text_ingestion_jobs j JOIN tasks t ON t.id=j.current_task_id WHERE j.id=$1', [job.id])).rows[0];
    const prefix = `extractions/${job.id}/${task.id}`, canonicalUri = `${prefix}/${revision}.md`, manifestUri = `${prefix}/${sha('receipts')}.assets.json`;
    await root.query('UPDATE task_inputs SET body=$2 WHERE id=$1', [task.input_id, JSON.stringify({ snapshot: { parser: { sourceResourceId: job.id, parseRunId: task.id } } })]);
    await root.query("UPDATE text_ingestion_jobs SET ingest_status='success',raw_content=$4,content_hash=$2,artifact_uri=$3 WHERE id=$1", [job.id, revision, canonicalUri, canonical]);
    await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1', [task.id, 'xberg-complete:' + Buffer.from(JSON.stringify({ phase: 'complete', canonicalUri, manifestUri })).toString('base64url')]);
    const receipts = [id, unused].map(resourceId => ({ resource_id: resourceId, uuid: resourceId, source_resource_id: job.id, parse_run_id: task.id, bucket: 'fixture-assets', object_key: `private/dev/images/${resourceId}.png`, mime_type: 'image/png' }));
    const read = vi.fn(async (key: string) => { expect(key).toBe(manifestUri); return Readable.from([JSON.stringify(receipts)]); }), signUrl = vi.fn(async (key: string) => `https://signed.test/${key}`);
    const ossConfig = { ...config, storageDriver: 'aliyun-oss' as const, storageAliyunOss: { endpoint: 'https://oss-cn-beijing.aliyuncs.com', region: 'cn-beijing', bucket: 'fixture-assets', keyPrefix: 'private/dev', accessKeyId: 'fixture', accessKeySecret: 'fixture', secure: true, timeoutMs: 1000, maxBytes: 1000 } };
    const sourceStorage = new StorageService(pool, ossConfig, { read, signUrl } as unknown as StoragePort);
    const resolver = new RagImageLinks(pool, ossConfig, sourceStorage);
    const request: RagImageRequest = { sourceType: 'text', sourceId: job.id, workspaceId: f.workspaceId, sourceRevision: revision, resourceId: id };
    expect((await resolver.resolve(f.scope, [request, request])).size).toBe(1);
    expect(read).toHaveBeenCalledTimes(1); expect(signUrl).toHaveBeenCalledExactlyOnceWith(`images/${id}.png`, 900);
    expect((await resolver.resolve(foreign.scope, [request])).size).toBe(0);
    expect((await resolver.resolve(f.scope, [{ ...request, sourceRevision: sha('stale') }])).size).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
    const oversized = Readable.from([Buffer.alloc(DOCUMENT_ASSET_MANIFEST_MAX_BYTES), Buffer.from('x')]);
    read.mockResolvedValueOnce(oversized);signUrl.mockClear();
    expect((await resolver.resolve(f.scope, [request])).size).toBe(0);
    expect(oversized.destroyed).toBe(true);expect(signUrl).not.toHaveBeenCalled();
    const api = await buildBase({config:ossConfig}), service = new TextIngestionService(pool, ossConfig);
    registerTextIngestionRoutes(api, service, sourceStorage, resolver);
    const url = `/api/v1/text-ingestions/${job.id}`, headers = fixtureScopeHeaders(f.bearer);
    try {
      const detail = await api.inject({url, headers});
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.headers['cache-control']).toBe('no-store');
      expect(detail.json().data.raw_content).toContain(`<img src="https://signed.test/images/${id}.png" alt="文档原图"`);
      expect(signUrl).toHaveBeenCalledExactlyOnceWith(`images/${id}.png`, 900);
      expect(await service.get(f.scope, job.id)).toMatchObject({data:{raw_content:canonical}});
      const listing = await api.inject({url:'/api/v1/text-ingestions', headers});
      expect(listing.json().data.items[0].raw_content).toBe(canonical);
      const forbidden = await api.inject({url,headers:fixtureScopeHeaders(foreign.bearer)});
      expect(forbidden.statusCode, forbidden.body).toBe(404);
      expect(read).toHaveBeenCalledTimes(3);
      expect(signUrl).toHaveBeenCalledTimes(1);
      await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1', [task.id, 'xberg-complete:' + Buffer.from(JSON.stringify({ phase: 'complete', canonicalUri, manifestUri: 'other-user/manifest.assets.json' })).toString('base64url')]);
      expect((await api.inject({url,headers})).json().data.raw_content).toBe(canonical);
      expect(read).toHaveBeenCalledTimes(3);
      expect(signUrl).toHaveBeenCalledTimes(1);
    } finally { await api.close(); await sourceStorage.close(); }
  });
});
