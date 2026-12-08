export interface H5Config { appEnv: 'development' | 'test' | 'production'; host: string; port: number; publicBaseUrl: string }

// H5 serves browser assets only; it does not load backend credentials or providers.
export function loadH5Config(env: NodeJS.ProcessEnv = process.env): H5Config {
  const fail = (): never => { throw new Error('INVALID_H5_CONFIG'); };
  const appEnv = env.APP_ENV || 'development';
  if (appEnv !== 'development' && appEnv !== 'test' && appEnv !== 'production') return fail();
  const rawPort = env.PORT || '3000';
  if (!/^[0-9]+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) fail();
  const host = env.HOST || '127.0.0.1';
  if (!host.trim() || /[\s/]/.test(host)) fail();
  const publicBaseUrl = env.H5_PUBLIC_BASE_URL || (appEnv === 'development' ? `http://localhost:${rawPort}` : '');
  try {
    const url = new URL(publicBaseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || url.pathname !== '/' || (appEnv !== 'development' && url.protocol !== 'https:')) fail();
    return { appEnv, host, port: Number(rawPort), publicBaseUrl: url.origin };
  } catch { return fail(); }
}
