import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

// Build from committed regular source blobs. No credentials, git metadata or checkout configuration are packaged.
const [name, checkout, revision, output] = process.argv.slice(2);
const paths = { app: /^lib\/[\w./-]+\.dart$/, server: /^src\/[\w./-]+\.ts$/ };
if (!Object.hasOwn(paths, name) || !/^[a-f0-9]{40}$/.test(revision) || !output)
  throw Error('Expected app|server, checkout, full commit SHA, output directory');
const git = (args, input) => execFileSync('git', ['-C', checkout, ...args], { input, maxBuffer: 64 * 1024 * 1024 });
const entries = git(['ls-tree', '-rzl', revision])
  .toString()
  .split('\0')
  .flatMap((item) => {
    const row = /^100(?:644|755) blob ([a-f0-9]{40})\s+(\d+)\t(.+)$/.exec(item);
    return row && Number(row[2]) <= 300_000 && paths[name].test(row[3]) && !/\.(?:g|freezed|gen)\.dart$/.test(row[3])
      ? [[row[1], row[3]]]
      : [];
  });
if (!entries.length) throw Error('No source files');
const batch = git(['cat-file', '--batch'], entries.map((e) => e[0]).join('\n') + '\n');
let cursor = 0;
const files = entries
  .map(([oid, path]) => {
    const end = batch.indexOf(10, cursor),
      [hash, kind, length] = batch.toString('ascii', cursor, end).split(' ');
    if (hash !== oid || kind !== 'blob') throw Error('Invalid source blob');
    const body = batch.toString('utf8', end + 1, end + 1 + Number(length));
    cursor = end + 2 + Number(length);
    if (/-----BEGIN [^-]{0,40}PRIVATE KEY-----/.test(body) && /(?:\r?\n)[A-Za-z0-9+/=]{60,}/.test(body)) return null;
    const safe = body
      .split('\n')
      .map((line) =>
        /(?:\b(?:sk-|ghp_|github_pat_|LTAI|AKIA)[A-Za-z0-9_-]{10,}|:\/\/[^ /:@'"]+:[^ /@'"]+@|(?:password|secret|api[_-]?key)\s*[:=]\s*['"][^'"]{8,}['"])/i.test(
          line,
        )
          ? '// [private literal omitted]'
          : line,
      );
    return [path, safe.join('\n')];
  })
  .filter(Boolean);
const packed = gzipSync(JSON.stringify({ name, revision, files }), { level: 9 });
const digest = createHash('sha256').update(packed).digest('hex');
writeFileSync(join(output, digest + '.gz'), packed, { mode: 0o600 });
console.log(JSON.stringify({ name, revision, digest, files: files.length }));
