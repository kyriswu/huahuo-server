// Older App versions stored the original URL as the entire first Markdown paragraph.
export const legacyLinkMarkdownUrl = /^\[打开链接\]\(<([^<>\s]+)>\)(?:\n\n|$)/u;

export function contentAssetSourceUrl(value: string | null | undefined) {
  if (!value) return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}
