import type { AppConfig } from '../../config/config.js';

export type DiagnosticEnvironment = 'test' | 'production';
export const readerRole = 'huahuo_diagnostics_test_reader';
export interface DiagnosticSettings {
  environment: DiagnosticEnvironment;
  databaseUrl: string;
  harnessOrigin: string;
  signingKey: string;
  lokiOrigin: string;
  lokiToken?: string;
}

function origin(raw: string | undefined, service: string, env: DiagnosticEnvironment) {
  if (!raw) throw new Error('DIAGNOSTICS_CONFIG_MISSING');
  const url = new URL(raw);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const serviceHost = service === 'loki' ? 'loki.ns-monitoring.svc.cluster.local' : 'huahuo-diagnostics.ns-applications.svc.cluster.local';
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && env === 'test' && (loopback || url.hostname === serviceHost))))
    throw new Error('DIAGNOSTICS_ORIGIN_INVALID');
  return url.origin;
}

function databaseTarget(input: URL) {
  return [input.hostname.toLowerCase(), input.port || '5432', decodeURIComponent(input.pathname)];
}

/** Do not enable with partial settings, a runtime/admin credential or a different database target. */
export function diagnosticSettings(config: AppConfig, env = process.env): DiagnosticSettings | undefined {
  if (config.role !== 'admin' || env.DIAGNOSTICS_ENABLED !== 'true') return;
  // Production is intentionally closed in the first release. Introducing its
  // own credentials and log gateway is an explicit deployment step.
  if (config.appEnv !== 'test') throw new Error('DIAGNOSTICS_ENVIRONMENT_DISABLED');
  const databaseUrl = env.DIAGNOSTICS_DATABASE_URL;
  const signingKey = env.DIAGNOSTICS_SIGNING_KEY;
  if (!databaseUrl || !signingKey || !/^\S{32,256}$/.test(signingKey)) throw new Error('DIAGNOSTICS_CONFIG_MISSING');
  const reader = new URL(databaseUrl);
  const main = new URL(config.databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(reader.protocol) || decodeURIComponent(reader.username) !== readerRole ||
      !reader.password || reader.search || reader.hash || decodeURIComponent(main.username) === readerRole ||
      JSON.stringify(databaseTarget(reader)) !== JSON.stringify(databaseTarget(main)))
    throw new Error('DIAGNOSTICS_DATABASE_SCOPE_INVALID');
  return {
    environment: 'test', databaseUrl, signingKey,
    harnessOrigin: origin(env.DIAGNOSTICS_HARNESS_ORIGIN, 'harness', 'test'),
    lokiOrigin: origin(env.DIAGNOSTICS_LOKI_ORIGIN, 'loki', 'test'),
    ...(env.DIAGNOSTICS_LOKI_TOKEN ? { lokiToken: env.DIAGNOSTICS_LOKI_TOKEN } : {}),
  };
}
