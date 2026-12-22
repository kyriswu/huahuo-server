import { createHash } from 'node:crypto';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { StoragePort } from '../storage/port.js';

const catalog = {
  app: {
    revision: '8a877a3cbc9f87c5cf0879e6bb5755decf65dc6b',
    digest: '1ed78f078590797eb649568582552bd13e8ca97784043981da5a82a08ed9cff8',
  },
  server: {
    revision: '77780e0f2a897270743b9c6193db3ec05f26a4ee',
    digest: 'd535b32f1753cbecc05bbdd4f0e0299a710b64cf647ff6555ccfc86412789b73',
  },
};
type Repo = keyof typeof catalog;
const unpack = promisify(gunzip);
export class CodeIndex {
  private readonly cache = new Map<Repo, Promise<Map<string, string[]>>>();
  constructor(private readonly storage: Pick<StoragePort, 'read'>) {}
  private async load(repo: Repo) {
    const { digest, revision } = catalog[repo];
    const stream = await this.storage.read(
      'diagnostics/source/' + digest + '.gz',
      undefined,
      undefined,
      AbortSignal.timeout(10_000),
    );
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const item of stream) {
        const part = Buffer.from(item);
        size += part.length;
        if (size > 8_000_000) throw Error('CODE_INDEX_LIMIT');
        chunks.push(part);
      }
    } finally {
      stream.destroy();
    }
    const packed = Buffer.concat(chunks);
    if (createHash('sha256').update(packed).digest('hex') !== digest) throw Error('CODE_INDEX_INVALID');
    const data = JSON.parse((await unpack(packed, { maxOutputLength: 40_000_000 })).toString());
    if (data.revision !== revision || data.name !== repo) throw Error('CODE_REVISION_INVALID');
    return new Map<string, string[]>(
      (data.files as [string, string][]).map(([path, text]) => [path, text.split('\n')]),
    );
  }
  private index(repo: Repo) {
    if (!Object.hasOwn(catalog, repo)) throw Error('CODE_REPO_UNKNOWN');
    let result = this.cache.get(repo);
    if (!result) {
      result = this.load(repo).catch((error) => {
        this.cache.delete(repo);
        throw error;
      });
      this.cache.set(repo, result);
    }
    return result;
  }
  private async matches(repo: Repo, term: string, prefix: string, limit: number) {
    const files = await this.index(repo),
      needle = term.toLowerCase(),
      alias = needle.replace(/[-_. ]/g, '');
    // Event names often use snake_case in telemetry and kebab-case in HTTP routes.
    const aliases = /^[a-z][a-z0-9._ -]{3,90}$/i.test(term);
    const hits: { path: string; line: number; text: string }[] = [];
    let visited = 0;
    for (const [path, lines] of files) {
      if (++visited % 24 === 0) await new Promise<void>((done) => setImmediate(done));
      if (!path.startsWith(prefix)) continue;
      if (path.toLowerCase().includes(needle)) hits.push({ path, line: 1, text: '[文件名匹配]' });
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!,
          lower = line.toLowerCase();
        const at = lower.indexOf(needle);
        if (at >= 0 || (aliases && lower.replace(/[-_. ]/g, '').includes(alias))) {
          hits.push({ path, line: i + 1, text: line.slice(Math.max(0, at - 80), at < 0 ? 320 : at + 220).trim() });
        }
        if (hits.length >= limit) break;
      }
      if (hits.length >= limit) break;
    }
    return hits;
  }
  async search(repo: Repo, term: string, prefix: string, offset: number) {
    let matched = term;
    let hits = await this.matches(repo, term, prefix, offset + 17);
    if (!hits.length && /\p{Script=Han}/u.test(term)) {
      // Localized event descriptions can concatenate a feature label with a shared operation and outcome.
      const words = [...new Intl.Segmenter('zh', {granularity:'word'}).segment(term)].filter(s=>s.isWordLike).map(s=>s.segment);
      const fragments = new Set<string>();
      for(let length=Math.min(words.length-1,3);length>=1&&fragments.size<6;length--) {
        for(let i=0;i+length<=words.length&&fragments.size<6;i++) {
          const part=words.slice(i,i+length).join('');
          if(part.length>=2&&part!==term)fragments.add(part);
        }
      }
      for(const part of fragments){
        hits=await this.matches(repo,part,prefix,offset+17);
        if(hits.length){matched=part;break;}
      }
    }
    const page=hits.slice(offset,offset+16);
    const place = (x: { path: string; line: number; text: string }) => x.path + ':' + x.line + ' ' + x.text;
    const result = [repo + '@' + catalog[repo].revision.slice(0, 12) + ' 搜索 ' + term + (matched===term?'':'（完整文案无匹配，以下命中片段「'+matched+'」）'), ...page.slice(0,6).map(place)];
    if (!hits.length) return result[0] + '\n未找到。';
    if (hits.length > offset + 16) result.push('后面还有匹配，可继续翻页。');
    // A translated label often sits beside the actual event key or API path. Include
    // its uses in both repositories so that assembled UI text has a concrete next hop.
    const keys = new Set<string>();
    for (const hit of page) {
      for (const item of hit.text.matchAll(
        /['"]((?:\/api\/v\d\/[A-Za-z0-9./:_-]+|[a-z][a-z0-9]+(?:[_-][a-z0-9]+)+))['"]/g,
      )) {
        if (keys.size >= 3) break;
        keys.add(item[1]!);
      }
    }
    const cross = repo === 'app' ? 'server' : 'app';
    for (const key of keys) {
      const groups = await Promise.all([
        this.matches(repo, key, '', 12),
        this.matches(cross, key, '', 8).catch(() => []),
      ]);
      for (const [i, found] of groups.entries()) {
        const name = i === 0 ? repo : cross;
        const refs = found
          .filter((x) => !page.some((y) => i === 0 && y.path === x.path && y.line === x.line))
          .sort(
            (a, b) =>
              Number(/\/api\/|['"](?:GET|POST|PUT|DELETE|PATCH)['"]/.test(b.text)) -
              Number(/\/api\/|['"](?:GET|POST|PUT|DELETE|PATCH)['"]/.test(a.text)),
          );
        if (refs.length)
          result.push(
            '同一标识 ' + key + ' 在 ' + name + '@' + catalog[name].revision.slice(0, 12) + ' 的引用：',
            ...refs.slice(0, 3).map(place),
          );
      }
    }
    return [...result,...page.slice(6).map(place)].join('\n');
  }

  async read(repo: Repo, path: string, line: number) {
    const lines = (await this.index(repo)).get(path);
    if (!lines || line > lines.length) return '该版本中查不到这处代码。';
    const from = Math.max(0, line - 13);
    return (
      repo +
      '@' +
      catalog[repo].revision.slice(0, 12) +
      ' ' +
      path +
      '\n' +
      lines
        .slice(from, Math.min(lines.length, line + 18))
        .map((s, i) => from + i + 1 + ' ' + s.slice(0, 380))
        .join('\n')
    );
  }
}
