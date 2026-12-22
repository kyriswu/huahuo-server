import { createHash } from 'node:crypto';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { StoragePort } from '../storage/port.js';
import { exploreGraph, graphHints, parseCodeGraph, type CodeGraph, type GraphDirection } from './code-graph.js';

const repositories = {
  app: { repository: 'kyriswu/huahuo-ai', branch: 'main' },
  server: { repository: 'kyriswu/huahuo-server', branch: 'test' },
  agent: { repository: 'kyriswu/huahuo-agent', branch: 'test' },
  auth: { repository: 'kyriswu/huahuo-auth', branch: 'main' },
  'doc-parse': { repository: 'kyriswu/huahuo-doc-parse', branch: 'main' },
  funasr: { repository: 'kyriswu/huahuo-funasr', branch: 'main' },
  monitor: { repository: 'kyriswu/huahuo-monitor', branch: 'main' },
  parse: { repository: 'kyriswu/huahuo-parse', branch: 'main' },
  harness: { repository: 'kyriswu/huahuo-harness', branch: 'main' },
} as const;
export type CodeRepository = keyof typeof repositories;
export type CodeSnapshot = 'latest'|'previous';
type PriorVersion = {revision:string;digest:string;indexedAt:string};
interface Version {
  revision: string;
  digest: string;
  format: 1 | 2;
  indexedAt?: string;
  previous?: PriorVersion;
}
export type CodePins = Partial<Record<CodeRepository|`${CodeRepository}:previous`, Version>>;
const fallback: Partial<Record<CodeRepository,Version>> = {
  app: {
    format: 1,
    revision: '8a877a3cbc9f87c5cf0879e6bb5755decf65dc6b',
    digest: '1ed78f078590797eb649568582552bd13e8ca97784043981da5a82a08ed9cff8',
  },
  server: {
    format: 1,
    revision: '77780e0f2a897270743b9c6193db3ec05f26a4ee',
    digest: 'd535b32f1753cbecc05bbdd4f0e0299a710b64cf647ff6555ccfc86412789b73',
  },
};
const sha = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const unpack = promisify(gunzip);
const backendRepositories:CodeRepository[]=['server','auth','doc-parse','funasr','monitor','parse'];
type Indexed = { version: Version; files: Map<string,string[]>; graph?:CodeGraph };
type Hit = {path:string;line:number;text:string};
const place = (x:Hit) => x.path + ':' + x.line + ' ' + x.text;

function label(repo:CodeRepository, index:Indexed) {
  const version = index.version;
  return repo+'@'+version.revision.slice(0,12)+' ('+repositories[repo].branch+
    (version.format===2?', CodeGraph, 索引时间 '+version.indexedAt: ', 固定源码快照')+')';
}

export class CodeIndex {
  private readonly cache = new Map<string, Promise<Indexed>>();
  constructor(private readonly storage: Pick<StoragePort, 'read'>) {}

  private async bytes(key:string,limit:number,signal?:AbortSignal) {
    const timed=AbortSignal.timeout(20000);
    const stream=await this.storage.read(key,undefined,undefined,signal?AbortSignal.any([signal,timed]):timed);
    const chunks:Buffer[]=[];
    let size=0;
    try {
      for await (const item of stream) {
        signal?.throwIfAborted();
        const part=Buffer.from(item);
        size+=part.length;
        if(size>limit)throw Error('CODE_INDEX_LIMIT');
        chunks.push(part);
      }
    } finally {stream.destroy();}
    return Buffer.concat(chunks);
  }

  private async latest(repo:CodeRepository,signal?:AbortSignal):Promise<Version> {
    try {
      const manifest=JSON.parse((await this.bytes('diagnostics/catalog/'+repo+'/latest.json',16384,signal)).toString());
      if(manifest.format!==2 || manifest.name!==repo || manifest.repository!==repositories[repo].repository ||
         manifest.branch!==repositories[repo].branch || !sha.test(manifest.revision)||!digestPattern.test(manifest.digest)||
         typeof manifest.indexedAt!=='string'||!Number.isFinite(Date.parse(manifest.indexedAt)))
        throw Error('CODE_MANIFEST_INVALID');
      const prior=manifest.previous;
      const previous=prior&&sha.test(prior.revision)&&digestPattern.test(prior.digest)&&typeof prior.indexedAt==='string'&&
        Number.isFinite(Date.parse(prior.indexedAt))&&prior.revision!==manifest.revision
        ? {revision:prior.revision,digest:prior.digest,indexedAt:prior.indexedAt} : undefined;
      return {format:2,revision:manifest.revision,digest:manifest.digest,indexedAt:manifest.indexedAt,previous};
    } catch {
      signal?.throwIfAborted();
      const previous=fallback[repo];
      if(previous)return previous;
      throw Error('CODE_INDEX_UNAVAILABLE');
    }
  }

  private async load(repo:CodeRepository,version:Version,signal?:AbortSignal):Promise<Indexed> {
    if(!sha.test(version.revision)||!digestPattern.test(version.digest)||![1,2].includes(version.format))throw Error('CODE_REVISION_INVALID');
    if(version.format===1 && (fallback[repo]?.digest!==version.digest||fallback[repo]?.revision!==version.revision))
      throw Error('CODE_REVISION_INVALID');
    const folder=version.format===2?'diagnostics/catalog/'+repo+'/':'diagnostics/source/';
    const packed=await this.bytes(folder+version.digest+'.gz',16*1024*1024,signal);
    if(createHash('sha256').update(packed).digest('hex')!==version.digest)throw Error('CODE_INDEX_INVALID');
    const data=JSON.parse((await unpack(packed,{maxOutputLength:64*1024*1024})).toString());
    if(data.revision!==version.revision||data.name!==repo||!Array.isArray(data.files)||
       (version.format===2&&(data.format!==2||data.repository!==repositories[repo].repository||data.branch!==repositories[repo].branch)))
      throw Error('CODE_REVISION_INVALID');
    const files=new Map<string,string[]>();
    for(const row of data.files){
      if(!Array.isArray(row)||row.length!==2||typeof row[0]!=='string'||typeof row[1]!=='string'||
        row[0].startsWith('/')||row[0].split('/').some((part:string)=>part==='..'||part==='.')||files.has(row[0]))
        throw Error('CODE_INDEX_INVALID');
      files.set(row[0],row[1].split('\n'));
    }
    const graph=version.format===2?parseCodeGraph(data.graph,files):undefined;
    return {version,files,graph};
  }

  private async index(repo:CodeRepository,pins:CodePins,signal?:AbortSignal,snapshot:CodeSnapshot='latest') {
    if(!Object.hasOwn(repositories,repo))throw Error('CODE_REPO_UNKNOWN');
    // Keep a consistent Git revision throughout an investigation and across its
    // Redis checkpoints. A new turn resolves the latest published manifest.
    const latest=pins[repo]??await this.latest(repo,signal);
    pins[repo]=latest;
    const pinKey=snapshot==='previous'?`${repo}:previous` as const:repo;
    let version=pins[pinKey];
    if(!version){
      if(snapshot==='latest')version=latest;
      else if(latest.previous)version={...latest.previous,format:2};
      else if(fallback[repo]&&fallback[repo]!.revision!==latest.revision)version=fallback[repo];
      if(!version)throw Error('CODE_PREVIOUS_UNAVAILABLE');
      pins[pinKey]=version;
    }
    const key=repo+'/'+version.digest;
    let result=this.cache.get(key);
    if(result)this.cache.delete(key);
    else result=this.load(repo,version,signal).catch(error=>{this.cache.delete(key);throw error;});
    this.cache.set(key,result);
    // All-repository searches load one pack at a time. Keep memory bounded for
    // concurrent Admin requests and uploaded-log parsing.
    if(this.cache.size>2)this.cache.delete(this.cache.keys().next().value!);
    return result;
  }

  private async matches(index:Indexed,term:string,prefix:string,limit:number,signal?:AbortSignal) {
    const needle=term.toLowerCase(),alias=needle.replace(/[-_. ]/g,'');
    const aliases=/^[a-z][a-z0-9._ -]{3,90}$/i.test(term);
    const hits: (Hit & { score: number })[] = [];
    const rank = (a: { score:number }, b: { score:number }) => b.score - a.score;
    function collect(hit:Hit, score:number) {
      hits.push({...hit,score});
      if(hits.length>=Math.max(32,limit*3)) {
        hits.sort(rank);
        hits.length=limit;
      }
    }
    let visited=0;
    for(const [path,lines] of index.files){
      if(++visited%24===0){signal?.throwIfAborted();await new Promise<void>(done=>setImmediate(done));}
      if(!path.startsWith(prefix))continue;
      const lowerPath=path.toLowerCase(),filename=lowerPath.split('/').at(-1)!;
      const code=/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|dart|sql|proto)$/i.test(path);
      const support=/(?:^|\/)(?:tests?|__tests__|fixtures|docs)(?:\/|$)/i.test(path)||/\.(?:test|spec)\./i.test(path);
      const backend=/^(?:src|lib)\//.test(path);
      const base=(code?30:0)+(backend?20:0)-(support?35:0);
      const nameHit=filename.includes(needle);
      if(lowerPath.includes(needle))collect({path,line:1,text:'[文件名匹配]'},base+(nameHit?48:15));
      let matchedInFile=0;
      for(let i=0;i<lines.length;i++){
        const line=lines[i]!,lower=line.toLowerCase(),at=lower.indexOf(needle);
        if(at<0&&!(aliases&&lower.replace(/[-_. ]/g,'').includes(alias)))continue;
        const publicRoute=code&&/\b(?:app|router|server)\.(?:get|post|put|patch|delete)\b/i.test(line)&&/['"\x60]\/api\/v\d\//i.test(line);
        const defines=code&&/\b(?:function|class|def|func|interface|type)\s+\w+/i.test(line);
        const score=base+(nameHit?15:0)+(at>=0?8:0)+(publicRoute?85:0)+(defines?35:0)-Math.min(16,matchedInFile++);
        collect({path,line:i+1,text:line.slice(Math.max(0,at-80),at<0?320:at+220).trim()},score);
      }
    }
    return hits.sort(rank).slice(0,limit);

  }

  private async searchMatches(index:Indexed,term:string,prefix:string,limit:number,signal?:AbortSignal) {
    let matched=term,hits=await this.matches(index,term,prefix,limit,signal);
    if(!hits.length&&/\p{Script=Han}/u.test(term)){
      const words=[...new Intl.Segmenter('zh',{granularity:'word'}).segment(term)].filter(s=>s.isWordLike).map(s=>s.segment);
      const fragments=new Set<string>();
      for(let length=Math.min(words.length-1,3);length>=1&&fragments.size<6;length--)
        for(let i=0;i+length<=words.length&&fragments.size<6;i++){
          const part=words.slice(i,i+length).join('');
          if(part.length>=2&&part!==term)fragments.add(part);
        }
      for(const part of fragments){
        hits=await this.matches(index,part,prefix,limit,signal);
        if(hits.length){matched=part;break;}
      }
    }
    return {hits,matched};
  }

  async search(repo:CodeRepository|'all',term:string,prefix:string,offset:number,pins:CodePins={},signal?:AbortSignal,snapshot:CodeSnapshot='latest') {
    if(repo==='all'){
      const results:string[]=[],unavailable:string[]=[];
      for(const name of backendRepositories){
        try {
          const index=await this.index(name,pins,signal,snapshot);
          const {hits,matched}=await this.searchMatches(index,term,prefix,offset+4,signal);
          const hints=graphHints(index.graph,term,prefix,2);
          const page=hits.slice(offset,offset+3);
          if(page.length||hints.length)results.push([label(name,index)+(matched!==term?' 命中片段 '+matched:''),...hints,...page.map(place)].join('\n').slice(0,800));
        } catch {signal?.throwIfAborted();unavailable.push(name);}
      }
      return ['主要后端仓库搜索 '+term,...results,...(!results.length?['可读的源码索引中未找到。']:[]),
        ...(unavailable.length?['未能读取索引：'+unavailable.join('、')]:[])].join('\n').slice(0,5100);
    }
    const index=await this.index(repo,pins,signal,snapshot);
    const {hits,matched}=await this.searchMatches(index,term,prefix,offset+17,signal);
    const page=hits.slice(offset,offset+16),hints=graphHints(index.graph,term,prefix);
    const result=[label(repo,index)+' 搜索 '+term+(matched===term?'':'（完整文案无匹配，以下命中片段「'+matched+'」）'),
      ...page.slice(0,6).map(place),...(hints.length?['CodeGraph 符号定义：',...hints]:[])];
    if(!hits.length)return [...result,...(!hints.length?['未找到。']:[])].join('\n');
    if(hits.length>offset+16)result.push('后面还有匹配，可继续翻页。');
    // A localized log event may connect the App to the server route.
    const keys=new Set<string>();
    for(const hit of page){
      for(const item of hit.text.matchAll(/['"]((?:\/api\/v\d\/[A-Za-z0-9./:_-]+|[a-z][a-z0-9]+(?:[_-][a-z0-9]+)+))['"]/g)){
        if(keys.size>=3)break;
        keys.add(item[1]!);
      }
    }
    const cross:CodeRepository|undefined=repo==='app'&&snapshot==='latest'?'server':undefined;
    for(const key of keys){
      const local=await this.matches(index,key,'',12,signal);
      const other=cross?await this.index(cross,pins,signal,snapshot).catch(()=>undefined):undefined;
      if(!other&&signal?.aborted)signal.throwIfAborted();
      const groups:{name:CodeRepository;source:Indexed;hits:Hit[]}[]=[{name:repo,source:index,hits:local},
        ...(other&&cross?[{name:cross,source:other,hits:await this.matches(other,key,'',8,signal)}]:[])];
      for(const group of groups){
        const refs=group.hits.filter(x=>!page.some(y=>group.name===repo&&y.path===x.path&&y.line===x.line))
          .sort((a,b)=>Number(/\/api\/|['"](?:GET|POST|PUT|DELETE|PATCH)['"]/.test(b.text))-Number(/\/api\/|['"](?:GET|POST|PUT|DELETE|PATCH)['"]/.test(a.text)));
        if(refs.length)result.push('同一标识 '+key+' 在 '+label(group.name,group.source)+' 的引用：',...refs.slice(0,3).map(place));
      }
    }
    return [...result,...page.slice(6).map(place)].join('\n').slice(0,5100);
  }

  async read(repo:CodeRepository,path:string,line:number,pins:CodePins={},signal?:AbortSignal,snapshot:CodeSnapshot='latest') {
    const index=await this.index(repo,pins,signal,snapshot),lines=index.files.get(path);
    if(!lines||line>lines.length)return label(repo,index)+' 中查不到这处代码。';
    const from=Math.max(0,line-13);
    return label(repo,index)+' '+path+'\n'+lines.slice(from,Math.min(lines.length,line+18))
      .map((s,i)=>from+i+1+' '+s.slice(0,380)).join('\n');
  }

  async explore(repo:CodeRepository,symbol:string,prefix:string,direction:GraphDirection,pins:CodePins={},signal?:AbortSignal,snapshot:CodeSnapshot='latest') {
    const index=await this.index(repo,pins,signal,snapshot);
    if(!index.graph)return label(repo,index)+' 可读源码文本。\n'+await this.search(repo,symbol,prefix,0,pins,signal,snapshot);
    return label(repo,index)+'\n'+exploreGraph(index.graph,symbol,prefix,direction).slice(0,4800);
  }
}
