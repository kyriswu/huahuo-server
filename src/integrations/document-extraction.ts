import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EnabledDocumentExtractionConfig } from '../config/document-extraction.js';
import { assertCompleteExtractionConfig } from '../config/document-extraction.js';
import type { ParserContext } from '../lib/document-parser-machine/index.js';
import { ServiceHttpClient, ServiceHttpError, readJsonResponse } from './http-client.js';
import { ParserExecutionError,ParserExecutionDeferred } from '../lib/document-parser-machine/index.js';
import {inputImages, type InputImage} from '../lib/markdown-images.js';

export interface FileContext { source_resource_id: string; parse_run_id: string }
export interface ExtractionFile { url: string; fileName: string; mimeType: string;source_resource_id?:string;parse_run_id?:string; }
export interface UploadedResource extends FileContext {
  resource_id: string; uuid: string; bucket: string; object_key: string; sha256: string; bytes: number;
  mime_type: string; etag: string; [key: string]: unknown;
}
export interface ExtractionDocument extends FileContext {
  content: string; content_format: 'kb-markdown-v1'; input_index: number; mime_type: string;
  images: Array<Record<string, unknown> & { resource_id: string; uuid: string }>;
  kb: Record<string, unknown> & { uploaded_resources: UploadedResource[] };
  [key: string]: unknown;
}
export interface ExtractionResponse {
  summary: { inputs: number; results: number; errors: number; [key: string]: unknown };
  results: Array<Record<string,unknown>&{content:string;input_index:number}>; errors: unknown[];
}
export class DocumentExtractionError extends ParserExecutionError {
  constructor(code: string, outcome: 'settled' | 'unknown', readonly retryable = false,readonly statusCode?:number,readonly terminalState?:string, options?:ErrorOptions) { super(code, outcome, options); this.name = 'DocumentExtractionError'; }
}
export const validUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const structuredDocumentFailures = new Map<string, readonly [string, boolean]>([
  ['DOCUMENT_EXTRACTION_INPUT_INVALID', ['input', false]],
  ['DOCUMENT_EXTRACTION_LIMIT_EXCEEDED', ['limit', false]],
  ['DOCUMENT_EXTRACTION_CONVERSION_FAILED', ['conversion', true]],
  ['DOCUMENT_EXTRACTION_STORAGE_FAILED', ['storage', true]],
  ['DOCUMENT_EXTRACTION_RESOURCE_INTEGRITY_FAILED', ['storage', false]],
  ['DOCUMENT_EXTRACTION_WORKER_EXITED', ['worker', true]],
  ['DOCUMENT_EXTRACTION_WORKER_TIMEOUT', ['worker', true]],
  ['DOCUMENT_EXTRACTION_IO_FAILED', ['conversion', true]],
]);

/** Stable diagnostics from the parser wire contract. Unknown provider errors
 * retain the retry budget; arbitrary provider text never becomes a task code. */
export function documentFileFailure(response: ExtractionResponse): DocumentExtractionError {
  const { error, message, code, stage, retryable } = object(response.errors[0]);
  if (code !== undefined) {
    // Only the agreed code/stage/retry triple can end a retry budget. Older
    // providers have no code and keep their existing classification.
    const known = typeof code === 'string' ? structuredDocumentFailures.get(code) : undefined;
    if (known && typeof code === 'string' && stage === known[0] && retryable === known[1])
      return new DocumentExtractionError(code, 'settled', known[1]);
    return new DocumentExtractionError('DOCUMENT_EXTRACTION_FAILED', 'settled', true);
  }
  switch (error) {
    case 'WorkerProcessExited': return new DocumentExtractionError('DOCUMENT_EXTRACTION_WORKER_EXITED', 'settled', true);
    case 'TimeoutError': return new DocumentExtractionError('DOCUMENT_EXTRACTION_WORKER_TIMEOUT', 'settled', true);
    case 'OSError': return new DocumentExtractionError('DOCUMENT_EXTRACTION_IO_FAILED', 'settled', true);
    case 'RuntimeError': return new DocumentExtractionError('DOCUMENT_EXTRACTION_PROVIDER_FAILED', 'settled', true);
    case 'ValueError':
      if (message === 'page_range is supported only for PDF inputs' || message === "page_range exceeds the input's page count")
        return new DocumentExtractionError('DOCUMENT_EXTRACTION_INPUT_INVALID', 'settled');
  }
  return new DocumentExtractionError('DOCUMENT_EXTRACTION_FAILED', 'settled', true);
}

function resultImages(content: string): InputImage[] {
  try { return inputImages(content); } catch { return protocol(); }
}
function literalImageExamples(content: string, images: readonly InputImage[]): string {
  const parts: string[] = [];
  let offset = 0;
  for (const { nodeStart, nodeEnd } of images) {
    if (nodeStart < offset) protocol();
    const literal = content.slice(nodeStart, nodeEnd)
      .replace(/[&!<>[\]\\`*_]/gu, char => `&#${char.charCodeAt(0)};`);
    parts.push(content.slice(offset, nodeStart), literal);
    offset = nodeEnd;
  }
  parts.push(content.slice(offset));
  return parts.join('');
}

function protocol():never { throw new DocumentExtractionError('DOCUMENT_EXTRACTION_RESPONSE_INVALID', 'settled'); }
export function validateExtractionResponse(value: unknown, contexts: readonly (FileContext|null)[], nativeOriginal=false): ExtractionResponse {
  const body = object(value), summary = object(body.summary);
  const { errors, results } = body;
  if (!Array.isArray(errors) || !Array.isArray(results) || summary.inputs !== contexts.length) protocol();
  if (summary.results !== results.length || summary.errors!==errors.length) protocol();
  const covered=new Set<number>();
  for (const rawError of errors) {
    const error = object(rawError);
    if (error.input_index !== undefined && error.index !== undefined && error.input_index !== error.index) protocol();
    const index = error.input_index === undefined ? error.index : error.input_index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= contexts.length || covered.has(index)) protocol();
    covered.add(index);
  }
  let rewritten: ExtractionResponse | undefined;
  results.forEach((raw: unknown, position: number) => {
    const doc = object(raw),i=doc.input_index;
    if(typeof i!=='number'||!Number.isInteger(i)||i<0||i>=contexts.length||covered.has(i)||typeof doc.content!=='string')protocol();
    covered.add(i);const context=contexts[i]!;
    if(context===null)return; // Independent image OCR keeps its existing response semantics.
    if (doc.source_resource_id !== context.source_resource_id || doc.parse_run_id !== context.parse_run_id
      || doc.content_format !== 'kb-markdown-v1' || typeof doc.content !== 'string' || (!nativeOriginal && !doc.content.trim()) || !Array.isArray(doc.images)) protocol();
    const kb = object(doc.kb), receipts = kb.uploaded_resources;
    if (!Array.isArray(receipts)) protocol();
    const ids = new Map<string, UploadedResource>();
    for (const rawReceipt of receipts) {
      const r = object(rawReceipt);
      if (!validUuid(r.resource_id) || r.uuid !== r.resource_id || r.source_resource_id !== context.source_resource_id || r.parse_run_id !== context.parse_run_id
        || typeof r.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.sha256) || typeof r.bytes !== 'number' || !Number.isSafeInteger(r.bytes) || r.bytes <= 0
        || typeof r.mime_type !== 'string' || !r.mime_type.startsWith('image/') || typeof r.bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{2,62}$/.test(r.bucket)
        || typeof r.object_key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,1023}$/.test(r.object_key) || r.object_key.includes('..') || r.object_key.includes('//')
        || typeof r.etag !== 'string' || !r.etag) protocol();
      // Repeated page images can reuse one uploaded object. Require the same
      // ownership and storage receipt, while preserving per-occurrence metadata.
      const previous = ids.get(r.resource_id);
      if (previous && ['uuid','bucket','object_key','sha256','bytes','mime_type','etag','source_resource_id','parse_run_id'].some(key => previous[key] !== r[key])) protocol();
      ids.set(r.resource_id, r as UploadedResource);
    }
    for (const rawImage of doc.images) {
      const image = object(rawImage), receipt = typeof image.resource_id === 'string' ? ids.get(image.resource_id) : undefined;
      if (!receipt || image.uuid !== image.resource_id || image.sha256 !== receipt.sha256 || image.bytes !== receipt.bytes || image.mime_type !== receipt.mime_type) protocol();
      if (['data', 'base64', 'data_base64', 'bytes_array', 'path', 'file_path', 'local_path', 'container_path'].some(key => key in image)) protocol();
    }
    const images = resultImages(doc.content);
    const examples = images.filter(image => image.kind !== 'kbimage');
    for (const image of images) {
      if (image.kind === 'kbimage' && !ids.has(image.url.slice('asset://'.length))) protocol();
    }
    if (examples.length) {
      // A native PDF can contain printed Markdown image syntax alongside exported images.
      if (!nativeOriginal || doc.mime_type !== 'application/pdf') protocol();
      rewritten ??= { ...(value as ExtractionResponse), results: [...results] };
      rewritten.results[position] = { ...doc, input_index: i, content: literalImageExamples(doc.content, examples) };
    }
    if (Array.isArray(kb.blocks)) for (const rawBlock of kb.blocks) {
      const block = object(rawBlock);
      if (block.source_resource_id !== context.source_resource_id || block.parse_run_id !== context.parse_run_id) protocol();
      if (block.resource_id !== null && block.resource_id !== undefined && (typeof block.resource_id !== 'string' || !ids.has(block.resource_id))) protocol();
    }
  });
  if(covered.size!==contexts.length)protocol();
  return rewritten ?? value as ExtractionResponse;
}

// Docling accepts the original as a multipart file streamed from pinned storage.
export interface NativeDocumentOptions { ocrEnabled?: boolean; nativeFastPath?: boolean; }
export interface DocumentSubmission { jobId: string; submitBy: number }

function nativeFileBody(stream:Readable,file:ExtractionFile,contexts:(FileContext|null)[],callbackUrl:string|undefined,
  headers:Headers,exportImages:boolean,options?:NativeDocumentOptions) {
  const boundary='huahuo-'+randomUUID();
  headers.set('Content-Type','multipart/form-data; boundary='+boundary);
  const fields: Record<string,string> = {
    file_contexts:JSON.stringify(contexts),config:JSON.stringify({
      ocr_enabled:options?.ocrEnabled ?? file.mimeType.toLowerCase().startsWith('image/'),export_images:exportImages,
      ...(options?.nativeFastPath ? {native_fast_path:true} : {}),
    }),
  };
  if (callbackUrl) fields.callback_url=callbackUrl;
  const name=file.fileName.replace(/[^a-z0-9._-]/giu,'_');
  const mime=/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(file.mimeType)?file.mimeType:'application/octet-stream';
  async function* encode() {
    for (const [key,value] of Object.entries(fields))
      yield Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="'+key+'"\r\n\r\n'+value+'\r\n');
    yield Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="files"; filename="'+name+'"\r\nContent-Type: '+mime+'\r\n\r\n');
    yield* stream;
    yield Buffer.from('\r\n--'+boundary+'--\r\n');
  }
  return Readable.from(encode(),{objectMode:false});
}

export class DocumentExtractionClient {
  private readonly http:ServiceHttpClient;
  constructor(readonly config: EnabledDocumentExtractionConfig, fetchImpl: typeof fetch = fetch) {
    this.http=new ServiceHttpClient({fetchImpl,dependency:'document_parser'});
    if(config.parameters!==null)assertCompleteExtractionConfig(config.parameters);
  }
  private url(baseUrl: string, path: string): URL { return new URL(baseUrl.replace(/\/$/, '') + path); }
  private async request(url: URL, init: RequestInit, signal: AbortSignal, submitting: boolean, additionalStatuses: readonly number[] = []): Promise<{status:number;body:unknown}> {
    let headersReceived=false;
    try {
      if(this.config.expectedPodUid){
        const headers=new Headers(init.headers);
        headers.set('X-Docling-Pod-UID',this.config.expectedPodUid);
        init={...init,headers};
      }
      const operation=init.method==='DELETE'?'cancel':url.pathname.endsWith('/ack')?'ack':init.method==='PUT'||url.pathname.endsWith('/extract-async')?'submit':url.pathname.endsWith('/extract')?'extract':url.pathname.endsWith('/result')?'job_result':'job_status';
      return await this.http.request(url,{...init,signal},{timeoutMs:this.config.timeoutMs,operation},async response=>{
        headersReceived=true;
        if(this.config.expectedPodUid&&submitting&&response.status===412)
          throw new DocumentExtractionError('DOCUMENT_EXTRACTION_NODE_CHANGED','settled',true,412);
        if (response.status !== 200 && !(submitting && this.config.mode==='async' && response.status === 202)
          && !additionalStatuses.includes(response.status)) {
          const settled = submitting && response.status >= 400 && response.status < 500 && response.status !== 408;
          throw new DocumentExtractionError('DOCUMENT_EXTRACTION_HTTP_FAILED', settled ? 'settled' : 'unknown', response.status >= 500 || response.status === 429,response.status);
        }
        try { return {status:response.status,body:await readJsonResponse(response,this.config.maxResponseBytes)}; }
        catch(error) {
          if(error instanceof ServiceHttpError&&error.code==='HTTP_RESPONSE_TOO_LARGE')throw new DocumentExtractionError('DOCUMENT_EXTRACTION_RESPONSE_TOO_LARGE','unknown',false,undefined,undefined,{cause:error});
          if(error instanceof ServiceHttpError&&error.code==='HTTP_RESPONSE_EMPTY')throw new DocumentExtractionError('DOCUMENT_EXTRACTION_EMPTY_RESPONSE','unknown',false,undefined,undefined,{cause:error});
          throw new DocumentExtractionError('DOCUMENT_EXTRACTION_RESPONSE_UNREADABLE','unknown',false,undefined,undefined,{cause:error});
        }
      });
    } catch(error) {
      if(error instanceof DocumentExtractionError)throw error;
      throw new DocumentExtractionError(headersReceived?'DOCUMENT_EXTRACTION_RESPONSE_UNREADABLE':'DOCUMENT_EXTRACTION_TRANSPORT_UNKNOWN','unknown',!headersReceived,undefined,undefined,{cause:error});
    }
  }

  async extract(files: readonly ExtractionFile[], context: ParserContext, hooks: { openOriginal?:()=>Promise<Readable>; exportImages?:true; nativeOptions?:NativeDocumentOptions; beforeSubmit: () => Promise<void|DocumentSubmission>; submitted: (jobId: string) => Promise<void>;cancellation?:()=>Promise<'send'|'wait'|false>;callbackUrl?:string;singleStep?:boolean;deadlineAt?:number;received?:(jobId:string,response:ExtractionResponse)=>Promise<void> }, resumeJobId?: string): Promise<ExtractionResponse> {
    if (!files.length || files.length > 16) throw new DocumentExtractionError('DOCUMENT_EXTRACTION_INPUT_INVALID', 'settled');
    const contexts:Array<FileContext|null>=[];
    for (const file of files) {
      const independent=file.mimeType.startsWith('image/')&&file.source_resource_id===undefined&&file.parse_run_id===undefined;
      if ((!independent&&(!validUuid(file.source_resource_id)||!validUuid(file.parse_run_id))) || !file.fileName || file.fileName.length > 255 || /[\0\r\n/\\]/.test(file.fileName)) throw new DocumentExtractionError('DOCUMENT_EXTRACTION_INPUT_INVALID', 'settled');
      if (!resumeJobId && !hooks.openOriginal) {
        let source: URL;
        try { source = new URL(file.url); } catch { throw new DocumentExtractionError('DOCUMENT_EXTRACTION_INPUT_INVALID', 'settled'); }
        if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password || source.hash || file.url.length > 4096)
          throw new DocumentExtractionError('DOCUMENT_EXTRACTION_INPUT_INVALID', 'settled');
      }
      contexts.push(independent?null:{source_resource_id:file.source_resource_id!.toLowerCase(),parse_run_id:file.parse_run_id!.toLowerCase()});
    }
    const timeoutMs = hooks.deadlineAt === undefined ? this.config.timeoutMs
      : Math.max(1, Math.min(this.config.timeoutMs, hooks.deadlineAt - Date.now()));
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
    let jobId = resumeJobId;
    if (!jobId) {
      const payload = {
        inputs: files.map(file => ({ kind: 'uri', uri: file.url, mime_type: file.mimeType })),
        file_contexts: contexts,
        ...(this.config.parameters === null ? {} : { config: this.config.parameters }),
        ...(hooks.callbackUrl ? { callback_url: hooks.callbackUrl } : {}),
      };
      const headers = new Headers(context.headers);
      headers.set('Content-Type', 'application/json');
      let stream:Readable|undefined,encoded:Readable|undefined;
      let response:{status:number;body:unknown}, submission:DocumentSubmission|void;
      try {
        const init:RequestInit & {duplex?:'half'}={method:'POST',headers};
        if (hooks.openOriginal) {
          if (files.length!==1) throw new DocumentExtractionError('DOCUMENT_EXTRACTION_INPUT_INVALID','settled');
          try { stream=await hooks.openOriginal(); }
          catch (error) { throw new DocumentExtractionError('DOCUMENT_SOURCE_RESOURCE_UNAVAILABLE','settled',true,undefined,undefined,{cause:error}); }
          encoded=nativeFileBody(stream,files[0]!,contexts,hooks.callbackUrl,headers,hooks.exportImages === true,hooks.nativeOptions);
          init.body=Readable.toWeb(encoded) as unknown as ReadableStream<Uint8Array>;
          init.duplex='half';
        } else init.body=JSON.stringify(payload);
        try { submission=await hooks.beforeSubmit(); }
        catch(error){if(error instanceof DocumentExtractionError)throw error;throw new DocumentExtractionError('DOCUMENT_EXTRACTION_PRE_SUBMISSION_FAILED','settled',true,undefined,undefined,{cause:error});}
        if(submission){
          init.method='PUT';
          response=await this.request(this.submissionUrl(context,submission),init,
            AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,submission.submitBy-Date.now()))]),true,[410]);
        }else response=await this.request(this.url(context.baseUrl,this.config.mode==='sync'?'/extract':'/extract-async'),init,signal,true);
      } finally { encoded?.destroy();stream?.destroy(); }
      if (this.config.mode === 'sync') return validateExtractionResponse(response.body,contexts,Boolean(hooks.openOriginal || hooks.exportImages));
      const body = object(response.body), id = body.job_id;
      if(submission){
        if(id!==submission.jobId)throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_MISMATCH','unknown');
        if(response.status===410&&body.state==='submission_expired')
          throw new DocumentExtractionError('DOCUMENT_EXTRACTION_SUBMISSION_TIMEOUT','settled',true);
        if(response.status!==202||body.state==='submitting')
          throw new DocumentExtractionError('DOCUMENT_EXTRACTION_SUBMISSION_UNKNOWN','unknown',true);
      }
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_ID_UNKNOWN', 'unknown');
      jobId = id; await hooks.submitted(id);
      if(hooks.singleStep)throw new ParserExecutionDeferred('external');
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_ID_INVALID', 'unknown');
    let cancelling=false;
    while (true) {
      const cancellation=await hooks.cancellation?.();
      if(cancellation){
        const first=!cancelling;
        cancelling=true;
        if(cancellation==='send'&&first)try{await this.cancel(jobId,context);}catch(error){if(!(error instanceof DocumentExtractionError&&error.statusCode===409))throw error;}
      }
      const job = await this.jobStatus(jobId,context,signal);
      if(cancelling&&['completed','failed','cancelled'].includes(String(job.state))){
        await this.ack(jobId,context);
        throw new DocumentExtractionError('DOCUMENT_EXTRACTION_CANCELLED','settled',false,undefined,String(job.state));
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        await this.ack(jobId,context);
        throw new DocumentExtractionError('DOCUMENT_EXTRACTION_FAILED', 'settled', job.state === 'failed');
      }
      if (job.state === 'completed') {
        if(job.result_state==='consumed')throw new DocumentExtractionError('DOCUMENT_EXTRACTION_RESULT_CONSUMED','settled',false,410);
        let received:{status:number;body:unknown};
        try{received=await this.request(this.url(context.baseUrl,`/jobs/${jobId}/result`),{method:'GET',headers:context.headers},signal,false,[202]);}
        catch(error){
          if(error instanceof DocumentExtractionError&&error.statusCode===410)throw new DocumentExtractionError('DOCUMENT_EXTRACTION_RESULT_CONSUMED','settled',false,410);
          throw error;
        }
        const terminal=object(received.body);
        if(terminal.job_id!==jobId)throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_MISMATCH','unknown');
        if(received.status===200){
          if(terminal.state!=='completed')throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_STATE_UNKNOWN','unknown');
          const result=validateExtractionResponse(terminal.result,contexts,Boolean(hooks.openOriginal || hooks.exportImages));
          await hooks.received?.(jobId,result);return result;
        }
        if(!['queued','pending','running'].includes(String(terminal.state)))throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_STATE_UNKNOWN','unknown');
      } else if (!['queued', 'pending', 'running'].includes(String(job.state))) throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_STATE_UNKNOWN', 'unknown');
      if(hooks.singleStep)throw new ParserExecutionDeferred('external');
      try { await sleep(this.config.pollMs, undefined, { signal }); }
      catch (error) { throw new DocumentExtractionError('DOCUMENT_EXTRACTION_TRANSPORT_UNKNOWN', 'unknown', true,undefined,undefined,{cause:error}); }
    }
  }
  private submissionUrl(context:ParserContext,submission:DocumentSubmission){
    if(!validUuid(submission.jobId)||!Number.isSafeInteger(submission.submitBy))
      throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_ID_INVALID','unknown');
    return this.url(context.baseUrl,`/jobs/${submission.jobId}?submit_before=${submission.submitBy}`);
  }
  async submissionStatus(submission:DocumentSubmission,context:ParserContext):Promise<'accepted'|'pending'|'expired'>{
    const {status,body}=await this.request(this.submissionUrl(context,submission),{method:'GET',headers:context.headers},
      AbortSignal.any([context.signal,AbortSignal.timeout(5000)]),false,[202,404,410]);
    const job=object(body);
    if(job.job_id!==submission.jobId)throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_MISMATCH','unknown');
    if(status===200&&['queued','pending','running','completed','failed','cancelled'].includes(String(job.state)))return 'accepted';
    if(status===410&&job.state==='submission_expired')return 'expired';
    if(status===202&&job.state==='submitting'||status===404&&job.state==='missing')return 'pending';
    throw new DocumentExtractionError('DOCUMENT_EXTRACTION_SUBMISSION_UNKNOWN','unknown',true);
  }
  async jobStatus(jobId:string,context:ParserContext,signal=context.signal) {
    if(!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId))throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_ID_INVALID','unknown');
    const job = object((await this.request(this.url(context.baseUrl,`/jobs/${jobId}`),{method:'GET',headers:context.headers},signal,false)).body);
    if(job.job_id!==jobId)throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_MISMATCH','unknown');
    return job;
  }
  async cancel(jobId:string,context:ParserContext):Promise<unknown>{
    if(!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId))throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_ID_INVALID','unknown');
    return (await this.request(this.url(context.baseUrl,`/jobs/${jobId}`),{method:'DELETE',headers:context.headers},AbortSignal.any([context.signal,AbortSignal.timeout(10000)]),false)).body;
  }
  /** Only for terminal work that was explicitly cancelled/failed; successful GET /result consumes itself. */
  async ack(jobId:string,context:ParserContext):Promise<void>{
    if(!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId))throw new DocumentExtractionError('DOCUMENT_EXTRACTION_JOB_ID_INVALID','unknown');
    await this.request(this.url(context.baseUrl,`/jobs/${jobId}/ack`),{method:'POST',headers:context.headers},AbortSignal.any([context.signal,AbortSignal.timeout(10000)]),false);
  }
}
