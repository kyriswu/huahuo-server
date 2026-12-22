import { isIP } from 'node:net';

const privateData = /\b(?:sk-[A-Za-z0-9_-]{8,}|LTAI[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|1[3-9]\d{9})\b|[\w.+-]+@[\w.-]+\.\w+|\b(?:password|passwd|secret|token|authorization|api[_-]?key|access[_-]?key|credential|signature|phone|userid|sessionid|traceid)\s*[:=]\s*\S+|\b(?:bearer|basic)\s+[A-Za-z0-9+._~=/:-]{16,}/i;
const internalHost = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|corp|svc|cluster\.local|test|invalid|home\.arpa)$/i;
const sensitiveParam = /(?:^|[-_])(?:token|auth|key|secret|password|signature|credential|cookie|ticket|session|code|userid|traceid|phone|email)(?:$|[-_])|accesskey|api.?key|security.?token|signed|x-amz-|x-oss-/i;

function privateHost(hostname: string) {
  return !hostname.includes('.') || Boolean(isIP(hostname.replace(/^\[|\]$/g, ''))) ||
    internalHost.test(hostname) || /(?:^|\.)hzkeyouxiang\.cn$/i.test(hostname);
}

export function publicWebUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.port || privateHost(url.hostname.replace(/\.$/, ''))) return;
    const path = decodeURIComponent(url.pathname);
    if (privateData.test(path) || /^\/kyriswu\/huahuo-/i.test(path)) return;
    for (const [name, val] of url.searchParams)
      if (sensitiveParam.test(name) || privateData.test(val)) return;
    url.hash = '';
    return url.href;
  } catch {
    return;
  }
}

export function publicSearchQuery(value: string) {
  const query = value.trim();
  if (!query || query.length > 180 || privateData.test(query) ||
      /[\r\n]|\b\d{1,3}(?:\.\d{1,3}){3}\b|(?:hzkeyouxiang\.cn|\.cluster\.local|\.svc\b|kyriswu\/huahuo-)|\bhttps?:\/\//i.test(query))
    return;
  return query;
}
