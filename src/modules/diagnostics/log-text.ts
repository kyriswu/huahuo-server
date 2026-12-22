// Only these diagnostic fields from App archives are exposed to the answerer.
export const appFields = ['source', 'type', 'level', 'message', 'result', 'errorCode', 'httpStatus', 'durationMs', 'retryCount', 'operationId', 'droppedCount'];
export const environmentFields = ['platform', 'appVersion', 'buildNumber', 'osVersion', 'deviceModel'];
const privateField = /password|passwd|secret|token|cookie|authorization|api.?key|access.?key|credential|signature|phone|mobileNumber|email|userId|sessionId|traceId|deviceId|accountId|file(?:name|path)|transcript|payload|requestBody|responseBody|验证码|手机号|密码/i;

export function redact(text: string) {
  return text
    .replace(/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*/gi, '[已隐藏]')
    .replace(/\b(?:authorization|proxy-authorization|set-cookie|cookie)\s*[:=]\s*[^\r\n]*/gi, '[已隐藏]')
    .replace(/(?<![\w.-])(?:["']?(?:[\w.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|credential|signature|phone|email|userid|sessionid|traceid)|密码|验证码|手机号)["']?)\s*[:：=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[已隐藏]')
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9+._~=/:-]+|\b(?:sk-|LTAI|AKIA)[A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gi, '[已隐藏]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+|[\w.+-]+@[\w.-]+\.\w+|(?<![\w./-])(?:\/(?:Users|home|private|var|data|storage)\/|[A-Z]:\\)[^\s"'<>]+/gi, '[已隐藏]')
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b(?:\d{3}\*{4}\d{4}|1[3-9]\d{9})\b/gi, '[已隐藏]')
    .replace(/\p{Cc}/gu, ' ').trim();
}

export function fields(row: Record<string, unknown>, keys = Object.keys(row), depth = 0): string {
  const output: string[] = [];
  for (const key of keys) {
    if (privateField.test(key) || !Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (value === null || value === undefined) continue;
    const safe = typeof value === 'object'
      ? depth < 2 ? fields(value as Record<string, unknown>, Object.keys(value), depth + 1) : ''
      : redact(String(value)).replace(/\s+/g, ' ');
    if (safe) output.push(redact(key) + '=' + safe);
  }
  return output.join(' ');
}
