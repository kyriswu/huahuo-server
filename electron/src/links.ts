export function isSiteUrl(address: string, origin: string): boolean {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.origin === origin && !url.username && !url.password;
}

export function webOrigin(value: unknown, packaged: boolean): string {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error('请设置花火 Web 服务地址');
  const url = new URL(value);
  const loopback = !packaged && url.hostname === '127.0.0.1' && url.protocol === 'http:';
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw new Error('请使用受信的 Web 服务源地址');
  return url.origin;
}
