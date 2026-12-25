export interface DocumentParseState {
  phase:'bound'|'intent'|'job'|'cancelling'|'cancelled'|'complete'|'failed'; requestId:string; fingerprint:string;
  jobId?:string; artifactUri?:string; canonicalUri?:string; manifestUri?:string;
  submitBy?:number;
  local?:true;
  pageCount?:number;
  retryFrom?:string;
  startedAt?:number;timedOut?:boolean;terminalError?:string;stopError?:string;
  /** First attempt handling a verified shared-document terminal receipt. */
  receiptAttempt?:number;
  admissionWait?: {
    reason:'startup'|'capacity';
    startup?:number;
    capacity?:number;
  };
}

/** Shared durable format: a receipt must describe the same phase as its prefix. */
export function decodeDocumentReference(value:string|null):DocumentParseState|undefined{
  if(!value?.startsWith('xberg-'))return;
  const match=/^xberg-(bound|intent|job|cancelling|cancelled|complete|failed):([A-Za-z0-9_-]+)$/.exec(value);
  if(!match)throw new Error('DOCUMENT_EXTRACTION_STATE_INVALID');
  try{
    const state=JSON.parse(Buffer.from(match[2]!,'base64url').toString()) as DocumentParseState;
    const wait=state.admissionWait;
    if(state.phase!==match[1]||typeof state.requestId!=='string'||!state.requestId||!/^[a-f0-9]{64}$/.test(state.fingerprint)
      ||(state.jobId!==undefined&&(typeof state.jobId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(state.jobId)))
      ||(state.submitBy!==undefined&&(!state.jobId||!Number.isSafeInteger(state.submitBy)||state.submitBy<=0))
      ||(state.local!==undefined&&(state.local!==true||state.phase!=='complete'||state.jobId!==undefined))
      ||(state.terminalError!==undefined&&(state.phase!=='failed'||typeof state.terminalError!=='string'||!/^[A-Z][A-Z0-9_]{0,95}$/.test(state.terminalError)))
      ||(state.stopError!==undefined&&(!['intent','job','cancelling'].includes(state.phase)||typeof state.stopError!=='string'||!/^[A-Z][A-Z0-9_]{0,95}$/.test(state.stopError)))
      ||(state.receiptAttempt!==undefined&&(!Number.isSafeInteger(state.receiptAttempt)||state.receiptAttempt<1))
      ||(wait!==undefined&&(state.phase!=='bound'||!wait||!['startup','capacity'].includes(wait.reason)
        ||!Number.isSafeInteger(wait[wait.reason])
        ||(wait.startup!==undefined&&!Number.isSafeInteger(wait.startup))
        ||(wait.capacity!==undefined&&!Number.isSafeInteger(wait.capacity))))
      ||(['job','cancelling'].includes(state.phase)&&!state.jobId))throw new Error();
    return state;
  }catch{throw new Error('DOCUMENT_EXTRACTION_STATE_INVALID');}
}

export function identifiedParserIntent(state:DocumentParseState|undefined):state is DocumentParseState & {jobId:string;submitBy:number} {
  return state?.phase==='intent'&&state.jobId!==undefined&&state.submitBy!==undefined;
}

export function encodeDocumentReference(state:DocumentParseState):string{
  return `xberg-${state.phase}:`+Buffer.from(JSON.stringify(state)).toString('base64url');
}
