// Run with node --import tsx scripts/world-restore-manticore.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ManticoreWorldStore, worldTables } from '../src/integrations/search-index/world.ts';
import { buildChunks, indexSpec, inputHash, splitMaterial } from '../src/modules/external-world/material.ts';
import { readSources, readWorldArticle, readWorldCitation, readWorldFragment } from '../src/modules/external-world/read.ts';

const image = readFileSync(new URL('../deploy/k8s/manticore/environments/test/image.lock', import.meta.url), 'utf8').trim();
const ddl = readFileSync(new URL('../infra/manticore/external-world-v1.sql', import.meta.url), 'utf8');
const docker = (args, input) => execFileSync('docker', args, { input, maxBuffer: 16 * 1024 * 1024, timeout: 45_000 });
assert.match(image, /^docker\.io\/manticoresearch\/manticore:[\d.]+@sha256:[a-f0-9]{64}$/u);
const endpoint = process.env.DOCKER_HOST || docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']).toString();
assert.match(endpoint, /^unix:\/\//u, 'Only a local Docker socket is allowed');
const run = randomUUID();
const cfg = '/tmp/drill/manticore.conf';
const config = `searchd {
  listen = 127.0.0.1:9306:mysql
  listen = 127.0.0.1:9308:http
  data_dir = /var/lib/manticore
  log = /var/lib/manticore/searchd.log
  pid_file = /var/run/manticore/searchd.pid
  query_log = /dev/null
  binlog_flush = 2
}`;
const mysql = 'mysql --no-defaults --protocol=TCP -h127.0.0.1 -P9306 --ssl-mode=DISABLED -N -B --raw';
const backup = `manticore-backup --disable-telemetry --config=${cfg} --backup-dir=/tmp/backup`;

async function instance(archive, exercise) {
  const id = docker(['run', '--detach', '--rm', '--network=none', '--pull=never', '--label', 'huahuo.world.drill=' + run,
    '--tmpfs', '/var/lib/manticore:rw', '--tmpfs', '/tmp:rw', '--env', 'TELEMETRY=0',
    '--entrypoint', '/bin/sleep', image, '180']).toString().trim();
  assert.match(id, /^[a-f0-9]{64}$/u);
  const info = JSON.parse(docker(['inspect', id]).toString())[0];
  assert.equal(info.Config.Labels['huahuo.world.drill'], run);
  const exec = (cmd, input) => docker(['exec', '-i', id, 'bash', '-euc', cmd], input);
  const hostFetch = globalThis.fetch;
  try {
    assert.equal(info.HostConfig.NetworkMode, 'none');
    assert.ok(info.Mounts.every(m => m.Type === 'tmpfs'));
    exec('mkdir -p /tmp/backup /tmp/drill /var/run/manticore');
    if (archive) {
      exec(`tar -C /tmp/backup -xf -
        ${backup} --restore="$(basename /tmp/backup/backup-*)"`, archive);
    } else {
      exec('cat >' + cfg, config);
    }
    exec(`chown manticore:manticore /var/lib/manticore /var/run/manticore
      gosu manticore searchd --config ${cfg}
      for i in {1..80}; do ${mysql} -e 'SELECT 1' >/dev/null 2>&1 && exit 0; sleep 0.1; done
      exit 1`);
    if (archive) {
      const tables = exec(mysql, 'SHOW TABLES;').toString().trim().split('\n').sort();
      assert.deepEqual(tables, [worldTables.articles, worldTables.blocks].map(table => table+'\trt'));
    }
    // On restore the idempotent DDL adds only the missing search table.
    exec(mysql, ddl);
    // Relay requests to the isolated container's own loopback. No ports are published.
    globalThis.fetch = async (url, init) => {
      assert.match(url, /^http:\/\/127\.0\.0\.1:9308\/(bulk|search)$/u);
      const type = url.endsWith('/bulk') ? 'application/x-ndjson' : 'application/json';
      return new globalThis.Response(exec(`cat >/tmp/request
        wget --no-proxy -q -O - --tries=1 --timeout=8 --header='Content-Type: ${type}' --post-file=/tmp/request '${url}'`, init.body));
    };
    return await exercise(new ManticoreWorldStore({url: 'http://127.0.0.1:9308', token:'drill'}), exec);
  } finally {
    globalThis.fetch = hostFetch;
    docker(['stop', '--time', '1', id]);
  }
}

const started = Date.now();
const { archive, citation, intervals, replay } = await instance(null, async (store, exec) => {
  const raw = '甲'.repeat(4095) + '🚀 X7\r\n' + '乙'.repeat(2100);
  const material = { title:'演练', description:'', author:'', coverUrl:'', mediaKind:'video', topics:[],
    publishedMs:0, accessMode:'public', parts:[{part:'subtitle', origin:'platform', text:raw}] };
  const sources = splitMaterial(17, material, 501);
  const parts = sources.map(source => source.info);
  const head = {id:34, article_id:17, record_kind:'head', platform:'bilibili', platform_item_id:'BV-X7',
    source_url:'https://example.invalid/example', title_raw:material.title, description_raw:'', author_name:'',
    cover_url:'', media_kind:material.mediaKind, topics_json:'[]', published_ms:0, first_seen_ms:1, last_seen_ms:1,
    collected_ms:1, material_state:'complete', parts_json:JSON.stringify(parts), active_build_id:7,
    index_spec:indexSpec, access_mode:'public', withdrawn_ms:0};
  head.input_hash = inputHash(head, parts);
  const old = await buildChunks(head, sources, 7, 601);
  await store.insertBlocks(sources.flatMap(s => s.blocks));
  await store.insertChunks(old);
  await store.replaceArticle(head);
  const cross = old.find(c => c.first_block_id !== c.last_block_id && c.body_terms.includes('x7'));
  assert.ok(cross);
  const { text, ...citation } = await readWorldFragment(store, cross.id);
  assert.equal(text, raw.slice(citation.start, citation.end));
  for (const key of [18, 19]) {
    await store.replaceArticle({...head, id:2*key, article_id:key, platform_item_id:'example-'+key,
      material_state:'metadata_only', parts_json:'[]', active_build_id:0, index_spec:'', input_hash:inputHash(head, [])});
  }
  await store.insertWithdrawal(18, 100);
  exec(backup + ' --tables=world_articles_v1,world_source_blocks_v1');
  const archive = exec('tar -C /tmp/backup -cf - .');
  await store.insertWithdrawal(19, 200);
  const [marker] = await store.readArticles([39]);
  assert.equal(marker.record_kind, 'withdrawn');
  const replay = { id:marker.article_id, at:marker.withdrawn_ms };
  return { archive, citation, replay, intervals:old.map(c => [c.start_utf16,c.end_utf16,c.fragment_hash]) };
});

const restoring = Date.now();
await instance(archive, async (store, exec) => {
  // Keep reads closed until later withdrawals have been reapplied. This event is synthetic.
  const heads = await store.readArticles([34, 36, 37, 38, 39]);
  assert.deepEqual(heads.map(r => r.id), [34,36,37,38]);
  assert.equal(heads[0].active_build_id, 7);
  assert.equal(heads[2].withdrawn_ms, 100);
  await store.insertWithdrawal(replay.id, replay.at);
  assert.equal(await readWorldArticle(store, 18), undefined);
  assert.equal(await readWorldArticle(store, 19), undefined);
  const head = {...heads[0], active_build_id:0, index_spec:''};
  await store.replaceArticle(head);
  assert.deepEqual(await store.readChunks([601]), []);
  const verified = await readWorldArticle(store, 17);
  const restored = await readSources(store, verified.head);
  const original = await readWorldCitation(store, citation);
  assert.ok(original.text.includes('🚀 X7'));
  await assert.rejects(readWorldCitation(store, {...citation, hash:'0'.repeat(64)}));
  const readable = Date.now();
  const fresh = await buildChunks(verified.head, restored, 8, 801);
  await store.insertChunks(fresh);
  const rows = await store.readChunks(fresh.map(c => c.id));
  assert.deepEqual(rows.map(c => [c.start_utf16,c.end_utf16,c.fragment_hash]), intervals);
  await store.replaceArticle({...verified.head, active_build_id:8, index_spec:indexSpec});
  // The term occurs in the overlap. Both fragments must resolve from the restored blocks.
  const matches = exec(mysql, "SELECT id FROM world_search_chunks_v1 WHERE MATCH('x7') ORDER BY id ASC;")
    .toString().trim().split('\n').map(Number);
  assert.deepEqual(matches, [804, 805]);
  assert.deepEqual(await readWorldFragment(store, matches[0]), original);
  assert.ok((await readWorldFragment(store, matches[1])).text.includes('🚀 X7'));
  console.log(JSON.stringify({ archiveBytes:archive.length, blocks:restored[0].blocks.length, chunks:rows.length,
    articleUtf16:restored[0].text.length, interval:[citation.start,citation.end], matches,
    restoreToReadMs:readable-restoring, restoreToSearchMs:Date.now()-restoring, totalMs:Date.now()-started }));
});
